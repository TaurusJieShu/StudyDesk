// Windows x64 packaging. Requires a prebuilt app (dist/) and a Windows x64
// Electron distribution; no downloads. Always emits a portable directory and
// versioned ZIP; when makensis is available it also emits a versioned NSIS
// installer and SHA256SUMS-win.txt.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as PE from 'pe-library';
import * as ResEdit from 'resedit';
import { readBuildInfo } from './build-info.mjs';
import { readPngDimensions, validateWindowsIco } from './build-win-icon.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = path.join(root, 'dist-app', 'win-x64');
const electron = path.join(root, 'node_modules', 'electron', 'dist');
const REQUIRE_INSTALLER = process.env.STUDYDESK_REQUIRE_INSTALLER === '1';
export const PAYLOAD_ENTRIES = [
  'package.json',
  'dist',
  'resources',
  'extension',
  'scripts/mcp.mjs',
  'scripts/mcp-guide.mjs',
  'scripts/mcp-transport-error.mjs',
  'scripts/notes-mcp-server.mjs',
  'scripts/video-mcp-tools.mjs',
  'scripts/practice-mcp-tools.mjs',
  'scripts/desk-mcp-tools.mjs',
  'scripts/vpm-pack-tools.mjs',
  'scripts/demo-pack.mjs',
  'scripts/build-info.mjs',
  'docs/连接Agent.md',
  'docs/笔记写回约定.md',
  'docs/Chrome扩展使用指南.md'
];
const PAYLOAD_DEPENDENCIES = ['jpeg-js', 'pngjs', 'ws'];
const BUNDLED_SKILLS = ['resources/skills/video-notes'];
// Electron ships its own ffmpeg.dll; only that exact DLL is allowed.
const ALLOWED_ELECTRON_NATIVE = new Set(['ffmpeg.dll']);
const required = [
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  'dist/main/main.js',
  'dist/build-info.json',
  'dist/renderer/index.html',
  'dist/preload/app.js',
  'dist/preload/bgRecorder.js',
  'dist/main/bgRecorder/host.js',
  'dist/main/bgRecorder/electronAdapter.js',
  'resources/start.html',
  'resources/bg-recorder/recorder.html',
  'package.json'
];
const licenses = [
  [path.join(root, 'node_modules', 'electron', 'LICENSE'), 'LICENSE'],
  [path.join(electron, 'LICENSES.chromium.html'), 'LICENSES.chromium.html'],
  [path.join(root, 'THIRD_PARTY_NOTICES.md'), 'THIRD_PARTY_NOTICES.md']
];
const FORBIDDEN_BINARY_PATTERN =
  /^(?:ffmpeg|ffprobe|avcodec|avformat|avutil|swscale|swresample)(?:[._-].*)?(?:\.exe|\.dll)?$/i;
const FORBIDDEN_MEDIA_DIR_PATTERN = /^(?:ffmpeg|ffprobe)(?:[._-].*)?$/i;
const DENIED_EXTENSIONS = new Set([
  '.swift',
  '.pdb',
  '.obj',
  '.lib',
  '.a',
  '.so',
  '.dylib',
  '.gpl'
]);
const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP_ZIP64_EOCD_SIGNATURE = 0x06064b50;
const ZIP_ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP_CENTRAL_FILE_SIGNATURE = 0x02014b50;
const ZIP_LOCAL_FILE_SIGNATURE = 0x04034b50;
const ZIP_MAX_EOCD_SEARCH = 22 + 0xffff;
const ZIP_UTF8_FLAG = 0x0800;

export const WINDOWS_OUTPUT_DIR = output;

