import type { CardRecord } from '../entities/card/model';
import type { NoteSummary } from '../entities/notes/notesVault';
import type { GapBackfillStartResult, TaskCoverageReport } from './backfill';
import type {
  ExportAnkiTsvOptions,
  FlashcardDeckSummary,
  FlashcardRecord,
  FlashcardReviewLog,
  FlashcardsSummary,
  ListDueCardsOptions,
  SubmitReviewInput,
  SubmitReviewResult,
  SyncVaultOptions,
  SyncVaultResult
} from './flashcards';
import type { KbReindexResult, KbSearchResult, KbStatus } from './kb';
import type {
  LessonNoteActionResult,
  LessonNoteRecord,
  SaveLessonNoteInput,
  SaveLessonNoteToVaultInput
} from './lessonNote';
import type { ModuleId, ViewportBounds } from './modules';
import type { DistillPipelineRecord, PipelineRunRecord } from './pipeline';
import type { PluginHealth, PluginId } from './plugin';
import { PRACTICE_V2_IPC } from './practiceV2';
import type {
  EndpointTestDraft,
  EndpointTestKind,
  PublicStudyDeskSettings,
  SettingsSummary,
  SettingsUpdateResult,
  TestEndpointResult,
  UpdateSettingsInput
} from './settings';
import type {
  BatchDeleteTaskFramesResult,
  DeleteTaskFrameResult,
  TaskFrameThumb,
  TaskMaterialSnapshot
} from './taskInspector';
import type {
  AiDraftResult,
  DistillTask,
  DistillTaskActionResult,
  LocalVideoHostingMode,
  PickLocalVideoResult,
  PromoteManualSessionInput,
  PublishAiDraftInput,
  StartWebDistillInput,
  SubmitLocalVideoInput,
  UpdateDistillTaskInput,
  VideoStorageMode
} from './tasks';
import type {
  BrowserNavState,
  ChromeBridgeStatus,
  WebAnnotation,
  WebAutoCaptureState,
  WebOpCommand,
  WebOpResult
} from './webOps';
import type { MediaIdentity } from './mediaIdentity';
import { DESK_EVENT_CHANNELS, DESK_IPC_CHANNELS } from './studyDeskHomeContract';
import type {
  PrepareBatchCounts,
  PrepareBatchItemRecord,
  PrepareBatchItemRoute,
  PrepareBatchItemStatus,
  PrepareBatchReasonCode,
  PrepareBatchRecord,
  PrepareBatchStatus,
  PrepareBatchView,
  PrepareQueueActionResult,
  PrepareQueueBridgeApi,
  PrepareQueueChangedEvent,
  PrepareQueueEnqueueInput,
  PrepareQueueEnqueueResult
} from './types';

export interface CardDto extends CardRecord {
  imageUrl: string;
  audioUrl: string | null;
}

export interface CourseState {
  url: string;
  title: string;
  loading: boolean;
  failed: { code: number; description: string } | null;
}

export interface PlaybackState {
  found: boolean;
  currentTime: number;
  duration: number | null;
  paused: boolean;
  ended?: boolean;
  error: string | null;
  playbackRate?: number;
  seeking?: boolean;
  readyState?: number;
  elementMuted?: boolean;
  media?: MediaIdentity | null;
  mediaKey?: string | null;
  mediaTitle?: string | null;
  mediaAuthor?: string | null;
  singleVideoUrl?: string | null;
  videoId?: string | null;
  isFeedEntry?: boolean;
}

/** Lightweight playback clock payload broadcast instead of full AppState on pure time ticks (C01). */
export interface PlaybackTickPayload {
  currentTime: number;
  duration: number | null;
  paused: boolean;
  ended: boolean;
  seeking: boolean;
  playbackRate: number;
  mediaKey: string | null;
  url: string;
}

export interface AudioState {
  listening: boolean;
  grabbing: boolean;
  grabbingCardId: string | null;
  lastError: string | null;
  ringSeconds: number;
  transcriber: string;
  transcriberDetail: string;
}

