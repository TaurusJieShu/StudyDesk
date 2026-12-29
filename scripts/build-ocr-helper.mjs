#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = path.join(ROOT, 'resources', 'ocr-macos.swift');
const OUTPUT = path.resolve(
  process.env.STUDYDESK_OCR_OUTPUT?.trim() || path.join(ROOT, 'resources', 'ocr-macos')
);
const CACHE_DIR = path.resolve(
  process.env.STUDYDESK_SWIFT_MODULE_CACHE?.trim() || path.join(ROOT, '.build', 'swift-module-cache')
);
const OTOOL = fs.existsSync('/usr/bin/otool') ? '/usr/bin/otool' : 'otool';
const DEFAULT_MIN_VERSION = '14.0';
const MIN_VERSION =
  normalizeVersion(process.env.STUDYDESK_MACOS_MIN_VERSION) || DEFAULT_MIN_VERSION;
const TARGET = `arm64-apple-macosx${MIN_VERSION}`;
const STRICT = process.argv.includes('--strict') || process.env.STUDYDESK_REQUIRE_HELPERS === '1';

function log(message) {
  console.log(`[build:ocr-helper] ${message}`);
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

function readBuildMinos(binaryPath) {
  const result = spawnSync(OTOOL, ['-l', binaryPath], {
    encoding: 'utf8',
    timeout: 20_000,
    maxBuffer: 8 * 1024 * 1024
  });
  if (result.error || result.status !== 0) return null;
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
  return minos.length > 0 ? minos : null;
}

function verifyMinos(binaryPath) {
  const minosList = readBuildMinos(binaryPath);
  if (!minosList) {
    return { ok: false, minos: null, reason: 'otool -l 未读到 LC_BUILD_VERSION / minos' };
  }
  const offending = minosList.find((minos) => compareVersions(minos, MIN_VERSION) > 0);
  if (offending) {
    return {
      ok: false,
      minos: offending,
      reason: `minos ${offending} 超过声明的 macOS 最低版本 ${MIN_VERSION}`
    };
  }
  return { ok: true, minos: minosList[0], reason: '' };
}

function isUpToDate() {
  try {
    const stat = fs.statSync(OUTPUT);
    if (!stat.isFile()) return false;
    if (stat.mtimeMs < fs.statSync(SOURCE).mtimeMs) return false;
    // A stale binary compiled for a newer deployment target must be rebuilt, not trusted.
    return verifyMinos(OUTPUT).ok;
  } catch {
    return false;
  }
}

// Windows packaging runs the same build script with STUDYDESK_REQUIRE_HELPERS=1;
// the macOS-only helper is intentionally absent there, not a strict failure.
if (process.platform !== 'darwin') {
  log('not macOS, skipping Vision OCR helper (macOS-only; absent on other platforms)');
  process.exit(0);
}

if (!fs.existsSync(SOURCE)) {
  if (STRICT) {
    log(`错误：OCR helper 源码缺失（${path.relative(ROOT, SOURCE)}），strict 模式不允许跳过`);
    process.exit(1);
  }
  log('OCR helper source missing, skipping');
  process.exit(0);
}

if (isUpToDate()) {
  const current = verifyMinos(OUTPUT);
  log(`OCR helper is up to date (minos ${current.minos} <= ${MIN_VERSION})`);
  process.exit(0);
}

fs.mkdirSync(CACHE_DIR, { recursive: true });
fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });

function tryCompile(args) {
  const result = spawnSync('/usr/bin/swiftc', args, {
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, CLANG_MODULE_CACHE_PATH: CACHE_DIR }
  });
  return {
    ok: result.status === 0 && fs.existsSync(OUTPUT),
    output: `${result.stdout ?? ''}${result.stderr ?? ''}${result.error ? String(result.error) : ''}`
  };
}

function compileArgs(extra = []) {
  return [
    '-O',
    '-parse-as-library',
    '-target',
    TARGET,
    ...extra,
    '-module-cache-path',
    CACHE_DIR,
    SOURCE,
    '-o',
    OUTPUT
  ];
}

let attempt = tryCompile(compileArgs());
if (!attempt.ok) {
  const sdkRoot = '/Library/Developer/CommandLineTools/SDKs';
  let sdks = [];
  try {
    sdks = fs
      .readdirSync(sdkRoot)
      .filter((name) => /^MacOSX\d/.test(name) && name.endsWith('.sdk'))
      .map((name) => path.join(sdkRoot, name))
      .sort()
      .reverse();
  } catch {
    sdks = [];
  }
  const preferredSdk = sdks.find((sdk) =>
    fs.existsSync(path.join(sdk, 'System/Library/Frameworks/Vision.framework'))
  );
  if (preferredSdk) {
    log(`default toolchain failed, retrying with SDK ${path.basename(preferredSdk)}`);
    attempt = tryCompile(compileArgs(['-sdk', preferredSdk]));
  }
}

if (attempt.ok) {
  fs.chmodSync(OUTPUT, 0o755);
  const minosCheck = verifyMinos(OUTPUT);
  if (!minosCheck.ok) {
    fs.rmSync(OUTPUT, { force: true });
    log(`错误：OCR helper 编译产物未通过 minos 校验（${minosCheck.reason}）`);
    process.exit(STRICT ? 1 : 0);
  }
  const display = path.relative(ROOT, OUTPUT);
  log(
    `built ${display.startsWith('..') ? OUTPUT : display} (target ${TARGET}, minos ${minosCheck.minos})`
  );
  process.exit(0);
}

if (STRICT) {
  log(`错误：无法编译 macOS Vision OCR helper（strict 模式，退出码 1）：${attempt.output.trim()}`);
  process.exit(1);
}
log('could not build macOS Vision OCR helper; ocr_frame will report OCR unavailable');
log((attempt.output || '').split('\n').slice(0, 6).join('\n'));
process.exit(0);
