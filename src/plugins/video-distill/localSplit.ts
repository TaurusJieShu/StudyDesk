import { desktopSystemLabels } from '../../shared/shortcutLabels';
import { PNG } from 'pngjs';
import {
  resolveEffectiveDistillParams,
  type DistillContentPresetId,
  type DistillPresetParams
} from '../../shared/distillPolicy';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PluginKernelContext } from '../../core/contracts';
import { taskAudioChunkStoreOf } from '../../core/taskStore';
import { cardIdFor, formatAnchor, formatLocalIso } from '../../entities/card/time';
import type { TranscriptSegment } from '../../entities/transcript/segment';
import {
  buildPack,
  isPackId,
  packIdFor,
  round3,
  type TaskAudioChunkSpan
} from '../../entities/vpm/pack';
import { resolveAuthoritativeDurationSeconds } from '../../shared/duration';
import type { TranscribeContext } from '../../main/transcriber';
import type { AsrMode, AsrProvider } from '../../shared/settings';
import {
  resolvePreSampleWindow,
  type DistillTask,
  type SceneSensitivity,
  type UpdateDistillTaskInput,
  type WebDistillDetectionMode
} from '../../shared/tasks';
import {
  MAX_PREVIEW_FRAMES,
  writePreviewArtifacts,
  type PreviewTranscriptSegment,
  type WritePreviewFrameInput
} from '../../main/previewStore';
import type { TranscriberPluginService } from '../transcriber';
import type { AsrAttemptDiagnostic, AsrErrorKind, AsrFailure } from '../transcriber/diagnostics';
import { CommandError, commandFailureText, runCommand } from './commands';
import {
  BoundedFramePool,
  defaultFrameScorer,
  type FrameFeatures,
  type FramePoolCandidate
} from './framePool';
import { readPngSize } from './png';
import {
  DEFAULT_MAX_HEARTBEAT_SECONDS,
  EMPTY_ROW_CHANGE_MEMORY,
  SENSITIVITY_PRESETS,
  evaluateFrameJump,
  extractFrameStructuralFeatures,
  extractVisualSignature,
  updateRowChangeMemory,
  type RowChangeMemory,
  type VisualSignature
} from './sceneDetector';
import {
  mergeTimeRanges,
  planAudioChunks,
  planFrameAlignedAudioChunks,
  type AudioChunkPlan,
  type FrameAlignedAudioChunkPlan
} from './timelineAudio';

export type FrameMode = 'scene' | 'interval' | 'hybrid';

export const MAX_SAMPLE_FRAMES = 180;
export const UNLIMITED_FRAMES = 0;
export const MIN_SAMPLE_GAP_SECONDS = 0.05;
export const TAIL_GUARD_SECONDS = 2;
export const PROBE_TIMEOUT_MS = 15_000;
export const FFMPEG_TIMEOUT_MS = 45_000;
export const COARSE_FFMPEG_TIMEOUT_MS = 90_000;
export const COARSE_MIN_TIMEOUT_MS = 60_000;
export const COARSE_MAX_TIMEOUT_MS = 240_000;
export const COARSE_MIN_STEP_SECONDS = 1.0;
export const COARSE_MAX_STEP_SECONDS = 3.0;
export const COARSE_MAX_CANDIDATES = 600;
export const COARSE_MAX_WIDTH = 320;
export const TAIL_PROBE_WINDOW_SECONDS = 1.5;
export const MAX_TIMEOUT_SEEK_POINTS = 24;
export const HI_RES_EXTRACT_TIMEOUT_MS = 15_000;
export const HI_RES_EXTRACT_CONCURRENCY = 4;
export const DEFAULT_VIDEO_INTERVAL_SECONDS = 10;
export const SCENE_THRESHOLD = 0.3;
export const ESTIMATED_TIMESTAMP_NOTE = '时间戳为按片长估算';
const MAX_FRAME_WIDTH = 1280;

export const CONTENT_PROFILE_LABELS: Record<DistillContentPresetId, string> = {
  slides: '幻灯片/PPT',
  talking_head: '口播/讲师',
  short_action: '快节奏演示',
  code_demo: '代码演示',
  long_lecture: '长课程',
  audio_only: '纯音频'
};

/** 16kHz mono 16-bit PCM = 32,000 bytes per second. */
export const WAV_BYTES_PER_SECOND_16K_MONO = 16_000 * 2;

export class SplitCancelledError extends Error {
  constructor(message = '本地视频拆分已取消') {
    super(message);
    this.name = 'SplitCancelledError';
  }
}

export function asrProviderLabel(provider: AsrProvider | string | undefined): string {
  if (provider === 'openai-api') return '自配 API 端点转写';
  if (provider === 'macos-speech') return 'macOS Speech 转写';
  return '本机 Whisper 转写';
}

export interface AsrChunkLimits {
  maxSeconds: number;
  maxBytes?: number;
}

/** Per-provider chunk budgets (A09): OpenAI endpoints cap uploads, local models cap clip length. */
export const ASR_CHUNK_LIMITS: Record<AsrProvider, AsrChunkLimits> = {
  'openai-api': { maxSeconds: 600, maxBytes: 18 * 1024 * 1024 },
  'local-whisper': { maxSeconds: 900 },
  'macos-speech': { maxSeconds: 900 }
};

/**
 * Compatible OpenAI-style endpoints frequently return one whole-chunk text
 * with response_format=json/text and no sentence timestamps, and slow endpoints
 * time out or return HTTP 5xx on 50–60s clips. Local-video and offline ASR paths
 * therefore cap each physical `openai-api` upload at 60s, with automatic
 * recursive midpoint bisection (up to depth 2, e.g. 57s -> 28.5s -> 14.25s) on
 * timeout or HTTP 5xx when duration > 20s, plus optional one-way local fallback.
 */
export const LOCAL_VIDEO_ASR_MAX_SECONDS: Record<AsrProvider, number> = {
  'openai-api': 60,
  'local-whisper': 900,
  'macos-speech': 900
};

export const ASR_BISECTION_MIN_SECONDS = 15;
export const ASR_BISECTION_MAX_DEPTH = 2;

/**
 * Issue #34 / Astra Final P2-3: both child halves must be at least 15s and
 * bisection depth must remain <= 2.
 */
export function canBisectRange(
  startSec: number,
  endSec: number,
  midSec: number,
  depth: number
): boolean {
  if (depth >= ASR_BISECTION_MAX_DEPTH) return false;
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || !Number.isFinite(midSec)) {
    return false;
  }
  return (
    midSec - startSec >= ASR_BISECTION_MIN_SECONDS - 1e-6 &&
    endSec - midSec >= ASR_BISECTION_MIN_SECONDS - 1e-6
  );
}

export function localVideoAsrMaxSeconds(provider: AsrProvider | undefined): number {
  const key = provider ?? 'local-whisper';
  return Math.min(
    ASR_CHUNK_LIMITS[key]?.maxSeconds ?? 900,
    LOCAL_VIDEO_ASR_MAX_SECONDS[key] ?? 900
  );
}

function effectiveAsrMaxChunkSeconds(
  provider: AsrProvider | undefined,
  requestedMaxChunkSeconds?: number
): number {
  const limits = asrChunkLimitsFor(provider);
  const base =
    typeof requestedMaxChunkSeconds === 'number' &&
    Number.isFinite(requestedMaxChunkSeconds) &&
    requestedMaxChunkSeconds > 0
      ? requestedMaxChunkSeconds
      : limits.maxSeconds;
  if (provider === 'openai-api') {
    return Math.min(base, localVideoAsrMaxSeconds('openai-api'));
  }
  return base;
}

export function asrChunkLimitsFor(provider: AsrProvider | undefined): AsrChunkLimits {
  if (provider === 'openai-api') return ASR_CHUNK_LIMITS['openai-api'];
  if (provider === 'macos-speech') return ASR_CHUNK_LIMITS['macos-speech'];
  return ASR_CHUNK_LIMITS['local-whisper'];
}

export function isFrameMode(value: unknown): value is FrameMode {
  return value === 'scene' || value === 'interval' || value === 'hybrid';
}

export function normalizeIntervalSeconds(
  value: unknown,
  fallback: number,
  min: number,
  max = 600
): number {
  const numeric =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.round(numeric)));
}

/**
 * Uniform sampling step for a known duration (A10): never tighter than the
 * requested interval and always wide enough that the resource budget covers
 * the whole lecture instead of front-loading a fixed number of frames.
 */
export function effectiveIntervalSeconds(
  intervalSeconds: number,
  durationSeconds: number | null,
  maxFrames = MAX_SAMPLE_FRAMES
): number {
  const budget = Math.max(1, Math.floor(maxFrames));
  if (durationSeconds === null || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return intervalSeconds;
  }
  if (budget === 1) {
    return round3(Math.max(intervalSeconds, durationSeconds));
  }
  return round3(Math.max(intervalSeconds, durationSeconds / (budget - 1)));
}

export interface TimeBucket {
  startSeconds: number;
  endSeconds: number;
}

/** Equal time buckets across the full video so the frame budget is spread end-to-end. */
export function planTimeBuckets(
  durationSeconds: number,
  maxFrames = MAX_SAMPLE_FRAMES
): TimeBucket[] {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return [];
  const count = Math.max(1, Math.floor(maxFrames));
  const buckets: TimeBucket[] = [];
  for (let index = 0; index < count; index += 1) {
    const start = (durationSeconds * index) / count;
    const end = (durationSeconds * (index + 1)) / count;
    if (end - start <= 0) break;
    buckets.push({ startSeconds: round3(start), endSeconds: round3(end) });
  }
  return buckets;
}

export interface LocalFrameSampling {
  budget: number;
  minGapSeconds: number;
  effectiveIntervalSeconds: number;
  tailStartSeconds: number | null;
  resourceLimited: boolean;
}

/**
 * Plans a bounded local-video sampling budget from duration and mode. The
 * minimum gap guarantees the whole timeline fits in `budget` frames, while
 * scene/hybrid filters can spend the remaining budget on visual changes.
 */
export function planLocalFrameSampling(
  durationSeconds: number | null,
  intervalSeconds: number,
  frameMode: FrameMode,
  maxFrames = MAX_SAMPLE_FRAMES
): LocalFrameSampling {
  const requestedInterval =
    Number.isFinite(intervalSeconds) && intervalSeconds > 0
      ? Math.max(0.05, intervalSeconds)
      : DEFAULT_VIDEO_INTERVAL_SECONDS;
  if (maxFrames === UNLIMITED_FRAMES) {
    const tailStartSeconds =
      durationSeconds !== null && Number.isFinite(durationSeconds) && durationSeconds > 0
        ? round3(Math.max(0, durationSeconds - Math.min(TAIL_GUARD_SECONDS, durationSeconds * 0.25)))
        : null;
    return {
      budget: UNLIMITED_FRAMES,
      minGapSeconds: round3(Math.max(MIN_SAMPLE_GAP_SECONDS, requestedInterval / 2)),
      effectiveIntervalSeconds: requestedInterval,
      tailStartSeconds,
      resourceLimited: false
    };
  }
  const budget = Math.max(1, Math.floor(maxFrames));
  if (durationSeconds === null || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return {
      budget,
      minGapSeconds: round3(Math.max(MIN_SAMPLE_GAP_SECONDS, requestedInterval / 2)),
      effectiveIntervalSeconds: requestedInterval,
      tailStartSeconds: null,
      resourceLimited: false
    };
  }
  if (budget === 1) {
    const minGapSeconds = Math.max(MIN_SAMPLE_GAP_SECONDS, durationSeconds);
    const effectiveInterval = round3(Math.max(requestedInterval, minGapSeconds));
    const requestedFrameCount = Math.ceil(durationSeconds / requestedInterval) + 1;
    return {
      budget: 1,
      minGapSeconds: round3(minGapSeconds),
      effectiveIntervalSeconds: effectiveInterval,
      tailStartSeconds: null,
      resourceLimited:
        frameMode === 'interval' || frameMode === 'hybrid' ? requestedFrameCount > 1 : false
    };
  }
  const minGapSeconds = Math.max(MIN_SAMPLE_GAP_SECONDS, durationSeconds / (budget - 1));
  const effectiveInterval = round3(Math.max(requestedInterval, minGapSeconds));
  const tailWindow = Math.min(TAIL_GUARD_SECONDS, durationSeconds * 0.25);
  const tailStartSeconds = round3(Math.max(0, durationSeconds - tailWindow));
  const requestedFrameCount = Math.ceil(durationSeconds / requestedInterval) + 1;
  const resourceLimited =
    frameMode === 'interval' || frameMode === 'hybrid' ? requestedFrameCount > budget : false;
  return {
    budget,
    minGapSeconds: round3(minGapSeconds),
    effectiveIntervalSeconds: effectiveInterval,
    tailStartSeconds,
    resourceLimited
  };
}

export function patchTask(
  ctx: PluginKernelContext,
  id: string,
  patch: Omit<UpdateDistillTaskInput, 'id'>
): DistillTask | null {
  const task = ctx.tasks.updateTask({ id, ...patch });
  if (task) ctx.events.emit('tasks:changed', { taskId: id });
  return task;
}

export interface VideoProbeInfo {
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  hasAudio: boolean;
  /** ffprobe audio-stream duration (may be shorter than the container). */
  audioDurationSeconds: number | null;
}

interface FfprobeStream {
  codec_type?: unknown;
  width?: unknown;
  height?: unknown;
  duration?: unknown;
}

interface FfprobeOutput {
  format?: { duration?: unknown };
  streams?: FfprobeStream[];
}

function positiveNumber(value: unknown): number | null {
  const numeric =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
}

export interface MediaRunOptions {
  signal?: AbortSignal;
  isCancelled?: () => boolean;
}

function checkCancelled(options?: MediaRunOptions): void {
  if (options?.signal?.aborted || options?.isCancelled?.()) throw new SplitCancelledError();
}

async function runMediaCommand(
  command: string,
  args: string[],
  timeoutMs: number,
  options?: MediaRunOptions
): Promise<{ stdout: string; stderr: string }> {
  checkCancelled(options);
  try {
    return await runCommand(command, args, { timeoutMs, signal: options?.signal });
  } catch (error) {
    if (error instanceof CommandError && error.kind === 'aborted') throw new SplitCancelledError();
    throw error;
  }
}

export async function probeVideo(
  filePath: string,
  options?: MediaRunOptions
): Promise<VideoProbeInfo> {
  let stdout: string;
  try {
    const result = await runMediaCommand(
      'ffprobe',
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      PROBE_TIMEOUT_MS,
      options
    );
    stdout = result.stdout;
  } catch (error) {
    if (error instanceof SplitCancelledError) throw error;
    if (error instanceof CommandError && error.kind === 'not_found') {
      throw new Error(
        `系统缺少 ffprobe（ffmpeg）：请先安装 ffmpeg（${desktopSystemLabels(process.platform).ffmpeg}）后重试。`
      );
    }
    throw new Error(commandFailureText('ffprobe 探测视频失败', error));
  }
  let parsed: FfprobeOutput;
  try {
    parsed = JSON.parse(stdout) as FfprobeOutput;
  } catch {
    throw new Error('ffprobe 返回了无法解析的 JSON，无法读取视频信息');
  }
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const videoStream = streams.find((stream) => stream.codec_type === 'video');
  const audioStream = streams.find((stream) => stream.codec_type === 'audio');
  let durationSeconds = positiveNumber(parsed.format?.duration);
  if (durationSeconds === null) {
    for (const stream of streams) {
      const streamDuration = positiveNumber(stream.duration);
      if (streamDuration !== null) {
        durationSeconds = Math.max(durationSeconds ?? 0, streamDuration);
      }
    }
  }
  return {
    durationSeconds: durationSeconds === null ? null : round3(durationSeconds),
    width: positiveNumber(videoStream?.width),
    height: positiveNumber(videoStream?.height),
    hasAudio: Boolean(audioStream),
    audioDurationSeconds: positiveNumber(audioStream?.duration)
  };
}

function formatFilterNumber(value: number): string {
  return String(round3(value));
}

function tailSelectTerm(tailStartSeconds: number | null): string {
  if (tailStartSeconds === null || tailStartSeconds <= 0.05) return '';
  const tail = formatFilterNumber(tailStartSeconds);
  return `gte(t,${tail})*lt(prev_selected_t,${tail})`;
}

function joinSelectTerms(terms: string[]): string {
  return terms.filter((term) => term.length > 0).join('+');
}

function intervalFilter(sampling: LocalFrameSampling, width = MAX_FRAME_WIDTH): string {
  const terms = [
    'isnan(prev_selected_t)',
    `gte(t-prev_selected_t,${formatFilterNumber(sampling.effectiveIntervalSeconds)})`
  ];
  const tail = tailSelectTerm(sampling.tailStartSeconds);
  if (tail) terms.push(tail);
  return `select='${joinSelectTerms(terms)}',showinfo,scale='min(${width},iw)':-2`;
}

function sceneFilter(
  sampling: LocalFrameSampling,
  width = MAX_FRAME_WIDTH,
  threshold = SCENE_THRESHOLD
): string {
  const terms = [
    'isnan(prev_selected_t)',
    `gte(t-prev_selected_t,${formatFilterNumber(sampling.minGapSeconds)})*gt(scene,${threshold})`
  ];
  const tail = tailSelectTerm(sampling.tailStartSeconds);
  if (tail) terms.push(tail);
  return `select='${joinSelectTerms(terms)}',showinfo,scale='min(${width},iw)':-2`;
}

function hybridFilter(
  sampling: LocalFrameSampling,
  width = MAX_FRAME_WIDTH,
  threshold = SCENE_THRESHOLD
): string {
  const terms = [
    'isnan(prev_selected_t)',
    `gte(t-prev_selected_t,${formatFilterNumber(sampling.effectiveIntervalSeconds)})`,
    `gte(t-prev_selected_t,${formatFilterNumber(sampling.minGapSeconds)})*gt(scene,${threshold})`
  ];
  const tail = tailSelectTerm(sampling.tailStartSeconds);
  if (tail) terms.push(tail);
  return `select='${joinSelectTerms(terms)}',showinfo,scale='min(${width},iw)':-2`;
}

export function parseFrameFileIndex(fileName: string, prefix = 'frame'): number | null {
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`^${escaped}-(\\d+)\\.png$`).exec(fileName);
  if (!match?.[1]) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

export function listIndexedFrameFiles(
  workDir: string,
  prefix = 'frame'
): Array<{ file: string; frameIndex: number }> {
  try {
    return fs
      .readdirSync(workDir)
      .flatMap((file) => {
        const frameIndex = parseFrameFileIndex(file, prefix);
        return frameIndex === null ? [] : [{ file, frameIndex }];
      })
      .sort((a, b) => a.frameIndex - b.frameIndex || a.file.localeCompare(b.file));
  } catch {
    return [];
  }
}

function listFrameFiles(workDir: string, prefix = 'frame'): string[] {
  return listIndexedFrameFiles(workDir, prefix).map((entry) => entry.file);
}

/**
 * Associates `%04d`-style PNG filenames with showinfo `pts_time` entries using
 * the parsed integer frame index rather than lexicographical filename order
 * (which misaligns `frame-10000.png` between `frame-1000.png` and `frame-1001.png`).
 */
export function pairIndexedFrameFilesWithPts(
  files: ReadonlyArray<string>,
  ptsTimes: ReadonlyArray<number>,
  options: {
    prefix?: string;
    durationSeconds: number | null;
    effectiveInterval: number;
    timeOffsetSeconds?: number;
  }
): Array<{ file: string; frameIndex: number; estimated: boolean; t: number }> {
  const prefix = options.prefix ?? 'frame';
  const offset = options.timeOffsetSeconds ?? 0;
  const indexed = files
    .flatMap((file) => {
      const frameIndex = parseFrameFileIndex(file, prefix);
      return frameIndex === null ? [] : [{ file, frameIndex }];
    })
    .sort((a, b) => a.frameIndex - b.frameIndex || a.file.localeCompare(b.file));
  const total = indexed.length;
  return indexed
    .map(({ file, frameIndex }, pos) => {
      const pts = ptsTimes[frameIndex];
      const estimated = pts === undefined;
      const rawTime =
        pts !== undefined
          ? offset + pts
          : offset + fallbackFrameTime(pos, total, options.durationSeconds, options.effectiveInterval);
      return {
        file,
        frameIndex,
        estimated,
        t: round3(clampFrameTime(rawTime, options.durationSeconds !== null ? options.durationSeconds + offset : null))
      };
    })
    .sort((a, b) => a.t - b.t || a.frameIndex - b.frameIndex || a.file.localeCompare(b.file));
}

export function computeCoarseStepSeconds(
  durationSeconds: number | null,
  intervalSeconds: number
): number {
  const base = Number.isFinite(intervalSeconds) && intervalSeconds > 0 ? intervalSeconds : 1.5;
  const clampedBase = Math.max(COARSE_MIN_STEP_SECONDS, Math.min(COARSE_MAX_STEP_SECONDS, base));
  if (durationSeconds === null || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return round3(clampedBase);
  }
  return round3(Math.max(clampedBase, durationSeconds / COARSE_MAX_CANDIDATES));
}

function computeUnlimitedCoarseStepSeconds(intervalSeconds: number): number {
  const base = Number.isFinite(intervalSeconds) && intervalSeconds > 0 ? intervalSeconds : 1.5;
  return round3(Math.max(COARSE_MIN_STEP_SECONDS, Math.min(COARSE_MAX_STEP_SECONDS, base)));
}

/** Bounded duration-scaled timeout for coarse FFmpeg pass: clamp(60s, round(d * 0.05) + 45s, 240s). */
export function computeCoarseTimeoutMs(durationSeconds: number | null): number {
  if (durationSeconds === null || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return COARSE_FFMPEG_TIMEOUT_MS;
  }
  const seconds = Math.round(durationSeconds * 0.05) + 45;
  return Math.max(COARSE_MIN_TIMEOUT_MS, Math.min(COARSE_MAX_TIMEOUT_MS, seconds * 1000));
}

export type FramePipelineKind =
  | 'smart_284'
  | 'legacy_fallback'
  | 'timeout_seek'
  | 'interval'
  | 'audio_only';

export function buildTimeoutSeekTimestamps(
  durationSeconds: number | null,
  budget: number,
  maxPoints = MAX_TIMEOUT_SEEK_POINTS
): number[] {
  const count = Math.max(1, Math.min(Math.floor(budget), Math.floor(maxPoints)));
  if (durationSeconds === null || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return [0];
  }
  if (count === 1 || durationSeconds <= 0.1) return [0];
  const end = round3(Math.max(0, durationSeconds - 0.1));
  const out: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const t = round3(clampFrameTime((end * i) / (count - 1), durationSeconds));
    if (out.length === 0 || t > out[out.length - 1]!) out.push(t);
  }
  return out;
}

/**
 * Sort extracted frames chronologically and collapse identical rounded timestamps,
 * preferring exact (non-estimated) entries when two seeks converge on the same time.
 */
