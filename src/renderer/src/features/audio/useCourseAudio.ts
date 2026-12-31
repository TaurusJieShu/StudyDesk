import { useCallback, useEffect, useRef } from 'react';
import type {
  AudioSubmitSegment,
  DistillAudioSplitReason,
  PlaybackState
} from '../../../../shared/ipc';
import { AUDIO_BUFFER_SECONDS } from '../../../../shared/layout';
import { canonicalizeLessonUrl } from '../../../../shared/url';
import type { WebAutoCaptureState } from '../../../../shared/webOps';
import { AudioRingBuffer } from './ringBuffer';
import { TARGET_SAMPLE_RATE, downsampleTo16k, encodeWav16Bit } from './wav';
import {
  getLatestPlaybackTick,
  subscribePlaybackClock
} from '../studyDesk/playbackClockStore';

/**
 * Cap each auto-distill chunk by *course* seconds (not raw wall seconds) so 3.0x
 * playback produces ~25s of restored 1x audio (~8.3s wall time) instead of 75s
 * WAVs that blow past single-shot Whisper timeouts (A04).
 */
const AUTO_DISTILL_COURSE_CHUNK_SECONDS = 25;
const AUTO_DISTILL_MIN_WALL_SECONDS = 6;
const AUTO_DISTILL_MAX_WALL_SECONDS = 25;
const SEEK_BACKWARD_THRESHOLD_SECONDS = 1.5;
const SEEK_FORWARD_SLACK_SECONDS = 3.0;
const RING_CLEAR_SEEK_SECONDS = 8.0;
const AUDIO_STALL_THRESHOLD_MS = 4500;

/**
 * Audit #03 P1-03: stable identity for this mounted audio hook. Main only
 * serves the course display stream to the live intent reported by the trusted
 * workbench renderer; a rebuilt shell generates a new id, so a stale
 * pre-rebuild intent can never gate media again.
 */
