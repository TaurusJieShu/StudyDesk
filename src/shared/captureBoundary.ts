import { isSameLessonUrl } from './url';

/**
 * Shared single-video boundary classifier used by foreground polling, frame
 * probes, navigation handlers, background recorder host, and the video-distill
 * service. Always evaluate the old capture session's boundary BEFORE updating
 * course titles or binding a new media identity.
 */

export type CaptureBoundaryKind = 'none' | 'confirmed' | 'pending';

export type CaptureBoundaryReason =
  | 'none'
  | 'ended'
  | 'near_eof'
  | 'tail_rewind'
  | 'media_key_changed'
  | 'video_id_changed'
  | 'url_changed'
  | 'src_duration_jump'
  | 'identity_conflict';

export interface CaptureBoundaryState {
  mediaKey?: string | null;
  videoId?: string | null;
  canonicalUrl?: string | null;
  mediaSrc?: string | null;
  durationSeconds?: number | null;
  lastAnchorSeconds?: number | null;
  maxObservedAnchor?: number | null;
  sawPlayingOrProgress?: boolean;
  endedArmed?: boolean;
  effectiveStepSec?: number;
}

export interface CaptureBoundaryProbe {
  found: boolean;
  currentTime: number;
  durationSeconds?: number | null;
  paused?: boolean;
  ended?: boolean;
  seeking?: boolean;
  playbackRate?: number | null;
  mediaKey?: string | null;
  videoId?: string | null;
  canonicalUrl?: string | null;
  mediaSrc?: string | null;
  /** True when the probe reflects a live/MSE stream whose duration grows monotonically. */
  liveGrowth?: boolean;
  /** True when DOM video element identity conflicts with page URL identity. */
  identityConflict?: boolean;
  intentSeq?: number | null;
}

export interface CaptureBoundaryIntent {
  kind: 'none' | 'user_seek';
  targetSeconds?: number | null;
  seq?: number | null;
}

export type UserSeekConsumer = 'poll' | 'controller' | 'frame';

export interface SharedUserSeekTracker {
  /** Records an in-progress seek observed by any layer (poll/controller/frame/command). */
  markSeeking(targetSeconds?: number | null, nowMs?: number): number;
  /** Returns the current user-seek intent for a specific consumer without clearing others. */
  intentFor(consumer: UserSeekConsumer, nowMs?: number): CaptureBoundaryIntent;
  /** Marks a specific seek sequence settled/consumed by one consumer. */
  consume(consumer: UserSeekConsumer, seq?: number | null): void;
  /** True while an unexpired seek intent exists (either actively seeking or not yet seen by all consumers). */
  hasActiveSeek(nowMs?: number): boolean;
  /** Resets tracker state on session boundary/stop. */
  reset(): void;
}

const DEFAULT_USER_SEEK_TTL_MS = 8_000;

/**
 * Shared user-seek intent shared by main polling, foreground controller, and
 * video-distill frame capture so a brief `seeking=true` missed by one layer
 * never causes the settled jump (e.g. 99s -> 20s) to be misclassified as `tail_rewind`.
 */