export function readProductVersion(packageRoot = root) {
  const version = JSON.parse(
    fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')
  ).version;
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Invalid package.json version: ${JSON.stringify(version)}`);
  }
  return version;
}

export function windowsFourPartVersion(version, localNumber = 0) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/.exec(String(version ?? '').trim());
  if (!match) {
    throw new Error(`Invalid product version for Windows quad version: ${JSON.stringify(version)}`);
  }
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = Number.parseInt(match[3], 10);
  if (
    typeof localNumber !== 'number' ||
    !Number.isInteger(localNumber) ||
    localNumber < 0 ||
    localNumber > 65535
  ) {
    throw new Error(
      `Invalid Windows localNumber (expected integer 0–65535): ${JSON.stringify(localNumber)}`
    );
  }
  for (const part of [major, minor, patch]) {
    if (!Number.isInteger(part) || part < 0 || part > 65535) {
      throw new Error(`Invalid Windows version segment (${part}): ${JSON.stringify(version)}`);
    }
  }
  return `${major}.${minor}.${patch}.${localNumber}`;
}

export function windowsArtifactNames(version) {
  return {
    portableDirName: `StudyDesk-${version}-win-x64-portable`,
    portableZip: `StudyDesk-${version}-win-x64-portable.zip`,
    installer: `StudyDesk-Setup-${version}-x64.exe`,
    sums: 'SHA256SUMS-win.txt'
  };
}

/** Normalize a ZIP entry to a POSIX repo-relative path; reject traversal/absolutes. */
function normalizeArchiveEntry(raw) {
  const original = String(raw ?? '');
  if (!original || original.includes('\0')) {
    throw new Error(`Invalid portable archive entry: ${JSON.stringify(original)}`);
  }
  const name = original.replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    throw new Error(`Absolute portable archive entry: ${original}`);
  }
  const isDirectory = name.endsWith('/');
  const segments = (isDirectory ? name.slice(0, -1) : name).split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new Error(`Traversal or empty portable archive segment: ${original}`);
  }
  return { name: segments.join('/'), isDirectory };
}

function findZipEndOfCentralDirectory(buffer) {
  const lowest = Math.max(0, buffer.length - ZIP_MAX_EOCD_SEARCH);
  for (let offset = buffer.length - 22; offset >= lowest; offset -= 1) {
    if (buffer.readUInt32LE(offset) !== ZIP_EOCD_SIGNATURE) continue;
    const commentLength = buffer.readUInt16LE(offset + 20);
    if (offset + 22 + commentLength === buffer.length) return offset;
  }
  return -1;
}

function readZipCentralDirectoryMetadata(buffer, eocdOffset) {
  if (buffer.length < eocdOffset + 22) {
    throw new Error('Portable ZIP end-of-central-directory record is truncated');
  }
  const diskNumber = buffer.readUInt16LE(eocdOffset + 4);
  const centralDisk = buffer.readUInt16LE(eocdOffset + 6);
  if (diskNumber !== 0 || centralDisk !== 0) {
    throw new Error('Multi-disk portable ZIP archives are not supported');
  }
  let entryCount = buffer.readUInt16LE(eocdOffset + 10);
  let centralSize = buffer.readUInt32LE(eocdOffset + 12);
  let centralOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    const locatorOffset = eocdOffset - 20;
    if (locatorOffset < 0 || buffer.readUInt32LE(locatorOffset) !== ZIP_ZIP64_LOCATOR_SIGNATURE) {
      throw new Error('Portable ZIP64 end-of-central-directory locator is missing');
    }
    const zip64Offset = Number(buffer.readBigUInt64LE(locatorOffset + 8));
    if (
      !Number.isSafeInteger(zip64Offset) ||
      zip64Offset < 0 ||
      zip64Offset + 56 > buffer.length ||
      buffer.readUInt32LE(zip64Offset) !== ZIP_ZIP64_EOCD_SIGNATURE
    ) {
      throw new Error('Portable ZIP64 end-of-central-directory record is invalid');
    }
    entryCount = Number(buffer.readBigUInt64LE(zip64Offset + 32));
    centralSize = Number(buffer.readBigUInt64LE(zip64Offset + 40));
    centralOffset = Number(buffer.readBigUInt64LE(zip64Offset + 48));
  }
  if (
    !Number.isSafeInteger(entryCount) ||
    !Number.isSafeInteger(centralSize) ||
    !Number.isSafeInteger(centralOffset) ||
    entryCount < 0 ||
    centralSize < 0 ||
    centralOffset < 0 ||
    centralOffset + centralSize > eocdOffset
  ) {
    throw new Error('Portable ZIP central directory metadata is invalid');
  }
  return { entryCount, centralSize, centralOffset };
}

function decodeZipEntryName(nameBytes, flags, entryIndex) {
  if (nameBytes.includes(0)) {
    throw new Error(`Portable ZIP entry ${entryIndex} contains a NUL in its name`);
  }
  const name = nameBytes.toString('utf8');
  if (name.includes('\uFFFD')) {
    throw new Error(
      `Portable ZIP entry ${entryIndex} is not valid UTF-8 (UTF-8 flag ${(flags & 0x0800) !== 0})`
    );
  }
  return name;
}

/** Read ZIP entry names from the UTF-8 central directory without a PowerShell console hop. */
export function readPortableArchiveEntryNames(archivePath) {
  if (typeof archivePath !== 'string' || !archivePath) {
    throw new Error('readPortableArchiveEntryNames requires an archive path');
  }
  const buffer = fs.readFileSync(path.resolve(archivePath));
  const eocdOffset = findZipEndOfCentralDirectory(buffer);
  if (eocdOffset < 0) {
    throw new Error('Portable ZIP end-of-central-directory record is missing');
  }
  const { entryCount, centralSize, centralOffset } = readZipCentralDirectoryMetadata(
    buffer,
    eocdOffset
  );
  const centralEnd = centralOffset + centralSize;
  const entries = [];
  let cursor = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > centralEnd || buffer.readUInt32LE(cursor) !== ZIP_CENTRAL_FILE_SIGNATURE) {
      throw new Error(`Portable ZIP central directory entry ${index} is invalid`);
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLength;
    const next = nameEnd + extraLength + commentLength;
    if (nameEnd > centralEnd || next > centralEnd) {
      throw new Error(`Portable ZIP central directory entry ${index} is truncated`);
    }
    entries.push(decodeZipEntryName(buffer.subarray(nameStart, nameEnd), flags, index));
    cursor = next;
  }
  if (cursor > centralEnd) {
    throw new Error('Portable ZIP central directory exceeded its declared size');
  }
  return entries;
}

/** Read a bounded file from a ZIP central directory without extracting paths to disk. */
export function readPortableArchiveFile(archivePath, target) {
  const data = fs.readFileSync(archivePath);
  const end = findZipEndOfCentralDirectory(data);
  if (end < 0) throw new Error('Portable ZIP end-of-central-directory record is missing');
  const { entryCount, centralSize, centralOffset } = readZipCentralDirectoryMetadata(data, end);
  const centralEnd = centralOffset + centralSize;
  let cursor = centralOffset,
    result;
  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > centralEnd || data.readUInt32LE(cursor) !== ZIP_CENTRAL_FILE_SIGNATURE)
      throw new Error('Invalid ZIP central entry');
    const flags = data.readUInt16LE(cursor + 8),
      method = data.readUInt16LE(cursor + 10);
    const compressed = data.readUInt32LE(cursor + 20),
      size = data.readUInt32LE(cursor + 24);
    const nameLength = data.readUInt16LE(cursor + 28),
      extraLength = data.readUInt16LE(cursor + 30),
      commentLength = data.readUInt16LE(cursor + 32);
    const next = cursor + 46 + nameLength + extraLength + commentLength;
    if (next > centralEnd) throw new Error('Truncated ZIP central entry');
    const name = decodeZipEntryName(data.subarray(cursor + 46, cursor + 46 + nameLength), flags, i);
    if (name === target) {
      if (result) throw new Error(`Duplicate ZIP entry: ${target}`);
      if (
        flags & 1 ||
        ![0, 8].includes(method) ||
        size > 4 * 1024 * 1024 ||
        compressed > 4 * 1024 * 1024
      )
        throw new Error('Unsupported ZIP icon entry');
      const offset = data.readUInt32LE(cursor + 42);
      if (offset + 30 > centralOffset || data.readUInt32LE(offset) !== ZIP_LOCAL_FILE_SIGNATURE)
        throw new Error('Invalid ZIP local entry');
      const start = offset + 30 + data.readUInt16LE(offset + 26) + data.readUInt16LE(offset + 28);
      if (start + compressed > centralOffset) throw new Error('Truncated ZIP icon entry');
      const bytes = data.subarray(start, start + compressed);
      result =
        method === 0
          ? Buffer.from(bytes)
          : zlib.inflateRawSync(bytes, { maxOutputLength: 4 * 1024 * 1024 });
      if (result.length !== size) throw new Error('Invalid ZIP icon size');
    }
    cursor = next;
  }
  if (!result) throw new Error(`Portable ZIP missing ${target}`);
  return result;
}

/** Embed the branded icon and version metadata in the renamed Electron executable. */
export function embedWindowsExecutableResources(exePath, iconPath, version, options = {}) {
  const quadVersion = windowsFourPartVersion(version, options.localNumber ?? 0);
  const icon = fs.readFileSync(iconPath);
  validateWindowsIco(icon);
  const exe = PE.NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
  const resources = PE.NtExecutableResource.from(exe);
  const icons = ResEdit.Data.IconFile.from(icon).icons.map((item) => item.data);
  const groups = ResEdit.Resource.IconGroupEntry.fromEntries(resources.entries);
  for (const group of groups.length ? groups : [{ id: 1, lang: 1033 }]) {
    ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
      resources.entries,
      group.id,
      group.lang,
      icons
    );
  }
  const versions = ResEdit.Resource.VersionInfo.fromEntries(resources.entries);
  for (const info of versions.length ? versions : [ResEdit.Resource.VersionInfo.createEmpty()]) {
    info.setFileVersion(quadVersion, 1033);
    info.setProductVersion(quadVersion, 1033);
    const translations = info.getAllLanguagesForStringValues();
    if (!translations.length) translations.push({ lang: 1033, codepage: 1200 });
    for (const translation of translations)
      info.setStringValues(translation, {
        ProductName: 'StudyDesk',
        FileDescription: 'StudyDesk',
        FileVersion: version,
        ProductVersion: version
      });
    info.outputToResourceEntries(resources.entries);
  }
  resources.outputResource(exe);
  fs.writeFileSync(exePath, Buffer.from(exe.generate()));
}

/** Every regular file below stagingDir as a POSIX relative path (symlinks refused). */
export function collectStagingFilePaths(stagingDir) {
  const root = path.resolve(stagingDir);
  const files = [];
  const walk = (dir, relative = '') => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Unexpected symbolic link in portable staging: ${rel}`);
      }
      if (entry.isDirectory()) walk(abs, rel);
      else if (entry.isFile()) files.push(rel);
      else throw new Error(`Unexpected special file in portable staging: ${rel}`);
    }
  };
  walk(root);
  return files.sort();
}

