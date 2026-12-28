import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactElement,
  type ReactNode
} from 'react';
import { createPortal } from 'react-dom';
import type { TaskCoverageReport } from '../../../shared/backfill';
import type {
  AiDraftResult,
  CardDto,
  AppState,
  DistillTask,
  DistillTaskActionResult,
  EnsureVideoGitignoreResult,
  PickLocalVideoResult,
  PromoteManualSessionInput,
  PublishAiDraftInput,
  RelinkLocalVideoResult,
  StartWebDistillInput,
  SubmitLocalVideoInput,
  TaskOpenWebSourceResult,
  TaskVideoActionResult,
  UpdateDistillTaskInput
} from '../../../shared/ipc';
import type { ModuleSurfaceMode } from '../../../shared/modules';
import type {
  DeleteTaskFrameResult,
  TaskFrameThumb,
  TaskMaterialSnapshot
} from '../../../shared/taskInspector';
import {
  clampDistillIntervalSeconds,
  DEFAULT_DISTILL_INTERVAL_SECONDS
} from '../../../shared/settings';
import type { LocalVideoHostingMode } from '../../../shared/tasks';
import { isSameLessonUrl } from '../../../shared/url';
import {
  isDistillContentPresetId,
  resolveDistillPresetParams,
  type DistillContentPresetId
} from '../../../shared/distillPolicy';
import {
  CameraAutoIcon,
  CheckIcon,
  CloseIcon,
  FilmIcon,
  FolderOpenIcon,
  MonitorPlayIcon,
  MoreIcon,
  NotesIcon,
  OpenExternalIcon,
  PlayIcon,
  PopoutIcon,
  SlidersIcon,
  SparklesIcon,
  TrashIcon
} from '../ui/Icons';
import { renderPaperMarkdown } from '../ui/MarkdownRenderer';
import {
  TaskMaterialDrawer,
  FixedLabelButtonContent as FixedButtonLabels,
  type AddFrameBridgeInput,
  type AddFrameBridgeResult,
  type BatchDeleteSummary
} from '../ui/TaskMaterialDrawer';
import { PipelineModal } from '../ui/PipelineModal';
import { pipelineBridge } from '../ui/pipelineBridge';
import { buildQuickTaskSummary, cleanTaskDisplayTitle } from '../ui/taskHumanSummary';
import '../styles/distill-subview.css';

interface DistillQueueModuleProps {
  state: AppState | null;
  surfaceMode: ModuleSurfaceMode;
  distillTransition?: 'starting' | 'stopping' | null;
  onPickLocalVideo: () => Promise<PickLocalVideoResult>;
  onSubmitLocalVideo: (input: SubmitLocalVideoInput) => Promise<DistillTaskActionResult>;
  onStartWebDistill: (input: StartWebDistillInput) => Promise<DistillTaskActionResult>;
  onStopWebDistill: () => Promise<{ ok: boolean; stoppedTaskId: string | null }>;
  onPromoteManual: (input: PromoteManualSessionInput) => Promise<DistillTaskActionResult>;
  onUpdateTask: (input: UpdateDistillTaskInput) => Promise<DistillTaskActionResult>;
  onDeleteTask: (id: string) => Promise<boolean>;
  onRunOfflineAsr?: (taskId: string) => Promise<DistillTaskActionResult>;
  onGenerateAiDraft?: (taskId: string) => Promise<AiDraftResult>;
  onReadAiDraft?: (taskId: string) => Promise<AiDraftResult>;
  onPublishAiDraft?: (input: PublishAiDraftInput) => Promise<AiDraftResult>;
  onInspectTask?: (taskId: string) => Promise<TaskMaterialSnapshot>;
  onFetchTaskThumbs?: (
    taskIds: string[],
    maxPerTask?: number
  ) => Promise<Record<string, TaskFrameThumb[]>>;
  onDeleteTaskFrame?: (taskId: string, cardId: string) => Promise<DeleteTaskFrameResult>;
  onGetTaskCoverage?: (taskId: string) => Promise<TaskCoverageReport | null>;
  onStartBackfill?: (input: {
    taskId: string;
    gapStartSeconds: number;
    gapEndSeconds: number;
  }) => Promise<unknown>;
  onCopyText: (text: string) => Promise<boolean>;
  onToast: (tone: 'info' | 'success' | 'error', text: string) => void;
  onDetachWindow?: () => void;
  onOpenDistillStrategy?: () => void;
  /** Default local-video Vault hosting mode from settings (`move` unless configured). */
  localVideoHostingMode?: LocalVideoHostingMode;
  /** Open a web source inside the StudyDesk workbench (with optional seek timestamp). */
  onOpenCourse?: (url: string, seekSeconds?: number | null) => Promise<boolean>;
  /** Server-resolved open / reveal for a local-video task. */
  onTaskVideoAction?: (input: {
    taskId: string;
    action: 'open' | 'reveal';
  }) => Promise<TaskVideoActionResult>;
  /** Re-link a local-video task to another file (pick + relink in the detail page). */
  onRelinkTaskLocalVideo?: (input: {
    taskId: string;
    filePath: string;
    hostingMode?: LocalVideoHostingMode;
  }) => Promise<RelinkLocalVideoResult>;
  /** Open a web task's original page (optional timestamp / owned frame). */
  onOpenTaskWebSource?: (input: {
    taskId: string;
    seconds?: number;
    cardId?: string;
  }) => Promise<TaskOpenWebSourceResult>;
  /** Append `media/videos/` to the Vault `.gitignore`. */
  onEnsureVideoGitignore?: () => Promise<EnsureVideoGitignoreResult>;
}

const KIND_LABEL: Record<DistillTask['kind'], string> = {
  manual_notes: '手动摘录',
  web_distill: 'Web 蒸馏',
  local_video: '本地视频'
};

const STATUS_LABEL: Record<DistillTask['status'], string> = {
  queued: '排队中',
  preparing: '备料中',
  ready_for_agent: '待蒸馏',
  distilled: '已完成',
  failed: '失败',
  cancelled: '已取消'
};

export function parseWebUrls(input: string): string[] {
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const raw of input.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
    if (seen.has(parsed.href)) continue;
    seen.add(parsed.href);
    urls.push(parsed.href);
  }
  return urls;
}

/**
 * Merge submit-time leftovers without resurrecting or dropping input the user
 * typed/dropped while the batch was in flight (Astra P1 "提交期间新增输入会丢失").
 * Only paths that were actually submitted stay in the remaining list; inputs
 * appended after submission started are preserved verbatim.
 */
export function mergeRemainingLocalPaths(
  submitted: readonly string[],
  failed: readonly string[],
  current: readonly string[]
): string[] {
  const submittedSet = new Set(submitted);
  const appended = current.filter((path) => !submittedSet.has(path));
  return [...new Set([...failed, ...appended])];
}

/** Same guarantee for the web URL textarea, preserving whitespace/new lines of appended input. */
export function mergeRemainingWebInput(
  submitted: readonly string[],
  failed: readonly string[],
  current: string
): string {
  const submittedSet = new Set(submitted);
  const failedSet = new Set(failed);
  const kept: string[] = [];
  const seen = new Set<string>();
  const push = (value: string, dedupeKey = value.trim()): void => {
    if (!value || seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    kept.push(value);
  };
  for (const raw of current.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let normalized: string | null = null;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') normalized = parsed.href;
    } catch {
      normalized = null;
    }
    if (normalized && submittedSet.has(normalized)) {
      if (failedSet.has(normalized)) push(normalized);
      continue;
    }
    // Appended input after submission started is preserved verbatim (including
    // surrounding whitespace), never trimmed or normalized.
    push(raw);
  }
  for (const url of failed) push(url);
  return kept.join('\n');
}

export interface LocalPresetForm {
  frameMode: 'hybrid' | 'scene' | 'interval';
  intervalSeconds: number;
}

/**
 * Astra #06 P2-05: initialize the local-video form from the selected
 * six-scene content profile (talking-head/short/audio-only etc.).
 */
export function localPresetFormFor(profile: DistillContentPresetId | undefined): LocalPresetForm {
  if (!isDistillContentPresetId(profile)) {
    return { frameMode: 'hybrid', intervalSeconds: 12 };
  }
  const preset = resolveDistillPresetParams(profile);
  return {
    frameMode:
      preset.detectionMode === 'scene'
        ? 'scene'
        : preset.detectionMode === 'interval'
          ? 'interval'
          : 'hybrid',
    intervalSeconds: preset.intervalSeconds
  };
}

/**
 * Only explicit user tweaks (or a missing preset) may override the preset's
 * detection mode/interval; otherwise the service owns preset defaults.
 */
export function localFormSubmissionOverrides(input: {
  profile?: DistillContentPresetId;
  frameModeTouched: boolean;
  intervalTouched: boolean;
  frameMode: 'hybrid' | 'scene' | 'interval';
  intervalSeconds: number;
}): { frameMode?: 'hybrid' | 'scene' | 'interval'; intervalSeconds?: number } {
  const hasPreset = isDistillContentPresetId(input.profile);
  const includeFrameMode = input.frameModeTouched || !hasPreset;
  const includeInterval = input.intervalTouched || !hasPreset;
  return {
    ...(includeFrameMode ? { frameMode: input.frameMode } : {}),
    ...(includeInterval ? { intervalSeconds: input.intervalSeconds } : {})
  };
}

export interface LocalBatchSubmitResult {
  submitted: string[];
  failed: Array<{ path: string; error: string }>;
  remaining: string[];
  closeDrawer: boolean;
}

/**
 * Serializes a local-video batch submission behind any in-flight file picker
 * and decides drawer closure from the submit generation + latest remaining
 * paths ref (never from the stale closure snapshot).
 */
