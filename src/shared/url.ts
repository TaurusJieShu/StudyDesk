const TRACKING_QUERY_KEYS = new Set([
  // Bilibili navigation / referral / share noise
  'spm_id_from',
  'vd_source',
  'from_spmid',
  'from',
  'seid',
  'buvid',
  'plat_id',
  'mid',
  'share_source',
  'share_medium',
  'share_plat',
  'share_session_id',
  'share_tag',
  'share_times',
  'unique_k',
  'bbid',
  'ts',
  'up_id',
  'is_story_h5',
  'p_from',
  'msource',
  'csource',
  'danmaku',
  'dm_progress',
  // Playback seek offsets (same lesson, different timestamp)
  't',
  'start',
  'time_continue',
  'seek',
  // Generic tracking / YouTube noise
  'fbclid',
  'gclid',
  'si',
  'pp',
  'feature',
  'ab_channel',
  'ref',
  'ref_src',
  'spm',
  'scm'
]);

/**
 * Query parameters that carry authentication, signatures, or one-time tickets.
 * They are valid for opening a private source, but must never be persisted in
 * outward KB/desk metadata or diagnostics.
 */
const CREDENTIAL_QUERY_KEYS = new Set([
  'api_key',
  'api-key',
  'apikey',
  'access_key',
  'access-key',
  'access_token',
  'accesstoken',
  'auth',
  'authorization',
  'bearer',
  'cookie',
  'credential',
  'credentials',
  'expires',
  'key',
  'password',
  'passwd',
  'refresh_token',
  'secret',
  'session',
  'session_id',
  'sign',
  'signature',
  'sig',
  'ticket',
  'token',
  'x-amz-credential',
  'x-amz-security-token',
  'x-amz-signature',
  'x-goog-credential',
  'x-goog-security-token',
  'x-goog-signature'
]);

/**
 * Only these query keys are needed to identify or seek within a video. All
 * other query data is omitted from outward projections by default.
 */
const OUTWARD_VIDEO_QUERY_KEYS = new Set([
  'p',
  't',
  'start',
  'time_continue',
  'v',
  'bvid',
  'tid',
  'id',
  'cid',
  'modal_id',
  'aweme_id',
  'vid',
  'note_id',
  'photo_id',
  'photoid'
]);

function normalizedQueryKey(key: string): string {
  return key.trim().toLowerCase();
}

export function isSensitiveUrlQueryKey(key: string): boolean {
  const lower = normalizedQueryKey(key);
  if (!lower) return false;
  if (CREDENTIAL_QUERY_KEYS.has(lower)) return true;
  if (lower.startsWith('utm_')) return false;
  return /(?:^|[_-])(?:api[_-]?key|access[_-]?token|auth|authorization|bearer|cookie|credential|password|secret|session|signature|ticket|token)(?:$|[_-])/i.test(
    lower
  );
}

/**
 * Fragment-only credential keys (e.g. OAuth implicit flow `#access_token=...`
 * or `#code=...`). Kept separate from `CREDENTIAL_QUERY_KEYS` so ordinary
 * non-credential query params like `?code=CS101` are unaffected.
 */
const SENSITIVE_FRAGMENT_KEYS = new Set([
  'access-token',
  'access_token',
  'accesstoken',
  'auth-key',
  'auth_key',
  'authkey',
  'client-secret',
  'client_secret',
  'code',
  'csrf-token',
  'csrf_token',
  'id-token',
  'id_token',
  'idtoken',
  'jwt',
  'oauth-token',
  'oauth_token',
  'oauth-verifier',
  'oauth_verifier',
  'refresh-token',
  'refresh_token',
  'refreshtoken',
  'session-id',
  'session_id',
  'sessionid',
  'xsrf-token',
  'xsrf_token'
]);

function isSensitiveUrlFragmentKey(key: string): boolean {
  const lower = normalizedQueryKey(key);
  if (!lower) return false;
  return isSensitiveUrlQueryKey(lower) || SENSITIVE_FRAGMENT_KEYS.has(lower);
}

function scrubFragmentParams(rawParams: string): { changed: boolean; cleaned: string } {
  if (!rawParams || !rawParams.includes('=')) return { changed: false, cleaned: rawParams };
  const params = new URLSearchParams(rawParams);
  let changed = false;
  for (const key of [...params.keys()]) {
    if (isSensitiveUrlFragmentKey(key)) {
      params.delete(key);
      changed = true;
    }
  }
  return changed
    ? { changed: true, cleaned: params.toString() }
    : { changed: false, cleaned: rawParams };
}

