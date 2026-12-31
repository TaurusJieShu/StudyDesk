import crypto from 'node:crypto';
import type { CardWithMeta } from '../store/studyStore';
import type { TranscriptSegment } from '../transcript/segment';
import { resolveAuthoritativeDurationSeconds } from '../../shared/duration';
import { canonicalizeLessonUrl } from '../../shared/url';
import type {
  PackBuild,
  PackManifest,
  VpmAsrInfo,
  VpmCoverage,
  VpmSegment,
  VpmScene,
  VpmTranscriptCoverage,
  VpmTranscriptStatus,
  VpmTranscriptWindow
} from './types';

export function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function formatMmss(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(total / 60);
  const secs = String(total % 60).padStart(2, '0');
  return `${minutes}:${secs}`;
}

export function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(total / 60);
  const secs = String(total % 60).padStart(2, '0');
  return `${minutes}:${secs}`;
}

function safeVideoSegment(value: string): string {
  const cleaned = value
    .split('')
    .filter((char) => char >= ' ')
    .join('')
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return cleaned || 'course';
}

export function packIdFor(
  day: string,
  course: string,
  courseUrl: string,
  mediaKey?: string | null
): string {
  const canonicalUrl = courseUrl.trim() ? canonicalizeLessonUrl(courseUrl) : courseUrl;
  const key =
    typeof mediaKey === 'string' && mediaKey.trim()
      ? `${day}\u0000${course}\u0000${canonicalUrl}\u0000${mediaKey.trim()}`
      : `${day}\u0000${course}\u0000${canonicalUrl}`;
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 32);
}

const PACK_ID_RE = /^[0-9a-f]{32}$/;

export function isPackId(value: unknown): value is string {
  return typeof value === 'string' && PACK_ID_RE.test(value);
}

/**
 * Task-scoped pack ID: derived from the canonical legacy pack key plus the
 * owning task ID, so two captures of the same URL (for example a 抖音 feed that
 * never changes its URL) own independent mutable material pools.
 */
export function taskPackIdFor(
  taskId: string,
  day: string,
  course: string,
  courseUrl: string,
  mediaKey?: string | null
): string {
  const base = packIdFor(day, course, courseUrl, mediaKey);
  return crypto
    .createHash('sha256')
    .update(`task-pack\u0000${base}\u0000${taskId.trim()}`)
    .digest('hex')
    .slice(0, 32);
}

/**
 * Allocates an isolated task-level pack ID, including for the first task,
 * so a later capture never inherits the deleted task's material pool.
 */
export function allocateTaskPackId(input: {
  taskId: string;
  day: string;
  course: string;
  courseUrl: string;
  mediaKey?: string | null;
  existingPackIds?: Iterable<string>;
}): string {
  const used = new Set<string>();
  for (const value of input.existingPackIds ?? []) {
    if (isPackId(value)) used.add(value);
  }
  // Task-scoped IDs prevent a newly captured task from inheriting orphaned evidence.
  const scoped = taskPackIdFor(
    input.taskId,
    input.day,
    input.course,
    input.courseUrl,
    input.mediaKey
  );
  if (!used.has(scoped)) return scoped;
  let salt = 1;
  let candidate = scoped;
  while (used.has(candidate)) {
    candidate = crypto
      .createHash('sha256')
      .update(`${scoped}\u0000${salt}`)
      .digest('hex')
      .slice(0, 32);
    salt += 1;
  }
  return candidate;
}

export interface CardPackResolutionOptions {
  /**
   * Maps a card's owning taskId to the task's authoritative packId. Without a
   * resolver (legacy callers/tests) cards keep grouping by the historical
   * (day, course, URL) pack ID.
   */
  resolveTaskPackId?: (taskId: string) => string | null | undefined;
}

export function resolveCardPackId(
  card: Pick<CardWithMeta, 'day' | 'course' | 'courseUrl' | 'taskId'>,
  options: CardPackResolutionOptions = {}
): string {
  const taskId = typeof card.taskId === 'string' ? card.taskId.trim() : '';
  if (taskId && options.resolveTaskPackId) {
    const resolved = options.resolveTaskPackId(taskId);
    if (isPackId(resolved)) return resolved;
  }
  return packIdFor(card.day, card.course, card.courseUrl);
}

function createdSeconds(card: CardWithMeta): number {
  const parsed = Date.parse(card.created);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : 0;
}

function isCaptionSource(source: string | null): boolean {
  if (!source) return false;
  const lower = source.toLowerCase();
  return lower.includes('caption') || lower.includes('srt');
}

function isFiniteTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** Slack around the captured audio window used by the legacy absolute-time heuristic (R4/M14). */
export const LEGACY_ABSOLUTE_SLACK_SECONDS = 15;

/**
 * Explicit coordinate frame shared by VPM packs and Markdown material exports
 * (R4/M14). `window_relative` times get `offset` added; `course_absolute`
 * times are already on the lesson timeline and must never be offset twice.
 */
export interface TranscriptTimeFrame {
  caption: boolean;
  timebase: string;
  timebaseEstimated: boolean;
  audioWindowStart: number | null;
  audioWindowStartKnown: boolean;
  audioDurationSeconds: number | null;
  /** Offset added to window-relative segment start seconds. */
  offset: number;
  /** True when stored segment times are already course-absolute seconds. */
  absolute: boolean;
  /** Legacy cards (no transcriptTimeBase) need per-segment double-offset protection. */
  legacyAbsoluteHeuristic: boolean;
}

/**
 * Legacy cards (written before `transcriptTimeBase` existed) may hold either
 * window-relative seconds or already-absolute course seconds. A finite time
 * that falls inside `[audioWindowStart, audioWindowStart + duration + 15]`
 * while the real window starts after 0 is treated as already-absolute so we
 * never add the window start a second time.
 */
export function legacySegmentLooksAbsolute(
  time: number,
  windowStart: number | null,
  windowDuration: number | null
): boolean {
  if (windowStart === null || windowDuration === null) return false;
  if (!(windowStart > 0) || !(windowDuration > 0)) return false;
  if (!Number.isFinite(time)) return false;
  return (
    time >= windowStart && time <= windowStart + windowDuration + LEGACY_ABSOLUTE_SLACK_SECONDS
  );
}