export interface AppState {
  day: string;
  selectedDay: string;
  availableDays: string[];
  vaultPath: string;
  course: CourseState;
  browserNav: BrowserNavState;
  autoCapture: WebAutoCaptureState;
  playback: PlaybackState;
  cardCount: number;
  selectionActive: boolean;
  audio: AudioState;
  echoEnabled: boolean;
  /** True when course speaker output is muted (without stopping background audio capture). */
  outputMuted?: boolean;
  currentCardId: string | null;
  /** Finished notes currently in the vault (Obsidian-readable). */
  notes: NoteSummary[];
  /** Unified pending-distill task queue (manual / web distill / local video). */
  tasks: DistillTask[];
  /** Saved configurable one-click distillation pipeline schemes. */
  pipelines?: DistillPipelineRecord[];
  /** Currently selected pipeline scheme id (persisted across restarts). */
  selectedPipelineId?: string | null;
  /** Recent pipeline runs (newest first; interrupted runs are marked on restart). */
  pipelineRuns?: PipelineRunRecord[];
  /** On-page web highlights & annotations for the active day/page. */
  annotations: WebAnnotation[];
  /** Live health of kernel plugins so degraded plugins never crash the UI. */
  plugins: PluginHealth[];
  /** Status of the Chrome MV3 companion extension bridge. */
  chromeBridge: ChromeBridgeStatus;
  /** Shell renderer UI zoom factor (0.75 - 1.6, default 1). */
  uiZoomFactor?: number;
  /** Sanitized runtime settings summary (never contains raw API keys). */
  settingsSummary?: SettingsSummary;
  /** Active capture clock study-day (decoupled from historical browse `selectedDay`, D01). */
  captureDay?: string;
  /** Non-fatal config/settings corruption or persistence warning shown to the user (D03/D04/D10). */
  configWarning?: string | null;
}

import type { ShortcutCommandId } from './shortcutRegistry';

export type UiShellCommand =
  'toggle-sidebar' | 'toggle-split-orientation' | 'zoom-in' | 'zoom-out' | 'zoom-reset';

export interface ShortcutTriggerPayload {
  commandId: ShortcutCommandId;
  source: 'web-contents-view' | 'main-window' | 'module-window' | 'menu';
}

export interface ZoomAdjustRequest {
  target: 'auto' | 'ui' | 'course';
  action: 'in' | 'out' | 'reset' | number;
}

export interface ZoomAdjustResult {
  uiZoomFactor: number;
  courseZoomFactor: number;
}

export interface VaultNoteReadResult {
  ok: boolean;
  relPath: string;
  content?: string;
  error?: string;
}

export type VaultNoteRevealResult = { ok: true } | { ok: false; error: string };

export interface CardsPayload {
  day: string;
  cards: CardDto[];
  currentCardId: string | null;
}

export interface FocusNotePayload {
  cardId: string;
  autoInsertNote?: boolean;
  courseUrl?: string;
  anchor?: string;
}

export interface ToastPayload {
  tone: 'info' | 'success' | 'error';
  text: string;
}

export interface AudioGrabRequest {
  cardId: string;
  seconds: number;
  /** Correlation ID so timeouts / renderer reloads cannot unlock a newer request (W06). */
  requestId?: string;
}

export interface AudioSubmitSegment {
  videoStartSeconds: number;
  videoEndSeconds: number;
  playbackRate: number;
  durationSeconds: number;
  wavOffsetSeconds: number;
}

export interface AudioSubmitPayload {
  cardId: string;
  wav: Uint8Array;
  durationSeconds: number;
  sampleRate: number;
  requestId?: string;
  videoStartSeconds?: number;
  videoEndSeconds?: number;
  playbackRate?: number;
  segments?: AudioSubmitSegment[];
}

export interface AudioSubmitResult {
  ok: boolean;
  transcript: string;
  audio: string | null;
  error: string | null;
  elapsedMs: number;
}

export type DistillAudioSplitReason =
  | 'interval'
  | 'seek_forward'
  | 'seek_backward'
  | 'pause'
  | 'rate_change'
  | 'lesson_switch'
  | 'media_switch'
  | 'stop';

export interface DistillAudioChunkPayload {
  taskId: string;
  wav: Uint8Array;
  durationSeconds: number;
  windowEndSeconds: number;
  sampleRate: number;
  final?: boolean;
  /** Exact video timeline start (seconds) of this continuous audio segment. */
  videoStartSeconds?: number;
  /** Exact video timeline end (seconds) of this continuous audio segment. */
  videoEndSeconds?: number;
  /** Effective playback rate (0.25–4.0) while this segment was recorded. */
  playbackRate?: number;
  /** Why this chunk was closed & flushed. */
  splitReason?: DistillAudioSplitReason;
  /** Monotonic chunk sequence per session so stop/switch flush acks never race (Round 1 P0-2). */
  chunkSeq?: number;
  /** Canonical lesson URL when this audio chunk was recorded (B03 cross-lesson guard). */
  courseUrl?: string;
  /** Capture session that produced this chunk (P1-2/R6 session-scoped flush binding). */
  captureSessionId?: string;
  /** Unique flush request this final chunk answers (P1-2/R6; echoed from the flush IPC). */
  flushRequestId?: string;
  /** Media identity that produced this chunk; prevents same-URL cross-video mixing. */
  mediaKey?: string;
  /** Quarantine epoch when this chunk's audio samples began accumulating (P1-02). */
  quarantineEpoch?: number;
}

