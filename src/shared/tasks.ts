import type { DistillContentPresetId } from './distillPolicy';
/**
 * Unified "用户区待蒸馏任务" model.
 *
 * Three capture/ingest pathways all converge into DistillTask records and map
 * onto VPM-compatible packs so an external Agent with the `video-notes` skill
 * can distill them and write finished notes into the Obsidian vault:
 *   1. `manual_notes` — user manually captures screenshots + notes + audio clips
 *   2. `web_distill`  — automatic web screenshot sampling OR URL video/audio download + ASR
 *   3. `local_video`  — user submits a local video file for FFmpeg split + ASR
 */
export type DistillTaskKind = 'manual_notes' | 'web_distill' | 'local_video';

export type DistillTaskStatus =
  'queued' | 'preparing' | 'ready_for_agent' | 'distilled' | 'failed' | 'cancelled';

export type LocalVideoHostingMode = 'move' | 'copy';
export type VideoStorageMode = 'external' | 'vault-move' | 'vault-copy';

export interface DistillTask {
  id: string;
  /** Deterministic 32-char lowercase hex VPM pack ID once materialized. */
  packId: string | null;
  kind: DistillTaskKind;
  status: DistillTaskStatus;
  title: string;
  subject: string;
  course: string;
  lesson: string;
  sourceUrl: string;
  localPath: string | null;
  day: string;
  /** 0–100 integer percentage. */
  progress: number;
  progressLabel: string;
  frameCount: number;
  segmentCount: number;
  durationSeconds: number | null;
  coverageNote: string;
  /** Whether background distill ran realtime ASR or deferred audio for offline batch ASR. */
  asrMode?: 'realtime' | 'offline';
  /** Number of recorded audio chunks waiting for offline batch ASR submission. */
  pendingAudioChunks?: number;
  /** Number of audio chunks whose ASR failed and can be retried without re-recording. */
  failedAudioChunks?: number;
  /** Locked ASR provider at task creation so switching settings mid-queue cannot redirect audio. */
  asrProvider?: string;
  /** Count of audio chunks captured (kept separate from visual frameCount). */
  audioChunkCount?: number;
  /** Structured wall-clock recorded audio duration in seconds (when known). */
  audioRecordedSeconds?: number | null;
  /** Origin of the task when created from an external source (e.g. `extension`). */
  source?: string;
  /** Stable capture session key used for idempotent extension promotions. */
  sessionId?: string;
  /** True when the task owns or references recorded audio, even if its duration is unknown. */
  hasAudio?: boolean;
  /** Effective audio-capture intent persisted at creation (never inferred from material). */
  captureAudio?: boolean;
  /** Explicit member card IDs (extension promotion / membership persistence). */
  cardIds?: string[];
  /** Explicit audio card IDs referenced by this task. */
  audioCardIds?: string[];
  /** True when the session visual frame budget was reached. */
  frameLimitReached?: boolean;
  /** Item 284: current visual pool fill and successful prioritized replacements. */
  poolSize?: number;
  replacedFrames?: number;
  /** Same-page media identity for URL-stable feeds (Douyin/feed platforms). */
  mediaKey?: string | null;
  /** Private AI draft file path (never written directly to Vault until explicit user publish). */
  aiDraftPath?: string | null;
  aiDraftModel?: string | null;
  aiDraftAt?: string | null;
  /** Where the source video currently lives (`external` unless hosted in Vault). */
  videoStorage?: VideoStorageMode;
  /** Vault-relative POSIX path (`media/videos/<name>`) for hosted videos. */
  vaultVideoRelPath?: string | null;
  /** Streamed SHA-256 recorded when the video was hosted. */
  vaultVideoSha256?: string | null;
  /** Byte size recorded when the video was hosted. */
  vaultVideoBytes?: number | null;
  /** Original source path before Vault hosting (used only for local display/recovery). */
  sourceOriginalPath?: string | null;
  /** Monotonic per-task draft generation counter; bumped on pack rebinding and each generation claim. */
  draftGenerationSeq?: number;
  /** Explicit StudyDesk desk project (`study_projects.id`); null means ungrouped. */
  projectId: string | null;
  /**
   * ISO timestamp when the user explicitly removed this task from project
   * grouping. While set, linked desk source names must not auto-regroup it.
   */
  projectRemovedAt?: string | null;
  /** ISO timestamp when the task was archived; null means active. */
  archivedAt: string | null;
  /**
   * ISO timestamp when a `web-auto` background distill session was interrupted
   * (app quit / crash) and the task is safely resumable. Null means no known
   * interruption. Status stays `preparing` so downstream MCP/pipeline
   * semantics are unchanged; this is only a runtime/persistence marker.
   */
  interruptedAt?: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  contentProfile?: DistillContentPresetId;
}

