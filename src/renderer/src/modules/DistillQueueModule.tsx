import { desktopShortcutLabels, desktopSystemLabels } from '../../../shared/shortcutLabels';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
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
  TaskAssignProjectInput,
  TaskAssignProjectResult,
  TaskOpenWebSourceResult,
  TaskSetArchivedInput,
  TaskSetArchivedResult,
  TaskVideoActionResult,
  UpdateDistillTaskInput
} from '../../../shared/ipc';
import type { ModuleSurfaceMode } from '../../../shared/modules';
import {
  focusTaskTitleButton,
  restoreScrollTop,
  type QueueSessionState
} from '../features/studyDesk/moduleSessionCache';
import type {
  BatchDeleteTaskFramesResult,
  DeleteTaskFrameResult,
  TaskFrameThumb,
  TaskMaterialSnapshot
} from '../../../shared/taskInspector';
import {
  clampDistillIntervalSeconds,
  DEFAULT_DISTILL_INTERVAL_SECONDS
} from '../../../shared/settings';
import {
  DISTILL_GROUP_INITIAL_LIMIT,
  DISTILL_QUEUE_SEARCH_DEBOUNCE_MS,
  distillQueueStatusBucket,
  expandDistillGroupLimit,
  groupDistillQueueTasks,
  isSelectableDistillQueueProject,
  listDistillQueueTasks,
  paginateDistillGroupTasks,
  type DistillQueueGroup,
  type DistillQueueGroupingOptions,
  type DistillQueueStatusBucket,
  type DistillQueueStatusFilter,
  type DistillQueueViewMode
} from '../../../shared/distillQueueGrouping';
import type {
  LocalVideoHostingMode,
  SceneSensitivity,
  WebDistillDetectionMode
} from '../../../shared/tasks';
import {
  formatPrepareEnqueueToast,
  type PrepareBatchItemRecord,
  type PrepareBatchView,
  type PrepareQueueBridgeApi
} from '../../../shared/types';
import { PrepareBatchSummary } from '../ui/PrepareBatchSummary';
import { isSameLessonUrl } from '../../../shared/url';
import {
  isDistillContentPresetId,
  resolveDistillPresetParams,
  type DistillContentPresetId
} from '../../../shared/distillPolicy';
import {
  ArchiveIcon,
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
  SearchIcon,
  SelectBoxIcon,
  SlidersIcon,
  SparklesIcon,
  TrashIcon
} from '../ui/Icons';
import { renderPaperMarkdown } from '../ui/MarkdownRenderer';
import { nextFrameMarkOpSeq } from '../ui/frameMarkDisplay';
import {
  TaskMaterialDrawer,
  FixedLabelButtonContent as FixedButtonLabels,
  bindFloatingDismissListeners,
  computeFloatingPlacement,
  focusElementSafely,
  getScrollClippingBounds,
  isImeKeyEvent,
  isCoveredByExternalModal,
  type FloatingPlacement,
  type AddFrameBridgeInput,
  type AddFrameBridgeResult,
  type BatchDeleteSummary
} from '../ui/TaskMaterialDrawer';
import { PipelineModal } from '../ui/PipelineModal';
import { pipelineBridge } from '../ui/pipelineBridge';
import { buildQuickTaskSummary, cleanTaskDisplayTitle } from '../ui/taskHumanSummary';
import '../styles/distill-subview.css';

export interface TaskInspectorRequestOptions {
  keepScroll?: boolean;
  silent?: boolean;
}

export interface TaskInspectorRequestCoordinator<TSnap, TCov> {
  nextSeq: () => number;
  getSeq: () => number;
  getActiveTaskId: () => string | null;
  setActiveTaskId: (taskId: string) => void;
  getSnapshotTaskId: () => string | null;
  nextSnapshotFetchSeq: () => number;
  inspectTask: (taskId: string) => Promise<TSnap>;
  getTaskCoverage?: (taskId: string) => Promise<TCov | null>;
  onStartNonSilent: (params: { taskId: string; switchingTask: boolean }) => void;
  onSuccess: (params: {
    taskId: string;
    snapshot: TSnap;
    coverage: TCov | null;
    snapshotFetchSeq: number;
  }) => void;
  onError: (params: {
    taskId: string;
    message: string;
    silent: boolean;
    hasRenderedSnapshot: boolean;
  }) => void;
  onFinallyLatest: (taskId: string) => void;
}

/**
 * Shared inspector request coordinator: whichever request holds the latest sequence
 * for the active task always clears `loading` in `finally` (even when `silent: true`
 * superseded an earlier manual/initial load), and errors with no rendered snapshot
 * surface an inline retry state instead of leaving the drawer stuck loading.
 */
export async function runTaskInspectorRequest<TSnap, TCov>(
  taskId: string,
  options: TaskInspectorRequestOptions | undefined,
  coordinator: TaskInspectorRequestCoordinator<TSnap, TCov>
): Promise<void> {
  const seq = coordinator.nextSeq();
  const silent = options?.silent === true;
  const switchingTask = coordinator.getActiveTaskId() !== taskId && !options?.keepScroll;
  coordinator.setActiveTaskId(taskId);
  if (!silent) {
    coordinator.onStartNonSilent({ taskId, switchingTask });
  }
  const snapshotFetchSeq = coordinator.nextSnapshotFetchSeq();
  try {
    const [snapshot, coverage] = await Promise.all([
      coordinator.inspectTask(taskId),
      coordinator.getTaskCoverage
        ? coordinator.getTaskCoverage(taskId).catch(() => null)
        : Promise.resolve(null)
    ]);
    if (coordinator.getSeq() !== seq || coordinator.getActiveTaskId() !== taskId) return;
    coordinator.onSuccess({ taskId, snapshot, coverage, snapshotFetchSeq });
  } catch (error) {
    if (coordinator.getSeq() !== seq || coordinator.getActiveTaskId() !== taskId) return;
    const message = error instanceof Error ? error.message : String(error);
    const hasRenderedSnapshot = coordinator.getSnapshotTaskId() === taskId;
    coordinator.onError({ taskId, message, silent, hasRenderedSnapshot });
  } finally {
    if (coordinator.getSeq() === seq && coordinator.getActiveTaskId() === taskId) {
      coordinator.onFinallyLatest(taskId);
    }
  }
}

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
  onAssignTasksProject?: (input: TaskAssignProjectInput) => Promise<TaskAssignProjectResult>;
  onSetTasksArchived?: (input: TaskSetArchivedInput) => Promise<TaskSetArchivedResult>;
  onRunOfflineAsr?: (taskId: string) => Promise<DistillTaskActionResult>;
  onFinishPreparation?: (taskId: string) => Promise<DistillTaskActionResult>;
  onGenerateAiDraft?: (taskId: string) => Promise<AiDraftResult>;
  onReadAiDraft?: (taskId: string) => Promise<AiDraftResult>;
  onPublishAiDraft?: (input: PublishAiDraftInput) => Promise<AiDraftResult>;
  onInspectTask?: (taskId: string) => Promise<TaskMaterialSnapshot>;
  onFetchTaskThumbs?: (
    taskIds: string[],
    maxPerTask?: number
  ) => Promise<Record<string, TaskFrameThumb[]>>;
  onDeleteTaskFrame?: (taskId: string, cardId: string) => Promise<DeleteTaskFrameResult>;
  onDeleteTaskFrames?: (taskId: string, cardIds: string[]) => Promise<BatchDeleteTaskFramesResult>;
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
  /** Injectable prepare queue batches (SSR tests/previews). */
  prepareBatches?: PrepareBatchView[];
  /** Default expanded batch ids (SSR tests/previews). */
  defaultExpandedBatchIds?: readonly string[];
  /** Injectable prepare queue bridge (defaults to `window.studyDesk?.prepareQueue`). */
  prepareQueueClient?: PrepareQueueBridgeApi;
  sessionCache?: { queue?: QueueSessionState };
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

/**
 * Same enum, honest presentation: `preparing` + persisted interruption marker
 * (no live session in this process) reads「已暂停」, never「备料中」.
 */
export function isPausedInterruptedTask(task: DistillTask): boolean {
  return (
    task.status === 'preparing' &&
    !task.archivedAt &&
    Boolean(task.interruptedAt) &&
    task.kind === 'web_distill'
  );
}

export function taskStatusBadgeLabel(task: DistillTask): string {
  return isPausedInterruptedTask(task) ? '已暂停' : STATUS_LABEL[task.status];
}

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

export const TASK_QUEUE_THUMB_WIDTH = 360;

/**
 * The queue's lightweight preview strips request a 360px thumbnail from the
 * main-process asset protocol. Data URLs and non-asset URLs are returned as-is.
 */