const PRIVATE_PAYLOAD_BASENAME = /^(?:frame-feedback|StudyDesk-frames-.+)$/i;
const PRIVATE_PAYLOAD_SUFFIXES = ['.sqlite', '.sqlite-wal', '.sqlite-shm', 'config.yaml'];

function privatePayloadMatch(rel) {
  const parts = rel.split('/').filter(Boolean);
  if (parts[0] !== 'resources') return null;
  let dependencyTree = false;
  for (let index = 1; index < parts.length; index += 1) {
    const part = parts[index];
    if (part === 'node_modules') {
      dependencyTree = true;
      continue;
    }
    const lower = part.toLowerCase();
    if (PRIVATE_PAYLOAD_BASENAME.test(part)) return parts.slice(0, index + 1).join('/');
    if (!dependencyTree && PRIVATE_PAYLOAD_SUFFIXES.some((suffix) => lower.endsWith(suffix)))
      return parts.slice(0, index + 1).join('/');
  }
  return null;
}

export function assertNoPrivatePayloadArtifacts(stagingDir, label = 'portable staging') {
  const matches = [];
  for (const rel of collectStagingFilePaths(stagingDir)) {
    const hit = privatePayloadMatch(rel);
    if (hit && !matches.includes(hit)) matches.push(hit);
  }
  if (matches.length > 0) {
    throw new Error(`${label} 拒绝打包本机样本或敏感配置：${matches.slice(0, 20).join(', ')}`);
  }
  return { ok: true };
}

/**
 * Exact ZIP manifest check for the verified portable staging directory.
 * Every file in staging must be present once, directory entries may only
 * describe real staging directories, and nothing outside staging may appear.
 */
export function validatePortableArchiveEntries(entryNames, stagingDir) {
  if (typeof stagingDir !== 'string' || !stagingDir) {
    throw new Error('validatePortableArchiveEntries requires a verified staging directory');
  }
  validatePortableStaging(stagingDir);
  const expectedFiles = collectStagingFilePaths(stagingDir);
  const expected = new Set(expectedFiles);
  const expectedDirectories = new Set();
  for (const rel of expectedFiles) {
    const segments = rel.split('/');
    for (let i = 1; i < segments.length; i += 1) {
      expectedDirectories.add(segments.slice(0, i).join('/'));
    }
  }
  const problems = [];
  const seen = new Set();
  for (const raw of entryNames) {
    let entry;
    try {
      entry = normalizeArchiveEntry(raw);
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
      continue;
    }
    if (seen.has(entry.name)) {
      problems.push(`duplicate portable archive entry: ${entry.name}`);
      continue;
    }
    seen.add(entry.name);
    if (entry.isDirectory) {
      if (!expectedDirectories.has(entry.name)) {
        problems.push(`unexpected portable archive directory: ${entry.name}`);
      }
      continue;
    }
    if (!expected.has(entry.name)) {
      problems.push(`unexpected portable archive file: ${entry.name}`);
    }
  }
  for (const rel of expectedFiles) {
    if (!seen.has(rel)) problems.push(`missing portable archive file: ${rel}`);
  }
  if (problems.length > 0)
    throw new Error(`Invalid portable archive entries:\n${problems.join('\n')}`);
  return { ok: true, fileCount: expectedFiles.length };
}

function requireFile(file) {
  if (!fs.existsSync(file)) throw new Error(`Missing required file: ${file}`);
}

function isForbiddenExecutableName(name) {
  const extension = path.extname(name).toLowerCase();
  const stem = extension ? name.slice(0, -extension.length) : name;
  return FORBIDDEN_BINARY_PATTERN.test(name) || FORBIDDEN_MEDIA_DIR_PATTERN.test(stem);
}

export function assertAllowedPayloadPath(absPath, kind = 'filesystem') {
  const base = /[\\/]/.test(absPath)
    ? absPath.split(/[\\/]/).pop() || absPath
    : path.basename(absPath);
  const lower = absPath.toLowerCase();
  if (lower.endsWith('.swift')) {
    throw new Error(`Forbidden Swift source in ${kind} payload: ${absPath}`);
  }
  if (isForbiddenExecutableName(base) && !ALLOWED_ELECTRON_NATIVE.has(base.toLowerCase())) {
    throw new Error(`Forbidden FFmpeg-derived binary in ${kind} payload: ${absPath}`);
  }
  if (DENIED_EXTENSIONS.has(path.extname(base).toLowerCase())) {
    throw new Error(`Forbidden binary artifact in ${kind} payload: ${absPath}`);
  }
}