export interface DistillManualStopPayload {
  url: string;
  mediaKey?: string | null;
  videoId?: string | null;
  stopped: boolean;
}

export interface DistillAudioChunkResult {
  ok: boolean;
  cardId?: string;
  segments?: number;
  audioSeconds?: number;
  /** True once WAV bytes are durably persisted on disk (decoupled from slow ASR completion, R2). */
  persisted?: boolean;
  /** True when the segment overlapped already-captured video audio (rewind revisit) and was skipped. */
  skippedRevisit?: boolean;
  /** Capture session that actually accepted (or idempotently acked) this chunk (P1-2/R6). */
  captureSessionId?: string;
  error?: string;
}

export interface DistillAudioFlushPayload {
  taskId: string;
  reason: 'lesson_switch' | 'media_switch' | 'stop';
  /** Unique per flush request; the final chunk echoes it back (P1-2/R6). */
  flushRequestId: string;
  /** Capture session active when the flush was requested (P1-2/R6). */
  captureSessionId?: string;
  /** Owning media identity of the segment being closed. */
  mediaKey?: string;
  /** Trim this many ms off the tail to discard audio from a just-detected new video. */
  trimTailMs?: number;
}

export interface AudioStateReport {
  listening: boolean;
  ringSeconds: number;
  sampleRate: number | null;
  lastError: string | null;
  ownerWindow?: 'main' | 'detached';
  lastSampleAt?: number | null;
  stalled?: boolean;
  /**
   * Audit #03 P1-03: the display-media intent the workbench renderer holds.
   * Main only serves the live course stream while this intent is present and
   * matches the running auto-capture session.
   */
  captureIntent?: CaptureIntentReport | null;
}

/** Audit #03 P1-03: the live display-media intent held by the workbench renderer. */
export interface CaptureIntentReport {
  intentId: string;
  active: boolean;
  mode: 'manual-ring' | 'auto-distill';
  taskId: string | null;
  captureSessionId: string | null;
  captureAudio: boolean;
}

export interface SnapshotPayload {
  state: AppState;
  cards: CardDto[];
}

export interface CardSeekTarget {
  seconds: number;
  courseUrl?: string;
  cardId?: string;
}

export type CardSeekInput = number | CardSeekTarget;

/**
 * Outcome of one trusted "open course page and optionally locate a timestamp"
 * request. `located` means the player was verified at the requested time;
 * `openedOnly` means the page is open but positioning was not requested or
 * could not be confirmed; `blocked`, `superseded`, and `unavailable` are
 * explicit non-success states.
 */
export type CourseOpenStatus = 'located' | 'openedOnly' | 'blocked' | 'superseded' | 'unavailable';

export interface CourseOpenPositionRequest {
  /** HTTP(S) target page. Required for CourseOpen; optional for CardSeek. */
  url?: string;
  /** Non-negative seek position in seconds. `0` is a valid position. */
  seconds?: number | null;
  /** Server-side card lookup when no URL was supplied. */
  cardId?: string;
}

/** Backward-compatible legacy URL string or the extended positioned request. */
export type CourseOpenRequest = string | CourseOpenPositionRequest;

export interface CourseOpenResult {
  /**
   * True only when the requested positioning completed (`located`) or a plain
   * open without a seek target completed (`openedOnly` with no seconds).
   * A requested seek that could not be confirmed is never reported as success.
   */
  ok: boolean;
  status: CourseOpenStatus;
  /** Normalized target URL when known. */
  url?: string;
  /** Requested seek position in seconds, or null when only opening. */
  seconds?: number | null;
  /** Actual player position read back when it differs from the requested seek. */
  actualSeconds?: number | null;
  /** Monotonic main-process request sequence for this jump. */
  requestId?: number;
  /** True when the request triggered a course page navigation. */
  navigated?: boolean;
  error?: string;
}

export interface NotesExportPayload {
  subject: string;
  course: string;
  lesson: string;
  /** Optional lesson URL filter so exporting only packages cards from that lesson. */
  courseUrl?: string;
  /** Optional explicit VPM pack ID for exact single-lesson export (M12). */
  packId?: string;
  /** Explicit consent to bundle multiple lessons from the same day (M12). */
  includeAllDay?: boolean;
}

export interface NotesExportResponse {
  ok: boolean;
  dir?: string;
  files?: string[];
  cardCount?: number;
  promptPath?: string;
  promptText?: string;
  error?: string;
}

