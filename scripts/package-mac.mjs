#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeBuildInfo, readBuildInfo } from './build-info.mjs';
import { verifyStrictPayload } from './verify-mac-payload.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ELECTRON_APP = path.join(ROOT, 'node_modules', 'electron', 'dist', 'Electron.app');
const DIST_APP_DIR = path.join(ROOT, 'dist-app');
const APP_PATH = path.join(DIST_APP_DIR, 'StudyDesk.app');
const CONTENTS_DIR = path.join(APP_PATH, 'Contents');
const RESOURCES_DIR = path.join(CONTENTS_DIR, 'Resources');
const APP_PAYLOAD_DIR = path.join(RESOURCES_DIR, 'app');
const FRAMEWORKS_DIR = path.join(CONTENTS_DIR, 'Frameworks');
const ICNS_SOURCE = path.join(ROOT, 'resources', 'icons', 'StudyDesk.icns');
const BUILD_DIR = path.join(ROOT, 'build');
const ENTITLEMENTS_MAIN = path.join(BUILD_DIR, 'entitlements.mac.plist');
const ENTITLEMENTS_INHERIT = path.join(BUILD_DIR, 'entitlements.mac.inherit.plist');
const OTOOL = fs.existsSync('/usr/bin/otool') ? '/usr/bin/otool' : 'otool';
const TIMEOUT_MS = 45_000;
const HDIUTIL_TIMEOUT_MS = 55_000;
const PACKAGE_JSON = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION =
  typeof PACKAGE_JSON.version === 'string' && PACKAGE_JSON.version ? PACKAGE_JSON.version : '0.0.0';
const BUILD_INFO =
  readBuildInfo(ROOT) ?? computeBuildInfo({ repoRoot: ROOT, env: process.env, version: VERSION });
const ARCH = 'arm64';
const DMG_NAME = `StudyDesk-${VERSION}-macos-${ARCH}.dmg`;
const ARGS = new Set(process.argv.slice(2));
const BUILD_DMG = ARGS.has('--dmg') || process.env.STUDYDESK_MAKE_DMG === '1';
const MIN_MACOS_VERSION = normalizeVersion(process.env.STUDYDESK_MACOS_MIN_VERSION) || '14.0';
const SPEECH_MIN_MACOS_VERSION = '26.0';
const SIGN_IDENTITY = process.env.APPLE_SIGN_IDENTITY?.trim() || '';
const ADHOC = SIGN_IDENTITY === '' || SIGN_IDENTITY === '-';
const NOTARIZE = process.env.STUDYDESK_NOTARIZE === '1';
const REQUIRE_HELPERS = process.env.STUDYDESK_REQUIRE_HELPERS === '1';

const RUNTIME_SCRIPTS = [
  'mcp.mjs',
  'mcp-guide.mjs',
  'mcp-transport-error.mjs',
  'notes-mcp-server.mjs',
  'video-mcp-tools.mjs',
  'practice-mcp-tools.mjs',
  'desk-mcp-tools.mjs',
  'vpm-pack-tools.mjs',
  'demo-pack.mjs',
  'build-info.mjs'
];
const RUNTIME_DOCS = ['连接Agent.md', '笔记写回约定.md', 'Chrome扩展使用指南.md'];
const RUNTIME_MODULES = ['jpeg-js', 'pngjs', 'ws'];

const PLIST_VALUES = {
  CFBundleName: 'StudyDesk',
  CFBundleDisplayName: 'StudyDesk',
  CFBundleIdentifier: 'io.studydesk.desktop',
  CFBundleExecutable: 'StudyDesk',
  CFBundleIconFile: 'StudyDesk.icns',
  CFBundlePackageType: 'APPL',
  CFBundleShortVersionString: VERSION,
  CFBundleVersion: String(BUILD_INFO.buildNumber),
  LSApplicationCategoryType: 'public.app-category.education',
  LSMinimumSystemVersion: MIN_MACOS_VERSION,
  NSHumanReadableCopyright:
    'Copyright © 2026 StudyDesk contributors. GNU General Public License v3.0 only (GPL-3.0-only).',
  NSMicrophoneUsageDescription:
    'StudyDesk records course audio for local or user-configured transcription.',
  NSAudioCaptureUsageDescription:
    'StudyDesk captures course audio for realtime and offline transcription.'
};

function log(message) {
  console.log(`[package:mac] ${message}`);
}

