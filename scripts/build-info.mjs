#!/usr/bin/env node
/**
 * Generates zero-privacy build fingerprint metadata at `dist/build-info.json`.
 * Contains ONLY version/channel/numeric build counters and an 8-char commit hash
 * (never paths, usernames, hostnames, branches, IPs, env vars, or secrets).
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..');
export const BUILD_INFO_REL_PATH = 'dist/build-info.json';
export const BUILD_INFO_SCHEMA = 1;

const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const DISPLAY_VERSION_RE = /^\d+\.\d+\.\d+(?:\.\d+)?$/;
const GIT_HEX_RE = /^[0-9a-f]{7,40}$/i;
const BUILD_COMMIT_RE = /^(?:[0-9a-f]{8}|unknown)$/;
const VALID_CHANNELS = new Set(['local', 'public', 'dev']);

function parseBoundedInt(raw, min, max) {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw >= min && raw <= max ? raw : null;
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const parsed = Number.parseInt(raw.trim(), 10);
    return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : null;
  }
  return null;
}

function readGitShort(repoRoot, args) {
  try {
    const result = spawnSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true
    });
    if (result.status !== 0) return '';
    return String(result.stdout ?? '').trim();
  } catch {
    return '';
  }
}

export function normalizeBuildChannel(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return VALID_CHANNELS.has(value) ? value : 'dev';
}

const SOURCE_DIGEST_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'dist-app',
  'out',
  'coverage',
  '.cache',
  'tmp',
  '.tmp',
  'playwright-report',
  'test-results'
]);

const SOURCE_DIGEST_IGNORED_FILES = new Set([
  '.DS_Store',
  'Thumbs.db',
  'asr-format-cache.json',
  'build-info.json'
]);

function shouldIgnoreSourceDigestFile(name) {
  if (SOURCE_DIGEST_IGNORED_FILES.has(name)) return true;
  if (name.endsWith('.log') || name.endsWith('.tsbuildinfo')) return true;
  return false;
}

/**
 * Computes a deterministic, zero-privacy 8-hex-char SHA-256 digest over the
 * managed source files under `repoRoot`. Used when building from a Git-less
 * exported public snapshot without an explicit `STUDYDESK_BUILD_COMMIT`.
 */
export function computeSourceTreeDigest(repoRoot = REPO_ROOT) {
  if (!repoRoot || typeof repoRoot !== 'string') return 'unknown';
  try {
    const rootStat = fs.statSync(repoRoot);
    if (!rootStat.isDirectory()) return 'unknown';
  } catch {
    return 'unknown';
  }
  const files = [];
  const walk = (absDir, relDir) => {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      const absPath = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        if (SOURCE_DIGEST_IGNORED_DIRS.has(entry.name)) continue;
        walk(absPath, relPath);
      } else if (entry.isFile()) {
        if (shouldIgnoreSourceDigestFile(entry.name)) continue;
        files.push({ relPath, absPath });
      }
    }
  };
  walk(repoRoot, '');
  if (files.length === 0) return 'unknown';
  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  const hash = crypto.createHash('sha256');
  hash.update('studydesk-source-tree-v1\0');
  let hashedCount = 0;
  for (const item of files) {
    let bytes;
    try {
      bytes = fs.readFileSync(item.absPath);
    } catch {
      continue;
    }
    hash.update(item.relPath);
    hash.update('\0');
    hash.update(String(bytes.byteLength));
    hash.update('\0');
    hash.update(bytes);
    hash.update('\0');
    hashedCount += 1;
  }
  if (hashedCount === 0) return 'unknown';
  return hash.digest('hex').slice(0, 8);
}

export function normalizeGitCommit(raw) {
  if (typeof raw !== 'string') return 'unknown';
  const trimmed = raw.trim().toLowerCase();
  if (!GIT_HEX_RE.test(trimmed)) return 'unknown';
  return trimmed.slice(0, 8);
}

export function formatBuildId({ version, channel, buildNumber, gitCommit }) {
  return `${version}+${channel}.${buildNumber}.${gitCommit}`;
}

