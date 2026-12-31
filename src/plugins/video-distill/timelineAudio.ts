import fs from 'node:fs';
import path from 'node:path';
import { runCommand } from './commands';

/** Half-open-ish `[start, end]` interval in video seconds. End must be greater than start. */
export type TimeRange = [number, number];

/** Playback rates accepted by the player; anything outside is clamped. */
export const MIN_PLAYBACK_RATE = 0.25;
export const MAX_PLAYBACK_RATE = 4.0;
/** Gaps at or below this threshold are treated as contiguous coverage. */
export const DEFAULT_RANGE_GAP_SECONDS = 0.05;
/**
 * Audio is only skipped when its NEW, not-yet-covered duration is below this
 * sample-error tolerance. A pure overlap ratio would drop a 430–455s re-record
 * when 0–450s was already covered (0.8 overlap) and silently lose 450–455s.
 */
export const DEFAULT_AUDIO_REVISIT_TAIL_TOLERANCE_SECONDS = 0.5;
/** FFmpeg `atempo` supports a single stage in [0.5, 2.0] on every build. */
export const ATEMPO_MIN_STAGE = 0.5;
export const ATEMPO_MAX_STAGE = 2.0;
/** Within ±5% of 1.0x no resampling is needed. */
export const ATEMPO_NOOP_TOLERANCE = 0.05;
/** Hard cap for ffmpeg speed normalization (must stay at or below 30s). */
export const AUDIO_NORMALIZE_TIMEOUT_MS = 30_000;
export const TARGET_AUDIO_SAMPLE_RATE = 16_000;

const RANGE_EPSILON_SECONDS = DEFAULT_RANGE_GAP_SECONDS;

/**
 * Clamps a playback rate to the supported 0.25x–4.0x window. Missing,
 * non-numeric, non-finite, or non-positive values fall back to 1.0x.
 */
export function clampPlaybackRate(rate: unknown): number {
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) return 1;
  return Math.min(MAX_PLAYBACK_RATE, Math.max(MIN_PLAYBACK_RATE, rate));
}

/**
 * Filters out invalid/empty ranges, sorts by start, and merges overlapping or
 * touching ranges. Ranges separated by at most `gapTolerance` seconds are
 * coalesced so tiny seek/poll gaps never look like missing coverage.
 */
