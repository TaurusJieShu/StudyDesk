export const REGION_IMAGE_MAX_AGE_MS = 5 * 60 * 1000;

const TRACKING_PARAM_KEYS = new Set([
  // Bilibili navigation / referral / share noise
  'spm_id_from',
  'vd_source',
  'from_spmid',
  'share_from',
  'from',
  'seid',
  'buvid',
  'buvid3',
  'buvid4',
  'buvid_fp',
  'b_lsid',
  'b_nut',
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
  'trackid',
  'web_location',
  'w_rid',
  'wts',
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

const TRACKING_PARAM_PATTERN = /^utm_/i;

/**
 * Canonical lesson URL used to decide whether an auto-capture session or a
 * cached screenshot belongs to the same lesson (E02 / E11). Drops hash,
 * tracking / seek params, Bilibili `p=1` noise and trailing slashes; keeps
 * meaningful query params (e.g. bilibili `p`, youtube `v`) and `#/` SPA
 * routes so different lessons never collide.
 */
export function normalizeLessonUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    const host = url.hostname.toLowerCase();
    if (host === 'youtu.be') {
      const videoId = url.pathname.replace(/^\/+/, '').split('/')[0] || '';
      if (videoId) return `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
    }
    const isBilibili = host === 'bilibili.com' || host.endsWith('.bilibili.com');
    let pathname = url.pathname || '/';
    if (pathname.length > 1) pathname = pathname.replace(/\/+$/, '') || '/';
    const kept = [];
    for (const [key, value] of url.searchParams.entries()) {
      const lower = key.toLowerCase();
      if (TRACKING_PARAM_PATTERN.test(lower) || TRACKING_PARAM_KEYS.has(lower)) continue;
      if (isBilibili && lower === 'p' && value === '1') continue;
      if (isBilibili && lower === 'bvid' && /\/video\/BV[a-zA-Z0-9]+/i.test(pathname)) continue;
      kept.push([key, value]);
    }
    kept.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    const search =
      kept.length > 0
        ? `?${kept.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&')}`
        : '';
    const hash = url.hash.startsWith('#/') ? url.hash : '';
    const port = url.port ? `:${url.port}` : '';
    return `${url.protocol}//${host}${port}${pathname}${search}${hash}`;
  } catch {
    return '';
  }
}

export function sameLessonUrl(a, b) {
  const left = normalizeLessonUrl(a);
  const right = normalizeLessonUrl(b);
  return Boolean(left && right && left === right);
}

const BILIBILI_NON_LESSON_HOSTS = new Set([
  'space.bilibili.com',
  'search.bilibili.com',
  'message.bilibili.com',
  'account.bilibili.com'
]);
const BILIBILI_NON_LESSON_PATHS = [
  /^\/(account|search|space|history|watchlater|feed|dynamic|message)(\/|$)/i
];
const YOUTUBE_NON_LESSON_PATHS = [/^\/(results|feed)(\/|$)/i];

/**
 * P1-6 (round 2): permissive blacklist — only explicitly known non-video pages
 * are rejected (built-in pages and known platform home/search/space pages).
 * Unknown hosts/paths, embedded players and arbitrary course routes stay
 * allowed by default so real lessons are never killed by a path heuristic.
 */
export function isLikelyLessonPageUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  const pathname = url.pathname || '/';
  if (host === 'youtu.be') {
    return pathname.replace(/^\/+/, '').length > 0;
  }
  if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
    const isBareHome = pathname === '/' || pathname === '';
    if (isBareHome) return false;
    return !YOUTUBE_NON_LESSON_PATHS.some((pattern) => pattern.test(pathname));
  }
  if (host === 'bilibili.com' || host.endsWith('.bilibili.com')) {
    if (BILIBILI_NON_LESSON_HOSTS.has(host)) return false;
    const isBareHome = pathname === '/' || pathname === '';
    if (isBareHome) return false;
    return !BILIBILI_NON_LESSON_PATHS.some((pattern) => pattern.test(pathname));
  }
  if (host === 'icourse163.org' || host.endsWith('.icourse163.org')) {
    const isBareHome = pathname === '/' || pathname === '';
    if (!isBareHome) return true;
    // P2 (round 3 #6): allow the MOOC root + SPA hash lesson route while still
    // rejecting the bare homepage.
    return url.hash.startsWith('#/') && /#\/learn\//i.test(url.hash);
  }
  // Unknown domains/routes (localhost course pages, school.example/user/...,
  // player.bilibili.com/player.html, /course/X, etc.) are allowed by default.
  return true;
}

/**
 * E02: a cached region screenshot may only be reused for a recording when it
 * comes from the SAME tab, the SAME canonical lesson URL, and is fresh.
 * Matching by origin alone is explicitly forbidden (same site, different course).
 */
export function regionImageFresh({
  entry,
  tabId,
  pageUrl,
  now = Date.now(),
  maxAgeMs = REGION_IMAGE_MAX_AGE_MS
}) {
  if (!entry || typeof entry !== 'object') return false;
  if (typeof entry.image !== 'string' || !entry.image.startsWith('data:image/')) return false;
  if (typeof entry.ts !== 'number' || !Number.isFinite(entry.ts)) return false;
  if (now - entry.ts > maxAgeMs || entry.ts - now > 60_000) return false;
  if (entry.tabId === undefined || entry.tabId === null) return false;
  if (Number(entry.tabId) !== Number(tabId)) return false;
  return sameLessonUrl(entry.url, pageUrl);
}
