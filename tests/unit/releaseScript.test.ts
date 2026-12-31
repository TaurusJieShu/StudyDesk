import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM release helper module has no TypeScript declarations.
import * as releaseLib from '../../scripts/release-lib.mjs';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM CLI module has no TypeScript declarations.
import { createReleaseDeps, runReleaseCli, spawnCommand } from '../../scripts/release.mjs';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const RELEASE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'release.mjs');
const tmpDirs: string[] = [];

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Fixture Author',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture Author',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      ...env
    },
    timeout: 20_000
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

function makeTmpDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeFakeRepo(version = '0.7.8', files: Record<string, string> = {}): string {
  const root = makeTmpDir('sd-release-repo-');
  const defaults: Record<string, string> = {
    'package.json': `${JSON.stringify(
      {
        name: 'studydesk',
        productName: 'StudyDesk',
        version,
        private: true,
        license: 'GPL-3.0-only',
        scripts: {}
      },
      null,
      2
    )}\n`,
    'extension/manifest.json': `${JSON.stringify(
      {
        manifest_version: 3,
        name: 'StudyDesk 捕获助手',
        version,
        description: 'keeps other fields untouched'
      },
      null,
      2
    )}\n`,
    'scripts/mcp-guide.mjs': `export const STUDYDESK_MCP_PROFILE = 'studydesk-captured-v1';\nexport const STUDYDESK_SERVER_VERSION = '${version}';\n`,
    'scripts/notes-mcp-server.mjs': `export async function handleRequest() {\n  return { serverInfo: { name: 'studydesk-notes', version: '${version}' }, keep: true };\n}\n`,
    'scripts/mcp.mjs': `const init = { clientInfo: { name: 'studydesk-mcp-check', version: '${version}' } };\n`,
    'README.md': `Current release: **${version}**. See CHANGELOG.\n`,
    'README.zh-CN.md': `当前版本：**${version}**。完整历史见 CHANGELOG。\n`,
    'PRIVACY.md': `Last updated: 2026-12-27 (StudyDesk ${version}).\n`,
    'THIRD_PARTY_NOTICES.md': `Last updated: 2026-12-27 (StudyDesk ${version}).\n\nAt StudyDesk ${version} the renderer bundles 46 packages.\n`,
    '.github/ISSUE_TEMPLATE/bug_report.yml': `placeholder: '${version}'\n`,
    'package-lock.json': `${JSON.stringify(
      {
        name: 'studydesk',
        version,
        lockfileVersion: 3,
        requires: true,
        packages: {
          '': {
            name: 'studydesk',
            version,
            license: 'GPL-3.0-only',
            dependencies: { 'jpeg-js': '^0.4.4' }
          },
          'node_modules/electron': { version: '45.8.2' },
          'node_modules/jpeg-js': { version: '0.4.4', license: 'Apache-2.0' }
        }
      },
      null,
      2
    )}\n`,
    LICENSE: fs.readFileSync(path.join(REPO_ROOT, 'LICENSE'), 'utf8'),
    'CHANGELOG.md': '# Changelog\n',
    'CONTRIBUTING.md': '# Contributing\n',
    'SECURITY.md': '# Security\n',
    '.github/workflows/build-windows.yml': fs.readFileSync(
      path.join(REPO_ROOT, '.github', 'workflows', 'build-windows.yml'),
      'utf8'
    ),
    'resources/icons/StudyDesk.ico': fs
      .readFileSync(path.join(REPO_ROOT, 'resources', 'icons', 'StudyDesk.ico'))
      .toString('base64'),
    'resources/icons/StudyDesk-256.png': fs
      .readFileSync(path.join(REPO_ROOT, 'resources', 'icons', 'StudyDesk-256.png'))
      .toString('base64'),
    'extension/icons/icon16.png': fs
      .readFileSync(path.join(REPO_ROOT, 'extension', 'icons', 'icon16.png'))
      .toString('base64'),
    'extension/icons/icon32.png': fs
      .readFileSync(path.join(REPO_ROOT, 'extension', 'icons', 'icon32.png'))
      .toString('base64'),
    'extension/icons/icon48.png': fs
      .readFileSync(path.join(REPO_ROOT, 'extension', 'icons', 'icon48.png'))
      .toString('base64'),
    'extension/icons/icon128.png': fs
      .readFileSync(path.join(REPO_ROOT, 'extension', 'icons', 'icon128.png'))
      .toString('base64'),
    'tests/unit/v075ChromeExt.test.ts': `expect(manifest.version).toBe('${version}');\n`,
    'tests/unit/v075AstraR5DistillShell.test.ts': `it('package.json version is ${version}', () => {\n  expect(pkg.version).toBe('${version}');\n});\n`,
    'tests/unit/v075CaptionOutlineGuide.test.ts': `expect(snapshot.serverVersion).toBe('${version}');\n`,
    'tests/unit/v075McpUpgrade.test.ts': `expect(init.result.serverInfo).toEqual({ name: 'studydesk-notes', version: '${version}' });\n`,
    'tests/e2e/live-chrome-ext-bridge.spec.ts': `// v${version} aligns extension manifest version with package.json (${version}).\nexpect(manifestVersion).toBe('${version}');\n`
  };
  for (const [rel, content] of Object.entries({ ...defaults, ...files })) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(
      abs,
      /\.(?:png|ico)$/.test(rel) ? Buffer.from(content, 'base64') : content,
      /\.(?:png|ico)$/.test(rel) ? undefined : 'utf8'
    );
  }
  return root;
}

function makeSyncTargets() {
  return releaseLib.VERSION_SYNC_TARGETS.filter(
    (target: { relative?: boolean }) => !target.relative
  );
}

describe('release CLI argument parsing and validation', () => {
  it('rejects malformed versions and accepts only strict x.y.z', () => {
    for (const bad of ['', '0.7', '0.7.9.1', 'v0.7.9', '0.7.9-beta', '0.7.9 ', '01.2.3x']) {
      expect(() => releaseLib.parseReleasePublicArgs(['--version', bad]), bad).toThrow();
    }
    const parsed = releaseLib.parseReleasePublicArgs(['--version', '0.7.9']);
    expect(parsed.version).toBe('0.7.9');
    expect(parsed.dryRun).toBe(true);
    expect(parsed.execute).toBe(false);
  });

  it('defaults release:public to dry-run and requires explicit --execute', () => {
    const dry = releaseLib.parseReleasePublicArgs(['--version', '0.7.9']);
    expect(dry.dryRun).toBe(true);
    expect(dry.execute).toBe(false);
    expect(dry.draft).toBe(true);
    const execute = releaseLib.parseReleasePublicArgs(['--version', '0.7.9', '--execute']);
    expect(execute.dryRun).toBe(false);
    expect(execute.execute).toBe(true);
    expect(execute.draft).toBe(true);
    expect(
      releaseLib.parseReleasePublicArgs(['--version', '0.7.9', '--execute', '--no-draft']).draft
    ).toBe(false);
    expect(() =>
      releaseLib.parseReleasePublicArgs(['--version', '0.7.9', '--execute', '--dry-run'])
    ).toThrow(/不能同时使用/);
  });

  it('parses --draft, --win-mode defaults, --close-issues and other public options', () => {
    const mac = releaseLib.parseReleasePublicArgs(['--version', '0.7.9'], { platform: 'darwin' });
    expect(mac.winMode).toBe('ci');
    expect(() =>
      releaseLib.parseReleasePublicArgs(['--version', '0.7.9'], { platform: 'win32' })
    ).toThrow(/需要 macOS 主机/);
    const local = releaseLib.parseReleasePublicArgs(
      [
        '--version',
        '0.7.9',
        '--draft',
        '--win-mode',
        'skip',
        '--close-issues',
        '16, 17,16',
        '--notes-file',
        'notes.md',
        '--remote',
        'upstream',
        '--branch',
        'release',
        '--execute'
      ],
      { platform: 'darwin' }
    );
    expect(local.draft).toBe(true);
    expect(local.winMode).toBe('skip');
    expect(local.closeIssues).toEqual([16, 17]);
    expect(local.notesFile).toBe('notes.md');
    expect(local.remote).toBe('upstream');
    expect(local.branch).toBe('release');
    expect(local.dryRun).toBe(false);
    expect(() =>
      releaseLib.parseReleasePublicArgs(['--version', '0.7.9', '--win-mode', 'bogus'])
    ).toThrow(/win-mode/);
    expect(() =>
      releaseLib.parseReleasePublicArgs(['--version', '0.7.9', '--win-mode', 'local'], {
        platform: 'darwin'
      })
    ).toThrow(/暂不支持/);
    expect(() =>
      releaseLib.parseReleasePublicArgs(['--version', '0.7.9', '--close-issues', '16,abc'])
    ).toThrow(/Issue/);
    expect(() => releaseLib.parseReleasePublicArgs(['--draft'])).toThrow(/--version/);
    expect(() => releaseLib.parseReleasePublicArgs(['--version', '0.7.9', '--unknown'])).toThrow(
      /不支持的参数/
    );
  });

  it('parses release:local flags and validates --local-tag', () => {
    const parsed = releaseLib.parseReleaseLocalArgs([
      '--dry-run',
      '--skip-tests',
      '--allow-dirty',
      '--local-tag',
      'v0.7.9.1'
    ]);
    expect(parsed).toMatchObject({
      dryRun: true,
      skipTests: true,
      allowDirty: true,
      localTag: 'v0.7.9.1'
    });
    expect(() => releaseLib.parseReleaseLocalArgs(['--local-tag', 'v0.7.9'])).toThrow(/local-tag/);
    expect(() => releaseLib.parseReleaseLocalArgs(['--nope'])).toThrow(/不支持的参数/);
    expect(releaseLib.localVersionLabel('0.7.8', '')).toBe('v0.7.8+local');
    expect(releaseLib.localVersionLabel('0.7.8', 'v0.7.9.1')).toBe('v0.7.9.1');
  });

  it('rejects downgrades and allows equal or strictly increasing versions with a reminder', () => {
    expect(() => releaseLib.classifyVersionChange('0.7.8', '0.7.7')).toThrow(/降级/);
    const same = releaseLib.classifyVersionChange('0.7.8', '0.7.8');
    expect(same.relation).toBe('same');
    expect(same.warning).toMatch(/相同/);
    expect(releaseLib.classifyVersionChange('0.7.8', '0.7.9').relation).toBe('patch');
    expect(releaseLib.classifyVersionChange('0.7.8', '0.8.0').relation).toBe('minor');
    expect(releaseLib.classifyVersionChange('0.7.8', '1.0.0').relation).toBe('major');
  });
});

describe('Windows CI and exact three-asset release verification', () => {
  it('requires the exact three versioned assets and rejects duplicate or missing checksum files', () => {
    const version = '0.7.10';
    const view = {
      isDraft: true,
      assets: [
        { name: `StudyDesk-Setup-${version}-x64.exe` },
        { name: `StudyDesk-${version}-win-x64-portable.zip` },
        { name: 'SHA256SUMS-windows.txt' },
        { name: `StudyDesk-${version}-macos-arm64.dmg` },
        { name: 'SHA256SUMS-macos.txt' }
      ]
    };
    expect(releaseLib.assertWindowsReleaseAssets(view, version).assets).toEqual([
      `StudyDesk-${version}-win-x64-portable.zip`,
      `StudyDesk-Setup-${version}-x64.exe`,
      'SHA256SUMS-windows.txt'
    ]);
    expect(() =>
      releaseLib.assertWindowsReleaseAssets(
        { ...view, assets: [...view.assets, { name: 'SHA256SUMS-win.txt' }] },
        version
      )
    ).toThrow(/SHA256SUMS-win\.txt/);
    expect(() =>
      releaseLib.assertWindowsReleaseAssets(
        { ...view, assets: view.assets.filter((asset) => asset.name !== 'SHA256SUMS-windows.txt') },
        version
      )
    ).toThrow(/三件套核验失败/);
  });

  it('waits for the matching SHA, verifies assets, and aborts on failed CI or a pending timeout', async () => {
    let now = 0;
    const sha = 'a'.repeat(40);
    const exec = {
      async: async (command: string, args: string[]) => {
        if (args[0] === 'run') {
          const calls = runCalls++;
          return {
            status: 0,
            stdout: JSON.stringify(
              calls === 0
                ? [
                    {
                      databaseId: 7,
                      headSha: 'b'.repeat(40),
                      status: 'completed',
                      conclusion: 'failure',
                      createdAt: '2026-12-30T00:00:00Z'
                    }
                  ]
                : [
                    {
                      databaseId: 8,
                      headSha: sha,
                      status: 'completed',
                      conclusion: 'success',
                      createdAt: '2026-12-30T00:00:01Z'
                    }
                  ]
            ),
            stderr: ''
          };
        }
        return {
          status: 0,
          stdout: JSON.stringify({
            isDraft: true,
            assets: [
              { name: 'StudyDesk-Setup-0.7.10-x64.exe' },
              { name: 'StudyDesk-0.7.10-win-x64-portable.zip' },
              { name: 'SHA256SUMS-windows.txt' }
            ]
          }),
          stderr: ''
        };
      }
    };
    let runCalls = 0;
    const result = await releaseLib.waitForWindowsRelease({
      exec,
      repoSlug: 'studydesk/studydesk',
      tag: 'v0.7.10',
      version: '0.7.10',
      releaseSha: sha,
      timeoutMs: 30,
      intervalMs: 10,
      now: () => now,
      sleep: async (ms: number) => {
        now += ms;
      }
    });
    expect(result.run.databaseId).toBe(8);
    expect(JSON.stringify(result.release)).toContain('SHA256SUMS-windows.txt');

    await expect(
      releaseLib.waitForWindowsRelease({
        exec: {
          async: async () => ({
            status: 0,
            stdout: JSON.stringify([
              {
                databaseId: 9,
                headSha: sha,
                status: 'completed',
                conclusion: 'failure',
                createdAt: '2026-12-30T00:00:00Z'
              }
            ]),
            stderr: ''
          })
        },
        repoSlug: 'studydesk/studydesk',
        tag: 'v0.7.10',
        version: '0.7.10',
        releaseSha: sha,
        timeoutMs: 30,
        intervalMs: 10,
        now: () => 0,
        sleep: async () => undefined
      })
    ).rejects.toThrow(/Windows CI 未通过/);
  });
});

