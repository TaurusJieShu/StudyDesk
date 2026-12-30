import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type RefObject
} from 'react';
import {
  formatCoverageClock,
  type GapBackfillStartResult,
  type TaskCoverageReport
} from '../../../../shared/backfill';
import type {
  AgentCheckResult,
  AgentInfo,
  AiDraftResult,
  AppState,
  CardDeleteOptions,
  CardDeleteResult,
  CardSeekInput,
  CourseOpenPositionRequest,
  CourseOpenResult,
  DistillTaskActionResult,
  EndpointTestDraft,
  EndpointTestKind,
  EnsureVideoGitignoreResult,
  KbReindexResult,
  KbSearchResult,
  KbStatus,
  LessonNoteActionResult,
  LessonNoteRecord,
  LessonNoteSyncRefsPayload,
  NotesExportPayload,
  NotesExportResponse,
  OpenModuleWindowResult,
  PairingTokenInfo,
  PickLocalVideoResult,
  PlaybackState,
  PlaybackTickPayload,
  PromoteManualSessionInput,
  PublishAiDraftInput,
  PublicStudyDeskSettings,
  RelinkLocalVideoResult,
  SaveLessonNoteInput,
  SaveLessonNoteToVaultInput,
  SettingsUpdateResult,
  SnapshotPayload,
  StartWebDistillInput,
  SubmitLocalVideoInput,
  TaskAssignProjectInput,
  TaskAssignProjectResult,
  TaskOpenWebSourceInput,
  TaskOpenWebSourceResult,
  TaskRelinkLocalVideoInput,
  TaskSetArchivedInput,
  TaskSetArchivedResult,
  TaskVideoActionInput,
  TaskVideoActionResult,
  TestEndpointResult,
  ToastPayload,
  UpdateDistillTaskInput,
  UpdateSettingsInput,
  VaultNoteReadResult,
  VaultNoteRevealResult,
  ViewportBounds,
  WebOpCommand,
  WebOpResult,
  ZoomAdjustRequest,
  ZoomAdjustResult
} from '../../../../shared/ipc';
import type { ModuleId, OptionalModuleId } from '../../../../shared/modules';
import type { OrganizeResult } from '../../../../shared/organize';
import type {
  BatchDeleteTaskFramesResult,
  DeleteTaskFrameResult,
  TaskFrameThumb,
  TaskMaterialSnapshot
} from '../../../../shared/taskInspector';
import { sanitizeUserErrorSummary } from '../../../../shared/sanitizeError';
import { matchesShortcutEvent } from '../../../../shared/shortcutRegistry';
import type { MediaIdentity } from '../../../../shared/mediaIdentity';
import { desktopShortcutLabels } from '../../../../shared/shortcutLabels';
import { getEffectiveShortcuts, setShortcutOverrides } from '../shortcuts/effectiveShortcuts';
import { canonicalizeLessonUrl, normalizeCourseUrl } from '../../../../shared/url';
import { CourseBoundsDeduper, type CourseBoundsEnvelope } from './courseBoundsDeduper';
import { publishPlaybackTick, syncPlaybackClockFromState } from './playbackClockStore';
import type { FlashcardsClientApi } from '../../ui/FlashcardsReviewDrawer';
import {
  cardsReducer,
  initialCardsState,
  normalizeCardsPayload,
  rejectionErrorMessage,
  type CardsUiState
} from '../cards/cardsReducer';
import {
  collectRecoveryRefSyncPayloadsResult,
  recoveryRefsForFrameDelete
} from './recoveryRefSync';
import type { DraftRecoveryOptions } from '../../ui/lessonNoteSaveQueue';
import type { ToastItem } from '../../ui/ToastStack';

export async function updateHiddenModuleIntent(
  moduleId: OptionalModuleId,
  hidden: boolean,
  base: OptionalModuleId[],
  getSettings: () => Promise<PublicStudyDeskSettings | null>,
  updateSettings: (input: UpdateSettingsInput) => Promise<SettingsUpdateResult>
): Promise<SettingsUpdateResult> {
  const submit = (snapshot: OptionalModuleId[]) =>
    updateSettings({
      expectedBase: { plugins: { hiddenModules: snapshot } },
      plugins: {
        hiddenModules: hidden
          ? Array.from(new Set([...snapshot, moduleId]))
          : snapshot.filter((id) => id !== moduleId)
      }
    });
  const result = await submit(base);
  if (!result.ok && result.conflicts?.some((item) => item.path === 'plugins.hiddenModules')) {
    const latest = await getSettings();
    if (latest) return submit(latest.plugins?.hiddenModules ?? []);
  }
  return result;
}

/**
 * Audit #07 P1-09: decide the frame-delete preflight from a real recovery scan.
 * A storage read failure is an explicit refusal (never an empty-refs success).
 */
export function buildTaskFrameDeleteRequestOptions(
  cardId: string,
  options?: DraftRecoveryOptions
):
  | {
      ok: true;
      options: {
        activeNoteRefs: Array<{ cardId: string; lessonLabel: string }>;
        recoveryRefsOk: true;
      };
    }
  | { ok: false; error: string } {
  const scan = recoveryRefsForFrameDelete(cardId, options);
  if (!scan.ok) return { ok: false, error: scan.error };
  return {
    ok: true,
    options: { activeNoteRefs: scan.refs, recoveryRefsOk: true }
  };
}

/**
 * Batch frame-delete preflight: scans localStorage draft recovery ONCE for the
 * entire batch, then attaches the union of matching recovery refs plus the
 * explicit `recoveryRefsOk: true` proof for main-process fail-closed guards.
 */
export function buildBatchTaskFrameDeleteRequestOptions(
  cardIds: readonly string[],
  options?: DraftRecoveryOptions
):
  | { ok: true; options: { activeNoteRefs: Array<{ cardId: string; lessonLabel: string }>; recoveryRefsOk: true } }
  | { ok: false; error: string } {
  const targetIds = new Set(cardIds);
  const collected = collectRecoveryRefSyncPayloadsResult(options);
  if (!collected.ok) return { ok: false, error: collected.error };
  const merged = new Map<string, { cardId: string; lessonLabel: string }>();
  for (const payload of collected.payloads) {
    for (const ref of payload.refs) {
      if (!targetIds.has(ref.cardId)) continue;
      merged.set(`${ref.cardId}::${ref.lessonLabel}`, {
        cardId: ref.cardId,
        lessonLabel: ref.lessonLabel
      });
    }
  }
  return {
    ok: true,
    options: { activeNoteRefs: [...merged.values()], recoveryRefsOk: true }
  };
}

/**
 * C01: replaces `playback.currentTime` on the cached AppState object in-place so
 * event-time readers (timestamp insertion, audio ring offsets, background
 * distill metadata) always see the latest tick WITHOUT triggering a React
 * re-render of `useStudyDesk`'s owner (WorkbenchPage).
 */
export function applyPlaybackTickToAppState(
  state: AppState | null,
  tick: PlaybackTickPayload
): AppState | null {
  if (!state) return state;
  const prev = state.playback;
  const media: MediaIdentity | null | undefined = prev.media
    ? { ...prev.media, paused: tick.paused, ended: tick.ended }
    : prev.media;
  const nextPlayback: PlaybackState = {
    ...prev,
    currentTime: tick.currentTime,
    duration: tick.duration,
    paused: tick.paused,
    ended: tick.ended,
    seeking: tick.seeking,
    playbackRate: tick.playbackRate,
    ...(media !== undefined ? { media } : {}),
    ...(tick.mediaKey ? { mediaKey: tick.mediaKey } : {})
  };
  state.playback = nextPlayback;
  return state;
}

/**
 * Live playback clock reader for event handlers (timestamp insert / inline image
 * anchor) and audio gating. Reads the latest ref so callers never need root re-renders.
 */
export function useLivePlaybackState(state: AppState | null): {
  playbackRef: RefObject<PlaybackState | null>;
  getCurrentPlayback: () => PlaybackState | null;
} {
  const playbackRef = useRef<PlaybackState | null>(state?.playback ?? null);
  useLayoutEffect(() => {
    playbackRef.current = state?.playback ?? null;
  }, [state?.playback]);
  // Update synchronously on every render too so immediate callbacks read latest.
  playbackRef.current = state?.playback ?? null;
  const getCurrentPlayback = useCallback(() => playbackRef.current, []);
  return { playbackRef, getCurrentPlayback };
}