function normalizeVersion(raw) {
  const match = /^\s*(\d+(?:\.\d+){0,2})/.exec(raw ?? '');
  return match ? match[1] : null;
}

function versionParts(version) {
  return String(version)
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
}

function compareVersions(left, right) {
  const a = versionParts(left);
  const b = versionParts(right);
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

function run(command, args, { allowFailure = false, timeout = TIMEOUT_MS } = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    timeout,
    maxBuffer: 16 * 1024 * 1024
  });
  if (result.error) {
    if (allowFailure) return result;
    throw new Error(`${command} 无法执行：${result.error.message}`);
  }
  if (result.status !== 0) {
    if (allowFailure) return result;
    const detail = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim().slice(0, 1200);
    throw new Error(`${command} 退出码 ${result.status}${detail ? `：${detail}` : ''}`);
  }
  return result;
}

function assertExists(target, hint) {
  if (!fs.existsSync(target)) {
    throw new Error(`缺少 ${path.relative(ROOT, target)}${hint ? `（${hint}）` : ''}`);
  }
}

function verifyArm64(binaryPath) {
  const result = run('/usr/bin/lipo', ['-archs', binaryPath]);
  if (!String(result.stdout).trim().split(/\s+/).includes('arm64')) {
    throw new Error(`${binaryPath} 缺少 arm64 架构`);
  }
}

function copyDir(source, target) {
  assertExists(source);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(source, target, {
    recursive: true,
    force: true,
    preserveTimestamps: true
  });
}

function copyFile(source, target) {
  assertExists(source);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
}

const FORBIDDEN_PACKAGE_BASENAME = /^(?:StudyDesk-frames-.+|frame-feedback)$/i;
const FORBIDDEN_PACKAGE_SUFFIXES = ['.sqlite', '.sqlite-wal', '.sqlite-shm', 'config.yaml'];

function firstSensitivePackagePath(relPath) {
  const parts = relPath.split('/').filter(Boolean);
  if (parts[0] !== 'resources' && parts[0] !== 'extension') return null;
  let dependencyTree = false;
  for (let index = 1; index < parts.length; index += 1) {
    const part = parts[index];
    if (part === 'node_modules') {
      dependencyTree = true;
      continue;
    }
    const lower = part.toLowerCase();
    if (FORBIDDEN_PACKAGE_BASENAME.test(part)) return parts.slice(0, index + 1).join('/');
    if (!dependencyTree && FORBIDDEN_PACKAGE_SUFFIXES.some((suffix) => lower.endsWith(suffix)))
      return parts.slice(0, index + 1).join('/');
  }
  return null;
}

export function assertNoPrivatePackageArtifacts(rootDir, label = 'package') {
  const matches = [];
  const walk = (dir, relative = '') => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        const hit = firstSensitivePackagePath(rel);
        if (hit) {
          if (!matches.includes(hit)) matches.push(hit);
          continue;
        }
        walk(path.join(dir, entry.name), rel);
      } else if (entry.isFile()) {
        const hit = firstSensitivePackagePath(rel);
        if (hit && !matches.includes(hit)) matches.push(hit);
      }
    }
  };
  walk(path.resolve(rootDir));
  if (matches.length > 0) {
    throw new Error(`${label} 拒绝打包本机样本或敏感配置：${matches.slice(0, 20).join(', ')}`);
  }
}

function plistSet(plistPath, key, value) {
  run('/usr/libexec/PlistBuddy', ['-c', `Delete :${key}`, plistPath], { allowFailure: true });
  run('/usr/libexec/PlistBuddy', ['-c', `Add :${key} string ${value}`, plistPath]);
}