export function resolveTranscriptTimeFrame(card: CardWithMeta): TranscriptTimeFrame {
  const caption = isCaptionSource(card.transcriptSource);
  const audioWindowStartKnown =
    typeof card.audioWindowStart === 'number' && Number.isFinite(card.audioWindowStart);
  const audioWindowStart = audioWindowStartKnown ? card.audioWindowStart : null;
  const audioDurationSeconds =
    typeof card.audioDurationSeconds === 'number' &&
    Number.isFinite(card.audioDurationSeconds) &&
    card.audioDurationSeconds > 0
      ? card.audioDurationSeconds
      : null;
  if (caption) {
    return {
      caption: true,
      timebase: 'captions_absolute',
      timebaseEstimated: false,
      audioWindowStart,
      audioWindowStartKnown,
      audioDurationSeconds,
      offset: 0,
      absolute: true,
      legacyAbsoluteHeuristic: false
    };
  }
  if (card.transcriptTimeBase === 'course_absolute') {
    return {
      caption: false,
      timebase: 'course_absolute',
      timebaseEstimated: false,
      audioWindowStart,
      audioWindowStartKnown,
      audioDurationSeconds,
      offset: 0,
      absolute: true,
      legacyAbsoluteHeuristic: false
    };
  }
  const legacyUnmarked = card.transcriptTimeBase !== 'window_relative';
  if (legacyUnmarked && audioWindowStart !== null && audioDurationSeconds !== null) {
    let absoluteCount = 0;
    let relativeCount = 0;
    for (const segment of card.transcript) {
      if (!segment || !isFiniteTimestamp(segment.time)) continue;
      if (legacySegmentLooksAbsolute(segment.time, audioWindowStart, audioDurationSeconds)) {
        absoluteCount += 1;
      } else {
        relativeCount += 1;
      }
    }
    if (absoluteCount > 0 && relativeCount === 0) {
      return {
        caption: false,
        timebase: 'legacy_absolute',
        timebaseEstimated: false,
        audioWindowStart,
        audioWindowStartKnown,
        audioDurationSeconds,
        offset: 0,
        absolute: true,
        legacyAbsoluteHeuristic: true
      };
    }
    if (absoluteCount > 0) {
      return {
        caption: false,
        timebase: 'legacy_absolute_window_mixed',
        timebaseEstimated: false,
        audioWindowStart,
        audioWindowStartKnown,
        audioDurationSeconds,
        offset: audioWindowStart,
        absolute: false,
        legacyAbsoluteHeuristic: true
      };
    }
  }
  return {
    caption: false,
    timebase: audioWindowStart !== null ? 'audio_window_offset' : 'assumed_window_start_0',
    timebaseEstimated: audioWindowStart === null,
    audioWindowStart,
    audioWindowStartKnown,
    audioDurationSeconds,
    offset: audioWindowStart ?? 0,
    absolute: false,
    legacyAbsoluteHeuristic:
      legacyUnmarked && audioWindowStart !== null && audioDurationSeconds !== null
  };
}

/** Maps a stored finite segment time to lesson-timeline seconds without double-offset. */
export function transcriptSegmentStartSeconds(
  frame: TranscriptTimeFrame,
  segmentTime: number
): number {
  if (frame.absolute) return segmentTime;
  if (
    frame.legacyAbsoluteHeuristic &&
    legacySegmentLooksAbsolute(segmentTime, frame.audioWindowStart, frame.audioDurationSeconds)
  ) {
    return segmentTime;
  }
  return frame.offset + segmentTime;
}

/**
 * M03: immutable content-addressed segment id. Inserting a sentence before an
 * existing one must never change the existing sentence's id.
 */
export function stableSegmentIdFor(
  cardId: string,
  time: number,
  text: string,
  occurrence = 0,
  materialIdentity = ''
): string {
  const normalizedText = transcriptDuplicateKey(text);
  const material = typeof materialIdentity === 'string' ? materialIdentity.trim() : '';
  // M03: bind the id to the card AND its audio/chunk source so two different
  // audio chunks that both say the same sentence at 0s never collide.
  const base = material
    ? `${cardId}|${material}|${Math.round(time * 10)}|${normalizedText}`
    : `${cardId}|${Math.round(time * 10)}|${normalizedText}`;
  const payload = occurrence > 0 ? `${base}|${occurrence}` : base;
  return crypto.createHash('sha1').update(payload).digest('hex').slice(0, 12);
}

/**
 * P1-5: every exported segment id is namespaced by its owning card from the
 * very first pack build. Adding or removing sibling cards can therefore never
 * rewrite an existing card's segment_id, and distinct cards can never collide
 * even when they persist the same ASR segment id. Ids that already carry their
 * own card prefix are kept as-is to avoid double-prefixing.
 */
function cardScopedSegmentId(cardId: string, baseSegmentId: string): string {
  const prefix = `${cardId}:`;
  return baseSegmentId.startsWith(prefix) ? baseSegmentId : `${prefix}${baseSegmentId}`;
}

/**
 * Classifies the recorded transcript source honestly. Only engines known to
 * run on this machine are reported as `local`; a user-configured remote /
 * OpenAI-compatible endpoint is `remote` and must never be disguised as local
 * (A08).
 */
export function classifyAsrSource(source: string): 'local' | 'remote' | 'srt' | 'other' {
  if (isCaptionSource(source)) return 'srt';
  const lower = source.toLowerCase();
  if (
    /(openai|remote|newapi|azure|deepgram|groq|elevenlabs|assemblyai|endpoint|https?:)/.test(lower)
  ) {
    return 'remote';
  }
  if (
    /(whisper-cli|whisper\.cpp|whispercpp|faster-whisper|macos-speech|macos speech|local|本机)/.test(
      lower
    )
  ) {
    return 'local';
  }
  if (/(synthetic|demo|stub|mock|fixture)/.test(lower)) return 'other';
  // Unknown non-caption engines are never claimed as local; treat them as
  // external unless explicitly synthetic/unknown-only.
  return 'other';
}

/** A card without real visual content must never enter scenes / frames (A02). */
export function isVisualCard(card: CardWithMeta): boolean {
  return card.audioOnly !== true && card.hasImage !== false;
}

export function cardFrameOrigin(card: CardWithMeta): 'manual' | 'distill' {
  if (card.track === 'distill') return 'distill';
  if (card.captureSource && /(auto|distill)/i.test(card.captureSource)) return 'distill';
  return 'manual';
}

function mergeRanges(ranges: Array<[number, number]>, slack: number): Array<[number, number]> {
  const sorted = ranges
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1] + slack) {
      last[1] = Math.max(last[1], range[1]);
    } else {
      merged.push([range[0], range[1]]);
    }
  }
  return merged;
}

/** Identical transcript text within ±1.5s from overlapping audio windows is one line. */
export const DUPLICATE_TRANSCRIPT_WINDOW_SECONDS = 1.5;

function timelineAnchor(card: CardWithMeta): number {
  return Number.isFinite(card.anchorSeconds) ? card.anchorSeconds : 0;
}

/** Chronological frame order: video time ascending, deterministic tie-break on card_id. */
function compareCardsByTimeline(a: CardWithMeta, b: CardWithMeta): number {
  return (
    timelineAnchor(a) - timelineAnchor(b) ||
    a.id.localeCompare(b.id) ||
    a.created.localeCompare(b.created)
  );
}

