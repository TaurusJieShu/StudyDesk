const SENSITIVE_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'access_key',
  'access-key',
  'auth',
  'auth_key',
  'auth-key',
  'authorization',
  'auth_token',
  'bearer',
  'api_key',
  'apikey',
  'api-key',
  'cookie',
  'credential',
  'credentials',
  'key',
  'secret',
  'client_secret',
  'refresh_token',
  'refresh-token',
  'id_token',
  'id-token',
  'idtoken',
  'oauth_token',
  'oauth-token',
  'csrf_token',
  'csrf-token',
  'xsrf_token',
  'xsrf-token',
  'jwt',
  'session',
  'session_id',
  'sign',
  'signature',
  'sig',
  'ticket',
  'password',
  'passwd',
  'expires',
  'expiry',
  'exp',
  'policy',
  'x-amz-signature',
  'x-amz-credential',
  'x-amz-security-token',
  'x-goog-signature',
  'x-goog-credential'
]);

const SENSITIVE_KEY_PATTERN =
  '(?:token|access[_-]?token|access[_-]?key|id[_-]?token|idtoken|oauth[_-]?token|csrf[_-]?token|xsrf[_-]?token|jwt|auth(?:[_-]?key|[_-]?token|orization)?|bearer|api[_-]?key|apikey|cookie|credentials?|key|secret|client_secret|refresh[_-]?token|session(?:_id)?|sign|signature|sig|ticket|password|passwd|expires|expiry|exp|policy|x-amz-(?:signature|credential|security-token)|x-goog-(?:signature|credential))';

const SENSITIVE_QUERY_RE = new RegExp(`[?&#]${SENSITIVE_KEY_PATTERN}=`, 'i');

/** Matches key=value for credential keys whether preceded by ?/&/# or whitespace/start. */
const SENSITIVE_ASSIGNMENT_RE = new RegExp(
  `(?:^|[?&#\\s,，;；"'\\\`（(：:])${SENSITIVE_KEY_PATTERN}\\s*=\\s*[^\\s"'\\\`<>&#，。；,;)]*`,
  'gi'
);

/** Removes any residual sensitive key=value pairs (or bare ?token= tails). */
function stripSensitiveAssignments(text: string): string {
  let prev = '';
  let next = text;
  for (let i = 0; i < 4 && next !== prev; i += 1) {
    prev = next;
    next = next.replace(SENSITIVE_ASSIGNMENT_RE, ' ');
  }
  return next;
}

const URL_WITH_QUERY_RE =
  /(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?\/[^\s"'<>]*\?[^\s"'<>]*/gi;

const SENSITIVE_QUERY_KEYS_LOWER = new Set(SENSITIVE_QUERY_KEYS);

export function isSensitiveQueryKey(key: string): boolean {
  const normalized = typeof key === 'string' ? key.trim().toLowerCase() : '';
  if (!normalized) return false;
  return SENSITIVE_QUERY_KEYS.has(normalized);
}

export function hasSensitiveUrlQuery(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const url = new URL(trimmed);
    for (const key of url.searchParams.keys()) {
      if (isSensitiveQueryKey(key)) return true;
    }
  } catch {
    // Fall through to the raw pattern for malformed/partial URLs.
  }
  return SENSITIVE_QUERY_RE.test(trimmed);
}

/**
 * Host-only inspection shared by source parsing and display-title guards.
 * Returns null for malformed input. Loopback, link-local, RFC1918, CGNAT and
 * IPv6 local/ULA addresses are rejected; normal public hosts return false.
 */
export function isPrivateOrLocalHost(rawHost: unknown): boolean {
  const raw = typeof rawHost === 'string' ? rawHost.trim().toLowerCase() : '';
  const normalized = raw.replace(/^\[/, '').replace(/\]$/, '').replace(/\.+$/, '');
  if (!normalized) return true;
  if (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized === '0.0.0.0' ||
    normalized === '::' ||
    normalized === '::1'
  ) {
    return true;
  }
  const ipv4 = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
  if (ipv4.test(normalized)) {
    const [a, b] = normalized.split('.').map((part) => Number(part));
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b !== undefined && b >= 64 && b <= 127) return true;
    return false;
  }
  if (normalized.includes(':')) {
    if (/^fe80:/i.test(normalized)) return true;
    if (/^f[cd][0-9a-f]{0,2}:/i.test(normalized)) return true;
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(normalized);
    if (mapped) {
      const hi = Number.parseInt(mapped[1] ?? '0', 16);
      const lo = Number.parseInt(mapped[2] ?? '0', 16);
      const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isPrivateOrLocalHost(v4);
    }
  }
  return false;
}