export function validateTreeInventory(dir, kind, relative = '') {
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink()) {
    throw new Error(`Unexpected symbolic link in ${kind} payload: ${relative || dir}`);
  }
  if (!stat.isDirectory()) {
    if (!stat.isFile()) throw new Error(`Unexpected special file in ${kind} payload: ${dir}`);
    // Swift sources are filtered out during packaging; they are never shipped.
    if (dir.toLowerCase().endsWith('.swift')) return;
    assertAllowedPayloadPath(dir, kind);
    return;
  }
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.name.toLowerCase().endsWith('.swift')) continue;
    if (entry.isSymbolicLink()) {
      throw new Error(`Unexpected symbolic link in ${kind} payload: ${rel}`);
    }
    if (entry.isDirectory()) {
      if (FORBIDDEN_MEDIA_DIR_PATTERN.test(entry.name)) {
        throw new Error(`Forbidden FFmpeg directory in ${kind} payload: ${rel}`);
      }
      validateTreeInventory(full, kind, rel);
    } else {
      assertAllowedPayloadPath(full, kind);
      if (!entry.isFile()) {
        throw new Error(`Unexpected special file in ${kind} payload: ${rel}`);
      }
    }
  }
}

export function validateIcons(packageRoot = root) {
  for (const size of [16, 32, 48, 128]) {
    const iconPath = path.join(packageRoot, 'extension', 'icons', `icon${size}.png`);
    requireFile(iconPath);
    const dims = readPngDimensions(fs.readFileSync(iconPath), { strict: true });
    if (dims.width !== size || dims.height !== size) {
      throw new Error(`Icon ${path.basename(iconPath)} must be ${size}x${size}`);
    }
  }
  const ico = path.join(packageRoot, 'resources', 'icons', 'StudyDesk.ico');
  requireFile(ico);
  validateWindowsIco(fs.readFileSync(ico));
  const png = path.join(packageRoot, 'resources', 'icons', 'StudyDesk-256.png');
  requireFile(png);
  const dimensions = readPngDimensions(fs.readFileSync(png), { strict: true });
  if (dimensions.width !== 256 || dimensions.height !== 256)
    throw new Error('StudyDesk-256.png must be 256x256');
}

export function validatePayloadLicensePreflight(packageRoot = root) {
  for (const entry of PAYLOAD_ENTRIES) {
    const source = path.join(packageRoot, entry);
    if (!fs.existsSync(source)) continue;
    validateTreeInventory(source, entry);
  }
  for (const dependency of PAYLOAD_DEPENDENCIES) {
    const source = path.join(packageRoot, 'node_modules', dependency);
    requireFile(source);
    validateTreeInventory(source, `node_modules/${dependency}`);
    const license = fs
      .readdirSync(source)
      .find((name) => /^(?:licen[cs]e|copying)(?:\.|$)/i.test(name));
    if (!license) {
      throw new Error(`Missing license for bundled dependency: ${dependency}`);
    }
  }
}

export function assertElectronDistribution(requireBuiltArtifacts = true, packageRoot = root) {
  if (requireBuiltArtifacts) {
    for (const file of required) requireFile(path.join(packageRoot, file));
  }
  const packageLicenses = [
    [path.join(packageRoot, 'node_modules', 'electron', 'LICENSE'), 'LICENSE'],
    [
      path.join(packageRoot, 'node_modules', 'electron', 'dist', 'LICENSES.chromium.html'),
      'LICENSES.chromium.html'
    ],
    [path.join(packageRoot, 'THIRD_PARTY_NOTICES.md'), 'THIRD_PARTY_NOTICES.md']
  ];
  for (const [file] of packageLicenses) requireFile(file);
  const executable = path.join(packageRoot, 'node_modules', 'electron', 'dist', 'electron.exe');
  if (!fs.existsSync(executable)) {
    if (requireBuiltArtifacts || process.platform === 'win32') requireFile(executable);
    return;
  }
  const binary = fs.readFileSync(executable);
  const peOffset = binary.length >= 64 ? binary.readUInt32LE(60) : 0;
  if (
    binary.toString('ascii', 0, 2) !== 'MZ' ||
    peOffset + 6 > binary.length ||
    binary.toString('binary', peOffset, peOffset + 4) !== 'PE\0\0' ||
    binary.readUInt16LE(peOffset + 4) !== 0x8664
  )
    throw new Error('Electron distribution is not Windows x64');
}

/** Shared preflight used by --dry-run and real packaging: plan, whitelist, licenses, links, icons. */
export function validateWindowsPackageAcceptance(packageRoot = root) {
  assertElectronDistribution(false, packageRoot);
  validateIcons(packageRoot);
  validatePayloadLicensePreflight(packageRoot);
  for (const link of ['media', 'ffmpeg.dll']) {
    const candidate = path.join(packageRoot, 'resources', link);
    if (fs.existsSync(candidate) && fs.lstatSync(candidate).isSymbolicLink()) {
      throw new Error(`Unexpected symbolic link in packaging resources: ${link}`);
    }
  }
}

function invalidManifestPath(value) {
  throw new Error(`Invalid uninstall manifest path: ${JSON.stringify(value)}`);
}