export function dedupeAndSortExtractedFrames<
  T extends { filePath: string; t: number; estimated: boolean }
>(frames: ReadonlyArray<T>): T[] {
  const sorted = [...frames].sort(
    (a, b) =>
      a.t - b.t ||
      Number(a.estimated) - Number(b.estimated) ||
      a.filePath.localeCompare(b.filePath)
  );
  const kept: T[] = [];
  const droppedPaths: string[] = [];
  for (const frame of sorted) {
    const key = round3(frame.t);
    const prev = kept[kept.length - 1];
    if (prev && round3(prev.t) === key) {
      if (frame.filePath !== prev.filePath) droppedPaths.push(frame.filePath);
      continue;
    }
    kept.push(frame);
  }
  for (const droppedPath of droppedPaths) {
    try {
      fs.rmSync(droppedPath, { force: true });
    } catch {
      // best effort cleanup
    }
  }
  return kept;
}

export interface SmartFramePlan {
  coarseCount: number;
  coarseStepSeconds: number;
  candidatesEvaluated: number;
  selected: Array<{ t: number; estimated: boolean }>;
  replacedCount: number;
  poolSize: number;
  capacity: number;
}

export interface SmartFrameExtractionResult {
  frames: Array<{ filePath: string; t: number; estimated: boolean }>;
  hiResDir: string;
  coarseCount: number;
  coarseStepSeconds: number;
  candidatesEvaluated: number;
  sceneJumpCount?: number;
  dedupSkipCount?: number;
  replacedCount: number;
  poolSize: number;
  capacity: number;
  pipelineKind?: Extract<FramePipelineKind, 'smart_284' | 'timeout_seek'>;
  coarseTimedOut?: boolean;
  unknownDurationCapReached?: boolean;
}

export interface SmartFrameOptions extends MediaRunOptions {
  probe: VideoProbeInfo;
  workDir: string;
  frameMode: 'scene' | 'hybrid';
  intervalSeconds: number;
  budget: number;
  contentProfile?: DistillContentPresetId;
  useAdvanced?: boolean;
  sensitivity?: SceneSensitivity;
  preset?: DistillPresetParams | null;
  coarseTimeoutMs?: number;
  /** Override per-window candidate cap (defaults to COARSE_MAX_CANDIDATES = 600). */
  maxCandidatesPerWindow?: number;
}

async function extractHiResByTimestamps(
  filePath: string,
  targets: Array<{ idx: number; t: number; estimated: boolean; outPath: string }>,
  options: SmartFrameOptions
): Promise<Array<{ filePath: string; t: number; estimated: boolean }>> {
  const maxWidth = options.preset?.maxFrameWidth ?? MAX_FRAME_WIDTH;
  const extractedResults: Array<{ filePath: string; t: number; estimated: boolean } | null> =
    new Array(targets.length).fill(null);

  let cursor = 0;
  const workerCount = Math.min(HI_RES_EXTRACT_CONCURRENCY, targets.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      checkCancelled(options);
      const currentIndex = cursor;
      cursor += 1;
      const target = targets[currentIndex];
      if (!target) return;
      const seekCandidates =
        target.t > 0.5 ? [target.t, round3(Math.max(0, target.t - 0.5))] : [target.t];
      for (let seekIndex = 0; seekIndex < seekCandidates.length; seekIndex += 1) {
        const seekT = seekCandidates[seekIndex]!;
        const isFallbackSeek = seekIndex > 0;
        try {
          await runMediaCommand(
            'ffmpeg',
            [
              '-hide_banner',
              '-loglevel',
              'error',
              '-nostdin',
              '-y',
              '-ss',
              String(seekT),
              '-i',
              filePath,
              '-frames:v',
              '1',
              '-an',
              '-sn',
              '-vf',
              `scale='min(${maxWidth},iw)':-2`,
              target.outPath
            ],
            HI_RES_EXTRACT_TIMEOUT_MS,
            options
          );
          if (fs.existsSync(target.outPath) && fs.statSync(target.outPath).size > 0) {
            extractedResults[currentIndex] = {
              filePath: target.outPath,
              t: isFallbackSeek ? seekT : target.t,
              estimated: isFallbackSeek ? true : target.estimated
            };
            break;
          }
        } catch (error) {
          if (error instanceof SplitCancelledError) throw error;
          if (error instanceof CommandError && error.kind === 'not_found') {
            throw ffmpegMissingError();
          }
        }
      }
    }
  });
  await Promise.all(workers);

  const rawFrames = extractedResults.filter(
    (item): item is { filePath: string; t: number; estimated: boolean } => item !== null
  );
  return dedupeAndSortExtractedFrames(rawFrames);
}

async function extractTailCoarseEntry(
  filePath: string,
  options: SmartFrameOptions,
  coarseDir: string
): Promise<{ filePath: string; t: number; estimated: boolean } | null> {
  const duration = options.probe.durationSeconds;
  const hasDuration = duration !== null && Number.isFinite(duration) && duration > 0;
  const tailDir = path.join(coarseDir, 'tail');
  fs.mkdirSync(tailDir, { recursive: true });
  const tailPattern = path.join(tailDir, 'tail-%04d.png');
  const windowSeconds = hasDuration
    ? Math.min(TAIL_PROBE_WINDOW_SECONDS, duration)
    : TAIL_PROBE_WINDOW_SECONDS;
  const seekStart = hasDuration ? round3(Math.max(0, duration - windowSeconds)) : null;
  const tailArgs = [
    '-hide_banner',
    '-loglevel',
    'info',
    '-nostdin',
    '-y',
    ...(hasDuration
      ? ['-ss', String(seekStart), '-copyts']
      : ['-sseof', `-${windowSeconds}`, '-copyts']),
    '-i',
    filePath,
    '-an',
    '-sn',
    '-fps_mode',
    'vfr',
    '-vf',
    `showinfo,scale='min(${COARSE_MAX_WIDTH},iw)':-2`,
    '-start_number',
    '0',
    tailPattern
  ];
  let stderr = '';
  try {
    const result = await runMediaCommand('ffmpeg', tailArgs, HI_RES_EXTRACT_TIMEOUT_MS, options);
    stderr = result.stderr;
  } catch (error) {
    if (error instanceof SplitCancelledError) throw error;
    if (error instanceof CommandError && error.kind === 'not_found') throw ffmpegMissingError();
    return null;
  }
  const files = listFrameFiles(tailDir, 'tail');
  if (files.length === 0) return null;
  const lastIndex = files.length - 1;
  const lastFile = path.join(tailDir, files[lastIndex]!);
  const ptsTimes = parsePtsTimes(stderr);
  const rawPts = ptsTimes[lastIndex];
  if (rawPts !== undefined) {
    return {
      filePath: lastFile,
      t: round3(clampFrameTime(rawPts, duration)),
      estimated: false
    };
  }
  if (hasDuration) {
    return {
      filePath: lastFile,
      t: round3(clampFrameTime(Math.max(0, duration - 0.1), duration)),
      estimated: true
    };
  }
  return null;
}

function pickTailEvictionVictim(
  entries: ReturnType<BoundedFramePool['getEntries']>
): ReturnType<BoundedFramePool['getEntries']>[number] | null {
  const unlocked = entries.filter((entry) => !entry.locked && !entry.isStart);
  if (unlocked.length === 0) return null;
  const bucketCounts = new Map<number, number>();
  for (const entry of entries) {
    bucketCounts.set(entry.bucket, (bucketCounts.get(entry.bucket) ?? 0) + 1);
  }
  unlocked.sort((a, b) => {
    const aCrowded = (bucketCounts.get(a.bucket) ?? 0) >= 2 ? 0 : 1;
    const bCrowded = (bucketCounts.get(b.bucket) ?? 0) >= 2 ? 0 : 1;
    if (aCrowded !== bCrowded) return aCrowded - bCrowded;
    if (a.score !== b.score) return a.score - b.score;
    return b.anchorMs - a.anchorMs;
  });
  return unlocked[0] ?? null;
}

async function extractSmartFramesUnlimited(
  filePath: string,
  options: SmartFrameOptions
): Promise<SmartFrameExtractionResult | null> {
  const coarseStepSeconds = computeUnlimitedCoarseStepSeconds(options.intervalSeconds);
  const maxCandidatesPerWindow =
    typeof options.maxCandidatesPerWindow === 'number' &&
    Number.isFinite(options.maxCandidatesPerWindow) &&
    options.maxCandidatesPerWindow >= 1
      ? Math.floor(options.maxCandidatesPerWindow)
      : COARSE_MAX_CANDIDATES;
  const windowSeconds = round3(coarseStepSeconds * maxCandidatesPerWindow);
  const duration = options.probe.durationSeconds;
  const hasDuration = duration !== null && Number.isFinite(duration) && duration > 0;
  const maxHeartbeat = options.preset?.maxHeartbeatSeconds ?? DEFAULT_MAX_HEARTBEAT_SECONDS;
  const subtitleMaskEnabled = options.preset?.subtitleMaskEnabled;
  const coarseFilter = `select='${joinSelectTerms([
    'isnan(prev_selected_t)',
    `gte(t-prev_selected_t,${formatFilterNumber(coarseStepSeconds)})`
  ])}',showinfo,scale='min(${COARSE_MAX_WIDTH},iw)':-2`;

  let lastAcceptedSig: VisualSignature | null = null;
  let prevProbeSig: VisualSignature | null = null;
  let lastCaptureAnchor: number | null = null;
  let rowChangeMemory: RowChangeMemory = EMPTY_ROW_CHANGE_MEMORY;
  let coarseCount = 0;
  let candidatesEvaluated = 0;
  let sceneJumpCount = 0;
  let dedupSkipCount = 0;
  const selectedTargets: Array<{ t: number; estimated: boolean }> = [];
  let hiResDir: string | null = null;

  try {
    let windowStart = 0;
    let windowIndex = 0;
    while (true) {
      checkCancelled(options);
      if (hasDuration && windowStart >= duration! - 0.05) break;
      const remaining = hasDuration ? Math.max(0.1, round3(duration! - windowStart)) : windowSeconds;
      const windowSpan = hasDuration ? Math.min(windowSeconds, remaining) : windowSeconds;
      const isLastKnownWindow = hasDuration && windowStart + windowSpan >= duration! - 0.05;
      const windowDir = fs.mkdtempSync(path.join(options.workDir, `coarse-w${windowIndex}-`));
      try {
        const pattern = path.join(windowDir, 'coarse-%04d.png');
        // Keep window-relative PTS (never pass `-copyts` with input `-ss` + output `-t`,
        // otherwise absolute PTS collides with the window duration cutoff and drops frames).
        const args = [
          '-hide_banner',
          '-loglevel',
          'info',
          '-nostdin',
          '-y',
          ...(windowStart > 0 ? ['-ss', String(round3(windowStart))] : []),
          '-i',
          filePath,
          ...(hasDuration ? ['-t', String(round3(windowSpan))] : []),
          '-an',
          '-sn',
          '-fps_mode',
          'vfr',
          '-vf',
          coarseFilter,
          '-frames:v',
          String(maxCandidatesPerWindow),
          '-start_number',
          '0',
          pattern
        ];
        const timeoutMs = options.coarseTimeoutMs ?? computeCoarseTimeoutMs(windowSpan);
        let stderr = '';
        let indexedFiles: Array<{ file: string; frameIndex: number }> = [];
        let windowFailed = false;
        const maxAttempts = 2;
        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
          checkCancelled(options);
          for (const existing of listFrameFiles(windowDir, 'coarse')) {
            fs.rmSync(path.join(windowDir, existing), { force: true });
          }
          windowFailed = false;
          try {
            const result = await runMediaCommand('ffmpeg', args, timeoutMs, options);
            stderr = result.stderr;
            indexedFiles = listIndexedFrameFiles(windowDir, 'coarse');
            if (indexedFiles.length > 0 || !hasDuration || isLastKnownWindow) {
              break;
            }
          } catch (error) {
            if (error instanceof SplitCancelledError) throw error;
            if (error instanceof CommandError && error.kind === 'not_found') {
              throw ffmpegMissingError();
            }
            windowFailed = true;
            indexedFiles = [];
            stderr = '';
          }
        }
        if (windowFailed) {
          // Never silently report a truncated smart_284 result; trigger legacy fallback.
          return null;
        }
        if (indexedFiles.length === 0) {
          if (windowIndex === 0) return null;
          if (hasDuration && !isLastKnownWindow) {
            // Unexpected empty window well before known EOF after retry: degrade to fallback.
            return null;
          }
          break;
        }
        const ptsTimes = parsePtsTimes(stderr);
        const windowEntries = indexedFiles
          .map(({ file, frameIndex }, pos) => {
            const relPts = ptsTimes[frameIndex];
            const estimated = relPts === undefined;
            const resolvedT =
              relPts !== undefined
                ? windowStart + relPts
                : windowStart +
                  fallbackFrameTime(pos, indexedFiles.length, windowSpan, coarseStepSeconds);
            return {
              filePath: path.join(windowDir, file),
              estimated,
              t: round3(clampFrameTime(resolvedT, duration))
            };
          })
          .filter((entry) => windowIndex === 0 || entry.t > (lastCaptureAnchor ?? -1) - coarseStepSeconds)
          .sort((a, b) => a.t - b.t || a.filePath.localeCompare(b.filePath));
        const reachedUnknownEof = !hasDuration && indexedFiles.length < maxCandidatesPerWindow;
        const isLastWindow = isLastKnownWindow || reachedUnknownEof;
        if (isLastWindow) {
          const tailEntry = await extractTailCoarseEntry(filePath, options, windowDir);
          if (tailEntry) {
            const lastEntry = windowEntries[windowEntries.length - 1];
            if (!lastEntry || tailEntry.t > lastEntry.t + 0.05) {
              windowEntries.push(tailEntry);
            }
          }
        }
        coarseCount += windowEntries.length;

        const lastOverallT = windowEntries[windowEntries.length - 1]?.t ?? windowStart;
        for (let index = 0; index < windowEntries.length; index += 1) {
          checkCancelled(options);
          const entry = windowEntries[index]!;
          const isLastFrame = isLastWindow && index === windowEntries.length - 1;
          let png: Buffer;
          try {
            png = fs.readFileSync(entry.filePath);
          } catch {
            continue;
          }
          const sig = extractVisualSignature(png, {
            videoWidth: options.probe.width,
            videoHeight: options.probe.height,
            contentProfile: options.contentProfile,
            subtitleMaskEnabled
          });
          if (!sig) continue;
          candidatesEvaluated += 1;

          const isFirst = lastAcceptedSig === null;
          const baseJumpCtx = {
            contentProfile: options.contentProfile,
            useAdvanced: options.useAdvanced === true,
            mode: options.frameMode,
            sensitivity: options.sensitivity,
            cooldownSeconds: options.preset?.cooldownSeconds,
            maxHeartbeatSeconds: maxHeartbeat,
            anchorSeconds: entry.t,
            prevCheckedAnchor: null,
            lastCaptureAnchor,
            capturedFrames: [] as const,
            rowChangeSummary: rowChangeMemory.summary
          };
          const decision = evaluateFrameJump(lastAcceptedSig, sig, baseJumpCtx);
          let shouldCapture = isFirst || decision.action === 'capture';
          let tailVisuallyDistinct = false;
          if (isLastFrame && lastCaptureAnchor !== null) {
            const noCooldown = evaluateFrameJump(lastAcceptedSig, sig, {
              ...baseJumpCtx,
              cooldownSeconds: 0
            });
            tailVisuallyDistinct = noCooldown.reason === 'scene_jump';
            if (
              !shouldCapture &&
              (tailVisuallyDistinct || entry.t - lastCaptureAnchor >= maxHeartbeat)
            ) {
              shouldCapture = true;
            }
          }
          if (
            !isFirst &&
            shouldCapture &&
            (decision.reason === 'scene_jump' || tailVisuallyDistinct)
          ) {
            sceneJumpCount += 1;
          }
          if (prevProbeSig) {
            rowChangeMemory = updateRowChangeMemory(rowChangeMemory, prevProbeSig, sig, {
              subtitleBandRatio: sig.subtitleBandRatio
            });
          }
          prevProbeSig = sig;
          if (!shouldCapture) {
            if (
              decision.reason === 'duplicate_skip' ||
              decision.reason === 'cooldown_skip' ||
              decision.reason === 'revisit_skip'
            ) {
              dedupSkipCount += 1;
            }
            continue;
          }
          const prevTarget = selectedTargets[selectedTargets.length - 1];
          if (!prevTarget || Math.abs(entry.t - prevTarget.t) > 0.05) {
            selectedTargets.push({ t: entry.t, estimated: entry.estimated });
            lastAcceptedSig = sig;
            lastCaptureAnchor = entry.t;
          }
        }

        if (isLastWindow) break;
        const advanceTo =
          indexedFiles.length >= maxCandidatesPerWindow && lastOverallT > windowStart + coarseStepSeconds
            ? Math.min(
                windowStart + windowSpan,
                round3(lastOverallT + coarseStepSeconds * 0.5)
              )
            : round3(windowStart + windowSpan);
        if (advanceTo <= windowStart + 0.05) break;
        windowStart = advanceTo;
        windowIndex += 1;
      } finally {
        fs.rmSync(windowDir, { recursive: true, force: true });
      }
    }

    if (selectedTargets.length === 0) return null;
    hiResDir = fs.mkdtempSync(path.join(options.workDir, 'hires-'));
    const allFrames: Array<{ filePath: string; t: number; estimated: boolean }> = [];
    const batchSize = 64;
    for (let offset = 0; offset < selectedTargets.length; offset += batchSize) {
      checkCancelled(options);
      const batch = selectedTargets.slice(offset, offset + batchSize).map((item, idx) => {
        const globalIdx = offset + idx;
        return {
          idx: globalIdx,
          t: round3(clampFrameTime(item.t, options.probe.durationSeconds)),
          estimated: item.estimated,
          outPath: path.join(hiResDir!, `hires-${String(globalIdx).padStart(4, '0')}.png`)
        };
      });
      const extracted = await extractHiResByTimestamps(filePath, batch, options);
      allFrames.push(...extracted);
    }
    const frames = dedupeAndSortExtractedFrames(allFrames);
    if (frames.length === 0) {
      fs.rmSync(hiResDir, { recursive: true, force: true });
      hiResDir = null;
      return null;
    }
    return {
      frames,
      hiResDir,
      coarseCount,
      coarseStepSeconds,
      candidatesEvaluated,
      sceneJumpCount,
      dedupSkipCount,
      replacedCount: 0,
      poolSize: frames.length,
      capacity: UNLIMITED_FRAMES,
      pipelineKind: 'smart_284',
      coarseTimedOut: false,
      unknownDurationCapReached: false
    };
  } catch (error) {
    if (hiResDir) fs.rmSync(hiResDir, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Three-stage smart extraction aligned with web auto-capture (Item 284):
 *   A. Low-res coarse sampling (bounded <= 600 candidates when budget > 0, or
 *      serial sliding 600-candidate windows until EOF when budget === 0) + tail EOF frame
 *   B. Streaming per-frame visual gating (BoundedFramePool when budget > 0)
 *   C. Targeted high-res FFmpeg re-extraction only for retained timestamps
 */
export async function extractSmartFrames(
  filePath: string,
  options: SmartFrameOptions
): Promise<SmartFrameExtractionResult | null> {
  if (options.budget === UNLIMITED_FRAMES) {
    return extractSmartFramesUnlimited(filePath, options);
  }
  const coarseStepSeconds = computeCoarseStepSeconds(
    options.probe.durationSeconds,
    options.intervalSeconds
  );
  const coarseTimeoutMs = options.coarseTimeoutMs ?? computeCoarseTimeoutMs(options.probe.durationSeconds);
  const coarseDir = fs.mkdtempSync(path.join(options.workDir, 'coarse-'));
  let hiResDir: string | null = null;
  try {
    checkCancelled(options);
    const coarsePattern = path.join(coarseDir, 'coarse-%04d.png');
    // Uniform coarse sampling without a premature duration-2s reset so last-second flips are never skipped.
    const coarseTerms = [
      'isnan(prev_selected_t)',
      `gte(t-prev_selected_t,${formatFilterNumber(coarseStepSeconds)})`
    ];
    const coarseFilter = `select='${joinSelectTerms(coarseTerms)}',showinfo,scale='min(${COARSE_MAX_WIDTH},iw)':-2`;
    const coarseArgs = [
      '-hide_banner',
      '-loglevel',
      'info',
      '-nostdin',
      '-y',
      '-i',
      filePath,
      '-an',
      '-sn',
      '-fps_mode',
      'vfr',
      '-vf',
      coarseFilter,
      '-frames:v',
      String(COARSE_MAX_CANDIDATES),
      '-start_number',
      '0',
      coarsePattern
    ];
    let stderr = '';
    try {
      const result = await runMediaCommand('ffmpeg', coarseArgs, coarseTimeoutMs, options);
      stderr = result.stderr;
    } catch (error) {
      if (error instanceof SplitCancelledError) throw error;
      if (error instanceof CommandError && error.kind === 'not_found') throw ffmpegMissingError();
      if (error instanceof CommandError && error.kind === 'timeout') {
        // Avoid repeating a full-video 45s decode scan after coarse timeout; switch to bounded fast -ss seeks.
        const capacity = Math.max(1, Math.floor(options.budget));
        const seekTimestamps = buildTimeoutSeekTimestamps(options.probe.durationSeconds, capacity);
        hiResDir = fs.mkdtempSync(path.join(options.workDir, 'hires-'));
        const targets = seekTimestamps.map((t, idx) => ({
          idx,
          t,
          estimated: options.probe.durationSeconds === null || options.probe.durationSeconds <= 0,
          outPath: path.join(hiResDir!, `hires-${String(idx).padStart(4, '0')}.png`)
        }));
        const frames = await extractHiResByTimestamps(filePath, targets, options);
        if (frames.length === 0) {
          fs.rmSync(hiResDir, { recursive: true, force: true });
          hiResDir = null;
          throw new Error(
            commandFailureText('ffmpeg 智能粗采超时且按点回抽未取得可用画面', error)
          );
        }
        return {
          frames,
          hiResDir,
          coarseCount: 0,
          coarseStepSeconds,
          candidatesEvaluated: seekTimestamps.length,
          sceneJumpCount: 0,
          dedupSkipCount: 0,
          replacedCount: 0,
          poolSize: frames.length,
          capacity,
          pipelineKind: 'timeout_seek',
          coarseTimedOut: true,
          unknownDurationCapReached: false
        };
      }
      return null;
    }
    const files = listFrameFiles(coarseDir, 'coarse');
    if (files.length === 0) return null;
    const hasDuration =
      options.probe.durationSeconds !== null &&
      Number.isFinite(options.probe.durationSeconds) &&
      options.probe.durationSeconds > 0;
    const unknownDurationCapReached = !hasDuration && files.length >= COARSE_MAX_CANDIDATES;
    const ptsTimes = parsePtsTimes(stderr);
    const coarseEntries = files
      .map((file, index) => {
        const pts = ptsTimes[index];
        const estimated = pts === undefined;
        return {
          filePath: path.join(coarseDir, file),
          estimated,
          t: round3(
            clampFrameTime(
              pts ??
                fallbackFrameTime(
                  index,
                  files.length,
                  options.probe.durationSeconds,
                  coarseStepSeconds
                ),
              options.probe.durationSeconds
            )
          )
        };
      })
      .sort((a, b) => a.t - b.t || a.filePath.localeCompare(b.filePath));

    // Separately probe the final decodable frame near EOF so flips inside the last second are evaluated.
    if (!unknownDurationCapReached) {
      const tailEntry = await extractTailCoarseEntry(filePath, options, coarseDir);
      if (tailEntry) {
        const lastCoarse = coarseEntries[coarseEntries.length - 1];
        if (!lastCoarse || tailEntry.t > lastCoarse.t + 0.05) {
          coarseEntries.push(tailEntry);
        }
      }
    }

    const capacity = Math.max(1, Math.floor(options.budget));
    const pool = new BoundedFramePool({
      capacity,
      durationMs: hasDuration ? options.probe.durationSeconds! * 1000 : null,
      targetGapSeconds: options.preset?.targetGapSeconds ?? 60,
      scorer: defaultFrameScorer
    });
    const maxHeartbeat =
      options.preset?.maxHeartbeatSeconds ?? DEFAULT_MAX_HEARTBEAT_SECONDS;
    const subtitleMaskEnabled = options.preset?.subtitleMaskEnabled;
    let lastAcceptedSig: VisualSignature | null = null;
    let prevProbeSig: VisualSignature | null = null;
    let lastAcceptedGray: Uint8Array | null = null;
    let lastAcceptedGrayWidth = 0;
    let lastAcceptedGrayHeight = 0;
    let lastAcceptedFeatures: FrameFeatures | null = null;
    let lastCaptureAnchor: number | null = null;
    let rowChangeMemory: RowChangeMemory = EMPTY_ROW_CHANGE_MEMORY;
    let candidatesEvaluated = 0;
    let sceneJumpCount = 0;
    let dedupSkipCount = 0;
    let replacedCount = 0;
    const estimatedById = new Map<string, boolean>();
    let forcedTailTarget: { cardId: string; anchorMs: number } | null = null;

    for (let index = 0; index < coarseEntries.length; index += 1) {
      checkCancelled(options);
      const entry = coarseEntries[index]!;
      const isLastFrame = index === coarseEntries.length - 1;
      let png: Buffer;
      try {
        png = fs.readFileSync(entry.filePath);
      } catch {
        continue;
      }
      const sig = extractVisualSignature(png, {
        videoWidth: options.probe.width,
        videoHeight: options.probe.height,
        contentProfile: options.contentProfile,
        subtitleMaskEnabled
      });
      if (!sig) continue;
      candidatesEvaluated += 1;

      const isFirst = lastAcceptedSig === null;
      const baseJumpCtx = {
        contentProfile: options.contentProfile,
        useAdvanced: options.useAdvanced === true,
        mode: options.frameMode,
        sensitivity: options.sensitivity,
        cooldownSeconds: options.preset?.cooldownSeconds,
        maxHeartbeatSeconds: maxHeartbeat,
        anchorSeconds: entry.t,
        prevCheckedAnchor: null,
        lastCaptureAnchor,
        capturedFrames: [] as const,
        rowChangeSummary: rowChangeMemory.summary
      };
      const decision = evaluateFrameJump(lastAcceptedSig, sig, baseJumpCtx);
      let shouldCapture = isFirst || decision.action === 'capture';
      let tailVisuallyDistinct = false;
      if (isLastFrame && lastCaptureAnchor !== null) {
        const noCooldown = evaluateFrameJump(lastAcceptedSig, sig, {
          ...baseJumpCtx,
          cooldownSeconds: 0
        });
        tailVisuallyDistinct = noCooldown.reason === 'scene_jump';
        if (!shouldCapture && (tailVisuallyDistinct || entry.t - lastCaptureAnchor >= maxHeartbeat)) {
          shouldCapture = true;
        }
      }
      if (!isFirst && shouldCapture && (decision.reason === 'scene_jump' || tailVisuallyDistinct)) {
        sceneJumpCount += 1;
      }
      if (prevProbeSig) {
        rowChangeMemory = updateRowChangeMemory(rowChangeMemory, prevProbeSig, sig, {
          subtitleBandRatio: sig.subtitleBandRatio
        });
      }
      prevProbeSig = sig;
      if (!shouldCapture) {
        if (
          decision.reason === 'duplicate_skip' ||
          decision.reason === 'cooldown_skip' ||
          decision.reason === 'revisit_skip'
        ) {
          dedupSkipCount += 1;
        }
        continue;
      }

      const structural = extractFrameStructuralFeatures({
        png,
        width: sig.width,
        height: sig.height,
        videoWidth: options.probe.width,
        videoHeight: options.probe.height,
        contentProfile: options.contentProfile,
        subtitleMaskEnabled,
        edgeThreshold: options.preset?.blockMadThreshold,
        prevGray: lastAcceptedGray,
        prevGrayWidth: lastAcceptedGray ? lastAcceptedGrayWidth : undefined,
        prevGrayHeight: lastAcceptedGray ? lastAcceptedGrayHeight : undefined,
        prevFeatures: lastAcceptedFeatures,
        madThreshold: decision.thresholds.madThreshold,
        blockThreshold: decision.thresholds.blockThreshold,
        dHashThreshold: decision.thresholds.dHashThreshold
      });
      const features: FrameFeatures = structural
        ? {
            change: structural.change,
            gain: structural.gain,
            edges: structural.edges,
            clarity: structural.clarity
          }
        : isFirst
          ? { change: 1, gain: 1, edges: 0, clarity: 0 }
          : { change: 0, gain: 0, edges: 0, clarity: 0 };
      const cardId = `lv-cand-${index}`;
      const candidate: FramePoolCandidate = {
        cardId,
        anchorMs: Math.round(entry.t * 1000),
        features,
        captureSource: 'local-auto-sample',
        hasImage: true,
        ...(isFirst ? { isStart: true, locked: true } : {})
      };
      const evaluation = pool.evaluate(candidate);
      let accepted = false;
      if (evaluation.action === 'add') {
        accepted = pool.commitAdd(candidate);
      } else if (evaluation.action === 'replace') {
        accepted = pool.commitReplace(evaluation.victimCardId, candidate);
        if (accepted) {
          replacedCount += 1;
          estimatedById.delete(evaluation.victimCardId);
        }
      } else if (isLastFrame && tailVisuallyDistinct) {
        // Ensure a visually distinct final frame is never silently dropped by pool reservation or hysteresis.
        const snapshot = pool.getEntries();
        if (snapshot.length >= capacity) {
          const victim = pickTailEvictionVictim(snapshot);
          if (victim && pool.removeById(victim.cardId)) {
            replacedCount += 1;
            estimatedById.delete(victim.cardId);
            accepted = pool.commitAdd(candidate);
            if (!accepted) {
              forcedTailTarget = { cardId, anchorMs: Math.round(entry.t * 1000) };
              accepted = true;
            }
          }
        } else {
          forcedTailTarget = { cardId, anchorMs: Math.round(entry.t * 1000) };
          accepted = true;
        }
      }
      if (accepted) {
        estimatedById.set(cardId, entry.estimated);
        lastAcceptedSig = sig;
        lastCaptureAnchor = entry.t;
        if (structural) {
          lastAcceptedGray = structural.gray;
          lastAcceptedGrayWidth = structural.grayWidth;
          lastAcceptedGrayHeight = structural.grayHeight;
          lastAcceptedFeatures = features;
        }
      }
    }

    const poolEntries = pool.getEntries();
    const selectedTargets: Array<{ cardId: string; anchorMs: number }> = [
      ...poolEntries.map((item) => ({ cardId: item.cardId, anchorMs: item.anchorMs }))
    ];
    if (
      forcedTailTarget &&
      !selectedTargets.some((item) => item.cardId === forcedTailTarget!.cardId)
    ) {
      selectedTargets.push(forcedTailTarget);
      selectedTargets.sort((a, b) => a.anchorMs - b.anchorMs || a.cardId.localeCompare(b.cardId));
    }
    if (selectedTargets.length === 0) return null;

    // Stage B done: release all low-res candidate PNGs before Stage C.
    fs.rmSync(coarseDir, { recursive: true, force: true });

    // Stage C: targeted high-res extraction only for retained timestamps.
    hiResDir = fs.mkdtempSync(path.join(options.workDir, 'hires-'));
    const targets = selectedTargets.map((item, idx) => ({
      idx,
      t: round3(clampFrameTime(item.anchorMs / 1000, options.probe.durationSeconds)),
      estimated: estimatedById.get(item.cardId) === true,
      outPath: path.join(hiResDir!, `hires-${String(idx).padStart(4, '0')}.png`)
    }));
    const frames = await extractHiResByTimestamps(filePath, targets, options);
    if (frames.length === 0) {
      fs.rmSync(hiResDir, { recursive: true, force: true });
      hiResDir = null;
      return null;
    }
    return {
      frames,
      hiResDir,
      coarseCount: coarseEntries.length,
      coarseStepSeconds,
      candidatesEvaluated,
      sceneJumpCount,
      dedupSkipCount,
      replacedCount,
      poolSize: selectedTargets.length,
      capacity,
      pipelineKind: 'smart_284',
      coarseTimedOut: false,
      unknownDurationCapReached
    };
  } catch (error) {
    if (hiResDir) fs.rmSync(hiResDir, { recursive: true, force: true });
    throw error;
  } finally {
    fs.rmSync(coarseDir, { recursive: true, force: true });
  }
}

function parsePtsTimes(stderr: string): number[] {
  const times: number[] = [];
  const pattern = /pts_time:\s*([0-9]+(?:\.[0-9]+)?)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(stderr)) !== null) {
    const value = Number(match[1]);
    if (Number.isFinite(value) && value >= 0) times.push(value);
  }
  return times;
}