describe('release:public execute orchestration with a real bare remote', () => {
  function makeExecuteDeps() {
    const root = makeTmpDir('sd-public-execute-');
    const dev = path.join(root, 'dev');
    const seed = path.join(root, 'seed');
    const bare = path.join(root, 'public.git');
    fs.mkdirSync(seed, { recursive: true });
    git(seed, ['init', '-q', '-b', 'main']);
    fs.writeFileSync(
      path.join(seed, 'package.json'),
      JSON.stringify({
        name: 'studydesk',
        productName: 'StudyDesk',
        version: '0.7.9',
        private: true,
        license: 'GPL-3.0-only'
      })
    );
    git(seed, ['add', '.']);
    git(seed, ['commit', '-q', '-m', 'public main']);
    git(root, ['clone', '-q', '--bare', seed, bare]);
    git(root, ['clone', '-q', bare, dev]);
    git(dev, ['config', 'user.name', 'Fixture Author']);
    git(dev, ['config', 'user.email', 'fixture@example.invalid']);
    // Create a realistic public-main base with all exported required docs.
    for (const rel of [
      'LICENSE',
      'README.md',
      'CONTRIBUTING.md',
      'SECURITY.md',
      'PRIVACY.md',
      'CHANGELOG.md'
    ]) {
      fs.writeFileSync(
        path.join(dev, rel),
        rel === 'LICENSE' ? fs.readFileSync(path.join(REPO_ROOT, 'LICENSE')) : `# ${rel}\n`
      );
    }
    fs.mkdirSync(path.join(dev, 'extension'), { recursive: true });
    fs.writeFileSync(
      path.join(dev, 'extension', 'manifest.json'),
      JSON.stringify({ manifest_version: 3, name: 'StudyDesk', version: '0.7.9' })
    );
    fs.writeFileSync(path.join(dev, '.gitignore'), '.release-stage/\n');
    git(dev, ['add', '.']);
    git(dev, ['commit', '-q', '-m', 'public docs']);
    git(dev, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
    const publicMainSha = git(dev, ['rev-parse', 'HEAD']);

    const snapshot = path.join(root, 'snapshot');
    fs.mkdirSync(snapshot, { recursive: true });
    const snapshotFiles: Record<string, string> = {
      'package.json': `${JSON.stringify(
        {
          name: 'studydesk',
          productName: 'StudyDesk',
          version: '0.7.9',
          private: false,
          license: 'GPL-3.0-only'
        },
        null,
        2
      )}\n`,
      'extension/manifest.json': JSON.stringify({
        manifest_version: 3,
        name: 'StudyDesk',
        version: '0.7.9'
      }),
      LICENSE: fs.readFileSync(path.join(REPO_ROOT, 'LICENSE'), 'utf8'),
      'README.md': '# README\n',
      'CONTRIBUTING.md': '# CONTRIBUTING\n',
      'SECURITY.md': '# SECURITY\n',
      'PRIVACY.md': '# PRIVACY\n',
      'CHANGELOG.md': '# CHANGELOG\n',
      '.github/workflows/build-windows.yml': fs.readFileSync(
        path.join(REPO_ROOT, '.github', 'workflows', 'build-windows.yml'),
        'utf8'
      ),
      'scripts/mcp-guide.mjs': "export const STUDYDESK_SERVER_VERSION = '0.7.9';\n",
      'scripts/notes-mcp-server.mjs': "serverInfo: { name: 'studydesk-notes', version: '0.7.9' }\n",
      'scripts/mcp.mjs': "clientInfo: { name: 'studydesk-mcp-check', version: '0.7.9' }\n",
      'package-lock.json': JSON.stringify({
        name: 'studydesk',
        version: '0.7.9',
        packages: { '': { version: '0.7.9' } }
      }),
      'README.zh-CN.md': '当前版本：**0.7.9**。\n',
      'THIRD_PARTY_NOTICES.md': '(StudyDesk 0.7.9).\n',
      '.github/ISSUE_TEMPLATE/bug_report.yml': "placeholder: '0.7.9'\n",
      'tests/unit/v075ChromeExt.test.ts': "toBe('0.7.9');\n",
      'tests/unit/v075AstraR5DistillShell.test.ts': "it('0.7.9');\n",
      'tests/unit/v075CaptionOutlineGuide.test.ts': "toBe('0.7.9');\n",
      'tests/unit/v075McpUpgrade.test.ts': "version: '0.7.9';\n",
      'tests/e2e/live-chrome-ext-bridge.spec.ts': '// 0.7.9\n',
      'resources/icons/StudyDesk.ico': fs
        .readFileSync(path.join(REPO_ROOT, 'resources', 'icons', 'StudyDesk.ico'))
        .toString('base64'),
      'resources/icons/StudyDesk-256.png': fs
        .readFileSync(path.join(REPO_ROOT, 'resources', 'icons', 'StudyDesk-256.png'))
        .toString('base64'),
      'extension/icons/icon16.png': fs
        .readFileSync(path.join(REPO_ROOT, 'extension', 'icons', 'icon16.png'))
        .toString('base64'),
      'extension/icons/icon32.png': fs
        .readFileSync(path.join(REPO_ROOT, 'extension', 'icons', 'icon32.png'))
        .toString('base64'),
      'extension/icons/icon48.png': fs
        .readFileSync(path.join(REPO_ROOT, 'extension', 'icons', 'icon48.png'))
        .toString('base64'),
      'extension/icons/icon128.png': fs
        .readFileSync(path.join(REPO_ROOT, 'extension', 'icons', 'icon128.png'))
        .toString('base64')
    };
    const logs: string[] = [];
    const commands: string[] = [];
    let execCalls = 0;
    const exec = (
      command: string,
      args: string[],
      options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
    ) => {
      const line = [command, ...args].join(' ');
      commands.push(line);
      execCalls += 1;
      if (command === 'git') {
        const result = spawnSync(command, args, {
          cwd: dev,
          encoding: 'utf8',
          env: options.env ?? process.env,
          timeout: 20_000
        });
        const out = {
          status: result.status ?? 1,
          stdout: result.stdout ?? '',
          stderr: result.stderr ?? '',
          signal: result.signal,
          error: result.error
        };
        if (args.includes('ls-remote')) {
          if (
            args.includes('--heads') &&
            args.some((arg) => arg.startsWith('refs/heads/')) === false
          ) {
            return out;
          }
        }
        return out;
      }
      return { status: 0, stdout: '', stderr: '', signal: null, error: null };
    };
    const exportSnapshot = async ({ outDir }: { outDir: string }) => {
      fs.mkdirSync(outDir, { recursive: true });
      for (const [rel, content] of Object.entries(snapshotFiles)) {
        const dest = path.join(outDir, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, /\.(png|ico)$/.test(rel) ? Buffer.from(content, 'base64') : content);
      }
    };
    const deps = {
      repoRoot: dev,
      platform: 'darwin',
      env: { PATH: process.env.PATH ?? '' },
      exec,
      exportSnapshot,
      smokeTest: async () => ({
        ok: true,
        healthStatus: 200,
        kbStatus: 200,
        toolCount: 46,
        demoToolCount: 46,
        exitCode: 0,
        durationMs: 100
      }),
      stdout: { write: (chunk: string) => (logs.push(chunk), true) },
      stderr: { write: (chunk: string) => (logs.push(chunk), true) },
      sleep: async () => undefined
    };
    return {
      root,
      dev,
      bare,
      publicMainSha,
      deps,
      logs,
      commands,
      exportSnapshot,
      snapshot,
      get execCalls() {
        return execCalls;
      }
    };
  }

  it('creates a Draft, dispatches CI, verifies three assets, then publishes and closes Issues', async () => {
    const fx = makeExecuteDeps();
    let runSha = '';
    let ciReady = false;
    const exec = (
      command: string,
      args: string[],
      options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
    ) => {
      if (command === 'gh') {
        if (args[0] === 'repo' && args[1] === 'view') {
          return { status: 0, stdout: 'studydesk/studydesk\n', stderr: '' };
        }
        if (args[0] === 'run' && args[1] === 'list') {
          runSha = args[args.indexOf('--commit') + 1] ?? '';
          ciReady = true;
          const pushedSha =
            fx.commands
              .find((line) => line.includes('git rev-parse HEAD'))
              ?.split(/\s+/)
              .pop() ?? '';
          return {
            status: 0,
            stdout: JSON.stringify([
              {
                databaseId: 42,
                // The CI runs against the published snapshot SHA, which is
                // created only after this query; match by waiting for the mock
                // to see the atomic push and returning that SHA.
                headSha:
                  fx.commands
                    .find((line) => line.includes('git push --atomic'))
                    ?.split(/\s+/)
                    .find((part) => /^[0-9a-f]{40}:refs\/heads\/main$/.test(part))
                    ?.split(':')[0] ?? pushedSha,
                status: ciReady ? 'completed' : 'in_progress',
                conclusion: ciReady ? 'success' : null,
                createdAt: '2026-12-30T00:00:00Z'
              }
            ]),
            stderr: ''
          };
        }
        if (args[0] === 'run' && args[1] === 'view') {
          return {
            status: 0,
            stdout: JSON.stringify({
              assets: [
                { name: 'StudyDesk-Setup-0.7.9-x64.exe' },
                { name: 'StudyDesk-0.7.9-win-x64-portable.zip' },
                { name: 'SHA256SUMS-windows.txt' }
              ]
            }),
            stderr: ''
          };
        }
        if (args[0] === 'release' && args[1] === 'view') {
          return {
            status: 0,
            stdout: JSON.stringify({
              isDraft: false,
              url: 'https://github.com/studydesk/studydesk/releases/tag/v0.7.9',
              assets: [
                { name: 'StudyDesk-Setup-0.7.9-x64.exe' },
                { name: 'StudyDesk-0.7.9-win-x64-portable.zip' },
                { name: 'SHA256SUMS-windows.txt' }
              ]
            }),
            stderr: ''
          };
        }
        return { status: 0, stdout: '', stderr: '', signal: null, error: null };
      }
      const isGate =
        command !== 'git' &&
        (args.includes('run') ||
          args.includes('test') ||
          args.some((arg) => String(arg).includes('package-win.mjs')));
      const isMacPackage = args.some((arg) => String(arg).includes('package:mac:dmg'));
      const [mappedCommand, ...mappedArgs] = isGate
        ? ['node', '-e', 'process.exit(0)']
        : isMacPackage && options.cwd
          ? [
              'node',
              '-e',
              `const fs=require('fs'),path=require('path');const d=path.join(process.env.SD_CWD,'dist-app');fs.mkdirSync(path.join(d,'StudyDesk.app','Contents','MacOS'),{recursive:true});fs.writeFileSync(path.join(d,'StudyDesk.app','Contents','MacOS','StudyDesk'),'fake');fs.writeFileSync(path.join(d,'StudyDesk-0.7.9-macos-arm64.dmg'),'fake-dmg');`
            ]
          : [command, ...args];
      const result = spawnSync(mappedCommand, mappedArgs, {
        cwd: options.cwd ?? fx.dev,
        encoding: 'utf8',
        env:
          isMacPackage && options.cwd
            ? { ...(options.env ?? process.env), SD_CWD: options.cwd }
            : (options.env ?? process.env),
        timeout: 20_000
      });
      return {
        status: result.status ?? 1,
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? '',
        signal: result.signal,
        error: result.error
      };
    };
    const exportSnapshot = async ({ outDir }: { outDir: string }) => {
      await fx.exportSnapshot({ outDir });
    };
    const execWithFakeBuild = (
      command: string,
      args: string[],
      options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
    ) => {
      if (command === 'git' && args.includes('remote') && args.includes('get-url')) {
        return {
          status: 0,
          stdout: 'https://github.com/studydesk/studydesk.git\n',
          stderr: '',
          signal: null,
          error: null
        };
      }
      if (command === 'gh') {
        if (args[0] === 'run' && args[1] === 'list') {
          const sha = args[args.indexOf('--commit') + 1] ?? '';
          runSha = sha;
          return {
            status: 0,
            stdout: JSON.stringify([
              {
                databaseId: 42,
                headSha: sha,
                status: 'completed',
                conclusion: 'success',
                createdAt: '2026-12-30T00:00:00Z'
              }
            ]),
            stderr: '',
            signal: null,
            error: null
          };
        }
        if (args[0] === 'release' && args[1] === 'view') {
          return {
            status: 0,
            stdout: JSON.stringify({
              isDraft: false,
              url: 'https://github.com/studydesk/studydesk/releases/tag/v0.7.9',
              assets: [
                { name: 'StudyDesk-0.7.9-win-x64-portable.zip' },
                { name: 'StudyDesk-Setup-0.7.9-x64.exe' },
                { name: 'SHA256SUMS-windows.txt' }
              ]
            }),
            stderr: '',
            signal: null,
            error: null
          };
        }
      }
      if (args.some((arg) => String(arg).includes('package:mac:dmg'))) {
        const workdir = options.cwd ?? fx.dev;
        fs.mkdirSync(path.join(workdir, 'dist-app', 'StudyDesk.app', 'Contents', 'MacOS'), {
          recursive: true
        });
        fs.writeFileSync(
          path.join(workdir, 'dist-app', 'StudyDesk.app', 'Contents', 'MacOS', 'StudyDesk'),
          'fake'
        );
        fs.writeFileSync(
          path.join(workdir, 'dist-app', 'StudyDesk-0.7.9-macos-arm64.dmg'),
          'fake-dmg'
        );
        return { status: 0, stdout: '', stderr: '', signal: null, error: null };
      }
      if (command === '/usr/bin/codesign' && args[0] === '-dv') {
        return { status: 0, stdout: '', stderr: 'Signature=adhoc\n', signal: null, error: null };
      }
      if (command === '/usr/bin/codesign' && args[0] === '--verify') {
        return { status: 0, stdout: '', stderr: '', signal: null, error: null };
      }
      if (args[0] === 'run' && args[1] === 'typecheck') {
        return { status: 0, stdout: '', stderr: '', signal: null, error: null };
      }
      return exec(command, args, options);
    };
    const result = await releaseLib.runReleasePublic({
      argv: [
        '--version',
        '0.7.9',
        '--execute',
        '--no-draft',
        '--win-mode',
        'ci',
        '--close-issues',
        '16'
      ],
      deps: {
        ...fx.deps,
        exec: execWithFakeBuild,
        exportSnapshot,
        windowsCiTimeoutMs: 5_000,
        windowsCiPollMs: 1,
        sleep: async () => undefined
      }
    });
    expect(result.ok, fx.logs.join('')).toBe(true);
    expect(result.published).toBe(true);
    expect(result.draft).toBe(false);
    expect(result.tag).toBe('v0.7.9');
    expect(result.publicMainSha).toBeTruthy();
    expect(result.releaseCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(runSha).toMatch(/^[0-9a-f]{40}$/);
  });

  it('retains staged artifacts, release SHA and resume guidance when gh fails after push', async () => {
    const fx = makeExecuteDeps();
    const tmpBase = path.join(fx.root, 'tmp');
    fs.mkdirSync(tmpBase, { recursive: true });
    const exec = (
      command: string,
      args: string[],
      options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
    ) => {
      if (command === 'gh') {
        if (args[0] === 'repo' && args[1] === 'view') {
          return { status: 0, stdout: 'studydesk/studydesk\n', stderr: '' };
        }
        if (args[0] === 'release' && args[1] === 'create') {
          return { status: 1, stdout: '', stderr: 'simulated gh release outage' };
        }
        return { status: 0, stdout: '', stderr: '' };
      }
      if (command === 'git') {
        if (args.includes('remote') && args.includes('get-url')) {
          return {
            status: 0,
            stdout: 'https://github.com/studydesk/studydesk.git\n',
            stderr: ''
          };
        }
        const result = spawnSync('git', args, {
          cwd: fx.dev,
          encoding: 'utf8',
          env: options.env ?? process.env,
          timeout: 20_000
        });
        return {
          status: result.status ?? 1,
          stdout: result.stdout ?? '',
          stderr: result.stderr ?? '',
          signal: result.signal,
          error: result.error
        };
      }
      if (args.some((arg) => String(arg).includes('package:mac:dmg')) && options.cwd) {
        const dist = path.join(options.cwd, 'dist-app');
        fs.mkdirSync(path.join(dist, 'StudyDesk.app', 'Contents', 'MacOS'), { recursive: true });
        fs.writeFileSync(
          path.join(dist, 'StudyDesk.app', 'Contents', 'MacOS', 'StudyDesk'),
          'fake'
        );
        fs.writeFileSync(path.join(dist, 'StudyDesk-0.7.9-macos-arm64.dmg'), 'fake-dmg');
        return { status: 0, stdout: '', stderr: '' };
      }
      if (command === '/usr/bin/codesign') {
        return {
          status: 0,
          stdout: '',
          stderr: args[0] === '-dv' ? 'Signature=adhoc\n' : ''
        };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    const result = await releaseLib.runReleasePublic({
      argv: ['--version', '0.7.9', '--execute', '--win-mode', 'skip', '--draft'],
      deps: {
        ...fx.deps,
        exec,
        tmpDir: tmpBase
      }
    });
    expect(result.ok).toBe(false);
    expect(result.releaseCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(result.error.message).toMatch(/gh release create/);
    expect(result.stageRoot).toBeTruthy();
    expect(fs.existsSync(path.join(result.stageRoot, 'RELEASE_NOTES.md'))).toBe(true);
    expect(fs.existsSync(path.join(result.stageRoot, 'StudyDesk-0.7.9-macos-arm64.dmg'))).toBe(
      true
    );
    const output = fx.logs.join('');
    expect(output).toContain('续传指引');
    expect(output).toContain(result.releaseCommit);
    expect(output).toContain('保留产物');
  });
});

describe('process timeout and process-group diagnostics', () => {
  it('reports empty-stderr timeouts with the exact command, budget, and signal', async () => {
    const started = Date.now();
    const result = await spawnCommand(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      timeoutMs: 1_000,
      env: process.env
    });
    expect(Date.now() - started).toBeLessThan(6_000);
    expect(result.status).not.toBe(0);
    expect(result.signal).toMatch(/SIG(?:TERM|KILL)/);
    expect(result.stderr).toBe('');
    expect(result.error?.message).toContain('命令超时（预算 1000ms，信号');
    expect(result.error?.message).toContain('setInterval');
  });

  it('kills a SIGTERM-ignoring descendant in the process group before returning', async () => {
    const started = Date.now();
    const marker = path.join(makeTmpDir('sd-pgroup-'), 'alive.marker');
    const childCode = ["process.on('SIGTERM', () => {});", 'setInterval(() => {}, 1000);'].join(
      ' '
    );
    const leaderCode = [
      "const { spawn } = require('node:child_process');",
      `const child = spawn(process.execPath, ['-e', ${JSON.stringify(childCode)}], { stdio: 'inherit' });`,
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(child.pid));`,
      "process.on('SIGTERM', () => process.exit(0));",
      'setInterval(() => {}, 1000);'
    ].join(' ');
    const result = await spawnCommand(process.execPath, ['-e', leaderCode], {
      timeoutMs: 1_000,
      env: process.env
    });
    expect(result.status).not.toBe(0);
    expect(result.error?.message).toContain('命令超时');
    expect(Date.now() - started).toBeLessThan(12_000);
    expect(fs.existsSync(marker)).toBe(true);
    const childPid = Number.parseInt(fs.readFileSync(marker, 'utf8'), 10);
    expect(Number.isInteger(childPid)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 200));
    let alive = true;
    try {
      process.kill(childPid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });
});

describe('public snapshot commit and atomic push (offline two-repo harness)', () => {
  function setupRepos() {
    const root = makeTmpDir('sd-two-repos-');
    const dev = path.join(root, 'dev');
    const publicBare = path.join(root, 'public.git');
    const seed = path.join(root, 'seed');
    const work = path.join(root, 'work');
    for (const dir of [dev, seed]) fs.mkdirSync(dir, { recursive: true });
    git(seed, ['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(seed, 'package.json'), JSON.stringify({ version: '0.7.9' }));
    git(seed, ['add', '.']);
    git(seed, ['commit', '-q', '-m', 'public base']);
    fs.writeFileSync(path.join(seed, 'obsolete.txt'), 'delete me\n');
    git(seed, ['add', '.']);
    git(seed, ['commit', '-q', '-m', 'public obsolete']);
    git(root, ['clone', '-q', '--bare', seed, publicBare]);
    git(root, ['clone', '-q', publicBare, work]);
    const publicMainSha = git(work, ['rev-parse', 'HEAD']);

    git(dev, ['init', '-q', '-b', 'main']);
    fs.writeFileSync(
      path.join(dev, 'package.json'),
      `${JSON.stringify(
        { name: 'studydesk', productName: 'StudyDesk', version: '0.7.9', private: true },
        null,
        2
      )}\n`
    );
    fs.mkdirSync(path.join(dev, 'docs', 'evidence'), { recursive: true });
    fs.writeFileSync(path.join(dev, 'docs', 'evidence', 'private.txt'), 'private evidence\n');
    fs.writeFileSync(path.join(dev, 'README.md'), '# StudyDesk\n');
    git(dev, ['add', '.']);
    git(dev, ['commit', '-q', '-m', 'dev private history']);
    const devSha = git(dev, ['rev-parse', 'HEAD']);

    return { root, dev, publicBare, work, publicMainSha, devSha };
  }

  it('builds a whitelisted single-parent snapshot commit and pushes branch+tag atomically', () => {
    const { root, dev, publicBare, publicMainSha, devSha } = setupRepos();
    const snapshot = path.join(root, 'snapshot');
    fs.mkdirSync(snapshot, { recursive: true });
    fs.writeFileSync(path.join(snapshot, 'package.json'), JSON.stringify({ version: '0.7.10' }));
    fs.writeFileSync(path.join(snapshot, 'README.md'), '# StudyDesk public\n');
    fs.mkdirSync(path.join(snapshot, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(snapshot, 'scripts', 'run.sh'), '#!/bin/sh\necho run\n');
    fs.chmodSync(path.join(snapshot, 'scripts', 'run.sh'), 0o755);

    const exec = (command: string, args: string[], options: Record<string, unknown> = {}) => {
      const result = spawnSync(command, args, {
        encoding: 'utf8',
        env: options.env as NodeJS.ProcessEnv | undefined,
        timeout: options.timeoutMs as number | undefined
      });
      return {
        status: result.status ?? 1,
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? '',
        signal: result.signal,
        error: result.error
      };
    };
    git(dev, ['fetch', '-q', publicBare, 'refs/heads/main:refs/studydesk-release/public-main']);
    const commit = releaseLib.createPublicSnapshotCommit({
      exec,
      repoRoot: dev,
      snapshotDir: snapshot,
      includedFiles: ['README.md', 'package.json', 'scripts/run.sh'],
      parentSha: publicMainSha,
      identity: { name: 'StudyDesk Release', email: 'release@studydesk.dev' },
      message: 'chore(release): StudyDesk v0.7.10',
      env: { PATH: process.env.PATH ?? '' },
      tmpDir: root
    });
    expect(commit.releaseSha).toMatch(/^[0-9a-f]{40}$/);
    expect(commit.parentSha).toBe(publicMainSha);
    expect(commit.treeSha).toBe(git(dev, ['rev-parse', `${commit.releaseSha}^{tree}`]));
    const parentFields = git(dev, ['rev-list', '--parents', '-n', '1', commit.releaseSha]).split(
      ' '
    );
    expect(parentFields).toEqual([commit.releaseSha, publicMainSha]);
    expect(git(dev, ['rev-list', '--count', `${publicMainSha}..${commit.releaseSha}`])).toBe('1');
    const files = git(dev, ['ls-tree', '-r', '--name-only', commit.releaseSha])
      .split(/\r?\n/)
      .sort();
    expect(files).toEqual(['README.md', 'package.json', 'scripts/run.sh']);
    expect(git(dev, ['ls-tree', commit.releaseSha, 'scripts/run.sh'])).toContain('100755');
    const author = git(dev, ['log', '-1', '--format=%an <%ae>|%cn <%ce>', commit.releaseSha]);
    expect(author).toBe(
      'StudyDesk Release <release@studydesk.dev>|StudyDesk Release <release@studydesk.dev>'
    );
    // The developer branch still points at its private history.
    expect(git(dev, ['rev-parse', 'HEAD'])).toBe(devSha);
    // No local tag/branch was created by the snapshot commit.
    expect(() => git(dev, ['rev-parse', '--verify', 'refs/tags/v0.7.10'])).toThrow();

    // P1-05: freeze after scanning, mutate the snapshot, then commit the frozen
    // tree. The published bytes must equal the scanned bytes, not the build.
    const treeSnapshot = path.join(root, 'tree-snapshot');
    fs.mkdirSync(treeSnapshot, { recursive: true });
    fs.writeFileSync(path.join(treeSnapshot, 'README.md'), '# scanned bytes\n');
    fs.writeFileSync(
      path.join(treeSnapshot, 'package.json'),
      JSON.stringify({ version: '0.7.10', license: 'GPL-3.0-only' })
    );
    const frozen = releaseLib.freezeSnapshotTree({
      exec,
      repoRoot: dev,
      snapshotDir: treeSnapshot,
      includedFiles: ['README.md', 'package.json'],
      tmpDir: root,
      env: { PATH: process.env.PATH ?? '' }
    });
    fs.writeFileSync(path.join(treeSnapshot, 'README.md'), '# build overwrote me\n');
    fs.mkdirSync(path.join(treeSnapshot, 'dist-app'), { recursive: true });
    fs.writeFileSync(path.join(treeSnapshot, 'dist-app', 'artifact.dmg'), 'build only');
    const frozenCommit = releaseLib.createPublicSnapshotCommit({
      exec,
      repoRoot: dev,
      snapshotDir: treeSnapshot,
      includedFiles: ['README.md', 'package.json'],
      parentSha: publicMainSha,
      identity: { name: 'StudyDesk Release', email: 'release@studydesk.dev' },
      message: 'chore(release): StudyDesk v0.7.10',
      frozenTree: frozen,
      env: { PATH: process.env.PATH ?? '' },
      tmpDir: root
    });
    expect(frozenCommit.treeSha).toBe(frozen.treeSha);
    expect(git(dev, ['show', `${frozenCommit.releaseSha}:README.md`])).toBe('# scanned bytes');
    expect(() => git(dev, ['show', `${frozenCommit.releaseSha}:dist-app/artifact.dmg`])).toThrow();
    expect(git(dev, ['ls-tree', '-r', '--name-only', frozenCommit.releaseSha]).split('\n')).toEqual(
      ['README.md', 'package.json']
    );

    const plan = releaseLib.buildAtomicPublicPushPlan({
      remote: publicBare,
      releaseSha: commit.releaseSha,
      branch: 'main',
      tag: 'v0.7.10'
    });
    expect(plan.args).toEqual([
      'push',
      '--atomic',
      '--no-follow-tags',
      publicBare,
      `${commit.releaseSha}:refs/heads/main`,
      `${commit.releaseSha}:refs/tags/v0.7.10`
    ]);
    git(dev, plan.args);
    expect(git(dev, ['ls-remote', publicBare, 'refs/heads/main'])).toContain(commit.releaseSha);
    expect(git(dev, ['ls-remote', publicBare, 'refs/tags/v0.7.10'])).toContain(commit.releaseSha);
    expect(git(dev, ['show', `${commit.releaseSha}:package.json`])).toContain('"0.7.10"');
    expect(() => git(dev, ['show', `${commit.releaseSha}:docs/evidence/private.txt`])).toThrow();
    // The previously deleted public file stays absent.
    expect(() => git(dev, ['show', `${commit.releaseSha}:obsolete.txt`])).toThrow();
  });

  it('rejects a stale public main instead of force-pushing, and a diverged main is not overwritten', () => {
    const { root, dev, publicBare, publicMainSha } = setupRepos();
    const snapshot = path.join(root, 'snapshot2');
    fs.mkdirSync(snapshot, { recursive: true });
    fs.writeFileSync(path.join(snapshot, 'README.md'), '# snapshot\n');
    const exec = (command: string, args: string[], options: Record<string, unknown> = {}) => {
      const result = spawnSync(command, args, {
        encoding: 'utf8',
        env: options.env as NodeJS.ProcessEnv | undefined,
        timeout: options.timeoutMs as number | undefined
      });
      return {
        status: result.status ?? 1,
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? '',
        signal: result.signal,
        error: result.error
      };
    };
    git(dev, ['fetch', '-q', publicBare, 'refs/heads/main:refs/studydesk-release/public-main']);
    const commit = releaseLib.createPublicSnapshotCommit({
      exec,
      repoRoot: dev,
      snapshotDir: snapshot,
      includedFiles: ['README.md'],
      parentSha: publicMainSha,
      identity: { name: 'StudyDesk Release', email: 'release@studydesk.dev' },
      message: 'chore(release): v0.7.10',
      env: { PATH: process.env.PATH ?? '' },
      tmpDir: root
    });
    // Advance public main behind our back.
    const other = path.join(root, 'other');
    git(root, ['clone', '-q', publicBare, other]);
    fs.writeFileSync(path.join(other, 'raced.txt'), 'raced\n');
    git(other, ['add', '.']);
    git(other, ['commit', '-q', '-m', 'raced public main']);
    const racedSha = git(other, ['rev-parse', 'HEAD']);
    git(other, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
    const attempt = spawnSync(
      'git',
      [
        'push',
        '--atomic',
        '--no-follow-tags',
        publicBare,
        `${commit.releaseSha}:refs/heads/main`,
        `${commit.releaseSha}:refs/tags/v0.7.10`
      ],
      { cwd: dev, encoding: 'utf8' }
    );
    expect(attempt.status).not.toBe(0);
    expect(git(dev, ['ls-remote', publicBare, 'refs/heads/main'])).toContain(racedSha);
    expect(git(dev, ['ls-remote', publicBare, 'refs/tags/v0.7.10'])).toBe('');
  });

  it('verifies the public release graph rejects extra parents/local tags and accepts a clean snapshot', () => {
    const { root, dev, publicBare, publicMainSha } = setupRepos();
    git(dev, ['fetch', '-q', publicBare, 'refs/heads/main:refs/studydesk-release/public-main']);
    const snapshot = path.join(root, 'snapshot3');
    fs.mkdirSync(snapshot, { recursive: true });
    fs.writeFileSync(path.join(snapshot, 'README.md'), '# snapshot3\n');
    const exec = (command: string, args: string[], options: Record<string, unknown> = {}) => {
      const result = spawnSync(command, args, {
        encoding: 'utf8',
        env: options.env as NodeJS.ProcessEnv | undefined,
        timeout: options.timeoutMs as number | undefined
      });
      return {
        status: result.status ?? 1,
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? '',
        signal: result.signal,
        error: result.error
      };
    };
    const commit = releaseLib.createPublicSnapshotCommit({
      exec,
      repoRoot: dev,
      snapshotDir: snapshot,
      includedFiles: ['README.md'],
      parentSha: publicMainSha,
      identity: { name: 'StudyDesk Release', email: 'release@studydesk.dev' },
      message: 'chore(release): v0.7.11',
      env: { PATH: process.env.PATH ?? '' },
      tmpDir: root
    });
    expect(
      releaseLib.verifyPublicReleaseGraph({
        exec,
        repoRoot: dev,
        publicMainSha,
        releaseSha: commit.releaseSha,
        tag: 'v0.7.11'
      })
    ).toEqual({ commitCount: 1, parentSha: publicMainSha, tag: 'v0.7.11' });
    // A local tag is forbidden: release must never pollute developer tags.
    git(dev, ['tag', 'v0.7.11', commit.releaseSha]);
    expect(() =>
      releaseLib.verifyPublicReleaseGraph({
        exec,
        repoRoot: dev,
        publicMainSha,
        releaseSha: commit.releaseSha,
        tag: 'v0.7.11'
      })
    ).toThrow(/本地已存在同名标签/);
  });

  it('fails before committing when an exported file is missing from the snapshot', () => {
    const { root, dev, publicBare, publicMainSha } = setupRepos();
    git(dev, ['fetch', '-q', publicBare, 'refs/heads/main:refs/studydesk-release/public-main']);
    const snapshot = path.join(root, 'snapshot-missing');
    fs.mkdirSync(snapshot, { recursive: true });
    fs.writeFileSync(path.join(snapshot, 'README.md'), '# present\n');
    const exec = (command: string, args: string[], options: Record<string, unknown> = {}) => {
      const result = spawnSync(command, args, {
        encoding: 'utf8',
        env: options.env as NodeJS.ProcessEnv | undefined,
        timeout: options.timeoutMs as number | undefined
      });
      return {
        status: result.status ?? 1,
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? '',
        signal: result.signal,
        error: result.error
      };
    };
    expect(() =>
      releaseLib.createPublicSnapshotCommit({
        exec,
        repoRoot: dev,
        snapshotDir: snapshot,
        includedFiles: ['README.md', 'package.json'],
        parentSha: publicMainSha,
        identity: { name: 'StudyDesk Release', email: 'release@studydesk.dev' },
        message: 'chore(release): v0.7.12',
        env: { PATH: process.env.PATH ?? '' },
        tmpDir: root
      })
    ).toThrow(/导出清单文件不存在：package\.json/);
  });
});

describe('version sync plan', () => {
  it('syncs package.json + package-lock + manifest + tools + docs without touching other fields', () => {
    const root = makeFakeRepo('0.7.8');
    const before = Object.fromEntries(
      releaseLib.VERSION_SYNC_TARGETS.map((target: { file: string }) => [
        target.file,
        fs.readFileSync(path.join(root, target.file), 'utf8')
      ])
    );
    const plan = releaseLib.planVersionSync({
      repoRoot: root,
      currentVersion: '0.7.8',
      nextVersion: '0.7.9'
    });
    expect(plan.problems).toEqual([]);
    expect(plan.missing).toEqual([]);
    expect(plan.ok).toBe(true);
    const written = releaseLib.applyVersionSync({ repoRoot: root, plan });
    expect(written).toContain('package.json');
    expect(written).toContain('extension/manifest.json');

    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    expect(pkg.version).toBe('0.7.9');
    expect(pkg.name).toBe('studydesk');
    expect(pkg.productName).toBe('StudyDesk');
    expect(pkg.license).toBe('GPL-3.0-only');

    const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
    expect(lock.version).toBe('0.7.9');
    expect(lock.packages[''].version).toBe('0.7.9');
    expect(lock.packages['node_modules/electron'].version).toBe('45.8.2');
    expect(lock.packages['node_modules/jpeg-js'].version).toBe('0.4.4');

    const manifest = JSON.parse(
      fs.readFileSync(path.join(root, 'extension/manifest.json'), 'utf8')
    );
    expect(manifest.version).toBe('0.7.9');
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.name).toBe('StudyDesk 捕获助手');

    expect(fs.readFileSync(path.join(root, 'scripts/mcp-guide.mjs'), 'utf8')).toContain(
      "STUDYDESK_SERVER_VERSION = '0.7.9'"
    );
    expect(fs.readFileSync(path.join(root, 'scripts/notes-mcp-server.mjs'), 'utf8')).toContain(
      "version: '0.7.9'"
    );
    expect(fs.readFileSync(path.join(root, 'scripts/mcp.mjs'), 'utf8')).toContain(
      "clientInfo: { name: 'studydesk-mcp-check', version: '0.7.9' }"
    );
    expect(fs.readFileSync(path.join(root, 'README.md'), 'utf8')).toContain(
      'Current release: **0.7.9**.'
    );
    expect(fs.readFileSync(path.join(root, 'README.zh-CN.md'), 'utf8')).toContain(
      '当前版本：**0.7.9**。'
    );
    expect(fs.readFileSync(path.join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8')).not.toContain(
      '0.7.8'
    );
    expect(fs.readFileSync(path.join(root, 'tests/unit/v075ChromeExt.test.ts'), 'utf8')).toContain(
      "toBe('0.7.9')"
    );

    // The sync is idempotent and rejects a second sync at the same target.
    const second = releaseLib.planVersionSync({
      repoRoot: root,
      currentVersion: '0.7.9',
      nextVersion: '0.7.9'
    });
    expect(second.unchanged).toBe(true);
    for (const target of releaseLib.VERSION_SYNC_TARGETS) {
      const beforeText = before[target.file];
      const afterText = fs.readFileSync(path.join(root, target.file), 'utf8');
      expect(afterText.length).toBeGreaterThanOrEqual(beforeText.length);
    }
  });

  it('fails closed when a version anchor is missing or drifted', () => {
    const root = makeFakeRepo('0.7.8', {
      'scripts/mcp-guide.mjs': "export const STUDYDESK_SERVER_VERSION = '0.7.7';\n"
    });
    const plan = releaseLib.planVersionSync({
      repoRoot: root,
      currentVersion: '0.7.8',
      nextVersion: '0.7.9'
    });
    expect(plan.ok).toBe(false);
    expect(plan.problems.join('\n')).toMatch(/scripts\/mcp-guide\.mjs/);
    expect(() => releaseLib.assertVersionSyncPlan(plan)).toThrow(/版本号同步计划校验失败/);
  });

  it('validates the sync only in a temp copy during dry-run', () => {
    const root = makeFakeRepo('0.7.8');
    const originalPkg = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
    const originalManifest = fs.readFileSync(path.join(root, 'extension/manifest.json'), 'utf8');
    const tempRoot = makeTmpDir('sd-sync-tmp-');
    const result = releaseLib.verifyVersionSyncInTempDir({
      repoRoot: root,
      currentVersion: '0.7.8',
      nextVersion: '0.7.9',
      targets: makeSyncTargets(),
      tmpDir: tempRoot
    });
    expect(result.ok).toBe(true);
    expect(result.checkedFiles).toContain('package.json');
    // The real working tree is untouched by dry-run validation.
    expect(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).toBe(originalPkg);
    expect(fs.readFileSync(path.join(root, 'extension/manifest.json'), 'utf8')).toBe(
      originalManifest
    );
    expect(fs.readdirSync(tempRoot)).toEqual([]);
  });

  it('after #23 only mcp-guide owns the version literal; imports and absent pins are healthy', () => {
    const root = makeFakeRepo('0.7.9', {
      'scripts/notes-mcp-server.mjs': [
        "import { STUDYDESK_SERVER_VERSION } from './mcp-guide.mjs';",
        "export const init = { serverInfo: { name: 'studydesk-notes', version: STUDYDESK_SERVER_VERSION } };",
        ''
      ].join('\n'),
      'scripts/mcp.mjs': [
        "import { STUDYDESK_SERVER_VERSION } from './mcp-guide.mjs';",
        "const init = { clientInfo: { name: 'studydesk-mcp-check', version: STUDYDESK_SERVER_VERSION } };",
        ''
      ].join('\n'),
      // Lane B moved a test pin to a shared import before the release upgrade.
      'tests/unit/v075CaptionOutlineGuide.test.ts':
        "import { STUDYDESK_SERVER_VERSION } from '../../scripts/mcp-guide.mjs';\nexpect(STUDYDESK_SERVER_VERSION).toBeTruthy();\n"
    });
    const plan = releaseLib.planVersionSync({
      repoRoot: root,
      currentVersion: '0.7.9',
      nextVersion: '0.7.10'
    });
    expect(plan.problems).toEqual([]);
    expect(plan.missing).toEqual([]);
    expect(plan.ok).toBe(true);
    const changed = new Set(plan.changes.map((entry: { file: string }) => entry.file));
    expect(changed.has('scripts/mcp-guide.mjs')).toBe(true);
    expect(changed.has('scripts/notes-mcp-server.mjs')).toBe(false);
    expect(changed.has('scripts/mcp.mjs')).toBe(false);
    expect(changed.has('tests/unit/v075CaptionOutlineGuide.test.ts')).toBe(false);
    releaseLib.assertVersionSyncPlan(plan);
    releaseLib.applyVersionSync({ repoRoot: root, plan });
    expect(fs.readFileSync(path.join(root, 'scripts/mcp-guide.mjs'), 'utf8')).toContain(
      "STUDYDESK_SERVER_VERSION = '0.7.10'"
    );
    expect(fs.readFileSync(path.join(root, 'scripts/notes-mcp-server.mjs'), 'utf8')).toContain(
      'version: STUDYDESK_SERVER_VERSION'
    );
  });
});

describe('redline and author metadata hard gates', () => {
  // Synthetic literals only (never real personal identity); assembled to avoid
  // matching the scanner's own source patterns.
  const syntheticUser = 'sample-owner';
  const syntheticHost = ['sample-host', 'local'].join('.');
  const syntheticVault = ['', 'Users', syntheticUser, 'secret'].join('/');

  it('collects runtime redline terms from local identity without leaking tiny tokens', () => {
    expect(
      releaseLib.collectRuntimeRedlineTerms({
        username: syntheticUser,
        hostname: syntheticHost
      })
    ).toEqual([syntheticUser, syntheticHost]);
    expect(releaseLib.collectRuntimeRedlineTerms({ username: 'ab', hostname: 'x' })).toEqual([]);
    expect(
      releaseLib.collectRuntimeRedlineTerms({ username: 'localhost', hostname: 'localhost' })
    ).toEqual([]);
  });

  it('blocks personal paths, private hostnames, tokens, and the local username in commit headers', () => {
    const commits = [
      {
        hash: 'a'.repeat(40),
        authorName: syntheticUser,
        authorEmail: `${syntheticUser}@${syntheticHost}`,
        committerName: 'Demo User',
        committerEmail: 'demo@example.com',
        message: `chore: local build on ${syntheticVault}`
      }
    ];
    const violations = releaseLib.scanCommitHeaders(commits, {
      extraTerms: [syntheticUser],
      username: syntheticUser
    });
    const fields = new Set(violations.map((item: { field: string }) => item.field));
    expect(fields.has('author-name')).toBe(true);
    expect(fields.has('author-email')).toBe(true);
    expect(fields.has('message')).toBe(true);
    expect(violations.map((item: { rule: string }) => item.rule)).toContain('personal-home-path');
    expect(violations.map((item: { rule: string }) => item.rule)).toContain('local-hostname');
    expect(violations.map((item: { rule: string }) => item.rule)).toContain('local-username');
  });

  it('passes clean neutral author metadata and clean commit messages', () => {
    const commits = [
      {
        hash: 'b'.repeat(40),
        authorName: 'StudyDesk Release',
        authorEmail: 'release@studydesk.dev',
        committerName: 'StudyDesk Release',
        committerEmail: 'release@studydesk.dev',
        message: 'feat(mcp): expose frame feedback readback'
      }
    ];
    expect(
      releaseLib.scanCommitHeaders(commits, {
        extraTerms: [syntheticUser],
        username: syntheticUser
      })
    ).toEqual([]);
  });

  it('rejects a private vocabulary term that only appears in the generated commit title', () => {
    const extra = 'corp-internal-token';
    const merged = releaseLib.resolveReleaseRedlineTerms({
      env: { STUDYDESK_REDLINE_EXTRA_TERMS: extra },
      username: syntheticUser,
      hostname: syntheticHost
    });
    const commits = [
      {
        hash: 'c'.repeat(40),
        authorName: 'StudyDesk Release',
        authorEmail: 'release@studydesk.dev',
        committerName: 'StudyDesk Release',
        committerEmail: 'release@studydesk.dev',
        message: `feat: export ${extra} report\n\nbody stays clean`
      }
    ];
    const violations = releaseLib.scanCommitHeaders(commits, { extraTerms: merged });
    expect(
      violations.some(
        (item: { rule: string; field: string }) =>
          item.rule === 'injected-private-term' && item.field === 'message'
      )
    ).toBe(true);
    const notes = releaseLib.generateReleaseNotes({
      version: '0.7.10',
      commits,
      extraTerms: merged
    });
    expect(notes).not.toContain(extra);
    expect(notes).toContain('internal-sensitive commit');
    expect(
      releaseLib
        .scanTextForRedlines(`# StudyDesk v0.7.10\n${extra}\n`, {
          extraTerms: merged
        })
        .some((item: { rule: string }) => item.rule === 'injected-private-term')
    ).toBe(true);
  });

  it('blocks private IPs and bearer tokens in custom release notes', () => {
    const text = [
      'ok line',
      `tailscale ${['100', '64', '0', '7'].join('.')}`,
      `lan ${['192', '168', '3', '4'].join('.')}`,
      `token Bearer ${'A'.repeat(24)}`,
      `github ghp_${'a'.repeat(24)}`
    ].join('\n');
    const violations = releaseLib.scanTextForRedlines(text);
    expect(violations.map((item: { rule: string }) => item.rule)).toEqual(
      expect.arrayContaining([
        'private-cgnat-ip',
        'private-rfc1918-ip',
        'hardcoded-bearer-token',
        'hardcoded-token-like'
      ])
    );
  });

  it('validates the GPL-3.0 LICENSE file and package.json license field', () => {
    const root = makeTmpDir('sd-license-');
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ license: 'GPL-3.0-only' }));
    expect(releaseLib.validateLicenseCompliance({ repoRoot: root }).ok).toBe(false);
    const license = fs.readFileSync(path.join(REPO_ROOT, 'LICENSE'), 'utf8');
    fs.writeFileSync(path.join(root, 'LICENSE'), license);
    expect(releaseLib.validateLicenseCompliance({ repoRoot: root }).ok).toBe(true);
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ license: 'MIT' }));
    expect(releaseLib.validateLicenseCompliance({ repoRoot: root }).problems).toEqual(
      expect.arrayContaining([expect.stringContaining('package.json license')])
    );
  });

  it('validates the snapshot package.json and package-lock license fields explicitly', () => {
    const root = makeTmpDir('sd-snapshot-license-');
    fs.writeFileSync(path.join(root, 'LICENSE'), fs.readFileSync(path.join(REPO_ROOT, 'LICENSE')));
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ license: 'GPL-3.0-only', private: false })
    );
    fs.writeFileSync(
      path.join(root, 'package-lock.json'),
      JSON.stringify({ version: '0.7.10', packages: { '': { license: 'GPL-3.0-only' } } })
    );
    expect(releaseLib.assertSnapshotLicense(root).license).toBe('GPL-3.0-only');
    fs.writeFileSync(
      path.join(root, 'package-lock.json'),
      JSON.stringify({ version: '0.7.10', packages: { '': { license: 'MIT' } } })
    );
    expect(() => releaseLib.assertSnapshotLicense(root)).toThrow(/package-lock\.json 根 license/);
    fs.writeFileSync(
      path.join(root, 'package-lock.json'),
      JSON.stringify({ version: '0.7.10', packages: { '': { license: 'GPL-3.0-only' } } })
    );
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ license: 'MIT' }));
    expect(() => releaseLib.assertSnapshotLicense(root)).toThrow(/package\.json license/);
  });

  it('merges STUDYDESK_REDLINE_EXTRA_TERMS once for tree, commit headers, notes and identity', () => {
    const extra = 'corp-internal-token';
    const env = { STUDYDESK_REDLINE_EXTRA_TERMS: extra };
    const merged = releaseLib.resolveReleaseRedlineTerms({
      env,
      username: syntheticUser,
      hostname: syntheticHost
    });
    expect(merged).toEqual(expect.arrayContaining([extra, syntheticUser, syntheticHost]));

    const headers = releaseLib.scanCommitHeaders(
      [
        {
          hash: 'f'.repeat(40),
          authorName: 'StudyDesk Release',
          authorEmail: 'release@studydesk.dev',
          committerName: 'StudyDesk Release',
          committerEmail: 'release@studydesk.dev',
          message: `fix(core): handling for ${extra}`
        }
      ],
      { extraTerms: merged }
    );
    expect(
      headers.some(
        (item: { rule: string; field: string }) =>
          item.rule === 'injected-private-term' && item.field === 'message'
      )
    ).toBe(true);
    expect(
      releaseLib
        .scanTextForRedlines(`本版说明：${extra}`, { extraTerms: merged })
        .some((item: { rule: string }) => item.rule === 'injected-private-term')
    ).toBe(true);
    expect(() => releaseLib.neutralIdentity(env, merged, syntheticUser)).not.toThrow();
    expect(() =>
      releaseLib.neutralIdentity(
        {
          STUDYDESK_RELEASE_GIT_NAME: extra,
          STUDYDESK_RELEASE_GIT_EMAIL: `${extra}@example.com`
        },
        merged,
        syntheticUser
      )
    ).toThrow(/脱敏/);
  });
});