export function withTaskThumbWidth(imageUrl: string, width = TASK_QUEUE_THUMB_WIDTH): string {
  if (!imageUrl || imageUrl.startsWith('data:') || imageUrl.startsWith('blob:')) return imageUrl;
  try {
    const parsed = new URL(imageUrl);
    if (parsed.protocol !== 'studydesk-asset:') return imageUrl;
    const clamped = Math.max(16, Math.min(TASK_QUEUE_THUMB_WIDTH, Math.floor(width)));
    parsed.searchParams.set('w', String(clamped));
    return parsed.toString();
  } catch {
    return imageUrl;
  }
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
 * Only explicit user tweaks (or global advanced mode / missing preset) may
 * override preset defaults. Whenever a user touches a control on a preset,
 * `contentUseAdvanced: true` is sent explicitly while untouched fields inherit
 * global advanced settings (when enabled) or stay omitted so the preset owns them.
 */
export function localFormSubmissionOverrides(input: {
  profile?: DistillContentPresetId;
  settingsUseAdvanced?: boolean;
  defaultDetectionMode?: WebDistillDetectionMode;
  defaultSensitivity?: SceneSensitivity;
  defaultIntervalSeconds?: number;
  frameModeTouched: boolean;
  intervalTouched: boolean;
  frameMode: 'hybrid' | 'scene' | 'interval';
  intervalSeconds: number;
}): {
  contentUseAdvanced?: boolean;
  frameMode?: 'hybrid' | 'scene' | 'interval';
  detectionMode?: 'hybrid' | 'scene' | 'interval';
  sensitivity?: SceneSensitivity;
  intervalSeconds?: number;
} {
  const hasPreset = isDistillContentPresetId(input.profile);
  const settingsAdvanced = input.settingsUseAdvanced === true;
  const anyTouched = input.frameModeTouched || input.intervalTouched;
  if (!hasPreset) {
    return {
      ...(input.settingsUseAdvanced !== undefined ? { contentUseAdvanced: settingsAdvanced } : {}),
      frameMode: input.frameMode,
      detectionMode: input.frameMode,
      ...(input.defaultSensitivity ? { sensitivity: input.defaultSensitivity } : {}),
      intervalSeconds: input.intervalSeconds
    };
  }
  if (!settingsAdvanced && !anyTouched) {
    return input.settingsUseAdvanced !== undefined ? { contentUseAdvanced: false } : {};
  }
  const mode = input.frameModeTouched
    ? input.frameMode
    : settingsAdvanced
      ? input.defaultDetectionMode
      : undefined;
  const sensitivity = settingsAdvanced ? input.defaultSensitivity : undefined;
  const interval = input.intervalTouched
    ? input.intervalSeconds
    : settingsAdvanced
      ? input.defaultIntervalSeconds
      : undefined;
  return {
    contentUseAdvanced: true,
    ...(mode ? { frameMode: mode, detectionMode: mode } : {}),
    ...(sensitivity ? { sensitivity } : {}),
    ...(interval !== undefined ? { intervalSeconds: interval } : {})
  };
}

export interface WebPresetForm {
  detectionMode: WebDistillDetectionMode;
  sensitivity: SceneSensitivity;
  intervalSeconds: number;
}

export function webFormDefaultsFor(input: {
  profile?: DistillContentPresetId;
  settingsUseAdvanced?: boolean;
  defaultDetectionMode?: WebDistillDetectionMode;
  defaultSensitivity?: SceneSensitivity;
  defaultIntervalSeconds?: number;
}): WebPresetForm {
  if (input.settingsUseAdvanced === true || !isDistillContentPresetId(input.profile)) {
    return {
      detectionMode: input.defaultDetectionMode ?? 'scene',
      sensitivity: input.defaultSensitivity ?? 'medium',
      intervalSeconds: input.defaultIntervalSeconds ?? DEFAULT_DISTILL_INTERVAL_SECONDS
    };
  }
  const preset = resolveDistillPresetParams(input.profile);
  return {
    detectionMode:
      preset.detectionMode === 'audio_only'
        ? (input.defaultDetectionMode ?? 'hybrid')
        : preset.detectionMode,
    sensitivity: preset.sensitivity,
    intervalSeconds: preset.intervalSeconds
  };
}

export function webFormSubmissionOverrides(input: {
  profile?: DistillContentPresetId;
  settingsUseAdvanced?: boolean;
  defaultDetectionMode?: WebDistillDetectionMode;
  defaultSensitivity?: SceneSensitivity;
  defaultIntervalSeconds?: number;
  detectionModeTouched: boolean;
  sensitivityTouched: boolean;
  intervalTouched: boolean;
  detectionMode: WebDistillDetectionMode;
  sensitivity: SceneSensitivity;
  intervalSeconds: number;
}): {
  contentUseAdvanced?: boolean;
  frameMode?: WebDistillDetectionMode;
  detectionMode?: WebDistillDetectionMode;
  sensitivity?: SceneSensitivity;
  intervalSeconds?: number;
} {
  const hasPreset = isDistillContentPresetId(input.profile);
  const settingsAdvanced = input.settingsUseAdvanced === true;
  const anyTouched =
    input.detectionModeTouched || input.sensitivityTouched || input.intervalTouched;
  if (!hasPreset) {
    return {
      ...(input.settingsUseAdvanced !== undefined ? { contentUseAdvanced: settingsAdvanced } : {}),
      frameMode: input.detectionMode,
      detectionMode: input.detectionMode,
      sensitivity: input.sensitivity,
      intervalSeconds: clampDistillIntervalSeconds(input.intervalSeconds)
    };
  }
  if (!settingsAdvanced && !anyTouched) {
    return { contentUseAdvanced: false };
  }
  const mode = input.detectionModeTouched
    ? input.detectionMode
    : settingsAdvanced
      ? input.defaultDetectionMode
      : undefined;
  const sensitivity = input.sensitivityTouched
    ? input.sensitivity
    : settingsAdvanced
      ? input.defaultSensitivity
      : undefined;
  const interval = input.intervalTouched
    ? clampDistillIntervalSeconds(input.intervalSeconds)
    : settingsAdvanced && input.defaultIntervalSeconds !== undefined
      ? clampDistillIntervalSeconds(input.defaultIntervalSeconds)
      : undefined;
  return {
    contentUseAdvanced: true,
    ...(mode ? { frameMode: mode, detectionMode: mode } : {}),
    ...(sensitivity ? { sensitivity } : {}),
    ...(interval !== undefined ? { intervalSeconds: interval } : {})
  };
}

/**
 * Restores a failed task's persisted strategy snapshot when retrying, falling
 * back to current settings seamlessly for legacy tasks with no snapshot.
 */
export function buildRetryDownloadInput(
  task: Pick<
    DistillTask,
    | 'sourceUrl'
    | 'title'
    | 'contentProfile'
    | 'contentUseAdvanced'
    | 'detectionMode'
    | 'sensitivity'
    | 'intervalSeconds'
    | 'asrMode'
  >,
  settingsSummary?: {
    contentProfile?: DistillContentPresetId;
    contentUseAdvanced?: boolean;
    defaultDetectionMode?: WebDistillDetectionMode;
    defaultSensitivity?: SceneSensitivity;
    defaultIntervalSeconds?: number;
  }
): StartWebDistillInput {
  const hasSnapshot =
    task.contentUseAdvanced !== undefined ||
    task.detectionMode !== undefined ||
    task.sensitivity !== undefined ||
    task.intervalSeconds !== undefined;
  const contentProfile = task.contentProfile ?? settingsSummary?.contentProfile;
  const contentUseAdvanced = hasSnapshot
    ? task.contentUseAdvanced
    : settingsSummary?.contentUseAdvanced;
  const detectionMode = hasSnapshot
    ? task.detectionMode
    : settingsSummary?.contentUseAdvanced
      ? settingsSummary.defaultDetectionMode
      : undefined;
  const sensitivity = hasSnapshot
    ? task.sensitivity
    : settingsSummary?.contentUseAdvanced
      ? settingsSummary.defaultSensitivity
      : undefined;
  const intervalSeconds = hasSnapshot
    ? task.intervalSeconds
    : settingsSummary?.contentUseAdvanced
      ? settingsSummary.defaultIntervalSeconds
      : undefined;
  return {
    mode: 'download_url',
    url: task.sourceUrl,
    title: task.title,
    ...(contentProfile ? { contentProfile } : {}),
    ...(contentUseAdvanced !== undefined ? { contentUseAdvanced } : {}),
    ...(detectionMode ? { frameMode: detectionMode, detectionMode } : {}),
    ...(sensitivity ? { sensitivity } : {}),
    ...(intervalSeconds !== undefined ? { intervalSeconds } : {}),
    asrMode: task.asrMode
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
  wide = false,
  returnFocusRef
}: {
  label: string;
  onClose: () => void;
  children: ReactNode;
  testId?: string;
  cardClassName?: string;
  wide?: boolean;
  returnFocusRef?: { current: HTMLElement | null };
}): ReactElement | null {
  const dialogRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const returnFocusRefRef = useRef(returnFocusRef);
  returnFocusRefRef.current = returnFocusRef;

  useEffect(() => {
    if (typeof document === 'undefined' || typeof document.body === 'undefined') return undefined;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const dialogEl = dialogRef.current;
    const focusTarget = dialogEl?.querySelector<HTMLElement>(
      'input:not([type="hidden"]), textarea, button'
    );
    focusTarget?.focus();
    return () => {
      const explicitTarget = returnFocusRefRef.current?.current;
      const explicitUsable =
        explicitTarget && (explicitTarget as { isConnected?: boolean }).isConnected !== false;
      if (explicitUsable && typeof explicitTarget.focus === 'function') {
        explicitTarget.focus();
        return;
      }
      previouslyFocused?.focus?.();
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (isImeKeyEvent(event)) return;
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
export function taskStatusBucket(status: DistillTask['status']): DistillQueueStatusBucket {
  return distillQueueStatusBucket(status);
}

export function isFailedTaskWithoutMaterial(task: DistillTask): boolean {
  return (
    task.status === 'failed' &&
    !task.frameCount &&
    !task.segmentCount &&
    !task.audioChunkCount &&
    !task.hasAudio &&
    !task.cardIds?.length &&
    !task.audioCardIds?.length
  );
}

export function describeTaskTitleAction(input: {
  status: DistillTask['status'];
  failedWithoutMaterial: boolean;
  canOpenWorkbench: boolean;
  canInspect: boolean;
  canRunAsr?: boolean;
  pausedInterrupted?: boolean;
}): string {
  const { status, failedWithoutMaterial, canOpenWorkbench, canInspect, canRunAsr } = input;
  if (input.pausedInterrupted) {
    return canInspect ? '点击查看已保留素材' : '继续蒸馏或结束备料';
  }
  if (status === 'failed' && failedWithoutMaterial) {
    if (canOpenWorkbench) {
      return '查看错误详情（含「在学习台打开」入口）';
    }
    return '查看错误详情';
  }
  if (status === 'failed') {
    return canInspect ? '点击查看素材或错误详情' : '查看错误详情';
  }
  if (status === 'preparing' || status === 'queued') {
    return canInspect ? '点击查看当前已捕获素材' : '任务正在准备中';
  }
  if (status === 'cancelled') {
    return canInspect ? '点击查看已捕获素材' : '查看任务详情';
  }
  if (status === 'ready_for_agent' && canRunAsr) {
    return canInspect ? '点击查看素材（可补转写）' : '点击查看素材';
  }
  return canInspect ? '点击查看素材' : '查看任务详情';
}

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
  onAssignTasksProject,
  onSetTasksArchived,
  onRunOfflineAsr,
  onFinishPreparation,
  onGenerateAiDraft,
  onReadAiDraft,
  onPublishAiDraft,
  onInspectTask,
  onFetchTaskThumbs,
  onDeleteTaskFrame,
  onDeleteTaskFrames,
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
  onEnsureVideoGitignore,
  prepareBatches: injectedPrepareBatches,
  defaultExpandedBatchIds,
  prepareQueueClient: injectedPrepareQueueClient,
  sessionCache
}: DistillQueueModuleProps): ReactElement {
  const initialQueueCacheRef = useRef<QueueSessionState | undefined>(sessionCache?.queue);
  const queueCache = initialQueueCacheRef.current;
  const [drawer, setDrawer] = useState<IngestDrawer>(null);
  const [view, setView] = useState<ModuleSubview>(
    queueCache?.inspectingTaskId ? 'inspector' : 'queue'
  );
  const [pipelineOpen, setPipelineOpen] = useState(false);
  const [filterStatus, setFilterStatus] = useState<DistillQueueStatusFilter>(
    queueCache?.filterStatus ?? 'all'
  );
  const [queueViewMode, setQueueViewMode] = useState<DistillQueueViewMode>('grouped');
  const [queueSearchInput, setQueueSearchInput] = useState('');
  const [queueSearchQuery, setQueueSearchQuery] = useState('');
  const [groupExpandedOverrides, setGroupExpandedOverrides] = useState<Record<string, boolean>>({});
  const [groupVisibleLimits, setGroupVisibleLimits] = useState<Record<string, number>>({});
  const [timelineVisibleLimit, setTimelineVisibleLimit] = useState(DISTILL_GROUP_INITIAL_LIMIT);
  const [projectNameByTaskId, setProjectNameByTaskId] = useState<Record<string, string>>({});
  const [deskProjects, setDeskProjects] = useState<Array<{ id: string; name: string }>>([]);
  const [deskProjectNames, setDeskProjectNames] = useState<Array<{ id: string; name: string }>>([]);
  const [selectionMode, setSelectionMode] = useState(false);
  const [finishingPreparationIds, setFinishingPreparationIds] = useState<Set<string>>(
    () => new Set()
  );
  const finishingPreparationRef = useRef(new Set<string>());
  const [selectedTaskIds, setSelectedTaskIds] = useState<Set<string>>(() => new Set());
  const [assignModalTaskIds, setAssignModalTaskIds] = useState<string[] | null>(null);
  const [assignNewProjectName, setAssignNewProjectName] = useState('');
  const [assignBusy, setAssignBusy] = useState(false);
  const [archivingBusy, setArchivingBusy] = useState(false);
  const [preparingBatch, setPreparingBatch] = useState(false);
  const [livePrepareBatches, setLivePrepareBatches] = useState<PrepareBatchView[]>([]);
  const [busyPrepareBatchId, setBusyPrepareBatchId] = useState<string | null>(null);
  const [busyPrepareItemId, setBusyPrepareItemId] = useState<string | null>(null);
  const assignTriggerRef = useRef<HTMLButtonElement | null>(null);
  const resolvedPrepareQueueClient = useMemo(
    () =>
      injectedPrepareQueueClient ??
      (typeof window !== 'undefined'
        ? (window.studyDesk?.prepareQueue ?? window.studydesk?.prepareQueue)
        : undefined),
    [injectedPrepareQueueClient]
  );
  const prepareBatches = injectedPrepareBatches ?? livePrepareBatches;
  const selectedContentProfile = state?.settingsSummary?.contentProfile;
  const settingsUseAdvanced = state?.settingsSummary?.contentUseAdvanced;
  const settingsDefaultDetectionMode = state?.settingsSummary?.defaultDetectionMode;
  const settingsDefaultSensitivity = state?.settingsSummary?.defaultSensitivity;
  const settingsDefaultIntervalSeconds = state?.settingsSummary?.defaultIntervalSeconds;

  // Local video submit form
  const [localVideoPaths, setLocalVideoPaths] = useState<string[]>([]);
  const [manualCards, setManualCards] = useState<CardDto[]>([]);
  const [manualPooledCards, setManualPooledCards] = useState<CardDto[]>([]);
  const [localTitle, setLocalTitle] = useState('');
  const [localSubject, setLocalSubject] = useState('');
  const [localFrameMode, setLocalFrameMode] = useState<'hybrid' | 'scene' | 'interval'>(() => {
    if (settingsUseAdvanced === true && settingsDefaultDetectionMode) {
      return settingsDefaultDetectionMode;
    }
    return localPresetFormFor(selectedContentProfile).frameMode;
  });
  const [localInterval, setLocalInterval] = useState(() => {
    if (settingsUseAdvanced === true && settingsDefaultIntervalSeconds !== undefined) {
      return settingsDefaultIntervalSeconds;
    }
    return localPresetFormFor(selectedContentProfile).intervalSeconds;
  });
  const [localRunAsr, setLocalRunAsr] = useState(true);
  const [localHostingMode, setLocalHostingMode] = useState<LocalVideoHostingMode>(
    defaultLocalVideoHostingMode
  );
  const [submittingLocal, setSubmittingLocal] = useState(false);
  const [pickingLocal, setPickingLocal] = useState(false);
  const [menuOpenTaskId, setMenuOpenTaskId] = useState<string | null>(null);
  /** P1-02: monotonic resume request token; superseded promises never launch. */
  const resumeRequestRef = useRef<string | null>(null);
  const [menuPlacement, setMenuPlacement] = useState<FloatingPlacement | null>(null);
  const menuBtnRefs = useRef(new Map<string, HTMLButtonElement>());
  const menuPanelRefs = useRef(new Map<string, HTMLDivElement>());
  const menuWrapRefs = useRef(new Map<string, HTMLDivElement>());
  const [techDetailTaskId, setTechDetailTaskId] = useState<string | null>(null);
  const [gitignoreBusy, setGitignoreBusy] = useState(false);

  // Web URL download / custom capture form
  const [webUrl, setWebUrl] = useState('');
  const [webSubject, setWebSubject] = useState('');
  const [webDetectMode, setWebDetectMode] = useState<'scene' | 'hybrid' | 'interval'>(
    () =>
      webFormDefaultsFor({
        profile: selectedContentProfile,
        settingsUseAdvanced,
        defaultDetectionMode: settingsDefaultDetectionMode,
        defaultSensitivity: settingsDefaultSensitivity,
        defaultIntervalSeconds: settingsDefaultIntervalSeconds
      }).detectionMode
  );
  const [webSensitivity, setWebSensitivity] = useState<'low' | 'medium' | 'high'>(
    () =>
      webFormDefaultsFor({
        profile: selectedContentProfile,
        settingsUseAdvanced,
        defaultDetectionMode: settingsDefaultDetectionMode,
        defaultSensitivity: settingsDefaultSensitivity,
        defaultIntervalSeconds: settingsDefaultIntervalSeconds
      }).sensitivity
  );
  const [webCaptureAudio, setWebCaptureAudio] = useState(true);
  const [webAsrMode, setWebAsrMode] = useState<'realtime' | 'offline'>(
    state?.settingsSummary?.asrMode ?? 'realtime'
  );
  const [webInterval, setWebInterval] = useState(
    () =>
      webFormDefaultsFor({
        profile: selectedContentProfile,
        settingsUseAdvanced,
        defaultDetectionMode: settingsDefaultDetectionMode,
        defaultSensitivity: settingsDefaultSensitivity,
        defaultIntervalSeconds: settingsDefaultIntervalSeconds
      }).intervalSeconds
  );
  const [submittingWeb, setSubmittingWeb] = useState(false);
  const [promotingManual, setPromotingManual] = useState(false);

  const [confirmDeleteTaskId, setConfirmDeleteTaskId] = useState<string | null>(null);
  const deleteTriggerRef = useRef<HTMLButtonElement | null>(null);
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
  const webDetectModeTouchedRef = useRef(false);
  const webSensitivityTouchedRef = useRef(false);
  const webIntervalTouchedRef = useRef(false);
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
  const [inspectingTaskId, setInspectingTaskId] = useState<string | null>(
    queueCache?.inspectingTaskId ?? null
  );
  const [inspectLoading, setInspectLoading] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [inspectSnapshot, setInspectSnapshot] = useState<TaskMaterialSnapshot | null>(null);
  const [inspectSnapshotFetchSeq, setInspectSnapshotFetchSeq] = useState<number | undefined>(
    undefined
  );
  const [inspectCoverage, setInspectCoverage] = useState<TaskCoverageReport | null>(null);
  const inspectSeqRef = useRef(0);
  const inspectSnapshotRef = useRef<TaskMaterialSnapshot | null>(null);
  const inspectingTaskIdRef = useRef<string | null>(queueCache?.inspectingTaskId ?? null);
  const queueSectionRef = useRef<HTMLElement | null>(null);
  const queueScrollTopRef = useRef<number>(queueCache?.scrollTop ?? 0);
  const returnFocusTaskIdRef = useRef<string | null>(queueCache?.returnFocusTaskId ?? null);
  const latestQueueCacheRef = useRef<QueueSessionState>({
    filterStatus: queueCache?.filterStatus ?? 'all',
    inspectingTaskId: queueCache?.inspectingTaskId ?? null,
    returnFocusTaskId: queueCache?.returnFocusTaskId ?? null,
    scrollTop: queueCache?.scrollTop ?? 0
  });
  latestQueueCacheRef.current = {
    filterStatus,
    inspectingTaskId,
    returnFocusTaskId: returnFocusTaskIdRef.current,
    scrollTop: queueScrollTopRef.current
  };

  const tasks = state?.tasks ?? [];
  const activeTasks = useMemo(() => tasks.filter((task) => !task.archivedAt), [tasks]);
  const archivedTasks = useMemo(() => tasks.filter((task) => Boolean(task.archivedAt)), [tasks]);
  const taskThumbsKey = tasks.map((t) => `${t.id}:${t.frameCount}:${t.updatedAt}`).join('|');
  const taskProjectLookupKey = tasks
    .map(
      (t) =>
        `${t.id}|${t.projectId ?? ''}|${t.archivedAt ?? ''}|${t.sourceUrl}|${t.localPath ?? ''}`
    )
    .join('\n');
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;

  const searchActive = queueSearchQuery.trim().length > 0;
  const expandHistory =
    searchActive ||
    filterStatus === 'distilled' ||
    filterStatus === 'cancelled' ||
    filterStatus === 'archived';
  const queueGroupingOptions = useMemo<DistillQueueGroupingOptions>(
    () => ({
      statusFilter: filterStatus,
      searchQuery: queueSearchQuery,
      projectNameByTaskId,
      projects: deskProjectNames,
      expandHistory
    }),
    [filterStatus, queueSearchQuery, projectNameByTaskId, deskProjectNames, expandHistory]
  );
  const queueGroups = useMemo(
    () => groupDistillQueueTasks(tasks, queueGroupingOptions),
    [tasks, queueGroupingOptions]
  );
  const timelineTasks = useMemo(
    () => listDistillQueueTasks(tasks, queueGroupingOptions),
    [tasks, queueGroupingOptions]
  );
  const renderedTasks = useMemo<DistillTask[]>(() => {
    if (tasks.length === 0) return [];
    if (queueViewMode === 'timeline') {
      return timelineTasks.slice(0, timelineVisibleLimit);
    }
    const rows: DistillTask[] = [];
    for (const group of queueGroups) {
      const expanded = groupExpandedOverrides[group.key] ?? group.defaultExpanded;
      if (!expanded) continue;
      const page = paginateDistillGroupTasks(group.tasks, groupVisibleLimits[group.key]);
      rows.push(...page.visibleTasks);
    }
    return rows;
  }, [
    tasks.length,
    queueViewMode,
    timelineTasks,
    timelineVisibleLimit,
    queueGroups,
    groupExpandedOverrides,
    groupVisibleLimits
  ]);
  const renderedTaskIds = useMemo(() => renderedTasks.map((task) => task.id), [renderedTasks]);
  const renderedTaskKey = renderedTaskIds.join('|');
  const visibleTaskCount =
    queueViewMode === 'grouped'
      ? queueGroups.reduce((sum, group) => sum + group.totalCount, 0)
      : timelineTasks.length;
  const openMenuTask =
    menuOpenTaskId === null
      ? null
      : (renderedTasks.find((task) => task.id === menuOpenTaskId) ?? null);

  useEffect(() => {
    setLocalHostingMode(defaultLocalVideoHostingMode);
  }, [defaultLocalVideoHostingMode]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setQueueSearchQuery(queueSearchInput.trim());
    }, DISTILL_QUEUE_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [queueSearchInput]);

  const refreshDeskProjects = useCallback(async (): Promise<void> => {
    const desk =
      typeof window !== 'undefined'
        ? (window.studyDesk?.desk ?? window.studydesk?.desk)
        : undefined;
    let summariesLoaded = false;
    if (desk && typeof desk.listProjectSummaries === 'function') {
      try {
        const summaries = await desk.listProjectSummaries();
        if (Array.isArray(summaries)) {
          summariesLoaded = true;
          const active: Array<{ id: string; name: string }> = [];
          const allNames: Array<{ id: string; name: string }> = [];
          const seen = new Set<string>();
          for (const project of summaries) {
            const id = typeof project?.id === 'string' ? project.id.trim() : '';
            const name =
              typeof project?.name === 'string' ? project.name.replace(/\s+/g, ' ').trim() : '';
            if (!id || !name || seen.has(id)) continue;
            seen.add(id);
            allNames.push({ id, name });
            if (isSelectableDistillQueueProject(project)) {
              active.push({ id, name });
            }
          }
          setDeskProjects(active);
          setDeskProjectNames(allNames);
        }
      } catch {
        // Optional summary bridge; fall back to the full workbench snapshot below.
      }
    }
    if (!desk || typeof desk.getSnapshot !== 'function') return;
    try {
      const snapshot = await desk.getSnapshot();
      if (!snapshot) return;
      if (summariesLoaded && !Array.isArray(snapshot.projects)) return;
      const projectRows = Array.isArray(snapshot.projects) ? snapshot.projects : [];
      const archivedProjectRows = Array.isArray(snapshot.archivedProjects)
        ? snapshot.archivedProjects
        : [];
      const nextProjects: Array<{ id: string; name: string }> = [];
      const seenProjectIds = new Set<string>();
      for (const project of projectRows) {
        const id = typeof project?.id === 'string' ? project.id.trim() : '';
        const name =
          typeof project?.name === 'string' ? project.name.replace(/\s+/g, ' ').trim() : '';
        if (!id || !name || seenProjectIds.has(id)) continue;
        seenProjectIds.add(id);
        nextProjects.push({ id, name });
      }
      const allNames: Array<{ id: string; name: string }> = [];
      const seenAllIds = new Set<string>();
      for (const project of [...projectRows, ...archivedProjectRows]) {
        const id = typeof project?.id === 'string' ? project.id.trim() : '';
        const name =
          typeof project?.name === 'string' ? project.name.replace(/\s+/g, ' ').trim() : '';
        if (!id || !name || seenAllIds.has(id)) continue;
        seenAllIds.add(id);
        allNames.push({ id, name });
      }
      setDeskProjectNames((previous) => {
        if (
          previous.length === allNames.length &&
          previous.every(
            (project, index) =>
              project.id === allNames[index]?.id && project.name === allNames[index]?.name
          )
        ) {
          return previous;
        }
        return allNames;
      });
      setDeskProjects((previous) => {
        if (
          previous.length === nextProjects.length &&
          previous.every(
            (project, index) =>
              project.id === nextProjects[index]?.id && project.name === nextProjects[index]?.name
          )
        ) {
          return previous;
        }
        return nextProjects;
      });
      if (!Array.isArray(snapshot.items)) return;
      const byTaskId = new Map<string, string>();
      const bySource = new Map<string, string>();
      for (const item of snapshot.items) {
        const projectName =
          typeof item.projectName === 'string' ? item.projectName.replace(/\s+/g, ' ').trim() : '';
        if (!projectName) continue;
        if (item.taskId) byTaskId.set(item.taskId, projectName);
        if (item.sourceUrl) bySource.set(item.sourceUrl.trim(), projectName);
        if (item.localPath) bySource.set(item.localPath.trim(), projectName);
      }
      const next: Record<string, string> = {};
      for (const task of tasksRef.current) {
        const name =
          byTaskId.get(task.id) ??
          (task.sourceUrl ? bySource.get(task.sourceUrl.trim()) : undefined) ??
          (task.localPath ? bySource.get(task.localPath.trim()) : undefined);
        if (name) next[task.id] = name;
      }
      setProjectNameByTaskId((previous) => {
        const previousKeys = Object.keys(previous);
        const nextKeys = Object.keys(next);
        if (
          previousKeys.length === nextKeys.length &&
          nextKeys.every((key) => previous[key] === next[key])
        ) {
          return previous;
        }
        return next;
      });
    } catch {
      // Desk snapshot is optional (e.g. isolated unit harness); grouping still works.
    }
  }, []);

  useEffect(() => {
    if (view !== 'queue' || tasks.length === 0) return;
    void refreshDeskProjects();
  }, [taskProjectLookupKey, view, tasks.length, refreshDeskProjects]);

  useEffect(() => {
    if (filterStatus !== 'archived' || archivedTasks.length > 0) return;
    setFilterStatus('all');
  }, [filterStatus, archivedTasks.length]);

  useEffect(() => {
    setSelectedTaskIds((previous) => {
      if (previous.size === 0) return previous;
      const alive = new Set(tasks.map((task) => task.id));
      let changed = false;
      const next = new Set<string>();
      for (const id of previous) {
        if (alive.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : previous;
    });
  }, [tasks]);

  useEffect(() => {
    setGroupVisibleLimits((previous) => (Object.keys(previous).length === 0 ? previous : {}));
    setTimelineVisibleLimit((previous) =>
      previous === DISTILL_GROUP_INITIAL_LIMIT ? previous : DISTILL_GROUP_INITIAL_LIMIT
    );
    setMenuOpenTaskId((previous) => (previous === null ? previous : null));
    setMenuPlacement((previous) => (previous === null ? previous : null));
    setSelectedTaskIds((previous) => (previous.size === 0 ? previous : new Set()));
  }, [filterStatus, queueSearchQuery, queueViewMode]);

  useEffect(() => {
    if (!menuOpenTaskId) return;
    if (!renderedTasks.some((task) => task.id === menuOpenTaskId)) {
      setMenuOpenTaskId(null);
      setMenuPlacement(null);
    }
  }, [menuOpenTaskId, renderedTasks]);

  const computeTaskMenuPlacement = useCallback((taskId: string): FloatingPlacement | null => {
    const btn = menuBtnRefs.current.get(taskId);
    if (!btn || typeof btn.getBoundingClientRect !== 'function') return null;
    const rect = btn.getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height && !rect.top && !rect.bottom)) return null;
    return computeFloatingPlacement(rect, {
      preferredWidth: Math.max(rect.width, 212),
      minWidth: 212,
      estimatedHeight: Math.min(380, menuPanelRefs.current.get(taskId)?.scrollHeight || 320),
      ...getScrollClippingBounds(btn)
    });
  }, []);

  const focusTaskMenuItem = useCallback((taskId: string, direction: 'first' | 'last'): void => {
    const menu = menuPanelRefs.current.get(taskId);
    if (!menu || typeof menu.querySelectorAll !== 'function') return;
    const items = Array.from(
      menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')
    );
    const target = direction === 'first' ? items[0] : items.at(-1);
    if (target) focusElementSafely(target);
  }, []);

  const closeTaskMenu = useCallback(
    (restoreFocus = false): void => {
      const closingId = menuOpenTaskId;
      setMenuOpenTaskId(null);
      setMenuPlacement(null);
      if (restoreFocus && closingId) {
        focusElementSafely(menuBtnRefs.current.get(closingId));
      }
    },
    [menuOpenTaskId]
  );

  useEffect(() => {
    if (!menuOpenTaskId || typeof window === 'undefined' || typeof document === 'undefined') {
      return undefined;
    }
    const updatePlacement = (): void => {
      const next = computeTaskMenuPlacement(menuOpenTaskId);
      if (next) setMenuPlacement(next);
    };
    updatePlacement();
    const unbind = bindFloatingDismissListeners(
      window,
      document,
      menuWrapRefs.current.get(menuOpenTaskId) ?? null,
      () => menuPanelRefs.current.get(menuOpenTaskId) ?? null,
      {
        onDismiss: ({ restoreFocus }) => closeTaskMenu(restoreFocus),
        isBlockedByTopLayer: () =>
          isCoveredByExternalModal(menuWrapRefs.current.get(menuOpenTaskId) ?? null, document)
      }
    );
    window.addEventListener('resize', updatePlacement);
    return () => {
      unbind();
      window.removeEventListener('resize', updatePlacement);
    };
  }, [menuOpenTaskId, computeTaskMenuPlacement, closeTaskMenu]);

  useEffect(() => {
    if (!onFetchTaskThumbs || renderedTaskIds.length === 0 || view !== 'queue') return;
    let alive = true;
    const ids = renderedTaskIds;
    void onFetchTaskThumbs(ids, 5)
      .then((map) => {
        if (alive && map) setThumbsByTask((previous) => ({ ...previous, ...map }));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [onFetchTaskThumbs, taskThumbsKey, view, renderedTaskKey]);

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
    if (settingsUseAdvanced === true) {
      setLocalFrameMode(settingsDefaultDetectionMode ?? next.frameMode);
      setLocalInterval(settingsDefaultIntervalSeconds ?? next.intervalSeconds);
    } else {
      setLocalFrameMode(next.frameMode);
      setLocalInterval(next.intervalSeconds);
    }
    localFrameTouchedRef.current = false;
    localIntervalTouchedRef.current = false;
  }, [
    selectedContentProfile,
    settingsUseAdvanced,
    settingsDefaultDetectionMode,
    settingsDefaultIntervalSeconds
  ]);

  const resetWebFormFromSettings = useCallback((): void => {
    const next = webFormDefaultsFor({
      profile: selectedContentProfile,
      settingsUseAdvanced,
      defaultDetectionMode: settingsDefaultDetectionMode,
      defaultSensitivity: settingsDefaultSensitivity,
      defaultIntervalSeconds: settingsDefaultIntervalSeconds
    });
    setWebDetectMode(next.detectionMode);
    setWebSensitivity(next.sensitivity);
    setWebInterval(next.intervalSeconds);
    webDetectModeTouchedRef.current = false;
    webSensitivityTouchedRef.current = false;
    webIntervalTouchedRef.current = false;
  }, [
    selectedContentProfile,
    settingsUseAdvanced,
    settingsDefaultDetectionMode,
    settingsDefaultSensitivity,
    settingsDefaultIntervalSeconds
  ]);

  useEffect(() => {
    localVideoPathsRef.current = localVideoPaths;
  }, [localVideoPaths]);

  useEffect(() => {
    webUrlRef.current = webUrl;
  }, [webUrl]);

  useEffect(() => {
    resetLocalFormFromProfile();
  }, [resetLocalFormFromProfile]);

  useEffect(() => {
    resetWebFormFromSettings();
  }, [resetWebFormFromSettings]);

  const closeTaskInspector = useCallback((): void => {
    const closingId = inspectingTaskIdRef.current;
    returnFocusTaskIdRef.current = closingId;
    inspectSeqRef.current += 1;
    inspectingTaskIdRef.current = null;
    inspectSnapshotRef.current = null;
    setInspectingTaskId(null);
    setInspectLoading(false);
    setInspectError(null);
    setInspectSnapshot(null);
    setInspectSnapshotFetchSeq(undefined);
    setInspectCoverage(null);
    setView('queue');
  }, []);

  // C06: restore detail view immediately from session memory, then silently refresh in background.
  const didRestoreQueueRef = useRef(false);
  useEffect(() => {
    if (didRestoreQueueRef.current) return;
    didRestoreQueueRef.current = true;
    const restoreId = queueCache?.inspectingTaskId;
    if (restoreId && onInspectTask) {
      void openTaskInspectorRef.current?.(restoreId, { keepScroll: true });
    }
    if (!queueCache?.inspectingTaskId && queueCache && queueCache.scrollTop > 0) {
      const raf = window.requestAnimationFrame(() => {
        const section = queueSectionRef.current;
        if (section) {
          restoreScrollTop(section, queueCache.scrollTop);
          queueScrollTopRef.current = section.scrollTop;
        }
      });
      return () => window.cancelAnimationFrame(raf);
    }
    return undefined;
  }, [queueCache, onInspectTask]);

  // Restore focus to the originating task's title button when returning from detail to queue.
  useLayoutEffect(() => {
    if (view !== 'queue') return;
    const targetTaskId = returnFocusTaskIdRef.current;
    if (!targetTaskId) return;
    const root = queueSectionRef.current;
    if (!root) return;
    const focusTarget = (): void => {
      focusTaskTitleButton(root, targetTaskId);
    };
    focusTarget();
    const raf = window.requestAnimationFrame(focusTarget);
    returnFocusTaskIdRef.current = null;
    return () => window.cancelAnimationFrame(raf);
  }, [view, filterStatus]);

  useEffect(() => {
    return () => {
      if (!sessionCache) return;
      const current = latestQueueCacheRef.current;
      sessionCache.queue = {
        ...current,
        scrollTop:
          current.inspectingTaskId || !queueSectionRef.current
            ? current.scrollTop
            : queueSectionRef.current.scrollTop
      };
    };
  }, [sessionCache]);

  const openTaskInspectorImpl = useCallback(
    async (taskId: string, options?: TaskInspectorRequestOptions): Promise<void> => {
      if (!onInspectTask) return;
      await runTaskInspectorRequest(taskId, options, {
        nextSeq: () => ++inspectSeqRef.current,
        getSeq: () => inspectSeqRef.current,
        getActiveTaskId: () => inspectingTaskIdRef.current,
        setActiveTaskId: (nextTaskId) => {
          returnFocusTaskIdRef.current = nextTaskId;
          inspectingTaskIdRef.current = nextTaskId;
        },
        getSnapshotTaskId: () => inspectSnapshotRef.current?.taskId ?? null,
        nextSnapshotFetchSeq: () => nextFrameMarkOpSeq(),
        inspectTask: onInspectTask,
        getTaskCoverage: onGetTaskCoverage,
        onStartNonSilent: ({ taskId: nextTaskId, switchingTask }) => {
          closeDrawer();
          setView('inspector');
          setInspectingTaskId(nextTaskId);
          setInspectLoading(true);
          setInspectError(null);
          if (switchingTask) {
            inspectSnapshotRef.current = null;
            setInspectSnapshot(null);
            setInspectSnapshotFetchSeq(undefined);
            setInspectCoverage(null);
          }
        },
        onSuccess: ({ snapshot, coverage, snapshotFetchSeq }) => {
          inspectSnapshotRef.current = snapshot;
          setInspectError(null);
          setInspectSnapshot(snapshot);
          setInspectSnapshotFetchSeq(snapshotFetchSeq);
          setInspectCoverage(coverage);
        },
        onError: ({ message, silent, hasRenderedSnapshot }) => {
          if (!hasRenderedSnapshot) {
            setInspectError(message);
          }
          if (!silent || !hasRenderedSnapshot) {
            onToast('error', `读取任务素材失败：${message}`);
          }
        },
        onFinallyLatest: () => {
          setInspectLoading(false);
        }
      });
    },
    [onInspectTask, onGetTaskCoverage, onToast, closeDrawer]
  );
  const openTaskInspector = useCallback(
    (taskId: string): Promise<void> => openTaskInspectorImpl(taskId),
    [openTaskInspectorImpl]
  );
  const openTaskInspectorRef = useRef(openTaskInspectorImpl);
  openTaskInspectorRef.current = openTaskInspectorImpl;
  const viewRef = useRef<ModuleSubview>(view);
  viewRef.current = view;

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const desk = window.studyDesk?.desk ?? window.studydesk?.desk;
    if (typeof desk?.onChanged !== 'function') return undefined;
    return desk.onChanged((event) => {
      const payload = event as { reason?: unknown; taskIds?: unknown } | undefined;
      if (payload?.reason !== 'frame-feedback') return;
      if (viewRef.current !== 'inspector') return;
      const activeTaskId = inspectingTaskIdRef.current;
      if (!activeTaskId) return;
      const taskIds = Array.isArray(payload.taskIds)
        ? payload.taskIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        : [];
      if (taskIds.length > 0 && !taskIds.includes(activeTaskId)) return;
      void openTaskInspectorRef.current(activeTaskId, { keepScroll: true, silent: true });
    });
  }, []);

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
      if (onDeleteTaskFrames) {
        try {
          const summary = await onDeleteTaskFrames(taskId, cardIds);
          // Refresh snapshot ONCE after batch IPC completes (main also refreshed cards/state once).
          if (summary.okCount > 0 && onInspectTask && inspectingTaskIdRef.current === taskId) {
            await openTaskInspector(taskId);
          }
          return {
            okCount: summary.okCount,
            failCount: summary.failCount,
            ...(summary.failedCardIds.length > 0 ? { failedCardIds: summary.failedCardIds } : {}),
            ...(summary.lastError ? { lastError: summary.lastError } : {})
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {
            okCount: 0,
            failCount: cardIds.length,
            failedCardIds: [...cardIds],
            lastError: message
          };
        }
      }
      // Legacy fallback when batch IPC bridge is absent: collect failed IDs and refresh once.
      if (!onDeleteTaskFrame) {
        return {
          okCount: 0,
          failCount: cardIds.length,
          failedCardIds: [...cardIds],
          lastError: '删帧接口尚未就绪'
        };
      }
      let okCount = 0;
      let lastError: string | undefined;
      const failedCardIds: string[] = [];
      for (const cardId of cardIds) {
        try {
          const res = await onDeleteTaskFrame(taskId, cardId);
          if (res.ok) okCount += 1;
          else {
            failedCardIds.push(cardId);
            lastError = res.error || '移除画面失败';
          }
        } catch (error) {
          failedCardIds.push(cardId);
          lastError = error instanceof Error ? error.message : String(error);
        }
      }
      if (okCount > 0 && onInspectTask && inspectingTaskIdRef.current === taskId) {
        await openTaskInspector(taskId);
      }
      return {
        okCount,
        failCount: failedCardIds.length,
        ...(failedCardIds.length > 0 ? { failedCardIds } : {}),
        ...(lastError ? { lastError } : {})
      };
    },
    [onDeleteTaskFrame, onDeleteTaskFrames, onInspectTask, openTaskInspector]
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

  const bucketCount = (bucket: DistillQueueStatusBucket): number =>
    activeTasks.filter((task) => taskStatusBucket(task.status) === bucket).length;
  const selectedTasks = useMemo(
    () => tasks.filter((task) => selectedTaskIds.has(task.id)),
    [tasks, selectedTaskIds]
  );
  const selectedPreparableTasks = useMemo(
    () => selectedTasks.filter((task) => task.status !== 'distilled' && !task.archivedAt),
    [selectedTasks]
  );
  const selectedAllArchived =
    selectedTasks.length > 0 && selectedTasks.every((task) => Boolean(task.archivedAt));
  const archiveActionIsRestore = filterStatus === 'archived' || selectedAllArchived;

  const refreshPrepareBatches = useCallback(async (): Promise<void> => {
    if (injectedPrepareBatches) return;
    if (!resolvedPrepareQueueClient?.list) return;
    try {
      const listed = await resolvedPrepareQueueClient.list();
      if (Array.isArray(listed)) setLivePrepareBatches(listed);
    } catch {
      // Keep previous view if bridge is temporarily unavailable.
    }
  }, [injectedPrepareBatches, resolvedPrepareQueueClient]);

  useEffect(() => {
    if (injectedPrepareBatches || !resolvedPrepareQueueClient) return undefined;
    void refreshPrepareBatches();
    if (typeof resolvedPrepareQueueClient.onChanged !== 'function') return undefined;
    return resolvedPrepareQueueClient.onChanged(() => {
      void refreshPrepareBatches();
    });
  }, [injectedPrepareBatches, resolvedPrepareQueueClient, refreshPrepareBatches]);

  const runBatchPrepareEnqueue = async (): Promise<void> => {
    if (selectedPreparableTasks.length === 0 || preparingBatch) return;
    if (!resolvedPrepareQueueClient?.enqueue) {
      onToast('error', '后台备料队列尚未就绪');
      return;
    }
    setPreparingBatch(true);
    try {
      const result = await resolvedPrepareQueueClient.enqueue({
        source: 'tasks',
        itemIds: selectedTasks.filter((task) => !task.archivedAt).map((task) => task.id)
      });
      if (!result.ok) {
        onToast('error', result.error);
        return;
      }
      setSelectedTaskIds(new Set());
      setSelectionMode(false);
      onToast('success', formatPrepareEnqueueToast(result));
      void refreshPrepareBatches();
    } catch (error) {
      onToast(
        'error',
        `加入后台备料队列失败：${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      setPreparingBatch(false);
    }
  };

  const handlePausePrepareBatch = (batchId: string): void => {
    if (!resolvedPrepareQueueClient?.pause || busyPrepareBatchId) return;
    setBusyPrepareBatchId(batchId);
    void resolvedPrepareQueueClient
      .pause(batchId)
      .then((res) => {
        if (!res.ok) onToast('error', res.error);
        void refreshPrepareBatches();
      })
      .finally(() => setBusyPrepareBatchId(null));
  };

  const handleResumePrepareBatch = (batchId: string): void => {
    if (!resolvedPrepareQueueClient?.resume || busyPrepareBatchId) return;
    setBusyPrepareBatchId(batchId);
    void resolvedPrepareQueueClient
      .resume(batchId)
      .then((res) => {
        if (!res.ok) onToast('error', res.error);
        void refreshPrepareBatches();
      })
      .finally(() => setBusyPrepareBatchId(null));
  };

  const handleCancelPrepareBatch = (batchId: string): void => {
    if (!resolvedPrepareQueueClient?.cancel || busyPrepareBatchId) return;
    setBusyPrepareBatchId(batchId);
    void resolvedPrepareQueueClient
      .cancel(batchId)
      .then((res) => {
        if (!res.ok) onToast('error', res.error);
        else onToast('info', '已取消待执行备料项，已存素材已保留');
        void refreshPrepareBatches();
      })
      .finally(() => setBusyPrepareBatchId(null));
  };

  const handleDismissPrepareBatch = (batchId: string): void => {
    if (!resolvedPrepareQueueClient?.dismissBatch || busyPrepareBatchId) return;
    setBusyPrepareBatchId(batchId);
    void resolvedPrepareQueueClient
      .dismissBatch(batchId)
      .then((res) => {
        if (!res.ok) onToast('error', res.error);
        void refreshPrepareBatches();
      })
      .finally(() => setBusyPrepareBatchId(null));
  };

  const handleRetryPrepareItem = (itemId: string): void => {
    if (!resolvedPrepareQueueClient?.retryItem || busyPrepareItemId) return;
    setBusyPrepareItemId(itemId);
    void resolvedPrepareQueueClient
      .retryItem(itemId)
      .then((res) => {
        if (!res.ok) onToast('error', res.error);
        void refreshPrepareBatches();
      })
      .finally(() => setBusyPrepareItemId(null));
  };

  const handleOpenPrepareItemSource = (item: PrepareBatchItemRecord): void => {
    if (item.taskId && onOpenTaskWebSource) {
      void onOpenTaskWebSource({ taskId: item.taskId }).then((res) => {
        if (!res.ok && item.sourceUrl && onOpenCourse) {
          void onOpenCourse(item.sourceUrl);
        }
      });
      return;
    }
    const deskBridge =
      typeof window !== 'undefined'
        ? (window.studyDesk?.desk ?? window.studydesk?.desk)
        : undefined;
    if (item.deskItemId && deskBridge?.openSource) {
      void deskBridge.openSource(item.deskItemId).then((res) => {
        if (!res.ok && item.sourceUrl && onOpenCourse) {
          void onOpenCourse(item.sourceUrl);
        }
      });
      return;
    }
    if (item.sourceUrl && onOpenCourse) {
      void onOpenCourse(item.sourceUrl);
    } else {
      onToast('info', '请在研习案头打开该来源');
    }
  };

  const enterSelectionMode = (): void => {
    setSelectionMode(true);
    setSelectedTaskIds(new Set());
    closeTaskMenu(false);
  };

  const exitSelectionMode = (): void => {
    setSelectionMode(false);
    setSelectedTaskIds(new Set());
  };

  const toggleTaskSelection = (taskId: string): void => {
    setSelectedTaskIds((previous) => {
      const next = new Set(previous);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  };

  const openAssignModal = (taskIds: string[], trigger?: HTMLButtonElement | null): void => {
    const unique = Array.from(new Set(taskIds.filter(Boolean)));
    if (unique.length === 0) return;
    assignTriggerRef.current = trigger ?? null;
    setAssignNewProjectName('');
    setAssignModalTaskIds(unique);
    setMenuOpenTaskId(null);
    setMenuPlacement(null);
    void refreshDeskProjects();
  };

  const closeAssignModal = (): void => {
    if (assignBusy) return;
    setAssignModalTaskIds(null);
    setAssignNewProjectName('');
  };

  const runAssignProject = async (input: {
    projectId: string | null;
    newProjectName?: string | null;
  }): Promise<void> => {
    if (!assignModalTaskIds || assignModalTaskIds.length === 0 || assignBusy) return;
    const bridge =
      onAssignTasksProject ??
      (typeof window !== 'undefined' ? window.studydesk?.assignTasksProject : undefined);
    if (!bridge) {
      onToast('error', '项目归入接口尚未就绪');
      return;
    }
    setAssignBusy(true);
    try {
      const result = await bridge({
        taskIds: assignModalTaskIds,
        projectId: input.projectId,
        newProjectName: input.newProjectName ?? null
      });
      if (!result.ok) {
        onToast('error', result.error || '归入项目失败');
        return;
      }
      if (result.projectId && result.projectName) {
        const nextId = result.projectId;
        const nextName = result.projectName;
        setDeskProjects((previous) =>
          previous.some((project) => project.id === nextId)
            ? previous
            : [...previous, { id: nextId, name: nextName }]
        );
      }
      onToast(
        'success',
        result.projectName ? `已归入「${result.projectName}」` : '已移出项目分组，不会自动归回'
      );
      setAssignModalTaskIds(null);
      setAssignNewProjectName('');
      setSelectedTaskIds(new Set());
      setSelectionMode(false);
      void refreshDeskProjects();
    } catch (error) {
      onToast('error', `归入项目失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setAssignBusy(false);
    }
  };

  const runSetArchived = async (taskIds: string[], archived: boolean): Promise<void> => {
    const unique = Array.from(new Set(taskIds.filter(Boolean)));
    if (unique.length === 0 || archivingBusy) return;
    const bridge =
      onSetTasksArchived ??
      (typeof window !== 'undefined' ? window.studydesk?.setTasksArchived : undefined);
    if (!bridge) {
      onToast('error', '任务归档接口尚未就绪');
      return;
    }
    setArchivingBusy(true);
    try {
      const result = await bridge({ taskIds: unique, archived });
      if (!result.ok) {
        onToast('error', result.error || (archived ? '归档失败' : '还原失败'));
        return;
      }
      const count = result.updated ?? unique.length;
      onToast('success', archived ? `已归档 ${count} 条任务` : `已还原 ${count} 条任务`);
      setSelectedTaskIds(new Set());
      setSelectionMode(false);
      if (menuOpenTaskId && unique.includes(menuOpenTaskId)) {
        setMenuOpenTaskId(null);
        setMenuPlacement(null);
      }
    } catch (error) {
      onToast(
        'error',
        `${archived ? '归档' : '还原'}失败：${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      setArchivingBusy(false);
    }
  };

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
      resetWebFormFromSettings();
      setWebCaptureAudio(state.settingsSummary.captureAudio);
      setWebAsrMode(state.settingsSummary.asrMode);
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
        settingsUseAdvanced,
        defaultDetectionMode: settingsDefaultDetectionMode,
        defaultSensitivity: settingsDefaultSensitivity,
        defaultIntervalSeconds: settingsDefaultIntervalSeconds,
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
            ...(overrides.contentUseAdvanced !== undefined
              ? { contentUseAdvanced: overrides.contentUseAdvanced }
              : {}),
            title,
            subject: localSubject.trim() || undefined,
            course: title,
            lesson: title,
            ...(overrides.frameMode ? { frameMode: overrides.frameMode } : {}),
            ...(overrides.detectionMode ? { detectionMode: overrides.detectionMode } : {}),
            ...(overrides.sensitivity ? { sensitivity: overrides.sensitivity } : {}),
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
      const overrides = webFormSubmissionOverrides({
        profile: selectedContentProfile,
        settingsUseAdvanced,
        defaultDetectionMode: settingsDefaultDetectionMode,
        defaultSensitivity: settingsDefaultSensitivity,
        defaultIntervalSeconds: settingsDefaultIntervalSeconds,
        detectionModeTouched: webDetectModeTouchedRef.current,
        sensitivityTouched: webSensitivityTouchedRef.current,
        intervalTouched: webIntervalTouchedRef.current,
        detectionMode: webDetectMode,
        sensitivity: webSensitivity,
        intervalSeconds: webInterval
      });
      const result = await submitWebUrlBatch({
        targets,
        readCurrentInput: () => webUrlRef.current,
        applyRemainingInput: (remaining) => updateWebUrl(remaining),
        submitOne: (url) =>
          onStartWebDistill({
            mode: 'download_url',
            url,
            contentProfile: selectedContentProfile,
            ...(overrides.contentUseAdvanced !== undefined
              ? { contentUseAdvanced: overrides.contentUseAdvanced }
              : {}),
            subject: webSubject.trim() || undefined,
            title:
              state?.course.url && isSameLessonUrl(url, state.course.url)
                ? state.course.title || undefined
                : undefined,
            ...(overrides.frameMode ? { frameMode: overrides.frameMode } : {}),
            ...(overrides.detectionMode ? { detectionMode: overrides.detectionMode } : {}),
            ...(overrides.sensitivity ? { sensitivity: overrides.sensitivity } : {}),
            ...(overrides.intervalSeconds !== undefined
              ? { intervalSeconds: overrides.intervalSeconds }
              : {}),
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

  /**
   * 「继续蒸馏」：打开原视频并显式绑定 resumeTaskId, so the main process adopts
   * the interrupted task even before the player metadata is ready (no dupes).
   */
  const runResumeDistill = useCallback(
    async (task: DistillTask): Promise<void> => {
      if (!onOpenCourse || !task.sourceUrl) {
        onToast('error', '该任务缺少可打开的课程链接');
        return;
      }
      // P1-02: one request sequence covers open → probe → start. A stale
      // promise (menu closed / another resume / stop) may never launch a later
      // request against a different task.
      const requestGlyph = `resume:${task.id}`;
      if (resumeRequestRef.current !== null) return;
      resumeRequestRef.current = requestGlyph;
      const isStale = (): boolean => resumeRequestRef.current !== requestGlyph;
      try {
        setMenuOpenTaskId(null);
        const opened = await onOpenCourse(task.sourceUrl);
        if (isStale()) return;
        if (!opened) {
          onToast('error', '无法在学习台打开原视频');
          return;
        }
        const summary = state?.settingsSummary;
        const result = await onStartWebDistill({
          mode: 'auto_capture',
          resumeTaskId: task.id,
          contentProfile: task.contentProfile,
          contentUseAdvanced: summary?.contentUseAdvanced,
          detectionMode: summary?.defaultDetectionMode ?? 'scene',
          sensitivity: summary?.defaultSensitivity ?? 'medium',
          intervalSeconds: summary?.defaultIntervalSeconds ?? DEFAULT_DISTILL_INTERVAL_SECONDS,
          captureAudio: summary?.captureAudio ?? true,
          asrMode: task.asrMode ?? summary?.asrMode ?? 'realtime',
          url: task.sourceUrl,
          title: task.title,
          course: task.course,
          lesson: task.lesson,
          mediaKey: task.mediaKey ?? undefined,
          pageUrl: task.sourceUrl
        });
        if (isStale()) return;
        if (!result.ok) {
          onToast('error', result.error || '继续蒸馏失败');
          return;
        }
        if (result.task && result.task.id !== task.id) {
          onToast('error', '续蒸返回了其他任务，已拒绝切换');
          return;
        }
        onToast(
          'success',
          `已续接「${cleanTaskDisplayTitle(task.title)}」：保留 ${task.frameCount ?? 0} 帧${
            (task.pendingAudioChunks ?? 0) > 0 ? ` · ${task.pendingAudioChunks} 段音频待转写` : ''
          }`
        );
      } catch (error) {
        if (isStale()) return;
        onToast('error', `继续蒸馏失败：${error instanceof Error ? error.message : String(error)}`);
      } finally {
        if (resumeRequestRef.current === requestGlyph) resumeRequestRef.current = null;
      }
    },
    [onOpenCourse, onStartWebDistill, onToast, state?.settingsSummary]
  );

  const handleFinishPreparation = useCallback(
    async (taskId: string): Promise<void> => {
      if (
        !onFinishPreparation ||
        finishingPreparationRef.current.has(taskId) ||
        finishingPreparationIds.has(taskId)
      ) {
        return;
      }
      finishingPreparationRef.current.add(taskId);
      setFinishingPreparationIds((previous) => new Set(previous).add(taskId));
      setMenuOpenTaskId(null);
      try {
        const result = await onFinishPreparation(taskId);
        if (!result.ok) {
          onToast('error', result.error || '结束备料失败');
          return;
        }
        if (result.task) {
          onToast(
            'success',
            (result.task.pendingAudioChunks ?? 0) + (result.task.failedAudioChunks ?? 0) > 0
              ? '已结束备料，音频转写部分完成，可在卡片中重试未完成段'
              : '已结束备料，现有素材已进入待蒸馏'
          );
        }
        if (inspectingTaskIdRef.current === taskId) {
          await openTaskInspector(taskId);
        }
      } catch (error) {
        onToast('error', `结束备料失败：${error instanceof Error ? error.message : String(error)}`);
      } finally {
        finishingPreparationRef.current.delete(taskId);
        setFinishingPreparationIds((previous) => {
          const next = new Set(previous);
          next.delete(taskId);
          return next;
        });
      }
    },
    [onFinishPreparation, finishingPreparationIds, openTaskInspector, onToast]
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
          error={inspectError}
          snapshot={inspectSnapshot}
          snapshotFetchSeq={inspectSnapshotFetchSeq}
          coverage={inspectCoverage}
          runningAsr={
            runningOfflineIds.has(inspectingTaskId) || runningPipelineTaskIds.has(inspectingTaskId)
          }
          taskStatus={inspectingTask?.status ?? inspectSnapshot?.status}
          onClose={closeTaskInspector}
          onRefresh={() => openTaskInspector(inspectingTaskId)}
          onDeleteFrame={onDeleteTaskFrame ? handleDeleteFrameInInspector : undefined}
          onDeleteFrames={
            onDeleteTaskFrames || onDeleteTaskFrame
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

  const isGroupExpanded = (group: DistillQueueGroup): boolean =>
    groupExpandedOverrides[group.key] ?? group.defaultExpanded;

  const toggleGroupExpanded = (group: DistillQueueGroup): void => {
    const expanded = isGroupExpanded(group);
    setGroupExpandedOverrides((previous) => ({ ...previous, [group.key]: !expanded }));
    if (expanded) {
      setGroupVisibleLimits((previous) => {
        if (!(group.key in previous)) return previous;
        const next = { ...previous };
        delete next[group.key];
        return next;
      });
    }
    if (menuOpenTaskId) closeTaskMenu(false);
  };

  const renderTaskRow = (task: DistillTask): ReactElement => {
    const summary = buildQuickTaskSummary(task);
    const thumbs = thumbsByTask[task.id] ?? [];
    const displayTitle = cleanTaskDisplayTitle(task.title);
    const isRunningAsr = runningOfflineIds.has(task.id);
    const isPipelineBusy = runningPipelineTaskIds.has(task.id);
    const pendingAudio = Math.max(0, task.pendingAudioChunks ?? 0);
    const failedAudio = Math.max(0, task.failedAudioChunks ?? 0);
    const activelyPreparing = task.status === 'preparing' || task.status === 'queued';
    const pausedInterrupted = isPausedInterruptedTask(task);
    const audioNeedsAsr =
      !activelyPreparing &&
      !pausedInterrupted &&
      (pendingAudio > 0 || failedAudio > 0 || summary.needsAsrAction === true);
    const asrIdleLabel =
      failedAudio > 0
        ? `重试转写 (${pendingAudio + failedAudio}段)`
        : pendingAudio > 0
          ? `立即转写 (${pendingAudio}段)`
          : '立即转写';
    const failedWithoutMaterial = isFailedTaskWithoutMaterial(task);
    const primaryKind: 'asr' | 'copy' | 'inspect' | 'error' | 'open' = failedWithoutMaterial
      ? task.kind === 'web_distill' && onOpenCourse && task.sourceUrl
        ? 'open'
        : 'error'
      : audioNeedsAsr && onRunOfflineAsr
        ? 'asr'
        : task.status === 'ready_for_agent'
          ? 'copy'
          : 'inspect';
    const metaParts = [...(summary.metaParts ?? [])];
    const titleActionHint = describeTaskTitleAction({
      status: task.status,
      failedWithoutMaterial,
      canOpenWorkbench: task.kind === 'web_distill' && Boolean(onOpenCourse && task.sourceUrl),
      canInspect: Boolean(onInspectTask && !failedWithoutMaterial),
      canRunAsr: Boolean(audioNeedsAsr && onRunOfflineAsr),
      pausedInterrupted: isPausedInterruptedTask(task)
    });
    if (
      task.kind === 'local_video' &&
      (task.videoStorage === 'vault-move' || task.videoStorage === 'vault-copy') &&
      metaParts.length > 0
    ) {
      metaParts.splice(1, 0, 'Vault 托管');
    }
    const isMenuOpen = menuOpenTaskId === task.id;
    const isArchived = Boolean(task.archivedAt);
    const isSelected = selectedTaskIds.has(task.id);
    const extraThumbs = Math.max(0, (task.frameCount || 0) - thumbs.length);
    const pendingAudioLabel = Math.max(0, task.pendingAudioChunks ?? 0);
    const pausedProgressLabel = pausedInterrupted
      ? pendingAudioLabel > 0
        ? `已中断，已保留 ${task.frameCount ?? 0} 帧 · ${pendingAudioLabel} 段音频待转写，可继续蒸馏或直接结束备料`
        : `已中断，已保留 ${task.frameCount ?? 0} 帧，可继续蒸馏或直接结束备料`
      : null;
    return (
      <li
        key={task.id}
        className={`task-row is-${task.status}${selectionMode ? ' is-selecting' : ''}${isSelected ? ' is-selected' : ''}${isArchived ? ' is-archived' : ''}`}
        data-task-id={task.id}
        onClickCapture={
          selectionMode
            ? (event) => {
                const target = event.target as Element | null;
                if (
                  target &&
                  typeof target.closest === 'function' &&
                  target.closest('.task-select-box')
                ) {
                  return;
                }
                event.preventDefault();
                event.stopPropagation();
                toggleTaskSelection(task.id);
              }
            : undefined
        }
      >
        {selectionMode ? (
          <button
            type="button"
            role="checkbox"
            aria-checked={isSelected}
            aria-label={`${isSelected ? '取消选择' : '选择'} ${displayTitle}`}
            className={`task-select-box${isSelected ? ' is-checked' : ''}`}
            onClick={(event) => {
              event.stopPropagation();
              toggleTaskSelection(task.id);
            }}
            data-testid="task-select-box"
          >
            <svg
              viewBox="0 0 16 16"
              width="12"
              height="12"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="m3.4 8.2 3 3 6.2-6.5" />
            </svg>
          </button>
        ) : null}
        <div className="task-row-main">
          <div className="task-row-head">
            <div className="task-title-group">
              <h3 className="task-title">
                <button
                  type="button"
                  className="task-title-link"
                  title={`${displayTitle} — ${titleActionHint}`}
                  aria-label={`${displayTitle}（${titleActionHint}）`}
                  onClick={() =>
                    failedWithoutMaterial
                      ? setTechDetailTaskId(task.id)
                      : void openTaskInspector(task.id)
                  }
                >
                  {displayTitle}
                </button>
              </h3>
              <span
                className={`task-status-badge is-${pausedInterrupted ? 'paused' : task.status}`}
                data-testid="task-status-badge"
              >
                {taskStatusBadgeLabel(task)}
              </span>
              {isArchived ? (
                <span className="task-archived-badge" data-testid="task-archived-badge">
                  已归档
                </span>
              ) : null}
            </div>
            <div className="task-head-actions">
              {primaryKind === 'error' || primaryKind === 'open' ? (
                <button
                  className="paper-button primary compact fixed-size-btn task-primary-btn"
                  type="button"
                  onClick={() =>
                    primaryKind === 'open'
                      ? void runOpenInWorkbench(task)
                      : setTechDetailTaskId(task.id)
                  }
                >
                  <span>{primaryKind === 'open' ? '在学习台打开' : '查看详情'}</span>
                </button>
              ) : primaryKind === 'asr' ? (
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
              <div
                className="task-overflow"
                ref={(element) => {
                  if (element) menuWrapRefs.current.set(task.id, element);
                  else menuWrapRefs.current.delete(task.id);
                }}
              >
                <button
                  ref={(element) => {
                    if (element) menuBtnRefs.current.set(task.id, element);
                    else menuBtnRefs.current.delete(task.id);
                  }}
                  type="button"
                  className={`icon-button task-overflow-btn${isMenuOpen ? ' is-open' : ''}`}
                  aria-label={`更多操作 ${displayTitle}`}
                  aria-haspopup="menu"
                  aria-expanded={isMenuOpen}
                  onClick={() => {
                    if (menuOpenTaskId === task.id) {
                      closeTaskMenu(false);
                    } else {
                      setMenuPlacement(computeTaskMenuPlacement(task.id));
                      setMenuOpenTaskId(task.id);
                    }
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                      event.preventDefault();
                      if (menuOpenTaskId !== task.id) {
                        setMenuPlacement(computeTaskMenuPlacement(task.id));
                        setMenuOpenTaskId(task.id);
                      }
                      const direction = event.key === 'ArrowDown' ? 'first' : 'last';
                      setTimeout(() => focusTaskMenuItem(task.id, direction), 0);
                    }
                  }}
                  data-testid="task-overflow-btn"
                >
                  <MoreIcon size={15} />
                </button>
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
                  className={`progress-fill${pausedInterrupted ? ' is-paused' : ''}`}
                  style={{ width: `${Math.min(100, Math.max(4, task.progress))}%` }}
                />
              </div>
              <span className="mono">
                {pausedProgressLabel || task.progressLabel || `${task.progress}%`}
              </span>
            </div>
          ) : null}

          {thumbs.length > 0 ? (
            <div
              className="task-thumb-strip"
              data-testid="task-thumb-strip"
              onClick={(event) => {
                if (event.target === event.currentTarget) void openTaskInspector(task.id);
              }}
            >
              {thumbs.map((thumb) => (
                <button
                  key={thumb.cardId}
                  type="button"
                  className="task-thumb-tile"
                  onClick={() => void openTaskInspector(task.id)}
                  title={`${thumb.anchorLabel ? `${thumb.anchorLabel} · ` : ''}${thumb.sourceLabel}（点击打开素材详情）`}
                >
                  <img
                    src={withTaskThumbWidth(thumb.imageUrl)}
                    alt={thumb.anchorLabel || '画面缩略图'}
                    loading="lazy"
                    decoding="async"
                    width={360}
                    height={203}
                    draggable={false}
                    onError={(event) => {
                      const image = event.currentTarget;
                      if (image.dataset.fallbackApplied === '1' || !thumb.imageUrl) return;
                      image.dataset.fallbackApplied = '1';
                      image.src = thumb.imageUrl;
                    }}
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
        </div>
      </li>
    );
  };

  const renderTaskMenu = (task: DistillTask): ReactElement | null => {
    if (menuOpenTaskId !== task.id) return null;
    const summary = buildQuickTaskSummary(task);
    const displayTitle = cleanTaskDisplayTitle(task.title);
    const failedWithoutMaterial = isFailedTaskWithoutMaterial(task);
    const isRunningDraft = runningAiDraftIds.has(task.id);
    const isPipelineBusy = runningPipelineTaskIds.has(task.id);
    const isReadingDraft = openingDraftTaskId === task.id;
    const pausedInterrupted = isPausedInterruptedTask(task);
    const finishingThisTask = finishingPreparationIds.has(task.id);
    return (
      <div
        ref={(element) => {
          if (element) menuPanelRefs.current.set(task.id, element);
          else menuPanelRefs.current.delete(task.id);
        }}
        className={`task-overflow-menu is-open${menuPlacement?.placement === 'top' ? ' is-flipped-up' : ''}`}
        style={
          menuPlacement
            ? {
                position: 'fixed',
                top: menuPlacement.top,
                bottom: menuPlacement.bottom,
                left: menuPlacement.left,
                right: 'auto',
                width: menuPlacement.width,
                minWidth: menuPlacement.width,
                maxHeight: menuPlacement.maxHeight,
                overflowY: 'auto',
                zIndex: 1100
              }
            : undefined
        }
        role="menu"
        aria-label={`${displayTitle} 更多操作`}
        aria-hidden={false}
        data-testid="task-overflow-menu"
      >
        {failedWithoutMaterial && task.kind === 'web_distill' && task.sourceUrl ? (
          <button
            type="button"
            role="menuitem"
            className="task-overflow-item"
            onClick={() => {
              setMenuOpenTaskId(null);
              void onStartWebDistill(buildRetryDownloadInput(task, state?.settingsSummary))
                .then((result) =>
                  onToast(
                    result.ok ? 'success' : 'error',
                    result.ok ? '已重新开始蒸馏' : result.error || '重新蒸馏失败'
                  )
                )
                .catch((error: unknown) =>
                  onToast('error', error instanceof Error ? error.message : String(error))
                );
            }}
          >
            重新蒸馏
          </button>
        ) : null}
        {pausedInterrupted && task.sourceUrl && onOpenCourse ? (
          <button
            type="button"
            role="menuitem"
            className="task-overflow-item"
            disabled={finishingThisTask || Boolean(distillTransition)}
            aria-busy={finishingThisTask}
            onClick={(event) => {
              event.stopPropagation();
              void runResumeDistill(task);
            }}
            data-testid="menu-resume-distill"
          >
            <PlayIcon size={14} />
            <span>继续蒸馏</span>
          </button>
        ) : null}
        {pausedInterrupted && onFinishPreparation ? (
          <button
            type="button"
            role="menuitem"
            className="task-overflow-item"
            disabled={finishingThisTask}
            aria-busy={finishingThisTask}
            onClick={(event) => {
              event.stopPropagation();
              void handleFinishPreparation(task.id);
            }}
            data-testid="menu-finish-preparation"
          >
            <CheckIcon size={14} />
            <span>{finishingThisTask ? '正在结束备料…' : '结束备料（提交转写）'}</span>
          </button>
        ) : null}
        {failedWithoutMaterial ? (
          <button
            type="button"
            role="menuitem"
            className="task-overflow-item"
            onClick={() => {
              setMenuOpenTaskId(null);
              setTechDetailTaskId(task.id);
            }}
          >
            查看错误详情
          </button>
        ) : onInspectTask ? (
          <button
            type="button"
            role="menuitem"
            className="task-overflow-item"
            data-testid="menu-inspect-task"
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
              <span>{desktopShortcutLabels().revealShow}</span>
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
                <span>在外部浏览器打开</span>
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
                <span>在学习台打开</span>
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
            <span>{completingTaskId === task.id ? '核对笔记…' : '标为已完成'}</span>
          </button>
        ) : null}
        <button
          type="button"
          role="menuitem"
          className="task-overflow-item"
          onClick={() => openAssignModal([task.id], menuBtnRefs.current.get(task.id) ?? null)}
          data-testid="menu-assign-project"
        >
          <FolderOpenIcon size={14} />
          <span>归入项目…</span>
        </button>
        {task.archivedAt ? (
          <button
            type="button"
            role="menuitem"
            className="task-overflow-item"
            disabled={archivingBusy}
            onClick={() => {
              setMenuOpenTaskId(null);
              setMenuPlacement(null);
              void runSetArchived([task.id], false);
            }}
            data-testid="menu-restore-task"
          >
            <ArchiveIcon size={14} />
            <span>从归档还原</span>
          </button>
        ) : (
          <button
            type="button"
            role="menuitem"
            className="task-overflow-item"
            disabled={archivingBusy}
            onClick={() => {
              setMenuOpenTaskId(null);
              setMenuPlacement(null);
              void runSetArchived([task.id], true);
            }}
            data-testid="menu-archive-task"
          >
            <ArchiveIcon size={14} />
            <span>归档</span>
          </button>
        )}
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
            closeTaskMenu(false);
            setMenuOpenTaskId(null);
            deleteTriggerRef.current =
              menuBtnRefs.current.get(task.id) ??
              menuWrapRefs.current.get(task.id)?.querySelector('button') ??
              null;
            setConfirmDeleteTaskId(task.id);
          }}
          data-testid="menu-remove-task"
        >
          <TrashIcon size={14} />
          <span>移除任务</span>
        </button>
      </div>
    );
  };

  return (
    <section
      className={`page-module distill-module is-${surfaceMode}`}
      aria-label="蒸馏池任务队列"
      data-testid="tasks-module"
      data-active-view="queue"
      ref={queueSectionRef}
      onScroll={(event) => {
        queueScrollTopRef.current = event.currentTarget.scrollTop;
      }}
    >
      <header className="page-header">
        <div>
          <h1 className="page-title">蒸馏池</h1>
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
              aria-label="独立窗口打开蒸馏池页"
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
            <div className="queue-view-toggle" role="group" aria-label="任务队列视图">
              <button
                type="button"
                className={`queue-view-btn${queueViewMode === 'grouped' ? ' is-active' : ''}`}
                aria-pressed={queueViewMode === 'grouped'}
                onClick={() => setQueueViewMode('grouped')}
                data-testid="queue-view-grouped"
              >
                分组视图
              </button>
              <button
                type="button"
                className={`queue-view-btn${queueViewMode === 'timeline' ? ' is-active' : ''}`}
                aria-pressed={queueViewMode === 'timeline'}
                onClick={() => setQueueViewMode('timeline')}
                data-testid="queue-view-timeline"
              >
                时间列表
              </button>
            </div>
            <button
              type="button"
              className={`queue-select-toggle${selectionMode ? ' is-active' : ''}`}
              aria-pressed={selectionMode}
              onClick={() => {
                if (selectionMode) exitSelectionMode();
                else enterSelectionMode();
              }}
              title={selectionMode ? '退出多选' : '多选任务以批量归入项目或归档'}
              data-testid="queue-multi-select-toggle"
            >
              <SelectBoxIcon size={13} />
              <span>多选</span>
            </button>
          </div>
          <div className="queue-head-tools">
            <div className="queue-search">
              <span className="queue-search-icon" aria-hidden="true">
                <SearchIcon size={13} />
              </span>
              <input
                type="search"
                className="queue-search-input"
                value={queueSearchInput}
                onChange={(event) => setQueueSearchInput(event.target.value)}
                placeholder="搜索标题或来源"
                aria-label="搜索任务标题或来源"
                data-testid="distill-queue-search"
              />
              {queueSearchInput ? (
                <button
                  type="button"
                  className="queue-search-clear"
                  aria-label="清除搜索"
                  title="清除搜索"
                  onClick={() => {
                    setQueueSearchInput('');
                    setQueueSearchQuery('');
                  }}
                >
                  <CloseIcon size={11} />
                </button>
              ) : null}
            </div>
            <div className="pill-tabs" role="tablist" aria-label="按任务状态筛选">
              {(
                [
                  ['all', `全部 (${activeTasks.length})`],
                  ['ready_for_agent', `待蒸馏 (${bucketCount('ready_for_agent')})`],
                  ['preparing', `进行中 (${bucketCount('preparing')})`],
                  ['distilled', `已完成 (${bucketCount('distilled')})`],
                  ['failed', `失败 (${bucketCount('failed')})`],
                  ['cancelled', `已取消 (${bucketCount('cancelled')})`]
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
              {archivedTasks.length > 0 || filterStatus === 'archived' ? (
                <button
                  type="button"
                  role="tab"
                  aria-selected={filterStatus === 'archived'}
                  className={`pill-tab pill-tab-archived${filterStatus === 'archived' ? ' is-active' : ''}`}
                  onClick={() => setFilterStatus('archived')}
                  data-testid="pill-tab-archived"
                >
                  已归档 ({archivedTasks.length})
                </button>
              ) : null}
            </div>
          </div>
        </div>

        <PrepareBatchSummary
          batches={prepareBatches}
          defaultExpandedIds={defaultExpandedBatchIds}
          busyBatchId={busyPrepareBatchId}
          busyItemId={busyPrepareItemId}
          onPause={handlePausePrepareBatch}
          onResume={handleResumePrepareBatch}
          onCancel={handleCancelPrepareBatch}
          onRetryItem={handleRetryPrepareItem}
          onDismissBatch={handleDismissPrepareBatch}
          onOpenTask={(taskId) => {
            void openTaskInspector(taskId);
          }}
          onOpenItemSource={handleOpenPrepareItemSource}
        />

        {visibleTaskCount === 0 ? (
          <div className="queue-empty">
            {tasks.length === 0 ? (
              '暂无任务。观看时点顶栏「后台蒸馏」自动入池，或点击右上角「提交本地视频」。'
            ) : filterStatus === 'archived' ? (
              searchActive ? (
                <>
                  没有匹配「{queueSearchQuery}」的已归档任务。
                  <button
                    type="button"
                    className="queue-empty-clear"
                    onClick={() => {
                      setQueueSearchInput('');
                      setQueueSearchQuery('');
                    }}
                  >
                    清除搜索
                  </button>
                </>
              ) : (
                '暂无已归档任务。'
              )
            ) : searchActive ? (
              <>
                没有匹配「{queueSearchQuery}」的任务。
                <button
                  type="button"
                  className="queue-empty-clear"
                  onClick={() => {
                    setQueueSearchInput('');
                    setQueueSearchQuery('');
                  }}
                >
                  清除搜索
                </button>
              </>
            ) : activeTasks.length === 0 && archivedTasks.length > 0 ? (
              '活跃队列为空，已归档任务可在「已归档」查看。'
            ) : (
              '当前筛选下暂无任务。'
            )}
          </div>
        ) : queueViewMode === 'grouped' ? (
          <div className="task-groups" data-testid="distill-task-groups">
            {queueGroups.map((group, groupIndex) => {
              const expanded = isGroupExpanded(group);
              const page = paginateDistillGroupTasks(group.tasks, groupVisibleLimits[group.key]);
              const bodyId = `distill-task-group-${groupIndex}`;
              return (
                <section
                  key={group.key}
                  className={`task-group is-${group.kind}${expanded ? ' is-expanded' : ''}`}
                  data-testid="task-group"
                  data-group-kind={group.kind}
                  data-group-key={group.key}
                >
                  <button
                    type="button"
                    className="task-group-head"
                    aria-expanded={expanded}
                    aria-controls={bodyId}
                    aria-label={`${group.label}，已完成 ${group.completedCount} 条，共 ${group.totalCount} 条`}
                    title={`${group.label} · 已完成 ${group.completedCount}/${group.totalCount}`}
                    onClick={() => toggleGroupExpanded(group)}
                    data-testid="task-group-toggle"
                  >
                    <span
                      className={`task-group-chevron${expanded ? ' is-expanded' : ''}`}
                      aria-hidden="true"
                    >
                      <svg
                        viewBox="0 0 16 16"
                        width="13"
                        height="13"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M6 3.5 10.5 8 6 12.5" />
                      </svg>
                    </span>
                    <span className="task-group-name" title={group.label}>
                      {group.label}
                    </span>
                    <span
                      className="task-group-count"
                      title={`已完成 ${group.completedCount} 条 / 共 ${group.totalCount} 条`}
                    >
                      {group.completedCount}/{group.totalCount}
                    </span>
                  </button>
                  {expanded ? (
                    <div className="task-group-body" id={bodyId}>
                      <ul className="task-list" data-testid="distill-task-list">
                        {page.visibleTasks.map((task) => renderTaskRow(task))}
                      </ul>
                      {page.hiddenCount > 0 ? (
                        <button
                          type="button"
                          className="task-group-expand"
                          onClick={() =>
                            setGroupVisibleLimits((previous) => ({
                              ...previous,
                              [group.key]: expandDistillGroupLimit(
                                previous[group.key],
                                group.totalCount
                              )
                            }))
                          }
                          data-testid="task-group-expand"
                        >
                          展开其余 {page.hiddenCount} 条
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </section>
              );
            })}
          </div>
        ) : (
          <div className="task-timeline" data-testid="distill-timeline">
            <ul className="task-list" data-testid="distill-task-list">
              {timelineTasks.slice(0, timelineVisibleLimit).map((task) => renderTaskRow(task))}
            </ul>
            {timelineTasks.length > timelineVisibleLimit ? (
              <button
                type="button"
                className="task-timeline-expand"
                onClick={() =>
                  setTimelineVisibleLimit((previous) =>
                    expandDistillGroupLimit(previous, timelineTasks.length)
                  )
                }
                data-testid="task-timeline-expand"
              >
                展开其余 {timelineTasks.length - timelineVisibleLimit} 条
              </button>
            ) : null}
          </div>
        )}

        {openMenuTask ? renderTaskMenu(openMenuTask) : null}
      </div>

      {selectionMode && typeof document !== 'undefined' && document.body
        ? createPortal(
            <div
              className="distill-bulk-bar"
              role="toolbar"
              aria-label="批量整理任务"
              data-testid="distill-bulk-bar"
            >
              <span className="distill-bulk-count" data-testid="bulk-selected-count">
                已选 {selectedTaskIds.size} 条
              </span>
              <span className="distill-bulk-divider" aria-hidden="true" />
              <button
                type="button"
                className="distill-bulk-action distill-bulk-prepare"
                disabled={selectedPreparableTasks.length === 0 || preparingBatch}
                onClick={() => void runBatchPrepareEnqueue()}
                title={
                  selectedPreparableTasks.length === 0
                    ? '所选任务中没有可备料项（已排除已完成/已归档）'
                    : `将 ${selectedPreparableTasks.length} 项加入后台备料队列`
                }
                data-testid="bulk-prepare-queue"
              >
                <span className="distill-bulk-fixed-label">
                  <span className={preparingBatch ? 'is-hidden' : undefined}>
                    后台备料 ({selectedPreparableTasks.length})
                  </span>
                  <span
                    className={preparingBatch ? undefined : 'is-hidden'}
                    aria-hidden={!preparingBatch}
                  >
                    入队中…
                  </span>
                </span>
              </button>
              <span className="distill-bulk-divider" aria-hidden="true" />
              <button
                type="button"
                className="distill-bulk-action"
                disabled={selectedTaskIds.size === 0 || assignBusy}
                onClick={() => openAssignModal([...selectedTaskIds])}
                data-testid="bulk-assign-project"
              >
                归入项目
              </button>
              <span className="distill-bulk-divider" aria-hidden="true" />
              {archiveActionIsRestore ? (
                <button
                  type="button"
                  className="distill-bulk-action"
                  disabled={selectedTaskIds.size === 0 || archivingBusy}
                  onClick={() => void runSetArchived([...selectedTaskIds], false)}
                  data-testid="bulk-restore-task"
                >
                  还原
                </button>
              ) : (
                <button
                  type="button"
                  className="distill-bulk-action"
                  disabled={selectedTaskIds.size === 0 || archivingBusy}
                  onClick={() => void runSetArchived([...selectedTaskIds], true)}
                  data-testid="bulk-archive-task"
                >
                  归档
                </button>
              )}
              <span className="distill-bulk-divider" aria-hidden="true" />
              <button
                type="button"
                className="distill-bulk-action is-quiet"
                onClick={exitSelectionMode}
                data-testid="bulk-exit-select"
              >
                退出多选
              </button>
            </div>,
            document.body
          )
        : null}

      {assignModalTaskIds ? (
        <DistillModalOverlay
          label="归入项目"
          testId="assign-project-modal"
          cardClassName="distill-modal-compact assign-project-modal"
          returnFocusRef={assignTriggerRef}
          onClose={closeAssignModal}
        >
          <div className="drawer-head">
            <div className="ingest-head">
              <FolderOpenIcon size={15} />
              <h2>归入项目</h2>
            </div>
            <button
              type="button"
              className="icon-button"
              aria-label="关闭归入项目"
              disabled={assignBusy}
              onClick={closeAssignModal}
            >
              <CloseIcon size={13} />
            </button>
          </div>
          <p className="ingest-desc">
            为已选 {assignModalTaskIds.length} 条任务选择案头项目，或输入名称现场新建并归入。
          </p>
          <div className="assign-project-list" role="listbox" aria-label="选择已有项目">
            {deskProjects.length > 0 ? (
              deskProjects.map((project) => (
                <button
                  key={project.id}
                  type="button"
                  role="option"
                  aria-selected={false}
                  className="assign-project-item"
                  disabled={assignBusy}
                  onClick={() => void runAssignProject({ projectId: project.id })}
                  data-testid="assign-project-option"
                  data-project-id={project.id}
                >
                  <span className="assign-project-dot" aria-hidden="true" />
                  <span className="assign-project-name">{project.name}</span>
                  <span className="assign-project-enter">归入</span>
                </button>
              ))
            ) : (
              <p className="assign-project-empty">暂无已有项目，可在下方输入名称新建。</p>
            )}
          </div>
          <form
            className="assign-project-new"
            onSubmit={(event) => {
              event.preventDefault();
              const name = assignNewProjectName.trim();
              if (!name || assignBusy) return;
              void runAssignProject({ projectId: null, newProjectName: name });
            }}
          >
            <input
              className="paper-input"
              type="text"
              value={assignNewProjectName}
              onChange={(event) => setAssignNewProjectName(event.target.value)}
              placeholder="输入新项目名称"
              aria-label="新项目名称"
              maxLength={120}
              disabled={assignBusy}
              data-testid="assign-project-new-name"
            />
            <button
              type="submit"
              className="paper-button compact primary fixed-size-btn assign-project-create-btn"
              disabled={assignBusy || !assignNewProjectName.trim()}
              data-testid="assign-project-create"
            >
              <FixedButtonLabels
                active={assignBusy}
                idle={<span>新建并归入</span>}
                busy={<span>归入中…</span>}
              />
            </button>
          </form>
          <div className="assign-project-footer">
            <button
              type="button"
              className="ghost-button compact"
              disabled={assignBusy}
              onClick={() => void runAssignProject({ projectId: null })}
              data-testid="assign-project-remove"
            >
              移出项目分组
            </button>
            <button
              type="button"
              className="ghost-button compact"
              disabled={assignBusy}
              onClick={closeAssignModal}
            >
              取消
            </button>
          </div>
        </DistillModalOverlay>
      ) : null}

      {confirmDeleteTaskId ? (
        <DistillModalOverlay
          label="确认移除任务"
          testId="task-delete-confirm"
          cardClassName="distill-modal-compact"
          returnFocusRef={deleteTriggerRef}
          onClose={() => {
            if (!deletingTaskId) setConfirmDeleteTaskId(null);
          }}
        >
          <div className="drawer-head">
            <h2>确认移除任务</h2>
            <button
              type="button"
              className="icon-button"
              aria-label="关闭移除确认"
              disabled={Boolean(deletingTaskId)}
              onClick={() => setConfirmDeleteTaskId(null)}
            >
              <CloseIcon size={14} />
            </button>
          </div>
          <p
            className="task-delete-confirm-title"
            title={cleanTaskDisplayTitle(
              tasks.find((t) => t.id === confirmDeleteTaskId)?.title || ''
            )}
          >
            {cleanTaskDisplayTitle(tasks.find((t) => t.id === confirmDeleteTaskId)?.title || '')}
          </p>
          <p className="task-delete-confirm-copy">
            仅移除任务记录，不删除原视频或 Vault 托管视频。
          </p>
          <div className="card-actions">
            <button
              className="paper-button compact danger"
              type="button"
              disabled={deletingTaskId === confirmDeleteTaskId}
              onClick={() => {
                const targetId = confirmDeleteTaskId;
                if (!targetId) return;
                setConfirmDeleteTaskId(null);
                setDeletingTaskId(targetId);
                void onDeleteTask(targetId).finally(() => setDeletingTaskId(null));
              }}
              data-testid="confirm-remove-task"
            >
              {deletingTaskId === confirmDeleteTaskId ? '移除中…' : '确认移除'}
            </button>
            <button
              className="ghost-button compact"
              type="button"
              disabled={Boolean(deletingTaskId)}
              onClick={() => setConfirmDeleteTaskId(null)}
              data-testid="cancel-remove-task"
            >
              取消
            </button>
          </div>
        </DistillModalOverlay>
      ) : null}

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
                。移动模式会在确认托管成功后，把原位置文件安全移入系统{desktopSystemLabels().trash}
                （不会直接永久删除）。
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
                  onChange={(e) => {
                    setWebDetectMode(e.target.value as 'scene' | 'hybrid' | 'interval');
                    webDetectModeTouchedRef.current = true;
                  }}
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
                    onChange={(e) => {
                      setWebSensitivity(e.target.value as 'low' | 'medium' | 'high');
                      webSensitivityTouchedRef.current = true;
                    }}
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
                  min={1}
                  max={120}
                  step="any"
                  value={webInterval}
                  disabled={submittingWeb}
                  onChange={(e) => {
                    setWebInterval(Number(e.target.value) || DEFAULT_DISTILL_INTERVAL_SECONDS);
                    webIntervalTouchedRef.current = true;
                  }}
                  onBlur={() => {
                    if (webIntervalTouchedRef.current) {
                      setWebInterval((value) => clampDistillIntervalSeconds(value));
                    }
                  }}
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
                    resumeRequestRef.current = null;
                    void onStopWebDistill();
                  } else {
                    const overrides = webFormSubmissionOverrides({
                      profile: state?.settingsSummary?.contentProfile,
                      settingsUseAdvanced,
                      defaultDetectionMode: settingsDefaultDetectionMode,
                      defaultSensitivity: settingsDefaultSensitivity,
                      defaultIntervalSeconds: settingsDefaultIntervalSeconds,
                      detectionModeTouched: webDetectModeTouchedRef.current,
                      sensitivityTouched: webSensitivityTouchedRef.current,
                      intervalTouched: webIntervalTouchedRef.current,
                      detectionMode: webDetectMode,
                      sensitivity: webSensitivity,
                      intervalSeconds: webInterval
                    });
                    void onStartWebDistill({
                      mode: 'auto_capture',
                      contentProfile: state?.settingsSummary?.contentProfile,
                      ...(overrides.contentUseAdvanced !== undefined
                        ? { contentUseAdvanced: overrides.contentUseAdvanced }
                        : {}),
                      ...(overrides.detectionMode
                        ? { detectionMode: overrides.detectionMode }
                        : {}),
                      ...(overrides.sensitivity ? { sensitivity: overrides.sensitivity } : {}),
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
                      ...(overrides.intervalSeconds !== undefined
                        ? { intervalSeconds: overrides.intervalSeconds }
                        : {})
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
            {techDetailTask.error || techDetailSummary.technicalDetail || '暂无技术明细'}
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