function fallbackFrameTime(
  index: number,
  count: number,
  durationSeconds: number | null,
  intervalSeconds: number
): number {
  if (durationSeconds !== null && durationSeconds > 0 && count > 0) {
    return (durationSeconds * index) / count;
  }
  return index * intervalSeconds;
}

function clampFrameTime(seconds: number, durationSeconds: number | null): number {
  const upper =
    durationSeconds !== null && durationSeconds > 0
      ? Math.max(0, durationSeconds - 0.01)
      : Number.POSITIVE_INFINITY;
  return Math.max(0, Math.min(seconds, upper));
}

export interface ExtractedFrame {
  png: Buffer;
  t: number;
  /** True when `showinfo` had no pts_time and `t` was estimated from duration/count. */
  estimated?: boolean;
  syntheticAudioCover?: boolean;
}

export interface ExtractFramesOptions extends MediaRunOptions {
  frameMode: FrameMode;
  intervalSeconds: number;
  durationSeconds: number | null;
  workDir: string;
  maxFrames?: number;
  sceneThreshold?: number;
  sceneMinGapSeconds?: number;
  minGapSeconds?: number;
  maxFrameWidth?: number;
}

function ffmpegMissingError(): Error {
  return new Error(
    `系统缺少 ffmpeg：请先安装 ffmpeg（${desktopSystemLabels(process.platform).ffmpeg}）后重试。`
  );
}

export interface ExtractedFrameRef {
  filePath: string;
  t: number;
  estimated?: boolean;
  syntheticAudioCover?: boolean;
}

export interface ExtractedFrameRefsResult {
  frames: ExtractedFrameRef[];
  actualMode: FrameMode;
}

export interface ExtractedFramesResult {
  frames: ExtractedFrame[];
  actualMode: FrameMode;
}

const INTERVAL_BATCH_MAX_FRAMES = 600;

export async function extractFrameRefsWithMeta(
  filePath: string,
  options: ExtractFramesOptions
): Promise<ExtractedFrameRefsResult> {
  const sampling = planLocalFrameSampling(
    options.durationSeconds,
    options.intervalSeconds,
    options.frameMode,
    options.maxFrames ?? MAX_SAMPLE_FRAMES
  );
  sampling.minGapSeconds = Math.max(sampling.minGapSeconds, options.minGapSeconds ?? 0);
  const effectiveInterval = sampling.effectiveIntervalSeconds;

  // For unlimited interval extractions with known long duration, extract in
  // bounded serial windows without `-copyts` and return lazy file paths so
  // large videos neither blow memory nor hit filename/index misalignment.
  if (
    options.frameMode === 'interval' &&
    sampling.budget === UNLIMITED_FRAMES &&
    options.durationSeconds !== null &&
    Number.isFinite(options.durationSeconds) &&
    options.durationSeconds > effectiveInterval * INTERVAL_BATCH_MAX_FRAMES
  ) {
    const duration = options.durationSeconds;
    const windowSpanBase = round3(effectiveInterval * INTERVAL_BATCH_MAX_FRAMES);
    const refs: ExtractedFrameRef[] = [];
    let windowStart = 0;
    let windowIndex = 0;
    let lastEmittedT: number | null = null;
    let lastError: string | null = null;
    const windowFilter = `select='${joinSelectTerms([
      'isnan(prev_selected_t)',
      `gte(t-prev_selected_t,${formatFilterNumber(effectiveInterval)})`
    ])}',showinfo,scale='min(${options.maxFrameWidth ?? MAX_FRAME_WIDTH},iw)':-2`;
    while (windowStart < duration - 0.05) {
      checkCancelled(options);
      const remaining = Math.max(0.1, round3(duration - windowStart));
      const windowSpan = Math.min(windowSpanBase, remaining);
      const windowDir = path.join(options.workDir, `interval-w${windowIndex}`);
      fs.mkdirSync(windowDir, { recursive: true });
      const outPattern = path.join(windowDir, 'frame-%04d.png');
      const args = [
        '-hide_banner',
        '-loglevel',
        'info',
        '-nostdin',
        '-y',
        ...(windowStart > 0 ? ['-ss', String(round3(windowStart))] : []),
        '-i',
        filePath,
        '-t',
        String(round3(windowSpan)),
        '-an',
        '-sn',
        '-fps_mode',
        'vfr',
        '-vf',
        windowFilter,
        '-start_number',
        '0',
        outPattern
      ];
      let batchError: string | null = null;
      let batchSucceeded = false;
      let windowEmittedCount = 0;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        checkCancelled(options);
        windowEmittedCount = 0;
        for (const existing of listFrameFiles(windowDir)) {
          fs.rmSync(path.join(windowDir, existing), { force: true });
        }
        try {
          const result = await runMediaCommand('ffmpeg', args, FFMPEG_TIMEOUT_MS, options);
          const files = listFrameFiles(windowDir);
          const ptsTimes = parsePtsTimes(result.stderr);
          const paired = pairIndexedFrameFilesWithPts(files, ptsTimes, {
            prefix: 'frame',
            durationSeconds: windowSpan,
            effectiveInterval,
            timeOffsetSeconds: windowStart
          });
          for (const entry of paired) {
            const clampedT = round3(clampFrameTime(entry.t, duration));
            if (lastEmittedT !== null && clampedT <= lastEmittedT + 0.05) continue;
            refs.push({
              filePath: path.join(windowDir, entry.file),
              t: clampedT,
              estimated: entry.estimated
            });
            lastEmittedT = clampedT;
            windowEmittedCount += 1;
          }
          batchError = null;
          batchSucceeded = true;
          break;
        } catch (error) {
          if (error instanceof SplitCancelledError) throw error;
          if (error instanceof CommandError && error.kind === 'not_found') throw ffmpegMissingError();
          batchError = commandFailureText('ffmpeg 抽帧失败', error);
        }
      }
      if (!batchSucceeded) {
        lastError = batchError;
        // P1-A: never silently swallow final-window failures (a final window can span up to 600 intervals).
        throw new Error(batchError ?? 'ffmpeg 分批抽帧失败（未完整覆盖视频时长）');
      }
      if (windowEmittedCount === 0) {
        const windowEnd = windowStart + windowSpan;
        const farFromEof = windowEnd < duration - Math.max(effectiveInterval, 1.0);
        const substantialTailWindow = windowSpan >= Math.max(effectiveInterval * 2, 2.0);
        if (farFromEof || substantialTailWindow) {
          throw new Error(
            `ffmpeg 分批抽帧出现意外空窗口（${round3(windowStart)}s–${round3(windowEnd)}s，未完整覆盖视频时长）`
          );
        }
      }
      lastError = null;
      windowStart = round3(windowStart + windowSpan);
      windowIndex += 1;
    }
    if (refs.length === 0) {
      throw new Error(lastError ?? 'ffmpeg 没有抽到任何画面帧（视频可能没有视频轨或时长为 0）');
    }
    return { frames: refs, actualMode: 'interval' };
  }

  const outPattern = path.join(options.workDir, 'frame-%04d.png');
  const attempts: Array<{ mode: FrameMode; filter: string }> = [];
  const sceneSampling: LocalFrameSampling = {
    ...sampling,
    minGapSeconds: Math.max(
      sampling.minGapSeconds,
      options.sceneMinGapSeconds ?? options.minGapSeconds ?? 0
    )
  };
  if (options.frameMode === 'scene') {
    attempts.push({
      mode: 'scene',
      filter: sceneFilter(sceneSampling, options.maxFrameWidth, options.sceneThreshold)
    });
    attempts.push({
      mode: 'interval',
      filter: intervalFilter(sampling, options.maxFrameWidth)
    });
  } else if (options.frameMode === 'interval') {
    attempts.push({
      mode: 'interval',
      filter: intervalFilter(sampling, options.maxFrameWidth)
    });
  } else {
    attempts.push({
      mode: 'hybrid',
      filter: hybridFilter(sceneSampling, options.maxFrameWidth, options.sceneThreshold)
    });
    attempts.push({
      mode: 'interval',
      filter: intervalFilter(sampling, options.maxFrameWidth)
    });
  }

  let files: string[] = [];
  let stderr = '';
  let lastError: string | null = null;
  let actualMode: FrameMode = options.frameMode;
  for (const attempt of attempts) {
    checkCancelled(options);
    for (const name of listFrameFiles(options.workDir)) {
      fs.rmSync(path.join(options.workDir, name), { force: true });
    }
    const args = [
      '-hide_banner',
      '-loglevel',
      'info',
      '-nostdin',
      '-y',
      '-i',
      filePath,
      '-an',
      '-sn',
      '-fps_mode',
      'vfr',
      '-vf',
      attempt.filter,
      ...(sampling.budget > 0 ? ['-frames:v', String(sampling.budget + 4)] : []),
      '-start_number',
      '0',
      outPattern
    ];
    try {
      const result = await runMediaCommand('ffmpeg', args, FFMPEG_TIMEOUT_MS, options);
      stderr = result.stderr;
      files = listFrameFiles(options.workDir);
      lastError = null;
      if (files.length > 0) {
        actualMode = attempt.mode;
        break;
      }
    } catch (error) {
      if (error instanceof SplitCancelledError) throw error;
      if (error instanceof CommandError && error.kind === 'not_found') throw ffmpegMissingError();
      lastError = commandFailureText('ffmpeg 抽帧失败', error);
      files = [];
      if (error instanceof CommandError && error.kind === 'timeout') break;
    }
  }
  if (files.length === 0) {
    throw new Error(lastError ?? 'ffmpeg 没有抽到任何画面帧（视频可能没有视频轨或时长为 0）');
  }
  const ptsTimes = parsePtsTimes(stderr);
  const paired = pairIndexedFrameFilesWithPts(files, ptsTimes, {
    prefix: 'frame',
    durationSeconds: options.durationSeconds,
    effectiveInterval
  });
  const selected =
    sampling.budget === UNLIMITED_FRAMES || paired.length <= sampling.budget
      ? paired
      : sampling.budget === 1
        ? [paired[0]!]
        : Array.from(
            { length: sampling.budget },
            (_, index) => paired[Math.round((index * (paired.length - 1)) / (sampling.budget - 1))]!
          );
  return {
    frames: selected.map((entry) => ({
      filePath: path.join(options.workDir, entry.file),
      t: round3(entry.t),
      estimated: entry.estimated
    })),
    actualMode
  };
}

export async function extractFramesWithMeta(
  filePath: string,
  options: ExtractFramesOptions
): Promise<ExtractedFramesResult> {
  const { frames, actualMode } = await extractFrameRefsWithMeta(filePath, options);
  return {
    frames: frames.map((entry) => ({
      png: fs.readFileSync(entry.filePath),
      t: entry.t,
      estimated: entry.estimated
    })),
    actualMode
  };
}

export async function extractFrames(
  filePath: string,
  options: ExtractFramesOptions
): Promise<ExtractedFrame[]> {
  const { frames } = await extractFramesWithMeta(filePath, options);
  return frames;
}

/** A real video cover when available; audio files get a quiet, deterministic paper cover. */
export async function extractAudioCover(
  filePath: string,
  probe: VideoProbeInfo,
  workDir: string,
  options?: MediaRunOptions
): Promise<ExtractedFrame[]> {
  checkCancelled(options);
  if (probe.width && probe.height) {
    const coverPath = path.join(workDir, 'audio-cover.png');
    try {
      await runMediaCommand(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-nostdin',
          '-y',
          '-i',
          filePath,
          '-map',
          '0:v:0',
          '-an',
          '-sn',
          '-frames:v',
          '1',
          '-vf',
          "scale='min(1280,iw)':-2",
          coverPath
        ],
        FFMPEG_TIMEOUT_MS,
        options
      );
      checkCancelled(options);
      const png = fs.existsSync(coverPath) ? fs.readFileSync(coverPath) : null;
      if (png && readPngSize(png)) return [{ png, t: 0 }];
    } catch (error) {
      if (error instanceof SplitCancelledError) throw error;
    }
  }
  checkCancelled(options);
  const image = new PNG({ width: 640, height: 360 });
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      const offset = (y * image.width + x) * 4;
      const line = x >= 200 && x < 440 && Math.abs(y - 180) < 2;
      image.data[offset] = line ? 89 : 250;
      image.data[offset + 1] = line ? 112 : 246;
      image.data[offset + 2] = line ? 96 : 239;
      image.data[offset + 3] = 255;
    }
  }
  return [{ png: PNG.sync.write(image), t: 0, syntheticAudioCover: true }];
}

