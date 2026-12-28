import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildIcoBuffer, readPngDimensions } from '../../scripts/build-win-icon.mjs';
import {
  buildUninstallManifest,
  collectStagingFilePaths,
  readProductVersion,
  renderPortableZipScript,
  renderUninstallSection,
  validatePortableStaging,
  validatePortableArchiveEntries,
  validateUninstallManifestPath,
  windowsArtifactNames
} from '../../scripts/package-win.mjs';
import { isPackagedAppRoot } from '../../scripts/mcp.mjs';
import { NotesVault } from '../../src/entities/notes/notesVault';
import {
  isPathInsideRoot,
  sanitizeWindowsSegment,
  withWindowsRetrySync
} from '../../src/shared/winPathCompat';

const MINIMAL_X64_PE = Buffer.alloc(128);
MINIMAL_X64_PE.write('MZ', 0, 'ascii');
MINIMAL_X64_PE.writeUInt32LE(64, 60);
MINIMAL_X64_PE.write('PE\0\0', 64, 'binary');
MINIMAL_X64_PE.writeUInt16LE(0x8664, 68);

function writeFile(filePath: string, content = 'x'): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

/** Electron-like portable staging: runtime libraries, locales, dot dirs, payload. */
function makeElectronStaging(prefix: string): string {
  const staging = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  for (const rel of [
    'StudyDesk.exe',
    'LICENSE',
    'LICENSES.chromium.html',
    'THIRD_PARTY_NOTICES.md',
    'LICENSE.StudyDesk',
    'ffmpeg.dll',
    'locales/en-US.pak',
    'resources/default_app.asar',
    'resources/app/package.json',
    'resources/app/dist/main/main.js',
    'resources/app/dist/preload/app.js',
    'resources/app/dist/renderer/index.html',
    'resources/app/dist/renderer/.vite/license.md',
    'resources/app/node_modules/jpeg-js/package.json',
    'resources/app/node_modules/jpeg-js/.github/workflows/ci.yml',
    'resources/app/node_modules/pngjs/package.json',
    'resources/app/node_modules/ws/package.json'
  ]) {
    writeFile(path.join(staging, rel));
  }
  fs.writeFileSync(path.join(staging, 'StudyDesk.exe'), MINIMAL_X64_PE);
  return staging;
}

function expectedEntries(staging: string, withDirectories = false): string[] {
  const files = collectStagingFilePaths(staging);
  if (!withDirectories) return files;
  const dirs = new Set<string>();
  for (const rel of files) {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i += 1) dirs.add(`${parts.slice(0, i).join('/')}/`);
  }
  return [...files, ...dirs];
}

