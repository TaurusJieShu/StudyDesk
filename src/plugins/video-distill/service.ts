import { desktopSystemLabels } from '../../shared/shortcutLabels';
import {
  countFramesInSlidingWindow,
  DEFAULT_PIPELINE_CONTENT_PROFILE,
  effectiveDistillDetectionMode,
  effectiveCaptureAudio,
  isDistillContentPresetId,
  MAX_WEB_FRAMES,
  resolveDynamicCooldown,
  resolveDistillPresetParams,
  resolveEffectiveMaxFrames,
  resolveEffectiveDistillParams,
  resolveFrameBudgetAllowance,
  resolveFramePolicy,
  resolveSlidingWindowFrameLimit,
  type DistillContentPresetId,
  type FramePolicy
} from '../../shared/distillPolicy';
import {
  classifyBoundary,
  type CaptureBoundaryReason,
  type SharedUserSeekTracker
} from '../../shared/captureBoundary';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as jpeg from 'jpeg-js';
import type {
  CapturedCourseFrame,
  PluginKernelContext,
  VideoDistillServiceApi
} from '../../core/contracts';
import {
  taskAudioChunkStoreOf,
  type TaskAudioChunkRecord,
  type TaskAudioChunkStoreLike,
  type TaskStore,
  type UpdateAudioChunkInput
} from '../../core/taskStore';
import { beginCardTranscribe, isCurrentCardTranscribe } from '../../core/transcribeFence';
import { cardIdFor, formatAnchor, formatLocalIso } from '../../entities/card/time';
import type { CardRecord } from '../../entities/card/model';
import { NotesVault, hashVaultContent } from '../../entities/notes/notesVault';
import {
  hostLocalVideoToVaultLocked,
  withVaultVideoLock,
  computeVideoFileSha256,
  isAllowedVideoExtension,
  resolveVaultHostedVideoPath,
  verifyVaultHostedVideoSha256,
  VIDEO_EXTENSIONS
} from '../../entities/notes/vaultVideoStorage';
import type { CardWithMeta, SaveCardInput } from '../../entities/store/studyStore';
import type { TranscriptSegment } from '../../entities/transcript/segment';
import {
  allocateTaskPackId,
  buildPack,
  buildPacks,
  isPackId,
  packIdFor,
  type TaskAudioChunkSpan
} from '../../entities/vpm/pack';
import { resolveAuthoritativeDurationSeconds } from '../../shared/duration';
import type {
  DistillAudioChunkPayload,
  DistillAudioChunkResult,
  DistillAudioSplitReason
} from '../../shared/ipc';
import { MAX_COURSE_TITLE_LENGTH } from '../../shared/layout';
import type { AsrMode, AsrProvider } from '../../shared/settings';
import {
  isTaskAwaitingStrategy,
  resolvePreSampleWindow,
  type AiDraftResult,
  type DistillTask,
  type DistillTaskActionResult,
  type LocalVideoHostingMode,
  type PreSampleStrategy,
  type PromoteManualSessionInput,
  type PublishAiDraftInput,
  type SceneSensitivity,
  type StartWebDistillInput,
  type SubmitLocalVideoInput,
  type TaskPreviewState,
  type TaskSamplingSummary,
  type UpdateDistillTaskInput,
  type VideoStorageMode,
  type WebDistillDetectionMode
} from '../../shared/tasks';
import {
  MAX_PREVIEW_FRAMES,
  cleanupPreviewArtifacts,
  encodePreviewJpeg,
  isOwnedStagedSourcePath,
  stageDownloadedSourceFile,
  writePreviewArtifacts,
  type PreviewTranscriptSegment
} from '../../main/previewStore';
import type { MediaIdentity } from '../../shared/mediaIdentity';
import type { PrepareBatchReasonCode } from '../../shared/types';
import {
  formatBackfillCompleteToast,
  formatCoverageClock,
  isHttpSourceUrl,
  normalizeGapRange,
  type CoverageRange,
  type GapBackfillPlan,
  type GapBackfillStartResult,
  type GapBackfillStatus,
  type TaskCoverageReport
} from '../../shared/backfill';
import { canonicalizeLessonUrl, isSameLessonUrl } from '../../shared/url';
import {
  redactUrlsForLog,
  safeUrlDisplayLabel,
  sanitizeAsrCourseText,
  sanitizeSourceDisplayTitle
} from '../../shared/urlPrivacy';
import { resolveDispatchAsrProvider } from '../../shared/asrProvider';
import { resolveMediaBinary } from '../../main/pathEnv';
import { parseWebSource } from '../../entities/desk/sourceIdentity';
import {
  detectDurationJump,
  isFeedEntryUrl,
  isGenericPlatformTitle,
  normalizeMediaTitle,
  platformVideoIdFromUrl
} from '../../shared/mediaIdentity';
import { buildWebSourceJumpUrl } from '../../shared/webSourceJump';
import { redactWindowsPaths, sanitizeUserErrorSummary } from '../../shared/sanitizeError';
export { sanitizeUserErrorSummary };
import {
  EMPTY_AUTO_CAPTURE,
  type CaptureSourceKind,
  type WebAutoCaptureState
} from '../../shared/webOps';
import {
  defaultDraftsDir,
  draftHashForMarkdown,
  privateDraftLatestMetaPath,
  privateDraftFilePath,
  privateDraftVersionPath,
  publishAiDraftToVault,
  readBoundPrivateDraft,
  readPrivateAiDraft,
  readPrivateDraftPointer,
  stripDraftFrontmatter,
  boundDraftVersionPath,
  writePrivateDraftVersion,
  writePrivateDraftLatestPointer,
  withPrivateDraftScope
} from './aiDraft';
import {
  computeStandalonePublishMaterialVersion,
  inspectVaultPublishRecovery,
  recordExclusiveNoteLinked,
  recordExclusiveNoteProof,
  writeVaultPublishIntent,
  writeVaultPublishReceipt
} from './vaultPublishJournal';
import {
  BoundedFramePool,
  defaultFrameScorer,
  serializeAutoFrameMeta,
  type AutoFrameMeta,
  type FrameFeatures
} from './framePool';
import {
  acquireTaskOperationLease,
  enterTaskOperationGate,
  getActiveTaskOperation,
  guardTaskMutationWhileLeased,
  guardTaskMaterialMutationWhileLeased,
  releaseTaskOperationLease,
  runWithTaskOperationLease,
  type TaskOperationLease
} from './taskOperationLease';
import {
  FRAME_BOUND_MATERIAL_PREFIX,
  buildTaskMaterialLedger,
  computeFrameBoundMaterialVersionSync
} from './materialVersion';
import { CommandError, runCommand } from './commands';

const YTDLP_MISSING_MESSAGE = `未安装 yt-dlp：无法直接下载视频。请改用「Web 自动截图」（在课程页播放时定时截屏）、Chrome 扩展（复用本机浏览器登录态），或手动下载视频后用「本地视频拆分」；也可安装 yt-dlp（${desktopSystemLabels(process.platform).ytDlp}）后重试。`;
export type DependencyState = 'ready' | 'missing' | 'error';
export interface DependencyProbe {
  state: DependencyState;
  detail?: string;
}
let ytDlpCache: { probe: DependencyProbe; expires: number } | null = null;
let ytDlpPending: Promise<DependencyProbe> | null = null;
function ytDlpHint(): string {
  return `未安装 yt-dlp（${desktopSystemLabels(process.platform).ytDlp}）`;
}
export async function probeYtDlp(
  options: { fresh?: boolean; run?: typeof runCommand } = {}
): Promise<DependencyProbe> {
  if (!options.fresh && ytDlpCache && ytDlpCache.expires > Date.now()) return ytDlpCache.probe;
  if (ytDlpPending) return ytDlpPending;
  const run = options.run ?? runCommand;
  ytDlpPending = (async () => {
    try {
      await run('yt-dlp', ['--version'], { timeoutMs: 3000 });
      const probe: DependencyProbe = { state: 'ready' };
      ytDlpCache = { probe, expires: Date.now() + 300000 };
      return probe;
    } catch (error) {
      if (error instanceof CommandError && error.kind === 'not_found') {
        const probe: DependencyProbe = { state: 'missing', detail: ytDlpHint() };
        ytDlpCache = { probe, expires: Date.now() + 15000 };
        return probe;
      }
      // Fix #1: timeout / permission / non-zero failures are NOT "present".
      const detail =
        error instanceof CommandError
          ? error.detail
          : error instanceof Error
            ? error.message
            : String(error);
      return { state: 'error', detail: sanitizeUserErrorSummary(detail, 240) };
    }
  })();
  try {
    return await ytDlpPending;
  } finally {
    ytDlpPending = null;
  }
}
export async function isYtDlpMissing(): Promise<boolean> {
  return (await probeYtDlp()).state === 'missing';
}

import {
  DEFAULT_VIDEO_INTERVAL_SECONDS,
  SplitCancelledError,
  asrProviderLabel,
  cutAudioWavChunk,
  isFrameMode,
  localVideoAsrMaxSeconds,
  mergeChunkTranscripts,
  mergePcmWavBuffers,
  normalizeChunkTranscriptSegments,
  normalizeIntervalSeconds,
  patchTask,
  runLocalVideoSplitSafe,
  runPreviewSplit,
  transcribeWavChunked,
  writeAsrChunkWavMetaAtomic,
  writeLocalVideoCoverageSidecar,
  type AsrPartCheckpoint,
  type FrameMode
} from './localSplit';
import { convertToWav16kMono, wavDurationSeconds } from '../transcriber/audioConvert';
import { frameSignature, meanAbsDiff, maxAbsDiff, readPngSize, type FrameSignature } from './png';
import {
  evaluateFrameJump,
  extractFrameStructuralFeatures,
  extractVisualSignature,
  lowMotionCooldownMultiplier,
  nextLowMotionStreak,
  updateRowChangeMemory,
  EMPTY_ROW_CHANGE_MEMORY,
  compareVisualSignatures,
  computeRateAwarePollMs,
  computeSettleReprobeDelayMs,
  computeVideoTimePollMs,
  DEFAULT_VIDEO_TIME_STEP_MS,
  type FrameJumpMetrics,
  type FrameJumpReason,
  type RowChangeMemory,
  type VisualSignature
} from './sceneDetector';
import {
  clampPlaybackRate,
  computeContinuousAudioCoveredEnd,
  mergeTimeRanges,
  normalizeAudioSpeedTo1x,
  remapTranscriptToVideoTimeline,
  shouldSkipRevisitAudio,
  type TimeRange
} from './timelineAudio';
import {
  GapBackfillTracker,
  analyzeTaskCoverage,
  buildBackfillCoverageNote,
  cardsForTask,
  createInitialBackfillStatus,
  evaluateBackfillOutcome,
  isRangeFullyCovered,
  isRealVisualCard,
  targetFromPlan
} from './coverageBackfill';

const MIN_WEB_INTERVAL_SECONDS = 3;
const DEFAULT_WEB_INTERVAL_SECONDS = 10;
const YTDLP_TIMEOUT_MS = 45_000;
const NEAR_DUPLICATE_MEAN = 1.0;
const NEAR_DUPLICATE_MAX = 16;
const AUTO_VISUAL_START: AutoVisualSource = 'web-auto-start';
const AUTO_VISUAL_SAMPLE: AutoVisualSource = 'web-auto-sample';
const AUTO_VISUAL_BACKFILL: AutoVisualSource = 'web-gap-backfill';

export const SCENE_POLL_INTERVAL_MS = 1500;
export const FINAL_CHUNK_GRACE_MS = 200;
export const AUDIO_DRAIN_MIN_TIMEOUT_MS = 60_000;
export const AUDIO_DRAIN_PER_CHUNK_TIMEOUT_MS = 45_000;
export const AUDIO_DRAIN_SLACK_TIMEOUT_MS = 15_000;
export const AUDIO_DRAIN_MAX_TIMEOUT_MS = 15 * 60_000;
export const AUDIO_STOP_TIMEOUT_MS = AUDIO_DRAIN_MIN_TIMEOUT_MS;
export const DISPOSE_DRAIN_TIMEOUT_MS = 5_000;

/**
 * P1-07: cooldown for a pool-aware session. While the pool has room, the
 * dynamic duration/budget cooldown (can reach 25s+) applies. Once the pool is
 * full, only the preset base de-bounce remains so a confirmed incremental
 * frame can enter the scoring replacement path instead of being starved.
 */
export function resolvePoolAwareCooldown(input: {
  poolFull: boolean;
  presetCooldownSeconds: number;
  remainingDurationSeconds: number | null;
  remainingBudgetFrames: number;
  lowMotionStreak: number;
}): number {
  const presetBase = Math.max(0, Number(input.presetCooldownSeconds) || 0);
  if (input.poolFull) return presetBase;
  const dynamic = resolveDynamicCooldown({
    presetCooldownSeconds: presetBase,
    remainingDurationSeconds: input.remainingDurationSeconds,
    remainingBudgetFrames: input.remainingBudgetFrames
  });
  return dynamic * lowMotionCooldownMultiplier(input.lowMotionStreak);
}

/**
 * P1-07: the one reschedulable timer fires at whichever comes first — the
 * ordinary poll or the short reprobe due time.
 */
export function resolveReprobeTimerDelayMs(
  ordinaryPollMs: number,
  shortReprobeDelayMs: number
): number {
  const ordinary =
    typeof ordinaryPollMs === 'number' && Number.isFinite(ordinaryPollMs) && ordinaryPollMs > 0
      ? ordinaryPollMs
      : 1;
  const short =
    typeof shortReprobeDelayMs === 'number' && Number.isFinite(shortReprobeDelayMs)
      ? Math.max(0, shortReprobeDelayMs)
      : 0;
  return Math.max(1, Math.min(ordinary, short));
}

const TRANSPARENT_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

export type CaptureFrameFn = () => Promise<CapturedCourseFrame | null>;

/** Same-video identity used to dedupe interrupted background distill tasks. */
export interface DistillVideoIdentity {
  url: string;
  videoId: string | null;
  mediaKey: string | null;
}

export interface InterruptedWebAutoTask {
  task: DistillTask;
  identity: DistillVideoIdentity;
  pendingAudioChunks: number;
}

export interface ResumeInterruptedWebAutoInput {
  taskId: string;
  reason?: 'interrupted' | 'manual';
}

export type AutoVisualSource = 'web-auto-start' | 'web-auto-sample' | 'web-gap-backfill';

export type CaptureLifecyclePhase =
  | 'idle'
  | 'starting'
  | 'capturing'
  | 'paused'
  | 'awaiting_strategy'
  | 'boundary_pending'
  | 'draining'
  | 'sealed'
  | 'asr'
  | 'cancelling'
  | 'cancelled'
  | 'ready'
  | 'failed'
  | 'suspended';

export interface CaptureLifecycle {
  kind: 'none' | 'foreground' | 'background' | 'offline_asr' | 'split' | 'task';
  taskId: string | null;
  captureSessionId: string | null;
  generation: number;
  phase: CaptureLifecyclePhase;
  boundMedia: {
    mediaKey: string | null;
    videoId: string | null;
    url: string | null;
    title: string | null;
    durationSeconds: number | null;
  } | null;
  acceptingFrames: boolean;
  acceptingAudio: boolean;
  stopReason: string | null;
  tailConfirmed: boolean | null;
  allowedActions: string[];
}

interface VisualProbeState {
  /** Gray probe retained for the next structural comparison. */
  lastGray: Uint8Array | null;
  lastGrayWidth: number;
  lastGrayHeight: number;
  /** One-shot structural/settle reprobe prepared by the previous tick. */
  reprobePending: boolean;
  reprobeDueAtMs: number;
  /** True while the current tick was launched by the short reprobe timer. */
  reprobeInFlight?: boolean;
  /** Card captured on the preceding tick, eligible for in-place settle replacement. */
  reprobeBaseCardId?: string | null;
  reprobeBaseAnchorSeconds?: number | null;
  reprobeBaseClarity?: number;
  reprobeBaseEdges?: number;
  reprobeBaseMediaKey?: string | null;
  reprobeBaseGeneration?: number | null;
  /** Clarity of the last retained frame (reprobe confirmation baseline). */
  lastRetainedClarity?: number;
}

interface FramePoolSessionState {
  pool: BoundedFramePool;
  /** Last dynamic duration (ms) pushed into the pool geometry. */
  syncedDurationMs?: number | null;
}

interface ResumedWebAutoBase {
  task: DistillTask;
  frames: number;
  pendingAudioChunks: number;
  failedAudioChunks: number;
  audioChunkCount: number;
  segmentCount: number;
  cardIds: string[];
  seq: number;
  audioSeconds: number;
  audioChunks: number;
  coveredAudioRanges: TimeRange[];
  capturedTimeline: Array<{ anchorSeconds: number; signature: VisualSignature; cardId?: string }>;
  captureAnchors: number[];
  lastObservedAnchor: number | null;
  lastVisual: VisualSignature | null;
  lastSignature: FrameSignature | null;
  lastDigest: string | null;
  skippedDuplicates: number;
  asrMode: AsrMode;
  asrProvider: AsrProvider;
  frameLimitReached: boolean;
  replacedFrames: number;
  mediaTitle: string | null;
  mediaAuthor: string | null;
  videoId: string | null;
}

/** `VideoDistillServiceImpl.startGapBackfill` 的入参（HTTP 规划调用可省略 captureFrame）。 */
export interface GapBackfillServiceInput {
  taskId: string;
  gapStartSeconds: number;
  gapEndSeconds: number;
  captureFrame?: CaptureFrameFn;
}

interface AsrCheckpointMeta {
  provider: AsrProvider;
  audioIdentity: string;
  configFingerprint: string;
}

interface AsrCheckpointEnvelopeV2 {
  v: 2;
  provider: AsrProvider;
  audioIdentity: string;
  configFingerprint: string;
  checkpoints: AsrPartCheckpoint[];
}

function normalizeNonSecretBaseUrl(raw: string | null | undefined): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    // P1-11: scheme/host are case-insensitive, but HTTP URL paths preserve case.
    return `${parsed.origin.toLowerCase()}${pathname}`;
  } catch {
    // Strip any embedded credentials, query strings, or fragments if URL parsing fails.
    const sanitized = trimmed
      .replace(/\/\/[^@/]+@/, '//')
      .split(/[?#]/)[0]!
      .replace(/\/+$/, '');
    const match = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]+)(\/.*)?$/.exec(sanitized);
    if (match) {
      return `${match[1]!.toLowerCase()}${match[2] ?? ''}`;
    }
    return sanitized;
  }
}

function computeAsrConfigFingerprintValue(parts: {
  provider: string;
  normalizedBase?: string;
  model?: string;
  language?: string;
}): string {
  const provider = parts.provider.trim().toLowerCase();
  const base = normalizeNonSecretBaseUrl(parts.normalizedBase);
  const model = (parts.model ?? '').trim();
  const language = (parts.language ?? '').trim().toLowerCase() || 'auto';
  return crypto
    .createHash('sha256')
    .update(`${provider}\u0000${base}\u0000${model}\u0000${language}`, 'utf8')
    .digest('hex')
    .slice(0, 24);
}

function computeAudioFileIdentity(absPath: string, playbackRate?: number | null): string {
  const stat = fs.statSync(absPath);
  const hash = crypto.createHash('sha256');
  const buf = fs.readFileSync(absPath);
  hash.update(buf);
  const rate =
    typeof playbackRate === 'number' && Number.isFinite(playbackRate) && playbackRate > 0
      ? Math.round(playbackRate * 1000) / 1000
      : 1;
  return `sha256:${hash.digest('hex').slice(0, 24)}:${stat.size}:r${rate}`;
}

function parseTranscriptSegmentPreservingPrecision(
  raw: unknown
): TranscriptSegment | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const s = raw as Record<string, unknown>;
  if (typeof s.time !== 'number' || !Number.isFinite(s.time)) return null;
  if (typeof s.text !== 'string') return null;
  const out: TranscriptSegment = { time: s.time, text: s.text };
  if (typeof s.segmentId === 'string' && s.segmentId) out.segmentId = s.segmentId;
  if (typeof s.timeEstimated === 'boolean') out.timeEstimated = s.timeEstimated;
  if (typeof s.to === 'number' && Number.isFinite(s.to)) out.to = s.to;
  if (
    s.source === 'human' ||
    s.source === 'auto-asr' ||
    s.source === 'translated' ||
    s.source === 'local-whisper' ||
    s.source === 'unknown'
  ) {
    out.source = s.source;
  }
  if (s.precision === 'exact' || s.precision === 'estimated') {
    out.precision = s.precision;
  }
  if (s.fallback_engine === 'local-whisper' || s.fallback_engine === 'macos-speech') {
    out.fallback_engine = s.fallback_engine;
  }
  return out;
}

export function parseAsrPartCheckpoints(
  raw: string | null | undefined,
  expected: AsrCheckpointMeta
): { checkpoints: AsrPartCheckpoint[]; invalidated: boolean } {
  if (typeof raw !== 'string' || !raw.trim()) return { checkpoints: [], invalidated: false };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      // Legacy bare arrays lack audio/config fingerprints — never reuse across engines/configs.
      return { checkpoints: [], invalidated: true };
    }
    const env = parsed as Record<string, unknown>;
    if (
      env.v !== 2 ||
      env.provider !== expected.provider ||
      env.audioIdentity !== expected.audioIdentity ||
      env.configFingerprint !== expected.configFingerprint ||
      !Array.isArray(env.checkpoints)
    ) {
      return { checkpoints: [], invalidated: true };
    }
    const out: AsrPartCheckpoint[] = [];
    for (const item of env.checkpoints) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.key !== 'string' || !rec.key) continue;
      if (typeof rec.parentIndex !== 'number' || !Number.isFinite(rec.parentIndex)) continue;
      if (typeof rec.startSec !== 'number' || !Number.isFinite(rec.startSec)) continue;
      if (typeof rec.endSec !== 'number' || !Number.isFinite(rec.endSec)) continue;
      if (rec.endSec < rec.startSec) continue;
      if (rec.status !== 'ok' && rec.status !== 'failed') continue;
      const rawSegments = Array.isArray(rec.segments) ? rec.segments : [];
      const segments: TranscriptSegment[] = [];
      for (const seg of rawSegments) {
        const parsedSeg = parseTranscriptSegmentPreservingPrecision(seg);
        if (parsedSeg) segments.push(parsedSeg);
      }
      out.push({
        key: rec.key,
        parentIndex: Math.floor(rec.parentIndex),
        startSec: rec.startSec,
        endSec: rec.endSec,
        status: rec.status,
        segments,
        error: typeof rec.error === 'string' ? rec.error : null,
        ...(typeof rec.timedOut === 'boolean' ? { timedOut: rec.timedOut } : {}),
        ...(typeof rec.errorKind === 'string'
          ? { errorKind: rec.errorKind as AsrPartCheckpoint['errorKind'] }
          : {}),
        ...(Array.isArray(rec.attempts)
          ? { attempts: rec.attempts as AsrPartCheckpoint['attempts'] }
          : {}),
        ...(typeof rec.chunkDurationSeconds === 'number' &&
        Number.isFinite(rec.chunkDurationSeconds)
          ? { chunkDurationSeconds: rec.chunkDurationSeconds }
          : {}),
        ...(rec.fallbackEngine === 'local-whisper' || rec.fallbackEngine === 'macos-speech'
          ? { fallbackEngine: rec.fallbackEngine }
          : {})
      });
    }
    return { checkpoints: out, invalidated: false };
  } catch {
    return { checkpoints: [], invalidated: true };
  }
}

export function serializeAsrPartCheckpoints(
  checkpoints: ReadonlyArray<AsrPartCheckpoint> | undefined,
  meta: AsrCheckpointMeta
): string | undefined {
  if (!checkpoints || checkpoints.length === 0) return undefined;
  const shouldPersist =
    checkpoints.length > 1 ||
    checkpoints.some((cp) => cp.status === 'ok' || cp.timedOut === true);
  if (!shouldPersist) return undefined;
  const envelope: AsrCheckpointEnvelopeV2 = {
    v: 2,
    provider: meta.provider,
    audioIdentity: meta.audioIdentity,
    configFingerprint: meta.configFingerprint,
    checkpoints: [...checkpoints]
  };
  return JSON.stringify(envelope);
}

export interface VideoDistillServiceOptions {
  /** Polling cadence for scene/hybrid frame-jump detection (default 1500ms). */
  scenePollMs?: number;
  /** Hard time budget for draining the audio transcription queue on stop (default: dynamic). */
  audioStopTimeoutMs?: number;
  /** Hybrid heartbeat gap in playback seconds (default 45s). */
  maxHeartbeatSeconds?: number;
  /** Settings-driven default for background distill ASR execution mode. */
  getDefaultAsrMode?: () => AsrMode;
  /** Settings-driven ASR provider locked onto a task when it is queued (A08). */
  getDefaultAsrProvider?: () => AsrProvider;
  /** Settings-driven default audio-capture intent used for legacy task fallback. */
  getDefaultCaptureAudio?: () => boolean;
  /** Reflects settings.distill.autoFinalizeOnLessonSwitch (B03). */
  getAutoFinalizeOnLessonSwitch?: () => boolean;
  /** Settings-driven default interval for auto_capture (seconds). */
  getDefaultIntervalSeconds?: () => number;
  /** Settings-driven default detection mode when caller omits detectionMode (production wiring). */
  getDefaultDetectionMode?: () => WebDistillDetectionMode;
  /** Settings-driven default max frames (0 = unlimited). */
  getDefaultMaxFrames?: () => number | undefined;
  /** Test-clock override; production defaults to computeRateAwarePollMs. */
  getPollIntervalMs?: (basePollMs: number, playbackRate: number) => number;
  /** Live unsaved lesson-note refs for the pool eviction guard (main-process registry). */
  getActiveCardNoteRefs?: (cardId: string) => string[];
  /** Optional app-level AI pre-organize callback (configured via Settings → AI 模型与蒸馏). */
  generateAiDraft?: (
    task: DistillTask,
    options?: {
      strictPackBinding?: boolean;
      packIdOverride?: string | null;
      generationSeq?: number;
      deferLatestPointer?: boolean;
    }
  ) => Promise<AiDraftResult>;
  /** Grace window for a late `final: true` audio chunk after stop (default 200ms). */
  finalChunkGraceMs?: number;
  /** Bounded wait for in-flight writes during dispose() (default 5s). */
  disposeDrainTimeoutMs?: number;
  /** Graceful window-close / quit tail flush budget (default 4.5s). */
  windowCloseDrainTimeoutMs?: number;
  /** Optional ffmpeg binary/path for offline atempo normalization (test seam). */
  ffmpegBin?: string;
  /** Resolves the current Vault root for local-video hosting; omitted when no Vault exists. */
  getVaultRoot?: () => string | null;
  /** Moves a verified original video into the OS trash (desktop.trashItem / shell.trashItem). */
  trashFile?: (absPath: string) => Promise<void>;
  /** Non-secret ASR execution config parts used to fingerprint resumable checkpoints. */
  getAsrConfigFingerprint?: (provider: AsrProvider) => {
    provider: AsrProvider;
    normalizedBase?: string;
    model?: string;
    language?: string;
  };
  /** Unified foreground confirmed-boundary hook (e.g. workbench UI & audio_only sessions). */
  onConfirmedBoundary?: (event: {
    taskId: string;
    captureSessionId: string;
    reason: string;
    isBackground: boolean;
    cutoffAnchorSeconds: number | null;
  }) => void;
  /** Optional hook when a foreground `auto_capture` pre-sample hits its target window or EOF. */
  onPreSampleBoundary?: (event: {
    taskId: string;
    captureSessionId: string;
    reason: string;
    capturedSeconds: number | null;
  }) => void;
  /** Optional shared user-seek intent tracker across poll, controller, and frame capture (P2-01). */
  userSeekTracker?: SharedUserSeekTracker;
  /** Optional hook invoked by `continuePreSample` for `auto_capture` tasks to seek 0s & start formal capture. */
  continueForegroundPreSample?: (input: {
    taskId: string;
    task: DistillTask;
    strategy: PreSampleStrategy;
  }) => Promise<DistillTaskActionResult>;
  /**
   * Optional one-way local fallback selector (Issue #34). Called ONLY when
   * `openai-api` fails deterministically with timeout / HTTP 5xx after bisection.
   */
  resolveLocalFallbackProvider?: () => AsrProvider | null;
}

export interface AppendSupplementalFrameInput {
  taskId: string;
  jpeg: Buffer;
  anchorSeconds: number;
  mediaIdentity?: Partial<MediaIdentity> | null;
  note?: string;
}

export interface AppendSupplementalFrameResult {
  ok: boolean;
  code?: string;
  error?: string;
  cardId?: string;
  taskId?: string;
  packId?: string | null;
  anchorSeconds?: number;
  frameCount?: number;
}

export interface FinalizePreSampleResult {
  ok: boolean;
  taskId: string | null;
  awaitingStrategy: boolean;
  transcriptReady: boolean;
  transcriptError: string | null;
  frameCount: number;
}

export interface LocalVideoSplitParams {
  contentProfile: DistillContentPresetId | undefined;
  contentUseAdvanced: boolean;
  frameMode: FrameMode;
  detectionMode?: WebDistillDetectionMode;
  sensitivity?: SceneSensitivity;
  intervalSeconds: number;
  presetApplied: boolean;
}

function isSceneSensitivityValue(value: unknown): value is SceneSensitivity {
  return value === 'low' || value === 'medium' || value === 'high';
}

/**
 * Resolve local-video and download-url split parameters so the selected
 * six-scene content profile owns detection mode, sensitivity, and interval
 * unless `contentUseAdvanced === true` (or no profile is selected).
 */
export function resolveLocalVideoSplitParams(input: {
  contentProfile?: DistillContentPresetId | null;
  contentUseAdvanced?: boolean;
  frameMode?: unknown;
  detectionMode?: unknown;
  sensitivity?: unknown;
  intervalSeconds?: unknown;
}): LocalVideoSplitParams {
  const profile = isDistillContentPresetId(input.contentProfile) ? input.contentProfile : undefined;
  const useAdvanced = input.contentUseAdvanced === true;
  const explicitDetection = isFrameMode(input.detectionMode) ? input.detectionMode : null;
  const explicitFrameMode = isFrameMode(input.frameMode) ? input.frameMode : null;
  const explicitMode = explicitDetection ?? explicitFrameMode;
  const explicitSensitivity = isSceneSensitivityValue(input.sensitivity)
    ? input.sensitivity
    : undefined;
  const rawInterval =
    typeof input.intervalSeconds === 'number'
      ? input.intervalSeconds
      : typeof input.intervalSeconds === 'string' && input.intervalSeconds.trim() !== ''
        ? Number(input.intervalSeconds)
        : Number.NaN;
  const hasExplicitInterval = Number.isFinite(rawInterval) && rawInterval > 0;
  const preset = profile
    ? resolveEffectiveDistillParams(
        profile,
        { useAdvanced },
        {
          ...(useAdvanced && explicitMode ? { detectionMode: explicitMode } : {}),
          ...(useAdvanced && explicitSensitivity ? { sensitivity: explicitSensitivity } : {}),
          ...(useAdvanced && hasExplicitInterval ? { intervalSeconds: rawInterval } : {})
        }
      )
    : null;
  const presetMode: FrameMode =
    preset?.detectionMode === 'scene'
      ? 'scene'
      : preset?.detectionMode === 'interval'
        ? 'interval'
        : 'hybrid';
  if (profile && !useAdvanced) {
    return {
      contentProfile: profile,
      contentUseAdvanced: false,
      frameMode: presetMode,
      ...(preset && preset.detectionMode !== 'audio_only'
        ? { detectionMode: preset.detectionMode }
        : {}),
      ...(preset ? { sensitivity: preset.sensitivity } : {}),
      intervalSeconds: preset?.intervalSeconds ?? DEFAULT_VIDEO_INTERVAL_SECONDS,
      presetApplied: true
    };
  }
  return {
    contentProfile: profile,
    contentUseAdvanced: useAdvanced,
    frameMode: explicitMode ?? presetMode,
    ...(explicitMode
      ? { detectionMode: explicitMode }
      : preset && preset.detectionMode !== 'audio_only'
        ? { detectionMode: preset.detectionMode }
        : {}),
    ...(explicitSensitivity
      ? { sensitivity: explicitSensitivity }
      : preset
        ? { sensitivity: preset.sensitivity }
        : {}),
    intervalSeconds: hasExplicitInterval
      ? normalizeIntervalSeconds(
          rawInterval,
          preset?.intervalSeconds ?? DEFAULT_VIDEO_INTERVAL_SECONDS,
          1
        )
      : preset
        ? preset.intervalSeconds
        : DEFAULT_VIDEO_INTERVAL_SECONDS,
    presetApplied: Boolean(preset)
  };
}

/** Backward-compatible alias for injected video-distill dependencies. */
export type VideoDistillContext = VideoDistillServiceOptions;

/**
 * P1-2: explicit drain outcome. `pendingChunks` is the number of chunks still
 * unfinished when the wait returned; `timedOut` is true whenever that is > 0.
 */
export interface AudioDrainStatus {
  drained: boolean;
  timedOut: boolean;
  pendingChunks: number;
}

interface PendingMediaSwitchState {
  mediaKey: string | null;
  durationSeconds: number | null;
  anchorSeconds: number | null;
  title: string | null;
  author: string | null;
  singleVideoUrl: string | null;
  reason: 'media_key' | 'duration_jump';
  observedAt: number;
}

interface AutoCaptureSession {
  contentProfile?: DistillContentPresetId;
  useAdvanced?: boolean;
  /** Resolved frame retention policy (`unlimited` by default unless explicit maxFrames > 0). */
  framePolicy: FramePolicy;
  /** Effective manual-frame count tracked separately from auto frames. */
  manualFrames?: number;
  /** Optional explicit verification flag from Douyin title attribution (Stage 1A hook). */
  mediaTitleVerified?: boolean | null;
  /** Optional owner video id for verified title attribution (Stage 1A hook). */
  mediaTitleOwnerId?: string | null;
  /** True when DOM video id conflicts with canonical page video id (Stage 1A hook). */
  mediaIdentityConflict?: boolean | null;
  /** Shared single-video boundary tracking state. */
  sawPlayingOrProgress?: boolean;
  maxObservedAnchor?: number | null;
  endedArmed?: boolean;
  pendingUserSeek?: boolean;
  boundaryQuarantined?: boolean;
  boundaryQuarantineReason?: string | null;
  audioQuarantined?: boolean;
  audioQuarantineEpoch?: number;
  writesFrozen?: boolean;
  frozenCutoffAnchorSeconds?: number | null;
  frozenTailDeadlineAt?: number | null;
  tailWindowOpen?: boolean;
  tailWindowDeadlineAt?: number | null;
  acceptingFrames?: boolean;
  stopReason?: string | null;
  tailConfirmed?: boolean | null;
  finalizePromise?: Promise<{ ok: boolean; stoppedTaskId: string | null }> | null;
  taskId: string;
  /** P0-3: durable id shared with the renderer so backfill chunkSeq never collides with a prior session. */
  captureSessionId: string;
  /** P1-2: strictly monotonic generation per task; stale finalizers must never patch a newer session. */
  generation: number;
  day: string;
  title: string;
  subject: string;
  course: string;
  lesson: string;
  url: string;
  mediaKey: string | null;
  mediaTitle: string | null;
  mediaAuthor: string | null;
  videoId: string | null;
  mediaSrc: string | null;
  singleVideoUrl: string | null;
  platform: string | null;
  isFeedEntry: boolean;
  pageUrl: string | null;
  observedDurationSeconds: number | null;
  lastObservedAnchor: number | null;
  lastObservedPaused: boolean;
  lastObservedEnded: boolean;
  pendingMediaSwitch: PendingMediaSwitchState | null;
  awaitingMediaOwner: boolean;
  effectiveMaxFrames: number;
  backfillFrameBudget: number | null;
  lowMotionStreak: number;
  slidingWindowSkips: number;
  captureAnchors: number[];
  intervalSeconds: number;
  detectionMode: WebDistillDetectionMode;
  sensitivity: SceneSensitivity;
  captureAudio: boolean;
  autoFinalizeOnLessonSwitch: boolean;
  asrMode: AsrMode;
  asrProvider: AsrProvider;
  pendingAudioChunks: number;
  failedAudioChunks: number;
  audioChunkCount: number;
  frameLimitReached: boolean;
  nullFrames: number;
  allowViewportFallback: boolean;
  captureFrame: CaptureFrameFn;
  timer: NodeJS.Timeout;
  /** Base polling cadence for this session (preset/interval/scene). */
  pollMs?: number;
  startedAt: string;
  lastCaptureAt: string | null;
  capturedFrames: number;
  skippedDuplicates: number;
  droppedAfterCap: number;
  sceneJumps: number;
  seekJumps: number;
  seekForwards: number;
  seekBackwards: number;
  revisitSkips: number;
  skippedAudioRevisits: number;
  heartbeats: number;
  seq: number;
  lastDigest: string | null;
  lastSignature: FrameSignature | null;
  lastVisual: VisualSignature | null;
  /** Recent three-probe row-change history (danmaku / high subtitle rows). */
  rowChangeMemory: RowChangeMemory;
  capturedTimeline: Array<{ anchorSeconds: number; signature: VisualSignature; cardId?: string }>;
  lastFrame: CapturedCourseFrame | null;
  lastDurationSeconds: number | null;
  lastCaptureSource: CaptureSourceKind | null;
  lastCheckedAnchor: number | null;
  lastCheckWallMs: number | null;
  lastCaptureAnchor: number | null;
  /** Detached visual comparison & animated-card settle reprobe state (always present for visual sessions). */
  visualProbe: VisualProbeState | null;
  /** Item 284 bounded pool state; ONLY created when framePolicy.kind === 'bounded'. */
  framePool: FramePoolSessionState | null;
  replacedFrames: number;
  poolProbeSkips: number;
  lastPlaybackRate: number;
  audioSeconds: number;
  audioChunks: number;
  transcribedSegments: number;
  coveredAudioRanges: TimeRange[];
  audioQueue: Promise<void>;
  audioPending: number;
  audioClosed: boolean;
  /** True once a `final: true` tail chunk closed the reception window (R2). */
  finalChunkReceived: boolean;
  /** Reception window gate: false while a stop/lesson-switch may still get a final chunk. */
  receptionClosed: boolean;
  stopRequestedAt: number | null;
  lastChunkAt: number | null;
  receptionWaiters: Array<() => void>;
  /** `chunkSeq` values already accepted — duplicate flushes are acked without re-processing. */
  seenChunkSeq: Set<number>;
  /** Content fingerprint per accepted chunkSeq so a reload can never reuse an old seq ACK. */
  acceptedChunkFingerprints: Map<number, AcceptedChunkFingerprint>;
  /** Fingerprints from earlier renderer generations; only exact replays may ACK. */
  supersededChunkFingerprints: Map<number, AcceptedChunkFingerprint[]>;
  /** Persisted chunks whose background transcription has not finished yet. */
  pendingChunks: Map<string, PendingAudioChunk>;
  /** Chunks currently inside processAudioChunk (started but not finished). */
  inFlightChunks: Set<PendingAudioChunk>;
  drainTimedOut: boolean;
  tailUnconfirmedWarning?: string | null;
  awaitingLessonOwner: boolean;
  pendingLessonUrl: string | null;
  cardIds: string[];
  inFlight: boolean;
  stopped: boolean;
  finalized: boolean;
  /** Non-null when this session is a targeted gap-backfill of an existing task. */
  backfillTarget: GapBackfillTracker | null;
  /** True when owned by the isolated hidden background prepare runner (never touches `this.session`). */
  isBackground?: boolean;
  /** Lightweight pre-sample session state (never writes formal cards/chunks/pack). */
  preSample?: boolean;
  preSampleTargetSeconds?: number;
  preSampleShortFull?: boolean;
  preSampleFrames?: Array<{ timeSeconds: number; buffer: Buffer }>;
  preSampleAudioChunks?: Array<{
    wav: Buffer;
    startSeconds: number;
    endSeconds: number;
    durationSeconds: number;
    chunkSeq: number | null;
  }>;
  preSampleAudioBytes?: number;
  preSampleAudioSeconds?: number;
  preSampleLastDigest?: string | null;
  preSampleCapturedSeconds?: number;
  preSampleFinalizePromise?: Promise<FinalizePreSampleResult> | null;
  preSampleFinalized?: boolean;
  backfillLease?: TaskOperationLease;
  /** Session-start counters so backfill sessions know whether anything NEW was captured. */
  baseFrames: number;
  baseAudioChunkCount: number;
  /** True when this session adopted an interrupted task and its persisted material. */
  resumedFromInterruption: boolean;
  /** Persisted replacement baseline at adoption (P1-01 new-vs-history diff). */
  baseReplacedFrames: number;
  /** Astra #02-09: B03 pause while auto-finalize is off; flips false on return. */
  suspendedForLessonSwitch: boolean;
  suspendedAt: number | null;
  /** Astra #02-08: renderer reload invalidated this session's tail-confirmation window. */
  rendererReloadedAt: number | null;
  /** Final flush ids accepted before a reload; they can never close a new window. */
  acceptedFinalFlushIds: Set<string>;
  staleFinalFlushIds: Set<string>;
  /** Flush requests issued for a specific renderer generation (generation per id). */
  pendingFinalFlushIds: Map<string, number>;
  /** Monotonic renderer generation inside this capture session (chunkSeq namespace). */
  rendererGeneration: number;
  /** Coverage ranges before this backfill started, used to prove new valid audio landed. */
  backfillCoveredBefore?: CoverageRange[];
}

interface AcceptedChunkFingerprint {
  videoStartSeconds: number;
  videoEndSeconds: number;
  durationSeconds: number;
  playbackRate: number;
  wavSha256: string | null;
  final: boolean;
}

interface PendingAudioChunk {
  key: string;
  chunkSeq: number | null;
  wav: Buffer;
  durationSeconds: number;
  windowEndSeconds: number;
  videoStartSeconds: number;
  videoEndSeconds: number;
  videoSpanSeconds: number;
  playbackRate: number;
  splitReason?: DistillAudioSplitReason;
  /** Card created/updated synchronously by the fast persistence path. */
  cardId: string;
  /** Store-relative audio path persisted synchronously by the fast path. */
  audioRelative: string;
  /** Task-owned `task_audio_chunks` row id (N02 / A05). */
  chunkRowId: string | null;
  /** True when a drain timeout already counted this chunk as failed/pending. */
  timeoutMarked?: boolean;
  /** Background transcription outcome (used for the opportunistic ACK). */
  transcribed: boolean;
  transcribedSegments: number;
  asrFailed: boolean;
  completion: Promise<void>;
  resolveCompletion: () => void;
}

interface ExtensionRateSegmentMeta {
  audioStart: number;
  audioEnd: number;
  videoStart: number;
  videoEnd?: number;
  playbackRate: number;
  paused?: boolean;
}

interface AudioChunkMetaRecord {
  version: 1;
  taskId: string;
  cardId: string;
  sessionId?: string;
  captureKind?: 'web_distill' | 'manual';
  playbackRate: number;
  rawDurationSeconds: number;
  videoStartSeconds: number;
  videoEndSeconds: number;
  normalized: boolean;
  /** True after offline ASR normalized a temp 1.0x copy without overwriting the on-disk WAV. */
  asrNormalizedTo1x?: boolean;
  rateSegments?: ExtensionRateSegmentMeta[];
  /** Local privacy marker: this audio may never be routed to a remote ASR engine. */
  asrProvider?: AsrProvider;
  asrLocalOnly?: boolean;
  /** True for task-scoped full source WAV assets kept solely for re-cutting chunk retries. */
  fullSource?: boolean;
}

function isFullSourceWavRel(rel: string): boolean {
  return /(?:^|[-/])asr-full(?:\.[^./]+)?$/i.test(rel.trim());
}

/**
 * Astra R1/R2 P0-1: decides whether an unowned (`taskId == null`) extension
 * audio card can be safely and unambiguously bound to `task`.
 * - Explicit proof: sidecar `sessionId` matches `task.sessionId`.
 * - Legacy pre-v0.7.6 proof: sole active task on `(day, canonicalUrl)`, task is
 *   extension/web_distill/legacy manual_notes without non-extension source, card
 *   is explicitly on `track === 'distill'` (manual track never auto-claimed just
 *   because `audioOnly` is true), has no conflicting sessionId or explicit
 *   `manual` captureKind, and was created AT OR BEFORE `task.createdAt` (no
 *   positive post-creation grace window so newer recordings are never stolen).
 */
function isUnambiguousLegacyExtensionAudioCard(
  task: DistillTask,
  card: CardWithMeta,
  sidecar: AudioChunkMetaRecord | null,
  sameLessonActiveCount: number
): boolean {
  if (task.status === 'cancelled' || !task.sourceUrl) return false;
  if (card.archived === true || card.taskId || card.source !== 'extension' || !card.audio) {
    return false;
  }
  if (card.day !== task.day) return false;
  if (!isSameLessonUrl(card.courseUrl, task.sourceUrl)) return false;
  // Astra R3/R4 P0-1: standalone manual recordings MUST be rejected using BOTH
  // sidecar metadata AND DB track flag BEFORE any sessionId check!
  if (sidecar?.captureKind === 'manual' || card.track === 'manual') return false;
  // Explicit session proof works even when multiple tasks exist on the same lesson.
  if (sidecar?.sessionId) {
    return Boolean(task.sessionId && sidecar.sessionId === task.sessionId);
  }
  // Legacy recovery requires the task to be the sole active task on (day, url).
  if (sameLessonActiveCount > 1) return false;
  const taskEligible =
    task.source === 'extension' ||
    task.kind === 'web_distill' ||
    (task.kind === 'manual_notes' && !task.source);
  if (!taskEligible) return false;
  if (card.track !== 'distill') return false;
  // Guard strictly against stealing any card created after task A was already promoted.
  const taskMs = Date.parse(task.createdAt);
  const cardMs = Date.parse(card.created);
  if (!Number.isFinite(taskMs) || !Number.isFinite(cardMs) || cardMs > taskMs) {
    return false;
  }
  return true;
}

function isCaptionOnlyTranscriptSource(source: string | null | undefined): boolean {
  if (typeof source !== 'string') return false;
  return /^captions(?:[-_\s:]|$)/i.test(source.trim());
}

function dayEpochNumber(day: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day.trim());
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(ms) ? Math.floor(ms / 86_400_000) : null;
}

function isSameOrAdjacentDay(dayA: string, dayB: string): boolean {
  if (!dayA || !dayB) return true;
  if (dayA === dayB) return true;
  const a = dayEpochNumber(dayA);
  const b = dayEpochNumber(dayB);
  if (a === null || b === null) return false;
  return Math.abs(a - b) <= 1;
}

function extensionRateSegmentsAreContinuous(
  rateSegments: ReadonlyArray<ExtensionRateSegmentMeta>
): boolean {
  if (rateSegments.length <= 1) return true;
  for (let i = 1; i < rateSegments.length; i += 1) {
    const prev = rateSegments[i - 1]!;
    const next = rateSegments[i]!;
    const prevEnd =
      typeof prev.videoEnd === 'number' && Number.isFinite(prev.videoEnd)
        ? prev.videoEnd
        : prev.paused === true
          ? prev.videoStart
          : prev.videoStart + Math.max(0, prev.audioEnd - prev.audioStart) * prev.playbackRate;
    if (Math.abs(next.videoStart - prevEnd) > 0.75) return false;
  }
  return true;
}

/**
 * Returns the constant playback rate and video start when `rateSegments`
 * describes a single continuous, unpaused, non-1x segment covering the whole
 * recording with no seek jump; otherwise returns null so variable-rate
 * recordings keep segment-by-segment timestamp mapping.
 */
function uniformConstantRateFromSegments(
  meta: AudioChunkMetaRecord | null
): { playbackRate: number; videoStart: number } | null {
  const segs = meta?.rateSegments;
  if (!segs || segs.length !== 1) return null;
  const seg = segs[0]!;
  if (seg.paused === true) return null;
  if (!Number.isFinite(seg.playbackRate) || seg.playbackRate <= 0) return null;
  const playbackRate = clampPlaybackRate(seg.playbackRate);
  if (Math.abs(playbackRate - 1) <= 0.05) return null;
  if (!Number.isFinite(seg.audioStart) || !Number.isFinite(seg.audioEnd)) return null;
  if (seg.audioStart > 0.5) return null;
  const segAudioDuration = seg.audioEnd - seg.audioStart;
  if (segAudioDuration <= 0) return null;
  const rawDuration = meta?.rawDurationSeconds ?? 0;
  if (Number.isFinite(rawDuration) && rawDuration > 0) {
    const durationTolerance = Math.max(0.75, rawDuration * 0.1);
    if (
      Math.abs(segAudioDuration - rawDuration) > durationTolerance ||
      seg.audioEnd < rawDuration - durationTolerance
    ) {
      return null;
    }
  }
  if (typeof seg.videoEnd === 'number' && Number.isFinite(seg.videoEnd)) {
    const videoSpan = seg.videoEnd - seg.videoStart;
    if (videoSpan < 0) return null;
    const expectedVideoSpan = segAudioDuration * playbackRate;
    if (Math.abs(videoSpan - expectedVideoSpan) > Math.max(1.5, expectedVideoSpan * 0.25 + 0.75)) {
      return null;
    }
  }
  return { playbackRate, videoStart: Math.max(0, seg.videoStart) };
}

function mapAudioTimeThroughRateSegments(
  audioSeconds: number,
  rateSegments: ReadonlyArray<ExtensionRateSegmentMeta>
): number | null {
  if (!Number.isFinite(audioSeconds) || rateSegments.length === 0) return null;
  const t = Math.max(0, audioSeconds);
  let chosen = rateSegments[0]!;
  for (const seg of rateSegments) {
    if (seg.audioStart <= t) chosen = seg;
  }
  if (chosen.paused === true) {
    return Math.max(0, roundTo2(chosen.videoStart));
  }
  const clamped = Math.min(Math.max(t, chosen.audioStart), chosen.audioEnd);
  const localDelta = Math.max(0, clamped - chosen.audioStart);
  const mapped = chosen.videoStart + localDelta * chosen.playbackRate;
  const bounded =
    typeof chosen.videoEnd === 'number' && Number.isFinite(chosen.videoEnd)
      ? Math.min(chosen.videoEnd, Math.max(chosen.videoStart, mapped))
      : mapped;
  return Math.max(0, roundTo2(bounded));
}

function inferProviderFromSourceText(
  sourceText: string | null | undefined,
  fallback: AsrProvider
): AsrProvider {
  const lower = (sourceText ?? '').toLowerCase();
  if (lower.includes('openai')) return 'openai-api';
  if (lower.includes('macos-speech') || lower.includes('speechanalyzer')) return 'macos-speech';
  if (lower.includes('whisper')) return 'local-whisper';
  return fallback;
}

export interface PromoteManualSessionInputV07 extends PromoteManualSessionInput {
  /** Explicit cards to promote (E11) — never mixes other manual cards from the same day. */
  cardIds?: string[];
  /** Explicit capture session identifier (E11). */
  sessionId?: string;
}

export interface PromoteManualSessionResultV071 extends DistillTaskActionResult {
  /** Every additional (day, lesson) task created/reopened by the same promote call (E11). */
  extraTasks?: DistillTask[];
  /** Explicit card IDs that no longer exist in the store. */
  missingCardIds?: string[];
  /** Cards owned by another task (never stolen; excluded from ownership writes). */
  rejectedCardIds?: string[];
}

export function remapSegmentsPreservingFlags(
  segments: ReadonlyArray<TranscriptSegment>,
  meta: { playbackRate: number; normalizedTo1x: boolean }
): TranscriptSegment[] {
  const cleaned = segments.filter(
    (segment) => typeof segment.text === 'string' && segment.text.trim().length > 0
  );
  const remapped = remapTranscriptToVideoTimeline(cleaned, meta);
  return remapped.map((segment, index) => {
    const source = cleaned[index];
    const next: TranscriptSegment = { time: segment.time, text: segment.text };
    if (source?.timeEstimated === true) next.timeEstimated = true;
    if (typeof source?.segmentId === 'string' && source.segmentId)
      next.segmentId = source.segmentId;
    if (typeof source?.to === 'number' && Number.isFinite(source.to)) {
      next.to = Math.max(next.time, round2(source.to * (meta.normalizedTo1x ? 1 : meta.playbackRate)));
    }
    if (source?.source) next.source = source.source;
    if (source?.precision) next.precision = source.precision;
    if (source?.fallback_engine === 'local-whisper' || source?.fallback_engine === 'macos-speech') {
      next.fallback_engine = source.fallback_engine;
    }
    return next;
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function parseAsrProvider(value: unknown): AsrProvider | null {
  return value === 'local-whisper' || value === 'macos-speech' || value === 'openai-api'
    ? value
    : null;
}

export type CardAsrOwnership = 'standalone' | 'task' | 'unknown';

/** Immutable snapshot bound to a successful single-card retry authorization. */
export interface CardAudioRetryBinding {
  day: string;
  cardId: string;
  taskId: string | null;
  canonicalAudioPath: string;
  audioVersion: string | null;
  course: string;
  courseUrl: string;
}

export interface CardAsrRetryResolution {
  ok: boolean;
  ownership: CardAsrOwnership;
  provider: AsrProvider | null;
  taskId?: string | null;
  error?: string;
  reason?: string;
  /** Present on successful resolutions; bound to the exact card/audio snapshot read once. */
  binding?: CardAudioRetryBinding;
}

function localAsrProviderFor(value: unknown): AsrProvider | null {
  const provider = parseAsrProvider(value);
  return provider && provider !== 'openai-api' ? provider : null;
}

/**
 * Astra #06 P0-01: closes the privacy route for cards owned by a local ASR
 * task. Fail-closed when the card/task ownership could not be proven:
 * - `standalone`: independently verified manual note (no task/chunk owner).
 * - `task`: bound to an existing task with a known ASR lock.
 * - `unknown`: missing task, query failure, conflicting owners/locks, or
 *   service unavailable — must never silently fall back to a global remote
 *   engine such as `openai-api`.
 */
export type LocalTaskAsrPrivacyResult =
  { ok: true; provider: AsrProvider | null } | { ok: false; error: string; provider: AsrProvider };

export function enforceLocalTaskAsrPrivacy(input: {
  taskAsrProvider?: string | null;
  requestedProvider?: AsrProvider | null;
  allowRemoteOverride?: boolean;
  ownership?: CardAsrOwnership;
  lockOk?: boolean;
  lockError?: string | null;
}): LocalTaskAsrPrivacyResult {
  const locked = parseAsrProvider(input.taskAsrProvider);
  const requested = parseAsrProvider(input.requestedProvider);
  const ownershipProvided = input.ownership !== undefined;
  const ownership: CardAsrOwnership = input.ownership ?? 'unknown';
  const localFallback: AsrProvider =
    localAsrProviderFor(locked) ?? localAsrProviderFor(requested) ?? 'local-whisper';
  if (input.lockOk === false) {
    return {
      ok: false,
      error:
        (typeof input.lockError === 'string' && input.lockError.trim()) ||
        '无法确认卡片的任务归属与 ASR 锁，已拒绝回落到全局远程引擎',
      provider: localFallback
    };
  }
  // A known local lock can always be enforced safely — even for legacy
  // callers that only pass `taskAsrProvider`.
  if (locked && locked !== 'openai-api') {
    return { ok: true, provider: locked };
  }
  if (ownershipProvided && ownership === 'unknown') {
    return {
      ok: false,
      error:
        (typeof input.lockError === 'string' && input.lockError.trim()) ||
        '无法确认卡片的任务归属与 ASR 锁，已拒绝回落到全局远程引擎',
      provider: localFallback
    };
  }
  if (ownershipProvided && ownership === 'standalone') {
    // A proven independent manual note may use the caller's explicit provider
    // (or the normal default when no provider is forced).
    return { ok: true, provider: requested };
  }
  if (locked === 'openai-api') {
    // An explicit `openai-api` task lock is itself the user's authorisation.
    // A caller may still explicitly downgrade to a local requested engine.
    const effective = requested ?? locked;
    return { ok: true, provider: effective };
  }
  if (requested && requested !== 'openai-api') {
    return { ok: true, provider: requested };
  }
  if (requested === 'openai-api') {
    if (input.allowRemoteOverride === true) return { ok: true, provider: 'openai-api' };
    return {
      ok: false,
      error: '缺少可核验的远程 ASR 任务授权，已拒绝隐式使用远程引擎',
      provider: localFallback
    };
  }
  return {
    ok: false,
    error: '任务未记录可识别的 ASR 引擎，已按 fail-closed 拒绝回落到全局默认',
    provider: localFallback
  };
}

function parseHttpUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

function nonEmpty(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function nonEmptyId(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => (typeof entry === 'string' ? entry.trim() : '')).filter(Boolean);
}

function positiveNumber(value: unknown): number | null {
  const numeric =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
}

function roundTo2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function isExtensionWebDistillPromote(input: { source?: unknown; kind?: unknown }): boolean {
  return nonEmpty(input?.source) === 'extension' && nonEmpty(input?.kind) === 'web_distill';
}

export function mergePromoteCardIds(input: PromoteManualSessionInputV07): string[] {
  const auto =
    input?.autoCapture && typeof input.autoCapture === 'object' && !Array.isArray(input.autoCapture)
      ? (input.autoCapture as Record<string, unknown>)
      : {};
  const ids = [
    ...stringList(input?.cardIds),
    ...stringList(input?.audioCardIds),
    ...(nonEmpty(input?.audioCardId) ? [nonEmpty(input?.audioCardId)] : []),
    ...stringList(auto.cardIds),
    ...stringList(auto.audioCardIds),
    ...(nonEmpty(auto.audioCardId) ? [nonEmpty(auto.audioCardId)] : [])
  ];
  return Array.from(new Set(ids));
}

function resolveStoreAudioRel(
  ctx: PluginKernelContext,
  rawPath: string | null | undefined
): { rel: string; abs: string; exists: boolean } | null {
  const raw = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!raw) return null;
  let rel = raw;
  try {
    rel = ctx.store.normalizeAudioRelPath?.(raw) ?? raw;
  } catch {
    rel = raw;
  }
  let abs = '';
  let exists = false;
  try {
    abs = ctx.store.resolveAsset(rel);
    exists = Boolean(abs) && fs.existsSync(abs) && fs.statSync(abs).isFile();
  } catch {
    abs = '';
    exists = false;
  }
  return { rel, abs, exists };
}

/**
 * Audit #07 P0-01: content-addressed audio version captured when the card is
 * read once. The execution layer re-hashes the same canonical path before
 * transcoding, so a same-path replacement (even with preserved size/mtime)
 * cannot inherit the old task authorization.
 */
export function computeAudioFileVersion(absPath: string): string | null {
  if (typeof absPath !== 'string' || !absPath) return null;
  let fd: number | null = null;
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) return null;
    fd = fs.openSync(
      absPath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
    );
    const opened = fs.fstatSync(fd);
    if (!opened.isFile()) return null;
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, Math.max(1, opened.size)));
    let offset = 0;
    while (offset < opened.size) {
      const toRead = Math.min(buffer.length, opened.size - offset);
      const count = fs.readSync(fd, buffer, 0, toRead, offset);
      if (count <= 0) return null;
      hash.update(buffer.subarray(0, count));
      offset += count;
    }
    return `sha256:${hash.digest('hex')}:${opened.size}`;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // best-effort close
      }
    }
  }
}

function audioExtensionOf(pathValue: string): string {
  return path.extname(pathValue).replace(/^\./, '').toLowerCase();
}

function taskMemberCardIdsOf(task: DistillTask): string[] {
  const ids = new Set<string>();
  for (const list of [task.cardIds, task.audioCardIds]) {
    if (!Array.isArray(list)) continue;
    for (const id of list) {
      if (typeof id === 'string' && id.trim()) ids.add(id.trim());
    }
  }
  return Array.from(ids);
}

/** New live-capture tasks carry this durable origin so restart recovery can identify them. */
export const WEB_AUTO_CAPTURE_SOURCE = 'web-auto-capture';

export function normalizeDistillVideoIdentity(input: {
  url?: string | null;
  mediaKey?: string | null;
  videoId?: string | null;
}): DistillVideoIdentity {
  const rawUrl = typeof input.url === 'string' ? input.url.trim() : '';
  const canonical = canonicalizeLessonUrl(rawUrl) || rawUrl;
  const fromUrl = platformVideoIdFromUrl(canonical);
  const mediaKey =
    typeof input.mediaKey === 'string' && input.mediaKey.trim() ? input.mediaKey.trim() : null;
  const explicitVideoId =
    typeof input.videoId === 'string' && input.videoId.trim() ? input.videoId.trim() : null;
  const mediaKeyVideoId = mediaKey?.includes(':')
    ? mediaKey.split(':').slice(1).join(':') || null
    : null;
  const videoId = explicitVideoId ?? fromUrl.videoId ?? mediaKeyVideoId;
  return { url: canonical, videoId, mediaKey };
}

/**
 * True only when two identities provably describe the same media item.
 * - Stable media keys / video ids win (Bilibili `BV...#p2` included).
 * - Canonical URL equality is only enough when neither side carries a
 *   conflicting stable identity (generic pages / legacy tasks).
 */
export function isSameDistillVideoIdentity(
  a: DistillVideoIdentity,
  b: DistillVideoIdentity
): boolean {
  const aKey = a.mediaKey?.trim() || '';
  const bKey = b.mediaKey?.trim() || '';
  if (aKey && bKey) return aKey === bKey;
  const aVideo = a.videoId?.trim() || '';
  const bVideo = b.videoId?.trim() || '';
  if (aVideo && bVideo) return aVideo === bVideo;
  if ((aKey || bKey) && (aVideo || bVideo)) return false;
  if (!a.url || !b.url) return false;
  if (aKey || bKey) return false;
  return isSameLessonUrl(a.url, b.url);
}

export function isWebAutoCaptureTask(task: DistillTask): boolean {
  return task.source === WEB_AUTO_CAPTURE_SOURCE;
}

/** Download/offline pipeline progress labels written before this fix. */
const OFFLINE_WEB_LABEL_PATTERN = /yt-dlp|下载视频|下载处理|FFmpeg 抽帧|视频已下载|抽帧与转写/i;
/** Live-capture progress labels written before the durable origin marker existed. */
const LEGACY_LIVE_WEB_LABEL_PATTERN =
  /已截屏|等待第一帧|等待第一张截图|后台蒸馏|续接中断任务|Web 自动|画面预算|直播帧/i;

/**
 * True for new-marker tasks and legacy (pre-marker) rows that were plainly a
 * live browser capture: web_distill + preparing, never extension/download.
 */
export function isResumableWebAutoTaskLike(task: DistillTask): boolean {
  if (task.kind !== 'web_distill') return false;
  if (task.source === 'extension') return false;
  if (isTaskAwaitingStrategy(task)) return false;
  if (task.preview?.phase === 'continuing') return false;
  if (OFFLINE_WEB_LABEL_PATTERN.test(task.progressLabel ?? '')) return false;
  if (task.status !== 'preparing') return false;
  if (isWebAutoCaptureTask(task)) return true;
  // Legacy rows (pre-marker): only a startup scan may adopt them, and only
  // once they carry the explicit interruption marker it writes.
  return Boolean(task.interruptedAt);
}

function interruptedPausedLabel(input: { frames: number; pendingAudioChunks: number }): string {
  const frames = Math.max(0, Math.floor(input.frames));
  const pending = Math.max(0, Math.floor(input.pendingAudioChunks));
  return pending > 0
    ? `已暂停 · 已保留 ${frames} 帧 · ${pending} 段音频待转写，可继续蒸馏或直接结束备料`
    : `已暂停 · 已保留 ${frames} 帧，可继续蒸馏或直接结束备料`;
}

function appendInterruptedCoverageNote(
  task: DistillTask,
  frames: number,
  pendingAudioChunks: number
): string {
  const previous = typeof task.coverageNote === 'string' ? task.coverageNote.trim() : '';
  if (previous.includes('应用退出中断')) return previous;
  const detail = `应用退出中断：已保留 ${Math.max(0, frames)} 帧 / ${Math.max(0, pendingAudioChunks)} 段待转写音频，可继续蒸馏或直接结束备料。`;
  return previous ? `${previous} · ${detail}` : detail;
}

type AggregatedAsrChunkCounts = Map<string, { total: number; kinds: Map<string, number> }>;

function classifyAsrErrorTag(message: string): string {
  const lower = message.toLowerCase();
  const httpMatch = /\bhttp\s*([45]\d\d)\b/i.exec(message);
  if (httpMatch?.[1]) {
    const code = Number(httpMatch[1]);
    if (code >= 500 && code <= 599) return `http${code}`;
    if (code >= 400 && code <= 499) return `http${code}`;
  }
  if (lower.includes('timeout') || lower.includes('timed out') || message.includes('超时')) {
    return 'timeout';
  }
  return 'error';
}

function stripOfflineAsrCoverageSection(rawNote: string | null | undefined): {
  baseNote: string;
  priorAsrSection: string;
} {
  const note = (rawNote ?? '').trim();
  if (!note) return { baseNote: '', priorAsrSection: '' };
  const marker = /(?:^|[；;]\s*)离线\s*ASR\s*(?:失败|部分完成|完成)[（(]/;
  const match = marker.exec(note);
  if (!match || match.index === undefined) return { baseNote: note, priorAsrSection: '' };
  const baseNote = note.slice(0, match.index).replace(/[；;·\s]+$/g, '').trim();
  const priorAsrSection = note.slice(match.index).replace(/^[；;\s]+/g, '').trim();
  return { baseNote, priorAsrSection };
}

function parsePriorAggregatedAsrCounts(priorAsrSection: string): AggregatedAsrChunkCounts {
  const stats: AggregatedAsrChunkCounts = new Map();
  if (!priorAsrSection) return stats;
  // Format emitted by formatAggregatedAsrErrors: `<key> ×N（a×timeout / b×http500）`
  const entryRe = /([A-Za-z0-9_.:-]+)\s*×(\d+)\s*[（(]([^）)]+)[）)]/g;
  let entryMatch: RegExpExecArray | null;
  while ((entryMatch = entryRe.exec(priorAsrSection)) !== null) {
    const key = entryMatch[1]!.trim();
    const total = Math.max(1, Number(entryMatch[2]) || 1);
    const breakdown = entryMatch[3] ?? '';
    const kinds = new Map<string, number>();
    const kindRe = /(\d+)×([A-Za-z0-9_-]+)/g;
    let km: RegExpExecArray | null;
    let counted = 0;
    while ((km = kindRe.exec(breakdown)) !== null) {
      const c = Math.max(1, Number(km[1]) || 1);
      const tag = km[2]!.toLowerCase();
      kinds.set(tag, (kinds.get(tag) ?? 0) + c);
      counted += c;
    }
    if (counted === 0) kinds.set('error', total);
    stats.set(key, { total: Math.max(total, counted), kinds });
  }
  return stats;
}

function parsePersistedAsrErrorStats(raw: string | null | undefined): AggregatedAsrChunkCounts | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const stats: AggregatedAsrChunkCounts = new Map();
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const cleanKey = key.trim();
      if (!cleanKey || !value || typeof value !== 'object' || Array.isArray(value)) continue;
      const rec = value as { total?: unknown; kinds?: unknown };
      const kinds = new Map<string, number>();
      let counted = 0;
      if (rec.kinds && typeof rec.kinds === 'object' && !Array.isArray(rec.kinds)) {
        for (const [tag, rawCount] of Object.entries(rec.kinds as Record<string, unknown>)) {
          const count = Math.floor(Number(rawCount) || 0);
          if (count > 0 && tag.trim()) {
            const cleanTag = tag.trim().toLowerCase();
            kinds.set(cleanTag, (kinds.get(cleanTag) ?? 0) + count);
            counted += count;
          }
        }
      }
      const total = Math.max(counted, Math.floor(Number(rec.total) || 0));
      if (total <= 0) continue;
      if (counted === 0) kinds.set('error', total);
      stats.set(cleanKey, { total, kinds });
    }
    return stats;
  } catch {
    return null;
  }
}

function serializeAsrErrorStats(stats: AggregatedAsrChunkCounts): string | null {
  if (stats.size === 0) return null;
  const out: Record<string, { total: number; kinds: Record<string, number> }> = {};
  for (const [key, info] of stats.entries()) {
    const kindsObj: Record<string, number> = {};
    for (const [tag, count] of info.kinds.entries()) {
      if (count > 0) kindsObj[tag] = count;
    }
    out[key] = { total: info.total, kinds: kindsObj };
  }
  return JSON.stringify(out);
}

function mergeAsrErrorsIntoAggregatedStats(
  priorStatsJson: string | null | undefined,
  priorAsrSection: string,
  errors: ReadonlyArray<string>
): AggregatedAsrChunkCounts {
  // Astra Final P2-5: persist full untruncated counts keyed by stable chunkId;
  // only fall back to parsing coverage_note for legacy tasks created before this column existed.
  const stats =
    parsePersistedAsrErrorStats(priorStatsJson) ??
    parsePriorAggregatedAsrCounts(priorAsrSection);
  for (const raw of errors) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(':');
    const key =
      colonIdx > 0 && colonIdx <= 120 && /^[A-Za-z0-9_.:-]+$/.test(trimmed.slice(0, colonIdx).trim())
        ? trimmed.slice(0, colonIdx).trim()
        : 'chunk';
    const detail = colonIdx > 0 ? trimmed.slice(colonIdx + 1).trim() : trimmed;
    const tag = classifyAsrErrorTag(detail);
    const existing = stats.get(key) ?? { total: 0, kinds: new Map<string, number>() };
    existing.total += 1;
    existing.kinds.set(tag, (existing.kinds.get(tag) ?? 0) + 1);
    stats.set(key, existing);
  }
  return stats;
}

function formatAggregatedAsrErrors(
  stats: AggregatedAsrChunkCounts,
  maxLength = 240
): string {
  if (stats.size === 0) return '';
  const parts: string[] = [];
  let len = 0;
  let omitted = 0;
  for (const [key, info] of stats.entries()) {
    const breakdown = [...info.kinds.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([tag, count]) => `${count}×${tag}`)
      .join(' / ');
    const part = `${key} ×${info.total}（${breakdown}）`;
    const added = (parts.length > 0 ? 3 : 0) + part.length;
    if (parts.length > 0 && len + added > maxLength) {
      omitted += 1;
      continue;
    }
    parts.push(part);
    len += added;
  }
  if (omitted > 0) parts.push(`另有 ${omitted} 项`);
  return parts.join('；');
}

function skippedDuplicatesFromTask(task: DistillTask): number {
  let best = 0;
  for (const text of [task.coverageNote, task.progressLabel]) {
    if (typeof text !== 'string' || !text) continue;
    const match = /去重跳过\s*(\d+)\s*次/.exec(text);
    const value = match?.[1] ? Number(match[1]) : 0;
    if (Number.isFinite(value) && value > best) best = Math.floor(value);
  }
  return best;
}

const COVERAGE_AUDIO_SECONDS_PATTERNS: RegExp[] = [
  /已录制\s*\d+\s*段(?:音频|录音)\s*[（(]\s*(\d+(?:\.\d+)?)\s*s/i,
  /已录制\s*(\d+(?:\.\d+)?)\s*s/i,
  /音轨真实时长\s*(\d+(?:\.\d+)?)\s*s/i,
  /(?:音频|录音)[^0-9\n]{0,10}(\d+(?:\.\d+)?)\s*s/i
];

function parseAudioSecondsFromNoteText(text: string | undefined): number {
  if (!text) return 0;
  for (const pattern of COVERAGE_AUDIO_SECONDS_PATTERNS) {
    const match = pattern.exec(text);
    if (!match?.[1]) continue;
    const value = Number(match[1]);
    if (Number.isFinite(value) && value > 0) return roundTo2(value);
  }
  return 0;
}

function resolveRecordedAudioSeconds(
  task: DistillTask,
  cards: ReadonlyArray<CardWithMeta>,
  rows: ReadonlyArray<TaskAudioChunkRecord>,
  wallDurationOf?: (audioRel: string | null | undefined) => number | null
): number {
  const structured = positiveNumber(task.audioRecordedSeconds);
  if (structured !== null) return roundTo2(structured);
  let cardSum = 0;
  for (const card of cards) {
    if (!card.audio) continue;
    // P2: wall-clock seconds from the audio sidecar win over the video-window
    // span persisted on the card (e.g. 3× recording would otherwise triple).
    const sidecarWall = wallDurationOf ? wallDurationOf(card.audio) : null;
    const duration =
      (sidecarWall !== null ? positiveNumber(sidecarWall) : null) ??
      positiveNumber(card.audioDurationSeconds);
    if (duration !== null) cardSum += duration;
  }
  if (cardSum > 0) return roundTo2(cardSum);
  const fromNote = Math.max(
    parseAudioSecondsFromNoteText(task.coverageNote),
    parseAudioSecondsFromNoteText(task.progressLabel)
  );
  if (fromNote > 0) return roundTo2(fromNote);
  let spanSum = 0;
  for (const row of rows) {
    if (
      typeof row.startSec === 'number' &&
      typeof row.endSec === 'number' &&
      Number.isFinite(row.startSec) &&
      Number.isFinite(row.endSec) &&
      row.endSec > row.startSec
    ) {
      spanSum += row.endSec - row.startSec;
    }
  }
  return spanSum > 0 ? roundTo2(spanSum) : 0;
}

interface PlaybackRateChunkStat {
  playbackRate: number;
  startSec?: number | null;
  endSec?: number | null;
  fallbackVideoSpanSeconds?: number;
}

function formatRateLabel(rate: number): string {
  const rounded = Math.round(rate * 100) / 100;
  return `${Number.isInteger(rounded) ? rounded : String(rounded)}×`;
}

function formatApproxSeconds(seconds: number): string {
  const rounded = Math.round(seconds * 100) / 100;
  if (Number.isInteger(rounded)) return `${rounded}s`;
  return `${rounded.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')}s`;
}

/**
 * Summarizes accelerated (non-1x) capture chunks for coverage notes so callers
 * can distinguish recorded wall-clock seconds from covered video-timeline seconds.
 * Returns an empty string when every chunk was captured at ~1x.
 */
function buildPlaybackRateClause(stats: ReadonlyArray<PlaybackRateChunkStat>): string {
  if (stats.length === 0) return '';
  const acceleratedRates = new Set<string>();
  let acceleratedCount = 0;
  const videoRanges: TimeRange[] = [];
  let fallbackSpan = 0;
  for (const stat of stats) {
    const rate = clampPlaybackRate(stat.playbackRate);
    if (Math.abs(rate - 1) > 0.05) {
      acceleratedCount += 1;
      acceleratedRates.add(formatRateLabel(rate));
    }
    if (
      typeof stat.startSec === 'number' &&
      typeof stat.endSec === 'number' &&
      Number.isFinite(stat.startSec) &&
      Number.isFinite(stat.endSec) &&
      stat.endSec > stat.startSec
    ) {
      videoRanges.push([Math.max(0, stat.startSec), stat.endSec]);
    } else if (
      typeof stat.fallbackVideoSpanSeconds === 'number' &&
      Number.isFinite(stat.fallbackVideoSpanSeconds) &&
      stat.fallbackVideoSpanSeconds > 0
    ) {
      fallbackSpan += stat.fallbackVideoSpanSeconds;
    }
  }
  if (acceleratedCount === 0) return '';
  const mergedSpan = mergeTimeRanges(videoRanges, 0).reduce(
    (sum, [start, end]) => sum + (end - start),
    0
  );
  const totalVideoSpan = mergedSpan + fallbackSpan;
  const rateList = [...acceleratedRates]
    .sort((a, b) => Number.parseFloat(a) - Number.parseFloat(b))
    .join('/');
  const videoPart =
    totalVideoSpan > 0 ? `，对应视频覆盖约 ${formatApproxSeconds(totalVideoSpan)}` : '';
  return `其中 ${acceleratedCount}/${stats.length} 段为 ${rateList} 倍速播放捕获${videoPart}`;
}

function deriveCardChunkState(card: CardWithMeta): {
  status: 'pending' | 'ok' | 'failed';
  segments: TranscriptSegment[];
  error: string | null;
} {
  const segments = (Array.isArray(card.transcript) ? card.transcript : [])
    .filter((segment) => typeof segment?.text === 'string' && segment.text.trim().length > 0)
    .map((segment) => ({ ...segment }));
  if (card.transcriptStatus === 'failed') {
    return { status: 'failed', segments, error: card.transcriptError ?? null };
  }
  // Astra R1 P1-3: a card explicitly marked `pending` (for example with
  // truncated captions awaiting full audio ASR) must stay pending so manual
  // ASR does not misclassify truncated captions as completed ASR.
  if (card.transcriptStatus === 'pending') {
    return { status: 'pending', segments: [], error: null };
  }
  if (segments.length > 0 && !isCaptionOnlyTranscriptSource(card.transcriptSource)) {
    return { status: 'ok', segments, error: null };
  }
  if (segments.length > 0 && card.transcriptStatus === 'ok') {
    return { status: 'ok', segments, error: null };
  }
  return { status: 'pending', segments: [], error: null };
}

/**
 * Extension captures store `course` through StudyDesk's cleanTitle (whitespace
 * collapsed + capped at MAX_COURSE_TITLE_LENGTH), while the Chrome extension's
 * promote payload sends the raw `document.title`. Normalize both sides to the
 * same key so a long or whitespace-rich page title still matches its cards.
 */
function normalizeCourseFilter(raw: string): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  return cleaned.slice(0, MAX_COURSE_TITLE_LENGTH);
}

function validateVideoFile(
  filePath: unknown,
  allowAudio = false
): { ok: true; resolved: string } | { ok: false; error: string } {
  const raw = nonEmpty(filePath);
  if (!raw) return { ok: false, error: 'filePath 不能为空，请选择本地视频文件' };
  if (raw.includes('\0')) return { ok: false, error: '视频路径包含非法控制字符' };
  const resolved = path.resolve(raw);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolved);
  } catch {
    return { ok: false, error: `视频文件不存在或无法访问：${resolved}` };
  }
  if (stat.isSymbolicLink()) {
    return { ok: false, error: `不支持符号链接视频文件：${resolved}` };
  }
  if (!stat.isFile()) return { ok: false, error: `不是普通文件：${resolved}` };
  if (stat.size <= 0) return { ok: false, error: `视频文件为空（0 字节）：${resolved}` };
  const ext = path.extname(resolved).toLowerCase();
  if (
    !isAllowedVideoExtension(resolved) &&
    !(allowAudio && ['.mp3', '.m4a', '.wav', '.aac', '.flac', '.ogg', '.opus'].includes(ext))
  ) {
    return {
      ok: false,
      error: `不支持的视频格式 ${ext || '（无扩展名）'}；支持 ${Array.from(VIDEO_EXTENSIONS).join(' / ')}`
    };
  }
  return { ok: true, resolved };
}

function normalizeVideoStorageMode(value: VideoStorageMode | undefined): VideoStorageMode {
  return value === 'vault-move' || value === 'vault-copy' ? value : 'external';
}

function safeBasenameForDisplay(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();
  const base = path.basename(trimmed);
  if (base && base !== '.' && base !== '..') return base;
  return null;
}

function bilibiliPartNumber(rawUrl: string): number | null {
  try {
    const parsed = parseWebSource(rawUrl);
    if (
      parsed.ok &&
      parsed.platform === 'bilibili' &&
      typeof parsed.page === 'number' &&
      parsed.page >= 2
    ) {
      return parsed.page;
    }
  } catch {
    // ignore malformed URL
  }
  return null;
}

export function safeDownloadLabel(rawUrl: string): string {
  const base = safeUrlDisplayLabel(rawUrl, 80) || '视频';
  const part = bilibiliPartNumber(rawUrl);
  if (part === null) return base;
  const suffix = ` · P${part}`;
  if (/(?:^|\s|·)[pP]\s*\d+\s*$/.test(base)) return base;
  const maxBase = Math.max(1, 80 - suffix.length);
  const trimmedBase =
    base.length > maxBase ? `${base.slice(0, Math.max(1, maxBase - 1))}…` : base;
  return `${trimmedBase}${suffix}`;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function isPlaceholderDownloadTitle(rawTitle: string, rawUrl: string): boolean {
  const title = rawTitle.trim();
  if (!title) return true;
  const normalizedTitle = title.replace(/\s+/g, ' ').trim();
  const loweredTitle = normalizedTitle.toLowerCase();
  const candidates = new Set<string>();
  const addCandidate = (value: string | null | undefined): void => {
    const cleaned = (value ?? '').replace(/\s+/g, ' ').trim();
    // Never treat generic '视频' as an explicit-title placeholder; system
    // auto-generated titles pass `explicitTitle: false` separately.
    if (cleaned && cleaned !== '视频') candidates.add(cleaned.toLowerCase());
  };
  addCandidate(safeDownloadLabel(rawUrl));
  addCandidate(safeUrlDisplayLabel(rawUrl, 80));
  addCandidate(safeUrlDisplayLabel(rawUrl, 34));
  try {
    const parsed = parseWebSource(rawUrl);
    if (parsed.ok) {
      addCandidate(parsed.label);
      if (parsed.canonicalUrl) {
        addCandidate(parsed.canonicalUrl);
        addCandidate(safeUrlDisplayLabel(parsed.canonicalUrl, 80));
      }
      if (parsed.platform === 'bilibili' && parsed.bvid) {
        const bvid = parsed.bvid;
        const page = typeof parsed.page === 'number' && parsed.page >= 1 ? parsed.page : 1;
        addCandidate(bvid);
        addCandidate(`${bvid} · P${page}`);
        const escapedBvid = escapeRegExp(bvid);
        if (
          new RegExp(`^${escapedBvid}(?:\\s*[·•\\-—]?\\s*[pP]\\s*${page})?$`, 'i').test(
            normalizedTitle
          )
        ) {
          return true;
        }
        if (
          new RegExp(
            `^(?:www\\.|m\\.)?bilibili\\.com\\/video\\/${escapedBvid}(?:\\s*[·•]\\s*[pP]\\s*${page})?$`,
            'i'
          ).test(normalizedTitle)
        ) {
          return true;
        }
        if (
          /^https?:\/\//i.test(normalizedTitle) ||
          new RegExp(
            `^(?:www\\.|m\\.)?bilibili\\.com\\/video\\/${escapedBvid}(?:[/?#].*)$`,
            'i'
          ).test(normalizedTitle)
        ) {
          const parsedTitle = parseWebSource(normalizedTitle);
          if (
            parsedTitle.ok &&
            parsedTitle.platform === 'bilibili' &&
            parsedTitle.bvid === bvid
          ) {
            const titlePage =
              typeof parsedTitle.page === 'number' && parsedTitle.page >= 1 ? parsedTitle.page : 1;
            return titlePage === page;
          }
          return new RegExp(
            `^https?:\\/\\/(?:www\\.|m\\.)?bilibili\\.com\\/video\\/${escapedBvid}\\s*[·•]\\s*[pP]\\s*${page}$`,
            'i'
          ).test(normalizedTitle);
        }
      }
    }
  } catch {
    // ignore malformed URL
  }
  return candidates.has(loweredTitle);
}

export function resolveDownloadTitleUpgrade(input: {
  url: string;
  initialTitle: string;
  explicitTitle: boolean;
  initialCourse: string;
  initialLesson: string;
  metadataTitle: string;
}): {
  title: string;
  course: string;
  lesson: string;
  upgraded: boolean;
} {
  const safeMeta = sanitizeSourceDisplayTitle(input.metadataTitle).slice(0, 160);
  const canUpgrade =
    !input.explicitTitle || isPlaceholderDownloadTitle(input.initialTitle, input.url);
  if (!canUpgrade || !safeMeta || safeMeta === input.initialTitle) {
    return {
      title: input.initialTitle,
      course: sanitizeAsrCourseText(input.initialCourse),
      lesson: input.initialLesson,
      upgraded: false
    };
  }
  const coursePlaceholder =
    !sanitizeAsrCourseText(input.initialCourse) ||
    input.initialCourse === input.initialTitle ||
    isPlaceholderDownloadTitle(input.initialCourse, input.url);
  const lessonPlaceholder =
    !input.initialLesson.trim() ||
    input.initialLesson === input.initialTitle ||
    isPlaceholderDownloadTitle(input.initialLesson, input.url);
  return {
    title: safeMeta,
    course: coursePlaceholder
      ? sanitizeAsrCourseText(safeMeta)
      : sanitizeAsrCourseText(input.initialCourse),
    lesson: lessonPlaceholder ? safeMeta : input.initialLesson,
    upgraded: true
  };
}

function sanitizeDownloadMessage(value: unknown, max = 500): string {
  const withoutUrls = redactWindowsPaths(redactUrlsForLog(value), '[本地路径]');
  return sanitizeUserErrorSummary(withoutUrls, max) || '下载处理失败';
}

export interface DownloadFailureClassification {
  code: PrepareBatchReasonCode;
  text: string;
  rateLimited: boolean;
  eligibleForWebFallback: boolean;
}

export interface QueuePreparedResult {
  ok: boolean;
  task: DistillTask | null;
  needsOfflineAsr: boolean;
  aborted: boolean;
  reasonCode: PrepareBatchReasonCode | null;
  reasonText: string | null;
  rateLimited: boolean;
  eligibleForWebFallback: boolean;
}

export function classifyDownloadFailure(errorOrMessage: unknown): DownloadFailureClassification {
  if (errorOrMessage instanceof CommandError) {
    if (errorOrMessage.kind === 'not_found') {
      return {
        code: 'ytdlp_missing',
        text: '未安装 yt-dlp · 在学习台打开',
        rateLimited: false,
        eligibleForWebFallback: true
      };
    }
    if (errorOrMessage.kind === 'timeout') {
      return {
        code: 'download_timeout',
        text: '下载超时 (45s) · 可重试或学习台打开',
        rateLimited: false,
        eligibleForWebFallback: false
      };
    }
  }
  const detail =
    errorOrMessage instanceof CommandError
      ? errorOrMessage.detail
      : errorOrMessage instanceof Error
        ? errorOrMessage.message
        : String(errorOrMessage ?? '');
  if (/(?:^|\D)429(?:\D|$)|too many requests|rate.?limit|限流|请求过于频繁/i.test(detail)) {
    return {
      code: 'rate_limited',
      text: '平台限流 (429) · 已暂停同平台',
      rateLimited: true,
      eligibleForWebFallback: false
    };
  }
  if (/(?:^|\D)412(?:\D|$)|precondition failed|风控/i.test(detail)) {
    return {
      code: 'rate_limited',
      text: '风控拦截 (412) · 已暂停同平台',
      rateLimited: true,
      eligibleForWebFallback: false
    };
  }
  if (/captcha|verify|验证码|human check|人机验证/i.test(detail)) {
    return {
      code: 'captcha_required',
      text: '需验证码 · 已暂停同平台',
      rateLimited: true,
      eligibleForWebFallback: false
    };
  }
  if (/login|sign in|sign-in|登录|会员|cookie|(?:\b401\b)|(?:\b403\b)|unauthorized|forbidden/i.test(detail)) {
    return {
      code: 'needs_login',
      text: '需登录 · 在学习台打开',
      rateLimited: false,
      eligibleForWebFallback: true
    };
  }
  if (
    /unsupported url|no video formats|not supported|drm|encrypted|无法直接下载|不支持直下/i.test(
      detail
    )
  ) {
    return {
      code: 'unsupported_direct_download',
      text: '不支持直下 · 在学习台打开',
      rateLimited: false,
      eligibleForWebFallback: true
    };
  }
  if (/未安装 yt-dlp|yt-dlp.*not found/i.test(detail)) {
    return {
      code: 'ytdlp_missing',
      text: '未安装 yt-dlp · 在学习台打开',
      rateLimited: false,
      eligibleForWebFallback: true
    };
  }
  return {
    code: 'download_failed',
    text: '下载失败 · 可重试或学习台打开',
    rateLimited: false,
    eligibleForWebFallback: false
  };
}

function describeYtDlpFailure(error: unknown): string {
  if (error instanceof CommandError) {
    if (error.kind === 'not_found') {
      return (
        '未安装 yt-dlp：无法直接下载视频。请改用「Web 自动截图」（在课程页播放时定时截屏）、' +
        'Chrome 扩展（复用本机浏览器登录态），或手动下载视频后用「本地视频拆分」；' +
        `也可安装 yt-dlp（${desktopSystemLabels(process.platform).ytDlp}）后重试。`
      );
    }
    if (error.kind === 'timeout') {
      return (
        'yt-dlp 下载超过 45s 硬超时，已中止（不会自动重试）。请改用「Web 自动截图」、' +
        'Chrome 扩展，或手动下载视频后用「本地视频拆分」。'
      );
    }
    if (/412|precondition failed/i.test(error.detail)) {
      return (
        '下载被站点拒绝（HTTP 412，通常需要登录或风控校验）；本工具不读取浏览器 Cookie，也不会重试。' +
        '请改用「Web 自动截图」、Chrome 扩展（复用本机已登录浏览器），或手动下载视频后用「本地视频拆分」。'
      );
    }
    if (/login|sign in|sign-in|登录|会员|cookie/i.test(error.detail)) {
      return (
        '该视频需要登录才能下载（本工具不读取浏览器 Cookie，也不会重试）。' +
        '请改用「Web 自动截图」（在课程页播放时定时截屏）、Chrome 扩展（复用本机浏览器登录态），或手动下载视频后用「本地视频拆分」。'
      );
    }
    const safeDetail = sanitizeDownloadMessage(error.detail, 240);
    return (
      `yt-dlp 下载失败：${safeDetail}。` +
      '请改用「Web 自动截图」（在课程页播放时定时截屏）、Chrome 扩展（复用本机浏览器登录态），或手动下载视频后用「本地视频拆分」。'
    );
  }
  return `yt-dlp 下载失败：${sanitizeDownloadMessage(error instanceof Error ? error.message : String(error), 240)}`;
}

function captureSourceLabel(source: CaptureSourceKind | undefined): string {
  if (source === 'video-rect') return '视频区域裁剪';
  if (source === 'viewport') return '页面视口';
  return '纯净视频帧';
}

function distanceToWindow(anchorSeconds: number, windowStart: number, windowEnd: number): number {
  if (anchorSeconds < windowStart) return windowStart - anchorSeconds;
  if (anchorSeconds > windowEnd) return anchorSeconds - windowEnd;
  return 0;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasReadableBits(stat: fs.Stats | fs.BigIntStats): boolean {
  const mode = typeof stat.mode === 'bigint' ? Number(stat.mode) : stat.mode;
  return (mode & 0o444) !== 0;
}

function sameFrameStat(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

export interface ResolveTaskVideoTargetResult {
  ok: boolean;
  absPath: string | null;
  displayName: string | null;
  missing: boolean;
  videoStorage: VideoStorageMode;
  error?: string;
}

export interface RelinkLocalVideoResult {
  ok: boolean;
  task?: DistillTask;
  absPath?: string | null;
  displayName?: string | null;
  videoStorage?: VideoStorageMode;
  hosted?: boolean;
  reused?: boolean;
  error?: string;
}

export interface ResolveTaskWebJumpResult {
  ok: boolean;
  url?: string;
  timestampApplied?: boolean;
  platform?: 'bilibili' | 'youtube' | 'generic';
  error?: string;
}

export interface CanSafelyTrashTaskVaultVideoResult {
  ok: boolean;
  safe: boolean;
  allowed: boolean;
  absPath?: string | null;
  relPath?: string | null;
  sha256?: string | null;
  bytes?: number | null;
  error?: string;
}

/** P0-3: optional renderer-echoed capture session id (kept out of the frozen IPC type). */
function captureSessionIdOfPayload(payload: DistillAudioChunkPayload): string {
  const raw = (payload as DistillAudioChunkPayload & { captureSessionId?: unknown })
    .captureSessionId;
  return typeof raw === 'string' ? raw.trim() : '';
}

function flushRequestIdOfPayload(payload: DistillAudioChunkPayload): string {
  const raw = (payload as DistillAudioChunkPayload & { flushRequestId?: unknown }).flushRequestId;
  return typeof raw === 'string' ? raw.trim() : '';
}

function rendererGenerationOfPayload(payload: DistillAudioChunkPayload): number | null {
  const raw = (payload as DistillAudioChunkPayload & { rendererGeneration?: unknown })
    .rendererGeneration;
  return typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : null;
}

function wavSha256Of(wav: Buffer | null): string | null {
  if (!wav || wav.length === 0) return null;
  try {
    return crypto.createHash('sha256').update(wav).digest('hex');
  } catch {
    return null;
  }
}

/** True when a RIFF/WAVE buffer contains at least one non-zero PCM sample. */
function hasNonSilentPcmWav(wav: Buffer | null | undefined): boolean {
  if (!wav || wav.length <= 44) return false;
  if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
    return false;
  }
  let offset = 12;
  let bitsPerSample = 16;
  while (offset + 8 <= wav.length) {
    const id = wav.toString('ascii', offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (id === 'fmt ' && bodyStart + 16 <= wav.length) {
      bitsPerSample = wav.readUInt16LE(bodyStart + 14);
    } else if (id === 'data') {
      const dataEnd =
        size === 0xffffffff || bodyStart + size > wav.length ? wav.length : bodyStart + size;
      if (bitsPerSample === 16) {
        for (let i = bodyStart; i + 1 < dataEnd; i += 2) {
          if (Math.abs(wav.readInt16LE(i)) > 0) return true;
        }
        return false;
      }
      for (let i = bodyStart; i < dataEnd; i += 1) {
        if (wav[i] !== 0) return true;
      }
      return false;
    }
    if (size === 0xffffffff) break;
    offset = bodyStart + size + (size % 2);
  }
  return false;
}

/**
 * Astra #02-08: unique seq per renderer generation. Stored as a positive
 * integer above any renderer seq by mixing the generation into the high bits.
 */
function rendererScopedChunkSeq(
  session: { rendererGeneration: number; audioChunkCount: number },
  rendererChunkSeq: number
): number {
  return (
    session.rendererGeneration * 1_000_000 +
    (session.audioChunkCount % 10_000) * 1_000 +
    (rendererChunkSeq % 1_000)
  );
}

export class VideoDistillServiceImpl implements VideoDistillServiceApi {
  private ctx: PluginKernelContext | null = null;
  private session: AutoCaptureSession | null = null;
  /** Item 310 A2: isolated background web prepare sessions keyed by captureSessionId. */
  private readonly backgroundSessions = new Map<string, AutoCaptureSession>();
  private readonly finalizingSessions = new Map<string, AutoCaptureSession>();
  private readonly finalizingPromises = new Map<string, Promise<void>>();
  private readonly activeSplits = new Map<string, AbortController>();
  private readonly activeSplitPromises = new Map<string, Promise<QueuePreparedResult>>();
  private readonly runningOfflineAsr = new Map<
    string,
    { cancelled: boolean; abortController: AbortController }
  >();
  /** Issue #23 P1-02: per-sourceKey start serialization (shared by URL and desk). */
  private readonly sourceStartLocks = new Map<string, Promise<unknown>>();
  private readonly backgroundCancelHandles = new Map<
    string,
    Map<string, { cancel: () => void | Promise<void> }>
  >();
  private readonly sessionCardIndex = new Map<string, string[]>();
  private readonly backfillStatuses = new Map<string, GapBackfillStatus>();
  /** P1-2: strictly monotonic session generation per taskId (fences stale finalizers). */
  private readonly latestSessionGenerationByTask = new Map<string, number>();
  /** Latest session per taskId (read-only drain accounting after finalization). */
  private readonly sessionsByTask = new Map<string, AutoCaptureSession>();
  private startingAutoCapture = false;
  private disposing = false;
  /** P0-1: refuse new starts while a close/quit tail flush owns the session. */
  private shutdownTailFlush = false;
  private readonly options: VideoDistillServiceOptions;

  constructor(options: VideoDistillServiceOptions = {}) {
    this.options = options;
  }

  setContext(ctx: PluginKernelContext | null): void {
    this.ctx = ctx;
  }

  private requireContext(): PluginKernelContext | null {
    return this.ctx;
  }

  setShutdownTailFlush(active: boolean): void {
    this.shutdownTailFlush = active;
  }

  private audioChunkSpansForTask(
    ctx: PluginKernelContext,
    taskId: string
  ): ReadonlyArray<TaskAudioChunkSpan> {
    const store = ctx.store as typeof ctx.store & {
      listAudioChunksForTask?: (id: string) => ReadonlyArray<TaskAudioChunkSpan>;
    };
    try {
      return typeof store.listAudioChunksForTask === 'function'
        ? store.listAudioChunksForTask(taskId)
        : [];
    } catch {
      return [];
    }
  }

  /** True only when the card's own audio file is still resolvable on disk. */
  private cardAudioExistsOnDisk(ctx: PluginKernelContext, audioRel: unknown): boolean {
    if (typeof audioRel !== 'string' || !audioRel.trim()) return false;
    try {
      const resolved = resolveStoreAudioRel(ctx, audioRel);
      return Boolean(resolved?.exists);
    } catch {
      return false;
    }
  }

  /**
   * Every new task gets its own pack identity. The first task for a legacy
   * (day, course, URL) key keeps the historical deterministic pack ID; later
   * tasks for the same key receive a task-scoped pack ID so concurrent captures
   * of an unchanged URL (e.g. a video feed) can never share a mutable pack.
   */
  private allocatePackIdForTask(
    ctx: PluginKernelContext,
    taskId: string,
    day: string,
    course: string,
    sourceUrl: string,
    mediaKey?: string | null
  ): string {
    let existing: string[] = [];
    try {
      existing = ctx.tasks
        .listTasks()
        .filter((task) => task.id !== taskId)
        .map((task) => task.packId ?? '');
    } catch {
      existing = [];
    }
    return allocateTaskPackId({
      taskId,
      day,
      course,
      courseUrl: sourceUrl,
      mediaKey,
      existingPackIds: existing
    });
  }

  private taskPackResolver(ctx: PluginKernelContext): (taskId: string) => string | null {
    let cache: Map<string, string | null> | null = null;
    return (taskId: string): string | null => {
      if (!cache) {
        cache = new Map();
        try {
          for (const task of ctx.tasks.listTasks()) cache.set(task.id, task.packId ?? null);
        } catch {
          cache = new Map();
        }
      }
      if (cache.has(taskId)) return cache.get(taskId) ?? null;
      return ctx.tasks.getTask(taskId)?.packId ?? null;
    };
  }

  /** Builds the exact VPM pack for a task using the same grouping as VpmService. */
  private buildTaskPack(
    ctx: PluginKernelContext,
    task: DistillTask
  ): ReturnType<typeof buildPack> | null {
    if (!isPackId(task.packId)) return null;
    try {
      const allCards = ctx.store.listAllWithMeta();
      const builds = buildPacks(allCards, {
        resolveTaskPackId: this.taskPackResolver(ctx),
        resolveTaskAudioChunks: (taskId) => this.audioChunkSpansForTask(ctx, taskId)
      });
      return builds.find((build) => build.manifest.pack === task.packId) ?? null;
    } catch {
      return null;
    }
  }

  private buildPackForCards(
    ctx: PluginKernelContext,
    cards: CardWithMeta[],
    packId?: string | null
  ): ReturnType<typeof buildPack> | null {
    if (cards.length === 0) return null;
    try {
      return buildPack(cards, {
        ...(isPackId(packId) ? { packId } : {}),
        resolveTaskAudioChunks: (taskId) => this.audioChunkSpansForTask(ctx, taskId)
      });
    } catch {
      return null;
    }
  }

  /**
   * Reconciles stored task counters with the real VPM pack counts so
   * `list_distill_tasks` agrees with `list_scenes(pack)` / `get_transcript(pack)`.
   */
  listDistillTasks(filter?: {
    status?: DistillTask['status'];
    kind?: DistillTask['kind'];
  }): DistillTask[] {
    const ctx = this.requireContext();
    if (!ctx) return [];
    const tasks = ctx.tasks.listTasks(filter);
    if (tasks.length === 0) return tasks;
    let builds: ReturnType<typeof buildPacks> = [];
    try {
      builds = buildPacks(ctx.store.listAllWithMeta(), {
        resolveTaskPackId: this.taskPackResolver(ctx),
        resolveTaskAudioChunks: (taskId) => this.audioChunkSpansForTask(ctx, taskId)
      });
    } catch {
      builds = [];
    }
    const countsByPack = new Map(
      builds.map((build) => [
        build.manifest.pack,
        {
          frameCount: build.manifest.counts.scenes,
          segmentCount: build.manifest.counts.segments,
          durationSeconds: build.manifest.duration_s
        }
      ])
    );
    return tasks.map((task) => {
      const counts = task.packId ? countsByPack.get(task.packId) : undefined;
      if (!counts) return task;
      const durationSeconds =
        counts.durationSeconds !== null ? counts.durationSeconds : task.durationSeconds;
      if (
        task.frameCount === counts.frameCount &&
        task.segmentCount === counts.segmentCount &&
        task.durationSeconds === durationSeconds
      ) {
        return task;
      }
      return {
        ...task,
        frameCount: counts.frameCount,
        segmentCount: counts.segmentCount,
        durationSeconds
      };
    });
  }

  /** P0-3: a unique durable id per capture/backfill session. */
  private allocateCaptureSessionId(): string {
    try {
      return crypto.randomUUID();
    } catch {
      return `cs_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
    }
  }

  /**
   * Reward material already captured under a task: visual frames, owned
   * audio-only companion cards, pending offline ASR chunks, transcript size
   * and media identity. Pure read (no task/card writes).
   */
  private collectTaskMaterial(
    ctx: PluginKernelContext,
    task: DistillTask
  ): {
    frames: number;
    cardIds: string[];
    audioChunkCount: number;
    pendingAudioChunks: number;
    failedAudioChunks: number;
    segmentCount: number;
    audioSeconds: number;
    audioChunks: number;
    coveredAudioRanges: TimeRange[];
    captureAnchors: number[];
    seq: number;
    lastObservedAnchor: number | null;
  } {
    let cards: CardWithMeta[] = [];
    try {
      cards = cardsForTask(ctx.store.listAllWithMeta(), task);
    } catch {
      cards = [];
    }
    // P1-05: only explicit ownership (task_id) or a verified historical member
    // listed on the task may enter the resume baseline / write set. Unowned
    // same-day/same-URL manual crops must never be touched.
    const explicitMemberIds = new Set(taskMemberCardIdsOf(task));
    const ownedCards = cards.filter(
      (card) =>
        card.taskId === task.id || (!card.taskId && explicitMemberIds.has(card.id))
    );
    const ownedVisual = ownedCards.filter(
      (card) => isRealVisualCard(card)
    );
    const ownedAudio = ownedCards.filter(
      (card) =>
        Boolean(card.audio) && card.track === 'distill'
    );
    const frames = Math.max(task.frameCount, ownedVisual.length);
    const cardIds = ownedCards.map((card) => card.id);
    const transcriptSegments = ownedCards.reduce((sum, card) => sum + card.transcript.length, 0);
    const segmentCount = Math.max(task.segmentCount, transcriptSegments);
    const captureAnchors = ownedVisual
      .map((card) => card.anchorSeconds)
      .filter((anchor) => Number.isFinite(anchor))
      .map((anchor) => Math.max(0, Math.floor(anchor)));
    const lastObservedAnchor = captureAnchors.length > 0 ? Math.max(...captureAnchors) : null;
    let audioChunkCount = Math.max(task.audioChunkCount ?? 0, ownedAudio.length);
    let pendingAudioChunks = task.pendingAudioChunks ?? 0;
    let failedAudioChunks = task.failedAudioChunks ?? 0;
    const coveredAudioRanges: TimeRange[] = [];
    const chunkStore = this.audioChunkStore(ctx);
    if (chunkStore) {
      try {
        const rows = chunkStore.listAudioChunks(task.id);
        if (rows.length > 0) {
          // P1-03: a readable, complete chunk table is authoritative. The old
          // `max(taskCounter, rows)` could never go down after a row was
          // deleted/mis-owned and hid「结束备料」behind a phantom pending count.
          audioChunkCount = rows.length;
          pendingAudioChunks = rows.filter((row) => row.status === 'pending').length;
          failedAudioChunks = rows.filter((row) => row.status === 'failed').length;
        }
      } catch {
        // Fall back to persisted counters.
      }
    }
    let audioSeconds = 0;
    const usableCoveredRanges: TimeRange[] = [];
    for (const card of ownedCards) {
      // P0-2: only explicit task-owned audio that still exists on disk may pad
      // the resume coverage baseline.
      if (card.taskId !== task.id) continue;
      const start = card.audioWindowStart;
      const duration = card.audioDurationSeconds;
      if (
        typeof start === 'number' &&
        Number.isFinite(start) &&
        start >= 0 &&
        typeof duration === 'number' &&
        Number.isFinite(duration) &&
        duration > 0
      ) {
        // P0-2: the dedupe baseline may only include audio that still exists on
        // disk for THIS task. A vanished WAV must not pad coverage and swallow
        // a re-recorded range.
        if (this.cardAudioExistsOnDisk(ctx, card.audio)) {
          usableCoveredRanges.push([start, start + duration]);
        }
        // P2: cross-restart recording seconds come from the wall-clock sidecar,
        // never from the accelerated video-window span.
        const sidecar =
          typeof card.audio === 'string' && card.audio.trim()
            ? this.readAudioChunkMeta(ctx, card.audio)
            : null;
        audioSeconds += positiveNumber(sidecar?.rawDurationSeconds) ?? duration;
      }
    }
    coveredAudioRanges.push(...usableCoveredRanges);
    const audioChunks = Math.max(audioChunkCount, ownedAudio.length);
    return {
      frames,
      cardIds: Array.from(new Set(cardIds)),
      audioChunkCount,
      pendingAudioChunks,
      failedAudioChunks,
      segmentCount,
      audioSeconds,
      audioChunks,
      coveredAudioRanges: mergeTimeRanges(coveredAudioRanges),
      captureAnchors,
      seq: Math.max(cards.length, frames + audioChunks),
      lastObservedAnchor
    };
  }

  /**
   * Find a same-video unfinished `web-auto` task to continue:
   * - explicit `resumeTaskId` wins when it matches the video (even if legacy);
   * - otherwise the most material/recent interrupted or re-opened `preparing`
   *   web-auto task for this video is adopted (never completed/archived).
   */
  private findResumableWebAutoTask(
    ctx: PluginKernelContext,
    input: {
      identity: DistillVideoIdentity;
      resumeTaskId?: string;
    }
  ): DistillTask | null {
    let tasks: DistillTask[] = [];
    try {
      tasks = ctx.tasks.listTasks({ kind: 'web_distill' });
    } catch {
      return null;
    }
    const resumableStatus = (task: DistillTask): boolean =>
      !task.archivedAt && task.status === 'preparing' && isResumableWebAutoTaskLike(task);
    const activeIds = new Set<string>();
    if (this.session && !this.session.stopped) activeIds.add(this.session.taskId);
    for (const bg of this.backgroundSessions.values()) {
      if (!bg.stopped && !bg.finalized) activeIds.add(bg.taskId);
    }
    for (const [id, tracked] of this.sessionsByTask) {
      if (tracked.stopped || tracked.finalized) continue;
      activeIds.add(id);
    }
    for (const id of this.finalizingSessions.keys()) activeIds.add(id);
    const preferred = input.resumeTaskId
      ? tasks.find((task) => task.id === input.resumeTaskId)
      : null;
    if (input.resumeTaskId) {
      // P1-02: an explicit resumeTaskId may ONLY return that exact ID. Never
      // fall back to another same-URL/same-day task and never widen identity
      // with a same-day OR match. Missing / unusable explicit IDs return null
      // (the caller rejects) instead of scanning candidates.
      if (!preferred) return null;
      return resumableStatus(preferred) && !activeIds.has(preferred.id) ? preferred : null;
    }
    const candidates = tasks.filter((task) => {
      if (!resumableStatus(task)) return false;
      if (activeIds.has(task.id)) return false;
      const candidateIdentity = normalizeDistillVideoIdentity({
        url: task.sourceUrl,
        mediaKey: task.mediaKey ?? null
      });
      return isSameDistillVideoIdentity(candidateIdentity, input.identity);
    });
    if (candidates.length === 0) return null;
    const score = (task: DistillTask): number => {
      const interrupted = task.interruptedAt ? 1 : 0;
      const material =
        (task.frameCount ?? 0) + (task.pendingAudioChunks ?? 0) + (task.audioChunkCount ?? 0);
      const updatedAt = Number.isFinite(Date.parse(task.updatedAt))
        ? Date.parse(task.updatedAt)
        : 0;
      const createdAt = Number.isFinite(Date.parse(task.createdAt))
        ? Date.parse(task.createdAt)
        : 0;
      return interrupted * 1e15 + material * 1e10 + updatedAt * 1e-3 + createdAt * 1e-6;
    };
    return [...candidates].sort((a, b) => score(b) - score(a))[0] ?? null;
  }

  private async buildResumedAutoCaptureBase(
    ctx: PluginKernelContext,
    task: DistillTask
  ): Promise<ResumedWebAutoBase> {
    const material = this.collectTaskMaterial(ctx, task);
    const asrMode: AsrMode = task.asrMode === 'offline' ? 'offline' : 'realtime';
    const asrProvider = parseAsrProvider(task.asrProvider) ?? this.resolveAsrProvider();
    const mediaTitle = normalizeMediaTitle(task.title);
    const mediaAuthor = null;
    const videoId = normalizeDistillVideoIdentity({
      url: task.sourceUrl,
      mediaKey: task.mediaKey ?? null
    }).videoId;
    // Restore the dedupe baseline from the latest persisted frame when the PNG
    // is still readable; otherwise degrade to an empty baseline (never fail).
    let lastVisual: VisualSignature | null = null;
    let lastSignature: FrameSignature | null = null;
    let lastDigest: string | null = null;
    const restoredTimeline: Array<{
      anchorSeconds: number;
      signature: VisualSignature;
      cardId?: string;
    }> = [];
    try {
      const taskCards = cardsForTask(ctx.store.listAllWithMeta(), task);
      const visuals = taskCards
        .filter(
          (card) =>
            isRealVisualCard(card) &&
            Boolean(card.image) &&
            (!card.taskId || card.taskId === task.id)
        )
        .sort(
          (a, b) =>
            (a.anchorSeconds ?? 0) - (b.anchorSeconds ?? 0) ||
            String(a.created).localeCompare(String(b.created))
        );
      // P1-11: remember which retained frame backs each timeline anchor so a
      // later replacement/delete can remove the stale revisit entry by cardId.
      const restoreProfile = task.contentProfile;
      for (const visual of visuals) {
        try {
          const png = fs.readFileSync(ctx.store.resolveAsset(visual.image));
          // P1-06: recovery signatures get the same profile / apparent video
          // geometry / viewport fallback flags as live capture so code_demo's
          // bottom row is not masked out by dHash on resume.
          const signature = extractVisualSignature(png, {
            videoWidth: visual.width > 0 ? visual.width : null,
            videoHeight: visual.height > 0 ? visual.height : null,
            viewportFallback: visual.captureSource === 'viewport',
            contentProfile: restoreProfile,
            subtitleMaskEnabled: restoreProfile !== 'code_demo'
          });
          if (!signature) continue;
          restoredTimeline.push({
            anchorSeconds: Math.max(0, Number(visual.anchorSeconds) || 0),
            signature,
            cardId: visual.id
          });
        } catch {
          // Unreadable historical PNG is skipped; recovery never fails.
        }
      }
      const latestVisual = visuals.at(-1);
      if (latestVisual) {
        const png = fs.readFileSync(ctx.store.resolveAsset(latestVisual.image));
        lastVisual = extractVisualSignature(png, {
          videoWidth: latestVisual.width > 0 ? latestVisual.width : null,
          videoHeight: latestVisual.height > 0 ? latestVisual.height : null,
          viewportFallback: latestVisual.captureSource === 'viewport',
          contentProfile: restoreProfile,
          subtitleMaskEnabled: restoreProfile !== 'code_demo'
        });
        lastSignature = frameSignature(png);
        lastDigest = lastSignature?.sha256 ?? null;
      }
    } catch {
      lastVisual = null;
      lastSignature = null;
      lastDigest = null;
    }
    return {
      task,
      frames: material.frames,
      pendingAudioChunks: material.pendingAudioChunks,
      failedAudioChunks: material.failedAudioChunks,
      audioChunkCount: material.audioChunkCount,
      segmentCount: material.segmentCount,
      cardIds: material.cardIds,
      seq: material.seq,
      audioSeconds: material.audioSeconds,
      audioChunks: material.audioChunks,
      coveredAudioRanges: material.coveredAudioRanges,
      capturedTimeline: restoredTimeline,
      captureAnchors: material.captureAnchors,
      lastObservedAnchor: material.lastObservedAnchor,
      lastVisual,
      lastSignature,
      lastDigest,
      skippedDuplicates: skippedDuplicatesFromTask(task),
      asrMode,
      asrProvider,
      frameLimitReached: task.frameLimitReached === true,
      replacedFrames: task.replacedFrames ?? 0,
      mediaTitle,
      mediaAuthor,
      videoId
    };
  }

  /**
   * One bounded, read-mostly startup scan. Any `web-auto` task still marked
   * `preparing` after a restart has no live session in this process, so it is
   * safely re-labelled as paused/resumable without changing its status enum.
   * Non-web offline work (local split / URL download) that was interrupted is
   * marked failed with a clear retry hint so it can never stay "备料中" forever.
   */
  recoverInterruptedTasksOnStartup(): {
    pausedWebAuto: number;
    failedOffline: number;
  } {
    const ctx = this.requireContext();
    if (!ctx) return { pausedWebAuto: 0, failedOffline: 0 };
    let tasks: DistillTask[] = [];
    try {
      tasks = ctx.tasks.listTasks();
    } catch {
      return { pausedWebAuto: 0, failedOffline: 0 };
    }
    const activeIds = new Set<string>();
    if (this.session && !this.session.stopped) activeIds.add(this.session.taskId);
    for (const bg of this.backgroundSessions.values()) {
      if (!bg.stopped && !bg.finalized) activeIds.add(bg.taskId);
    }
    for (const [id, tracked] of this.sessionsByTask) {
      if (tracked.stopped || tracked.finalized) continue;
      activeIds.add(id);
    }
    for (const id of this.finalizingSessions.keys()) activeIds.add(id);
    for (const id of this.activeSplits.keys()) activeIds.add(id);
    let pausedWebAuto = 0;
    let failedOffline = 0;
    for (const task of tasks) {
      if (task.archivedAt || activeIds.has(task.id)) continue;
      if (isTaskAwaitingStrategy(task)) continue;
      if (task.status !== 'preparing' && task.status !== 'queued') continue;
      const interrupted = this.markTaskInterrupted(task, 'startup');
      if (interrupted) pausedWebAuto += 1;
      else failedOffline += 1;
    }
    if (pausedWebAuto + failedOffline > 0) {
      ctx.log('video-distill-startup-recovery', { pausedWebAuto, failedOffline });
      ctx.events.emit('tasks:changed', {});
    }
    return { pausedWebAuto, failedOffline };
  }

  /** Mark one interrupted task; returns true for resumable web-auto tasks. */
  private markTaskInterrupted(
    task: DistillTask,
    reason: 'startup' | 'quit' | 'window-close'
  ): boolean {
    const ctx = this.ctx;
    if (!ctx) return false;
    const isWebAuto =
      task.kind === 'web_distill' &&
      task.status === 'preparing' &&
      (isResumableWebAutoTaskLike(task) ||
        (task.source === undefined &&
          LEGACY_LIVE_WEB_LABEL_PATTERN.test(task.progressLabel ?? '')));
    if (task.kind === 'web_distill' && OFFLINE_WEB_LABEL_PATTERN.test(task.progressLabel ?? '')) {
      patchTask(ctx, task.id, {
        status: 'failed',
        interruptedAt: new Date().toISOString(),
        progressLabel: '应用退出导致下载/拆分中断，可重新开始该任务',
        error: '应用退出导致离线下载任务中断；可重新提交该链接或改用本地视频拆分'
      });
      return false;
    }
    if (isWebAuto && task.kind === 'web_distill') {
      const material = this.collectTaskMaterial(ctx, task);
      const pending = material.pendingAudioChunks;
      const label = interruptedPausedLabel({
        frames: material.frames,
        pendingAudioChunks: pending
      });
      patchTask(ctx, task.id, {
        status: 'preparing',
        interruptedAt: new Date().toISOString(),
        progressLabel: label,
        frameCount: material.frames,
        pendingAudioChunks: pending,
        failedAudioChunks: material.failedAudioChunks,
        audioChunkCount: material.audioChunkCount,
        coverageNote: appendInterruptedCoverageNote(task, material.frames, pending),
        error: null,
        source: WEB_AUTO_CAPTURE_SOURCE
      });
      return true;
    }
    const label =
      reason === 'startup'
        ? '应用退出导致离线拆分中断，可重新提交原任务重试'
        : '应用退出导致离线任务中断，可重新提交重试';
    patchTask(ctx, task.id, {
      status: 'failed',
      interruptedAt: new Date().toISOString(),
      progressLabel: label,
      error: '应用退出导致离线任务中断；原文件未丢失，可重新开始该任务'
    });
    return false;
  }

  /**
   * Snapshot active sessions into the DB before windows/ASR may disappear.
   * Never changes the status enum for web-auto work; the persisted
   * `interruptedAt` marker + honest label make the queue show「已暂停」.
   */
  private persistActiveSessionsAsInterrupted(
    sessions: readonly AutoCaptureSession[],
    reason: 'quit' | 'window-close',
    options: { tailConfirmed?: boolean } = {}
  ): void {
    const ctx = this.ctx;
    if (!ctx) return;
    for (const session of sessions) {
      try {
        const live = ctx.tasks.getTask(session.taskId);
        if (!live || live.status === 'cancelled' || live.status === 'distilled') continue;
        if (isTaskAwaitingStrategy(live)) continue;
        if (live.kind !== 'web_distill') continue;
        const pendingAudio = Math.max(
          live.pendingAudioChunks ?? 0,
          session.audioPending + session.pendingAudioChunks
        );
        const frames = Math.max(live.frameCount, session.capturedFrames);
        const interruptedNote = appendInterruptedCoverageNote(live, frames, pendingAudio).replace(
          /应用退出中断：已保留 [\d]+ 帧 \/ [\d]+ 段待转写音频/,
          `应用退出中断（去重跳过 ${session.skippedDuplicates} 次）：已保留 ${frames} 帧 / ${pendingAudio} 段待转写音频`
        );
        const tailNote =
          options.tailConfirmed === false
            ? '关闭时尾段未确认：最后数秒音频可能仍在渲染器或传输中，已保留可续录。'
            : options.tailConfirmed === true
              ? '关闭前尾段落盘已确认。'
              : '';
        const finalInterruptedNote =
          tailNote && !interruptedNote.includes('尾段未确认')
            ? `${interruptedNote} ${tailNote}`
            : interruptedNote;
        const finalLabel =
          options.tailConfirmed === false
            ? `${interruptedPausedLabel({ frames, pendingAudioChunks: pendingAudio })}（尾段未确认）`
            : interruptedPausedLabel({ frames, pendingAudioChunks: pendingAudio });
        patchTask(ctx, session.taskId, {
          status: 'preparing',
          interruptedAt: new Date().toISOString(),
          progress: Math.min(live.progress, 95),
          progressLabel: finalLabel,
          frameCount: frames,
          segmentCount: Math.max(live.segmentCount, session.transcribedSegments),
          pendingAudioChunks: pendingAudio,
          failedAudioChunks: Math.max(live.failedAudioChunks ?? 0, session.failedAudioChunks),
          audioChunkCount: Math.max(live.audioChunkCount ?? 0, session.audioChunkCount),
          frameLimitReached: session.frameLimitReached,
          coverageNote: finalInterruptedNote,
          error: null
        });
      } catch (error) {
        ctx.log('video-distill-interrupt-persist-error', {
          taskId: session.taskId,
          reason,
          message: errorMessage(error)
        });
      }
    }
  }

  /** Tasks the queue can offer「继续蒸馏 / 结束备料」for. */
  listInterruptedWebAutoTasks(): InterruptedWebAutoTask[] {
    const ctx = this.requireContext();
    if (!ctx) return [];
    let tasks: DistillTask[] = [];
    try {
      tasks = ctx.tasks.listTasks({ kind: 'web_distill' });
    } catch {
      return [];
    }
    const activeIds = new Set<string>();
    if (this.session && !this.session.stopped) activeIds.add(this.session.taskId);
    for (const bg of this.backgroundSessions.values()) {
      if (!bg.stopped && !bg.finalized) activeIds.add(bg.taskId);
    }
    for (const [id, tracked] of this.sessionsByTask) {
      if (tracked.stopped || tracked.finalized) continue;
      activeIds.add(id);
    }
    for (const id of this.finalizingSessions.keys()) activeIds.add(id);
    const out: InterruptedWebAutoTask[] = [];
    for (const task of tasks) {
      if (task.status !== 'preparing' || task.archivedAt || activeIds.has(task.id)) continue;
      if (isTaskAwaitingStrategy(task)) continue;
      if (!isResumableWebAutoTaskLike(task)) continue;
      const identity = normalizeDistillVideoIdentity({
        url: task.sourceUrl,
        mediaKey: task.mediaKey ?? null
      });
      const material = this.collectTaskMaterial(ctx, task);
      out.push({
        task,
        identity,
        pendingAudioChunks: material.pendingAudioChunks
      });
    }
    return out;
  }

  /**
   * Explicit「结束备料（提交转写）」: seal existing material without more
   * recording. Pending audio rows go through offline ASR; a task with no
   * pending audio converges straight to ready_for_agent.
   */
  async finishInterruptedPreparation(
    taskId: string,
    options: { asyncOfflineAsr?: boolean } = {}
  ): Promise<DistillTaskActionResult & { offlineAsrTriggered?: boolean; code?: string }> {
    const ctx = this.requireContext();
    if (!ctx) return { ok: false, error: 'video-distill 插件尚未初始化' };
    const id = nonEmpty(taskId);
    if (!id) return { ok: false, error: '缺少任务 ID' };
    if (this.disposing) return { ok: false, error: '应用正在退出，暂不接受新任务' };
    const task = ctx.tasks.getTask(id);
    if (!task) return { ok: false, error: `任务不存在：${id}` };
    if (isTaskAwaitingStrategy(task)) {
      return {
        ok: false,
        task,
        code: 'AWAITING_STRATEGY',
        error: '该任务正在等待预采样策略确认，请调用 continue_capture 继续采集或移除任务'
      };
    }
    if (task.kind !== 'web_distill') {
      return { ok: false, error: '只有网页后台蒸馏任务支持结束备料' };
    }
    if (task.archivedAt || !isResumableWebAutoTaskLike(task)) {
      return { ok: false, task, error: '只有未归档的网页自动蒸馏任务支持结束备料' };
    }
    if (!task.interruptedAt) {
      return { ok: false, task, error: '该任务当前未处于中断暂停状态，无需结束备料' };
    }
    if (task.status !== 'preparing') {
      return { ok: false, task, error: `任务当前状态为 ${task.status}，无需结束备料` };
    }
    if (this.isTaskActivelyCapturing(id)) {
      return { ok: false, task, error: '该任务仍在实时采集，请先停止后台蒸馏' };
    }
    // P1-04: offline ASR and a capture session must be mutually exclusive per
    // task. A running ASR batch is not a reason to refuse sealing, but it must
    // hold the shared lock instead of racing a new live recording.
    if (this.runningOfflineAsr.has(id)) {
      if (options.asyncOfflineAsr) {
        return {
          ok: true,
          task,
          offlineAsrTriggered: true,
          message: '该任务的离线 ASR 正在后台运行，请通过 get_task 轮询结果'
        };
      }
      return { ok: false, task, error: '该任务的离线 ASR 正在运行，请稍候或等待其完成' };
    }
    const material = this.collectTaskMaterial(ctx, task);
    const effectiveMaterial = material;
    if (
      effectiveMaterial.frames <= 0 &&
      effectiveMaterial.segmentCount <= 0 &&
      effectiveMaterial.audioChunkCount <= 0
    ) {
      // P1-03: never标注 a zero-material task as ready; the paused marker must
      // stay so the queue keeps offering「继续蒸馏」.
      return {
        ok: false,
        task,
        error: '该任务还没有有效素材（画面、录音或转写），无法结束备料；请先继续蒸馏或补录'
      };
    }
    const totalSaved = (task.pendingAudioChunks ?? 0) + (task.failedAudioChunks ?? 0);
    if (
      effectiveMaterial.pendingAudioChunks > 0 ||
      effectiveMaterial.failedAudioChunks > 0 ||
      totalSaved > 0
    ) {
      if (options.asyncOfflineAsr) {
        const leaseResult = acquireTaskOperationLease(
          'video-distill-task',
          id,
          `finish-prep-asr:${crypto.randomUUID()}`,
          'asr'
        );
        if (!leaseResult.ok) {
          if (leaseResult.holder.kind === 'asr') {
            return {
              ok: true,
              task: ctx.tasks.getTask(id) ?? task,
              offlineAsrTriggered: true,
              message: '该任务的离线 ASR 正在后台运行，请通过 get_task 轮询结果'
            };
          }
          return { ok: false, task, error: '任务正被其他操作占用，请稍后重试' };
        }
        const lease = leaseResult.lease;
        void Promise.resolve()
          .then(() => runWithTaskOperationLease(lease, () => this.runOfflineAsr(id)))
          .then((result) => {
            if (result.ok && result.task) {
              const liveAfterAsr = ctx.tasks.getTask(id);
              if (liveAfterAsr && liveAfterAsr.status !== 'preparing') {
                ctx.tasks.updateTask({ id, interruptedAt: null });
              }
            }
          })
          .catch((error: unknown) => {
            const live = ctx.tasks.getTask(id);
            if (live && live.status !== 'cancelled' && live.status !== 'failed') {
              try {
                ctx.tasks.updateTask({
                  id,
                  status: 'failed',
                  error: `离线转写异常：${error instanceof Error ? error.message : String(error)}`
                });
              } catch {
                // Best effort only.
              }
            }
            ctx.log('finish-prep-offline-asr-error', {
              taskId: id,
              message: error instanceof Error ? error.message : String(error)
            });
          })
          .finally(() => {
            releaseTaskOperationLease(lease);
            ctx.events.emit('tasks:changed', { taskId: id });
          });
        ctx.events.emit('tasks:changed', { taskId: id });
        return {
          ok: true,
          task: ctx.tasks.getTask(id) ?? task,
          offlineAsrTriggered: true,
          message: '已受理后台离线转写，请通过 get_task 轮询结果'
        };
      }
      const result = await this.runOfflineAsr(id);
      if (result.ok && result.task) {
        // P1-03: only a genuinely finished run leaves `preparing`; an ok:false
        // result must keep `interruptedAt` so the resume menu does not vanish.
        const liveAfterAsr = ctx.tasks.getTask(id);
        if (liveAfterAsr && liveAfterAsr.status !== 'preparing') {
          ctx.tasks.updateTask({ id, interruptedAt: null });
          result.task = ctx.tasks.getTask(id) ?? result.task;
        }
      }
      return result;
    }
    const packId = isPackId(task.packId)
      ? task.packId
      : this.allocatePackIdForTask(ctx, id, task.day, task.course, task.sourceUrl, task.mediaKey);
    const cards = cardsForTask(ctx.store.listAllWithMeta(), task);
    const pack = this.buildPackForCards(ctx, cards, packId);
    const updated = patchTask(ctx, id, {
      status: 'ready_for_agent',
      packId,
      progress: 100,
      progressLabel: '已结束备料，等待 Agent 蒸馏',
      frameCount: pack?.manifest.counts.scenes ?? effectiveMaterial.frames,
      segmentCount: pack?.manifest.counts.segments ?? effectiveMaterial.segmentCount,
      pendingAudioChunks: 0,
      failedAudioChunks: 0,
      audioChunkCount: effectiveMaterial.audioChunkCount,
      durationSeconds:
        pack?.manifest.duration_s ??
        resolveAuthoritativeDurationSeconds([
          task.durationSeconds,
          ...cards.map((card) => card.durationSeconds)
        ]),
      interruptedAt: null,
      error: null
    });
    if (!updated) return { ok: false, error: '更新任务失败' };
    return {
      ok: true,
      task: updated,
      offlineAsrTriggered: false,
      message: '已结束备料，现有素材已进入待蒸馏'
    };
  }

  private nextSessionGeneration(taskId: string): number {
    const next = (this.latestSessionGenerationByTask.get(taskId) ?? 0) + 1;
    this.latestSessionGenerationByTask.set(taskId, next);
    return next;
  }

  /**
   * P1-01: busy state must reflect a really recording / finalizing session.
   * A leftover stopped object in `sessionsByTask` (kept for drain accounting)
   * must never block a second resume or「结束备料」.
   */
  private isTaskActivelyCapturing(taskId: string): boolean {
    const live = this.session;
    if (live && live.taskId === taskId && !live.stopped && !live.finalized) return true;
    for (const bg of this.backgroundSessions.values()) {
      if (bg.taskId === taskId && !bg.stopped && !bg.finalized) return true;
    }
    const finalizing = this.finalizingSessions.get(taskId);
    // A finalizing session still holds the audio reception / drain window, so
    // it is busy until it settles (even though its interval is stopped).
    if (finalizing && !finalizing.finalized) return true;
    const tracked = this.sessionsByTask.get(taskId);
    return Boolean(tracked && !tracked.stopped && !tracked.finalized);
  }

  /** End-of-session cleanup keyed by object identity (never by taskId alone). */
  private forgetSessionIfCurrent(session: AutoCaptureSession): void {
    if (this.session === session) this.session = null;
    if (this.backgroundSessions.get(session.captureSessionId) === session) {
      this.backgroundSessions.delete(session.captureSessionId);
    }
    const tracked = this.sessionsByTask.get(session.taskId);
    if (tracked === session) this.sessionsByTask.delete(session.taskId);
    const finalizing = this.finalizingSessions.get(session.taskId);
    if (finalizing === session) this.finalizingSessions.delete(session.taskId);
  }

  /** True while `session` is still the newest session started for its taskId. */
  private isCurrentSession(session: AutoCaptureSession): boolean {
    return this.latestSessionGenerationByTask.get(session.taskId) === session.generation;
  }

  /**
   * Astra #02-09: a lesson switch with auto-finalize off must keep the capture
   * session alive (suspended), never mark it permanently closed. When the user
   * comes back to the task's own lesson, resume so new audio chunks are
   * accepted again instead of `自动蒸馏已结束，音频分片未接收`.
   */
  private resumeSuspendedSessionForLesson(
    ctx: PluginKernelContext,
    session: AutoCaptureSession,
    chunkCourseUrl: string,
    chunkMediaKey?: string | null
  ): void {
    if (!session.suspendedForLessonSwitch || !chunkCourseUrl) return;
    if (session.mediaKey && chunkMediaKey && session.mediaKey !== chunkMediaKey.trim()) return;
    if (!session.url || !isSameLessonUrl(chunkCourseUrl, session.url)) return;
    session.suspendedForLessonSwitch = false;
    session.suspendedAt = null;
    session.pendingLessonUrl = null;
    session.awaitingLessonOwner = false;
    ctx.log('video-distill-session-resumed-on-lesson-return', {
      taskId: session.taskId,
      captureSessionId: session.captureSessionId,
      generation: session.generation,
      courseUrl: session.url
    });
  }

  /**
   * Astra #02-09: with auto-finalize off, a lesson-switch tail only ends the
   * current lesson segment. Reception must be reopened immediately so a later
   * return to the owning lesson can continue recording.
   */
  private applyLessonSwitchTailPolicy(
    session: AutoCaptureSession,
    payload: DistillAudioChunkPayload
  ): void {
    if (
      payload.final !== true ||
      (payload.splitReason !== 'lesson_switch' && payload.splitReason !== 'media_switch')
    ) {
      return;
    }
    if (session.autoFinalizeOnLessonSwitch) return;
    session.suspendedForLessonSwitch = true;
    session.suspendedAt = Date.now();
    session.finalChunkReceived = false;
    session.receptionClosed = false;
  }

  private sealFinalTailChunk(
    session: AutoCaptureSession,
    payload: DistillAudioChunkPayload,
    options: {
      payloadFlushRequestId: string;
      chunkSeq: number | null;
      sameCaptureSession: boolean;
      fingerprint?: {
        videoStartSeconds: number;
        videoEndSeconds: number;
        durationSeconds: number;
        playbackRate: number;
        wavSha256: string | null;
      };
    }
  ): void {
    if (options.payloadFlushRequestId) {
      session.pendingFinalFlushIds.delete(options.payloadFlushRequestId);
      session.acceptedFinalFlushIds.add(options.payloadFlushRequestId);
    }
    if (options.chunkSeq !== null && options.sameCaptureSession && options.fingerprint) {
      session.seenChunkSeq.add(options.chunkSeq);
      session.acceptedChunkFingerprints.set(options.chunkSeq, {
        ...options.fingerprint,
        final: true
      });
    }
    session.finalChunkReceived = true;
    session.tailWindowOpen = false;
    session.tailWindowDeadlineAt = null;
    session.receptionClosed = true;
    session.lastChunkAt = Date.now();
    this.notifyReception(session);
    this.applyLessonSwitchTailPolicy(session, payload);
  }

  /**
   * P1-2: task patches from a session that has been superseded by a newer
   * session on the same taskId are dropped (chunks still land in SQLite).
   */
  private patchSessionTask(
    ctx: PluginKernelContext,
    session: AutoCaptureSession,
    patch: Omit<UpdateDistillTaskInput, 'id'>
  ): DistillTask | null {
    if (!this.isCurrentSession(session)) return null;
    return patchTask(ctx, session.taskId, patch);
  }

  private resolveAsrProvider(explicit?: unknown): AsrProvider {
    let settingsProvider: unknown;
    try {
      settingsProvider = this.options.getDefaultAsrProvider?.();
    } catch {
      settingsProvider = undefined;
    }
    const transcriberName = `${this.ctx?.transcriber.name ?? ''} ${
      this.ctx?.transcriber.detail ?? ''
    }`.toLowerCase();
    const fallback: AsrProvider = transcriberName.includes('openai')
      ? 'openai-api'
      : transcriberName.includes('macos-speech') || transcriberName.includes('speech')
        ? 'macos-speech'
        : 'local-whisper';
    return resolveDispatchAsrProvider({
      explicit,
      settingsProvider,
      envPreference: process.env.STUDYDESK_TRANSCRIBER,
      fallback
    });
  }

  private resolveDefaultMaxFrames(): number {
    try {
      const value = this.options.getDefaultMaxFrames?.();
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
        return value;
      }
    } catch {
      // fall back to unlimited
    }
    return 0;
  }

  private resolveTaskMaxFrames(
    explicit: unknown,
    profile?: DistillContentPresetId
  ): { ok: true; maxFrames: number } | { ok: false; error: string } {
    if (explicit !== undefined && explicit !== null) {
      if (typeof explicit !== 'number' || !Number.isSafeInteger(explicit) || explicit < 0) {
        return { ok: false, error: 'maxFrames 必须是非负安全整数（0 表示不限帧数）' };
      }
      if (profile === 'audio_only' && explicit > 0) {
        return { ok: false, error: 'audio_only 纯音频模式不支持正数 maxFrames' };
      }
      return { ok: true, maxFrames: explicit };
    }
    if (profile === 'audio_only') return { ok: true, maxFrames: 0 };
    return { ok: true, maxFrames: this.resolveDefaultMaxFrames() };
  }

  private resolveDefaultCaptureAudio(): boolean {
    try {
      const value = this.options.getDefaultCaptureAudio?.();
      return value === undefined ? false : value === true;
    } catch {
      return false;
    }
  }

  private resolveFfmpegLocationForYtDlp(): string | null {
    const configured =
      typeof this.options.ffmpegBin === 'string' && this.options.ffmpegBin.trim()
        ? this.options.ffmpegBin.trim()
        : undefined;
    const resolved = resolveMediaBinary('ffmpeg', {
      ...(configured ? { configuredPath: configured } : {})
    });
    if (!resolved) return null;
    const base = path.basename(resolved).toLowerCase();
    if (base === 'ffmpeg' || base.startsWith('ffmpeg.exe')) return path.dirname(resolved);
    return resolved;
  }

  private chunkMetaPath(audioAbs: string): string {
    return `${audioAbs}.meta.json`;
  }

  private audioChunkStore(ctx: PluginKernelContext): TaskAudioChunkStoreLike | null {
    return taskAudioChunkStoreOf(ctx.tasks);
  }

  /**
   * Astra #02-07 / #06 P0-01: single-card retry must honour the owning task's
   * locked ASR provider instead of falling back to the global settings default.
   *
   * All decisions are made from the SAME card snapshot read here:
   * - proven standalone manual note → `ownership: 'standalone'`, `provider: null`
   *   (only this case may use the caller's default engine);
   * - bound to an existing task with a known lock → that lock;
   * - missing task, query failure, multi-owner / multi-lock conflict, unknown
   *   lock, corrupt metadata or unavailable service → fail-closed with a clear
   *   error and a forced local provider (never `openai-api`, never omitted).
   */
  resolveCardAsrProviderForRetry(
    cardId: string,
    options: { taskIdHint?: string | null } = {}
  ): CardAsrRetryResolution {
    const failClosed = (
      reason: string,
      error: string,
      taskId: string | null,
      localHint?: unknown
    ): CardAsrRetryResolution => ({
      ok: false,
      ownership: 'unknown',
      provider: localAsrProviderFor(localHint) ?? 'local-whisper',
      taskId,
      reason,
      error
    });
    const ctx = this.requireContext();
    if (!ctx) {
      return failClosed(
        'service_unavailable',
        'video-distill 插件尚未初始化，无法确认卡片 ASR 归属，已拒绝回落到全局默认引擎',
        null
      );
    }
    const id = nonEmpty(cardId);
    if (!id) return failClosed('missing_card_id', '缺少卡片 ID，无法确认 ASR 归属', null);
    let card: CardWithMeta | null = null;
    try {
      card = ctx.store.readCardWithMeta(id);
    } catch (error) {
      return failClosed('card_read_failed', `读取卡片失败：${errorMessage(error)}`, null);
    }
    if (!card) {
      return failClosed('card_missing', '卡片不存在或已删除，无法确认 ASR 归属', null);
    }
    const snapshotCard = card;
    const explicitCardTaskId = nonEmpty(snapshotCard.taskId);
    const hintTaskId = nonEmpty(options.taskIdHint);
    if (explicitCardTaskId && hintTaskId && explicitCardTaskId !== hintTaskId) {
      return failClosed(
        'task_hint_conflict',
        `卡片绑定任务 ${explicitCardTaskId} 与捕获上下文任务 ${hintTaskId} 冲突`,
        explicitCardTaskId
      );
    }
    const cardTaskId = explicitCardTaskId || hintTaskId;
    const bindingFor = (taskId: string | null): CardAudioRetryBinding => {
      const audioResolved = resolveStoreAudioRel(ctx, snapshotCard.audio);
      return {
        day: snapshotCard.day,
        cardId: snapshotCard.id,
        taskId,
        canonicalAudioPath: audioResolved?.rel ?? '',
        audioVersion: audioResolved?.exists ? computeAudioFileVersion(audioResolved.abs) : null,
        course: snapshotCard.course || snapshotCard.courseUrl || '',
        courseUrl: snapshotCard.courseUrl || ''
      };
    };
    const privacy = this.inspectAudioSidecarPrivacy(ctx, snapshotCard.audio ?? '');
    if (privacy.state === 'unreadable') {
      return failClosed(
        'privacy_marker_unreadable',
        '卡片音频元数据损坏，无法确认本地隐私标记或历史任务归属',
        cardTaskId || null
      );
    }
    const sidecarProvider = privacy.state === 'ok' ? privacy.localProvider : null;
    const sidecarTaskId = privacy.state === 'ok' ? privacy.taskId : '';
    if (cardTaskId && sidecarTaskId && cardTaskId !== sidecarTaskId) {
      return failClosed(
        'sidecar_task_conflict',
        `卡片绑定任务 ${cardTaskId} 与音频元数据任务 ${sidecarTaskId} 冲突`,
        cardTaskId,
        sidecarProvider
      );
    }
    const chunkStore = this.audioChunkStore(ctx);
    if (!chunkStore || typeof chunkStore.listAudioChunksByCardId !== 'function') {
      return failClosed(
        'chunk_store_unavailable',
        '任务音频分片存储不可用，无法确认卡片归属',
        cardTaskId || sidecarTaskId || null,
        sidecarProvider
      );
    }
    let chunkRows: TaskAudioChunkRecord[] = [];
    try {
      chunkRows = chunkStore.listAudioChunksByCardId(id) ?? [];
    } catch (error) {
      return failClosed(
        'chunk_query_failed',
        `查询卡片音频归属失败：${errorMessage(error)}`,
        cardTaskId || sidecarTaskId || null,
        sidecarProvider
      );
    }
    let malformedRow = false;
    const ownerIds = new Set<string>();
    const rowProviders = new Set<AsrProvider>();
    for (const row of chunkRows) {
      const owner = nonEmpty(row.taskId);
      if (!owner) {
        malformedRow = true;
        break;
      }
      ownerIds.add(owner);
      if (
        row.asrProvider !== undefined &&
        row.asrProvider !== null &&
        String(row.asrProvider).trim()
      ) {
        const provider = parseAsrProvider(row.asrProvider);
        if (!provider) {
          return failClosed(
            'unknown_chunk_lock',
            `任务分片 ${row.id} 的 ASR 锁无法识别，已按 fail-closed 处理`,
            owner,
            sidecarProvider
          );
        }
        rowProviders.add(provider);
      }
    }
    if (malformedRow) {
      return failClosed(
        'malformed_chunk_owner',
        '卡片音频分片缺少任务归属，无法确认是否绑定本地任务',
        cardTaskId || sidecarTaskId || null,
        sidecarProvider
      );
    }
    if (ownerIds.size > 1) {
      return failClosed(
        'owner_conflict',
        `卡片音频分片关联多个任务（${Array.from(ownerIds).join(', ')}），已拒绝回落到全局远程引擎`,
        cardTaskId || null,
        sidecarProvider
      );
    }
    const soleOwner = ownerIds.size === 1 ? Array.from(ownerIds)[0]! : '';
    if (cardTaskId && soleOwner && soleOwner !== cardTaskId) {
      return failClosed(
        'owner_conflict',
        `卡片绑定任务 ${cardTaskId} 与分片归属任务 ${soleOwner} 冲突`,
        cardTaskId,
        sidecarProvider
      );
    }
    if (sidecarTaskId && soleOwner && soleOwner !== sidecarTaskId) {
      return failClosed(
        'owner_conflict',
        `音频元数据任务 ${sidecarTaskId} 与分片归属任务 ${soleOwner} 冲突`,
        soleOwner,
        sidecarProvider
      );
    }
    if (rowProviders.size > 1) {
      return failClosed(
        'chunk_lock_conflict',
        `卡片音频分片的 ASR 锁冲突（${Array.from(rowProviders).join(', ')}）`,
        cardTaskId || soleOwner || sidecarTaskId || null,
        sidecarProvider ??
          Array.from(rowProviders).find((provider) => provider !== 'openai-api') ??
          null
      );
    }
    const rowProvider = rowProviders.size === 1 ? Array.from(rowProviders)[0]! : null;
    const effectiveTaskId = cardTaskId || soleOwner || sidecarTaskId;
    if (effectiveTaskId) {
      let task: DistillTask | null = null;
      try {
        task = ctx.tasks.getTask(effectiveTaskId);
      } catch (error) {
        return failClosed(
          'task_query_failed',
          `读取任务 ${effectiveTaskId} 失败：${errorMessage(error)}`,
          effectiveTaskId,
          sidecarProvider ?? rowProvider
        );
      }
      if (!task) {
        return failClosed(
          'task_missing',
          `卡片绑定的任务 ${effectiveTaskId} 已不存在；已保留本地隐私锁并拒绝回落到全局远程引擎`,
          effectiveTaskId,
          sidecarProvider ?? rowProvider
        );
      }
      let taskProvider: AsrProvider | null = null;
      if (
        task.asrProvider !== undefined &&
        task.asrProvider !== null &&
        String(task.asrProvider).trim() !== ''
      ) {
        taskProvider = parseAsrProvider(task.asrProvider);
        if (!taskProvider) {
          return failClosed(
            'unknown_task_lock',
            `任务 ${task.id} 的 ASR 锁无法识别，已按 fail-closed 处理`,
            task.id,
            sidecarProvider ?? rowProvider
          );
        }
      }
      if (!taskProvider) {
        return failClosed(
          'task_lock_missing',
          `任务 ${task.id} 未记录可识别的 ASR 锁，已按 fail-closed 处理`,
          task.id,
          sidecarProvider ?? rowProvider
        );
      }
      if (rowProvider && rowProvider !== taskProvider) {
        return failClosed(
          'chunk_lock_conflict',
          `任务锁 ${taskProvider} 与分片锁 ${rowProvider} 不一致`,
          task.id,
          sidecarProvider ?? localAsrProviderFor(rowProvider) ?? localAsrProviderFor(taskProvider)
        );
      }
      if (sidecarProvider && taskProvider === 'openai-api') {
        return failClosed(
          'task_lock_conflict',
          '卡片带有本地隐私标记，但任务锁为远程引擎，已按本地隐私 fail-closed 处理',
          task.id,
          sidecarProvider
        );
      }
      return {
        ok: true,
        ownership: 'task',
        provider: sidecarProvider ?? taskProvider,
        taskId: task.id,
        binding: bindingFor(task.id)
      };
    }
    if (sidecarProvider) {
      // The task row may have been deleted or its card.task_id cleared; the
      // durable sidecar privacy marker keeps the recording local.
      return {
        ok: true,
        ownership: 'task',
        provider: sidecarProvider,
        taskId: null,
        binding: bindingFor(null)
      };
    }
    const captureKind = privacy.state === 'ok' ? privacy.captureKind : null;
    if (snapshotCard.track === 'manual' && captureKind !== 'web_distill') {
      return {
        ok: true,
        ownership: 'standalone',
        provider: null,
        taskId: null,
        binding: bindingFor(null)
      };
    }
    return failClosed(
      'ownership_unknown',
      '无法证实卡片为独立手记（缺少任务归属或本地隐私标记），已拒绝回落到全局远程引擎',
      sidecarTaskId || null
    );
  }

  private inspectAudioSidecarPrivacy(
    ctx: PluginKernelContext,
    audioRelative: string
  ):
    | { state: 'missing' }
    | { state: 'unreadable' }
    | {
        state: 'ok';
        localProvider: AsrProvider | null;
        taskId: string;
        captureKind: 'web_distill' | 'manual' | null;
      } {
    const rel = nonEmpty(audioRelative);
    if (!rel) return { state: 'missing' };
    let metaAbs: string | null = null;
    try {
      metaAbs = this.resolveSidecarMetaPath(ctx, rel);
    } catch {
      return { state: 'unreadable' };
    }
    if (!metaAbs) return { state: 'missing' };
    try {
      const parsed = JSON.parse(fs.readFileSync(metaAbs, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { state: 'unreadable' };
      }
      const record = parsed as Record<string, unknown>;
      const rawProvider = record.asrProvider;
      const declaredProvider = parseAsrProvider(rawProvider);
      if (
        rawProvider !== undefined &&
        rawProvider !== null &&
        rawProvider !== '' &&
        declaredProvider === null
      ) {
        return { state: 'unreadable' };
      }
      const localOnly = record.asrLocalOnly === true;
      const localProvider = localOnly
        ? (localAsrProviderFor(declaredProvider) ?? 'local-whisper')
        : localAsrProviderFor(declaredProvider);
      return {
        state: 'ok',
        localProvider,
        taskId: typeof record.taskId === 'string' ? record.taskId.trim() : '',
        captureKind:
          record.captureKind === 'web_distill' || record.captureKind === 'manual'
            ? record.captureKind
            : null
      };
    } catch {
      return { state: 'unreadable' };
    }
  }

  /**
   * Persist a durable local-privacy marker on the card's audio sidecar so a
   * deleted task (or cleared card.taskId) can never turn local audio into an
   * apparently standalone note that falls back to a global remote engine.
   */
  private persistLocalAsrPrivacyMarker(
    ctx: PluginKernelContext,
    audioRelative: string,
    provider: unknown
  ): void {
    const local = localAsrProviderFor(provider);
    if (!local) return;
    const rel = nonEmpty(audioRelative);
    if (!rel) return;
    try {
      const audioAbs = ctx.store.resolveAsset(rel);
      const metaAbs = this.chunkMetaPath(audioAbs);
      let raw: Record<string, unknown>;
      if (fs.existsSync(metaAbs)) {
        const parsed = JSON.parse(fs.readFileSync(metaAbs, 'utf8')) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        raw = parsed as Record<string, unknown>;
      } else {
        raw = {
          version: 1,
          taskId: '',
          cardId: '',
          playbackRate: 1,
          rawDurationSeconds: 0,
          videoStartSeconds: 0,
          videoEndSeconds: 0,
          normalized: false
        };
      }
      raw.asrProvider = local;
      raw.asrLocalOnly = true;
      fs.writeFileSync(metaAbs, JSON.stringify(raw), 'utf8');
    } catch (error) {
      ctx.log('video-distill-audio-privacy-marker-error', {
        audio: rel,
        message: errorMessage(error)
      });
    }
  }

  private writeAudioChunkMeta(
    ctx: PluginKernelContext,
    audioRelative: string,
    meta: AudioChunkMetaRecord
  ): void {
    try {
      const metaAbs = this.chunkMetaPath(ctx.store.resolveAsset(audioRelative));
      fs.writeFileSync(metaAbs, JSON.stringify(meta), 'utf8');
    } catch (error) {
      ctx.log('video-distill-audio-meta-write-error', {
        taskId: meta.taskId,
        cardId: meta.cardId,
        message: errorMessage(error)
      });
    }
  }

  private resolveSidecarMetaPath(ctx: PluginKernelContext, audioRelative: string): string | null {
    const audioAbs = ctx.store.resolveAsset(audioRelative);
    const direct = this.chunkMetaPath(audioAbs);
    if (fs.existsSync(direct)) return direct;
    // Astra R2 P1-2: if background transcription converted `card.webm` to `card.wav`,
    // the original sidecar still lives at `<stem>.<origExt>.meta.json` in the same dir.
    const ext = path.extname(audioAbs).toLowerCase();
    if (ext === '.wav') {
      const stem = audioAbs.slice(0, -ext.length).replace(/-asr$/i, '');
      for (const origExt of ['.webm', '.ogg', '.m4a', '.mp3', '.mp4']) {
        const sibling = this.chunkMetaPath(`${stem}${origExt}`);
        if (fs.existsSync(sibling)) return sibling;
      }
    }
    return null;
  }

  private readAudioChunkMeta(
    ctx: PluginKernelContext,
    audioRelative: string
  ): AudioChunkMetaRecord | null {
    try {
      const metaAbs = this.resolveSidecarMetaPath(ctx, audioRelative);
      if (!metaAbs) return null;
      const parsed = JSON.parse(
        fs.readFileSync(metaAbs, 'utf8')
      ) as Partial<AudioChunkMetaRecord> & {
        rateSegments?: unknown[];
      };
      if (parsed.version !== 1) return null;
      const rawRateSegments = Array.isArray(parsed.rateSegments) ? parsed.rateSegments : [];
      // Astra R2 P1-2: accept BOTH `main.ts` wall-clock segments (`wallStartMs/wallEndMs`)
      // and pre-normalized relative-second segments (`audioStart/audioEnd`).
      const wallRaw: Array<{
        wallStartMs: number;
        wallEndMs: number;
        videoStart: number;
        videoEnd?: number;
        playbackRate: number;
        paused?: boolean;
      }> = [];
      const relativeRaw: ExtensionRateSegmentMeta[] = [];
      for (const entry of rawRateSegments) {
        if (!entry || typeof entry !== 'object') continue;
        const rec = entry as unknown as Record<string, unknown>;
        const videoStart = Number(rec.videoStart);
        const videoEnd = rec.videoEnd !== undefined ? Number(rec.videoEnd) : Number.NaN;
        const rawRate = Number(rec.playbackRate);
        const playbackRate = Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 1;
        const paused = rec.paused === true;
        if (!Number.isFinite(videoStart)) continue;
        const wallStartMs = Number(rec.wallStartMs);
        const wallEndMs = Number(rec.wallEndMs);
        if (
          Number.isFinite(wallStartMs) &&
          Number.isFinite(wallEndMs) &&
          wallEndMs >= wallStartMs
        ) {
          wallRaw.push({
            wallStartMs,
            wallEndMs,
            videoStart: Math.max(0, videoStart),
            ...(Number.isFinite(videoEnd)
              ? { videoEnd: Math.max(Math.max(0, videoStart), videoEnd) }
              : {}),
            playbackRate,
            ...(paused ? { paused: true } : {})
          });
          continue;
        }
        const audioStart = Number(rec.audioStart);
        const audioEnd = Number(rec.audioEnd);
        if (Number.isFinite(audioStart) && Number.isFinite(audioEnd) && audioEnd >= audioStart) {
          relativeRaw.push({
            audioStart: Math.max(0, audioStart),
            audioEnd: Math.max(Math.max(0, audioStart), audioEnd),
            videoStart: Math.max(0, videoStart),
            ...(Number.isFinite(videoEnd)
              ? { videoEnd: Math.max(Math.max(0, videoStart), videoEnd) }
              : {}),
            playbackRate,
            ...(paused ? { paused: true } : {})
          });
        }
      }
      let rateSegments: ExtensionRateSegmentMeta[] | undefined;
      if (wallRaw.length > 0) {
        wallRaw.sort((a, b) => a.wallStartMs - b.wallStartMs);
        const wallZeroMs = wallRaw[0]!.wallStartMs;
        rateSegments = wallRaw.map((seg) => ({
          audioStart: Math.max(0, (seg.wallStartMs - wallZeroMs) / 1000),
          audioEnd: Math.max(0, (seg.wallEndMs - wallZeroMs) / 1000),
          videoStart: seg.videoStart,
          ...(seg.videoEnd !== undefined ? { videoEnd: seg.videoEnd } : {}),
          playbackRate: seg.playbackRate,
          ...(seg.paused ? { paused: true } : {})
        }));
      } else if (relativeRaw.length > 0) {
        relativeRaw.sort((a, b) => a.audioStart - b.audioStart);
        rateSegments = relativeRaw;
      }
      return {
        version: 1,
        taskId: String(parsed.taskId ?? ''),
        cardId: String(parsed.cardId ?? ''),
        ...(typeof parsed.sessionId === 'string' && parsed.sessionId.trim()
          ? { sessionId: parsed.sessionId.trim() }
          : {}),
        ...(parsed.captureKind === 'web_distill' || parsed.captureKind === 'manual'
          ? { captureKind: parsed.captureKind }
          : {}),
        playbackRate: clampPlaybackRate(parsed.playbackRate ?? 1),
        rawDurationSeconds: Number(parsed.rawDurationSeconds) || 0,
        videoStartSeconds: Number(parsed.videoStartSeconds) || 0,
        videoEndSeconds: Number(parsed.videoEndSeconds) || 0,
        normalized: parsed.normalized === true,
        ...(typeof parsed.asrNormalizedTo1x === 'boolean'
          ? { asrNormalizedTo1x: parsed.asrNormalizedTo1x }
          : {}),
        ...(rateSegments && rateSegments.length > 0 ? { rateSegments } : {}),
        ...(parseAsrProvider(parsed.asrProvider)
          ? { asrProvider: parseAsrProvider(parsed.asrProvider)! }
          : {}),
        ...(parsed.asrLocalOnly === true ? { asrLocalOnly: true } : {}),
        ...(parsed.fullSource === true ? { fullSource: true } : {})
      };
    } catch {
      return null;
    }
  }

  private computeAudioDrainTimeoutMs(pendingChunks: number): number {
    const override = this.options.audioStopTimeoutMs;
    if (typeof override === 'number' && Number.isFinite(override) && override > 0) return override;
    const chunks = Math.max(1, Math.floor(pendingChunks));
    return Math.min(
      AUDIO_DRAIN_MAX_TIMEOUT_MS,
      Math.max(
        AUDIO_DRAIN_MIN_TIMEOUT_MS,
        chunks * AUDIO_DRAIN_PER_CHUNK_TIMEOUT_MS + AUDIO_DRAIN_SLACK_TIMEOUT_MS
      )
    );
  }

  private launchBackground(label: string, fn: () => Promise<void>): void {
    const ctx = this.ctx;
    if (!ctx) return;
    void ctx.safeRun('video-distill', label, fn).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      ctx.log('video-distill-background-error', { label, message });
    });
  }

  async submitLocalVideo(
    input: SubmitLocalVideoInput,
    trusted?: {
      relativeDir?: string | null;
      expectedSha256?: string | null;
      expectedBytes?: number | null;
      retryTaskId?: string | null;
    }
  ): Promise<DistillTaskActionResult> {
    const root = this.options.getVaultRoot?.();
    return root
      ? withVaultVideoLock(root, () => this.submitLocalVideoLocked(input, trusted))
      : this.submitLocalVideoLocked(input, trusted);
  }

  /**
   * Queue-facing local video split that forces offline ASR and awaits the real
   * split completion before resolving so concurrency slots cannot leak early.
   */
  async prepareLocalVideoForQueue(
    input: SubmitLocalVideoInput,
    trusted?: {
      relativeDir?: string | null;
      expectedSha256?: string | null;
      expectedBytes?: number | null;
      retryTaskId?: string | null;
    },
    options: { signal?: AbortSignal; abortMode?: 'pause' | 'cancel' } = {}
  ): Promise<QueuePreparedResult> {
    if (options.signal?.aborted) {
      return {
        ok: false,
        task: null,
        needsOfflineAsr: false,
        aborted: true,
        reasonCode: options.abortMode === 'cancel' ? 'canceled_by_user' : 'paused_by_user',
        reasonText: options.abortMode === 'cancel' ? '已取消' : '已暂停，点继续恢复',
        rateLimited: false,
        eligibleForWebFallback: false
      };
    }
    const queueInput: SubmitLocalVideoInput = {
      ...input,
      runAsr: input.runAsr !== false,
      asrMode: 'offline'
    };
    let capturedWork: Promise<void> | null = null;
    const internal = {
      signal: options.signal,
      abortMode: options.abortMode ?? 'cancel',
      onWorkPromise: (work: Promise<void>): void => {
        capturedWork = work;
      }
    };
    const root = this.options.getVaultRoot?.();
    const started = root
      ? await withVaultVideoLock(root, () =>
          this.submitLocalVideoLocked(queueInput, trusted, internal)
        )
      : await this.submitLocalVideoLocked(queueInput, trusted, internal);
    if (!started.ok || !started.task) {
      const errorText = sanitizeUserErrorSummary(started.error ?? '本地视频拆分失败', 120);
      const isMissing = /不存在|无法访问|missing|ENOENT/i.test(errorText);
      return {
        ok: false,
        task: started.task ?? null,
        needsOfflineAsr: false,
        aborted: false,
        reasonCode: isMissing ? 'local_file_missing' : 'download_failed',
        reasonText: isMissing ? '本地文件不可访问' : errorText || '本地视频拆分失败',
        rateLimited: false,
        eligibleForWebFallback: false
      };
    }
    if (capturedWork) await capturedWork;
    const ctx = this.requireContext();
    const finalTask = ctx?.tasks.getTask(started.task.id) ?? started.task;
    if (options.signal?.aborted) {
      return {
        ok: false,
        task: finalTask,
        needsOfflineAsr: false,
        aborted: true,
        reasonCode: options.abortMode === 'cancel' ? 'canceled_by_user' : 'paused_by_user',
        reasonText: options.abortMode === 'cancel' ? '已取消' : '已暂停，点继续恢复',
        rateLimited: false,
        eligibleForWebFallback: false
      };
    }
    if (finalTask.status === 'cancelled') {
      return {
        ok: false,
        task: finalTask,
        needsOfflineAsr: false,
        aborted: true,
        reasonCode: 'canceled_by_user',
        reasonText: '已取消',
        rateLimited: false,
        eligibleForWebFallback: false
      };
    }
    if (finalTask.status === 'failed') {
      return {
        ok: false,
        task: finalTask,
        needsOfflineAsr: false,
        aborted: false,
        reasonCode: 'download_failed',
        reasonText:
          sanitizeUserErrorSummary(finalTask.error ?? '本地视频拆分失败', 120) ||
          '本地视频拆分失败',
        rateLimited: false,
        eligibleForWebFallback: false
      };
    }
    if (isTaskAwaitingStrategy(finalTask)) {
      return {
        ok: true,
        task: finalTask,
        needsOfflineAsr: false,
        aborted: false,
        reasonCode: 'awaiting_strategy',
        reasonText: '预采样完成，等待选择蒸馏策略',
        rateLimited: false,
        eligibleForWebFallback: false
      };
    }
    if (finalTask.status !== 'ready_for_agent' && finalTask.status !== 'distilled') {
      return {
        ok: false,
        task: finalTask,
        needsOfflineAsr: false,
        aborted: false,
        reasonCode: 'download_failed',
        reasonText:
          sanitizeUserErrorSummary(finalTask.error ?? '本地视频拆分尚未进入就绪态', 120) ||
          '本地视频拆分尚未进入就绪态',
        rateLimited: false,
        eligibleForWebFallback: false
      };
    }
    const needsOfflineAsr =
      finalTask.asrMode === 'offline' &&
      finalTask.captureAudio !== false &&
      (finalTask.pendingAudioChunks ?? 0) > 0;
    return {
      ok: true,
      task: finalTask,
      needsOfflineAsr,
      aborted: false,
      reasonCode: null,
      reasonText: null,
      rateLimited: false,
      eligibleForWebFallback: false
    };
  }

  private async submitLocalVideoLocked(
    input: SubmitLocalVideoInput,
    trusted?: {
      relativeDir?: string | null;
      expectedSha256?: string | null;
      expectedBytes?: number | null;
      retryTaskId?: string | null;
    },
    internal?: {
      signal?: AbortSignal;
      abortMode?: 'pause' | 'cancel';
      onWorkPromise?: (work: Promise<void>) => void;
    }
  ): Promise<DistillTaskActionResult> {
    const ctx = this.requireContext();
    if (!ctx) return { ok: false, error: 'video-distill 插件尚未初始化' };
    if (this.disposing || this.shutdownTailFlush) {
      return { ok: false, error: '应用正在退出，暂不接受新任务' };
    }
    const rawMode: unknown = input.frameMode;
    if (rawMode !== undefined && rawMode !== null && !isFrameMode(rawMode)) {
      return { ok: false, error: 'frameMode 必须是 scene / interval / hybrid 之一' };
    }
    const rawDetectionMode: unknown = input.detectionMode;
    if (
      rawDetectionMode !== undefined &&
      rawDetectionMode !== null &&
      !isFrameMode(rawDetectionMode)
    ) {
      return { ok: false, error: 'detectionMode 必须是 scene / interval / hybrid 之一' };
    }
    const rawSensitivity: unknown = input.sensitivity;
    if (
      rawSensitivity !== undefined &&
      rawSensitivity !== null &&
      !isSceneSensitivityValue(rawSensitivity)
    ) {
      return { ok: false, error: 'sensitivity 必须是 low / medium / high 之一' };
    }
    const rawHostingMode: unknown = input.hostingMode;
    if (
      rawHostingMode !== undefined &&
      rawHostingMode !== null &&
      rawHostingMode !== 'move' &&
      rawHostingMode !== 'copy'
    ) {
      return { ok: false, error: 'hostingMode 必须是 move / copy 之一' };
    }
    const validation = validateVideoFile(input.filePath, input.contentProfile === 'audio_only');
    if (!validation.ok) return { ok: false, error: validation.error };
    const originalPath = validation.resolved;
    const hostingMode: LocalVideoHostingMode = rawHostingMode === 'copy' ? 'copy' : 'move';
    const profile = isDistillContentPresetId(input.contentProfile)
      ? input.contentProfile
      : undefined;
    const hasCallerStrategy =
      Boolean(profile) ||
      input.contentUseAdvanced !== undefined ||
      rawMode != null ||
      rawDetectionMode != null ||
      rawSensitivity != null ||
      input.intervalSeconds !== undefined;
    const title = nonEmpty(input.title) || path.basename(originalPath, path.extname(originalPath));
    const course = nonEmpty(input.course) || title;
    const lesson = nonEmpty(input.lesson) || title;
    const subject = nonEmpty(input.subject);

    let vaultRoot: string | null = null;
    if (typeof this.options.getVaultRoot === 'function') {
      try {
        const candidate = this.options.getVaultRoot();
        vaultRoot = typeof candidate === 'string' && candidate.trim() ? candidate.trim() : null;
      } catch (error) {
        return { ok: false, error: `读取 Vault 路径失败：${errorMessage(error)}` };
      }
    }

    const previous = trusted?.retryTaskId ? ctx.tasks.getTask(trusted.retryTaskId) : null;
    if (
      previous &&
      (previous.frameCount ||
        previous.segmentCount ||
        previous.audioChunkCount ||
        previous.hasAudio ||
        previous.cardIds?.length ||
        previous.audioCardIds?.length)
    ) {
      return { ok: false, error: '原任务已有素材，请在任务详情中继续处理' };
    }
    const previousIsRetryable = Boolean(
      previous &&
        previous.kind === 'local_video' &&
        (previous.status === 'failed' || previous.status === 'cancelled')
    );
    const effectiveProfile =
      profile ??
      (!hasCallerStrategy && previousIsRetryable && previous?.contentProfile
        ? previous.contentProfile
        : undefined);
    const maxFramesResolution =
      input.maxFrames !== undefined
        ? this.resolveTaskMaxFrames(input.maxFrames, effectiveProfile)
        : !hasCallerStrategy &&
            previousIsRetryable &&
            previous?.maxFrames !== undefined &&
            previous?.maxFrames !== null &&
            effectiveProfile !== 'audio_only'
          ? { ok: true as const, maxFrames: previous.maxFrames }
          : this.resolveTaskMaxFrames(undefined, effectiveProfile);
    if (!maxFramesResolution.ok) return { ok: false, error: maxFramesResolution.error };
    const resolvedMaxFrames = maxFramesResolution.maxFrames;
    const resolvedSplit = resolveLocalVideoSplitParams(
      !hasCallerStrategy && previousIsRetryable && previous
        ? {
            contentProfile: previous.contentProfile,
            contentUseAdvanced: previous.contentUseAdvanced,
            detectionMode: previous.detectionMode,
            sensitivity: previous.sensitivity,
            intervalSeconds: previous.intervalSeconds
          }
        : {
            contentProfile: effectiveProfile,
            contentUseAdvanced: input.contentUseAdvanced,
            frameMode: rawMode,
            detectionMode: rawDetectionMode,
            sensitivity: rawSensitivity,
            intervalSeconds: input.intervalSeconds
          }
    );

    let filePath = originalPath;
    let sourceUrl = pathToFileURL(originalPath).href;
    let videoStorage: VideoStorageMode = 'external';
    let vaultVideoRelPath: string | null = null;
    let vaultVideoSha256: string | null = null;
    let vaultVideoBytes: number | null = null;
    let sourceOriginalPath: string | null = null;

    if (vaultRoot && (profile !== 'audio_only' || isAllowedVideoExtension(originalPath))) {
      const hosted = await hostLocalVideoToVaultLocked({
        vaultRoot,
        sourcePath: originalPath,
        relativeDir: trusted?.relativeDir,
        expectedSha256: trusted?.expectedSha256,
        expectedBytes: trusted?.expectedBytes,
        mode: hostingMode,
        trashFile: this.options.trashFile
      });
      if (!hosted.ok) {
        return { ok: false, error: `托管本地视频到 Vault 失败：${hosted.error}` };
      }
      filePath = hosted.absPath;
      sourceUrl = pathToFileURL(hosted.absPath).href;
      videoStorage = hostingMode === 'copy' ? 'vault-copy' : 'vault-move';
      vaultVideoRelPath = hosted.relPath;
      vaultVideoSha256 = hosted.sha256;
      vaultVideoBytes = hosted.bytes;
      sourceOriginalPath = originalPath;
    }

    const day = ctx.getDay();
    const preSample = input.preSample === true;
    const asrMode: AsrMode = input.asrMode === 'offline' ? 'offline' : 'realtime';
    const asrProvider = this.resolveAsrProvider(input.asrProvider);
    const initialPreSampleState: TaskPreviewState | null = preSample
      ? {
          phase: 'sampling',
          targetSeconds: resolvePreSampleWindow(null).targetSeconds,
          sourceMode: 'local_video',
          sourceRef: filePath,
          frameCount: 0,
          transcriptReady: false,
          updatedAt: new Date().toISOString()
        }
      : null;
    const canRetry =
      previous &&
      previous.kind === 'local_video' &&
      (previous.status === 'failed' || previous.status === 'cancelled') &&
      (!previous.vaultVideoSha256 || previous.vaultVideoSha256 === vaultVideoSha256);
    const created = canRetry
      ? ctx.tasks.updateTask({
          id: previous.id,
          status: preSample ? 'preparing' : 'queued',
          error: null,
          progress: 0,
          progressLabel: preSample ? '已登记，准备预采样本地视频' : '已登记，等待后台拆分',
          localPath: filePath,
          sourceUrl,
          ...(effectiveProfile ? { contentProfile: effectiveProfile } : {}),
          contentUseAdvanced: resolvedSplit.contentUseAdvanced,
          detectionMode: resolvedSplit.detectionMode ?? null,
          sensitivity: resolvedSplit.sensitivity ?? null,
          intervalSeconds: resolvedSplit.intervalSeconds,
          maxFrames: resolvedMaxFrames,
          preview: initialPreSampleState
        })!
      : ctx.tasks.createTask({
          kind: 'local_video',
          ...(effectiveProfile ? { contentProfile: effectiveProfile } : {}),
          contentUseAdvanced: resolvedSplit.contentUseAdvanced,
          ...(resolvedSplit.detectionMode ? { detectionMode: resolvedSplit.detectionMode } : {}),
          ...(resolvedSplit.sensitivity ? { sensitivity: resolvedSplit.sensitivity } : {}),
          intervalSeconds: resolvedSplit.intervalSeconds,
          maxFrames: resolvedMaxFrames,
          status: 'preparing',
          title,
          subject,
          course,
          lesson,
          sourceUrl,
          localPath: filePath,
          day,
          progress: 0,
          progressLabel: preSample ? '已登记，准备预采样本地视频' : '已登记，等待后台拆分',
          asrMode,
          asrProvider,
          pendingAudioChunks: 0,
          failedAudioChunks: 0,
          audioChunkCount: 0,
          frameLimitReached: false,
          ...(initialPreSampleState ? { preview: initialPreSampleState } : {})
        } as Parameters<typeof ctx.tasks.createTask>[0]);
    const assignedPackId =
      created.packId ?? this.allocatePackIdForTask(ctx, created.id, day, course, sourceUrl);
    const task = ctx.tasks.updateTask({
      id: created.id,
      packId: assignedPackId,
      ...(vaultVideoRelPath
        ? {
            videoStorage,
            vaultVideoRelPath,
            vaultVideoSha256,
            vaultVideoBytes,
            sourceOriginalPath
          }
        : {})
    }) ??
      ctx.tasks.getTask(created.id) ?? { ...created, packId: assignedPackId };
    ctx.events.emit('tasks:changed', { taskId: task.id });
    const controller = new AbortController();
    const externalSignal = internal?.signal;
    const onExternalAbort = (): void => {
      controller.abort();
    };
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    this.activeSplits.set(task.id, controller);
    const runSplit = async (): Promise<void> => {
      try {
        if (preSample) {
          const previewResult = await runPreviewSplit({
            ctx,
            task: {
              ...task,
              ...(effectiveProfile ? { contentProfile: effectiveProfile } : {})
            },
            filePath,
            userDataDir: ctx.userDataDir,
            course,
            contentProfile: effectiveProfile,
            captureAudio: true,
            runAsr: input.runAsr !== false,
            asrProvider,
            signal: controller.signal,
            isCancelled: () => {
              const live = ctx.tasks.getTask(task.id);
              return !live || live.status === 'cancelled';
            }
          });
          if (controller.signal.aborted) {
            const live = ctx.tasks.getTask(task.id);
            if (live?.status === 'cancelled') {
              cleanupPreviewArtifacts(ctx.userDataDir, task.id);
            } else if (live && internal?.abortMode === 'pause') {
              patchTask(ctx, task.id, {
                progressLabel: '已暂停，点继续恢复',
                interruptedAt: new Date().toISOString()
              });
            }
            return;
          }
          // Release activeSplits BEFORE publishing awaiting_strategy so callers
          // observing awaiting_strategy never hit a stale running lock.
          if (this.activeSplits.get(task.id) === controller) this.activeSplits.delete(task.id);
          const live = ctx.tasks.getTask(task.id);
          if (!live || live.status === 'cancelled') {
            cleanupPreviewArtifacts(ctx.userDataDir, task.id);
            return;
          }
          patchTask(ctx, task.id, {
            status: 'preparing',
            progress: 100,
            progressLabel: '预采样完成，等待选择蒸馏策略',
            durationSeconds: previewResult.durationSeconds ?? live.durationSeconds,
            interruptedAt: null,
            error: null,
            preview: {
              phase: 'awaiting_strategy',
              targetSeconds: previewResult.targetSeconds,
              capturedSeconds: previewResult.capturedSeconds,
              sourceMode: 'local_video',
              sourceRef: filePath,
              frameCount: previewResult.frameCount,
              transcriptReady: previewResult.transcriptReady,
              transcriptError: previewResult.transcriptError,
              updatedAt: new Date().toISOString()
            }
          });
          return;
        }
        await runLocalVideoSplitSafe({
          ctx,
          task: {
            ...task,
            ...(effectiveProfile ? { contentProfile: effectiveProfile } : {})
          },
          filePath,
          sourceUrl,
          day,
          title,
          subject,
          course,
          lesson,
          contentProfile: effectiveProfile,
          contentUseAdvanced: resolvedSplit.contentUseAdvanced,
          frameMode: resolvedSplit.frameMode,
          detectionMode: resolvedSplit.detectionMode,
          sensitivity: resolvedSplit.sensitivity,
          intervalSeconds: resolvedSplit.intervalSeconds,
          maxFrames: resolvedMaxFrames,
          runAsr: input.runAsr !== false && asrMode === 'realtime',
          asrMode,
          asrProvider,
          captureAudio: true,
          ...(this.options.resolveLocalFallbackProvider
            ? { resolveLocalFallbackProvider: this.options.resolveLocalFallbackProvider }
            : {}),
          origin: 'local_video',
          signal: controller.signal,
          isCancelled: () => {
            const live = ctx.tasks.getTask(task.id);
            return !live || live.status === 'cancelled';
          }
        });
        if (controller.signal.aborted && internal?.abortMode === 'pause') {
          const live = ctx.tasks.getTask(task.id);
          if (live && (live.status === 'preparing' || live.status === 'queued')) {
            patchTask(ctx, task.id, {
              progressLabel: '已暂停，点继续恢复',
              interruptedAt: new Date().toISOString()
            });
          }
        }
      } catch (error) {
        if (error instanceof SplitCancelledError || controller.signal.aborted) {
          const live = ctx.tasks.getTask(task.id);
          if (live?.status === 'cancelled') {
            cleanupPreviewArtifacts(ctx.userDataDir, task.id);
          }
          return;
        }
        if (preSample) {
          cleanupPreviewArtifacts(ctx.userDataDir, task.id);
          const live = ctx.tasks.getTask(task.id);
          if (live && live.status !== 'cancelled') {
            patchTask(ctx, task.id, {
              status: 'failed',
              progressLabel: '预采样失败',
              preview: null,
              error: errorMessage(error)
            });
          }
          ctx.log('video-distill-presample-failed', {
            taskId: task.id,
            sourceMode: 'local_video',
            message: errorMessage(error)
          });
          return;
        }
        throw error;
      } finally {
        externalSignal?.removeEventListener('abort', onExternalAbort);
        if (this.activeSplits.get(task.id) === controller) this.activeSplits.delete(task.id);
      }
    };
    if (internal?.onWorkPromise) {
      internal.onWorkPromise(runSplit());
    } else {
      this.launchBackground(`local-video:${task.id}`, runSplit);
    }
    return { ok: true, task };
  }

  /**
   * Resolves the Vault root for a task's hosted video. Hosting new uploads only
   * happens when the injected `getVaultRoot` option exists; resolving/verifying
   * already-hosted tasks may fall back to the plugin kernel's `vaultRoot`.
   */
  private resolveVaultRootForTask(task: DistillTask): string | null {
    if (typeof this.options.getVaultRoot === 'function') {
      try {
        const root = this.options.getVaultRoot();
        return typeof root === 'string' && root.trim() ? root.trim() : null;
      } catch {
        return null;
      }
    }
    const contextRoot = this.ctx?.vaultRoot;
    if (typeof contextRoot === 'string' && contextRoot.trim()) return contextRoot.trim();
    if (typeof task.localPath === 'string' && task.localPath.trim()) {
      const resolved = path.resolve(task.localPath.trim());
      const parts = resolved.split(path.sep);
      if (
        parts.length >= 4 &&
        parts[parts.length - 2] === 'videos' &&
        parts[parts.length - 3] === 'media'
      ) {
        const root = parts.slice(0, parts.length - 3).join(path.sep) || path.parse(resolved).root;
        if (root) return root;
      }
    }
    return null;
  }

  /**
   * Server-side video target resolver for Wave 2 IPC. Prefers the Vault-hosted
   * relative path (`resolveVaultHostedVideoPath`), otherwise validates
   * `localPath` with lstat + the video extension whitelist.
   */
  resolveTaskVideoTarget(taskId: string): ResolveTaskVideoTargetResult {
    const ctx = this.requireContext();
    if (!ctx) {
      return {
        ok: false,
        absPath: null,
        displayName: null,
        missing: true,
        videoStorage: 'external',
        error: 'video-distill 插件尚未初始化'
      };
    }
    const id = nonEmpty(taskId);
    if (!id) {
      return {
        ok: false,
        absPath: null,
        displayName: null,
        missing: true,
        videoStorage: 'external',
        error: '缺少任务 ID'
      };
    }
    const task = ctx.tasks.getTask(id);
    if (!task) {
      return {
        ok: false,
        absPath: null,
        displayName: null,
        missing: true,
        videoStorage: 'external',
        error: `任务不存在：${id}`
      };
    }
    const videoStorage = normalizeVideoStorageMode(task.videoStorage);
    const relPath = typeof task.vaultVideoRelPath === 'string' ? task.vaultVideoRelPath.trim() : '';
    if (relPath) {
      const vaultRoot = this.resolveVaultRootForTask(task);
      if (!vaultRoot) {
        return {
          ok: false,
          absPath: null,
          displayName: safeBasenameForDisplay(relPath),
          missing: true,
          videoStorage,
          error: '无法确定 Vault 根目录，无法解析托管视频'
        };
      }
      const resolved = resolveVaultHostedVideoPath(vaultRoot, relPath);
      if (!resolved.ok) {
        return {
          ok: false,
          absPath: null,
          displayName: safeBasenameForDisplay(relPath),
          missing: true,
          videoStorage,
          error: resolved.error
        };
      }
      if (!resolved.exists) {
        return {
          ok: false,
          absPath: null,
          displayName: resolved.displayName,
          missing: true,
          videoStorage,
          error: '托管视频文件不存在或已被移走'
        };
      }
      return {
        ok: true,
        absPath: resolved.absPath,
        displayName: resolved.displayName,
        missing: false,
        videoStorage
      };
    }

    const localPath = typeof task.localPath === 'string' ? task.localPath.trim() : '';
    if (!localPath) {
      return {
        ok: false,
        absPath: null,
        displayName: null,
        missing: true,
        videoStorage,
        error: '任务没有可用的本地视频路径'
      };
    }
    const validation = validateVideoFile(localPath);
    if (!validation.ok) {
      return {
        ok: false,
        absPath: null,
        displayName: safeBasenameForDisplay(localPath),
        missing: true,
        videoStorage,
        error: validation.error
      };
    }
    return {
      ok: true,
      absPath: validation.resolved,
      displayName: safeBasenameForDisplay(validation.resolved),
      missing: false,
      videoStorage
    };
  }

  /**
   * Re-links a local-video task to a new source file. Hosts it when requested
   * explicitly or when the task already used Vault hosting, and never deletes
   * the previous Vault video.
   */
  async relinkLocalVideo(
    taskId: string,
    newFilePath: string,
    hostingMode?: LocalVideoHostingMode
  ): Promise<RelinkLocalVideoResult> {
    const task = this.requireContext()?.tasks.getTask(taskId);
    const root = task ? this.resolveVaultRootForTask(task) : this.options.getVaultRoot?.();
    return root
      ? withVaultVideoLock(root, () =>
          this.relinkLocalVideoLocked(taskId, newFilePath, hostingMode)
        )
      : this.relinkLocalVideoLocked(taskId, newFilePath, hostingMode);
  }

  private async relinkLocalVideoLocked(
    taskId: string,
    newFilePath: string,
    hostingMode?: LocalVideoHostingMode
  ): Promise<RelinkLocalVideoResult> {
    const ctx = this.requireContext();
    if (!ctx) return { ok: false, error: 'video-distill 插件尚未初始化' };
    if (this.disposing) return { ok: false, error: '应用正在退出，暂不接受新任务' };
    const id = nonEmpty(taskId);
    if (!id) return { ok: false, error: '缺少任务 ID' };
    if (hostingMode !== undefined && hostingMode !== 'move' && hostingMode !== 'copy') {
      return { ok: false, error: 'hostingMode 必须是 move / copy 之一' };
    }
    const task = ctx.tasks.getTask(id);
    if (!task) return { ok: false, error: `任务不存在：${id}` };
    if (task.kind !== 'local_video') {
      return { ok: false, error: '仅本地视频任务支持重新定位源文件' };
    }
    const validation = validateVideoFile(newFilePath);
    if (!validation.ok) return { ok: false, error: validation.error };
    const resolvedNewPath = validation.resolved;

    const previousStorage = normalizeVideoStorageMode(task.videoStorage);
    const shouldHost = hostingMode !== undefined || previousStorage !== 'external';
    const mode: LocalVideoHostingMode = hostingMode ?? 'copy';

    const blocked = guardTaskMutationWhileLeased({
      taskId: id,
      action: 'update',
      patch: {
        localPath: resolvedNewPath,
        sourceUrl: pathToFileURL(resolvedNewPath).href,
        videoStorage: shouldHost ? (mode === 'copy' ? 'vault-copy' : 'vault-move') : 'external',
        vaultVideoRelPath: null,
        vaultVideoSha256: null,
        vaultVideoBytes: null,
        sourceOriginalPath: resolvedNewPath
      }
    });
    if (blocked) return { ok: false, error: blocked };
    if (task.vaultVideoSha256 || task.vaultVideoBytes != null) {
      const digest = await computeVideoFileSha256(resolvedNewPath);
      if (
        !digest.ok ||
        (task.vaultVideoSha256 && digest.sha256 !== task.vaultVideoSha256) ||
        (task.vaultVideoBytes != null && digest.bytes !== task.vaultVideoBytes)
      ) {
        return {
          ok: false,
          error: '所选文件与原视频内容不一致，请重新选择原文件或新建本地视频任务'
        };
      }
    }

    let activePath = resolvedNewPath;
    let sourceUrl = pathToFileURL(resolvedNewPath).href;
    let videoStorage: VideoStorageMode = 'external';
    let vaultVideoRelPath: string | null = null;
    let vaultVideoSha256: string | null = null;
    let vaultVideoBytes: number | null = null;
    let sourceOriginalPath: string | null = null;
    let hosted = false;
    let reused = false;

    if (shouldHost) {
      const vaultRoot = this.resolveVaultRootForTask(task);
      if (!vaultRoot) {
        return { ok: false, error: '未配置 Vault 根目录，无法托管视频' };
      }
      const hostedResult = await hostLocalVideoToVaultLocked({
        vaultRoot,
        sourcePath: resolvedNewPath,
        mode,
        expectedSha256: task.vaultVideoSha256,
        expectedBytes: task.vaultVideoBytes,
        trashFile: this.options.trashFile
      });
      if (!hostedResult.ok) {
        return { ok: false, error: `托管本地视频到 Vault 失败：${hostedResult.error}` };
      }
      activePath = hostedResult.absPath;
      sourceUrl = pathToFileURL(hostedResult.absPath).href;
      videoStorage = mode === 'copy' ? 'vault-copy' : 'vault-move';
      vaultVideoRelPath = hostedResult.relPath;
      vaultVideoSha256 = hostedResult.sha256;
      vaultVideoBytes = hostedResult.bytes;
      sourceOriginalPath = resolvedNewPath;
      hosted = true;
      reused = hostedResult.reused;
    }

    const updated = ctx.tasks.updateTask({
      id,
      localPath: activePath,
      sourceUrl,
      videoStorage,
      vaultVideoRelPath,
      vaultVideoSha256,
      vaultVideoBytes,
      sourceOriginalPath
    });
    if (!updated) return { ok: false, error: '更新任务视频路径失败（任务可能已被删除）' };
    ctx.events.emit('tasks:changed', { taskId: id });
    return {
      ok: true,
      task: updated,
      absPath: activePath,
      displayName: safeBasenameForDisplay(activePath),
      videoStorage,
      hosted,
      reused
    };
  }

  /**
   * Builds a safe external-browser jump URL for a `web_distill` task/frame.
   * When `cardId` is supplied it must belong to the task and its `courseUrl` /
   * `anchorSeconds` take precedence over task-level fields.
   */
  resolveTaskWebJump(
    taskId: string,
    opts: { seconds?: number; cardId?: string } = {}
  ): ResolveTaskWebJumpResult {
    const ctx = this.requireContext();
    if (!ctx) return { ok: false, error: 'video-distill 插件尚未初始化' };
    const id = nonEmpty(taskId);
    if (!id) return { ok: false, error: '缺少任务 ID' };
    const task = ctx.tasks.getTask(id);
    if (!task) return { ok: false, error: `任务不存在：${id}` };
    if (task.kind !== 'web_distill') {
      return { ok: false, error: '仅网页视频任务支持跳转原网页' };
    }

    let rawUrl = typeof task.sourceUrl === 'string' ? task.sourceUrl.trim() : '';
    let seconds = opts?.seconds;
    const cardId = nonEmpty(opts?.cardId);
    if (cardId) {
      let ownedCard: { courseUrl?: string; anchorSeconds?: number } | undefined;
      try {
        const dayCards = task.day ? (ctx.store.listDay(task.day) ?? []) : [];
        const allCards =
          typeof ctx.store.listAllWithMeta === 'function' ? ctx.store.listAllWithMeta() : [];
        const seen = new Set<string>();
        const candidates = [...dayCards, ...allCards].filter((card) => {
          if (seen.has(card.id)) return false;
          seen.add(card.id);
          return true;
        });
        ownedCard = candidates.find(
          (card) =>
            card.id === cardId &&
            (card.taskId === task.id || (!card.taskId && task.cardIds?.includes(cardId)))
        );
      } catch {
        ownedCard = undefined;
      }
      if (!ownedCard) {
        return { ok: false, error: '该画面不属于此任务，已拒绝跳转' };
      }
      const cardUrl = typeof ownedCard.courseUrl === 'string' ? ownedCard.courseUrl.trim() : '';
      if (cardUrl) rawUrl = cardUrl;
      if (
        typeof ownedCard.anchorSeconds === 'number' &&
        Number.isFinite(ownedCard.anchorSeconds) &&
        ownedCard.anchorSeconds >= 0
      ) {
        seconds = Math.floor(ownedCard.anchorSeconds);
      }
    }

    const durationSeconds =
      typeof task.durationSeconds === 'number' &&
      Number.isFinite(task.durationSeconds) &&
      task.durationSeconds > 0
        ? task.durationSeconds
        : undefined;
    const jump = buildWebSourceJumpUrl(rawUrl, {
      ...(seconds !== undefined ? { seconds } : {}),
      ...(durationSeconds !== undefined ? { durationSeconds } : {})
    });
    if (!jump.ok) return { ok: false, error: jump.error };
    return {
      ok: true,
      url: jump.url,
      timestampApplied: jump.timestampApplied,
      platform: jump.platform
    };
  }

  /**
   * Preflight guard for an explicit, user-confirmed trash of a Vault-hosted
   * video. Default task deletion never calls this or deletes video files.
   */
  async canSafelyTrashTaskVaultVideo(taskId: string): Promise<CanSafelyTrashTaskVaultVideoResult> {
    const deny = (
      error: string,
      extra: Partial<CanSafelyTrashTaskVaultVideoResult> = {}
    ): CanSafelyTrashTaskVaultVideoResult => ({
      ok: false,
      safe: false,
      allowed: false,
      ...extra,
      error
    });
    const ctx = this.requireContext();
    if (!ctx) return deny('video-distill 插件尚未初始化');
    const id = nonEmpty(taskId);
    if (!id) return deny('缺少任务 ID');
    const task = ctx.tasks.getTask(id);
    if (!task) return deny(`任务不存在：${id}`);

    const videoStorage = normalizeVideoStorageMode(task.videoStorage);
    const relPath = typeof task.vaultVideoRelPath === 'string' ? task.vaultVideoRelPath.trim() : '';
    const baseFields: Partial<CanSafelyTrashTaskVaultVideoResult> = {
      relPath: relPath || null,
      sha256: task.vaultVideoSha256 ?? null,
      bytes: task.vaultVideoBytes ?? null
    };
    if (videoStorage !== 'vault-move' && videoStorage !== 'vault-copy') {
      return deny('任务未使用 Vault 托管视频', baseFields);
    }
    if (!relPath) return deny('任务缺少托管视频相对路径', baseFields);

    const vaultRoot = this.resolveVaultRootForTask(task);
    if (!vaultRoot) return deny('无法确定 Vault 根目录', baseFields);
    const resolved = resolveVaultHostedVideoPath(vaultRoot, relPath);
    if (!resolved.ok) return deny(resolved.error, baseFields);
    if (!resolved.exists) {
      return deny('托管视频文件不存在', { ...baseFields, absPath: null });
    }

    let referenceCount: number;
    try {
      const taskStore = ctx.tasks as unknown as {
        countTasksReferencingVaultVideo?: (rel: string, excludeTaskId?: string) => number;
      };
      if (typeof taskStore.countTasksReferencingVaultVideo === 'function') {
        referenceCount = taskStore.countTasksReferencingVaultVideo(relPath, id);
      } else {
        referenceCount = ctx.tasks
          .listTasks()
          .filter(
            (entry) =>
              entry.id !== id &&
              typeof entry.vaultVideoRelPath === 'string' &&
              entry.vaultVideoRelPath.trim() === relPath
          ).length;
      }
    } catch (error) {
      return deny(`检查视频引用失败：${errorMessage(error)}`, {
        ...baseFields,
        absPath: resolved.absPath
      });
    }
    try {
      const targetReal = fs.realpathSync(resolved.absPath);
      referenceCount += ctx.tasks.listTasks().filter((entry) => {
        if (entry.id === id || entry.vaultVideoRelPath?.trim() === relPath || !entry.localPath)
          return false;
        try {
          return fs.realpathSync(entry.localPath) === targetReal;
        } catch {
          return false;
        }
      }).length;
    } catch {
      return deny('无法确认视频引用', baseFields);
    }
    if (!Number.isFinite(referenceCount) || referenceCount > 0) {
      return deny(
        referenceCount > 0
          ? `仍有 ${referenceCount} 个其他任务引用该托管视频`
          : '无法确认该托管视频是否被其他任务引用',
        { ...baseFields, absPath: resolved.absPath }
      );
    }

    const expectedSha =
      typeof task.vaultVideoSha256 === 'string' ? task.vaultVideoSha256.trim() : '';
    if (!expectedSha) {
      return deny('任务缺少托管视频 SHA-256 记录，无法确认文件完整性', {
        ...baseFields,
        absPath: resolved.absPath
      });
    }
    const verified = await verifyVaultHostedVideoSha256(
      vaultRoot,
      relPath,
      expectedSha,
      task.vaultVideoBytes ?? null
    );
    if (!verified.ok) {
      return deny(verified.error, {
        ...baseFields,
        absPath: resolved.absPath
      });
    }
    if (verified.absPath !== resolved.absPath) {
      return deny('托管视频路径在校验期间发生变化', {
        ...baseFields,
        absPath: resolved.absPath
      });
    }
    try {
      const targetReal = fs.realpathSync(verified.absPath);
      if (
        ctx.tasks.listTasks().some((entry) => {
          if (entry.id === id) return false;
          if (entry.vaultVideoRelPath?.trim() === relPath) return true;
          if (!entry.localPath) return false;
          try {
            return fs.realpathSync(entry.localPath) === targetReal;
          } catch {
            return false;
          }
        })
      )
        return deny('仍有其他任务引用该托管视频', baseFields);
    } catch {
      return deny('无法确认视频引用', baseFields);
    }
    return {
      ok: true,
      safe: true,
      allowed: true,
      absPath: verified.absPath,
      relPath,
      sha256: verified.sha256,
      bytes: verified.bytes
    };
  }

  private mergeCoverageNoteWarning(
    base: string | null | undefined,
    warning: string | null | undefined
  ): string {
    const existing = (base ?? '').trim();
    const trimmed = (warning ?? '').trim();
    if (!trimmed) return existing;
    if (!existing) return trimmed;
    if (existing.includes(trimmed)) return existing;
    return `${existing}；${trimmed}`;
  }

  private describeAutoCapture(session: AutoCaptureSession): string {
    const base = this.describeAutoCaptureBase(session);
    const tracker = session.backfillTarget;
    const described = tracker
      ? `定向缺口补录 ${formatCoverageClock(tracker.target.gapStartSeconds)}–${formatCoverageClock(
          tracker.target.gapEndSeconds
        )}（复用原任务；leadIn=${formatCoverageClock(
          tracker.target.leadInSeconds
        )}，到 ${formatCoverageClock(tracker.target.autoStopAtSeconds)} 自动封口）：${base}`
      : base;
    return this.mergeCoverageNoteWarning(described, session.tailUnconfirmedWarning);
  }

  private buildSamplingSummary(session: AutoCaptureSession): TaskSamplingSummary {
    const targetVideoMs =
      session.contentProfile === 'audio_only'
        ? 0
        : session.detectionMode === 'interval'
          ? Math.round(Math.max(1, session.intervalSeconds) * 1000)
          : DEFAULT_VIDEO_TIME_STEP_MS;
    return {
      policy: session.framePolicy.kind,
      max_frames: session.framePolicy.kind === 'bounded' ? session.framePolicy.limit : 0,
      pool_active: session.framePool !== null,
      replaced_frames: session.replacedFrames,
      auto_frames: session.capturedFrames,
      manual_frames: session.manualFrames ?? 0,
      skipped_duplicates: session.skippedDuplicates,
      target_video_ms: targetVideoMs
    };
  }

  private resolveSessionFrameCap(session: AutoCaptureSession): {
    effective: number;
    totalCap: number;
    usedFrames: number;
  } {
    if (session.framePolicy.kind === 'none') {
      session.effectiveMaxFrames = 0;
      return { effective: 0, totalCap: 0, usedFrames: session.capturedFrames };
    }
    if (session.backfillTarget) {
      const effective =
        session.framePolicy.kind === 'bounded'
          ? session.framePolicy.limit
          : (session.backfillFrameBudget ??
            resolveEffectiveMaxFrames(
              session.contentProfile,
              session.observedDurationSeconds ?? session.lastDurationSeconds
            ));
      session.backfillFrameBudget = effective;
      const totalCap = session.baseFrames + effective;
      session.effectiveMaxFrames = totalCap;
      return {
        effective,
        totalCap,
        usedFrames: session.capturedFrames
      };
    }
    if (session.framePolicy.kind === 'bounded') {
      session.effectiveMaxFrames = session.framePolicy.limit;
      return {
        effective: session.framePolicy.limit,
        totalCap: session.framePolicy.limit,
        usedFrames: session.capturedFrames
      };
    }
    // Default `unlimited` mode (`maxFrames === 0`): no hard cap, no priority pool eviction.
    session.effectiveMaxFrames = 0;
    return { effective: 0, totalCap: Number.POSITIVE_INFINITY, usedFrames: session.capturedFrames };
  }

  private markFrameLimitReached(
    ctx: PluginKernelContext,
    session: AutoCaptureSession,
    cap: number
  ): void {
    session.droppedAfterCap += 1;
    if (session.frameLimitReached) return;
    session.frameLimitReached = true;
    session.effectiveMaxFrames = cap;
    this.patchSessionTask(ctx, session, this.captureProgressPatch(session));
    ctx.log('video-distill-frame-limit-reached', {
      taskId: session.taskId,
      frames: session.capturedFrames,
      effectiveMaxFrames: cap,
      observedDurationSeconds: session.observedDurationSeconds ?? session.lastDurationSeconds,
      lastAnchorSeconds: session.lastObservedAnchor ?? session.lastCaptureAnchor
    });
  }

  private markPendingMediaSwitch(
    ctx: PluginKernelContext,
    session: AutoCaptureSession,
    frame: CapturedCourseFrame,
    reason: 'media_key' | 'duration_jump'
  ): void {
    const mediaKey = nonEmpty(frame.mediaKey) || null;
    const durationSeconds =
      typeof frame.durationSeconds === 'number' &&
      Number.isFinite(frame.durationSeconds) &&
      frame.durationSeconds > 0
        ? frame.durationSeconds
        : null;
    const anchorSeconds =
      typeof frame.anchorSeconds === 'number' && Number.isFinite(frame.anchorSeconds)
        ? Math.max(0, frame.anchorSeconds)
        : null;
    const pending = session.pendingMediaSwitch;
    const matchesPending =
      Boolean(pending) &&
      ((mediaKey && pending?.mediaKey === mediaKey) ||
        (!mediaKey &&
          durationSeconds !== null &&
          pending?.durationSeconds !== null &&
          pending?.durationSeconds !== undefined &&
          Math.abs(durationSeconds - pending.durationSeconds) <= 2));
    session.pendingMediaSwitch = {
      mediaKey,
      durationSeconds,
      anchorSeconds,
      title: normalizeMediaTitle(frame.mediaTitle),
      author: normalizeMediaTitle(frame.mediaAuthor, 60),
      singleVideoUrl: nonEmpty(frame.singleVideoUrl) || null,
      reason,
      observedAt: Date.now()
    };
    if (reason === 'media_key' || matchesPending) {
      session.awaitingMediaOwner = true;
      session.pendingLessonUrl =
        typeof frame.url === 'string' && frame.url.trim()
          ? canonicalizeLessonUrl(frame.url.trim()) || frame.url.trim()
          : session.pendingLessonUrl;
      this.patchSessionTask(ctx, session, {
        progressLabel: '检测到同页面视频切换，等待封口',
        coverageNote: this.describeAutoCapture(session)
      });
      ctx.log('video-distill-media-switch-paused', {
        taskId: session.taskId,
        fromMediaKey: session.mediaKey,
        toMediaKey: mediaKey,
        fromDurationSeconds: session.observedDurationSeconds,
        toDurationSeconds: durationSeconds,
        reason
      });
    } else {
      this.patchSessionTask(ctx, session, {
        progressLabel: '检测到视频时长突变，等待确认',
        coverageNote: this.describeAutoCapture(session)
      });
    }
  }

  /**
   * Observes every probe (including paused/duplicate frames) and blocks a
   * same-page video switch before the new video's frame can enter the old task.
   */
  private observeFrameMedia(
    ctx: PluginKernelContext,
    session: AutoCaptureSession,
    frame: CapturedCourseFrame
  ): {
    blocked: boolean;
    metaChanged: boolean;
    boundaryReason?: CaptureBoundaryReason;
    pending?: boolean;
    cutoffAnchorSeconds?: number | null;
    userSeekSettled?: boolean;
  } {
    const previousAnchor = session.lastObservedAnchor;
    const previousDuration = session.observedDurationSeconds ?? session.lastDurationSeconds;
    const anchorSeconds =
      typeof frame.anchorSeconds === 'number' && Number.isFinite(frame.anchorSeconds)
        ? Math.max(0, frame.anchorSeconds)
        : (previousAnchor ?? 0);
    const frameMediaKey = nonEmpty(frame.mediaKey) || null;
    const frameVideoId = nonEmpty(frame.videoId) || null;
    const frameMediaSrc = nonEmpty(frame.mediaSrc) || null;
    const frameUrl =
      typeof frame.url === 'string' && frame.url.trim()
        ? canonicalizeLessonUrl(frame.url.trim()) || frame.url.trim()
        : null;
    const durationSeconds =
      typeof frame.durationSeconds === 'number' &&
      Number.isFinite(frame.durationSeconds) &&
      frame.durationSeconds > 0
        ? frame.durationSeconds
        : null;
    const effectiveStepSec =
      session.detectionMode === 'interval'
        ? Math.max(0.5, session.intervalSeconds)
        : DEFAULT_VIDEO_TIME_STEP_MS / 1000;
    const rawIdentityConflict = (frame as CapturedCourseFrame & { identityConflict?: unknown }).identityConflict;
    const isSeeking = frame.seeking === true;
    const tracker = !session.isBackground ? this.options.userSeekTracker : undefined;
    if (isSeeking && rawIdentityConflict !== true) {
      session.pendingUserSeek = true;
      tracker?.markSeeking(anchorSeconds);
    }
    const sharedSeekIntent =
      !isSeeking && rawIdentityConflict !== true
        ? (tracker?.intentFor('frame') ?? { kind: 'none' as const })
        : { kind: 'none' as const };
    const isUserSeekSettle =
      !isSeeking &&
      rawIdentityConflict !== true &&
      (sharedSeekIntent.kind === 'user_seek' || session.pendingUserSeek === true);
    const boundary = classifyBoundary(
      {
        mediaKey: session.mediaKey,
        videoId: session.videoId,
        canonicalUrl: session.url,
        mediaSrc: session.mediaSrc,
        durationSeconds: previousDuration,
        lastAnchorSeconds: previousAnchor,
        maxObservedAnchor: session.maxObservedAnchor ?? previousAnchor,
        sawPlayingOrProgress: session.sawPlayingOrProgress === true,
        endedArmed: session.endedArmed === true,
        effectiveStepSec
      },
      {
        found: true,
        currentTime: anchorSeconds,
        durationSeconds,
        paused: frame.paused === true,
        ended: frame.ended === true,
        seeking: isSeeking,
        playbackRate: frame.playbackRate,
        mediaKey: frameMediaKey,
        videoId: frameVideoId,
        canonicalUrl: frameUrl,
        mediaSrc: frameMediaSrc,
        identityConflict: rawIdentityConflict === true
      },
      isUserSeekSettle
        ? {
            kind: 'user_seek',
            targetSeconds: anchorSeconds,
            ...(sharedSeekIntent.kind === 'user_seek' ? { seq: sharedSeekIntent.seq } : {})
          }
        : { kind: 'none' }
    );
    if (boundary.boundary && boundary.kind === 'pending') {
      // P1-02: quarantine conflicting or ambiguous src/duration-jump samples BEFORE
      // mutating title, anchor, media identity, duration, or persisting cards/audio.
      session.boundaryQuarantined = true;
      session.boundaryQuarantineReason = boundary.reason;
      if (session.audioQuarantined !== true) {
        session.audioQuarantineEpoch = (session.audioQuarantineEpoch ?? 0) + 1;
      }
      session.audioQuarantined = true;
      let quarantineMetaChanged = false;
      if (rawIdentityConflict === true) {
        if (session.mediaIdentityConflict !== true) {
          session.mediaIdentityConflict = true;
          quarantineMetaChanged = true;
        }
        if (session.mediaTitleVerified !== false) {
          session.mediaTitleVerified = false;
          quarantineMetaChanged = true;
        }
      }
      ctx.log('video-distill-boundary-quarantined', {
        taskId: session.taskId,
        captureSessionId: session.captureSessionId,
        reason: boundary.reason
      });
      return {
        blocked: true,
        metaChanged: quarantineMetaChanged,
        boundaryReason: boundary.reason,
        pending: true
      };
    }
    if (isUserSeekSettle) {
      session.pendingUserSeek = false;
      if (sharedSeekIntent.kind === 'user_seek') {
        tracker?.consume('frame', sharedSeekIntent.seq);
      }
    }
    session.sawPlayingOrProgress = boundary.sawPlayingOrProgress;
    session.endedArmed = boundary.armedTailGuard;
    session.maxObservedAnchor = boundary.nextMaxObservedAnchor;
    if (boundary.boundary && boundary.kind === 'confirmed') {
      // Strictly evaluate boundary BEFORE updating title, mediaKey, or saving any frame!
      session.acceptingFrames = false;
      session.stopReason = session.stopReason ?? boundary.reason;
      if (session.visualProbe) {
        session.visualProbe.reprobePending = false;
        session.visualProbe.reprobeBaseCardId = null;
      }
      if (boundary.reason === 'ended' || boundary.reason === 'near_eof') {
        session.lastObservedPaused = true;
        session.lastObservedEnded = true;
        if (boundary.cutoffAnchorSeconds !== null) {
          session.lastObservedAnchor = boundary.cutoffAnchorSeconds;
        }
        ctx.log('video-distill-boundary-detected', {
          taskId: session.taskId,
          captureSessionId: session.captureSessionId,
          reason: boundary.reason,
          cutoffAnchorSeconds: boundary.cutoffAnchorSeconds
        });
        return {
          blocked: true,
          metaChanged: false,
          boundaryReason: boundary.reason,
          cutoffAnchorSeconds: boundary.cutoffAnchorSeconds
        };
      }
      if (boundary.reason === 'tail_rewind') {
        session.awaitingMediaOwner = true;
        session.lastObservedPaused = true;
        ctx.log('video-distill-boundary-detected', {
          taskId: session.taskId,
          captureSessionId: session.captureSessionId,
          reason: boundary.reason,
          cutoffAnchorSeconds: boundary.cutoffAnchorSeconds
        });
        this.patchSessionTask(ctx, session, {
          progressLabel: '检测到片尾回退/自动连播，已停止写入旧任务',
          coverageNote: this.describeAutoCapture(session)
        });
        return {
          blocked: true,
          metaChanged: false,
          boundaryReason: boundary.reason,
          cutoffAnchorSeconds: boundary.cutoffAnchorSeconds
        };
      }
      this.markPendingMediaSwitch(ctx, session, frame, 'media_key');
      return {
        blocked: true,
        metaChanged: false,
        boundaryReason: boundary.reason,
        cutoffAnchorSeconds: boundary.cutoffAnchorSeconds
      };
    }

    if (session.boundaryQuarantined) {
      // Re-probe resolved back to the original bound identity with no conflict or pending jump.
      session.boundaryQuarantined = false;
      session.boundaryQuarantineReason = null;
      session.audioQuarantined = false;
      session.mediaIdentityConflict = false;
      ctx.log('video-distill-boundary-recovered', {
        taskId: session.taskId,
        captureSessionId: session.captureSessionId
      });
    }

    session.lastObservedAnchor = anchorSeconds;
    session.lastObservedPaused = frame.paused === true || frame.ended === true;
    session.lastObservedEnded = frame.ended === true;
    let metaChanged = false;

    if (session.mediaKey && frameMediaKey && session.mediaKey !== frameMediaKey) {
      const samePlatform = session.mediaKey.split(':')[0] === frameMediaKey.split(':')[0];
      const sameSource = !session.mediaSrc || !frameMediaSrc || session.mediaSrc === frameMediaSrc;
      const continuousLiveGrowth = Boolean(
        session.mediaSrc &&
        frameMediaSrc &&
        session.mediaSrc === frameMediaSrc &&
        previousDuration !== null &&
        durationSeconds !== null &&
        durationSeconds >= previousDuration - 2 &&
        anchorSeconds >= (previousAnchor ?? 0) - 1.5
      );
      if (samePlatform && !session.videoId && frameVideoId && sameSource) {
        session.mediaKey = frameMediaKey;
        session.videoId = frameVideoId;
        session.mediaSrc = frameMediaSrc || session.mediaSrc;
        session.singleVideoUrl = nonEmpty(frame.singleVideoUrl) || session.singleVideoUrl;
        metaChanged = true;
      } else if (continuousLiveGrowth) {
        // Same element/source with monotonic duration growth and forward
        // progress is a live/MSE stream, whose token includes the duration.
        // Keep the session's original media key so renderer and task agree.
      } else {
        this.markPendingMediaSwitch(ctx, session, frame, 'media_key');
        return { blocked: true, metaChanged: false, boundaryReason: 'media_key_changed' };
      }
    }
    if (
      (!session.mediaKey || !frameMediaKey) &&
      previousDuration !== null &&
      durationSeconds !== null
    ) {
      const jump = detectDurationJump(
        previousDuration,
        durationSeconds,
        previousAnchor,
        anchorSeconds
      );
      if (jump === 'switch') {
        this.markPendingMediaSwitch(ctx, session, frame, 'duration_jump');
        return {
          blocked: true,
          metaChanged: false,
          boundaryReason: 'src_duration_jump'
        };
      }
    }
    if (session.awaitingMediaOwner && session.pendingMediaSwitch) {
      const pending = session.pendingMediaSwitch;
      const matchesPending =
        (frameMediaKey && pending.mediaKey === frameMediaKey) ||
        (!frameMediaKey &&
          durationSeconds !== null &&
          pending.durationSeconds !== null &&
          Math.abs(durationSeconds - pending.durationSeconds) <= 2);
      if (matchesPending) return { blocked: true, metaChanged: false };
      session.awaitingMediaOwner = false;
      session.pendingMediaSwitch = null;
      metaChanged = true;
    }
    if (!session.mediaKey && frameMediaKey) {
      session.mediaKey = frameMediaKey;
      const parts = frameMediaKey.split(':');
      if (parts[0] && !session.platform) session.platform = parts[0];
      session.videoId = frameVideoId || session.videoId;
      session.mediaSrc = frameMediaSrc || session.mediaSrc;
      session.singleVideoUrl = nonEmpty(frame.singleVideoUrl) || session.singleVideoUrl;
      metaChanged = true;
    } else {
      if (!session.videoId && frameVideoId) {
        session.videoId = frameVideoId;
        metaChanged = true;
      }
      if (!session.mediaSrc && frameMediaSrc) {
        session.mediaSrc = frameMediaSrc;
        metaChanged = true;
      }
      if (!session.singleVideoUrl && nonEmpty(frame.singleVideoUrl)) {
        session.singleVideoUrl = nonEmpty(frame.singleVideoUrl);
        metaChanged = true;
      }
    }
    const rawTitleVerified = (frame as CapturedCourseFrame & { mediaTitleVerified?: unknown }).mediaTitleVerified;
    const rawTitleOwnerId = (frame as CapturedCourseFrame & { mediaTitleOwnerId?: unknown }).mediaTitleOwnerId;
    if (rawIdentityConflict === true) {
      if (session.mediaIdentityConflict !== true) {
        session.mediaIdentityConflict = true;
        metaChanged = true;
      }
      if (session.mediaTitleVerified !== false) {
        session.mediaTitleVerified = false;
        metaChanged = true;
      }
    } else if (rawTitleVerified === false) {
      if (session.mediaTitleVerified !== false) {
        session.mediaTitleVerified = false;
        metaChanged = true;
      }
      if (rawIdentityConflict === false && session.mediaIdentityConflict !== false) {
        session.mediaIdentityConflict = false;
        metaChanged = true;
      }
    } else if (rawTitleVerified === true) {
      if (session.mediaTitleVerified !== true) {
        session.mediaTitleVerified = true;
        metaChanged = true;
      }
      if (rawIdentityConflict === false && session.mediaIdentityConflict !== false) {
        session.mediaIdentityConflict = false;
        metaChanged = true;
      }
      if (typeof rawTitleOwnerId === 'string' && rawTitleOwnerId.trim()) {
        session.mediaTitleOwnerId = rawTitleOwnerId.trim();
      }
    }
    const frameTitle =
      rawTitleVerified === false || rawIdentityConflict === true
        ? null
        : normalizeMediaTitle(frame.mediaTitle);
    if (frameTitle && frameTitle !== session.mediaTitle) {
      session.mediaTitle = frameTitle;
      if (
        !session.title ||
        isGenericPlatformTitle(session.title) ||
        session.title === 'Web 自动蒸馏'
      ) {
        session.title = frameTitle;
      }
      if (
        !session.course ||
        isGenericPlatformTitle(session.course) ||
        session.course === 'Web 自动蒸馏'
      ) {
        session.course = frameTitle;
      }
      if (
        !session.lesson ||
        isGenericPlatformTitle(session.lesson) ||
        session.lesson === 'Web 自动蒸馏'
      ) {
        session.lesson = frameTitle;
      }
      metaChanged = true;
    }
    const frameAuthor = normalizeMediaTitle(frame.mediaAuthor, 60);
    if (frameAuthor && frameAuthor !== session.mediaAuthor) {
      session.mediaAuthor = frameAuthor;
      metaChanged = true;
    }
    if (durationSeconds !== null) {
      session.observedDurationSeconds = durationSeconds;
      session.lastDurationSeconds = durationSeconds;
      if (session.framePolicy.kind === 'bounded') {
        session.effectiveMaxFrames = session.framePolicy.limit;
      } else if (session.framePolicy.kind === 'unlimited') {
        session.effectiveMaxFrames = 0;
      }
    }
    if (session.pendingMediaSwitch && !session.awaitingMediaOwner) {
      session.pendingMediaSwitch = null;
    }
    return {
      blocked: false,
      metaChanged,
      ...(isUserSeekSettle ? { userSeekSettled: true } : {})
    };
  }

  private describeAutoCaptureBase(session: AutoCaptureSession): string {
    const duration =
      (session.observedDurationSeconds ?? session.lastDurationSeconds) !== null
        ? `${session.observedDurationSeconds ?? session.lastDurationSeconds}s`
        : '未知';
    const modeText =
      session.contentProfile === 'audio_only'
        ? 'audio_only 纯音频模式（零截帧，按音频区间推进）'
        : session.detectionMode === 'interval'
          ? `interval=${session.intervalSeconds}s 固定间隔`
          : session.detectionMode === 'hybrid'
            ? `hybrid 场景跳变+心跳保底（sensitivity=${session.sensitivity}，轮询 ${this.currentPollMs(session, this.scenePollMs())}ms）`
            : `scene 场景跳变（sensitivity=${session.sensitivity}，轮询 ${this.currentPollMs(session, this.scenePollMs())}ms）`;
    const details: string[] = [`去重跳过 ${session.skippedDuplicates} 次`];
    if (session.sceneJumps > 0) details.push(`画面跳变 ${session.sceneJumps} 次`);
    if (session.seekJumps > 0) details.push(`进度跳转 ${session.seekJumps} 次`);
    if (session.seekForwards > 0) details.push(`快进 ${session.seekForwards} 次`);
    if (session.seekBackwards > 0) details.push(`倒退 ${session.seekBackwards} 次`);
    if (session.revisitSkips > 0) details.push(`回看去重跳过 ${session.revisitSkips} 帧`);
    if (session.skippedAudioRevisits > 0) {
      details.push(`跳过重复音频 ${session.skippedAudioRevisits} 段`);
    }
    if (session.heartbeats > 0) details.push(`心跳保底 ${session.heartbeats} 次`);
    if (session.framePool) {
      const stats = session.framePool.pool.getStats();
      details.push(
        `画面优先池 ${stats.size}/${stats.capacity} 帧，已择优替换 ${session.replacedFrames} 帧${
          session.contentProfile ? `（${session.contentProfile} 显式上限）` : ''
        }`
      );
    } else if (session.framePolicy.kind === 'unlimited') {
      details.push(
        `不限帧数（max_frames=0，${session.contentProfile ?? 'default'}，未启用淘汰池）`
      );
    } else {
      details.push(
        `画面预算 ${session.effectiveMaxFrames} 帧${
          session.contentProfile ? `（${session.contentProfile}）` : ''
        }`
      );
    }
    if (
      session.mediaTitleVerified !== false &&
      session.mediaIdentityConflict !== true &&
      (session.mediaTitle || session.mediaAuthor)
    ) {
      details.push(
        `媒体 ${session.mediaTitle ?? '未识别标题'}${
          session.mediaAuthor ? ` · ${session.mediaAuthor}` : ''
        }`
      );
    }
    if (!session.framePool && session.frameLimitReached) {
      const coveredAt = session.lastObservedAnchor ?? session.lastCaptureAnchor ?? 0;
      details.push(
        `达到 ${session.effectiveMaxFrames} 帧上限（frameLimitReached，已覆盖到 ${formatCoverageClock(
          coveredAt
        )}）`
      );
    }
    if (session.nullFrames > 0) {
      details.push(`取帧失败缺口 ${session.nullFrames} 次（未计入帧数）`);
    }
    if (session.awaitingLessonOwner) {
      details.push('检测到课程链接变化，已暂停抓帧等待归属确认（新课画面未写入旧讲）');
    }
    if (session.awaitingMediaOwner) {
      details.push('检测到同页面视频切换，已暂停抓帧等待封口（新视频画面未写入旧任务）');
    }
    const rateClause = (() => {
      if (!session.captureAudio || !this.ctx) return '';
      try {
        const rows = this.audioChunkStore(this.ctx)?.listAudioChunks(session.taskId) ?? [];
        if (rows.length === 0) return '';
        return buildPlaybackRateClause(
          rows.map((row) => ({
            playbackRate: row.playbackRate,
            startSec: row.startSec,
            endSec: row.endSec
          }))
        );
      } catch {
        return '';
      }
    })();
    const audioText = !session.captureAudio
      ? '未开启同步音频（captureAudio=false）'
      : session.asrMode === 'offline'
        ? `离线 ASR：已录制 ${session.pendingAudioChunks} 段音频（${session.audioSeconds.toFixed(
            1
          )}s WAV${rateClause ? `；${rateClause}` : ''}）待离线提交 ASR${
            session.failedAudioChunks > 0
              ? `；转写失败 ${session.failedAudioChunks} 段（可再次提交离线 ASR 重试）`
              : ''
          }`
        : `同步音频：已录制 ${session.audioSeconds.toFixed(1)}s（${session.audioChunks} 段 WAV${
            rateClause ? `；${rateClause}` : ''
          }），${asrProviderLabel(session.asrProvider)} ${session.transcribedSegments} 段${
            session.failedAudioChunks > 0
              ? `；转写失败 ${session.failedAudioChunks} 段（可提交离线 ASR 重试）`
              : ''
          }`;
    const drainText = session.drainTimedOut
      ? '；排空超时：未完成音频已落盘为可重试失败分片，转录覆盖不完整'
      : '';
    return (
      `Web 自动蒸馏（${modeText}）：共落卡 ${session.capturedFrames} 帧；${details.join('，')}；` +
      `${audioText}；音频分片 ${session.audioChunkCount} 段${drainText}；duration_s=${duration}（课程页播放器最后读数）。`
    );
  }

  private describeProgressLabel(session: AutoCaptureSession): string {
    if (session.contentProfile === 'audio_only') {
      const base = `已录音 ${session.audioSeconds.toFixed(1)}s（${session.audioChunks} 段）`;
      if (session.backfillTarget) {
        return `定向缺口补录（纯音频）：进度 ${this.audioProgressPercent(session)}%，${base}`;
      }
      if (session.asrMode === 'offline') {
        return `${base} · 音频 ${session.pendingAudioChunks} 段待离线提交 ASR`;
      }
      return `${base} · ${asrProviderLabel(session.asrProvider)} ${session.transcribedSegments} 段`;
    }
    const nullFrameNote = session.nullFrames > 0 ? `，取帧失败 ${session.nullFrames} 次` : '';
    const base = `已截屏 ${session.capturedFrames} 帧（去重跳过 ${session.skippedDuplicates} 次${nullFrameNote}）`;
    const capSuffix = session.framePool
      ? (() => {
          const stats = session.framePool!.pool.getStats();
          return `（优先池 ${stats.size}/${stats.capacity}${
            session.contentProfile ? `，${session.contentProfile} 显式上限` : ''
          }）`;
        })()
      : session.framePolicy.kind === 'unlimited'
        ? '（不限帧）'
        : session.contentProfile
          ? ` / 预算 ${session.effectiveMaxFrames} 帧`
          : '';
    const baseWithPool = `${base}${capSuffix}`;
    if (!session.captureAudio) return baseWithPool;
    if (session.asrMode === 'offline') {
      return `${baseWithPool} · 音频 ${session.pendingAudioChunks} 段待离线提交 ASR`;
    }
    return `${baseWithPool} · 音频 ${session.audioSeconds.toFixed(1)}s / ${asrProviderLabel(session.asrProvider)} ${session.transcribedSegments} 段`;
  }

  private describeSceneNote(
    reason: FrameJumpReason,
    source: CaptureSourceKind | undefined,
    metrics: FrameJumpMetrics | null
  ): string {
    const label = captureSourceLabel(source);
    if (reason === 'first_frame') return `Web 自动蒸馏 · 起始帧（${label}）`;
    if (reason === 'seek_jump') return `Web 自动蒸馏 · 进度跳转（${label}）`;
    if (reason === 'seek_forward') return `Web 自动蒸馏 · 快进跳转（${label}）`;
    if (reason === 'seek_backward') return `Web 自动蒸馏 · 倒退补录（${label}）`;
    const delta = metrics ? Math.round((metrics.weightedMad / 255) * 100) : 0;
    if (reason === 'heartbeat') return `Web 自动蒸馏 · 心跳保底（${label}，Δ=${delta}%）`;
    return `Web 自动蒸馏 · 画面跳变（${label}，Δ=${delta}%）`;
  }

  private scenePollMs(): number {
    return this.options.scenePollMs ?? DEFAULT_VIDEO_TIME_STEP_MS;
  }

  private pollIntervalMs(
    basePollMs: number,
    playbackRate: number,
    detectionMode?: WebDistillDetectionMode
  ): number {
    const override = this.options.getPollIntervalMs;
    if (override) {
      const value = override(basePollMs, playbackRate);
      if (Number.isFinite(value) && value > 0) return Math.max(1, Math.round(value));
    }
    if (
      this.options.scenePollMs === undefined &&
      (detectionMode === 'scene' || detectionMode === 'hybrid')
    ) {
      return computeVideoTimePollMs(playbackRate, basePollMs);
    }
    return computeRateAwarePollMs(basePollMs, playbackRate);
  }

  /** The scheduling interval actually used for this session right now. */
  private currentPollMs(session: AutoCaptureSession, basePollMs: number): number {
    return this.pollIntervalMs(
      basePollMs,
      Math.max(1, session.lastPlaybackRate || 1),
      session.detectionMode
    );
  }

  private defaultIntervalSeconds(): number {
    try {
      return this.options.getDefaultIntervalSeconds?.() ?? DEFAULT_WEB_INTERVAL_SECONDS;
    } catch {
      return DEFAULT_WEB_INTERVAL_SECONDS;
    }
  }

  private captureProgressPatch(
    session: AutoCaptureSession,
    preserveProgress = false
  ): Omit<UpdateDistillTaskInput, 'id'> {
    const patch: Omit<UpdateDistillTaskInput, 'id'> = {
      frameCount: session.capturedFrames,
      segmentCount: session.transcribedSegments,
      pendingAudioChunks: session.pendingAudioChunks,
      failedAudioChunks: session.failedAudioChunks,
      audioChunkCount: session.audioChunkCount,
      frameLimitReached: session.frameLimitReached,
      maxFrames: session.framePolicy.kind === 'bounded' ? session.framePolicy.limit : 0,
      samplingStats: this.buildSamplingSummary(session),
      ...(session.framePool
        ? {
            poolActive: true,
            poolSize: session.framePool.pool.getStats().size,
            replacedFrames: session.replacedFrames
          }
        : { poolActive: false, replacedFrames: session.replacedFrames }),
      durationSeconds: session.observedDurationSeconds ?? session.lastDurationSeconds,
      ...(session.mediaKey ? { mediaKey: session.mediaKey } : {}),
      coverageNote: this.describeAutoCapture(session)
    };
    if (!preserveProgress) {
      patch.progress =
        session.contentProfile === 'audio_only' || session.backfillTarget
          ? this.audioProgressPercent(session)
          : Math.min(95, 10 + session.capturedFrames * 2);
      patch.progressLabel = this.describeProgressLabel(session);
    }
    return patch;
  }

  /** 纯音频/定向补录进度：按已落盘音频区间相对目标缺口的覆盖比例推进。 */
  private audioProgressPercent(session: AutoCaptureSession): number {
    const tracker = session.backfillTarget;
    if (tracker) {
      const targetStart = tracker.target.gapStartSeconds;
      const targetEnd = tracker.target.gapEndSeconds;
      if (targetEnd > targetStart) {
        let covered = 0;
        for (const [start, end] of mergeTimeRanges(session.coveredAudioRanges, 0)) {
          const clippedStart = Math.max(start, targetStart);
          const clippedEnd = Math.min(end, targetEnd);
          if (clippedEnd > clippedStart) covered += clippedEnd - clippedStart;
        }
        const ratio = Math.max(0, Math.min(1, covered / (targetEnd - targetStart)));
        return Math.min(95, 10 + Math.round(ratio * 85));
      }
    }
    if (session.lastDurationSeconds !== null && session.lastDurationSeconds > 0) {
      const ratio = Math.max(0, Math.min(1, session.audioSeconds / session.lastDurationSeconds));
      return Math.min(95, 10 + Math.round(ratio * 85));
    }
    return Math.min(95, 10 + Math.round(Math.min(85, session.audioSeconds)));
  }

  private nextCardId(session: AutoCaptureSession, now: Date): string {
    session.seq += 1;
    const suffix = `${session.taskId.replace(/[^a-zA-Z0-9]/g, '').slice(-6)}-${String(session.seq).padStart(3, '0')}`;
    return cardIdFor(now, `web-${suffix}`);
  }

  private autoVisualSourceFor(
    session: AutoCaptureSession,
    reason: FrameJumpReason | 'interval'
  ): AutoVisualSource {
    if (session.backfillTarget) return AUTO_VISUAL_BACKFILL;
    return reason === 'first_frame' ? AUTO_VISUAL_START : AUTO_VISUAL_SAMPLE;
  }

  private candidateFeatures(
    session: AutoCaptureSession,
    frame: CapturedCourseFrame,
    previous: FrameFeatures | null,
    prevGray: Uint8Array | null,
    prevGrayWidth = 0,
    prevGrayHeight = 0
  ): { features: FrameFeatures; gray: Uint8Array | null; width: number; height: number } {
    // Prefer a caller-provided 160×90 gray probe; otherwise decode once here.
    let gray: Uint8Array | null = null;
    let width = Number(frame.grayWidth) || 0;
    let height = Number(frame.grayHeight) || 0;
    const rawGray = frame.gray;
    if (rawGray && rawGray.length > 0 && width > 0 && height > 0) {
      gray = rawGray;
    }
    const pngSize = gray ? null : readPngSize(frame.png);
    const extracted = extractFrameStructuralFeatures({
      png: gray ? null : frame.png,
      gray,
      grayWidth: width || undefined,
      grayHeight: height || undefined,
      width: pngSize?.width ?? (Number(frame.videoWidth) || undefined),
      height: pngSize?.height ?? (Number(frame.videoHeight) || undefined),
      videoWidth: frame.videoWidth ?? null,
      videoHeight: frame.videoHeight ?? null,
      viewportFallback: frame.captureSource === 'viewport',
      contentProfile: session.contentProfile,
      prevGray,
      prevGrayWidth: prevGray && prevGrayWidth > 0 ? prevGrayWidth : undefined,
      prevGrayHeight: prevGray && prevGrayHeight > 0 ? prevGrayHeight : undefined,
      prevFeatures: previous,
      subtitleMaskEnabled: session.contentProfile !== 'code_demo'
    });
    if (!extracted) {
      return {
        features: { change: 0, gain: 0, edges: 0, clarity: 0 },
        gray: null,
        width: 0,
        height: 0
      };
    }
    // Keep the resized probe for the next structural comparison. When only a
    // PNG was supplied, extract the resized projection once from that decode.
    if (!gray) {
      gray = extracted.gray;
      width = extracted.grayWidth;
      height = extracted.grayHeight;
    }
    return { features: extracted, gray, width, height };
  }

  private createVisualProbeSession(session: AutoCaptureSession): VisualProbeState | null {
    if (session.framePolicy.kind === 'none' || session.contentProfile === 'audio_only') return null;
    return {
      lastGray: null,
      lastGrayWidth: 0,
      lastGrayHeight: 0,
      reprobePending: false,
      reprobeDueAtMs: 0,
      reprobeInFlight: false,
      reprobeBaseCardId: null,
      reprobeBaseAnchorSeconds: null,
      reprobeBaseClarity: 0,
      reprobeBaseEdges: 0,
      lastRetainedClarity: 0
    };
  }

  private createFramePoolSession(
    session: AutoCaptureSession,
    durationMs: number | null
  ): FramePoolSessionState | null {
    // Only explicit positive maxFrames (`bounded`) creates a priority eviction pool.
    if (
      session.framePolicy.kind !== 'bounded' ||
      session.contentProfile === 'audio_only' ||
      session.backfillTarget
    ) {
      return null;
    }
    const capacity = session.framePolicy.limit;
    if (!(capacity > 0)) return null;
    return {
      pool: new BoundedFramePool({
        capacity,
        durationMs,
        targetGapSeconds: 60,
        scorer: defaultFrameScorer
      }),
      syncedDurationMs: durationMs
    };
  }

  /**
   * P1-09: push the first reliable (or changed) duration into the pool so its
   * bucket geometry and gap stay aligned with the live lesson. Explicit bounded
   * limits are preserved and never overwritten by legacy preset heuristics.
   */
  private syncFramePoolBudget(ctx: PluginKernelContext, session: AutoCaptureSession): void {
    const state = session.framePool;
    if (!state) return;
    const observed = session.observedDurationSeconds ?? session.lastDurationSeconds;
    const durationMs =
      typeof observed === 'number' && Number.isFinite(observed) && observed > 0
        ? observed * 1000
        : null;
    const capacity =
      session.framePolicy.kind === 'bounded'
        ? session.framePolicy.limit
        : session.backfillTarget
          ? this.resolveSessionFrameCap(session).effective
          : session.contentProfile
            ? resolveEffectiveMaxFrames(session.contentProfile, observed)
            : MAX_WEB_FRAMES;
    const durationChanged =
      state.syncedDurationMs !== durationMs &&
      (durationMs !== null || state.syncedDurationMs === null);
    if (capacity !== state.pool.capacity || durationChanged) {
      state.pool.updateOptions({
        capacity,
        ...(durationChanged ? { durationMs } : {})
      });
      state.syncedDurationMs = durationMs;
      session.effectiveMaxFrames = capacity;
      if (durationChanged) {
        ctx.log('video-distill-pool-duration-synced', {
          taskId: session.taskId,
          capacity,
          durationMs
        });
      }
    }
  }

  /**
   * P1-07: a single reschedulable timer that fires at whichever comes first —
   * the ordinary poll boundary or the animated-card settle reprobe due time.
   */
  private scheduleShortReprobe(
    session: AutoCaptureSession,
    playbackRate?: number,
    baseCard?: { cardId: string; anchorSeconds: number; clarity: number; edges: number }
  ): void {
    const probeState = session.visualProbe;
    if (!probeState || session.stopped || session.finalized || session.acceptingFrames === false) {
      return;
    }
    const now = Date.now();
    const rate =
      typeof playbackRate === 'number' && Number.isFinite(playbackRate) ? playbackRate : 1;
    probeState.reprobeDueAtMs = now + computeSettleReprobeDelayMs(rate, 0.45);
    probeState.reprobePending = true;
    if (baseCard) {
      probeState.reprobeBaseCardId = baseCard.cardId;
      probeState.reprobeBaseAnchorSeconds = baseCard.anchorSeconds;
      probeState.reprobeBaseClarity = baseCard.clarity;
      probeState.reprobeBaseEdges = baseCard.edges;
      probeState.reprobeBaseMediaKey = session.mediaKey;
      probeState.reprobeBaseGeneration = session.generation;
    }
    this.armSessionCaptureTimer(session, session.pollMs ?? DEFAULT_VIDEO_TIME_STEP_MS);
  }

  /**
   * P1-07: one reschedulable `setTimeout` owns both the ordinary poll cadence
   * and the earlier short-reprobe deadline (never two competing timers).
   */
  private armSessionCaptureTimer(session: AutoCaptureSession, pollMs: number): void {
    if (session.stopped || session.finalized || session.acceptingFrames === false) return;
    clearTimeout(session.timer);
    const ordinaryPollMs = Math.max(
      1,
      this.pollIntervalMs(
        pollMs,
        Math.max(1, session.lastPlaybackRate || 1),
        session.detectionMode
      )
    );
    let delay = ordinaryPollMs;
    const probeState = session.visualProbe;
    if (probeState?.reprobePending && probeState.reprobeDueAtMs > 0) {
      delay = resolveReprobeTimerDelayMs(ordinaryPollMs, probeState.reprobeDueAtMs - Date.now());
    }
    if (session.contentProfile === 'audio_only' || session.framePolicy.kind === 'none') return;
    session.timer = setTimeout(() => {
      if (session.stopped || session.finalized || session.acceptingFrames === false) return;
      if (session.inFlight) {
        // A slow captureFrame is already running; re-arm instead of stacking.
        clearTimeout(session.timer);
        session.timer = setTimeout(() => {
          this.armSessionCaptureTimer(session, pollMs);
        }, 50);
        return;
      }
      const nowProbe = session.visualProbe;
      if (nowProbe?.reprobePending && Date.now() >= nowProbe.reprobeDueAtMs - 2) {
        nowProbe.reprobeInFlight = true;
      }
      void this.captureTick(session, pollMs).finally(() => {
        this.armSessionCaptureTimer(session, pollMs);
      });
    }, Math.max(1, delay));
  }

  private rebuildFramePool(
    ctx: PluginKernelContext,
    session: AutoCaptureSession,
    durationMs: number | null
  ): FramePoolSessionState | null {
    const state = this.createFramePoolSession(session, durationMs);
    if (!state) return null;
    const store = ctx.store as typeof ctx.store & {
      listAutoVisualCardsForTask?: (taskId: string) => Array<{
        cardId: string;
        anchorSeconds: number;
        captureSource?: string | null;
        autoFrameMeta: string | null;
        hasUserFrameValue?: boolean;
        hasAudio?: boolean;
        hasTranscript?: boolean;
        hasCaptions?: boolean;
        hasReferences?: boolean;
      }>;
      readAutoFrameMeta?: (cardId: string) => string | null;
    };
    let cards: Array<{
      cardId: string;
      anchorSeconds: number;
      autoFrameMeta: string | null;
      captureSource?: string | null;
      isStart?: boolean;
      locked?: boolean;
      hasAudio?: boolean;
      hasTranscript?: boolean;
      hasCaptions?: boolean;
      hasReferences?: boolean;
    }> = [];
    try {
      if (typeof store.listAutoVisualCardsForTask === 'function') {
        const listed = store.listAutoVisualCardsForTask(session.taskId);
        const listedById = new Map(listed.map((card) => [card.cardId, card]));
        const ownedRows = ctx.store.listCardsByTaskId?.(session.taskId) ?? [];
        cards =
          ownedRows.length > 0
            ? ownedRows
                .filter((card) => card.hasImage !== false && !card.audioOnly)
                .map((card) => {
                  const extra = listedById.get(card.id);
                  return {
                    cardId: card.id,
                    anchorSeconds: card.anchorSeconds,
                    autoFrameMeta:
                      extra?.autoFrameMeta ?? store.readAutoFrameMeta?.(card.id) ?? null,
                    captureSource: card.captureSource,
                    isStart: card.captureSource === AUTO_VISUAL_START,
                    locked: extra?.hasUserFrameValue === true,
                    hasAudio: extra?.hasAudio === true || Boolean(card.audio),
                    hasTranscript: extra?.hasTranscript === true || card.transcript.length > 0,
                    hasCaptions: extra?.hasCaptions === true || card.captions.length > 0,
                    hasReferences: extra?.hasReferences === true
                  };
                })
            : listed.map((card) => ({ ...card }));
      } else {
        cards =
          ctx.store
            .listCardsByTaskId?.(session.taskId)
            ?.filter((card) => card.hasImage !== false && !card.audioOnly)
            .map((card) => ({
              cardId: card.id,
              anchorSeconds: card.anchorSeconds,
              autoFrameMeta: null,
              captureSource: card.captureSource,
              isStart: card.captureSource === AUTO_VISUAL_START,
              locked: false,
              hasAudio: Boolean(card.audio),
              hasTranscript: card.transcript.length > 0,
              hasCaptions: card.captions.length > 0
            })) ?? [];
      }
    } catch {
      cards = [];
    }
    if (cards.length > 0) {
      state.pool.rebuildFromCards(
        cards.map((card) => ({
          cardId: card.cardId,
          anchorMs: Math.max(0, card.anchorSeconds) * 1000,
          autoFrameMeta: card.autoFrameMeta,
          captureSource: card.captureSource ?? AUTO_VISUAL_SAMPLE,
          isStart: card.isStart === true,
          locked: card.locked === true,
          hasAudio: card.hasAudio === true,
          hasTranscript: card.hasTranscript === true,
          hasCaptions: card.hasCaptions === true,
          hasReferences: card.hasReferences === true
        })),
        {
          capacity: state.pool.capacity,
          durationMs,
          targetGapSeconds: 60
        }
      );
    }
    return state;
  }

  private commitPooledVisual(
    ctx: PluginKernelContext,
    session: AutoCaptureSession,
    frame: CapturedCourseFrame,
    reason: FrameJumpReason,
    features: { features: FrameFeatures; gray: Uint8Array | null; width: number; height: number },
    noteOverride?: string
  ): { committed: boolean; accepted: boolean; cardId?: string; victimCardId?: string } {
    const state = session.framePool;
    if (!state) return { committed: false, accepted: false };
    const now = new Date();
    const anchorSeconds = Math.max(0, Math.floor(Number(frame.anchorSeconds) || 0));
    const anchorMs = Math.max(0, Number(frame.anchorSeconds) || 0) * 1000;
    const score = defaultFrameScorer(features.features);
    const source = this.autoVisualSourceFor(session, reason);
    const newCardId = this.nextCardId(session, now);
    const size = readPngSize(frame.png) ?? { width: 0, height: 0 };
    const meta: AutoFrameMeta = {
      v: 1,
      anchorMs,
      score,
      features: features.features,
      isStart: source === AUTO_VISUAL_START
    };
    const serialized = serializeAutoFrameMeta(meta);
    const candidate = {
      cardId: newCardId,
      anchorMs,
      features: features.features,
      score,
      captureSource: source,
      isStart: source === AUTO_VISUAL_START
    };
    const evaluation = state.pool.evaluate(candidate);
    const note = noteOverride ?? this.describeSceneNote(reason, frame.captureSource, null);
    const saveInput: SaveCardInput = {
      id: newCardId,
      day: session.day,
      created: formatLocalIso(now),
      source: 'webview',
      track: 'distill',
      course:
        normalizeMediaTitle(session.mediaTitle) ||
        normalizeMediaTitle(frame.mediaTitle) ||
        session.course,
      courseUrl: session.url,
      anchorSeconds,
      audio: null,
      captions: [],
      transcript: [],
      note,
      width: size.width,
      height: size.height,
      png: frame.png,
      durationSeconds: frame.durationSeconds ?? null,
      taskId: session.taskId,
      captureSource: source
    };
    if (evaluation.action === 'replace') {
      const guarded = this.victimPassesStoreGuards(ctx, session, evaluation.victimCardId);
      if (!guarded) {
        // P1-10: a victim that fails the live store pre-check is PROTECTED.
        // Lock it and retry the same candidate against the next victim instead
        // of leaving the pool pointed at a card that will never be deleted.
        state.pool.lockById(evaluation.victimCardId);
        const retry = state.pool.evaluate(candidate);
        if (retry.action !== 'replace') {
          if (retry.action === 'skip') session.poolProbeSkips += 1;
          return { committed: false, accepted: false };
        }
        evaluation.victimCardId = retry.victimCardId;
      }
    }
    if (evaluation.action === 'skip') {
      if (evaluation.reason === 'no_redundant_victim' || evaluation.reason === 'all_locked') {
        session.poolProbeSkips += 1;
      }
      return { committed: false, accepted: false };
    }
    if (evaluation.action === 'replace') {
      const store = ctx.store as typeof ctx.store & {
        replaceAutoVisual?: (
          input: { newCard: SaveCardInput; autoFrameMeta: string },
          victimCardId: string,
          options?: {
            guard?: (input: {
              taskId: string;
              victimCardId: string;
              victimCard: CardRecord;
            }) => boolean;
            repairTaskCardIds?: (taskId: string, cardIds: string[]) => void;
          }
        ) => {
          ok: boolean;
          newCard?: CardRecord;
          reason?:
            | 'victim_missing'
            | 'protected'
            | 'io_error'
            | 'conflict'
            | 'write_failed';
          error?: string;
        };
      };
      if (typeof store.replaceAutoVisual !== 'function') {
        return { committed: false, accepted: false };
      }
      let victimAnchorForRemoval: number | null = null;
      try {
        const victimMeta = ctx.store.readCardWithMeta(evaluation.victimCardId);
        if (victimMeta && Number.isFinite(victimMeta.anchorSeconds)) {
          victimAnchorForRemoval = Math.max(0, Math.floor(victimMeta.anchorSeconds));
        }
      } catch {
        victimAnchorForRemoval = null;
      }
      const result = store.replaceAutoVisual(
        { newCard: saveInput, autoFrameMeta: serialized },
        evaluation.victimCardId,
        {
          guard: ({ victimCardId: victimId }) => {
            try {
              const refs = this.options.getActiveCardNoteRefs?.(victimId) ?? [];
              return refs.length === 0;
            } catch {
              return false;
            }
          },
          repairTaskCardIds: (taskId, cardIds) => {
            try {
              ctx.tasks.updateTask({ id: taskId, cardIds });
            } catch {
              // SQLite card_ids_json remains authoritative.
            }
          }
        }
      );
      if (!result.ok) {
        ctx.log('video-distill-pool-replace-failed', {
          taskId: session.taskId,
          victimCardId: evaluation.victimCardId,
          reason: result.reason ?? null,
          message: result.error
        });
        if (result.reason === 'victim_missing') {
          // Confirmed absent from the DB: drop the stale pool member so the
          // next evaluation can move on instead of retrying a gone card.
          state.pool.removeById(evaluation.victimCardId);
          session.cardIds = session.cardIds.filter((id) => id !== evaluation.victimCardId);
          this.sessionCardIndex.set(session.taskId, [...session.cardIds]);
        } else if (result.reason === 'protected') {
          // Protected: lock it in this session and retry the SAME candidate
          // against the next eligible victim.
          state.pool.lockById(evaluation.victimCardId);
        }
        return { committed: false, accepted: false };
      }
      if (!state.pool.commitReplace(evaluation.victimCardId, candidate)) {
        return { committed: false, accepted: false };
      }
      const victimIndex = session.cardIds.indexOf(evaluation.victimCardId);
      if (victimIndex >= 0) {
        session.cardIds.splice(victimIndex, 1);
      }
      if (victimAnchorForRemoval !== null) {
        const anchorIndex = session.captureAnchors.indexOf(victimAnchorForRemoval);
        if (anchorIndex >= 0) {
          session.captureAnchors.splice(anchorIndex, 1);
        } else if (victimIndex >= 0 && victimIndex < session.captureAnchors.length) {
          session.captureAnchors.splice(victimIndex, 1);
        }
      }
      session.cardIds.push(newCardId);
      session.captureAnchors.push(anchorSeconds);
      session.replacedFrames += 1;
      this.sessionCardIndex.set(session.taskId, [...session.cardIds]);
      session.capturedFrames = Math.max(0, session.capturedFrames);
      // The logical card count is unchanged, but the persisted task counter may
      // still need the first replacement to be visible.
      session.lastCaptureAt = now.toISOString();
      session.lastFrame = frame;
      if (frame.captureSource) session.lastCaptureSource = frame.captureSource;
      if (typeof frame.durationSeconds === 'number' && Number.isFinite(frame.durationSeconds)) {
        session.lastDurationSeconds = resolveAuthoritativeDurationSeconds([
          session.lastDurationSeconds,
          frame.durationSeconds
        ]);
        session.observedDurationSeconds =
          session.observedDurationSeconds ?? session.lastDurationSeconds;
      }
      return {
        committed: true,
        accepted: true,
        cardId: newCardId,
        victimCardId: evaluation.victimCardId
      };
    }
    try {
      ctx.store.saveCard({ ...saveInput, autoFrameMeta: serialized });
    } catch (error) {
      ctx.log('video-distill-pool-add-error', {
        taskId: session.taskId,
        message: errorMessage(error)
      });
      return { committed: false, accepted: false };
    }
    if (!state.pool.commitAdd(candidate)) {
      return { committed: true, accepted: false };
    }
    session.cardIds.push(newCardId);
    this.sessionCardIndex.set(session.taskId, [...session.cardIds]);
    session.capturedFrames += 1;
    session.captureAnchors.push(anchorSeconds);
    session.lastCaptureAt = now.toISOString();
    session.lastFrame = frame;
    if (frame.captureSource) session.lastCaptureSource = frame.captureSource;
    if (typeof frame.durationSeconds === 'number' && Number.isFinite(frame.durationSeconds)) {
      session.lastDurationSeconds = resolveAuthoritativeDurationSeconds([
        session.lastDurationSeconds,
        frame.durationSeconds
      ]);
      session.observedDurationSeconds =
        session.observedDurationSeconds ?? session.lastDurationSeconds;
    }
    return { committed: true, accepted: true, cardId: newCardId };
  }

  private victimPassesStoreGuards(
    ctx: PluginKernelContext,
    session: AutoCaptureSession,
    victimId: string
  ): boolean {
    const victim = ctx.store.readCardWithMeta(victimId);
    if (!victim) return false;
    if (victim.captureSource !== AUTO_VISUAL_SAMPLE || victim.taskId !== session.taskId) {
      return false;
    }
    // P0-3: human-marked frames (user_frame_value IS NOT NULL) are permanently
    // locked against automatic replacement. Fail closed if the read errors.
    try {
      const marks = (
        ctx.store as typeof ctx.store & {
          readUserFrameValues?: (ids: string[]) => Map<string, 'useful' | 'unnecessary'>;
        }
      ).readUserFrameValues?.([victimId]);
      if (marks && marks.get(victimId)) return false;
    } catch {
      return false;
    }
    if (
      victim.hasImage !== true ||
      victim.audioOnly === true ||
      Boolean(victim.audio) ||
      victim.transcript.length > 0 ||
      victim.captions.length > 0
    ) {
      return false;
    }
    try {
      const refs = this.options.getActiveCardNoteRefs?.(victimId) ?? [];
      if (refs.length > 0) return false;
    } catch {
      return false;
    }
    return true;
  }

  private saveCapturedCard(
    ctx: PluginKernelContext,
    session: AutoCaptureSession,
    frame: CapturedCourseFrame,
    note: string,
    captureSourceOverride?: AutoVisualSource,
    autoFrameMeta?: string
  ): string {
    const now = new Date();
    const cardId = this.nextCardId(session, now);
    const size = readPngSize(frame.png) ?? { width: 0, height: 0 };
    const anchorSeconds = Math.max(0, Math.floor(Number(frame.anchorSeconds) || 0));
    ctx.store.saveCard({
      id: cardId,
      day: session.day,
      created: formatLocalIso(now),
      source: 'webview',
      track: 'distill',
      course:
        normalizeMediaTitle(session.mediaTitle) ||
        normalizeMediaTitle(frame.mediaTitle) ||
        session.course,
      courseUrl: session.url,
      anchorSeconds,
      audio: null,
      captions: [],
      transcript: [],
      note,
      width: size.width,
      height: size.height,
      png: frame.png,
      durationSeconds: frame.durationSeconds ?? null,
      taskId: session.taskId,
      ...(captureSourceOverride ? { captureSource: captureSourceOverride } : {}),
      ...(autoFrameMeta ? { autoFrameMeta } : {})
    });
    session.cardIds.push(cardId);
    this.sessionCardIndex.set(session.taskId, session.cardIds);
    session.capturedFrames += 1;
    session.captureAnchors.push(anchorSeconds);
    session.lastCaptureAt = now.toISOString();
    session.lastFrame = frame;
    if (frame.captureSource) session.lastCaptureSource = frame.captureSource;
    if (typeof frame.durationSeconds === 'number' && Number.isFinite(frame.durationSeconds)) {
      session.lastDurationSeconds = resolveAuthoritativeDurationSeconds([
        session.lastDurationSeconds,
        frame.durationSeconds
      ]);
      session.observedDurationSeconds =
        session.observedDurationSeconds ?? session.lastDurationSeconds;
    }
    return cardId;
  }

  private replaceCardInPlaceForSettle(
    ctx: PluginKernelContext,
    session: AutoCaptureSession,
    victimCardId: string,
    frame: CapturedCourseFrame,
    features: { features: FrameFeatures; gray: Uint8Array | null; width: number; height: number },
    note: string
  ): string | null {
    const store = ctx.store as typeof ctx.store & {
      replaceAutoVisual?: (
        input: { newCard: SaveCardInput; autoFrameMeta: string },
        victimId: string,
        options?: {
          guard?: (input: {
            taskId: string;
            victimCardId: string;
            victimCard: CardRecord;
          }) => boolean;
          repairTaskCardIds?: (taskId: string, cardIds: string[]) => void;
        }
      ) => { ok: boolean; newCard?: CardRecord };
    };
    if (typeof store.replaceAutoVisual !== 'function') return null;
    if (!this.victimPassesStoreGuards(ctx, session, victimCardId)) return null;
    const now = new Date();
    const newCardId = this.nextCardId(session, now);
    const size = readPngSize(frame.png) ?? { width: 0, height: 0 };
    const anchorSeconds = Math.max(0, Math.floor(Number(frame.anchorSeconds) || 0));
    const anchorMs = Math.max(0, Number(frame.anchorSeconds) || 0) * 1000;
    const score = defaultFrameScorer(features.features);
    const serialized = serializeAutoFrameMeta({
      v: 1,
      anchorMs,
      score,
      features: features.features,
      isStart: false
    });
    const saveInput: SaveCardInput = {
      id: newCardId,
      day: session.day,
      created: formatLocalIso(now),
      source: 'webview',
      track: 'distill',
      course:
        normalizeMediaTitle(session.mediaTitle) ||
        normalizeMediaTitle(frame.mediaTitle) ||
        session.course,
      courseUrl: session.url,
      anchorSeconds,
      audio: null,
      captions: [],
      transcript: [],
      note,
      width: size.width,
      height: size.height,
      png: frame.png,
      durationSeconds: frame.durationSeconds ?? null,
      taskId: session.taskId,
      captureSource: AUTO_VISUAL_SAMPLE
    };
    const result = store.replaceAutoVisual(
      { newCard: saveInput, autoFrameMeta: serialized },
      victimCardId,
      {
        guard: ({ victimCardId: id }) => {
          try {
            return (this.options.getActiveCardNoteRefs?.(id) ?? []).length === 0;
          } catch {
            return false;
          }
        },
        repairTaskCardIds: (taskId, cardIds) => {
          try {
            ctx.tasks.updateTask({ id: taskId, cardIds });
          } catch {
            // SQLite card_ids_json remains authoritative.
          }
        }
      }
    );
    if (!result.ok) return null;
    const victimIdx = session.cardIds.indexOf(victimCardId);
    if (victimIdx >= 0) {
      session.cardIds.splice(victimIdx, 1, newCardId);
      if (victimIdx < session.captureAnchors.length) {
        session.captureAnchors.splice(victimIdx, 1, anchorSeconds);
      }
    } else {
      session.cardIds.push(newCardId);
      session.captureAnchors.push(anchorSeconds);
    }
    this.sessionCardIndex.set(session.taskId, [...session.cardIds]);
    if (session.framePool) {
      const candidate = {
        cardId: newCardId,
        anchorMs,
        features: features.features,
        score,
        captureSource: AUTO_VISUAL_SAMPLE,
        isStart: false
      };
      session.framePool.pool.removeById(victimCardId);
      session.framePool.pool.commitAdd(candidate);
    }
    session.lastCaptureAt = now.toISOString();
    session.lastFrame = frame;
    if (frame.captureSource) session.lastCaptureSource = frame.captureSource;
    return newCardId;
  }

  private captureIntervalCard(
    ctx: PluginKernelContext,
    session: AutoCaptureSession,
    frame: CapturedCourseFrame
  ): void {
    if (session.framePool) {
      // Explicit bounded pool: always evaluate even when full so higher-value
      // candidates can replace redundant victims instead of returning early.
      const probeState = session.visualProbe;
      const previousGrayValid = Boolean(probeState?.lastGray);
      const features = this.candidateFeatures(
        session,
        frame,
        null,
        previousGrayValid ? (probeState?.lastGray ?? null) : null,
        probeState?.lastGrayWidth ?? 0,
        probeState?.lastGrayHeight ?? 0
      );
      if (!features.gray) {
        // Undecodable PNG: never let it into the pool / DB.
        session.nullFrames += 1;
        session.lastCheckedAnchor = Math.max(0, Number(frame.anchorSeconds) || 0);
        return;
      }
      const signature = frameSignature(frame.png);
      const digest = signature?.sha256 ?? crypto.createHash('sha256').update(frame.png).digest('hex');
      if (session.lastDigest !== null && digest === session.lastDigest) {
        session.skippedDuplicates += 1;
        return;
      }
      const pooled = this.commitPooledVisual(
        ctx,
        session,
        frame,
        'scene_jump',
        features,
        `Web 自动截屏（每 ${session.intervalSeconds}s 采样，画面变化时新增）`
      );
      if (!pooled.accepted) {
        session.poolProbeSkips += 1;
        return;
      }
      if (probeState) {
        probeState.lastGray = features.gray;
        probeState.lastGrayWidth = features.width;
        probeState.lastGrayHeight = features.height;
        probeState.lastRetainedClarity = features.features.clarity;
      }
      session.lastDigest = digest;
      session.lastSignature = signature;
      session.lastCaptureAnchor = Math.max(0, Number(frame.anchorSeconds) || 0);
      session.lastCheckedAnchor = session.lastCaptureAnchor;
      this.syncFramePoolBudget(ctx, session);
      ctx.events.emit('cards:changed', { day: session.day });
      this.patchSessionTask(ctx, session, this.captureProgressPatch(session));
      return;
    }
    const signature = frameSignature(frame.png);
    const digest = signature?.sha256 ?? crypto.createHash('sha256').update(frame.png).digest('hex');
    if (session.lastDigest !== null && digest === session.lastDigest) {
      session.skippedDuplicates += 1;
      return;
    }
    if (
      signature &&
      signature.grid.length > 0 &&
      session.lastSignature &&
      session.lastSignature.grid.length === signature.grid.length &&
      signature.width === session.lastSignature.width &&
      signature.height === session.lastSignature.height
    ) {
      const diff = meanAbsDiff(signature.grid, session.lastSignature.grid);
      const worst = maxAbsDiff(signature.grid, session.lastSignature.grid);
      if (diff <= NEAR_DUPLICATE_MEAN && worst <= NEAR_DUPLICATE_MAX) {
        session.skippedDuplicates += 1;
        return;
      }
    }
    this.saveCapturedCard(
      ctx,
      session,
      frame,
      `Web 自动截屏（每 ${session.intervalSeconds}s 采样，画面变化时新增）`,
      this.autoVisualSourceFor(session, 'interval')
    );
    session.lastDigest = digest;
    session.lastSignature = signature;
    session.lastCaptureAnchor = Math.max(0, Number(frame.anchorSeconds) || 0);
    session.lastCheckedAnchor = session.lastCaptureAnchor;
    ctx.events.emit('cards:changed', { day: session.day });
    this.patchSessionTask(ctx, session, this.captureProgressPatch(session));
  }

  private isSessionWriteBlocked(session: AutoCaptureSession): boolean {
    return (
      session.stopped === true ||
      session.finalized === true ||
      session.acceptingFrames === false ||
      session.writesFrozen === true
    );
  }

  private async captureTick(
    session: AutoCaptureSession,
    pollMs = DEFAULT_VIDEO_TIME_STEP_MS
  ): Promise<void> {
    const ctx = this.ctx;
    if (!ctx || session.stopped || session.inFlight || session.acceptingFrames === false) return;
    const probeState = session.visualProbe;
    const reprobeTick = probeState?.reprobeInFlight === true;
    const reprobeBaseCardId = reprobeTick ? (probeState?.reprobeBaseCardId ?? null) : null;
    const reprobeBaseAnchorSeconds = reprobeTick
      ? (probeState?.reprobeBaseAnchorSeconds ?? null)
      : null;
    const reprobeBaseClarity = reprobeTick ? (probeState?.reprobeBaseClarity ?? 0) : 0;
    const reprobeBaseEdges = reprobeTick ? (probeState?.reprobeBaseEdges ?? 0) : 0;
    const reprobeBaseMediaKey = reprobeTick ? (probeState?.reprobeBaseMediaKey ?? null) : null;
    const reprobeBaseGeneration = reprobeTick ? (probeState?.reprobeBaseGeneration ?? null) : null;
    if (probeState && reprobeTick) {
      probeState.reprobeInFlight = false;
      probeState.reprobePending = false;
      probeState.reprobeBaseCardId = null;
      probeState.reprobeBaseAnchorSeconds = null;
      probeState.reprobeBaseMediaKey = null;
      probeState.reprobeBaseGeneration = null;
    }
    // Astra #06 P1-11: audio-only capture/backfill sessions must never call
    // captureFrame or emit a screenshot tick.
    if (session.contentProfile === 'audio_only' || session.framePolicy.kind === 'none') return;
    if (session.suspendedForLessonSwitch || session.awaitingMediaOwner) return;
    const liveTask = ctx.tasks.getTask(session.taskId);
    if (!liveTask || liveTask.status === 'cancelled') {
      session.stopped = true;
      clearTimeout(session.timer);
      if (this.session === session) this.session = null;
      if (this.backgroundSessions.get(session.captureSessionId) === session) {
        this.backgroundSessions.delete(session.captureSessionId);
      }
      return;
    }
    const capBefore = this.resolveSessionFrameCap(session);
    if (
      session.backfillTarget &&
      (capBefore.effective <= 0 || capBefore.usedFrames >= capBefore.totalCap)
    ) {
      this.markFrameLimitReached(ctx, session, capBefore.totalCap);
      return;
    }
    session.inFlight = true;
    try {
      const frame = await session.captureFrame();
      // P1-06: re-check acceptingFrames and writesFrozen AFTER async captureFrame()
      // returns so an in-flight frame can never write a card past a freeze barrier.
      if (this.isSessionWriteBlocked(session) || !ctx) {
        return;
      }
      // P1-11: an HTTP delete may land while captureFrame() is in flight.
      // Re-check the task row before any observation/persist path can create
      // an orphaned card for a deleted task.
      const liveAfterCapture = ctx.tasks.getTask(session.taskId);
      if (!liveAfterCapture || liveAfterCapture.status === 'cancelled') {
        session.stopped = true;
        clearTimeout(session.timer);
        this.forgetSessionIfCurrent(session);
        return;
      }
      if (typeof frame?.playbackRate === 'number' && Number.isFinite(frame.playbackRate)) {
        const normalizedRate = Math.max(1, frame.playbackRate);
        if (Math.abs(normalizedRate - session.lastPlaybackRate) >= 0.01) {
          session.lastPlaybackRate = normalizedRate;
          this.armSessionCaptureTimer(session, pollMs);
        }
      }
      if (!frame || !frame.png || frame.png.length === 0) {
        session.nullFrames += 1;
        if (session.nullFrames === 1) {
          ctx.log('video-distill-empty-frame', {
            taskId: session.taskId,
            reason: 'captureFrame-returned-null'
          });
        }
        this.patchSessionTask(ctx, session, {
          coverageNote: this.describeAutoCapture(session),
          progressLabel: this.describeProgressLabel(session)
        });
        return;
      }
      if (!session.url && typeof frame.url === 'string' && frame.url.trim()) {
        session.url = canonicalizeLessonUrl(frame.url.trim()) || frame.url.trim();
      }
      if (session.url && typeof frame.url === 'string' && frame.url.trim()) {
        const frameCanonical = canonicalizeLessonUrl(frame.url.trim()) || frame.url.trim();
        if (frameCanonical && !isSameLessonUrl(frameCanonical, session.url)) {
          if (session.isBackground) {
            session.awaitingLessonOwner = true;
            session.pendingLessonUrl = frameCanonical;
            session.suspendedForLessonSwitch = true;
            session.audioClosed = true;
            session.receptionClosed = true;
            this.notifyReception(session);
            ctx.log('video-distill-bg-identity-mismatch', {
              taskId: session.taskId,
              reason: 'lesson_url_switch',
              fromUrl: session.url,
              toUrl: frameCanonical
            });
            return;
          }
          if (!session.awaitingLessonOwner) {
            session.awaitingLessonOwner = true;
            session.pendingLessonUrl = frameCanonical;
            this.patchSessionTask(ctx, session, {
              progressLabel: '检测到课程链接变化，已暂停抓帧等待归属确认',
              coverageNote: this.describeAutoCapture(session)
            });
            ctx.log('video-distill-lesson-switch-paused', {
              taskId: session.taskId,
              fromUrl: session.url,
              toUrl: frameCanonical
            });
          }
          return;
        }
        if (session.awaitingLessonOwner) {
          if (session.isBackground) return;
          session.awaitingLessonOwner = false;
          session.pendingLessonUrl = null;
          this.patchSessionTask(ctx, session, this.captureProgressPatch(session));
        }
      }

      const observed = this.observeFrameMedia(ctx, session, frame);
      if (observed.blocked) {
        if (observed.pending === true) {
          // P1-02: quarantined conflicting/pending probe; keep reception reversible.
          return;
        }
        const isEofBoundary =
          observed.boundaryReason === 'ended' || observed.boundaryReason === 'near_eof';
        const isRewindBoundary = observed.boundaryReason === 'tail_rewind';
        if (isEofBoundary || isRewindBoundary) {
          // P1-05: stop new frame sampling synchronously, while keeping a bounded
          // tail reception window open for this generation's final audio chunk.
          session.acceptingFrames = false;
          clearTimeout(session.timer);
          if (!session.captureAudio) {
            session.audioClosed = true;
            session.receptionClosed = true;
            this.notifyReception(session);
          } else if (
            !session.finalChunkReceived &&
            !session.audioClosed &&
            !session.receptionClosed
          ) {
            const tailWindowMs = Math.max(
              FINAL_CHUNK_GRACE_MS,
              this.options.windowCloseDrainTimeoutMs ?? 4_500,
              10_000
            );
            session.tailWindowOpen = true;
            session.tailWindowDeadlineAt = Date.now() + tailWindowMs;
          }
          if (session.preSample) {
            this.triggerPreSampleBoundary(
              session,
              observed.boundaryReason ?? 'ended',
              observed.cutoffAnchorSeconds ?? null
            );
            return;
          }
          if (session.isBackground) {
            ctx.log('video-distill-bg-identity-mismatch', {
              taskId: session.taskId,
              reason: observed.boundaryReason ?? 'ended'
            });
          } else if (this.options.onConfirmedBoundary) {
            // P1-04: deliver confirmed boundary to unified foreground finalizer.
            this.options.onConfirmedBoundary({
              taskId: session.taskId,
              captureSessionId: session.captureSessionId,
              reason: observed.boundaryReason ?? 'ended',
              isBackground: false,
              cutoffAnchorSeconds: observed.cutoffAnchorSeconds ?? null
            });
          } else {
            void this.stopWebDistill({
              expectedTaskId: session.taskId,
              expectedCaptureSessionId: session.captureSessionId,
              stopReason: observed.boundaryReason ?? 'ended'
            });
          }
          return;
        }
        if (session.isBackground) {
          session.audioClosed = true;
          session.receptionClosed = true;
          this.notifyReception(session);
          ctx.log('video-distill-bg-identity-mismatch', {
            taskId: session.taskId,
            reason: observed.boundaryReason ?? 'media_switch'
          });
        }
        return;
      }
      if (observed.metaChanged) {
        this.patchSessionTask(ctx, session, {
          ...(session.mediaKey ? { mediaKey: session.mediaKey } : {}),
          title: session.title,
          course: session.course,
          lesson: session.lesson,
          durationSeconds: session.observedDurationSeconds ?? session.lastDurationSeconds,
          coverageNote: this.describeAutoCapture(session)
        });
      }
      this.syncFramePoolBudget(ctx, session);
      if (session.preSample) {
        if (this.isSessionWriteBlocked(session)) {
          return;
        }
        if (session.lastObservedEnded || frame.ended === true) {
          this.triggerPreSampleBoundary(
            session,
            'ended',
            Math.max(0, Number(frame.anchorSeconds) || session.preSampleCapturedSeconds || 0)
          );
          return;
        }
        if (session.lastObservedPaused) return;
        this.collectPreSampleFrame(ctx, session, frame);
        return;
      }
      if (session.lastObservedPaused || session.lastObservedEnded) {
        return;
      }
      if (this.isSessionWriteBlocked(session)) {
        return;
      }

      const capAfter = this.resolveSessionFrameCap(session);
      if (
        session.backfillTarget &&
        (capAfter.effective <= 0 || capAfter.usedFrames >= capAfter.totalCap)
      ) {
        this.markFrameLimitReached(ctx, session, capAfter.totalCap);
        return;
      }

      // 定向补录：每次轮询都检查视频当前时刻（即使本帧会被去重/跳过也要观察）。
      if (session.backfillTarget) {
        this.observeBackfillPosition(
          ctx,
          session,
          Math.max(0, Number(frame.anchorSeconds) || 0),
          frame
        );
        if (session.stopped) return;
      }

      const anchorSeconds = Math.max(0, Number(frame.anchorSeconds) || 0);
      const observedDuration = session.observedDurationSeconds ?? session.lastDurationSeconds;
      const profile = session.contentProfile;
      const isUnlimited = session.framePolicy.kind === 'unlimited' && !session.backfillTarget;
      // P1-09: a first reliable / changed duration must reach the pool BEFORE
      // the frame is evaluated, so the capacity K and time buckets stay true.
      this.syncFramePoolBudget(ctx, session);
      const usedForBudget = session.backfillTarget
        ? Math.max(0, capAfter.usedFrames - session.baseFrames)
        : capAfter.usedFrames;
      const remainingBudgetForCount = Math.max(1, capAfter.effective - usedForBudget);
      const preset = profile
        ? resolveDistillPresetParams(profile, { durationSeconds: observedDuration })
        : null;
      const allowance =
        !isUnlimited && profile && observedDuration !== null && !session.backfillTarget
          ? resolveFrameBudgetAllowance({
              effectiveMaxFrames: capAfter.effective,
              capturedFrames: capAfter.usedFrames,
              durationSeconds: observedDuration,
              anchorSeconds
            })
          : null;
      const poolActive = session.framePool !== null;
      const poolFull = session.framePool?.pool.isFull === true;
      // P1-08: interval mode without a pool keeps the historical hard budget only when bounded;
      // unlimited mode never blocks on frame allowance or 120s sliding windows.
      if (!isUnlimited && !poolActive && allowance && allowance.exhausted && !allowance.inTail) {
        session.lastCheckedAnchor = anchorSeconds;
        return;
      }

      if (
        !isUnlimited &&
        !poolActive &&
        profile &&
        observedDuration !== null &&
        !session.backfillTarget
      ) {
        const windowLimit = resolveSlidingWindowFrameLimit(capAfter.effective, observedDuration);
        if (
          windowLimit > 0 &&
          countFramesInSlidingWindow(session.captureAnchors, anchorSeconds, 120) >= windowLimit
        ) {
          session.slidingWindowSkips += 1;
          session.lastCheckedAnchor = anchorSeconds;
          return;
        }
      }

      if (session.detectionMode === 'interval') {
        if (frame.seeking === true) return;
        if (!isUnlimited && profile && observedDuration !== null && session.lastCaptureAnchor !== null) {
          const dynamicInterval = resolveDynamicCooldown({
            presetCooldownSeconds: session.intervalSeconds,
            remainingDurationSeconds: Math.max(0, observedDuration - anchorSeconds),
            remainingBudgetFrames: Math.max(
              1,
              allowance?.remainingBudgetFrames ?? remainingBudgetForCount
            )
          });
          if (anchorSeconds - session.lastCaptureAnchor < dynamicInterval) {
            session.lastCheckedAnchor = anchorSeconds;
            return;
          }
        } else if (isUnlimited && session.lastCaptureAnchor !== null) {
          if (observed.userSeekSettled === true) {
            // P2-01: explicit user seek resets the interval timing baseline so an
            // uncovered backward region samples immediately instead of stalling.
            session.lastCaptureAnchor = null;
          } else if (anchorSeconds < session.lastCaptureAnchor) {
            const alreadyCovered = session.captureAnchors.some(
              (a) => Math.abs(a - anchorSeconds) < session.intervalSeconds * 0.8
            );
            if (alreadyCovered) {
              session.lastCheckedAnchor = anchorSeconds;
              return;
            }
            session.lastCaptureAnchor = null;
          } else if (anchorSeconds - session.lastCaptureAnchor < session.intervalSeconds) {
            session.lastCheckedAnchor = anchorSeconds;
            return;
          }
        }
        this.captureIntervalCard(ctx, session, frame);
        return;
      }

      const signature = extractVisualSignature(frame.png, {
        videoWidth: frame.videoWidth ?? null,
        videoHeight: frame.videoHeight ?? null,
        viewportFallback: frame.captureSource === 'viewport',
        contentProfile: session.contentProfile,
        subtitleMaskEnabled: session.contentProfile !== 'code_demo'
      });
      if (!signature) {
        const digest = crypto.createHash('sha256').update(frame.png).digest('hex');
        if (session.lastDigest !== null && digest === session.lastDigest) {
          session.skippedDuplicates += 1;
          return;
        }
        if (session.framePool) {
          // P1-08: a frame whose PNG failed to parse must never enter the pool
          // or the DB; only a valid PNG signature may be saved.
          session.nullFrames += 1;
          session.lastCheckedAnchor = anchorSeconds;
          return;
        }
        this.saveCapturedCard(
          ctx,
          session,
          frame,
          `Web 自动蒸馏 · 画面变化（${captureSourceLabel(frame.captureSource)}）`,
          this.autoVisualSourceFor(session, 'scene_jump')
        );
        session.lastDigest = digest;
        session.lastCheckedAnchor = anchorSeconds;
        session.lastCaptureAnchor = anchorSeconds;
        ctx.events.emit('cards:changed', { day: session.day });
        this.patchSessionTask(ctx, session, this.captureProgressPatch(session));
        return;
      }

      let dynamicCooldownSeconds: number | undefined;
      if (profile) {
        if (isUnlimited) {
          // Unlimited mode never stretches cooldown by remaining frame budget and
          // caps talking_head's legacy 15s cooldown so rapid data cards survive.
          const baseCooldown = preset?.cooldownSeconds ?? 2.5;
          dynamicCooldownSeconds =
            profile === 'talking_head' ? Math.min(baseCooldown, 2.0) : baseCooldown;
        } else {
          const remainingBudget = poolActive
            ? Math.max(1, capAfter.effective)
            : Math.max(1, allowance?.remainingBudgetFrames ?? remainingBudgetForCount);
          const remainingDuration =
            observedDuration !== null ? Math.max(0, observedDuration - anchorSeconds) : null;
          dynamicCooldownSeconds = resolvePoolAwareCooldown({
            poolFull,
            presetCooldownSeconds: preset?.cooldownSeconds ?? 2.5,
            remainingDurationSeconds: remainingDuration,
            remainingBudgetFrames: remainingBudget,
            lowMotionStreak: session.lowMotionStreak
          });
        }
      }

      const wallNowMs = Date.now();
      const hasPlaybackRate =
        typeof frame.playbackRate === 'number' && Number.isFinite(frame.playbackRate);
      const elapsedWallSeconds =
        hasPlaybackRate && session.lastCheckWallMs !== null
          ? Math.max(0, (wallNowMs - session.lastCheckWallMs) / 1000)
          : undefined;
      session.lastCheckWallMs = wallNowMs;
      const decision = evaluateFrameJump(session.lastVisual, signature, {
        anchorSeconds,
        paused: frame.paused === true,
        prevCheckedAnchor: session.lastCheckedAnchor,
        lastCaptureAnchor: session.lastCaptureAnchor,
        mode: session.detectionMode,
        contentProfile: session.contentProfile,
        useAdvanced: session.useAdvanced,
        sensitivity: session.sensitivity,
        ...(dynamicCooldownSeconds !== undefined
          ? { cooldownSeconds: dynamicCooldownSeconds }
          : {}),
        maxHeartbeatSeconds: session.contentProfile ? undefined : this.options.maxHeartbeatSeconds,
        playbackRate: hasPlaybackRate ? frame.playbackRate : undefined,
        elapsedWallSeconds: elapsedWallSeconds,
        seeking: frame.seeking,
        readyState: frame.readyState,
        capturedFrames: session.capturedTimeline,
        rowChangeSummary: session.rowChangeMemory.summary,
        unlimitedFrames: isUnlimited,
        rescueSmallCard: isUnlimited
      });
      const nextRowMemory =
        session.lastVisual !== null
          ? updateRowChangeMemory(session.rowChangeMemory, session.lastVisual, signature, {
              subtitleBandRatio: signature.subtitleBandRatio
            })
          : session.rowChangeMemory;
      session.rowChangeMemory = nextRowMemory;
      const previousGrayValid = Boolean(probeState?.lastGray);
      const features = this.candidateFeatures(
        session,
        frame,
        null,
        previousGrayValid ? (probeState?.lastGray ?? null) : null,
        probeState?.lastGrayWidth ?? 0,
        probeState?.lastGrayHeight ?? 0
      );
      if (decision.reason === 'seeking_settle_skip') return;
      if (decision.reason === 'revisit_skip') {
        session.revisitSkips += 1;
        session.lastVisual = signature;
        session.lastCaptureAnchor = anchorSeconds;
        session.lastCheckedAnchor = anchorSeconds;
        return;
      }
      session.lastCheckedAnchor = anchorSeconds;

      // Animated text-card settle reprobe: replace the half-animated card
      // in-place ONLY for the same generation, same media, no seek, and inside
      // a small forward window from the base card anchor (P2-02).
      const effectiveStepSec = Math.max(
        1.5,
        2 * (pollMs / 1000) * (hasPlaybackRate ? Math.max(1, frame.playbackRate!) : Math.max(1, session.lastPlaybackRate || 1))
      );
      const anchorDelta =
        reprobeBaseAnchorSeconds !== null ? anchorSeconds - reprobeBaseAnchorSeconds : Number.NaN;
      const reprobeEligible =
        reprobeTick &&
        reprobeBaseCardId !== null &&
        reprobeBaseGeneration === session.generation &&
        (!reprobeBaseMediaKey || session.mediaKey === reprobeBaseMediaKey) &&
        frame.seeking !== true &&
        observed.userSeekSettled !== true &&
        decision.reason !== 'seek_backward' &&
        decision.reason !== 'seek_forward' &&
        decision.reason !== 'seek_jump' &&
        Number.isFinite(anchorDelta) &&
        anchorDelta >= 0 &&
        anchorDelta <= effectiveStepSec;
      if (
        reprobeEligible &&
        reprobeBaseCardId &&
        (features.features.edges > reprobeBaseEdges + 0.005 ||
          features.features.clarity > reprobeBaseClarity + 0.03) &&
        session.lastVisual !== null
      ) {
        const settleDiff = compareVisualSignatures(session.lastVisual, signature, {
          subtitleMaskEnabled: session.contentProfile !== 'code_demo',
          centerMaskEnabled: false
        });
        const sameCardSettling =
          settleDiff.weightedMad < 40 && settleDiff.dHashDistance <= 22;
        if (sameCardSettling) {
          const replacedId = this.replaceCardInPlaceForSettle(
            ctx,
            session,
            reprobeBaseCardId,
            frame,
            features,
            this.describeSceneNote('scene_jump', frame.captureSource, settleDiff)
          );
          if (replacedId) {
            session.lastVisual = signature;
            session.lastCaptureAnchor = anchorSeconds;
            session.capturedTimeline = session.capturedTimeline.filter(
              (entry) => entry.cardId !== reprobeBaseCardId
            );
            session.capturedTimeline.push({ anchorSeconds, signature, cardId: replacedId });
            if (probeState) {
              probeState.lastGray = features.gray;
              probeState.lastGrayWidth = features.width;
              probeState.lastGrayHeight = features.height;
              probeState.lastRetainedClarity = features.features.clarity;
            }
            ctx.events.emit('cards:changed', { day: session.day });
            this.patchSessionTask(ctx, session, this.captureProgressPatch(session));
            return;
          }
        }
      }

      // P1-07: the one-shot short reprobe can confirm a local edge gain and
      // bypass cooldown/duplicate skips. It never triggers another reprobe.
      const clarityImproved =
        probeState !== null &&
        features.features.clarity > (probeState.lastRetainedClarity ?? 0) + 0.05;
      const confirmedReprobe =
        reprobeTick &&
        decision.action === 'skip' &&
        (decision.reason === 'cooldown_skip' || decision.reason === 'duplicate_skip') &&
        (features.features.gain > 0 || clarityImproved);
      if (decision.action === 'skip' && !confirmedReprobe) {
        if (probeState && !reprobeTick && features.features.gain > 0) {
          this.scheduleShortReprobe(session, frame.playbackRate);
        }
        if (decision.reason === 'duplicate_skip') session.skippedDuplicates += 1;
        return;
      }

      let savedCardId: string | undefined;
      const pooled = session.framePool
        ? this.commitPooledVisual(
            ctx,
            session,
            frame,
            confirmedReprobe ? 'scene_jump' : decision.reason,
            features
          )
        : { committed: true, accepted: true };
      if (!session.framePool) {
        const source = this.autoVisualSourceFor(
          session,
          confirmedReprobe ? 'scene_jump' : decision.reason
        );
        savedCardId = this.saveCapturedVisualAndUpdateSession(
          ctx,
          session,
          frame,
          confirmedReprobe ? 'scene_jump' : decision.reason,
          decision.metrics,
          source
        );
      } else {
        savedCardId = pooled.cardId;
      }
      if (pooled.accepted) {
        session.lastVisual = signature;
        session.lastCaptureAnchor = anchorSeconds;
        // P1-11: the revisit timeline is keyed by cardId. A replacement removes
        // the evicted anchor so rewinding can never dedupe against a deleted
        // image; a plain add records its new card.
        if (pooled.victimCardId) {
          session.capturedTimeline = session.capturedTimeline.filter(
            (entry) =>
              entry.cardId !== pooled.victimCardId &&
              Math.abs(entry.anchorSeconds - anchorSeconds) > 1e-6
          );
        }
        session.capturedTimeline.push({
          anchorSeconds,
          signature,
          ...(savedCardId ? { cardId: savedCardId } : {})
        });
        if (probeState) {
          probeState.lastGray = features.gray;
          probeState.lastGrayWidth = features.width;
          probeState.lastGrayHeight = features.height;
          probeState.lastRetainedClarity = features.features.clarity;
        }
        if (
          probeState &&
          !reprobeTick &&
          savedCardId &&
          !session.backfillTarget &&
          (features.features.gain > 0 ||
            decision.reason === 'scene_jump' ||
            decision.reason === 'seek_backward')
        ) {
          this.scheduleShortReprobe(session, frame.playbackRate, {
            cardId: savedCardId,
            anchorSeconds,
            clarity: features.features.clarity,
            edges: features.features.edges
          });
        }
      }
      if (decision.metrics) {
        session.lowMotionStreak = nextLowMotionStreak(
          session.lowMotionStreak,
          decision.metrics,
          decision.thresholds
        );
      }
      // Increment reason counters only for an accepted capture.
      if (pooled.accepted) {
        if (decision.reason === 'scene_jump') session.sceneJumps += 1;
        else if (decision.reason === 'seek_jump') session.seekJumps += 1;
        else if (decision.reason === 'seek_forward') {
          session.seekJumps += 1;
          session.seekForwards += 1;
        } else if (decision.reason === 'seek_backward') {
          session.seekJumps += 1;
          session.seekBackwards += 1;
        } else if (decision.reason === 'heartbeat') session.heartbeats += 1;
      }
      if (pooled.committed && !pooled.accepted) {
        ctx.events.emit('cards:changed', { day: session.day });
        this.patchSessionTask(ctx, session, this.captureProgressPatch(session));
        return;
      }
      if (!pooled.accepted) {
        session.lastCheckedAnchor = anchorSeconds;
        session.poolProbeSkips += 1;
        return;
      }
      ctx.events.emit('cards:changed', { day: session.day });
      this.patchSessionTask(ctx, session, this.captureProgressPatch(session));
      return;
    } catch (error) {
      ctx.log('video-distill-auto-capture-error', {
        taskId: session.taskId,
        message: errorMessage(error)
      });
    } finally {
      session.inFlight = false;
    }
  }

  private saveCapturedVisualAndUpdateSession(
    ctx: PluginKernelContext,
    session: AutoCaptureSession,
    frame: CapturedCourseFrame,
    reason: FrameJumpReason,
    metrics: FrameJumpMetrics | null,
    captureSourceOverride?: AutoVisualSource
  ): string {
    return this.saveCapturedCard(
      ctx,
      session,
      frame,
      this.describeSceneNote(reason, frame.captureSource, metrics),
      captureSourceOverride
    );
  }

  async startWebDistill(
    input: StartWebDistillInput,
    captureFrame?: CaptureFrameFn
  ): Promise<DistillTaskActionResult> {
    const ctx = this.requireContext();
    if (!ctx) return { ok: false, error: 'video-distill 插件尚未初始化' };
    if (this.disposing || this.shutdownTailFlush) {
      return { ok: false, error: '应用正在退出，暂不接受新任务' };
    }
    const mode: unknown = input.mode;
    if (mode === 'auto_capture') {
      if (this.startingAutoCapture) {
        return { ok: false, error: '后台蒸馏正在启动，请稍候' };
      }
      this.startingAutoCapture = true;
      try {
        if (typeof captureFrame !== 'function') {
          return {
            ok: false,
            error:
              'Web 自动蒸馏需要应用内课程页提供的 captureFrame 回调（HTTP 调用无法截屏）；请从应用内「蒸馏池」页启动，或改用 download_url / 手动笔记'
          };
        }
        const rawUrl = nonEmpty(input.url);
        if (rawUrl && !parseHttpUrl(rawUrl)) {
          return { ok: false, error: 'url 必须是 http/https 地址' };
        }
        const rawDetection: unknown = input.detectionMode;
        if (
          rawDetection !== undefined &&
          rawDetection !== null &&
          rawDetection !== 'scene' &&
          rawDetection !== 'hybrid' &&
          rawDetection !== 'interval'
        ) {
          return { ok: false, error: 'detectionMode 必须是 scene / hybrid / interval 之一' };
        }
        let configuredMode: WebDistillDetectionMode | undefined;
        try {
          configuredMode = this.options.getDefaultDetectionMode?.();
        } catch {
          configuredMode = undefined;
        }
        const profile = isDistillContentPresetId(input.contentProfile)
          ? input.contentProfile
          : undefined;
        const initialDuration =
          typeof input.durationSeconds === 'number' &&
          Number.isFinite(input.durationSeconds) &&
          input.durationSeconds > 0
            ? input.durationSeconds
            : null;
        const preset = profile
          ? resolveDistillPresetParams(profile, { durationSeconds: initialDuration })
          : null;
        const fallbackDetection: WebDistillDetectionMode =
          rawDetection === 'scene' || rawDetection === 'hybrid' || rawDetection === 'interval'
            ? rawDetection
            : configuredMode === 'scene' ||
                configuredMode === 'hybrid' ||
                configuredMode === 'interval'
              ? configuredMode
              : input.intervalSeconds !== undefined
                ? 'interval'
                : 'scene';
        const detectionMode = effectiveDistillDetectionMode(
          profile,
          input.contentUseAdvanced,
          fallbackDetection
        );
        const rawSensitivity: unknown = input.sensitivity;
        if (
          rawSensitivity !== undefined &&
          rawSensitivity !== null &&
          rawSensitivity !== 'low' &&
          rawSensitivity !== 'medium' &&
          rawSensitivity !== 'high'
        ) {
          return { ok: false, error: 'sensitivity 必须是 low / medium / high 之一' };
        }
        const explicitSensitivity: SceneSensitivity | undefined =
          rawSensitivity === 'low' || rawSensitivity === 'medium' || rawSensitivity === 'high'
            ? rawSensitivity
            : undefined;
        if (profile === 'audio_only' && input.captureAudio === false) {
          return { ok: false, error: 'audio_only 纯音频模式与 captureAudio=false 冲突' };
        }
        let framePolicy: FramePolicy;
        try {
          framePolicy = resolveFramePolicy({
            contentProfile: profile,
            maxFrames:
              input.maxFrames !== undefined
                ? input.maxFrames
                : profile === 'audio_only'
                  ? 0
                  : this.resolveDefaultMaxFrames()
          });
        } catch (error) {
          return { ok: false, error: errorMessage(error) };
        }
        const captureAudio = effectiveCaptureAudio(profile, input.captureAudio);
        const rawAsrMode: unknown = input.asrMode;
        if (
          rawAsrMode !== undefined &&
          rawAsrMode !== null &&
          rawAsrMode !== 'realtime' &&
          rawAsrMode !== 'offline'
        ) {
          return { ok: false, error: 'asrMode 必须是 realtime / offline 之一' };
        }
        let defaultAsrMode: AsrMode = 'realtime';
        try {
          defaultAsrMode = this.options.getDefaultAsrMode?.() ?? 'realtime';
        } catch {
          defaultAsrMode = 'realtime';
        }
        const asrMode: AsrMode =
          rawAsrMode === 'offline' || rawAsrMode === 'realtime' ? rawAsrMode : defaultAsrMode;
      const asrProvider = this.resolveAsrProvider(input.asrProvider);
        const canonicalUrl = canonicalizeLessonUrl(rawUrl) || rawUrl;
        const requestedMediaKey = nonEmpty(input.mediaKey) || null;
        const requestedIdentity = normalizeDistillVideoIdentity({
          url: canonicalUrl,
          mediaKey: requestedMediaKey,
          videoId: nonEmpty(input.videoId) || null
        });
        const continueFromPreSampleId = nonEmpty(input.continueFromPreSampleTaskId);
        if (this.session && !this.session.stopped) {
          const activeIdentity = normalizeDistillVideoIdentity({
            url: this.session.url,
            mediaKey: this.session.mediaKey,
            videoId: this.session.videoId
          });
          // Astra Final P1-3: when continuing a specific pre-sample task,
          // NEVER reuse a different active task U even if it shares the same URL/identity.
          if (isSameDistillVideoIdentity(activeIdentity, requestedIdentity)) {
            const existing = ctx.tasks.getTask(this.session.taskId);
            if (
              existing &&
              existing.status !== 'cancelled' &&
              (!continueFromPreSampleId || existing.id === continueFromPreSampleId)
            ) {
              return { ok: true, task: existing };
            }
          }
          if (input.disallowReplaceActiveSession) {
            return {
              ok: false,
              error: continueFromPreSampleId
                ? '前台内置浏览器正在采集另一个活跃任务，拒绝复用其他任务以继续当前预采样任务'
                : '前台内置浏览器正在采集另一节课程，拒绝覆盖现有会话'
            };
          }
          await this.stopWebDistill({
            expectedTaskId: this.session.taskId,
            expectedCaptureSessionId: this.session.captureSessionId,
            stopReason: 'replaced'
          });
        }
        const requestedIntervalSeconds = normalizeIntervalSeconds(
          input.intervalSeconds,
          this.defaultIntervalSeconds(),
          MIN_WEB_INTERVAL_SECONDS,
          300
        );
        const effectiveParams = resolveEffectiveDistillParams(
          profile ?? DEFAULT_PIPELINE_CONTENT_PROFILE,
          {
            durationSeconds: initialDuration,
            useAdvanced: input.contentUseAdvanced
          },
          {
            detectionMode,
            sensitivity: explicitSensitivity,
            intervalSeconds: requestedIntervalSeconds
          }
        );
        const sensitivity: SceneSensitivity = profile
          ? input.contentUseAdvanced
            ? (explicitSensitivity ?? effectiveParams.sensitivity)
            : effectiveParams.sensitivity
          : (explicitSensitivity ?? 'medium');
        const intervalSeconds =
          profile && !input.contentUseAdvanced
            ? effectiveParams.intervalSeconds
            : requestedIntervalSeconds;
        let autoFinalizeOnLessonSwitch = true;
        try {
          autoFinalizeOnLessonSwitch = this.options.getAutoFinalizeOnLessonSwitch?.() ?? true;
        } catch {
          autoFinalizeOnLessonSwitch = true;
        }
        const pollMs =
          detectionMode === 'interval'
            ? intervalSeconds * 1000
            : (this.options.scenePollMs ?? DEFAULT_VIDEO_TIME_STEP_MS);
        const initialPlaybackRate =
          typeof input.playbackRate === 'number' && Number.isFinite(input.playbackRate)
            ? Math.max(1, input.playbackRate)
            : 1;
        const explicitTitle = nonEmpty(input.title);
        const mediaTitle = normalizeMediaTitle(input.mediaTitle);
        const rawCourse = nonEmpty(input.course);
        const rawLesson = nonEmpty(input.lesson);
        const title =
          mediaTitle ||
          (explicitTitle && !isGenericPlatformTitle(explicitTitle)
            ? explicitTitle
            : rawCourse && !isGenericPlatformTitle(rawCourse)
              ? rawCourse
              : explicitTitle || 'Web 自动蒸馏');
        const course =
          rawCourse && (!isGenericPlatformTitle(rawCourse) || !mediaTitle)
            ? rawCourse
            : mediaTitle || rawCourse || title;
        const lesson =
          rawLesson && (!isGenericPlatformTitle(rawLesson) || !mediaTitle)
            ? rawLesson
            : mediaTitle || rawLesson || title;
        const mediaAuthor = normalizeMediaTitle(input.mediaAuthor, 60);
        const videoId = nonEmpty(input.videoId) || null;
        const mediaSrc = nonEmpty(input.mediaSrc) || null;
        const singleVideoUrl = nonEmpty(input.singleVideoUrl) || null;
        const mediaPlatform = requestedMediaKey ? (requestedMediaKey.split(':')[0] ?? null) : null;
        const pageUrl = nonEmpty(input.pageUrl) || canonicalUrl;
        const subject = nonEmpty(input.subject);
        const day = ctx.getDay();
        const initialLabel =
          detectionMode === 'interval'
            ? `等待第一张截图（每 ${intervalSeconds}s 采样）`
            : detectionMode === 'hybrid'
              ? `等待第一帧（场景跳变 + ${preset?.maxHeartbeatSeconds ?? this.options.maxHeartbeatSeconds ?? 45}s 心跳保底，轮询 ${pollMs}ms）`
              : `等待第一帧（场景跳变检测，轮询 ${pollMs}ms）`;
        const preSample = input.preSample === true && !continueFromPreSampleId;
        const preSampleWindow = preSample ? resolvePreSampleWindow(initialDuration) : null;
        const initialPreSampleState: TaskPreviewState | null = preSample && preSampleWindow
          ? {
              phase: 'sampling',
              targetSeconds: preSampleWindow.targetSeconds,
              sourceMode: 'auto_capture',
              frameCount: 0,
              transcriptReady: false,
              updatedAt: new Date().toISOString()
            }
          : null;
        const resumable =
          preSample || continueFromPreSampleId
            ? null
            : this.findResumableWebAutoTask(ctx, {
                identity: requestedIdentity,
                resumeTaskId: nonEmpty(input.resumeTaskId)
              });
        if (nonEmpty(input.resumeTaskId) && resumable) {
          // P1-02: identity must not be silently widened by a same-day match.
          const requestedTask = ctx.tasks.getTask(nonEmpty(input.resumeTaskId));
          const existingIdentity = normalizeDistillVideoIdentity({
            url: requestedTask?.sourceUrl,
            mediaKey: requestedTask?.mediaKey ?? null
          });
          const hasIncomingIdentity = Boolean(
            requestedIdentity.url || requestedIdentity.videoId || requestedIdentity.mediaKey
          );
          if (
            requestedTask &&
            hasIncomingIdentity &&
            !isSameDistillVideoIdentity(existingIdentity, requestedIdentity)
          ) {
            return {
              ok: false,
              task: requestedTask,
              error: '指定的续蒸任务与原视频身份不一致，已拒绝启动'
            };
          }
        }
        if (nonEmpty(input.resumeTaskId) && !resumable) {
          const requestedId = nonEmpty(input.resumeTaskId);
          const requestedTask = ctx.tasks.getTask(requestedId);
          if (requestedTask) {
            // P1-02: explicit resume must return the original ID or fail. An
            // identity conflict and an already-running task are both refusals
            // (never a silent fallback to another task or a new one).
            const existingIdentity = normalizeDistillVideoIdentity({
              url: requestedTask.sourceUrl,
              mediaKey: requestedTask.mediaKey ?? null
            });
            const identityConflicts = !isSameDistillVideoIdentity(
              existingIdentity,
              requestedIdentity
            );
            return {
              ok: false,
              task: requestedTask,
              error: identityConflicts
                ? '指定的续蒸任务与原视频身份不一致，已拒绝启动'
                : requestedTask.status !== 'preparing'
                  ? `指定的任务当前状态为 ${requestedTask.status}，无法继续蒸馏`
                  : '该续蒸任务仍在实时采集或正在封口，请先停止后再继续'
            };
          }
          return { ok: false, error: `指定的续蒸任务不存在：${requestedId}` };
        }
        if (resumable && this.runningOfflineAsr.has(resumable.id)) {
          // P1-04: long-batch offline ASR and a live capture session share the
          // per-task lock. Never let a playback auto-start take the task over
          // mid-transcription (an old batch would later overwrite counters).
          return {
            ok: false,
            task: resumable,
            error: '该任务正在离线转写，与实时续录互斥；请等待转写完成或取消后再继续蒸馏'
          };
        }
        const resumed = resumable ? await this.buildResumedAutoCaptureBase(ctx, resumable) : null;
        let task: DistillTask;
        let continuingFromPreSample = false;
        if (continueFromPreSampleId) {
          const preTask = ctx.tasks.getTask(continueFromPreSampleId);
          if (!preTask) {
            return { ok: false, error: `指定的预采样任务不存在：${continueFromPreSampleId}` };
          }
          if (preTask.preview?.sourceMode !== 'auto_capture') {
            return { ok: false, task: preTask, error: '该预采样任务不是前台 auto_capture 模式' };
          }
          if (
            preTask.preview.phase !== 'awaiting_strategy' &&
            preTask.preview.phase !== 'continuing'
          ) {
            return {
              ok: false,
              task: preTask,
              error: `预采样任务当前阶段为 ${preTask.preview.phase}，无法继续正式采集`
            };
          }
          if (this.isTaskActivelyCapturing(preTask.id)) {
            return { ok: false, task: preTask, error: '该任务仍在活跃采集，请勿重复启动' };
          }
          if (
            input.disallowReplaceActiveSession &&
            this.session &&
            !this.session.stopped &&
            this.session.taskId !== preTask.id
          ) {
            return {
              ok: false,
              task: preTask,
              error: '前台内置浏览器正在采集另一个活跃任务，拒绝覆盖现有会话'
            };
          }
          // Astra Final P1-3: lock continue_capture strictly to the original task's
          // URL/media identity and re-read before updating.
          const preIdentity = normalizeDistillVideoIdentity({
            url: preTask.sourceUrl,
            mediaKey: preTask.mediaKey ?? null
          });
          const hasIncomingIdentity = Boolean(
            requestedIdentity.url || requestedIdentity.videoId || requestedIdentity.mediaKey
          );
          if (hasIncomingIdentity && !isSameDistillVideoIdentity(preIdentity, requestedIdentity)) {
            return {
              ok: false,
              task: preTask,
              error: '当前视频媒体身份与原预采样任务不一致，已拒绝覆写原任务'
            };
          }
          if (preTask.mediaKey && requestedMediaKey && preTask.mediaKey !== requestedMediaKey) {
            return {
              ok: false,
              task: preTask,
              error: '当前视频 mediaKey 与原预采样任务不一致，已拒绝覆写原任务'
            };
          }
          const latestPreTask = ctx.tasks.getTask(continueFromPreSampleId);
          if (
            !latestPreTask ||
            latestPreTask.id !== preTask.id ||
            (latestPreTask.preview?.phase !== 'awaiting_strategy' &&
              latestPreTask.preview?.phase !== 'continuing') ||
            (latestPreTask.mediaKey && requestedMediaKey && latestPreTask.mediaKey !== requestedMediaKey)
          ) {
            return {
              ok: false,
              task: latestPreTask ?? preTask,
              error: '预采样任务状态或媒体归属在启动前已变更，已中止覆写'
            };
          }
          const pinnedMediaKey = latestPreTask.mediaKey ?? requestedMediaKey;
          const packId =
            latestPreTask.packId ??
            this.allocatePackIdForTask(
              ctx,
              latestPreTask.id,
              latestPreTask.day || day,
              latestPreTask.course || course,
              latestPreTask.sourceUrl || canonicalUrl,
              pinnedMediaKey
            );
          task =
            ctx.tasks.updateTask({
              id: latestPreTask.id,
              packId,
              status: 'preparing',
              progress: 0,
              progressLabel: initialLabel,
              source: WEB_AUTO_CAPTURE_SOURCE,
              captureAudio,
              asrMode,
              asrProvider,
              ...(profile ? { contentProfile: profile } : {}),
              contentUseAdvanced: input.contentUseAdvanced === true,
              detectionMode,
              sensitivity,
              intervalSeconds,
              maxFrames: framePolicy.kind === 'bounded' ? framePolicy.limit : 0,
              preview: null,
              interruptedAt: null,
              error: null,
              ...(pinnedMediaKey ? { mediaKey: pinnedMediaKey } : {})
            }) ?? { ...latestPreTask, packId, preview: null };
          continuingFromPreSample = true;
        } else if (resumed) {
          task = resumed.task;
        } else {
          const created = ctx.tasks.createTask({
            kind: 'web_distill',
            ...(profile ? { contentProfile: profile } : {}),
            status: 'preparing',
            title,
            subject,
            course,
            lesson,
            sourceUrl: canonicalUrl,
            localPath: null,
            day,
            durationSeconds: initialDuration,
            progress: 0,
            progressLabel: preSample ? '预采样：等待第一帧' : initialLabel,
            asrMode,
            asrProvider,
            pendingAudioChunks: 0,
            failedAudioChunks: 0,
            audioChunkCount: 0,
            frameLimitReached: false,
            source: WEB_AUTO_CAPTURE_SOURCE,
            ...(requestedMediaKey ? { mediaKey: requestedMediaKey } : {}),
            ...(initialPreSampleState ? { preview: initialPreSampleState } : {})
          });
          const taskPackId = this.allocatePackIdForTask(
            ctx,
            created.id,
            day,
            course,
            canonicalUrl,
            requestedMediaKey
          );
          task = ctx.tasks.updateTask({
            id: created.id,
            packId: taskPackId,
            maxFrames: framePolicy.kind === 'bounded' ? framePolicy.limit : 0
          }) ??
            ctx.tasks.getTask(created.id) ?? { ...created, packId: taskPackId };
        }
        const sessionDay = resumed?.task.day ?? day;
        const sessionTitle = resumed?.task.title || title;
        const sessionSubject = resumed?.task.subject || subject;
        const sessionCourse = resumed?.task.course || course;
        const sessionLesson = resumed?.task.lesson || lesson;
        const sessionUrl = resumed?.task.sourceUrl || canonicalUrl;
        const sessionMediaKey = resumed?.task.mediaKey ?? requestedMediaKey;
        // P2: a fresh trusted player reading outranks the old task's duration
        // lower bound (pure-audio windows never get corrected by frame probes).
        const sessionDuration =
          initialDuration !== null ? initialDuration : (resumed?.task.durationSeconds ?? null);
        const sessionFrames = resumed?.frames ?? 0;
        const sessionPendingAudio = resumed?.pendingAudioChunks ?? 0;
        const sessionFailedAudio = resumed?.failedAudioChunks ?? 0;
        const sessionAudioChunks = resumed?.audioChunkCount ?? 0;
        const sessionSegments = resumed?.segmentCount ?? 0;
        const sessionProfile = isDistillContentPresetId(resumed?.task.contentProfile)
          ? resumed!.task.contentProfile
          : profile;
        // Do not carry a stale cooldown/seek baseline into the resumed session:
        // the player may resume slightly behind the last saved anchor.
        const resumedLastCheckedAnchor =
          resumed?.lastObservedAnchor !== null && resumed?.lastObservedAnchor !== undefined
            ? Math.max(0, resumed.lastObservedAnchor - 2)
            : null;
        const resumedLabel = resumed
          ? `已续接中断任务：保留 ${sessionFrames} 帧${
              sessionPendingAudio > 0 ? ` · ${sessionPendingAudio} 段音频待离线转写` : ''
            } · ${initialLabel}`
          : initialLabel;
        const taskForSessionPatch: Omit<UpdateDistillTaskInput, 'id'> = resumed
          ? {
              status: 'preparing',
              progress: 10,
              progressLabel: resumedLabel,
              source: WEB_AUTO_CAPTURE_SOURCE,
              interruptedAt: null,
              error: null
            }
          : {};
        if (resumed) {
          const patched = ctx.tasks.updateTask({ id: task.id, ...taskForSessionPatch });
          if (patched) task = patched;
        }
        const effectivePolicy: FramePolicy =
          sessionProfile === 'audio_only'
            ? { kind: 'none' }
            : preSample
              ? { kind: 'unlimited' }
              : framePolicy;
        const session: AutoCaptureSession = {
          ...(preSample && preSampleWindow
            ? {
                preSample: true,
                preSampleTargetSeconds: preSampleWindow.targetSeconds,
                preSampleShortFull: preSampleWindow.shortFull,
                preSampleFrames: [],
                preSampleAudioChunks: [],
                preSampleAudioBytes: 0,
                preSampleAudioSeconds: 0,
                preSampleLastDigest: null,
                preSampleCapturedSeconds: 0,
                preSampleFinalizePromise: null,
                preSampleFinalized: false
              }
            : {}),
          contentProfile: sessionProfile,
          useAdvanced: input.contentUseAdvanced === true,
          framePolicy: effectivePolicy,
          manualFrames: 0,
          sawPlayingOrProgress: false,
          maxObservedAnchor: resumed?.lastObservedAnchor ?? null,
          endedArmed: false,
          acceptingFrames: sessionProfile !== 'audio_only',
          stopReason: null,
          tailConfirmed: null,
          finalizePromise: null,
          taskId: task.id,
          captureSessionId: this.allocateCaptureSessionId(),
          generation: this.nextSessionGeneration(task.id),
          day: sessionDay,
          title: sessionTitle,
          subject: sessionSubject,
          course: sessionCourse,
          lesson: sessionLesson,
          url: sessionUrl,
          mediaKey: sessionMediaKey,
          mediaTitle: resumed?.mediaTitle ?? mediaTitle,
          mediaAuthor: resumed?.mediaAuthor ?? mediaAuthor,
          videoId: resumed?.videoId ?? videoId,
          mediaSrc,
          singleVideoUrl,
          platform: mediaPlatform,
          isFeedEntry: isFeedEntryUrl(canonicalUrl),
          pageUrl,
          observedDurationSeconds: sessionDuration,
          lastObservedAnchor: resumed?.lastObservedAnchor ?? null,
          lastObservedPaused: false,
          lastObservedEnded: false,
          pendingMediaSwitch: null,
          awaitingMediaOwner: false,
          effectiveMaxFrames: effectivePolicy.kind === 'bounded' ? effectivePolicy.limit : 0,
          backfillFrameBudget: null,
          lowMotionStreak: 0,
          slidingWindowSkips: 0,
          intervalSeconds,
          detectionMode,
          sensitivity,
          captureAudio,
          autoFinalizeOnLessonSwitch,
          asrMode: resumed?.asrMode ?? asrMode,
          asrProvider: resumed?.asrProvider ?? asrProvider,
          pendingAudioChunks: sessionPendingAudio,
          failedAudioChunks: sessionFailedAudio,
          audioChunkCount: sessionAudioChunks,
          frameLimitReached: resumed?.frameLimitReached ?? false,
          nullFrames: 0,
          allowViewportFallback: input.allowViewportFallback === true,
          captureFrame,
          startedAt: new Date().toISOString(),
          lastCaptureAt: null,
          capturedFrames: sessionFrames,
          skippedDuplicates: resumed?.skippedDuplicates ?? 0,
          droppedAfterCap: 0,
          sceneJumps: 0,
          seekJumps: 0,
          seekForwards: 0,
          seekBackwards: 0,
          revisitSkips: 0,
          skippedAudioRevisits: 0,
          heartbeats: 0,
          seq: resumed?.seq ?? 0,
          lastDigest: resumed?.lastDigest ?? null,
          lastSignature: resumed?.lastSignature ?? null,
          lastVisual: resumed?.lastVisual ?? null,
          rowChangeMemory: { ...EMPTY_ROW_CHANGE_MEMORY },
          capturedTimeline: resumed?.capturedTimeline ?? [],
          captureAnchors: resumed?.captureAnchors ?? [],
          lastFrame: null,
          lastDurationSeconds: sessionDuration,
          lastCaptureSource: null,
          lastCheckedAnchor: resumedLastCheckedAnchor,
          lastCheckWallMs: null,
          lastCaptureAnchor: null,
          visualProbe: null,
          framePool: null,
          replacedFrames: resumed?.replacedFrames ?? 0,
          baseReplacedFrames: resumed?.replacedFrames ?? 0,
          poolProbeSkips: 0,
          lastPlaybackRate: initialPlaybackRate,
          audioSeconds: resumed?.audioSeconds ?? 0,
          audioChunks: resumed?.audioChunks ?? 0,
          transcribedSegments: sessionSegments,
          coveredAudioRanges: resumed?.coveredAudioRanges ?? [],
          audioQueue: Promise.resolve(),
          audioPending: 0,
          audioClosed: false,
          finalChunkReceived: false,
          receptionClosed: false,
          stopRequestedAt: null,
          lastChunkAt: null,
          receptionWaiters: [],
          seenChunkSeq: new Set<number>(),
          acceptedChunkFingerprints: new Map<number, AcceptedChunkFingerprint>(),
          supersededChunkFingerprints: new Map<number, AcceptedChunkFingerprint[]>(),
          pendingChunks: new Map<string, PendingAudioChunk>(),
          inFlightChunks: new Set<PendingAudioChunk>(),
          drainTimedOut: false,
          awaitingLessonOwner: false,
          pendingLessonUrl: null,
          cardIds: resumed?.cardIds ?? [],
          inFlight: false,
          stopped: false,
          finalized: false,
          backfillTarget: null,
          baseFrames: sessionFrames,
          baseAudioChunkCount: sessionAudioChunks,
          resumedFromInterruption: Boolean(resumed),
          suspendedForLessonSwitch: false,
          suspendedAt: null,
          rendererReloadedAt: null,
          acceptedFinalFlushIds: new Set<string>(),
          staleFinalFlushIds: new Set<string>(),
          pendingFinalFlushIds: new Map<string, number>(),
          rendererGeneration: 1,
          timer: setTimeout(() => undefined, 0),
          pollMs
        };
        session.visualProbe = this.createVisualProbeSession(session);
        session.framePool = this.rebuildFramePool(
          ctx,
          session,
          session.observedDurationSeconds !== null ? session.observedDurationSeconds * 1000 : null
        );
        this.patchSessionTask(ctx, session, {
          maxFrames: effectivePolicy.kind === 'bounded' ? effectivePolicy.limit : 0,
          samplingStats: this.buildSamplingSummary(session)
        });
        session.visualProbe = this.createVisualProbeSession(session);
        this.session = session;
        this.sessionsByTask.set(task.id, session);
        if (continuingFromPreSample) {
          // Clean up old preview frames only AFTER the replacement session holds resources.
          cleanupPreviewArtifacts(ctx.userDataDir, task.id);
        }
        if (session.cardIds.length > 0) {
          this.sessionCardIndex.set(task.id, [...session.cardIds]);
        }
        ctx.events.emit('tasks:changed', { taskId: task.id });
        this.armSessionCaptureTimer(session, pollMs);
        if (sessionProfile !== 'audio_only') void this.captureTick(session, pollMs);
        return { ok: true, task };
      } finally {
        this.startingAutoCapture = false;
      }
    }
    if (mode === 'download_url') {
      const rawUrl = nonEmpty(input.url);
      const parsed = parseHttpUrl(rawUrl);
      if (!parsed) {
        return { ok: false, error: 'download_url 模式需要公开可下载的 http/https 视频 URL' };
      }
      const url = parsed.toString();
      const parsedSource = parseWebSource(url);
      const sourceKey = parsedSource.ok ? parsedSource.sourceKey : `url:${url}`;
      return this.withSourceStartLock(sourceKey, () =>
        this.startDownloadUrlLocked(input, url, sourceKey)
      );
    }
    return { ok: false, error: 'mode 必须是 auto_capture 或 download_url' };
  }

  private async withSourceStartLock<T>(
    sourceKey: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const prev = this.sourceStartLocks.get(sourceKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => current);
    this.sourceStartLocks.set(sourceKey, chained);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.sourceStartLocks.get(sourceKey) === chained) {
        this.sourceStartLocks.delete(sourceKey);
      }
    }
  }

  /**
   * Item 310 A2: isolated background web prepare session lifecycle.
   *
   * Keyed strictly by `captureSessionId` inside `this.backgroundSessions`:
   * never reads or overwrites foreground `this.session`, never invokes
   * `stopWebDistill()`, and never updates foreground title/course/playback state.
   */
  async startBackgroundWebSession(
    input: StartWebDistillInput,
    captureFrame: CaptureFrameFn
  ): Promise<
    DistillTaskActionResult & {
      captureSessionId?: string;
      resumeSeekSeconds?: number | null;
      audioAlreadyComplete?: boolean;
      resumed?: boolean;
    }
  > {
    const ctx = this.requireContext();
    if (!ctx) return { ok: false, error: 'video-distill 插件尚未初始化' };
    if (this.disposing || this.shutdownTailFlush) {
      return { ok: false, error: '应用正在退出，暂不接受新后台录制任务' };
    }
    if (typeof captureFrame !== 'function') {
      return { ok: false, error: '后台网页备料缺少 captureFrame 回调' };
    }
    const rawUrl = nonEmpty(input.url);
    if (!rawUrl || !parseHttpUrl(rawUrl)) {
      return { ok: false, error: 'url 必须是 http/https 地址' };
    }
    const profile = isDistillContentPresetId(input.contentProfile)
      ? input.contentProfile
      : undefined;
    const initialDuration =
      typeof input.durationSeconds === 'number' &&
      Number.isFinite(input.durationSeconds) &&
      input.durationSeconds > 0
        ? input.durationSeconds
        : null;
    const rawDetection: unknown = input.detectionMode;
    const detectionMode: WebDistillDetectionMode =
      rawDetection === 'scene' || rawDetection === 'hybrid' || rawDetection === 'interval'
        ? rawDetection
        : 'scene';
    const requestedIntervalSeconds = normalizeIntervalSeconds(
      input.intervalSeconds,
      this.defaultIntervalSeconds(),
      MIN_WEB_INTERVAL_SECONDS,
      300
    );
    const effectiveParams = resolveEffectiveDistillParams(
      profile ?? DEFAULT_PIPELINE_CONTENT_PROFILE,
      {
        durationSeconds: initialDuration,
        useAdvanced: input.contentUseAdvanced
      },
      {
        detectionMode,
        intervalSeconds: requestedIntervalSeconds
      }
    );
    const sensitivity: SceneSensitivity = profile ? effectiveParams.sensitivity : 'medium';
    const intervalSeconds =
      profile && !input.contentUseAdvanced ? effectiveParams.intervalSeconds : requestedIntervalSeconds;
    if (profile === 'audio_only' && input.captureAudio === false) {
      return { ok: false, error: 'audio_only 纯音频模式与 captureAudio=false 冲突' };
    }
    let bgFramePolicy: FramePolicy;
    try {
      bgFramePolicy = resolveFramePolicy({
        contentProfile: profile,
        maxFrames:
          input.maxFrames !== undefined
            ? input.maxFrames
            : profile === 'audio_only'
              ? 0
              : this.resolveDefaultMaxFrames()
      });
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
    const pollMs =
      detectionMode === 'interval'
        ? intervalSeconds * 1000
        : (this.options.scenePollMs ?? DEFAULT_VIDEO_TIME_STEP_MS);
    const bgInitialRate =
      typeof input.playbackRate === 'number' && Number.isFinite(input.playbackRate)
        ? Math.max(1, input.playbackRate)
        : 1;
    const captureAudio = effectiveCaptureAudio(profile, input.captureAudio);
    const asrMode: AsrMode = 'offline';
    const asrProvider = this.resolveAsrProvider(input.asrProvider);
    const canonicalUrl = canonicalizeLessonUrl(rawUrl) || rawUrl;
    const requestedMediaKey = nonEmpty(input.mediaKey) || null;
    const requestedIdentity = normalizeDistillVideoIdentity({
      url: canonicalUrl,
      mediaKey: requestedMediaKey,
      videoId: nonEmpty(input.videoId) || null
    });
    const explicitTitle = nonEmpty(input.title) || '后台网页备料';
    const title = normalizeMediaTitle(input.mediaTitle) || explicitTitle;
    const course = nonEmpty(input.course) || title;
    const lesson = nonEmpty(input.lesson) || title;
    const subject = nonEmpty(input.subject);
    const day = ctx.getDay();

    const resumeTaskId = nonEmpty(input.resumeTaskId);
    const resumable = this.findResumableWebAutoTask(ctx, {
      identity: requestedIdentity,
      resumeTaskId: resumeTaskId || undefined
    });
    if (resumeTaskId && resumable) {
      const existingIdentity = normalizeDistillVideoIdentity({
        url: resumable.sourceUrl,
        mediaKey: resumable.mediaKey ?? null
      });
      const hasIncomingIdentity = Boolean(
        requestedIdentity.url || requestedIdentity.videoId || requestedIdentity.mediaKey
      );
      if (
        hasIncomingIdentity &&
        !isSameDistillVideoIdentity(existingIdentity, requestedIdentity)
      ) {
        return {
          ok: false,
          task: resumable,
          error: '指定的续录任务与当前视频身份或分 P 不一致，已拒绝启动'
        };
      }
    }
    if (resumeTaskId && !resumable) {
      const requestedTask = ctx.tasks.getTask(resumeTaskId);
      if (requestedTask) {
        const existingIdentity = normalizeDistillVideoIdentity({
          url: requestedTask.sourceUrl,
          mediaKey: requestedTask.mediaKey ?? null
        });
        const identityConflicts = !isSameDistillVideoIdentity(
          existingIdentity,
          requestedIdentity
        );
        return {
          ok: false,
          task: requestedTask,
          error: identityConflicts
            ? '指定的续录任务与当前视频身份或分 P 不一致，已拒绝启动'
            : requestedTask.status !== 'preparing'
              ? `指定的任务当前状态为 ${requestedTask.status}，无法继续后台备料`
              : '该任务正在录制或封口中，无法并发启动后台备料'
        };
      }
      return { ok: false, error: `指定的续录任务不存在：${resumeTaskId}` };
    }
    if (resumable && this.runningOfflineAsr.has(resumable.id)) {
      return {
        ok: false,
        task: resumable,
        error: '该任务正在离线转写，与后台录制互斥'
      };
    }

    const resumed = resumable ? await this.buildResumedAutoCaptureBase(ctx, resumable) : null;
    let task: DistillTask;
    if (resumed) {
      task = resumed.task;
    } else {
      const created = ctx.tasks.createTask({
        kind: 'web_distill',
        ...(profile ? { contentProfile: profile } : {}),
        status: 'preparing',
        title,
        subject,
        course,
        lesson,
        sourceUrl: canonicalUrl,
        localPath: null,
        day,
        durationSeconds: initialDuration,
        progress: 0,
        progressLabel: '后台静音备料中…',
        asrMode,
        asrProvider,
        pendingAudioChunks: 0,
        failedAudioChunks: 0,
        audioChunkCount: 0,
        frameLimitReached: false,
        captureAudio,
        source: WEB_AUTO_CAPTURE_SOURCE,
        ...(requestedMediaKey ? { mediaKey: requestedMediaKey } : {})
      } as Parameters<typeof ctx.tasks.createTask>[0]);
      const taskPackId = this.allocatePackIdForTask(
        ctx,
        created.id,
        day,
        course,
        canonicalUrl,
        requestedMediaKey
      );
      task = ctx.tasks.updateTask({
        id: created.id,
        packId: taskPackId,
        maxFrames: bgFramePolicy.kind === 'bounded' ? bgFramePolicy.limit : 0
      }) ??
        ctx.tasks.getTask(created.id) ?? { ...created, packId: taskPackId };
    }

    const sessionDuration =
      initialDuration !== null ? initialDuration : (resumed?.task.durationSeconds ?? null);
    const sessionFrames = resumed?.frames ?? 0;
    const sessionPendingAudio = resumed?.pendingAudioChunks ?? 0;
    const sessionAudioChunks = resumed?.audioChunkCount ?? 0;
    const sessionProfile = isDistillContentPresetId(resumed?.task.contentProfile)
      ? resumed!.task.contentProfile
      : profile;
    const continuousAudioCoveredEnd = resumed
      ? computeContinuousAudioCoveredEnd(resumed.coveredAudioRanges)
      : 0;
    const audioAlreadyComplete = Boolean(
      captureAudio &&
        resumed &&
        resumed.audioChunkCount > 0 &&
        sessionDuration !== null &&
        sessionDuration > 0 &&
        continuousAudioCoveredEnd >= Math.max(0, sessionDuration - 1.5)
    );
    // #10: In audio capture mode, resume strictly from the contiguous persisted
    // audio frontier — never skip unrecorded audio gaps using a later visual frame.
    const resumeSeekSeconds = resumed
      ? captureAudio
        ? continuousAudioCoveredEnd
        : Math.max(0, resumed.lastObservedAnchor ?? 0)
      : 0;
    const resumedLastCheckedAnchor =
      resumed?.lastObservedAnchor !== null && resumed?.lastObservedAnchor !== undefined
        ? Math.max(0, resumed.lastObservedAnchor - 2)
        : null;
    if (resumed) {
      const patched = ctx.tasks.updateTask({
        id: task.id,
        status: 'preparing',
        progress: Math.max(10, Math.min(task.progress, 90)),
        progressLabel: `后台静音续录中（保留 ${sessionFrames} 帧${
          sessionPendingAudio > 0 ? ` · ${sessionPendingAudio} 段待转写音频` : ''
        }）`,
        source: WEB_AUTO_CAPTURE_SOURCE,
        captureAudio,
        interruptedAt: null,
        error: null
      });
      if (patched) task = patched;
    }

    const captureSessionId = this.allocateCaptureSessionId();
    const effectiveBgPolicy: FramePolicy =
      sessionProfile === 'audio_only' ? { kind: 'none' } : bgFramePolicy;
    const session: AutoCaptureSession = {
      contentProfile: sessionProfile,
      useAdvanced: input.contentUseAdvanced === true,
      framePolicy: effectiveBgPolicy,
      manualFrames: 0,
      sawPlayingOrProgress: false,
      maxObservedAnchor: resumed?.lastObservedAnchor ?? null,
      endedArmed: false,
      acceptingFrames: sessionProfile !== 'audio_only',
      stopReason: null,
      tailConfirmed: null,
      finalizePromise: null,
      taskId: task.id,
      captureSessionId,
      generation: this.nextSessionGeneration(task.id),
      day: resumed?.task.day ?? day,
      title: resumed?.task.title || title,
      subject: resumed?.task.subject || subject,
      course: resumed?.task.course || course,
      lesson: resumed?.task.lesson || lesson,
      url: resumed?.task.sourceUrl || canonicalUrl,
      mediaKey: resumed?.task.mediaKey ?? requestedMediaKey,
      mediaTitle: resumed?.mediaTitle ?? normalizeMediaTitle(input.mediaTitle),
      mediaAuthor: resumed?.mediaAuthor ?? normalizeMediaTitle(input.mediaAuthor, 60),
      videoId: resumed?.videoId ?? (nonEmpty(input.videoId) || null),
      mediaSrc: nonEmpty(input.mediaSrc) || null,
      singleVideoUrl: nonEmpty(input.singleVideoUrl) || null,
      platform: requestedMediaKey ? (requestedMediaKey.split(':')[0] ?? null) : null,
      isFeedEntry: isFeedEntryUrl(canonicalUrl),
      pageUrl: nonEmpty(input.pageUrl) || canonicalUrl,
      observedDurationSeconds: sessionDuration,
      lastObservedAnchor: resumed?.lastObservedAnchor ?? null,
      lastObservedPaused: true,
      lastObservedEnded: false,
      pendingMediaSwitch: null,
      awaitingMediaOwner: false,
      effectiveMaxFrames: effectiveBgPolicy.kind === 'bounded' ? effectiveBgPolicy.limit : 0,
      backfillFrameBudget: null,
      lowMotionStreak: 0,
      slidingWindowSkips: 0,
      intervalSeconds,
      detectionMode,
      sensitivity,
      captureAudio,
      autoFinalizeOnLessonSwitch: true,
      asrMode,
      asrProvider: resumed?.asrProvider ?? asrProvider,
      pendingAudioChunks: sessionPendingAudio,
      failedAudioChunks: resumed?.failedAudioChunks ?? 0,
      audioChunkCount: sessionAudioChunks,
      frameLimitReached: resumed?.frameLimitReached ?? false,
      nullFrames: 0,
      // Background prepare strictly forbids whole-page viewport fallback.
      allowViewportFallback: false,
      captureFrame,
      startedAt: new Date().toISOString(),
      lastCaptureAt: null,
      capturedFrames: sessionFrames,
      skippedDuplicates: resumed?.skippedDuplicates ?? 0,
      droppedAfterCap: 0,
      sceneJumps: 0,
      seekJumps: 0,
      seekForwards: 0,
      seekBackwards: 0,
      revisitSkips: 0,
      skippedAudioRevisits: 0,
      heartbeats: 0,
      seq: resumed?.seq ?? 0,
      lastDigest: resumed?.lastDigest ?? null,
      lastSignature: resumed?.lastSignature ?? null,
      lastVisual: resumed?.lastVisual ?? null,
      rowChangeMemory: { ...EMPTY_ROW_CHANGE_MEMORY },
      capturedTimeline: resumed?.capturedTimeline ?? [],
      captureAnchors: resumed?.captureAnchors ?? [],
      lastFrame: null,
      lastDurationSeconds: sessionDuration,
      lastCaptureSource: null,
      lastCheckedAnchor: resumedLastCheckedAnchor,
      lastCheckWallMs: null,
      lastCaptureAnchor: null,
      visualProbe: null,
      framePool: null,
      replacedFrames: resumed?.replacedFrames ?? 0,
      baseReplacedFrames: resumed?.replacedFrames ?? 0,
      poolProbeSkips: 0,
      lastPlaybackRate: bgInitialRate,
      audioSeconds: resumed?.audioSeconds ?? 0,
      audioChunks: resumed?.audioChunks ?? 0,
      transcribedSegments: resumed?.segmentCount ?? 0,
      coveredAudioRanges: resumed?.coveredAudioRanges ?? [],
      audioQueue: Promise.resolve(),
      audioPending: 0,
      audioClosed: false,
      finalChunkReceived: false,
      receptionClosed: false,
      stopRequestedAt: null,
      lastChunkAt: null,
      receptionWaiters: [],
      seenChunkSeq: new Set<number>(),
      acceptedChunkFingerprints: new Map<number, AcceptedChunkFingerprint>(),
      supersededChunkFingerprints: new Map<number, AcceptedChunkFingerprint[]>(),
      pendingChunks: new Map<string, PendingAudioChunk>(),
      inFlightChunks: new Set<PendingAudioChunk>(),
      drainTimedOut: false,
      awaitingLessonOwner: false,
      pendingLessonUrl: null,
      cardIds: resumed?.cardIds ?? [],
      inFlight: false,
      stopped: false,
      finalized: false,
      backfillTarget: null,
      isBackground: true,
      baseFrames: sessionFrames,
      baseAudioChunkCount: sessionAudioChunks,
      resumedFromInterruption: Boolean(resumed),
      suspendedForLessonSwitch: false,
      suspendedAt: null,
      rendererReloadedAt: null,
      acceptedFinalFlushIds: new Set<string>(),
      staleFinalFlushIds: new Set<string>(),
      pendingFinalFlushIds: new Map<string, number>(),
      rendererGeneration: 1,
      timer: setTimeout(() => undefined, 0),
      pollMs
    };
    session.visualProbe = this.createVisualProbeSession(session);
    session.framePool = this.rebuildFramePool(
      ctx,
      session,
      session.observedDurationSeconds !== null ? session.observedDurationSeconds * 1000 : null
    );
    // Register strictly in the isolated background map — NEVER touch `this.session`!
    this.backgroundSessions.set(captureSessionId, session);
    if (!this.session || this.session.taskId !== task.id) {
      this.sessionsByTask.set(task.id, session);
    }
    if (session.cardIds.length > 0) {
      this.sessionCardIndex.set(task.id, [...session.cardIds]);
    }
    ctx.events.emit('tasks:changed', { taskId: task.id });
    this.armSessionCaptureTimer(session, pollMs);
    return {
      ok: true,
      task,
      captureSessionId,
      resumeSeekSeconds: resumeSeekSeconds > 0 ? resumeSeekSeconds : null,
      audioAlreadyComplete,
      resumed: Boolean(resumed)
    };
  }

  /**
   * Routes a background audio chunk strictly to `(taskId, captureSessionId)` in
   * `this.backgroundSessions`, refusing foreground or mismatched session IDs.
   */
  async ingestBackgroundAudioChunk(
    payload: DistillAudioChunkPayload & { captureSessionId: string }
  ): Promise<DistillAudioChunkResult> {
    const captureSessionId = nonEmpty(payload?.captureSessionId);
    const taskId = nonEmpty(payload?.taskId);
    if (!captureSessionId || !taskId) {
      return { ok: false, persisted: false, error: '后台音频分片缺少 taskId 或 captureSessionId' };
    }
    const bgSession = this.backgroundSessions.get(captureSessionId);
    if (!bgSession || bgSession.taskId !== taskId || !bgSession.isBackground) {
      return {
        ok: false,
        persisted: false,
        captureSessionId,
        error: '后台录制会话不存在或已封口，拒绝写入音频分片'
      };
    }
    const isEmptySwitchClosure =
      payload.final === true &&
      (payload.splitReason === 'lesson_switch' || payload.splitReason === 'media_switch') &&
      (!payload.wav || payload.wav.byteLength < 128);
    if ((bgSession.awaitingLessonOwner || bgSession.awaitingMediaOwner) && !isEmptySwitchClosure) {
      return {
        ok: false,
        persisted: false,
        captureSessionId,
        error: '检测到课程或媒体身份变化，已拒绝跨界音频分片'
      };
    }
    const payloadCourseUrl = nonEmpty(payload.courseUrl);
    if (payloadCourseUrl && bgSession.url && !isEmptySwitchClosure) {
      const payloadCanonical = canonicalizeLessonUrl(payloadCourseUrl) || payloadCourseUrl;
      const sessionCanonical = canonicalizeLessonUrl(bgSession.url) || bgSession.url;
      if (payloadCanonical && sessionCanonical && !isSameLessonUrl(payloadCanonical, sessionCanonical)) {
        return {
          ok: false,
          persisted: false,
          captureSessionId,
          error: '后台音频分片课程地址与锁定任务不一致，已拒绝写入'
        };
      }
    }
    const payloadMediaKey = nonEmpty(payload.mediaKey);
    const sessionMediaKey = nonEmpty(bgSession.mediaKey);
    if (payloadMediaKey && sessionMediaKey && payloadMediaKey !== sessionMediaKey && !isEmptySwitchClosure) {
      return {
        ok: false,
        persisted: false,
        captureSessionId,
        error: '后台音频分片媒体身份与锁定任务不一致，已拒绝写入'
      };
    }
    return this.ingestAudioChunk(payload);
  }

  /**
   * Seals an isolated background web prepare session strictly by `(taskId, captureSessionId)`.
   * Preserves Item 301 resumable state on `pause` / `yield`, and finalizes the
   * pack on natural `ended` without ever disturbing foreground `this.session`.
   */
  async sealBackgroundWebSession(
    taskId: string,
    captureSessionId: string,
    options: {
      reason?: 'ended' | 'pause' | 'yield' | 'cancel' | 'needs_action' | 'error';
      tailConfirmed?: boolean;
      note?: string;
      error?: string;
    } = {}
  ): Promise<{ ok: boolean; task: DistillTask | null; needsOfflineAsr: boolean }> {
    const ctx = this.requireContext();
    const tid = nonEmpty(taskId);
    const sid = nonEmpty(captureSessionId);
    if (!ctx || !tid || !sid) return { ok: false, task: null, needsOfflineAsr: false };
    const session = this.backgroundSessions.get(sid);
    if (!session || session.taskId !== tid) {
      const fallbackTask = ctx.tasks.getTask(tid) ?? null;
      return {
        ok: false,
        task: fallbackTask,
        needsOfflineAsr: Boolean(fallbackTask && (fallbackTask.pendingAudioChunks ?? 0) > 0)
      };
    }
    const reason = options.reason ?? 'ended';
    session.stopped = true;
    clearTimeout(session.timer);
    session.stopRequestedAt = Date.now();
    session.receptionClosed = true;
    session.audioClosed = true;
    this.notifyReception(session);
    // Wait briefly for any in-flight captureTick to settle before finalizing counters.
    const tickDeadline = Date.now() + 800;
    while (session.inFlight && Date.now() < tickDeadline) {
      await sleep(20);
    }
    // Wait for any already-queued audio persistence work.
    await this.drainAudioQueue(session, Math.min(5000, this.computeAudioDrainTimeoutMs(session.audioPending)));
    this.backgroundSessions.delete(sid);

    if (reason === 'pause' || reason === 'yield') {
      this.persistActiveSessionsAsInterrupted([session], 'window-close', {
        tailConfirmed: options.tailConfirmed
      });
      if (options.note) {
        const live = ctx.tasks.getTask(tid);
        if (live && live.status === 'preparing') {
          patchTask(ctx, tid, {
            progressLabel: `${options.note}（保留 ${session.capturedFrames} 帧 / ${session.pendingAudioChunks} 段音频）`,
            coverageNote: live.coverageNote
              ? `${live.coverageNote} ${options.note}`
              : options.note
          });
        }
      }
      if (this.sessionsByTask.get(tid) === session) this.sessionsByTask.delete(tid);
      ctx.events.emit('tasks:changed', { taskId: tid });
      return { ok: true, task: ctx.tasks.getTask(tid) ?? null, needsOfflineAsr: false };
    }

    if (reason === 'cancel') {
      this.persistActiveSessionsAsInterrupted([session], 'window-close', {
        tailConfirmed: options.tailConfirmed
      });
      if (this.sessionsByTask.get(tid) === session) this.sessionsByTask.delete(tid);
      ctx.events.emit('tasks:changed', { taskId: tid });
      return { ok: true, task: ctx.tasks.getTask(tid) ?? null, needsOfflineAsr: false };
    }

    if (reason === 'needs_action' || reason === 'error') {
      if (session.capturedFrames > 0 || session.audioChunkCount > 0) {
        this.persistActiveSessionsAsInterrupted([session], 'window-close', {
          tailConfirmed: options.tailConfirmed
        });
        if (options.note || options.error) {
          patchTask(ctx, tid, {
            progressLabel: options.note ?? options.error ?? '后台网页备料已暂停，可重试'
          });
        }
      } else {
        patchTask(ctx, tid, {
          status: 'failed',
          progressLabel: options.error ?? options.note ?? '后台网页未录到素材',
          error: options.error ?? options.note ?? '后台网页未录到素材'
        });
      }
      if (this.sessionsByTask.get(tid) === session) this.sessionsByTask.delete(tid);
      ctx.events.emit('tasks:changed', { taskId: tid });
      return { ok: false, task: ctx.tasks.getTask(tid) ?? null, needsOfflineAsr: false };
    }

    // Natural `ended`: refuse to promote if audio tail write failed (#07).
    if (session.captureAudio && options.tailConfirmed === false) {
      this.persistActiveSessionsAsInterrupted([session], 'window-close', {
        tailConfirmed: false
      });
      const tailError = options.error ?? options.note ?? '尾段音频落盘未确认，已保留可续录素材';
      patchTask(ctx, tid, {
        progressLabel: tailError,
        error: tailError
      });
      if (this.sessionsByTask.get(tid) === session) this.sessionsByTask.delete(tid);
      ctx.events.emit('tasks:changed', { taskId: tid });
      return { ok: false, task: ctx.tasks.getTask(tid) ?? null, needsOfflineAsr: false };
    }

    // #10: In audio capture mode, refuse to promote a task that expected new
    // audio yet captured zero audio chunks (while still allowing resumed tasks
    // that already hold complete continuous audio coverage).
    if (session.captureAudio) {
      const newAudioChunks = session.audioChunkCount - session.baseAudioChunkCount;
      const continuousCoveredEnd = computeContinuousAudioCoveredEnd(session.coveredAudioRanges);
      const effectiveDuration = resolveAuthoritativeDurationSeconds([
        session.lastDurationSeconds,
        session.observedDurationSeconds,
        ctx.tasks.getTask(tid)?.durationSeconds
      ]);
      const alreadyCompletelyCovered =
        session.resumedFromInterruption &&
        session.audioChunkCount > 0 &&
        (effectiveDuration === null ||
          effectiveDuration <= 0 ||
          continuousCoveredEnd >= Math.max(0, effectiveDuration - 1.5));
      if (newAudioChunks === 0 && !alreadyCompletelyCovered) {
        const msg =
          options.error ??
          options.note ??
          (session.audioChunkCount === 0
            ? '未采集到任何音频样本（0 PCM），禁止跳过离线转写并标记完成'
            : '未采集到新增音频覆盖缺口，已保留素材待续录');
        if (session.capturedFrames > 0 || session.audioChunkCount > 0) {
          this.persistActiveSessionsAsInterrupted([session], 'window-close', {
            tailConfirmed: false
          });
          patchTask(ctx, tid, {
            progressLabel: msg,
            error: msg
          });
        } else {
          patchTask(ctx, tid, {
            status: 'failed',
            progressLabel: msg,
            error: msg
          });
        }
        if (this.sessionsByTask.get(tid) === session) this.sessionsByTask.delete(tid);
        ctx.events.emit('tasks:changed', { taskId: tid });
        return { ok: false, task: ctx.tasks.getTask(tid) ?? null, needsOfflineAsr: false };
      }
    }

    // Natural `ended`: finalize pack and clear interrupted marker.
    // On a resumed background episode that already holds persisted frames/audio,
    // reaching natural `ended` must still promote the task to `ready_for_agent`
    // even if zero additional chunks landed after resume.
    try {
      ctx.tasks.updateTask({ id: tid, interruptedAt: null });
    } catch {
      // best effort
    }
    this.finalizeStoppedSession(ctx, session);
    const afterFinalize = ctx.tasks.getTask(tid) ?? null;
    if (
      afterFinalize &&
      afterFinalize.status === 'preparing' &&
      (session.capturedFrames > 0 || session.audioChunkCount > 0 || (afterFinalize.pendingAudioChunks ?? 0) > 0)
    ) {
      patchTask(ctx, tid, {
        status: 'ready_for_agent',
        progress: 100,
        progressLabel:
          session.captureAudio && (Math.max(afterFinalize.pendingAudioChunks ?? 0, session.pendingAudioChunks) > 0)
            ? '后台备料完成，等待离线转写 / 蒸馏'
            : '后台备料完成，待蒸馏',
        frameCount: Math.max(afterFinalize.frameCount, session.capturedFrames),
        pendingAudioChunks: Math.max(afterFinalize.pendingAudioChunks ?? 0, session.pendingAudioChunks),
        audioChunkCount: Math.max(afterFinalize.audioChunkCount ?? 0, session.audioChunkCount),
        interruptedAt: null,
        error: null
      });
    }
    this.forgetSessionIfCurrent(session);
    const finalTask = ctx.tasks.getTask(tid) ?? null;
    const ok = Boolean(
      finalTask && (finalTask.status === 'ready_for_agent' || finalTask.status === 'distilled')
    );
    const needsOfflineAsr = Boolean(
      ok &&
        finalTask &&
        finalTask.captureAudio !== false &&
        (finalTask.pendingAudioChunks ?? 0) > 0
    );
    ctx.events.emit('tasks:changed', { taskId: tid });
    return { ok, task: finalTask, needsOfflineAsr };
  }

  /**
   * Queue-facing URL download + split that explicitly sets `asrMode: 'offline'`
   * and awaits the real `runDownloadAndSplit` promise before returning.
   */
  async prepareDownloadUrlForQueue(
    input: StartWebDistillInput,
    options: { signal?: AbortSignal; abortMode?: 'pause' | 'cancel' } = {}
  ): Promise<QueuePreparedResult> {
    if (options.signal?.aborted) {
      return {
        ok: false,
        task: null,
        needsOfflineAsr: false,
        aborted: true,
        reasonCode: options.abortMode === 'cancel' ? 'canceled_by_user' : 'paused_by_user',
        reasonText: options.abortMode === 'cancel' ? '已取消' : '已暂停，点继续恢复',
        rateLimited: false,
        eligibleForWebFallback: false
      };
    }
    const rawUrl = nonEmpty(input.url);
    const parsed = parseHttpUrl(rawUrl);
    if (!parsed) {
      return {
        ok: false,
        task: null,
        needsOfflineAsr: false,
        aborted: false,
        reasonCode: 'source_invalid',
        reasonText: '链接格式无效 · 请检查原链接',
        rateLimited: false,
        eligibleForWebFallback: false
      };
    }
    const url = parsed.toString();
    const parsedSource = parseWebSource(url);
    const sourceKey = parsedSource.ok ? parsedSource.sourceKey : `url:${url}`;
    const queueInput: StartWebDistillInput = {
      ...input,
      mode: 'download_url',
      url,
      asrMode: 'offline'
    };
    let capturedOutcome: QueuePreparedResult | null = null;
    const started = await this.withSourceStartLock(sourceKey, () =>
      this.startDownloadUrlLocked(queueInput, url, sourceKey, {
        awaitCompletion: true,
        signal: options.signal,
        abortMode: options.abortMode ?? 'cancel',
        onOutcome: (outcome) => {
          capturedOutcome = outcome;
        }
      })
    );
    if (capturedOutcome) return capturedOutcome;
    if (!started.ok) {
      const code = (started as { code?: string }).code;
      const classification =
        code === 'YTDLP_MISSING'
          ? {
              code: 'ytdlp_missing' as PrepareBatchReasonCode,
              text: '未安装 yt-dlp · 在学习台打开',
              rateLimited: false,
              eligibleForWebFallback: true
            }
          : classifyDownloadFailure(started.error ?? '下载失败');
      return {
        ok: false,
        task: started.task ?? null,
        needsOfflineAsr: false,
        aborted: false,
        reasonCode: classification.code,
        reasonText: classification.text,
        rateLimited: classification.rateLimited,
        eligibleForWebFallback: classification.eligibleForWebFallback
      };
    }
    const ctx = this.requireContext();
    const finalTask = started.task ? (ctx?.tasks.getTask(started.task.id) ?? started.task) : null;
    const verifiedReady = Boolean(
      finalTask && (finalTask.status === 'ready_for_agent' || finalTask.status === 'distilled')
    );
    const needsOfflineAsr = Boolean(
      verifiedReady &&
        finalTask &&
        finalTask.asrMode === 'offline' &&
        finalTask.captureAudio !== false &&
        (finalTask.pendingAudioChunks ?? 0) > 0
    );
    return {
      ok: verifiedReady,
      task: finalTask,
      needsOfflineAsr,
      aborted: finalTask?.status === 'cancelled',
      reasonCode: verifiedReady
        ? null
        : finalTask?.status === 'failed'
          ? classifyDownloadFailure(finalTask.error ?? '').code
          : 'download_failed',
      reasonText: verifiedReady
        ? null
        : finalTask?.status === 'failed'
          ? classifyDownloadFailure(finalTask.error ?? '').text
          : (started.error ?? '下载任务未进入就绪态，请重试'),
      rateLimited:
        finalTask?.status === 'failed'
          ? classifyDownloadFailure(finalTask.error ?? '').rateLimited
          : false,
      eligibleForWebFallback:
        finalTask?.status === 'failed'
          ? classifyDownloadFailure(finalTask.error ?? '').eligibleForWebFallback
          : false
    };
  }

  private async startDownloadUrlLocked(
    input: StartWebDistillInput,
    url: string,
    sourceKey: string,
    queueOptions?: {
      awaitCompletion?: boolean;
      signal?: AbortSignal;
      abortMode?: 'pause' | 'cancel';
      onOutcome?: (outcome: QueuePreparedResult) => void;
    }
  ): Promise<DistillTaskActionResult> {
    const ctx = this.requireContext();
    if (!ctx) return { ok: false, error: 'video-distill 插件尚未初始化' };
    const ytDlpProbe = await probeYtDlp({ fresh: true });
    if (ytDlpProbe.state !== 'ready') {
      return {
        ok: false,
        code: ytDlpProbe.state === 'missing' ? 'YTDLP_MISSING' : 'DEPENDENCY_PROBE_FAILED',
        error:
          ytDlpProbe.state === 'missing'
            ? YTDLP_MISSING_MESSAGE
            : `yt-dlp 探测失败（${ytDlpProbe.detail ?? '超时或权限错误'}）。请修复安装或权限后重试，未创建任务。`
      } as DistillTaskActionResult & { code: string };
    }
    const rawAsrMode: unknown = input.asrMode;
    if (
      rawAsrMode !== undefined &&
      rawAsrMode !== null &&
      rawAsrMode !== 'realtime' &&
      rawAsrMode !== 'offline'
    ) {
      return { ok: false, error: 'asrMode 必须是 realtime / offline 之一' };
    }
    let defaultAsrMode: AsrMode = 'realtime';
    try {
      defaultAsrMode = this.options.getDefaultAsrMode?.() ?? 'realtime';
    } catch {
      defaultAsrMode = 'realtime';
    }
    const asrMode: AsrMode =
      rawAsrMode === 'offline' || rawAsrMode === 'realtime' ? rawAsrMode : defaultAsrMode;
    const rawFrameMode: unknown = input.frameMode;
    if (rawFrameMode !== undefined && rawFrameMode !== null && !isFrameMode(rawFrameMode)) {
      return { ok: false, error: 'frameMode 必须是 scene / interval / hybrid 之一' };
    }
    const rawDetectionMode: unknown = input.detectionMode;
    if (
      rawDetectionMode !== undefined &&
      rawDetectionMode !== null &&
      !isFrameMode(rawDetectionMode)
    ) {
      return { ok: false, error: 'detectionMode 必须是 scene / interval / hybrid 之一' };
    }
    const rawSensitivity: unknown = input.sensitivity;
    if (
      rawSensitivity !== undefined &&
      rawSensitivity !== null &&
      !isSceneSensitivityValue(rawSensitivity)
    ) {
      return { ok: false, error: 'sensitivity 必须是 low / medium / high 之一' };
    }
    const profile = isDistillContentPresetId(input.contentProfile)
      ? input.contentProfile
      : undefined;
    const hasCallerStrategy =
      Boolean(profile) ||
      input.contentUseAdvanced !== undefined ||
      rawFrameMode != null ||
      rawDetectionMode != null ||
      rawSensitivity != null ||
      input.intervalSeconds !== undefined;
    if (profile === 'audio_only' && input.captureAudio === false) {
      return { ok: false, error: 'audio_only 纯音频模式与 captureAudio=false 冲突' };
    }
    const captureAudio = effectiveCaptureAudio(profile, input.captureAudio);
    const asrProvider = this.resolveAsrProvider(input.asrProvider);
    const explicitTitle = sanitizeSourceDisplayTitle(input.title);
    const hasCustomExplicitTitle =
      Boolean(explicitTitle) && !isPlaceholderDownloadTitle(explicitTitle, url);
    const title = explicitTitle || safeDownloadLabel(url);
    const course = sanitizeAsrCourseText(nonEmpty(input.course)) || title;
    const lesson = sanitizeSourceDisplayTitle(nonEmpty(input.lesson)) || title;
    const subject = nonEmpty(input.subject);
    const day = ctx.getDay();
    const sameSource = (candidate: DistillTask): boolean => {
      if (candidate.kind !== 'web_distill') return false;
      if (candidate.sourceUrl === url) return true;
      if (!sourceKey.startsWith('web:')) return false;
      const candidateSource = parseWebSource(candidate.sourceUrl);
      return candidateSource.ok && candidateSource.sourceKey === sourceKey;
    };
    const taskHasMaterial = (candidate: DistillTask): boolean =>
      Boolean(
        candidate.frameCount ||
          candidate.segmentCount ||
          candidate.audioChunkCount ||
          candidate.hasAudio ||
          candidate.cardIds?.length ||
          candidate.audioCardIds?.length
      );
    const emptyRetryable = (candidate: DistillTask): boolean =>
      sameSource(candidate) &&
      !taskHasMaterial(candidate) &&
      !isTaskAwaitingStrategy(candidate) &&
      candidate.preview?.phase !== 'continuing' &&
      !this.activeSplits.has(candidate.id) &&
      !this.isTaskActivelyCapturing(candidate.id) &&
      !isWebAutoCaptureTask(candidate) &&
      (candidate.status === 'failed' ||
        candidate.status === 'cancelled' ||
        candidate.status === 'preparing' ||
        candidate.status === 'queued');
    const exactRetryId = nonEmpty(input.resumeTaskId);
    const exactRetry = exactRetryId != null ? ctx.tasks.getTask(exactRetryId) : null;
    if (exactRetryId && exactRetry && !sameSource(exactRetry)) {
      return {
        ok: false,
        error: '指定的失败/取消任务来源不一致，无法原地重试',
        ...(exactRetry ? { task: exactRetry } : {})
      };
    }
    if (exactRetryId && (!exactRetry || !emptyRetryable(exactRetry))) {
      return {
        ok: false,
        error: '指定的失败/取消任务不存在或已有素材，无法原地重试',
        ...(exactRetry ? { task: exactRetry } : {})
      };
    }
    const allTasks = ctx.tasks.listTasks();
    const active = allTasks.find(
      (candidate) =>
        sameSource(candidate) &&
        (this.activeSplits.has(candidate.id) || this.isTaskActivelyCapturing(candidate.id))
    );
    if (active) {
      if (queueOptions?.awaitCompletion) {
        const activePromise = this.activeSplitPromises.get(active.id);
        if (activePromise) {
          const outcome = await (queueOptions.signal
            ? Promise.race([
                activePromise,
                new Promise<QueuePreparedResult>((resolve) => {
                  const onAbort = (): void =>
                    resolve({
                      ok: false,
                      task: ctx.tasks.getTask(active.id) ?? active,
                      needsOfflineAsr: false,
                      aborted: true,
                      reasonCode:
                        queueOptions.abortMode === 'cancel' ? 'canceled_by_user' : 'paused_by_user',
                      reasonText:
                        queueOptions.abortMode === 'cancel' ? '已取消' : '已暂停，点继续恢复',
                      rateLimited: false,
                      eligibleForWebFallback: false
                    });
                  if (queueOptions.signal!.aborted) onAbort();
                  else queueOptions.signal!.addEventListener('abort', onAbort, { once: true });
                })
              ])
            : activePromise);
          queueOptions.onOutcome?.(outcome);
          return {
            ok: outcome.ok,
            ...(outcome.task ? { task: outcome.task } : {}),
            ...(!outcome.ok && outcome.reasonText ? { error: outcome.reasonText } : {})
          };
        }
        return {
          ok: false,
          task: active,
          error: '该任务正在其他流程中运行，暂不重复启动'
        };
      }
      return { ok: true, task: active };
    }
    const partial = !exactRetryId
      ? allTasks.find(
          (candidate) =>
            sameSource(candidate) &&
            (candidate.status === 'failed' || candidate.status === 'cancelled') &&
            taskHasMaterial(candidate)
        )
      : null;
    if (partial)
      return { ok: false, error: '原任务已有素材，请在任务详情中继续处理', task: partial };
    const prior = exactRetry ?? allTasks.find(emptyRetryable);
    const effectiveProfile =
      profile ?? (!hasCallerStrategy && prior?.contentProfile ? prior.contentProfile : undefined);
    const maxFramesResolution =
      input.maxFrames !== undefined
        ? this.resolveTaskMaxFrames(input.maxFrames, effectiveProfile)
        : !hasCallerStrategy &&
            prior?.maxFrames !== undefined &&
            prior?.maxFrames !== null &&
            effectiveProfile !== 'audio_only'
          ? { ok: true as const, maxFrames: prior.maxFrames }
          : this.resolveTaskMaxFrames(undefined, effectiveProfile);
    if (!maxFramesResolution.ok) return { ok: false, error: maxFramesResolution.error };
    const resolvedMaxFrames = maxFramesResolution.maxFrames;
    const resolvedSplit = resolveLocalVideoSplitParams(
      !hasCallerStrategy && prior
        ? {
            contentProfile: prior.contentProfile,
            contentUseAdvanced: prior.contentUseAdvanced,
            detectionMode: prior.detectionMode,
            sensitivity: prior.sensitivity,
            intervalSeconds: prior.intervalSeconds
          }
        : {
            contentProfile: effectiveProfile,
            contentUseAdvanced: input.contentUseAdvanced,
            frameMode: rawFrameMode,
            detectionMode: rawDetectionMode,
            sensitivity: rawSensitivity,
            intervalSeconds: input.intervalSeconds
          }
    );
    const frameMode: FrameMode = resolvedSplit.frameMode;
    const effectiveCapture = prior
      ? effectiveCaptureAudio(
          hasCallerStrategy && profile ? profile : (prior.contentProfile ?? profile),
          input.captureAudio !== undefined
            ? input.captureAudio
            : prior.captureAudio !== undefined
              ? prior.captureAudio
              : captureAudio
        )
      : captureAudio;
    const preSample = input.preSample === true;
    const initialPreSampleState: TaskPreviewState | null = preSample
      ? {
          phase: 'sampling',
          targetSeconds: resolvePreSampleWindow(input.durationSeconds).targetSeconds,
          sourceMode: 'download_url',
          frameCount: 0,
          transcriptReady: false,
          updatedAt: new Date().toISOString()
        }
      : null;
    const created = prior
      ? ctx.tasks.updateTask({
          id: prior.id,
          status: preSample ? 'preparing' : 'queued',
          error: null,
          interruptedAt: null,
          progress: 0,
          progressLabel: preSample ? '预采样：排队下载视频（yt-dlp）' : '排队下载视频（yt-dlp）',
          source: 'download_url',
          captureAudio: effectiveCapture,
          ...(effectiveProfile ? { contentProfile: effectiveProfile } : {}),
          contentUseAdvanced: resolvedSplit.contentUseAdvanced,
          detectionMode: resolvedSplit.detectionMode ?? null,
          sensitivity: resolvedSplit.sensitivity ?? null,
          intervalSeconds: resolvedSplit.intervalSeconds,
          maxFrames: resolvedMaxFrames,
          preview: initialPreSampleState
        })!
      : ctx.tasks.createTask({
          kind: 'web_distill',
          ...(effectiveProfile ? { contentProfile: effectiveProfile } : {}),
          contentUseAdvanced: resolvedSplit.contentUseAdvanced,
          ...(resolvedSplit.detectionMode ? { detectionMode: resolvedSplit.detectionMode } : {}),
          ...(resolvedSplit.sensitivity ? { sensitivity: resolvedSplit.sensitivity } : {}),
          intervalSeconds: resolvedSplit.intervalSeconds,
          maxFrames: resolvedMaxFrames,
          status: 'preparing',
          title,
          subject,
          course,
          lesson,
          sourceUrl: url,
          localPath: null,
          day,
          progress: 0,
          progressLabel: preSample ? '预采样：排队下载视频（yt-dlp）' : '排队下载视频（yt-dlp）',
          asrMode,
          asrProvider,
          pendingAudioChunks: 0,
          failedAudioChunks: 0,
          audioChunkCount: 0,
          frameLimitReached: false,
          captureAudio: effectiveCapture,
          source: 'download_url',
          ...(initialPreSampleState ? { preview: initialPreSampleState } : {})
        } as Parameters<typeof ctx.tasks.createTask>[0]);
    const taskPackId =
      created.packId ?? this.allocatePackIdForTask(ctx, created.id, day, course, url);
    const task = ctx.tasks.updateTask({ id: created.id, packId: taskPackId }) ??
      ctx.tasks.getTask(created.id) ?? { ...created, packId: taskPackId };
    ctx.events.emit('tasks:changed', { taskId: task.id });
    const intervalSeconds = resolvedSplit.intervalSeconds;
    const controller = new AbortController();
    const externalSignal = queueOptions?.signal;
    const onExternalAbort = (): void => {
      controller.abort();
    };
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    this.activeSplits.set(task.id, controller);
    const executeDownload = async (): Promise<QueuePreparedResult> => {
      try {
        const dlOutcome = await this.runDownloadAndSplit(task, url, {
          day,
          title,
          explicitTitle: hasCustomExplicitTitle,
          subject,
          course,
          lesson,
          contentProfile: effectiveProfile,
          contentUseAdvanced: resolvedSplit.contentUseAdvanced,
          detectionMode: resolvedSplit.detectionMode,
          sensitivity: resolvedSplit.sensitivity,
          intervalSeconds,
          maxFrames: resolvedMaxFrames,
          frameMode,
          asrMode,
          asrProvider,
          captureAudio: effectiveCapture,
          preSample,
          signal: controller.signal,
          abortMode: queueOptions?.abortMode ?? 'cancel',
          releaseActiveSplit: () => {
            if (this.activeSplits.get(task.id) === controller) {
              this.activeSplits.delete(task.id);
              this.activeSplitPromises.delete(task.id);
            }
          }
        });
        const liveTask = ctx.tasks.getTask(task.id) ?? task;
        if (dlOutcome.aborted || controller.signal.aborted) {
          return {
            ok: false,
            task: liveTask,
            needsOfflineAsr: false,
            aborted: true,
            reasonCode:
              queueOptions?.abortMode === 'cancel' ? 'canceled_by_user' : 'paused_by_user',
            reasonText: queueOptions?.abortMode === 'cancel' ? '已取消' : '已暂停，点继续恢复',
            rateLimited: false,
            eligibleForWebFallback: false
          };
        }
        if (dlOutcome.failed) {
          return {
            ok: false,
            task: liveTask,
            needsOfflineAsr: false,
            aborted: false,
            reasonCode: dlOutcome.code,
            reasonText: dlOutcome.text,
            rateLimited: dlOutcome.rateLimited,
            eligibleForWebFallback: dlOutcome.eligibleForWebFallback
          };
        }
        if (preSample && isTaskAwaitingStrategy(liveTask)) {
          return {
            ok: true,
            task: liveTask,
            needsOfflineAsr: false,
            aborted: false,
            reasonCode: 'awaiting_strategy',
            reasonText: '预采样完成，等待选择蒸馏策略',
            rateLimited: false,
            eligibleForWebFallback: false
          };
        }
        if (liveTask.status === 'failed') {
          const classified = classifyDownloadFailure(liveTask.error ?? '下载或拆分失败');
          return {
            ok: false,
            task: liveTask,
            needsOfflineAsr: false,
            aborted: false,
            reasonCode: classified.code,
            reasonText: classified.text,
            rateLimited: classified.rateLimited,
            eligibleForWebFallback: classified.eligibleForWebFallback
          };
        }
        const verifiedReady =
          liveTask.status === 'ready_for_agent' || liveTask.status === 'distilled';
        if (!verifiedReady) {
          return {
            ok: false,
            task: liveTask,
            needsOfflineAsr: false,
            aborted: false,
            reasonCode: 'download_failed',
            reasonText: '下载或拆分未进入就绪态，请重试',
            rateLimited: false,
            eligibleForWebFallback: false
          };
        }
        const needsOfflineAsr =
          liveTask.asrMode === 'offline' &&
          liveTask.captureAudio !== false &&
          (liveTask.pendingAudioChunks ?? 0) > 0;
        return {
          ok: true,
          task: liveTask,
          needsOfflineAsr,
          aborted: false,
          reasonCode: null,
          reasonText: null,
          rateLimited: false,
          eligibleForWebFallback: false
        };
      } finally {
        externalSignal?.removeEventListener('abort', onExternalAbort);
        if (this.activeSplits.get(task.id) === controller) {
          this.activeSplits.delete(task.id);
          this.activeSplitPromises.delete(task.id);
        }
      }
    };
    const workPromise = executeDownload();
    this.activeSplitPromises.set(task.id, workPromise);
    if (queueOptions?.awaitCompletion) {
      const outcome = await workPromise;
      queueOptions.onOutcome?.(outcome);
      return {
        ok: outcome.ok,
        ...(outcome.task ? { task: outcome.task } : {}),
        ...(!outcome.ok && outcome.reasonText ? { error: outcome.reasonText } : {})
      };
    }
    this.launchBackground(`download-url:${task.id}`, async () => {
      await workPromise;
    });
    return { ok: true, task };
  }

  private async runDownloadAndSplit(
    task: DistillTask,
    url: string,
    context: {
      day: string;
      title: string;
      explicitTitle: boolean;
      subject: string;
      course: string;
      lesson: string;
      contentProfile?: DistillContentPresetId;
      contentUseAdvanced?: boolean;
      detectionMode?: WebDistillDetectionMode;
      sensitivity?: SceneSensitivity;
      intervalSeconds: number;
      maxFrames?: number;
      frameMode: FrameMode;
      asrMode: AsrMode;
      asrProvider: AsrProvider;
      captureAudio: boolean;
      preSample?: boolean;
      releaseActiveSplit?: () => void;
      signal: AbortSignal;
      abortMode?: 'pause' | 'cancel';
    }
  ): Promise<
    | { failed: false; aborted: boolean }
    | {
        failed: true;
        aborted: false;
        code: PrepareBatchReasonCode;
        text: string;
        rateLimited: boolean;
        eligibleForWebFallback: boolean;
      }
  > {
    const ctx = this.requireContext();
    if (!ctx) return { failed: false, aborted: true };
    const downloadsRoot = path.join(ctx.userDataDir, 'store', 'downloads');
    try {
      fs.mkdirSync(downloadsRoot, { recursive: true });
    } catch (error) {
      // Issue #23 fix #2: failure before mkdtemp must also land in a terminal
      // task state, not a background log the UI never sees.
      const message = sanitizeDownloadMessage(errorMessage(error), 240);
      patchTask(ctx, task.id, {
        status: 'failed',
        progressLabel: '下载临时目录创建失败',
        error: `无法创建视频下载目录：${message}`
      });
      ctx.log('video-distill-download-tempdir-error', { taskId: task.id, message });
      return {
        failed: true,
        aborted: false,
        code: 'download_failed',
        text: '无法创建下载临时目录',
        rateLimited: false,
        eligibleForWebFallback: false
      };
    }
    // A16: per-download temp dir; cleaned up in finally (including .part fragments).
    let tempDir: string;
    try {
      tempDir = fs.mkdtempSync(path.join(downloadsRoot, `${task.id}-`));
    } catch (error) {
      // Issue #23 fix #2: a temp-dir failure must land in a terminal task
      // state, never leave the background run hanging forever.
      const message = sanitizeDownloadMessage(errorMessage(error), 240);
      patchTask(ctx, task.id, {
        status: 'failed',
        progressLabel: '下载临时目录创建失败',
        error: `无法创建视频下载临时目录：${message}`
      });
      ctx.log('video-distill-download-tempdir-error', { taskId: task.id, message });
      return {
        failed: true,
        aborted: false,
        code: 'download_failed',
        text: '无法创建下载临时目录',
        rateLimited: false,
        eligibleForWebFallback: false
      };
    }
    const safePatch = (patch: Omit<UpdateDistillTaskInput, 'id'>): DistillTask | null => {
      const live = ctx.tasks.getTask(task.id);
      if (!live || live.status === 'cancelled') return null;
      return patchTask(ctx, task.id, patch);
    };
    try {
      safePatch({ source: 'download_url' });
      safePatch({ progress: 5, progressLabel: '调用 yt-dlp 下载视频（≤45s）' });
      const outputTemplate = path.join(tempDir, 'video.%(ext)s');
      const ffmpegLocation = this.resolveFfmpegLocationForYtDlp();
      const ffmpegDir = ffmpegLocation;
      const childEnv = ffmpegDir
        ? {
            ...process.env,
            PATH: process.env.PATH ? `${process.env.PATH}${path.delimiter}${ffmpegDir}` : ffmpegDir
          }
        : undefined;
      let stdout: string;
      try {
        const result = await runCommand(
          'yt-dlp',
          [
            '--ignore-config',
            '--no-playlist',
            '--no-warnings',
            '--no-progress',
            '--restrict-filenames',
            '--write-info-json',
            '-f',
            'bestvideo[height<=720]+bestaudio/best[height<=720]/best',
            '--merge-output-format',
            'mp4',
            ...(ffmpegLocation ? ['--ffmpeg-location', ffmpegLocation] : []),
            '-o',
            outputTemplate,
            url
          ],
          { timeoutMs: YTDLP_TIMEOUT_MS, signal: context.signal, ...(childEnv ? { env: childEnv } : {}) }
        );
        stdout = result.stdout;
      } catch (error) {
        if (context.signal.aborted || (error instanceof CommandError && error.kind === 'aborted')) {
          if (context.abortMode === 'pause') {
            safePatch({
              progressLabel: '已暂停，点继续恢复',
              interruptedAt: new Date().toISOString()
            });
          }
          return { failed: false, aborted: true };
        }
        const message = describeYtDlpFailure(error);
        const classified = classifyDownloadFailure(error);
        safePatch({
          status: 'failed',
          progressLabel: '下载失败',
          error: message
        });
        ctx.log('video-distill-download-failed', { taskId: task.id, message });
        return {
          failed: true,
          aborted: false,
          code: classified.code,
          text: classified.text,
          rateLimited: classified.rateLimited,
          eligibleForWebFallback: classified.eligibleForWebFallback
        };
      }
      const visible = fs.readdirSync(tempDir).filter((name) => !name.endsWith('.part'));
      const downloaded = visible
        .filter(
          (name) =>
            VIDEO_EXTENSIONS.has(path.extname(name).toLowerCase()) ||
            (task.contentProfile === 'audio_only' &&
              ['.mp3', '.m4a', '.wav', '.aac', '.flac', '.ogg', '.opus', '.webm'].includes(
                path.extname(name).toLowerCase()
              ))
        )
        .map((name) => path.join(tempDir, name))
        .filter((filePath) => {
          try {
            return fs.statSync(filePath).isFile();
          } catch {
            return false;
          }
        });
      if (downloaded.length === 0) {
        const cleanStdout = sanitizeDownloadMessage(stdout, 200);
        const message = `yt-dlp 未产生下载文件${cleanStdout ? `（输出：${cleanStdout}）` : ''}；请改用 Web 自动截图、Chrome 扩展，或手动下载后用本地视频拆分。`;
        safePatch({
          status: 'failed',
          progressLabel: '下载失败',
          error: message
        });
        return {
          failed: true,
          aborted: false,
          code: 'unsupported_direct_download',
          text: '不支持直下 · 在学习台打开',
          rateLimited: false,
          eligibleForWebFallback: true
        };
      }
      let metadataTitle = '';
      const infoFile = visible.find((name) => name.endsWith('.info.json'));
      if (infoFile) {
        try {
          const info = JSON.parse(fs.readFileSync(path.join(tempDir, infoFile), 'utf8')) as {
            title?: unknown;
          };
          if (typeof info.title === 'string' && info.title.trim()) {
            metadataTitle = sanitizeSourceDisplayTitle(info.title).slice(0, 160);
          }
        } catch {
          metadataTitle = '';
        }
      }
      const upgradedTitle = resolveDownloadTitleUpgrade({
        url,
        initialTitle: context.title,
        explicitTitle: context.explicitTitle,
        initialCourse: context.course,
        initialLesson: context.lesson,
        metadataTitle
      });
      const resolvedTitle = upgradedTitle.title;
      const resolvedCourse = upgradedTitle.course;
      const resolvedLesson = upgradedTitle.lesson;
      const filePath = downloaded[0]!;
      const current = ctx.tasks.getTask(task.id);
      if (!current || current.status === 'cancelled') return { failed: false, aborted: true };
      if (context.preSample) {
        let stagedSourcePath: string;
        try {
          stagedSourcePath = stageDownloadedSourceFile(ctx.userDataDir, task.id, filePath);
        } catch (stageError) {
          const message = sanitizeDownloadMessage(errorMessage(stageError), 240);
          safePatch({
            status: 'failed',
            progressLabel: '预采样保存下载文件失败',
            preview: null,
            error: `保存预采样源文件失败：${message}`
          });
          return {
            failed: true,
            aborted: false,
            code: 'download_failed',
            text: '保存预采样源文件失败',
            rateLimited: false,
            eligibleForWebFallback: false
          };
        }
        safePatch({
          progress: 35,
          progressLabel: '视频已下载，开始轻量预采样',
          ...(resolvedTitle && resolvedTitle !== task.title ? { title: resolvedTitle } : {}),
          ...(upgradedTitle.upgraded && resolvedCourse && resolvedCourse !== task.course
            ? { course: resolvedCourse }
            : {}),
          ...(upgradedTitle.upgraded && resolvedLesson && resolvedLesson !== task.lesson
            ? { lesson: resolvedLesson }
            : {}),
          preview: {
            phase: 'sampling',
            targetSeconds: current.preview?.targetSeconds ?? resolvePreSampleWindow(null).targetSeconds,
            sourceMode: 'download_url',
            stagedSourcePath,
            frameCount: 0,
            transcriptReady: false,
            updatedAt: new Date().toISOString()
          }
        });
        try {
          const previewResult = await runPreviewSplit({
            ctx,
            task: ctx.tasks.getTask(task.id) ?? current,
            filePath: stagedSourcePath,
            userDataDir: ctx.userDataDir,
            course: sanitizeAsrCourseText(context.course),
            contentProfile: context.contentProfile ?? current.contentProfile,
            captureAudio: context.captureAudio,
            runAsr: context.captureAudio,
            asrProvider: context.asrProvider,
            signal: context.signal,
            isCancelled: () => {
              const live = ctx.tasks.getTask(task.id);
              return !live || live.status === 'cancelled';
            }
          });
          if (context.signal.aborted) {
            const live = ctx.tasks.getTask(task.id);
            if (live?.status === 'cancelled') {
              cleanupPreviewArtifacts(ctx.userDataDir, task.id);
            } else if (context.abortMode === 'pause') {
              safePatch({
                progressLabel: '已暂停，点继续恢复',
                interruptedAt: new Date().toISOString()
              });
            }
            return { failed: false, aborted: true };
          }
          // Release activeSplits BEFORE publishing awaiting_strategy.
          context.releaseActiveSplit?.();
          const liveAfter = ctx.tasks.getTask(task.id);
          if (!liveAfter || liveAfter.status === 'cancelled') {
            cleanupPreviewArtifacts(ctx.userDataDir, task.id);
            return { failed: false, aborted: true };
          }
          safePatch({
            status: 'preparing',
            progress: 100,
            progressLabel: '预采样完成，等待选择蒸馏策略',
            durationSeconds: previewResult.durationSeconds ?? liveAfter.durationSeconds,
            interruptedAt: null,
            error: null,
            preview: {
              phase: 'awaiting_strategy',
              targetSeconds: previewResult.targetSeconds,
              capturedSeconds: previewResult.capturedSeconds,
              sourceMode: 'download_url',
              stagedSourcePath,
              frameCount: previewResult.frameCount,
              transcriptReady: previewResult.transcriptReady,
              transcriptError: previewResult.transcriptError,
              updatedAt: new Date().toISOString()
            }
          });
          return { failed: false, aborted: false };
        } catch (previewError) {
          if (previewError instanceof SplitCancelledError || context.signal.aborted) {
            const live = ctx.tasks.getTask(task.id);
            if (live?.status === 'cancelled') {
              cleanupPreviewArtifacts(ctx.userDataDir, task.id);
            }
            return { failed: false, aborted: true };
          }
          cleanupPreviewArtifacts(ctx.userDataDir, task.id);
          const message = sanitizeDownloadMessage(errorMessage(previewError), 300);
          safePatch({
            status: 'failed',
            progressLabel: '预采样失败',
            preview: null,
            error: message
          });
          ctx.log('video-distill-presample-failed', {
            taskId: task.id,
            sourceMode: 'download_url',
            message
          });
          return {
            failed: true,
            aborted: false,
            code: 'download_failed',
            text: message || '预采样失败',
            rateLimited: false,
            eligibleForWebFallback: false
          };
        }
      }
      safePatch({
        progress: 35,
        progressLabel: '视频已下载，开始 FFmpeg 抽帧与转写',
        ...(resolvedTitle && resolvedTitle !== task.title ? { title: resolvedTitle } : {}),
        ...(upgradedTitle.upgraded && resolvedCourse && resolvedCourse !== task.course
          ? { course: resolvedCourse }
          : {}),
        ...(upgradedTitle.upgraded && resolvedLesson && resolvedLesson !== task.lesson
          ? { lesson: resolvedLesson }
          : {})
      });
      await runLocalVideoSplitSafe({
        ctx,
        task: {
          ...current,
          ...(context.contentProfile ? { contentProfile: context.contentProfile } : {}),
          title: resolvedTitle || current.title,
          ...(upgradedTitle.upgraded && resolvedCourse ? { course: resolvedCourse } : {}),
          ...(upgradedTitle.upgraded && resolvedLesson ? { lesson: resolvedLesson } : {})
        },
        filePath,
        sourceUrl: url,
        day: context.day,
        title: resolvedTitle || current.title,
        subject: context.subject,
        // Keep the initial pack-allocation course on generated cards so
        // packIdFor(day, card.course, card.courseUrl) always matches task.packId,
        // while task.title / task.course / task.lesson carry the real metadata title.
        course: sanitizeAsrCourseText(context.course),
        lesson: resolvedLesson,
        contentProfile: context.contentProfile ?? current.contentProfile,
        contentUseAdvanced: context.contentUseAdvanced,
        frameMode: context.frameMode,
        detectionMode: context.detectionMode,
        sensitivity: context.sensitivity,
        intervalSeconds: context.intervalSeconds,
        maxFrames:
          context.maxFrames ??
          (context.contentProfile === 'audio_only' ? 0 : this.resolveDefaultMaxFrames()),
        runAsr: context.captureAudio && context.asrMode === 'realtime',
        asrMode: context.asrMode,
        asrProvider: context.asrProvider,
        ...(this.options.resolveLocalFallbackProvider
          ? { resolveLocalFallbackProvider: this.options.resolveLocalFallbackProvider }
          : {}),
        captureAudio: context.captureAudio,
        origin: 'download_url',
        signal: context.signal,
        isCancelled: () => {
          const live = ctx.tasks.getTask(task.id);
          return !live || live.status === 'cancelled';
        }
      });
      if (context.signal.aborted) {
        if (context.abortMode === 'pause') {
          safePatch({
            progressLabel: '已暂停，点继续恢复',
            interruptedAt: new Date().toISOString()
          });
        }
        return { failed: false, aborted: true };
      }
      return { failed: false, aborted: false };
    } catch (error) {
      if (context.signal.aborted) {
        if (context.abortMode === 'pause') {
          safePatch({
            progressLabel: '已暂停，点继续恢复',
            interruptedAt: new Date().toISOString()
          });
        }
        return { failed: false, aborted: true };
      }
      const message = sanitizeDownloadMessage(errorMessage(error), 300);
      const classified = classifyDownloadFailure(error);
      safePatch({
        status: 'failed',
        progressLabel: '下载处理失败',
        error: message
      });
      ctx.log('video-distill-download-error', { taskId: task.id, message });
      return {
        failed: true,
        aborted: false,
        code: classified.code,
        text: classified.text,
        rateLimited: classified.rateLimited,
        eligibleForWebFallback: classified.eligibleForWebFallback
      };
    } finally {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // best effort cleanup
      }
    }
  }

  private async drainAudioQueue(session: AutoCaptureSession, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (session.audioPending > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      const queueAtStart = session.audioQueue;
      const drained = await new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (finished: boolean): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(finished);
        };
        const timer = setTimeout(() => finish(false), remaining);
        queueAtStart.then(
          () => finish(true),
          () => finish(true)
        );
      });
      if (!drained) return false;
    }
    return true;
  }

  private notifyReception(session: AutoCaptureSession): void {
    const waiters = session.receptionWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  private waitForReceptionEvent(session: AutoCaptureSession, timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const index = session.receptionWaiters.indexOf(finish);
        if (index >= 0) session.receptionWaiters.splice(index, 1);
        resolve();
      };
      const timer = setTimeout(finish, Math.max(0, timeoutMs));
      session.receptionWaiters.push(finish);
    });
  }

  /**
   * R2: a stop/lesson-switch keeps the audio reception window open until the
   * renderer's `final: true` tail chunk arrives, or until the highest known
   * chunkSeq has been quiet for the safe tail window.
   */
  private async waitForReceptionClose(session: AutoCaptureSession, tailMs: number): Promise<void> {
    while (!session.receptionClosed && !session.finalChunkReceived) {
      const since = Math.max(session.stopRequestedAt ?? 0, session.lastChunkAt ?? 0);
      const remaining = tailMs - (Date.now() - since);
      if (remaining <= 0) break;
      await this.waitForReceptionEvent(session, remaining);
    }
    session.receptionClosed = true;
    this.notifyReception(session);
  }

  /**
   * A05/A04: chunks still unfinished when the drain timeout hit stay on disk
   * (fast path already persisted WAV + card + row) and are marked failed so
   * offline ASR retry can pick them up — never reported as 100% complete.
   */
  private markUnfinishedChunksTimedOut(
    ctx: PluginKernelContext,
    session: AutoCaptureSession
  ): number {
    const chunkStore = this.audioChunkStore(ctx);
    let marked = 0;
    for (const chunk of Array.from(session.pendingChunks.values())) {
      if (chunk.timeoutMarked) continue;
      chunk.timeoutMarked = true;
      if (chunk.chunkRowId && chunkStore) {
        try {
          chunkStore.updateAudioChunk(chunk.chunkRowId, {
            status: 'failed',
            error: '转写排空超时：WAV 已保留，可离线重试'
          });
        } catch (error) {
          ctx.log('video-distill-audio-chunk-row-error', {
            taskId: session.taskId,
            cardId: chunk.cardId,
            message: errorMessage(error)
          });
        }
      }
      try {
        ctx.store.setTranscriptStatus?.(
          session.day,
          chunk.cardId,
          'failed',
          '转写排空超时，可离线重试'
        );
      } catch {
        // best effort
      }
      session.failedAudioChunks += 1;
      marked += 1;
    }
    return marked;
  }

  private finalizeStoppedSession(ctx: PluginKernelContext, session: AutoCaptureSession): void {
    if (session.finalized) return;
    const updatedTask = ctx.tasks.getTask(session.taskId);
    if (!updatedTask || updatedTask.status === 'cancelled') return;
    session.finalized = true;
    // P1-2: a newer session on the same taskId owns the task row now — drain
    // our own chunks to SQLite, but never overwrite the newer session's state.
    if (!this.isCurrentSession(session)) {
      ctx.log('video-distill-stale-finalizer-skipped', {
        taskId: session.taskId,
        generation: session.generation,
        latestGeneration: this.latestSessionGenerationByTask.get(session.taskId) ?? 0
      });
      return;
    }
    const newFrames = session.capturedFrames - session.baseFrames;
    const newAudioChunks = session.audioChunkCount - session.baseAudioChunkCount;
    const newReplacements = Math.max(
      0,
      (session.replacedFrames ?? 0) - (session.baseReplacedFrames ?? 0)
    );
    const replacedOnlyNew = newFrames === 0 && newReplacements > 0 && newAudioChunks === 0;
    const tracker = session.backfillTarget;
    const beforeRatio = tracker
      ? (this.backfillStatuses.get(session.taskId)?.coverageRatioBefore ?? null)
      : null;
    const drained = !session.drainTimedOut;
    const resumed = session.resumedFromInterruption;
    if (newFrames === 0 && newAudioChunks === 0 && !replacedOnlyNew) {
      if (tracker) {
        // 定向补录未捕获任何新素材：原任务与已有素材保持不变，绝不把原任务标记为 failed。
        const report = analyzeTaskCoverage(session.taskId, ctx, { activeBackfill: null });
        const pendingNote = this.pendingBackfillCoverageNote(tracker, report, beforeRatio);
        patchTask(ctx, session.taskId, {
          status: 'ready_for_agent',
          progress: 100,
          progressLabel: tracker.autoStopTriggered
            ? '定向缺口补录已到达终点（未捕获新素材），等待核验'
            : '缺口补录已停止（未捕获新素材，等待核验）',
          coverageNote: `${pendingNote} ${this.describeAutoCapture(session)}`,
          error: null
        });
        if (!tracker.autoStopTriggered) {
          this.applyManualBackfillStopOutcome(ctx, session, tracker, report, beforeRatio, drained);
        }
        this.markBackfillStopped(ctx, session, report?.coverageRatio ?? null, drained);
        return;
      }
      if (!resumed && session.capturedFrames === 0) {
        patchTask(ctx, session.taskId, {
          status: 'failed',
          progressLabel: '自动截屏结束但没有任何画面',
          ...(session.tailUnconfirmedWarning
            ? {
                coverageNote: this.mergeCoverageNoteWarning(
                  updatedTask.coverageNote,
                  session.tailUnconfirmedWarning
                )
              }
            : {}),
          error:
            '没有截到任何画面帧（captureFrame 返回 null 或连续画面全部被去重）；请确认课程页正在播放后重试'
        });
        return;
      }
      if (resumed) {
        // Nothing new landed after resuming: keep the saved material and let
        // the queue offer continue / finish instead of a fake running row.
        patchTask(ctx, session.taskId, {
          status: 'preparing',
          interruptedAt: new Date().toISOString(),
          progress: Math.min(updatedTask.progress, 95),
          progressLabel: interruptedPausedLabel({
            frames: session.capturedFrames,
            pendingAudioChunks: session.pendingAudioChunks
          }),
          ...(session.tailUnconfirmedWarning
            ? {
                coverageNote: this.mergeCoverageNoteWarning(
                  updatedTask.coverageNote,
                  session.tailUnconfirmedWarning
                )
              }
            : {}),
          error: null
        });
      }
      return;
    }
    const packId = isPackId(updatedTask.packId)
      ? updatedTask.packId
      : this.allocatePackIdForTask(
          ctx,
          session.taskId,
          session.day,
          session.course,
          session.url,
          session.mediaKey
        );
    if (packId !== updatedTask.packId) {
      // Make the allocated pack identity visible to the shared pack resolver
      // before computing the authoritative counters below.
      patchTask(ctx, session.taskId, { packId });
    }
    const finalPack = this.buildTaskPack(ctx, { ...updatedTask, packId });
    const finalCounts = finalPack?.manifest.counts;
    const finalDurationSeconds =
      finalPack?.manifest.duration_s ??
      resolveAuthoritativeDurationSeconds([
        session.lastDurationSeconds,
        updatedTask.durationSeconds
      ]);
    const incomplete = session.drainTimedOut || session.failedAudioChunks > 0;
    const progressLabel = session.drainTimedOut
      ? '录制停止（转写排空超时，部分音频已落盘待重试）'
      : incomplete
        ? '截屏完成（部分音频转写失败，可离线重试）'
        : '截屏完成，等待 Agent 蒸馏';
    let coverageNote = this.describeAutoCapture(session);
    let backfillReport: TaskCoverageReport | null = null;
    if (tracker) {
      backfillReport = analyzeTaskCoverage(session.taskId, ctx, { activeBackfill: null });
      coverageNote = `${this.pendingBackfillCoverageNote(
        tracker,
        backfillReport,
        beforeRatio
      )} ${coverageNote}`;
    }
    coverageNote = this.mergeCoverageNoteWarning(coverageNote, session.tailUnconfirmedWarning);
    const finalProgressLabel =
      tracker && tracker.autoStopTriggered
        ? '定向缺口补录已停止，等待核验排空与覆盖率'
        : progressLabel;
    patchTask(ctx, session.taskId, {
      status: 'ready_for_agent',
      ...(tracker ? { draftGenerationSeq: (updatedTask.draftGenerationSeq ?? 0) + 1 } : {}),
      packId,
      progress: tracker ? (session.drainTimedOut ? 95 : 90) : session.drainTimedOut ? 95 : 100,
      progressLabel: finalProgressLabel,
      frameCount: finalCounts?.scenes ?? session.capturedFrames,
      segmentCount: finalCounts?.segments ?? session.transcribedSegments,
      pendingAudioChunks: session.pendingAudioChunks,
      failedAudioChunks: session.failedAudioChunks,
      audioChunkCount: session.audioChunkCount,
      frameLimitReached: session.frameLimitReached,
      replacedFrames: session.replacedFrames,
      maxFrames: session.framePolicy.kind === 'bounded' ? session.framePolicy.limit : 0,
      samplingStats: this.buildSamplingSummary(session),
      ...(session.mediaKey ? { mediaKey: session.mediaKey } : {}),
      durationSeconds: finalDurationSeconds,
      coverageNote,
      interruptedAt: null,
      error: null
    });
    if (tracker && !tracker.autoStopTriggered) {
      this.applyManualBackfillStopOutcome(
        ctx,
        session,
        tracker,
        backfillReport,
        beforeRatio,
        drained
      );
    }
    if (tracker) {
      this.markBackfillStopped(ctx, session, backfillReport?.coverageRatio ?? null, drained);
    }
    this.sessionCardIndex.set(session.taskId, [...session.cardIds]);
    ctx.log('video-distill-web-ready', {
      taskId: session.taskId,
      packId,
      frames: session.capturedFrames,
      audioChunks: session.audioChunks,
      audioSeconds: session.audioSeconds,
      segments: session.transcribedSegments,
      failedAudioChunks: session.failedAudioChunks,
      drainTimedOut: session.drainTimedOut
    });
  }

  private beginBackgroundFinalize(ctx: PluginKernelContext, session: AutoCaptureSession): void {
    const stoppedTaskId = session.taskId;
    const tailMs = session.captureAudio
      ? Math.max(0, this.options.finalChunkGraceMs ?? FINAL_CHUNK_GRACE_MS)
      : 0;
    const timeoutMs = this.computeAudioDrainTimeoutMs(session.audioPending);
    this.patchSessionTask(ctx, session, {
      status: 'preparing',
      progress: 92,
      progressLabel: `已停止录制，后台完成剩余 ${session.audioPending} 段音频转写…`
    });
    let job: Promise<void> | null = null;
    job = (async () => {
      try {
        // R2: never close the reception window just because an earlier chunk is
        // still in slow ASR — wait for `final: true` or the bounded tail window.
        if (!session.receptionClosed && !session.finalChunkReceived && tailMs > 0) {
          await this.waitForReceptionClose(session, tailMs);
        }
        session.receptionClosed = true;
        session.audioClosed = true;
        const drained = await this.drainAudioQueue(session, timeoutMs);
        if (!drained) {
          const inFlightMarked = this.markUnfinishedChunksTimedOut(ctx, session);
          session.drainTimedOut = true;
          ctx.log('video-distill-audio-flush-timeout', {
            taskId: stoppedTaskId,
            pendingChunks: session.audioPending,
            timeoutMs,
            persisted: 0,
            inFlightMarked
          });
        }
        const stillFinalizing = this.finalizingSessions.get(stoppedTaskId) === session;
        if (stillFinalizing) this.finalizingSessions.delete(stoppedTaskId);
        if (!stillFinalizing) return;
        this.finalizeStoppedSession(ctx, session);
        this.forgetSessionIfCurrent(session);
      } catch (error) {
        ctx.log('video-distill-audio-finalize-error', {
          taskId: stoppedTaskId,
          message: errorMessage(error)
        });
      } finally {
        if (session.backfillLease) releaseTaskOperationLease(session.backfillLease);
        if (job && this.finalizingPromises.get(stoppedTaskId) === job) {
          this.finalizingPromises.delete(stoppedTaskId);
        }
      }
    })();
    this.finalizingPromises.set(stoppedTaskId, job);
    this.launchBackground(`finalize-web-distill:${stoppedTaskId}`, async () => {
      await job;
    });
  }

  /**
   * P1-2: waits (bounded) until in-flight audio chunks for `taskId` have been
   * persisted and reports an explicit drain status — timeout is never reported
   * as a successful drain.
   */
  async waitForSessionAudioDrain(taskId: string, timeoutMs?: number): Promise<AudioDrainStatus>;
  async waitForSessionAudioDrain(taskId: string, timeoutMs?: number): Promise<void>;
  async waitForSessionAudioDrain(
    taskId: string,
    timeoutMs?: number
  ): Promise<AudioDrainStatus | void> {
    const id = nonEmpty(taskId);
    if (!id) return { drained: true, timedOut: false, pendingChunks: 0 };
    const budget =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs >= 0
        ? timeoutMs
        : this.computeAudioDrainTimeoutMs(1);
    const waits: Array<Promise<unknown>> = [];
    const job = this.finalizingPromises.get(id);
    if (job) {
      waits.push(
        job.then(
          () => undefined,
          () => undefined
        )
      );
    }
    const active = this.session;
    if (active && active.taskId === id) {
      waits.push(
        this.drainAudioQueue(active, budget).then(
          () => undefined,
          () => undefined
        )
      );
    }
    if (waits.length > 0) {
      await Promise.race([
        Promise.all(waits).then(
          () => undefined,
          () => undefined
        ),
        sleep(budget)
      ]);
    }
    const pendingChunks = this.pendingAudioChunksForTask(id);
    const status: AudioDrainStatus = {
      drained: pendingChunks === 0,
      timedOut: pendingChunks > 0,
      pendingChunks
    };
    if (!status.drained) {
      this.ctx?.log('video-distill-session-drain-incomplete', {
        taskId: id,
        pendingChunks,
        timeoutMs: budget
      });
    }
    return status;
  }

  private pendingAudioChunksForTask(taskId: string): number {
    let pending = 0;
    const tracked = this.sessionsByTask.get(taskId);
    if (tracked) pending = Math.max(pending, tracked.audioPending);
    if (this.session && this.session.taskId === taskId) {
      pending = Math.max(pending, this.session.audioPending);
    }
    const finalizing = this.finalizingSessions.get(taskId);
    if (finalizing) pending = Math.max(pending, finalizing.audioPending);
    return pending;
  }

  async stopWebDistill(options?: {
    expectedTaskId?: string;
    expectedCaptureSessionId?: string;
    tailUnconfirmedWarning?: string;
    stopReason?: string;
  }): Promise<{ ok: boolean; stoppedTaskId: string | null }> {
    const ctx = this.ctx;
    if (!ctx) return { ok: true, stoppedTaskId: null };
    const expectedTaskId = nonEmpty(options?.expectedTaskId);
    const expectedCaptureSessionId = nonEmpty(options?.expectedCaptureSessionId);
    const session = this.session;
    if (!session) {
      // Idempotent finalizeOnce join: if the caller targets a session already
      // draining/finalizing, await that exact finalizePromise instead of returning null.
      const finalizing = expectedTaskId
        ? this.finalizingSessions.get(expectedTaskId)
        : this.finalizingSessions.size === 1
          ? [...this.finalizingSessions.values()][0]
          : undefined;
      if (
        finalizing &&
        (!expectedCaptureSessionId || finalizing.captureSessionId === expectedCaptureSessionId)
      ) {
        if (finalizing.preSampleFinalizePromise) {
          const pre = await finalizing.preSampleFinalizePromise;
          return { ok: pre.ok, stoppedTaskId: pre.taskId };
        }
        if (finalizing.finalizePromise) return finalizing.finalizePromise;
        const job = this.finalizingPromises.get(finalizing.taskId);
        if (job) {
          await job.catch(() => undefined);
          return { ok: true, stoppedTaskId: finalizing.taskId };
        }
        return { ok: true, stoppedTaskId: finalizing.taskId };
      }
      return { ok: true, stoppedTaskId: null };
    }
    if (
      (expectedTaskId && session.taskId !== expectedTaskId) ||
      (expectedCaptureSessionId && session.captureSessionId !== expectedCaptureSessionId)
    ) {
      return { ok: false, stoppedTaskId: null };
    }
    if (session.preSample) {
      const pre = await this.finalizePreSampleSession({
        expectedTaskId: session.taskId,
        expectedCaptureSessionId: session.captureSessionId,
        stopReason: nonEmpty(options?.stopReason) || 'stop'
      });
      return { ok: pre.ok, stoppedTaskId: pre.taskId };
    }
    if (session.finalizePromise) return session.finalizePromise;
    const tailWarning = nonEmpty(options?.tailUnconfirmedWarning);
    if (tailWarning) {
      session.tailUnconfirmedWarning = this.mergeCoverageNoteWarning(
        session.tailUnconfirmedWarning,
        tailWarning
      );
      session.tailConfirmed = false;
    }
    // Iron law #1: synchronously shut write gates and cancel timers BEFORE any await.
    this.session = null;
    session.acceptingFrames = false;
    session.stopped = true;
    session.stopReason = session.stopReason || nonEmpty(options?.stopReason) || 'stop';
    if (session.visualProbe) {
      session.visualProbe.reprobePending = false;
      session.visualProbe.reprobeBaseCardId = null;
    }
    clearTimeout(session.timer);
    session.stopRequestedAt = Date.now();
    session.lastChunkAt = session.lastChunkAt ?? session.stopRequestedAt;
    const stoppedTaskId = session.taskId;
    if (session.resumedFromInterruption) {
      try {
        ctx.tasks.updateTask({ id: stoppedTaskId, interruptedAt: null });
      } catch {
        // Best effort; the explicit stop is not a new interruption.
      }
    }
    this.finalizingSessions.set(stoppedTaskId, session);
    ctx.events.emit('tasks:changed', { taskId: stoppedTaskId });
    const finalizeRun = async (): Promise<{ ok: boolean; stoppedTaskId: string | null }> => {
      let background = false;
      try {
        if (session.audioPending > 0 || session.inFlightChunks.size > 0) {
          this.beginBackgroundFinalize(ctx, session);
          background = true;
          return { ok: true, stoppedTaskId };
        }
        // Keep the reception window open briefly for a final chunk in transit.
        const graceMs = session.captureAudio
          ? Math.max(0, this.options.finalChunkGraceMs ?? FINAL_CHUNK_GRACE_MS)
          : 0;
        if (graceMs > 0 && !session.receptionClosed && !session.finalChunkReceived) {
          await this.waitForReceptionClose(session, graceMs);
        }
        if (session.audioPending > 0 || session.inFlightChunks.size > 0) {
          this.beginBackgroundFinalize(ctx, session);
          background = true;
          return { ok: true, stoppedTaskId };
        }
        session.receptionClosed = true;
        session.audioClosed = true;
        if (this.finalizingSessions.get(stoppedTaskId) !== session) {
          return { ok: true, stoppedTaskId };
        }
        this.finalizingSessions.delete(stoppedTaskId);
        // A deliberate stop (or a graceful window close routed through stop) is
        // not a crash: clear the resume marker in the same task row.
        try {
          ctx.tasks.updateTask({ id: stoppedTaskId, interruptedAt: null });
        } catch {
          // Best effort only.
        }
        this.finalizeStoppedSession(ctx, session);
        this.forgetSessionIfCurrent(session);
        return { ok: true, stoppedTaskId };
      } finally {
        if (!background) {
          if (this.finalizingSessions.get(stoppedTaskId) === session) {
            session.audioClosed = true;
            session.receptionClosed = true;
            this.finalizingSessions.delete(stoppedTaskId);
          }
          if (session.backfillLease) releaseTaskOperationLease(session.backfillLease);
        }
      }
    };
    session.finalizePromise = finalizeRun();
    return session.finalizePromise;
  }

  /**
   * 分析任务覆盖率与缺口。任务不存在或插件未初始化时返回 null。
   * 读取 TaskStore + StudyStore 中同一学习日/课程/讲次 URL 的全部卡片。
   */
  getTaskCoverage(taskId: string): TaskCoverageReport | null {
    const ctx = this.requireContext();
    if (!ctx) return null;
    const id = nonEmpty(taskId);
    if (!id) return null;
    const activeBackfill = this.backfillStatuses.get(id) ?? null;
    return analyzeTaskCoverage(id, ctx, { activeBackfill });
  }

  /**
   * 定向缺口补录（append-to-existing-task）：
   * - 复用原 taskId，把状态临时置为 `preparing`，绝不创建第二条重复任务；
   * - 新帧/新音频沿用原任务的 day / course / sourceUrl，自然汇入同一 VPM 包；
   * - 不带 `captureFrame` 时只返回规范化计划/状态（供 HTTP 路由使用）；
   * - 带 `captureFrame` 时启动采集会话，播放连续越过 gapEnd + 2 后自动停止封口。
   */
  async startGapBackfill(input: GapBackfillServiceInput): Promise<GapBackfillStartResult> {
    const ctx = this.requireContext();
    if (!ctx) return { ok: false, state: 'failed', error: 'video-distill 插件尚未初始化' };
    if (this.shutdownTailFlush) {
      return { ok: false, state: 'failed', error: '应用正在退出，暂不接受新任务' };
    }
    if (this.disposing)
      return { ok: false, state: 'failed', error: '应用正在退出，暂不接受新任务' };
    const normalized = normalizeGapRange({
      taskId: input?.taskId,
      gapStartSeconds: input?.gapStartSeconds,
      gapEndSeconds: input?.gapEndSeconds
    });
    if (!normalized.ok) return { ok: false, state: 'failed', error: normalized.error };
    const task = ctx.tasks.getTask(normalized.taskId);
    if (!task) return { ok: false, state: 'failed', error: `任务不存在：${normalized.taskId}` };
    if (task.status === 'cancelled' || task.status === 'distilled') {
      return {
        ok: false,
        state: 'failed',
        error: `任务当前状态为 ${task.status}，不能补录：${task.id}`
      };
    }
    const plan: GapBackfillPlan = {
      taskId: task.id,
      gapStartSeconds: normalized.gapStartSeconds,
      gapEndSeconds: normalized.gapEndSeconds,
      leadInSeconds: normalized.leadInSeconds,
      autoStopAtSeconds: normalized.autoStopAtSeconds,
      reuseTaskId: true,
      day: task.day,
      course: task.course,
      sourceUrl: task.sourceUrl
    };
    const report = analyzeTaskCoverage(task.id, ctx, { activeBackfill: null });
    if (!isHttpSourceUrl(task.sourceUrl)) {
      return {
        ok: false,
        state: 'failed',
        plan,
        target: targetFromPlan(plan),
        report: report ?? undefined,
        error: '原任务没有 http(s) 课程链接，无法自动补录'
      };
    }
    if (
      report &&
      isRangeFullyCovered(plan.gapStartSeconds, plan.gapEndSeconds, report.audioCoveredRanges)
    ) {
      return {
        ok: false,
        state: 'failed',
        plan,
        target: targetFromPlan(plan),
        report,
        error: `目标区间 ${formatCoverageClock(
          plan.gapStartSeconds
        )}–${formatCoverageClock(plan.gapEndSeconds)} 已完整覆盖，无需补录`
      };
    }
    const initialStatus = createInitialBackfillStatus(plan, report?.coverageRatio ?? null);
    if (typeof input.captureFrame !== 'function') {
      return {
        ok: true,
        state: 'planned',
        plan,
        target: initialStatus.target,
        status: initialStatus,
        report: report ?? undefined
      };
    }
    if (this.startingAutoCapture) {
      return {
        ok: false,
        state: 'failed',
        plan,
        target: initialStatus.target,
        error: '后台蒸馏正在启动，请稍候'
      };
    }
    const acquired = acquireTaskOperationLease(
      'video-distill-task',
      task.id,
      'gap-backfill',
      'backfill'
    );
    if (!acquired.ok) {
      return { ok: false, state: 'failed', plan, error: '该任务正在运行，暂不能开始补录' };
    }
    let startedSession: AutoCaptureSession | undefined;
    this.startingAutoCapture = true;
    try {
      if (this.session && !this.session.stopped) {
        await this.stopWebDistill({
          expectedTaskId: this.session.taskId,
          expectedCaptureSessionId: this.session.captureSessionId,
          stopReason: 'backfill_replace'
        });
      }
      // 同任务若仍有正在封口的旧会话，等它落盘后再改回 preparing，避免状态被回写覆盖。
      const priorDrain = await this.waitForSessionAudioDrain(task.id);
      if (!priorDrain.drained) {
        ctx.log('video-distill-backfill-prior-drain-incomplete', {
          taskId: task.id,
          pendingChunks: priorDrain.pendingChunks,
          timedOut: priorDrain.timedOut
        });
      }
      if (this.disposing || this.ctx !== ctx) {
        return { ok: false, state: 'failed', plan, error: '应用正在退出，已取消启动补录' };
      }
      const liveTask = ctx.tasks.getTask(task.id);
      if (!liveTask) {
        return { ok: false, state: 'failed', plan, error: `任务不存在：${task.id}` };
      }
      if (liveTask.status === 'cancelled') {
        return { ok: false, state: 'failed', plan, error: `任务已取消，不能补录：${task.id}` };
      }
      const existingCards = cardsForTask(ctx.store.listAllWithMeta(), liveTask);
      const baseFrames = Math.max(
        liveTask.frameCount,
        existingCards.filter((card) => isRealVisualCard(card)).length
      );
      const baseAudioChunkCount = Math.max(
        liveTask.audioChunkCount ?? 0,
        existingCards.reduce((count, card) => count + (card.audio ? 1 : 0), 0)
      );
      const baseSegmentCount = Math.max(
        liveTask.segmentCount,
        existingCards.reduce((count, card) => count + card.transcript.length, 0)
      );
      const profile = isDistillContentPresetId(liveTask.contentProfile)
        ? liveTask.contentProfile
        : undefined;
      const initialDuration =
        typeof liveTask.durationSeconds === 'number' &&
        Number.isFinite(liveTask.durationSeconds) &&
        liveTask.durationSeconds > 0
          ? liveTask.durationSeconds
          : null;
      const preset = profile
        ? resolveDistillPresetParams(profile, { durationSeconds: initialDuration })
        : null;
      const backfillFrameBudget = resolveEffectiveMaxFrames(profile, initialDuration);
      const audioOnlyProfile = profile === 'audio_only';
      const backfillDetectionMode: WebDistillDetectionMode =
        preset?.detectionMode === 'scene'
          ? 'scene'
          : preset?.detectionMode === 'interval'
            ? 'interval'
            : 'hybrid';
      const backfillIntervalSeconds = preset
        ? preset.intervalSeconds
        : DEFAULT_WEB_INTERVAL_SECONDS;
      const pollMs = this.scenePollMs();
      const tracker = new GapBackfillTracker({
        gapStartSeconds: plan.gapStartSeconds,
        gapEndSeconds: plan.gapEndSeconds,
        maxStepSeconds: Math.max(25, (pollMs / 1000) * 6)
      });
      const startedAt = new Date().toISOString();
      const session: AutoCaptureSession = {
        taskId: liveTask.id,
        framePolicy: audioOnlyProfile ? { kind: 'none' } : { kind: 'bounded', limit: backfillFrameBudget },
        manualFrames: 0,
        sawPlayingOrProgress: false,
        maxObservedAnchor: null,
        endedArmed: false,
        acceptingFrames: !audioOnlyProfile,
        stopReason: null,
        tailConfirmed: null,
        finalizePromise: null,
        captureSessionId: this.allocateCaptureSessionId(),
        generation: this.nextSessionGeneration(liveTask.id),
        day: liveTask.day,
        title: liveTask.title,
        subject: liveTask.subject,
        course: liveTask.course,
        lesson: liveTask.lesson,
        url: liveTask.sourceUrl,
        mediaKey: liveTask.mediaKey ?? null,
        mediaTitle: normalizeMediaTitle(liveTask.course),
        mediaAuthor: null,
        videoId: null,
        mediaSrc: null,
        singleVideoUrl: null,
        platform: liveTask.mediaKey ? (liveTask.mediaKey.split(':')[0] ?? null) : null,
        isFeedEntry: false,
        pageUrl: liveTask.sourceUrl,
        observedDurationSeconds: initialDuration,
        lastObservedAnchor: null,
        lastObservedPaused: false,
        lastObservedEnded: false,
        pendingMediaSwitch: null,
        awaitingMediaOwner: false,
        effectiveMaxFrames: baseFrames + backfillFrameBudget,
        backfillFrameBudget,
        lowMotionStreak: 0,
        slidingWindowSkips: 0,
        ...(profile ? { contentProfile: profile } : {}),
        useAdvanced: false,
        intervalSeconds: backfillIntervalSeconds,
        detectionMode: backfillDetectionMode,
        sensitivity: preset?.sensitivity ?? 'medium',
        captureAudio: effectiveCaptureAudio(profile, true),
        autoFinalizeOnLessonSwitch: false,
        asrMode: liveTask.asrMode === 'offline' ? 'offline' : 'realtime',
        asrProvider: parseAsrProvider(liveTask.asrProvider) ?? this.resolveAsrProvider(),
        pendingAudioChunks: liveTask.pendingAudioChunks ?? 0,
        failedAudioChunks: liveTask.failedAudioChunks ?? 0,
        audioChunkCount: baseAudioChunkCount,
        frameLimitReached: false,
        nullFrames: 0,
        allowViewportFallback: false,
        captureFrame: input.captureFrame,
        startedAt,
        lastCaptureAt: null,
        capturedFrames: baseFrames,
        skippedDuplicates: 0,
        droppedAfterCap: 0,
        sceneJumps: 0,
        seekJumps: 0,
        seekForwards: 0,
        seekBackwards: 0,
        revisitSkips: 0,
        skippedAudioRevisits: 0,
        heartbeats: 0,
        seq: baseFrames + baseAudioChunkCount,
        lastDigest: null,
        lastSignature: null,
        lastVisual: null,
        rowChangeMemory: { ...EMPTY_ROW_CHANGE_MEMORY },
        capturedTimeline: [],
        captureAnchors: [],
        lastFrame: null,
        lastDurationSeconds: initialDuration,
        lastCaptureSource: null,
        lastCheckedAnchor: null,
        lastCheckWallMs: null,
        lastCaptureAnchor: null,
        visualProbe: null,
        framePool: null,
        replacedFrames: liveTask.replacedFrames ?? 0,
        poolProbeSkips: 0,
        lastPlaybackRate: 1,
        audioSeconds: 0,
        audioChunks: 0,
        transcribedSegments: baseSegmentCount,
        coveredAudioRanges: [],
        audioQueue: Promise.resolve(),
        audioPending: 0,
        audioClosed: false,
        finalChunkReceived: false,
        receptionClosed: false,
        stopRequestedAt: null,
        lastChunkAt: null,
        receptionWaiters: [],
        seenChunkSeq: new Set<number>(),
        acceptedChunkFingerprints: new Map<number, AcceptedChunkFingerprint>(),
        supersededChunkFingerprints: new Map<number, AcceptedChunkFingerprint[]>(),
        pendingChunks: new Map<string, PendingAudioChunk>(),
        inFlightChunks: new Set<PendingAudioChunk>(),
        drainTimedOut: false,
        awaitingLessonOwner: false,
        pendingLessonUrl: null,
        cardIds: existingCards.map((card) => card.id),
        inFlight: false,
        stopped: false,
        finalized: false,
        backfillTarget: tracker,
        backfillCoveredBefore: report?.audioCoveredRanges.map((range): CoverageRange => [...range]),
        backfillLease: acquired.lease,
        baseFrames,
        baseAudioChunkCount,
          baseReplacedFrames: liveTask.replacedFrames ?? 0,
        resumedFromInterruption: false,
        suspendedForLessonSwitch: false,
        suspendedAt: null,
        rendererReloadedAt: null,
        acceptedFinalFlushIds: new Set<string>(),
        staleFinalFlushIds: new Set<string>(),
        pendingFinalFlushIds: new Map<string, number>(),
        rendererGeneration: 1,
        timer: setTimeout(() => undefined, 0),
        pollMs
      };
      session.visualProbe = this.createVisualProbeSession(session);
      this.session = session;
      this.sessionsByTask.set(liveTask.id, session);
      this.sessionCardIndex.set(liveTask.id, session.cardIds);
      this.armSessionCaptureTimer(session, pollMs);
      const capturingStatus: GapBackfillStatus = {
        ...initialStatus,
        state: 'capturing',
        startedAt,
        message: `定向补录进行中：从 ${formatCoverageClock(
          plan.leadInSeconds
        )} 开始播放，连续越过 ${formatCoverageClock(plan.autoStopAtSeconds)} 后自动封口`
      };
      this.backfillStatuses.set(liveTask.id, capturingStatus);
      const activeReport = analyzeTaskCoverage(liveTask.id, ctx, {
        activeBackfill: capturingStatus
      });
      const updated = patchTask(ctx, liveTask.id, {
        status: 'preparing',
        progress: 0,
        progressLabel: audioOnlyProfile
          ? `定向缺口补录 ${formatCoverageClock(
              plan.gapStartSeconds
            )}–${formatCoverageClock(plan.gapEndSeconds)}（纯音频）：等待录音覆盖（到 ${formatCoverageClock(
              plan.autoStopAtSeconds
            )} 自动封口）`
          : `定向缺口补录 ${formatCoverageClock(
              plan.gapStartSeconds
            )}–${formatCoverageClock(plan.gapEndSeconds)}：等待画面（到 ${formatCoverageClock(
              plan.autoStopAtSeconds
            )} 自动封口）`,
        coverageNote: this.describeAutoCapture(session),
        durationSeconds: liveTask.durationSeconds ?? session.lastDurationSeconds,
        error: null
      });
      startedSession = session;
      ctx.events.emit('tasks:changed', { taskId: liveTask.id });
      if (!audioOnlyProfile) void this.captureTick(session, pollMs);
      return {
        ok: true,
        state: 'capturing',
        plan,
        target: capturingStatus.target,
        status: capturingStatus,
        task: updated ?? undefined,
        report: activeReport ?? report ?? undefined
      };
    } catch (error) {
      return { ok: false, state: 'failed', plan, error: `启动补录失败：${errorMessage(error)}` };
    } finally {
      this.startingAutoCapture = false;
      if (!startedSession) {
        const failedSession = this.session;
        if (failedSession?.backfillLease === acquired.lease) {
          failedSession.stopped = true;
          failedSession.audioClosed = true;
          failedSession.receptionClosed = true;
          clearTimeout(failedSession.timer);
          this.sessionsByTask.delete(task.id);
          if (this.session === failedSession) this.session = null;
          this.backfillStatuses.delete(task.id);
        }
        releaseTaskOperationLease(acquired.lease);
      }
    }
  }

  private backfillPlanForSession(
    session: AutoCaptureSession,
    tracker: GapBackfillTracker
  ): GapBackfillPlan {
    const target = tracker.target;
    return {
      taskId: session.taskId,
      gapStartSeconds: target.gapStartSeconds,
      gapEndSeconds: target.gapEndSeconds,
      leadInSeconds: target.leadInSeconds,
      autoStopAtSeconds: target.autoStopAtSeconds,
      reuseTaskId: true,
      day: session.day,
      course: session.course,
      sourceUrl: session.url
    };
  }

  private backfillCoveredBeforeFor(
    session: AutoCaptureSession,
    report: TaskCoverageReport
  ): CoverageRange[] {
    if (session.backfillCoveredBefore) return session.backfillCoveredBefore;
    // Fallback for sessions started before the baseline field existed: at least
    // never count the report itself as "newly covered".
    return report.audioCoveredRanges.map((range): CoverageRange => [...range]);
  }

  private observeBackfillPosition(
    ctx: PluginKernelContext,
    session: AutoCaptureSession,
    anchorSeconds: number,
    frame: CapturedCourseFrame
  ): void {
    const tracker = session.backfillTarget;
    if (!tracker || tracker.autoStopTriggered) return;
    const completed = tracker.observeAnchor(anchorSeconds, { seeking: frame.seeking === true });
    this.syncBackfillObservation(ctx, session, completed);
  }

  private observeBackfillAudioRange(
    ctx: PluginKernelContext,
    session: AutoCaptureSession,
    startSeconds: number,
    endSeconds: number
  ): void {
    const tracker = session.backfillTarget;
    if (!tracker || tracker.autoStopTriggered) return;
    const completed = tracker.observeAudioRange(startSeconds, endSeconds);
    this.syncBackfillObservation(ctx, session, completed);
  }

  private syncBackfillObservation(
    ctx: PluginKernelContext,
    session: AutoCaptureSession,
    completed: boolean
  ): void {
    const tracker = session.backfillTarget;
    if (!tracker) return;
    const prior = this.backfillStatuses.get(session.taskId);
    if (prior) {
      this.backfillStatuses.set(session.taskId, {
        ...prior,
        reachedSeconds: tracker.reachedSeconds ?? prior.reachedSeconds,
        skipped: tracker.skipped
      });
    }
    if (!completed) return;
    this.requestBackfillAutoStop(ctx, session);
  }

  /**
   * 实际播放已连续覆盖过 gapEnd + 2：同步请求停止（立刻清空 session/定时器，
   * 之后走 v0.7 的无损排空与封口），排空完成后重算覆盖率并发 toast。
   */
  private requestBackfillAutoStop(ctx: PluginKernelContext, session: AutoCaptureSession): void {
    const tracker = session.backfillTarget;
    if (!tracker || tracker.autoStopTriggered) return;
    tracker.autoStopTriggered = true;
    const prior = this.backfillStatuses.get(session.taskId);
    if (prior) {
      this.backfillStatuses.set(session.taskId, {
        ...prior,
        state: 'finalizing',
        reachedSeconds: tracker.reachedSeconds ?? prior.reachedSeconds,
        message: '播放已连续覆盖到目标终点，正在自动停止并安全封口'
      });
    }
    ctx.log('video-distill-backfill-auto-stop', {
      taskId: session.taskId,
      gapStartSeconds: tracker.target.gapStartSeconds,
      gapEndSeconds: tracker.target.gapEndSeconds,
      reachedSeconds: tracker.reachedSeconds,
      autoStopAtSeconds: tracker.target.autoStopAtSeconds
    });
    void this.finishBackfillAfterStop(ctx, session).catch((error: unknown) => {
      ctx.log('video-distill-backfill-auto-stop-error', {
        taskId: session.taskId,
        message: errorMessage(error)
      });
    });
  }

  private async finishBackfillAfterStop(
    ctx: PluginKernelContext,
    session: AutoCaptureSession
  ): Promise<void> {
    const tracker = session.backfillTarget;
    if (!tracker) return;
    const stopped = await this.stopWebDistill({
      expectedTaskId: session.taskId,
      expectedCaptureSessionId: session.captureSessionId,
      stopReason: 'backfill_complete'
    });
    if (stopped.stoppedTaskId !== session.taskId) return;
    let drain = await this.waitForSessionAudioDrain(session.taskId);
    // Astra #06 P2-03: a late generic finalizer must never overwrite the
    // single final outcome; wait for the bounded background finalize job to
    // settle, then recompute the drain status once.
    const pendingFinalize = this.finalizingPromises.get(session.taskId);
    if (pendingFinalize) {
      await pendingFinalize.catch(() => undefined);
      drain = await this.waitForSessionAudioDrain(session.taskId, 0);
    }
    if (!this.isCurrentSession(session)) {
      ctx.log('video-distill-backfill-stale-finalizer-skipped', {
        taskId: session.taskId,
        generation: session.generation,
        latestGeneration: this.latestSessionGenerationByTask.get(session.taskId) ?? 0
      });
      return;
    }
    const live = ctx.tasks.getTask(session.taskId);
    if (!live || live.status === 'cancelled') return;
    const report = analyzeTaskCoverage(session.taskId, ctx, { activeBackfill: null });
    if (!report) return;
    const prior = this.backfillStatuses.get(session.taskId);
    const beforeRatio = prior?.coverageRatioBefore ?? null;
    // Astra #02-10: an auto-stop only counts as completion when this recording
    // actually contributed valid audio inside the target gap. Merely crossing
    // gapEnd (e.g. seeking 8s -> 22s) with zero recorded audio stays incomplete.
    const outcome = evaluateBackfillOutcome({
      gapStartSeconds: tracker.target.gapStartSeconds,
      gapEndSeconds: tracker.target.gapEndSeconds,
      coveredBefore: this.backfillCoveredBeforeFor(session, report),
      coveredAfter: report.audioCoveredRanges,
      reachedSeconds: tracker.reachedSeconds,
      skipped: tracker.skipped,
      drainDrained: drain.drained
    });
    if (!outcome.completed) {
      const incompleteNote = buildBackfillCoverageNote({
        report,
        gapStartSeconds: tracker.target.gapStartSeconds,
        gapEndSeconds: tracker.target.gapEndSeconds,
        beforeRatio,
        completed: false,
        status: 'incomplete',
        drained: drain.drained,
        reason: outcome.reason
      });
      patchTask(ctx, session.taskId, {
        status: 'ready_for_agent',
        progress: drain.drained ? 90 : 85,
        progressLabel: `缺口补录未完成：${outcome.reason}`,
        coverageNote: `${incompleteNote} ${this.describeAutoCapture(session)}`,
        error: null
      });
      this.backfillStatuses.set(session.taskId, {
        state: 'cancelled',
        plan: prior?.plan ?? this.backfillPlanForSession(session, tracker),
        target: tracker.target,
        startedAt: prior?.startedAt ?? null,
        completedAt: new Date().toISOString(),
        reachedSeconds: tracker.reachedSeconds,
        skipped: tracker.skipped,
        coverageRatioBefore: beforeRatio,
        coverageRatioAfter: report.coverageRatio,
        message: `缺口补录未完成：${outcome.reason}`
      });
      if (session.backfillLease) releaseTaskOperationLease(session.backfillLease);
      ctx.log('video-distill-backfill-incomplete', {
        taskId: session.taskId,
        gapStartSeconds: tracker.target.gapStartSeconds,
        gapEndSeconds: tracker.target.gapEndSeconds,
        reachedSeconds: tracker.reachedSeconds,
        skipped: tracker.skipped,
        drained: drain.drained,
        newlyCoveredSeconds: outcome.newlyCoveredSeconds,
        targetOverlapRatio: outcome.targetOverlapRatio,
        reason: outcome.reason
      });
      ctx.events.emit('tasks:changed', { taskId: session.taskId });
      ctx.events.emit('toast', {
        tone: 'info',
        text: `缺口补录未完成：${outcome.reason}（仍存在缺口，可重新补录）`
      });
      return;
    }
    const note = buildBackfillCoverageNote({
      report,
      gapStartSeconds: tracker.target.gapStartSeconds,
      gapEndSeconds: tracker.target.gapEndSeconds,
      beforeRatio,
      completed: true,
      status: 'completed',
      drained: true
    });
    const completedAt = new Date().toISOString();
    patchTask(ctx, session.taskId, {
      status: 'ready_for_agent',
      progress: 100,
      progressLabel: '缺口补录完成，等待 Agent 蒸馏',
      coverageNote: `${note} ${this.describeAutoCapture(session)}`,
      error: null
    });
    this.backfillStatuses.set(session.taskId, {
      state: 'completed',
      plan: prior?.plan ?? this.backfillPlanForSession(session, tracker),
      target: tracker.target,
      startedAt: prior?.startedAt ?? null,
      completedAt,
      reachedSeconds: tracker.reachedSeconds,
      skipped: tracker.skipped,
      coverageRatioBefore: beforeRatio,
      coverageRatioAfter: report.coverageRatio,
      message: note
    });
    ctx.log('video-distill-backfill-completed', {
      taskId: session.taskId,
      gapStartSeconds: tracker.target.gapStartSeconds,
      gapEndSeconds: tracker.target.gapEndSeconds,
      coverageRatioBefore: beforeRatio,
      coverageRatioAfter: report.coverageRatio,
      reachedSeconds: tracker.reachedSeconds
    });
    ctx.events.emit('tasks:changed', { taskId: session.taskId });
    ctx.events.emit('toast', {
      tone: 'success',
      text: formatBackfillCompleteToast(
        tracker.target.gapStartSeconds,
        tracker.target.gapEndSeconds,
        report.coverageRatio
      )
    });
  }

  private markBackfillStopped(
    ctx: PluginKernelContext,
    session: AutoCaptureSession,
    coverageRatioAfter: number | null,
    drained = true
  ): void {
    const tracker = session.backfillTarget;
    if (!tracker) return;
    const prior = this.backfillStatuses.get(session.taskId);
    if (tracker.autoStopTriggered) {
      if (prior) {
        this.backfillStatuses.set(session.taskId, {
          ...prior,
          state: 'finalizing',
          coverageRatioAfter,
          reachedSeconds: tracker.reachedSeconds ?? prior.reachedSeconds,
          skipped: tracker.skipped,
          message: '补录已停止，等待核验最终覆盖率与排空结果'
        });
      }
      return;
    }
    const completedAt = new Date().toISOString();
    this.backfillStatuses.set(session.taskId, {
      state: 'cancelled',
      plan: prior?.plan ?? this.backfillPlanForSession(session, tracker),
      target: tracker.target,
      startedAt: prior?.startedAt ?? null,
      completedAt,
      reachedSeconds: tracker.reachedSeconds ?? prior?.reachedSeconds ?? null,
      skipped: tracker.skipped,
      coverageRatioBefore: prior?.coverageRatioBefore ?? null,
      coverageRatioAfter,
      message: drained
        ? '用户提前停止或切换课程；已无损排空并保留已补录分片'
        : '用户提前停止或切换课程；转写尚未排空，已落盘分片待重试'
    });
    ctx.log('video-distill-backfill-stopped-early', {
      taskId: session.taskId,
      newFrames: session.capturedFrames - session.baseFrames,
      newAudioChunks: session.audioChunkCount - session.baseAudioChunkCount,
      reachedSeconds: tracker.reachedSeconds
    });
  }

  private pendingBackfillCoverageNote(
    tracker: GapBackfillTracker,
    report: TaskCoverageReport | null,
    beforeRatio: number | null
  ): string {
    const range = `${formatCoverageClock(tracker.target.gapStartSeconds)}–${formatCoverageClock(
      tracker.target.gapEndSeconds
    )}`;
    if (!report) {
      return `缺口 ${range} 补录已停止，等待核验最终覆盖率与排空结果`;
    }
    return buildBackfillCoverageNote({
      report,
      gapStartSeconds: tracker.target.gapStartSeconds,
      gapEndSeconds: tracker.target.gapEndSeconds,
      beforeRatio,
      completed: false,
      status: 'pending'
    });
  }

  /**
   * Astra #06 P2-03: manual/lesson-switch stop is finalized by the same
   * outcome wording as auto-stop, never by the generic stop stage.
   */
  private applyManualBackfillStopOutcome(
    ctx: PluginKernelContext,
    session: AutoCaptureSession,
    tracker: GapBackfillTracker,
    report: TaskCoverageReport | null,
    beforeRatio: number | null,
    drained: boolean
  ): void {
    if (!report) return;
    const note = buildBackfillCoverageNote({
      report,
      gapStartSeconds: tracker.target.gapStartSeconds,
      gapEndSeconds: tracker.target.gapEndSeconds,
      beforeRatio,
      completed: false,
      status: 'stopped',
      drained
    });
    patchTask(ctx, session.taskId, {
      status: 'ready_for_agent',
      progress: drained ? 100 : 95,
      progressLabel: drained
        ? '缺口补录提前停止（已无损排空并保留已补录分片）'
        : '缺口补录提前停止（转写排空超时，部分音频已落盘待重试）',
      coverageNote: `${note} ${this.describeAutoCapture(session)}`,
      error: null
    });
  }

  private pickAudioTargetCard(
    ctx: PluginKernelContext,
    session: AutoCaptureSession,
    windowStart: number,
    windowEnd: number
  ): string | null {
    let bestId: string | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    let bestAnchor = Number.POSITIVE_INFINITY;
    const preferredPooled = session.framePool !== null;
    for (const cardId of session.cardIds) {
      const card = ctx.store.readCardWithMeta(cardId);
      if (!card || card.audio) continue;
      // P1-05: the live write set may only reuse this task's own explicit
      // members. A same-day/same-URL unowned manual crop is never adopted.
      if (card.taskId !== session.taskId) continue;
      // Keep unencumbered auto samples eligible for pool eviction: use the
      // locked first frame or a dedicated audio companion instead.
      if (preferredPooled && card.captureSource === AUTO_VISUAL_SAMPLE) continue;
      if (card.hasImage === false) continue;
      const distance = distanceToWindow(card.anchorSeconds, windowStart, windowEnd);
      // A02: only reuse a real visual frame whose own anchor is inside this audio window.
      if (distance > 0) continue;
      if (
        distance < bestDistance ||
        (distance === bestDistance && card.anchorSeconds < bestAnchor)
      ) {
        bestId = cardId;
        bestDistance = distance;
        bestAnchor = card.anchorSeconds;
      }
    }
    return bestId;
  }

  private saveAudioCompanionCard(
    ctx: PluginKernelContext,
    session: AutoCaptureSession,
    input: {
      cardId: string;
      now: Date;
      audioRelative: string;
      videoStartSeconds: number;
      videoSpanSeconds: number;
    }
  ): void {
    // A02: an audio companion card never borrows an old frame or claims to be a visual sample.
    // A minimal placeholder PNG keeps the non-null `image` column backward compatible.
    const png = TRANSPARENT_PNG;
    const size = readPngSize(png) ?? { width: 0, height: 0 };
    const cardInput: SaveCardInput & {
      audioOnly: boolean;
      hasImage: boolean;
      captureSource: string;
      transcriptStatus: 'pending';
      taskId: string;
    } = {
      id: input.cardId,
      day: session.day,
      created: formatLocalIso(input.now),
      source: 'webview',
      track: 'distill',
      course: session.course,
      courseUrl: session.url,
      anchorSeconds: Math.max(0, Math.floor(input.videoStartSeconds)),
      audio: input.audioRelative,
      captions: [],
      transcript: [],
      note: 'Web 自动蒸馏 · 连续音频段（无换页）',
      width: size.width,
      height: size.height,
      png,
      durationSeconds: session.lastDurationSeconds,
      audioWindowStart: input.videoStartSeconds,
      audioDurationSeconds: input.videoSpanSeconds,
      transcriptSource: null,
      audioOnly: true,
      hasImage: false,
      captureSource: 'audio-companion',
      taskId: session.taskId,
      transcriptStatus: 'pending'
    };
    ctx.store.saveCard(cardInput);
    session.cardIds.push(input.cardId);
    this.sessionCardIndex.set(session.taskId, session.cardIds);
    session.lastCaptureAt = input.now.toISOString();
  }

  /**
   * R2 fast path: synchronously (milliseconds) persists the WAV, its companion
   * card (or attaches to an in-window visual card) and the task_audio_chunks
   * ownership row. Slow ASR/atempo runs later on the per-session queue.
   */
  private persistAudioChunkFast(
    ctx: PluginKernelContext,
    session: AutoCaptureSession,
    input: {
      wav: Buffer;
      durationSeconds: number;
      videoStartSeconds: number;
      videoEndSeconds: number;
      videoSpanSeconds: number;
      playbackRate: number;
      chunkSeq: number | null;
      captureSessionId: string;
    }
  ):
    | { ok: true; cardId: string; audioRelative: string; chunkRowId: string | null }
    | { ok: false; error: string } {
    const now = new Date();
    const targetCardId =
      session.asrMode === 'offline'
        ? null
        : this.pickAudioTargetCard(ctx, session, input.videoStartSeconds, input.videoEndSeconds);
    const cardId = targetCardId ?? this.nextCardId(session, now);
    let audioRelative: string;
    try {
      audioRelative = ctx.store.writeAudioVersioned
        ? ctx.store.writeAudioVersioned(session.day, cardId, input.wav, 'wav')
        : ctx.store.writeAudio(session.day, cardId, input.wav, 'wav');
    } catch (error) {
      const message = errorMessage(error);
      ctx.log('video-distill-audio-write-error', { taskId: session.taskId, cardId, message });
      return { ok: false, error: `写入音频失败：${message}` };
    }
    try {
      if (targetCardId) {
        ctx.store.setTranscript(session.day, targetCardId, [], audioRelative, {
          audioWindowStart: input.videoStartSeconds,
          audioDurationSeconds: input.videoSpanSeconds,
          transcriptSource: null
        });
        ctx.store.setTranscriptStatus?.(session.day, targetCardId, 'pending');
        ctx.store.setCardTaskId?.(session.day, targetCardId, session.taskId);
      } else {
        this.saveAudioCompanionCard(ctx, session, {
          cardId,
          now,
          audioRelative,
          videoStartSeconds: input.videoStartSeconds,
          videoSpanSeconds: input.videoSpanSeconds
        });
      }
    } catch (error) {
      const message = errorMessage(error);
      ctx.log('video-distill-audio-card-write-error', {
        taskId: session.taskId,
        cardId,
        message
      });
      return { ok: false, error: `写入音频伴随卡失败：${message}` };
    }
    // A04/A06: persist the raw chunk metadata with the fast path so an offline
    // retry can remap timestamps even when no realtime ASR ever runs.
    this.writeAudioChunkMeta(ctx, audioRelative, {
      version: 1,
      taskId: session.taskId,
      cardId,
      playbackRate: input.playbackRate,
      rawDurationSeconds: input.durationSeconds,
      videoStartSeconds: input.videoStartSeconds,
      videoEndSeconds: input.videoEndSeconds,
      normalized: false,
      asrProvider: session.asrProvider,
      ...(session.asrProvider !== 'openai-api' ? { asrLocalOnly: true } : {})
    });
    const chunkStore = this.audioChunkStore(ctx);
    let chunkRowId: string | null = null;
    if (chunkStore) {
      try {
        // Astra #02-08: when the renderer reloaded inside this same capture
        // session, a re-started chunkSeq must never UPDATE the old generation's
        // row (that would overwrite its WAV path and lose the old audio and
        // its tail ACK). Allocate a session-scoped seq for the new generation.
        let storedChunkSeq = input.chunkSeq;
        if (
          storedChunkSeq !== null &&
          session.rendererGeneration > 1 &&
          session.supersededChunkFingerprints.has(storedChunkSeq)
        ) {
          storedChunkSeq = rendererScopedChunkSeq(session, storedChunkSeq);
        }
        chunkRowId = chunkStore.recordAudioChunk({
          taskId: session.taskId,
          cardId,
          chunkIndex: session.audioChunkCount,
          chunkSeq: storedChunkSeq,
          captureSessionId: input.captureSessionId,
          audioRelPath: audioRelative,
          startSec: input.videoStartSeconds,
          endSec: input.videoEndSeconds,
          playbackRate: input.playbackRate,
          asrProvider: session.asrProvider,
          status: 'pending',
          segments: [],
          source: 'web-auto-capture'
        }).id;
      } catch (error) {
        ctx.log('video-distill-audio-chunk-row-error', {
          taskId: session.taskId,
          cardId,
          message: errorMessage(error)
        });
        // R2: a chunk that never made it into SQLite is not durably persisted —
        // never ACK it as `{ ok: true, persisted: true }`. The WAV/card stay on
        // disk so the caller can retry locally.
        return { ok: false, error: '音频分片落库记录失败，已保留本地重试机会' };
      }
    }
    return { ok: true, cardId, audioRelative, chunkRowId };
  }

  private async processPersistedAudioChunk(
    ctx: PluginKernelContext,
    session: AutoCaptureSession,
    chunk: PendingAudioChunk
  ): Promise<void> {
    session.inFlightChunks.add(chunk);
    const chunkStore = this.audioChunkStore(ctx);
    const { videoStartSeconds, videoSpanSeconds, videoEndSeconds, playbackRate, cardId } = chunk;
    const audioRelative = chunk.audioRelative;
    try {
      const liveTask = ctx.tasks.getTask(session.taskId);
      if (!liveTask || liveTask.status === 'cancelled') return;
      const wavAbs = ctx.store.resolveAsset(audioRelative);
      let normalizedTo1x = false;
      if (Math.abs(playbackRate - 1) > 0.05) {
        const tempNormalized = `${wavAbs}.1x.wav`;
        const norm = await normalizeAudioSpeedTo1x(wavAbs, tempNormalized, playbackRate);
        if (norm.normalized) {
          try {
            fs.renameSync(tempNormalized, wavAbs);
            normalizedTo1x = true;
          } catch (error) {
            ctx.log('video-distill-audio-normalize-rename-error', {
              taskId: session.taskId,
              cardId,
              message: errorMessage(error)
            });
            try {
              fs.rmSync(tempNormalized, { force: true });
            } catch {
              // best effort
            }
          }
        } else {
          ctx.log('video-distill-audio-normalize-failed', {
            taskId: session.taskId,
            cardId,
            message: norm.error ?? 'ffmpeg atempo 未生成 1.0x 音频'
          });
        }
      }
      // A04/A06: persist chunk metadata before ASR so drain timeouts / offline
      // retries remap timestamps identically.
      this.writeAudioChunkMeta(ctx, audioRelative, {
        version: 1,
        taskId: session.taskId,
        cardId,
        playbackRate,
        rawDurationSeconds: chunk.durationSeconds,
        videoStartSeconds,
        videoEndSeconds,
        normalized: normalizedTo1x,
        asrProvider: parseAsrProvider(liveTask.asrProvider) ?? session.asrProvider,
        ...((parseAsrProvider(liveTask.asrProvider) ?? session.asrProvider) !== 'openai-api'
          ? { asrLocalOnly: true }
          : {})
      });
      let segments: TranscriptSegment[] = [];
      let transcriptSource: string | null = null;
      let asrFailed = false;
      let failureMessage: string | null = null;
      try {
        // Astra #02-07: the task's locked provider is authoritative even if a
        // stale session snapshot said otherwise. A local task never falls
        // through to a remote engine while transcribing its audio shards.
        const lockedProvider = parseAsrProvider(liveTask.asrProvider) ?? session.asrProvider;
        if (lockedProvider !== session.asrProvider) {
          session.asrProvider = lockedProvider;
        }
        const context: { course?: string; terms?: string[] } & { provider?: AsrProvider } = {
          course: session.course,
          provider: lockedProvider
        };
        const outcome = await ctx.transcriber.transcribe(wavAbs, context);
        if (outcome.ok) {
          segments = remapSegmentsPreservingFlags(outcome.segments, {
            playbackRate,
            normalizedTo1x
          });
          transcriptSource =
            outcome.detail || outcome.engine || ctx.transcriber.name || 'local-asr';
        } else {
          asrFailed = true;
          failureMessage = outcome.error;
          ctx.log('video-distill-audio-transcribe-failed', {
            taskId: session.taskId,
            cardId,
            error: outcome.error
          });
        }
      } catch (error) {
        asrFailed = true;
        failureMessage = errorMessage(error);
        ctx.log('video-distill-audio-transcribe-error', {
          taskId: session.taskId,
          cardId,
          message: failureMessage
        });
      }
      const liveAfterAsr = ctx.tasks.getTask(session.taskId);
      if (!liveAfterAsr || liveAfterAsr.status === 'cancelled') return;
      try {
        ctx.store.setTranscript(session.day, cardId, segments, audioRelative, {
          audioWindowStart: videoStartSeconds,
          audioDurationSeconds: videoSpanSeconds,
          transcriptSource,
          transcriptTimeBase: 'window_relative'
        });
      } catch (error) {
        const message = errorMessage(error);
        ctx.log('video-distill-audio-transcript-write-error', {
          taskId: session.taskId,
          cardId,
          message
        });
        return;
      }
      ctx.store.setTranscriptStatus?.(
        session.day,
        cardId,
        asrFailed ? 'failed' : 'ok',
        asrFailed ? (failureMessage ?? '转写失败') : null
      );
      if (chunk.chunkRowId && chunkStore) {
        try {
          chunkStore.updateAudioChunk(chunk.chunkRowId, {
            status: asrFailed ? 'failed' : 'ok',
            segments,
            error: asrFailed ? (failureMessage ?? '转写失败') : null
          });
        } catch (error) {
          ctx.log('video-distill-audio-chunk-row-error', {
            taskId: session.taskId,
            cardId,
            message: errorMessage(error)
          });
        }
      }
      chunk.transcribed = true;
      chunk.transcribedSegments = segments.length;
      chunk.asrFailed = asrFailed;
      if (asrFailed) {
        // A05: the WAV is safely on disk — never count this range as covered transcription.
        if (!chunk.timeoutMarked) {
          session.failedAudioChunks += 1;
        }
      } else {
        if (chunk.timeoutMarked) {
          session.failedAudioChunks = Math.max(0, session.failedAudioChunks - 1);
          if (session.failedAudioChunks === 0 && session.pendingAudioChunks === 0) {
            session.drainTimedOut = false;
          }
        }
        session.transcribedSegments += segments.length;
      }
      ctx.events.emit('cards:changed', { day: session.day });
      this.patchSessionTask(
        ctx,
        session,
        this.captureProgressPatch(session, session.finalized || session.stopped)
      );
    } finally {
      session.inFlightChunks.delete(chunk);
    }
  }

  /**
   * Astra #02-08: discard the previous renderer's tail confirmation window.
   * Chunk storage moves to a new generation namespace so a reloaded renderer
   * that restarts at `chunkSeq=1` never collides with (or overwrites) an
   * already persisted old-generation row of the same capture session.
   */
  private invalidateRendererConfirmationWindow(session: AutoCaptureSession): boolean {
    // A second reload before any new audio is still a new generation: another
    // complete flush cycle happened, so the prior seqs must stay superseded.
    session.rendererReloadedAt = Date.now();
    session.finalChunkReceived = false;
    session.receptionClosed = false;
    session.stopRequestedAt = null;
    session.receptionWaiters.splice(0);
    // A new renderer generation restarts its chunkSeq at 1; keep the previous
    // seqs internally so exact probes may still ACK, but never let them
    // influence the new window's dedupe.
    session.seenChunkSeq.clear();
    for (const [chunkSeq, fingerprint] of session.acceptedChunkFingerprints) {
      const prior = session.supersededChunkFingerprints.get(chunkSeq) ?? [];
      prior.push(fingerprint);
      session.supersededChunkFingerprints.set(chunkSeq, prior);
    }
    session.acceptedChunkFingerprints.clear();
    for (const flushId of session.acceptedFinalFlushIds) {
      session.staleFinalFlushIds.add(flushId);
    }
    session.acceptedFinalFlushIds.clear();
    for (const flushId of session.pendingFinalFlushIds.keys()) {
      session.staleFinalFlushIds.add(flushId);
    }
    session.pendingFinalFlushIds.clear();
    session.rendererGeneration += 1;
    return true;
  }

  async ingestAudioChunk(payload: DistillAudioChunkPayload): Promise<DistillAudioChunkResult> {
    const ctx = this.requireContext();
    if (!ctx) return { ok: false, error: 'video-distill 插件尚未初始化' };
    if (!payload || typeof payload !== 'object') {
      return { ok: false, error: '无效的音频分片负载' };
    }
    const taskId = nonEmpty(payload.taskId);
    const rawSeq = payload.chunkSeq;
    const chunkSeq =
      typeof rawSeq === 'number' && Number.isFinite(rawSeq) ? Math.floor(rawSeq) : null;
    const payloadCaptureSessionId = captureSessionIdOfPayload(payload);
    const payloadFlushRequestId = flushRequestIdOfPayload(payload);
    // P1-2/R6: a payload that names its capture session is routed to that exact
    // session. A stale session's replay is never allowed to fall into a newer
    // session on the same task (nor to release that newer session's flush ack).
    let session: AutoCaptureSession | null = null;
    if (payloadCaptureSessionId) {
      session = this.findCaptureSessionById(taskId, payloadCaptureSessionId);
      if (!session) {
        // Astra #02-08: a renderer reload invalidates the old tail window even
        // before the replacement capture session is registered. Only an exact
        // final ACK for the SAME flush request may be replayed; a brand-new
        // recording must never be acknowledged as the previous tail.
        if (chunkSeq !== null) {
          const chunkStore = this.audioChunkStore(ctx);
          const replay = chunkStore?.findAudioChunkBySeq(taskId, chunkSeq, payloadCaptureSessionId);
          if (replay && payload.final === true && payloadFlushRequestId) {
            return {
              ok: true,
              persisted: true,
              segments: 0,
              captureSessionId: payloadCaptureSessionId
            };
          }
          if (replay) {
            return {
              ok: false,
              persisted: false,
              captureSessionId: payloadCaptureSessionId,
              error: '旧采集会话已失效：请使用当前捕获会话继续录音，分片未接收'
            };
          }
        }
        return {
          ok: false,
          persisted: false,
          captureSessionId: payloadCaptureSessionId,
          error: '音频分片所属会话与当前会话不匹配，已忽略'
        };
      }
    } else {
      session =
        this.session && this.session.taskId === taskId
          ? this.session
          : (this.finalizingSessions.get(taskId) ?? this.sessionsByTask.get(taskId) ?? null);
      if (!session) {
        return { ok: false, error: '当前没有匹配的 Web 自动蒸馏会话（可能已结束）' };
      }
    }
    // R6 P1-2: echo back the capture session that accepted the chunk, but only
    // when the payload actually named one (legacy payloads keep the R2 shape).
    const sessionEcho = payloadCaptureSessionId
      ? { captureSessionId: session.captureSessionId }
      : {};
    if (!session.captureAudio) {
      return {
        ok: false,
        ...sessionEcho,
        error: '本任务未开启同步音频（captureAudio=false）'
      };
    }
    // W9: same-URL feed videos have distinct media identities. Reject any
    // mismatched chunk BEFORE URL fallback or revisit dedupe can touch it.
    const payloadMediaKey = nonEmpty(payload.mediaKey);
    const sessionMediaKey = nonEmpty(session.mediaKey);
    if (payloadMediaKey && sessionMediaKey && payloadMediaKey !== sessionMediaKey) {
      return {
        ok: false,
        persisted: false,
        ...sessionEcho,
        error: '当前视频媒体身份与蒸馏任务不一致，已拒绝跨视频混入音频（W9）'
      };
    }
    if (session.awaitingMediaOwner && session.mediaKey && !payloadMediaKey) {
      return {
        ok: false,
        persisted: false,
        ...sessionEcho,
        error: '检测到同页面视频切换，等待封口；未标记媒体身份的音频未接收'
      };
    }
    if (!sessionMediaKey && payloadMediaKey && !session.awaitingMediaOwner) {
      session.mediaKey = payloadMediaKey;
      const platform = payloadMediaKey.split(':')[0];
      if (platform && !session.platform) session.platform = platform;
      this.patchSessionTask(ctx, session, {
        mediaKey: payloadMediaKey,
        coverageNote: this.describeAutoCapture(session)
      });
    }
    // B03: reject audio recorded on a different lesson before writing anything.
    const payloadCourseUrl = nonEmpty(payload.courseUrl);
    if (payloadCourseUrl && session.url) {
      const payloadCanonical = canonicalizeLessonUrl(payloadCourseUrl) || payloadCourseUrl;
      const sessionCanonical = canonicalizeLessonUrl(session.url) || session.url;
      if (
        payloadCanonical &&
        sessionCanonical &&
        !isSameLessonUrl(payloadCanonical, sessionCanonical) &&
        payload.splitReason !== 'lesson_switch' &&
        payload.splitReason !== 'media_switch'
      ) {
        return {
          ok: false,
          persisted: false,
          ...sessionEcho,
          error: '当前页面已切换至其他课程，已拒绝将新课音频混入旧蒸馏任务'
        };
      }
    }
    // P0-3: dedupe is scoped to (taskId, captureSessionId, chunkSeq). A legacy
    // payload without a session id falls back to the active session's own id so
    // a replayed chunk inside the same session still dedupes, while a fresh
    // backfill session starting again at seq=1 is never discarded as a duplicate.
    const captureSessionId = payloadCaptureSessionId || session.captureSessionId;
    const sameCaptureSession = captureSessionId === session.captureSessionId;
    if (sameCaptureSession) {
      this.resumeSuspendedSessionForLesson(ctx, session, payloadCourseUrl, payloadMediaKey);
    }
    if (session.suspendedForLessonSwitch && payload.final !== true && payloadCourseUrl) {
      const suspendedChunkCanonical = canonicalizeLessonUrl(payloadCourseUrl) || payloadCourseUrl;
      const suspendedSessionCanonical = canonicalizeLessonUrl(session.url) || session.url;
      if (
        suspendedChunkCanonical &&
        suspendedSessionCanonical &&
        !isSameLessonUrl(suspendedChunkCanonical, suspendedSessionCanonical)
      ) {
        return {
          ok: false,
          persisted: false,
          ...sessionEcho,
          error: '已暂停采集另一讲次；切回原课程后可继续录音'
        };
      }
    }
    // Astra #02-08 / #06 P1-10: a final carrying a flush id that was already
    // consumed (or registered) by a PREVIOUS renderer generation is a stale
    // tail confirmation. It must never re-close the new window or release the
    // new generation's flush waiter.
    if (payload.final === true) {
      const pendingGeneration = payloadFlushRequestId
        ? session.pendingFinalFlushIds.get(payloadFlushRequestId)
        : undefined;
      const explicitGeneration = rendererGenerationOfPayload(payload);
      const staleByExplicitGeneration =
        explicitGeneration !== null && explicitGeneration !== session.rendererGeneration;
      const staleByPendingGeneration =
        pendingGeneration !== undefined && pendingGeneration !== session.rendererGeneration;
      if (
        (payloadFlushRequestId && session.staleFinalFlushIds.has(payloadFlushRequestId)) ||
        staleByPendingGeneration ||
        staleByExplicitGeneration
      ) {
        if (payloadFlushRequestId) {
          session.pendingFinalFlushIds.delete(payloadFlushRequestId);
          session.staleFinalFlushIds.add(payloadFlushRequestId);
        }
        return {
          ok: false,
          persisted: false,
          ...sessionEcho,
          error: '该尾音确认来自已失效的渲染器代次，已拒绝确认新采集窗口'
        };
      }
    }
    const rawWav: unknown = payload.wav;
    const receivedWav =
      rawWav instanceof Uint8Array
        ? Buffer.from(rawWav)
        : Array.isArray(rawWav)
          ? Buffer.from(rawWav as number[])
          : null;
    const receivedDuration = Number(payload.durationSeconds);
    // #11: Allow non-empty, non-silent short final tails (< 0.5s) from background
    // recording to persist instead of being short-circuited as empty closure ACKs.
    const isShortNonSilentBgFinal =
      session.isBackground === true &&
      payload.final === true &&
      Number.isFinite(receivedDuration) &&
      receivedDuration > 0 &&
      receivedDuration < 0.5 &&
      hasNonSilentPcmWav(receivedWav);
    const receivedWavSha256 = wavSha256Of(
      receivedWav && (isShortNonSilentBgFinal ? receivedWav.length > 44 : receivedWav.length >= 128)
        ? receivedWav
        : null
    );
    const receivedStart = Number(payload.videoStartSeconds);
    const receivedEnd = Number(payload.videoEndSeconds);
    const receivedRate = Number(payload.playbackRate ?? 1);
    const emptyFinalTail =
      payload.final === true &&
      !isShortNonSilentBgFinal &&
      (!receivedWav ||
        receivedWav.length < 128 ||
        !Number.isFinite(receivedDuration) ||
        receivedDuration < 0.5);
    // Audit #07 P1-10: a newly issued empty final for the current generation
    // must take precedence over historical content dedupe. Otherwise a new
    // generation restarting at chunkSeq=1 is mistaken for the superseded
    // generation's identical empty tail and never closes reception.
    const issuedCurrentEmptyFinal =
      emptyFinalTail &&
      session.rendererReloadedAt !== null &&
      ((payloadFlushRequestId
        ? session.pendingFinalFlushIds.get(payloadFlushRequestId)
        : undefined) === session.rendererGeneration ||
        (() => {
          const explicit = rendererGenerationOfPayload(payload);
          return explicit !== null && explicit === session.rendererGeneration;
        })());
    const sameAcceptedChunk = (fingerprint: AcceptedChunkFingerprint | undefined): boolean => {
      if (!fingerprint) return false;
      const approx = (left: number, right: number, tolerance = 1e-6): boolean => {
        if (!Number.isFinite(left) || !Number.isFinite(right)) {
          return Number.isNaN(left) && Number.isNaN(right);
        }
        return Math.abs(left - right) <= tolerance;
      };
      return (
        approx(fingerprint.durationSeconds, receivedDuration, 1e-3) &&
        approx(fingerprint.videoStartSeconds, receivedStart, 1e-3) &&
        approx(fingerprint.videoEndSeconds, receivedEnd, 1e-3) &&
        approx(fingerprint.playbackRate, receivedRate, 1e-3) &&
        fingerprint.final === (payload.final === true) &&
        fingerprint.wavSha256 === receivedWavSha256
      );
    };
    const sameSupersededChunk = (chunkSeq: number): boolean =>
      (session.supersededChunkFingerprints.get(chunkSeq) ?? []).some((fingerprint) =>
        sameAcceptedChunk(fingerprint)
      );
    if (chunkSeq !== null && !issuedCurrentEmptyFinal) {
      const chunkStore = this.audioChunkStore(ctx);
      const acceptedFingerprint = sameCaptureSession
        ? session.acceptedChunkFingerprints.get(chunkSeq)
        : undefined;
      const sameCurrentChunk = sameAcceptedChunk(acceptedFingerprint);
      const sameEarlierChunk = sameSupersededChunk(chunkSeq);
      const storedRow = chunkStore?.findAudioChunkBySeq(session.taskId, chunkSeq, captureSessionId);
      const storedAudioAbs = storedRow?.audioRelPath
        ? (() => {
            try {
              return ctx.store.resolveAsset(storedRow.audioRelPath);
            } catch {
              return '';
            }
          })()
        : '';
      const storedAudioSha256 = (() => {
        if (!storedAudioAbs) return null;
        try {
          return fs.existsSync(storedAudioAbs)
            ? crypto.createHash('sha256').update(fs.readFileSync(storedAudioAbs)).digest('hex')
            : null;
        } catch {
          return null;
        }
      })();
      const storedRowMatches = Boolean(
        storedRow &&
        (storedRow.startSec === null ||
          !Number.isFinite(receivedStart) ||
          Math.abs(storedRow.startSec - receivedStart) <= 1e-3) &&
        (storedRow.endSec === null ||
          !Number.isFinite(receivedEnd) ||
          Math.abs(storedRow.endSec - receivedEnd) <= 1e-3) &&
        Math.abs(storedRow.playbackRate - receivedRate) <= 1e-3 &&
        (storedAudioSha256 === null ||
          receivedWavSha256 === null ||
          storedAudioSha256 === receivedWavSha256)
      );
      // Astra #02-08: a reused seq with DIFFERENT content is a new renderer
      // generation. Immediately void the old tail-confirmation window before
      // the new chunk is persisted, so it can never be confirmed as the old
      // tail. The exact replay of a previously accepted chunk stays idempotent.
      if (
        sameCaptureSession &&
        !session.stopped &&
        !sameCurrentChunk &&
        !sameEarlierChunk &&
        (storedRow
          ? !storedRowMatches
          : session.seenChunkSeq.has(chunkSeq) && session.rendererReloadedAt !== null)
      ) {
        this.invalidateRendererConfirmationWindow(session);
      }
      const alreadyStored = sameCaptureSession
        ? (session.seenChunkSeq.has(chunkSeq) && (payload.final !== true || sameCurrentChunk)) ||
          Boolean(storedRow && !storedRowMatches)
        : Boolean(storedRow);
      if (alreadyStored && (sameCurrentChunk || (storedRow && storedRowMatches))) {
        // P0-2/R2: a repeated flush ack for the same chunk is acknowledged, never re-ingested.
        return {
          ok: true,
          persisted: true,
          segments: 0,
          audioSeconds: session.audioSeconds,
          ...sessionEcho
        };
      }
      if (sameEarlierChunk) {
        // Exact replay from a superseded generation: idempotent ACK, but it
        // must not touch the new generation's open confirmation window.
        return {
          ok: true,
          persisted: true,
          segments: 0,
          audioSeconds: session.audioSeconds,
          ...sessionEcho
        };
      }
    }
    if (
      session.tailWindowOpen &&
      typeof session.tailWindowDeadlineAt === 'number' &&
      Date.now() > session.tailWindowDeadlineAt
    ) {
      session.tailWindowOpen = false;
      session.tailWindowDeadlineAt = null;
      session.audioClosed = true;
      session.receptionClosed = true;
      this.notifyReception(session);
    }
    const hasPayloadQuarantineEpoch = payload.quarantineEpoch !== undefined;
    const payloadQuarantineEpoch =
      typeof payload.quarantineEpoch === 'number' &&
      Number.isInteger(payload.quarantineEpoch) &&
      payload.quarantineEpoch >= 0
        ? payload.quarantineEpoch
        : undefined;
    const sessionQuarantineEpoch = session.audioQuarantineEpoch ?? 0;
    const isEmptyQuarantineClosure =
      payload.final === true &&
      (payload.splitReason === 'stop' ||
        payload.splitReason === 'lesson_switch' ||
        payload.splitReason === 'media_switch') &&
      (!receivedWav ||
        receivedWav.length < 128 ||
        !Number.isFinite(receivedDuration) ||
        receivedDuration < 0.5);
    if (!isEmptyQuarantineClosure && hasPayloadQuarantineEpoch && payloadQuarantineEpoch === undefined) {
      return {
        ok: false,
        persisted: false,
        ...sessionEcho,
        error: '检测到无效的隔离代次值（必须为非负整数），已拒绝混入当前任务'
      };
    }
    if (session.audioQuarantined === true) {
      if (!isEmptyQuarantineClosure) {
        return {
          ok: false,
          persisted: false,
          ...sessionEcho,
          error: '检测到媒体身份冲突或待确认边界，已暂时冻结音频写入'
        };
      }
    }
    // Astra Final P1-1: for foreground audio-bearing packets, require an EXACT
    // match against the current session's server-issued quarantine epoch so
    // stale or cross-session epoch values can never bypass isolation.
    const hasAudioBytes =
      receivedWav !== null &&
      receivedWav.length >= 128 &&
      Number.isFinite(receivedDuration) &&
      receivedDuration >= 0.5;
    const isForegroundAudioPacket =
      session.isBackground !== true && !isEmptyQuarantineClosure && hasAudioBytes;
    if (
      !isEmptyQuarantineClosure &&
      ((payloadQuarantineEpoch !== undefined &&
        payloadQuarantineEpoch !== sessionQuarantineEpoch) ||
        (isForegroundAudioPacket &&
          sessionQuarantineEpoch > 0 &&
          payloadQuarantineEpoch === undefined))
    ) {
      return {
        ok: false,
        persisted: false,
        ...sessionEcho,
        error: '检测到跨隔离区间或代次不匹配的迟到音频分片，已拒绝混入当前任务'
      };
    }
    if (session.writesFrozen === true && payload.final !== true) {
      // P1-05: allow draining a pre-freeze queued tail packet ONLY when it matches
      // this exact capture session, renderer generation, quarantine epoch, open
      // bounded drain deadline, non-duplicate chunkSeq, and cutoff anchor.
      const withinDrainWindow =
        typeof session.frozenTailDeadlineAt === 'number' &&
        Date.now() <= session.frozenTailDeadlineAt;
      const validPreFreezeSeq =
        chunkSeq !== null && chunkSeq > 0 && !session.seenChunkSeq.has(chunkSeq);
      const validCutoffAnchor =
        typeof session.frozenCutoffAnchorSeconds === 'number' &&
        Number.isFinite(receivedEnd) &&
        receivedEnd <= session.frozenCutoffAnchorSeconds + 0.5;
      const canDrainPreFreezeTail =
        sameCaptureSession &&
        !session.finalChunkReceived &&
        !session.audioClosed &&
        !session.receptionClosed &&
        session.rendererReloadedAt === null &&
        withinDrainWindow &&
        validPreFreezeSeq &&
        validCutoffAnchor;
      if (!canDrainPreFreezeTail) {
        return {
          ok: false,
          persisted: false,
          ...sessionEcho,
          error: '会话正在收尾封口，已拒绝新音频分片写入'
        };
      }
    }
    if (session.audioClosed || session.receptionClosed) {
      // R6 P1-2: the same session can legitimately send a second final (the
      // renderer's own lesson-switch flush followed by the main-requested
      // flush). Once a final was accepted for that session, a later final is an
      // idempotent closure ACK ONLY when it is an empty flush ack. A non-empty
      // final with fresh audio after reload must never be confirmed as the old
      // tail; it is rejected instead of silently dropped-and-ACKed.
      const emptyClosureAck =
        !isShortNonSilentBgFinal &&
        (!receivedWav ||
          receivedWav.length < 128 ||
          !Number.isFinite(receivedDuration) ||
          receivedDuration < 0.5);
      if (
        payload.final === true &&
        sameCaptureSession &&
        !session.audioClosed &&
        session.finalChunkReceived &&
        emptyClosureAck
      ) {
        if (payloadFlushRequestId) {
          session.pendingFinalFlushIds.delete(payloadFlushRequestId);
          session.acceptedFinalFlushIds.add(payloadFlushRequestId);
        }
        return {
          ok: true,
          persisted: true,
          segments: 0,
          audioSeconds: session.audioSeconds,
          ...sessionEcho
        };
      }
      return {
        ok: false,
        ...sessionEcho,
        error: '自动蒸馏已结束，音频分片未接收'
      };
    }
    const wav = receivedWav;
    const durationSeconds = Number(payload.durationSeconds);
    if (
      payload.final === true &&
      !isShortNonSilentBgFinal &&
      (!wav || wav.length < 128 || !Number.isFinite(durationSeconds) || durationSeconds < 0.5)
    ) {
      if (session.rendererReloadedAt !== null) {
        const pendingGeneration = payloadFlushRequestId
          ? session.pendingFinalFlushIds.get(payloadFlushRequestId)
          : undefined;
        const explicitGeneration = rendererGenerationOfPayload(payload);
        const provenCurrentGeneration =
          (pendingGeneration !== undefined && pendingGeneration === session.rendererGeneration) ||
          (explicitGeneration !== null && explicitGeneration === session.rendererGeneration);
        if (!provenCurrentGeneration) {
          // The old generation's tail never reached us before the reload; it
          // must not be allowed to seal the new generation's window. Only a
          // flush request registered for the current generation (or an
          // explicit current-generation marker) may open the new window.
          return {
            ok: false,
            persisted: false,
            ...sessionEcho,
            error: '渲染器已重载，旧代次空尾包不能封口新的采集窗口'
          };
        }
        session.rendererReloadedAt = null;
        session.finalChunkReceived = false;
        session.receptionClosed = false;
        session.acceptedFinalFlushIds.clear();
      }
      // Astra #06 P1-10: empty, revisit, and normal final tails share the same
      // closure/flush-ACK/suspend state transition.
      this.sealFinalTailChunk(session, payload, {
        payloadFlushRequestId,
        chunkSeq,
        sameCaptureSession,
        fingerprint: {
          videoStartSeconds: Number.isFinite(receivedStart) ? receivedStart : Number.NaN,
          videoEndSeconds: Number.isFinite(receivedEnd) ? receivedEnd : Number.NaN,
          durationSeconds: Number.isFinite(receivedDuration) ? receivedDuration : 0,
          playbackRate: clampPlaybackRate(payload.playbackRate ?? 1),
          wavSha256: null
        }
      });
      return {
        ok: true,
        segments: 0,
        audioSeconds: session.audioSeconds,
        ...sessionEcho
      };
    }
    if (!wav || (isShortNonSilentBgFinal ? wav.length <= 44 : wav.length < 128)) {
      return {
        ok: false,
        ...sessionEcho,
        error: isShortNonSilentBgFinal
          ? '音频分片无效：WAV 数据不能为空'
          : '音频分片无效：WAV 数据至少需要 128 字节'
      };
    }
    if (
      !Number.isFinite(durationSeconds) ||
      (isShortNonSilentBgFinal ? durationSeconds <= 0 : durationSeconds < 0.5)
    ) {
      return {
        ok: false,
        ...sessionEcho,
        error: isShortNonSilentBgFinal
          ? '音频分片无效：durationSeconds 必须 > 0'
          : '音频分片无效：durationSeconds 必须 ≥ 0.5'
      };
    }
    const windowEndRaw = Number(payload.windowEndSeconds);
    const windowEndSeconds = Number.isFinite(windowEndRaw)
      ? Math.max(0, windowEndRaw)
      : durationSeconds;
    const playbackRate = clampPlaybackRate(payload.playbackRate ?? 1);
    const videoEndSeconds =
      typeof payload.videoEndSeconds === 'number' && Number.isFinite(payload.videoEndSeconds)
        ? Math.max(0, payload.videoEndSeconds)
        : windowEndSeconds;
    const videoStartSeconds =
      typeof payload.videoStartSeconds === 'number' && Number.isFinite(payload.videoStartSeconds)
        ? Math.max(0, Math.min(payload.videoStartSeconds, videoEndSeconds))
        : Math.max(0, round2(videoEndSeconds - durationSeconds * playbackRate));
    const videoSpanSeconds = Math.max(
      round2(videoEndSeconds - videoStartSeconds),
      round2(durationSeconds * playbackRate)
    );
    if (
      session.contentProfile === 'audio_only' &&
      (session.lastDurationSeconds === null || videoEndSeconds > session.lastDurationSeconds)
    ) {
      // Pure-audio sessions have no frame metadata; track the observed player
      // position as an independent lower-bound duration instead of relying on
      // screenshot writes.
      session.lastDurationSeconds = Math.max(
        session.lastDurationSeconds ?? 0,
        round2(videoEndSeconds)
      );
    }
    if (session.rendererReloadedAt !== null) {
      // Astra #02-08: new audio that arrives after an in-place renderer reload
      // starts a fresh tail-confirmation window on this same session. A stale
      // final ACK can never satisfy the new flush waiter.
      session.rendererReloadedAt = null;
      session.finalChunkReceived = false;
      session.receptionClosed = false;
      session.acceptedFinalFlushIds.clear();
    }
    const revisit = shouldSkipRevisitAudio(
      videoStartSeconds,
      videoEndSeconds,
      session.coveredAudioRanges
    );
    if (revisit.skip) {
      session.skippedAudioRevisits += 1;
      if (payload.final === true) {
        this.sealFinalTailChunk(session, payload, {
          payloadFlushRequestId,
          chunkSeq,
          sameCaptureSession,
          fingerprint: {
            videoStartSeconds,
            videoEndSeconds,
            durationSeconds,
            playbackRate,
            wavSha256: wavSha256Of(wav)
          }
        });
      }
      this.patchSessionTask(ctx, session, {
        coverageNote: this.describeAutoCapture(session)
      });
      return {
        ok: true,
        skippedRevisit: true,
        segments: 0,
        audioSeconds: session.audioSeconds,
        ...sessionEcho
      };
    }
    const liveTask = ctx.tasks.getTask(session.taskId);
    if (!liveTask || liveTask.status === 'cancelled') {
      return {
        ok: false,
        ...sessionEcho,
        error: '任务已取消，音频分片未写入'
      };
    }

    if (session.preSample) {
      const chunks = session.preSampleAudioChunks ?? [];
      session.preSampleAudioChunks = chunks;
      const maxPreSampleBytes = 4 * 1024 * 1024;
      const nextBytes = (session.preSampleAudioBytes ?? 0) + wav.length;
      if (nextBytes <= maxPreSampleBytes) {
        chunks.push({
          wav: Buffer.from(wav),
          startSeconds: videoStartSeconds,
          endSeconds: videoEndSeconds,
          durationSeconds,
          chunkSeq
        });
        session.preSampleAudioBytes = nextBytes;
      }
      session.preSampleAudioSeconds = round2((session.preSampleAudioSeconds ?? 0) + durationSeconds);
      session.preSampleCapturedSeconds = Math.max(
        session.preSampleCapturedSeconds ?? 0,
        videoEndSeconds
      );
      if (chunkSeq !== null && sameCaptureSession) {
        session.seenChunkSeq.add(chunkSeq);
        session.acceptedChunkFingerprints.set(chunkSeq, {
          videoStartSeconds,
          videoEndSeconds,
          durationSeconds,
          playbackRate,
          wavSha256: wavSha256Of(wav),
          final: payload.final === true
        });
      }
      session.lastChunkAt = Date.now();
      session.coveredAudioRanges = mergeTimeRanges([
        ...session.coveredAudioRanges,
        [videoStartSeconds, videoEndSeconds]
      ]);
      if (payload.final === true) {
        this.sealFinalTailChunk(session, payload, {
          payloadFlushRequestId,
          chunkSeq: null,
          sameCaptureSession
        });
      }
      const targetSec = session.preSampleTargetSeconds ?? resolvePreSampleWindow(session.observedDurationSeconds).targetSeconds;
      if (videoEndSeconds >= targetSec && !session.preSampleFinalized && !session.preSampleFinalizePromise) {
        this.triggerPreSampleBoundary(session, 'pre_sample_target', videoEndSeconds);
      }
      return {
        ok: true,
        persisted: true,
        segments: 0,
        audioSeconds: session.preSampleAudioSeconds,
        ...sessionEcho
      };
    }

    // --- R2 fast path: persist WAV / card / ownership row, then ACK immediately ---
    const persisted = this.persistAudioChunkFast(ctx, session, {
      wav,
      durationSeconds,
      videoStartSeconds,
      videoEndSeconds,
      videoSpanSeconds,
      playbackRate,
      chunkSeq,
      captureSessionId
    });
    if (!persisted.ok) {
      return {
        ok: false,
        persisted: false,
        ...sessionEcho,
        error: persisted.error
      };
    }

    if (chunkSeq !== null && sameCaptureSession) {
      session.seenChunkSeq.add(chunkSeq);
      session.acceptedChunkFingerprints.set(chunkSeq, {
        videoStartSeconds,
        videoEndSeconds,
        durationSeconds,
        playbackRate,
        wavSha256: wavSha256Of(wav),
        final: payload.final === true
      });
    }
    session.lastChunkAt = Date.now();
    session.audioChunkCount += 1;
    session.audioChunks += 1;
    session.audioSeconds = round2(session.audioSeconds + durationSeconds);
    session.coveredAudioRanges = mergeTimeRanges([
      ...session.coveredAudioRanges,
      [videoStartSeconds, videoEndSeconds]
    ]);
    if (payload.final === true) {
      this.sealFinalTailChunk(session, payload, {
        payloadFlushRequestId,
        chunkSeq: null,
        sameCaptureSession
      });
    }

    const chunk: PendingAudioChunk = {
      key:
        chunkSeq !== null
          ? `seq:${captureSessionId}:${chunkSeq}`
          : `chunk:${crypto.randomBytes(4).toString('hex')}`,
      chunkSeq,
      wav,
      durationSeconds,
      windowEndSeconds,
      videoStartSeconds,
      videoEndSeconds,
      videoSpanSeconds,
      playbackRate,
      splitReason: payload.splitReason,
      cardId: persisted.cardId,
      audioRelative: persisted.audioRelative,
      chunkRowId: persisted.chunkRowId,
      transcribed: false,
      transcribedSegments: 0,
      asrFailed: false,
      completion: Promise.resolve(),
      resolveCompletion: () => undefined
    };
    if (session.asrMode === 'offline') {
      session.pendingAudioChunks += 1;
      this.patchSessionTask(
        ctx,
        session,
        this.captureProgressPatch(session, session.finalized || session.stopped)
      );
    } else {
      session.audioPending += 1;
      session.pendingChunks.set(chunk.key, chunk);
      const job = session.audioQueue
        .then(() => this.processPersistedAudioChunk(ctx, session, chunk))
        .catch((error: unknown) => {
          ctx.log('video-distill-audio-chunk-error', {
            taskId: session.taskId,
            cardId: chunk.cardId,
            message: errorMessage(error)
          });
        })
        .finally(() => {
          session.pendingChunks.delete(chunk.key);
          session.inFlightChunks.delete(chunk);
          session.audioPending = Math.max(0, session.audioPending - 1);
          chunk.resolveCompletion();
        });
      session.audioQueue = job.then(
        () => undefined,
        () => undefined
      );
      this.patchSessionTask(
        ctx,
        session,
        this.captureProgressPatch(session, session.finalized || session.stopped)
      );
      // Opportunistic single event-loop turn: an instant in-memory transcriber
      // settles within it (reporting real counts), while slow ASR never blocks.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    // 定向补录：每次音频入块都检查真实录音窗口是否已连续覆盖到 gapEnd + 2。
    if (session.backfillTarget) {
      this.observeBackfillAudioRange(ctx, session, videoStartSeconds, videoEndSeconds);
    }

    ctx.events.emit('cards:changed', { day: session.day });
    return {
      ok: true,
      persisted: true,
      cardId: chunk.cardId,
      segments: chunk.transcribed ? chunk.transcribedSegments : 0,
      audioSeconds: session.audioSeconds,
      ...sessionEcho
    };
  }

  /**
   * P1-2/R6: exact capture-session lookup across the active session, the
   * finalizing session and the last tracked session for this task. Returns
   * null when the id belongs to a session that is no longer registered.
   */
  private findCaptureSessionById(
    taskId: string,
    captureSessionId: string
  ): AutoCaptureSession | null {
    const bg = this.backgroundSessions.get(captureSessionId);
    if (bg && bg.taskId === taskId) return bg;
    if (
      this.session &&
      this.session.taskId === taskId &&
      this.session.captureSessionId === captureSessionId
    ) {
      return this.session;
    }
    const finalizing = this.finalizingSessions.get(taskId);
    if (finalizing && finalizing.captureSessionId === captureSessionId) return finalizing;
    const tracked = this.sessionsByTask.get(taskId);
    if (tracked && tracked.captureSessionId === captureSessionId) return tracked;
    return null;
  }

  /**
   * Astra #02-08: an in-place renderer reload (or crash recovery) voids the
   * previous tail flush window for the active session. The next audio chunk
   * opens a NEW confirmation window; a stale final ACK cannot close it.
   */
  noteRendererReloaded(): number {
    const session = this.session;
    if (!session || session.stopped || session.audioClosed) return 0;
    this.invalidateRendererConfirmationWindow(session);
    return 1;
  }

  /**
   * Astra #06 P1-10: bind an issued flush request to the current renderer
   * generation. If the renderer reloads before the tail arrives, the pending
   * id moves to `staleFinalFlushIds` and a late replay can never seal the new
   * capture window.
   */
  registerRendererAudioFlush(input: {
    taskId?: string;
    captureSessionId?: string;
    flushRequestId?: string;
  }): boolean {
    if (!input || typeof input !== 'object') return false;
    const taskId = nonEmpty(input.taskId);
    const captureSessionId = nonEmpty(input.captureSessionId);
    const flushRequestId = nonEmpty(input.flushRequestId);
    if (!taskId || !flushRequestId) return false;
    const session = captureSessionId
      ? this.findCaptureSessionById(taskId, captureSessionId)
      : this.session && this.session.taskId === taskId
        ? this.session
        : (this.finalizingSessions.get(taskId) ?? this.sessionsByTask.get(taskId) ?? null);
    if (!session || session.stopped || session.audioClosed) return false;
    if (session.staleFinalFlushIds.has(flushRequestId)) return false;
    session.pendingFinalFlushIds.set(flushRequestId, session.rendererGeneration);
    return true;
  }

  /**
   * Astra #02-09: B03 pause for a task bound to another lesson. When
   * auto-finalize is disabled the session stays alive but suspended; returning
   * to the task's own lesson resumes it instead of reporting it ended.
   */
  suspendSessionForLessonSwitch(taskId: string): boolean {
    const id = nonEmpty(taskId);
    if (!id) return false;
    const session =
      this.session && this.session.taskId === id
        ? this.session
        : (this.sessionsByTask.get(id) ?? this.finalizingSessions.get(id) ?? null);
    if (!session || session.stopped || session.audioClosed || session.finalized) return false;
    session.suspendedForLessonSwitch = true;
    session.suspendedAt = Date.now();
    return true;
  }

  /** Binds late-arriving same-media title/author metadata without sealing. */
  bindActiveSessionMedia(media: {
    mediaKey?: string | null;
    videoId?: string | null;
    src?: string | null;
    title?: string | null;
    author?: string | null;
    singleVideoUrl?: string | null;
    durationSeconds?: number | null;
    pageUrl?: string | null;
    titleVerified?: boolean;
    titleOwnerId?: string | null;
    identityConflict?: boolean;
  }): boolean {
    const ctx = this.ctx;
    const session = this.session;
    if (!ctx || !session || session.stopped) return false;
    const incomingKey = nonEmpty(media.mediaKey);
    let changed = false;
    if (session.mediaKey && incomingKey && session.mediaKey !== incomingKey) {
      const incomingVideoId = nonEmpty(media.videoId);
      const incomingSrc = nonEmpty(media.src);
      const samePlatform = session.mediaKey.split(':')[0] === incomingKey.split(':')[0];
      const sameSource = !session.mediaSrc || !incomingSrc || session.mediaSrc === incomingSrc;
      if (samePlatform && !session.videoId && incomingVideoId && sameSource) {
        session.mediaKey = incomingKey;
        session.videoId = incomingVideoId;
        session.mediaSrc = incomingSrc || session.mediaSrc;
        changed = true;
      } else {
        return false;
      }
    } else if (!session.mediaKey && incomingKey) {
      session.mediaKey = incomingKey;
      changed = true;
    }
    if (media.identityConflict === false && session.boundaryQuarantined) {
      session.boundaryQuarantined = false;
      session.boundaryQuarantineReason = null;
      session.audioQuarantined = false;
      session.mediaIdentityConflict = false;
      changed = true;
    } else if (
      media.identityConflict === undefined &&
      session.boundaryQuarantined &&
      session.boundaryQuarantineReason === 'src_duration_jump' &&
      (!session.mediaKey || !incomingKey || session.mediaKey === incomingKey)
    ) {
      session.boundaryQuarantined = false;
      session.boundaryQuarantineReason = null;
      session.audioQuarantined = false;
      session.mediaIdentityConflict = false;
      changed = true;
    }
    const titleBlocked = media.titleVerified === false || media.identityConflict === true;
    if (media.identityConflict === true) {
      // P1-02: quarantine frame/audio writes while DOM identity conflicts with page URL.
      session.boundaryQuarantined = true;
      session.boundaryQuarantineReason = 'identity_conflict';
      if (session.audioQuarantined !== true) {
        session.audioQuarantineEpoch = (session.audioQuarantineEpoch ?? 0) + 1;
      }
      session.audioQuarantined = true;
      if (session.mediaIdentityConflict !== true) {
        session.mediaIdentityConflict = true;
        changed = true;
      }
      if (session.mediaTitleVerified !== false) {
        session.mediaTitleVerified = false;
        changed = true;
      }
      return changed;
    } else if (media.titleVerified === false) {
      if (session.mediaTitleVerified !== false) {
        session.mediaTitleVerified = false;
        changed = true;
      }
      if (media.identityConflict === false && session.mediaIdentityConflict !== false) {
        session.mediaIdentityConflict = false;
        changed = true;
      }
    } else if (media.titleVerified === true) {
      if (session.mediaTitleVerified !== true) {
        session.mediaTitleVerified = true;
        changed = true;
      }
      if (media.identityConflict === false && session.mediaIdentityConflict !== false) {
        session.mediaIdentityConflict = false;
        changed = true;
      }
      const ownerId = nonEmpty(media.titleOwnerId);
      if (ownerId && ownerId !== session.mediaTitleOwnerId) {
        session.mediaTitleOwnerId = ownerId;
        changed = true;
      }
    }
    const title = titleBlocked ? null : normalizeMediaTitle(media.title);
    if (title && title !== session.mediaTitle) {
      session.mediaTitle = title;
      if (
        !session.title ||
        isGenericPlatformTitle(session.title) ||
        session.title === 'Web 自动蒸馏'
      ) {
        session.title = title;
      }
      if (
        !session.course ||
        isGenericPlatformTitle(session.course) ||
        session.course === 'Web 自动蒸馏'
      ) {
        session.course = title;
      }
      if (
        !session.lesson ||
        isGenericPlatformTitle(session.lesson) ||
        session.lesson === 'Web 自动蒸馏'
      ) {
        session.lesson = title;
      }
      changed = true;
    }
    const author = normalizeMediaTitle(media.author, 60);
    if (author && author !== session.mediaAuthor) {
      session.mediaAuthor = author;
      changed = true;
    }
    if (!session.videoId && nonEmpty(media.videoId)) {
      session.videoId = nonEmpty(media.videoId);
      changed = true;
    }
    if (!session.mediaSrc && nonEmpty(media.src)) {
      session.mediaSrc = nonEmpty(media.src);
      changed = true;
    }
    if (!session.singleVideoUrl && nonEmpty(media.singleVideoUrl)) {
      session.singleVideoUrl = nonEmpty(media.singleVideoUrl);
      changed = true;
    }
    if (!session.pageUrl && nonEmpty(media.pageUrl)) {
      session.pageUrl = nonEmpty(media.pageUrl);
      changed = true;
    }
    if (
      typeof media.durationSeconds === 'number' &&
      Number.isFinite(media.durationSeconds) &&
      media.durationSeconds > 0 &&
      (session.observedDurationSeconds === null ||
        media.durationSeconds >= session.observedDurationSeconds)
    ) {
      session.observedDurationSeconds = media.durationSeconds;
      session.lastDurationSeconds = media.durationSeconds;
      if (session.contentProfile) {
        session.effectiveMaxFrames = resolveEffectiveMaxFrames(
          session.contentProfile,
          media.durationSeconds
        );
      }
      this.syncFramePoolBudget(ctx, session);
      changed = true;
    }
    if (!changed) return true;
    this.patchSessionTask(ctx, session, {
      ...(session.mediaKey ? { mediaKey: session.mediaKey } : {}),
      title: session.title,
      course: session.course,
      lesson: session.lesson,
      durationSeconds: session.observedDurationSeconds ?? session.lastDurationSeconds,
      coverageNote: this.describeAutoCapture(session)
    });
    return true;
  }

  /** Resumes a session suspended because the user returned to its own media. */
  resumeSessionForLessonSwitch(taskId: string, mediaKey?: string | null): boolean {
    const id = nonEmpty(taskId);
    if (!id) return false;
    const session =
      this.session && this.session.taskId === id
        ? this.session
        : (this.sessionsByTask.get(id) ?? this.finalizingSessions.get(id) ?? null);
    if (!session || session.stopped || session.audioClosed || session.finalized) return false;
    const incomingKey = nonEmpty(mediaKey);
    if (session.mediaKey && incomingKey && session.mediaKey !== incomingKey) return false;
    session.suspendedForLessonSwitch = false;
    session.suspendedAt = null;
    session.awaitingMediaOwner = false;
    session.awaitingLessonOwner = false;
    session.pendingMediaSwitch = null;
    return true;
  }

  /**
   * N02: legacy tasks without `task_audio_chunks` rows may only fall back to
   * cards that explicitly carry `card.taskId === taskId`. Cards with no owning
   * task (foreground manual captures) are never scanned.
   */
  private listLegacyTaskCards(ctx: PluginKernelContext, taskId: string): CardWithMeta[] {
    const lister = ctx.store.listCardsByTaskId;
    if (typeof lister === 'function') {
      try {
        const records = lister.call(ctx.store, taskId);
        return records
          .map((record) => ctx.store.readCardWithMeta(record.id))
          .filter((card): card is CardWithMeta => Boolean(card));
      } catch {
        // Fall through to the strict in-memory filter.
      }
    }
    return ctx.store.listAllWithMeta().filter((card) => card.taskId === taskId);
  }

  /**
   * A05/A09: after a chunk is transcribed, re-merge every `ok` chunk of the
   * owning card in chunk_index order (deduping chunk boundaries) and write it
   * to the card transcript.
   */
  private writeMergedChunkTranscript(
    ctx: PluginKernelContext,
    task: DistillTask,
    row: TaskAudioChunkRecord,
    chunkStore: TaskAudioChunkStoreLike | null,
    transcriptSource: string,
    fallbackAudioDurationSeconds: number | null = null,
    transcriptTimeBase?: 'window_relative' | 'course_absolute'
  ): void {
    if (!row.cardId) return;
    const card = ctx.store.readCardWithMeta(row.cardId);
    if (!card) return;
    if (card.taskId && card.taskId !== task.id) return;
    if (row.source === 'local-video-split' && chunkStore) {
      const okRows = chunkStore
        .listAudioChunks(task.id, { statuses: ['ok'] })
        .filter((item) => item.cardId === card.id);
      const merged = mergeChunkTranscripts(
        okRows.map((okRow) => ({
          index: okRow.chunkIndex,
          startSec: okRow.startSec,
          endSec: okRow.endSec,
          segments: okRow.segments
        }))
      );
      ctx.store.setTranscript(card.day, card.id, merged, card.audio, {
        audioWindowStart: card.audio ? (card.audioWindowStart ?? 0) : null,
        audioDurationSeconds: card.audioDurationSeconds,
        transcriptSource,
        transcriptTimeBase: 'course_absolute'
      });
      const allCardRows = chunkStore
        .listAudioChunks(task.id)
        .filter((item) => item.cardId === card.id);
      const hasIncomplete = allCardRows.some(
        (item) => item.status === 'failed' || item.status === 'pending'
      );
      try {
        ctx.store.setTranscriptStatus?.(
          card.day,
          card.id,
          hasIncomplete ? 'failed' : 'ok',
          hasIncomplete ? (card.transcriptError ?? '部分音频分块转写未完成') : null
        );
      } catch {
        // best effort
      }
      return;
    }
    // Astra R1/R2 P1-2: preserve real wall-clock audioDurationSeconds for extension
    // recordings rather than overwriting it with a 2x video timeline span.
    const meta = this.readAudioChunkMeta(ctx, card.audio ?? row.audioRelPath);
    const preservedAudioDuration =
      row.source === 'extension-audio'
        ? (positiveNumber(meta?.rawDurationSeconds) ??
          positiveNumber(card.audioDurationSeconds) ??
          (fallbackAudioDurationSeconds !== null && fallbackAudioDurationSeconds > 0
            ? round2(fallbackAudioDurationSeconds)
            : null))
        : row.startSec !== null && row.endSec !== null
          ? round2(Math.max(0, row.endSec - row.startSec))
          : (card.audioDurationSeconds ??
            (fallbackAudioDurationSeconds !== null && fallbackAudioDurationSeconds > 0
              ? round2(fallbackAudioDurationSeconds)
              : null));
    ctx.store.setTranscript(card.day, card.id, row.segments, card.audio ?? row.audioRelPath, {
      audioWindowStart:
        transcriptTimeBase === 'course_absolute'
          ? null
          : (row.startSec ?? card.audioWindowStart ?? 0),
      audioDurationSeconds: preservedAudioDuration,
      transcriptSource,
      ...(transcriptTimeBase ? { transcriptTimeBase } : {})
    });
  }

  /**
   * A05/A09: materialize the audio file to transcribe for a retried chunk. A
   * failed ffmpeg cut stores the full source WAV path plus exact
   * [startSec, endSec]; a missing slice can also be re-cut from the owning
   * card's source WAV. Returns the slice written for this attempt.
   */
  private async materializeRetryChunkAudio(
    ctx: PluginKernelContext,
    task: DistillTask,
    row: TaskAudioChunkRecord,
    chunkStore: TaskAudioChunkStoreLike | null
  ): Promise<{ ok: true; audioAbs: string } | { ok: false; error: string }> {
    const audioRel = row.audioRelPath.trim();
    let audioAbs: string | null = null;
    if (audioRel) {
      const candidate = ctx.store.resolveAsset(audioRel);
      if (fs.existsSync(candidate)) audioAbs = candidate;
    }
    if (row.source === 'local-video-split') {
      const card = row.cardId ? ctx.store.readCardWithMeta(row.cardId) : null;
      const sourceRel = card?.audio?.trim() ?? '';
      const sourceAbs = sourceRel ? ctx.store.resolveAsset(sourceRel) : '';
      const startSec = row.startSec;
      const endSec = row.endSec;
      const hasNumericBounds =
        typeof startSec === 'number' &&
        typeof endSec === 'number' &&
        Number.isFinite(startSec) &&
        Number.isFinite(endSec);
      const rawSpanSec = hasNumericBounds ? (endSec as number) - (startSec as number) : 0;
      const requestedMs =
        hasNumericBounds && Number.isFinite(rawSpanSec) ? Math.round(rawSpanSec * 1000) : 0;
      const hasExactSpan = hasNumericBounds && Number.isFinite(rawSpanSec) && requestedMs > 10;
      const sliceDuration = audioAbs ? wavDurationSeconds(audioAbs) : null;
      const rowMeta = audioRel ? this.readAudioChunkMeta(ctx, audioRel) : null;
      const isNamedFullSource = isFullSourceWavRel(audioRel) || rowMeta?.fullSource === true;
      const spanSec = hasExactSpan ? rawSpanSec : 0;
      const tolerance = spanSec < 5 ? 0.2 : 0.5;
      const sliceMatchesSpan =
        hasExactSpan && sliceDuration !== null && Math.abs(sliceDuration - spanSec) <= tolerance;
      const sliceExceedsSpan =
        hasExactSpan && sliceDuration !== null && sliceDuration > spanSec + tolerance;
      const pointsAtSource = Boolean(sourceRel && (!audioRel || audioRel === sourceRel));
      // Issue #26 (Astra R2 P1-1): never return an explicit full-source WAV or
      // a file significantly longer than the chunk span directly — even when
      // the interval is <= 10ms, zero, inverted, or missing.
      const rawSpanTolerance = rawSpanSec > 0 && rawSpanSec < 5 ? 0.2 : 0.5;
      const fileExceedsRawSpan =
        sliceDuration !== null &&
        hasNumericBounds &&
        sliceDuration > Math.max(0, rawSpanSec) + rawSpanTolerance;
      if (!hasExactSpan && (isNamedFullSource || fileExceedsRawSpan)) {
        return {
          ok: false,
          error: '音频分块区间无效或过短，禁止使用整片源音频替代该子区间'
        };
      }
      const fullSourceMismatch =
        hasExactSpan && isNamedFullSource && ((startSec as number) > 0.05 || !sliceMatchesSpan);
      const mustRecut =
        hasExactSpan &&
        (audioAbs === null ||
          fullSourceMismatch ||
          sliceExceedsSpan ||
          (pointsAtSource && !sliceMatchesSpan));
      if (mustRecut) {
        type CutCandidate =
          | { kind: 'wav'; abs: string; baseOffset: number; duration: number | null }
          | { kind: 'video'; abs: string; baseOffset: number; duration: number | null };
        const candidates: CutCandidate[] = [];
        const addCandidate = (candidate: CutCandidate): void => {
          if (candidates.some((item) => item.kind === candidate.kind && item.abs === candidate.abs)) {
            return;
          }
          candidates.push(candidate);
        };
        const sourceDuration = sourceAbs && fs.existsSync(sourceAbs) ? wavDurationSeconds(sourceAbs) : null;
        const cardWindowStart =
          typeof card?.audioWindowStart === 'number' &&
          Number.isFinite(card.audioWindowStart) &&
          card.audioWindowStart >= 0
            ? card.audioWindowStart
            : 0;
        // Prefer an explicit full-source WAV (or a distinct row WAV) only when
        // it actually covers the requested [0, endSec] span (or its duration is
        // unknown, in which case the post-cut check still validates full length).
        if (
          audioAbs &&
          ((isNamedFullSource &&
            (sliceDuration === null || sliceDuration >= (endSec as number) - tolerance)) ||
            (!pointsAtSource &&
              (rowMeta?.videoStartSeconds ?? 0) <= 0.05 &&
              sliceDuration !== null &&
              sliceDuration >= (endSec as number) - tolerance))
        ) {
          addCandidate({
            kind: 'wav',
            abs: audioAbs,
            baseOffset: 0,
            duration: sliceDuration
          });
        }
        // Card WAV may represent the whole source audio (offset 0, e.g. when saveCards()
        // stored wavBuffer directly on a card whose window starts after 0) or a
        // card-scoped sub-interval [cardWindowStart, cardWindowStart + cardSpanDuration].
        const cardSpanDuration =
          typeof card?.audioDurationSeconds === 'number' &&
          Number.isFinite(card.audioDurationSeconds) &&
          card.audioDurationSeconds > 0
            ? card.audioDurationSeconds
            : null;
        const cardAudioIsFullSource =
          sourceDuration !== null &&
          cardSpanDuration !== null &&
          cardWindowStart > 0.05 &&
          sourceDuration > cardSpanDuration + tolerance &&
          sourceDuration >= (endSec as number) - tolerance;
        const cardBaseOffset = cardAudioIsFullSource ? 0 : cardWindowStart;
        if (
          sourceAbs &&
          fs.existsSync(sourceAbs) &&
          sourceDuration !== null &&
          (startSec as number) >= cardBaseOffset - 0.05 &&
          (endSec as number) <= cardBaseOffset + sourceDuration + tolerance
        ) {
          addCandidate({
            kind: 'wav',
            abs: sourceAbs,
            baseOffset: cardBaseOffset,
            duration: sourceDuration
          });
        }
        if (task.localPath && fs.existsSync(task.localPath)) {
          addCandidate({
            kind: 'video',
            abs: task.localPath,
            baseOffset: 0,
            duration: positiveNumber(task.durationSeconds)
          });
        }
        const tmpRoot = path.join(ctx.store.root, 'tmp');
        fs.mkdirSync(tmpRoot, { recursive: true });
        const workDir = fs.mkdtempSync(path.join(tmpRoot, 'asr-recut-'));
        let recutReadyAbs: string | null = null;
        try {
          const recutAbs = path.join(
            workDir,
            `asr-chunk-${String(row.chunkIndex).padStart(3, '0')}.wav`
          );
          let cutOk = false;
          for (const candidate of candidates) {
            try {
              fs.rmSync(recutAbs, { force: true });
            } catch {
              // best effort
            }
            const relStart = Math.max(0, (startSec as number) - candidate.baseOffset);
            const relEnd = Math.max(relStart, (endSec as number) - candidate.baseOffset);
            if (relEnd <= relStart + 0.01) continue;
            try {
              if (candidate.kind === 'wav') {
                await cutAudioWavChunk(candidate.abs, recutAbs, relStart, relEnd);
              } else {
                await runCommand(
                  'ffmpeg',
                  [
                    '-hide_banner',
                    '-loglevel',
                    'error',
                    '-nostdin',
                    '-y',
                    '-ss',
                    String(relStart),
                    '-t',
                    String(Math.max(0.05, relEnd - relStart)),
                    '-i',
                    candidate.abs,
                    '-vn',
                    '-map',
                    '0:a:0',
                    '-ac',
                    '1',
                    '-ar',
                    '16000',
                    '-c:a',
                    'pcm_s16le',
                    recutAbs
                  ],
                  { timeoutMs: 45_000 }
                );
              }
            } catch {
              continue;
            }
            const requestedDuration = spanSec;
            const recutDuration =
              fs.existsSync(recutAbs) && fs.statSync(recutAbs).size > 44
                ? wavDurationSeconds(recutAbs)
                : null;
            // Issue #26 (Astra R2 P1-1): always validate against the requested
            // chunk span — never lower the bar for a truncated source file.
            if (
              recutDuration !== null &&
              recutDuration > 0.01 &&
              recutDuration <= requestedDuration + tolerance &&
              Math.abs(recutDuration - requestedDuration) <= tolerance
            ) {
              cutOk = true;
              break;
            }
          }
          if (cutOk) {
            const newRel = ctx.store.writeAudio(
              task.day,
              `${task.id}-asr-${String(row.chunkIndex).padStart(3, '0')}`,
              fs.readFileSync(recutAbs),
              'wav'
            );
            recutReadyAbs = ctx.store.resolveAsset(newRel);
            const wroteRecutMeta = writeAsrChunkWavMetaAtomic(recutReadyAbs, {
              taskId: task.id,
              cardId: row.cardId || '',
              playbackRate: 1,
              rawDurationSeconds: spanSec,
              videoStartSeconds: startSec as number,
              videoEndSeconds: endSec as number,
              normalized: true,
              asrProvider: parseAsrProvider(row.asrProvider) ?? undefined
            });
            if (!wroteRecutMeta) {
              try {
                fs.rmSync(recutReadyAbs, { force: true });
              } catch {
                // ignore
              }
              recutReadyAbs = null;
            } else {
              row = { ...row, audioRelPath: newRel };
              if (chunkStore) {
                try {
                  chunkStore.updateAudioChunk(row.id, { audioRelPath: newRel });
                } catch {
                  // The newly cut file still exists for this attempt.
                }
              }
            }
          }
        } finally {
          try {
            fs.rmSync(workDir, { recursive: true, force: true });
          } catch {
            // best effort temp cleanup
          }
        }
        if (!recutReadyAbs) {
          return {
            ok: false,
            error: '音频分块重切失败或时长不匹配，禁止使用整片源音频替代该子区间'
          };
        }
        audioAbs = recutReadyAbs;
      }
    }
    if (!audioAbs) {
      return {
        ok: false,
        error: audioRel ? `音频文件不存在：${audioRel}` : '缺少该音频分块的落盘文件，无法重试'
      };
    }
    return { ok: true, audioAbs };
  }

  /**
   * Item 248 historical recovery: for legacy tasks that never got
   * `task_audio_chunks` rows, safely and idempotently bind unowned extension
   * recording cards from the same day + canonical lesson URL (never stealing a
   * card or a chunk owned by another task), create their chunk rows and refresh
   * the task's audio counters without overwriting `coverageNote`.
   */
  recoverHistoricalExtensionAudio(targetTaskId?: string): number {
    const ctx = this.requireContext();
    if (!ctx) return 0;
    const chunkStore = this.audioChunkStore(ctx);
    if (!chunkStore) return 0;
    const taskStore = ctx.tasks as typeof ctx.tasks & {
      runInTransaction?: <T>(fn: () => T) => T;
      claimCardTaskIdInTransaction?: (cardId: string, taskId: string) => boolean;
      listAudioChunksByCardId?: (cardId: string) => TaskAudioChunkRecord[];
    };
    const claimStore = ctx.store as typeof ctx.store & {
      claimCardTaskId?: (cardId: string, taskId: string) => boolean;
    };
    let allCards: CardWithMeta[] = [];
    try {
      allCards = ctx.store.listAllWithMeta();
    } catch {
      return 0;
    }
    let tasks: DistillTask[] = [];
    try {
      const id = nonEmpty(targetTaskId);
      if (id) {
        const one = ctx.tasks.getTask(id);
        if (one) tasks = [one];
      } else {
        tasks = ctx.tasks.listTasks();
      }
    } catch {
      return 0;
    }
    let allActiveTasks: DistillTask[] = [];
    try {
      allActiveTasks = ctx.tasks
        .listTasks()
        .filter((candidate) => candidate.status !== 'cancelled');
    } catch {
      allActiveTasks = tasks.filter((candidate) => candidate.status !== 'cancelled');
    }
    let recovered = 0;
    for (const task of tasks) {
      if (task.status === 'cancelled') continue;
      if (!task.sourceUrl) continue;
      const sameLessonActiveTasks = allActiveTasks.filter(
        (other) =>
          other.day === task.day &&
          Boolean(other.sourceUrl) &&
          isSameLessonUrl(other.sourceUrl, task.sourceUrl)
      );
      let existingRows: TaskAudioChunkRecord[] = [];
      try {
        existingRows = chunkStore.listAudioChunks(task.id);
      } catch {
        existingRows = [];
      }
      if (existingRows.length > 0) continue;
      const memberIds = new Set(taskMemberCardIdsOf(task));
      const candidates: CardWithMeta[] = [];
      for (const card of allCards) {
        if (card.archived === true) continue;
        if (card.day !== task.day) continue;
        if (card.source !== 'extension') continue;
        if (!card.audio) continue;
        if (card.taskId && card.taskId !== task.id) continue;
        const ownedByTask = card.taskId === task.id || memberIds.has(card.id);
        if (!ownedByTask) {
          const sidecar = this.readAudioChunkMeta(ctx, card.audio);
          if (
            !isUnambiguousLegacyExtensionAudioCard(
              task,
              card,
              sidecar,
              sameLessonActiveTasks.length
            )
          ) {
            continue;
          }
        }
        const resolved = resolveStoreAudioRel(ctx, card.audio);
        if (!resolved?.exists) continue;
        let foreign = false;
        try {
          foreign = (taskStore.listAudioChunksByCardId?.(card.id) ?? []).some(
            (row) => row.taskId !== task.id
          );
        } catch {
          foreign = false;
        }
        if (foreign) continue;
        candidates.push(card);
      }
      if (candidates.length === 0) continue;
      const execute = (): DistillTask | null => {
        const accepted: CardWithMeta[] = [];
        let nextChunkIndex = 0;
        for (const card of candidates) {
          if (!card.taskId) {
            let claimed = true;
            if (typeof taskStore.claimCardTaskIdInTransaction === 'function') {
              claimed = taskStore.claimCardTaskIdInTransaction(card.id, task.id);
            } else if (typeof claimStore.claimCardTaskId === 'function') {
              claimed = claimStore.claimCardTaskId(card.id, task.id);
            } else if (typeof ctx.store.setCardTaskId === 'function') {
              ctx.store.setCardTaskId(card.day, card.id, task.id);
              claimed = true;
            }
            if (!claimed) {
              const fresh = ctx.store.readCardWithMeta(card.id);
              if (fresh?.taskId && fresh.taskId !== task.id) continue;
            }
          }
          const audioInfo = resolveStoreAudioRel(ctx, card.audio);
          if (!audioInfo) continue;
          this.persistLocalAsrPrivacyMarker(
            ctx,
            audioInfo.rel,
            task.asrProvider ?? this.resolveAsrProvider()
          );
          let existingForCard: TaskAudioChunkRecord | null = null;
          try {
            existingForCard =
              chunkStore.listAudioChunks(task.id).find((row) => row.cardId === card.id) ?? null;
          } catch {
            existingForCard = null;
          }
          if (!existingForCard) {
            const sidecar = this.readAudioChunkMeta(ctx, audioInfo.rel);
            const state = deriveCardChunkState(card);
            const wallDuration =
              positiveNumber(sidecar?.rawDurationSeconds) ??
              positiveNumber(card.audioDurationSeconds);
            const playbackRate = sidecar?.playbackRate ?? 1;
            const startSec =
              sidecar &&
              Number.isFinite(sidecar.videoStartSeconds) &&
              sidecar.videoStartSeconds >= 0
                ? roundTo2(sidecar.videoStartSeconds)
                : typeof card.audioWindowStart === 'number' &&
                    Number.isFinite(card.audioWindowStart) &&
                    card.audioWindowStart >= 0
                  ? roundTo2(card.audioWindowStart)
                  : typeof card.anchorSeconds === 'number' &&
                      Number.isFinite(card.anchorSeconds) &&
                      card.anchorSeconds >= 0
                    ? roundTo2(card.anchorSeconds)
                    : null;
            const endSec =
              sidecar &&
              Number.isFinite(sidecar.videoEndSeconds) &&
              startSec !== null &&
              sidecar.videoEndSeconds > startSec
                ? roundTo2(sidecar.videoEndSeconds)
                : startSec !== null && wallDuration !== null
                  ? roundTo2(startSec + wallDuration * playbackRate)
                  : null;
            chunkStore.recordAudioChunk({
              taskId: task.id,
              cardId: card.id,
              chunkIndex: nextChunkIndex,
              chunkSeq: null,
              captureSessionId: sidecar?.sessionId || task.sessionId || '',
              audioRelPath: audioInfo.rel,
              startSec,
              endSec,
              playbackRate,
              asrProvider: task.asrProvider ?? this.resolveAsrProvider(),
              status: state.status,
              segments: state.segments,
              error: state.error,
              source: 'extension-audio'
            });
            nextChunkIndex += 1;
          }
          accepted.push(card);
        }
        if (accepted.length === 0) return null;
        const rows = chunkStore.listAudioChunks(task.id);
        const memberCardIds = Array.from(
          new Set([...(task.cardIds ?? []), ...accepted.map((card) => card.id)])
        );
        let memberCards = accepted;
        try {
          memberCards = cardsForTask(allCards, { ...task, cardIds: memberCardIds });
        } catch {
          memberCards = accepted;
        }
        const segmentCount = memberCards.reduce(
          (sum, card) => sum + (Array.isArray(card.transcript) ? card.transcript.length : 0),
          0
        );
        const audioRecordedSeconds = resolveRecordedAudioSeconds(
          task,
          memberCards,
          rows,
          (rel) => {
            const meta = rel ? this.readAudioChunkMeta(ctx, rel) : null;
            return positiveNumber(meta?.rawDurationSeconds);
          }
        );
        return patchTask(ctx, task.id, {
          audioChunkCount: rows.length,
          pendingAudioChunks: rows.filter((row) => row.status === 'pending').length,
          failedAudioChunks: rows.filter((row) => row.status === 'failed').length,
          segmentCount: Math.max(task.segmentCount ?? 0, segmentCount),
          ...(audioRecordedSeconds > 0 ? { audioRecordedSeconds } : {}),
          hasAudio: true,
          cardIds: memberCardIds,
          audioCardIds: Array.from(
            new Set([...(task.audioCardIds ?? []), ...accepted.map((card) => card.id)])
          )
        });
      };
      try {
        const updated =
          typeof taskStore.runInTransaction === 'function'
            ? taskStore.runInTransaction(execute)
            : execute();
        if (updated) recovered += 1;
      } catch (error) {
        ctx.log('video-distill-historical-audio-recovery-error', {
          taskId: task.id,
          message: errorMessage(error)
        });
      }
    }
    return recovered;
  }

  /**
   * Retries audio chunks that are strictly owned by `taskId` (task_audio_chunks
   * rows in pending/failed). Each chunk uses the ASR provider locked when it
   * was captured; only the failed segments are re-transcribed and merged back
   * in chunk order (N02 / A05 / A09).
   */
  async runOfflineAsr(
    taskId: string,
    options: {
      overrideProvider?: AsrProvider;
      allowRemoteOverride?: boolean;
      signal?: AbortSignal;
    } = {}
  ): Promise<DistillTaskActionResult> {
    if (options.overrideProvider !== undefined && !parseAsrProvider(options.overrideProvider)) {
      return { ok: false, error: '无效的 ASR 引擎' };
    }
    if (options.overrideProvider === 'openai-api' && options.allowRemoteOverride !== true) {
      return { ok: false, error: '远程 ASR 覆盖需要明确授权' };
    }
    const ctx = this.requireContext();
    if (!ctx) return { ok: false, error: 'video-distill 插件尚未初始化' };
    const id = nonEmpty(taskId);
    const task = ctx.tasks.getTask(id);
    if (!task) return { ok: false, error: `任务不存在：${id}` };
    if (task.status === 'cancelled') {
      return { ok: false, task, error: `任务已取消：${id}` };
    }
    if (options.signal?.aborted) {
      return { ok: false, task, error: '已取消离线转写' };
    }
    const gate = enterTaskOperationGate('video-distill-task', id, 'runOfflineAsr', 'asr');
    if (!gate.ok) {
      return {
        ok: false,
        error: `该任务的离线 ASR 正在运行或与另一流水线/草稿操作互斥：${gate.error}`
      };
    }
    return gate.run(() =>
      this.runOfflineAsrExclusive(ctx, id, task, options.overrideProvider, options.signal)
    );
  }

  private async runOfflineAsrExclusive(
    ctx: PluginKernelContext,
    id: string,
    task: DistillTask,
    overrideProvider?: AsrProvider,
    signal?: AbortSignal
  ): Promise<DistillTaskActionResult> {
    if (this.runningOfflineAsr.has(id)) {
      return { ok: false, error: '该任务的离线 ASR 正在运行，请稍候' };
    }
    const abortController = new AbortController();
    if (signal?.aborted) abortController.abort();
    const token = { cancelled: Boolean(signal?.aborted), abortController };
    const onSignalAbort = (): void => {
      token.cancelled = true;
      abortController.abort();
    };
    signal?.addEventListener('abort', onSignalAbort, { once: true });
    this.runningOfflineAsr.set(id, token);
    let runWorkDir: string | null = null;
    try {
      const requestedProvider =
        overrideProvider ?? parseAsrProvider(task.asrProvider) ?? 'local-whisper';
      let actualProvider: AsrProvider = requestedProvider;
      const formatProviderLabel = (used: AsrProvider): string => {
        const baseLabel = asrProviderLabel(used);
        if (used !== requestedProvider) {
          return `${baseLabel}（已从 ${asrProviderLabel(requestedProvider)} 自动回退）`;
        }
        return baseLabel;
      };
      const isCancelled = (): boolean => {
        if (token.cancelled) return true;
        const live = ctx.tasks.getTask(id);
        return !live || live.status === 'cancelled';
      };
      const chunkStore = this.audioChunkStore(ctx);
      const chunkStoreExt = chunkStore as
        | (TaskAudioChunkStoreLike & {
            listAudioChunksByCardId?: (cardId: string) => TaskAudioChunkRecord[];
          })
        | null;
      const allRows = chunkStore ? chunkStore.listAudioChunks(id) : [];
      let allCards: CardWithMeta[] = [];
      try {
        allCards = ctx.store.listAllWithMeta();
      } catch {
        allCards = [];
      }
      const sameLessonActiveCount = (() => {
        if (!task.sourceUrl) return Number.POSITIVE_INFINITY;
        try {
          return ctx.tasks
            .listTasks()
            .filter(
              (other) =>
                other.status !== 'cancelled' &&
                other.day === task.day &&
                Boolean(other.sourceUrl) &&
                isSameLessonUrl(other.sourceUrl, task.sourceUrl)
            ).length;
        } catch {
          return Number.POSITIVE_INFINITY;
        }
      })();
      const readLiveCardStrict = (
        cardId: string
      ): { ok: true; card: CardWithMeta | null } | { ok: false; error: string } => {
        if (!cardId) return { ok: true, card: null };
        try {
          return { ok: true, card: ctx.store.readCardWithMeta(cardId) ?? null };
        } catch (error) {
          return { ok: false, error: errorMessage(error) };
        }
      };
      const audioPathsMatchVersion = (
        a: string | null | undefined,
        b: string | null | undefined
      ): boolean => {
        const relA = resolveStoreAudioRel(ctx, a)?.rel ?? '';
        const relB = resolveStoreAudioRel(ctx, b)?.rel ?? '';
        if (!relA || !relB) return false;
        if (relA === relB) return true;
        // Allow in-place webm/ogg/m4a -> wav / -asr.wav conversion of the SAME
        // directory + stem (never allow obsolete.wav to match flip_card.wav).
        const dirA = path.posix.dirname(relA);
        const dirB = path.posix.dirname(relB);
        if (dirA !== dirB) return false;
        const stemOf = (p: string): string =>
          path.posix
            .basename(p)
            .replace(/\.[^.]+$/, '')
            .replace(/-asr$/i, '');
        return stemOf(relA) === stemOf(relB);
      };
      const isRowAudioCompatibleWithCard = (
        row: TaskAudioChunkRecord,
        liveCard: CardWithMeta
      ): boolean => {
        if (row.source === 'local-video-split') {
          // Local video splits store independent time-sliced WAV chunks under a
          // single parent card; do not require chunk path === parent video audio.
          return true;
        }
        if (!audioPathsMatchVersion(row.audioRelPath, liveCard.audio)) return false;
        const rowRel = resolveStoreAudioRel(ctx, row.audioRelPath)?.rel ?? '';
        const cardRel = resolveStoreAudioRel(ctx, liveCard.audio)?.rel ?? '';
        // Astra R4 B1: verify the ACTUAL audio file being sent (`row.audioRelPath`)!
        // Check its own sidecar (cardId/sessionId/manual) and ensure no OTHER live
        // card holds `rowRel` as its own audio (prevents sending B's `flip_card-asr.wav`).
        if (rowRel) {
          const rowSidecar = this.readAudioChunkMeta(ctx, rowRel);
          if (rowSidecar?.cardId && rowSidecar.cardId !== liveCard.id) return false;
          if (
            rowSidecar?.sessionId &&
            (!task.sessionId || rowSidecar.sessionId !== task.sessionId)
          ) {
            return false;
          }
          if (task.kind === 'web_distill' && rowSidecar?.captureKind === 'manual') return false;
          if (rowRel !== cardRel) {
            try {
              const liveCards = ctx.store.listAllWithMeta();
              const heldByOther = liveCards.some(
                (other) =>
                  other.id !== liveCard.id && resolveStoreAudioRel(ctx, other.audio)?.rel === rowRel
              );
              if (heldByOther) return false;
            } catch {
              return false;
            }
          }
        }
        return true;
      };
      const verifyCardOwnedByTask = (
        cardId: string,
        opts?: { requireStrictOwner?: boolean }
      ):
        | { ok: true; card: CardWithMeta }
        | { ok: false; reason: 'missing' | 'foreign' | 'read_error'; error?: string } => {
        const lookup = readLiveCardStrict(cardId);
        if (!lookup.ok) return { ok: false, reason: 'read_error', error: lookup.error };
        const live = lookup.card;
        if (!live || live.archived === true) return { ok: false, reason: 'missing' };
        if (live.taskId && live.taskId !== id) {
          return { ok: false, reason: 'foreign' };
        }
        // Astra R3/R4 B1 + P0-1: ALWAYS verify DB manual flag AND audio sidecar
        // session/manual kind (and fail closed if sidecar exists but is unreadable).
        if (
          task.kind === 'web_distill' &&
          live.source === 'extension' &&
          live.track === 'manual' &&
          Boolean(live.audio)
        ) {
          return { ok: false, reason: 'foreign' };
        }
        const sidecar = live.audio ? this.readAudioChunkMeta(ctx, live.audio) : null;
        if (sidecar?.sessionId) {
          if (!task.sessionId || sidecar.sessionId !== task.sessionId) {
            return { ok: false, reason: 'foreign' };
          }
        }
        if (task.kind === 'web_distill' && sidecar?.captureKind === 'manual') {
          return { ok: false, reason: 'foreign' };
        }
        if (opts?.requireStrictOwner && live.taskId !== id) {
          return { ok: false, reason: 'foreign' };
        }
        return { ok: true, card: live };
      };
      const needsCardTranscription = (card: CardWithMeta): boolean =>
        card.archived !== true &&
        Boolean(card.audio) &&
        (card.transcript.length === 0 ||
          card.transcriptStatus === 'failed' ||
          card.transcriptStatus === 'pending');
      const claimCardForTask = (card: CardWithMeta): boolean => {
        if (card.taskId === id) return true;
        if (card.taskId) return false;
        const claimable = ctx.store as typeof ctx.store & {
          claimCardTaskId?: (cardId: string, taskId: string) => boolean;
        };
        try {
          if (typeof claimable.claimCardTaskId === 'function') {
            if (claimable.claimCardTaskId(card.id, id)) return true;
            const fresh = readLiveCardStrict(card.id);
            return Boolean(fresh.ok && fresh.card && fresh.card.taskId === id);
          }
          if (typeof ctx.store.setCardTaskId === 'function') {
            ctx.store.setCardTaskId(card.day, card.id, id);
            return true;
          }
        } catch {
          return false;
        }
        return false;
      };
      const cardAudioExists = (card: CardWithMeta): boolean => {
        const resolved = resolveStoreAudioRel(ctx, card.audio);
        return Boolean(resolved?.exists);
      };

      // 1) Candidate chunk rows: pending/failed, plus `ok` rows with zero
      //    segments whose card still has no transcript and whose audio exists.
      //    Astra R1/R2/R3 B1: strictly verify live DB state, sidecar session,
      //    audio version binding, and atomically claim unowned cards BEFORE
      //    queuing any chunk row.
      const candidateRows = new Map<string, TaskAudioChunkRecord>();
      let reconciledChunks = 0;
      for (const row of allRows) {
        let card: CardWithMeta | null = null;
        // Astra R4 B1: extension-audio / legacy-card rows MUST reference a real,
        // verifiable cardId (never send an empty-cardId extension chunk bypassing
        // ownership & session checks); standalone cardless chunks are only valid
        // for local-video-split or native web-distill live recorder chunks whose
        // own sidecar does not conflict.
        if (!row.cardId) {
          if (row.source === 'extension-audio' || row.source === 'legacy-card') {
            continue;
          }
          const rowSidecar = row.audioRelPath
            ? this.readAudioChunkMeta(ctx, row.audioRelPath)
            : null;
          if (
            rowSidecar?.sessionId &&
            (!task.sessionId || rowSidecar.sessionId !== task.sessionId)
          ) {
            continue;
          }
          if (task.kind === 'web_distill' && rowSidecar?.captureKind === 'manual') {
            continue;
          }
        }
        if (row.cardId) {
          const ownership = verifyCardOwnedByTask(row.cardId);
          if (!ownership.ok) continue;
          card = ownership.card;
          // Astra R3 B1: stale extension/legacy chunk rows pointing at an
          // obsolete audio path must NEVER be queued or sent for this card.
          if (!isRowAudioCompatibleWithCard(row, card)) continue;
          // Astra R3 B1: unowned cards (`taskId == null`) on historical chunk
          // rows must pass unambiguity verification and be atomically claimed
          // before consumption.
          if (!card.taskId) {
            if (card.source === 'extension' || row.source === 'extension-audio') {
              const sidecar = card.audio ? this.readAudioChunkMeta(ctx, card.audio) : null;
              if (
                !isUnambiguousLegacyExtensionAudioCard(task, card, sidecar, sameLessonActiveCount)
              ) {
                continue;
              }
            }
            if (!claimCardForTask(card)) continue;
            const claimed = verifyCardOwnedByTask(row.cardId, { requireStrictOwner: true });
            if (!claimed.ok) continue;
            card = claimed.card;
          }
        }
        if (row.status === 'pending' || row.status === 'failed') {
          const cardHasCompletedAsr =
            card !== null &&
            card.transcript.length > 0 &&
            card.transcriptStatus !== 'failed' &&
            card.transcriptStatus !== 'pending' &&
            (!isCaptionOnlyTranscriptSource(card.transcriptSource) ||
              card.transcriptStatus === 'ok');
          if (row.source !== 'local-video-split' && card && cardHasCompletedAsr) {
            // Background extension transcription already delivered a valid
            // transcript before/after promote: reconcile without overwriting it.
            try {
              chunkStore?.updateAudioChunk(row.id, {
                status: 'ok',
                segments: card.transcript.map((segment) => ({ ...segment })),
                error: null,
                asrProvider: row.asrProvider ?? requestedProvider,
                asrPartsJson: null
              });
              reconciledChunks += 1;
            } catch {
              // keep the original row state
            }
            continue;
          }
          candidateRows.set(row.id, row);
          continue;
        }
        if (row.status === 'ok' && row.segments.length === 0) {
          const cardHasTranscript = Boolean(
            card && card.transcript.length > 0 && card.transcriptStatus !== 'pending'
          );
          if (cardHasTranscript) continue;
          // A processed silent local-video chunk (status ok, 0 segments) is
          // already covered — never re-send it or turn it into a false failure.
          if (row.source === 'local-video-split') continue;
          let hasDiskAudio = false;
          try {
            const fromRow = resolveStoreAudioRel(ctx, row.audioRelPath);
            hasDiskAudio = Boolean(fromRow?.exists) || Boolean(card && cardAudioExists(card));
          } catch {
            hasDiskAudio = false;
          }
          if (hasDiskAudio && card) candidateRows.set(row.id, row);
        }
      }

      // 2) Task-owned recording cards (explicit membership / task_id), plus
      //    unambiguous single-task recovery when no sibling task shares (day, url).
      const ownedCardIds = new Set<string>();
      for (const memberId of taskMemberCardIdsOf(task)) {
        const ownership = verifyCardOwnedByTask(memberId);
        if (!ownership.ok) continue;
        ownedCardIds.add(memberId);
      }
      try {
        const byTask = ctx.store.listCardsByTaskId?.(id) ?? [];
        for (const card of byTask) ownedCardIds.add(card.id);
      } catch {
        // ignore optional store capability
      }
      for (const card of allCards) {
        if (card.taskId === id) ownedCardIds.add(card.id);
      }
      const cardCandidates: CardWithMeta[] = [];
      const seenCandidateCards = new Set<string>();
      for (const card of candidateRows.values()) {
        if (card.cardId) seenCandidateCards.add(card.cardId);
      }
      for (const cardId of ownedCardIds) {
        const ownership = verifyCardOwnedByTask(cardId);
        if (!ownership.ok) continue;
        const card = ownership.card;
        if (!needsCardTranscription(card)) continue;
        if (!cardAudioExists(card)) continue;
        if (seenCandidateCards.has(card.id)) continue;
        // Astra R4 B1: unowned (`taskId == null`) extension cards listed in
        // stale `task.cardIds` MUST satisfy the exact same unambiguity rules
        // (unique task or matching sessionId) before claiming & transcribing!
        if (!card.taskId && card.source === 'extension') {
          const sidecar = card.audio ? this.readAudioChunkMeta(ctx, card.audio) : null;
          if (!isUnambiguousLegacyExtensionAudioCard(task, card, sidecar, sameLessonActiveCount)) {
            continue;
          }
        }
        if (!card.taskId && !claimCardForTask(card)) continue;
        seenCandidateCards.add(card.id);
        cardCandidates.push(card);
      }
      // Astra R1 P0-1: only fall back to unowned extension recordings when
      // sessionId proves ownership OR this is the sole non-cancelled task on
      // (day, canonicalUrl) with an unambiguous legacy extension audio card.
      if (task.sourceUrl) {
        for (const card of allCards) {
          if (seenCandidateCards.has(card.id)) continue;
          if (!card.audio) continue;
          const sidecar = this.readAudioChunkMeta(ctx, card.audio);
          if (!isUnambiguousLegacyExtensionAudioCard(task, card, sidecar, sameLessonActiveCount)) {
            continue;
          }
          if (!needsCardTranscription(card)) continue;
          if (!cardAudioExists(card)) continue;
          let foreignChunk = false;
          try {
            const byCard = chunkStoreExt?.listAudioChunksByCardId?.(card.id) ?? [];
            foreignChunk = byCard.some((row) => row.taskId !== id);
          } catch {
            foreignChunk = false;
          }
          if (foreignChunk) continue;
          if (!claimCardForTask(card)) continue;
          seenCandidateCards.add(card.id);
          cardCandidates.push(card);
        }
      }

      // 3) Create missing task_audio_chunks rows for card candidates (idempotent).
      let nextChunkIndex = allRows.reduce((max, row) => Math.max(max, row.chunkIndex + 1), 0);
      const legacyCards: CardWithMeta[] = [];
      if (chunkStore) {
        for (const card of cardCandidates) {
          let existingForCard: TaskAudioChunkRecord | null = null;
          try {
            existingForCard = allRows.find((row) => row.cardId === card.id) ?? null;
            if (!existingForCard) {
              const extra = chunkStoreExt as TaskAudioChunkStoreLike & {
                findAudioChunkByCard?: (
                  taskIdValue: string,
                  cardIdValue: string
                ) => TaskAudioChunkRecord | null;
              };
              existingForCard =
                typeof extra.findAudioChunkByCard === 'function'
                  ? extra.findAudioChunkByCard(id, card.id)
                  : null;
            }
          } catch {
            existingForCard = null;
          }
          if (existingForCard) {
            candidateRows.set(existingForCard.id, existingForCard);
            continue;
          }
          let foreignChunk = false;
          try {
            const byCard = chunkStoreExt?.listAudioChunksByCardId?.(card.id) ?? [];
            foreignChunk = byCard.some((row) => row.taskId !== id);
          } catch {
            foreignChunk = false;
          }
          if (foreignChunk) continue;
          const audioInfo = resolveStoreAudioRel(ctx, card.audio);
          if (!audioInfo) continue;
          const sidecar = this.readAudioChunkMeta(ctx, audioInfo.rel);
          const duration = positiveNumber(card.audioDurationSeconds);
          const startSec =
            sidecar && Number.isFinite(sidecar.videoStartSeconds) && sidecar.videoStartSeconds >= 0
              ? roundTo2(sidecar.videoStartSeconds)
              : typeof card.audioWindowStart === 'number' &&
                  Number.isFinite(card.audioWindowStart) &&
                  card.audioWindowStart >= 0
                ? roundTo2(card.audioWindowStart)
                : typeof card.anchorSeconds === 'number' &&
                    Number.isFinite(card.anchorSeconds) &&
                    card.anchorSeconds >= 0
                  ? roundTo2(card.anchorSeconds)
                  : null;
          const endSec =
            sidecar &&
            Number.isFinite(sidecar.videoEndSeconds) &&
            startSec !== null &&
            sidecar.videoEndSeconds > startSec
              ? roundTo2(sidecar.videoEndSeconds)
              : startSec !== null && duration !== null
                ? roundTo2(startSec + duration * (sidecar?.playbackRate ?? 1))
                : null;
          const state = deriveCardChunkState(card);
          try {
            const created = chunkStore.recordAudioChunk({
              taskId: id,
              cardId: card.id,
              chunkIndex: nextChunkIndex,
              chunkSeq: null,
              captureSessionId: sidecar?.sessionId || task.sessionId || '',
              audioRelPath: audioInfo.rel,
              startSec,
              endSec,
              playbackRate: sidecar?.playbackRate ?? 1,
              asrProvider: requestedProvider,
              status: state.status,
              segments: state.segments,
              error: state.error,
              source: card.source === 'extension' ? 'extension-audio' : 'legacy-card'
            });
            candidateRows.set(created.id, created);
            nextChunkIndex += 1;
          } catch (error) {
            ctx.log('video-distill-offline-chunk-create-error', {
              taskId: id,
              cardId: card.id,
              message: errorMessage(error)
            });
            legacyCards.push(card);
          }
        }
      } else {
        for (const card of cardCandidates) {
          legacyCards.push(card);
        }
        if (allRows.length === 0 && legacyCards.length === 0) {
          legacyCards.push(
            ...this.listLegacyTaskCards(ctx, id).filter(
              (card) => needsCardTranscription(card) && cardAudioExists(card)
            )
          );
        }
      }

      const runRows = Array.from(candidateRows.values()).sort(
        (a, b) =>
          a.chunkIndex - b.chunkIndex ||
          String(a.createdAt).localeCompare(String(b.createdAt)) ||
          a.id.localeCompare(b.id)
      );
      if (runRows.length === 0 && legacyCards.length === 0 && reconciledChunks === 0) {
        // Item 251: honest "nothing to transcribe" contract — never touch
        // coverageNote / recording duration metadata in this branch.
        const currentTask = ctx.tasks.getTask(id) ?? task;
        const nothingError = '未找到可转写的录音文件（请确认本讲已录制课程声音且音频文件存在）';
        return {
          ok: false,
          task: currentTask,
          processedChunks: 0,
          succeededChunks: 0,
          failedChunks: 0,
          newSegments: 0,
          usedProvider: requestedProvider,
          usedProviderLabel: asrProviderLabel(requestedProvider),
          error: nothingError
        };
      }

      // Astra R1 P0-2 / P1-12: allocate a per-run exclusive temp directory for
      // all WebM->WAV transcodes and chunk cuts, always removed in finally.
      const tmpRoot = path.join(ctx.store.root, 'tmp');
      fs.mkdirSync(tmpRoot, { recursive: true });
      runWorkDir = fs.mkdtempSync(path.join(tmpRoot, 'asr-run-'));

      const errors: string[] = [];
      let newSegments = 0;
      let succeededChunks = 0;
      let failedThisRun = 0;
      let supersededChunks = 0;
      let fallbackChunksTotal = 0;
      const fallbackEnginesUsed = new Set<'local-whisper' | 'macos-speech'>();
      const processed = runRows.length + legacyCards.length;
      let step = 0;
      // Astra R2 P1-3: allocate generation fences for ALL candidate cards BEFORE
      // transcribing card 1 so a newer single-card retry on card 2 completing while
      // card 1 is still running can NEVER be overwritten by this older batch.
      const batchCardGens = new Map<string, number>();
      const batchCardAudioRel = new Map<string, string>();
      for (const row of runRows) {
        if (row.cardId && !batchCardGens.has(row.cardId)) {
          batchCardGens.set(row.cardId, beginCardTranscribe(row.cardId));
          const live = readLiveCardStrict(row.cardId);
          if (live.ok && live.card) {
            batchCardAudioRel.set(row.cardId, live.card.audio ?? '');
          }
        }
      }
      for (const card of legacyCards) {
        if (!batchCardGens.has(card.id)) {
          batchCardGens.set(card.id, beginCardTranscribe(card.id));
          batchCardAudioRel.set(card.id, card.audio ?? '');
        }
      }
      const isCardAudioCompatible = (
        cardId: string,
        liveAudio: string | null | undefined,
        rowSource?: TaskAudioChunkRecord['source']
      ): boolean => {
        // Astra R3 B1: never treat a missing initial audio snapshot as compatible.
        if (!batchCardAudioRel.has(cardId)) return false;
        const initial = batchCardAudioRel.get(cardId) ?? '';
        if (!initial && !liveAudio) {
          // Multi-chunk local-video-split cards whose card-level WAV synthesis
          // failed intentionally leave card.audio unset while retaining valid
          // per-chunk WAVs in task_audio_chunks.
          return rowSource === 'local-video-split';
        }
        if (!initial || !liveAudio) return false;
        return audioPathsMatchVersion(initial, liveAudio);
      };
      const reconcileSupersededRow = (row: TaskAudioChunkRecord): void => {
        if (!chunkStore || !row.cardId || row.status === 'ok') return;
        const ownership = verifyCardOwnedByTask(row.cardId);
        if (!ownership.ok) return;
        const liveCard = ownership.card;
        if (liveCard.transcriptStatus === 'ok' && liveCard.transcript.length > 0) {
          try {
            chunkStore.updateAudioChunk(row.id, {
              status: 'ok',
              segments: liveCard.transcript.map((segment) => ({ ...segment })),
              error: null
            });
          } catch {
            // best effort reconciliation
          }
        }
      };
      const cancelledResult = (): DistillTaskActionResult => ({
        ok: false,
        task: ctx.tasks.getTask(id) ?? task,
        processedChunks: step,
        succeededChunks,
        failedChunks: failedThisRun,
        newSegments,
        usedProvider: actualProvider,
        usedProviderLabel: formatProviderLabel(actualProvider),
        error: '任务已取消',
        message: '任务已取消'
      });

      const transcodeIfNeeded = async (
        sourceAbs: string,
        cardId: string,
        rowId: string,
        stepIndex: number,
        meta: AudioChunkMetaRecord | null,
        fallbackPlaybackRate = 1
      ): Promise<
        | { ok: true; audioAbs: string; converted: boolean; normalizedTo1x: boolean }
        | { ok: false; error: string }
      > => {
        const uniformRate = uniformConstantRateFromSegments(meta);
        const playbackRate =
          uniformRate?.playbackRate ??
          clampPlaybackRate(meta?.playbackRate ?? fallbackPlaybackRate ?? 1);
        const alreadyNormalized = meta?.normalized === true;
        // Variable-rate, paused, discontinuous, or partial rateSegments must be
        // remapped segment by segment; a single continuous constant-rate segment
        // covering the whole recording may run through ffmpeg atempo 1x restore.
        const hasRateSegments = (meta?.rateSegments?.length ?? 0) > 0;
        const canNormalizeTo1x =
          !alreadyNormalized && (!hasRateSegments || uniformRate !== null);
        const extension = audioExtensionOf(sourceAbs);
        let normalizedTo1x = false;
        let wavSourceAbs = sourceAbs;
        let converted = false;
        if (extension !== 'wav') {
          const baseName = (
            cardId || rowId || path.basename(sourceAbs, path.extname(sourceAbs))
          )
            .replace(/[^A-Za-z0-9_-]/g, '_')
            .slice(0, 64);
          const wavAbs = path.join(runWorkDir!, `s${stepIndex}-${baseName}.wav`);
          const conversion = await convertToWav16kMono(sourceAbs, wavAbs, {
            timeoutMs: 30_000,
            log: (type, data) => ctx.log(type, { taskId: id, cardId, detail: data ?? null })
          });
          if (!conversion.ok) {
            return { ok: false, error: conversion.error ?? '音频转 WAV 失败（原音频已保留）' };
          }
          wavSourceAbs = wavAbs;
          converted = true;
        }
        // item 310: offline ASR previously sent the raw accelerated speech to
        // Whisper/OpenAI (timestamps alone were remapped). Restore a temporary
        // 1.0x copy with the shared ffmpeg atempo chain; keep the original WAV.
        if (canNormalizeTo1x && Math.abs(playbackRate - 1) > 0.05) {
          const baseName = (cardId || rowId || `s${stepIndex}`)
            .replace(/[^A-Za-z0-9_-]/g, '_')
            .slice(0, 64);
          const normalizedAbs = path.join(runWorkDir!, `s${stepIndex}-${baseName}.1x.wav`);
          const norm = await normalizeAudioSpeedTo1x(wavSourceAbs, normalizedAbs, playbackRate, {
            ...(this.options.ffmpegBin ? { ffmpegBin: this.options.ffmpegBin } : {})
          });
          if (norm.normalized) {
            wavSourceAbs = normalizedAbs;
            normalizedTo1x = true;
          } else {
            ctx.log('video-distill-offline-normalize-failed', {
              taskId: id,
              cardId,
              playbackRate,
              message: norm.error ?? 'ffmpeg atempo 未生成 1.0x 音频，回退原语言识别'
            });
          }
        }
        return {
          ok: true,
          audioAbs: wavSourceAbs,
          converted: converted || normalizedTo1x,
          normalizedTo1x
        };
      };

      const failRow = (
        row: TaskAudioChunkRecord,
        message: string,
        cardGen = 0,
        asrPartsJson?: string | null
      ): void => {
        if (row.cardId && cardGen > 0 && !isCurrentCardTranscribe(row.cardId, cardGen)) {
          supersededChunks += 1;
          reconcileSupersededRow(row);
          return;
        }
        // Astra R2/R3 B1: verify live card existence, strict owner & audio
        // version BEFORE writing any failure status to chunkStore or StudyStore!
        let verifiedCard: CardWithMeta | null = null;
        if (row.cardId) {
          const ownership = verifyCardOwnedByTask(row.cardId, { requireStrictOwner: true });
          if (!ownership.ok) {
            if (ownership.reason === 'read_error') {
              failedThisRun += 1;
              errors.push(
                sanitizeUserErrorSummary(
                  `${row.id}: 读取卡片状态失败（${ownership.error ?? 'DB error'}）`
                )
              );
            }
            return;
          }
          if (
            !isCardAudioCompatible(row.cardId, ownership.card.audio, row.source) ||
            !isRowAudioCompatibleWithCard(row, ownership.card)
          ) {
            supersededChunks += 1;
            return;
          }
          verifiedCard = ownership.card;
        }
        const safeMessage = sanitizeUserErrorSummary(message) || '转写失败';
        failedThisRun += 1;
        // Astra Final P2-5: aggregate failure stats by stable chunkId so
        // multiple chunks sharing one card never collapse into one card bucket.
        errors.push(`${row.id}: ${safeMessage}`);
        if (chunkStore) {
          try {
            chunkStore.updateAudioChunk(row.id, {
              status: 'failed',
              error: safeMessage,
              asrProvider: overrideProvider ?? row.asrProvider ?? requestedProvider,
              ...(asrPartsJson !== undefined ? { asrPartsJson } : {})
            });
          } catch {
            // keep the previous row state; task counts still reflect the failure
          }
        }
        try {
          if (row.cardId && verifiedCard) {
            ctx.store.setTranscriptStatus?.(verifiedCard.day, row.cardId, 'failed', safeMessage);
          }
        } catch {
          // best effort
        }
      };

      const remapExtensionOrChunkSegments = (
        rawSegments: ReadonlyArray<TranscriptSegment>,
        row: {
          source: string;
          startSec: number | null;
          endSec?: number | null;
          playbackRate: number;
        },
        meta: AudioChunkMetaRecord | null,
        normalizedThisAttempt = false
      ): { segments: TranscriptSegment[]; timeBase?: 'window_relative' | 'course_absolute' } => {
        if (row.source === 'local-video-split') {
          const offset = row.startSec ?? 0;
          return {
            segments: normalizeChunkTranscriptSegments(rawSegments, {
              chunkStartSec: offset,
              chunkEndSec:
                typeof row.endSec === 'number' && Number.isFinite(row.endSec) ? row.endSec : null
            }),
            timeBase: 'course_absolute'
          };
        }
        // Astra R1/R2 P1-2: honour recorded extension rateSegments (including variable
        // speeds, pauses and seeks) when present, and apply real playbackRate scaling
        // when extension audio was not previously normalized to 1.0x.
        if (
          !normalizedThisAttempt &&
          meta?.rateSegments &&
          meta.rateSegments.length > 0 &&
          !meta.normalized
        ) {
          const continuous = extensionRateSegmentsAreContinuous(meta.rateSegments);
          const baseStart =
            meta.rateSegments[0]?.videoStart ?? meta.videoStartSeconds ?? row.startSec ?? 0;
          const mapped = rawSegments
            .filter((segment) => typeof segment.text === 'string' && segment.text.trim().length > 0)
            .map((segment) => {
              const absTime = mapAudioTimeThroughRateSegments(
                Math.max(0, Number(segment.time) || 0),
                meta.rateSegments!
              );
              const nextTime =
                absTime === null
                  ? segment.time
                  : continuous
                    ? Math.max(0, round2(absTime - baseStart))
                    : Math.max(0, round2(absTime));
              return { ...segment, time: nextTime };
            });
          return {
            segments: mapped,
            timeBase: continuous ? 'window_relative' : 'course_absolute'
          };
        }
        const uniformRate = uniformConstantRateFromSegments(meta);
        const playbackRate =
          uniformRate?.playbackRate ??
          clampPlaybackRate(meta?.playbackRate ?? row.playbackRate ?? 1);
        // Issue #28 (P1-3): determine 1x normalization strictly from this attempt's
        // ffmpeg atempo result or explicit on-disk metadata — never hardcode by source.
        const normalizedTo1x = normalizedThisAttempt === true || meta?.normalized === true;
        return {
          segments: remapSegmentsPreservingFlags(rawSegments, {
            playbackRate,
            normalizedTo1x
          }),
          timeBase: 'window_relative'
        };
      };

      const refreshLocalCardCoverageSidecar = (
        localCard: CardWithMeta,
        cardRows: ReadonlyArray<TaskAudioChunkRecord>,
        allowOverwriteExisting: boolean
      ): void => {
        if (!localCard.audio) return;
        const videoDuration = positiveNumber(task.durationSeconds);
        const ranges = cardRows.flatMap((item): TimeRange[] => {
          if (item.status !== 'ok' || item.startSec === null || item.endSec === null) return [];
          if (
            !Number.isFinite(item.startSec) ||
            !Number.isFinite(item.endSec) ||
            item.endSec <= item.startSec
          ) {
            return [];
          }
          return [[item.startSec, item.endSec]];
        });
        const validStarts = cardRows.flatMap((item) =>
          typeof item.startSec === 'number' && Number.isFinite(item.startSec) && item.startSec >= 0
            ? [item.startSec]
            : []
        );
        const validEnds = cardRows.flatMap((item) =>
          typeof item.endSec === 'number' && Number.isFinite(item.endSec) && item.endSec > 0
            ? [item.endSec]
            : []
        );
        const videoStart =
          validStarts.length > 0
            ? roundTo2(Math.min(...validStarts))
            : (positiveNumber(localCard.audioWindowStart) ?? 0);
        const rawVideoEnd =
          validEnds.length > 0
            ? Math.max(videoStart, roundTo2(Math.max(...validEnds)))
            : Math.max(
                videoStart,
                ranges.reduce((max, [, end]) => Math.max(max, end), 0)
              );
        const videoEnd =
          videoDuration !== null
            ? Math.max(videoStart, Math.min(rawVideoEnd, videoDuration))
            : rawVideoEnd;
        const audioDuration = positiveNumber(localCard.audioDurationSeconds);
        const spanDuration = Math.max(0, roundTo2(videoEnd - videoStart));
        const duration = audioDuration ?? spanDuration;
        const sidecarAbs = `${ctx.store.resolveAsset(localCard.audio)}.meta.json`;
        const sidecarExists = fs.existsSync(sidecarAbs);
        if (!sidecarExists || allowOverwriteExisting) {
          const wrote = writeLocalVideoCoverageSidecar(ctx.store.resolveAsset(localCard.audio), {
            taskId: id,
            cardId: localCard.id,
            durationSeconds: duration,
            videoStartSeconds: videoStart,
            videoEndSeconds: videoEnd,
            coverageRanges: ranges,
            chunkCount: cardRows.length,
            failedChunks: cardRows.filter((item) => item.status === 'failed').length,
            pendingChunks: cardRows.filter((item) => item.status === 'pending').length
          });
          if (!wrote) {
            ctx.log('video-distill-offline-coverage-meta-error', {
              taskId: id,
              cardId: localCard.id
            });
          }
        }
      };

      const inferFailedProvider = (outcomeSource: string | null | undefined): AsrProvider => {
        const inferred = inferProviderFromSourceText(outcomeSource ?? '', requestedProvider);
        return inferred === 'openai-api' && requestedProvider !== 'openai-api'
          ? requestedProvider
          : inferred;
      };

      for (const row of runRows) {
        step += 1;
        if (isCancelled()) return cancelledResult();
        const cardGen = row.cardId ? (batchCardGens.get(row.cardId) ?? 0) : 0;
        if (row.cardId && cardGen > 0 && !isCurrentCardTranscribe(row.cardId, cardGen)) {
          supersededChunks += 1;
          reconcileSupersededRow(row);
          continue;
        }
        let card: CardWithMeta | null = null;
        if (row.cardId) {
          const ownership = verifyCardOwnedByTask(row.cardId, { requireStrictOwner: true });
          if (!ownership.ok) {
            if (ownership.reason === 'read_error') {
              failedThisRun += 1;
              errors.push(
                sanitizeUserErrorSummary(
                  `${row.id}: 读取卡片失败（${ownership.error ?? 'DB error'}）`
                )
              );
            }
            continue;
          }
          if (
            !isCardAudioCompatible(row.cardId, ownership.card.audio, row.source) ||
            !isRowAudioCompatibleWithCard(row, ownership.card)
          ) {
            supersededChunks += 1;
            continue;
          }
          card = ownership.card;
        }
        patchTask(ctx, id, {
          progress: Math.min(95, Math.round(((step - 1) / Math.max(1, processed)) * 95)),
          progressLabel: `语音转写 ${step}/${processed}：${row.cardId || row.id}`,
          asrProvider: overrideProvider ?? task.asrProvider ?? requestedProvider
        });
        if (isCancelled()) return cancelledResult();
        const audioRel = row.audioRelPath.trim();
        try {
          const materialized = await this.materializeRetryChunkAudio(ctx, task, row, chunkStore);
          if (!materialized.ok) {
            failRow(row, materialized.error, cardGen);
            continue;
          }
          if (isCancelled()) return cancelledResult();
          const rowMetaForRate = this.readAudioChunkMeta(ctx, row.audioRelPath);
          const transcodable = await transcodeIfNeeded(
            materialized.audioAbs,
            row.cardId,
            row.id,
            step,
            rowMetaForRate,
            row.playbackRate
          );
          if (!transcodable.ok) {
            failRow(row, transcodable.error, cardGen);
            continue;
          }
          if (isCancelled()) return cancelledResult();
          if (row.cardId && cardGen > 0 && !isCurrentCardTranscribe(row.cardId, cardGen)) {
            supersededChunks += 1;
            reconcileSupersededRow(row);
            continue;
          }
          // Astra R2/R3 B1: re-verify live card existence, strict owner & audio
          // version right BEFORE calling ASR AND before EVERY sub-chunk!
          const verifyPreProvider = (): { ok: true } | { ok: false; reason: string } => {
            if (isCancelled()) return { ok: false, reason: 'cancelled' };
            if (row.cardId && cardGen > 0 && !isCurrentCardTranscribe(row.cardId, cardGen)) {
              return { ok: false, reason: 'superseded' };
            }
            if (row.cardId) {
              const check = verifyCardOwnedByTask(row.cardId, { requireStrictOwner: true });
              if (!check.ok) return { ok: false, reason: check.reason };
              if (
                !isCardAudioCompatible(row.cardId, check.card.audio, row.source) ||
                !isRowAudioCompatibleWithCard(row, check.card)
              ) {
                return { ok: false, reason: 'audio_version_changed' };
              }
            }
            return { ok: true };
          };
          const preCheck = verifyPreProvider();
          if (!preCheck.ok) {
            if (preCheck.reason === 'cancelled') return cancelledResult();
            if (preCheck.reason === 'superseded' || preCheck.reason === 'audio_version_changed') {
              supersededChunks += 1;
              reconcileSupersededRow(row);
            } else if (preCheck.reason === 'read_error') {
              failedThisRun += 1;
              errors.push(`${row.id}: 转写前读取卡片失败`);
            }
            continue;
          }
          const stepChunkDir = path.join(runWorkDir, `chunks-${step}`);
          fs.mkdirSync(stepChunkDir, { recursive: true });
          const rowProvider =
            overrideProvider ??
            (requestedProvider !== 'openai-api'
              ? requestedProvider
              : (parseAsrProvider(row.asrProvider) ?? requestedProvider));
          const getFingerprintFor = (targetProvider: AsrProvider): string => {
            const custom = this.options.getAsrConfigFingerprint?.(targetProvider);
            if (custom) return computeAsrConfigFingerprintValue(custom);
            return computeAsrConfigFingerprintValue({
              provider: targetProvider,
              normalizedBase: '',
              model: ctx.transcriber.detail ?? '',
              language: ''
            });
          };
          // P1-11: snapshot config fingerprints at round start BEFORE async ASR
          // so live settings edits during execution never mislabel failed checkpoints.
          const fingerprintSnapshots = new Map<AsrProvider, string>([
            [rowProvider, getFingerprintFor(rowProvider)],
            ['local-whisper', getFingerprintFor('local-whisper')],
            ['macos-speech', getFingerprintFor('macos-speech')],
            ['openai-api', getFingerprintFor('openai-api')]
          ]);
          const getSnapshottedFingerprintFor = (targetProvider: AsrProvider): string =>
            fingerprintSnapshots.get(targetProvider) ?? getFingerprintFor(targetProvider);
          const audioIdentity = computeAudioFileIdentity(
            materialized.audioAbs,
            row.playbackRate
          );
          const rowConfigFingerprint = getSnapshottedFingerprintFor(rowProvider);
          const parsedCheckpoints = parseAsrPartCheckpoints(row.asrPartsJson, {
            provider: rowProvider,
            audioIdentity,
            configFingerprint: rowConfigFingerprint
          });
          if (parsedCheckpoints.invalidated && chunkStore) {
            try {
              chunkStore.updateAudioChunk(row.id, { asrPartsJson: null });
            } catch {
              // best effort cleanup of stale/mismatched checkpoint
            }
          }
          const resumePartCheckpoints = parsedCheckpoints.checkpoints;
          const outcome = await transcribeWavChunked(ctx, transcodable.audioAbs, {
            course: sanitizeAsrCourseText(task.course || card?.course || ''),
            provider: rowProvider,
            workDir: stepChunkDir,
            signal: abortController.signal,
            isCancelled,
            beforeChunkTranscribe: verifyPreProvider,
            enforcePhysicalBounds: row.source === 'local-video-split',
            ...(this.options.resolveLocalFallbackProvider
              ? { resolveLocalFallbackProvider: this.options.resolveLocalFallbackProvider }
              : {}),
            ...(resumePartCheckpoints.length > 0 ? { resumePartCheckpoints } : {}),
            ...(row.source === 'local-video-split'
              ? { maxChunkSeconds: localVideoAsrMaxSeconds(rowProvider) }
              : {})
          });
          if (outcome.fallbackChunks && outcome.fallbackChunks > 0) {
            fallbackChunksTotal += outcome.fallbackChunks;
            for (const fb of outcome.fallbackEngines ?? []) fallbackEnginesUsed.add(fb);
          }
          if (isCancelled()) return cancelledResult();
          if (row.cardId && cardGen > 0 && !isCurrentCardTranscribe(row.cardId, cardGen)) {
            supersededChunks += 1;
            reconcileSupersededRow(row);
            continue;
          }
          if (
            outcome.failedChunks > 0 ||
            (outcome.segments.length === 0 && outcome.errors.length > 0)
          ) {
            // Astra R2 P1-4: infer the REAL engine executed for task reporting,
            // while Astra Final P2-7 keeps the checkpoint envelope keyed to the
            // REQUESTED engine & config fingerprint (per-leaf fallbackEngine and
            // per-segment source stay preserved inside each checkpoint entry).
            const executedProvider = inferFailedProvider(outcome.source);
            actualProvider = executedProvider;
            const serializedCheckpoints = serializeAsrPartCheckpoints(outcome.partCheckpoints, {
              provider: rowProvider,
              audioIdentity,
              configFingerprint: rowConfigFingerprint
            });
            failRow(
              row,
              outcome.errors.join('；') || '转写失败',
              cardGen,
              serializedCheckpoints
            );
            continue;
          }
          // Astra R1/R2 P1-4: infer the REAL engine executed from outcome.source.
          const executedProvider = inferProviderFromSourceText(outcome.source, rowProvider);
          actualProvider = executedProvider;
          const meta = this.readAudioChunkMeta(ctx, row.audioRelPath || audioRel);
          const uniformRate = uniformConstantRateFromSegments(meta);
          const effectiveRow =
            row.source !== 'local-video-split' && uniformRate
              ? {
                  ...row,
                  startSec: uniformRate.videoStart,
                  playbackRate: uniformRate.playbackRate
                }
              : row;
          const remappedOutcome = remapExtensionOrChunkSegments(
            outcome.segments,
            effectiveRow,
            meta,
            transcodable.normalizedTo1x
          );
          const segments = remappedOutcome.segments;
          if (
            row.source === 'local-video-split' &&
            outcome.segments.length > 0 &&
            !segments.length
          ) {
            failRow(row, '识别结果的时间戳均超出音频分块', cardGen);
            continue;
          }
          if (isCancelled()) return cancelledResult();
          if (row.cardId && cardGen > 0 && !isCurrentCardTranscribe(row.cardId, cardGen)) {
            supersededChunks += 1;
            reconcileSupersededRow(row);
            continue;
          }
          // Re-check live card existence, strict ownership & audio version right before commit (Astra R1/R2/R3 B1).
          let commitCard: CardWithMeta | null = card;
          if (row.cardId) {
            const postAsr = verifyCardOwnedByTask(row.cardId, { requireStrictOwner: true });
            if (!postAsr.ok) {
              if (postAsr.reason === 'read_error') {
                failedThisRun += 1;
                errors.push(
                  sanitizeUserErrorSummary(
                    `${row.id}: 写入前读取卡片失败（${postAsr.error ?? 'DB error'}）`
                  )
                );
              }
              continue;
            }
            if (
              !isCardAudioCompatible(row.cardId, postAsr.card.audio, row.source) ||
              !isRowAudioCompatibleWithCard(row, postAsr.card)
            ) {
              supersededChunks += 1;
              continue;
            }
            commitCard = postAsr.card;
          }
          const transcriptSource = outcome.source || ctx.transcriber.name || 'offline-asr';
          if (chunkStore) {
            chunkStore.updateAudioChunk(row.id, {
              status: 'ok',
              segments,
              error: null,
              asrProvider: overrideProvider ?? row.asrProvider ?? requestedProvider,
              asrPartsJson: null
            });
          }
          const updatedRow: TaskAudioChunkRecord = {
            ...effectiveRow,
            status: 'ok',
            segments,
            error: null,
            asrProvider: overrideProvider ?? row.asrProvider ?? requestedProvider
          };
          const convertedDuration = transcodable.converted
            ? wavDurationSeconds(transcodable.audioAbs)
            : null;
          this.writeMergedChunkTranscript(
            ctx,
            task,
            updatedRow,
            chunkStore,
            transcriptSource,
            convertedDuration,
            remappedOutcome.timeBase
          );
          // Issue #26 (P2-2): refresh the owning card's coverage sidecar immediately
          // after committing a local-video-split chunk so resume/cancel after card 1
          // never leaves a stale empty transcriptCoverageRanges: [].
          if (row.source === 'local-video-split' && commitCard?.audio && chunkStore) {
            try {
              const cardRows = chunkStore
                .listAudioChunks(task.id)
                .filter(
                  (item) => item.source === 'local-video-split' && item.cardId === commitCard!.id
                );
              if (cardRows.length > 0) {
                refreshLocalCardCoverageSidecar(commitCard, cardRows, true);
              }
            } catch {
              // Final reconciliation and VPM ledger fallback remain as safety nets.
            }
          }
          // Issue #28 (P2-7): persist the truthful asrNormalizedTo1x boolean for this
          // successful ASR replacement without mutating `normalized` (disk WAV stays
          // accelerated). Clearing stale `true` -> `false` when a retry falls back to
          // raw speed keeps sidecar and VPM honest; failed ASR runs never reach here.
          const nextAsrNormalized = Boolean(transcodable.normalizedTo1x);
          if (
            row.source !== 'local-video-split' &&
            (nextAsrNormalized ||
              (meta?.normalized !== true &&
                (meta?.asrNormalizedTo1x === true ||
                  (meta !== null && Math.abs(clampPlaybackRate(meta.playbackRate) - 1) > 0.05))))
          ) {
            const metaWriteRel = row.audioRelPath || audioRel;
            if (metaWriteRel) {
              const nextMeta: AudioChunkMetaRecord = meta
                ? {
                    ...meta,
                    normalized: meta.normalized === true,
                    asrNormalizedTo1x: nextAsrNormalized
                  }
                : {
                    version: 1,
                    taskId: id,
                    cardId: row.cardId,
                    playbackRate: clampPlaybackRate(effectiveRow.playbackRate),
                    rawDurationSeconds:
                      positiveNumber(wavDurationSeconds(materialized.audioAbs)) ?? 0,
                    videoStartSeconds: effectiveRow.startSec ?? 0,
                    videoEndSeconds: effectiveRow.endSec ?? effectiveRow.startSec ?? 0,
                    normalized: false,
                    asrNormalizedTo1x: nextAsrNormalized,
                    asrProvider:
                      overrideProvider ?? parseAsrProvider(row.asrProvider) ?? requestedProvider
                  };
              this.writeAudioChunkMeta(ctx, metaWriteRel, nextMeta);
            }
          }
          try {
            if (row.cardId && commitCard) {
              const stillIncomplete = chunkStore
                ? chunkStore
                    .listAudioChunks(task.id, { statuses: ['failed', 'pending'] })
                    .some((item) => item.cardId === row.cardId)
                : false;
              ctx.store.setTranscriptStatus?.(
                commitCard.day,
                row.cardId,
                stillIncomplete ? 'failed' : 'ok',
                null
              );
            }
          } catch {
            // best effort
          }
          newSegments += segments.length;
          succeededChunks += 1;
        } catch (error) {
          if (error instanceof SplitCancelledError) {
            if (isCancelled()) return cancelledResult();
            if (
              error.message === 'superseded' ||
              error.message === 'audio_version_changed' ||
              (row.cardId && cardGen > 0 && !isCurrentCardTranscribe(row.cardId, cardGen))
            ) {
              supersededChunks += 1;
              reconcileSupersededRow(row);
            }
            continue;
          }
          const executedProvider = inferFailedProvider(undefined);
          actualProvider = executedProvider;
          failRow(row, errorMessage(error), cardGen);
        }
      }

      // Legacy fallback (tasks created before task_audio_chunks existed): only
      // cards explicitly tagged with this taskId are eligible.
      for (const card of legacyCards) {
        step += 1;
        if (isCancelled()) return cancelledResult();
        const cardGen = batchCardGens.get(card.id) ?? 0;
        if (cardGen > 0 && !isCurrentCardTranscribe(card.id, cardGen)) {
          supersededChunks += 1;
          continue;
        }
        const initialCheck = verifyCardOwnedByTask(card.id, { requireStrictOwner: true });
        if (!initialCheck.ok) {
          if (initialCheck.reason === 'read_error') {
            failedThisRun += 1;
            errors.push(
              sanitizeUserErrorSummary(
                `${card.id}: 读取卡片失败（${initialCheck.error ?? 'DB error'}）`
              )
            );
          }
          continue;
        }
        if (!isCardAudioCompatible(card.id, initialCheck.card.audio)) {
          supersededChunks += 1;
          continue;
        }
        patchTask(ctx, id, {
          progress: Math.min(95, Math.round(((step - 1) / Math.max(1, processed)) * 95)),
          progressLabel: `语音转写 ${step}/${processed}：${card.id}`,
          asrProvider: overrideProvider ?? task.asrProvider ?? requestedProvider
        });
        if (isCancelled()) return cancelledResult();
        try {
          const audioRel = initialCheck.card.audio ?? '';
          const resolvedAudio = resolveStoreAudioRel(ctx, audioRel);
          if (!resolvedAudio?.exists) {
            const checkBeforeFail = verifyCardOwnedByTask(card.id, { requireStrictOwner: true });
            if (checkBeforeFail.ok && isCurrentCardTranscribe(card.id, cardGen)) {
              failedThisRun += 1;
              errors.push(`${card.id}: 音频文件不存在或无法访问`);
              ctx.store.setTranscriptStatus?.(
                checkBeforeFail.card.day,
                card.id,
                'failed',
                '音频文件不存在'
              );
            }
            continue;
          }
          // Legacy cards carry their own rate sidecar; normalize before ASR the
          // same way chunk rows do (item 310), never after recognition.
          const legacyMeta = this.readAudioChunkMeta(ctx, audioRel);
          const transcodable = await transcodeIfNeeded(
            resolvedAudio.abs,
            card.id,
            card.id,
            step,
            legacyMeta,
            1
          );
          if (!transcodable.ok) {
            failedThisRun += 1;
            errors.push(`${card.id}: ${sanitizeUserErrorSummary(transcodable.error)}`);
            continue;
          }
          const verifyLegacyPreProvider = (): { ok: true } | { ok: false; reason: string } => {
            if (isCancelled()) return { ok: false, reason: 'cancelled' };
            if (cardGen > 0 && !isCurrentCardTranscribe(card.id, cardGen)) {
              return { ok: false, reason: 'superseded' };
            }
            const check = verifyCardOwnedByTask(card.id, { requireStrictOwner: true });
            if (!check.ok) return { ok: false, reason: check.reason };
            if (!isCardAudioCompatible(card.id, check.card.audio)) {
              return { ok: false, reason: 'audio_version_changed' };
            }
            return { ok: true };
          };
          const legacyPre = verifyLegacyPreProvider();
          if (!legacyPre.ok) {
            if (legacyPre.reason === 'cancelled') return cancelledResult();
            if (legacyPre.reason === 'superseded' || legacyPre.reason === 'audio_version_changed') {
              supersededChunks += 1;
            }
            continue;
          }
          const stepChunkDir = path.join(runWorkDir, `legacy-chunks-${step}`);
          fs.mkdirSync(stepChunkDir, { recursive: true });
          const outcome = await transcribeWavChunked(ctx, transcodable.audioAbs, {
            course: sanitizeAsrCourseText(task.course || card.course),
            provider: requestedProvider,
            workDir: stepChunkDir,
            signal: abortController.signal,
            isCancelled,
            beforeChunkTranscribe: verifyLegacyPreProvider,
            enforcePhysicalBounds: task.kind === 'local_video',
            ...(this.options.resolveLocalFallbackProvider
              ? { resolveLocalFallbackProvider: this.options.resolveLocalFallbackProvider }
              : {})
          });
          if (outcome.fallbackChunks && outcome.fallbackChunks > 0) {
            fallbackChunksTotal += outcome.fallbackChunks;
            for (const fb of outcome.fallbackEngines ?? []) fallbackEnginesUsed.add(fb);
          }
          if (isCancelled()) return cancelledResult();
          if (cardGen > 0 && !isCurrentCardTranscribe(card.id, cardGen)) {
            supersededChunks += 1;
            continue;
          }
          if (
            outcome.failedChunks > 0 ||
            (outcome.segments.length === 0 && outcome.errors.length > 0)
          ) {
            const executedProvider = inferFailedProvider(outcome.source);
            actualProvider = executedProvider;
            const postFailCheck = verifyCardOwnedByTask(card.id, { requireStrictOwner: true });
            if (postFailCheck.ok) {
              const safeErr = sanitizeUserErrorSummary(outcome.errors.join('；') || '转写失败');
              failedThisRun += 1;
              errors.push(`${card.id}: ${safeErr}`);
              ctx.store.setTranscriptStatus?.(postFailCheck.card.day, card.id, 'failed', safeErr);
            }
            continue;
          }
          const executedProvider = inferProviderFromSourceText(outcome.source, requestedProvider);
          actualProvider = executedProvider;
          const meta = this.readAudioChunkMeta(ctx, audioRel);
          const uniformRate = uniformConstantRateFromSegments(meta);
          const legacyStart =
            uniformRate?.videoStart ?? meta?.videoStartSeconds ?? card.audioWindowStart ?? 0;
          const remappedOutcome = remapExtensionOrChunkSegments(
            outcome.segments,
            {
              source: card.source === 'extension' ? 'extension-audio' : 'legacy-card',
              startSec: legacyStart,
              playbackRate: uniformRate?.playbackRate ?? meta?.playbackRate ?? 1
            },
            meta,
            transcodable.normalizedTo1x
          );
          const remapped = remappedOutcome.segments;
          const postAsr = verifyCardOwnedByTask(card.id, { requireStrictOwner: true });
          if (!postAsr.ok) continue;
          if (!isCardAudioCompatible(card.id, postAsr.card.audio)) {
            supersededChunks += 1;
            continue;
          }
          ctx.store.setTranscript(postAsr.card.day, card.id, remapped, audioRel, {
            audioWindowStart:
              remappedOutcome.timeBase === 'course_absolute'
                ? null
                : legacyStart,
            audioDurationSeconds:
              positiveNumber(meta?.rawDurationSeconds) ??
              positiveNumber(card.audioDurationSeconds) ??
              (transcodable.converted ? wavDurationSeconds(transcodable.audioAbs) : null),
            transcriptSource: outcome.source || ctx.transcriber.name || 'offline-asr',
            ...(remappedOutcome.timeBase ? { transcriptTimeBase: remappedOutcome.timeBase } : {})
          });
          ctx.store.setTranscriptStatus?.(postAsr.card.day, card.id, 'ok', null);
          const legacyNextAsrNormalized = Boolean(transcodable.normalizedTo1x);
          if (
            meta &&
            task.kind !== 'local_video' &&
            (legacyNextAsrNormalized ||
              (meta.normalized !== true &&
                (meta.asrNormalizedTo1x === true ||
                  Math.abs(clampPlaybackRate(meta.playbackRate) - 1) > 0.05)))
          ) {
            this.writeAudioChunkMeta(ctx, audioRel, {
              ...meta,
              normalized: meta.normalized === true,
              asrNormalizedTo1x: legacyNextAsrNormalized
            });
          }
          newSegments += remapped.length;
          succeededChunks += 1;
        } catch (error) {
          if (error instanceof SplitCancelledError) {
            if (isCancelled()) return cancelledResult();
            if (
              error.message === 'superseded' ||
              error.message === 'audio_version_changed' ||
              (cardGen > 0 && !isCurrentCardTranscribe(card.id, cardGen))
            ) {
              supersededChunks += 1;
            }
            continue;
          }
          const executedProvider = inferFailedProvider(undefined);
          actualProvider = executedProvider;
          const safeMessage = sanitizeUserErrorSummary(errorMessage(error)) || '转写失败';
          try {
            if (isCurrentCardTranscribe(card.id, cardGen)) {
              const postFail = verifyCardOwnedByTask(card.id, { requireStrictOwner: true });
              if (postFail.ok) {
                failedThisRun += 1;
                errors.push(`${card.id}: ${safeMessage}`);
                ctx.store.setTranscriptStatus?.(postFail.card.day, card.id, 'failed', safeMessage);
              }
            } else {
              supersededChunks += 1;
            }
          } catch {
            // best effort
          }
        }
      }
      if (isCancelled()) return cancelledResult();
      const provider = actualProvider;
      const providerLabel = formatProviderLabel(actualProvider);

      // Astra R2 B1: filter out any historical conflicting chunk rows owned by a foreign task.
      const rawUpdatedRows = chunkStore ? chunkStore.listAudioChunks(id) : [];
      const updatedRows = rawUpdatedRows.filter((row) => {
        if (!row.cardId) return true;
        const lookup = readLiveCardStrict(row.cardId);
        return !lookup.ok || !lookup.card?.taskId || lookup.card.taskId === id;
      });
      const localVideoRows = updatedRows.filter((row) => row.source === 'local-video-split');
      if (localVideoRows.length > 0) {
        const rowsByCard = new Map<string, TaskAudioChunkRecord[]>();
        for (const localRow of localVideoRows) {
          if (!localRow.cardId) continue;
          const list = rowsByCard.get(localRow.cardId);
          if (list) list.push(localRow);
          else rowsByCard.set(localRow.cardId, [localRow]);
        }
        for (const [localCardId, cardRows] of rowsByCard) {
          const localLookup = readLiveCardStrict(localCardId);
          const localCard = localLookup.ok ? localLookup.card : null;
          if (!localCard?.audio) continue;
          // Only update an existing coverage sidecar when this run produced a
          // new/reconciled transcript result; an all-failed retry leaves existing
          // transcript text untouched and must not erase previously valid ranges.
          refreshLocalCardCoverageSidecar(
            localCard,
            cardRows,
            succeededChunks > 0 || reconciledChunks > 0
          );
          try {
            const stillIncomplete = cardRows.some(
              (row) => row.status === 'failed' || row.status === 'pending'
            );
            ctx.store.setTranscriptStatus?.(
              localCard.day,
              localCard.id,
              stillIncomplete ? 'failed' : 'ok',
              null
            );
          } catch {
            // best effort
          }
        }
      }
      const memberCardsForStats = (() => {
        try {
          return cardsForTask(allCards, task).filter((card) => !card.taskId || card.taskId === id);
        } catch {
          return [] as CardWithMeta[];
        }
      })();
      const cardIds = new Set<string>();
      for (const card of memberCardsForStats) cardIds.add(card.id);
      for (const cardId of taskMemberCardIdsOf(task)) cardIds.add(cardId);
      for (const row of updatedRows) if (row.cardId) cardIds.add(row.cardId);
      for (const card of legacyCards) cardIds.add(card.id);
      let segmentCount = 0;
      for (const cardId of cardIds) {
        const lookup = readLiveCardStrict(cardId);
        if (lookup.ok && lookup.card && (!lookup.card.taskId || lookup.card.taskId === id)) {
          segmentCount += lookup.card.transcript.length;
        }
      }
      const packForCounts = this.buildTaskPack(ctx, ctx.tasks.getTask(id) ?? task);
      const frameCountForCounts = packForCounts?.manifest.counts.scenes ?? task.frameCount;
      if (packForCounts) segmentCount = packForCounts.manifest.counts.segments;
      let remaining: number;
      let failedCount: number;
      if (chunkStore) {
        const pendingCount = updatedRows.filter((row) => row.status === 'pending').length;
        const failedRows = updatedRows.filter((row) => row.status === 'failed').length;
        // A05/A09: pending and failed are mutually exclusive counters.
        remaining = pendingCount;
        failedCount = failedRows;
      } else {
        const legacyRemaining = legacyCards.filter((card) => {
          const lookup = readLiveCardStrict(card.id);
          return lookup.ok && lookup.card ? lookup.card.transcript.length === 0 : false;
        }).length;
        failedCount = Math.min(legacyRemaining, failedThisRun);
        remaining = Math.max(0, legacyRemaining - failedCount);
      }
      const outstanding = remaining + failedCount;
      const preservedAudioSeconds = resolveRecordedAudioSeconds(
        task,
        memberCardsForStats,
        updatedRows,
        (rel) => {
          const meta = rel ? this.readAudioChunkMeta(ctx, rel) : null;
          return positiveNumber(meta?.rawDurationSeconds);
        }
      );
      const hasAudio =
        task.hasAudio === true ||
        preservedAudioSeconds > 0 ||
        updatedRows.length > 0 ||
        memberCardsForStats.some((card) => Boolean(card.audio));
      const playbackRateStats: PlaybackRateChunkStat[] =
        updatedRows.length > 0
          ? updatedRows.map((row) => {
              const meta = row.audioRelPath ? this.readAudioChunkMeta(ctx, row.audioRelPath) : null;
              const uniformRate = uniformConstantRateFromSegments(meta);
              const playbackRate =
                uniformRate?.playbackRate ??
                clampPlaybackRate(meta?.playbackRate ?? row.playbackRate ?? 1);
              const startSec =
                meta &&
                Number.isFinite(meta.videoStartSeconds) &&
                Number.isFinite(meta.videoEndSeconds) &&
                meta.videoEndSeconds > meta.videoStartSeconds
                  ? meta.videoStartSeconds
                  : row.startSec;
              const endSec =
                meta &&
                Number.isFinite(meta.videoStartSeconds) &&
                Number.isFinite(meta.videoEndSeconds) &&
                meta.videoEndSeconds > meta.videoStartSeconds
                  ? meta.videoEndSeconds
                  : row.endSec;
              const fallbackVideoSpanSeconds =
                meta && Number.isFinite(meta.rawDurationSeconds) && meta.rawDurationSeconds > 0
                  ? meta.rawDurationSeconds * playbackRate
                  : undefined;
              return { playbackRate, startSec, endSec, fallbackVideoSpanSeconds };
            })
          : memberCardsForStats
              .filter((card) => Boolean(card.audio))
              .map((card) => {
                const meta = card.audio ? this.readAudioChunkMeta(ctx, card.audio) : null;
                const uniformRate = uniformConstantRateFromSegments(meta);
                const playbackRate =
                  uniformRate?.playbackRate ?? clampPlaybackRate(meta?.playbackRate ?? 1);
                const startSec =
                  meta &&
                  Number.isFinite(meta.videoStartSeconds) &&
                  Number.isFinite(meta.videoEndSeconds) &&
                  meta.videoEndSeconds > meta.videoStartSeconds
                    ? meta.videoStartSeconds
                    : card.audioWindowStart;
                const endSec =
                  meta &&
                  Number.isFinite(meta.videoStartSeconds) &&
                  Number.isFinite(meta.videoEndSeconds) &&
                  meta.videoEndSeconds > meta.videoStartSeconds
                    ? meta.videoEndSeconds
                    : card.audioWindowStart !== null && card.audioDurationSeconds !== null
                      ? card.audioWindowStart + card.audioDurationSeconds
                      : null;
                const fallbackVideoSpanSeconds =
                  meta && Number.isFinite(meta.rawDurationSeconds) && meta.rawDurationSeconds > 0
                    ? meta.rawDurationSeconds * playbackRate
                    : (positiveNumber(card.audioDurationSeconds) ?? undefined);
                return { playbackRate, startSec, endSec, fallbackVideoSpanSeconds };
              });
      const rateClause = buildPlaybackRateClause(playbackRateStats);
      const audioClause =
        preservedAudioSeconds > 0
          ? rateClause
            ? `已录制 ${preservedAudioSeconds}s（${rateClause}）`
            : `已录制 ${preservedAudioSeconds}s`
          : hasAudio
            ? rateClause
              ? `有录音（时长未知；${rateClause}）`
              : '有录音（时长未知）'
            : '';
      const effectiveProcessed = Math.max(0, processed - supersededChunks);
      const supersededOnly =
        supersededChunks > 0 &&
        succeededChunks === 0 &&
        failedThisRun === 0 &&
        reconciledChunks === 0;
      const reconciledOnly = effectiveProcessed === 0 && reconciledChunks > 0 && !supersededOnly;
      const allAttemptsFailed =
        effectiveProcessed > 0 && failedThisRun > 0 && succeededChunks === 0;
      const { baseNote, priorAsrSection } = stripOfflineAsrCoverageSection(task.coverageNote);
      const aggregatedStats = mergeAsrErrorsIntoAggregatedStats(
        task.asrErrorStatsJson,
        priorAsrSection,
        errors
      );
      const serializedAsrErrorStats = serializeAsrErrorStats(aggregatedStats);
      const aggregatedErrorSummary = formatAggregatedAsrErrors(aggregatedStats, 240);
      const rawPartialErrorSummary =
        errors.length > 0 ? sanitizeUserErrorSummary(errors.slice(0, 3).join('；'), 300) : '';
      const coverageErrorSummary = aggregatedErrorSummary || rawPartialErrorSummary;
      const fullSanitizedError =
        errors.length > 0 ? sanitizeUserErrorSummary(errors.join('；'), 1000) : '';
      const fallbackClause =
        fallbackChunksTotal > 0
          ? `；其中 ${fallbackChunksTotal} 段已自动由本机引擎${
              fallbackEnginesUsed.size > 0
                ? `（${[...fallbackEnginesUsed].map((e) => asrProviderLabel(e)).join('、')}）`
                : ''
            }兜底转写`
          : '';
      const notePrefix =
        !allAttemptsFailed && audioClause
          ? audioClause
          : baseNote || audioClause;
      const rawCoverageNote =
        supersededOnly || reconciledOnly
          ? task.coverageNote
          : allAttemptsFailed
            ? `${notePrefix ? `${notePrefix}；` : ''}离线 ASR 失败（${providerLabel}）：处理 ${effectiveProcessed} 段音频均未成功。${coverageErrorSummary}`
            : errors.length === 0
              ? `${notePrefix ? `${notePrefix}；` : ''}离线 ASR 完成（${providerLabel}）：处理 ${effectiveProcessed} 段音频，新增 ${newSegments} 段转写${fallbackClause}；本讲共 ${segmentCount} 段转写。`
              : `${notePrefix ? `${notePrefix}；` : ''}离线 ASR 部分完成（${providerLabel}）：处理 ${effectiveProcessed} 段音频，成功 ${succeededChunks} 段、失败 ${failedThisRun} 段，新增 ${newSegments} 段转写${fallbackClause}；仍有 ${outstanding} 段未完成（可再次重试）；本讲共 ${segmentCount} 段转写。失败 ${failedThisRun} 段：${coverageErrorSummary}`;
      const coverageNote =
        typeof rawCoverageNote === 'string' && rawCoverageNote.length > 600
          ? `${rawCoverageNote.slice(0, 597)}…`
          : rawCoverageNote;
      const progressLabel = supersededOnly
        ? '离线 ASR：已有更新的单卡转写，已跳过过期批次'
        : reconciledOnly
          ? '离线 ASR：已同步既有转写'
          : allAttemptsFailed
            ? '离线 ASR 失败（可重试）'
            : errors.length > 0
              ? '离线 ASR 部分完成（可重试未完成段）'
              : '离线 ASR 完成，等待 Agent 蒸馏';
      // P1-04: re-verify right before the batch commits its final task summary.
      // A live capture session now owns the task generation; abort the summary
      // write instead of overwriting live counters with stale ASR results.
      if (this.isTaskActivelyCapturing(id)) {
        return {
          ok: false,
          task: ctx.tasks.getTask(id) ?? task,
          error: '实时采集已接管该任务，本次离线转写结果未覆盖实时计数'
        };
      }
      const updated = patchTask(ctx, id, {
        asrProvider: overrideProvider ?? task.asrProvider ?? requestedProvider,
        ...(succeededChunks > 0 || reconciledChunks > 0
          ? { draftGenerationSeq: (ctx.tasks.getTask(id)?.draftGenerationSeq ?? 0) + 1 }
          : {}),
        status: allAttemptsFailed ? 'failed' : 'ready_for_agent',
        progress: errors.length > 0 ? 95 : 100,
        progressLabel,
        pendingAudioChunks: remaining,
        failedAudioChunks: failedCount,
        audioChunkCount: chunkStore ? updatedRows.length : (task.audioChunkCount ?? 0),
        frameCount: frameCountForCounts,
        segmentCount: allAttemptsFailed ? task.segmentCount : segmentCount,
        audioRecordedSeconds:
          preservedAudioSeconds > 0 ? preservedAudioSeconds : (task.audioRecordedSeconds ?? null),
        hasAudio,
        coverageNote,
        ...(serializedAsrErrorStats !== null
          ? { asrErrorStatsJson: serializedAsrErrorStats }
          : {}),
        error: fullSanitizedError || null
      });
      if (this.session && this.session.taskId === id) {
        this.session.pendingAudioChunks = remaining;
        this.session.failedAudioChunks = failedCount;
        this.session.transcribedSegments += newSegments;
      }
      ctx.events.emit('cards:changed', { day: task.day });
      if (!updated) return { ok: false, error: `任务更新失败：${id}` };
      const processedChunks = reconciledOnly ? reconciledChunks : effectiveProcessed;
      const succeededTotal = reconciledOnly ? reconciledChunks : succeededChunks;
      if (allAttemptsFailed) {
        const errorText = fullSanitizedError || '所有音频段转写均失败';
        return {
          ok: false,
          task: updated,
          processedChunks,
          succeededChunks: 0,
          failedChunks: failedThisRun,
          newSegments,
          usedProvider: provider,
          usedProviderLabel: providerLabel,
          error: errorText,
          message: `离线转写失败（${providerLabel}）：处理 ${effectiveProcessed} 段音频，全部 ${failedThisRun} 段失败（${errorText}）。`
        };
      }
      if (supersededOnly) {
        return {
          ok: true,
          task: updated,
          processedChunks: 0,
          succeededChunks: 0,
          failedChunks: 0,
          newSegments: 0,
          usedProvider: provider,
          usedProviderLabel: providerLabel,
          message: `已有更新的单卡转写完成，本次离线批次已跳过 ${supersededChunks} 段过期项。`
        };
      }
      const message = reconciledOnly
        ? `离线转写（${providerLabel}）：已同步 ${reconciledChunks} 段既有转写。`
        : errors.length === 0
          ? `离线转写完成（${providerLabel}）：处理 ${effectiveProcessed} 段音频，新增 ${newSegments} 句转写${preservedAudioSeconds > 0 ? `，录音时长 ${preservedAudioSeconds}s` : ''}。`
          : `离线转写部分完成（${providerLabel}）：处理 ${effectiveProcessed} 段音频，成功 ${succeededChunks} 段、失败 ${failedThisRun} 段，新增 ${newSegments} 句转写；仍有 ${outstanding} 段待重试（${rawPartialErrorSummary}）。`;
      return {
        ok: true,
        task: updated,
        processedChunks,
        succeededChunks: succeededTotal,
        failedChunks: failedThisRun,
        newSegments,
        usedProvider: provider,
        usedProviderLabel: providerLabel,
        ...(errors.length > 0 ? { error: rawPartialErrorSummary } : {}),
        message
      };
    } finally {
      signal?.removeEventListener('abort', onSignalAbort);
      if (runWorkDir) {
        try {
          fs.rmSync(runWorkDir, { recursive: true, force: true });
        } catch {
          // best effort temp cleanup
        }
      }
      if (this.runningOfflineAsr.get(id) === token) this.runningOfflineAsr.delete(id);
    }
  }

  private draftMaterialLedger(ctx: PluginKernelContext, task: DistillTask) {
    return buildTaskMaterialLedger(ctx.store, ctx.tasks, task);
  }

  private async draftMaterialVersion(ctx: PluginKernelContext, task: DistillTask): Promise<string> {
    const ledger = this.draftMaterialLedger(ctx, task);
    const identities: Array<[string, string]> = [];
    const resolvedByImage = new Map<string, string>();
    let rootLexical = '';
    let rootReal = '';
    if (ledger.images.length > 0) {
      rootLexical = path.resolve(ctx.store.root);
      rootReal = fs.realpathSync(ctx.store.root);
      for (const image of ledger.images) {
        const resolved = path.resolve(ctx.store.resolveAsset(image));
        if (!resolved) throw new Error('相关画面路径无效');
        if (resolved === rootLexical || !resolved.startsWith(rootLexical + path.sep)) {
          throw new Error('相关画面文件不在素材库中');
        }
        resolvedByImage.set(image, resolved);
      }
    }

    // Bound concurrent async file reads so a lesson with many frames neither
    // floods descriptors nor blocks the main thread on synchronous full-file IO.
    const realByResolved = new Map<string, string>();
    for (const resolved of [...new Set(resolvedByImage.values())].sort()) {
      const real = fs.realpathSync(resolved);
      if (
        real === rootReal ||
        !real.startsWith(rootReal + path.sep) ||
        !fs.statSync(real).isFile()
      ) {
        throw new Error('相关画面文件不在素材目录或为非法文件');
      }
      realByResolved.set(resolved, real);
    }
    const uniqueRealPaths = [...new Set(realByResolved.values())].sort();

    const digests = new Map<string, { stat: fs.BigIntStats; digest: string }>();
    let cursor = 0;
    const worker = async (): Promise<void> => {
      const buffer = Buffer.allocUnsafe(256 * 1024);
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= uniqueRealPaths.length) return;
        const real = uniqueRealPaths[index]!;
        const file = await fs.promises.open(
          real,
          fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
        );
        try {
          const stat = await file.stat({ bigint: true });
          if (!stat.isFile() || stat.size === 0n || !hasReadableBits(stat)) {
            throw new Error('相关画面文件缺失或不可读');
          }
          const hash = crypto.createHash('sha256');
          let size = 0n;
          for (;;) {
            const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
            if (bytesRead === 0) break;
            hash.update(buffer.subarray(0, bytesRead));
            size += BigInt(bytesRead);
            if (size > stat.size) throw new Error('读取期间画面文件已变化');
          }
          if (size !== stat.size) throw new Error('读取期间画面文件已变化');
          digests.set(real, { stat, digest: hash.digest('hex') });
        } finally {
          await file.close();
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, uniqueRealPaths.length) }, () => worker()));

    for (const image of ledger.images) {
      const real = realByResolved.get(resolvedByImage.get(image)!)!;
      const entry = digests.get(real);
      if (!entry || !sameFrameStat(entry.stat, fs.statSync(real, { bigint: true }))) {
        throw new Error('读取期间画面文件已变化');
      }
      identities.push([image, entry.digest]);
    }
    const live = ctx.tasks.getTask(task.id);
    if (
      !live ||
      (live.draftGenerationSeq ?? 0) !== (task.draftGenerationSeq ?? 0) ||
      live.status === 'cancelled' ||
      this.draftMaterialLedger(ctx, live).version !== ledger.version
    ) {
      throw new Error('校验期间任务素材已变化');
    }
    for (const real of uniqueRealPaths) {
      if (!sameFrameStat(digests.get(real)!.stat, fs.statSync(real, { bigint: true }))) {
        throw new Error('读取期间画面文件已变化');
      }
    }
    return (
      FRAME_BOUND_MATERIAL_PREFIX + hashVaultContent(JSON.stringify([ledger.version, identities]))
    );
  }

  /** Read-only frame-bound material fingerprint for publish recovery verification. */
  getDraftMaterialVersion(task: DistillTask): string | null {
    const ctx = this.requireContext();
    if (!ctx) return null;
    try {
      return computeFrameBoundMaterialVersionSync(ctx.store, ctx.tasks, task);
    } catch {
      return null;
    }
  }

  async generateAiDraft(
    taskId: string,
    options?: {
      expectedPackId?: string | null;
      expectedGenerationSeq?: number;
      minGenerationSeq?: number;
      allowConcurrent?: boolean;
    }
  ): Promise<AiDraftResult> {
    const ctx = this.requireContext();
    const id = nonEmpty(taskId);
    if (!id) return { ok: false, taskId: '', error: '缺少任务 ID' };
    if (!ctx) return { ok: false, taskId: id, error: 'video-distill 插件尚未初始化' };
    const task = ctx.tasks.getTask(id);
    if (!task) return { ok: false, taskId: id, error: `任务不存在：${id}` };
    if (!this.options.generateAiDraft) {
      return { ok: false, taskId: id, error: 'AI 预整理尚未就绪' };
    }
    if (task.status === 'cancelled' || task.status === 'distilled') {
      return { ok: false, taskId: id, error: `任务当前状态为 ${task.status}，不再生成私有初稿` };
    }
    const gate = enterTaskOperationGate('video-distill-task', id, 'generateAiDraft', 'draft', {
      allowConcurrent:
        options?.allowConcurrent === true &&
        getActiveTaskOperation('video-distill-task', id) === null
    });
    if (!gate.ok) {
      return { ok: false, taskId: id, error: gate.error };
    }
    let claimedGeneration = false;
    const operation = gate.run(async (): Promise<AiDraftResult> => {
      const liveBefore = ctx.tasks.getTask(id);
      if (!liveBefore) return { ok: false, taskId: id, error: `任务不存在：${id}` };
      if (liveBefore.status === 'cancelled' || liveBefore.status === 'distilled') {
        return {
          ok: false,
          taskId: id,
          error: `任务当前状态为 ${liveBefore.status}，不再生成私有初稿`
        };
      }
      const expectedPackId =
        options && 'expectedPackId' in options
          ? (options.expectedPackId ?? null)
          : (liveBefore.packId ?? null);
      if ((liveBefore.packId ?? null) !== expectedPackId) {
        return {
          ok: false,
          taskId: id,
          error: '任务素材包绑定已变更，已拒绝按旧素材上下文生成草稿'
        };
      }
      const currentSeq = liveBefore.draftGenerationSeq ?? 0;
      if (
        options?.expectedGenerationSeq !== undefined &&
        currentSeq !== options.expectedGenerationSeq
      ) {
        return {
          ok: false,
          taskId: id,
          error: '该任务的草稿生成代次已推进，本次请求已被更新的请求取代'
        };
      }
      if (options?.minGenerationSeq !== undefined && currentSeq < options.minGenerationSeq) {
        return {
          ok: false,
          taskId: id,
          error: '该任务的草稿生成代次已过期，请基于最新素材重新发起'
        };
      }

      const taskStoreExt = ctx.tasks as unknown as {
        claimDraftGenerationSeq?: (taskId: string, expectedPackId: string | null) => number | null;
        updateDraftPointerIfCurrent?: (input: {
          id: string;
          expectedPackId: string | null;
          expectedGenerationSeq: number;
          aiDraftPath: string;
          aiDraftModel: string | null;
          aiDraftAt: string;
        }) => boolean;
      };
      let generationSeq = currentSeq + 1;
      let materialVersion: string;
      try {
        materialVersion = await this.draftMaterialVersion(ctx, liveBefore);
        const current = ctx.tasks.getTask(id);
        if (
          !current ||
          (current.draftGenerationSeq ?? 0) !== currentSeq ||
          (current.packId ?? null) !== expectedPackId ||
          current.status === 'cancelled' ||
          current.status === 'distilled'
        ) {
          return { ok: false, taskId: id, error: '领取草稿代次前任务已变化' };
        }
        if (typeof taskStoreExt.claimDraftGenerationSeq === 'function') {
          const claimed = taskStoreExt.claimDraftGenerationSeq(id, expectedPackId);
          if (claimed === null) {
            return {
              ok: false,
              taskId: id,
              error: '任务状态或素材包绑定已变化，未能领取草稿生成代次'
            };
          }
          generationSeq = claimed;
        } else {
          patchTask(ctx, id, { draftGenerationSeq: generationSeq });
        }
      } catch (error) {
        return { ok: false, taskId: id, error: `无法领取草稿代次：${errorMessage(error)}` };
      }

      claimedGeneration = true;
      const draftsDir = defaultDraftsDir(ctx.store.root);
      const taskForGeneration: DistillTask = { ...liveBefore, packId: expectedPackId };
      // P0-5: private drafts dir only; defer latest.json advancement until AFTER
      // the LLM returns and live (taskId, packId, generationSeq) is re-verified.
      const result = await withPrivateDraftScope(
        draftsDir,
        () =>
          this.options.generateAiDraft!(taskForGeneration, {
            strictPackBinding: true,
            packIdOverride: expectedPackId,
            generationSeq,
            deferLatestPointer: true
          }),
        {
          deferLatestPointer: true,
          packIdOverride: expectedPackId,
          generationSeq
        }
      );
      if (!result.ok) return result;
      if (result.taskId && result.taskId !== id) {
        return { ok: false, taskId: id, error: 'AI 草稿返回的 taskId 与当前任务不一致，已丢弃' };
      }
      const draftMarkdown = stripDraftFrontmatter(result.draftMarkdown ?? '').trim();
      if (!draftMarkdown) {
        return { ok: false, taskId: id, error: 'AI 模型返回了空内容' };
      }

      const liveAfter = ctx.tasks.getTask(id);
      if (!liveAfter) {
        return { ok: false, taskId: id, error: '任务在生成过程中被移除，已丢弃本次结果' };
      }
      if (liveAfter.status === 'cancelled' || liveAfter.status === 'distilled') {
        return {
          ok: false,
          taskId: id,
          error: `任务在生成过程中变为 ${liveAfter.status} 状态，本次结果已丢弃`
        };
      }
      if ((liveAfter.packId ?? null) !== expectedPackId) {
        return {
          ok: false,
          taskId: id,
          packId: liveAfter.packId ?? null,
          error: '任务素材包绑定在生成过程中已变化，本次结果未推进最新指针以防错写'
        };
      }
      if ((liveAfter.draftGenerationSeq ?? 0) !== generationSeq) {
        return {
          ok: false,
          taskId: id,
          packId: expectedPackId,
          error: '已有更新一代的 AI 初稿生成（或素材包已变更），本次迟到结果已丢弃'
        };
      }

      if (
        getActiveTaskOperation('video-distill-task', id)?.kind === 'backfill' ||
        this.runningOfflineAsr.has(id) ||
        (await this.draftMaterialVersion(ctx, liveAfter)) !== materialVersion
      ) {
        return { ok: false, taskId: id, error: '生成期间素材已变化，请重新生成草稿' };
      }

      const model = result.model ?? '';
      let saved: ReturnType<typeof writePrivateDraftVersion>;
      try {
        saved = writePrivateDraftVersion({
          draftsDir,
          taskId: id,
          model,
          draftMarkdown,
          packId: expectedPackId,
          generationSeq,
          materialVersion,
          advanceLatest: false
        });
      } catch (error) {
        return {
          ok: false,
          taskId: id,
          error: `写入私有 AI 草稿失败：${errorMessage(error)}`
        };
      }

      // The SQLite CAS is the final commit. A failure on either side of the
      // pointer rename leaves no committed row for this generation.
      try {
        writePrivateDraftLatestPointer({
          latestMetaPath: privateDraftLatestMetaPath(draftsDir, id),
          pointer: {
            version: 1,
            taskId: id,
            packId: expectedPackId,
            draftGenerationSeq: generationSeq,
            materialVersion,
            draftId: saved.draftId,
            draftHash: saved.draftHash,
            draftPath: saved.draftPath,
            model,
            createdAt: saved.createdAt
          },
          isStillCurrent: () => {
            const live = ctx.tasks.getTask(id);
            return Boolean(
              live &&
              (live.packId ?? null) === expectedPackId &&
              (live.draftGenerationSeq ?? 0) === generationSeq
            );
          }
        });
      } catch (error) {
        return {
          ok: false,
          taskId: id,
          error: `推进私有草稿最新指针失败：${errorMessage(error)}`
        };
      }

      let committed = false;
      if (typeof taskStoreExt.updateDraftPointerIfCurrent === 'function') {
        committed = taskStoreExt.updateDraftPointerIfCurrent({
          id,
          expectedPackId,
          expectedGenerationSeq: generationSeq,
          aiDraftPath: saved.draftPath,
          aiDraftModel: model || null,
          aiDraftAt: saved.createdAt
        });
      } else {
        const still = ctx.tasks.getTask(id);
        committed =
          Boolean(still) &&
          (still?.packId ?? null) === expectedPackId &&
          (still?.draftGenerationSeq ?? generationSeq) === generationSeq;
        if (committed) {
          patchTask(ctx, id, {
            aiDraftPath: saved.draftPath,
            aiDraftModel: model || null,
            aiDraftAt: saved.createdAt
          });
        }
      }
      if (!committed) {
        return {
          ok: false,
          taskId: id,
          error: '提交草稿指针时任务素材包或代次已变化，本次迟到结果未生效'
        };
      }
      return {
        ok: true,
        taskId: id,
        packId: expectedPackId,
        draftGenerationSeq: generationSeq,
        draftPath: saved.draftPath,
        draftId: saved.draftId,
        draftHash: saved.draftHash,
        draftMarkdown,
        publishedToVault: false,
        requiresConfirm: true,
        model: result.model,
        chars: result.chars ?? draftMarkdown.length
      };
    });
    return operation
      .catch((error: unknown): AiDraftResult => ({
        ok: false,
        taskId: id,
        error: `提交私有 AI 草稿失败：${errorMessage(error)}`
      }))
      .finally(() => {
        if (claimedGeneration) ctx.events.emit('tasks:changed', { taskId: id });
      });
  }

  async readAiDraft(taskId: string): Promise<AiDraftResult> {
    const ctx = this.requireContext();
    const id = nonEmpty(taskId);
    if (!id) return { ok: false, taskId: id, error: '缺少任务 ID' };
    if (!ctx) return { ok: false, taskId: id, error: 'video-distill 插件尚未初始化' };
    const current = await this.readCurrentAiDraft(ctx, id);
    const task = ctx.tasks.getTask(id);
    if (task && task.status !== 'distilled' && task.status !== 'cancelled') {
      const notesVault = new NotesVault(ctx.vaultRoot);
      const draftsDir = defaultDraftsDir(ctx.store.root);
      const recovery = inspectVaultPublishRecovery({
        vault: notesVault,
        draftsDir,
        taskId: id,
        livePackId: task.packId ?? null,
        taskStatus: task.status,
        task,
        getMaterialVersion: (t) => this.getDraftMaterialVersion(t)
      });
      if (recovery.state === 'recoverable' && !recovery.intent.runId && !recovery.intent.source) {
        return {
          ...current,
          publishRecoveryPending: {
            relPath: recovery.relPath,
            draftHash: recovery.draftHash,
            ...(recovery.intent.draftId ? { draftId: recovery.intent.draftId } : {}),
            receiptSaved: Boolean(recovery.intent.receipt)
          }
        };
      }
    }
    return current;
  }

  private async readCurrentAiDraft(ctx: PluginKernelContext, id: string): Promise<AiDraftResult> {
    const task = ctx.tasks.getTask(id);
    if (!task) return { ok: false, taskId: id, error: `任务不存在：${id}` };
    const draftsDir = defaultDraftsDir(ctx.store.root);
    if (
      getActiveTaskOperation('video-distill-task', id)?.kind === 'backfill' ||
      this.runningOfflineAsr.has(id)
    ) {
      return { ok: false, taskId: id, error: '素材更新尚未完成，暂不能审阅当前草稿' };
    }
    const pointer = readPrivateDraftPointer(draftsDir, id);
    // Old private files remain readable as history. A split or missing modern
    // pointer never falls back to a historical snapshot.
    const legacyPath = pointer
      ? privateDraftVersionPath(draftsDir, id, pointer.draftHash)
      : privateDraftFilePath(draftsDir, id);
    if (
      task.aiDraftPath === legacyPath &&
      (!pointer ||
        (pointer.draftPath === legacyPath && !pointer.draftId && !pointer.materialVersion)) &&
      (task.draftGenerationSeq ?? 0) === (pointer?.draftGenerationSeq ?? 0)
    ) {
      const history = readPrivateAiDraft(draftsDir, id);
      if (history.ok && history.draftPath === task.aiDraftPath) {
        return { ...history, publishedToVault: false, requiresConfirm: false };
      }
    }
    const stale = {
      ok: false,
      taskId: id,
      staleDraft: true,
      error: '暂无匹配当前素材的已提交草稿，请重新生成'
    };
    if (
      !pointer?.draftId ||
      pointer.taskId !== id ||
      pointer.packId !== (task.packId ?? null) ||
      pointer.draftGenerationSeq !== task.draftGenerationSeq ||
      pointer.draftPath !== task.aiDraftPath ||
      pointer.createdAt !== task.aiDraftAt ||
      (pointer.model || null) !== (task.aiDraftModel ?? null) ||
      task.status === 'cancelled'
    )
      return stale;
    try {
      if (!pointer.materialVersion?.startsWith(FRAME_BOUND_MATERIAL_PREFIX)) {
        // Bound to the pre-frame-fingerprint ledger only: readable as history,
        // never confirmable or publishable without re-binding to current bytes.
        const draftMarkdown = readBoundPrivateDraft(draftsDir, pointer);
        if (!draftMarkdown) return stale;
        return {
          ok: true,
          taskId: id,
          packId: pointer.packId,
          draftGenerationSeq: pointer.draftGenerationSeq,
          draftPath: pointer.draftPath,
          draftId: pointer.draftId,
          draftHash: pointer.draftHash,
          draftMarkdown,
          publishedToVault: false,
          requiresConfirm: false,
          model: pointer.model,
          chars: draftMarkdown.length
        };
      }
      if (pointer.materialVersion !== (await this.draftMaterialVersion(ctx, task))) return stale;
      if (
        getActiveTaskOperation('video-distill-task', id)?.kind === 'backfill' ||
        this.runningOfflineAsr.has(id) ||
        readPrivateDraftPointer(draftsDir, id)?.draftId !== pointer.draftId
      )
        return stale;
      const draftMarkdown = readBoundPrivateDraft(draftsDir, pointer);
      if (!draftMarkdown) return stale;
      return {
        ok: true,
        taskId: id,
        packId: pointer.packId,
        draftGenerationSeq: pointer.draftGenerationSeq,
        draftPath: pointer.draftPath,
        draftId: pointer.draftId,
        draftHash: pointer.draftHash,
        draftMarkdown,
        publishedToVault: false,
        requiresConfirm: true,
        model: pointer.model,
        chars: draftMarkdown.length
      };
    } catch (error) {
      return { ...stale, error: `无法校验当前草稿：${errorMessage(error)}` };
    }
  }

  async publishAiDraft(
    input: PublishAiDraftInput & { runId?: string; pipelineId?: string }
  ): Promise<AiDraftResult> {
    const ctx = this.requireContext();
    const id = nonEmpty(input?.taskId);
    if (!id) return { ok: false, taskId: '', error: '缺少任务 ID' };
    if (!ctx) return { ok: false, taskId: id, error: 'video-distill 插件尚未初始化' };
    const gate = enterTaskOperationGate('video-distill-task', id, 'publishAiDraft', 'publish');
    if (!gate.ok) {
      return { ok: false, taskId: id, error: gate.error };
    }
    return gate.run(() => this.publishAiDraftExclusive(ctx, id, input));
  }

  private async publishAiDraftExclusive(
    ctx: PluginKernelContext,
    id: string,
    input: PublishAiDraftInput & { runId?: string; pipelineId?: string }
  ): Promise<AiDraftResult> {
    const task = ctx.tasks.getTask(id);
    if (!task) return { ok: false, taskId: id, error: `任务不存在：${id}` };
    if (
      input.expectedPackId !== undefined &&
      (task.packId ?? null) !== (input.expectedPackId ?? null)
    ) {
      return {
        ok: false,
        taskId: id,
        conflict: true,
        error: '任务素材包绑定与预期不一致，已阻止将草稿写入其他素材包对应的笔记'
      };
    }
    const expected = nonEmpty(input.expectedDraftHash).toLowerCase();
    if (task.status === 'cancelled' || task.status === 'distilled') {
      return {
        ok: false,
        taskId: id,
        staleDraft: task.status === 'cancelled',
        error:
          task.status === 'cancelled'
            ? '任务已取消，草稿不可发布'
            : '任务已完成，请在 Vault 查阅成品'
      };
    }
    const draftsDir = defaultDraftsDir(ctx.store.root);
    const notesVault = new NotesVault(ctx.vaultRoot);
    try {
      notesVault.init();
    } catch {
      // NotesVault.init is idempotent; writeNote will surface real IO errors.
    }
    if (input.mode === 'new_copy' || input.mode === 'overwrite') {
      return { ok: false, taskId: id, error: '每个任务发布一篇笔记；请在 Vault 中编辑已有成品' };
    }
    const currentTask = ctx.tasks.getTask(id);
    if (
      !currentTask ||
      currentTask.packId !== task.packId ||
      currentTask.status === 'cancelled' ||
      currentTask.status === 'distilled'
    ) {
      return { ok: false, taskId: id, error: '任务素材已变更，请重新核对草稿' };
    }
    const subject = currentTask.subject.trim() || '未分类';
    const course = currentTask.course.trim() || '未命名课程';
    const lesson = currentTask.lesson.trim() || currentTask.title.trim() || '未命名讲次';
    const expectedRelPath = notesVault.noteRelPath(subject, course, lesson, 'other');
    const recovery = inspectVaultPublishRecovery({
      vault: notesVault,
      draftsDir,
      taskId: id,
      livePackId: currentTask.packId ?? null,
      taskStatus: currentTask.status,
      task: currentTask,
      getMaterialVersion: (t) => this.getDraftMaterialVersion(t)
    });
    // Recovery of an already-linked write uses its original intent, exclusive file
    // identity, receipt/proof and material (including frame byte) version — never a
    // regenerated private draft or current frame-bound preview eligibility.
    if (recovery.state === 'recoverable') {
      const recoverPendingIntent =
        input.recoverPending === true && !recovery.intent.runId && !recovery.intent.source;
      const isOwnerMatch = recoverPendingIntent
        ? true
        : input.runId || input.pipelineId
          ? recovery.intent.runId === input.runId && recovery.intent.pipelineId === input.pipelineId
          : !recovery.intent.runId;
      const requestedHash = recoverPendingIntent ? recovery.intent.draftHash : expected;
      if (
        !isOwnerMatch ||
        recovery.intent.source ||
        recovery.intent.draftHash !== requestedHash ||
        recovery.relPath !== expectedRelPath
      ) {
        return {
          ok: false,
          taskId: id,
          conflict: true,
          existingRelPath: recovery.relPath,
          canRecoverPending: !recovery.intent.runId && !recovery.intent.source,
          error:
            !recovery.intent.runId && !recovery.intent.source
              ? '已有先前独占写入的 Vault 成品尚未保存回执，可按原发布意图恢复（不会覆盖文件或重新生成）'
              : '已有 Vault 笔记属于其他发布或草稿版本，请按原发布意图恢复'
        };
      }
      if (input.expectedDraftId && !recoverPendingIntent) {
        const draftIdMatches =
          recovery.intent.draftId === input.expectedDraftId ||
          (!recovery.intent.draftId &&
            this.isSnapshotForPublishedDraft(
              draftsDir,
              id,
              input.expectedDraftId,
              expected,
              currentTask.packId ?? null
            ));
        if (!draftIdMatches) {
          return {
            ok: false,
            taskId: id,
            conflict: true,
            existingRelPath: recovery.relPath,
            canRecoverPending: !recovery.intent.runId && !recovery.intent.source,
            error:
              !recovery.intent.runId && !recovery.intent.source
                ? '先前独占写入的 Vault 成品已生成但回执未落盘，当前审阅的是另一版私有草稿；可按原发布恢复凭证（不重写文件、不重新生成）'
                : '先前独占写入的 Vault 成品已生成但回执未落盘，当前草稿与提交时不一致，已保留原文件与凭证'
          };
        }
      }
      try {
        const receipt = writeVaultPublishReceipt(notesVault, draftsDir, expectedRelPath, id, {
          task: currentTask,
          livePackId: currentTask.packId ?? null,
          getMaterialVersion: (t) => this.getDraftMaterialVersion(t)
        });
        if (currentTask.status === 'failed') {
          patchTask(ctx, id, { status: 'ready_for_agent', error: null });
        }
        ctx.tasks.recordPublishedDistillNote?.({
          taskId: id,
          noteRelPath: expectedRelPath,
          packId: currentTask.packId ?? null
        });
        ctx.events.emit('notes:changed', {});
        return {
          ok: true,
          taskId: id,
          publishedToVault: true,
          relPath: expectedRelPath,
          absPath: notesVault.validateNoteRelPath(expectedRelPath),
          draftHash: receipt.draftHash,
          draftId: recovery.intent.draftId ?? input.expectedDraftId,
          requiresConfirm: false,
          fileHash: receipt.fileHash
        };
      } catch (error) {
        return {
          ok: false,
          taskId: id,
          conflict: true,
          existingRelPath: recovery.relPath,
          error: `无法保存 Vault 提交凭证：${errorMessage(error)}`
        };
      }
    }
    if (recovery.state === 'conflict') {
      return {
        ok: false,
        taskId: id,
        conflict: true,
        existingRelPath: recovery.relPath,
        draftHash: recovery.intent.draftHash,
        canRecoverPending: false,
        error: recovery.reason
      };
    }

    const latest = await this.readCurrentAiDraft(ctx, id);
    if (!latest.ok || !latest.requiresConfirm || !latest.draftMarkdown || !latest.draftId) {
      return {
        ok: false,
        taskId: id,
        staleDraft: true,
        error: latest.error ?? '旧版草稿仅供查阅，请重新生成后确认发布'
      };
    }
    if (expected !== latest.draftHash || input.expectedDraftId !== latest.draftId) {
      return {
        ...latest,
        ok: false,
        staleDraft: true,
        error: !expected
          ? '发布私有 AI 初稿必须先预览并绑定版本哈希，请刷新审阅后再发布。'
          : expected !== latest.draftHash
            ? '该任务的 AI 草稿已被重新生成，请先重新预览最新版本后再确认存入 Vault。'
            : '请核对当前草稿版本后，再确认发布到 Vault'
      };
    }
    if (recovery.state === 'no_file' && recovery.intent.runId && !input.runId) {
      return {
        ok: false,
        taskId: id,
        conflict: true,
        error: '原 Vault 写入属于流水线运行且尚未写入目标文件，请重试原流水线运行以完成写入'
      };
    }
    try {
      const liveNow = ctx.tasks.getTask(id);
      if (
        !liveNow ||
        liveNow.packId !== currentTask.packId ||
        liveNow.draftGenerationSeq !== latest.draftGenerationSeq ||
        liveNow.aiDraftPath !== latest.draftPath ||
        liveNow.status === 'cancelled' ||
        liveNow.status === 'distilled'
      ) {
        return { ok: false, taskId: id, error: '任务素材已变更，请重新核对草稿' };
      }
      const currentMaterialVersion = await this.draftMaterialVersion(ctx, liveNow);
      const pointer = readPrivateDraftPointer(draftsDir, id);
      if (
        !pointer ||
        pointer.draftId !== latest.draftId ||
        pointer.draftHash !== expected ||
        pointer.materialVersion !== currentMaterialVersion
      ) {
        return { ok: false, taskId: id, staleDraft: true, error: '任务素材已变更，请重新核对草稿' };
      }
      const afterHash = ctx.tasks.getTask(id);
      if (
        !afterHash ||
        afterHash.packId !== liveNow.packId ||
        afterHash.draftGenerationSeq !== liveNow.draftGenerationSeq ||
        afterHash.status === 'cancelled' ||
        afterHash.status === 'distilled'
      ) {
        return { ok: false, taskId: id, error: '任务素材已变更，请重新核对草稿' };
      }
      const materialVersion = pointer.materialVersion;
      const publishMaterialVersion = materialVersion.startsWith(FRAME_BOUND_MATERIAL_PREFIX)
        ? materialVersion.slice(FRAME_BOUND_MATERIAL_PREFIX.length)
        : computeStandalonePublishMaterialVersion(draftsDir, id);
      const intent = writeVaultPublishIntent(draftsDir, {
        taskId: id,
        packId: afterHash.packId ?? null,
        draftHash: expected,
        generationSeq: afterHash.draftGenerationSeq ?? 0,
        relPath: expectedRelPath,
        runId: input.runId,
        pipelineId: input.pipelineId,
        draftId: latest.draftId,
        materialVersion,
        publishMaterialVersion,
        vault: notesVault
      });
      const published = publishAiDraftToVault(
        {
          notesVault,
          task: afterHash,
          draftMarkdown: latest.draftMarkdown,
          model: latest.model ?? afterHash.aiDraftModel ?? undefined,
          expectedPackId: afterHash.packId ?? null
        },
        (proof) => recordExclusiveNoteProof(draftsDir, intent, proof, notesVault),
        (proof) => recordExclusiveNoteLinked(draftsDir, intent, proof)
      );
      if (!published.ok) return published;
      const receipt = writeVaultPublishReceipt(notesVault, draftsDir, expectedRelPath, id, {
        task: ctx.tasks.getTask(id) ?? afterHash,
        livePackId: afterHash.packId ?? null,
        getMaterialVersion: (t) => this.getDraftMaterialVersion(t)
      });
      ctx.tasks.recordPublishedDistillNote?.({
        taskId: id,
        noteRelPath: expectedRelPath,
        packId: afterHash.packId ?? null
      });
      ctx.events.emit('notes:changed', {});
      return {
        ok: true,
        taskId: id,
        publishedToVault: true,
        relPath: expectedRelPath,
        absPath: notesVault.validateNoteRelPath(expectedRelPath),
        draftHash: latest.draftHash,
        draftId: latest.draftId,
        requiresConfirm: false,
        model: latest.model ?? afterHash.aiDraftModel ?? undefined,
        chars: stripDraftFrontmatter(latest.draftMarkdown).trim().length,
        fileHash: receipt.fileHash
      };
    } catch (error) {
      return { ok: false, taskId: id, error: `无法保存 Vault 提交凭证：${errorMessage(error)}` };
    }
  }

  /**
   * Synchronously freezes new frame/audio writes on the active session before
   * an async finalizer awaits player pause or audio drain (P1-06).
   */
  freezeSessionWrites(
    taskId: string,
    captureSessionId?: string | null,
    options?: { cutoffAnchorSeconds?: number | null }
  ): boolean {
    const tid = nonEmpty(taskId);
    const sid = nonEmpty(captureSessionId);
    const session = sid ? this.findCaptureSessionById(tid, sid) : this.session;
    if (!session || session.taskId !== tid) return false;
    if (sid && session.captureSessionId !== sid) return false;
    session.acceptingFrames = false;
    session.writesFrozen = true;
    const explicitCutoff =
      typeof options?.cutoffAnchorSeconds === 'number' &&
      Number.isFinite(options.cutoffAnchorSeconds) &&
      options.cutoffAnchorSeconds >= 0
        ? options.cutoffAnchorSeconds
        : null;
    const sessionCutoff =
      typeof session.maxObservedAnchor === 'number' && Number.isFinite(session.maxObservedAnchor)
        ? session.maxObservedAnchor
        : typeof session.lastObservedAnchor === 'number' && Number.isFinite(session.lastObservedAnchor)
          ? session.lastObservedAnchor
          : null;
    session.frozenCutoffAnchorSeconds = explicitCutoff ?? sessionCutoff;
    const tailWindowMs = Math.max(
      FINAL_CHUNK_GRACE_MS,
      this.options.windowCloseDrainTimeoutMs ?? 4_500,
      10_000
    );
    session.frozenTailDeadlineAt = Date.now() + tailWindowMs;
    clearTimeout(session.timer);
    if (session.visualProbe) {
      session.visualProbe.reprobePending = false;
      session.visualProbe.reprobeBaseCardId = null;
    }
    return true;
  }

  /**
   * Registers the live abort/cleanup handle for a background web prepare runner
   * as soon as a taskId is bound (P1-08). Returns an identity-checked unregister fn.
   */
  registerBackgroundCancelHandle(
    taskId: string,
    captureSessionId: string,
    cancel: () => void | Promise<void>
  ): () => void {
    const tid = nonEmpty(taskId);
    const sid = nonEmpty(captureSessionId);
    if (!tid || !sid) return () => undefined;
    let map = this.backgroundCancelHandles.get(tid);
    if (!map) {
      map = new Map();
      this.backgroundCancelHandles.set(tid, map);
    }
    const entry = { cancel };
    map.set(sid, entry);
    return () => {
      const current = this.backgroundCancelHandles.get(tid);
      if (current?.get(sid) === entry) {
        current.delete(sid);
        if (current.size === 0) this.backgroundCancelHandles.delete(tid);
      }
    };
  }

  /**
   * Stops the active auto-capture session when the course page moved to a
   * different canonical lesson. Always checks the caller's snapshotted
   * expected task/session so a delayed callback can never seal a newer task C.
   */
  async finalizeIfLessonSwitched(
    newUrl: string,
    newMediaKey?: string | null,
    expected?: {
      expectedTaskId?: string | null;
      expectedCaptureSessionId?: string | null;
    }
  ): Promise<{ stopped: boolean; taskId: string | null; title: string | null }> {
    const session = this.session;
    if (!session) return { stopped: false, taskId: null, title: null };
    const expectedTaskId = nonEmpty(expected?.expectedTaskId);
    const expectedCaptureSessionId = nonEmpty(expected?.expectedCaptureSessionId);
    if (
      (expectedTaskId && session.taskId !== expectedTaskId) ||
      (expectedCaptureSessionId && session.captureSessionId !== expectedCaptureSessionId)
    ) {
      return { stopped: false, taskId: null, title: null };
    }
    const oldCanonical = canonicalizeLessonUrl(session.url);
    const newCanonical = canonicalizeLessonUrl(newUrl);
    const sessionMediaKey = nonEmpty(session.mediaKey);
    const targetMediaKey = nonEmpty(newMediaKey);
    const mediaChanged = Boolean(
      sessionMediaKey && targetMediaKey && sessionMediaKey !== targetMediaKey
    );
    if ((!oldCanonical || !newCanonical || oldCanonical === newCanonical) && !mediaChanged) {
      return { stopped: false, taskId: null, title: null };
    }
    const taskId = expectedTaskId || session.taskId;
    const captureSessionId = expectedCaptureSessionId || session.captureSessionId;
    const title = session.title;
    const result = await this.stopWebDistill({
      expectedTaskId: taskId,
      expectedCaptureSessionId: captureSessionId,
      stopReason: mediaChanged ? 'media_switch' : 'lesson_switch'
    });
    if (result.stoppedTaskId) {
      const drain = await this.waitForSessionAudioDrain(result.stoppedTaskId);
      if (!drain.drained) {
        this.ctx?.log('video-distill-lesson-switch-drain-incomplete', {
          taskId: result.stoppedTaskId,
          pendingChunks: drain.pendingChunks,
          timedOut: drain.timedOut
        });
      }
    }
    return { stopped: result.stoppedTaskId !== null, taskId, title };
  }

  private isSnapshotForPublishedDraft(
    draftsDir: string,
    taskId: string,
    draftId: string,
    draftHash: string,
    packId: string | null
  ): boolean {
    if (!/^[a-f0-9]{64}$/.test(draftId)) return false;
    try {
      const filePath = boundDraftVersionPath(draftsDir, taskId, draftId);
      if (!fs.existsSync(filePath)) return false;
      const bytes = fs.readFileSync(filePath);
      if (hashVaultContent(bytes) !== draftId) return false;
      const raw = bytes.toString('utf8');
      if (draftHashForMarkdown(stripDraftFrontmatter(raw)) !== draftHash) return false;
      const packMatch = /^pack_id:\s*"([^"]*)"\s*$/m.exec(raw);
      const snapshotPack = packMatch ? packMatch[1] || null : null;
      return packMatch ? snapshotPack === packId : true;
    } catch {
      return false;
    }
  }

  private upsertManualPromotionTask(
    ctx: PluginKernelContext,
    input: PromoteManualSessionInputV07,
    group: { day: string; course: string; sourceUrl: string; cards: CardWithMeta[] }
  ): DistillTask {
    const course = group.course;
    let packId = packIdFor(group.day, course, group.sourceUrl);
    const ownerTaskIds = new Set(
      group.cards
        .map((card) => (typeof card.taskId === 'string' ? card.taskId.trim() : ''))
        .filter(Boolean)
    );
    if (ownerTaskIds.size === 1) {
      const [ownerTaskId] = ownerTaskIds;
      const owner = ownerTaskId ? ctx.tasks.getTask(ownerTaskId) : null;
      if (owner && isPackId(owner.packId)) packId = owner.packId;
    }
    const manualPack = this.buildPackForCards(ctx, group.cards, packId);
    const frameCount = manualPack?.manifest.counts.scenes ?? group.cards.length;
    const segmentCount =
      manualPack?.manifest.counts.segments ??
      group.cards.reduce((sum, card) => sum + card.transcript.length, 0);
    const transcribedCards = group.cards.filter((card) => card.transcript.length > 0).length;
    const durationSeconds = resolveAuthoritativeDurationSeconds(
      group.cards.map((card) => card.durationSeconds)
    );
    const coverageNote =
      `手动速记会话：${group.day} · ${course || '未命名课程'}；${frameCount} 张手动卡片（按 S 截图 / A 抓近邻音频），` +
      `其中 ${transcribedCards} 张带转写共 ${segmentCount} 段；` +
      `duration_s=${durationSeconds !== null ? durationSeconds : '未知'}；` +
      '由用户手动捕获，非连续录制，未采样区间没有素材。';
    const existing = ctx.tasks
      .listTasks({ kind: 'manual_notes' })
      .find((task) => task.packId === packId && task.status !== 'cancelled');
    if (existing) {
      const grew =
        frameCount > (existing.frameCount ?? 0) || segmentCount > (existing.segmentCount ?? 0);
      if (existing.status === 'distilled' && grew) {
        // E11: new material appended after a finished distil reopens the task.
        const reopened = patchTask(ctx, existing.id, {
          status: 'ready_for_agent',
          progress: 100,
          progressLabel: '检测到新增素材，已重新打开等待 Agent 蒸馏',
          frameCount,
          segmentCount,
          durationSeconds,
          coverageNote
        });
        return reopened ?? existing;
      }
      if (existing.status !== 'distilled' && grew) {
        const refreshed = patchTask(ctx, existing.id, {
          frameCount,
          segmentCount,
          durationSeconds,
          coverageNote
        });
        return refreshed ?? existing;
      }
      return existing;
    }
    const title = nonEmpty(input.title) || `${course || '手动速记'} · ${group.day}`;
    return ctx.tasks.createTask({
      kind: 'manual_notes',
      status: 'ready_for_agent',
      packId,
      title,
      subject: nonEmpty(input.subject),
      course,
      lesson: nonEmpty(input.lesson) || course,
      sourceUrl: group.sourceUrl,
      localPath: null,
      day: group.day,
      progress: 100,
      progressLabel: '手动速记已登记，等待 Agent 蒸馏',
      frameCount,
      segmentCount,
      durationSeconds,
      coverageNote
    });
  }

  private findExistingExtensionTask(
    ctx: PluginKernelContext,
    key: { sessionId: string; packId: string; includeCancelled?: boolean }
  ): DistillTask | null {
    let tasks: DistillTask[] = [];
    try {
      tasks = ctx.tasks.listTasks({ kind: 'web_distill' });
    } catch {
      tasks = [];
    }
    if (key.sessionId) {
      const exactSession = tasks.find(
        (task) => task.sessionId === key.sessionId && task.kind === 'web_distill'
      );
      if (exactSession) {
        if (exactSession.status !== 'cancelled' || key.includeCancelled) {
          return exactSession;
        }
        return null;
      }
    }
    if (!key.packId) return null;
    const active = tasks.filter((task) => task.status !== 'cancelled');
    return (
      active.find(
        (task) => task.source === 'extension' && task.packId === key.packId && !task.sessionId
      ) ?? null
    );
  }

  private promoteExtensionWebDistill(
    ctx: PluginKernelContext,
    input: PromoteManualSessionInputV07
  ): PromoteManualSessionResultV071 {
    const allCards = ctx.store.listAllWithMeta();
    const byId = new Map(allCards.map((card) => [card.id, card]));
    const mergedIds = mergePromoteCardIds(input);
    const sessionId =
      nonEmptyId(input?.sessionId) ||
      nonEmptyId(
        input?.autoCapture && typeof input.autoCapture === 'object'
          ? (input.autoCapture as Record<string, unknown>).sessionId
          : undefined
      );
    const autoRecord =
      input?.autoCapture &&
      typeof input.autoCapture === 'object' &&
      !Array.isArray(input.autoCapture)
        ? (input.autoCapture as Record<string, unknown>)
        : {};
    const requestedDay = /^\d{4}-\d{2}-\d{2}$/.test(nonEmpty(input?.day))
      ? nonEmpty(input?.day)
      : '';
    const requestedUrl = nonEmpty(input?.courseUrl);
    const missingCardIds: string[] = [];
    const rejectedCardIds: string[] = [];
    const rejectUnique = (cardId: string): void => {
      if (cardId && !rejectedCardIds.includes(cardId)) rejectedCardIds.push(cardId);
    };

    // Astra R1 P1-1: honour cancelled session tombstones — replaying a
    // cancelled sessionId must NEVER resurrect it or spawn a duplicate task.
    const existingBySession = sessionId
      ? this.findExistingExtensionTask(ctx, { sessionId, packId: '', includeCancelled: true })
      : null;
    if (existingBySession && existingBySession.status === 'cancelled') {
      return {
        ok: false,
        task: existingBySession,
        error: '该录制会话对应的任务已取消，已拒绝重复入池'
      };
    }

    const cards: CardWithMeta[] = [];
    const pushUnique = (card: CardWithMeta | null | undefined): void => {
      if (!card) return;
      if (!cards.some((entry) => entry.id === card.id)) cards.push(card);
    };
    const resolveById = (id: string): CardWithMeta | null => {
      const cached = byId.get(id);
      if (cached) return cached;
      if (typeof ctx.store.readCardWithMeta === 'function') {
        try {
          return ctx.store.readCardWithMeta(id) ?? null;
        } catch {
          return null;
        }
      }
      return null;
    };
    const resolveFreshById = (id: string): CardWithMeta | null => {
      if (typeof ctx.store.readCardWithMeta === 'function') {
        try {
          return ctx.store.readCardWithMeta(id) ?? null;
        } catch {
          return null;
        }
      }
      return resolveById(id);
    };

    if (mergedIds.length > 0) {
      for (const id of mergedIds) {
        const card = resolveById(id);
        if (card) pushUnique(card);
        else missingCardIds.push(id);
      }
    }
    if (cards.length === 0 && sessionId) {
      const indexed = this.sessionCardIndex.get(sessionId) ?? [];
      for (const id of indexed) pushUnique(resolveById(id));
    }
    const preliminaryExisting = existingBySession;
    if (cards.length === 0 && preliminaryExisting) {
      for (const id of taskMemberCardIdsOf(preliminaryExisting)) pushUnique(resolveById(id));
      for (const card of allCards) {
        if (card.taskId === preliminaryExisting.id) pushUnique(card);
      }
    }
    // Astra R2 P0-1: NEVER sweep unowned same-day extension cards on an empty
    // `cardIds: []` promote request (which could steal an unrelated standalone
    // manual recording). Require explicit card/audio IDs, sessionCardIndex hits,
    // or an existing session task.
    if (mergedIds.length === 0 && cards.length === 0) {
      return {
        ok: false,
        error: '扩展自动蒸馏入池必须提供明确的卡片或音频 ID，已拒绝空集合泛扫'
      };
    }
    if (cards.length === 0) {
      const hint =
        mergedIds.length > 0 ? mergedIds.slice(0, 5).join(', ') : requestedDay || ctx.getDay();
      return {
        ok: false,
        error: `未找到指定的扩展卡片：${hint}`,
        ...(missingCardIds.length > 0 ? { missingCardIds } : {})
      };
    }

    // Astra R1 B1: strip foreign-owned cards BEFORE picking primaryCard,
    // computing pack/course/URL/frameCount, or creating audio chunks!
    const eligiblePreClaim: CardWithMeta[] = [];
    for (const card of cards) {
      const ownerId = typeof card.taskId === 'string' ? card.taskId.trim() : '';
      if (ownerId && (!preliminaryExisting || ownerId !== preliminaryExisting.id)) {
        rejectUnique(card.id);
        continue;
      }
      eligiblePreClaim.push(card);
    }
    if (eligiblePreClaim.length === 0 && !preliminaryExisting) {
      return {
        ok: false,
        error: '所选卡片均已归属其他任务，已拒绝入池',
        ...(missingCardIds.length > 0 ? { missingCardIds } : {}),
        ...(rejectedCardIds.length > 0 ? { rejectedCardIds } : {})
      };
    }

    // Astra R1 P1-1: enforce source, canonical lesson URL, and day-window
    // consistency so session replay or mixed cardIds can never merge two
    // distinct lessons/days into one Frankenstein task.
    const anchorExisting = preliminaryExisting;
    if (anchorExisting && requestedUrl && anchorExisting.sourceUrl) {
      if (!isSameLessonUrl(requestedUrl, anchorExisting.sourceUrl)) {
        return {
          ok: false,
          task: anchorExisting,
          error: '同一 sessionId 不能跨课程混入不同讲次，已拒绝合并',
          ...(rejectedCardIds.length > 0 ? { rejectedCardIds } : {})
        };
      }
    }
    if (
      anchorExisting &&
      requestedDay &&
      anchorExisting.day &&
      !isSameOrAdjacentDay(requestedDay, anchorExisting.day)
    ) {
      return {
        ok: false,
        task: anchorExisting,
        error: '同一 sessionId 的日期跨度超过跨午夜允许范围，已拒绝合并',
        ...(rejectedCardIds.length > 0 ? { rejectedCardIds } : {})
      };
    }

    const seedPrimary =
      eligiblePreClaim.find((card) => card.audioOnly !== true && card.hasImage !== false) ??
      eligiblePreClaim[0];
    const targetCanonicalUrl =
      canonicalizeLessonUrl(anchorExisting?.sourceUrl || '') ||
      canonicalizeLessonUrl(requestedUrl) ||
      canonicalizeLessonUrl(seedPrimary?.courseUrl || '');
    const targetDay = anchorExisting?.day || requestedDay || seedPrimary?.day || ctx.getDay();
    // Astra R2 P1-1: anchor cross-midnight continuity ONLY against verified live
    // cards owned by `anchorExisting` (never stale/foreign IDs and never newly
    // submitted `seedPrimary` self-proving itself!). For a brand-new task with
    // mixed-day cards in one call, anchor only on cards matching `targetDay`.
    const anchorTimestampMs = (() => {
      const cardTimes: number[] = [];
      if (anchorExisting) {
        for (const cid of taskMemberCardIdsOf(anchorExisting)) {
          const existingCard = resolveFreshById(cid);
          if (!existingCard || existingCard.taskId !== anchorExisting.id) continue;
          const parsed = existingCard.created ? Date.parse(existingCard.created) : Number.NaN;
          if (Number.isFinite(parsed)) cardTimes.push(parsed);
        }
        for (const existingCard of allCards) {
          if (existingCard.taskId !== anchorExisting.id) continue;
          const parsed = existingCard.created ? Date.parse(existingCard.created) : Number.NaN;
          if (Number.isFinite(parsed)) cardTimes.push(parsed);
        }
        // If every prior card of anchorExisting is gone, return null so cross-day
        // candidates MUST present explicit matching sidecar sessionId proof.
        return cardTimes.length > 0 ? Math.max(...cardTimes) : null;
      }
      for (const candidate of eligiblePreClaim) {
        if (targetDay && candidate.day && candidate.day !== targetDay) continue;
        const parsed = candidate.created ? Date.parse(candidate.created) : Number.NaN;
        if (Number.isFinite(parsed)) cardTimes.push(parsed);
      }
      return cardTimes.length > 0 ? Math.max(...cardTimes) : null;
    })();
    const MAX_CROSS_MIDNIGHT_GAP_MS = 6 * 60 * 60 * 1000;

    const consistentCards: CardWithMeta[] = [];
    for (const card of eligiblePreClaim) {
      const alreadyOwned = Boolean(anchorExisting && card.taskId === anchorExisting.id);
      if (!alreadyOwned) {
        if (card.source !== 'extension') {
          rejectUnique(card.id);
          continue;
        }
        const cardUrl = canonicalizeLessonUrl(card.courseUrl);
        if (targetCanonicalUrl && cardUrl && !isSameLessonUrl(cardUrl, targetCanonicalUrl)) {
          rejectUnique(card.id);
          continue;
        }
        if (targetDay && card.day && !isSameOrAdjacentDay(card.day, targetDay)) {
          rejectUnique(card.id);
          continue;
        }
        // Astra R2/R3/R4 P0-1: check BOTH DB manual audio flag (`track === 'manual'`
        // with audio) AND audio sidecar (including unreadable existing sidecar) on
        // EVERY candidate card so standalone manual recordings NEVER enter web_distill
        // even when sidecar write failed or is missing.
        if (card.audio && card.track === 'manual') {
          rejectUnique(card.id);
          continue;
        }
        const sidecarPath = card.audio ? this.resolveSidecarMetaPath(ctx, card.audio) : null;
        const cardSidecar = card.audio ? this.readAudioChunkMeta(ctx, card.audio) : null;
        if (sidecarPath && !cardSidecar) {
          rejectUnique(card.id);
          continue;
        }
        if (cardSidecar?.captureKind === 'manual') {
          rejectUnique(card.id);
          continue;
        }
        if (cardSidecar?.sessionId && (!sessionId || cardSidecar.sessionId !== sessionId)) {
          rejectUnique(card.id);
          continue;
        }
        // Astra R1/R2 P1-1: cross-midnight continuation across adjacent days must
        // be proven to belong to the same continuous recording (within 6h of a
        // verified existing anchor OR explicitly tagged with matching sessionId).
        if (targetDay && card.day && card.day !== targetDay) {
          const provenBySession = Boolean(
            sessionId && cardSidecar?.sessionId && cardSidecar.sessionId === sessionId
          );
          const cardMs = Date.parse(card.created);
          const provenByContinuity =
            anchorTimestampMs !== null &&
            Number.isFinite(cardMs) &&
            Math.abs(cardMs - anchorTimestampMs) <= MAX_CROSS_MIDNIGHT_GAP_MS;
          if (!provenBySession && !provenByContinuity) {
            rejectUnique(card.id);
            continue;
          }
        }
      }
      consistentCards.push(card);
    }

    if (consistentCards.length === 0 && !anchorExisting) {
      return {
        ok: false,
        error: '所选卡片来源、课程或日期与目标会话不一致，已拒绝入池',
        ...(missingCardIds.length > 0 ? { missingCardIds } : {}),
        ...(rejectedCardIds.length > 0 ? { rejectedCardIds } : {})
      };
    }
    if (
      anchorExisting &&
      mergedIds.length > 0 &&
      consistentCards.length === 0 &&
      rejectedCardIds.length > 0
    ) {
      return {
        ok: false,
        task: anchorExisting,
        error: '新提交卡片来源、课程或跨日连续性校验未通过，已拒绝合并入池',
        ...(missingCardIds.length > 0 ? { missingCardIds } : {}),
        ...(rejectedCardIds.length > 0 ? { rejectedCardIds } : {})
      };
    }

    const primaryCard =
      consistentCards.find((card) => card.audioOnly !== true && card.hasImage !== false) ??
      consistentCards[0] ??
      seedPrimary;
    const canonicalUrl = targetCanonicalUrl || canonicalizeLessonUrl(primaryCard?.courseUrl || '');
    const day = targetDay;
    const course =
      nonEmpty(anchorExisting?.course) ||
      nonEmpty(primaryCard?.course) ||
      nonEmpty(input?.course) ||
      nonEmpty(input?.courseName) ||
      '未命名课程';
    const lesson =
      nonEmpty(anchorExisting?.lesson) ||
      nonEmpty(input?.lesson) ||
      nonEmpty(input?.lessonTitle) ||
      nonEmpty(input?.course) ||
      course;
    const title =
      nonEmpty(anchorExisting?.title) || nonEmpty(input?.title) || `${course} · 扩展自动蒸馏`;
    const subject = nonEmpty(input?.subject) || nonEmpty(anchorExisting?.subject);
    const anchorPackId = isPackId(anchorExisting?.packId)
      ? anchorExisting!.packId
      : packIdFor(day, course, canonicalUrl);
    const existing =
      anchorExisting ?? this.findExistingExtensionTask(ctx, { sessionId, packId: anchorPackId });
    if (existing) {
      const leaseBlock = guardTaskMaterialMutationWhileLeased(existing.id);
      if (leaseBlock) {
        return { ok: false, task: existing, error: leaseBlock };
      }
    }

    // Re-check ownership, DB manual flag, sidecar captureKind & sessionId for backfilled existing-task cards too (Astra R3/R4 P0-1/B1).
    const memberCards: CardWithMeta[] = [];
    const targetSessionId = sessionId || existing?.sessionId || '';
    const pushMember = (card: CardWithMeta | null | undefined): void => {
      if (!card) return;
      if (existing && card.taskId && card.taskId !== existing.id) {
        rejectUnique(card.id);
        return;
      }
      if (card.audio && card.track === 'manual') {
        rejectUnique(card.id);
        return;
      }
      const sidecarPath = card.audio ? this.resolveSidecarMetaPath(ctx, card.audio) : null;
      const sidecar = card.audio ? this.readAudioChunkMeta(ctx, card.audio) : null;
      if (sidecarPath && !sidecar) {
        rejectUnique(card.id);
        return;
      }
      if (sidecar?.captureKind === 'manual') {
        rejectUnique(card.id);
        return;
      }
      if (sidecar?.sessionId && (!targetSessionId || sidecar.sessionId !== targetSessionId)) {
        rejectUnique(card.id);
        return;
      }
      if (!memberCards.some((entry) => entry.id === card.id)) memberCards.push(card);
    };
    for (const card of consistentCards) pushMember(card);
    if (existing) {
      for (const id of taskMemberCardIdsOf(existing)) {
        const card = resolveFreshById(id);
        if (card && (!card.taskId || card.taskId === existing.id)) pushMember(card);
      }
      for (const card of allCards) {
        if (card.taskId === existing.id) pushMember(card);
      }
    }

    const provider = parseAsrProvider(existing?.asrProvider) ?? this.resolveAsrProvider();
    const taskStore = ctx.tasks as typeof ctx.tasks & {
      runInTransaction?: <T>(fn: () => T) => T;
      claimCardTaskIdInTransaction?: (cardId: string, taskId: string) => boolean;
      findAudioChunkByCard?: (taskId: string, cardId: string) => TaskAudioChunkRecord | null;
      listAudioChunksByCardId?: (cardId: string) => TaskAudioChunkRecord[];
    };
    const claimStore = ctx.store as typeof ctx.store & {
      claimCardTaskId?: (cardId: string, taskId: string) => boolean;
    };
    const chunkStore = this.audioChunkStore(ctx);

    const execute = (): PromoteManualSessionResultV071 => {
      let taskId = existing?.id ?? '';
      let resolvedPackId = isPackId(existing?.packId) ? existing!.packId : '';
      if (!taskId) {
        const createInput = {
          kind: 'web_distill' as const,
          status: 'ready_for_agent' as const,
          title,
          subject,
          course,
          lesson,
          sourceUrl: canonicalUrl,
          localPath: null,
          day,
          progress: 100,
          progressLabel: '扩展素材已入池',
          frameCount: 0,
          segmentCount: 0,
          durationSeconds: null,
          coverageNote: '',
          asrMode: 'offline' as const,
          asrProvider: provider,
          audioChunkCount: 0,
          pendingAudioChunks: 0,
          failedAudioChunks: 0,
          audioRecordedSeconds: null,
          source: 'extension',
          ...(sessionId ? { sessionId } : {}),
          hasAudio: false,
          cardIds: [],
          audioCardIds: []
        };
        const created = ctx.tasks.createTask(createInput);
        taskId = created.id;
        resolvedPackId = this.allocatePackIdForTask(ctx, taskId, day, course, canonicalUrl);
        ctx.tasks.updateTask({ id: taskId, packId: resolvedPackId });
      } else if (!resolvedPackId) {
        resolvedPackId = this.allocatePackIdForTask(ctx, taskId, day, course, canonicalUrl);
        ctx.tasks.updateTask({ id: taskId, packId: resolvedPackId });
      }

      // Astra R1 B1: NEVER push rejected or uncertain cards into `accepted`.
      const accepted: CardWithMeta[] = [];
      for (const card of memberCards) {
        const preOwner = typeof card.taskId === 'string' ? card.taskId.trim() : '';
        if (preOwner && preOwner !== taskId) {
          rejectUnique(card.id);
          continue;
        }
        if (!preOwner) {
          let claimed = false;
          if (typeof taskStore.claimCardTaskIdInTransaction === 'function') {
            claimed = taskStore.claimCardTaskIdInTransaction(card.id, taskId);
          } else if (typeof claimStore.claimCardTaskId === 'function') {
            claimed = claimStore.claimCardTaskId(card.id, taskId);
          } else if (typeof ctx.store.setCardTaskId === 'function') {
            ctx.store.setCardTaskId(card.day, card.id, taskId);
            claimed = true;
          }
          if (!claimed) {
            const fresh = resolveFreshById(card.id);
            if (!fresh || fresh.taskId !== taskId) {
              rejectUnique(card.id);
              continue;
            }
          }
        }
        accepted.push({ ...card, taskId });
      }

      const audioCards = accepted.filter(
        (card) => typeof card.audio === 'string' && card.audio.trim().length > 0
      );
      const audioCardIds = Array.from(new Set(audioCards.map((card) => card.id)));
      if (chunkStore) {
        let nextChunkIndex = 0;
        try {
          const currentRows = chunkStore.listAudioChunks(taskId);
          nextChunkIndex = currentRows.reduce((max, row) => Math.max(max, row.chunkIndex + 1), 0);
        } catch {
          nextChunkIndex = 0;
        }
        for (const card of audioCards) {
          const audioInfo = resolveStoreAudioRel(ctx, card.audio);
          if (!audioInfo) continue;
          this.persistLocalAsrPrivacyMarker(ctx, audioInfo.rel, provider);
          const sidecar = this.readAudioChunkMeta(ctx, audioInfo.rel);
          const desired = deriveCardChunkState(card);
          const wallDuration =
            positiveNumber(sidecar?.rawDurationSeconds) ??
            positiveNumber(card.audioDurationSeconds);
          const playbackRate = sidecar?.playbackRate ?? 1;
          const startSec =
            sidecar && Number.isFinite(sidecar.videoStartSeconds) && sidecar.videoStartSeconds >= 0
              ? roundTo2(sidecar.videoStartSeconds)
              : typeof card.audioWindowStart === 'number' &&
                  Number.isFinite(card.audioWindowStart) &&
                  card.audioWindowStart >= 0
                ? roundTo2(card.audioWindowStart)
                : typeof card.anchorSeconds === 'number' &&
                    Number.isFinite(card.anchorSeconds) &&
                    card.anchorSeconds >= 0
                  ? roundTo2(card.anchorSeconds)
                  : null;
          const endSec =
            sidecar &&
            Number.isFinite(sidecar.videoEndSeconds) &&
            startSec !== null &&
            sidecar.videoEndSeconds > startSec
              ? roundTo2(sidecar.videoEndSeconds)
              : startSec !== null && wallDuration !== null
                ? roundTo2(startSec + wallDuration * playbackRate)
                : null;

          let existingRow: TaskAudioChunkRecord | null = null;
          try {
            existingRow =
              (typeof taskStore.findAudioChunkByCard === 'function'
                ? taskStore.findAudioChunkByCard(taskId, card.id)
                : null) ?? null;
            if (!existingRow) {
              existingRow =
                chunkStore.listAudioChunks(taskId).find((row) => row.cardId === card.id) ?? null;
            }
          } catch {
            existingRow = null;
          }

          if (existingRow) {
            const hasValidExisting = existingRow.status === 'ok' && existingRow.segments.length > 0;
            if (hasValidExisting) {
              if (!existingRow.audioRelPath && audioInfo.rel) {
                try {
                  chunkStore.updateAudioChunk(existingRow.id, { audioRelPath: audioInfo.rel });
                } catch {
                  // keep existing row untouched
                }
              }
              continue;
            }
            if (desired.status === 'ok' && desired.segments.length > 0) {
              // "先 promote 后转写": card received valid ASR transcript afterwards.
              chunkStore.updateAudioChunk(existingRow.id, {
                status: 'ok',
                segments: desired.segments,
                error: null,
                audioRelPath: existingRow.audioRelPath || audioInfo.rel,
                asrProvider: existingRow.asrProvider ?? provider
              });
              continue;
            }
            const nextStatus =
              desired.status === 'failed' || existingRow.status === 'failed' ? 'failed' : 'pending';
            const patch: UpdateAudioChunkInput = {
              status: nextStatus,
              ...(existingRow.segments.length === 0 ? { segments: [] } : {}),
              error: nextStatus === 'failed' ? (desired.error ?? existingRow.error ?? null) : null,
              audioRelPath: existingRow.audioRelPath || audioInfo.rel,
              asrProvider: existingRow.asrProvider ?? provider
            };
            if (existingRow.startSec === null && startSec !== null) patch.startSec = startSec;
            if (existingRow.endSec === null && endSec !== null) patch.endSec = endSec;
            if (playbackRate !== 1 && existingRow.playbackRate === 1) {
              patch.playbackRate = playbackRate;
            }
            chunkStore.updateAudioChunk(existingRow.id, patch);
            continue;
          }

          // Never duplicate a recording that already belongs to another task's chunks.
          let foreignRow = false;
          try {
            const byCard =
              typeof taskStore.listAudioChunksByCardId === 'function'
                ? taskStore.listAudioChunksByCardId(card.id)
                : [];
            foreignRow = byCard.some((row) => row.taskId !== taskId);
          } catch {
            foreignRow = false;
          }
          if (foreignRow) continue;

          chunkStore.recordAudioChunk({
            taskId,
            cardId: card.id,
            chunkIndex: nextChunkIndex,
            chunkSeq: null,
            captureSessionId: sidecar?.sessionId || sessionId || existing?.sessionId || '',
            audioRelPath: audioInfo.rel,
            startSec,
            endSec,
            playbackRate,
            asrProvider: provider,
            status: desired.status,
            segments: desired.segments,
            error: desired.error,
            source: 'extension-audio'
          });
          nextChunkIndex += 1;
        }
      }

      // Astra R2 B1: filter out historical conflicting chunk rows owned by foreign tasks.
      const rawRows = chunkStore ? chunkStore.listAudioChunks(taskId) : [];
      const rows = rawRows.filter((row) => {
        if (!row.cardId) return true;
        const fresh = resolveFreshById(row.cardId);
        return !fresh?.taskId || fresh.taskId === taskId;
      });
      const visualCards = accepted.filter(
        (card) => card.audioOnly !== true && card.hasImage !== false
      );
      const taskCardMap = new Map<string, CardWithMeta>();
      for (const card of accepted) taskCardMap.set(card.id, card);
      try {
        for (const card of ctx.store.listAllWithMeta()) {
          if (card.taskId === taskId) taskCardMap.set(card.id, card);
        }
      } catch {
        // Fall back to the accepted cards collected above.
      }
      const taskCards = Array.from(taskCardMap.values());
      const taskPack = this.buildPackForCards(ctx, taskCards, resolvedPackId);
      const frameCount = taskPack?.manifest.counts.scenes ?? visualCards.length;
      const segmentCount =
        taskPack?.manifest.counts.segments ??
        accepted.reduce(
          (sum, card) => sum + (Array.isArray(card.transcript) ? card.transcript.length : 0),
          0
        );
      // Astra R1 P1-2: recorded audio duration strictly sums real wall-clock
      // seconds (sidecar rawDurationSeconds -> card audioDurationSeconds ->
      // reported payload audioDurationMs/Seconds), falling back to rate-adjusted
      // chunk span only when no wall-clock value is available.
      const knownWallAudioSum = audioCards.reduce((sum, card) => {
        const audioInfo = resolveStoreAudioRel(ctx, card.audio);
        const sidecar = audioInfo ? this.readAudioChunkMeta(ctx, audioInfo.rel) : null;
        const wall =
          positiveNumber(sidecar?.rawDurationSeconds) ?? positiveNumber(card.audioDurationSeconds);
        return sum + (wall ?? 0);
      }, 0);
      const rateAdjustedChunkSpanSum = rows.reduce((sum, row) => {
        if (
          typeof row.startSec === 'number' &&
          typeof row.endSec === 'number' &&
          row.endSec > row.startSec
        ) {
          const rate = row.playbackRate > 0 ? row.playbackRate : 1;
          return sum + (row.endSec - row.startSec) / rate;
        }
        return sum;
      }, 0);
      const reportedAudioSeconds =
        positiveNumber(input?.audioDurationSeconds) ??
        (positiveNumber(input?.audioDurationMs) !== null
          ? positiveNumber(input?.audioDurationMs)! / 1000
          : null) ??
        (positiveNumber(autoRecord.audioDurationSeconds) !== null
          ? positiveNumber(autoRecord.audioDurationSeconds)
          : null) ??
        (positiveNumber(autoRecord.audioDurationMs) !== null
          ? positiveNumber(autoRecord.audioDurationMs)! / 1000
          : null);
      const computedAudioSeconds =
        knownWallAudioSum > 0
          ? knownWallAudioSum
          : reportedAudioSeconds !== null && reportedAudioSeconds > 0
            ? reportedAudioSeconds
            : rateAdjustedChunkSpanSum > 0
              ? rateAdjustedChunkSpanSum
              : null;
      const existingAudioSeconds = positiveNumber(existing?.audioRecordedSeconds);
      const audioRecordedSeconds =
        computedAudioSeconds !== null && computedAudioSeconds > 0
          ? roundTo2(computedAudioSeconds)
          : existingAudioSeconds !== null
            ? roundTo2(existingAudioSeconds)
            : null;
      const audioChunkCount = rows.length > 0 ? rows.length : audioCards.length;
      const pendingAudioChunks =
        rows.length > 0
          ? rows.filter((row) => row.status === 'pending').length
          : audioCards.filter((card) => deriveCardChunkState(card).status === 'pending').length;
      const failedAudioChunks =
        rows.length > 0
          ? rows.filter((row) => row.status === 'failed').length
          : audioCards.filter((card) => deriveCardChunkState(card).status === 'failed').length;
      const hasAudio =
        audioCards.length > 0 ||
        rows.length > 0 ||
        (audioRecordedSeconds !== null && audioRecordedSeconds > 0);

      const inputDuration = resolveAuthoritativeDurationSeconds([
        positiveNumber(input?.durationSeconds) ?? 0,
        positiveNumber(input?.videoDurationSeconds) ?? 0,
        positiveNumber(autoRecord.durationSeconds) ?? 0,
        positiveNumber(autoRecord.videoDurationSeconds) ?? 0
      ]);
      const cardsDuration = resolveAuthoritativeDurationSeconds(
        accepted.map((card) => card.durationSeconds)
      );
      const durationSeconds =
        taskPack?.manifest.duration_s ??
        resolveAuthoritativeDurationSeconds([
          inputDuration,
          cardsDuration,
          existing?.durationSeconds
        ]);

      const audioNote =
        audioCards.length > 0
          ? audioRecordedSeconds !== null && audioRecordedSeconds > 0
            ? `已录制 ${audioRecordedSeconds}s（${audioCards.length} 段音频）`
            : `有录音 · 时长未知（${audioCards.length} 段音频）`
          : '未录制音频';
      const coverageNote =
        `扩展自动蒸馏：${frameCount} 张画面；${audioNote}；` +
        `待转写 ${pendingAudioChunks} 段、失败 ${failedAudioChunks} 段；` +
        `已转写 ${segmentCount} 句；duration_s=${durationSeconds ?? '未知'}。`;
      // Astra R1 B1: prune any stale/conflicting foreign card IDs from existing member lists.
      const existingMemberIds = existing
        ? taskMemberCardIdsOf(existing).filter((cid) => {
            const fresh = resolveFreshById(cid);
            return !fresh?.taskId || fresh.taskId === taskId;
          })
        : [];
      const memberCardIds = Array.from(
        new Set([...existingMemberIds, ...accepted.map((card) => card.id)])
      );
      const existingAudioIds = (existing?.audioCardIds ?? []).filter((cid) => {
        const fresh = resolveFreshById(cid);
        return !fresh?.taskId || fresh.taskId === taskId;
      });
      const mergedAudioCardIds = Array.from(new Set([...existingAudioIds, ...audioCardIds]));
      const grew = !existing
        ? true
        : frameCount > existing.frameCount ||
          segmentCount > existing.segmentCount ||
          audioChunkCount > (existing.audioChunkCount ?? 0) ||
          memberCardIds.length > existingMemberIds.length ||
          (audioRecordedSeconds ?? 0) > (existing.audioRecordedSeconds ?? 0);
      // Astra R1 P1-1: never flip a `failed` or `distilled` task back to
      // `ready_for_agent` on a no-op replay with zero new material.
      const status: DistillTask['status'] =
        existing?.status === 'distilled' && !grew
          ? 'distilled'
          : existing?.status === 'failed' && !grew
            ? 'failed'
            : existing?.status === 'preparing'
              ? 'preparing'
              : 'ready_for_agent';
      const progressLabel =
        pendingAudioChunks > 0
          ? `扩展素材已入池 · ${pendingAudioChunks} 段录音待转写`
          : failedAudioChunks > 0
            ? `扩展素材已入池 · ${failedAudioChunks} 段录音转写失败可重试`
            : '扩展素材已入池，等待 Agent 蒸馏';
      const asrMode: 'realtime' | 'offline' =
        existing?.asrMode ?? (audioCards.length > 0 ? 'offline' : 'realtime');

      const patch: UpdateDistillTaskInput = {
        id: taskId,
        status,
        title,
        subject,
        course,
        lesson,
        packId: resolvedPackId,
        progress: 100,
        progressLabel,
        frameCount,
        segmentCount,
        durationSeconds,
        coverageNote,
        asrMode,
        pendingAudioChunks,
        failedAudioChunks,
        asrProvider: existing?.asrProvider ?? provider,
        audioChunkCount,
        audioRecordedSeconds,
        source: 'extension',
        ...(sessionId || existing?.sessionId
          ? { sessionId: sessionId || existing?.sessionId }
          : {}),
        hasAudio,
        cardIds: memberCardIds,
        audioCardIds: mergedAudioCardIds
      };
      const updated = ctx.tasks.updateTask(patch);
      const resultTask = updated ?? ctx.tasks.getTask(taskId) ?? existing;
      if (!resultTask) {
        return { ok: false, error: `扩展任务保存失败：${taskId}` };
      }
      return {
        ok: true,
        task: resultTask,
        ...(missingCardIds.length > 0 ? { missingCardIds } : {}),
        ...(rejectedCardIds.length > 0 ? { rejectedCardIds } : {})
      };
    };

    try {
      const result =
        typeof taskStore.runInTransaction === 'function'
          ? taskStore.runInTransaction(execute)
          : execute();
      if (result.ok && result.task) {
        ctx.events.emit('tasks:changed', { taskId: result.task.id });
        ctx.events.emit('cards:changed', { day: result.task.day || day });
      }
      return result;
    } catch (error) {
      return {
        ok: false,
        error: `扩展任务落库失败：${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  promoteManualSession(input: PromoteManualSessionInputV07): PromoteManualSessionResultV071 {
    const ctx = this.requireContext();
    if (!ctx) return { ok: false, error: 'video-distill 插件尚未初始化' };
    if (isExtensionWebDistillPromote(input)) {
      return this.promoteExtensionWebDistill(ctx, input);
    }
    const rawDay = nonEmpty(input?.day);
    const day = /^\d{4}-\d{2}-\d{2}$/.test(rawDay) ? rawDay : ctx.getDay();
    const courseFilter = normalizeCourseFilter(nonEmpty(input?.course));
    const urlFilter = nonEmpty(input?.courseUrl);
    const allCards = ctx.store.listAllWithMeta();
    const manualCards = allCards.filter((card) => card.track !== 'distill');
    const explicitCardIds = Array.isArray(input?.cardIds)
      ? input.cardIds
          .map((value) => (typeof value === 'string' ? value.trim() : ''))
          .filter(Boolean)
      : [];
    const sessionId = nonEmpty(input?.sessionId);
    let cards: typeof allCards;
    if (explicitCardIds.length > 0) {
      // E11: explicit cardIds are authoritative — never mix other manual cards from the same day.
      const byId = new Map(allCards.map((card) => [card.id, card]));
      cards = explicitCardIds
        .map((cardId) => byId.get(cardId))
        .filter((card): card is (typeof allCards)[number] => Boolean(card));
      if (cards.length === 0) {
        return {
          ok: false,
          error: `未找到指定的手动卡片：${explicitCardIds.slice(0, 5).join(', ')}`
        };
      }
    } else if (sessionId) {
      const indexed = this.sessionCardIndex.get(sessionId) ?? [];
      const byId = new Map(allCards.map((card) => [card.id, card]));
      cards = indexed
        .map((cardId) => byId.get(cardId))
        .filter((card): card is (typeof allCards)[number] => Boolean(card));
      if (cards.length === 0) {
        return {
          ok: false,
          error: `未找到会话 ${sessionId} 对应的卡片（可能已删除或不属于手动卡）`
        };
      }
    } else {
      cards = manualCards
        .filter((card) => card.day === day)
        .filter((card) => !courseFilter || card.course === courseFilter)
        .filter((card) => !urlFilter || isSameLessonUrl(card.courseUrl, urlFilter));
    }
    if (cards.length === 0) {
      return {
        ok: false,
        error: `${day} 没有可升级的手动速记卡片${courseFilter ? `（课程：${courseFilter}）` : ''}`
      };
    }
    // E11: group by (learning day, canonical lesson URL) — never collapse a
    // cross-05:00 session or a second lesson into the single largest group.
    const groups = new Map<string, typeof cards>();
    for (const card of cards) {
      const groupDay = /^\d{4}-\d{2}-\d{2}$/.test(card.day) ? card.day : day;
      const canonical = canonicalizeLessonUrl(card.courseUrl);
      const lessonKey = canonical || `course:${card.course}`;
      const key = `${groupDay}\u0000${lessonKey}`;
      const list = groups.get(key);
      if (list) list.push(card);
      else groups.set(key, [card]);
    }
    const summaries = Array.from(groups.entries())
      .map(([key, groupCards]) => {
        const groupDay = key.split('\u0000')[0] || day;
        const first = groupCards[0]!;
        return {
          day: groupDay,
          course: nonEmpty(first.course) || courseFilter,
          sourceUrl: canonicalizeLessonUrl(first.courseUrl) || urlFilter,
          cards: groupCards
        };
      })
      .sort(
        (a, b) =>
          b.cards.length - a.cards.length ||
          a.day.localeCompare(b.day) ||
          a.course.localeCompare(b.course) ||
          a.sourceUrl.localeCompare(b.sourceUrl)
      );
    const manualTasks = ctx.tasks.listTasks({ kind: 'manual_notes' });
    for (const summary of summaries) {
      let summaryPack = packIdFor(summary.day, summary.course, summary.sourceUrl);
      const ownerIds = new Set(
        summary.cards
          .map((card) => (typeof card.taskId === 'string' ? card.taskId.trim() : ''))
          .filter(Boolean)
      );
      if (ownerIds.size === 1) {
        const [ownerId] = ownerIds;
        const owner = ownerId ? ctx.tasks.getTask(ownerId) : null;
        if (owner && isPackId(owner.packId)) summaryPack = owner.packId;
      }
      const targetTask = manualTasks.find(
        (task) => task.packId === summaryPack && task.status !== 'cancelled'
      );
      if (targetTask) {
        const leaseBlock = guardTaskMaterialMutationWhileLeased(targetTask.id);
        if (leaseBlock) return { ok: false, task: targetTask, error: leaseBlock };
      }
    }
    const tasks = summaries.map((summary) => this.upsertManualPromotionTask(ctx, input, summary));
    for (const task of tasks) ctx.events.emit('tasks:changed', { taskId: task.id });
    const primary = tasks[0]!;
    const extraTasks = tasks.slice(1);
    return extraTasks.length > 0
      ? { ok: true, task: primary, extraTasks }
      : { ok: true, task: primary };
  }

  private cancelTaskInternal(id: string): {
    result: DistillTaskActionResult;
    cleanupPromises: Promise<unknown>[];
  } {
    const ctx = this.requireContext();
    if (!ctx) return { result: { ok: false, error: 'video-distill 插件尚未初始化' }, cleanupPromises: [] };
    if (this.session && this.session.taskId === id) {
      const fg = this.session;
      fg.acceptingFrames = false;
      fg.stopped = true;
      fg.stopReason = fg.stopReason ?? 'cancelled';
      fg.audioClosed = true;
      fg.receptionClosed = true;
      this.notifyReception(fg);
      clearTimeout(fg.timer);
      if (fg.backfillLease) releaseTaskOperationLease(fg.backfillLease);
      this.forgetSessionIfCurrent(fg);
    }
    for (const [sid, bg] of this.backgroundSessions) {
      if (bg.taskId !== id) continue;
      bg.acceptingFrames = false;
      bg.stopped = true;
      bg.stopReason = bg.stopReason ?? 'cancelled';
      bg.audioClosed = true;
      bg.receptionClosed = true;
      this.notifyReception(bg);
      clearTimeout(bg.timer);
      if (bg.backfillLease) releaseTaskOperationLease(bg.backfillLease);
      this.backgroundSessions.delete(sid);
      this.forgetSessionIfCurrent(bg);
    }
    const finalizing = this.finalizingSessions.get(id);
    if (finalizing) {
      finalizing.acceptingFrames = false;
      finalizing.stopped = true;
      finalizing.stopReason = finalizing.stopReason ?? 'cancelled';
      finalizing.audioClosed = true;
      finalizing.receptionClosed = true;
      this.notifyReception(finalizing);
      if (finalizing.backfillLease) releaseTaskOperationLease(finalizing.backfillLease);
      this.finalizingSessions.delete(id);
      this.finalizingPromises.delete(id);
      this.forgetSessionIfCurrent(finalizing);
    }
    const cleanupPromises: Promise<unknown>[] = [];
    const handles = this.backgroundCancelHandles.get(id);
    if (handles) {
      for (const entry of handles.values()) {
        try {
          const maybePromise = entry.cancel();
          if (maybePromise && typeof (maybePromise as Promise<unknown>).then === 'function') {
            cleanupPromises.push(maybePromise as Promise<unknown>);
          }
        } catch {
          // Best effort; still cancel task state.
        }
      }
    }
    const offlineRun = this.runningOfflineAsr.get(id);
    if (offlineRun) {
      offlineRun.cancelled = true;
      offlineRun.abortController.abort();
    }
    const controller = this.activeSplits.get(id);
    if (controller) {
      controller.abort();
      // Issue #23: keep the active marker until the owning background task's
      // `finally` clears it. Removing it here opens a window where the same
      // source could be re-scheduled before the aborted child has fully exited.
    }
    const priorBackfill = this.backfillStatuses.get(id);
    if (
      priorBackfill &&
      (priorBackfill.state === 'planned' ||
        priorBackfill.state === 'capturing' ||
        priorBackfill.state === 'finalizing')
    ) {
      this.backfillStatuses.set(id, {
        ...priorBackfill,
        state: 'cancelled',
        completedAt: new Date().toISOString(),
        message: '任务已取消；已落盘的补录分片保留在课程素材中'
      });
    }
    const task = ctx.tasks.getTask(id);
    if (!task) return { result: { ok: false, error: `任务不存在：${id}` }, cleanupPromises };
    if (task.preview) {
      cleanupPreviewArtifacts(ctx.userDataDir, id);
    }
    const updated = patchTask(ctx, id, {
      status: 'cancelled',
      progressLabel: '已取消',
      ...(task.preview ? { preview: null } : {}),
      draftGenerationSeq: (task.draftGenerationSeq ?? 0) + 1
    });
    if (!updated) return { result: { ok: false, error: `取消任务失败：${id}` }, cleanupPromises };
    return { result: { ok: true, task: updated }, cleanupPromises };
  }

  cancelTask(id: string): DistillTaskActionResult {
    return this.cancelTaskInternal(id).result;
  }

  async cancelTaskAsync(id: string): Promise<DistillTaskActionResult> {
    const { result, cleanupPromises } = this.cancelTaskInternal(id);
    if (cleanupPromises.length > 0) {
      await Promise.allSettled(cleanupPromises);
    }
    return result;
  }

  /** Issue #23: true when this task currently owns a download/split/ASR run. */
  isRunningTask(id: string): boolean {
    if (
      this.activeSplits.has(id) ||
      this.runningOfflineAsr.has(id) ||
      this.finalizingSessions.has(id) ||
      Boolean(this.session?.taskId === id && !this.session.stopped)
    ) {
      return true;
    }
    for (const bg of this.backgroundSessions.values()) {
      if (bg.taskId === id && !bg.stopped) return true;
    }
    return false;
  }

  isOfflineAsrRunning(id: string): boolean {
    return this.runningOfflineAsr.has(id);
  }

  /**
   * P1-10: mirror a human frame deletion into the live capture session so the
   * pool, card list and frame/anchor counters cannot be overwritten by the
   * next progress patch with pre-deletion numbers.
   */
  syncManualFrameDeletion(taskId: string, cardId: string): boolean {
    const id = nonEmpty(taskId);
    const victimId = nonEmpty(cardId);
    const session = this.session ?? this.sessionsByTask.get(id) ?? null;
    if (!id || !victimId || !session || session.taskId !== id) return false;
    const pool = session.framePool?.pool;
    const poolAnchor = pool
      ?.getEntries()
      .find((entry) => entry.cardId === victimId)?.anchorMs;
    const removal = this.removeSessionCardMembers(session, victimId);
    const anchorSeconds =
      removal.anchorSeconds ?? (poolAnchor !== undefined ? Math.floor(poolAnchor / 1000) : null);
    if (pool?.removeById(victimId)) {
      session.capturedFrames = Math.max(0, session.capturedFrames - 1);
      if (anchorSeconds !== null) {
        const anchorIndex = session.captureAnchors.indexOf(anchorSeconds);
        if (anchorIndex >= 0) session.captureAnchors.splice(anchorIndex, 1);
      }
      const ctx = this.ctx;
      if (ctx) {
        this.patchSessionTask(ctx, session, this.captureProgressPatch(session));
        ctx.events.emit('cards:changed', { day: session.day });
      }
    }
    return true;
  }

  /** Removes one card from every live membership/timeline list on the session. */
  private removeSessionCardMembers(
    session: AutoCaptureSession,
    cardId: string
  ): { removed: boolean; anchorSeconds: number | null } {
    const index = session.cardIds.indexOf(cardId);
    let anchorSeconds: number | null = null;
    if (index >= 0) {
      if (index < session.captureAnchors.length) anchorSeconds = session.captureAnchors[index] ?? null;
      session.cardIds.splice(index, 1);
    }
    const timelineBefore = session.capturedTimeline.length;
    const removedEntry = session.capturedTimeline.find((entry) => entry.cardId === cardId);
    if (removedEntry) anchorSeconds = removedEntry.anchorSeconds;
    session.capturedTimeline = session.capturedTimeline.filter(
      (entry) =>
        entry.cardId !== cardId &&
        (anchorSeconds === null || Math.abs(entry.anchorSeconds - anchorSeconds) > 1e-6)
    );
    this.sessionCardIndex.set(session.taskId, [...session.cardIds]);
    return {
      removed: index >= 0 || session.capturedTimeline.length !== timelineBefore,
      anchorSeconds
    };
  }

  /**
   * Issue #23: retry an exact failed/cancelled empty download task without
   * searching by URL. The shared `resumeTaskId` path preserves task/pack IDs.
   */
  resumeDownloadTask(id: string): Promise<DistillTaskActionResult> {
    const ctx = this.requireContext();
    if (!ctx) return Promise.resolve({ ok: false, error: 'video-distill 插件尚未初始化' });
    const task = ctx.tasks.getTask(id);
    if (!task) return Promise.resolve({ ok: false, error: `任务不存在：${id}` });
    if (task.source !== 'download_url') {
      return Promise.resolve({ ok: false, task, error: '无法确认该任务为 URL 下载任务' });
    }
    if (task.status === 'queued' || task.status === 'preparing') {
      return Promise.resolve({ ok: true, task });
    }
    if (task.status !== 'failed' && task.status !== 'cancelled') {
      return Promise.resolve({ ok: false, task, error: '只有失败或已取消的空下载任务可以重试' });
    }
    if (
      task.frameCount ||
      task.segmentCount ||
      task.audioChunkCount ||
      task.hasAudio ||
      task.cardIds?.length ||
      task.audioCardIds?.length
    ) {
      return Promise.resolve({ ok: false, task, error: '该任务已有素材，不能重新下载覆盖' });
    }
    const provider = parseAsrProvider(task.asrProvider);
    const captureAudio = effectiveCaptureAudio(
      task.contentProfile,
      task.captureAudio !== undefined ? task.captureAudio : this.resolveDefaultCaptureAudio()
    );
    return this.startWebDistill({
      mode: 'download_url',
      url: task.sourceUrl,
      title: task.title,
      subject: task.subject,
      course: sanitizeAsrCourseText(task.course),
      lesson: task.lesson,
      ...(task.contentProfile ? { contentProfile: task.contentProfile } : {}),
      ...(task.contentUseAdvanced !== undefined
        ? { contentUseAdvanced: task.contentUseAdvanced }
        : {}),
      ...(task.detectionMode
        ? { frameMode: task.detectionMode, detectionMode: task.detectionMode }
        : {}),
      ...(task.sensitivity ? { sensitivity: task.sensitivity } : {}),
      ...(task.intervalSeconds !== undefined ? { intervalSeconds: task.intervalSeconds } : {}),
      ...(task.maxFrames !== undefined && task.maxFrames !== null
        ? { maxFrames: task.maxFrames }
        : {}),
      asrMode: task.asrMode === 'offline' ? 'offline' : 'realtime',
      captureAudio,
      ...(provider ? { asrProvider: provider } : {}),
      resumeTaskId: id
    });
  }

  /**
   * Unified read-only capture lifecycle projection across foreground,
   * background, finalizing, offline ASR, active splits, and persisted tasks.
   */
  getCaptureLifecycle(taskId?: string): CaptureLifecycle {
    const requestedId = nonEmpty(taskId);
    const mediaOf = (session: AutoCaptureSession) => ({
      mediaKey: session.mediaKey,
      videoId: session.videoId,
      url: session.url || null,
      title: session.mediaTitle ?? (session.title || null),
      durationSeconds: session.observedDurationSeconds ?? session.lastDurationSeconds
    });

    const projectSession = (
      kind: 'foreground' | 'background',
      session: AutoCaptureSession,
      forceDraining = false
    ): CaptureLifecycle => {
      const draining =
        forceDraining ||
        this.finalizingSessions.get(session.taskId) === session ||
        this.finalizingPromises.has(session.taskId) ||
        Boolean(session.finalizePromise);
      const isLive = !session.stopped && !session.finalized && !draining;
      const phase: CaptureLifecyclePhase = draining
        ? 'draining'
        : session.finalized
          ? 'sealed'
          : session.stopped
            ? session.stopReason === 'cancelled'
              ? 'cancelled'
              : 'sealed'
            : session.suspendedForLessonSwitch
              ? 'suspended'
              : session.awaitingMediaOwner || session.awaitingLessonOwner
                ? 'boundary_pending'
                : session.lastObservedPaused
                  ? 'paused'
                  : 'capturing';
      const acceptingFrames =
        isLive &&
        session.acceptingFrames !== false &&
        session.contentProfile !== 'audio_only' &&
        !session.suspendedForLessonSwitch &&
        !session.awaitingMediaOwner &&
        !session.awaitingLessonOwner;
      const acceptingAudio =
        isLive &&
        session.captureAudio &&
        !session.audioClosed &&
        !session.receptionClosed &&
        !session.suspendedForLessonSwitch &&
        !session.awaitingMediaOwner &&
        !session.awaitingLessonOwner;
      const allowedActions =
        phase === 'draining'
          ? ['stop', 'cancel', 'get_task']
          : phase === 'capturing' || phase === 'paused' || phase === 'boundary_pending' || phase === 'suspended'
            ? kind === 'foreground'
              ? ['update', 'play', 'pause', 'stop', 'finish_preparation', 'cancel', 'get_task']
              : ['cancel', 'get_task']
            : ['get_task'];
      return {
        kind,
        taskId: session.taskId,
        captureSessionId: session.captureSessionId,
        generation: session.generation,
        phase,
        boundMedia: mediaOf(session),
        acceptingFrames,
        acceptingAudio,
        stopReason: session.stopReason ?? null,
        tailConfirmed:
          session.tailConfirmed !== undefined && session.tailConfirmed !== null
            ? session.tailConfirmed
            : session.drainTimedOut
              ? false
              : session.finalized
                ? true
                : null,
        allowedActions
      };
    };

    if (requestedId) {
      if (this.session && this.session.taskId === requestedId) {
        return projectSession('foreground', this.session);
      }
      const finalizing = this.finalizingSessions.get(requestedId);
      if (finalizing) {
        return projectSession(finalizing.isBackground ? 'background' : 'foreground', finalizing, true);
      }
      for (const bg of this.backgroundSessions.values()) {
        if (bg.taskId === requestedId) return projectSession('background', bg);
      }
      if (this.runningOfflineAsr.has(requestedId)) {
        const task = this.ctx?.tasks.getTask(requestedId) ?? null;
        return {
          kind: 'offline_asr',
          taskId: requestedId,
          captureSessionId: this.sessionsByTask.get(requestedId)?.captureSessionId ?? null,
          generation: this.latestSessionGenerationByTask.get(requestedId) ?? 0,
          phase: 'asr',
          boundMedia: task
            ? {
                mediaKey: task.mediaKey ?? null,
                videoId: null,
                url: task.sourceUrl || null,
                title: task.title || null,
                durationSeconds: task.durationSeconds
              }
            : null,
          acceptingFrames: false,
          acceptingAudio: false,
          stopReason: null,
          tailConfirmed: null,
          allowedActions: ['cancel', 'get_task']
        };
      }
      if (this.finalizingPromises.has(requestedId)) {
        const tracked = this.sessionsByTask.get(requestedId) ?? null;
        return {
          kind: tracked?.isBackground ? 'background' : 'foreground',
          taskId: requestedId,
          captureSessionId: tracked?.captureSessionId ?? null,
          generation: tracked?.generation ?? (this.latestSessionGenerationByTask.get(requestedId) ?? 0),
          phase: 'draining',
          boundMedia: tracked ? mediaOf(tracked) : null,
          acceptingFrames: false,
          acceptingAudio: false,
          stopReason: tracked?.stopReason ?? null,
          tailConfirmed: tracked?.tailConfirmed ?? null,
          allowedActions: ['stop', 'cancel', 'get_task']
        };
      }
      if (this.activeSplits.has(requestedId)) {
        const task = this.ctx?.tasks.getTask(requestedId) ?? null;
        return {
          kind: 'split',
          taskId: requestedId,
          captureSessionId: null,
          generation: 0,
          phase: 'capturing',
          boundMedia: task
            ? {
                mediaKey: task.mediaKey ?? null,
                videoId: null,
                url: task.sourceUrl || null,
                title: task.title || null,
                durationSeconds: task.durationSeconds
              }
            : null,
          acceptingFrames: false,
          acceptingAudio: false,
          stopReason: null,
          tailConfirmed: null,
          allowedActions: ['cancel', 'get_task']
        };
      }
      const tracked = this.sessionsByTask.get(requestedId) ?? null;
      const task = this.ctx?.tasks.getTask(requestedId) ?? null;
      if (task) {
        const phase: CaptureLifecyclePhase =
          task.status === 'cancelled'
            ? 'cancelled'
            : task.status === 'failed'
              ? 'failed'
              : task.status === 'ready_for_agent' || task.status === 'distilled'
                ? 'ready'
                : isTaskAwaitingStrategy(task)
                  ? 'awaiting_strategy'
                  : task.interruptedAt
                    ? 'paused'
                    : 'idle';
        return {
          kind: 'task',
          taskId: requestedId,
          captureSessionId: tracked?.captureSessionId ?? null,
          generation: tracked?.generation ?? (this.latestSessionGenerationByTask.get(requestedId) ?? 0),
          phase,
          boundMedia: {
            mediaKey: task.mediaKey ?? tracked?.mediaKey ?? null,
            videoId: tracked?.videoId ?? null,
            url: task.sourceUrl || null,
            title: task.title || null,
            durationSeconds: task.durationSeconds
          },
          acceptingFrames: false,
          acceptingAudio: false,
          stopReason: tracked?.stopReason ?? null,
          tailConfirmed: tracked?.tailConfirmed ?? null,
          allowedActions: isTaskAwaitingStrategy(task)
            ? ['continue_capture', 'cancel', 'get_task']
            : task.status === 'preparing' && task.interruptedAt
              ? ['finish_preparation', 'get_task']
              : ['get_task']
        };
      }
      return {
        kind: 'none',
        taskId: requestedId,
        captureSessionId: null,
        generation: 0,
        phase: 'idle',
        boundMedia: null,
        acceptingFrames: false,
        acceptingAudio: false,
        stopReason: null,
        tailConfirmed: null,
        allowedActions: []
      };
    }

    if (this.session) return projectSession('foreground', this.session);
    if (this.finalizingSessions.size > 0) {
      const first = [...this.finalizingSessions.values()][0]!;
      return projectSession(first.isBackground ? 'background' : 'foreground', first, true);
    }
    if (this.backgroundSessions.size > 0) {
      const first = [...this.backgroundSessions.values()][0]!;
      return projectSession('background', first);
    }
    return {
      kind: 'none',
      taskId: null,
      captureSessionId: null,
      generation: 0,
      phase: 'idle',
      boundMedia: null,
      acceptingFrames: false,
      acceptingAudio: false,
      stopReason: null,
      tailConfirmed: null,
      allowedActions: []
    };
  }

  getAutoCaptureState(): WebAutoCaptureState {
    const session = this.session;
    if (session?.stopped) {
      // P1-01: a stopped-but-tracked session is never reported as active.
      return { ...EMPTY_AUTO_CAPTURE };
    }
    if (!session) return { ...EMPTY_AUTO_CAPTURE };
    // D02: the active session's learning day and lesson URL are exposed so the
    // main process can align foreground cards across midnight / 05:00.
    const state: WebAutoCaptureState & {
      day?: string;
      sourceUrl?: string;
      captureSessionId?: string;
      preSample?: boolean;
      preSampleTargetSeconds?: number | null;
    } = {
      active: !session.stopped,
      taskId: session.taskId,
      captureSessionId: session.captureSessionId,
      ...(session.preSample
        ? {
            preSample: true,
            preSampleTargetSeconds: session.preSampleTargetSeconds ?? null
          }
        : {}),
      day: session.day,
      sourceUrl: session.url,
      intervalSeconds: session.intervalSeconds,
      capturedFrames: session.capturedFrames,
      startedAt: session.startedAt,
      lastCaptureAt: session.lastCaptureAt,
      mode: session.detectionMode,
      sensitivity: session.sensitivity,
      captureAudio: session.captureAudio,
      autoFinalizeOnLessonSwitch: session.autoFinalizeOnLessonSwitch,
      asrMode: session.asrMode,
      pendingAudioChunks: session.pendingAudioChunks,
      failedAudioChunks: session.failedAudioChunks,
      frameLimitReached: session.frameLimitReached,
      effectiveMaxFrames: session.effectiveMaxFrames,
      poolActive: session.framePool !== null,
      ...(session.framePool
        ? {
            poolSize: session.framePool.pool.getStats().size,
            replacedFrames: session.replacedFrames
          }
        : { replacedFrames: session.replacedFrames }),
      observedDurationSeconds: session.observedDurationSeconds ?? session.lastDurationSeconds,
      ...(session.contentProfile ? { contentProfile: session.contentProfile } : {}),
      mediaKey: session.mediaKey,
      mediaTitle: session.mediaTitle,
      mediaAuthor: session.mediaAuthor,
      singleVideoUrl: session.singleVideoUrl,
      pageUrl: session.pageUrl,
      awaitingMediaOwner: session.awaitingMediaOwner,
      suspendedForLessonSwitch: session.suspendedForLessonSwitch,
      audioQuarantined: session.audioQuarantined === true || session.boundaryQuarantined === true,
      audioQuarantineEpoch: session.audioQuarantineEpoch ?? 0,
      pendingMediaSwitchKey: session.pendingMediaSwitch?.mediaKey ?? null,
      audioSeconds: session.audioSeconds,
      audioChunks: session.audioChunks,
      transcribedSegments: session.transcribedSegments,
      skippedDuplicates: session.skippedDuplicates,
      nullFrames: session.nullFrames,
      seekForwards: session.seekForwards,
      seekBackwards: session.seekBackwards,
      revisitSkips: session.revisitSkips,
      lastCaptureSource: session.lastCaptureSource ?? undefined
    };
    return state;
  }

  async dispose(): Promise<void> {
    const ctx = this.ctx;
    const timeoutMs = this.options.disposeDrainTimeoutMs ?? DISPOSE_DRAIN_TIMEOUT_MS;
    this.disposing = true;
    for (const controller of this.activeSplits.values()) {
      try {
        controller.abort();
      } catch {
        // ignore
      }
    }
    const sessions: AutoCaptureSession[] = [];
    if (this.session) {
      this.session.stopped = true;
      this.session.audioClosed = true;
      this.session.receptionClosed = true;
      this.notifyReception(this.session);
      clearTimeout(this.session.timer);
      sessions.push(this.session);
      this.session = null;
    }
    for (const session of this.finalizingSessions.values()) {
      session.stopped = true;
      session.audioClosed = true;
      session.receptionClosed = true;
      this.notifyReception(session);
      sessions.push(session);
    }
    for (const bg of this.backgroundSessions.values()) {
      bg.stopped = true;
      bg.audioClosed = true;
      bg.receptionClosed = true;
      this.notifyReception(bg);
      clearTimeout(bg.timer);
      sessions.push(bg);
    }
    this.backgroundSessions.clear();
    this.finalizingSessions.clear();
    this.finalizingPromises.clear();
    if (ctx) {
      // Item 301: a quit must never orphan a live `web-auto` task as a fake
      // "运行中" row. Persist live counters + an explicit resumable marker;
      // the status enum stays `preparing` so历史 MCP/pipeline tests remain valid.
      this.persistActiveSessionsAsInterrupted(sessions, 'quit');
    }
    const drains: Array<Promise<unknown>> = [];
    for (const session of sessions) {
      drains.push(
        session.audioQueue.then(
          () => undefined,
          () => undefined
        )
      );
    }
    if (drains.length > 0) {
      await Promise.race([Promise.allSettled(drains), sleep(timeoutMs)]);
    }
    for (const session of sessions) {
      if (session.backfillLease) releaseTaskOperationLease(session.backfillLease);
    }
    this.sessionCardIndex.clear();
    this.backfillStatuses.clear();
    this.runningOfflineAsr.clear();
    this.activeSplits.clear();
    this.latestSessionGenerationByTask.clear();
    this.sessionsByTask.clear();
    this.ctx = null;
  }

  clearAutoCapture(): void {
    const interrupted: AutoCaptureSession[] = [];
    if (this.session) {
      this.session.stopped = true;
      this.session.audioClosed = true;
      this.session.receptionClosed = true;
      this.notifyReception(this.session);
      clearTimeout(this.session.timer);
      if (this.session.backfillLease) releaseTaskOperationLease(this.session.backfillLease);
      interrupted.push(this.session);
      this.session = null;
    }
    for (const session of this.finalizingSessions.values()) {
      session.stopped = true;
      session.audioClosed = true;
      session.receptionClosed = true;
      this.notifyReception(session);
      if (session.backfillLease) releaseTaskOperationLease(session.backfillLease);
      interrupted.push(session);
    }
    for (const bg of this.backgroundSessions.values()) {
      bg.stopped = true;
      bg.audioClosed = true;
      bg.receptionClosed = true;
      this.notifyReception(bg);
      clearTimeout(bg.timer);
      if (bg.backfillLease) releaseTaskOperationLease(bg.backfillLease);
      interrupted.push(bg);
    }
    this.backgroundSessions.clear();
    this.finalizingSessions.clear();
    this.finalizingPromises.clear();
    // Kernel stop() runs before dispose(); persist the last live counters here
    // as well so a graceful quit never leaves an orphaned「备料中」row.
    this.persistActiveSessionsAsInterrupted(interrupted, 'quit');
  }

  /**
   * Window-close / hot reload entry: persist the active session's counters and
   * a resumable interruption marker, then stop the interval. Unlike dispose()
   * the service remains usable and can adopt the same task on the next start.
   */
  pauseActiveSessionForWindowClose(options: { tailConfirmed?: boolean } = {}): void {
    const ctx = this.ctx;
    const session = this.session;
    if (!ctx || !session) return;
    this.session = null;
    session.stopped = true;
    clearTimeout(session.timer);
    session.receptionClosed = true;
    session.audioClosed = true;
    this.notifyReception(session);
    this.persistActiveSessionsAsInterrupted([session], 'window-close', options);
    if (this.sessionsByTask.get(session.taskId) === session) {
      this.sessionsByTask.delete(session.taskId);
    }
    if (session.backfillLease) releaseTaskOperationLease(session.backfillLease);
    ctx.events.emit('tasks:changed', { taskId: session.taskId });
  }

  // ---------------------------------------------------------------------------
  // Stage 2A: Lightweight pre-sample lifecycle + continuePreSample +补帧接口
  // ---------------------------------------------------------------------------

  private collectPreSampleFrame(
    ctx: PluginKernelContext,
    session: AutoCaptureSession,
    frame: CapturedCourseFrame
  ): void {
    if (!frame.png || frame.png.length === 0) return;
    if (
      typeof frame.durationSeconds === 'number' &&
      Number.isFinite(frame.durationSeconds) &&
      frame.durationSeconds > 0
    ) {
      const updatedWin = resolvePreSampleWindow(frame.durationSeconds);
      session.preSampleTargetSeconds = updatedWin.targetSeconds;
      session.preSampleShortFull = updatedWin.shortFull;
    }
    const anchorSeconds = Math.max(0, Number(frame.anchorSeconds) || 0);
    session.preSampleCapturedSeconds = Math.max(
      session.preSampleCapturedSeconds ?? 0,
      anchorSeconds
    );
    const digest = crypto.createHash('sha256').update(frame.png).digest('hex');
    const frames = session.preSampleFrames ?? [];
    session.preSampleFrames = frames;
    if (digest !== session.preSampleLastDigest) {
      session.preSampleLastDigest = digest;
      try {
        const jpg = encodePreviewJpeg(frame.png);
        if (frames.length < MAX_PREVIEW_FRAMES) {
          frames.push({ timeSeconds: anchorSeconds, buffer: jpg });
        } else {
          // Keep the opening frame and latest frame while maintaining <= 8 entries.
          frames.splice(1, 1);
          frames.push({ timeSeconds: anchorSeconds, buffer: jpg });
        }
        const live = ctx.tasks.getTask(session.taskId);
        if (live && live.preview?.phase === 'sampling') {
          this.patchSessionTask(ctx, session, {
            progressLabel: `预采样中：已采 ${frames.length} 张预览帧（目标 ${Math.round(session.preSampleTargetSeconds ?? 20)}s）`,
            preview: {
              ...live.preview,
              targetSeconds: session.preSampleTargetSeconds ?? live.preview.targetSeconds,
              capturedSeconds: session.preSampleCapturedSeconds,
              frameCount: frames.length,
              updatedAt: new Date().toISOString()
            }
          });
        }
      } catch (error) {
        ctx.log('video-distill-presample-frame-error', {
          taskId: session.taskId,
          message: errorMessage(error)
        });
      }
    }
    const targetSec =
      session.preSampleTargetSeconds ??
      resolvePreSampleWindow(session.observedDurationSeconds).targetSeconds;
    if (frame.ended === true || anchorSeconds >= targetSec) {
      this.triggerPreSampleBoundary(
        session,
        frame.ended === true ? 'ended' : 'pre_sample_target',
        anchorSeconds
      );
    }
  }

  private triggerPreSampleBoundary(
    session: AutoCaptureSession,
    reason: string,
    cutoffAnchorSeconds: number | null
  ): void {
    if (!session.preSample || session.preSampleFinalized || session.preSampleFinalizePromise) return;
    session.acceptingFrames = false;
    clearTimeout(session.timer);
    if (cutoffAnchorSeconds !== null && Number.isFinite(cutoffAnchorSeconds)) {
      session.preSampleCapturedSeconds = Math.max(
        session.preSampleCapturedSeconds ?? 0,
        Math.max(0, cutoffAnchorSeconds)
      );
    }
    if (!session.isBackground && this.options.onPreSampleBoundary) {
      this.options.onPreSampleBoundary({
        taskId: session.taskId,
        captureSessionId: session.captureSessionId,
        reason,
        capturedSeconds: session.preSampleCapturedSeconds ?? cutoffAnchorSeconds
      });
      return;
    }
    void this.finalizePreSampleSession({
      expectedTaskId: session.taskId,
      expectedCaptureSessionId: session.captureSessionId,
      stopReason: reason,
      capturedSeconds: session.preSampleCapturedSeconds ?? cutoffAnchorSeconds
    });
  }

  /**
   * Dedicated pre-sample finalizer for `auto_capture`. Never invokes
   * `finalizeStoppedSession` and never marks the task `ready_for_agent`.
   * Writes preview frames + single opening transcript pass to `previewStore`,
   * releases the session/finalizing map, then atomically publishes
   * `preview.phase = 'awaiting_strategy'`.
   */
  async finalizePreSampleSession(options?: {
    expectedTaskId?: string;
    expectedCaptureSessionId?: string;
    stopReason?: string;
    capturedSeconds?: number | null;
  }): Promise<FinalizePreSampleResult> {
    const ctx = this.ctx;
    if (!ctx) {
      return {
        ok: false,
        taskId: null,
        awaitingStrategy: false,
        transcriptReady: false,
        transcriptError: 'video-distill 插件尚未初始化',
        frameCount: 0
      };
    }
    const expectedTaskId = nonEmpty(options?.expectedTaskId);
    const expectedCaptureSessionId = nonEmpty(options?.expectedCaptureSessionId);
    let session: AutoCaptureSession | null =
      this.session && this.session.preSample ? this.session : null;
    if (!session && expectedTaskId) {
      const candidate = this.finalizingSessions.get(expectedTaskId);
      if (candidate?.preSample) session = candidate;
    }
    if (!session) {
      if (expectedTaskId) {
        const task = ctx.tasks.getTask(expectedTaskId);
        if (task && isTaskAwaitingStrategy(task)) {
          return {
            ok: true,
            taskId: expectedTaskId,
            awaitingStrategy: true,
            transcriptReady: task.preview?.transcriptReady === true,
            transcriptError: task.preview?.transcriptError ?? null,
            frameCount: task.preview?.frameCount ?? 0
          };
        }
      }
      return {
        ok: false,
        taskId: expectedTaskId || null,
        awaitingStrategy: false,
        transcriptReady: false,
        transcriptError: null,
        frameCount: 0
      };
    }
    if (
      (expectedTaskId && session.taskId !== expectedTaskId) ||
      (expectedCaptureSessionId && session.captureSessionId !== expectedCaptureSessionId)
    ) {
      return {
        ok: false,
        taskId: null,
        awaitingStrategy: false,
        transcriptReady: false,
        transcriptError: '会话身份不匹配',
        frameCount: 0
      };
    }
    if (session.preSampleFinalizePromise) return session.preSampleFinalizePromise;

    const targetSession = session;
    const taskId = targetSession.taskId;
    if (this.session === targetSession) this.session = null;
    targetSession.acceptingFrames = false;
    targetSession.stopped = true;
    targetSession.stopReason = targetSession.stopReason || nonEmpty(options?.stopReason) || 'pre_sample';
    clearTimeout(targetSession.timer);
    targetSession.stopRequestedAt = Date.now();
    targetSession.lastChunkAt = targetSession.lastChunkAt ?? targetSession.stopRequestedAt;
    this.finalizingSessions.set(taskId, targetSession);

    const run = async (): Promise<FinalizePreSampleResult> => {
      let tmpDir: string | null = null;
      try {
        const liveBefore = ctx.tasks.getTask(taskId);
        if (!liveBefore || liveBefore.status === 'cancelled') {
          cleanupPreviewArtifacts(ctx.userDataDir, taskId);
          return {
            ok: false,
            taskId,
            awaitingStrategy: false,
            transcriptReady: false,
            transcriptError: null,
            frameCount: 0
          };
        }
        const targetWindow = resolvePreSampleWindow(
          targetSession.observedDurationSeconds ?? liveBefore.durationSeconds
        );
        const targetSeconds = targetSession.preSampleTargetSeconds ?? targetWindow.targetSeconds;
        const shortFull = targetSession.preSampleShortFull ?? targetWindow.shortFull;

        patchTask(ctx, taskId, {
          progressLabel: '预采样：整理预览帧与前段转写',
          preview: {
            phase: 'draining_preview',
            targetSeconds,
            capturedSeconds: Math.max(
              targetSession.preSampleCapturedSeconds ?? 0,
              typeof options?.capturedSeconds === 'number' && Number.isFinite(options.capturedSeconds)
                ? Math.max(0, options.capturedSeconds)
                : 0
            ),
            sourceMode: 'auto_capture',
            frameCount: (targetSession.preSampleFrames ?? []).length,
            transcriptReady: false,
            updatedAt: new Date().toISOString()
          }
        });

        const graceMs = targetSession.captureAudio
          ? Math.max(0, this.options.finalChunkGraceMs ?? FINAL_CHUNK_GRACE_MS)
          : 0;
        if (graceMs > 0 && !targetSession.receptionClosed && !targetSession.finalChunkReceived) {
          await this.waitForReceptionClose(targetSession, graceMs);
        }
        targetSession.receptionClosed = true;
        targetSession.audioClosed = true;
        this.notifyReception(targetSession);

        const audioChunks = targetSession.preSampleAudioChunks ?? [];
        let transcriptText = '';
        let transcriptSegments: PreviewTranscriptSegment[] = [];
        let transcriptReady = false;
        let transcriptError: string | null = null;
        if (targetSession.captureAudio && audioChunks.length > 0) {
          const wavBuffers = audioChunks.map((chunk) => chunk.wav);
          const mergedWav = mergePcmWavBuffers(wavBuffers) ?? wavBuffers[0]!;
          const tmpRoot = path.join(ctx.store.root, 'tmp');
          fs.mkdirSync(tmpRoot, { recursive: true });
          tmpDir = fs.mkdtempSync(path.join(tmpRoot, 'preview-fg-'));
          const wavPath = path.join(tmpDir, 'preview-audio.wav');
          fs.writeFileSync(wavPath, mergedWav);
          try {
            const outcome = await transcribeWavChunked(ctx, wavPath, {
              course: targetSession.course,
              provider: targetSession.asrProvider,
              maxChunkSeconds: Math.min(
                Math.max(1, targetSeconds),
                localVideoAsrMaxSeconds(targetSession.asrProvider)
              ),
              workDir: tmpDir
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
          } catch (error) {
            transcriptReady = false;
            transcriptError = errorMessage(error);
          }
        }

        const liveAfterDrain = ctx.tasks.getTask(taskId);
        if (!liveAfterDrain || liveAfterDrain.status === 'cancelled') {
          cleanupPreviewArtifacts(ctx.userDataDir, taskId);
          return {
            ok: false,
            taskId,
            awaitingStrategy: false,
            transcriptReady: false,
            transcriptError: null,
            frameCount: 0
          };
        }

        const maxFrameTime = (targetSession.preSampleFrames ?? []).reduce(
          (best, entry) => Math.max(best, entry.timeSeconds),
          0
        );
        const capturedSeconds = Math.max(
          maxFrameTime,
          targetSession.preSampleCapturedSeconds ?? 0,
          typeof options?.capturedSeconds === 'number' && Number.isFinite(options.capturedSeconds)
            ? Math.max(0, options.capturedSeconds)
            : 0
        );

        const manifest = writePreviewArtifacts(ctx.userDataDir, taskId, {
          frames: targetSession.preSampleFrames ?? [],
          transcriptText,
          transcriptSegments,
          transcriptError,
          capturedSeconds,
          targetSeconds,
          shortFull
        });

        // Release session & finalizing markers BEFORE publishing awaiting_strategy.
        targetSession.preSampleFinalized = true;
        targetSession.finalized = true;
        if (this.finalizingSessions.get(taskId) === targetSession) {
          this.finalizingSessions.delete(taskId);
        }
        this.forgetSessionIfCurrent(targetSession);
        if (targetSession.backfillLease) releaseTaskOperationLease(targetSession.backfillLease);

        patchTask(ctx, taskId, {
          status: 'preparing',
          progress: 100,
          progressLabel: '预采样完成，等待选择蒸馏策略',
          durationSeconds:
            targetSession.observedDurationSeconds ?? liveAfterDrain.durationSeconds,
          interruptedAt: null,
          error: null,
          preview: {
            phase: 'awaiting_strategy',
            targetSeconds: manifest.targetSeconds,
            capturedSeconds: manifest.capturedSeconds,
            sourceMode: 'auto_capture',
            frameCount: manifest.frames.length,
            transcriptReady,
            transcriptError: manifest.transcriptError,
            updatedAt: new Date().toISOString()
          }
        });
        ctx.events.emit('tasks:changed', { taskId });
        return {
          ok: true,
          taskId,
          awaitingStrategy: true,
          transcriptReady,
          transcriptError: manifest.transcriptError,
          frameCount: manifest.frames.length
        };
      } finally {
        if (tmpDir) {
          try {
            fs.rmSync(tmpDir, { recursive: true, force: true });
          } catch {
            // Best effort cleanup.
          }
        }
        if (this.finalizingSessions.get(taskId) === targetSession) {
          this.finalizingSessions.delete(taskId);
        }
        this.forgetSessionIfCurrent(targetSession);
      }
    };
    targetSession.preSampleFinalizePromise = run();
    return targetSession.preSampleFinalizePromise;
  }

  /**
   * Transitions a task from `awaiting_strategy` into formal full capture/split
   * under the caller-selected strategy without re-downloading `download_url`
   * media and while keeping the same `taskId` / `packId`.
   */
  async continuePreSample(
    taskId: string,
    strategy: PreSampleStrategy = {}
  ): Promise<DistillTaskActionResult & { code?: string }> {
    const ctx = this.requireContext();
    if (!ctx) return { ok: false, code: 'FEATURE_UNAVAILABLE', error: 'video-distill 插件尚未初始化' };
    if (this.disposing || this.shutdownTailFlush) {
      return { ok: false, code: 'FEATURE_UNAVAILABLE', error: '应用正在退出，暂不接受新任务' };
    }
    const id = nonEmpty(taskId);
    if (!id) return { ok: false, code: 'INVALID_ARGUMENT', error: '缺少任务 ID' };

    const leaseResult = acquireTaskOperationLease(
      'video-distill-task',
      id,
      `continue-presample:${crypto.randomUUID()}`,
      'continue_presample'
    );
    if (!leaseResult.ok) {
      return {
        ok: false,
        code: 'TASK_BUSY',
        error: '该任务正在继续启动或其他操作中，请稍候再试'
      };
    }
    let leaseReleased = false;
    const releaseLeaseOnce = (): void => {
      if (leaseReleased) return;
      leaseReleased = true;
      releaseTaskOperationLease(leaseResult.lease);
    };

    try {
      const task = ctx.tasks.getTask(id);
      if (!task) return { ok: false, code: 'TASK_NOT_FOUND', error: `任务不存在：${id}` };
      if (task.preview?.phase === 'continuing') {
        return {
          ok: false,
          task,
          code: 'TASK_BUSY',
          error: '该任务正在切换至正式采集，请勿重复提交'
        };
      }
      if (!task.preview || task.preview.phase !== 'awaiting_strategy') {
        return {
          ok: false,
          task,
          code: 'INVALID_STATE',
          error: '该任务当前未处于预采样等待态（awaiting_strategy）'
        };
      }
      if (
        this.activeSplits.has(id) ||
        this.isTaskActivelyCapturing(id) ||
        this.runningOfflineAsr.has(id) ||
        this.finalizingSessions.has(id)
      ) {
        return {
          ok: false,
          task,
          code: 'TASK_BUSY',
          error: '该任务仍有活跃流程正在运行，请稍候再试'
        };
      }

      if (
        strategy.contentProfile !== undefined &&
        !isDistillContentPresetId(strategy.contentProfile)
      ) {
        return { ok: false, task, code: 'INVALID_ARGUMENT', error: '无效的 contentProfile 预设' };
      }
      if (strategy.detectionMode !== undefined && !isFrameMode(strategy.detectionMode)) {
        return {
          ok: false,
          task,
          code: 'INVALID_ARGUMENT',
          error: 'detectionMode 必须是 scene / hybrid / interval 之一'
        };
      }
      if (strategy.sensitivity !== undefined && !isSceneSensitivityValue(strategy.sensitivity)) {
        return {
          ok: false,
          task,
          code: 'INVALID_ARGUMENT',
          error: 'sensitivity 必须是 low / medium / high 之一'
        };
      }
      if (
        strategy.intervalSeconds !== undefined &&
        (typeof strategy.intervalSeconds !== 'number' ||
          !Number.isFinite(strategy.intervalSeconds) ||
          strategy.intervalSeconds <= 0)
      ) {
        return {
          ok: false,
          task,
          code: 'INVALID_ARGUMENT',
          error: 'intervalSeconds 必须是正数'
        };
      }
      if (
        strategy.asrMode !== undefined &&
        strategy.asrMode !== 'realtime' &&
        strategy.asrMode !== 'offline'
      ) {
        return {
          ok: false,
          task,
          code: 'INVALID_ARGUMENT',
          error: 'asrMode 必须是 realtime / offline 之一'
        };
      }
      if (
        strategy.asrProvider !== undefined &&
        strategy.asrProvider !== 'local-whisper' &&
        strategy.asrProvider !== 'macos-speech' &&
        strategy.asrProvider !== 'openai-api'
      ) {
        return {
          ok: false,
          task,
          code: 'INVALID_ARGUMENT',
          error: 'asrProvider 必须是 local-whisper / macos-speech / openai-api 之一'
        };
      }

      const effectiveProfile = strategy.contentProfile ?? task.contentProfile;
      if (effectiveProfile === 'audio_only' && strategy.captureAudio === false) {
        return {
          ok: false,
          task,
          code: 'INVALID_ARGUMENT',
          error: 'audio_only 纯音频模式与 captureAudio=false 冲突'
        };
      }
      const hasDetectionOverride =
        strategy.detectionMode !== undefined ||
        strategy.sensitivity !== undefined ||
        strategy.intervalSeconds !== undefined;
      const contentUseAdvanced =
        strategy.contentUseAdvanced !== undefined
          ? strategy.contentUseAdvanced
          : hasDetectionOverride
            ? true
            : Boolean(task.contentUseAdvanced);
      const maxFramesResolution =
        strategy.maxFrames !== undefined
          ? this.resolveTaskMaxFrames(strategy.maxFrames, effectiveProfile)
          : task.maxFrames !== undefined && task.maxFrames !== null && effectiveProfile !== 'audio_only'
            ? { ok: true as const, maxFrames: task.maxFrames }
            : this.resolveTaskMaxFrames(undefined, effectiveProfile);
      if (!maxFramesResolution.ok) {
        return { ok: false, task, code: 'INVALID_ARGUMENT', error: maxFramesResolution.error };
      }
      const resolvedMaxFrames = maxFramesResolution.maxFrames;
      const effectiveCapture = effectiveCaptureAudio(
        effectiveProfile,
        strategy.captureAudio !== undefined
          ? strategy.captureAudio
          : task.captureAudio !== undefined
            ? task.captureAudio
            : true
      );
      const asrMode: AsrMode =
        strategy.asrMode ?? (task.asrMode === 'offline' ? 'offline' : 'realtime');
      const asrProvider = this.resolveAsrProvider(strategy.asrProvider ?? parseAsrProvider(task.asrProvider));

      const prevPreview = task.preview;
      const restoreAwaiting = (message: string): DistillTask | null =>
        patchTask(ctx, id, {
          status: 'preparing',
          progressLabel: '预采样完成，等待选择蒸馏策略',
          error: message,
          preview: {
            ...prevPreview,
            phase: 'awaiting_strategy',
            updatedAt: new Date().toISOString()
          }
        });

      // Atomically lock into `continuing` before touching resources or awaiting.
      runWithTaskOperationLease(leaseResult.lease, () => {
        patchTask(ctx, id, {
          progressLabel: '正在按新策略启动正式采集',
          error: null,
          preview: {
            ...prevPreview,
            phase: 'continuing',
            updatedAt: new Date().toISOString()
          }
        });
      });

      if (prevPreview.sourceMode === 'auto_capture') {
        if (typeof this.options.continueForegroundPreSample !== 'function') {
          const restored = runWithTaskOperationLease(leaseResult.lease, () =>
            restoreAwaiting('当前环境未挂载前台继续采集回调')
          );
          return {
            ok: false,
            task: restored ?? task,
            code: 'FEATURE_UNAVAILABLE',
            error: '当前环境未挂载前台继续采集回调'
          };
        }
        const effectiveStrategy: PreSampleStrategy = {
          ...(effectiveProfile ? { contentProfile: effectiveProfile } : {}),
          contentUseAdvanced,
          ...(strategy.detectionMode ?? task.detectionMode
            ? { detectionMode: strategy.detectionMode ?? task.detectionMode }
            : {}),
          ...(strategy.sensitivity ?? task.sensitivity
            ? { sensitivity: strategy.sensitivity ?? task.sensitivity }
            : {}),
          ...(strategy.intervalSeconds ?? task.intervalSeconds
            ? { intervalSeconds: strategy.intervalSeconds ?? task.intervalSeconds }
            : {}),
          maxFrames: resolvedMaxFrames,
          captureAudio: effectiveCapture,
          asrMode,
          asrProvider
        };
        const currentForHook = ctx.tasks.getTask(id) ?? task;
        let hookResult: DistillTaskActionResult;
        try {
          hookResult = await runWithTaskOperationLease(leaseResult.lease, () =>
            this.options.continueForegroundPreSample!({
              taskId: id,
              task: currentForHook,
              strategy: effectiveStrategy
            })
          );
        } catch (error) {
          const message = errorMessage(error);
          const restored = runWithTaskOperationLease(leaseResult.lease, () =>
            restoreAwaiting(message)
          );
          return { ok: false, task: restored ?? task, code: 'START_FAILED', error: message };
        }
        if (!hookResult.ok) {
          const message = hookResult.error ?? '前台正式采集启动失败';
          const hookCode =
            (hookResult as DistillTaskActionResult & { code?: string }).code ?? 'START_FAILED';
          const restored = runWithTaskOperationLease(leaseResult.lease, () =>
            restoreAwaiting(message)
          );
          return { ok: false, task: restored ?? task, code: hookCode, error: message };
        }
        if (!hookResult.task || hookResult.task.id !== id) {
          const mismatchedId = hookResult.task?.id ?? 'unknown';
          const message = `前台返回的采集任务（${mismatchedId}）与目标预采样任务（${id}）不一致，已恢复等待态并拒绝误报成功`;
          const restored = runWithTaskOperationLease(leaseResult.lease, () =>
            restoreAwaiting(message)
          );
          return { ok: false, task: restored ?? task, code: 'TASK_BUSY', error: message };
        }
        return hookResult;
      }

      const sourcePath =
        prevPreview.sourceMode === 'download_url'
          ? prevPreview.stagedSourcePath ?? null
          : prevPreview.sourceRef ?? task.localPath ?? null;
      if (
        prevPreview.sourceMode === 'download_url' &&
        !isOwnedStagedSourcePath(ctx.userDataDir, id, sourcePath)
      ) {
        const message = '预采样保留的下载源文件无效或已丢失';
        const restored = runWithTaskOperationLease(leaseResult.lease, () => restoreAwaiting(message));
        return { ok: false, task: restored ?? task, code: 'SOURCE_MISSING', error: message };
      }
      if (!sourcePath) {
        const message = '找不到预采样对应的源视频文件';
        const restored = runWithTaskOperationLease(leaseResult.lease, () => restoreAwaiting(message));
        return { ok: false, task: restored ?? task, code: 'SOURCE_MISSING', error: message };
      }
      try {
        const stat = fs.statSync(sourcePath);
        if (!stat.isFile()) throw new Error('source is not a regular file');
        fs.accessSync(sourcePath, fs.constants.R_OK);
      } catch {
        const message =
          prevPreview.sourceMode === 'download_url'
            ? '预采样保留的下载源文件已丢失'
            : '本地视频原文件已不可访问';
        const restored = runWithTaskOperationLease(leaseResult.lease, () => restoreAwaiting(message));
        return { ok: false, task: restored ?? task, code: 'SOURCE_MISSING', error: message };
      }

      const resolvedSplit = resolveLocalVideoSplitParams({
        contentProfile: effectiveProfile,
        contentUseAdvanced,
        detectionMode: strategy.detectionMode ?? task.detectionMode,
        sensitivity: strategy.sensitivity ?? task.sensitivity,
        intervalSeconds: strategy.intervalSeconds ?? task.intervalSeconds
      });
      const updated = runWithTaskOperationLease(leaseResult.lease, () =>
        patchTask(ctx, id, {
          status: 'preparing',
          progress: prevPreview.sourceMode === 'download_url' ? 35 : 0,
          progressLabel:
            prevPreview.sourceMode === 'download_url'
              ? '复用预采样已下载文件，开始正式拆分与转写'
              : '预采样完成，开始正式拆分与转写',
          ...(effectiveProfile ? { contentProfile: effectiveProfile } : {}),
          contentUseAdvanced: resolvedSplit.contentUseAdvanced,
          detectionMode: resolvedSplit.detectionMode ?? null,
          sensitivity: resolvedSplit.sensitivity ?? null,
          intervalSeconds: resolvedSplit.intervalSeconds,
          maxFrames: resolvedMaxFrames,
          captureAudio: effectiveCapture,
          asrMode,
          asrProvider,
          interruptedAt: null,
          error: null,
          preview: null
        })
      );
      const startedTask = updated ?? ctx.tasks.getTask(id) ?? task;
      const isDownloadSource = prevPreview.sourceMode === 'download_url';
      cleanupPreviewArtifacts(ctx.userDataDir, id, { keepStagedSource: isDownloadSource });

      const controller = new AbortController();
      this.activeSplits.set(id, controller);
      const work = async (): Promise<void> => {
        try {
          await runLocalVideoSplitSafe({
            ctx,
            task: {
              ...startedTask,
              ...(effectiveProfile ? { contentProfile: effectiveProfile } : {})
            },
            filePath: sourcePath,
            sourceUrl: startedTask.sourceUrl,
            day: startedTask.day,
            title: startedTask.title,
            subject: startedTask.subject,
            course: sanitizeAsrCourseText(startedTask.course),
            lesson: startedTask.lesson,
            contentProfile: effectiveProfile,
            contentUseAdvanced: resolvedSplit.contentUseAdvanced,
            frameMode: resolvedSplit.frameMode,
            detectionMode: resolvedSplit.detectionMode,
            sensitivity: resolvedSplit.sensitivity,
            intervalSeconds: resolvedSplit.intervalSeconds,
            maxFrames: resolvedMaxFrames,
            runAsr: effectiveCapture && asrMode === 'realtime',
            asrMode,
            asrProvider,
            captureAudio: effectiveCapture,
            ...(this.options.resolveLocalFallbackProvider
              ? { resolveLocalFallbackProvider: this.options.resolveLocalFallbackProvider }
              : {}),
            origin: isDownloadSource ? 'download_url' : 'local_video',
            signal: controller.signal,
            isCancelled: () => {
              const live = ctx.tasks.getTask(id);
              return !live || live.status === 'cancelled';
            }
          });
        } finally {
          if (this.activeSplits.get(id) === controller) this.activeSplits.delete(id);
          if (isDownloadSource) {
            cleanupPreviewArtifacts(ctx.userDataDir, id);
          }
        }
      };
      this.launchBackground(`continue-presample:${id}`, work);
      releaseLeaseOnce();
      return { ok: true, task: startedTask };
    } finally {
      releaseLeaseOnce();
    }
  }

  /**
   * Appends a single JPEG supplemental frame directly to an existing task
   * without entering the automatic `BoundedFramePool` eviction pool or adding
   * manual feedback training tags.
   */
  async appendSupplementalFrame(
    input: AppendSupplementalFrameInput
  ): Promise<AppendSupplementalFrameResult> {
    const ctx = this.requireContext();
    if (!ctx) {
      return { ok: false, code: 'FEATURE_UNAVAILABLE', error: 'video-distill 插件尚未初始化' };
    }
    if (this.disposing || this.shutdownTailFlush) {
      return { ok: false, code: 'FEATURE_UNAVAILABLE', error: '应用正在退出，暂不接受补帧' };
    }
    const taskId = nonEmpty(input?.taskId);
    if (!taskId) {
      return { ok: false, code: 'INVALID_ARGUMENT', error: '缺少 taskId' };
    }
    const anchorSeconds = Number(input?.anchorSeconds);
    if (!Number.isFinite(anchorSeconds) || anchorSeconds < 0) {
      return { ok: false, code: 'INVALID_ARGUMENT', error: 'anchorSeconds 必须为非负有限数字' };
    }
    const jpegBuf = Buffer.isBuffer(input?.jpeg) ? input.jpeg : null;
    if (
      !jpegBuf ||
      jpegBuf.length < 4 ||
      jpegBuf[0] !== 0xff ||
      jpegBuf[1] !== 0xd8 ||
      jpegBuf[2] !== 0xff
    ) {
      return { ok: false, code: 'INVALID_ARGUMENT', error: 'jpeg 必须是有效的 JPEG 字节数据' };
    }
    let width = 0;
    let height = 0;
    try {
      const decoded = jpeg.decode(jpegBuf, { useTArray: true });
      width = decoded.width;
      height = decoded.height;
    } catch {
      return { ok: false, code: 'INVALID_ARGUMENT', error: 'jpeg 数据无法解码' };
    }
    if (!(width > 0 && height > 0)) {
      return { ok: false, code: 'INVALID_ARGUMENT', error: 'jpeg 尺寸无效' };
    }

    const task = ctx.tasks.getTask(taskId);
    if (!task) {
      return { ok: false, code: 'TASK_NOT_FOUND', error: `任务不存在：${taskId}` };
    }
    if (task.kind !== 'web_distill' && task.kind !== 'local_video') {
      return {
        ok: false,
        code: 'INVALID_TASK_KIND',
        error: '仅支持向视频蒸馏任务（web_distill / local_video）追加补帧，已拒绝非视频任务'
      };
    }
    if (task.status === 'distilled') {
      return { ok: false, code: 'ALREADY_DISTILLED', error: '任务已成稿，禁止继续补帧' };
    }
    if (task.status === 'cancelled') {
      return { ok: false, code: 'TASK_CANCELLED', error: '任务已取消，禁止继续补帧' };
    }
    if (isTaskAwaitingStrategy(task)) {
      return { ok: false, code: 'AWAITING_STRATEGY', error: '任务正在预采样等待态，请先正式开采后再补帧' };
    }
    if (task.preview) {
      return { ok: false, code: 'TASK_BUSY', error: '任务仍在预采样阶段，暂不支持补帧' };
    }
    if (
      this.activeSplits.has(taskId) ||
      this.runningOfflineAsr.has(taskId) ||
      this.finalizingSessions.has(taskId) ||
      getActiveTaskOperation('video-distill-task', taskId)
    ) {
      return { ok: false, code: 'TASK_BUSY', error: '任务正在拆分、转写或处理中，请稍候再补帧' };
    }

    // Strict media source attribution check: prevent cross-video frame injection.
    const identity = input.mediaIdentity ?? null;
    if (identity?.identityConflict === true) {
      return {
        ok: false,
        code: 'MEDIA_MISMATCH',
        error: '补帧来源存在媒体身份冲突（URL 与 DOM 视频不一致），已拒绝落盘'
      };
    }
    const taskMediaKey = nonEmpty(task.mediaKey);
    const suppliedKey = nonEmpty(identity?.mediaKey);
    if (taskMediaKey) {
      if (!suppliedKey || suppliedKey !== taskMediaKey) {
        return {
          ok: false,
          code: 'MEDIA_MISMATCH',
          error: '补帧来源 mediaKey 与目标任务不一致，已拒绝跨视频塞图'
        };
      }
    } else if (task.kind === 'local_video') {
      return {
        ok: false,
        code: 'MEDIA_MISMATCH',
        error: '无法证明当前网页视频与本地视频任务同源（缺少匹配 mediaKey），已拒绝追加网页截图'
      };
    } else {
      const suppliedPageUrl = nonEmpty(identity?.pageUrl);
      if (
        !suppliedPageUrl ||
        !task.sourceUrl ||
        !isHttpSourceUrl(task.sourceUrl) ||
        !isSameLessonUrl(suppliedPageUrl, task.sourceUrl)
      ) {
        return {
          ok: false,
          code: 'MEDIA_MISMATCH',
          error: '补帧来源页面与目标任务不一致或缺失，已拒绝跨视频塞图'
        };
      }
    }

    const now = new Date();
    const cardId = cardIdFor(now, `sup-${crypto.randomBytes(4).toString('hex')}`);
    const day = task.day || ctx.getDay();
    const imageRel = `assets/${day}/${cardId}.jpg`;
    const storeRoot = path.resolve(ctx.store.root);
    const imageAbs = path.resolve(ctx.store.resolveAsset(imageRel));
    if (imageAbs === storeRoot || !imageAbs.startsWith(storeRoot + path.sep)) {
      return { ok: false, code: 'INVALID_PATH', error: '补帧目标路径越界' };
    }
    const noteInput = nonEmpty(input.note);
    const cleanNote = noteInput
      ? sanitizeUserErrorSummary(noteInput, 200)
      : `补帧 · t=${formatAnchor(anchorSeconds)}`;
    const packId =
      task.packId ??
      this.allocatePackIdForTask(
        ctx,
        task.id,
        day,
        task.course,
        task.sourceUrl,
        task.mediaKey ?? null
      );

    // Atomic image write to task assets directory (temp file -> fsync -> rename).
    const imageDir = path.dirname(imageAbs);
    fs.mkdirSync(imageDir, { recursive: true });
    const tmpImage = path.join(
      imageDir,
      `.tmp-${cardId}-${process.pid}-${crypto.randomBytes(4).toString('hex')}.jpg`
    );
    try {
      const fd = fs.openSync(tmpImage, 'w', 0o600);
      try {
        fs.writeFileSync(fd, jpegBuf);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmpImage, imageAbs);
    } catch (error) {
      try {
        fs.rmSync(tmpImage, { force: true });
      } catch {
        // ignore
      }
      return { ok: false, code: 'WRITE_FAILED', error: `写入补帧图片失败：${errorMessage(error)}` };
    }

    const removeImageRollback = (): void => {
      try {
        fs.rmSync(imageAbs, { force: true });
      } catch {
        // Best effort rollback.
      }
    };

    const taskStoreCandidate = ctx.tasks as unknown as Partial<TaskStore> & { dbPath?: string };
    const storeDbPath = (ctx.store as unknown as { dbPath?: string }).dbPath;
    const sharesSqliteDb =
      typeof taskStoreCandidate.insertSupplementalCardAndIncrementTask === 'function' &&
      typeof taskStoreCandidate.dbPath === 'string' &&
      typeof storeDbPath === 'string' &&
      taskStoreCandidate.dbPath !== ':memory:' &&
      path.resolve(taskStoreCandidate.dbPath) === path.resolve(storeDbPath);

    let frameCount = task.frameCount + 1;
    let resolvedPackId: string | null = packId;
    if (sharesSqliteDb) {
      try {
        const txResult = taskStoreCandidate.insertSupplementalCardAndIncrementTask!({
          taskId: task.id,
          packId,
          expectedMediaKey: taskMediaKey || undefined,
          card: {
            id: cardId,
            day,
            created: formatLocalIso(now),
            course: task.course,
            courseUrl: task.sourceUrl,
            anchor: formatAnchor(anchorSeconds),
            anchorSeconds,
            image: imageRel,
            width,
            height,
            note: cleanNote,
            durationSeconds: task.durationSeconds
          }
        });
        if (!txResult.ok) {
          removeImageRollback();
          return { ok: false, code: txResult.code, error: txResult.error };
        }
        frameCount = txResult.frameCount;
        resolvedPackId = txResult.packId;
      } catch (error) {
        removeImageRollback();
        return {
          ok: false,
          code: 'WRITE_FAILED',
          error: `落库补帧失败：${errorMessage(error)}`
        };
      }
    } else {
      try {
        ctx.store.saveCard({
          id: cardId,
          day,
          created: formatLocalIso(now),
          source: 'webview',
          track: 'distill',
          course: task.course,
          courseUrl: task.sourceUrl,
          anchorSeconds,
          image: imageRel,
          imageExtension: 'jpg',
          sharedImageRel: imageRel,
          audio: null,
          captions: [],
          transcript: [],
          note: cleanNote,
          width,
          height,
          png: jpegBuf,
          durationSeconds: task.durationSeconds,
          captureSource: 'supplemental_frame',
          taskId: task.id,
          autoFrameMeta: null
        });
        const nextCardIds = [...new Set([...(task.cardIds ?? []), cardId])];
        ctx.tasks.updateTask({
          id: task.id,
          packId,
          frameCount,
          cardIds: nextCardIds
        });
      } catch (error) {
        try {
          ctx.store.deleteCard?.(day, cardId);
        } catch {
          // ignore
        }
        removeImageRollback();
        return {
          ok: false,
          code: 'WRITE_FAILED',
          error: `落库补帧失败：${errorMessage(error)}`
        };
      }
    }

    // Keep any live foreground session's card list/count from overwriting this append.
    if (this.session && this.session.taskId === task.id && !this.session.stopped) {
      if (!this.session.cardIds.includes(cardId)) this.session.cardIds.push(cardId);
      this.sessionCardIndex.set(task.id, [...this.session.cardIds]);
      this.session.capturedFrames = Math.max(this.session.capturedFrames + 1, frameCount);
    }

    // Recompute live material state & emit events so list_scenes/get_frame_at/UI refresh immediately.
    const latestTask = ctx.tasks.getTask(task.id);
    if (latestTask) {
      this.buildTaskPack(ctx, latestTask);
      await this.draftMaterialVersion(ctx, latestTask).catch(() => undefined);
    }
    ctx.events.emit('cards:changed', { day });
    ctx.events.emit('tasks:changed', { taskId: task.id });
    return {
      ok: true,
      cardId,
      taskId: task.id,
      packId: resolvedPackId,
      anchorSeconds,
      frameCount
    };
  }
}
