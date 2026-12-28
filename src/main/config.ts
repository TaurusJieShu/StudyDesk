import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface AppConfig {
  vaultPath?: string;
  lastCourseUrl?: string;
  receiverToken?: string;
  receiverUrl?: string;
  transcriber?: string;
  whisperCliPath?: string;
  whisperModelPath?: string;
  /** Shell renderer UI zoom factor (0.75 - 1.6, default 1). */
  uiZoomFactor?: number;
  /** Embedded course webpage zoom factor (0.5 - 2.5, default 1). */
  courseZoomFactor?: number;
}

export const UI_ZOOM_MIN = 0.75;
export const UI_ZOOM_MAX = 1.6;
export const COURSE_ZOOM_MIN = 0.5;
export const COURSE_ZOOM_MAX = 2.5;

function clampZoomFactor(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const clamped = Math.min(max, Math.max(min, value));
  return Math.round(clamped * 100) / 100;
}

export function configPath(userDataDir: string): string {
  return path.join(userDataDir, 'config.json');
}

function sanitizeConfigDocument(parsed: unknown): AppConfig | null {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const config: AppConfig = {};
  if (typeof record.vaultPath === 'string' && record.vaultPath.trim()) {
    config.vaultPath = record.vaultPath.trim();
  }
  if (typeof record.lastCourseUrl === 'string' && record.lastCourseUrl.trim()) {
    config.lastCourseUrl = record.lastCourseUrl.trim();
  }
  if (typeof record.receiverToken === 'string' && record.receiverToken.trim()) {
    config.receiverToken = record.receiverToken.trim();
  }
  if (typeof record.receiverUrl === 'string' && record.receiverUrl.trim()) {
    config.receiverUrl = record.receiverUrl.trim();
  }
  if (typeof record.transcriber === 'string' && record.transcriber.trim()) {
    config.transcriber = record.transcriber.trim();
  }
  if (typeof record.whisperCliPath === 'string' && record.whisperCliPath.trim()) {
    config.whisperCliPath = record.whisperCliPath.trim();
  }
  if (typeof record.whisperModelPath === 'string' && record.whisperModelPath.trim()) {
    config.whisperModelPath = record.whisperModelPath.trim();
  }
  const uiZoomFactor = clampZoomFactor(record.uiZoomFactor, UI_ZOOM_MIN, UI_ZOOM_MAX);
  if (uiZoomFactor !== undefined) config.uiZoomFactor = uiZoomFactor;
  const courseZoomFactor = clampZoomFactor(
    record.courseZoomFactor,
    COURSE_ZOOM_MIN,
    COURSE_ZOOM_MAX
  );
  if (courseZoomFactor !== undefined) config.courseZoomFactor = courseZoomFactor;
  return config;
}

function trimConfig(next: AppConfig): AppConfig {
  const trimmed: AppConfig = {};
  if (next.vaultPath) trimmed.vaultPath = next.vaultPath;
  if (next.lastCourseUrl) trimmed.lastCourseUrl = next.lastCourseUrl;
  if (next.receiverToken) trimmed.receiverToken = next.receiverToken;
  if (next.receiverUrl) trimmed.receiverUrl = next.receiverUrl;
  if (next.transcriber) trimmed.transcriber = next.transcriber;
  if (next.whisperCliPath) trimmed.whisperCliPath = next.whisperCliPath;
  if (next.whisperModelPath) trimmed.whisperModelPath = next.whisperModelPath;
  const uiZoomFactor = clampZoomFactor(next.uiZoomFactor, UI_ZOOM_MIN, UI_ZOOM_MAX);
  if (uiZoomFactor !== undefined) trimmed.uiZoomFactor = uiZoomFactor;
  const courseZoomFactor = clampZoomFactor(next.courseZoomFactor, COURSE_ZOOM_MIN, COURSE_ZOOM_MAX);
  if (courseZoomFactor !== undefined) trimmed.courseZoomFactor = courseZoomFactor;
  return trimmed;
}

export interface ConfigSaveResult {
  ok: boolean;
  config: AppConfig;
  persisted: boolean;
  error?: string;
  backupPath?: string | null;
  warning?: string;
}

export interface ConfigLoadResult {
  config: AppConfig;
  corrupted?: boolean;
  backupPath?: string | null;
  warning?: string | null;
}

function corruptBackupPrefix(target: string): string {
  return `${path.basename(target)}.corrupt.`;
}

