import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertAllowedPayloadPath,
  renderUninstallSection,
  validateTreeInventory
} from '../../scripts/package-win.mjs';
import { isPathInsideRootCaseExact, sanitizeWindowsSegment } from '../../src/shared/winPathCompat';
import { isFullyQualifiedWindowsPath } from '../../src/entities/notes/obsidianUri';
import { isSafeStoreRelativePath, StudyStore } from '../../src/entities/store/studyStore';
import { createLocalOcrProvider } from '../../src/entities/vpm/localOcr';
import { writeVaultPublishIntent } from '../../src/plugins/video-distill/vaultPublishJournal';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { resolveMediaBinary, windowsExecutableCandidates } from '../../src/main/pathEnv';
import { computeFrameIdentitiesSync } from '../../src/plugins/video-distill/materialVersion';

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Windows packaging payload and uninstall safety', () => {
  it.each([
    'ffmpeg.exe',
    'FFmpeg-v7-x64.exe',
    'ffprobe.1.0.exe',
    'avcodec-60.dll',
    'ffmpeg_v7_build.exe',
    'mixed.SWIFT'
  ])('rejects renamed or versioned media binaries and mixed-case Swift: %s', (name) => {
    expect(() => assertAllowedPayloadPath(`C:\\app\\${name}`)).toThrow();
  });

  it('allows only the Electron-built ffmpeg.dll by exact name', () => {
    expect(() => assertAllowedPayloadPath('C:\\app\\ffmpeg.dll')).not.toThrow();
    expect(() => assertAllowedPayloadPath('C:\\app\\FFMPEG.DLL')).not.toThrow();
    expect(() => assertAllowedPayloadPath('C:\\app\\ffmpeg-copy.dll')).toThrow();
  });

  it('rejects unexpected symlinks and recursive media directories in the payload', () => {
    const root = tempDir('sd-win-package-');
    fs.mkdirSync(path.join(root, 'nested'));
    fs.writeFileSync(path.join(root, 'nested', 'ok.txt'), 'ok');
    fs.symlinkSync(path.join(root, 'nested', 'ok.txt'), path.join(root, 'link.txt'));
    expect(() => validateTreeInventory(root, 'fixture')).toThrow(/symbolic link/i);
    fs.rmSync(path.join(root, 'link.txt'));
    fs.mkdirSync(path.join(root, 'ffmpeg-7'));
    expect(() => validateTreeInventory(root, 'fixture')).toThrow(/FFmpeg directory/i);
  });

  it('uninstalls only manifest files, removes empty dirs non-recursively, and stops without a marker', () => {
    const section = renderUninstallSection([
      'StudyDesk.exe',
      'resources/app/package.json',
      'resources/app/dist/main/main.js'
    ]);
    expect(section).not.toMatch(/RMDir\s+\/r/i);
    expect(section).toContain('Delete /REBOOTOK "$INSTDIR\\StudyDesk.exe"');
    expect(section).toContain('Delete /REBOOTOK "$INSTDIR\\resources\\app\\package.json"');
    expect(section).toContain('RMDir "$INSTDIR\\resources\\app\\dist\\main"');
    expect(section).toContain('RMDir "$INSTDIR"');
    expect(section).toContain('IfFileExists "$INSTDIR\\StudyDesk.installation" marker_found');
    expect(section).toContain('refusing to delete files');
    const dirLines = section.split('\n').filter((line) => line.startsWith('RMDir "'));
    expect(dirLines.length).toBeGreaterThan(1);
    expect(dirLines[0]).toBe('RMDir "$INSTDIR\\resources\\app\\dist\\main"');
  });

  it('dry-run validates payload and licenses before printing but tolerates macOS builds', () => {
    const source = fs.readFileSync('scripts/package-win.mjs', 'utf8');
    const dryRun = source.slice(
      source.indexOf('function runDryRun'),
      source.indexOf('function run()')
    );
    expect(dryRun).toContain('validateWindowsPackageAcceptance');
    expect(source).toContain('validatePayloadLicensePreflight(packageRoot)');
    expect(source).toContain('validateIcons(packageRoot)');
    expect(source).toContain('Missing license for bundled dependency');
  });
});

