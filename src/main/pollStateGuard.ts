import type { PlaybackState, PlaybackTickPayload } from '../shared/ipc';
import type { BrowserNavState } from '../shared/webOps';

export interface PollStructuralSnapshot {
  url: string;
  courseTitle: string;
  found: boolean;
  paused: boolean;
  ended: boolean;
  seeking: boolean;
  duration: number | null;
  playbackRate: number;
  readyState: number;
  error: string | null;
  mediaKey: string | null;
  videoId: string | null;
  singleVideoUrl: string | null;
  mediaTitle: string | null;
  mediaAuthor: string | null;
  muted: boolean;
  outputMuted: boolean;
  day: string;
  captureDay: string;
  selectedDay: string;
  uiZoomFactor: number;
  courseZoomFactor: number;
  navCanGoBack: boolean;
  navCanGoForward: boolean;
  navLoading: boolean;
  navTheaterActive: boolean;
  navCookieCount: number;
}

export function buildPollStructuralSnapshot(input: {
  courseUrl: string;
  courseTitle: string;
  playback: PlaybackState;
  browserNav?: BrowserNavState | null;
  muted: boolean;
  outputMuted?: boolean;
  day: string;
  captureDay: string;
  selectedDay: string;
  uiZoomFactor: number;
  courseZoomFactor: number;
}): PollStructuralSnapshot {
  const { playback, browserNav } = input;
  return {
    url: input.courseUrl || playback.media?.pageUrl || '',
    courseTitle: input.courseTitle,
    found: playback.found === true,
    paused: playback.paused === true,
    ended: playback.ended === true,
    seeking: playback.seeking === true,
    duration: typeof playback.duration === 'number' ? playback.duration : null,
    playbackRate: playback.playbackRate ?? browserNav?.playbackRate ?? 1,
    readyState: playback.readyState ?? 0,
    error: playback.error ?? null,
    mediaKey: playback.mediaKey ?? playback.media?.mediaKey ?? null,
    videoId: playback.videoId ?? playback.media?.videoId ?? null,
    singleVideoUrl: playback.singleVideoUrl ?? playback.media?.singleVideoUrl ?? null,
    mediaTitle: playback.mediaTitle ?? playback.media?.title ?? null,
    mediaAuthor: playback.mediaAuthor ?? playback.media?.author ?? null,
    muted: input.muted,
    outputMuted: input.outputMuted ?? browserNav?.outputMuted ?? input.muted,
    day: input.day,
    captureDay: input.captureDay,
    selectedDay: input.selectedDay,
    uiZoomFactor: input.uiZoomFactor,
    courseZoomFactor: input.courseZoomFactor,
    navCanGoBack: browserNav?.canGoBack ?? false,
    navCanGoForward: browserNav?.canGoForward ?? false,
    navLoading: browserNav?.loading ?? false,
    navTheaterActive: browserNav?.theaterActive ?? false,
    navCookieCount: browserNav?.cookieCount ?? 0
  };
}

export function samePollStructuralSnapshot(
  left: PollStructuralSnapshot | null,
  right: PollStructuralSnapshot | null
): boolean {
  if (!left || !right) return false;
  return (
    left.url === right.url &&
    left.courseTitle === right.courseTitle &&
    left.found === right.found &&
    left.paused === right.paused &&
    left.ended === right.ended &&
    left.seeking === right.seeking &&
    left.duration === right.duration &&
    left.playbackRate === right.playbackRate &&
    left.readyState === right.readyState &&
    left.error === right.error &&
    left.mediaKey === right.mediaKey &&
    left.videoId === right.videoId &&
    left.singleVideoUrl === right.singleVideoUrl &&
    left.mediaTitle === right.mediaTitle &&
    left.mediaAuthor === right.mediaAuthor &&
    left.muted === right.muted &&
    left.outputMuted === right.outputMuted &&
    left.day === right.day &&
    left.captureDay === right.captureDay &&
    left.selectedDay === right.selectedDay &&
    left.uiZoomFactor === right.uiZoomFactor &&
    left.courseZoomFactor === right.courseZoomFactor &&
    left.navCanGoBack === right.navCanGoBack &&
    left.navCanGoForward === right.navCanGoForward &&
    left.navLoading === right.navLoading &&
    left.navTheaterActive === right.navTheaterActive &&
    left.navCookieCount === right.navCookieCount
  );
}

export function buildPlaybackTick(
  playback: PlaybackState,
  courseUrl: string
): PlaybackTickPayload {
  return {
    currentTime: playback.currentTime,
    duration: playback.duration ?? null,
    paused: playback.paused === true,
    ended: playback.ended === true,
    seeking: playback.seeking === true,
    playbackRate: playback.playbackRate ?? 1,
    mediaKey: playback.mediaKey ?? playback.media?.mediaKey ?? null,
    url: courseUrl || playback.media?.pageUrl || ''
  };
}

/**
 * C01 poll decision:
 * - Structural changes (url/title/paused/duration/rate/muted/day/zoom/media/nav)
 *   still refresh full AppState so lists, toolbars and badges stay accurate.
 * - Pure time progression emits ONLY a tiny PlaybackTick message consumed by
 *   clock subscribers — never a full AppState rebuild or task/pipeline query.
 * - Paused with an unchanged clock emits NOTHING at all.
 */
export interface PlaybackProbeContextSnapshot {
  wc: unknown;
  url: string | null;
  navigationGeneration: number;
}

/**
 * Astra Final P2-2: confirms a playback probe result belongs to the exact
 * same WebContents, URL, and navigation generation as before the probe ran.
 */
export function isPlaybackProbeFresh(
  before: PlaybackProbeContextSnapshot,
  after: PlaybackProbeContextSnapshot
): boolean {
  if (!before.wc || !after.wc) return false;
  return (
    before.wc === after.wc &&
    before.navigationGeneration === after.navigationGeneration &&
    before.url === after.url
  );
}

export function decidePollBroadcast(input: {
  previousSnapshot: PollStructuralSnapshot | null;
  nextSnapshot: PollStructuralSnapshot;
  playback: PlaybackState;
  courseUrl: string;
  lastTickCurrentTime: number | null;
  mediaSwitchInFlight?: boolean;
}): {
  broadcastFullState: boolean;
  tick: PlaybackTickPayload | null;
  nextLastTickCurrentTime: number | null;
} {
  const { nextSnapshot, playback, courseUrl, lastTickCurrentTime } = input;
  const structuralChanged =
    input.mediaSwitchInFlight === true ||
    !samePollStructuralSnapshot(input.previousSnapshot, nextSnapshot);

  if (structuralChanged) {
    return {
      broadcastFullState: true,
      tick: null,
      nextLastTickCurrentTime: nextSnapshot.found ? playback.currentTime : null
    };
  }

  const currentSecond = nextSnapshot.found ? Math.floor(playback.currentTime) : null;
  const lastSecond =
    lastTickCurrentTime === null ? null : Math.floor(lastTickCurrentTime);
  const playing = nextSnapshot.found && !nextSnapshot.paused && !nextSnapshot.ended;
  const secondChanged = currentSecond !== lastSecond;

  if (!secondChanged || !playing) {
    return {
      broadcastFullState: false,
      tick: null,
      nextLastTickCurrentTime: lastTickCurrentTime
    };
  }

  return {
    broadcastFullState: false,
    tick: buildPlaybackTick(playback, courseUrl),
    nextLastTickCurrentTime: nextSnapshot.found ? playback.currentTime : null
  };
}
