import { desktopSystemLabels } from '../../shared/shortcutLabels';
import { PNG } from 'pngjs';
import { resolveDistillPresetParams } from '../../shared/distillPolicy';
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
import type { DistillTask, UpdateDistillTaskInput } from '../../shared/tasks';
import type { TranscriberPluginService } from '../transcriber';
import type { AsrFailure } from '../transcriber/diagnostics';
import { CommandError, commandFailureText, runCommand } from './commands';
import { readPngSize } from './png';
import { mergeTimeRanges, planAudioChunks, type AudioChunkPlan } from './timelineAudio';

export type FrameMode = 'scene' | 'interval' | 'hybrid';

export const MAX_SAMPLE_FRAMES = 180;
export const MIN_SAMPLE_GAP_SECONDS = 0.05;
export const TAIL_GUARD_SECONDS = 2;
export const PROBE_TIMEOUT_MS = 15_000;
export const FFMPEG_TIMEOUT_MS = 45_000;
export const DEFAULT_VIDEO_INTERVAL_SECONDS = 10;
export const SCENE_THRESHOLD = 0.3;
export const ESTIMATED_TIMESTAMP_NOTE = '时间戳为按片长估算';
const MAX_FRAME_WIDTH = 1280;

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
 * with response_format=json/text and no sentence timestamps. Local-video ASR
 * therefore uses shorter real audio windows for that provider so each line
 * keeps an honest chunk-boundary start instead of inventing sub-chunk times.
 */
export const LOCAL_VIDEO_ASR_MAX_SECONDS: Record<AsrProvider, number> = {
  'openai-api': 120,
  'local-whisper': 900,
  'macos-speech': 900
};

