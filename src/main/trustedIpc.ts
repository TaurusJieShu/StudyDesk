import type { IpcMain, IpcMainInvokeEvent, WebContents } from 'electron';
import type { ModuleId } from '../shared/modules';
import { IPC } from '../shared/ipc';
import { DESK_IPC_CHANNELS } from '../shared/studyDeskHomeContract';
import { PRACTICE_V3_IPC } from '../shared/practiceV3Contract';
import { evaluateLocalShellNavigation } from './shellSecurityPolicy';

/**
 * Audit #03 P1-01: one controlled IPC registrar. Every business channel
 * declares which local shell roles may invoke it, and each invocation is
 * checked for:
 *   - a live sender and its current main frame (no sub-frames),
 *   - an exact trusted local entry file, and
 *   - a role fixed at window creation (a module window keeps its creation-time
 *     module id even if its URL query changes), and
 *   - a role allowed by the channel's registered policy.
 *
 * Rejected `handle` calls return a safe error shape without running any of the
 * underlying service; rejected `on` calls are logged and dropped.
 */
export type IpcRole = 'workbench' | 'selector' | `module:${ModuleId}`;

export interface IpcAccessPolicy {
  workbench?: boolean;
  /** Module ids allowed; `'all'` means every detachable module window. */
  modules?: readonly ModuleId[] | 'all';
  selector?: boolean;
}

export const DETACHABLE_IPC_MODULES: readonly ModuleId[] = [
  'video',
  'notes',
  'tasks',
  'vault',
  'pdf',
  'practice'
];

const WORKBENCH_ONLY: IpcAccessPolicy = { workbench: true };
const WORKBENCH_AND_ALL_MODULES: IpcAccessPolicy = { workbench: true, modules: 'all' };
const WORKBENCH_AND_TASKS: IpcAccessPolicy = { workbench: true, modules: ['tasks'] };
const WORKBENCH_AND_NOTES: IpcAccessPolicy = { workbench: true, modules: ['notes'] };
const WORKBENCH_NOTES_TASKS: IpcAccessPolicy = {
  workbench: true,
  modules: ['notes', 'tasks']
};
const WORKBENCH_NOTES_VAULT: IpcAccessPolicy = { workbench: true, modules: ['notes', 'vault'] };
const WORKBENCH_PDF: IpcAccessPolicy = { workbench: true, modules: ['pdf'] };
const WORKBENCH_PRACTICE: IpcAccessPolicy = { workbench: true, modules: ['practice'] };
const SELECTION_ROLES: IpcAccessPolicy = { workbench: true, selector: true };

/**
 * Channel policy registry. A channel missing here is a registration-time
 * error, and the coverage test fails, so new IPC cannot silently ship without
 * a caller policy.
 */
