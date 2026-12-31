import { canonicalizeLessonUrl } from './url';

export type MediaPlatform =
  'douyin' | 'xiaohongshu' | 'kuaishou' | 'tiktok' | 'youtube' | 'bilibili' | 'generic';

export interface PlatformVideoInfo {
  platform: MediaPlatform;
  videoId: string | null;
  singleVideoUrl: string | null;
  isFeedEntry: boolean;
}

/**
 * Cross-URL / same-URL media identity captured from a page probe.
 * Every field is optional-safe so legacy tasks and older probes keep working.
 */
export interface MediaIdentity {
  platform: MediaPlatform;
  /** True when the current page is a feed entry without a single-video URL. */
  isFeedEntry: boolean;
  videoId: string | null;
  singleVideoUrl: string | null;
  title: string | null;
  author: string | null;
  /** Monotonic generation for one `<video>` element (changes on source/duration swap). */
  elementGeneration: number;
  src: string | null;
  durationSeconds: number | null;
  ended: boolean;
  /** Stable ID when videoId is known; otherwise a session-scoped element token. */
  mediaKey: string;
  stable: boolean;
  videoToken?: string;
  visibleFraction?: number;
  pageUrl?: string;
  anchorSeconds?: number | null;
  paused?: boolean;
  titleSource?: string;
  titleOwnerId?: string;
  titleVerified?: boolean;
  observedDomVideoId?: string;
  identityConflict?: boolean;
}

export type MediaIdentityLike = Partial<MediaIdentity>;

export type DurationJumpKind = 'switch' | 'live_growth' | 'metadata' | 'none';

export type MediaSwitchReason =
  | 'same'
  | 'video_id'
  | 'single_video_url'
  | 'url'
  | 'media_key'
  | 'duration_jump'
  | 'ended_restart'
  | 'loop'
  | 'live_growth'
  | 'metadata'
  | 'none';

export interface MediaSwitchDecision {
  switch: boolean;
  reason: MediaSwitchReason;
  requiresConfirmation: boolean;
}

const GENERIC_TITLE_EXACT = [
  '抖音',
  '抖音精选',
  '抖音电脑版',
  '抖音精选电脑版',
  '抖音短视频',
  '记录美好生活',
  '打开抖音',
  '登录',
  '首页',
  '小红书',
  '快手',
  'tiktok',
  'douyin',
  'youtube',
  'bilibili',
  '哔哩哔哩'
];

const GENERIC_TITLE_PHRASES = [
  '抖音旗下优质视频平台',
  '记录美好生活',
  '抖音精选电脑版',
  '抖音电脑版',
  '打开抖音',
  '抖音短视频'
];

const UI_CONTROL_LABELS = new Set([
  '播放',
  '暂停',
  '全屏',
  '退出全屏',
  '更多',
  '收藏',
  '分享',
  '评论',
  '点赞',
  '关注',
  '已关注',
  '静音',
  '取消静音',
  '画中画',
  '下载',
  '举报'
]);

function cleanRawTitle(value: unknown): string {
  if (typeof value !== 'string') return '';
  const printable = Array.from(value)
    .filter((char) => {
      const code = char.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
    .join('');
  return printable.replace(/\s+/g, ' ').trim();
}

export function isGenericPlatformTitle(value: string | null | undefined): boolean {
  const raw = cleanRawTitle(value);
  if (!raw) return true;
  const normalized = raw.normalize('NFKC').toLowerCase();
  if (GENERIC_TITLE_EXACT.includes(normalized)) return true;
  for (const phrase of GENERIC_TITLE_PHRASES) {
    if (normalized.includes(phrase.toLowerCase())) return true;
  }
  return /^(抖音精选|抖音电脑版|抖音旗下|记录美好生活|打开抖音).*?(电脑版|优质视频平台|短视频|记录美好生活)?$/i.test(
    normalized
  );
}

export function normalizeMediaTitle(
  value: string | null | undefined,
  maxLength = 90
): string | null {
  let raw = cleanRawTitle(value);
  if (!raw) return null;
  raw = raw
    .replace(/\s*[-–—|·]\s*抖音(?:精选|短视频|电脑版)?.*$/i, '')
    .replace(/\s*[-–—|·]\s*(小红书|快手|TikTok|YouTube|哔哩哔哩).*$/i, '')
    .trim();
  if (!raw || UI_CONTROL_LABELS.has(raw)) return null;
  if (isGenericPlatformTitle(raw)) return null;
  if (raw.length < 2) return null;
  return raw.slice(0, Math.max(1, maxLength));
}

function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw.trim());
  } catch {
    return null;
  }
}

function normalizedHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^(www|m|mobile)\./, '');
}

function cleanVideoId(value: string | null | undefined): string | null {
  const raw = (value ?? '').trim();
  if (!raw) return null;
  if (!/^[A-Za-z0-9_-]{1,80}(?:#p\d{1,5})?$/.test(raw)) return null;
  return raw;
}

function firstQuery(url: URL, names: readonly string[]): string | null {
  for (const name of names) {
    const value = cleanVideoId(url.searchParams.get(name));
    if (value) return value;
  }
  return null;
}

function pathMatch(pathname: string, expressions: readonly RegExp[]): string | null {
  for (const expression of expressions) {
    const match = expression.exec(pathname);
    const value = cleanVideoId(match?.[1]);
    if (value) return value;
  }
  return null;
}

function hasPathPrefix(pathname: string, prefixes: readonly string[]): boolean {
  const normalized = pathname.replace(/\/+$/, '') || '/';
  return prefixes.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`));
}

export function platformVideoIdFromUrl(rawUrl: string): PlatformVideoInfo {
  const url = parseUrl(rawUrl);
  if (!url) {
    return { platform: 'generic', videoId: null, singleVideoUrl: null, isFeedEntry: false };
  }
  const host = normalizedHost(url.hostname);
  const pathname = url.pathname || '/';

  if (host === 'douyin.com' || host.endsWith('.douyin.com')) {
    const queryId = firstQuery(url, ['modal_id', 'aweme_id', 'awemeId', 'vid']);
    const pathId = pathMatch(pathname, [/^\/video\/([^/?#]+)/i, /^\/note\/([^/?#]+)/i]);
    const videoId = queryId ?? pathId;
    const feedPaths = ['/', '/jingxuan', '/discover', '/following', '/friends', '/recommend'];
    return {
      platform: 'douyin',
      videoId,
      singleVideoUrl: videoId ? `https://www.douyin.com/video/${videoId}` : null,
      isFeedEntry: !videoId && hasPathPrefix(pathname, feedPaths)
    };
  }

  if (host === 'xiaohongshu.com' || host.endsWith('.xiaohongshu.com') || host === 'xhslink.com') {
    const queryId = firstQuery(url, ['note_id', 'noteId', 'id']);
    const pathId = pathMatch(pathname, [
      /^\/explore\/([^/?#]+)/i,
      /^\/discovery\/item\/([^/?#]+)/i
    ]);
    const videoId = queryId ?? pathId;
    return {
      platform: 'xiaohongshu',
      videoId,
      singleVideoUrl: videoId ? `https://www.xiaohongshu.com/explore/${videoId}` : null,
      isFeedEntry: !videoId && hasPathPrefix(pathname, ['/', '/explore', '/home'])
    };
  }

  if (host === 'kuaishou.com' || host.endsWith('.kuaishou.com')) {
    const queryId = firstQuery(url, ['photoId', 'photo_id', 'vid']);
    const pathId = pathMatch(pathname, [/^\/short-video\/([^/?#]+)/i, /^\/photo\/([^/?#]+)/i]);
    const videoId = queryId ?? pathId;
    return {
      platform: 'kuaishou',
      videoId,
      singleVideoUrl: videoId ? `https://www.kuaishou.com/short-video/${videoId}` : null,
      isFeedEntry: !videoId && hasPathPrefix(pathname, ['/', '/discover', '/following'])
    };
  }

  if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) {
    const pathId = pathMatch(pathname, [/^\/video\/([^/?#]+)/i]);
    return {
      platform: 'tiktok',
      videoId: pathId,
      singleVideoUrl: pathId ? `https://www.tiktok.com/video/${pathId}` : null,
      isFeedEntry: !pathId && hasPathPrefix(pathname, ['/', '/foryou', '/following'])
    };
  }

  if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be') {
    const queryId = host === 'youtube.com' ? firstQuery(url, ['v']) : null;
    const pathId =
      host === 'youtu.be'
        ? pathMatch(pathname, [/^\/([^/?#]+)/i])
        : pathMatch(pathname, [/^\/shorts\/([^/?#]+)/i, /^\/live\/([^/?#]+)/i]);
    const videoId = queryId ?? pathId;
    return {
      platform: 'youtube',
      videoId,
      singleVideoUrl: videoId ? `https://www.youtube.com/watch?v=${videoId}` : null,
      isFeedEntry: false
    };
  }

  if (host === 'bilibili.com' || host.endsWith('.bilibili.com') || host === 'b23.tv') {
    const videoId = pathMatch(pathname, [
      /^\/video\/(BV[0-9A-Za-z]+|av\d+)/i,
      /^\/video\/([^/?#]+)/i
    ]);
    const rawPage = (url.searchParams.get('p') ?? '').trim();
    const parsedPage = /^\d+$/.test(rawPage) ? Number(rawPage) : NaN;
    const page = Number.isInteger(parsedPage) && parsedPage >= 1 ? String(parsedPage) : null;
    const compositeId = videoId ? (page && page !== '1' ? `${videoId}#p${page}` : videoId) : null;
    return {
      platform: 'bilibili',
      videoId: compositeId,
      singleVideoUrl:
        videoId && compositeId
          ? `https://www.bilibili.com/video/${videoId}${page ? `?p=${page}` : ''}`
          : null,
      isFeedEntry: false
    };
  }

  return { platform: 'generic', videoId: null, singleVideoUrl: null, isFeedEntry: false };
}

export function isFeedEntryUrl(rawUrl: string): boolean {
  return platformVideoIdFromUrl(rawUrl).isFeedEntry;
}

export function buildMediaKey(
  platform: MediaPlatform,
  videoId: string | null,
  videoToken: string
): { mediaKey: string; stable: boolean } {
  if (videoId) {
    return { mediaKey: `${platform}:${videoId}`, stable: true };
  }
  return { mediaKey: `${platform}:${videoToken}`, stable: false };
}

/**
 * Extracts a stable cross-session `mediaKey` (`platform:videoId`) using the
 * exact same URL rules as foreground capture (`bilibili:BV...`,
 * `bilibili:BV...#p2`, `douyin:...`, `youtube:...`, etc.). Returns null for
 * generic pages or feed roots that have no stable video ID.
 */
export function stableMediaKeyFromUrl(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  const info = platformVideoIdFromUrl(rawUrl);
  if (info.platform === 'generic' || !info.videoId) return null;
  return buildMediaKey(info.platform, info.videoId, '').mediaKey;
}

export function singleVideoUrlFor(
  platform: MediaPlatform,
  videoId: string | null | undefined
): string | null {
  const id = cleanVideoId(videoId);
  if (!id || platform === 'generic') return null;
  switch (platform) {
    case 'douyin':
      return `https://www.douyin.com/video/${id}`;
    case 'xiaohongshu':
      return `https://www.xiaohongshu.com/explore/${id}`;
    case 'kuaishou':
      return `https://www.kuaishou.com/short-video/${id}`;
    case 'tiktok':
      return `https://www.tiktok.com/video/${id}`;
    case 'youtube':
      return `https://www.youtube.com/watch?v=${id}`;
    case 'bilibili': {
      const [base, page] = id.split('#p');
      return `https://www.bilibili.com/video/${base}${page ? `?p=${page}` : ''}`;
    }
  }
}

/**
 * Stable per-video dedupe key for auto-start / manual-stop guards.
 * Feed entry URLs without an active media identity deliberately return null
 * so an unchanged `/jingxuan` URL never permanently suppresses later videos.
 */
export function resolveLessonDedupeKey(
  rawUrl: string,
  media?: MediaIdentityLike | null
): string | null {
  const platform = media?.platform ?? platformVideoIdFromUrl(rawUrl).platform;
  const videoId = media?.videoId ?? platformVideoIdFromUrl(rawUrl).videoId;
  if (videoId && platform !== 'generic') {
    return `video:${platform}:${videoId}`;
  }
  const canonical = canonicalizeLessonUrl(rawUrl);
  if (!canonical) return null;
  const feedEntry = media?.isFeedEntry === true || isFeedEntryUrl(rawUrl);
  if (feedEntry) {
    const mediaKey = typeof media?.mediaKey === 'string' ? media.mediaKey.trim() : '';
    return mediaKey ? `feed:${canonical}|${mediaKey}` : null;
  }
  return canonical;
}

function finitePositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Classifies a VOD duration jump. Live/MSE duration growth with a forward
 * anchor is not a switch; a jump with a rewind is a different video.
 */
export function detectDurationJump(
  prevDuration: number | null | undefined,
  nextDuration: number | null | undefined,
  prevAnchor?: number | null,
  nextAnchor?: number | null
): DurationJumpKind {
  if (!finitePositive(prevDuration) || !finitePositive(nextDuration)) return 'none';
  const delta = nextDuration - prevDuration;
  if (Math.abs(delta) <= 2) return 'none';
  const prevKnown = typeof prevAnchor === 'number' && Number.isFinite(prevAnchor);
  const nextKnown = typeof nextAnchor === 'number' && Number.isFinite(nextAnchor);
  if (!prevKnown || !nextKnown) {
    return delta < 0 ? 'switch' : 'metadata';
  }
  if (delta > 0 && nextAnchor >= prevAnchor - 1.5) return 'live_growth';
  return 'switch';
}

export function detectMediaSwitch(
  prev: MediaIdentityLike | null | undefined,
  next: MediaIdentityLike | null | undefined
): MediaSwitchDecision {
  if (!prev || !next) {
    return { switch: false, reason: 'none', requiresConfirmation: false };
  }
  const prevId = cleanVideoId(prev.videoId);
  const nextId = cleanVideoId(next.videoId);
  if (prevId && nextId) {
    if (prevId !== nextId) {
      return { switch: true, reason: 'video_id', requiresConfirmation: false };
    }
    if (prev.ended === true && next.ended !== true) {
      return { switch: false, reason: 'loop', requiresConfirmation: false };
    }
    return { switch: false, reason: 'same', requiresConfirmation: false };
  }

  if (prev.singleVideoUrl && next.singleVideoUrl) {
    const prevSingle = canonicalizeLessonUrl(prev.singleVideoUrl);
    const nextSingle = canonicalizeLessonUrl(next.singleVideoUrl);
    if (prevSingle && nextSingle && prevSingle !== nextSingle) {
      return { switch: true, reason: 'single_video_url', requiresConfirmation: false };
    }
  }

  if (prev.pageUrl && next.pageUrl) {
    const prevUrl = canonicalizeLessonUrl(prev.pageUrl);
    const nextUrl = canonicalizeLessonUrl(next.pageUrl);
    if (prevUrl && nextUrl && prevUrl !== nextUrl) {
      return { switch: true, reason: 'url', requiresConfirmation: false };
    }
  }

  const prevAnchor =
    typeof prev.anchorSeconds === 'number' && Number.isFinite(prev.anchorSeconds)
      ? prev.anchorSeconds
      : null;
  const nextAnchor =
    typeof next.anchorSeconds === 'number' && Number.isFinite(next.anchorSeconds)
      ? next.anchorSeconds
      : null;
  const durationJump = detectDurationJump(
    prev.durationSeconds,
    next.durationSeconds,
    prevAnchor,
    nextAnchor
  );

  if (prev.ended === true && next.ended !== true) {
    const sameToken = Boolean(
      prev.videoToken && next.videoToken && prev.videoToken === next.videoToken
    );
    const sameKey = Boolean(prev.mediaKey && next.mediaKey && prev.mediaKey === next.mediaKey);
    if (sameToken && sameKey && (nextAnchor === null || nextAnchor < 2)) {
      return { switch: false, reason: 'loop', requiresConfirmation: false };
    }
    if (durationJump === 'switch' || !sameToken || (nextAnchor !== null && nextAnchor < 2)) {
      return {
        switch: true,
        reason: 'ended_restart',
        requiresConfirmation: !prevId && !nextId
      };
    }
  }

  // A late-arriving stable video ID upgrades the same element/token; it is not
  // a different video as long as the duration did not jump with a rewind.
  if ((!prevId && nextId) || (prevId && !nextId)) {
    if (durationJump !== 'switch') {
      return { switch: false, reason: 'metadata', requiresConfirmation: false };
    }
  }

  if (durationJump === 'switch') {
    return {
      switch: true,
      reason: 'duration_jump',
      requiresConfirmation: !prevId && !nextId
    };
  }
  if (durationJump === 'live_growth') {
    return { switch: false, reason: 'live_growth', requiresConfirmation: false };
  }
  if (durationJump === 'metadata') {
    return { switch: false, reason: 'metadata', requiresConfirmation: false };
  }
  if (
    (prev.durationSeconds === null ||
      prev.durationSeconds === undefined ||
      next.durationSeconds === null ||
      next.durationSeconds === undefined) &&
    (!prev.src || !next.src || prev.src === next.src)
  ) {
    return { switch: false, reason: 'metadata', requiresConfirmation: false };
  }
  if (
    !prevId &&
    !nextId &&
    prev.stable !== true &&
    next.stable !== true &&
    typeof prev.durationSeconds === 'number' &&
    typeof next.durationSeconds === 'number' &&
    next.durationSeconds >= prev.durationSeconds - 2 &&
    prevAnchor !== null &&
    nextAnchor !== null &&
    nextAnchor >= prevAnchor - 1.5 &&
    (!prev.src || !next.src || prev.src === next.src)
  ) {
    return { switch: false, reason: 'live_growth', requiresConfirmation: false };
  }

  const prevKey = (prev.mediaKey ?? '').trim();
  const nextKey = (next.mediaKey ?? '').trim();
  if (prevKey && nextKey && prevKey !== nextKey) {
    return {
      switch: true,
      reason: 'media_key',
      requiresConfirmation: prev.stable !== true && next.stable !== true
    };
  }
  return { switch: false, reason: 'same', requiresConfirmation: false };
}

export function sameMediaIdentity(
  prev: MediaIdentityLike | null | undefined,
  next: MediaIdentityLike | null | undefined
): boolean {
  if (!prev || !next) return false;
  const prevId = cleanVideoId(prev.videoId);
  const nextId = cleanVideoId(next.videoId);
  if (prevId && nextId) {
    return prevId === nextId && (prev.platform ?? 'generic') === (next.platform ?? 'generic');
  }
  return !detectMediaSwitch(prev, next).switch;
}

function textOrNull(value: unknown, maxLength = 160): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim();
  return cleaned ? cleaned.slice(0, maxLength) : null;
}

function finiteOrNull(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return value >= 0 ? value : null;
}

/** Validates probe JSON and fills platform/video URL fields when only a URL is available. */
export function normalizeMediaIdentity(raw: unknown, fallbackUrl?: string): MediaIdentity | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const rawPlatform =
    typeof record.platform === 'string' &&
    ['douyin', 'xiaohongshu', 'kuaishou', 'tiktok', 'youtube', 'bilibili', 'generic'].includes(
      record.platform
    )
      ? (record.platform as MediaPlatform)
      : null;
  const pageUrl =
    textOrNull(record.pageUrl, 2048) ??
    (fallbackUrl && /^https?:\/\//i.test(fallbackUrl) ? fallbackUrl : undefined);
  const fromUrl = pageUrl ? platformVideoIdFromUrl(pageUrl) : null;
  const platform = rawPlatform ?? fromUrl?.platform ?? 'generic';
  const videoId = cleanVideoId(
    typeof record.videoId === 'string' ? record.videoId : fromUrl?.videoId
  );
  const singleVideoUrl =
    textOrNull(record.singleVideoUrl, 2048) ??
    fromUrl?.singleVideoUrl ??
    singleVideoUrlFor(platform, videoId);
  const title = normalizeMediaTitle(typeof record.title === 'string' ? record.title : null, 90);
  const author = normalizeMediaTitle(typeof record.author === 'string' ? record.author : null, 60);
  const mediaKeyRaw = textOrNull(record.mediaKey, 240);
  const token = textOrNull(record.videoToken, 160) ?? `unknown`;
  const derivedKey = buildMediaKey(platform, videoId, token);
  const mediaKey = mediaKeyRaw ?? derivedKey.mediaKey;
  if (!mediaKey) return null;
  const titleSource = textOrNull(record.titleSource, 64);
  const titleOwnerId = cleanVideoId(
    typeof record.titleOwnerId === 'string' ? record.titleOwnerId : null
  );
  const observedDomVideoId = cleanVideoId(
    typeof record.observedDomVideoId === 'string' ? record.observedDomVideoId : null
  );
  const titleVerified =
    typeof record.titleVerified === 'boolean' ? record.titleVerified : undefined;
  const identityConflict =
    typeof record.identityConflict === 'boolean' ? record.identityConflict : undefined;
  return {
    platform,
    isFeedEntry: record.isFeedEntry === true || (fromUrl?.isFeedEntry === true && !videoId),
    videoId,
    singleVideoUrl,
    title,
    author,
    elementGeneration:
      typeof record.elementGeneration === 'number' && Number.isFinite(record.elementGeneration)
        ? Math.max(0, Math.floor(record.elementGeneration))
        : 0,
    src: textOrNull(record.src, 2048),
    durationSeconds: finiteOrNull(record.durationSeconds),
    ended: record.ended === true,
    mediaKey,
    stable: record.stable === true || Boolean(videoId),
    videoToken: token,
    ...(typeof record.visibleFraction === 'number' && Number.isFinite(record.visibleFraction)
      ? { visibleFraction: Math.max(0, Math.min(1, record.visibleFraction)) }
      : {}),
    ...(pageUrl ? { pageUrl } : {}),
    ...(typeof record.anchorSeconds === 'number' && Number.isFinite(record.anchorSeconds)
      ? { anchorSeconds: record.anchorSeconds }
      : {}),
    ...(typeof record.paused === 'boolean' ? { paused: record.paused } : {}),
    ...(titleSource ? { titleSource } : {}),
    ...(titleOwnerId ? { titleOwnerId } : {}),
    ...(titleVerified !== undefined ? { titleVerified } : {}),
    ...(observedDomVideoId ? { observedDomVideoId } : {}),
    ...(identityConflict !== undefined ? { identityConflict } : {})
  };
}