function sanitizeUrlHashForText(rawHash: string): string {
  if (!rawHash || rawHash === '#' || !rawHash.startsWith('#')) return rawHash;
  if (rawHash.startsWith('#/')) {
    const body = rawHash.slice(2);
    const qIndex = body.indexOf('?');
    if (qIndex < 0) return rawHash;
    const pathPart = body.slice(0, qIndex);
    const queryPart = body.slice(qIndex + 1);
    const nestedHashIndex = queryPart.indexOf('#');
    const mainQuery = nestedHashIndex >= 0 ? queryPart.slice(0, nestedHashIndex) : queryPart;
    const nestedHash = nestedHashIndex >= 0 ? queryPart.slice(nestedHashIndex) : '';
    const scrubbedQuery = scrubFragmentParams(mainQuery);
    const scrubbedNested = nestedHash ? sanitizeUrlHashForText(nestedHash) : '';
    if (!scrubbedQuery.changed && scrubbedNested === nestedHash) return rawHash;
    return `#/${pathPart}${scrubbedQuery.cleaned ? `?${scrubbedQuery.cleaned}` : ''}${scrubbedNested}`;
  }
  const frag = rawHash.slice(1);
  if (!frag.includes('=')) return rawHash;
  const nestedHashIndex = frag.indexOf('#');
  const mainFrag = nestedHashIndex >= 0 ? frag.slice(0, nestedHashIndex) : frag;
  const nestedHash = nestedHashIndex >= 0 ? frag.slice(nestedHashIndex) : '';
  const qIndex = mainFrag.indexOf('?');
  let changed = false;
  let cleanedMain = mainFrag;
  if (qIndex >= 0) {
    const prefixPart = mainFrag.slice(0, qIndex);
    const scrubbedQuery = scrubFragmentParams(mainFrag.slice(qIndex + 1));
    if (scrubbedQuery.changed) {
      changed = true;
      cleanedMain = `${prefixPart}${scrubbedQuery.cleaned ? `?${scrubbedQuery.cleaned}` : ''}`;
    }
  } else {
    const scrubbed = scrubFragmentParams(mainFrag);
    if (scrubbed.changed) {
      changed = true;
      cleanedMain = scrubbed.cleaned;
    }
  }
  const cleanedNested = nestedHash ? sanitizeUrlHashForText(nestedHash) : '';
  if (!changed && cleanedNested === nestedHash) return rawHash;
  const combined = `${cleanedMain}${cleanedNested}`;
  return combined ? `#${combined}` : '';
}

function sanitizedHash(hash: string): string {
  if (!hash || !hash.startsWith('#/')) return '';
  const [pathPart, queryPart, ...rest] = hash.slice(2).split('?');
  const fragments = rest.length > 0 ? [queryPart, ...rest] : [queryPart];
  const params = new URLSearchParams(fragments.filter(Boolean).join('?'));
  if ([...params.keys()].some(isSensitiveUrlFragmentKey)) {
    for (const key of [...params.keys()]) {
      if (isSensitiveUrlFragmentKey(key)) params.delete(key);
    }
  }
  const query = params.toString();
  return `#/${pathPart ?? ''}${query ? `?${query}` : ''}`;
}

/**
 * Builds a safe outward URL: strips userinfo, fragments, credential query
 * parameters, and all non-video-location query parameters. Returns null for
 * file/local or malformed URLs rather than echoing a sensitive raw string.
 */
export function sanitizeOutwardUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return null;
  const normalized = normalizeCourseUrl(trimmed);
  if (!normalized) return null;
  try {
    const url = new URL(normalized);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    url.username = '';
    url.password = '';
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      const lower = normalizedQueryKey(key);
      if (isSensitiveUrlQueryKey(key) || !OUTWARD_VIDEO_QUERY_KEYS.has(lower)) {
        url.searchParams.delete(key);
      }
    }
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Endpoint URLs must not bind embedded credentials to the request URL. Any
 * userinfo, fragment, or credential-like query value is rejected outright.
 */
export function isSafeOpenAiBaseUrl(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password || parsed.hash) return false;
  for (const key of parsed.searchParams.keys()) {
    if (isSensitiveUrlQueryKey(key)) return false;
  }
  return true;
}