export async function extractAudioWav(
  filePath: string,
  wavPath: string,
  options?: MediaRunOptions & { maxSeconds?: number }
): Promise<void> {
  const maxSeconds =
    typeof options?.maxSeconds === 'number' &&
    Number.isFinite(options.maxSeconds) &&
    options.maxSeconds > 0
      ? round3(options.maxSeconds)
      : null;
  try {
    await runMediaCommand(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        '-y',
        '-i',
        filePath,
        ...(maxSeconds !== null ? ['-t', String(maxSeconds)] : []),
        '-map',
        '0:a:0',
        '-vn',
        '-sn',
        '-dn',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'pcm_s16le',
        wavPath
      ],
      FFMPEG_TIMEOUT_MS,
      options
    );
  } catch (error) {
    if (error instanceof SplitCancelledError) throw error;
    throw new Error(commandFailureText('ffmpeg 抽取 16kHz 单声道音频失败', error));
  }
  if (!fs.existsSync(wavPath) || fs.statSync(wavPath).size <= 44) {
    throw new Error('ffmpeg 没有生成有效 WAV 音频（视频可能只有静音或音轨无法解码）');
  }
}

/** Parses the real PCM duration from a WAV buffer's fmt/data chunks (A17). */
export function wavDurationSeconds(wavBuffer: Buffer): number | null {
  const duration = exactWavDurationSeconds(wavBuffer);
  return duration === null ? null : round3(duration);
}

function exactWavDurationSeconds(wavBuffer: Buffer): number | null {
  if (!wavBuffer || wavBuffer.length <= 44) return null;
  const isRiff =
    wavBuffer.length >= 12 &&
    wavBuffer.toString('ascii', 0, 4) === 'RIFF' &&
    wavBuffer.toString('ascii', 8, 12) === 'WAVE';
  if (!isRiff) {
    const fallback = (wavBuffer.length - 44) / WAV_BYTES_PER_SECOND_16K_MONO;
    return fallback > 0 ? fallback : null;
  }
  let offset = 12;
  let byteRate = 0;
  let dataSize = 0;
  while (offset + 8 <= wavBuffer.length) {
    const id = wavBuffer.toString('ascii', offset, offset + 4);
    const size = wavBuffer.readUInt32LE(offset + 4);
    if (id === 'fmt ' && offset + 16 <= wavBuffer.length) {
      byteRate = wavBuffer.readUInt32LE(offset + 16);
    } else if (id === 'data') {
      dataSize = Math.min(size, wavBuffer.length - (offset + 8));
      break;
    }
    offset += 8 + size + (size % 2);
  }
  if (dataSize <= 0 || dataSize === 0xffffffff) dataSize = Math.max(0, wavBuffer.length - 44);
  if (byteRate <= 0) byteRate = WAV_BYTES_PER_SECOND_16K_MONO;
  return dataSize > 0 ? dataSize / byteRate : null;
}

export interface FrameModeLabelStrategy {
  contentProfile?: DistillContentPresetId;
  sensitivity?: SceneSensitivity;
  madThreshold?: number;
  blockThreshold?: number;
  dHashThreshold?: number;
  sceneThreshold?: number;
  frameCount?: number;
  pipelineKind?: FramePipelineKind;
  audioOnly?: boolean;
}

export function frameModeLabel(
  mode: FrameMode,
  intervalSeconds: number,
  strategy?: FrameModeLabelStrategy
): string {
  if (strategy?.audioOnly || strategy?.pipelineKind === 'audio_only') {
    return '纯音频任务封面';
  }
  const rounded = round3(intervalSeconds);
  const intervalLabel = Number.isInteger(rounded)
    ? `${rounded}s`
    : `${rounded.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')}s`;
  const countText =
    typeof strategy?.frameCount === 'number' && Number.isFinite(strategy.frameCount)
      ? `，共 ${strategy.frameCount} 帧`
      : '';
  if (strategy?.pipelineKind === 'timeout_seek') {
    return `超时降级采样（按关键时间点快速回抽${countText}）`;
  }
  if (strategy?.pipelineKind === 'legacy_fallback') {
    const modeTag =
      mode === 'hybrid'
        ? '场景+心跳'
        : mode === 'scene'
          ? '仅场景'
          : `固定间隔 ${intervalLabel}`;
    return `降级采样（回退旧 FFmpeg 抽帧 · ${modeTag}${countText}）`;
  }
  if (mode === 'interval' || strategy?.pipelineKind === 'interval') {
    return `每 ${intervalLabel} 采样`;
  }
  const defaults = SENSITIVITY_PRESETS[strategy?.sensitivity ?? 'medium'];
  const mad = strategy?.madThreshold ?? defaults.madThreshold;
  const blockPct = Math.round((strategy?.blockThreshold ?? defaults.blockThreshold) * 100);
  const dHash = strategy?.dHashThreshold ?? defaults.dHashThreshold;
  const modeTag = mode === 'hybrid' ? '场景+心跳' : '仅场景';
  const profilePrefix = strategy?.contentProfile
    ? `智能策略 · ${CONTENT_PROFILE_LABELS[strategy.contentProfile]}`
    : '智能策略';
  return `${profilePrefix}（视觉去重 · ${modeTag}，MAD≥${mad}/块≥${blockPct}%/dHash≥${dHash}${countText}）`;
}

export interface TranscriptChunkResult extends Omit<AsrFailure, 'ok' | 'error'> {
  index: number;
  startSec: number | null;
  endSec: number | null;
  /** Store-relative WAV kept for per-chunk retry (null when not persisted). */
  audioRelPath: string | null;
  status: 'ok' | 'failed';
  segments: TranscriptSegment[];
  error: string | null;
  /** Local zero-egress fallback engine used when remote ASR failed deterministically. */
  fallbackEngine?: 'local-whisper' | 'macos-speech';
}

export interface AsrPartCheckpoint {
  key: string;
  parentIndex: number;
  startSec: number;
  endSec: number;
  status: 'ok' | 'failed';
  segments: TranscriptSegment[];
  error: string | null;
  timedOut?: boolean;
  errorKind?: AsrErrorKind;
  attempts?: AsrAttemptDiagnostic[];
  chunkDurationSeconds?: number;
  fallbackEngine?: 'local-whisper' | 'macos-speech';
}

export interface TranscriptOutcome {
  segments: TranscriptSegment[];
  source: string | null;
  errors: string[];
  chunkCount: number;
  failedChunks: number;
  /** Structured per-chunk results (A05/A09) for task_audio_chunks persistence. */
  chunks: TranscriptChunkResult[];
  /** Leaf-level checkpoints (including bisected sub-chunks) for resumable retry. */
  partCheckpoints?: AsrPartCheckpoint[];
  /** Number of leaf/chunk segments rescued via local zero-egress fallback engine. */
  fallbackChunks?: number;
  /** Distinct local fallback engines actually used during this run. */
  fallbackEngines?: Array<'local-whisper' | 'macos-speech'>;
}

export type ChunkedAsrOutcome = TranscriptOutcome;

export interface TranscribeWavOptions extends MediaRunOptions {
  course: string;
  provider?: AsrProvider;
  workDir?: string;
  maxChunkSeconds?: number;
  maxChunkBytes?: number;
  /** Optional explicit chunk plan (e.g. frame-aligned plan from runLocalVideoSplit). */
  chunkPlan?: ReadonlyArray<AudioChunkPlan>;
  /** Prior leaf checkpoints from an earlier attempt so succeeded leaves are skipped. */
  resumePartCheckpoints?: ReadonlyArray<AsrPartCheckpoint>;
  /** Captured-window callers can defer upper-bound validation to playback-rate remapping. */
  enforcePhysicalBounds?: boolean;
  /** Store-relative audio path of the original WAV when it fits in a single chunk. */
  singleChunkAudioRelPath?: string;
  /** Persists a cut chunk WAV in the store and returns its store-relative path (A09). */
  persistChunkAudio?: (chunk: {
    index: number;
    startSeconds: number;
    endSeconds: number;
    wavPath: string;
  }) => string | null;
  /**
   * Optional one-way local fallback selector (Issue #34). Invoked ONLY when the
   * primary provider is `openai-api` and a chunk still fails with timeout/5xx
   * after bisection. Returning `openai-api` is always ignored.
   */
  resolveLocalFallbackProvider?: () => AsrProvider | null;
  /** Explicit ordered local fallback engines (strictly local-whisper / macos-speech). */
  localFallbackProviders?: ReadonlyArray<AsrProvider>;
  /**
   * Astra R3 B1: invoked after cutting each sub-chunk right BEFORE sending it
   * to `ctx.transcriber.transcribe`. Returning `{ ok: false }` aborts the
   * remaining chunks immediately with `SplitCancelledError`.
   */
  beforeChunkTranscribe?: (chunkIndex: number) => { ok: true } | { ok: false; reason?: string };
}

/**
 * Canonical transcriptSource label (A08 / Astra R1 P1-4):
 * Always prioritize the ACTUAL executed `result.engine` / `result.detail`
 * over the requested `provider`, so a fallback (e.g. macOS Speech unavailable
 * -> whisper.cpp, or explicit env override) is reported truthfully.
 */
export function transcriptSourceLabel(
  result: { ok: boolean; engine?: string; detail?: string },
  provider?: AsrProvider
): string | null {
  if (!result.ok) return null;
  const engine = (result.engine ?? '').trim();
  if (engine === 'unavailable') return null;
  const detail = (result.detail ?? '').trim();
  const lower = `${engine} ${detail}`.toLowerCase();
  if (lower.includes('openai')) {
    const modelMatch = /openai-api\s*[·:]\s*([^\s·]+)/i.exec(detail);
    const model = modelMatch?.[1]?.trim();
    return model ? `openai-api:${model}` : 'openai-api';
  }
  if (lower.includes('macos-speech') || lower.includes('speechanalyzer')) {
    return 'macos-speech';
  }
  if (lower.includes('whisper')) return 'local-whisper';
  if (detail || engine) return detail || engine;
  if (provider === 'openai-api') return 'openai-api';
  if (provider === 'macos-speech') return 'macos-speech';
  if (provider === 'local-whisper') return 'local-whisper';
  return 'local-asr';
}

function wavFileDurationSeconds(wavPath: string, exact = false): number | null {
  try {
    const buffer = fs.readFileSync(wavPath);
    return exact ? exactWavDurationSeconds(buffer) : wavDurationSeconds(buffer);
  } catch {
    return null;
  }
}

function wavFileMatchesSpan(wavPath: string, expectedDurationSec: number): boolean {
  if (!Number.isFinite(expectedDurationSec) || expectedDurationSec <= 0.01) return false;
  try {
    if (!fs.existsSync(wavPath) || fs.statSync(wavPath).size <= 44) return false;
    const header = Buffer.alloc(12);
    const fd = fs.openSync(wavPath, 'r');
    try {
      const read = fs.readSync(fd, header, 0, 12, 0);
      if (
        read < 12 ||
        header.toString('ascii', 0, 4) !== 'RIFF' ||
        header.toString('ascii', 8, 12) !== 'WAVE'
      ) {
        return false;
      }
    } finally {
      fs.closeSync(fd);
    }
    const actual = wavFileDurationSeconds(wavPath, true);
    const tolerance = expectedDurationSec < 5 ? 0.2 : 0.5;
    return actual !== null && actual > 0.01 && Math.abs(actual - expectedDurationSec) <= tolerance;
  } catch {
    return false;
  }
}

async function concatCardAudioChunks(input: {
  ctx: PluginKernelContext;
  ordered: ReadonlyArray<{
    index: number;
    startSec: number | null;
    endSec: number | null;
    audioRelPath: string | null;
  }>;
  windowStart: number;
  windowEnd: number;
  expectedDuration: number;
  destPath: string;
  listPath: string;
  mediaOptions?: MediaRunOptions;
}): Promise<boolean> {
  if (
    !Number.isFinite(input.expectedDuration) ||
    input.expectedDuration <= 0.01 ||
    input.ordered.length < 2
  ) {
    return false;
  }
  const fullSourcePattern = /(?:^|[-/])asr-full(?:\.[^./]+)?$/i;
  const spanTolerance = input.expectedDuration < 5 ? 0.2 : 0.5;
  const chunkPaths: string[] = [];
  let cursor = input.windowStart;
  for (const chunk of input.ordered) {
    if (
      !chunk.audioRelPath ||
      fullSourcePattern.test(chunk.audioRelPath.trim()) ||
      typeof chunk.startSec !== 'number' ||
      typeof chunk.endSec !== 'number' ||
      !Number.isFinite(chunk.startSec) ||
      !Number.isFinite(chunk.endSec) ||
      chunk.endSec <= chunk.startSec + 0.01
    ) {
      return false;
    }
    const chunkDuration = chunk.endSec - chunk.startSec;
    const chunkTolerance = chunkDuration < 5 ? 0.2 : 0.5;
    if (Math.abs(chunk.startSec - cursor) > Math.max(chunkTolerance, spanTolerance)) {
      return false;
    }
    const abs = input.ctx.store.resolveAsset(chunk.audioRelPath);
    if (!wavFileMatchesSpan(abs, chunkDuration)) {
      return false;
    }
    chunkPaths.push(abs);
    cursor = chunk.endSec;
  }
  if (Math.abs(cursor - input.windowEnd) > spanTolerance) return false;
  const escapeConcatPath = (filePath: string): string =>
    filePath.replace(/\\/g, '/').replace(/'/g, "'\\''");
  fs.writeFileSync(
    input.listPath,
    `${chunkPaths.map((p) => `file '${escapeConcatPath(p)}'`).join('\n')}\n`,
    'utf8'
  );
  await runMediaCommand(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-y',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      input.listPath,
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      'pcm_s16le',
      input.destPath
    ],
    FFMPEG_TIMEOUT_MS,
    input.mediaOptions
  );
  return wavFileMatchesSpan(input.destPath, input.expectedDuration);
}

/** Plans provider-sized ASR chunks for a WAV using its real PCM duration (A09/A17). */
export function planAsrWavChunks(
  wavPath: string,
  options: { provider?: AsrProvider; maxChunkSeconds?: number; maxChunkBytes?: number } = {}
): AudioChunkPlan[] {
  const limits = asrChunkLimitsFor(options.provider);
  const maxSeconds = effectiveAsrMaxChunkSeconds(options.provider, options.maxChunkSeconds);
  const maxBytes = options.maxChunkBytes ?? limits.maxBytes;
  const duration = wavFileDurationSeconds(wavPath);
  return duration !== null && duration > 0
    ? planAudioChunks(duration, {
        maxSeconds,
        maxBytes,
        bytesPerSecond: WAV_BYTES_PER_SECOND_16K_MONO
      })
    : [];
}

/**
 * Plans keyframe-aligned ASR chunks (default 20–60s) bounded strictly by the
 * active provider's maxSeconds/maxBytes (capped at 60s for `openai-api` across
 * all modes including `audio_only` and single-frame fallbacks).
 */
export function planFrameAlignedAsrWavChunks(
  wavPath: string,
  frameTimes: ReadonlyArray<number>,
  options: {
    provider?: AsrProvider;
    maxChunkSeconds?: number;
    maxChunkBytes?: number;
    targetMaxSeconds?: number;
    minSeconds?: number;
  } = {}
): FrameAlignedAudioChunkPlan[] {
  const limits = asrChunkLimitsFor(options.provider);
  const maxSeconds = effectiveAsrMaxChunkSeconds(options.provider, options.maxChunkSeconds);
  const maxBytes = options.maxChunkBytes ?? limits.maxBytes;
  const duration = wavFileDurationSeconds(wavPath);
  return duration !== null && duration > 0
    ? planFrameAlignedAudioChunks(duration, frameTimes, {
        maxSeconds,
        maxBytes,
        targetMaxSeconds: options.targetMaxSeconds,
        minSeconds: options.minSeconds,
        bytesPerSecond: WAV_BYTES_PER_SECOND_16K_MONO
      })
    : [];
}

/** Cuts `[startSeconds, endSeconds)` out of a WAV into `destPath` (16k mono PCM). */
export async function cutAudioWavChunk(
  wavPath: string,
  destPath: string,
  startSeconds: number,
  endSeconds: number,
  options?: MediaRunOptions
): Promise<void> {
  await runMediaCommand(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-y',
      '-ss',
      String(startSeconds),
      '-t',
      String(round3(endSeconds - startSeconds)),
      '-i',
      wavPath,
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      'pcm_s16le',
      destPath
    ],
    FFMPEG_TIMEOUT_MS,
    options
  );
}

function normalizeSegmentText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export interface ChunkTranscriptTiming {
  chunkStartSec: number;
  chunkEndSec: number | null;
}

/**
 * Converts local offsets to course time within the chunk's physical [start,end).
 * Estimated starts can be fitted within their own chunk as their timing is synthetic.
 */
export function normalizeChunkTranscriptSegments(
  rawSegments: ReadonlyArray<TranscriptSegment>,
  timing: ChunkTranscriptTiming
): TranscriptSegment[] {
  const { chunkStartSec: start, chunkEndSec: end } = timing;
  if (end !== null && end <= start) return [];
  const segments: TranscriptSegment[] = [];
  for (const segment of rawSegments) {
    const text = typeof segment.text === 'string' ? normalizeSegmentText(segment.text) : '';
    if (!text) continue;
    const estimated = segment.timeEstimated === true;
    const offset = segment.time;
    const absolute = start + offset;
    if (!Number.isFinite(offset) || offset < 0 || (!estimated && end !== null && absolute >= end)) {
      continue;
    }
    // Millisecond rounding must keep a valid line inside its physical window.
    const lastMillisecond = end === null ? Infinity : (Math.ceil(end * 1000) - 1) / 1000;
    const time = Math.max(start, Math.min(round3(absolute), lastMillisecond));
    segments.push({
      time,
      text,
      ...(estimated ? { timeEstimated: true } : {}),
      ...(segment.segmentId ? { segmentId: segment.segmentId } : {}),
      ...(typeof segment.to === 'number' && Number.isFinite(segment.to)
        ? { to: Math.max(time, Math.min(round3(start + segment.to), lastMillisecond)) }
        : {}),
      ...(segment.source ? { source: segment.source } : {}),
      ...(segment.precision ? { precision: segment.precision } : {}),
      ...(segment.fallback_engine === 'local-whisper' || segment.fallback_engine === 'macos-speech'
        ? { fallback_engine: segment.fallback_engine }
        : {})
    });
  }
  return segments.sort((a, b) => a.time - b.time);
}

export interface MergeableChunkTranscript {
  index: number;
  startSec?: number | null;
  endSec?: number | null;
  segments: ReadonlyArray<TranscriptSegment>;
}

/**
 * Keep each segment in its original chunk. A boundary repeat is eligible for
 * deduplication only when both offsets fall in a physical overlap.
 */
export function mergeChunkTranscripts(
  chunks: ReadonlyArray<MergeableChunkTranscript>
): TranscriptSegment[] {
  const ordered = [...chunks].sort((a, b) => a.index - b.index);
  const merged: TranscriptSegment[] = [];
  let previousChunk: MergeableChunkTranscript | undefined;
  for (const chunk of ordered) {
    const { startSec, endSec } = chunk;
    const segments = chunk.segments
      .flatMap((segment) => {
        const text = normalizeSegmentText(typeof segment.text === 'string' ? segment.text : '');
        const { time } = segment;
        if (
          !text ||
          !Number.isFinite(time) ||
          time < (startSec ?? 0) ||
          time >= (endSec ?? Infinity)
        ) {
          return [];
        }
        return [{ ...segment, text }];
      })
      .sort((a, b) => a.time - b.time);
    const first = segments[0];
    const previous = merged[merged.length - 1];
    if (
      first &&
      previous &&
      startSec != null &&
      endSec != null &&
      previousChunk?.startSec != null &&
      previousChunk.endSec != null
    ) {
      const overlapStart = Math.max(startSec, previousChunk.startSec);
      const overlapEnd = Math.min(endSec, previousChunk.endSec);
      if (
        Math.min(previous.time, first.time) >= overlapStart &&
        Math.max(previous.time, first.time) < overlapEnd &&
        Math.abs(first.time - previous.time) <= 2
      ) {
        if (previous.text.endsWith(first.text)) {
          segments.shift();
        } else if (first.text.endsWith(previous.text)) {
          merged.pop();
        }
      }
    }
    if (segments.length > 0) {
      merged.push(...segments);
      previousChunk = chunk;
    }
  }
  return merged;
}

function isHttp5xxFailure(res: {
  errorKind?: AsrErrorKind;
  error?: string | null;
  attempts?: AsrAttemptDiagnostic[];
}): boolean {
  if (res.errorKind === 'http-5xx') return true;
  if (Array.isArray(res.attempts)) {
    const lastHttp = [...res.attempts].reverse().find((a) => typeof a.status === 'number');
    if (lastHttp?.status && lastHttp.status >= 500 && lastHttp.status <= 599) return true;
  }
  if (typeof res.error === 'string' && /\bHTTP\s*5\d\d\b/i.test(res.error)) return true;
  return false;
}

function isBisectOrFallbackEligibleFailure(res: {
  timedOut?: boolean;
  errorKind?: AsrErrorKind;
  error?: string | null;
  attempts?: AsrAttemptDiagnostic[];
}): boolean {
  if (res.timedOut === true || res.errorKind === 'timeout') return true;
  return isHttp5xxFailure(res);
}

function resolveLocalFallbackCandidates(
  primaryProvider: AsrProvider,
  options: TranscribeWavOptions
): Array<'local-whisper' | 'macos-speech'> {
  // Issue #34 security invariant: NEVER fall back from local engines to remote openai-api!
  if (primaryProvider !== 'openai-api') return [];
  const raw: AsrProvider[] = [];
  if (Array.isArray(options.localFallbackProviders)) {
    raw.push(...options.localFallbackProviders);
  } else if (typeof options.resolveLocalFallbackProvider === 'function') {
    const chosen = options.resolveLocalFallbackProvider();
    if (chosen) raw.push(chosen);
  }
  const seen = new Set<'local-whisper' | 'macos-speech'>();
  const safe: Array<'local-whisper' | 'macos-speech'> = [];
  for (const candidate of raw) {
    if (candidate !== 'local-whisper' && candidate !== 'macos-speech') continue;
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    safe.push(candidate);
  }
  return safe;
}

/**
 * Transcribes a WAV in provider-sized chunks (A09). Each chunk is cut with
 * ffmpeg, transcribed sequentially, and its timestamps are offset back onto
 * the original WAV timeline. Per-chunk failures never abort the whole job:
 * they are reported in `errors`/`failedChunks` so frames can still be saved.
 */