describe('release notes generation', () => {
  const syntheticUser = 'sample-owner';
  const syntheticVault = ['', 'Users', syntheticUser, 'secret'].join('/');
  const commits = [
    {
      hash: '1'.repeat(40),
      authorName: 'StudyDesk Release',
      authorEmail: 'release@studydesk.dev',
      committerName: 'StudyDesk Release',
      committerEmail: 'release@studydesk.dev',
      message: 'feat(mcp): expose frame feedback readback'
    },
    {
      hash: '2'.repeat(40),
      authorName: 'StudyDesk Release',
      authorEmail: 'release@studydesk.dev',
      committerName: 'StudyDesk Release',
      committerEmail: 'release@studydesk.dev',
      message: 'fix(vault): only lock notes during live writes\n\nlong body detail'
    },
    {
      hash: '3'.repeat(40),
      authorName: 'StudyDesk Release',
      authorEmail: 'release@studydesk.dev',
      committerName: 'StudyDesk Release',
      committerEmail: 'release@studydesk.dev',
      message: 'Merge branch release-audit-v0-7'
    },
    {
      hash: '4'.repeat(40),
      authorName: 'StudyDesk Release',
      authorEmail: 'release@studydesk.dev',
      committerName: 'StudyDesk Release',
      committerEmail: 'release@studydesk.dev',
      message: 'chore(release): v0.7.8'
    },
    {
      hash: '5'.repeat(40),
      authorName: 'StudyDesk Release',
      authorEmail: 'release@studydesk.dev',
      committerName: 'StudyDesk Release',
      committerEmail: 'release@studydesk.dev',
      message: 'feat(mcp): expose frame feedback readback'
    },
    {
      hash: '6'.repeat(40),
      authorName: 'StudyDesk Release',
      authorEmail: 'release@studydesk.dev',
      committerName: 'StudyDesk Release',
      committerEmail: 'release@studydesk.dev',
      message: `docs: document ${syntheticVault} setup`
    }
  ];

  it('generates clean bilingual Markdown, dedupes, skips merges/release chores, and omits redline commits', () => {
    const notes = releaseLib.generateReleaseNotes({
      version: '0.7.9',
      previousTag: 'v0.7.8',
      commits,
      closeIssues: [16, 17],
      repoSlug: 'studydesk/studydesk',
      date: '2026-12-29'
    });
    expect(notes).toContain('# StudyDesk v0.7.9');
    expect(notes).toContain('## English');
    expect(notes).toContain('## 简体中文');
    expect(notes).toContain('### Features');
    expect(notes).toContain('### 新功能');
    expect(notes).toContain('### Fixes');
    expect(notes).toContain('### 修复');
    expect(notes).toContain('**mcp**: expose frame feedback readback');
    expect(notes.match(/expose frame feedback readback/g)).toHaveLength(2);
    expect(notes).not.toContain('Merge branch');
    expect(notes).not.toContain('chore(release)');
    expect(notes).not.toContain(syntheticVault);
    expect(notes).toContain('1 internal-sensitive commit(s) omitted');
    expect(notes).toContain('https://github.com/studydesk/studydesk/compare/v0.7.8...v0.7.9');
    expect(notes).toContain('- Closes [#16](https://github.com/studydesk/studydesk/issues/16)');
    expect(notes).toContain('- 关闭 [#17](https://github.com/studydesk/studydesk/issues/17)');
  });

  it('sanitizes private IPs and credential-like fragments in commit subjects', () => {
    const privateIp = ['10', '0', '0', '5'].join('.');
    const subject = releaseLib.sanitizeCommitSubject(
      `fix: connect ${privateIp} with ${'sk-'}${'x'.repeat(24)}`
    );
    expect(subject).toContain('[private-ip]');
    expect(subject).not.toContain(privateIp);
    expect(subject).not.toContain('sk-');
  });
});