export const TRUSTED_IPC_POLICIES: Readonly<Record<string, IpcAccessPolicy>> = {
  [IPC.Snapshot]: WORKBENCH_AND_ALL_MODULES,
  [IPC.UiZoomAdjust]: WORKBENCH_AND_ALL_MODULES,
  [IPC.ShortcutCaptureActive]: WORKBENCH_AND_ALL_MODULES,
  [IPC.SelectionStart]: WORKBENCH_ONLY,
  [IPC.CaptureVideoFrame]: WORKBENCH_AND_NOTES,
  [IPC.AudioRequestGrab]: WORKBENCH_ONLY,
  [IPC.CardSaveNote]: WORKBENCH_NOTES_VAULT,
  [IPC.CardOrganize]: WORKBENCH_NOTES_VAULT,
  [IPC.NotesExport]: WORKBENCH_AND_NOTES,
  [IPC.NotesRead]: WORKBENCH_AND_NOTES,
  [IPC.NotesCopyText]: WORKBENCH_AND_ALL_MODULES,
  // Legacy path reveal is kept for Settings / export entries; it now only
  // accepts trusted local shells, never the selector or a remote page.
  [IPC.NotesReveal]: WORKBENCH_AND_ALL_MODULES,
  [IPC.NotesRevealFile]: WORKBENCH_NOTES_VAULT,
  [IPC.AgentInfo]: WORKBENCH_AND_ALL_MODULES,
  [IPC.AgentCheck]: WORKBENCH_AND_ALL_MODULES,
  [IPC.AgentGetPairingToken]: WORKBENCH_ONLY,
  [IPC.AgentRotatePairingToken]: WORKBENCH_ONLY,
  [IPC.CardSetCurrent]: WORKBENCH_NOTES_VAULT,
  [IPC.CardSeek]: WORKBENCH_AND_ALL_MODULES,
  [IPC.CourseOpen]: WORKBENCH_AND_ALL_MODULES,
  [IPC.CourseReload]: WORKBENCH_ONLY,
  [IPC.AudioStateReport]: WORKBENCH_ONLY,
  [IPC.AudioSubmit]: WORKBENCH_ONLY,
  [IPC.SelectionComplete]: SELECTION_ROLES,
  [IPC.SelectionCancel]: SELECTION_ROLES,
  [IPC.CourseSetBounds]: WORKBENCH_ONLY,
  [IPC.CourseWebOp]: WORKBENCH_ONLY,
  [IPC.CardDelete]: WORKBENCH_NOTES_VAULT,
  [IPC.CardsSelectDay]: WORKBENCH_NOTES_TASKS,
  [IPC.CardGetById]: WORKBENCH_AND_ALL_MODULES,
  [IPC.CardInsertInlineImage]: WORKBENCH_NOTES_VAULT,
  [IPC.TasksList]: WORKBENCH_AND_ALL_MODULES,
  [IPC.TasksVideoAction]: WORKBENCH_AND_TASKS,
  [IPC.TasksRelinkLocalVideo]: WORKBENCH_AND_TASKS,
  [IPC.TasksOpenWebSource]: WORKBENCH_AND_TASKS,
  [IPC.VaultEnsureVideoGitignore]: WORKBENCH_AND_TASKS,
  [IPC.TasksInspect]: WORKBENCH_AND_TASKS,
  [IPC.TasksFrameThumbs]: WORKBENCH_AND_TASKS,
  [IPC.TasksDeleteFrame]: WORKBENCH_AND_TASKS,
  [IPC.TasksDeleteFrames]: WORKBENCH_AND_TASKS,
  [IPC.TasksSetFrameValues]: WORKBENCH_AND_TASKS,
  [IPC.TasksGetCoverage]: WORKBENCH_AND_TASKS,
  [IPC.TasksAddFrame]: WORKBENCH_AND_TASKS,
  [IPC.TasksStartBackfill]: WORKBENCH_AND_TASKS,
  [IPC.TasksFinishPreparation]: WORKBENCH_AND_TASKS,
  [IPC.TasksPickLocalVideo]: WORKBENCH_AND_TASKS,
  [IPC.TasksSubmitLocalVideo]: WORKBENCH_AND_TASKS,
  [IPC.TasksStartWebDistill]: WORKBENCH_AND_TASKS,
  [IPC.DistillAudioChunk]: WORKBENCH_ONLY,
  [IPC.TasksStopWebDistill]: WORKBENCH_AND_TASKS,
  [IPC.TasksPromoteManual]: WORKBENCH_NOTES_TASKS,
  [IPC.TasksUpdate]: WORKBENCH_AND_TASKS,
  [IPC.TasksDelete]: WORKBENCH_AND_TASKS,
  [IPC.TasksAssignProject]: WORKBENCH_AND_TASKS,
  [IPC.TasksSetArchived]: WORKBENCH_AND_TASKS,
  [IPC.PrepareQueueList]: WORKBENCH_AND_TASKS,
  [IPC.PrepareQueueEnqueue]: WORKBENCH_AND_TASKS,
  [IPC.PrepareQueuePause]: WORKBENCH_AND_TASKS,
  [IPC.PrepareQueueResume]: WORKBENCH_AND_TASKS,
  [IPC.PrepareQueueCancel]: WORKBENCH_AND_TASKS,
  [IPC.PrepareQueueRetryItem]: WORKBENCH_AND_TASKS,
  [IPC.PrepareQueueDismissBatch]: WORKBENCH_AND_TASKS,
  [IPC.AnnotationsList]: WORKBENCH_ONLY,
  // Detached notes render the annotation strip and its delete action.
  [IPC.AnnotationsDelete]: WORKBENCH_AND_NOTES,
  [IPC.PluginsStatus]: WORKBENCH_AND_ALL_MODULES,
  [IPC.WindowOpenModule]: WORKBENCH_ONLY,
  [IPC.ChromeExtensionReveal]: WORKBENCH_ONLY,
  [IPC.SettingsGet]: WORKBENCH_AND_ALL_MODULES,
  [IPC.SettingsUpdate]: WORKBENCH_ONLY,
  [IPC.VaultPickDir]: WORKBENCH_ONLY,
  [IPC.AppRelaunch]: WORKBENCH_ONLY,
  [IPC.FrameFeedbackGetStats]: WORKBENCH_ONLY,
  [IPC.FrameFeedbackOpenDir]: WORKBENCH_ONLY,
  [IPC.FrameFeedbackExportDataset]: WORKBENCH_ONLY,
  [IPC.FrameFeedbackClear]: WORKBENCH_ONLY,
  [IPC.SettingsTestEndpoint]: WORKBENCH_ONLY,
  [IPC.LessonNoteGet]: WORKBENCH_NOTES_VAULT,
  // Audit #06 P1-09: the always-mounted workbench layer re-registers
  // crash-recovery citations from every trusted local shell window.
  [IPC.LessonNoteSyncRefs]: WORKBENCH_AND_ALL_MODULES,
  [IPC.LessonNoteSave]: WORKBENCH_NOTES_VAULT,
  [IPC.LessonNoteList]: WORKBENCH_NOTES_VAULT,
  [IPC.LessonNoteSaveToVault]: WORKBENCH_NOTES_VAULT,
  [IPC.KbStatus]: WORKBENCH_AND_ALL_MODULES,
  [IPC.KbReindex]: WORKBENCH_ONLY,
  [IPC.KbSearch]: WORKBENCH_AND_ALL_MODULES,
  [IPC.TasksRunOfflineAsr]: WORKBENCH_AND_TASKS,
  [IPC.TasksAiDraft]: WORKBENCH_AND_TASKS,
  [IPC.TasksAiDraftRead]: WORKBENCH_AND_TASKS,
  [IPC.TasksAiDraftPublish]: WORKBENCH_AND_TASKS,
  [IPC.CardRetryTranscribe]: WORKBENCH_NOTES_TASKS,
  [IPC.PipelineList]: WORKBENCH_AND_TASKS,
  [IPC.PipelineSave]: WORKBENCH_AND_TASKS,
  [IPC.PipelineDelete]: WORKBENCH_AND_TASKS,
  [IPC.PipelineSelect]: WORKBENCH_AND_TASKS,
  [IPC.PipelineValidate]: WORKBENCH_AND_TASKS,
  [IPC.PipelineRun]: WORKBENCH_AND_TASKS,
  [IPC.PipelineRetry]: WORKBENCH_AND_TASKS,
  [IPC.PdfPick]: WORKBENCH_PDF,
  [IPC.PdfImport]: WORKBENCH_PDF,
  [IPC.PdfList]: WORKBENCH_PDF,
  [IPC.PdfDelete]: WORKBENCH_PDF,
  [IPC.PdfRenderPage]: WORKBENCH_PDF,
  [IPC.PdfSaveExcerpt]: WORKBENCH_PDF,
  [IPC.PdfListExcerpts]: WORKBENCH_PDF,
  [IPC.PdfDeleteExcerpt]: WORKBENCH_PDF,
  [IPC.PdfPromoteTask]: WORKBENCH_PDF,
  [IPC.PdfPromoteExcerptV3]: WORKBENCH_PDF,
  [IPC.FlashcardsSummary]: WORKBENCH_AND_ALL_MODULES,
  [IPC.FlashcardsListDecks]: WORKBENCH_AND_ALL_MODULES,
  [IPC.FlashcardsListDue]: WORKBENCH_AND_ALL_MODULES,
  [IPC.FlashcardsGetCard]: WORKBENCH_AND_ALL_MODULES,
  [IPC.FlashcardsSync]: WORKBENCH_AND_ALL_MODULES,
  [IPC.FlashcardsSubmitReview]: WORKBENCH_AND_ALL_MODULES,
  [IPC.FlashcardsExportAnki]: WORKBENCH_AND_ALL_MODULES,
  [IPC.FlashcardsListReviews]: WORKBENCH_AND_ALL_MODULES,
  // Practice channels are registered through the same trusted registrar so a
  // Practice V2 integration only needs to keep these policies accurate.
  [IPC.PracticeSummary]: WORKBENCH_PRACTICE,
  [IPC.PracticeListQuestions]: WORKBENCH_PRACTICE,
  [IPC.PracticeCreateQuestion]: WORKBENCH_PRACTICE,
  [IPC.PracticeUpdateQuestion]: WORKBENCH_PRACTICE,
  [IPC.PracticeDeleteQuestion]: WORKBENCH_PRACTICE,
  [IPC.PracticeGeneratePaper]: WORKBENCH_PRACTICE,
  [IPC.PracticeListPapers]: WORKBENCH_PRACTICE,
  [IPC.PracticeGetPaper]: WORKBENCH_PRACTICE,
  [IPC.PracticeSubmitAttempt]: WORKBENCH_PRACTICE,
  [IPC.PracticeCorrectAttempt]: WORKBENCH_PRACTICE,
  [IPC.PracticeListAttempts]: WORKBENCH_PRACTICE,
  [IPC.PracticeCompletePaper]: WORKBENCH_PRACTICE,
  [IPC.PracticeExportPaper]: WORKBENCH_PRACTICE,
  // Practice V2 extension channels: same workbench + detached practice window
  // roles as the legacy practice plugin, never the selector or other modules.
  [IPC.PracticeV2Dashboard]: WORKBENCH_PRACTICE,
  [IPC.PracticeV2StartSession]: WORKBENCH_PRACTICE,
  [IPC.PracticeV2PaperProgress]: WORKBENCH_PRACTICE,
  [IPC.PracticeV2PaperReview]: WORKBENCH_PRACTICE,
  [IPC.PracticeV2SaveProgress]: WORKBENCH_PRACTICE,
  [IPC.PracticeV2SkipItem]: WORKBENCH_PRACTICE,
  [IPC.PracticeV2FinishPaper]: WORKBENCH_PRACTICE,
  [IPC.PracticeV2SubmitAttempt]: WORKBENCH_PRACTICE,
  [IPC.PracticeV2CorrectAttempt]: WORKBENCH_PRACTICE,
  [IPC.PracticeV2ListQuestions]: WORKBENCH_PRACTICE,
  [IPC.PracticeV2QuestionDetail]: WORKBENCH_PRACTICE,
  [IPC.PracticeV2CreateQuestion]: WORKBENCH_PRACTICE,
  [IPC.PracticeV2UpdateQuestion]: WORKBENCH_PRACTICE,
  [IPC.PracticeV2AppendQuestionNote]: WORKBENCH_PRACTICE,
  [IPC.PracticeV2ArchiveQuestion]: WORKBENCH_PRACTICE,
  [IPC.PracticeV2GetPrefs]: WORKBENCH_PRACTICE,
  [IPC.PracticeV2SetPrefs]: WORKBENCH_PRACTICE,
  [IPC.PracticeV2ResolveEvidence]: WORKBENCH_PRACTICE,
  [IPC.PracticeV2StagePrivateImage]: WORKBENCH_PRACTICE,
  [IPC.PracticeV2CommitPrivateImage]: WORKBENCH_PRACTICE,
  [IPC.PracticeV2PreviewSheet]: WORKBENCH_PRACTICE,
  [IPC.PracticeV2ExportSheet]: WORKBENCH_PRACTICE,
  [IPC.PracticeV2OpenEvidence]: WORKBENCH_PRACTICE,
  [IPC.PracticeV2RevealExport]: WORKBENCH_PRACTICE,
  [IPC.PracticeV2Navigate]: WORKBENCH_PRACTICE,
  // StudyDesk 「研习案头」 home desk channels: only the main workbench window
  // may read or mutate the desk; detached modules and the selector stay denied.
  [DESK_IPC_CHANNELS.snapshot]: WORKBENCH_ONLY,
  [DESK_IPC_CHANNELS.listProjectSummaries]: WORKBENCH_AND_TASKS,
  [DESK_IPC_CHANNELS.pickLocal]: WORKBENCH_ONLY,
  [DESK_IPC_CHANNELS.listVaultVideos]: WORKBENCH_ONLY,
  [DESK_IPC_CHANNELS.addBatch]: WORKBENCH_ONLY,
  [DESK_IPC_CHANNELS.updateItem]: WORKBENCH_ONLY,
  [DESK_IPC_CHANNELS.hideItem]: WORKBENCH_ONLY,
  [DESK_IPC_CHANNELS.moveItems]: WORKBENCH_ONLY,
  [DESK_IPC_CHANNELS.refreshTitle]: WORKBENCH_ONLY,
  [DESK_IPC_CHANNELS.saveProject]: WORKBENCH_ONLY,
  [DESK_IPC_CHANNELS.archiveProject]: WORKBENCH_ONLY,
  [DESK_IPC_CHANNELS.startDistill]: WORKBENCH_ONLY,
  [DESK_IPC_CHANNELS.openSource]: WORKBENCH_ONLY,
  [DESK_IPC_CHANNELS.openNote]: WORKBENCH_ONLY,
  // Practice V3 (WQS V1) channels: workbench + detached practice module only.
  [PRACTICE_V3_IPC.overview]: WORKBENCH_PRACTICE,
  [PRACTICE_V3_IPC.listQuestions]: WORKBENCH_PRACTICE,
  [PRACTICE_V3_IPC.saveQuestions]: WORKBENCH_PRACTICE,
  [PRACTICE_V3_IPC.getQuestionContext]: WORKBENCH_PRACTICE,
  [PRACTICE_V3_IPC.createPaper]: WORKBENCH_PRACTICE,
  [PRACTICE_V3_IPC.getPaper]: WORKBENCH_PRACTICE,
  [PRACTICE_V3_IPC.saveDraft]: WORKBENCH_PRACTICE,
  [PRACTICE_V3_IPC.uploadAnswerImage]: WORKBENCH_PRACTICE,
  [PRACTICE_V3_IPC.submitPaper]: WORKBENCH_PRACTICE,
  [PRACTICE_V3_IPC.recordResults]: WORKBENCH_PRACTICE,
  [PRACTICE_V3_IPC.correctAttempt]: WORKBENCH_PRACTICE,
  [PRACTICE_V3_IPC.listIssues]: WORKBENCH_PRACTICE,
  [PRACTICE_V3_IPC.createIssue]: WORKBENCH_PRACTICE,
  [PRACTICE_V3_IPC.updateIssue]: WORKBENCH_PRACTICE,
  [PRACTICE_V3_IPC.getBlackboard]: WORKBENCH_PRACTICE,
  [PRACTICE_V3_IPC.manageBlackboard]: WORKBENCH_PRACTICE,
  [PRACTICE_V3_IPC.listTags]: WORKBENCH_PRACTICE,
  [PRACTICE_V3_IPC.saveTag]: WORKBENCH_PRACTICE,
  [PRACTICE_V3_IPC.listStudySets]: WORKBENCH_PRACTICE,
  [PRACTICE_V3_IPC.saveStudySet]: WORKBENCH_PRACTICE,
  [PRACTICE_V3_IPC.manageReview]: WORKBENCH_PRACTICE,
  [PRACTICE_V3_IPC.analytics]: WORKBENCH_PRACTICE,
  [PRACTICE_V3_IPC.getPreferences]: WORKBENCH_PRACTICE,
  [PRACTICE_V3_IPC.savePreferences]: WORKBENCH_PRACTICE
};