/** Collapses whitespace, case and full-width differences so one ASR line matches across chunks. */
function transcriptDuplicateKey(text: string): string {
  return text.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

interface CardTranscriptBuild {
  card: CardWithMeta;
  caption: boolean;
  timebase: string;
  timebaseEstimated: boolean;
  coverageRanges?: Array<[number, number]>;
  coverageChunkPlaybackRates?: Array<number | undefined>;
  coverageFromFallback?: boolean;
  segments: Array<{
    start: number;
    end: number;
    text: string;
    localIndex: number;
    timeEstimated: boolean;
    segmentId: string;
  }>;
  window: VpmTranscriptWindow;
}

export interface TaskAudioChunkSpan {
  cardId: string;
  chunkIndex: number;
  startSec: number | null;
  endSec: number | null;
  status: string;
  source: string;
  segments?: ReadonlyArray<TranscriptSegment>;
  playbackRate?: number | null;
}

function validPlaybackRate(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? round3(value)
    : undefined;
}

function resolveAsrNormalizedTo1x(card: CardWithMeta): boolean | undefined {
  if (card.audioNormalized === true || card.audioAsrNormalizedTo1x === true) return true;
  if (card.audioAsrNormalizedTo1x === false) return false;
  return undefined;
}

function validRawDurationSeconds(card: CardWithMeta): number | undefined {
  return typeof card.audioRawDurationSeconds === 'number' &&
    Number.isFinite(card.audioRawDurationSeconds) &&
    card.audioRawDurationSeconds >= 0
    ? round3(card.audioRawDurationSeconds)
    : undefined;
}

export interface BuildPacksOptions {
  /** Optional chunk ledger lookup for provenance and coverage fallback. */
  resolveTaskAudioChunks?: (taskId: string) => ReadonlyArray<TaskAudioChunkSpan>;
  /** Optional taskId → authoritative packId mapping for task-level pack isolation. */
  resolveTaskPackId?: (taskId: string) => string | null | undefined;
  /** Explicit pack ID override (used after grouping cards into one task pack). */
  packId?: string;
}

function rangesContainPoint(
  ranges: ReadonlyArray<[number, number]>,
  point: number
): [number, number] | null {
  for (const [start, end] of ranges) {
    if (point >= start && point < end) return [start, end];
  }
  return null;
}

export interface MappedTranscriptSegment {
  /** Video-timeline seconds when the start is known (or captions); otherwise window-relative seconds. */
  time: number;
  text: string;
  timeEstimated: boolean;
  /** True when `time` is NOT a video-timeline second (audio window start unknown). */
  startUnknown: boolean;
}

export interface MappedCardTranscript {
  caption: boolean;
  timebase: string;
  timebaseEstimated: boolean;
  audioWindowStart: number | null;
  audioWindowStartKnown: boolean;
  audioDurationSeconds: number | null;
  segments: MappedTranscriptSegment[];
}

/**
 * Shared VPM timeline mapping used by material exports (M14): captions are
 * already absolute video time, audio-window transcripts are offset by
 * audioWindowStart when known, and unknown start are explicitly marked
 * instead of being presented as lesson time.
 */
export function mapCardTranscriptTimes(card: CardWithMeta): MappedCardTranscript {
  const frame = resolveTranscriptTimeFrame(card);
  const base = frame.caption ? 0 : (frame.audioWindowStart ?? 0);
  const timebase = frame.timebase;
  const timebaseEstimated = frame.timebaseEstimated;
  const startUnknown = !frame.absolute && frame.audioWindowStart === null;
  const segments: MappedTranscriptSegment[] = [];
  let lastEnd = base;
  for (const segment of card.transcript) {
    const text = typeof segment?.text === 'string' ? segment.text.trim() : '';
    if (!text) continue;
    const timeKnown = isFiniteTimestamp(segment.time);
    const rawStart = timeKnown
      ? transcriptSegmentStartSeconds(frame, segment.time)
      : Math.max(base, lastEnd);
    const rounded = round3(rawStart);
    segments.push({
      time: rounded,
      text,
      timeEstimated: !timeKnown || timebaseEstimated || segment.timeEstimated === true,
      startUnknown
    });
    lastEnd = round3(rounded + Math.max(1.5, Math.min(8, text.length / 5)));
  }
  return {
    caption: frame.caption,
    timebase,
    timebaseEstimated,
    audioWindowStart: frame.audioWindowStart,
    audioWindowStartKnown: frame.audioWindowStartKnown,
    audioDurationSeconds: frame.audioDurationSeconds,
    segments
  };
}

function buildCardTranscript(
  card: CardWithMeta,
  duration: number | null,
  taskChunks: ReadonlyArray<TaskAudioChunkSpan> = [],
  allowLegacyUnassignedChunks = false
): CardTranscriptBuild | null {
  const frame = resolveTranscriptTimeFrame(card);
  const caption = frame.caption;
  // Issue #28 (P1-2): extension-audio stores wall-clock duration on
  // card.audioDurationSeconds; when the sidecar provides valid video-timeline
  // boundaries (end > start), prefer those boundaries for segment clamping,
  // window coverage, and video_span_s while keeping audio_duration_s wall-clock.
  const hasSidecarVideoBounds =
    !caption &&
    typeof card.audioVideoStartSeconds === 'number' &&
    Number.isFinite(card.audioVideoStartSeconds) &&
    card.audioVideoStartSeconds >= 0 &&
    typeof card.audioVideoEndSeconds === 'number' &&
    Number.isFinite(card.audioVideoEndSeconds) &&
    card.audioVideoEndSeconds > card.audioVideoStartSeconds;
  const sidecarVideoStart = hasSidecarVideoBounds ? round3(card.audioVideoStartSeconds!) : null;
  const sidecarVideoEnd = hasSidecarVideoBounds ? round3(card.audioVideoEndSeconds!) : null;
  const knownWindowStart = hasSidecarVideoBounds ? sidecarVideoStart! : frame.audioWindowStart;
  const knownAudioDuration = hasSidecarVideoBounds
    ? round3(sidecarVideoEnd! - sidecarVideoStart!)
    : frame.audioDurationSeconds;
  const base = caption ? 0 : (knownWindowStart ?? 0);
  const timebase = frame.timebase;
  const timebaseEstimated = frame.timebaseEstimated;
  const windowEnd =
    !caption && sidecarVideoEnd !== null
      ? sidecarVideoEnd
      : !caption && knownWindowStart !== null && knownAudioDuration !== null
        ? knownWindowStart + knownAudioDuration
        : null;
  // Local chunks describe the decoded WAV, which may include AAC padding
  // beyond the video. Match only chunks owned by this card (or legacy rows
  // with an empty cardId on the task's unique audio card / first card) so
  // task-level spans are never cloned onto unrelated frame cards (#26).
  const localVideoChunks = caption
    ? []
    : taskChunks.filter(
        (chunk) =>
          chunk.source === 'local-video-split' &&
          (chunk.cardId === card.id ||
            (!chunk.cardId.trim() && allowLegacyUnassignedChunks))
      );
  const localVideoChunkSpans = localVideoChunks
    .flatMap(({ startSec, endSec, status, cardId, segments, playbackRate }) => {
      if (
        startSec === null ||
        !Number.isFinite(startSec) ||
        endSec === null ||
        !Number.isFinite(endSec)
      )
        return [];
      const start = round3(Math.max(0, startSec));
      const end = round3(Math.min(endSec, windowEnd ?? Infinity, duration ?? Infinity));
      return end > start ? [{ start, end, status, cardId, segments, playbackRate }] : [];
    })
    .sort((a, b) => a.start - b.start || a.end - b.end);

  let coverageRanges: Array<[number, number]> | undefined;
  let coverageChunkPlaybackRates: Array<number | undefined> | undefined;
  let coverageFromFallback = false;
  const okLocalVideoSpans = localVideoChunkSpans.filter((span) => span.status === 'ok');
  // Issue #26 (P2-2): a stale empty sidecar (transcriptCoverageRanges: []) left
  // behind after resume/cancel must not shadow committed `ok` chunks in the
  // ledger; fall back to the card's `ok` spans while preserving real gaps.
  const staleEmptySidecar =
    Array.isArray(card.transcriptCoverageRanges) &&
    card.transcriptCoverageRanges.length === 0 &&
    okLocalVideoSpans.length > 0;
  if (Array.isArray(card.transcriptCoverageRanges) && !staleEmptySidecar) {
    coverageRanges = [];
    coverageChunkPlaybackRates = [];
    for (const range of card.transcriptCoverageRanges) {
      if (!Array.isArray(range) || range.length < 2) continue;
      const rawStart = Number(range[0]);
      const rawEnd = Number(range[1]);
      if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd) || rawEnd <= rawStart) continue;
      const start = round3(Math.max(0, rawStart));
      const end =
        duration !== null ? round3(Math.min(duration, rawEnd)) : round3(Math.max(0, rawEnd));
      if (end > start) {
        coverageRanges.push([start, end]);
        const matched = localVideoChunkSpans.find(
          (span) => span.status === 'ok' && span.start < end && span.end > start
        );
        coverageChunkPlaybackRates.push(
          validPlaybackRate(matched?.playbackRate) ?? validPlaybackRate(card.audioPlaybackRate)
        );
      }
    }
  } else if (localVideoChunks.length > 0) {
    coverageRanges = okLocalVideoSpans.map((span): [number, number] => [span.start, span.end]);
    coverageChunkPlaybackRates = okLocalVideoSpans.map(
      (span) => validPlaybackRate(span.playbackRate) ?? validPlaybackRate(card.audioPlaybackRate)
    );
    coverageFromFallback = true;
  } else if (
    !caption &&
    (card.transcriptStatus === 'failed' ||
      card.transcriptStatus === 'pending' ||
      card.transcriptCoverageCorrupt === true)
  ) {
    coverageRanges = [];
    coverageChunkPlaybackRates = [];
    coverageFromFallback = true;
  }
  // The ledger still knows which window generated an offset on older imports.
  // Use the card transcript for order and stable IDs, and successful ledger spans
  // to reject a stored offset that belongs to a different physical window.
  type ChunkSpan = (typeof localVideoChunkSpans)[number];
  const originBySegment = new Map<string, ChunkSpan | null>();
  const originKey = (segment: TranscriptSegment): string =>
    JSON.stringify([segment.time, segment.text.trim(), segment.segmentId ?? null]);
  for (const span of localVideoChunkSpans) {
    if (span.cardId !== card.id) continue;
    for (const segment of span.segments ?? []) {
      if (typeof segment?.text !== 'string' || !isFiniteTimestamp(segment.time)) continue;
      const key = originKey(segment);
      const start = transcriptSegmentStartSeconds(frame, segment.time);
      if (span.status === 'ok' && start >= span.start && start < span.end) {
        originBySegment.set(key, span);
      } else if (!originBySegment.has(key)) {
        originBySegment.set(key, null);
      }
    }
  }
  const cardSegments = card.transcript.filter(
    (segment) =>
      typeof segment?.text === 'string' && originBySegment.get(originKey(segment)) !== null
  );
  if (cardSegments.length === 0 && coverageRanges === undefined) return null;
  const segments: CardTranscriptBuild['segments'] = [];
  const occurrenceCounts = new Map<string, number>();
  const persistedIdCounts = new Map<string, number>();
  const materialIdentity = typeof card.audio === 'string' ? card.audio.trim() : '';
  let lastEnd = base;
  cardSegments.forEach((segment, index) => {
    const text = typeof segment?.text === 'string' ? segment.text.trim() : '';
    if (!text) return;
    // A13: non-standard ASR time fields (missing / non-numeric) must not be
    // silently treated as 0s. Mark the line as time-estimated and place it
    // after the previous line instead.
    const timeKnown = isFiniteTimestamp(segment.time);
    const startRaw = timeKnown
      ? transcriptSegmentStartSeconds(frame, segment.time)
      : Math.max(base, lastEnd);
    const coveredSpan =
      coverageRanges !== undefined && !caption
        ? rangesContainPoint(coverageRanges, startRaw)
        : null;
    if (coverageRanges !== undefined && !caption && !coveredSpan) return;
    let nextStart: number | null = null;
    for (let nextIndex = index + 1; nextIndex < cardSegments.length; nextIndex += 1) {
      const candidate = cardSegments[nextIndex];
      if (
        candidate &&
        typeof candidate.text === 'string' &&
        candidate.text.trim() &&
        isFiniteTimestamp(candidate.time)
      ) {
        nextStart = transcriptSegmentStartSeconds(frame, candidate.time);
        break;
      }
    }
    let endRaw: number;
    if (nextStart !== null && nextStart > startRaw) {
      endRaw = nextStart;
    } else if (windowEnd !== null && windowEnd > startRaw) {
      endRaw = windowEnd;
    } else if (coveredSpan) {
      endRaw = coveredSpan[1];
    } else {
      endRaw = startRaw + Math.max(1.5, Math.min(8, text.length / 5));
    }
    const owningChunk =
      originBySegment.get(originKey(segment)) ??
      localVideoChunkSpans.find(
        (span) => span.status === 'ok' && startRaw >= span.start && startRaw < span.end
      );
    if (localVideoChunkSpans.length > 0) {
      if (!owningChunk) return;
      endRaw = Math.min(endRaw, owningChunk.end);
    }
    let start = round3(startRaw);
    let end = round3(endRaw);
    // A17: the real captured audio window is an upper bound — never extend a
    // windowed transcript past audioWindowStart + audioDurationSeconds.
    if (coveredSpan || owningChunk) {
      end = Math.min(end, coveredSpan?.[1] ?? Infinity, round3(windowEnd ?? Infinity));
      if (end <= start) return;
    } else {
      if (windowEnd !== null) {
        const windowFloor = round3(Math.max(base, windowEnd - 0.01));
        start = Math.min(start, windowFloor);
        end = Math.min(end, round3(windowEnd));
      }
      if (duration !== null) {
        start = Math.max(0, Math.min(start, round3(duration - 0.01)));
        end = Math.min(Math.max(end, round3(start + 0.01)), round3(duration));
      }
      if (end <= start) end = round3(start + 0.01);
    }
    const occurrenceKey = `${Math.round(start * 10)}|${transcriptDuplicateKey(text)}`;
    const occurrence = occurrenceCounts.get(occurrenceKey) ?? 0;
    occurrenceCounts.set(occurrenceKey, occurrence + 1);
    const persistedSegmentId =
      typeof segment.segmentId === 'string' && segment.segmentId.trim()
        ? segment.segmentId.trim()
        : null;
    let baseSegmentId: string;
    if (persistedSegmentId) {
      const persistedSeen = persistedIdCounts.get(persistedSegmentId) ?? 0;
      persistedIdCounts.set(persistedSegmentId, persistedSeen + 1);
      baseSegmentId =
        persistedSeen === 0
          ? persistedSegmentId
          : stableSegmentIdFor(
              card.id,
              start,
              text,
              Math.max(occurrence, persistedSeen),
              materialIdentity
            );
    } else {
      baseSegmentId = stableSegmentIdFor(card.id, start, text, occurrence, materialIdentity);
    }
    const segmentId = cardScopedSegmentId(card.id, baseSegmentId);
    segments.push({
      start,
      end,
      text,
      localIndex: segments.length,
      timeEstimated: !timeKnown || timebaseEstimated || segment.timeEstimated === true,
      segmentId
    });
    lastEnd = end;
  });
  if (segments.length === 0 && coverageRanges === undefined) return null;
  const first = segments[0]!;
  const last = segments[segments.length - 1]!;
  let windowStart: number | null = null;
  let windowStop: number | null = null;
  if (caption) {
    windowStart = first?.start ?? 0;
    windowStop = last?.end ?? 0;
  } else if (knownWindowStart !== null) {
    windowStart = round3(knownWindowStart);
    windowStop = round3(
      knownAudioDuration !== null
        ? knownWindowStart + knownAudioDuration
        : (last?.end ?? knownWindowStart)
    );
    if (duration !== null) windowStop = Math.min(windowStop, round3(duration));
  } else if (
    card.transcriptTimeBase === 'course_absolute' &&
    (first || coverageRanges !== undefined)
  ) {
    windowStart = 0;
    windowStop = round3(duration ?? last?.end ?? 0);
  }
  const windowDurationS =
    windowStart !== null && windowStop !== null ? round3(windowStop - windowStart) : null;
  const sidecarVideoSpanS =
    typeof card.audioVideoStartSeconds === 'number' &&
    Number.isFinite(card.audioVideoStartSeconds) &&
    typeof card.audioVideoEndSeconds === 'number' &&
    Number.isFinite(card.audioVideoEndSeconds) &&
    card.audioVideoEndSeconds >= card.audioVideoStartSeconds
      ? round3(card.audioVideoEndSeconds - card.audioVideoStartSeconds)
      : undefined;
  const videoSpanS =
    windowDurationS !== null && windowDurationS >= 0 ? windowDurationS : sidecarVideoSpanS;
  const windowPlaybackRate =
    validPlaybackRate(card.audioPlaybackRate) ??
    (localVideoChunkSpans.length === 1
      ? validPlaybackRate(localVideoChunkSpans[0]!.playbackRate)
      : undefined);
  const windowAsrNormalized = resolveAsrNormalizedTo1x(card);
  const windowRawDurationS = validRawDurationSeconds(card);
  return {
    card,
    caption,
    timebase,
    timebaseEstimated,
    ...(coverageRanges !== undefined ? { coverageRanges, coverageChunkPlaybackRates } : {}),
    ...(coverageFromFallback ? { coverageFromFallback: true } : {}),
    segments,
    window: {
      card_id: card.id,
      start: windowStart,
      end: windowStop,
      duration_s: windowDurationS,
      start_estimated: card.transcriptTimeBase === 'course_absolute' ? false : !caption,
      source: card.transcriptSource,
      ...(windowPlaybackRate !== undefined ? { playback_rate: windowPlaybackRate } : {}),
      ...(typeof card.audioNormalized === 'boolean' ? { normalized: card.audioNormalized } : {}),
      ...(windowAsrNormalized !== undefined ? { asr_normalized_to_1x: windowAsrNormalized } : {}),
      ...(windowRawDurationS !== undefined ? { audio_duration_s: windowRawDurationS } : {}),
      ...(videoSpanS !== undefined ? { video_span_s: videoSpanS } : {})
    }
  };
}

