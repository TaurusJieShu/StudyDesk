import { desktopShortcutLabels, desktopSystemLabels } from '../shared/shortcutLabels';
import {
  SHORTCUT_CAPTURE_MAX_MS,
  formatShortcutLabel,
  resolveEffectiveShortcuts,
  toElectronAccelerator,
  type ShortcutCommandId,
  type ShortcutOverrides
} from '../shared/shortcutRegistry';
import {
  checkShortcutCommandGate,
  resolveCourseViewShortcut,
  resolveShellWindowShortcut,
  ShortcutCaptureSessionController,
  type MainShortcutSource,
  type ShortcutTriggerSource,
  type ShortcutDispatchResolution
} from '../shared/mainShortcutDispatch';
import { FrameFeedbackStore } from '../entities/feedback/frameFeedbackStore';
import type { FrameFeedbackExportResult } from '../shared/frameFeedback';
import {
  buildPollStructuralSnapshot,
  decidePollBroadcast,
  isPlaybackProbeFresh,
  type PollStructuralSnapshot
} from './pollStateGuard';
import { getVaultBoundTaskId as readVaultBoundTaskId } from '../entities/notes/vaultBoundTask';
import {
  app,
  BrowserWindow,
  Menu,
  WebContentsView,
  dialog,
  ipcMain,
  nativeTheme,
  session,
  screen,
  protocol,
  clipboard,
  shell,
  webContents as electronWebContents,
  type NativeImage,
  type IpcMainInvokeEvent,
  type Session,
  type WebContents
} from 'electron';
import crypto from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isImageFile } from '../entities/notes/vaultAssetMigrator';
import { PNG } from 'pngjs';
import * as jpeg from 'jpeg-js';
import { clampRect, isUsableRect, type Rect } from '../entities/card/geometry';
import { cardIdFor, formatAnchor, formatLocalIso, dayKey } from '../entities/card/time';
import type { CardRecord } from '../entities/card/model';
import {
  cuesToTranscriptSegments,
  transcriptPlainText,
  type CaptionCue,
  type TranscriptSegment
} from '../entities/transcript/segment';
import {
  parseCourseArg,
  parseVaultArg,
  resolveEffectiveVaultDir
} from '../entities/vault/resolveVaultPath';
import {
  LESSON_NOTE_CONFLICT_ERROR,
  StudyStore,
  type CardWithMeta,
  type TranscriptMetaInput
} from '../entities/store/studyStore';
import {
  dayCardsForTask,
  deleteTaskFrame,
  inspectTaskMaterials,
  listTaskFrameThumbs,
  resolveTaskCards,
  settleTaskFrameFeedback,
  setTaskFrameValues,
  type TaskInspectorDeps
} from '../entities/store/taskInspector';
import type {
  BatchDeleteTaskFramesResult
} from '../shared/taskInspector';
import {
  normalizeBatchTaskDeleteFrameRequest,
  runCoalescedFrameBatchDeletion
} from './frameBatchDelete';
import { migrateLegacyVault, type LegacyVaultReport } from '../entities/store/legacyVault';
import { NotesVault, noteBody, type NoteSummary } from '../entities/notes/notesVault';
import {
  VIDEO_EXTENSIONS,
  ensureVaultMediaGitignore,
  withVaultVideoLock
} from '../entities/notes/vaultVideoStorage';
import { registerStudyDeskHomeIpc } from '../entities/desk/ipcHandlers';
import { StudyDeskHomeService } from '../entities/desk/service';
import { createReceiverDeskAdapter } from '../entities/desk/receiverDeskAdapter';
import {
  createVideoMcpContext,
  createVideoMcpDeskAdapter,
  getPluginHealth
} from './videoMcpContext';
import {
  classifyBoundary,
  createSharedUserSeekTracker,
  detectRectCaptureMediaDrift
} from '../shared/captureBoundary';
import { readAppBuildInfo, type AppBuildInfo } from './buildInfo';
import { isDouyinShortUrl, resolveDouyinShortUrl } from './resolveDouyinShortUrl';
import {
  ForegroundDistillController,
  ForegroundDistillError
} from './foregroundDistillController';
import { createStudyPlayerController } from './studyPlayerController';
import { cleanupPreviewArtifacts, readPreviewPage } from './previewStore';
import { removeVideoTask } from './taskRemoval';
import type { VideoMcpContext } from './videoMcpRoutes';
import { probeMediaBinary } from '../plugins/video-distill/commands';
import {
  resolveAsrEffectiveDiagnostic,
  resolveEffectiveWhisperModelPath
} from './transcriber';
import { resolveDispatchAsrProvider } from '../shared/asrProvider';
import {
  DESK_IPC_CHANNELS,
  type DeskActionEvent,
  type DeskChangedEvent,
  type DeskOpenNoteTarget,
  type DeskOpenSourceTarget,
  type DeskStartDistillTarget
} from '../shared/studyDeskHomeContract';
import { VaultWorkspace } from '../entities/notes/vaultWorkspace';
import { VaultPublishLock } from '../entities/notes/vaultPublishLock';
import { isVaultWritePhaseRun, mergeVaultPublishRunSources } from './vaultPublishRunStatus';
import {
  DISPLAY_MEDIA_INTENT_MAX_AGE_MS,
  evaluateCourseNavigation,
  evaluateLocalShellNavigation,
  evaluatePermissionRequest,
  routeDisplayMediaRequest,
  type AutoCaptureSessionState,
  type BackgroundCaptureIntent,
  type DisplayMediaIntent
} from './shellSecurityPolicy';
import {
  BackgroundWebPrepareHost,
  type BgCaptureIntentRegistry
} from './bgRecorder/host';
import { createElectronBgRecorderAdapter } from './bgRecorder/electronAdapter';
import { VaultRelPathMigration } from '../entities/notes/vaultRelPathMigration';
import { frontmatterCodec } from '../entities/notes/frontmatterCodec';
import {
  applyOffsetReplacements,
  planMarkdownAssetMigration,
  probeVaultAssetTarget,
  resolveMarkdownRelativeTarget
} from '../entities/notes/vaultAssetMigrator';
import {
  IMAGE_ASSET_MAX_BYTES,
  NOTE_READ_MAX_BYTES,
  assetMaxBytesForContentType
} from '../shared/assetBudgets';
import { verifyVaultCompletionForTask } from '../plugins/video-distill/vaultPublishJournal';
import { distillCompletionError } from '../entities/notes/distillNote';
import { createNotesApi } from '../entities/notes/notesApi';
import { exportMaterialPack } from '../entities/store/exportPack';
import { VpmStore } from '../entities/vpm/vpmStore';
import { VpmService } from '../entities/vpm/vpmService';
import { createLocalOcrProvider } from '../entities/vpm/localOcr';
import { packIdFor } from '../entities/vpm/pack';
import { resolveAuthoritativeDurationSeconds } from '../shared/duration';
import { electronImageProcessor } from './imageProcessor';
import { CrashGuard, redactDiagnosticValue } from '../core/crashGuard';
import { EventBus } from '../core/eventBus';
import { PluginKernel } from '../core/kernel';
import { TaskStore } from '../core/taskStore';
import { beginCardTranscribe, isCurrentCardTranscribe } from '../core/transcribeFence';
import { AnnotationStore } from '../core/annotationStore';
import { KbStore, createKbRoutes } from '../core/kbStore';
import {
  WindowManager,
  createModuleWindowRegistry,
  type BoundsRect,
  type ModuleWindowRegistry
} from '../core/windowManager';
import { PluginRouteRegistry } from '../core/routeRegistry';
import type {
  CapturedCourseFrame,
  CardStoreLike,
  TranscriberLike,
  VaultMcpPlugin,
  VideoDistillServiceApi,
  VideoDistillPlugin
} from '../core/contracts';
import {
  createWebCapturePlugin,
  MEDIA_IDENTITY_FN,
  parseCapturedAtStudyDay,
  VIDEO_PICKER_FN,
  type CourseInputState,
  type WebCapturePlugin
} from '../plugins/web-capture';
import { createTranscriberPlugin, type TranscriberPlugin } from '../plugins/transcriber';
import type { TranscriberPluginService } from '../plugins/transcriber';
import {
  PrepareQueueScheduler,
  VideoDistillServiceImpl,
  createVideoDistillPlugin,
  platformKeyForSource
} from '../plugins/video-distill';
import { draftHashForMarkdown, generateAiDraftForTask } from '../plugins/video-distill/aiDraft';
import {
  computeAudioFileVersion,
  enforceLocalTaskAsrPrivacy,
  isSameDistillVideoIdentity,
  normalizeDistillVideoIdentity,
  probeYtDlp,
  type CardAudioRetryBinding,
  type CardAsrOwnership
} from '../plugins/video-distill/service';
import { DistillPipelineService } from '../plugins/video-distill/pipelineService';
import {
  guardTaskMaterialMutationWhileLeased,
  guardTaskMutationWhileLeased,
  isPureTaskCancellation
} from '../plugins/video-distill/taskOperationLease';
import { createVaultMcpPlugin } from '../plugins/vault-mcp';
import { createPdfPptPlugin, registerPdfPptIpc, type PdfPptPlugin } from '../plugins/pdf-ppt';
import {
  createPracticePlugin,
  registerPracticeIpc,
  type PracticePlugin
} from '../plugins/practice';
import {
  createPracticeV3Routes,
  PracticeV3Service,
  registerPracticeV3Ipc
} from '../plugins/practice/v3';
import {
  registerPracticeV2Ipc,
  sanitizeHttpUrl,
  validateExportIdV2,
  type PdfPrinterV2
} from '../plugins/practice-v2';
import {
  PRACTICE_V2_IPC,
  practiceV2Failure,
  type EvidenceNavigationReceiptStatusV2,
  type EvidenceNavigationReceiptV2,
  type EvidenceResolutionV2,
  type EvidenceTargetV2,
  type OpenEvidenceV2Input,
  type PracticeV2Api,
  type PracticeV2Result,
  type RevealExportV2Result
} from '../shared/practiceV2';
import { probeVaultNoteForNavigation } from '../entities/notes/vaultNavigation';
import {
  createFlashcardsPlugin,
  registerFlashcardsIpc,
  type FlashcardsPlugin
} from '../plugins/flashcards';
import {
  TOPBAR_HEIGHT,
  COURSE_RATIO,
  AUDIO_WINDOW_SECONDS,
  SELECTION_MIN_SIDE,
  MAX_COURSE_TITLE_LENGTH
} from '../shared/layout';
import {
  IPC,
  type AddTaskFrameInput,
  type AddTaskFrameResult,
  type AgentCheckResult,
  type AgentInfo,
  type AiDraftResult,
  type AppState,
  type AudioState,
  type AudioSubmitSegment,
  type CardRetryTranscribeResult,
  type CardDeleteOptions,
  type CardDeleteResult,
  type CardsPayload,
  type CardDto,
  type InsertInlineImageCardInput,
  type InsertInlineImageCardResult,
  type CourseOpenResult,
  type CourseState,
  type DistillTask,
  type DistillTaskActionResult,
  type DistillAudioChunkPayload,
  type DistillAudioChunkResult,
  type DistillAudioFlushPayload,
  type DistillAudioSplitReason,
  type EnsureVideoGitignoreResult,
  type FocusNotePayload,
  type GapBackfillStartInput,
  type KbReindexResult,
  type KbSearchResult,
  type KbStatus,
  type LessonNoteActionResult,
  type LessonNoteRecord,
  type LessonNoteSyncRefsPayload,
  type NotesExportPayload,
  type NotesExportResponse,
  type OpenModuleWindowResult,
  type PairingTokenInfo,
  type PickLocalVideoResult,
  type PlaybackState,
  type PluginHealth,
  type PromoteManualSessionInput,
  type PublishAiDraftInput,
  type RelinkLocalVideoResult,
  type SnapshotPayload,
  type StartWebDistillInput,
  type SubmitLocalVideoInput,
  type TaskAssignProjectResult,
  type TaskOpenWebSourceResult,
  type TaskSetArchivedResult,
  type TaskVideoActionResult,
  type TestEndpointResult,
  type UiShellCommand,
  type UpdateDistillTaskInput,
  type UpdateSettingsInput,
  type VaultNoteReadResult,
  type VaultNoteRevealResult,
  type ViewportBounds,
  type WebAnnotation,
  type WebOpCommand,
  type WebOpResult,
  type ZoomAdjustRequest,
  type ZoomAdjustResult
} from '../shared/ipc';
import type { GapBackfillStartResult, TaskCoverageReport } from '../shared/backfill';
import type {
  DeleteTaskFrameResult,
  TaskFrameThumb,
  TaskMaterialSnapshot
} from '../shared/taskInspector';
import type { SaveLessonNoteInput, SaveLessonNoteToVaultInput } from '../shared/lessonNote';
import {
  DEFAULT_STUDYDESK_SETTINGS,
  type AsrProvider,
  type EndpointTestDraft,
  type PublicStudyDeskSettings,
  type SettingsUpdateResult,
  type SettingsSummary,
  type StudyDeskSettings
} from '../shared/settings';
import {
  buildLocalVideoSubmitInput,
  effectiveCaptureAudio,
  mergeAutoCaptureStartInput,
  resolveLessonSwitchAutoFinalize
} from '../shared/distillPolicy';
import { isModuleVisible, OPTIONAL_HIDEABLE_MODULES, type ModuleId } from '../shared/modules';
import {
  EMPTY_AUTO_CAPTURE,
  EMPTY_BROWSER_NAV,
  EMPTY_CHROME_BRIDGE,
  type WebAutoCaptureState
} from '../shared/webOps';
import {
  canonicalizeLessonUrl,
  isSameLessonUrl,
  normalizeCourseUrl,
  sanitizeOutwardUrl
} from '../shared/url';
import {
  detectMediaSwitch,
  isGenericPlatformTitle,
  isFeedEntryUrl,
  normalizeMediaIdentity,
  normalizeMediaTitle,
  platformVideoIdFromUrl,
  type MediaIdentity
} from '../shared/mediaIdentity';
import { redactUrlForLog } from '../shared/webSourceJump';
import type { LocalVideoHostingMode } from '../shared/tasks';
import {
  COURSE_ZOOM_MAX,
  COURSE_ZOOM_MIN,
  UI_ZOOM_MAX,
  UI_ZOOM_MIN,
  configPath,
  loadConfigSafe,
  rotateReceiverToken,
  saveConfigSafe,
  type AppConfig
} from './config';
import { createTranscriber, type Transcriber } from './transcriber';
import { createMainPipelineEngine } from './pipelineEngine';
import { registerPipelineIpc } from './pipelineIpc';
import {
  DETACHABLE_IPC_MODULES,
  createTrustedIpcRegistrar,
  type TrustedIpcRegistrar
} from './trustedIpc';
import { readSafeRegularFile, readSafeRelativeFile } from '../entities/notes/safeFileRead';
import {
  getSettingsDiagnostics,
  loadSettings,
  settingsPath,
  saveSettingsWithResult,
  testOpenAiEndpoint,
  toPublicSettings,
  toSettingsSummary,
  type SettingsDiagnostics
} from './settingsStore';
import { GlossaryOrganizer } from './organizer';
import {
  createReceiver,
  extensionForMime,
  normalizeCaptionCues,
  type CaptureOutcome,
  type DecodedCapture,
  type ReceiverNotesApi,
  type ReceiverHandle
} from './receiver';
import {
  buildMcpServerDescriptor,
  buildDemoHint,
  buildMcpServerSnippet,
  enrichGuiPath,
  isDemoReady,
  resolveMcpRuntime,
  resolveMediaBinary,
  resolvePackagedAssetRoot,
  type McpServerDescriptor
} from './pathEnv';
import { saveLessonNoteToVault } from './lessonNoteVault';
import { inlineVaultRelativeImages } from './notesAssetReader';
import { createSilentTestGuard } from './silentTestGuard';
import { resolveVaultAssetProtocolRequest } from './vaultAssetProtocol';
import { executeManageVault, registerVaultWorkspaceIpc } from './vaultWorkspaceIpc';
import { VAULT_WORKSPACE_IPC, type VaultChangedEvent } from '../shared/vaultWorkspace';
import type {
  VaultSystemActionsPort,
  VaultWorkspaceIpcDeps
} from '../entities/notes/vaultWorkspacePorts';
import {
  acquireTaskOperationLease,
  getActiveTaskOperation,
  releaseTaskOperationLease,
  runWithTaskOperationLease
} from '../plugins/video-distill/taskOperationLease';

const desktop = createSilentTestGuard({
  showItemInFolder: (target) => shell.showItemInFolder(target),
  revealWithOpen: (target) =>
    new Promise<void>((resolve, reject) => {
      // Unlike Electron's void reveal API, open -R reports a failed launch.
      execFile('/usr/bin/open', ['-R', target], { timeout: 5_000 }, (error) => {
        if (error) reject(error);
        else resolve();
      });
    }),
  openPath: (target) => shell.openPath(target),
  openExternal: (url) => shell.openExternal(url),
  trashItem: (target) => shell.trashItem(target),
  showOpenDialog: (options) =>
    runtime && !runtime.win.isDestroyed()
      ? dialog.showOpenDialog(runtime.win, options)
      : dialog.showOpenDialog(options),
  showMessageBox: (options) => dialog.showMessageBox(options)
});
const SILENT_E2E = desktop.silent;
desktop.suppressActivation(app);

const ASSET_ROOTS = resolvePackagedAssetRoot(app.getAppPath(), process.resourcesPath);
const APP_ROOT = ASSET_ROOTS.appDir;
const EXTRA_ROOT = ASSET_ROOTS.extraDir;
let appBuildInfo: AppBuildInfo | null = null;

function resolveBundledPath(...segments: string[]): string {
  const primary = path.join(APP_ROOT, ...segments);
  if (fs.existsSync(primary) || EXTRA_ROOT === APP_ROOT) return primary;
  const fallback = path.join(EXTRA_ROOT, ...segments);
  return fs.existsSync(fallback) ? fallback : primary;
}

const RENDERER_DIR = resolveBundledPath('dist', 'renderer');
const RESOURCES_DIR = resolveBundledPath('resources');

enrichGuiPath(process.env, { resourcesDir: RESOURCES_DIR });

function resolveWindowIcon(): string | undefined {
  if (process.platform !== 'win32') return undefined;
  for (const name of ['StudyDesk.ico', 'StudyDesk-256.png']) {
    const candidate = path.join(RESOURCES_DIR, 'icons', name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

const WINDOW_ICON = resolveWindowIcon();

const START_PAGE = path.join(RESOURCES_DIR, 'start.html');
const BG_RECORDER_HTML = path.join(RESOURCES_DIR, 'bg-recorder', 'recorder.html');
const BG_RECORDER_PRELOAD = path.join(__dirname, '..', 'preload', 'bgRecorder.js');
const HELPER_PATH = path.join(RESOURCES_DIR, 'transcribe-macos');
const EXTENSION_DIR = resolveBundledPath('extension');
const MCP_SCRIPT = resolveBundledPath('scripts', 'mcp.mjs');
const AGENT_DOCS_PATH = resolveBundledPath('docs', '连接Agent.md');
const E2E = process.env.STUDYDESK_E2E === '1';
const PARTITION = 'persist:course';
const ASSET_PROTOCOL = 'studydesk-asset';

if (process.env.STUDYDESK_USER_DATA) {
  app.setPath('userData', path.resolve(process.env.STUDYDESK_USER_DATA));
}
app.setName('StudyDesk');
if (process.platform === 'win32') app.setAppUserModelId('com.studydesk.app');

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
protocol.registerSchemesAsPrivileged([
  {
    scheme: ASSET_PROTOCOL,
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
  }
]);

const EMPTY_PLAYBACK: PlaybackState = {
  found: false,
  currentTime: 0,
  duration: null,
  paused: true,
  ended: false,
  error: null,
  playbackRate: 1,
  seeking: false,
  readyState: 0,
  media: null
};

const EMPTY_AUDIO: AudioState = {
  listening: false,
  grabbing: false,
  grabbingCardId: null,
  lastError: null,
  ringSeconds: 0,
  transcriber: 'unavailable',
  transcriberDetail: ''
};

interface Runtime {
  win: BrowserWindow;
  courseView: WebContentsView;
  selectorView: WebContentsView;
  courseSession: Session;
}

interface PersistReport {
  cardId: string;
  rect: Rect;
  captureMs: number;
  writeMs: number;
  pngBytes: number;
  pixelWidth: number;
  pixelHeight: number;
  scaleX: number;
  scaleY: number;
  scaleMismatch: boolean;
  clippedByViewport: boolean;
  totalMs: number;
  at: string;
}

interface ExtensionCaptureReport {
  cardId: string;
  transport: string;
  rawSource: string;
  imageBytes: number;
  audioBytes: number;
  captions: number;
  /** D11: validated capture timestamp (study-day source) and receive time for audit. */
  capturedAt?: string | null;
  receivedAt?: string;
  rect: {
    dpr: number | null;
    scaleX: number | null;
    scaleY: number | null;
    scaleMismatch: boolean | null;
    clippedByScreenshot: boolean | null;
  };
  at: string;
}

interface NoteWriteReport {
  cardId: string;
  writeMs: number;
  bytes: number;
  at: string;
}

interface AudioGrabReport {
  cardId: string;
  wavBytes: number;
  durationSeconds: number;
  audioWindowStart: number | null;
  sampleRate: number;
  elapsedMs: number;
  transcriptionMs: number;
  transcript: string;
  segments: TranscriptSegment[];
  rawUnitCount: number;
  error: string | null;
  at: string;
  playbackBefore: PlaybackState;
  playbackAfter: PlaybackState;
  courseMutedAfter: boolean;
  echoEnabled: boolean;
  transcriber: string;
  transcriberDetail: string;
}

interface DisplayMediaCall {
  at: string;
  session: string;
  enableLocalEcho: boolean;
  audioRequested: boolean;
  videoRequested: boolean;
  taskId: string | null;
  captureSessionId: string | null;
}

interface SelectionMeta {
  anchorSeconds: number;
  courseUrl: string;
  courseTitle: string;
  durationSeconds: number | null;
  mediaKey?: string | null;
  /** Incremented on every navigation / reload so a frozen snapshot can self-cancel (W03). */
  viewGeneration: number;
  /** W08: course-view geometry version frozen with the snapshot. */
  geometryVersion: number;
  /** W08: course-view bounds frozen with the snapshot. */
  courseBounds: BoundsRect | null;
}

export const PLAYBACK_PROBE = `(() => {
  ${VIDEO_PICKER_FN}
  ${MEDIA_IDENTITY_FN}
  const live = (() => {
    try {
      return typeof window !== 'undefined' && window.__studydeskInputState
        ? window.__studydeskInputState
        : null;
    } catch (err) {
      return null;
    }
  })();
  let active = document.activeElement;
  let guard = 0;
  while (active && active.shadowRoot && active.shadowRoot.activeElement && guard < 8) {
    active = active.shadowRoot.activeElement;
    guard += 1;
  }
  const editableFromDom = !!(
    active &&
    (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable)
  );
  const editable =
    live && typeof live.editable === 'boolean' ? live.editable : editableFromDom;
  const composing = !!(live && live.composing === true);
  const inputStateKnown = !!(live && live.known === true);
  const v = __sdPickVideo();
  const media = v ? __sdMediaIdentity(v) : null;
  if (!v) return { found: false, currentTime: 0, duration: null, paused: true, ended: false, editable, composing, inputStateKnown, errorCode: 0, errorMessage: '', playbackRate: 1, seeking: false, readyState: 0, media, visibleFraction: 0 };
  const err = v.error ? { code: v.error.code || 0, message: v.error.message || '' } : { code: 0, message: '' };
  const paused = !!v.paused;
  const ended = !!v.ended;
  if (media) {
    media.paused = paused;
    media.ended = ended;
    media.anchorSeconds = Number(v.currentTime) || 0;
    media.durationSeconds = Number.isFinite(v.duration) ? Number(v.duration) : null;
    media.visibleFraction = Number(v.__studydeskVisibleFraction) || 0;
  }
  return {
    found: true,
    currentTime: Number(v.currentTime) || 0,
    duration: Number.isFinite(v.duration) ? Number(v.duration) : null,
    paused,
    ended,
    editable,
    composing,
    inputStateKnown,
    errorCode: err.code,
    errorMessage: err.message,
    playbackRate: Number(v.playbackRate) || 1,
    seeking: !!v.seeking,
    readyState: Number(v.readyState) || 0,
    elementMuted: !!v.muted,
    media,
    visibleFraction: Number(v.__studydeskVisibleFraction) || 0
  };
})()`;

interface ProbeResult {
  found: boolean;
  currentTime: number;
  duration: number | null;
  paused: boolean;
  ended?: boolean;
  editable?: boolean;
  composing?: boolean;
  inputStateKnown?: boolean;
  errorCode?: number | null;
  errorMessage?: string;
  playbackRate?: number;
  seeking?: boolean;
  readyState?: number;
  elementMuted?: boolean;
  media?: unknown;
  visibleFraction?: number;
}

interface VideoContentRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface VideoFrameProbeResult {
  found: boolean;
  ok: boolean;
  reason: string;
  dataUrl?: string;
  currentTime: number;
  duration: number | null;
  paused: boolean;
  ended?: boolean;
  videoWidth: number;
  videoHeight: number;
  contentRect: VideoContentRect | null;
  stats?: { lumaMean: number; lumaVariance: number; maxLuma: number };
  error?: string;
  playbackRate?: number;
  seeking?: boolean;
  readyState?: number;
  media?: unknown;
  visibleFraction?: number;
}

/**
 * Tier 1 pure-frame probe: draw the decoded <video> frame into an offscreen
 * canvas inside the page, so overlays (danmaku, login dialogs, ads, player
 * chrome) can never contaminate the capture. Also computes the letterbox-free
 * content rect for the Tier 2 wc.capturePage(rect) fallback.
 */
export const VIDEO_FRAME_PROBE = `(() => {
  try {
  ${VIDEO_PICKER_FN}
  ${MEDIA_IDENTITY_FN}
  const v = __sdPickVideo();
  const media = v ? __sdMediaIdentity(v) : null;
  if (!v) {
    return { found: false, ok: false, reason: 'no-video', currentTime: 0, duration: null, paused: true, ended: false, videoWidth: 0, videoHeight: 0, contentRect: null, playbackRate: 1, seeking: false, readyState: 0, media, visibleFraction: 0 };
  }
  const vw = Number(v.videoWidth) || 0;
  const vh = Number(v.videoHeight) || 0;
  const r = v.getBoundingClientRect();
  const off = v.__studydeskViewportOffset || { x: 0, y: 0 };
  const visibleRect = v.__studydeskVisibleRect || null;
  const left0 = (Number(off.x) || 0) + r.left;
  const top0 = (Number(off.y) || 0) + r.top;
  let contentRect = null;
  if (vw >= 1 && vh >= 1 && r.width >= 1 && r.height >= 1) {
    const va = vw / vh;
    let cw = r.width;
    let ch = r.height;
    if (r.width / r.height > va) {
      cw = r.height * va;
    } else {
      ch = r.width / va;
    }
    const left = left0 + (r.width - cw) / 2;
    const top = top0 + (r.height - ch) / 2;
    const clipLeft = visibleRect ? Number(visibleRect.left) || 0 : 0;
    const clipTop = visibleRect ? Number(visibleRect.top) || 0 : 0;
    const clipRight = visibleRect
      ? clipLeft + (Number(visibleRect.width) || 0)
      : window.innerWidth;
    const clipBottom = visibleRect
      ? clipTop + (Number(visibleRect.height) || 0)
      : window.innerHeight;
    const x0 = Math.max(clipLeft, left);
    const y0 = Math.max(clipTop, top);
    const x1 = Math.min(clipRight, left + cw);
    const y1 = Math.min(clipBottom, top + ch);
    contentRect = { x: x0, y: y0, width: Math.max(0, x1 - x0), height: Math.max(0, y1 - y0) };
  }
  const paused = !!v.paused;
  const ended = !!v.ended;
  const visibleFraction = Number(v.__studydeskVisibleFraction) || 0;
  if (media) {
    media.paused = paused;
    media.ended = ended;
    media.anchorSeconds = Number(v.currentTime) || 0;
    media.durationSeconds = Number.isFinite(v.duration) ? Number(v.duration) : null;
    media.visibleFraction = visibleFraction;
  }
  const base = {
    found: true,
    ok: false,
    reason: 'not-ready',
    currentTime: Number(v.currentTime) || 0,
    duration: Number.isFinite(v.duration) ? Number(v.duration) : null,
    paused,
    ended,
    videoWidth: vw,
    videoHeight: vh,
    contentRect: contentRect,
    playbackRate: Number(v.playbackRate) || 1,
    seeking: !!v.seeking,
    readyState: Number(v.readyState) || 0,
    media,
    visibleFraction
  };
  if (visibleFraction > 0 && visibleFraction < 0.12) {
    return Object.assign({}, base, { found: false, reason: 'hidden' });
  }
  if (v.readyState < 2 || vw < 64 || vh < 64) return base;
  try {
    const scale = Math.min(1, 1280 / vw);
    const w = Math.max(1, Math.round(vw * scale));
    const h = Math.max(1, Math.round(vh * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return Object.assign({}, base, { reason: 'error' });
    ctx.drawImage(v, 0, 0, w, h);
    const sampler = document.createElement('canvas');
    sampler.width = 16;
    sampler.height = 9;
    const sctx = sampler.getContext('2d', { willReadFrequently: true });
    if (!sctx) return Object.assign({}, base, { reason: 'error' });
    sctx.drawImage(canvas, 0, 0, 16, 9);
    const pixels = sctx.getImageData(0, 0, 16, 9).data;
    let sum = 0;
    let sumSq = 0;
    let maxLuma = 0;
    let maxAlpha = 0;
    for (let i = 0; i < 16 * 9; i += 1) {
      const o = i * 4;
      const alpha = pixels[o + 3];
      const luma = 0.299 * pixels[o] + 0.587 * pixels[o + 1] + 0.114 * pixels[o + 2];
      sum += luma;
      sumSq += luma * luma;
      if (luma > maxLuma) maxLuma = luma;
      if (alpha > maxAlpha) maxAlpha = alpha;
    }
    const mean = sum / (16 * 9);
    const variance = Math.max(0, sumSq / (16 * 9) - mean * mean);
    const stats = {
      lumaMean: Math.round(mean * 100) / 100,
      lumaVariance: Math.round(variance * 100) / 100,
      maxLuma: Math.round(maxLuma * 100) / 100
    };
    if (maxAlpha < 8 || maxLuma <= 8) {
      return Object.assign({}, base, { reason: 'blank', stats: stats });
    }
    const dataUrl = canvas.toDataURL('image/png');
    return Object.assign({}, base, { ok: true, reason: 'ok', dataUrl: dataUrl, stats: stats });
  } catch (err) {
    const name = err && err.name ? String(err.name) : '';
    const message = err && err.message ? String(err.message) : String(err);
    const tainted = name === 'SecurityError' || /taint|security|cross-origin|insecure/i.test(name + ' ' + message);
    return Object.assign({}, base, { reason: tainted ? 'tainted' : 'error', error: message.slice(0, 200) });
  }
  } catch (err) {
    const message = err && err.message ? String(err.message) : String(err);
    return {
      found: false,
      ok: false,
      reason: 'probe-error',
      error: message.slice(0, 200),
      currentTime: 0,
      duration: null,
      paused: true,
      ended: false,
      videoWidth: 0,
      videoHeight: 0,
      contentRect: null,
      playbackRate: 1,
      seeking: false,
      readyState: 0,
      visibleFraction: 0
    };
  }
})()`;

let runtime: Runtime | null = null;
let startupReadyForWindow = false;
let pendingSecondInstanceFocus = false;
let creatingMainWindow = false;
let userDataDir = '';
let config: AppConfig = {};
let settings: StudyDeskSettings = {
  ...DEFAULT_STUDYDESK_SETTINGS,
  asr: {
    ...DEFAULT_STUDYDESK_SETTINGS.asr,
    customTerms: [],
    openai: { ...DEFAULT_STUDYDESK_SETTINGS.asr.openai }
  },
  distill: { ...DEFAULT_STUDYDESK_SETTINGS.distill },
  llm: { ...DEFAULT_STUDYDESK_SETTINGS.llm },
  embedding: { ...DEFAULT_STUDYDESK_SETTINGS.embedding },
  appearance: { ...DEFAULT_STUDYDESK_SETTINGS.appearance },
  plugins: { hiddenModules: [...DEFAULT_STUDYDESK_SETTINGS.plugins.hiddenModules] },
  shortcuts: { ...DEFAULT_STUDYDESK_SETTINGS.shortcuts }
};
let settingsSummary: SettingsSummary | undefined;
const shortcutCaptureController = new ShortcutCaptureSessionController({
  maxMs: SHORTCUT_CAPTURE_MAX_MS,
  notifyChannel: IPC.UiCommand,
  cancelPayload: 'cancel-shortcut-capture'
});

function isShortcutCaptureActive(wc: WebContents | null | undefined): boolean {
  return shortcutCaptureController.isActive(wc);
}

function setShortcutCaptureSession(wc: WebContents, active: boolean): void {
  if (active) shortcutCaptureController.start(wc);
  else shortcutCaptureController.end(wc.id, 'user');
}

/** Main shell modal-open flag reported by WorkbenchPage (keeps main/menu/WCV gates in sync). */
let shellModalOpen = false;
let shellActiveModuleHint: string | null = null;

export function setShortcutModalOpenForMain(open: boolean): void {
  shellModalOpen = Boolean(open);
}

export function isShortcutModalOpenForMain(): boolean {
  return shellModalOpen || isAnyShortcutCaptureActiveForMain();
}

function isAnyShortcutCaptureActiveForMain(): boolean {
  return shortcutCaptureController.hasAnyActive();
}

function isModuleEnabledForWindow(moduleId: ModuleId): boolean {
  return isModuleVisible(moduleId, settings.plugins.hiddenModules);
}
let events: EventBus;
let kernel: PluginKernel;
let routeRegistry: PluginRouteRegistry;
let taskStore: TaskStore;
let frameFeedback: FrameFeedbackStore;
let studyDeskHomeService: StudyDeskHomeService | null = null;
let prepareQueueScheduler: PrepareQueueScheduler | null = null;
let bgWebPrepareHost: BackgroundWebPrepareHost | null = null;
let bgRecorderAdapter: ReturnType<typeof createElectronBgRecorderAdapter> | null = null;
let bgCaptureIntent: BackgroundCaptureIntent | null = null;
let bgActiveTargetWebContents: WebContents | null = null;
const bgCaptureIntentRegistry: BgCaptureIntentRegistry = {
  setIntent(intent) {
    bgCaptureIntent = intent;
  },
  getIntent() {
    return bgCaptureIntent;
  },
  getActiveTargetWebContents() {
    return bgActiveTargetWebContents;
  },
  setActiveTargetWebContents(wc) {
    bgActiveTargetWebContents = wc;
  }
};

function maybeDestroyBgRecorderIfNoVisibleWindows(): void {
  const hasVisibleWindow =
    Boolean(runtime && !runtime.win.isDestroyed()) ||
    Array.from(moduleWindows).some((win) => !win.isDestroyed());
  if (hasVisibleWindow) return;
  if (bgWebPrepareHost?.getActivePlatformKey()) return;
  bgRecorderAdapter?.destroyRecorderWindowIfIdle();
}

function currentForegroundWebPlatformKey(): string | null {
  const url = (courseState.url ?? '').trim();
  if (!/^https?:\/\//i.test(url)) return null;
  const key = platformKeyForSource(url, 'web_video');
  return key && key !== 'local' ? key : null;
}

function syncForegroundPlatformToPrepareQueue(): void {
  prepareQueueScheduler?.notifyForegroundPlatform(currentForegroundWebPlatformKey());
}
let annotationStore: AnnotationStore;
let kbStore: KbStore | null = null;
let windowManager: WindowManager | null = null;
let webCapture: WebCapturePlugin | null = null;
let transcriberPlugin: TranscriberPlugin | null = null;
let videoDistill: VideoDistillPlugin | null = null;
let pipelineService: DistillPipelineService | null = null;
let vaultMcp: VaultMcpPlugin | null = null;
let pdfPlugin: PdfPptPlugin | null = null;
let practicePlugin: PracticePlugin | null = null;
let practiceV3Service: PracticeV3Service | null = null;
let flashcardsPlugin: FlashcardsPlugin | null = null;
let store!: StudyStore;
let notesVault!: NotesVault;
let vpmStore: VpmStore | null = null;
let vpmService: VpmService | null = null;
let vaultRoot = '';
let notesCache: NoteSummary[] = [];
let lastMigrationReport: LegacyVaultReport | null = null;
let notesWatcher: fs.FSWatcher | null = null;
let vaultWatcherRetry: NodeJS.Timeout | null = null;
let vaultWatcherRetryDelay = 1000;
let notesRefreshTimer: NodeJS.Timeout | null = null;
let vaultWatchTimer: NodeJS.Timeout | null = null;
const pendingVaultWatchEvents = new Map<string, string>();
let vaultAssetVersion = 0;
let vaultWorkspaceService: VaultWorkspace | null = null;
let vaultPublishLock: VaultPublishLock | null = null;
let vaultRelPathMigration: VaultRelPathMigration | null = null;
let vaultAssetMigratorPort: VaultWorkspaceIpcDeps['assetMigrator'] | null = null;
let vaultSystemActionsPort: VaultSystemActionsPort | null = null;
let transcriber: Transcriber;
const organizer = new GlossaryOrganizer();
/** Live capture clock study-day (all new writes land here, D01). */
let captureDay = '';
/** Browse filter day (viewing a historical lesson only moves this, D01). */
let selectedDay = '';
let followingToday = true;
let cards: CardRecord[] = [];
let currentCardId: string | null = null;
let courseState: CourseState = { url: '', title: '', loading: false, failed: null };
let playbackState: PlaybackState = { ...EMPTY_PLAYBACK };
let audioState: AudioState = { ...EMPTY_AUDIO };
let courseEditable = false;
let courseInputState: CourseInputState = { editable: false, composing: false, known: false };
let outputMuted =
  process.env.STUDYDESK_E2E_SILENT === '1' && process.env.STUDYDESK_E2E_ALLOW_AUDIO !== '1';
let lastCanonicalCourseUrl = '';
let activeMediaState: MediaIdentity | null = null;
let lastBroadcastQuarantined = false;
const sharedUserSeekTracker = createSharedUserSeekTracker();
let pendingMediaSwitchObservation: {
  media: MediaIdentity;
  firstSeenAt: number;
  count: number;
} | null = null;
let mediaSwitchInFlight = false;
let lastPollStructuralSnapshot: PollStructuralSnapshot | null = null;
let lastPlaybackTickCurrentTime: number | null = null;
let lastBroadcastAppStateJson: string | null = null;
let courseViewGeneration = 0;
/** W08: bumped whenever the course view's on-screen geometry changes. */
let courseGeometryVersion = 0;
let lastCourseBounds: BoundsRect | null = null;
let lastObservedCourseUrl = '';
let configLoadWarning: string | null = null;
let settingsDiagnostics: SettingsDiagnostics = {};
let audioStalledNotified = false;
let distillFramesPausedForLesson = false;
/** B03: task whose audio input is paused after switching away from its lesson. */
let distillAudioPausedTaskId: string | null = null;
/** B03: task allowed to drain buffered tail chunks during auto-finalize on lesson switch. */
let distillAudioDrainTaskId: string | null = null;
let isQuitting = false;
let pollTimer: NodeJS.Timeout | null = null;
let foregroundDistillController: ForegroundDistillController | null = null;

const selection: {
  active: boolean;
  meta: SelectionMeta | null;
  frozenImage: NativeImage | null;
  /** DIP size of the course view when the frozen image was captured. */
  frozenViewSize: { width: number; height: number } | null;
} = { active: false, meta: null, frozenImage: null, frozenViewSize: null };
let captureBusy = false;
let audioFlushWaiter: {
  taskId: string;
  captureSessionId?: string;
  flushRequestId?: string;
  resolve: (outcome: RendererAudioFlushOutcome) => void;
  timer: NodeJS.Timeout;
} | null = null;
let stopWebDistillInFlight: Promise<{ ok: boolean; stoppedTaskId: string | null }> | null = null;
let startWebDistillInFlight: Promise<DistillTaskActionResult> | null = null;
let pollInFlight = false;

let lastPersist: PersistReport | null = null;
let lastNoteWrite: NoteWriteReport | null = null;
let lastAudioGrab: AudioGrabReport | null = null;
let lastExtensionCapture: ExtensionCaptureReport | null = null;
const displayMediaCalls: DisplayMediaCall[] = [];
/** Live display-media intent reported by the trusted workbench renderer. */
let liveCaptureIntent: DisplayMediaIntent | null = null;
/** webContents id that reported the live intent; stale across window rebuilds. */
let liveCaptureIntentOwnerId: number | null = null;
let captureIntentExpiryTimer: NodeJS.Timeout | null = null;
/**
 * Audit #06 P1-04: increments whenever the main workbench document is replaced
 * (reload, crash recovery or main-frame navigation). The same WebContents id
 * survives, so intent authorization must also match this generation.
 */
let workspaceDocumentGeneration = 0;
let receiver: ReceiverHandle | null = null;

/**
 * Audit #03 P1-03: drop a display-media intent that stopped being refreshed
 * (hung renderer, suspended machine) even before the next display request, so
 * "active" can never linger forever. Re-armed on every accepted report.
 */
function refreshAudioMediaIntentWatchdog(): void {
  if (captureIntentExpiryTimer) {
    clearTimeout(captureIntentExpiryTimer);
    captureIntentExpiryTimer = null;
  }
  if (!liveCaptureIntent) return;
  captureIntentExpiryTimer = setTimeout(() => {
    captureIntentExpiryTimer = null;
    liveCaptureIntent = null;
    liveCaptureIntentOwnerId = null;
    appendLog('display-media-intent-expired', {
      maxAgeMs: DISPLAY_MEDIA_INTENT_MAX_AGE_MS
    });
  }, DISPLAY_MEDIA_INTENT_MAX_AGE_MS);
  // Never keep the event loop alive for a diagnostic watchdog.
  captureIntentExpiryTimer.unref?.();
}

/** Audit #06 P1-04: fail-closed reset for reload/crash/navigation/close. */
function clearLiveCaptureIntent(reason: string): void {
  if (captureIntentExpiryTimer) {
    clearTimeout(captureIntentExpiryTimer);
    captureIntentExpiryTimer = null;
  }
  const hadIntent = liveCaptureIntent !== null || liveCaptureIntentOwnerId !== null;
  liveCaptureIntent = null;
  liveCaptureIntentOwnerId = null;
  if (hadIntent) appendLog('display-media-intent-cleared', { reason });
}

function beginWorkspaceDocument(reason: string): void {
  workspaceDocumentGeneration += 1;
  clearLiveCaptureIntent(reason);
}

const ZOOM_STEP = 0.1;
type ZoomKeyAction = 'in' | 'out' | 'reset';
/** Audit #07 P2-05: local media picker accepts both video and standalone audio. */
export const LOCAL_MEDIA_PICKER_EXTENSIONS = [
  'mp4',
  'mkv',
  'webm',
  'mov',
  'm4v',
  'avi',
  'flv',
  'ts',
  'mp3',
  'm4a',
  'wav',
  'aac',
  'flac',
  'ogg',
  'opus'
] as const;
const moduleWindows = new Set<BrowserWindow>();
const vaultModuleWindows = new Set<BrowserWindow>();
/**
 * Audit #06 P1-02: creation-time module role keyed by WebContents id. The
 * current URL is never used to infer (or re-infer) a window's role.
 */
const moduleRoleByWebContentsId = new Map<number, ModuleId>();
// App-lifetime registry: survives main-window close/recreate so detached
// module windows remain addressable, broadcast once, and never duplicate.
const moduleWindowRegistry: ModuleWindowRegistry = createModuleWindowRegistry();
let lastSyncedUiZoom = 1;

/**
 * P0-2: live (unsaved) `studydesk-card:<id>` references per renderer
 * `webContents.id`. Cleared whenever that webContents is destroyed.
 */
export type ActiveNoteRefRegistry = Map<number, Array<{ cardId: string; lessonLabel: string }>>;
const activeNoteRefsByWebContents: ActiveNoteRefRegistry = new Map();
const noteRefCleanupWebContents = new Set<number>();

/** W06: renderer must answer an `A` grab within 15s or the grab auto-unlocks. */
export const AUDIO_GRAB_TIMEOUT_MS = 15_000;
/** Round 1 P0-2: bounded wait for the final audio chunk to persist before sealing a lesson. */
export const LESSON_DRAIN_TIMEOUT_MS = 1800;
/** R2: renderer flush confirmation timeout — timeout must never be reported as a confirmed flush. */
export const RENDERER_AUDIO_FLUSH_TIMEOUT_MS = 600;
/** W07: bounded wait for plugin disposal before closing SQLite stores. */
export const QUIT_DISPOSE_TIMEOUT_MS = 6000;
/** P0-1: graceful window-close / quit tail-flush budget (flush + drain + seal). */
export const WINDOW_CLOSE_TAIL_FLUSH_TIMEOUT_MS = 4500;
/** P1-02: a newer start request invalidates every older open→probe→start chain. */
let startWebDistillRequestSeq = 0;
let activeStartRequest: { seq: number; resumeTaskId: string | null } | null = null;
/** Tracks the canonical URL of an intentional MCP foreground navigation so its own lesson-change event does not self-invalidate the launch sequence. */
let foregroundExpectedNavCanonical: string | null = null;
/** P0-1: true while the close/quit tail flush or shutdown owns the session. */
let distillTailFlushInProgress = false;

export interface AudioGrabContext {
  cardId: string;
  requestId: string;
  startedAt: number;
  playbackBefore: PlaybackState;
}

/**
 * W06 request protocol: one pending `A` grab at a time, keyed by `requestId`.
 * A late submit for an old request can never unlock a newer request, and an
 * unanswered request auto-unlocks after `timeoutMs`.
 */
export class AudioGrabGate {
  private context: AudioGrabContext | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly timeoutMs: number;
  private readonly onTimeout?: (context: AudioGrabContext) => void;
  private readonly now: () => number;

  constructor(
    options: {
      timeoutMs?: number;
      onTimeout?: (context: AudioGrabContext) => void;
      now?: () => number;
    } = {}
  ) {
    this.timeoutMs = options.timeoutMs ?? AUDIO_GRAB_TIMEOUT_MS;
    this.onTimeout = options.onTimeout;
    this.now = options.now ?? (() => performance.now());
  }

  get current(): AudioGrabContext | null {
    return this.context;
  }

  isGrabbing(): boolean {
    return this.context !== null;
  }

  start(cardId: string, requestId: string, playbackBefore: PlaybackState): AudioGrabContext {
    this.clearTimer();
    const context: AudioGrabContext = {
      cardId,
      requestId,
      startedAt: this.now(),
      playbackBefore: { ...playbackBefore }
    };
    this.context = context;
    this.timer = setTimeout(() => {
      if (this.context !== context) return;
      this.timer = null;
      this.context = null;
      try {
        this.onTimeout?.(context);
      } catch {
        // Timeout bookkeeping must never take down main.
      }
    }, this.timeoutMs);
    return context;
  }

  /** Legacy renderers omit `requestId`; when present it must match exactly. */
  accepts(requestId: string | undefined, cardId: string): boolean {
    if (!this.context || this.context.cardId !== cardId) return false;
    if (requestId !== undefined && requestId !== this.context.requestId) return false;
    return true;
  }

  /** Only the still-active context can be finished; stale contexts are ignored. */
  finish(context: AudioGrabContext | null): boolean {
    if (!context || this.context !== context) return false;
    this.clearTimer();
    this.context = null;
    return true;
  }

  cancel(): AudioGrabContext | null {
    const current = this.context;
    if (!current) return null;
    this.clearTimer();
    this.context = null;
    return current;
  }

  dispose(): void {
    this.clearTimer();
    this.context = null;
  }

  private clearTimer(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
  }
}

const audioGrabGate = new AudioGrabGate({
  onTimeout: (context) => {
    audioState = {
      ...audioState,
      grabbing: false,
      grabbingCardId: null,
      lastError: '等待录音回传超时'
    };
    appendLog('audio-grab-timeout', { cardId: context.cardId, requestId: context.requestId });
    toast('info', '等待录音回传超时，已解除抓取，可重新按 A');
    broadcastState();
  }
});

/** D01: browse filter may move to any day, capture clock never does. */
export function planStudyDaySelection(
  requestedDay: unknown,
  currentCaptureDay: string
): { selectedDay: string; followingToday: boolean } {
  const requested = typeof requestedDay === 'string' ? requestedDay.trim() : '';
  const next = /^\d{4}-\d{2}-\d{2}$/.test(requested) ? requested : currentCaptureDay;
  return { selectedDay: next, followingToday: next === currentCaptureDay };
}

/** D01: opening a lesson with yesterday's cards only moves the browse filter. */
export function planLessonBrowseDay(
  matchedDay: string,
  currentCaptureDay: string
): { selectedDay: string; followingToday: boolean } {
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(matchedDay) ? matchedDay : currentCaptureDay;
  return { selectedDay: valid, followingToday: valid === currentCaptureDay };
}

/** W03: a frozen selection snapshot is invalid once navigation/generation moved. */
export function isSelectionSnapshotStale(
  meta: Pick<SelectionMeta, 'courseUrl' | 'viewGeneration'> | null,
  current: { url: string; viewGeneration: number }
): boolean {
  if (!meta) return true;
  if (meta.viewGeneration !== current.viewGeneration) return true;
  if (meta.courseUrl && current.url !== meta.courseUrl) return true;
  return false;
}

export const COURSE_HIDDEN_CAPTURE_HINT = '请先切回分栏显示视频画面后再截帧';

/** R4 #3: platform-aware hint when direct video frame capture finds no usable video frame. */
export function formatDirectFrameMissingToast(
  platform: string = process.platform,
  shortcuts?: ShortcutOverrides
): string {
  const effective = resolveEffectiveShortcuts(shortcuts);
  const selectBinding = effective['notes.selectCaptureFrame'] || 'Mod+Alt+S';
  const label = formatShortcutLabel(selectBinding, platform);
  return `当前页未检测到视频画面，请改用自由框选 (${label})`;
}

/** R4 #3: reject a direct frame capture if navigation or canonical lesson identity moved mid-probe. */
export function isDirectFrameCaptureStale(
  snapshot: { url: string; viewGeneration: number },
  current: { url: string; viewGeneration: number }
): boolean {
  if (snapshot.viewGeneration !== current.viewGeneration) return true;
  const startCanonical = canonicalizeLessonUrl(snapshot.url);
  const currentCanonical = canonicalizeLessonUrl(current.url);
  if (startCanonical !== currentCanonical) return true;
  if (snapshot.url && current.url && snapshot.url !== current.url) return true;
  return false;
}

export interface DirectFrameCaptureDeps {
  getSnapshot: () => { url: string; viewGeneration: number } | null;
  captureFrame: (options: CaptureCourseFrameOptions) => Promise<CapturedCourseFrame | null>;
  saveCard: (frame: CapturedCourseFrame, snapshotUrl: string) => void;
  toast: (tone: 'info' | 'success' | 'error', text: string) => void;
  platform: string;
  shortcuts?: ShortcutOverrides;
}

/**
 * R4 #3: direct frame capture disables viewport fallback by default and
 * re-validates page generation + URL/canonical lesson identity before saving.
 */
export async function runDirectVideoFrameCapture(
  deps: DirectFrameCaptureDeps
): Promise<'saved' | 'missing' | 'stale'> {
  const start = deps.getSnapshot();
  if (!start || !start.url || start.url.startsWith('file:')) {
    deps.toast('info', '请先打开一个视频或课程页面后再插帧');
    return 'missing';
  }
  const frame = await deps.captureFrame({
    allowViewportFallback: false,
    ignoreDistillPause: true
  });
  const after = deps.getSnapshot();
  if (
    !after ||
    isDirectFrameCaptureStale(start, after) ||
    (frame?.url
      ? isDirectFrameCaptureStale(start, { url: frame.url, viewGeneration: after.viewGeneration })
      : false)
  ) {
    deps.toast('info', '页面已切换来源，本次插帧已取消，请重试');
    return 'stale';
  }
  if (!frame || frame.png.length === 0 || frame.captureSource === 'viewport') {
    deps.toast('info', formatDirectFrameMissingToast(deps.platform, deps.shortcuts));
    return 'missing';
  }
  deps.saveCard(frame, start.url);
  return 'saved';
}

/** W08: two course-view rectangles describe the same geometry. */
export function sameCourseGeometry(
  a: { x: number; y: number; width: number; height: number } | null | undefined,
  b: { x: number; y: number; width: number; height: number } | null | undefined
): boolean {
  if (!a || !b) return a === b;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/**
 * W08: a frozen selection snapshot is invalid once the course view moved or
 * was resized, even when the user has not pressed the mouse yet.
 */
export function isSelectionGeometryStale(
  frozen:
    | {
        geometryVersion?: number;
        courseBounds?: { x: number; y: number; width: number; height: number } | null;
      }
    | null
    | undefined,
  current: {
    geometryVersion: number;
    courseBounds?: { x: number; y: number; width: number; height: number } | null;
  }
): boolean {
  if (!frozen) return true;
  if (typeof frozen.geometryVersion !== 'number') return true;
  if (frozen.geometryVersion !== current.geometryVersion) return true;
  const frozenBounds = frozen.courseBounds ?? null;
  const currentBounds = current.courseBounds ?? null;
  if (frozenBounds && currentBounds && !sameCourseGeometry(frozenBounds, currentBounds)) {
    return true;
  }
  return false;
}

/**
 * D02: while a background distill session is actively recording the same
 * lesson, foreground manual captures join its study day even after 05:00 so a
 * single lesson never splits across two day packs.
 */
export function resolveActiveSessionDay(input: {
  captureDay: string;
  activeTask: { day?: string | null; sourceUrl?: string | null } | null;
  currentCourseUrl: string;
}): string {
  const task = input.activeTask;
  if (!task) return input.captureDay;
  const taskDay =
    typeof task.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(task.day) ? task.day : '';
  if (!taskDay) return input.captureDay;
  const taskUrl = typeof task.sourceUrl === 'string' ? task.sourceUrl.trim() : '';
  const currentUrl =
    typeof input.currentCourseUrl === 'string' ? input.currentCourseUrl.trim() : '';
  if (!taskUrl || !currentUrl) return input.captureDay;
  return isSameLessonUrl(taskUrl, currentUrl) ? taskDay : input.captureDay;
}

/** W01: only the main workbench window may feed audio state or audio payloads. */
export function isMainWindowSender(sender: unknown, mainWebContents: unknown): boolean {
  return Boolean(mainWebContents) && sender === mainWebContents;
}

/** W30: only the main workbench window may move/resize the native course view. */
export function isCourseBoundsSender(sender: unknown, mainWebContents: unknown): boolean {
  return isMainWindowSender(sender, mainWebContents);
}

const DETACHABLE_MODULE_IDS: readonly ModuleId[] = DETACHABLE_IPC_MODULES;

/** Reads PNG pixel dimensions from the IHDR header (DIP vs device pixels vary on HiDPI). */
export function pngPixelSize(png: Buffer): { width: number; height: number } | null {
  if (
    png.length >= 24 &&
    png[0] === 0x89 &&
    png[1] === 0x50 &&
    png[2] === 0x4e &&
    png[3] === 0x47
  ) {
    return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
  }
  return null;
}

/** Selection IPC legitimately comes from the selector overlay (or shell Esc). */
export function isSelectionSender(
  sender: unknown,
  mainWebContents: unknown,
  selectorWebContents: unknown
): boolean {
  return Boolean(sender) && (sender === mainWebContents || sender === selectorWebContents);
}

/**
 * B05: while focus is unknown, in an editable field, or inside an IME
 * composition, single-letter shortcuts must belong to the webpage.
 */
export function shouldPassKeyToWebPage(
  input: { isComposing?: boolean },
  state: CourseInputState
): boolean {
  if (input.isComposing === true) return true;
  if (!state.known) return true;
  return state.editable || state.composing;
}

/**
 * W34: hold-to-3x keyboard events are handled by the injected page script.
 * Main only tracks the ArrowRight/ArrowLeft keydown (when the page can observe
 * it, i.e. B05 says focus is known, editable-free and not composing) so the
 * matching keyup can act as a safety net that forces a release.
 */
export interface CourseShortcutInputLike {
  type?: string;
  key?: string;
  meta?: boolean;
  control?: boolean;
  alt?: boolean;
  shift?: boolean;
  isAutoRepeat?: boolean;
  isComposing?: boolean;
}

export function isHeldVideoShortcutKey(key: unknown): key is 'ArrowLeft' | 'ArrowRight' {
  return key === 'ArrowLeft' || key === 'ArrowRight';
}

export function shouldTrackVideoShortcutHold(
  input: CourseShortcutInputLike,
  state: CourseInputState
): boolean {
  if (!input || input.type !== 'keyDown') return false;
  if (!isHeldVideoShortcutKey(input.key)) return false;
  if (input.isAutoRepeat === true) return false;
  if (input.meta || input.control || input.alt || input.shift) return false;
  if (input.isComposing === true) return false;
  if (!state.known) return false;
  return !state.editable && !state.composing;
}

export interface AudioStateReportRecord {
  listening?: boolean;
  ringSeconds?: number;
  lastError?: string | null;
  ownerWindow?: string;
  stalled?: boolean;
  captureIntent?: {
    intentId?: unknown;
    active?: unknown;
    mode?: unknown;
    taskId?: unknown;
    captureSessionId?: unknown;
    captureAudio?: unknown;
  } | null;
}

/**
 * Audit #03 P1-03: normalize the renderer's live display-media intent. It is
 * only trusted when it names a task + capture session; anything malformed
 * clears intent so a stale report cannot keep media available.
 */
export function normalizeCaptureIntent(raw: unknown): DisplayMediaIntent | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as {
    intentId?: unknown;
    active?: unknown;
    mode?: unknown;
    taskId?: unknown;
    captureSessionId?: unknown;
    captureAudio?: unknown;
  };
  if (record.active !== true) return null;
  const intentId = typeof record.intentId === 'string' ? record.intentId.trim() : '';
  if (!intentId) return null;
  const mode: 'manual-ring' | 'auto-distill' | null =
    record.mode === 'auto-distill'
      ? 'auto-distill'
      : record.mode === 'manual-ring' || record.mode === undefined
        ? 'manual-ring'
        : null;
  if (!mode) return null;
  const taskId = typeof record.taskId === 'string' ? record.taskId.trim() : '';
  const captureSessionId =
    typeof record.captureSessionId === 'string' ? record.captureSessionId.trim() : '';
  if (mode === 'auto-distill' && (!taskId || !captureSessionId)) return null;
  return {
    intentId,
    active: true,
    mode,
    taskId: mode === 'auto-distill' ? taskId : null,
    captureSessionId: mode === 'auto-distill' ? captureSessionId : null,
    captureAudio: record.captureAudio !== false
  };
}

/** W01/A12: detached reports are dropped; a stalled report flips listening off. */
export function applyAudioStateReport(
  previous: AudioState,
  record: AudioStateReportRecord
): {
  accepted: boolean;
  stalled: boolean;
  state: AudioState;
  captureIntent: DisplayMediaIntent | null;
} {
  if (record.ownerWindow === 'detached') {
    return { accepted: false, stalled: false, state: previous, captureIntent: null };
  }
  const stalled = record.stalled === true;
  return {
    accepted: true,
    stalled,
    captureIntent: normalizeCaptureIntent(record.captureIntent),
    state: {
      ...previous,
      listening: stalled ? false : Boolean(record.listening),
      ringSeconds: Math.max(0, Number(record.ringSeconds) || 0),
      lastError: stalled
        ? (record.lastError ?? '音频采集已暂停（可能来自休眠或设备切换）')
        : record.listening
          ? null
          : (record.lastError ?? previous.lastError)
    }
  };
}

export function normalizeAudioSubmitSegments(input: {
  segments?: AudioSubmitSegment[];
  videoStartSeconds?: number;
  videoEndSeconds?: number;
  playbackRate?: number;
  durationSeconds?: number;
}): AudioSubmitSegment[] {
  const list = Array.isArray(input.segments) ? input.segments : [];
  const valid = list
    .filter(
      (segment) =>
        segment &&
        Number.isFinite(segment.videoStartSeconds) &&
        Number.isFinite(segment.durationSeconds) &&
        segment.durationSeconds > 0 &&
        Number.isFinite(segment.wavOffsetSeconds)
    )
    .map((segment) => {
      const rate =
        Number.isFinite(segment.playbackRate) && segment.playbackRate > 0
          ? segment.playbackRate
          : 1;
      const start = Math.max(0, segment.videoStartSeconds);
      const end =
        Number.isFinite(segment.videoEndSeconds) && segment.videoEndSeconds >= start
          ? segment.videoEndSeconds
          : start + segment.durationSeconds * rate;
      return {
        videoStartSeconds: start,
        videoEndSeconds: end,
        playbackRate: rate,
        durationSeconds: segment.durationSeconds,
        wavOffsetSeconds: Math.max(0, segment.wavOffsetSeconds)
      };
    })
    .sort((a, b) => a.wavOffsetSeconds - b.wavOffsetSeconds);
  if (valid.length > 0) return valid;
  if (typeof input.videoStartSeconds === 'number' && Number.isFinite(input.videoStartSeconds)) {
    const rate =
      typeof input.playbackRate === 'number' &&
      Number.isFinite(input.playbackRate) &&
      input.playbackRate > 0
        ? input.playbackRate
        : 1;
    const duration =
      typeof input.durationSeconds === 'number' &&
      Number.isFinite(input.durationSeconds) &&
      input.durationSeconds > 0
        ? input.durationSeconds
        : 0;
    const start = Math.max(0, input.videoStartSeconds);
    const end =
      typeof input.videoEndSeconds === 'number' &&
      Number.isFinite(input.videoEndSeconds) &&
      input.videoEndSeconds >= start
        ? input.videoEndSeconds
        : start + duration * rate;
    return [
      {
        videoStartSeconds: start,
        videoEndSeconds: end,
        playbackRate: rate,
        durationSeconds: duration,
        wavOffsetSeconds: 0
      }
    ];
  }
  return [];
}

export function mapAudioTimeToCourseSeconds(
  wavSeconds: number,
  segments: AudioSubmitSegment[]
): number {
  if (segments.length === 0) return Math.max(0, wavSeconds);
  const t = Math.max(0, wavSeconds);
  let chosen = segments[segments.length - 1] as AudioSubmitSegment;
  for (const segment of segments) {
    if (t >= segment.wavOffsetSeconds && t < segment.wavOffsetSeconds + segment.durationSeconds) {
      chosen = segment;
      break;
    }
    if (t >= segment.wavOffsetSeconds) chosen = segment;
  }
  const local = Math.max(0, Math.min(t - chosen.wavOffsetSeconds, chosen.durationSeconds));
  let mapped = chosen.videoStartSeconds + local * chosen.playbackRate;
  if (
    typeof chosen.videoEndSeconds === 'number' &&
    chosen.videoEndSeconds > chosen.videoStartSeconds
  ) {
    mapped = Math.min(mapped, chosen.videoEndSeconds);
  }
  return Math.max(0, mapped);
}

export interface MappedTranscriptTimeline {
  segments: TranscriptSegment[];
  audioWindowStart: number | null;
  audioDurationSeconds: number;
  transcriptTimeBase: 'window_relative' | 'course_absolute';
  /** A13: true when any mapped timestamp is an approximation (ASR-estimated or fallback pacing). */
  timeEstimated: boolean;
}

const TIMELINE_CONTINUITY_EPSILON_SECONDS = 0.75;

/**
 * A13: rebuilds a mapped transcript segment without dropping the non-enumerable
 * `segmentId` / `timeEstimated` flags attached by the transcriber.
 */
function timelineSegment(
  segment: TranscriptSegment,
  time: number,
  forceEstimated = false
): TranscriptSegment {
  return {
    time,
    text: segment.text,
    ...(typeof segment.segmentId === 'string' && segment.segmentId
      ? { segmentId: segment.segmentId }
      : {}),
    ...(forceEstimated || segment.timeEstimated === true ? { timeEstimated: true } : {})
  };
}

/**
 * A13: detects when the manual `A` grab pacing metadata had to fall back to a
 * default playbackRate (or carried no usable rate), so mapped timestamps are
 * only approximate and must be marked `timeEstimated: true`.
 */
export function hasAudioSubmitPlaybackFallback(input: {
  segments?: AudioSubmitSegment[];
  videoStartSeconds?: number;
  playbackRate?: number;
}): boolean {
  const segments = Array.isArray(input.segments) ? input.segments : [];
  const usable = segments.filter(
    (segment) =>
      Boolean(segment) &&
      Number.isFinite(segment.videoStartSeconds) &&
      Number.isFinite(segment.durationSeconds) &&
      segment.durationSeconds > 0 &&
      Number.isFinite(segment.wavOffsetSeconds)
  );
  if (usable.length > 0) {
    return usable.some(
      (segment) => !(Number.isFinite(segment.playbackRate) && segment.playbackRate > 0)
    );
  }
  if (typeof input.videoStartSeconds === 'number' && Number.isFinite(input.videoStartSeconds)) {
    return !(
      typeof input.playbackRate === 'number' &&
      Number.isFinite(input.playbackRate) &&
      input.playbackRate > 0
    );
  }
  return false;
}

/**
 * R4: a recording is one continuous window when every segment starts where the
 * previous one ended (rate changes and pauses keep the course clock monotonic).
 * Any forward/backward seek breaks the single-window assumption.
 */
export function isContinuousAudioTimeline(audioSegments: AudioSubmitSegment[]): boolean {
  if (audioSegments.length <= 1) return true;
  const ordered = [...audioSegments].sort((a, b) => a.wavOffsetSeconds - b.wavOffsetSeconds);
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1];
    const next = ordered[index];
    if (!previous || !next) continue;
    if (
      Math.abs(next.videoStartSeconds - previous.videoEndSeconds) >
      TIMELINE_CONTINUITY_EPSILON_SECONDS
    ) {
      return false;
    }
  }
  return true;
}

/**
 * A01: maps ASR segments recorded across 3x speed / pause splits back onto the
 * lesson timeline using the renderer's per-segment pacing metadata.
 *
 * R4/M14: the stored coordinate frame is explicit. Continuous windows keep
 * `window_relative` seconds (the exporter adds `audioWindowStart` once); seek /
 * rewind jumps store exact `course_absolute` seconds with a null window start
 * so downstream exporters never add an offset a second time.
 */
export function mapTranscriptToCourseTimeline(
  transcript: TranscriptSegment[],
  audioSegments: AudioSubmitSegment[],
  fallback: { playbackBeforeCurrentTime: number; durationSeconds: number },
  options: { timeEstimated?: boolean } = {}
): MappedTranscriptTimeline {
  // A13: an invalid playbackRate on any pacing segment means the mapper fell
  // back to 1x, so the resulting timestamps are approximations.
  const playbackRateFallback = audioSegments.some(
    (segment) => !(Number.isFinite(segment.playbackRate) && segment.playbackRate > 0)
  );
  const forceEstimated = options.timeEstimated === true || playbackRateFallback;
  const timeEstimated =
    forceEstimated || transcript.some((segment) => segment.timeEstimated === true);
  if (audioSegments.length === 0) {
    const duration = Math.max(
      0,
      Number.isFinite(fallback.durationSeconds) ? fallback.durationSeconds : 0
    );
    const start = Math.max(
      0,
      Math.round((fallback.playbackBeforeCurrentTime - duration) * 100) / 100
    );
    return {
      segments: transcript.map((segment) =>
        timelineSegment(segment, Math.max(0, Math.round(Number(segment.time) || 0)), forceEstimated)
      ),
      audioWindowStart: start,
      audioDurationSeconds: duration,
      transcriptTimeBase: 'window_relative',
      timeEstimated
    };
  }
  const totalWavSeconds = Math.max(
    ...audioSegments.map((segment) => segment.wavOffsetSeconds + segment.durationSeconds)
  );
  const mappedStart = mapAudioTimeToCourseSeconds(0, audioSegments);
  const mappedEnd = mapAudioTimeToCourseSeconds(totalWavSeconds, audioSegments);
  const windowStart = Math.round(mappedStart * 100) / 100;
  const windowSpan = Math.round(Math.max(mappedEnd - mappedStart, 0) * 100) / 100;
  if (isContinuousAudioTimeline(audioSegments)) {
    const relativeSegments = transcript
      .map((segment) =>
        timelineSegment(
          segment,
          Math.max(
            0,
            Math.round(
              mapAudioTimeToCourseSeconds(Math.max(0, Number(segment.time) || 0), audioSegments) -
                mappedStart
            )
          ),
          forceEstimated
        )
      )
      .sort((a, b) => a.time - b.time);
    return {
      segments: relativeSegments,
      audioWindowStart: windowStart,
      audioDurationSeconds: windowSpan,
      transcriptTimeBase: 'window_relative',
      timeEstimated
    };
  }
  const mappedSegments = transcript
    .map((segment) =>
      timelineSegment(
        segment,
        Math.round(
          mapAudioTimeToCourseSeconds(Math.max(0, Number(segment.time) || 0), audioSegments)
        ),
        forceEstimated
      )
    )
    .sort((a, b) => a.time - b.time);
  return {
    segments: mappedSegments,
    audioWindowStart: null,
    audioDurationSeconds: windowSpan,
    transcriptTimeBase: 'course_absolute',
    timeEstimated
  };
}

/** E01: extension captures flagged as distill belong to background material only. */
export function isDistillExtensionCapture(payload: Record<string, unknown>): boolean {
  return payload.track === 'distill' || payload.autoDistill === true;
}

/**
 * E07: caption intervals for a recording window. When the extension did not
 * report explicit intervals, every cue is treated as a short line (<= 6s)
 * clipped to the next cue start.
 */
export function captionIntervalsFromCues(
  cues: ReadonlyArray<Pick<CaptionCue, 'from'>>,
  maxCueSeconds = 6
): Array<[number, number]> {
  const ordered = cues
    .map((cue, index) => ({ from: Number(cue.from), index }))
    .filter((cue) => Number.isFinite(cue.from))
    .map((cue) => ({ from: Math.max(0, cue.from), index: cue.index }))
    .sort((a, b) => a.from - b.from || a.index - b.index);
  const limit = Number.isFinite(maxCueSeconds) && maxCueSeconds > 0 ? maxCueSeconds : 6;
  const intervals: Array<[number, number]> = [];
  for (let index = 0; index < ordered.length; index += 1) {
    const current = ordered[index];
    if (!current) continue;
    const next = ordered[index + 1];
    let end = current.from + limit;
    if (next && next.from > current.from) end = Math.min(end, next.from);
    if (end > current.from) intervals.push([current.from, end]);
  }
  return intervals;
}

/**
 * E07: true caption coverage = union length of caption intervals intersected
 * with the recording window, divided by the real audio duration. Unknown
 * duration returns 0 so partial captions can never skip ASR.
 */
export function computeCaptionCoverageRatio(
  captionIntervals: ReadonlyArray<readonly [number, number]> | null | undefined,
  windowStart: number,
  windowEnd: number,
  audioDurationSeconds: number | null | undefined
): number {
  const duration = Number(audioDurationSeconds);
  if (!Number.isFinite(duration) || duration <= 0) return 0;
  const start = Number.isFinite(windowStart) ? Math.max(0, windowStart) : 0;
  const end = Number.isFinite(windowEnd) && windowEnd > start ? windowEnd : start + duration;
  if (!Array.isArray(captionIntervals) || captionIntervals.length === 0) return 0;
  const clipped: Array<[number, number]> = [];
  for (const interval of captionIntervals) {
    if (!interval || interval.length < 2) continue;
    const left = Number(interval[0]);
    const right = Number(interval[1]);
    if (!Number.isFinite(left) || !Number.isFinite(right)) continue;
    const lo = Math.max(start, Math.min(left, right));
    const hi = Math.min(end, Math.max(left, right));
    if (hi > lo) clipped.push([lo, hi]);
  }
  if (clipped.length === 0) return 0;
  clipped.sort((a, b) => a[0] - b[0]);
  let union = 0;
  let currentStart = clipped[0]?.[0] ?? 0;
  let currentEnd = clipped[0]?.[1] ?? 0;
  for (let index = 1; index < clipped.length; index += 1) {
    const entry = clipped[index];
    if (!entry) continue;
    if (entry[0] <= currentEnd) {
      currentEnd = Math.max(currentEnd, entry[1]);
    } else {
      union += currentEnd - currentStart;
      currentStart = entry[0];
      currentEnd = entry[1];
    }
  }
  union += currentEnd - currentStart;
  return Math.max(0, Math.min(1, union / duration));
}

/**
 * E07: captions only block audio ASR when their merged union covers at least
 * 75% of the real recording duration. Truncated captions, unknown duration or
 * a head+tail-only caption track all still need the audio transcribed.
 */
export function shouldTranscribeExtensionAudio(input: {
  hasCaptions: boolean;
  captionsTruncated?: boolean;
  captionCoverageSeconds?: number | null;
  audioDurationSeconds?: number | null;
  captionCoverageRatio?: number | null;
}): boolean {
  if (!input.hasCaptions) return true;
  if (input.captionsTruncated === true) return true;
  const duration = input.audioDurationSeconds;
  if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0) {
    // E07: unknown duration is conservative — never skip ASR.
    return true;
  }
  if (
    typeof input.captionCoverageRatio === 'number' &&
    Number.isFinite(input.captionCoverageRatio)
  ) {
    return input.captionCoverageRatio < 0.75;
  }
  const coverage = input.captionCoverageSeconds;
  if (typeof coverage !== 'number' || !Number.isFinite(coverage) || coverage <= 0) return true;
  return coverage / duration < 0.75;
}

/**
 * E03 / Astra R1 P1-2: keep real wall-clock audio duration strictly separate
 * from the video timeline span (`endedAtSeconds - startedAtSeconds`) so 2x
 * playback (30s recorded over 60s video) never doubles the recorded audio
 * length while preserving the exact video coverage bounds `[start, end]`.
 */
export function resolveExtensionAudioWindow(input: {
  anchorSeconds: number;
  durationSeconds: number | null;
  startedAtSeconds?: number;
  endedAtSeconds?: number;
}): {
  audioWindowStart: number | null;
  audioDurationSeconds: number | null;
  videoSpanSeconds: number | null;
} {
  const hasStart =
    typeof input.startedAtSeconds === 'number' && Number.isFinite(input.startedAtSeconds);
  const hasEnd = typeof input.endedAtSeconds === 'number' && Number.isFinite(input.endedAtSeconds);
  const videoSpanSeconds =
    hasStart && hasEnd && (input.endedAtSeconds as number) > (input.startedAtSeconds as number)
      ? Math.round(((input.endedAtSeconds as number) - (input.startedAtSeconds as number)) * 100) /
        100
      : null;
  const wallClockSeconds =
    typeof input.durationSeconds === 'number' &&
    Number.isFinite(input.durationSeconds) &&
    input.durationSeconds > 0
      ? Math.round(input.durationSeconds * 100) / 100
      : null;
  const audioDurationSeconds = wallClockSeconds ?? videoSpanSeconds;
  if (hasStart) {
    return {
      audioWindowStart: Math.max(0, Math.round((input.startedAtSeconds as number) * 100) / 100),
      audioDurationSeconds,
      videoSpanSeconds
    };
  }
  const spanForBackfill = videoSpanSeconds ?? audioDurationSeconds;
  return {
    audioWindowStart:
      spanForBackfill !== null
        ? Math.max(0, Math.round((input.anchorSeconds - spanForBackfill) * 100) / 100)
        : null,
    audioDurationSeconds,
    videoSpanSeconds
  };
}

function positiveFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function roundToHundredth(value: number): number {
  return Math.round(value * 100) / 100;
}

export function resolveExtensionCaptureDurationSeconds(
  payload: Record<string, unknown>
): number | null {
  const stats =
    payload.stats && typeof payload.stats === 'object' && !Array.isArray(payload.stats)
      ? (payload.stats as Record<string, unknown>)
      : {};
  // Authoritative video duration: max valid reading, rounded to capture
  // precision (2 decimals) — never the sum of repeated captures/chunks.
  const resolved = resolveAuthoritativeDurationSeconds([
    payload.videoDurationSeconds,
    payload.videoDuration,
    stats.videoDurationSeconds,
    payload.durationSeconds
  ]);
  return resolved === null ? null : roundToHundredth(resolved);
}

export function resolveExtensionCaptureFlags(
  payload: Record<string, unknown>,
  options: { hasAudio: boolean }
): { audioOnly: boolean; hasImage: boolean } {
  const explicitAudioOnly = typeof payload.audioOnly === 'boolean' ? payload.audioOnly : undefined;
  const explicitHasImage = typeof payload.hasImage === 'boolean' ? payload.hasImage : undefined;
  if (explicitAudioOnly !== undefined) {
    return {
      audioOnly: explicitAudioOnly,
      hasImage: explicitHasImage ?? !explicitAudioOnly
    };
  }
  if (explicitHasImage !== undefined) {
    return {
      audioOnly: !explicitHasImage && options.hasAudio,
      hasImage: explicitHasImage
    };
  }
  const label = typeof payload.label === 'string' ? payload.label : '';
  const isAudioCompanion =
    options.hasAudio &&
    (payload.kind === 'audio' ||
      label.startsWith('distill-audio-') ||
      payload.captureKind === 'audio');
  return { audioOnly: isAudioCompanion, hasImage: !isAudioCompanion };
}

export interface ExtensionRateSegment {
  videoStart: number;
  videoEnd: number;
  wallStartMs: number;
  wallEndMs: number;
  playbackRate: number;
  paused?: boolean;
}

export interface MappedExtensionTimeline {
  segments: TranscriptSegment[];
  audioWindowStart: number | null;
  audioDurationSeconds: number | null;
  transcriptTimeBase: 'window_relative' | 'course_absolute';
  /** True when timestamps are a coarse anchor estimate instead of exact pacing data. */
  timeEstimated: boolean;
}

const EXTENSION_TIMELINE_EPSILON_SECONDS = 0.75;

export function normalizeExtensionRateSegments(raw: unknown): ExtensionRateSegment[] {
  if (!Array.isArray(raw)) return [];
  const segments: ExtensionRateSegment[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const videoStart = Number(record.videoStart);
    const videoEnd = Number(record.videoEnd);
    const wallStartMs = Number(record.wallStartMs);
    const wallEndMs = Number(record.wallEndMs);
    const playbackRate = Number(record.playbackRate);
    if (![videoStart, videoEnd, wallStartMs, wallEndMs].every(Number.isFinite)) continue;
    if (wallEndMs < wallStartMs) continue;
    const safeStart = Math.max(0, videoStart);
    const rate = Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1;
    segments.push({
      videoStart: safeStart,
      videoEnd: Math.max(safeStart, videoEnd),
      wallStartMs,
      wallEndMs,
      playbackRate: rate,
      ...(record.paused === true ? { paused: true } : {})
    });
  }
  return segments.sort((a, b) => a.wallStartMs - b.wallStartMs);
}

function extensionRateSegmentsContinuous(rateSegments: ExtensionRateSegment[]): boolean {
  if (rateSegments.length <= 1) return true;
  for (let index = 1; index < rateSegments.length; index += 1) {
    const previous = rateSegments[index - 1];
    const next = rateSegments[index];
    if (!previous || !next) continue;
    if (Math.abs(next.videoStart - previous.videoEnd) > EXTENSION_TIMELINE_EPSILON_SECONDS) {
      return false;
    }
  }
  return true;
}

function mapWallSecondsThroughRateSegments(
  wallSeconds: number,
  rateSegments: ExtensionRateSegment[],
  wallZeroMs: number
): number {
  const wallMs = wallZeroMs + Math.max(0, wallSeconds) * 1000;
  let chosen = rateSegments[0];
  for (const segment of rateSegments) {
    if (segment.wallStartMs <= wallMs) chosen = segment;
  }
  if (!chosen) return Math.max(0, wallSeconds);
  const clampedMs = Math.min(Math.max(wallMs, chosen.wallStartMs), chosen.wallEndMs);
  if (chosen.paused === true) return chosen.videoStart;
  const localSeconds = Math.max(0, (clampedMs - chosen.wallStartMs) / 1000);
  const mapped = chosen.videoStart + localSeconds * chosen.playbackRate;
  return Math.min(chosen.videoEnd, Math.max(chosen.videoStart, mapped));
}

/**
 * E03: converts wall-clock ASR segments from the Chrome extension onto the
 * lesson timeline using the recorded `rateSegments` (playback rate, pause and
 * seek segments). Continuous recordings keep `window_relative` seconds plus an
 * `audioWindowStart` anchor; any seek jump stores `course_absolute` seconds.
 * Legacy payloads without `rateSegments` keep their coarse timestamps but are
 * flagged with `timeEstimated` when only an approximate anchor exists.
 */
export function mapExtensionTranscriptTimeline(
  segments: ReadonlyArray<TranscriptSegment>,
  payload: {
    rateSegments?: unknown;
    startedAtSeconds?: number;
    endedAtSeconds?: number;
  }
): MappedExtensionTimeline {
  const rateSegments = normalizeExtensionRateSegments(payload.rateSegments);
  const input = Array.isArray(segments) ? segments : [];
  if (rateSegments.length > 0) {
    const first = rateSegments[0] as ExtensionRateSegment;
    const wallZeroMs = first.wallStartMs;
    const continuous = extensionRateSegmentsContinuous(rateSegments);
    const windowStart = Math.max(0, Math.round(first.videoStart * 100) / 100);
    const minStart = Math.min(...rateSegments.map((segment) => segment.videoStart));
    const maxEnd = Math.max(...rateSegments.map((segment) => segment.videoEnd));
    const span = Math.max(0, Math.round((maxEnd - minStart) * 100) / 100);
    const mapped = input
      .map((segment) => {
        const courseSeconds = mapWallSecondsThroughRateSegments(
          Math.max(0, Number(segment.time) || 0),
          rateSegments,
          wallZeroMs
        );
        const time = continuous
          ? Math.max(0, Math.round(courseSeconds - first.videoStart))
          : Math.round(courseSeconds);
        return timelineSegment(segment, time);
      })
      .sort((a, b) => a.time - b.time);
    return {
      segments: mapped,
      audioWindowStart: continuous ? windowStart : null,
      audioDurationSeconds: span,
      transcriptTimeBase: continuous ? 'window_relative' : 'course_absolute',
      timeEstimated: false
    };
  }
  const startedAt =
    typeof payload.startedAtSeconds === 'number' && Number.isFinite(payload.startedAtSeconds)
      ? Math.max(0, payload.startedAtSeconds)
      : null;
  const endedAt =
    typeof payload.endedAtSeconds === 'number' && Number.isFinite(payload.endedAtSeconds)
      ? Math.max(0, payload.endedAtSeconds)
      : null;
  const inputEstimated = input.some((segment) => segment.timeEstimated === true);
  const passThrough = input.map((segment) =>
    timelineSegment(segment, Math.max(0, Math.round(Number(segment.time) || 0)))
  );
  let timeEstimated = startedAt === null || endedAt === null || inputEstimated;
  if (startedAt !== null && endedAt !== null) {
    const wallSpan = Math.max(0, endedAt - startedAt);
    const maxTime = passThrough.reduce((max, segment) => Math.max(max, segment.time), 0);
    if (maxTime > wallSpan + 1.5) timeEstimated = true;
  }
  return {
    segments: timeEstimated
      ? passThrough.map((segment) => ({ ...segment, timeEstimated: true as const }))
      : passThrough,
    audioWindowStart: startedAt,
    audioDurationSeconds:
      startedAt !== null && endedAt !== null
        ? Math.max(0, Math.round((endedAt - startedAt) * 100) / 100)
        : null,
    transcriptTimeBase: 'window_relative',
    timeEstimated
  };
}

/**
 * B03: decides whether an audio chunk may be written into a distill task.
 * Chunks carrying a different lesson URL, or arriving while the user is on
 * another lesson after a switch, are refused; switching back to the task's
 * original lesson re-enables the task.
 */
export function evaluateDistillAudioChunkLesson(input: {
  chunkCourseUrl?: string;
  taskCourseUrl?: string;
  currentCourseUrl?: string;
  chunkMediaKey?: string | null;
  taskMediaKey?: string | null;
  currentMediaKey?: string | null;
  blockedForLessonSwitch?: boolean;
  /** True during the bounded post-switch drain of an auto-finalized task. */
  drainingAfterFinalize?: boolean;
}): { ok: boolean; error?: string; clearBlock?: boolean } {
  const taskUrl = typeof input.taskCourseUrl === 'string' ? input.taskCourseUrl.trim() : '';
  const chunkUrl = typeof input.chunkCourseUrl === 'string' ? input.chunkCourseUrl.trim() : '';
  const currentUrl =
    typeof input.currentCourseUrl === 'string' ? input.currentCourseUrl.trim() : '';
  const taskMediaKey = typeof input.taskMediaKey === 'string' ? input.taskMediaKey.trim() : '';
  const chunkMediaKey = typeof input.chunkMediaKey === 'string' ? input.chunkMediaKey.trim() : '';
  const currentMediaKey =
    typeof input.currentMediaKey === 'string' ? input.currentMediaKey.trim() : '';
  if (taskMediaKey && chunkMediaKey && taskMediaKey !== chunkMediaKey) {
    return {
      ok: false,
      error: '音频分片所属视频与蒸馏任务不一致，已拒绝跨视频混入（W9）'
    };
  }
  if (
    taskUrl &&
    chunkUrl &&
    /^https?:\/\//i.test(chunkUrl) &&
    !isSameLessonUrl(chunkUrl, taskUrl)
  ) {
    return { ok: false, error: '音频分片所属讲次与蒸馏任务不一致，已拒绝写入（B03）' };
  }
  const currentIsWeb = /^https?:\/\//i.test(currentUrl);
  const currentMatches = Boolean(taskUrl) && currentIsWeb && isSameLessonUrl(currentUrl, taskUrl);
  const chunkMatches = Boolean(taskUrl) && Boolean(chunkUrl) && isSameLessonUrl(chunkUrl, taskUrl);
  const mediaCurrentMatches = !taskMediaKey || !currentMediaKey || taskMediaKey === currentMediaKey;
  const chunkMediaMatches = !taskMediaKey || !chunkMediaKey || taskMediaKey === chunkMediaKey;
  const currentMediaDiffers = Boolean(
    taskMediaKey && currentMediaKey && taskMediaKey !== currentMediaKey
  );
  const explicitTaskMedia = Boolean(chunkMediaKey && chunkMediaKey === taskMediaKey);
  if (currentMediaDiffers && !explicitTaskMedia) {
    return {
      ok: false,
      error: '当前视频与蒸馏任务不一致，已拒绝写入音频（W9）'
    };
  }
  if (input.blockedForLessonSwitch === true) {
    if (!taskUrl && !taskMediaKey) return { ok: true, clearBlock: true };
    if (explicitTaskMedia && (!taskUrl || chunkMatches)) return { ok: true };
    // A chunk explicitly tagged with the task's own lesson is a buffered tail
    // from before the switch — accept it; only the task's lesson may proceed.
    if ((!taskUrl || chunkMatches) && chunkMediaMatches) return { ok: true };
    if ((!taskUrl || currentMatches) && mediaCurrentMatches) {
      return { ok: true, clearBlock: true };
    }
    return {
      ok: false,
      error: '已切换到其他讲次：请先切回原课程再继续向该任务写入音频（B03）'
    };
  }
  if (chunkMatches && chunkMediaMatches) return { ok: true };
  if (input.drainingAfterFinalize === true) return { ok: true };
  if (taskUrl && currentIsWeb && !isSameLessonUrl(currentUrl, taskUrl)) {
    return { ok: false, error: '当前课程与蒸馏任务不一致，已拒绝写入音频（B03）' };
  }
  if (taskMediaKey && currentMediaKey && taskMediaKey !== currentMediaKey) {
    if (chunkMediaKey && chunkMediaKey === taskMediaKey) return { ok: true };
    return {
      ok: false,
      error: '当前视频与蒸馏任务不一致，已拒绝写入音频（W9）'
    };
  }
  return { ok: true };
}

/** P13: accepts both the new `{ kind, draft }` request and the legacy kind string. */
export function parseSettingsTestRequest(
  raw: unknown
): { kind: 'asr' | 'llm' | 'embedding'; draft?: EndpointTestDraft } | null {
  let kindRaw: unknown = raw;
  let draft: EndpointTestDraft | undefined;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as { kind?: unknown; draft?: unknown };
    kindRaw = record.kind;
    if (record.draft && typeof record.draft === 'object' && !Array.isArray(record.draft)) {
      draft = record.draft as EndpointTestDraft;
    }
  }
  if (kindRaw !== 'asr' && kindRaw !== 'llm' && kindRaw !== 'embedding') return null;
  return draft ? { kind: kindRaw, draft } : { kind: kindRaw };
}

/** D13: normalizes renderer-reported live draft references. */
export function normalizeActiveNoteRefs(
  raw: unknown
): Array<{ cardId: string; lessonLabel: string }> {
  if (!Array.isArray(raw)) return [];
  const refs: Array<{ cardId: string; lessonLabel: string }> = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as { cardId?: unknown; lessonLabel?: unknown };
    const cardId = typeof record.cardId === 'string' ? record.cardId.trim() : '';
    if (!cardId) continue;
    const lessonLabel =
      typeof record.lessonLabel === 'string' && record.lessonLabel.trim()
        ? record.lessonLabel.trim()
        : '未保存草稿';
    refs.push({ cardId, lessonLabel });
  }
  return refs;
}

/**
 * D13: merges persisted lesson-note references with live (unsaved) renderer
 * draft references, de-duplicated by lesson label.
 */
export function mergeCardReferences(
  cardId: string,
  storedReferences: ReadonlyArray<string>,
  activeNoteRefs: ReadonlyArray<{ cardId: string; lessonLabel: string }> | undefined
): string[] {
  const merged = new Set<string>();
  for (const label of storedReferences) {
    if (typeof label === 'string' && label.trim()) merged.add(label.trim());
  }
  for (const ref of activeNoteRefs ?? []) {
    if (!ref || ref.cardId !== cardId) continue;
    const label =
      typeof ref.lessonLabel === 'string' && ref.lessonLabel.trim()
        ? ref.lessonLabel.trim()
        : '未保存草稿';
    merged.add(label);
  }
  return [...merged];
}

/** P0-2: extracts every `studydesk-card:<id>` citation from a live note draft. */
export function extractCardRefsFromMarkdown(
  markdown: string,
  lessonLabel = '未保存草稿'
): Array<{ cardId: string; lessonLabel: string }> {
  const refs: Array<{ cardId: string; lessonLabel: string }> = [];
  if (typeof markdown !== 'string' || !markdown) return refs;
  const label = lessonLabel.trim() || '未保存草稿';
  const seen = new Set<string>();
  const pattern = /studydesk-card:([A-Za-z0-9_-]+)/g;
  let match: RegExpExecArray | null = null;
  while ((match = pattern.exec(markdown)) !== null) {
    const cardId = match[1];
    if (!cardId || seen.has(cardId)) continue;
    seen.add(cardId);
    refs.push({ cardId, lessonLabel: label });
  }
  return refs;
}

/** P0-2: stores one window's live draft citations (empty list clears the window). */
export function rememberActiveNoteRefs(
  registry: ActiveNoteRefRegistry,
  webContentsId: number,
  refs: ReadonlyArray<{ cardId: string; lessonLabel: string }>
): void {
  if (typeof webContentsId !== 'number' || !Number.isFinite(webContentsId)) return;
  if (refs.length === 0) {
    registry.delete(webContentsId);
    return;
  }
  registry.set(
    webContentsId,
    refs.map((ref) => ({
      cardId: ref.cardId,
      lessonLabel:
        typeof ref.lessonLabel === 'string' && ref.lessonLabel.trim()
          ? ref.lessonLabel.trim()
          : '未保存草稿'
    }))
  );
}

/** P0-2: every window's live citation of `cardId` (cross-window guard input). */
export function activeNoteRefsForCard(
  registry: ActiveNoteRefRegistry,
  cardId: string
): Array<{ cardId: string; lessonLabel: string }> {
  const trimmed = (cardId ?? '').trim();
  if (!trimmed) return [];
  const out: Array<{ cardId: string; lessonLabel: string }> = [];
  for (const refs of registry.values()) {
    for (const ref of refs) {
      if (ref && ref.cardId === trimmed) out.push({ ...ref });
    }
  }
  return out;
}

export interface LessonNoteRefFenceEntry {
  lessonKey: string;
  clientSaveSeq: number | null;
  refs: Array<{ cardId: string; lessonLabel: string }>;
}

const LEGACY_NOTE_REF_KEY = '__legacy_unscoped__';

/**
 * P0-2: tracks live draft citations per `(webContentsId, lessonKey)` behind a
 * monotonic `clientSaveSeq` fence. A delayed save from an older seq can never
 * roll back newer refs registered by `lesson-note:sync-refs` or a newer save.
 */
export class LessonNoteRefFence {
  private readonly entriesByWebContents = new Map<number, Map<string, LessonNoteRefFenceEntry>>();

  constructor(private readonly activeRegistry: ActiveNoteRefRegistry) {}

  getEntry(webContentsId: number, lessonKey: string): LessonNoteRefFenceEntry | null {
    const entry = this.entriesByWebContents.get(webContentsId)?.get(lessonKey);
    return entry ? { ...entry, refs: entry.refs.map((ref) => ({ ...ref })) } : null;
  }

  apply(
    webContentsId: number,
    lessonKey: string,
    clientSaveSeq: number | null | undefined,
    refs: ReadonlyArray<{ cardId: string; lessonLabel: string }>
  ): boolean {
    if (typeof webContentsId !== 'number' || !Number.isFinite(webContentsId)) return false;
    const key = (lessonKey ?? '').trim();
    if (!key) return false;
    const seq =
      typeof clientSaveSeq === 'number' && Number.isFinite(clientSaveSeq)
        ? Math.trunc(clientSaveSeq)
        : null;
    let lessons = this.entriesByWebContents.get(webContentsId);
    const current = lessons?.get(key);
    if (current) {
      if (seq === null) {
        // A seq-less legacy save must never erase a sequenced live fence.
        if (current.clientSaveSeq !== null) return false;
      } else if (current.clientSaveSeq !== null && seq < current.clientSaveSeq) {
        return false;
      }
    }
    if (!lessons) {
      lessons = new Map();
      this.entriesByWebContents.set(webContentsId, lessons);
    }
    lessons.set(key, {
      lessonKey: key,
      clientSaveSeq: seq,
      refs: normalizeActiveNoteRefs(refs)
    });
    if (seq !== null) {
      // Any sequenced update supersedes unscoped refs remembered by legacy CardDelete calls.
      lessons.delete(LEGACY_NOTE_REF_KEY);
    }
    this.rebuildWebContents(webContentsId);
    return true;
  }

  /** Backward-compatible live refs from `CardDelete` payloads that carry no lesson/seq. */
  applyLegacy(
    webContentsId: number,
    refs: ReadonlyArray<{ cardId: string; lessonLabel: string }>
  ): void {
    if (typeof webContentsId !== 'number' || !Number.isFinite(webContentsId)) return;
    let lessons = this.entriesByWebContents.get(webContentsId);
    if (!lessons) {
      lessons = new Map();
      this.entriesByWebContents.set(webContentsId, lessons);
    }
    lessons.set(LEGACY_NOTE_REF_KEY, {
      lessonKey: LEGACY_NOTE_REF_KEY,
      clientSaveSeq: null,
      refs: normalizeActiveNoteRefs(refs)
    });
    this.rebuildWebContents(webContentsId);
  }

  activeRefsForCard(cardId: string): Array<{ cardId: string; lessonLabel: string }> {
    return activeNoteRefsForCard(this.activeRegistry, cardId);
  }

  clearWebContents(webContentsId: number): void {
    this.entriesByWebContents.delete(webContentsId);
    this.activeRegistry.delete(webContentsId);
  }

  private rebuildWebContents(webContentsId: number): void {
    const lessons = this.entriesByWebContents.get(webContentsId);
    if (!lessons || lessons.size === 0) {
      this.activeRegistry.delete(webContentsId);
      return;
    }
    const refs: Array<{ cardId: string; lessonLabel: string }> = [];
    for (const entry of lessons.values()) {
      for (const ref of entry.refs) refs.push({ ...ref });
    }
    rememberActiveNoteRefs(this.activeRegistry, webContentsId, refs);
  }
}

const lessonNoteRefFence = new LessonNoteRefFence(activeNoteRefsByWebContents);

export function normalizeLessonNoteSyncRefs(raw: unknown): LessonNoteSyncRefsPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as { lessonKey?: unknown; clientSaveSeq?: unknown; refs?: unknown };
  const rawKey = typeof record.lessonKey === 'string' ? record.lessonKey.trim() : '';
  const lessonKey = canonicalizeLessonUrl(rawKey);
  const seq = optionalFiniteNumber(record.clientSaveSeq);
  if (!lessonKey || seq === undefined || seq < 0) return null;
  return {
    lessonKey,
    clientSaveSeq: Math.trunc(seq),
    refs: normalizeActiveNoteRefs(record.refs)
  };
}

export function applyLessonNoteSyncRefs(
  fence: LessonNoteRefFence,
  webContentsId: number,
  raw: unknown
): boolean {
  const payload = normalizeLessonNoteSyncRefs(raw);
  if (!payload) return false;
  return fence.apply(webContentsId, payload.lessonKey, payload.clientSaveSeq, payload.refs);
}

export function registerLessonNoteSaveRefs(
  fence: LessonNoteRefFence,
  webContentsId: number,
  input: Partial<SaveLessonNoteInput>
): boolean {
  const courseUrl = typeof input.courseUrl === 'string' ? input.courseUrl.trim() : '';
  const lessonKey = canonicalizeLessonUrl(courseUrl);
  if (!lessonKey || typeof input.markdown !== 'string') return false;
  const label =
    (typeof input.courseTitle === 'string' && input.courseTitle.trim()) || courseUrl || '伴看笔记';
  const seq = optionalFiniteNumber(input.clientSaveSeq);
  return fence.apply(
    webContentsId,
    lessonKey,
    seq === undefined ? undefined : Math.trunc(seq),
    extractCardRefsFromMarkdown(input.markdown, label)
  );
}

export function clearActiveNoteRefsForWebContents(webContentsId: number): void {
  lessonNoteRefFence.clearWebContents(webContentsId);
  activeNoteRefsByWebContents.delete(webContentsId);
  noteRefCleanupWebContents.delete(webContentsId);
}

/** P0-2: scans persisted `lesson_notes` for a `studydesk-card:<id>` citation. */
export function collectPersistedCardNoteReferences(
  notes: ReadonlyArray<{ markdown: string; courseTitle?: string; lessonKey?: string }>,
  cardId: string
): string[] {
  const trimmed = (cardId ?? '').trim();
  if (!trimmed) return [];
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`studydesk-card:${escaped}(?![A-Za-z0-9._-])`);
  const labels = new Set<string>();
  for (const note of notes ?? []) {
    if (!note || typeof note.markdown !== 'string' || !pattern.test(note.markdown)) continue;
    const label = String(note.courseTitle ?? '').trim() || String(note.lessonKey ?? '').trim();
    if (label) labels.add(label);
  }
  return [...labels];
}

/**
 * P0-2: guard shared by `IPC.TasksDeleteFrame`. Any live (cross-window) or
 * persisted lesson-note citation blocks deleting the frame before
 * `deleteTaskFrame` mutates anything.
 */
export function taskFrameCitationGuard(input: {
  taskId: string;
  cardId: string;
  remainingFrames: number;
  persistedReferences: ReadonlyArray<string>;
  activeNoteRefs?: ReadonlyArray<{ cardId: string; lessonLabel: string }>;
}): DeleteTaskFrameResult | null {
  const references = mergeCardReferences(
    input.cardId,
    input.persistedReferences,
    input.activeNoteRefs
  );
  if (references.length === 0) return null;
  return {
    ok: false,
    taskId: input.taskId,
    cardId: input.cardId,
    remainingFrames: input.remainingFrames,
    error: '该截图正被伴看笔记引用，请先从笔记移除引用后再删除'
  };
}

function senderWebContentsId(sender: unknown): number | null {
  if (!sender || typeof sender !== 'object') return null;
  const id = (sender as { id?: unknown }).id;
  return typeof id === 'number' && Number.isFinite(id) ? id : null;
}

/**
 * P0-2 / Astra R8: clears a webContents' live refs and seq high-water mark on
 * full renderer reload (`did-start-navigation` main-frame non-in-place), crash
 * (`render-process-gone`), and window destruction (`destroyed`).
 */
export function attachNoteRefLifecycleCleanup(
  fence: LessonNoteRefFence,
  activeRegistry: ActiveNoteRefRegistry,
  sender: unknown,
  id: number,
  onDestroyed?: () => void
): boolean {
  if (!sender || typeof sender !== 'object') return false;
  const target = sender as {
    once?: (event: string, listener: (...args: unknown[]) => void) => unknown;
    on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  };
  if (typeof target.once !== 'function') return false;
  const reset = (): void => {
    fence.clearWebContents(id);
    activeRegistry.delete(id);
  };
  try {
    target.once('destroyed', () => {
      reset();
      onDestroyed?.();
    });
    if (typeof target.on === 'function') {
      target.on('render-process-gone', () => {
        reset();
      });
      target.on('did-start-navigation', (...args: unknown[]) => {
        // Electron 45 emits either (event, url, isInPlace, isMainFrame) or ({ isSameDocument, isMainFrame }).
        const first = args[0] as { isSameDocument?: unknown; isMainFrame?: unknown } | undefined;
        let isMainFrame = false;
        let isInPlace = false;
        if (args.length >= 4 && typeof args[3] === 'boolean') {
          isInPlace = Boolean(args[2]);
          isMainFrame = args[3];
        } else if (first && typeof first === 'object' && typeof first.isMainFrame === 'boolean') {
          isMainFrame = first.isMainFrame;
          isInPlace = Boolean(first.isSameDocument);
        }
        if (isMainFrame && !isInPlace) {
          reset();
        }
      });
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * P0-2: every sender's live refs are cleaned up on reload, crash, or close.
 */
function ensureNoteRefCleanupForSender(sender: unknown, id: number): void {
  if (noteRefCleanupWebContents.has(id)) return;
  noteRefCleanupWebContents.add(id);
  const attached = attachNoteRefLifecycleCleanup(
    lessonNoteRefFence,
    activeNoteRefsByWebContents,
    sender,
    id,
    () => {
      noteRefCleanupWebContents.delete(id);
    }
  );
  if (!attached) {
    noteRefCleanupWebContents.delete(id);
  }
}

function applyLessonNoteSyncRefsForSender(sender: unknown, raw: unknown): boolean {
  const id = senderWebContentsId(sender);
  if (id === null) return false;
  ensureNoteRefCleanupForSender(sender, id);
  return applyLessonNoteSyncRefs(lessonNoteRefFence, id, raw);
}

function registerLessonNoteSaveRefsForSender(
  sender: unknown,
  input: Partial<SaveLessonNoteInput>
): boolean {
  const id = senderWebContentsId(sender);
  if (id === null) return false;
  ensureNoteRefCleanupForSender(sender, id);
  return registerLessonNoteSaveRefs(lessonNoteRefFence, id, input);
}

function rememberLegacyActiveNoteRefsForSender(
  sender: unknown,
  refs: ReadonlyArray<{ cardId: string; lessonLabel: string }>
): void {
  const id = senderWebContentsId(sender);
  if (id === null) return;
  ensureNoteRefCleanupForSender(sender, id);
  lessonNoteRefFence.applyLegacy(id, refs);
}

/** D13: normalizes legacy string ids and the new options object. */
export function normalizeCardDeleteRequest(payload: unknown): {
  cardId: string;
  options: CardDeleteOptions;
} {
  if (typeof payload === 'string') return { cardId: payload, options: {} };
  const record =
    payload && typeof payload === 'object'
      ? (payload as {
          cardId?: unknown;
          force?: unknown;
          archive?: unknown;
          activeNoteRefs?: unknown;
        })
      : null;
  const activeNoteRefs = normalizeActiveNoteRefs(record?.activeNoteRefs);
  return {
    cardId: typeof record?.cardId === 'string' ? record.cardId : '',
    options: {
      ...(record?.force === true ? { force: true } : {}),
      ...(record?.archive === true ? { archive: true } : {}),
      ...(activeNoteRefs.length > 0 ? { activeNoteRefs } : {})
    }
  };
}

export interface NormalizedTaskDeleteFrameRequest {
  taskId: string;
  cardId: string;
  activeNoteRefs: Array<{ cardId: string; lessonLabel: string }>;
  recoveryRefsOk: boolean;
}

/** Audit #07 P1-09: parse the renderer's frame-delete preflight contract. */
export function normalizeTaskDeleteFrameRequest(
  rawPayload: unknown,
  rawCardId?: unknown
): NormalizedTaskDeleteFrameRequest {
  if (rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)) {
    const record = rawPayload as Record<string, unknown>;
    return {
      taskId: typeof record.taskId === 'string' ? record.taskId.trim() : '',
      cardId: typeof record.cardId === 'string' ? record.cardId.trim() : '',
      activeNoteRefs: normalizeActiveNoteRefs(record.activeNoteRefs),
      recoveryRefsOk: record.recoveryRefsOk === true
    };
  }
  return {
    taskId: typeof rawPayload === 'string' ? rawPayload.trim() : '',
    cardId: typeof rawCardId === 'string' ? rawCardId.trim() : '',
    activeNoteRefs: [],
    recoveryRefsOk: false
  };
}

/**
 * Shared per-frame guard + delete used by BOTH single and batch delete IPC.
 * `deleteTaskFrame` inside handles frameFeedback.prepareDeletion sampling and
 * task ownership/citation guards; callers control `cards:changed` emission so
 * batch deletion emits once at the end instead of N+1 broadcasts.
 */
export async function deleteSingleTaskFrameGuarded(
  input: {
    taskId: string;
    cardId: string;
    recoveryRefsOk: boolean;
    activeNoteRefs?: Array<{ cardId: string; lessonLabel: string }>;
  },
  deps: {
    store: StudyStore;
    tasks: TaskInspectorDeps['tasks'];
    frameFeedback?: FrameFeedbackStore;
    vaultRoot: string;
    resolveAssetUrl?: TaskInspectorDeps['resolveAssetUrl'];
    guardTaskMaterialMutationWhileLeased: (taskId: string) => string | null;
    activeNoteRefsRegistry: ActiveNoteRefRegistry;
    getSelectedDay: () => string;
    emitCardsChanged: (day: string) => void;
    yieldBeforeFeedback?: () => Promise<void>;
  }
): Promise<DeleteTaskFrameResult> {
  const taskId = input.taskId.trim();
  const cardId = input.cardId.trim();
  if (!taskId || !cardId) {
    return { ok: false, taskId, cardId, remainingFrames: 0, error: '缺少任务 ID 或画面 ID' };
  }
  if (!input.recoveryRefsOk) {
    return {
      ok: false,
      taskId,
      cardId,
      remainingFrames: 0,
      error: '无法确认本地恢复稿引用状态，已拒绝删除该截图，请重试'
    };
  }
  if (deps.frameFeedback?.enabled) {
    await (deps.yieldBeforeFeedback
      ? deps.yieldBeforeFeedback()
      : new Promise<void>((resolve) => setImmediate(resolve)));
  }
  let taskDay = deps.getSelectedDay();
  try {
    taskDay = deps.tasks.getTask(taskId)?.day ?? taskDay;
  } catch {
    // Keep selectedDay fallback.
  }
  try {
    const materialLeaseBlock = deps.guardTaskMaterialMutationWhileLeased(taskId);
    if (materialLeaseBlock) {
      return {
        ok: false,
        taskId,
        cardId,
        remainingFrames: deps.tasks.getTask(taskId)?.frameCount ?? 0,
        error: materialLeaseBlock
      };
    }
    let persistedReferences: string[] = [];
    let persistenceReadable = false;
    try {
      const direct = deps.store.findCardReferences?.(cardId);
      if (Array.isArray(direct)) {
        persistedReferences = direct;
        persistenceReadable = true;
      }
    } catch {
      persistenceReadable = false;
    }
    if (!persistenceReadable) {
      try {
        persistedReferences = collectPersistedCardNoteReferences(
          deps.store.listLessonNotes(),
          cardId
        );
        persistenceReadable = true;
      } catch {
        persistenceReadable = false;
      }
    }
    if (!persistenceReadable) {
      return {
        ok: false,
        taskId,
        cardId,
        remainingFrames: deps.tasks.getTask(taskId)?.frameCount ?? 0,
        error: '无法确认笔记引用状态，已拒绝删除该截图'
      };
    }
    const payloadActiveNoteRefs = input.activeNoteRefs ?? [];
    const activeNoteRefs = normalizeActiveNoteRefs([
      ...payloadActiveNoteRefs,
      ...activeNoteRefsForCard(deps.activeNoteRefsRegistry, cardId)
    ]);
    const guard = taskFrameCitationGuard({
      taskId,
      cardId,
      remainingFrames: deps.tasks.getTask(taskId)?.frameCount ?? 0,
      persistedReferences,
      activeNoteRefs
    });
    if (guard) return guard;
    const inspectorDeps: TaskInspectorDeps = {
      store: deps.store,
      tasks: deps.tasks,
      ...(deps.frameFeedback ? { frameFeedback: deps.frameFeedback } : {}),
      vaultRoot: deps.vaultRoot,
      resolveAssetUrl: deps.resolveAssetUrl ?? ((rel: string) => rel)
    };
    const result = deleteTaskFrame(inspectorDeps, taskId, cardId, {
      activeNoteRefs: activeNoteRefs
    });
    if (result.ok) {
      // P1-10: keep the live capture session's pool/counts aligned with a human
      // deletion before any later progress patch can write stale numbers back.
      try {
        const service = videoDistill?.service as VideoDistillSourceService | undefined;
        service?.syncManualFrameDeletion?.(taskId, cardId);
      } catch {
        // best effort; the DB deletion already committed
      }
      deps.emitCardsChanged(taskDay);
    }
    return result;
  } catch (error) {
    return {
      ok: false,
      taskId,
      cardId,
      remainingFrames: 0,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

export type CardDeletePlan =
  | { action: 'delete' }
  | { action: 'archive' }
  | { action: 'confirm'; referencedByNotes: string[] }
  | { action: 'archiveUnavailable' };

export function planCardDelete(input: {
  references: string[];
  options: CardDeleteOptions;
  archiveAvailable: boolean;
}): CardDeletePlan {
  if (input.options.archive === true) {
    return input.archiveAvailable ? { action: 'archive' } : { action: 'archiveUnavailable' };
  }
  if (input.references.length > 0 && input.options.force !== true) {
    return { action: 'confirm', referencedByNotes: input.references };
  }
  return { action: 'delete' };
}

/**
 * R3: the `lesson-note:save` IPC body. Forwards optimistic-concurrency fields
 * (`expectedRevision`, `clientSaveSeq`) to the store and surfaces conflicts
 * with the latest revision so both drafts can be compared.
 */
export function handleLessonNoteSaveRequest(
  studyStore: StudyStore,
  raw: unknown
): LessonNoteActionResult {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Partial<SaveLessonNoteInput>;
  const courseUrl = typeof input.courseUrl === 'string' ? input.courseUrl.trim() : '';
  const markdown = typeof input.markdown === 'string' ? input.markdown : '';
  if (!courseUrl) return { ok: false, error: 'courseUrl 不能为空' };
  const expectedRevision = optionalFiniteNumber(input.expectedRevision);
  const clientSaveSeq = optionalFiniteNumber(input.clientSaveSeq);
  const saved = studyStore.saveLessonNoteWithResult({
    courseUrl,
    courseTitle:
      typeof input.courseTitle === 'string' && input.courseTitle.trim()
        ? input.courseTitle.trim()
        : courseUrl,
    markdown,
    ...(typeof input.day === 'string' ? { day: input.day } : {}),
    ...(expectedRevision !== undefined ? { expectedRevision: Math.trunc(expectedRevision) } : {}),
    ...(clientSaveSeq !== undefined ? { clientSaveSeq: Math.trunc(clientSaveSeq) } : {})
  });
  if (saved.staleIgnored) {
    return {
      ok: false,
      conflict: true,
      staleIgnored: true,
      note: saved.note,
      error: saved.error ?? LESSON_NOTE_CONFLICT_ERROR
    };
  }
  const result: LessonNoteActionResult & { clientSaveSeq?: number } = {
    ok: true,
    note: saved.note,
    ...(clientSaveSeq !== undefined ? { clientSaveSeq: Math.trunc(clientSaveSeq) } : {})
  };
  return result;
}

export interface GracefulShutdownOptions {
  stopAccepting: () => void;
  dispose: () => Promise<unknown> | unknown;
  closeStores: () => void;
  exit: () => void;
  timeoutMs?: number;
  log?: (type: string, data?: object) => void;
}

/**
 * W07: stops intake, waits (bounded) for plugin disposal / persistence before
 * closing SQLite, then exits exactly once. Always closes stores even when
 * disposal rejects or times out.
 */
export function runGracefulShutdown(
  options: GracefulShutdownOptions
): Promise<{ timedOut: boolean }> {
  const timeoutMs = options.timeoutMs ?? QUIT_DISPOSE_TIMEOUT_MS;
  return (async () => {
    const safe = (label: string, fn: () => unknown): void => {
      try {
        fn();
      } catch (error) {
        options.log?.(`shutdown-${label}-error`, {
          message: error instanceof Error ? error.message : String(error)
        });
      }
    };
    safe('stop-accepting', options.stopAccepting);
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const disposePromise = Promise.resolve().then(() => options.dispose());
      await Promise.race([
        disposePromise.catch((error: unknown) => {
          options.log?.('shutdown-dispose-error', {
            message: error instanceof Error ? error.message : String(error)
          });
        }),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, timeoutMs);
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    safe('close-stores', options.closeStores);
    safe('exit', options.exit);
    return { timedOut };
  })();
}

function roundZoom(value: number): number {
  return Math.round(value * 100) / 100;
}

function clampUiZoom(value: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 1;
  return roundZoom(Math.min(UI_ZOOM_MAX, Math.max(UI_ZOOM_MIN, parsed)));
}

function clampCourseZoom(value: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 1;
  return roundZoom(Math.min(COURSE_ZOOM_MAX, Math.max(COURSE_ZOOM_MIN, parsed)));
}

function readLiveUiZoomFactor(): number {
  if (runtime && !runtime.win.isDestroyed() && !runtime.win.webContents.isDestroyed()) {
    try {
      return clampUiZoom(runtime.win.webContents.getZoomFactor());
    } catch {
      // Fall back to the persisted value below.
    }
  }
  return clampUiZoom(config.uiZoomFactor ?? 1);
}

function readLiveCourseZoomFactor(): number {
  if (runtime && !runtime.courseView.webContents.isDestroyed()) {
    try {
      return clampCourseZoom(runtime.courseView.webContents.getZoomFactor());
    } catch {
      // Fall back to the persisted value below.
    }
  }
  return clampCourseZoom(config.courseZoomFactor ?? 1);
}

function syncUiZoomToModuleWindows(factor: number): void {
  for (const moduleWindow of moduleWindows) {
    try {
      if (moduleWindow.isDestroyed() || moduleWindow.webContents.isDestroyed()) continue;
      moduleWindow.webContents.setZoomFactor(factor);
    } catch {
      // A closed module window must not block the others.
    }
  }
}

function applyUiZoomFactor(value: number): number {
  const factor = clampUiZoom(value);
  lastSyncedUiZoom = factor;
  if (runtime && !runtime.win.isDestroyed() && !runtime.win.webContents.isDestroyed()) {
    try {
      runtime.win.webContents.setZoomFactor(factor);
    } catch {
      // ignore
    }
  }
  syncUiZoomToModuleWindows(factor);
  windowManager?.setUiZoomFactor(factor);
  persistConfig({ uiZoomFactor: factor });
  return factor;
}

function applyCourseZoomFactor(value: number): number {
  const factor = clampCourseZoom(value);
  if (runtime && !runtime.courseView.webContents.isDestroyed()) {
    try {
      runtime.courseView.webContents.setZoomFactor(factor);
    } catch {
      // ignore
    }
  }
  try {
    webCapture?.setZoomFactor(factor);
  } catch {
    // ignore
  }
  persistConfig({ courseZoomFactor: factor });
  return factor;
}

function restoreCourseZoomAfterLoad(): void {
  if (!runtime || runtime.courseView.webContents.isDestroyed()) return;
  const factor = clampCourseZoom(config.courseZoomFactor ?? 1);
  try {
    runtime.courseView.webContents.setZoomFactor(factor);
  } catch {
    // ignore
  }
  try {
    webCapture?.setZoomFactor(factor);
  } catch {
    // ignore
  }
}

function restoreUiZoomAfterLoad(): void {
  if (!runtime || runtime.win.isDestroyed() || runtime.win.webContents.isDestroyed()) return;
  const factor = clampUiZoom(config.uiZoomFactor ?? 1);
  lastSyncedUiZoom = factor;
  try {
    runtime.win.webContents.setZoomFactor(factor);
  } catch {
    // ignore
  }
  syncUiZoomToModuleWindows(factor);
  windowManager?.setUiZoomFactor(factor);
}

function syncExternalZoomState(): void {
  const uiZoom = readLiveUiZoomFactor();
  if (Math.abs(uiZoom - lastSyncedUiZoom) >= 0.0001) {
    lastSyncedUiZoom = uiZoom;
    windowManager?.setUiZoomFactor(uiZoom);
  }
  if (!runtime || !webCapture || runtime.courseView.webContents.isDestroyed()) return;
  const courseZoom = readLiveCourseZoomFactor();
  const trackedZoom = webCapture.getBrowserNavState().zoomFactor;
  if (typeof trackedZoom === 'number' && Math.abs(trackedZoom - courseZoom) < 0.0001) return;
  webCapture.setZoomFactor(courseZoom);
}

function isCourseViewFocused(): boolean {
  if (!runtime || !windowManager || !windowManager.isCourseVisible()) return false;
  try {
    return (
      !runtime.courseView.webContents.isDestroyed() && runtime.courseView.webContents.isFocused()
    );
  } catch {
    return false;
  }
}

function zoomKeyActionFromInput(input: Electron.Input): ZoomKeyAction | null {
  const key = String(input.key ?? '').toLowerCase();
  const code = String(input.code ?? '').toLowerCase();
  if (key === '=' || key === '+' || key === 'add' || code === 'equal' || code === 'numpadadd') {
    return 'in';
  }
  if (
    key === '-' ||
    key === '_' ||
    key === 'subtract' ||
    code === 'minus' ||
    code === 'numpadsubtract'
  ) {
    return 'out';
  }
  if (key === '0' || code === 'digit0' || code === 'numpad0') return 'reset';
  return null;
}

function zoomCommandName(action: ZoomKeyAction): UiShellCommand {
  if (action === 'in') return 'zoom-in';
  if (action === 'out') return 'zoom-out';
  return 'zoom-reset';
}

function nextZoomFactor(current: number, action: ZoomAdjustRequest['action'] | null): number {
  if (action === null) return current;
  if (typeof action === 'number') return Number.isFinite(action) ? action : current;
  if (action === 'in') return current + ZOOM_STEP;
  if (action === 'out') return current - ZOOM_STEP;
  return 1;
}

function adjustZoom(
  target: 'auto' | 'ui' | 'course',
  action: ZoomAdjustRequest['action'] | null
): ZoomAdjustResult {
  const resolved: 'ui' | 'course' =
    target === 'auto' ? (isCourseViewFocused() ? 'course' : 'ui') : target;
  if (resolved === 'ui') {
    applyUiZoomFactor(nextZoomFactor(readLiveUiZoomFactor(), action));
  } else {
    applyCourseZoomFactor(nextZoomFactor(readLiveCourseZoomFactor(), action));
  }
  broadcastState();
  return {
    uiZoomFactor: readLiveUiZoomFactor(),
    courseZoomFactor: readLiveCourseZoomFactor()
  };
}

function sendShortcutTriggerTo(wc: WebContents, commandId: ShortcutCommandId, source: MainShortcutSource): void {
  if (wc.isDestroyed()) return;
  try {
    wc.send(IPC.ShortcutTriggered, { commandId, source });
  } catch {
    // Renderer may be mid-navigation.
  }
}

function sendUiShortcutCommand(command: UiShellCommand): void {
  sendToUi(IPC.UiCommand, command);
}

export function executeShortcutDispatchForMain(
  resolution: ShortcutDispatchResolution,
  targetWc?: WebContents | null,
  deps?: {
    setOutputMuted?: (muted: boolean) => boolean;
    isOutputMuted?: () => boolean;
    adjustZoom?: (target: 'auto' | 'ui' | 'course', action: 'in' | 'out' | 'reset') => void;
    beginSelection?: () => unknown;
    captureVideoFrame?: () => unknown;
    requestAudioGrab?: () => unknown;
    sendToMainUi?: (channel: string, payload?: unknown) => void;
    toast?: (tone: 'info' | 'success' | 'error', text: string) => void;
    isCourseVisible?: () => boolean;
    modalOpen?: boolean;
    activeModule?: string | null;
    courseFocused?: boolean;
    source?: ShortcutTriggerSource;
  }
): void {
  const { commandId, action } = resolution;
  const setMuted = deps?.setOutputMuted ?? setOutputMuted;
  const getMuted = deps?.isOutputMuted ?? (() => outputMuted);
  const zoom = deps?.adjustZoom ?? adjustZoom;
  const startSelect = deps?.beginSelection ?? (() => void beginSelection());
  const captureFrameDirect = deps?.captureVideoFrame ?? (() => void captureVideoFrameToNote());
  const audioGrab = deps?.requestAudioGrab ?? (() => requestAudioGrab());
  const sendMain = deps?.sendToMainUi ?? ((channel: string, payload?: unknown) => sendToUi(channel, payload));
  const notifyToast =
    deps?.toast ??
    (deps?.sendToMainUi
      ? (tone: 'info' | 'success' | 'error', text: string) => sendMain(IPC.Toast, { tone, text })
      : toast);
  const targetModuleId =
    targetWc && targetWc !== runtime?.win.webContents
      ? moduleRoleByWebContentsId.get(targetWc.id) ?? null
      : null;
  const modalOpen = deps?.modalOpen ?? isShortcutModalOpenForMain();
  const captureActive = targetWc
    ? isShortcutCaptureActive(targetWc)
    : isAnyShortcutCaptureActiveForMain();
  const triggerSource: ShortcutTriggerSource =
    deps?.source ??
    (targetWc && targetWc === runtime?.courseView.webContents
      ? 'web-contents-view'
      : targetWc && targetWc !== runtime?.win.webContents
        ? 'module-window'
        : 'main-window');
  const gate = checkShortcutCommandGate(commandId, {
    modalOpen,
    captureActive,
    activeModule: deps?.activeModule !== undefined ? deps.activeModule : (targetModuleId ?? shellActiveModuleHint),
    standaloneModule: targetModuleId,
    courseFocused: deps?.courseFocused ?? (Boolean(targetWc && targetWc === runtime?.courseView.webContents) || isCourseViewFocused()),
    source: triggerSource
  });
  if (!gate.allowed) return;

  if (action.kind === 'toggle-mute') {
    setMuted(!getMuted());
    return;
  }
  if (action.kind === 'zoom') {
    if (action.target === 'auto') {
      if (targetWc && targetWc !== runtime?.win.webContents) {
        sendMain(IPC.UiCommand, zoomCommandName(action.action));
      } else if (isCourseViewFocused()) {
        zoom('course', action.action);
      } else {
        sendMain(IPC.UiCommand, zoomCommandName(action.action));
      }
    } else {
      zoom(action.target, action.action);
    }
    return;
  }
  if (action.kind === 'capture-frame') {
    const courseVisible = deps?.isCourseVisible
      ? deps.isCourseVisible()
      : windowManager
        ? windowManager.isCourseVisible()
        : true;
    if (!courseVisible) {
      notifyToast('info', COURSE_HIDDEN_CAPTURE_HINT);
      return;
    }
    captureFrameDirect();
    return;
  }
  if (action.kind === 'capture-selection') {
    const courseVisible = deps?.isCourseVisible
      ? deps.isCourseVisible()
      : windowManager
        ? windowManager.isCourseVisible()
        : true;
    if (!courseVisible) {
      notifyToast('info', COURSE_HIDDEN_CAPTURE_HINT);
      return;
    }
    startSelect();
    return;
  }
  if (action.kind === 'audio-grab') {
    audioGrab();
    return;
  }

  // ui-command payloads
  if (commandId === 'global.zoomIn' || commandId === 'global.zoomOut' || commandId === 'global.zoomReset') {
    if (targetWc && targetWc !== runtime?.win.webContents) {
      const cmd: UiShellCommand =
        commandId === 'global.zoomIn' ? 'zoom-in' : commandId === 'global.zoomOut' ? 'zoom-out' : 'zoom-reset';
      try {
        targetWc.send(IPC.UiCommand, cmd);
      } catch {
        // ignore
      }
      return;
    }
    const cmd: UiShellCommand =
      commandId === 'global.zoomIn' ? 'zoom-in' : commandId === 'global.zoomOut' ? 'zoom-out' : 'zoom-reset';
    sendUiShortcutCommand(cmd);
    return;
  }

  // Global/workbench/navigation commands always route to the main shell renderer (owns distill, module switch, palette).
  // Notes/practice local commands route to the window where the key was pressed when it's a detached module window.
  if (
    targetWc &&
    targetWc !== runtime?.win.webContents &&
    (commandId.startsWith('notes.') || commandId.startsWith('practice.'))
  ) {
    sendShortcutTriggerTo(targetWc, commandId, 'module-window');
    return;
  }
  const source: MainShortcutSource =
    deps?.source === 'menu'
      ? 'menu'
      : targetWc && targetWc === runtime?.courseView.webContents
      ? 'web-contents-view'
      : targetWc && targetWc !== runtime?.win.webContents
        ? 'module-window'
        : 'main-window';
  sendMain(IPC.ShortcutTriggered, { commandId, source });
}

function handleZoomMenuAction(action: ZoomKeyAction): void {
  if (isCourseViewFocused()) {
    adjustZoom('course', action);
    return;
  }
  sendToUi(IPC.UiCommand, zoomCommandName(action));
}

const crashGuard = new CrashGuard({ logPath: path.join(app.getPath('userData'), 'studydesk.log') });
crashGuard.install();

function nowDate(): Date {
  const fixed = process.env.STUDYDESK_NOW;
  if (fixed) {
    const parsed = new Date(fixed);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    );
  });
}

export function initializeStartupKbStore(input: {
  dbPath: string;
  vaultRoot: string;
  scheduleLegacyReindex?: (kb: KbStore) => void;
}): { kbStore: KbStore; legacyUpgradeReindexScheduled: boolean } {
  const kb = new KbStore(input.dbPath);
  kb.init();
  kb.setActiveVaultRoot(input.vaultRoot);
  const legacyUpgradeReindexScheduled = kb.hasLegacyUnscopedVaultNotes();
  if (legacyUpgradeReindexScheduled) {
    input.scheduleLegacyReindex?.(kb);
  }
  return { kbStore: kb, legacyUpgradeReindexScheduled };
}

export function sanitizeLogData(data: object): Record<string, unknown> {
  const redacted = redactDiagnosticValue(data);
  if (redacted && typeof redacted === 'object' && !Array.isArray(redacted)) {
    return redacted as Record<string, unknown>;
  }
  return { detail: redacted };
}

function appendLog(type: string, data: object = {}): void {
  try {
    const safeData = sanitizeLogData(data);
    const line = `${JSON.stringify({ at: new Date().toISOString(), type, ...safeData })}\n`;
    crashGuard.appendLogLine(line);
  } catch {
    // Logging is diagnostics only.
  }
}

function cleanTitle(raw: string): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  return (cleaned || '未命名媒体').slice(0, MAX_COURSE_TITLE_LENGTH);
}

function formatMmss(seconds: number): string {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function assetUrlFor(storeRelative: string): string {
  const encoded = storeRelative
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `${ASSET_PROTOCOL}://vault/${encoded}`;
}

export type AssetProtocolResolution =
  | { ok: true; absPath: string; relativePath: string; contentType: string }
  | { ok: false; status: 403 | 404 };

export interface AssetProtocolStoreLike {
  root: string;
  resolveSafeExistingAssetPath?: (relativePath: string) => string | null;
  resolveAsset?: (relativePath: string) => string;
}

export function assetContentTypeForPath(absPath: string): string {
  const lower = absPath.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.webm')) return 'audio/webm';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.m4a') || lower.endsWith('.mp4')) return 'audio/mp4';
  if (lower.endsWith('.ogg')) return 'audio/ogg';
  return 'application/octet-stream';
}

function isStrictlyInsideDirectory(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/**
 * P1-6: resolves a `studydesk-asset://` request to an existing regular file
 * inside the real store root. Escaping paths return 403; missing entries and
 * non-regular targets (directory, FIFO, socket, device) return 404 before any
 * file read can block the main process.
 */
export function resolveAssetProtocolTarget(
  storeLike: AssetProtocolStoreLike,
  rawUrl: string
): AssetProtocolResolution {
  let relativePath = '';
  try {
    const url = new URL(rawUrl);
    relativePath = decodeURIComponent(url.pathname).replace(/^\/+/, '');
  } catch {
    return { ok: false, status: 403 };
  }
  if (!relativePath) return { ok: false, status: 404 };

  let candidate: string | null = null;
  let escaped = false;
  try {
    if (typeof storeLike.resolveSafeExistingAssetPath === 'function') {
      candidate = storeLike.resolveSafeExistingAssetPath(relativePath);
    } else if (typeof storeLike.resolveAsset === 'function') {
      candidate = storeLike.resolveAsset(relativePath);
    } else {
      candidate = path.resolve(storeLike.root, relativePath);
    }
  } catch {
    return { ok: false, status: 403 };
  }
  if (!candidate) {
    if (typeof storeLike.resolveAsset === 'function') {
      try {
        const lexical = storeLike.resolveAsset(relativePath);
        const realRoot = fs.realpathSync(storeLike.root);
        try {
          const realTarget = fs.realpathSync(lexical);
          if (!isStrictlyInsideDirectory(realRoot, realTarget)) escaped = true;
        } catch {
          // A missing or unresolvable target is a normal 404.
        }
      } catch {
        escaped = true;
      }
    }
    return { ok: false, status: escaped ? 403 : 404 };
  }

  try {
    const realRoot = fs.realpathSync(storeLike.root);
    const realTarget = fs.realpathSync(candidate);
    if (!isStrictlyInsideDirectory(realRoot, realTarget)) return { ok: false, status: 403 };
    if (!fs.lstatSync(realTarget).isFile()) return { ok: false, status: 404 };
    if (!fs.statSync(realTarget).isFile()) return { ok: false, status: 404 };
  } catch {
    return { ok: false, status: 404 };
  }
  return {
    ok: true,
    absPath: candidate,
    relativePath,
    contentType: assetContentTypeForPath(candidate)
  };
}

const PRACTICE_V2_ASSET_PROTOCOL_PREFIX = 'assets/practice-v2/';
const PRACTICE_V2_ASSET_URL_PATTERN =
  /^studydesk-asset:\/\/vault\/assets\/practice-v2\/(asset_[0-9a-f]{32})\.png$/i;

function isPracticeV2AssetProtocolRequest(rawUrl: string): boolean {
  return PRACTICE_V2_ASSET_URL_PATTERN.test(rawUrl);
}

function practiceV2AssetProtocolResponse(rawUrl: string): Response {
  const match = PRACTICE_V2_ASSET_URL_PATTERN.exec(rawUrl);
  if (!match?.[1]) return new Response('Forbidden', { status: 403 });
  try {
    const service = getPracticeV2Service();
    const bytes = service.readPracticeV2Asset(
      `${PRACTICE_V2_ASSET_PROTOCOL_PREFIX}${match[1]}.png`
    );
    return new Response(new Uint8Array(bytes), {
      headers: {
        'content-type': 'image/png',
        'cache-control': 'no-store',
        'content-length': String(bytes.length)
      }
    });
  } catch (error) {
    appendLog('practice-v2-asset-protocol-error', {
      message: error instanceof Error ? error.message : String(error)
    });
    return new Response('Not found', { status: 404 });
  }
}

function toDto(card: CardRecord): CardDto {
  const imageUrl = card.image ? assetUrlFor(card.image) : '';
  const audioUrl = card.audio ? assetUrlFor(card.audio) : null;
  return { ...card, imageUrl, audioUrl };
}

function refreshNotesCache(): void {
  try {
    notesCache = notesVault.listNotes();
  } catch {
    notesCache = [];
  }
}

function currentKbChunkCount(): number {
  try {
    return kbStore ? kbStore.getStatus(settings.embedding).chunkCount : 0;
  } catch {
    return settingsSummary?.kbChunkCount ?? 0;
  }
}

function refreshSettingsSummary(): void {
  settingsSummary = toSettingsSummary(settings, currentKbChunkCount());
}

function storeCapabilities(): Partial<CardStoreLike> {
  return store as unknown as Partial<CardStoreLike>;
}

/** w37 Task Material Inspector deps: reuses the same `studydesk-asset://` URL builder as CardItem. */
function taskInspectorDeps(): TaskInspectorDeps {
  return {
    store,
    tasks: taskStore,
    frameFeedback,
    vaultRoot: notesVault.root,
    resolveAssetUrl: (rel) => assetUrlFor(rel)
  };
}

function getVaultRoot(): string {
  return vaultRoot;
}

function persistConfig(patch: Partial<AppConfig>): AppConfig {
  const result = saveConfigSafe(userDataDir, patch);
  config = result.config ?? config;
  if (result.ok && result.persisted !== false) {
    if (configLoadWarning && configLoadWarning.startsWith('配置写盘失败')) configLoadWarning = null;
  } else {
    configLoadWarning = `配置写盘失败：${result.error ?? '无法写入 config.json'}`;
    appendLog('config-save-failed', { error: result.error ?? null });
  }
  return config;
}

function refreshSettingsDiagnostics(): void {
  try {
    settingsDiagnostics = getSettingsDiagnostics(userDataDir);
  } catch {
    settingsDiagnostics = {};
  }
}

function currentConfigWarning(): string | null {
  const parts = [
    configLoadWarning,
    settingsDiagnostics.parseWarning ?? null,
    settingsDiagnostics.persistError ?? null,
    pipelineService?.getLoadWarning() ?? null
  ].filter((part): part is string => Boolean(part && part.trim()));
  return parts.length > 0 ? parts.join('；') : null;
}

function buildPublicSettings(): PublicStudyDeskSettings {
  return {
    ...toPublicSettings(settings, vaultRoot, { userDataDir }),
    parseWarning: settingsDiagnostics.parseWarning ?? null,
    backupPath: settingsDiagnostics.backupPath ?? null,
    persistError: settingsDiagnostics.persistError ?? null
  };
}

async function runAiDraft(
  task: DistillTask,
  options?: {
    strictPackBinding?: boolean;
    packIdOverride?: string | null;
    generationSeq?: number;
    deferLatestPointer?: boolean;
  }
): Promise<AiDraftResult> {
  if (!vpmService) {
    return { ok: false, taskId: task.id, error: 'VPM 服务尚未就绪' };
  }
  const result = await generateAiDraftForTask({
    task,
    store,
    vpmService,
    notesVault,
    settings,
    strictPackBinding: options?.strictPackBinding,
    ...(options?.packIdOverride !== undefined ? { packIdOverride: options.packIdOverride } : {}),
    ...(options?.generationSeq !== undefined ? { generationSeq: options.generationSeq } : {}),
    deferLatestPointer: options?.deferLatestPointer === true,
    onDraftSaved: async () => {
      refreshNotesCache();
      refreshSettingsSummary();
      broadcastState();
      if (!kbStore) return;
      try {
        await kbStore.reindex({
          store,
          vaultRoot,
          embeddingConfig: settings.embedding
        });
        refreshSettingsSummary();
        broadcastState();
      } catch (error) {
        appendLog('ai-draft-kb-reindex-error', {
          taskId: task.id,
          message: error instanceof Error ? error.message : String(error)
        });
      }
    }
  });
  if (result.ok) {
    refreshNotesCache();
    refreshSettingsSummary();
    broadcastState();
  }
  return result;
}

function markPipelineTaskDistilled(
  taskId: string,
  expectedPackId?: string | null,
  expectedDraftHash?: string
): DistillTaskActionResult {
  const task = taskStore?.getTask(taskId) ?? null;
  if (!task) return { ok: false, error: '任务不存在' };
  if (expectedPackId !== undefined && (task.packId ?? null) !== (expectedPackId ?? null)) {
    return { ok: false, error: '任务素材包绑定与流水线运行绑定不一致，已拒绝标记完成' };
  }
  if (expectedDraftHash && task.status !== 'distilled') {
    const note = notesVault.findDistillNote(taskId);
    if (note) {
      const actualBodyHash = draftHashForMarkdown(noteBody(note.content));
      if (actualBodyHash !== expectedDraftHash) {
        return { ok: false, error: '成品笔记正文与本轮流水线草稿不一致，已拒绝自动标记完成' };
      }
    }
  }
  const error = distillCompletionError(notesVault, task);
  if (error) return { ok: false, error };
  if (task.status === 'distilled') return { ok: true, task };
  const updated = taskStore.updateTask({
    id: taskId,
    status: 'distilled',
    progress: 100,
    progressLabel: '已蒸馏并写回成品笔记'
  });
  if (!updated) return { ok: false, error: '任务更新失败' };
  events.emit('tasks:changed', { taskId });
  broadcastState();
  return { ok: true, task: updated };
}

function scheduleNotesRefresh(): void {
  if (notesRefreshTimer) clearTimeout(notesRefreshTimer);
  notesRefreshTimer = setTimeout(() => {
    notesRefreshTimer = null;
    refreshNotesCache();
    broadcastState();
    sendToUi(IPC.StudyDeskChanged, { reason: 'notes' } satisfies DeskChangedEvent);
    void kbStore
      ?.reindex({
        store,
        vaultRoot,
        embeddingConfig: settings.embedding,
        vaultOnly: true
      })
      .then(() => {
        refreshSettingsSummary();
        broadcastState();
      })
      .catch((error: unknown) => {
        appendLog('vault-note-index-error', {
          message: error instanceof Error ? error.message : String(error)
        });
      });
  }, 150);
}

function isVaultWatchIgnored(relPath: string): boolean {
  return relPath
    .split('/')
    .some(
      (part) =>
        part === '.git' ||
        part === '.obsidian' ||
        part === '.trash' ||
        part.startsWith('.tmp-') ||
        part.startsWith('.studydesk-tmp-')
    );
}

function isVaultImageRelPath(relPath: string): boolean {
  return /\.(?:png|jpe?g|gif|webp)$/i.test(relPath);
}

function flushVaultWatchEvents(): void {
  vaultWatchTimer = null;
  const entries = [...pendingVaultWatchEvents.entries()];
  pendingVaultWatchEvents.clear();
  if (entries.length === 0) return;

  const assetPaths = new Set<string>();
  const treePaths = new Set<string>();
  const documentPaths = new Set<string>();
  let touchedNotes = false;
  for (const [relPath, eventType] of entries) {
    if (isVaultWatchIgnored(relPath)) continue;
    if (isVaultImageRelPath(relPath)) assetPaths.add(relPath);
    else if (eventType === 'rename') treePaths.add(relPath);
    else documentPaths.add(relPath);
    if ((relPath === 'notes' || relPath.startsWith('notes/')) && !isVaultImageRelPath(relPath))
      touchedNotes = true;
  }
  if (assetPaths.size > 0) vaultAssetVersion += 1;
  if (touchedNotes) scheduleNotesRefresh();

  if (assetPaths.size > 0) {
    broadcastVaultWorkspaceChanged({
      kind: 'asset',
      relPaths: [...assetPaths],
      assetVersion: vaultAssetVersion,
      fullRefresh: true
    });
  }
  if (treePaths.size > 0) {
    broadcastVaultWorkspaceChanged({
      kind: 'tree',
      relPaths: [...treePaths],
      assetVersion: vaultAssetVersion,
      fullRefresh: true
    });
  }
  if (documentPaths.size > 0) {
    broadcastVaultWorkspaceChanged({
      kind: 'document',
      relPaths: [...documentPaths],
      assetVersion: vaultAssetVersion,
      fullRefresh: true
    });
  }
}

function broadcastVaultWorkspaceChanged(event: VaultChangedEvent): void {
  if (windowManager) {
    windowManager.broadcast(VAULT_WORKSPACE_IPC.ChangedEvent, event);
    return;
  }
  broadcastFallback(VAULT_WORKSPACE_IPC.ChangedEvent, event);
}

function scheduleVaultWatcherRetry(): void {
  if (isQuitting || vaultWatcherRetry) return;
  const delay = vaultWatcherRetryDelay;
  vaultWatcherRetryDelay = Math.min(delay * 2, 30000);
  vaultWatcherRetry = setTimeout(() => {
    vaultWatcherRetry = null;
    if (isQuitting) return;
    watchNotesVault();
    scheduleNotesRefresh();
    broadcastVaultWorkspaceChanged({
      kind: 'tree',
      relPaths: [],
      assetVersion: vaultAssetVersion,
      fullRefresh: true
    });
  }, delay);
}

function watchNotesVault(): void {
  if (notesWatcher) {
    try {
      notesWatcher.close();
    } catch {
      // ignore
    }
    notesWatcher = null;
  }
  try {
    notesWatcher = fs.watch(notesVault.root, { recursive: true }, (eventType, filename) => {
      if (typeof filename !== 'string' || !filename) {
        scheduleNotesRefresh();
        broadcastVaultWorkspaceChanged({
          kind: 'tree',
          relPaths: [],
          assetVersion: vaultAssetVersion,
          fullRefresh: true
        });
        return;
      }
      const relPath = filename.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!relPath || isVaultWatchIgnored(relPath)) return;
      pendingVaultWatchEvents.set(relPath, eventType ?? 'change');
      if (vaultWatchTimer) clearTimeout(vaultWatchTimer);
      vaultWatchTimer = setTimeout(flushVaultWatchEvents, 120);
    });
    vaultWatcherRetryDelay = 1000;
    notesWatcher.on('error', () => {
      notesWatcher?.close();
      notesWatcher = null;
      scheduleVaultWatcherRetry();
    });
  } catch {
    notesWatcher = null;
    scheduleVaultWatcherRetry();
  }
}

function isVaultFileExistingAsset(relPath: string): Buffer | null {
  try {
    if (
      !relPath ||
      relPath.startsWith('/') ||
      relPath.includes('\\') ||
      relPath
        .split('/')
        .some((part) => !part || part === '.' || part === '..' || part.startsWith('.'))
    ) {
      return null;
    }
    const read = readSafeRelativeFile(notesVault.root, relPath, {
      maxBytes: IMAGE_ASSET_MAX_BYTES,
      segmentFilter: (part) => part.startsWith('.')
    });
    if (!read.ok) return null;
    return relPath.startsWith('notes/') && isImageFile(relPath, read.data) ? read.data : null;
  } catch {
    return null;
  }
}

const STALE_LOCK_MAINTENANCE_KIND = 'stale-lock-cleanup';

function readVaultPipelineRunsReadOnly(): unknown[] {
  const catalogRuns: unknown[] = [];
  const pendingRuns: unknown[] = [];
  const appendRun = (target: unknown[], run: unknown, label: string): void => {
    if (!run || typeof run !== 'object' || Array.isArray(run)) {
      throw new Error(`Invalid ${label}`);
    }
    target.push(run);
  };
  try {
    const catalogPath = path.join(userDataDir, 'pipelines.json');
    const parsed = JSON.parse(fs.readFileSync(catalogPath, 'utf8')) as { runs?: unknown };
    if (!Array.isArray(parsed?.runs)) throw new Error('Invalid pipeline catalog');
    for (const item of parsed.runs) appendRun(catalogRuns, item, 'pipeline run record');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    const pendingPath = path.join(userDataDir, 'pipelines.json.pending.json');
    const parsed = JSON.parse(fs.readFileSync(pendingPath, 'utf8')) as { entries?: unknown };
    if (!Array.isArray(parsed?.entries)) throw new Error('Invalid pending pipeline catalog');
    for (const entry of parsed.entries) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !('run' in entry)) {
        throw new Error('Invalid pending pipeline run entry');
      }
      appendRun(pendingRuns, (entry as { run?: unknown }).run, 'pending pipeline run record');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  // Audit #06 P1-08: shared identity-aware merge. Contradictory mirrors are
  // both retained so downstream assessment marks the catalog malformed and
  // fails closed instead of silently dropping one side's lock evidence.
  return mergeVaultPublishRunSources(catalogRuns, pendingRuns).runs;
}

/**
 * Only a live publish operation / live write_vault pipeline step means the
 * Vault path is genuinely being written right now. Missing tasks, terminal
 * tasks, historical failed runs and unreadable catalogs never lock user notes.
 */
function isVaultPublishActivelyWriting(taskId: string): boolean {
  const task = taskStore?.getTask(taskId) ?? null;
  if (!task) return false;
  const operation = getActiveTaskOperation('video-distill-task', taskId);
  let writePhaseRun = false;
  try {
    writePhaseRun = readVaultPipelineRunsReadOnly().some((run) =>
      isVaultWritePhaseRun(run, taskId)
    );
  } catch {
    writePhaseRun = false;
  }
  return operation?.kind === 'publish' || writePhaseRun;
}

function getVaultBoundTaskId(relPath: string): string | null {
  return readVaultBoundTaskId(notesVault.root, relPath);
}

async function trashVaultItem(absPath: string): Promise<void> {
  if (SILENT_E2E) {
    const root = fs.realpathSync(notesVault.root);
    const trashDir = path.join(root, '.trash');
    fs.mkdirSync(trashDir, { recursive: true, mode: 0o700 });
    const stamp = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const dest = path.join(trashDir, `${stamp}-${path.basename(absPath)}`);
    fs.renameSync(absPath, dest);
    return;
  }
  await shell.trashItem(absPath);
}

async function revealVaultItemInFileManager(absPath: string): Promise<void> {
  if (process.platform === 'darwin') {
    if (desktop.silent) {
      await desktop.revealWithOpen(absPath);
      return;
    }
    await new Promise<void>((resolve, reject) => {
      execFile('/usr/bin/open', ['-R', absPath], { timeout: 5_000 }, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    return;
  }
  desktop.showItemInFolder(absPath);
}

function initVaultWorkspaceService(): void {
  const draftsDir = path.join(store.root, 'drafts');
  fs.mkdirSync(draftsDir, { recursive: true });
  vaultPublishLock = new VaultPublishLock({
    draftsDir,
    getTaskStatus: (taskId) => taskStore?.getTask(taskId)?.status ?? null,
    hasActiveRun: (taskId) => isVaultPublishActivelyWriting(taskId),
    getBoundTaskId: (relPath) => getVaultBoundTaskId(relPath),
    withTaskLock: (taskId, fn) => {
      const lease = acquireTaskOperationLease(
        'video-distill-task',
        taskId,
        'VaultPublishLock.clearStaleLock',
        STALE_LOCK_MAINTENANCE_KIND
      );
      if (!lease.ok) throw new Error('该任务正在运行其他操作，无法解除过期锁定');
      try {
        return runWithTaskOperationLease(lease.lease, fn);
      } finally {
        releaseTaskOperationLease(lease.lease);
      }
    }
  });
  vaultRelPathMigration = new VaultRelPathMigration(store.dbPath);
  vaultAssetMigratorPort = {
    resolveMarkdownRelativeTarget,
    applyOffsetReplacements,
    planMarkdownAssetMigration: ({ markdown, sourceRelPath, targetRelPath }) => {
      let totalBytes = 0;
      const cache = new Map<string, Buffer | null>();
      const read = (relPath: string): Buffer | null => {
        if (cache.has(relPath)) return cache.get(relPath) ?? null;
        const bytes = isVaultFileExistingAsset(relPath);
        if (bytes) {
          totalBytes += bytes.length;
          if (totalBytes > 64 * 1024 * 1024) throw new Error('资产预检超出预算');
        }
        cache.set(relPath, bytes);
        return bytes;
      };
      return planMarkdownAssetMigration({
        body: markdown,
        sourceNoteRelPath: sourceRelPath,
        targetNoteRelPath: targetRelPath,
        resolveExistingFile: read,
        existingTargetAssets: {},
        probeExistingFile: (relPath) => probeVaultAssetTarget(notesVault.root, relPath),
        readExistingTargetAsset: (relPath) => {
          const file = read(relPath);
          // Allocate a fresh name even for matching content, so every moved note
          // has an independently verified destination in its recovery journal.
          if (file) return Buffer.alloc(0);
          try {
            fs.lstatSync(path.join(notesVault.root, ...relPath.split('/')));
            throw new Error('目标资产不安全');
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw error;
          }
        }
      });
    }
  };
  vaultSystemActionsPort = {
    revealInFileManager: revealVaultItemInFileManager,
    trashItem: trashVaultItem
  };
  vaultWorkspaceService = new VaultWorkspace({
    getVaultRoot: () => notesVault.root,
    codec: frontmatterCodec,
    protection: vaultPublishLock,
    assetMigrator: vaultAssetMigratorPort,
    relPathMigration: vaultRelPathMigration,
    systemActions: vaultSystemActionsPort,
    getAssetVersion: () => vaultAssetVersion,
    incrementAssetVersion: () => {
      vaultAssetVersion += 1;
    },
    openExternal: (uri) => desktop.openExternal(uri),
    draftsDir
  });
}

function vaultFileAssetProtocolResponse(authority: string, url: string): Response {
  if (authority !== 'vault-file') return new Response('Forbidden', { status: 403 });
  const res = resolveVaultAssetProtocolRequest(url, {
    getVaultRoot: () => notesVault.root,
    getStoreRoot: () => store.root,
    resolveLegacyStoreTarget: () => ({ status: 403 })
  });
  if (res.status === 200 && 'data' in res && 'headers' in res)
    return new Response(new Uint8Array(res.data), { status: 200, headers: res.headers });
  return new Response('Forbidden', { status: 403 });
}

function buildState(): AppState {
  let availableDays: string[] = [captureDay, selectedDay];
  try {
    const days = store.listDays();
    if (days.length > 0) availableDays = [...days, captureDay, selectedDay];
  } catch {
    availableDays = [captureDay, selectedDay];
  }
  availableDays = Array.from(new Set(availableDays.filter(Boolean))).sort((a, b) =>
    a < b ? 1 : a > b ? -1 : 0
  );
  let tasks: DistillTask[] = [];
  try {
    tasks = taskStore ? taskStore.listTasks() : [];
  } catch {
    tasks = [];
  }
  let pipelines: AppState['pipelines'];
  let selectedPipelineId: string | null | undefined;
  let pipelineRuns: AppState['pipelineRuns'];
  try {
    const catalog = pipelineService?.getCatalogSnapshot();
    if (catalog) {
      pipelines = catalog.pipelines;
      selectedPipelineId = catalog.selectedPipelineId;
      pipelineRuns = catalog.runs;
    }
  } catch {
    pipelines = undefined;
    selectedPipelineId = undefined;
    pipelineRuns = undefined;
  }
  let annotations: WebAnnotation[] = [];
  try {
    annotations = annotationStore ? annotationStore.listAnnotations({ day: selectedDay }) : [];
  } catch {
    annotations = [];
  }
  let plugins: PluginHealth[] = [];
  try {
    plugins = kernel ? kernel.getHealth() : [];
  } catch {
    plugins = [];
  }
  let autoCapture: WebAutoCaptureState = { ...EMPTY_AUTO_CAPTURE };
  try {
    if (videoDistill) autoCapture = videoDistill.service.getAutoCaptureState();
  } catch {
    autoCapture = { ...EMPTY_AUTO_CAPTURE };
  }
  const browserNav = webCapture
    ? webCapture.getBrowserNavState()
    : {
        ...EMPTY_BROWSER_NAV,
        url: courseState.url,
        title: courseState.title,
        loading: courseState.loading
      };
  const chromeBridge = webCapture
    ? webCapture.getChromeBridge()
    : {
        ...EMPTY_CHROME_BRIDGE,
        extensionDir: EXTENSION_DIR,
        extensionAvailable: fs.existsSync(EXTENSION_DIR)
      };
  return {
    day: captureDay,
    captureDay,
    selectedDay,
    availableDays,
    vaultPath: vaultRoot,
    course: courseState,
    browserNav,
    autoCapture,
    playback: playbackState,
    cardCount: cards.filter((card) => card.track !== 'distill').length,
    selectionActive: selection.active,
    audio: audioState,
    echoEnabled: !outputMuted,
    outputMuted,
    currentCardId,
    notes: notesCache,
    tasks,
    ...(pipelines ? { pipelines, selectedPipelineId, pipelineRuns } : {}),
    annotations,
    plugins,
    chromeBridge,
    uiZoomFactor: readLiveUiZoomFactor(),
    settingsSummary,
    configWarning: currentConfigWarning()
  };
}

function sendToUi(channel: string, payload?: unknown): void {
  if (!runtime || runtime.win.isDestroyed() || runtime.win.webContents.isDestroyed()) return;
  try {
    if (payload === undefined) {
      runtime.win.webContents.send(channel);
    } else {
      runtime.win.webContents.send(channel, payload);
    }
  } catch {
    // The renderer may be mid-crash; a failed broadcast must never take down main.
  }
}

/**
 * W02: read-only state (State / Cards / Toast) is broadcast to the main window
 * plus every live detached module window; commands stay unicast via sendToUi.
 */
function broadcastToUi(channel: string, payload?: unknown): void {
  if (windowManager) {
    windowManager.broadcast(channel, payload);
    return;
  }
  broadcastFallback(channel, payload);
}

/** No main manager (main window rebuilding): still reach live detached windows. */
function broadcastFallback(channel: string, payload?: unknown): void {
  sendToUi(channel, payload);
  for (const handle of moduleWindowRegistry.values()) {
    try {
      if (handle.isDestroyed()) continue;
      const target = handle.webContents;
      if (!target || target.isDestroyed?.() === true) continue;
      if (payload === undefined) target.send(channel);
      else target.send(channel, payload);
    } catch {
      // A destroyed or mid-crash module window must not block the rest.
    }
  }
}

function broadcastState(options?: { force?: boolean }): void {
  const next = buildState();
  let serialized = '';
  try {
    serialized = JSON.stringify(next);
  } catch {
    serialized = '';
  }
  if (!options?.force && serialized && serialized === lastBroadcastAppStateJson) return;
  lastBroadcastAppStateJson = serialized || null;
  broadcastToUi(IPC.State, next);
}

function broadcastCards(): void {
  const payload: CardsPayload = {
    day: selectedDay,
    cards: cards.map(toDto),
    currentCardId
  };
  broadcastToUi(IPC.Cards, payload);
}

/**
 * A15: after any transcript status change, reload and push the card list so
 * `transcriptStatus` / `transcriptError` are visible without a toast.
 */
function broadcastCardsForDay(day: string): void {
  if (day === selectedDay) {
    reloadCards();
    broadcastCards();
  }
  broadcastState();
}

function toast(tone: 'info' | 'success' | 'error', text: string): void {
  broadcastToUi(IPC.Toast, { tone, text });
}

function reloadCards(): void {
  cards = store.listDay(selectedDay);
  const manualCards = cards.filter((card) => card.track !== 'distill');
  if (currentCardId && !cards.some((card) => card.id === currentCardId)) {
    currentCardId =
      manualCards.length > 0 ? (manualCards[manualCards.length - 1]?.id ?? null) : null;
  }
  if (!currentCardId && manualCards.length > 0) {
    currentCardId = manualCards[manualCards.length - 1]?.id ?? null;
  }
}

function refreshDayIfNeeded(options?: { deferBroadcast?: boolean }): void {
  const today = dayKey(nowDate());
  if (today === captureDay) return;
  captureDay = today;
  if (followingToday) {
    selectedDay = today;
    currentCardId = null;
    reloadCards();
    broadcastCards();
  }
  if (!options?.deferBroadcast) broadcastState();
}

/** Currently recording distill task (if any) for the foreground session. */
function activeDistillTask(): { taskId: string; day?: string; sourceUrl?: string } | null {
  const service = videoDistill?.service;
  if (!service) return null;
  try {
    const state = service.getAutoCaptureState();
    if (!state.active || !state.taskId) return null;
    const task = taskStore?.getTask(state.taskId);
    if (!task) return null;
    return { taskId: state.taskId, day: task.day, sourceUrl: task.sourceUrl };
  } catch {
    return null;
  }
}

/**
 * D02: foreground manual captures align with the active background distill
 * task's study day while both are recording the same lesson.
 */
function currentWriteDay(courseUrlOverride?: string): string {
  const currentUrl =
    (typeof courseUrlOverride === 'string' && courseUrlOverride) ||
    courseState.url ||
    runtime?.courseView.webContents.getURL() ||
    '';
  return resolveActiveSessionDay({
    captureDay,
    activeTask: activeDistillTask(),
    currentCourseUrl: currentUrl
  });
}

function noteCourseGeometryChange(): void {
  const bounds = windowManager?.getCourseBounds() ?? null;
  if (sameCourseGeometry(lastCourseBounds, bounds)) return;
  lastCourseBounds = bounds ? { ...bounds } : null;
  courseGeometryVersion += 1;
  if (selection.active) {
    // W08: any geometry change while a frozen selection is active cancels it
    // immediately (even before the user pressed the mouse).
    resetSelectionState('geometry-changed', { focusMain: true });
    toast('info', '窗口或分栏尺寸已变化，本次框选已取消，请重新按 S');
  }
}

function layoutViews(): void {
  windowManager?.layout();
  noteCourseGeometryChange();
}

function parseViewportBounds(raw: unknown): ViewportBounds | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const x = Number(record.x);
  const y = Number(record.y);
  const width = Number(record.width);
  const height = Number(record.height);
  if (![x, y, width, height].every((value) => Number.isFinite(value))) return null;
  return {
    x,
    y,
    width: Math.max(0, width),
    height: Math.max(0, height),
    visible: record.visible === undefined ? true : Boolean(record.visible)
  };
}

function selectStudyDay(rawDay: unknown): CardsPayload {
  refreshDayIfNeeded();
  const plan = planStudyDaySelection(rawDay, captureDay);
  selectedDay = plan.selectedDay;
  followingToday = plan.followingToday;
  currentCardId = null;
  reloadCards();
  broadcastState();
  broadcastCards();
  return { day: selectedDay, cards: cards.map(toDto), currentCardId };
}

async function probePlaybackNow(timeoutMs = 1200): Promise<PlaybackState | null> {
  if (!runtime) return null;
  const wc = runtime.courseView.webContents;
  if (wc.isDestroyed()) return null;
  const url = wc.getURL();
  if (!url || url.startsWith('file:')) return null;
  const probeBefore = {
    wc,
    url,
    navigationGeneration: courseViewGeneration
  };
  try {
    const probe = (await withTimeout(
      wc.executeJavaScript(PLAYBACK_PROBE, false),
      timeoutMs,
      '播放状态'
    )) as ProbeResult | null;
    if (!probe || typeof probe !== 'object') return null;
    // Astra Final P2-2: discard probe results if WebContents, URL, or navigation
    // generation changed while executeJavaScript was in flight.
    const wcAfter = runtime && !runtime.courseView.webContents.isDestroyed()
      ? runtime.courseView.webContents
      : null;
    let urlAfter: string | null = null;
    try {
      urlAfter = wcAfter?.getURL() || null;
    } catch {
      urlAfter = null;
    }
    if (
      !isPlaybackProbeFresh(probeBefore, {
        wc: wcAfter,
        url: urlAfter,
        navigationGeneration: courseViewGeneration
      })
    ) {
      return null;
    }
    if (probe.inputStateKnown === true) {
      courseInputState = {
        editable: probe.editable === true,
        composing: probe.composing === true,
        known: true
      };
      courseEditable = courseInputState.editable;
    } else if (typeof probe.editable === 'boolean') {
      // Fallback for pages where the watcher has not reported yet.
      courseEditable = probe.editable;
    }
    const media = normalizeMediaIdentity(probe.media);
    const currentTime = Number(probe.currentTime) || 0;
    const duration =
      typeof probe.duration === 'number' && Number.isFinite(probe.duration) ? probe.duration : null;
    const paused = probe.paused !== false;
    const ended = probe.ended === true;
    if (media) {
      media.anchorSeconds = currentTime;
      media.durationSeconds = duration;
      media.paused = paused;
      media.ended = ended;
    }
    return {
      found: Boolean(probe.found),
      currentTime,
      duration,
      paused,
      ended,
      error: probe.errorCode
        ? `${probe.errorMessage || '视频播放出错'} (code ${probe.errorCode})`
        : null,
      playbackRate: Number(probe.playbackRate) || 1,
      seeking: Boolean(probe.seeking),
      readyState: Number(probe.readyState) || 0,
      elementMuted: probe.elementMuted === true,
      media,
      ...(media
        ? {
            mediaKey: media.mediaKey,
            mediaTitle: verifiedMediaTitleOf(media),
            mediaAuthor: media.author,
            singleVideoUrl: media.singleVideoUrl,
            videoId: media.videoId,
            isFeedEntry: media.isFeedEntry
          }
        : {})
    };
  } catch {
    return null;
  }
}

async function readPlaybackNow(timeoutMs = 1200): Promise<PlaybackState> {
  if (!runtime) return { ...EMPTY_PLAYBACK };
  const wc = runtime.courseView.webContents;
  if (wc.isDestroyed()) return { ...EMPTY_PLAYBACK };
  const url = wc.getURL();
  if (!url || url.startsWith('file:')) return { ...EMPTY_PLAYBACK };
  return (await probePlaybackNow(timeoutMs)) ?? playbackState;
}

function verifiedMediaTitleOf(media: MediaIdentity | null | undefined): string | null {
  if (!media || media.titleVerified === false || media.identityConflict === true) return null;
  return normalizeMediaTitle(media.title);
}

function updateCourseTitleFromMedia(media: MediaIdentity | null | undefined): void {
  const title = verifiedMediaTitleOf(media);
  if (!title || !courseState.url) return;
  if (courseState.title === title) return;
  courseState = { ...courseState, title };
}

function bindActiveSessionMedia(media: MediaIdentity): void {
  const service = videoDistill?.service;
  if (!service || typeof service.bindActiveSessionMedia !== 'function') return;
  try {
    service.bindActiveSessionMedia({
      mediaKey: media.mediaKey,
      videoId: media.videoId,
      src: media.src,
      title: verifiedMediaTitleOf(media),
      author: media.author,
      singleVideoUrl: media.singleVideoUrl,
      durationSeconds: media.durationSeconds,
      pageUrl: media.pageUrl,
      ...(media.titleVerified !== undefined ? { titleVerified: media.titleVerified } : {}),
      ...(media.titleOwnerId ? { titleOwnerId: media.titleOwnerId } : {}),
      ...(media.identityConflict !== undefined ? { identityConflict: media.identityConflict } : {})
    });
  } catch (error) {
    appendLog('video-distill-bind-media-error', {
      message: error instanceof Error ? error.message : String(error)
    });
  }
}

function resetActiveMediaState(): void {
  activeMediaState = null;
  pendingMediaSwitchObservation = null;
}

async function observeMediaProbe(
  rawMedia: unknown,
  playback: PlaybackState,
  source: 'poll' | 'frame' | 'start'
): Promise<void> {
  const pageUrl =
    courseState.url ||
    playback.media?.pageUrl ||
    (() => {
      try {
        return runtime?.courseView.webContents.getURL() ?? '';
      } catch {
        return '';
      }
    })();
  const media =
    normalizeMediaIdentity(rawMedia, pageUrl) ?? normalizeMediaIdentity(playback.media, pageUrl);
  if (!media) return;
  // A transient "no visible video" probe is a pause condition, not a media
  // identity. Do not let it displace the known current video or trigger a
  // spurious switch on the next probe.
  if (!playback.found) return;
  if (!media.videoId) {
    const fromUrl = platformVideoIdFromUrl(media.pageUrl || pageUrl);
    if (fromUrl.videoId && fromUrl.platform !== 'generic') {
      media.platform = fromUrl.platform;
      media.videoId = fromUrl.videoId;
      media.singleVideoUrl = fromUrl.singleVideoUrl;
      media.mediaKey = `${fromUrl.platform}:${fromUrl.videoId}`;
      media.stable = true;
      media.isFeedEntry = false;
    } else if (isFeedEntryUrl(media.pageUrl || pageUrl)) {
      media.isFeedEntry = true;
    }
  }
  media.anchorSeconds = Number.isFinite(playback.currentTime) ? playback.currentTime : null;
  if (playback.duration !== null && Number.isFinite(playback.duration)) {
    media.durationSeconds = playback.duration;
  }
  media.paused = playback.paused;
  media.ended = playback.ended === true || media.ended;
  const realTitle = normalizeMediaTitle(media.title);
  if (realTitle) media.title = realTitle;

  const previous = activeMediaState;
  if (!previous) {
    activeMediaState = { ...media };
    updateCourseTitleFromMedia(media);
    bindActiveSessionMedia(media);
    return;
  }

  const isSeekingNow = playback.found && playback.seeking === true;
  if (isSeekingNow) {
    sharedUserSeekTracker.markSeeking(
      Number.isFinite(playback.currentTime) ? playback.currentTime : null
    );
  }
  const sharedSeekIntent =
    playback.found && !isSeekingNow
      ? sharedUserSeekTracker.intentFor('poll')
      : { kind: 'none' as const };
  const isUserSeekSettle = playback.found && !isSeekingNow && sharedSeekIntent.kind === 'user_seek';
  // Shared boundary rule: classify the OLD session boundary BEFORE updating
  // course titles or binding the new media identity.
  const boundary = classifyBoundary(
    {
      mediaKey: previous.mediaKey,
      videoId: previous.videoId,
      canonicalUrl: previous.pageUrl || pageUrl,
      mediaSrc: previous.src,
      durationSeconds: previous.durationSeconds,
      lastAnchorSeconds: previous.anchorSeconds,
      maxObservedAnchor: previous.anchorSeconds,
      sawPlayingOrProgress: previous.paused !== true || (previous.anchorSeconds ?? 0) > 0
    },
    {
      found: true,
      currentTime: Number.isFinite(playback.currentTime) ? playback.currentTime : 0,
      durationSeconds: playback.duration,
      paused: playback.paused === true,
      ended: playback.ended === true,
      seeking: isSeekingNow,
      playbackRate: playback.playbackRate,
      mediaKey: media.mediaKey,
      videoId: media.videoId,
      canonicalUrl: media.pageUrl || pageUrl,
      mediaSrc: media.src,
      identityConflict: media.identityConflict === true
    },
    isUserSeekSettle
      ? {
          kind: 'user_seek',
          seq: sharedSeekIntent.seq,
          targetSeconds: Number.isFinite(playback.currentTime) ? playback.currentTime : 0
        }
      : { kind: 'none' }
  );
  if (isUserSeekSettle) {
    sharedUserSeekTracker.consume('poll', sharedSeekIntent.seq);
  }
  if (boundary.boundary && (boundary.kind === 'pending' || media.identityConflict === true)) {
    // P1-02: quarantine identity-conflicting or ambiguous src/duration-jump probes BEFORE
    // touching titles, activeMediaState, or forwarding audio/frame writes, and broadcast
    // immediately so the renderer cuts its audio buffer right away.
    bindActiveSessionMedia({
      ...previous,
      title: null,
      identityConflict: true,
      titleVerified: false
    });
    if (!lastBroadcastQuarantined) {
      lastBroadcastQuarantined = true;
      broadcastState();
    }
    return;
  }
  if (lastBroadcastQuarantined && media.identityConflict !== true) {
    lastBroadcastQuarantined = false;
    broadcastState();
  }
  if (boundary.boundary && boundary.kind === 'confirmed' && (boundary.reason === 'ended' || boundary.reason === 'near_eof' || boundary.reason === 'tail_rewind')) {
    foregroundDistillController?.observePlayback(playback);
    if (boundary.reason === 'tail_rewind') {
      // Do not inherit the old video's title or bind the rewound playback as a metadata update.
      if (!mediaSwitchInFlight) {
        mediaSwitchInFlight = true;
        try {
          await handleCanonicalLessonChange(media.pageUrl || pageUrl, {
            forceMediaSwitch: true,
            mediaKey: media.mediaKey,
            mediaTitle: verifiedMediaTitleOf(media),
            mediaAuthor: media.author,
            singleVideoUrl: media.singleVideoUrl,
            previousMediaKey: previous.mediaKey,
            previousMedia: previous
          });
        } finally {
          mediaSwitchInFlight = false;
        }
      }
    }
    return;
  }

  const decision = detectMediaSwitch(previous, media);
  if (!decision.switch) {
    const keepPreviousKey =
      Boolean(previous.mediaKey) &&
      media.mediaKey !== previous.mediaKey &&
      (decision.reason === 'live_growth' ||
        (decision.reason === 'metadata' && media.stable !== true));
    const logicalMediaKey = keepPreviousKey ? (previous.mediaKey as string) : media.mediaKey;
    if (keepPreviousKey) {
      media.mediaKey = logicalMediaKey;
      media.stable = previous.stable;
      media.videoToken = previous.videoToken;
      playback.mediaKey = logicalMediaKey;
      if (playback.media) {
        playback.media.mediaKey = logicalMediaKey;
        playback.media.stable = previous.stable;
      }
    }
    const nextVerifiedTitle = verifiedMediaTitleOf(media);
    const prevVerifiedTitle = verifiedMediaTitleOf(previous);
    activeMediaState = {
      ...previous,
      ...media,
      mediaKey: logicalMediaKey,
      stable: keepPreviousKey ? previous.stable : media.stable,
      title: nextVerifiedTitle ?? (media.identityConflict === true ? null : prevVerifiedTitle),
      titleOwnerId: media.titleOwnerId,
      author: media.author ?? previous.author,
      singleVideoUrl: media.singleVideoUrl ?? previous.singleVideoUrl,
      videoId: media.videoId ?? previous.videoId
    };
    pendingMediaSwitchObservation = null;
    if (nextVerifiedTitle && nextVerifiedTitle !== prevVerifiedTitle) {
      updateCourseTitleFromMedia(media);
      broadcastState();
    }
    bindActiveSessionMedia(media);
    return;
  }
  if (mediaSwitchInFlight) return;

  let confirmed = !decision.requiresConfirmation;
  if (decision.requiresConfirmation) {
    const now = Date.now();
    if (
      pendingMediaSwitchObservation &&
      pendingMediaSwitchObservation.media.mediaKey === media.mediaKey
    ) {
      pendingMediaSwitchObservation.count += 1;
      pendingMediaSwitchObservation.media = { ...media };
    } else {
      pendingMediaSwitchObservation = { media: { ...media }, firstSeenAt: now, count: 1 };
    }
    confirmed =
      pendingMediaSwitchObservation.count >= 2 &&
      now - pendingMediaSwitchObservation.firstSeenAt >= 300;
    if (!confirmed) return;
  }

  mediaSwitchInFlight = true;
  try {
    appendLog('course-media-switch-detected', {
      source,
      fromKey: previous.mediaKey,
      toKey: media.mediaKey,
      fromVideoId: previous.videoId,
      toVideoId: media.videoId,
      url: media.pageUrl || pageUrl
    });
    await handleCanonicalLessonChange(media.pageUrl || pageUrl, {
      forceMediaSwitch: true,
      mediaKey: media.mediaKey,
      mediaTitle: verifiedMediaTitleOf(media),
      mediaAuthor: media.author,
      singleVideoUrl: media.singleVideoUrl,
      previousMediaKey: previous.mediaKey,
      previousMedia: previous
    });
    activeMediaState = { ...media };
    pendingMediaSwitchObservation = null;
    updateCourseTitleFromMedia(media);
    bindActiveSessionMedia(media);
  } finally {
    mediaSwitchInFlight = false;
  }
}

async function pollOnce(): Promise<void> {
  if (!runtime || pollInFlight) return;
  const wc = runtime.courseView.webContents;
  if (wc.isDestroyed()) return;
  pollInFlight = true;
  let nextPlayback: PlaybackState = playbackState;
  try {
    nextPlayback = await readPlaybackNow(900);
    playbackState = nextPlayback;
    // Advance navigation generation BEFORE the controller observes a page/lesson
    // URL change so stale auto-finalizers never treat manual navigation as auto-next.
    const nextObservedUrl = (nextPlayback.media?.pageUrl ?? '').trim();
    if (
      lastCanonicalCourseUrl &&
      nextObservedUrl &&
      !isSameLessonUrl(nextObservedUrl, lastCanonicalCourseUrl)
    ) {
      startWebDistillRequestSeq += 1;
    }
    // Boundary rule: let the foreground controller evaluate end/auto-next for
    // the OLD session FIRST before observeMediaProbe can mutate title/media state.
    foregroundDistillController?.observePlayback(nextPlayback);
    await observeMediaProbe(playbackState.media, playbackState, 'poll');
  } finally {
    pollInFlight = false;
  }
  refreshDayIfNeeded({ deferBroadcast: true });
  syncExternalZoomState();
  const browserNav = webCapture ? webCapture.getBrowserNavState() : null;
  const nextSnapshot = buildPollStructuralSnapshot({
    courseUrl: courseState.url || wc.getURL(),
    courseTitle: courseState.title,
    playback: nextPlayback,
    browserNav,
    muted: audioState.listening ? false : outputMuted,
    outputMuted,
    day: captureDay,
    captureDay,
    selectedDay,
    uiZoomFactor: readLiveUiZoomFactor(),
    courseZoomFactor: readLiveCourseZoomFactor()
  });
  const decision = decidePollBroadcast({
    previousSnapshot: lastPollStructuralSnapshot,
    nextSnapshot,
    playback: nextPlayback,
    courseUrl: courseState.url,
    lastTickCurrentTime: lastPlaybackTickCurrentTime,
    mediaSwitchInFlight
  });
  lastPollStructuralSnapshot = nextSnapshot;
  lastPlaybackTickCurrentTime = decision.nextLastTickCurrentTime;
  if (decision.broadcastFullState) {
    broadcastState();
  } else if (decision.tick) {
    broadcastToUi(IPC.PlaybackTick, decision.tick);
  }
}

async function seekTo(seconds: number): Promise<boolean> {
  if (!runtime) return false;
  const wc = runtime.courseView.webContents;
  if (wc.isDestroyed()) return false;
  const safe = Number.isFinite(seconds) ? Math.max(0, Number(seconds)) : 0;
  const script = `(() => {
    ${VIDEO_PICKER_FN}
    const v = __sdPickVideo();
    if (!v) return false;
    try { v.currentTime = ${safe}; return true; } catch (err) { return false; }
  })()`;
  try {
    sharedUserSeekTracker.markSeeking(safe);
    const ok = await withTimeout(wc.executeJavaScript(script, true), 1500, '跳转锚点');
    void pollOnce();
    return ok === true;
  } catch {
    return false;
  }
}

interface VideoReadyProbe {
  found: boolean;
  ready: boolean;
}

async function waitForVideoReady(
  timeoutMs = 8000,
  shouldContinue?: () => boolean
): Promise<boolean> {
  if (!runtime) return false;
  const wc = runtime.courseView.webContents;
  const script = `(() => {
    ${VIDEO_PICKER_FN}
    const v = __sdPickVideo();
    if (!v) return { found: false, ready: false };
    return { found: true, ready: Number(v.readyState) >= 1 };
  })()`;
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (shouldContinue && !shouldContinue()) return false;
    if (wc.isDestroyed()) return false;
    try {
      const probe = (await withTimeout(
        wc.executeJavaScript(script, false),
        1200,
        '等待视频就绪'
      )) as VideoReadyProbe | null;
      if (shouldContinue && !shouldContinue()) return false;
      if (probe?.found && probe.ready) return true;
    } catch {
      // Keep polling until the hard deadline.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

export interface CourseJumpInput {
  url?: string | null;
  seconds?: number | null;
  cardId?: string | null;
  /** True only for legacy numeric CardSeek calls that target the current course page. */
  allowCurrentPage?: boolean;
}

export interface CourseJumpControllerDeps {
  getCurrentUrl(): string;
  getNavigationGeneration(): number;
  isCourseViewAvailable(): boolean;
  navigateCourse(url: string): Promise<{ ok: boolean; error?: string }>;
  waitForVideoReady(timeoutMs?: number, shouldContinue?: () => boolean): Promise<boolean>;
  seekTo(seconds: number): Promise<boolean>;
  probePlaybackNow(timeoutMs?: number): Promise<PlaybackState | null>;
  resolveCardCourseUrl?(cardId: string): string | null | undefined;
  now?(): number;
  sleep?(ms: number): Promise<void>;
  waitTimeoutMs?: number;
  verifyTimeoutMs?: number;
  verifyIntervalMs?: number;
  seekToleranceSeconds?: number;
}

export interface CourseJumpController {
  jump(input: CourseJumpInput): Promise<CourseOpenResult>;
  invalidatePending(): void;
  getSequence(): number;
  getActiveTarget(): string | null;
}

export type NormalizedCourseJumpPayload =
  { ok: true; request: CourseJumpInput } | { ok: false; error: string; silent?: boolean };

function isSameCourseDestination(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (isSameLessonUrl(a, b)) return true;
  const keyA = canonicalizeLessonUrl(a).replace(/^https?:/i, '');
  const keyB = canonicalizeLessonUrl(b).replace(/^https?:/i, '');
  return Boolean(keyA) && keyA === keyB;
}

function isDisallowedLocationError(rawUrl: string): string {
  return /^file:/i.test(rawUrl.trim())
    ? '仅支持 http(s) 网页来源定位，已拒绝本地文件地址'
    : '仅支持 http(s) 网页来源定位';
}

export function normalizeCourseOpenPayload(raw: unknown): NormalizedCourseJumpPayload {
  if (typeof raw === 'string') {
    const url = raw.trim();
    if (!url) return { ok: false, error: '缺少目标网页地址' };
    return { ok: true, request: { url, allowCurrentPage: false } };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '无效的课程打开请求' };
  }
  const record = raw as Record<string, unknown>;
  const url =
    typeof record.url === 'string'
      ? record.url.trim()
      : typeof record.courseUrl === 'string'
        ? record.courseUrl.trim()
        : '';
  const cardId =
    typeof record.cardId === 'string' && record.cardId.trim() ? record.cardId.trim() : undefined;
  if (!url && !cardId) return { ok: false, error: '缺少目标网页地址' };

  let seconds: number | null = null;
  if (record.seconds !== undefined && record.seconds !== null) {
    if (
      typeof record.seconds !== 'number' ||
      !Number.isFinite(record.seconds) ||
      record.seconds < 0
    ) {
      return { ok: false, error: '无效的定位时刻' };
    }
    seconds = record.seconds;
  }
  return {
    ok: true,
    request: {
      ...(url ? { url } : {}),
      ...(cardId ? { cardId } : {}),
      seconds,
      allowCurrentPage: false
    }
  };
}

export function normalizeCardSeekPayload(raw: unknown): NormalizedCourseJumpPayload {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) {
      return { ok: false, error: '无效的跳转时刻', silent: true };
    }
    return { ok: true, request: { seconds: raw, allowCurrentPage: true } };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '无效的跳转请求', silent: true };
  }
  const record = raw as Record<string, unknown>;
  const seconds = Number(record.seconds);
  if (!Number.isFinite(seconds) || seconds < 0) {
    return { ok: false, error: '无效的跳转时刻', silent: true };
  }
  const url =
    typeof record.courseUrl === 'string'
      ? record.courseUrl.trim()
      : typeof record.url === 'string'
        ? record.url.trim()
        : '';
  const cardId =
    typeof record.cardId === 'string' && record.cardId.trim() ? record.cardId.trim() : undefined;
  return {
    ok: true,
    request: {
      ...(url ? { url } : {}),
      ...(cardId ? { cardId } : {}),
      seconds,
      allowCurrentPage: !url && !cardId
    }
  };
}

/**
 * Single trusted execution path for CourseOpen and CardSeek. Every request
 * receives a monotonic sequence; a newer request or a navigation away from the
 * target lesson invalidates older waits before they can seek.
 */
export function createCourseJumpController(deps: CourseJumpControllerDeps): CourseJumpController {
  const now = deps.now ?? (() => Date.now());
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const waitTimeoutMs = deps.waitTimeoutMs ?? 8000;
  const verifyTimeoutMs = deps.verifyTimeoutMs ?? 2000;
  const verifyIntervalMs = Math.max(0, deps.verifyIntervalMs ?? 100);
  const seekToleranceSeconds = Math.max(0, deps.seekToleranceSeconds ?? 2);

  let sequence = 0;
  let activeId: number | null = null;
  let activeTarget: string | null = null;

  const isActive = (id: number): boolean => activeId === id;
  const release = (id: number): void => {
    if (activeId === id) {
      activeId = null;
      activeTarget = null;
    }
  };
  const supersededResult = (
    id: number,
    base: { url?: string; seconds?: number | null; navigated?: boolean },
    error = '已被更新的页面跳转请求取代'
  ): CourseOpenResult => ({
    ok: false,
    status: 'superseded',
    requestId: id,
    error,
    ...(base.url ? { url: base.url } : {}),
    ...(base.seconds !== undefined ? { seconds: base.seconds } : {}),
    ...(base.navigated !== undefined ? { navigated: base.navigated } : {})
  });

  return {
    async jump(input: CourseJumpInput): Promise<CourseOpenResult> {
      sequence += 1;
      const id = sequence;
      activeId = id;
      activeTarget = null;

      let targetSeconds: number | null = null;
      if (input.seconds !== undefined && input.seconds !== null) {
        if (
          typeof input.seconds !== 'number' ||
          !Number.isFinite(input.seconds) ||
          input.seconds < 0
        ) {
          release(id);
          return { ok: false, status: 'blocked', error: '无效的定位时刻', requestId: id };
        }
        targetSeconds = input.seconds;
      }

      const rawUrl = typeof input.url === 'string' ? input.url.trim() : '';
      const cardId = typeof input.cardId === 'string' ? input.cardId.trim() : '';
      const allowCurrentPage = input.allowCurrentPage === true;
      let requestedUrl = rawUrl;

      if (!requestedUrl && cardId) {
        const resolved = deps.resolveCardCourseUrl?.(cardId);
        requestedUrl = typeof resolved === 'string' ? resolved.trim() : '';
        if (!requestedUrl) {
          release(id);
          return {
            ok: false,
            status: 'unavailable',
            error: '未找到该条记录的网页来源',
            requestId: id,
            seconds: targetSeconds
          };
        }
      }

      let targetUrl = '';
      if (!requestedUrl && allowCurrentPage) {
        const currentRaw = deps.getCurrentUrl().trim();
        const normalizedCurrent = currentRaw ? normalizeCourseUrl(currentRaw) : null;
        if (!normalizedCurrent || !/^https?:\/\//i.test(normalizedCurrent)) {
          release(id);
          return {
            ok: false,
            status: 'blocked',
            error: currentRaw
              ? isDisallowedLocationError(currentRaw)
              : '当前页面不是可定位的 http(s) 网页课程',
            requestId: id,
            seconds: targetSeconds
          };
        }
        targetUrl = normalizedCurrent;
      } else {
        if (!requestedUrl) {
          release(id);
          return { ok: false, status: 'blocked', error: '缺少目标网页地址', requestId: id };
        }
        const normalized = normalizeCourseUrl(requestedUrl);
        if (!normalized || !/^https?:\/\//i.test(normalized)) {
          release(id);
          return {
            ok: false,
            status: 'blocked',
            error: isDisallowedLocationError(requestedUrl),
            requestId: id,
            url: requestedUrl,
            seconds: targetSeconds
          };
        }
        targetUrl = normalized;
      }

      if (!deps.isCourseViewAvailable()) {
        release(id);
        return {
          ok: false,
          status: 'unavailable',
          error: '媒体页窗口尚未就绪',
          requestId: id,
          url: targetUrl,
          seconds: targetSeconds
        };
      }

      const targetCanonical = canonicalizeLessonUrl(targetUrl);
      activeTarget = targetCanonical;
      const urlMatchesTarget = (): boolean => {
        const current = deps.getCurrentUrl().trim();
        return Boolean(current) && isSameCourseDestination(current, targetUrl);
      };

      let navigated = false;
      let currentUrl = deps.getCurrentUrl().trim();
      const sameLesson = isSameCourseDestination(currentUrl, targetUrl);
      if (!sameLesson) {
        if (!isActive(id)) {
          return supersededResult(id, { url: targetUrl, seconds: targetSeconds, navigated });
        }
        const navOutcome = await deps.navigateCourse(targetUrl);
        if (!isActive(id)) {
          return supersededResult(id, { url: targetUrl, seconds: targetSeconds, navigated });
        }
        if (!navOutcome.ok) {
          release(id);
          return {
            ok: false,
            status: 'unavailable',
            error: navOutcome.error ?? '无法打开目标网页',
            requestId: id,
            url: targetUrl,
            seconds: targetSeconds,
            navigated
          };
        }
        navigated = true;
        currentUrl = deps.getCurrentUrl().trim();
        if (!currentUrl || !/^https?:\/\//i.test(currentUrl)) {
          release(id);
          return {
            ok: false,
            status: 'unavailable',
            error: '目标网页未能保持打开',
            requestId: id,
            url: targetUrl,
            seconds: targetSeconds,
            navigated
          };
        }
        if (!isSameCourseDestination(currentUrl, targetUrl)) {
          release(id);
          return {
            ok: false,
            status: 'superseded',
            error: '页面已导航到其他地址，本次跳转已失效',
            requestId: id,
            url: currentUrl,
            seconds: targetSeconds,
            navigated
          };
        }
      }

      if (targetSeconds === null) {
        release(id);
        return {
          ok: true,
          status: 'openedOnly',
          url: currentUrl || targetUrl,
          seconds: null,
          requestId: id,
          navigated
        };
      }

      const baselineGeneration = deps.getNavigationGeneration();
      const stillOnTarget = (): boolean =>
        isActive(id) && deps.getNavigationGeneration() === baselineGeneration && urlMatchesTarget();

      if (!isActive(id)) {
        return supersededResult(id, { url: targetUrl, seconds: targetSeconds, navigated });
      }
      if (!stillOnTarget()) {
        return supersededResult(
          id,
          { url: deps.getCurrentUrl(), seconds: targetSeconds, navigated },
          '页面地址已变化，本次跳转已失效'
        );
      }

      const ready = await deps.waitForVideoReady(waitTimeoutMs, stillOnTarget);
      if (!isActive(id)) {
        return supersededResult(id, { url: targetUrl, seconds: targetSeconds, navigated });
      }
      if (!stillOnTarget()) {
        return supersededResult(
          id,
          { url: deps.getCurrentUrl(), seconds: targetSeconds, navigated },
          '页面地址已变化，本次跳转已失效'
        );
      }
      if (!ready) {
        release(id);
        return {
          ok: false,
          status: 'openedOnly',
          error: '已打开网页，但视频尚未就绪，暂时无法定位',
          requestId: id,
          url: targetUrl,
          seconds: targetSeconds,
          navigated
        };
      }

      if (!stillOnTarget()) {
        return supersededResult(
          id,
          { url: deps.getCurrentUrl(), seconds: targetSeconds, navigated },
          '页面地址已变化，本次跳转已失效'
        );
      }
      const seekOk = await deps.seekTo(targetSeconds);
      if (!isActive(id)) {
        return supersededResult(id, { url: targetUrl, seconds: targetSeconds, navigated });
      }
      if (!stillOnTarget()) {
        return supersededResult(
          id,
          { url: deps.getCurrentUrl(), seconds: targetSeconds, navigated },
          '页面地址已变化，本次跳转已失效'
        );
      }
      if (!seekOk) {
        release(id);
        return {
          ok: false,
          status: 'openedOnly',
          error: '已打开网页，但播放器位置设置失败，暂时无法定位',
          requestId: id,
          url: targetUrl,
          seconds: targetSeconds,
          navigated
        };
      }

      const verifyDeadline = now() + verifyTimeoutMs;
      let lastProbe: PlaybackState | null = null;
      let located = false;
      let outOfRangeActual: number | null = null;
      let outOfRangeDuration: number | null = null;
      for (;;) {
        if (!stillOnTarget()) {
          return isActive(id)
            ? supersededResult(
                id,
                { url: deps.getCurrentUrl(), seconds: targetSeconds, navigated },
                '页面地址已变化，本次跳转已失效'
              )
            : supersededResult(id, { url: targetUrl, seconds: targetSeconds, navigated });
        }
        lastProbe = await deps.probePlaybackNow(1000);
        if (!isActive(id)) {
          return supersededResult(id, { url: targetUrl, seconds: targetSeconds, navigated });
        }
        if (!stillOnTarget()) {
          return supersededResult(
            id,
            { url: deps.getCurrentUrl(), seconds: targetSeconds, navigated },
            '页面地址已变化，本次跳转已失效'
          );
        }
        if (lastProbe?.found && Number.isFinite(lastProbe.currentTime)) {
          const duration =
            typeof lastProbe.duration === 'number' &&
            Number.isFinite(lastProbe.duration) &&
            lastProbe.duration >= 0
              ? lastProbe.duration
              : null;
          const withinTargetTolerance =
            Math.abs(lastProbe.currentTime - targetSeconds) <= seekToleranceSeconds;
          const clampedToEnd =
            duration !== null &&
            targetSeconds > duration &&
            Math.abs(lastProbe.currentTime - duration) <= seekToleranceSeconds;
          if (withinTargetTolerance) {
            located = true;
            break;
          }
          if (clampedToEnd) {
            // Audit #07 Wave 1-D: the player clamped an out-of-range target
            // to the end. Report the real position honestly, never located.
            outOfRangeActual = lastProbe.currentTime;
            outOfRangeDuration = duration;
            break;
          }
        }
        if (now() >= verifyDeadline) break;
        await sleep(verifyIntervalMs);
      }

      release(id);
      if (located) {
        return {
          ok: true,
          status: 'located',
          url: targetUrl,
          seconds: targetSeconds,
          requestId: id,
          navigated
        };
      }
      if (outOfRangeActual !== null) {
        return {
          ok: false,
          status: 'openedOnly',
          url: targetUrl,
          seconds: targetSeconds,
          actualSeconds: outOfRangeActual,
          error: `目标时刻 ${formatMmss(targetSeconds)} 超出视频时长${
            outOfRangeDuration !== null ? ` ${formatMmss(outOfRangeDuration)}` : ''
          }`,
          requestId: id,
          navigated
        };
      }
      return {
        ok: false,
        status: 'openedOnly',
        error: lastProbe?.found
          ? '已打开网页，但未能确认播放器定位结果'
          : '已打开网页，但未找到可定位的视频播放器',
        requestId: id,
        url: targetUrl,
        seconds: targetSeconds,
        navigated
      };
    },
    invalidatePending(): void {
      activeId = null;
      activeTarget = null;
    },
    getSequence(): number {
      return sequence;
    },
    getActiveTarget(): string | null {
      return activeTarget;
    }
  };
}

function setOutputMuted(muted: boolean): boolean {
  outputMuted = Boolean(muted);
  if (runtime && !runtime.courseView.webContents.isDestroyed() && !audioState.listening) {
    try {
      runtime.courseView.webContents.setAudioMuted(outputMuted);
    } catch {
      // A destroyed page must not break the mute toggle.
    }
  }
  broadcastToUi(IPC.AudioOutputMuteChanged, { muted: outputMuted });
  broadcastState();
  return outputMuted;
}

function syncCourseMeta(overrides: Partial<CourseState> = {}): void {
  if (!runtime) return;
  const wc = runtime.courseView.webContents;
  if (wc.isDestroyed()) return;
  const url = wc.getURL();
  const isStartPage = url.startsWith('file:');
  const mediaTitle =
    activeMediaState &&
    activeMediaState.pageUrl &&
    isSameLessonUrl(activeMediaState.pageUrl, url)
      ? verifiedMediaTitleOf(activeMediaState)
      : null;
  courseState = {
    ...courseState,
    url: isStartPage ? '' : url,
    title: isStartPage ? '' : mediaTitle || cleanTitle(wc.getTitle()),
    ...overrides
  };
  syncForegroundPlatformToPrepareQueue();
  broadcastState();
}

async function navigateCourse(
  rawUrl: string,
  options: { timeoutMs?: number } = {}
): Promise<{ ok: boolean; error?: string }> {
  if (!runtime) return { ok: false, error: '窗口尚未就绪' };
  const normalized = normalizeCourseUrl(rawUrl);
  if (!normalized) return { ok: false, error: '请输入有效的 http(s) 媒体页地址' };
  const timeoutMs = Math.max(1, Math.min(45_000, Math.trunc(options.timeoutMs ?? 45_000)));
  courseState = { ...courseState, loading: true, failed: null, url: normalized };
  syncForegroundPlatformToPrepareQueue();
  broadcastState();
  try {
    await withTimeout(runtime.courseView.webContents.loadURL(normalized), timeoutMs, '打开媒体页');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    courseState = { ...courseState, loading: false };
    broadcastState();
    return { ok: false, error: message };
  }
  syncCourseMeta({ loading: false, failed: null });
  return { ok: true };
}

interface CanonicalLessonChangeOptions {
  forceMediaSwitch?: boolean;
  mediaKey?: string | null;
  mediaTitle?: string | null;
  mediaAuthor?: string | null;
  singleVideoUrl?: string | null;
  previousMediaKey?: string | null;
  previousMedia?: MediaIdentity | null;
}

async function handleCanonicalLessonChange(
  rawUrl: string,
  options: CanonicalLessonChangeOptions = {}
): Promise<void> {
  if (!/^https?:\/\//i.test(rawUrl)) return;
  const canonical = canonicalizeLessonUrl(rawUrl);
  if (!canonical) return;
  const sameUrl = canonical === lastCanonicalCourseUrl;
  if (sameUrl && options.forceMediaSwitch !== true) return;
  // P1-02: navigating to another lesson OR switching media on the same URL
  // invalidates any in-flight start chain prepared against the previous page/media
  // (except the intentional target navigation driven by the foreground MCP controller).
  if (!sameUrl || options.forceMediaSwitch === true) {
    const isExpectedStartNav =
      !sameUrl &&
      options.forceMediaSwitch !== true &&
      Boolean(foregroundExpectedNavCanonical) &&
      canonical === foregroundExpectedNavCanonical;
    if (!isExpectedStartNav) {
      startWebDistillRequestSeq += 1;
    }
  }
  const previous = lastCanonicalCourseUrl;
  lastCanonicalCourseUrl = canonical;
  const realMediaTitle = normalizeMediaTitle(options.mediaTitle);
  if (!sameUrl) {
    playbackState = { ...EMPTY_PLAYBACK };
    refreshDayIfNeeded();
    try {
      const matches = store
        .listAllWithMeta()
        .filter((card) => card.track !== 'distill')
        .filter((card) => card.courseUrl && isSameLessonUrl(card.courseUrl, rawUrl))
        .sort((a, b) => b.created.localeCompare(a.created) || a.id.localeCompare(b.id));
      const matched = matches[0] ?? null;
      if (matched) {
        // D01: opening a lesson that has historical cards only moves the browse
        // filter. New captures keep landing on the live `captureDay`.
        const plan = planLessonBrowseDay(matched.day, captureDay);
        if (plan.selectedDay !== selectedDay) {
          selectedDay = plan.selectedDay;
          followingToday = plan.followingToday;
          reloadCards();
        }
        currentCardId = matched.id;
      } else {
        currentCardId = null;
      }
    } catch {
      currentCardId = null;
    }
  }
  const applyLessonTitleUpdate = (): void => {
    if (realMediaTitle) {
      courseState = { ...courseState, title: realMediaTitle };
    } else if (options.forceMediaSwitch === true) {
      let fallbackTitle = '';
      try {
        fallbackTitle = cleanTitle(runtime?.courseView.webContents.getTitle() ?? '');
      } catch {
        fallbackTitle = '';
      }
      courseState = { ...courseState, title: fallbackTitle };
    }
  };
  const service = videoDistill?.service;
  let preloadedAutoState: ReturnType<VideoDistillServiceApi['getAutoCaptureState']> | null = null;
  if (previous && service) {
    try {
      preloadedAutoState = service.getAutoCaptureState();
    } catch {
      preloadedAutoState = null;
    }
  }
  const shouldSealOrSuspendBeforeTitleUpdate = Boolean(
    previous && service && preloadedAutoState?.active && preloadedAutoState.taskId
  );
  if (!shouldSealOrSuspendBeforeTitleUpdate) {
    applyLessonTitleUpdate();
    broadcastCards();
    broadcastState();
  }
  if (previous && service) {
    const state = preloadedAutoState;
    if (state?.active && state.taskId) {
      const newMediaKey = options.mediaKey?.trim() || null;
      const task = taskStore?.getTask(state.taskId) ?? null;
      const boundMediaKey = (state.mediaKey ?? task?.mediaKey ?? '').trim() || null;
      const priorMediaKey = (boundMediaKey ?? options.previousMediaKey ?? '').trim() || null;
      if (priorMediaKey && !boundMediaKey && typeof service.bindActiveSessionMedia === 'function') {
        try {
          service.bindActiveSessionMedia({ mediaKey: priorMediaKey });
        } catch {
          // Best effort; the flush/mediaKey drain guard still protects the task.
        }
      }
      const mediaMismatch = Boolean(priorMediaKey && newMediaKey && priorMediaKey !== newMediaKey);
      const isMediaSwitch = options.forceMediaSwitch === true && mediaMismatch;
      const flushReason: RendererAudioFlushReason = isMediaSwitch
        ? 'media_switch'
        : 'lesson_switch';
      if (isMediaSwitch) {
        courseViewGeneration += 1;
        if (selection.active) {
          resetSelectionState('media-switch', { focusMain: true });
        }
      }
      const isReturnToBoundMedia = options.forceMediaSwitch === true && !mediaMismatch;
      if (isReturnToBoundMedia) {
        applyLessonTitleUpdate();
      }
      if (
        !isReturnToBoundMedia &&
        resolveLessonSwitchAutoFinalize(
          state.autoFinalizeOnLessonSwitch,
          settings.distill.autoFinalizeOnLessonSwitch
        ) &&
        typeof service.finalizeIfLessonSwitched === 'function'
      ) {
        // Snapshot the departing session's identity and nav generation BEFORE any await
        // so a delayed callback can never seal a later session C.
        const expectedTaskId = state.taskId;
        const expectedCaptureSessionId = autoCaptureSessionIdOf(state);
        const expectedNavSeq = startWebDistillRequestSeq;
        if (
          foregroundDistillController?.isFinalizingSession?.(
            expectedTaskId,
            expectedCaptureSessionId
          )
        ) {
          return;
        }
        // Round 1 P0-2: flush the renderer ring buffer and wait for the tail
        // chunk to persist before sealing the previous lesson.
        distillAudioDrainTaskId = expectedTaskId;
        try {
          // R2: only a confirmed renderer ACK counts as flushed; a 600ms
          // timeout is logged explicitly and never reported as success.
          const flushOutcome = isMediaSwitch
            ? await requestRendererAudioFlush(expectedTaskId, 'media_switch', {
                captureSessionId: expectedCaptureSessionId,
                mediaKey: priorMediaKey ?? undefined,
                trimTailMs: 750
              })
            : await requestRendererAudioFlush(expectedTaskId, 'lesson_switch', {
                captureSessionId: expectedCaptureSessionId,
                mediaKey: priorMediaKey ?? undefined
              });
          const drain = await waitForDistillSessionDrain(
            service,
            expectedTaskId,
            LESSON_DRAIN_TIMEOUT_MS
          );
          if (!flushOutcome.ok || !drain.drained) {
            // P1-2: an incomplete tail must be surfaced, never silently treated as complete.
            appendLog('distill-lesson-switch-tail-incomplete', {
              taskId: expectedTaskId,
              flushTimedOut: !flushOutcome.ok,
              drained: drain.drained,
              timedOut: drain.timedOut,
              pendingChunks: drain.pendingChunks
            });
            toast('info', DISTILL_TAIL_CONFIRM_TIMEOUT_TEXT);
          }
          if (startWebDistillRequestSeq !== expectedNavSeq) {
            appendLog('distill-lesson-switch-finalize-stale-nav', {
              expectedTaskId,
              expectedCaptureSessionId,
              expectedNavSeq,
              currentNavSeq: startWebDistillRequestSeq
            });
            return;
          }
          try {
            const result = await (
              service.finalizeIfLessonSwitched as (
                newUrl: string,
                newMediaKey?: string | null,
                expected?: {
                  expectedTaskId?: string | null;
                  expectedCaptureSessionId?: string | null;
                }
              ) => Promise<{ stopped: boolean; taskId: string | null; title: string | null }>
            )(rawUrl, newMediaKey, {
              expectedTaskId,
              expectedCaptureSessionId
            });
            if (result.stopped) {
              distillFramesPausedForLesson = false;
              distillAudioPausedTaskId = null;
              toast(
                'info',
                isMediaSwitch
                  ? '已切换视频，上一段后台蒸馏已自动封口入池'
                  : '已切换媒体页，上一段后台蒸馏已自动封口入池'
              );
            }
          } catch (error) {
            appendLog('lesson-switch-finalize-error', {
              message: error instanceof Error ? error.message : String(error)
            });
          }
        } finally {
          if (distillAudioDrainTaskId === state.taskId) distillAudioDrainTaskId = null;
        }
        applyLessonTitleUpdate();
      } else if (
        !resolveLessonSwitchAutoFinalize(
          state.autoFinalizeOnLessonSwitch,
          settings.distill.autoFinalizeOnLessonSwitch
        )
      ) {
        // B03: auto-finalize is off, so the session stays bound to the old
        // lesson — pause feeding it the new lesson's frames instead of
        // silently mixing two lessons into one task.
        let boundUrl = '';
        try {
          boundUrl = taskStore?.getTask(state.taskId)?.sourceUrl ?? '';
        } catch {
          boundUrl = '';
        }
        const sameUrlBound = boundUrl ? isSameLessonUrl(boundUrl, rawUrl) : false;
        const sameMedia = !priorMediaKey || !newMediaKey || priorMediaKey === newMediaKey;
        const sameLesson = sameUrlBound && sameMedia;
        if (!sameLesson) {
          if (!distillFramesPausedForLesson) {
            toast(
              'info',
              '已切换来源：当前后台蒸馏仍绑定上一段，已暂停采集画面与音频；如需为新来源蒸馏请先停止并重新开始'
            );
          }
          distillFramesPausedForLesson = true;
          // Astra #02-09: keep the auto-finalize-off session resumable instead
          // of sealing it. When the user returns to the task's own lesson the
          // service reopens reception and continues recording.
          const lifecycleService = videoDistillSourceService();
          if (typeof lifecycleService?.suspendSessionForLessonSwitch === 'function') {
            try {
              lifecycleService.suspendSessionForLessonSwitch(state.taskId);
            } catch (error) {
              appendLog('distill-lesson-switch-suspend-error', {
                taskId: state.taskId,
                message: error instanceof Error ? error.message : String(error)
              });
            }
          }
          // B03: also stop feeding the old task the new lesson's audio.
          if (distillAudioPausedTaskId !== state.taskId) {
            distillAudioPausedTaskId = state.taskId;
            const flushPayload = buildRendererAudioFlushPayload(
              state.taskId,
              flushReason,
              autoCaptureSessionIdOf(state),
              undefined,
              {
                mediaKey: priorMediaKey ?? undefined,
                trimTailMs: isMediaSwitch ? 750 : undefined
              }
            );
            registerRendererAudioFlushPayload(flushPayload);
            sendToUi(IPC.DistillAudioFlush, flushPayload);
          }
        } else {
          distillFramesPausedForLesson = false;
          // User switched back to the task's original lesson: allow audio again.
          distillAudioPausedTaskId = null;
          if (typeof service.resumeSessionForLessonSwitch === 'function') {
            try {
              service.resumeSessionForLessonSwitch(state.taskId, newMediaKey ?? boundMediaKey);
            } catch (error) {
              appendLog('distill-lesson-switch-resume-error', {
                taskId: state.taskId,
                message: error instanceof Error ? error.message : String(error)
              });
            }
          }
        }
        applyLessonTitleUpdate();
      } else if (!isReturnToBoundMedia) {
        applyLessonTitleUpdate();
      }
    } else {
      distillFramesPausedForLesson = false;
      distillAudioPausedTaskId = null;
    }
  }
  broadcastCards();
  broadcastState();
}

function installPermissionHandlers(ses: Session, label: string): void {
  const sessionKind: 'course' | 'default' | 'bg-recorder' =
    label === 'course' ? 'course' : label === 'bg-recorder' ? 'bg-recorder' : 'default';
  const workbenchEntryFile = path.join(RENDERER_DIR, 'index.html');
  const selectorEntryFile = path.join(RENDERER_DIR, 'selector.html');
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const requestingUrl =
      typeof details?.requestingUrl === 'string' && details.requestingUrl
        ? details.requestingUrl
        : (() => {
            try {
              return wc?.getURL() ?? null;
            } catch {
              return null;
            }
          })();
    const granted = evaluatePermissionRequest({
      session: sessionKind,
      permission,
      requestingUrl,
      isMainFrame: details?.isMainFrame !== false,
      workbenchEntryFile,
      selectorEntryFile,
      bgRecorderEntryFile: BG_RECORDER_HTML,
      allowedModules: DETACHABLE_MODULE_IDS
    });
    appendLog('permission-request', {
      session: label,
      permission,
      granted,
      requestingUrl: requestingUrl ? redactUrlForLog(requestingUrl) : null
    });
    callback(granted);
  });
  ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
    const requestingUrl =
      typeof details?.requestingUrl === 'string' && details.requestingUrl
        ? details.requestingUrl
        : (() => {
            try {
              return wc?.getURL() ?? null;
            } catch {
              return null;
            }
          })();
    return evaluatePermissionRequest({
      session: sessionKind,
      permission,
      requestingUrl: requestingUrl ?? requestingOrigin ?? null,
      isMainFrame: details?.isMainFrame !== false,
      workbenchEntryFile,
      selectorEntryFile,
      bgRecorderEntryFile: BG_RECORDER_HTML,
      allowedModules: DETACHABLE_MODULE_IDS
    });
  });
}

function installDisplayMediaHandler(ses: Session, label: string): void {
  ses.setDisplayMediaRequestHandler(
    (request, callback) => {
      const requester = request.frame
        ? (electronWebContents.fromFrame?.(request.frame) ?? null)
        : null;
      const requesterDestroyed = !requester || requester.isDestroyed();
      let requesterIsMainFrame = false;
      try {
        requesterIsMainFrame =
          Boolean(requester) && Boolean(request.frame) && request.frame === requester?.mainFrame;
      } catch {
        requesterIsMainFrame = false;
      }
      const trustedWorkbench = Boolean(
        runtime &&
        requester &&
        !requesterDestroyed &&
        requester === runtime.win.webContents &&
        requesterIsMainFrame
      );
      const recorderWc = bgRecorderAdapter?.getRecorderWebContents() ?? null;
      const trustedBgRecorder = Boolean(
        recorderWc &&
        !recorderWc.isDestroyed() &&
        requester &&
        !requesterDestroyed &&
        requester === recorderWc &&
        requesterIsMainFrame
      );
      let intent: DisplayMediaIntent = {
        intentId: 'unknown',
        active: false,
        mode: 'auto-distill',
        taskId: null,
        captureSessionId: null,
        captureAudio: false
      };
      try {
        const state = videoDistill?.service.getAutoCaptureState();
        intent = {
          intentId: 'unknown',
          active: state?.active === true,
          mode: 'auto-distill',
          taskId: state?.taskId ?? null,
          captureSessionId:
            typeof (state as { captureSessionId?: unknown } | null)?.captureSessionId === 'string'
              ? (state as { captureSessionId?: string }).captureSessionId
              : null,
          captureAudio: state?.captureAudio !== false
        };
      } catch {
        // Treat an unreadable capture state as "no intent" rather than exposing media.
      }
      // The renderer must also hold the same active intent; a service session
      // alone (or a rebuilt window that has not re-reported) is not enough.
      const reported =
        liveCaptureIntent &&
        liveCaptureIntentOwnerId !== null &&
        requester &&
        liveCaptureIntentOwnerId === requester.id
          ? liveCaptureIntent
          : null;
      const courseView = runtime?.courseView;
      let mainFrame: Electron.WebFrameMain | null = null;
      let frameDestroyed = true;
      let courseAlive = false;
      try {
        mainFrame = courseView?.webContents.mainFrame ?? null;
        frameDestroyed = !mainFrame || mainFrame.isDestroyed();
        courseAlive = Boolean(
          courseView && !courseView.webContents.isDestroyed() && !runtime?.win.isDestroyed()
        );
      } catch {
        frameDestroyed = true;
        courseAlive = false;
      }
      const autoSession: AutoCaptureSessionState = {
        active: intent.active,
        taskId: intent.taskId,
        captureSessionId: intent.captureSessionId ?? null,
        captureAudio: intent.captureAudio
      };
      const bgTarget = bgActiveTargetWebContents;
      let bgTargetFrame: Electron.WebFrameMain | null = null;
      let bgTargetDestroyed = true;
      let bgTargetFrameDestroyed = true;
      let bgTargetId: number | null = null;
      try {
        if (bgTarget && !bgTarget.isDestroyed()) {
          bgTargetDestroyed = false;
          bgTargetId = bgTarget.id;
          bgTargetFrame = bgTarget.mainFrame ?? null;
          bgTargetFrameDestroyed = !bgTargetFrame || bgTargetFrame.isDestroyed();
        }
      } catch {
        bgTargetDestroyed = true;
        bgTargetFrameDestroyed = true;
        bgTargetId = null;
      }
      const routed = routeDisplayMediaRequest({
        foregroundRequest: {
          audioRequested: request.audioRequested === true,
          videoRequested: request.videoRequested === true,
          requestingWebContentsDestroyed: requesterDestroyed,
          requestingWebContentsId: requester?.id ?? null,
          isTrustedWorkbenchMainFrame: trustedWorkbench,
          documentGeneration: workspaceDocumentGeneration
        },
        foregroundIntent: reported,
        foregroundAutoSession: autoSession,
        foregroundSource: {
          courseWebContentsMatches: Boolean(
            courseView && runtime && courseView.webContents === runtime.courseView.webContents
          ),
          courseViewDestroyed: !courseAlive,
          mainFrameDestroyed: frameDestroyed,
          courseMediaAlive: courseAlive
        },
        foregroundEnableLocalEcho: !outputMuted,
        backgroundRequest: {
          audioRequested: request.audioRequested === true,
          videoRequested: request.videoRequested === true,
          requestingWebContentsDestroyed: requesterDestroyed,
          requestingWebContentsId: requester?.id ?? null,
          isTrustedBgRecorderMainFrame: trustedBgRecorder,
          activeTargetWebContentsId: bgTargetId,
          targetDocumentGeneration:
            bgRecorderAdapter?.getActiveTargetDocumentGeneration() ?? undefined,
          targetDestroyed: bgTargetDestroyed,
          targetMainFrameDestroyed: bgTargetFrameDestroyed
        },
        backgroundIntent: bgCaptureIntent
      });
      if (!routed.allow) {
        appendLog('display-media-denied', {
          session: label,
          route: routed.route,
          reason: routed.reason,
          trustedWorkbench,
          trustedBgRecorder,
          intentMode: reported?.mode ?? null
        });
        callback(null);
        return;
      }
      if (routed.route === 'background') {
        if (!bgTargetFrame) {
          callback(null);
          return;
        }
        const call: DisplayMediaCall = {
          at: new Date().toISOString(),
          session: label,
          enableLocalEcho: false,
          audioRequested: Boolean(request.audioRequested),
          videoRequested: Boolean(request.videoRequested),
          taskId: bgCaptureIntent?.taskId ?? null,
          captureSessionId: bgCaptureIntent?.captureSessionId ?? null
        };
        displayMediaCalls.push(call);
        appendLog('display-media-request', { ...call, route: 'background' });
        callback({ video: bgTargetFrame, audio: bgTargetFrame, enableLocalEcho: false });
        return;
      }
      if (!mainFrame) {
        callback(null);
        return;
      }
      const call: DisplayMediaCall = {
        at: new Date().toISOString(),
        session: label,
        enableLocalEcho: routed.enableLocalEcho,
        audioRequested: Boolean(request.audioRequested),
        videoRequested: Boolean(request.videoRequested),
        taskId: reported?.taskId ?? null,
        captureSessionId: reported?.captureSessionId ?? null
      };
      displayMediaCalls.push(call);
      appendLog('display-media-request', { ...call, route: 'foreground' });
      callback({ video: mainFrame, audio: mainFrame, enableLocalEcho: routed.enableLocalEcho });
    },
    { useSystemPicker: false }
  );
}

function isSelectionOrphaned(): boolean {
  if (!selection.active) return false;
  if (!runtime) return true;
  if (runtime.win.isDestroyed() || runtime.selectorView.webContents.isDestroyed()) return true;
  if (windowManager && !windowManager.isSelectionActive()) return true;
  return false;
}

/**
 * W04: one idempotent exit path for cancel / crash / close / completion.
 * Safe to call repeatedly; only broadcasts when something actually changed.
 */
function resetSelectionState(reason: string, options: { focusMain?: boolean } = {}): boolean {
  const wasActive =
    selection.active ||
    selection.meta !== null ||
    selection.frozenImage !== null ||
    selection.frozenViewSize !== null;
  selection.active = false;
  selection.meta = null;
  selection.frozenImage = null;
  selection.frozenViewSize = null;
  try {
    windowManager?.setSelectionActive(false);
  } catch {
    // ignore
  }
  if (runtime && !runtime.selectorView.webContents.isDestroyed()) {
    try {
      runtime.selectorView.webContents.send(IPC.SelectorReset);
    } catch {
      // A mid-crash selector must not block the reset.
    }
  }
  if (
    options.focusMain !== false &&
    runtime &&
    !runtime.win.isDestroyed() &&
    !runtime.win.webContents.isDestroyed()
  ) {
    try {
      runtime.win.webContents.focus();
    } catch {
      // ignore
    }
  }
  if (wasActive) {
    appendLog('selection-reset', { reason });
    broadcastState();
  }
  return wasActive;
}

/** W04: after a selector crash / hang, clear state and reload the overlay. */
function recoverSelectorView(reason: string): void {
  resetSelectionState(reason, { focusMain: true });
  if (runtime && !runtime.selectorView.webContents.isDestroyed()) {
    try {
      runtime.selectorView.webContents.reload();
    } catch {
      // ignore
    }
  }
}

async function beginSelection(): Promise<boolean> {
  if (isSelectionOrphaned()) resetSelectionState('orphan-before-start', { focusMain: false });
  if (!runtime || selection.active || captureBusy) return false;
  if (!runtime.win.isVisible() && !E2E) return false;
  if (windowManager && !windowManager.isCourseVisible()) {
    toast('info', COURSE_HIDDEN_CAPTURE_HINT);
    return false;
  }
  const view = runtime.courseView.webContents;
  const wcUrl = view.getURL();
  const isStart = wcUrl.startsWith('file:');
  const generation = courseViewGeneration;
  let viewBounds = { width: 0, height: 0 };
  try {
    const bounds = runtime.courseView.getBounds();
    viewBounds = { width: bounds.width, height: bounds.height };
  } catch {
    viewBounds = { width: 0, height: 0 };
  }
  let rawTitle = '';
  try {
    rawTitle = view.getTitle();
  } catch {
    rawTitle = '';
  }
  // W03: freeze the pixels at press time, concurrently with the playback probe.
  const freezePromise = withTimeout(view.capturePage(), 2500, '框选冻结').catch(
    (error: unknown) => {
      appendLog('selection-freeze-error', {
        message: error instanceof Error ? error.message : String(error)
      });
      return null;
    }
  );
  const playback = await readPlaybackNow(700);
  const frozen = await freezePromise;
  if (!runtime || runtime.win.isDestroyed() || view.isDestroyed()) return false;
  playbackState = playback;
  selection.active = true;
  selection.meta = {
    anchorSeconds: playback.found ? playback.currentTime : 0,
    courseUrl: isStart ? '' : wcUrl,
    courseTitle: isStart ? '未打开媒体页' : cleanTitle(rawTitle),
    durationSeconds: playback.duration,
    mediaKey: playback.mediaKey,
    viewGeneration: generation,
    geometryVersion: courseGeometryVersion,
    courseBounds: windowManager?.getCourseBounds() ?? null
  };
  selection.frozenImage = frozen && !frozen.isEmpty() ? frozen : null;
  selection.frozenViewSize = viewBounds;
  if (!selection.frozenImage) {
    appendLog('selection-freeze-missing', { courseUrl: selection.meta.courseUrl });
  }
  // Clear any stale overlay drawing before the selector becomes visible.
  try {
    if (!runtime.selectorView.webContents.isDestroyed()) {
      runtime.selectorView.webContents.send(IPC.SelectorReset);
    }
  } catch {
    // ignore
  }
  windowManager?.setSelectionActive(true);
  try {
    runtime.selectorView.webContents.focus();
  } catch {
    // ignore
  }
  broadcastState();
  return true;
}

function cancelSelection(): void {
  resetSelectionState('cancel', { focusMain: true });
}

async function completeSelection(raw: Rect): Promise<void> {
  if (!runtime || !selection.active) return;
  const wc = runtime.courseView.webContents;
  let currentUrl = '';
  try {
    currentUrl = wc.isDestroyed() ? '' : wc.getURL();
  } catch {
    currentUrl = '';
  }
  const meta = selection.meta;
  const frozenImage = selection.frozenImage;
  const frozenViewSize = selection.frozenViewSize;
  const currentCourseBounds = windowManager?.getCourseBounds() ?? null;
  if (isSelectionSnapshotStale(meta, { url: currentUrl, viewGeneration: courseViewGeneration })) {
    resetSelectionState('snapshot-stale', { focusMain: true });
    toast('info', '已切换来源，本次框选已取消，请重新按 S');
    return;
  }
  // W08: even before the mouse goes down, a resize / splitter change moves the
  // course view under the frozen snapshot — refuse the stale coordinates.
  if (
    isSelectionGeometryStale(meta, {
      geometryVersion: courseGeometryVersion,
      courseBounds: currentCourseBounds
    })
  ) {
    resetSelectionState('geometry-stale', { focusMain: true });
    toast('info', '窗口或分栏尺寸已变化，本次框选已取消，请重新按 S');
    return;
  }
  const resolvedMeta: SelectionMeta = meta ?? {
    anchorSeconds: playbackState.found ? playbackState.currentTime : 0,
    courseUrl: courseState.url,
    courseTitle: courseState.title || '未命名媒体',
    durationSeconds: playbackState.duration,
    viewGeneration: courseViewGeneration,
    geometryVersion: courseGeometryVersion,
    courseBounds: currentCourseBounds
  };
  const boundsSize = {
    width: windowManager?.getCourseBounds().width ?? runtime.win.getContentBounds().width,
    height: windowManager?.getCourseBounds().height ?? runtime.win.getContentBounds().height
  };
  const clippedByViewport =
    raw.x < 0 ||
    raw.y < 0 ||
    raw.x + raw.width > boundsSize.width ||
    raw.y + raw.height > boundsSize.height;
  const rect = clampRect(raw, boundsSize);
  resetSelectionState('complete', { focusMain: false });
  if (!isUsableRect(rect, SELECTION_MIN_SIDE)) {
    toast('info', '框太小了，再按 S 重新框一次');
    if (!runtime.win.isDestroyed()) runtime.win.webContents.focus();
    return;
  }
  if (!frozenImage || frozenImage.isEmpty()) {
    toast('error', '框选快照已失效，请重新按 S');
    if (!runtime.win.isDestroyed()) runtime.win.webContents.focus();
    return;
  }

  captureBusy = true;
  const started = performance.now();
  try {
    // W03: crop from the frozen press-time frame — never recapture the live view.
    const frozenSize = frozenImage.getSize();
    // Electron 45 capturePage images carry device pixels while the selector rect
    // is in DIP: scale into the frozen image's pixel space before cropping.
    const sourceWidth =
      frozenViewSize && frozenViewSize.width > 0 ? frozenViewSize.width : frozenSize.width;
    const sourceHeight =
      frozenViewSize && frozenViewSize.height > 0 ? frozenViewSize.height : frozenSize.height;
    const toImageX = sourceWidth > 0 ? frozenSize.width / sourceWidth : 1;
    const toImageY = sourceHeight > 0 ? frozenSize.height / sourceHeight : 1;
    const cropRect = clampRect(
      {
        x: rect.x * toImageX,
        y: rect.y * toImageY,
        width: rect.width * toImageX,
        height: rect.height * toImageY
      },
      frozenSize
    );
    const image = frozenImage.crop(cropRect);
    const captureMs = Math.round((performance.now() - started) * 10) / 10;
    if (image.isEmpty()) {
      throw new Error('截图内容为空');
    }
    const png = image.toPNG();
    const pixels = pngPixelSize(png) ?? image.getSize();
    const scaleX = rect.width > 0 ? Math.round((pixels.width / rect.width) * 1000) / 1000 : 0;
    const scaleY = rect.height > 0 ? Math.round((pixels.height / rect.height) * 1000) / 1000 : 0;
    const scaleMismatch = Math.abs(scaleX - scaleY) > 0.02;
    const now = nowDate();
    refreshDayIfNeeded();
    // D02: join the active distill task's study day for the same lesson.
    const writeDay = currentWriteDay(resolvedMeta.courseUrl);
    const id = cardIdFor(now, crypto.randomBytes(2).toString('hex'));
    const saved = store.saveCard({
      id,
      day: writeDay,
      created: formatLocalIso(now),
      course: resolvedMeta.courseTitle,
      courseUrl: resolvedMeta.courseUrl,
      anchorSeconds: resolvedMeta.anchorSeconds,
      source: 'webview',
      captureSource: 'manual-crop',
      durationSeconds: resolvedMeta.durationSeconds,
      width: rect.width,
      height: rect.height,
      png
    });
    frameFeedback?.recordManualCapture(saved, id, () => ({
      durationSeconds: resolvedMeta.durationSeconds,
      mediaKey: resolvedMeta.mediaKey
    }));
    const totalMs = Math.round((performance.now() - started) * 10) / 10;
    lastPersist = {
      cardId: id,
      rect,
      captureMs,
      writeMs: saved.writeMs,
      pngBytes: png.length,
      pixelWidth: pixels.width,
      pixelHeight: pixels.height,
      scaleX,
      scaleY,
      scaleMismatch,
      clippedByViewport,
      totalMs,
      at: formatLocalIso(now)
    };
    appendLog('card-persisted', { ...lastPersist, day: writeDay });
    // Bring the browse filter back to the live capture day so the new card is visible.
    if (selectedDay !== writeDay) {
      selectedDay = writeDay;
      followingToday = writeDay === captureDay;
    }
    currentCardId = id;
    const anchor = formatAnchor(resolvedMeta.anchorSeconds);
    reloadCards();
    broadcastCards();
    broadcastState();
    runtime.win.webContents.focus();
    sendToUi(IPC.FocusNote, {
      cardId: id,
      autoInsertNote: true,
      courseUrl: resolvedMeta.courseUrl,
      anchor
    } satisfies FocusNotePayload);
    if (
      shellActiveModuleHint !== null &&
      shellActiveModuleHint !== 'workbench' &&
      shellActiveModuleHint !== 'notes'
    ) {
      toast('success', `已落卡 · ${anchor}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendLog('card-persist-error', { message });
    toast('error', `落卡失败：${message}`);
    if (!runtime.win.isDestroyed()) runtime.win.webContents.focus();
  } finally {
    captureBusy = false;
  }
}

async function captureVideoFrameToNote(): Promise<boolean> {
  if (!runtime || captureBusy || selection.active) return false;
  if (windowManager && !windowManager.isCourseVisible()) {
    toast('info', COURSE_HIDDEN_CAPTURE_HINT);
    return false;
  }
  const wc = runtime.courseView.webContents;
  if (wc.isDestroyed()) return false;
  const readCourseSnapshot = (): { url: string; viewGeneration: number } | null => {
    if (!runtime || runtime.courseView.webContents.isDestroyed()) return null;
    try {
      return {
        url: runtime.courseView.webContents.getURL(),
        viewGeneration: courseViewGeneration
      };
    } catch {
      return null;
    }
  };
  captureBusy = true;
  const started = performance.now();
  try {
    const outcome = await runDirectVideoFrameCapture({
      getSnapshot: readCourseSnapshot,
      captureFrame: (options) => captureCourseFrame(options),
      platform: process.platform,
      shortcuts: settings.shortcuts,
      toast,
      saveCard: (frame, snapshotUrl) => {
        const png = frame.png;
        const pixels = pngPixelSize(png) ?? {
          width: frame.videoWidth || 0,
          height: frame.videoHeight || 0
        };
        const now = nowDate();
        refreshDayIfNeeded();
        const resolvedUrl = frame.url || snapshotUrl;
        const resolvedTitle = cleanTitle(frame.title) || '未命名媒体';
        const writeDay = currentWriteDay(resolvedUrl);
        const id = cardIdFor(now, crypto.randomBytes(2).toString('hex'));
        const saved = store.saveCard({
          id,
          day: writeDay,
          created: formatLocalIso(now),
          course: resolvedTitle,
          courseUrl: resolvedUrl,
          anchorSeconds: frame.anchorSeconds,
          source: 'webview',
          track: 'manual',
          captureSource: 'manual-frame',
          durationSeconds: frame.durationSeconds,
          width: pixels.width,
          height: pixels.height,
          png
        });
        frameFeedback?.recordManualCapture(saved, id, () => ({
          durationSeconds: frame.durationSeconds,
          mediaKey: frame.mediaKey
        }));
        const totalMs = Math.round((performance.now() - started) * 10) / 10;
        lastPersist = {
          cardId: id,
          rect: { x: 0, y: 0, width: pixels.width, height: pixels.height },
          captureMs: totalMs,
          writeMs: saved.writeMs,
          pngBytes: png.length,
          pixelWidth: pixels.width,
          pixelHeight: pixels.height,
          scaleX: 1,
          scaleY: 1,
          scaleMismatch: false,
          clippedByViewport: false,
          totalMs,
          at: formatLocalIso(now)
        };
        appendLog('card-persisted', {
          ...lastPersist,
          day: writeDay,
          captureSource: 'manual-frame',
          sourceTier: frame.captureSource
        });
        if (selectedDay !== writeDay) {
          selectedDay = writeDay;
          followingToday = writeDay === captureDay;
        }
        currentCardId = id;
        const anchor = formatAnchor(frame.anchorSeconds);
        reloadCards();
        broadcastCards();
        broadcastState();
        sendToUi(IPC.FocusNote, {
          cardId: id,
          autoInsertNote: true,
          courseUrl: resolvedUrl,
          anchor
        } satisfies FocusNotePayload);
        if (
          shellActiveModuleHint !== null &&
          shellActiveModuleHint !== 'workbench' &&
          shellActiveModuleHint !== 'notes'
        ) {
          toast('success', `已落卡 · ${anchor}`);
        }
      }
    });
    return outcome === 'saved';
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendLog('card-frame-persist-error', { message });
    toast('error', `直接插帧失败：${message}`);
    return false;
  } finally {
    captureBusy = false;
  }
}

function syncExtensionAudioChunkAfterTranscribe(input: {
  cardId: string;
  status: 'ok' | 'failed';
  segments?: TranscriptSegment[];
  error?: string | null;
  durationSeconds?: number | null;
}): void {
  try {
    if (!taskStore || typeof taskStore.listAudioChunksByCardId !== 'function') return;
    // Astra R2 B1: verify the card's current authoritative owner before touching
    // any task_audio_chunks row so a conflicting foreign task row is never updated.
    const liveCard = store.readCardWithMeta(input.cardId);
    if (!liveCard) return;
    const ownerTaskId = typeof liveCard.taskId === 'string' ? liveCard.taskId.trim() : '';
    const sidecarMeta = (() => {
      const audioRel = typeof liveCard.audio === 'string' ? liveCard.audio.trim() : '';
      if (!audioRel) return null;
      const candidates = [audioRel];
      if (audioRel.toLowerCase().endsWith('.wav')) {
        const stem = audioRel.slice(0, -4).replace(/-asr$/i, '');
        candidates.push(`${stem}.webm`, `${stem}.ogg`, `${stem}.m4a`, `${stem}.mp3`, `${stem}.mp4`);
      }
      for (const rel of candidates) {
        try {
          const metaPath = `${store.resolveAsset(rel)}.meta.json`;
          if (!fs.existsSync(metaPath)) continue;
          return JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
            sessionId?: string;
            captureKind?: string;
          };
        } catch {
          // best-effort sidecar lookup
        }
      }
      return null;
    })();
    const rows = taskStore.listAudioChunksByCardId(input.cardId);
    if (!Array.isArray(rows) || rows.length === 0) return;
    const affectedTaskIds = new Set<string>();
    for (const row of rows) {
      if (!row.taskId) continue;
      if (ownerTaskId && row.taskId !== ownerTaskId) continue;
      const candidateTask = taskStore.getTask(row.taskId);
      if (sidecarMeta?.sessionId) {
        const taskSess =
          typeof candidateTask?.sessionId === 'string' ? candidateTask.sessionId.trim() : '';
        if (!taskSess || sidecarMeta.sessionId.trim() !== taskSess) continue;
      }
      if (candidateTask?.kind === 'web_distill' && sidecarMeta?.captureKind === 'manual') {
        continue;
      }
      if (!ownerTaskId) {
        // Astra R3 B1: never let an unowned extension card trust stale
        // task.cardIds membership alone without explicit DB ownership.
        if (liveCard.source === 'extension') continue;
        const explicitlyListed =
          Boolean(candidateTask?.cardIds?.includes(input.cardId)) ||
          Boolean(candidateTask?.audioCardIds?.includes(input.cardId));
        if (!explicitlyListed) continue;
      }
      try {
        if (input.status === 'ok') {
          taskStore.updateAudioChunk(row.id, {
            status: 'ok',
            segments: (input.segments ?? []).map((segment) => ({ ...segment })),
            error: null
          });
        } else {
          taskStore.updateAudioChunk(row.id, {
            status: 'failed',
            error: input.error ?? '转写失败'
          });
        }
        affectedTaskIds.add(row.taskId);
      } catch {
        // best-effort chunk reconciliation
      }
    }
    for (const taskId of affectedTaskIds) {
      try {
        const task = taskStore.getTask(taskId);
        let segmentCount: number | undefined;
        if (task) {
          const ids = new Set<string>([
            ...(task.cardIds ?? []),
            ...(task.audioCardIds ?? []),
            ...rows
              .filter((row) => row.taskId === taskId)
              .map((row) => row.cardId)
              .filter(Boolean),
            input.cardId
          ]);
          let total = 0;
          for (const cardId of ids) {
            const card = store.readCardWithMeta(cardId);
            if (!card) continue;
            if (card.taskId && card.taskId !== taskId) continue;
            total += card.transcript.length;
          }
          segmentCount = total;
        }
        const refreshed = taskStore.refreshTaskAudioStats(taskId, {
          ...(segmentCount !== undefined ? { segmentCount } : {}),
          ...(typeof input.durationSeconds === 'number' && input.durationSeconds > 0
            ? { audioRecordedSeconds: input.durationSeconds }
            : {})
        });
        if (refreshed) events?.emit('tasks:changed', { taskId });
      } catch {
        // best-effort task counter reconciliation
      }
    }
  } catch {
    // never fail transcription on task counter sync
  }
}

export interface ExtensionCaptureTranscriptionAuth {
  ok: boolean;
  provider: AsrProvider | null;
  binding?: CardAudioRetryBinding;
  error?: string;
  reason?: string;
}

/**
 * Audit #07 P0-01: extension auto-transcription must use the same task-local
 * ASR lock decision as a single-card retry whenever the capture carries (or
 * inherits) a task id. Unresolvable ownership fails closed and keeps audio.
 */
export function enforceExtensionCaptureAsrPrivacy(input: {
  cardId: string;
  taskIdHint?: string | null;
  service?: Pick<VideoDistillSourceService, 'resolveCardAsrProviderForRetry'> | null;
}): ExtensionCaptureTranscriptionAuth {
  const service = input.service === undefined ? videoDistillSourceService() : input.service;
  const taskIdHint = typeof input.taskIdHint === 'string' ? input.taskIdHint.trim() : '';
  if (!service || typeof service.resolveCardAsrProviderForRetry !== 'function') {
    if (taskIdHint) {
      return {
        ok: false,
        provider: 'local-whisper',
        error: '无法确认任务的本地 ASR 锁，已拒绝自动转写（原音频已保留）'
      };
    }
    return { ok: true, provider: null };
  }
  let resolution: ReturnType<
    NonNullable<VideoDistillSourceService['resolveCardAsrProviderForRetry']>
  >;
  try {
    resolution = service.resolveCardAsrProviderForRetry(
      input.cardId,
      taskIdHint ? { taskIdHint } : undefined
    );
  } catch (error) {
    return {
      ok: false,
      provider: 'local-whisper',
      error: `无法确认卡片 ASR 归属：${error instanceof Error ? error.message : String(error)}`
    };
  }
  const privacy = enforceLocalTaskAsrPrivacy({
    taskAsrProvider: resolution.provider ?? null,
    requestedProvider: null,
    allowRemoteOverride: false,
    ownership: resolution.ownership,
    lockOk: resolution.ok,
    lockError: resolution.error
  });
  if (!privacy.ok) {
    return {
      ok: false,
      provider: privacy.provider,
      ...(resolution.reason ? { reason: resolution.reason } : {}),
      error: privacy.error
    };
  }
  if (!resolution.binding) {
    return {
      ok: false,
      provider: privacy.provider,
      error: '无法绑定捕获音频版本，已拒绝自动转写（原音频已保留）'
    };
  }
  return { ok: true, provider: privacy.provider, binding: resolution.binding };
}

async function transcribeExtensionAudio(params: {
  day: string;
  cardId: string;
  audioRel: string;
  audioAbs: string;
  audioExt: string;
  title: string;
  url: string;
  anchorSeconds: number;
  audioWindowStart?: number | null;
  audioDurationSeconds?: number | null;
  rateSegments?: ExtensionRateSegment[];
  startedAtSeconds?: number;
  endedAtSeconds?: number;
  provider?: AsrProvider | null;
  binding?: CardAudioRetryBinding;
}): Promise<void> {
  const plugin = transcriberPlugin;
  if (!plugin) {
    storeCapabilities().setTranscriptStatus?.(
      params.day,
      params.cardId,
      'failed',
      '转写插件尚未就绪'
    );
    syncExtensionAudioChunkAfterTranscribe({
      cardId: params.cardId,
      status: 'failed',
      error: '转写插件尚未就绪'
    });
    toast('error', '扩展录音转写失败：转写插件尚未就绪（原音频已保留）');
    broadcastCardsForDay(params.day);
    return;
  }
  const started = performance.now();
  const storeCap = storeCapabilities();
  if (params.binding) {
    const bindingMatches =
      params.binding.cardId === params.cardId &&
      Boolean(params.binding.audioVersion) &&
      computeAudioFileVersion(params.audioAbs) === params.binding.audioVersion;
    if (!bindingMatches) {
      const error = '音频文件或归属绑定已变化，已拒绝自动转写（原音频已保留）';
      storeCap.setTranscriptStatus?.(params.day, params.cardId, 'failed', error);
      syncExtensionAudioChunkAfterTranscribe({
        cardId: params.cardId,
        status: 'failed',
        error
      });
      appendLog('extension-audio-transcribe-binding-changed', { cardId: params.cardId });
      toast('error', `扩展录音转写已拒绝：${error}`);
      broadcastCardsForDay(params.day);
      return;
    }
  }
  // Astra R1 P1-3: fence background extension ASR against concurrent manual retries.
  const transcribeGen = beginCardTranscribe(params.cardId);
  try {
    const wavRel = `audio/${params.day}/${params.cardId}.wav`;
    const wavAbs = store.resolveAsset(wavRel);
    const context: { course: string; provider?: AsrProvider } = {
      course: params.title || params.url
    };
    if (params.provider) context.provider = params.provider;
    const outcome = await plugin.service.transcribeAudioFile({
      audioPath: params.audioAbs,
      wavPath: wavAbs,
      extension: params.audioExt,
      context
    });
    if (!isCurrentCardTranscribe(params.cardId, transcribeGen)) {
      appendLog('extension-audio-transcribe-stale-ignored', { cardId: params.cardId });
      return;
    }
    if (!outcome.ok || outcome.segments.length === 0) {
      const statusError = outcome.error ?? '未识别到语音内容';
      storeCap.setTranscriptStatus?.(params.day, params.cardId, 'failed', statusError);
      syncExtensionAudioChunkAfterTranscribe({
        cardId: params.cardId,
        status: 'failed',
        error: statusError
      });
      appendLog('extension-audio-transcribe-skipped', {
        cardId: params.cardId,
        extension: params.audioExt,
        converted: outcome.converted,
        error: statusError
      });
      if (!outcome.ok) {
        toast('error', `扩展录音转写失败：${statusError}（原音频已保留）`);
      } else {
        toast('info', '扩展录音未识别到语音内容，原音频已保留');
      }
      broadcastCardsForDay(params.day);
      return;
    }
    const duration = outcome.durationSeconds;
    // E03: map wall-clock ASR seconds through the extension's rateSegments.
    const mapped = mapExtensionTranscriptTimeline(outcome.segments, {
      rateSegments: params.rateSegments,
      startedAtSeconds: params.startedAtSeconds,
      endedAtSeconds: params.endedAtSeconds
    });
    const fallbackWindowStart =
      typeof params.audioWindowStart === 'number'
        ? params.audioWindowStart
        : duration !== null
          ? Math.max(0, Math.round((params.anchorSeconds - duration) * 100) / 100)
          : null;
    const windowStart = mapped.audioWindowStart ?? fallbackWindowStart;
    // Astra R1 P1-2: preserve real wall-clock recording duration (never inflate
    // to 2x video span on the card's recorded audio duration).
    const recordedWallDuration =
      typeof duration === 'number' && duration > 0
        ? Math.round(duration * 100) / 100
        : typeof params.audioDurationSeconds === 'number' && params.audioDurationSeconds > 0
          ? params.audioDurationSeconds
          : mapped.audioDurationSeconds;
    // E08: never persist the absolute converted WAV path into the audio column.
    const convertedRel = storeCap.normalizeAudioRelPath?.(outcome.audioPathUsed ?? '');
    const storedAudioRel = outcome.converted
      ? (convertedRel ?? wavRel)
      : (convertedRel ?? params.audioRel);
    const existingCard = store.readCard(params.day, params.cardId);
    const preservedCaptions = existingCard?.captions ?? [];
    const asrSource = outcome.detail ?? transcriber.detail;
    // E07: keep the original caption array intact and record both sources.
    const transcriptSource =
      preservedCaptions.length > 0
        ? `asr: ${asrSource}（原字幕保留 ${preservedCaptions.length} 条）`
        : asrSource;
    if (!isCurrentCardTranscribe(params.cardId, transcribeGen)) return;
    store.setTranscript(params.day, params.cardId, mapped.segments, storedAudioRel, {
      audioWindowStart: windowStart,
      audioDurationSeconds: recordedWallDuration,
      transcriptSource,
      transcriptTimeBase: mapped.transcriptTimeBase
    });
    storeCap.setTranscriptStatus?.(params.day, params.cardId, 'ok', null);
    syncExtensionAudioChunkAfterTranscribe({
      cardId: params.cardId,
      status: 'ok',
      segments: mapped.segments,
      durationSeconds: recordedWallDuration
    });
    appendLog('extension-audio-transcribed', {
      cardId: params.cardId,
      extension: params.audioExt,
      converted: outcome.converted,
      segments: mapped.segments.length,
      engine: outcome.engine,
      durationSeconds: duration,
      audioRel: storedAudioRel,
      transcriptTimeBase: mapped.transcriptTimeBase,
      timeEstimated: mapped.timeEstimated,
      elapsedMs: Math.round((performance.now() - started) * 10) / 10
    });
    broadcastCardsForDay(params.day);
  } catch (error) {
    if (!isCurrentCardTranscribe(params.cardId, transcribeGen)) return;
    const message = error instanceof Error ? error.message : String(error);
    storeCapabilities().setTranscriptStatus?.(params.day, params.cardId, 'failed', message);
    syncExtensionAudioChunkAfterTranscribe({
      cardId: params.cardId,
      status: 'failed',
      error: message
    });
    appendLog('extension-audio-transcribe-error', {
      cardId: params.cardId,
      message
    });
    toast('error', `扩展录音转写失败：${message}（原音频已保留）`);
    broadcastCardsForDay(params.day);
  }
}

/** A15: user-facing refusal when the card has no usable saved audio file. */
export const CARD_AUDIO_RETRY_MISSING_ERROR = '该卡片没有保存原始音频文件，无法重试转写';
/** Audit #07 P0-01: authorization was bound to a different/changed audio file. */
export const CARD_AUDIO_RETRY_CHANGED_ERROR = '音频文件或归属绑定已变化，请重新发起转写';

export interface CardRetryTranscribeStore {
  readonly root: string;
  findCardDay?(cardId: string): string | null;
  readCard(day: string, id: string): CardRecord | null;
  readCardWithMeta?(cardId: string): CardWithMeta | null;
  resolveAsset(relativePath: string): string;
  normalizeAudioRelPath?(rawPath: string): string | null;
  setTranscript(
    day: string,
    id: string,
    transcript: TranscriptSegment[],
    audioRelativePath: string | null,
    meta?: TranscriptMetaInput
  ): unknown;
  setTranscriptStatus?(
    day: string,
    id: string,
    status: 'ok' | 'pending' | 'failed',
    error?: string | null
  ): void;
}

export interface CardRetryTranscribeDeps {
  store: CardRetryTranscribeStore;
  transcriber: Pick<Transcriber, 'transcribe'>;
  /** ffmpeg-backed converter used when the persisted audio is webm/ogg/m4a/mp3. */
  transcribeAudioFile?: TranscriberPluginService['transcribeAudioFile'];
  /**
   * Astra #02-07: ASR engine locked by the owning distill task. Passed through
   * to the transcriber so a local-locked task can never fall through to the
   * global remote default on a single-card retry.
   */
  provider?: AsrProvider | null;
  /**
   * Audit #07 P0-01: single-read snapshot + authorization binding from
   * resolveCardAsrProviderForRetry(). When present the card is NOT read again;
   * the requested canonical audio is re-verified against this version first.
   */
  binding?: CardAudioRetryBinding;
  /** Called after card status changes so Notes and DistillQueue refresh live. */
  onCardChanged?: (day: string) => void;
  /** Called after card transcript ok/failed commits so task audio chunks stay synced (Astra R2 P1-3). */
  onTranscriptUpdated?: (info: {
    cardId: string;
    status: 'ok' | 'failed';
    segments?: TranscriptSegment[];
    error?: string | null;
  }) => void;
}

/**
 * A15: resolves a persisted card audio path strictly inside the study store
 * root. Absolute paths outside the root, `..` traversal and symlinks that
 * escape the root are all rejected (returns null).
 */
export function resolveCardAudioFile(
  storeRoot: string,
  rawPath: string,
  normalize?: (rawPath: string) => string | null
): string | null {
  const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!trimmed) return null;
  const root = path.resolve(storeRoot);
  let relative: string | null = null;
  if (typeof normalize === 'function') {
    relative = normalize(trimmed);
  } else if (path.isAbsolute(trimmed)) {
    const rel = path.relative(root, path.resolve(trimmed));
    relative =
      rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : null;
  } else {
    relative = trimmed.replace(/\\/g, '/');
  }
  if (!relative) return null;
  const absolute = path.resolve(root, relative);
  const lexical = path.relative(root, absolute);
  if (!lexical || lexical.startsWith('..') || path.isAbsolute(lexical)) return null;
  try {
    // Symlink-aware containment: only accept files whose real path stays inside the root.
    const realRoot = fs.realpathSync(root);
    const real = fs.realpathSync(absolute);
    const realRelative = path.relative(realRoot, real);
    if (!realRelative || realRelative.startsWith('..') || path.isAbsolute(realRelative)) {
      return null;
    }
  } catch {
    // Missing file: the caller reports it as "no saved audio".
  }
  return absolute;
}

function isRegularFile(absPath: string): boolean {
  try {
    return fs.statSync(absPath).isFile();
  } catch {
    return false;
  }
}

/** A13: materializes non-enumerable segment flags into plain persisted records. */
function materializeTranscriptSegments(
  segments: ReadonlyArray<TranscriptSegment>
): TranscriptSegment[] {
  return segments
    .filter(
      (segment) => Boolean(segment) && typeof segment.text === 'string' && segment.text.trim()
    )
    .map((segment) => ({
      time: Math.max(0, Math.round(Number(segment.time) || 0)),
      text: segment.text,
      ...(typeof segment.segmentId === 'string' && segment.segmentId
        ? { segmentId: segment.segmentId }
        : {}),
      ...(segment.timeEstimated === true ? { timeEstimated: true } : {})
    }));
}

/**
 * A15: re-runs the configured transcriber on the card's persisted audio file
 * and updates the transcript + transcript status. Refuses missing or escaped
 * audio paths without touching the existing transcript.
 */
export async function retryCardTranscribe(
  deps: CardRetryTranscribeDeps,
  rawCardId: string
): Promise<CardRetryTranscribeResult> {
  const cardId = typeof rawCardId === 'string' ? rawCardId.trim() : '';
  if (!cardId) return { ok: false, cardId: '', segments: 0, error: '缺少卡片 ID' };

  let day = '';
  const normalize = deps.store.normalizeAudioRelPath
    ? deps.store.normalizeAudioRelPath.bind(deps.store)
    : undefined;
  let rawAudio = '';
  let courseLabel = '';
  let resolvedAudioAbs: string | null = null;
  if (deps.binding) {
    if (deps.binding.cardId !== cardId) {
      return {
        ok: false,
        cardId,
        segments: 0,
        error: '卡片音频绑定与请求不一致，请重新发起转写'
      };
    }
    day = deps.binding.day;
    rawAudio = deps.binding.canonicalAudioPath;
    courseLabel = deps.binding.course || deps.binding.courseUrl || '';
    if (!day || !rawAudio) {
      return { ok: false, cardId, segments: 0, error: CARD_AUDIO_RETRY_MISSING_ERROR };
    }
    resolvedAudioAbs = resolveCardAudioFile(deps.store.root, rawAudio, normalize);
    if (!resolvedAudioAbs || !isRegularFile(resolvedAudioAbs)) {
      return { ok: false, cardId, segments: 0, error: CARD_AUDIO_RETRY_MISSING_ERROR };
    }
    // Audit #07 P0-01: verify the actual bytes at the bound canonical path
    // still match the version authorized from the single card read.
    const currentVersion = computeAudioFileVersion(resolvedAudioAbs);
    if (
      !deps.binding.audioVersion ||
      !currentVersion ||
      currentVersion !== deps.binding.audioVersion
    ) {
      return { ok: false, cardId, segments: 0, error: CARD_AUDIO_RETRY_CHANGED_ERROR };
    }
  } else {
    let card: CardRecord | null = null;
    try {
      if (typeof deps.store.findCardDay === 'function') {
        day = deps.store.findCardDay(cardId) ?? '';
      }
      if (day) card = deps.store.readCard(day, cardId);
      if (!card && typeof deps.store.readCardWithMeta === 'function') {
        const withMeta = deps.store.readCardWithMeta(cardId);
        if (withMeta) {
          card = withMeta;
          day = withMeta.day;
        }
      }
    } catch (error) {
      return {
        ok: false,
        cardId,
        segments: 0,
        error: `读取卡片失败：${error instanceof Error ? error.message : String(error)}`
      };
    }
    if (!card || !day) {
      return { ok: false, cardId, segments: 0, error: '卡片不存在或已删除' };
    }
    rawAudio = typeof card.audio === 'string' ? card.audio.trim() : '';
    if (!rawAudio) {
      return { ok: false, cardId, segments: 0, error: CARD_AUDIO_RETRY_MISSING_ERROR };
    }
    resolvedAudioAbs = resolveCardAudioFile(deps.store.root, rawAudio, normalize);
    if (!resolvedAudioAbs || !isRegularFile(resolvedAudioAbs)) {
      return { ok: false, cardId, segments: 0, error: CARD_AUDIO_RETRY_MISSING_ERROR };
    }
    courseLabel = card.course || card.courseUrl || '';
  }
  const audioAbs = resolvedAudioAbs;
  if (!audioAbs) {
    return { ok: false, cardId, segments: 0, error: CARD_AUDIO_RETRY_MISSING_ERROR };
  }
  const audioRel = path.relative(path.resolve(deps.store.root), audioAbs).split(path.sep).join('/');

  const transcribeGen = beginCardTranscribe(cardId);
  try {
    deps.store.setTranscriptStatus?.(day, cardId, 'pending', null);
  } catch {
    // Status updates are best-effort diagnostics.
  }
  deps.onCardChanged?.(day);

  const extension = path.extname(audioAbs).replace(/^\./, '').toLowerCase() || 'wav';
  const context: { course: string; provider?: AsrProvider } = {
    course: courseLabel
  };
  if (deps.provider) context.provider = deps.provider;
  let segments: TranscriptSegment[] = [];
  let storedAudioRel = audioRel;
  let failure = '';
  try {
    if (extension !== 'wav' && typeof deps.transcribeAudioFile === 'function') {
      const wavRel = `audio/${day}/${cardId}.wav`;
      const outcome = await deps.transcribeAudioFile({
        audioPath: audioAbs,
        wavPath: deps.store.resolveAsset(wavRel),
        extension,
        context
      });
      if (!outcome.ok) {
        failure = outcome.error ?? '转写失败';
      } else if (outcome.segments.length === 0) {
        failure = '未识别到语音内容';
      } else {
        segments = materializeTranscriptSegments(outcome.segments);
        const convertedRel = outcome.audioPathUsed
          ? deps.store.normalizeAudioRelPath?.(outcome.audioPathUsed)
          : null;
        if (convertedRel) storedAudioRel = convertedRel;
      }
    } else {
      const result = await deps.transcriber.transcribe(audioAbs, context);
      if (!result.ok) {
        failure = result.error || '转写失败';
      } else if (result.segments.length === 0) {
        failure = '未识别到语音内容';
      } else {
        segments = materializeTranscriptSegments(result.segments);
      }
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }

  if (!isCurrentCardTranscribe(cardId, transcribeGen)) {
    return {
      ok: false,
      cardId,
      segments: 0,
      error: '已有更新的转写任务接管该音频，已忽略过期结果'
    };
  }

  if (failure || segments.length === 0) {
    const message = failure || '未识别到语音内容';
    try {
      deps.store.setTranscriptStatus?.(day, cardId, 'failed', message);
    } catch {
      // best effort
    }
    deps.onTranscriptUpdated?.({
      cardId,
      status: 'failed',
      segments: [],
      error: message
    });
    deps.onCardChanged?.(day);
    return { ok: false, cardId, segments: 0, transcriptStatus: 'failed', error: message };
  }

  try {
    deps.store.setTranscript(day, cardId, segments, storedAudioRel);
    deps.store.setTranscriptStatus?.(day, cardId, 'ok', null);
  } catch (error) {
    const message = `保存转写结果失败：${error instanceof Error ? error.message : String(error)}`;
    try {
      deps.store.setTranscriptStatus?.(day, cardId, 'failed', message);
    } catch {
      // best effort
    }
    deps.onTranscriptUpdated?.({
      cardId,
      status: 'failed',
      segments: [],
      error: message
    });
    deps.onCardChanged?.(day);
    return { ok: false, cardId, segments: 0, transcriptStatus: 'failed', error: message };
  }
  deps.onTranscriptUpdated?.({
    cardId,
    status: 'ok',
    segments,
    error: null
  });
  deps.onCardChanged?.(day);
  return { ok: true, cardId, segments: segments.length, transcriptStatus: 'ok' };
}

export const MAX_IPC_IMAGE_BYTES = 10 * 1024 * 1024;

type InlineImageMime = 'image/png' | 'image/jpeg' | 'image/webp';

const MAX_IPC_IMAGE_DIMENSION = 16_384;
const MAX_IPC_IMAGE_PIXELS = 40_000_000;

function hasValidWebpBitstreamChunk(
  buffer: Buffer,
  startOffset: number,
  endOffset: number
): boolean {
  let cursor = startOffset;
  while (cursor + 8 <= endOffset) {
    const tag = buffer.toString('ascii', cursor, cursor + 4);
    const size = buffer.readUInt32LE(cursor + 4);
    const payloadStart = cursor + 8;
    const payloadEnd = payloadStart + size;
    if (size === 0 || payloadEnd > endOffset) return false;
    if (tag === 'VP8 ') {
      // Strictly > 10 bytes: 10-byte frame header plus real compressed pixel data.
      if (size > 10 && payloadStart + 10 <= endOffset) {
        if (
          buffer[payloadStart + 3] === 0x9d &&
          buffer[payloadStart + 4] === 0x01 &&
          buffer[payloadStart + 5] === 0x2a
        ) {
          const w = buffer.readUInt16LE(payloadStart + 6) & 0x3fff;
          const h = buffer.readUInt16LE(payloadStart + 8) & 0x3fff;
          if (w > 0 && h > 0) return true;
        }
      }
      return false;
    }
    if (tag === 'VP8L') {
      // Strictly > 5 bytes: 1-byte signature + 4-byte dimension header plus real pixel bitstream.
      if (size > 5 && payloadStart + 5 <= endOffset && buffer[payloadStart] === 0x2f) {
        const bits = buffer.readUInt32LE(payloadStart + 1);
        const w = 1 + (bits & 0x3fff);
        const h = 1 + ((bits >> 14) & 0x3fff);
        if (w > 0 && h > 0) return true;
      }
      return false;
    }
    if (tag === 'ANMF') {
      // Animated WebP frame: 16-byte ANMF header followed by nested image chunks.
      if (size > 16 && hasValidWebpBitstreamChunk(buffer, payloadStart + 16, payloadEnd)) {
        return true;
      }
    }
    // RIFF chunks are padded to an even byte boundary.
    cursor = payloadEnd + (size & 1);
  }
  return false;
}

function webpPixelSize(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 25) return null;
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP') {
    return null;
  }
  const riffSize = buffer.readUInt32LE(4);
  if (riffSize < 12 || riffSize + 8 > buffer.length + 1) return null;
  const riffEnd = Math.min(buffer.length, riffSize + 8);
  const chunk = buffer.toString('ascii', 12, 16);
  const chunkSize = buffer.readUInt32LE(16);
  if (chunkSize < 5 || 20 + chunkSize > riffEnd + 1) return null;
  if (chunk === 'VP8X') {
    if (buffer.length < 30 || chunkSize < 10) return null;
    const width = 1 + (buffer[24]! | (buffer[25]! << 8) | (buffer[26]! << 16));
    const height = 1 + (buffer[27]! | (buffer[28]! << 8) | (buffer[29]! << 16));
    if (width <= 0 || height <= 0) return null;
    // Astra R2 P1-6: a VP8X header alone contains zero pixel data; require at
    // least one valid VP8/VP8L/ANMF image bitstream chunk inside the container.
    const nextChunkOffset = 20 + chunkSize + (chunkSize & 1);
    if (!hasValidWebpBitstreamChunk(buffer, nextChunkOffset, riffEnd)) return null;
    return { width, height };
  }
  if (chunk === 'VP8 ') {
    if (buffer.length <= 30 || chunkSize <= 10) return null;
    // Keyframe start code 0x9d 0x01 0x2a at offset 23..25
    if (buffer[23] !== 0x9d || buffer[24] !== 0x01 || buffer[25] !== 0x2a) return null;
    const width = buffer.readUInt16LE(26) & 0x3fff;
    const height = buffer.readUInt16LE(28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === 'VP8L') {
    if (buffer.length <= 25 || chunkSize <= 5 || buffer[20] !== 0x2f) return null;
    const bits = buffer.readUInt32LE(21);
    const width = 1 + (bits & 0x3fff);
    const height = 1 + ((bits >> 14) & 0x3fff);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

/**
 * Astra R3 P1-6: bounded pixel-level WebP verification after header/dimension
 * pre-check. Uses Chromium's in-process `nativeImage.createFromBuffer` inside
 * Electron, or a bounded `ffmpeg` / `dwebp` stdin decode in Node/CLI runtimes
 * so header-only VP8X/VP8L containers with zero decodable pixels are rejected.
 */
function verifyDecodableWebpPixels(
  buffer: Buffer
): { ok: true; width?: number; height?: number } | { ok: false; error: string } {
  if (process.versions.electron) {
    try {
      // Dynamic require keeps Vitest `vi.mock('electron')` tests without nativeImage intact.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const electronMod = require('electron') as {
        nativeImage?: { createFromBuffer?: (buf: Buffer) => NativeImage };
      };
      if (typeof electronMod?.nativeImage?.createFromBuffer === 'function') {
        const img = electronMod.nativeImage.createFromBuffer(buffer);
        if (!img || img.isEmpty()) {
          return { ok: false, error: 'WebP 图片内容损坏或缺少有效像素数据，无法解码' };
        }
        const size = img.getSize();
        if (!size || size.width <= 0 || size.height <= 0) {
          return { ok: false, error: 'WebP 图片解码尺寸无效' };
        }
        return { ok: true, width: size.width, height: size.height };
      }
    } catch {
      return { ok: false, error: 'WebP 图片解码失败' };
    }
  }
  const ffmpegBin = resolveMediaBinary('ffmpeg', { resourcesDir: RESOURCES_DIR });
  if (ffmpegBin) {
    const ff = spawnSync(
      ffmpegBin,
      [
        '-v',
        'error',
        '-max_pixels',
        String(MAX_IPC_IMAGE_PIXELS),
        '-f',
        'webp_pipe',
        '-i',
        'pipe:0',
        '-frames:v',
        '1',
        '-f',
        'null',
        '-'
      ],
      {
        input: buffer,
        timeout: 3_000,
        maxBuffer: 64 * 1024,
        windowsHide: true
      }
    );
    if (!ff.error) {
      if (ff.status === 0) return { ok: true };
      return { ok: false, error: 'WebP 图片内容损坏或缺少有效像素数据，无法解码' };
    }
  }
  const dw = spawnSync('dwebp', ['-quiet', '-o', '/dev/null', '--', '-'], {
    input: buffer,
    timeout: 3_000,
    maxBuffer: 64 * 1024,
    windowsHide: true
  });
  if (!dw.error) {
    if (dw.status === 0) return { ok: true };
    return { ok: false, error: 'WebP 图片内容损坏或缺少有效像素数据，无法解码' };
  }
  return { ok: false, error: 'WebP 解码器不可用，无法验证图片像素完整性' };
}

function validateAndDecodeInlineImage(
  buffer: Buffer,
  expected: 'png' | 'jpg' | 'webp'
): { ok: true; width: number; height: number } | { ok: false; error: string } {
  const isPngMagic =
    buffer.length >= 24 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a;
  const isJpegMagic =
    buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isWebpMagic =
    buffer.length >= 16 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP';

  if (expected === 'png') {
    if (!isPngMagic) return { ok: false, error: '图片内容与声明的 PNG 格式不匹配或已损坏' };
    const headerSize = pngPixelSize(buffer);
    if (!headerSize || headerSize.width <= 0 || headerSize.height <= 0) {
      return { ok: false, error: 'PNG 图片头损坏，无法解析尺寸' };
    }
    if (
      headerSize.width > MAX_IPC_IMAGE_DIMENSION ||
      headerSize.height > MAX_IPC_IMAGE_DIMENSION ||
      headerSize.width * headerSize.height > MAX_IPC_IMAGE_PIXELS
    ) {
      return { ok: false, error: 'PNG 图片分辨率超出安全上限' };
    }
    try {
      const decoded = PNG.sync.read(buffer);
      if (!decoded || decoded.width <= 0 || decoded.height <= 0) {
        return { ok: false, error: 'PNG 图片解码失败' };
      }
      return { ok: true, width: decoded.width, height: decoded.height };
    } catch {
      return { ok: false, error: 'PNG 图片内容损坏，无法解码' };
    }
  }

  if (expected === 'jpg') {
    if (!isJpegMagic) return { ok: false, error: '图片内容与声明的 JPEG 格式不匹配或已损坏' };
    try {
      const decoded = jpeg.decode(buffer, { useTArray: true, maxMemoryUsageInMB: 256 });
      if (!decoded || decoded.width <= 0 || decoded.height <= 0) {
        return { ok: false, error: 'JPEG 图片解码失败' };
      }
      if (
        decoded.width > MAX_IPC_IMAGE_DIMENSION ||
        decoded.height > MAX_IPC_IMAGE_DIMENSION ||
        decoded.width * decoded.height > MAX_IPC_IMAGE_PIXELS
      ) {
        return { ok: false, error: 'JPEG 图片分辨率超出安全上限' };
      }
      return { ok: true, width: decoded.width, height: decoded.height };
    } catch {
      return { ok: false, error: 'JPEG 图片内容损坏，无法解码' };
    }
  }

  if (!isWebpMagic) return { ok: false, error: '图片内容与声明的 WebP 格式不匹配或已损坏' };
  const webpSize = webpPixelSize(buffer);
  if (!webpSize) return { ok: false, error: 'WebP 图片头损坏，无法解析尺寸' };
  if (
    webpSize.width > MAX_IPC_IMAGE_DIMENSION ||
    webpSize.height > MAX_IPC_IMAGE_DIMENSION ||
    webpSize.width * webpSize.height > MAX_IPC_IMAGE_PIXELS
  ) {
    return { ok: false, error: 'WebP 图片分辨率超出安全上限' };
  }
  const decodedWebp = verifyDecodableWebpPixels(buffer);
  if (!decodedWebp.ok) return decodedWebp;
  const finalW = decodedWebp.width ?? webpSize.width;
  const finalH = decodedWebp.height ?? webpSize.height;
  if (
    finalW <= 0 ||
    finalH <= 0 ||
    finalW > MAX_IPC_IMAGE_DIMENSION ||
    finalH > MAX_IPC_IMAGE_DIMENSION ||
    finalW * finalH > MAX_IPC_IMAGE_PIXELS
  ) {
    return { ok: false, error: 'WebP 图片分辨率超出安全上限' };
  }
  return { ok: true, width: finalW, height: finalH };
}

export function parseInlineImageDataUrl(
  raw: unknown,
  maxBytes = MAX_IPC_IMAGE_BYTES
):
  | {
      ok: true;
      buffer: Buffer;
      extension: 'png' | 'jpg' | 'webp';
      mime: InlineImageMime;
      width: number;
      height: number;
    }
  | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: '图片 dataUrl 不能为空' };
  }
  // Astra R1/R2 P1-6: cap raw string length BEFORE `.trim()`, regex, or decoding.
  const maxRawChars = Math.ceil(maxBytes / 3) * 4 + 512;
  if (raw.length > maxRawChars) {
    return { ok: false, error: `图片大小不能超过 ${Math.floor(maxBytes / (1024 * 1024))} MiB` };
  }
  const text = raw.trim();
  if (!text) {
    return { ok: false, error: '图片 dataUrl 不能为空' };
  }
  const match = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([\s\S]*)$/i.exec(text);
  if (!match || !match[1] || match[2] === undefined) {
    return {
      ok: false,
      error: '仅支持 PNG、JPEG 或 WebP 格式的 base64 图片（data:image/png|jpeg|webp;base64,...）'
    };
  }
  const mimeRaw = match[1].toLowerCase();
  const mime: InlineImageMime =
    mimeRaw === 'image/jpg' ? 'image/jpeg' : (mimeRaw as InlineImageMime);
  const extension = mime === 'image/png' ? 'png' : mime === 'image/jpeg' ? 'jpg' : 'webp';
  const base64 = match[2].replace(/\s+/g, '');
  if (!base64 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64) || base64.length % 4 === 1) {
    return { ok: false, error: '图片 base64 编码不合法' };
  }
  if (base64.length > Math.ceil(maxBytes / 3) * 4 + 4) {
    return { ok: false, error: `图片大小不能超过 ${Math.floor(maxBytes / (1024 * 1024))} MiB` };
  }
  let buffer: Buffer;
  try {
    buffer = Buffer.from(base64, 'base64');
  } catch {
    return { ok: false, error: '图片 base64 解码失败' };
  }
  if (!buffer || buffer.length === 0) {
    return { ok: false, error: '图片内容为空' };
  }
  if (buffer.length > maxBytes) {
    return { ok: false, error: `图片大小不能超过 ${Math.floor(maxBytes / (1024 * 1024))} MiB` };
  }
  const verified = validateAndDecodeInlineImage(buffer, extension);
  if (!verified.ok) return verified;
  return {
    ok: true,
    buffer,
    extension,
    mime,
    width: verified.width,
    height: verified.height
  };
}

export function parseInlineImageFilePath(
  raw: unknown,
  maxBytes = MAX_IPC_IMAGE_BYTES
):
  | {
      ok: true;
      buffer: Buffer;
      extension: 'png' | 'jpg' | 'webp';
      mime: InlineImageMime;
      width: number;
      height: number;
    }
  | { ok: false; error: string } {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: '图片文件路径为空' };
  }
  const text = raw.trim();
  let filePath = text;
  if (/^file:\/\//i.test(text)) {
    try {
      filePath = fileURLToPath(text);
    } catch {
      return { ok: false, error: '图片 file:// 地址不合法' };
    }
  }
  const ext = path.extname(filePath).toLowerCase();
  const mimeByExt: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp'
  };
  const mime = mimeByExt[ext];
  if (!mime) {
    return { ok: false, error: '仅支持 PNG、JPG 或 WebP 图片文件' };
  }
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return { ok: false, error: '图片路径不是文件' };
    if (stat.size <= 0 || stat.size > maxBytes) {
      return { ok: false, error: `图片大小不能超过 ${Math.floor(maxBytes / (1024 * 1024))} MiB` };
    }
    const fd = fs.openSync(filePath, 'r');
    let buffer: Buffer;
    try {
      buffer = Buffer.allocUnsafe(stat.size);
      let readTotal = 0;
      while (readTotal < stat.size) {
        const n = fs.readSync(fd, buffer, readTotal, stat.size - readTotal, readTotal);
        if (n <= 0) break;
        readTotal += n;
      }
      buffer = buffer.subarray(0, readTotal);
    } finally {
      fs.closeSync(fd);
    }
    const dataUrl = `data:${mime};base64,${buffer.toString('base64')}`;
    return parseInlineImageDataUrl(dataUrl, maxBytes);
  } catch {
    return { ok: false, error: '无法读取该图片文件（文件不存在或无权限）' };
  }
}

export function imageDimensionsForBuffer(
  buffer: Buffer,
  extension: string
): { width: number; height: number } {
  const png = pngPixelSize(buffer);
  if (png && png.width > 0 && png.height > 0) return png;
  if ((extension === 'jpg' || extension === 'jpeg') && buffer.length >= 4) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = buffer[offset + 1] ?? -1;
      if (marker === 0xff) {
        offset += 1;
        continue;
      }
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      const length = buffer.readUInt16BE(offset + 2);
      if (length < 2) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        const height = buffer.readUInt16BE(offset + 5);
        const width = buffer.readUInt16BE(offset + 7);
        if (width > 0 && height > 0) return { width, height };
      }
      offset += 2 + length;
    }
  }
  return { width: 1280, height: 720 };
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export interface TaskFrameAddDeps {
  frameFeedback?: FrameFeedbackStore;
  store: StudyStore;
  tasks: Pick<TaskStore, 'getTask' | 'updateTask'>;
  emit?: (
    event: 'cards:changed' | 'tasks:changed',
    payload: { day?: string; taskId?: string }
  ) => void;
  now?: () => Date;
}

export function handleTasksAddFrame(deps: TaskFrameAddDeps, raw: unknown): AddTaskFrameResult {
  const record =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const taskId = typeof record.taskId === 'string' ? record.taskId.trim() : '';
  if (!taskId) return { ok: false, error: '缺少任务 ID' };
  const input: AddTaskFrameInput = {
    taskId,
    dataUrl: typeof record.dataUrl === 'string' ? record.dataUrl : '',
    ...(record.anchorSeconds !== undefined
      ? { anchorSeconds: record.anchorSeconds as number | null }
      : {}),
    ...(typeof record.note === 'string' ? { note: record.note } : {})
  };
  let task: DistillTask | null = null;
  try {
    task = deps.tasks.getTask(taskId);
  } catch (error) {
    return {
      ok: false,
      error: `读取任务失败：${error instanceof Error ? error.message : String(error)}`
    };
  }
  if (!task) return { ok: false, error: `任务不存在：${taskId}` };
  if (task.status === 'cancelled') {
    return { ok: false, error: '任务已取消，无法追加画面' };
  }
  const leaseBlock = guardTaskMaterialMutationWhileLeased(taskId);
  if (leaseBlock) return { ok: false, error: leaseBlock };
  if (
    input.anchorSeconds !== undefined &&
    input.anchorSeconds !== null &&
    !isFiniteNonNegative(input.anchorSeconds)
  ) {
    return { ok: false, error: 'anchorSeconds 必须是不小于 0 的有限数字' };
  }
  const parsed = parseInlineImageDataUrl(input.dataUrl);
  if (!parsed.ok) return { ok: false, error: parsed.error };

  try {
    const now = deps.now ? deps.now() : nowDate();
    const day = task.day || captureDay || dayKey(now);
    const anchorSeconds = isFiniteNonNegative(input.anchorSeconds) ? input.anchorSeconds : 0;
    const id = cardIdFor(now, crypto.randomBytes(3).toString('hex'));
    const saved = deps.store.saveCard({
      id,
      day,
      created: formatLocalIso(now),
      source: 'webview',
      track: task.kind === 'web_distill' || task.kind === 'local_video' ? 'distill' : 'manual',
      course: task.course || task.title || '手动补帧',
      courseUrl: task.sourceUrl || '',
      anchorSeconds,
      imageExtension: parsed.extension,
      note: typeof input.note === 'string' ? input.note.slice(0, 2000) : '',
      captureSource: 'manual-add-frame',
      taskId: task.id,
      width: parsed.width,
      height: parsed.height,
      png: parsed.buffer
    });
    const nextMemberIds = Array.from(new Set([...(task.cardIds ?? []), saved.card.id]));
    const visualCount = countTaskVisualCards(
      deps.store,
      deps.tasks as Pick<TaskStore, 'getTask' | 'listTasks' | 'updateTask'>,
      task.id,
      day,
      (task.frameCount ?? 0) + 1
    );
    const updated = deps.tasks.updateTask({
      id: task.id,
      frameCount: visualCount,
      ...(Array.isArray(task.cardIds) ? { cardIds: nextMemberIds } : {})
    });
    const totalFrames = updated?.frameCount ?? visualCount;
    deps.frameFeedback?.recordManualCapture(saved, id, () => ({ task: updated ?? task }));
    try {
      deps.emit?.('cards:changed', { day });
      deps.emit?.('tasks:changed', { taskId: task.id });
    } catch {
      // event notifications are best-effort
    }
    return { ok: true, cardId: saved.card.id, totalFrames };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function countTaskVisualCards(
  store: StudyStore,
  tasks: Pick<TaskStore, 'getTask' | 'listTasks' | 'updateTask'>,
  taskId: string,
  day: string,
  fallback: number
): number {
  try {
    const task = tasks.getTask(taskId);
    if (!task) return fallback;
    // Astra R1 P1-10: count ownership-verified cards across ALL days (matching
    // inspectTaskMaterials) so cross-midnight recordings do not undercount frames.
    const baseDayCards = store.listDay(task.day || day);
    const allTaskDayCards = dayCardsForTask({ store }, task, baseDayCards);
    return resolveTaskCards(task, allTaskDayCards).filter(
      (card) => card.audioOnly !== true && card.hasImage !== false && Boolean(card.image)
    ).length;
  } catch {
    return fallback;
  }
}

export interface CardByIdDeps {
  store: Pick<StudyStore, 'getCardById' | 'readCardWithMeta'>;
}

export function handleCardGetById(deps: CardByIdDeps, rawCardId: unknown): CardDto | null {
  const cardId = typeof rawCardId === 'string' ? rawCardId.trim() : '';
  if (!cardId) return null;
  try {
    const card =
      typeof deps.store.getCardById === 'function'
        ? deps.store.getCardById(cardId)
        : deps.store.readCardWithMeta(cardId);
    return card ? toDto(card) : null;
  } catch {
    return null;
  }
}

export interface InsertInlineImageDeps {
  store: StudyStore;
  getDefaultDay?: () => string;
  getPlayback?: () => { found?: boolean; currentTime?: number; duration?: number | null };
  getCourseState?: () => { url?: string; title?: string };
  emit?: (
    event: 'cards:changed' | 'tasks:changed',
    payload: { day?: string; taskId?: string }
  ) => void;
  now?: () => Date;
}

export function handleCardInsertInlineImage(
  deps: InsertInlineImageDeps,
  raw: unknown
): InsertInlineImageCardResult {
  const record =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const input: InsertInlineImageCardInput = {
    dataUrl: typeof record.dataUrl === 'string' ? record.dataUrl : '',
    ...(typeof record.filePath === 'string' ? { filePath: record.filePath } : {}),
    ...(typeof record.courseUrl === 'string' ? { courseUrl: record.courseUrl } : {}),
    ...(typeof record.courseTitle === 'string' ? { courseTitle: record.courseTitle } : {}),
    ...(record.anchorSeconds !== undefined
      ? { anchorSeconds: record.anchorSeconds as number | null }
      : {}),
    ...(typeof record.note === 'string' ? { note: record.note } : {})
  };
  if (
    input.anchorSeconds !== undefined &&
    input.anchorSeconds !== null &&
    !isFiniteNonNegative(input.anchorSeconds)
  ) {
    return { ok: false, error: 'anchorSeconds 必须是不小于 0 的有限数字' };
  }
  const parsed = input.dataUrl
    ? parseInlineImageDataUrl(input.dataUrl)
    : parseInlineImageFilePath(input.filePath);
  if (!parsed.ok) return { ok: false, error: parsed.error };

  try {
    const now = deps.now ? deps.now() : nowDate();
    const day = deps.getDefaultDay?.() || captureDay || dayKey(now);
    const courseState = deps.getCourseState?.() ?? { url: courseStateUrlSafe(), title: '' };
    const playback = deps.getPlayback?.();
    const courseUrl =
      input.courseUrl !== undefined && input.courseUrl.trim()
        ? input.courseUrl.trim()
        : (courseState.url || '').trim();
    const courseTitle =
      input.courseTitle !== undefined && input.courseTitle.trim()
        ? cleanTitle(input.courseTitle)
        : courseState.title
          ? cleanTitle(courseState.title)
          : courseUrl
            ? cleanTitle(courseUrl)
            : '笔记插图';
    const anchorSeconds = isFiniteNonNegative(input.anchorSeconds)
      ? input.anchorSeconds
      : playback &&
          playback.found &&
          typeof playback.currentTime === 'number' &&
          Number.isFinite(playback.currentTime)
        ? Math.max(0, playback.currentTime)
        : 0;
    const durationSeconds =
      playback &&
      typeof playback.duration === 'number' &&
      Number.isFinite(playback.duration) &&
      playback.duration > 0
        ? playback.duration
        : null;
    const id = cardIdFor(now, crypto.randomBytes(3).toString('hex'));
    const saved = deps.store.saveCard({
      id,
      day,
      created: formatLocalIso(now),
      source: 'webview',
      track: 'manual',
      course: courseTitle,
      courseUrl,
      anchorSeconds,
      imageExtension: parsed.extension,
      note: typeof input.note === 'string' ? input.note.slice(0, 4000) : '',
      captureSource: 'inline-image',
      durationSeconds,
      width: parsed.width,
      height: parsed.height,
      png: parsed.buffer
    });
    try {
      deps.emit?.('cards:changed', { day });
    } catch {
      // event notifications are best-effort
    }
    return { ok: true, card: toDto(saved.card) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function courseStateUrlSafe(): string {
  try {
    return courseState.url || '';
  } catch {
    return '';
  }
}

export interface ExtensionCaptureDeps {
  store: StudyStore;
  taskStore: Pick<TaskStore, 'getTask'>;
  frameFeedback: Pick<FrameFeedbackStore, 'recordManualCapture'> | null;
  now: () => Date;
  refreshDayIfNeeded: () => void;
  getCaptureDay: () => string;
  getSelectedDay: () => string;
  activeDistillTask: () => { taskId: string; day?: string; sourceUrl?: string } | null;
  storeCapabilities: () => Partial<CardStoreLike>;
  reloadCards: () => void;
  broadcastCards: () => void;
  broadcastCardsForDay: (day: string) => void;
  broadcastState: () => void;
  setCurrentCardId: (cardId: string) => void;
  toast: (tone: 'info' | 'success' | 'error', text: string) => void;
  appendLog: (type: string, data?: object) => void;
  onCaptureRecorded?: (report: ExtensionCaptureReport) => void;
  syncAudioChunk: typeof syncExtensionAudioChunkAfterTranscribe;
  enforceAsrPrivacy: (input: {
    cardId: string;
    taskIdHint?: string | null;
  }) => ExtensionCaptureTranscriptionAuth;
  transcribeAudio: (params: Parameters<typeof transcribeExtensionAudio>[0]) => Promise<void> | void;
}

export async function executeExtensionCapture(
  capture: DecodedCapture,
  deps: ExtensionCaptureDeps
): Promise<CaptureOutcome> {
  if (!capture.image || capture.image.buffer.length < 64) {
    return { error: '缺少截图图片（image data URL）' };
  }
  const payload = capture.payload;
  const now = deps.now();
  deps.refreshDayIfNeeded();
  const operationId =
    typeof payload.operationId === 'string' && payload.operationId.trim()
      ? payload.operationId.trim().slice(0, 200)
      : null;
  if (operationId) {
    // M08: replay after a lost ACK (even across restarts) must return the
    // original card instead of writing a duplicate image/audio/card.
    let existingOperation: { cardId: string; anchor: string } | null = null;
    try {
      existingOperation = deps.store.findCardByOperationId(operationId);
    } catch {
      existingOperation = null;
    }
    if (existingOperation) {
      deps.appendLog('extension-capture-idempotent-replay', {
        operationId,
        cardId: existingOperation.cardId
      });
      return {
        cardId: existingOperation.cardId,
        anchor: existingOperation.anchor,
        idempotent_replay: true
      };
    }
  }
  const rect =
    capture.payload.rect && typeof capture.payload.rect === 'object' ? capture.payload.rect : {};
  const rectCss = rect.css && typeof rect.css === 'object' ? rect.css : {};
  const rectOutput = rect.output && typeof rect.output === 'object' ? rect.output : {};
  const num = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
  const width = num(rectOutput.width) || num(rectCss.width);
  const height = num(rectOutput.height) || num(rectCss.height);
  const t =
    typeof payload.t === 'number' && Number.isFinite(payload.t) ? Math.max(0, payload.t) : 0;
  const url = typeof payload.url === 'string' ? payload.url : '';
  let title = typeof payload.title === 'string' ? cleanTitle(payload.title) : '';
  if (!title) {
    try {
      title = url ? new URL(url).hostname : '扩展捕获';
    } catch {
      title = '扩展捕获';
    }
  }
  // D11: derive the study day from the validated capture timestamp (with the
  // 05:00 rollover), while D02 keeps an active same-lesson distill session on
  // its own day. Unparseable / missing timestamps fall back to the receive day.
  const captured = parseCapturedAtStudyDay(payload.capturedAt, now.getTime());
  const writeDay = resolveActiveSessionDay({
    captureDay: captured?.day ?? deps.getCaptureDay(),
    activeTask: deps.activeDistillTask(),
    currentCourseUrl: url
  });
  const id = cardIdFor(now, crypto.randomBytes(2).toString('hex'));
  const imageMime = capture.image.mime.toLowerCase();
  const imageExt = imageMime.includes('webp')
    ? 'webp'
    : imageMime.includes('jpeg') || imageMime.includes('jpg')
      ? 'jpg'
      : 'png';
  let audioRelative: string | null = null;
  let audioExt = '';
  if (capture.audio && capture.audio.buffer.length > 0) {
    audioExt = extensionForMime(capture.audio.mime, 'webm');
    audioRelative = deps.store.writeAudio(writeDay, id, capture.audio.buffer, audioExt);
  }
  const captionCues = normalizeCaptionCues(payload.captions);
  const captions = captionCues.map((cue) => {
    const total = Math.floor(cue.from);
    return `[${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}] ${cue.text}`;
  });
  const transcript = cuesToTranscriptSegments(captionCues);
  const isDistillTrack = isDistillExtensionCapture(payload as Record<string, unknown>);
  const captionsTruncated = payload.captionsTruncated === true;
  // E03: prefer the extension-reported recording start instead of anchor - duration.
  const startedAtSeconds = optionalFiniteNumber(payload.startedAtSeconds);
  const endedAtSeconds = optionalFiniteNumber(payload.endedAtSeconds);
  const captureFlags = resolveExtensionCaptureFlags(payload as Record<string, unknown>, {
    hasAudio: audioRelative !== null
  });
  let videoDurationSeconds = resolveExtensionCaptureDurationSeconds(
    payload as Record<string, unknown>
  );
  if (videoDurationSeconds === null) {
    try {
      const peers = deps.store
        .listAllWithMeta()
        .filter(
          (card) =>
            card.day === writeDay &&
            Boolean(card.courseUrl) &&
            isSameLessonUrl(card.courseUrl, url) &&
            typeof card.durationSeconds === 'number' &&
            Number.isFinite(card.durationSeconds) &&
            card.durationSeconds > 0
        );
      if (peers.length > 0) {
        videoDurationSeconds = resolveAuthoritativeDurationSeconds(
          peers.map((card) => card.durationSeconds)
        );
      }
    } catch {
      // Group max duration fallback is best-effort.
    }
  }
  const reportedAudioSeconds = positiveFiniteNumber(
    (payload as Record<string, unknown>).audioDurationSeconds
  );
  const reportedAudioMs = positiveFiniteNumber(
    (payload as Record<string, unknown>).audioDurationMs
  );
  const payloadAudioDurationSeconds =
    reportedAudioSeconds ??
    (reportedAudioMs !== undefined ? roundToHundredth(reportedAudioMs / 1000) : undefined);
  const audioWindow = resolveExtensionAudioWindow({
    anchorSeconds: t,
    durationSeconds: payloadAudioDurationSeconds ?? null,
    startedAtSeconds,
    endedAtSeconds
  });
  const wallClockAudioSeconds =
    payloadAudioDurationSeconds ?? audioWindow.audioDurationSeconds ?? null;
  const videoSpanSeconds =
    audioWindow.videoSpanSeconds ??
    positiveFiniteNumber((payload as Record<string, unknown>).videoSpanSeconds) ??
    (endedAtSeconds !== undefined &&
    startedAtSeconds !== undefined &&
    endedAtSeconds > startedAtSeconds
      ? Math.round((endedAtSeconds - startedAtSeconds) * 100) / 100
      : null);
  const effectiveCoverageSpan = videoSpanSeconds ?? wallClockAudioSeconds;
  const cueStarts = captionCues.map((cue) => cue.from).filter((value) => Number.isFinite(value));
  const derivedCoverage =
    cueStarts.length > 1 ? Math.max(...cueStarts) - Math.min(...cueStarts) : 0;
  const captionCoverageSeconds =
    optionalFiniteNumber(payload.captionCoverageSeconds) ?? derivedCoverage;
  // E07: union coverage over the recording window (prefer explicit intervals).
  const rawCaptionIntervals = Array.isArray(payload.captionIntervals)
    ? (payload.captionIntervals as Array<[number, number]>)
    : null;
  const captionIntervals = rawCaptionIntervals ?? captionIntervalsFromCues(captionCues);
  const coverageWindowStart = audioWindow.audioWindowStart ?? 0;
  const coverageWindowEnd =
    effectiveCoverageSpan !== null
      ? coverageWindowStart + effectiveCoverageSpan
      : coverageWindowStart;
  const captionCoverageRatio = computeCaptionCoverageRatio(
    captionIntervals,
    coverageWindowStart,
    coverageWindowEnd,
    effectiveCoverageSpan
  );
  const rateSegments = normalizeExtensionRateSegments(payload.rateSegments);
  const extensionTaskId =
    typeof payload.taskId === 'string' && payload.taskId.trim() ? payload.taskId.trim() : null;
  const extensionPlaybackRate = (() => {
    const explicitRate = positiveFiniteNumber((payload as Record<string, unknown>).playbackRate);
    if (explicitRate !== undefined) return Math.min(4, Math.max(0.25, explicitRate));
    if (videoSpanSeconds !== null && wallClockAudioSeconds !== null && wallClockAudioSeconds > 0) {
      const derived = videoSpanSeconds / wallClockAudioSeconds;
      if (Number.isFinite(derived) && derived >= 0.25 && derived <= 4) {
        return Math.round(derived * 100) / 100;
      }
    }
    return 1;
  })();
  const saved = deps.store.saveCard({
    id,
    day: writeDay,
    created: formatLocalIso(now),
    source: 'extension',
    track: isDistillTrack ? 'distill' : 'manual',
    course: title,
    courseUrl: url,
    anchorSeconds: t,
    imageExtension: imageExt,
    audio: audioRelative,
    durationSeconds: videoDurationSeconds,
    audioOnly: captureFlags.audioOnly,
    hasImage: captureFlags.hasImage,
    captureSource: captureFlags.audioOnly
      ? 'extension-audio'
      : isDistillTrack
        ? 'extension-auto'
        : 'extension-capture',
    captions,
    note: typeof payload.note === 'string' ? payload.note.trim().slice(0, 200) : '',
    transcript,
    transcriptSource:
      transcript.length > 0 ? (captionsTruncated ? 'captions-truncated' : 'captions') : null,
    audioWindowStart: audioWindow.audioWindowStart,
    audioDurationSeconds: wallClockAudioSeconds,
    taskId: extensionTaskId,
    operationId,
    width,
    height,
    png: capture.image.buffer
  });
  if (payload.action === 'manual-crop') {
    deps.frameFeedback?.recordManualCapture(saved, id, () => ({
      durationSeconds: videoDurationSeconds,
      mediaKey: typeof payload.mediaKey === 'string' ? payload.mediaKey : undefined,
      task: extensionTaskId ? deps.taskStore.getTask(extensionTaskId) : null
    }));
  }
  // Astra R1 P1-2 / P0-1: persist extension audio sidecar metadata (wall-clock
  // duration, video [start, end], playbackRate, rateSegments, sessionId) so
  // promote, coverage and offline retry keep wall-clock and video span cleanly
  // separated and remap 2x/3x transcripts accurately.
  if (audioRelative) {
    try {
      const audioAbs = deps.store.resolveAsset(audioRelative);
      const videoStart = audioWindow.audioWindowStart ?? startedAtSeconds ?? t;
      const videoEnd =
        endedAtSeconds !== undefined
          ? endedAtSeconds
          : effectiveCoverageSpan !== null
            ? Math.round((videoStart + effectiveCoverageSpan) * 100) / 100
            : videoStart;
      const sidecar = {
        version: 1,
        taskId: extensionTaskId ?? '',
        cardId: saved.card.id,
        sessionId: typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '',
        captureKind: isDistillTrack ? 'web_distill' : 'manual',
        playbackRate: extensionPlaybackRate,
        rawDurationSeconds: wallClockAudioSeconds ?? 0,
        videoStartSeconds: Math.max(0, Math.round(videoStart * 100) / 100),
        videoEndSeconds: Math.max(0, Math.round(videoEnd * 100) / 100),
        normalized: false,
        ...(rateSegments.length > 0 ? { rateSegments } : {})
      };
      fs.writeFileSync(`${audioAbs}.meta.json`, JSON.stringify(sidecar), 'utf8');
    } catch (sidecarError) {
      deps.appendLog('extension-audio-sidecar-error', {
        cardId: saved.card.id,
        message: sidecarError instanceof Error ? sidecarError.message : String(sidecarError)
      });
    }
  }
  const report: ExtensionCaptureReport = {
    cardId: saved.card.id,
    transport: capture.transport,
    rawSource: capture.rawSource,
    imageBytes: capture.image.buffer.length,
    audioBytes: capture.audio?.buffer.length ?? 0,
    captions: captions.length,
    capturedAt: captured?.capturedAt ?? null,
    receivedAt: formatLocalIso(now),
    rect: {
      dpr: typeof rect.dpr === 'number' ? rect.dpr : null,
      scaleX: typeof rect.scaleX === 'number' ? rect.scaleX : null,
      scaleY: typeof rect.scaleY === 'number' ? rect.scaleY : null,
      scaleMismatch: typeof rect.scaleMismatch === 'boolean' ? rect.scaleMismatch : null,
      clippedByScreenshot:
        typeof rect.clippedByScreenshot === 'boolean' ? rect.clippedByScreenshot : null
    },
    at: formatLocalIso(now)
  };
  deps.onCaptureRecorded?.(report);
  deps.appendLog(isDistillTrack ? 'extension-distill-capture' : 'extension-capture', {
    ...report,
    day: writeDay,
    track: isDistillTrack ? 'distill' : 'manual',
    sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : null
  });
  const storeCap = deps.storeCapabilities();
  // E01: auto-distill captures stay in the background — never steal the
  // foreground card/focus and never spam a success toast.
  if (!isDistillTrack) deps.setCurrentCardId(saved.card.id);
  if (deps.getSelectedDay() === writeDay) deps.reloadCards();
  deps.broadcastCards();
  deps.broadcastState();
  if (!isDistillTrack) deps.toast('success', `已从扩展收到速记 · ${saved.card.anchor}`);
  if (transcript.length > 0) {
    storeCap.setTranscriptStatus?.(writeDay, saved.card.id, 'ok', null);
    deps.syncAudioChunk({
      cardId: saved.card.id,
      status: 'ok',
      segments: transcript,
      durationSeconds: wallClockAudioSeconds
    });
    deps.broadcastCardsForDay(writeDay);
  }
  // E07: partial / truncated captions must not block audio ASR for the rest.
  const shouldTranscribe =
    audioRelative !== null &&
    Boolean(capture.audio && capture.audio.buffer.length > 0) &&
    shouldTranscribeExtensionAudio({
      hasCaptions: transcript.length > 0,
      captionsTruncated,
      captionCoverageSeconds,
      audioDurationSeconds: effectiveCoverageSpan,
      captionCoverageRatio
    });
  if (shouldTranscribe && audioRelative) {
    if (isDistillTrack && !extensionTaskId) {
      storeCap.setTranscriptStatus?.(writeDay, saved.card.id, 'pending', null);
      deps.broadcastCardsForDay(writeDay);
      return { cardId: saved.card.id, anchor: saved.card.anchor };
    }
    const captureTaskIdHint = extensionTaskId;
    const auth = deps.enforceAsrPrivacy({
      cardId: saved.card.id,
      taskIdHint: captureTaskIdHint
    });
    if (!auth.ok) {
      const error = auth.error ?? '无法确认任务的本地 ASR 锁';
      storeCap.setTranscriptStatus?.(writeDay, saved.card.id, 'failed', error);
      deps.syncAudioChunk({
        cardId: saved.card.id,
        status: 'failed',
        error
      });
      deps.appendLog('extension-audio-transcribe-privacy-blocked', {
        cardId: saved.card.id,
        taskId: captureTaskIdHint,
        reason: auth.reason ?? null
      });
      deps.toast('error', `扩展录音转写已拒绝：${error}`);
      deps.broadcastCardsForDay(writeDay);
    } else {
      storeCap.setTranscriptStatus?.(writeDay, saved.card.id, 'pending', null);
      deps.broadcastCardsForDay(writeDay);
      void deps.transcribeAudio({
        day: writeDay,
        cardId: saved.card.id,
        audioRel: audioRelative,
        audioAbs: deps.store.resolveAsset(audioRelative),
        audioExt,
        title,
        url,
        anchorSeconds: t,
        audioWindowStart: audioWindow.audioWindowStart,
        audioDurationSeconds: wallClockAudioSeconds,
        rateSegments,
        startedAtSeconds,
        endedAtSeconds,
        provider: auth.provider,
        binding: auth.binding
      });
    }
  }
  return { cardId: saved.card.id, anchor: saved.card.anchor };
}

async function handleExtensionCapture(capture: DecodedCapture): Promise<CaptureOutcome> {
  return executeExtensionCapture(capture, {
    store,
    taskStore,
    frameFeedback,
    now: nowDate,
    refreshDayIfNeeded,
    getCaptureDay: () => captureDay,
    getSelectedDay: () => selectedDay,
    activeDistillTask,
    storeCapabilities,
    reloadCards,
    broadcastCards,
    broadcastCardsForDay,
    broadcastState,
    setCurrentCardId: (cardId) => {
      currentCardId = cardId;
    },
    toast,
    appendLog,
    onCaptureRecorded: (report) => {
      lastExtensionCapture = report;
    },
    syncAudioChunk: syncExtensionAudioChunkAfterTranscribe,
    enforceAsrPrivacy: enforceExtensionCaptureAsrPrivacy,
    transcribeAudio: transcribeExtensionAudio
  });
}

function runExportPack(payload: NotesExportPayload): NotesExportResponse {
  const subject = payload.subject.trim();
  const course = payload.course.trim();
  const lesson = payload.lesson.trim();
  if (!subject || !course || !lesson) {
    return { ok: false, error: '请填写分类、来源与标题后再导出' };
  }
  return exportMaterialPack({
    store,
    vaultRoot,
    day: selectedDay,
    subject,
    course,
    lesson,
    courseUrl: payload.courseUrl,
    resolveTaskPackId: (taskId) => taskStore?.getTask(taskId)?.packId ?? null,
    exportRoot: path.join(userDataDir, 'exports'),
    apiBase: receiver?.url ?? 'http://127.0.0.1:47821'
  });
}

function buildNotesApi(): ReceiverNotesApi {
  return createNotesApi({
    store,
    frameFeedback,
    resolveArtifactCardId: (id) => vpmStore?.getArtifact(id)?.cardId,
    vaultRoot,
    defaultDay: () => captureDay,
    exportRoot: path.join(userDataDir, 'exports'),
    apiBase: () => receiver?.url ?? 'http://127.0.0.1:47821',
    getTask: (id) => taskStore.getTask(id),
    getTaskAudioChunks: (id) => taskStore.listAudioChunks(id),
    onNoteWritten: scheduleNotesRefresh,
    onDistillNotePublished: (task, relPath) => {
      try {
        taskStore.recordPublishedDistillNote({
          taskId: task.id,
          noteRelPath: relPath,
          packId: task.packId ?? null
        });
      } catch (error) {
        appendLog('desk-publish-credential-error', {
          taskId: task.id,
          message: error instanceof Error ? error.message : String(error)
        });
      }
    }
  });
}

function buildAgentInfo(): AgentInfo {
  const runtime = resolveMcpRuntime({
    isPackaged: Boolean(app.isPackaged),
    execPath: process.execPath,
    appPath: APP_ROOT,
    env: process.env
  });
  const command = runtime?.command ?? '';
  const runtimeEnv = runtime?.env ?? {};
  const missingRuntimeHint =
    '缺少可用的 MCP 运行时：未检测到应用内置运行时，也未找到 Node.js。请安装 Node.js 或设置 STUDYDESK_NODE_PATH 后重试。';
  // M05: copyable config and in-app check share one descriptor (command, args
  // and STUDYDESK_USER_DATA / ELECTRON_RUN_AS_NODE env; never the receiver token).
  const snippet = command
    ? buildMcpServerSnippet({ command, scriptPath: MCP_SCRIPT, userDataDir, env: runtimeEnv })
    : missingRuntimeHint;
  const demo = command
    ? buildMcpServerSnippet({
        command,
        scriptPath: MCP_SCRIPT,
        extraArgs: ['--demo'],
        userDataDir,
        env: runtimeEnv
      })
    : missingRuntimeHint;
  const demoReady = isDemoReady({ appRoot: APP_ROOT });
  return {
    receiverRunning: Boolean(receiver),
    receiverUrl: receiver?.url ?? config.receiverUrl ?? null,
    tokenConfigured: Boolean(config.receiverToken),
    repoRoot: APP_ROOT,
    mcpCommand: command
      ? runtime?.mode === 'bundled-electron'
        ? `ELECTRON_RUN_AS_NODE=1 "${command}" "${MCP_SCRIPT}"`
        : `"${command}" "${MCP_SCRIPT}"`
      : missingRuntimeHint,
    configSnippet: snippet,
    demoConfigSnippet: demo,
    demoHint: buildDemoHint(demoReady),
    docsPath: AGENT_DOCS_PATH,
    docsAvailable: fs.existsSync(AGENT_DOCS_PATH),
    nodePath: runtime?.mode === 'node' ? runtime.command : undefined,
    userDataDir,
    demoReady
  };
}

/**
 * Item 241: masks a pairing token for display/logging. Tokens with at least
 * 8 characters reveal only the last 4; shorter tokens show `••••` — the full
 * token is never exposed.
 */
export function maskPairingToken(token: string): string {
  const value = typeof token === 'string' ? token.trim() : '';
  if (value.length < 8) return '••••';
  return `••••••••${value.slice(-4)}`;
}

function receiverUrlOrEmpty(): string {
  return receiver?.url ?? config.receiverUrl ?? '';
}

function buildPairingTokenInfo(): PairingTokenInfo {
  const token = typeof config.receiverToken === 'string' ? config.receiverToken : '';
  if (!token) {
    return {
      ok: false,
      receiverUrl: receiverUrlOrEmpty(),
      token: '',
      maskedToken: '',
      configPath: configPath(userDataDir),
      error: '本机配对令牌尚未生成'
    };
  }
  return {
    ok: true,
    receiverUrl: receiverUrlOrEmpty(),
    token,
    maskedToken: maskPairingToken(token),
    configPath: configPath(userDataDir)
  };
}

function runNodeAgentCheck(descriptor: McpServerDescriptor): Promise<AgentCheckResult> {
  return new Promise((resolve) => {
    execFile(
      descriptor.command,
      descriptor.args,
      {
        cwd: APP_ROOT,
        env: { ...process.env, ...(descriptor.env ?? {}) },
        timeout: 25_000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true
      },
      (error, stdout, stderr) => {
        const output = `${stdout ?? ''}${stderr ? `${stdout ? '\n' : ''}${stderr}` : ''}`.trim();
        if (error) {
          const message = error.killed ? '连接自检超时（25s）' : error.message;
          resolve({ ok: false, output, error: output || message });
        } else {
          resolve({ ok: true, output, error: null });
        }
      }
    );
  });
}

async function runAgentCheck(): Promise<AgentCheckResult> {
  const runtime = resolveMcpRuntime({
    isPackaged: Boolean(app.isPackaged),
    execPath: process.execPath,
    appPath: APP_ROOT,
    env: process.env
  });
  if (!runtime) {
    return {
      ok: false,
      output: '',
      error:
        '找不到可用的 MCP 运行时：未检测到应用内置运行时，也未找到 Node.js。请安装 Node.js 或设置 STUDYDESK_NODE_PATH 后重试。'
    };
  }
  const descriptor = buildMcpServerDescriptor({
    command: runtime.command,
    scriptPath: MCP_SCRIPT,
    extraArgs: ['--check'],
    userDataDir,
    env: runtime.env
  });
  return runNodeAgentCheck(descriptor);
}

async function startReceiver(): Promise<void> {
  const token = config.receiverToken ?? crypto.randomBytes(18).toString('hex');
  if (!config.receiverToken) {
    persistConfig({ receiverToken: token });
  }
  const configuredPort = Number(process.env.STUDYDESK_RECEIVER_PORT ?? 47821);
  const baseOptions = {
    token,
    onCapture: handleExtensionCapture,
    // M08: persistent operation_id -> card lookup survives restarts.
    findIdempotentCapture: (operationId: string): CaptureOutcome | null => {
      try {
        const hit = store.findCardByOperationId(operationId);
        return hit ? { cardId: hit.cardId, anchor: hit.anchor } : null;
      } catch {
        return null;
      }
    },
    notes: buildNotesApi(),
    desk: studyDeskHomeService
      ? createReceiverDeskAdapter(studyDeskHomeService, () =>
          sendToUi(IPC.StudyDeskChanged, { reason: 'desk' })
        )
      : undefined,
    notesVault,
    vpm: vpmService ?? undefined,
    routes: routeRegistry,
    tasks: taskStore,
    videoMcp: buildVideoMcpReceiverContext(),
    logger: appendLog
  };
  try {
    receiver = await createReceiver({
      ...baseOptions,
      port: Number.isFinite(configuredPort) ? configuredPort : 47821
    });
  } catch {
    receiver = await createReceiver({ ...baseOptions, port: 0 });
  }
  persistConfig({ receiverUrl: receiver.url });
  appendLog('receiver-started', { host: receiver.host, port: receiver.port });
}

function requestAudioGrab(): boolean {
  if (!runtime) return false;
  refreshDayIfNeeded();
  if (audioState.grabbing) {
    toast('info', '正在转写上一段，稍等一下');
    return false;
  }
  if (!currentCardId) {
    toast('info', '先按 S 框一张卡，再按 A 附上最近语音转写');
    return false;
  }
  const cardDay = store.findCardDay(currentCardId) ?? selectedDay;
  const allowedDay = currentWriteDay();
  if (cardDay !== allowedDay) {
    // D01: never append live "what the teacher just said" to a historical card.
    toast('info', '当前选中的是历史日卡片：先按 S 为今天框一张卡，再按 A 抓取音频');
    return false;
  }
  const currentCard = cards.find((card) => card.id === currentCardId);
  if (
    currentCard?.courseUrl &&
    courseState.url &&
    !isSameLessonUrl(currentCard.courseUrl, courseState.url)
  ) {
    toast('info', '当前选中卡片属于另一节课，先按 S 为本节课框一张卡再抓音频');
    return false;
  }
  if (!audioState.listening) {
    toast('error', '还没有听到媒体声音：先播放媒体页，再点一下窗口重试');
    return false;
  }
  const requestId = crypto.randomUUID();
  audioGrabGate.start(currentCardId, requestId, playbackState);
  audioState = { ...audioState, grabbing: true, grabbingCardId: currentCardId, lastError: null };
  broadcastState();
  sendToUi(IPC.AudioGrabRequest, {
    cardId: currentCardId,
    seconds: AUDIO_WINDOW_SECONDS,
    requestId
  });
  appendLog('audio-grab-requested', { cardId: currentCardId, requestId });
  return true;
}

async function handleAudioSubmit(payload: {
  cardId: string;
  wav: Uint8Array;
  durationSeconds: number;
  sampleRate: number;
  requestId?: string;
  segments?: AudioSubmitSegment[];
  videoStartSeconds?: number;
  videoEndSeconds?: number;
  playbackRate?: number;
}): Promise<{
  ok: boolean;
  transcript: string;
  audio: string | null;
  error: string | null;
  elapsedMs: number;
}> {
  const context = audioGrabGate.current;
  let acceptedContext: AudioGrabContext | null = null;
  const started = context?.startedAt ?? performance.now();
  const cardId = payload.cardId;
  try {
    if (!context || !audioGrabGate.accepts(payload.requestId, cardId)) {
      throw new Error('没有对应的抓取请求（或请求已失效）');
    }
    acceptedContext = context;
    const wav = Buffer.from(payload.wav);
    if (wav.length < 128) {
      throw new Error('没有可用的音频数据');
    }
    const storeCap = storeCapabilities();
    const cardDay = store.findCardDay(cardId) ?? captureDay;
    const existing = store.readCard(cardDay, cardId);
    const hasExistingTranscript = Boolean(existing && existing.transcript.length > 0);
    // A01: each grab gets an independent audio version; fall back only when the
    // store does not expose versioned writes yet.
    const rawAudioRel = storeCap.writeAudioVersioned
      ? storeCap.writeAudioVersioned(cardDay, cardId, wav)
      : store.writeAudio(cardDay, cardId, wav);
    const audioRel = storeCap.normalizeAudioRelPath?.(rawAudioRel) ?? rawAudioRel;
    const audioAbs = store.resolveAsset(audioRel);
    const transcriptionStarted = performance.now();
    const cardForContext = cards.find((entry) => entry.id === cardId);
    const result = await transcriber.transcribe(audioAbs, {
      course: cardForContext?.course || courseState.title || ''
    });
    const transcriptionMs = Math.round((performance.now() - transcriptionStarted) * 10) / 10;
    const audioSubmitSegments = normalizeAudioSubmitSegments({
      segments: payload.segments,
      videoStartSeconds: payload.videoStartSeconds,
      videoEndSeconds: payload.videoEndSeconds,
      playbackRate: payload.playbackRate,
      durationSeconds: payload.durationSeconds
    });
    const timeline = mapTranscriptToCourseTimeline(
      result.ok ? result.segments : [],
      audioSubmitSegments,
      {
        playbackBeforeCurrentTime: context.playbackBefore.currentTime || 0,
        durationSeconds: payload.durationSeconds
      },
      { timeEstimated: hasAudioSubmitPlaybackFallback(payload) }
    );
    const success = result.ok && timeline.segments.length > 0;
    const failureMessage = result.ok ? '未识别到语音内容' : result.error;
    let returnedAudio: string | null = audioRel;
    if (!success) {
      if (hasExistingTranscript) {
        // A01: never wipe the last successful transcript/audio on a failed retry.
        storeCap.setTranscriptStatus?.(cardDay, cardId, 'failed', failureMessage);
        returnedAudio = existing?.audio ?? null;
        appendLog('card-transcript-failed-preserved', {
          cardId,
          requestId: context.requestId,
          error: failureMessage,
          audioVersionPath: audioRel,
          keptAudio: returnedAudio
        });
        toast('error', `本次转写失败，已保留上次成功的转写：${failureMessage}`);
      } else {
        storeCap.setTranscriptStatus?.(cardDay, cardId, 'failed', failureMessage);
        store.setTranscript(cardDay, cardId, [], audioRel, {
          audioWindowStart: timeline.audioWindowStart,
          audioDurationSeconds: timeline.audioDurationSeconds,
          transcriptSource: result.ok ? result.detail : transcriber.detail,
          transcriptTimeBase: timeline.transcriptTimeBase
        });
        toast('error', `转写不可用：${failureMessage}`);
      }
      const playbackAfterFailure = await readPlaybackNow(1200);
      playbackState = playbackAfterFailure;
      // A15: push the latest card list with transcriptStatus/transcriptError.
      broadcastCardsForDay(cardDay);
      const failureElapsed = Math.round((performance.now() - started) * 10) / 10;
      lastAudioGrab = {
        cardId,
        wavBytes: wav.length,
        durationSeconds: payload.durationSeconds,
        audioWindowStart: timeline.audioWindowStart,
        sampleRate: payload.sampleRate,
        elapsedMs: failureElapsed,
        transcriptionMs,
        transcript: '',
        segments: [],
        rawUnitCount: result.ok ? result.rawUnits.length : 0,
        error: failureMessage,
        at: formatLocalIso(nowDate()),
        playbackBefore: context.playbackBefore,
        playbackAfter: playbackAfterFailure,
        courseMutedAfter: runtime ? runtime.courseView.webContents.isAudioMuted() : false,
        echoEnabled: !outputMuted,
        transcriber: transcriber.name,
        transcriberDetail: transcriber.detail
      };
      return {
        ok: false,
        transcript: '',
        audio: returnedAudio,
        error: failureMessage,
        elapsedMs: failureElapsed
      };
    }
    const text = transcriptPlainText(timeline.segments);
    const updated = store.setTranscript(cardDay, cardId, timeline.segments, audioRel, {
      audioWindowStart: timeline.audioWindowStart,
      audioDurationSeconds: timeline.audioDurationSeconds,
      transcriptSource: result.detail,
      transcriptTimeBase: timeline.transcriptTimeBase
    });
    storeCap.setTranscriptStatus?.(cardDay, cardId, 'ok', null);
    appendLog('card-transcript', {
      cardId,
      transcript: text,
      segmentCount: timeline.segments.length,
      transcriptionMs,
      writeMs: updated.writeMs,
      engine: result.engine,
      audioWindowStart: timeline.audioWindowStart,
      transcriptTimeBase: timeline.transcriptTimeBase,
      timeEstimated: timeline.timeEstimated,
      mappedSegments: audioSubmitSegments.length
    });
    currentCardId = cardId;
    if (selectedDay !== cardDay) {
      selectedDay = cardDay;
      followingToday = cardDay === captureDay;
    }
    reloadCards();
    broadcastCards();
    const playbackAfter = await readPlaybackNow(1200);
    playbackState = playbackAfter;
    broadcastState();
    const elapsedMs = Math.round((performance.now() - started) * 10) / 10;
    lastAudioGrab = {
      cardId,
      wavBytes: wav.length,
      durationSeconds: payload.durationSeconds,
      audioWindowStart: timeline.audioWindowStart,
      sampleRate: payload.sampleRate,
      elapsedMs,
      transcriptionMs,
      transcript: text,
      segments: timeline.segments,
      rawUnitCount: result.ok ? result.rawUnits.length : 0,
      error: null,
      at: formatLocalIso(nowDate()),
      playbackBefore: context.playbackBefore,
      playbackAfter,
      courseMutedAfter: runtime ? runtime.courseView.webContents.isAudioMuted() : false,
      echoEnabled: !outputMuted,
      transcriber: transcriber.name,
      transcriberDetail: transcriber.detail
    };
    toast('success', '语音转写已附到当前卡');
    return {
      ok: true,
      transcript: text,
      audio: audioRel,
      error: null,
      elapsedMs
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    audioState = { ...audioState, lastError: message };
    toast('error', `抓音频失败：${message}`);
    return {
      ok: false,
      transcript: '',
      audio: null,
      error: message,
      elapsedMs: Math.round((performance.now() - started) * 10) / 10
    };
  } finally {
    // W06: only the request that started this submit may unlock grabbing; a
    // late reply for an old request must not release a newer pending request.
    if (audioGrabGate.finish(acceptedContext)) {
      audioState = { ...audioState, grabbing: false, grabbingCardId: null };
      broadcastState();
    }
  }
}

function applyCourseInputState(next: CourseInputState): void {
  const changed =
    next.known !== courseInputState.known ||
    next.editable !== courseInputState.editable ||
    next.composing !== courseInputState.composing;
  courseInputState = next;
  if (next.known) courseEditable = next.editable;
  if (changed) {
    appendLog('course-input-state', {
      editable: next.editable,
      composing: next.composing,
      known: next.known
    });
  }
}

function resetCourseInputState(): void {
  courseInputState = { editable: false, composing: false, known: false };
}

/**
 * W03: bumps the course view generation whenever the observed URL changes so
 * a frozen selection snapshot self-cancels on navigation / episode switches.
 */
function noteCourseNavigation(nextUrl: string): void {
  if (!nextUrl || nextUrl === lastObservedCourseUrl) return;
  lastObservedCourseUrl = nextUrl;
  resetActiveMediaState();
  courseViewGeneration += 1;
  resetCourseInputState();
  if (selection.active) {
    resetSelectionState('navigation', { focusMain: true });
    toast('info', '页面已切换来源，本次框选已取消，请重新按 S');
  }
}

/** W06: renderer reload / crash revokes the pending `A` request immediately. */
function cancelPendingAudioGrab(reason: string): void {
  const context = audioGrabGate.cancel();
  if (!context) return;
  audioState = { ...audioState, grabbing: false, grabbingCardId: null };
  appendLog('audio-grab-cancelled', {
    cardId: context.cardId,
    requestId: context.requestId,
    reason
  });
  toast('info', '页面已刷新，本次音频抓取已取消，可重新按 A');
  broadcastState();
}

/**
 * Astra #02-08: a workbench reload/crash invalidates the previous renderer
 * generation's tail-confirmation window, so a stale final ACK can never close
 * a window opened by the restarted renderer.
 */
function invalidateDistillRendererTail(reason: string): void {
  const service = videoDistillSourceService();
  if (typeof service?.noteRendererReloaded !== 'function') return;
  try {
    const invalidated = service.noteRendererReloaded();
    if (invalidated > 0) appendLog('distill-renderer-tail-invalidated', { reason });
  } catch (error) {
    appendLog('distill-renderer-tail-invalidate-error', {
      reason,
      message: error instanceof Error ? error.message : String(error)
    });
  }
}

function wireCourseEvents(view: WebContentsView): void {
  const wc = view.webContents;
  let heldShortcutKey: 'ArrowLeft' | 'ArrowRight' | null = null;
  let heldShortcutAt = 0;
  const clearHeldShortcut = (): void => {
    heldShortcutKey = null;
    heldShortcutAt = 0;
  };
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void wc.loadURL(url);
    }
    return { action: 'deny' };
  });
  wc.on('did-start-loading', () => {
    clearHeldShortcut();
    courseState = { ...courseState, loading: true };
    resetCourseInputState();
    broadcastState();
  });
  wc.on('did-stop-loading', () => {
    courseState = { ...courseState, loading: false };
    broadcastState();
  });
  wc.on('did-finish-load', () => {
    restoreCourseZoomAfterLoad();
    noteCourseNavigation(wc.getURL());
    syncCourseMeta({ loading: false, failed: null });
    void pollOnce();
  });
  wc.on('did-fail-load', (_event, code, description, validatedURL, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    appendLog('course-did-fail-load', { code, description, validatedURL });
    courseState = { ...courseState, loading: false, failed: { code, description } };
    broadcastState();
    toast('error', `媒体页加载失败：${description}（${code}）`);
  });
  wc.on('did-navigate', (_event, url) => {
    clearHeldShortcut();
    if (/^https?:\/\//i.test(url)) {
      persistConfig({ lastCourseUrl: url });
      noteCourseNavigation(url);
      void handleCanonicalLessonChange(url);
    }
    syncCourseMeta({ failed: null });
  });
  wc.on('did-navigate-in-page', () => {
    noteCourseNavigation(wc.getURL());
    syncCourseMeta();
    try {
      void handleCanonicalLessonChange(wc.getURL());
    } catch {
      // Navigation state is best-effort.
    }
  });
  wc.on('page-title-updated', () => {
    syncCourseMeta();
  });
  wc.on('before-input-event', (event, input) => {
    // W34: never swallow the release of a held shortcut key; the page owns the
    // timing, while main nudges an idempotent release in case the page missed
    // its own keyup (focus change, site capture listener, etc.).
    if (input.type === 'keyUp') {
      if (heldShortcutKey && input.key === heldShortcutKey) {
        const pressedAtUpperBound = heldShortcutAt;
        clearHeldShortcut();
        void webCapture?.releaseVideoShortcutHold('keyup', pressedAtUpperBound);
      }
      return;
    }
    if (input.type !== 'keyDown') return;
    if (input.key === 'Escape' && selection.active) {
      event.preventDefault();
      cancelSelection();
      return;
    }
    const focusBlocked = shouldPassKeyToWebPage(input, courseInputState);
    const shortcutResolution = resolveCourseViewShortcut(
      input,
      settings.shortcuts,
      process.platform,
      { editableOrComposing: focusBlocked },
      {
        captureActive: isShortcutCaptureActive(wc),
        modalOpen: isShortcutModalOpenForMain()
      }
    );
    if (shortcutResolution) {
      event.preventDefault();
      executeShortcutDispatchForMain(shortcutResolution, wc);
      return;
    }
    if (isShortcutCaptureActive(wc) || isShortcutModalOpenForMain()) {
      if (isShortcutCaptureActive(wc)) event.preventDefault();
      return;
    }
    if (input.meta || input.control) {
      // Preserve legacy hardcoded Mod+=/Mod+-/Mod+0 zoom fallback ONLY when user hasn't explicitly remapped those commands.
      const effectiveZoom = resolveEffectiveShortcuts(settings.shortcuts);
      const defaultZoomUnchanged =
        effectiveZoom['global.zoomIn'] === 'Mod+=' &&
        effectiveZoom['global.zoomOut'] === 'Mod+-' &&
        effectiveZoom['global.zoomReset'] === 'Mod+0';
      if (input.alt || !defaultZoomUnchanged) return;
      const action = zoomKeyActionFromInput(input);
      if (!action) return;
      event.preventDefault();
      if (input.shift) {
        adjustZoom('ui', action);
      } else {
        adjustZoom('course', action);
      }
      return;
    }
    if (input.isAutoRepeat || input.alt) return;
    // B05: IME composition or unknown focus always belongs to the webpage.
    if (focusBlocked) {
      if (isHeldVideoShortcutKey(input.key)) clearHeldShortcut();
      return;
    }
    if (shouldTrackVideoShortcutHold(input, courseInputState)) {
      heldShortcutKey = input.key as 'ArrowLeft' | 'ArrowRight';
      heldShortcutAt = Date.now();
    } else if (isHeldVideoShortcutKey(input.key)) {
      clearHeldShortcut();
    }
  });
}

function buildMenu(): void {
  const isMac = process.platform === 'darwin';
  const effective = resolveEffectiveShortcuts(settings.shortcuts);
  const accel = (id: ShortcutCommandId): string | undefined =>
    toElectronAccelerator(effective[id]);
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: 'StudyDesk',
            submenu: [
              { role: 'about' as const },
              { type: 'separator' as const },
              { role: 'hide' as const },
              { role: 'hideOthers' as const },
              { role: 'unhide' as const },
              { type: 'separator' as const },
              { role: 'quit' as const }
            ]
          }
        ]
      : []),
    {
      label: '编辑',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' }
      ]
    },
    {
      label: '媒体',
      submenu: [
        {
          label: '打开媒体页地址…',
          accelerator: accel('global.focusAddressBar'),
          click: (_item, _win, event) => {
            if (event?.triggeredByAccelerator) return;
            executeShortcutDispatchForMain(
              {
                commandId: 'global.focusAddressBar',
                action: { kind: 'ui-command', commandId: 'global.focusAddressBar' }
              },
              runtime?.win.webContents,
              { source: 'menu' }
            );
          }
        },
        {
          label: '重新加载媒体页',
          accelerator: 'CommandOrControl+R',
          click: (_item, _win, event) => {
            if (isShortcutCaptureActive(runtime?.win.webContents)) return;
            if (event?.triggeredByAccelerator && isShortcutModalOpenForMain()) return;
            runtime?.courseView.webContents.reload();
          }
        },
        { type: 'separator' },
        {
          label: '开始 / 停止后台蒸馏',
          accelerator: accel('workbench.toggleBackgroundDistill'),
          click: (_item, _win, event) => {
            // Accelerator keystrokes are handled in `before-input-event` (or suppressed
            // during recording via `setIgnoreMenuShortcuts`); route mouse menu clicks here.
            if (event?.triggeredByAccelerator) return;
            executeShortcutDispatchForMain(
              {
                commandId: 'workbench.toggleBackgroundDistill',
                action: {
                  kind: 'ui-command',
                  commandId: 'workbench.toggleBackgroundDistill'
                }
              },
              runtime?.win.webContents,
              { source: 'menu' }
            );
          }
        },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    {
      label: '视图',
      submenu: [
        {
          label: '放大',
          accelerator: accel('global.zoomIn'),
          click: (_item, _win, event) => {
            if (event?.triggeredByAccelerator || isShortcutModalOpenForMain()) return;
            handleZoomMenuAction('in');
          }
        },
        {
          label: '缩小',
          accelerator: accel('global.zoomOut'),
          click: (_item, _win, event) => {
            if (event?.triggeredByAccelerator || isShortcutModalOpenForMain()) return;
            handleZoomMenuAction('out');
          }
        },
        {
          label: '实际大小',
          accelerator: accel('global.zoomReset'),
          click: (_item, _win, event) => {
            if (event?.triggeredByAccelerator || isShortcutModalOpenForMain()) return;
            handleZoomMenuAction('reset');
          }
        },
        { type: 'separator' },
        {
          label: '放大媒体页',
          accelerator: accel('workbench.courseZoomIn'),
          click: (_item, _win, event) => {
            if (event?.triggeredByAccelerator || isShortcutModalOpenForMain()) return;
            adjustZoom('course', 'in');
          }
        },
        {
          label: '缩小媒体页',
          accelerator: accel('workbench.courseZoomOut'),
          click: (_item, _win, event) => {
            if (event?.triggeredByAccelerator || isShortcutModalOpenForMain()) return;
            adjustZoom('course', 'out');
          }
        },
        {
          label: '重置媒体页缩放',
          accelerator: accel('workbench.courseZoomReset'),
          click: (_item, _win, event) => {
            if (event?.triggeredByAccelerator || isShortcutModalOpenForMain()) return;
            adjustZoom('course', 'reset');
          }
        },
        { type: 'separator' },
        {
          label: '切换左右 / 上下宽屏布局',
          accelerator: accel('workbench.toggleSplitOrientation'),
          click: (_item, _win, event) => {
            if (event?.triggeredByAccelerator) return;
            executeShortcutDispatchForMain(
              {
                commandId: 'workbench.toggleSplitOrientation',
                action: { kind: 'ui-command', commandId: 'workbench.toggleSplitOrientation' }
              },
              runtime?.win.webContents,
              { source: 'menu' }
            );
          }
        },
        {
          label: '展开 / 收起侧边栏',
          accelerator: accel('global.toggleSidebar'),
          click: (_item, _win, event) => {
            if (event?.triggeredByAccelerator) return;
            executeShortcutDispatchForMain(
              {
                commandId: 'global.toggleSidebar',
                action: { kind: 'ui-command', commandId: 'global.toggleSidebar' }
              },
              runtime?.win.webContents,
              { source: 'menu' }
            );
          }
        },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { role: 'toggleDevTools' }
      ]
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        ...(isMac
          ? [{ type: 'separator' as const }, { role: 'front' as const }]
          : [{ role: 'close' as const }])
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function wireWorkbenchLinkOpening(contents: WebContents): void {
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void desktop.openExternal(url).catch(() => toast('error', '无法打开外部链接'));
    }
    return { action: 'deny' };
  });
}

function rendererIndexEntry(): string {
  return path.join(RENDERER_DIR, 'index.html');
}

function rendererSelectorEntry(): string {
  return path.join(RENDERER_DIR, 'selector.html');
}

/**
 * Audit #03 P1-02: shared will-navigate / will-redirect gate for every local
 * preload surface. Only the exact entry file (and accepted `?module=` for
 * detached workbench windows) may load; everything else is cancelled and
 * logged rather than silently navigating a privileged bridge page.
 */
function installLocalShellNavigationPolicy(
  contents: WebContents,
  surface: 'workbench' | 'selector',
  allowedModules: readonly ModuleId[] = [],
  options: { requireModule?: boolean } = {}
): void {
  const policy = {
    surface,
    entryFile: surface === 'selector' ? rendererSelectorEntry() : rendererIndexEntry(),
    allowedModules,
    requireModule: options.requireModule === true
  };
  const guard = (event: { preventDefault(): void }, rawUrl: string): void => {
    const decision = evaluateLocalShellNavigation(rawUrl, policy);
    if (decision.allow) return;
    event.preventDefault();
    appendLog('local-navigation-blocked', {
      surface,
      reason: decision.reason,
      url: redactUrlForLog(String(rawUrl ?? ''))
    });
  };
  contents.on('will-navigate', guard);
  contents.on('will-redirect', guard);
}

/**
 * Audit #03 P1-02: the course view keeps its own local start page reachable
 * for reload, but every other navigation must be HTTP(S). File/privileged
 * schemes and unexpected local paths are cancelled.
 */
function installCourseNavigationPolicy(contents: WebContents): void {
  const guard = (event: { preventDefault(): void }, rawUrl: string): void => {
    const decision = evaluateCourseNavigation(rawUrl, START_PAGE);
    if (decision.allow) return;
    event.preventDefault();
    appendLog('course-navigation-blocked', {
      reason: decision.reason,
      url: redactUrlForLog(String(rawUrl ?? ''))
    });
  };
  contents.on('will-navigate', guard);
  contents.on('will-redirect', guard);
}

const PRACTICE_V2_EXPORT_ROOT_SEGMENTS = ['exports', 'practice-v2'] as const;
const PRACTICE_V2_REVEAL_PATTERN = /^exp_[0-9a-f]{32}$/;

function isPracticeStandaloneSender(event: IpcMainInvokeEvent): boolean {
  const sender = event?.sender;
  if (!sender) return false;
  const mainContents = runtime?.win && !runtime.win.isDestroyed() ? runtime.win.webContents : null;
  if (mainContents && sender === mainContents) return true;
  return Array.from(moduleWindows).some((win) => {
    if (win.webContents !== sender) return false;
    try {
      return new URL(win.webContents.getURL()).searchParams.get('module') === 'practice';
    } catch {
      return false;
    }
  });
}

function isTrustedPracticeV2Sender(event: IpcMainInvokeEvent): boolean {
  if (!isTrustedWorkbenchFrameSender(event)) return false;
  return isPracticeStandaloneSender(event);
}

class HiddenPracticeV2PdfPrinter implements PdfPrinterV2 {
  private active = 0;
  private readonly maxConcurrent = 1;
  private readonly timeoutMs = 25_000;
  private readonly maxHtmlBytes = 8 * 1024 * 1024;

  async printToPdf(html: string): Promise<Buffer | void> {
    if (this.active >= this.maxConcurrent) {
      throw new Error('PDF printer is busy');
    }
    if (Buffer.byteLength(html, 'utf8') > this.maxHtmlBytes) {
      throw new Error('Print HTML is too large');
    }
    this.active += 1;
    const printSession = session.fromPartition(
      `practice-v2-print-${crypto.randomBytes(8).toString('hex')}`,
      { cache: false }
    );
    const printerWindow = new BrowserWindow({
      width: 794,
      height: 1123,
      show: false,
      focusable: false,
      skipTaskbar: true,
      useContentSize: true,
      backgroundColor: '#ffffff',
      webPreferences: {
        session: printSession,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        backgroundThrottling: false,
        spellcheck: false
      }
    });
    try {
      printerWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      printerWindow.webContents.on('will-navigate', (event) => event.preventDefault());
      printerWindow.webContents.session.on('will-download', (event) => event.preventDefault());
      printerWindow.webContents.session.setPermissionRequestHandler((_wc, _permission, reply) =>
        reply(false)
      );
      const csp = [
        "default-src 'none'",
        'img-src data: blob:',
        "style-src 'unsafe-inline'",
        "font-src 'none'",
        "script-src 'none'",
        "connect-src 'none'",
        "media-src 'none'",
        "worker-src 'none'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-src 'none'",
        "frame-ancestors 'none'"
      ].join('; ');
      const document = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body>${html}</body></html>`;
      await withTimeout(
        printerWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(document)}`),
        this.timeoutMs,
        '练习纸 PDF 渲染'
      );
      await withTimeout(
        printerWindow.webContents.executeJavaScript(
          'Promise.all(Array.from(document.images).map((image) => image.decode().catch(() => undefined))).then(() => document.fonts ? document.fonts.ready.then(() => true) : true)',
          true
        ),
        this.timeoutMs,
        '练习纸字体与图片就绪'
      );
      const bytes = await withTimeout(
        printerWindow.webContents.printToPDF({
          pageSize: 'A4',
          preferCSSPageSize: true,
          printBackground: true,
          margins: { top: 0.4, bottom: 0.4, left: 0.4, right: 0.4 }
        }),
        this.timeoutMs,
        '练习纸 printToPDF'
      );
      if (!bytes || bytes.length === 0) throw new Error('PDF printer returned an empty document');
      return bytes;
    } finally {
      this.active = Math.max(0, this.active - 1);
      try {
        if (!printerWindow.isDestroyed()) printerWindow.destroy();
      } catch {
        // best-effort cleanup
      }
      try {
        await printSession.clearStorageData();
        await printSession.clearCache();
      } catch {
        // best-effort cleanup
      }
    }
  }
}

const practiceV2PdfPrinter = new HiddenPracticeV2PdfPrinter();

function getPracticeV2Service(): PracticePlugin['v2'] {
  if (!practicePlugin) {
    throw new Error('Practice plugin is not registered');
  }
  const service = practicePlugin.v2;
  if (!service.health().ready) {
    throw new Error(practicePlugin.v2UnavailableReason ?? 'Practice V2 is not ready');
  }
  return service;
}

function callPracticeV2<T>(
  fn: (service: PracticePlugin['v2']) => Promise<PracticeV2Result<T>>
): Promise<PracticeV2Result<T>> {
  let service: PracticePlugin['v2'];
  try {
    service = getPracticeV2Service();
  } catch (error) {
    return Promise.resolve(
      practiceV2Failure<T>(
        'NOT_READY',
        error instanceof Error ? error.message : 'Practice V2 尚未就绪'
      )
    );
  }
  try {
    return fn(service).catch((error: unknown) =>
      practiceV2Failure<T>(
        'CONFLICT',
        error instanceof Error ? error.message : 'Practice V2 请求失败'
      )
    );
  } catch (error) {
    return Promise.resolve(
      practiceV2Failure<T>(
        'CONFLICT',
        error instanceof Error ? error.message : 'Practice V2 请求失败'
      )
    );
  }
}

function practiceV2Facade(): PracticeV2Api {
  return {
    getDashboardV2: () => callPracticeV2((service) => service.getDashboardV2()),
    startSessionV2: (input) => callPracticeV2((service) => service.startSessionV2(input)),
    getPaperProgressV2: (paperId) =>
      callPracticeV2((service) => service.getPaperProgressV2(paperId)),
    getPaperReviewV2: (paperId) => callPracticeV2((service) => service.getPaperReviewV2(paperId)),
    saveItemProgressV2: (input) => callPracticeV2((service) => service.saveItemProgressV2(input)),
    skipItemV2: (input) => callPracticeV2((service) => service.skipItemV2(input)),
    finishPaperV2: (input) => callPracticeV2((service) => service.finishPaperV2(input)),
    submitAttemptV2: (input) => callPracticeV2((service) => service.submitAttemptV2(input)),
    correctAttemptV2: (input) => callPracticeV2((service) => service.correctAttemptV2(input)),
    listQuestionsV2: (filter) => callPracticeV2((service) => service.listQuestionsV2(filter)),
    getQuestionDetailV2: (questionId) =>
      callPracticeV2((service) => service.getQuestionDetailV2(questionId)),
    createQuestionV2: (input) => callPracticeV2((service) => service.createQuestionV2(input)),
    updateQuestionV2: (input) => callPracticeV2((service) => service.updateQuestionV2(input)),
    appendQuestionNoteV2: (input) =>
      callPracticeV2((service) => service.appendQuestionNoteV2(input)),
    archiveQuestionV2: (input) => callPracticeV2((service) => service.archiveQuestionV2(input)),
    getPrefsV2: () => callPracticeV2((service) => service.getPrefsV2()),
    setPrefsV2: (input) => callPracticeV2((service) => service.setPrefsV2(input)),
    resolveEvidenceV2: (input) => callPracticeV2((service) => service.resolveEvidenceV2(input)),
    stagePrivateImageV2: (input) => callPracticeV2((service) => service.stagePrivateImageV2(input)),
    commitPrivateImageV2: (input) =>
      callPracticeV2((service) => service.commitPrivateImageV2(input)),
    previewSheetV2: (input) => callPracticeV2((service) => service.previewSheetV2(input)),
    exportSheetV2: (input) => callPracticeV2((service) => service.exportSheetV2(input))
  };
}

interface EvidenceNavigationRoutingState {
  requestId: string;
  startedAt: number;
}

const practiceV2Navigation: {
  current: EvidenceNavigationRoutingState | null;
  superseded: Map<string, number>;
} = { current: null, superseded: new Map() };

function practiceV2Receipt(
  requestId: string,
  questionId: string,
  status: EvidenceNavigationReceiptStatusV2,
  message: string,
  target: EvidenceTargetV2 | null,
  reason: string | null = null
): EvidenceNavigationReceiptV2 {
  return {
    requestId,
    questionId,
    status,
    reason,
    message,
    target,
    checkedAt: new Date().toISOString()
  };
}

function practiceV2NavigationLatest(requestId: string): boolean {
  return practiceV2Navigation.current?.requestId === requestId;
}

function emitPracticeV2Navigate(payload: {
  requestId: string;
  receipt: EvidenceNavigationReceiptV2;
}): void {
  sendToUi(PRACTICE_V2_IPC.navigate, payload);
}

async function resolvePracticeV2Evidence(
  input: OpenEvidenceV2Input
): Promise<PracticeV2Result<EvidenceResolutionV2>> {
  const service = practicePlugin?.v2 ?? null;
  if (!service) {
    return practiceV2Failure(
      'NOT_READY',
      practicePlugin?.v2UnavailableReason ?? 'Practice V2 尚未就绪'
    );
  }
  return service.resolveEvidenceV2({
    questionId: input.questionId,
    paperId: input.paperId ?? null
  });
}

async function openPracticeV2Evidence(
  input: OpenEvidenceV2Input
): Promise<EvidenceNavigationReceiptV2> {
  const requestId = typeof input?.requestId === 'string' ? input.requestId.trim() : '';
  const questionId = typeof input?.questionId === 'string' ? input.questionId.trim() : '';
  if (!requestId || requestId.length > 160 || !questionId) {
    return practiceV2Receipt(requestId, questionId, 'blocked', '来源请求不完整', null, 'invalid');
  }
  const previous = practiceV2Navigation.current;
  if (previous) {
    practiceV2Navigation.superseded.set(previous.requestId, Date.now());
    while (practiceV2Navigation.superseded.size > 32) {
      const oldest = practiceV2Navigation.superseded.keys().next().value;
      if (oldest) practiceV2Navigation.superseded.delete(oldest);
      else break;
    }
  }
  practiceV2Navigation.current = { requestId, startedAt: Date.now() };
  const resolutionResult = await resolvePracticeV2Evidence({
    questionId,
    paperId: input.paperId ?? null,
    requestId
  });
  if (!practiceV2NavigationLatest(requestId)) {
    return practiceV2Receipt(
      requestId,
      questionId,
      'superseded',
      '已由更新的来源定位请求取代',
      null
    );
  }
  if (!resolutionResult.ok) {
    const status: EvidenceNavigationReceiptStatusV2 =
      resolutionResult.error.code === 'NOT_READY' ? 'blocked' : 'unavailable';
    return practiceV2Receipt(
      requestId,
      questionId,
      status,
      resolutionResult.error.message,
      null,
      resolutionResult.error.code
    );
  }
  const resolution = resolutionResult.data;
  if (resolution.status === 'missing') {
    return practiceV2Receipt(
      requestId,
      questionId,
      'unavailable',
      resolution.reason || resolution.displayDetail || '原素材已移除，仅保留题面',
      resolution.target
    );
  }
  if (resolution.status === 'changed') {
    return practiceV2Receipt(
      requestId,
      questionId,
      'blocked',
      '来源版本已变化，请重新核对后打开新版',
      resolution.target,
      resolution.reason
    );
  }
  if (!resolution.target || (resolution.status !== 'ready' && resolution.status !== 'partial')) {
    return practiceV2Receipt(
      requestId,
      questionId,
      'unavailable',
      resolution.reason || resolution.displayDetail || '没有可打开的来源',
      resolution.target
    );
  }
  const target = resolution.target;
  const navigateTarget = async (
    receipt: EvidenceNavigationReceiptV2
  ): Promise<EvidenceNavigationReceiptV2> => {
    if (!practiceV2NavigationLatest(requestId)) {
      return practiceV2Receipt(
        requestId,
        questionId,
        'superseded',
        '已由更新的来源定位请求取代',
        target
      );
    }
    if (receipt.status !== 'located') return receipt;
    if (target.kind === 'pdf_excerpt') {
      emitPracticeV2Navigate({ requestId, receipt });
    } else if (target.kind === 'video_card') {
      const safe = sanitizeHttpUrl(target.url ?? '');
      if (safe.ok) emitPracticeV2Navigate({ requestId, receipt });
    } else if (target.kind === 'vault_note') {
      const probe = probeVaultNoteForNavigation(target.relPath, notesVault.root);
      if (probe.ok) emitPracticeV2Navigate({ requestId, receipt });
    }
    if (receipt.status === 'located') practiceV2Navigation.current = null;
    return receipt;
  };
  if (target.kind === 'manual') {
    return practiceV2Receipt(
      requestId,
      questionId,
      'openedOnly',
      '这条来源是手动记录，没有可打开的外部素材',
      target
    );
  }
  if (target.kind === 'vault_note') {
    const probe = probeVaultNoteForNavigation(target.relPath, notesVault.root);
    if (!probe.ok) {
      return practiceV2Receipt(
        requestId,
        questionId,
        probe.reason === 'missing' ? 'unavailable' : 'blocked',
        probe.reason === 'missing'
          ? '笔记已移动或已不属于当前笔记库'
          : '笔记路径不可安全访问，请重新关联',
        target,
        probe.reason
      );
    }
    if (!practiceV2NavigationLatest(requestId)) {
      return practiceV2Receipt(
        requestId,
        questionId,
        'superseded',
        '已由更新的来源定位请求取代',
        target
      );
    }
    return navigateTarget(
      practiceV2Receipt(
        requestId,
        questionId,
        'located',
        `已请求主工作台打开「${target.heading || target.label || path.basename(target.relPath)}」`,
        target
      )
    );
  }
  if (target.kind === 'pdf_excerpt') {
    const store = pdfPlugin?.service
      ? (pdfPlugin.service as unknown as { state?: { store?: PdfPptPageStore } }).state?.store
      : null;
    const excerpt = store?.getExcerpt(target.refId) ?? null;
    if (!excerpt) {
      if (target.docId) {
        const doc = store?.getDocument(target.docId) ?? null;
        if (!doc) {
          return practiceV2Receipt(requestId, questionId, 'unavailable', '原文档已移除', target);
        }
        const page = Math.min(
          Math.max(1, target.page ?? 1),
          Math.max(1, doc.pageCount || target.page || 1)
        );
        const routedTarget: EvidenceTargetV2 = { ...target, docId: doc.id, page };
        return navigateTarget(
          practiceV2Receipt(
            requestId,
            questionId,
            'openedOnly',
            `原摘录已移除，仅请求打开「${doc.title}」P.${page}`,
            routedTarget
          )
        );
      }
      return practiceV2Receipt(requestId, questionId, 'unavailable', '原摘录已移除', target);
    }
    const doc = store?.getDocument(excerpt.docId) ?? null;
    if (!doc) {
      return practiceV2Receipt(requestId, questionId, 'unavailable', '原文档已移除', target);
    }
    const page = Math.min(Math.max(1, target.page ?? excerpt.page), Math.max(1, doc.pageCount));
    const routedTarget: EvidenceTargetV2 = { ...target, docId: doc.id, page };
    if (!practiceV2NavigationLatest(requestId)) {
      return practiceV2Receipt(
        requestId,
        questionId,
        'superseded',
        '已由更新的来源定位请求取代',
        routedTarget
      );
    }
    return navigateTarget(
      practiceV2Receipt(
        requestId,
        questionId,
        'located',
        `已请求主工作台打开「${doc.title}」P.${page}`,
        routedTarget
      )
    );
  }
  if (target.kind === 'video_card') {
    if (!target.url) {
      return practiceV2Receipt(
        requestId,
        questionId,
        'unavailable',
        '没有为这条视频来源记录 URL',
        target
      );
    }
    const safe = sanitizeHttpUrl(target.url);
    if (!safe.ok) {
      return practiceV2Receipt(
        requestId,
        questionId,
        'blocked',
        '视频 URL 不安全',
        target,
        safe.reason
      );
    }
    if (!practiceV2NavigationLatest(requestId)) {
      return practiceV2Receipt(
        requestId,
        questionId,
        'superseded',
        '已由更新的来源定位请求取代',
        target
      );
    }
    const seconds = Number(target.seconds);
    return navigateTarget(
      practiceV2Receipt(
        requestId,
        questionId,
        'located',
        Number.isFinite(seconds)
          ? `已请求主工作台切回视频并跳到 ${formatMmss(seconds)}`
          : '已请求主工作台打开视频来源',
        target
      )
    );
  }
  return practiceV2Receipt(requestId, questionId, 'unavailable', '暂不支持该来源类型', target);
}

type PdfPptPageStore = {
  getExcerpt(id: string): { id: string; docId: string; page: number } | null;
  getDocument(id: string): { id: string; title: string; pageCount: number } | null;
};

function resolvePracticeV2ExportRoot(): string | null {
  if (!userDataDir) return null;
  const root = fs.realpathSync(userDataDir);
  const exportsDir = path.join(root, 'exports', 'practice-v2');
  let current = root;
  for (const segment of PRACTICE_V2_EXPORT_ROOT_SEGMENTS) {
    current = path.join(current, segment);
    const stat = fs.existsSync(current) ? fs.lstatSync(current) : null;
    if (!stat) return null;
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    if (fs.realpathSync(current) !== current) return null;
  }
  return fs.realpathSync(exportsDir);
}

async function revealPracticeV2Export(raw: unknown): Promise<RevealExportV2Result> {
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const exportId = typeof record.exportId === 'string' ? record.exportId.trim() : '';
  if (!validateExportIdV2(exportId) || !PRACTICE_V2_REVEAL_PATTERN.test(exportId)) {
    return { ok: false, blocked: true, error: '导出编号不合法' };
  }
  if (SILENT_E2E) {
    return { ok: false, blocked: true, error: '静默测试模式不打开系统文件管理器' };
  }
  const exportsRoot = resolvePracticeV2ExportRoot();
  if (!exportsRoot) return { ok: false, blocked: true, error: '导出目录不可用' };
  const finalDir = path.join(exportsRoot, exportId);
  const stat = fs.existsSync(finalDir) ? fs.lstatSync(finalDir) : null;
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
    return { ok: false, blocked: false, error: '导出包不存在' };
  }
  const real = fs.realpathSync(finalDir);
  if (!real.startsWith(`${exportsRoot}${path.sep}`)) {
    return { ok: false, blocked: true, error: '导出路径越界' };
  }
  try {
    desktop.showItemInFolder(real);
  } catch (error) {
    return {
      ok: false,
      blocked: false,
      error: error instanceof Error ? error.message : '无法打开导出目录'
    };
  }
  return { ok: true, path: real };
}

export interface AppQuitCoordinatorDeps {
  silent: boolean;
  getIsQuitting: () => boolean;
  setIsQuitting: (value: boolean) => void;
  flushWindows: () => Promise<boolean>;
  releaseWindows: () => void;
  flushDistillTail: () => Promise<void>;
  relaunch: () => void;
  quit: () => void;
  beginShutdown: () => void;
}

export interface AppQuitCoordinator {
  requestRelaunch: () => void;
  approveQuit: () => void;
  isQuitApproved: () => boolean;
  isRelaunchRequested: () => boolean;
  handleBeforeQuit: (event: { preventDefault(): void }) => void;
}

/**
 * Coordinates relaunch requests with Vault save-confirmation gating so a
 * cancelled quit aborts the relaunch and an approved quit schedules relaunch
 * at most once.
 */
export function createAppQuitCoordinator(deps: AppQuitCoordinatorDeps): AppQuitCoordinator {
  let vaultQuitApproved = false;
  let vaultQuitPending = false;
  let relaunchRequested = false;
  return {
    requestRelaunch() {
      relaunchRequested = true;
      deps.quit();
    },
    approveQuit() {
      vaultQuitApproved = true;
    },
    isQuitApproved() {
      return vaultQuitApproved;
    },
    isRelaunchRequested() {
      return relaunchRequested;
    },
    handleBeforeQuit(event) {
      if (!deps.silent && !vaultQuitApproved) {
        event.preventDefault();
        if (vaultQuitPending) return;
        vaultQuitPending = true;
        void (async () => {
          let approved = false;
          try {
            approved = await deps.flushWindows();
          } catch {
            approved = false;
          }
          if (!approved) {
            vaultQuitPending = false;
            relaunchRequested = false;
            deps.releaseWindows();
            return;
          }
          await deps.flushDistillTail();
          vaultQuitPending = false;
          vaultQuitApproved = true;
          deps.quit();
        })();
        return;
      }
      // W07: stop intake first, wait (bounded 6s) for active distill sessions /
      // tasks to persist via kernel.disposeAll(), and only then close SQLite.
      event.preventDefault();
      if (deps.getIsQuitting()) return;
      deps.setIsQuitting(true);
      if (relaunchRequested) {
        relaunchRequested = false;
        deps.relaunch();
      }
      deps.beginShutdown();
    }
  };
}

export interface StartupFailureDeps {
  crashGuard: Pick<CrashGuard, 'record'>;
  showErrorBox: (title: string, content: string) => void;
  approveQuit: () => void;
  quit: () => void;
}

export function handleStartupFailure(error: unknown, deps: StartupFailureDeps): void {
  deps.crashGuard.record('startup-failed', error);
  try {
    deps.showErrorBox('StudyDesk 启动失败', '初始化失败，请检查资料目录后重试。');
  } catch {
    /* Headless startup. */
  }
  deps.approveQuit();
  try {
    deps.quit();
  } catch (quitError) {
    deps.crashGuard.record('startup-quit-failed', quitError);
  }
}

let pendingQuitWindows: BrowserWindow[] = [];
const appQuitCoordinator = createAppQuitCoordinator({
  silent: SILENT_E2E,
  getIsQuitting: () => isQuitting,
  setIsQuitting: (value) => {
    isQuitting = value;
  },
  flushWindows: async () => {
    pendingQuitWindows = [...(runtime ? [runtime.win] : []), ...vaultModuleWindows];
    const results = await Promise.all(pendingQuitWindows.map(flushVaultWindow));
    return results.every(Boolean);
  },
  releaseWindows: () => {
    const windows = pendingQuitWindows;
    pendingQuitWindows = [];
    windows.forEach(releaseVaultWindow);
  },
  flushDistillTail: async () => {
    // P0-1: the same confirmed tail flush as a window close, BEFORE the
    // quit sets `isQuitting` (later chunks would be rejected). Rejecting new
    // starts is implicit: this path owns the single stop.
    let tail = null as DistillCloseFlushResult | null;
    distillTailFlushInProgress = true;
    startWebDistillRequestSeq += 1;
    const service = videoDistill?.service as VideoDistillSourceService | undefined;
    if (service) {
      try {
        tail = await flushActiveDistillTailForClose({
          service,
          timeoutMs: WINDOW_CLOSE_TAIL_FLUSH_TIMEOUT_MS
        });
      } catch (error) {
        appendLog('distill-quit-tail-flush-error', {
          message: error instanceof Error ? error.message : String(error)
        });
      }
    }
    if (tail?.timedOut) {
      appendLog('distill-quit-tail-incomplete', {
        taskId: tail.taskId,
        flushConfirmed: tail.flushConfirmed,
        drained: tail.drained,
        pendingChunks: tail.pendingChunks
      });
    }
    pendingQuitWindows = [];
  },
  relaunch: () => app.relaunch(),
  quit: () => app.quit(),
  beginShutdown: () => beginGracefulShutdown()
});
async function flushVaultWindow(win: BrowserWindow): Promise<boolean> {
  if (win.isDestroyed() || win.webContents.isDestroyed()) return false;
  try {
    const result = await Promise.race([
      win.webContents.executeJavaScript(
        "typeof window.__studyDeskFlushVault === 'function' ? window.__studyDeskFlushVault() : false",
        true
      ),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 10000))
    ]);
    return result === true;
  } catch {
    return false;
  }
}

export interface DistillCloseFlushDeps {
  service: VideoDistillSourceService;
  sendFlush?: (payload: RendererAudioFlushSendPayload) => void;
  timeoutMs?: number;
  log?: (type: string, data?: object) => void;
}

export interface DistillCloseFlushResult {
  /** True when no session needed a flush. */
  idle: boolean;
  taskId: string | null;
  flushConfirmed: boolean;
  drained: boolean;
  pendingChunks: number;
  timedOut: boolean;
}

/**
 * P0-1: the ONE graceful tail flush shared by window close and app quit.
 *
 * Once the main window is alive and the Vault approved the close:
 *  1. take an exact (task, captureSession) snapshot,
 *  2. reject new starts,
 *  3. ask the renderer for its final ring-buffer chunk and wait for the
 *     session-bound ACK,
 *  4. bounded-wait for that same session to persist every earlier queued
 *     chunk, then pause (not stop) the session so `interruptedAt` is kept and
 *     the task stays resumable on next launch.
 *
 * A timeout is reported as an unconfirmed tail (pending chunks kept on disk,
 * interrupted state retained) — never as a clean stop.
 */
export async function flushActiveDistillTailForClose(
  deps: DistillCloseFlushDeps
): Promise<DistillCloseFlushResult> {
  const timeoutMs =
    typeof deps.timeoutMs === 'number' && Number.isFinite(deps.timeoutMs) && deps.timeoutMs >= 0
      ? deps.timeoutMs
      : WINDOW_CLOSE_TAIL_FLUSH_TIMEOUT_MS;
  const log = deps.log ?? appendLog;
  const deadline = Date.now() + timeoutMs;
  const state = safeAutoCaptureState(deps.service);
  if (!state.active || !state.taskId) {
    return {
      idle: true,
      taskId: null,
      flushConfirmed: false,
      drained: true,
      pendingChunks: 0,
      timedOut: false
    };
  }
  const taskId = state.taskId;
  const captureSessionId = autoCaptureSessionIdOf(state);
  (
    deps.service as unknown as { setShutdownTailFlush?: (active: boolean) => void }
  ).setShutdownTailFlush?.(true);
  let flushConfirmed = false;
  if (state.captureAudio !== false) {
    const flush = await requestRendererAudioFlush(taskId, 'stop', {
      captureSessionId,
      timeoutMs: Math.min(RENDERER_AUDIO_FLUSH_TIMEOUT_MS, Math.max(0, deadline - Date.now())),
      ...(deps.sendFlush ? { send: deps.sendFlush } : {}),
      log
    });
    flushConfirmed = flush.ok;
  } else {
    flushConfirmed = true;
  }
  let drain = { drained: true, timedOut: false, pendingChunks: 0 };
  if (state.captureAudio !== false) {
    drain = await waitForDistillSessionDrain(
      deps.service,
      taskId,
      Math.max(0, deadline - Date.now()),
      log
    );
  }
  const timedOut = !flushConfirmed || !drain.drained;
  // Keep the interrupted/resumable marker: a shutdown is not an explicit
  // stop, so the task must stay continueable after restart.
  try {
    const pause = (
      deps.service as unknown as {
        pauseActiveSessionForWindowClose?: (input?: { tailConfirmed?: boolean }) => void;
      }
    ).pauseActiveSessionForWindowClose;
    if (typeof pause === 'function') {
      pause.call(deps.service, { tailConfirmed: !timedOut });
    } else {
      await deps.service.stopWebDistill({
      expectedTaskId: taskId,
      ...(captureSessionId ? { expectedCaptureSessionId: captureSessionId } : {})
    });
    }
  } catch (error) {
    log('distill-close-pause-error', {
      taskId,
      message: error instanceof Error ? error.message : String(error)
    });
  } finally {
    // Window-close on macOS leaves the app running; a re-opened workbench must
    // be able to start a fresh capture session afterwards.
    (
      deps.service as unknown as { setShutdownTailFlush?: (active: boolean) => void }
    ).setShutdownTailFlush?.(false);
  }
  return {
    idle: false,
    taskId,
    flushConfirmed,
    drained: drain.drained,
    pendingChunks: drain.pendingChunks,
    timedOut
  };
}

function safeAutoCaptureState(service: VideoDistillSourceService): {
  active: boolean;
  taskId: string | null;
  captureAudio?: boolean;
  captureSessionId?: string;
  sourceUrl?: string;
  mediaKey?: string | null;
} {
  try {
    return service.getAutoCaptureState() as {
      active: boolean;
      taskId: string | null;
      captureAudio?: boolean;
      captureSessionId?: string;
    };
  } catch (error) {
    appendLog('auto-capture-state-unavailable', {
      message: error instanceof Error ? error.message : String(error)
    });
    return { active: false, taskId: null };
  }
}

/**
 * P1-02: replacing a different live distill session must first run the
 * confirmed tail flush (bound to task/session/requestId), then stop it.
 */
async function stopActiveDistillForReplacement(
  service: VideoDistillSourceService
): Promise<void> {
  const state = safeAutoCaptureState(service);
  if (!state.active || !state.taskId) return;
  const taskId = state.taskId;
  const expectedCaptureSessionId = autoCaptureSessionIdOf(state);
  if (state.captureAudio !== false) {
    const flush = await requestRendererAudioFlush(taskId, 'stop', {
      captureSessionId: expectedCaptureSessionId,
      timeoutMs: RENDERER_AUDIO_FLUSH_TIMEOUT_MS
    });
    await waitForDistillSessionDrain(service, taskId, LESSON_DRAIN_TIMEOUT_MS);
    if (!flush.ok) toast('info', DISTILL_TAIL_CONFIRM_TIMEOUT_TEXT);
  }
  try {
    await service.stopWebDistill({
      expectedTaskId: taskId,
      ...(expectedCaptureSessionId ? { expectedCaptureSessionId } : {})
    });
  } catch (error) {
    appendLog('distill-replace-stop-error', {
      taskId,
      message: error instanceof Error ? error.message : String(error)
    });
  }
}
function releaseVaultWindow(win: BrowserWindow): void {
  if (!win.isDestroyed() && !win.webContents.isDestroyed())
    void win.webContents
      .executeJavaScript('window.__studyDeskReleaseVault?.()', true)
      .catch(() => undefined);
}
export function guardVaultWindowClose(
  win: BrowserWindow,
  options: { beforeClose?: () => Promise<boolean> } = {}
): void {
  win.webContents.on('will-prevent-unload', () => releaseVaultWindow(win));
  let approved = false;
  let pending = false;
  win.on('close', (event) => {
    if (SILENT_E2E || appQuitCoordinator.isQuitApproved() || approved) return;
    event.preventDefault();
    if (pending) return;
    pending = true;
    void (async () => {
      const result = await flushVaultWindow(win);
      pending = false;
      if (!result) {
        releaseVaultWindow(win);
        return;
      }
      // Only after the Vault consented does the pre-close tail flush run, so a
      // denied close never stops the still-active recording session.
      if (options.beforeClose) {
        let proceed = false;
        try {
          proceed = (await options.beforeClose()) !== false;
        } catch (error) {
          appendLog('window-close-before-close-error', {
            message: error instanceof Error ? error.message : String(error)
          });
          proceed = true;
        }
        if (!proceed) {
          releaseVaultWindow(win);
          return;
        }
      }
      if (!win.isDestroyed()) {
        approved = true;
        win.close();
        approved = false;
      }
    })();
  });
}

function createModuleBrowserWindow(moduleId: ModuleId): BrowserWindow {
  if (!isModuleEnabledForWindow(moduleId)) {
    throw new Error('该模块已在设置中隐藏');
  }
  // The practice module intentionally omits a custom partition so it shares
  // the main window's session/localStorage for the UI-version preference.
  const workArea = process.platform === 'win32' ? screen.getPrimaryDisplay().workArea : null;
  const moduleWindow = new BrowserWindow({
    width: workArea ? Math.min(1180, workArea.width) : 1180,
    height: workArea ? Math.min(820, workArea.height) : 820,
    minWidth: workArea ? Math.min(820, workArea.width) : 820,
    minHeight: workArea ? Math.min(560, workArea.height) : 560,
    autoHideMenuBar: process.platform === 'win32',
    show: false,
    paintWhenInitiallyHidden: true,
    backgroundColor: '#faf6ef',
    icon: WINDOW_ICON,
    title: 'StudyDesk',
    titleBarStyle:
      process.platform === 'darwin'
        ? 'hiddenInset'
        : process.platform === 'win32'
          ? 'hidden'
          : 'default',
    titleBarOverlay:
      process.platform === 'win32'
        ? { color: '#faf6ef', symbolColor: '#2b2722', height: 44 }
        : undefined,
    trafficLightPosition: process.platform === 'darwin' ? { x: 14, y: 15 } : undefined,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'app.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false
    }
  });
  if (process.platform === 'win32') moduleWindow.setMenuBarVisibility(false);
  if (moduleId === 'vault') guardVaultWindowClose(moduleWindow);
  wireWorkbenchLinkOpening(moduleWindow.webContents);
  // Audit #06 P1-02: a detached window may only stay on its creation-time
  // module entry, and its IPC role is fixed to that same module id.
  const moduleWebContentsId = moduleWindow.webContents.id;
  moduleRoleByWebContentsId.set(moduleWebContentsId, moduleId);
  installLocalShellNavigationPolicy(moduleWindow.webContents, 'workbench', [moduleId], {
    requireModule: true
  });
  moduleWindows.add(moduleWindow);
  if (moduleId === 'vault') vaultModuleWindows.add(moduleWindow);
  moduleWindow.once('closed', () => {
    moduleRoleByWebContentsId.delete(moduleWebContentsId);
    moduleWindows.delete(moduleWindow);
    vaultModuleWindows.delete(moduleWindow);
    maybeDestroyBgRecorderIfNoVisibleWindows();
  });
  moduleWindow.webContents.once('destroyed', () => {
    moduleRoleByWebContentsId.delete(moduleWebContentsId);
  });
  moduleWindow.once('ready-to-show', () => {
    if (!SILENT_E2E) moduleWindow.show();
  });
  crashGuard.guardWebContents(moduleWindow.webContents, `module:${moduleId}`, (info) => {
    appendLog('module-window-recover', info);
  });
  try {
    void moduleWindow.webContents.setVisualZoomLevelLimits(1, 3).catch(() => undefined);
  } catch {
    // ignore
  }
  try {
    moduleWindow.webContents.setZoomFactor(readLiveUiZoomFactor());
  } catch {
    // ignore
  }
  moduleWindow.webContents.once('did-finish-load', () => {
    try {
      if (moduleWindow.isDestroyed() || moduleWindow.webContents.isDestroyed()) return;
      moduleWindow.webContents.setZoomFactor(readLiveUiZoomFactor());
    } catch {
      // ignore
    }
  });
  if (moduleId === 'practice') {
    // The detached practice window shares the main window's session. Push the
    // latest state once its renderer is ready, without any forced focus.
    moduleWindow.webContents.once('did-finish-load', () => {
      try {
        if (!moduleWindow.isDestroyed() && !moduleWindow.webContents.isDestroyed()) {
          moduleWindow.webContents.send(IPC.State, buildState());
        }
      } catch {
        // The normal broadcast will retry on the next state change.
      }
    });
  }
  moduleWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const resolution = resolveShellWindowShortcut(
      input,
      settings.shortcuts,
      process.platform,
      {
        captureActive: isShortcutCaptureActive(moduleWindow.webContents),
        modalOpen: isShortcutModalOpenForMain()
      },
      moduleId === 'pdf'
    );
    if (!resolution) return;
    event.preventDefault();
    executeShortcutDispatchForMain(resolution, moduleWindow.webContents);
  });
  moduleWindow.webContents.on('did-start-navigation', () => {
    shortcutCaptureController.end(moduleWebContentsId, 'navigation');
  });
  moduleWindow.on('blur', () => {
    shortcutCaptureController.end(moduleWebContentsId, 'blur');
  });
  moduleWindow.webContents.once('destroyed', () => {
    shortcutCaptureController.end(moduleWebContentsId, 'destroyed');
  });
  void moduleWindow.loadFile(path.join(RENDERER_DIR, 'index.html'), {
    query: { module: String(moduleId) }
  });
  return moduleWindow;
}

function focusMainWindow(win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createWindow(): void {
  if (runtime && !runtime.win.isDestroyed()) {
    if (pendingSecondInstanceFocus && !SILENT_E2E) {
      pendingSecondInstanceFocus = false;
      focusMainWindow(runtime.win);
    }
    return;
  }
  if (creatingMainWindow) return;
  creatingMainWindow = true;
  try {
  beginWorkspaceDocument('main-window-created');
  const workArea =
    process.platform === 'win32' && !E2E ? screen.getPrimaryDisplay().workArea : null;
  const win = new BrowserWindow({
    width: workArea ? Math.min(1440, workArea.width) : 1440,
    height: workArea ? Math.min(900, workArea.height) : 900,
    minWidth: workArea ? Math.min(820, workArea.width) : 820,
    minHeight: workArea ? Math.min(560, workArea.height) : 560,
    autoHideMenuBar: process.platform === 'win32',
    // Silent evidence capture uses a deterministic 1440x900 logical viewport
    // even on smaller workstation displays; production keeps normal clamping.
    enableLargerThanScreen: E2E,
    show: false,
    paintWhenInitiallyHidden: true,
    backgroundColor: '#faf6ef',
    icon: WINDOW_ICON,
    title: 'StudyDesk',
    titleBarStyle:
      process.platform === 'darwin'
        ? 'hiddenInset'
        : process.platform === 'win32'
          ? 'hidden'
          : 'default',
    titleBarOverlay:
      process.platform === 'win32'
        ? { color: '#fffdf9', symbolColor: '#2b2722', height: 44 }
        : undefined,
    trafficLightPosition: process.platform === 'darwin' ? { x: 14, y: 15 } : undefined,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'app.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false
    }
  });

  const winWebContentsId = win.webContents.id;
  if (process.platform === 'win32') win.setMenuBarVisibility(false);
  const courseSession = session.fromPartition(PARTITION);
  const courseView = new WebContentsView({
    webPreferences: {
      partition: PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required'
    }
  });
  const selectorView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'selector.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      transparent: true,
      backgroundThrottling: false
    }
  });
  selectorView.setBackgroundColor('#00000000');
  selectorView.setVisible(false);

  win.contentView.addChildView(courseView);
  win.contentView.addChildView(selectorView);

  runtime = {
    win,
    courseView,
    selectorView,
    courseSession
  };
  try {
    courseView.webContents.setAudioMuted(outputMuted);
  } catch {
    // Initial mute is best-effort; capture state is reconciled on audio reports.
  }
  const localWindowManager = new WindowManager({
    window: win,
    courseView,
    selectorView,
    topbarHeight: TOPBAR_HEIGHT,
    courseRatio: COURSE_RATIO,
    createModuleWindow: (moduleId) => createModuleBrowserWindow(moduleId),
    isModuleVisible: (moduleId) => isModuleEnabledForWindow(moduleId),
    moduleWindows: moduleWindowRegistry,
    silent: SILENT_E2E
  });
  windowManager = localWindowManager;

  const initialUiZoom = clampUiZoom(config.uiZoomFactor ?? 1);
  const initialCourseZoom = clampCourseZoom(config.courseZoomFactor ?? 1);
  try {
    void win.webContents.setVisualZoomLevelLimits(1, 3).catch(() => undefined);
    void courseView.webContents.setVisualZoomLevelLimits(1, 3).catch(() => undefined);
  } catch {
    // Visual zoom limits are best-effort; classic zoom still works.
  }
  try {
    win.webContents.setZoomFactor(initialUiZoom);
    courseView.webContents.setZoomFactor(initialCourseZoom);
  } catch {
    // The pages restore their zoom factors again once they finish loading.
  }
  lastSyncedUiZoom = initialUiZoom;
  windowManager.setUiZoomFactor(initialUiZoom);
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const resolution = resolveShellWindowShortcut(
      input,
      settings.shortcuts,
      process.platform,
      {
        captureActive: isShortcutCaptureActive(win.webContents),
        modalOpen: isShortcutModalOpenForMain()
      },
      false
    );
    if (!resolution) return;
    event.preventDefault();
    executeShortcutDispatchForMain(resolution, win.webContents);
  });
  win.webContents.on('did-start-navigation', () => {
    shortcutCaptureController.end(winWebContentsId, 'navigation');
  });
  win.on('blur', () => {
    shortcutCaptureController.end(winWebContentsId, 'blur');
  });
  win.webContents.once('destroyed', () => {
    shortcutCaptureController.end(winWebContentsId, 'destroyed');
  });
  win.webContents.on('zoom-changed', (_event, direction) => {
    adjustZoom('ui', direction === 'out' ? 'out' : 'in');
  });
  courseView.webContents.on('zoom-changed', (_event, direction) => {
    adjustZoom('course', direction === 'out' ? 'out' : 'in');
  });

  guardVaultWindowClose(win, {
    beforeClose: async () => {
      const service = videoDistill?.service as VideoDistillSourceService | undefined;
      if (!service || service.getAutoCaptureState().active !== true) return true;
      // P0-1: with the main window alive and Vault consent granted, flush the
      // exact session's tail BEFORE unload removes the renderer's ring buffer.
      distillTailFlushInProgress = true;
      startWebDistillRequestSeq += 1;
      try {
        const result = await flushActiveDistillTailForClose({ service });
        if (result.timedOut) toast('info', DISTILL_TAIL_CONFIRM_TIMEOUT_TEXT);
      } finally {
        // macOS keeps the app alive after the last window closes; a re-opened
        // workbench must be able to start a NEW distillation.
        distillTailFlushInProgress = false;
      }
      return true;
    }
  });
  wireWorkbenchLinkOpening(win.webContents);
  // Audit #06 P1-02: the main workbench is the bare entry only; it can never
  // navigate itself into a detached module role.
  installLocalShellNavigationPolicy(win.webContents, 'workbench', []);
  crashGuard.guardWebContents(win.webContents, 'ui', (info) => {
    appendLog('ui-webcontents-recover', info);
    if (info.kind === 'render-process-gone') {
      invalidateDistillRendererTail('ui-crash-guard');
      // W04/W06: a crashed shell renderer must not leave selection or grabbing locked.
      resetSelectionState('ui-render-gone', { focusMain: false });
      cancelPendingAudioGrab('ui-render-gone');
      setTimeout(() => {
        if (!runtime || runtime.win.isDestroyed() || runtime.win.webContents.isDestroyed()) return;
        try {
          runtime.win.webContents.reload();
        } catch {
          // ignore
        }
      }, 600);
    }
  });
  crashGuard.guardWebContents(courseView.webContents, 'course', (info) => {
    appendLog('course-webcontents-recover', info);
    if (info.kind === 'render-process-gone') {
      toast('error', `媒体页渲染进程异常（${info.reason}），正在尝试恢复`);
      setTimeout(() => {
        if (!runtime || runtime.courseView.webContents.isDestroyed()) return;
        try {
          runtime.courseView.webContents.reload();
        } catch {
          // ignore
        }
      }, 600);
    } else {
      toast('info', '媒体页暂时无响应，稍候会自动恢复');
    }
  });
  crashGuard.guardWebContents(selectorView.webContents, 'selector', (info) => {
    appendLog('selector-webcontents-recover', info);
    // W04: selector crash / hang must never keep the next `S` locked.
    recoverSelectorView(`selector-${info.kind}`);
  });

  win.webContents.on('did-start-loading', () => {
    // Astra #02-08: an in-place renderer reload discards the previous tail
    // confirmation window before the new chunk generation starts.
    // Audit #06 P1-04: reload keeps the same WebContents id, so the old
    // display-media intent must be cleared synchronously and cannot be
    // reused until the new document reports again.
    beginWorkspaceDocument('renderer-did-start-loading');
    invalidateDistillRendererTail('renderer-reload');
    cancelPendingAudioGrab('renderer-reload');
    windowManager?.resetDomBounds();
  });
  win.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) {
      beginWorkspaceDocument('renderer-main-frame-navigation');
    }
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    beginWorkspaceDocument(`renderer-gone:${details?.reason ?? 'unknown'}`);
    invalidateDistillRendererTail(`ui-render-gone:${details?.reason ?? 'unknown'}`);
    resetSelectionState('ui-render-gone', { focusMain: false });
    cancelPendingAudioGrab(`ui-render-gone:${details?.reason ?? 'unknown'}`);
  });
  selectorView.webContents.on('render-process-gone', (_event, details) => {
    recoverSelectorView(`selector-render-gone:${details?.reason ?? 'unknown'}`);
  });
  selectorView.webContents.on('unresponsive', () => {
    recoverSelectorView('selector-unresponsive');
  });

  win.on('resize', layoutViews);
  win.on('closed', () => {
    // W04: closing the main window mid-selection clears the orphaned state.
    resetSelectionState('main-window-closed', { focusMain: false });
    cancelPendingAudioGrab('main-window-closed');
    try {
      videoDistill?.service.pauseActiveSessionForWindowClose?.();
    } catch (error) {
      appendLog('distill-window-close-pause-error', {
        message: error instanceof Error ? error.message : String(error)
      });
    }
    // P1-03: a rebuilt shell must re-report its intent before media is served.
    const isCurrentWindow = runtime?.win === win;
    if (isCurrentWindow) {
      clearLiveCaptureIntent('main-window-closed');
      webCapture?.detach();
    }
    localWindowManager.dispose({ keepModuleWindows: true });
    for (const view of [courseView, selectorView]) {
      try {
        if (!view.webContents.isDestroyed()) view.webContents.close();
      } catch { /* The host window may already have destroyed its views. */ }
    }
    if (windowManager === localWindowManager) windowManager = null;
    if (isCurrentWindow) {
      runtime = null;
      prepareQueueScheduler?.notifyForegroundPlatform(null);
    }
    maybeDestroyBgRecorderIfNoVisibleWindows();
  });
  win.once('ready-to-show', () => {
    if (!SILENT_E2E) win.show();
  });

  wireCourseEvents(courseView);
  installCourseNavigationPolicy(courseView.webContents);
  installLocalShellNavigationPolicy(selectorView.webContents, 'selector');
  installPermissionHandlers(courseSession, 'course');
  installDisplayMediaHandler(courseSession, 'persist:course');
  installPermissionHandlers(session.defaultSession, 'default');
  installDisplayMediaHandler(session.defaultSession, 'default');

  selectorView.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'Escape') {
      event.preventDefault();
      cancelSelection();
    }
  });

  void win.loadFile(path.join(RENDERER_DIR, 'index.html'));
  void selectorView.webContents.loadFile(path.join(RENDERER_DIR, 'selector.html'));
  webCapture?.attach();
  webCapture?.setZoomFactor(clampCourseZoom(config.courseZoomFactor ?? 1));

  // Preserve the last address as inert metadata; navigation requires an explicit user action.
  (courseState as CourseState & { lastCourseUrl?: string }).lastCourseUrl =
    parseCourseArg(process.argv) ?? process.env.STUDYDESK_COURSE_URL ?? config.lastCourseUrl;
  void courseView.webContents.loadFile(START_PAGE);
  win.webContents.once('did-finish-load', () => {
    restoreUiZoomAfterLoad();
    broadcastState();
    broadcastCards();
  });
  if (pendingSecondInstanceFocus && !SILENT_E2E) {
    pendingSecondInstanceFocus = false;
    focusMainWindow(win);
  }
  } finally {
    creatingMainWindow = false;
  }
}

const DISTILL_AUDIO_SPLIT_REASONS: ReadonlyArray<DistillAudioSplitReason> = [
  'interval',
  'seek_forward',
  'seek_backward',
  'pause',
  'rate_change',
  'lesson_switch',
  'media_switch',
  'stop'
];

function optionalFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/** P0-3/R6: renderer-echoed capture session + flush request ids alongside the frozen IPC payload. */
export type DistillAudioChunkPayloadWithSession = DistillAudioChunkPayload & {
  captureSessionId?: string;
  flushRequestId?: string;
};

export function toDistillAudioChunkPayload(
  raw: unknown
): DistillAudioChunkPayloadWithSession | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const taskId = typeof record.taskId === 'string' ? record.taskId.trim() : '';
  if (!taskId) return null;
  const rawWav = record.wav;
  let wav: Uint8Array;
  if (rawWav instanceof Uint8Array) wav = rawWav;
  else if (rawWav instanceof ArrayBuffer) wav = new Uint8Array(rawWav);
  else if (Array.isArray(rawWav)) wav = Uint8Array.from(rawWav as number[]);
  else return null;
  const durationSeconds = Number(record.durationSeconds);
  if (!Number.isFinite(durationSeconds)) return null;
  const windowEndSeconds = Number(record.windowEndSeconds);
  const sampleRate = Number(record.sampleRate);
  const videoStartSeconds = optionalFiniteNumber(record.videoStartSeconds);
  const videoEndSeconds = optionalFiniteNumber(record.videoEndSeconds);
  const rateValue = optionalFiniteNumber(record.playbackRate);
  const chunkSeqValue = optionalFiniteNumber(record.chunkSeq);
  const rawSplitReason = record.splitReason;
  const splitReason: DistillAudioSplitReason | undefined =
    typeof rawSplitReason === 'string' &&
    DISTILL_AUDIO_SPLIT_REASONS.includes(rawSplitReason as DistillAudioSplitReason)
      ? (rawSplitReason as DistillAudioSplitReason)
      : undefined;
  const courseUrl =
    typeof record.courseUrl === 'string' && record.courseUrl.trim()
      ? record.courseUrl.trim()
      : undefined;
  const captureSessionId =
    typeof record.captureSessionId === 'string' && record.captureSessionId.trim()
      ? record.captureSessionId.trim()
      : undefined;
  const flushRequestId =
    typeof record.flushRequestId === 'string' && record.flushRequestId.trim()
      ? record.flushRequestId.trim()
      : undefined;
  const mediaKey =
    typeof record.mediaKey === 'string' && record.mediaKey.trim()
      ? record.mediaKey.trim()
      : undefined;
  const quarantineEpochValue = optionalFiniteNumber(record.quarantineEpoch);
  return {
    taskId,
    wav,
    durationSeconds,
    windowEndSeconds: Number.isFinite(windowEndSeconds) ? windowEndSeconds : durationSeconds,
    sampleRate: Number.isFinite(sampleRate) ? sampleRate : 16000,
    final: record.final === true,
    ...(videoStartSeconds !== undefined ? { videoStartSeconds } : {}),
    ...(videoEndSeconds !== undefined ? { videoEndSeconds } : {}),
    ...(rateValue !== undefined ? { playbackRate: rateValue } : {}),
    ...(splitReason !== undefined ? { splitReason } : {}),
    ...(chunkSeqValue !== undefined ? { chunkSeq: Math.trunc(chunkSeqValue) } : {}),
    ...(courseUrl !== undefined ? { courseUrl } : {}),
    ...(mediaKey !== undefined ? { mediaKey } : {}),
    ...(quarantineEpochValue !== undefined ? { quarantineEpoch: quarantineEpochValue } : {}),
    ...(captureSessionId !== undefined ? { captureSessionId } : {}),
    ...(flushRequestId !== undefined ? { flushRequestId } : {})
  };
}

export type RendererAudioFlushOutcome = { ok: true; flushed: true } | { ok: false; timedOut: true };

export type RendererAudioFlushReason = 'lesson_switch' | 'media_switch' | 'stop';

export type RendererAudioFlushAck = {
  taskId: string;
  captureSessionId?: string;
  flushRequestId?: string;
};

export type RendererAudioFlushSendPayload =
  DistillAudioFlushPayload | { taskId: string; reason: RendererAudioFlushReason };

export interface RequestRendererAudioFlushOptions {
  timeoutMs?: number;
  /** Active capture session; binds the waiter to (taskId, captureSessionId, flushRequestId). */
  captureSessionId?: string;
  /** Media identity of the segment being closed (old video on a feed switch). */
  mediaKey?: string;
  /** Discard this many trailing ms that may already belong to the new video. */
  trimTailMs?: number;
  /** Deterministic override for tests; production always generates a fresh UUID. */
  flushRequestId?: string;
  send?: (payload: RendererAudioFlushSendPayload) => void;
  log?: (type: string, data?: object) => void;
}

export const DISTILL_TAIL_CONFIRM_TIMEOUT_TEXT =
  '尾音确认超时，最后数秒音频可能仍在传输或尚未确认落盘，可在待蒸馏抽屉核对或补录';

/** P1-2: reads the active capture session id exposed by getAutoCaptureState(). */
export function autoCaptureSessionIdOf(state: unknown): string | undefined {
  const raw = (state as { captureSessionId?: unknown } | null | undefined)?.captureSessionId;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

/**
 * P1-02: pure validation of an explicit resume request against a live page
 * identity. Returns an error string only when the two provably conflict (or
 * the task is gone); a missing live identity defers to the service.
 */
export function validateExplicitResumeIdentity(input: {
  resumeTaskId?: string | null;
  task: { sourceUrl?: string | null; mediaKey?: string | null } | null;
  live: { url?: string | null; mediaKey?: string | null; videoId?: string | null } | null;
}): string | null {
  const resumeTaskId = typeof input.resumeTaskId === 'string' ? input.resumeTaskId.trim() : '';
  if (!resumeTaskId) return null;
  if (!input.task) return `指定的续蒸任务不存在：${resumeTaskId}`;
  const requested = normalizeDistillVideoIdentity({
    url: input.task.sourceUrl ?? '',
    mediaKey: input.task.mediaKey ?? null
  });
  const live = normalizeDistillVideoIdentity({
    url: input.live?.url ?? '',
    mediaKey: input.live?.mediaKey ?? null,
    videoId: input.live?.videoId ?? null
  });
  if (!live.url && !live.mediaKey && !live.videoId) return null;
  return isSameDistillVideoIdentity(requested, live)
    ? null
    : '指定的续蒸任务与当前页面视频身份不一致，已拒绝启动';
}

export function buildRendererAudioFlushPayload(
  taskId: string,
  reason: RendererAudioFlushReason,
  captureSessionId?: string,
  flushRequestId: string = crypto.randomUUID(),
  options: { mediaKey?: string; trimTailMs?: number } = {}
): DistillAudioFlushPayload {
  return {
    taskId,
    reason,
    flushRequestId,
    ...(captureSessionId ? { captureSessionId } : {}),
    ...(options.mediaKey ? { mediaKey: options.mediaKey } : {}),
    ...(typeof options.trimTailMs === 'number' && options.trimTailMs > 0
      ? { trimTailMs: options.trimTailMs }
      : {})
  };
}

/**
 * Audit #06 P1-10: register the issued flush id with the live capture session
 * before the renderer sees it, so an empty final tail also carries a
 * verifiable renderer generation (and a post-reload replay stays stale).
 */
function registerRendererAudioFlushPayload(payload: DistillAudioFlushPayload): void {
  const service = videoDistillSourceService();
  if (typeof service?.registerRendererAudioFlush !== 'function') return;
  try {
    service.registerRendererAudioFlush({
      taskId: payload.taskId,
      captureSessionId: payload.captureSessionId,
      flushRequestId: payload.flushRequestId
    });
  } catch (error) {
    appendLog('renderer-audio-flush-register-error', {
      taskId: payload.taskId,
      message: error instanceof Error ? error.message : String(error)
    });
  }
}

function normalizeFlushId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * P1-2: a flush waiter is bound to the exact (taskId, captureSessionId,
 * flushRequestId) tuple. A stale session's replay or an ACK that lacks the
 * bound ids never releases it.
 */
export function distillAudioFlushAckMatches(
  waiter: { taskId: string; captureSessionId?: string; flushRequestId?: string },
  ack: RendererAudioFlushAck
): boolean {
  if (ack.taskId !== waiter.taskId) return false;
  if (waiter.captureSessionId !== undefined && ack.captureSessionId !== waiter.captureSessionId) {
    return false;
  }
  if (waiter.flushRequestId !== undefined && ack.flushRequestId !== waiter.flushRequestId) {
    return false;
  }
  return true;
}

function waitForDistillAudioFlush(
  target: { taskId: string; captureSessionId?: string; flushRequestId?: string },
  timeoutMs: number
): Promise<RendererAudioFlushOutcome> {
  return new Promise<RendererAudioFlushOutcome>((resolve) => {
    const previous = audioFlushWaiter;
    if (previous) {
      clearTimeout(previous.timer);
      audioFlushWaiter = null;
      previous.resolve({ ok: false, timedOut: true });
    }
    const waiter: NonNullable<typeof audioFlushWaiter> = {
      taskId: target.taskId,
      ...(target.captureSessionId !== undefined
        ? { captureSessionId: target.captureSessionId }
        : {}),
      ...(target.flushRequestId !== undefined ? { flushRequestId: target.flushRequestId } : {}),
      resolve,
      timer: setTimeout(() => {
        if (audioFlushWaiter === waiter) {
          audioFlushWaiter = null;
          resolve({ ok: false, timedOut: true });
        }
      }, timeoutMs)
    };
    audioFlushWaiter = waiter;
  });
}

/** Resolves the pending flush waiter with a confirmed ACK (final chunk persisted). */
export function completeDistillAudioFlush(ack: string | RendererAudioFlushAck): boolean {
  const waiter = audioFlushWaiter;
  if (!waiter) return false;
  const payload: RendererAudioFlushAck =
    typeof ack === 'string'
      ? { taskId: ack }
      : ack && typeof ack === 'object'
        ? ack
        : { taskId: '' };
  if (!distillAudioFlushAckMatches(waiter, payload)) return false;
  clearTimeout(waiter.timer);
  audioFlushWaiter = null;
  waiter.resolve({ ok: true, flushed: true });
  return true;
}

/**
 * R2: ask the renderer to flush its audio ring buffer and wait (bounded, 600ms
 * default) for the confirmed final chunk. A timeout is reported as
 * `{ ok: false, timedOut: true }` — never as a successful flush.
 */
export async function requestRendererAudioFlush(
  taskId: string,
  reason: RendererAudioFlushReason,
  options: RequestRendererAudioFlushOptions = {}
): Promise<RendererAudioFlushOutcome> {
  const timeoutMs =
    typeof options.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs >= 0
      ? options.timeoutMs
      : RENDERER_AUDIO_FLUSH_TIMEOUT_MS;
  const captureSessionId = normalizeFlushId(options.captureSessionId);
  // Every session-bound flush gets its own request id; only legacy callers
  // without a capture session context stay taskId-scoped.
  const flushRequestId = captureSessionId
    ? (normalizeFlushId(options.flushRequestId) ?? crypto.randomUUID())
    : undefined;
  const payload: RendererAudioFlushSendPayload =
    flushRequestId !== undefined
      ? buildRendererAudioFlushPayload(taskId, reason, captureSessionId, flushRequestId, {
          mediaKey: options.mediaKey,
          trimTailMs: options.trimTailMs
        })
      : { taskId, reason };
  const send =
    options.send ??
    ((flush: RendererAudioFlushSendPayload) => {
      sendToUi(IPC.DistillAudioFlush, flush);
    });
  const log = options.log ?? appendLog;
  if (flushRequestId !== undefined) {
    registerRendererAudioFlushPayload(payload as DistillAudioFlushPayload);
  }
  // Install the waiter before sending so an immediate renderer ACK cannot race past it.
  const pending = waitForDistillAudioFlush({ taskId, captureSessionId, flushRequestId }, timeoutMs);
  send(payload);
  const outcome = await pending;
  if (outcome.ok) {
    log('renderer-audio-flush-confirmed', {
      taskId,
      reason,
      flushed: true,
      ...(captureSessionId !== undefined ? { captureSessionId } : {}),
      ...(flushRequestId !== undefined ? { flushRequestId } : {})
    });
  } else {
    log('renderer-audio-flush-timeout', {
      taskId,
      reason,
      timedOut: true,
      timeoutMs,
      ...(captureSessionId !== undefined ? { captureSessionId } : {}),
      ...(flushRequestId !== undefined ? { flushRequestId } : {}),
      message: `等待渲染进程确认音频 flush 超时（${timeoutMs}ms），未收到 final 音频分片`
    });
  }
  return outcome;
}

/**
 * Round 1 P0-2: bounded wait for the distill service to drain its in-flight
 * audio queue after the renderer flushed the tail chunk.
 *
 * P1-2: always resolves with an explicit typed drain status — a timeout is
 * never reported as a successful drain.
 */
export interface AudioDrainStatus {
  drained: boolean;
  timedOut: boolean;
  pendingChunks: number;
}

const UNKNOWN_DRAIN_STATUS: AudioDrainStatus = {
  drained: false,
  timedOut: true,
  pendingChunks: -1
};

export function normalizeAudioDrainStatus(value: unknown): AudioDrainStatus {
  if (value && typeof value === 'object') {
    const record = value as {
      drained?: unknown;
      timedOut?: unknown;
      pendingChunks?: unknown;
    };
    const pendingRaw = Number(record.pendingChunks);
    const hasPending = typeof record.pendingChunks === 'number' && Number.isFinite(pendingRaw);
    const pendingChunks = hasPending ? Math.max(0, Math.trunc(pendingRaw)) : 0;
    if (typeof record.drained === 'boolean' || hasPending) {
      const drained = record.drained === true && pendingChunks === 0;
      return {
        drained,
        timedOut: record.timedOut === true || !drained,
        pendingChunks
      };
    }
  }
  return { drained: true, timedOut: false, pendingChunks: 0 };
}

interface DrainCapableService {
  waitForSessionAudioDrain?(taskId: string, timeoutMs?: number): Promise<unknown>;
}

export async function waitForDistillSessionDrain(
  service: VideoDistillServiceApi,
  taskId: string,
  timeoutMs: number,
  log: (type: string, data?: object) => void = appendLog
): Promise<AudioDrainStatus> {
  const drainApi = service as DrainCapableService;
  if (typeof drainApi.waitForSessionAudioDrain !== 'function') {
    return { drained: true, timedOut: false, pendingChunks: 0 };
  }
  try {
    let timedOut = false;
    const raced = await Promise.race([
      Promise.resolve(drainApi.waitForSessionAudioDrain(taskId, timeoutMs)),
      sleep(timeoutMs + 400).then(() => {
        timedOut = true;
        return undefined;
      })
    ]);
    if (timedOut) {
      log('distill-session-drain-timeout', { taskId, timeoutMs });
      return { ...UNKNOWN_DRAIN_STATUS };
    }
    const status = normalizeAudioDrainStatus(raced);
    if (!status.drained) {
      log('distill-session-drain-incomplete', {
        taskId,
        drained: status.drained,
        timedOut: status.timedOut,
        pendingChunks: status.pendingChunks,
        timeoutMs
      });
    }
    return status;
  } catch (error) {
    // A drain error must not block sealing; the service records its own gaps.
    log('distill-session-drain-error', {
      taskId,
      message: error instanceof Error ? error.message : String(error)
    });
    return { ...UNKNOWN_DRAIN_STATUS };
  }
}

/**
 * Wave 2 strict sender check for task source / Vault media IPC: only the main
 * workbench or a registered module window may act, and only from its top frame.
 */
function isTrustedWorkbenchFrameSender(event: IpcMainInvokeEvent): boolean {
  const sender = event?.sender;
  if (!sender) return false;
  const mainContents = runtime?.win && !runtime.win.isDestroyed() ? runtime.win.webContents : null;
  const isMainWindow = Boolean(mainContents) && sender === mainContents;
  const isModuleWindow = Array.from(moduleWindows).some((win) => win.webContents === sender);
  if (!isMainWindow && !isModuleWindow) return false;
  return event.senderFrame != null && event.senderFrame === sender.mainFrame;
}

function normalizeTaskIdList(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    ids.push(trimmed);
  }
  return ids;
}

type VideoDistillSourceService = VideoDistillServiceApi & {
  /** P1-10: mirror a human frame deletion into the live pool/counters. */
  syncManualFrameDeletion?: (taskId: string, cardId: string) => boolean;
  /**
   * Astra #02-07: resolve the ASR provider locked by the card's owning task so
   * a single-card retry never silently routes a local task to a remote engine.
   */
  resolveCardAsrProviderForRetry?: (
    cardId: string,
    options?: { taskIdHint?: string | null }
  ) => {
    ok: boolean;
    ownership?: CardAsrOwnership;
    provider?: AsrProvider;
    taskId?: string | null;
    reason?: string;
    error?: string;
    binding?: CardAudioRetryBinding;
  };
  /** Astra #02-08: invalidate the previous renderer's tail-confirmation window. */
  noteRendererReloaded?: () => number;
  /** Astra #06 P1-10: bind an issued flush id to the current renderer generation. */
  registerRendererAudioFlush?: (input: {
    taskId?: string;
    captureSessionId?: string;
    flushRequestId?: string;
  }) => boolean;
  /** Astra #02-09: keep an auto-finalize-off session resumable after a lesson switch. */
  suspendSessionForLessonSwitch?: (taskId: string) => boolean;
  resolveTaskVideoTarget?: (taskId: string) => {
    ok: boolean;
    absPath: string | null;
    displayName: string | null;
    missing: boolean;
    error?: string;
  };
  relinkLocalVideo?: (
    taskId: string,
    newFilePath: string,
    hostingMode?: LocalVideoHostingMode
  ) => Promise<RelinkLocalVideoResult>;
  resolveTaskWebJump?: (
    taskId: string,
    opts?: { seconds?: number; cardId?: string }
  ) => {
    ok: boolean;
    url?: string;
    timestampApplied?: boolean;
    platform?: 'bilibili' | 'youtube' | 'generic';
    error?: string;
  };
  canSafelyTrashTaskVaultVideo?: (taskId: string) => Promise<{
    ok: boolean;
    safe: boolean;
    allowed: boolean;
    absPath?: string | null;
    error?: string;
  }>;
};

function videoDistillSourceService(): VideoDistillSourceService | null {
  return (videoDistill?.service as VideoDistillSourceService | undefined) ?? null;
}

function wireIpc(): void {
  // Audit #03 P1-01: every business channel goes through the trusted registrar,
  // which rejects untrusted senders (role, main frame, exact local entry file)
  // before any service or store is touched.
  const trustedIpc: TrustedIpcRegistrar = createTrustedIpcRegistrar(ipcMain, {
    getMainWebContents: () => (runtime ? runtime.win.webContents : null),
    getModuleWebContents: (moduleId) => {
      for (const win of moduleWindows) {
        if (win.isDestroyed()) continue;
        if (moduleRoleByWebContentsId.get(win.webContents.id) === moduleId) return win.webContents;
      }
      return null;
    },
    getModuleRoleForWebContents: (contents) =>
      typeof contents.id === 'number' ? (moduleRoleByWebContentsId.get(contents.id) ?? null) : null,
    getSelectorWebContents: () => (runtime ? runtime.selectorView.webContents : null),
    rendererEntryFile: path.join(RENDERER_DIR, 'index.html'),
    selectorEntryFile: path.join(RENDERER_DIR, 'selector.html'),
    log: appendLog
  });
  if (
    vaultWorkspaceService &&
    vaultPublishLock &&
    vaultRelPathMigration &&
    vaultAssetMigratorPort &&
    vaultSystemActionsPort
  ) {
    registerVaultWorkspaceIpc(ipcMain, {
      getVaultRoot: () => notesVault.root,
      workspace: vaultWorkspaceService,
      frontmatterCodec,
      assetMigrator: vaultAssetMigratorPort,
      protection: vaultPublishLock,
      relPathMigration: vaultRelPathMigration,
      systemActions: vaultSystemActionsPort,
      getAssetVersion: () => vaultAssetVersion,
      isTrustedPageUrl: (url) => {
        try {
          const page = new URL(url);
          return (
            page.protocol === 'file:' &&
            fileURLToPath(page) ===
              fileURLToPath(pathToFileURL(path.join(RENDERER_DIR, 'index.html')))
          );
        } catch {
          return false;
        }
      },
      isTrustedVaultWindow: (event) =>
        event.sender === runtime?.win.webContents ||
        Array.from(vaultModuleWindows).some((win) => win.webContents === event.sender),
      isTrustedSender: (event) =>
        Boolean(
          event.sender &&
          (event.sender === runtime?.win.webContents ||
            Array.from(moduleWindows).some((win) => win.webContents === event.sender)) &&
          event.senderFrame != null &&
          event.senderFrame === (event.sender as WebContents).mainFrame
        ),
      onChanged: (event) => {
        if (
          event.relPaths.some(
            (rel) => (rel === 'notes' || rel.startsWith('notes/')) && !isVaultImageRelPath(rel)
          )
        )
          scheduleNotesRefresh();
        broadcastVaultWorkspaceChanged(event);
      }
    });
  }
  trustedIpc.handle(IPC.Snapshot, (): SnapshotPayload => {
    refreshDayIfNeeded();
    return { state: buildState(), cards: cards.map(toDto) };
  });
  trustedIpc.handle(IPC.ShortcutCaptureActive, (event, active: unknown) => {
    const sender = event.sender;
    if (sender && !sender.isDestroyed()) {
      setShortcutCaptureSession(sender, active === true);
    }
  });
  trustedIpc.handle(IPC.UiZoomAdjust, (_event, raw: unknown): ZoomAdjustResult => {
    const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const rawTarget = record.target;
    const target: ZoomAdjustRequest['target'] =
      rawTarget === 'ui' || rawTarget === 'course' || rawTarget === 'auto' ? rawTarget : 'auto';
    const rawAction = record.action;
    let action: ZoomAdjustRequest['action'] | null = null;
    if (typeof rawAction === 'number' && Number.isFinite(rawAction)) action = rawAction;
    else if (rawAction === 'in' || rawAction === 'out' || rawAction === 'reset') action = rawAction;
    return adjustZoom(target, action);
  });
  trustedIpc.handle(IPC.SelectionStart, () => beginSelection());
  trustedIpc.handle(IPC.CaptureVideoFrame, () => captureVideoFrameToNote());
  trustedIpc.handle(IPC.AudioRequestGrab, (event) => {
    if (!isMainWindowSender(event.sender, runtime?.win.webContents)) {
      appendLog('audio-grab-rejected', { reason: 'sender-not-main-window' });
      return false;
    }
    return requestAudioGrab();
  });
  trustedIpc.handle(IPC.CardSaveNote, (_event, payload: { cardId: string; note: string }) => {
    try {
      const started = performance.now();
      const cardDay = store.findCardDay(payload.cardId) ?? selectedDay;
      const existingCard = store.readCard(cardDay, payload.cardId);
      if (existingCard) {
        const cardPack = packIdFor(existingCard.day, existingCard.course, existingCard.courseUrl);
        const ownerIds = new Set(
          [
            existingCard.taskId ?? '',
            ...taskStore
              .listTasks()
              .filter(
                (t) =>
                  t.status !== 'cancelled' &&
                  ((cardPack && t.packId === cardPack) ||
                    (Array.isArray(t.cardIds) && t.cardIds.includes(existingCard.id)))
              )
              .map((t) => t.id)
          ].filter(Boolean)
        );
        for (const ownerId of ownerIds) {
          const leaseBlock = guardTaskMaterialMutationWhileLeased(ownerId);
          if (leaseBlock) return { ok: false, writeMs: 0, error: leaseBlock };
        }
      }
      const updated = store.updateNote(cardDay, payload.cardId, payload.note);
      lastNoteWrite = {
        cardId: payload.cardId,
        writeMs: updated.writeMs,
        bytes: Buffer.byteLength(payload.note, 'utf8'),
        at: formatLocalIso(nowDate())
      };
      appendLog('note-saved', {
        ...lastNoteWrite,
        measureMs: Math.round((performance.now() - started) * 10) / 10
      });
      reloadCards();
      broadcastCards();
      return { ok: true, writeMs: updated.writeMs };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, writeMs: 0, error: message };
    }
  });
  trustedIpc.handle(IPC.CardOrganize, async (_event, payload: { cardId?: unknown }) => {
    const cardId = typeof payload?.cardId === 'string' ? payload.cardId : '';
    const card = cards.find((entry) => entry.id === cardId);
    if (!card) return organizer.organize({ transcript: [], note: '', course: '' });
    return organizer.organize({
      transcript: card.transcript,
      note: card.note,
      course: card.course
    });
  });
  trustedIpc.handle(IPC.NotesExport, (_event, payload: NotesExportPayload) => {
    try {
      const result = runExportPack(payload);
      if (result.ok) {
        appendLog('notes-pack-exported', { dir: result.dir, cardCount: result.cardCount });
      }
      return result;
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  trustedIpc.handle(IPC.NotesRead, (_event, rawRelPath: unknown): VaultNoteReadResult => {
    const relPath = typeof rawRelPath === 'string' ? rawRelPath.trim() : '';
    if (!relPath) return { ok: false, relPath: '', error: '笔记路径不能为空' };
    try {
      // P1-04: validate the lexical path, then read through the shared bounded
      // descriptor reader (one open, re-checked identity, 10 MiB budget).
      notesVault.validateNoteRelPath(relPath);
      // Audit #06 P2-04: blank Markdown notes are valid files, not "missing".
      // Group A's `allowEmpty` path is used only for `.md`; binary assets stay non-empty.
      const read = readSafeRelativeFile(notesVault.root, relPath, {
        maxBytes: NOTE_READ_MAX_BYTES,
        allowEmpty: /\.md$/i.test(relPath)
      });
      if (!read.ok) {
        const reason =
          read.reason === 'not-found'
            ? '笔记不存在'
            : read.reason === 'too-large'
              ? '笔记超过大小限制'
              : read.reason === 'invalid-path'
                ? '笔记路径不合法'
                : '无法读取笔记';
        return { ok: false, relPath, error: reason };
      }
      const rawContent = read.data.toString('utf8');
      // W30: inline vault-relative screenshots so the built-in Vault reader shows
      // local images; notes without image syntax are returned with zero overhead.
      const content = rawContent.includes('![')
        ? inlineVaultRelativeImages(rawContent, relPath, notesVault.root).markdown
        : rawContent;
      return { ok: true, relPath, content };
    } catch (error) {
      return { ok: false, relPath, error: error instanceof Error ? error.message : String(error) };
    }
  });
  trustedIpc.handle(IPC.NotesCopyText, (_event, text: unknown) => {
    if (typeof text !== 'string' || !text) return false;
    clipboard.writeText(text);
    return true;
  });
  trustedIpc.on(IPC.NotesReveal, (_event, targetPath: unknown) => {
    if (typeof targetPath !== 'string' || !targetPath || targetPath.includes('\0')) return;
    // Legacy bridge keeps working for Settings/export paths, but only inside
    // the managed roots it is actually used for (Vault, store, userData,
    // bundled docs/extension). Never a renderer-supplied arbitrary path.
    let target: string;
    try {
      target = fs.realpathSync(targetPath);
    } catch {
      return;
    }
    let allowed = false;
    for (const candidate of [notesVault.root, store.root, userDataDir, APP_ROOT, EXTRA_ROOT]) {
      try {
        const rootReal = fs.realpathSync(candidate);
        if (target === rootReal || target.startsWith(`${rootReal}${path.sep}`)) {
          allowed = true;
          break;
        }
      } catch {
        // A missing root cannot authorize anything.
      }
    }
    if (!allowed) {
      appendLog('notes-reveal-rejected', { reason: 'outside-managed-roots' });
      return;
    }
    desktop.showItemInFolder(target);
  });
  trustedIpc.handle(
    IPC.NotesRevealFile,
    async (event, rawRelPath: unknown): Promise<VaultNoteRevealResult> => {
      const isWorkbenchSender =
        event.sender === runtime?.win.webContents ||
        Array.from(moduleWindows).some((win) => win.webContents === event.sender);
      if (!isWorkbenchSender || event.senderFrame !== event.sender.mainFrame) {
        return { ok: false, error: `当前窗口无法${desktopShortcutLabels(process.platform).revealOpen}笔记。` };
      }
      if (typeof rawRelPath !== 'string' || rawRelPath.includes('\0')) {
        return { ok: false, error: '笔记路径不合法。' };
      }
      let targetPath: string;
      try {
        targetPath = notesVault.validateNoteRelPath(rawRelPath);
      } catch {
        return { ok: false, error: '笔记路径不合法。' };
      }

      try {
        const notesRoot = path.join(fs.realpathSync(notesVault.root), 'notes');
        targetPath = fs.realpathSync(targetPath);
        const relative = path.relative(notesRoot, targetPath);
        if (
          !relative ||
          relative === '..' ||
          relative.startsWith(`..${path.sep}`) ||
          path.isAbsolute(relative)
        ) {
          return { ok: false, error: '笔记路径超出 Vault 范围。' };
        }
        if (!fs.statSync(targetPath).isFile()) {
          return { ok: false, error: '目标不是笔记文件。' };
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return {
          ok: false,
          error:
            code === 'ENOENT' || code === 'ENOTDIR'
              ? '笔记文件已移动或删除。'
              : '无法访问笔记文件。'
        };
      }

      try {
        if (process.platform === 'darwin') {
          await desktop.revealWithOpen(targetPath);
        } else {
          desktop.showItemInFolder(targetPath);
        }
        return { ok: true };
      } catch {
        return { ok: false, error: desktopShortcutLabels(process.platform).revealLocateFailed };
      }
    }
  );
  trustedIpc.handle(IPC.AgentInfo, () => buildAgentInfo());
  trustedIpc.handle(IPC.AgentCheck, () => runAgentCheck());
  trustedIpc.handle(IPC.AgentGetPairingToken, (): PairingTokenInfo => buildPairingTokenInfo());
  trustedIpc.handle(IPC.AgentRotatePairingToken, (): PairingTokenInfo => {
    const rotatedAt = new Date().toISOString();
    const rotated = rotateReceiverToken(userDataDir);
    if (!rotated.ok || !rotated.token) {
      return {
        ok: false,
        receiverUrl: receiverUrlOrEmpty(),
        token: '',
        maskedToken: '',
        configPath: configPath(userDataDir),
        rotatedAt,
        error: rotated.error ?? '轮换本机配对令牌失败'
      };
    }
    const newToken = rotated.token;
    // In-memory config tracks the persisted token without re-writing config.json.
    config.receiverToken = newToken;
    let rotateError: string | undefined;
    try {
      if (receiver) receiver.setToken(newToken);
    } catch (error) {
      rotateError = error instanceof Error ? error.message : String(error);
    }
    // ZERO token characters in logs — only the rotation timestamp is recorded.
    appendLog('pairing-token-rotated', { rotatedAt });
    broadcastState();
    if (rotateError) {
      return {
        ok: false,
        receiverUrl: receiverUrlOrEmpty(),
        token: '',
        maskedToken: '',
        configPath: configPath(userDataDir),
        rotatedAt,
        error: `新的配对令牌已保存，但接收端热更新失败：${rotateError}`
      };
    }
    return {
      ok: true,
      receiverUrl: receiverUrlOrEmpty(),
      token: newToken,
      maskedToken: maskPairingToken(newToken),
      configPath: configPath(userDataDir),
      rotatedAt
    };
  });
  trustedIpc.on(IPC.CardSetCurrent, (_event, cardId: unknown) => {
    if (typeof cardId === 'string' && cards.some((card) => card.id === cardId)) {
      currentCardId = cardId;
      broadcastCards();
    }
  });
  // One trusted course-jump controller shared by CardSeek and CourseOpen so
  // rapid A -> B requests share a monotonically increasing sequence and never
  // apply an older timestamp to a newer lesson.
  const courseJumpController = createCourseJumpController({
    getCurrentUrl: () => runtime?.courseView.webContents.getURL() ?? '',
    getNavigationGeneration: () => courseViewGeneration,
    isCourseViewAvailable: () => Boolean(runtime && !runtime.courseView.webContents.isDestroyed()),
    navigateCourse: (url) => navigateCourse(url),
    waitForVideoReady: (timeoutMs, shouldContinue) => waitForVideoReady(timeoutMs, shouldContinue),
    seekTo: (seconds) => seekTo(seconds),
    probePlaybackNow: (timeoutMs) => probePlaybackNow(timeoutMs),
    resolveCardCourseUrl: (cardId) =>
      cards.find((card) => card.id === cardId)?.courseUrl ??
      store.readCardWithMeta(cardId)?.courseUrl ??
      null
  });
  trustedIpc.on(IPC.CardSeek, (_event, payload: unknown) => {
    void (async () => {
      const normalized = normalizeCardSeekPayload(payload);
      if (!normalized.ok) {
        if (!normalized.silent) toast('error', normalized.error);
        return;
      }
      let result: CourseOpenResult;
      try {
        result = await courseJumpController.jump(normalized.request);
      } catch (error) {
        result = {
          ok: false,
          status: 'unavailable',
          error: error instanceof Error ? error.message : String(error)
        };
      }
      if (result.status === 'superseded') return;
      if (result.status === 'located') {
        toast(
          'success',
          result.navigated
            ? `已切回原媒体页并跳至 ${formatMmss(result.seconds ?? 0)}`
            : `已跳至 ${formatMmss(result.seconds ?? 0)}`
        );
        return;
      }
      if (result.status === 'openedOnly') {
        if (typeof result.actualSeconds === 'number' && Number.isFinite(result.actualSeconds)) {
          toast(
            'info',
            `已打开原媒体页，实际停在 ${formatMmss(result.actualSeconds)}${result.error ? `（${result.error}）` : ''}`
          );
        } else if (typeof result.seconds === 'number') {
          toast(
            'info',
            `已打开原媒体页，但暂时无法定位到 ${formatMmss(result.seconds)}${result.error ? `（${result.error}）` : ''}`
          );
        } else {
          toast('info', '已打开原媒体页');
        }
        return;
      }
      toast('error', result.error ?? '无法定位原媒体页');
    })();
  });
  trustedIpc.handle(IPC.CourseOpen, async (_event, payload: unknown): Promise<CourseOpenResult> => {
    const normalized = normalizeCourseOpenPayload(payload);
    if (!normalized.ok) {
      toast('error', normalized.error);
      return { ok: false, status: 'blocked', error: normalized.error };
    }
    let result: CourseOpenResult;
    try {
      result = await courseJumpController.jump(normalized.request);
    } catch (error) {
      result = {
        ok: false,
        status: 'unavailable',
        error: error instanceof Error ? error.message : String(error)
      };
    }
    if (result.status === 'located' || result.status === 'openedOnly') {
      const current = runtime?.courseView.webContents.getURL() ?? '';
      if (/^https?:\/\//i.test(current)) {
        persistConfig({ lastCourseUrl: current });
      }
    } else if (result.status === 'blocked' || result.status === 'unavailable') {
      toast('error', result.error ?? '媒体页打开失败');
    }
    return result;
  });
  trustedIpc.on(IPC.CourseReload, () => {
    courseJumpController.invalidatePending();
    runtime?.courseView.webContents.reload();
  });
  trustedIpc.on(IPC.AudioStateReport, (event, report: unknown) => {
    if (!report || typeof report !== 'object') return;
    // W01: detached module windows must never feed the main window's audio state.
    if (!isMainWindowSender(event.sender, runtime?.win.webContents)) {
      appendLog('audio-state-rejected', { reason: 'sender-not-main-window' });
      return;
    }
    const record = report as AudioStateReportRecord;
    const reportResult = applyAudioStateReport(audioState, record);
    if (!reportResult.accepted) {
      appendLog('audio-state-rejected', { reason: 'owner-window-detached' });
      return;
    }
    // Audit #03 P1-03: the renderer's reported intent gates course media. A
    // missing/malformed intent clears it immediately (fail closed). Binding
    // the intent to the reporting webContents id prevents a rebuilt shell
    // from reusing the previous window's intent.
    const senderId = Number.isFinite(event.sender.id) ? event.sender.id : null;
    if (reportResult.captureIntent && senderId !== null) {
      liveCaptureIntent = {
        ...reportResult.captureIntent,
        ownerWebContentsId: senderId,
        reportedAtMs: Date.now(),
        documentGeneration: workspaceDocumentGeneration
      };
      liveCaptureIntentOwnerId = senderId;
      refreshAudioMediaIntentWatchdog();
    } else {
      clearLiveCaptureIntent('renderer-reported-no-intent');
    }
    const stalled = reportResult.stalled;
    if (stalled && !audioStalledNotified) {
      audioStalledNotified = true;
      // A12: one gentle heads-up per stall episode, never a toast storm.
      toast('info', '音频采集似乎停住了：请确认媒体仍在播放，或点一下窗口重新连接');
    } else if (!stalled) {
      audioStalledNotified = false;
    }
    const next = reportResult.state;
    // `ringSeconds` is not read by any UI component; do not trigger full-tree
    // AppState broadcasts from the 1 Hz audio capture heartbeat (C01).
    const audioStateBefore = audioState;
    audioState = { ...next, ringSeconds: next.ringSeconds };
    if (
      next.listening !== audioStateBefore.listening ||
      next.grabbing !== audioStateBefore.grabbing ||
      next.lastError !== audioStateBefore.lastError
    ) {
      if (runtime && !runtime.courseView.webContents.isDestroyed()) {
        try {
          runtime.courseView.webContents.setAudioMuted(audioState.listening ? false : outputMuted);
        } catch {
          // Audio mute bookkeeping must never break the audio path.
        }
      }
      broadcastState();
    }
  });
  trustedIpc.handle(IPC.AudioSubmit, (event, payload: unknown) => {
    // W01: audio submissions are only accepted from the main workbench window.
    if (!isMainWindowSender(event.sender, runtime?.win.webContents)) {
      appendLog('audio-submit-rejected', { reason: 'sender-not-main-window' });
      return {
        ok: false,
        transcript: '',
        audio: null,
        error: '只有主工作台窗口可以提交音频',
        elapsedMs: 0
      };
    }
    if (isQuitting) {
      return {
        ok: false,
        transcript: '',
        audio: null,
        error: '应用正在退出，暂不接受音频',
        elapsedMs: 0
      };
    }
    const record = payload as {
      cardId?: string;
      wav?: Uint8Array;
      durationSeconds?: number;
      sampleRate?: number;
      requestId?: unknown;
      segments?: unknown;
      videoStartSeconds?: unknown;
      videoEndSeconds?: unknown;
      playbackRate?: unknown;
    };
    if (!record || typeof record.cardId !== 'string' || !(record.wav instanceof Uint8Array)) {
      return { ok: false, transcript: '', audio: null, error: '无效的音频数据', elapsedMs: 0 };
    }
    return handleAudioSubmit({
      cardId: record.cardId,
      wav: record.wav,
      durationSeconds: Number(record.durationSeconds) || 0,
      sampleRate: Number(record.sampleRate) || 16000,
      ...(typeof record.requestId === 'string' ? { requestId: record.requestId } : {}),
      ...(Array.isArray(record.segments)
        ? { segments: record.segments as AudioSubmitSegment[] }
        : {}),
      ...(optionalFiniteNumber(record.videoStartSeconds) !== undefined
        ? { videoStartSeconds: optionalFiniteNumber(record.videoStartSeconds) }
        : {}),
      ...(optionalFiniteNumber(record.videoEndSeconds) !== undefined
        ? { videoEndSeconds: optionalFiniteNumber(record.videoEndSeconds) }
        : {}),
      ...(optionalFiniteNumber(record.playbackRate) !== undefined
        ? { playbackRate: optionalFiniteNumber(record.playbackRate) }
        : {})
    });
  });
  trustedIpc.on(IPC.SelectionComplete, (event, rect: unknown) => {
    if (
      !isSelectionSender(event.sender, runtime?.win.webContents, runtime?.selectorView.webContents)
    ) {
      return;
    }
    if (!rect || typeof rect !== 'object') return;
    const record = rect as Record<string, unknown>;
    void completeSelection({
      x: Number(record.x) || 0,
      y: Number(record.y) || 0,
      width: Number(record.width) || 0,
      height: Number(record.height) || 0
    });
  });
  trustedIpc.on(IPC.SelectionCancel, (event) => {
    if (
      !isSelectionSender(event.sender, runtime?.win.webContents, runtime?.selectorView.webContents)
    ) {
      return;
    }
    cancelSelection();
  });
  trustedIpc.on(IPC.CourseSetBounds, (event, bounds: unknown) => {
    // W30: detached module windows must never move the main window's course view.
    if (!isCourseBoundsSender(event.sender, runtime?.win.webContents)) {
      appendLog('course-bounds-ignored', { reason: 'sender-not-main-window' });
      return;
    }
    if (bounds && typeof bounds === 'object' && 'modalOpen' in bounds) {
      shellModalOpen = Boolean((bounds as { modalOpen?: unknown }).modalOpen);
    }
    if (bounds && typeof bounds === 'object' && 'activeModule' in bounds) {
      const rawModule = (bounds as { activeModule?: unknown }).activeModule;
      shellActiveModuleHint = typeof rawModule === 'string' ? rawModule : null;
    }
    // Metadata-only heartbeat: sync shortcut modal/module gates without touching layout bounds.
    if (bounds && typeof bounds === 'object' && (bounds as { modalOnly?: unknown }).modalOnly === true) {
      return;
    }
    const parsed = parseViewportBounds(bounds);
    if (parsed) {
      windowManager?.setCourseBounds(parsed);
      if (!parsed.visible && selection.active) {
        cancelSelection();
      }
      // W08: a splitter / layout change cancels any frozen selection.
      noteCourseGeometryChange();
    }
  });
  trustedIpc.handle(IPC.CourseWebOp, async (_event, command: unknown): Promise<WebOpResult> => {
    if (!webCapture) return { ok: false, error: 'web-capture 插件尚未就绪' };
    if (
      !command ||
      typeof command !== 'object' ||
      typeof (command as { op?: unknown }).op !== 'string'
    ) {
      return { ok: false, error: '无效的网页操作' };
    }
    try {
      const result = await webCapture.runWebOp(command as WebOpCommand);
      broadcastState();
      return result;
    } catch (error) {
      kernel?.reportFailure('web-capture', 'runWebOp', error);
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  trustedIpc.handle(IPC.CardDelete, (event, payload: unknown): CardDeleteResult => {
    try {
      const { cardId, options } = normalizeCardDeleteRequest(payload);
      if (!cardId) return { ok: false, error: '缺少卡片 ID' };
      // P0-2: remember this window's live refs (when reported) and merge every
      // other window's live refs so a delete from another window cannot bypass
      // a citation that is still only in an unsaved draft.
      if (options.activeNoteRefs) {
        rememberLegacyActiveNoteRefsForSender(event.sender, options.activeNoteRefs);
      }
      const cardDay = store.findCardDay(cardId) ?? selectedDay;
      const storeCap = storeCapabilities();
      const crossWindowRefs = activeNoteRefsForCard(activeNoteRefsByWebContents, cardId);
      const mergedActiveRefs = normalizeActiveNoteRefs([
        ...(options.activeNoteRefs ?? []),
        ...crossWindowRefs
      ]);
      // D13: persisted lesson notes + live unsaved draft references.
      const references = mergeCardReferences(
        cardId,
        storeCap.findCardReferences?.(cardId) ?? [],
        mergedActiveRefs
      );
      const plan = planCardDelete({
        references,
        options,
        archiveAvailable: typeof storeCap.archiveCard === 'function'
      });
      if (plan.action === 'confirm') {
        // D13: a draft still citing this card needs explicit confirmation first.
        const confirmResult: CardDeleteResult & { referencedBy: string[] } = {
          ok: false,
          requiresConfirm: true,
          referencedByNotes: plan.referencedByNotes,
          referencedBy: plan.referencedByNotes,
          error: '该卡片仍被伴看草稿引用，请确认删除或改为归档'
        };
        return confirmResult;
      }
      if (plan.action === 'archiveUnavailable') {
        return {
          ok: false,
          referencedByNotes: references,
          error: '当前数据存储不支持归档卡片，请确认后再删除'
        };
      }
      const cardForLease = store.readCard(cardDay, cardId);
      if (cardForLease) {
        const cardPack = packIdFor(cardForLease.day, cardForLease.course, cardForLease.courseUrl);
        const affectedIds = new Set<string>(
          [
            cardForLease.taskId ?? '',
            ...taskStore
              .listTasks()
              .filter(
                (t) =>
                  t.status !== 'cancelled' &&
                  ((cardPack && t.packId === cardPack) ||
                    (Array.isArray(t.cardIds) && t.cardIds.includes(cardId)))
              )
              .map((t) => t.id)
          ].filter(Boolean)
        );
        for (const affectedTaskId of affectedIds) {
          const leaseBlock = guardTaskMaterialMutationWhileLeased(affectedTaskId);
          if (leaseBlock) return { ok: false, error: leaseBlock };
        }
      }
      if (plan.action === 'archive') {
        const archived = storeCap.archiveCard?.(cardDay, cardId) ?? false;
        if (!archived) return { ok: false, error: '卡片不存在或已归档' };
        if (currentCardId === cardId) currentCardId = null;
        appendLog('card-archived', { cardId, day: cardDay, referencedByNotes: references });
        events.emit('cards:changed', { day: cardDay });
        const archiveResult: CardDeleteResult & { referencedBy: string[] } = {
          ok: true,
          archived: true,
          referencedByNotes: references,
          referencedBy: references
        };
        return archiveResult;
      }
      const deleted = store.deleteCard(cardDay, cardId);
      if (!deleted) return { ok: false, error: '卡片不存在或已删除' };
      if (currentCardId === cardId) currentCardId = null;
      appendLog('card-deleted', {
        cardId,
        day: cardDay,
        forced: options.force === true,
        referencedByNotes: references
      });
      events.emit('cards:changed', { day: cardDay });
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  trustedIpc.handle(IPC.CardsSelectDay, (_event, rawDay: unknown): CardsPayload =>
    selectStudyDay(rawDay)
  );
  trustedIpc.handle(IPC.CardGetById, (_event, rawCardId: unknown): CardDto | null =>
    handleCardGetById({ store }, rawCardId)
  );
  trustedIpc.handle(
    IPC.CardInsertInlineImage,
    (_event, rawInput: unknown): InsertInlineImageCardResult => {
      const result = handleCardInsertInlineImage(
        {
          store,
          getDefaultDay: () => {
            refreshDayIfNeeded();
            return currentWriteDay() || selectedDay || dayKey(nowDate());
          },
          getPlayback: () => playbackState,
          getCourseState: () => courseState,
          emit: (event, payload) => {
            if (event === 'cards:changed') {
              events.emit('cards:changed', { day: payload.day ?? selectedDay });
            } else {
              events.emit('tasks:changed', {
                ...(payload.taskId ? { taskId: payload.taskId } : {})
              });
            }
          }
        },
        rawInput
      );
      if (result.ok) {
        if (result.card?.day === selectedDay) {
          reloadCards();
          broadcastCards();
        }
        broadcastState();
      }
      return result;
    }
  );
  trustedIpc.handle(IPC.TasksList, (): DistillTask[] => {
    try {
      // Astra R1 P0-1: listing tasks MUST be strictly read-only — never
      // auto-claim unowned extension recordings from concurrent sessions.
      return taskStore.listTasks();
    } catch {
      return [];
    }
  });
  trustedIpc.handle(
    IPC.TasksVideoAction,
    async (event, raw: unknown): Promise<TaskVideoActionResult> => {
      if (!isTrustedWorkbenchFrameSender(event)) {
        return { ok: false, error: '当前窗口无权打开或定位任务视频。' };
      }
      const record =
        raw && typeof raw === 'object' && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
      const taskId = typeof record.taskId === 'string' ? record.taskId.trim() : '';
      const action = record.action;
      if (!taskId) return { ok: false, missing: false, error: '缺少任务 ID' };
      if (action !== 'open' && action !== 'reveal') {
        return { ok: false, missing: false, error: 'action 必须是 open 或 reveal' };
      }
      const service = videoDistillSourceService();
      if (!service || typeof service.resolveTaskVideoTarget !== 'function') {
        return { ok: false, missing: false, error: 'video-distill 插件尚未就绪' };
      }
      try {
        const target = service.resolveTaskVideoTarget(taskId);
        if (!target.ok || !target.absPath) {
          return {
            ok: false,
            missing: target.missing,
            error: target.error ?? '未找到可用的本地视频文件'
          };
        }
        if (action === 'reveal') {
          if (process.platform === 'darwin') {
            await desktop.revealWithOpen(target.absPath);
          } else {
            desktop.showItemInFolder(target.absPath);
          }
        } else {
          const openError = await desktop.openPath(target.absPath);
          if (openError) {
            return { ok: false, missing: false, error: openError };
          }
        }
        return {
          ok: true,
          displayName: target.displayName ?? path.basename(target.absPath)
        };
      } catch (error) {
        return {
          ok: false,
          missing: false,
          error: error instanceof Error ? error.message : String(error)
        };
      }
    }
  );
  trustedIpc.handle(
    IPC.TasksRelinkLocalVideo,
    async (event, raw: unknown): Promise<RelinkLocalVideoResult> => {
      if (!isTrustedWorkbenchFrameSender(event)) {
        return { ok: false, error: '当前窗口无权重新定位任务视频。' };
      }
      const record =
        raw && typeof raw === 'object' && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
      const taskId = typeof record.taskId === 'string' ? record.taskId.trim() : '';
      const filePath = typeof record.filePath === 'string' ? record.filePath.trim() : '';
      const rawHostingMode = record.hostingMode;
      if (!taskId) return { ok: false, error: '缺少任务 ID' };
      if (!filePath) return { ok: false, error: '缺少新的本地视频路径' };
      if (rawHostingMode !== undefined && rawHostingMode !== 'move' && rawHostingMode !== 'copy') {
        return { ok: false, error: 'hostingMode 必须是 move / copy 之一' };
      }
      const service = videoDistillSourceService();
      if (!service || typeof service.relinkLocalVideo !== 'function') {
        return { ok: false, error: 'video-distill 插件尚未就绪' };
      }
      try {
        const result = await service.relinkLocalVideo(
          taskId,
          filePath,
          rawHostingMode === 'move' || rawHostingMode === 'copy' ? rawHostingMode : undefined
        );
        if (result.ok) {
          events.emit('tasks:changed', { taskId });
          broadcastState();
        }
        return result;
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
  );
  trustedIpc.handle(
    IPC.TasksOpenWebSource,
    async (event, raw: unknown): Promise<TaskOpenWebSourceResult> => {
      if (!isTrustedWorkbenchFrameSender(event)) {
        return { ok: false, error: '当前窗口无权打开任务原网页。' };
      }
      const record =
        raw && typeof raw === 'object' && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
      const taskId = typeof record.taskId === 'string' ? record.taskId.trim() : '';
      if (!taskId) return { ok: false, error: '缺少任务 ID' };
      const seconds =
        typeof record.seconds === 'number' && Number.isFinite(record.seconds) && record.seconds >= 0
          ? Math.floor(record.seconds)
          : undefined;
      const cardId =
        typeof record.cardId === 'string' && record.cardId.trim()
          ? record.cardId.trim()
          : undefined;
      const service = videoDistillSourceService();
      if (!service || typeof service.resolveTaskWebJump !== 'function') {
        return { ok: false, error: 'video-distill 插件尚未就绪' };
      }
      try {
        const jump = service.resolveTaskWebJump(taskId, {
          ...(seconds !== undefined ? { seconds } : {}),
          ...(cardId ? { cardId } : {})
        });
        if (!jump.ok || !jump.url) {
          return { ok: false, error: jump.error ?? '无法解析原网页地址' };
        }
        appendLog('tasks-open-web-source', {
          taskId,
          platform: jump.platform ?? 'generic',
          url: redactUrlForLog(jump.url)
        });
        await desktop.openExternal(jump.url);
        return {
          ok: true,
          timestampApplied: jump.timestampApplied === true,
          platform: jump.platform ?? 'generic'
        };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
  );
  trustedIpc.handle(IPC.VaultEnsureVideoGitignore, (event): EnsureVideoGitignoreResult => {
    if (!isTrustedWorkbenchFrameSender(event)) {
      return { ok: false, error: '当前窗口无权修改 Vault .gitignore。' };
    }
    try {
      const result = ensureVaultMediaGitignore(notesVault.root);
      return { ok: true, updated: result.updated, alreadyIgnored: result.alreadyIgnored };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  trustedIpc.handle(IPC.TasksInspect, (_event, rawTaskId: unknown): TaskMaterialSnapshot => {
    const taskId = typeof rawTaskId === 'string' ? rawTaskId.trim() : '';
    try {
      // Astra R1 P0-1: inspecting a task is read-only.
      return inspectTaskMaterials(taskInspectorDeps(), taskId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      appendLog('task-inspect-error', { taskId, message });
      return {
        ok: false,
        taskId,
        title: '',
        day: '',
        sourceUrl: '',
        packId: null,
        kind: 'manual_notes',
        status: 'failed',
        summary: {
          headline: '读取任务素材失败，请稍后重试。',
          pills: [],
          audioRecordedSeconds: 0,
          needsAsrAction: false,
          technicalDetail: ''
        },
        frames: [],
        totalFrames: 0,
        transcripts: [],
        totalTranscripts: 0,
        audioChunksCount: 0,
        pendingAudioChunks: 0,
        failedAudioChunks: 0,
        foregroundNote: null,
        error: message
      };
    }
  });
  trustedIpc.handle(
    IPC.TasksFrameThumbs,
    (_event, rawTaskIds: unknown, rawMaxPerTask?: unknown): Record<string, TaskFrameThumb[]> => {
      const taskIds = Array.isArray(rawTaskIds)
        ? rawTaskIds.filter((value): value is string => typeof value === 'string')
        : [];
      const maxPerTask =
        typeof rawMaxPerTask === 'number' && Number.isFinite(rawMaxPerTask)
          ? rawMaxPerTask
          : undefined;
      try {
        return listTaskFrameThumbs(taskInspectorDeps(), taskIds, maxPerTask);
      } catch (error) {
        appendLog('task-frame-thumbs-error', {
          message: error instanceof Error ? error.message : String(error)
        });
        return {};
      }
    }
  );
  trustedIpc.handle(
    IPC.TasksDeleteFrame,
    async (_event, rawPayload: unknown, rawCardId?: unknown): Promise<DeleteTaskFrameResult> => {
      const request = normalizeTaskDeleteFrameRequest(rawPayload, rawCardId);
      return deleteSingleTaskFrameGuarded(request, {
        store,
        tasks: taskStore,
        ...(frameFeedback ? { frameFeedback } : {}),
        vaultRoot: notesVault.root,
        resolveAssetUrl: (rel) => assetUrlFor(rel),
        guardTaskMaterialMutationWhileLeased,
        activeNoteRefsRegistry: activeNoteRefsByWebContents,
        getSelectedDay: () => selectedDay,
        emitCardsChanged: (day) => {
          events.emit('cards:changed', { day });
        }
      });
    }
  );
  trustedIpc.handle(IPC.TasksSetFrameValues, (_event, payload: unknown) =>
    setTaskFrameValues({ ...taskInspectorDeps(), store }, payload)
  );
  trustedIpc.handle(
    IPC.TasksDeleteFrames,
    async (_event, rawPayload: unknown): Promise<BatchDeleteTaskFramesResult> => {
      const request = normalizeBatchTaskDeleteFrameRequest(rawPayload);
      if (!request.taskId || request.cardIds.length === 0) {
        return {
          ok: false,
          taskId: request.taskId,
          okCount: 0,
          failCount: request.cardIds.length,
          deletedCardIds: [],
          failedCardIds: [...request.cardIds],
          remainingFrames: 0,
          results: request.cardIds.map((cardId) => ({
            cardId,
            ok: false,
            error: request.taskId ? '缺少画面 ID' : '缺少任务 ID'
          })),
          error: request.taskId ? '缺少画面 ID' : '缺少任务 ID'
        };
      }
      if (!request.recoveryRefsOk) {
        const error = '无法确认本地恢复稿引用状态，已拒绝删除该截图，请重试';
        return {
          ok: false,
          taskId: request.taskId,
          okCount: 0,
          failCount: request.cardIds.length,
          deletedCardIds: [],
          failedCardIds: [...request.cardIds],
          remainingFrames: taskStore.getTask(request.taskId)?.frameCount ?? 0,
          results: request.cardIds.map((cardId) => ({
            cardId,
            ok: false,
            error
          })),
          lastError: error,
          error
        };
      }
      const initialRemainingFrames =
        (() => {
          try {
            return taskStore.getTask(request.taskId)?.frameCount ?? 0;
          } catch {
            return 0;
          }
        })();
      return runCoalescedFrameBatchDeletion({
        taskId: request.taskId,
        cardIds: request.cardIds,
        initialRemainingFrames,
        refreshOnce: () => {
          // One coalesced refresh and ONE AppState broadcast for the whole batch.
          reloadCards();
          broadcastCards();
          sendToUi(IPC.StudyDeskChanged, { reason: 'tasks' } satisfies DeskChangedEvent);
          broadcastState({ force: true });
        },
        deleteOne: (cardId) =>
          deleteSingleTaskFrameGuarded(
            {
              taskId: request.taskId,
              cardId,
              recoveryRefsOk: true,
              activeNoteRefs: request.activeNoteRefs
            },
            {
              store,
              tasks: taskStore,
              ...(frameFeedback ? { frameFeedback } : {}),
              vaultRoot: notesVault.root,
              resolveAssetUrl: (rel) => assetUrlFor(rel),
              guardTaskMaterialMutationWhileLeased,
              activeNoteRefsRegistry: activeNoteRefsByWebContents,
              getSelectedDay: () => selectedDay,
              emitCardsChanged: () => {
                // Coalesced below: NO per-frame events during the loop.
              }
            }
          )
      });
    }
  );
  trustedIpc.handle(
    IPC.TasksGetCoverage,
    async (_event, rawTaskId: unknown): Promise<TaskCoverageReport | null> => {
      const taskId = typeof rawTaskId === 'string' ? rawTaskId.trim() : '';
      if (!taskId) return null;
      const service = videoDistill?.service;
      if (!service || typeof service.getTaskCoverage !== 'function') return null;
      try {
        return await service.getTaskCoverage(taskId);
      } catch (error) {
        kernel?.reportFailure('video-distill', 'getTaskCoverage', error);
        return null;
      }
    }
  );
  trustedIpc.handle(IPC.TasksAddFrame, (_event, rawInput: unknown) => {
    refreshDayIfNeeded();
    const rawTaskId =
      rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
        ? String((rawInput as Record<string, unknown>).taskId ?? '').trim()
        : '';
    const materialLeaseBlock = rawTaskId ? guardTaskMaterialMutationWhileLeased(rawTaskId) : null;
    if (materialLeaseBlock) return { ok: false, taskId: rawTaskId, error: materialLeaseBlock };
    const result = handleTasksAddFrame(
      {
        store,
        tasks: taskStore,
        frameFeedback,
        emit: (event, payload) => {
          if (event === 'cards:changed') {
            events.emit('cards:changed', { day: payload.day ?? selectedDay });
          } else {
            events.emit('tasks:changed', {
              ...(payload.taskId ? { taskId: payload.taskId } : {})
            });
          }
        }
      },
      rawInput
    );
    if (result.ok) {
      const taskId =
        rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
          ? String((rawInput as Record<string, unknown>).taskId ?? '').trim()
          : '';
      const task = taskId ? taskStore.getTask(taskId) : null;
      const day = task?.day ?? selectedDay;
      if (selectedDay === day) reloadCards();
      broadcastCards();
      broadcastState();
    }
    return result;
  });
  trustedIpc.handle(
    IPC.TasksStartBackfill,
    async (_event, raw: unknown): Promise<GapBackfillStartResult> => {
      if (isQuitting || distillTailFlushInProgress) {
        return { ok: false, state: 'failed', error: '应用正在退出，暂不接受新任务' };
      }
      const record =
        raw && typeof raw === 'object' && !Array.isArray(raw)
          ? (raw as Partial<GapBackfillStartInput>)
          : {};
      const taskId = typeof record.taskId === 'string' ? record.taskId.trim() : '';
      const gapStartSeconds = record.gapStartSeconds;
      const gapEndSeconds = record.gapEndSeconds;
      if (!taskId) return { ok: false, state: 'failed', error: '缺少任务 ID' };
      if (
        typeof gapStartSeconds !== 'number' ||
        !Number.isFinite(gapStartSeconds) ||
        typeof gapEndSeconds !== 'number' ||
        !Number.isFinite(gapEndSeconds)
      ) {
        return { ok: false, state: 'failed', error: '补录区间必须是有限数字' };
      }
      const service = videoDistill?.service;
      if (!service || typeof service.startGapBackfill !== 'function') {
        return { ok: false, state: 'failed', error: 'video-distill 插件尚未就绪' };
      }
      try {
        const result = await service.startGapBackfill({
          taskId,
          gapStartSeconds,
          gapEndSeconds,
          captureFrame: () => captureCourseFrame({ allowViewportFallback: false })
        });
        broadcastState();
        return result;
      } catch (error) {
        kernel?.reportFailure('video-distill', 'startGapBackfill', error);
        return {
          ok: false,
          state: 'failed',
          error: error instanceof Error ? error.message : String(error)
        };
      }
    }
  );
  trustedIpc.handle(
    IPC.TasksPickLocalVideo,
    async (): Promise<PickLocalVideoResult & { filePaths?: string[] }> => {
      try {
        const options: Electron.OpenDialogOptions = {
          title: '选择本地视频或音频',
          properties: ['openFile', 'multiSelections'],
          filters: [
            {
              name: '视频或音频文件',
              extensions: [...LOCAL_MEDIA_PICKER_EXTENSIONS]
            },
            { name: '所有文件', extensions: ['*'] }
          ]
        };
        const result = await desktop.showOpenDialog(options);
        const filePath = result.canceled ? null : (result.filePaths[0] ?? null);
        return {
          canceled: result.canceled || filePath === null,
          filePath,
          fileName: filePath ? path.basename(filePath) : null,
          filePaths: result.canceled ? [] : result.filePaths
        };
      } catch (error) {
        appendLog('pick-local-video-error', {
          message: error instanceof Error ? error.message : String(error)
        });
        return { canceled: true, filePath: null, fileName: null, filePaths: [] };
      }
    }
  );
  trustedIpc.handle(
    IPC.TasksSubmitLocalVideo,
    async (event, input: unknown): Promise<DistillTaskActionResult> => {
      if (!isTrustedWorkbenchFrameSender(event)) return { ok: false, error: '不可信的请求来源' };
      if (isQuitting || distillTailFlushInProgress) {
        return { ok: false, error: '应用正在退出，暂不接受新任务' };
      }
      const service = videoDistill?.service;
      if (!service) return { ok: false, error: 'video-distill 插件尚未就绪' };
      try {
        const result = await service.submitLocalVideo(input as SubmitLocalVideoInput);
        broadcastState();
        return result;
      } catch (error) {
        kernel?.reportFailure('video-distill', 'submitLocalVideo', error);
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
  );
  trustedIpc.handle(
    IPC.TasksStartWebDistill,
    async (_event, input: unknown): Promise<DistillTaskActionResult> => {
      if (isQuitting || distillTailFlushInProgress) {
        return { ok: false, error: '应用正在退出，暂不接受新任务' };
      }
      const service = videoDistill?.service;
      if (!service) return { ok: false, error: 'video-distill 插件尚未就绪' };
      const rawInput = (input && typeof input === 'object' ? input : {}) as StartWebDistillInput;
      if (typeof rawInput.url === 'string' && isDouyinShortUrl(rawInput.url)) {
        const resolvedShort = await resolveDouyinShortUrl(rawInput.url);
        if (!resolvedShort.ok) {
          return { ok: false, error: resolvedShort.error };
        }
        rawInput.url = resolvedShort.canonicalUrl;
      }
      // P1-02: stamp each request BEFORE any probe await. A superseded request
      // may never observe a later page and start/target a task for its own ID.
      const incomingResumeId =
        typeof rawInput.resumeTaskId === 'string' ? rawInput.resumeTaskId.trim() : '';
      if (startWebDistillInFlight && activeStartRequest?.resumeTaskId && !incomingResumeId) {
        // A background auto-start must never replace an explicit resume chain.
        return { ok: false, error: '正在续接指定任务，请稍候' };
      }
      const requestSeq = ++startWebDistillRequestSeq;
      activeStartRequest = { seq: requestSeq, resumeTaskId: incomingResumeId || null };
      const isSupersededStart = (): boolean =>
        requestSeq !== startWebDistillRequestSeq ||
        (activeStartRequest !== null && activeStartRequest.seq !== requestSeq);
      const run = async (): Promise<DistillTaskActionResult> => {
        try {
          let latestPlayback: PlaybackState | null = null;
          try {
            latestPlayback = await probePlaybackNow(700);
          } catch {
            latestPlayback = null;
          }
          if (latestPlayback) {
            await observeMediaProbe(latestPlayback.media, latestPlayback, 'start');
          }
          if (isSupersededStart()) {
            return { ok: false, error: '启动请求已被更新的请求取代，本次未启动' };
          }
          const mergedInput: StartWebDistillInput = mergeAutoCaptureStartInput(rawInput, settings);
          const latestMedia = latestPlayback?.media ?? null;
          const explicitResumeId = mergedInput.resumeTaskId?.trim() ?? '';
          if (explicitResumeId) {
            // An explicit resume must never be enriched with another page's
            // identity: verify the task identity against the live probe first.
            const requestedTask = taskStore?.getTask(explicitResumeId) ?? null;
            const resumeConflict = validateExplicitResumeIdentity({
              resumeTaskId: explicitResumeId,
              task: requestedTask
                ? { sourceUrl: requestedTask.sourceUrl, mediaKey: requestedTask.mediaKey ?? null }
                : null,
              live: {
                url: latestMedia?.pageUrl || courseState.url || mergedInput.url || '',
                mediaKey: latestMedia?.mediaKey ?? mergedInput.mediaKey ?? null,
                videoId: latestMedia?.videoId ?? mergedInput.videoId ?? null
              }
            });
            if (resumeConflict) {
              return {
                ok: false,
                ...(requestedTask ? { task: requestedTask } : {}),
                error: resumeConflict
              };
            }
          }
          const latestMediaTitle =
            verifiedMediaTitleOf(latestMedia) ??
            (latestMedia?.titleVerified === false || latestMedia?.identityConflict === true
              ? null
              : normalizeMediaTitle(latestPlayback?.mediaTitle));
          const rawTitle = mergedInput.title?.trim() ?? '';
          const resolvedTitle =
            rawTitle && !isGenericPlatformTitle(rawTitle) ? rawTitle : latestMediaTitle || rawTitle;
          const rawCourse = mergedInput.course?.trim() ?? '';
          const resolvedCourse =
            rawCourse && !isGenericPlatformTitle(rawCourse)
              ? rawCourse
              : latestMediaTitle || resolvedTitle;
          const resolvedPageUrl =
            mergedInput.url?.trim() ||
            courseState.url ||
            latestMedia?.pageUrl ||
            latestPlayback?.singleVideoUrl ||
            '';
          const enrichedInput: StartWebDistillInput = {
            ...mergedInput,
            ...(explicitResumeId ? { resumeTaskId: explicitResumeId } : {}),
            ...(resolvedTitle ? { title: resolvedTitle } : {}),
            ...(resolvedCourse ? { course: resolvedCourse } : {}),
            ...(mergedInput.lesson && !isGenericPlatformTitle(mergedInput.lesson)
              ? { lesson: mergedInput.lesson }
              : resolvedTitle
                ? { lesson: resolvedTitle }
                : {}),
            ...(resolvedPageUrl ? { url: resolvedPageUrl } : {}),
            ...(latestMedia?.mediaKey || mergedInput.mediaKey
              ? { mediaKey: latestMedia?.mediaKey || mergedInput.mediaKey }
              : {}),
            ...(latestMedia?.videoId || mergedInput.videoId
              ? { videoId: latestMedia?.videoId || mergedInput.videoId }
              : {}),
            ...(latestMedia?.src || mergedInput.mediaSrc
              ? { mediaSrc: latestMedia?.src || mergedInput.mediaSrc }
              : {}),
            ...(latestMediaTitle || mergedInput.mediaTitle
              ? { mediaTitle: latestMediaTitle || mergedInput.mediaTitle }
              : {}),
            ...(latestMedia?.author || mergedInput.mediaAuthor
              ? { mediaAuthor: latestMedia?.author || mergedInput.mediaAuthor }
              : {}),
            ...(latestMedia?.singleVideoUrl || mergedInput.singleVideoUrl
              ? {
                  singleVideoUrl: latestMedia?.singleVideoUrl || mergedInput.singleVideoUrl
                }
              : {}),
            ...((latestPlayback?.duration ??
            latestMedia?.durationSeconds ??
            mergedInput.durationSeconds)
              ? {
                  durationSeconds:
                    latestPlayback?.duration ??
                    latestMedia?.durationSeconds ??
                    mergedInput.durationSeconds
                }
              : {}),
            ...(resolvedPageUrl ? { pageUrl: resolvedPageUrl } : {})
          };
          const allowViewportFallback = mergedInput.allowViewportFallback === true;
          if (isSupersededStart()) {
            return { ok: false, error: '启动请求已被更新的请求取代，本次未启动' };
          }
          // P1-02: an explicit resume of a different task (or a start on a
          // different media) must first finish the live session's confirmed
          // tail flush instead of letting the service silently replace it.
          const activeNow = safeAutoCaptureState(service);
          if (activeNow.active && activeNow.taskId) {
            const activeUrl = activeNow.sourceUrl ?? '';
            const incomingUrl = enrichedInput.url || '';
            const activeMediaKey = activeNow.mediaKey ?? '';
            const incomingMediaKey = enrichedInput.mediaKey ?? '';
            const replaceRequested = explicitResumeId
              ? explicitResumeId !== activeNow.taskId
              : Boolean(
                  (activeUrl &&
                    incomingUrl &&
                    !isSameLessonUrl(activeUrl, incomingUrl)) ||
                    (activeMediaKey &&
                      incomingMediaKey &&
                      activeMediaKey !== incomingMediaKey)
                );
            if (replaceRequested) {
              await stopActiveDistillForReplacement(service);
              if (isSupersededStart()) {
                return { ok: false, error: '启动请求已被更新的请求取代，本次未启动' };
              }
            }
          }
          distillFramesPausedForLesson = false;
          distillAudioPausedTaskId = null;
          const result = await service.startWebDistill(
            enrichedInput,
            (captureOptions?: { allowViewportFallback?: boolean }) =>
              captureCourseFrame({
                allowViewportFallback:
                  allowViewportFallback || captureOptions?.allowViewportFallback === true
              })
          );
          if (result.ok && result.task && rawInput.mode === 'auto_capture') {
            foregroundDistillController?.registerExternalSession(result.task.id, {
              autoFinalizeOnEnded: true,
              autoRunOfflineAsr: result.task.asrMode === 'offline',
              startSeq: requestSeq
            });
          }
          broadcastState();
          return result;
        } catch (error) {
          kernel?.reportFailure('video-distill', 'startWebDistill', error);
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      };
      if (rawInput.mode !== 'auto_capture') return run();
      if (startWebDistillInFlight) {
        // P1-02: a new request supersedes the previous chain (its seq bumped
        // above). Let it settle, then start the newest request instead of
        // returning the stale promise as if it were this request's result.
        await startWebDistillInFlight.catch(() => undefined);
        if (isSupersededStart()) {
          return { ok: false, error: '启动请求已被更新的请求取代，本次未启动' };
        }
      }
      const flight = run().finally(() => {
        if (startWebDistillInFlight === flight) startWebDistillInFlight = null;
        if (activeStartRequest?.seq === requestSeq) activeStartRequest = null;
      });
      startWebDistillInFlight = flight;
      return flight;
    }
  );
  trustedIpc.handle(
    IPC.DistillAudioChunk,
    async (event, raw: unknown): Promise<DistillAudioChunkResult> => {
      // W01: detached windows must never submit audio chunks into the main capture session.
      if (!isMainWindowSender(event.sender, runtime?.win.webContents)) {
        appendLog('distill-audio-chunk-rejected', { reason: 'sender-not-main-window' });
        return { ok: false, error: '只有主工作台窗口可以提交蒸馏音频分片' };
      }
      if (isQuitting) return { ok: false, error: '应用正在退出，暂不接受音频分片' };
      const service = videoDistill?.service;
      if (!service || typeof service.ingestAudioChunk !== 'function') {
        return { ok: false, error: 'video-distill 插件尚未就绪' };
      }
      const payload = toDistillAudioChunkPayload(raw);
      if (!payload) return { ok: false, error: '无效的音频分片负载' };
      // B03: never write another lesson's audio into a still-open task.
      let taskCourseUrl = '';
      let taskMediaKey = '';
      try {
        const task = taskStore?.getTask(payload.taskId);
        taskCourseUrl = task?.sourceUrl ?? '';
        taskMediaKey = task?.mediaKey ?? '';
      } catch {
        taskCourseUrl = '';
        taskMediaKey = '';
      }
      if (!taskMediaKey) {
        try {
          const captureState = service.getAutoCaptureState();
          if (captureState.taskId === payload.taskId) {
            taskMediaKey = captureState.mediaKey ?? '';
          }
        } catch {
          // Keep the task-row value.
        }
      }
      let currentCourseUrl = courseState.url;
      try {
        const liveUrl = runtime?.courseView.webContents.getURL() ?? '';
        if (liveUrl) currentCourseUrl = liveUrl;
      } catch {
        // Keep the last known course URL.
      }
      const currentMediaKey = playbackState.mediaKey ?? activeMediaState?.mediaKey ?? '';
      const lessonVerdict = evaluateDistillAudioChunkLesson({
        chunkCourseUrl: payload.courseUrl,
        taskCourseUrl,
        currentCourseUrl,
        chunkMediaKey: payload.mediaKey,
        taskMediaKey,
        currentMediaKey,
        blockedForLessonSwitch: distillAudioPausedTaskId === payload.taskId,
        drainingAfterFinalize: distillAudioDrainTaskId === payload.taskId
      });
      if (!lessonVerdict.ok) {
        appendLog('distill-audio-chunk-rejected', {
          taskId: payload.taskId,
          reason: 'lesson-mismatch',
          chunkCourseUrl: payload.courseUrl ?? null
        });
        return { ok: false, error: lessonVerdict.error ?? '音频分片来源不匹配' };
      }
      if (lessonVerdict.clearBlock && distillAudioPausedTaskId === payload.taskId) {
        distillAudioPausedTaskId = null;
      }
      try {
        const result = await service.ingestAudioChunk(payload);
        // Round 1 P0-2 / R6 P1-2: only release a flush waiter when the final
        // chunk was accepted by the exact bound (task, session, request) tuple.
        if (payload.final && result.ok) {
          completeDistillAudioFlush({
            taskId: payload.taskId,
            ...(result.captureSessionId !== undefined
              ? { captureSessionId: result.captureSessionId }
              : {}),
            ...(payload.flushRequestId !== undefined
              ? { flushRequestId: payload.flushRequestId }
              : {})
          });
        }
        broadcastState();
        return result;
      } catch (error) {
        kernel?.reportFailure('video-distill', 'ingestAudioChunk', error);
        broadcastState();
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
  );
  trustedIpc.handle(
    IPC.TasksStopWebDistill,
    async (): Promise<{ ok: boolean; stoppedTaskId: string | null }> => {
      // P1-02: a user stop supersedes any pending resume request chain.
      startWebDistillRequestSeq += 1;
      if (stopWebDistillInFlight) return stopWebDistillInFlight;
      const service = videoDistill?.service;
      if (!service) return { ok: false, stoppedTaskId: null };
      const flight = (async (): Promise<{ ok: boolean; stoppedTaskId: string | null }> => {
        try {
          const state = service.getAutoCaptureState();
          const expectedTaskId = state.active && state.taskId ? state.taskId : undefined;
          const expectedCaptureSessionId = expectedTaskId
            ? autoCaptureSessionIdOf(state)
            : undefined;
          if (state.active && state.taskId) {
            if (state.captureAudio !== false) {
              // Round 1 P0-2: let the renderer flush its ring buffer and wait
              // (bounded) for the tail chunk to be persisted before sealing.
              // R2: confirmed ACK vs 600ms timeout are distinct outcomes.
              const flushOutcome = await requestRendererAudioFlush(state.taskId, 'stop', {
                captureSessionId: expectedCaptureSessionId
              });
              const drain = await waitForDistillSessionDrain(
                service,
                state.taskId,
                LESSON_DRAIN_TIMEOUT_MS
              );
              if (!flushOutcome.ok || !drain.drained) {
                // P1-2: surface the incomplete tail instead of claiming a clean stop.
                appendLog('distill-stop-tail-incomplete', {
                  taskId: state.taskId,
                  flushTimedOut: !flushOutcome.ok,
                  drained: drain.drained,
                  timedOut: drain.timedOut,
                  pendingChunks: drain.pendingChunks
                });
                toast('info', DISTILL_TAIL_CONFIRM_TIMEOUT_TEXT);
              }
            }
          }
          const result = await service.stopWebDistill(
            expectedTaskId
              ? {
                  expectedTaskId,
                  ...(expectedCaptureSessionId ? { expectedCaptureSessionId } : {})
                }
              : undefined
          );
          foregroundDistillController?.clearIfTask(result.stoppedTaskId, expectedCaptureSessionId);
          distillFramesPausedForLesson = false;
          distillAudioPausedTaskId = null;
          broadcastState();
          return result;
        } catch (error) {
          kernel?.reportFailure('video-distill', 'stopWebDistill', error);
          return { ok: false, stoppedTaskId: null };
        } finally {
          stopWebDistillInFlight = null;
          distillFramesPausedForLesson = false;
          distillAudioPausedTaskId = null;
        }
      })();
      stopWebDistillInFlight = flight;
      return flight;
    }
  );
  trustedIpc.handle(
    IPC.TasksPromoteManual,
    async (_event, input: unknown): Promise<DistillTaskActionResult> => {
      if (isQuitting) return { ok: false, error: '应用正在退出，暂不接受新任务' };
      const service = videoDistill?.service;
      if (!service) return { ok: false, error: 'video-distill 插件尚未就绪' };
      try {
        const result = service.promoteManualSession(input as PromoteManualSessionInput);
        broadcastState();
        return result;
      } catch (error) {
        kernel?.reportFailure('video-distill', 'promoteManualSession', error);
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
  );
  trustedIpc.handle(
    IPC.TasksUpdate,
    async (event, input: unknown): Promise<DistillTaskActionResult> => {
      if (!isTrustedWorkbenchFrameSender(event)) return { ok: false, error: '不可信的请求来源' };
      if (!input || typeof input !== 'object') return { ok: false, error: '无效的任务更新' };
      const allowedFields = new Set([
        'id',
        'status',
        'title',
        'subject',
        'course',
        'lesson',
        'expectedPackId',
        'notePath',
        'note_path'
      ]);
      if (Object.keys(input).some((key) => !allowedFields.has(key))) {
        return { ok: false, error: '不允许直接更新该任务字段' };
      }
      const record = input as Partial<UpdateDistillTaskInput>;
      const rawRecord = input as Record<string, unknown>;
      const explicitNotePath =
        typeof rawRecord.notePath === 'string' && rawRecord.notePath.trim()
          ? rawRecord.notePath.trim()
          : typeof rawRecord.note_path === 'string' && rawRecord.note_path.trim()
            ? rawRecord.note_path.trim()
            : undefined;
      const taskId = typeof record.id === 'string' ? record.id : '';
      if (!taskId) return { ok: false, error: '缺少任务 ID' };
      try {
        if (
          record.status === 'cancelled' &&
          videoDistill &&
          isPureTaskCancellation(record as Record<string, unknown>)
        ) {
          // Cancellation is the user escape hatch: allowed while leased; service
          // advances draftGenerationSeq so late draft callbacks are discarded.
          const result = videoDistill.service.cancelTask(taskId);
          broadcastState();
          return result;
        }
        const leaseGuard = guardTaskMutationWhileLeased({
          taskId,
          action: 'update',
          patch: record as Record<string, unknown>
        });
        if (leaseGuard) return { ok: false, error: leaseGuard };
        let completionWarnings: string[] = [];
        if (record.status === 'distilled') {
          const task = taskStore.getTask(taskId);
          if (!task) return { ok: false, error: '任务不存在' };
          const verification = verifyVaultCompletionForTask({
            vault: notesVault,
            draftsDir: path.join(store.root, 'drafts'),
            task,
            expectedPackId: record.expectedPackId,
            ...(explicitNotePath ? { notePath: explicitNotePath } : {}),
            getMaterialVersion: (t) =>
              (
                videoDistill?.service as
                  | (VideoDistillServiceApi & {
                      getDraftMaterialVersion?: (task: DistillTask) => string | null;
                    })
                  | undefined
              )?.getDraftMaterialVersion?.(t) ?? null
          });
          if (verification.error) return { ok: false, error: verification.error };
          completionWarnings = verification.warnings;
          if (task.status === 'distilled') {
            return {
              ok: true,
              task,
              ...(completionWarnings.length > 0 ? { warnings: completionWarnings } : {})
            };
          }
        }
        const patch =
          record.status === 'distilled'
            ? {
                id: taskId,
                ...(record.expectedPackId !== undefined
                  ? { expectedPackId: record.expectedPackId }
                  : {}),
                status: 'distilled' as const,
                progress: 100,
                progressLabel: '已蒸馏并写回成品笔记'
              }
            : { ...(input as UpdateDistillTaskInput), id: taskId };
        const updated = taskStore.updateTask(patch);
        if (!updated) {
          return {
            ok: false,
            error:
              record.expectedPackId !== undefined ? '任务不存在或素材包绑定已变化' : '任务不存在'
          };
        }
        events.emit('tasks:changed', { taskId });
        broadcastState();
        return {
          ok: true,
          task: updated,
          ...(completionWarnings.length > 0 ? { warnings: completionWarnings } : {})
        };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
  );
  trustedIpc.handle(IPC.TasksDelete, async (event, raw: unknown) => {
    if (!isTrustedWorkbenchFrameSender(event)) return { ok: false, error: '不可信的请求来源' };
    const record =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : null;
    const id =
      typeof raw === 'string'
        ? raw
        : record && typeof record.taskId === 'string'
          ? record.taskId
          : '';
    // Default is strictly non-destructive: task deletion never removes Vault videos.
    const deleteVaultVideo = record?.deleteVaultVideo === true;
    if (!id) return { ok: false, error: '缺少任务 ID' };
    return withVaultVideoLock(notesVault.root, async () => {
      try {
        const leaseBlock = guardTaskMutationWhileLeased({ taskId: id, action: 'delete' });
        if (leaseBlock) return { ok: false, error: leaseBlock };
        const originalTask = taskStore.getTask(id);
        if (!originalTask) return { ok: false, error: '任务不存在' };
        let trashTarget: string | null = null;
        let trashReason: string | null = null;
        if (deleteVaultVideo) {
          const sourceService = videoDistillSourceService();
          if (sourceService && typeof sourceService.canSafelyTrashTaskVaultVideo === 'function') {
            try {
              const verdict = await sourceService.canSafelyTrashTaskVaultVideo(id);
              if (verdict.allowed && verdict.absPath) trashTarget = verdict.absPath;
              else trashReason = verdict.error || '无法确认视频可安全删除';
            } catch (error) {
              trashReason = '无法确认视频可安全删除';
              appendLog('tasks-delete-vault-video-check-failed', {
                taskId: id,
                message: error instanceof Error ? error.message : String(error)
              });
            }
          } else {
            trashReason = '无法确认视频可安全删除';
          }
        }
        const latestTask = taskStore.getTask(id);
        const latestLeaseBlock = guardTaskMutationWhileLeased({ taskId: id, action: 'delete' });
        if (!latestTask) return { ok: false, error: '任务不存在' };
        if (latestLeaseBlock) return { ok: false, error: latestLeaseBlock };
        if (
          trashTarget &&
          (latestTask.vaultVideoRelPath !== originalTask.vaultVideoRelPath ||
            latestTask.vaultVideoSha256 !== originalTask.vaultVideoSha256 ||
            latestTask.vaultVideoBytes !== originalTask.vaultVideoBytes)
        ) {
          trashTarget = null;
          trashReason = '任务视频信息已变化';
        }
        if (videoDistill?.service && typeof videoDistill.service.cancelTask === 'function') {
          try {
            videoDistill.service.cancelTask(id);
          } catch {
            // Deleting the row must still succeed even if cancellation cleanup fails.
          }
        }
        const deleted = taskStore.deleteTask(id);
        if (!deleted) return { ok: false, error: '任务不存在' };
        let trashError: string | null = null;
        if (trashTarget) {
          try {
            await desktop.trashItem(trashTarget);
          } catch (error) {
            trashError = error instanceof Error ? error.message : String(error);
            appendLog('tasks-delete-vault-video-trash-failed', {
              taskId: id,
              message: trashError
            });
          }
        }
        events.emit('tasks:changed', { taskId: id });
        broadcastState();
        return trashError
          ? { ok: true, error: `任务已移除，但 Vault 视频移入${desktopSystemLabels(process.platform).trash}失败：${trashError}` }
          : trashReason
            ? { ok: true, error: `任务已移除，视频已保留：${trashReason}` }
            : { ok: true };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    });
  });
  trustedIpc.handle(
    IPC.TasksAssignProject,
    async (event, raw: unknown): Promise<TaskAssignProjectResult> => {
      if (!isTrustedWorkbenchFrameSender(event)) return { ok: false, error: '不可信的请求来源' };
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, error: '无效的项目归入请求' };
      }
      const record = raw as Record<string, unknown>;
      const taskIds = normalizeTaskIdList(record.taskIds);
      if (!taskIds || taskIds.length === 0) {
        return { ok: false, error: '请选择要归入项目的任务' };
      }
      if (
        record.projectId !== null &&
        record.projectId !== undefined &&
        typeof record.projectId !== 'string'
      ) {
        return { ok: false, error: '项目参数无效' };
      }
      let projectId =
        typeof record.projectId === 'string' && record.projectId.trim()
          ? record.projectId.trim()
          : null;
      const newProjectName =
        typeof record.newProjectName === 'string' ? record.newProjectName.trim() : '';
      let projectName: string | null = null;
      try {
        if (newProjectName) {
          // Reuse an existing same-name active project so the queue never splits
          // into two visually duplicate project headers.
          const listed = studyDeskHomeService?.listProjects?.();
          const normalized = newProjectName.replace(/\s+/g, ' ').trim().toLowerCase();
          const existing =
            listed && listed.ok
              ? listed.projects.find(
                  (project) =>
                    project.name.replace(/\s+/g, ' ').trim().toLowerCase() === normalized
                )
              : undefined;
          if (existing) {
            projectId = existing.id;
            projectName = existing.name;
          } else {
            if (!studyDeskHomeService) return { ok: false, error: '案头项目服务尚未就绪' };
            const saved = studyDeskHomeService.saveProject({ name: newProjectName });
            if (!saved.ok) return { ok: false, error: saved.error };
            projectId = saved.project.id;
            projectName = saved.project.name;
          }
        } else if (projectId) {
          const listed = studyDeskHomeService?.listProjects?.();
          const existing =
            listed && listed.ok
              ? listed.projects.find((project) => project.id === projectId)
              : undefined;
          if (!existing) return { ok: false, error: '项目不存在或已归档' };
          projectName = existing.name;
        }
        const updated = taskStore.assignTasksProject(taskIds, projectId);
        events.emit('tasks:changed', {});
        broadcastState();
        return { ok: true, updated, projectId, projectName };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
  );
  trustedIpc.handle(
    IPC.TasksSetArchived,
    (event, raw: unknown): TaskSetArchivedResult => {
      if (!isTrustedWorkbenchFrameSender(event)) return { ok: false, error: '不可信的请求来源' };
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, error: '无效的归档请求' };
      }
      const record = raw as Record<string, unknown>;
      const taskIds = normalizeTaskIdList(record.taskIds);
      if (!taskIds || taskIds.length === 0) {
        return { ok: false, error: '请选择要归档或还原的任务' };
      }
      if (typeof record.archived !== 'boolean') {
        return { ok: false, error: '归档参数无效' };
      }
      try {
        const updated = taskStore.setTasksArchived(taskIds, record.archived);
        events.emit('tasks:changed', {});
        broadcastState();
        return { ok: true, updated };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
  );
  trustedIpc.handle(IPC.PrepareQueueList, (event) => {
    if (!isTrustedWorkbenchFrameSender(event)) return [];
    try {
      return prepareQueueScheduler?.listBatches() ?? [];
    } catch {
      return [];
    }
  });
  trustedIpc.handle(IPC.PrepareQueueEnqueue, (event, raw: unknown) => {
    if (!isTrustedWorkbenchFrameSender(event)) return { ok: false, error: '不可信的请求来源' };
    if (isQuitting) return { ok: false, error: '应用正在退出，暂不接受新备料批次' };
    if (!prepareQueueScheduler) return { ok: false, error: '批量备料队列尚未就绪' };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: '无效的批量备料请求' };
    }
    const record = raw as Record<string, unknown>;
    if (record.source !== 'desk' && record.source !== 'tasks') {
      return { ok: false, error: '无效的备料来源' };
    }
    const itemIds = normalizeTaskIdList(record.itemIds);
    if (!itemIds || itemIds.length === 0) {
      return { ok: false, error: '请选择至少 1 项待备料内容' };
    }
    const title = typeof record.title === 'string' ? record.title : undefined;
    try {
      return prepareQueueScheduler.enqueue({ source: record.source, itemIds, ...(title ? { title } : {}) });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  trustedIpc.handle(IPC.PrepareQueuePause, (event, rawBatchId: unknown) => {
    if (!isTrustedWorkbenchFrameSender(event)) return { ok: false, error: '不可信的请求来源' };
    if (!prepareQueueScheduler) return { ok: false, error: '批量备料队列尚未就绪' };
    const batchId = typeof rawBatchId === 'string' ? rawBatchId.trim() : '';
    if (!batchId) return { ok: false, error: '缺少批次 ID' };
    return prepareQueueScheduler.pause(batchId);
  });
  trustedIpc.handle(IPC.PrepareQueueResume, (event, rawBatchId: unknown) => {
    if (!isTrustedWorkbenchFrameSender(event)) return { ok: false, error: '不可信的请求来源' };
    if (isQuitting) return { ok: false, error: '应用正在退出，暂不恢复备料批次' };
    if (!prepareQueueScheduler) return { ok: false, error: '批量备料队列尚未就绪' };
    const batchId = typeof rawBatchId === 'string' ? rawBatchId.trim() : '';
    if (!batchId) return { ok: false, error: '缺少批次 ID' };
    return prepareQueueScheduler.resume(batchId);
  });
  trustedIpc.handle(IPC.PrepareQueueCancel, (event, rawBatchId: unknown) => {
    if (!isTrustedWorkbenchFrameSender(event)) return { ok: false, error: '不可信的请求来源' };
    if (!prepareQueueScheduler) return { ok: false, error: '批量备料队列尚未就绪' };
    const batchId = typeof rawBatchId === 'string' ? rawBatchId.trim() : '';
    if (!batchId) return { ok: false, error: '缺少批次 ID' };
    return prepareQueueScheduler.cancel(batchId);
  });
  trustedIpc.handle(IPC.PrepareQueueRetryItem, (event, rawItemId: unknown) => {
    if (!isTrustedWorkbenchFrameSender(event)) return { ok: false, error: '不可信的请求来源' };
    if (isQuitting) return { ok: false, error: '应用正在退出，暂不重试备料项' };
    if (!prepareQueueScheduler) return { ok: false, error: '批量备料队列尚未就绪' };
    const itemId = typeof rawItemId === 'string' ? rawItemId.trim() : '';
    if (!itemId) return { ok: false, error: '缺少备料项 ID' };
    return prepareQueueScheduler.retryItem(itemId);
  });
  trustedIpc.handle(IPC.PrepareQueueDismissBatch, (event, rawBatchId: unknown) => {
    if (!isTrustedWorkbenchFrameSender(event)) return { ok: false, error: '不可信的请求来源' };
    if (!prepareQueueScheduler) return { ok: false, error: '批量备料队列尚未就绪' };
    const batchId = typeof rawBatchId === 'string' ? rawBatchId.trim() : '';
    if (!batchId) return { ok: false, error: '缺少批次 ID' };
    return prepareQueueScheduler.dismissBatch(batchId);
  });
  if (pipelineService) {
    registerPipelineIpc(trustedIpc, pipelineService, {
      isQuitting: () => isQuitting,
      log: appendLog
    });
  }
  trustedIpc.handle(IPC.AnnotationsList, (_event, rawUrl: unknown): WebAnnotation[] => {
    try {
      const url = typeof rawUrl === 'string' ? rawUrl.trim() : '';
      return annotationStore.listAnnotations(url ? { url } : { day: selectedDay });
    } catch {
      return [];
    }
  });
  trustedIpc.handle(IPC.AnnotationsDelete, (_event, id: unknown) => {
    const annotationId = typeof id === 'string' ? id : '';
    if (!annotationId) return { ok: false };
    try {
      const ok = annotationStore.deleteAnnotation(annotationId);
      if (ok) events.emit('annotations:changed', {});
      return { ok };
    } catch {
      return { ok: false };
    }
  });
  trustedIpc.handle(IPC.PluginsStatus, (): PluginHealth[] => {
    try {
      return kernel ? kernel.getHealth() : [];
    } catch {
      return [];
    }
  });
  trustedIpc.handle(
    IPC.WindowOpenModule,
    (_event, rawModuleId: unknown): OpenModuleWindowResult => {
      const moduleId = (typeof rawModuleId === 'string' ? rawModuleId : '') as ModuleId;
      if (!windowManager) return { ok: false, moduleId, detached: false, error: '窗口尚未就绪' };
      return windowManager.openModuleWindow(moduleId);
    }
  );
  trustedIpc.on(IPC.ChromeExtensionReveal, () => {
    void (async () => {
      try {
        if (!fs.existsSync(EXTENSION_DIR)) {
          toast('info', 'Chrome 扩展目录尚未安装（extension/）');
          return;
        }
        const error = await desktop.openPath(EXTENSION_DIR);
        appendLog('chrome-extension-reveal', { dir: EXTENSION_DIR, error: error || null });
        if (error) toast('error', `无法打开扩展目录：${error}`);
      } catch (error) {
        toast(
          'error',
          `无法打开扩展目录：${error instanceof Error ? error.message : String(error)}`
        );
      }
    })();
  });
  trustedIpc.handle(IPC.VaultPickDir, async () => {
    try {
      if (isQuitting) return { ok: false, error: '应用正在退出' };
      const result = await desktop.showOpenDialog({
        properties: ['openDirectory', 'createDirectory']
      });
      if (result.canceled || !result.filePaths[0]) return { ok: false, canceled: true };
      if (isQuitting) return { ok: false, error: '应用正在退出' };
      const vaultDir = path.resolve(result.filePaths[0]);
      if (!fs.statSync(vaultDir).isDirectory()) return { ok: false, error: '请选择有效目录' };
      const saved = saveSettingsWithResult(userDataDir, { vaultDir });
      if (!saved.ok || !saved.persisted) return { ok: false, error: saved.error || '保存目录失败' };
      settings = saved.settings;
      return { ok: true, vaultDir, requiresRestart: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  trustedIpc.handle(IPC.AppRelaunch, () => {
    appQuitCoordinator.requestRelaunch();
  });
  trustedIpc.handle(IPC.FrameFeedbackGetStats, () => frameFeedback.getStats());
  trustedIpc.handle(IPC.FrameFeedbackOpenDir, async () => {
    fs.mkdirSync(frameFeedback.directory, { recursive: true });
    return desktop.openPath(frameFeedback.directory);
  });
  trustedIpc.handle(
    IPC.FrameFeedbackExportDataset,
    async (): Promise<FrameFeedbackExportResult> => {
      try {
        const chosen = await desktop.showOpenDialog({
          properties: ['openDirectory', 'createDirectory']
        });
        if (chosen.canceled || !chosen.filePaths[0]) return { canceled: true };
        const parent = fs.realpathSync(chosen.filePaths[0]);
        for (const root of [vaultRoot, frameFeedback.directory]) {
          const relative = path.relative(
            fs.existsSync(root) ? fs.realpathSync(root) : root,
            parent
          );
          const insideRoot =
            !relative ||
            (!relative.startsWith('..' + path.sep) &&
              relative !== '..' &&
              !path.isAbsolute(relative));
          if (insideRoot) {
            return { error: '请选择笔记库和样本库以外的导出目录' };
          }
        }
        const date = new Date().toISOString().slice(0, 10);
        return frameFeedback.exportDataset(
          path.join(parent, `StudyDesk-frames-${date}-${crypto.randomUUID().slice(0, 8)}`)
        );
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
    }
  );
  trustedIpc.handle(IPC.FrameFeedbackClear, () => frameFeedback.clear());
  trustedIpc.handle(IPC.SettingsGet, (): PublicStudyDeskSettings => {
    refreshSettingsDiagnostics();
    return buildPublicSettings();
  });
  trustedIpc.handle(IPC.SettingsUpdate, (_event, raw: unknown): SettingsUpdateResult => {
    try {
      const patch =
        raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as UpdateSettingsInput) : {};
      if (isQuitting) return { ok: false, error: '应用正在退出，设置未写入' };
      // D03: surface persistence failures instead of reporting a silent ok.
      const previousHiddenModules = [...settings.plugins.hiddenModules];
      const saved = saveSettingsWithResult(userDataDir, patch);
      if (saved.settings) {
        settings = saved.settings;
        try {
          buildMenu();
        } catch {
          // Menu refresh is best-effort during shutdown.
        }
        frameFeedback.configure(settings.frameFeedbackEnabled, settings.frameFeedbackMaxMb);
        for (const moduleId of OPTIONAL_HIDEABLE_MODULES) {
          if (
            settings.plugins.hiddenModules.includes(moduleId) &&
            !previousHiddenModules.includes(moduleId)
          ) {
            windowManager?.closeModuleWindow(moduleId);
          }
        }
      }
      const persistedOk = saved.ok !== false && saved.persisted !== false;
      audioState = {
        ...audioState,
        transcriber: transcriber.name,
        transcriberDetail: transcriber.detail
      };
      refreshSettingsDiagnostics();
      if (saved.refused === true) {
        // N01: a credential-origin refusal is a validation error, not a disk failure.
        appendLog('settings-update-refused', { error: saved.error ?? null });
        toast('error', saved.error ?? '接口地址来源已变更，已拒绝继承旧 API Key');
        return {
          ok: false,
          settings: buildPublicSettings(),
          persisted: false,
          error: saved.error
        };
      }
      if (saved.conflicts && saved.conflicts.length > 0) {
        appendLog('settings-update-conflict', {
          fields: saved.conflicts.map((item) => item.path)
        });
        return {
          ok: false,
          settings: buildPublicSettings(),
          persisted: false,
          conflicts: saved.conflicts,
          error: saved.error ?? '设置已被另一窗口修改，请刷新后重试'
        };
      }
      if (!persistedOk) {
        const failure = saved.error ?? saved.warning ?? '设置未能写入磁盘，已保留原设置';
        settingsDiagnostics = {
          ...settingsDiagnostics,
          persistError: failure
        };
        appendLog('settings-persist-failed', { error: failure });
        toast('error', `设置未能保存到磁盘，已保留原设置：${failure}`);
      }
      refreshSettingsSummary();
      broadcastState();
      return {
        ok: persistedOk,
        settings: buildPublicSettings(),
        persisted: saved.persisted,
        warning: saved.warning,
        error: saved.error ?? (persistedOk ? undefined : (saved.warning ?? '设置未能写入磁盘'))
      };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  trustedIpc.handle(
    IPC.SettingsTestEndpoint,
    async (_event, raw: unknown): Promise<TestEndpointResult> => {
      // P13: accept `{ kind, draft }` and the legacy bare kind string.
      const parsed = parseSettingsTestRequest(raw);
      if (!parsed) {
        return { ok: false, kind: 'llm', error: '未知的端点类型' };
      }
      return testOpenAiEndpoint(settings, parsed.kind, parsed.draft);
    }
  );
  trustedIpc.handle(IPC.LessonNoteGet, (_event, rawUrl: unknown): LessonNoteRecord | null => {
    const courseUrl = typeof rawUrl === 'string' ? rawUrl.trim() : '';
    if (!courseUrl) return null;
    try {
      return store.getLessonNote(courseUrl);
    } catch (error) {
      // Astra R2 P0-3: never disguise a DB read failure as "no note yet" (`null`),
      // which would cause the renderer to overwrite an existing note at revision 0.
      appendLog('lesson-note-get-error', {
        courseUrl,
        message: error instanceof Error ? error.message : String(error)
      });
      throw error;
    }
  });
  trustedIpc.handle(IPC.LessonNoteSyncRefs, (event, raw: unknown): boolean =>
    applyLessonNoteSyncRefsForSender(event.sender, raw)
  );
  trustedIpc.handle(IPC.LessonNoteSave, (event, raw: unknown): LessonNoteActionResult => {
    try {
      const input = (raw && typeof raw === 'object' ? raw : {}) as Partial<SaveLessonNoteInput>;
      if (typeof input.markdown === 'string') {
        // P0-2: fence save-derived refs behind the same monotonic clientSaveSeq as sync-refs,
        // so a late older save can never erase newer refs (e.g. an immediately inserted card).
        registerLessonNoteSaveRefsForSender(event.sender, input);
      }
      const result = handleLessonNoteSaveRequest(store, raw);
      broadcastState();
      return result;
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  trustedIpc.handle(IPC.LessonNoteList, (_event, rawDay: unknown): LessonNoteRecord[] => {
    try {
      const dayFilter = typeof rawDay === 'string' && rawDay.trim() ? rawDay.trim() : undefined;
      return store.listLessonNotes(dayFilter);
    } catch {
      return [];
    }
  });
  trustedIpc.handle(IPC.LessonNoteSaveToVault, (_event, raw: unknown): LessonNoteActionResult => {
    const input = (
      raw && typeof raw === 'object' ? raw : {}
    ) as Partial<SaveLessonNoteToVaultInput>;
    // R1: explicitly forward `expectedHash` + `mode` (overwrite binding).
    const mode =
      input.mode === 'new_copy' || input.mode === 'overwrite' || input.mode === 'create'
        ? input.mode
        : undefined;
    const expectedHash =
      typeof input.expectedHash === 'string' && input.expectedHash.trim()
        ? input.expectedHash.trim()
        : undefined;
    const result = saveLessonNoteToVault(
      { store, notesVault },
      {
        ...input,
        ...(mode ? { mode } : {}),
        ...(expectedHash ? { expectedHash } : {}),
        ...(input.overwrite === true ? { overwrite: true } : {})
      }
    );
    if (result.ok) {
      refreshNotesCache();
      refreshSettingsSummary();
      broadcastState();
    }
    return result;
  });
  trustedIpc.handle(IPC.KbStatus, (): KbStatus => {
    if (!kbStore) {
      return {
        chunkCount: 0,
        noteCount: 0,
        lessonNoteCount: 0,
        transcriptCount: 0,
        embeddingConfigured: false,
        embeddingModel: settings.embedding.model,
        embeddedChunkCount: 0,
        lastIndexedAt: null
      };
    }
    return kbStore.getStatus(settings.embedding);
  });
  trustedIpc.handle(IPC.KbReindex, async (): Promise<KbReindexResult> => {
    if (!kbStore) {
      return {
        ok: false,
        status: {
          chunkCount: 0,
          noteCount: 0,
          lessonNoteCount: 0,
          transcriptCount: 0,
          embeddingConfigured: false,
          embeddingModel: settings.embedding.model,
          embeddedChunkCount: 0,
          lastIndexedAt: null
        },
        embeddedNew: 0,
        error: '知识库尚未初始化'
      };
    }
    try {
      const result = await kbStore.reindex({
        store,
        vaultRoot,
        embeddingConfig: settings.embedding
      });
      refreshSettingsSummary();
      broadcastState();
      return result;
    } catch (error) {
      return {
        ok: false,
        status: kbStore.getStatus(settings.embedding),
        embeddedNew: 0,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });
  trustedIpc.handle(IPC.KbSearch, async (_event, raw: unknown): Promise<KbSearchResult> => {
    const record = (raw && typeof raw === 'object' ? raw : {}) as {
      query?: unknown;
      limit?: unknown;
    };
    const query = typeof record.query === 'string' ? record.query : '';
    const limit = typeof record.limit === 'number' ? record.limit : 8;
    if (!kbStore) return { ok: false, mode: 'keyword', hits: [], error: '知识库尚未初始化' };
    return kbStore.search(query, limit, settings.embedding);
  });
  trustedIpc.handle(IPC.TasksRunOfflineAsr, async (_event, rawTaskId: unknown) => {
    const taskId = typeof rawTaskId === 'string' ? rawTaskId.trim() : '';
    if (!taskId) return { ok: false, error: '缺少任务 ID' };
    if (isQuitting) return { ok: false, error: '应用正在退出，暂不接受新任务' };
    const service = videoDistill?.service;
    if (!service || typeof service.runOfflineAsr !== 'function') {
      return { ok: false, error: 'video-distill 插件尚未就绪' };
    }
    try {
      const result = await service.runOfflineAsr(taskId);
      broadcastState();
      return result;
    } catch (error) {
      kernel?.reportFailure('video-distill', 'runOfflineAsr', error);
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  trustedIpc.handle(IPC.TasksFinishPreparation, async (_event, rawTaskId: unknown) => {
    const taskId = typeof rawTaskId === 'string' ? rawTaskId.trim() : '';
    if (!taskId) return { ok: false, error: '缺少任务 ID' };
    if (isQuitting) return { ok: false, error: '应用正在退出，暂不接受新任务' };
    const service = videoDistill?.service;
    if (!service || typeof service.finishInterruptedPreparation !== 'function') {
      return { ok: false, error: 'video-distill 插件尚未就绪' };
    }
    try {
      const result = await service.finishInterruptedPreparation(taskId);
      broadcastState();
      return result;
    } catch (error) {
      kernel?.reportFailure('video-distill', 'finishInterruptedPreparation', error);
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  trustedIpc.handle(
    IPC.TasksAiDraft,
    async (_event, rawTaskId: unknown): Promise<AiDraftResult> => {
      const taskId = typeof rawTaskId === 'string' ? rawTaskId.trim() : '';
      if (!taskId) return { ok: false, taskId: '', error: '缺少任务 ID' };
      const service = videoDistill?.service;
      if (!service || typeof service.generateAiDraft !== 'function') {
        return { ok: false, taskId, error: 'video-distill 插件尚未就绪' };
      }
      try {
        const result = await service.generateAiDraft(taskId);
        broadcastState();
        return result;
      } catch (error) {
        kernel?.reportFailure('video-distill', 'generateAiDraft', error);
        return { ok: false, taskId, error: error instanceof Error ? error.message : String(error) };
      }
    }
  );
  trustedIpc.handle(
    IPC.TasksAiDraftRead,
    async (_event, rawTaskId: unknown): Promise<AiDraftResult> => {
      const taskId = typeof rawTaskId === 'string' ? rawTaskId.trim() : '';
      if (!taskId) return { ok: false, taskId: '', error: '缺少任务 ID' };
      const service = videoDistill?.service;
      if (!service || typeof service.readAiDraft !== 'function') {
        return { ok: false, taskId, error: 'video-distill 插件尚未就绪' };
      }
      try {
        const result = await service.readAiDraft(taskId);
        broadcastState();
        return result;
      } catch (error) {
        kernel?.reportFailure('video-distill', 'readAiDraft', error);
        return { ok: false, taskId, error: error instanceof Error ? error.message : String(error) };
      }
    }
  );
  trustedIpc.handle(
    IPC.TasksAiDraftPublish,
    async (_event, raw: unknown): Promise<AiDraftResult> => {
      const record =
        raw && typeof raw === 'object' && !Array.isArray(raw)
          ? (raw as Partial<PublishAiDraftInput>)
          : {};
      const taskId = typeof record.taskId === 'string' ? record.taskId.trim() : '';
      if (!taskId) return { ok: false, taskId: '', error: '缺少任务 ID' };
      const service = videoDistill?.service;
      if (!service || typeof service.publishAiDraft !== 'function') {
        return { ok: false, taskId, error: 'video-distill 插件尚未就绪' };
      }
      try {
        const expectedDraftHash =
          typeof record.expectedDraftHash === 'string' && record.expectedDraftHash.trim()
            ? record.expectedDraftHash.trim()
            : undefined;
        const result = await service.publishAiDraft({
          taskId,
          ...(record.mode === 'create' || record.mode === 'new_copy' || record.mode === 'overwrite'
            ? { mode: record.mode }
            : {}),
          ...(expectedDraftHash ? { expectedDraftHash } : {}),
          ...(typeof record.expectedDraftId === 'string'
            ? { expectedDraftId: record.expectedDraftId }
            : {}),
          ...(Object.prototype.hasOwnProperty.call(record, 'expectedPackId')
            ? { expectedPackId: record.expectedPackId ?? null }
            : {}),
          ...(record.recoverPending === true ? { recoverPending: true } : {})
        });
        if (result.ok) {
          refreshNotesCache();
          refreshSettingsSummary();
        }
        broadcastState();
        return result;
      } catch (error) {
        kernel?.reportFailure('video-distill', 'publishAiDraft', error);
        return { ok: false, taskId, error: error instanceof Error ? error.message : String(error) };
      }
    }
  );
  if (pdfPlugin) {
    registerPdfPptIpc(trustedIpc, pdfPlugin.service, async () => {
      try {
        const options: Electron.OpenDialogOptions = {
          title: '选择 PDF 或 PPT 文档',
          properties: ['openFile', 'multiSelections'],
          filters: [
            { name: 'PDF / PPT 文档', extensions: ['pdf', 'ppt', 'pptx'] },
            { name: '所有文件', extensions: ['*'] }
          ]
        };
        const result = await desktop.showOpenDialog(options);
        const filePath = result.canceled ? null : (result.filePaths[0] ?? null);
        return {
          canceled: result.canceled || filePath === null,
          filePath,
          fileName: filePath ? path.basename(filePath) : null,
          filePaths: result.canceled ? [] : result.filePaths
        };
      } catch (error) {
        appendLog('pick-pdf-document-error', {
          message: error instanceof Error ? error.message : String(error)
        });
        return { canceled: true, filePath: null, fileName: null, filePaths: [] };
      }
    });
  }
  if (practicePlugin) {
    registerPracticeIpc(ipcMain, practicePlugin.service, trustedIpc);
    try {
      registerPracticeV2Ipc(
        trustedIpc,
        practiceV2Facade() as unknown as Parameters<typeof registerPracticeV2Ipc>[1],
        {
          isTrustedSender: isTrustedPracticeV2Sender,
          openEvidence: async (input) => {
            try {
              return await openPracticeV2Evidence(input);
            } catch (error) {
              appendLog('practice-v2-navigate-error', {
                message: error instanceof Error ? error.message : String(error)
              });
              return practiceV2Receipt(
                input.requestId,
                input.questionId,
                'blocked',
                '来源定位失败',
                null,
                'exception'
              );
            }
          },
          revealExport: async (input) => {
            try {
              return await revealPracticeV2Export({ exportId: input.exportId });
            } catch (error) {
              return {
                ok: false,
                blocked: true,
                error: error instanceof Error ? error.message : '导出定位失败'
              };
            }
          }
        }
      );
    } catch (error) {
      appendLog('practice-v2-ipc-error', {
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }
  if (practiceV3Service) {
    try {
      registerPracticeV3Ipc(trustedIpc, practiceV3Service, { log: appendLog });
    } catch (error) {
      appendLog('practice-v3-ipc-error', {
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }
  trustedIpc.handle(
    IPC.CardRetryTranscribe,
    async (_event, rawCardId: unknown): Promise<CardRetryTranscribeResult> => {
      const cardId = typeof rawCardId === 'string' ? rawCardId.trim() : '';
      if (!cardId) return { ok: false, cardId: '', segments: 0, error: '缺少卡片 ID' };
      if (isQuitting) {
        return { ok: false, cardId, segments: 0, error: '应用正在退出，暂不接受转写重试' };
      }
      try {
        // Astra #02-07: honour the owning task's ASR lock before the retry.
        // A local lock is always retained; a remote lock is the user's explicit
        // task-level choice, never an implicit global default.
        const service = videoDistillSourceService();
        const lock = service?.resolveCardAsrProviderForRetry?.(cardId);
        if (!lock) {
          return {
            ok: false,
            cardId,
            segments: 0,
            error: '无法确认卡片的任务归属与 ASR 锁，已拒绝回落到全局默认引擎'
          };
        }
        const privacy = enforceLocalTaskAsrPrivacy({
          taskAsrProvider: lock?.provider ?? null,
          requestedProvider: null,
          allowRemoteOverride: false,
          ownership: lock?.ownership,
          lockOk: lock?.ok,
          lockError: lock?.error
        });
        if (!privacy.ok) {
          return { ok: false, cardId, segments: 0, error: privacy.error };
        }
        if (!lock.binding) {
          return {
            ok: false,
            cardId,
            segments: 0,
            error: '无法绑定卡片音频快照，已拒绝重试转写'
          };
        }
        const result = await retryCardTranscribe(
          {
            store,
            transcriber,
            transcribeAudioFile: transcriberPlugin?.service.transcribeAudioFile,
            provider: privacy.provider,
            binding: lock.binding,
            onTranscriptUpdated: (info) => {
              syncExtensionAudioChunkAfterTranscribe({
                cardId: info.cardId,
                status: info.status,
                segments: info.segments,
                error: info.error
              });
            },
            onCardChanged: (day) => {
              try {
                events.emit('cards:changed', { day });
              } catch {
                // The event bus isolates listeners; a broadcast failure must not fail the retry.
              }
              broadcastState();
            }
          },
          cardId
        );
        if (result.ok) toast('success', '已重新转写该卡片');
        return result;
      } catch (error) {
        kernel?.reportFailure('transcriber', 'retryCardTranscribe', error);
        return {
          ok: false,
          cardId,
          segments: 0,
          transcriptStatus: 'failed',
          error: error instanceof Error ? error.message : String(error)
        };
      }
    }
  );
  const deskService = studyDeskHomeService;
  if (deskService) {
    const expandDouyinInText = async (value: string): Promise<string> => {
      if (!isDouyinShortUrl(value.trim())) return value;
      const resolved = await resolveDouyinShortUrl(value.trim());
      return resolved.ok ? resolved.canonicalUrl : value;
    };
    const expandDeskBatchInput = async (raw: unknown): Promise<unknown> => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
      const record = raw as Record<string, unknown>;
      const next: Record<string, unknown> = { ...record };
      if (typeof record.text === 'string' && record.text.includes('v.douyin.com')) {
        const lines = record.text.split(/\r?\n/);
        const expandedLines = await Promise.all(lines.map((line) => expandDouyinInText(line)));
        next.text = expandedLines.join('\n');
      }
      if (Array.isArray(record.lines)) {
        next.lines = await Promise.all(
          record.lines.map((line) => (typeof line === 'string' ? expandDouyinInText(line) : line))
        );
      }
      if (Array.isArray(record.entries)) {
        next.entries = await Promise.all(
          record.entries.map(async (entry) => {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
            const copy = { ...(entry as Record<string, unknown>) };
            if (typeof copy.url === 'string' && isDouyinShortUrl(copy.url)) {
              const resolved = await resolveDouyinShortUrl(copy.url);
              if (resolved.ok) copy.url = resolved.canonicalUrl;
            } else if (typeof copy.text === 'string' && isDouyinShortUrl(copy.text)) {
              const resolved = await resolveDouyinShortUrl(copy.text);
              if (resolved.ok) copy.text = resolved.canonicalUrl;
            }
            return copy;
          })
        );
      }
      return next;
    };
    const deskIpcProxy = {
      handle: (channel: string, listener: Parameters<typeof trustedIpc.handle>[1]) => {
        if (channel === DESK_IPC_CHANNELS.addBatch) {
          trustedIpc.handle(channel, async (event, arg, ...rest) => {
            const expanded = await expandDeskBatchInput(arg);
            return listener(event, expanded, ...rest);
          });
          return;
        }
        trustedIpc.handle(channel, listener);
      }
    };
    registerStudyDeskHomeIpc(deskIpcProxy as typeof trustedIpc, deskService, {
      pickLocalVideos: async (options?: { mode?: 'files' | 'directory' }) => {
        const directory = options?.mode === 'directory';
        const result = await desktop.showOpenDialog({
          title: directory ? '选择视频文件夹' : '选择本地视频',
          properties: directory ? ['openDirectory'] : ['openFile', 'multiSelections'],
          filters: directory
            ? undefined
            : [
                {
                  name: '视频文件',
                  extensions: Array.from(VIDEO_EXTENSIONS).map((extension) =>
                    extension.replace(/^\./, '')
                  )
                }
              ]
        });
        return { canceled: result.canceled, filePaths: result.filePaths };
      },
      openSource: async (target: DeskOpenSourceTarget) => {
        if (target.kind === 'web_video') {
          if (!target.sourceUrl) {
            return { ok: false, code: 'INVALID_URL', error: '来源链接无效，无法打开' };
          }
          const result = await courseJumpController.jump({ url: target.sourceUrl });
          if (!result.ok) {
            return {
              ok: false,
              code: result.status === 'unavailable' ? 'NOT_READY' : 'VALIDATION_FAILED',
              error: result.error ?? '打开网页来源失败'
            };
          }
          const current = runtime?.courseView.webContents.getURL() ?? '';
          if (/^https?:\/\//i.test(current)) persistConfig({ lastCourseUrl: current });
          sendToUi(IPC.StudyDeskAction, {
            type: 'open-source',
            kind: 'web_video',
            itemId: target.itemId,
            url: target.sourceUrl
          } satisfies DeskActionEvent);
          appendLog('desk-open-web-source', {
            itemId: target.itemId,
            url: redactUrlForLog(target.sourceUrl)
          });
          return { ok: true, itemId: target.itemId };
        }
        const localPath = target.localPath;
        if (
          !localPath ||
          !path.isAbsolute(localPath) ||
          !VIDEO_EXTENSIONS.has(path.extname(localPath).toLowerCase())
        ) {
          return { ok: false, code: 'INVALID_LOCAL_VIDEO', error: '本地视频路径无效' };
        }
        try {
          const stat = fs.lstatSync(localPath);
          if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0) {
            return { ok: false, code: 'INVALID_LOCAL_VIDEO', error: '本地视频不可用' };
          }
        } catch {
          return { ok: false, code: 'INVALID_LOCAL_VIDEO', error: '本地视频不存在或无法访问' };
        }
        const openError = await desktop.openPath(localPath);
        if (openError) {
          return { ok: false, code: 'INTERNAL_ERROR', error: openError };
        }
        appendLog('desk-open-local-source', { itemId: target.itemId });
        return { ok: true, itemId: target.itemId };
      },
      openNote: (target: DeskOpenNoteTarget) => {
        if (!target.relPath) {
          return { ok: false, code: 'NO_NOTE', error: '成品笔记路径缺失' };
        }
        if (path.resolve(target.vaultRoot) !== path.resolve(notesVault.root)) {
          return { ok: false, code: 'NO_NOTE', error: '成品笔记不在当前 Vault 中' };
        }
        let absPath = '';
        try {
          absPath = notesVault.validateNoteRelPath(target.relPath);
          const stat = fs.lstatSync(absPath);
          if (stat.isSymbolicLink() || !stat.isFile()) {
            return { ok: false, code: 'NOTE_MISSING', error: '成品笔记不可用' };
          }
        } catch {
          return { ok: false, code: 'NOTE_MISSING', error: '成品笔记不存在或无法访问' };
        }
        sendToUi(IPC.StudyDeskAction, {
          type: 'open-note',
          itemId: target.itemId,
          relPath: target.relPath,
          title: target.title
        } satisfies DeskActionEvent);
        appendLog('desk-open-note', { itemId: target.itemId });
        return { ok: true, itemId: target.itemId };
      },
      startDistill: async (target: DeskStartDistillTarget) => {
        if (isQuitting) {
          return { ok: false, code: 'NOT_READY', error: '应用正在退出，暂不接受新任务' };
        }
        // Re-check the distilled red line immediately before creating a task.
        const recheck = await deskService.resolveStartDistill(target.itemId);
        if (!recheck.ok) {
          return { ok: false, code: recheck.code, error: recheck.error };
        }
        const fresh = recheck.target;
        if (fresh.activeTaskIds && fresh.activeTaskIds.length > 0 && fresh.existingTaskId) {
          return { ok: true, itemId: fresh.itemId, taskId: fresh.existingTaskId };
        }
        const service = videoDistill?.service;
        if (!service) {
          return { ok: false, code: 'NOT_READY', error: 'video-distill 插件尚未就绪' };
        }
        try {
          if (fresh.kind === 'web_video') {
            if (!fresh.sourceUrl) {
              return { ok: false, code: 'INVALID_URL', error: '来源链接无效，无法开始蒸馏' };
            }
            const started = await service.startWebDistill({
              mode: 'download_url',
              url: fresh.sourceUrl,
              title: fresh.title,
              contentProfile: settings.distill.contentProfile,
              contentUseAdvanced: settings.distill.contentUseAdvanced,
              frameMode: settings.distill.defaultDetectionMode,
              detectionMode: settings.distill.defaultDetectionMode,
              sensitivity: settings.distill.defaultSensitivity,
              intervalSeconds: settings.distill.defaultIntervalSeconds,
              captureAudio: settings.distill.captureAudio,
              asrMode: settings.asr.mode,
              asrProvider: settings.asr.provider
            } as Parameters<typeof service.startWebDistill>[0]);
            if (!started.ok || !started.task) {
              return {
                ok: false,
                code: ('code' in started && started.code === 'YTDLP_MISSING'
                  ? 'YTDLP_MISSING'
                  : 'INTERNAL_ERROR') as 'INTERNAL_ERROR',
                error: started.error ?? '开始蒸馏失败'
              };
            }
            return {
              ok: true,
              itemId: fresh.itemId,
              taskId: started.task.id,
              packId: started.task.packId ?? null
            };
          }
          if (!fresh.localPath) {
            return { ok: false, code: 'INVALID_LOCAL_VIDEO', error: '本地视频路径无效' };
          }
          const submitTrusted = service.submitLocalVideo as (
            input: SubmitLocalVideoInput,
            trusted: {
              relativeDir?: string | null;
              expectedSha256?: string | null;
              expectedBytes?: number | null;
              retryTaskId?: string | null;
            }
          ) => Promise<DistillTaskActionResult>;
          const started = await submitTrusted.call(
            service,
            buildLocalVideoSubmitInput({
              filePath: fresh.localPath,
              title: fresh.title,
              hostingMode: settings.distill.localVideoHostingMode,
              asrMode: settings.asr.mode,
              distill: {
                ...settings.distill,
                defaultMaxFrames: settings.distill.defaultMaxFrames ?? 0
              }
            }),
            {
              relativeDir: (fresh as DeskStartDistillTarget & { relativeDir?: string | null })
                .relativeDir,
              expectedSha256: fresh.sha256,
              expectedBytes: fresh.bytes,
              retryTaskId: fresh.retryable ? fresh.existingTaskId : null
            }
          );
          if (!started.ok || !started.task) {
            return {
              ok: false,
              code: 'INTERNAL_ERROR',
              error: started.error ?? '开始蒸馏失败'
            };
          }
          if (started.task.vaultVideoRelPath) {
            const attach = deskService.attachTaskToItem as (
              itemId: string,
              taskId: string,
              packId: string | null,
              vaultRelPath: string
            ) => unknown;
            attach.call(
              deskService,
              fresh.itemId,
              started.task.id,
              started.task.packId ?? null,
              started.task.vaultVideoRelPath
            );
          }
          return {
            ok: true,
            itemId: fresh.itemId,
            taskId: started.task.id,
            packId: started.task.packId ?? null
          };
        } catch (error) {
          return {
            ok: false,
            code: 'INTERNAL_ERROR',
            error: error instanceof Error ? error.message : String(error)
          };
        }
      },
      log: (event, detail) => appendLog(event, detail)
    });
  }
  if (flashcardsPlugin) {
    try {
      registerFlashcardsIpc(trustedIpc, flashcardsPlugin.service, () => getVaultRoot());
    } catch (error) {
      appendLog('flashcards-ipc-register-error', {
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }
}

function courseFrameTitle(
  wc: Electron.WebContents,
  url: string,
  mediaTitle?: string | null
): string {
  const realMediaTitle = normalizeMediaTitle(mediaTitle);
  if (realMediaTitle) return realMediaTitle;
  let title = '';
  try {
    title = cleanTitle(wc.getTitle());
  } catch {
    title = '';
  }
  if (!title) {
    try {
      title = url ? new URL(url).hostname : '媒体页';
    } catch {
      title = '媒体页';
    }
  }
  return title;
}

/**
 * Three-tier course frame capture:
 *   Tier 1  video-canvas : decoded <video> frame via offscreen canvas (pure,
 *                          no danmaku / login dialog / ads / player chrome).
 *   Tier 2  video-rect   : wc.capturePage(letterbox-free content rect × zoom)
 *                          for tainted (cross-origin) or blank (DRM) videos.
 *   Tier 3  viewport     : whole page fallback ONLY when the caller explicitly
 *                          opted in (`allowViewportFallback: true`, B02).
 */
export interface CaptureCourseFrameOptions {
  allowViewportFallback?: boolean;
  ignoreDistillPause?: boolean;
  /** Astra Final P1-5: read-only player capture must not mutate global playbackState or observe distill lifecycle. */
  skipDistillObserve?: boolean;
}

async function captureCourseFrame(
  options: CaptureCourseFrameOptions = {}
): Promise<CapturedCourseFrame | null> {
  // B03: auto-finalize off + lesson switch → pause feeding the old session.
  if (distillFramesPausedForLesson && !options.ignoreDistillPause) return null;
  if (!runtime) return null;
  const wc = runtime.courseView.webContents;
  if (wc.isDestroyed()) return null;
  const url = wc.getURL();
  const startGeneration = courseViewGeneration;
  const isCaptureStale = (): boolean => {
    if (wc.isDestroyed()) return true;
    let currentUrl = '';
    try {
      currentUrl = wc.getURL();
    } catch {
      return true;
    }
    return isDirectFrameCaptureStale(
      { url, viewGeneration: startGeneration },
      { url: currentUrl, viewGeneration: courseViewGeneration }
    );
  };
  try {
    let probe: VideoFrameProbeResult | null = null;
    let probeError: string | null = null;
    try {
      const raw = await withTimeout(
        wc.executeJavaScript(VIDEO_FRAME_PROBE, true),
        2500,
        '视频帧提取'
      );
      if (raw && typeof raw === 'object') probe = raw as VideoFrameProbeResult;
    } catch (error) {
      probeError = error instanceof Error ? error.message : String(error);
      appendLog('course-video-probe-error', {
        message: probeError
      });
    }
    if (isCaptureStale()) return null;

    let anchorSeconds = 0;
    let durationSeconds: number | null = null;
    let paused = true;
    let ended = false;
    let videoWidth = 0;
    let videoHeight = 0;
    let playbackRate = 1;
    let seeking = false;
    let readyState = 0;
    let visibleFraction = 0;
    let media: MediaIdentity | null = null;
    const skipObserve = options.skipDistillObserve === true;
    if (probe?.found) {
      anchorSeconds = Number(probe.currentTime) || 0;
      durationSeconds =
        typeof probe.duration === 'number' && Number.isFinite(probe.duration)
          ? probe.duration
          : null;
      paused = probe.paused === true;
      ended = probe.ended === true;
      videoWidth = Number(probe.videoWidth) || 0;
      videoHeight = Number(probe.videoHeight) || 0;
      playbackRate = Number(probe.playbackRate) || 1;
      seeking = Boolean(probe.seeking);
      readyState = Number(probe.readyState) || 0;
      visibleFraction = Number(probe.visibleFraction) || 0;
      media = normalizeMediaIdentity(probe.media, url);
      if (media) {
        media.anchorSeconds = anchorSeconds;
        media.durationSeconds = durationSeconds;
        media.paused = paused;
        media.ended = ended;
        media.visibleFraction = visibleFraction;
      }
      if (!skipObserve) {
        playbackState = {
          found: true,
          currentTime: anchorSeconds,
          duration: durationSeconds,
          paused,
          ended,
          error: null,
          playbackRate,
          seeking,
          readyState,
          media,
          ...(media
            ? {
                mediaKey: media.mediaKey,
                mediaTitle: media.title,
                mediaAuthor: media.author,
                singleVideoUrl: media.singleVideoUrl,
                videoId: media.videoId,
                isFeedEntry: media.isFeedEntry
              }
            : {})
        };
      }
    } else {
      const playback = skipObserve
        ? ((await probePlaybackNow(800)) ?? { ...EMPTY_PLAYBACK })
        : await readPlaybackNow(800);
      if (isCaptureStale()) return null;
      if (!skipObserve) {
        playbackState = playback;
      }
      anchorSeconds = playback.found ? playback.currentTime : 0;
      durationSeconds = playback.duration;
      paused = playback.paused;
      ended = playback.ended === true;
      playbackRate = playback.playbackRate ?? 1;
      seeking = Boolean(playback.seeking);
      readyState = playback.readyState ?? 0;
      media = playback.media ?? normalizeMediaIdentity(probe?.media, url);
      if (media) {
        media.anchorSeconds = anchorSeconds;
        media.durationSeconds = durationSeconds;
        media.paused = paused;
        media.ended = ended;
        media.visibleFraction = Number(probe?.visibleFraction ?? media.visibleFraction ?? 0);
        visibleFraction = media.visibleFraction ?? 0;
      }
    }
    if (!skipObserve && probe?.found) {
      const prevMedia = activeMediaState;
      const frameBoundary = prevMedia
        ? classifyBoundary(
            {
              mediaKey: prevMedia.mediaKey,
              videoId: prevMedia.videoId,
              canonicalUrl: prevMedia.pageUrl || url,
              mediaSrc: prevMedia.src,
              durationSeconds: prevMedia.durationSeconds,
              lastAnchorSeconds: prevMedia.anchorSeconds,
              maxObservedAnchor: prevMedia.anchorSeconds,
              sawPlayingOrProgress: prevMedia.paused !== true || (prevMedia.anchorSeconds ?? 0) > 0
            },
            {
              found: true,
              currentTime: anchorSeconds,
              durationSeconds,
              paused,
              ended,
              seeking,
              playbackRate,
              mediaKey: media?.mediaKey ?? null,
              videoId: media?.videoId ?? null,
              canonicalUrl: media?.pageUrl || url,
              mediaSrc: media?.src ?? null,
              identityConflict: media?.identityConflict === true
            }
          )
        : null;
      if (frameBoundary?.boundary && frameBoundary.kind === 'confirmed') {
        foregroundDistillController?.observePlayback(playbackState);
      }
    }
    if (!skipObserve) {
      if (media?.identityConflict !== true) {
        void observeMediaProbe(media, playbackState, 'frame');
      } else {
        const quarantineBase = activeMediaState ?? media;
        if (quarantineBase) {
          bindActiveSessionMedia({
            ...quarantineBase,
            title: null,
            identityConflict: true,
            titleVerified: false
          });
        }
        if (!lastBroadcastQuarantined) {
          lastBroadcastQuarantined = true;
          broadcastState();
        }
      }
    }
    const safeMediaTitle = verifiedMediaTitleOf(media);
    const title = courseFrameTitle(wc, url, safeMediaTitle);
    const mediaFields = {
      ended,
      ...(media
        ? {
            mediaKey: media.mediaKey,
            videoId: media.videoId,
            mediaSrc: media.src,
            mediaTitle: safeMediaTitle,
            mediaAuthor: media.author,
            singleVideoUrl: media.singleVideoUrl,
            visibleFraction,
            pageUrl: media.pageUrl || url,
            ...(media.titleVerified !== undefined
              ? { mediaTitleVerified: media.titleVerified }
              : {}),
            ...(media.titleOwnerId ? { mediaTitleOwnerId: media.titleOwnerId } : {}),
            ...(media.identityConflict !== undefined
              ? { identityConflict: media.identityConflict }
              : {})
          }
        : { pageUrl: url })
    };

    if (probe?.ok && typeof probe.dataUrl === 'string') {
      const marker = 'base64,';
      const markerAt = probe.dataUrl.indexOf(marker);
      if (markerAt >= 0) {
        const png = Buffer.from(probe.dataUrl.slice(markerAt + marker.length), 'base64');
        if (png.length > 0) {
          if (isCaptureStale()) return null;
          return {
            png,
            anchorSeconds,
            durationSeconds,
            title,
            url,
            paused,
            captureSource: 'video-canvas',
            videoWidth,
            videoHeight,
            playbackRate,
            seeking,
            readyState,
            ...mediaFields
          };
        }
      }
    }

    const contentRect = probe?.contentRect ?? null;
    const tierTwoEligible = probe?.reason === 'tainted' || probe?.reason === 'blank';
    if (
      probe?.found &&
      tierTwoEligible &&
      contentRect &&
      contentRect.width >= 40 &&
      contentRect.height >= 40
    ) {
      const bounds = runtime.courseView.getBounds();
      const zoom = wc.getZoomFactor() || 1;
      const rect = clampRect(
        {
          x: contentRect.x * zoom,
          y: contentRect.y * zoom,
          width: contentRect.width * zoom,
          height: contentRect.height * zoom
        },
        { width: bounds.width, height: bounds.height }
      );
      if (isUsableRect(rect, 1)) {
        try {
          const image = await withTimeout(wc.capturePage(rect), 5000, '媒体视频区域截图');
          if (isCaptureStale()) return null;
          // P1-03: re-probe actual media identity after async rect capture.
          // Fail-closed: drop the frame if media identity changed, conflicted, or vanished.
          let postRectProbe: ProbeResult | null = null;
          try {
            const rawPost = await withTimeout(
              wc.executeJavaScript(PLAYBACK_PROBE, true),
              1200,
              '截图后媒体复验'
            );
            if (rawPost && typeof rawPost === 'object') postRectProbe = rawPost as ProbeResult;
          } catch {
            appendLog('course-video-rect-identity-reprobe-failed', { url });
            return null;
          }
          if (isCaptureStale()) return null;
          const postRectUrl = wc.getURL() || url;
          const postRectMedia = normalizeMediaIdentity(postRectProbe?.media, postRectUrl);
          const rectDrift = detectRectCaptureMediaDrift(
            {
              found: true,
              url: media?.pageUrl || url,
              mediaKey: media?.mediaKey ?? null,
              videoId: media?.videoId ?? null,
              mediaSrc: media?.src ?? null,
              mediaStable: media?.stable,
              generation: startGeneration
            },
            {
              found: Boolean(postRectProbe?.found),
              url: postRectMedia?.pageUrl || postRectUrl,
              mediaKey: postRectMedia?.mediaKey ?? null,
              videoId: postRectMedia?.videoId ?? null,
              mediaSrc: postRectMedia?.src ?? null,
              mediaStable: postRectMedia?.stable,
              identityConflict: postRectMedia?.identityConflict === true,
              generation: courseViewGeneration
            }
          );
          if (rectDrift) {
            appendLog('course-video-rect-identity-changed', {
              reason: rectDrift,
              url: postRectUrl
            });
            return null;
          }
          if (!image.isEmpty()) {
            return {
              png: image.toPNG(),
              anchorSeconds,
              durationSeconds,
              title,
              url,
              paused,
              captureSource: 'video-rect',
              videoWidth,
              videoHeight,
              playbackRate,
              seeking,
              readyState,
              ...mediaFields
            };
          }
        } catch (error) {
          appendLog('course-video-rect-capture-error', {
            message: error instanceof Error ? error.message : String(error)
          });
        }
      }
    }

    // B02: never silently fall back to a whole-page screenshot — a login
    // overlay / comment section must not be recorded as a course frame.
    if (options.allowViewportFallback !== true) {
      const probeFailure = probeError ?? (typeof probe?.error === 'string' ? probe.error : null);
      appendLog('course-frame-missing', {
        url,
        reason: probeError ? 'probe-error' : (probe?.reason ?? 'no-video'),
        videoFound: Boolean(probe?.found),
        ...(probeFailure ? { error: probeFailure.slice(0, 200) } : {})
      });
      return null;
    }

    const image = await withTimeout(wc.capturePage(), 5000, '媒体画面截图');
    if (isCaptureStale()) return null;
    if (image.isEmpty()) return null;
    return {
      png: image.toPNG(),
      anchorSeconds,
      durationSeconds,
      title,
      url,
      paused,
      captureSource: 'viewport',
      videoWidth,
      videoHeight,
      playbackRate,
      seeking,
      readyState,
      ...mediaFields
    };
  } catch (error) {
    appendLog('course-frame-capture-error', {
      message: error instanceof Error ? error.message : String(error)
    });
    return null;
  }
}

function installTestHooks(): void {
  if (!E2E) return;
  const api = {
    snapshot: () => ({
      state: buildState(),
      cards: cards.map(toDto),
      diagnostics: {
        lastPersist,
        lastNoteWrite,
        lastAudioGrab,
        lastExtensionCapture,
        storePath: store ? store.root : null,
        migration: lastMigrationReport,
        receiver: receiver
          ? { host: receiver.host, port: receiver.port, url: receiver.url, token: receiver.token }
          : null,
        displayMediaCalls: [...displayMediaCalls],
        courseMuted: runtime ? runtime.courseView.webContents.isAudioMuted() : false,
        courseAudible: runtime ? runtime.courseView.webContents.isCurrentlyAudible() : false,
        captureBusy,
        selectionActive: selection.active,
        courseEditable,
        crashReports: crashGuard ? crashGuard.recentReports() : [],
        bounds: runtime
          ? {
              window: runtime.win.getContentSize(),
              course: runtime.courseView.getBounds(),
              selector: runtime.selectorView.getBounds(),
              selectorVisible: runtime.selectorView.getVisible(),
              courseVisible: runtime.courseView.getVisible(),
              hasDomBounds: windowManager?.hasDomBounds() ?? false,
              topbarHeight: TOPBAR_HEIGHT
            }
          : null
      }
    }),
    pressCourseKey: (key: string) => {
      if (!runtime) return;
      const wc = runtime.courseView.webContents;
      wc.focus();
      wc.sendInputEvent({ type: 'keyDown', keyCode: key });
      wc.sendInputEvent({ type: 'keyUp', keyCode: key });
    },
    pressSelectorKey: (key: string) => {
      if (!runtime) return;
      const wc = runtime.selectorView.webContents;
      wc.focus();
      wc.sendInputEvent({ type: 'keyDown', keyCode: key });
      wc.sendInputEvent({ type: 'keyUp', keyCode: key });
    },
    dragSelection: async (rect: Rect) => {
      if (!runtime || !selection.active) throw new Error('selection is not active');
      const wc = runtime.selectorView.webContents;
      wc.focus();
      const x0 = Math.round(rect.x);
      const y0 = Math.round(rect.y);
      const x1 = Math.round(rect.x + rect.width);
      const y1 = Math.round(rect.y + rect.height);
      wc.sendInputEvent({ type: 'mouseMove', x: x0, y: y0 });
      await sleep(20);
      wc.sendInputEvent({ type: 'mouseDown', x: x0, y: y0, button: 'left', clickCount: 1 });
      await sleep(20);
      for (let step = 1; step <= 6; step += 1) {
        const x = Math.round(x0 + ((x1 - x0) * step) / 6);
        const y = Math.round(y0 + ((y1 - y0) * step) / 6);
        wc.sendInputEvent({ type: 'mouseMove', x, y, button: 'left' });
        await sleep(15);
      }
      wc.sendInputEvent({ type: 'mouseUp', x: x1, y: y1, button: 'left', clickCount: 1 });
      return true;
    },
    previewSelection: async (rect: Rect) => {
      if (!runtime) return false;
      const script = `window.__studydeskPreview && window.__studydeskPreview(${JSON.stringify(rect)})`;
      const result = await withTimeout(
        runtime.selectorView.webContents.executeJavaScript(script, true),
        2000,
        '预览框选'
      );
      return result === true;
    },
    openCourse: (url: string) => navigateCourse(url),
    seek: (seconds: number) => seekTo(seconds),
    waitForIdle: async (timeoutMs = 15000) => {
      const startedAt = Date.now();
      while (Date.now() - startedAt < timeoutMs) {
        if (!selection.active && !captureBusy && !audioState.grabbing) return true;
        await sleep(100);
      }
      return false;
    },
    waitFor: async (predicate: string, timeoutMs = 15000) => {
      const checker = new Function(`return (${predicate});`) as () => boolean;
      const startedAt = Date.now();
      while (Date.now() - startedAt < timeoutMs) {
        if (checker()) return true;
        await sleep(100);
      }
      return false;
    },
    captureWindow: async (outPath: string, targetWindowId?: number, moduleId?: string) => {
      if (!runtime) throw new Error('window not ready');
      let captureTarget = runtime.win;
      let captureManager = windowManager;
      if (typeof targetWindowId === 'number' && Number.isFinite(targetWindowId)) {
        const moduleTarget = Array.from(moduleWindows).find((win) => win.id === targetWindowId);
        if (!moduleTarget || moduleTarget.isDestroyed()) {
          throw new Error('module capture window not found');
        }
        captureTarget = moduleTarget;
        captureManager = null;
      } else if (typeof moduleId === 'string' && moduleId.trim()) {
        const moduleTarget = Array.from(moduleWindows).find((win) => {
          if (win.isDestroyed()) return false;
          try {
            return new URL(win.webContents.getURL()).searchParams.get('module') === moduleId;
          } catch {
            return false;
          }
        });
        if (!moduleTarget) throw new Error(`module window not found: ${moduleId}`);
        captureTarget = moduleTarget;
        captureManager = null;
      }
      let contentBounds = captureTarget.getContentBounds();
      let width = contentBounds.width;
      let height = contentBounds.height;
      if (
        moduleId === 'practice' &&
        captureTarget !== runtime.win &&
        (width > 820 || height > 560)
      ) {
        // macOS can clamp a hidden window to a larger minimum during its first
        // layout pass. Re-assert the required compact detached viewport and
        // use the actual content bounds for evidence dimensions.
        try {
          captureTarget.setContentSize(820, 560);
        } catch {
          // Fall back to the actual bounds if the platform refuses the resize.
        }
        contentBounds = captureTarget.getContentBounds();
        width = contentBounds.width;
        height = contentBounds.height;
      }
      const bounds = captureManager?.getCourseBounds() ?? {
        x: 0,
        y: TOPBAR_HEIGHT,
        width: Math.round(width * COURSE_RATIO),
        height: Math.max(1, height - TOPBAR_HEIGHT)
      };
      const courseVisible = captureManager
        ? captureManager.isCourseVisible()
        : captureTarget === runtime.win && runtime.courseView.getVisible() !== false;
      const uiImage = await captureTarget.webContents.capturePage();
      const courseImage =
        captureTarget === runtime.win && courseVisible && bounds.width > 0 && bounds.height > 0
          ? await runtime.courseView.webContents.capturePage()
          : null;
      const selectorVisible =
        captureTarget === runtime.win &&
        (selection.active || runtime.selectorView.getVisible() === true);
      const selectorImage =
        captureTarget === runtime.win && selectorVisible && bounds.width > 0 && bounds.height > 0
          ? await runtime.selectorView.webContents.capturePage()
          : null;
      const shell = `<!doctype html><html><body style="margin:0;width:${width}px;height:${height}px;overflow:hidden;background:#faf6ef;position:relative;">
<img id="shot-ui" style="position:absolute;left:0;top:0;width:${width}px;height:${height}px;display:block;">
<img id="shot-course" style="position:absolute;left:${bounds.x}px;top:${bounds.y}px;width:${bounds.width}px;height:${bounds.height}px;display:none;">
<img id="shot-selector" style="position:absolute;left:${bounds.x}px;top:${bounds.y}px;width:${bounds.width}px;height:${bounds.height}px;display:none;">
</body></html>`;
      const composer = new BrowserWindow({
        width,
        height,
        useContentSize: true,
        frame: false,
        show: false,
        backgroundColor: '#faf6ef',
        icon: WINDOW_ICON,
        webPreferences: { sandbox: true, backgroundThrottling: false }
      });
      try {
        await composer.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(shell)}`);
        const data = {
          ui: uiImage.toDataURL(),
          course: courseImage ? courseImage.toDataURL() : null,
          selector: selectorImage ? selectorImage.toDataURL() : null
        };
        // Images are injected with JS instead of living in the data: URL, which has a 2MB limit.
        await withTimeout(
          composer.webContents.executeJavaScript(
            `(async () => {
            const load = (id, url) => new Promise((resolve, reject) => {
              const img = document.getElementById(id);
              img.onload = () => resolve(true);
              img.onerror = () => reject(new Error('image failed to load: ' + id));
              img.src = url;
            });
            await load('shot-ui', ${JSON.stringify(data.ui)});
            if (${data.course ? 'true' : 'false'}) {
              await load('shot-course', ${JSON.stringify(data.course ?? '')});
              document.getElementById('shot-course').style.display = 'block';
            }
            if (${data.selector ? 'true' : 'false'}) {
              await load('shot-selector', ${JSON.stringify(data.selector ?? '')});
              document.getElementById('shot-selector').style.display = 'block';
            }
            await new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 150)))
            );
            return true;
          })()`,
            true
          ),
          8000,
          '合成窗口图片'
        );
        const image = await withTimeout(composer.webContents.capturePage(), 5000, '合成窗口截图');
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        const png = image.toPNG();
        fs.writeFileSync(outPath, png);
        return {
          path: outPath,
          bytes: png.length,
          pixelWidth: image.getSize().width,
          pixelHeight: image.getSize().height
        };
      } finally {
        composer.destroy();
      }
    }
  };
  (globalThis as Record<string, unknown>).__studydeskTest = api;
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (SILENT_E2E || isQuitting) return;
    if (runtime && !runtime.win.isDestroyed()) {
      focusMainWindow(runtime.win);
      return;
    }
    if (!startupReadyForWindow || creatingMainWindow) {
      pendingSecondInstanceFocus = true;
      return;
    }
    if (app.isReady()) {
      createWindow();
    }
  });
}

function buildTranscriberLike(instance: Transcriber): TranscriberLike {
  return {
    get name() {
      return instance.name;
    },
    get detail() {
      return instance.detail;
    },
    transcribe(wavPath, context) {
      return instance.transcribe(wavPath, context);
    }
  };
}

function getForegroundDistillController(): ForegroundDistillController {
  if (!foregroundDistillController) {
    foregroundDistillController = new ForegroundDistillController({
      getService: () =>
        (videoDistill?.service ?? null) as unknown as ReturnType<
          ConstructorParameters<typeof ForegroundDistillController>[0]['getService']
        >,
      getTaskStore: () => taskStore,
      isQuitting: () => isQuitting,
      isCourseViewVisible: () => {
        try {
          return Boolean(
            runtime &&
              !runtime.win.isDestroyed() &&
              !runtime.courseView.webContents.isDestroyed() &&
              runtime.courseView.getVisible()
          );
        } catch {
          return false;
        }
      },
      ensureWorkbench: async (timeoutMs) => {
        if (!runtime || runtime.win.isDestroyed() || runtime.win.webContents.isDestroyed()) {
          return { ok: false, reason: 'window_unavailable', error: 'StudyDesk 主窗口尚未就绪' };
        }
        try {
          const budget = Math.max(1, Math.min(6000, Math.trunc(timeoutMs ?? 6000)));
          const raw = await withTimeout(
            runtime.win.webContents.executeJavaScript(
              "typeof window.__studyDeskEnsureWorkbench === 'function' ? window.__studyDeskEnsureWorkbench() : { ok: false, reason: 'helper_unavailable', error: '学习台切换接口尚未就绪' }",
              true
            ),
            budget,
            '切换到学习台'
          );
          if (raw && typeof raw === 'object' && (raw as { ok?: unknown }).ok === true) {
            return { ok: true };
          }
          const record = (raw && typeof raw === 'object' ? raw : {}) as {
            reason?: unknown;
            error?: unknown;
          };
          return {
            ok: false,
            ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
            ...(typeof record.error === 'string' ? { error: record.error } : {})
          };
        } catch (error) {
          return {
            ok: false,
            reason: 'switch_error',
            error: error instanceof Error ? error.message : String(error)
          };
        }
      },
      navigateCourse: async (url, options) => {
        const expectedCanonical = canonicalizeLessonUrl(url) || null;
        foregroundExpectedNavCanonical = expectedCanonical;
        try {
          return await navigateCourse(url, options);
        } finally {
          if (foregroundExpectedNavCanonical === expectedCanonical) {
            foregroundExpectedNavCanonical = null;
          }
        }
      },
      getCurrentCourseUrl: () => {
        try {
          return runtime?.courseView.webContents.getURL() ?? courseState.url;
        } catch {
          return courseState.url;
        }
      },
      claimStartSeq: () => {
        if (startWebDistillInFlight && activeStartRequest?.resumeTaskId) return null;
        return ++startWebDistillRequestSeq;
      },
      isStartSeqCurrent: (seq) => startWebDistillRequestSeq === seq,
      probePlayback: (timeoutMs) => probePlaybackNow(timeoutMs),
      getPlaybackSnapshot: () => playbackState,
      runWebOp: async (command) => {
        if (!webCapture) return { ok: false, error: 'web-capture 插件尚未就绪' };
        if (command.op === 'seek-absolute' || command.op === 'seek-delta') {
          sharedUserSeekTracker.markSeeking(
            command.op === 'seek-absolute' ? command.seconds : null
          );
        }
        const result = await webCapture.runWebOp(command);
        broadcastState();
        return result;
      },
      seekToStart: async (options) => {
        if (!webCapture) return { ok: false, error: 'web-capture 插件尚未就绪' };
        sharedUserSeekTracker.markSeeking(0);
        const result = await webCapture.runWebOp({
          op: 'seek-absolute',
          seconds: 0,
          pauseFirst: true,
          ...(options?.expectedMediaKey ? { expectedMediaKey: options.expectedMediaKey } : {})
        });
        broadcastState();
        return result.ok
          ? { ok: true, ...(result.actualTime !== undefined ? { actualTime: result.actualTime } : {}) }
          : {
              ok: false,
              ...(result.code ? { code: result.code } : {}),
              ...(result.actualTime !== undefined ? { actualTime: result.actualTime } : {}),
              error: result.error ?? '未能精确定位到视频开头'
            };
      },
      userSeekTracker: sharedUserSeekTracker,
      setOutputMuted: (muted) => setOutputMuted(muted),
      getOutputMuted: () => outputMuted,
      getPlaybackRate: () => webCapture?.getBrowserNavState().playbackRate ?? playbackState.playbackRate ?? 1,
      captureCourseFrame: (options) => captureCourseFrame(options),
      requestAudioFlush: (taskId, reason, options) =>
        requestRendererAudioFlush(taskId, reason, options),
      waitForDrain: async (taskId, timeoutMs) => {
        const service = videoDistill?.service;
        if (!service) return { drained: true, timedOut: false, pendingChunks: 0 };
        return waitForDistillSessionDrain(service, taskId, timeoutMs ?? LESSON_DRAIN_TIMEOUT_MS);
      },
      observeMediaProbe: (media, playback, source) => observeMediaProbe(media, playback, source),
      notifyManualStop: (payload) => sendToUi(IPC.DistillManualStop, payload),
      notifyStateChanged: () => broadcastState(),
      onTasksChanged: (taskId) => {
        try {
          events.emit('tasks:changed', { taskId });
        } catch {
          /* best effort */
        }
      },
      toast: (tone, text) => toast(tone, text),
      log: appendLog,
      sameLessonUrl: isSameLessonUrl,
      isGenericTitle: isGenericPlatformTitle,
      normalizeTitle: normalizeMediaTitle
    });
  }
  return foregroundDistillController;
}

function buildVideoMcpReceiverContext(): VideoMcpContext {
  const deskAdapter = studyDeskHomeService ? createVideoMcpDeskAdapter(studyDeskHomeService) : null;
  const modelDirs = () => [
    path.join(userDataDir, 'models'),
    path.join(app.getPath('appData'), 'StudyDesk', 'models'),
    path.join(RESOURCES_DIR, 'models')
  ];
  const studyPlayerController = createStudyPlayerController({
    openUrl: async (url) => {
      const nav = await navigateCourse(url);
      if (!nav.ok) throw new Error(nav.error || '打开课程页面失败');
    },
    execOp: async (command) => {
      if (!webCapture) return { ok: false, code: 'FEATURE_UNAVAILABLE', error: 'web-capture 插件尚未就绪' };
      if (command.op === 'seek-absolute' || command.op === 'seek-delta') {
        sharedUserSeekTracker.markSeeking(
          command.op === 'seek-absolute' ? command.seconds : null
        );
      }
      const result = await webCapture.runWebOp(command);
      broadcastState();
      return result;
    },
    captureVideoFrame: async () => {
      const frame = await captureCourseFrame({
        allowViewportFallback: false,
        ignoreDistillPause: true,
        skipDistillObserve: true
      });
      if (!frame || !frame.png || frame.png.length === 0) {
        return { ok: false, code: 'CAPTURE_FAILED', error: '未能从当前播放器捕获有效视频帧' };
      }
      if (frame.captureSource === 'viewport') {
        return { ok: false, code: 'VIEWPORT_FALLBACK_DISALLOWED', error: '禁止整页视口截图降级' };
      }
      if (frame.identityConflict === true) {
        return {
          ok: false,
          code: 'MEDIA_MISMATCH',
          error: '当前视频页面存在媒体身份冲突（URL 与 DOM 视频不一致），已拒绝截图与补帧'
        };
      }
      return {
        ok: true,
        buffer: frame.png,
        mimeType: 'image/png',
        width: frame.videoWidth ?? 0,
        height: frame.videoHeight ?? 0,
        currentTime: frame.anchorSeconds,
        duration: frame.durationSeconds,
        paused: frame.paused,
        readyState: frame.readyState,
        sourceKind: frame.captureSource,
        pageUrl: frame.pageUrl ?? frame.url,
        mediaIdentity: {
          mediaKey: frame.mediaKey ?? null,
          title: frame.mediaTitle ?? null,
          author: frame.mediaAuthor ?? null,
          singleVideoUrl: frame.singleVideoUrl ?? null,
          pageUrl: frame.pageUrl ?? frame.url,
          identityConflict: false
        }
      };
    },
    readPlayback: async () => {
      // Astra Final P2-2: use nullable live probe so a timed-out probe is marked
      // stale and never mixes a cached mediaKey/time with a navigated URL.
      const snap = await probePlaybackNow(900).catch(() => null);
      const liveUrl = (() => {
        try {
          return runtime?.courseView.webContents.getURL() || null;
        } catch {
          return null;
        }
      })();
      if (!snap) {
        return {
          available: false,
          fresh: false,
          pageUrl: liveUrl,
          currentTime: null,
          duration: null,
          paused: null,
          ended: null,
          readyState: null,
          playbackRate: null,
          outputMuted,
          mediaIdentity: null
        };
      }
      return {
        available: true,
        fresh: true,
        pageUrl: snap.media?.pageUrl ?? liveUrl ?? null,
        currentTime: snap.currentTime ?? null,
        duration: snap.duration ?? null,
        paused: snap.paused ?? null,
        ended: snap.ended ?? null,
        readyState: snap.readyState ?? null,
        playbackRate: snap.playbackRate ?? null,
        outputMuted,
        mediaIdentity: snap.media
          ? {
              mediaKey: snap.media.mediaKey ?? null,
              title: verifiedMediaTitleOf(snap.media),
              author: snap.media.author ?? null,
              singleVideoUrl: snap.media.singleVideoUrl ?? null,
              pageUrl: snap.media.pageUrl ?? liveUrl ?? null,
              identityConflict: snap.media.identityConflict === true
            }
          : null
      };
    },
    getActiveCapture: () => {
      const service = videoDistill?.service;
      if (!service) return { active: false };
      const state = service.getAutoCaptureState();
      return {
        active: state.active === true,
        taskId: state.taskId ?? null,
        mediaKey: state.mediaKey ?? null,
        paused: state.suspendedForLessonSwitch === true
      };
    },
    appendSupplementalFrame: async (input) => {
      const impl = videoDistill?.service as VideoDistillServiceImpl | undefined;
      if (!impl) {
        throw Object.assign(new Error('video-distill 插件尚未就绪'), {
          code: 'FEATURE_UNAVAILABLE',
          status: 503
        });
      }
      const res = await impl.appendSupplementalFrame({
        taskId: input.taskId,
        jpeg: input.jpeg,
        anchorSeconds: input.anchorSeconds,
        mediaIdentity: {
          mediaKey: input.mediaIdentity.mediaKey ?? undefined,
          title: input.mediaIdentity.title ?? undefined,
          author: input.mediaIdentity.author ?? undefined,
          singleVideoUrl: input.mediaIdentity.singleVideoUrl ?? undefined,
          pageUrl: input.mediaIdentity.pageUrl ?? undefined,
          identityConflict: input.mediaIdentity.identityConflict === true
        }
      });
      if (!res.ok || !res.cardId) {
        const code = res.code ?? 'APPEND_FAILED';
        const status =
          code === 'TASK_NOT_FOUND'
            ? 404
            : code === 'INVALID_ARGUMENT'
              ? 400
              : code === 'INVALID_TASK_KIND'
                ? 422
                : code === 'FEATURE_UNAVAILABLE'
                  ? 503
                  : 409;
        throw Object.assign(new Error(res.error || '追加补帧失败'), { code, status });
      }
      broadcastState();
      return {
        card_id: res.cardId,
        task_id: res.taskId ?? input.taskId,
        pack_id: res.packId ?? null,
        frame_count: res.frameCount
      };
    }
  });
  return createVideoMcpContext({
    appVersion: app.getVersion(),
    platform: process.platform,
    resourcesDir: RESOURCES_DIR,
    buildInfo: appBuildInfo,
    getKernelHealth: (id) => getPluginHealth(kernel, id),
    context: {
      probes: {
        ytDlp: async () => {
          const probe = await probeYtDlp();
          const hint =
            probe.state === 'missing'
              ? `运行 ${desktopSystemLabels(process.platform).ytDlp} 后重启 StudyDesk`
              : probe.state === 'error' && probe.detail
                ? probe.detail
                : undefined;
          return { state: probe.state, ...(hint ? { hint } : {}) };
        },
        ffmpeg: async () => {
          const probe = await probeMediaBinary('ffmpeg');
          return {
            state: probe.state,
            hint:
              probe.state === 'missing'
                ? `未找到 ffmpeg：请运行 ${desktopSystemLabels(process.platform).ffmpeg} 后重启 StudyDesk`
                : probe.state === 'error'
                  ? (probe.detail ?? 'ffmpeg 探测失败')
                  : undefined
          };
        },
        ffprobe: async () => {
          const probe = await probeMediaBinary('ffprobe');
          return {
            state: probe.state,
            hint:
              probe.state === 'missing'
                ? `未找到 ffprobe：ffmpeg 安装包通常含 ffprobe；请运行 ${desktopSystemLabels(process.platform).ffmpeg} 后重启 StudyDesk`
                : probe.state === 'error'
                  ? (probe.detail ?? 'ffprobe 探测失败')
                  : undefined
          };
        },
        asr: (targetProvider) => {
          const resolvedProvider =
            targetProvider ??
            resolveDispatchAsrProvider({
              settingsProvider: settings.asr.provider,
              envPreference: process.env.STUDYDESK_TRANSCRIBER
            });
          const diagnostic = resolveAsrEffectiveDiagnostic({
            helperPath: HELPER_PATH,
            env: process.env,
            config: {
              transcriber: config.transcriber,
              whisperCliPath: config.whisperCliPath,
              whisperModelPath: config.whisperModelPath
            },
            modelDirs: modelDirs(),
            resourcesDir: RESOURCES_DIR,
            extraCliPaths: extraWhisperCliPaths(),
            getSettings: () => settings
          }, resolvedProvider);
          return {
            state: diagnostic.state,
            provider: diagnostic.provider,
            effective_provider: diagnostic.effectiveProvider,
            mode: settings.asr.mode,
            ...(diagnostic.hint ? { hint: diagnostic.hint } : {})
          };
        }
      },
      taskStore: taskStore as unknown as VideoMcpContext['taskStore'],
      service: (videoDistill?.service ?? null) as unknown as VideoMcpContext['service'],
      foreground: getForegroundDistillController(),
      desk: deskAdapter,
      notesVault,
      notes: buildNotesApi(),
      readPlayerStatus: async () => {
        // Astra Final P2-2: capture WebContents/URL/navigation generation around
        // the live probe so cross-page races report stale=true without blending
        // old mediaKey/time with a newly navigated URL.
        const wcBefore =
          runtime && !runtime.courseView.webContents.isDestroyed()
            ? runtime.courseView.webContents
            : null;
        let urlBefore: string | null = null;
        try {
          urlBefore = wcBefore?.getURL() || null;
        } catch {
          urlBefore = null;
        }
        const probeBefore = {
          wc: wcBefore,
          url: urlBefore,
          navigationGeneration: courseViewGeneration
        };
        const rawLive = await probePlaybackNow(900).catch(() => null);
        const wcAfter =
          runtime && !runtime.courseView.webContents.isDestroyed()
            ? runtime.courseView.webContents
            : null;
        let urlAfter: string | null = null;
        try {
          urlAfter = wcAfter?.getURL() || null;
        } catch {
          urlAfter = null;
        }
        const probeAfter = {
          wc: wcAfter,
          url: urlAfter,
          navigationGeneration: courseViewGeneration
        };
        const live = isPlaybackProbeFresh(probeBefore, probeAfter) ? rawLive : null;
        const visible = (() => {
          try {
            return Boolean(
              runtime &&
                !runtime.win.isDestroyed() &&
                !runtime.courseView.webContents.isDestroyed() &&
                runtime.courseView.getVisible()
            );
          } catch {
            return false;
          }
        })();
        const rawUrl = urlAfter ?? courseState.url ?? null;
        const lifecycle =
          (videoDistill?.service as VideoDistillServiceImpl | undefined)?.getCaptureLifecycle?.() ??
          null;
        return {
          player: {
            found: Boolean(live?.found),
            visible,
            url: sanitizeOutwardUrl(rawUrl),
            title: live?.media ? (verifiedMediaTitleOf(live.media) ?? null) : null,
            video_id: live?.videoId ?? live?.media?.videoId ?? null,
            media_key: live?.mediaKey ?? live?.media?.mediaKey ?? null,
            paused: live?.paused ?? true,
            ended: live?.ended === true,
            current_time_s: live?.found && Number.isFinite(live.currentTime) ? live.currentTime : 0,
            duration_s: live?.duration ?? null,
            playback_rate: live?.playbackRate ?? (webCapture?.getBrowserNavState().playbackRate ?? 1),
            output_muted: outputMuted,
            element_muted: live?.elementMuted === true,
            stale: !live
          },
          foreground: lifecycle
        };
      },
      controlStudyPlayer: (body) => studyPlayerController.control(body),
      readPreviewPage: (taskId, options) => readPreviewPage(userDataDir, taskId, options),
      removeTask: async ({ taskId, deleteVideo }) => {
        if (!store?.dbPath) {
          return {
            status: 503,
            body: { ok: false, code: 'FEATURE_UNAVAILABLE', error: '数据库尚未就绪' }
          };
        }
        const db = new DatabaseSync(store.dbPath);
        try {
          db.exec('PRAGMA busy_timeout = 5000');
          const result = await removeVideoTask(
            {
              db,
              storeRoot: store.root,
              thumbCacheDir: path.join(userDataDir, 'cache', 'thumbs'),
              vaultRoot: () => notesVault.root,
              agentMutableWindowHours: () => settings.agent.mutableWindowHours,
              isTaskBusy: (tid) => {
                const impl = videoDistill?.service as VideoDistillServiceImpl | undefined;
                if (!impl) return false;
                if (impl.isRunningTask?.(tid) || impl.isOfflineAsrRunning?.(tid)) return true;
                const life = impl.getCaptureLifecycle?.(tid);
                return Boolean(
                  life &&
                    (life.kind === 'foreground' || life.kind === 'background') &&
                    (life.phase === 'starting' ||
                      life.phase === 'capturing' ||
                      life.phase === 'paused' ||
                      life.phase === 'boundary_pending' ||
                      life.phase === 'draining')
                );
              },
              getActiveNoteRefs: (cardId) =>
                activeNoteRefsForCard(activeNoteRefsByWebContents, cardId).map((ref) => ref.lessonLabel),
              trashItem: (absPath) => desktop.trashItem(absPath),
              onRemoved: () => {
                cleanupPreviewArtifacts(userDataDir, taskId);
                try {
                  events.emit('tasks:changed', { taskId });
                } catch {
                  /* best effort */
                }
                sendToUi(IPC.StudyDeskChanged, { reason: 'tasks' } satisfies DeskChangedEvent);
                broadcastState();
              }
            },
            { taskId, actor: 'agent', deleteVideo }
          );
          if (!result.ok) {
            return {
              status: result.status,
              body: {
                ok: false,
                code: result.code,
                error: result.error,
                ...(result.mutable_until !== undefined ? { mutable_until: result.mutable_until } : {})
              }
            };
          }
          return {
            status: 200,
            body: result as unknown as Record<string, unknown>
          };
        } finally {
          try {
            db.close();
          } catch {
            /* ignore */
          }
        }
      },
      manageVault: async (body) => {
        if (!vaultWorkspaceService) {
          return {
            status: 503,
            body: { ok: false, code: 'FEATURE_UNAVAILABLE', error: '笔记库工作区服务尚未就绪' }
          };
        }
        return executeManageVault(vaultWorkspaceService, body, {
          getVaultRoot: () => notesVault.root,
          getAssetVersion: () => vaultAssetVersion,
          refreshCache: async () => {
            refreshNotesCache();
            if (kbStore) {
              await kbStore.reindex({
                store,
                vaultRoot,
                embeddingConfig: settings.embedding,
                vaultOnly: true
              });
            }
          },
          onChanged: (event) => {
            sendToUi(IPC.StudyDeskChanged, { reason: 'notes' } satisfies DeskChangedEvent);
            broadcastVaultWorkspaceChanged(event);
          }
        });
      },
      hasMaterial: (task) => {
        try {
          if (store.listCardsByTaskId(task.id).length > 0) return true;
        } catch {
          /* fall through to audio rows */
        }
        try {
          return taskStore.listAudioChunks(task.id).length > 0;
        } catch {
          return false;
        }
      },
      notifyDeskChanged: () => sendToUi(IPC.StudyDeskChanged, { reason: 'desk' }),
      onTasksChanged: (taskId) => {
        try {
          events.emit('tasks:changed', { taskId });
        } catch {
          /* UI refresh is best-effort after the DB write */
        }
      }
    },
    getSettings: () => settings,
    hasVpmPack: Boolean(vpmService),
    isPluginActive: (id) => {
      const health = getPluginHealth(kernel, id);
      return Boolean(health && (health.state === 'active' || health.state === 'registered'));
    }
  });
}

function extraWhisperCliPaths(): string[] {
  return process.platform === 'win32'
    ? [
        path.join(RESOURCES_DIR, 'bin', 'whisper-cli.exe'),
        path.join(userDataDir, 'tools', 'whisper-cli.exe'),
        ...(process.env.LOCALAPPDATA
          ? [path.join(process.env.LOCALAPPDATA, 'StudyDesk', 'tools', 'whisper-cli.exe')]
          : []),
        ...(process.env.USERPROFILE
          ? [path.join(process.env.USERPROFILE, 'scoop', 'shims', 'whisper-cli.exe')]
          : []),
        ...(process.env.NVM_SYMLINK
          ? [path.join(process.env.NVM_SYMLINK, 'whisper-cli.exe')]
          : [])
      ]
    : [
        '/opt/homebrew/bin/whisper-cli',
        '/usr/local/bin/whisper-cli',
        path.join(RESOURCES_DIR, 'bin', 'whisper-cli')
      ];
}

app.whenReady().then(async () => {
  desktop.suppressActivation(app);
  nativeTheme.themeSource = 'light';
  userDataDir = app.getPath('userData');
  fs.mkdirSync(userDataDir, { recursive: true });
  const buildInfo = readAppBuildInfo(app.getAppPath());
  appBuildInfo = buildInfo;
  const configLoad = loadConfigSafe(userDataDir);
  config = configLoad.config;
  configLoadWarning =
    [configLoad.warning, configLoad.corrupted ? '配置读取异常' : null]
      .filter((part): part is string => Boolean(part && part.trim()))
      .join('；') || null;
  settings = loadSettings(userDataDir);
  refreshSettingsDiagnostics();
  vaultRoot = resolveEffectiveVaultDir({
    envVault: process.env.STUDYDESK_VAULT,
    configuredVaultDir: settings.vaultDir || parseVaultArg(process.argv) || config.vaultPath,
    homeDir: app.getPath('home')
  });
  notesVault = new NotesVault(vaultRoot);
  notesVault.init();
  store = new StudyStore(path.join(userDataDir, 'store'));
  store.init();
  frameFeedback = new FrameFeedbackStore(userDataDir);
  frameFeedback.configure(settings.frameFeedbackEnabled, settings.frameFeedbackMaxMb);
  taskStore = new TaskStore({
    dbPath: store.dbPath,
    onDistilled: (task) => settleTaskFrameFeedback(frameFeedback, store, task)
  });
  taskStore.init();
  studyDeskHomeService = new StudyDeskHomeService({
    dbPath: store.dbPath,
    vaultRoot: () => getVaultRoot(),
    now: nowDate,
    onDeskChanged: () => sendToUi(IPC.StudyDeskChanged, { reason: 'desk' })
  });
  // Initializes the desk tables and safely backfills legacy video tasks
  // (manual notes / audio-only captures and missing digests are skipped).
  studyDeskHomeService.init();
  annotationStore = new AnnotationStore(store.dbPath);
  annotationStore.init();
  const kbInit = initializeStartupKbStore({
    dbPath: store.dbPath,
    vaultRoot
  });
  kbStore = kbInit.kbStore;
  const kbNeedsLegacyUpgradeReindex = kbInit.legacyUpgradeReindexScheduled;
  vpmStore = new VpmStore(store.dbPath);
  vpmStore.init();
  const localOcrProvider = createLocalOcrProvider({
    appRoot: APP_ROOT,
    ...(typeof process.resourcesPath === 'string' && process.resourcesPath
      ? { resourcesPath: process.resourcesPath }
      : {})
  });
  vpmService = new VpmService({
    store,
    frameFeedback,
    getTask: (id) => taskStore.getTask(id),
    vpmStore,
    imageProcessor: electronImageProcessor,
    baseUrl: () => receiver?.url ?? 'http://127.0.0.1:47821',
    exportRoot: path.join(userDataDir, 'store', 'exports'),
    ocrProvider: localOcrProvider,
    resolveTaskPackId: (taskId) => taskStore?.getTask(taskId)?.packId ?? null,
    onFrameFeedbackChanged: ({ taskIds }) => {
      broadcastToUi(IPC.StudyDeskChanged, {
        reason: 'frame-feedback',
        taskIds
      });
    }
  });
  // Non-silent application startup may lazily verify/cache the OCR helper
  // probe at idle. Silent tests never probe host resources.
  if (!SILENT_E2E) {
    setImmediate(() => {
      try {
        localOcrProvider.status();
      } catch {
        // OCR probing is optional and must never break startup.
      }
    });
  }
  lastMigrationReport = migrateLegacyVault(vaultRoot, store);
  if (lastMigrationReport.legacy) {
    appendLog('legacy-vault-migrated', {
      imported: lastMigrationReport.imported,
      skipped: lastMigrationReport.skipped,
      days: lastMigrationReport.days,
      removed: lastMigrationReport.removed,
      notesKept: lastMigrationReport.notesKept,
      errors: lastMigrationReport.errors
    });
  }
  initVaultWorkspaceService();
  try {
    const recovery = await vaultWorkspaceService?.recoverPendingMoveJournals();
    if (
      recovery &&
      (recovery.recovered > 0 || recovery.rolledBack > 0 || recovery.partial.length > 0)
    ) {
      appendLog('vault-move-journal-recovery', {
        status: recovery.status,
        recovered: recovery.recovered,
        rolledBack: recovery.rolledBack,
        partialCount: recovery.partial.length
      });
    }
  } catch (error) {
    appendLog('vault-move-journal-recovery-error', {
      message: error instanceof Error ? error.message : String(error)
    });
  }
  watchNotesVault();
  refreshNotesCache();
  if (kbNeedsLegacyUpgradeReindex && kbStore) {
    const activeKb = kbStore;
    const activeVault = vaultRoot;
    setImmediate(() => {
      if (isQuitting || kbStore !== activeKb) return;
      void activeKb
        .reindex({
          store,
          vaultRoot: activeVault,
          embeddingConfig: settings.embedding,
          vaultOnly: true
        })
        .then(() => {
          refreshSettingsSummary();
          broadcastState();
        })
        .catch((error: unknown) => {
          appendLog('kb-legacy-upgrade-reindex-error', {
            message: error instanceof Error ? error.message : String(error)
          });
        });
    });
  }
  refreshSettingsSummary();
  captureDay = dayKey(nowDate());
  selectedDay = captureDay;
  reloadCards();
  transcriber = createTranscriber({
    helperPath: HELPER_PATH,
    appDataDir: userDataDir,
    env: process.env,
    config: {
      transcriber: config.transcriber,
      whisperCliPath: config.whisperCliPath,
      whisperModelPath: config.whisperModelPath
    },
    modelDirs: [
      path.join(userDataDir, 'models'),
      path.join(app.getPath('appData'), 'StudyDesk', 'models'),
      path.join(RESOURCES_DIR, 'models')
    ],
    resourcesDir: RESOURCES_DIR,
    extraCliPaths: extraWhisperCliPaths(),
    getSettings: () => settings
  });
  audioState = {
    ...EMPTY_AUDIO,
    transcriber: transcriber.name,
    transcriberDetail: transcriber.detail
  };
  const transcriberLike = buildTranscriberLike(transcriber);
  events = new EventBus((event, error) => {
    appendLog('event-listener-error', {
      event,
      message: error instanceof Error ? error.message : String(error)
    });
  });
  try {
    practiceV3Service = new PracticeV3Service(store.dbPath, userDataDir);
  } catch (error) {
    practiceV3Service = null;
    appendLog('practice-v3-init-error', {
      message: error instanceof Error ? error.message : String(error)
    });
  }
  routeRegistry = new PluginRouteRegistry(appendLog);
  if (practiceV3Service) {
    // Must be registered before the legacy /api/practice/* route (which is
    // added during kernel.initAll()) so its 404 fallback cannot swallow V3.
    routeRegistry.registerRoute(
      'practice',
      createPracticeV3Routes(
        practiceV3Service,
        (type, data) => appendLog(`practice-v3:${type}`, data),
        (path) => {
          for (const win of BrowserWindow.getAllWindows()) {
            if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
              win.webContents.send(IPC.PracticeV3Changed, { path });
            }
          }
        }
      )
    );
  }
  routeRegistry.registerRoute(
    'vault-mcp',
    createKbRoutes(
      kbStore,
      () => settings.embedding,
      () => ({ store, vaultRoot }),
      () => {
        refreshSettingsSummary();
        broadcastState();
      }
    )
  );
  webCapture = createWebCapturePlugin({
    getWebContents: () => runtime?.courseView.webContents ?? null,
    getSession: () => runtime?.courseSession ?? null,
    getExtensionDir: () => EXTENSION_DIR,
    onStateChanged: () => broadcastState(),
    onInputStateChanged: (state) => applyCourseInputState(state),
    onSetOutputMuted: (muted) => setOutputMuted(muted),
    getOutputMuted: () => outputMuted
  });
  transcriberPlugin = createTranscriberPlugin({ transcriber: transcriberLike, log: appendLog });
  videoDistill = createVideoDistillPlugin({
    getDefaultAsrMode: () => settings.asr.mode,
    getDefaultAsrProvider: () => settings.asr.provider,
    getDefaultCaptureAudio: () => settings.distill.captureAudio !== false,
    getAutoFinalizeOnLessonSwitch: () => settings.distill.autoFinalizeOnLessonSwitch,
    getDefaultIntervalSeconds: () => settings.distill.defaultIntervalSeconds,
    getDefaultDetectionMode: () => settings.distill.defaultDetectionMode,
    getDefaultMaxFrames: () => settings.distill.defaultMaxFrames ?? 0,
    resolveLocalFallbackProvider: () => {
      const diagOpts = {
        helperPath: HELPER_PATH,
        env: process.env,
        config: {
          transcriber: config.transcriber,
          whisperCliPath: config.whisperCliPath,
          whisperModelPath: config.whisperModelPath
        },
        modelDirs: [
          path.join(userDataDir, 'models'),
          path.join(app.getPath('appData'), 'StudyDesk', 'models'),
          path.join(RESOURCES_DIR, 'models')
        ],
        resourcesDir: RESOURCES_DIR,
        extraCliPaths: extraWhisperCliPaths(),
        getSettings: () => settings
      };
      const whisperDiag = resolveAsrEffectiveDiagnostic(diagOpts, 'local-whisper');
      if (whisperDiag.state === 'configured' && whisperDiag.effectiveProvider === 'local-whisper') {
        return 'local-whisper';
      }
      if (process.platform === 'darwin') {
        const speechDiag = resolveAsrEffectiveDiagnostic(diagOpts, 'macos-speech');
        if (speechDiag.state === 'configured' && speechDiag.effectiveProvider === 'macos-speech') {
          return 'macos-speech';
        }
      }
      return null;
    },
    getAsrConfigFingerprint: (provider) => {
      if (provider === 'openai-api') {
        return {
          provider,
          normalizedBase: settings.asr.openai.baseUrl ?? '',
          model: settings.asr.openai.model ?? '',
          language: settings.asr.openai.language ?? 'auto'
        };
      }
      if (provider === 'macos-speech') {
        return {
          provider,
          normalizedBase: '',
          model: 'macos-speech',
          language: (process.env.STUDYDESK_SPEECH_LOCALE ?? 'zh-CN').trim() || 'zh-CN'
        };
      }
      // P1-11: resolve the actual auto-discovered Whisper model path instead of leaving model empty.
      const resolvedModel =
        resolveEffectiveWhisperModelPath({
          env: process.env,
          config: { whisperModelPath: config.whisperModelPath },
          modelDirs: [
            path.join(userDataDir, 'models'),
            path.join(app.getPath('appData'), 'StudyDesk', 'models'),
            path.join(RESOURCES_DIR, 'models')
          ]
        }) ?? '';
      return {
        provider,
        normalizedBase: '',
        model: resolvedModel,
        language: (process.env.STUDYDESK_WHISPER_LANG || 'zh').trim() || 'zh'
      };
    },
    userSeekTracker: sharedUserSeekTracker,
    onConfirmedBoundary: (event) => {
      if (event.isBackground) return;
      foregroundDistillController?.handleConfirmedServiceBoundary(event);
    },
    onPreSampleBoundary: (event) => {
      foregroundDistillController?.handlePreSampleBoundary(event);
    },
    continueForegroundPreSample: async ({ taskId, task, strategy }) => {
      const controller = getForegroundDistillController();
      try {
        const result = await controller.continuePreSample({ taskId, task, strategy });
        return { ok: true, task: result.task };
      } catch (error) {
        if (error instanceof ForegroundDistillError) {
          return { ok: false, code: error.code, error: error.message };
        }
        throw error;
      }
    },
    getActiveCardNoteRefs: (cardId) =>
      activeNoteRefsForCard(activeNoteRefsByWebContents, cardId).map((ref) => ref.lessonLabel),
    generateAiDraft: runAiDraft,
    getVaultRoot: () => notesVault.root,
    trashFile: (absPath) => desktop.trashItem(absPath)
  });
  pipelineService = new DistillPipelineService({
    storePath: path.join(userDataDir, 'pipelines.json'),
    engine: createMainPipelineEngine({
      getService: () => videoDistill?.service ?? null,
      getTask: (taskId) => taskStore?.getTask(taskId) ?? null,
      updateTaskProgressLabel: (taskId, label) => {
        taskStore?.updateTask({ id: taskId, progressLabel: label });
      },
      restoreTaskStatus: (taskId) => {
        taskStore?.updateTask({ id: taskId, status: 'ready_for_agent', error: null });
        events.emit('tasks:changed', { taskId });
        broadcastState();
      },
      restoreTaskFailureStatus: (taskId, error) => {
        taskStore?.updateTask({ id: taskId, status: 'failed', error });
        events.emit('tasks:changed', { taskId });
        broadcastState();
      },
      markDistilled: markPipelineTaskDistilled,
      notesVault,
      draftsDir: path.join(userDataDir, 'store', 'drafts'),
      getSettings: () => settings,
      onVaultWritten: () => {
        refreshNotesCache();
        refreshSettingsSummary();
      }
    }),
    onChange: (event) => {
      if (event.reason === 'run-finished' && event.run?.status === 'succeeded') {
        refreshNotesCache();
        refreshSettingsSummary();
      }
      broadcastState();
    },
    log: appendLog
  });
  vaultMcp = createVaultMcpPlugin();
  pdfPlugin = createPdfPptPlugin();
  practicePlugin = createPracticePlugin({ pdfPrinter: practiceV2PdfPrinter });
  kernel = new PluginKernel({
    userDataDir,
    vaultRoot,
    store,
    tasks: taskStore,
    annotations: annotationStore,
    transcriber: transcriberLike,
    events,
    routes: routeRegistry,
    getDay: () => {
      refreshDayIfNeeded();
      return captureDay;
    },
    getReceiverUrl: () => receiver?.url ?? config.receiverUrl ?? 'http://127.0.0.1:47821',
    log: appendLog
  });
  kernel.register(webCapture);
  kernel.register(transcriberPlugin);
  kernel.register(videoDistill);
  prepareQueueScheduler = new PrepareQueueScheduler({
    taskStore,
    deskService: studyDeskHomeService,
    downloadAndSplit: async (req) => {
      const impl = videoDistill?.service as VideoDistillServiceImpl | undefined;
      if (!impl) {
        return {
          ok: false,
          task: null,
          needsOfflineAsr: false,
          aborted: false,
          reasonCode: 'download_failed',
          reasonText: 'video-distill 插件尚未就绪',
          rateLimited: false,
          eligibleForWebFallback: false
        };
      }
      if (req.item.platformKey === 'local') {
        if (!req.localPath) {
          return {
            ok: false,
            task: null,
            needsOfflineAsr: false,
            aborted: false,
            reasonCode: 'local_file_missing',
            reasonText: '本地视频路径不可用',
            rateLimited: false,
            eligibleForWebFallback: false
          };
        }
        return impl.prepareLocalVideoForQueue(
          buildLocalVideoSubmitInput({
            filePath: req.localPath,
            title: req.item.title,
            hostingMode: settings.distill.localVideoHostingMode,
            asrMode: 'offline',
            asrProvider: settings.asr.provider,
            distill: {
              ...settings.distill,
              defaultMaxFrames: settings.distill.defaultMaxFrames ?? 0
            }
          }),
          req.trustedLocal,
          { signal: req.signal, abortMode: req.abortMode }
        );
      }
      if (!req.rawSourceUrl) {
        return {
          ok: false,
          task: null,
          needsOfflineAsr: false,
          aborted: false,
          reasonCode: 'source_invalid',
          reasonText: '来源链接不可用',
          rateLimited: false,
          eligibleForWebFallback: false
        };
      }
      return impl.prepareDownloadUrlForQueue(
        {
          mode: 'download_url',
          url: req.rawSourceUrl,
          title: req.item.title,
          contentProfile: settings.distill.contentProfile,
          contentUseAdvanced: settings.distill.contentUseAdvanced,
          frameMode: settings.distill.defaultDetectionMode,
          detectionMode: settings.distill.defaultDetectionMode,
          sensitivity: settings.distill.defaultSensitivity,
          intervalSeconds: settings.distill.defaultIntervalSeconds,
          maxFrames:
            settings.distill.contentProfile === 'audio_only'
              ? 0
              : (settings.distill.defaultMaxFrames ?? 0),
          captureAudio: effectiveCaptureAudio(
            settings.distill.contentProfile,
            settings.distill.captureAudio
          ),
          asrMode: 'offline',
          asrProvider: settings.asr.provider
        },
        { signal: req.signal, abortMode: req.abortMode }
      );
    },
    runOfflineAsr: async (taskId, options) => {
      const impl = videoDistill?.service as VideoDistillServiceImpl | undefined;
      if (!impl) return { ok: false, error: 'video-distill 插件尚未就绪' };
      return impl.runOfflineAsr(taskId, { signal: options?.signal });
    },
    onChanged: (event) => {
      broadcastToUi(IPC.PrepareQueueChanged, event);
    },
    onNotify: (tone, text) => {
      toast(tone, text);
    }
  });
  prepareQueueScheduler.reconcileOnStartup();
  const distillImpl = videoDistill?.service as VideoDistillServiceImpl | undefined;
  if (distillImpl) {
    bgRecorderAdapter = createElectronBgRecorderAdapter({
      recorderHtmlFile: BG_RECORDER_HTML,
      recorderPreloadFile: BG_RECORDER_PRELOAD,
      intentRegistry: bgCaptureIntentRegistry,
      installSessionPolicies: (ses, label) => {
        installPermissionHandlers(ses, label);
        installDisplayMediaHandler(ses, label);
      },
      log: appendLog
    });
    bgWebPrepareHost = new BackgroundWebPrepareHost({
      createWindow: bgRecorderAdapter.createWindow,
      recorder: bgRecorderAdapter.recorder,
      service: distillImpl,
      intentRegistry: bgCaptureIntentRegistry,
      videoFrameProbeScript: VIDEO_FRAME_PROBE,
      getAsrProvider: () => settings.asr.provider,
      getContentProfile: () => settings.distill.contentProfile,
      getCaptureAudio: () => settings.distill.captureAudio !== false,
      isForegroundSamePlatform: (platformKey) => {
        const fg = currentForegroundWebPlatformKey();
        return Boolean(fg && fg === platformKey.toLowerCase());
      },
      log: appendLog
    });
    prepareQueueScheduler.setWebRunner(bgWebPrepareHost);
  }
  kernel.register(vaultMcp);
  kernel.register(pdfPlugin);
  kernel.register(practicePlugin);
  try {
    // w32 flashcards plugin: isolated so a broken plugin can never crash startup
    // (PluginKernel also marks init/start failures as `failed` health entries).
    flashcardsPlugin = createFlashcardsPlugin();
    kernel.register(flashcardsPlugin);
  } catch (error) {
    flashcardsPlugin = null;
    appendLog('flashcards-plugin-register-error', {
      message: error instanceof Error ? error.message : String(error)
    });
  }
  events.on('cards:changed', () => {
    reloadCards();
    broadcastCards();
    broadcastState();
  });
  events.on('tasks:changed', () => {
    broadcastState();
    sendToUi(IPC.StudyDeskChanged, { reason: 'tasks' } satisfies DeskChangedEvent);
  });
  events.on('annotations:changed', () => {
    broadcastState();
  });
  events.on('notes:changed', scheduleNotesRefresh);
  events.on('plugin:health', () => {
    broadcastState();
  });
  events.on('chrome:seen', () => {
    broadcastState();
  });
  events.on('toast', (payload) => {
    toast(payload.tone, payload.text);
  });
  appendLog('app-started', {
    vaultPath: vaultRoot,
    storePath: store.root,
    day: captureDay,
    selectedDay,
    settingsPath: settingsPath(userDataDir),
    transcriber: transcriber.name,
    transcriberDetail: transcriber.detail
  });

  protocol.handle(ASSET_PROTOCOL, async (request) => {
    const authority = /^studydesk-asset:\/\/([^/?#]*)/i.exec(request.url)?.[1] ?? '';
    if (authority !== 'vault') return vaultFileAssetProtocolResponse(authority, request.url);
    if (isPracticeV2AssetProtocolRequest(request.url)) {
      return practiceV2AssetProtocolResponse(request.url);
    }
    const resolved = resolveAssetProtocolTarget(store, request.url);
    if (!resolved.ok) {
      return new Response(resolved.status === 404 ? 'Not found' : 'Forbidden', {
        status: resolved.status
      });
    }
    if (request.url.includes('?w=') || request.url.includes('&w=')) {
      const thumb = await (await import('../entities/store/thumbCache')).resolveAssetThumbnail({ requestUrl: request.url, absPath: resolved.absPath, contentType: resolved.contentType, userDataDir, processor: electronImageProcessor });
      if (thumb) return new Response(new Uint8Array(thumb.buffer), { headers: { 'content-type': 'image/jpeg', 'cache-control': 'no-cache' } });
    }
    // Audit #03 P1-04: the same bounded regular-file reader every other asset
    // entry uses — no stat-then-readFileSync window and no FIFO blocking.
    // Audit #06 P2-04: the budget follows the served content type, so a valid
    // 9 MiB PDF page image or a long WAV lecture is not rejected at 8 MiB.
    const read = readSafeRegularFile(resolved.absPath, {
      maxBytes: assetMaxBytesForContentType(resolved.contentType),
      root: store.root
    });
    if (!read.ok) {
      return new Response(read.reason === 'not-found' ? 'Not found' : 'Forbidden', {
        status: read.reason === 'not-found' ? 404 : 403
      });
    }
    return new Response(new Uint8Array(read.data), {
      headers: { 'content-type': resolved.contentType, 'cache-control': 'no-cache' }
    });
  });

  wireIpc();
  buildMenu();
  await kernel.initAll();
  startupReadyForWindow = true;
  createWindow();
  await kernel.startAll();
  installTestHooks();
  try {
    await startReceiver();
  } catch (error) {
    appendLog('receiver-start-error', {
      message: error instanceof Error ? error.message : String(error)
    });
  }

  pollTimer = setInterval(() => {
    void pollOnce();
  }, 500);

  app.on('activate', () => {
    if (!runtime && !isQuitting && startupReadyForWindow && !creatingMainWindow) createWindow();
  });
}).catch((error: unknown) => {
  handleStartupFailure(error, {
    crashGuard,
    showErrorBox: (title, content) => dialog.showErrorBox(title, content),
    approveQuit: () => appQuitCoordinator.approveQuit(),
    quit: () => app.quit()
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' || E2E) {
    app.quit();
  }
});

function beginGracefulShutdown(): void {
  const activeReceiver = receiver;
  receiver = null;
  audioGrabGate.dispose();
  if (audioFlushWaiter) {
    clearTimeout(audioFlushWaiter.timer);
    audioFlushWaiter.resolve({ ok: false, timedOut: true });
    audioFlushWaiter = null;
  }
  if (notesRefreshTimer) clearTimeout(notesRefreshTimer);
  notesRefreshTimer = null;
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  if (captureIntentExpiryTimer) clearTimeout(captureIntentExpiryTimer);
  captureIntentExpiryTimer = null;
  liveCaptureIntent = null;
  liveCaptureIntentOwnerId = null;
  void runGracefulShutdown({
    stopAccepting: () => {
      if (activeReceiver) void activeReceiver.close().catch(() => undefined);
      notesWatcher?.close();
      notesWatcher = null;
      if (vaultWatcherRetry) clearTimeout(vaultWatcherRetry);
      vaultWatcherRetry = null;
      pipelineService?.dispose();
      prepareQueueScheduler?.pauseAllForShutdown();
      prepareQueueScheduler = null;
      const hostToDispose = bgWebPrepareHost;
      bgWebPrepareHost = null;
      bgRecorderAdapter = null;
      bgCaptureIntent = null;
      bgActiveTargetWebContents = null;
      if (hostToDispose) void hostToDispose.dispose().catch(() => undefined);
      stopWebDistillInFlight = null;
      startWebDistillInFlight = null;
      foregroundDistillController = null;
      resetSelectionState('before-quit', { focusMain: false });
      windowManager?.dispose();
      windowManager = null;
    },
    dispose: () => (kernel ? kernel.disposeAll() : Promise.resolve()),
    closeStores: () => {
      const closeSafely = (target: { close?: () => void } | null | undefined): void => {
        try {
          target?.close?.();
        } catch {
          // One failing store must not prevent the remaining stores from closing.
        }
      };
      closeSafely(frameFeedback);
      closeSafely(taskStore);
      closeSafely(studyDeskHomeService);
      studyDeskHomeService = null;
      closeSafely(annotationStore);
      closeSafely(kbStore);
      kbStore = null;
      closeSafely(practiceV3Service);
      practiceV3Service = null;
      closeSafely(vpmStore);
      vpmStore = null;
      closeSafely(store);
    },
    exit: () => app.exit(0),
    timeoutMs: QUIT_DISPOSE_TIMEOUT_MS,
    log: appendLog
  }).catch((error: unknown) => {
    appendLog('shutdown-error', {
      message: error instanceof Error ? error.message : String(error)
    });
    try {
      app.exit(1);
    } catch {
      // ignore
    }
  });
}

app.on('before-quit', (event) => {
  appQuitCoordinator.handleBeforeQuit(event);
});