export const VAULT_SWITCH_BLOCK_MESSAGE = '笔记尚未保存，请结束输入或解决保存冲突后再切换模块';

export interface CourseOpenFlowDeps {
  standalone: boolean;
  getActiveModule(): ModuleId;
  flushVault(): Promise<boolean>;
  /** Synchronously makes the visible course workbench module active. */
  showWorkbench(): boolean;
  openCourseAt(request: CourseOpenPositionRequest): Promise<CourseOpenResult>;
  notify(tone: 'info' | 'success' | 'error', text: string): void;
}

export interface CourseOpenFlow {
  open(url: string, seekSeconds?: number | null): Promise<CourseOpenResult>;
}

/**
 * Legacy boolean compatibility for callers that only distinguish "handled or
 * not". A requested seek that ends as `openedOnly` is deliberately false so
 * callers never report positioning as success.
 */
export function isLegacyCourseOpenHandled(result: CourseOpenResult): boolean {
  if (result.status === 'located') return true;
  if (result.status === 'openedOnly') {
    return result.seconds === null || result.seconds === undefined;
  }
  if (result.status === 'superseded') return true;
  return false;
}

/**
 * Renderer-side gate for opening a lesson in the main workbench:
 * 1. validate the HTTP(S) target and timestamp before any side effect,
 * 2. await any Vault save flush and stop on conflict,
 * 3. visibly activate the workbench module,
 * 4. delegate to the trusted main-process jump controller,
 * 5. suppress stale completion notifications after a newer request starts.
 */
export function createCourseOpenFlow(deps: CourseOpenFlowDeps): CourseOpenFlow {
  let latestSequence = 0;

  const superseded = (
    url: string,
    seconds: number | null,
    error = '已被更新的页面跳转请求取代'
  ): CourseOpenResult => ({
    ok: false,
    status: 'superseded',
    url,
    seconds,
    error
  });

  return {
    async open(rawUrl: string, seekSeconds?: number | null): Promise<CourseOpenResult> {
      const sequence = ++latestSequence;
      const trimmedUrl = typeof rawUrl === 'string' ? rawUrl.trim() : '';
      const normalizedUrl = normalizeCourseUrl(trimmedUrl);
      if (!normalizedUrl || !/^https?:\/\//i.test(normalizedUrl)) {
        const result: CourseOpenResult = {
          ok: false,
          status: 'blocked',
          error: /^file:/i.test(trimmedUrl)
            ? '仅支持 http(s) 网页来源定位，已拒绝本地文件地址'
            : '请输入有效的 http(s) 网页来源地址'
        };
        deps.notify('error', result.error ?? '无法打开网页');
        return result;
      }

      let seconds: number | null = null;
      if (seekSeconds !== undefined && seekSeconds !== null) {
        if (typeof seekSeconds !== 'number' || !Number.isFinite(seekSeconds) || seekSeconds < 0) {
          const result: CourseOpenResult = {
            ok: false,
            status: 'blocked',
            error: '无效的定位时刻',
            url: normalizedUrl
          };
          deps.notify('error', result.error ?? '无效的定位时刻');
          return result;
        }
        seconds = seekSeconds;
      }

      if (deps.standalone) {
        const result: CourseOpenResult = {
          ok: false,
          status: 'blocked',
          error: '独立窗口暂不支持切回主窗定位，请使用“打开原网页”或复制带时刻引用',
          url: normalizedUrl,
          seconds
        };
        deps.notify('error', result.error ?? '独立窗口暂不支持定位');
        return result;
      }

      if (deps.getActiveModule() === 'vault') {
        let flushed = false;
        try {
          flushed = await deps.flushVault();
        } catch {
          flushed = false;
        }
        if (sequence !== latestSequence) {
          return superseded(normalizedUrl, seconds);
        }
        if (!flushed) {
          const result: CourseOpenResult = {
            ok: false,
            status: 'blocked',
            error: VAULT_SWITCH_BLOCK_MESSAGE,
            url: normalizedUrl,
            seconds
          };
          deps.notify('error', result.error ?? VAULT_SWITCH_BLOCK_MESSAGE);
          return result;
        }
      }

      if (sequence !== latestSequence) {
        return superseded(normalizedUrl, seconds);
      }

      if (!deps.showWorkbench()) {
        const result: CourseOpenResult = {
          ok: false,
          status: 'unavailable',
          error: '媒体页模块当前不可用',
          url: normalizedUrl,
          seconds
        };
        deps.notify('error', result.error ?? '媒体页模块当前不可用');
        return result;
      }

      let result: CourseOpenResult;
      try {
        result = await deps.openCourseAt({
          url: normalizedUrl,
          ...(seconds !== null ? { seconds } : {})
        });
      } catch (error) {
        if (sequence !== latestSequence) {
          return superseded(normalizedUrl, seconds);
        }
        result = {
          ok: false,
          status: 'unavailable',
          error: error instanceof Error ? error.message : String(error),
          url: normalizedUrl,
          seconds
        };
        deps.notify('error', result.error ?? '无法打开网页');
        return result;
      }

      if (sequence !== latestSequence) {
        return superseded(normalizedUrl, seconds);
      }

      if (result.status === 'located') {
        deps.notify(
          'success',
          seconds !== null ? `已打开网页并定位到 ${formatCoverageClock(seconds)}` : '已打开网页'
        );
      } else if (result.status === 'openedOnly') {
        if (seconds !== null) {
          const detail = result.error?.trim();
          const actualSeconds =
            typeof result.actualSeconds === 'number' && Number.isFinite(result.actualSeconds)
              ? result.actualSeconds
              : null;
          if (actualSeconds !== null) {
            deps.notify(
              'info',
              `已打开网页，未能定位到 ${formatCoverageClock(seconds)}，实际停在 ${formatCoverageClock(actualSeconds)}${detail ? `（${detail}）` : ''}`
            );
          } else {
            deps.notify(
              'info',
              detail
                ? `已打开网页，但未能定位到 ${formatCoverageClock(seconds)}（${detail}）`
                : `已打开网页，但未能定位到 ${formatCoverageClock(seconds)}`
            );
          }
        } else {
          deps.notify('success', '已打开网页');
        }
      } else if (result.status === 'superseded') {
        deps.notify('info', '页面导航或请求已变化，本次跳转已取消');
      }
      // Blocked/unavailable responses from main already surface a toast there.
      return result;
    }
  };
}

export interface NotesFocusRequest {
  cardId: string;
  nonce: number;
  autoInsertNote?: boolean;
  courseUrl?: string;
  anchor?: string;
}

export interface PendingNoteInsertEntry {
  cardId: string;
  lessonKey: string;
  nonce: number;
  courseUrl?: string;
  anchor?: string;
}

/**
 * Enqueue a deterministic auto-insert request in the persistent workbench
 * controller, deduplicated by `(lessonKey, cardId)` while preserving arrival order.
 */
export function enqueuePendingNoteInsert(
  queue: ReadonlyArray<PendingNoteInsertEntry>,
  entry: PendingNoteInsertEntry
): PendingNoteInsertEntry[] {
  if (!entry.cardId) return queue as PendingNoteInsertEntry[];
  if (queue.some((item) => item.lessonKey === entry.lessonKey && item.cardId === entry.cardId)) {
    return queue as PendingNoteInsertEntry[];
  }
  return [...queue, entry];
}

/**
 * Consume a pending auto-insert request by `{ lessonKey, cardId }` (or bare
 * `cardId`). Entries belonging to other lessons are preserved untouched.
 */
export function consumePendingNoteInsertEntry(
  queue: ReadonlyArray<PendingNoteInsertEntry>,
  target: string | { lessonKey?: string; cardId: string }
): PendingNoteInsertEntry[] {
  const cardId = typeof target === 'string' ? target : target.cardId;
  const lessonKey = typeof target === 'string' ? undefined : target.lessonKey;
  let changed = false;
  const next = queue.filter((item) => {
    const match =
      item.cardId === cardId && (lessonKey === undefined || item.lessonKey === lessonKey);
    if (match) changed = true;
    return !match;
  });
  return changed ? next : (queue as PendingNoteInsertEntry[]);
}

