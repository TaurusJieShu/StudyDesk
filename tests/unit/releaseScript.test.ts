import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM release helper module has no TypeScript declarations.
import * as releaseLib from '../../scripts/release-lib.mjs';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const RELEASE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'release.mjs');
const tmpDirs: string[] = [];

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
    const execute = releaseLib.parseReleasePublicArgs(['--version', '0.7.9', '--execute']);
    expect(execute.dryRun).toBe(false);
    expect(execute.execute).toBe(true);
    expect(() =>
      releaseLib.parseReleasePublicArgs(['--version', '0.7.9', '--execute', '--dry-run'])
    ).toThrow(/不能同时使用/);
  });

  it('parses --draft, --win-mode defaults, --close-issues and other public options', () => {
    const mac = releaseLib.parseReleasePublicArgs(['--version', '0.7.9'], { platform: 'darwin' });
    expect(mac.winMode).toBe('ci');
    const win = releaseLib.parseReleasePublicArgs(['--version', '0.7.9'], { platform: 'win32' });
    expect(win.winMode).toBe('local');
    const local = releaseLib.parseReleasePublicArgs([
      '--version',
      '0.7.9',
      '--draft',
      '--win-mode',
      'local',
      '--close-issues',
      '16, 17,16',
      '--notes-file',
      'notes.md',
      '--remote',
      'upstream',
      '--branch',
      'release',
      '--execute'
    ]);
    expect(local.draft).toBe(true);
    expect(local.winMode).toBe('local');
    expect(local.closeIssues).toEqual([16, 17]);
    expect(local.notesFile).toBe('notes.md');
    expect(local.remote).toBe('upstream');
    expect(local.branch).toBe('release');
    expect(local.dryRun).toBe(false);
    expect(() =>
      releaseLib.parseReleasePublicArgs(['--version', '0.7.9', '--win-mode', 'bogus'])
    ).toThrow(/win-mode/);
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
    const createDistApp = () => {
      const app = path.join(root, 'dist-app', 'StudyDesk.app');
      const bin = path.join(app, 'Contents', 'MacOS', 'StudyDesk');
      fs.mkdirSync(path.dirname(bin), { recursive: true });
      fs.writeFileSync(bin, 'fake-binary');
    };
    const exec = (command: string, args: string[]) => {
      const line = [command, ...args].join(' ');
      commands.push(line);
      if (line.includes('package:mac')) {
        createDistApp();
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

  it('aborts on dirty worktree unless --allow-dirty is passed', async () => {
    const dirtyCommands: string[] = [];
    const { logs, deps } = makeDeps({
      exec: (command: string, args: string[]) => {
        const line = [command, ...args].join(' ');
        dirtyCommands.push(line);
        if (line.includes('package:mac')) {
          const app = path.join(rootOf(deps), 'dist-app', 'StudyDesk.app');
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
    const exec = (command: string, args: string[]) => {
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
      if (line.includes('remote get-url')) {
        return { status: 0, stdout: 'https://github.com/studydesk/studydesk.git\n', stderr: '' };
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
      if (line.startsWith('/usr/bin/codesign -dv')) {
        return { status: 0, stdout: '', stderr: 'Signature=adhoc\n' };
      }
      if (line.includes('package-mac') || line.includes('package:mac:dmg')) {
        // Simulate package:mac:dmg producing dist-app artifacts.
        fs.mkdirSync(path.join(root, 'dist-app', 'StudyDesk.app', 'Contents', 'MacOS'), {
          recursive: true
        });
        fs.writeFileSync(
          path.join(root, 'dist-app', 'StudyDesk.app', 'Contents', 'MacOS', 'StudyDesk'),
          'fake-binary'
        );
        fs.writeFileSync(
          path.join(
            root,
            'dist-app',
            `StudyDesk-${overrides.buildVersion ?? '0.7.8'}-macos-arm64.dmg`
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
        platform: 'darwin',
        arch: 'arm64',
        env: {},
        exec,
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
    expect(output).toContain('步骤 1/6 版本号校验与同步规划');
    expect(output).toContain('步骤 2/6 全仓门禁');
    expect(output).toContain('步骤 3/6 脱敏与开源合规硬门禁');
    expect(output).toContain('步骤 4/6 双端构建与产物核验');
    expect(output).toContain('步骤 5/6 Release Notes 草稿');
    expect(output).toContain('步骤 6/6 发布执行');
    expect(output).toContain('npm run typecheck');
    expect(output).toContain('npm run build');
    expect(output).toContain('npm test -- --maxWorkers=4');
    expect(output).toContain('临时目录验证版本号同步通过');
    expect(output).toContain('export-public-source 扫描通过');
    expect(output).toContain('提交头扫描通过');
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
    expect(output).toContain('gh release edit v0.7.9 --draft=false');
    expect(result.closeIssues).toEqual([16, 17]);
    expect(result.draft).toBe(true);

    // Safety: no commit/tag/push/gh release/gh issue command ran.
    const forbidden = commands.filter((command) =>
      /(?:^|\s)(?:git\s+(?:commit|tag|push)|gh\s+(?:release|issue))(?:\s|$)/.test(command)
    );
    expect(forbidden).toEqual([]);
    // Dry-run must not leave version changes in the worktree.
    expect(JSON.parse(fs.readFileSync(path.join(root(deps), 'package.json'), 'utf8')).version).toBe(
      '0.7.8'
    );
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

  it('hard-fails when commit headers leak local identity or private paths', async () => {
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
        exec: (command: string, args: string[]) => {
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
          if (line.includes('remote get-url')) {
            return {
              status: 0,
              stdout: 'https://github.com/studydesk/studydesk.git\n',
              stderr: ''
            };
          }
          if (line.includes('tag --merged')) return { status: 0, stdout: 'v0.7.8\n', stderr: '' };
          if (line.includes('check-ignore')) return { status: 0, stdout: '', stderr: '' };
          return { status: 0, stdout: '', stderr: '' };
        }
      }
    });
    expect(leaky.ok).toBe(false);
    expect(leaky.error.message).toMatch(/提交头脱敏门禁未通过/);
    const details = (leaky.error.details ?? []).join('\n');
    expect(details).toContain(`${'e'.repeat(10)}`);
    expect(details).toContain('local-username');
    expect(details).toContain('local-hostname');
    expect(details).toContain('personal-home-path');
    // Never echo the actual leaked username/host in the diagnostic output.
    const output = logs.join('');
    expect(output).not.toContain(leakUser);
    expect(output).not.toContain(leakHost);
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

  it('accepts 46-48 MCP tools as long as core tools are complete, and rejects missing ones', () => {
    const parse = releaseLib.parseMcpCheckOutput;
    const output = `MCP 工具：47 个（全部带 annotations）✓（${releaseLib.REQUIRED_CORE_MCP_TOOLS.join(', ')}, extra_a, extra_b）\n结论：可连接 ✓\n`;
    const parsed = parse(output);
    expect(parsed.toolCount).toBe(47);
    expect(() => releaseLib.assertMcpToolCoverage({ ...parsed, label: 'test' })).not.toThrow();
    const fortyEight = parse(output.replace('47 个', '48 个'));
    expect(() => releaseLib.assertMcpToolCoverage({ ...fortyEight, label: 'test' })).not.toThrow();
    const tooFew = parse(output.replace('47 个', '45 个'));
    expect(() => releaseLib.assertMcpToolCoverage({ ...tooFew, label: 'test' })).toThrow(/≥ 46/);
    const missingCore = parse(
      output.replace(releaseLib.REQUIRED_CORE_MCP_TOOLS[0], 'some_other_tool')
    );
    expect(() => releaseLib.assertMcpToolCoverage({ ...missingCore, label: 'test' })).toThrow(
      /缺少核心工具/
    );
  });

  it('validates the Windows release workflow for Draft Release append uploads', () => {
    const workflow = fs.readFileSync(
      path.join(REPO_ROOT, '.github', 'workflows', 'build-windows.yml'),
      'utf8'
    );
    expect(releaseLib.validateWindowsReleaseWorkflow(workflow)).toEqual([]);
    expect(workflow).toContain('workflow_dispatch:');
    expect(workflow).toContain('release_tag:');
    expect(workflow).toContain('tags:');
    expect(workflow).toContain("'v*'");
    expect(workflow).toContain('ref: ${{ inputs.release_tag || github.ref }}');
    expect(workflow).toContain('gh release view $tag');
    expect(workflow).toContain('gh release upload $tag @assets --clobber');
    expect(workflow).toContain('SHA256SUMS-windows.txt');
    expect(workflow).not.toMatch(/gh release create/);
    expect(workflow).not.toMatch(/--draft=false/);

    for (const [mutated, expected] of [
      [
        workflow.replace('gh release upload $tag @assets --clobber', 'gh release upload $tag'),
        'gh release upload'
      ],
      [`${workflow}\nrun: gh release create v1.0.0\n`, 'must not call gh release create'],
      [workflow.replace(/SHA256SUMS-windows\.txt/g, 'WRONG.txt'), 'SHA256SUMS-windows.txt'],
      [workflow.replace('ref: ${{ inputs.release_tag || github.ref }}', ''), ''],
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
});

function root(deps: { repoRoot: string }): string {
  return deps.repoRoot;
}

function rootOf(deps: { repoRoot: string }): string {
  return deps.repoRoot;
}
