import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import { IPC } from '../shared/ipc';
import { VAULT_WORKSPACE_IPC as VAULT_CHANNELS } from '../shared/vaultWorkspace';
import type {
  VaultChangedEvent,
  VaultCreateFolderRequest,
  VaultCreateNoteRequest,
  VaultExportDocumentRequest,
  VaultMovePreflightRequest,
  VaultMoveRequest,
  VaultRevealRequest,
  VaultSaveDocumentRequest,
  VaultSearchNotesRequest,
  VaultTrashRequest,
  VaultWorkspaceApi
} from '../shared/vaultWorkspace';
import type {
  AddTaskFrameInput,
  AddTaskFrameResult,
  AgentCheckResult,
  AgentInfo,
  AiDraftResult,
  AudioGrabRequest,
  AudioStateReport,
  AudioSubmitPayload,
  AudioSubmitResult,
  CardDeleteOptions,
  CardDeleteResult,
  CardDto,
  CardRetryTranscribeResult,
  CardSeekInput,
  CardsPayload,
  CourseOpenRequest,
  BatchDeleteTaskFramesResult,
  DeleteTaskFrameResult,
  DistillAudioChunkPayload,
  DistillAudioChunkResult,
  DistillTask,
  DistillTaskActionResult,
  EndpointTestDraft,
  EndpointTestKind,
  EnsureVideoGitignoreResult,
  ExportAnkiTsvOptions,
  FocusNotePayload,
  FlashcardDeckSummary,
  FlashcardRecord,
  FlashcardReviewLog,
  FlashcardsSummary,
  FlashcardsSyncInput,
  GapBackfillStartResult,
  InsertInlineImageCardInput,
  InsertInlineImageCardResult,
  KbReindexResult,
  KbSearchResult,
  KbStatus,
  LessonNoteActionResult,
  LessonNoteRecord,
  LessonNoteSyncRefsPayload,
  ListDueCardsOptions,
  NotesExportPayload,
  NotesExportResponse,
  OpenModuleWindowResult,
  PairingTokenInfo,
  PickLocalVideoResult,
  PipelineCatalog,
  PipelineMutationResult,
  PipelineRunInput,
  PipelineRunResult,
  PipelineSaveInput,
  PipelineValidateInput,
  PipelineValidationResult,
  PluginHealth,
  PrepareBatchView,
  PrepareQueueActionResult,
  PrepareQueueBridgeApi,
  PrepareQueueChangedEvent,
  PrepareQueueEnqueueInput,
  PrepareQueueEnqueueResult,
  PromoteManualSessionInput,
  PublishAiDraftInput,
  PublicStudyDeskSettings,
  RelinkLocalVideoResult,
  SaveLessonNoteInput,
  SaveLessonNoteToVaultInput,
  SettingsUpdateResult,
  SnapshotPayload,
  StartWebDistillInput,
  SubmitReviewInput,
  SubmitReviewResult,
  SubmitLocalVideoInput,
  SyncVaultResult,
  TaskCoverageReport,
  TaskAssignProjectInput,
  TaskAssignProjectResult,
  TaskDeleteFrameOptions,
  TaskFrameThumb,
  TaskMaterialSnapshot,
  TaskOpenWebSourceInput,
  TaskOpenWebSourceResult,
  TaskRelinkLocalVideoInput,
  TaskSetArchivedInput,
  TaskSetArchivedResult,
  TaskVideoActionInput,
  TaskVideoActionResult,
  TestEndpointResult,
  ToastPayload,
  UiShellCommand,
  ShortcutTriggerPayload,
  UpdateDistillTaskInput,
  UpdateSettingsInput,
  VaultNoteReadResult,
  VaultNoteRevealResult,
  ViewportBounds,
  WebAnnotation,
  WebOpCommand,
  WebOpResult,
  ZoomAdjustRequest,
  ZoomAdjustResult
} from '../shared/ipc';
import type { CardSaveNoteResult, CourseOpenResult, StudyDeskApi } from '../shared/api';
import {
  DESK_EVENT_CHANNELS,
  DESK_IPC_CHANNELS,
  type DeskActionEvent,
  type DeskActionHookResult,
  type DeskArchiveProjectResult,
  type DeskBatchAddInput,
  type DeskBatchAddResult,
  type DeskBridgeApi,
  type DeskChangedEvent,
  type DeskHideItemResult,
  type DeskProjectSummary,
  type DeskPickLocalResult,
  type DeskSaveProjectInput,
  type DeskSaveProjectResult,
  type DeskStartDistillResult,
  type DeskUpdateItemInput,
  type DeskUpdateItemResult,
  type DeskVaultVideoListResult,
  type StudyDeskSnapshot
} from '../shared/studyDeskHomeContract';
import type { ModuleId } from '../shared/modules';
import type { OrganizeResult } from '../shared/organize';
import type {
  DocumentActionResult,
  DocumentExcerpt,
  DocumentPageRender,
  DocumentRecord,
  ExcerptActionResult,
  ImportDocumentInput,
  PickDocumentResult,
  PromoteExcerptToPracticeV3Result,
  SaveDocumentExcerptInput
} from '../shared/pdfPpt';
import type {
  EvidenceNavigationReceiptV2,
  OpenEvidenceV2Input,
  PracticeV2NavigatePayloadV2,
  RevealExportV2Input,
  RevealExportV2Result
} from '../shared/practiceV2';
import { PRACTICE_V2_IPC } from '../shared/practiceV2';
import { PRACTICE_V3_IPC, type PracticeV3Bridge } from '../shared/practiceV3Contract';
import type {
  AttemptRecord,
  CorrectAttemptInput,
  CorrectionRecord,
  CreateQuestionInput,
  GeneratePaperInput,
  PracticePaper,
  PracticeSummary,
  QuestionFilter,
  QuestionRecord,
  SubmitAttemptInput,
  UpdateQuestionInput
} from '../shared/practice';

function subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
  const wrapped = (_event: IpcRendererEvent, payload: T): void => listener(payload);
  ipcRenderer.on(channel, wrapped);
  return () => {
    ipcRenderer.removeListener(channel, wrapped);
  };
}

const vaultWorkspace: VaultWorkspaceApi = {
  clearStaleLock: (relPath) => ipcRenderer.invoke(VAULT_CHANNELS.ClearStaleLock, relPath),
  patchProperties: (request) => ipcRenderer.invoke(VAULT_CHANNELS.PatchProperties, request),
  savePastedImage: (request) => ipcRenderer.invoke(VAULT_CHANNELS.SavePastedImage, request),
  openInObsidian: (request) => ipcRenderer.invoke(VAULT_CHANNELS.OpenInObsidian, request),
  exportDocument: (request: VaultExportDocumentRequest) =>
    ipcRenderer.invoke(VAULT_CHANNELS.ExportDocument, request),
  tree: () => ipcRenderer.invoke(VAULT_CHANNELS.Tree),
  readDocument: (relPath: string) => ipcRenderer.invoke(VAULT_CHANNELS.ReadDocument, relPath),
  saveDocument: (request: VaultSaveDocumentRequest) =>
    ipcRenderer.invoke(VAULT_CHANNELS.SaveDocument, request),
  createNote: (request: VaultCreateNoteRequest) =>
    ipcRenderer.invoke(VAULT_CHANNELS.CreateNote, request),
  createFolder: (request: VaultCreateFolderRequest) =>
    ipcRenderer.invoke(VAULT_CHANNELS.CreateFolder, request),
  preflightMove: (request: VaultMovePreflightRequest) =>
    ipcRenderer.invoke(VAULT_CHANNELS.PreflightMove, request),
  move: (request: VaultMoveRequest) => ipcRenderer.invoke(VAULT_CHANNELS.Move, request),
  trash: (request: VaultTrashRequest) => ipcRenderer.invoke(VAULT_CHANNELS.Trash, request),
  reveal: (request: VaultRevealRequest) => ipcRenderer.invoke(VAULT_CHANNELS.Reveal, request),
  searchNotes: (request: VaultSearchNotesRequest) =>
    ipcRenderer.invoke(VAULT_CHANNELS.SearchNotes, request),
  onChanged: (listener: (event: VaultChangedEvent) => void) =>
    subscribe<VaultChangedEvent>(VAULT_CHANNELS.ChangedEvent, listener)
};

const desk: DeskBridgeApi = {
  getSnapshot: () => ipcRenderer.invoke(DESK_IPC_CHANNELS.snapshot) as Promise<StudyDeskSnapshot>,
  listProjectSummaries: () =>
    ipcRenderer.invoke(DESK_IPC_CHANNELS.listProjectSummaries) as Promise<DeskProjectSummary[]>,
  pickLocal: (options) =>
    (options
      ? ipcRenderer.invoke(DESK_IPC_CHANNELS.pickLocal, options)
      : ipcRenderer.invoke(DESK_IPC_CHANNELS.pickLocal)) as Promise<DeskPickLocalResult>,
  listVaultVideos: () =>
    ipcRenderer.invoke(DESK_IPC_CHANNELS.listVaultVideos) as Promise<DeskVaultVideoListResult>,
  addBatch: (input: DeskBatchAddInput) =>
    ipcRenderer.invoke(DESK_IPC_CHANNELS.addBatch, input) as Promise<DeskBatchAddResult>,
  updateItem: (input: DeskUpdateItemInput) =>
    ipcRenderer.invoke(DESK_IPC_CHANNELS.updateItem, input) as Promise<DeskUpdateItemResult>,
  hideItem: (itemId: string) =>
    ipcRenderer.invoke(DESK_IPC_CHANNELS.hideItem, itemId) as Promise<DeskHideItemResult>,
  moveItems: (input) => ipcRenderer.invoke(DESK_IPC_CHANNELS.moveItems, input),
  refreshTitle: (input) => ipcRenderer.invoke(DESK_IPC_CHANNELS.refreshTitle, input),
  saveProject: (input: DeskSaveProjectInput) =>
    ipcRenderer.invoke(DESK_IPC_CHANNELS.saveProject, input) as Promise<DeskSaveProjectResult>,
  archiveProject: (projectId: string) =>
    ipcRenderer.invoke(
      DESK_IPC_CHANNELS.archiveProject,
      projectId
    ) as Promise<DeskArchiveProjectResult>,
  startDistill: (itemId: string) =>
    ipcRenderer.invoke(DESK_IPC_CHANNELS.startDistill, itemId) as Promise<DeskStartDistillResult>,
  openSource: (itemId: string) =>
    ipcRenderer.invoke(DESK_IPC_CHANNELS.openSource, itemId) as Promise<DeskActionHookResult>,
  openNote: (itemId: string) =>
    ipcRenderer.invoke(DESK_IPC_CHANNELS.openNote, itemId) as Promise<DeskActionHookResult>,
  onChanged: (listener: (event: DeskChangedEvent) => void) =>
    subscribe<DeskChangedEvent>(DESK_EVENT_CHANNELS.changed, listener),
  onAction: (listener: (event: DeskActionEvent) => void) =>
    subscribe<DeskActionEvent>(DESK_EVENT_CHANNELS.action, listener)
};