export function mergeTimeRanges(
  ranges: ReadonlyArray<TimeRange>,
  gapTolerance = DEFAULT_RANGE_GAP_SECONDS
): TimeRange[] {
  const tolerance =
    typeof gapTolerance === 'number' && Number.isFinite(gapTolerance)
      ? Math.max(0, gapTolerance)
      : DEFAULT_RANGE_GAP_SECONDS;
  const sorted = ranges
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .map(([start, end]): TimeRange => [start, end])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: TimeRange[] = [];
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1] + tolerance) {
      if (end > last[1]) last[1] = end;
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

/**
 * Returns the end of the contiguous audio range anchored at the start of the
 * media (`firstStart <= startToleranceSeconds`). Gaps larger than
 * `gapToleranceSeconds` stop the frontier so resume never skips unrecorded
 * audio intervals even when visual frames already moved further ahead.
 */
export function computeContinuousAudioCoveredEnd(
  ranges: ReadonlyArray<TimeRange>,
  startToleranceSeconds = 1.0,
  gapToleranceSeconds = 0.5
): number {
  const merged = mergeTimeRanges(ranges, gapToleranceSeconds);
  if (merged.length === 0) return 0;
  const [firstStart, firstEnd] = merged[0]!;
  if (firstStart > startToleranceSeconds) return 0;
  return Math.max(0, firstEnd);
}

/**
 * Fraction (0..1) of `[start, end]` already covered by `covered`. Overlapping
 * entries in `covered` are merged first so they never double-count.
 */
export function computeRangeOverlapRatio(
  start: number,
  end: number,
  covered: ReadonlyArray<TimeRange>
): number {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 0;
  const merged = mergeTimeRanges(covered, 0);
  let coveredSeconds = 0;
  for (const [rangeStart, rangeEnd] of merged) {
    if (rangeEnd <= start) continue;
    if (rangeStart >= end) break;
    coveredSeconds += Math.min(end, rangeEnd) - Math.max(start, rangeStart);
  }
  if (coveredSeconds <= 0) return 0;
  return Math.min(1, Math.max(0, coveredSeconds / (end - start)));
}

/**
 * Seconds of `[start, end]` NOT covered by `covered` (overlaps merged first).
 * Invalid ranges report 0 because callers must never skip them.
 */
export function computeUncoveredSeconds(
  start: number,
  end: number,
  covered: ReadonlyArray<TimeRange>
): number {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 0;
  const merged = mergeTimeRanges(covered, 0);
  let coveredSeconds = 0;
  for (const [rangeStart, rangeEnd] of merged) {
    if (rangeEnd <= start) continue;
    if (rangeStart >= end) break;
    coveredSeconds += Math.min(end, rangeEnd) - Math.max(start, rangeStart);
  }
  return Math.max(0, end - start - Math.max(0, coveredSeconds));
}

/**
 * Decides whether an audio range is a pure rewind revisit of already-captured
 * video audio. Only skipped when the uncovered remainder is below the sample
 * error tolerance; a partially overlapping re-record is always kept whole so
 * its new tail can never be discarded. Short/invalid ranges are never skipped.
 */
export function shouldSkipRevisitAudio(
  start: number,
  end: number,
  covered: ReadonlyArray<TimeRange>,
  toleranceSeconds = DEFAULT_AUDIO_REVISIT_TAIL_TOLERANCE_SECONDS
): { skip: boolean; overlapRatio: number; uncoveredSeconds: number } {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return { skip: false, overlapRatio: 0, uncoveredSeconds: 0 };
  }
  const overlapRatio = computeRangeOverlapRatio(start, end, covered);
  const uncoveredSeconds = computeUncoveredSeconds(start, end, covered);
  if (overlapRatio <= 0) {
    return { skip: false, overlapRatio: 0, uncoveredSeconds };
  }
  const tolerance =
    typeof toleranceSeconds === 'number' && Number.isFinite(toleranceSeconds)
      ? Math.max(0, toleranceSeconds)
      : DEFAULT_AUDIO_REVISIT_TAIL_TOLERANCE_SECONDS;
  const duration = end - start;
  // A short window (at or below tolerance, e.g. slow playback tail) is only a
  // revisit when it is almost completely covered by existing ranges.
  const skip = duration <= tolerance ? overlapRatio >= 0.95 : uncoveredSeconds <= tolerance;
  return { skip, overlapRatio, uncoveredSeconds };
}

/**
 * Sorted, uncaptured gap ranges inside `[0, durationSeconds]`. Tiny gaps at or
 * below the coverage epsilon are coalesced with neighbouring coverage.
 */
export function computeMissingRanges(
  covered: ReadonlyArray<TimeRange>,
  durationSeconds: number | null
): TimeRange[] {
  if (
    typeof durationSeconds !== 'number' ||
    !Number.isFinite(durationSeconds) ||
    durationSeconds <= 0
  ) {
    return [];
  }
  const missing: TimeRange[] = [];
  const merged = mergeTimeRanges(covered);
  let cursor = 0;
  for (const [rawStart, rawEnd] of merged) {
    if (rawEnd <= 0 || rawStart >= durationSeconds) continue;
    const start = Math.max(0, Math.min(durationSeconds, rawStart));
    const end = Math.max(0, Math.min(durationSeconds, rawEnd));
    if (end <= cursor) continue;
    if (start > cursor + RANGE_EPSILON_SECONDS) {
      missing.push([cursor, start]);
    }
    cursor = Math.max(cursor, end);
  }
  if (cursor < durationSeconds - RANGE_EPSILON_SECONDS) {
    missing.push([cursor, durationSeconds]);
  }
  return missing;
}

/**
 * Builds an FFmpeg `atempo` chain that restores audio recorded at `playbackRate`
 * back to 1.0x speech. Audio recorded at 3.0x must be slowed by 1/3, so the
 * target tempo is `1 / playbackRate`. Every stage stays inside [0.5, 2.0] for
 * compatibility with all FFmpeg versions. Returns null when ~1.0x (no-op).
 */
