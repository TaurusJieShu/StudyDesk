import {
  matchVaultDistillNote,
  parseWebSource,
  scanVaultDistillNotes,
  type VaultDistillNoteBinding
} from '../entities/desk/sourceIdentity';
import { taskAudioChunkStoreOf } from '../core/taskStore';
import type { NoteReadRequest, NoteReadResult } from '../entities/notes/notesVault';
import { redactWindowsPaths, sanitizeUserErrorSummary } from '../shared/sanitizeError';
import { hasControlCharacters } from '../entities/notes/obsidianUri';
import crypto from 'node:crypto';
import {
  acquireTaskOperationLease,
  getActiveTaskOperation,
  releaseTaskOperationLease,
  runWithTaskOperationLease,
  type TaskOperationLease
} from '../plugins/video-distill/taskOperationLease';
import type { AsrProvider } from '../shared/settings';
import {
  parseAsrProviderValue,
  resolveDispatchAsrProvider,
  resolveTaskLockedAsrProvider
} from '../shared/asrProvider';
import { effectiveCaptureAudio } from '../shared/distillPolicy';
import { isPrivateOrLocalHost, redactUrlsForLog, sanitizeSourceDisplayTitle } from '../shared/urlPrivacy';
import type {
  DistillTask,
  DistillTaskActionResult,
  DistillTaskStatus,
  StartWebDistillInput
} from '../shared/tasks';

/**
 * Issue #23 Lane A: the six authenticated receiver routes consumed by the
 * video-notes MCP server. The adapter deliberately uses narrow structural
 * interfaces so the main process can wire real services/tests with stubs while
 * this file stays free of Electron and network calls.
 */

export type FeatureState = 'ready' | 'missing' | 'error';
export type AsrState = 'configured' | 'unavailable';

export interface DependencyProbeResult {
  state: FeatureState;
  hint?: string;
}

export interface AsrDiagnostic {
  state: AsrState;
  provider: AsrProvider | 'auto';
  effective_provider: AsrProvider | null;
  mode: 'realtime' | 'offline';
  hint?: string;
}

export interface DependencyProbeApi {
  ytDlp(): Promise<DependencyProbeResult> | DependencyProbeResult;
  ffmpeg(): Promise<DependencyProbeResult> | DependencyProbeResult;
  ffprobe(): Promise<DependencyProbeResult> | DependencyProbeResult;
  asr(provider?: AsrProvider): Promise<AsrDiagnostic> | AsrDiagnostic;
}

export interface VideoMcpPluginStatus {
  version: string;
  state: string;
}

export interface VideoMcpStatusOptions {
  appVersion: string;
  platform: NodeJS.Platform;
  probes: DependencyProbeApi;
  plugins: {
    videoDistill: VideoMcpPluginStatus | null;
    transcriber: VideoMcpPluginStatus | null;
  };
  capabilities: string[];
}

export interface VideoMcpStatus {
  ok: true;
  app_version: string;
  platform: string;
  protocol: 'studydesk-receiver-v1';
  video_api: 1;
  plugins: {
    'video-distill': { version: string; state: string };
    transcriber: { version: string; state: string };
  };
  capabilities: string[];
  dependencies: {
    yt_dlp: { state: FeatureState };
    ffmpeg: { state: FeatureState };
    ffprobe: { state: FeatureState };
    asr: {
      state: AsrState;
      provider: string;
      effective_provider: string | null;
      mode: 'realtime' | 'offline';
      network_checked: false;
    };
  };
  can_start: boolean;
  blockers: Array<{ code: string; component: string; hint: string }>;
}

export interface VideoMcpTaskProjection {
  task_id: string;
  pack_id: string | null;
  kind: string;
  status: DistillTaskStatus;
  stage: string;
  progress: number;
  progress_label: string;
  frame_count: number;
  segment_count: number;
  duration_seconds: number | null;
  pending_audio_chunks: number;
  failed_audio_chunks: number;
  frame_limit_reached: boolean;
  asr_mode: 'realtime' | 'offline' | null;
  asr_provider: string | null;
  updated_at: string;
  retry_mode: 'download' | 'asr' | null;
  can_cancel: boolean;
  error: { code: string; message: string; hint: string } | null;
}

export interface StartVideoResult {
  ok: true;
  outcome: 'already_distilled' | 'needs_mark' | 'existing' | 'started';
  desk_item_id: string | null;
  task: VideoMcpTaskProjection | null;
  note_rel_path: string | null;
  note_missing: boolean;
  warnings: string[];
  retry_mode?: 'download' | 'asr' | null;
}

export interface RetryVideoResult {
  ok: true;
  outcome: 'accepted' | 'running';
  mode: 'download' | 'asr';
  task: VideoMcpTaskProjection;
}

export interface CancelVideoResult {
  ok: true;
  outcome: 'cancelled' | 'already_cancelled';
  task: VideoMcpTaskProjection;
}

export interface ReadNoteResult {
  ok: true;
  rel_path: string;
  markdown: string;
  bytes: number;
  sha256: string;
  offset: number;
  next_offset: number | null;
  truncated: boolean;
}

export interface McpRouteError {
  ok: false;
  code: string;
  error: string;
  hint?: string;
  task_id?: string;
  missing?: string[];
  candidate_task_ids?: string[];
}

export interface VideoMcpDeskItem {
  id: string;
  kind: 'web_video' | 'local_video' | 'todo';
  title: string;
  hidden?: boolean;
  source_key?: string | null;
  sourceKey?: string | null;
  source_url?: string | null;
  sourceUrl?: string | null;
  source_identity?: string | null;
  sourceIdentity?: string | null;
  task_id?: string | null;
  taskId?: string | null;
  pack_id?: string | null;
  packId?: string | null;
  note_rel_path?: string | null;
  noteRelPath?: string | null;
  note_missing?: boolean;
  noteMissing?: boolean;
  note_conflict?: boolean;
  noteConflict?: boolean;
  claimId?: string | null;
  claim_id?: string | null;
  distilledAt?: string | null;
  distilled_at?: string | null;
  distilled?: boolean;
  status?: string;
  linkedTaskStatus?: string | null;
  linked_task_status?: string | null;
}

export interface VideoMcpDeskStartTarget {
  itemId: string;
  kind: 'web_video' | 'local_video';
  title: string;
  projectId: string | null;
  sourceKey: string;
  sourceUrl: string | null;
  sourceIdentity?: string | null;
  localPath: string | null;
  vaultRelPath: string | null;
  sha256: string | null;
  bytes: number | null;
  existingTaskId: string | null;
  activeTaskIds?: string[];
  retryable: boolean;
}

export type VideoMcpDeskApiValue = Record<string, unknown>;

export interface VideoMcpDeskApi {
  lookupItem?(input: {
    itemId?: unknown;
    sourceKey?: unknown;
    url?: unknown;
  }): Promise<VideoMcpDeskApiValue> | VideoMcpDeskApiValue;
  /** Main-process-only lookup preserving raw source URL & canonical key; never projected outward. */
  lookupItemInternal?(input: {
    itemId?: unknown;
    sourceKey?: unknown;
    url?: unknown;
  }): Promise<VideoMcpDeskApiValue> | VideoMcpDeskApiValue;
  listItems(input: {
    projectId?: string | null;
    kind?: 'web_video' | 'local_video' | 'todo';
    hidden: boolean | null;
    completed?: boolean;
  }): Promise<VideoMcpDeskApiValue> | VideoMcpDeskApiValue;
  upsertItems(input: {
    items: Array<{
      kind: 'web_video' | 'todo';
      title?: string;
      sourceUrl?: string;
      projectId?: string | null;
    }>;
  }): Promise<VideoMcpDeskApiValue> | VideoMcpDeskApiValue;
  resolveStartDistill(itemId: string): Promise<VideoMcpDeskApiValue> | VideoMcpDeskApiValue;
  attachTaskToItem(
    itemId: string,
    taskId: string,
    packId?: string | null
  ): Promise<VideoMcpDeskApiValue> | VideoMcpDeskApiValue;
}

export interface VideoMcpTaskStore {
  getTask(id: string): DistillTask | null;
  listTasks?(filter?: { status?: DistillTaskStatus; kind?: DistillTask['kind'] }): DistillTask[];
  listAudioChunks?(
    taskId: string,
    filter?: { statuses?: string[] }
  ): Array<{ status?: string; error?: string | null }>;
  updateTask(input: Record<string, unknown>): DistillTask | null;
  recordAudioChunk?(input: Record<string, unknown>): unknown;
  getAudioChunk?(id: string): unknown;
  findAudioChunkBySeq?(taskId: string, chunkSeq: number, sessionId?: string): unknown;
  listAudioChunks?(taskId: string, filter?: { statuses?: string[] }): Array<{ status?: string }>;
  countAudioChunks?(taskId: string, statuses?: string[]): number;
  updateAudioChunk?(id: string, patch: Record<string, unknown>): unknown;
  runInTransaction?<T>(fn: () => T): T;
}

export interface VideoMcpServiceApi {
  startWebDistill(input: StartWebDistillInput): Promise<DistillTaskActionResult>;
  resumeDownloadTask?(taskId: string): Promise<DistillTaskActionResult>;
  runOfflineAsr(
    taskId: string,
    options?: { overrideProvider?: AsrProvider; allowRemoteOverride?: boolean }
  ): Promise<DistillTaskActionResult>;
  cancelTask(taskId: string): DistillTaskActionResult;
  isRunningTask?(taskId: string): boolean;
  isOfflineAsrRunning?(taskId: string): boolean;
}

export interface VideoMcpNotesVault {
  readonly root: string;
  validateNoteRelPath(relPath: string): string;
  readNote?(input: NoteReadRequest): NoteReadResult;
}

export interface VideoMcpSettingsSnapshot {
  vaultDir?: string | null;
  distill: {
    contentProfile?: string;
    contentUseAdvanced?: boolean;
    defaultDetectionMode?: StartWebDistillInput['frameMode'];
    defaultSensitivity?: StartWebDistillInput['sensitivity'];
    defaultIntervalSeconds?: number;
    captureAudio?: boolean;
  };
  asr: {
    mode: 'realtime' | 'offline';
    provider: AsrProvider;
  };
}

export interface VideoMcpContext {
  appVersion: string;
  platform: NodeJS.Platform;
  resourcesDir?: string | null;
  probes: DependencyProbeApi;
  plugins: {
    videoDistill: VideoMcpPluginStatus | null;
    transcriber: VideoMcpPluginStatus | null;
  };
  taskStore: VideoMcpTaskStore | null;
  service: VideoMcpServiceApi | null;
  desk: VideoMcpDeskApi | null;
  notesVault: VideoMcpNotesVault | null;
  notes?: { readNote(input: NoteReadRequest): NoteReadResult } | null;
  settings: () => VideoMcpSettingsSnapshot;
  resolveAsrProvider?: () => AsrProvider;
  resolveCapabilities: () => string[];
  hasMaterial?: (task: DistillTask) => boolean;
  onTasksChanged?: (taskId: string) => void;
  notifyDeskChanged?: () => void;
  logger?: (type: string, data?: object) => void;
  structuredLogs?: boolean;
}

export const VIDEO_API_VERSION = 1;
export const NOTE_MAX_BYTES = 2 * 1024 * 1024;
export const NOTE_DEFAULT_LIMIT = 16_384;
export const NOTE_MAX_LIMIT = 65_536;
export const NOTE_REL_PATH_MAX_LENGTH = 2048;
export const CAPABILITY_NAMES = [
  'start_video_distill',
  'get_task',
  'retry_task',
  'cancel_task',
  'read_note',
  'get_task_coverage',
  'write_note',
  'mark_task_distilled',
  'vpm_pack'
] as const;