/** Redacts credential query and fragment values in arbitrary text without truncating it. */
export function sanitizeUrlCredentialsInText(raw: string): string {
  let text = String(raw ?? '');
  text = text.replace(/https?:\/\/[^\s"'<>]+/gi, (candidate) => {
    const trailing = /[),.;，。；）]+$/.exec(candidate)?.[0] ?? '';
    const core = trailing ? candidate.slice(0, -trailing.length) : candidate;
    try {
      const url = new URL(core);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return candidate;
      url.username = '';
      url.password = '';
      for (const key of [...url.searchParams.keys()]) {
        if (isSensitiveUrlQueryKey(key)) url.searchParams.delete(key);
      }
      if (url.hash) {
        url.hash = sanitizeUrlHashForText(url.hash);
      }
      return `${url.toString()}${trailing}`;
    } catch {
      return candidate;
    }
  });
  text = text.replace(/#([^#\s"'<>]*=[^#\s"'<>]*)/g, (match: string) => {
    const trailing = /[),.;，。；）]+$/.exec(match)?.[0] ?? '';
    const core = trailing ? match.slice(0, -trailing.length) : match;
    const cleaned = sanitizeUrlHashForText(core);
    if (cleaned === core) return match;
    return `${cleaned}${trailing}`;
  });
  text = text.replace(
    /([?&])([^=&\s"'<>]+)=([^&#\s"'<>]+)/g,
    (match: string, prefix: string, key: string) => {
      if (!isSensitiveUrlQueryKey(key)) return match;
      return `${prefix}${key}=[redacted]`;
    }
  );
  return text;
}

export function normalizeCourseUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Canonicalizes a lesson/course URL into a stable identity key for grouping cards,
 * matching VPM packs, and preventing cross-lesson state leaks.
 *
 * - Strips ephemeral referral/tracking/timestamp params (spm_id_from, vd_source, t, utm_*, etc.)
 * - Preserves episode/lesson identity params (e.g., Bilibili ?p=2, YouTube ?v=, MOOC ?tid/&cid/&id)
 * - Treats Bilibili ?p=1 as identical to the bare video URL
 * - Normalizes trailing slashes and sorts remaining query params deterministically
 * - Preserves SPA hash routes starting with `#/` (e.g., icourse163 `#/learn/content?...`)
 */
export function canonicalizeLessonUrl(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  if (/^file:\/\//i.test(trimmed)) return trimmed;

  const normalized = normalizeCourseUrl(trimmed);
  if (!normalized) return trimmed;

  try {
    const url = new URL(normalized);
    const host = url.hostname.toLowerCase();

    // Normalize youtu.be/<id> -> https://www.youtube.com/watch?v=<id>
    if (host === 'youtu.be') {
      const videoId = url.pathname.replace(/^\/+/, '').split('/')[0] ?? '';
      if (videoId) {
        return `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
      }
    }

    const isBilibili = host === 'bilibili.com' || host.endsWith('.bilibili.com');

    // Normalize pathname: collapse trailing slashes except root '/'
    let pathname = url.pathname;
    if (pathname.length > 1) {
      pathname = pathname.replace(/\/+$/, '');
    }

    const keptParams: Array<[string, string]> = [];
    for (const [key, value] of url.searchParams.entries()) {
      const lower = key.toLowerCase();
      if (lower.startsWith('utm_') || TRACKING_QUERY_KEYS.has(lower) || isSensitiveUrlQueryKey(key))
        continue;
      // On Bilibili, ?p=1 is equivalent to no p param, and ?bvid= duplicates /video/BV...
      if (isBilibili && lower === 'p' && value === '1') continue;
      if (isBilibili && lower === 'bvid' && /\/video\/BV[a-zA-Z0-9]+/i.test(pathname)) continue;
      keptParams.push([key, value]);
    }
    keptParams.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));

    const search =
      keptParams.length > 0
        ? `?${keptParams.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')}`
        : '';

    // Preserve meaningful SPA hash routes (e.g. icourse163 `#/learn/content?type=detail&id=...`),
    // but scrub credential-like values from the hash query as well.
    const hash = sanitizedHash(url.hash);

    const portPart = url.port ? `:${url.port}` : '';
    return `${url.protocol}//${host}${portPart}${pathname}${search}${hash}`;
  } catch {
    return trimmed;
  }
}

export function isSameLessonUrl(
  a: string | null | undefined,
  b: string | null | undefined
): boolean {
  const ca = canonicalizeLessonUrl(a);
  const cb = canonicalizeLessonUrl(b);
  if (!ca || !cb) return false;
  return ca === cb;
}

/**
 * Produces a concise human-readable label for a lesson card badge or dropdown entry.
 */
export function formatLessonLabel(course: string | null | undefined, courseUrl: string): string {
  const cleaned = (course ?? '')
    .replace(/_哔哩哔哩_bilibili$/i, '')
    .replace(/\s*-\s*bilibili$/i, '')
    .replace(/\s*-\s*YouTube$/i, '')
    .trim();
  if (cleaned) return cleaned.length > 34 ? `${cleaned.slice(0, 33)}…` : cleaned;
  const canonical = canonicalizeLessonUrl(courseUrl);
  if (!canonical) return '未命名课程';
  try {
    const parsed = new URL(canonical);
    const tail = `${parsed.hostname}${parsed.pathname}${parsed.search}`;
    return tail.length > 34 ? `${tail.slice(0, 33)}…` : tail;
  } catch {
    return canonical.length > 34 ? `${canonical.slice(0, 33)}…` : canonical;
  }
}