function buildTranscriptCoverage(
  builds: CardTranscriptBuild[],
  duration: number | null
): VpmTranscriptCoverage {
  const ranges: Array<[number, number]> = [];
  const windows: VpmTranscriptWindow[] = [];
  const seenWindowKeys = new Set<string>();
  const pushWindow = (win: VpmTranscriptWindow): void => {
    const key = `${win.card_id}|${win.start}|${win.end}|${win.source ?? ''}`;
    if (seenWindowKeys.has(key)) return;
    seenWindowKeys.add(key);
    windows.push(win);
  };
  for (const build of builds) {
    if (build.coverageRanges !== undefined) {
      const singleRange = build.coverageRanges.length === 1;
      const asrNormalized = resolveAsrNormalizedTo1x(build.card);
      const rawDurationS = validRawDurationSeconds(build.card);
      build.coverageRanges.forEach(([start, end], index) => {
        const rStart = round3(start);
        const rEnd = round3(end);
        const rSpan = round3(rEnd - rStart);
        const rate =
          build.coverageChunkPlaybackRates?.[index] ?? validPlaybackRate(build.card.audioPlaybackRate);
        ranges.push([start, end]);
        pushWindow({
          card_id: build.card.id,
          start: rStart,
          end: rEnd,
          duration_s: rSpan,
          start_estimated: build.window.start_estimated,
          source: build.card.transcriptSource,
          ...(rate !== undefined ? { playback_rate: rate } : {}),
          ...(singleRange && typeof build.card.audioNormalized === 'boolean'
            ? { normalized: build.card.audioNormalized }
            : {}),
          ...(singleRange && asrNormalized !== undefined
            ? { asr_normalized_to_1x: asrNormalized }
            : {}),
          ...(singleRange && rawDurationS !== undefined ? { audio_duration_s: rawDurationS } : {}),
          video_span_s: rSpan
        });
      });
      continue;
    }
    if (build.window.start !== null && build.window.end !== null) {
      ranges.push([build.window.start, build.window.end]);
    }
    pushWindow(build.window);
  }
  const playbackRates: Record<string, number> = {};
  let hasAnyPlaybackRate = false;
  let hasSpeedupChunks = false;
  for (const win of windows) {
    if (win.playback_rate === undefined) continue;
    hasAnyPlaybackRate = true;
    const key = String(win.playback_rate);
    playbackRates[key] = (playbackRates[key] ?? 0) + 1;
    if (Math.abs(win.playback_rate - 1) > 0.05) hasSpeedupChunks = true;
  }
  const seenAudioKeys = new Set<string>();
  let hasRecordedAudio = false;
  let recordedAudioSum = 0;
  for (const build of builds) {
    const rawDurationS = validRawDurationSeconds(build.card);
    if (rawDurationS === undefined) continue;
    const audioKey = build.card.audio?.trim() || build.card.id;
    if (seenAudioKeys.has(audioKey)) continue;
    seenAudioKeys.add(audioKey);
    hasRecordedAudio = true;
    recordedAudioSum += rawDurationS;
  }
  // Local sidecars and chunk records give millisecond bounds, including gaps.
  const explicitCoverage = builds.some((build) => build.coverageRanges !== undefined);
  const gapSlack = explicitCoverage ? 0 : 0.05;
  const covered = mergeRanges(ranges, explicitCoverage ? 0 : 0.01).map(
    ([start, end]): [number, number] => [round3(start), round3(end)]
  );
  const missing: Array<[number, number]> = [];
  if (duration !== null) {
    let cursor = 0;
    for (const [start, end] of covered) {
      if (start > cursor + gapSlack) missing.push([round3(cursor), round3(start)]);
      cursor = Math.max(cursor, end);
    }
    if (cursor < duration - gapSlack) missing.push([round3(cursor), round3(duration)]);
  }
  const coveredSeconds = round3(covered.reduce((sum, [start, end]) => sum + (end - start), 0));
  const full =
    duration !== null &&
    covered.length > 0 &&
    missing.length === 0 &&
    covered[0]![0] <= gapSlack &&
    covered[covered.length - 1]![1] >= duration - gapSlack;
  const hasUnknownWindow = builds.some(
    (build) => build.coverageRanges === undefined && build.window.start === null
  );
  const hasFallbackCoverage = builds.some((build) => build.coverageFromFallback);
  let note: string;
  if (builds.length === 0) {
    note = '没有转录：素材里没有音频转写或字幕。';
  } else if (hasUnknownWindow) {
    note =
      '部分卡片未记录音频窗口起点（旧版数据）；其转录按窗口起点 0 映射，无法确认绝对时间覆盖。';
  } else if (hasFallbackCoverage && missing.length > 0) {
    note = `转录分块覆盖信息来自任务分块记录/卡片状态回退（侧车缺失或不完整），未覆盖 ${missing
      .map(([s, e]) => `${formatClock(s)}–${formatClock(e)}`)
      .join('、')}。`;
  } else if (duration === null) {
    note = '课程总时长未知，只能确认已捕获的转录窗口，无法判断是否覆盖全片。';
  } else if (missing.length > 0) {
    note = `转录只覆盖 ${covered.map(([s, e]) => `${formatClock(s)}–${formatClock(e)}`).join('、') || '无'}，未覆盖 ${missing
      .map(([s, e]) => `${formatClock(s)}–${formatClock(e)}`)
      .join('、')}。`;
  } else {
    note = segmentCountNoteForSilentBuilds(builds)
      ? '全部分块已转写处理并覆盖完整课程时长（其中部分区间未识别出语音，属静音/空文本覆盖，不是转写失败缺口）。'
      : '已捕获的转录窗口覆盖完整课程时长。';
  }
  return {
    covered_ranges: covered,
    missing_ranges: missing,
    covered_seconds: coveredSeconds,
    full,
    duration_s: duration,
    timebase:
      'video_seconds；本地视频分块转写使用真实源音频块起点（块内句级偏移未知时标 time_estimated=true）；扩展音频窗口通过 audio_window_start 映射（起点由按下 A 时的播放时间估算，±0.5s）；字幕片段本身是视频绝对时间',
    windows,
    ...(hasAnyPlaybackRate
      ? { playback_rates: playbackRates, has_speedup_chunks: hasSpeedupChunks }
      : {}),
    ...(hasRecordedAudio ? { recorded_audio_s: round3(recordedAudioSum) } : {}),
    note
  };
}