export async function transcribeWavChunked(
  ctx: PluginKernelContext,
  wavPath: string,
  options: TranscribeWavOptions
): Promise<TranscriptOutcome> {
  const provider = options.provider ?? 'local-whisper';
  const clampedMaxChunkSeconds = effectiveAsrMaxChunkSeconds(provider, options.maxChunkSeconds);
  const plan = options.chunkPlan
    ? [...options.chunkPlan]
    : planAsrWavChunks(wavPath, { ...options, maxChunkSeconds: clampedMaxChunkSeconds });
  const duration = wavFileDurationSeconds(wavPath);
  const segments: TranscriptSegment[] = [];
  const errors: string[] = [];
  const chunks: TranscriptChunkResult[] = [];
  const partCheckpoints: AsrPartCheckpoint[] = [];
  let okSource: string | null = null;
  let fallbackOkSource: string | null = null;
  let failSource: string | null = null;
  let failedChunks = 0;
  let fallbackChunks = 0;
  const fallbackEnginesSet = new Set<'local-whisper' | 'macos-speech'>();

  // Issue #31: refuse malformed / unreadable-duration WAVs instead of sending an
  // unbounded whole file straight to an upstream endpoint.
  if (plan.length === 0) {
    const error = '无法读取音频时长或 WAV 文件已损坏，已拒绝整文件直发';
    return {
      segments: [],
      source: null,
      errors: [error],
      chunkCount: 0,
      failedChunks: 1,
      chunks: [
        {
          index: 0,
          startSec: 0,
          endSec: null,
          audioRelPath: options.singleChunkAudioRelPath ?? null,
          status: 'failed',
          segments: [],
          error,
          timedOut: false,
          errorKind: 'input-error'
        }
      ],
      partCheckpoints
    };
  }

  const priorCheckpoints = options.resumePartCheckpoints ?? [];
  const filterResumedLeafSegments = (
    rawSegments: ReadonlyArray<TranscriptSegment>,
    startSec: number,
    endSec: number,
    isSubChunk: boolean
  ): TranscriptSegment[] => {
    const enforceBounds = options.enforcePhysicalBounds !== false || isSubChunk;
    if (!enforceBounds) return [...rawSegments];
    const lastMillisecond = (Math.ceil(endSec * 1000) - 1) / 1000;
    return rawSegments.flatMap((seg) => {
      if (typeof seg.time !== 'number' || !Number.isFinite(seg.time)) return [];
      if (seg.time < startSec || seg.time >= endSec) return [];
      if (typeof seg.to === 'number' && Number.isFinite(seg.to)) {
        const clampedTo = Math.max(seg.time, Math.min(round3(seg.to), lastMillisecond));
        if (clampedTo !== seg.to) return [{ ...seg, to: clampedTo }];
      }
      return [seg];
    });
  };
  const findResumedLeaf = (
    startSec: number,
    endSec: number,
    isSubChunk: boolean
  ): AsrPartCheckpoint | undefined => {
    const match = priorCheckpoints.find(
      (cp) =>
        cp.status === 'ok' &&
        Math.abs(cp.startSec - startSec) <= 0.01 &&
        Math.abs(cp.endSec - endSec) <= 0.01
    );
    if (!match) return undefined;
    const filteredSegments = filterResumedLeafSegments(
      match.segments,
      startSec,
      endSec,
      isSubChunk
    );
    if (
      options.enforcePhysicalBounds !== false &&
      match.segments.length > 0 &&
      filteredSegments.length === 0
    ) {
      return undefined;
    }
    return { ...match, segments: filteredSegments };
  };
  const findPriorChildLeaves = (
    parentIndex: number,
    startSec: number,
    endSec: number
  ): AsrPartCheckpoint[] =>
    priorCheckpoints
      .filter(
        (cp) =>
          cp.parentIndex === parentIndex &&
          cp.startSec >= startSec - 0.01 &&
          cp.endSec <= endSec + 0.01 &&
          cp.endSec - cp.startSec < endSec - startSec - 0.05
      )
      .sort((a, b) => a.startSec - b.startSec);

  interface LeafOutcome {
    ok: boolean;
    segments: TranscriptSegment[];
    error: string | null;
    engine?: string;
    detail?: string;
    timedOut?: boolean;
    errorKind?: AsrErrorKind;
    attempts?: AsrAttemptDiagnostic[];
    chunkDurationSeconds?: number;
    exitCode?: number;
    signal?: NodeJS.Signals;
    stderr?: string;
    fallbackEngine?: 'local-whisper' | 'macos-speech';
  }

  const invokeTranscribeLeaf = async (
    audioPath: string,
    offsetSeconds: number,
    meta: { index: number; startSec: number; endSec: number | null; key: string; isSubChunk?: boolean },
    targetProvider: AsrProvider = provider
  ): Promise<LeafOutcome> => {
    checkCancelled(options);
    if (options.beforeChunkTranscribe) {
      const guard = options.beforeChunkTranscribe(meta.index);
      if (!guard.ok) {
        throw new SplitCancelledError(guard.reason || '转写前归属或版本校验已失效，已中止后续分段');
      }
    }
    try {
      const context: TranscribeContext = {
        course: options.course,
        provider: targetProvider,
        ...(options.signal ? { abortSignal: options.signal } : {})
      };
      const result: Awaited<ReturnType<TranscriberPluginService['transcribe']>> =
        await ctx.transcriber.transcribe(audioPath, context);
      checkCancelled(options);
      const executedLabel = transcriptSourceLabel(
        { ok: true, engine: result.engine, detail: result.detail },
        result.ok ? targetProvider : undefined
      );
      if (!result.ok) {
        if (targetProvider === provider && executedLabel && !failSource) {
          failSource = executedLabel;
        }
        const error = `${offsetSeconds.toFixed(1)}s 起：${result.error}`;
        const {
          engine,
          detail,
          timedOut,
          errorKind,
          attempts,
          chunkDurationSeconds,
          exitCode,
          signal,
          stderr
        } = result;
        return {
          ok: false,
          segments: [],
          error,
          engine,
          detail,
          timedOut,
          errorKind,
          attempts,
          chunkDurationSeconds,
          exitCode,
          signal,
          stderr
        };
      }
      if (executedLabel) {
        if (targetProvider === provider && !okSource) {
          okSource = executedLabel;
        } else if (targetProvider !== provider && !fallbackOkSource) {
          fallbackOkSource = executedLabel;
        }
      }
      const enforcePhysical = options.enforcePhysicalBounds !== false;
      const physicalDuration = enforcePhysical ? wavFileDurationSeconds(audioPath, true) : null;
      const enforceLogicalSubChunkEnd = enforcePhysical || meta.isSubChunk === true;
      const bounds: number[] = [];
      if (physicalDuration !== null) bounds.push(offsetSeconds + physicalDuration);
      // Astra Final P2-4: ALWAYS enforce each sub-chunk's logical half-open
      // [offsetSeconds, meta.endSec) interval on the audio-file timeline before
      // any playback-rate / course-timeline mapping (even when physical bounds
      // are disabled for web offline audio). Unsplit single-chunk web recordings
      // remain compatible with Item 310 fallback timestamps (e.g. 1s WAV / 1.25s cue).
      if (enforceLogicalSubChunkEnd && meta.endSec !== null && Number.isFinite(meta.endSec)) {
        bounds.push(meta.endSec);
      }
      const chunkSegments = normalizeChunkTranscriptSegments(result.segments, {
        chunkStartSec: offsetSeconds,
        chunkEndSec: bounds.length > 0 ? Math.min(...bounds) : null
      });
      if (enforcePhysical && result.segments.length > 0 && chunkSegments.length === 0) {
        throw new Error('识别结果的时间戳均超出音频分块或缺少有效文本');
      }
      return { ok: true, segments: chunkSegments, error: null };
    } catch (error) {
      if (error instanceof SplitCancelledError) throw error;
      checkCancelled(options);
      const message = `${offsetSeconds.toFixed(1)}s 起：${error instanceof Error ? error.message : String(error)}`;
      return { ok: false, segments: [], error: message };
    }
  };

  const tryLocalFallbackForLeaf = async (
    audioPath: string,
    offsetSeconds: number,
    meta: { index: number; startSec: number; endSec: number | null; key: string; isSubChunk?: boolean },
    remoteFailure: LeafOutcome
  ): Promise<LeafOutcome | null> => {
    if (!isBisectOrFallbackEligibleFailure(remoteFailure)) return null;
    const candidates = resolveLocalFallbackCandidates(provider, options);
    for (const fallbackProvider of candidates) {
      const fbRes = await invokeTranscribeLeaf(audioPath, offsetSeconds, meta, fallbackProvider);
      if (fbRes.ok) {
        const fbSegSource: TranscriptSegment['source'] =
          fallbackProvider === 'local-whisper' ? 'local-whisper' : 'auto-asr';
        const taggedSegments = fbRes.segments.map((seg) => ({
          ...seg,
          source: seg.source ?? fbSegSource,
          fallback_engine: fallbackProvider
        }));
        fallbackChunks += 1;
        fallbackEnginesSet.add(fallbackProvider);
        ctx.log?.('video-distill-asr-local-fallback-ok', {
          chunkIndex: meta.index,
          leafKey: meta.key,
          startSec: meta.startSec,
          endSec: meta.endSec,
          fallbackEngine: fallbackProvider
        });
        return {
          ok: true,
          segments: taggedSegments,
          error: null,
          fallbackEngine: fallbackProvider
        };
      }
      ctx.log?.('video-distill-asr-local-fallback-failed', {
        chunkIndex: meta.index,
        leafKey: meta.key,
        fallbackEngine: fallbackProvider,
        errorKind: fbRes.errorKind ?? 'error'
      });
    }
    return null;
  };

  let ownedWorkDir: string | null = null;
  const ensureWorkDir = (): string => {
    if (options.workDir) {
      fs.mkdirSync(options.workDir, { recursive: true });
      return options.workDir;
    }
    if (ownedWorkDir) return ownedWorkDir;
    const baseDir = path.dirname(wavPath);
    fs.mkdirSync(baseDir, { recursive: true });
    ownedWorkDir = fs.mkdtempSync(path.join(baseDir, '.asr-chunks-'));
    return ownedWorkDir;
  };

  const runChunkWithBisection = async (
    audioPath: string,
    meta: {
      index: number;
      startSec: number;
      endSec: number | null;
      audioRelPath: string | null;
    }
  ): Promise<boolean> => {
    const startSec = round3(meta.startSec);
    const physicalDur = wavFileDurationSeconds(audioPath, true);
    const endSec =
      meta.endSec !== null
        ? round3(meta.endSec)
        : physicalDur !== null
          ? round3(startSec + physicalDur)
          : null;
    const effectiveDur =
      physicalDur !== null ? physicalDur : endSec !== null ? endSec - startSec : 0;

    interface SubNodeResult {
      ok: boolean;
      segments: TranscriptSegment[];
      errors: string[];
      lastFail: LeafOutcome | null;
      fallbackEngine?: 'local-whisper' | 'macos-speech';
    }

    const executeNode = async (
      nodePath: string,
      nodeStart: number,
      nodeEnd: number | null,
      nodeKey: string,
      depth: number
    ): Promise<SubNodeResult> => {
      checkCancelled(options);
      const nodePhysicalDur = wavFileDurationSeconds(nodePath, true);
      const nodeDur =
        nodePhysicalDur !== null
          ? nodePhysicalDur
          : nodeEnd !== null
            ? nodeEnd - nodeStart
            : 0;

      const bisectNode = async (midSec: number): Promise<SubNodeResult> => {
        const targetEnd = nodeEnd ?? round3(nodeStart + nodeDur);
        const leafSpecs: Array<{ key: string; s: number; e: number }> = [
          { key: `${nodeKey}.0`, s: nodeStart, e: midSec },
          { key: `${nodeKey}.1`, s: midSec, e: targetEnd }
        ];
        const combinedSegments: TranscriptSegment[] = [];
        const combinedErrors: string[] = [];
        let lastFail: LeafOutcome | null = null;
        let usedFallback: 'local-whisper' | 'macos-speech' | undefined;
        const dir = ensureWorkDir();
        for (const spec of leafSpecs) {
          checkCancelled(options);
          const resumed = findResumedLeaf(spec.s, spec.e, true);
          if (resumed) {
            combinedSegments.push(...resumed.segments);
            if (resumed.fallbackEngine) usedFallback = resumed.fallbackEngine;
            partCheckpoints.push({ ...resumed, key: spec.key, parentIndex: meta.index });
            continue;
          }
          const safeKey = spec.key.replace(/[^A-Za-z0-9._-]/g, '-');
          const leafPath = path.join(dir, `asr-leaf-${safeKey}.wav`);
          try {
            await cutAudioWavChunk(wavPath, leafPath, spec.s, spec.e, options);
          } catch (error) {
            if (error instanceof SplitCancelledError) throw error;
            const cutMsg = `${spec.s.toFixed(1)}s 起：二分切块失败`;
            combinedErrors.push(cutMsg);
            lastFail = { ok: false, segments: [], error: cutMsg, errorKind: 'input-error' };
            partCheckpoints.push({
              key: spec.key,
              parentIndex: meta.index,
              startSec: spec.s,
              endSec: spec.e,
              status: 'failed',
              segments: [],
              error: cutMsg,
              timedOut: false,
              errorKind: 'input-error'
            });
            continue;
          }
          try {
            const subRes = await executeNode(leafPath, spec.s, spec.e, spec.key, depth + 1);
            if (subRes.fallbackEngine) usedFallback = subRes.fallbackEngine;
            if (subRes.ok) {
              combinedSegments.push(...subRes.segments);
            } else {
              lastFail = subRes.lastFail;
              combinedErrors.push(...subRes.errors);
            }
          } finally {
            try {
              fs.rmSync(leafPath, { force: true });
            } catch {
              // best effort
            }
          }
        }
        return {
          ok: combinedErrors.length === 0,
          segments: combinedSegments,
          errors: combinedErrors,
          lastFail,
          ...(usedFallback ? { fallbackEngine: usedFallback } : {})
        };
      };

      // Resume directly into bisected leaves when a previous attempt already split this node.
      if (nodeEnd !== null && priorCheckpoints.length > 0) {
        const wholeResumed = findResumedLeaf(nodeStart, nodeEnd, plan.length > 1 || depth > 0);
        if (wholeResumed) {
          partCheckpoints.push({ ...wholeResumed, key: nodeKey, parentIndex: meta.index });
          return {
            ok: true,
            segments: wholeResumed.segments,
            errors: [],
            lastFail: null,
            ...(wholeResumed.fallbackEngine ? { fallbackEngine: wholeResumed.fallbackEngine } : {})
          };
        }
        const childLeaves = findPriorChildLeaves(meta.index, nodeStart, nodeEnd);
        if (childLeaves.length >= 2) {
          const directPrefix = `${nodeKey}.0`;
          const directFirst = childLeaves.find((cp) => cp.key === directPrefix);
          const midSec = round3(
            directFirst ? directFirst.endSec : nodeStart + (nodeEnd - nodeStart) / 2
          );
          if (canBisectRange(nodeStart, nodeEnd, midSec, depth)) {
            return bisectNode(midSec);
          }
        }
      }

      const res = await invokeTranscribeLeaf(nodePath, nodeStart, {
        index: meta.index,
        startSec: nodeStart,
        endSec: nodeEnd,
        key: nodeKey,
        isSubChunk: plan.length > 1 || depth > 0
      });

      if (res.ok) {
        if (nodeEnd !== null) {
          partCheckpoints.push({
            key: nodeKey,
            parentIndex: meta.index,
            startSec: nodeStart,
            endSec: nodeEnd,
            status: 'ok',
            segments: res.segments,
            error: null,
            chunkDurationSeconds: round3(nodeEnd - nodeStart)
          });
        }
        return { ok: true, segments: res.segments, errors: [], lastFail: null };
      }

      // Issue #34 / Astra Final P2-3: auto-bisect recursively up to depth 2 on
      // BOTH timeout AND HTTP 5xx ONLY when both child halves stay >= 15s
      // (i.e. parent >= 30s, so 60 -> 30 -> 15; 57 -> 28.5 stops; 21 never splits).
      const normalizedErrorKind: AsrErrorKind | undefined =
        res.errorKind ?? (isHttp5xxFailure(res) ? 'http-5xx' : undefined);
      const canBisect =
        isBisectOrFallbackEligibleFailure({ ...res, errorKind: normalizedErrorKind }) &&
        depth < ASR_BISECTION_MAX_DEPTH &&
        nodeEnd !== null &&
        nodeDur >= ASR_BISECTION_MIN_SECONDS * 2 - 1e-6;
      if (canBisect) {
        const midSec = round3(nodeStart + (nodeEnd! - nodeStart) / 2);
        if (canBisectRange(nodeStart, nodeEnd!, midSec, depth)) {
          return bisectNode(midSec);
        }
      }

      // Issue #34: after exhausting bisection, attempt one-way local fallback for
      // deterministic remote timeout / 5xx failures (never 4xx, never local -> remote).
      const fallbackRes = await tryLocalFallbackForLeaf(
        nodePath,
        nodeStart,
        {
          index: meta.index,
          startSec: nodeStart,
          endSec: nodeEnd,
          key: nodeKey,
          isSubChunk: plan.length > 1 || depth > 0
        },
        { ...res, errorKind: normalizedErrorKind }
      );
      if (fallbackRes?.ok) {
        if (nodeEnd !== null) {
          partCheckpoints.push({
            key: nodeKey,
            parentIndex: meta.index,
            startSec: nodeStart,
            endSec: nodeEnd,
            status: 'ok',
            segments: fallbackRes.segments,
            error: null,
            ...(normalizedErrorKind ? { errorKind: normalizedErrorKind } : {}),
            ...(fallbackRes.fallbackEngine ? { fallbackEngine: fallbackRes.fallbackEngine } : {}),
            chunkDurationSeconds: round3(nodeEnd - nodeStart)
          });
        }
        return {
          ok: true,
          segments: fallbackRes.segments,
          errors: [],
          lastFail: null,
          ...(fallbackRes.fallbackEngine ? { fallbackEngine: fallbackRes.fallbackEngine } : {})
        };
      }

      const errorMsg = res.error ?? `${nodeStart.toFixed(1)}s 起：转写失败`;
      const finalFail: LeafOutcome = { ...res, error: errorMsg, errorKind: normalizedErrorKind };
      if (nodeEnd !== null) {
        partCheckpoints.push({
          key: nodeKey,
          parentIndex: meta.index,
          startSec: nodeStart,
          endSec: nodeEnd,
          status: 'failed',
          segments: [],
          error: errorMsg,
          ...(res.timedOut !== undefined ? { timedOut: res.timedOut } : {}),
          ...(normalizedErrorKind ? { errorKind: normalizedErrorKind } : {}),
          ...(res.attempts ? { attempts: res.attempts } : {}),
          chunkDurationSeconds: res.chunkDurationSeconds ?? round3(nodeEnd - nodeStart)
        });
      }
      return { ok: false, segments: [], errors: [errorMsg], lastFail: finalFail };
    };

    const nodeResult = await executeNode(
      audioPath,
      startSec,
      endSec,
      String(meta.index),
      0
    );
    nodeResult.segments.sort((a, b) => a.time - b.time);
    segments.push(...nodeResult.segments);
    if (nodeResult.ok) {
      chunks.push({
        ...meta,
        status: 'ok',
        segments: nodeResult.segments,
        error: null,
        ...(nodeResult.fallbackEngine ? { fallbackEngine: nodeResult.fallbackEngine } : {})
      });
      return true;
    }
    const joinedError = nodeResult.errors.join('；') || `${startSec.toFixed(1)}s 起：转写失败`;
    errors.push(joinedError);
    const lastFail = nodeResult.lastFail;
    chunks.push({
      ...meta,
      status: 'failed',
      segments: [],
      error: joinedError,
      engine: lastFail?.engine,
      detail: lastFail?.detail,
      timedOut: lastFail?.timedOut,
      errorKind: lastFail?.errorKind,
      attempts: lastFail?.attempts,
      chunkDurationSeconds: lastFail?.chunkDurationSeconds ?? (effectiveDur > 0 ? round3(effectiveDur) : undefined),
      exitCode: lastFail?.exitCode,
      signal: lastFail?.signal,
      stderr: lastFail?.stderr
    });
    return false;
  };

  const fallbackSummaryFields = () => ({
    ...(fallbackChunks > 0 ? { fallbackChunks } : {}),
    ...(fallbackEnginesSet.size > 0 ? { fallbackEngines: [...fallbackEnginesSet] } : {})
  });

  try {
    if (plan.length === 1) {
      const ok = await runChunkWithBisection(wavPath, {
        index: plan[0]!.index,
        startSec: plan[0]!.startSeconds,
        endSec: duration ?? plan[0]!.endSeconds,
        audioRelPath: options.singleChunkAudioRelPath ?? null
      });
      return {
        segments,
        source: okSource ?? fallbackOkSource ?? failSource,
        errors,
        chunkCount: 1,
        failedChunks: ok ? 0 : 1,
        chunks,
        partCheckpoints,
        ...fallbackSummaryFields()
      };
    }

    // Astra R1 P0-2: never share a fixed filename in the parent audio directory
    // across concurrent tasks; allocate an exclusive temp directory when the
    // caller did not provide one and always clean it up in finally.
    const workDir = ensureWorkDir();
    for (const chunk of plan) {
      checkCancelled(options);
      const chunkPath = path.join(workDir, `asr-chunk-${String(chunk.index).padStart(3, '0')}.wav`);
      try {
        await cutAudioWavChunk(wavPath, chunkPath, chunk.startSeconds, chunk.endSeconds, options);
      } catch (error) {
        if (error instanceof SplitCancelledError) throw error;
        failedChunks += 1;
        const message = `${chunk.startSeconds.toFixed(1)}s 起：切块失败`;
        errors.push(message);
        chunks.push({
          index: chunk.index,
          startSec: chunk.startSeconds,
          endSec: chunk.endSeconds,
          audioRelPath: null,
          status: 'failed',
          segments: [],
          error: message
        });
        partCheckpoints.push({
          key: String(chunk.index),
          parentIndex: chunk.index,
          startSec: chunk.startSeconds,
          endSec: chunk.endSeconds,
          status: 'failed',
          segments: [],
          error: message
        });
        continue;
      }
      let audioRelPath: string | null = null;
      if (options.persistChunkAudio) {
        try {
          audioRelPath =
            options.persistChunkAudio({
              index: chunk.index,
              startSeconds: chunk.startSeconds,
              endSeconds: chunk.endSeconds,
              wavPath: chunkPath
            }) ?? null;
        } catch {
          audioRelPath = null;
        }
      }
      try {
        const ok = await runChunkWithBisection(chunkPath, {
          index: chunk.index,
          startSec: chunk.startSeconds,
          endSec: chunk.endSeconds,
          audioRelPath
        });
        if (!ok) failedChunks += 1;
      } finally {
        try {
          fs.rmSync(chunkPath, { force: true });
        } catch {
          // best effort
        }
      }
    }
  } finally {
    if (ownedWorkDir) {
      try {
        fs.rmSync(ownedWorkDir, { recursive: true, force: true });
      } catch {
        // best effort temp cleanup
      }
    }
  }
  segments.sort((a, b) => a.time - b.time);
  return {
    segments,
    source: okSource ?? fallbackOkSource ?? failSource,
    errors,
    chunkCount: plan.length,
    failedChunks,
    chunks,
    partCheckpoints,
    ...fallbackSummaryFields()
  };
}

export interface AsrChunkWavMetaInput {
  taskId: string;
  cardId: string;
  playbackRate?: number;
  rawDurationSeconds: number;
  videoStartSeconds: number;
  videoEndSeconds: number;
  normalized?: boolean;
  fullSource?: boolean;
  asrProvider?: AsrProvider;
}

