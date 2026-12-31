import { isDistillContentPresetId } from '../shared/distillPolicy';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CreateTaskRecordInput, TaskStoreLike } from './contracts';
import { recordDistilledCredentialInDb } from '../entities/desk/service';
import type { TranscriptSegment } from '../entities/transcript/segment';
import type {
  DistillTask,
  DistillTaskKind,
  DistillTaskStatus,
  SceneSensitivity,
  TaskPreviewPhase,
  TaskPreviewSourceMode,
  TaskPreviewState,
  TaskSamplingSummary,
  UpdateDistillTaskInput,
  VideoStorageMode,
  WebDistillDetectionMode
} from '../shared/tasks';
import type {
  CreatePrepareBatchInput,
  CreatePrepareBatchItemInput,
  PrepareBatchItemRecord,
  PrepareBatchItemRoute,
  PrepareBatchItemStatus,
  PrepareBatchRecord,
  PrepareBatchStatus,
  PrepareQueueReconcileResult,
  UpdatePrepareBatchItemInput
} from '../shared/types';

type Row = Record<string, unknown>;

export type TaskAudioChunkStatus = 'pending' | 'ok' | 'failed';

export interface TaskAudioChunkRecord {
  id: string;
  taskId: string;
  cardId: string;
  chunkIndex: number;
  chunkSeq: number | null;
  /** Durable capture/backfill session that produced this chunk (P0-3). */
  captureSessionId: string;
  audioRelPath: string;
  startSec: number | null;
  endSec: number | null;
  playbackRate: number;
  asrProvider: string | null;
  status: TaskAudioChunkStatus;
  segments: TranscriptSegment[];
  error: string | null;
  /** Origin of this chunk: `web-auto-capture` | `local-video-split`. */
  source: string;
  /** Optional nullable leaf-split ASR progress checkpoint JSON (reserved for Stage 1B). */
  asrPartsJson?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RecordAudioChunkInput {
  id?: string;
  taskId: string;
  cardId: string;
  chunkIndex?: number;
  chunkSeq?: number | null;
  captureSessionId?: string;
  audioRelPath?: string;
  startSec?: number | null;
  endSec?: number | null;
  playbackRate?: number;
  asrProvider?: string | null;
  status?: TaskAudioChunkStatus;
  segments?: TranscriptSegment[];
  error?: string | null;
  source?: string;
  asrPartsJson?: string | null;
}

export interface UpdateAudioChunkInput {
  cardId?: string;
  chunkIndex?: number;
  audioRelPath?: string;
  startSec?: number | null;
  endSec?: number | null;
  playbackRate?: number;
  asrProvider?: string | null;
  status?: TaskAudioChunkStatus;
  segments?: TranscriptSegment[];
  error?: string | null;
  source?: string;
  asrPartsJson?: string | null;
}

export interface CreateTaskRecordExtendedInput extends CreateTaskRecordInput {
  contentProfile?: DistillTask['contentProfile'];
  contentUseAdvanced?: boolean;
  detectionMode?: WebDistillDetectionMode;
  sensitivity?: SceneSensitivity;
  intervalSeconds?: number;
  mediaKey?: string | null;
  audioRecordedSeconds?: number | null;
  source?: string;
  sessionId?: string;
  hasAudio?: boolean;
  captureAudio?: boolean;
  cardIds?: string[];
  audioCardIds?: string[];
  replacedFrames?: number;
  maxFrames?: number | null;
  samplingStats?: TaskSamplingSummary | null;
  videoStorage?: VideoStorageMode;
  vaultVideoRelPath?: string | null;
  vaultVideoSha256?: string | null;
  vaultVideoBytes?: number | null;
  sourceOriginalPath?: string | null;
  projectId?: string | null;
  projectRemovedAt?: string | null;
  archivedAt?: string | null;
  interruptedAt?: string | null;
  preview?: TaskPreviewState | null;
  asrErrorStatsJson?: string | null;
}

export interface ExtendedTaskAudioChunkStoreLike extends TaskAudioChunkStoreLike {
  listAudioChunksByCardId(cardId: string): TaskAudioChunkRecord[];
  findAudioChunkByCard(taskId: string, cardId: string): TaskAudioChunkRecord | null;
  runInTransaction<T>(fn: () => T): T;
}

function stringArrayOrEmpty(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function parseStringArrayJson(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    return stringArrayOrEmpty(JSON.parse(raw));
  } catch {
    return [];
  }
}

/**
 * Persistent task → audio chunk ownership (N02 / A05 / A09). Backed by the
 * shared `studydesk.db` so offline ASR retries can be scoped to exactly the
 * chunks authorized by a task and can target individual failed segments.
 */
export interface TaskAudioChunkStoreLike {
  recordAudioChunk(input: RecordAudioChunkInput): TaskAudioChunkRecord;
  getAudioChunk(id: string): TaskAudioChunkRecord | null;
  findAudioChunkBySeq(
    taskId: string,
    chunkSeq: number,
    captureSessionId?: string
  ): TaskAudioChunkRecord | null;
  listAudioChunks(
    taskId: string,
    filter?: { statuses?: TaskAudioChunkStatus[] }
  ): TaskAudioChunkRecord[];
  countAudioChunks(taskId: string, statuses?: TaskAudioChunkStatus[]): number;
  updateAudioChunk(id: string, patch: UpdateAudioChunkInput): TaskAudioChunkRecord | null;
  listAudioChunksByCardId?(cardId: string): TaskAudioChunkRecord[];
  findAudioChunkByCard?(taskId: string, cardId: string): TaskAudioChunkRecord | null;
  claimCardTaskIdInTransaction?(cardId: string, taskId: string): boolean;
  runInTransaction?<T>(fn: () => T): T;
}

/** Duck-typed access to the audio-chunk methods without widening frozen contracts. */
export function taskAudioChunkStoreOf(
  tasks: TaskStoreLike | null | undefined
): TaskAudioChunkStoreLike | null {
  if (!tasks || typeof tasks !== 'object') return null;
  const candidate = tasks as unknown as Partial<TaskAudioChunkStoreLike>;
  if (
    typeof candidate.recordAudioChunk === 'function' &&
    typeof candidate.getAudioChunk === 'function' &&
    typeof candidate.findAudioChunkBySeq === 'function' &&
    typeof candidate.listAudioChunks === 'function' &&
    typeof candidate.countAudioChunks === 'function' &&
    typeof candidate.updateAudioChunk === 'function'
  ) {
    return candidate as TaskAudioChunkStoreLike;
  }
  return null;
}

function normalizeAudioChunkStatus(
  value: unknown,
  fallback: TaskAudioChunkStatus = 'pending'
): TaskAudioChunkStatus {
  return value === 'pending' || value === 'ok' || value === 'failed' ? value : fallback;
}

function parseSegmentsJson(raw: unknown): TranscriptSegment[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (entry): entry is { time?: unknown; text?: unknown } =>
          Boolean(entry) && typeof entry === 'object'
      )
      .map((entry) => ({ ...(entry as Record<string, unknown>) }) as unknown as TranscriptSegment);
  } catch {
    return [];
  }
}

function rowToAudioChunk(row: Row): TaskAudioChunkRecord {
  const playbackRate = Number(row.playback_rate);
  return {
    id: String(row.id ?? ''),
    taskId: String(row.task_id ?? ''),
    cardId: String(row.card_id ?? ''),
    chunkIndex: countOrZero(row.chunk_index),
    chunkSeq: numberOrNull(row.chunk_seq),
    captureSessionId: String(row.capture_session_id ?? ''),
    audioRelPath: String(row.audio_rel_path ?? ''),
    startSec: numberOrNull(row.start_sec),
    endSec: numberOrNull(row.end_sec),
    playbackRate: Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1,
    asrProvider: stringOrNull(row.asr_provider),
    status: normalizeAudioChunkStatus(row.status),
    segments: parseSegmentsJson(row.segments_json),
    error: stringOrNull(row.error),
    source: String(row.source ?? ''),
    asrPartsJson: stringOrNull(row.asr_parts_json),
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? '')
  };
}

const TASK_KINDS: readonly DistillTaskKind[] = ['manual_notes', 'web_distill', 'local_video'];
const TASK_STATUSES: readonly DistillTaskStatus[] = [
  'queued',
  'preparing',
  'ready_for_agent',
  'distilled',
  'failed',
  'cancelled'
];
const PREPARE_BATCH_STATUSES: readonly PrepareBatchStatus[] = [
  'running',
  'paused',
  'completed',
  'canceled'
];
const PREPARE_ITEM_ROUTES: readonly PrepareBatchItemRoute[] = ['auto', 'download', 'web'];
const PREPARE_ITEM_STATUSES: readonly PrepareBatchItemStatus[] = [
  'queued',
  'downloading',
  'recording',
  'transcribing',
  'done',
  'paused',
  'needs_action',
  'failed',
  'skipped',
  'canceled'
];

function normalizePrepareBatchStatus(
  value: unknown,
  fallback: PrepareBatchStatus = 'paused'
): PrepareBatchStatus {
  return PREPARE_BATCH_STATUSES.includes(value as PrepareBatchStatus)
    ? (value as PrepareBatchStatus)
    : fallback;
}

function normalizePrepareItemRoute(
  value: unknown,
  fallback: PrepareBatchItemRoute = 'auto'
): PrepareBatchItemRoute {
  return PREPARE_ITEM_ROUTES.includes(value as PrepareBatchItemRoute)
    ? (value as PrepareBatchItemRoute)
    : fallback;
}

function normalizePrepareItemStatus(
  value: unknown,
  fallback: PrepareBatchItemStatus = 'queued'
): PrepareBatchItemStatus {
  return PREPARE_ITEM_STATUSES.includes(value as PrepareBatchItemStatus)
    ? (value as PrepareBatchItemStatus)
    : fallback;
}

function rowToPrepareBatch(row: Row): PrepareBatchRecord {
  return {
    id: String(row.id ?? ''),
    title: String(row.title ?? ''),
    status: normalizePrepareBatchStatus(row.status),
    totalCount: countOrZero(row.total_count),
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? '')
  };
}

function rowToPrepareBatchItem(row: Row): PrepareBatchItemRecord {
  return {
    id: String(row.id ?? ''),
    batchId: String(row.batch_id ?? ''),
    sortOrder: countOrZero(row.sort_order),
    deskItemId: stringOrNull(row.desk_item_id),
    taskId: stringOrNull(row.task_id),
    sourceUrl: String(row.source_url ?? ''),
    canonicalKey: String(row.canonical_key ?? ''),
    title: String(row.title ?? ''),
    platformKey: String(row.platform_key ?? 'generic') || 'generic',
    route: normalizePrepareItemRoute(row.route),
    status: normalizePrepareItemStatus(row.status),
    reasonCode: stringOrNull(row.reason_code),
    reasonText: stringOrNull(row.reason_text),
    attempt: countOrZero(row.attempt),
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? '')
  };
}

function normalizeKind(value: unknown): DistillTaskKind {
  return TASK_KINDS.includes(value as DistillTaskKind)
    ? (value as DistillTaskKind)
    : 'manual_notes';
}

function normalizeStatus(value: unknown, fallback: DistillTaskStatus): DistillTaskStatus {
  return TASK_STATUSES.includes(value as DistillTaskStatus)
    ? (value as DistillTaskStatus)
    : fallback;
}

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function clampProgress(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, Math.min(100, Math.round(parsed)));
}

function countOrZero(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.floor(parsed);
}

function booleanOrFalse(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') return value === '1' || value.toLowerCase() === 'true';
  return false;
}

function normalizeVideoStorage(
  value: unknown,
  fallback: VideoStorageMode = 'external'
): VideoStorageMode {
  if (value === 'vault-move' || value === 'vault-copy' || value === 'external') return value;
  return fallback;
}

function nonNegativeIntegerOrNull(value: unknown): number | null {
  const parsed = numberOrNull(value);
  if (parsed === null || parsed < 0) return null;
  return Math.floor(parsed);
}