const TASK_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const DOWNLOAD_SOURCE = 'download_url';
const SAFE_ERROR_LIMIT = 512;
const TASK_STATUSES: readonly DistillTaskStatus[] = [
  'queued',
  'preparing',
  'ready_for_agent',
  'distilled',
  'failed',
  'cancelled'
];
const ACTIVE_STATUSES = new Set<DistillTaskStatus>(['queued', 'preparing', 'ready_for_agent']);
const RETRYABLE_STATUSES = new Set<DistillTaskStatus>(['failed', 'cancelled']);
const RUNNING_ASR_BY_CONTEXT = new WeakMap<
  VideoMcpContext,
  Map<string, { token: symbol; cancelRequested: boolean }>
>();
const SOURCE_START_LOCKS_BY_CONTEXT = new WeakMap<
  VideoMcpContext,
  Map<string, Promise<unknown>>
>();

/**
 * Paths owned by this adapter take precedence over the legacy `/api/tasks/*`
 * and `/api/notes/*` fallbacks in receiver.ts. Ownership is path-only so a
 * wrong method on an own path returns the structured FEATURE_ROUTE_UNAVAILABLE
 * 404 instead of reaching a looser legacy handler.
 */
export function isOwnedVideoMcpRoute(pathname: string): boolean {
  if (pathname === '/api/app/status' || pathname === '/api/tasks/start-video') return true;
  if (pathname === '/api/notes/read') return true;
  return /^\/api\/tasks\/[^/]+\/(?:status|retry|cancel)$/.test(pathname);
}

function runningAsrMap(
  ctx: VideoMcpContext
): Map<string, { token: symbol; cancelRequested: boolean }> {
  let map = RUNNING_ASR_BY_CONTEXT.get(ctx);
  if (!map) {
    map = new Map<string, { token: symbol; cancelRequested: boolean }>();
    RUNNING_ASR_BY_CONTEXT.set(ctx, map);
  }
  return map;
}

function isOfflineAsrRunning(ctx: VideoMcpContext, task: DistillTask): boolean {
  const entry = runningAsrMap(ctx).get(task.id);
  if (entry && !entry.cancelRequested) return true;
  if (ctx.service?.isOfflineAsrRunning?.(task.id) === true) return true;
  if (getActiveTaskOperation('video-distill-task', task.id)?.kind === 'asr') return true;
  return false;
}

function isTaskRunning(ctx: VideoMcpContext, task: DistillTask): boolean {
  return (
    isOfflineAsrRunning(ctx, task) ||
    ctx.service?.isRunningTask?.(task.id) === true ||
    task.status === 'queued' ||
    task.status === 'preparing'
  );
}

function runWithSourceStartLock<T>(
  ctx: VideoMcpContext,
  sourceKey: string,
  fn: () => Promise<T>
): Promise<T> {
  let locks = SOURCE_START_LOCKS_BY_CONTEXT.get(ctx);
  if (!locks) {
    locks = new Map<string, Promise<unknown>>();
    SOURCE_START_LOCKS_BY_CONTEXT.set(ctx, locks);
  }
  const prev = locks.get(sourceKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  locks.set(sourceKey, chained);
  return prev
    .catch(() => undefined)
    .then(fn)
    .finally(() => {
      release();
      if (locks.get(sourceKey) === chained) locks.delete(sourceKey);
    });
}

/**
 * True when cancel actually has something to abort. projector can_cancel uses
 * the same predicate so a task that is merely queued (waiting for the
 * microtask that registers its AbortController) is neither advertised as
 * cancellable nor rejected halfway through a stop request.
 */
function isCancellableNow(ctx: VideoMcpContext, task: DistillTask): boolean {
  if (task.kind !== 'web_distill' || task.status === 'cancelled') return false;
  if (task.source !== DOWNLOAD_SOURCE && !isOfflineAsrRunning(ctx, task)) return false;
  const activeLease = getActiveTaskOperation('video-distill-task', task.id);
  if (activeLease && activeLease.kind !== 'asr') return false;
  const hasHandle = ctx.service?.isRunningTask?.(task.id) === true || Boolean(activeLease);
  if (!hasHandle) return false;
  return (
    isOfflineAsrRunning(ctx, task) ||
    (task.source === DOWNLOAD_SOURCE && ACTIVE_STATUSES.has(task.status))
  );
}

class VideoRouteError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Partial<McpRouteError> = {}
  ) {
    super(message);
    this.name = 'VideoRouteError';
  }
}

function fail(
  status: number,
  code: string,
  error: string,
  extra: Partial<McpRouteError> = {}
): never {
  throw new VideoRouteError(status, code, error, extra);
}

