import { execFileSync } from 'node:child_process';
import * as PE from 'pe-library';
import * as ResEdit from 'resedit';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildIcoBuffer, readPngDimensions } from '../../scripts/build-win-icon.mjs';
import {
  embedWindowsExecutableResources,
  renderWindowsPackagingPlan,
  buildUninstallManifest,
  collectStagingFilePaths,
  PAYLOAD_ENTRIES,
  readProductVersion,
  readPortableArchiveEntryNames,
  renderPortableZipScript,
  renderUninstallSection,
  validatePortableStaging,
  validatePortableArchiveEntries,
  validateUninstallManifestPath,
  verifyPortableReleaseArtifacts,
  writePortableArchiveNode,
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
    'resources/app/dist/build-info.json',
    'resources/app/dist/main/bgRecorder/host.js',
    'resources/app/dist/main/bgRecorder/electronAdapter.js',
    'resources/app/dist/preload/app.js',
    'resources/app/dist/preload/bgRecorder.js',
    'resources/app/resources/bg-recorder/recorder.html',
    'resources/app/dist/renderer/index.html',
    'resources/app/dist/renderer/.vite/license.md',
    'resources/app/node_modules/jpeg-js/package.json',
    'resources/app/node_modules/jpeg-js/.github/workflows/ci.yml',
    'resources/app/node_modules/pngjs/package.json',
    'resources/app/node_modules/ws/package.json',
    'resources/app/scripts/mcp.mjs',
    'resources/app/scripts/mcp-guide.mjs',
    'resources/app/scripts/mcp-transport-error.mjs',
    'resources/app/scripts/notes-mcp-server.mjs',
    'resources/app/scripts/video-mcp-tools.mjs',
    'resources/app/scripts/practice-mcp-tools.mjs',
    'resources/app/scripts/desk-mcp-tools.mjs',
    'resources/app/scripts/vpm-pack-tools.mjs',
    'resources/app/scripts/demo-pack.mjs',
    'resources/app/docs/连接Agent.md',
    'resources/app/docs/笔记写回约定.md',
    'resources/app/docs/Chrome扩展使用指南.md'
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
    const output = renderWindowsPackagingPlan(readProductVersion());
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

  it('keeps UTF-8 Chinese runtime paths in the Windows payload and archive contract', () => {
    const docs = ['docs/连接Agent.md', 'docs/笔记写回约定.md', 'docs/Chrome扩展使用指南.md'];
    for (const rel of [
      ...docs,
      'scripts/practice-mcp-tools.mjs',
      'scripts/mcp.mjs',
      'scripts/mcp-guide.mjs',
      'scripts/mcp-transport-error.mjs',
      'scripts/notes-mcp-server.mjs',
      'scripts/video-mcp-tools.mjs',
      'scripts/vpm-pack-tools.mjs',
      'scripts/demo-pack.mjs'
    ]) {
      expect(PAYLOAD_ENTRIES, rel).toContain(rel);
    }
    const staging = makeElectronStaging('sd-portable-utf8-');
    try {
      expect(() => validatePortableStaging(staging)).not.toThrow();
      const entries = expectedEntries(staging);
      for (const doc of docs) {
        expect(entries, doc).toContain(`resources/app/${doc}`);
      }
      expect(
        validatePortableArchiveEntries(entries, staging),
        'Chinese payload paths must match the same UTF-8 names'
      ).toMatchObject({ ok: true, fileCount: entries.length });
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  });

  it('writes a readable portable ZIP with UTF-8 names using the Node writer', () => {
    const staging = makeElectronStaging('sd-portable-node-zip-');
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-portable-node-zip-out-'));
    const archive = path.join(tempRoot, 'portable.zip');
    try {
      const result = writePortableArchiveNode({ stagingDir: staging, archivePath: archive });
      expect(result.entries).toEqual(expectedEntries(staging));
      expect(readPortableArchiveEntryNames(archive)).toEqual(expectedEntries(staging));
      expect(readPortableArchiveEntryNames(archive)).toContain('resources/app/docs/连接Agent.md');
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('renders a deterministic PowerShell ZIP script with escaped paths and fails closed on quotes', () => {
    const script = renderPortableZipScript({
      stagingDir: `C:\\Users\\demo\\it's portable`,
      archivePath: 'C:\\out\\StudyDesk-0.7.8-win-x64-portable.zip'
    });
    expect(script).toContain('$ErrorActionPreference = "Stop"');
    expect(script).toContain('[System.IO.Compression.ZipArchive]::new');
    expect(script).toContain('Get-ChildItem -LiteralPath $rootPath -Recurse -File');
    expect(script).toContain('[System.Text.UTF8Encoding]::new($false)');
    expect(script).toContain('$zip.CreateEntry($relative');
    expect(script).toContain("$source = 'C:\\Users\\demo\\it''s portable'");
    expect(script).toContain("$archive = 'C:\\out\\StudyDesk-0.7.8-win-x64-portable.zip'");
    expect(() =>
      renderPortableZipScript({ stagingDir: 'C:\\bad"dir', archivePath: 'C:\\out.zip' })
    ).toThrow(/double quotes/);
  });

  it('reads robust non-ASCII UTF-8 ZIP central-directory names without a console code page', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-zip-entries-'));
    const archive = path.join(root, 'portable.zip');
    const names = [
      'StudyDesk.exe',
      'resources/app/docs/连接Agent.md',
      'resources/app/docs/笔记写回约定.md',
      'resources/app/docs/Chrome扩展使用指南.md',
      'resources/app/scripts/practice-mcp-tools.mjs'
    ];
    try {
      const create = execFileSync(
        'python3',
        [
          '-c',
          [
            'import sys, zipfile',
            'path = sys.argv[1]',
            'names = sys.argv[2:]',
            'with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:',
            '    for name in names:',
            '        archive.write("resources/icons/StudyDesk.ico", name) if name.endswith("StudyDesk.ico") else archive.writestr(name, "payload")'
          ].join('\n'),
          archive,
          ...names
        ],
        { encoding: 'utf8', timeout: 10_000 }
      );
      expect(create).toBe('');
      expect(readPortableArchiveEntryNames(archive)).toEqual(names);
      const raw = fs.readFileSync(archive);
      const marker = Buffer.from('resources/app/docs/连接Agent.md', 'utf8');
      let eocdOffset = raw.length - 22;
      while (eocdOffset >= 0 && raw.readUInt32LE(eocdOffset) !== 0x06054b50) eocdOffset -= 1;
      expect(eocdOffset).toBeGreaterThan(0);
      const centralOffset = raw.readUInt32LE(eocdOffset + 16);
      const nameOffset = raw.indexOf(marker, centralOffset);
      expect(nameOffset).toBeGreaterThan(0);
      const entryOffset = nameOffset - 46;
      expect(raw.readUInt32LE(entryOffset)).toBe(0x02014b50);
      expect(raw.readUInt16LE(entryOffset + 8) & 0x0800).toBe(0x0800);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('verifies portable ZIP, NSIS installer and checksums in pure Node', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-release-artifacts-'));
    const names = windowsArtifactNames(readProductVersion());
    const portable = path.join(root, names.portableZip);
    const installer = path.join(root, names.installer);
    const sums = path.join(root, names.sums);
    const entries = [
      'StudyDesk.exe',
      'LICENSE',
      'LICENSES.chromium.html',
      'THIRD_PARTY_NOTICES.md',
      'resources/app/package.json',
      'resources/app/resources/icons/StudyDesk.ico',
      'resources/app/dist/main/main.js',
      'resources/app/dist/build-info.json',
      'resources/app/dist/main/bgRecorder/host.js',
      'resources/app/dist/main/bgRecorder/electronAdapter.js',
      'resources/app/dist/preload/app.js',
      'resources/app/dist/preload/bgRecorder.js',
      'resources/app/resources/bg-recorder/recorder.html',
      'resources/app/dist/renderer/index.html',
      'resources/app/scripts/mcp-transport-error.mjs',
      'resources/app/scripts/practice-mcp-tools.mjs',
      'resources/app/scripts/video-mcp-tools.mjs',
      'resources/app/scripts/desk-mcp-tools.mjs',
      'resources/app/docs/连接Agent.md',
      'resources/app/docs/笔记写回约定.md',
      'resources/app/docs/Chrome扩展使用指南.md'
    ];
    try {
      execFileSync(
        'python3',
        [
          '-c',
          [
            'import sys, zipfile',
            'with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED) as archive:',
            '    for name in sys.argv[2:]:',
            '        archive.write("resources/icons/StudyDesk.ico", name) if name.endswith("StudyDesk.ico") else archive.writestr(name, "payload")'
          ].join('\n'),
          portable,
          ...entries
        ],
        { timeout: 10_000 }
      );
      fs.writeFileSync(installer, Buffer.concat([Buffer.from('MZ'), Buffer.alloc(126)]));
      const digest = (file: string): string =>
        crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      fs.writeFileSync(
        sums,
        `${digest(portable)}  ${names.portableZip}\n${digest(installer)}  ${names.installer}\n`
      );
      expect(verifyPortableReleaseArtifacts(root)).toEqual({
        ok: true,
        version: readProductVersion(),
        entryCount: entries.length
      });
      fs.writeFileSync(
        sums,
        fs.readFileSync(sums, 'utf8').replace(digest(portable), '0'.repeat(64))
      );
      expect(() => verifyPortableReleaseArtifacts(root)).toThrow(/does not match the ZIP/);
      execFileSync(
        'python3',
        [
          '-c',
          [
            'import sys, zipfile',
            'path = sys.argv[1]',
            'with zipfile.ZipFile(path) as z: entries = [(i.filename, z.read(i)) for i in z.infolist()]',
            'with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:',
            '    for name, data in entries: z.writestr(name, b"bad icon" if name.endswith("StudyDesk.ico") else data)'
          ].join('\n'),
          portable
        ],
        { timeout: 10000 }
      );
      fs.writeFileSync(
        sums,
        `${digest(portable)}  ${names.portableZip}\n${digest(installer)}  ${names.installer}\n`
      );
      expect(() => verifyPortableReleaseArtifacts(root)).toThrow(/ICO/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('embeds the seven branded icons and version metadata in a PE', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-pe-resource-'));
    try {
      const exePath = path.join(dir, 'StudyDesk.exe');
      fs.writeFileSync(exePath, Buffer.from(PE.NtExecutable.createEmpty(false, false).generate()));
      embedWindowsExecutableResources(exePath, 'resources/icons/StudyDesk.ico', '1.2.3');
      const resources = PE.NtExecutableResource.from(
        PE.NtExecutable.from(fs.readFileSync(exePath))
      );
      const groups = ResEdit.Resource.IconGroupEntry.fromEntries(resources.entries);
      expect(groups).toHaveLength(1);
      expect(groups[0].icons).toHaveLength(7);
      const info = ResEdit.Resource.VersionInfo.fromEntries(resources.entries)[0];
      expect(info.getStringValues({ lang: 1033, codepage: 1200 })).toMatchObject({
        ProductName: 'StudyDesk',
        FileDescription: 'StudyDesk',
        FileVersion: '1.2.3',
        ProductVersion: '1.2.3'
      });
      expect(fs.readFileSync('scripts/package-win.mjs', 'utf8')).toMatch(
        /renameSync[\s\S]*embedWindowsExecutableResources/
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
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