export function buildAtempoFilterChain(playbackRate: number): string | null {
  const targetTempo = 1 / clampPlaybackRate(playbackRate);
  if (Math.abs(targetTempo - 1) <= ATEMPO_NOOP_TOLERANCE) return null;
  let remaining = targetTempo;
  const stages: number[] = [];
  while (remaining < ATEMPO_MIN_STAGE) {
    stages.push(ATEMPO_MIN_STAGE);
    remaining /= ATEMPO_MIN_STAGE;
  }
  while (remaining > ATEMPO_MAX_STAGE) {
    stages.push(ATEMPO_MAX_STAGE);
    remaining /= ATEMPO_MAX_STAGE;
  }
  stages.push(Math.round(remaining * 10000) / 10000);
  return stages.map((tempo) => `atempo=${tempo}`).join(',');
}

export interface NormalizeAudioSpeedOptions {
  /** Explicit ffmpeg binary/path; defaults to `ffmpeg` from PATH. */
  ffmpegBin?: string;
  /** Hard timeout in ms, clamped to at most 30s. */
  timeoutMs?: number;
}

export interface NormalizeAudioSpeedResult {
  wavPath: string;
  normalized: boolean;
  timeScale: number;
  filterChain: string | null;
  error?: string;
}

function cleanupOutput(outputWavPath: string, inputWavPath: string): void {
  try {
    if (path.resolve(outputWavPath) === path.resolve(inputWavPath)) return;
    fs.rmSync(outputWavPath, { force: true });
  } catch {
    // best effort
  }
}

/**
 * Normalizes a WAV recorded at `playbackRate` back to 1.0x speech with FFmpeg
 * `atempo`. Never throws: on any failure (missing ffmpeg, timeout, invalid
 * output) it falls back to the original WAV and reports the effective
 * `timeScale` so callers can still remap ASR timestamps to video time.
 */