function timestampSlug(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function ensureCorruptBackup(target: string, raw: Buffer): string | null {
  const dir = path.dirname(target);
  const prefix = corruptBackupPrefix(target);
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(prefix) || !name.endsWith('.bak')) continue;
      try {
        const candidate = path.join(dir, name);
        const existing = fs.readFileSync(candidate);
        if (existing.equals(raw)) return candidate;
      } catch {
        // ignore unreadable backup candidates
      }
    }
  } catch {
    // directory may not exist yet
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const suffix = attempt === 0 ? '' : `-${crypto.randomBytes(2).toString('hex')}`;
    const candidate = path.join(dir, `${prefix}${timestampSlug()}${suffix}.bak`);
    try {
      fs.writeFileSync(candidate, raw, { flag: 'wx', mode: 0o600 });
      try {
        fs.chmodSync(candidate, 0o600);
      } catch {
        // best effort
      }
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      return null;
    }
  }
  return null;
}

function atomicWriteConfig(target: string, config: AppConfig): void {
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const content = `${JSON.stringify(config, null, 2)}\n`;
  let temp = '';
  for (let attempt = 0; attempt < 5; attempt += 1) {
    temp = path.join(
      dir,
      `.${path.basename(target)}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
    );
    try {
      // config.json holds the local pairing token: private (0600) temp file,
      // chmod after the atomic rename as a guard against inherited modes.
      const fd = fs.openSync(temp, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, content, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temp, target);
      try {
        fs.chmodSync(target, 0o600);
      } catch {
        // best effort (not supported on Windows)
      }
      return;
    } catch (error) {
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        // best effort
      }
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && attempt < 4) continue;
      throw error;
    }
  }
  throw new Error(`无法写入配置文件：${target}`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function loadConfigSafe(userDataDir: string): ConfigLoadResult {
  const target = configPath(userDataDir);
  let raw: string;
  try {
    raw = fs.readFileSync(target, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { config: {}, corrupted: false, backupPath: null, warning: null };
    }
    return {
      config: {},
      corrupted: true,
      backupPath: null,
      warning: `读取 config.json 失败（${errorMessage(error)}），已阻止覆盖原文件`
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (error) {
    const backupPath = ensureCorruptBackup(target, Buffer.from(raw, 'utf8'));
    return {
      config: {},
      corrupted: true,
      backupPath,
      warning: `config.json 解析失败（${errorMessage(error)}）；${
        backupPath ? `已保留坏文件副本：${backupPath}` : '备份失败'
      }，未自动覆盖原文件`
    };
  }
  const config = sanitizeConfigDocument(parsed);
  if (!config) {
    const backupPath = ensureCorruptBackup(target, Buffer.from(raw, 'utf8'));
    return {
      config: {},
      corrupted: true,
      backupPath,
      warning: `config.json 不是有效的配置对象；${
        backupPath ? `已保留坏文件副本：${backupPath}` : '备份失败'
      }，未自动覆盖原文件`
    };
  }
  return { config, corrupted: false, backupPath: null, warning: null };
}

export function saveConfigSafe(userDataDir: string, patch: Partial<AppConfig>): ConfigSaveResult {
  const loaded = loadConfigSafe(userDataDir);
  if (loaded.corrupted) {
    return {
      ok: false,
      config: trimConfig({ ...patch }),
      persisted: false,
      error: loaded.warning ?? 'config.json 已损坏，拒绝覆盖原文件',
      backupPath: loaded.backupPath ?? null,
      warning: loaded.warning ?? undefined
    };
  }
  const next = trimConfig({ ...loaded.config, ...patch });
  try {
    atomicWriteConfig(configPath(userDataDir), next);
    return { ok: true, config: next, persisted: true };
  } catch (error) {
    return {
      ok: false,
      config: next,
      persisted: false,
      error: `写入 config.json 失败：${errorMessage(error)}`
    };
  }
}

export function loadConfig(userDataDir: string): AppConfig {
  return loadConfigSafe(userDataDir).config;
}

export function saveConfig(userDataDir: string, patch: Partial<AppConfig>): AppConfig {
  return saveConfigSafe(userDataDir, patch).config;
}

export interface RotateReceiverTokenResult {
  ok: boolean;
  token?: string;
  error?: string;
}

/**
 * Rotates the local extension pairing token: generates 18 random bytes (36 hex
 * chars), persists them atomically to config.json with 0600 permissions and
 * returns the new token. Existing unrelated settings are preserved; a corrupt
 * config is never overwritten.
 */
export function rotateReceiverToken(userDataDir: string): RotateReceiverTokenResult {
  const token = crypto.randomBytes(18).toString('hex');
  const saved = saveConfigSafe(userDataDir, { receiverToken: token });
  if (!saved.ok || !saved.persisted) {
    return {
      ok: false,
      error: saved.error ?? saved.warning ?? '写入新的本机配对令牌失败'
    };
  }
  return { ok: true, token };
}