export interface AgentInfo {
  receiverRunning: boolean;
  receiverUrl: string | null;
  tokenConfigured: boolean;
  repoRoot: string;
  mcpCommand: string;
  configSnippet: string;
  demoConfigSnippet: string;
  demoHint: string;
  docsPath: string;
  docsAvailable: boolean;
  nodePath?: string;
  userDataDir?: string;
  demoReady?: boolean;
}

export interface AgentCheckResult {
  ok: boolean;
  output: string;
  error: string | null;
}

export interface CardDeleteOptions {
  force?: boolean;
  archive?: boolean;
  /** Live `studydesk-card:<id>` references from unsaved renderer drafts (D13 debounce guard). */
  activeNoteRefs?: Array<{ cardId: string; lessonLabel: string }>;
}

/** Audit #06 P1-09: live/recovery citations checked atomically with a frame delete. */
export interface TaskDeleteFrameOptions {
  activeNoteRefs?: Array<{ cardId: string; lessonLabel: string }>;
  /**
   * Audit #07 P1-09: explicit recovery-scan result. Missing/false means the
   * renderer could not prove recovery refs are empty; main fails closed.
   */
  recoveryRefsOk?: boolean;
}

export interface TaskBatchDeleteFramesInput {
  taskId: string;
  cardIds: string[];
  recoveryRefsOk?: boolean;
}

/** P0-2: live draft card citations for one lesson, fenced per window by `clientSaveSeq`. */
export interface LessonNoteSyncRefsPayload {
  lessonKey: string;
  clientSaveSeq: number;
  refs: Array<{ cardId: string; lessonLabel: string }>;
}

export interface CardDeleteResult {
  ok: boolean;
  referencedByNotes?: string[];
  requiresConfirm?: boolean;
  archived?: boolean;
  error?: string;
}

export interface OpenModuleWindowResult {
  ok: boolean;
  moduleId: ModuleId;
  detached: boolean;
  error?: string;
}

/** v0.7.5 Item 241: Chrome extension pairing token shown/rotated on demand (never stored in AppState). */
export interface PairingTokenInfo {
  ok: boolean;
  receiverUrl: string;
  token: string;
  maskedToken: string;
  configPath: string;
  rotatedAt?: string;
  error?: string;
}

/** v0.7.5 A15: re-run ASR for one card's persisted audio file. */
export interface CardRetryTranscribeResult {
  ok: boolean;
  cardId: string;
  segments: number;
  transcriptStatus?: string;
  error?: string;
}

export interface GapBackfillStartInput {
  taskId: string;
  gapStartSeconds: number;
  gapEndSeconds: number;
}

export interface AddTaskFrameInput {
  taskId: string;
  dataUrl: string;
  anchorSeconds?: number | null;
  note?: string;
}

export interface AddTaskFrameResult {
  ok: boolean;
  cardId?: string;
  totalFrames?: number;
  error?: string;
}

export interface InsertInlineImageCardInput {
  dataUrl?: string;
  /** Local PNG/JPG/WebP image path (e.g. pasted from a file manager). Mutually exclusive with dataUrl. */
  filePath?: string;
  courseUrl?: string;
  courseTitle?: string;
  anchorSeconds?: number | null;
  note?: string;
}

export interface InsertInlineImageCardResult {
  ok: boolean;
  card?: CardDto;
  error?: string;
}

export interface FlashcardsSyncInput extends SyncVaultOptions {
  /** Optional explicit Vault root override; defaults to the app's Vault. */
  vaultRoot?: string;
}

/** Wave 2: strict server-side local-video open / reveal action (never accepts a renderer path). */
export interface TaskVideoActionInput {
  taskId: string;
  action: 'open' | 'reveal';
}

export type TaskVideoActionResult =
  { ok: true; displayName: string } | { ok: false; missing?: boolean; error: string };