export async function normalizeAudioSpeedTo1x(
  inputWavPath: string,
  outputWavPath: string,
  playbackRate: number,
  options: NormalizeAudioSpeedOptions = {}
): Promise<NormalizeAudioSpeedResult> {
  const filterChain = buildAtempoFilterChain(playbackRate);
  if (!filterChain) {
    return { wavPath: inputWavPath, normalized: false, timeScale: 1, filterChain: null };
  }
  const requestedTimeout = options?.timeoutMs;
  const timeoutMs =
    typeof requestedTimeout === 'number' && Number.isFinite(requestedTimeout)
      ? Math.max(1, Math.min(AUDIO_NORMALIZE_TIMEOUT_MS, requestedTimeout))
      : AUDIO_NORMALIZE_TIMEOUT_MS;
  const ffmpegBin = options?.ffmpegBin ?? 'ffmpeg';
  const args = [
    '-y',
    '-v',
    'error',
    '-i',
    inputWavPath,
    '-filter:a',
    filterChain,
    '-ar',
    String(TARGET_AUDIO_SAMPLE_RATE),
    '-ac',
    '1',
    '-c:a',
    'pcm_s16le',
    outputWavPath
  ];
  try {
    const parent = path.dirname(outputWavPath);
    if (parent) fs.mkdirSync(parent, { recursive: true });
    await runCommand(ffmpegBin, args, { timeoutMs });
    const stats = fs.existsSync(outputWavPath) ? fs.statSync(outputWavPath) : null;
    if (stats && stats.isFile() && stats.size > 44) {
      return { wavPath: outputWavPath, normalized: true, timeScale: 1, filterChain };
    }
    cleanupOutput(outputWavPath, inputWavPath);
    return {
      wavPath: inputWavPath,
      normalized: false,
      timeScale: clampPlaybackRate(playbackRate),
      filterChain,
      error: 'ffmpeg 没有生成有效的 WAV 输出（保留原始音频）'
    };
  } catch (error) {
    cleanupOutput(outputWavPath, inputWavPath);
    return {
      wavPath: inputWavPath,
      normalized: false,
      timeScale: clampPlaybackRate(playbackRate),
      filterChain,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

/**
 * Maps ASR chunk-relative timestamps onto the original video timeline.
 * When FFmpeg already restored the audio to 1.0x, times are already in video
 * seconds; otherwise the 1.0x-relative time is multiplied by the playback rate
 * so video timestamps remain accurate even without ffmpeg.
 */
export function mapTranscriptSegmentsToVideoTime(
  segments: ReadonlyArray<{ time: number; text: string }>,
  options: { playbackRate: number; normalizedTo1x: boolean }
): Array<{ time: number; text: string }> {
  if (options.normalizedTo1x) {
    return segments.map((segment) => ({ time: segment.time, text: segment.text }));
  }
  const rate = clampPlaybackRate(options.playbackRate);
  return segments.map((segment) => ({
    time: Math.round(segment.time * rate * 100) / 100,
    text: segment.text
  }));
}

export interface TranscriptRemapMeta {
  playbackRate: number;
  normalizedTo1x: boolean;
}

/**
 * Single shared remap used by BOTH the realtime ingest path and offline ASR
 * retries so a chunk recorded at 3x (with or without FFmpeg atempo) always
 * lands on the same video-relative timeline. Segment `time` stays relative to
 * the chunk window; callers persist `audioWindowStart` to place it on the
 * lesson timeline.
 */
export function remapTranscriptToVideoTimeline(
  segments: ReadonlyArray<{ time: number; text: string }>,
  meta: TranscriptRemapMeta
): Array<{ time: number; text: string }> {
  const cleaned = segments
    .filter((segment) => typeof segment.text === 'string' && segment.text.trim().length > 0)
    .map((segment) => ({
      time: Math.max(0, Number.isFinite(segment.time) ? segment.time : 0),
      text: segment.text.trim()
    }));
  return mapTranscriptSegmentsToVideoTime(cleaned, {
    playbackRate: meta.playbackRate,
    normalizedTo1x: meta.normalizedTo1x
  }).map((segment) => ({ time: Math.max(0, segment.time), text: segment.text }));
}

export interface AudioChunkPlan {
  index: number;
  startSeconds: number;
  endSeconds: number;
}

export interface AudioChunkPlanOptions {
  /** Maximum chunk length in seconds (e.g. 600 for OpenAI-compatible endpoints). */
  maxSeconds: number;
  /** Optional byte budget (16kHz mono 16-bit PCM = 32 KB/s). */
  maxBytes?: number;
  /** PCM byte rate for the stream being chunked (default 32,000 B/s). */
  bytesPerSecond?: number;
  /** Small headroom so each chunk WAV stays strictly under the byte cap. */
  wavHeaderBytes?: number;
}

export interface FrameAlignedAudioChunkPlan {
  index: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  ownerFrameIndex: number;
}

export interface FrameAlignedAudioChunkPlanOptions extends AudioChunkPlanOptions {
  /** Soft preferred maximum chunk duration in seconds (default: Math.min(60, maxSeconds)). */
  targetMaxSeconds?: number;
  /** Minimum preferred chunk duration before aligning to a keyframe (default: 20). */
  minSeconds?: number;
}

function resolveEffectiveMaxSeconds(options: AudioChunkPlanOptions): number {
  const bytesPerSecond =
    typeof options.bytesPerSecond === 'number' &&
    Number.isFinite(options.bytesPerSecond) &&
    options.bytesPerSecond > 0
      ? options.bytesPerSecond
      : 32_000;
  const headerBytes = Math.max(0, options.wavHeaderBytes ?? 1024);
  let maxSeconds =
    Number.isFinite(options.maxSeconds) && options.maxSeconds > 0 ? options.maxSeconds : 900;
  if (
    typeof options.maxBytes === 'number' &&
    Number.isFinite(options.maxBytes) &&
    options.maxBytes > headerBytes
  ) {
    maxSeconds = Math.min(
      maxSeconds,
      Math.floor((options.maxBytes - headerBytes) / bytesPerSecond)
    );
  }
  return Math.max(1, Math.floor(maxSeconds));
}

/**
 * Splits a long recording into sequential chunks aligned to keyframe/slide-flip
 * boundaries inside `[cursor + minSeconds, cursor + targetMaxSeconds]`, while
 * strictly obeying the provider's `maxSeconds` (and optional `maxBytes`) limit.
 *
 * - Degenerates gracefully to `planAudioChunks` when `frameTimes.length <= 1`.
 * - Falls back to cutting at `cursor + targetMaxSeconds` when no keyframe falls
 *   inside the preferred window.
 * - Merges a trailing short chunk (`< minSeconds`) into the previous chunk when
 *   the combined length still fits within `maxSeconds`.
 */
export function planFrameAlignedAudioChunks(
  totalSeconds: number,
  frameTimes: ReadonlyArray<number>,
  options: FrameAlignedAudioChunkPlanOptions
): FrameAlignedAudioChunkPlan[] {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return [];
  // Perform all boundary comparisons and splits in integer milliseconds so a
  // 1ms overrun (e.g. total=60.001, maxSeconds=60) never exceeds maxSeconds or
  // drops the final millisecond.
  const totalMs = toMs(totalSeconds);
  if (totalMs <= 0) return [];

  const effectiveMaxMs = resolveEffectiveMaxSeconds(options) * 1000;
  const rawTarget =
    typeof options.targetMaxSeconds === 'number' &&
    Number.isFinite(options.targetMaxSeconds) &&
    options.targetMaxSeconds > 0
      ? options.targetMaxSeconds
      : 60;
  const targetMaxMs = Math.min(effectiveMaxMs, Math.max(1000, toMs(rawTarget)));
  const rawMin =
    typeof options.minSeconds === 'number' &&
    Number.isFinite(options.minSeconds) &&
    options.minSeconds >= 0
      ? options.minSeconds
      : 20;
  const minMs = Math.min(targetMaxMs, Math.max(0, toMs(rawMin)));

  // Preserve original frame indices while sorting and deduplicating valid times.
  const sortedFrames = frameTimes
    .map((time, origIndex) => ({ time: Number(time), origIndex }))
    .filter((entry) => Number.isFinite(entry.time) && entry.time >= 0)
    .map((entry) => ({ timeMs: toMs(entry.time), origIndex: entry.origIndex }))
    .filter((entry) => entry.timeMs >= 0 && entry.timeMs < totalMs)
    .sort((a, b) => a.timeMs - b.timeMs || a.origIndex - b.origIndex);
  const frames: Array<{ timeMs: number; origIndex: number }> = [];
  for (const entry of sortedFrames) {
    const prev = frames[frames.length - 1];
    if (prev && prev.timeMs === entry.timeMs) continue;
    frames.push(entry);
  }

  if (frames.length <= 1) {
    const fallbackOwner = frames.length === 1 ? frames[0]!.origIndex : 0;
    const fallbackOptions =
      typeof options.targetMaxSeconds === 'number' &&
      Number.isFinite(options.targetMaxSeconds) &&
      options.targetMaxSeconds > 0
        ? { ...options, maxSeconds: fromMs(targetMaxMs) }
        : options;
    return planAudioChunks(totalSeconds, fallbackOptions).map((chunk) => ({
      index: chunk.index,
      startSec: chunk.startSeconds,
      endSec: chunk.endSeconds,
      durationSec: fromMs(toMs(chunk.endSeconds) - toMs(chunk.startSeconds)),
      ownerFrameIndex: fallbackOwner
    }));
  }

  const findOwnerFrameIndex = (startMs: number): number => {
    let owner = frames[0]!.origIndex;
    for (const frame of frames) {
      if (frame.timeMs <= startMs) {
        owner = frame.origIndex;
      } else {
        break;
      }
    }
    return owner;
  };

  const chunks: Array<{ startMs: number; endMs: number; ownerFrameIndex: number }> = [];
  let cursorMs = 0;
  while (cursorMs < totalMs) {
    const remainingMs = totalMs - cursorMs;
    if (remainingMs <= targetMaxMs) {
      chunks.push({
        startMs: cursorMs,
        endMs: totalMs,
        ownerFrameIndex: findOwnerFrameIndex(cursorMs)
      });
      break;
    }
    const windowLowMs = cursorMs + minMs;
    const windowHighMs = cursorMs + targetMaxMs;
    let bestCutMs: number | null = null;
    for (const frame of frames) {
      if (
        frame.timeMs > cursorMs &&
        frame.timeMs >= windowLowMs &&
        frame.timeMs <= windowHighMs &&
        frame.timeMs < totalMs &&
        frame.timeMs - cursorMs <= targetMaxMs
      ) {
        bestCutMs = frame.timeMs;
      }
    }
    let endMs =
      bestCutMs !== null
        ? Math.min(bestCutMs, cursorMs + effectiveMaxMs)
        : Math.min(totalMs, cursorMs + targetMaxMs);
    if (endMs <= cursorMs) {
      endMs = Math.min(totalMs, cursorMs + Math.max(1000, targetMaxMs));
    }
    endMs = Math.min(totalMs, endMs);
    chunks.push({
      startMs: cursorMs,
      endMs,
      ownerFrameIndex: findOwnerFrameIndex(cursorMs)
    });
    cursorMs = endMs;
  }

  // Merge a short tail into the previous chunk when still within maxSeconds;
  // otherwise rebalance a tiny (< 1s) tail across the last two chunks so no
  // chunk exceeds maxSeconds and no degenerate millisecond sliver is emitted.
  if (chunks.length >= 2) {
    const last = chunks[chunks.length - 1]!;
    const prev = chunks[chunks.length - 2]!;
    const lastDurationMs = last.endMs - last.startMs;
    const combinedMs = last.endMs - prev.startMs;
    // Rebalance tiny (< 3s, e.g. AAC padding pushed a 59s+1s tail just over 60s)
    // trailing chunks across the last two windows so Whisper never receives a ~1s sliver.
    const rebalanceThresholdMs = Math.min(3000, Math.floor(effectiveMaxMs * 0.1));
    if (lastDurationMs < minMs && combinedMs <= effectiveMaxMs) {
      prev.endMs = last.endMs;
      chunks.pop();
    } else if (lastDurationMs < rebalanceThresholdMs && combinedMs <= effectiveMaxMs * 2) {
      const midMs = rebalanceLastTwoChunks(prev, last);
      last.ownerFrameIndex = findOwnerFrameIndex(midMs);
    }
  }

  return chunks.map((chunk, index) => ({
    index,
    startSec: fromMs(chunk.startMs),
    endSec: fromMs(chunk.endMs),
    durationSec: fromMs(chunk.endMs - chunk.startMs),
    ownerFrameIndex: chunk.ownerFrameIndex
  }));
}

/**
 * Splits a long recording into sequential chunks that respect both a duration
 * budget and an upload byte budget. Keep every chunk strictly below both.
 */
export function planAudioChunks(
  durationSeconds: number,
  options: AudioChunkPlanOptions
): AudioChunkPlan[] {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return [];
  const totalMs = toMs(durationSeconds);
  if (totalMs <= 0) return [];
  const stepMs = Math.max(1000, resolveEffectiveMaxSeconds(options) * 1000);
  const ranges: Array<{ startMs: number; endMs: number }> = [];
  let startMs = 0;
  while (startMs < totalMs) {
    const endMs = Math.min(totalMs, startMs + stepMs);
    ranges.push({ startMs, endMs });
    startMs = endMs;
  }
  // Issue #26 (Astra R2 P1-1): rebalance a tiny (< 1s) tail across the last
  // two chunks so fixed zero-/single-frame planning never emits a 1ms sliver
  // while keeping every chunk <= maxSeconds and coverage contiguous.
  if (ranges.length >= 2) {
    const last = ranges[ranges.length - 1]!;
    const prev = ranges[ranges.length - 2]!;
    const lastDurationMs = last.endMs - last.startMs;
    const combinedMs = last.endMs - prev.startMs;
    if (lastDurationMs < tinyTailThresholdMs(stepMs) && combinedMs <= stepMs * 2) {
      rebalanceLastTwoChunks(prev, last);
    }
  }
  return ranges.map((range, index) => ({
    index,
    startSeconds: fromMs(range.startMs),
    endSeconds: fromMs(range.endMs)
  }));
}

function tinyTailThresholdMs(maxMs: number): number {
  return Math.min(1000, Math.floor(maxMs * 0.1));
}

function rebalanceLastTwoChunks(
  prev: { startMs: number; endMs: number },
  last: { startMs: number; endMs: number }
): number {
  const midMs = prev.startMs + Math.ceil((last.endMs - prev.startMs) / 2);
  prev.endMs = midMs;
  last.startMs = midMs;
  return midMs;
}

function toMs(seconds: number): number {
  return Math.round(seconds * 1000);
}

function fromMs(ms: number): number {
  return ms / 1000;
}
