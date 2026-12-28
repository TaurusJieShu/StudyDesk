import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM launcher script is exercised directly.
import {
  LaunchError,
  buildMcpConfigSnippet,
  defaultUserDataDir,
  isPackagedAppRoot,
  readAppTarget,
  resolveAppTarget,
  resolveDemoDir
} from '../../scripts/mcp.mjs';

let tmpRoot: string | null = null;

afterEach(() => {
  if (tmpRoot) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    tmpRoot = null;
  }
});

function writeConfig(dir: string, config: Record<string, unknown>): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config), 'utf8');
}

describe('mcp launcher config resolution', () => {
  it('resolves the default userData directory per platform and honors STUDYDESK_USER_DATA', () => {
    expect(defaultUserDataDir({ platform: 'darwin', home: '/Users/example', env: {} })).toBe(
      path.join('/Users/example', 'Library', 'Application Support', 'StudyDesk')
    );
    expect(
      defaultUserDataDir({
        platform: 'win32',
        home: 'C:\\Users\\example',
        env: { APPDATA: 'C:\\AppData' }
      })
    ).toBe(path.join('C:\\AppData', 'StudyDesk'));
    expect(
      defaultUserDataDir({
        platform: 'linux',
        home: '/home/example',
        env: { XDG_CONFIG_HOME: '/x' }
      })
    ).toBe(path.join('/x', 'StudyDesk'));
    expect(
      defaultUserDataDir({
        platform: 'darwin',
        home: '/Users/example',
        env: { STUDYDESK_USER_DATA: '/tmp/custom' }
      })
    ).toBe(path.resolve('/tmp/custom'));
    expect(resolveDemoDir({ STUDYDESK_DEMO_DIR: '/tmp/demo' })).toBe(path.resolve('/tmp/demo'));
    expect(resolveDemoDir({})).toMatch(/\.demo[/\\]studydesk$/);
  });

  it('reads receiverUrl + receiverToken from the app config without requiring env', () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-mcp-launcher-'));
    const dir = path.join(tmpRoot, 'userdata');
    writeConfig(dir, {
      receiverToken: 'local-test-token',
      receiverUrl: 'http://127.0.0.1:51234'
    });
    const target = readAppTarget({ env: {}, userDataDir: dir });
    expect(target).toMatchObject({
      configPath: path.join(dir, 'config.json'),
      url: 'http://127.0.0.1:51234',
      token: 'local-test-token',
      receiverUrlPersisted: true
    });
    const envOverride = readAppTarget({
      env: { STUDYDESK_API_URL: 'http://127.0.0.1:60000/' },
      userDataDir: dir
    });
    expect(envOverride.url).toBe('http://127.0.0.1:60000');
    expect(envOverride.receiverUrlPersisted).toBe(true);
  });

  it('falls back to the default port when config has a token but no receiverUrl', () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-mcp-launcher-'));
    const dir = path.join(tmpRoot, 'userdata');
    writeConfig(dir, { receiverToken: 'local-test-token' });
    const target = readAppTarget({ env: {}, userDataDir: dir });
    expect(target.url).toBe('http://127.0.0.1:47821');
    expect(target.receiverUrlPersisted).toBe(false);
  });

  it('gives actionable errors when config or token is missing (and never prints a token)', () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-mcp-launcher-'));
    const dir = path.join(tmpRoot, 'missing');
    expect(() => readAppTarget({ env: {}, userDataDir: dir })).toThrowError(LaunchError);
    try {
      readAppTarget({ env: {}, userDataDir: dir });
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain('找不到 StudyDesk 配置');
      expect(message).toContain('npm start');
      expect(message).toContain(path.join(dir, 'config.json'));
      expect(message).toContain('STUDYDESK_USER_DATA');
    }

    const noTokenDir = path.join(tmpRoot, 'no-token');
    writeConfig(noTokenDir, { receiverUrl: 'http://127.0.0.1:47821' });
    try {
      readAppTarget({ env: {}, userDataDir: noTokenDir });
      throw new Error('expected LaunchError');
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain('没有 receiverToken');
      expect(message).toContain('npm start');
      expect(message).not.toContain('local-test-token');
    }
  });

  it('builds mcpServers JSON snippets without any token', () => {
    const app = JSON.parse(buildMcpConfigSnippet('app')) as {
      mcpServers: { studiedesk: { command: string; args: string[]; env?: Record<string, string> } };
    };
    expect(app.mcpServers.studiedesk.command).toBe(process.execPath);
    expect(app.mcpServers.studiedesk.args).toEqual([
      expect.stringMatching(/scripts[/\\]mcp\.mjs$/)
    ]);
    expect(buildMcpConfigSnippet('app')).not.toMatch(/token/i);
    const withEnv = JSON.parse(
      buildMcpConfigSnippet('app', { userDataDir: '/tmp/custom-userdata', nodePath: '/opt/node' })
    ) as { mcpServers: { studiedesk: { command: string; env?: Record<string, string> } } };
    expect(withEnv.mcpServers.studiedesk.command).toBe('/opt/node');
    expect(withEnv.mcpServers.studiedesk.env).toEqual({
      STUDYDESK_USER_DATA: '/tmp/custom-userdata'
    });
    expect(buildMcpConfigSnippet('app', { userDataDir: '/tmp/custom-userdata' })).not.toMatch(
      /token/i
    );
    const demo = JSON.parse(buildMcpConfigSnippet('demo')) as {
      mcpServers: { studiedesk: { command: string; args: string[] } };
    };
    expect(demo.mcpServers.studiedesk.args.at(-1)).toBe('--demo');
    expect(buildMcpConfigSnippet('demo')).not.toMatch(/token/i);
  });

  it('re-reads config.json once to discover a restarted app port, and gives clear diagnostics otherwise', async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-mcp-rediscover-'));
    const dir = path.join(tmpRoot, 'userdata');
    const token = 'local-test-token';

    // Live receiver (simulated) — answers health + list_packs.
    const live = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/health') {
        res.end(JSON.stringify({ ok: true, app: 'studydesk', protocol: 'studydesk-receiver-v1' }));
        return;
      }
      if (req.url === '/api/vpm/rpc' && req.method === 'POST') {
        res.end(JSON.stringify({ ok: true, result: { packs: [] } }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: 'not found' }));
    });
    await new Promise<void>((resolve) => live.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (live.address() as AddressInfo).port;

    // Stale receiver that rewrites config.json to the live port before failing:
    // proves the launcher re-reads config.json instead of sticking to its first read.
    const stale = http.createServer((_req, res) => {
      writeConfig(dir, {
        receiverToken: token,
        receiverUrl: `http://127.0.0.1:${livePort}`
      });
      res.statusCode = 503;
      res.end('down');
    });
    await new Promise<void>((resolve) => stale.listen(0, '127.0.0.1', () => resolve()));
    const stalePort = (stale.address() as AddressInfo).port;
    writeConfig(dir, {
      receiverToken: token,
      receiverUrl: `http://127.0.0.1:${stalePort}`
    });
    try {
      const target = await resolveAppTarget({ STUDYDESK_USER_DATA: dir });
      expect(target.url).toBe(`http://127.0.0.1:${livePort}`);
      expect(target.token).toBe(token);
    } finally {
      await new Promise<void>((resolve) => stale.close(() => resolve()));
      await new Promise<void>((resolve) => live.close(() => resolve()));
    }

    // Nothing listening + never rewritten: clear diagnostics, no token leak.
    const deadConfigDir = path.join(tmpRoot, 'dead');
    writeConfig(deadConfigDir, {
      receiverToken: token,
      receiverUrl: `http://127.0.0.1:${stalePort}`
    });
    await expect(resolveAppTarget({ STUDYDESK_USER_DATA: deadConfigDir })).rejects.toThrow(
      /不可达[\s\S]*npm start[\s\S]*Node[\s\S]*--demo/
    );
    try {
      await resolveAppTarget({ STUDYDESK_USER_DATA: deadConfigDir });
    } catch (error) {
      expect((error as Error).message).not.toContain(token);
    }
  }, 20_000);

  it('keeps packaged-app demo data in a user-writable directory (never inside .app)', () => {
    expect(isPackagedAppRoot('/Applications/StudyDesk.app/Contents/Resources/app')).toBe(true);
    expect(isPackagedAppRoot('/Users/me/repo')).toBe(false);
    const packagedDemo = resolveDemoDir(
      { STUDYDESK_USER_DATA: '/tmp/userdata' },
      '/Applications/StudyDesk.app/Contents/Resources/app'
    );
    expect(packagedDemo.startsWith('/tmp/userdata')).toBe(true);
    expect(packagedDemo).toContain(path.join('demo', 'studydesk'));
    expect(packagedDemo).not.toContain('.app');
    expect(resolveDemoDir({ STUDYDESK_DEMO_DIR: '/tmp/demo-x' })).toBe(path.resolve('/tmp/demo-x'));
  });
});