export interface StudyDeskController {
  state: AppState | null;
  playbackRef: RefObject<PlaybackState | null>;
  getCurrentPlayback: () => PlaybackState | null;
  cardsState: CardsUiState;
  toasts: ToastItem[];
  focusRequest: NotesFocusRequest | null;
  pendingNoteInserts: PendingNoteInsertEntry[];
  consumePendingNoteInsert: (target: string | { lessonKey?: string; cardId: string }) => void;
  urlEditorOpen: boolean;
  distillTransition: 'starting' | 'stopping' | null;
  setUrlEditorOpen: (open: boolean) => void;
  startSelection: () => void;
  captureVideoFrame: () => Promise<boolean>;
  requestAudioGrab: () => Promise<boolean>;
  setDraft: (cardId: string, value: string) => void;
  clearDraft: (cardId: string) => void;
  saveNote: (cardId: string, note: string) => void;
  deleteCard: (cardId: string, options?: CardDeleteOptions) => Promise<CardDeleteResult>;
  selectDay: (day: string) => Promise<void>;
  organizeCard: (cardId: string) => Promise<OrganizeResult>;
  setCurrent: (cardId: string) => void;
  toggleExpanded: (cardId: string) => void;
  seek: (target: CardSeekInput) => void;
  openCourse: (url: string) => Promise<boolean>;
  openCourseAt: (request: CourseOpenPositionRequest) => Promise<CourseOpenResult>;
  reloadCourse: () => void;
  setCourseBounds: (bounds: ViewportBounds) => void;
  runWebOp: (command: WebOpCommand) => Promise<WebOpResult>;
  exportNotes: (payload: NotesExportPayload) => Promise<NotesExportResponse>;
  copyText: (text: string) => Promise<boolean>;
  revealPath: (targetPath: string) => void;
  revealVaultNote: (relPath: string) => Promise<VaultNoteRevealResult>;
  pushToast: (tone: 'info' | 'success' | 'error', text: string) => void;
  getAgentInfo: () => Promise<AgentInfo>;
  checkAgent: () => Promise<AgentCheckResult>;
  pickLocalVideo: () => Promise<PickLocalVideoResult>;
  submitLocalVideo: (input: SubmitLocalVideoInput) => Promise<DistillTaskActionResult>;
  startWebDistill: (input: StartWebDistillInput) => Promise<DistillTaskActionResult>;
  stopWebDistill: () => Promise<{ ok: boolean; stoppedTaskId: string | null }>;
  promoteManualSession: (input: PromoteManualSessionInput) => Promise<DistillTaskActionResult>;
  updateTask: (input: UpdateDistillTaskInput) => Promise<DistillTaskActionResult>;
  deleteTask: (taskId: string) => Promise<boolean>;
  assignTasksProject: (input: TaskAssignProjectInput) => Promise<TaskAssignProjectResult>;
  setTasksArchived: (input: TaskSetArchivedInput) => Promise<TaskSetArchivedResult>;
  deleteAnnotation: (id: string) => Promise<boolean>;
  openModuleWindow: (moduleId: ModuleId) => Promise<OpenModuleWindowResult>;
  revealChromeExtension: () => void;
  adjustZoom: (request: ZoomAdjustRequest) => Promise<ZoomAdjustResult>;
  readVaultNote: (relPath: string) => Promise<VaultNoteReadResult>;
  getSettings: () => Promise<PublicStudyDeskSettings | null>;
  updateSettings: (input: UpdateSettingsInput) => Promise<SettingsUpdateResult>;
  testEndpoint: (kind: EndpointTestKind, draft?: EndpointTestDraft) => Promise<TestEndpointResult>;
  getLessonNote: (courseUrl: string) => Promise<LessonNoteRecord | null>;
  saveLessonNote: (input: SaveLessonNoteInput) => Promise<LessonNoteActionResult>;
  syncLessonNoteRefs: (payload: LessonNoteSyncRefsPayload) => Promise<boolean>;
  listLessonNotes: (day?: string) => Promise<LessonNoteRecord[]>;
  saveLessonNoteToVault: (input: SaveLessonNoteToVaultInput) => Promise<LessonNoteActionResult>;
  getKbStatus: () => Promise<KbStatus | null>;
  reindexKb: () => Promise<KbReindexResult | null>;
  searchKb: (query: string, limit?: number) => Promise<KbSearchResult>;
  runOfflineAsr: (taskId: string) => Promise<DistillTaskActionResult>;
  finishPreparation: (taskId: string) => Promise<DistillTaskActionResult>;
  generateAiDraft: (taskId: string) => Promise<AiDraftResult>;
  readAiDraft: (taskId: string) => Promise<AiDraftResult>;
  publishAiDraft: (input: PublishAiDraftInput) => Promise<AiDraftResult>;
  inspectTask: (taskId: string) => Promise<TaskMaterialSnapshot>;
  fetchTaskThumbs: (
    taskIds: string[],
    maxPerTask?: number
  ) => Promise<Record<string, TaskFrameThumb[]>>;
  deleteTaskFrame: (taskId: string, cardId: string) => Promise<DeleteTaskFrameResult>;
  deleteTaskFrames: (
    taskId: string,
    cardIds: string[]
  ) => Promise<BatchDeleteTaskFramesResult>;
  getTaskCoverage: (taskId: string) => Promise<TaskCoverageReport | null>;
  startTaskBackfill: (input: {
    taskId: string;
    gapStartSeconds: number;
    gapEndSeconds: number;
  }) => Promise<GapBackfillStartResult>;
  videoActionOnTask: (input: TaskVideoActionInput) => Promise<TaskVideoActionResult>;
  relinkTaskLocalVideo: (input: TaskRelinkLocalVideoInput) => Promise<RelinkLocalVideoResult>;
  openTaskWebSource: (input: TaskOpenWebSourceInput) => Promise<TaskOpenWebSourceResult>;
  ensureVideoGitignore: () => Promise<EnsureVideoGitignoreResult>;
  getPairingToken: () => Promise<PairingTokenInfo>;
  rotatePairingToken: () => Promise<PairingTokenInfo>;
  retryCardTranscribe: (cardId: string) => Promise<void>;
  flashcardsApi?: FlashcardsClientApi;
}

/** Optional extension fields returned by Lane 1's offline ASR action result. */
export interface OfflineAsrResultExtension {
  processedChunks?: number;
  succeededChunks?: number;
  failedChunks?: number;
  newSegments?: number;
  usedProvider?: string;
  usedProviderLabel?: string;
  message?: string;
}

export interface OfflineAsrToastDecision {
  tone: 'info' | 'success' | 'error';
  text: string;
}

function messageIncludesChunkStats(text: string): boolean {
  return /(处理\s*\d+\s*段|成功\s*\d+\s*段|失败\s*\d+\s*段)/.test(text);
}

function sanitizeToastErrorText(raw: string): string {
  return sanitizeUserErrorSummary(raw, 400);
}

/**
 * Honest offline ASR toast mapping (#251 / Astra R1/R3 P2-2):
 * - Never claims success when the run failed, processed zero chunks, or left failed chunks behind.
 * - Preserves actual engine label, chunk/segment counts, and ONE sanitized concise error summary
 *   without exposing raw local paths/secrets or duplicating counts already present in `res.message`.
 */