describe('release:local dry-run orchestration and safety', () => {
  function makeDeps(overrides: Record<string, unknown> = {}) {
    const logs: string[] = [];
    const commands: string[] = [];
    const root = makeFakeRepo('0.7.8');
    const tmpDir = makeTmpDir('sd-local-build-');
    const createDistApp = (options: { env?: NodeJS.ProcessEnv } = {}) => {
      const base = options.env?.STUDYDESK_BUILD_ROOT ?? root;
      const app = path.join(base, 'dist-app', 'StudyDesk.app');
      const bin = path.join(app, 'Contents', 'MacOS', 'StudyDesk');
      fs.mkdirSync(path.dirname(bin), { recursive: true });
      fs.writeFileSync(bin, 'fake-binary');
    };
    const exec = (command: string, args: string[], options: { cwd?: string } = {}) => {
      const line = [command, ...args].join(' ');
      commands.push(line);
      if (line.includes('package:mac')) {
        createDistApp(options);
        return { status: 0, stdout: '', stderr: '', signal: null, error: null };
      }
      if (line.startsWith('git -C') && line.includes('status --porcelain')) {
        return {
          status: 0,
          stdout: '',
          stderr: '',
          signal: null,
          error: null
        };
      }
      if (line.startsWith('git -C') && line.includes('rev-parse HEAD')) {
        return {
          status: 0,
          stdout: `${'c'.repeat(40)}\n`,
          stderr: '',
          signal: null,
          error: null
        };
      }
      if (line.startsWith('git -C') && line.includes('rev-parse --is-inside-work-tree')) {
        return { status: 0, stdout: 'true\n', stderr: '', signal: null, error: null };
      }
      if (line.startsWith('/usr/bin/codesign -dv')) {
        return {
          status: 0,
          stdout: '',
          stderr: 'Signature=adhoc\n',
          signal: null,
          error: null
        };
      }
      if (line.startsWith('/usr/bin/codesign --verify')) {
        return { status: 0, stdout: '', stderr: '', signal: null, error: null };
      }
      return { status: 0, stdout: '', stderr: '', signal: null, error: null };
    };
    return {
      logs,
      commands,
      deps: {
        repoRoot: root,
        tmpDir,
        platform: 'darwin',
        arch: 'arm64',
        env: {},
        exec,
        fsImpl: fs,
        stdout: {
          write: (chunk: string) => {
            logs.push(chunk);
            return true;
          }
        },
        stderr: {
          write: (chunk: string) => {
            logs.push(chunk);
            return true;
          }
        },
        smokeTest: async () => ({
          ok: true,
          healthStatus: 200,
          kbStatus: 200,
          toolCount: 47,
          demoToolCount: 47,
          exitCode: 0,
          durationMs: 4321
        }),
        sleep: async () => undefined,
        ...overrides
      }
    };
  }

  it('plans all steps and never touches /Applications under --dry-run', async () => {
    const { logs, commands, deps } = makeDeps();
    const result = await releaseLib.runReleaseLocal({
      argv: ['--dry-run', '--skip-tests', '--local-tag', 'v0.7.9.1'],
      deps
    });
    expect(result.ok, logs.join('')).toBe(true);
    expect(result.dryRun).toBe(true);
    const output = logs.join('');
    expect(output).toContain('步骤 1/6 前置检查');
    expect(output).toContain('步骤 6/6 一屏总结');
    expect(output).toContain('npm run typecheck');
    expect(output).toContain('npm run build');
    expect(commands.join('\n')).not.toContain('npm test -- --maxWorkers=4');
    expect(output).toContain('npm run package:mac');
    expect(output).toContain('APPLE_SIGN_IDENTITY=-');
    expect(output).toContain('STUDYDESK_NOTARIZE=0');
    expect(output).toContain('codesign --verify --deep --strict');
    expect(output).toContain('dry-run：跳过写入');
    expect(output).toContain('冒烟通过');
    expect(output).toContain('v0.7.9.1');
    expect(output).toContain('c'.repeat(40));
    expect(output).toContain('.app 主文件 SHA256');
    // No write, rename, or process kill command was issued.
    expect(commands.some((command) => command.includes('/Applications'))).toBe(false);
    expect(commands.some((command) => /\b(?:mv|ditto|osascript|kill)\b/.test(command))).toBe(false);
    // No command referenced the real /Applications target.
    expect(commands.join('\n')).not.toContain('/Applications/StudyDesk.app');
  });

  it('builds into a private temporary root and preserves an existing dist-app', async () => {
    const { logs, deps } = makeDeps();
    const repoRoot = rootOf(deps);
    const existingDist = path.join(repoRoot, 'dist-app');
    fs.mkdirSync(existingDist, { recursive: true });
    fs.writeFileSync(path.join(existingDist, 'existing.txt'), 'keep me\n');
    const result = await releaseLib.runReleaseLocal({
      argv: ['--dry-run', '--skip-tests'],
      deps
    });
    expect(result.ok, logs.join('')).toBe(true);
    expect(fs.readFileSync(path.join(existingDist, 'existing.txt'), 'utf8')).toBe('keep me\n');
    expect(path.resolve(result.buildRoot)).not.toBe(path.resolve(existingDist));
    expect(fs.existsSync(path.join(result.buildRoot, 'DRY_RUN_ARTIFACTS.txt'))).toBe(true);
    expect(fs.existsSync(path.join(result.buildRoot, 'dist-app', 'StudyDesk.app'))).toBe(true);
    fs.rmSync(result.buildRoot, { recursive: true, force: true });
  });

  it('aborts on dirty worktree unless --allow-dirty is passed', async () => {
    const dirtyCommands: string[] = [];
    const { logs, deps } = makeDeps({
      exec: (command: string, args: string[], options: { env?: NodeJS.ProcessEnv } = {}) => {
        const line = [command, ...args].join(' ');
        dirtyCommands.push(line);
        if (line.includes('package:mac')) {
          const base = options.env?.STUDYDESK_BUILD_ROOT ?? rootOf(deps);
          const app = path.join(base, 'dist-app', 'StudyDesk.app');
          const bin = path.join(app, 'Contents', 'MacOS', 'StudyDesk');
          fs.mkdirSync(path.dirname(bin), { recursive: true });
          fs.writeFileSync(bin, 'fake-binary');
          return { status: 0, stdout: '', stderr: '' };
        }
        if (line.includes('rev-parse HEAD')) {
          return { status: 0, stdout: `${'c'.repeat(40)}\n`, stderr: '' };
        }
        if (line.includes('status --porcelain')) {
          return { status: 0, stdout: ' M src/main/main.ts\n?? notes.txt\n', stderr: '' };
        }
        if (line.includes('rev-parse --is-inside-work-tree')) {
          return { status: 0, stdout: 'true\n', stderr: '' };
        }
        if (line.startsWith('/usr/bin/codesign -dv')) {
          return { status: 0, stdout: '', stderr: 'Signature=adhoc\n' };
        }
        return { status: 0, stdout: '', stderr: '' };
      }
    });
    const blocked = await releaseLib.runReleaseLocal({ argv: ['--dry-run'], deps });
    expect(blocked.ok).toBe(false);
    expect(logs.join('') + String(blocked.error)).toMatch(/工作树不干净/);
    expect(logs.join('')).not.toContain('npm run typecheck');

    const allowedLogs: string[] = [];
    const allowed = await releaseLib.runReleaseLocal({
      argv: ['--dry-run', '--skip-tests', '--allow-dirty'],
      deps: {
        ...deps,
        fsImpl: fs,
        stdout: { write: (chunk: string) => (allowedLogs.push(chunk), true) },
        stderr: { write: (chunk: string) => (allowedLogs.push(chunk), true) }
      }
    });
    expect(allowed.ok, allowedLogs.join('')).toBe(true);
    expect(allowedLogs.join('')).toContain('--allow-dirty');
  });

  it('rejects non-macOS platforms and non-StudyDesk directories with clear messages', async () => {
    const linux = await releaseLib.runReleaseLocal({
      argv: ['--dry-run'],
      deps: {
        repoRoot: REPO_ROOT,
        platform: 'linux',
        env: {},
        exec: () => ({ status: 0, stdout: '', stderr: '' }),
        stdout: { write: () => true },
        stderr: { write: () => true }
      }
    });
    expect(linux.ok).toBe(false);
    expect(linux.error.message).toContain('仅支持 macOS');

    const notRepo = makeTmpDir('sd-not-repo-');
    const wrong = await releaseLib.runReleaseLocal({
      argv: ['--dry-run'],
      deps: {
        repoRoot: notRepo,
        platform: 'darwin',
        env: {},
        exec: () => ({ status: 0, stdout: '', stderr: '' }),
        stdout: { write: () => true },
        stderr: { write: () => true }
      }
    });
    expect(wrong.ok).toBe(false);
    expect(wrong.error.message).toContain('不是 StudyDesk 仓库');
  });
});