const practiceV2 = {
  getDashboardV2: () => ipcRenderer.invoke(PRACTICE_V2_IPC.dashboard),
  startSessionV2: (input: unknown) => ipcRenderer.invoke(PRACTICE_V2_IPC.startSession, input),
  getPaperProgressV2: (paperId: string) =>
    ipcRenderer.invoke(PRACTICE_V2_IPC.getPaperProgress, paperId),
  getPaperReviewV2: (paperId: string) =>
    ipcRenderer.invoke(PRACTICE_V2_IPC.getPaperReview, paperId),
  saveItemProgressV2: (input: unknown) =>
    ipcRenderer.invoke(PRACTICE_V2_IPC.saveItemProgress, input),
  skipItemV2: (input: unknown) => ipcRenderer.invoke(PRACTICE_V2_IPC.skipItem, input),
  finishPaperV2: (input: unknown) => ipcRenderer.invoke(PRACTICE_V2_IPC.finishPaper, input),
  submitAttemptV2: (input: unknown) => ipcRenderer.invoke(PRACTICE_V2_IPC.submitAttempt, input),
  correctAttemptV2: (input: unknown) => ipcRenderer.invoke(PRACTICE_V2_IPC.correctAttempt, input),
  listQuestionsV2: (filter?: unknown) => ipcRenderer.invoke(PRACTICE_V2_IPC.listQuestions, filter),
  getQuestionDetailV2: (questionId: string) =>
    ipcRenderer.invoke(PRACTICE_V2_IPC.getQuestionDetail, questionId),
  createQuestionV2: (input: unknown) => ipcRenderer.invoke(PRACTICE_V2_IPC.createQuestion, input),
  updateQuestionV2: (input: unknown) => ipcRenderer.invoke(PRACTICE_V2_IPC.updateQuestion, input),
  appendQuestionNoteV2: (input: unknown) =>
    ipcRenderer.invoke(PRACTICE_V2_IPC.appendQuestionNote, input),
  archiveQuestionV2: (input: unknown) => ipcRenderer.invoke(PRACTICE_V2_IPC.archiveQuestion, input),
  getPrefsV2: () => ipcRenderer.invoke(PRACTICE_V2_IPC.getPrefs),
  setPrefsV2: (input: unknown) => ipcRenderer.invoke(PRACTICE_V2_IPC.setPrefs, input),
  resolveEvidenceV2: (input: unknown) => ipcRenderer.invoke(PRACTICE_V2_IPC.resolveEvidence, input),
  openEvidenceV2: (input: OpenEvidenceV2Input) =>
    ipcRenderer.invoke(PRACTICE_V2_IPC.openEvidence, input) as Promise<EvidenceNavigationReceiptV2>,
  stagePrivateImageV2: (input: unknown) =>
    ipcRenderer.invoke(PRACTICE_V2_IPC.stagePrivateImage, input),
  commitPrivateImageV2: (input: unknown) =>
    ipcRenderer.invoke(PRACTICE_V2_IPC.commitPrivateImage, input),
  previewSheetV2: (input: unknown) => ipcRenderer.invoke(PRACTICE_V2_IPC.previewSheet, input),
  exportSheetV2: (input: unknown) => ipcRenderer.invoke(PRACTICE_V2_IPC.exportSheet, input),
  revealExportV2: (input: RevealExportV2Input) =>
    ipcRenderer.invoke(PRACTICE_V2_IPC.revealExport, input) as Promise<RevealExportV2Result>,
  onNavigate: (listener: (payload: PracticeV2NavigatePayloadV2) => void) =>
    subscribe<PracticeV2NavigatePayloadV2>(PRACTICE_V2_IPC.navigate, listener)
};

