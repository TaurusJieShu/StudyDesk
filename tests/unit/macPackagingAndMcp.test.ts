import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildMcpServerDescriptor,
  buildMcpServerSnippet,
  isDemoReady,
  isPackagedAppPath,
  resolveMcpRuntime,
  supportsMacOSNativeSpeech
} from '../../src/main/pathEnv';
import { buildMcpServerEntry } from '../../scripts/mcp.mjs';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('no-host-Node MCP runtime and macOS runtime gates', () => {
  it('enforces strict environment for both packaging commands and rejects incomplete or wrong-architecture payloads', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    for (const name of ['package:mac', 'package:mac:dmg']) {
      expect(pkg.scripts[name]).toMatch(/STUDYDESK_REQUIRE_HELPERS=1 npm run build/);
      expect(pkg.scripts[name]).toMatch(
        /STUDYDESK_REQUIRE_HELPERS=1 node scripts\/package-mac\.mjs/
      );
    }
    const root = makeTmpDir('sd-mac-payload-');
    const paths = [
      'Resources/LICENSE',
      'Resources/LICENSES.chromium.html',
      'Resources/THIRD_PARTY_NOTICES.md',
      'Resources/LICENSE.vite.md',
      'MacOS/StudyDesk',
      'Resources/app/resources/ocr-macos',
      'Resources/app/resources/transcribe-macos'
    ];
    for (const relative of paths) {
      const file = path.join(root, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'arm64');
    }
    const moduleUrl = new URL('../../scripts/verify-mac-payload.mjs', import.meta.url).href;
    const run = () =>
      spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import fs from 'node:fs'; import { verifyStrictPayload } from ${JSON.stringify(moduleUrl)}; verifyStrictPayload(process.argv[1], file => { if (fs.readFileSync(file, 'utf8') !== 'arm64') throw Error('architecture mismatch'); });`,
          root
        ],
        { encoding: 'utf8', timeout: 5000 }
      );
    expect(run().status).toBe(0);
    for (const relative of paths) {
      const file = path.join(root, relative);
      fs.unlinkSync(file);
      expect(run().status, relative).not.toBe(0);
      fs.writeFileSync(file, 'arm64');
    }
    for (const relative of paths.slice(-3)) {
      const file = path.join(root, relative);
      fs.writeFileSync(file, 'x86_64');
      expect(run().status, relative).not.toBe(0);
      fs.writeFileSync(file, 'arm64');
    }
  });

  it('uses bundled Electron with ELECTRON_RUN_AS_NODE=1 when packaged', () => {
    const runtime = resolveMcpRuntime({
      isPackaged: true,
      execPath: '/Applications/StudyDesk.app/Contents/MacOS/StudyDesk',
      appPath: '/Applications/StudyDesk.app/Contents/Resources/app',
      env: { PATH: '' },
      exists: () => false
    });
    expect(runtime).toEqual({
      command: '/Applications/StudyDesk.app/Contents/MacOS/StudyDesk',
      env: { ELECTRON_RUN_AS_NODE: '1' },
      mode: 'bundled-electron'
    });
  });

  it('recognizes packaged macOS .app path even when isPackaged flag is omitted', () => {
    expect(isPackagedAppPath('/Applications/StudyDesk.app/Contents/Resources/app')).toBe(true);
    expect(isPackagedAppPath('/Users/example/src/studydesk')).toBe(false);
    const runtime = resolveMcpRuntime({
      isPackaged: false,
      execPath: '/Applications/StudyDesk.app/Contents/MacOS/StudyDesk',
      appPath: '/Applications/StudyDesk.app/Contents/Resources/app',
      env: { PATH: '' },
      exists: () => false
    });
    expect(runtime?.mode).toBe('bundled-electron');
    expect(runtime?.env).toEqual({ ELECTRON_RUN_AS_NODE: '1' });
  });

  it('falls back to host Node in dev and returns null when neither runtime exists', () => {
    const devRuntime = resolveMcpRuntime({
      isPackaged: false,
      execPath: '/dev/Electron',
      appPath: '/Users/example/studydesk',
      env: { STUDYDESK_NODE_PATH: '/opt/homebrew/bin/node', PATH: '' },
      exists: (candidate) => candidate === '/opt/homebrew/bin/node'
    });
    expect(devRuntime).toEqual({
      command: '/opt/homebrew/bin/node',
      env: {},
      mode: 'node'
    });

    const missing = resolveMcpRuntime({
      isPackaged: false,
      execPath: '',
      appPath: '/Users/example/studydesk',
      env: { PATH: '' },
      exists: () => false
    });
    expect(missing).toBeNull();
  });

  it('buildMcpServerDescriptor only passes STUDYDESK_USER_DATA and ELECTRON_RUN_AS_NODE=1 (never secrets)', () => {
    const descriptor = buildMcpServerDescriptor({
      command: '/Applications/StudyDesk.app/Contents/MacOS/StudyDesk',
      scriptPath: '/Applications/StudyDesk.app/Contents/Resources/app/scripts/mcp.mjs',
      extraArgs: ['--demo'],
      userDataDir: '/Users/example/Library/Application Support/StudyDesk',
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        STUDYDESK_TOKEN: 'secret-must-be-dropped',
        OPENAI_API_KEY: 'sk-must-be-dropped'
      }
    });
    expect(descriptor).toEqual({
      command: '/Applications/StudyDesk.app/Contents/MacOS/StudyDesk',
      args: ['/Applications/StudyDesk.app/Contents/Resources/app/scripts/mcp.mjs', '--demo'],
      env: {
        STUDYDESK_USER_DATA: '/Users/example/Library/Application Support/StudyDesk',
        ELECTRON_RUN_AS_NODE: '1'
      }
    });
    const snippet = buildMcpServerSnippet({
      command: descriptor.command,
      scriptPath: descriptor.args[0],
      extraArgs: ['--demo'],
      userDataDir: '/Users/example/Library/Application Support/StudyDesk',
      env: { ELECTRON_RUN_AS_NODE: '1', STUDYDESK_TOKEN: 'secret' }
    });
    expect(snippet).toContain('ELECTRON_RUN_AS_NODE');
    expect(snippet).not.toContain('STUDYDESK_TOKEN');
    expect(snippet).not.toContain('secret');
  });

  it('scripts/mcp.mjs buildMcpServerEntry propagates ELECTRON_RUN_AS_NODE=1 without leaking tokens', () => {
    const entry = buildMcpServerEntry('app', {
      nodePath: '/Applications/StudyDesk.app/Contents/MacOS/StudyDesk',
      userDataDir: '/tmp/ud',
      electronRunAsNode: true
    });
    expect(entry.command).toBe('/Applications/StudyDesk.app/Contents/MacOS/StudyDesk');
    expect(entry.env.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(entry.env.STUDYDESK_USER_DATA).toBe('/tmp/ud');
    expect(entry.env).not.toHaveProperty('STUDYDESK_TOKEN');
  });

  it('ships video-mcp-tools.mjs in both macOS and Windows runtime payload manifests', () => {
    const mac = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'package-mac.mjs'), 'utf8');
    const win = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'package-win.mjs'), 'utf8');
    expect(mac).toContain("'video-mcp-tools.mjs'");
    expect(win.match(/video-mcp-tools\.mjs/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    const payload = fs.readFileSync(
      path.join(REPO_ROOT, 'scripts', 'video-mcp-tools.mjs'),
      'utf8'
    );
    for (const name of [
      'get_app_status',
      'start_video_distill',
      'get_task',
      'retry_task',
      'cancel_task',
      'read_note',
      'control_video_distill'
    ]) {
      expect(payload).toContain(name);
    }
  });

  it('gates macOS native SpeechAnalyzer to darwin with Darwin major >= 25 (macOS 26+)', () => {
    expect(supportsMacOSNativeSpeech('darwin', '23.6.0')).toBe(false); // macOS 14
    expect(supportsMacOSNativeSpeech('darwin', '24.5.0')).toBe(false); // macOS 15
    expect(supportsMacOSNativeSpeech('darwin', '25.0.0')).toBe(true); // macOS 26
    expect(supportsMacOSNativeSpeech('darwin', '26.3.0')).toBe(true); // macOS 27
    expect(supportsMacOSNativeSpeech('win32', '10.0.26100')).toBe(false);
    expect(supportsMacOSNativeSpeech('linux', '6.8.0')).toBe(false);
  });

  it('requires a store database or loadable demo module', () => {
    const rootA = makeTmpDir('sd-demo-ready-a-');
    expect(isDemoReady({ appRoot: rootA, env: {} })).toBe(false);
    fs.mkdirSync(path.join(rootA, 'dist', 'entities', 'vpm'), { recursive: true });
    fs.writeFileSync(
      path.join(rootA, 'dist', 'entities', 'vpm', 'demoPack.js'),
      'exports.seedDemoPack = () => {};\n'
    );
    expect(isDemoReady({ appRoot: rootA, env: {} })).toBe(true);

    const rootB = makeTmpDir('sd-demo-ready-b-');
    fs.mkdirSync(path.join(rootB, 'tests', 'fixtures', 'vault-sample'), { recursive: true });
    expect(isDemoReady({ appRoot: rootB, env: {} })).toBe(false);
    fs.mkdirSync(path.join(rootB, '.demo', 'studydesk', 'store'), { recursive: true });
    expect(isDemoReady({ appRoot: rootB, env: {} })).toBe(false);
    fs.writeFileSync(path.join(rootB, '.demo', 'studydesk', 'store', 'studydesk.db'), 'sample');
    expect(isDemoReady({ appRoot: rootB, env: {} })).toBe(true);
    fs.writeFileSync(
      path.join(rootA, 'dist', 'entities', 'vpm', 'demoPack.js'),
      'throw new Error("broken");'
    );
    delete require.cache[
      require.resolve(path.join(rootA, 'dist', 'entities', 'vpm', 'demoPack.js'))
    ];
    expect(isDemoReady({ appRoot: rootA, env: {} })).toBe(false);
  });

  it('uses the same packaged demo directory as the launcher', () => {
    const appRoot = '/Applications/StudyDesk.app/Contents/Resources/app';
    const env = { STUDYDESK_USER_DATA: '/tmp/demo-user-data' };
    expect(
      isDemoReady({
        appRoot,
        env,
        exists: (candidate) => candidate === '/tmp/demo-user-data/demo/studydesk/store/studydesk.db'
      })
    ).toBe(true);
  });

  it('ships valid macOS hardened-runtime entitlement plists', () => {
    const mainPlist = fs.readFileSync(
      path.join(REPO_ROOT, 'build', 'entitlements.mac.plist'),
      'utf8'
    );
    const inheritPlist = fs.readFileSync(
      path.join(REPO_ROOT, 'build', 'entitlements.mac.inherit.plist'),
      'utf8'
    );
    expect(mainPlist).toContain('com.apple.security.cs.allow-jit');
    expect(mainPlist).toContain('com.apple.security.cs.allow-unsigned-executable-memory');
    expect(mainPlist).toContain('com.apple.security.cs.disable-library-validation');
    expect(mainPlist).toContain('com.apple.security.device.audio-input');
    expect(inheritPlist).toContain('com.apple.security.cs.allow-jit');
    expect(inheritPlist).toContain('com.apple.security.cs.disable-library-validation');
  });

  it('runs scripts/mcp.mjs --demo --check via Electron binary with ELECTRON_RUN_AS_NODE=1 and stripped PATH', () => {
    const electronBin = path.join(
      REPO_ROOT,
      'node_modules',
      'electron',
      'dist',
      'Electron.app',
      'Contents',
      'MacOS',
      'Electron'
    );
    if (process.platform !== 'darwin' || !fs.existsSync(electronBin)) {
      return;
    }
    const demoDir = makeTmpDir('sd-electron-mcp-demo-');
    const result = spawnSync(
      electronBin,
      [path.join(REPO_ROOT, 'scripts', 'mcp.mjs'), '--demo', '--check'],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 30_000,
        env: {
          HOME: os.homedir(),
          PATH: '/usr/bin:/bin',
          ELECTRON_RUN_AS_NODE: '1',
          STUDYDESK_DEMO_DIR: demoDir,
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost'
        }
      }
    );
    expect(result.status, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`).toBe(0);
    expect(result.stdout).toContain('56 个');
    expect(result.stdout).toContain('结论：可连接 ✓');
  }, 35_000);
});