export function createSharedUserSeekTracker(
  ttlMs = DEFAULT_USER_SEEK_TTL_MS
): SharedUserSeekTracker {
  let currentSeq = 0;
  let active = false;
  let targetSeconds: number | null = null;
  let markedAtMs = 0;
  const consumed = new Set<UserSeekConsumer>();

  const isExpired = (nowMs: number): boolean =>
    active && nowMs - markedAtMs > ttlMs;

  return {
    markSeeking(target?: number | null, nowMs = Date.now()): number {
      currentSeq += 1;
      active = true;
      targetSeconds = nonNegativeFinite(target);
      markedAtMs = nowMs;
      consumed.clear();
      return currentSeq;
    },
    intentFor(consumer: UserSeekConsumer, nowMs = Date.now()): CaptureBoundaryIntent {
      if (!active || isExpired(nowMs)) {
        if (active && isExpired(nowMs)) {
          active = false;
          consumed.clear();
        }
        return { kind: 'none' };
      }
      if (consumed.has(consumer)) return { kind: 'none' };
      return { kind: 'user_seek', seq: currentSeq, targetSeconds };
    },
    consume(consumer: UserSeekConsumer, seq?: number | null): void {
      if (!active) return;
      if (typeof seq === 'number' && seq !== currentSeq) return;
      consumed.add(consumer);
      if (consumed.has('poll') && consumed.has('controller') && consumed.has('frame')) {
        active = false;
        consumed.clear();
      }
    },
    hasActiveSeek(nowMs = Date.now()): boolean {
      if (active && isExpired(nowMs)) {
        active = false;
        consumed.clear();
        return false;
      }
      return active;
    },
    reset(): void {
      active = false;
      targetSeconds = null;
      markedAtMs = 0;
      consumed.clear();
    }
  };
}

export interface RectCaptureMediaSnapshot {
  found: boolean;
  url?: string | null;
  mediaKey?: string | null;
  videoId?: string | null;
  mediaSrc?: string | null;
  mediaStable?: boolean;
  identityConflict?: boolean;
  generation?: number | null;
}

/**
 * Verifies that a Tier-2 `capturePage(rect)` result still belongs to the exact
 * same media element probed immediately before capture. Returns a reason string
 * on mismatch or missing identity (fail-closed: drop the frame).
 */
export function detectRectCaptureMediaDrift(
  pre: RectCaptureMediaSnapshot | null,
  post: RectCaptureMediaSnapshot | null
): string | null {
  if (!post || !post.found) return 'post_probe_missing';
  if (post.identityConflict === true) return 'post_identity_conflict';
  if (pre?.generation !== null && pre?.generation !== undefined) {
    if (post.generation === null || post.generation === undefined) {
      return 'post_generation_missing';
    }
    if (post.generation !== pre.generation) return 'post_generation_changed';
  }
  const preUrl = nonEmptyString(pre?.url);
  const postUrl = nonEmptyString(post?.url);
  if (preUrl && (!postUrl || !isSameLessonUrl(preUrl, postUrl))) {
    return postUrl ? 'post_url_changed' : 'post_url_missing';
  }
  const preVideoId = nonEmptyString(pre?.videoId);
  const postVideoId = nonEmptyString(post?.videoId);
  if (preVideoId && postVideoId !== preVideoId) {
    return postVideoId ? 'post_video_id_changed' : 'post_video_id_missing';
  }
  const preKey = nonEmptyString(pre?.mediaKey);
  const postKey = nonEmptyString(post?.mediaKey);
  if (preKey && postKey !== preKey) {
    return postKey ? 'post_media_key_changed' : 'post_media_key_missing';
  }
  const preSrc = nonEmptyString(pre?.mediaSrc);
  const postSrc = nonEmptyString(post?.mediaSrc);
  if (preSrc && postSrc !== preSrc) {
    return postSrc ? 'post_media_src_changed' : 'post_media_src_missing';
  }
  if (pre?.mediaStable === true && post.mediaStable === false) {
    return 'post_media_unstable';
  }
  return null;
}

export interface CaptureBoundaryVerdict {
  boundary: boolean;
  kind: CaptureBoundaryKind;
  reason: CaptureBoundaryReason;
  /** True once playback entered the end-of-video guard band. */
  armedTailGuard: boolean;
  tailGuardStartSeconds: number | null;
  sawPlayingOrProgress: boolean;
  /** Safe cutoff timestamp anchored strictly to the OLD video (never the new video). */
  cutoffAnchorSeconds: number | null;
  nextMaxObservedAnchor: number | null;
}

export const END_FRAME_TOLERANCE_SECONDS = 0.08;