function createCaptureIntentId(): string {
  try {
    const cryptoApi = globalThis.crypto as { randomUUID?: () => string } | undefined;
    if (cryptoApi?.randomUUID) return `cap-${cryptoApi.randomUUID()}`;
  } catch {
    // fall through to a timestamp-based id
  }
  return `cap-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const WORKLET_SOURCE = `
class StudyDeskTapProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(4096);
    this.length = 0;
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel && channel.length) {
      for (let i = 0; i < channel.length; i += 1) {
        this.buffer[this.length] = channel[i];
        this.length += 1;
        if (this.length === this.buffer.length) {
          this.port.postMessage(this.buffer.slice(0, this.length));
          this.length = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('studydesk-tap', StudyDeskTapProcessor);
`;

function concatFloat32(chunks: Float32Array[], totalLength: number): Float32Array {
  const merged = new Float32Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

export interface UseCourseAudioOptions {
  /** Only the main workbench window owns display-media audio capture (W01). */
  enabled?: boolean;
  autoCapture?: WebAutoCaptureState | null;
  playback?: PlaybackState | null;
  playbackSeconds?: number;
  playbackRate?: number;
  courseUrl?: string | null;
}

interface SegmentTimelineMeta {
  videoStart: number | null;
  videoEnd: number;
  playbackRate: number;
  /** Pinned owning lesson URL captured when samples were accumulated (prevents same-frame URL-switch mislabeling, R2/B03). */
  courseUrl: string;
  /** Pinned owning video identity for URL-stable feeds. */
  mediaKey: string | null;
}

interface RingTimelineSpan {
  sampleStart: number;
  sampleEnd: number;
  videoStart: number;
  videoEnd: number;
  playbackRate: number;
}

function clampRate(rate: unknown): number {
  const numeric = Number(rate);
  if (!Number.isFinite(numeric) || numeric <= 0) return 1;
  return Math.max(0.25, Math.min(4, Math.round(numeric * 100) / 100));
}

function normalizeMediaKey(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function targetWallChunkSeconds(rate: number): number {
  const safeRate = clampRate(rate);
  return Math.max(
    AUTO_DISTILL_MIN_WALL_SECONDS,
    Math.min(AUTO_DISTILL_MAX_WALL_SECONDS, AUTO_DISTILL_COURSE_CHUNK_SECONDS / safeRate)
  );
}

export interface AudioGateInput {
  found: boolean;
  paused: boolean;
  ended?: boolean;
  seeking?: boolean;
  autoActive?: boolean;
  captureAudio?: boolean;
  mediaKey?: string | null;
  taskMediaKey?: string | null;
  pausedForLessonSwitch?: boolean;
  quarantined?: boolean;
  prevPlaying?: boolean;
}

export interface AudioGateState {
  playing: boolean;
  allowRing: boolean;
  allowAuto: boolean;
  justPaused: boolean;
  paused: boolean;
  ended: boolean;
}

/**
 * Pure capture gate shared by the audio worklet and unit tests.
 * Missing video identity (`found:false`) is treated as NOT playable for auto
 * distillation, so a transient cut between feed slides can never reopen audio
 * accumulation into the previous task.
 */
export function deriveAudioGate(input: AudioGateInput): AudioGateState {
  const found = input.found === true;
  const paused = input.paused === true;
  const ended = input.ended === true;
  const seeking = input.seeking === true;
  const quarantined = input.quarantined === true;
  const playing = found && !paused && !ended;
  const allowRing = found ? playing && !seeking && !quarantined : !seeking && !quarantined;
  const mediaMatches = input.taskMediaKey
    ? Boolean(input.mediaKey && input.mediaKey === input.taskMediaKey)
    : true;
  const allowAuto =
    found &&
    playing &&
    !seeking &&
    !quarantined &&
    input.autoActive !== false &&
    input.captureAudio !== false &&
    input.pausedForLessonSwitch !== true &&
    mediaMatches;
  const justPaused = input.prevPlaying === true && (paused || ended || !found);
  return { playing, allowRing, allowAuto, justPaused, paused, ended };
}

export function trimTailMillisecondsFromSamples(
  sampleCount: number,
  sampleRate: number,
  trimMilliseconds?: number
): number {
  const safeCount = Math.max(0, Math.floor(Number(sampleCount) || 0));
  if (
    typeof trimMilliseconds !== 'number' ||
    !Number.isFinite(trimMilliseconds) ||
    trimMilliseconds <= 0 ||
    !Number.isFinite(sampleRate) ||
    sampleRate <= 0
  ) {
    return safeCount;
  }
  const trimSamples = Math.ceil((sampleRate * trimMilliseconds) / 1000);
  return Math.max(0, safeCount - Math.min(safeCount, trimSamples));
}

/**
 * P0-3: durable capture session id echoed by the main-process `autoCapture`
 * status (not yet part of the frozen `WebAutoCaptureState` contract).
 */
export function autoCaptureSessionIdOf(
  autoCapture: WebAutoCaptureState | null | undefined
): string | null {
  const raw = (autoCapture as (WebAutoCaptureState & { captureSessionId?: unknown }) | null)
    ?.captureSessionId;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

export function useCourseAudio(options?: UseCourseAudioOptions): {
  grab: (cardId: string, seconds: number, requestId?: string) => Promise<void>;
} {
  const enabled = options?.enabled !== false;
  const ringRef = useRef<AudioRingBuffer | null>(null);
  const ringTotalSamplesRef = useRef(0);
  const ringSpansRef = useRef<RingTimelineSpan[]>([]);
  const contextRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const listeningRef = useRef(false);
  const startingRef = useRef(false);
  const initGenRef = useRef(0);
  const lastSampleAtRef = useRef<number | null>(null);
  const stalledRef = useRef(false);

  const grabRef = useRef<
    ((cardId: string, seconds: number, requestId?: string) => Promise<void>) | null
  >(null);
  const startRef = useRef<(() => Promise<void>) | null>(null);
  const restartRef = useRef<(() => Promise<void>) | null>(null);

  // Live refs for synchronized continuous auto-distill audio capture
  const autoCaptureRef = useRef<{
    active: boolean;
    taskId: string | null;
    captureAudio: boolean;
    captureSessionId: string | null;
    mediaKey: string | null;
  }>({
    active: false,
    taskId: null,
    captureAudio: true,
    captureSessionId: null,
    mediaKey: null
  });
  const playbackFoundRef = useRef(false);
  const playbackSecondsRef = useRef(0);
  const playbackPausedRef = useRef(false);
  const playbackEndedRef = useRef(false);
  const playbackSeekingRef = useRef(false);
  const playbackRateRef = useRef(1);
  const playbackMediaKeyRef = useRef<string | null>(null);
  const lastPlaybackSampleRef = useRef<{
    time: number;
    wallMs: number;
    paused: boolean;
    playing: boolean;
    ended: boolean;
    rate: number;
    mediaKey: string | null;
  } | null>(null);
  const segmentMetaRef = useRef<SegmentTimelineMeta>({
    videoStart: null,
    videoEnd: 0,
    playbackRate: 1,
    courseUrl: '',
    mediaKey: null
  });
  const sessionChunksRef = useRef<Float32Array[]>([]);
  const sessionSamplesRef = useRef(0);
  const sessionTaskIdRef = useRef<string | null>(null);
  const sessionLessonKeyRef = useRef<string>('');
  const sessionMediaKeyRef = useRef<string | null>(null);
  const sessionCourseUrlRef = useRef<string>('');
  const pausedForLessonSwitchRef = useRef(false);
  const quarantinedRef = useRef(false);
  const lastQuarantinedRef = useRef(false);
  const quarantineSessionKeyRef = useRef<string | null>(null);
  const quarantineEpochRef = useRef(0);
  const lastRemoteQuarantineEpochRef = useRef(0);
  const segmentQuarantineEpochRef = useRef(0);
  const localQuarantineCutRef = useRef(0);
  const segmentQuarantineCutRef = useRef(0);
  const currentCourseUrlRef = useRef<string>(options?.courseUrl ?? '');
  const chunkSeqRef = useRef(0);
  const captureSessionIdRef = useRef<string | null>(null);
  const pendingStopTailRef = useRef<{
    sessionKey: string;
    taskId: string;
    captureSessionId: string | null;
    chunks: Float32Array[];
    sampleCount: number;
    segSnapshot: {
      videoStart: number | null;
      videoEnd: number;
      playbackRate: number;
      courseUrl: string;
      mediaKey: string | null;
    };
    quarantineEpoch: number;
    courseUrl: string;
    mediaKey: string | null;
  } | null>(null);
  const flushChainRef = useRef<Promise<void>>(Promise.resolve());
  const flushRef = useRef<
    | ((
        taskId: string,
        final: boolean,
        options?: {
          videoStartSeconds?: number;
          videoEndSeconds?: number;
          playbackRate?: number;
          splitReason?: DistillAudioSplitReason;
          courseUrl?: string;
          mediaKey?: string | null;
          trimTailMs?: number;
          /** P1-2/R6: main-issued flush request id echoed on the final chunk. */
          flushRequestId?: string;
          /** P1-2/R6: capture session active when main requested the flush. */
          captureSessionId?: string;
          /** Pre-snapshotted clean tail preserved across Effect #1 session reset (Astra Final P1-1). */
          preSnapshottedTail?: {
            chunks: Float32Array[];
            sampleCount: number;
            segSnapshot: {
              videoStart: number | null;
              videoEnd: number;
              playbackRate: number;
              courseUrl: string;
              mediaKey: string | null;
            };
            quarantineEpoch: number;
            courseUrl: string;
            mediaKey: string | null;
          };
        }
      ) => Promise<void>)
    | null
  >(null);
  const lastLessonKeyRef = useRef<string>('');
  const lastMediaKeyRef = useRef<string | null>(null);
  const lastMediaStableRef = useRef<boolean | null>(null);
  const lastCourseUrlRef = useRef<string>(options?.courseUrl ?? '');
  // P1-03: one stable id per mounted hook; reported on every audio state tick.
  const captureIntentIdRef = useRef<string | null>(null);
  if (captureIntentIdRef.current === null && enabled) {
    captureIntentIdRef.current = createCaptureIntentId();
  }

  const clearRingWithSpans = (): void => {
    ringRef.current?.clear();
    ringTotalSamplesRef.current = 0;
    ringSpansRef.current = [];
  };

  const liveFound = Boolean(options?.playback?.found);
  const liveSeconds = Math.max(
    0,
    Number(liveFound ? options?.playback?.currentTime : options?.playbackSeconds) || 0
  );
  const rawLivePaused = Boolean(options?.playback?.paused);
  const liveEnded = Boolean(liveFound && options?.playback?.ended);
  const livePaused = !liveFound || rawLivePaused || liveEnded;
  const liveSeeking = Boolean(liveFound && options?.playback?.seeking);
  const liveRate = clampRate(options?.playback?.playbackRate ?? options?.playbackRate ?? 1);
  const playbackMediaKey = normalizeMediaKey(
    options?.playback?.mediaKey ?? options?.playback?.media?.mediaKey
  );
  const currentMediaKey = playbackMediaKey ?? lastMediaKeyRef.current;
  const currentMediaStable =
    options?.playback?.media?.stable ?? (playbackMediaKey ? null : lastMediaStableRef.current);

  playbackFoundRef.current = liveFound;
  playbackSecondsRef.current = liveSeconds;
  playbackPausedRef.current = rawLivePaused;
  playbackEndedRef.current = liveEnded;
  playbackSeekingRef.current = liveSeeking;
  playbackRateRef.current = liveRate;
  playbackMediaKeyRef.current = currentMediaKey;
  const currentCourseUrl = options?.courseUrl ?? '';
  currentCourseUrlRef.current = currentCourseUrl;
  const playerLessonKey = canonicalizeLessonUrl(currentCourseUrl);
  const lessonKey = currentMediaKey
    ? `${playerLessonKey || currentCourseUrl}|${currentMediaKey}`
    : playerLessonKey;
  const nextAutoActive = Boolean(options?.autoCapture?.active);
  const nextAutoTaskId = options?.autoCapture?.taskId ?? null;
  const nextCaptureAudio = options?.autoCapture?.captureAudio !== false;
  const nextCaptureSessionId = autoCaptureSessionIdOf(options?.autoCapture);
  const nextAutoMediaKey = normalizeMediaKey(options?.autoCapture?.mediaKey);
  const nextQuarantined = Boolean(
    options?.playback?.media?.identityConflict === true ||
      options?.autoCapture?.audioQuarantined === true
  );
  const rawRemoteEpoch = Number(options?.autoCapture?.audioQuarantineEpoch ?? 0);
  const nextRemoteQuarantineEpoch =
    Number.isFinite(rawRemoteEpoch) && rawRemoteEpoch > 0 ? Math.floor(rawRemoteEpoch) : 0;
  quarantinedRef.current = nextQuarantined;

  // P1-02 / Astra Final P1-1: reset quarantine epoch tracking per capture session
  // and treat the server-issued `audioQuarantineEpoch` as the single source of truth.
  // Local `identityConflict` still cuts and discards buffers immediately via
  // `localQuarantineCutRef`, without drifting the epoch sent to the server.
  const currentQuarantineSessionKey =
    nextAutoActive && nextAutoTaskId ? `${nextAutoTaskId}|${nextCaptureSessionId ?? ''}` : null;
  useEffect(() => {
    if (!enabled) return;
    if (currentQuarantineSessionKey !== quarantineSessionKeyRef.current) {
      // Astra Final P1-1: snapshot non-quarantined pending PCM tail under the
      // previous session & epoch BEFORE resetting buffers/cuts, so auto-stop
      // or session switch flushes real audio instead of an empty final packet.
      const prevKey = quarantineSessionKeyRef.current;
      const prevTaskId = sessionTaskIdRef.current ?? autoCaptureRef.current.taskId ?? null;
      const prevSessionId =
        captureSessionIdRef.current ?? autoCaptureRef.current.captureSessionId ?? null;
      const prevTailClean =
        Boolean(prevKey) &&
        Boolean(prevTaskId) &&
        autoCaptureRef.current.active &&
        autoCaptureRef.current.captureAudio &&
        !lastQuarantinedRef.current &&
        !nextQuarantined &&
        segmentQuarantineCutRef.current === localQuarantineCutRef.current &&
        segmentQuarantineEpochRef.current === quarantineEpochRef.current &&
        sessionSamplesRef.current > 0;
      if (prevTailClean && prevKey && prevTaskId) {
        pendingStopTailRef.current = {
          sessionKey: prevKey,
          taskId: prevTaskId,
          captureSessionId: prevSessionId,
          chunks: sessionChunksRef.current,
          sampleCount: sessionSamplesRef.current,
          segSnapshot: { ...segmentMetaRef.current },
          quarantineEpoch: segmentQuarantineEpochRef.current,
          courseUrl: sessionCourseUrlRef.current || currentCourseUrlRef.current,
          mediaKey: autoCaptureRef.current.mediaKey ?? segmentMetaRef.current.mediaKey
        };
      } else {
        pendingStopTailRef.current = null;
      }
      quarantineSessionKeyRef.current = currentQuarantineSessionKey;
      sessionChunksRef.current = [];
      sessionSamplesRef.current = 0;
      segmentMetaRef.current.videoStart = null;
      clearRingWithSpans();
      quarantineEpochRef.current = nextRemoteQuarantineEpoch;
      lastRemoteQuarantineEpochRef.current = nextRemoteQuarantineEpoch;
      segmentQuarantineEpochRef.current = nextRemoteQuarantineEpoch;
      localQuarantineCutRef.current += 1;
      segmentQuarantineCutRef.current = localQuarantineCutRef.current;
      lastQuarantinedRef.current = nextQuarantined;
      return;
    }
    const enteringQuarantine = nextQuarantined && !lastQuarantinedRef.current;
    const remoteEpochChanged = nextRemoteQuarantineEpoch !== lastRemoteQuarantineEpochRef.current;
    if (enteringQuarantine || remoteEpochChanged) {
      pendingStopTailRef.current = null;
      sessionChunksRef.current = [];
      sessionSamplesRef.current = 0;
      segmentMetaRef.current.videoStart = null;
      clearRingWithSpans();
      localQuarantineCutRef.current += 1;
      if (remoteEpochChanged) {
        quarantineEpochRef.current = nextRemoteQuarantineEpoch;
        lastRemoteQuarantineEpochRef.current = nextRemoteQuarantineEpoch;
      }
      segmentQuarantineEpochRef.current = quarantineEpochRef.current;
      segmentQuarantineCutRef.current = localQuarantineCutRef.current;
    } else if (!nextQuarantined && lastQuarantinedRef.current) {
      segmentMetaRef.current.videoStart = null;
      segmentQuarantineEpochRef.current = quarantineEpochRef.current;
      segmentQuarantineCutRef.current = localQuarantineCutRef.current;
    }
    lastQuarantinedRef.current = nextQuarantined;
  }, [enabled, currentQuarantineSessionKey, nextQuarantined, nextRemoteQuarantineEpoch]);

  const processPlaybackSample = useCallback((input: {
    liveFound: boolean;
    liveSeconds: number;
    rawLivePaused: boolean;
    liveEnded: boolean;
    livePaused: boolean;
    liveSeeking: boolean;
    liveRate: number;
    currentMediaKey: string | null;
  }): void => {
    const {
      liveFound,
      liveSeconds,
      rawLivePaused,
      liveEnded,
      livePaused,
      liveSeeking,
      liveRate,
      currentMediaKey
    } = input;
    if (!enabled) return;
    const nowMs = Date.now();
    const prev = lastPlaybackSampleRef.current;
    const playing = liveFound && !rawLivePaused && !liveEnded;
    const gate = deriveAudioGate({
      found: liveFound,
      paused: rawLivePaused,
      ended: liveEnded,
      seeking: liveSeeking,
      autoActive: autoCaptureRef.current.active,
      captureAudio: autoCaptureRef.current.captureAudio,
      mediaKey: currentMediaKey,
      taskMediaKey: sessionMediaKeyRef.current ?? autoCaptureRef.current.mediaKey,
      pausedForLessonSwitch: pausedForLessonSwitchRef.current,
      quarantined: quarantinedRef.current,
      prevPlaying: prev?.playing
    });
    lastPlaybackSampleRef.current = {
      time: liveSeconds,
      wallMs: nowMs,
      paused: rawLivePaused || liveEnded,
      playing,
      ended: liveEnded,
      rate: liveRate,
      mediaKey: currentMediaKey
    };
    if (!prev) {
      segmentMetaRef.current = {
        videoStart: !playing || liveSeeking ? null : liveSeconds,
        videoEnd: liveSeconds,
        playbackRate: liveRate,
        courseUrl: currentCourseUrlRef.current || sessionCourseUrlRef.current,
        mediaKey: currentMediaKey ?? sessionMediaKeyRef.current
      };
      return;
    }

    if (!liveFound) {
      const activeTask = sessionTaskIdRef.current;
      const seg = segmentMetaRef.current;
      if (
        gate.justPaused &&
        autoCaptureRef.current.active &&
        autoCaptureRef.current.captureAudio &&
        activeTask &&
        sessionSamplesRef.current > 0 &&
        flushRef.current
      ) {
        void flushRef.current(activeTask, false, {
          videoStartSeconds: seg.videoStart ?? undefined,
          videoEndSeconds: Math.max(seg.videoStart ?? prev.time, prev.time),
          playbackRate: seg.playbackRate,
          splitReason: 'pause',
          courseUrl: seg.courseUrl || lastCourseUrlRef.current || sessionCourseUrlRef.current,
          mediaKey: seg.mediaKey ?? prev.mediaKey
        });
      }
      segmentMetaRef.current = {
        videoStart: null,
        videoEnd: prev.time,
        playbackRate: liveRate,
        courseUrl: currentCourseUrlRef.current || sessionCourseUrlRef.current,
        mediaKey: currentMediaKey ?? prev.mediaKey
      };
      return;
    }

    // A media-key change is sealed by the dedicated media/lesson isolation
    // effect below; never misclassify it as a backward seek here.
    if (prev.mediaKey && currentMediaKey && prev.mediaKey !== currentMediaKey) {
      return;
    }

    const wallDelta = Math.max(0, (nowMs - prev.wallMs) / 1000);
    const videoDelta = liveSeconds - prev.time;
    const expectedForward = prev.paused ? 0 : wallDelta * prev.rate;
    const isBackwardSeek = videoDelta < -SEEK_BACKWARD_THRESHOLD_SECONDS;
    const isForwardSeek =
      videoDelta >
      Math.max(SEEK_FORWARD_SLACK_SECONDS + 0.5, expectedForward + SEEK_FORWARD_SLACK_SECONDS);
    const isRateChanged = Math.abs(liveRate - prev.rate) >= 0.05;
    const justPaused = gate.justPaused;

    // Clear the manual `A` ring buffer on large seeks so grabbing audio right after
    // skipping ahead/back does not mix unrelated clips from minutes away.
    if ((isBackwardSeek || isForwardSeek) && Math.abs(videoDelta) >= RING_CLEAR_SEEK_SECONDS) {
      clearRingWithSpans();
    }

    let splitReason: DistillAudioSplitReason | null = null;
    if (isBackwardSeek) splitReason = 'seek_backward';
    else if (isForwardSeek) splitReason = 'seek_forward';
    else if (justPaused) splitReason = 'pause';
    else if (isRateChanged) splitReason = 'rate_change';

    const activeTask = sessionTaskIdRef.current;
    if (splitReason) {
      const seg = segmentMetaRef.current;
      const preJumpEnd = Math.max(seg.videoStart ?? prev.time, prev.time);
      // P1-05: at EOF, send tail audio via the `final: true` channel instead of
      // `pause, final: false` so a concurrent freeze never drops the tail audio.
      const isEofTailFlush = splitReason === 'pause' && liveEnded;
      if (
        autoCaptureRef.current.active &&
        autoCaptureRef.current.captureAudio &&
        activeTask &&
        sessionSamplesRef.current > 0 &&
        !quarantinedRef.current &&
        flushRef.current
      ) {
        void flushRef.current(activeTask, isEofTailFlush, {
          videoStartSeconds: seg.videoStart ?? undefined,
          videoEndSeconds: preJumpEnd,
          playbackRate: seg.playbackRate,
          splitReason: isEofTailFlush ? 'stop' : splitReason,
          courseUrl: seg.courseUrl || lastCourseUrlRef.current || sessionCourseUrlRef.current,
          mediaKey: seg.mediaKey ?? prev.mediaKey,
          ...(isEofTailFlush && captureSessionIdRef.current
            ? { captureSessionId: captureSessionIdRef.current }
            : {})
        });
      } else {
        sessionChunksRef.current = [];
        sessionSamplesRef.current = 0;
      }
      segmentMetaRef.current = {
        videoStart: livePaused || liveSeeking ? null : liveSeconds,
        videoEnd: liveSeconds,
        playbackRate: liveRate,
        courseUrl: currentCourseUrlRef.current || sessionCourseUrlRef.current,
        mediaKey: currentMediaKey ?? prev.mediaKey
      };
      return;
    }

    // Normal continuous progression
    if (playing && !liveSeeking) {
      if (segmentMetaRef.current.videoStart === null) {
        segmentMetaRef.current.videoStart = liveSeconds;
      }
      segmentMetaRef.current.videoEnd = liveSeconds;
      segmentMetaRef.current.playbackRate = liveRate;
      if (currentMediaKey) segmentMetaRef.current.mediaKey = currentMediaKey;
    }
  }, [enabled]);
  const processPlaybackSampleRef = useRef(processPlaybackSample);
  processPlaybackSampleRef.current = processPlaybackSample;

  // C01: root WorkbenchPage no longer re-renders on pure time ticks; feed audio
  // seek/pause gating straight from the lightweight clock store (refs only).
  useEffect(() => {
    if (!enabled) return undefined;
    return subscribePlaybackClock(() => {
      const tick = getLatestPlaybackTick();
      if (!tick) return;
      const liveFound = playbackFoundRef.current;
      const currentMediaKey =
        normalizeMediaKey(tick.mediaKey ?? null) ?? lastMediaKeyRef.current;
      playbackSecondsRef.current = Math.max(0, tick.currentTime);
      playbackPausedRef.current = tick.paused;
      playbackEndedRef.current = tick.ended;
      playbackSeekingRef.current = tick.seeking;
      playbackRateRef.current = clampRate(tick.playbackRate);
      playbackMediaKeyRef.current = currentMediaKey;
      processPlaybackSampleRef.current({
        liveFound,
        liveSeconds: Math.max(0, tick.currentTime),
        rawLivePaused: tick.paused,
        liveEnded: tick.ended,
        livePaused: !liveFound || tick.paused || tick.ended,
        liveSeeking: tick.seeking,
        liveRate: clampRate(tick.playbackRate),
        currentMediaKey
      });
    });
  }, [enabled]);

  // Detect seek forward / rewind / pause / playbackRate change on full state updates too.
  useEffect(() => {
    if (!enabled) return;
    processPlaybackSampleRef.current({
      liveFound,
      liveSeconds,
      rawLivePaused,
      liveEnded,
      livePaused,
      liveSeeking,
      liveRate,
      currentMediaKey
    });
  }, [
    enabled,
    liveFound,
    liveSeconds,
    rawLivePaused,
    liveEnded,
    livePaused,
    liveSeeking,
    liveRate,
    currentMediaKey
  ]);

  // Lesson/media isolation: clear the 34s ring buffer and seal the previous
  // task's tail whenever the URL or the same-URL media identity changes.
  useEffect(() => {
    if (!enabled) return;
    const prevKey = lastLessonKeyRef.current;
    const prevUrl = lastCourseUrlRef.current;
    const prevMediaKey = lastMediaKeyRef.current;
    const currentCanonical = playerLessonKey || currentCourseUrl;
    const prevCanonical = prevUrl ? canonicalizeLessonUrl(prevUrl) || prevUrl : '';
    const urlChanged = Boolean(
      currentCanonical && prevCanonical && currentCanonical !== prevCanonical
    );
    const mediaChangedRaw = Boolean(
      prevMediaKey && currentMediaKey && prevMediaKey !== currentMediaKey
    );
    const stableUpgrade = Boolean(
      mediaChangedRaw &&
      !urlChanged &&
      lastMediaStableRef.current === false &&
      currentMediaStable === true &&
      prevMediaKey!.split(':')[0] === currentMediaKey!.split(':')[0]
    );
    const mediaChanged = mediaChangedRaw && !stableUpgrade;
    const sourceChanged = Boolean(
      prevKey && lessonKey && lessonKey !== prevKey && (urlChanged || mediaChanged)
    );
    if (sourceChanged) {
      const activeTask = sessionTaskIdRef.current;
      const seg = segmentMetaRef.current;
      const splitReason: DistillAudioSplitReason =
        mediaChanged && !urlChanged ? 'media_switch' : 'lesson_switch';
      const oldMediaKey = seg.mediaKey ?? prevMediaKey;
      const lastSample = lastPlaybackSampleRef.current;
      const lastSampleStillOld =
        lastSample && (!prevMediaKey || lastSample.mediaKey === prevMediaKey) ? lastSample.time : 0;
      const tailEnd = Math.max(seg.videoEnd, lastSampleStillOld);
      if (activeTask && sessionSamplesRef.current > 0 && flushRef.current) {
        void flushRef.current(activeTask, true, {
          videoStartSeconds: seg.videoStart ?? undefined,
          videoEndSeconds: tailEnd,
          playbackRate: seg.playbackRate,
          splitReason,
          courseUrl: prevUrl || sessionCourseUrlRef.current,
          mediaKey: oldMediaKey,
          trimTailMs: mediaChanged ? 750 : undefined
        });
      } else {
        sessionChunksRef.current = [];
        sessionSamplesRef.current = 0;
      }
      const activeMediaKey = sessionMediaKeyRef.current ?? autoCaptureRef.current.mediaKey;
      pausedForLessonSwitchRef.current = Boolean(
        urlChanged || (activeMediaKey && currentMediaKey && activeMediaKey !== currentMediaKey)
      );
      segmentMetaRef.current = {
        videoStart: livePaused || liveSeeking ? null : liveSeconds,
        videoEnd: liveSeconds,
        playbackRate: liveRate,
        courseUrl: currentCourseUrl,
        mediaKey: currentMediaKey
      };
      lastPlaybackSampleRef.current = null;
      clearRingWithSpans();
    } else {
      if (stableUpgrade) {
        if (sessionMediaKeyRef.current === prevMediaKey) {
          sessionMediaKeyRef.current = currentMediaKey;
        }
        if (sessionLessonKeyRef.current === prevKey) {
          sessionLessonKeyRef.current = lessonKey;
        }
        if (segmentMetaRef.current.mediaKey === prevMediaKey) {
          segmentMetaRef.current.mediaKey = currentMediaKey;
        }
      }
      if (lessonKey && sessionTaskIdRef.current) {
        const activeMediaKey = sessionMediaKeyRef.current ?? autoCaptureRef.current.mediaKey;
        if (!activeMediaKey && !prevMediaKey && currentMediaKey && !urlChanged) {
          sessionMediaKeyRef.current = currentMediaKey;
          sessionLessonKeyRef.current = lessonKey;
          if (!segmentMetaRef.current.mediaKey) {
            segmentMetaRef.current.mediaKey = currentMediaKey;
          }
          pausedForLessonSwitchRef.current = false;
        } else if (activeMediaKey || urlChanged) {
          pausedForLessonSwitchRef.current = Boolean(
            urlChanged ||
            (activeMediaKey && currentMediaKey && activeMediaKey !== currentMediaKey) ||
            (!currentMediaKey && activeMediaKey && !liveFound)
          );
        }
      }
    }
    if (lessonKey) {
      lastLessonKeyRef.current = lessonKey;
      lastMediaKeyRef.current = currentMediaKey;
      lastMediaStableRef.current = currentMediaStable;
      lastCourseUrlRef.current = currentCourseUrl;
    }
  }, [
    enabled,
    lessonKey,
    playerLessonKey,
    currentCourseUrl,
    currentMediaKey,
    currentMediaStable,
    liveFound,
    liveSeconds,
    livePaused,
    liveSeeking,
    liveRate
  ]);

  useEffect(() => {
    if (!enabled) return;
    const prev = autoCaptureRef.current;
    autoCaptureRef.current = {
      active: nextAutoActive,
      taskId: nextAutoTaskId,
      captureAudio: nextCaptureAudio,
      captureSessionId: nextCaptureSessionId,
      mediaKey: nextAutoMediaKey
    };

    if (nextAutoActive && nextAutoTaskId && nextCaptureAudio) {
      // P0-3: a gap backfill reuses the same taskId with a NEW capture session.
      // Reset chunkSeq whenever the session changes so `seq=1` starts fresh.
      const sessionChanged =
        sessionTaskIdRef.current !== nextAutoTaskId ||
        (nextCaptureSessionId !== null && nextCaptureSessionId !== captureSessionIdRef.current);
      if (sessionChanged) {
        const prevSessionTaskId = sessionTaskIdRef.current;
        const prevSessionCaptureId = captureSessionIdRef.current;
        const snap = pendingStopTailRef.current;
        const matchingSnap =
          snap &&
          prevSessionTaskId &&
          snap.taskId === prevSessionTaskId &&
          (snap.captureSessionId ?? null) === (prevSessionCaptureId ?? null)
            ? snap
            : null;
        if (matchingSnap && prevSessionTaskId && prev.active && prev.captureAudio && flushRef.current) {
          pendingStopTailRef.current = null;
          void flushRef.current(prevSessionTaskId, true, {
            videoStartSeconds: matchingSnap.segSnapshot.videoStart ?? undefined,
            videoEndSeconds: matchingSnap.segSnapshot.videoEnd || playbackSecondsRef.current,
            playbackRate: matchingSnap.segSnapshot.playbackRate,
            splitReason: prevSessionTaskId === nextAutoTaskId ? 'stop' : 'lesson_switch',
            courseUrl: matchingSnap.courseUrl || sessionCourseUrlRef.current || currentCourseUrl,
            mediaKey: matchingSnap.mediaKey ?? prev.mediaKey ?? matchingSnap.segSnapshot.mediaKey,
            ...(prevSessionCaptureId ? { captureSessionId: prevSessionCaptureId } : {}),
            preSnapshottedTail: {
              chunks: matchingSnap.chunks,
              sampleCount: matchingSnap.sampleCount,
              segSnapshot: matchingSnap.segSnapshot,
              quarantineEpoch: matchingSnap.quarantineEpoch,
              courseUrl: matchingSnap.courseUrl,
              mediaKey: matchingSnap.mediaKey
            }
          });
        } else {
          pendingStopTailRef.current = null;
        }
        sessionChunksRef.current = [];
        sessionSamplesRef.current = 0;
        sessionTaskIdRef.current = nextAutoTaskId;
        const boundMediaKey = nextAutoMediaKey ?? currentMediaKey;
        sessionMediaKeyRef.current = boundMediaKey;
        sessionLessonKeyRef.current = boundMediaKey
          ? `${playerLessonKey || currentCourseUrl}|${boundMediaKey}`
          : playerLessonKey;
        sessionCourseUrlRef.current = currentCourseUrl;
        pausedForLessonSwitchRef.current = false;
        chunkSeqRef.current = 0;
        captureSessionIdRef.current = nextCaptureSessionId;
        quarantineSessionKeyRef.current = `${nextAutoTaskId}|${nextCaptureSessionId ?? ''}`;
        quarantineEpochRef.current = nextRemoteQuarantineEpoch;
        lastRemoteQuarantineEpochRef.current = nextRemoteQuarantineEpoch;
        segmentQuarantineEpochRef.current = nextRemoteQuarantineEpoch;
        localQuarantineCutRef.current += 1;
        segmentQuarantineCutRef.current = localQuarantineCutRef.current;
        lastQuarantinedRef.current = nextQuarantined;
        segmentMetaRef.current = {
          videoStart:
            !playbackFoundRef.current ||
            playbackPausedRef.current ||
            playbackEndedRef.current ||
            playbackSeekingRef.current
              ? null
              : playbackSecondsRef.current,
          videoEnd: playbackSecondsRef.current,
          playbackRate: playbackRateRef.current,
          courseUrl: currentCourseUrl,
          mediaKey: boundMediaKey
        };
      }
      if (!listeningRef.current && !startingRef.current && startRef.current) {
        void startRef.current();
      }
    } else if (prev.active && prev.taskId && prev.captureAudio && !nextAutoActive) {
      const snap = pendingStopTailRef.current;
      const matchingSnap =
        snap &&
        snap.taskId === prev.taskId &&
        (snap.captureSessionId ?? null) === (prev.captureSessionId ?? null)
          ? snap
          : null;
      pendingStopTailRef.current = null;
      if (flushRef.current) {
        const seg = matchingSnap?.segSnapshot ?? segmentMetaRef.current;
        void flushRef.current(prev.taskId, true, {
          videoStartSeconds: seg.videoStart ?? undefined,
          videoEndSeconds: seg.videoEnd || playbackSecondsRef.current,
          playbackRate: seg.playbackRate,
          splitReason: 'stop',
          courseUrl: matchingSnap?.courseUrl || sessionCourseUrlRef.current || currentCourseUrl,
          mediaKey: matchingSnap?.mediaKey ?? prev.mediaKey ?? seg.mediaKey,
          ...(prev.captureSessionId ? { captureSessionId: prev.captureSessionId } : {}),
          ...(matchingSnap
            ? {
                preSnapshottedTail: {
                  chunks: matchingSnap.chunks,
                  sampleCount: matchingSnap.sampleCount,
                  segSnapshot: matchingSnap.segSnapshot,
                  quarantineEpoch: matchingSnap.quarantineEpoch,
                  courseUrl: matchingSnap.courseUrl,
                  mediaKey: matchingSnap.mediaKey
                }
              }
            : {})
        });
      }
      sessionTaskIdRef.current = null;
      sessionLessonKeyRef.current = '';
      sessionMediaKeyRef.current = null;
      sessionCourseUrlRef.current = '';
      pausedForLessonSwitchRef.current = false;
      captureSessionIdRef.current = null;
    }
  }, [
    enabled,
    nextAutoActive,
    nextAutoTaskId,
    nextCaptureAudio,
    nextCaptureSessionId,
    nextAutoMediaKey,
    lessonKey,
    playerLessonKey,
    currentCourseUrl,
    currentMediaKey
  ]);

  useEffect(() => {
    if (!enabled) return;
    const api = window.studydesk;
    if (!api) return;
    let disposed = false;
    let muteRestartRunning = false;
    let muteRestartPending = false;

    const report = (lastError: string | null = null): void => {
      if (disposed) return;
      const ring = ringRef.current;
      const playing =
        playbackFoundRef.current &&
        !playbackPausedRef.current &&
        !playbackEndedRef.current &&
        !playbackSeekingRef.current;
      const lastSampleAt = lastSampleAtRef.current;
      const stalled = Boolean(
        listeningRef.current &&
        playing &&
        lastSampleAt !== null &&
        Date.now() - lastSampleAt > AUDIO_STALL_THRESHOLD_MS
      );
      if (stalled && !stalledRef.current) {
        stalledRef.current = true;
        if (contextRef.current?.state === 'suspended') {
          void contextRef.current.resume().catch(() => undefined);
        }
      } else if (!stalled) {
        stalledRef.current = false;
      }
      api.reportAudioState({
        listening: listeningRef.current,
        ringSeconds: ring ? ring.availableSeconds : 0,
        sampleRate: ring ? ring.sampleRate : null,
        lastError:
          lastError ?? (stalled ? '音频采集静默停流（可能休眠或切换了耳机），正在尝试恢复' : null),
        ownerWindow: 'main',
        lastSampleAt,
        stalled,
        captureIntent: (() => {
          const intentId = captureIntentIdRef.current;
          if (!intentId) return null;
          const auto = autoCaptureRef.current;
          const mode =
            auto.active && auto.taskId && auto.captureAudio
              ? ('auto-distill' as const)
              : ('manual-ring' as const);
          return {
            intentId,
            active: true,
            mode,
            taskId: mode === 'auto-distill' ? auto.taskId : null,
            captureSessionId: mode === 'auto-distill' ? auto.captureSessionId : null,
            captureAudio: mode === 'manual-ring' ? true : auto.captureAudio
          };
        })()
      });
    };

    const flushDistillAudio = (
      taskId: string,
      final: boolean,
      flushOptions?: {
        videoStartSeconds?: number;
        videoEndSeconds?: number;
        playbackRate?: number;
        splitReason?: DistillAudioSplitReason;
        courseUrl?: string;
        mediaKey?: string | null;
        trimTailMs?: number;
        flushRequestId?: string;
        captureSessionId?: string;
        preSnapshottedTail?: {
          chunks: Float32Array[];
          sampleCount: number;
          segSnapshot: {
            videoStart: number | null;
            videoEnd: number;
            playbackRate: number;
            courseUrl: string;
            mediaKey: string | null;
          };
          quarantineEpoch: number;
          courseUrl: string;
          mediaKey: string | null;
        };
      }
    ): Promise<void> => {
      // Guard against stale flush calls from a superseded task/session before
      // snapshotting or clearing the active session's audio buffer.
      const currentTaskId = sessionTaskIdRef.current ?? autoCaptureRef.current.taskId ?? null;
      const currentCaptureSessionId =
        captureSessionIdRef.current ?? autoCaptureRef.current.captureSessionId ?? null;
      const requestedCaptureSessionId = flushOptions?.captureSessionId;
      if (!currentTaskId || currentTaskId !== taskId) {
        return Promise.resolve();
      }
      if (
        requestedCaptureSessionId &&
        currentCaptureSessionId &&
        requestedCaptureSessionId !== currentCaptureSessionId
      ) {
        return Promise.resolve();
      }
      if (requestedCaptureSessionId && !currentCaptureSessionId) {
        return Promise.resolve();
      }
      // Snapshot & clear synchronously BEFORE queuing IPC so concurrent chunks never interleave.
      const preTail = flushOptions?.preSnapshottedTail;
      const chunks = preTail ? preTail.chunks : sessionChunksRef.current;
      const sampleCount = preTail ? preTail.sampleCount : sessionSamplesRef.current;
      const segSnapshot = preTail ? { ...preTail.segSnapshot } : { ...segmentMetaRef.current };
      const chunkQuarantineEpoch = preTail
        ? preTail.quarantineEpoch
        : segmentQuarantineEpochRef.current;
      const chunkQuarantineCut = segmentQuarantineCutRef.current;
      const dropForQuarantine = preTail
        ? false
        : quarantinedRef.current ||
          chunkQuarantineCut !== localQuarantineCutRef.current ||
          chunkQuarantineEpoch !== quarantineEpochRef.current;
      const effectiveSendChunks = dropForQuarantine ? [] : chunks;
      const effectiveRawSampleCount = dropForQuarantine ? 0 : sampleCount;
      const chunkCourseUrl =
        flushOptions?.courseUrl ||
        preTail?.courseUrl ||
        segSnapshot.courseUrl ||
        currentCourseUrlRef.current ||
        sessionCourseUrlRef.current;
      const chunkMediaKey =
        normalizeMediaKey(flushOptions?.mediaKey) ??
        normalizeMediaKey(preTail?.mediaKey) ??
        normalizeMediaKey(segSnapshot.mediaKey) ??
        normalizeMediaKey(playbackMediaKeyRef.current) ??
        normalizeMediaKey(sessionMediaKeyRef.current);
      sessionChunksRef.current = [];
      sessionSamplesRef.current = 0;
      segmentMetaRef.current = {
        videoStart:
          !playbackFoundRef.current ||
          playbackPausedRef.current ||
          playbackEndedRef.current ||
          playbackSeekingRef.current
            ? null
            : playbackSecondsRef.current,
        videoEnd: playbackSecondsRef.current,
        playbackRate: playbackRateRef.current,
        courseUrl: currentCourseUrlRef.current || sessionCourseUrlRef.current,
        mediaKey: playbackMediaKeyRef.current ?? sessionMediaKeyRef.current
      };

      const sampleRate = ringRef.current?.sampleRate ?? contextRef.current?.sampleRate ?? 48000;
      const effectiveSampleCount = trimTailMillisecondsFromSamples(
        effectiveRawSampleCount,
        sampleRate,
        flushOptions?.trimTailMs
      );
      const durationSeconds = sampleRate > 0 ? effectiveSampleCount / sampleRate : 0;
      const rate = clampRate(
        flushOptions?.playbackRate ?? segSnapshot.playbackRate ?? playbackRateRef.current
      );
      const videoEndSeconds = Math.max(
        0,
        Number(
          flushOptions?.videoEndSeconds ?? segSnapshot.videoEnd ?? playbackSecondsRef.current
        ) || 0
      );
      const videoSpan = durationSeconds * rate;
      const computedStart =
        typeof flushOptions?.videoStartSeconds === 'number' &&
        Number.isFinite(flushOptions.videoStartSeconds)
          ? Math.max(0, flushOptions.videoStartSeconds)
          : segSnapshot.videoStart !== null
            ? Math.max(0, segSnapshot.videoStart)
            : Math.max(0, videoEndSeconds - videoSpan);
      const videoStartSeconds = Math.min(computedStart, videoEndSeconds);
      const splitReason: DistillAudioSplitReason =
        flushOptions?.splitReason ?? (final ? 'stop' : 'interval');
      chunkSeqRef.current += 1;
      const chunkSeq = chunkSeqRef.current;
      // P0-3: pin the session that produced this chunk; replay dedupe is keyed
      // on (taskId, captureSessionId, chunkSeq) so a backfill starting again at
      // seq=1 is never mistaken for a duplicate of a prior session.
      const captureSessionId = flushOptions?.captureSessionId ?? captureSessionIdRef.current;
      const flushRequestId = flushOptions?.flushRequestId;

      const sendWork = async (): Promise<void> => {
        if (!api.submitDistillAudioChunk) return;
        if (effectiveSampleCount === 0 || durationSeconds < 0.5) {
          if (final) {
            const emptyFinalPayload = {
              taskId,
              wav: new Uint8Array(0),
              durationSeconds: 0,
              windowEndSeconds: videoEndSeconds,
              videoStartSeconds,
              videoEndSeconds,
              playbackRate: rate,
              splitReason,
              chunkSeq,
              courseUrl: chunkCourseUrl || undefined,
              mediaKey: chunkMediaKey || undefined,
              ...(captureSessionId ? { captureSessionId } : {}),
              ...(flushRequestId ? { flushRequestId } : {}),
              sampleRate: TARGET_SAMPLE_RATE,
              final: true
            };
            await api.submitDistillAudioChunk(emptyFinalPayload).catch(() => undefined);
          }
          return;
        }

        try {
          const merged =
            effectiveSampleCount === effectiveRawSampleCount
              ? concatFloat32(effectiveSendChunks, effectiveRawSampleCount)
              : concatFloat32(effectiveSendChunks, effectiveRawSampleCount).subarray(
                  0,
                  effectiveSampleCount
                );
          const downsampled = downsampleTo16k(merged, sampleRate);
          const wav = encodeWav16Bit(downsampled, TARGET_SAMPLE_RATE);
          const payload = {
            taskId,
            wav,
            durationSeconds,
            windowEndSeconds: videoEndSeconds,
            videoStartSeconds,
            videoEndSeconds,
            playbackRate: rate,
            splitReason,
            chunkSeq,
            courseUrl: chunkCourseUrl || undefined,
            mediaKey: chunkMediaKey || undefined,
            quarantineEpoch: chunkQuarantineEpoch,
            ...(captureSessionId ? { captureSessionId } : {}),
            ...(flushRequestId ? { flushRequestId } : {}),
            sampleRate: TARGET_SAMPLE_RATE,
            final
          };
          let res = await api.submitDistillAudioChunk(payload);
          // If fast persist-ACK failed transiently (not a lesson-mismatch rejection), retry once (R2).
          if ((!res?.ok || res.persisted === false) && !res?.error?.includes('已切换')) {
            await new Promise((resolve) => window.setTimeout(resolve, 250));
            res = await api.submitDistillAudioChunk(payload);
          }
          if (!res?.ok || res.persisted === false) {
            report(res?.error || `后台音频分片 #${chunkSeq} 持久化失败`);
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          report(`后台音频分片 #${chunkSeq} 发送异常：${msg}`);
        }
      };

      // Serialize uploads so a `final: true` packet can NEVER arrive before the preceding audio chunk (P0-2).
      const chained = flushChainRef.current.then(sendWork, sendWork);
      flushChainRef.current = chained;
      return chained;
    };
    flushRef.current = flushDistillAudio;

    const start = async (preserveRing = false): Promise<void> => {
      if (disposed || listeningRef.current || startingRef.current) return;
      startingRef.current = true;
      initGenRef.current += 1;
      const myGen = initGenRef.current;
      let stream: MediaStream | null = null;
      let context: AudioContext | null = null;
      const isStale = (): boolean => disposed || myGen !== initGenRef.current;
      try {
        // P1-03: publish this hook's live capture intent BEFORE requesting
        // display media; main denies any request that has not seen it.
        report();
        stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
        if (isStale()) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        const audioTracks = stream.getAudioTracks();
        stream.getVideoTracks().forEach((track) => track.stop());
        if (audioTracks.length === 0) {
          stream.getTracks().forEach((track) => track.stop());
          throw new Error('没有拿到课程声音轨道');
        }
        const audioTrack = audioTracks[0];
        if (!audioTrack) throw new Error('没有拿到课程声音轨道');

        context = new AudioContext();
        if (context.state === 'suspended') {
          await context.resume().catch(() => undefined);
        }
        if (isStale()) {
          stream.getTracks().forEach((track) => track.stop());
          await context.close().catch(() => undefined);
          return;
        }
        const moduleUrl = URL.createObjectURL(
          new Blob([WORKLET_SOURCE], { type: 'application/javascript' })
        );
        try {
          await context.audioWorklet.addModule(moduleUrl);
        } finally {
          URL.revokeObjectURL(moduleUrl);
        }
        if (isStale()) {
          stream.getTracks().forEach((track) => track.stop());
          await context.close().catch(() => undefined);
          return;
        }
        const source = context.createMediaStreamSource(new MediaStream([audioTrack]));
        const tap = new AudioWorkletNode(context, 'studydesk-tap');
        const silentGain = context.createGain();
        silentGain.gain.value = 0;
        source.connect(tap);
        tap.connect(silentGain);
        silentGain.connect(context.destination);

        // Preserve existing 30s ring buffer across mute-toggle restarts (Round 1 P0-4).
        const ring =
          preserveRing && ringRef.current && ringRef.current.sampleRate === context.sampleRate
            ? ringRef.current
            : new AudioRingBuffer(context.sampleRate, AUDIO_BUFFER_SECONDS);
        if (ring !== ringRef.current) {
          ringTotalSamplesRef.current = 0;
          ringSpansRef.current = [];
        }

        const activeContext = context;
        tap.port.onmessage = (event: MessageEvent<Float32Array>) => {
          if (isStale()) return;
          const data = event.data;
          lastSampleAtRef.current = Date.now();
          stalledRef.current = false;

          const auto = autoCaptureRef.current;
          const gate = deriveAudioGate({
            found: playbackFoundRef.current,
            paused: playbackPausedRef.current,
            ended: playbackEndedRef.current,
            seeking: playbackSeekingRef.current,
            autoActive: auto.active,
            captureAudio: auto.captureAudio,
            mediaKey: playbackMediaKeyRef.current,
            taskMediaKey: sessionMediaKeyRef.current ?? auto.mediaKey,
            pausedForLessonSwitch: pausedForLessonSwitchRef.current,
            quarantined: quarantinedRef.current
          });

          // Gate paused/seeking silence BEFORE pushing into the manual ring buffer (Round 1 P0-4).
          if (gate.allowRing) {
            const sampleStart = ringTotalSamplesRef.current;
            const sampleEnd = sampleStart + data.length;
            ring.push(data);
            ringTotalSamplesRef.current = sampleEnd;

            const rate = playbackRateRef.current;
            const videoEnd = playbackSecondsRef.current;
            const spanSeconds = (data.length / ring.sampleRate) * rate;
            const videoStart = Math.max(0, videoEnd - spanSeconds);
            const spans = ringSpansRef.current;
            const tail = spans[spans.length - 1];
            const continuous =
              tail &&
              Math.abs(tail.playbackRate - rate) < 0.05 &&
              Math.abs(videoStart - tail.videoEnd) < 2.0 &&
              sampleStart === tail.sampleEnd;
            if (continuous && tail) {
              tail.sampleEnd = sampleEnd;
              tail.videoEnd = Math.max(tail.videoEnd, videoEnd);
            } else {
              spans.push({
                sampleStart,
                sampleEnd,
                videoStart,
                videoEnd,
                playbackRate: rate
              });
            }
            const minSample = Math.max(0, sampleEnd - ring.capacitySamples);
            while (spans.length > 0 && (spans[0]?.sampleEnd ?? 0) <= minSample) {
              spans.shift();
            }
          }

          if (gate.allowAuto && auto.taskId) {
            // P0-3: same taskId + new captureSessionId (gap backfill) still resets chunkSeq.
            if (
              sessionTaskIdRef.current !== auto.taskId ||
              (auto.captureSessionId !== null &&
                auto.captureSessionId !== captureSessionIdRef.current)
            ) {
              sessionChunksRef.current = [];
              sessionSamplesRef.current = 0;
              sessionTaskIdRef.current = auto.taskId;
              const boundMediaKey = auto.mediaKey ?? playbackMediaKeyRef.current;
              const canonicalUrl = canonicalizeLessonUrl(currentCourseUrlRef.current);
              sessionMediaKeyRef.current = boundMediaKey;
              sessionLessonKeyRef.current = boundMediaKey
                ? `${canonicalUrl || currentCourseUrlRef.current}|${boundMediaKey}`
                : canonicalUrl;
              sessionCourseUrlRef.current = currentCourseUrlRef.current;
              pausedForLessonSwitchRef.current = false;
              chunkSeqRef.current = 0;
              captureSessionIdRef.current = auto.captureSessionId;
              segmentMetaRef.current = {
                videoStart: playbackSecondsRef.current,
                videoEnd: playbackSecondsRef.current,
                playbackRate: playbackRateRef.current,
                courseUrl: currentCourseUrlRef.current,
                mediaKey: boundMediaKey
              };
            }
            if (segmentMetaRef.current.videoStart === null) {
              segmentMetaRef.current.videoStart = playbackSecondsRef.current;
              segmentMetaRef.current.playbackRate = playbackRateRef.current;
            }
            if (!segmentMetaRef.current.courseUrl) {
              segmentMetaRef.current.courseUrl = currentCourseUrlRef.current;
            }
            if (!segmentMetaRef.current.mediaKey) {
              segmentMetaRef.current.mediaKey = auto.mediaKey ?? playbackMediaKeyRef.current;
            }
            segmentMetaRef.current.videoEnd = playbackSecondsRef.current;
            if (sessionSamplesRef.current === 0) {
              segmentQuarantineEpochRef.current = quarantineEpochRef.current;
              segmentQuarantineCutRef.current = localQuarantineCutRef.current;
            }
            sessionChunksRef.current.push(new Float32Array(data));
            sessionSamplesRef.current += data.length;
            const chunkLimitSeconds = targetWallChunkSeconds(segmentMetaRef.current.playbackRate);
            if (sessionSamplesRef.current >= activeContext.sampleRate * chunkLimitSeconds) {
              void flushDistillAudio(auto.taskId, false, {
                splitReason: 'interval',
                mediaKey: segmentMetaRef.current.mediaKey
              });
            }
          }
        };

        audioTrack.addEventListener('ended', () => {
          if (isStale()) return;
          listeningRef.current = false;
          report('课程音频轨已结束');
        });
        audioTrack.addEventListener('mute', () => {
          if (isStale()) return;
          report('课程音频轨暂时静音/中断');
        });
        context.addEventListener('statechange', () => {
          if (isStale()) return;
          if (activeContext.state === 'suspended') {
            void activeContext.resume().catch(() => undefined);
          }
        });

        ringRef.current = ring;
        contextRef.current = context;
        streamRef.current = stream;
        lastSampleAtRef.current = Date.now();
        listeningRef.current = true;
        startingRef.current = false;
        report();
        if (!disposed && !muteRestartRunning && muteRestartPending) {
          void restartForMuteToggle();
        }
      } catch (error) {
        stream?.getTracks().forEach((track) => track.stop());
        if (context) {
          void context.close().catch(() => undefined);
        }
        if (myGen === initGenRef.current) {
          startingRef.current = false;
        }
        const message = error instanceof Error ? error.message : String(error);
        report(message);
      }
    };
    startRef.current = () => start(false);

    const restartForMuteToggle = async (): Promise<void> => {
      if (muteRestartRunning) {
        muteRestartPending = true;
        return;
      }
      muteRestartRunning = true;
      try {
        do {
          muteRestartPending = false;
          initGenRef.current += 1;
          streamRef.current?.getTracks().forEach((track) => track.stop());
          streamRef.current = null;
          await contextRef.current?.close().catch(() => undefined);
          contextRef.current = null;
          listeningRef.current = false;
          startingRef.current = false;
          report();
          if (!disposed) {
            await start(true);
          }
        } while (!disposed && muteRestartPending);
      } finally {
        muteRestartRunning = false;
      }
    };
    restartRef.current = restartForMuteToggle;

    const grab = async (cardId: string, seconds: number, requestId?: string): Promise<void> => {
      const ring = ringRef.current;
      try {
        if (!ring || ring.availableSeconds < 1) {
          await api.submitAudio({
            cardId,
            requestId,
            wav: new Uint8Array(0),
            durationSeconds: 0,
            sampleRate: TARGET_SAMPLE_RATE
          });
          return;
        }
        const taken = ring.latestSamples(seconds);
        const totalSamples = ringTotalSamplesRef.current;
        const takeStart = Math.max(0, totalSamples - taken.length);
        const takeEnd = totalSamples;
        const segments: AudioSubmitSegment[] = [];
        for (const span of ringSpansRef.current) {
          const overlapStart = Math.max(span.sampleStart, takeStart);
          const overlapEnd = Math.min(span.sampleEnd, takeEnd);
          if (overlapEnd <= overlapStart) continue;
          const totalSpanSamples = Math.max(1, span.sampleEnd - span.sampleStart);
          const startFrac = (overlapStart - span.sampleStart) / totalSpanSamples;
          const endFrac = (overlapEnd - span.sampleStart) / totalSpanSamples;
          const vStart = span.videoStart + (span.videoEnd - span.videoStart) * startFrac;
          const vEnd = span.videoStart + (span.videoEnd - span.videoStart) * endFrac;
          segments.push({
            videoStartSeconds: Math.max(0, Math.round(vStart * 100) / 100),
            videoEndSeconds: Math.max(0, Math.round(vEnd * 100) / 100),
            playbackRate: span.playbackRate,
            durationSeconds: (overlapEnd - overlapStart) / ring.sampleRate,
            wavOffsetSeconds: (overlapStart - takeStart) / ring.sampleRate
          });
        }
        const firstSeg = segments[0];
        const lastSeg = segments[segments.length - 1];
        const downsampled = downsampleTo16k(taken, ring.sampleRate);
        const wav = encodeWav16Bit(downsampled, TARGET_SAMPLE_RATE);
        await api.submitAudio({
          cardId,
          requestId,
          wav,
          durationSeconds: taken.length / ring.sampleRate,
          sampleRate: TARGET_SAMPLE_RATE,
          videoStartSeconds: firstSeg?.videoStartSeconds,
          videoEndSeconds: lastSeg?.videoEndSeconds,
          playbackRate: lastSeg?.playbackRate ?? playbackRateRef.current,
          segments: segments.length > 0 ? segments : undefined
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // Always reply with empty payload so main unlocks grabbing even if encoding threw (W06).
        await api
          .submitAudio({
            cardId,
            requestId,
            wav: new Uint8Array(0),
            durationSeconds: 0,
            sampleRate: TARGET_SAMPLE_RATE
          })
          .catch(() => undefined);
        report(message);
      }
    };
    grabRef.current = grab;

    const unsubscribeGrab = api.onAudioGrabRequest(({ cardId, seconds, requestId }) => {
      if (grabRef.current) void grabRef.current(cardId, seconds, requestId);
    });
    const unsubscribeFlush = api.onDistillAudioFlush?.((payload) => {
      const { taskId, reason } = payload;
      const flushMeta = payload as {
        flushRequestId?: unknown;
        captureSessionId?: unknown;
        mediaKey?: unknown;
        trimTailMs?: unknown;
      };
      const flushRequestId =
        typeof flushMeta.flushRequestId === 'string' && flushMeta.flushRequestId.trim()
          ? flushMeta.flushRequestId.trim()
          : undefined;
      const captureSessionId =
        typeof flushMeta.captureSessionId === 'string' && flushMeta.captureSessionId.trim()
          ? flushMeta.captureSessionId.trim()
          : undefined;
      const mediaKey =
        typeof flushMeta.mediaKey === 'string' && flushMeta.mediaKey.trim()
          ? flushMeta.mediaKey.trim()
          : undefined;
      const trimTailMs =
        typeof flushMeta.trimTailMs === 'number' && Number.isFinite(flushMeta.trimTailMs)
          ? Math.max(0, flushMeta.trimTailMs)
          : undefined;
      if (taskId && flushRef.current) {
        // Reject stale flush requests BEFORE pausing accumulation or clearing buffers.
        const currentTaskId = sessionTaskIdRef.current ?? autoCaptureRef.current.taskId ?? null;
        const currentCaptureSessionId =
          captureSessionIdRef.current ?? autoCaptureRef.current.captureSessionId ?? null;
        if (!currentTaskId || currentTaskId !== taskId) {
          return;
        }
        if (
          captureSessionId &&
          currentCaptureSessionId &&
          captureSessionId !== currentCaptureSessionId
        ) {
          return;
        }
        if (captureSessionId && !currentCaptureSessionId) {
          return;
        }
        // Iron law: synchronously close audio accumulation on flush boundary before IPC send.
        if (reason === 'stop' || reason === 'lesson_switch' || reason === 'media_switch') {
          pausedForLessonSwitchRef.current = true;
        }
        const splitReason: DistillAudioSplitReason =
          reason === 'stop' ? 'stop' : reason === 'media_switch' ? 'media_switch' : 'lesson_switch';
        void flushRef.current(taskId, true, {
          splitReason,
          ...(mediaKey ? { mediaKey } : {}),
          ...(trimTailMs ? { trimTailMs } : {}),
          ...(flushRequestId ? { flushRequestId } : {}),
          ...(captureSessionId ? { captureSessionId } : {})
        });
      }
    });
    const unsubscribeMute = api.onAudioOutputMuteChanged?.(() => {
      if (muteRestartRunning || startingRef.current) {
        muteRestartPending = true;
        return;
      }
      if (listeningRef.current && restartRef.current) {
        void restartRef.current();
      }
    });
    const onDeviceChange = (): void => {
      if (!disposed && contextRef.current?.state === 'suspended') {
        void contextRef.current.resume().catch(() => undefined);
      }
    };
    navigator.mediaDevices?.addEventListener?.('devicechange', onDeviceChange);
    const reportTimer = window.setInterval(() => report(), 1000);
    const retry = (): void => {
      if (!listeningRef.current && !startingRef.current) void start(true);
    };
    window.addEventListener('pointerdown', retry, true);
    window.addEventListener('keydown', retry, true);
    void start(false);

    return () => {
      disposed = true;
      initGenRef.current += 1;
      // P1-03: revoke this hook's display-media intent on unmount/rebuild.
      api.reportAudioState({
        listening: false,
        ringSeconds: 0,
        sampleRate: null,
        lastError: null,
        ownerWindow: 'main',
        stalled: false,
        captureIntent: null
      });
      unsubscribeGrab();
      unsubscribeFlush?.();
      unsubscribeMute?.();
      navigator.mediaDevices?.removeEventListener?.('devicechange', onDeviceChange);
      window.clearInterval(reportTimer);
      window.removeEventListener('pointerdown', retry, true);
      window.removeEventListener('keydown', retry, true);
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      void contextRef.current?.close().catch(() => undefined);
      contextRef.current = null;
      listeningRef.current = false;
      startingRef.current = false;
      grabRef.current = null;
      startRef.current = null;
      restartRef.current = null;
      flushRef.current = null;
    };
  }, [enabled]);

  const grab = useCallback((cardId: string, seconds: number, requestId?: string): Promise<void> => {
    return grabRef.current ? grabRef.current(cardId, seconds, requestId) : Promise.resolve();
  }, []);

  return { grab };
}