function plistPrint(plistPath, key) {
  const result = run('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, plistPath]);
  return `${result.stdout ?? ''}`.trim();
}

function readBuildMinos(binaryPath) {
  const result = spawnSync(OTOOL, ['-l', binaryPath], {
    encoding: 'utf8',
    timeout: 20_000,
    maxBuffer: 8 * 1024 * 1024
  });
  if (result.error || result.status !== 0) return [];
  const text = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const minos = [];
  const buildPattern = /LC_BUILD_VERSION[\s\S]*?\bminos\s+(\d+(?:\.\d+){0,2})/g;
  for (const match of text.matchAll(buildPattern)) {
    if (match[1]) minos.push(match[1]);
  }
  if (minos.length > 0) return minos;
  const legacyPattern = /LC_VERSION_MIN_MACOSX[\s\S]*?\bversion\s+(\d+(?:\.\d+){0,2})/g;
  for (const match of text.matchAll(legacyPattern)) {
    if (match[1]) minos.push(match[1]);
  }
  return minos;
}

function verifyHelperMinos(binaryPath, maxVersion, label) {
  const minosList = readBuildMinos(binaryPath);
  if (minosList.length === 0) {
    throw new Error(`${label} 无法用 otool -l 读取 LC_BUILD_VERSION/minos`);
  }
  const offending = minosList.find((minos) => compareVersions(minos, maxVersion) > 0);
  if (offending) {
    throw new Error(`${label} 的 minos ${offending} 超过声明上限 ${maxVersion}`);
  }
  return minosList[0];
}

function directorySizeBytes(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += directorySizeBytes(abs);
    } else {
      try {
        total += fs.lstatSync(abs).size;
      } catch {
        // A vanishing cache file should not fail size accounting.
      }
    }
  }
  return total;
}

