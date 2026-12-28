import { normalizeSensitivity } from './frameDiff.js';

export const DEFAULT_RECEIVER_URL = 'http://127.0.0.1:47821';
export const SETTINGS_STORAGE_KEY = 'sd_settings';
export const DISTILL_INTERVAL_MIN = 3;
export const DISTILL_INTERVAL_MAX = 120;
export const DISTILL_INTERVAL_DEFAULT = 6;
export const RECEIVER_ORIGIN_TOKEN_ERROR = '接收端地址/端口已变更，请重新粘贴该端口对应的本地令牌';

export const DEFAULT_DISTILL_SETTINGS = Object.freeze({
  syncAudioWithDistill: true,
  smartFrameDedup: true,
  autoPromoteOnStop: true,
  dedupSensitivity: 'medium',
  autoIntervalSeconds: DISTILL_INTERVAL_DEFAULT
});

export function clampAutoIntervalSeconds(value, fallback = DISTILL_INTERVAL_DEFAULT) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(DISTILL_INTERVAL_MIN, Math.min(DISTILL_INTERVAL_MAX, Math.round(numeric)));
}

/** Normalize persisted distill capture preferences (pure, safe for mocks). */
export function normalizeDistillSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    syncAudioWithDistill:
      typeof source.syncAudioWithDistill === 'boolean'
        ? source.syncAudioWithDistill
        : DEFAULT_DISTILL_SETTINGS.syncAudioWithDistill,
    smartFrameDedup:
      typeof source.smartFrameDedup === 'boolean'
        ? source.smartFrameDedup
        : DEFAULT_DISTILL_SETTINGS.smartFrameDedup,
    autoPromoteOnStop:
      typeof source.autoPromoteOnStop === 'boolean'
        ? source.autoPromoteOnStop
        : DEFAULT_DISTILL_SETTINGS.autoPromoteOnStop,
    dedupSensitivity: normalizeSensitivity(source.dedupSensitivity),
    autoIntervalSeconds: clampAutoIntervalSeconds(source.autoIntervalSeconds)
  };
}

export function validateReceiverUrl(raw) {
  const input = String(raw ?? '')
    .trim()
    .replace(/\/+$/, '');
  if (!input) return { ok: false, value: '', error: '请填写本机接收端地址' };
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    return { ok: false, value: '', error: '地址格式不正确，例如 http://127.0.0.1:47821' };
  }
  if (parsed.protocol !== 'http:') {
    return { ok: false, value: '', error: '仅支持本机 http:// 地址（127.0.0.1 或 localhost）' };
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    return {
      ok: false,
      value: '',
      error: '仅允许 127.0.0.1 或 localhost（扩展只申请了本机 host 权限）'
    };
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { ok: false, value: '', error: '地址里不要带账号、参数或锚点' };
  }
  if (!parsed.port) {
    return { ok: false, value: '', error: '请带上端口，例如 http://127.0.0.1:47821' };
  }
  if (parsed.pathname && parsed.pathname !== '/') {
    return { ok: false, value: '', error: '地址只需到端口，例如 http://127.0.0.1:47821' };
  }
  return { ok: true, value: `http://${parsed.hostname}:${parsed.port}`, error: '' };
}

/**
 * P2-3: canonical origin (`protocol//host:port`) of a loopback receiver URL.
 * Returns '' for anything validateReceiverUrl rejects, so callers can tell
 * "same origin" from "invalid input" without guessing.
 */
export function normalizeReceiverOrigin(raw) {
  const check = validateReceiverUrl(raw);
  if (!check.ok) return '';
  try {
    const parsed = new URL(check.value);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '';
  }
}

async function readStoredSettings() {
  let stored = null;
  try {
    const raw = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
    stored =
      raw && typeof raw[SETTINGS_STORAGE_KEY] === 'object' ? raw[SETTINGS_STORAGE_KEY] : null;
  } catch {
    stored = null;
  }
  return stored;
}

function buildSettings(stored) {
  const source = stored && typeof stored === 'object' ? stored : {};
  const urlCheck = validateReceiverUrl(
    source.receiverUrl ? source.receiverUrl : DEFAULT_RECEIVER_URL
  );
  return {
    receiverUrl: urlCheck.ok ? urlCheck.value : DEFAULT_RECEIVER_URL,
    token: typeof source.token === 'string' ? source.token : '',
    ...normalizeDistillSettings(source)
  };
}

export async function loadSettings() {
  return buildSettings(await readStoredSettings());
}

/**
 * Merge a partial patch into the stored settings. Connection fields
 * (`receiverUrl` / `token`) and distill preferences can be saved independently
 * without clobbering each other.
 */
export async function saveSettings(patch = {}) {
  const stored = await readStoredSettings();
  const incoming = patch && typeof patch === 'object' ? patch : {};
  const merged = { ...(stored || {}), ...incoming };
  const mergedUrl =
    merged.receiverUrl === undefined || merged.receiverUrl === null
      ? DEFAULT_RECEIVER_URL
      : merged.receiverUrl;
  const urlCheck = validateReceiverUrl(mergedUrl);
  if (!urlCheck.ok) return { ok: false, error: urlCheck.error };

  // P2-3: a token is bound to the receiver port that issued it. Switching the
  // loopback origin (e.g. 47821 -> 47999) must never silently reuse the old
  // port's token: require the user to paste the new port's token explicitly.
  const storedUrlCheck = validateReceiverUrl(
    stored && stored.receiverUrl ? stored.receiverUrl : DEFAULT_RECEIVER_URL
  );
  const storedToken = stored && typeof stored.token === 'string' ? stored.token.trim() : '';
  const originChanged =
    storedUrlCheck.ok &&
    normalizeReceiverOrigin(storedUrlCheck.value) !== normalizeReceiverOrigin(urlCheck.value);
  const tokenProvided =
    Object.prototype.hasOwnProperty.call(incoming, 'token') &&
    typeof incoming.token === 'string' &&
    incoming.token.trim().length > 0;
  if (originChanged && storedToken && !tokenProvided) {
    return {
      ok: false,
      code: 'token_required_for_new_origin',
      error: RECEIVER_ORIGIN_TOKEN_ERROR
    };
  }

  const next = {
    receiverUrl: urlCheck.value,
    token: typeof merged.token === 'string' ? merged.token.trim() : '',
    ...normalizeDistillSettings(merged)
  };
  try {
    await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: next });
  } catch (error) {
    return { ok: false, error: `保存失败：${(error && error.message) || String(error)}` };
  }
  return { ok: true, settings: next };
}