function segmentCountNoteForSilentBuilds(builds: CardTranscriptBuild[]): boolean {
  return builds.some((build) => build.coverageRanges !== undefined && build.segments.length === 0);
}

function buildAsr(
  builds: CardTranscriptBuild[],
  coverage: VpmTranscriptCoverage,
  segmentCount: number
): VpmAsrInfo {
  const sources = Array.from(
    new Set(
      builds.map((build) => build.card.transcriptSource).filter((s): s is string => Boolean(s))
    )
  );
  const kinds = Array.from(new Set(sources.map((source) => classifyAsrSource(source))));
  const source: VpmAsrInfo['source'] =
    segmentCount === 0 ? 'none' : kinds.length === 1 ? kinds[0]! : 'mixed';
  const ok = segmentCount > 0;
  const engine = sources.length > 0 ? sources.join(' | ') : null;
  const allChunksProcessedSilent =
    segmentCount === 0 && coverage.full && builds.some((b) => b.coverageRanges !== undefined);
  let reason: string;
  if (allChunksProcessedSilent) {
    reason = '音频分块已全部转写处理并覆盖完整时长，但未识别出语音（静音或空文本），不是转写缺口。';
  } else if (!ok) {
    reason = '没有可用转录：素材里没有音频转写或字幕，不能声称全文已读。';
  } else if (coverage.full) {
    reason = `已捕获转录覆盖完整课程时长（${coverage.covered_ranges
      .map(([s, e]) => `${formatClock(s)}–${formatClock(e)}`)
      .join('、')}）。`;
  } else if (coverage.duration_s !== null) {
    reason = `已捕获转录覆盖 ${coverage.covered_ranges
      .map(([s, e]) => `${formatClock(s)}–${formatClock(e)}`)
      .join('、')}；课程时长 ${coverage.duration_s}s，未覆盖 ${coverage.missing_ranges
      .map(([s, e]) => `${formatClock(s)}–${formatClock(e)}`)
      .join('、')}。不是全片转录。`;
  } else {
    reason = `有转录（source=${source}），但课程总时长未知，无法判断是否覆盖全片。`;
  }
  return {
    source,
    ok,
    reason,
    engine,
    full_transcript: coverage.full,
    source_note:
      source === 'local'
        ? 'source=local 是 VPM 合同的扩展值：真实来源是 StudyDesk 本机 whisper.cpp / macOS Speech，不是 newapi，也不是 srt。'
        : source === 'srt'
          ? 'source=srt：来自扩展捕获携带的字幕 captions；片段时间是视频绝对时间。'
          : source === 'remote'
            ? 'source=remote：转写来自用户自配的远端 / OpenAI 兼容 ASR 端点（实际来源见 engine），音频可能已离开本机；不冒充本机 whisper.cpp / macOS Speech。'
            : source === 'mixed'
              ? `source=mixed：素材混有多个转写来源（${sources.join('；')}）；含非本机 / 字幕来源，不能整体声称为本机转写。`
              : source === 'other'
                ? `source=other：非标准转写来源（${sources.join('；') || 'unknown'}），既不是本机 whisper.cpp / macOS Speech，也不是字幕；请以 engine 字段核对实际来源，不要当作本机转写。`
                : 'source=none：素材没有转录。'
  };
}