/**
 * Issue #34: atomically writes `<wav>.meta.json` (temp file -> fsync -> rename)
 * alongside every generated `*-asr-NNN.wav` and `*-asr-full.wav` so retries
 * never encounter missing timeline metadata sidecars.
 */
export function writeAsrChunkWavMetaAtomic(
  wavAbsPath: string,
  meta: AsrChunkWavMetaInput
): boolean {
  if (!wavAbsPath) return false;
  const metaAbs = `${wavAbsPath}.meta.json`;
  const dir = path.dirname(metaAbs);
  const startSec = Number.isFinite(meta.videoStartSeconds)
    ? round3(Math.max(0, meta.videoStartSeconds))
    : 0;
  const rawDur = Number.isFinite(meta.rawDurationSeconds)
    ? round3(Math.max(0, meta.rawDurationSeconds))
    : 0;
  const endSec =
    Number.isFinite(meta.videoEndSeconds) && meta.videoEndSeconds >= startSec
      ? round3(meta.videoEndSeconds)
      : round3(startSec + rawDur);
  const payload = {
    version: 1,
    taskId: meta.taskId,
    cardId: meta.cardId,
    playbackRate:
      typeof meta.playbackRate === 'number' && Number.isFinite(meta.playbackRate) && meta.playbackRate > 0
        ? meta.playbackRate
        : 1,
    rawDurationSeconds: rawDur,
    videoStartSeconds: startSec,
    videoEndSeconds: endSec,
    normalized: meta.normalized !== false,
    ...(meta.fullSource === true ? { fullSource: true } : {}),
    ...(meta.asrProvider ? { asrProvider: meta.asrProvider } : {})
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const tmpPath = path.join(
      dir,
      `.tmp-meta-${process.pid}-${attempt}-${crypto.randomBytes(4).toString('hex')}.json`
    );
    try {
      fs.mkdirSync(dir, { recursive: true });
      const fd = fs.openSync(tmpPath, 'w', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(payload), 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmpPath, metaAbs);
      if (fs.existsSync(metaAbs)) return true;
    } catch {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore
      }
    }
  }
  return false;
}

export interface LocalVideoCoverageSidecarInput {
  taskId: string;
  cardId: string;
  durationSeconds: number;
  /** Course-timeline start second for this card's audio window (default 0). */
  videoStartSeconds?: number;
  /** Course-timeline end second for this card's audio window (default videoStart + duration). */
  videoEndSeconds?: number;
  coverageRanges: ReadonlyArray<[number, number]>;
  chunkCount: number;
  failedChunks: number;
  pendingChunks: number;
}

/**
 * Persists the exact transcript-success ranges next to the local-video WAV.
 * VPM packs use this sidecar so a failed/pending chunk is reported as a real
 * transcript gap instead of inheriting the full audio window.
 */
export function writeLocalVideoCoverageSidecar(
  audioAbsPath: string,
  input: LocalVideoCoverageSidecarInput
): boolean {
  if (!audioAbsPath) return false;
  const duration =
    Number.isFinite(input.durationSeconds) && input.durationSeconds > 0
      ? round3(input.durationSeconds)
      : 0;
  const videoStart =
    typeof input.videoStartSeconds === 'number' &&
    Number.isFinite(input.videoStartSeconds) &&
    input.videoStartSeconds >= 0
      ? round3(input.videoStartSeconds)
      : 0;
  const videoEnd =
    typeof input.videoEndSeconds === 'number' &&
    Number.isFinite(input.videoEndSeconds) &&
    input.videoEndSeconds >= videoStart
      ? round3(input.videoEndSeconds)
      : round3(videoStart + duration);
  const rangeCap =
    typeof input.videoEndSeconds === 'number' &&
    Number.isFinite(input.videoEndSeconds) &&
    input.videoEndSeconds > 0
      ? round3(input.videoEndSeconds)
      : duration > 0
        ? duration
        : Infinity;
  const ranges = mergeTimeRanges(
    input.coverageRanges
      .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end))
      .map(([start, end]): [number, number] => [
        round3(Math.max(0, start)),
        round3(Math.min(rangeCap, end))
      ]),
    0
  );
  const payload = {
    version: 1,
    taskId: input.taskId,
    cardId: input.cardId,
    rawDurationSeconds: duration,
    videoStartSeconds: videoStart,
    videoEndSeconds: videoEnd,
    playbackRate: 1,
    normalized: true,
    transcriptCoverageRanges: ranges,
    transcriptChunkCount: Math.max(0, Math.floor(input.chunkCount)),
    failedTranscriptChunks: Math.max(0, Math.floor(input.failedChunks)),
    pendingTranscriptChunks: Math.max(0, Math.floor(input.pendingChunks))
  };
  try {
    fs.writeFileSync(`${audioAbsPath}.meta.json`, JSON.stringify(payload), 'utf8');
    return true;
  } catch {
    return false;
  }
}

export interface SplitInput extends MediaRunOptions {
  ctx: PluginKernelContext;
  task: DistillTask;
  filePath: string;
  sourceUrl: string;
  day: string;
  title: string;
  subject: string;
  course: string;
  lesson: string;
  contentProfile?: DistillContentPresetId;
  contentUseAdvanced?: boolean;
  frameMode: FrameMode;
  detectionMode?: WebDistillDetectionMode;
  sensitivity?: SceneSensitivity;
  intervalSeconds: number;
  runAsr: boolean;
  asrMode?: AsrMode;
  asrProvider?: AsrProvider;
  captureAudio?: boolean;
  /** Optional explicit frame cap (`0` = unlimited, relying on visual dedup). */
  maxFrames?: number;
  /** Optional one-way local fallback selector for remote `openai-api` timeout/5xx failures. */
  resolveLocalFallbackProvider?: () => AsrProvider | null;
  /** Distinguishes URL-downloaded distill jobs from local video files in coverage notes. */
  origin?: 'local_video' | 'download_url';
}

export type LocalVideoSplitInput = SplitInput;

export function formatFrameNote(input: {
  index: number;
  total: number;
  t: number;
  estimated?: boolean;
  frameMode: FrameMode;
  intervalSeconds: number;
  strategy?: FrameModeLabelStrategy;
}): string {
  if (input.strategy?.audioOnly || input.strategy?.pipelineKind === 'audio_only') {
    return `纯音频任务封面 ${input.index + 1}/${input.total} · t=${formatAnchor(input.t)}`;
  }
  const estimateNote = input.estimated ? `（${ESTIMATED_TIMESTAMP_NOTE}）` : '';
  const strategy = input.strategy
    ? { ...input.strategy, frameCount: input.strategy.frameCount ?? input.total }
    : undefined;
  return `本地视频采样帧 ${input.index + 1}/${input.total} · t=${formatAnchor(input.t)}${estimateNote}（${frameModeLabel(input.frameMode, input.intervalSeconds, strategy)}）`;
}

interface FrameSaveSource {
  png?: Buffer;
  filePath?: string;
  t: number;
  estimated?: boolean;
  syntheticAudioCover?: boolean;
}

interface FrameAudioBinding {
  primaryAudioRel: string | null;
  /** True when multi-chunk card-level WAV synthesis and concat fallback both failed. */
  audioUnavailable?: boolean;
  windowStart: number;
  windowEnd: number;
  durationSeconds: number;
  segments: TranscriptSegment[];
  transcriptSource: string | null;
  transcriptStatus: 'ok' | 'pending' | 'failed';
}

function saveCards(input: {
  ctx: PluginKernelContext;
  taskId: string;
  day: string;
  course: string;
  sourceUrl: string;
  filePath: string;
  probes: VideoProbeInfo;
  frames: FrameSaveSource[];
  frameMode: FrameMode;
  intervalSeconds: number;
  effectiveIntervalSeconds: number;
  strategy?: FrameModeLabelStrategy;
  audioOnly?: boolean;
  wavBuffer: Buffer | null;
  audioSeconds: number | null;
  segments: TranscriptSegment[];
  transcriptSource: string | null;
  audioTranscriptStatus?: 'ok' | 'pending' | 'failed';
  frameBindings?: Map<number, FrameAudioBinding>;
}): { ids: string[]; audioRelative: string | null; audioRelativeByFrame: Map<number, string> } {
  const createdAtMs = Date.now();
  const hash = crypto.createHash('sha256').update(input.taskId).digest('hex').slice(0, 6);
  const ids: string[] = [];
  let audioRelative: string | null = null;
  const audioRelativeByFrame = new Map<number, string>();
  const imageRelBySha = new Map<string, string>();
  const total = input.frames.length;
  const hasBindings = input.frameBindings !== undefined && input.frameBindings.size > 0;
  input.frames.forEach((frame, index) => {
    const png = frame.png ?? (frame.filePath ? fs.readFileSync(frame.filePath) : Buffer.alloc(0));
    const now = new Date(createdAtMs + index);
    const id = cardIdFor(now, `lv-${hash}-${String(index + 1).padStart(2, '0')}`);
    ids.push(id);
    const binding = hasBindings ? input.frameBindings!.get(index) : undefined;
    const isLegacyFirst = !hasBindings && index === 0;
    let cardAudioRel: string | null = null;
    let cardSegments: TranscriptSegment[] = [];
    let cardWindowStart: number | null = null;
    let cardAudioDuration: number | null = null;
    let cardTranscriptSource: string | null = null;
    let cardTimeBase: 'course_absolute' | undefined;
    let cardTranscriptStatus: 'ok' | 'pending' | 'failed' | undefined;
    if (binding) {
      if (binding.primaryAudioRel) {
        cardAudioRel = binding.primaryAudioRel;
      } else if (!binding.audioUnavailable && input.wavBuffer) {
        cardAudioRel = input.ctx.store.writeAudio(input.day, id, input.wavBuffer, 'wav');
      }
      if (cardAudioRel) {
        audioRelativeByFrame.set(index, cardAudioRel);
        if (!audioRelative) audioRelative = cardAudioRel;
      }
      cardSegments = binding.segments;
      cardWindowStart = cardAudioRel ? binding.windowStart : null;
      cardAudioDuration = cardAudioRel ? binding.durationSeconds : null;
      cardTranscriptSource = binding.transcriptSource;
      if (cardAudioRel || binding.audioUnavailable) {
        cardTimeBase = 'course_absolute';
        cardTranscriptStatus = binding.transcriptStatus;
      }
    } else if (isLegacyFirst) {
      if (input.wavBuffer) {
        audioRelative = input.ctx.store.writeAudio(input.day, id, input.wavBuffer, 'wav');
        cardAudioRel = audioRelative;
        audioRelativeByFrame.set(index, audioRelative);
      }
      cardSegments = input.segments;
      cardWindowStart = input.wavBuffer ? 0 : null;
      cardAudioDuration = input.wavBuffer ? input.audioSeconds : null;
      cardTranscriptSource = input.transcriptSource;
      if (cardSegments.length > 0) cardTimeBase = 'course_absolute';
      if (input.wavBuffer && input.audioTranscriptStatus) {
        cardTranscriptStatus = input.audioTranscriptStatus;
      }
    }
    const size = readPngSize(png) ?? {
      width: input.probes.width ?? 0,
      height: input.probes.height ?? 0
    };
    const pngSha = crypto.createHash('sha256').update(png).digest('hex');
    const existingImageRel = imageRelBySha.get(pngSha);
    const savedCard = input.ctx.store.saveCard({
      id,
      day: input.day,
      created: formatLocalIso(now),
      source: 'webview',
      track: 'distill',
      course: input.course,
      courseUrl: input.sourceUrl,
      anchorSeconds: frame.t,
      audio: cardAudioRel,
      captions: [],
      transcript: cardSegments,
      note: formatFrameNote({
        index,
        total,
        t: frame.t,
        estimated: frame.estimated,
        frameMode: input.frameMode,
        intervalSeconds: input.effectiveIntervalSeconds,
        strategy: input.audioOnly
          ? { ...input.strategy, audioOnly: true, pipelineKind: 'audio_only' }
          : input.strategy
      }),
      width: size.width,
      height: size.height,
      png,
      ...(frame.syntheticAudioCover ? { audioOnly: true } : {}),
      ...(existingImageRel ? { sharedImageRel: existingImageRel } : {}),
      durationSeconds: input.probes.durationSeconds,
      audioWindowStart: cardWindowStart,
      audioDurationSeconds: cardAudioDuration,
      transcriptSource: cardTranscriptSource,
      taskId: input.taskId,
      ...(cardTimeBase ? { transcriptTimeBase: cardTimeBase } : {}),
      ...(cardTranscriptStatus ? { transcriptStatus: cardTranscriptStatus } : {})
    });
    if (savedCard?.card?.image) imageRelBySha.set(pngSha, savedCard.card.image);
    // Release inline PNG buffer immediately after persisting this card.
    frame.png = undefined;
  });
  return { ids, audioRelative, audioRelativeByFrame };
}

export function buildCoverageNote(input: {
  filePath: string;
  frameMode: FrameMode;
  intervalSeconds: number;
  effectiveInterval: number;
  frameCount: number;
  probe: VideoProbeInfo;
  wavBuffer: Buffer | null;
  audioSeconds: number | null;
  captureAudio: boolean;
  asrMode: AsrMode;
  runAsr: boolean;
  segmentCount: number;
  transcriptSource: string | null;
  chunkCount: number;
  failedChunks: number;
  transcriptErrors: string[];
  estimatedTimestamps: boolean;
  asrProvider?: AsrProvider;
  frameBudget?: number;
  frameLimitReached?: boolean;
  audioOnly?: boolean;
  strategy?: FrameModeLabelStrategy;
  pipelineKind?: FramePipelineKind;
  unknownDurationCapReached?: boolean;
  /** Distinguishes `download_url` tasks from local file splits in the prefix. */
  sourceKind?: 'local_video' | 'download_url';
  /** Number of leaf/chunk segments rescued via local zero-egress fallback engine. */
  fallbackChunks?: number;
  /** Distinct local fallback engines actually used during this run. */
  fallbackEngines?: ReadonlyArray<'local-whisper' | 'macos-speech'>;
  /** Smart 284 visual gating counters (never reported on fallback branches). */
  sceneJumpCount?: number;
  dedupSkipCount?: number;
  replacedCount?: number;
  candidatesEvaluated?: number;
  coarseCount?: number;
}): string {
  const pipelineKind = input.pipelineKind ?? input.strategy?.pipelineKind;
  const strategy: FrameModeLabelStrategy | undefined = input.audioOnly
    ? { ...input.strategy, audioOnly: true, pipelineKind: 'audio_only' }
    : input.strategy
      ? { ...input.strategy, ...(pipelineKind ? { pipelineKind } : {}) }
      : pipelineKind
        ? { pipelineKind }
        : undefined;
  const modeText = frameModeLabel(input.frameMode, input.effectiveInterval, strategy);
  const estimateText = input.estimatedTimestamps
    ? `（部分帧${ESTIMATED_TIMESTAMP_NOTE}，非精确时间戳）`
    : '（真实时间戳，非连续帧）';
  const isUnlimitedBudget = input.frameBudget === UNLIMITED_FRAMES;
  const budget =
    typeof input.frameBudget === 'number' && Number.isFinite(input.frameBudget)
      ? Math.max(1, Math.floor(input.frameBudget))
      : MAX_SAMPLE_FRAMES;
  const limitText = !isUnlimitedBudget && input.frameLimitReached ? '，已达资源上限' : '';
  const budgetText = isUnlimitedBudget
    ? input.frameMode === 'interval'
      ? '上限不限'
      : '上限不限（仅靠视觉去重控量）'
    : `上限 ${budget} 帧${limitText}`;
  const hasSmartCounts =
    !input.audioOnly &&
    pipelineKind === 'smart_284' &&
    (typeof input.dedupSkipCount === 'number' || typeof input.sceneJumpCount === 'number');
  const smartGateNote = hasSmartCounts
    ? `；视觉去重跳过 ${Math.max(0, Math.floor(input.dedupSkipCount ?? 0))} 次，画面跳变 ${Math.max(0, Math.floor(input.sceneJumpCount ?? 0))} 次${
        typeof input.replacedCount === 'number' && input.replacedCount > 0
          ? `，优先池替换 ${Math.floor(input.replacedCount)} 帧`
          : ''
      }`
    : '';
  const fallbackNote =
    pipelineKind === 'timeout_seek'
      ? '；粗采超时，已切换为有界按点快速回抽（未重复全片解码）'
      : pipelineKind === 'legacy_fallback'
        ? '；智能粗采未出帧，已降级回退旧 FFmpeg 抽帧'
        : '';
  const unknownCapNote = input.unknownDurationCapReached
    ? `；limitations：ffprobe 未返回时长，粗采已触及未知时长 ${COARSE_MAX_CANDIDATES} 帧采样上限，后续画面可能未覆盖`
    : '';
  const frameText = input.audioOnly
    ? '纯音频模式，仅保留一张封面，跳过场景抽帧'
    : `抽帧模式=${input.frameMode}（${modeText}，${budgetText}），实际采样 ${input.frameCount} 帧 PNG${estimateText}${smartGateNote}${fallbackNote}`;
  let audioText: string;
  if (!input.captureAudio) {
    audioText = '未开启音频采集（captureAudio=false）';
  } else if (!input.probe.hasAudio) {
    audioText = '视频没有音频轨，未做转写';
  } else if (!input.wavBuffer) {
    audioText = '未抽取音频';
  } else if (input.asrMode === 'offline') {
    audioText = `已抽取 16kHz 单声道 WAV，切为 ${input.chunkCount} 块，离线模式未运行转写（待离线提交 ASR）`;
  } else if (!input.runAsr) {
    audioText = `已抽取 16kHz 单声道 WAV，切为 ${input.chunkCount} 块，未运行转写（runAsr=false）`;
  } else if (input.failedChunks > 0 && input.segmentCount === 0) {
    audioText = `16kHz 单声道 WAV 分块转写失败（${input.failedChunks}/${input.chunkCount} 块失败，可提交离线 ASR 重试）`;
  } else if (input.failedChunks > 0) {
    audioText = `16kHz 单声道 WAV 部分转写 ${input.segmentCount} 段（共 ${input.chunkCount} 块，${input.failedChunks} 块失败，可提交离线 ASR 重试）`;
  } else if (input.segmentCount === 0) {
    audioText = `16kHz 单声道 WAV 全片分块转写 0 段（共 ${input.chunkCount} 块，转写未识别出语音）`;
  } else {
    audioText = `16kHz 单声道 WAV 全片分块转写 ${input.segmentCount} 段（共 ${input.chunkCount} 块，source=${input.transcriptSource ?? 'local'}）`;
  }
  const providerText = input.asrProvider ? `，asrProvider=${input.asrProvider}` : '';
  const durationText =
    input.probe.durationSeconds !== null
      ? `${input.probe.durationSeconds}s（ffprobe）`
      : '未知（ffprobe 未返回时长）';
  const audioCoverageText =
    input.audioSeconds !== null &&
    input.probe.durationSeconds !== null &&
    input.audioSeconds < input.probe.durationSeconds - 1
      ? `音轨真实时长 ${input.audioSeconds}s（小于容器 ${input.probe.durationSeconds}s；后 ${round3(input.probe.durationSeconds - input.audioSeconds)}s 无声，不计为已转录覆盖）`
      : input.audioSeconds !== null
        ? `音轨真实时长 ${input.audioSeconds}s（WAV 采样）`
        : '';
  const fallbackText =
    typeof input.fallbackChunks === 'number' && input.fallbackChunks > 0
      ? `；其中 ${input.fallbackChunks} 段已自动由本机引擎${
          input.fallbackEngines && input.fallbackEngines.length > 0
            ? `（${input.fallbackEngines.map((e) => asrProviderLabel(e)).join('、')}）`
            : ''
        }兜底转写`
      : '';
  const errorText =
    input.transcriptErrors.length > 0
      ? `；转写错误：${input.transcriptErrors.slice(0, 2).join('；')}`
      : '';
  const prefix = input.sourceKind === 'download_url' ? 'URL 下载蒸馏' : '本地视频拆分';
  return `${prefix}：${path.basename(input.filePath)}；${frameText}；${audioText}${providerText}${fallbackText}；${audioCoverageText ? `${audioCoverageText}；` : ''}duration_s=${durationText}${unknownCapNote}${errorText}。`;
}

export interface PreviewSplitInput extends MediaRunOptions {
  ctx: PluginKernelContext;
  task: DistillTask;
  filePath: string;
  userDataDir: string;
  course?: string;
  contentProfile?: DistillContentPresetId;
  captureAudio?: boolean;
  runAsr?: boolean;
  asrProvider?: AsrProvider;
}

export interface PreviewSplitResult {
  frameCount: number;
  capturedSeconds: number;
  targetSeconds: number;
  shortFull: boolean;
  durationSeconds: number | null;
  transcriptReady: boolean;
  transcriptError: string | null;
}

/**
 * Plans 4–8 evenly spaced representative timestamps within `[0, endSeconds]`
 * while avoiding a black EOF frame right at `endSeconds`.
 */
export function planPreviewFrameTimestamps(endSeconds: number): number[] {
  if (!Number.isFinite(endSeconds) || endSeconds <= 0) return [];
  if (endSeconds <= 0.6) return [0];
  const targetCount = Math.min(MAX_PREVIEW_FRAMES, Math.max(4, Math.ceil(endSeconds / 5)));
  const safeEnd = Math.max(0, endSeconds - Math.min(0.25, endSeconds * 0.05));
  if (safeEnd <= 0.05) return [0];
  const out: number[] = [];
  for (let i = 0; i < targetCount; i += 1) {
    const t = round3((safeEnd * i) / (targetCount - 1));
    if (out.length === 0 || t - out[out.length - 1]! >= 0.1) {
      out.push(t);
    }
  }
  return out;
}

async function extractSinglePreviewJpeg(
  filePath: string,
  outputPath: string,
  timeSeconds: number,
  options: MediaRunOptions
): Promise<Buffer | null> {
  const attempts: string[][] = [
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-y',
      '-ss',
      String(round3(timeSeconds)),
      '-i',
      filePath,
      '-frames:v',
      '1',
      '-an',
      '-sn',
      '-dn',
      '-vf',
      "scale='min(960,iw)':-2",
      '-q:v',
      '4',
      outputPath
    ],
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-y',
      '-i',
      filePath,
      '-ss',
      String(round3(timeSeconds)),
      '-frames:v',
      '1',
      '-an',
      '-sn',
      '-dn',
      '-vf',
      "scale='min(960,iw)':-2",
      '-q:v',
      '4',
      outputPath
    ]
  ];
  for (const args of attempts) {
    checkCancelled(options);
    try {
      fs.rmSync(outputPath, { force: true });
    } catch {
      // ignore
    }
    try {
      await runMediaCommand('ffmpeg', args, FFMPEG_TIMEOUT_MS, options);
      if (fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0) {
        return fs.readFileSync(outputPath);
      }
    } catch (error) {
      if (error instanceof SplitCancelledError) throw error;
    }
  }
  return null;
}