export function buildOfflineAsrToast(res: DistillTaskActionResult): OfflineAsrToastDecision {
  const ext = res as DistillTaskActionResult & OfflineAsrResultExtension;
  const processed =
    typeof ext.processedChunks === 'number' && Number.isFinite(ext.processedChunks)
      ? ext.processedChunks
      : undefined;
  const failed =
    typeof ext.failedChunks === 'number' && Number.isFinite(ext.failedChunks)
      ? Math.max(0, ext.failedChunks)
      : 0;
  const succeeded =
    typeof ext.succeededChunks === 'number' && Number.isFinite(ext.succeededChunks)
      ? Math.max(0, ext.succeededChunks)
      : Math.max(0, (processed ?? 0) - failed);
  const newSegments =
    typeof ext.newSegments === 'number' && Number.isFinite(ext.newSegments) ? ext.newSegments : 0;
  const message = sanitizeToastErrorText(ext.message?.trim() || '');
  const errorText = sanitizeToastErrorText(ext.error?.trim() || '');
  const providerLabel = ext.usedProviderLabel?.trim() || ext.usedProvider?.trim() || '';

  if (!res.ok) {
    if (message) {
      let text = message;
      const missingParts: string[] = [];
      if (providerLabel && !text.includes(providerLabel)) {
        missingParts.push(`引擎：${providerLabel}`);
      }
      if (processed !== undefined && processed > 0 && !messageIncludesChunkStats(text)) {
        missingParts.push(`处理 ${processed} 段，成功 ${succeeded} 段，失败 ${failed} 段`);
      }
      if (newSegments > 0 && !/\d+\s*句/.test(text)) {
        missingParts.push(`新增 ${newSegments} 句`);
      }
      if (errorText && !text.includes(errorText)) {
        missingParts.push(errorText);
      }
      if (missingParts.length > 0) {
        text = `${text.replace(/[。.]$/, '')}（${missingParts.join('；')}）`;
      }
      return { tone: 'error', text };
    }
    if (processed !== undefined && processed > 0) {
      const engineClause = providerLabel ? `（${providerLabel}）` : '';
      const segClause = newSegments > 0 ? `，新增 ${newSegments} 句` : '';
      const errClause = errorText ? `：${errorText}` : '';
      return {
        tone: 'error',
        text: `离线转写失败${engineClause}：处理 ${processed} 段，成功 ${succeeded} 段，失败 ${failed} 段${segClause}${errClause}`
      };
    }
    if (providerLabel && errorText && !errorText.includes(providerLabel)) {
      return { tone: 'error', text: `${providerLabel}：${errorText}` };
    }
    return { tone: 'error', text: errorText || '未能完成语音转写' };
  }

  if (processed === 0) {
    return { tone: 'info', text: message || '未发现需要转写的音频段' };
  }

  if (processed !== undefined && processed > 0) {
    const label = providerLabel || '当前 ASR 引擎';
    if (failed > 0) {
      const detail = `处理 ${processed} 段，成功 ${succeeded} 段，失败 ${failed} 段`;
      if (message) {
        let text = message;
        const missingParts: string[] = [];
        if (providerLabel && !text.includes(providerLabel)) {
          missingParts.push(providerLabel);
        }
        if (!messageIncludesChunkStats(text)) {
          missingParts.push(detail);
        }
        if (newSegments > 0 && !/\d+\s*句/.test(text)) {
          missingParts.push(`新增 ${newSegments} 句原话`);
        }
        if (errorText && !text.includes(errorText)) {
          missingParts.push(errorText);
        }
        if (missingParts.length > 0) {
          text = `${text.replace(/[。.]$/, '')}（${missingParts.join('；')}）`;
        }
        return { tone: 'info', text };
      }
      const errClause = errorText ? `（${errorText}）` : '';
      return {
        tone: 'info',
        text: `部分转写完成（${label}）：${detail}，新增 ${newSegments} 句原话${errClause}`
      };
    }
    if (message) {
      let text = message;
      const missingParts: string[] = [];
      if (providerLabel && !text.includes(providerLabel)) missingParts.push(providerLabel);
      if (!messageIncludesChunkStats(text)) missingParts.push(`处理 ${processed} 段`);
      if (missingParts.length > 0) {
        text = `${text.replace(/[。.]$/, '')}（${missingParts.join('；')}）`;
      }
      return { tone: 'success', text };
    }
    return {
      tone: 'success',
      text: `已完成转写（${label}）：处理 ${processed} 段，新增 ${newSegments} 句原话`
    };
  }

  // Legacy backend without chunk counters: keep compatibility while preferring its message.
  return {
    tone: 'success',
    text: message || '已完成离线批量 ASR 转写，任务已就绪'
  };
}