export function policyForChannel(channel: string): IpcAccessPolicy {
  const policy = TRUSTED_IPC_POLICIES[channel];
  if (!policy) {
    throw new Error(`IPC channel has no trusted caller policy: ${channel}`);
  }
  return policy;
}

export interface TrustedIpcSender {
  id?: number;
  isDestroyed?(): boolean;
  getURL?(): string;
  mainFrame?: unknown;
}

export interface TrustedIpcEventLike {
  sender?: TrustedIpcSender | null;
  senderFrame?: { url?: string } | null;
}

export interface TrustedIpcDeps {
  getMainWebContents(): unknown;
  getModuleWebContents(moduleId: ModuleId): unknown;
  getSelectorWebContents(): unknown;
  /**
   * Audit #06 P1-02: creation-time role for a detached module window. When
   * present it is authoritative, so navigating a window's URL to another
   * `?module=` value can never change the role it is checked against.
   */
  getModuleRoleForWebContents?(contents: TrustedIpcSender): ModuleId | null;
  rendererEntryFile: string;
  selectorEntryFile: string;
  log?(event: string, detail?: Record<string, unknown>): void;
}

export type SenderResolution =
  | { ok: true; role: IpcRole }
  | {
      ok: false;
      reason:
        'no-sender' | 'sender-destroyed' | 'not-main-frame' | 'untrusted-url' | 'wrong-module';
    };