describe('Windows names, budgets and fully qualified paths', () => {
  it.each(['CON', 'CON .txt', 'COM1 .txt', 'LPT².png', 'LPT1.txt'])(
    'produces a safe hashed name for %s',
    (name) => {
      const safe = sanitizeWindowsSegment(name);
      expect(safe).not.toBe(name);
      expect(safe).not.toMatch(/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[ .:]|$)/i);
      expect(sanitizeWindowsSegment(name)).toBe(safe);
    }
  );

  it('keeps CON and CON_ distinct after sanitization', () => {
    expect(sanitizeWindowsSegment('CON')).not.toBe(sanitizeWindowsSegment('CON_'));
  });

  it('rejects case-insensitive look-alike ancestors on real paths', () => {
    expect(isPathInsideRootCaseExact('C:\\Store', 'C:\\Store\\assets\\a.png', 'win32')).toBe(true);
    expect(isPathInsideRootCaseExact('C:\\Store', 'C:\\store\\assets\\a.png', 'win32')).toBe(false);
    expect(isPathInsideRootCaseExact('C:\\Store', 'C:\\Store-other\\a.png', 'win32')).toBe(false);
  });

  it('re-checks reserved names after truncation and leaves 220-char budget with suffix room', () => {
    expect(sanitizeWindowsSegment('LPT1 .txt', 40)).toMatch(/^LPT1-|^x-LPT1/);
    const vault = new NotesVault(`/${'深'.repeat(150)}`);
    const rel = vault.noteRelPath('学科', '课程', '摘要'.repeat(60), 'review', 1, 'win32');
    const abs = path.win32.join(vault.root, rel);
    expect(abs.length).toBeLessThanOrEqual(220);
    // Temp names must still fit under MAX_PATH after the final note name.
    expect(abs.length + 36).toBeLessThanOrEqual(260);
  });

  it('fits asset names as well as temp names', () => {
    const vault = new NotesVault(`/${'深'.repeat(150)}`);
    const rel = vault.assetRelPath('学科', '课程', `${'图'.repeat(120)}.png`, 'win32');
    const abs = path.win32.join(vault.root, rel);
    expect(abs.length).toBeLessThanOrEqual(220);
    expect(abs.length + 36).toBeLessThanOrEqual(260);
  });

  it('rejects over-deep asset directories instead of producing an unusable path', () => {
    const vault = new NotesVault(`/${'a'.repeat(210)}`);
    expect(() => vault.assetRelPath('s', 'c', `${'deep-dir/'.repeat(20)}x.png`, 'win32')).toThrow(
      /路径过长/
    );
  });

  it('accepts only fully qualified drive and UNC Windows paths for Obsidian', () => {
    for (const good of ['C:\\Vault\\note.md', 'D:/学习/note.md', '\\\\server\\share\\note.md']) {
      expect(isFullyQualifiedWindowsPath(good)).toBe(true);
    }
    for (const bad of [
      '\\Vault\\note.md',
      '\\\\?\\C:\\Vault\\note.md',
      '\\\\.\\C:\\Vault\\note.md',
      'C:note.md',
      '\\\\server',
      '//server/share'
    ]) {
      expect(isFullyQualifiedWindowsPath(bad)).toBe(false);
    }
  });
});