export function useStudyDesk(options?: { courseShortcutsEnabled?: boolean }): StudyDeskController {
  const courseShortcutsEnabled = options?.courseShortcutsEnabled ?? true;
  const shortcutsEnabledRef = useRef(courseShortcutsEnabled);
  shortcutsEnabledRef.current = courseShortcutsEnabled;
  const [state, setState] = useState<AppState | null>(null);
  const stateRef = useRef<AppState | null>(null);
  const playbackRef = useRef<PlaybackState | null>(null);
  const getCurrentPlayback = useCallback(() => playbackRef.current, []);
  const courseBoundsDeduperRef = useRef<CourseBoundsDeduper | null>(null);
  if (!courseBoundsDeduperRef.current) {
    courseBoundsDeduperRef.current = new CourseBoundsDeduper();
  }
  const [cardsState, dispatch] = useReducer(cardsReducer, initialCardsState);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [focusRequest, setFocusRequest] = useState<NotesFocusRequest | null>(null);
  const [pendingNoteInserts, setPendingNoteInserts] = useState<PendingNoteInsertEntry[]>([]);
  const focusSeqRef = useRef(0);
  const [urlEditorOpen, setUrlEditorOpen] = useState(false);
  const [distillTransition, setDistillTransition] = useState<'starting' | 'stopping' | null>(null);
  const distillTransitionRef = useRef<'starting' | 'stopping' | null>(null);
  const toastSeq = useRef(0);
  const toastTimers = useRef<number[]>([]);
  const currentCardRef = useRef<string | null>(null);
  currentCardRef.current = cardsState.currentCardId;

  const pushToast = useCallback((tone: ToastPayload['tone'], text: string) => {
    toastSeq.current += 1;
    const id = toastSeq.current;
    setToasts((previous) => [...previous.slice(-2), { id, tone, text }]);
    const timer = window.setTimeout(() => {
      setToasts((previous) => previous.filter((toast) => toast.id !== id));
    }, 4500);
    toastTimers.current.push(timer);
  }, []);

  useEffect(() => {
    const timers = toastTimers.current;
    return () => {
      timers.forEach((timer) => window.clearTimeout(timer));
    };
  }, []);

  const applySnapshot = useCallback((snapshot: SnapshotPayload) => {
    stateRef.current = snapshot.state;
    playbackRef.current = snapshot.state?.playback ?? null;
    syncPlaybackClockFromState(snapshot.state?.playback);
    setState(snapshot.state);
    setShortcutOverrides(snapshot.state?.settingsSummary?.shortcuts);
    dispatch({
      type: 'cards/loaded',
      payload: {
        day: snapshot.state.selectedDay || snapshot.state.day,
        cards: snapshot.cards,
        currentCardId: snapshot.state.currentCardId
      }
    });
  }, []);

  useEffect(() => {
    const api = window.studydesk;
    if (!api) return;
    let alive = true;
    void api.getSnapshot().then((snapshot) => {
      if (alive) applySnapshot(snapshot);
    });
    const unsubscribers = [
      api.onState((next) => {
        stateRef.current = next;
        playbackRef.current = next?.playback ?? null;
        syncPlaybackClockFromState(next?.playback);
        setState((prev) => (prev === next ? prev : next));
        setShortcutOverrides(next?.settingsSummary?.shortcuts);
        if (next.currentCardId && next.currentCardId !== currentCardRef.current) {
          dispatch({ type: 'cards/setCurrent', cardId: next.currentCardId });
        }
      }),
      api.onPlaybackTick?.((tick) => {
        publishPlaybackTick(tick);
        const current = stateRef.current;
        if (!current) return;
        const updated = applyPlaybackTickToAppState(current, tick);
        stateRef.current = updated;
        playbackRef.current = updated?.playback ?? null;
      }) ?? (() => undefined),
      api.onCards((payload) => dispatch({ type: 'cards/loaded', payload })),
      api.onFocusNote((payload) => {
        focusSeqRef.current += 1;
        const nonce = Date.now() * 1000 + focusSeqRef.current;
        setFocusRequest({
          cardId: payload.cardId,
          nonce,
          ...(payload.courseUrl !== undefined ? { courseUrl: payload.courseUrl } : {}),
          ...(payload.anchor !== undefined ? { anchor: payload.anchor } : {})
        });
        if (payload.autoInsertNote === true && payload.cardId) {
          const lessonKey =
            canonicalizeLessonUrl(payload.courseUrl ?? '') ||
            canonicalizeLessonUrl(stateRef.current?.course.url ?? '');
          setPendingNoteInserts((prev) =>
            enqueuePendingNoteInsert(prev, {
              cardId: payload.cardId,
              lessonKey,
              nonce,
              ...(payload.courseUrl !== undefined ? { courseUrl: payload.courseUrl } : {}),
              ...(payload.anchor !== undefined ? { anchor: payload.anchor } : {})
            })
          );
        }
      }),
      api.onToast((toast) => pushToast(toast.tone, toast.text)),
      api.onOpenUrlEditor(() => setUrlEditorOpen(true))
    ];
    return () => {
      alive = false;
      unsubscribers.forEach((unsubscribe) => unsubscribe());
    };
  }, [applySnapshot, pushToast]);

  // Audit #06 P1-09: crash-recovery citations live only in localStorage until
  // the note is restored. Keep them registered with the main process from the
  // always-mounted workbench layer, even when NotesPanel is never opened
  // (cold start -> home -> tasks), and re-sync when another window edits or
  // removes a recovery entry.
  useEffect(() => {
    const api = window.studydesk;
    if (!api?.syncLessonNoteRefs) return;
    const lastSyncedSeq = new Map<string, number>();
    let disposed = false;
    let lastScanError = '';
    const syncRecoveryRefs = (): void => {
      if (disposed) return;
      const scan = collectRecoveryRefSyncPayloadsResult();
      if (!scan.ok) {
        // Audit #07 P1-09: a storage read failure must never masquerade as an
        // empty recovery list and clear the registry's last-known refs.
        if (scan.error !== lastScanError) {
          lastScanError = scan.error;
          pushToast('error', `${scan.error}，已保留上次引用登记，请重试`);
        }
        return;
      }
      lastScanError = '';
      const payloads = scan.payloads;
      const activeLessons = new Set<string>();
      for (const payload of payloads) {
        activeLessons.add(payload.lessonKey);
        lastSyncedSeq.set(
          payload.lessonKey,
          Math.max(lastSyncedSeq.get(payload.lessonKey) ?? 0, payload.clientSaveSeq)
        );
        void api.syncLessonNoteRefs?.(payload).catch(() => undefined);
      }
      for (const [lessonKey, seq] of [...lastSyncedSeq.entries()]) {
        if (activeLessons.has(lessonKey)) continue;
        lastSyncedSeq.delete(lessonKey);
        // Recovery restored or discarded: release only this lesson's refs at
        // the same fence seq; a newer live edit (higher seq) still wins.
        void api
          .syncLessonNoteRefs?.({ lessonKey, clientSaveSeq: seq, refs: [] })
          .catch(() => undefined);
      }
    };
    syncRecoveryRefs();
    const onStorage = (event: StorageEvent): void => {
      if (event.key === null || event.key.startsWith('studydesk.draftRecovery.')) {
        syncRecoveryRefs();
      }
    };
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') syncRecoveryRefs();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('focus', syncRecoveryRefs);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      disposed = true;
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('focus', syncRecoveryRefs);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [pushToast]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      ) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      const effective = getEffectiveShortcuts();
      if (matchesShortcutEvent(event, effective['workbench.captureFrame']) && shortcutsEnabledRef.current) {
        event.preventDefault();
        void window.studydesk?.startSelection();
      } else if (matchesShortcutEvent(event, effective['workbench.grabAudioTranscript']) && shortcutsEnabledRef.current) {
        event.preventDefault();
        void window.studydesk?.requestAudioGrab();
      } else if (event.key.toLowerCase() === 'e') {
        const currentCardId = currentCardRef.current;
        if (currentCardId) {
          event.preventDefault();
          dispatch({ type: 'cards/toggleExpanded', cardId: currentCardId });
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const startSelection = useCallback(() => {
    void window.studydesk?.startSelection();
  }, []);

  const captureVideoFrame = useCallback(async (): Promise<boolean> => {
    if (!window.studydesk?.captureVideoFrame) return false;
    try {
      const raw: unknown = await window.studydesk.captureVideoFrame();
      return raw === true;
    } catch {
      return false;
    }
  }, []);

  const requestAudioGrab = useCallback(async (): Promise<boolean> => {
    if (!window.studydesk?.requestAudioGrab) return false;
    try {
      const raw: unknown = await window.studydesk.requestAudioGrab();
      // A controlled rejection object is truthy; only an explicit boolean
      // success counts for this non-Result channel.
      return raw === true;
    } catch {
      return false;
    }
  }, []);

  const setDraft = useCallback((cardId: string, value: string) => {
    dispatch({ type: 'cards/draft', cardId, value });
  }, []);

  const clearDraft = useCallback((cardId: string) => {
    dispatch({ type: 'cards/clearDraft', cardId });
  }, []);

  const saveNote = useCallback(
    async (cardId: string, note: string) => {
      const result = await window.studydesk.saveNote(cardId, note);
      if (result.ok) {
        dispatch({ type: 'cards/confirmNote', cardId, note });
      } else {
        pushToast('error', `保存失败：${result.error ?? '未知错误'}`);
      }
    },
    [pushToast]
  );

  const deleteCard = useCallback(
    async (cardId: string, options?: CardDeleteOptions): Promise<CardDeleteResult> => {
      if (!window.studydesk?.deleteCard) return { ok: false, error: '删除接口尚未就绪' };
      const result = await window.studydesk.deleteCard(cardId, options);
      if (result.ok) {
        pushToast(
          'info',
          result.archived ? '已隐藏该摘录（草稿图片引用已保留）' : '已删除该速记卡'
        );
      } else if (!result.requiresConfirm) {
        pushToast('error', `删除失败：${result.error ?? '未知错误'}`);
      }
      return result;
    },
    [pushToast]
  );

  const selectDay = useCallback(
    async (day: string): Promise<void> => {
      if (!window.studydesk?.selectDay) return;
      try {
        const raw: unknown = await window.studydesk.selectDay(day);
        // Audit #06 P1-03: `cards:select-day` is a non-Result channel. A
        // controlled rejection object must never be dispatched as a card list.
        const payload = normalizeCardsPayload(raw);
        if (!payload) {
          pushToast('error', rejectionErrorMessage(raw) ?? '切换学习日期失败');
          return;
        }
        dispatch({ type: 'cards/loaded', payload });
      } catch (error) {
        pushToast('error', error instanceof Error ? error.message : String(error));
      }
    },
    [pushToast]
  );

  const setCurrent = useCallback((cardId: string) => {
    dispatch({ type: 'cards/setCurrent', cardId });
    window.studydesk?.setCurrentCard(cardId);
  }, []);

  const toggleExpanded = useCallback((cardId: string) => {
    dispatch({ type: 'cards/toggleExpanded', cardId });
  }, []);

  const organizeCard = useCallback((cardId: string) => {
    return window.studydesk.organizeCard(cardId);
  }, []);

  const seek = useCallback((target: CardSeekInput) => {
    window.studydesk?.seek(target);
  }, []);

  const openCourse = useCallback((url: string) => {
    return window.studydesk.openCourse(url).then((result) => result.ok);
  }, []);

  const openCourseAt = useCallback(
    async (request: CourseOpenPositionRequest): Promise<CourseOpenResult> => {
      if (!window.studydesk?.openCourse) {
        return { ok: false, status: 'unavailable', error: '课程打开接口尚未就绪' };
      }
      try {
        return await window.studydesk.openCourse(request);
      } catch (error) {
        return {
          ok: false,
          status: 'unavailable',
          error: error instanceof Error ? error.message : String(error)
        };
      }
    },
    []
  );

  const reloadCourse = useCallback(() => {
    window.studydesk?.reloadCourse();
  }, []);

  const setCourseBounds = useCallback((bounds: ViewportBounds) => {
    const deduper = courseBoundsDeduperRef.current!;
    const envelope = bounds as CourseBoundsEnvelope;
    if (!deduper.shouldSend(envelope)) return;
    deduper.markSent(envelope);
    window.studydesk?.setCourseBounds?.(bounds);
  }, []);

  const runWebOp = useCallback(
    async (command: WebOpCommand): Promise<WebOpResult> => {
      if (!window.studydesk?.runWebOp) {
        return { ok: false, error: '当前后端尚未接通网页操作接口' };
      }
      const res = await window.studydesk.runWebOp(command);
      if (res.ok && res.message) {
        pushToast('success', res.message);
      } else if (!res.ok && res.error) {
        pushToast('error', res.error);
      }
      return res;
    },
    [pushToast]
  );

  const exportNotes = useCallback((payload: NotesExportPayload) => {
    return window.studydesk.exportNotes(payload);
  }, []);

  const copyText = useCallback(async (text: string): Promise<boolean> => {
    const raw: unknown = await window.studydesk.copyText(text);
    return raw === true;
  }, []);

  const revealPath = useCallback((targetPath: string) => {
    window.studydesk?.revealPath(targetPath);
  }, []);

  const getAgentInfo = useCallback(() => window.studydesk.getAgentInfo(), []);
  const checkAgent = useCallback(() => window.studydesk.checkAgent(), []);

  const pickLocalVideo = useCallback((): Promise<PickLocalVideoResult> => {
    if (!window.studydesk?.pickLocalVideo) {
      return Promise.resolve({ canceled: true, filePath: null, fileName: null });
    }
    return window.studydesk.pickLocalVideo();
  }, []);

  const submitLocalVideo = useCallback(
    async (input: SubmitLocalVideoInput): Promise<DistillTaskActionResult> => {
      if (!window.studydesk?.submitLocalVideo) {
        return { ok: false, error: '本地视频拆分接口尚未就绪' };
      }
      const res = await window.studydesk.submitLocalVideo(input);
      if (res.ok) pushToast('success', '已提交本地视频拆分，进入待蒸馏任务');
      else if (res.error) pushToast('error', res.error);
      return res;
    },
    [pushToast]
  );

  const startWebDistill = useCallback(
    async (input: StartWebDistillInput): Promise<DistillTaskActionResult> => {
      if (!window.studydesk?.startWebDistill) {
        return { ok: false, error: 'Web 蒸馏接口尚未就绪' };
      }
      const isAuto = input.mode === 'auto_capture';
      if (isAuto) {
        if (distillTransitionRef.current !== null) {
          return { ok: false };
        }
        distillTransitionRef.current = 'starting';
        setDistillTransition('starting');
      }
      try {
        const res = await window.studydesk.startWebDistill(input);
        if (res.ok) {
          pushToast(
            'success',
            input.mode === 'download_url' ? '已提交视频下载蒸馏任务' : '已开启 Web 自动截图蒸馏'
          );
        } else if (res.error) {
          pushToast('error', res.error);
        }
        return res;
      } finally {
        if (isAuto) {
          distillTransitionRef.current = null;
          setDistillTransition(null);
        }
      }
    },
    [pushToast]
  );

  const stopWebDistill = useCallback(async () => {
    if (!window.studydesk?.stopWebDistill) return { ok: true, stoppedTaskId: null };
    if (distillTransitionRef.current !== null) {
      return { ok: true, stoppedTaskId: null };
    }
    distillTransitionRef.current = 'stopping';
    setDistillTransition('stopping');
    try {
      const res = await window.studydesk.stopWebDistill();
      if (res.ok && res.stoppedTaskId) {
        pushToast('info', '已停止后台蒸馏（剩余音频自动在后台完成转写，可直接开始新录制）');
      }
      return res;
    } finally {
      distillTransitionRef.current = null;
      setDistillTransition(null);
    }
  }, [pushToast]);

  const promoteManualSession = useCallback(
    async (input: PromoteManualSessionInput): Promise<DistillTaskActionResult> => {
      if (!window.studydesk?.promoteManualSession) {
        return { ok: false, error: '待蒸馏任务接口尚未就绪' };
      }
      const res = await window.studydesk.promoteManualSession(input);
      if (res.ok) pushToast('success', '当前速记已加入待蒸馏任务，可交由 Agent 蒸馏');
      else if (res.error) pushToast('error', res.error);
      return res;
    },
    [pushToast]
  );

  const updateTask = useCallback((input: UpdateDistillTaskInput) => {
    if (!window.studydesk?.updateTask) {
      return Promise.resolve({ ok: false, error: '任务更新接口尚未就绪' });
    }
    return window.studydesk.updateTask(input);
  }, []);

  const deleteTask = useCallback(
    async (taskId: string): Promise<boolean> => {
      if (!window.studydesk?.deleteTask) return false;
      const res = await window.studydesk.deleteTask(taskId);
      if (res.ok) pushToast('info', '已移除该待蒸馏任务');
      else if (res.error) pushToast('error', res.error);
      return res.ok;
    },
    [pushToast]
  );

  const assignTasksProject = useCallback(
    async (input: TaskAssignProjectInput): Promise<TaskAssignProjectResult> => {
      if (!window.studydesk?.assignTasksProject) {
        return { ok: false, error: '项目归入接口尚未就绪' };
      }
      return window.studydesk.assignTasksProject(input);
    },
    []
  );

  const setTasksArchived = useCallback(
    async (input: TaskSetArchivedInput): Promise<TaskSetArchivedResult> => {
      if (!window.studydesk?.setTasksArchived) {
        return { ok: false, error: '任务归档接口尚未就绪' };
      }
      return window.studydesk.setTasksArchived(input);
    },
    []
  );

  const deleteAnnotation = useCallback(async (id: string): Promise<boolean> => {
    if (!window.studydesk?.deleteAnnotation) return false;
    const res = await window.studydesk.deleteAnnotation(id);
    return res.ok;
  }, []);

  const openModuleWindow = useCallback(
    async (moduleId: ModuleId): Promise<OpenModuleWindowResult> => {
      if (!window.studydesk?.openModuleWindow) {
        return { ok: false, moduleId, detached: false, error: '独立窗口接口尚未就绪' };
      }
      const res = await window.studydesk.openModuleWindow(moduleId);
      if (!res.ok && res.error) pushToast('info', res.error);
      return res;
    },
    [pushToast]
  );

  const revealChromeExtension = useCallback(() => {
    window.studydesk?.revealChromeExtension?.();
  }, []);

  const adjustZoom = useCallback(async (request: ZoomAdjustRequest): Promise<ZoomAdjustResult> => {
    if (!window.studydesk?.adjustZoom) {
      return { uiZoomFactor: 1, courseZoomFactor: 1 };
    }
    return window.studydesk.adjustZoom(request);
  }, []);

  const readVaultNote = useCallback(async (relPath: string): Promise<VaultNoteReadResult> => {
    if (!window.studydesk?.readVaultNote) {
      return { ok: false, relPath, error: '笔记预览接口尚未就绪' };
    }
    return window.studydesk.readVaultNote(relPath);
  }, []);

  const revealVaultNote = useCallback(async (relPath: string): Promise<VaultNoteRevealResult> => {
    if (!window.studydesk?.revealVaultNote) {
      return { ok: false, error: desktopShortcutLabels().revealInterfaceNotReady };
    }
    return window.studydesk.revealVaultNote(relPath);
  }, []);

  const getSettings = useCallback(async (): Promise<PublicStudyDeskSettings | null> => {
    if (!window.studydesk?.getSettings) return null;
    return window.studydesk.getSettings();
  }, []);

  const updateSettings = useCallback(
    async (input: UpdateSettingsInput): Promise<SettingsUpdateResult> => {
      if (!window.studydesk?.updateSettings) {
        return { ok: false, error: '设置保存接口尚未就绪' };
      }
      const res = await window.studydesk.updateSettings(input);
      if (res.settings?.shortcuts) setShortcutOverrides(res.settings.shortcuts);
      else if (res.ok && input.shortcuts) setShortcutOverrides(input.shortcuts);
      return res;
    },
    []
  );

  const testEndpoint = useCallback(
    async (kind: EndpointTestKind, draft?: EndpointTestDraft): Promise<TestEndpointResult> => {
      if (!window.studydesk?.testEndpoint) {
        return { ok: false, kind, error: '连通性测试接口尚未就绪' };
      }
      return window.studydesk.testEndpoint(kind, draft);
    },
    []
  );

  const getLessonNote = useCallback(async (courseUrl: string): Promise<LessonNoteRecord | null> => {
    if (!window.studydesk?.getLessonNote) return null;
    return window.studydesk.getLessonNote(courseUrl);
  }, []);

  const saveLessonNote = useCallback(
    async (input: SaveLessonNoteInput): Promise<LessonNoteActionResult> => {
      if (!window.studydesk?.saveLessonNote) {
        return { ok: false, error: '随堂笔记保存接口尚未就绪' };
      }
      return window.studydesk.saveLessonNote(input);
    },
    []
  );

  const syncLessonNoteRefs = useCallback(
    async (payload: LessonNoteSyncRefsPayload): Promise<boolean> => {
      if (!window.studydesk?.syncLessonNoteRefs) return false;
      const raw: unknown = await window.studydesk.syncLessonNoteRefs(payload);
      // The channel returns a boolean; a controlled rejection object is truthy
      // and must not be reported as success.
      return raw === true;
    },
    []
  );

  const listLessonNotes = useCallback(async (day?: string): Promise<LessonNoteRecord[]> => {
    if (!window.studydesk?.listLessonNotes) return [];
    return window.studydesk.listLessonNotes(day);
  }, []);

  const saveLessonNoteToVault = useCallback(
    async (input: SaveLessonNoteToVaultInput): Promise<LessonNoteActionResult> => {
      if (!window.studydesk?.saveLessonNoteToVault) {
        return { ok: false, error: '存入 Vault 接口尚未就绪' };
      }
      const res = await window.studydesk.saveLessonNoteToVault(input);
      if (res.ok) pushToast('success', `已存入 Vault：${res.relPath ?? '笔记库'}`);
      else if (!res.conflict && res.error) pushToast('error', res.error);
      return res;
    },
    [pushToast]
  );

  const getKbStatus = useCallback(async (): Promise<KbStatus | null> => {
    if (!window.studydesk?.getKbStatus) return null;
    return window.studydesk.getKbStatus();
  }, []);

  const reindexKb = useCallback(async (): Promise<KbReindexResult | null> => {
    if (!window.studydesk?.reindexKb) return null;
    const res = await window.studydesk.reindexKb();
    if (res.ok) {
      pushToast(
        'success',
        `知识库索引已更新（${res.status.chunkCount} 块${res.embeddedNew > 0 ? `，新向量化 ${res.embeddedNew}` : ''}）`
      );
    } else if (res.error) {
      pushToast('error', res.error);
    }
    return res;
  }, [pushToast]);

  const searchKb = useCallback(async (query: string, limit = 8): Promise<KbSearchResult> => {
    if (!window.studydesk?.searchKb) {
      return { ok: false, mode: 'keyword', hits: [], error: '知识库检索接口尚未就绪' };
    }
    return window.studydesk.searchKb(query, limit);
  }, []);

  const runOfflineAsr = useCallback(
    async (taskId: string): Promise<DistillTaskActionResult> => {
      if (!window.studydesk?.runOfflineAsr) {
        const error = '离线 ASR 提交接口尚未就绪';
        pushToast('error', error);
        return { ok: false, error };
      }
      try {
        const res = await window.studydesk.runOfflineAsr(taskId);
        const toast = buildOfflineAsrToast(res);
        pushToast(toast.tone, toast.text);
        return res;
      } catch (error) {
        const message = `未能完成语音转写：${error instanceof Error ? error.message : String(error)}`;
        pushToast('error', message);
        return { ok: false, error: message };
      }
    },
    [pushToast]
  );

  const finishPreparation = useCallback(
    async (taskId: string): Promise<DistillTaskActionResult> => {
      if (!window.studydesk?.finishPreparation) {
        const error = '结束备料接口尚未就绪';
        pushToast('error', error);
        return { ok: false, error };
      }
      try {
        const res = await window.studydesk.finishPreparation(taskId);
        if (res.ok) {
          pushToast('success', res.message || '已结束备料，现有素材已进入待蒸馏');
        } else {
          pushToast('error', res.error || '结束备料失败');
        }
        return res;
      } catch (error) {
        const message = `结束备料失败：${error instanceof Error ? error.message : String(error)}`;
        pushToast('error', message);
        return { ok: false, error: message };
      }
    },
    [pushToast]
  );

  const generateAiDraft = useCallback(
    async (taskId: string): Promise<AiDraftResult> => {
      if (!window.studydesk?.generateAiDraft) {
        return { ok: false, taskId, error: 'AI 预整理接口尚未就绪' };
      }
      const res = await window.studydesk.generateAiDraft(taskId);
      if (res.ok) {
        pushToast(
          'success',
          res.publishedToVault
            ? `已生成 AI 预整理初稿：${res.relPath ?? '笔记库'}`
            : '已生成私有 AI 初稿（未写入 Vault，请审阅确认后再发布）'
        );
      } else if (res.error) {
        pushToast('error', res.error);
      }
      return res;
    },
    [pushToast]
  );

  const readAiDraft = useCallback(async (taskId: string): Promise<AiDraftResult> => {
    if (!window.studydesk?.readAiDraft) {
      return { ok: false, taskId, error: 'AI 草稿读取接口尚未就绪' };
    }
    return window.studydesk.readAiDraft(taskId);
  }, []);

  const publishAiDraft = useCallback(
    async (input: PublishAiDraftInput): Promise<AiDraftResult> => {
      if (!window.studydesk?.publishAiDraft) {
        return { ok: false, taskId: input.taskId, error: 'AI 草稿发布接口尚未就绪' };
      }
      const res = await window.studydesk.publishAiDraft(input);
      if (res.ok) {
        pushToast('success', `已发布 AI 初稿到 Vault：${res.relPath ?? '笔记库'}`);
      } else if (!res.conflict && res.error) {
        pushToast('error', res.error);
      }
      return res;
    },
    [pushToast]
  );

  const inspectTask = useCallback(async (taskId: string): Promise<TaskMaterialSnapshot> => {
    if (!window.studydesk?.tasks?.inspect) {
      return {
        ok: false,
        taskId,
        title: '',
        day: '',
        sourceUrl: '',
        packId: null,
        kind: 'manual_notes',
        status: 'ready_for_agent',
        summary: {
          headline: '素材观察接口尚未就绪',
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
        error: '素材观察接口尚未就绪'
      };
    }
    return window.studydesk.tasks.inspect(taskId);
  }, []);

  const fetchTaskThumbs = useCallback(
    async (taskIds: string[], maxPerTask = 6): Promise<Record<string, TaskFrameThumb[]>> => {
      if (!window.studydesk?.tasks?.frameThumbs || taskIds.length === 0) return {};
      return window.studydesk.tasks.frameThumbs(taskIds, maxPerTask);
    },
    []
  );

  const deleteTaskFrame = useCallback(
    async (taskId: string, cardId: string): Promise<DeleteTaskFrameResult> => {
      if (!window.studydesk?.tasks?.deleteFrame) {
        return { ok: false, taskId, cardId, remainingFrames: 0, error: '删帧接口尚未就绪' };
      }
      const preflight = buildTaskFrameDeleteRequestOptions(cardId);
      if (!preflight.ok) {
        // Audit #07 P1-09: fail closed on single and batch frame deletion when
        // recovery storage cannot be read, and ask the user to retry.
        pushToast('error', `${preflight.error}，已拒绝删除该截图，请重试`);
        return { ok: false, taskId, cardId, remainingFrames: 0, error: preflight.error };
      }
      // Audit #06 P1-09: attach the verified recovery refs and explicit scan
      // status atomically with the delete request.
      return window.studydesk.tasks.deleteFrame(taskId, cardId, preflight.options);
    },
    [pushToast]
  );

  const deleteTaskFrames = useCallback(
    async (taskId: string, cardIds: string[]): Promise<BatchDeleteTaskFramesResult> => {
      const uniqueIds = Array.from(new Set(cardIds.filter((id) => typeof id === 'string' && id)));
      if (uniqueIds.length === 0) {
        return {
          ok: true,
          taskId,
          okCount: 0,
          failCount: 0,
          deletedCardIds: [],
          failedCardIds: [],
          remainingFrames: 0,
          results: []
        };
      }
      if (!window.studydesk?.tasks?.deleteFrames) {
        // Fallback only for legacy bridges without batch IPC.
        if (!window.studydesk?.tasks?.deleteFrame) {
          return {
            ok: false,
            taskId,
            okCount: 0,
            failCount: uniqueIds.length,
            deletedCardIds: [],
            failedCardIds: uniqueIds,
            remainingFrames: 0,
            results: uniqueIds.map((cardId) => ({
              cardId,
              ok: false,
              error: '批量删帧接口尚未就绪'
            })),
            error: '批量删帧接口尚未就绪'
          };
        }
        const results: BatchDeleteTaskFramesResult['results'] = [];
        for (const cardId of uniqueIds) {
          const single = await deleteTaskFrame(taskId, cardId);
          results.push({
            cardId,
            ok: single.ok,
            ...(single.error ? { error: single.error } : {}),
            remainingFrames: single.remainingFrames
          });
        }
        const deletedCardIds = results.filter((item) => item.ok).map((item) => item.cardId);
        const failedCardIds = results.filter((item) => !item.ok).map((item) => item.cardId);
        const lastFailure = results.find((item) => !item.ok);
        return {
          ok: failedCardIds.length === 0,
          taskId,
          okCount: deletedCardIds.length,
          failCount: failedCardIds.length,
          deletedCardIds,
          failedCardIds,
          remainingFrames: results.at(-1)?.remainingFrames ?? 0,
          results,
          ...(lastFailure?.error ? { lastError: lastFailure.error } : {})
        };
      }
      const preflight = buildBatchTaskFrameDeleteRequestOptions(uniqueIds);
      if (!preflight.ok) {
        pushToast('error', `${preflight.error}，已拒绝删除所选截图，请重试`);
        return {
          ok: false,
          taskId,
          okCount: 0,
          failCount: uniqueIds.length,
          deletedCardIds: [],
          failedCardIds: [...uniqueIds],
          remainingFrames: 0,
          results: uniqueIds.map((cardId) => ({ cardId, ok: false, error: preflight.error })),
          lastError: preflight.error,
          error: preflight.error
        };
      }
      return window.studydesk.tasks.deleteFrames(taskId, uniqueIds, preflight.options);
    },
    [deleteTaskFrame, pushToast]
  );

  const getTaskCoverage = useCallback(
    async (taskId: string): Promise<TaskCoverageReport | null> => {
      if (!window.studydesk?.tasks?.getCoverage) return null;
      return window.studydesk.tasks.getCoverage(taskId);
    },
    []
  );

  const startTaskBackfill = useCallback(
    async (input: {
      taskId: string;
      gapStartSeconds: number;
      gapEndSeconds: number;
    }): Promise<GapBackfillStartResult> => {
      if (!window.studydesk?.tasks?.startBackfill) {
        return { ok: false, state: 'failed', error: '缺口补录接口尚未就绪' };
      }
      const res = await window.studydesk.tasks.startBackfill(input);
      if (!res.ok && res.error) pushToast('error', res.error);
      return res;
    },
    [pushToast]
  );

  const videoActionOnTask = useCallback(
    async (input: TaskVideoActionInput): Promise<TaskVideoActionResult> => {
      if (!window.studydesk?.tasks?.videoAction) {
        return { ok: false, missing: false, error: '任务视频操作接口尚未就绪' };
      }
      return window.studydesk.tasks.videoAction(input);
    },
    []
  );

  const relinkTaskLocalVideo = useCallback(
    async (input: TaskRelinkLocalVideoInput): Promise<RelinkLocalVideoResult> => {
      if (!window.studydesk?.tasks?.relinkLocalVideo) {
        return { ok: false, error: '重新定位视频接口尚未就绪' };
      }
      return window.studydesk.tasks.relinkLocalVideo(input);
    },
    []
  );

  const openTaskWebSource = useCallback(
    async (input: TaskOpenWebSourceInput): Promise<TaskOpenWebSourceResult> => {
      if (!window.studydesk?.tasks?.openWebSource) {
        return { ok: false, error: '打开原网页接口尚未就绪' };
      }
      return window.studydesk.tasks.openWebSource(input);
    },
    []
  );

  const ensureVideoGitignore = useCallback(async (): Promise<EnsureVideoGitignoreResult> => {
    if (!window.studydesk?.tasks?.ensureVideoGitignore) {
      return { ok: false, error: '写入 .gitignore 接口尚未就绪' };
    }
    return window.studydesk.tasks.ensureVideoGitignore();
  }, []);

  const getPairingToken = useCallback(async (): Promise<PairingTokenInfo> => {
    if (!window.studydesk?.agent?.getPairingToken) {
      return {
        ok: false,
        receiverUrl: '',
        token: '',
        maskedToken: '',
        configPath: '',
        error: '配对令牌接口尚未就绪'
      };
    }
    return window.studydesk.agent.getPairingToken();
  }, []);

  const rotatePairingToken = useCallback(async (): Promise<PairingTokenInfo> => {
    if (!window.studydesk?.agent?.rotatePairingToken) {
      return {
        ok: false,
        receiverUrl: '',
        token: '',
        maskedToken: '',
        configPath: '',
        error: '令牌轮换接口尚未就绪'
      };
    }
    return window.studydesk.agent.rotatePairingToken();
  }, []);

  const retryCardTranscribe = useCallback(
    async (cardId: string): Promise<void> => {
      if (!window.studydesk?.retryCardTranscribe) return;
      const res = await window.studydesk.retryCardTranscribe(cardId);
      if (res.ok) {
        pushToast('success', `重试转写完成（${res.segments} 句原话）`);
      } else if (res.error) {
        pushToast('error', res.error);
      }
    },
    [pushToast]
  );

  // Memoize flashcardsApi across 500ms AppState broadcasts so FlashcardsReviewDrawer never resets reveal state (V075-F1).
  const hasFlashcardsBridge = Boolean(window.studydesk?.flashcards);
  const flashcardsApi = useMemo<FlashcardsClientApi | undefined>(
    () =>
      hasFlashcardsBridge && window.studydesk?.flashcards
        ? {
            sync: (input) => window.studydesk.flashcards.sync(input),
            summary: () => window.studydesk.flashcards.summary(),
            listDue: (opts) => window.studydesk.flashcards.listDue(opts),
            review: (input) => window.studydesk.flashcards.review(input),
            exportAnkiTsv: (opts) => window.studydesk.flashcards.exportAnkiTsv(opts)
          }
        : undefined,
    [hasFlashcardsBridge]
  );

  const consumePendingNoteInsert = useCallback(
    (target: string | { lessonKey?: string; cardId: string }) => {
      setPendingNoteInserts((prev) => consumePendingNoteInsertEntry(prev, target));
    },
    []
  );

  return {
    state,
    playbackRef,
    getCurrentPlayback,
    cardsState,
    toasts,
    focusRequest,
    pendingNoteInserts,
    consumePendingNoteInsert,
    urlEditorOpen,
    distillTransition,
    setUrlEditorOpen,
    startSelection,
    captureVideoFrame,
    requestAudioGrab,
    setDraft,
    clearDraft,
    saveNote: (cardId, note) => void saveNote(cardId, note),
    deleteCard,
    selectDay,
    organizeCard,
    setCurrent,
    toggleExpanded,
    seek,
    openCourse,
    openCourseAt,
    reloadCourse,
    setCourseBounds,
    runWebOp,
    exportNotes,
    copyText,
    revealPath,
    revealVaultNote,
    pushToast,
    getAgentInfo,
    checkAgent,
    pickLocalVideo,
    submitLocalVideo,
    startWebDistill,
    stopWebDistill,
    promoteManualSession,
    updateTask,
    deleteTask,
    assignTasksProject,
    setTasksArchived,
    deleteAnnotation,
    openModuleWindow,
    revealChromeExtension,
    adjustZoom,
    readVaultNote,
    getSettings,
    updateSettings,
    testEndpoint,
    getLessonNote,
    saveLessonNote,
    syncLessonNoteRefs,
    listLessonNotes,
    saveLessonNoteToVault,
    getKbStatus,
    reindexKb,
    searchKb,
    runOfflineAsr,
    finishPreparation,
    generateAiDraft,
    readAiDraft,
    publishAiDraft,
    inspectTask,
    fetchTaskThumbs,
    deleteTaskFrame,
    deleteTaskFrames,
    getTaskCoverage,
    startTaskBackfill,
    videoActionOnTask,
    relinkTaskLocalVideo,
    openTaskWebSource,
    ensureVideoGitignore,
    getPairingToken,
    rotatePairingToken,
    retryCardTranscribe,
    flashcardsApi
  };
}