const practiceV3: PracticeV3Bridge = {
  onChanged: (listener) => subscribe(IPC.PracticeV3Changed, listener),
  getOverview: () => ipcRenderer.invoke(PRACTICE_V3_IPC.overview),
  listQuestions: (filter) => ipcRenderer.invoke(PRACTICE_V3_IPC.listQuestions, filter),
  saveQuestions: (input) => ipcRenderer.invoke(PRACTICE_V3_IPC.saveQuestions, input),
  getQuestionContext: (input) => ipcRenderer.invoke(PRACTICE_V3_IPC.getQuestionContext, input),
  createPaper: (input) => ipcRenderer.invoke(PRACTICE_V3_IPC.createPaper, input),
  getPaper: (paperId, options) => ipcRenderer.invoke(PRACTICE_V3_IPC.getPaper, paperId, options),
  saveDraft: (paperId, input) => ipcRenderer.invoke(PRACTICE_V3_IPC.saveDraft, paperId, input),
  uploadAnswerImage: (input) => ipcRenderer.invoke(PRACTICE_V3_IPC.uploadAnswerImage, input),
  submitPaper: (paperId, input) => ipcRenderer.invoke(PRACTICE_V3_IPC.submitPaper, paperId, input),
  recordResults: (paperId, input) =>
    ipcRenderer.invoke(PRACTICE_V3_IPC.recordResults, paperId, input),
  correctAttempt: (paperId, input) =>
    ipcRenderer.invoke(PRACTICE_V3_IPC.correctAttempt, paperId, input),
  listIssues: (filter) => ipcRenderer.invoke(PRACTICE_V3_IPC.listIssues, filter),
  createIssue: (input) => ipcRenderer.invoke(PRACTICE_V3_IPC.createIssue, input),
  updateIssue: (issueId, input) => ipcRenderer.invoke(PRACTICE_V3_IPC.updateIssue, issueId, input),
  getBlackboard: (query) => ipcRenderer.invoke(PRACTICE_V3_IPC.getBlackboard, query),
  manageBlackboard: (input) => ipcRenderer.invoke(PRACTICE_V3_IPC.manageBlackboard, input),
  listTags: (filter) => ipcRenderer.invoke(PRACTICE_V3_IPC.listTags, filter),
  saveTag: (input) => ipcRenderer.invoke(PRACTICE_V3_IPC.saveTag, input),
  listStudySets: (filter) => ipcRenderer.invoke(PRACTICE_V3_IPC.listStudySets, filter),
  saveStudySet: (input) => ipcRenderer.invoke(PRACTICE_V3_IPC.saveStudySet, input),
  manageReview: (input) => ipcRenderer.invoke(PRACTICE_V3_IPC.manageReview, input),
  getAnalytics: (filter) => ipcRenderer.invoke(PRACTICE_V3_IPC.analytics, filter),
  getPreferences: () => ipcRenderer.invoke(PRACTICE_V3_IPC.getPreferences),
  savePreferences: (input) => ipcRenderer.invoke(PRACTICE_V3_IPC.savePreferences, input)
};

const prepareQueue: PrepareQueueBridgeApi = {
  list: () => ipcRenderer.invoke(IPC.PrepareQueueList) as Promise<PrepareBatchView[]>,
  enqueue: (input: PrepareQueueEnqueueInput) =>
    ipcRenderer.invoke(IPC.PrepareQueueEnqueue, input) as Promise<PrepareQueueEnqueueResult>,
  pause: (batchId: string) =>
    ipcRenderer.invoke(IPC.PrepareQueuePause, batchId) as Promise<PrepareQueueActionResult>,
  resume: (batchId: string) =>
    ipcRenderer.invoke(IPC.PrepareQueueResume, batchId) as Promise<PrepareQueueActionResult>,
  cancel: (batchId: string) =>
    ipcRenderer.invoke(IPC.PrepareQueueCancel, batchId) as Promise<PrepareQueueActionResult>,
  retryItem: (itemId: string) =>
    ipcRenderer.invoke(IPC.PrepareQueueRetryItem, itemId) as Promise<PrepareQueueActionResult>,
  dismissBatch: (batchId: string) =>
    ipcRenderer.invoke(IPC.PrepareQueueDismissBatch, batchId) as Promise<PrepareQueueActionResult>,
  onChanged: (listener: (event: PrepareQueueChangedEvent) => void) =>
    subscribe<PrepareQueueChangedEvent>(IPC.PrepareQueueChanged, listener)
};

