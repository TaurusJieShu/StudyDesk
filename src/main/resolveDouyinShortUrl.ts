import https from 'node:https';

/**
 * Strict whitelist expander for `https://v.douyin.com/<shortCode>` share links.
 *
 * Security invariants:
 * - Only accepts `https://v.douyin.com/<ASCII alnum/_/- shortCode>` with no userinfo or non-443 port.
 * - Stateless requests with zero Cookie / Referer / auth headers and manual redirects only.
 * - At most 3 hops, every hop constrained to the exact Douyin hostname whitelist.
 * - Uses HEAD first, falling back once to a header-only GET on 405 (response immediately destroyed).
 * - Total deadline capped at 5s.
 */

export const DOUYIN_SHORT_HOST = 'v.douyin.com';
export const DOUYIN_ALLOWED_REDIRECT_HOSTS: ReadonlySet<string> = new Set([
  'v.douyin.com',
  'www.douyin.com',
  'douyin.com',
  'www.iesdouyin.com'
]);

const SHORT_CODE_PATH_RE = /^\/([A-Za-z0-9_-]{1,64})\/?$/;
const DOUYIN_VIDEO_PATH_RE = /^\/video\/(\d{6,30})(?:\/|$)/;
const IESDOUYIN_VIDEO_PATH_RE = /^\/(?:share\/)?video\/(\d{6,30})(?:\/|$)/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_HOPS = 3;
const DEFAULT_TIMEOUT_MS = 5000;

export type ResolveDouyinShortUrlErrorCode =
  | 'SHORT_LINK_INVALID'
  | 'SHORT_LINK_BLOCKED'
  | 'SHORT_LINK_TIMEOUT'
  | 'SHORT_LINK_UNRESOLVED';

export type ResolveDouyinShortUrlResult =
  | {
      ok: true;
      canonicalUrl: string;
      videoId: string;
      hops: number;
    }
  | {
      ok: false;
      code: ResolveDouyinShortUrlErrorCode;
      error: string;
    };

export interface ShortUrlHttpResponse {
  statusCode: number;
  location: string | null;
}

export type ShortUrlRequestFn = (
  url: URL,
  method: 'HEAD' | 'GET',
  timeoutMs: number,
  signal?: AbortSignal
) => Promise<ShortUrlHttpResponse>;

export interface ResolveDouyinShortUrlOptions {
  timeoutMs?: number;
  maxHops?: number;
  requestFn?: ShortUrlRequestFn;
}

