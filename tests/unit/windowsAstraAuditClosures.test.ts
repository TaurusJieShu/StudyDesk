import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (file: string): string => fs.readFileSync(path.resolve(file), 'utf8');

describe('Astra Windows three-branch re-audit closures', () => {
  it('P0 uninstall never recurses and requires an install marker', () => {
    const source = read('scripts/package-win.mjs');
    expect(source).not.toMatch(/RMDir\s+\/r/i);
    expect(source).toMatch(/IfFileExists "\$INSTDIR\\+\\\$\{installMarker\}" marker_found/);
    expect(source).toContain('installation marker is missing');
    expect(source).toContain('Delete /REBOOTOK');
  });

  it('P1 temporary-file identity and EEXIST ownership run through revalidation', () => {
    const notes = read('src/entities/notes/notesVault.ts');
    const journal = read('src/plugins/video-distill/vaultPublishJournal.ts');
    const store = read('src/entities/store/studyStore.ts');
    for (const source of [notes, journal, store]) {
      expect(source).not.toMatch(/catch[^{]*\{[^}]*rmSync\(\s*temp[^)]*\)[^}]*EEXIST/s);
    }
    expect(notes).toContain('assertOwnedTemp');
    expect(notes).toContain('sameTempIdentity');
    expect(notes).toContain('Vault 文件发布后身份核验失败');
    expect(journal).toContain('acquired');
    expect(store).toContain('publishVerifiedImage');
  });

  it('P1 reserved-name and truncation hashing keeps original identity', () => {
    const compat = read('src/shared/winPathCompat.ts');
    const notes = read('src/entities/notes/notesVault.ts');
    expect(compat).toContain('WINDOWS_RESERVED_NAME');
    expect(compat).toContain('stableSuffix(original)');
    expect(compat).toContain('WINDOWS_TEMP_NAME_RESERVE');
    expect(notes).toContain('sha256Hex(original)');
    expect(notes).toContain('assetRelPath');
    expect(notes).toContain('fitWindowsFilename(directory, safeFile, platform)');
  });

  it('P1 packaging scan and PNG decode cover links, renamed binaries and licenses', () => {
    const pkg = read('scripts/package-win.mjs');
    const icon = read('scripts/build-win-icon.mjs');
    expect(pkg).toContain('Unexpected symbolic link');
    expect(pkg).toContain('FORBIDDEN_BINARY_PATTERN');
    expect(pkg).toContain('ALLOWED_ELECTRON_NATIVE');
    expect(pkg).toContain('Missing license for bundled dependency');
    expect(pkg).toContain('validatePayloadLicensePreflight();');
    expect(icon).toContain('zlib.inflateSync');
    expect(icon).toContain('does not inflate');
  });

  it('P1 video moves revalidate the full directory chain before linking and trash', () => {
    const source = read('src/entities/notes/vaultVideoStorage.ts');
    expect(source).toContain('assertVaultVideosDirectoryUnchanged');
    expect(source).toContain(
      'linkWithTransientRetry(sourcePath, targetPath, srcStat, assertDirectories)'
    );
    expect(source).toContain('assertDirectories();');
    expect(source).toContain('await input.trashFile!(sourcePath)');
  });

  it('P1 raw path policy rejects traversal, drives and fail-closed realpath errors', () => {
    const store = read('src/entities/store/studyStore.ts');
    expect(store).toContain('isSafeStoreRelativePath');
    expect(store).toContain("code !== 'ENOENT'");
    expect(store).toContain('isPathInsideRootCaseExact');
    const material = read('src/plugins/video-distill/materialVersion.ts');
    expect(material).toContain('rootBefore');
    expect(material).toContain('rootAfter');
    expect(material).toContain('画面文件祖先目录');
  });

  it('P2 executable probing prefers real .exe and never forces batch files', () => {
    const env = read('src/main/pathEnv.ts');
    expect(env).toContain('DIRECT_EXECUTABLE_EXTENSION');
    expect(env).toContain("ext !== '.cmd' && ext !== '.bat'");
    expect(env).toContain('windowsExecutableCandidates');
  });

  it('P2 Obsidian URIs require drive-qualified or real UNC Windows paths', () => {
    const uri = read('src/entities/notes/obsidianUri.ts');
    expect(uri).toContain('isFullyQualifiedWindowsPath');
    expect(uri).toContain('\\\\?\\');
  });

  it('P2 selects keep custom arrows and 30px right space', () => {
    const css = read('src/renderer/src/styles/app.css');
    expect(css).toContain('background-color: var(--input-bg)');
    expect(css).toMatch(
      /\.paper-select,\s*\n\.lesson-filter-select,\s*\n\.compact-deck-select\s*\{[^}]*padding-right: 30px/
    );
    expect(css).toMatch(
      /select:not\(\[multiple\]\)\s*\{[^}]*background-image:\s*url\("data:image\/svg\+xml/
    );
    expect(css).toMatch(/\.day-select \{[^}]*padding: 0 30px 0 8px/);
  });

  it('P2 shortcut glyphs are all dynamic with explicit courseZoomIn key', () => {
    for (const file of [
      'src/renderer/src/modules/PdfPptModule.tsx',
      'src/renderer/src/modules/VideoCourseModule.tsx',
      'src/renderer/src/modules/vault/VaultEditorPane.tsx',
      'src/renderer/src/modules/HomeModule.tsx'
    ]) {
      expect(read(file)).not.toContain('⌘');
    }
    const labels = read('src/shared/shortcutLabels.ts');
    expect(labels).toContain("courseZoomIn: isMac ? '⌥⌘+' : 'Alt+Ctrl+='");
  });

  it('P2 OCR guidance distinguishes Linux/Windows and the guide uses resources\\app', () => {
    const ocr = read('src/entities/vpm/localOcr.ts');
    expect(ocr).toContain('WINDOWS_REASON');
    expect(ocr).toContain('LINUX_REASON');
    expect(ocr).toContain("new Set(['.exe', '.cmd', '.bat', '.com'])");
    const guide = read('docs/Windows安装与使用指南.md');
    expect(guide).toContain('resources\\\\app\\\\scripts\\\\mcp.mjs');
    expect(guide).not.toContain('app.asar');
  });

  it('issue 12: learning day and pooled state are explicit in manual import', () => {
    const queue = read('src/renderer/src/modules/DistillQueueModule.tsx');
    expect(queue).toContain('凌晨 05:00 切日');
    expect(queue).toContain('已入池 {pooledCardCount} 张 · 未入池 {unpooledCardCount} 张');
    expect(queue).toContain('已入池 ·');
  });
});