export function validateBuildInfo(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.schema !== BUILD_INFO_SCHEMA) return null;
  if (typeof raw.version !== 'string' || !SEMVER_RE.test(raw.version)) return null;
  if (typeof raw.channel !== 'string' || !VALID_CHANNELS.has(raw.channel)) return null;
  const localNumber = parseBoundedInt(raw.localNumber, 0, 65535);
  const buildNumber = parseBoundedInt(raw.buildNumber, 1, 2_147_483_647);
  if (localNumber === null || buildNumber === null) return null;
  if (typeof raw.displayVersion !== 'string' || !DISPLAY_VERSION_RE.test(raw.displayVersion)) {
    return null;
  }
  if (typeof raw.gitCommit !== 'string' || !BUILD_COMMIT_RE.test(raw.gitCommit)) return null;
  const expectedBuildId = formatBuildId({
    version: raw.version,
    channel: raw.channel,
    buildNumber,
    gitCommit: raw.gitCommit
  });
  if (raw.buildId !== expectedBuildId) return null;
  return {
    schema: BUILD_INFO_SCHEMA,
    version: raw.version,
    channel: raw.channel,
    localNumber,
    buildNumber,
    displayVersion: raw.displayVersion,
    gitCommit: raw.gitCommit,
    buildId: expectedBuildId
  };
}

export function readPackageVersion(repoRoot = REPO_ROOT) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    if (typeof pkg?.version === 'string' && SEMVER_RE.test(pkg.version)) {
      return pkg.version;
    }
  } catch {
    // fallback below
  }
  return '0.0.0';
}

export function computeBuildInfo({
  repoRoot = REPO_ROOT,
  env = process.env,
  version: explicitVersion,
  channel: explicitChannel,
  localNumber: explicitLocalNumber,
  buildNumber: explicitBuildNumber,
  gitCommit: explicitGitCommit
} = {}) {
  const version =
    typeof explicitVersion === 'string' && SEMVER_RE.test(explicitVersion)
      ? explicitVersion
      : readPackageVersion(repoRoot);
  const channel = normalizeBuildChannel(explicitChannel ?? env.STUDYDESK_BUILD_CHANNEL);
  const envCommit = normalizeGitCommit(explicitGitCommit ?? env.STUDYDESK_BUILD_COMMIT);
  const gitHeadCommit =
    envCommit !== 'unknown'
      ? envCommit
      : normalizeGitCommit(
          readGitShort(
            repoRoot,
            channel === 'public'
              ? ['rev-parse', '--short=8', 'HEAD^{tree}']
              : ['rev-parse', '--short=8', 'HEAD']
          )
        );
  const gitCommit =
    gitHeadCommit !== 'unknown' ? gitHeadCommit : computeSourceTreeDigest(repoRoot);

  const parsedBuildNumber =
    parseBoundedInt(explicitBuildNumber ?? env.STUDYDESK_BUILD_NUMBER, 1, 2_147_483_647) ??
    (channel === 'public'
      ? 1
      : parseBoundedInt(readGitShort(repoRoot, ['rev-list', '--count', 'HEAD']), 1, 2_147_483_647) ??
        1);

  const explicitLocal = parseBoundedInt(
    explicitLocalNumber ?? env.STUDYDESK_BUILD_LOCAL_NUMBER,
    0,
    65535
  );
  const localNumber =
    explicitLocal !== null
      ? explicitLocal
      : channel === 'local'
        ? Math.min(65535, Math.max(1, parsedBuildNumber))
        : 0;

  const displayVersion =
    channel !== 'public' && localNumber > 0 ? `${version}.${localNumber}` : version;
  const buildId = formatBuildId({
    version,
    channel,
    buildNumber: parsedBuildNumber,
    gitCommit
  });

  return {
    schema: BUILD_INFO_SCHEMA,
    version,
    channel,
    localNumber,
    buildNumber: parsedBuildNumber,
    displayVersion,
    gitCommit,
    buildId
  };
}

export function readBuildInfo(appRoot = REPO_ROOT) {
  try {
    const filePath = path.join(appRoot, BUILD_INFO_REL_PATH);
    if (!fs.existsSync(filePath)) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return validateBuildInfo(raw);
  } catch {
    return null;
  }
}

export function writeBuildInfo(repoRoot = REPO_ROOT, options = {}) {
  const info = computeBuildInfo({ repoRoot, ...options });
  const targetPath = path.join(repoRoot, BUILD_INFO_REL_PATH);
  const dir = path.dirname(targetPath);
  const tmpPath = path.join(
    dir,
    `.build-info.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  );
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(info, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, targetPath);
  } catch (error) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // best effort cleanup
    }
    throw error;
  }
  return { info, targetPath };
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.existsSync(process.argv[1]) &&
      fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
})();

if (isMain) {
  const { info } = writeBuildInfo(REPO_ROOT);
  console.log(
    `[build:info] ${info.displayVersion} (${info.buildId})`
  );
}
