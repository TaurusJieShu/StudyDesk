import type { FrameFeedbackExportResult, FrameFeedbackStats } from './frameFeedback';
import type { VaultWorkspaceApi } from './vaultWorkspace';
import type { Rect } from '../entities/card/geometry';
import type { ModuleId, ViewportBounds } from './modules';
import type { OrganizeResult } from './organize';
import type {
  PipelineCatalog,
  PipelineMutationResult,
  PipelineRunInput,
  PipelineRunResult,
  PipelineSaveInput,
  PipelineValidateInput,
  PipelineValidationResult
} from './pipeline';
import type { PdfPptApi } from './pdfPpt';
import type { PracticeApi } from './practice';
import type { PracticeV3Bridge } from './practiceV3Contract';
import type { PracticeV2Bridge } from './practiceV2';
import type { DeskBridgeApi } from './studyDeskHomeContract';
import type {
  AgentCheckResult,
  AgentInfo,
  AiDraftResult,
  AppState,
  AudioGrabRequest,
  AudioStateReport,
  AudioSubmitPayload,
  AudioSubmitResult,
  CardDeleteOptions,
  CardDeleteResult,
  CardDto,
  CardSeekInput,
  CardsPayload,
  PlaybackTickPayload,
  CourseOpenRequest,
  CourseOpenResult,
  DistillAudioChunkPayload,
  DistillAudioChunkResult,
  DistillTask,
  DistillTaskActionResult,
  EndpointTestDraft,
  EndpointTestKind,
  FocusNotePayload,
  KbReindexResult,
  KbSearchResult,
  KbStatus,
  LessonNoteActionResult,
  LessonNoteRecord,
  NotesExportPayload,
  NotesExportResponse,
  OpenModuleWindowResult,
  PickLocalVideoResult,
  PluginHealth,
  PromoteManualSessionInput,
  PublishAiDraftInput,
  PublicStudyDeskSettings,
  SaveLessonNoteInput,
  SaveLessonNoteToVaultInput,
  SettingsUpdateResult,
  SnapshotPayload,
  StartWebDistillInput,
  SubmitLocalVideoInput,
  TestEndpointResult,
  ToastPayload,
  TasksBridgeApi,
  TaskAssignProjectInput,
  TaskAssignProjectResult,
  TaskSetArchivedInput,
  TaskSetArchivedResult,
  UiShellCommand,
  ShortcutTriggerPayload,
  UpdateDistillTaskInput,
  UpdateSettingsInput,
  InsertInlineImageCardInput,
  InsertInlineImageCardResult,
  VaultNoteReadResult,
  VaultNoteRevealResult,
  WebAnnotation,
  WebOpCommand,
  WebOpResult,
  ZoomAdjustRequest,
  ZoomAdjustResult
} from './ipc';

export type {
  CourseOpenPositionRequest,
  CourseOpenRequest,
  CourseOpenResult,
  CourseOpenStatus
} from './ipc';

export interface CardSaveNoteResult {
  ok: boolean;
  writeMs: number;
  error?: string;
}