function hasControlOrBackslash(raw: string): boolean {
  if (raw.includes('\\')) return true;
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function hasEncodedSeparator(raw: string): boolean {
  return /%(?:2f|5c|00)/i.test(raw);
}

function rawAuthorityOf(raw: string): string {
  const afterScheme = raw.replace(/^https:\/\//i, '');
  const end = afterScheme.search(/[/?#\\]/);
  return end >= 0 ? afterScheme.slice(0, end) : afterScheme;
}

function validateHttpsUrlBase(raw: string): URL | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  if (hasControlOrBackslash(trimmed) || /\s/.test(trimmed)) return null;
  if (!/^https:\/\//i.test(trimmed)) return null;
  const authority = rawAuthorityOf(trimmed);
  if (!authority || authority.includes('@')) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.port !== '' && parsed.port !== '443') return null;
  if (parsed.hostname.endsWith('.')) return null;
  return parsed;
}

function parseEntryShortUrl(raw: string): URL | null {
  const parsed = validateHttpsUrlBase(raw);
  if (!parsed) return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== DOUYIN_SHORT_HOST) return null;
  if (hasEncodedSeparator(parsed.pathname)) return null;
  if (!SHORT_CODE_PATH_RE.test(parsed.pathname)) return null;
  return parsed;
}

/**
 * Pure check matching strictly `https://v.douyin.com/<shortCode>` with no
 * userinfo, non-443 port, backslash, control characters, or encoded separators.
 */
export function isDouyinShortUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  return parseEntryShortUrl(raw) !== null;
}

function extractCanonicalDouyinVideo(url: URL): {
  ok: true;
  canonicalUrl: string;
  videoId: string;
} | { ok: false; conflict: boolean } {
  const host = url.hostname.toLowerCase();
  const pathMatch =
    host === 'www.iesdouyin.com'
      ? IESDOUYIN_VIDEO_PATH_RE.exec(url.pathname)
      : host === 'www.douyin.com' || host === 'douyin.com'
        ? DOUYIN_VIDEO_PATH_RE.exec(url.pathname)
        : null;
  const pathId = pathMatch?.[1] ?? null;
  let queryId: string | null = null;
  for (const [key, value] of url.searchParams.entries()) {
    if (key.toLowerCase() === 'modal_id') {
      const trimmed = value.trim();
      if (/^\d{6,30}$/.test(trimmed)) {
        if (queryId && queryId !== trimmed) return { ok: false, conflict: true };
        queryId = trimmed;
      }
    }
  }
  if (pathId && queryId && pathId !== queryId) {
    return { ok: false, conflict: true };
  }
  if (!pathId) return { ok: false, conflict: false };
  return {
    ok: true,
    videoId: pathId,
    canonicalUrl: `https://www.douyin.com/video/${pathId}`
  };
}

function defaultRequestFn(
  url: URL,
  method: 'HEAD' | 'GET',
  timeoutMs: number,
  signal?: AbortSignal
): Promise<ShortUrlHttpResponse> {
  return new Promise<ShortUrlHttpResponse>((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
      return;
    }
    let settled = false;
    const finish = (err: Error | null, value?: ShortUrlHttpResponse): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(value!);
    };
    const req = https.request(
      {
        protocol: 'https:',
        hostname: url.hostname,
        port: 443,
        path: `${url.pathname}${url.search}`,
        method,
        agent: false,
        timeout: Math.max(100, timeoutMs),
        headers: {
          Accept: '*/*',
          'User-Agent': 'StudyDesk/0.7',
          Connection: 'close'
        }
      },
      (res) => {
        const rawLoc = res.headers.location;
        const location =
          typeof rawLoc === 'string'
            ? rawLoc
            : Array.isArray(rawLoc) && typeof rawLoc[0] === 'string'
              ? rawLoc[0]
              : null;
        const statusCode = res.statusCode ?? 0;
        // Header-only: immediately destroy response stream so no body is read or parsed.
        res.destroy();
        req.destroy();
        finish(null, { statusCode, location });
      }
    );
    const onAbort = (): void => {
      req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
    });
    req.on('error', (error) => {
      finish(error instanceof Error ? error : new Error(String(error)));
    });
    req.end();
  });
}

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; name?: unknown; message?: unknown };
  return (
    record.code === 'ETIMEDOUT' ||
    record.name === 'AbortError' ||
    (typeof record.message === 'string' && /timeout|timed out|abort/i.test(record.message))
  );
}

/**
 * Safely resolves `https://v.douyin.com/<shortCode>` to a canonical
 * `https://www.douyin.com/video/<numericId>` URL without Cookies or body scraping.
 */