const api: StudyDeskApi = {
  getPathForFile: (file) => webUtils?.getPathForFile?.(file) || null,
  vaultWorkspace,
  desk,
  prepareQueue,
  getSnapshot: () => ipcRenderer.invoke(IPC.Snapshot) as Promise<SnapshotPayload>,
  onState: (listener) => subscribe(IPC.State, listener),
  onPlaybackTick: (listener) => subscribe(IPC.PlaybackTick, listener),
  onCards: (listener) => subscribe<CardsPayload>(IPC.Cards, listener),
  onFocusNote: (listener) => subscribe<FocusNotePayload>(IPC.FocusNote, listener),
  onToast: (listener) => subscribe<ToastPayload>(IPC.Toast, listener),
  onAudioGrabRequest: (listener) => subscribe<AudioGrabRequest>(IPC.AudioGrabRequest, listener),
  onOpenUrlEditor: (listener) => subscribe(IPC.OpenUrlEditor, () => listener()),
  onUiCommand: (listener) => subscribe<UiShellCommand>(IPC.UiCommand, listener),
  onShortcutTriggered: (listener) =>
    subscribe<ShortcutTriggerPayload>(IPC.ShortcutTriggered, listener),
  setShortcutCaptureActive: (active) =>
    ipcRenderer.invoke(IPC.ShortcutCaptureActive, Boolean(active)) as Promise<void>,
  adjustZoom: (request: ZoomAdjustRequest) =>
    ipcRenderer.invoke(IPC.UiZoomAdjust, request) as Promise<ZoomAdjustResult>,
  readVaultNote: (relPath: string) =>
    ipcRenderer.invoke(IPC.NotesRead, relPath) as Promise<VaultNoteReadResult>,
  revealVaultNote: (relPath: string) =>
    ipcRenderer.invoke(IPC.NotesRevealFile, relPath) as Promise<VaultNoteRevealResult>,
  startSelection: () => ipcRenderer.invoke(IPC.SelectionStart) as Promise<boolean>,
  captureVideoFrame: () => ipcRenderer.invoke(IPC.CaptureVideoFrame) as Promise<boolean>,
  requestAudioGrab: () => ipcRenderer.invoke(IPC.AudioRequestGrab) as Promise<boolean>,
  saveNote: (cardId, note) =>
    ipcRenderer.invoke(IPC.CardSaveNote, { cardId, note }) as Promise<CardSaveNoteResult>,
  deleteCard: (cardId, options?: CardDeleteOptions) =>
    ipcRenderer.invoke(IPC.CardDelete, { cardId, ...(options ?? {}) }) as Promise<CardDeleteResult>,
  selectDay: (day) => ipcRenderer.invoke(IPC.CardsSelectDay, day) as Promise<CardsPayload>,
  organizeCard: (cardId) =>
    ipcRenderer.invoke(IPC.CardOrganize, { cardId }) as Promise<OrganizeResult>,
  setCurrentCard: (cardId) => ipcRenderer.send(IPC.CardSetCurrent, cardId),
  seek: (target: CardSeekInput) => ipcRenderer.send(IPC.CardSeek, target),
  openCourse: (input: CourseOpenRequest) =>
    ipcRenderer.invoke(IPC.CourseOpen, input) as Promise<CourseOpenResult>,
  reloadCourse: () => ipcRenderer.send(IPC.CourseReload),
  setCourseBounds: (bounds: ViewportBounds) => ipcRenderer.send(IPC.CourseSetBounds, bounds),
  runWebOp: (command: WebOpCommand) =>
    ipcRenderer.invoke(IPC.CourseWebOp, command) as Promise<WebOpResult>,
  submitAudio: (payload: AudioSubmitPayload) =>
    ipcRenderer.invoke(IPC.AudioSubmit, payload) as Promise<AudioSubmitResult>,
  reportAudioState: (report: AudioStateReport) => ipcRenderer.send(IPC.AudioStateReport, report),
  exportNotes: (payload: NotesExportPayload) =>
    ipcRenderer.invoke(IPC.NotesExport, payload) as Promise<NotesExportResponse>,
  copyText: (text: string) => ipcRenderer.invoke(IPC.NotesCopyText, text) as Promise<boolean>,
  revealPath: (targetPath: string) => ipcRenderer.send(IPC.NotesReveal, targetPath),
  getCardById: (cardId: string) =>
    ipcRenderer.invoke(IPC.CardGetById, cardId) as Promise<CardDto | null>,
  insertInlineImageCard: (input: InsertInlineImageCardInput) =>
    ipcRenderer.invoke(IPC.CardInsertInlineImage, input) as Promise<InsertInlineImageCardResult>,
  getAgentInfo: () => ipcRenderer.invoke(IPC.AgentInfo) as Promise<AgentInfo>,
  checkAgent: () => ipcRenderer.invoke(IPC.AgentCheck) as Promise<AgentCheckResult>,
  listTasks: () => ipcRenderer.invoke(IPC.TasksList) as Promise<DistillTask[]>,
  pickLocalVideo: () =>
    ipcRenderer.invoke(IPC.TasksPickLocalVideo) as Promise<
      PickLocalVideoResult & { filePaths?: string[] }
    >,
  submitLocalVideo: (input: SubmitLocalVideoInput) =>
    ipcRenderer.invoke(IPC.TasksSubmitLocalVideo, input) as Promise<DistillTaskActionResult>,
  startWebDistill: (input: StartWebDistillInput) =>
    ipcRenderer.invoke(IPC.TasksStartWebDistill, input) as Promise<DistillTaskActionResult>,
  stopWebDistill: () =>
    ipcRenderer.invoke(IPC.TasksStopWebDistill) as Promise<{
      ok: boolean;
      stoppedTaskId: string | null;
    }>,
  submitDistillAudioChunk: (payload: DistillAudioChunkPayload) =>
    ipcRenderer.invoke(IPC.DistillAudioChunk, payload) as Promise<DistillAudioChunkResult>,
  onDistillAudioFlush: (listener) =>
    subscribe<{ taskId: string; reason?: string }>(IPC.DistillAudioFlush, listener),
  onDistillManualStop: (listener) =>
    subscribe<{
      url: string;
      mediaKey?: string | null;
      videoId?: string | null;
      stopped: boolean;
    }>(IPC.DistillManualStop, listener),
  promoteManualSession: (input: PromoteManualSessionInput) =>
    ipcRenderer.invoke(IPC.TasksPromoteManual, input) as Promise<DistillTaskActionResult>,
  updateTask: (input: UpdateDistillTaskInput) =>
    ipcRenderer.invoke(IPC.TasksUpdate, input) as Promise<DistillTaskActionResult>,
  deleteTask: (taskId: string) =>
    ipcRenderer.invoke(IPC.TasksDelete, taskId) as Promise<{ ok: boolean; error?: string }>,
  assignTasksProject: (input: TaskAssignProjectInput) =>
    ipcRenderer.invoke(IPC.TasksAssignProject, input) as Promise<TaskAssignProjectResult>,
  setTasksArchived: (input: TaskSetArchivedInput) =>
    ipcRenderer.invoke(IPC.TasksSetArchived, input) as Promise<TaskSetArchivedResult>,
  listPipelines: () => ipcRenderer.invoke(IPC.PipelineList) as Promise<PipelineCatalog>,
  savePipeline: (input: PipelineSaveInput) =>
    ipcRenderer.invoke(IPC.PipelineSave, input) as Promise<PipelineMutationResult>,
  deletePipeline: (pipelineId: string) =>
    ipcRenderer.invoke(IPC.PipelineDelete, pipelineId) as Promise<PipelineMutationResult>,
  selectPipeline: (pipelineId: string) =>
    ipcRenderer.invoke(IPC.PipelineSelect, pipelineId) as Promise<PipelineMutationResult>,
  validatePipeline: (input: PipelineValidateInput) =>
    ipcRenderer.invoke(IPC.PipelineValidate, input) as Promise<PipelineValidationResult>,
  runPipeline: (input: PipelineRunInput) =>
    ipcRenderer.invoke(IPC.PipelineRun, input) as Promise<PipelineRunResult>,
  retryPipelineRun: (runId: string) =>
    ipcRenderer.invoke(IPC.PipelineRetry, runId) as Promise<PipelineRunResult>,
  listAnnotations: (url?: string) =>
    ipcRenderer.invoke(IPC.AnnotationsList, url) as Promise<WebAnnotation[]>,
  deleteAnnotation: (id: string) =>
    ipcRenderer.invoke(IPC.AnnotationsDelete, id) as Promise<{ ok: boolean }>,
  getPluginsStatus: () => ipcRenderer.invoke(IPC.PluginsStatus) as Promise<PluginHealth[]>,
  openModuleWindow: (moduleId: ModuleId) =>
    ipcRenderer.invoke(IPC.WindowOpenModule, moduleId) as Promise<OpenModuleWindowResult>,
  revealChromeExtension: () => ipcRenderer.send(IPC.ChromeExtensionReveal),
  pickVaultDir: () => ipcRenderer.invoke(IPC.VaultPickDir),
  relaunchApp: () => ipcRenderer.invoke(IPC.AppRelaunch),
  frameFeedback: {
    getStats: () => ipcRenderer.invoke(IPC.FrameFeedbackGetStats),
    openDir: () => ipcRenderer.invoke(IPC.FrameFeedbackOpenDir),
    exportDataset: () => ipcRenderer.invoke(IPC.FrameFeedbackExportDataset),
    clear: () => ipcRenderer.invoke(IPC.FrameFeedbackClear)
  },
  getSettings: () => ipcRenderer.invoke(IPC.SettingsGet) as Promise<PublicStudyDeskSettings>,
  updateSettings: (input: UpdateSettingsInput) =>
    ipcRenderer.invoke(IPC.SettingsUpdate, input) as Promise<SettingsUpdateResult>,
  testEndpoint: (kind: EndpointTestKind, draft?: EndpointTestDraft) =>
    ipcRenderer.invoke(
      IPC.SettingsTestEndpoint,
      draft ? { kind, draft } : kind
    ) as Promise<TestEndpointResult>,
  getLessonNote: (courseUrl: string) =>
    ipcRenderer.invoke(IPC.LessonNoteGet, courseUrl) as Promise<LessonNoteRecord | null>,
  saveLessonNote: (input: SaveLessonNoteInput) =>
    ipcRenderer.invoke(IPC.LessonNoteSave, input) as Promise<LessonNoteActionResult>,
  syncLessonNoteRefs: (payload: LessonNoteSyncRefsPayload) =>
    ipcRenderer.invoke(IPC.LessonNoteSyncRefs, payload) as Promise<boolean>,
  listLessonNotes: (day?: string) =>
    ipcRenderer.invoke(IPC.LessonNoteList, day) as Promise<LessonNoteRecord[]>,
  saveLessonNoteToVault: (input: SaveLessonNoteToVaultInput) =>
    ipcRenderer.invoke(IPC.LessonNoteSaveToVault, input) as Promise<LessonNoteActionResult>,
  getKbStatus: () => ipcRenderer.invoke(IPC.KbStatus) as Promise<KbStatus>,
  reindexKb: () => ipcRenderer.invoke(IPC.KbReindex) as Promise<KbReindexResult>,
  searchKb: (query: string, limit?: number) =>
    ipcRenderer.invoke(IPC.KbSearch, { query, limit }) as Promise<KbSearchResult>,
  runOfflineAsr: (taskId: string) =>
    ipcRenderer.invoke(IPC.TasksRunOfflineAsr, taskId) as Promise<DistillTaskActionResult>,
  finishPreparation: (taskId: string) =>
    ipcRenderer.invoke(IPC.TasksFinishPreparation, taskId) as Promise<DistillTaskActionResult>,
  generateAiDraft: (taskId: string) =>
    ipcRenderer.invoke(IPC.TasksAiDraft, taskId) as Promise<AiDraftResult>,
  readAiDraft: (taskId: string) =>
    ipcRenderer.invoke(IPC.TasksAiDraftRead, taskId) as Promise<AiDraftResult>,
  publishAiDraft: (input: PublishAiDraftInput) =>
    ipcRenderer.invoke(IPC.TasksAiDraftPublish, input) as Promise<AiDraftResult>,
  onAudioOutputMuteChanged: (listener) =>
    subscribe<{ muted: boolean }>(IPC.AudioOutputMuteChanged, listener),
  tasks: {
    inspect: (taskId: string) =>
      ipcRenderer.invoke(IPC.TasksInspect, taskId) as Promise<TaskMaterialSnapshot>,
    frameThumbs: (taskIds: string[], maxPerTask?: number) =>
      ipcRenderer.invoke(IPC.TasksFrameThumbs, taskIds, maxPerTask) as Promise<
        Record<string, TaskFrameThumb[]>
      >,
    deleteFrame: (taskId: string, cardId: string, options?: TaskDeleteFrameOptions) =>
      options?.recoveryRefsOk === false
        ? (Promise.resolve({
            ok: false,
            taskId,
            cardId,
            remainingFrames: 0,
            error: '无法读取本地恢复稿引用，已拒绝删除该截图，请重试'
          }) as Promise<DeleteTaskFrameResult>)
        : (ipcRenderer.invoke(IPC.TasksDeleteFrame, {
            taskId,
            cardId,
            recoveryRefsOk: options?.recoveryRefsOk === true,
            ...(options?.activeNoteRefs && options.activeNoteRefs.length > 0
              ? { activeNoteRefs: options.activeNoteRefs }
              : {})
          }) as Promise<DeleteTaskFrameResult>),
    setFrameValues: (input) => ipcRenderer.invoke(IPC.TasksSetFrameValues, input),
    deleteFrames: (taskId: string, cardIds: string[], options?: TaskDeleteFrameOptions) =>
      options?.recoveryRefsOk === false
        ? Promise.resolve({
            ok: false,
            taskId,
            okCount: 0,
            failCount: cardIds.length,
            deletedCardIds: [],
            failedCardIds: [...cardIds],
            remainingFrames: 0,
            results: cardIds.map((cardId) => ({
              cardId,
              ok: false,
              error: '无法读取本地恢复稿引用，已拒绝删除该截图，请重试'
            })),
            error: '无法读取本地恢复稿引用，已拒绝删除该截图，请重试'
          })
        : (ipcRenderer.invoke(IPC.TasksDeleteFrames, {
            taskId,
            cardIds,
            recoveryRefsOk: options?.recoveryRefsOk === true,
            ...(options?.activeNoteRefs && options.activeNoteRefs.length > 0
              ? { activeNoteRefs: options.activeNoteRefs }
              : {})
          }) as Promise<BatchDeleteTaskFramesResult>),
    addFrame: (input: AddTaskFrameInput) =>
      ipcRenderer.invoke(IPC.TasksAddFrame, input) as Promise<AddTaskFrameResult>,
    getCoverage: (taskId: string) =>
      ipcRenderer.invoke(IPC.TasksGetCoverage, taskId) as Promise<TaskCoverageReport | null>,
    startBackfill: (input: { taskId: string; gapStartSeconds: number; gapEndSeconds: number }) =>
      ipcRenderer.invoke(IPC.TasksStartBackfill, input) as Promise<GapBackfillStartResult>,
    videoAction: (input: TaskVideoActionInput) =>
      ipcRenderer.invoke(IPC.TasksVideoAction, input) as Promise<TaskVideoActionResult>,
    relinkLocalVideo: (input: TaskRelinkLocalVideoInput) =>
      ipcRenderer.invoke(IPC.TasksRelinkLocalVideo, input) as Promise<RelinkLocalVideoResult>,
    openWebSource: (input: TaskOpenWebSourceInput) =>
      ipcRenderer.invoke(IPC.TasksOpenWebSource, input) as Promise<TaskOpenWebSourceResult>,
    ensureVideoGitignore: () =>
      ipcRenderer.invoke(IPC.VaultEnsureVideoGitignore) as Promise<EnsureVideoGitignoreResult>
  },
  agent: {
    getPairingToken: () =>
      ipcRenderer.invoke(IPC.AgentGetPairingToken) as Promise<PairingTokenInfo>,
    rotatePairingToken: () =>
      ipcRenderer.invoke(IPC.AgentRotatePairingToken) as Promise<PairingTokenInfo>
  },
  retryCardTranscribe: (cardId: string) =>
    ipcRenderer.invoke(IPC.CardRetryTranscribe, cardId) as Promise<CardRetryTranscribeResult>,
  flashcards: {
    sync: (input?: FlashcardsSyncInput) =>
      ipcRenderer.invoke(IPC.FlashcardsSync, input) as Promise<SyncVaultResult>,
    summary: () => ipcRenderer.invoke(IPC.FlashcardsSummary) as Promise<FlashcardsSummary>,
    listDecks: () => ipcRenderer.invoke(IPC.FlashcardsListDecks) as Promise<FlashcardDeckSummary[]>,
    listDue: (options?: ListDueCardsOptions) =>
      ipcRenderer.invoke(IPC.FlashcardsListDue, options) as Promise<FlashcardRecord[]>,
    getCard: (id: string) =>
      ipcRenderer.invoke(IPC.FlashcardsGetCard, id) as Promise<FlashcardRecord | null>,
    review: (input: SubmitReviewInput) =>
      ipcRenderer.invoke(IPC.FlashcardsSubmitReview, input) as Promise<SubmitReviewResult>,
    submitReview: (input: SubmitReviewInput) =>
      ipcRenderer.invoke(IPC.FlashcardsSubmitReview, input) as Promise<SubmitReviewResult>,
    exportAnkiTsv: (options?: ExportAnkiTsvOptions) =>
      ipcRenderer.invoke(IPC.FlashcardsExportAnki, options) as Promise<string>,
    listReviews: (cardId?: string) =>
      ipcRenderer.invoke(IPC.FlashcardsListReviews, cardId) as Promise<FlashcardReviewLog[]>,
    // The w32 plugin IPC table exposes due-card listing only; listCards mirrors listDue.
    listCards: (options?: ListDueCardsOptions) =>
      ipcRenderer.invoke(IPC.FlashcardsListDue, options) as Promise<FlashcardRecord[]>
  },
  pdf: {
    pickDocument: () => ipcRenderer.invoke(IPC.PdfPick) as Promise<PickDocumentResult>,
    importDocument: (input: ImportDocumentInput) =>
      ipcRenderer.invoke(IPC.PdfImport, input) as Promise<DocumentActionResult>,
    listDocuments: () => ipcRenderer.invoke(IPC.PdfList) as Promise<DocumentRecord[]>,
    deleteDocument: (docId: string) =>
      ipcRenderer.invoke(IPC.PdfDelete, docId) as Promise<{ ok: boolean; error?: string }>,
    renderPage: (docId: string, page: number) =>
      ipcRenderer.invoke(IPC.PdfRenderPage, { docId, page }) as Promise<DocumentPageRender>,
    saveExcerpt: (input: SaveDocumentExcerptInput) =>
      ipcRenderer.invoke(IPC.PdfSaveExcerpt, input) as Promise<ExcerptActionResult>,
    listExcerpts: (docId?: string) =>
      ipcRenderer.invoke(IPC.PdfListExcerpts, docId) as Promise<DocumentExcerpt[]>,
    deleteExcerpt: (excerptId: string) =>
      ipcRenderer.invoke(IPC.PdfDeleteExcerpt, excerptId) as Promise<{
        ok: boolean;
        error?: string;
      }>,
    promoteToDistillTask: (docId: string) =>
      ipcRenderer.invoke(IPC.PdfPromoteTask, docId) as Promise<{
        ok: boolean;
        taskId?: string;
        error?: string;
      }>,
    promoteExcerptToPracticeV3: (excerptId: string) =>
      ipcRenderer.invoke(
        IPC.PdfPromoteExcerptV3,
        excerptId
      ) as Promise<PromoteExcerptToPracticeV3Result>
  },
  practiceV2: practiceV2,
  practiceV3,
  practice: {
    getSummary: () => ipcRenderer.invoke(IPC.PracticeSummary) as Promise<PracticeSummary>,
    listQuestions: (filter?: QuestionFilter) =>
      ipcRenderer.invoke(IPC.PracticeListQuestions, filter) as Promise<QuestionRecord[]>,
    createQuestion: (input: CreateQuestionInput) =>
      ipcRenderer.invoke(IPC.PracticeCreateQuestion, input) as Promise<{
        ok: boolean;
        question?: QuestionRecord;
        error?: string;
      }>,
    updateQuestion: (input: UpdateQuestionInput) =>
      ipcRenderer.invoke(IPC.PracticeUpdateQuestion, input) as Promise<{
        ok: boolean;
        question?: QuestionRecord;
        error?: string;
      }>,
    deleteQuestion: (id: string) =>
      ipcRenderer.invoke(IPC.PracticeDeleteQuestion, id) as Promise<{
        ok: boolean;
        error?: string;
      }>,
    generatePaper: (input: GeneratePaperInput) =>
      ipcRenderer.invoke(IPC.PracticeGeneratePaper, input) as Promise<{
        ok: boolean;
        paper?: PracticePaper;
        error?: string;
      }>,
    listPapers: () => ipcRenderer.invoke(IPC.PracticeListPapers) as Promise<PracticePaper[]>,
    getPaper: (paperId: string) =>
      ipcRenderer.invoke(IPC.PracticeGetPaper, paperId) as Promise<PracticePaper | null>,
    submitAttempt: (input: SubmitAttemptInput) =>
      ipcRenderer.invoke(IPC.PracticeSubmitAttempt, input) as Promise<{
        ok: boolean;
        attempt?: AttemptRecord;
        question?: QuestionRecord;
        error?: string;
      }>,
    correctAttempt: (input: CorrectAttemptInput) =>
      ipcRenderer.invoke(IPC.PracticeCorrectAttempt, input) as Promise<{
        ok: boolean;
        correction?: CorrectionRecord;
        question?: QuestionRecord;
        error?: string;
      }>,
    listAttempts: (questionId: string) =>
      ipcRenderer.invoke(IPC.PracticeListAttempts, questionId) as Promise<{
        attempts: AttemptRecord[];
        corrections: CorrectionRecord[];
      }>,
    completePaper: (paperId: string) =>
      ipcRenderer.invoke(IPC.PracticeCompletePaper, paperId) as Promise<{
        ok: boolean;
        paper?: PracticePaper;
        error?: string;
      }>,
    exportPaperMarkdown: (paperId: string) =>
      ipcRenderer.invoke(IPC.PracticeExportPaper, paperId) as Promise<{
        ok: boolean;
        path?: string;
        markdown?: string;
        error?: string;
      }>
  }
};

const platform = process.platform;

function markDocumentPlatform(): void {
  if (typeof document === 'undefined') return;
  const apply = (): void => {
    if (document.documentElement) {
      document.documentElement.dataset.platform = platform;
    }
  };
  apply();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', apply, { once: true });
  }
}

markDocumentPlatform();
const bridge = Object.freeze({ ...api, platform });
contextBridge.exposeInMainWorld('studydesk', bridge);
contextBridge.exposeInMainWorld('studyDesk', bridge);
