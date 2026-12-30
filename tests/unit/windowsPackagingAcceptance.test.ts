import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertElectronDistribution,
  simulateManifestUninstall,
  validateIcons,
  validatePayloadLicensePreflight,
  validateWindowsPackageAcceptance
} from '../../scripts/package-win.mjs';

const tempRoots: string[] = [];

function fixtureRoot(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sd-win-acceptance-')));
  tempRoots.push(dir);
  for (const rel of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'package.json']) {
    fs.writeFileSync(path.join(dir, rel), 'x');
  }
  for (const dirRel of ['dist/main', 'dist/renderer', 'dist/preload', 'resources', 'scripts']) {
    fs.mkdirSync(path.join(dir, dirRel), { recursive: true });
  }
  for (const rel of ['dist/main/main.js', 'dist/renderer/index.html', 'dist/preload/app.js']) {
    fs.writeFileSync(path.join(dir, rel), 'x');
  }
  fs.writeFileSync(path.join(dir, 'resources/start.html'), 'x');
  const electron = path.join(dir, 'node_modules/electron');
  fs.mkdirSync(path.join(electron, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(electron, 'LICENSE'), 'license');
  fs.writeFileSync(path.join(electron, 'dist/LICENSES.chromium.html'), 'chromium');
  for (const dep of ['jpeg-js', 'pngjs', 'ws']) {
    fs.mkdirSync(path.join(dir, 'node_modules', dep), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', dep, 'LICENSE'), 'license');
  }
  for (const size of [16, 32, 48, 128]) {
    fs.mkdirSync(path.join(dir, 'extension/icons'), { recursive: true });
    fs.copyFileSync(
      path.resolve(`extension/icons/icon${size}.png`),
      path.join(dir, `extension/icons/icon${size}.png`)
    );
  }
  fs.mkdirSync(path.join(dir, 'resources/icons'), { recursive: true });
  for (const name of ['StudyDesk.ico', 'StudyDesk-256.png']) {
    fs.copyFileSync(path.resolve('resources/icons', name), path.join(dir, 'resources/icons', name));
  }
  return dir;
}

afterEach(() => {
  while (tempRoots.length) {
    const dir = tempRoots.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Windows package acceptance preflight', () => {
  it('accepts a clean fixture without requiring built Electron binaries off Windows', () => {
    const root = fixtureRoot();
    expect(() => validateWindowsPackageAcceptance(root)).not.toThrow();
    expect(() => assertElectronDistribution(false, root)).not.toThrow();
  });

  it('rejects unexpected symlinks inside the payload inventory', () => {
    const root = fixtureRoot();
    fs.mkdirSync(path.join(root, 'resources', 'nested'));
    const target = path.join(root, 'resources', 'nested', 'real.txt');
    fs.writeFileSync(target, 'real');
    fs.symlinkSync(target, path.join(root, 'resources', 'nested', 'link.txt'));
    expect(() => validatePayloadLicensePreflight(root)).toThrow(/symbolic link/i);
  });

  it('rejects renamed/versioned FFmpeg binaries and mixed-case Swift sources', () => {
    const root = fixtureRoot();
    fs.writeFileSync(path.join(root, 'resources', 'FFmpeg-v7-x64.exe'), 'binary');
    expect(() => validatePayloadLicensePreflight(root)).toThrow(/FFmpeg-derived binary/);
    fs.rmSync(path.join(root, 'resources', 'FFmpeg-v7-x64.exe'));
    fs.writeFileSync(path.join(root, 'resources', 'helper.Swift'), 'source');
    expect(() => validatePayloadLicensePreflight(root)).not.toThrow();
    fs.writeFileSync(path.join(root, 'resources', 'ffprobe_7.dll'), 'binary');
    expect(() => validatePayloadLicensePreflight(root)).toThrow(/FFmpeg-derived binary/);
  });

  it('allows Electron ffmpeg.dll only by its exact name', () => {
    const root = fixtureRoot();
    fs.mkdirSync(path.join(root, 'extension'), { recursive: true });
    fs.writeFileSync(path.join(root, 'extension/ffmpeg.dll'), 'dll');
    expect(() => validatePayloadLicensePreflight(root)).not.toThrow();
    fs.writeFileSync(path.join(root, 'extension/ffmpeg-copy.dll'), 'dll');
    expect(() => validatePayloadLicensePreflight(root)).toThrow(/FFmpeg-derived binary/);
  });

  it('requires a license for each explicitly bundled dependency', () => {
    const root = fixtureRoot();
    fs.rmSync(path.join(root, 'node_modules', 'pngjs', 'LICENSE'));
    expect(() => validatePayloadLicensePreflight(root)).toThrow(/Missing license.*pngjs/);
  });

  it('accepts the new Windows MCP and workflow sources in the packaging inventory', () => {
    const root = fixtureRoot();
    fs.writeFileSync(path.join(root, 'scripts/practice-mcp-tools.mjs'), 'export const x = 1;');
    fs.writeFileSync(path.join(root, 'scripts/video-mcp-tools.mjs'), 'export const x = 1;');
    fs.mkdirSync(path.join(root, '.github/workflows'), { recursive: true });
    fs.writeFileSync(path.join(root, '.github/workflows/build-windows.yml'), 'name: build');
    expect(() => validateWindowsPackageAcceptance(root)).not.toThrow();
  });

  it('rejects a bare PE stub that claims to be Windows x64 but is truncated', () => {
    const root = fixtureRoot();
    fs.mkdirSync(path.join(root, 'node_modules/electron/dist'), { recursive: true });
    const executable = path.join(root, 'node_modules/electron/dist/electron.exe');
    const buffer = Buffer.alloc(128);
    buffer.write('MZ', 0, 'ascii');
    buffer.writeUInt32LE(64, 60);
    buffer.write('PE\0\0', 64, 'binary');
    buffer.writeUInt16LE(0x8664, 68);
    fs.writeFileSync(executable, buffer);
    expect(() => assertElectronDistribution(false, root)).not.toThrow();
    fs.writeFileSync(executable, buffer.subarray(0, 69));
    expect(() => assertElectronDistribution(false, root)).toThrow(/Windows x64/);
  });

  it('ships every standard Windows icon size and exports both assets', () => {
    const ico = fs.readFileSync(path.resolve('resources/icons/StudyDesk.ico'));
    expect(ico.readUInt16LE(4)).toBe(7);
    expect(Array.from({ length: 7 }, (_, i) => ico[6 + i * 16] || 256)).toEqual([
      16, 24, 32, 48, 64, 128, 256
    ]);
    const whitelist = fs.readFileSync(path.resolve('scripts/export-public-source.mjs'), 'utf8');
    expect(whitelist).toContain('resources/icons/StudyDesk.ico');
    expect(whitelist).toContain('resources/icons/StudyDesk-256.png');
  });

  it('rejects missing or invalid branded ICO assets', () => {
    const root = fixtureRoot();
    fs.writeFileSync(path.join(root, 'resources/icons/StudyDesk.ico'), Buffer.alloc(8));
    expect(() => validateIcons(root)).toThrow(/ICO/);
  });

  it('rejects truncated PNG icons before packaging', () => {
    const root = fixtureRoot();
    fs.writeFileSync(path.join(root, 'extension/icons/icon16.png'), Buffer.alloc(24));
    expect(() => validateIcons(root)).toThrow(/PNG|Truncated|Incomplete/);
  });

  it('uninstall keeps pre-existing, post-install and nested Vault files in a custom install dir', () => {
    const installRoot = path.join(fixtureRoot(), 'Custom Install Location');
    fs.mkdirSync(installRoot, { recursive: true });
    fs.writeFileSync(path.join(installRoot, 'StudyDesk.installation'), 'marker');
    const manifest = [
      'StudyDesk.exe',
      'resources/app/package.json',
      'resources/app/dist/main/main.js'
    ];
    for (const rel of manifest) {
      fs.mkdirSync(path.dirname(path.join(installRoot, rel)), { recursive: true });
      fs.writeFileSync(path.join(installRoot, rel), 'installed');
    }
    fs.writeFileSync(path.join(installRoot, 'Uninstall.exe'), 'uninstaller');
    const preExisting = path.join(installRoot, 'resources', 'app', 'user-pre.txt');
    const postInstall = path.join(installRoot, 'notes-added-later.txt');
    const nestedVault = path.join(installRoot, 'Vault', 'notes', 'math', 'a.md');
    fs.writeFileSync(preExisting, 'keep-pre');
    fs.writeFileSync(postInstall, 'keep-later');
    fs.mkdirSync(path.dirname(nestedVault), { recursive: true });
    fs.writeFileSync(nestedVault, 'keep-vault');

    const result = simulateManifestUninstall(installRoot, manifest);
    expect(result.ok).toBe(true);
    expect(fs.existsSync(path.join(installRoot, 'StudyDesk.exe'))).toBe(false);
    expect(fs.existsSync(path.join(installRoot, 'Uninstall.exe'))).toBe(false);
    expect(fs.readFileSync(preExisting, 'utf8')).toBe('keep-pre');
    expect(fs.readFileSync(postInstall, 'utf8')).toBe('keep-later');
    expect(fs.readFileSync(nestedVault, 'utf8')).toBe('keep-vault');
    expect(fs.existsSync(installRoot)).toBe(true);
  });

  it('refuses manifest uninstall when the install marker is missing', () => {
    const installRoot = path.join(fixtureRoot(), 'Unmarked Install');
    fs.mkdirSync(installRoot, { recursive: true });
    const file = path.join(installRoot, 'StudyDesk.exe');
    fs.writeFileSync(file, 'app');
    const result = simulateManifestUninstall(installRoot, ['StudyDesk.exe']);
    expect(result.ok).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe('app');
  });
});
