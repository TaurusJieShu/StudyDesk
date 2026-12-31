import type { AsrProvider } from '../shared/settings';
import type http from 'node:http';
import type { CardRecord } from '../entities/card/model';
import type {
  ReplaceAutoVisualInput,
  ReplaceAutoVisualOptions,
  ReplaceAutoVisualResult
} from '../entities/store/studyStore';
import type {
  CardWithMeta,
  AutoVisualCardMeta,
  SaveCardInput,
  SaveCardResult,
  TranscriptMetaInput
} from '../entities/store/studyStore';
import type { TranscriptSegment } from '../entities/transcript/segment';
import type { GapBackfillStartResult, TaskCoverageReport } from '../shared/backfill';
import type { PluginHealth, PluginId, PluginManifest } from '../shared/plugin';
import type {
  AiDraftResult,
  DistillTask,
  DistillTaskActionResult,
  DistillTaskKind,
  PromoteManualSessionInput,
  PublishAiDraftInput,
  StartWebDistillInput,
  SubmitLocalVideoInput,
  UpdateDistillTaskInput
} from '../shared/tasks';
import type { CaptureSourceKind, WebAnnotation, WebAutoCaptureState } from '../shared/webOps';
import type { DistillAudioChunkPayload, DistillAudioChunkResult } from '../shared/ipc';

/**
 * Frozen backend plugin-kernel contracts (v0.4).
 *
 * Parallel worker ownership boundary:
 * - `src/core/**` implements Kernel, EventBus, CrashGuard, TaskStore, AnnotationStore, Gateway.
 * - `src/plugins/web-capture/**` & `src/plugins/transcriber/**` implement web capture & ASR.
 * - `src/plugins/video-distill/**` & `src/plugins/vault-mcp/**` consume ONLY these contracts.
 */

export interface CardStoreLike {
  readonly root: string;
  readonly dbPath: string;
  saveCard(input: SaveCardInput): SaveCardResult;
  writeAudio(day: string, id: string, audio: Buffer, extension?: string): string;
  writeAudioVersioned?(day: string, id: string, audio: Buffer, extension?: string): string;
  resolveAsset(relativePath: string): string;
  listDay(day: string): CardRecord[];
  listDays(): string[];
  listAllWithMeta(): CardWithMeta[];
  readCard(day: string, id: string): CardRecord | null;
  readCardWithMeta(id: string): CardWithMeta | null;
  updateNote(day: string, id: string, note: string): { card: CardRecord; writeMs: number };
  deleteCard(day: string, id: string): boolean;
  findCardReferences?(cardId: string): string[];
  archiveCard?(day: string, id: string): boolean;
  findCardByOperationId?(operationId: string): { cardId: string; anchor: string } | null;
  listCardsByTaskId?(taskId: string): CardRecord[];
  readAutoFrameMeta?(cardId: string): string | null;
  listAutoVisualCardsForTask?(taskId: string): AutoVisualCardMeta[];
  replaceAutoVisual?(
    input: ReplaceAutoVisualInput,
    victimCardId: string,
    options?: ReplaceAutoVisualOptions
  ): ReplaceAutoVisualResult;
  setCardTaskId?(day: string, id: string, taskId: string): void;
  normalizeAudioRelPath?(rawPath: string): string | null;
  setTranscriptStatus?(
    day: string,
    id: string,
    status: 'ok' | 'pending' | 'failed',
    error?: string | null
  ): void;
  setTranscript(
    day: string,
    id: string,
    transcript: TranscriptSegment[],
    audioRelativePath: string | null,
    meta?: TranscriptMetaInput
  ): { card: CardRecord; writeMs: number };
}

export interface CreateTaskRecordInput {
  id?: string;
  packId?: string | null;
  kind: DistillTaskKind;
  status?: DistillTask['status'];
  title: string;
  subject?: string;
  course?: string;
  lesson?: string;
  sourceUrl?: string;
  localPath?: string | null;
  day: string;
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
  /** Durable capture origin (e.g. `web-auto-capture`). */
  source?: string;
  frameLimitReached?: boolean;
  aiDraftPath?: string | null;
  aiDraftModel?: string | null;
  aiDraftAt?: string | null;
  draftGenerationSeq?: number;
  projectId?: string | null;
  archivedAt?: string | null;
  interruptedAt?: string | null;
  error?: string | null;
}