describe('EEXIST ownership and path policy', () => {
  it('keeps foreign content when a publish temp name collides (EEXIST)', () => {
    const root = tempDir('sd-win-publish-');
    const drafts = path.join(root, 'drafts');
    const journalDir = path.join(drafts, 'publish-intents');
    fs.mkdirSync(journalDir, { recursive: true });
    const foreignTemp = path.join(journalDir, '.t.json.tmp-4242-deadbeef');
    fs.writeFileSync(foreignTemp, 'foreign-owner');
    const open = fs.openSync;
    let injected = false;
    vi.spyOn(fs, 'openSync').mockImplementation(((
      file: fs.PathLike,
      flags: string,
      mode?: fs.Mode
    ) => {
      if (!injected && path.basename(String(file)).startsWith('.t.json.tmp-')) {
        injected = true;
        throw Object.assign(new Error('exists'), { code: 'EEXIST' });
      }
      return open(file, flags as never, mode);
    }) as typeof fs.openSync);
    writeVaultPublishIntent(drafts, {
      taskId: 't',
      packId: null,
      draftHash: 'a'.repeat(64),
      generationSeq: 1,
      relPath: 'notes/数学/课程/讲次.md'
    });
    expect(fs.readFileSync(foreignTemp, 'utf8')).toBe('foreign-owner');
    expect(fs.existsSync(path.join(journalDir, 't.json'))).toBe(true);
  });

  it('does not delete a foreign file when the temp name is already occupied', () => {
    const root = tempDir('sd-win-temp-');
    const store = new StudyStore(path.join(root, 'store'), { platform: 'win32' });
    store.init();
    try {
      const dir = path.join(store.root, 'audio', '2026-12-24');
      fs.mkdirSync(dir, { recursive: true });
      const foreign = path.join(dir, '.tmp-foreign-sentinel');
      fs.writeFileSync(foreign, 'foreign');
      const open = fs.openSync;
      let injected = false;
      vi.spyOn(fs, 'openSync').mockImplementation(((
        file: fs.PathLike,
        flags: string,
        mode?: fs.Mode
      ) => {
        if (!injected && String(file).includes('.tmp-')) {
          injected = true;
          throw Object.assign(new Error('exists'), { code: 'EEXIST' });
        }
        return open(file, flags as never, mode);
      }) as typeof fs.openSync);
      store.writeAudio('2026-12-24', 'x', Buffer.from('audio'));
      expect(fs.readFileSync(foreign, 'utf8')).toBe('foreign');
      expect(fs.existsSync(path.join(dir, 'x.wav'))).toBe(true);
    } finally {
      store.close();
    }
  });

  it('keeps a foreign staging-name file when NotesVault temp creation hits EEXIST', () => {
    const root = tempDir('sd-win-note-eexist-');
    const vault = new NotesVault(root);
    vault.init();
    fs.mkdirSync(path.join(root, 'notes', '数学', '课程'), { recursive: true });
    const foreign = path.join(root, 'notes', '数学', '课程', '.tmp-foreign-sentinel');
    fs.writeFileSync(foreign, 'foreign');
    const open = fs.openSync;
    let injected = false;
    vi.spyOn(fs, 'openSync').mockImplementation(((
      file: fs.PathLike,
      flags: string,
      mode?: fs.Mode
    ) => {
      if (!injected && path.basename(String(file)).startsWith('.tmp-')) {
        injected = true;
        throw Object.assign(new Error('exists'), { code: 'EEXIST' });
      }
      return open(file, flags as never, mode);
    }) as typeof fs.openSync);
    const result = vault.writeNote({
      subject: '数学',
      course: '课程',
      lesson: '第一讲',
      body: '内容'
    });
    expect(result.ok).toBe(true);
    expect(fs.readFileSync(foreign, 'utf8')).toBe('foreign');
  });

  it('detects a temp-file identity swap made between verification and link', () => {
    const vaultPath = tempDir('sd-win-note-swap-');
    const root = path.join(vaultPath, '加密 Vault');
    const vault = new NotesVault(root);
    vault.init();
    fs.mkdirSync(path.join(root, 'notes', '数学', '课程'), { recursive: true });
    const link = fs.linkSync;
    let swapped = false;
    vi.spyOn(fs, 'linkSync').mockImplementation(((
      existingPath: fs.PathLike,
      newPath: fs.PathLike
    ) => {
      if (!swapped && path.basename(String(existingPath)).startsWith('.studydesk-tmp-')) {
        swapped = true;
        fs.unlinkSync(existingPath);
        fs.writeFileSync(existingPath, 'attacker replacement');
      }
      return link(existingPath, newPath);
    }) as typeof fs.linkSync);
    const result = vault.writeNote({
      subject: '数学',
      course: '课程',
      lesson: '第一讲',
      body: '内容'
    });
    expect(swapped).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/身份/);
  });

  it('fails closed when the StudyStore target directory is swapped before publish', () => {
    const root = tempDir('sd-win-store-swap-');
    const store = new StudyStore(path.join(root, 'store'), { platform: 'darwin' });
    store.init();
    try {
      const audioDir = path.join(store.root, 'audio', '2026-12-24');
      fs.mkdirSync(audioDir, { recursive: true });
      const rename = fs.renameSync;
      let swapped = false;
      vi.spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
        if (!swapped && String(to).endsWith('x.wav')) {
          swapped = true;
          const elsewhere = path.join(root, 'attacker-audio');
          fs.renameSync(audioDir, elsewhere);
          fs.mkdirSync(audioDir);
        }
        return rename(from, to);
      }) as typeof fs.renameSync);
      expect(() => store.writeAudio('2026-12-24', 'x', Buffer.from('audio'))).toThrow();
      expect(swapped).toBe(true);
      expect(fs.existsSync(path.join(audioDir, 'x.wav'))).toBe(false);
    } finally {
      store.close();
    }
  });

  it('rejects a frame file whose opened inode differs from its verified lstat', () => {
    const root = tempDir('sd-win-frame-identity-');
    const imagesDir = path.join(root, 'assets', 'frames');
    fs.mkdirSync(imagesDir, { recursive: true });
    const frame = path.join(imagesDir, 'f1.png');
    fs.writeFileSync(frame, 'original frame bytes');
    const store = {
      root,
      resolveAsset: (rel: string) => path.join(root, rel),
      listAllWithMeta: () => []
    };
    const open = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation(((
      file: fs.PathLike,
      flags: string,
      mode?: fs.Mode
    ) => {
      if (path.basename(String(file)) === 'f1.png') {
        // Replace the file between lstat and open so the opened handle differs.
        fs.rmSync(frame);
        fs.writeFileSync(frame, 'replacement');
      }
      return open(file, flags as never, mode);
    }) as typeof fs.openSync);
    expect(() => computeFrameIdentitiesSync(store, ['assets/frames/f1.png'])).toThrow(
      /画面文件|素材目录/
    );
  });

  it('rejects raw traversal, drive letters and absolute inputs before joining', () => {
    for (const bad of [
      '../secret.md',
      'assets/../../../secret.md',
      'assets\\..\\..\\secret.png',
      'C:\\Store\\assets\\a.png',
      'C:a.png',
      '\\\\server\\share\\a.png',
      '/etc/passwd'
    ]) {
      expect(isSafeStoreRelativePath(bad, 'win32'), bad).toBe(false);
    }
    expect(isSafeStoreRelativePath('assets/2026-12-24/a.png', 'win32')).toBe(true);
    expect(isSafeStoreRelativePath('assets/a..b/a.png', 'win32')).toBe(true);
  });

  it('refuses asset paths equal to the store root and fails closed on EACCES root realpath', () => {
    const root = tempDir('sd-win-store-policy-');
    const store = new StudyStore(path.join(root, 'store'), { platform: 'win32' });
    store.init();
    try {
      expect(() => store.resolveAsset('')).toThrow();
      const realpath = vi.spyOn(fs, 'realpathSync').mockImplementation(() => {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      });
      expect(() => store.resolveAsset('assets/a.png')).toThrow(/unresolvable study store root/);
      realpath.mockRestore();
    } finally {
      store.close();
    }
  });
});