function parseSamplingStatsJson(raw: unknown): TaskSamplingSummary | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const policy =
      obj.policy === 'none' || obj.policy === 'unlimited' || obj.policy === 'bounded'
        ? obj.policy
        : null;
    if (!policy) return null;
    return {
      policy,
      max_frames: countOrZero(obj.max_frames),
      pool_active: obj.pool_active === true,
      replaced_frames: countOrZero(obj.replaced_frames),
      auto_frames: countOrZero(obj.auto_frames),
      manual_frames: countOrZero(obj.manual_frames),
      skipped_duplicates: countOrZero(obj.skipped_duplicates),
      target_video_ms: countOrZero(obj.target_video_ms)
    };
  } catch {
    return null;
  }
}

function serializeSamplingStats(value: TaskSamplingSummary | null | undefined): string | null {
  if (!value) return null;
  return JSON.stringify({
    policy: value.policy,
    max_frames: countOrZero(value.max_frames),
    pool_active: value.pool_active === true,
    replaced_frames: countOrZero(value.replaced_frames),
    auto_frames: countOrZero(value.auto_frames),
    manual_frames: countOrZero(value.manual_frames),
    skipped_duplicates: countOrZero(value.skipped_duplicates),
    target_video_ms: countOrZero(value.target_video_ms)
  });
}

const PREVIEW_PHASES: readonly TaskPreviewPhase[] = [
  'sampling',
  'draining_preview',
  'awaiting_strategy',
  'continuing'
];
const PREVIEW_SOURCE_MODES: readonly TaskPreviewSourceMode[] = [
  'auto_capture',
  'download_url',
  'local_video'
];

function parsePreviewJson(raw: unknown): TaskPreviewState | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const phase = PREVIEW_PHASES.includes(obj.phase as TaskPreviewPhase)
      ? (obj.phase as TaskPreviewPhase)
      : null;
    const sourceMode = PREVIEW_SOURCE_MODES.includes(obj.sourceMode as TaskPreviewSourceMode)
      ? (obj.sourceMode as TaskPreviewSourceMode)
      : null;
    const targetSeconds = numberOrNull(obj.targetSeconds);
    if (!phase || !sourceMode || targetSeconds === null || targetSeconds < 0) return null;
    const capturedSeconds = numberOrNull(obj.capturedSeconds);
    const updatedAt =
      typeof obj.updatedAt === 'string' && obj.updatedAt.trim() ? obj.updatedAt.trim() : '';
    const state: TaskPreviewState = {
      phase,
      targetSeconds,
      ...(capturedSeconds !== null && capturedSeconds >= 0 ? { capturedSeconds } : {}),
      sourceMode,
      ...(obj.stagedSourcePath === null || typeof obj.stagedSourcePath === 'string'
        ? { stagedSourcePath: obj.stagedSourcePath }
        : {}),
      ...(obj.sourceRef === null || typeof obj.sourceRef === 'string'
        ? { sourceRef: obj.sourceRef }
        : {}),
      frameCount: countOrZero(obj.frameCount),
      transcriptReady: obj.transcriptReady === true,
      ...(obj.transcriptError === null || typeof obj.transcriptError === 'string'
        ? { transcriptError: obj.transcriptError }
        : {}),
      updatedAt
    };
    return state;
  } catch {
    return null;
  }
}

function serializePreviewState(value: TaskPreviewState | null | undefined): string | null {
  if (!value) return null;
  const phase = PREVIEW_PHASES.includes(value.phase) ? value.phase : null;
  const sourceMode = PREVIEW_SOURCE_MODES.includes(value.sourceMode) ? value.sourceMode : null;
  if (!phase || !sourceMode) return null;
  const targetSeconds =
    typeof value.targetSeconds === 'number' && Number.isFinite(value.targetSeconds)
      ? Math.max(0, value.targetSeconds)
      : 0;
  const capturedSeconds =
    typeof value.capturedSeconds === 'number' && Number.isFinite(value.capturedSeconds)
      ? Math.max(0, value.capturedSeconds)
      : undefined;
  return JSON.stringify({
    phase,
    targetSeconds,
    ...(capturedSeconds !== undefined ? { capturedSeconds } : {}),
    sourceMode,
    ...(value.stagedSourcePath !== undefined ? { stagedSourcePath: value.stagedSourcePath } : {}),
    ...(value.sourceRef !== undefined ? { sourceRef: value.sourceRef } : {}),
    frameCount: countOrZero(value.frameCount),
    transcriptReady: value.transcriptReady === true,
    ...(value.transcriptError !== undefined ? { transcriptError: value.transcriptError } : {}),
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : ''
  });
}

function rowToTask(row: Row): DistillTask {
  const mediaKey = stringOrNull(row.media_key);
  const preview = parsePreviewJson(row.preview_json);
  return {
    id: String(row.id ?? ''),
    packId: stringOrNull(row.pack_id),
    kind: normalizeKind(row.kind),
    status: normalizeStatus(row.status, 'queued'),
    title: String(row.title ?? ''),
    subject: String(row.subject ?? ''),
    course: String(row.course ?? ''),
    lesson: String(row.lesson ?? ''),
    sourceUrl: String(row.source_url ?? ''),
    localPath: stringOrNull(row.local_path),
    day: String(row.day ?? ''),
    progress: clampProgress(row.progress, 0),
    progressLabel: String(row.progress_label ?? ''),
    frameCount: countOrZero(row.frame_count),
    segmentCount: countOrZero(row.segment_count),
    durationSeconds: numberOrNull(row.duration_seconds),
    coverageNote: String(row.coverage_note ?? ''),
    asrMode: row.asr_mode === 'offline' ? 'offline' : 'realtime',
    pendingAudioChunks: countOrZero(row.pending_audio_chunks),
    failedAudioChunks: countOrZero(row.failed_audio_chunks),
    asrProvider: stringOrNull(row.asr_provider) ?? undefined,
    audioChunkCount: countOrZero(row.audio_chunk_count),
    audioRecordedSeconds: numberOrNull(row.audio_recorded_seconds),
    source: stringOrNull(row.source) ?? undefined,
    sessionId: stringOrNull(row.session_id) ?? undefined,
    hasAudio:
      row.has_audio === null || row.has_audio === undefined
        ? undefined
        : booleanOrFalse(row.has_audio),
    captureAudio:
      row.capture_audio === null || row.capture_audio === undefined
        ? undefined
        : booleanOrFalse(row.capture_audio),
    cardIds: parseStringArrayJson(row.card_ids_json),
    audioCardIds: parseStringArrayJson(row.audio_card_ids_json),
    frameLimitReached: booleanOrFalse(row.frame_limit_reached),
    replacedFrames: countOrZero(row.replaced_frames),
    maxFrames: nonNegativeIntegerOrNull(row.max_frames),
    samplingStats: parseSamplingStatsJson(row.sampling_stats_json),
    ...(mediaKey ? { mediaKey } : {}),
    aiDraftPath: stringOrNull(row.ai_draft_path),
    aiDraftModel: stringOrNull(row.ai_draft_model),
    aiDraftAt: stringOrNull(row.ai_draft_at),
    videoStorage: normalizeVideoStorage(row.video_storage),
    vaultVideoRelPath: stringOrNull(row.vault_video_rel_path),
    vaultVideoSha256: stringOrNull(row.vault_video_sha256),
    vaultVideoBytes: nonNegativeIntegerOrNull(row.vault_video_bytes),
    sourceOriginalPath: stringOrNull(row.source_original_path),
    draftGenerationSeq: countOrZero(row.draft_generation_seq),
    projectId: stringOrNull(row.project_id),
    projectRemovedAt: stringOrNull(row.project_removed_at),
    archivedAt: stringOrNull(row.archived_at),
    interruptedAt: stringOrNull(row.interrupted_at),
    error: stringOrNull(row.error),
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
    ...(isDistillContentPresetId(row.content_profile)
      ? { contentProfile: row.content_profile }
      : {}),
    ...(row.content_use_advanced === null || row.content_use_advanced === undefined
      ? {}
      : { contentUseAdvanced: booleanOrFalse(row.content_use_advanced) }),
    ...(row.detection_mode === 'scene' ||
    row.detection_mode === 'hybrid' ||
    row.detection_mode === 'interval'
      ? { detectionMode: row.detection_mode }
      : {}),
    ...(row.sensitivity === 'low' || row.sensitivity === 'medium' || row.sensitivity === 'high'
      ? { sensitivity: row.sensitivity }
      : {}),
    ...(typeof row.interval_seconds === 'number' &&
    Number.isFinite(row.interval_seconds) &&
    row.interval_seconds > 0
      ? { intervalSeconds: row.interval_seconds }
      : {}),
    ...(preview ? { preview } : {}),
    ...(stringOrNull(row.asr_error_stats_json)
      ? { asrErrorStatsJson: stringOrNull(row.asr_error_stats_json) }
      : {})
  };
}

export interface TaskStoreOptions {
  onDistilled?: (task: DistillTask) => void;
  dbPath: string;
  now?: () => Date;
  readOnly?: boolean;
}

/**
 * Unified pending-distill task queue stored in the shared `studydesk.db`
 * (SQLite WAL). `init()` is idempotent so every plugin/connection can call it
 * freely without racing table creation.
 */
export class TaskStore implements TaskStoreLike {
  readonly dbPath: string;
  private readonly now: () => Date;
  private readonly readOnly: boolean;
  private readonly onDistilled?: (task: DistillTask) => void;
  private db: DatabaseSync | null = null;

  constructor(options: TaskStoreOptions | string) {
    const config = typeof options === 'string' ? { dbPath: options } : options;
    this.dbPath = config.dbPath === ':memory:' ? ':memory:' : path.resolve(config.dbPath);
    this.now = config.now ?? (() => new Date());
    this.readOnly = config.readOnly === true;
    this.onDistilled = config.onDistilled;
  }