export interface TaskStoreLike {
  init(): void;
  close(): void;
  createTask(input: CreateTaskRecordInput): DistillTask;
  getTask(id: string): DistillTask | null;
  listTasks(filter?: { status?: DistillTask['status']; kind?: DistillTaskKind }): DistillTask[];
  updateTask(input: UpdateDistillTaskInput): DistillTask | null;
  deleteTask(id: string): boolean;
  assignTasksProject?(taskIds: string[], projectId: string | null): number;
  setTasksArchived?(taskIds: string[], archived: boolean): number;
  /** Persist a published finished-note credential before task completion. */
  recordPublishedDistillNote?(input: {
    taskId: string;
    noteRelPath: string;
    packId?: string | null;
  }): boolean;
  /** Atomically complete multiple distill tasks and record their desk credentials in one transaction. */
  completeDistillTasksBatch?(input: {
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
    | { ok: false; error: string };
}

export interface AnnotationStoreLike {
  init(): void;
  close(): void;
  addAnnotation(
    input: Omit<WebAnnotation, 'id' | 'createdAt'> & { id?: string; createdAt?: string }
  ): WebAnnotation;
  listAnnotations(filter?: { day?: string; url?: string }): WebAnnotation[];
  deleteAnnotation(id: string): boolean;
  clearByUrl(url: string): number;
}

export interface TranscriberLike {
  readonly name: string;
  readonly detail: string;
  transcribe(
    wavPath: string,
    context?: { course?: string; terms?: string[] }
  ): Promise<
    | { ok: true; segments: TranscriptSegment[]; engine: string; detail: string }
    | { ok: false; error: string; engine?: string; detail?: string }
  >;
}

export type HttpRouteMatch = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL
) => Promise<boolean> | boolean;

export interface RouteRegistry {
  registerRoute(pluginId: PluginId, handler: HttpRouteMatch): void;
}

export interface KernelEvents {
  'cards:changed': { day: string };
  'tasks:changed': { taskId?: string };
  'annotations:changed': { url?: string };
  'notes:changed': Record<string, never>;
  'plugin:health': PluginHealth;
  'chrome:seen': { origin?: string; domain?: string };
  toast: { tone: 'info' | 'success' | 'error'; text: string };
}

export interface EventBusLike {
  emit<K extends keyof KernelEvents>(event: K, payload: KernelEvents[K]): void;
  on<K extends keyof KernelEvents>(
    event: K,
    listener: (payload: KernelEvents[K]) => void
  ): () => void;
}

export interface PluginKernelContext {
  readonly userDataDir: string;
  readonly vaultRoot: string;
  readonly store: CardStoreLike;
  readonly tasks: TaskStoreLike;
  readonly annotations: AnnotationStoreLike;
  readonly transcriber: TranscriberLike;
  readonly events: EventBusLike;
  readonly routes: RouteRegistry;
  getDay(): string;
  getReceiverUrl(): string;
  log(type: string, data?: object): void;
  /** Runs an async task with error isolation so plugin errors never crash the app. */
  safeRun<T>(pluginId: PluginId, label: string, fn: () => Promise<T> | T): Promise<T | null>;
}

export interface StudyDeskPlugin {
  readonly manifest: PluginManifest;
  init(ctx: PluginKernelContext): Promise<void> | void;
  start?(): Promise<void> | void;
  stop?(): Promise<void> | void;
  dispose?(): Promise<void> | void;
}

export interface CapturedCourseFrame {
  png: Buffer;
  /** Optional pre-resized structural probe (~160×90) to avoid a second full decode. */
  gray?: Uint8Array | null;
  grayWidth?: number;
  grayHeight?: number;
  anchorSeconds: number;
  durationSeconds: number | null;
  title: string;
  url: string;
  paused?: boolean;
  ended?: boolean;
  captureSource?: CaptureSourceKind;
  videoWidth?: number;
  videoHeight?: number;
  playbackRate?: number;
  seeking?: boolean;
  readyState?: number;
  /** Same-page video identity (Douyin/feed platforms use an unchanged URL). */
  mediaKey?: string | null;
  videoId?: string | null;
  mediaSrc?: string | null;
  mediaTitle?: string | null;
  mediaAuthor?: string | null;
  singleVideoUrl?: string | null;
  visibleFraction?: number;
  pageUrl?: string;
  identityConflict?: boolean;
}

export interface VideoDistillServiceApi {
  /** Reconciles task counters with the live VPM pack (optional for test mocks). */
  listDistillTasks?(filter?: {
    status?: DistillTask['status'];
    kind?: DistillTask['kind'];
  }): DistillTask[];
  submitLocalVideo(input: SubmitLocalVideoInput): Promise<DistillTaskActionResult>;
  startWebDistill(
    input: StartWebDistillInput,
    captureFrame?: () => Promise<CapturedCourseFrame | null>
  ): Promise<DistillTaskActionResult>;
  stopWebDistill(options?: {
    expectedTaskId?: string;
    expectedCaptureSessionId?: string;
    tailUnconfirmedWarning?: string;
  }): Promise<{ ok: boolean; stoppedTaskId: string | null }>;
  ingestAudioChunk?(payload: DistillAudioChunkPayload): Promise<DistillAudioChunkResult>;
  runOfflineAsr?(
    taskId: string,
    options?: {
      overrideProvider?: AsrProvider;
      allowRemoteOverride?: boolean;
      signal?: AbortSignal;
    }
  ): Promise<DistillTaskActionResult>;
  generateAiDraft?(
    taskId: string,
    options?: { expectedPackId?: string | null; allowConcurrent?: boolean }
  ): Promise<AiDraftResult>;
  readAiDraft?(taskId: string): Promise<AiDraftResult>;
  publishAiDraft?(input: PublishAiDraftInput): Promise<AiDraftResult>;
  waitForSessionAudioDrain?(taskId: string, timeoutMs?: number): Promise<void>;
  finalizeIfLessonSwitched?(
    newUrl: string,
    newMediaKey?: string | null
  ): Promise<{ stopped: boolean; taskId: string | null; title: string | null }>;
  bindActiveSessionMedia?(media: {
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
  }): boolean;
  resumeSessionForLessonSwitch?(taskId: string, mediaKey?: string | null): boolean;
  promoteManualSession(input: PromoteManualSessionInput): DistillTaskActionResult;
  cancelTask(id: string): DistillTaskActionResult;
  getAutoCaptureState(): WebAutoCaptureState;
  /** v0.7.5 (w24): coverage/gap analysis for one task; null when the task does not exist. */
  getTaskCoverage?(taskId: string): TaskCoverageReport | null | Promise<TaskCoverageReport | null>;
  /** v0.7.5 (w24): targeted gap backfill that reuses the original task (append-to-existing-task). */
  startGapBackfill?(input: {
    taskId: string;
    gapStartSeconds: number;
    gapEndSeconds: number;
    captureFrame?: () => Promise<CapturedCourseFrame | null>;
  }): Promise<GapBackfillStartResult>;
  /** Item 301: re-label orphaned preparing tasks after a restart/hot reload. */
  recoverInterruptedTasksOnStartup?(): {
    pausedWebAuto: number;
    failedOffline: number;
  };
  /** Item 301: seal an interrupted preparation without more recording. */
  finishInterruptedPreparation?(
    taskId: string,
    options?: { asyncOfflineAsr?: boolean }
  ): Promise<DistillTaskActionResult & { offlineAsrTriggered?: boolean }>;
  /** Item 301: persist live counters before a window close / quit. */
  pauseActiveSessionForWindowClose?(): void;
}

export interface VideoDistillPlugin extends StudyDeskPlugin {
  readonly service: VideoDistillServiceApi;
}

export interface VaultMcpPlugin extends StudyDeskPlugin {
  getPackSummaryCount(): number;
}