describe('OCR and shortcut/UI closures', () => {
  it('validates Windows external OCR extensions and distinguishes Linux text', () => {
    const root = tempDir('sd-win-ocr-ext-');
    const script = path.join(root, 'ocr.py');
    fs.writeFileSync(script, '');
    expect(
      createLocalOcrProvider({ platform: 'win32', env: { STUDYDESK_OCR_BIN: script } }).status()
        .configured
    ).toBe(false);
    const exe = path.join(root, 'ocr.exe');
    fs.writeFileSync(exe, '');
    expect(
      createLocalOcrProvider({ platform: 'win32', env: { STUDYDESK_OCR_BIN: exe } }).status()
        .configured
    ).toBe(true);
    expect(createLocalOcrProvider({ platform: 'linux', env: {} }).status().reason).toContain(
      'Linux'
    );
  });

  it('has no hardcoded command glyphs in the three module surfaces', () => {
    for (const file of [
      'src/renderer/src/modules/PdfPptModule.tsx',
      'src/renderer/src/modules/VideoCourseModule.tsx',
      'src/renderer/src/modules/vault/VaultEditorPane.tsx'
    ]) {
      const source = fs.readFileSync(file, 'utf8');
      expect(source, file).not.toContain('⌘');
      expect(source).toContain('desktopShortcutLabels');
    }
  });

  it('uses background-color for selects and reserves 30px arrow space', () => {
    const css = fs.readFileSync('src/renderer/src/styles/app.css', 'utf8');
    const block = /\.paper-input,\s*\.paper-select\s*\{[^}]*\}/.exec(css)?.[0] ?? '';
    expect(block).toContain('background-color: var(--input-bg)');
    expect(block).not.toMatch(/(^|\s)background:\s/);
    expect(css).toMatch(/\.paper-select,[\s\S]*?padding-right:\s*30px/);
  });

  it('shows study-day switching and pooled/unpooled guidance in the manual dialog', () => {
    const source = fs.readFileSync('src/renderer/src/modules/DistillQueueModule.tsx', 'utf8');
    expect(source).toContain('学习日：{manualDay}（凌晨 05:00 切日）');
    expect(source).toContain('已入池 {pooledCardCount} 张 · 未入池 {unpooledCardCount} 张');
    expect(source).toContain('manualPooledCards.map');
    expect(source).toContain("allCards.filter((card) => card.track === 'distill')");
    expect(source).toContain('已入池 · {card.course');
  });
});