function sameContents(left: unknown, right: unknown): boolean {
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  return left === right;
}

function trustedEntryUrl(
  rawUrl: string | null | undefined,
  policy: { surface: 'workbench' | 'selector'; entryFile: string }
): boolean {
  if (!rawUrl) return false;
  return evaluateLocalShellNavigation(rawUrl, {
    surface: policy.surface,
    entryFile: policy.entryFile,
    allowedModules: DETACHABLE_IPC_MODULES
  }).allow;
}

function moduleIdFromUrl(rawUrl: string | null | undefined): ModuleId | null {
  if (!rawUrl) return null;
  try {
    const value = new URL(rawUrl).searchParams.get('module');
    return value && (DETACHABLE_IPC_MODULES as readonly string[]).includes(value)
      ? (value as ModuleId)
      : null;
  } catch {
    return null;
  }
}

/**
 * Resolves the calling role from a trusted local shell identity. Exported for
 * unit tests; the registrar uses it for every invocation.
 */
export function resolveTrustedIpcRole(
  event: TrustedIpcEventLike | null | undefined,
  deps: TrustedIpcDeps
): SenderResolution {
  const sender = event?.sender;
  if (!sender || typeof sender !== 'object') return { ok: false, reason: 'no-sender' };
  let destroyed = false;
  try {
    destroyed = sender.isDestroyed?.() === true;
  } catch {
    destroyed = true;
  }
  if (destroyed) return { ok: false, reason: 'sender-destroyed' };
  if (!event?.senderFrame || sender.mainFrame == null || event.senderFrame !== sender.mainFrame) {
    return { ok: false, reason: 'not-main-frame' };
  }
  let frameUrl: string | null = null;
  try {
    frameUrl =
      typeof event.senderFrame.url === 'string' && event.senderFrame.url
        ? event.senderFrame.url
        : (sender.getURL?.() ?? null);
  } catch {
    frameUrl = null;
  }

  const main = deps.getMainWebContents();
  if (sameContents(sender, main)) {
    if (
      !trustedEntryUrl(frameUrl, {
        surface: 'workbench',
        entryFile: deps.rendererEntryFile
      })
    ) {
      return { ok: false, reason: 'untrusted-url' };
    }
    return { ok: true, role: 'workbench' };
  }
  const selector = deps.getSelectorWebContents();
  if (sameContents(sender, selector)) {
    if (
      !trustedEntryUrl(frameUrl, {
        surface: 'selector',
        entryFile: deps.selectorEntryFile
      })
    ) {
      return { ok: false, reason: 'untrusted-url' };
    }
    return { ok: true, role: 'selector' };
  }
  if (deps.getModuleRoleForWebContents) {
    const fixedModule = deps.getModuleRoleForWebContents(sender);
    if (!fixedModule || !(DETACHABLE_IPC_MODULES as readonly string[]).includes(fixedModule)) {
      return { ok: false, reason: 'untrusted-url' };
    }
    if (
      !trustedEntryUrl(frameUrl, {
        surface: 'workbench',
        entryFile: deps.rendererEntryFile
      })
    ) {
      return { ok: false, reason: 'untrusted-url' };
    }
    // Deliberately ignore the URL's current `module` value here: the role was
    // fixed when the WebContents was created and URL edits cannot widen it.
    return { ok: true, role: `module:${fixedModule}` };
  }
  for (const moduleId of DETACHABLE_IPC_MODULES) {
    const contents = deps.getModuleWebContents(moduleId);
    if (!sameContents(sender, contents)) continue;
    if (
      !trustedEntryUrl(frameUrl, {
        surface: 'workbench',
        entryFile: deps.rendererEntryFile
      })
    ) {
      return { ok: false, reason: 'untrusted-url' };
    }
    if (moduleIdFromUrl(frameUrl) !== moduleId) return { ok: false, reason: 'wrong-module' };
    return { ok: true, role: `module:${moduleId}` };
  }
  return { ok: false, reason: 'untrusted-url' };
}