describe('Windows packaging plan and ICO', () => {
  it('writes complete ICO directory entries and preserves each PNG byte', () => {
    const pngs = [16, 32, 48, 128].map((size) =>
      fs.readFileSync(`extension/icons/icon${size}.png`)
    );
    const ico = buildIcoBuffer(pngs);
    const signature = Buffer.from('89504e470d0a1a0a', 'hex');
    expect(ico.readUInt16LE(0)).toBe(0);
    expect(ico.readUInt16LE(2)).toBe(1);
    expect(ico.readUInt16LE(4)).toBe(pngs.length);
    let offset = 6 + 16 * pngs.length;
    pngs.forEach((png, index) => {
      const entry = 6 + 16 * index;
      expect(ico[entry]).toBe(png.readUInt32BE(16));
      expect(ico[entry + 1]).toBe(png.readUInt32BE(20));
      expect(ico[entry + 2]).toBe(0);
      expect(ico[entry + 3]).toBe(0);
      expect(ico.readUInt16LE(entry + 4)).toBe(1);
      expect(ico.readUInt16LE(entry + 6)).toBe(32);
      expect(ico.readUInt32LE(entry + 8)).toBe(png.length);
      expect(ico.readUInt32LE(entry + 12)).toBe(offset);
      expect(ico.subarray(offset, offset + 8)).toEqual(signature);
      expect(ico.subarray(offset, offset + png.length)).toEqual(png);
      offset += png.length;
    });
    expect(ico.length).toBe(offset);
  });

  it('prints the offline packaging plan without requiring built artifacts', () => {
    const output = execFileSync(
      process.execPath,
      ['scripts/package-win.mjs', '--dry-run', '--skip-build'],
      {
        encoding: 'utf8',
        timeout: 10000
      }
    );
    for (const name of ['LICENSE', 'LICENSES.chromium.html', 'THIRD_PARTY_NOTICES.md']) {
      expect(output).toContain(name);
    }
    expect(output).toMatch(/exclude[^\n]*\.swift/i);
    expect(output).toMatch(/exclude[^\n]*GPLv3 FFmpeg/i);
    expect(output).toContain('$LOCALAPPDATA\\Programs\\StudyDesk');
    expect(output).toMatch(/per-user/i);
    const version = readProductVersion();
    const names = windowsArtifactNames(version);
    expect(output).toContain(names.portableZip);
    expect(output).toContain(names.installer);
    expect(output).toContain(names.sums);
    expect(output).toMatch(/portable/i);
    expect(output).toMatch(/creates.*resources\/app|contains StudyDesk\.exe and resources\/app/i);
  });

  it('names versioned portable ZIP, NSIS installer and checksum file consistently', () => {
    expect(windowsArtifactNames('0.7.8')).toEqual({
      portableDirName: 'StudyDesk-0.7.8-win-x64-portable',
      portableZip: 'StudyDesk-0.7.8-win-x64-portable.zip',
      installer: 'StudyDesk-Setup-0.7.8-x64.exe',
      sums: 'SHA256SUMS-win.txt'
    });
  });

  it('accepts the exact verified Electron staging manifest, including runtime libraries', () => {
    const staging = makeElectronStaging('sd-portable-exact-');
    try {
      expect(() => validatePortableStaging(staging)).not.toThrow();
      const files = expectedEntries(staging);
      for (const required of [
        'LICENSE.StudyDesk',
        'ffmpeg.dll',
        'locales/en-US.pak',
        'resources/default_app.asar',
        'resources/app/package.json',
        'resources/app/dist/renderer/.vite/license.md',
        'resources/app/node_modules/jpeg-js/.github/workflows/ci.yml'
      ]) {
        expect(files, required).toContain(required);
      }
      expect(validatePortableArchiveEntries(files, staging)).toMatchObject({
        ok: true,
        fileCount: files.length
      });
      // Directory entries are optional and may only describe real staging dirs.
      expect(validatePortableArchiveEntries(expectedEntries(staging, true), staging)).toMatchObject(
        {
          ok: true
        }
      );
      // ZIP tools may emit backslashes; they normalize to the same manifest.
      expect(
        validatePortableArchiveEntries(
          files.map((rel) => rel.replace(/\//g, '\\')),
          staging
        )
      ).toMatchObject({ ok: true });
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  });

  it('rejects missing, extra, duplicate, traversal, absolute and symlink archive entries', () => {
    const staging = makeElectronStaging('sd-portable-reject-');
    try {
      const files = expectedEntries(staging);
      const valid = () => files.slice();
      for (const bad of [
        '../secret.exe',
        '/absolute/StudyDesk.exe',
        ['C:', 'Users', 'evil', 'StudyDesk.exe'].join('/'),
        'extra-installer.exe',
        'resources/app/../../escape.txt'
      ]) {
        expect(() => validatePortableArchiveEntries([...valid(), bad], staging), bad).toThrow(
          /Invalid portable archive|Traversal|Absolute/
        );
      }
      expect(() =>
        validatePortableArchiveEntries(
          valid().filter((entry) => entry !== 'ffmpeg.dll'),
          staging
        )
      ).toThrow(/missing portable archive file: ffmpeg\.dll/);
      expect(() =>
        validatePortableArchiveEntries(
          valid().filter((entry) => entry !== 'StudyDesk.exe'),
          staging
        )
      ).toThrow(/missing portable archive file: StudyDesk\.exe/);
      expect(() => validatePortableArchiveEntries([...valid(), valid()[0]!], staging)).toThrow(
        /duplicate portable archive entry/
      );
      expect(() =>
        validatePortableArchiveEntries([...valid(), 'resources/not-staged.dll'], staging)
      ).toThrow(/unexpected portable archive file/);
      expect(() =>
        validatePortableArchiveEntries([...valid(), 'ghost-directory/'], staging)
      ).toThrow(/unexpected portable archive directory/);
      fs.symlinkSync(
        path.join(staging, 'LICENSE'),
        path.join(staging, 'resources/app/linked-license')
      );
      expect(() => collectStagingFilePaths(staging)).toThrow(/symbolic link/);
      expect(() => validatePortableArchiveEntries(valid(), staging)).toThrow(/symbolic link/);
      expect(() => validatePortableArchiveEntries(valid())).toThrow(/requires a verified staging/);
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  });

  it('renders a deterministic PowerShell ZIP script with escaped paths and fails closed on quotes', () => {
    const script = renderPortableZipScript({
      stagingDir: `C:\\Users\\demo\\it's portable`,
      archivePath: 'C:\\out\\StudyDesk-0.7.8-win-x64-portable.zip'
    });
    expect(script).toContain('$ErrorActionPreference = "Stop"');
    expect(script).toContain('[System.IO.Compression.ZipFile]::CreateFromDirectory');
    expect(script).toContain("$source = 'C:\\Users\\demo\\it''s portable'");
    expect(script).toContain("$archive = 'C:\\out\\StudyDesk-0.7.8-win-x64-portable.zip'");
    expect(() =>
      renderPortableZipScript({ stagingDir: 'C:\\bad"dir', archivePath: 'C:\\out.zip' })
    ).toThrow(/double quotes/);
  });

  it('generates a manifest-based uninstaller that never recursively deletes the install root', () => {
    const source = fs.readFileSync('scripts/package-win.mjs', 'utf8');
    expect(source).not.toMatch(/RMDir\s+\/r\s+"\$INSTDIR"/i);
    expect(source).toContain('Delete /REBOOTOK');
    expect(source).toContain('RMDir "$INSTDIR"');
    expect(source).toContain('installation marker is missing');
    expect(source).toContain('renderUninstallSection');
    expect(source).toContain("includes('IfFileExists");
    const section = renderUninstallSection(['StudyDesk.exe', 'resources\\app\\dist\\main.js']);
    expect(section).toContain('IfFileExists "$INSTDIR\\StudyDesk.installation" marker_found');
    expect(section).toContain('Delete /REBOOTOK "$INSTDIR\\StudyDesk.exe"');
    expect(section).toContain('Delete /REBOOTOK "$INSTDIR\\resources\\app\\dist\\main.js"');
    expect(section).toContain('RMDir "$INSTDIR\\resources\\app\\dist"');
    // Only non-recursive RMDir may appear, and only for manifest directories.
    expect(section.match(/RMDir\b/g)?.length).toBeGreaterThan(0);
    expect(section).not.toMatch(/RMDir\s+\/r/i);
  });

  it('keeps dot-prefixed directories in the uninstall manifest and removes them non-recursively', () => {
    const installed = [
      'StudyDesk.exe',
      'dist/renderer/.vite/license.md',
      'node_modules/jpeg-js/.github/workflows/ci.yml',
      'node_modules/.bin/helper.cmd',
      '.hidden-root-file'
    ];
    const manifest = buildUninstallManifest(installed);
    expect(manifest.files).toEqual([...installed].sort((a, b) => a.localeCompare(b)));
    for (const rel of installed) {
      expect(() => validateUninstallManifestPath(rel), rel).not.toThrow();
      expect(manifest.fileLines).toContain(
        `Delete /REBOOTOK "$INSTDIR\\${rel.replace(/\//g, '\\')}"`
      );
    }
    expect(manifest.directories).toEqual(
      expect.arrayContaining([
        'dist',
        'dist\\renderer',
        'dist\\renderer\\.vite',
        'node_modules',
        'node_modules\\jpeg-js',
        'node_modules\\jpeg-js\\.github',
        'node_modules\\jpeg-js\\.github\\workflows',
        'node_modules\\.bin'
      ])
    );
    const section = renderUninstallSection(installed);
    expect(section).toContain('IfFileExists "$INSTDIR\\StudyDesk.installation" marker_found');
    expect(section).toContain('RMDir "$INSTDIR\\dist\\renderer\\.vite"');
    expect(section).toContain('RMDir "$INSTDIR\\node_modules\\jpeg-js\\.github\\workflows"');
    expect(section).not.toMatch(/RMDir\s+\/r/i);

    for (const bad of [
      'dist/renderer/.',
      'dist/renderer/..',
      '.',
      '..',
      './dist/file.js',
      'dist/file.js.',
      'dist/trailing ',
      'dist/file<name>.js',
      'CON',
      'dist/NUL.txt',
      ['C:', 'Users', 'demo', 'file.js'].join('/'),
      '/absolute/file.js',
      '\\\\server\\share\\file.js',
      'dist\\file.js\\',
      'dist//file.js',
      'dist/\u0007file.js'
    ]) {
      expect(() => validateUninstallManifestPath(bad), JSON.stringify(bad)).toThrow(
        /Invalid uninstall manifest path/
      );
    }
  });

  it('rejects truncated or structurally invalid PNGs instead of trusting header length', () => {
    const png = fs.readFileSync('extension/icons/icon16.png');
    const truncatedHeader = Buffer.concat([png.subarray(0, 24), Buffer.alloc(0)]);
    expect(() => readPngDimensions(truncatedHeader, { strict: true })).toThrow(
      /Truncated|Incomplete/
    );
    const noIend = png.subarray(0, png.length - 12);
    expect(() => readPngDimensions(noIend, { strict: true })).toThrow(/Truncated|Incomplete/);
    const corruptIdat = Buffer.from(png);
    corruptIdat[45] ^= 0xff;
    expect(() => readPngDimensions(corruptIdat, { strict: true })).toThrow(/inflate|truncated/i);
    expect(readPngDimensions(png, { strict: true })).toMatchObject({ width: 16, height: 16 });
  });
});

describe('Windows path and lock fault boundaries', () => {
  it.each(['CON', 'prn', 'Aux.md', 'NUL.txt', 'COM1', 'com9.md', 'LPT1', 'lpt9.png'])(
    'protects the reserved device name %s',
    (name) => {
      const sanitized = sanitizeWindowsSegment(name);
      expect(sanitized).not.toBe(name);
      expect(sanitized).not.toMatch(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i);
    }
  );

  it('fits a deep Chinese note path with stable distinct hashes', () => {
    const vault = new NotesVault(`/${'深'.repeat(170)}`);
    const lesson = '深入学习'.repeat(40);
    expect(
      path.win32.join(vault.root, 'notes', '学科', '课程', `${lesson}.md`).length
    ).toBeGreaterThan(260);
    const note = (value: string) => vault.noteRelPath('学科', '课程', value, 'review', 1, 'win32');
    const first = note(lesson);
    expect(path.win32.join(vault.root, first).length).toBeLessThanOrEqual(220);
    expect(first).toMatch(/-[0-9a-f]{8}\.md$/);
    expect(note(lesson)).toBe(first);
    expect(note(`${lesson}不同`)).not.toBe(first);
  });

  it('retries EBUSY twice and returns the third result', () => {
    let attempts = 0;
    const result = withWindowsRetrySync(
      () => {
        if (++attempts < 3) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
        return 'success';
      },
      { platform: 'win32', delayMs: 0 }
    );
    expect(result).toBe('success');
    expect(attempts).toBe(3);
  });

  it.each(['ENOENT', 'EEXIST'])('does not retry %s', (code) => {
    let attempts = 0;
    const error = Object.assign(new Error(code), { code });
    expect(() =>
      withWindowsRetrySync(
        () => {
          attempts++;
          throw error;
        },
        { platform: 'win32', delayMs: 0 }
      )
    ).toThrow(error);
    expect(attempts).toBe(1);
  });

  it('throws the original error after four EBUSY attempts', () => {
    let attempts = 0;
    const error = Object.assign(new Error('locked'), { code: 'EBUSY' });
    try {
      withWindowsRetrySync(
        () => {
          attempts++;
          throw error;
        },
        { platform: 'win32', delayMs: 0 }
      );
      throw new Error('expected retry exhaustion');
    } catch (caught) {
      expect(caught).toBe(error);
    }
    expect(attempts).toBe(4);
  });
});

describe('packaged roots and path containment', () => {
  it.each([
    ['C:\\Users\\demo\\AppData\\Local\\Programs\\StudyDesk\\resources\\app', true],
    ['D:\\Apps\\StudyDesk\\resources\\app.asar.unpacked', true],
    ['/Applications/StudyDesk.app/Contents/Resources/app', true],
    ['/workspace/studydesk', false]
  ])('classifies %s', (root, expected) => {
    expect(isPackagedAppRoot(root)).toBe(expected);
  });

  it.each([
    ['C:\\Vault', 'c:\\vault\\notes\\a.md', true],
    ['C:\\Vault', '\\\\?\\C:\\Vault\\notes\\a.md', true],
    ['\\\\server\\share\\vault', '\\\\server\\share\\vault\\notes\\a.md', true],
    ['\\\\server\\share\\vault', '\\\\server\\share\\other', false],
    ['\\\\server\\share\\vault', '\\\\server\\share\\vault\\..\\other', false]
  ])('checks containment of %s and %s', (root, candidate, expected) => {
    expect(isPathInsideRoot(root, candidate, 'win32')).toBe(expected);
  });
});