describe('Windows executable resolution', () => {
  it('prefers real .exe candidates and never forces .cmd/.bat into PATHEXT', () => {
    expect(windowsExecutableCandidates('whisper-cli', '.EXE;.CMD')[0]).toBe('whisper-cli.exe');
    expect(windowsExecutableCandidates('whisper-cli', '.CMD;.BAT')[0]).toBe('whisper-cli.exe');
    expect(windowsExecutableCandidates('whisper-cli', '.CMD;.BAT')).not.toContain(
      'whisper-cli.cmd'
    );
    expect(windowsExecutableCandidates('tool.cmd', '.EXE;.CMD')).toEqual([]);
    expect(windowsExecutableCandidates('tool.bat', '.EXE;.CMD')).toEqual([]);
  });

  it('selects a later-directory .exe without being shadowed by an earlier .cmd', () => {
    const resolved = resolveMediaBinary('whisper-cli', {
      platform: 'win32',
      env: { PATH: 'C:\\bins;D:\\tools', PATHEXT: '.EXE' },
      homeDir: 'C:\\Users\\test',
      appDataDir: 'C:\\Users\\test\\AppData\\Local',
      resourcesDir: 'C:\\app\\resources',
      exists: (candidate) =>
        candidate === 'C:\\bins\\whisper-cli.cmd' || candidate === 'D:\\tools\\whisper-cli.exe'
    });
    expect(resolved).toBe('D:\\tools\\whisper-cli.exe');
  });
});