/** True when a string contains any query key that commonly carries credentials. */
export function containsSensitiveQueryText(text: unknown): boolean {
  const raw = typeof text === 'string' ? text : '';
  if (!raw) return false;
  try {
    const url = new URL(raw);
    for (const key of url.searchParams.keys()) {
      if (SENSITIVE_QUERY_KEYS_LOWER.has(key.trim().toLowerCase())) return true;
    }
  } catch {
    // fall through to raw scan
  }
  return SENSITIVE_QUERY_RE.test(raw);
}

/**
 * Safe display label for a URL: protocol host + pathname only. Query strings,
 * fragments and credentials can never be folded into a course title or ASR
 * prompt through this helper.
 */
export function safeUrlDisplayLabel(rawUrl: unknown, maxLength = 34): string {
  const raw = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!raw) return '';
  try {
    const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
    const url = new URL(normalized);
    const host = url.hostname.toLowerCase().replace(/\.+$/, '');
    if (!host) return '链接';
    const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : '';
    const cleanPath = stripSensitiveAssignments(pathname).replace(/\s+/g, '');
    const label = `${host}${cleanPath}`;
    return label.length > maxLength ? `${label.slice(0, Math.max(1, maxLength - 1))}…` : label;
  } catch {
    return '链接';
  }
}

/**
 * Removes credential-bearing query strings from a URL-ish display title and
 * turns raw URLs into a safe host/path label.
 */
export function sanitizeSourceDisplayTitle(rawTitle: unknown, fallbackUrl?: string): string {
  let text = typeof rawTitle === 'string' ? rawTitle.trim() : '';
  if (!text) return fallbackUrl ? safeUrlDisplayLabel(fallbackUrl) : '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) || /^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[:/?#]|$)/i.test(text)) {
    return safeUrlDisplayLabel(text);
  }
  text = text.replace(/https?:\/\/[^\s"'<>]+/gi, (match) => safeUrlDisplayLabel(match));
  text = text.replace(URL_WITH_QUERY_RE, (match) => match.split(/[?#]/, 1)[0] ?? match);
  text = stripSensitiveAssignments(text);
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Defense-in-depth for ASR prompts: any URL-like token is reduced to host/path
 * and every known credential query key is redacted even when it appears as a
 * bare fragment (e.g. legacy task.course values).
 */
export function sanitizeAsrCourseText(course: unknown): string {
  if (typeof course !== 'string' || !course.trim()) return '';
  let text = course;
  text = text.replace(/https?:\/\/[^\s"'<>]+/gi, (match) => safeUrlDisplayLabel(match, 120));
  text = text.replace(URL_WITH_QUERY_RE, (match) => match.split(/[?#]/, 1)[0] ?? match);
  text = stripSensitiveAssignments(text);
  return text.replace(/\s+/g, ' ').trim();
}

/** Log-safe text: strips entire URLs, userinfo, and credential assignments. */
export function redactUrlsForLog(text: unknown): string {
  const raw = typeof text === 'string' ? text : String(text ?? '');
  return stripSensitiveAssignments(
    raw
      .replace(/https?:\/\/[^\s"'<>]+/gi, '[url]')
      .replace(/\/\/[^\s/@"'<>:]+:[^\s/@"'<>]+@/g, '//[redacted]@')
      .replace(
        /(?<![A-Za-z0-9_])[^\s/:@"'<>]+:[^\s/@"'<>]+@(?=[A-Za-z0-9.-]+\.[A-Za-z]{2,}|localhost|\[)/gi,
        '[redacted]@'
      )
  );
}
