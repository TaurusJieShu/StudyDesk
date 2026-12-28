export type WebSourceJumpPlatform = 'bilibili' | 'youtube' | 'generic';

export interface BuildWebSourceJumpOptions {
  seconds?: number;
  durationSeconds?: number;
}

export type BuildWebSourceJumpResult =
  | {
      ok: true;
      url: string;
      timestampApplied: boolean;
      platform: WebSourceJumpPlatform;
    }
  | { ok: false; error: string };

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 32 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function rawAuthorityOf(url: string): string | null {
  const match = /^[a-z][a-z0-9+.-]*:(?:\/\/)?([^/?#]*)/i.exec(url);
  return match ? (match[1] ?? '') : null;
}

function hasUserInfo(url: URL, raw: string): boolean {
  if (url.username || url.password) return true;
  const authority = rawAuthorityOf(raw);
  return authority !== null && authority.includes('@');
}

function normalizedHostname(url: URL): string {
  return url.hostname.toLowerCase().replace(/\.+$/, '');
}

function platformOf(url: URL): WebSourceJumpPlatform {
  const host = normalizedHostname(url);
  if (
    host === 'bilibili.com' ||
    host.endsWith('.bilibili.com') ||
    host === 'b23.tv' ||
    host.endsWith('.b23.tv')
  ) {
    return 'bilibili';
  }
  if (
    host === 'youtube.com' ||
    host.endsWith('.youtube.com') ||
    host === 'youtu.be' ||
    host.endsWith('.youtu.be')
  ) {
    return 'youtube';
  }
  return 'generic';
}

function normalizeSeconds(
  seconds: number | undefined,
  durationSeconds: number | undefined
): { ok: true; seconds: number | undefined; clamped: boolean } | { ok: false; error: string } {
  if (seconds === undefined) return { ok: true, seconds: undefined, clamped: false };
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
    return { ok: false, error: 'seconds 必须是有限非负数' };
  }
  let value = Math.floor(seconds);
  let clamped = false;
  if (
    typeof durationSeconds === 'number' &&
    Number.isFinite(durationSeconds) &&
    durationSeconds > 0
  ) {
    const max = Math.floor(durationSeconds);
    if (value > max) {
      value = max;
      clamped = true;
    }
  }
  return { ok: true, seconds: value, clamped };
}

/**
 * Builds a safe external browser jump URL for a web-distill task/frame.
 *
 * - Only `http:` / `https:` URLs without userinfo are accepted.
 * - Bilibili gets `t=<seconds>` (preserving `p=` and other query params).
 * - YouTube gets `t=<seconds>s`.
 * - Generic sites keep the original URL and SPA hash untouched.
 */
export function buildWebSourceJumpUrl(
  rawUrl: string,
  options?: BuildWebSourceJumpOptions
): BuildWebSourceJumpResult {
  if (typeof rawUrl !== 'string') {
    return { ok: false, error: '链接必须是字符串' };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, error: '链接不能为空' };
  if (hasControlCharacters(trimmed)) {
    return { ok: false, error: '链接包含控制字符，已拒绝' };
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, error: '链接格式无效' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: `不支持 ${url.protocol} 协议，仅允许 http/https` };
  }
  if (!url.hostname) return { ok: false, error: '链接缺少有效域名' };
  if (hasUserInfo(url, trimmed)) {
    return { ok: false, error: '链接不能包含账号或密码信息' };
  }

  const secondsResult = normalizeSeconds(options?.seconds, options?.durationSeconds);
  if (!secondsResult.ok) return secondsResult;

  const platform = platformOf(url);
  if (platform === 'generic') {
    return { ok: true, url: trimmed, timestampApplied: false, platform };
  }

  const seconds = secondsResult.seconds;
  if (seconds === undefined) {
    return { ok: true, url: url.toString(), timestampApplied: false, platform };
  }

  if (seconds > 0) {
    url.searchParams.set('t', platform === 'youtube' ? `${seconds}s` : String(seconds));
    return { ok: true, url: url.toString(), timestampApplied: true, platform };
  }

  // Explicit 0 seconds means "start from the beginning". Remove an existing
  // platform timestamp instead of appending t=0 (which some players ignore).
  url.searchParams.delete('t');
  return { ok: true, url: url.toString(), timestampApplied: false, platform };
}

/**
 * Keeps only protocol + host + pathname so credentials, query tokens and
 * fragment data never reach logs. Invalid input is replaced with a static
 * placeholder rather than echoing a potentially sensitive raw string.
 */
export function redactUrlForLog(rawUrl: string): string {
  if (typeof rawUrl !== 'string') return '[invalid-url]';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '[invalid-url]';
  try {
    const url = new URL(trimmed);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return '[invalid-url]';
  }
}