export function checkDistillCompletion(task: DistillTask, expectedPackId: unknown): string | null {
  if (expectedPackId !== undefined && task.packId !== expectedPackId) {
    return `任务 ${task.id} 不属于指定 pack`;
  }
  if (task.status !== 'ready_for_agent' && task.status !== 'distilled') {
    return `任务 ${task.id} 当前状态为 ${task.status}，无法标记为已蒸馏`;
  }
  return null;
}

export interface SubmitLocalVideoInput {
  contentProfile?: DistillContentPresetId;
  filePath: string;
  title?: string;
  subject?: string;
  course?: string;
  lesson?: string;
  frameMode?: 'scene' | 'interval' | 'hybrid';
  intervalSeconds?: number;
  runAsr?: boolean;
  asrMode?: 'realtime' | 'offline';
  asrProvider?: 'local-whisper' | 'macos-speech' | 'openai-api';
  /** Local-video Vault hosting mode (defaults to `move` when Vault hosting is enabled). */
  hostingMode?: LocalVideoHostingMode;
}

export type WebDistillDetectionMode = 'scene' | 'hybrid' | 'interval';
export type SceneSensitivity = 'low' | 'medium' | 'high';

export interface StartWebDistillInput {
  contentProfile?: DistillContentPresetId;
  contentUseAdvanced?: boolean;
  mode: 'auto_capture' | 'download_url';
  url?: string;
  title?: string;
  subject?: string;
  course?: string;
  lesson?: string;
  intervalSeconds?: number;
  /** Frame capture strategy for auto_capture: scene jump (default), hybrid (scene + heartbeat), or fixed interval. */
  detectionMode?: WebDistillDetectionMode;
  /** Scene-jump detector sensitivity (default 'medium'). */
  sensitivity?: SceneSensitivity;
  /** Synchronously capture and locally transcribe course audio while auto-distilling (default true). */
  captureAudio?: boolean;
  /** ASR execution mode for background distill: realtime rolling vs offline batch submission. */
  asrMode?: 'realtime' | 'offline';
  /** Explicit ASR engine lock for this run (settings provider is used when omitted). */
  asrProvider?: 'local-whisper' | 'macos-speech' | 'openai-api';
  /** Opt-in consent to fall back to full-viewport capture when no video frame can be extracted (default false). */
  allowViewportFallback?: boolean;
  /** Optional frame sampling strategy for download_url mode. */
  frameMode?: 'scene' | 'interval' | 'hybrid';
  /** Same-page media identity supplied by the main-process probe. */
  mediaKey?: string | null;
  videoId?: string | null;
  mediaSrc?: string | null;
  mediaTitle?: string | null;
  mediaAuthor?: string | null;
  singleVideoUrl?: string | null;
  durationSeconds?: number | null;
  pageUrl?: string;
  /** Explicit task to continue instead of creating a new one (same video only). */
  resumeTaskId?: string;
  /** Current playback rate at session start, used only for the initial timer cadence. */
  playbackRate?: number;
}

export interface PromoteManualSessionInput {
  day?: string;
  course?: string;
  courseUrl?: string;
  title?: string;
  subject?: string;
  lesson?: string;
  /** Optional explicit card list (extension / manual promote). */
  cardIds?: string[];
  /** Explicit audio-only card ids merged with `cardIds` for extension one-click distill. */
  audioCardIds?: string[];
  /** Backward-compatible single audio card id. */
  audioCardId?: string;
  /** Stable capture session id for extension idempotent promotion (`auto-数字` / numeric). */
  sessionId?: string | number;
  /** `source: 'extension'` + `kind: 'web_distill'` creates a web_distill task. */
  source?: string;
  kind?: string;
  courseName?: string;
  lessonTitle?: string;
  /** Wall-clock recording duration reported by the extension. */
  audioDurationMs?: number;
  audioDurationSeconds?: number;
  /** Video total duration reported by the extension. */
  durationSeconds?: number;
  videoDurationSeconds?: number;
  autoCapture?: Record<string, unknown>;
  label?: string;
  mediaKey?: string | null;
  mediaTitle?: string | null;
  mediaAuthor?: string | null;
}