function hasControlCharacters(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

/** Validate a relative install-manifest item before it can reach an NSIS command. */
export function validateUninstallManifestPath(value) {
  if (typeof value !== 'string' || !value || value.includes('\0')) invalidManifestPath(value);
  if (value.startsWith('/') || value.startsWith('\\')) invalidManifestPath(value);
  if (/^[A-Za-z]:/.test(value)) invalidManifestPath(value);
  if (hasControlCharacters(value)) invalidManifestPath(value);
  if (/[<>:"|?*]/.test(value)) invalidManifestPath(value);
  // Forward and back slashes are both separators; replacing (not splitting)
  // keeps a trailing separator visible as an illegal empty final segment.
  const segments = value.replace(/\\/g, '/').split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    invalidManifestPath(value);
  }
  for (const segment of segments) {
    // Leading dots are legitimate (.vite, .github); trailing dots/spaces are not.
    if (/[ .]$/.test(segment) || hasControlCharacters(segment)) {
      invalidManifestPath(value);
    }
    const stem = segment
      .split('.')[0]
      .replace(/[ .]+$/g, '')
      .toUpperCase();
    if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(stem)) {
      invalidManifestPath(value);
    }
  }
  return {
    normalized: segments.join('/'),
    windows: segments.join('\\'),
    segments
  };
}

function escapeNsisLiteral(value) {
  return value.replace(/\$/g, () => '$$').replace(/"/g, () => '$\\"');
}

function anchoredInstallPath(windowsRelativePath) {
  return `$INSTDIR\\${escapeNsisLiteral(windowsRelativePath)}`;
}

export function buildUninstallManifest(installedFiles) {
  if (!Array.isArray(installedFiles)) invalidManifestPath(installedFiles);
  const entries = installedFiles
    .map((value) => validateUninstallManifestPath(value))
    .sort((a, b) => a.normalized.localeCompare(b.normalized));
  const files = entries.map((entry) => entry.normalized);
  const fileLines = entries
    .map((entry) => `Delete /REBOOTOK "${anchoredInstallPath(entry.windows)}"`)
    .join('\n');
  const directories = [
    ...new Set(
      entries.flatMap((entry) =>
        entry.segments.slice(0, -1).map((_, index) => entry.segments.slice(0, index + 1).join('\\'))
      )
    )
  ].sort((a, b) => b.split('\\').length - a.split('\\').length || a.localeCompare(b));
  const directoryLines = directories.map((rel) => `RMDir "${anchoredInstallPath(rel)}"`).join('\n');
  return { files, directories, fileLines, directoryLines };
}

/** Render the NSIS uninstall section: manifest files, then empty-only RMDir. */
export function renderUninstallSection(installedFiles, installMarker = 'StudyDesk.installation') {
  const { fileLines, directoryLines } = buildUninstallManifest(installedFiles);
  return `Section "Uninstall"
IfFileExists "$INSTDIR\\${installMarker}" marker_found
  MessageBox MB_ICONSTOP "StudyDesk installation marker is missing; refusing to delete files."
  Abort
marker_found:
${fileLines}
Delete "$INSTDIR\\Uninstall.exe"
Delete "$INSTDIR\\${installMarker}"
${directoryLines}
Delete "$DESKTOP\\StudyDesk.lnk"
Delete "$SMPROGRAMS\\StudyDesk\\StudyDesk.lnk"
Delete "$SMPROGRAMS\\StudyDesk\\卸载 StudyDesk.lnk"
RMDir "$SMPROGRAMS\\StudyDesk"
DeleteRegKey HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\StudyDesk"
DeleteRegKey HKCU "Software\\StudyDesk"
; Non-recursive only: the installer directory is removed solely when empty.
RMDir "$INSTDIR"
SectionEnd`;
}

/**
 * Deterministically mirror the generated NSIS uninstall for tests: delete only
 * manifest files, then remove directories bottom-up with non-recursive rmdir.
 */
export function simulateManifestUninstall(installRoot, installedFiles) {
  const manifest = buildUninstallManifest(installedFiles);
  const installAbs = path.resolve(installRoot);
  const safeInstallTarget = (relativePath) => {
    const target = path.resolve(installAbs, ...relativePath.split(/[\\/]/));
    const relative = path.relative(installAbs, target);
    if (
      !relative ||
      relative.startsWith(`..${path.sep}`) ||
      relative === '..' ||
      path.isAbsolute(relative)
    ) {
      throw new Error(`Refusing uninstall target outside install root: ${relativePath}`);
    }
    return target;
  };
  const marker = safeInstallTarget('StudyDesk.installation');
  if (!fs.existsSync(marker)) return { ok: false, deleted: [], removedDirs: [] };
  const deleted = [];
  for (const rel of [...manifest.files, 'Uninstall.exe', 'StudyDesk.installation']) {
    const target = safeInstallTarget(rel);
    try {
      if (fs.lstatSync(target).isFile()) {
        fs.unlinkSync(target);
        deleted.push(rel);
      }
    } catch {
      // Missing files and directories are skipped exactly like NSIS Delete.
    }
  }
  const removedDirs = [];
  for (const rel of manifest.directories) {
    try {
      fs.rmdirSync(safeInstallTarget(rel));
      removedDirs.push(rel);
    } catch {
      // Non-recursive: only empty directories are removed.
    }
  }
  try {
    fs.rmdirSync(installAbs);
  } catch {
    // The install root itself is only removed when it is empty.
  }
  return { ok: true, deleted, removedDirs };
}

/**
 * Build the deterministic Windows-side ZIP script. PowerShell's Compress-Archive
 * is used when present; -ZipDirectory semantics are emulated with the .NET
 * ZipFile API so every platform can also test the entry inventory. An explicit
 * UTF-8 entry-name encoding keeps non-ASCII docs paths portable across locales.
 */
export function renderPortableZipScript({ stagingDir, archivePath }) {
  for (const value of [stagingDir, archivePath]) {
    if (typeof value !== 'string' || !value || value.includes('\0')) {
      throw new Error('Portable ZIP paths must be non-empty strings without NULs');
    }
    if (/["]/.test(value)) throw new Error('Portable ZIP paths must not contain double quotes');
  }
  return [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    'Add-Type -AssemblyName System.IO.Compression',
    '$source = ' + `'${stagingDir.replace(/'/g, "''")}'`,
    '$archive = ' + `'${archivePath.replace(/'/g, "''")}'`,
    'if (Test-Path -LiteralPath $archive) { Remove-Item -LiteralPath $archive -Force }',
    '$utf8 = [System.Text.UTF8Encoding]::new($false)',
    '$stream = [System.IO.File]::Open($archive, [System.IO.FileMode]::CreateNew)',
    'try {',
    '  $zip = [System.IO.Compression.ZipArchive]::new($stream, [System.IO.Compression.ZipArchiveMode]::Create, $false, $utf8)',
    '  try {',
    '    $rootPath = $source.TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar)',
    '    Get-ChildItem -LiteralPath $rootPath -Recurse -File | ForEach-Object {',
    '      $relative = [System.IO.Path]::GetRelativePath($rootPath, $_.FullName).Replace([System.IO.Path]::DirectorySeparatorChar, [char]47)',
    '      $entry = $zip.CreateEntry($relative, [System.IO.Compression.CompressionLevel]::Optimal)',
    '      $input = [System.IO.File]::OpenRead($_.FullName)',
    '      try {',
    '        $output = $entry.Open()',
    '        try { $input.CopyTo($output) } finally { $output.Dispose() }',
    '      } finally { $input.Dispose() }',
    '    }',
    '  } finally { $zip.Dispose() }',
    '} finally { $stream.Dispose() }',
    ''
  ].join('\n');
}

export function renderWindowsPackagingPlan(version) {
  const names = windowsArtifactNames(version);
  return `Windows x64 packaging plan (no files written):
Licenses: LICENSE (Electron), LICENSES.chromium.html, THIRD_PARTY_NOTICES.md, LICENSE.StudyDesk
Exclude: .swift source files and separately bundled GPLv3 FFmpeg/ffprobe executables
Electron's ffmpeg.dll remains part of the Electron distribution
Per-user install path: $LOCALAPPDATA\\Programs\\StudyDesk
Portable: dist-app/win-x64/${names.portableZip} (contains StudyDesk.exe and resources/app/)
Installer: dist-app/win-x64/${names.installer} (when makensis is available)
${names.sums}: SHA-256 checksums of the portable ZIP and NSIS installer`;
}

function runDryRun() {
  validateWindowsPackageAcceptance(root);
  console.log(renderWindowsPackagingPlan(readProductVersion(root)));
}

function resetDir(dir) {
  if (!fs.existsSync(dir)) return;
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink()) throw new Error(`Refusing to replace a symlinked directory: ${dir}`);
  fs.rmSync(dir, { recursive: true, force: true });
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

const NPM_BUILD_ARGUMENTS = new Set([
  'run',
  'build:helper',
  'build:main',
  'build:renderer',
  'build:win-icon'
]);

/**
 * Run fixed npm build arguments cross-platform without invoking npm.cmd
 * directly. Node 24 on Windows rejects shell-less .cmd spawns with EINVAL.
 * Inside npm scripts, reuse the current npm entry with node. Outside one,
 * Windows goes through a fixed cmd.exe command line; no input is interpolated.
 */
export function runNpmSync(args, options = {}) {
  const invocation = resolveNpmInvocation(args, {
    platform: process.platform,
    npmExecPath: process.env.npm_execpath,
    exists: (candidate) => fs.existsSync(candidate)
  });
  return spawnSync(invocation.command, invocation.args, options);
}

/**
 * Pure command plan so the Node 24 Windows behavior can be unit-tested
 * without spawning or depending on the host platform.
 */
export function resolveNpmInvocation(
  args,
  context = {
    platform: process.platform,
    npmExecPath: process.env.npm_execpath,
    exists: (candidate) => fs.existsSync(candidate)
  }
) {
  if (!Array.isArray(args) || !args.every((arg) => NPM_BUILD_ARGUMENTS.has(arg))) {
    throw new Error(`Refusing unexpected npm arguments: ${JSON.stringify(args)}`);
  }
  const npmExecPath = context.npmExecPath;
  if (npmExecPath && context.exists(npmExecPath)) {
    return { command: process.execPath, args: [npmExecPath, ...args] };
  }
  if (context.platform === 'win32') {
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', ['npm', ...args].join(' ')]
    };
  }
  return { command: 'npm', args };
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Write the portable ZIP in Node so entry names are always UTF-8 and never
 * depend on a host PowerShell/.NET ZIP API version.
 */
export function writePortableArchiveNode({ stagingDir, archivePath }) {
  const rootDir = path.resolve(stagingDir);
  const archive = path.resolve(archivePath);
  const files = collectStagingFilePaths(rootDir);
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const rel of files) {
    const nameBytes = Buffer.from(rel, 'utf8');
    const data = fs.readFileSync(path.join(rootDir, rel));
    const compressed = zlib.deflateRawSync(data);
    const checksum = crc32(data);
    const flags = ZIP_UTF8_FLAG;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(ZIP_LOCAL_FILE_SIGNATURE, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    const localOffset = offset;
    localParts.push(local, nameBytes, compressed);
    offset += local.length + nameBytes.length + compressed.length;

    const central = Buffer.alloc(46);
    central.writeUInt32LE(ZIP_CENTRAL_FILE_SIGNATURE, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(localOffset, 42);
    centralParts.push(central, nameBytes);
  }
  const centralOffset = offset;
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(ZIP_EOCD_SIGNATURE, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  eocd.writeUInt16LE(0, 20);
  fs.writeFileSync(archive, Buffer.concat([...localParts, ...centralParts, eocd]));
  return { archivePath: archive, entries: files };
}

function buildPortableZip(productVersion, stagingDir) {
  const names = windowsArtifactNames(productVersion);
  const archivePath = path.join(output, names.portableZip);
  const portable = writePortableArchiveNode({ stagingDir, archivePath });
  const entries = readPortableArchiveEntryNames(portable.archivePath);
  validatePortableArchiveEntries(entries, stagingDir);
  return portable;
}

export function verifyPortableReleaseArtifacts(releaseDir = output) {
  const resolvedDir = path.resolve(releaseDir);
  const version = readProductVersion(root);
  const names = windowsArtifactNames(version);
  const releaseFiles = [names.portableZip, names.installer, names.sums].map((name) =>
    path.join(resolvedDir, name)
  );
  for (const file of releaseFiles) requireFile(file);

  const portable = releaseFiles[0];
  const installer = releaseFiles[1];
  const sums = releaseFiles[2];
  const entries = readPortableArchiveEntryNames(portable);
  const entrySet = new Set(entries);
  for (const required of [
    'StudyDesk.exe',
    'LICENSE',
    'LICENSES.chromium.html',
    'THIRD_PARTY_NOTICES.md',
    'resources/app/package.json',
    'resources/app/resources/icons/StudyDesk.ico',
    'resources/app/dist/main/main.js',
    'resources/app/dist/build-info.json',
    'resources/app/dist/preload/app.js',
    'resources/app/dist/preload/bgRecorder.js',
    'resources/app/dist/main/bgRecorder/host.js',
    'resources/app/dist/main/bgRecorder/electronAdapter.js',
    'resources/app/dist/renderer/index.html',
    'resources/app/resources/bg-recorder/recorder.html',
    'resources/app/scripts/mcp-transport-error.mjs',
    'resources/app/scripts/video-mcp-tools.mjs',
    'resources/app/scripts/practice-mcp-tools.mjs',
    'resources/app/scripts/desk-mcp-tools.mjs',
    'resources/app/docs/连接Agent.md',
    'resources/app/docs/笔记写回约定.md',
    'resources/app/docs/Chrome扩展使用指南.md'
  ]) {
    if (!entrySet.has(required)) {
      const sample = entries
        .filter((entry) => entry.endsWith('/package.json') || entry.endsWith('/StudyDesk.exe'))
        .slice(0, 5);
      throw new Error(
        `Portable ZIP missing ${required}; sample entries: ${sample.join(', ') || '(none)'}`
      );
    }
  }

  validateWindowsIco(
    readPortableArchiveFile(portable, 'resources/app/resources/icons/StudyDesk.ico')
  );

  const sumsText = fs.readFileSync(sums, 'utf8');
  for (const [label, file, name] of [
    ['ZIP', portable, names.portableZip],
    ['NSIS installer', installer, names.installer]
  ]) {
    const digest = sha256File(file);
    const line = `${digest}  ${name}`;
    if (!sumsText.split(/\r?\n/).includes(line)) {
      throw new Error(`SHA256SUMS-win.txt does not match the ${label}`);
    }
  }

  const installerBytes = fs.readFileSync(installer, { encoding: 'binary' });
  if (!installerBytes.startsWith('MZ')) {
    throw new Error('NSIS installer is not a Windows PE executable');
  }
  return { ok: true, version, entryCount: entries.length };
}

function printReleaseArtifactVerification() {
  const result = verifyPortableReleaseArtifacts();
  console.log(
    `Windows release artifacts verified for StudyDesk ${result.version}: ${result.entryCount} portable ZIP entries`
  );
}

/**
 * Portable staging: Electron distribution at the root with resources/app/
 * nested, StudyDesk.exe renamed from electron.exe, and license notices beside it.
 * The caller supplies an already-copied Electron dist; this function validates
 * the layout before any archive is created.
 */
export function validatePortableStaging(stagingDir, options = {}) {
  const required = [
    'StudyDesk.exe',
    'LICENSE',
    'LICENSES.chromium.html',
    'THIRD_PARTY_NOTICES.md',
    'resources/app/package.json',
    'resources/app/dist/main/main.js',
    'resources/app/dist/build-info.json',
    'resources/app/dist/preload/app.js',
    'resources/app/dist/preload/bgRecorder.js',
    'resources/app/dist/main/bgRecorder/host.js',
    'resources/app/dist/main/bgRecorder/electronAdapter.js',
    'resources/app/dist/renderer/index.html',
    'resources/app/resources/bg-recorder/recorder.html',
    'resources/app/node_modules/pngjs/package.json',
    'resources/app/node_modules/jpeg-js/package.json',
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
  ];
  if (options.requireStudyDeskLicense !== false) required.push('LICENSE.StudyDesk');
  for (const rel of required) {
    requireFile(path.join(stagingDir, rel));
  }
  assertNoPrivatePayloadArtifacts(stagingDir);
  const entry = fs.readFileSync(path.join(stagingDir, 'StudyDesk.exe'));
  const peOffset = entry.length >= 64 ? entry.readUInt32LE(60) : 0;
  if (
    entry.toString('ascii', 0, 2) !== 'MZ' ||
    peOffset + 6 > entry.length ||
    entry.toString('binary', peOffset, peOffset + 4) !== 'PE\0\0' ||
    entry.readUInt16LE(peOffset + 4) !== 0x8664
  ) {
    throw new Error('Portable StudyDesk.exe is not a Windows x64 PE executable');
  }
  return { ok: true };
}

function copyPayloadInto(appDir) {
  const payload = path.join(appDir, 'resources', 'app');
  fs.mkdirSync(payload, { recursive: true });
  for (const entry of PAYLOAD_ENTRIES) {
    const source = path.join(root, entry);
    if (fs.existsSync(source)) {
      fs.mkdirSync(path.dirname(path.join(payload, entry)), { recursive: true });
      fs.cpSync(source, path.join(payload, entry), {
        recursive: true,
        filter: (p) =>
          !/\.swift$/i.test(p) &&
          !/(?:^|[\\/])(?:ffmpeg|ffprobe)(?:\.exe)?$/i.test(p) &&
          !/(?:^|[\\/])(?:ocr|transcribe)-macos$/i.test(p)
      });
    }
  }
  for (const dep of PAYLOAD_DEPENDENCIES) {
    fs.cpSync(path.join(root, 'node_modules', dep), path.join(payload, 'node_modules', dep), {
      recursive: true
    });
  }
  for (const skill of BUNDLED_SKILLS) {
    const source = path.join(root, skill);
    if (fs.existsSync(source)) {
      fs.cpSync(source, path.join(payload, skill), { recursive: true });
    }
  }
  return payload;
}

function writeLicenses(destinationDir) {
  for (const [source, name] of licenses) fs.copyFileSync(source, path.join(destinationDir, name));
  fs.copyFileSync(path.join(root, 'LICENSE'), path.join(destinationDir, 'LICENSE.StudyDesk'));
}

export function run() {
  if (process.argv.includes('--verify-release-artifacts')) {
    printReleaseArtifactVerification();
    return;
  }
  if (process.argv.includes('--dry-run')) {
    runDryRun();
    return;
  }
  // The full Windows package build is self-contained: compile helpers (skipped
  // off macOS by design), main/preload, renderer, then the ICO before packing.
  // This avoids POSIX-only `VAR=... npm run build` prefixes in npm scripts.
  if (process.argv.includes('--build')) {
    for (const command of [
      ['run', 'build:helper'],
      ['run', 'build:main'],
      ['run', 'build:renderer'],
      ['run', 'build:win-icon']
    ]) {
      const step = runNpmSync(command, {
        cwd: root,
        stdio: 'inherit',
        env: { ...process.env, STUDYDESK_REQUIRE_HELPERS: '1' },
        windowsHide: true
      });
      if (step.error || step.status !== 0) {
        throw new Error(
          `Windows build step npm ${command.join(' ')} failed: ${step.error?.message ?? step.status}`
        );
      }
    }
    return;
  }

  if (!process.env.STUDYDESK_WIN_PACKAGE_BUILD && !process.argv.includes('--skip-build')) {
    const build = spawnSync(process.execPath, ['scripts/package-win.mjs', '--build'], {
      cwd: root,
      stdio: 'inherit',
      env: { ...process.env, STUDYDESK_WIN_PACKAGE_BUILD: '1', STUDYDESK_REQUIRE_HELPERS: '1' },
      windowsHide: true
    });
    if (build.error || build.status !== 0) {
      throw new Error(`Windows build failed: ${build.error?.message ?? build.status}`);
    }
    const pack = spawnSync(process.execPath, ['scripts/package-win.mjs'], {
      cwd: root,
      stdio: 'inherit',
      env: { ...process.env, STUDYDESK_WIN_PACKAGE_BUILD: '1' },
      windowsHide: true
    });
    if (pack.error || pack.status !== 0) {
      throw new Error(`Windows packaging failed: ${pack.error?.message ?? pack.status}`);
    }
    return;
  }
  assertElectronDistribution(true);
  validateIcons();
  validatePayloadLicensePreflight();
  if (process.platform !== 'win32' || process.arch !== 'x64')
    throw new Error('Requires Windows x64 and a matching Electron distribution');
  const version = readProductVersion(root);
  const buildInfo = readBuildInfo(root);
  if (!buildInfo) {
    throw new Error('缺少或损坏 dist/build-info.json（请先运行 npm run build）');
  }
  if (process.env.STUDYDESK_BUILD_CHANNEL === 'public' && buildInfo.channel !== 'public') {
    throw new Error(
      `Windows 公开打包通道不匹配：期望 public，实际 ${buildInfo.channel}（${buildInfo.buildId}）`
    );
  }
  const names = windowsArtifactNames(version);
  fs.mkdirSync(output, { recursive: true });
  const staging = path.join(output, names.portableDirName);
  resetDir(staging);
  fs.cpSync(electron, staging, {
    recursive: true,
    filter: (source) => !/\.swift$/i.test(source)
  });
  fs.renameSync(path.join(staging, 'electron.exe'), path.join(staging, 'StudyDesk.exe'));
  embedWindowsExecutableResources(
    path.join(staging, 'StudyDesk.exe'),
    path.join(root, 'resources', 'icons', 'StudyDesk.ico'),
    version,
    { localNumber: buildInfo.localNumber }
  );
  copyPayloadInto(staging);
  writeLicenses(staging);
  validateTreeInventory(staging, 'portable');
  validatePortableStaging(staging);
  const portable = buildPortableZip(version, staging);

  const sums = [];
  sums.push(`${sha256File(portable.archivePath)}  ${names.portableZip}`);
  const makensis = spawnSync('makensis', ['-VERSION'], { encoding: 'utf8', windowsHide: true });
  if (makensis.status === 0) {
    buildInstaller({ staging, names, sums });
  } else if (REQUIRE_INSTALLER) {
    throw new Error(
      `makensis is required but unavailable: ${makensis.error?.message ?? makensis.status}`
    );
  } else {
    console.warn('makensis not found; skipping NSIS installer (portable ZIP is complete)');
  }
  fs.writeFileSync(path.join(output, names.sums), `${sums.join('\n')}\n`, 'utf8');
  fs.rmSync(path.join(output, 'make-portable-zip.ps1'), { force: true });
  console.log(`Windows x64 package complete: ${names.portableZip}`);
}

function buildInstaller({ staging, names, sums }) {
  const installer = path.join(output, names.installer);
  const app = staging;
  const installManifest = [];
  (function collectManifest(dir, relative = '') {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) collectManifest(path.join(dir, entry.name), rel);
      else installManifest.push(rel);
    }
  })(app);
  const icon = path.join(root, 'resources', 'icons', 'StudyDesk.ico');
  const nsis = path.join(output, 'installer.nsi');
  const escape = (s) => s.replace(/\$/g, '$$').replace(/"/g, '$\\"');
  const installMarker = 'StudyDesk.installation';
  const markerContents = 'StudyDesk installation marker';
  const uninstallSection = renderUninstallSection(installManifest, installMarker);
  if (!uninstallSection.includes('IfFileExists "$INSTDIR\\StudyDesk.installation" marker_found')) {
    throw new Error('Uninstall section lost its install-marker boundary check');
  }
  const version = readProductVersion(root);
  const buildInfo = readBuildInfo(root);
  const versionQuad = windowsFourPartVersion(version, buildInfo?.localNumber ?? 0);
  fs.writeFileSync(
    nsis,
    `\ufeffUnicode true
!include "MUI2.nsh"
Name "StudyDesk"
OutFile "${escape(installer)}"
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\\Programs\\StudyDesk"
InstallDirRegKey HKCU "Software\\StudyDesk" "InstallDir"
!define MUI_ICON "${escape(icon)}"
!define MUI_UNICON "${escape(icon)}"
!define MUI_FINISHPAGE_RUN "$INSTDIR\\StudyDesk.exe"
!define MUI_FINISHPAGE_RUN_TEXT "立即启动 StudyDesk"
VIProductVersion "${versionQuad}"
VIAddVersionKey "ProductName" "StudyDesk"
VIAddVersionKey "FileDescription" "StudyDesk"
VIAddVersionKey "FileVersion" "${version}"
VIAddVersionKey "ProductVersion" "${version}"
VIAddVersionKey "LegalCopyright" "StudyDesk"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"
Section "StudyDesk 主程序" MainSection
SectionIn RO
SetOutPath "$INSTDIR"
File /r "${escape(app)}\\*"
FileOpen $0 "$INSTDIR\\${installMarker}" w
FileWrite $0 "${markerContents}"
FileClose $0
WriteUninstaller "$INSTDIR\\Uninstall.exe"
WriteRegStr HKCU "Software\\StudyDesk" "InstallDir" "$INSTDIR"
WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\StudyDesk" "DisplayName" "StudyDesk"
WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\StudyDesk" "DisplayVersion" "${version}"
WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\StudyDesk" "DisplayIcon" "$INSTDIR\\resources\\app\\resources\\icons\\StudyDesk.ico"
WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\StudyDesk" "UninstallString" '"$INSTDIR\\Uninstall.exe"'
WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\StudyDesk" "InstallLocation" "$INSTDIR"
WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\StudyDesk" "Publisher" "StudyDesk"
WriteRegDWORD HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\StudyDesk" "NoModify" 1
WriteRegDWORD HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\StudyDesk" "NoRepair" 1
SectionEnd
Section "创建桌面快捷方式"
CreateShortCut "$DESKTOP\\StudyDesk.lnk" "$INSTDIR\\StudyDesk.exe" "" "$INSTDIR\\resources\\app\\resources\\icons\\StudyDesk.ico"
SectionEnd
Section "创建开始菜单快捷方式"
CreateDirectory "$SMPROGRAMS\\StudyDesk"
CreateShortCut "$SMPROGRAMS\\StudyDesk\\StudyDesk.lnk" "$INSTDIR\\StudyDesk.exe" "" "$INSTDIR\\resources\\app\\resources\\icons\\StudyDesk.ico"
CreateShortCut "$SMPROGRAMS\\StudyDesk\\卸载 StudyDesk.lnk" "$INSTDIR\\Uninstall.exe" "" "$INSTDIR\\resources\\app\\resources\\icons\\StudyDesk.ico"
SectionEnd
${uninstallSection}
`,
    'utf8'
  );
  const result = spawnSync('makensis', [nsis], {
    stdio: 'inherit',
    windowsHide: true,
    timeout: 300_000
  });
  if (result.error || result.status !== 0)
    throw new Error(`NSIS failed: ${result.error?.message ?? result.status}`);
  sums.push(`${sha256File(installer)}  ${names.installer}`);
}
const isMain =
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    run();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