export async function resolveDouyinShortUrl(
  raw: string,
  options: ResolveDouyinShortUrlOptions = {}
): Promise<ResolveDouyinShortUrlResult> {
  const entryUrl = parseEntryShortUrl(raw);
  if (!entryUrl) {
    return {
      ok: false,
      code: 'SHORT_LINK_INVALID',
      error: '仅支持无凭据、443 端口的 https://v.douyin.com/<短码> 分享短链'
    };
  }
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.min(DEFAULT_TIMEOUT_MS, Math.max(50, Math.round(options.timeoutMs)))
      : DEFAULT_TIMEOUT_MS;
  const maxHops =
    typeof options.maxHops === 'number' && Number.isSafeInteger(options.maxHops) && options.maxHops > 0
      ? Math.min(MAX_HOPS, options.maxHops)
      : MAX_HOPS;
  const requestFn = options.requestFn ?? defaultRequestFn;
  const deadline = Date.now() + timeoutMs;
  const visited = new Set<string>([entryUrl.toString()]);
  let current = entryUrl;

  for (let hop = 1; hop <= maxHops; hop += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return {
        ok: false,
        code: 'SHORT_LINK_TIMEOUT',
        error: '展开抖音短链超时，请复制视频详情页完整链接后重试'
      };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining);
    let response: ShortUrlHttpResponse;
    try {
      response = await requestFn(current, 'HEAD', remaining, controller.signal);
      if (response.statusCode === 405) {
        const retryRemaining = deadline - Date.now();
        if (retryRemaining <= 0) {
          return {
            ok: false,
            code: 'SHORT_LINK_TIMEOUT',
            error: '展开抖音短链超时，请复制视频详情页完整链接后重试'
          };
        }
        response = await requestFn(current, 'GET', retryRemaining, controller.signal);
      }
    } catch (error) {
      clearTimeout(timer);
      if (isTimeoutError(error) || Date.now() >= deadline) {
        return {
          ok: false,
          code: 'SHORT_LINK_TIMEOUT',
          error: '展开抖音短链超时，请复制视频详情页完整链接后重试'
        };
      }
      return {
        ok: false,
        code: 'SHORT_LINK_UNRESOLVED',
        error: '展开抖音短链失败，请复制视频详情页完整链接后重试'
      };
    } finally {
      clearTimeout(timer);
    }

    if (!REDIRECT_STATUSES.has(response.statusCode)) {
      return {
        ok: false,
        code: 'SHORT_LINK_UNRESOLVED',
        error: `抖音短链未返回有效重定向（HTTP ${response.statusCode}），请复制完整视频链接`
      };
    }

    const rawLocation = response.location?.trim() ?? '';
    if (!rawLocation || hasControlOrBackslash(rawLocation) || rawLocation.length > 2048) {
      return {
        ok: false,
        code: 'SHORT_LINK_BLOCKED',
        error: '抖音短链重定向目标缺失或包含非法字符'
      };
    }
    let resolvedRaw: string;
    try {
      resolvedRaw = new URL(rawLocation, current).toString();
    } catch {
      return {
        ok: false,
        code: 'SHORT_LINK_BLOCKED',
        error: '抖音短链重定向地址无效'
      };
    }
    const nextUrl = validateHttpsUrlBase(resolvedRaw);
    if (!nextUrl) {
      return {
        ok: false,
        code: 'SHORT_LINK_BLOCKED',
        error: '抖音短链重定向目标不是合法的 https:443 无凭据地址'
      };
    }
    const nextHost = nextUrl.hostname.toLowerCase();
    if (!DOUYIN_ALLOWED_REDIRECT_HOSTS.has(nextHost)) {
      return {
        ok: false,
        code: 'SHORT_LINK_BLOCKED',
        error: '抖音短链跳出了允许的域名白名单，已拒绝展开'
      };
    }
    if (hasEncodedSeparator(nextUrl.pathname)) {
      return {
        ok: false,
        code: 'SHORT_LINK_BLOCKED',
        error: '抖音短链重定向路径包含编码分隔符，已拒绝展开'
      };
    }

    const canonical = extractCanonicalDouyinVideo(nextUrl);
    if (canonical.ok) {
      return {
        ok: true,
        canonicalUrl: canonical.canonicalUrl,
        videoId: canonical.videoId,
        hops: hop
      };
    }
    if (canonical.conflict) {
      return {
        ok: false,
        code: 'SHORT_LINK_BLOCKED',
        error: '抖音短链目标包含冲突的视频 ID，已拒绝展开'
      };
    }

    const normalizedNext = nextUrl.toString();
    if (visited.has(normalizedNext)) {
      return {
        ok: false,
        code: 'SHORT_LINK_BLOCKED',
        error: '检测到抖音短链循环重定向，已拒绝展开'
      };
    }
    visited.add(normalizedNext);
    current = nextUrl;
  }

  return {
    ok: false,
    code: 'SHORT_LINK_BLOCKED',
    error: `抖音短链超过最大 ${maxHops} 次重定向限制，已拒绝展开`
  };
}