export function localVideoAsrMaxSeconds(provider: AsrProvider | undefined): number {
  const key = provider ?? 'local-whisper';
  return Math.min(
    ASR_CHUNK_LIMITS[key]?.maxSeconds ?? 900,
    LOCAL_VIDEO_ASR_MAX_SECONDS[key] ?? 900
  );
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
  const budget = Math.max(2, Math.floor(maxFrames));
  if (durationSeconds === null || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return intervalSeconds;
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
  const budget = Math.max(2, Math.floor(maxFrames));
  const requestedInterval =
    Number.isFinite(intervalSeconds) && intervalSeconds > 0
      ? Math.max(0.05, intervalSeconds)
      : DEFAULT_VIDEO_INTERVAL_SECONDS;
  if (durationSeconds === null || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return {
      budget,
      minGapSeconds: round3(Math.max(MIN_SAMPLE_GAP_SECONDS, requestedInterval / 2)),
      effectiveIntervalSeconds: requestedInterval,
      tailStartSeconds: null,
      resourceLimited: false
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

function listFrameFiles(workDir: string): string[] {
  try {
    return fs
      .readdirSync(workDir)
      .filter((name) => /^frame-\d+\.png$/.test(name))
      .sort();
  } catch {
    return [];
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

export async function extractFrames(
  filePath: string,
  options: ExtractFramesOptions
): Promise<ExtractedFrame[]> {
  const sampling = planLocalFrameSampling(
    options.durationSeconds,
    options.intervalSeconds,
    options.frameMode,
    options.maxFrames ?? MAX_SAMPLE_FRAMES
  );
  sampling.minGapSeconds = Math.max(sampling.minGapSeconds, options.minGapSeconds ?? 0);
  const effectiveInterval = sampling.effectiveIntervalSeconds;
  const outPattern = path.join(options.workDir, 'frame-%04d.png');
  const attempts: string[] = [];
  const sceneSampling: LocalFrameSampling = {
    ...sampling,
    minGapSeconds: Math.max(
      sampling.minGapSeconds,
      options.sceneMinGapSeconds ?? options.minGapSeconds ?? 0
    )
  };
  if (options.frameMode === 'scene') {
    attempts.push(sceneFilter(sceneSampling, options.maxFrameWidth, options.sceneThreshold));
    attempts.push(intervalFilter(sampling, options.maxFrameWidth));
  } else if (options.frameMode === 'interval') {
    attempts.push(intervalFilter(sampling, options.maxFrameWidth));
  } else {
    attempts.push(hybridFilter(sceneSampling, options.maxFrameWidth, options.sceneThreshold));
    attempts.push(intervalFilter(sampling, options.maxFrameWidth));
  }

  let files: string[] = [];
  let stderr = '';
  let lastError: string | null = null;
  for (const filter of attempts) {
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
      filter,
      '-frames:v',
      String(sampling.budget + 4),
      '-start_number',
      '0',
      outPattern
    ];
    try {
      const result = await runMediaCommand('ffmpeg', args, FFMPEG_TIMEOUT_MS, options);
      stderr = result.stderr;
      files = listFrameFiles(options.workDir);
      lastError = null;
      if (files.length > 0) break;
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
  const paired = files
    .map((file, index) => {
      const pts = ptsTimes[index];
      const estimated = pts === undefined;
      return {
        file,
        estimated,
        t: clampFrameTime(
          pts ?? fallbackFrameTime(index, files.length, options.durationSeconds, effectiveInterval),
          options.durationSeconds
        )
      };
    })
    .sort((a, b) => a.t - b.t || a.file.localeCompare(b.file));
  const selected =
    paired.length <= sampling.budget
      ? paired
      : Array.from(
          { length: sampling.budget },
          (_, index) => paired[Math.round((index * (paired.length - 1)) / (sampling.budget - 1))]!
        );
  return selected.map((entry) => ({
    png: fs.readFileSync(path.join(options.workDir, entry.file)),
    t: round3(entry.t),
    estimated: entry.estimated
  }));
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
  options?: MediaRunOptions
): Promise<void> {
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

export function frameModeLabel(mode: FrameMode, intervalSeconds: number): string {
  const rounded = round3(intervalSeconds);
  const intervalLabel = Number.isInteger(rounded)
    ? `${rounded}s`
    : `${rounded.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')}s`;
  if (mode === 'scene') return `场景变化（阈值 ${SCENE_THRESHOLD}，每 ${intervalLabel} 轮询）`;
  if (mode === 'interval') return `每 ${intervalLabel} 采样`;
  return `每 ${intervalLabel} 采样或场景变化（阈值 ${SCENE_THRESHOLD}）`;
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
}

export interface TranscriptOutcome {
  segments: TranscriptSegment[];
  source: string | null;
  errors: string[];
  chunkCount: number;
  failedChunks: number;
  /** Structured per-chunk results (A05/A09) for task_audio_chunks persistence. */
  chunks: TranscriptChunkResult[];
}

export interface TranscribeWavOptions extends MediaRunOptions {
  course: string;
  provider?: AsrProvider;
  workDir?: string;
  maxChunkSeconds?: number;
  maxChunkBytes?: number;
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

/** Plans provider-sized ASR chunks for a WAV using its real PCM duration (A09/A17). */
export function planAsrWavChunks(
  wavPath: string,
  options: { provider?: AsrProvider; maxChunkSeconds?: number; maxChunkBytes?: number } = {}
): AudioChunkPlan[] {
  const limits = asrChunkLimitsFor(options.provider);
  const maxSeconds = options.maxChunkSeconds ?? limits.maxSeconds;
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
      ...(segment.segmentId ? { segmentId: segment.segmentId } : {})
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
  const plan = planAsrWavChunks(wavPath, options);
  const duration = wavFileDurationSeconds(wavPath);
  const segments: TranscriptSegment[] = [];
  const errors: string[] = [];
  const chunks: TranscriptChunkResult[] = [];
  let source: string | null = null;
  let failedChunks = 0;

  const transcribeOne = async (
    audioPath: string,
    offsetSeconds: number,
    meta: {
      index: number;
      startSec: number;
      endSec: number | null;
      audioRelPath: string | null;
    }
  ): Promise<boolean> => {
    checkCancelled(options);
    if (options.beforeChunkTranscribe) {
      const guard = options.beforeChunkTranscribe(meta.index);
      if (!guard.ok) {
        throw new SplitCancelledError(guard.reason || '转写前归属或版本校验已失效，已中止后续分段');
      }
    }
    try {
      const context: TranscribeContext = { course: options.course, provider };
      const result: Awaited<ReturnType<TranscriberPluginService['transcribe']>> =
        await ctx.transcriber.transcribe(audioPath, context);
      checkCancelled(options);
      // Astra R2 P1-4: capture the ACTUAL executed engine/detail even on failure
      // so failed chunks record the true engine (e.g. fallback whisper-cli) rather
      // than the requested provider (e.g. unavailable macos-speech).
      const executedLabel = transcriptSourceLabel(
        {
          ok: true,
          engine: result.engine,
          detail: result.detail
        },
        result.ok ? provider : undefined
      );
      if (executedLabel && !source && (result.ok || result.engine || result.detail)) {
        source = executedLabel;
      }
      if (!result.ok) {
        const error = `${offsetSeconds.toFixed(1)}s 起：${result.error}`;
        errors.push(error);
        const { engine, detail, timedOut, errorKind, exitCode, signal, stderr } = result;
        chunks.push({
          ...meta,
          status: 'failed',
          segments: [],
          error,
          engine,
          detail,
          timedOut,
          errorKind,
          exitCode,
          signal,
          stderr
        });
        return false;
      }
      if (executedLabel && !source) source = executedLabel;
      const enforceBounds = options.enforcePhysicalBounds !== false;
      const physicalDuration = enforceBounds ? wavFileDurationSeconds(audioPath, true) : null;
      const bounds = physicalDuration === null ? [] : [offsetSeconds + physicalDuration];
      if (meta.endSec !== null) bounds.push(meta.endSec);
      const chunkSegments = normalizeChunkTranscriptSegments(result.segments, {
        chunkStartSec: offsetSeconds,
        chunkEndSec: enforceBounds && bounds.length > 0 ? Math.min(...bounds) : null
      });
      if (enforceBounds && result.segments.length > 0 && chunkSegments.length === 0) {
        throw new Error('识别结果的时间戳均超出音频分块或缺少有效文本');
      }
      segments.push(...chunkSegments);
      chunks.push({ ...meta, status: 'ok', segments: chunkSegments, error: null });
      return true;
    } catch (error) {
      if (error instanceof SplitCancelledError) throw error;
      const message = `${offsetSeconds.toFixed(1)}s 起：${error instanceof Error ? error.message : String(error)}`;
      errors.push(message);
      chunks.push({ ...meta, status: 'failed', segments: [], error: message });
      return false;
    }
  };

  if (plan.length <= 1) {
    const ok = await transcribeOne(wavPath, 0, {
      index: 0,
      startSec: 0,
      endSec: duration,
      audioRelPath: options.singleChunkAudioRelPath ?? null
    });
    return { segments, source, errors, chunkCount: 1, failedChunks: ok ? 0 : 1, chunks };
  }

  // Astra R1 P0-2: never share a fixed filename in the parent audio directory
  // across concurrent tasks; allocate an exclusive temp directory when the
  // caller did not provide one and always clean it up in finally.
  let ownedWorkDir: string | null = null;
  const workDir = (() => {
    if (options.workDir) return options.workDir;
    const baseDir = path.dirname(wavPath);
    fs.mkdirSync(baseDir, { recursive: true });
    ownedWorkDir = fs.mkdtempSync(path.join(baseDir, '.asr-chunks-'));
    return ownedWorkDir;
  })();
  try {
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
        const ok = await transcribeOne(chunkPath, chunk.startSeconds, {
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
  return { segments, source, errors, chunkCount: plan.length, failedChunks, chunks };
}

export interface LocalVideoCoverageSidecarInput {
  taskId: string;
  cardId: string;
  durationSeconds: number;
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
  const ranges = mergeTimeRanges(
    input.coverageRanges
      .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end))
      .map(([start, end]): [number, number] => [
        round3(Math.max(0, start)),
        round3(Math.min(duration > 0 ? duration : Infinity, end))
      ]),
    0
  );
  const payload = {
    version: 1,
    taskId: input.taskId,
    cardId: input.cardId,
    rawDurationSeconds: duration,
    videoStartSeconds: 0,
    videoEndSeconds: duration,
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
  frameMode: FrameMode;
  intervalSeconds: number;
  runAsr: boolean;
  asrMode?: AsrMode;
  asrProvider?: AsrProvider;
  captureAudio?: boolean;
}

export function formatFrameNote(input: {
  index: number;
  total: number;
  t: number;
  estimated?: boolean;
  frameMode: FrameMode;
  intervalSeconds: number;
}): string {
  const estimateNote = input.estimated ? `（${ESTIMATED_TIMESTAMP_NOTE}）` : '';
  return `本地视频采样帧 ${input.index + 1}/${input.total} · t=${formatAnchor(input.t)}${estimateNote}（${frameModeLabel(input.frameMode, input.intervalSeconds)}）`;
}

function saveCards(input: {
  ctx: PluginKernelContext;
  taskId: string;
  day: string;
  course: string;
  sourceUrl: string;
  filePath: string;
  probes: VideoProbeInfo;
  frames: ExtractedFrame[];
  frameMode: FrameMode;
  intervalSeconds: number;
  effectiveIntervalSeconds: number;
  audioOnly?: boolean;
  wavBuffer: Buffer | null;
  audioSeconds: number | null;
  segments: TranscriptSegment[];
  transcriptSource: string | null;
  audioTranscriptStatus?: 'ok' | 'pending' | 'failed';
}): { ids: string[]; audioRelative: string | null } {
  const createdAtMs = Date.now();
  const hash = crypto.createHash('sha256').update(input.taskId).digest('hex').slice(0, 6);
  const ids: string[] = [];
  let audioRelative: string | null = null;
  const imageRelBySha = new Map<string, string>();
  input.frames.forEach((frame, index) => {
    const now = new Date(createdAtMs + index);
    const id = cardIdFor(now, `lv-${hash}-${String(index + 1).padStart(2, '0')}`);
    ids.push(id);
    const isFirst = index === 0;
    if (isFirst && input.wavBuffer) {
      audioRelative = input.ctx.store.writeAudio(input.day, id, input.wavBuffer, 'wav');
    }
    const size = readPngSize(frame.png) ?? {
      width: input.probes.width ?? 0,
      height: input.probes.height ?? 0
    };
    const pngSha = crypto.createHash('sha256').update(frame.png).digest('hex');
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
      audio: isFirst ? audioRelative : null,
      captions: [],
      transcript: isFirst ? input.segments : [],
      note: formatFrameNote({
        index,
        total: input.frames.length,
        t: frame.t,
        estimated: frame.estimated,
        frameMode: input.frameMode,
        intervalSeconds: input.effectiveIntervalSeconds
      }),
      width: size.width,
      height: size.height,
      png: frame.png,
      ...(frame.syntheticAudioCover ? { audioOnly: true } : {}),
      ...(existingImageRel ? { sharedImageRel: existingImageRel } : {}),
      durationSeconds: input.probes.durationSeconds,
      audioWindowStart: isFirst && input.wavBuffer ? 0 : null,
      audioDurationSeconds: isFirst && input.wavBuffer ? input.audioSeconds : null,
      transcriptSource: isFirst ? input.transcriptSource : null,
      taskId: input.taskId,
      ...(isFirst && input.segments.length > 0
        ? { transcriptTimeBase: 'course_absolute' as const }
        : {}),
      ...(isFirst && input.wavBuffer && input.audioTranscriptStatus
        ? { transcriptStatus: input.audioTranscriptStatus }
        : {})
    });
    if (savedCard?.card?.image) imageRelBySha.set(pngSha, savedCard.card.image);
  });
  return { ids, audioRelative };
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
}): string {
  const modeText = frameModeLabel(input.frameMode, input.effectiveInterval);
  const estimateText = input.estimatedTimestamps
    ? `（部分帧${ESTIMATED_TIMESTAMP_NOTE}，非精确时间戳）`
    : '（真实时间戳，非连续帧）';
  const budget =
    typeof input.frameBudget === 'number' && Number.isFinite(input.frameBudget)
      ? Math.max(2, Math.floor(input.frameBudget))
      : MAX_SAMPLE_FRAMES;
  const limitText = input.frameLimitReached ? '，已达资源上限' : '';
  const frameText = input.audioOnly
    ? '纯音频模式，仅保留一张封面，跳过场景抽帧'
    : `抽帧模式=${input.frameMode}（${modeText}，上限 ${budget} 帧${limitText}），实际采样 ${input.frameCount} 帧 PNG${estimateText}`;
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
  const errorText =
    input.transcriptErrors.length > 0
      ? `；转写错误：${input.transcriptErrors.slice(0, 2).join('；')}`
      : '';
  return `本地视频拆分：${path.basename(input.filePath)}；${frameText}；${audioText}${providerText}；${audioCoverageText ? `${audioCoverageText}；` : ''}duration_s=${durationText}${errorText}。`;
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
    const preset = task.contentProfile
      ? resolveDistillPresetParams(task.contentProfile, {
          durationSeconds: probe.durationSeconds
        })
      : null;
    const sampling = planLocalFrameSampling(
      probe.durationSeconds,
      input.intervalSeconds,
      input.frameMode,
      preset?.maxFrames ?? MAX_SAMPLE_FRAMES
    );

    const audioOnly = task.contentProfile === 'audio_only';
    if (audioOnly && !probe.hasAudio) throw new Error('纯音频模式需要可用的音轨');
    patchTask(ctx, task.id, {
      progress: 20,
      progressLabel: audioOnly ? '准备音频封面' : '抽取采样帧（ffmpeg）'
    });
    const frames = audioOnly
      ? await extractAudioCover(input.filePath, probe, workDir, input)
      : await extractFrames(input.filePath, {
          frameMode: input.frameMode,
          intervalSeconds: input.intervalSeconds,
          durationSeconds: probe.durationSeconds,
          workDir,
          maxFrames: sampling.budget,
          sceneThreshold: preset?.sceneThreshold,
          minGapSeconds: preset?.minGapSeconds,
          maxFrameWidth: preset?.maxFrameWidth,
          signal: input.signal,
          isCancelled: input.isCancelled
        });
    checkCancelled(input);

    let wavBuffer: Buffer | null = null;
    let wavPath: string | null = null;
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
      chunkPlan = planAsrWavChunks(wavPath, {
        provider,
        maxChunkSeconds: asrChunkMaxSeconds
      });
      if (realtimeAsr) {
        patchTask(ctx, task.id, {
          progress: 60,
          progressLabel: `${asrProviderLabel(provider)}（分块转写）`
        });
        transcript = await transcribeWavChunked(ctx, wavPath, {
          course: input.course,
          provider,
          maxChunkSeconds: asrChunkMaxSeconds,
          workDir,
          signal: input.signal,
          isCancelled: input.isCancelled,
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
                    return ctx.store.writeAudio(
                      input.day,
                      `${task.id}-asr-${String(chunk.index).padStart(3, '0')}`,
                      buffer,
                      'wav'
                    );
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
    // boundary duplicates before writing the card transcript.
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
      frameMode: input.frameMode,
      intervalSeconds: input.intervalSeconds,
      effectiveIntervalSeconds: sampling.effectiveIntervalSeconds,
      audioOnly,
      wavBuffer,
      audioSeconds,
      segments: mergedTranscript,
      transcriptSource: transcript.source,
      audioTranscriptStatus
    });
    ctx.events.emit('cards:changed', { day: input.day });

    // N02 / A05: persist one task_audio_chunks row per chunk so offline retry
    // can re-run only the failed fragments under this task's locked provider.
    interface SplitChunkRecord {
      index: number;
      startSec: number | null;
      endSec: number | null;
      audioRelPath: string | null;
      status: 'ok' | 'failed' | 'pending';
      segments: TranscriptSegment[];
      error: string | null;
    }
    let chunkRecords: SplitChunkRecord[] = [];
    if (wavBuffer && saved.ids[0]) {
      const firstCardId = saved.ids[0];
      if (realtimeAsr) {
        chunkRecords = transcript.chunks.map((chunk) => ({
          index: chunk.index,
          startSec: chunk.startSec,
          endSec: chunk.endSec,
          // A05/A09: fall back to the full source WAV so a chunk whose cut
          // failed (or whose slice vanished) can be re-cut via [start, end].
          audioRelPath: chunk.audioRelPath ?? saved.audioRelative,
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
            chunkRecords.push({
              index: chunk.index,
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
              startSec: chunk.startSeconds,
              endSec: chunk.endSeconds,
              // A05/A09: keep the full source WAV path (+ exact span) so the
              // offline retry can re-cut this chunk instead of failing forever.
              audioRelPath: saved.audioRelative,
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
            startSec: 0,
            endSec: audioSeconds ?? wavSeconds,
            audioRelPath: saved.audioRelative,
            status: 'pending',
            segments: [],
            error: null
          }
        ];
      }
      if (saved.audioRelative) {
        const okRanges = chunkRecords.flatMap((chunk): Array<[number, number]> =>
          chunk.status === 'ok' && chunk.startSec !== null && chunk.endSec !== null
            ? [[chunk.startSec, chunk.endSec]]
            : []
        );
        const wroteSidecar = writeLocalVideoCoverageSidecar(
          ctx.store.resolveAsset(saved.audioRelative),
          {
            taskId: task.id,
            cardId: firstCardId,
            durationSeconds: audioSeconds ?? probe.durationSeconds ?? 0,
            coverageRanges: okRanges,
            chunkCount: chunkRecords.length,
            failedChunks: chunkRecords.filter((chunk) => chunk.status === 'failed').length,
            pendingChunks: chunkRecords.filter((chunk) => chunk.status === 'pending').length
          }
        );
        if (!wroteSidecar) {
          ctx.log('video-distill-split-coverage-meta-error', {
            taskId: task.id,
            cardId: firstCardId
          });
        }
      }
      const chunkStore = taskAudioChunkStoreOf(ctx.tasks);
      let chunkRowWriteFailed = false;
      if (chunkStore) {
        for (const chunk of chunkRecords) {
          try {
            chunkStore.recordAudioChunk({
              taskId: task.id,
              cardId: firstCardId,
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
      if (chunkRowWriteFailed) {
        const failed = patchTask(ctx, task.id, {
          status: 'failed',
          progress: 95,
          progressLabel: '音频分块记录写入失败，任务未完成（可重试）',
          error: '音频分块记录写入 task_audio_chunks 失败，已阻断 100% 完成；请重试本地拆分',
          failedAudioChunks: chunkRecords.filter((chunk) => chunk.status === 'failed').length,
          pendingAudioChunks: 0
        });
        ctx.log('video-distill-split-chunk-row-blocked', {
          taskId: task.id,
          chunkCount: chunkRecords.length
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
    const frameCount = packBuild?.manifest.counts.scenes ?? frames.length;
    const segmentCount = packBuild?.manifest.counts.segments ?? mergedTranscript.length;
    const durationSeconds =
      packBuild?.manifest.duration_s ?? resolveAuthoritativeDurationSeconds(probe.durationSeconds);
    const frameLimitReached =
      !audioOnly && (sampling.resourceLimited || frames.length >= sampling.budget);
    const coverageNote = buildCoverageNote({
      filePath: input.filePath,
      frameMode: input.frameMode,
      intervalSeconds: input.intervalSeconds,
      effectiveInterval: sampling.effectiveIntervalSeconds,
      frameCount: frames.length,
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
      estimatedTimestamps: audioOnly ? false : frames.some((frame) => frame.estimated === true),
      asrProvider: provider,
      frameBudget: sampling.budget,
      frameLimitReached,
      audioOnly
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
      ...(provider ? { asrProvider: provider } : {}),
      error: null
    });
    ctx.log('video-distill-split-ready', {
      taskId: task.id,
      packId,
      frames: frames.length,
      segments: mergedTranscript.length,
      failedChunks: failedChunkCount,
      frameBudget: sampling.budget,
      frameLimitReached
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