function roleAllowed(role: IpcRole, policy: IpcAccessPolicy): boolean {
  if (role === 'workbench') return policy.workbench === true;
  if (role === 'selector') return policy.selector === true;
  if (policy.modules === 'all') return true;
  const moduleId = role.slice('module:'.length) as ModuleId;
  return Array.isArray(policy.modules) && policy.modules.includes(moduleId);
}

/** Exported for policy tests; the registrar uses the same check per call. */
export function isRoleAllowedForChannel(channel: string, role: IpcRole): boolean {
  return roleAllowed(role, policyForChannel(channel));
}

export function isTrustedIpcRegistrar(value: unknown): value is TrustedIpcRegistrar {
  return Boolean(
    value &&
    typeof value === 'object' &&
    (value as { isTrustedIpcRegistrar?: unknown }).isTrustedIpcRegistrar === true
  );
}

const SAFE_IPC_ERROR = '当前窗口无权调用该操作';

/** Safe rejection payload; no service is touched before this is returned. */
export function trustedIpcDenyPayload(channel: string): Record<string, unknown> {
  if (channel === IPC.NotesRead) {
    return { ok: false, relPath: '', error: SAFE_IPC_ERROR };
  }
  if (channel === IPC.NotesRevealFile) {
    return { ok: false, error: SAFE_IPC_ERROR };
  }
  return { ok: false, error: SAFE_IPC_ERROR };
}