  init(): void {
    if (this.db) return;
    if (this.readOnly) {
      const db = new DatabaseSync(this.dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 2000');
      this.db = db;
      return;
    }
    if (this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }
    const db = new DatabaseSync(this.dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS distill_tasks (
        id TEXT PRIMARY KEY,
        pack_id TEXT,
        content_profile TEXT,
        content_use_advanced INTEGER,
        detection_mode TEXT,
        sensitivity TEXT,
        interval_seconds REAL,
        kind TEXT NOT NULL DEFAULT 'manual_notes',
        status TEXT NOT NULL DEFAULT 'queued',
        title TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL DEFAULT '',
        course TEXT NOT NULL DEFAULT '',
        lesson TEXT NOT NULL DEFAULT '',
        source_url TEXT NOT NULL DEFAULT '',
        local_path TEXT,
        day TEXT NOT NULL DEFAULT '',
        progress INTEGER NOT NULL DEFAULT 0,
        progress_label TEXT NOT NULL DEFAULT '',
        frame_count INTEGER NOT NULL DEFAULT 0,
        segment_count INTEGER NOT NULL DEFAULT 0,
        duration_seconds REAL,
        coverage_note TEXT NOT NULL DEFAULT '',
        asr_mode TEXT NOT NULL DEFAULT 'realtime',
        pending_audio_chunks INTEGER NOT NULL DEFAULT 0,
        failed_audio_chunks INTEGER NOT NULL DEFAULT 0,
        asr_provider TEXT,
        audio_chunk_count INTEGER NOT NULL DEFAULT 0,
        audio_recorded_seconds REAL,
        source TEXT,
        session_id TEXT,
        has_audio INTEGER,
        capture_audio INTEGER,
        card_ids_json TEXT NOT NULL DEFAULT '[]',
        audio_card_ids_json TEXT NOT NULL DEFAULT '[]',
        frame_limit_reached INTEGER NOT NULL DEFAULT 0,
        replaced_frames INTEGER NOT NULL DEFAULT 0,
        max_frames INTEGER,
        sampling_stats_json TEXT,
        media_key TEXT,
        ai_draft_path TEXT,
        ai_draft_model TEXT,
        ai_draft_at TEXT,
        video_storage TEXT NOT NULL DEFAULT 'external',
        vault_video_rel_path TEXT,
        vault_video_sha256 TEXT,
        vault_video_bytes INTEGER,
        source_original_path TEXT,
        draft_generation_seq INTEGER NOT NULL DEFAULT 0,
        project_id TEXT,
        project_removed_at TEXT,
        archived_at TEXT,
        interrupted_at TEXT,
        preview_json TEXT,
        asr_error_stats_json TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_distill_tasks_status_updated
        ON distill_tasks (status, updated_at);
      CREATE INDEX IF NOT EXISTS idx_distill_tasks_kind_status
        ON distill_tasks (kind, status);
      CREATE INDEX IF NOT EXISTS idx_distill_tasks_day
        ON distill_tasks (day);
      CREATE INDEX IF NOT EXISTS idx_distill_tasks_pack
        ON distill_tasks (pack_id);
      CREATE TABLE IF NOT EXISTS task_audio_chunks (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        card_id TEXT NOT NULL DEFAULT '',
        chunk_index INTEGER NOT NULL DEFAULT 0,
        chunk_seq INTEGER,
        capture_session_id TEXT NOT NULL DEFAULT '',
        audio_rel_path TEXT NOT NULL DEFAULT '',
        start_sec REAL,
        end_sec REAL,
        playback_rate REAL NOT NULL DEFAULT 1,
        asr_provider TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        segments_json TEXT NOT NULL DEFAULT '[]',
        error TEXT,
        source TEXT NOT NULL DEFAULT '',
        asr_parts_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_task_audio_chunks_task_status
        ON task_audio_chunks (task_id, status);
      CREATE INDEX IF NOT EXISTS idx_task_audio_chunks_task_seq
        ON task_audio_chunks (task_id, chunk_seq);
      CREATE TABLE IF NOT EXISTS prepare_batches (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'paused',
        total_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_prepare_batches_status_updated
        ON prepare_batches (status, updated_at);
      CREATE TABLE IF NOT EXISTS prepare_batch_items (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        desk_item_id TEXT,
        task_id TEXT,
        source_url TEXT NOT NULL DEFAULT '',
        canonical_key TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        platform_key TEXT NOT NULL DEFAULT 'generic',
        route TEXT NOT NULL DEFAULT 'auto',
        status TEXT NOT NULL DEFAULT 'queued',
        reason_code TEXT,
        reason_text TEXT,
        attempt INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_prepare_batch_items_batch_sort
        ON prepare_batch_items (batch_id, sort_order, created_at);
      CREATE INDEX IF NOT EXISTS idx_prepare_batch_items_status
        ON prepare_batch_items (status);
    `);
    const columns = new Set(
      (db.prepare('PRAGMA table_info(distill_tasks)').all() as Row[]).map((row) => String(row.name))
    );
    const extraColumns: Array<[string, string]> = [
      ['content_profile', 'TEXT'],
      ['content_use_advanced', 'INTEGER'],
      ['detection_mode', 'TEXT'],
      ['sensitivity', 'TEXT'],
      ['interval_seconds', 'REAL'],
      ['asr_mode', "TEXT NOT NULL DEFAULT 'realtime'"],
      ['pending_audio_chunks', 'INTEGER NOT NULL DEFAULT 0'],
      ['failed_audio_chunks', 'INTEGER NOT NULL DEFAULT 0'],
      ['asr_provider', 'TEXT'],
      ['audio_chunk_count', 'INTEGER NOT NULL DEFAULT 0'],
      ['audio_recorded_seconds', 'REAL'],
      ['source', 'TEXT'],
      ['session_id', 'TEXT'],
      ['has_audio', 'INTEGER'],
      ['capture_audio', 'INTEGER'],
      ['card_ids_json', "TEXT NOT NULL DEFAULT '[]'"],
      ['audio_card_ids_json', "TEXT NOT NULL DEFAULT '[]'"],
      ['frame_limit_reached', 'INTEGER NOT NULL DEFAULT 0'],
      ['replaced_frames', 'INTEGER NOT NULL DEFAULT 0'],
      ['max_frames', 'INTEGER'],
      ['sampling_stats_json', 'TEXT'],
      ['media_key', 'TEXT'],
      ['ai_draft_path', 'TEXT'],
      ['ai_draft_model', 'TEXT'],
      ['ai_draft_at', 'TEXT'],
      ['video_storage', "TEXT NOT NULL DEFAULT 'external'"],
      ['vault_video_rel_path', 'TEXT'],
      ['vault_video_sha256', 'TEXT'],
      ['vault_video_bytes', 'INTEGER'],
      ['source_original_path', 'TEXT'],
      ['draft_generation_seq', 'INTEGER NOT NULL DEFAULT 0'],
      ['project_id', 'TEXT'],
      ['project_removed_at', 'TEXT'],
      ['archived_at', 'TEXT'],
      ['interrupted_at', 'TEXT'],
      ['preview_json', 'TEXT'],
      ['asr_error_stats_json', 'TEXT']
    ];
    for (const [name, type] of extraColumns) {
      if (!columns.has(name)) db.exec(`ALTER TABLE distill_tasks ADD COLUMN ${name} ${type}`);
    }
    const chunkColumns = new Set(
      (db.prepare('PRAGMA table_info(task_audio_chunks)').all() as Row[]).map((row) =>
        String(row.name)
      )
    );
    if (!chunkColumns.has('capture_session_id')) {
      db.exec(
        "ALTER TABLE task_audio_chunks ADD COLUMN capture_session_id TEXT NOT NULL DEFAULT ''"
      );
    }
    if (!chunkColumns.has('asr_parts_json')) {
      db.exec('ALTER TABLE task_audio_chunks ADD COLUMN asr_parts_json TEXT');
    }
    // P0-3: chunkSeq is only unique inside one capture session. Legacy rows keep
    // `capture_session_id = ''`, so their original (task_id, chunk_seq) dedupe is preserved.
    db.exec(`
      DROP INDEX IF EXISTS idx_task_audio_chunks_task_seq_unique;
      CREATE INDEX IF NOT EXISTS idx_task_audio_chunks_task_session_seq
        ON task_audio_chunks (task_id, capture_session_id, chunk_seq);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_task_audio_chunks_task_session_seq_unique
        ON task_audio_chunks (task_id, capture_session_id, chunk_seq) WHERE chunk_seq IS NOT NULL;
    `);
    this.db = db;
  }

  close(): void {
    try {
      this.db?.close();
    } catch {
      // ignore
    }
    this.db = null;
  }

  private database(): DatabaseSync {
    if (!this.db) this.init();
    if (!this.db) throw new Error('task store is not initialized');
    return this.db;
  }

  createTask(input: CreateTaskRecordExtendedInput): DistillTask {
    const stamp = this.now().toISOString();
    const id =
      typeof input.id === 'string' && input.id.trim()
        ? input.id.trim()
        : `task_${crypto.randomBytes(8).toString('hex')}`;
    const task: DistillTask = {
      id,
      packId: stringOrNull(input.packId),
      kind: normalizeKind(input.kind),
      status: normalizeStatus(input.status, 'queued'),
      title: typeof input.title === 'string' ? input.title : '',
      subject: typeof input.subject === 'string' ? input.subject : '',
      course: typeof input.course === 'string' ? input.course : '',
      lesson: typeof input.lesson === 'string' ? input.lesson : '',
      sourceUrl: typeof input.sourceUrl === 'string' ? input.sourceUrl : '',
      localPath: stringOrNull(input.localPath),
      day: typeof input.day === 'string' ? input.day : '',
      progress: clampProgress(input.progress, 0),
      progressLabel: typeof input.progressLabel === 'string' ? input.progressLabel : '',
      frameCount: countOrZero(input.frameCount),
      segmentCount: countOrZero(input.segmentCount),
      durationSeconds: numberOrNull(input.durationSeconds),
      coverageNote: typeof input.coverageNote === 'string' ? input.coverageNote : '',
      asrMode: input.asrMode === 'offline' ? 'offline' : 'realtime',
      pendingAudioChunks: countOrZero(input.pendingAudioChunks),
      failedAudioChunks: countOrZero(input.failedAudioChunks),
      asrProvider: stringOrNull(input.asrProvider) ?? undefined,
      audioChunkCount: countOrZero(input.audioChunkCount),
      audioRecordedSeconds: numberOrNull(input.audioRecordedSeconds),
      source: stringOrNull(input.source) ?? undefined,
      sessionId: stringOrNull(input.sessionId) ?? undefined,
      hasAudio: input.hasAudio === undefined ? undefined : input.hasAudio === true,
      captureAudio:
        input.captureAudio === undefined ? undefined : input.captureAudio === true,
      cardIds: stringArrayOrEmpty(input.cardIds),
      audioCardIds: stringArrayOrEmpty(input.audioCardIds),
      frameLimitReached: input.frameLimitReached === true,
      replacedFrames: countOrZero(input.replacedFrames),
      maxFrames:
        input.maxFrames === undefined ? null : nonNegativeIntegerOrNull(input.maxFrames),
      samplingStats: input.samplingStats ?? null,
      ...(stringOrNull(input.mediaKey) ? { mediaKey: stringOrNull(input.mediaKey) } : {}),
      aiDraftPath: stringOrNull(input.aiDraftPath),
      aiDraftModel: stringOrNull(input.aiDraftModel),
      aiDraftAt: stringOrNull(input.aiDraftAt),
      videoStorage: normalizeVideoStorage(input.videoStorage),
      vaultVideoRelPath: stringOrNull(input.vaultVideoRelPath),
      vaultVideoSha256: stringOrNull(input.vaultVideoSha256),
      vaultVideoBytes: nonNegativeIntegerOrNull(input.vaultVideoBytes),
      sourceOriginalPath: stringOrNull(input.sourceOriginalPath),
      draftGenerationSeq: countOrZero(input.draftGenerationSeq),
      projectId: stringOrNull(input.projectId),
      projectRemovedAt: stringOrNull(input.projectRemovedAt),
      archivedAt: stringOrNull(input.archivedAt),
      interruptedAt: stringOrNull(input.interruptedAt),
      error: stringOrNull(input.error),
      createdAt: stamp,
      updatedAt: stamp,
      ...(isDistillContentPresetId(input.contentProfile)
        ? { contentProfile: input.contentProfile }
        : {}),
      ...(typeof input.contentUseAdvanced === 'boolean'
        ? { contentUseAdvanced: input.contentUseAdvanced }
        : {}),
      ...(input.detectionMode === 'scene' ||
      input.detectionMode === 'hybrid' ||
      input.detectionMode === 'interval'
        ? { detectionMode: input.detectionMode }
        : {}),
      ...(input.sensitivity === 'low' ||
      input.sensitivity === 'medium' ||
      input.sensitivity === 'high'
        ? { sensitivity: input.sensitivity }
        : {}),
      ...(typeof input.intervalSeconds === 'number' &&
      Number.isFinite(input.intervalSeconds) &&
      input.intervalSeconds > 0
        ? { intervalSeconds: input.intervalSeconds }
        : {}),
      ...(input.preview ? { preview: input.preview } : {}),
      ...(stringOrNull(input.asrErrorStatsJson)
        ? { asrErrorStatsJson: stringOrNull(input.asrErrorStatsJson) }
        : {})
    };
    this.database()
      .prepare(
        `INSERT INTO distill_tasks (
           id, pack_id, kind, status, title, subject, course, lesson, source_url, local_path, day,
           progress, progress_label, frame_count, segment_count, duration_seconds, coverage_note,
           asr_mode, pending_audio_chunks, failed_audio_chunks, asr_provider, audio_chunk_count,
           audio_recorded_seconds, source, session_id, has_audio, capture_audio, card_ids_json, audio_card_ids_json,
           frame_limit_reached, replaced_frames, max_frames, sampling_stats_json, ai_draft_path, ai_draft_model, ai_draft_at, video_storage,
           vault_video_rel_path, vault_video_sha256, vault_video_bytes, source_original_path,
           draft_generation_seq, error, created_at, updated_at, content_profile,
           content_use_advanced, detection_mode, sensitivity, interval_seconds, media_key,
           project_id, project_removed_at, archived_at, interrupted_at, preview_json, asr_error_stats_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        task.id,
        task.packId,
        task.kind,
        task.status,
        task.title,
        task.subject,
        task.course,
        task.lesson,
        task.sourceUrl,
        task.localPath,
        task.day,
        task.progress,
        task.progressLabel,
        task.frameCount,
        task.segmentCount,
        task.durationSeconds,
        task.coverageNote,
        task.asrMode ?? 'realtime',
        task.pendingAudioChunks ?? 0,
        task.failedAudioChunks ?? 0,
        task.asrProvider ?? null,
        task.audioChunkCount ?? 0,
        task.audioRecordedSeconds ?? null,
        task.source ?? null,
        task.sessionId ?? null,
        task.hasAudio === undefined ? null : task.hasAudio ? 1 : 0,
        task.captureAudio === undefined ? null : task.captureAudio ? 1 : 0,
        JSON.stringify(task.cardIds ?? []),
        JSON.stringify(task.audioCardIds ?? []),
        task.frameLimitReached === true ? 1 : 0,
        task.replacedFrames ?? 0,
        task.maxFrames ?? null,
        serializeSamplingStats(task.samplingStats),
        task.aiDraftPath ?? null,
        task.aiDraftModel ?? null,
        task.aiDraftAt ?? null,
        task.videoStorage ?? 'external',
        task.vaultVideoRelPath ?? null,
        task.vaultVideoSha256 ?? null,
        task.vaultVideoBytes ?? null,
        task.sourceOriginalPath ?? null,
        task.draftGenerationSeq ?? 0,
        task.error,
        task.createdAt,
        task.updatedAt,
        task.contentProfile ?? null,
        task.contentUseAdvanced === undefined ? null : task.contentUseAdvanced ? 1 : 0,
        task.detectionMode ?? null,
        task.sensitivity ?? null,
        task.intervalSeconds ?? null,
        task.mediaKey ?? null,
        task.projectId,
        task.projectRemovedAt ?? null,
        task.archivedAt,
        task.interruptedAt ?? null,
        serializePreviewState(task.preview),
        task.asrErrorStatsJson ?? null
      );
    return this.getTask(task.id) ?? task;
  }

  getTask(id: string): DistillTask | null {
    if (!id) return null;
    const row = this.database().prepare('SELECT * FROM distill_tasks WHERE id = ?').get(id) as
      Row | undefined;
    return row ? rowToTask(row) : null;
  }

  listTasks(filter?: { status?: DistillTaskStatus; kind?: DistillTaskKind }): DistillTask[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter?.kind) {
      clauses.push('kind = ?');
      params.push(filter.kind);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.database()
      .prepare(`SELECT * FROM distill_tasks ${where} ORDER BY created_at DESC, rowid DESC`)
      .all(...params) as Row[];
    return rows.map(rowToTask);
  }

  updateTask(input: UpdateDistillTaskInput): DistillTask | null {
    const existing = this.getTask(input.id);
    if (!existing) return null;
    if (input.expectedPackId !== undefined && input.expectedPackId !== existing.packId) {
      return null;
    }
    const has = <K extends keyof UpdateDistillTaskInput>(key: K): boolean =>
      input[key] !== undefined;
    const nextPackId = has('packId') ? stringOrNull(input.packId) : existing.packId;
    const packChanged = nextPackId !== existing.packId;
    const existingSeq = existing.draftGenerationSeq ?? 0;
    const nextGenerationSeq = has('draftGenerationSeq')
      ? Math.max(countOrZero(input.draftGenerationSeq), existingSeq + Number(packChanged))
      : packChanged
        ? existingSeq + 1
        : existingSeq;
    const next: DistillTask = {
      ...existing,
      status: has('status') ? normalizeStatus(input.status, existing.status) : existing.status,
      title: typeof input.title === 'string' ? input.title : existing.title,
      subject: typeof input.subject === 'string' ? input.subject : existing.subject,
      course: typeof input.course === 'string' ? input.course : existing.course,
      lesson: typeof input.lesson === 'string' ? input.lesson : existing.lesson,
      sourceUrl: typeof input.sourceUrl === 'string' ? input.sourceUrl : existing.sourceUrl,
      localPath: has('localPath') ? stringOrNull(input.localPath) : existing.localPath,
      packId: nextPackId,
      progress: has('progress')
        ? clampProgress(input.progress, existing.progress)
        : existing.progress,
      progressLabel:
        typeof input.progressLabel === 'string' ? input.progressLabel : existing.progressLabel,
      frameCount: has('frameCount') ? countOrZero(input.frameCount) : existing.frameCount,
      segmentCount: has('segmentCount') ? countOrZero(input.segmentCount) : existing.segmentCount,
      durationSeconds: has('durationSeconds')
        ? numberOrNull(input.durationSeconds)
        : existing.durationSeconds,
      coverageNote:
        typeof input.coverageNote === 'string' ? input.coverageNote : existing.coverageNote,
      asrMode:
        input.asrMode === 'offline' || input.asrMode === 'realtime'
          ? input.asrMode
          : (existing.asrMode ?? 'realtime'),
      pendingAudioChunks: has('pendingAudioChunks')
        ? countOrZero(input.pendingAudioChunks)
        : (existing.pendingAudioChunks ?? 0),
      failedAudioChunks: has('failedAudioChunks')
        ? countOrZero(input.failedAudioChunks)
        : (existing.failedAudioChunks ?? 0),
      asrProvider: has('asrProvider')
        ? (stringOrNull(input.asrProvider) ?? undefined)
        : existing.asrProvider,
      audioChunkCount: has('audioChunkCount')
        ? countOrZero(input.audioChunkCount)
        : (existing.audioChunkCount ?? 0),
      audioRecordedSeconds: has('audioRecordedSeconds')
        ? numberOrNull(input.audioRecordedSeconds)
        : (existing.audioRecordedSeconds ?? null),
      source: has('source') ? (stringOrNull(input.source) ?? undefined) : existing.source,
      sessionId: has('sessionId')
        ? (stringOrNull(input.sessionId) ?? undefined)
        : existing.sessionId,
      hasAudio: has('hasAudio')
        ? input.hasAudio === undefined
          ? undefined
          : input.hasAudio === true
        : existing.hasAudio,
      captureAudio: has('captureAudio')
        ? input.captureAudio === undefined
          ? undefined
          : input.captureAudio === true
        : existing.captureAudio,
      cardIds: has('cardIds') ? stringArrayOrEmpty(input.cardIds) : (existing.cardIds ?? []),
      audioCardIds: has('audioCardIds')
        ? stringArrayOrEmpty(input.audioCardIds)
        : (existing.audioCardIds ?? []),
      frameLimitReached: has('frameLimitReached')
        ? input.frameLimitReached === true
        : (existing.frameLimitReached ?? false),
      replacedFrames: has('replacedFrames')
        ? countOrZero(input.replacedFrames)
        : (existing.replacedFrames ?? 0),
      maxFrames: has('maxFrames')
        ? nonNegativeIntegerOrNull(input.maxFrames)
        : (existing.maxFrames ?? null),
      samplingStats: has('samplingStats')
        ? (input.samplingStats ?? null)
        : (existing.samplingStats ?? null),
      ...(has('mediaKey')
        ? { mediaKey: stringOrNull(input.mediaKey) }
        : existing.mediaKey
          ? { mediaKey: existing.mediaKey }
          : {}),
      aiDraftPath: has('aiDraftPath')
        ? stringOrNull(input.aiDraftPath)
        : nextGenerationSeq === existingSeq
          ? (existing.aiDraftPath ?? null)
          : null,
      aiDraftModel: has('aiDraftModel')
        ? stringOrNull(input.aiDraftModel)
        : nextGenerationSeq === existingSeq
          ? (existing.aiDraftModel ?? null)
          : null,
      aiDraftAt: has('aiDraftAt')
        ? stringOrNull(input.aiDraftAt)
        : nextGenerationSeq === existingSeq
          ? (existing.aiDraftAt ?? null)
          : null,
      videoStorage: has('videoStorage')
        ? normalizeVideoStorage(input.videoStorage, existing.videoStorage ?? 'external')
        : (existing.videoStorage ?? 'external'),
      vaultVideoRelPath: has('vaultVideoRelPath')
        ? stringOrNull(input.vaultVideoRelPath)
        : (existing.vaultVideoRelPath ?? null),
      vaultVideoSha256: has('vaultVideoSha256')
        ? stringOrNull(input.vaultVideoSha256)
        : (existing.vaultVideoSha256 ?? null),
      vaultVideoBytes: has('vaultVideoBytes')
        ? nonNegativeIntegerOrNull(input.vaultVideoBytes)
        : (existing.vaultVideoBytes ?? null),
      sourceOriginalPath: has('sourceOriginalPath')
        ? stringOrNull(input.sourceOriginalPath)
        : (existing.sourceOriginalPath ?? null),
      draftGenerationSeq: nextGenerationSeq,
      projectRemovedAt: has('projectRemovedAt')
        ? stringOrNull(input.projectRemovedAt)
        : (existing.projectRemovedAt ?? null),
      archivedAt: has('archivedAt')
        ? stringOrNull(input.archivedAt)
        : (existing.archivedAt ?? null),
      interruptedAt: has('interruptedAt')
        ? stringOrNull(input.interruptedAt)
        : (existing.interruptedAt ?? null),
      error: has('error') ? stringOrNull(input.error) : existing.error,
      updatedAt: this.now().toISOString(),
      ...(isDistillContentPresetId(input.contentProfile)
        ? { contentProfile: input.contentProfile }
        : existing.contentProfile
          ? { contentProfile: existing.contentProfile }
          : {}),
      ...(has('contentUseAdvanced')
        ? typeof input.contentUseAdvanced === 'boolean'
          ? { contentUseAdvanced: input.contentUseAdvanced }
          : {}
        : existing.contentUseAdvanced !== undefined
          ? { contentUseAdvanced: existing.contentUseAdvanced }
          : {}),
      ...(has('detectionMode')
        ? input.detectionMode === 'scene' ||
          input.detectionMode === 'hybrid' ||
          input.detectionMode === 'interval'
          ? { detectionMode: input.detectionMode }
          : {}
        : existing.detectionMode
          ? { detectionMode: existing.detectionMode }
          : {}),
      ...(has('sensitivity')
        ? input.sensitivity === 'low' ||
          input.sensitivity === 'medium' ||
          input.sensitivity === 'high'
          ? { sensitivity: input.sensitivity }
          : {}
        : existing.sensitivity
          ? { sensitivity: existing.sensitivity }
          : {}),
      ...(has('intervalSeconds')
        ? typeof input.intervalSeconds === 'number' &&
          Number.isFinite(input.intervalSeconds) &&
          input.intervalSeconds > 0
          ? { intervalSeconds: input.intervalSeconds }
          : {}
        : existing.intervalSeconds !== undefined
          ? { intervalSeconds: existing.intervalSeconds }
          : {}),
      ...(has('preview')
        ? input.preview
          ? { preview: input.preview }
          : { preview: null }
        : existing.preview
          ? { preview: existing.preview }
          : {}),
      ...(has('asrErrorStatsJson')
        ? { asrErrorStatsJson: stringOrNull(input.asrErrorStatsJson) }
        : existing.asrErrorStatsJson
          ? { asrErrorStatsJson: existing.asrErrorStatsJson }
          : {})
    };
    const persist = (): DistillTask => {
      this.database()
        .prepare(
          `UPDATE distill_tasks SET
           status = ?, title = ?, subject = ?, course = ?, lesson = ?, source_url = ?, local_path = ?,
           pack_id = ?, progress = ?, progress_label = ?, frame_count = ?, segment_count = ?,
           duration_seconds = ?, coverage_note = ?, asr_mode = ?, pending_audio_chunks = ?,
           failed_audio_chunks = ?, asr_provider = ?, audio_chunk_count = ?,
           audio_recorded_seconds = ?, source = ?, session_id = ?, has_audio = ?, capture_audio = ?,
           card_ids_json = ?, audio_card_ids_json = ?, frame_limit_reached = ?, replaced_frames = ?, max_frames = ?, sampling_stats_json = ?, ai_draft_path = ?,
           ai_draft_model = ?, ai_draft_at = ?, video_storage = ?, vault_video_rel_path = ?,
           vault_video_sha256 = ?, vault_video_bytes = ?, source_original_path = ?,
           draft_generation_seq = ?, interrupted_at = ?, error = ?, updated_at = ?,
           content_profile = ?, content_use_advanced = ?, detection_mode = ?, sensitivity = ?, interval_seconds = ?,
           media_key = ?, project_removed_at = ?, archived_at = ?, preview_json = ?, asr_error_stats_json = ?
         WHERE id = ?`
        )
        .run(
          next.status,
          next.title,
          next.subject,
          next.course,
          next.lesson,
          next.sourceUrl,
          next.localPath,
          next.packId,
          next.progress,
          next.progressLabel,
          next.frameCount,
          next.segmentCount,
          next.durationSeconds,
          next.coverageNote,
          next.asrMode ?? 'realtime',
          next.pendingAudioChunks ?? 0,
          next.failedAudioChunks ?? 0,
          next.asrProvider ?? null,
          next.audioChunkCount ?? 0,
          next.audioRecordedSeconds ?? null,
          next.source ?? null,
          next.sessionId ?? null,
          next.hasAudio === undefined ? null : next.hasAudio ? 1 : 0,
          next.captureAudio === undefined ? null : next.captureAudio ? 1 : 0,
          JSON.stringify(next.cardIds ?? []),
          JSON.stringify(next.audioCardIds ?? []),
          next.frameLimitReached === true ? 1 : 0,
          next.replacedFrames ?? 0,
          next.maxFrames ?? null,
          serializeSamplingStats(next.samplingStats),
          next.aiDraftPath ?? null,
          next.aiDraftModel ?? null,
          next.aiDraftAt ?? null,
          next.videoStorage ?? 'external',
          next.vaultVideoRelPath ?? null,
          next.vaultVideoSha256 ?? null,
          next.vaultVideoBytes ?? null,
          next.sourceOriginalPath ?? null,
          next.draftGenerationSeq ?? 0,
          next.interruptedAt ?? null,
          next.error,
          next.updatedAt,
          next.contentProfile ?? null,
          next.contentUseAdvanced === undefined ? null : next.contentUseAdvanced ? 1 : 0,
          next.detectionMode ?? null,
          next.sensitivity ?? null,
          next.intervalSeconds ?? null,
          next.mediaKey ?? null,
          next.projectRemovedAt ?? null,
          next.archivedAt ?? null,
          serializePreviewState(next.preview),
          next.asrErrorStatsJson ?? null,
          next.id
        );
      return this.getTask(next.id) ?? next;
    };
    if (next.status === 'distilled') {
      // Red line: persist the distilled credential atomically before/as the
      // task is marked complete so physical deletion can never unseal a source.
      const result = this.runInTransaction(() => {
        recordDistilledCredentialInDb(
          this.database(),
          {
            taskId: next.id,
            packId: next.packId,
            noteRelPath: null,
            distilledAt: next.updatedAt
          },
          this.now
        );
        return persist();
      });
      if (existing.status !== 'distilled') this.onDistilled?.(result);
      return result;
    }
    return persist();
  }

  /** Atomically reserves the next draft generation sequence for (taskId, packId). */
  claimDraftGenerationSeq(taskId: string, expectedPackId: string | null): number | null {
    const result = this.database()
      .prepare(
        `UPDATE distill_tasks
         SET draft_generation_seq = COALESCE(draft_generation_seq, 0) + 1,
             ai_draft_path = NULL, ai_draft_model = NULL, ai_draft_at = NULL, updated_at = ?
         WHERE id = ? AND status IN ('ready_for_agent', 'failed')
           AND ((pack_id IS NULL AND ? IS NULL) OR pack_id = ?)`
      )
      .run(this.now().toISOString(), taskId, expectedPackId, expectedPackId);
    if (Number(result.changes) !== 1) return null;
    return this.getTask(taskId)?.draftGenerationSeq ?? null;
  }

  /** Atomically advances latest draft metadata only if packId and generation seq still match. */
  updateDraftPointerIfCurrent(input: {
    id: string;
    expectedPackId: string | null;
    expectedGenerationSeq: number;
    aiDraftPath: string;
    aiDraftModel: string | null;
    aiDraftAt: string;
  }): boolean {
    const result = this.database()
      .prepare(
        `UPDATE distill_tasks
         SET ai_draft_path = ?, ai_draft_model = ?, ai_draft_at = ?, updated_at = ?
         WHERE id = ? AND COALESCE(draft_generation_seq, 0) = ?
           AND status IN ('ready_for_agent', 'failed')
           AND ((pack_id IS NULL AND ? IS NULL) OR pack_id = ?)`
      )
      .run(
        input.aiDraftPath,
        input.aiDraftModel,
        input.aiDraftAt,
        this.now().toISOString(),
        input.id,
        input.expectedGenerationSeq,
        input.expectedPackId,
        input.expectedPackId
      );
    return Number(result.changes) === 1;
  }

  findTasksByPackId(packId: string): DistillTask[] {
    if (!packId) return [];
    const rows = this.database()
      .prepare('SELECT * FROM distill_tasks WHERE pack_id = ? ORDER BY created_at DESC, rowid DESC')
      .all(packId) as Row[];
    return rows.map(rowToTask);
  }

  /**
   * Records a finished-note publish as a persistent distilled credential
   * before the task is later marked complete (or deleted). Keeps the
   * publish success and the desk red line in one SQLite transaction.
   */
  recordPublishedDistillNote(input: {
    taskId: string;
    noteRelPath: string;
    packId?: string | null;
  }): boolean {
    const taskId = typeof input?.taskId === 'string' ? input.taskId.trim() : '';
    const noteRelPath = typeof input?.noteRelPath === 'string' ? input.noteRelPath.trim() : '';
    if (!taskId || !noteRelPath) return false;
    const task = this.getTask(taskId);
    if (!task) return false;
    try {
      const db = this.database();
      const result = this.runInTransaction(() =>
        recordDistilledCredentialInDb(
          db,
          {
            taskId,
            packId: input.packId ?? task.packId,
            noteRelPath,
            distilledAt: this.now().toISOString()
          },
          this.now
        )
      );
      return result.ok === true;
    } catch {
      return false;
    }
  }

  /**
   * Atomically marks a batch of verified tasks as `distilled` and records all
   * desk credentials inside ONE SQLite transaction. Any null update, failed
   * credential write, or thrown error rolls back the entire batch.
   */
  completeDistillTasksBatch(input: {
    items: Array<{
      taskId: string;
      expectedPackId?: string | null;
      noteRelPath: string;
      partialAsrRescued?: boolean;
      coverageNote?: string;
    }>;
    progressLabel?: string;
  }):
    | {
        ok: true;
        tasks: DistillTask[];
        results: Array<{
          taskId: string;
          packId: string | null;
          status: DistillTask['status'];
          alreadyDistilled: boolean;
          notePath: string;
        }>;
      }
    | { ok: false; error: string } {
    if (!Array.isArray(input.items) || input.items.length === 0) {
      return { ok: false, error: '批量结单缺少目标任务' };
    }
    const label = input.progressLabel?.trim() || '已蒸馏并写回成品笔记';
    try {
      const db = this.database();
      return this.runInTransaction(() => {
        const nowIso = this.now().toISOString();
        const tasks: DistillTask[] = [];
        const results: Array<{
          taskId: string;
          packId: string | null;
          status: DistillTask['status'];
          alreadyDistilled: boolean;
          notePath: string;
        }> = [];
        for (const item of input.items) {
          const taskId = typeof item.taskId === 'string' ? item.taskId.trim() : '';
          const noteRelPath = typeof item.noteRelPath === 'string' ? item.noteRelPath.trim() : '';
          if (!taskId || !noteRelPath) {
            throw new Error('批量结单参数不完整（缺少 taskId 或 noteRelPath）');
          }
          const existing = this.getTask(taskId);
          if (!existing) {
            throw new Error(`任务不存在：${taskId}`);
          }
          if (item.expectedPackId !== undefined && existing.packId !== item.expectedPackId) {
            throw new Error(`任务 ${taskId} packId 已变化，请重试`);
          }
          const alreadyDistilled = existing.status === 'distilled';
          const canRescueFailed =
            existing.status === 'failed' && item.partialAsrRescued === true;
          if (!alreadyDistilled && existing.status !== 'ready_for_agent' && !canRescueFailed) {
            throw new Error(`任务 ${taskId} 状态已变化（当前为 ${existing.status}），无法结单`);
          }
          const nextTask = alreadyDistilled
            ? existing
            : this.updateTask({
                id: taskId,
                expectedPackId: existing.packId,
                status: 'distilled',
                progress: 100,
                progressLabel: label,
                ...(canRescueFailed
                  ? {
                      error: null,
                      ...(item.coverageNote !== undefined ? { coverageNote: item.coverageNote } : {})
                    }
                  : {})
              });
          if (!nextTask) {
            throw new Error(`更新任务 ${taskId} 状态失败`);
          }
          const credential = recordDistilledCredentialInDb(
            db,
            {
              taskId,
              packId: nextTask.packId,
              noteRelPath,
              distilledAt: nowIso
            },
            this.now
          );
          if (!credential || credential.ok !== true) {
            throw new Error(
              `写入任务 ${taskId} 案头凭据失败：${
                credential && !credential.ok ? credential.error : '未知错误'
              }`
            );
          }
          tasks.push(nextTask);
          results.push({
            taskId,
            packId: nextTask.packId ?? null,
            status: nextTask.status,
            alreadyDistilled,
            notePath: noteRelPath
          });
        }
        return { ok: true as const, tasks, results };
      });
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }

  /**
   * Assigns a batch of tasks to an existing active StudyDesk project (or
   * clears their project with `null`) inside one SQLite transaction.
   * Throws when a non-null project id is missing or archived so callers can
   * surface an honest error without partially updating the batch.
   */
  assignTasksProject(taskIds: string[], projectId: string | null): number {
    const ids = stringArrayOrEmpty(taskIds);
    const nextProjectId = stringOrNull(projectId);
    const now = this.now().toISOString();
    const db = this.database();
    return this.runInTransaction(() => {
      if (nextProjectId) {
        const table = db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'study_projects'"
          )
          .get() as Row | undefined;
        if (!table) throw new Error('项目不存在或已归档');
        const project = db
          .prepare('SELECT id, archived_at FROM study_projects WHERE id = ?')
          .get(nextProjectId) as Row | undefined;
        if (!project || stringOrNull(project.archived_at)) {
          throw new Error('项目不存在或已归档');
        }
      }
      if (ids.length === 0) return 0;
      const placeholders = ids.map(() => '?').join(', ');
      const result = db
        .prepare(
          `UPDATE distill_tasks
           SET project_id = ?, project_removed_at = ?, updated_at = ?
           WHERE id IN (${placeholders})`
        )
        .run(nextProjectId, nextProjectId ? null : now, now, ...ids);
      return Number(result.changes);
    });
  }

  /**
   * Archives (`nowIso()`) or restores (`null`) a batch of tasks in one
   * transaction. Only the task rows are touched: frames, audio chunks, and
   * source media files are never deleted.
   */
  setTasksArchived(taskIds: string[], archived: boolean): number {
    const ids = stringArrayOrEmpty(taskIds);
    if (ids.length === 0) return 0;
    const stamp = this.now().toISOString();
    const db = this.database();
    return this.runInTransaction(() => {
      const placeholders = ids.map(() => '?').join(', ');
      const result = db
        .prepare(
          `UPDATE distill_tasks SET archived_at = ?, updated_at = ? WHERE id IN (${placeholders})`
        )
        .run(archived ? stamp : null, stamp, ...ids);
      return Number(result.changes);
    });
  }

  deleteTask(id: string): boolean {
    if (!id) return false;
    const existing = this.getTask(id);
    if (!existing) return false;
    const db = this.database();
    return this.runInTransaction(() => {
      // Red line: capture the source identity in the same transaction before
      // the physical DELETE so the task row can never take the credential with it.
      recordDistilledCredentialInDb(
        db,
        {
          taskId: id,
          packId: existing.packId,
          noteRelPath: null,
          distilledAt: existing.status === 'distilled' ? existing.updatedAt : null
        },
        this.now
      );
      const result = db.prepare('DELETE FROM distill_tasks WHERE id = ?').run(id);
      try {
        db.prepare('DELETE FROM task_audio_chunks WHERE task_id = ?').run(id);
      } catch {
        // Best-effort cascade: orphan rows are harmless for task-scoped queries.
      }
      return Number(result.changes) > 0;
    });
  }

  /**
   * Counts other distill tasks that still reference the same Vault-hosted video.
   * Used before any explicit, user-confirmed trash of a shared hosted asset.
   */
  countTasksReferencingVaultVideo(vaultVideoRelPath: string, excludeTaskId?: string): number {
    const relPath = typeof vaultVideoRelPath === 'string' ? vaultVideoRelPath.trim() : '';
    if (!relPath) return 0;
    const exclude = typeof excludeTaskId === 'string' ? excludeTaskId.trim() : '';
    const row = (
      exclude
        ? this.database()
            .prepare(
              'SELECT COUNT(*) AS n FROM distill_tasks WHERE vault_video_rel_path = ? AND id <> ?'
            )
            .get(relPath, exclude)
        : this.database()
            .prepare('SELECT COUNT(*) AS n FROM distill_tasks WHERE vault_video_rel_path = ?')
            .get(relPath)
    ) as Row | undefined;
    return row ? Number(row.n) || 0 : 0;
  }

  recordAudioChunk(input: RecordAudioChunkInput): TaskAudioChunkRecord {
    const taskId = typeof input.taskId === 'string' ? input.taskId.trim() : '';
    if (!taskId) throw new Error('taskId 不能为空');
    const chunkSeq =
      typeof input.chunkSeq === 'number' && Number.isFinite(input.chunkSeq)
        ? Math.trunc(input.chunkSeq)
        : null;
    const captureSessionId =
      typeof input.captureSessionId === 'string' ? input.captureSessionId.trim() : '';
    if (chunkSeq !== null) {
      const existing = this.findAudioChunkBySeq(taskId, chunkSeq, captureSessionId);
      if (existing) {
        return (
          this.updateAudioChunk(existing.id, {
            cardId: input.cardId,
            chunkIndex: input.chunkIndex,
            audioRelPath: input.audioRelPath,
            startSec: input.startSec,
            endSec: input.endSec,
            playbackRate: input.playbackRate,
            asrProvider: input.asrProvider,
            status: input.status,
            segments: input.segments,
            error: input.error,
            source: input.source
          }) ?? existing
        );
      }
    }
    const stamp = this.now().toISOString();
    const id =
      typeof input.id === 'string' && input.id.trim()
        ? input.id.trim()
        : `tac_${crypto.randomBytes(8).toString('hex')}`;
    const playbackRateRaw = Number(input.playbackRate);
    const record: TaskAudioChunkRecord = {
      id,
      taskId,
      cardId: typeof input.cardId === 'string' ? input.cardId : '',
      chunkIndex: countOrZero(input.chunkIndex),
      chunkSeq,
      captureSessionId,
      audioRelPath: typeof input.audioRelPath === 'string' ? input.audioRelPath : '',
      startSec: numberOrNull(input.startSec),
      endSec: numberOrNull(input.endSec),
      playbackRate: Number.isFinite(playbackRateRaw) && playbackRateRaw > 0 ? playbackRateRaw : 1,
      asrProvider: stringOrNull(input.asrProvider),
      status: normalizeAudioChunkStatus(input.status),
      segments: Array.isArray(input.segments)
        ? input.segments.map((segment) => ({ ...segment }))
        : [],
      error: stringOrNull(input.error),
      source: typeof input.source === 'string' ? input.source : '',
      asrPartsJson: stringOrNull(input.asrPartsJson),
      createdAt: stamp,
      updatedAt: stamp
    };
    this.database()
      .prepare(
        `INSERT INTO task_audio_chunks (
           id, task_id, card_id, chunk_index, chunk_seq, capture_session_id, audio_rel_path,
           start_sec, end_sec, playback_rate, asr_provider, status, segments_json, error, source,
           asr_parts_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.taskId,
        record.cardId,
        record.chunkIndex,
        record.chunkSeq,
        record.captureSessionId,
        record.audioRelPath,
        record.startSec,
        record.endSec,
        record.playbackRate,
        record.asrProvider,
        record.status,
        JSON.stringify(record.segments),
        record.error,
        record.source,
        record.asrPartsJson ?? null,
        record.createdAt,
        record.updatedAt
      );
    return this.getAudioChunk(record.id) ?? record;
  }

  getAudioChunk(id: string): TaskAudioChunkRecord | null {
    if (!id) return null;
    const row = this.database().prepare('SELECT * FROM task_audio_chunks WHERE id = ?').get(id) as
      Row | undefined;
    return row ? rowToAudioChunk(row) : null;
  }

  findAudioChunkBySeq(
    taskId: string,
    chunkSeq: number,
    captureSessionId?: string
  ): TaskAudioChunkRecord | null {
    if (!taskId || !Number.isFinite(chunkSeq)) return null;
    const sessionId = typeof captureSessionId === 'string' ? captureSessionId.trim() : '';
    const row = this.database()
      .prepare(
        'SELECT * FROM task_audio_chunks WHERE task_id = ? AND capture_session_id = ? AND chunk_seq = ? LIMIT 1'
      )
      .get(taskId, sessionId, Math.trunc(chunkSeq)) as Row | undefined;
    return row ? rowToAudioChunk(row) : null;
  }

  listAudioChunks(
    taskId: string,
    filter?: { statuses?: TaskAudioChunkStatus[] }
  ): TaskAudioChunkRecord[] {
    if (!taskId) return [];
    const statuses = (filter?.statuses ?? []).filter(
      (status): status is TaskAudioChunkStatus =>
        status === 'pending' || status === 'ok' || status === 'failed'
    );
    const rows =
      statuses.length > 0
        ? (this.database()
            .prepare(
              `SELECT * FROM task_audio_chunks WHERE task_id = ? AND status IN (${statuses
                .map(() => '?')
                .join(', ')}) ORDER BY chunk_index ASC, created_at ASC, rowid ASC`
            )
            .all(taskId, ...statuses) as Row[])
        : (this.database()
            .prepare(
              'SELECT * FROM task_audio_chunks WHERE task_id = ? ORDER BY chunk_index ASC, created_at ASC, rowid ASC'
            )
            .all(taskId) as Row[]);
    return rows.map(rowToAudioChunk);
  }

  listAudioChunksByCardId(cardId: string): TaskAudioChunkRecord[] {
    if (!cardId) return [];
    const rows = this.database()
      .prepare(
        'SELECT * FROM task_audio_chunks WHERE card_id = ? ORDER BY chunk_index ASC, created_at ASC, rowid ASC'
      )
      .all(cardId) as Row[];
    return rows.map(rowToAudioChunk);
  }

  findAudioChunkByCard(taskId: string, cardId: string): TaskAudioChunkRecord | null {
    if (!taskId || !cardId) return null;
    const row = this.database()
      .prepare(
        'SELECT * FROM task_audio_chunks WHERE task_id = ? AND card_id = ? ORDER BY chunk_index ASC, rowid ASC LIMIT 1'
      )
      .get(taskId, cardId) as Row | undefined;
    return row ? rowToAudioChunk(row) : null;
  }

  private transactionDepth = 0;

  runInTransaction<T>(fn: () => T): T {
    const db = this.database();
    if (this.transactionDepth > 0) {
      this.transactionDepth += 1;
      try {
        return fn();
      } finally {
        this.transactionDepth -= 1;
      }
    }
    db.exec('BEGIN IMMEDIATE');
    this.transactionDepth = 1;
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback errors
      }
      throw error;
    } finally {
      this.transactionDepth = 0;
    }
  }

  /**
   * Atomically inserts a `supplemental_frame` visual card and updates the
   * owning task's `frame_count` (plus `card_ids_json` and optional `pack_id`)
   * inside one SQLite transaction on the shared `studydesk.db` connection.
   *
   * Supplemental frames are deliberately excluded from the automatic eviction
   * pool (`capture_source = 'supplemental_frame'`, `auto_frame_meta = NULL`)
   * and carry no manual training feedback tag (`user_frame_value = NULL`).
   */
  insertSupplementalCardAndIncrementTask(input: {
    taskId: string;
    packId?: string | null;
    expectedMediaKey?: string | null;
    card: {
      id: string;
      day: string;
      created: string;
      course: string;
      courseUrl: string;
      anchor: string;
      anchorSeconds: number;
      image: string;
      width: number;
      height: number;
      note: string;
      durationSeconds: number | null;
    };
  }): { ok: true; cardId: string; frameCount: number; packId: string | null } | { ok: false; code: string; error: string } {
    const db = this.database();
    return this.runInTransaction(() => {
      const existing = this.getTask(input.taskId);
      if (!existing) {
        return { ok: false, code: 'TASK_NOT_FOUND', error: `任务不存在：${input.taskId}` };
      }
      if (existing.kind !== 'web_distill' && existing.kind !== 'local_video') {
        return {
          ok: false,
          code: 'INVALID_TASK_KIND',
          error: '仅支持向视频蒸馏任务（web_distill / local_video）追加补帧'
        };
      }
      if (existing.status === 'distilled') {
        return { ok: false, code: 'ALREADY_DISTILLED', error: '任务已成稿，禁止继续补帧' };
      }
      if (existing.status === 'cancelled') {
        return { ok: false, code: 'TASK_CANCELLED', error: '任务已取消，禁止继续补帧' };
      }
      if (existing.preview?.phase === 'awaiting_strategy') {
        return { ok: false, code: 'AWAITING_STRATEGY', error: '预采样等待态禁止直接补帧' };
      }
      if (existing.preview) {
        return { ok: false, code: 'TASK_BUSY', error: '预采样任务尚未进入正式采集态' };
      }
      const expectedMediaKey =
        typeof input.expectedMediaKey === 'string' ? input.expectedMediaKey.trim() : '';
      // Astra Final P2-1: unconditionally require a non-empty matching media key
      // for local_video supplemental frame transactions (no optional bypass flag).
      if (existing.kind === 'local_video') {
        const taskMediaKey = typeof existing.mediaKey === 'string' ? existing.mediaKey.trim() : '';
        if (!taskMediaKey || !expectedMediaKey || expectedMediaKey !== taskMediaKey) {
          return {
            ok: false,
            code: 'MEDIA_MISMATCH',
            error: '无法证明当前网页视频与本地视频任务同源（缺少非空且匹配的来源键），事务已拒绝写入'
          };
        }
      } else if (existing.mediaKey) {
        if (input.expectedMediaKey !== undefined && expectedMediaKey !== existing.mediaKey) {
          return {
            ok: false,
            code: 'MEDIA_MISMATCH',
            error: '补帧来源 mediaKey 与目标任务不一致，事务已拒绝写入'
          };
        }
      }
      const cardsTable = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cards'")
        .get();
      if (!cardsTable) {
        return { ok: false, code: 'STORE_UNAVAILABLE', error: 'cards 表尚未初始化' };
      }
      const cardCols = new Set(
        (db.prepare('PRAGMA table_info(cards)').all() as Row[]).map((row) => String(row.name))
      );
      const colNames: string[] = [
        'id',
        'day',
        'created',
        'source',
        'track',
        'course',
        'course_url',
        'anchor',
        'anchor_seconds',
        'image',
        'audio',
        'captions',
        'transcript',
        'width',
        'height',
        'note',
        'duration_seconds',
        'archived',
        'audio_only',
        'has_image',
        'capture_source',
        'task_id'
      ];
      const colValues: Array<string | number | null> = [
        input.card.id,
        input.card.day,
        input.card.created,
        'webview',
        'distill',
        input.card.course,
        input.card.courseUrl,
        input.card.anchor,
        input.card.anchorSeconds,
        input.card.image,
        null,
        '[]',
        '[]',
        input.card.width,
        input.card.height,
        input.card.note,
        numberOrNull(input.card.durationSeconds),
        0,
        0,
        1,
        'supplemental_frame',
        existing.id
      ];
      if (cardCols.has('auto_frame_meta')) {
        colNames.push('auto_frame_meta');
        colValues.push(null);
      }
      if (cardCols.has('user_frame_value')) {
        colNames.push('user_frame_value');
        colValues.push(null);
      }
      db.prepare(
        `INSERT INTO cards (${colNames.join(', ')}) VALUES (${colNames.map(() => '?').join(', ')})`
      ).run(...colValues);

      const countRow = db
        .prepare(
          'SELECT COUNT(*) AS n FROM cards WHERE task_id = ? AND COALESCE(has_image, 1) = 1 AND COALESCE(audio_only, 0) = 0'
        )
        .get(existing.id) as Row | undefined;
      const counted = countRow ? Number(countRow.n) || 0 : 0;
      const frameCount = Math.max(existing.frameCount + 1, counted);
      const nextCardIds = stringArrayOrEmpty([...(existing.cardIds ?? []), input.card.id]);
      const nextPackId = existing.packId ?? stringOrNull(input.packId);
      const stamp = this.now().toISOString();
      db.prepare(
        `UPDATE distill_tasks
         SET frame_count = ?, card_ids_json = ?, pack_id = ?, updated_at = ?
         WHERE id = ?`
      ).run(frameCount, JSON.stringify(nextCardIds), nextPackId, stamp, existing.id);
      return { ok: true, cardId: input.card.id, frameCount, packId: nextPackId };
    });
  }

  /**
   * Atomically claims a card for `taskId` via this TaskStore connection so it
   * can participate in `runInTransaction()` (cards + tasks + chunks share the
   * same SQLite file). Cards owned by another task are never stolen.
   */
  claimCardTaskIdInTransaction(cardId: string, taskId: string): boolean {
    const id = typeof cardId === 'string' ? cardId.trim() : '';
    const owner = typeof taskId === 'string' ? taskId.trim() : '';
    if (!id || !owner) return false;
    try {
      const result = this.database()
        .prepare(
          "UPDATE cards SET task_id = ? WHERE id = ? AND (task_id IS NULL OR TRIM(task_id) = '' OR task_id = ?)"
        )
        .run(owner, id, owner);
      return Number(result.changes) > 0;
    } catch {
      return false;
    }
  }

  /**
   * Astra R2 P1-10: deletes all `task_audio_chunks` rows belonging to a specific
   * `(taskId, cardId)` pair when that frame/card is removed from the task.
   */
  deleteAudioChunksByCardId(taskId: string, cardId: string): number {
    const owner = typeof taskId === 'string' ? taskId.trim() : '';
    const cid = typeof cardId === 'string' ? cardId.trim() : '';
    if (!owner || !cid) return 0;
    const result = this.database()
      .prepare('DELETE FROM task_audio_chunks WHERE task_id = ? AND card_id = ?')
      .run(owner, cid);
    return Number(result.changes) || 0;
  }

  /**
   * Recomputes task audio counters from `task_audio_chunks` (+ optional card
   * transcripts) after asynchronous extension transcription settles or after
   * frame deletion.
   * - Astra R2 B1: ignores historical conflicting rows whose live card belongs
   *   to a different task.
   * - Astra R2 P1-2: recorded audio duration strictly uses wall-clock seconds
   *   from cards when available (never inflated by 2x/1.5x video timeline span).
   */
  refreshTaskAudioStats(
    taskId: string,
    extra: {
      segmentCount?: number;
      audioRecordedSeconds?: number | null;
      hasAudio?: boolean;
      clearWhenEmpty?: boolean;
    } = {}
  ): DistillTask | null {
    const existing = this.getTask(taskId);
    if (!existing) return null;
    const rawRows = this.listAudioChunks(taskId);
    const chunkCardIds = new Set(rawRows.map((row) => row.cardId).filter(Boolean));
    let segmentCount = extra.segmentCount;
    let cardsHaveAudio = false;
    const foreignCardIds = new Set<string>();
    const existingCardIds = new Set<string>();
    const cardDurationById = new Map<string, number>();
    let hasCardsTable = false;
    try {
      const tableCheck = this.database()
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cards'")
        .get();
      hasCardsTable = Boolean(tableCheck);
      const records =
        hasCardsTable && chunkCardIds.size
          ? (this.database()
              .prepare(
                `SELECT * FROM cards WHERE id IN (${Array.from(chunkCardIds)
                  .map(() => '?')
                  .join(', ')})`
              )
              .all(...Array.from(chunkCardIds)) as Row[])
          : [];
      const ownedRecords: Row[] = [];
      for (const row of records) {
        const cid = typeof row.id === 'string' ? row.id.trim() : '';
        if (cid) existingCardIds.add(cid);
        const owner = typeof row.task_id === 'string' ? row.task_id.trim() : '';
        if (owner && owner !== taskId) {
          if (cid) foreignCardIds.add(cid);
          continue;
        }
        ownedRecords.push(row);
        if (typeof row.audio === 'string' && row.audio.trim()) cardsHaveAudio = true;
        const duration = numberOrNull(row.audio_duration_seconds);
        if (cid && duration !== null && duration > 0) {
          cardDurationById.set(cid, duration);
        }
      }
      if (segmentCount === undefined && chunkCardIds.size > 0) {
        let total = 0;
        for (const row of ownedRecords) {
          try {
            const parsed = JSON.parse(String(row.transcript ?? '[]')) as unknown;
            if (Array.isArray(parsed)) total += parsed.length;
          } catch {
            // ignore malformed transcript JSON
          }
        }
        segmentCount = total;
      }
    } catch {
      // Lightweight stores without a `cards` table still get chunk-derived stats.
    }
    // Astra R3 B1 / P1-10: exclude foreign-owned chunk rows AND stale rows
    // pointing at deleted cards (while keeping cardless standalone chunks and
    // local-video-split chunks intact).
    const rows = rawRows.filter((row) => {
      if (!row.cardId) return true;
      if (foreignCardIds.has(row.cardId)) return false;
      if (hasCardsTable && row.source !== 'local-video-split' && !existingCardIds.has(row.cardId)) {
        return false;
      }
      return true;
    });
    // Astra R3 P1-2: group rows by cardId so each card prefers its own persisted
    // wall-clock `audioDurationSeconds` (never maxed against 2x video span), and
    // cards WITHOUT persisted wall-clock duration fall back individually to their
    // own deduplicated rate-adjusted chunk spans (so mixed records never drop).
    const rowsByGroup = new Map<string, TaskAudioChunkRecord[]>();
    for (const row of rows) {
      const key = row.cardId ? `card:${row.cardId}` : `row:${row.id}`;
      const list = rowsByGroup.get(key) ?? [];
      list.push(row);
      rowsByGroup.set(key, list);
    }
    const sumDeduplicatedRateAdjusted = (groupRows: TaskAudioChunkRecord[]): number => {
      const spans: Array<{ start: number; end: number; rate: number }> = [];
      for (const row of groupRows) {
        if (
          typeof row.startSec === 'number' &&
          typeof row.endSec === 'number' &&
          Number.isFinite(row.startSec) &&
          Number.isFinite(row.endSec) &&
          row.endSec > row.startSec
        ) {
          const rate =
            typeof row.playbackRate === 'number' &&
            Number.isFinite(row.playbackRate) &&
            row.playbackRate > 0
              ? row.playbackRate
              : 1;
          spans.push({ start: row.startSec, end: row.endSec, rate });
        }
      }
      if (spans.length === 0) return 0;
      spans.sort((a, b) => a.start - b.start || a.end - b.end);
      let total = 0;
      let cursorEnd = spans[0]!.start;
      for (const span of spans) {
        const effectiveStart = Math.max(span.start, cursorEnd);
        if (span.end > effectiveStart) {
          total += (span.end - effectiveStart) / span.rate;
          cursorEnd = span.end;
        }
      }
      return total;
    };
    let groupedWallSeconds = 0;
    const countedCardIds = new Set<string>();
    for (const [key, groupRows] of rowsByGroup) {
      if (key.startsWith('card:')) {
        const cid = key.slice('card:'.length);
        countedCardIds.add(cid);
        const wall = cardDurationById.get(cid);
        if (wall !== undefined && wall > 0) {
          groupedWallSeconds += wall;
        } else {
          groupedWallSeconds += sumDeduplicatedRateAdjusted(groupRows);
        }
      } else {
        groupedWallSeconds += sumDeduplicatedRateAdjusted(groupRows);
      }
    }
    for (const [cid, wall] of cardDurationById) {
      if (!countedCardIds.has(cid) && wall > 0) groupedWallSeconds += wall;
    }
    const extraSeconds =
      typeof extra.audioRecordedSeconds === 'number' &&
      Number.isFinite(extra.audioRecordedSeconds) &&
      extra.audioRecordedSeconds > 0
        ? extra.audioRecordedSeconds
        : 0;
    const recordedSeconds = groupedWallSeconds > 0 ? groupedWallSeconds : extraSeconds;
    const hasAudio =
      extra.hasAudio !== undefined
        ? extra.hasAudio
        : extra.clearWhenEmpty
          ? rows.length > 0 || cardsHaveAudio || recordedSeconds > 0
          : existing.hasAudio === true || rows.length > 0 || cardsHaveAudio || recordedSeconds > 0;
    return this.updateTask({
      id: taskId,
      ...(rows.length > 0 || extra.clearWhenEmpty ? { audioChunkCount: rows.length } : {}),
      pendingAudioChunks: rows.filter((row) => row.status === 'pending').length,
      failedAudioChunks: rows.filter((row) => row.status === 'failed').length,
      ...(segmentCount !== undefined ? { segmentCount } : {}),
      ...(recordedSeconds > 0
        ? { audioRecordedSeconds: Math.round(recordedSeconds * 100) / 100 }
        : extra.audioRecordedSeconds !== undefined
          ? { audioRecordedSeconds: extra.audioRecordedSeconds }
          : extra.clearWhenEmpty
            ? { audioRecordedSeconds: null }
            : {}),
      hasAudio
    });
  }

  countAudioChunks(taskId: string, statuses?: TaskAudioChunkStatus[]): number {
    if (!taskId) return 0;
    if (!statuses || statuses.length === 0) {
      const row = this.database()
        .prepare('SELECT COUNT(*) AS n FROM task_audio_chunks WHERE task_id = ?')
        .get(taskId) as Row | undefined;
      return row ? Number(row.n) || 0 : 0;
    }
    const placeholders = statuses.map(() => '?').join(', ');
    const row = this.database()
      .prepare(
        `SELECT COUNT(*) AS n FROM task_audio_chunks WHERE task_id = ? AND status IN (${placeholders})`
      )
      .get(taskId, ...statuses) as Row | undefined;
    return row ? Number(row.n) || 0 : 0;
  }

  updateAudioChunk(id: string, patch: UpdateAudioChunkInput): TaskAudioChunkRecord | null {
    const existing = this.getAudioChunk(id);
    if (!existing) return null;
    const has = <K extends keyof UpdateAudioChunkInput>(key: K): boolean =>
      patch[key] !== undefined;
    const playbackRateRaw = has('playbackRate')
      ? Number(patch.playbackRate)
      : existing.playbackRate;
    const next: TaskAudioChunkRecord = {
      ...existing,
      cardId: typeof patch.cardId === 'string' ? patch.cardId : existing.cardId,
      chunkIndex: has('chunkIndex') ? countOrZero(patch.chunkIndex) : existing.chunkIndex,
      audioRelPath:
        typeof patch.audioRelPath === 'string' ? patch.audioRelPath : existing.audioRelPath,
      startSec: has('startSec') ? numberOrNull(patch.startSec) : existing.startSec,
      endSec: has('endSec') ? numberOrNull(patch.endSec) : existing.endSec,
      playbackRate: Number.isFinite(playbackRateRaw) && playbackRateRaw > 0 ? playbackRateRaw : 1,
      asrProvider: has('asrProvider') ? stringOrNull(patch.asrProvider) : existing.asrProvider,
      status: has('status')
        ? normalizeAudioChunkStatus(patch.status, existing.status)
        : existing.status,
      segments: Array.isArray(patch.segments)
        ? patch.segments.map((segment) => ({ ...segment }))
        : existing.segments,
      error: has('error') ? stringOrNull(patch.error) : existing.error,
      source: typeof patch.source === 'string' ? patch.source : existing.source,
      asrPartsJson: has('asrPartsJson')
        ? stringOrNull(patch.asrPartsJson)
        : (existing.asrPartsJson ?? null),
      updatedAt: this.now().toISOString()
    };
    this.database()
      .prepare(
        `UPDATE task_audio_chunks SET
           card_id = ?, chunk_index = ?, audio_rel_path = ?, start_sec = ?, end_sec = ?,
           playback_rate = ?, asr_provider = ?, status = ?, segments_json = ?, error = ?,
           source = ?, asr_parts_json = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        next.cardId,
        next.chunkIndex,
        next.audioRelPath,
        next.startSec,
        next.endSec,
        next.playbackRate,
        next.asrProvider,
        next.status,
        JSON.stringify(next.segments),
        next.error,
        next.source,
        next.asrPartsJson ?? null,
        next.updatedAt,
        next.id
      );
    return this.getAudioChunk(next.id) ?? next;
  }

  countTasks(): number {
    const row = this.database().prepare('SELECT COUNT(*) AS n FROM distill_tasks').get() as
      Row | undefined;
    return row ? Number(row.n) || 0 : 0;
  }

  // -------------------------------------------------------------------------
  // Unified batch prepare queue persistence (Item 310 Phase 1 / A1)
  // -------------------------------------------------------------------------

  createPrepareBatch(
    batchInput: CreatePrepareBatchInput,
    itemInputs: readonly CreatePrepareBatchItemInput[]
  ): { batch: PrepareBatchRecord; items: PrepareBatchItemRecord[] } {
    const stamp = this.now().toISOString();
    const batchId =
      typeof batchInput.id === 'string' && batchInput.id.trim()
        ? batchInput.id.trim()
        : `pbatch_${crypto.randomBytes(8).toString('hex')}`;
    const totalCount =
      typeof batchInput.totalCount === 'number' && Number.isFinite(batchInput.totalCount)
        ? Math.max(0, Math.floor(batchInput.totalCount))
        : itemInputs.length;
    const status = normalizePrepareBatchStatus(batchInput.status, 'running');
    const title = typeof batchInput.title === 'string' ? batchInput.title.trim() : '';
    return this.runInTransaction(() => {
      const db = this.database();
      db.prepare(
        `INSERT INTO prepare_batches (id, title, status, total_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(batchId, title, status, totalCount, stamp, stamp);
      const insertItem = db.prepare(
        `INSERT INTO prepare_batch_items (
           id, batch_id, sort_order, desk_item_id, task_id, source_url, canonical_key,
           title, platform_key, route, status, reason_code, reason_text, attempt,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (let index = 0; index < itemInputs.length; index += 1) {
        const raw = itemInputs[index]!;
        const itemId =
          typeof raw.id === 'string' && raw.id.trim()
            ? raw.id.trim()
            : `pitem_${crypto.randomBytes(8).toString('hex')}`;
        insertItem.run(
          itemId,
          batchId,
          countOrZero(raw.sortOrder ?? index),
          stringOrNull(raw.deskItemId),
          stringOrNull(raw.taskId),
          typeof raw.sourceUrl === 'string' ? raw.sourceUrl : '',
          typeof raw.canonicalKey === 'string' ? raw.canonicalKey : '',
          typeof raw.title === 'string' ? raw.title : '',
          typeof raw.platformKey === 'string' && raw.platformKey.trim()
            ? raw.platformKey.trim()
            : 'generic',
          normalizePrepareItemRoute(raw.route, 'auto'),
          normalizePrepareItemStatus(raw.status, 'queued'),
          stringOrNull(raw.reasonCode),
          stringOrNull(raw.reasonText),
          countOrZero(raw.attempt),
          stamp,
          stamp
        );
      }
      const batch = this.getPrepareBatch(batchId) ?? {
        id: batchId,
        title,
        status,
        totalCount,
        createdAt: stamp,
        updatedAt: stamp
      };
      const items = this.listPrepareBatchItems(batchId);
      return { batch, items };
    });
  }

  getPrepareBatch(id: string): PrepareBatchRecord | null {
    if (!id) return null;
    const row = this.database().prepare('SELECT * FROM prepare_batches WHERE id = ?').get(id) as
      | Row
      | undefined;
    return row ? rowToPrepareBatch(row) : null;
  }

  listPrepareBatches(): PrepareBatchRecord[] {
    const rows = this.database()
      .prepare('SELECT * FROM prepare_batches ORDER BY created_at DESC, rowid DESC')
      .all() as Row[];
    return rows.map(rowToPrepareBatch);
  }

  updatePrepareBatchStatus(id: string, status: PrepareBatchStatus): PrepareBatchRecord | null {
    if (!id) return null;
    const nextStatus = normalizePrepareBatchStatus(status, 'paused');
    const stamp = this.now().toISOString();
    const result = this.database()
      .prepare('UPDATE prepare_batches SET status = ?, updated_at = ? WHERE id = ?')
      .run(nextStatus, stamp, id);
    if (Number(result.changes) === 0) return null;
    return this.getPrepareBatch(id);
  }

  /** Removes only queue batch/item metadata rows; tasks, cards, and media stay untouched. */
  deletePrepareBatch(id: string): boolean {
    if (!id) return false;
    return this.runInTransaction(() => {
      const db = this.database();
      db.prepare('DELETE FROM prepare_batch_items WHERE batch_id = ?').run(id);
      const result = db.prepare('DELETE FROM prepare_batches WHERE id = ?').run(id);
      return Number(result.changes) > 0;
    });
  }

  getPrepareBatchItem(id: string): PrepareBatchItemRecord | null {
    if (!id) return null;
    const row = this.database()
      .prepare('SELECT * FROM prepare_batch_items WHERE id = ?')
      .get(id) as Row | undefined;
    return row ? rowToPrepareBatchItem(row) : null;
  }

  listPrepareBatchItems(batchId: string): PrepareBatchItemRecord[] {
    if (!batchId) return [];
    const rows = this.database()
      .prepare(
        'SELECT * FROM prepare_batch_items WHERE batch_id = ? ORDER BY sort_order ASC, rowid ASC'
      )
      .all(batchId) as Row[];
    return rows.map(rowToPrepareBatchItem);
  }

  listAllPrepareBatchItems(): PrepareBatchItemRecord[] {
    const rows = this.database()
      .prepare(
        'SELECT * FROM prepare_batch_items ORDER BY batch_id ASC, sort_order ASC, rowid ASC'
      )
      .all() as Row[];
    return rows.map(rowToPrepareBatchItem);
  }

  updatePrepareBatchItem(
    id: string,
    patch: UpdatePrepareBatchItemInput
  ): PrepareBatchItemRecord | null {
    const existing = this.getPrepareBatchItem(id);
    if (!existing) return null;
    const has = <K extends keyof UpdatePrepareBatchItemInput>(key: K): boolean =>
      patch[key] !== undefined;
    const stamp = this.now().toISOString();
    const next: PrepareBatchItemRecord = {
      ...existing,
      taskId: has('taskId') ? stringOrNull(patch.taskId) : existing.taskId,
      title: typeof patch.title === 'string' ? patch.title : existing.title,
      sourceUrl: typeof patch.sourceUrl === 'string' ? patch.sourceUrl : existing.sourceUrl,
      platformKey:
        typeof patch.platformKey === 'string' && patch.platformKey.trim()
          ? patch.platformKey.trim()
          : existing.platformKey,
      route: has('route') ? normalizePrepareItemRoute(patch.route, existing.route) : existing.route,
      status: has('status')
        ? normalizePrepareItemStatus(patch.status, existing.status)
        : existing.status,
      reasonCode: has('reasonCode') ? stringOrNull(patch.reasonCode) : existing.reasonCode,
      reasonText: has('reasonText') ? stringOrNull(patch.reasonText) : existing.reasonText,
      attempt: has('attempt') ? countOrZero(patch.attempt) : existing.attempt,
      updatedAt: stamp
    };
    this.database()
      .prepare(
        `UPDATE prepare_batch_items SET
           task_id = ?, title = ?, source_url = ?, platform_key = ?, route = ?,
           status = ?, reason_code = ?, reason_text = ?, attempt = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        next.taskId,
        next.title,
        next.sourceUrl,
        next.platformKey,
        next.route,
        next.status,
        next.reasonCode,
        next.reasonText,
        next.attempt,
        next.updatedAt,
        next.id
      );
    this.database()
      .prepare('UPDATE prepare_batches SET updated_at = ? WHERE id = ?')
      .run(stamp, next.batchId);
    return this.getPrepareBatchItem(next.id) ?? next;
  }

  /**
   * Safe startup reconciliation: never auto-resumes external downloads or
   * sensitive web sessions after restart. Running batches become `paused`,
   * in-flight download/recording items become `paused` with `app_restarted`,
   * while `transcribing` items (audio already persisted) and `done` items stay intact.
   */
  reconcilePrepareQueueOnStartup(): PrepareQueueReconcileResult {
    if (this.readOnly) {
      return { pausedBatches: 0, pausedItems: 0, keptTranscribing: 0 };
    }
    const stamp = this.now().toISOString();
    return this.runInTransaction(() => {
      const db = this.database();
      const batchRes = db
        .prepare("UPDATE prepare_batches SET status = 'paused', updated_at = ? WHERE status = 'running'")
        .run(stamp);
      const itemRes = db
        .prepare(
          `UPDATE prepare_batch_items
           SET status = 'paused',
               reason_code = 'app_restarted',
               reason_text = '应用重启已暂停，点继续恢复',
               updated_at = ?
           WHERE status IN ('downloading', 'recording')`
        )
        .run(stamp);
      // Keep any queue item linked to a pre-sampled awaiting_strategy task in
      // a non-running waiting state across restarts (never auto-rerun or done).
      const candidateItems = db
        .prepare(
          `SELECT p.id, t.preview_json
           FROM prepare_batch_items p
           INNER JOIN distill_tasks t ON t.id = p.task_id
           WHERE p.task_id IS NOT NULL
             AND t.preview_json IS NOT NULL
             AND p.status IN ('queued', 'downloading', 'recording', 'transcribing')`
        )
        .all() as Row[];
      const markAwaiting = db.prepare(
        `UPDATE prepare_batch_items
         SET status = 'paused',
             reason_code = 'awaiting_strategy',
             reason_text = '预采样完成，等待选择蒸馏策略',
             updated_at = ?
         WHERE id = ?`
      );
      let awaitingCount = 0;
      for (const row of candidateItems) {
        const preview = parsePreviewJson(row.preview_json);
        if (preview?.phase !== 'awaiting_strategy') continue;
        markAwaiting.run(stamp, String(row.id));
        awaitingCount += 1;
      }
      const transcribingRow = db
        .prepare("SELECT COUNT(*) AS n FROM prepare_batch_items WHERE status = 'transcribing'")
        .get() as Row | undefined;
      return {
        pausedBatches: Number(batchRes.changes) || 0,
        pausedItems: (Number(itemRes.changes) || 0) + awaitingCount,
        keptTranscribing: transcribingRow ? Number(transcribingRow.n) || 0 : 0
      };
    });
  }
}