function nonEmptyString(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function positiveFinite(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function nonNegativeFinite(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Tail guard band length: `min(D * 0.25, max(1.5, 2 * effectiveStepSec))`.
 * Entering this band only ARMS the rewind detector; it never ends capture early.
 */
export function tailGuardWindowSeconds(durationSeconds: number, effectiveStepSec = 0.5): number {
  const duration = positiveFinite(durationSeconds);
  if (duration === null) return 0;
  const step = positiveFinite(effectiveStepSec) ?? 0.5;
  return Math.min(duration * 0.25, Math.max(1.5, 2 * step));
}

/**
 * True when playback reached the final frame of a finite video duration
 * (`duration - currentTime <= 0.08s`) and is not actively seeking.
 */
export function isAtFiniteEndFrame(
  currentTime: number,
  durationSeconds: number | null | undefined,
  seeking = false
): boolean {
  if (seeking) return false;
  const duration = positiveFinite(durationSeconds);
  const current = nonNegativeFinite(currentTime);
  if (duration === null || current === null) return false;
  return duration - current <= END_FRAME_TOLERANCE_SECONDS;
}

function safeOldCutoff(prev: CaptureBoundaryState): number | null {
  const last = nonNegativeFinite(prev.lastAnchorSeconds);
  const maxObs = nonNegativeFinite(prev.maxObservedAnchor);
  const candidate = last !== null && maxObs !== null ? Math.max(last, maxObs) : (last ?? maxObs);
  const duration = positiveFinite(prev.durationSeconds);
  if (candidate !== null && duration !== null) return Math.min(candidate, duration);
  return candidate;
}

function isLiveDurationGrowth(
  prev: CaptureBoundaryState,
  probe: CaptureBoundaryProbe
): boolean {
  if (probe.liveGrowth === true) return true;
  const prevSrc = nonEmptyString(prev.mediaSrc);
  const nextSrc = nonEmptyString(probe.mediaSrc);
  const prevDur = positiveFinite(prev.durationSeconds);
  const nextDur = positiveFinite(probe.durationSeconds);
  const prevAnchor = nonNegativeFinite(prev.lastAnchorSeconds) ?? 0;
  const nextAnchor = nonNegativeFinite(probe.currentTime) ?? 0;
  if (!prevSrc || !nextSrc || prevSrc !== nextSrc) return false;
  if (prevDur === null || nextDur === null) return false;
  // Monotonic duration growth on the same source while advancing forward is a live/MSE stream.
  return nextDur > prevDur && nextAnchor >= prevAnchor - 1.5;
}

function isMetadataMediaKeyUpgrade(
  prev: CaptureBoundaryState,
  probe: CaptureBoundaryProbe,
  prevKey: string,
  nextKey: string
): boolean {
  const prevVideoId = nonEmptyString(prev.videoId);
  const nextVideoId = nonEmptyString(probe.videoId);
  const samePlatform = prevKey.split(':')[0] === nextKey.split(':')[0];
  const prevSrc = nonEmptyString(prev.mediaSrc);
  const nextSrc = nonEmptyString(probe.mediaSrc);
  const sameSource = !prevSrc || !nextSrc || prevSrc === nextSrc;
  if (samePlatform && !prevVideoId && nextVideoId && sameSource) return true;
  return isLiveDurationGrowth(prev, probe) && samePlatform && (!prevVideoId || !nextVideoId || prevVideoId === nextVideoId);
}

/**
 * Classifies whether an incoming playback/media probe crosses the single-video
 * boundary of the currently bound capture session.
 */
export function classifyBoundary(
  prev: CaptureBoundaryState,
  probe: CaptureBoundaryProbe,
  intent: CaptureBoundaryIntent = { kind: 'none' }
): CaptureBoundaryVerdict {
  const currentTime = nonNegativeFinite(probe.currentTime) ?? 0;
  const prevAnchor = nonNegativeFinite(prev.lastAnchorSeconds);
  const prevMax = nonNegativeFinite(prev.maxObservedAnchor);
  const prevDur = positiveFinite(prev.durationSeconds);
  const nextDur = positiveFinite(probe.durationSeconds);
  const liveGrowth = isLiveDurationGrowth(prev, probe);
  const durationForGuard = liveGrowth ? (nextDur ?? prevDur) : (prevDur ?? nextDur);
  const stepSec = positiveFinite(prev.effectiveStepSec) ?? 0.5;
  const guardWindow =
    durationForGuard !== null ? tailGuardWindowSeconds(durationForGuard, stepSec) : 0;
  const tailGuardStartSeconds =
    durationForGuard !== null ? Math.max(0, durationForGuard - guardWindow) : null;

  const progressedNow =
    probe.found && (probe.paused !== true || currentTime > 0 || (prevAnchor ?? 0) > 0);
  const sawPlayingOrProgress = Boolean(prev.sawPlayingOrProgress || progressedNow);
  const cutoffAnchorSeconds = safeOldCutoff(prev);

  const prevArmed =
    prev.endedArmed === true ||
    (tailGuardStartSeconds !== null &&
      ((prevAnchor !== null && prevAnchor >= tailGuardStartSeconds) ||
        (prevMax !== null && prevMax >= tailGuardStartSeconds)));

  // 0. Explicit URL vs DOM video identity conflict must quarantine immediately
  //    before any title/time update or card/audio write can proceed.
  if (probe.identityConflict === true) {
    return {
      boundary: true,
      kind: 'pending',
      reason: 'identity_conflict',
      armedTailGuard: prevArmed,
      tailGuardStartSeconds,
      sawPlayingOrProgress,
      cutoffAnchorSeconds,
      nextMaxObservedAnchor: prevMax
    };
  }

  // 1. Stable media identity changes ALWAYS trigger a confirmed boundary for the old session.
  const prevVideoId = nonEmptyString(prev.videoId);
  const nextVideoId = nonEmptyString(probe.videoId);
  if (prevVideoId && nextVideoId && prevVideoId !== nextVideoId) {
    return {
      boundary: true,
      kind: 'confirmed',
      reason: 'video_id_changed',
      armedTailGuard: prevArmed,
      tailGuardStartSeconds,
      sawPlayingOrProgress,
      cutoffAnchorSeconds,
      nextMaxObservedAnchor: prevMax
    };
  }

  const prevUrl = nonEmptyString(prev.canonicalUrl);
  const nextUrl = nonEmptyString(probe.canonicalUrl);
  if (prevUrl && nextUrl && !isSameLessonUrl(prevUrl, nextUrl)) {
    return {
      boundary: true,
      kind: 'confirmed',
      reason: 'url_changed',
      armedTailGuard: prevArmed,
      tailGuardStartSeconds,
      sawPlayingOrProgress,
      cutoffAnchorSeconds,
      nextMaxObservedAnchor: prevMax
    };
  }

  const prevKey = nonEmptyString(prev.mediaKey);
  const nextKey = nonEmptyString(probe.mediaKey);
  if (
    prevKey &&
    nextKey &&
    prevKey !== nextKey &&
    !isMetadataMediaKeyUpgrade(prev, probe, prevKey, nextKey)
  ) {
    return {
      boundary: true,
      kind: 'confirmed',
      reason: 'media_key_changed',
      armedTailGuard: prevArmed,
      tailGuardStartSeconds,
      sawPlayingOrProgress,
      cutoffAnchorSeconds,
      nextMaxObservedAnchor: prevMax
    };
  }

  // 2. End-of-video conditions apply once the video has actually started playing/progressing.
  if (sawPlayingOrProgress && probe.found) {
    if (probe.ended === true) {
      return {
        boundary: true,
        kind: 'confirmed',
        reason: 'ended',
        armedTailGuard: true,
        tailGuardStartSeconds,
        sawPlayingOrProgress,
        cutoffAnchorSeconds:
          cutoffAnchorSeconds ?? (prevDur !== null ? Math.min(currentTime, prevDur) : currentTime),
        nextMaxObservedAnchor: prevMax !== null ? Math.max(prevMax, currentTime) : currentTime
      };
    }

    if (
      !liveGrowth &&
      isAtFiniteEndFrame(currentTime, nextDur ?? prevDur, probe.seeking === true)
    ) {
      const effectiveDuration = nextDur ?? prevDur;
      return {
        boundary: true,
        kind: 'confirmed',
        reason: 'near_eof',
        armedTailGuard: true,
        tailGuardStartSeconds,
        sawPlayingOrProgress,
        cutoffAnchorSeconds:
          effectiveDuration !== null
            ? Math.min(effectiveDuration, Math.max(cutoffAnchorSeconds ?? 0, currentTime))
            : Math.max(cutoffAnchorSeconds ?? 0, currentTime),
        nextMaxObservedAnchor: prevMax !== null ? Math.max(prevMax, currentTime) : currentTime
      };
    }

    // Tail-armed rewind catches Douyin auto-advance resetting to 0s and same-ID loop replay.
    if (
      prevArmed &&
      probe.seeking !== true &&
      intent.kind !== 'user_seek' &&
      !liveGrowth &&
      tailGuardStartSeconds !== null &&
      durationForGuard !== null
    ) {
      const referenceAnchor = prevMax ?? prevAnchor ?? durationForGuard;
      const rewoundToStart = currentTime <= Math.max(2, tailGuardStartSeconds * 0.25);
      const sharpDropFromTail =
        referenceAnchor >= tailGuardStartSeconds &&
        referenceAnchor - currentTime >= Math.max(guardWindow, 2.0) &&
        currentTime < Math.max(0, tailGuardStartSeconds - 1.5);
      if (rewoundToStart || sharpDropFromTail) {
        return {
          boundary: true,
          kind: 'confirmed',
          reason: 'tail_rewind',
          armedTailGuard: true,
          tailGuardStartSeconds,
          sawPlayingOrProgress,
          cutoffAnchorSeconds,
          nextMaxObservedAnchor: prevMax
        };
      }
    }

    // 3. Ambiguous src + finite duration jump (non-live growth) requests confirmation.
    const prevSrc = nonEmptyString(prev.mediaSrc);
    const nextSrc = nonEmptyString(probe.mediaSrc);
    if (
      prevSrc &&
      nextSrc &&
      prevSrc !== nextSrc &&
      prevDur !== null &&
      nextDur !== null &&
      !liveGrowth &&
      Math.abs(nextDur - prevDur) > 5 &&
      Math.abs(nextDur - prevDur) / Math.max(prevDur, 1) > 0.35
    ) {
      return {
        boundary: true,
        kind: 'pending',
        reason: 'src_duration_jump',
        armedTailGuard: prevArmed,
        tailGuardStartSeconds,
        sawPlayingOrProgress,
        cutoffAnchorSeconds,
        nextMaxObservedAnchor: prevMax
      };
    }
  }

  const isUserSeekSettle = intent.kind === 'user_seek' && probe.found && !probe.seeking;
  const nextMaxObservedAnchor = isUserSeekSettle
    ? currentTime
    : probe.found && !probe.seeking
      ? prevMax !== null
        ? Math.max(prevMax, currentTime)
        : currentTime
      : prevMax;

  const armedNow =
    !liveGrowth &&
    (isUserSeekSettle
      ? tailGuardStartSeconds !== null && currentTime >= tailGuardStartSeconds
      : prevArmed ||
        (probe.found &&
          !probe.seeking &&
          tailGuardStartSeconds !== null &&
          currentTime >= tailGuardStartSeconds));

  return {
    boundary: false,
    kind: 'none',
    reason: 'none',
    armedTailGuard: armedNow,
    tailGuardStartSeconds,
    sawPlayingOrProgress,
    cutoffAnchorSeconds: null,
    nextMaxObservedAnchor
  };
}