/**
 * Merges multiple same-format PCM WAV buffers into a single RIFF/WAVE buffer
 * so pre-sampled foreground audio chunks can be transcribed in one pass.
 * Returns null if headers are incompatible or buffers are empty.
 */
export function mergePcmWavBuffers(chunks: readonly Buffer[]): Buffer | null {
  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let byteRate = 0;
  let blockAlign = 0;
  let bitsPerSample = 0;
  const pcmParts: Buffer[] = [];
  for (const wav of chunks) {
    if (!wav || wav.length <= 44) continue;
    if (
      wav.toString('ascii', 0, 4) !== 'RIFF' ||
      wav.toString('ascii', 8, 12) !== 'WAVE'
    ) {
      return null;
    }
    let offset = 12;
    let fmtOk = false;
    let chunkFmt = 0;
    let chunkCh = 0;
    let chunkSr = 0;
    let chunkBr = 0;
    let chunkBa = 0;
    let chunkBps = 0;
    let dataBuf: Buffer | null = null;
    while (offset + 8 <= wav.length) {
      const id = wav.toString('ascii', offset, offset + 4);
      const size = wav.readUInt32LE(offset + 4);
      const bodyStart = offset + 8;
      const bodyEnd = Math.min(wav.length, bodyStart + size);
      if (id === 'fmt ' && bodyEnd - bodyStart >= 16) {
        chunkFmt = wav.readUInt16LE(bodyStart);
        chunkCh = wav.readUInt16LE(bodyStart + 2);
        chunkSr = wav.readUInt32LE(bodyStart + 4);
        chunkBr = wav.readUInt32LE(bodyStart + 8);
        chunkBa = wav.readUInt16LE(bodyStart + 12);
        chunkBps = wav.readUInt16LE(bodyStart + 14);
        fmtOk = chunkFmt === 1 && chunkCh > 0 && chunkSr > 0 && chunkBps > 0;
      } else if (id === 'data') {
        dataBuf = wav.subarray(bodyStart, bodyEnd);
      }
      offset = bodyStart + size + (size % 2);
    }
    if (!fmtOk || !dataBuf || dataBuf.length === 0) return null;
    if (audioFormat === 0) {
      audioFormat = chunkFmt;
      numChannels = chunkCh;
      sampleRate = chunkSr;
      byteRate = chunkBr;
      blockAlign = chunkBa;
      bitsPerSample = chunkBps;
    } else if (
      chunkFmt !== audioFormat ||
      chunkCh !== numChannels ||
      chunkSr !== sampleRate ||
      chunkBps !== bitsPerSample
    ) {
      return null;
    }
    pcmParts.push(dataBuf);
  }
  if (pcmParts.length === 0) return null;
  const totalPcm = pcmParts.reduce((sum, part) => sum + part.length, 0);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + totalPcm, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(audioFormat, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(totalPcm, 40);
  return Buffer.concat([header, ...pcmParts]);
}

/**
 * Lightweight pre-sample split for `download_url` and `local_video`.
 * Extracts ONLY `[0, endSeconds]` frames (4–8 JPEGs) and bounded front audio
 * with at most one ASR pass, writes strictly to `previewStore`, and never
 * touches `cards`, `task_audio_chunks`, or VPM packs.
 */
export async function runPreviewSplit(input: PreviewSplitInput): Promise<PreviewSplitResult> {
  const { ctx, task } = input;
  const tmpRoot = path.join(ctx.store.root, 'tmp');
  fs.mkdirSync(tmpRoot, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(tmpRoot, 'preview-'));
  try {
    checkCancelled(input);
    patchTask(ctx, task.id, {
      progress: 15,
      progressLabel: '预采样：探测视频时长（ffprobe）'
    });
    const probe = await probeVideo(input.filePath, input);
    checkCancelled(input);

    const window = resolvePreSampleWindow(probe.durationSeconds);
    const endSeconds =
      probe.durationSeconds !== null &&
      Number.isFinite(probe.durationSeconds) &&
      probe.durationSeconds > 0
        ? round3(Math.min(probe.durationSeconds, window.targetSeconds))
        : window.targetSeconds;

    const frames: WritePreviewFrameInput[] = [];
    const seenDigests = new Set<string>();
    const hasVideoStream =
      input.contentProfile !== 'audio_only' && (probe.width !== null || probe.height !== null);
    let maxFrameTime = 0;

    if (hasVideoStream) {
      patchTask(ctx, task.id, {
        progress: 40,
        progressLabel: `预采样：抽取前 ${Math.round(endSeconds)}s 代表帧`
      });
      const timestamps = planPreviewFrameTimestamps(endSeconds);
      for (let i = 0; i < timestamps.length; i += 1) {
        checkCancelled(input);
        const t = timestamps[i]!;
        const framePath = path.join(workDir, `preview-frame-${String(i + 1).padStart(3, '0')}.jpg`);
        const jpg = await extractSinglePreviewJpeg(input.filePath, framePath, t, input);
        if (!jpg || jpg.length === 0) continue;
        const digest = crypto.createHash('sha256').update(jpg).digest('hex');
        // Deduplicate exact identical frames on very short/static clips, always keeping the first.
        if (frames.length > 0 && seenDigests.has(digest)) continue;
        seenDigests.add(digest);
        frames.push({ timeSeconds: t, buffer: jpg });
        if (t > maxFrameTime) maxFrameTime = t;
      }
    }

    const captureAudio = input.captureAudio !== false;
    let transcriptText = '';
    let transcriptSegments: PreviewTranscriptSegment[] = [];
    let transcriptReady = false;
    let transcriptError: string | null = null;
    let capturedAudioSeconds: number | null = null;

    if (captureAudio && probe.hasAudio) {
      checkCancelled(input);
      patchTask(ctx, task.id, {
        progress: 70,
        progressLabel: `预采样：抽取前 ${Math.round(endSeconds)}s 音轨`
      });
      const wavPath = path.join(workDir, 'preview-audio.wav');
      try {
        await extractAudioWav(input.filePath, wavPath, {
          ...input,
          maxSeconds: endSeconds
        });
        capturedAudioSeconds = wavDurationSeconds(fs.readFileSync(wavPath));
        checkCancelled(input);
        if (input.runAsr !== false) {
          patchTask(ctx, task.id, {
            progress: 85,
            progressLabel: '预采样：识别前段转写文本'
          });
          const outcome = await transcribeWavChunked(ctx, wavPath, {
            course: input.course ?? task.course,
            provider: input.asrProvider,
            maxChunkSeconds: Math.min(
              Math.max(1, endSeconds),
              localVideoAsrMaxSeconds(input.asrProvider)
            ),
            workDir,
            signal: input.signal,
            isCancelled: input.isCancelled
          });
          const merged = mergeChunkTranscripts(
            outcome.chunks
              .filter((chunk) => chunk.status === 'ok')
              .map((chunk) => ({
                index: chunk.index,
                startSec: chunk.startSec,
                endSec: chunk.endSec,
                segments: chunk.segments
              }))
          );
          transcriptSegments = merged.map((seg) => ({
            time: seg.time,
            text: seg.text
          }));
          transcriptText = transcriptSegments.map((seg) => seg.text).join('\n');
          if (outcome.failedChunks > 0) {
            transcriptReady = transcriptSegments.length > 0;
            transcriptError = outcome.errors.join('；') || '预采样前段转写失败';
          } else {
            transcriptReady = true;
            transcriptError = null;
          }
        }
      } catch (error) {
        if (error instanceof SplitCancelledError) throw error;
        transcriptReady = false;
        transcriptError = error instanceof Error ? error.message : String(error);
      }
    } else if (captureAudio && !probe.hasAudio) {
      transcriptReady = false;
      transcriptError = '视频没有音频轨';
    }

    const capturedSeconds = round3(
      Math.max(
        maxFrameTime,
        capturedAudioSeconds ?? 0,
        probe.durationSeconds !== null ? Math.min(probe.durationSeconds, endSeconds) : 0
      )
    );

    const manifest = writePreviewArtifacts(input.userDataDir, task.id, {
      frames,
      transcriptText,
      transcriptSegments,
      transcriptError,
      capturedSeconds,
      targetSeconds: endSeconds,
      shortFull: window.shortFull
    });

    return {
      frameCount: manifest.frames.length,
      capturedSeconds: manifest.capturedSeconds,
      targetSeconds: manifest.targetSeconds,
      shortFull: manifest.shortFull,
      durationSeconds: probe.durationSeconds,
      transcriptReady,
      transcriptError: manifest.transcriptError
    };
  } finally {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // Best effort cleanup.
    }
  }
}