export async function submitLocalVideoBatch(input: {
  readPaths: () => readonly string[];
  waitForPicker: () => Promise<void> | null;
  applyRemaining: (remaining: string[]) => void;
  submitOne: (
    filePath: string,
    index: number,
    total: number
  ) => Promise<{ ok: boolean; error?: string; message?: string }>;
  isLatest: () => boolean;
  hasPendingInput: () => boolean;
}): Promise<LocalBatchSubmitResult> {
  const pendingPicker = input.waitForPicker();
  if (pendingPicker) await pendingPicker.catch(() => undefined);
  const submitted = [...input.readPaths()];
  if (submitted.length === 0) {
    return {
      submitted,
      failed: [],
      remaining: [...input.readPaths()],
      closeDrawer: false
    };
  }
  const failed: Array<{ path: string; error: string }> = [];
  for (let index = 0; index < submitted.length; index += 1) {
    const filePath = submitted[index]!;
    try {
      const res = await input.submitOne(filePath, index, submitted.length);
      if (!res.ok) {
        failed.push({
          path: filePath,
          error: res.error || res.message || '提交失败'
        });
      }
    } catch (error) {
      failed.push({
        path: filePath,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }
  const failedPaths = failed.map((item) => item.path);
  const remaining = mergeRemainingLocalPaths(submitted, failedPaths, input.readPaths());
  input.applyRemaining(remaining);
  return {
    submitted,
    failed,
    remaining,
    closeDrawer:
      failed.length === 0 && input.isLatest() && remaining.length === 0 && !input.hasPendingInput()
  };
}

export interface WebBatchSubmitResult {
  failed: Array<{ url: string; error: string }>;
  remaining: string;
  closeDrawer: boolean;
}

/** Same submit-generation + latest-input-ref close contract for web URLs. */
export async function submitWebUrlBatch(input: {
  targets: readonly string[];
  readCurrentInput: () => string;
  applyRemainingInput: (remaining: string) => void;
  submitOne: (url: string) => Promise<{ ok: boolean; error?: string; message?: string }>;
  isLatest: () => boolean;
}): Promise<WebBatchSubmitResult> {
  const failed: Array<{ url: string; error: string }> = [];
  for (const url of input.targets) {
    try {
      const res = await input.submitOne(url);
      if (!res.ok) failed.push({ url, error: res.error || res.message || '提交失败' });
    } catch (error) {
      failed.push({
        url,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }
  const failedUrls = failed.map((item) => item.url);
  const remaining = mergeRemainingWebInput(input.targets, failedUrls, input.readCurrentInput());
  input.applyRemainingInput(remaining);
  return {
    failed,
    remaining,
    closeDrawer: failed.length === 0 && input.isLatest() && remaining.trim() === ''
  };
}

type IngestDrawer = null | 'local' | 'web' | 'manual';
type ModuleSubview = 'queue' | 'inspector';

/**
 * Paper Modal Overlay — rendered into document.body via portal with
 * `position: fixed`, so opening/closing NEVER inserts flow nodes or pushes
 * the Task Queue down (#249).
 */
export function DistillModalOverlay({
  label,
  onClose,
  children,
  testId,
  cardClassName = '',
  wide = false
}: {
  label: string;
  onClose: () => void;
  children: ReactNode;
  testId?: string;
  cardClassName?: string;
  wide?: boolean;
}): ReactElement | null {
  const dialogRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (typeof document === 'undefined' || typeof document.body === 'undefined') return undefined;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const dialogEl = dialogRef.current;
    const focusTarget = dialogEl?.querySelector<HTMLElement>(
      'input:not([type="hidden"]), textarea, button'
    );
    focusTarget?.focus();
    return () => {
      previouslyFocused?.focus?.();
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'
          )
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (!first || !last) return;
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);

  if (typeof document === 'undefined' || !document.body) return null;

  return createPortal(
    <div
      className="distill-modal-overlay"
      role="presentation"
      data-top-modal="true"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      data-testid={testId ? `${testId}-overlay` : 'distill-modal-overlay'}
    >
      <div
        ref={dialogRef}
        className={`distill-modal-card${wide ? ' distill-modal-wide' : ''}${cardClassName ? ` ${cardClassName}` : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        data-testid={testId}
      >
        {children}
      </div>
    </div>,
    document.body
  );
}

/**
 * Paper 待蒸馏 Queue + Material Inspector Subview.
 * - Task Queue lives at the top with zero inline panels inserted above it (#249).
 * - Ingest forms, AI draft preview are fixed modal overlays portaled to <body>.
 * - Material Inspector is a full-page subview switch (`view === 'inspector'`).
 */
export function DistillQueueModule({
  state,
  surfaceMode,
  distillTransition = null,
  onPickLocalVideo,
  onSubmitLocalVideo,
  onStartWebDistill,
  onStopWebDistill,
  onPromoteManual,
  onUpdateTask,
  onDeleteTask,
  onRunOfflineAsr,
  onGenerateAiDraft,
  onReadAiDraft,
  onPublishAiDraft,
  onInspectTask,
  onFetchTaskThumbs,
  onDeleteTaskFrame,
  onGetTaskCoverage,
  onStartBackfill,
  onCopyText,
  onToast,
  onDetachWindow,
  onOpenDistillStrategy,
  localVideoHostingMode: defaultLocalVideoHostingMode = 'move',
  onOpenCourse,
  onTaskVideoAction,
  onRelinkTaskLocalVideo,
  onOpenTaskWebSource,
  onEnsureVideoGitignore
}: DistillQueueModuleProps): ReactElement {
  const [drawer, setDrawer] = useState<IngestDrawer>(null);
  const [view, setView] = useState<ModuleSubview>('queue');
  const [pipelineOpen, setPipelineOpen] = useState(false);
  const [filterStatus, setFilterStatus] = useState<
    'all' | 'ready_for_agent' | 'preparing' | 'distilled'
  >('all');
  const selectedContentProfile = state?.settingsSummary?.contentProfile;

  // Local video submit form
  const [localVideoPaths, setLocalVideoPaths] = useState<string[]>([]);
  const [manualCards, setManualCards] = useState<CardDto[]>([]);
  const [manualPooledCards, setManualPooledCards] = useState<CardDto[]>([]);
  const [localTitle, setLocalTitle] = useState('');
  const [localSubject, setLocalSubject] = useState('');
  const [localFrameMode, setLocalFrameMode] = useState<'hybrid' | 'scene' | 'interval'>(
    () => localPresetFormFor(selectedContentProfile).frameMode
  );
  const [localInterval, setLocalInterval] = useState(
    () => localPresetFormFor(selectedContentProfile).intervalSeconds
  );
  const [localRunAsr, setLocalRunAsr] = useState(true);
  const [localHostingMode, setLocalHostingMode] = useState<LocalVideoHostingMode>(
    defaultLocalVideoHostingMode
  );
  const [submittingLocal, setSubmittingLocal] = useState(false);
  const [pickingLocal, setPickingLocal] = useState(false);
  const [menuOpenTaskId, setMenuOpenTaskId] = useState<string | null>(null);
  const [techDetailTaskId, setTechDetailTaskId] = useState<string | null>(null);
  const [gitignoreBusy, setGitignoreBusy] = useState(false);

  // Web URL download / custom capture form
  const [webUrl, setWebUrl] = useState('');
  const [webSubject, setWebSubject] = useState('');
  const [webDetectMode, setWebDetectMode] = useState<'scene' | 'hybrid' | 'interval'>(
    state?.settingsSummary?.defaultDetectionMode ?? 'scene'
  );
  const [webSensitivity, setWebSensitivity] = useState<'low' | 'medium' | 'high'>(
    state?.settingsSummary?.defaultSensitivity ?? 'medium'
  );
  const [webCaptureAudio, setWebCaptureAudio] = useState(true);
  const [webAsrMode, setWebAsrMode] = useState<'realtime' | 'offline'>(
    state?.settingsSummary?.asrMode ?? 'realtime'
  );
  const [webInterval, setWebInterval] = useState(
    state?.settingsSummary?.defaultIntervalSeconds ?? DEFAULT_DISTILL_INTERVAL_SECONDS
  );
  const [submittingWeb, setSubmittingWeb] = useState(false);
  const [promotingManual, setPromotingManual] = useState(false);

  const [confirmDeleteTaskId, setConfirmDeleteTaskId] = useState<string | null>(null);
  const [deletingTaskId, setDeletingTaskId] = useState<string | null>(null);
  const [completingTaskId, setCompletingTaskId] = useState<string | null>(null);
  const [runningOfflineIds, setRunningOfflineIds] = useState<Set<string>>(() => new Set());
  const [runningAiDraftIds, setRunningAiDraftIds] = useState<Set<string>>(() => new Set());
  const offlineInFlightRef = useRef(new Set<string>());
  const draftInFlightRef = useRef(new Set<string>());
  const completeInFlightRef = useRef(new Set<string>());
  const publishInFlightRef = useRef(false);
  const localVideoPathsRef = useRef<string[]>([]);
  const webUrlRef = useRef('');
  const drawerRef = useRef<IngestDrawer>(null);
  const localDrawerGenerationRef = useRef(0);
  const localSubmitGenerationRef = useRef(0);
  const webSubmitGenerationRef = useRef(0);
  const localPickerPromiseRef = useRef<Promise<void> | null>(null);
  const submittingLocalRef = useRef(false);
  const submittingWebRef = useRef(false);
  const localFrameTouchedRef = useRef(false);
  const localIntervalTouchedRef = useRef(false);
  drawerRef.current = drawer;
  const [openingDraftTaskId, setOpeningDraftTaskId] = useState<string | null>(null);
  const [reviewDraft, setReviewDraft] = useState<{
    taskId: string;
    taskTitle: string;
    markdown: string;
    model?: string;
    packId?: string | null;
    draftPath?: string;
    draftHash?: string;
    draftId?: string;
    readOnly?: boolean;
    conflictPath?: string;
    conflictMsg?: string;
    canRecoverPending?: boolean;
    staleMsg?: string;
  } | null>(null);
  const [showDraftSource, setShowDraftSource] = useState(false);
  const [publishingDraft, setPublishingDraft] = useState(false);
  const [reloadingDraft, setReloadingDraft] = useState(false);
  const [thumbsByTask, setThumbsByTask] = useState<Record<string, TaskFrameThumb[]>>({});
  const [inspectingTaskId, setInspectingTaskId] = useState<string | null>(null);
  const [inspectLoading, setInspectLoading] = useState(false);
  const [inspectSnapshot, setInspectSnapshot] = useState<TaskMaterialSnapshot | null>(null);
  const [inspectCoverage, setInspectCoverage] = useState<TaskCoverageReport | null>(null);
  const inspectSeqRef = useRef(0);
  const inspectingTaskIdRef = useRef<string | null>(null);

  const tasks = state?.tasks ?? [];
  const taskThumbsKey = tasks.map((t) => `${t.id}:${t.frameCount}:${t.updatedAt}`).join('|');

  useEffect(() => {
    setLocalHostingMode(defaultLocalVideoHostingMode);
  }, [defaultLocalVideoHostingMode]);

  useEffect(() => {
    if (!menuOpenTaskId) return undefined;
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return undefined;
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setMenuOpenTaskId(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [menuOpenTaskId]);

  useEffect(() => {
    if (!onFetchTaskThumbs || tasks.length === 0 || view !== 'queue') return;
    let alive = true;
    const ids = tasks.slice(0, 40).map((t) => t.id);
    void onFetchTaskThumbs(ids, 5)
      .then((map) => {
        if (alive && map) setThumbsByTask(map);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [onFetchTaskThumbs, taskThumbsKey, view]);

  const updateLocalVideoPaths = useCallback(
    (updater: string[] | ((previous: string[]) => string[])): string[] => {
      const previous = localVideoPathsRef.current;
      const next = typeof updater === 'function' ? updater(previous) : updater;
      localVideoPathsRef.current = next;
      setLocalVideoPaths(next);
      return next;
    },
    []
  );

  const updateWebUrl = useCallback((next: string): void => {
    webUrlRef.current = next;
    setWebUrl(next);
  }, []);

  const closeDrawer = useCallback((): void => {
    localDrawerGenerationRef.current += 1;
    drawerRef.current = null;
    setDrawer(null);
  }, []);

  const resetLocalFormFromProfile = useCallback((): void => {
    const next = localPresetFormFor(selectedContentProfile);
    setLocalFrameMode(next.frameMode);
    setLocalInterval(next.intervalSeconds);
    localFrameTouchedRef.current = false;
    localIntervalTouchedRef.current = false;
  }, [selectedContentProfile]);

  useEffect(() => {
    localVideoPathsRef.current = localVideoPaths;
  }, [localVideoPaths]);

  useEffect(() => {
    webUrlRef.current = webUrl;
  }, [webUrl]);

  useEffect(() => {
    resetLocalFormFromProfile();
  }, [resetLocalFormFromProfile]);

  const closeTaskInspector = useCallback((): void => {
    inspectSeqRef.current += 1;
    inspectingTaskIdRef.current = null;
    setInspectingTaskId(null);
    setInspectLoading(false);
    setInspectSnapshot(null);
    setInspectCoverage(null);
    setView('queue');
  }, []);

  const openTaskInspector = useCallback(
    async (taskId: string): Promise<void> => {
      if (!onInspectTask) return;
      const seq = ++inspectSeqRef.current;
      const switchingTask = inspectingTaskIdRef.current !== taskId;
      inspectingTaskIdRef.current = taskId;
      closeDrawer();
      setView('inspector');
      setInspectingTaskId(taskId);
      setInspectLoading(true);
      if (switchingTask) {
        setInspectSnapshot(null);
        setInspectCoverage(null);
      }
      try {
        const [snap, cov] = await Promise.all([
          onInspectTask(taskId),
          onGetTaskCoverage ? onGetTaskCoverage(taskId).catch(() => null) : Promise.resolve(null)
        ]);
        if (inspectSeqRef.current !== seq || inspectingTaskIdRef.current !== taskId) return;
        setInspectSnapshot(snap);
        setInspectCoverage(cov);
      } catch (error) {
        if (inspectSeqRef.current !== seq || inspectingTaskIdRef.current !== taskId) return;
        onToast(
          'error',
          `读取任务素材失败：${error instanceof Error ? error.message : String(error)}`
        );
      } finally {
        if (inspectSeqRef.current === seq && inspectingTaskIdRef.current === taskId) {
          setInspectLoading(false);
        }
      }
    },
    [onInspectTask, onGetTaskCoverage, onToast, closeDrawer]
  );

  const handleDeleteFrameInInspector = useCallback(
    async (taskId: string, cardId: string): Promise<boolean> => {
      if (!onDeleteTaskFrame) return false;
      try {
        const res = await onDeleteTaskFrame(taskId, cardId);
        if (res.ok) {
          onToast('success', `已移除该画面（剩余 ${res.remainingFrames} 张）`);
          if (onInspectTask && inspectingTaskIdRef.current === taskId) {
            await openTaskInspector(taskId);
          }
          return true;
        }
        onToast('error', res.error || '移除画面失败');
        return false;
      } catch (error) {
        onToast('error', `移除画面失败：${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    },
    [onDeleteTaskFrame, onInspectTask, openTaskInspector, onToast]
  );

  const handleBatchDeleteFrames = useCallback(
    async (taskId: string, cardIds: string[]): Promise<BatchDeleteSummary> => {
      let okCount = 0;
      let failCount = 0;
      let lastError: string | undefined;
      for (const cardId of cardIds) {
        if (!onDeleteTaskFrame) {
          failCount += 1;
          lastError = '删帧接口尚未就绪';
          break;
        }
        try {
          const res = await onDeleteTaskFrame(taskId, cardId);
          if (res.ok) okCount += 1;
          else {
            failCount += 1;
            lastError = res.error || '移除画面失败';
          }
        } catch (error) {
          failCount += 1;
          lastError = error instanceof Error ? error.message : String(error);
        }
      }
      // Refresh snapshot ONCE after sequential batch deletion completes.
      if (okCount > 0 && onInspectTask && inspectingTaskIdRef.current === taskId) {
        await openTaskInspector(taskId);
      }
      return { okCount, failCount, ...(lastError ? { lastError } : {}) };
    },
    [onDeleteTaskFrame, onInspectTask, openTaskInspector]
  );

  const handleAddFrameInInspector = useCallback(
    async (input: AddFrameBridgeInput): Promise<AddFrameBridgeResult> => {
      const tasksBridge =
        typeof window !== 'undefined'
          ? (
              window.studydesk as unknown as
                | {
                    tasks?: {
                      addFrame?: (payload: AddFrameBridgeInput) => Promise<AddFrameBridgeResult>;
                    };
                  }
                | undefined
            )?.tasks
          : undefined;
      if (typeof tasksBridge?.addFrame !== 'function') {
        return { ok: false, error: '补充画面接口尚未就绪（等待主进程 tasks.addFrame 接入）' };
      }
      return tasksBridge.addFrame(input);
    },
    []
  );

  const autoCapture = state?.autoCapture;
  const cardCount = manualCards.length;
  const pooledCardCount = manualPooledCards.length;
  const unpooledCardCount = Math.max(0, cardCount - pooledCardCount);
  const today = new Date().toLocaleDateString('en-CA');
  const manualDay = state?.selectedDay || state?.day || today;
  useEffect(() => {
    if (drawer !== 'manual' || !window.studydesk?.getSnapshot) return;
    let active = true;
    void window.studydesk
      .getSnapshot()
      .then((snapshot) => {
        if (!active) return;
        const allCards = snapshot.cards.filter(
          (card) =>
            card.day === manualDay &&
            (!snapshot.state.course.title || card.course === snapshot.state.course.title) &&
            (!snapshot.state.course.url ||
              isSameLessonUrl(card.courseUrl, snapshot.state.course.url))
        );
        setManualCards(allCards.filter((card) => card.track !== 'distill'));
        setManualPooledCards(allCards.filter((card) => card.track === 'distill'));
      })
      .catch(() => {
        if (active) {
          setManualCards([]);
          setManualPooledCards([]);
        }
      });
    return () => {
      active = false;
    };
  }, [drawer, manualDay, state?.course.url, state?.course.title]);
  const hasLlmConfigured = Boolean(state?.settingsSummary?.hasLlmConfigured);

  const readyCount = tasks.filter((t) => t.status === 'ready_for_agent').length;
  const preparingCount = tasks.filter(
    (t) => t.status === 'preparing' || t.status === 'queued'
  ).length;
  const distilledCount = tasks.filter((t) => t.status === 'distilled').length;

  const visibleTasks =
    filterStatus === 'all'
      ? tasks
      : filterStatus === 'preparing'
        ? tasks.filter((t) => t.status === 'preparing' || t.status === 'queued')
        : tasks.filter((t) => t.status === filterStatus);

  const toggleDrawer = (target: Exclude<IngestDrawer, null>): void => {
    const next = drawerRef.current === target ? null : target;
    localDrawerGenerationRef.current += 1;
    drawerRef.current = next;
    setDrawer(next);
    if (next === 'local') {
      setLocalHostingMode(defaultLocalVideoHostingMode);
      resetLocalFormFromProfile();
    }
    if (next === 'web' && state?.settingsSummary) {
      setWebDetectMode(state.settingsSummary.defaultDetectionMode);
      setWebSensitivity(state.settingsSummary.defaultSensitivity);
      setWebCaptureAudio(state.settingsSummary.captureAudio);
      setWebAsrMode(state.settingsSummary.asrMode);
      setWebInterval(state.settingsSummary.defaultIntervalSeconds);
    }
  };

  const handlePickVideo = async (): Promise<void> => {
    if (submittingLocalRef.current || localPickerPromiseRef.current) return;
    const openGeneration = localDrawerGenerationRef.current;
    setPickingLocal(true);
    const run: Promise<void> = (async () => {
      try {
        const picked = await onPickLocalVideo();
        const paths =
          (picked as { filePaths?: string[]; filePath?: string | null }).filePaths ??
          (picked.filePath ? [picked.filePath] : []);
        if (picked.canceled) return;
        if (localDrawerGenerationRef.current !== openGeneration || drawerRef.current !== 'local') {
          return;
        }
        updateLocalVideoPaths((previous) => [...new Set([...previous, ...paths])]);
      } catch (error) {
        onToast(
          'error',
          `选择本地视频失败：${error instanceof Error ? error.message : String(error)}`
        );
      }
    })().finally(() => {
      localPickerPromiseRef.current = null;
      setPickingLocal(false);
    });
    localPickerPromiseRef.current = run;
    await run;
  };

  const handleSubmitLocal = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (submittingLocalRef.current) return;
    submittingLocalRef.current = true;
    const submitGeneration = ++localSubmitGenerationRef.current;
    const drawerGenerationAtStart = localDrawerGenerationRef.current;
    setSubmittingLocal(true);
    try {
      const overrides = localFormSubmissionOverrides({
        profile: selectedContentProfile,
        frameModeTouched: localFrameTouchedRef.current,
        intervalTouched: localIntervalTouchedRef.current,
        frameMode: localFrameMode,
        intervalSeconds: localInterval
      });
      const result = await submitLocalVideoBatch({
        readPaths: () => localVideoPathsRef.current,
        waitForPicker: () => localPickerPromiseRef.current,
        applyRemaining: (remaining) => {
          updateLocalVideoPaths(remaining);
        },
        submitOne: async (filePath, _index, total) => {
          const title =
            total === 1
              ? localTitle.trim() || undefined
              : filePath
                  .split(/[\\/]/)
                  .pop()
                  ?.replace(/\.[^.]+$/, '');
          return onSubmitLocalVideo({
            filePath,
            contentProfile: selectedContentProfile,
            title,
            subject: localSubject.trim() || undefined,
            course: title,
            lesson: title,
            ...(overrides.frameMode ? { frameMode: overrides.frameMode } : {}),
            ...(overrides.intervalSeconds !== undefined
              ? { intervalSeconds: overrides.intervalSeconds }
              : {}),
            runAsr: localRunAsr,
            asrMode: localRunAsr ? 'realtime' : 'offline',
            asrProvider: state?.settingsSummary?.asrProvider,
            hostingMode: localHostingMode
          });
        },
        isLatest: () =>
          localSubmitGenerationRef.current === submitGeneration &&
          localDrawerGenerationRef.current === drawerGenerationAtStart,
        hasPendingInput: () => Boolean(localPickerPromiseRef.current)
      });
      if (result.submitted.length === 0) {
        onToast('error', '请先选择本地视频文件');
        return;
      }
      const succeededCount = result.submitted.length - result.failed.length;
      const failureDetail = result.failed
        .map((item) => {
          const name = item.path.split(/[\\/]/).pop() || item.path;
          return `${name}：${item.error}`;
        })
        .join('；');
      if (result.failed.length === 1 && result.submitted.length === 1) {
        onToast('error', `提交失败：${result.failed[0]!.error}`);
      } else {
        onToast(
          result.failed.length ? 'error' : 'success',
          `提交完成：成功 ${succeededCount} 个 / 失败 ${result.failed.length} 个${failureDetail ? `（${failureDetail}）` : ''}`
        );
      }
      if (result.closeDrawer) {
        setLocalTitle('');
        closeDrawer();
      }
    } finally {
      submittingLocalRef.current = false;
      setSubmittingLocal(false);
    }
  };

  const webUrls = parseWebUrls(webUrl);
  const handleSubmitWebUrl = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (submittingWebRef.current) return;
    const currentInput = webUrlRef.current;
    const currentUrls = parseWebUrls(currentInput);
    const targets = currentUrls.length ? currentUrls : state?.course.url ? [state.course.url] : [];
    const nonEmptyLines = currentInput
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const invalidLines = nonEmptyLines.filter((line) => {
      try {
        const parsed = new URL(line);
        return parsed.protocol !== 'http:' && parsed.protocol !== 'https:';
      } catch {
        return true;
      }
    });
    if (invalidLines.length) {
      onToast('error', `不是有效的 http(s) 视频链接：${invalidLines.join('；')}`);
      return;
    }
    if (!targets.length) {
      onToast('error', '请输入有效的 http(s) 视频链接，每行一条');
      return;
    }
    submittingWebRef.current = true;
    const submitGeneration = ++webSubmitGenerationRef.current;
    const drawerGenerationAtStart = localDrawerGenerationRef.current;
    setSubmittingWeb(true);
    try {
      const result = await submitWebUrlBatch({
        targets,
        readCurrentInput: () => webUrlRef.current,
        applyRemainingInput: (remaining) => updateWebUrl(remaining),
        submitOne: (url) =>
          onStartWebDistill({
            mode: 'download_url',
            url,
            contentProfile: selectedContentProfile,
            contentUseAdvanced: state?.settingsSummary?.contentUseAdvanced,
            subject: webSubject.trim() || undefined,
            title:
              state?.course.url && isSameLessonUrl(url, state.course.url)
                ? state.course.title || undefined
                : undefined,
            frameMode: webDetectMode,
            detectionMode: webDetectMode,
            sensitivity: webSensitivity,
            intervalSeconds: clampDistillIntervalSeconds(webInterval),
            captureAudio: webCaptureAudio,
            asrMode: webCaptureAudio ? webAsrMode : 'offline'
          }),
        isLatest: () =>
          webSubmitGenerationRef.current === submitGeneration &&
          localDrawerGenerationRef.current === drawerGenerationAtStart
      });
      const succeededCount = targets.length - result.failed.length;
      const failureDetail = result.failed
        .map((item) => `${targets.length > 1 ? `${item.url}：` : ''}${item.error}`)
        .join('；');
      if (result.failed.length === 1 && targets.length === 1) {
        onToast('error', `提交失败：${result.failed[0]!.error}`);
      } else if (targets.length > 1 || result.failed.length) {
        onToast(
          result.failed.length ? 'error' : 'success',
          `提交完成：成功 ${succeededCount} 个 / 失败 ${result.failed.length} 个${failureDetail ? `（${failureDetail}）` : ''}`
        );
      }
      if (result.closeDrawer) closeDrawer();
    } finally {
      submittingWebRef.current = false;
      setSubmittingWeb(false);
    }
  };

  const handleRunOfflineForTask = useCallback(
    (taskId: string): void => {
      if (
        !onRunOfflineAsr ||
        offlineInFlightRef.current.has(taskId) ||
        runningOfflineIds.has(taskId)
      ) {
        return;
      }
      offlineInFlightRef.current.add(taskId);
      setRunningOfflineIds((prev) => new Set(prev).add(taskId));
      void Promise.resolve()
        .then(() => onRunOfflineAsr(taskId))
        .catch((err: unknown) => {
          onToast('error', `转写调用失败：${err instanceof Error ? err.message : String(err)}`);
        })
        .finally(async () => {
          offlineInFlightRef.current.delete(taskId);
          setRunningOfflineIds((prev) => {
            const next = new Set(prev);
            next.delete(taskId);
            return next;
          });
          // Refresh the Material Inspector subview if still viewing this task (#251).
          if (inspectingTaskIdRef.current === taskId) {
            await openTaskInspector(taskId);
          }
        });
    },
    [onRunOfflineAsr, runningOfflineIds, openTaskInspector, onToast]
  );

  const runTaskVideoAction = useCallback(
    async (task: DistillTask, action: 'open' | 'reveal'): Promise<void> => {
      if (!onTaskVideoAction) return;
      setMenuOpenTaskId(null);
      try {
        const res = await onTaskVideoAction({ taskId: task.id, action });
        if (!res.ok) {
          onToast(
            'error',
            res.error ||
              (res.missing ? '原视频文件已缺失，可在素材详情页重新定位' : '无法打开原视频')
          );
        } else if (action === 'open') {
          onToast('success', `已打开原视频：${res.displayName}`);
        }
      } catch (error) {
        onToast(
          'error',
          `打开原视频失败：${error instanceof Error ? error.message : String(error)}`
        );
      }
    },
    [onTaskVideoAction, onToast]
  );

  const runOpenWebSource = useCallback(
    async (task: DistillTask): Promise<void> => {
      if (!onOpenTaskWebSource) return;
      setMenuOpenTaskId(null);
      try {
        const res = await onOpenTaskWebSource({ taskId: task.id });
        if (!res.ok) onToast('error', res.error || '无法打开原网页');
        else onToast('success', '已打开原网页');
      } catch (error) {
        onToast(
          'error',
          `打开原网页失败：${error instanceof Error ? error.message : String(error)}`
        );
      }
    },
    [onOpenTaskWebSource, onToast]
  );

  const runOpenInWorkbench = useCallback(
    async (task: DistillTask): Promise<void> => {
      if (!onOpenCourse || !task.sourceUrl) return;
      setMenuOpenTaskId(null);
      try {
        const ok = await onOpenCourse(task.sourceUrl);
        if (!ok) onToast('error', '无法在学习台打开原网页');
      } catch (error) {
        onToast(
          'error',
          `在学习台打开失败：${error instanceof Error ? error.message : String(error)}`
        );
      }
    },
    [onOpenCourse, onToast]
  );

  const runEnsureVideoGitignore = useCallback(async (): Promise<void> => {
    if (!onEnsureVideoGitignore || gitignoreBusy) return;
    setGitignoreBusy(true);
    try {
      const res = await onEnsureVideoGitignore();
      if (res.ok) {
        onToast(
          'success',
          res.alreadyIgnored
            ? 'Vault .gitignore 已包含 media/videos/ 排除规则'
            : '已写入 Vault .gitignore，排除 media/videos/ 大视频'
        );
      } else {
        onToast('error', res.error || '写入 Vault .gitignore 失败');
      }
    } catch (error) {
      onToast('error', error instanceof Error ? error.message : String(error));
    } finally {
      setGitignoreBusy(false);
    }
  }, [onEnsureVideoGitignore, gitignoreBusy, onToast]);

  const handleGenerateDraftForTask = (task: DistillTask): void => {
    if (
      !onGenerateAiDraft ||
      draftInFlightRef.current.has(task.id) ||
      runningAiDraftIds.has(task.id)
    ) {
      return;
    }
    closeDrawer();
    draftInFlightRef.current.add(task.id);
    setRunningAiDraftIds((prev) => new Set(prev).add(task.id));
    void onGenerateAiDraft(task.id)
      .then((res) => {
        if (res.ok && res.draftMarkdown) {
          setShowDraftSource(false);
          setReviewDraft({
            taskId: task.id,
            taskTitle: task.title,
            markdown: res.draftMarkdown,
            model: res.model,
            packId: res.packId !== undefined ? res.packId : task.packId,
            draftPath: res.draftPath,
            draftHash: res.draftHash,
            draftId: res.draftId,
            readOnly: res.requiresConfirm === false
          });
        } else if (!res.ok && res.error) {
          onToast('error', res.error);
        }
      })
      .finally(() => {
        draftInFlightRef.current.delete(task.id);
        setRunningAiDraftIds((prev) => {
          const next = new Set(prev);
          next.delete(task.id);
          return next;
        });
      });
  };

  const handleOpenExistingDraft = async (task: DistillTask): Promise<void> => {
    if (!onReadAiDraft || openingDraftTaskId) return;
    setOpeningDraftTaskId(task.id);
    try {
      const res = await onReadAiDraft(task.id);
      if (res.ok && res.draftMarkdown) {
        setShowDraftSource(false);
        const pending = res.publishRecoveryPending ?? null;
        const readOnly = res.requiresConfirm === false;
        setReviewDraft({
          taskId: task.id,
          taskTitle: task.title,
          markdown: res.draftMarkdown,
          model: res.model ?? task.aiDraftModel ?? undefined,
          packId: res.packId !== undefined ? res.packId : task.packId,
          draftPath: res.draftPath ?? task.aiDraftPath ?? undefined,
          draftHash: res.draftHash,
          draftId: res.draftId,
          readOnly,
          ...(readOnly && pending
            ? {
                conflictPath: pending.relPath,
                conflictMsg:
                  '已有先前独占写入的 Vault 成品尚未完成凭证登记，可按原发布恢复凭证（不重写文件、不重新生成）',
                canRecoverPending: true
              }
            : {})
        });
      } else if (res.publishRecoveryPending) {
        const pending = res.publishRecoveryPending;
        setShowDraftSource(false);
        setReviewDraft({
          taskId: task.id,
          taskTitle: task.title,
          markdown: '',
          model: task.aiDraftModel ?? undefined,
          packId: task.packId,
          draftPath: task.aiDraftPath ?? undefined,
          draftHash: pending.draftHash,
          draftId: pending.draftId,
          readOnly: true,
          conflictPath: pending.relPath,
          conflictMsg:
            '已有先前独占写入的 Vault 成品尚未完成凭证登记，可按原发布恢复凭证（不重写文件、不重新生成）',
          canRecoverPending: true
        });
      } else if (res.error) {
        onToast('error', res.error);
      }
    } finally {
      setOpeningDraftTaskId(null);
    }
  };

  const handlePublishReviewDraft = async (): Promise<void> => {
    if (
      !reviewDraft ||
      reviewDraft.readOnly ||
      !onPublishAiDraft ||
      publishInFlightRef.current ||
      publishingDraft
    )
      return;
    publishInFlightRef.current = true;
    setPublishingDraft(true);
    try {
      const res = await onPublishAiDraft({
        taskId: reviewDraft.taskId,
        expectedDraftHash: reviewDraft.draftHash,
        expectedDraftId: reviewDraft.draftId,
        ...(reviewDraft.packId !== undefined ? { expectedPackId: reviewDraft.packId } : {})
      });
      if (res.ok) {
        setReviewDraft(null);
      } else if (res.staleDraft) {
        setReviewDraft((prev) =>
          prev
            ? {
                ...prev,
                staleMsg:
                  res.error || '该任务的私有 AI 初稿已被更新，请先载入最新初稿核对后再发布。',
                conflictMsg: undefined,
                conflictPath: undefined
              }
            : null
        );
      } else if (res.conflict) {
        setReviewDraft((prev) =>
          prev
            ? {
                ...prev,
                conflictPath: res.existingRelPath,
                conflictMsg: res.error || 'Vault 中已有笔记，请打开已有笔记查看',
                canRecoverPending: res.canRecoverPending === true
              }
            : null
        );
      } else if (res.error) {
        onToast('error', res.error);
      }
    } finally {
      publishInFlightRef.current = false;
      setPublishingDraft(false);
    }
  };

  const handleRecoverPendingPublish = async (): Promise<void> => {
    if (!reviewDraft || !onPublishAiDraft || publishingDraft) return;
    publishInFlightRef.current = true;
    setPublishingDraft(true);
    try {
      const res = await onPublishAiDraft({
        taskId: reviewDraft.taskId,
        recoverPending: true,
        ...(reviewDraft.packId !== undefined ? { expectedPackId: reviewDraft.packId } : {})
      });
      if (res.ok) {
        setReviewDraft(null);
      } else {
        setReviewDraft((prev) =>
          prev
            ? {
                ...prev,
                conflictMsg: res.error || '恢复未完成',
                canRecoverPending: false
              }
            : null
        );
      }
    } finally {
      publishInFlightRef.current = false;
      setPublishingDraft(false);
    }
  };

  const handleReloadLatestReviewDraft = async (): Promise<void> => {
    if (!reviewDraft || reloadingDraft) return;
    if (!onReadAiDraft) return;
    setReloadingDraft(true);
    try {
      const res = await onReadAiDraft(reviewDraft.taskId);
      if (res.ok && res.draftMarkdown) {
        const readOnly = res.requiresConfirm === false;
        setReviewDraft((prev) =>
          prev
            ? {
                ...prev,
                markdown: res.draftMarkdown!,
                draftHash: res.draftHash,
                draftId: res.draftId,
                packId: res.packId,
                readOnly,
                draftPath: res.draftPath ?? prev.draftPath,
                model: res.model ?? prev.model,
                staleMsg: undefined,
                conflictMsg:
                  readOnly && res.publishRecoveryPending
                    ? '已有先前独占写入的 Vault 成品尚未完成凭证登记，可按原发布恢复凭证（不重写文件、不重新生成）'
                    : undefined,
                conflictPath:
                  readOnly && res.publishRecoveryPending
                    ? res.publishRecoveryPending.relPath
                    : undefined,
                canRecoverPending: Boolean(readOnly && res.publishRecoveryPending)
              }
            : null
        );
      }
    } finally {
      setReloadingDraft(false);
    }
  };

  const completeTask = async (taskId: string): Promise<void> => {
    if (completeInFlightRef.current.has(taskId)) return;
    completeInFlightRef.current.add(taskId);
    setCompletingTaskId(taskId);
    try {
      const result = await onUpdateTask({ id: taskId, status: 'distilled' });
      if (!result.ok) onToast('error', result.error || '任务状态更新失败');
    } catch {
      onToast('error', '任务状态更新失败');
    } finally {
      completeInFlightRef.current.delete(taskId);
      setCompletingTaskId(null);
    }
  };

  const runningPipelineTaskIds = useMemo(() => {
    const ids = new Set<string>();
    for (const run of state?.pipelineRuns ?? []) {
      if (run.status === 'running') ids.add(run.taskId);
    }
    return ids;
  }, [state?.pipelineRuns]);

  const copyAgentInstruction = (task: DistillTask): void => {
    const prompt = [
      '请用 StudyDesk 随附的 video-notes 技能把这个任务写成一篇可直接学习的 Markdown。',
      '连接本机 StudyDesk MCP，通过 resources/read 加载 studydesk://skills/video-notes/SKILL.md 及其 references。',
      `- Task ID：${task.id}`,
      `- 任务标题：${task.title}`,
      `- 类型：${KIND_LABEL[task.kind]}`,
      task.packId ? `- Pack ID：${task.packId}` : '',
      task.subject ? `- 学科：${task.subject}` : '',
      task.course ? `- 来源：${task.course}` : '',
      task.coverageNote ? `- 覆盖说明：${task.coverageNote}` : '',
      `先调用 list_distill_tasks(${JSON.stringify({ taskId: task.id, ...(task.packId ? { packId: task.packId } : {}), status: 'ready_for_agent' })}) 核对。只有该任务仍待蒸馏且有 packId 时才继续，否则停下请我核对。只把该 pack 传给取材和证据工具。`,
      '读 manifest 与伴看笔记，把转录分页读到 next_offset=null，并按内容直接看图核实。按该任务的内容选择结构，影响理解的冲突和缺口如实写清，证据留在后台。',
      '用 write_note 传本任务的 taskId、packId 与一篇 Markdown 正文。写回成功后用同一 taskId 和 packId 调用 mark_task_distilled。'
    ]
      .filter(Boolean)
      .join('\n');
    void onCopyText(prompt).then((ok) =>
      onToast(ok ? 'success' : 'error', ok ? '已复制 Agent 蒸馏指令' : '复制失败')
    );
  };

  const inspectingTask = inspectingTaskId
    ? (tasks.find((task) => task.id === inspectingTaskId) ?? null)
    : null;
  const techDetailTask = techDetailTaskId
    ? (tasks.find((task) => task.id === techDetailTaskId) ?? null)
    : null;
  const techDetailSummary = techDetailTask ? buildQuickTaskSummary(techDetailTask) : null;

  // Item #249: Material Inspector is a FULL SUBPAGE VIEW SWITCH, never an inline panel above queue.
  if (view === 'inspector' && inspectingTaskId) {
    return (
      <section
        className={`page-module distill-module is-${surfaceMode} is-subview`}
        aria-label="素材观察子页面"
        data-testid="tasks-module"
        data-active-view="inspector"
      >
        <TaskMaterialDrawer
          open
          loading={inspectLoading}
          snapshot={inspectSnapshot}
          coverage={inspectCoverage}
          runningAsr={
            runningOfflineIds.has(inspectingTaskId) || runningPipelineTaskIds.has(inspectingTaskId)
          }
          taskStatus={inspectingTask?.status ?? inspectSnapshot?.status}
          onClose={closeTaskInspector}
          onRefresh={() => openTaskInspector(inspectingTaskId)}
          onDeleteFrame={onDeleteTaskFrame ? handleDeleteFrameInInspector : undefined}
          onDeleteFrames={
            onDeleteTaskFrame
              ? (taskId, cardIds) => handleBatchDeleteFrames(taskId, cardIds)
              : undefined
          }
          onAddFrame={handleAddFrameInInspector}
          onRunOfflineAsr={
            onRunOfflineAsr ? (taskId) => handleRunOfflineForTask(taskId) : undefined
          }
          onStartBackfill={
            onStartBackfill
              ? async (input) => {
                  const res = await onStartBackfill(input);
                  onToast('success', '已启动定向缺口补录');
                  if (inspectingTaskIdRef.current === input.taskId) {
                    await openTaskInspector(input.taskId);
                  }
                  return res;
                }
              : undefined
          }
          onCopyAgent={inspectingTask ? () => copyAgentInstruction(inspectingTask) : undefined}
          onGenerateAiDraft={
            onGenerateAiDraft && inspectingTask
              ? () => handleGenerateDraftForTask(inspectingTask)
              : undefined
          }
          onVideoAction={onTaskVideoAction ? (input) => onTaskVideoAction(input) : undefined}
          onRelinkLocalVideo={onRelinkTaskLocalVideo}
          onPickLocalVideo={onPickLocalVideo}
          onOpenWebSource={onOpenTaskWebSource}
          onOpenCourse={onOpenCourse}
          generatingAiDraft={Boolean(
            inspectingTaskId &&
            (runningAiDraftIds.has(inspectingTaskId) ||
              runningPipelineTaskIds.has(inspectingTaskId))
          )}
          canGenerateAiDraft={hasLlmConfigured}
          onToast={onToast}
        />
        {reviewDraft ? renderReviewDraftModal() : null}
      </section>
    );
  }

  function renderReviewDraftModal(): ReactElement {
    if (!reviewDraft) return <></>;
    return (
      <DistillModalOverlay
        label="AI 私有初稿审阅"
        testId="ai-draft-review-drawer"
        cardClassName="ai-draft-modal-card"
        wide
        onClose={() => setReviewDraft(null)}
      >
        <div className="drawer-head">
          <div className="ingest-head">
            <SparklesIcon size={15} />
            <h2>私有 AI 初稿审阅 · {reviewDraft.taskTitle}</h2>
          </div>
          <div className="header-actions">
            <button
              type="button"
              className={'ghost-button compact' + (showDraftSource ? ' is-active-toggle' : '')}
              aria-pressed={showDraftSource}
              onClick={() => setShowDraftSource((show) => !show)}
            >
              显示源码
            </button>
            <button
              type="button"
              className="icon-button"
              onClick={() => setReviewDraft(null)}
              aria-label="关闭草稿审阅"
            >
              <CloseIcon size={13} />
            </button>
          </div>
        </div>
        <p className="ingest-desc">
          该初稿目前仅存于应用私有草稿区（未进入 Obsidian Vault），请核对 [待证]
          项后再决定是否发布。
          {reviewDraft.model ? ` · 模型：${reviewDraft.model}` : ''}
        </p>
        {showDraftSource ? (
          <pre className="agent-code ai-draft-preview-pre">{reviewDraft.markdown}</pre>
        ) : (
          <div className="ai-draft-preview-pre md-draft-preview">
            {renderPaperMarkdown(reviewDraft.markdown)}
          </div>
        )}
        {reviewDraft.staleMsg ? (
          <div className="vault-conflict-box" role="alert" data-testid="ai-draft-stale-alert">
            <p>{reviewDraft.staleMsg}</p>
            <div className="card-actions">
              <button
                type="button"
                className="paper-button primary compact fixed-size-btn reload-draft-btn"
                disabled={reloadingDraft}
                onClick={() => void handleReloadLatestReviewDraft()}
                data-testid="btn-reload-latest-ai-draft"
              >
                <FixedButtonLabels
                  active={reloadingDraft}
                  idle={<span>载入最新初稿重新审阅</span>}
                  busy={<span>载入中…</span>}
                />
              </button>
              <button
                type="button"
                className="ghost-button compact"
                onClick={() => setReviewDraft(null)}
              >
                关闭
              </button>
            </div>
          </div>
        ) : reviewDraft.conflictMsg ? (
          <div className="vault-conflict-box" role="alert">
            <p>{reviewDraft.conflictMsg}</p>
            {reviewDraft.conflictPath ? (
              <p className="mono vault-conflict-path">{reviewDraft.conflictPath}</p>
            ) : null}
            {reviewDraft.canRecoverPending ? (
              <div className="card-actions">
                <button
                  type="button"
                  className="paper-button primary compact"
                  disabled={publishingDraft}
                  onClick={() => void handleRecoverPendingPublish()}
                  data-testid="btn-recover-pending-publish"
                >
                  <FixedButtonLabels
                    active={publishingDraft}
                    idle={<span>按原发布恢复凭证（不重写）</span>}
                    busy={<span>恢复中…</span>}
                  />
                </button>
                <button
                  type="button"
                  className="ghost-button compact"
                  onClick={() => setReviewDraft(null)}
                >
                  关闭
                </button>
              </div>
            ) : null}
          </div>
        ) : reviewDraft.readOnly ? (
          <p>历史草稿仅供查阅。请重新生成当前草稿后发布。</p>
        ) : (
          <div className="card-actions">
            <button
              type="button"
              className="paper-button primary compact fixed-size-btn publish-draft-btn"
              disabled={publishingDraft}
              aria-busy={publishingDraft}
              onClick={() => void handlePublishReviewDraft()}
              data-testid="btn-publish-ai-draft"
            >
              <FixedButtonLabels
                active={publishingDraft}
                idle={<span>确认发布到 Vault</span>}
                busy={<span>发布中…</span>}
              />
            </button>
            <button
              type="button"
              className="ghost-button compact"
              disabled={publishingDraft}
              onClick={() => setReviewDraft(null)}
            >
              暂不发布
            </button>
          </div>
        )}
      </DistillModalOverlay>
    );
  }

  return (
    <section
      className={`page-module distill-module is-${surfaceMode}`}
      aria-label="后台待蒸馏任务队列"
      data-testid="tasks-module"
      data-active-view="queue"
    >
      <header className="page-header">
        <div>
          <h1 className="page-title">待蒸馏</h1>
          <p className="page-subtitle">
            后台自动截帧、离线音频与前台伴看笔记自动汇总于此，交由外部 Agent（MCP）或已配 AI
            模型整理入 Vault。
          </p>
        </div>
        <div className="header-actions">
          <button
            className={`paper-button compact${drawer === 'local' ? ' primary' : ''}`}
            type="button"
            onClick={() => toggleDrawer('local')}
            aria-haspopup="dialog"
            aria-expanded={drawer === 'local'}
            data-testid="open-local-video-drawer"
          >
            <FilmIcon size={13} />
            提交本地视频
          </button>
          <button
            className={`paper-button compact${drawer === 'web' ? ' primary' : ''}`}
            type="button"
            onClick={() => toggleDrawer('web')}
            aria-haspopup="dialog"
            aria-expanded={drawer === 'web'}
            data-testid="open-web-distill-drawer"
          >
            <CameraAutoIcon size={13} />
            链接 / 自定义蒸馏
          </button>
          <button
            className={`ghost-button compact${drawer === 'manual' ? ' is-active-toggle' : ''}`}
            type="button"
            onClick={() => toggleDrawer('manual')}
            aria-haspopup="dialog"
            aria-expanded={drawer === 'manual'}
            data-testid="open-manual-promote-drawer"
          >
            <NotesIcon size={13} />
            摘录入池
          </button>
          <button
            className="ghost-button compact"
            type="button"
            onClick={() => setPipelineOpen(true)}
            data-testid="open-pipeline-modal"
            title="命名并保存多条一键蒸馏流水线方案"
          >
            <SparklesIcon size={13} />
            一键流水线
          </button>
          {onOpenDistillStrategy ? (
            <button
              className="ghost-button compact"
              type="button"
              onClick={onOpenDistillStrategy}
              data-testid="open-distill-strategy"
            >
              <SlidersIcon size={13} />
              蒸馏策略
            </button>
          ) : null}
          {onDetachWindow && surfaceMode !== 'detached' ? (
            <button
              className="icon-button"
              type="button"
              onClick={onDetachWindow}
              aria-label="独立窗口打开待蒸馏页"
              title="独立窗口打开"
            >
              <PopoutIcon size={13} />
            </button>
          ) : null}
        </div>
      </header>

      {/* PRIMARY CONTENT AT THE VERY TOP: Clean Task Queue — never pushed by inline panels */}
      <div className="paper-card has-top-rule queue-card" data-testid="distill-queue-card">
        <div className="queue-head">
          <div className="queue-head-left">
            <h2>任务队列</h2>
          </div>
          <div className="pill-tabs" role="tablist" aria-label="按任务状态筛选">
            {(
              [
                ['all', `全部 (${tasks.length})`],
                ['ready_for_agent', `待蒸馏 (${readyCount})`],
                ['preparing', `进行中 (${preparingCount})`],
                ['distilled', `已完成 (${distilledCount})`]
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={filterStatus === key}
                className={`pill-tab${filterStatus === key ? ' is-active' : ''}`}
                onClick={() => setFilterStatus(key)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {visibleTasks.length === 0 ? (
          <div className="queue-empty">
            暂无任务。观看时点顶栏「后台蒸馏」自动入池，或点击右上角「提交本地视频」。
          </div>
        ) : (
          <ul className="task-list" data-testid="distill-task-list">
            {visibleTasks.map((task) => {
              const summary = buildQuickTaskSummary(task);
              const thumbs = thumbsByTask[task.id] ?? [];
              const displayTitle = cleanTaskDisplayTitle(task.title);
              const isRunningAsr = runningOfflineIds.has(task.id);
              const isRunningDraft = runningAiDraftIds.has(task.id);
              const isPipelineBusy = runningPipelineTaskIds.has(task.id);
              const isReadingDraft = openingDraftTaskId === task.id;
              const isConfirmingDelete = confirmDeleteTaskId === task.id;
              const pendingAudio = Math.max(0, task.pendingAudioChunks ?? 0);
              const failedAudio = Math.max(0, task.failedAudioChunks ?? 0);
              const activelyPreparing = task.status === 'preparing' || task.status === 'queued';
              const audioNeedsAsr =
                !activelyPreparing &&
                (pendingAudio > 0 || failedAudio > 0 || summary.needsAsrAction === true);
              const asrIdleLabel =
                failedAudio > 0
                  ? `重试转写 (${pendingAudio + failedAudio}段)`
                  : pendingAudio > 0
                    ? `立即转写 (${pendingAudio}段)`
                    : '立即转写';
              const primaryKind: 'asr' | 'copy' | 'inspect' =
                audioNeedsAsr && onRunOfflineAsr
                  ? 'asr'
                  : task.status === 'ready_for_agent'
                    ? 'copy'
                    : 'inspect';
              const metaParts = [...(summary.metaParts ?? [])];
              if (
                task.kind === 'local_video' &&
                (task.videoStorage === 'vault-move' || task.videoStorage === 'vault-copy') &&
                metaParts.length > 0
              ) {
                metaParts.splice(1, 0, 'Vault 托管');
              }
              const isMenuOpen = menuOpenTaskId === task.id;
              const extraThumbs = Math.max(0, (task.frameCount || 0) - thumbs.length);
              return (
                <li key={task.id} className={`task-row is-${task.status}`} data-task-id={task.id}>
                  <div className="task-row-head">
                    <div className="task-title-group">
                      <h3 className="task-title" title={task.title}>
                        {displayTitle}
                      </h3>
                      <span
                        className={`task-status-badge is-${task.status}`}
                        data-testid="task-status-badge"
                      >
                        {STATUS_LABEL[task.status]}
                      </span>
                    </div>
                    <div className="task-head-actions">
                      {primaryKind === 'asr' ? (
                        <button
                          className="paper-button primary compact fixed-size-btn task-primary-btn asr-task-btn"
                          type="button"
                          disabled={isRunningAsr || isPipelineBusy}
                          aria-busy={isRunningAsr}
                          onClick={() => handleRunOfflineForTask(task.id)}
                          data-testid="btn-run-offline-asr"
                        >
                          <FixedButtonLabels
                            active={isRunningAsr}
                            idle={<span>{asrIdleLabel}</span>}
                            busy={<span>转写中…</span>}
                          />
                        </button>
                      ) : primaryKind === 'copy' ? (
                        <button
                          className="paper-button primary compact fixed-size-btn task-primary-btn"
                          type="button"
                          onClick={() => copyAgentInstruction(task)}
                          data-testid="btn-copy-agent"
                        >
                          <span>复制给 Agent</span>
                        </button>
                      ) : onInspectTask ? (
                        <button
                          className="paper-button primary compact fixed-size-btn task-primary-btn"
                          type="button"
                          onClick={() => void openTaskInspector(task.id)}
                          data-testid="btn-inspect-task"
                        >
                          <span>查看素材</span>
                        </button>
                      ) : null}
                      <div className="task-overflow">
                        <button
                          type="button"
                          className={`icon-button task-overflow-btn${isMenuOpen ? ' is-open' : ''}`}
                          aria-label={`更多操作 ${displayTitle}`}
                          aria-haspopup="menu"
                          aria-expanded={isMenuOpen}
                          onClick={() =>
                            setMenuOpenTaskId((prev) => (prev === task.id ? null : task.id))
                          }
                          data-testid="task-overflow-btn"
                        >
                          <MoreIcon size={15} />
                        </button>
                        <div
                          className={`task-overflow-menu${isMenuOpen ? ' is-open' : ''}`}
                          role="menu"
                          aria-label={`${displayTitle} 更多操作`}
                          aria-hidden={!isMenuOpen}
                          data-testid="task-overflow-menu"
                        >
                          {onInspectTask ? (
                            <button
                              type="button"
                              role="menuitem"
                              className="task-overflow-item"
                              data-testid={
                                primaryKind === 'inspect' ? 'menu-inspect-task' : 'btn-inspect-task'
                              }
                              onClick={() => {
                                setMenuOpenTaskId(null);
                                void openTaskInspector(task.id);
                              }}
                            >
                              <FilmIcon size={14} />
                              <span>查看素材</span>
                            </button>
                          ) : null}
                          {task.kind === 'local_video' && onTaskVideoAction ? (
                            <>
                              <button
                                type="button"
                                role="menuitem"
                                className="task-overflow-item"
                                onClick={() => void runTaskVideoAction(task, 'open')}
                                data-testid="menu-open-original-video"
                              >
                                <PlayIcon size={14} />
                                <span>打开原视频</span>
                              </button>
                              <button
                                type="button"
                                role="menuitem"
                                className="task-overflow-item"
                                onClick={() => void runTaskVideoAction(task, 'reveal')}
                                data-testid="menu-reveal-original-video"
                              >
                                <FolderOpenIcon size={14} />
                                <span>在 Finder 显示</span>
                              </button>
                            </>
                          ) : null}
                          {task.kind === 'web_distill' ? (
                            <>
                              {onOpenTaskWebSource ? (
                                <button
                                  type="button"
                                  role="menuitem"
                                  className="task-overflow-item"
                                  onClick={() => void runOpenWebSource(task)}
                                  data-testid="menu-open-web-source"
                                >
                                  <OpenExternalIcon size={14} />
                                  <span>打开原网页</span>
                                </button>
                              ) : null}
                              {onOpenCourse && task.sourceUrl ? (
                                <button
                                  type="button"
                                  role="menuitem"
                                  className="task-overflow-item"
                                  onClick={() => void runOpenInWorkbench(task)}
                                  data-testid="menu-open-in-workbench"
                                >
                                  <MonitorPlayIcon size={14} />
                                  <span>在工作台打开</span>
                                </button>
                              ) : null}
                            </>
                          ) : null}
                          {onGenerateAiDraft && task.status === 'ready_for_agent' ? (
                            <button
                              type="button"
                              role="menuitem"
                              className="task-overflow-item"
                              disabled={!hasLlmConfigured || isRunningDraft || isPipelineBusy}
                              aria-busy={isRunningDraft}
                              title={
                                hasLlmConfigured
                                  ? '使用自配 OpenAI 兼容模型生成私有 [待证] 初稿，审阅确认后再发布到 Vault'
                                  : '可在「设置 → AI 模型与蒸馏」配置 OpenAI 兼容 API 后一键预整理'
                              }
                              onClick={() => {
                                setMenuOpenTaskId(null);
                                handleGenerateDraftForTask(task);
                              }}
                              data-testid="btn-task-ai-draft"
                            >
                              <SparklesIcon size={14} />
                              <span>{isRunningDraft ? '生成中…' : 'AI 私有初稿'}</span>
                            </button>
                          ) : null}
                          {onReadAiDraft && task.aiDraftPath ? (
                            <button
                              type="button"
                              role="menuitem"
                              className="task-overflow-item"
                              disabled={isReadingDraft}
                              onClick={() => {
                                setMenuOpenTaskId(null);
                                void handleOpenExistingDraft(task);
                              }}
                              data-testid="btn-review-ai-draft"
                            >
                              <NotesIcon size={14} />
                              <span>{isReadingDraft ? '读取中…' : '审阅私有初稿'}</span>
                            </button>
                          ) : null}
                          {task.status === 'ready_for_agent' ? (
                            <button
                              type="button"
                              role="menuitem"
                              className="task-overflow-item"
                              disabled={completingTaskId !== null || isPipelineBusy}
                              aria-busy={completingTaskId === task.id}
                              onClick={() => {
                                setMenuOpenTaskId(null);
                                void completeTask(task.id);
                              }}
                              data-testid="menu-complete-task"
                            >
                              <CheckIcon size={14} />
                              <span>
                                {completingTaskId === task.id ? '核对笔记…' : '标为已完成'}
                              </span>
                            </button>
                          ) : null}
                          {summary.technicalDetail ? (
                            <button
                              type="button"
                              role="menuitem"
                              className="task-overflow-item"
                              onClick={() => {
                                setMenuOpenTaskId(null);
                                setTechDetailTaskId(task.id);
                              }}
                              data-testid="menu-task-tech-details"
                            >
                              <SlidersIcon size={14} />
                              <span>技术明细</span>
                            </button>
                          ) : null}
                          <div className="task-overflow-divider" role="separator" />
                          <button
                            type="button"
                            role="menuitem"
                            className="task-overflow-item is-danger"
                            onClick={() => {
                              setMenuOpenTaskId(null);
                              setConfirmDeleteTaskId(task.id);
                            }}
                            data-testid="menu-remove-task"
                          >
                            <TrashIcon size={14} />
                            <span>移除任务</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>

                  <p className="task-meta-line" data-testid="task-meta-line">
                    {metaParts.join(' · ')}
                  </p>

                  {task.error ? <p className="task-row-error">{task.error}</p> : null}

                  {task.status === 'preparing' ? (
                    <div className="task-row-progress">
                      <div className="progress-track">
                        <div
                          className="progress-fill"
                          style={{ width: `${Math.min(100, Math.max(4, task.progress))}%` }}
                        />
                      </div>
                      <span className="mono">{task.progressLabel || `${task.progress}%`}</span>
                    </div>
                  ) : null}

                  {thumbs.length > 0 ? (
                    <div className="task-thumb-strip" data-testid="task-thumb-strip">
                      {thumbs.map((thumb) => (
                        <button
                          key={thumb.cardId}
                          type="button"
                          className="task-thumb-tile"
                          onClick={() => void openTaskInspector(task.id)}
                          title={`${thumb.anchorLabel ? `${thumb.anchorLabel} · ` : ''}${thumb.sourceLabel}（点击打开素材详情）`}
                        >
                          <img
                            src={thumb.imageUrl}
                            alt={thumb.anchorLabel || '画面缩略图'}
                            loading="lazy"
                          />
                          {thumb.anchorLabel ? (
                            <span className="task-thumb-time mono">{thumb.anchorLabel}</span>
                          ) : null}
                        </button>
                      ))}
                      {extraThumbs > 0 ? (
                        <button
                          type="button"
                          className="task-thumb-more-tile"
                          onClick={() => void openTaskInspector(task.id)}
                          title={`查看其余 ${extraThumbs} 张画面`}
                          data-testid="task-thumb-more"
                        >
                          +{extraThumbs}
                        </button>
                      ) : null}
                    </div>
                  ) : null}

                  {isConfirmingDelete ? (
                    <div
                      className="task-delete-confirm"
                      role="dialog"
                      aria-label={`确认移除任务 ${displayTitle}`}
                      data-testid="task-delete-confirm"
                    >
                      <p>仅移除任务记录，不删除原视频或 Vault 托管视频。</p>
                      <div className="task-delete-confirm-actions">
                        <button
                          className="paper-button compact danger"
                          type="button"
                          disabled={deletingTaskId === task.id}
                          onClick={() => {
                            setConfirmDeleteTaskId(null);
                            setDeletingTaskId(task.id);
                            void onDeleteTask(task.id).finally(() => setDeletingTaskId(null));
                          }}
                          data-testid="confirm-remove-task"
                        >
                          确认移除
                        </button>
                        <button
                          className="ghost-button compact"
                          type="button"
                          onClick={() => setConfirmDeleteTaskId(null)}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Fixed Modal Overlays — portaled to body, zero layout impact on queue */}
      {drawer === 'local' ? (
        <DistillModalOverlay
          label="本地视频直接提交拆分"
          testId="local-video-modal"
          onClose={() => {
            if (!submittingLocalRef.current) closeDrawer();
          }}
        >
          <form
            className="distill-modal-form"
            onSubmit={(e) => void handleSubmitLocal(e)}
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event) => {
              event.preventDefault();
              if (submittingLocalRef.current) return;
              const paths = Array.from(event.dataTransfer.files)
                .map(
                  (file) =>
                    window.studydesk?.getPathForFile?.(file) ||
                    (file as File & { path?: string }).path
                )
                .filter((path): path is string => Boolean(path));
              if (!paths.length) onToast('error', '无法读取拖入文件路径，请使用选择文件');
              else updateLocalVideoPaths((previous) => [...new Set([...previous, ...paths])]);
            }}
          >
            <div className="drawer-head">
              <div className="ingest-head">
                <FilmIcon size={15} />
                <h2>本地视频直接提交拆分</h2>
              </div>
              <button
                type="button"
                className="icon-button"
                onClick={() => closeDrawer()}
                disabled={submittingLocal}
                aria-label="关闭本地视频弹窗"
              >
                <CloseIcon size={13} />
              </button>
            </div>
            <p className="ingest-desc">
              FFmpeg 自动抽帧 + 提取 16k 音频（当前锁定引擎：
              <strong>
                {state?.settingsSummary?.asrProvider === 'openai-api'
                  ? '自配 OpenAI 兼容 API（会外发音频）'
                  : state?.settingsSummary?.asrProvider === 'macos-speech'
                    ? 'macOS 原生 Speech'
                    : '本机 whisper.cpp'}
              </strong>
              ），生成待蒸馏 VPM 包。
            </p>
            <div className="field-row">
              <input
                className="paper-input"
                type="text"
                placeholder="拖入或粘贴本地 .mp4 / .mkv / .mov 视频路径"
                value={localVideoPaths.join(' · ')}
                readOnly={localVideoPaths.length > 1 || submittingLocal}
                aria-label="本地视频路径（可多选）"
                data-testid="local-video-path"
                onChange={(e) => {
                  if (submittingLocalRef.current) return;
                  if (localVideoPaths.length > 1) return;
                  const value = e.target.value.trim();
                  updateLocalVideoPaths(value ? [value] : []);
                }}
              />
              <button
                className="paper-button"
                type="button"
                onClick={() => void handlePickVideo()}
                disabled={submittingLocal || pickingLocal}
                data-testid="pick-local-video"
              >
                {pickingLocal ? '选择中…' : '选择文件'}
              </button>
            </div>
            {localVideoPaths.length ? (
              <ul className="local-video-list">
                {localVideoPaths.map((path) => (
                  <li key={path}>
                    <span title={path}>{path.split(/[\\/]/).pop()}</span>
                    <button
                      type="button"
                      disabled={submittingLocal}
                      aria-label={`移除 ${path}`}
                      onClick={() =>
                        updateLocalVideoPaths((previous) =>
                          previous.filter((item) => item !== path)
                        )
                      }
                    >
                      ×
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
            <div className="field-grid-2">
              <input
                className="paper-input"
                type="text"
                disabled={submittingLocal || localVideoPaths.length > 1}
                placeholder={localVideoPaths.length > 1 ? '多文件使用各自文件名' : '标题（可选）'}
                value={localTitle}
                onChange={(e) => setLocalTitle(e.target.value)}
              />
              <input
                className="paper-input"
                type="text"
                disabled={submittingLocal}
                placeholder="分类标签（可选）"
                value={localSubject}
                onChange={(e) => setLocalSubject(e.target.value)}
              />
            </div>
            <div className="hosting-mode-block" data-testid="local-video-hosting-mode">
              <span className="hosting-mode-title">本地视频托管方式</span>
              <div className="hosting-mode-options" role="radiogroup" aria-label="本地视频托管方式">
                <label
                  className={`hosting-mode-option${localHostingMode === 'move' ? ' is-selected' : ''}`}
                >
                  <input
                    type="radio"
                    name="local-hosting-mode"
                    value="move"
                    checked={localHostingMode === 'move'}
                    disabled={submittingLocal}
                    onChange={() => setLocalHostingMode('move')}
                    data-testid="local-hosting-move"
                  />
                  <span>
                    <strong>移动到 Vault 统一管理</strong>（默认，不重复占空间）
                  </span>
                </label>
                <label
                  className={`hosting-mode-option${localHostingMode === 'copy' ? ' is-selected' : ''}`}
                >
                  <input
                    type="radio"
                    name="local-hosting-mode"
                    value="copy"
                    checked={localHostingMode === 'copy'}
                    disabled={submittingLocal}
                    onChange={() => setLocalHostingMode('copy')}
                    data-testid="local-hosting-copy"
                  />
                  <span>
                    <strong>复制到 Vault</strong>（保留原文件）
                  </span>
                </label>
              </div>
              <p className="hosting-mode-hint">
                目标路径：<code>&lt;Vault&gt;/media/videos/</code>
                。移动模式会在确认托管成功后，把原位置文件安全移入系统废纸篓（不会直接永久删除）。
              </p>
              <p className="hosting-mode-hint" data-testid="audio-external-reference-hint">
                独立音频文件（mp3 / m4a / wav / aac / flac / ogg / opus）不会复制或移动到
                Vault，仅以外部引用方式登记，后续播放与转写依赖原路径文件。
              </p>
              <button
                type="button"
                className="link-button hosting-gitignore-btn"
                disabled={!onEnsureVideoGitignore || gitignoreBusy || submittingLocal}
                onClick={() => void runEnsureVideoGitignore()}
                data-testid="local-modal-ensure-gitignore"
              >
                {gitignoreBusy ? '写入中…' : '写入 .gitignore 排除大视频'}
              </button>
            </div>
            <div className="field-inline">
              <label className="inline-label">
                抽帧策略
                <select
                  className="paper-select"
                  value={localFrameMode}
                  disabled={submittingLocal}
                  onChange={(e) => {
                    setLocalFrameMode(e.target.value as 'hybrid' | 'scene' | 'interval');
                    localFrameTouchedRef.current = true;
                  }}
                >
                  <option value="hybrid">混合（场景+定间隔）</option>
                  <option value="interval">定间隔（适合 PPT 课）</option>
                  <option value="scene">场景变化</option>
                </select>
              </label>
              <label className="inline-label">
                间隔(s)
                <input
                  className="paper-input narrow mono"
                  type="number"
                  min={1}
                  max={600}
                  step="any"
                  value={localInterval}
                  disabled={submittingLocal}
                  onChange={(e) => {
                    const parsed = Number(e.target.value);
                    setLocalInterval(Number.isFinite(parsed) && parsed > 0 ? parsed : 12);
                    localIntervalTouchedRef.current = true;
                  }}
                />
              </label>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={localRunAsr}
                  disabled={submittingLocal}
                  onChange={(e) => setLocalRunAsr(e.target.checked)}
                />
                自动 ASR 转写
              </label>
            </div>
            <div className="card-actions">
              <button
                className="paper-button primary compact fixed-size-btn submit-local-btn"
                type="submit"
                disabled={submittingLocal}
                aria-busy={submittingLocal}
                data-testid="submit-local-video"
              >
                <FixedButtonLabels
                  active={submittingLocal}
                  idle={<span>提交本地视频拆分</span>}
                  busy={<span>提交中…</span>}
                />
              </button>
              <button
                type="button"
                className="ghost-button compact"
                disabled={submittingLocal}
                onClick={() => closeDrawer()}
              >
                取消
              </button>
            </div>
          </form>
        </DistillModalOverlay>
      ) : null}

      {drawer === 'web' ? (
        <DistillModalOverlay
          label="公开链接下载 / 自定义后台蒸馏"
          testId="web-distill-modal"
          onClose={() => {
            if (!submittingWebRef.current) closeDrawer();
          }}
        >
          <form className="distill-modal-form" onSubmit={(e) => void handleSubmitWebUrl(e)}>
            <div className="drawer-head">
              <div className="ingest-head">
                <CameraAutoIcon size={15} />
                <h2>公开链接下载 / 自定义后台蒸馏</h2>
              </div>
              <button
                type="button"
                className="icon-button"
                onClick={() => closeDrawer()}
                disabled={submittingWeb}
                aria-label="关闭链接蒸馏弹窗"
              >
                <CloseIcon size={13} />
              </button>
            </div>
            <div className="field-grid-2">
              <textarea
                className="paper-input"
                rows={2}
                placeholder="粘贴公开视频 URL，每行一条（留空取当前播放页）"
                value={webUrl}
                disabled={submittingWeb}
                onChange={(e) => updateWebUrl(e.target.value)}
                data-testid="web-distill-url"
              />
              <input
                className="paper-input"
                type="text"
                placeholder="分类标签（可选）"
                value={webSubject}
                disabled={submittingWeb}
                onChange={(e) => setWebSubject(e.target.value)}
              />
            </div>
            <div className="field-inline">
              <label className="inline-label">
                抓帧算法
                <select
                  className="paper-select"
                  value={webDetectMode}
                  disabled={submittingWeb}
                  onChange={(e) =>
                    setWebDetectMode(e.target.value as 'scene' | 'hybrid' | 'interval')
                  }
                >
                  <option value="scene">智能帧跳</option>
                  <option value="hybrid">混合（帧跳+45s）</option>
                  <option value="interval">固定间隔（{webInterval}s）</option>
                </select>
              </label>
              {webDetectMode !== 'interval' ? (
                <label className="inline-label">
                  灵敏度
                  <select
                    className="paper-select"
                    value={webSensitivity}
                    disabled={submittingWeb}
                    onChange={(e) => setWebSensitivity(e.target.value as 'low' | 'medium' | 'high')}
                  >
                    <option value="medium">标准</option>
                    <option value="high">高</option>
                    <option value="low">低</option>
                  </select>
                </label>
              ) : null}
              <label className="inline-label">
                采样间隔(s)
                <input
                  className="paper-input narrow mono"
                  type="number"
                  min={3}
                  max={120}
                  value={webInterval}
                  disabled={submittingWeb}
                  onChange={(e) =>
                    setWebInterval(Number(e.target.value) || DEFAULT_DISTILL_INTERVAL_SECONDS)
                  }
                  onBlur={() => setWebInterval((value) => clampDistillIntervalSeconds(value))}
                  data-testid="web-distill-interval"
                />
              </label>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={webCaptureAudio}
                  disabled={submittingWeb}
                  onChange={(e) => setWebCaptureAudio(e.target.checked)}
                />
                同步音频
              </label>
              {webCaptureAudio ? (
                <label className="inline-label">
                  ASR
                  <select
                    className="paper-select"
                    value={webAsrMode}
                    disabled={submittingWeb}
                    onChange={(e) => setWebAsrMode(e.target.value as 'realtime' | 'offline')}
                  >
                    <option value="realtime">实时 ASR</option>
                    <option value="offline">离线提交 ASR</option>
                  </select>
                </label>
              ) : null}
            </div>
            <p className="ingest-desc">
              上方 URL 与参数用于「下载视频与音频蒸馏」；下方「开启后台蒸馏」作用于学习台当前网页。
            </p>
            <div className="card-actions">
              <button
                className="paper-button primary compact fixed-size-btn submit-web-btn"
                type="submit"
                disabled={submittingWeb}
                aria-busy={submittingWeb}
              >
                <FixedButtonLabels
                  active={submittingWeb}
                  idle={
                    <span>
                      {webUrls.length > 1
                        ? `批量下载并蒸馏 (${webUrls.length} 条)`
                        : '下载目标链接并蒸馏'}
                    </span>
                  }
                  busy={<span>提交中…</span>}
                />
              </button>
              <button
                className={`paper-button compact auto-capture-btn${autoCapture?.active ? ' is-recording' : ''}`}
                type="button"
                disabled={submittingWeb || distillTransition !== null}
                aria-busy={distillTransition !== null}
                onClick={() => {
                  if (submittingWeb || distillTransition !== null) return;
                  if (autoCapture?.active) {
                    void onStopWebDistill();
                  } else {
                    void onStartWebDistill({
                      mode: 'auto_capture',
                      contentProfile: state?.settingsSummary?.contentProfile,
                      contentUseAdvanced: state?.settingsSummary?.contentUseAdvanced,
                      detectionMode: webDetectMode,
                      sensitivity: webSensitivity,
                      captureAudio: webCaptureAudio,
                      asrMode: webAsrMode,
                      url: state?.course.url || '',
                      title:
                        state?.playback?.mediaTitle ||
                        state?.playback?.media?.title ||
                        state?.course.title ||
                        '网页后台蒸馏',
                      mediaKey:
                        state?.playback?.mediaKey ?? state?.playback?.media?.mediaKey ?? undefined,
                      videoId:
                        state?.playback?.videoId ?? state?.playback?.media?.videoId ?? undefined,
                      mediaTitle:
                        state?.playback?.mediaTitle ?? state?.playback?.media?.title ?? undefined,
                      mediaAuthor:
                        state?.playback?.mediaAuthor ?? state?.playback?.media?.author ?? undefined,
                      singleVideoUrl:
                        state?.playback?.singleVideoUrl ??
                        state?.playback?.media?.singleVideoUrl ??
                        undefined,
                      durationSeconds: state?.playback?.duration ?? undefined,
                      pageUrl: state?.course.url,
                      subject: webSubject.trim() || undefined,
                      intervalSeconds: clampDistillIntervalSeconds(webInterval)
                    });
                  }
                }}
              >
                <FixedButtonLabels
                  active={distillTransition !== null}
                  idle={
                    autoCapture?.active ? (
                      <span>停止后台蒸馏</span>
                    ) : (
                      <span>按以上参数开启后台蒸馏</span>
                    )
                  }
                  busy={
                    distillTransition === 'stopping' ? <span>停止中…</span> : <span>启动中…</span>
                  }
                />
              </button>
              <button
                type="button"
                className="ghost-button compact"
                disabled={submittingWeb || distillTransition !== null}
                onClick={() => closeDrawer()}
                data-testid="cancel-web-distill"
              >
                取消
              </button>
            </div>
          </form>
        </DistillModalOverlay>
      ) : null}

      {drawer === 'manual' ? (
        <DistillModalOverlay
          label="手动摘录与伴看笔记入蒸馏池"
          testId="manual-promote-modal"
          onClose={() => closeDrawer()}
        >
          <div className="distill-modal-form">
            <div className="drawer-head">
              <div className="ingest-head">
                <NotesIcon size={15} />
                <h2>手动摘录与伴看笔记入蒸馏池</h2>
              </div>
              <button
                type="button"
                className="icon-button"
                onClick={() => closeDrawer()}
                aria-label="关闭摘录入池弹窗"
              >
                <CloseIcon size={13} />
              </button>
            </div>
            <div className="manual-summary-box">
              <span>
                学习日：{manualDay}（凌晨 05:00 切日） · {cardCount} 张手动摘录卡
                {manualDay !== today ? (
                  <button
                    type="button"
                    className="ghost-button compact"
                    onClick={() => {
                      void window.studydesk.selectDay(today).then((payload) => {
                        const dayCards = payload.cards.filter(
                          (card) =>
                            card.day === today &&
                            (!state?.course.title || card.course === state.course.title) &&
                            (!state?.course.url ||
                              isSameLessonUrl(card.courseUrl, state.course.url))
                        );
                        setManualCards(dayCards.filter((card) => card.track !== 'distill'));
                        setManualPooledCards(dayCards.filter((card) => card.track === 'distill'));
                      });
                    }}
                  >
                    切换至今日
                  </button>
                ) : null}
              </span>
            </div>
            <p className="ingest-desc">
              已入池 {pooledCardCount} 张 · 未入池 {unpooledCardCount} 张
              {manualDay !== today ? ` · 当前展示的是上次查看日期（${manualDay}）的摘录` : ''}
            </p>
            <ul className="local-video-list">
              {manualCards.map((card) => (
                <li key={card.id}>
                  未入池 · {card.course || '未命名来源'} · {card.anchor} ·{' '}
                  {card.note || card.captions.join(' ') || '截图摘录'}
                </li>
              ))}
              {manualPooledCards.map((card) => (
                <li key={card.id}>
                  已入池 · {card.course || '未命名来源'} · {card.anchor} ·{' '}
                  {card.note || card.captions.join(' ') || '截图摘录'}
                </li>
              ))}
            </ul>
            <p className="ingest-desc">
              登记后会把当前日期这些手动摘录卡汇总为一个「待蒸馏」任务，稍后统一交给 Agent 整理入
              Vault；任务队列本身不会因弹窗打开而移动。
            </p>
            <div className="card-actions">
              <button
                className="paper-button primary compact fixed-size-btn promote-manual-btn"
                type="button"
                disabled={cardCount === 0 || promotingManual}
                aria-busy={promotingManual}
                onClick={() => {
                  if (promotingManual) return;
                  setPromotingManual(true);
                  void onPromoteManual({
                    day: state?.selectedDay || state?.day,
                    course: state?.course.title || undefined,
                    courseUrl: state?.course.url || undefined
                  })
                    .catch(() => undefined)
                    .finally(() => {
                      setPromotingManual(false);
                      closeDrawer();
                    });
                }}
                data-testid="promote-manual-task"
              >
                <FixedButtonLabels
                  active={promotingManual}
                  idle={<span>登记为待蒸馏任务</span>}
                  busy={<span>登记中…</span>}
                />
              </button>
              <button type="button" className="ghost-button compact" onClick={() => closeDrawer()}>
                取消
              </button>
            </div>
          </div>
        </DistillModalOverlay>
      ) : null}

      {techDetailTask && techDetailSummary ? (
        <DistillModalOverlay
          label="任务技术明细"
          testId="task-tech-modal"
          cardClassName="distill-modal-compact"
          onClose={() => setTechDetailTaskId(null)}
        >
          <div className="drawer-head">
            <div className="ingest-head">
              <SlidersIcon size={15} />
              <h2>技术明细 · {cleanTaskDisplayTitle(techDetailTask.title)}</h2>
            </div>
            <button
              type="button"
              className="icon-button"
              onClick={() => setTechDetailTaskId(null)}
              aria-label="关闭技术明细"
            >
              <CloseIcon size={13} />
            </button>
          </div>
          <p className="ingest-desc">以下为素材采样与素材包绑定的原始技术说明，仅供排查使用。</p>
          <pre className="agent-code task-tech-modal-pre">
            {techDetailSummary.technicalDetail || '暂无技术明细'}
          </pre>
        </DistillModalOverlay>
      ) : null}
      {reviewDraft ? renderReviewDraftModal() : null}
      <PipelineModal
        open={pipelineOpen}
        onClose={() => setPipelineOpen(false)}
        pipelines={state?.pipelines ?? []}
        selectedPipelineId={state?.selectedPipelineId ?? null}
        runs={state?.pipelineRuns ?? []}
        tasks={tasks}
        hasLlmConfigured={hasLlmConfigured}
        onSavePipeline={pipelineBridge.save}
        onDeletePipeline={pipelineBridge.remove}
        onSelectPipeline={pipelineBridge.select}
        onValidatePipeline={pipelineBridge.validate}
        onRunPipeline={pipelineBridge.run}
        onRetryRun={pipelineBridge.retry}
        onToast={onToast}
      />
    </section>
  );
}