export interface TaskRelinkLocalVideoInput {
  taskId: string;
  filePath: string;
  hostingMode?: LocalVideoHostingMode;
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

export interface TaskOpenWebSourceInput {
  taskId: string;
  seconds?: number;
  cardId?: string;
}

export type TaskOpenWebSourceResult =
  | {
      ok: true;
      timestampApplied: boolean;
      platform: 'bilibili' | 'youtube' | 'generic';
    }
  | { ok: false; error: string };

export interface EnsureVideoGitignoreResult {
  ok: boolean;
  updated?: boolean;
  alreadyIgnored?: boolean;
  error?: string;
}

/** Task Material Inspector (w37) + coverage/backfill (w24) preload surface. */
export interface TasksBridgeApi {
  inspect(taskId: string): Promise<TaskMaterialSnapshot>;
  frameThumbs(taskIds: string[], maxPerTask?: number): Promise<Record<string, TaskFrameThumb[]>>;
  deleteFrame(
    taskId: string,
    cardId: string,
    options?: TaskDeleteFrameOptions
  ): Promise<DeleteTaskFrameResult>;
  setFrameValues(input: {
    taskId: string;
    changes: Array<{ cardId: string; value: 'useful' | 'unnecessary' | null }>;
  }): Promise<{
    ok: boolean;
    changed: Array<{
      cardId: string;
      before: 'useful' | 'unnecessary' | null;
      after: 'useful' | 'unnecessary' | null;
    }>;
    error?: string;
  }>;
  deleteFrames(
    taskId: string,
    cardIds: string[],
    options?: TaskDeleteFrameOptions
  ): Promise<BatchDeleteTaskFramesResult>;
  addFrame(input: AddTaskFrameInput): Promise<AddTaskFrameResult>;
  getCoverage(taskId: string): Promise<TaskCoverageReport | null>;
  startBackfill(input: GapBackfillStartInput): Promise<GapBackfillStartResult>;
  /** Open / reveal a server-resolved local video path (renderer never supplies a path). */
  videoAction(input: TaskVideoActionInput): Promise<TaskVideoActionResult>;
  /** Re-link a local-video task to a newly picked file (optionally re-hosting it in the Vault). */
  relinkLocalVideo(input: TaskRelinkLocalVideoInput): Promise<RelinkLocalVideoResult>;
  /** Open the original web source (optionally jumping to a timestamp / owned frame). */
  openWebSource(input: TaskOpenWebSourceInput): Promise<TaskOpenWebSourceResult>;
  /** Append `media/videos/` to the Vault `.gitignore` once. */
  ensureVideoGitignore(): Promise<EnsureVideoGitignoreResult>;
}

export interface TaskAssignProjectInput {
  taskIds: string[];
  projectId: string | null;
  /** Optional new project name; main reuses an existing same-name active project first. */
  newProjectName?: string | null;
}

export interface TaskAssignProjectResult {
  ok: boolean;
  updated?: number;
  projectId?: string | null;
  projectName?: string | null;
  error?: string;
}

export interface TaskSetArchivedInput {
  taskIds: string[];
  archived: boolean;
}

export interface TaskSetArchivedResult {
  ok: boolean;
  updated?: number;
  error?: string;
}

/** Chrome extension pairing token preload surface (Item 241). */
export interface AgentPairingBridgeApi {
  getPairingToken(): Promise<PairingTokenInfo>;
  rotatePairingToken(): Promise<PairingTokenInfo>;
}

/** Obsidian SR + FSRS-4.5 flashcards preload surface (w32). */
export interface FlashcardsBridgeApi {
  sync(input?: FlashcardsSyncInput): Promise<SyncVaultResult>;
  summary(): Promise<FlashcardsSummary>;
  listDecks(): Promise<FlashcardDeckSummary[]>;
  listDue(options?: ListDueCardsOptions): Promise<FlashcardRecord[]>;
  getCard(id: string): Promise<FlashcardRecord | null>;
  review(input: SubmitReviewInput): Promise<SubmitReviewResult>;
  submitReview(input: SubmitReviewInput): Promise<SubmitReviewResult>;
  exportAnkiTsv(options?: ExportAnkiTsvOptions): Promise<string>;
  listReviews(cardId?: string): Promise<FlashcardReviewLog[]>;
  listCards(options?: ListDueCardsOptions): Promise<FlashcardRecord[]>;
}

// `StudyDeskApi` lives in `./api`; augment it here (type-only) so the preload
// bridge typed as `StudyDeskApi` exposes the v0.7.5 surfaces.
declare module './api' {
  interface StudyDeskApi {
    agent: AgentPairingBridgeApi;
    retryCardTranscribe(cardId: string): Promise<CardRetryTranscribeResult>;
    getCardById(cardId: string): Promise<CardDto | null>;
    insertInlineImageCard(input: InsertInlineImageCardInput): Promise<InsertInlineImageCardResult>;
    flashcards: FlashcardsBridgeApi;
    syncLessonNoteRefs?(payload: LessonNoteSyncRefsPayload): Promise<boolean>;
    prepareQueue?: PrepareQueueBridgeApi;
  }
}

export type {
  PrepareBatchCounts,
  PrepareBatchItemRecord,
  PrepareBatchItemRoute,
  PrepareBatchItemStatus,
  PrepareBatchReasonCode,
  PrepareBatchRecord,
  PrepareBatchStatus,
  PrepareBatchView,
  PrepareQueueActionResult,
  PrepareQueueBridgeApi,
  PrepareQueueChangedEvent,
  PrepareQueueEnqueueInput,
  PrepareQueueEnqueueResult
};

export type {
  AiDraftResult,
  DistillTask,
  DistillTaskActionResult,
  EndpointTestDraft,
  EndpointTestKind,
  KbReindexResult,
  KbSearchResult,
  KbStatus,
  LessonNoteActionResult,
  LessonNoteRecord,
  PickLocalVideoResult,
  PluginHealth,
  PluginId,
  PromoteManualSessionInput,
  PublishAiDraftInput,
  PublicStudyDeskSettings,
  SaveLessonNoteInput,
  SaveLessonNoteToVaultInput,
  SettingsSummary,
  SettingsUpdateResult,
  StartWebDistillInput,
  SubmitLocalVideoInput,
  TestEndpointResult,
  UpdateDistillTaskInput,
  UpdateSettingsInput,
  ViewportBounds,
  WebAnnotation,
  WebOpCommand,
  WebOpResult
};

export type {
  ExportAnkiTsvOptions,
  FlashcardDeckSummary,
  FlashcardRecord,
  FlashcardReviewLog,
  FlashcardsSummary,
  ListDueCardsOptions,
  SubmitReviewInput,
  SubmitReviewResult,
  SyncVaultOptions,
  SyncVaultResult
} from './flashcards';

export type {
  BatchDeleteTaskFrameItem,
  BatchDeleteTaskFramesResult,
  DeleteTaskFrameResult,
  TaskFrameThumb,
  TaskMaterialSnapshot
} from './taskInspector';

export type { GapBackfillStartResult, TaskCoverageReport } from './backfill';

export type {
  DistillPipelineRecord,
  PipelineCatalog,
  PipelineMutationResult,
  PipelineRetryInput,
  PipelineRunInput,
  PipelineRunRecord,
  PipelineRunResult,
  PipelineRunStatus,
  PipelineSaveInput,
  PipelineStep,
  PipelineStepKind,
  PipelineStepRun,
  PipelineStepRunStatus,
  PipelineValidateInput,
  PipelineValidationIssue,
  PipelineValidationResult
} from './pipeline';

export const IPC = {
  State: 'app:state',
  PlaybackTick: 'app:playback-tick',
  Cards: 'app:cards',
  FocusNote: 'app:focus-note',
  Toast: 'app:toast',
  AudioGrabRequest: 'audio:grab-request',
  OpenUrlEditor: 'app:open-url-editor',
  UiCommand: 'app:ui-command',
  ShortcutTriggered: 'app:shortcut-triggered',
  ShortcutCaptureActive: 'app:shortcut-capture-active',
  UiZoomAdjust: 'ui:zoom-adjust',
  NotesRead: 'notes:read',
  Snapshot: 'app:snapshot',
  SelectionStart: 'selection:start',
  CaptureVideoFrame: 'capture:video-frame',
  AudioRequestGrab: 'audio:request-grab',
  CardSaveNote: 'card:save-note',
  CardDelete: 'card:delete',
  CardsSelectDay: 'cards:select-day',
  CardSeek: 'card:seek',
  CourseOpen: 'course:open',
  CourseReload: 'course:reload',
  CourseSetBounds: 'course:set-bounds',
  CourseWebOp: 'course:web-op',
  AudioSubmit: 'audio:submit',
  CardSetCurrent: 'card:set-current',
  CardOrganize: 'card:organize',
  AudioStateReport: 'audio:state-report',
  SelectionComplete: 'selection:complete',
  SelectionCancel: 'selection:cancel',
  SelectorReset: 'selector:reset',
  NotesExport: 'notes:export',
  NotesCopyText: 'notes:copy-text',
  NotesReveal: 'notes:reveal',
  NotesRevealFile: 'notes:reveal-file',
  AgentInfo: 'agent:info',
  AgentCheck: 'agent:check',
  AgentGetPairingToken: 'agent:get-pairing-token',
  AgentRotatePairingToken: 'agent:rotate-pairing-token',
  TasksList: 'tasks:list',
  TasksVideoAction: 'tasks:video-action',
  TasksRelinkLocalVideo: 'tasks:relink-local-video',
  TasksOpenWebSource: 'tasks:open-web-source',
  VaultEnsureVideoGitignore: 'vault:ensure-video-gitignore',
  TasksPickLocalVideo: 'tasks:pick-local-video',
  TasksSubmitLocalVideo: 'tasks:submit-local-video',
  TasksStartWebDistill: 'tasks:start-web-distill',
  TasksStopWebDistill: 'tasks:stop-web-distill',
  TasksInspect: 'tasks:inspect',
  TasksFrameThumbs: 'tasks:frame-thumbs',
  TasksDeleteFrame: 'tasks:delete-frame',
  TasksDeleteFrames: 'tasks:delete-frames',
  TasksSetFrameValues: 'tasks:set-frame-values',
  TasksAddFrame: 'tasks:add-frame',
  TasksGetCoverage: 'tasks:get-coverage',
  TasksStartBackfill: 'tasks:start-backfill',
  TasksFinishPreparation: 'tasks:finish-preparation',
  DistillAudioChunk: 'tasks:submit-audio-chunk',
  DistillAudioFlush: 'tasks:flush-audio',
  TasksPromoteManual: 'tasks:promote-manual',
  TasksUpdate: 'tasks:update',
  TasksDelete: 'tasks:delete',
  TasksAssignProject: 'tasks:assign-project',
  TasksSetArchived: 'tasks:set-archived',
  PipelineList: 'pipeline:list',
  PipelineSave: 'pipeline:save',
  PipelineDelete: 'pipeline:delete',
  PipelineSelect: 'pipeline:select',
  PipelineValidate: 'pipeline:validate',
  PipelineRun: 'pipeline:run',
  PipelineRetry: 'pipeline:retry',
  AnnotationsList: 'annotations:list',
  AnnotationsDelete: 'annotations:delete',
  PluginsStatus: 'plugins:status',
  WindowOpenModule: 'window:open-module',
  ChromeExtensionReveal: 'chrome-ext:reveal',
  VaultPickDir: 'vault:pick-dir',
  AppRelaunch: 'app:relaunch',
  FrameFeedbackGetStats: 'frameFeedback.getStats',
  FrameFeedbackOpenDir: 'frameFeedback.openDir',
  FrameFeedbackExportDataset: 'frameFeedback.exportDataset',
  FrameFeedbackClear: 'frameFeedback.clear',
  SettingsGet: 'settings:get',
  SettingsUpdate: 'settings:update',
  SettingsTestEndpoint: 'settings:test-endpoint',
  LessonNoteGet: 'lesson-note:get',
  LessonNoteSave: 'lesson-note:save',
  LessonNoteSyncRefs: 'lesson-note:sync-refs',
  LessonNoteList: 'lesson-note:list',
  LessonNoteSaveToVault: 'lesson-note:save-to-vault',
  KbStatus: 'kb:status',
  KbReindex: 'kb:reindex',
  KbSearch: 'kb:search',
  TasksRunOfflineAsr: 'tasks:run-offline-asr',
  TasksAiDraft: 'tasks:ai-draft',
  TasksAiDraftRead: 'tasks:ai-draft-read',
  TasksAiDraftPublish: 'tasks:ai-draft-publish',
  CardRetryTranscribe: 'card:retry-transcribe',
  CardGetById: 'card:get-by-id',
  CardInsertInlineImage: 'card:insert-inline-image',
  // Flashcards channels — must stay byte-identical to FLASHCARDS_IPC_CHANNELS.
  FlashcardsSummary: 'flashcards:summary',
  FlashcardsListDecks: 'flashcards:list-decks',
  FlashcardsListDue: 'flashcards:list-due',
  FlashcardsGetCard: 'flashcards:get-card',
  FlashcardsSync: 'flashcards:sync',
  FlashcardsSubmitReview: 'flashcards:submit-review',
  FlashcardsExportAnki: 'flashcards:export-anki',
  FlashcardsListReviews: 'flashcards:list-reviews',
  PracticeV3Changed: 'practice-v3:changed',
  AudioOutputMuteChanged: 'audio:output-mute-changed',
  DistillManualStop: 'tasks:distill-manual-stop',
  CourseEditableFocus: 'course:editable-focus',
  // PDF / PPT module channels — must stay byte-identical to PDF_PPT_IPC_CHANNELS.
  PdfPick: 'pdf:pick',
  PdfImport: 'pdf:import',
  PdfList: 'pdf:list',
  PdfDelete: 'pdf:delete',
  PdfRenderPage: 'pdf:render-page',
  PdfSaveExcerpt: 'pdf:save-excerpt',
  PdfListExcerpts: 'pdf:list-excerpts',
  PdfDeleteExcerpt: 'pdf:delete-excerpt',
  PdfPromoteTask: 'pdf:promote-task',
  PdfPromoteExcerptV3: 'pdf:promote-excerpt-v3',
  // Practice module channels — must stay byte-identical to PRACTICE_IPC_CHANNELS.
  PracticeSummary: 'practice:summary',
  PracticeListQuestions: 'practice:list-questions',
  PracticeCreateQuestion: 'practice:create-question',
  PracticeUpdateQuestion: 'practice:update-question',
  PracticeDeleteQuestion: 'practice:delete-question',
  PracticeGeneratePaper: 'practice:generate-paper',
  PracticeListPapers: 'practice:list-papers',
  PracticeGetPaper: 'practice:get-paper',
  PracticeSubmitAttempt: 'practice:submit-attempt',
  PracticeCorrectAttempt: 'practice:correct-attempt',
  PracticeListAttempts: 'practice:list-attempts',
  PracticeCompletePaper: 'practice:complete-paper',
  PracticeExportPaper: 'practice:export-paper',
  PracticeV2Dashboard: PRACTICE_V2_IPC.dashboard,
  PracticeV2StartSession: PRACTICE_V2_IPC.startSession,
  PracticeV2PaperProgress: PRACTICE_V2_IPC.getPaperProgress,
  PracticeV2PaperReview: PRACTICE_V2_IPC.getPaperReview,
  PracticeV2SaveProgress: PRACTICE_V2_IPC.saveItemProgress,
  PracticeV2SkipItem: PRACTICE_V2_IPC.skipItem,
  PracticeV2FinishPaper: PRACTICE_V2_IPC.finishPaper,
  PracticeV2SubmitAttempt: PRACTICE_V2_IPC.submitAttempt,
  PracticeV2CorrectAttempt: PRACTICE_V2_IPC.correctAttempt,
  PracticeV2ListQuestions: PRACTICE_V2_IPC.listQuestions,
  PracticeV2QuestionDetail: PRACTICE_V2_IPC.getQuestionDetail,
  PracticeV2CreateQuestion: PRACTICE_V2_IPC.createQuestion,
  PracticeV2UpdateQuestion: PRACTICE_V2_IPC.updateQuestion,
  PracticeV2AppendQuestionNote: PRACTICE_V2_IPC.appendQuestionNote,
  PracticeV2ArchiveQuestion: PRACTICE_V2_IPC.archiveQuestion,
  PracticeV2GetPrefs: PRACTICE_V2_IPC.getPrefs,
  PracticeV2SetPrefs: PRACTICE_V2_IPC.setPrefs,
  PracticeV2ResolveEvidence: PRACTICE_V2_IPC.resolveEvidence,
  PracticeV2StagePrivateImage: PRACTICE_V2_IPC.stagePrivateImage,
  PracticeV2CommitPrivateImage: PRACTICE_V2_IPC.commitPrivateImage,
  PracticeV2PreviewSheet: PRACTICE_V2_IPC.previewSheet,
  PracticeV2ExportSheet: PRACTICE_V2_IPC.exportSheet,
  PracticeV2OpenEvidence: PRACTICE_V2_IPC.openEvidence,
  PracticeV2RevealExport: PRACTICE_V2_IPC.revealExport,
  PracticeV2Navigate: PRACTICE_V2_IPC.navigate,
  // StudyDesk 「研习案头」 home desk channels — byte-identical to DESK_IPC_CHANNELS.
  DeskSnapshot: DESK_IPC_CHANNELS.snapshot,
  DeskListProjectSummaries: DESK_IPC_CHANNELS.listProjectSummaries,
  DeskPickLocal: DESK_IPC_CHANNELS.pickLocal,
  DeskListVaultVideos: DESK_IPC_CHANNELS.listVaultVideos,
  DeskAddBatch: DESK_IPC_CHANNELS.addBatch,
  DeskUpdateItem: DESK_IPC_CHANNELS.updateItem,
  DeskHideItem: DESK_IPC_CHANNELS.hideItem,
  DeskMoveItems: DESK_IPC_CHANNELS.moveItems,
  DeskRefreshTitle: DESK_IPC_CHANNELS.refreshTitle,
  DeskSaveProject: DESK_IPC_CHANNELS.saveProject,
  DeskArchiveProject: DESK_IPC_CHANNELS.archiveProject,
  DeskStartDistill: DESK_IPC_CHANNELS.startDistill,
  DeskOpenSource: DESK_IPC_CHANNELS.openSource,
  DeskOpenNote: DESK_IPC_CHANNELS.openNote,
  // Main -> renderer desk notifications (one-way; not request handlers).
  StudyDeskChanged: DESK_EVENT_CHANNELS.changed,
  StudyDeskAction: DESK_EVENT_CHANNELS.action,
  // Unified batch background prepare queue (Item 310 Phase 1 / A1).
  PrepareQueueList: 'prepareQueue:list',
  PrepareQueueEnqueue: 'prepareQueue:enqueue',
  PrepareQueuePause: 'prepareQueue:pause',
  PrepareQueueResume: 'prepareQueue:resume',
  PrepareQueueCancel: 'prepareQueue:cancel',
  PrepareQueueRetryItem: 'prepareQueue:retryItem',
  PrepareQueueDismissBatch: 'prepareQueue:dismissBatch',
  PrepareQueueChanged: 'prepareQueue:changed'
} as const;