function transcriptVersionFor(segments: VpmSegment[]): string {
  const canonical = segments
    .map((segment) =>
      [
        segment.card_id,
        segment.segment_id,
        segment.start,
        segment.end,
        segment.timebase,
        segment.text
      ].join('\u0001')
    )
    .join('\n');
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

function windowsOverlap(
  aStart: number | null,
  aEnd: number | null,
  bStart: number | null,
  bEnd: number | null
): boolean {
  if (aStart === null || aEnd === null || bStart === null || bEnd === null) return false;
  return aStart < bEnd - 1e-9 && bStart < aEnd - 1e-9;
}

function describeFrameOrigins(visualCards: CardWithMeta[]): {
  label: string;
  mixed: boolean;
  distillCount: number;
} {
  const distillCount = visualCards.filter((card) => cardFrameOrigin(card) === 'distill').length;
  if (visualCards.length === 0) return { label: '没有视觉采样帧', mixed: false, distillCount: 0 };
  if (distillCount === 0) {
    return {
      label: `${visualCards.length} 张手动采样帧（用户框选 / 截图）`,
      mixed: false,
      distillCount
    };
  }
  if (distillCount === visualCards.length) {
    return {
      label: `${visualCards.length} 张自动蒸馏采样帧（track=distill，不是用户框选截图）`,
      mixed: true,
      distillCount
    };
  }
  return {
    label: `${visualCards.length} 张采样帧（其中 ${distillCount} 张来自自动蒸馏 track=distill，不是用户框选截图）`,
    mixed: true,
    distillCount
  };
}

export function buildPack(cardsInput: CardWithMeta[], options: BuildPacksOptions = {}): PackBuild {
  // Always re-sort: cards captured after rewinding arrive with out-of-order
  // capture timestamps and must still appear in video-timeline order.
  const cards = [...cardsInput].sort(compareCardsByTimeline);
  const first = cards[0];
  if (!first) throw new Error('cannot build pack without cards');
  const day = first.day;
  const course = first.course;
  const courseUrl = first.courseUrl.trim()
    ? canonicalizeLessonUrl(first.courseUrl)
    : first.courseUrl;
  const explicitPack =
    typeof options.packId === 'string' && isPackId(options.packId.trim())
      ? options.packId.trim()
      : null;
  const pack = explicitPack ?? resolveCardPackId(first, options);
  const creationTimes = cards.map(createdSeconds).filter((value) => value > 0);
  // Single authoritative duration rule: never sum repeated captures/chunks,
  // always keep the largest valid video-player reading (rounded to ms).
  const duration = resolveAuthoritativeDurationSeconds(cards.map((card) => card.durationSeconds));

  // A02: audio-only companion cards (or cards without a real image) never
  // become visual scenes/frames, but their transcript still feeds the timeline.
  const visualCards = cards.filter(isVisualCard);
  const sampleTimes = visualCards.map((card) => card.anchorSeconds);
  const scenes: VpmScene[] = visualCards.map((card, index) => {
    const cur = sampleTimes[index]!;
    const prev = index > 0 ? sampleTimes[index - 1]! : null;
    const next = index < visualCards.length - 1 ? sampleTimes[index + 1]! : null;
    let t0 = prev === null ? 0 : round3((prev + cur) / 2);
    let t1: number;
    if (next !== null) t1 = round3((cur + next) / 2);
    else if (duration !== null) t1 = round3(duration);
    else t1 = round3(Math.max(cur, t0 + 1));
    if (t1 <= t0) t1 = round3(t0 + 1);
    if (duration !== null) {
      t0 = Math.max(0, Math.min(t0, duration));
      t1 = Math.max(t0 + 0.001, Math.min(t1, duration));
    }
    const origin = cardFrameOrigin(card);
    const sourceSuffix = card.captureSource ? `（captureSource=${card.captureSource}）` : '';
    return {
      index,
      t0,
      t1,
      mmss: formatMmss(cur),
      preview: card.image,
      sampled_at: round3(cur),
      sampled: true,
      card_id: card.id,
      note:
        origin === 'distill'
          ? `自动蒸馏采样帧${sourceSuffix}；不是用户框选截图；[t0,t1] 是最近邻覆盖分区，不是语义章节`
          : `用户手动采样点${sourceSuffix}；[t0,t1] 是最近邻覆盖分区，不是语义章节`,
      track: origin,
      capture_source: card.captureSource ?? null,
      frame_origin: origin === 'distill' ? 'auto_distill' : 'manual_crop'
    };
  });

  const chunkCache = new Map<string, ReadonlyArray<TaskAudioChunkSpan>>();
  const chunksForTask = (taskId: string): ReadonlyArray<TaskAudioChunkSpan> => {
    if (!options.resolveTaskAudioChunks || !taskId) return [];
    const cached = chunkCache.get(taskId);
    if (cached) return cached;
    let rows: ReadonlyArray<TaskAudioChunkSpan> = [];
    try {
      rows = options.resolveTaskAudioChunks(taskId) ?? [];
    } catch {
      rows = [];
    }
    chunkCache.set(taskId, rows);
    return rows;
  };
  const legacyChunkOwnerByTask = new Map<string, string>();
  const cardsByTask = new Map<string, CardWithMeta[]>();
  for (const card of cards) {
    if (!card.taskId) continue;
    const list = cardsByTask.get(card.taskId);
    if (list) list.push(card);
    else cardsByTask.set(card.taskId, [card]);
  }
  for (const [taskId, taskCards] of cardsByTask.entries()) {
    const audioCards = taskCards.filter((candidate) => Boolean(candidate.audio?.trim()));
    const owner =
      audioCards.length === 1
        ? audioCards[0]!
        : audioCards.length === 0
          ? taskCards[0]!
          : null;
    if (owner) legacyChunkOwnerByTask.set(taskId, owner.id);
  }
  const transcriptBuilds = cards
    .map((card) =>
      buildCardTranscript(
        card,
        duration,
        card.taskId ? chunksForTask(card.taskId) : [],
        Boolean(card.taskId && legacyChunkOwnerByTask.get(card.taskId) === card.id)
      )
    )
    .filter((build): build is CardTranscriptBuild => build !== null);

  const rawSegments: Array<{
    start: number;
    end: number;
    text: string;
    card: CardWithMeta;
    timebase: string;
    timebaseEstimated: boolean;
    localIndex: number;
    timeEstimated: boolean;
    segmentId: string;
    windowStart: number | null;
    windowEnd: number | null;
  }> = [];
  for (const build of transcriptBuilds) {
    for (const segment of build.segments) {
      rawSegments.push({
        ...segment,
        card: build.card,
        timebase: build.timebase,
        timebaseEstimated: build.timebaseEstimated,
        windowStart: build.window.start,
        windowEnd: build.window.end
      });
    }
  }
  rawSegments.sort(
    (a, b) =>
      a.start - b.start ||
      a.end - b.end ||
      a.card.id.localeCompare(b.card.id) ||
      a.localIndex - b.localIndex ||
      a.text.localeCompare(b.text)
  );
  // M07: only dedupe the same spoken event when it comes from a DIFFERENT
  // card whose audio window overlaps in time. Same-card consecutive repeats
  // are real speech and must survive; skipped lines must never pollute the
  // recent buffer (no chain elimination).
  const recentTexts: Array<{
    start: number;
    key: string;
    cardId: string;
    windowStart: number | null;
    windowEnd: number | null;
  }> = [];
  const segments: VpmSegment[] = [];
  const usedSegmentIds = new Set<string>();
  for (const item of rawSegments) {
    while (
      recentTexts.length > 0 &&
      item.start - recentTexts[0]!.start > DUPLICATE_TRANSCRIPT_WINDOW_SECONDS
    ) {
      recentTexts.shift();
    }
    const key = transcriptDuplicateKey(item.text);
    const duplicate = recentTexts.some((entry) => {
      if (entry.key !== key) return false;
      if (entry.cardId === item.card.id) return false;
      if (Math.abs(item.start - entry.start) > DUPLICATE_TRANSCRIPT_WINDOW_SECONDS) return false;
      return windowsOverlap(entry.windowStart, entry.windowEnd, item.windowStart, item.windowEnd);
    });
    if (duplicate) continue;
    recentTexts.push({
      start: item.start,
      key,
      cardId: item.card.id,
      windowStart: item.windowStart,
      windowEnd: item.windowEnd
    });
    // P1-5: segment ids are already card-scoped from the first build. This
    // guard only resolves rare same-card duplicates deterministically inside
    // the card namespace so the pack never contains duplicate segment_id values.
    let segmentId = item.segmentId;
    if (usedSegmentIds.has(segmentId)) {
      const materialIdentity = typeof item.card.audio === 'string' ? item.card.audio.trim() : '';
      let bump = 1;
      do {
        segmentId = cardScopedSegmentId(
          item.card.id,
          stableSegmentIdFor(item.card.id, item.start, item.text, bump, materialIdentity)
        );
        bump += 1;
      } while (usedSegmentIds.has(segmentId));
    }
    usedSegmentIds.add(segmentId);
    segments.push({
      index: segments.length,
      id: `${item.card.id}:${segments.length}`,
      segment_id: segmentId,
      start: item.start,
      end: item.end,
      text: item.text,
      timing: 'chunk',
      card_id: item.card.id,
      timebase: item.timebase,
      timebase_estimated: item.timebaseEstimated,
      ...(item.timeEstimated ? { time_estimated: true } : {})
    });
  }

  const frameOrigins = describeFrameOrigins(visualCards);
  const excludedCompanions = cards.length - visualCards.length;
  const coverage: VpmCoverage = {
    frames: {
      mode: 'sampled',
      continuous: false,
      count: visualCards.length,
      sampled_at: visualCards.map((card) => round3(card.anchorSeconds)),
      note:
        visualCards.length === 0
          ? '没有可用的视觉采样帧：本包只有音频/转写伴随卡（audioOnly / hasImage=false 已从 scenes/frames 排除，其转录仍在 transcript 中）。'
          : `${frameOrigins.label}；不是全片连续帧，未采样区间可能漏掉翻页、动画与批注增量。${
              excludedCompanions > 0
                ? `已排除 ${excludedCompanions} 张 audioOnly / hasImage=false 的伴随卡（其转录仍保留）。`
                : ''
            }`
    },
    transcript: buildTranscriptCoverage(transcriptBuilds, duration),
    scenes: {
      kind: 'sampled_frames_not_semantic_chapters',
      count: scenes.length,
      note: 'scenes 是采样帧及其最近邻覆盖分区（每项 track/frame_origin 区分手动框选与自动蒸馏），不代表语义章节或完整知识点列表。'
    }
  };
  const asr = buildAsr(transcriptBuilds, coverage.transcript, segments.length);
  const files = Array.from(
    new Set(
      [...visualCards.map((card) => card.image), ...cards.map((card) => card.audio ?? '')].filter(
        Boolean
      )
    )
  ).sort();
  const [firstRange] = coverage.transcript.covered_ranges;
  const lastRange =
    coverage.transcript.covered_ranges[coverage.transcript.covered_ranges.length - 1];
  const windowDuration =
    coverage.transcript.windows.length > 0
      ? Math.max(
          ...coverage.transcript.windows
            .map((window) => window.duration_s ?? 0)
            .filter((v) => v > 0),
          0
        )
      : 0;
  const transcriptMissingRanges = coverage.transcript.missing_ranges;
  const mergedAudioSpans =
    duration !== null
      ? mergeRanges(
          transcriptBuilds.flatMap((build): Array<[number, number]> => {
            const start = build.window.start;
            const end = build.window.end;
            return start !== null &&
              end !== null &&
              Number.isFinite(start) &&
              Number.isFinite(end) &&
              end > start
              ? [[start, end]]
              : [];
          }),
          0.05
        )
      : [];
  const transcriptFullSpanAudio =
    duration !== null &&
    mergedAudioSpans.length === 1 &&
    mergedAudioSpans[0]![0] <= 0.05 &&
    mergedAudioSpans[0]![1] >= duration - 0.05;
  const transcriptLimitation =
    coverage.transcript.duration_s !== null && transcriptMissingRanges.length > 0
      ? transcriptFullSpanAudio
        ? `音频已覆盖课程时长，但部分分段转写失败或为空，未覆盖 ${transcriptMissingRanges
            .map(([s, e]) => `${formatClock(s)}–${formatClock(e)}`)
            .join('、')}；可重试失败分段补全，不能当作全片转录。`
        : `音频是窗口：最多只捕获最近 ${windowDuration || 'N'} 秒窗口（已覆盖 ${
            firstRange && lastRange
              ? coverage.transcript.covered_ranges
                  .map(([s, e]) => `${formatClock(s)}–${formatClock(e)}`)
                  .join('、')
              : '无'
          }），课程时长 ${formatClock(coverage.transcript.duration_s)}，未覆盖 ${
            transcriptMissingRanges
              .map(([s, e]) => `${formatClock(s)}–${formatClock(e)}`)
              .join('、') || '无'
          }；不是全片转录。`
      : coverage.transcript.windows.some((window) => window.start === null)
        ? '音频窗口起点未知：部分旧版卡片没有记录 audio_window_start，转录时间按窗口起点 0 映射，可能不准。'
        : coverage.transcript.duration_s === null
          ? '课程总时长未知（卡片未记录播放器 duration）；duration_s=null，无法计算完整缺口区间。'
          : '已捕获转录窗口覆盖完整课程时长；帧仍是采样帧。';
  const limitations: string[] = [
    visualCards.length === 0
      ? '帧是采样：本包没有任何视觉采样帧（audioOnly / hasImage=false 的伴随卡不进入 scenes/frames）；转录时间轴仍可用。'
      : `帧是采样：只有 ${frameOrigins.label}（${visualCards
          .map((card) => formatMmss(card.anchorSeconds))
          .join('、')}），不是全片连续帧；未采样内容未捕获。${
          excludedCompanions > 0
            ? `另有 ${excludedCompanions} 张 audioOnly / hasImage=false 伴随卡已排除出视觉 scenes/frames（仅保留其转录）。`
            : ''
        }`,
    'get_frame_at/get_frames 会按 resolution 输出指定宽度（low=640 / mid=1280 / high=1920 或 160–3840）；源采样帧不够宽时会放大，但不增加真实细节（见 artifact.source_size / upscaled）。',
    transcriptLimitation,
    '每句只有起始时间；区间终点由下一句起点或窗口结束估计，全部标 timing="chunk"，不是逐句精确时刻。',
    'timing="chunk" 表示块级区间；标 time_estimated=true 的句子没有句级精确偏移（本地视频取真实分块起点，纯文本/缺时间字段的窗口起点为分块边界或估算）；audioWindowStart 未知时按窗口起点 0 映射，不代表讲次绝对时间。',
    asr.source_note,
    'duration_s 是捕获时课程播放器给出的时间边界，不是本服务抓到的音频长度；拿不到时为 null。',
    'ocr_frame 未配置 OCR，只返回 configured:false，不假称识别成功。',
    '不提供 prepare_video / prepare_videos / get_job / get_queue / cancel_job / list_jobs / analyze_pages；也没有 list_videos 工具；pack 只来自 StudyDesk 已捕获素材。'
  ];
  const manifest: PackManifest = {
    pack,
    video: `StudyDesk/${day}/${safeVideoSegment(course)}.capture`,
    video_url: courseUrl,
    video_note: '捕获会话相对标识，不是磁盘上的视频文件；本服务不持有原视频。',
    duration_s: duration,
    source_id: courseUrl || `${day}:${course}`,
    created: creationTimes.length > 0 ? Math.min(...creationTimes) : 0,
    updated: creationTimes.length > 0 ? Math.max(...creationTimes) : 0,
    state: duration !== null && coverage.transcript.full ? 'ready' : 'partial',
    state_reason:
      duration !== null && coverage.transcript.full
        ? '转录覆盖完整课程时长；帧仍是采样帧（见 coverage.frames）。'
        : '捕获素材包：采样帧 + 窗口转录，转录未覆盖完整课程或课程时长未知；不可当作全片备料。',
    counts: { scenes: scenes.length, segments: segments.length, previews: visualCards.length },
    asr,
    files,
    coverage,
    limitations,
    capture: {
      day,
      course,
      course_url: courseUrl,
      card_ids: cards.map((card) => card.id)
    },
    capabilities: {
      prepare: false,
      continuous_frames: false,
      full_transcript: coverage.transcript.full,
      ocr: false,
      evidence: true,
      issues: true,
      review_bundle: true
    }
  };

  const transcriptStatus: VpmTranscriptStatus =
    segments.length === 0
      ? coverage.transcript.full || asr.ok
        ? 'empty'
        : 'unavailable'
      : coverage.transcript.full
        ? 'complete'
        : 'partial';
  const transcriptNote =
    transcriptStatus === 'complete'
      ? '已读完全部已捕获转录并覆盖课程时长；帧仍为采样帧。'
      : transcriptStatus === 'partial'
        ? `${coverage.transcript.note} 只有 next_offset=null 才算读完已捕获的部分；未捕获区间不能写成已读。`
        : transcriptStatus === 'empty' && coverage.transcript.full
          ? `${asr.reason} 覆盖区间完整（0 句静音转录），不可当作漏读。`
          : asr.reason;

  return {
    manifest,
    cards,
    scenes,
    segments,
    transcript_version: transcriptVersionFor(segments),
    transcript_status: transcriptStatus,
    transcript_note: transcriptNote
  };
}

export function buildPacks(cards: CardWithMeta[], options: BuildPacksOptions = {}): PackBuild[] {
  const groups = new Map<string, CardWithMeta[]>();
  for (const card of cards) {
    const key = resolveCardPackId(card, options);
    const list = groups.get(key);
    if (list) list.push(card);
    else groups.set(key, [card]);
  }
  return Array.from(groups.entries())
    .map(([packId, group]) => buildPack(group, { ...options, packId }))
    .sort(
      (a, b) =>
        b.manifest.created - a.manifest.created || a.manifest.pack.localeCompare(b.manifest.pack)
    );
}