export async function runLocalVideoSplit(input: SplitInput): Promise<DistillTask | null> {
  const { ctx, task } = input;
  const asrMode: AsrMode = input.asrMode === 'offline' ? 'offline' : 'realtime';
  const captureAudio = input.captureAudio !== false;
  const provider = input.asrProvider;
  const asrChunkMaxSeconds = localVideoAsrMaxSeconds(provider);
  const realtimeAsr = input.runAsr && asrMode === 'realtime';
  const tmpRoot = path.join(ctx.store.root, 'tmp');
  fs.mkdirSync(tmpRoot, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(tmpRoot, 'distill-'));
  try {
    checkCancelled(input);
    patchTask(ctx, task.id, {
      progress: 5,
      progressLabel: '探测视频时长（ffprobe）',
      asrMode,
      ...(provider ? { asrProvider: provider } : {}),
      audioChunkCount: 0
    });
    const probe = await probeVideo(input.filePath, input);
    checkCancelled(input);
    const contentProfile = input.contentProfile ?? task.contentProfile;
    const useAdvanced = input.contentUseAdvanced === true;
    const explicitDetectionMode =
      input.detectionMode ?? (isFrameMode(input.frameMode) ? input.frameMode : undefined);
    const preset = contentProfile
      ? resolveEffectiveDistillParams(
          contentProfile,
          { durationSeconds: probe.durationSeconds, useAdvanced },
          {
            ...(useAdvanced && explicitDetectionMode
              ? { detectionMode: explicitDetectionMode }
              : {}),
            ...(useAdvanced && input.sensitivity ? { sensitivity: input.sensitivity } : {}),
            ...(useAdvanced && input.intervalSeconds > 0
              ? { intervalSeconds: input.intervalSeconds }
              : {})
          }
        )
      : null;
    const effectiveFrameMode: FrameMode =
      contentProfile && !useAdvanced && preset && preset.detectionMode !== 'audio_only'
        ? preset.detectionMode
        : input.frameMode;
    const effectiveIntervalInput =
      contentProfile && !useAdvanced && preset ? preset.intervalSeconds : input.intervalSeconds;
    const effectiveSensitivity: SceneSensitivity | undefined =
      preset?.sensitivity ?? input.sensitivity;
    const frameBudget =
      typeof input.maxFrames === 'number' && Number.isFinite(input.maxFrames) && input.maxFrames >= 0
        ? Math.floor(input.maxFrames)
        : preset && preset.effectiveMaxFrames > 0
          ? preset.effectiveMaxFrames
          : MAX_SAMPLE_FRAMES;
    const sampling = planLocalFrameSampling(
      probe.durationSeconds,
      effectiveIntervalInput,
      effectiveFrameMode,
      frameBudget
    );

    const audioOnly = contentProfile === 'audio_only';
    if (audioOnly && !probe.hasAudio) throw new Error('纯音频模式需要可用的音轨');
    patchTask(ctx, task.id, {
      progress: 20,
      progressLabel: audioOnly
        ? '准备音频封面'
        : effectiveFrameMode === 'interval'
          ? '抽取采样帧（ffmpeg）'
          : '智能粗采与视觉去重优选（ffmpeg + 284）'
    });
    let frames: FrameSaveSource[] = [];
    let actualFrameMode: FrameMode = effectiveFrameMode;
    let hiResDir: string | null = null;
    let smartStats: SmartFrameExtractionResult | null = null;
    let pipelineKind: FramePipelineKind = audioOnly
      ? 'audio_only'
      : effectiveFrameMode === 'interval'
        ? 'interval'
        : 'smart_284';
    if (audioOnly) {
      frames = await extractAudioCover(input.filePath, probe, workDir, input);
    } else if (effectiveFrameMode === 'scene' || effectiveFrameMode === 'hybrid') {
      smartStats = await extractSmartFrames(input.filePath, {
        probe,
        workDir,
        frameMode: effectiveFrameMode,
        intervalSeconds: effectiveIntervalInput,
        budget: sampling.budget,
        contentProfile,
        useAdvanced,
        sensitivity: effectiveSensitivity,
        preset,
        signal: input.signal,
        isCancelled: input.isCancelled
      });
      if (smartStats) {
        hiResDir = smartStats.hiResDir;
        frames = smartStats.frames;
        pipelineKind = smartStats.pipelineKind ?? 'smart_284';
      } else {
        // Safe fallback for extreme/damaged containers where coarse sampling yielded 0 frames.
        pipelineKind = 'legacy_fallback';
        const extracted = await extractFrameRefsWithMeta(input.filePath, {
          frameMode: effectiveFrameMode,
          intervalSeconds: effectiveIntervalInput,
          durationSeconds: probe.durationSeconds,
          workDir,
          maxFrames: sampling.budget,
          sceneThreshold: preset?.sceneThreshold,
          minGapSeconds: preset?.minGapSeconds,
          maxFrameWidth: preset?.maxFrameWidth,
          signal: input.signal,
          isCancelled: input.isCancelled
        });
        frames = extracted.frames;
        actualFrameMode = extracted.actualMode;
      }
    } else {
      pipelineKind = 'interval';
      const extracted = await extractFrameRefsWithMeta(input.filePath, {
        frameMode: effectiveFrameMode,
        intervalSeconds: effectiveIntervalInput,
        durationSeconds: probe.durationSeconds,
        workDir,
        maxFrames: sampling.budget,
        sceneThreshold: preset?.sceneThreshold,
        minGapSeconds: preset?.minGapSeconds,
        maxFrameWidth: preset?.maxFrameWidth,
        signal: input.signal,
        isCancelled: input.isCancelled
      });
      frames = extracted.frames;
      actualFrameMode = extracted.actualMode;
    }
    const extractedFrameCount = frames.length;
    const hasEstimatedTimestamps = audioOnly
      ? false
      : frames.some((frame) => frame.estimated === true);
    const activeThresholds = preset
      ? {
          madThreshold: preset.madThreshold,
          blockThreshold: preset.blockThreshold,
          dHashThreshold: preset.dHashThreshold
        }
      : SENSITIVITY_PRESETS[effectiveSensitivity ?? 'medium'];
    const labelStrategy: FrameModeLabelStrategy =
      pipelineKind === 'audio_only'
        ? { audioOnly: true, pipelineKind: 'audio_only', frameCount: extractedFrameCount }
        : pipelineKind === 'smart_284'
          ? {
              contentProfile,
              sensitivity: effectiveSensitivity,
              madThreshold: activeThresholds.madThreshold,
              blockThreshold: activeThresholds.blockThreshold,
              dHashThreshold: activeThresholds.dHashThreshold,
              frameCount: extractedFrameCount,
              pipelineKind: 'smart_284'
            }
          : {
              contentProfile,
              sceneThreshold: preset?.sceneThreshold ?? SCENE_THRESHOLD,
              frameCount: extractedFrameCount,
              pipelineKind
            };
    checkCancelled(input);

    let wavBuffer: Buffer | null = null;
    let wavPath: string | null = null;
    let alignedChunkPlan: FrameAlignedAudioChunkPlan[] = [];
    let chunkPlan: AudioChunkPlan[] = [];
    let transcript: TranscriptOutcome = {
      segments: [],
      source: null,
      errors: [],
      chunkCount: 0,
      failedChunks: 0,
      chunks: []
    };
    if (captureAudio && probe.hasAudio) {
      patchTask(ctx, task.id, { progress: 45, progressLabel: '抽取 16kHz 单声道音频（ffmpeg）' });
      wavPath = path.join(workDir, 'audio.wav');
      await extractAudioWav(input.filePath, wavPath, input);
      checkCancelled(input);
      const frameTimesForAudio = audioOnly ? [] : frames.map((frame) => frame.t);
      alignedChunkPlan = planFrameAlignedAsrWavChunks(wavPath, frameTimesForAudio, {
        provider,
        maxChunkSeconds: asrChunkMaxSeconds
      });
      chunkPlan = alignedChunkPlan.map((chunk) => ({
        index: chunk.index,
        startSeconds: chunk.startSec,
        endSeconds: chunk.endSec
      }));
      if (realtimeAsr) {
        patchTask(ctx, task.id, {
          progress: 60,
          progressLabel: `${asrProviderLabel(provider)}（分块转写）`
        });
        transcript = await transcribeWavChunked(ctx, wavPath, {
          course: input.course,
          provider,
          maxChunkSeconds: asrChunkMaxSeconds,
          chunkPlan,
          workDir,
          signal: input.signal,
          isCancelled: input.isCancelled,
          ...(input.resolveLocalFallbackProvider
            ? { resolveLocalFallbackProvider: input.resolveLocalFallbackProvider }
            : {}),
          ...(chunkPlan.length > 1
            ? {
                persistChunkAudio: (chunk: {
                  index: number;
                  startSeconds: number;
                  endSeconds: number;
                  wavPath: string;
                }): string | null => {
                  try {
                    const buffer = fs.readFileSync(chunk.wavPath);
                    const rel = ctx.store.writeAudio(
                      input.day,
                      `${task.id}-asr-${String(chunk.index).padStart(3, '0')}`,
                      buffer,
                      'wav'
                    );
                    const wavAbs = ctx.store.resolveAsset(rel);
                    const wroteMeta = writeAsrChunkWavMetaAtomic(wavAbs, {
                      taskId: task.id,
                      cardId: '',
                      playbackRate: 1,
                      rawDurationSeconds: Math.max(0, chunk.endSeconds - chunk.startSeconds),
                      videoStartSeconds: chunk.startSeconds,
                      videoEndSeconds: chunk.endSeconds,
                      normalized: true,
                      asrProvider: provider
                    });
                    if (!wroteMeta) {
                      try {
                        fs.rmSync(wavAbs, { force: true });
                      } catch {
                        // ignore
                      }
                      ctx.log?.('video-distill-split-chunk-meta-error', {
                        taskId: task.id,
                        chunkIndex: chunk.index
                      });
                      return null;
                    }
                    return rel;
                  } catch {
                    return null;
                  }
                }
              }
            : {})
        });
      }
      wavBuffer = fs.readFileSync(wavPath);
    }
    checkCancelled(input);

    const wavSeconds = wavBuffer ? wavDurationSeconds(wavBuffer) : null;
    const realSeconds = wavSeconds ?? probe.audioDurationSeconds;
    const audioSeconds =
      realSeconds === null
        ? null
        : probe.durationSeconds !== null
          ? round3(Math.min(realSeconds, probe.durationSeconds))
          : round3(realSeconds);

    const current = ctx.tasks.getTask(task.id);
    if (!current || current.status === 'cancelled') return current;

    // A05/A09: merge the per-chunk transcripts in chunk_index order and drop
    // boundary duplicates before computing task totals.
    const mergedTranscript = realtimeAsr
      ? mergeChunkTranscripts(
          transcript.chunks
            .filter((chunk) => chunk.status === 'ok')
            .map((chunk) => ({
              index: chunk.index,
              startSec: chunk.startSec,
              endSec: chunk.endSec,
              segments: chunk.segments
            }))
        )
      : [];
    const realtimeFailed = realtimeAsr
      ? transcript.chunks.filter((chunk) => chunk.status === 'failed').length
      : 0;
    const audioTranscriptStatus: 'ok' | 'pending' | 'failed' | undefined = !wavBuffer
      ? undefined
      : realtimeAsr
        ? realtimeFailed > 0
          ? 'failed'
          : 'ok'
        : 'pending';

    // Issue #26: materialize per-chunk ownership (aligned to each chunk's starting
    // keyframe) BEFORE saving cards so each owning frame card receives its own
    // audio window, transcript, coverage sidecar, and task_audio_chunks rows.
    interface SplitChunkRecord {
      index: number;
      ownerFrameIndex: number;
      startSec: number | null;
      endSec: number | null;
      audioRelPath: string | null;
      status: 'ok' | 'failed' | 'pending';
      segments: TranscriptSegment[];
      error: string | null;
    }
    const maxFrameIndex = Math.max(0, frames.length - 1);
    const clampOwnerIndex = (rawIndex: number | undefined): number => {
      if (typeof rawIndex !== 'number' || !Number.isFinite(rawIndex)) return 0;
      return Math.min(maxFrameIndex, Math.max(0, Math.floor(rawIndex)));
    };
    const ownerByChunkIndex = new Map<number, number>();
    for (const planned of alignedChunkPlan) {
      ownerByChunkIndex.set(planned.index, clampOwnerIndex(planned.ownerFrameIndex));
    }
    let chunkRecords: SplitChunkRecord[] = [];
    if (wavBuffer && frames.length > 0) {
      if (realtimeAsr) {
        chunkRecords = transcript.chunks.map((chunk) => ({
          index: chunk.index,
          ownerFrameIndex: clampOwnerIndex(ownerByChunkIndex.get(chunk.index)),
          startSec: chunk.startSec,
          endSec: chunk.endSec,
          audioRelPath: chunk.audioRelPath,
          status: chunk.status,
          segments: chunk.segments,
          error: chunk.error
        }));
      } else if (chunkPlan.length > 1) {
        for (const chunk of chunkPlan) {
          checkCancelled(input);
          const tempChunk = path.join(
            workDir,
            `offline-chunk-${String(chunk.index).padStart(3, '0')}.wav`
          );
          try {
            await cutAudioWavChunk(
              wavPath ?? path.join(workDir, 'audio.wav'),
              tempChunk,
              chunk.startSeconds,
              chunk.endSeconds,
              input
            );
            const buffer = fs.readFileSync(tempChunk);
            const audioRelPath = ctx.store.writeAudio(
              input.day,
              `${task.id}-asr-${String(chunk.index).padStart(3, '0')}`,
              buffer,
              'wav'
            );
            const chunkWavAbs = ctx.store.resolveAsset(audioRelPath);
            const wroteMeta = writeAsrChunkWavMetaAtomic(chunkWavAbs, {
              taskId: task.id,
              cardId: '',
              playbackRate: 1,
              rawDurationSeconds: Math.max(0, chunk.endSeconds - chunk.startSeconds),
              videoStartSeconds: chunk.startSeconds,
              videoEndSeconds: chunk.endSeconds,
              normalized: true,
              asrProvider: provider
            });
            if (!wroteMeta) {
              try {
                fs.rmSync(chunkWavAbs, { force: true });
              } catch {
                // ignore
              }
              ctx.log?.('video-distill-split-chunk-meta-error', {
                taskId: task.id,
                chunkIndex: chunk.index
              });
              throw new Error('离线分块音频元数据写入失败');
            }
            chunkRecords.push({
              index: chunk.index,
              ownerFrameIndex: clampOwnerIndex(ownerByChunkIndex.get(chunk.index)),
              startSec: chunk.startSeconds,
              endSec: chunk.endSeconds,
              audioRelPath,
              status: 'pending',
              segments: [],
              error: null
            });
          } catch (error) {
            if (error instanceof SplitCancelledError) throw error;
            chunkRecords.push({
              index: chunk.index,
              ownerFrameIndex: clampOwnerIndex(ownerByChunkIndex.get(chunk.index)),
              startSec: chunk.startSeconds,
              endSec: chunk.endSeconds,
              // A05/A09: filled with the owning card's full source WAV (or a
              // task-scoped full source WAV) after saveCards().
              audioRelPath: null,
              status: 'failed',
              segments: [],
              error: '离线分块音频切分失败'
            });
          } finally {
            try {
              fs.rmSync(tempChunk, { force: true });
            } catch {
              // best effort
            }
          }
        }
      } else {
        chunkRecords = [
          {
            index: 0,
            ownerFrameIndex: clampOwnerIndex(alignedChunkPlan[0]?.ownerFrameIndex),
            startSec: 0,
            endSec: audioSeconds ?? wavSeconds,
            audioRelPath: null,
            status: 'pending',
            segments: [],
            error: null
          }
        ];
      }
    }

    const chunksByFrame = new Map<number, SplitChunkRecord[]>();
    for (const chunk of chunkRecords) {
      const list = chunksByFrame.get(chunk.ownerFrameIndex);
      if (list) list.push(chunk);
      else chunksByFrame.set(chunk.ownerFrameIndex, [chunk]);
    }
    const frameBindings = new Map<number, FrameAudioBinding>();
    for (const [frameIndex, ownerChunks] of chunksByFrame) {
      const ordered = [...ownerChunks].sort((a, b) => a.index - b.index);
      const validStarts = ordered.flatMap((c) =>
        typeof c.startSec === 'number' && Number.isFinite(c.startSec) ? [c.startSec] : []
      );
      const validEnds = ordered.flatMap((c) =>
        typeof c.endSec === 'number' && Number.isFinite(c.endSec) ? [c.endSec] : []
      );
      const windowStart = validStarts.length > 0 ? round3(Math.max(0, Math.min(...validStarts))) : 0;
      const rawWindowEnd =
        validEnds.length > 0 ? round3(Math.max(windowStart, Math.max(...validEnds))) : windowStart;
      const windowEnd =
        audioSeconds !== null && rawWindowEnd > audioSeconds
          ? Math.max(windowStart, audioSeconds)
          : rawWindowEnd;
      const durationSeconds = round3(Math.max(0, windowEnd - windowStart));
      let primaryAudioRel: string | null =
        ordered.length === 1 ? (ordered[0]?.audioRelPath ?? null) : null;
      let audioUnavailable = false;
      const fullSpanCoversWholeAudio =
        windowStart <= 0.05 && audioSeconds !== null && windowEnd >= audioSeconds - 0.05;
      // Issue #26 (P2-1 / Astra R2 P2-1): when a single frame card owns
      // multiple audio chunks, expose a duration-verified card-level WAV
      // covering [windowStart, windowEnd] instead of the first chunk. If cutting
      // from the full source fails or yields a short file, try ffmpeg concat on
      // all valid contiguous child chunks; if that also fails, leave card audio
      // unset (never falling back to the first chunk or full WAV).
      if (ordered.length > 1) {
        if (fullSpanCoversWholeAudio) {
          primaryAudioRel = null;
        } else {
          const cardSpanTemp = path.join(
            workDir,
            `card-span-${String(frameIndex).padStart(3, '0')}.wav`
          );
          const cardConcatTemp = path.join(
            workDir,
            `card-concat-${String(frameIndex).padStart(3, '0')}.wav`
          );
          const cardConcatList = path.join(
            workDir,
            `card-concat-${String(frameIndex).padStart(3, '0')}.txt`
          );
          try {
            if (wavPath && fs.existsSync(wavPath) && durationSeconds > 0.01) {
              try {
                await cutAudioWavChunk(wavPath, cardSpanTemp, windowStart, windowEnd, input);
                if (wavFileMatchesSpan(cardSpanTemp, durationSeconds)) {
                  primaryAudioRel = ctx.store.writeAudio(
                    input.day,
                    `${task.id}-card-${String(frameIndex).padStart(3, '0')}`,
                    fs.readFileSync(cardSpanTemp),
                    'wav'
                  );
                } else {
                  ctx.log('video-distill-split-card-audio-error', {
                    taskId: task.id,
                    frameIndex,
                    windowStart,
                    windowEnd,
                    message: 'card-level audio slice missing or duration mismatch'
                  });
                }
              } catch (error) {
                if (error instanceof SplitCancelledError) throw error;
                ctx.log('video-distill-split-card-audio-error', {
                  taskId: task.id,
                  frameIndex,
                  windowStart,
                  windowEnd,
                  message: error instanceof Error ? error.message : String(error)
                });
              }
            }
            if (!primaryAudioRel) {
              try {
                const concatenated = await concatCardAudioChunks({
                  ctx,
                  ordered,
                  windowStart,
                  windowEnd,
                  expectedDuration: durationSeconds,
                  destPath: cardConcatTemp,
                  listPath: cardConcatList,
                  mediaOptions: input
                });
                if (concatenated) {
                  primaryAudioRel = ctx.store.writeAudio(
                    input.day,
                    `${task.id}-card-${String(frameIndex).padStart(3, '0')}`,
                    fs.readFileSync(cardConcatTemp),
                    'wav'
                  );
                  ctx.log('video-distill-split-card-audio-concat', {
                    taskId: task.id,
                    frameIndex,
                    windowStart,
                    windowEnd,
                    chunkCount: ordered.length
                  });
                }
              } catch (error) {
                if (error instanceof SplitCancelledError) throw error;
                ctx.log('video-distill-split-card-audio-concat-error', {
                  taskId: task.id,
                  frameIndex,
                  windowStart,
                  windowEnd,
                  message: error instanceof Error ? error.message : String(error)
                });
              }
            }
            if (!primaryAudioRel) {
              audioUnavailable = true;
              ctx.log('video-distill-split-card-audio-unavailable', {
                taskId: task.id,
                frameIndex,
                windowStart,
                windowEnd,
                chunkCount: ordered.length
              });
            }
          } finally {
            for (const tempFile of [cardSpanTemp, cardConcatTemp, cardConcatList]) {
              try {
                fs.rmSync(tempFile, { force: true });
              } catch {
                // best effort
              }
            }
          }
        }
      }
      const okChunks = ordered.filter((c) => c.status === 'ok');
      const hasFailed = ordered.some((c) => c.status === 'failed');
      const hasPending = ordered.some((c) => c.status === 'pending');
      const frameSegments = realtimeAsr
        ? mergeChunkTranscripts(
            okChunks.map((c) => ({
              index: c.index,
              startSec: c.startSec,
              endSec: c.endSec,
              segments: c.segments
            }))
          )
        : [];
      frameBindings.set(frameIndex, {
        primaryAudioRel,
        ...(audioUnavailable ? { audioUnavailable: true } : {}),
        windowStart,
        windowEnd,
        durationSeconds,
        segments: frameSegments,
        transcriptSource: realtimeAsr && okChunks.length > 0 ? transcript.source : null,
        transcriptStatus: hasFailed ? 'failed' : hasPending ? 'pending' : 'ok'
      });
    }

    patchTask(ctx, task.id, { progress: 80, progressLabel: '写入素材卡片与转录' });
    const saved = saveCards({
      ctx,
      taskId: task.id,
      day: input.day,
      course: input.course,
      sourceUrl: input.sourceUrl,
      filePath: input.filePath,
      probes: probe,
      frames,
      frameMode: actualFrameMode,
      intervalSeconds: effectiveIntervalInput,
      effectiveIntervalSeconds: smartStats
        ? smartStats.coarseStepSeconds
        : sampling.effectiveIntervalSeconds,
      strategy: labelStrategy,
      audioOnly,
      wavBuffer,
      audioSeconds,
      segments: mergedTranscript,
      transcriptSource: transcript.source,
      audioTranscriptStatus,
      ...(frameBindings.size > 0 ? { frameBindings } : {})
    });
    // Immediately drop candidate frame buffers and hi-res temp dir after persisting cards.
    frames.length = 0;
    if (hiResDir) {
      fs.rmSync(hiResDir, { recursive: true, force: true });
      hiResDir = null;
    }
    ctx.events.emit('cards:changed', { day: input.day });

    // N02 / A05: persist per-card coverage sidecars and one task_audio_chunks
    // row per chunk bound to its owning frame card so offline retry only re-runs
    // failed fragments and updates the exact owning card.
    if (wavBuffer && saved.ids.length > 0 && chunkRecords.length > 0) {
      let fullSourceAudioRel: string | null = null;
      let chunkMetaWriteFailed = false;
      const ensureFullSourceAudioRel = (): string | null => {
        if (!fullSourceAudioRel) {
          const candidateRel = ctx.store.writeAudio(
            input.day,
            `${task.id}-asr-full`,
            wavBuffer!,
            'wav'
          );
          const candidateAbs = ctx.store.resolveAsset(candidateRel);
          const fullDur = audioSeconds ?? wavSeconds ?? 0;
          const wroteFullMeta = writeAsrChunkWavMetaAtomic(candidateAbs, {
            taskId: task.id,
            cardId: '',
            playbackRate: 1,
            rawDurationSeconds: fullDur > 0 ? round3(fullDur) : 0,
            videoStartSeconds: 0,
            videoEndSeconds: fullDur > 0 ? round3(fullDur) : 0,
            normalized: true,
            fullSource: true
          });
          if (!wroteFullMeta) {
            try {
              fs.rmSync(candidateAbs, { force: true });
            } catch {
              // ignore
            }
            chunkMetaWriteFailed = true;
            ctx.log?.('video-distill-split-chunk-meta-error', {
              taskId: task.id,
              chunkIndex: -1
            });
            return null;
          }
          fullSourceAudioRel = candidateRel;
        }
        return fullSourceAudioRel;
      };
      for (const chunk of chunkRecords) {
        if (!chunk.audioRelPath) {
          const binding = frameBindings.get(chunk.ownerFrameIndex);
          const cardAudioRel = saved.audioRelativeByFrame.get(chunk.ownerFrameIndex) ?? null;
          if (binding && !binding.primaryAudioRel && !binding.audioUnavailable && cardAudioRel) {
            // saveCards() wrote the full source WAV onto this card directly.
            chunk.audioRelPath = cardAudioRel;
          } else {
            // This card already points to a cut slice, card-span WAV, or has no
            // card-level audio; keep the full source WAV under a distinctly marked
            // task asset so retry always re-cuts [startSec, endSec] instead of
            // feeding the whole source WAV to ASR.
            chunk.audioRelPath = ensureFullSourceAudioRel();
          }
        }
        if (
          chunk.audioRelPath &&
          chunk.audioRelPath !== fullSourceAudioRel &&
          chunk.startSec !== null &&
          chunk.endSec !== null
        ) {
          const ownerCardId = saved.ids[chunk.ownerFrameIndex] ?? '';
          const chunkWavAbs = ctx.store.resolveAsset(chunk.audioRelPath);
          const metaAbs = `${chunkWavAbs}.meta.json`;
          let existingMeta: Record<string, unknown> | null = null;
          if (fs.existsSync(metaAbs)) {
            try {
              const parsed: unknown = JSON.parse(fs.readFileSync(metaAbs, 'utf8'));
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                existingMeta = parsed as Record<string, unknown>;
              }
            } catch {
              existingMeta = null;
            }
          }
          const existingCardId =
            existingMeta && typeof existingMeta.cardId === 'string'
              ? existingMeta.cardId.trim()
              : '';
          const needsSidecarWrite = !existingMeta || (!existingCardId && Boolean(ownerCardId));
          if (needsSidecarWrite) {
            const existingRate = Number(existingMeta?.playbackRate);
            const existingRawDur = Number(existingMeta?.rawDurationSeconds);
            const existingStart = Number(existingMeta?.videoStartSeconds);
            const existingEnd = Number(existingMeta?.videoEndSeconds);
            const existingProvider =
              existingMeta?.asrProvider === 'local-whisper' ||
              existingMeta?.asrProvider === 'macos-speech' ||
              existingMeta?.asrProvider === 'openai-api'
                ? existingMeta.asrProvider
                : provider;
            const wroteChunkMeta = writeAsrChunkWavMetaAtomic(chunkWavAbs, {
              taskId: task.id,
              cardId: ownerCardId,
              playbackRate:
                Number.isFinite(existingRate) && existingRate > 0 ? existingRate : 1,
              rawDurationSeconds:
                Number.isFinite(existingRawDur) && existingRawDur >= 0
                  ? existingRawDur
                  : Math.max(0, chunk.endSec - chunk.startSec),
              videoStartSeconds:
                Number.isFinite(existingStart) && existingStart >= 0
                  ? existingStart
                  : chunk.startSec,
              videoEndSeconds:
                Number.isFinite(existingEnd) && existingEnd >= 0 ? existingEnd : chunk.endSec,
              normalized: existingMeta?.normalized !== false,
              ...(existingMeta?.fullSource === true ? { fullSource: true } : {}),
              asrProvider: existingProvider
            });
            if (!wroteChunkMeta) {
              chunkMetaWriteFailed = true;
              chunk.audioRelPath = null;
              if (chunk.status === 'pending') {
                chunk.status = 'failed';
                chunk.error = '音频元数据侧车（.wav.meta.json）写入失败';
              }
              ctx.log?.('video-distill-split-chunk-meta-error', {
                taskId: task.id,
                chunkIndex: chunk.index,
                cardId: ownerCardId
              });
            }
          }
        }
      }
      for (const [frameIndex, ownerChunks] of chunksByFrame) {
        const ownerCardId = saved.ids[frameIndex];
        const cardAudioRel = saved.audioRelativeByFrame.get(frameIndex);
        const binding = frameBindings.get(frameIndex);
        if (!ownerCardId || !cardAudioRel || !binding) continue;
        const okRanges = ownerChunks.flatMap((chunk): Array<[number, number]> =>
          chunk.status === 'ok' && chunk.startSec !== null && chunk.endSec !== null
            ? [[chunk.startSec, chunk.endSec]]
            : []
        );
        const wroteSidecar = writeLocalVideoCoverageSidecar(
          ctx.store.resolveAsset(cardAudioRel),
          {
            taskId: task.id,
            cardId: ownerCardId,
            durationSeconds: binding.durationSeconds,
            videoStartSeconds: binding.windowStart,
            videoEndSeconds: binding.windowEnd,
            coverageRanges: okRanges,
            chunkCount: ownerChunks.length,
            failedChunks: ownerChunks.filter((chunk) => chunk.status === 'failed').length,
            pendingChunks: ownerChunks.filter((chunk) => chunk.status === 'pending').length
          }
        );
        if (!wroteSidecar) {
          ctx.log('video-distill-split-coverage-meta-error', {
            taskId: task.id,
            cardId: ownerCardId
          });
        }
      }
      const chunkStore = taskAudioChunkStoreOf(ctx.tasks);
      let chunkRowWriteFailed = false;
      if (chunkStore) {
        for (const chunk of chunkRecords) {
          const ownerCardId = saved.ids[chunk.ownerFrameIndex] ?? saved.ids[0]!;
          try {
            chunkStore.recordAudioChunk({
              taskId: task.id,
              cardId: ownerCardId,
              chunkIndex: chunk.index,
              chunkSeq: chunk.index,
              audioRelPath: chunk.audioRelPath ?? '',
              startSec: chunk.startSec,
              endSec: chunk.endSec,
              playbackRate: 1,
              asrProvider: provider ?? null,
              status: chunk.status,
              segments: chunk.segments,
              error: chunk.error,
              source: 'local-video-split'
            });
          } catch (error) {
            // A05/A09: a dropped ownership row loses the retry entry point;
            // never report 100% completion when that happens.
            chunkRowWriteFailed = true;
            ctx.log('video-distill-split-chunk-row-error', {
              taskId: task.id,
              chunkIndex: chunk.index,
              message: error instanceof Error ? error.message : String(error)
            });
          }
        }
      }
      if (chunkRowWriteFailed || chunkMetaWriteFailed) {
        const failed = patchTask(ctx, task.id, {
          status: 'failed',
          progress: 95,
          progressLabel: chunkRowWriteFailed
            ? '音频分块记录写入失败，任务未完成（可重试）'
            : '音频分块元数据侧车写入失败，任务未完成（可重试）',
          error: chunkRowWriteFailed
            ? '音频分块记录写入 task_audio_chunks 失败，已阻断 100% 完成；请重试本地拆分'
            : '音频分块元数据侧车（.wav.meta.json）写入失败，已阻断登记缺 sidecar 文件；请重试本地拆分',
          failedAudioChunks: chunkRecords.filter((chunk) => chunk.status === 'failed').length,
          pendingAudioChunks: 0
        });
        ctx.log('video-distill-split-chunk-row-blocked', {
          taskId: task.id,
          chunkCount: chunkRecords.length,
          metaWriteFailed: chunkMetaWriteFailed
        });
        return failed;
      }
    }
    const failedChunkCount = chunkRecords.filter((chunk) => chunk.status === 'failed').length;
    const pendingOnlyCount = chunkRecords.filter((chunk) => chunk.status === 'pending').length;
    // A05/A09: pending counts only `pending` rows and failed only `failed`
    // rows — never add failed chunks into pending (the UI sums both).
    const audioPendingCount = pendingOnlyCount;
    const chunkCountForNote = chunkRecords.length > 0 ? chunkRecords.length : transcript.chunkCount;
    const failedChunksForNote =
      chunkRecords.length > 0 ? failedChunkCount : transcript.failedChunks;

    const packId = isPackId(input.task.packId)
      ? input.task.packId
      : packIdFor(input.day, input.course, input.sourceUrl);
    let packBuild: ReturnType<typeof buildPack> | null = null;
    try {
      const taskCards = ctx.store.listAllWithMeta().filter((card) => card.taskId === task.id);
      if (taskCards.length > 0) {
        const storeWithChunks = ctx.store as typeof ctx.store & {
          listAudioChunksForTask?: (id: string) => ReadonlyArray<TaskAudioChunkSpan>;
        };
        packBuild = buildPack(taskCards, {
          packId,
          ...(typeof storeWithChunks.listAudioChunksForTask === 'function'
            ? {
                resolveTaskAudioChunks: (taskId: string) =>
                  storeWithChunks.listAudioChunksForTask!(taskId)
              }
            : {})
        });
      }
    } catch {
      packBuild = null;
    }
    const frameCount = packBuild?.manifest.counts.scenes ?? extractedFrameCount;
    const segmentCount = packBuild?.manifest.counts.segments ?? mergedTranscript.length;
    const durationSeconds =
      packBuild?.manifest.duration_s ?? resolveAuthoritativeDurationSeconds(probe.durationSeconds);
    const frameLimitReached =
      !audioOnly &&
      sampling.budget > UNLIMITED_FRAMES &&
      (smartStats
        ? extractedFrameCount >= sampling.budget || smartStats.unknownDurationCapReached === true
        : sampling.resourceLimited || extractedFrameCount >= sampling.budget);
    const coverageNote = buildCoverageNote({
      filePath: input.filePath,
      frameMode: actualFrameMode,
      intervalSeconds: effectiveIntervalInput,
      effectiveInterval: smartStats
        ? smartStats.coarseStepSeconds
        : sampling.effectiveIntervalSeconds,
      frameCount: extractedFrameCount,
      probe,
      wavBuffer,
      audioSeconds,
      captureAudio,
      asrMode,
      runAsr: input.runAsr,
      segmentCount: mergedTranscript.length,
      transcriptSource: transcript.source,
      chunkCount: chunkCountForNote,
      failedChunks: failedChunksForNote,
      transcriptErrors: transcript.errors,
      estimatedTimestamps: hasEstimatedTimestamps,
      asrProvider: provider,
      ...(transcript.fallbackChunks ? { fallbackChunks: transcript.fallbackChunks } : {}),
      ...(transcript.fallbackEngines ? { fallbackEngines: transcript.fallbackEngines } : {}),
      frameBudget: sampling.budget,
      frameLimitReached,
      audioOnly,
      strategy: labelStrategy,
      pipelineKind,
      unknownDurationCapReached: smartStats?.unknownDurationCapReached === true,
      sourceKind:
        input.origin ?? (task.source === 'download_url' ? 'download_url' : 'local_video'),
      ...(smartStats
        ? {
            sceneJumpCount: smartStats.sceneJumpCount,
            dedupSkipCount: smartStats.dedupSkipCount,
            replacedCount: smartStats.replacedCount,
            candidatesEvaluated: smartStats.candidatesEvaluated,
            coarseCount: smartStats.coarseCount
          }
        : {})
    });
    const asrFailed = failedChunkCount > 0;
    const updated = patchTask(ctx, task.id, {
      status: 'ready_for_agent',
      packId,
      progress: 100,
      progressLabel: asrFailed
        ? '帧已交付（转写部分失败，可离线重试）'
        : '拆分完成，等待 Agent 蒸馏',
      frameCount,
      segmentCount,
      durationSeconds,
      coverageNote,
      pendingAudioChunks: audioPendingCount,
      failedAudioChunks: failedChunkCount,
      audioChunkCount: chunkRecords.length,
      frameLimitReached,
      ...(smartStats
        ? {
            poolSize: smartStats.poolSize,
            replacedFrames: smartStats.replacedCount
          }
        : {}),
      ...(provider ? { asrProvider: provider } : {}),
      error: null
    });
    ctx.log('video-distill-split-ready', {
      taskId: task.id,
      packId,
      frames: extractedFrameCount,
      segments: mergedTranscript.length,
      failedChunks: failedChunkCount,
      frameBudget: sampling.budget,
      frameLimitReached,
      ...(smartStats
        ? {
            smartPipeline: true,
            coarseCount: smartStats.coarseCount,
            candidatesEvaluated: smartStats.candidatesEvaluated,
            sceneJumpCount: smartStats.sceneJumpCount,
            dedupSkipCount: smartStats.dedupSkipCount,
            replacedFrames: smartStats.replacedCount
          }
        : {})
    });
    return updated;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

export async function runLocalVideoSplitSafe(input: SplitInput): Promise<void> {
  try {
    await runLocalVideoSplit(input);
  } catch (error) {
    if (error instanceof SplitCancelledError || input.signal?.aborted || input.isCancelled?.()) {
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    const current = input.ctx.tasks.getTask(input.task.id);
    if (current && current.status !== 'cancelled') {
      patchTask(input.ctx, input.task.id, {
        status: 'failed',
        progressLabel: '拆分失败',
        error: message
      });
    }
    input.ctx.log('video-distill-split-failed', { taskId: input.task.id, message });
  }
}
