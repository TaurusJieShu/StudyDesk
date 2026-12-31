import fs from 'node:fs';
import path from 'node:path';

export type BuildInfoChannel = 'local' | 'public' | 'dev';

export interface AppBuildInfo {
  schema: 1;
  version: string;
  channel: BuildInfoChannel;
  localNumber: number;
  buildNumber: number;
  displayVersion: string;
  gitCommit: string;
  buildId: string;
}

const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const DISPLAY_VERSION_RE = /^\d+\.\d+\.\d+(?:\.\d+)?$/;
const GIT_COMMIT_RE = /^(?:[0-9a-f]{8}|unknown)$/;
const VALID_CHANNELS: ReadonlySet<string> = new Set(['local', 'public', 'dev']);

function isBoundedInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/**
 * Validates and whitelists a parsed `dist/build-info.json` payload. Drops any
 * unexpected fields and enforces exact `buildId` consistency.
 */
export function validateAppBuildInfo(raw: unknown): AppBuildInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.schema !== 1) return null;
  if (typeof record.version !== 'string' || !SEMVER_RE.test(record.version)) return null;
  if (typeof record.channel !== 'string' || !VALID_CHANNELS.has(record.channel)) return null;
  if (!isBoundedInteger(record.localNumber, 0, 65535)) return null;
  if (!isBoundedInteger(record.buildNumber, 1, 2_147_483_647)) return null;
  if (typeof record.displayVersion !== 'string' || !DISPLAY_VERSION_RE.test(record.displayVersion)) {
    return null;
  }
  if (typeof record.gitCommit !== 'string' || !GIT_COMMIT_RE.test(record.gitCommit)) return null;
  const expectedBuildId = `${record.version}+${record.channel}.${record.buildNumber}.${record.gitCommit}`;
  if (record.buildId !== expectedBuildId) return null;
  return {
    schema: 1,
    version: record.version,
    channel: record.channel as BuildInfoChannel,
    localNumber: record.localNumber,
    buildNumber: record.buildNumber,
    displayVersion: record.displayVersion,
    gitCommit: record.gitCommit,
    buildId: expectedBuildId
  };
}

function defaultAppRoot(): string {
  if (typeof process.versions?.electron === 'string') {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const electronMod = require('electron') as {
        app?: { getAppPath?: () => string };
      };
      const electronAppPath = electronMod?.app?.getAppPath?.();
      if (typeof electronAppPath === 'string' && electronAppPath.trim()) {
        return electronAppPath.trim();
      }
    } catch {
      // fall back to relative module root
    }
  }
  return path.resolve(__dirname, '..', '..');
}

/**
 * Fault-tolerant reader for `<appPath>/dist/build-info.json`.
 * Returns `null` when missing or invalid; never throws.
 */
export function readAppBuildInfo(appPath?: string): AppBuildInfo | null {
  try {
    const root = typeof appPath === 'string' && appPath.trim() ? appPath.trim() : defaultAppRoot();
    const target = path.join(root, 'dist', 'build-info.json');
    if (!fs.existsSync(target)) return null;
    const raw: unknown = JSON.parse(fs.readFileSync(target, 'utf8'));
    return validateAppBuildInfo(raw);
  } catch {
    return null;
  }
}
