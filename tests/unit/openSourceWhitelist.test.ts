import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildRedlineRules,
  exportPublicSource,
  isForbiddenArtifactPath,
  isWhitelistedPublicPath,
  parseExtraRedlineTerms,
  readExtraRedlineTermsFile,
  resolveExtraRedlineTerms,
  scanExportedTree
} from '../../scripts/export-public-source.mjs';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const EXPORT_SCRIPT = path.join(REPO_ROOT, 'scripts', 'export-public-source.mjs');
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

describe('open-source whitelist and clean export', () => {
  it('enforces strict path whitelist and excludes internal evidence, binaries, and Windows drafts', () => {
    expect(isWhitelistedPublicPath('LICENSE')).toBe(true);
    expect(isWhitelistedPublicPath('THIRD_PARTY_NOTICES.md')).toBe(true);
    expect(isWhitelistedPublicPath('SECURITY.md')).toBe(true);
    expect(isWhitelistedPublicPath('PRIVACY.md')).toBe(true);
    expect(isWhitelistedPublicPath('README.zh-CN.md')).toBe(true);
    expect(isWhitelistedPublicPath('CHANGELOG.md')).toBe(true);
    expect(isWhitelistedPublicPath('build/entitlements.mac.plist')).toBe(true);
    expect(isWhitelistedPublicPath('build/entitlements.mac.inherit.plist')).toBe(true);
    expect(isWhitelistedPublicPath('docs/连接Agent.md')).toBe(true);
    expect(isWhitelistedPublicPath('docs/Windows安装与使用指南.md')).toBe(true);
    expect(isWhitelistedPublicPath('scripts/build-win-icon.mjs')).toBe(true);
    expect(isWhitelistedPublicPath('scripts/package-win.mjs')).toBe(true);
    expect(isWhitelistedPublicPath('docs/笔记写回约定.md')).toBe(true);
    expect(isWhitelistedPublicPath('docs/Chrome扩展使用指南.md')).toBe(true);
    expect(isWhitelistedPublicPath('tests/fixtures/vault-sample/cards/2026-12-24/a.md')).toBe(true);
    expect(isWhitelistedPublicPath('resources/ocr-macos.swift')).toBe(true);
    expect(isWhitelistedPublicPath('extension/icons/icon16.png')).toBe(true);
    for (const rel of [
      'tests/foo-private.mov',
      'resources/raw-recording.mp4',
      'scripts/tools.zip',
      'tests/debug.dmg'
    ]) {
      expect(isWhitelistedPublicPath(rel)).toBe(false);
    }

    expect(isWhitelistedPublicPath('docs/evidence/vault-sample/cards/a.md')).toBe(false);
    expect(isWhitelistedPublicPath('docs/handoff/notes.md')).toBe(false);
    expect(isWhitelistedPublicPath('docs/产品定义.md')).toBe(false);
    expect(isWhitelistedPublicPath('report.md')).toBe(false);
    expect(isWhitelistedPublicPath('resources/ocr-macos')).toBe(false);
    expect(isWhitelistedPublicPath('resources/transcribe-macos')).toBe(false);
    expect(isWhitelistedPublicPath('electron-builder.win.json')).toBe(false);
    expect(isWhitelistedPublicPath('build/installer.nsh')).toBe(false);
    expect(isWhitelistedPublicPath('src/.DS_Store')).toBe(false);
    expect(isWhitelistedPublicPath('dist/main/main.js')).toBe(false);
    expect(isWhitelistedPublicPath('dist-app/StudyDesk.app/Contents/Info.plist')).toBe(false);
    expect(isWhitelistedPublicPath('.github/workflows/build-windows.yml')).toBe(true);
    expect(isWhitelistedPublicPath('scripts/practice-mcp-tools.mjs')).toBe(true);
    for (const rel of [
      'storage/studydesk.db',
      'storage/studydesk.db-wal',
      'storage/studydesk.sqlite',
      'storage/card.wal',
      'storage/card.shm',
      'build/debug.log',
      '.env',
      'src/.env.local',
      'config.yaml'
    ]) {
      expect(isForbiddenArtifactPath(rel), rel).toBe(true);
      expect(isWhitelistedPublicPath(rel), rel).toBe(false);
    }
    expect(isForbiddenArtifactPath('src/shared/distillPolicy.ts')).toBe(false);
    expect(isForbiddenArtifactPath('.env.example')).toBe(true);
  });

  it('declares the StudyDesk project license as GPL-3.0-only without relicensing third parties', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      license: string;
    };
    const lock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package-lock.json'), 'utf8')) as {
      packages: Record<string, { license?: string }>;
    };
    expect(pkg.license).toBe('GPL-3.0-only');
    expect(lock.packages['']?.license).toBe('GPL-3.0-only');

    const license = fs.readFileSync(path.join(REPO_ROOT, 'LICENSE'), 'utf8');
    expect(license).toMatch(/^ {20}GNU GENERAL PUBLIC LICENSE\n {23}Version 3, 29 June 2007\n/);
    expect(license).toContain('END OF TERMS AND CONDITIONS');
    expect(license.trimEnd().split('\n')).toHaveLength(674);
    expect(crypto.createHash('sha256').update(license).digest('hex')).toBe(
      '3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986'
    );

    const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
    const readmeZh = fs.readFileSync(path.join(REPO_ROOT, 'README.zh-CN.md'), 'utf8');
    expect(readme).toContain('GPL-3.0-only');
    expect(readme).toContain('<a href="./README.zh-CN.md">简体中文</a>');
    expect(readmeZh).toContain('GPL-3.0-only');
    expect(readmeZh).toContain('<a href="./README.md">English</a>');
    expect(readme).not.toContain('StudyDesk is MIT licensed');
    expect(readmeZh).not.toContain('**MIT');

    const notices = fs.readFileSync(path.join(REPO_ROOT, 'THIRD_PARTY_NOTICES.md'), 'utf8');
    expect(notices).toContain('GPL-3.0-only');
    expect(notices).toContain('### pngjs 7.0.0 — MIT');
    expect(notices).toContain('Electron is distributed');
    expect(notices).toContain('under the MIT License');
  });

  it('converts an independent private package into a public package', () => {
    const source = makeTmpDir('sd-private-source-');
    const outDir = makeTmpDir('sd-public-target-');
    for (const rel of [
      'LICENSE',
      'README.md',
      'README.zh-CN.md',
      'CONTRIBUTING.md',
      'THIRD_PARTY_NOTICES.md',
      'SECURITY.md',
      'PRIVACY.md',
      'CHANGELOG.md'
    ]) {
      fs.writeFileSync(path.join(source, rel), 'sample\n');
    }
    fs.writeFileSync(
      path.join(source, 'package.json'),
      JSON.stringify({ name: 'sample', private: true })
    );
    const result = exportPublicSource({ repoRoot: source, mode: 'worktree', outDir });
    expect(result.violations).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8')).private).toBe(
      true
    );
    expect(JSON.parse(fs.readFileSync(path.join(outDir, 'package.json'), 'utf8')).private).toBe(
      false
    );
  });

  it('exports a clean public snapshot with private=false, zero violations, and runnable fixture tests', () => {
    const outDir = makeTmpDir('sd-public-export-');
    const result = exportPublicSource({
      repoRoot: REPO_ROOT,
      mode: 'worktree',
      outDir
    });

    expect(result.violations).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.includedCount).toBeGreaterThan(100);

    // Governance, entitlements, and synthetic fixtures must exist.
    for (const rel of [
      'tests/fixtures/course-fixture.mp4',
      ...['concept-4', 'concept-18', 'derivation-6', 'derivation-17'].map(
        (name) => `tests/fixtures/single-distill/${name}.png`
      ),
      'LICENSE',
      'README.md',
      'README.zh-CN.md',
      'CONTRIBUTING.md',
      'THIRD_PARTY_NOTICES.md',
      'SECURITY.md',
      'PRIVACY.md',
      'CHANGELOG.md',
      'build/entitlements.mac.plist',
      'build/entitlements.mac.inherit.plist',
      '.github/ISSUE_TEMPLATE/bug_report.yml',
      '.github/ISSUE_TEMPLATE/config.yml',
      'docs/连接Agent.md',
      'docs/Windows安装与使用指南.md',
      'scripts/build-win-icon.mjs',
      'scripts/package-win.mjs',
      'docs/笔记写回约定.md',
      'docs/Chrome扩展使用指南.md',
      'src/main/silentTestGuard.ts',
      'src/plugins/transcriber/officialWhisperModels.mjs',
      'src/plugins/transcriber/whisperModelValidation.ts',
      'src/plugins/transcriber/diagnostics.ts',
      'tests/unit/silentTestGuard.test.ts',
      'tests/unit/whisperSetupAndRouting.test.ts',
      'src/plugins/practice-v2/serviceV2.ts',
      'src/plugins/practice-v2/ipcV2.ts',
      'src/entities/notes/vaultNavigation.ts',
      'src/renderer/src/modules/practice-v2/PracticeV2Module.tsx',
      'src/renderer/src/modules/PracticeModuleHost.tsx',
      'src/renderer/src/styles/practice-v2.css',
      'src/renderer/src/styles/practice-v2-focus.css',
      'src/shared/practiceV3Contract.ts',
      'src/plugins/practice/v3/service.ts',
      'src/plugins/practice/v3/httpRouter.ts',
      'src/plugins/practice/v3/ipcHandlers.ts',
      'src/renderer/src/modules/practice-v3/PracticeV3Root.tsx',
      'src/renderer/src/modules/practice-v3/types.ts',
      'src/renderer/src/modules/practice-v3/practice-v3.css',
      'scripts/practice-mcp-tools.mjs',
      'src/shared/practiceV2.ts',
      'tests/e2e/practice-v2.spec.ts',
      'tests/unit/practiceV2Backend.test.ts',
      'tests/unit/practiceV2Focus.test.ts',
      'tests/unit/practiceV2LibraryHost.test.ts',
      'tests/unit/practiceV3Backend.test.ts',
      'tests/unit/practiceV3Ui.test.ts',
      'tests/unit/practiceV3Mcp.test.ts',
      'tests/unit/practiceV3Integration.test.ts',
      'tests/fixtures/vault-sample/cards/2026-12-24/20261224-224421-092f.md'
    ]) {
      expect(fs.existsSync(path.join(outDir, rel)), `missing ${rel}`).toBe(true);
    }

    const html = fs.readFileSync(path.join(outDir, 'tests/fixtures/course.html'), 'utf8');
    for (const match of html.matchAll(/src=["']\.\/([^"']+\.(?:mp4|png))["']/g)) {
      expect(fs.existsSync(path.join(outDir, 'tests/fixtures', match[1]!)), match[1]).toBe(true);
    }
    const materials = JSON.parse(
      fs.readFileSync(path.join(outDir, 'tests/fixtures/single-distill/material.json'), 'utf8')
    ) as Array<{ key: string; frames: number[] }>;
    for (const lesson of materials) {
      for (const frame of lesson.frames) {
        const rel = `tests/fixtures/single-distill/${lesson.key}-${frame}.png`;
        expect(fs.existsSync(path.join(outDir, rel)), rel).toBe(true);
      }
    }

    // Internal files and compiled helpers must be excluded.
    for (const rel of [
      'docs/evidence',
      'docs/handoff',
      'docs/产品定义.md',
      'report.md',
      'resources/ocr-macos',
      'resources/transcribe-macos'
    ]) {
      expect(fs.existsSync(path.join(outDir, rel)), `should exclude ${rel}`).toBe(false);
    }

    // The public copy can itself be exported without changing source bytes.
    const exportedPkg = JSON.parse(fs.readFileSync(path.join(outDir, 'package.json'), 'utf8'));
    const repoPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    expect(exportedPkg.private).toBe(false);
    expect([true, false]).toContain(repoPkg.private);
    expect({ ...exportedPkg, private: repoPkg.private }).toEqual(repoPkg);
    for (const rel of result.includedFiles.filter((file) => file !== 'package.json')) {
      expect(
        fs.readFileSync(path.join(outDir, rel)).equals(fs.readFileSync(path.join(REPO_ROOT, rel))),
        rel
      ).toBe(true);
    }

    // Red-line scanner must catch injected personal paths, non-whitelisted files, and Mach-O headers.
    const leakFile = path.join(outDir, 'src', '__injected_leak.ts');
    const fakePersonalPath = `const p = '/Users/' + 'alice-dev/secret';\n`.replace("' + '", '');
    const fakeWindowsPath = ['C:', 'Users', 'alice-dev', 'secret'].join('\\');
    const fakeHost = ['bob@workstation', 'local'].join('.');
    fs.writeFileSync(leakFile, `${fakePersonalPath}\n${fakeWindowsPath}\n${fakeHost}\n`, 'utf8');
    const blockedPaths = [
      'tests/foo-private.mov',
      'resources/raw-recording.mp4',
      'scripts/tools.zip',
      'tests/debug.dmg'
    ];
    for (const rel of blockedPaths) fs.writeFileSync(path.join(outDir, rel), 'test');
    const machOFile = path.join(outDir, 'resources', 'fake-bin');
    fs.writeFileSync(machOFile, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00, 0x00, 0x00]));
    const dirtyScan = scanExportedTree(outDir);
    expect(dirtyScan.ok).toBe(false);
    expect(dirtyScan.violations.some((v) => v.rule === 'personal-home-path')).toBe(true);
    expect(dirtyScan.violations.some((v) => v.rule === 'windows-home-path')).toBe(true);
    expect(dirtyScan.violations.some((v) => v.rule === 'local-hostname')).toBe(true);
    expect(dirtyScan.violations.some((v) => v.rule === 'mach-o-binary')).toBe(true);
    for (const rel of blockedPaths) {
      expect(
        dirtyScan.violations.some((v) => v.file === rel && v.rule === 'non-whitelisted-path')
      ).toBe(true);
      fs.rmSync(path.join(outDir, rel));
    }
    fs.rmSync(leakFile, { force: true });
    fs.rmSync(machOFile, { force: true });
    expect(scanExportedTree(outDir).ok).toBe(true);

    // Fixture-backed tests pass inside the clean exported tree (zero docs/evidence/).
    fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(outDir, 'node_modules'));
    // Reuse the compiler module cache when available; the helper is still compiled
    // from the exported source into its own temporary output by the fixture test.
    const swiftCache = process.env.STUDYDESK_SWIFT_MODULE_CACHE || path.join(REPO_ROOT, '.build', 'swift-module-cache');
    const vitestBin = path.join(outDir, 'node_modules', '.bin', 'vitest');
    const testRun = spawnSync(
      vitestBin,
      [
        'run',
        'tests/unit/demoPack.test.ts',
        'tests/unit/vpmDemoServer.test.ts',
        'tests/unit/v075OcrAlignmentLint.test.ts'
      ],
      {
        cwd: outDir,
        encoding: 'utf8',
        timeout: 45_000,
        env: { ...process.env, STUDYDESK_SWIFT_MODULE_CACHE: swiftCache, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' }
      }
    );
    expect(testRun.status, `stderr:\n${testRun.stderr}\nstdout:\n${testRun.stdout}`).toBe(0);
  }, 55_000);

  it('blocks personal paths, private addresses, credentials, injected terms, and runtime artifacts', () => {
    const outDir = makeTmpDir('sd-public-redlines-');
    const result = exportPublicSource({ repoRoot: REPO_ROOT, mode: 'worktree', outDir });
    expect(result.violations).toEqual([]);

    // Every identifier below is fully synthetic; no real person or service.
    const sampleUser = 'demo-user';
    const sampleOwner = 'sample-private-owner';
    const sampleDomain = 'corp-internal.example.invalid';
    const userHome = ['', 'Users', sampleUser, 'secret'].join('/');
    const windowsHome = ['C:', 'Users', sampleUser, 'secret'].join('\\');
    const vaultUser = 'vault-user';
    const vaultName = ['StudyDesk', 'Vault'].join('');
    const vaultPath = ['', 'Users', vaultUser, vaultName].join('/');
    const tailscale = ['100', '64', '0', '3'].join('.');
    const lan = ['192', '168', '1', '2'].join('.');
    const tenNet = ['10', '23', '4', '5'].join('.');
    const bearer = `Bearer ${'A'.repeat(32)}`;
    const openAiKey = `sk-${'x'.repeat(24)}`;
    const githubToken = `ghp_${'a'.repeat(32)}`;
    const privateKey = `-----BEGIN ${'OPENSSH '}PRIVATE KEY-----`;
    const userWatch = `https://www.bilibili.com/feed/${'history'}`;

    const textLeaks = [
      `const home = '${userHome}';`,
      `const win = '${windowsHome}';`,
      `const vault = '${vaultPath}';`,
      `const user = '${sampleUser}';`,
      `const domain = '${sampleDomain}';`,
      `const repo = 'https://github.com/${sampleOwner}/StudyDesk';`,
      `const tail = '${tailscale}';`,
      `const lan = '${lan}';`,
      `const ten = '${tenNet}';`,
      `const auth = '${bearer}';`,
      `const key = '${openAiKey}';`,
      `const gh = '${githubToken}';`,
      privateKey,
      `const history = '${userWatch}';`
    ];
    const leakFile = path.join(outDir, 'src', '__redline_probe.ts');
    fs.writeFileSync(leakFile, textLeaks.join('\n'), 'utf8');
    const artifacts = [
      'storage/studydesk.db',
      'storage/studydesk.db-wal',
      'storage/studydesk.sqlite',
      'storage/card.shm',
      'build/debug.log',
      '.env',
      'config.yaml'
    ];
    for (const rel of artifacts) {
      fs.mkdirSync(path.dirname(path.join(outDir, rel)), { recursive: true });
      fs.writeFileSync(path.join(outDir, rel), 'runtime artifact');
    }
    // Private vocabulary is injected at release time, not hardcoded in source.
    // Domain-shaped terms are matched with a plain literal rule, like a path.
    const scan = scanExportedTree(outDir, {
      extraTerms: [sampleUser, sampleOwner, sampleDomain]
    });
    expect(scan.ok).toBe(false);
    for (const artifact of artifacts) {
      expect(
        scan.violations.some((v) => v.file === artifact && v.rule === 'forbidden-artifact-path'),
        artifact
      ).toBe(true);
    }
    for (const rule of [
      'personal-home-path',
      'windows-home-path',
      'real-vault-path',
      'private-cgnat-ip',
      'private-rfc1918-ip',
      'personal-watch-history',
      'hardcoded-bearer-token',
      'hardcoded-token-like',
      'private-key-material'
    ]) {
      expect(
        scan.violations.some((v) => v.file === 'src/__redline_probe.ts' && v.rule === rule),
        rule
      ).toBe(true);
    }
    for (const term of [sampleUser, sampleOwner, sampleDomain]) {
      expect(
        scan.violations.some(
          (v) => v.file === 'src/__redline_probe.ts' && v.rule === 'injected-private-term'
        ),
        term
      ).toBe(true);
    }
    // Violations must never echo the injected private term.
    const serialized = JSON.stringify(scan.violations);
    for (const term of [sampleUser, sampleOwner, sampleDomain]) {
      expect(serialized).not.toContain(term);
    }
    const domainRule = buildRedlineRules({ extraTerms: [sampleDomain] }).find(
      (rule) => rule.id === 'injected-private-term'
    );
    expect(domainRule?.regex.test(sampleDomain)).toBe(true);

    // Approved binary assets must also be scanned, not skipped by extension.
    const leakyPng = path.join(outDir, 'extension', 'icons', 'icon16.png');
    const original = fs.readFileSync(leakyPng);
    fs.writeFileSync(
      leakyPng,
      Buffer.concat([original, Buffer.from(`\n${sampleUser}\n`, 'latin1')])
    );
    expect(
      scanExportedTree(outDir, { extraTerms: [sampleUser] }).violations.some(
        (v) => v.file === 'extension/icons/icon16.png' && v.rule === 'injected-private-term'
      )
    ).toBe(true);
    fs.rmSync(leakFile, { force: true });
    for (const artifact of artifacts) fs.rmSync(path.join(outDir, artifact), { force: true });
    fs.writeFileSync(leakyPng, original);
    expect(scanExportedTree(outDir).ok).toBe(true);
  }, 55_000);

  it('resolves release-only terms from env, file, and explicit options without hardcoding them', () => {
    expect(parseExtraRedlineTerms('alpha, beta\n gamma \n\nalpha')).toEqual([
      'alpha',
      'beta',
      'gamma'
    ]);
    expect(parseExtraRedlineTerms('ab, x, ok-term')).toEqual(['ok-term']);
    expect(parseExtraRedlineTerms('bad\u0000term, good-term')).toEqual(['good-term']);

    const fileDir = makeTmpDir('sd-extra-terms-');
    const termsFile = path.join(fileDir, 'private-terms.txt');
    fs.writeFileSync(termsFile, 'file-only-term\nsecond-file-term\n', 'utf8');
    expect(readExtraRedlineTermsFile(termsFile)).toEqual(['file-only-term', 'second-file-term']);
    expect(() => readExtraRedlineTermsFile(path.join(fileDir, 'missing.txt'))).toThrow(
      /Cannot read --extra-redline-file/
    );
    const emptyFile = path.join(fileDir, 'empty.txt');
    fs.writeFileSync(emptyFile, '\n , \n');
    expect(() => readExtraRedlineTermsFile(emptyFile)).toThrow(/no usable terms/);

    const resolved = resolveExtraRedlineTerms({
      env: { STUDYDESK_REDLINE_EXTRA_TERMS: 'env-term-one, env-term-two' },
      extraRedlineFile: termsFile,
      extraTerms: ['api-term']
    });
    expect(resolved).toEqual([
      'env-term-one',
      'env-term-two',
      'file-only-term',
      'second-file-term',
      'api-term'
    ]);

    const rules = buildRedlineRules({ extraTerms: resolved });
    const injected = rules.filter((rule) => rule.id === 'injected-private-term');
    expect(injected).toHaveLength(resolved.length);
    expect(injected[0]?.regex.test('prefix ENV-TERM-ONE suffix')).toBe(true);
    for (const rule of injected) expect(rule.regex.source).not.toMatch(/[\r\n]/);
  });

  it('rejects a release export that contains an injected private term, and never echoes it', () => {
    const outDir = makeTmpDir('sd-injected-export-');
    const first = exportPublicSource({ repoRoot: REPO_ROOT, mode: 'worktree', outDir });
    expect(first.violations).toEqual([]);
    const injected = 'sample-private-owner';
    fs.writeFileSync(
      path.join(outDir, 'CONTRIBUTING.md'),
      `${fs.readFileSync(path.join(outDir, 'CONTRIBUTING.md'), 'utf8')}\n${injected}\n`,
      'utf8'
    );
    const scan = scanExportedTree(outDir, { extraTerms: [injected] });
    expect(scan.ok).toBe(false);
    expect(
      scan.violations.some(
        (v) => v.file === 'CONTRIBUTING.md' && v.rule === 'injected-private-term'
      )
    ).toBe(true);
    expect(JSON.stringify(scan.violations)).not.toContain(injected);
    expect(scan.violations.map((v) => v.rule)).not.toContain('personal-username');
  }, 55_000);

  it('fails the release CLI for a planted term from env and --extra-redline-file', () => {
    if (!fs.existsSync(EXPORT_SCRIPT)) return; // running inside a clean exported copy
    // The synthetic term already appears above, so the CLI must reject the real
    // worktree snapshot without any test mutating the exported copy.
    const envOut = makeTmpDir('sd-cli-env-');
    const code = spawnSync(process.execPath, [EXPORT_SCRIPT, '--out', envOut, '--worktree'], {
      encoding: 'utf8',
      env: { ...process.env, STUDYDESK_REDLINE_EXTRA_TERMS: 'sample-private-owner' }
    });
    expect(code.status).toBe(1);
    expect(`${code.stdout}${code.stderr}`).toContain('injected-private-term');
    expect(`${code.stdout}${code.stderr}`).not.toContain('sample-private-owner');
    expect(fs.existsSync(path.join(envOut, 'package.json'))).toBe(true);

    const fileOut = makeTmpDir('sd-cli-file-');
    const termFile = path.join(makeTmpDir('sd-cli-terms-'), 'private.txt');
    fs.writeFileSync(termFile, 'corp-internal.example.invalid\n', 'utf8');
    const withFile = spawnSync(
      process.execPath,
      [EXPORT_SCRIPT, '--out', fileOut, '--worktree', '--extra-redline-file', termFile],
      {
        encoding: 'utf8',
        env: { ...process.env, STUDYDESK_REDLINE_EXTRA_TERMS: '' }
      }
    );
    expect(withFile.status).toBe(1);
    expect(`${withFile.stdout}${withFile.stderr}`).toContain('injected-private-term');

    const missingOut = makeTmpDir('sd-cli-missing-');
    const missing = spawnSync(
      process.execPath,
      [
        EXPORT_SCRIPT,
        '--out',
        missingOut,
        '--worktree',
        '--extra-redline-file',
        '/nonexistent/terms.txt'
      ],
      { encoding: 'utf8', env: { ...process.env, STUDYDESK_REDLINE_EXTRA_TERMS: '' } }
    );
    expect(missing.status).not.toBe(0);
    expect(`${missing.stderr}`).toContain('Cannot read --extra-redline-file');
  }, 55_000);

  it('keeps the exported scanner source itself free of personal literals', () => {
    const source = fs.readFileSync(
      path.join(REPO_ROOT, 'scripts/export-public-source.mjs'),
      'utf8'
    );
    // Identity checks live only in release-time injection, so the scanner
    // must not carry its own personal-literals block at all.
    expect(source).not.toMatch(/personalUser|legacyUser|privateDomain|privateRepoOwner/);
    expect(source).not.toMatch(/personal-username|personal-private-domain|private-repository-url/);
  });
});