function formatSize(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB (${bytes.toLocaleString('en-US')} bytes)`;
}

function listFilesRecursive(dir, relative = '', out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relativePath = relative ? `${relative}/${entry.name}` : entry.name;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      listFilesRecursive(abs, relativePath, out);
    } else if (entry.isFile()) {
      out.push(relativePath);
    }
  }
  return out;
}

function copyResourcesFiltered(source, target, relative = '') {
  assertExists(source);
  fs.mkdirSync(target, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    if (entry.name === '.DS_Store') continue;
    const relativePath = relative ? `${relative}/${entry.name}` : entry.name;
    const absSource = path.join(source, entry.name);
    const absTarget = path.join(target, entry.name);
    if (entry.isDirectory()) {
      copyResourcesFiltered(absSource, absTarget, relativePath);
      continue;
    }
    if (!entry.isFile()) continue;
    // Never ship Swift sources or the duplicate .icns already installed at Contents/Resources.
    if (entry.name.endsWith('.swift')) continue;
    if (relativePath === 'icons/StudyDesk.icns') continue;
    fs.copyFileSync(absSource, absTarget);
  }
}

function copyLicenses() {
  const electronLicense = path.join(ROOT, 'node_modules', 'electron', 'LICENSE');
  const chromiumLicenses = path.join(
    ROOT,
    'node_modules',
    'electron',
    'dist',
    'LICENSES.chromium.html'
  );
  assertExists(electronLicense, '请先运行 npm install');
  assertExists(chromiumLicenses, '请先运行 npm install（Electron 分发包缺失）');
  copyFile(electronLicense, path.join(RESOURCES_DIR, 'LICENSE'));
  copyFile(chromiumLicenses, path.join(RESOURCES_DIR, 'LICENSES.chromium.html'));

  const notices = path.join(ROOT, 'THIRD_PARTY_NOTICES.md');
  assertExists(notices, '缺少第三方许可声明 THIRD_PARTY_NOTICES.md');
  copyFile(notices, path.join(RESOURCES_DIR, 'THIRD_PARTY_NOTICES.md'));
  log('copied THIRD_PARTY_NOTICES.md → Contents/Resources/THIRD_PARTY_NOTICES.md');

  const viteLicense = path.join(ROOT, 'dist', 'renderer', '.vite', 'license.md');
  if (fs.existsSync(viteLicense)) {
    copyFile(viteLicense, path.join(RESOURCES_DIR, 'LICENSE.vite.md'));
    log('copied dist/renderer/.vite/license.md → Contents/Resources/LICENSE.vite.md');
  } else {
    if (REQUIRE_HELPERS) assertExists(viteLicense, '发布包需要 Vite 第三方许可清单');
    log('提示：未发现 dist/renderer/.vite/license.md，跳过 Vite 第三方许可清单');
  }
}

function verifyRuntimePayload() {
  const requiredFiles = [
    'package.json',
    'dist/main/main.js',
    'dist/build-info.json',
    'dist/main/vpmDemoServer.js',
    'dist/entities/vpm/demoPack.js',
    'dist/entities/vpm/demoSample.js',
    'dist/preload/app.js',
    'dist/preload/bgRecorder.js',
    'dist/main/bgRecorder/host.js',
    'dist/main/bgRecorder/electronAdapter.js',
    'dist/renderer/index.html',
    'resources/start.html',
    'resources/bg-recorder/recorder.html',
    'resources/skills/video-notes/SKILL.md',
    'resources/skills/video-notes/references/tools.md',
    'resources/skills/video-notes/references/note-formats.md',
    'extension/manifest.json',
    ...RUNTIME_SCRIPTS.map((name) => `scripts/${name}`),
    ...RUNTIME_DOCS.map((name) => `docs/${name}`)
  ];
  for (const relative of requiredFiles) {
    assertExists(path.join(APP_PAYLOAD_DIR, relative));
  }

  // Packaging must never silently skip a missing or wrongly-targeted helper.
  const ocrHelperPath = path.join(APP_PAYLOAD_DIR, 'resources', 'ocr-macos');
  assertExists(
    ocrHelperPath,
    '需要先构建 macOS Vision OCR helper（STUDYDESK_REQUIRE_HELPERS=1 npm run build:ocr-helper）'
  );
  verifyHelperMinos(ocrHelperPath, '14.0', 'Contents/Resources/app/resources/ocr-macos');

  const speechHelperPath = path.join(APP_PAYLOAD_DIR, 'resources', 'transcribe-macos');
  if (fs.existsSync(speechHelperPath)) {
    verifyHelperMinos(
      speechHelperPath,
      SPEECH_MIN_MACOS_VERSION,
      'Contents/Resources/app/resources/transcribe-macos'
    );
  } else {
    if (REQUIRE_HELPERS) assertExists(speechHelperPath, '发布包需要 transcribe-macos');
    log(
      '警告：未打包 transcribe-macos（macOS 26+ 原生 Speech 将不可用，whisper / OpenAI 兼容 ASR 不受影响）'
    );
  }

  const payloadResources = listFilesRecursive(path.join(APP_PAYLOAD_DIR, 'resources'));
  const leakedSwift = payloadResources.filter((relative) => relative.endsWith('.swift'));
  if (leakedSwift.length > 0) {
    throw new Error(`app/resources 不应包含 Swift 源码：${leakedSwift.join(', ')}`);
  }
  if (payloadResources.includes('icons/StudyDesk.icns')) {
    throw new Error('app/resources 不应重复打包 icons/StudyDesk.icns');
  }

  assertExists(path.join(RESOURCES_DIR, 'LICENSE'), '缺少 Chromium/Electron LICENSE');
  assertExists(path.join(RESOURCES_DIR, 'LICENSES.chromium.html'), '缺少 LICENSES.chromium.html');
  assertExists(path.join(RESOURCES_DIR, 'THIRD_PARTY_NOTICES.md'), '缺少 THIRD_PARTY_NOTICES.md');

  const packagedModules = fs
    .readdirSync(path.join(APP_PAYLOAD_DIR, 'node_modules'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort();
  if (packagedModules.join(',') !== [...RUNTIME_MODULES].sort().join(',')) {
    throw new Error(
      `打包后的 node_modules 只应包含 ${RUNTIME_MODULES.join(', ')}，实际为 ${packagedModules.join(', ') || '空'}`
    );
  }
}

function isMachOBinary(filePath) {
  let fd;
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.size < 4) return false;
    fd = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(4);
    fs.readSync(fd, header, 0, 4, 0);
    const magic = header.readUInt32BE(0);
    return [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca].includes(magic);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function collectMachOBinaries(rootDir, accumulator = []) {
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const abs = path.join(rootDir, entry.name);
    let stat;
    try {
      stat = fs.lstatSync(abs);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      collectMachOBinaries(abs, accumulator);
    } else if (stat.isFile() && isMachOBinary(abs)) {
      accumulator.push(abs);
    }
  }
  return accumulator;
}

function signPath(targetPath, entitlementsPath) {
  const args = ['--force'];
  if (ADHOC) {
    args.push('--sign', '-');
  } else {
    args.push('--options', 'runtime', '--timestamp', '--sign', SIGN_IDENTITY);
    if (entitlementsPath) args.push('--entitlements', entitlementsPath);
  }
  args.push(targetPath);
  run('/usr/bin/codesign', args);
}

function signBundleBottomUp() {
  if (!ADHOC) {
    assertExists(ENTITLEMENTS_MAIN);
    assertExists(ENTITLEMENTS_INHERIT);
  }
  const inheritEntitlements = ADHOC ? undefined : ENTITLEMENTS_INHERIT;
  const mainEntitlements = ADHOC ? undefined : ENTITLEMENTS_MAIN;

  for (const helperName of ['ocr-macos', 'transcribe-macos']) {
    const helperPath = path.join(APP_PAYLOAD_DIR, 'resources', helperName);
    if (!fs.existsSync(helperPath)) continue;
    signPath(helperPath, inheritEntitlements);
    log(`signed helper ${helperName}`);
  }

  const frameworkNames = fs
    .readdirSync(FRAMEWORKS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.endsWith('.framework'))
    .map((entry) => entry.name)
    .sort();
  for (const name of frameworkNames) {
    const frameworkPath = path.join(FRAMEWORKS_DIR, name);
    const nestedBinaries = collectMachOBinaries(frameworkPath);
    for (const binary of nestedBinaries) signPath(binary, inheritEntitlements);
    signPath(frameworkPath, inheritEntitlements);
    log(`signed framework ${name} (${nestedBinaries.length} nested Mach-O binaries)`);
  }

  const helperApps = fs
    .readdirSync(FRAMEWORKS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.endsWith('.app'))
    .map((entry) => entry.name)
    .sort();
  for (const name of helperApps) {
    const helperAppPath = path.join(FRAMEWORKS_DIR, name);
    const nestedBinaries = collectMachOBinaries(helperAppPath);
    for (const binary of nestedBinaries) signPath(binary, inheritEntitlements);
    signPath(helperAppPath, inheritEntitlements);
    log(`signed helper app ${name}`);
  }

  signPath(path.join(CONTENTS_DIR, 'MacOS', 'StudyDesk'), mainEntitlements);
  log('signed Contents/MacOS/StudyDesk');
  signPath(APP_PATH, mainEntitlements);
  log(`signed outer bundle StudyDesk.app (${ADHOC ? 'ad-hoc' : `identity: ${SIGN_IDENTITY}`})`);
}

function verifySignatures() {
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', APP_PATH]);
  const details = run('/usr/bin/codesign', ['-dv', '--verbose=4', APP_PATH], {
    allowFailure: true
  });
  const signatureText = `${details.stdout ?? ''}${details.stderr ?? ''}`;
  if (ADHOC) {
    if (!/Signature=adhoc/i.test(signatureText)) {
      throw new Error('codesign 未产生 ad-hoc 签名');
    }
  } else if (!/Authority=/.test(signatureText)) {
    throw new Error('codesign 未产生 Developer ID 签名');
  }
  return signatureText;
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const chunk = Buffer.alloc(1024 * 1024);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      hash.update(chunk.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function buildDmg() {
  const stagingDir = path.join(DIST_APP_DIR, 'dmg-staging');
  const dmgPath = path.join(DIST_APP_DIR, DMG_NAME);
  fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.mkdirSync(stagingDir, { recursive: true });
  log('staging DMG contents (StudyDesk.app + /Applications symlink)');
  run('/usr/bin/ditto', [APP_PATH, path.join(stagingDir, 'StudyDesk.app')]);
  fs.symlinkSync('/Applications', path.join(stagingDir, 'Applications'));
  fs.rmSync(dmgPath, { force: true });
  log(`creating read-only compressed DMG → ${path.relative(ROOT, dmgPath)}`);
  run(
    '/usr/bin/hdiutil',
    [
      'create',
      '-volname',
      `StudyDesk ${VERSION}`,
      '-srcfolder',
      stagingDir,
      '-ov',
      '-format',
      'UDZO',
      dmgPath
    ],
    { timeout: HDIUTIL_TIMEOUT_MS }
  );
  fs.rmSync(stagingDir, { recursive: true, force: true });
  const stat = fs.statSync(dmgPath);
  if (stat.size < 1024 * 1024) {
    throw new Error(`生成的 DMG 体积异常：${stat.size} bytes`);
  }
  const checksum = sha256File(dmgPath);
  const sumsPath = path.join(DIST_APP_DIR, 'SHA256SUMS.txt');
  fs.writeFileSync(sumsPath, `${checksum}  ${DMG_NAME}\n`, 'utf8');
  log(`wrote ${path.relative(ROOT, sumsPath)} (${checksum})`);
  return { dmgPath, checksum, size: stat.size };
}

function notarizeDmg(dmgPath) {
  if (!NOTARIZE) {
    log(
      'notarization: skipped — default build is an unnotarized internal test package（未公证内部测试包）'
    );
    return false;
  }
  if (ADHOC) {
    throw new Error(
      'STUDYDESK_NOTARIZE=1 需要显式提供 APPLE_SIGN_IDENTITY（Developer ID Application 身份），当前为 ad-hoc'
    );
  }
  const appleId = process.env.APPLE_ID?.trim();
  const applePassword = process.env.APPLE_APP_SPECIFIC_PASSWORD?.trim();
  const teamId = process.env.APPLE_TEAM_ID?.trim();
  const apiKey = process.env.APPLE_API_KEY?.trim();
  const apiKeyId = process.env.APPLE_API_KEY_ID?.trim();
  const apiIssuer = process.env.APPLE_API_ISSUER?.trim();
  const useAppleId = Boolean(appleId && applePassword && teamId);
  const useApiKey = Boolean(apiKey && apiKeyId && apiIssuer);
  if (!useAppleId && !useApiKey) {
    throw new Error(
      'STUDYDESK_NOTARIZE=1 需要 APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID，或 APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER'
    );
  }
  log('signing DMG with Developer ID identity');
  run('/usr/bin/codesign', ['--force', '--sign', SIGN_IDENTITY, '--timestamp', dmgPath]);
  const submitArgs = ['notarytool', 'submit', dmgPath, '--wait'];
  if (useAppleId) {
    submitArgs.push('--apple-id', appleId, '--password', applePassword, '--team-id', teamId);
  } else {
    submitArgs.push('--key', apiKey, '--key-id', apiKeyId, '--issuer', apiIssuer);
  }
  log('submitting DMG to Apple notary service (notarytool --wait)');
  run('/usr/bin/xcrun', submitArgs, { timeout: HDIUTIL_TIMEOUT_MS });
  run('/usr/bin/xcrun', ['stapler', 'staple', dmgPath]);
  run('/usr/bin/xcrun', ['stapler', 'validate', dmgPath]);
  log('notarization + stapling complete');
  return true;
}

function printSummary({ dmg, notarized }) {
  const totalBytes = directorySizeBytes(APP_PATH);
  const payloadBytes = directorySizeBytes(APP_PAYLOAD_DIR);
  const helperPath = path.join(RESOURCES_DIR, 'app', 'resources', 'transcribe-macos');
  const helper = fs.existsSync(helperPath)
    ? `${path.relative(ROOT, helperPath)} (${formatSize(fs.statSync(helperPath).size)})`
    : '未编译（不影响 whisper / OpenAI 兼容 ASR）';
  const ocrHelperPath = path.join(APP_PAYLOAD_DIR, 'resources', 'ocr-macos');
  const ocrHelper = `${path.relative(ROOT, ocrHelperPath)} (${formatSize(fs.statSync(ocrHelperPath).size)})`;
  const packagedModules = fs
    .readdirSync(path.join(APP_PAYLOAD_DIR, 'node_modules'), { withFileTypes: true })
    .map((entry) => entry.name)
    .sort()
    .join(', ');
  const plistPath = path.join(CONTENTS_DIR, 'Info.plist');
  const licenseFiles = listFilesRecursive(RESOURCES_DIR)
    .filter((relative) =>
      /(^|\/)(LICENSE|LICENSES\.chromium\.html|THIRD_PARTY_NOTICES\.md|LICENSE\.vite\.md)$/.test(
        relative
      )
    )
    .sort();

  console.log('');
  log(`bundle: ${path.relative(ROOT, APP_PATH)}`);
  log(`size: ${formatSize(totalBytes)} · app payload: ${formatSize(payloadBytes)}`);
  log('structure:');
  console.log(`  Contents/MacOS/StudyDesk`);
  console.log(`  Contents/Info.plist`);
  console.log(`    CFBundleIdentifier = ${plistPrint(plistPath, 'CFBundleIdentifier')}`);
  console.log(
    `    CFBundleShortVersionString = ${plistPrint(plistPath, 'CFBundleShortVersionString')}`
  );
  console.log(`    CFBundleVersion = ${plistPrint(plistPath, 'CFBundleVersion')}`);
  console.log(`    build = ${BUILD_INFO.displayVersion} (${BUILD_INFO.buildId})`);
  console.log(`    CFBundlePackageType = ${plistPrint(plistPath, 'CFBundlePackageType')}`);
  console.log(`    LSMinimumSystemVersion = ${plistPrint(plistPath, 'LSMinimumSystemVersion')}`);
  console.log(`  Contents/Resources/StudyDesk.icns`);
  console.log(
    `  Contents/Resources/licenses: ${licenseFiles.join(', ') || '（仅 Electron LICENSE / LICENSES.chromium.html）'}`
  );
  console.log(`  Contents/Resources/app/package.json`);
  console.log(`  Contents/Resources/app/dist/{main,preload,renderer}`);
  console.log(
    `  Contents/Resources/app/dist/entities/vpm/{demoPack.js,demoSample.js}（内置合成演示样本）`
  );
  console.log(`  Contents/Resources/app/resources/start.html`);
  console.log(`  Contents/Resources/app/extension/manifest.json`);
  console.log(`  Contents/Resources/app/scripts/{${RUNTIME_SCRIPTS.join(', ')}}`);
  console.log(`  Contents/Resources/app/docs/{${RUNTIME_DOCS.join(', ')}}`);
  console.log(`  Contents/Resources/app/node_modules/{${packagedModules}}`);
  console.log(`  speech-helper: ${helper}`);
  console.log(`  ocr-helper: ${ocrHelper}`);
  console.log(`  default_app.asar: removed`);
  log(
    `signature: ${
      ADHOC
        ? 'ad-hoc bottom-up (no --deep, no certificate / no keychain)'
        : `Developer ID bottom-up (${SIGN_IDENTITY}, --options runtime --timestamp)`
    }`
  );
  if (dmg) {
    log(`dmg: ${path.relative(ROOT, dmg.dmgPath)} (${formatSize(dmg.size)})`);
    log(`dmg sha256: ${dmg.checksum}`);
    log(`notarization: ${notarized ? 'notarized + stapled' : '未公证内部测试包'}`);
  }
  console.log('');
  log('double-click launch: open dist-app/StudyDesk.app');
  log('direct launch: dist-app/StudyDesk.app/Contents/MacOS/StudyDesk');
}

function main() {
  if (process.platform !== 'darwin') {
    throw new Error('package:mac 仅支持 macOS');
  }
  assertExists(
    path.join(ELECTRON_APP, 'Contents', 'MacOS', 'Electron'),
    '请先运行 npm install（postinstall 会准备本地 Electron.app）'
  );
  assertExists(path.join(ROOT, 'dist', 'main', 'main.js'), '请先运行 npm run build');
  assertExists(path.join(ROOT, 'dist', 'renderer', 'index.html'), '请先运行 npm run build');
  assertExists(ICNS_SOURCE, '请先运行 npm run icon:mac');
  assertExists(ENTITLEMENTS_MAIN);
  assertExists(ENTITLEMENTS_INHERIT);

  const sourceOcrHelper = path.join(ROOT, 'resources', 'ocr-macos');
  assertExists(
    sourceOcrHelper,
    '缺少 macOS Vision OCR helper；请先运行 STUDYDESK_REQUIRE_HELPERS=1 npm run build:ocr-helper'
  );
  const sourceOcrMinos = verifyHelperMinos(sourceOcrHelper, '14.0', 'resources/ocr-macos');
  log(`source ocr-macos minos ${sourceOcrMinos} <= 14.0`);
  const sourceSpeechHelper = path.join(ROOT, 'resources', 'transcribe-macos');
  if (fs.existsSync(sourceSpeechHelper)) {
    const speechMinos = verifyHelperMinos(
      sourceSpeechHelper,
      SPEECH_MIN_MACOS_VERSION,
      'resources/transcribe-macos'
    );
    log(`source transcribe-macos minos ${speechMinos} <= ${SPEECH_MIN_MACOS_VERSION}`);
  } else {
    if (REQUIRE_HELPERS) assertExists(sourceSpeechHelper, '发布包需要 transcribe-macos');
    log(
      '警告：resources/transcribe-macos 尚未编译（可运行 STUDYDESK_REQUIRE_HELPERS=1 npm run build:helper）'
    );
  }

  log('cleaning dist-app');
  fs.rmSync(DIST_APP_DIR, { recursive: true, force: true });
  fs.mkdirSync(DIST_APP_DIR, { recursive: true });

  log('copying Electron.app → dist-app/StudyDesk.app (cp -R)');
  run('/bin/cp', ['-R', ELECTRON_APP, APP_PATH]);
  const frameworkLink = path.join(
    CONTENTS_DIR,
    'Frameworks',
    'Electron Framework.framework',
    'Electron Framework'
  );
  if (!fs.lstatSync(frameworkLink).isSymbolicLink()) {
    throw new Error('cp -R 未保留 Electron Framework 的符号链接');
  }

  log('renaming executable Electron → StudyDesk');
  fs.renameSync(
    path.join(CONTENTS_DIR, 'MacOS', 'Electron'),
    path.join(CONTENTS_DIR, 'MacOS', 'StudyDesk')
  );

  log('patching Contents/Info.plist');
  const plistPath = path.join(CONTENTS_DIR, 'Info.plist');
  for (const [key, value] of Object.entries(PLIST_VALUES)) {
    plistSet(plistPath, key, value);
  }
  run('/usr/libexec/PlistBuddy', ['-c', 'Delete :ElectronAsarIntegrity', plistPath], {
    allowFailure: true
  });
  for (const [key, value] of Object.entries(PLIST_VALUES)) {
    const actual = plistPrint(plistPath, key);
    if (actual !== value) {
      throw new Error(`Info.plist ${key} 期望 "${value}"，实际 "${actual}"`);
    }
  }

  log('installing StudyDesk.icns and removing default_app.asar');
  fs.copyFileSync(ICNS_SOURCE, path.join(RESOURCES_DIR, 'StudyDesk.icns'));
  fs.rmSync(path.join(RESOURCES_DIR, 'default_app.asar'), { force: true });

  log('copying clean runtime payload into Contents/Resources/app');
  fs.mkdirSync(APP_PAYLOAD_DIR, { recursive: true });
  copyFile(path.join(ROOT, 'package.json'), path.join(APP_PAYLOAD_DIR, 'package.json'));
  copyDir(path.join(ROOT, 'dist'), path.join(APP_PAYLOAD_DIR, 'dist'));
  copyResourcesFiltered(path.join(ROOT, 'resources'), path.join(APP_PAYLOAD_DIR, 'resources'));
  copyDir(path.join(ROOT, 'extension'), path.join(APP_PAYLOAD_DIR, 'extension'));
  for (const name of RUNTIME_SCRIPTS) {
    copyFile(path.join(ROOT, 'scripts', name), path.join(APP_PAYLOAD_DIR, 'scripts', name));
  }
  for (const name of RUNTIME_DOCS) {
    copyFile(path.join(ROOT, 'docs', name), path.join(APP_PAYLOAD_DIR, 'docs', name));
  }
  const licensePath = path.join(ROOT, 'LICENSE');
  if (fs.existsSync(licensePath)) {
    copyFile(licensePath, path.join(APP_PAYLOAD_DIR, 'LICENSE'));
  }
  for (const name of RUNTIME_MODULES) {
    copyDir(
      path.join(ROOT, 'node_modules', name),
      path.join(APP_PAYLOAD_DIR, 'node_modules', name)
    );
  }
  assertNoPrivatePackageArtifacts(APP_PAYLOAD_DIR, 'macOS runtime payload');
  for (const helperName of ['transcribe-macos', 'ocr-macos']) {
    const helperPath = path.join(APP_PAYLOAD_DIR, 'resources', helperName);
    if (fs.existsSync(helperPath)) fs.chmodSync(helperPath, 0o755);
  }

  log('copying third-party license files into Contents/Resources');
  copyLicenses();

  verifyRuntimePayload();
  const packagedBuildInfo = readBuildInfo(APP_PAYLOAD_DIR);
  if (!packagedBuildInfo) {
    throw new Error('Contents/Resources/app/dist/build-info.json 缺失或校验失败');
  }
  if (REQUIRE_HELPERS) {
    verifyStrictPayload(
      CONTENTS_DIR,
      (binary) => {
        verifyArm64(binary);
      },
      { requireBuildInfo: true }
    );
  }

  log('signing bottom-up (helpers → Frameworks → Helper apps → main executable → app)');
  signBundleBottomUp();
  verifySignatures();
  log('codesign --verify --deep --strict passed');

  let dmg = null;
  let notarized = false;
  if (BUILD_DMG) {
    dmg = buildDmg();
    notarized = notarizeDmg(dmg.dmgPath);
  } else {
    log('未传入 --dmg：跳过 DMG 与 SHA256SUMS.txt（可运行 npm run package:mac:dmg）');
  }

  printSummary({ dmg, notarized });
}

const isMain =
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    main();
  } catch (error) {
    console.error(`[package:mac] 失败：${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