function sanitize(error: unknown, max: number = SAFE_ERROR_LIMIT): string {
  const raw = error instanceof Error ? error.message : String(error);
  return (
    sanitizeUserErrorSummary(
      redactLocalPaths(raw).replace(/https?:\/\/[^\s"'<>]+/gi, '[url]'),
      max
    ) || '请求失败'
  );
}

/** Like sanitize(), but preserves an intentionally empty display string. */
function sanitizeDisplay(value: unknown, max: number): string {
  const raw = String(value ?? '');
  if (!raw) return '';
  return sanitizeUserErrorSummary(
    redactLocalPaths(raw).replace(/https?:\/\/[^\s"'<>]+/gi, '[url]'),
    max
  );
}

/** Error/diagnostic summaries must never echo absolute paths. */
function redactLocalPaths(text: string): string {
  return (
    redactWindowsPaths(redactUrlsForLog(text), '[本地路径]')
      // Shared sanitizeUserErrorSummary leaves quoted spaced paths such as
      // "/Users/me/Library/Application Support/..." untouched (its match stops
      // at whitespace). Catch those here before whitespace collapse.
      .replace(
        /(["'`])\/[^"'`\r\n]*\1/g,
        '[本地路径]'
      )
      .replace(/\/[^\s"'`<>|，。；]+\/[^\s"'`<>|，。；]*(?:\s+[^\s"'`<>|，。；\/]+)*\/[^\s"'`<>|，。；]*/g, '[本地路径]')
      .replace(
        /(?<![A-Za-z0-9_:])\/(?:[^\s"'`<>|;，；。()（）]+\/)+[^\s"'`<>|;，；。()（）]*/g,
        '[本地路径]'
      )
  );
}

function hintForDependency(component: string, platform: NodeJS.Platform): string {
  if (component === 'yt_dlp') {
    return platform === 'win32'
      ? '运行 winget install yt-dlp.yt-dlp 后重启 StudyDesk（或设置 PATH 指向 yt-dlp.exe）'
      : platform === 'darwin'
        ? '运行 brew install yt-dlp 后重启 StudyDesk'
        : '用系统包管理器安装 yt-dlp 后重启 StudyDesk';
  }
  if (component === 'ffmpeg' || component === 'ffprobe') {
    return platform === 'win32'
      ? '运行 winget install Gyan.FFmpeg 后重启 StudyDesk（或设置 STUDYDESK_FFMPEG_PATH / STUDYDESK_FFPROBE_PATH）'
      : platform === 'darwin'
        ? '运行 brew install ffmpeg 后重启 StudyDesk'
        : '安装 ffmpeg（含 ffprobe）后重启 StudyDesk';
  }
  return '在设置 → 转写引擎中配置有效的 ASR，然后重启 StudyDesk';
}

function dependencyCode(component: string): string {
  if (component === 'yt_dlp') return 'YTDLP_MISSING';
  return `${component.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_MISSING`;
}

function asrBlockers(
  diagnostic: AsrDiagnostic
): Array<{ code: string; component: string; hint: string }> {
  if (diagnostic.state === 'configured') return [];
  return [
    {
      code: 'ASR_UNAVAILABLE',
      component: 'asr',
      hint: sanitize(diagnostic.hint ?? '未找到有效的转写引擎配置', 300)
    }
  ];
}

function probeBlockers(
  probes: Array<{ component: string; result: DependencyProbeResult }>,
  platform: NodeJS.Platform
): Array<{ code: string; component: string; hint: string }> {
  const blockers: Array<{ code: string; component: string; hint: string }> = [];
  for (const { component, result } of probes) {
    if (result.state === 'ready') continue;
    blockers.push({
      code: result.state === 'missing' ? dependencyCode(component) : 'DEPENDENCY_PROBE_FAILED',
      component,
      hint: sanitize(result.hint ?? hintForDependency(component, platform), 300)
    });
  }
  return blockers;
}

export async function buildVideoMcpStatus(options: VideoMcpStatusOptions): Promise<VideoMcpStatus> {
  const [ytDlp, ffmpeg, ffprobe, asr] = await Promise.all([
    options.probes.ytDlp(),
    options.probes.ffmpeg(),
    options.probes.ffprobe(),
    options.probes.asr()
  ]);
  const blockers = [
    ...probeBlockers(
      [
        { component: 'yt_dlp', result: ytDlp },
        { component: 'ffmpeg', result: ffmpeg },
        { component: 'ffprobe', result: ffprobe }
      ],
      options.platform
    ),
    ...asrBlockers(asr)
  ];
  const fallback = { version: 'unavailable', state: 'disabled' };
  return {
    ok: true,
    app_version: options.appVersion,
    platform: options.platform,
    protocol: 'studydesk-receiver-v1',
    video_api: VIDEO_API_VERSION,
    plugins: {
      'video-distill': options.plugins.videoDistill ?? fallback,
      transcriber: options.plugins.transcriber ?? fallback
    },
    capabilities: [
      ...new Set(
        options.capabilities.filter(
          (capability) => typeof capability === 'string' && capability.trim()
        )
      )
    ],
    dependencies: {
      yt_dlp: { state: ytDlp.state },
      ffmpeg: { state: ffmpeg.state },
      ffprobe: { state: ffprobe.state },
      asr: {
        state: asr.state,
        provider: asr.provider,
        effective_provider: asr.effective_provider,
        mode: asr.mode,
        network_checked: false
      }
    },
    can_start: blockers.length === 0,
    blockers
  };
}

function taskIdOf(raw: unknown): string {
  const id = typeof raw === 'string' ? raw : '';
  if (!TASK_ID_RE.test(id)) fail(400, 'INVALID_ARGUMENT', 'task id 必须是单个合法路径段');
  return id;
}

function countOf(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return 0;
  return Math.floor(numeric);
}

export function stageOfTask(task: DistillTask, running = false, asrRunning = false): string {
  const status = TASK_STATUSES.includes(task.status) ? task.status : 'failed';
  if (status === 'cancelled') return 'cancelled';
  if (asrRunning) return 'asr';
  if (status === 'failed') return 'failed';
  if (status === 'ready_for_agent' || status === 'distilled') return 'ready';
  const label = String(task.progressLabel ?? '');
  if (status === 'queued' || /排队/i.test(label)) return 'queued';
  if (running && /拆分|抽帧|探测|FFmpeg|ffprobe|音频封面|准备/i.test(label)) return 'splitting';
  if (running && /下载|yt-dlp/i.test(label)) return 'downloading';
  if (running && /转写|ASR|离线/i.test(label) && !/排队/i.test(label)) return 'asr';
  return 'unknown';
}

interface AudioChunkCounts {
  /** True only when task_audio_chunks contains at least one row for this task. */
  hasRows: boolean;
  pending: number;
  failed: number;
  outstanding: number;
  total: number;
}

/**
 * Single chunk-count reader shared by task projection and retry_task acceptance.
 * An existing task_audio_chunks table for the task is authoritative over stale
 * task counter columns (which can lag after partial processing).
 */
function audioChunkCounts(ctx: VideoMcpContext, task: DistillTask): AudioChunkCounts {
  const store = ctx.taskStore as VideoMcpTaskStore | null;
  if (store && typeof store.listAudioChunks === 'function') {
    try {
      const rows = store.listAudioChunks(task.id);
      if (Array.isArray(rows) && rows.length > 0) {
        let pending = 0;
        let failed = 0;
        for (const row of rows) {
          if (row?.status === 'pending') pending += 1;
          else if (row?.status === 'failed') failed += 1;
        }
        return {
          hasRows: true,
          pending,
          failed,
          outstanding: pending + failed,
          total: rows.length
        };
      }
    } catch {
      // fall back to countAudioChunks / counters
    }
  }
  const chunks = taskAudioChunkStoreOf(ctx.taskStore as never);
  if (chunks && typeof chunks.countAudioChunks === 'function') {
    try {
      const total = countAudioChunks(chunks, task.id, []);
      if (total > 0) {
        const pending = countAudioChunks(chunks, task.id, ['pending']);
        const failed = countAudioChunks(chunks, task.id, ['failed']);
        return { hasRows: true, pending, failed, outstanding: pending + failed, total };
      }
    } catch {
      // fall through
    }
  }
  const pending = countOf(task.pendingAudioChunks);
  const failed = countOf(task.failedAudioChunks);
  return {
    hasRows: false,
    pending,
    failed,
    outstanding: pending + failed,
    total: 0
  };
}

function taskMaterialEvidence(task: DistillTask): boolean {
  return Boolean(
    task.frameCount ||
      task.segmentCount ||
      task.audioChunkCount ||
      task.hasAudio ||
      task.cardIds?.length ||
      task.audioCardIds?.length ||
      task.localPath ||
      task.vaultVideoRelPath
  );
}

function hasMaterial(ctx: VideoMcpContext, task: DistillTask): boolean {
  if (taskMaterialEvidence(task)) return true;
  if (audioChunkCounts(ctx, task).total > 0) return true;
  if (ctx.hasMaterial) {
    try {
      return ctx.hasMaterial(task) === true;
    } catch {
      /* fall back to task counters */
    }
  }
  return false;
}

function asrRetryAccepted(ctx: VideoMcpContext, task: DistillTask): boolean {
  if (task.kind !== 'web_distill') return false;
  if (task.status !== 'ready_for_agent' && task.status !== 'failed') return false;
  return audioChunkCounts(ctx, task).outstanding > 0;
}

function downloadRetryAccepted(ctx: VideoMcpContext, task: DistillTask): boolean {
  if (task.kind !== 'web_distill' || task.source !== DOWNLOAD_SOURCE) return false;
  if (!RETRYABLE_STATUSES.has(task.status)) return false;
  return !hasMaterial(ctx, task);
}

function retryModeOf(
  ctx: VideoMcpContext,
  task: DistillTask
): 'download' | 'asr' | null {
  if (task.kind !== 'web_distill') return null;
  // Real pending/failed chunk rows take precedence over a bare download retry
  // (e.g. a legacy task whose download failed after some chunks were queued).
  if (asrRetryAccepted(ctx, task)) return 'asr';
  if (downloadRetryAccepted(ctx, task)) return 'download';
  return null;
}

function errorProjectionFor(
  task: DistillTask,
  ctx: VideoMcpContext
): VideoMcpTaskProjection['error'] {
  const chunkCounts = audioChunkCounts(ctx, task);
  const failedAudio = chunkCounts.failed > 0;
  const pendingAudio = chunkCounts.pending > 0;
  if (task.status === 'cancelled') {
    return {
      code: 'TASK_CANCELLED',
      message: '任务已取消',
      hint: '已落盘素材保留；如仍需蒸馏可重新开始'
    };
  }
  if (failedAudio) {
    return {
      code: 'ASR_FAILED',
      message: '音频转写失败，已保留素材，可重试离线转写',
      hint: '检查转写引擎配置与音频格式后重试'
    };
  }
  if (pendingAudio && (task.status === 'failed' || task.status === 'ready_for_agent')) {
    if (task.status === 'ready_for_agent' && !isOfflineAsrRunning(ctx, task)) {
      return {
        code: 'ASR_PENDING',
        message: '仍有音频分片等待转写',
        hint: '可调用 retry_task(mode="asr") 补转'
      };
    }
    return {
      code: 'ASR_FAILED',
      message: '部分音频仍待转写，可重试离线转写',
      hint: '可重试离线转写，不会重新下载视频'
    };
  }
  if (task.status !== 'failed') {
    if (!pendingAudio) return null;
    return {
      code: 'ASR_PENDING',
      message: '仍有音频分片等待转写',
      hint: '可调用 retry_task(mode="asr") 补转'
    };
  }
  // Classify by the stable stream/chunk outcome, then by the exception text.
  // A failed download never wrote transcript rows, so it must not be reported
  // as ASR merely because the message mentions "音频".
  const raw = String(task.error ?? '');
  const mediaHint = '检查临时目录/磁盘权限后重试';
  const code = /下载.*(超时|45s)|yt-dlp.*超时|超过\s*45s|timed out/i.test(raw)
    ? 'DOWNLOAD_TIMEOUT'
    : /登录|412|拒绝|denied|forbidden|cookie/i.test(raw)
      ? 'DOWNLOAD_REJECTED'
      : /下载(目录|临时目录)|download.*(directory|temp)|mkdtemp|ENOSPC/i.test(raw)
        ? 'DOWNLOAD_MEDIA_FAILED'
        : /离线|转写|ASR|whisper|speech|audio chunk/i.test(raw)
          ? 'ASR_FAILED'
          : /下载|yt-dlp|download/i.test(raw)
            ? 'DOWNLOAD_FAILED'
            : /ffmpeg|ffprobe|抽帧|拆分|WAV|媒体/i.test(raw)
              ? 'MEDIA_FAILED'
              : /中断|退出|interrupted/i.test(raw)
                ? 'TASK_INTERRUPTED'
                : 'TASK_FAILED';
  const messages: Record<string, { message: string; hint: string }> = {
    DOWNLOAD_TIMEOUT: { message: '视频下载超时，任务已中止', hint: '检查网络后重试；不会自动重试' },
    DOWNLOAD_REJECTED: {
      message: '视频下载被站点拒绝或需要登录',
      hint: '请在桌面端用扩展或本地视频拆分'
    },
    DOWNLOAD_FAILED: { message: '视频下载失败', hint: '检查链接与依赖后重试' },
    MEDIA_FAILED: { message: '媒体探测或拆分失败', hint: '检查 ffmpeg/ffprobe 与媒体文件后重试' },
    ASR_FAILED: { message: '音频转写失败，已保留素材', hint: '检查转写配置后重试离线转写' },
    DOWNLOAD_MEDIA_FAILED: {
      message: '视频下载的临时目录或本地磁盘写入失败',
      hint: '检查临时目录权限与磁盘空间后重试；已落盘素材会保留'
    },
    TASK_INTERRUPTED: { message: '任务因应用中断而停止', hint: '可重新提交或重试' },
    TASK_FAILED: { message: '任务处理失败', hint: '请在桌面任务详情中查看并重试' }
  };
  const fixed = messages[code] ?? { message: messages.TASK_FAILED!.message, hint: mediaHint };
  return {
    code,
    message: fixed.message,
    hint: fixed.hint
  };
}

function countAudioChunks(
  chunks: ReturnType<typeof taskAudioChunkStoreOf>,
  taskId: string,
  statuses: string[]
): number {
  if (!chunks) return 0;
  try {
    return chunks.countAudioChunks(taskId, statuses as never[]) ?? 0;
  } catch {
    return 0;
  }
}

export function projectVideoTask(task: DistillTask, ctx: VideoMcpContext): VideoMcpTaskProjection {
  const chunkCounts = audioChunkCounts(ctx, task);
  const running = isTaskRunning(ctx, task);
  const asrRunning = isOfflineAsrRunning(ctx, task);
  return {
    task_id: task.id,
    pack_id: task.packId ?? null,
    kind: task.kind,
    status: task.status,
    stage: stageOfTask(task, running, asrRunning),
    progress: Math.max(0, Math.min(100, Math.round(Number(task.progress) || 0))),
    progress_label: sanitizeDisplay(task.progressLabel, 240),
    frame_count: countOf(task.frameCount),
    segment_count: countOf(task.segmentCount),
    duration_seconds:
      task.durationSeconds !== null && Number.isFinite(task.durationSeconds)
        ? task.durationSeconds
        : null,
    pending_audio_chunks: chunkCounts.pending,
    failed_audio_chunks: chunkCounts.failed,
    frame_limit_reached: task.frameLimitReached === true,
    asr_mode: task.asrMode === 'offline' || task.asrMode === 'realtime' ? task.asrMode : null,
    asr_provider: task.asrProvider ?? null,
    updated_at: task.updatedAt,
    retry_mode: retryModeOf(ctx, task),
    can_cancel: isCancellableNow(ctx, task),
    error: errorProjectionFor(task, ctx)
  };
}

function videoTaskOf(ctx: VideoMcpContext, taskId: string): DistillTask {
  const task = ctx.taskStore?.getTask(taskId);
  if (!task) fail(404, 'TASK_NOT_FOUND', '任务不存在', { task_id: taskId });
  return task;
}

function videoTaskForRetry(ctx: VideoMcpContext, taskId: string): DistillTask {
  const task = videoTaskOf(ctx, taskId);
  if (task.kind !== 'web_distill') {
    fail(409, 'UNSUPPORTED_TASK', '只有网页视频下载任务支持此重试操作', { task_id: taskId });
  }
  return task;
}

function parseBody(raw: Buffer): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8') || '{}');
  } catch {
    fail(400, 'INVALID_ARGUMENT', '请求体必须是合法 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    fail(400, 'INVALID_ARGUMENT', '请求体必须是 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}

function onlyKeys(body: Record<string, unknown>, allowed: readonly string[]): void {
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) fail(400, 'INVALID_ARGUMENT', '请求体包含未知字段');
}

function startBody(raw: Buffer): { url?: string; deskItemId?: string } {
  const body = parseBody(raw);
  onlyKeys(body, ['url', 'desk_item_id']);
  const hasUrl = Object.prototype.hasOwnProperty.call(body, 'url');
  const hasDesk = Object.prototype.hasOwnProperty.call(body, 'desk_item_id');
  if (hasUrl === hasDesk) {
    fail(400, 'INVALID_ARGUMENT', 'url 与 desk_item_id 必须且只能提供一个');
  }
  if (hasUrl) {
    if (typeof body.url !== 'string' || !body.url.trim()) {
      fail(400, 'INVALID_ARGUMENT', 'url 必须是非空字符串');
    }
    const value = body.url;
    if (value.length > 8192) fail(400, 'INVALID_ARGUMENT', 'url 超过 8192 字符上限');
    if (!/^https?:\/\//i.test(value)) {
      fail(400, 'INVALID_URL', '只接受显式 http:// 或 https:// 链接');
    }
    try {
      const parsedUrl = new URL(value);
      if (isPrivateOrLocalHost(parsedUrl.hostname)) {
        fail(400, 'INVALID_URL', '只接受公开单视频链接，不接受本机、局域网或私有地址');
      }
    } catch (error) {
      if (error instanceof VideoRouteError) throw error;
      fail(400, 'INVALID_URL', 'url 格式无效');
    }
    return { url: value.trim() };
  }
  if (
    typeof body.desk_item_id !== 'string' ||
    !body.desk_item_id.trim() ||
    body.desk_item_id.length > 200 ||
    hasControlCharacters(body.desk_item_id)
  ) {
    fail(400, 'INVALID_ARGUMENT', 'desk_item_id 格式无效');
  }
  return { deskItemId: body.desk_item_id.trim() };
}

function parseWebUrl(raw: string): {
  sourceKey: string;
  sourceUrl: string;
  canonicalUrl: string;
  label: string;
} {
  const parsed = parseWebSource(raw);
  if (!parsed.ok) {
    fail(400, parsed.reason === 'short_link' ? 'INVALID_URL' : 'INVALID_URL', parsed.message);
  }
  try {
    const url = new URL(parsed.sourceUrl);
    if (isPrivateOrLocalHost(url.hostname)) {
      fail(400, 'INVALID_URL', '只接受公开单视频链接，不接受本机、局域网或私有地址');
    }
  } catch (error) {
    if (error instanceof VideoRouteError) throw error;
    fail(400, 'INVALID_URL', 'url 格式无效');
  }
  return { ...parsed, label: sanitizeSourceDisplayTitle(parsed.label, parsed.sourceUrl) };
}

function normaliseDeskItemFromRecord(item: Record<string, unknown>): VideoMcpDeskItem {
  return {
    id: String(item.id ?? ''),
    kind: (item.kind === 'local_video' || item.kind === 'todo' || item.kind === 'web_video'
      ? item.kind
      : 'todo') as VideoMcpDeskItem['kind'],
    title: typeof item.title === 'string' ? item.title : '',
    hidden: item.hidden === true,
    sourceKey: typeof (item.source_key ?? item.sourceKey) === 'string'
      ? String(item.source_key ?? item.sourceKey)
      : null,
    sourceIdentity: typeof (item.source_identity ?? item.sourceIdentity) === 'string'
      ? String(item.source_identity ?? item.sourceIdentity)
      : null,
    sourceUrl: typeof (item.source_url ?? item.sourceUrl) === 'string'
      ? String(item.source_url ?? item.sourceUrl)
      : null,
    taskId: typeof (item.task_id ?? item.taskId) === 'string'
      ? String(item.task_id ?? item.taskId)
      : null,
    packId: typeof (item.pack_id ?? item.packId) === 'string'
      ? String(item.pack_id ?? item.packId)
      : null,
    noteRelPath: typeof (item.note_rel_path ?? item.noteRelPath) === 'string'
      ? String(item.note_rel_path ?? item.noteRelPath)
      : null,
    noteMissing: item.note_missing === true || item.noteMissing === true,
    noteConflict: item.note_conflict === true || item.noteConflict === true,
    claimId: typeof (item.claim_id ?? item.claimId) === 'string'
      ? String(item.claim_id ?? item.claimId)
      : null,
    distilledAt: typeof (item.distilled_at ?? item.distilledAt) === 'string'
      ? String(item.distilled_at ?? item.distilledAt)
      : null,
    status: typeof item.status === 'string' ? item.status : undefined,
    linkedTaskStatus: typeof (item.linked_task_status ?? item.linkedTaskStatus) === 'string'
      ? String(item.linked_task_status ?? item.linkedTaskStatus)
      : null
  };
}

function listDeskItems(ctx: VideoMcpContext): Promise<VideoMcpDeskItem[]> {
  const desk = ctx.desk;
  if (!desk) return Promise.resolve([]);
  return Promise.resolve(desk.listItems({ hidden: null })).then((response) => {
    const items = Array.isArray(response.items) ? response.items : [];
    return (items as Record<string, unknown>[])
      .filter((item) => item && typeof item === 'object')
      .map(normaliseDeskItemFromRecord);
  });
}

function mcpDeskSourceKey(item: VideoMcpDeskItem): string | null {
  const explicit = item.sourceKey ?? item.source_key ?? null;
  if (explicit) return explicit;
  const sourceUrl = item.sourceUrl ?? item.source_url ?? '';
  if (!sourceUrl) return null;
  const parsed = parseWebSource(sourceUrl);
  return parsed.ok ? parsed.sourceKey : null;
}

function sourceIdentityDigest(sourceKey: string): string {
  return crypto.createHash('sha256').update(sourceKey).digest('hex').slice(0, 32);
}

interface VideoMcpDeskInternalItem {
  item: VideoMcpDeskItem;
  rawSourceUrl: string | null;
  canonicalSourceKey: string | null;
}

async function lookupDeskItemInternal(
  ctx: VideoMcpContext,
  input: { itemId?: unknown; sourceKey?: unknown; url?: unknown }
): Promise<
  | { ok: true; entry: VideoMcpDeskInternalItem | null }
  | { ok: false; code?: unknown; error?: unknown }
> {
  const desk = ctx.desk;
  if (!desk) return { ok: true, entry: null };
  const result = desk.lookupItemInternal
    ? await desk.lookupItemInternal(input)
    : desk.lookupItem
      ? await desk.lookupItem(input)
      : null;
  if (!result) return { ok: true, entry: null };
  if (result.ok === false) {
    return { ok: false, code: result.code, error: result.error };
  }
  const item = normaliseDeskItem(result.item);
  if (!item) return { ok: true, entry: null };
  const rawSourceUrl =
    typeof result.rawSourceUrl === 'string'
      ? result.rawSourceUrl
      : (item.sourceUrl ?? item.source_url ?? null);
  const canonicalSourceKey =
    typeof result.canonicalSourceKey === 'string'
      ? result.canonicalSourceKey
      : (item.sourceKey ?? item.source_key ?? null);
  return {
    ok: true,
    entry: {
      item,
      rawSourceUrl,
      canonicalSourceKey
    }
  };
}

async function findDeskItemInternal(
  ctx: VideoMcpContext,
  itemId: string
): Promise<VideoMcpDeskInternalItem> {
  let entry: VideoMcpDeskInternalItem | null = null;
  if (ctx.desk?.lookupItemInternal || ctx.desk?.lookupItem) {
    const result = await lookupDeskItemInternal(ctx, { itemId });
    if (!result.ok) {
      if (result.code === 'INVALID_INPUT') {
        fail(400, 'INVALID_ARGUMENT', 'desk_item_id 格式无效');
      }
      fail(503, 'FEATURE_UNAVAILABLE', '案头查询失败');
    }
    entry = result.entry;
  } else {
    const items = await listDeskItems(ctx);
    const found = items.find((item) => item && item.id === itemId) ?? null;
    if (found) {
      entry = {
        item: found,
        rawSourceUrl: found.sourceUrl ?? found.source_url ?? null,
        canonicalSourceKey: found.sourceKey ?? found.source_key ?? null
      };
    }
  }
  if (!entry) fail(404, 'ITEM_NOT_FOUND', '案头条目不存在');
  return entry;
}

function normaliseDeskItem(raw: unknown): VideoMcpDeskItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return normaliseDeskItemFromRecord(raw as Record<string, unknown>);
}

function retryModeForTask(ctx: VideoMcpContext, task: DistillTask): 'download' | 'asr' | null {
  return retryModeOf(ctx, task);
}

function isDistilledCredentialItem(item: VideoMcpDeskItem): boolean {
  if (item.claim_id === 'credential' || item.claimId === 'credential') return true;
  const notePath = item.noteRelPath ?? item.note_rel_path ?? null;
  const noteMissing = item.noteMissing === true || item.note_missing === true;
  const distilledStatus =
    item.linkedTaskStatus === 'distilled' ||
    item.linked_task_status === 'distilled' ||
    item.status === 'video_distilled' ||
    item.status === 'video_distilled_note_missing' ||
    item.status === 'video_distilled_conflict';
  return Boolean(notePath || noteMissing || distilledStatus || item.distilled === true);
}

function ambiguous(taskIds: string[]): never {
  fail(409, 'TASK_AMBIGUOUS', '同源存在多个任务，请指定 task_id', {
    candidate_task_ids: taskIds
  });
}

async function resolveExistingForDesk(
  ctx: VideoMcpContext,
  resolved: VideoMcpDeskInternalItem
): Promise<StartVideoResult> {
  const item = resolved.item;
  if (item.hidden === true) fail(409, 'ITEM_HIDDEN', '案头条目已隐藏，请先在桌面恢复');
  if (item.kind === 'todo') fail(409, 'UNSUPPORTED_TASK', 'Todo 条目不能开始视频蒸馏');
  if (item.kind === 'local_video')
    fail(409, 'UNSUPPORTED_TASK', '仅支持网页视频，本地视频请在桌面处理');
  if (item.kind !== 'web_video') fail(409, 'UNSUPPORTED_TASK', '仅支持网页视频');
  const itemSourceUrl = resolved.rawSourceUrl ?? item.sourceUrl ?? item.source_url ?? '';
  if (!itemSourceUrl) fail(400, 'INVALID_URL', '案头条目来源链接无效');
  const parsed = parseWebUrl(itemSourceUrl);
  return runWithSourceStartLock(ctx, parsed.sourceKey, () =>
    resolveExistingForDeskLocked(ctx, resolved, parsed)
  );
}

async function resolveExistingForDeskLocked(
  ctx: VideoMcpContext,
  resolved: VideoMcpDeskInternalItem,
  parsed: { sourceKey: string; sourceUrl: string; canonicalUrl: string; label: string }
): Promise<StartVideoResult> {
  const item = resolved.item;
  const liveLookup =
    ctx.desk?.lookupItemInternal || ctx.desk?.lookupItem
      ? await lookupDeskItemInternal(ctx, { itemId: item.id })
      : null;
  const currentResolved = liveLookup?.ok && liveLookup.entry ? liveLookup.entry : resolved;
  const currentItem = currentResolved.item;
  if (currentItem.hidden === true) fail(409, 'ITEM_HIDDEN', '案头条目已隐藏，请先在桌面恢复');
  const itemTaskId = currentItem.taskId ?? currentItem.task_id ?? null;
  const itemNoteRelPath = currentItem.noteRelPath ?? currentItem.note_rel_path ?? null;
  const fromTasks = await resolveTaskCandidates(ctx, parsed, currentResolved, {
    allowDeskMutation: true
  });
  if (fromTasks) return fromTasks;
  const desk = ctx.desk;
  if (!desk) fail(503, 'FEATURE_UNAVAILABLE', '案头服务不可用');
  const resolution = await desk.resolveStartDistill(item.id);
  if (!resolution.ok) {
    const code = typeof resolution.code === 'string' ? resolution.code : 'INVALID_STATE';
    if (code === 'NOTE_CONFLICT') {
      fail(409, 'NOTE_CONFLICT', '成品笔记绑定存在冲突，请先在 Vault 中修复', {
        candidate_task_ids: itemTaskId ? [itemTaskId] : []
      });
    }
    if (code === 'ALREADY_DISTILLED') {
      return {
        ok: true,
        outcome: 'already_distilled',
        desk_item_id: item.id,
        task:
          itemTaskId && ctx.taskStore?.getTask(itemTaskId)
            ? projectVideoTask(ctx.taskStore.getTask(itemTaskId)!, ctx)
            : null,
        note_rel_path:
          typeof resolution.noteRelPath === 'string' ? resolution.noteRelPath : itemNoteRelPath,
        note_missing:
          resolution.noteMissing === true ||
          currentItem.noteMissing === true ||
          currentItem.note_missing === true,
        warnings:
          resolution.noteMissing === true ||
          currentItem.noteMissing === true ||
          currentItem.note_missing === true
            ? ['成品笔记待找回，请先在 Vault 中检索']
            : []
      };
    }
    if (code === 'INVALID_URL' || code === 'INVALID_INPUT') {
      fail(400, 'INVALID_URL', '案头条目来源链接无效');
    }
    fail(409, 'INVALID_STATE', '案头条目当前不可开始蒸馏');
  }
  const target = resolution.target as VideoMcpDeskStartTarget;
  if (!target.sourceUrl) fail(400, 'INVALID_URL', '案头条目来源链接无效');
  const targetParsed = parseWebUrl(target.sourceUrl);
  if (targetParsed.sourceKey !== parsed.sourceKey) {
    fail(409, 'INVALID_STATE', '案头条目来源身份与任务不一致');
  }
  const referencedTaskIds = [
    ...new Set([
      ...(target.activeTaskIds ?? []),
      ...(target.existingTaskId ? [target.existingTaskId] : [])
    ])
  ];
  if (referencedTaskIds.length > 1) ambiguous(referencedTaskIds);
  if (referencedTaskIds.length === 1) {
    const task = ctx.taskStore?.getTask(referencedTaskIds[0]!);
    if (task) {
      if (task.status === 'ready_for_agent' && itemNoteRelPath) {
        return {
          ok: true,
          outcome: 'needs_mark',
          desk_item_id: item.id,
          task: projectVideoTask(task, ctx),
          note_rel_path: itemNoteRelPath,
          note_missing: false,
          warnings: ['稿已写成但任务尚未标记完成，请核对后补 mark_task_distilled']
        };
      }
      if (task.status === 'distilled' || itemNoteRelPath || currentItem.noteMissing) {
        return {
          ok: true,
          outcome: 'already_distilled',
          desk_item_id: item.id,
          task: projectVideoTask(task, ctx),
          note_rel_path: itemNoteRelPath,
          note_missing: !itemNoteRelPath,
          warnings: itemNoteRelPath ? [] : ['成品笔记待找回，请先在 Vault 中检索']
        };
      }
      const bound = await bindDeskItemForTask(ctx, parsed, task, currentResolved, false);
      if (bound.changed) ctx.notifyDeskChanged?.();
      return {
        ok: true,
        outcome: 'existing',
        desk_item_id: bound.desk_item_id ?? item.id,
        task: projectVideoTask(task, ctx),
        note_rel_path: null,
        note_missing: false,
        warnings: bound.warnings,
        retry_mode: retryModeForTask(ctx, task)
      };
    }
  }
  return startNewVideo(ctx, {
    parsed,
    deskItem: currentResolved,
    title: sanitizeSourceDisplayTitle(target.title, target.sourceUrl) || parsed.label,
    projectId: target.projectId
  });
}

async function resolveHiddenSourceItemForUrl(
  ctx: VideoMcpContext,
  parsed: { sourceKey: string; sourceUrl: string; canonicalUrl: string; label: string },
  item: VideoMcpDeskItem
): Promise<StartVideoResult> {
  // Hidden user items are NEVER restored or rebound by URL. Only a pure
  // distilled credential remains as a read-only dedupe signal (already_distilled).
  if (isDistilledCredentialItem(item)) {
    const groups = await sourceTasks(ctx, parsed.sourceKey);
    if (groups.conflicted.length > 0) {
      fail(409, 'NOTE_CONFLICT', '成品笔记绑定存在冲突，请先在 Vault 中修复', {
        candidate_task_ids: groups.conflicted.map((task) => task.id)
      });
    }
  }
  const fromTasks = await resolveTaskCandidates(ctx, parsed, null, {
    allowDeskMutation: false
  });
  if (fromTasks) {
    if (fromTasks.outcome === 'already_distilled' || fromTasks.outcome === 'needs_mark') {
      return { ...fromTasks, desk_item_id: item.id };
    }
    fail(409, 'ITEM_HIDDEN', '同源案头条目已隐藏，请先在桌面恢复后再开始');
  }
  const notePath = item.noteRelPath ?? item.note_rel_path ?? null;
  const noteMissing = item.noteMissing === true || item.note_missing === true;
  if (isDistilledCredentialItem(item) || notePath || noteMissing) {
    const linkedTask =
      item.taskId && ctx.taskStore?.getTask(item.taskId)
        ? ctx.taskStore.getTask(item.taskId)
        : null;
    return {
      ok: true,
      outcome: 'already_distilled',
      desk_item_id: null,
      task: linkedTask ? projectVideoTask(linkedTask, ctx) : null,
      note_rel_path: notePath,
      note_missing: !notePath,
      warnings: notePath ? [] : ['成品笔记待找回，请先在 Vault 中检索']
    };
  }
  fail(409, 'ITEM_HIDDEN', '案头条目已隐藏，请先在桌面恢复');
}

interface StartNewInput {
  parsed: { sourceKey: string; sourceUrl: string; canonicalUrl: string; label: string };
  deskItem: VideoMcpDeskInternalItem | null;
  title: string;
  projectId?: string | null;
}

async function startNewVideo(
  ctx: VideoMcpContext,
  input: StartNewInput
): Promise<StartVideoResult> {
  const settingsSnapshot = ctx.settings();
  const contentProfile = settingsSnapshot.distill
    .contentProfile as StartWebDistillInput['contentProfile'];
  const captureAudio = effectiveCaptureAudio(
    contentProfile,
    settingsSnapshot.distill.captureAudio
  );
  const asrProvider = resolveVideoMcpAsrProvider(ctx, settingsSnapshot.asr.provider);
  await assertStartDependencies(ctx, captureAudio, asrProvider);
  const service = ctx.service;
  if (!service) fail(503, 'FEATURE_UNAVAILABLE', 'video-distill 插件尚未就绪');
  const title = sanitizeSourceDisplayTitle(input.title, input.parsed.sourceUrl) || input.parsed.label;
  const started = await startDownload(ctx, service, input.parsed.sourceUrl, title, undefined, {
    settings: settingsSnapshot,
    captureAudio,
    asrProvider
  });
  if (!started.ok || !started.task) {
    const startCode = (started as { code?: unknown }).code;
    if (startCode === 'YTDLP_MISSING' || startCode === 'DEPENDENCY_PROBE_FAILED') {
      fail(422, 'DEPENDENCY_MISSING', '开始下载前依赖预检失败', {
        missing: ['yt_dlp'],
        hint: sanitize(
          startCode === 'YTDLP_MISSING'
            ? 'yt-dlp 缺失，请安装后重启 StudyDesk'
            : (started.error ?? 'yt-dlp 探测失败'),
          512
        )
      });
    }
    fail(422, 'START_FAILED', started.error ?? '开始下载失败');
  }
  const task = started.task!;
  if (task.source !== DOWNLOAD_SOURCE) {
    const patched = ctx.taskStore?.updateTask({ id: task.id, source: DOWNLOAD_SOURCE }) ?? task;
    if (patched) started.task = patched;
    ctx.onTasksChanged?.(task.id);
  }
  const persisted = ctx.taskStore?.getTask(task.id);
  const effectiveCapture = persisted?.captureAudio ?? captureAudio;
  if (persisted && persisted.captureAudio !== effectiveCapture) {
    ctx.taskStore?.updateTask({ id: task.id, captureAudio: effectiveCapture });
  }
  const bound = await bindDeskItemForTask(ctx, input.parsed, started.task!, input.deskItem, true);
  if (bound.changed) ctx.notifyDeskChanged?.();
  return {
    ok: true,
    outcome: 'started',
    desk_item_id: bound.desk_item_id,
    task: projectVideoTask(ctx.taskStore?.getTask(started.task!.id) ?? started.task!, ctx),
    note_rel_path: null,
    note_missing: false,
    warnings: bound.warnings
  };
}

function resolveVideoMcpAsrProvider(
  ctx: VideoMcpContext,
  settingsProviderOverride?: AsrProvider
): AsrProvider {
  if (typeof ctx.resolveAsrProvider === 'function') {
    try {
      const resolved = ctx.resolveAsrProvider();
      if (resolved === 'local-whisper' || resolved === 'macos-speech' || resolved === 'openai-api') {
        return resolved;
      }
    } catch {
      // fall through to settings/env
    }
  }
  let settingsProvider: AsrProvider | undefined = settingsProviderOverride;
  if (settingsProvider === undefined) {
    try {
      settingsProvider = ctx.settings().asr.provider;
    } catch {
      settingsProvider = undefined;
    }
  }
  return resolveDispatchAsrProvider({
    settingsProvider,
    envPreference: process.env.STUDYDESK_TRANSCRIBER
  });
}

async function assertStartDependencies(
  ctx: VideoMcpContext,
  needsAsr = true,
  asrProvider?: AsrProvider
): Promise<void> {
  const [ytDlp, ffmpeg, ffprobe, asr] = await Promise.all([
    ctx.probes.ytDlp(),
    ctx.probes.ffmpeg(),
    ctx.probes.ffprobe(),
    needsAsr
      ? ctx.probes.asr(asrProvider ?? resolveVideoMcpAsrProvider(ctx))
      : Promise.resolve(null)
  ]);
  const missing: string[] = [];
  const blockers = [
    ...probeBlockers(
      [
        { component: 'yt_dlp', result: ytDlp },
        { component: 'ffmpeg', result: ffmpeg },
        { component: 'ffprobe', result: ffprobe }
      ],
      ctx.platform
    ),
    ...(needsAsr && asr ? asrBlockers(asr) : [])
  ];
  for (const blocker of blockers) missing.push(blocker.component);
  if (blockers.length > 0) {
    fail(422, 'DEPENDENCY_MISSING', '开始下载前依赖预检失败', {
      missing,
      hint: sanitize(
        blockers.map((blocker) => `${blocker.component}: ${blocker.hint}`).join('；'),
        512
      )
    });
  }
}

async function startDownload(
  ctx: VideoMcpContext,
  service: VideoMcpServiceApi,
  url: string,
  title: string,
  resumeTaskId?: string,
  snapshot?: {
    settings: VideoMcpSettingsSnapshot;
    captureAudio: boolean;
    asrProvider: AsrProvider;
  }
): Promise<DistillTaskActionResult> {
  const settings = snapshot?.settings ?? ctx.settings();
  const contentProfile = settings.distill
    .contentProfile as StartWebDistillInput['contentProfile'];
  const captureAudio =
    snapshot?.captureAudio ??
    effectiveCaptureAudio(contentProfile, settings.distill.captureAudio);
  const resolvedAsrProvider =
    snapshot?.asrProvider ?? resolveVideoMcpAsrProvider(ctx, settings.asr.provider);
  const safeTitle = sanitizeSourceDisplayTitle(title, url) || safeLabelForUrl(url);
  const input: StartWebDistillInput = {
    mode: 'download_url',
    url,
    title: safeTitle,
    course: safeTitle,
    contentProfile,
    contentUseAdvanced: settings.distill.contentUseAdvanced,
    frameMode: settings.distill.defaultDetectionMode,
    detectionMode: settings.distill.defaultDetectionMode,
    sensitivity: settings.distill.defaultSensitivity,
    intervalSeconds: settings.distill.defaultIntervalSeconds,
    captureAudio,
    asrMode: settings.asr.mode,
    asrProvider: resolvedAsrProvider,
    ...(resumeTaskId ? { resumeTaskId } : {})
  };
  return service.startWebDistill(input);
}

function safeLabelForUrl(url: string): string {
  try {
    const parsed = parseWebSource(url);
    if (parsed.ok) return sanitizeSourceDisplayTitle(parsed.label, url) || '视频';
  } catch {
    // fall through
  }
  return '视频';
}

async function findSourceDeskItemInternal(
  ctx: VideoMcpContext,
  parsed: { sourceKey: string; sourceUrl: string }
): Promise<VideoMcpDeskInternalItem | null> {
  if (ctx.desk?.lookupItemInternal || ctx.desk?.lookupItem) {
    const lookup = await lookupDeskItemInternal(ctx, {
      sourceKey: parsed.sourceKey,
      url: parsed.sourceUrl
    });
    if (!lookup.ok) fail(503, 'FEATURE_UNAVAILABLE', '案头查询失败');
    return lookup.entry;
  }
  const items = await listDeskItems(ctx);
  const found =
    items.find(
      (item) => item.kind === 'web_video' && mcpDeskSourceKey(item) === parsed.sourceKey
    ) ??
    items.find(
      (item) =>
        item.kind === 'web_video' &&
        (item.sourceIdentity ?? item.source_identity ?? null) ===
          sourceIdentityDigest(parsed.sourceKey)
    ) ??
    null;
  return found
    ? {
        item: found,
        rawSourceUrl: found.sourceUrl ?? found.source_url ?? null,
        canonicalSourceKey: found.sourceKey ?? found.source_key ?? null
      }
    : null;
}

async function startVideo(ctx: VideoMcpContext, raw: Buffer): Promise<StartVideoResult> {
  const input = startBody(raw);
  if (input.deskItemId) {
    if (!ctx.desk) fail(503, 'FEATURE_UNAVAILABLE', '案头服务不可用');
    const resolved = await findDeskItemInternal(ctx, input.deskItemId);
    return resolveExistingForDesk(ctx, resolved);
  }
  if (!input.url) fail(400, 'INVALID_ARGUMENT', '缺少 url');
  const parsed = parseWebUrl(input.url);
  return runWithSourceStartLock(ctx, parsed.sourceKey, async () => {
    const deskEntry = await findSourceDeskItemInternal(ctx, parsed);
    if (deskEntry?.item.hidden === true) {
      return resolveHiddenSourceItemForUrl(ctx, parsed, deskEntry.item);
    }
    if (deskEntry) {
      return resolveExistingForDeskLocked(ctx, deskEntry, parsed);
    }
    const candidate = await resolveTaskCandidates(ctx, parsed, null);
    if (candidate) {
      if (candidate.desk_item_id && ctx.desk) {
        const liveLookup =
          ctx.desk.lookupItemInternal || ctx.desk.lookupItem
            ? await lookupDeskItemInternal(ctx, { itemId: candidate.desk_item_id })
            : null;
        if (liveLookup?.ok && liveLookup.entry?.item.hidden === true) {
          fail(409, 'ITEM_HIDDEN', '同源案头条目已隐藏，请先在桌面恢复');
        }
      }
      return candidate;
    }
    // Re-check inside the source lock immediately before creating a new task
    // in case a parallel URL/desk request just bound a task to a fresh desk row.
    const rechecked = await findSourceDeskItemInternal(ctx, parsed);
    if (rechecked) {
      if (rechecked.item.hidden === true) {
        return resolveHiddenSourceItemForUrl(ctx, parsed, rechecked.item);
      }
      return resolveExistingForDeskLocked(ctx, rechecked, parsed);
    }
    return startNewVideo(ctx, {
      parsed,
      deskItem: null,
      title: parsed.label
    });
  });
}

async function sourceTasks(
  ctx: VideoMcpContext,
  sourceKey: string
): Promise<{
  distilled: DistillTask[];
  active: DistillTask[];
  retryable: DistillTask[];
  readyWithNote: DistillTask[];
  conflicted: DistillTask[];
  bindings: Map<string, { note: VaultDistillNoteBinding | null; conflict: boolean }>;
}> {
  const empty = {
    distilled: [] as DistillTask[],
    active: [] as DistillTask[],
    retryable: [] as DistillTask[],
    readyWithNote: [] as DistillTask[],
    conflicted: [] as DistillTask[],
    bindings: new Map<string, { note: VaultDistillNoteBinding | null; conflict: boolean }>()
  };
  const store = ctx.taskStore;
  if (
    !store ||
    !('listTasks' in store && typeof (store as { listTasks?: unknown }).listTasks === 'function')
  ) {
    return empty;
  }
  const all = (store as unknown as { listTasks(): DistillTask[] }).listTasks();
  const matches = all.filter((task) => {
    if (task.kind !== 'web_distill') return false;
    const parsed = parseWebSource(task.sourceUrl);
    return parsed.ok && parsed.sourceKey === sourceKey;
  });
  const root = ctx.notesVault?.root ?? null;
  const noteIndex =
    root && matches.some((task) => task.status === 'distilled' || task.status === 'ready_for_agent')
      ? scanVaultDistillNotes(root)
      : null;
  const bindings = new Map<string, { note: VaultDistillNoteBinding | null; conflict: boolean }>();
  for (const task of matches) {
    if (!noteIndex) {
      bindings.set(task.id, { note: null, conflict: false });
      continue;
    }
    const match = matchVaultDistillNote(noteIndex, {
      taskId: task.id,
      packId: task.packId ?? null
    });
    bindings.set(task.id, {
      note: match.status === 'verified' ? match.note : null,
      conflict: match.status === 'conflict'
    });
  }
  const distilled: DistillTask[] = [];
  const active: DistillTask[] = [];
  const retryable: DistillTask[] = [];
  const readyWithNote: DistillTask[] = [];
  const conflicted: DistillTask[] = [];
  for (const task of matches) {
    const binding = bindings.get(task.id)!;
    if (binding.conflict) {
      conflicted.push(task);
      continue;
    }
    if (task.status === 'distilled' || (binding.note && task.status !== 'ready_for_agent')) {
      distilled.push(task);
      continue;
    }
    if (task.status === 'ready_for_agent' && binding.note) {
      readyWithNote.push(task);
      continue;
    }
    if (
      task.status === 'queued' ||
      task.status === 'preparing' ||
      task.status === 'ready_for_agent'
    ) {
      active.push(task);
    } else if (task.status === 'failed' || task.status === 'cancelled') {
      retryable.push(task);
    }
  }
  return {
    distilled,
    active,
    retryable,
    readyWithNote,
    conflicted,
    bindings
  };
}

async function resolveTaskCandidates(
  ctx: VideoMcpContext,
  parsed: { sourceKey: string; sourceUrl: string; canonicalUrl: string; label: string },
  deskEntry: VideoMcpDeskInternalItem | null,
  options: { allowDeskMutation?: boolean } = {}
): Promise<StartVideoResult | null> {
  const deskItem = deskEntry?.item ?? null;
  const allowDeskMutation = options.allowDeskMutation !== false && deskItem?.hidden !== true;
  const groups = await sourceTasks(ctx, parsed.sourceKey);
  const conflictIds = [
    ...new Set([
      ...groups.conflicted.map((task) => task.id),
      ...(deskItem?.noteConflict || deskItem?.note_conflict
        ? [deskItem.taskId ?? deskItem.task_id ?? ''].filter(Boolean)
        : [])
    ])
  ];
  if (conflictIds.length > 0 || deskItem?.noteConflict || deskItem?.note_conflict) {
    fail(409, 'NOTE_CONFLICT', '成品笔记绑定存在冲突，请先在 Vault 中修复', {
      candidate_task_ids: conflictIds
    });
  }
  if (groups.distilled.length > 1) ambiguous(groups.distilled.map((task) => task.id));
  if (groups.distilled.length === 1) {
    const task = groups.distilled[0]!;
    const binding = groups.bindings.get(task.id);
    const notePath =
      binding?.note?.relPath ?? deskItem?.noteRelPath ?? deskItem?.note_rel_path ?? null;
    return {
      ok: true,
      outcome: 'already_distilled',
      desk_item_id: deskItem?.id ?? null,
      task: projectVideoTask(task, ctx),
      note_rel_path: notePath,
      note_missing: !notePath,
      warnings: notePath ? [] : ['成品笔记待找回，请先在 Vault 中检索']
    };
  }
  if (groups.readyWithNote.length > 1) ambiguous(groups.readyWithNote.map((task) => task.id));
  if (groups.readyWithNote.length === 1) {
    const task = groups.readyWithNote[0]!;
    const binding = groups.bindings.get(task.id);
    const bound = allowDeskMutation
      ? await bindDeskItemForTask(ctx, parsed, task, deskEntry, false)
      : { desk_item_id: deskItem?.id ?? null, warnings: [], changed: false };
    if (bound.changed) ctx.notifyDeskChanged?.();
    return {
      ok: true,
      outcome: 'needs_mark',
      desk_item_id: bound.desk_item_id,
      task: projectVideoTask(task, ctx),
      note_rel_path: binding?.note?.relPath ?? deskItem?.noteRelPath ?? null,
      note_missing: false,
      warnings: ['稿已写成但任务尚未标记完成，请核对后补 mark_task_distilled', ...bound.warnings]
    };
  }
  if (groups.active.length > 1) ambiguous(groups.active.map((task) => task.id));
  if (groups.active.length === 1) {
    const task = groups.active[0]!;
    const bound = allowDeskMutation
      ? await bindDeskItemForTask(ctx, parsed, task, deskEntry, true)
      : { desk_item_id: deskItem?.id ?? null, warnings: [], changed: false };
    if (bound.changed) ctx.notifyDeskChanged?.();
    return {
      ok: true,
      outcome: 'existing',
      desk_item_id: bound.desk_item_id,
      task: projectVideoTask(task, ctx),
      note_rel_path: null,
      note_missing: false,
      warnings: bound.warnings,
      retry_mode: retryModeForTask(ctx, task)
    };
  }
  if (groups.retryable.length > 1) ambiguous(groups.retryable.map((task) => task.id));
  if (groups.retryable.length === 1) {
    const task = groups.retryable[0]!;
    const bound = allowDeskMutation
      ? await bindDeskItemForTask(ctx, parsed, task, deskEntry, true)
      : { desk_item_id: deskItem?.id ?? null, warnings: [], changed: false };
    if (bound.changed) ctx.notifyDeskChanged?.();
    return {
      ok: true,
      outcome: 'existing',
      desk_item_id: bound.desk_item_id,
      task: projectVideoTask(task, ctx),
      note_rel_path: null,
      note_missing: false,
      warnings: bound.warnings,
      retry_mode: retryModeForTask(ctx, task)
    };
  }
  return null;
}

async function bindDeskItemForTask(
  ctx: VideoMcpContext,
  parsed: { sourceKey: string; sourceUrl: string; label: string },
  task: DistillTask,
  preferredEntry: VideoMcpDeskInternalItem | null,
  createIfMissing: boolean
): Promise<{ desk_item_id: string | null; warnings: string[]; changed: boolean }> {
  const warnings: string[] = [];
  let entry = preferredEntry;
  let changed = false;
  if (entry && (entry.item.noteConflict || entry.item.note_conflict || entry.item.kind !== 'web_video')) {
    return {
      desk_item_id: null,
      warnings: ['DESK_ATTACH_FAILED: 案头条目存在冲突或类型不符，未写入关联'],
      changed: false
    };
  }
  if (entry) {
    const itemSourceKey =
      entry.canonicalSourceKey ??
      (entry.rawSourceUrl
        ? (() => {
            const p = parseWebSource(entry.rawSourceUrl);
            return p.ok ? p.sourceKey : null;
          })()
        : null) ??
      mcpDeskSourceKey(entry.item);
    if (itemSourceKey && itemSourceKey !== parsed.sourceKey) {
      return {
        desk_item_id: null,
        warnings: ['DESK_ATTACH_FAILED: 案头条目与任务来源不一致，未写入关联'],
        changed: false
      };
    }
  }
  if (entry?.item.hidden === true) {
    // Never write to or restore a user-hidden item; never fall through to upsert
    // (whose dedupe branch would set hidden=0 and overwrite the title).
    return {
      desk_item_id: null,
      warnings: ['DESK_ITEM_HIDDEN: 案头条目已隐藏，已跳过案头写入'],
      changed: false
    };
  }
  if (ctx.desk && !entry && (ctx.desk.lookupItemInternal || ctx.desk.lookupItem)) {
    const lookup = await lookupDeskItemInternal(ctx, {
      sourceKey: parsed.sourceKey,
      url: parsed.sourceUrl
    });
    if (lookup.ok) entry = lookup.entry;
  }
  if (entry?.item.hidden === true) {
    return {
      desk_item_id: null,
      warnings: ['DESK_ITEM_HIDDEN: 同源案头条目已隐藏，已跳过案头写入'],
      changed: false
    };
  }
  if (ctx.desk && !entry && createIfMissing) {
    const upsert = await ctx.desk.upsertItems({
      items: [
        {
          kind: 'web_video',
          title: sanitizeSourceDisplayTitle(parsed.label, parsed.sourceUrl),
          sourceUrl: parsed.sourceUrl
        }
      ]
    });
    const details = Array.isArray(upsert.results) ? upsert.results : [];
    const detail = details.length === 1 && details[0] && typeof details[0] === 'object'
      ? (details[0] as Record<string, unknown>)
      : null;
    const itemId =
      details.length === 1 && typeof details[0]!.id === 'string' ? details[0]!.id : null;
    // skippedDistilled never carries a restorable row; never attach to it.
    if (detail?.outcome === 'skippedDistilled' || upsert.ok === false) {
      return {
        desk_item_id: null,
        warnings: ['DESK_ATTACH_FAILED: 案头同源凭据不可复用，未写入案头条目'],
        changed: false
      };
    }
    if (itemId) {
      const listed =
        ctx.desk.lookupItemInternal || ctx.desk.lookupItem
          ? await lookupDeskItemInternal(ctx, { itemId })
          : null;
      const listedEntry = listed && listed.ok ? listed.entry : null;
      if (listedEntry?.item.hidden === true || (listed && listed.ok && !listedEntry)) {
        return {
          desk_item_id: null,
          warnings: ['DESK_ATTACH_FAILED: 案头条目不可见或不可用，未绑定任务'],
          changed: false
        };
      }
      entry = listedEntry ?? {
        item: {
          id: itemId,
          kind: 'web_video',
          title: parsed.label,
          sourceKey: parsed.sourceKey,
          sourceUrl: parsed.sourceUrl
        },
        rawSourceUrl: parsed.sourceUrl,
        canonicalSourceKey: parsed.sourceKey
      };
      if (detail?.outcome === 'added' || detail?.outcome === 'linkedExisting') changed = true;
      ctx.notifyDeskChanged?.();
    }
  }
  const item = entry?.item ?? null;
  if (!item) {
    if (createIfMissing) {
      warnings.push('DESK_ATTACH_FAILED: 已启动任务，但无法写入案头条目');
    }
    return { desk_item_id: null, warnings, changed };
  }
  const linkedId = item.taskId ?? item.task_id ?? null;
  if (ctx.desk && linkedId !== task.id) {
    const attach = await ctx.desk.attachTaskToItem(item.id, task.id, task.packId ?? null);
    if (!attach.ok) {
      warnings.push('DESK_ATTACH_FAILED: 已启动任务，但案头关联失败，可重试同一请求补齐关联');
    } else {
      changed = true;
    }
  }
  return { desk_item_id: item.id, warnings, changed };
}

function asrDependencies(
  ctx: VideoMcpContext,
  asr: AsrDiagnostic,
  ffmpeg: DependencyProbeResult
): void {
  const missing: string[] = [];
  if (asr.state !== 'configured') missing.push('asr');
  if (ffmpeg.state !== 'ready') missing.push('ffmpeg');
  if (missing.length > 0) {
    fail(422, 'DEPENDENCY_MISSING', '离线转写依赖预检失败', {
      missing,
      hint: missing.includes('asr')
        ? sanitize(asr.hint ?? hintForDependency('asr', ctx.platform), 300)
        : hintForDependency('ffmpeg', ctx.platform)
    });
  }
}

async function retryVideo(
  ctx: VideoMcpContext,
  taskId: string,
  raw: Buffer
): Promise<RetryVideoResult> {
  const body = parseBody(raw);
  onlyKeys(body, ['mode']);
  if (body.mode !== 'download' && body.mode !== 'asr') {
    fail(400, 'INVALID_ARGUMENT', 'mode 必须是 download 或 asr');
  }
  videoTaskForRetry(ctx, taskId);
  if (body.mode === 'download') {
    return retryDownloadVideo(ctx, taskId);
  }
  return retryAsrVideo(ctx, taskId);
}

async function retryDownloadVideo(
  ctx: VideoMcpContext,
  taskId: string
): Promise<RetryVideoResult> {
  const task = videoTaskForRetry(ctx, taskId);
  if (task.source !== DOWNLOAD_SOURCE) {
    fail(409, 'UNSUPPORTED_TASK', '无法确认该任务为 URL 下载任务', { task_id: taskId });
  }
  if (task.status === 'queued' || task.status === 'preparing') {
    return { ok: true, outcome: 'running', mode: 'download', task: projectVideoTask(task, ctx) };
  }
  if (
    ctx.service?.isRunningTask?.(taskId) === true ||
    isOfflineAsrRunning(ctx, task) ||
    getActiveTaskOperation('video-distill-task', taskId)
  ) {
    fail(409, 'INVALID_STATE', '任务仍在运行或收尾中，暂不可重新排程', { task_id: taskId });
  }
  if (hasMaterial(ctx, task)) {
    fail(409, 'PARTIAL_MATERIAL', '该任务已有素材，不能重新下载覆盖', { task_id: taskId });
  }
  if (!downloadRetryAccepted(ctx, task)) {
    fail(409, 'INVALID_STATE', '只有失败或已取消的空下载任务可以重试', { task_id: taskId });
  }
  const settingsSnapshot = ctx.settings();
  const captureAudio = effectiveCaptureAudio(
    task.contentProfile,
    task.captureAudio !== undefined ? task.captureAudio : settingsSnapshot.distill.captureAudio
  );
  const lockedProvider = parseAsrProviderValue(task.asrProvider);
  const asrProvider =
    lockedProvider ?? resolveVideoMcpAsrProvider(ctx, settingsSnapshot.asr.provider);
  await assertStartDependencies(ctx, captureAudio, asrProvider);
  // Re-read synchronously after async preflight before resuming download.
  const liveBefore = videoTaskForRetry(ctx, taskId);
  if (liveBefore.status === 'queued' || liveBefore.status === 'preparing') {
    return {
      ok: true,
      outcome: 'running',
      mode: 'download',
      task: projectVideoTask(liveBefore, ctx)
    };
  }
  if (
    !downloadRetryAccepted(ctx, liveBefore) ||
    hasMaterial(ctx, liveBefore) ||
    ctx.service?.isRunningTask?.(taskId) === true ||
    getActiveTaskOperation('video-distill-task', taskId)
  ) {
    fail(409, 'INVALID_STATE', '任务状态已在预检期间变化，暂不可重新下载', { task_id: taskId });
  }
  if (!ctx.service) fail(503, 'FEATURE_UNAVAILABLE', 'video-distill 插件尚未就绪');
  const effectiveCapture = effectiveCaptureAudio(
    liveBefore.contentProfile ?? task.contentProfile,
    liveBefore.captureAudio !== undefined ? liveBefore.captureAudio : captureAudio
  );
  const restarted = ctx.service.resumeDownloadTask
    ? await ctx.service.resumeDownloadTask(taskId)
    : await startDownload(
        ctx,
        ctx.service,
        liveBefore.sourceUrl,
        liveBefore.title,
        taskId,
        {
          settings: settingsSnapshot,
          captureAudio: effectiveCapture,
          asrProvider: parseAsrProviderValue(liveBefore.asrProvider) ?? asrProvider
        }
      );
  if (!restarted.ok) {
    fail(422, 'RETRY_FAILED', restarted.error ?? '下载重试失败', { task_id: taskId });
  }
  if (restarted.task && restarted.task.id !== taskId) {
    fail(409, 'INVALID_STATE', '下载重试未复用原任务 ID', { task_id: taskId });
  }
  if (ctx.taskStore?.getTask(taskId) && ctx.taskStore.getTask(taskId)?.captureAudio === undefined) {
    ctx.taskStore.updateTask({ id: taskId, captureAudio: effectiveCapture });
  }
  const live = ctx.taskStore?.getTask(taskId) ?? task;
  ctx.onTasksChanged?.(taskId);
  return {
    ok: true,
    outcome: 'accepted',
    mode: 'download',
    task: projectVideoTask(live, ctx)
  };
}

function readAsrLeaseState(
  ctx: VideoMcpContext,
  task: DistillTask
): { asrRunning: boolean; busyOther: boolean } {
  const mapEntry = runningAsrMap(ctx).get(task.id);
  const localRunning = Boolean(mapEntry && !mapEntry.cancelRequested);
  const serviceAsrRunning = ctx.service?.isOfflineAsrRunning?.(task.id) === true;
  const activeLease = getActiveTaskOperation('video-distill-task', task.id);
  if (localRunning || serviceAsrRunning || activeLease?.kind === 'asr') {
    return { asrRunning: true, busyOther: false };
  }
  if (
    activeLease ||
    ctx.service?.isRunningTask?.(task.id) === true ||
    task.status === 'queued' ||
    task.status === 'preparing'
  ) {
    return { asrRunning: false, busyOther: true };
  }
  return { asrRunning: false, busyOther: false };
}

async function retryAsrVideo(
  ctx: VideoMcpContext,
  taskId: string
): Promise<RetryVideoResult> {
  const task = videoTaskForRetry(ctx, taskId);
  const initialState = readAsrLeaseState(ctx, task);
  if (initialState.asrRunning) {
    return { ok: true, outcome: 'running', mode: 'asr', task: projectVideoTask(task, ctx) };
  }
  if (initialState.busyOther) {
    fail(409, 'TASK_BUSY', '任务正被其他操作占用，请稍后重试', { task_id: taskId });
  }
  if (task.status !== 'ready_for_agent' && task.status !== 'failed') {
    fail(409, 'INVALID_STATE', '离线转写只支持有待转写/失败音频的任务', { task_id: taskId });
  }
  if (!asrRetryAccepted(ctx, task)) {
    fail(409, 'INVALID_STATE', '该任务没有待转写或失败的音频分片', { task_id: taskId });
  }
  const provider = resolveTaskLockedAsrProvider(task);
  const [asr, ffmpeg] = await Promise.all([ctx.probes.asr(provider), ctx.probes.ffmpeg()]);
  asrDependencies(ctx, asr, ffmpeg);

  // P1-03: synchronously re-read task status, chunk rows and operation lease
  // AFTER async probes resolve, then acquire our own owner lease atomically.
  const liveNow = videoTaskForRetry(ctx, taskId);
  const postProbeState = readAsrLeaseState(ctx, liveNow);
  if (postProbeState.asrRunning) {
    return { ok: true, outcome: 'running', mode: 'asr', task: projectVideoTask(liveNow, ctx) };
  }
  if (postProbeState.busyOther) {
    fail(409, 'TASK_BUSY', '任务在预检期间被其他操作占用', { task_id: taskId });
  }
  const leaseResult = acquireTaskOperationLease(
    'video-distill-task',
    taskId,
    `mcp-asr-retry:${crypto.randomUUID()}`,
    'asr'
  );
  if (!leaseResult.ok) {
    if (leaseResult.holder.kind === 'asr') {
      const live = ctx.taskStore?.getTask(taskId) ?? liveNow;
      return { ok: true, outcome: 'running', mode: 'asr', task: projectVideoTask(live, ctx) };
    }
    fail(409, 'TASK_BUSY', '任务在预检期间被其他操作占用', { task_id: taskId });
  }
  const lease: TaskOperationLease = leaseResult.lease;
  const ownerToken = Symbol(`asr-run:${taskId}`);

  const recheckInLease = videoTaskForRetry(ctx, taskId);
  if (!asrRetryAccepted(ctx, recheckInLease)) {
    releaseTaskOperationLease(lease);
    if (
      ctx.service?.isOfflineAsrRunning?.(taskId) === true ||
      runningAsrMap(ctx).has(taskId)
    ) {
      return {
        ok: true,
        outcome: 'running',
        mode: 'asr',
        task: projectVideoTask(recheckInLease, ctx)
      };
    }
    fail(409, 'INVALID_STATE', '该任务没有待转写或失败的音频分片', { task_id: taskId });
  }

  if (!ctx.service) {
    releaseTaskOperationLease(lease);
    fail(503, 'FEATURE_UNAVAILABLE', 'video-distill 插件尚未就绪');
  }
  const runningMap = runningAsrMap(ctx);
  runningMap.set(taskId, { token: ownerToken, cancelRequested: false });
  ctx.onTasksChanged?.(taskId);
  const isOwner = (): boolean => runningMap.get(taskId)?.token === ownerToken;
  const invoke = (): Promise<DistillTaskActionResult> =>
    Promise.resolve().then(() => runWithTaskOperationLease(lease, () =>
      ctx.service!.runOfflineAsr(taskId)
    ));
  void invoke()
    .then((result) => {
      if (!isOwner()) return;
      const live = ctx.taskStore?.getTask(taskId);
      if (live?.status === 'cancelled' || result.task?.status === 'cancelled') {
        ctx.onTasksChanged?.(taskId);
        return;
      }
      if (!result.ok && !result.task) {
        // Only fail our own run if no newer lease owner has taken over.
        if (live && live.status !== 'failed') {
          ctx.taskStore?.updateTask({
            id: taskId,
            status: 'failed',
            error: '离线转写未完成，请重试'
          });
        }
      }
      ctx.onTasksChanged?.(taskId);
      ctx.logger?.('issue23-asr-finish', { taskId });
    })
    .catch((error: unknown) => {
      if (!isOwner()) return;
      const message = sanitize(error, 240);
      const live = ctx.taskStore?.getTask(taskId);
      if (live && live.status !== 'cancelled') {
        ctx.taskStore?.updateTask({
          id: taskId,
          status: 'failed',
          error: `离线转写异常：${message}`
        });
      }
      ctx.onTasksChanged?.(taskId);
      ctx.logger?.('issue23-asr-error', { taskId, message });
    })
    .finally(() => {
      if (isOwner()) {
        runningMap.delete(taskId);
      }
      releaseTaskOperationLease(lease);
      ctx.onTasksChanged?.(taskId);
    });
  const afterStart = ctx.taskStore?.getTask(taskId) ?? liveNow;
  return {
    ok: true,
    outcome: 'accepted',
    mode: 'asr',
    task: projectVideoTask(afterStart, ctx)
  };
}

async function cancelVideo(
  ctx: VideoMcpContext,
  taskId: string,
  raw: Buffer
): Promise<CancelVideoResult> {
  const body = parseBody(raw);
  onlyKeys(body, []);
  const task = videoTaskOf(ctx, taskId);
  if (task.status === 'cancelled') {
    return { ok: true, outcome: 'already_cancelled', task: projectVideoTask(task, ctx) };
  }
  if (task.kind !== 'web_distill') {
    fail(409, 'UNSUPPORTED_TASK', '只有网页视频下载或离线转写任务支持取消', { task_id: taskId });
  }
  const asrRunning = isOfflineAsrRunning(ctx, task);
  if (task.source !== DOWNLOAD_SOURCE && !asrRunning) {
    fail(409, 'UNSUPPORTED_TASK', '只支持取消 URL 下载或离线转写任务', { task_id: taskId });
  }
  const activeLease = getActiveTaskOperation('video-distill-task', taskId);
  if (activeLease && activeLease.kind !== 'asr') {
    fail(409, 'INVALID_STATE', '任务正被其他操作占用，无法取消', { task_id: taskId });
  }
  const downloadRunning = isCancellableNow(ctx, task);
  if (!downloadRunning && !asrRunning) {
    fail(409, 'INVALID_STATE', '该任务当前不在运行中', { task_id: taskId });
  }
  if (!ctx.service) fail(503, 'FEATURE_UNAVAILABLE', 'video-distill 插件尚未就绪');
  const result = ctx.service.cancelTask(taskId);
  if (!result.ok || !result.task) {
    fail(409, 'INVALID_STATE', '取消任务失败', { task_id: taskId });
  }
  const runningEntry = runningAsrMap(ctx).get(taskId);
  if (runningEntry) runningEntry.cancelRequested = true;
  return { ok: true, outcome: 'cancelled', task: projectVideoTask(result.task!, ctx) };
}

export function readVideoNote(ctx: VideoMcpContext, bodyInput: unknown): ReadNoteResult {
  if (!bodyInput || typeof bodyInput !== 'object' || Array.isArray(bodyInput)) {
    fail(400, 'INVALID_ARGUMENT', '请求体必须是 JSON 对象');
  }
  const body = bodyInput as Record<string, unknown>;
  onlyKeys(body, ['rel_path', 'offset', 'limit']);
  if (typeof body.rel_path !== 'string' || !body.rel_path) {
    fail(400, 'INVALID_NOTE_PATH', 'rel_path 必须是非空字符串');
  }
  const relPath = body.rel_path;
  if (body.offset !== undefined && typeof body.offset !== 'number') {
    fail(400, 'INVALID_ARGUMENT', 'offset 必须是数字');
  }
  if (body.limit !== undefined && typeof body.limit !== 'number') {
    fail(400, 'INVALID_ARGUMENT', 'limit 必须是数字');
  }
  const offset = body.offset === undefined ? 0 : body.offset;
  if (!Number.isInteger(offset) || offset < 0)
    fail(400, 'INVALID_ARGUMENT', 'offset 必须是非负整数');
  const limit = body.limit === undefined ? NOTE_DEFAULT_LIMIT : body.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > NOTE_MAX_LIMIT) {
    fail(400, 'INVALID_ARGUMENT', 'limit 必须是 1-65536 的整数');
  }
  const reader = ctx.notes?.readNote ? ctx.notes : ctx.notesVault;
  if (!reader || typeof reader.readNote !== 'function') {
    fail(503, 'FEATURE_UNAVAILABLE', 'Vault 只读接口尚未就绪');
  }
  const result = reader.readNote({ relPath, offset, limit });
  if (!result.ok) {
    fail(result.status, result.code, result.error);
  }
  return {
    ok: true,
    rel_path: result.relPath,
    markdown: result.markdown,
    bytes: result.bytes,
    sha256: result.sha256,
    offset: result.offset,
    next_offset: result.nextOffset,
    truncated: result.truncated
  };
}

function respondError(error: VideoRouteError): { status: number; body: McpRouteError } {
  const code = error.code;
  const safe = sanitize(error.message, SAFE_ERROR_LIMIT);
  return {
    status: error.status,
    body: {
      ok: false,
      code,
      error: safe,
      ...(error.extra.hint ? { hint: sanitize(error.extra.hint, 512) } : {}),
      ...(error.extra.task_id ? { task_id: error.extra.task_id } : {}),
      ...(error.extra.missing?.length ? { missing: error.extra.missing } : {}),
      ...(error.extra.candidate_task_ids?.length
        ? { candidate_task_ids: error.extra.candidate_task_ids }
        : {})
    }
  };
}

function logRoute(ctx: VideoMcpContext, message: string, data?: object): void {
  ctx.logger?.(message, data);
}

export interface HandleVideoMcpRouteInput {
  req: { method?: string; headers?: Record<string, string | string[] | undefined>; on?: unknown };
  url: URL;
  readBody: (req: unknown, limit: number) => Promise<Buffer>;
}

export async function handleVideoMcpRoute(
  ctx: VideoMcpContext,
  methodRaw: string,
  pathname: string,
  raw: Buffer | null
): Promise<{ status: number; body: Record<string, unknown> } | null> {
  const method = methodRaw.toUpperCase();
  try {
    if (method === 'GET' && pathname === '/api/app/status') {
      const status = await buildVideoMcpStatus({
        appVersion: ctx.appVersion,
        platform: ctx.platform,
        probes: ctx.probes,
        plugins: ctx.plugins,
        capabilities: ctx.resolveCapabilities()
      });
      return { status: 200, body: status as unknown as Record<string, unknown> };
    }
    if (method === 'POST' && pathname === '/api/tasks/start-video') {
      if (!raw) fail(400, 'INVALID_ARGUMENT', '缺少请求体');
      const result = await startVideo(ctx, raw);
      return {
        status: result.outcome === 'started' ? 202 : 200,
        body: result as unknown as Record<string, unknown>
      };
    }
    if (method === 'POST' && pathname === '/api/notes/read') {
      if (!raw) fail(400, 'INVALID_ARGUMENT', '缺少请求体');
      return {
        status: 200,
        body: readVideoNote(ctx, parseBody(raw)) as unknown as Record<string, unknown>
      };
    }
    const match = /^\/api\/tasks\/([^/]+)\/(status|retry|cancel)$/.exec(pathname);
    if (match?.[1] && match[2]) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(match[1]);
      } catch {
        fail(400, 'INVALID_ARGUMENT', 'task id 编码不合法');
      }
      const taskId = taskIdOf(decoded);
      if (match[2] === 'status' && method === 'GET') {
        const task = videoTaskOf(ctx, taskId);
        return { status: 200, body: { ok: true, task: projectVideoTask(task, ctx) } };
      }
      if (match[2] === 'retry' && method === 'POST') {
        if (!raw) fail(400, 'INVALID_ARGUMENT', '缺少请求体');
        const result = await retryVideo(ctx, taskId, raw);
        return {
          status: result.outcome === 'accepted' ? 202 : 200,
          body: result as unknown as Record<string, unknown>
        };
      }
      if (match[2] === 'cancel' && method === 'POST') {
        return {
          status: 200,
          body: (await cancelVideo(ctx, taskId, raw ?? Buffer.from('{}'))) as unknown as Record<
            string,
            unknown
          >
        };
      }
      return null;
    }
    return null;
  } catch (error) {
    if (error instanceof VideoRouteError) {
      if (error.status >= 500)
        logRoute(ctx, 'issue23-route-error', {
          code: error.code,
          message: sanitize(error.message, 240)
        });
      const response = respondError(error);
      return { status: response.status, body: response.body as unknown as Record<string, unknown> };
    }
    logRoute(ctx, 'issue23-route-error', { message: sanitize(error, 240) });
    return {
      status: 500,
      body: { ok: false, code: 'internal_error', error: '内部错误' }
    };
  }
}

export async function executeVideoRoute(
  ctx: VideoMcpContext,
  method: string,
  pathname: string,
  raw: Buffer | null
): Promise<{ status: number; body: Record<string, unknown> } | null> {
  return handleVideoMcpRoute(ctx, method, pathname, raw);
}