export interface UpdateDistillTaskInput {
  id: string;
  status?: DistillTaskStatus;
  title?: string;
  subject?: string;
  course?: string;
  lesson?: string;
  sourceUrl?: string;
  localPath?: string | null;
  packId?: string | null;
  progress?: number;
  progressLabel?: string;
  frameCount?: number;
  segmentCount?: number;
  durationSeconds?: number | null;
  coverageNote?: string;
  asrMode?: 'realtime' | 'offline';
  pendingAudioChunks?: number;
  failedAudioChunks?: number;
  asrProvider?: string;
  audioChunkCount?: number;
  audioRecordedSeconds?: number | null;
  source?: string;
  sessionId?: string;
  hasAudio?: boolean;
  captureAudio?: boolean;
  cardIds?: string[];
  audioCardIds?: string[];
  frameLimitReached?: boolean;
  poolSize?: number;
  replacedFrames?: number;
  mediaKey?: string | null;
  aiDraftPath?: string | null;
  aiDraftModel?: string | null;
  aiDraftAt?: string | null;
  draftGenerationSeq?: number;
  videoStorage?: VideoStorageMode;
  vaultVideoRelPath?: string | null;
  vaultVideoSha256?: string | null;
  vaultVideoBytes?: number | null;
  sourceOriginalPath?: string | null;
  /** Sets the explicit removal marker when clearing a project outside the assignment IPC. */
  projectRemovedAt?: string | null;
  /** Optional compare-and-swap guard: update only applies when current packId equals this value. */
  expectedPackId?: string | null;
  /** Optional archive timestamp update (used by isolated recovery/rollback paths). */
  archivedAt?: string | null;
  /** Marks/clears a known resumable interruption (web-auto capture only). */
  interruptedAt?: string | null;
  error?: string | null;
  contentProfile?: DistillContentPresetId;
}

export interface DistillTaskActionResult {
  ok: boolean;
  task?: DistillTask;
  error?: string;
  processedChunks?: number;
  succeededChunks?: number;
  failedChunks?: number;
  newSegments?: number;
  usedProvider?: 'local-whisper' | 'macos-speech' | 'openai-api';
  usedProviderLabel?: string;
  message?: string;
}

export interface PublishAiDraftInput {
  taskId: string;
  mode?: 'create' | 'new_copy' | 'overwrite';
  /** Immutable SHA-256 hash of the reviewed draft content (R5: prevents publishing a regenerated draft). */
  expectedDraftHash?: string;
  /** Identity of the exact private snapshot the caller confirmed. */
  expectedDraftId?: string;
  /** Optional pack binding the caller previewed; publish refuses if the task moved to another pack. */
  expectedPackId?: string | null;
  /** Recover an already-linked manual publish using its durable intent/proof without rewriting or regenerating. */
  recoverPending?: boolean;
}

export interface AiDraftResult {
  ok: boolean;
  taskId: string;
  relPath?: string;
  absPath?: string;
  /** Private store draft path before user confirms publishing to Vault. */
  draftPath?: string;
  /** Immutable SHA-256 hash of `draftMarkdown` bound to the previewed revision (R5). */
  draftHash?: string;
  /** SHA-256 of the bound snapshot, including generation and material metadata. */
  draftId?: string;
  /** Pack id that produced or owns this private draft (null when generated before pack materialization). */
  packId?: string | null;
  draftGenerationSeq?: number;
  /** SHA-256 of the full Vault note bytes after publishing (used for crash-recovery receipts). */
  fileHash?: string;
  /** True when publish was rejected because a newer draft replaced the previewed revision (R5). */
  staleDraft?: boolean;
  draftMarkdown?: string;
  publishedToVault?: boolean;
  requiresConfirm?: boolean;
  conflict?: boolean;
  existingRelPath?: string;
  /** True when an existing verified Vault write can be recovered by its original intent. */
  canRecoverPending?: boolean;
  /** Pending publish-recovery summary from `readAiDraft` when a durable Vault write awaits receipt. */
  publishRecoveryPending?: {
    relPath: string;
    draftHash: string;
    draftId?: string;
    receiptSaved: boolean;
  } | null;
  model?: string;
  chars?: number;
  error?: string;
}

export interface PickLocalVideoResult {
  canceled: boolean;
  filePath: string | null;
  fileName: string | null;
}