describe('release:public dry-run orchestration and safety', () => {
  function makePublicDeps(overrides: Record<string, unknown> = {}) {
    const logs: string[] = [];
    const commands: string[] = [];
    const root = makeFakeRepo('0.7.8');
    const tmpDir = makeTmpDir('sd-public-build-');
    const snapshotFiles: Record<string, string> = {
      'package.json': fs.readFileSync(path.join(root, 'package.json'), 'utf8'),
      'package-lock.json': fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'),
      'extension/manifest.json': fs.readFileSync(
        path.join(root, 'extension/manifest.json'),
        'utf8'
      ),
      'scripts/mcp-guide.mjs': fs.readFileSync(path.join(root, 'scripts/mcp-guide.mjs'), 'utf8'),
      'scripts/notes-mcp-server.mjs': fs.readFileSync(
        path.join(root, 'scripts/notes-mcp-server.mjs'),
        'utf8'
      ),
      'scripts/mcp.mjs': fs.readFileSync(path.join(root, 'scripts', 'mcp.mjs'), 'utf8'),
      'README.md': fs.readFileSync(path.join(root, 'README.md'), 'utf8'),
      'README.zh-CN.md': fs.readFileSync(path.join(root, 'README.zh-CN.md'), 'utf8'),
      'PRIVACY.md': fs.readFileSync(path.join(root, 'PRIVACY.md'), 'utf8'),
      'THIRD_PARTY_NOTICES.md': fs.readFileSync(path.join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8'),
      '.github/ISSUE_TEMPLATE/bug_report.yml': fs.readFileSync(
        path.join(root, '.github', 'ISSUE_TEMPLATE', 'bug_report.yml'),
        'utf8'
      ),
      'tests/unit/v075ChromeExt.test.ts': fs.readFileSync(
        path.join(root, 'tests', 'unit', 'v075ChromeExt.test.ts'),
        'utf8'
      ),
      'tests/unit/v075AstraR5DistillShell.test.ts': fs.readFileSync(
        path.join(root, 'tests', 'unit', 'v075AstraR5DistillShell.test.ts'),
        'utf8'
      ),
      'tests/unit/v075CaptionOutlineGuide.test.ts': fs.readFileSync(
        path.join(root, 'tests', 'unit', 'v075CaptionOutlineGuide.test.ts'),
        'utf8'
      ),
      'tests/unit/v075McpUpgrade.test.ts': fs.readFileSync(
        path.join(root, 'tests', 'unit', 'v075McpUpgrade.test.ts'),
        'utf8'
      ),
      'tests/e2e/live-chrome-ext-bridge.spec.ts': fs.readFileSync(
        path.join(root, 'tests', 'e2e', 'live-chrome-ext-bridge.spec.ts'),
        'utf8'
      ),
      LICENSE: fs.readFileSync(path.join(root, 'LICENSE'), 'utf8'),
      'CHANGELOG.md': fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8'),
      'CONTRIBUTING.md': fs.readFileSync(path.join(root, 'CONTRIBUTING.md'), 'utf8'),
      'SECURITY.md': fs.readFileSync(path.join(root, 'SECURITY.md'), 'utf8'),
      '.github/workflows/build-windows.yml': fs.readFileSync(
        path.join(root, '.github', 'workflows', 'build-windows.yml'),
        'utf8'
      ),
      'resources/icons/StudyDesk.ico': fs
        .readFileSync(path.join(root, 'resources', 'icons', 'StudyDesk.ico'))
        .toString('base64'),
      'resources/icons/StudyDesk-256.png': fs
        .readFileSync(path.join(root, 'resources', 'icons', 'StudyDesk-256.png'))
        .toString('base64'),
      'extension/icons/icon16.png': fs
        .readFileSync(path.join(root, 'extension', 'icons', 'icon16.png'))
        .toString('base64'),
      'extension/icons/icon32.png': fs
        .readFileSync(path.join(root, 'extension', 'icons', 'icon32.png'))
        .toString('base64'),
      'extension/icons/icon48.png': fs
        .readFileSync(path.join(root, 'extension', 'icons', 'icon48.png'))
        .toString('base64'),
      'extension/icons/icon128.png': fs
        .readFileSync(path.join(root, 'extension', 'icons', 'icon128.png'))
        .toString('base64')
    };
    const exportSnapshot = ({ outDir }: { outDir: string }) => {
      fs.mkdirSync(outDir, { recursive: true });
      for (const [rel, content] of Object.entries(snapshotFiles)) {
        const dest = path.join(outDir, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        const isPrivate = rel === 'package.json';
        const output = isPrivate
          ? `${JSON.stringify({ ...JSON.parse(content), private: false }, null, 2)}\n`
          : /\.(png|ico)$/.test(rel)
            ? Buffer.from(content, 'base64')
            : content;
        fs.writeFileSync(dest, output);
      }
    };
    const exec = (command: string, args: string[], options: { cwd?: string } = {}) => {
      const line = [command, ...args].join(' ');
      commands.push(line);
      if (line.includes('rev-parse --is-inside-work-tree')) {
        return { status: 0, stdout: 'true\n', stderr: '' };
      }
      if (line.includes('status --porcelain')) return { status: 0, stdout: '', stderr: '' };
      if (line.includes('rev-parse HEAD'))
        return { status: 0, stdout: `${'d'.repeat(40)}\n`, stderr: '' };
      if (line.includes(' remote') && !line.includes('get-url')) {
        return { status: 0, stdout: 'origin\n', stderr: '' };
      }
      if (line.includes('remote get-url --push --all')) {
        return { status: 0, stdout: 'https://github.com/studydesk/studydesk.git\n', stderr: '' };
      }
      if (line.includes('remote get-url')) {
        return { status: 0, stdout: 'https://github.com/studydesk/studydesk.git\n', stderr: '' };
      }
      if (line.startsWith('gh repo view')) {
        return { status: 0, stdout: 'studydesk/studydesk\n', stderr: '' };
      }
      if (line.includes('ls-remote')) {
        return {
          status: 0,
          stdout:
            `${'d'.repeat(40)}\trefs/heads/main\n` +
            `${'d'.repeat(40)}\trefs/studydesk-release/public-main\n`,
          stderr: ''
        };
      }
      if (line.includes('fetch') && line.includes('refs/heads/main')) {
        return { status: 0, stdout: '', stderr: '' };
      }
      if (line.includes('rev-parse FETCH_HEAD')) {
        return { status: 0, stdout: `${'d'.repeat(40)}\n`, stderr: '' };
      }
      if (line.includes('tag --merged')) {
        return { status: 0, stdout: 'v0.7.8\n', stderr: '' };
      }
      if (line.includes('log --format=')) {
        return {
          status: 0,
          stdout:
            `${'a'.repeat(40)}\x1fStudyDesk Release\x1frelease@studydesk.dev\x1fStudyDesk Release\x1frelease@studydesk.dev\x1ffeat(distill): add pool project grouping\n\x1e` +
            `${'b'.repeat(40)}\x1fStudyDesk Release\x1frelease@studydesk.dev\x1fStudyDesk Release\x1frelease@studydesk.dev\x1ffix(vault): tighten live write lock\n\x1e`,
          stderr: ''
        };
      }
      if (line.includes('check-ignore')) return { status: 0, stdout: '', stderr: '' };
      if (line.includes('hash-object')) {
        return { status: 0, stdout: `${'1'.repeat(40)}\n`, stderr: '' };
      }
      if (line.includes('write-tree')) {
        return { status: 0, stdout: `${'2'.repeat(40)}\n`, stderr: '' };
      }
      if (line.startsWith('/usr/bin/codesign -dv')) {
        return { status: 0, stdout: '', stderr: 'Signature=adhoc\n' };
      }
      if (line.includes('package-mac') || line.includes('package:mac:dmg')) {
        // Simulate package:mac:dmg producing dist-app artifacts.
        const cwd =
          (options.env as NodeJS.ProcessEnv | undefined)?.STUDYDESK_BUILD_ROOT ??
          options.cwd ??
          root;
        fs.mkdirSync(path.join(cwd, 'dist-app', 'StudyDesk.app', 'Contents', 'MacOS'), {
          recursive: true
        });
        fs.writeFileSync(
          path.join(cwd, 'dist-app', 'StudyDesk.app', 'Contents', 'MacOS', 'StudyDesk'),
          'fake-binary'
        );
        fs.writeFileSync(
          path.join(
            cwd,
            'dist-app',
            `StudyDesk-${overrides.buildVersion ?? '0.7.9'}-macos-arm64.dmg`
          ),
          'fake-dmg'
        );
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    return {
      logs,
      commands,
      root,
      deps: {
        repoRoot: root,
        tmpDir,
        platform: 'darwin',
        arch: 'arm64',
        env: {},
        exec,
        exportSnapshot,
        smokeTest: async () => ({
          ok: true,
          healthStatus: 200,
          kbStatus: 200,
          toolCount: 46,
          demoToolCount: 46,
          exitCode: 0,
          durationMs: 1000
        }),
        stdout: { write: (chunk: string) => (logs.push(chunk), true) },
        stderr: { write: (chunk: string) => (logs.push(chunk), true) },
        ...overrides
      }
    };
  }

  it('plans the complete public release, prints Release Notes, and executes zero remote commands in dry-run', async () => {
    const { logs, commands, deps } = makePublicDeps();
    const result = await releaseLib.runReleasePublic({
      argv: ['--version', '0.7.9', '--draft', '--close-issues', '16,17'],
      deps
    });
    expect(result.ok, logs.join('')).toBe(true);
    expect(result.dryRun).toBe(true);
    expect(result.published).toBe(false);
    const output = logs.join('');
    expect(output).toContain('dry-run');
    expect(output).toContain('步骤 1/6 版本号校验与公开快照导出');
    expect(output).toContain('步骤 2/6 全仓门禁');
    expect(output).toContain('步骤 3/6 公开提交头与开源合规硬门禁');
    expect(output).toContain('步骤 4/6 双端构建与产物核验');
    expect(output).toContain('步骤 5/6 Release Notes 草稿');
    expect(output).toContain('步骤 6/6 发布执行');
    expect(output).toContain('npm run typecheck');
    expect(output).toContain('npm run build');
    expect(output).toContain('npm test -- --maxWorkers=4');
    expect(output).toContain('临时目录验证版本号同步通过');
    expect(output).toContain('导出聚焦');
    expect(output).toContain('0 违规');
    expect(output).toContain('最终导出树复扫通过');
    expect(output).toContain('LICENSE 为 GNU GPL-3.0');
    expect(output).toContain('package:mac:dmg');
    expect(output).toContain('Windows CI 模式');
    expect(output).toContain('Release Notes 预览');
    expect(output).toContain('# StudyDesk v0.7.9');
    expect(output).toContain('English');
    expect(output).toContain('简体中文');
    expect(output).toContain('Release Notes');
    expect(output).toContain('gh release create v0.7.9');
    expect(output).toContain('--draft');
    expect(output).toContain('--verify-tag');
    expect(output).toContain('Issue 关闭预览：#16, #17');
    expect(output).toContain('仅预览，不会关闭');
    expect(output).toContain('gh workflow run build-windows.yml --ref v0.7.9');
    expect(output).toContain('gh release edit v0.7.9 --draft=false');
    expect(result.closeIssues).toEqual([16, 17]);
    expect(result.draft).toBe(true);
    expect(fs.existsSync(result.notesPath)).toBe(true);
    expect(result.notesPath).toContain('RELEASE_NOTES.md');

    // P1-04: preview push must never embed a copy-pasteable private dev SHA.
    const pushLine = output.split('\n').find((line) => line.includes('$ git push --atomic'));
    expect(pushLine).toBeTruthy();
    expect(pushLine).toContain('<releaseSha>:refs/heads/main');
    expect(pushLine).toContain('<releaseSha>:refs/tags/v0.7.9');
    expect(pushLine).not.toMatch(/[0-9a-f]{40}:/);
    expect(pushLine).not.toContain('d'.repeat(40));

    // Safety: no commit/tag/push/gh release/gh issue command ran.
    const forbidden = commands.filter((command) =>
      /(?:^|\s)(?:git\s+(?:commit|tag|push)|gh\s+(?:release|issue))(?:\s|$)/.test(command)
    );
    expect(forbidden).toEqual([]);
    // Dry-run must not leave version changes in the worktree.
    expect(JSON.parse(fs.readFileSync(path.join(root(deps), 'package.json'), 'utf8')).version).toBe(
      '0.7.8'
    );
    fs.rmSync(result.stageRoot, { recursive: true, force: true });
  });

  it('blocks a downgrade target and a dirty worktree under --execute', async () => {
    const { deps } = makePublicDeps();
    const downgrade = await releaseLib.runReleasePublic({
      argv: ['--version', '0.7.7'],
      deps
    });
    expect(downgrade.ok).toBe(false);
    expect(downgrade.error.message).toMatch(/降级/);

    const dirty = await releaseLib.runReleasePublic({
      argv: ['--version', '0.7.9', '--execute'],
      deps: {
        ...deps,
        exec: (command: string, args: string[]) => {
          const line = [command, ...args].join(' ');
          if (line.includes('status --porcelain')) {
            return { status: 0, stdout: ' M src/main/main.ts\n', stderr: '' };
          }
          if (line.includes('rev-parse --is-inside-work-tree')) {
            return { status: 0, stdout: 'true\n', stderr: '' };
          }
          if (line.includes('rev-parse HEAD')) {
            return { status: 0, stdout: `${'d'.repeat(40)}\n`, stderr: '' };
          }
          return { status: 0, stdout: '', stderr: '' };
        }
      }
    });
    expect(dirty.ok).toBe(false);
    expect(dirty.error.message).toMatch(/干净工作树/);
  });

  it('rejects unsupported host/win-mode combinations during argument validation', () => {
    expect(() =>
      releaseLib.parseReleasePublicArgs(['--version', '0.7.10', '--win-mode', 'local'], {
        platform: 'darwin'
      })
    ).toThrow(/暂不支持/);
    expect(() =>
      releaseLib.parseReleasePublicArgs(['--version', '0.7.10', '--win-mode', 'local'], {
        platform: 'win32'
      })
    ).toThrow(/需要 macOS 主机/);
    expect(() =>
      releaseLib.parseReleasePublicArgs(['--version', '0.7.10', '--win-mode', 'ci'], {
        platform: 'win32'
      })
    ).toThrow(/需要 macOS/);
    expect(() =>
      releaseLib.parseReleasePublicArgs(['--version', '0.7.10'], { platform: 'linux' })
    ).toThrow(/仅支持 macOS 主机/);
    const skipped = releaseLib.parseReleasePublicArgs(
      ['--version', '0.7.10', '--win-mode', 'skip', '--no-draft', '--close-issues', '16'],
      { platform: 'darwin' }
    );
    expect(skipped.winMode).toBe('skip');
    expect(skipped.draft).toBe(false);
  });

  it('fails closed when the real push URL differs from gh or has multiple targets', () => {
    const exec = (command: string, args: string[]) => {
      const line = [command, ...args].join(' ');
      if (line.includes('remote get-url --push --all')) {
        return {
          status: 0,
          stdout: 'https://github.com/other-owner/other-repo.git\n',
          stderr: ''
        };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    const targets = releaseLib.resolvePushTargets(exec, '/repo', 'origin');
    expect(targets.rawUrls).toHaveLength(1);
    expect(() =>
      releaseLib.assertSinglePushTarget(targets, 'studydesk/studydesk', 'origin')
    ).toThrow(/push URL 与 gh 目标仓库不一致/);
    const multi = {
      urls: ['https://github.com/a/b.git', 'https://github.com/c/d.git'],
      rawUrls: ['https://github.com/a/b.git', 'https://github.com/c/d.git'],
      repoSlugs: ['a/b', 'c/d']
    };
    expect(() => releaseLib.assertSinglePushTarget(multi, 'a/b', 'origin')).toThrow(
      /只有一个 GitHub push URL/
    );
    expect(() =>
      releaseLib.assertSinglePushTarget(
        {
          urls: ['ssh://git@github.com/studydesk/studydesk.git'],
          rawUrls: ['ssh://git@github.com/studydesk/studydesk.git'],
          repoSlugs: ['studydesk/studydesk']
        },
        'studydesk/studydesk',
        'origin'
      )
    ).not.toThrow();
  });

  it('finalizePublicRelease closes Issues only after the live Release is public', async () => {
    const logs: string[] = [];
    const ctx = {
      log: (message: string) => logs.push(message),
      stdout: { write: () => true },
      stderr: { write: () => true }
    };
    const closeCalls: string[][] = [];
    const exec = {
      async: async (command: string, args: string[]) => {
        if (command === 'gh' && args[0] === 'issue' && args[1] === 'close') {
          closeCalls.push(args);
        }
        if (command === 'gh' && args[0] === 'release' && args[1] === 'view') {
          return {
            status: 0,
            stdout: JSON.stringify({
              isDraft: false,
              url: 'https://github.com/studydesk/studydesk/releases/tag/v0.7.10'
            }),
            stderr: ''
          };
        }
        return { status: 0, stdout: '', stderr: '' };
      }
    };
    const published = await releaseLib.finalizePublicRelease({
      ctx,
      exec,
      repoSlug: 'studydesk/studydesk',
      tag: 'v0.7.10',
      releaseUrl: 'https://github.com/studydesk/studydesk/releases/tag/v0.7.10',
      draft: false,
      closeIssues: [16]
    });
    expect(published.published).toBe(true);
    expect(closeCalls).toHaveLength(1);

    const draftExec = {
      async: async (_command: string, args: string[]) => {
        if (args[0] === 'issue' && args[1] === 'close') closeCalls.push(args);
        if (args[0] === 'release' && args[1] === 'view') {
          return {
            status: 0,
            stdout: JSON.stringify({ isDraft: true, url: null }),
            stderr: ''
          };
        }
        return { status: 0, stdout: '', stderr: '' };
      }
    };
    closeCalls.length = 0;
    const draftResult = await releaseLib.finalizePublicRelease({
      ctx,
      exec: draftExec,
      repoSlug: 'studydesk/studydesk',
      tag: 'v0.7.10',
      releaseUrl: '(draft)',
      draft: true,
      closeIssues: [16]
    });
    expect(draftResult.published).toBe(false);
    expect(closeCalls).toHaveLength(0);
    await expect(
      releaseLib.finalizePublicRelease({
        ctx,
        exec: draftExec,
        repoSlug: 'studydesk/studydesk',
        tag: 'v0.7.10',
        releaseUrl: '(draft)',
        draft: false,
        closeIssues: [16]
      })
    ).rejects.toThrow(/仍未公开/);
  });

  it('does not block on private development commit headers (only the new public commit is published)', async () => {
    const { logs, deps } = makePublicDeps();
    const leakUser = 'sample-owner';
    const leakHost = ['sample-host', 'local'].join('.');
    const leakPath = ['', 'Users', leakUser, 'secret'].join('/');
    const leaky = await releaseLib.runReleasePublic({
      argv: ['--version', '0.7.9'],
      deps: {
        ...deps,
        username: leakUser,
        hostname: leakHost,
        exec: (command: string, args: string[], options: { cwd?: string } = {}) => {
          const line = [command, ...args].join(' ');
          if (line.includes('log --format=')) {
            return {
              status: 0,
              stdout: `${'e'.repeat(40)}\x1f${leakUser}\x1f${leakUser}@${leakHost}\x1f${leakUser}\x1f${leakUser}@${leakHost}\x1ffeat: local path ${leakPath}\n\x1e`,
              stderr: ''
            };
          }
          if (line.includes('rev-parse --is-inside-work-tree')) {
            return { status: 0, stdout: 'true\n', stderr: '' };
          }
          if (line.includes('status --porcelain')) return { status: 0, stdout: '', stderr: '' };
          if (line.includes('rev-parse HEAD')) {
            return { status: 0, stdout: `${'d'.repeat(40)}\n`, stderr: '' };
          }
          if (line.includes(' remote') && !line.includes('get-url')) {
            return { status: 0, stdout: 'origin\n', stderr: '' };
          }
          if (line.includes('remote get-url --push --all')) {
            return {
              status: 0,
              stdout: 'https://github.com/studydesk/studydesk.git\n',
              stderr: ''
            };
          }
          if (line.includes('remote get-url')) {
            return {
              status: 0,
              stdout: 'https://github.com/studydesk/studydesk.git\n',
              stderr: ''
            };
          }
          if (line.startsWith('gh repo view')) {
            return { status: 0, stdout: 'studydesk/studydesk\n', stderr: '' };
          }
          if (line.includes('ls-remote')) {
            return {
              status: 0,
              stdout:
                `${'d'.repeat(40)}\trefs/heads/main\n` +
                `${'d'.repeat(40)}\trefs/studydesk-release/public-main\n`,
              stderr: ''
            };
          }
          if (line.includes('fetch') && line.includes('refs/heads/main')) {
            return { status: 0, stdout: '', stderr: '' };
          }
          if (line.includes('rev-parse FETCH_HEAD')) {
            return { status: 0, stdout: `${'d'.repeat(40)}\n`, stderr: '' };
          }
          if (line.includes('tag --merged')) return { status: 0, stdout: 'v0.7.8\n', stderr: '' };
          if (line.includes('check-ignore')) return { status: 0, stdout: '', stderr: '' };
          if (line.includes('hash-object')) {
            return { status: 0, stdout: `${'1'.repeat(40)}\n`, stderr: '' };
          }
          if (line.includes('write-tree')) {
            return { status: 0, stdout: `${'2'.repeat(40)}\n`, stderr: '' };
          }
          if (args.some((arg) => String(arg).includes('package:mac:dmg'))) {
            const workdir = options.cwd ?? root(deps);
            fs.mkdirSync(path.join(workdir, 'dist-app', 'StudyDesk.app', 'Contents', 'MacOS'), {
              recursive: true
            });
            fs.writeFileSync(
              path.join(workdir, 'dist-app', 'StudyDesk.app', 'Contents', 'MacOS', 'StudyDesk'),
              'fake'
            );
            fs.writeFileSync(
              path.join(workdir, 'dist-app', 'StudyDesk-0.7.9-macos-arm64.dmg'),
              'fake-dmg'
            );
            return { status: 0, stdout: '', stderr: '' };
          }
          if (line.startsWith('/usr/bin/codesign -dv')) {
            return { status: 0, stdout: '', stderr: 'Signature=adhoc\n' };
          }
          return { status: 0, stdout: '', stderr: '' };
        }
      }
    });
    // Dry-run still succeeds: dev history headers are not published and are
    // not scanned. The generated public commit identity is checked separately.
    expect(leaky.ok, logs.join('')).toBe(true);
    expect(logs.join('')).not.toContain(leakUser);
    expect(logs.join('')).not.toContain(leakHost);
  });

  it('blocks STUDYDESK_REDLINE_EXTRA_TERMS from auto notes, custom notes and release identity', async () => {
    const extraTerm = 'quasar-private-vocabulary';
    const { deps: baseDeps, root: repoRoot, logs: baseLogs } = makePublicDeps();
    const baseExec = baseDeps.exec;
    const deps = {
      ...baseDeps,
      env: { STUDYDESK_REDLINE_EXTRA_TERMS: extraTerm },
      exec: (command: string, args: string[], options: { cwd?: string } = {}) => {
        const line = [command, ...args].join(' ');
        if (command === 'git' && line.includes('log --format=')) {
          return {
            status: 0,
            stdout: `${'a'.repeat(40)}\x1fStudyDesk Release\x1frelease@studydesk.dev\x1fStudyDesk Release\x1frelease@studydesk.dev\x1ffeat: mention ${extraTerm} only here\n\x1e`,
            stderr: ''
          };
        }
        return baseExec(command, args, options);
      }
    };
    const autoNotes = await releaseLib.runReleasePublic({
      argv: ['--version', '0.7.9'],
      deps
    });
    const autoOutput = baseLogs.join('');
    expect(autoNotes.ok, autoOutput).toBe(true);
    expect(autoOutput).not.toContain(extraTerm);
    expect(autoOutput).toContain('已省略 1 条');

    const notesPath = path.join(repoRoot, 'private-notes.md');
    fs.writeFileSync(notesPath, `# Release\n\n${extraTerm}\n`, 'utf8');
    const custom = await releaseLib.runReleasePublic({
      argv: ['--version', '0.7.9', '--notes-file', notesPath],
      deps
    });
    expect(custom.ok).toBe(false);
    expect(custom.error.message).toMatch(/自定义 Release Notes 未通过脱敏检查/);
    expect(baseLogs.join('')).not.toContain(extraTerm);
  });
});

describe('macOS app replacement, smoke assertions, and Windows workflow static checks', () => {
  it('detects only StudyDesk processes (never Orca or other Electron apps)', () => {
    const psOutput = [
      '  101 /Applications/StudyDesk.app/Contents/MacOS/StudyDesk --hidden',
      '  202 /Applications/Orca.app/Contents/MacOS/Orca',
      '  303 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '  404 /Applications/StudyDesk.app/Contents/Frameworks/StudyDesk Helper.app/Contents/MacOS/StudyDesk Helper',
      '  505 /Applications/StudyDesk.app.backup/Contents/MacOS/StudyDesk'
    ].join('\n');
    const exec = () => ({ status: 0, stdout: psOutput, stderr: '', signal: null, error: null });
    expect(releaseLib.findStudyDeskProcesses(exec)).toEqual([101, 404]);
  });

  it('replaces the app atomically and rolls back on failure', () => {
    const root = makeTmpDir('sd-app-replace-');
    const parent = path.join(root, 'Applications');
    const target = path.join(parent, 'StudyDesk.app');
    const source = path.join(root, 'dist-app', 'StudyDesk.app');
    fs.mkdirSync(path.join(target, 'Contents'), { recursive: true });
    fs.writeFileSync(path.join(target, 'Contents', 'marker'), 'old');
    fs.mkdirSync(path.join(source, 'Contents'), { recursive: true });
    fs.writeFileSync(path.join(source, 'Contents', 'marker'), 'new');

    const ok = releaseLib.replaceAppAtomically({
      sourceApp: source,
      targetApp: target,
      exec: () => ({ status: 0, stdout: '', stderr: '' }),
      copyApp: (src: string, dest: string) => fs.cpSync(src, dest, { recursive: true })
    });
    expect(ok.ok).toBe(true);
    expect(fs.readFileSync(path.join(target, 'Contents', 'marker'), 'utf8')).toBe('new');
    expect(ok.backup).not.toBe('');
    expect(fs.existsSync(ok.backup)).toBe(true);
    releaseLib.finalizeAppReplacement({ backup: ok.backup });
    expect(fs.readdirSync(parent).filter((name) => name.startsWith('.StudyDesk.app.'))).toEqual([]);

    // Simulate the final rename failing: the previous app must be restored.
    let renames = 0;
    let restored = false;
    expect(() =>
      releaseLib.replaceAppAtomically({
        sourceApp: source,
        targetApp: target,
        exec: () => ({ status: 0, stdout: '', stderr: '' }),
        copyApp: (src: string, dest: string) => fs.cpSync(src, dest, { recursive: true }),
        renameSync: (from: string, to: string) => {
          renames += 1;
          if (renames === 1) fs.renameSync(from, to);
          else if (renames === 2) throw new Error('simulated rename failure');
          else {
            restored = true;
            fs.renameSync(from, to);
          }
        }
      })
    ).toThrow(/原子替换.*失败/);
    expect(restored).toBe(true);
    expect(fs.readFileSync(path.join(target, 'Contents', 'marker'), 'utf8')).toBe('new');
  });

  it('rescans the whole bundle before replacement and aborts on live helpers or query failure', () => {
    const root = makeTmpDir('sd-app-prescan-');
    const parent = path.join(root, 'Applications');
    const target = path.join(parent, 'StudyDesk.app');
    const source = path.join(root, 'dist-app', 'StudyDesk.app');
    fs.mkdirSync(path.join(target, 'Contents'), { recursive: true });
    fs.writeFileSync(path.join(target, 'Contents', 'marker'), 'old');
    fs.mkdirSync(path.join(source, 'Contents'), { recursive: true });
    fs.writeFileSync(path.join(source, 'Contents', 'marker'), 'new');

    let copyFinished = false;
    expect(() =>
      releaseLib.replaceAppAtomically({
        sourceApp: source,
        targetApp: target,
        exec: () => ({ status: 0, stdout: '', stderr: '' }),
        copyApp: (src: string, dest: string) => {
          fs.cpSync(src, dest, { recursive: true });
          copyFinished = true;
        },
        preScan: () => {
          expect(copyFinished).toBe(true);
          return [4242];
        }
      })
    ).toThrow(/替换前复扫发现 StudyDesk 仍在运行/);
    expect(fs.readFileSync(path.join(target, 'Contents', 'marker'), 'utf8')).toBe('old');
    expect(
      fs.readdirSync(parent).filter((name) => name.startsWith('.StudyDesk.app.staging-'))
    ).toEqual([]);

    const psOutput = [
      `  101 ${path.join(parent, 'StudyDesk.app', 'Contents', 'MacOS', 'StudyDesk')}`,
      `  404 ${path.join(parent, 'StudyDesk.app', 'Contents', 'Frameworks', 'StudyDesk Helper.app', 'Contents', 'MacOS', 'StudyDesk Helper')}`
    ].join('\n');
    const exec = (command: string, args: string[]) => {
      if (command === '/bin/ps' && args[0] === '-axo') {
        return { status: 0, stdout: psOutput, stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    expect(() =>
      releaseLib.replaceAppAtomically({
        sourceApp: source,
        targetApp: target,
        exec,
        copyApp: (src: string, dest: string) => fs.cpSync(src, dest, { recursive: true }),
        preScan: () => releaseLib.findStudyDeskProcesses(exec, parent)
      })
    ).toThrow(/替换前复扫发现 StudyDesk 仍在运行（PIDs: 101, 404）/);
    expect(() =>
      releaseLib.replaceAppAtomically({
        sourceApp: source,
        targetApp: target,
        exec: () => ({ status: 1, stdout: '', stderr: 'ps denied' }),
        copyApp: (src: string, dest: string) => fs.cpSync(src, dest, { recursive: true }),
        preScan: () => {
          const brokenExec = () => ({ status: 1, stdout: '', stderr: 'ps denied' });
          releaseLib.findStudyDeskProcesses(brokenExec, parent);
        }
      })
    ).toThrow(/无法查询 StudyDesk 进程/);
    expect(fs.readFileSync(path.join(target, 'Contents', 'marker'), 'utf8')).toBe('old');
  });

  it('finalizes only after retaining the backup, and rollback restores the old app on smoke failure', () => {
    const root = makeTmpDir('sd-app-finalize-');
    const parent = path.join(root, 'Applications');
    const target = path.join(parent, 'StudyDesk.app');
    const source = path.join(root, 'dist-app', 'StudyDesk.app');
    fs.mkdirSync(path.join(target, 'Contents'), { recursive: true });
    fs.writeFileSync(path.join(target, 'Contents', 'marker'), 'old');
    fs.mkdirSync(path.join(source, 'Contents'), { recursive: true });
    fs.writeFileSync(path.join(source, 'Contents', 'marker'), 'new');
    const replaced = releaseLib.replaceAppAtomically({
      sourceApp: source,
      targetApp: target,
      exec: () => ({ status: 0, stdout: '', stderr: '' }),
      copyApp: (src: string, dest: string) => fs.cpSync(src, dest, { recursive: true })
    });
    expect(replaced.backup).not.toBe('');
    expect(fs.readFileSync(path.join(target, 'Contents', 'marker'), 'utf8')).toBe('new');
    expect(fs.readFileSync(path.join(replaced.backup, 'Contents', 'marker'), 'utf8')).toBe('old');
    // Simulated smoke failure: restore before deleting the backup.
    releaseLib.rollbackAppReplacement({
      targetApp: target,
      backup: replaced.backup,
      fsImpl: fs
    });
    expect(fs.readFileSync(path.join(target, 'Contents', 'marker'), 'utf8')).toBe('old');
    expect(fs.existsSync(replaced.backup)).toBe(false);

    const replacedAgain = releaseLib.replaceAppAtomically({
      sourceApp: source,
      targetApp: target,
      exec: () => ({ status: 0, stdout: '', stderr: '' }),
      copyApp: (src: string, dest: string) => fs.cpSync(src, dest, { recursive: true })
    });
    expect(fs.readFileSync(path.join(target, 'Contents', 'marker'), 'utf8')).toBe('new');
    releaseLib.finalizeAppReplacement({ backup: replacedAgain.backup, fsImpl: fs });
    expect(fs.existsSync(replacedAgain.backup)).toBe(false);
  });

  it('requests a graceful app quit without SIGKILL, requires a main process, and fails closed when ps breaks', async () => {
    const psLines = [
      '  101 /Applications/StudyDesk.app/Contents/MacOS/StudyDesk',
      '  404 /Applications/StudyDesk.app/Contents/Frameworks/StudyDesk Helper.app/Contents/MacOS/StudyDesk Helper'
    ].join('\n');
    const commands: string[] = [];
    const kills: Array<[number, string]> = [];
    let quitRequested = false;
    const exec = (command: string, args: string[]) => {
      const line = [command, ...args].join(' ');
      commands.push(line);
      if (command === '/bin/ps' && args[0] === '-axo') {
        return { status: 0, stdout: psLines, stderr: '' };
      }
      if (command === '/bin/ps' && args[0] === '-p') {
        if (quitRequested) {
          return { status: 1, stdout: '', stderr: 'gone' };
        }
        return args[1] === '101'
          ? {
              status: 0,
              stdout: '101 /Applications/StudyDesk.app/Contents/MacOS/StudyDesk\n',
              stderr: ''
            }
          : {
              status: 0,
              stdout:
                '404 /Applications/StudyDesk.app/Contents/Frameworks/StudyDesk Helper.app/Contents/MacOS/StudyDesk Helper\n',
              stderr: ''
            };
      }
      if (command === '/usr/bin/osascript') {
        quitRequested = true;
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    const kill = (pid: number, signal: string) => {
      kills.push([pid, signal]);
      if (signal === 0 && quitRequested && (pid === 101 || pid === 404)) {
        const error = new Error('gone') as NodeJS.ErrnoException;
        error.code = 'ESRCH';
        throw error;
      }
      return true;
    };
    const stopped = await releaseLib.stopRunningStudyDesk({
      exec,
      kill,
      sleep: async () => undefined,
      timeoutMs: 7_500,
      appsDir: '/Applications'
    });
    expect(stopped.stopped).toEqual([101, 404]);
    expect(
      commands.some((line) => line.includes('tell application id "io.studydesk.desktop" to quit'))
    ).toBe(true);
    expect(kills.every(([, signal]) => signal === 0)).toBe(true);
    expect(commands.join('\n')).not.toContain('SIGKILL');

    await expect(
      releaseLib.stopRunningStudyDesk({
        exec: () => ({ status: 1, stdout: '', stderr: 'ps denied' }),
        kill,
        sleep: async () => undefined,
        timeoutMs: 7_500
      })
    ).rejects.toThrow(/ps 失败/);
  });

  it('treats a failed old-backup deletion after a passing smoke as a warning, never a rollback', async () => {
    const root = makeTmpDir('sd-backup-cleanup-');
    const parent = path.join(root, 'Applications');
    const target = path.join(parent, 'StudyDesk.app');
    fs.mkdirSync(path.join(target, 'Contents'), { recursive: true });
    fs.writeFileSync(path.join(target, 'Contents', 'marker'), 'healthy-new');
    const backup = path.join(parent, '.StudyDesk.app.backup-partial');
    fs.mkdirSync(backup, { recursive: true });
    fs.writeFileSync(path.join(backup, 'Contents-marker'), 'broken-old');
    const logs: string[] = [];
    const failingFs = {
      ...fs,
      rmSync: (targetPath: string, options?: { recursive?: boolean; force?: boolean }) => {
        if (String(targetPath).includes('.backup-partial')) {
          throw new Error('simulated permission failure');
        }
        return fs.rmSync(targetPath, options);
      }
    };
    const result = releaseLib.finalizeAppReplacement({
      backup,
      fsImpl: failingFs,
      log: (message: string) => logs.push(message)
    });
    expect(result.removed).toBe(false);
    expect(result.backup).toBe(backup);
    expect(logs.join('')).toContain('旧备份残留');
    expect(logs.join('')).toContain(backup);
    expect(fs.readFileSync(path.join(target, 'Contents', 'marker'), 'utf8')).toBe('healthy-new');
  });

  it('accepts 46-48 MCP tools as long as core tools are complete, and rejects missing ones', () => {
    const parse = releaseLib.parseMcpCheckOutput;
    const output = `MCP 工具：47 个（全部带 annotations）✓（${releaseLib.REQUIRED_CORE_MCP_TOOLS.join(', ')}, extra_a, extra_b）\n结论：可连接 ✓\n`;
    const parsed = parse(output);
    expect(parsed.toolCount).toBe(47);
    expect(() => releaseLib.assertMcpToolCoverage({ ...parsed, label: 'test' })).not.toThrow();
    const fortyEight = parse(output.replace('47 个', '48 个'));
    expect(() => releaseLib.assertMcpToolCoverage({ ...fortyEight, label: 'test' })).not.toThrow();
    const tooFew = parse(output.replace('47 个', '45 个'));
    expect(() => releaseLib.assertMcpToolCoverage({ ...tooFew, label: 'test' })).toThrow(
      /≥ 46（46 核心工具，开启样本收集为 48 工具）/
    );
    const missingCore = parse(
      output.replace(releaseLib.REQUIRED_CORE_MCP_TOOLS[0], 'some_other_tool')
    );
    expect(() => releaseLib.assertMcpToolCoverage({ ...missingCore, label: 'test' })).toThrow(
      /缺少核心工具/
    );
  });

  it('derives expected MCP tools from the shared catalog and passes both 46/48 and 56/58', () => {
    const catalog = releaseLib.loadMcpToolCatalog({ repoRoot: REPO_ROOT });
    expect(catalog.core.length).toBe(56);
    expect(catalog.optional).toEqual(['mark_frame_feedback', 'get_frame_feedback']);
    const videoTools = [
      'get_app_status',
      'start_video_distill',
      'get_task',
      'retry_task',
      'cancel_task',
      'read_note',
      'control_video_distill',
      'control_study_player',
      'remove_task',
      'manage_vault'
    ];
    const legacyCore = catalog.core.filter((name: string) => !videoTools.includes(name));
    const legacyCatalog = { core: legacyCore, optional: catalog.optional, all: [...legacyCore, ...catalog.optional] };
    const makeOutput = (tools: string[]) =>
      `MCP 工具：${tools.length} 个（全部带 annotations）✓（${tools.join(', ')}）\n结论：可连接 ✓\n`;
    const eighteenCore = releaseLib.verifyMcpSmokeOutputs({
      defaultOutput: makeOutput(legacyCore),
      demoOutput: makeOutput(legacyCore),
      feedbackOutput: makeOutput([...legacyCore, ...catalog.optional]),
      catalog: legacyCatalog
    });
    expect(eighteenCore.appMcp.toolCount).toBe(46);
    expect(eighteenCore.feedbackMcp.toolCount).toBe(48);

    const mergedCatalog = catalog;
    const merged = releaseLib.verifyMcpSmokeOutputs({
      defaultOutput: makeOutput(mergedCatalog.core),
      demoOutput: makeOutput(mergedCatalog.core),
      feedbackOutput: makeOutput([...mergedCatalog.core, ...mergedCatalog.optional]),
      catalog: mergedCatalog
    });
    expect(merged.appMcp.toolCount).toBe(56);
    expect(merged.feedbackMcp.toolCount).toBe(58);
    expect(() =>
      releaseLib.verifyMcpSmokeOutputs({
        defaultOutput: makeOutput(mergedCatalog.core),
        demoOutput: makeOutput(mergedCatalog.core),
        feedbackOutput: makeOutput([
          ...mergedCatalog.core,
          ...mergedCatalog.optional,
          'unexpected_extra_tool'
        ]),
        catalog: mergedCatalog
      })
    ).toThrow(/恰好 58/);
    expect(() => releaseLib.requireSmokeBudget(2_500, 'MCP --check')).toThrow(/不再启动/);
    expect(releaseLib.requireSmokeBudget(3_001, 'MCP --check')).toBe(3_001);
  });

  it('fails smoke closed when the app executable cannot be spawned', async () => {
    const appRoot = makeTmpDir('sd-smoke-spawn-error-');
    const appPath = path.join(appRoot, 'StudyDesk.app');
    const executable = path.join(appPath, 'Contents', 'MacOS', 'StudyDesk');
    fs.mkdirSync(path.dirname(executable), { recursive: true });
    fs.writeFileSync(executable, '#!/bin/sh\nexit 127\n', { mode: 0o755 });
    const scriptsDir = path.join(appPath, 'Contents', 'Resources', 'app', 'scripts');
    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.writeFileSync(path.join(scriptsDir, 'mcp.mjs'), '// fake\n');
    await expect(
      releaseLib.runIsolatedSmokeTest({
        appPath,
        deps: {
          smokeTimeoutMs: 3_000,
          homeDir: appRoot,
          tmpDir: appRoot,
          smokeSleep: async () => undefined
        }
      })
    ).rejects.toThrow(/提前退出|冒烟失败/);
  });

  it('smoke MCP probes run async under one deadline and skip when the budget is exhausted', async () => {
    const appRoot = makeTmpDir('sd-smoke-mcp-');
    const appPath = path.join(appRoot, 'StudyDesk.app');
    const executable = path.join(appPath, 'Contents', 'MacOS', 'StudyDesk');
    fs.mkdirSync(path.dirname(executable), { recursive: true });
    // A tiny stand-in app: writes the isolated config/log, serves health, and
    // records SIGTERM as a clean exit 0.
    const appCode = path.join(appRoot, 'fake-app.mjs');
    fs.writeFileSync(
      appCode,
      [
        "import fs from 'node:fs';",
        "import http from 'node:http';",
        "import crypto from 'node:crypto';",
        "import path from 'node:path';",
        'const userData = process.env.STUDYDESK_USER_DATA;',
        'const token = crypto.randomUUID();',
        "const server = http.createServer((req, res) => { res.setHeader('content-type','application/json'); res.end(JSON.stringify({ ok: true })); });",
        "server.listen(0, '127.0.0.1', () => {",
        '  const port = server.address().port;',
        '  fs.writeFileSync(path.join(userData, "config.json"), JSON.stringify({ receiverUrl: `http://127.0.0.1:${port}`, receiverToken: token }));',
        '  fs.appendFileSync(path.join(userData, "studydesk.log"), JSON.stringify({ event: "app-started" }) + "\\n");',
        '});',
        "process.on('SIGTERM', () => { server.close(); process.exit(0); });",
        ''
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" "${appCode}"\n`, {
      mode: 0o755
    });
    const scriptsDir = path.join(appPath, 'Contents', 'Resources', 'app', 'scripts');
    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.writeFileSync(path.join(scriptsDir, 'mcp.mjs'), '// fake packaged MCP entrypoint\n', 'utf8');
    fs.writeFileSync(
      path.join(scriptsDir, 'mcp-guide.mjs'),
      fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'mcp-guide.mjs'), 'utf8')
    );
    fs.copyFileSync(
      path.join(REPO_ROOT, 'scripts', 'desk-mcp-tools.mjs'),
      path.join(scriptsDir, 'desk-mcp-tools.mjs')
    );
    const logs: string[] = [];
    let probeStarted = 0;
    const spawned: string[][] = [];
    await expect(
      releaseLib.runIsolatedSmokeTest({
        appPath,
        log: (message: string) => logs.push(message),
        deps: {
          smokeTimeoutMs: 20_000,
          smokeSleep: async () => undefined,
          homeDir: appRoot,
          tmpDir: appRoot,
          fetch: async (url: string) => {
            if (String(url).includes('/api/health')) {
              return { status: 200, json: async () => ({ ok: true }) };
            }
            return { status: 200, json: async () => ({ ok: true }) };
          },
          spawnCommand: async (_command: string, args: string[]) => {
            probeStarted += 1;
            spawned.push(args);
            if (probeStarted > 3) throw new Error('too many probes');
            return { status: 1, stdout: '', stderr: 'should not run', signal: null, error: null };
          }
        }
      })
    ).rejects.toThrow(/MCP --check 退出码 1/);
    expect(probeStarted).toBe(1);
    expect(logs.join('')).toContain('GET /api/health 200');
  });

  it('validates the Windows release workflow for Draft Release append uploads', () => {
    const workflow = fs.readFileSync(
      path.join(REPO_ROOT, '.github', 'workflows', 'build-windows.yml'),
      'utf8'
    );
    expect(releaseLib.validateWindowsReleaseWorkflow(workflow)).toEqual([]);
    expect(workflow).toContain('workflow_dispatch:');
    expect(workflow).toContain('release_tag:');
    expect(workflow).not.toMatch(/^\s{2}push:/m);
    expect(workflow).toContain('required: true');
    expect(workflow).toContain('ref: ${{ inputs.release_tag }}');
    expect(workflow).toContain('gh release view $tag');
    expect(workflow).toContain('gh release upload $tag @assets --clobber');
    expect(workflow).toContain('SHA256SUMS-windows.txt');
    expect(workflow).not.toContain('Copy-Item -LiteralPath $sums');
    expect(workflow).toContain('StudyDesk-Setup-$version-x64.exe');
    expect(workflow).toContain('StudyDesk-$version-win-x64-portable.zip');
    expect(workflow).toContain('if ($tag -ne "v$version")');
    expect(workflow).not.toMatch(/gh release create/);
    expect(workflow).not.toMatch(/--draft=false/);

    for (const [mutated, expected] of [
      [
        workflow.replace('gh release upload $tag @assets --clobber', 'gh release upload $tag'),
        'gh release upload'
      ],
      [`${workflow}\nrun: gh release create v1.0.0\n`, 'must not call gh release create'],
      [workflow.replace(/SHA256SUMS-windows\.txt/g, 'WRONG.txt'), 'SHA256SUMS-windows.txt'],
      [workflow.replace('ref: ${{ inputs.release_tag }}', ''), 'workflow checkout'],
      [`${workflow}\n  push:\n    tags:\n      - 'v*'\n`, 'workflow_dispatch only'],
      [workflow.replace('workflow_dispatch:', 'workflow_dispatch_disabled:'), 'workflow_dispatch']
    ] as const) {
      const problems = releaseLib.validateWindowsReleaseWorkflow(mutated);
      expect(problems.join('\n'), expected).toContain(expected);
    }
  });

  it('validates the checked-in seven-size Windows ICO and PNG assets', () => {
    const result = releaseLib.validateWindowsIconAssets(REPO_ROOT);
    expect(result.ok, result.problems.join('\n')).toBe(true);
    const ico = fs.readFileSync(path.join(REPO_ROOT, 'resources', 'icons', 'StudyDesk.ico'));
    expect(releaseLib.assertSevenSizeIco(ico)).toEqual([16, 24, 32, 48, 64, 128, 256]);
  });

  it('parses UTF-8 ZIP central directories and rejects non-UTF-8 entry names', () => {
    const makeZip = (nameBytes: Buffer, flags = 0x0800) => {
      const nameLength = nameBytes.length;
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      const central = Buffer.alloc(46 + nameLength);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(flags, 8);
      central.writeUInt16LE(nameLength, 28);
      nameBytes.copy(central, 46);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(1, 10);
      eocd.writeUInt32LE(central.length, 12);
      eocd.writeUInt32LE(local.length, 16);
      return Buffer.concat([local, central, eocd]);
    };
    const valid = releaseLib.inspectZipCentralDirectory(
      makeZip(Buffer.from('resources/app/docs/连接Agent.md', 'utf8'))
    );
    expect(valid.entryCount).toBe(1);
    expect(valid.allUtf8Flagged).toBe(true);
    expect(valid.entries[0].name).toBe('resources/app/docs/连接Agent.md');
    expect(() =>
      releaseLib.inspectZipCentralDirectory(makeZip(Buffer.from([0xff, 0xfe, 0x41]), 0))
    ).toThrow(/UTF-8/);
  });
});

describe('release CLI entry wrapper', () => {
  it('prints usage and fails unsupported modes without running any side effects', () => {
    const help = spawnSync(process.execPath, [RELEASE_SCRIPT, '--help'], {
      encoding: 'utf8',
      timeout: 10_000
    });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('release:local');
    expect(help.stdout).toContain('release:public');
    expect(help.stdout).toContain('--draft');

    const bad = spawnSync(process.execPath, [RELEASE_SCRIPT, 'local', '--unknown-flag'], {
      encoding: 'utf8',
      timeout: 10_000
    });
    expect(bad.status).toBe(1);
    expect(`${bad.stdout}${bad.stderr}`).toContain('不支持的参数');

    const noVersion = spawnSync(process.execPath, [RELEASE_SCRIPT, 'public'], {
      encoding: 'utf8',
      timeout: 10_000
    });
    expect(noVersion.status).toBe(1);
    expect(`${noVersion.stdout}${noVersion.stderr}`).toContain('--version');

    const unknown = spawnSync(process.execPath, [RELEASE_SCRIPT, 'bogus'], {
      encoding: 'utf8',
      timeout: 10_000
    });
    expect(unknown.status).toBe(1);
  });

  it('runs both real valid-argument entrypoints with the exact CLI deps shape and no exec alias', async () => {
    const realShape = createReleaseDeps();
    expect(Object.keys(realShape).sort()).toEqual(['env', 'execAsync', 'execShort', 'repoRoot']);
    expect(realShape).not.toHaveProperty('exec');
    const root = makeFakeRepo('0.7.9', {
      'scripts/mcp-guide.mjs': [
        'export const STUDYDESK_TOOL_NAMES = Object.freeze([',
        "  'read_session_material'",
        ']);',
        "export const FRAME_FEEDBACK_TOOL_NAMES = Object.freeze(['mark_frame_feedback']);",
        "export const STUDYDESK_SERVER_VERSION = '0.7.9';",
        ''
      ].join('\n'),
      'scripts/notes-mcp-server.mjs':
        "import { STUDYDESK_SERVER_VERSION } from './mcp-guide.mjs';\nexport const serverInfo = { name: 'studydesk-notes', version: STUDYDESK_SERVER_VERSION };\n",
      'scripts/mcp.mjs':
        "import { STUDYDESK_SERVER_VERSION } from './mcp-guide.mjs';\nconst init = { clientInfo: { name: 'studydesk-mcp-check', version: STUDYDESK_SERVER_VERSION } };\n"
    });
    // Mirror release.mjs exactly: execShort + execAsync, and no synchronous
    // exec alias. Any sync command must therefore route through execShort.
    const calls: string[] = [];
    const createDistApp = (cwd?: string) => {
      const base = cwd ?? root;
      const app = path.join(base, 'dist-app', 'StudyDesk.app');
      const bin = path.join(app, 'Contents', 'MacOS', 'StudyDesk');
      fs.mkdirSync(path.dirname(bin), { recursive: true });
      fs.writeFileSync(bin, 'fake-binary');
      fs.writeFileSync(path.join(base, 'dist-app', 'StudyDesk-0.7.10-macos-arm64.dmg'), 'fake-dmg');
    };
    const execShort = (
      command: string,
      args: string[],
      options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
    ) => {
      const line = [command, ...args].join(' ');
      calls.push(`short:${line}`);
      if (line.startsWith('git -C') && line.includes('rev-parse --is-inside-work-tree')) {
        return { status: 0, stdout: 'true\n', stderr: '' };
      }
      if (line.startsWith('git -C') && line.includes('status --porcelain')) {
        return { status: 0, stdout: '', stderr: '' };
      }
      if (line.startsWith('git -C') && line.includes('rev-parse HEAD')) {
        return { status: 0, stdout: `${'e'.repeat(40)}\n`, stderr: '' };
      }
      if (line.startsWith('git') && line.includes('ls-remote')) {
        return {
          status: 0,
          stdout: `${'e'.repeat(40)}\trefs/heads/main\n`,
          stderr: ''
        };
      }
      if (line.startsWith('git -C') && line.includes(' remote') && !line.includes('get-url')) {
        return { status: 0, stdout: 'origin\n', stderr: '' };
      }
      if (line.includes('remote get-url --push --all')) {
        return {
          status: 0,
          stdout: 'https://github.com/studydesk/studydesk.git\n',
          stderr: ''
        };
      }
      if (line.includes('remote get-url')) {
        return {
          status: 0,
          stdout: 'https://github.com/studydesk/studydesk.git\n',
          stderr: ''
        };
      }
      if (line.startsWith('gh repo view')) {
        return { status: 0, stdout: 'studydesk/studydesk\n', stderr: '' };
      }
      if (line.startsWith('git') && line.includes('fetch')) {
        return { status: 0, stdout: '', stderr: '' };
      }
      if (line.startsWith('git') && line.includes('rev-parse FETCH_HEAD')) {
        return { status: 0, stdout: `${'e'.repeat(40)}\n`, stderr: '' };
      }
      if (line.startsWith('git') && line.includes('tag --merged')) {
        return { status: 0, stdout: 'v0.7.9\n', stderr: '' };
      }
      if (line.startsWith('git') && line.includes('log --format=')) {
        return {
          status: 0,
          stdout: `${'e'.repeat(40)}\x1fStudyDesk Release\x1frelease@studydesk.dev\x1fStudyDesk Release\x1frelease@studydesk.dev\x1ffeat: entry.\n\x1e`,
          stderr: ''
        };
      }
      if (line.startsWith('/usr/bin/codesign -dv')) {
        return { status: 0, stdout: '', stderr: 'Signature=adhoc\n' };
      }
      if (line.startsWith('git') && line.includes('hash-object')) {
        return { status: 0, stdout: `${'1'.repeat(40)}\n`, stderr: '' };
      }
      if (line.startsWith('git') && line.includes('write-tree')) {
        return { status: 0, stdout: `${'2'.repeat(40)}\n`, stderr: '' };
      }
      if (line.includes('package:mac')) {
        createDistApp(options.cwd);
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    const execAsync = async (
      command: string,
      args: string[],
      options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
    ) => {
      calls.push(`async:${[command, ...args].join(' ')}`);
      return execShort(command, args, options);
    };
    const baseDeps = createReleaseDeps({
      repoRoot: root,
      tmpDir: makeTmpDir('sd-cli-entry-build-'),
      execShort,
      execAsync,
      env: { PATH: process.env.PATH ?? '' },
      platform: 'darwin',
      stdout: { write: () => true },
      stderr: {
        write: (chunk) => {
          process.stderr.write(String(chunk));
          return true;
        }
      },
      smokeTest: async () => ({
        ok: true,
        healthStatus: 200,
        kbStatus: 200,
        toolCount: 1,
        demoToolCount: 1,
        exitCode: 0,
        durationMs: 1
      }),
      exportSnapshot: ({ outDir }: { outDir: string }) => {
        for (const rel of [
          'package.json',
          'package-lock.json',
          'extension/manifest.json',
          'scripts/mcp-guide.mjs',
          'scripts/notes-mcp-server.mjs',
          'scripts/mcp.mjs',
          'README.md',
          'README.zh-CN.md',
          'PRIVACY.md',
          'THIRD_PARTY_NOTICES.md',
          '.github/ISSUE_TEMPLATE/bug_report.yml',
          'tests/unit/v075ChromeExt.test.ts',
          'tests/unit/v075AstraR5DistillShell.test.ts',
          'tests/unit/v075CaptionOutlineGuide.test.ts',
          'tests/unit/v075McpUpgrade.test.ts',
          'tests/e2e/live-chrome-ext-bridge.spec.ts',
          'LICENSE',
          'CHANGELOG.md',
          'CONTRIBUTING.md',
          'SECURITY.md',
          'resources/icons/StudyDesk.ico',
          'resources/icons/StudyDesk-256.png',
          'extension/icons/icon16.png',
          'extension/icons/icon32.png',
          'extension/icons/icon48.png',
          'extension/icons/icon128.png'
        ]) {
          const dest = path.join(outDir, rel);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          const source = path.join(root, rel);
          if (rel === 'package.json') {
            const pkg = JSON.parse(fs.readFileSync(source, 'utf8'));
            pkg.private = false;
            fs.writeFileSync(dest, `${JSON.stringify(pkg, null, 2)}\n`);
          } else {
            fs.copyFileSync(source, dest);
          }
        }
        fs.mkdirSync(path.join(outDir, '.github', 'workflows'), { recursive: true });
        fs.copyFileSync(
          path.join(root, '.github', 'workflows', 'build-windows.yml'),
          path.join(outDir, '.github', 'workflows', 'build-windows.yml')
        );
      }
    });
    const deps = {
      ...baseDeps,
      exportSnapshot: baseDeps.exportSnapshot
    };
    expect(deps).not.toHaveProperty('exec');
    const localCode = await runReleaseCli(['local', '--dry-run', '--skip-tests'], { deps });
    expect(localCode, calls.join('\n')).toBe(0);
    const publicCode = await runReleaseCli(['public', '--version', '0.7.10', '--dry-run'], {
      deps
    });
    expect(publicCode, calls.join('\n')).toBe(0);
    expect(calls.some((line) => line.startsWith('short:git -C'))).toBe(true);
    expect(calls.some((line) => line.startsWith('async:'))).toBe(true);
    expect(calls.join('\n')).not.toContain('deps.exec');
  });
});

function root(deps: { repoRoot: string }): string {
  return deps.repoRoot;
}

function rootOf(deps: { repoRoot: string }): string {
  return deps.repoRoot;
}
