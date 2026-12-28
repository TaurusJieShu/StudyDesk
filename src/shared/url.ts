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
      if (lower.startsWith('utm_') || TRACKING_QUERY_KEYS.has(lower)) continue;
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

    // Preserve meaningful SPA hash routes (e.g. icourse163 `#/learn/content?type=detail&id=...`)
    const hash = url.hash.startsWith('#/') ? url.hash : '';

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