export interface TrustedIpcRegistrar {
  readonly isTrustedIpcRegistrar: true;
  handle: IpcMain['handle'];
  on(channel: string, listener: (event: Electron.IpcMainEvent, ...args: unknown[]) => void): void;
  removeHandler(channel: string): void;
  /** Number of rejected invocations/sends (diagnostics/tests). */
  readonly rejectedCount: number;
}

type IpcMainLike = Pick<IpcMain, 'handle' | 'on'> & {
  removeHandler?: (channel: string) => void;
};

export function createTrustedIpcRegistrar(
  ipcMain: IpcMainLike,
  deps: TrustedIpcDeps
): TrustedIpcRegistrar {
  let rejectedCount = 0;
  const check = (
    channel: string,
    event: TrustedIpcEventLike | null | undefined
  ): { ok: true } | { ok: false; reason: string } => {
    // Missing policy must fail closed and be loud at registration time.
    const policy = policyForChannel(channel);
    const resolved = resolveTrustedIpcRole(event, deps);
    if (!resolved.ok) {
      rejectedCount += 1;
      deps.log?.('trusted-ipc-rejected', {
        channel,
        reason: resolved.reason
      });
      return { ok: false, reason: resolved.reason };
    }
    if (!roleAllowed(resolved.role, policy)) {
      rejectedCount += 1;
      deps.log?.('trusted-ipc-rejected', {
        channel,
        reason: 'role-not-allowed',
        role: resolved.role
      });
      return { ok: false, reason: 'role-not-allowed' };
    }
    return { ok: true };
  };

  const registrar: TrustedIpcRegistrar = {
    isTrustedIpcRegistrar: true,
    get rejectedCount() {
      return rejectedCount;
    },
    handle(channel, listener) {
      // Registration with an unknown channel must fail immediately.
      policyForChannel(channel);
      ipcMain.handle(channel, ((event: IpcMainInvokeEvent, ...args: unknown[]) => {
        if (!check(channel, event as TrustedIpcEventLike).ok) {
          return trustedIpcDenyPayload(channel);
        }
        return (listener as (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown)(
          event,
          ...args
        );
      }) as Parameters<IpcMain['handle']>[1]);
    },
    on(channel, listener) {
      policyForChannel(channel);
      ipcMain.on(channel, ((event: Electron.IpcMainEvent, ...args: unknown[]) => {
        if (!check(channel, event as unknown as TrustedIpcEventLike).ok) return;
        (listener as (event: Electron.IpcMainEvent, ...args: unknown[]) => void)(event, ...args);
      }) as Parameters<IpcMain['on']>[1]);
    },
    removeHandler(channel) {
      ipcMain.removeHandler?.(channel);
    }
  };
  return registrar;
}

/**
 * Registers through the trusted registrar when one is supplied, or directly
 * on a test double otherwise. Production always passes the registrar.
 */
export function registerPolicyAware(
  target: IpcMainLike,
  channel: string,
  listener: Parameters<IpcMain['handle']>[1]
): void {
  if (isTrustedIpcRegistrar(target)) {
    target.handle(channel, listener);
    return;
  }
  target.handle(channel, listener);
}

export type { WebContents };