export interface StudyDeskApi {
  getPathForFile?(file: File): string | null;
  vaultWorkspace?: VaultWorkspaceApi;
  /** StudyDesk 「研习案头」 home desk bridge (typed methods + change/action events). */
  desk: DeskBridgeApi;
  /** Task material inspector, source actions and local-video Vault maintenance. */
  tasks: TasksBridgeApi;
  getSnapshot(): Promise<SnapshotPayload>;
  onState(listener: (state: AppState) => void): () => void;
  onPlaybackTick?(listener: (payload: PlaybackTickPayload) => void): () => void;
  onCards(listener: (payload: CardsPayload) => void): () => void;
  onFocusNote(listener: (payload: FocusNotePayload) => void): () => void;
  onToast(listener: (payload: ToastPayload) => void): () => void;
  onAudioGrabRequest(listener: (payload: AudioGrabRequest) => void): () => void;
  onOpenUrlEditor(listener: () => void): () => void;
  onUiCommand?(listener: (command: UiShellCommand) => void): () => void;
  onShortcutTriggered?(listener: (payload: ShortcutTriggerPayload) => void): () => void;
  setShortcutCaptureActive?(active: boolean): Promise<void>;
  adjustZoom?(request: ZoomAdjustRequest): Promise<ZoomAdjustResult>;
  readVaultNote?(relPath: string): Promise<VaultNoteReadResult>;
  revealVaultNote(relPath: string): Promise<VaultNoteRevealResult>;
  startSelection(): Promise<boolean>;
  captureVideoFrame?(): Promise<boolean>;
  requestAudioGrab(): Promise<boolean>;
  saveNote(cardId: string, note: string): Promise<CardSaveNoteResult>;
  deleteCard(cardId: string, options?: CardDeleteOptions): Promise<CardDeleteResult>;
  selectDay(day: string): Promise<CardsPayload>;
  organizeCard(cardId: string): Promise<OrganizeResult>;
  setCurrentCard(cardId: string): void;
  seek(target: CardSeekInput): void;
  openCourse(input: CourseOpenRequest): Promise<CourseOpenResult>;
  reloadCourse(): void;
  setCourseBounds(bounds: ViewportBounds): void;
  runWebOp(command: WebOpCommand): Promise<WebOpResult>;
  submitAudio(payload: AudioSubmitPayload): Promise<AudioSubmitResult>;
  reportAudioState(report: AudioStateReport): void;
  exportNotes(payload: NotesExportPayload): Promise<NotesExportResponse>;
  copyText(text: string): Promise<boolean>;
  revealPath(targetPath: string): void;
  getCardById(cardId: string): Promise<CardDto | null>;
  insertInlineImageCard(input: InsertInlineImageCardInput): Promise<InsertInlineImageCardResult>;
  getAgentInfo(): Promise<AgentInfo>;
  checkAgent(): Promise<AgentCheckResult>;
  listTasks(): Promise<DistillTask[]>;
  pickLocalVideo(): Promise<PickLocalVideoResult & { filePaths?: string[] }>;
  submitLocalVideo(input: SubmitLocalVideoInput): Promise<DistillTaskActionResult>;
  startWebDistill(input: StartWebDistillInput): Promise<DistillTaskActionResult>;
  stopWebDistill(): Promise<{ ok: boolean; stoppedTaskId: string | null }>;
  submitDistillAudioChunk?(payload: DistillAudioChunkPayload): Promise<DistillAudioChunkResult>;
  onDistillAudioFlush?(
    listener: (payload: { taskId: string; reason?: string }) => void
  ): () => void;
  onDistillManualStop?(
    listener: (payload: {
      url: string;
      mediaKey?: string | null;
      videoId?: string | null;
      stopped: boolean;
    }) => void
  ): () => void;
  promoteManualSession(input: PromoteManualSessionInput): Promise<DistillTaskActionResult>;
  updateTask(input: UpdateDistillTaskInput): Promise<DistillTaskActionResult>;
  deleteTask(taskId: string): Promise<{ ok: boolean; error?: string }>;
  assignTasksProject(input: TaskAssignProjectInput): Promise<TaskAssignProjectResult>;
  setTasksArchived(input: TaskSetArchivedInput): Promise<TaskSetArchivedResult>;
  /** Configurable one-click distillation pipelines (schemes, validation, runs). */
  listPipelines?(): Promise<PipelineCatalog>;
  savePipeline?(input: PipelineSaveInput): Promise<PipelineMutationResult>;
  deletePipeline?(pipelineId: string): Promise<PipelineMutationResult>;
  selectPipeline?(pipelineId: string): Promise<PipelineMutationResult>;
  validatePipeline?(input: PipelineValidateInput): Promise<PipelineValidationResult>;
  runPipeline?(input: PipelineRunInput): Promise<PipelineRunResult>;
  retryPipelineRun?(runId: string): Promise<PipelineRunResult>;
  listAnnotations(url?: string): Promise<WebAnnotation[]>;
  deleteAnnotation(id: string): Promise<{ ok: boolean }>;
  getPluginsStatus(): Promise<PluginHealth[]>;
  openModuleWindow(moduleId: ModuleId): Promise<OpenModuleWindowResult>;
  revealChromeExtension(): void;
  /** Unified Settings (ASR realtime/offline, OpenAI-compatible APIs, Embedding KB, Appearance). */
  getSettings?(): Promise<PublicStudyDeskSettings>;
  pickVaultDir?(): Promise<{
    ok: boolean;
    vaultDir?: string;
    requiresRestart?: boolean;
    canceled?: boolean;
    error?: string;
  }>;
  relaunchApp?(): Promise<void>;
  frameFeedback?: {
    getStats(): Promise<FrameFeedbackStats>;
    openDir(): Promise<string>;
    exportDataset(): Promise<FrameFeedbackExportResult>;
    clear(): Promise<void>;
  };
  updateSettings?(input: UpdateSettingsInput): Promise<SettingsUpdateResult>;
  testEndpoint?(kind: EndpointTestKind, draft?: EndpointTestDraft): Promise<TestEndpointResult>;
  /** Per-lesson foreground Markdown notes (strictly isolated by canonical lesson URL). */
  getLessonNote?(courseUrl: string): Promise<LessonNoteRecord | null>;
  saveLessonNote?(input: SaveLessonNoteInput): Promise<LessonNoteActionResult>;
  listLessonNotes?(day?: string): Promise<LessonNoteRecord[]>;
  saveLessonNoteToVault?(input: SaveLessonNoteToVaultInput): Promise<LessonNoteActionResult>;
  /** Local Knowledge Base & Embedding semantic/keyword retrieval. */
  getKbStatus?(): Promise<KbStatus>;
  reindexKb?(): Promise<KbReindexResult>;
  searchKb?(query: string, limit?: number): Promise<KbSearchResult>;
  /** Run batch offline ASR for an offline-recorded distill task. */
  runOfflineAsr?(taskId: string): Promise<DistillTaskActionResult>;
  /** Item 301: seal an interrupted web-auto preparation (offline ASR when needed). */
  finishPreparation?(taskId: string): Promise<DistillTaskActionResult>;
  /** Generate an optional AI pre-organized private draft note using user-configured OpenAI-compatible LLM. */
  generateAiDraft?(taskId: string): Promise<AiDraftResult>;
  /** Read a previously generated private AI draft for user review before publishing to Vault. */
  readAiDraft?(taskId: string): Promise<AiDraftResult>;
  /** Explicitly publish a reviewed AI draft into the finished Obsidian Vault. */
  publishAiDraft?(input: PublishAiDraftInput): Promise<AiDraftResult>;
  /** Main -> Renderer signal when course speaker output mute state toggles (triggers live audio stream re-tap). */
  onAudioOutputMuteChanged?(listener: (payload: { muted: boolean }) => void): () => void;
  /** Cut-2 plugin API: PDF / PPT reader & bbox excerpting. */
  pdf: PdfPptApi;
  /** Cut-3 plugin API: Wrong-question practice & spaced review. */
  practice: PracticeApi;
  /** Practice V3 (WQS V1) fast wrong-question workflow bridge. */
  practiceV3: PracticeV3Bridge;
  /** Practice V2 contract (available only when the V2 sidecar initialized). */
  practiceV2?: PracticeV2Bridge;
}

export interface SelectorApi {
  complete(rect: Rect): void;
  cancel(): void;
  onReset(listener: () => void): () => void;
}
