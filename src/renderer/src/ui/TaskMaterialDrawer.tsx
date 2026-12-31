import { desktopShortcutLabels } from '../../../shared/shortcutLabels';
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type ReactElement
} from 'react';
import {
  formatCoverageClock,
  formatCoveragePercent,
  type TaskCoverageReport
} from '../../../shared/backfill';
import type {
  PickLocalVideoResult,
  RelinkLocalVideoResult,
  TaskOpenWebSourceResult,
  TaskVideoActionResult
} from '../../../shared/ipc';
import type { TaskMaterialSnapshot, TaskTranscriptLine } from '../../../shared/taskInspector';
import {
  ArrowLeftIcon,
  CloseIcon,
  FilmIcon,
  FolderOpenIcon,
  MonitorPlayIcon,
  MoreIcon,
  NotesIcon,
  OpenExternalIcon,
  PlayIcon,
  RefreshIcon,
  SlidersIcon,
  SparklesIcon,
  TrashIcon,
  WarningIcon,
  WaveIcon
} from './Icons';
import {
  buildFilteredGalleryFrames,
  formatGalleryRangeLabel,
  nextFrameMarkOpSeq,
  pruneSelectionToVisible,
  reconcileMarkOverrides,
  recordFrameMarkOverrides,
  resolveEffectiveUserFrameValue,
  resolveLightboxState,
  resolveSingleMarkSubmitTarget,
  type FrameMarkMenuState,
  type FrameMarkOverrideEntry,
  type LightboxTarget
} from './frameMarkDisplay';
import { renderPaperMarkdown } from './MarkdownRenderer';
import { StableActionButton } from './StableActionButton';
import { cleanTaskDisplayTitle } from './taskHumanSummary';
import { getTopModalCount, isTopModal, useTopModal } from './topModalStack';

export function selectFrameRange(
  ids: string[],
  previous: Set<string>,
  anchor: number,
  index: number
): Set<string> {
  const start = Math.min(anchor, index);
  const end = Math.max(anchor, index);
  return new Set([...previous, ...ids.slice(start, end + 1)]);
}

/**
 * Card-id based range selection (Astra P2): the anchor follows the frame
 * identity, not its transient window index, so appending/deleting frames or
 * switching tasks can never turn a later Shift-click into a stale range.
 */
export function selectFrameRangeByCardId(
  ids: string[],
  previous: Set<string>,
  anchorCardId: string,
  targetCardId: string
): Set<string> {
  const anchor = ids.indexOf(anchorCardId);
  if (anchor < 0) return new Set(previous);
  const target = ids.indexOf(targetCardId);
  if (target < 0) return new Set(previous);
  return selectFrameRange(ids, previous, anchor, target);
}

export const GALLERY_WINDOW_SIZE = 10;
export const MAX_FRAME_UPLOAD_BYTES = 10 * 1024 * 1024;
export const ALLOWED_FRAME_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export const MATERIAL_LIGHTBOX_MODAL_ID = 'material-lightbox';
export const MATERIAL_OVERFLOW_MENU_ID = 'material-overflow-menu';

export interface FloatingAnchorRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

export interface FloatingPlacement {
  placement: 'bottom' | 'top';
  top: number | 'auto';
  bottom: number | 'auto';
  left: number;
  width: number;
  maxHeight: number;
}

export function isImeKeyEvent(event: {
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean; keyCode?: number } | null;
  defaultPrevented?: boolean;
}): boolean {
  return Boolean(
    event.defaultPrevented ||
    event.isComposing ||
    event.nativeEvent?.isComposing ||
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229
  );
}

export function computeFloatingPlacement(
  anchor: FloatingAnchorRect,
  options: {
    preferredWidth?: number;
    minWidth?: number;
    estimatedHeight?: number;
    viewportWidth?: number;
    viewportHeight?: number;
    clipTop?: number;
    clipBottom?: number;
    margin?: number;
    gap?: number;
  } = {}
): FloatingPlacement {
  const viewportWidth =
    options.viewportWidth ?? (typeof window !== 'undefined' ? window.innerWidth : 1280);
  const viewportHeight =
    options.viewportHeight ?? (typeof window !== 'undefined' ? window.innerHeight : 800);
  const margin = options.margin ?? 8;
  const gap = options.gap ?? 6;
  const lowerBound = Math.max(margin, options.clipTop ?? 0);
  const upperBound = Math.min(viewportHeight - margin, options.clipBottom ?? viewportHeight);
  const width = Math.max(
    options.minWidth ?? 0,
    Math.min(options.preferredWidth ?? anchor.width, viewportWidth - margin * 2)
  );
  const spaceBelow = Math.max(0, upperBound - (anchor.bottom + gap));
  const spaceAbove = Math.max(0, anchor.top - gap - lowerBound);
  const estimated = Math.max(1, options.estimatedHeight ?? 240);
  const placement: 'bottom' | 'top' =
    spaceBelow >= estimated ? 'bottom' : spaceAbove > spaceBelow ? 'top' : 'bottom';
  const maxHeight = Math.max(96, placement === 'bottom' ? spaceBelow : spaceAbove);
  const left = Math.max(margin, Math.min(anchor.right - width, viewportWidth - width - margin));
  const top = placement === 'bottom' ? anchor.bottom + gap : 'auto';
  const bottom = placement === 'top' ? Math.max(margin, viewportHeight - anchor.top + gap) : 'auto';
  return {
    placement,
    top,
    bottom,
    left,
    width,
    maxHeight
  };
}

export function getScrollClippingBounds(element: HTMLElement | null): {
  clipTop: number;
  clipBottom: number;
} {
  const view = typeof window !== 'undefined' ? window : null;
  let clipTop = 0;
  let clipBottom = view?.innerHeight ?? 800;
  let current = element?.parentElement ?? null;
  while (current) {
    if (view && typeof view.getComputedStyle === 'function') {
      const overflowY = view.getComputedStyle(current).overflowY;
      if (
        overflowY === 'auto' ||
        overflowY === 'scroll' ||
        overflowY === 'hidden' ||
        overflowY === 'overlay'
      ) {
        const rect = current.getBoundingClientRect();
        clipTop = Math.max(clipTop, rect.top);
        clipBottom = Math.min(clipBottom, rect.bottom);
      }
    }
    current = current.parentElement;
  }
  return { clipTop, clipBottom };
}

export function isOutsideFloatingLayer(
  target: EventTarget | null,
  root: HTMLElement | null,
  menu: HTMLElement | null
): boolean {
  if (!target || typeof (target as Node).nodeType !== 'number') return true;
  const node = target as Node;
  if (root && typeof root.contains === 'function' && root.contains(node)) return false;
  if (menu && typeof menu.contains === 'function' && menu.contains(node)) return false;
  return true;
}

export interface FloatingDismissHandlers {
  onDismiss: (options: { restoreFocus: boolean }) => void;
  onOutsidePointer?: () => void;
  onEscape?: (event: KeyboardEvent) => boolean;
  onScroll?: () => void;
  isBlockedByTopLayer?: () => boolean;
  closeOnScroll?: boolean;
}

export function bindFloatingDismissListeners(
  win: Window,
  doc: Document,
  root: HTMLElement | null,
  getMenu: () => HTMLElement | null,
  handlers: FloatingDismissHandlers
): () => void {
  const isTopLayerOpen = (): boolean => {
    if (handlers.isBlockedByTopLayer) return handlers.isBlockedByTopLayer();
    const r = isCoveredByExternalModal(root, doc);
    return r;
  };
  const onPointerDown = (event: PointerEvent): void => {
    if (!isOutsideFloatingLayer(event.target, root, getMenu())) return;
    if (isTopLayerOpen()) return;
    handlers.onOutsidePointer?.();
    handlers.onDismiss({ restoreFocus: false });
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (isImeKeyEvent(event)) return;
    if (event.key !== 'Escape') return;
    if (isTopLayerOpen()) return;
    if (handlers.onEscape && handlers.onEscape(event) === false) return;
    event.preventDefault();
    event.stopPropagation();
    if (typeof (event as KeyboardEvent).stopImmediatePropagation === 'function') {
      event.stopImmediatePropagation();
    }
    handlers.onDismiss({ restoreFocus: true });
  };
  const onScrollCapture = (event: Event): void => {
    if (!handlers.closeOnScroll) return;
    const target = event.target as Node | null;
    const menu = getMenu();
    if (target && menu && typeof menu.contains === 'function' && menu.contains(target)) return;
    handlers.onScroll?.();
    handlers.onDismiss({ restoreFocus: false });
  };
  if (typeof win?.addEventListener === 'function') {
    win.addEventListener('pointerdown', onPointerDown, true);
    win.addEventListener('keydown', onKeyDown, true);
  }
  if (typeof doc?.addEventListener === 'function') {
    doc.addEventListener('scroll', onScrollCapture, true);
  }
  return () => {
    if (typeof win?.removeEventListener === 'function') {
      win.removeEventListener('pointerdown', onPointerDown, true);
      win.removeEventListener('keydown', onKeyDown, true);
    }
    if (typeof doc?.removeEventListener === 'function') {
      doc.removeEventListener('scroll', onScrollCapture, true);
    }
  };
}

export function focusElementSafely(element: HTMLElement | null | undefined): void {
  if (!element || typeof element.focus !== 'function') return;
  if ((element as { isConnected?: boolean }).isConnected === false) return;
  try {
    element.focus();
  } catch {
    // Ignore synthetic or detached targets in non-DOM harnesses.
  }
}

export function isCoveredByExternalModal(root: HTMLElement | null, doc: Document | null): boolean {
  if (getTopModalCount() > 0) {
    if (root && typeof root.closest === 'function' && root.closest('[data-top-modal="true"]')) {
      return false;
    }
    return true;
  }
  if (!doc || typeof doc.querySelectorAll !== 'function') return false;
  const dialogs = Array.from(
    doc.querySelectorAll<HTMLElement>(
      '[role="dialog"][aria-modal="true"], [role="alertdialog"], [data-top-modal="true"], [data-sdh-modal-root]'
    )
  );
  return dialogs.some((dialog) => {
    if (root && dialog.contains(root)) return false;
    if (dialog.getAttribute?.('aria-hidden') === 'true') return false;
    if (dialog.style && dialog.style.display === 'none') return false;
    return true;
  });
}

export interface GalleryWindowSlice<T> {
  windowStart: number;
  windowEnd: number;
  maxWindowStart: number;
  visibleFrames: T[];
  rangeLabel: string;
}

export function getMaxWindowStart(totalFrames: number, windowSize = GALLERY_WINDOW_SIZE): number {
  const size = Math.max(1, Math.floor(windowSize));
  const total = Math.max(0, Math.floor(Number.isFinite(totalFrames) ? totalFrames : 0));
  if (total === 0) return 0;
  return Math.floor((total - 1) / size) * size;
}

export function clampWindowStart(
  windowStart: number,
  totalFrames: number,
  windowSize = GALLERY_WINDOW_SIZE
): number {
  const maxStart = getMaxWindowStart(totalFrames, windowSize);
  const raw = Number.isFinite(windowStart) ? Math.floor(windowStart) : 0;
  return Math.max(0, Math.min(maxStart, raw));
}

export function computeGalleryWindow<T>(
  frames: readonly T[],
  requestedStart: number,
  windowSize = GALLERY_WINDOW_SIZE
): GalleryWindowSlice<T> {
  const size = Math.max(1, Math.floor(windowSize));
  const windowStart = clampWindowStart(requestedStart, frames.length, size);
  const visibleFrames = frames.slice(windowStart, windowStart + size);
  const windowEnd = windowStart + visibleFrames.length;
  const rangeLabel =
    visibleFrames.length > 0
      ? `第 ${windowStart + 1}–${windowEnd} 张 / 共 ${frames.length} 张`
      : `共 ${frames.length} 张`;
  return {
    windowStart,
    windowEnd,
    maxWindowStart: getMaxWindowStart(frames.length, size),
    visibleFrames,
    rangeLabel
  };
}

/** Snap an arbitrary global index back to the start of its window slice. */
export function windowStartForIndex(
  index: number,
  totalFrames: number,
  windowSize = GALLERY_WINDOW_SIZE
): number {
  const size = Math.max(1, Math.floor(windowSize));
  const total = Math.max(0, Math.floor(totalFrames));
  if (total === 0 || index < 0 || index >= total) return 0;
  return Math.floor(Math.floor(index) / size) * size;
}

export function nextWindowStart(
  currentStart: number,
  direction: 'prev' | 'next',
  totalFrames: number,
  windowSize = GALLERY_WINDOW_SIZE
): number {
  const size = Math.max(1, Math.floor(windowSize));
  const delta = direction === 'next' ? size : -size;
  return clampWindowStart(currentStart + delta, totalFrames, size);
}

export function nextLightboxIndex(
  currentIndex: number | null,
  delta: number,
  totalFrames: number
): number | null {
  if (totalFrames <= 0) return null;
  if (currentIndex === null) return delta >= 0 ? 0 : totalFrames - 1;
  return (((currentIndex + delta) % totalFrames) + totalFrames) % totalFrames;
}

/** Parse optional `mm:ss` (or `h:mm:ss`, or plain seconds) anchor input. */
export function parseAnchorSecondsInput(
  raw: string
): { ok: true; seconds: number | undefined } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, seconds: undefined };
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0
      ? { ok: true, seconds }
      : { ok: false, error: '时刻需为非负秒数或 mm:ss' };
  }
  const parts = trimmed.split(':');
  if (parts.length < 2 || parts.length > 3 || parts.some((p) => p.trim() === '')) {
    return { ok: false, error: '时刻格式应为 mm:ss（如 02:15）' };
  }
  const nums = parts.map((part) => Number(part));
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) {
    return { ok: false, error: '时刻格式应为 mm:ss（如 02:15）' };
  }
  const last = nums[nums.length - 1] ?? 0;
  if (last >= 60) {
    return { ok: false, error: '秒钟部分需小于 60（如 02:15）' };
  }
  const seconds =
    nums.length === 2
      ? (nums[0] ?? 0) * 60 + last
      : (nums[0] ?? 0) * 3600 + (nums[1] ?? 0) * 60 + last;
  return { ok: true, seconds };
}

export function validateFrameImageFile(file: {
  type: string;
  size: number;
  name?: string;
}): { ok: true; mimeType: string } | { ok: false; error: string } {
  const rawMime = (file.type || '').toLowerCase().split(';')[0]?.trim() ?? '';
  const inferredMime = (() => {
    if (rawMime) return rawMime;
    const ext = (file.name ?? '').toLowerCase().split('.').pop();
    if (ext === 'png') return 'image/png';
    if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
    if (ext === 'webp') return 'image/webp';
    return '';
  })();
  if (!(ALLOWED_FRAME_MIME_TYPES as readonly string[]).includes(inferredMime)) {
    return { ok: false, error: '仅支持 PNG、JPG / JPEG、WebP 格式的图片' };
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return { ok: false, error: '图片文件为空，请选择有效图片' };
  }
  if (file.size > MAX_FRAME_UPLOAD_BYTES) {
    return { ok: false, error: '图片大小不能超过 10 MiB' };
  }
  return { ok: true, mimeType: inferredMime };
}

export function readImageFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string' && reader.result.startsWith('data:image/')) {
        resolve(reader.result);
      } else {
        reject(new Error('图片读取结果无效'));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error('读取图片文件失败'));
    reader.onabort = () => reject(new Error('图片读取已取消'));
    reader.readAsDataURL(file);
  });
}

export interface FrameAnchorDistribution {
  points: number[];
  hasAudioCoverage: boolean;
  durationSeconds: number;
}

/**
 * Resolve frame anchor timestamps for coverage timeline display (#250).
 * Prefers Lane 1's `frameAnchorsSeconds`, then falls back to `visualFrameTimes`,
 * then snapshot frame anchors so a 0% audio task still shows its visual distribution.
 */
export function getFrameAnchorDistribution(
  coverage: TaskCoverageReport | null,
  snapshotFrames?: ReadonlyArray<{ anchorSeconds: number | null }>
): FrameAnchorDistribution {
  const durationSeconds = coverage?.durationSeconds ?? 0;
  if (!coverage || !(durationSeconds > 0)) {
    return { points: [], hasAudioCoverage: false, durationSeconds: 0 };
  }
  const ext = (coverage as TaskCoverageReport & { frameAnchorsSeconds?: number[] })
    .frameAnchorsSeconds;
  const candidate = Array.isArray(ext)
    ? ext
    : coverage.visualFrameTimes?.length
      ? coverage.visualFrameTimes
      : (snapshotFrames ?? [])
          .map((frame) => frame.anchorSeconds)
          .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  const points = Array.from(
    new Set(
      candidate
        .filter((sec) => typeof sec === 'number' && Number.isFinite(sec) && sec >= 0)
        .map((sec) => Math.min(durationSeconds, sec))
    )
  ).sort((a, b) => a - b);
  const hasAudioCoverage =
    coverage.audioCoveredRanges.length > 0 || (coverage.coverageRatio ?? 0) > 0;
  return { points, hasAudioCoverage, durationSeconds };
}

export interface AddFrameBridgeInput {
  taskId: string;
  dataUrl: string;
  anchorSeconds?: number;
  note?: string;
}

export interface AddFrameBridgeResult {
  ok: boolean;
  cardId?: string;
  error?: string;
}

/**
 * Type-safe access to Lane 1's optional `window.studydesk.tasks.addFrame` bridge
 * so this lane compiles independently before the main-process surface lands.
 */
export function getTasksAddFrameBridge():
  ((input: AddFrameBridgeInput) => Promise<AddFrameBridgeResult>) | undefined {
  if (typeof window === 'undefined') return undefined;
  const tasks = (
    window.studydesk as unknown as
      | {
          tasks?: {
            addFrame?: (input: AddFrameBridgeInput) => Promise<AddFrameBridgeResult>;
          };
        }
      | undefined
  )?.tasks;
  return typeof tasks?.addFrame === 'function' ? tasks.addFrame.bind(tasks) : undefined;
}

export interface BatchDeleteSummary {
  okCount: number;
  failCount: number;
  failedCardIds?: string[];
  lastError?: string;
}

export interface TaskMaterialDrawerProps {
  open: boolean;
  loading: boolean;
  error?: string | null;
  snapshot: TaskMaterialSnapshot | null;
  snapshotFetchSeq?: number;
  coverage: TaskCoverageReport | null;
  runningAsr: boolean;
  taskStatus?: string;
  onClose: () => void;
  onRefresh?: () => Promise<void> | void;
  onDeleteFrame?: (taskId: string, cardId: string) => Promise<boolean>;
  onDeleteFrames?: (taskId: string, cardIds: string[]) => Promise<BatchDeleteSummary>;
  onAddFrame?: (input: AddFrameBridgeInput) => Promise<AddFrameBridgeResult>;
  onRunOfflineAsr?: (taskId: string) => void;
  onStartBackfill?: (input: {
    taskId: string;
    gapStartSeconds: number;
    gapEndSeconds: number;
  }) => Promise<unknown>;
  onCopyAgent?: () => void;
  onGenerateAiDraft?: (taskId: string) => void;
  generatingAiDraft?: boolean;
  canGenerateAiDraft?: boolean;
  onPickLocalVideo?: () => Promise<PickLocalVideoResult>;
  onVideoAction?: (input: {
    taskId: string;
    action: 'open' | 'reveal';
  }) => Promise<TaskVideoActionResult>;
  onRelinkLocalVideo?: (input: {
    taskId: string;
    filePath: string;
    hostingMode?: 'move' | 'copy';
  }) => Promise<RelinkLocalVideoResult>;
  onOpenWebSource?: (input: {
    taskId: string;
    seconds?: number;
    cardId?: string;
  }) => Promise<TaskOpenWebSourceResult>;
  onOpenCourse?: (url: string, seekSeconds?: number | null) => Promise<boolean>;
  onCopyText?: (text: string) => Promise<boolean>;
  onToast?: (tone: 'info' | 'success' | 'error', text: string) => void;
}

export interface TranscriptSearchState {
  taskId: string | null;
  query: string;
}

export const INITIAL_TRANSCRIPT_SEARCH_STATE: TranscriptSearchState = {
  taskId: null,
  query: ''
};

export type TranscriptSearchAction =
  | { type: 'sync-task'; taskId: string | null }
  | { type: 'set-query'; taskId: string | null; query: string };

export function reduceTranscriptSearch(
  state: TranscriptSearchState,
  action: TranscriptSearchAction
): TranscriptSearchState {
  if (action.type === 'set-query') {
    return { taskId: action.taskId, query: action.query };
  }
  if (action.taskId === state.taskId) return state;
  return { taskId: action.taskId, query: '' };
}

export function activeTranscriptSearchQuery(
  state: TranscriptSearchState,
  taskId: string | null
): string {
  return state.taskId === taskId ? state.query : '';
}

export function isValidTranscriptTimeSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function formatTranscriptTimestampLabel(
  line: Pick<TaskTranscriptLine, 'timeSeconds' | 'timeLabel' | 'timeEstimated'>
): string {
  if (!isValidTranscriptTimeSeconds(line.timeSeconds)) {
    return line.timeLabel?.trim() || '—';
  }
  const trimmed = (line.timeLabel ?? '').trim().replace(/\s*≈\s*$/u, '');
  const clock =
    trimmed && trimmed !== '时间未知' && trimmed !== '—'
      ? trimmed
      : formatCoverageClock(line.timeSeconds);
  return line.timeEstimated ? `${clock} ≈` : clock;
}

export function isVerifiedWebTranscriptTask(
  snapshot: TaskMaterialSnapshot | null | undefined
): boolean {
  if (!snapshot || snapshot.kind !== 'web_distill' || snapshot.webJumpSupported !== true) {
    return false;
  }
  return /^https?:\/\//i.test(snapshot.sourceUrl?.trim() ?? '');
}

export interface TranscriptJumpPlan {
  ok: boolean;
  url?: string;
  seconds?: number;
  label: string;
  reason?: string;
}

export function resolveTranscriptJumpPlan(
  snapshot: TaskMaterialSnapshot | null | undefined,
  line: Pick<TaskTranscriptLine, 'timeSeconds' | 'timeLabel' | 'timeEstimated' | 'jumpable'>
): TranscriptJumpPlan {
  const label = formatTranscriptTimestampLabel(line);
  if (!isValidTranscriptTimeSeconds(line.timeSeconds)) {
    return { ok: false, label, reason: '该条转写没有可定位的时间' };
  }
  if (line.jumpable === false) {
    return {
      ok: false,
      label,
      reason: '该条转写只有相对时间（缺少音频起点），暂不支持回跳原网页'
    };
  }
  if (!snapshot) {
    return { ok: false, label, reason: '素材尚未载入' };
  }
  if (snapshot.kind === 'local_video') {
    return {
      ok: false,
      label,
      reason: '本地视频暂不支持从转写直跳，可复制带时刻引用或打开原视频'
    };
  }
  if (snapshot.kind !== 'web_distill') {
    return { ok: false, label, reason: '当前任务没有已验证的网页视频来源' };
  }
  if (snapshot.webJumpSupported !== true) {
    return { ok: false, label, reason: '该网页来源未通过可跳转校验，暂不支持直接定位' };
  }
  const url = snapshot.sourceUrl.trim();
  if (!/^https?:\/\//i.test(url)) {
    return {
      ok: false,
      label,
      reason: '仅 http(s) 网页来源支持回跳，本地文件路径不会作为网页打开'
    };
  }
  return { ok: true, url, seconds: line.timeSeconds, label };
}

export function filterTranscriptLines(
  lines: readonly TaskTranscriptLine[],
  query: string
): TaskTranscriptLine[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...lines];
  return lines.filter((line) =>
    `${line.text}\n${line.sourceLabel}\n${line.timeLabel}`.toLowerCase().includes(needle)
  );
}

export function formatTranscriptCount(value: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(value) ? value : 0));
  return String(safe).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function formatTranscriptScopeLabel(loaded: number, total: number): string {
  const safeLoaded = Math.max(0, Math.floor(Number.isFinite(loaded) ? loaded : 0));
  const safeTotal = Math.max(safeLoaded, Math.floor(Number.isFinite(total) ? total : safeLoaded));
  const base = `已载入 ${formatTranscriptCount(safeLoaded)} / ${formatTranscriptCount(safeTotal)} 条`;
  return safeLoaded < safeTotal ? `${base} · 仅查找当前载入范围` : base;
}

export function formatTranscriptSearchEmptyMessage(params: {
  loaded: number;
  total: number;
  query: string;
}): string {
  const loaded = Math.max(0, Math.floor(Number.isFinite(params.loaded) ? params.loaded : 0));
  const total = Math.max(loaded, Math.floor(Number.isFinite(params.total) ? params.total : loaded));
  const query = params.query.trim();
  if (loaded < total) {
    return `当前已载入的 ${formatTranscriptCount(loaded)} / ${formatTranscriptCount(total)} 条转写中未找到「${query}」；未载入的 ${formatTranscriptCount(total - loaded)} 条不参与本次查找。`;
  }
  return `当前已载入的全部 ${formatTranscriptCount(total)} 条转写中未找到「${query}」。`;
}

export function sanitizeTranscriptTaskTitle(
  ...candidates: Array<string | null | undefined>
): string {
  const basenameOf = (value: string): string => {
    const cleaned = value.trim().replace(/^[("'`（]+/, '');
    return cleaned.split(/[\\/]/).filter(Boolean).pop() ?? '';
  };
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    let value = candidate.trim();
    if (!value) continue;
    value = value.replace(/file:\/\/[^\s)"'）]+/gi, (match) => basenameOf(match));
    value = value.replace(/[A-Za-z]:[\\/][^\s)"'）]+/g, (match) => basenameOf(match));
    value = value.replace(
      /(^|[\s(（"'`])(\/(?:[^\s/()（）"'`]+\/)+[^\s/()（）"'`]*)/g,
      (_match, prefix: string, pathValue: string) => `${prefix}${basenameOf(pathValue)}`
    );
    value = cleanTaskDisplayTitle(value.replace(/\s+/g, ' ').trim());
    if (/^(?:[A-Za-z]:[\\/]|\/|file:)/i.test(value)) {
      value = basenameOf(value);
    }
    if (value) return value;
  }
  return '未命名任务';
}

export function buildTranscriptClipboardText(
  snapshot:
    | Pick<TaskMaterialSnapshot, 'title' | 'kind' | 'sourceUrl' | 'sourceDisplayName'>
    | null
    | undefined,
  line: Pick<TaskTranscriptLine, 'timeSeconds' | 'timeLabel' | 'timeEstimated' | 'text'>
): string {
  const text = line.text.trim();
  if (!text) return '';
  const title = sanitizeTranscriptTaskTitle(snapshot?.title, snapshot?.sourceDisplayName);
  const validTime = isValidTranscriptTimeSeconds(line.timeSeconds);
  const clock = validTime ? formatTranscriptTimestampLabel(line).replace(/\s*≈\s*$/u, '') : '';
  const estimatedMark = validTime && line.timeEstimated ? ' ≈' : '';
  const isWeb =
    snapshot?.kind === 'web_distill' && /^https?:\/\//i.test(snapshot.sourceUrl?.trim() ?? '');
  if (isWeb && validTime) {
    return `[${clock}${estimatedMark}] ${text}`;
  }
  if (isWeb) {
    return `《${title}》 ${text}`;
  }
  if (validTime) {
    return `《${title}》 [${clock}${estimatedMark}] ${text}`;
  }
  return `《${title}》 ${text}`;
}

export async function invokeTranscriptJump(input: {
  snapshot: TaskMaterialSnapshot | null | undefined;
  line: TaskTranscriptLine;
  onOpenCourse?: (url: string, seekSeconds?: number | null) => Promise<boolean>;
}): Promise<{ handled: boolean; plan: TranscriptJumpPlan }> {
  const plan = resolveTranscriptJumpPlan(input.snapshot, input.line);
  if (!plan.ok || !input.onOpenCourse) return { handled: false, plan };
  await input.onOpenCourse(plan.url!, plan.seconds!);
  return { handled: true, plan };
}

export async function invokeTranscriptCopy(input: {
  snapshot:
    | Pick<TaskMaterialSnapshot, 'title' | 'kind' | 'sourceUrl' | 'sourceDisplayName'>
    | null
    | undefined;
  line: TaskTranscriptLine;
  copyText?: (text: string) => Promise<boolean>;
}): Promise<{ ok: boolean; text?: string; error?: string }> {
  const text = buildTranscriptClipboardText(input.snapshot, input.line);
  if (!text) return { ok: false, error: '这条转写没有可复制的正文' };
  if (!input.copyText) return { ok: false, text, error: '复制接口尚未就绪' };
  try {
    const copied = await input.copyText(text);
    return copied ? { ok: true, text } : { ok: false, text, error: '复制失败，请检查剪贴板权限' };
  } catch (error) {
    return {
      ok: false,
      text,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

export interface TranscriptTabViewProps {
  snapshot: TaskMaterialSnapshot;
  transcripts: TaskTranscriptLine[];
  loadedCount: number;
  totalCount: number;
  query: string;
  onQueryChange: (query: string) => void;
  onJump?: (line: TaskTranscriptLine) => void;
  onCopy?: (line: TaskTranscriptLine) => void;
  jumpingLineId?: string | null;
  copyingLineId?: string | null;
  canRunAsr?: boolean;
  runningAsr?: boolean;
  onRunOfflineAsr?: () => void;
}

export function TranscriptTabView({
  snapshot,
  transcripts,
  loadedCount,
  totalCount,
  query,
  onQueryChange,
  onJump,
  onCopy,
  jumpingLineId = null,
  copyingLineId = null,
  canRunAsr = false,
  runningAsr = false,
  onRunOfflineAsr
}: TranscriptTabViewProps): ReactElement {
  const verifiedWebTask = isVerifiedWebTranscriptTask(snapshot);
  return (
    <div className="material-transcript-wrap" data-testid="transcript-tab-view">
      <div className="material-transcript-toolbar">
        <input
          type="search"
          className="paper-input material-transcript-search"
          value={query}
          placeholder="在当前已载入转写中查找"
          aria-label="在当前已载入的语音转写中查找"
          autoComplete="off"
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && query) {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              event.preventDefault();
              event.stopPropagation();
              onQueryChange('');
            }
          }}
          data-testid="transcript-search-input"
        />
        <span className="material-transcript-scope mono" data-testid="transcript-scope-label">
          {formatTranscriptScopeLabel(loadedCount, totalCount)}
        </span>
        {query.trim() ? (
          <span className="material-transcript-hits" data-testid="transcript-hit-count">
            命中 {formatTranscriptCount(transcripts.length)} 条
          </span>
        ) : null}
        {onRunOfflineAsr && canRunAsr ? (
          <button
            type="button"
            className="paper-button primary compact fixed-size-btn"
            disabled={runningAsr}
            aria-busy={runningAsr}
            onClick={onRunOfflineAsr}
            data-testid="transcripts-run-asr"
          >
            <FixedLabelButtonContent
              active={runningAsr}
              idle={<span>立即转写补全</span>}
              busy={<span>正在转写…</span>}
            />
          </button>
        ) : null}
      </div>
      {!verifiedWebTask ? (
        <p className="material-transcript-degrade-note" data-testid="transcript-degrade-note">
          {snapshot.kind === 'local_video'
            ? '本地视频暂不支持从转写直跳，可复制带时刻引用或打开原视频。'
            : '当前来源未通过网页定位校验，仅支持查找与复制带时刻引用。'}
        </p>
      ) : null}
      {transcripts.length === 0 && query.trim() ? (
        <div className="material-empty-box" data-testid="transcript-search-empty">
          {formatTranscriptSearchEmptyMessage({ loaded: loadedCount, total: totalCount, query })}
        </div>
      ) : (
        <ol className="material-transcript-list" data-testid="inspector-transcript-list">
          {transcripts.map((line) => {
            const plan = resolveTranscriptJumpPlan(snapshot, line);
            const timestampLabel = formatTranscriptTimestampLabel(line);
            const canJump = plan.ok && Boolean(onJump);
            return (
              <li
                key={line.id}
                className="material-transcript-row"
                data-testid={`transcript-row-${line.id}`}
              >
                {canJump ? (
                  <button
                    type="button"
                    className="material-transcript-time material-transcript-jump mono"
                    onClick={() => onJump?.(line)}
                    disabled={jumpingLineId === line.id}
                    aria-busy={jumpingLineId === line.id}
                    aria-label={`在工作台回跳至 ${timestampLabel}${line.timeEstimated ? '（估计时刻）' : ''}`}
                    title={`在工作台打开并定位到 ${timestampLabel}${line.timeEstimated ? '（估时，可能有偏差）' : ''}`}
                    data-testid={`transcript-jump-${line.id}`}
                  >
                    {timestampLabel}
                  </button>
                ) : (
                  <span
                    className="material-transcript-time mono"
                    title={plan.ok ? '工作台跳转接口尚未就绪' : plan.reason}
                    data-testid={`transcript-time-static-${line.id}`}
                  >
                    {timestampLabel}
                  </span>
                )}
                <span className="material-transcript-text">{line.text}</span>
                <span className="material-transcript-src">{line.sourceLabel}</span>
                {onCopy ? (
                  <button
                    type="button"
                    className="ghost-button compact material-transcript-copy"
                    onClick={() => onCopy(line)}
                    disabled={copyingLineId === line.id}
                    aria-busy={copyingLineId === line.id}
                    title="复制带时刻引用"
                    aria-label={`复制带时刻引用：${timestampLabel}`}
                    data-testid={`transcript-copy-${line.id}`}
                  >
                    {copyingLineId === line.id ? '复制中…' : '复制带时刻引用'}
                  </button>
                ) : null}
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

type InspectorTab = 'frames' | 'transcripts' | 'note';

/**
 * Full-page "素材观察" subview (Item #249 + #247):
 * Replaces the old top-inserted panel — renders as its own page when opened, so
 * the task queue below is never pushed around by an inline drawer.
 */
export function TaskMaterialDrawer({
  open,
  loading,
  error = null,
  snapshot,
  snapshotFetchSeq,
  coverage,
  runningAsr,
  taskStatus,
  onClose,
  onRefresh,
  onDeleteFrame,
  onDeleteFrames,
  onAddFrame,
  onRunOfflineAsr,
  onStartBackfill,
  onCopyAgent,
  onGenerateAiDraft,
  generatingAiDraft = false,
  canGenerateAiDraft = true,
  onPickLocalVideo,
  onVideoAction,
  onRelinkLocalVideo,
  onOpenWebSource,
  onOpenCourse,
  onCopyText,
  onToast
}: TaskMaterialDrawerProps): ReactElement | null {
  const [tab, setTab] = useState<InspectorTab>('frames');
  const [markMenu, setMarkMenu] = useState<FrameMarkMenuState>(null);
  const [markOverrides, setMarkOverrides] = useState<Record<string, FrameMarkOverrideEntry>>({});
  const [markUndo, setMarkUndo] = useState<{
    message: string;
    changes: Array<{
      cardId: string;
      before: 'useful' | 'unnecessary' | null;
      after: 'useful' | 'unnecessary' | null;
    }>;
  } | null>(null);
  useEffect(() => {
    if (!markUndo) return;
    const timer = window.setTimeout(() => setMarkUndo(null), 6000);
    return () => window.clearTimeout(timer);
  }, [markUndo]);
  useEffect(() => {
    if (!markMenu) return;
    const onEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        setMarkMenu(null);
      }
    };
    window.addEventListener('keydown', onEscape, true);
    return () => window.removeEventListener('keydown', onEscape, true);
  }, [markMenu]);
  const [windowStart, setWindowStart] = useState(0);
  const [hideWaste, setHideWaste] = useState(false);
  const [lightboxTarget, setLightboxTarget] = useState<LightboxTarget | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPlacement, setMenuPlacement] = useState<FloatingPlacement | null>(null);
  const [techModalOpen, setTechModalOpen] = useState(false);
  const [relinking, setRelinking] = useState(false);
  const [confirmDeleteCardId, setConfirmDeleteCardId] = useState<string | null>(null);
  const [deletingCardId, setDeletingCardId] = useState<string | null>(null);
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const selectionAnchorCardId = useRef<string | null>(null);
  const checkboxShiftRef = useRef<boolean | null>(null);
  const consumeCheckboxShift = useCallback((nativeShift: boolean): boolean => {
    const fromClick = checkboxShiftRef.current;
    checkboxShiftRef.current = null;
    return fromClick ?? nativeShift;
  }, []);
  const [selectedCardIds, setSelectedCardIds] = useState<Set<string>>(() => new Set());
  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);
  const [batchDeleting, setBatchDeleting] = useState(false);
  const [startingGapId, setStartingGapId] = useState<string | null>(null);
  const [addFormOpen, setAddFormOpen] = useState(false);
  const [addFile, setAddFile] = useState<File | null>(null);
  const [addAnchor, setAddAnchor] = useState('');
  const [addNote, setAddNote] = useState('');
  const [addError, setAddError] = useState<string | null>(null);
  const [submittingAddFrame, setSubmittingAddFrame] = useState(false);
  const [transcriptSearch, dispatchTranscriptSearch] = useReducer(
    reduceTranscriptSearch,
    INITIAL_TRANSCRIPT_SEARCH_STATE
  );
  const [jumpingTranscriptId, setJumpingTranscriptId] = useState<string | null>(null);
  const [copyingTranscriptId, setCopyingTranscriptId] = useState<string | null>(null);
  const [pendingLocate, setPendingLocate] = useState<{
    cardId?: string;
    anchorSeconds?: number;
    note?: string;
    snapshotTotalAtSubmit?: number;
    refreshed?: boolean;
  } | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const lightboxRef = useRef<HTMLDivElement>(null);
  const lightboxBackdropRef = useRef<HTMLDivElement>(null);
  const overflowWrapRef = useRef<HTMLDivElement>(null);
  const overflowBtnRef = useRef<HTMLButtonElement>(null);
  const overflowMenuRef = useRef<HTMLDivElement>(null);
  const menuOpenRef = useRef(menuOpen);
  menuOpenRef.current = menuOpen;

  const computeOverflowPlacement = useCallback((): FloatingPlacement | null => {
    const btn = overflowBtnRef.current;
    if (!btn || typeof btn.getBoundingClientRect !== 'function') return null;
    const rect = btn.getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height && !rect.top && !rect.bottom)) return null;
    return computeFloatingPlacement(rect, {
      preferredWidth: Math.max(rect.width, 212),
      minWidth: 212,
      estimatedHeight: Math.min(300, overflowMenuRef.current?.scrollHeight || 260),
      ...getScrollClippingBounds(btn)
    });
  }, []);

  const openOverflowMenu = useCallback((): void => {
    setMenuPlacement(computeOverflowPlacement());
    setMenuOpen(true);
  }, [computeOverflowPlacement]);

  const focusMenuItem = useCallback((direction: 'first' | 'last'): void => {
    const menu = overflowMenuRef.current;
    if (!menu || typeof menu.querySelectorAll !== 'function') return;
    const items = Array.from(
      menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')
    );
    const target = direction === 'first' ? items[0] : items.at(-1);
    if (target) focusElementSafely(target);
  }, []);

  const closeOverflowMenu = useCallback((restoreFocus = false): void => {
    setMenuOpen(false);
    if (restoreFocus) focusElementSafely(overflowBtnRef.current);
  }, []);

  useEffect(() => {
    if (!menuOpen || typeof window === 'undefined' || typeof document === 'undefined') {
      return undefined;
    }
    const updatePlacement = (): void => {
      const next = computeOverflowPlacement();
      if (next) setMenuPlacement(next);
    };
    updatePlacement();
    const unbind = bindFloatingDismissListeners(
      window,
      document,
      overflowWrapRef.current,
      () => overflowMenuRef.current,
      {
        onDismiss: ({ restoreFocus }) => closeOverflowMenu(restoreFocus),
        isBlockedByTopLayer: () =>
          lightboxTarget !== null ||
          addFormOpen ||
          techModalOpen ||
          confirmBatchDelete ||
          isCoveredByExternalModal(overflowWrapRef.current, document)
      }
    );
    window.addEventListener('resize', updatePlacement);
    return () => {
      unbind();
      window.removeEventListener('resize', updatePlacement);
    };
  }, [
    menuOpen,
    computeOverflowPlacement,
    closeOverflowMenu,
    lightboxTarget,
    addFormOpen,
    techModalOpen,
    confirmBatchDelete
  ]);

  const snapshotTaskId = snapshot?.taskId ?? null;
  const activeTaskIdRef = useRef<string | null>(snapshotTaskId);
  activeTaskIdRef.current = snapshotTaskId;
  const frames = useMemo(
    () =>
      (snapshot?.frames ?? []).map((frame) => ({
        ...frame,
        userFrameValue: resolveEffectiveUserFrameValue(
          frame.cardId,
          frame.userFrameValue,
          markOverrides,
          snapshotFetchSeq
        )
      })),
    [snapshot?.frames, markOverrides, snapshotFetchSeq]
  );
  useEffect(() => {
    if (typeof snapshotFetchSeq !== 'number') return;
    setMarkOverrides((prev) => reconcileMarkOverrides(prev, snapshotFetchSeq));
  }, [snapshot, snapshotFetchSeq]);
  const wasteFilter = useMemo(
    () => buildFilteredGalleryFrames(frames, hideWaste),
    [frames, hideWaste]
  );
  const visibleItems = wasteFilter.visibleItems;
  const visibleFrameCount = visibleItems.length;
  const resolvedLightbox = useMemo(
    () => resolveLightboxState(lightboxTarget, visibleItems, markMenu),
    [lightboxTarget, visibleItems, markMenu]
  );
  const activeLightboxItem = resolvedLightbox.activeItem;
  const activeLightboxIdx = resolvedLightbox.activeIndex;
  const activeLightboxFrame = activeLightboxItem?.frame ?? null;
  const activeLightboxMark = activeLightboxItem?.mark ?? null;
  const lightboxOpen = open && activeLightboxItem !== null && activeLightboxIdx !== null;
  const activeSingleMenuOpen =
    markMenu?.kind === 'single' &&
    activeLightboxFrame !== null &&
    markMenu.cardId === activeLightboxFrame.cardId;
  useTopModal({
    id: MATERIAL_LIGHTBOX_MODAL_ID,
    open: lightboxOpen,
    getContainer: () => lightboxRef.current,
    getLayer: () => lightboxBackdropRef.current,
    onClose: () => {
      if (activeSingleMenuOpen) setMarkMenu(null);
      else setLightboxTarget(null);
    }
  });

  useEffect(() => {
    setLightboxTarget(null);
    setHideWaste(false);
    setMarkMenu(null);
    setMarkUndo(null);
    setMarkOverrides({});
    setMenuOpen(false);
    setTechModalOpen(false);
    setConfirmDeleteCardId(null);
    setSelectedCardIds(new Set());
    selectionAnchorCardId.current = null;
    setConfirmBatchDelete(false);
    setMultiSelectMode(false);
    setAddFormOpen(false);
    setPendingLocate(null);
    dispatchTranscriptSearch({ type: 'sync-task', taskId: open ? snapshotTaskId : null });
    setJumpingTranscriptId(null);
    setCopyingTranscriptId(null);
    if (!open) {
      setWindowStart(0);
      return;
    }
    setTab('frames');
    setWindowStart(0);
  }, [open, snapshotTaskId]);

  // Keep windowStart valid when frames are added, removed, or hidden on the same task.
  useEffect(() => {
    setWindowStart((prev) => clampWindowStart(prev, visibleFrameCount));
  }, [visibleFrameCount]);

  // Prune selections, anchor, and delete popovers whenever waste hiding shrinks the visible set.
  useEffect(() => {
    if (visibleFrameCount === frames.length) return;
    const visibleIds = new Set(visibleItems.map((item) => item.frame.cardId));
    setSelectedCardIds((prev) => {
      if (prev.size === 0) return prev;
      const next = pruneSelectionToVisible(prev, visibleIds);
      return next.size === prev.size ? prev : next;
    });
    if (selectionAnchorCardId.current && !visibleIds.has(selectionAnchorCardId.current)) {
      selectionAnchorCardId.current = null;
    }
    setConfirmDeleteCardId((prev) => (prev && !visibleIds.has(prev) ? null : prev));
  }, [visibleFrameCount, frames.length, visibleItems]);

  const lastFrameCountRef = useRef(visibleFrameCount);

  // When a frame was just added via "+ 补充画面", locate the exact card by its
  // returned `cardId` (Astra R1 P2-1), even if its timestamp places it at index 0
  // among 299 frames. Wait for the refreshed snapshot containing `cardId` rather
  // than jumping blindly to the tail page.
  useEffect(() => {
    if (!pendingLocate || !snapshot) {
      lastFrameCountRef.current = visibleFrameCount;
      return;
    }
    if (pendingLocate.cardId) {
      const exactIdx = visibleItems.findIndex((item) => item.frame.cardId === pendingLocate.cardId);
      if (exactIdx >= 0) {
        lastFrameCountRef.current = visibleFrameCount;
        setWindowStart(windowStartForIndex(exactIdx, visibleFrameCount));
        setPendingLocate(null);
        return;
      }
      // Astra R2 P2-1: if the snapshot has been refreshed (or totalFrames grew)
      // and the frame still lies beyond the preview slice cap, stop waiting and
      // tell the user clearly instead of leaving pendingLocate stuck.
      const totalGrew =
        typeof pendingLocate.snapshotTotalAtSubmit === 'number' &&
        snapshot.totalFrames > pendingLocate.snapshotTotalAtSubmit;
      if ((pendingLocate.refreshed || totalGrew) && snapshot.totalFrames > snapshot.frames.length) {
        lastFrameCountRef.current = visibleFrameCount;
        setPendingLocate(null);
        onToastRef.current?.(
          'info',
          `画面已补充保存，但当前快照上限为前 ${snapshot.frames.length} 张（共 ${snapshot.totalFrames} 张），新画面位于当前可见范围之外`
        );
      }
      return;
    }
    if (visibleFrameCount <= lastFrameCountRef.current) {
      if (
        pendingLocate.note &&
        visibleItems.some((item) => item.frame.note?.trim() === pendingLocate.note)
      ) {
        const idx = visibleItems.findLastIndex(
          (item) => item.frame.note?.trim() === pendingLocate.note
        );
        if (idx >= 0) setWindowStart(windowStartForIndex(idx, visibleFrameCount));
        setPendingLocate(null);
      }
      return;
    }
    lastFrameCountRef.current = visibleFrameCount;
    if (typeof pendingLocate.anchorSeconds === 'number') {
      const targetSec = pendingLocate.anchorSeconds;
      const matchIdx = visibleItems.findIndex(
        (item) =>
          typeof item.frame.anchorSeconds === 'number' &&
          Math.abs(item.frame.anchorSeconds - targetSec) < 0.5 &&
          (!pendingLocate.note || item.frame.note?.trim() === pendingLocate.note)
      );
      if (matchIdx >= 0) {
        setWindowStart(windowStartForIndex(matchIdx, visibleFrameCount));
        setPendingLocate(null);
        return;
      }
    }
    setWindowStart(windowStartForIndex(visibleFrameCount - 1, visibleFrameCount));
    setPendingLocate(null);
  }, [pendingLocate, snapshot, visibleFrameCount, visibleItems]);

  // Keep lightbox target locked by cardId, close stale single-frame mark menus,
  // and keep gallery page synchronized when predecessor frames hide/reappear.
  useEffect(() => {
    if (!open) return;
    if (!lightboxTarget) {
      if (markMenu?.kind === 'single') setMarkMenu(null);
      return;
    }
    if (resolvedLightbox.shouldCloseSingleMarkMenu) {
      setMarkMenu((prev) => (prev?.kind === 'single' ? null : prev));
    }
    if (resolvedLightbox.nextTarget !== lightboxTarget) {
      setLightboxTarget(resolvedLightbox.nextTarget);
    }
    if (resolvedLightbox.activeIndex !== null) {
      const expectedWindowStart = windowStartForIndex(
        resolvedLightbox.activeIndex,
        visibleFrameCount
      );
      setWindowStart((prev) => (prev === expectedWindowStart ? prev : expectedWindowStart));
    }
  }, [open, lightboxTarget, resolvedLightbox, markMenu?.kind, visibleFrameCount]);

  const moveLightbox = useCallback(
    (nextIdx: number | null): void => {
      if (nextIdx === null || nextIdx < 0 || nextIdx >= visibleItems.length) {
        setLightboxTarget(null);
        setMarkMenu((prev) => (prev?.kind === 'single' ? null : prev));
        return;
      }
      const nextItem = visibleItems[nextIdx];
      if (!nextItem) {
        setLightboxTarget(null);
        setMarkMenu((prev) => (prev?.kind === 'single' ? null : prev));
        return;
      }
      setLightboxTarget({ cardId: nextItem.frame.cardId, fallbackIndex: nextIdx });
      setMarkMenu((prev) =>
        prev?.kind === 'single' && prev.cardId !== nextItem.frame.cardId ? null : prev
      );
      setWindowStart(windowStartForIndex(nextIdx, visibleFrameCount));
    },
    [visibleItems, visibleFrameCount]
  );

  const stepLightbox = useCallback(
    (delta: number): void => {
      const nextIdx = nextLightboxIndex(activeLightboxIdx, delta, visibleFrameCount);
      if (nextIdx !== null) {
        setMarkMenu((prev) => (prev?.kind === 'single' ? null : prev));
      }
      moveLightbox(nextIdx);
    },
    [activeLightboxIdx, visibleFrameCount, moveLightbox]
  );

  const closeAddForm = useCallback((): void => {
    if (submittingAddFrame) return;
    setAddFormOpen(false);
    setAddFile(null);
    setAddError(null);
  }, [submittingAddFrame]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (isImeKeyEvent(event)) return;
      if (event.key === 'Escape') {
        if (
          getTopModalCount() > 0 ||
          (typeof document !== 'undefined' && document.querySelector('[data-top-modal="true"]'))
        ) {
          return;
        }
        event.preventDefault();
        if (menuOpenRef.current) {
          closeOverflowMenu(true);
          return;
        }
        if (lightboxTarget !== null) {
          setLightboxTarget(null);
          return;
        }
        if (addFormOpen) {
          closeAddForm();
          return;
        }
        if (confirmDeleteCardId !== null || confirmBatchDelete) {
          setConfirmDeleteCardId(null);
          setConfirmBatchDelete(false);
          return;
        }
        if (multiSelectMode) {
          setMultiSelectMode(false);
          setSelectedCardIds(new Set());
          selectionAnchorCardId.current = null;
          return;
        }
        if (techModalOpen) {
          setTechModalOpen(false);
          return;
        }
        onCloseRef.current();
        return;
      }
      if (
        lightboxOpen &&
        visibleFrameCount > 0 &&
        (isTopModal(MATERIAL_LIGHTBOX_MODAL_ID) || getTopModalCount() === 0)
      ) {
        if (event.key === 'ArrowRight') {
          event.preventDefault();
          stepLightbox(1);
        } else if (event.key === 'ArrowLeft') {
          event.preventDefault();
          stepLightbox(-1);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    open,
    lightboxTarget,
    lightboxOpen,
    visibleFrameCount,
    addFormOpen,
    confirmDeleteCardId,
    confirmBatchDelete,
    menuOpen,
    multiSelectMode,
    techModalOpen,
    stepLightbox,
    closeAddForm,
    closeOverflowMenu
  ]);

  const handleConfirmDeleteFrame = useCallback(
    async (cardId: string): Promise<void> => {
      if (!snapshot || !onDeleteFrame || deletingCardId) return;
      const targetIndex = visibleItems.findIndex((item) => item.frame.cardId === cardId);
      setDeletingCardId(cardId);
      try {
        const ok = await onDeleteFrame(snapshot.taskId, cardId);
        if (ok) {
          setConfirmDeleteCardId(null);
          selectionAnchorCardId.current = null;
          setSelectedCardIds((prev) => {
            if (!prev.has(cardId)) return prev;
            const next = new Set(prev);
            next.delete(cardId);
            return next;
          });
          const nextCount = Math.max(0, visibleFrameCount - 1);
          setWindowStart((start) => clampWindowStart(start, nextCount));
          if (lightboxTarget?.cardId === cardId) {
            const remaining = visibleItems.filter((item) => item.frame.cardId !== cardId);
            setMarkMenu((prev) => (prev?.kind === 'single' ? null : prev));
            if (remaining.length === 0) {
              setLightboxTarget(null);
            } else {
              const nextIdx = Math.min(targetIndex >= 0 ? targetIndex : 0, remaining.length - 1);
              const nextItem = remaining[nextIdx]!;
              setLightboxTarget({ cardId: nextItem.frame.cardId, fallbackIndex: nextIdx });
              setWindowStart(windowStartForIndex(nextIdx, remaining.length));
            }
          }
        }
      } finally {
        setDeletingCardId(null);
      }
    },
    [snapshot, onDeleteFrame, deletingCardId, lightboxTarget, visibleFrameCount, visibleItems]
  );

  const handleBatchDelete = useCallback(async (): Promise<void> => {
    if (!snapshot || batchDeleting) return;
    const ids = visibleItems
      .filter((item) => selectedCardIds.has(item.frame.cardId))
      .map((item) => item.frame.cardId);
    if (ids.length === 0) return;
    setBatchDeleting(true);
    try {
      let summary: BatchDeleteSummary;
      if (onDeleteFrames) {
        summary = await onDeleteFrames(snapshot.taskId, ids);
      } else if (onDeleteFrame) {
        let okCount = 0;
        const failedCardIds: string[] = [];
        for (const cardId of ids) {
          try {
            const ok = await onDeleteFrame(snapshot.taskId, cardId);
            if (ok) okCount += 1;
            else failedCardIds.push(cardId);
          } catch {
            failedCardIds.push(cardId);
          }
        }
        summary = { okCount, failCount: failedCardIds.length, failedCardIds };
      } else {
        return;
      }
      onToast?.(
        summary.failCount > 0 ? 'info' : 'success',
        summary.failCount > 0
          ? `批量删帧完成：成功 ${summary.okCount} 张，失败 ${summary.failCount} 张${summary.lastError ? `（${summary.lastError}）` : ''}`
          : `已批量移除 ${summary.okCount} 张画面`
      );
      const failedIds = new Set(
        summary.failedCardIds ?? (summary.failCount > 0 && summary.okCount === 0 ? ids : [])
      );
      if (summary.failCount > 0 && failedIds.size > 0) {
        // C02: keep failed frames selected so the user never has to re-find them.
        setSelectedCardIds(failedIds);
        setMultiSelectMode(true);
        selectionAnchorCardId.current = [...failedIds][0] ?? null;
      } else {
        setSelectedCardIds(new Set());
        selectionAnchorCardId.current = null;
        setMultiSelectMode(false);
      }
      setConfirmBatchDelete(false);
      setLightboxTarget(null);
      setMarkMenu(null);
      const approxRemaining = Math.max(0, visibleFrameCount - summary.okCount);
      setWindowStart((start) => clampWindowStart(start, approxRemaining));
    } finally {
      setBatchDeleting(false);
    }
  }, [
    snapshot,
    batchDeleting,
    selectedCardIds,
    onDeleteFrames,
    onDeleteFrame,
    onToast,
    visibleFrameCount,
    visibleItems
  ]);

  const toggleCardSelected = useCallback((cardId: string): void => {
    setConfirmBatchDelete(false);
    setSelectedCardIds((prev) => {
      const next = new Set(prev);
      if (next.has(cardId)) next.delete(cardId);
      else next.add(cardId);
      return next;
    });
    selectionAnchorCardId.current = cardId;
  }, []);

  const handlePickAddFile = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0] ?? null;
    setAddFile(file);
    if (!file) {
      setAddError(null);
      return;
    }
    const check = validateFrameImageFile(file);
    setAddError(check.ok ? null : check.error);
  };

  const handleSubmitAddFrame = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!snapshot || submittingAddFrame) return;
    if (!addFile) {
      setAddError('请先选择要补充的 PNG / JPG / WebP 图片');
      return;
    }
    const validated = validateFrameImageFile(addFile);
    if (!validated.ok) {
      setAddError(validated.error);
      return;
    }
    const anchorParsed = parseAnchorSecondsInput(addAnchor);
    if (!anchorParsed.ok) {
      setAddError(anchorParsed.error);
      return;
    }
    setSubmittingAddFrame(true);
    setAddError(null);
    try {
      const dataUrl = await readImageFileAsDataUrl(addFile);
      const bridge = onAddFrame ?? getTasksAddFrameBridge();
      if (!bridge) {
        setAddError('补充画面接口尚未就绪（等待主进程 tasks.addFrame 接入）');
        return;
      }
      const noteTrimmed = addNote.trim();
      const res = await bridge({
        taskId: snapshot.taskId,
        dataUrl,
        anchorSeconds: anchorParsed.seconds,
        note: noteTrimmed || undefined
      });
      if (!res.ok) {
        const msg = res.error || '补充画面失败';
        setAddError(msg);
        onToast?.('error', msg);
        return;
      }
      setAddFormOpen(false);
      setAddFile(null);
      setAddAnchor('');
      setAddNote('');
      setTab('frames');
      onToast?.(
        'success',
        `已补充 1 张画面${anchorParsed.seconds !== undefined ? `（${formatCoverageClock(anchorParsed.seconds)}）` : ''}`
      );
      setPendingLocate({
        cardId: res.cardId,
        anchorSeconds: anchorParsed.seconds,
        note: noteTrimmed || undefined,
        snapshotTotalAtSubmit: snapshot.totalFrames,
        refreshed: false
      });
      if (onRefresh) {
        await onRefresh();
        setPendingLocate((prev) =>
          prev && prev.cardId === res.cardId ? { ...prev, refreshed: true } : prev
        );
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setAddError(`补充画面失败：${msg}`);
      onToast?.('error', `补充画面失败：${msg}`);
    } finally {
      setSubmittingAddFrame(false);
    }
  };

  const handleVideoAction = useCallback(
    async (action: 'open' | 'reveal'): Promise<void> => {
      if (!snapshot || !onVideoAction) return;
      setMenuOpen(false);
      try {
        const res = await onVideoAction({ taskId: snapshot.taskId, action });
        if (!res.ok) {
          onToast?.(
            'error',
            res.error || (res.missing ? '原视频文件已缺失，请重新定位视频' : '原视频操作失败')
          );
          if (res.missing) void onRefresh?.();
          return;
        }
        if (action === 'open') {
          onToast?.('success', `已打开原视频：${res.displayName}`);
        }
      } catch (error) {
        onToast?.(
          'error',
          `原视频操作失败：${error instanceof Error ? error.message : String(error)}`
        );
      }
    },
    [snapshot, onVideoAction, onToast, onRefresh]
  );

  const handleRelinkVideo = useCallback(async (): Promise<void> => {
    if (!snapshot || !onRelinkLocalVideo || relinking) return;
    setMenuOpen(false);
    try {
      let picked: PickLocalVideoResult | null = null;
      if (onPickLocalVideo) {
        picked = await onPickLocalVideo();
      } else if (typeof window !== 'undefined' && window.studydesk?.pickLocalVideo) {
        picked = await window.studydesk.pickLocalVideo();
      }
      if (!picked || picked.canceled || !picked.filePath) return;
      setRelinking(true);
      const res = await onRelinkLocalVideo({
        taskId: snapshot.taskId,
        filePath: picked.filePath,
        hostingMode: 'copy'
      });
      if (res.ok) {
        onToast?.('success', `已重新定位视频${res.displayName ? `：${res.displayName}` : ''}`);
        await onRefresh?.();
      } else {
        onToast?.('error', res.error || '重新定位视频失败');
      }
    } catch (error) {
      onToast?.(
        'error',
        `重新定位视频失败：${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      setRelinking(false);
    }
  }, [snapshot, onRelinkLocalVideo, onPickLocalVideo, relinking, onToast, onRefresh]);

  const handleOpenWebSource = useCallback(
    async (options?: {
      seconds?: number;
      cardId?: string;
      anchorLabel?: string;
    }): Promise<void> => {
      if (!snapshot || !onOpenWebSource) return;
      setMenuOpen(false);
      try {
        const res = await onOpenWebSource({
          taskId: snapshot.taskId,
          ...(typeof options?.seconds === 'number' ? { seconds: options.seconds } : {}),
          ...(options?.cardId ? { cardId: options.cardId } : {})
        });
        if (!res.ok) {
          onToast?.('error', res.error || '无法打开原网页');
          return;
        }
        if (res.platform === 'generic' || !res.timestampApplied) {
          const targetLabel =
            options?.anchorLabel ||
            (typeof options?.seconds === 'number' ? formatCoverageClock(options.seconds) : '');
          onToast?.('info', targetLabel ? `已打开原网页，请跳转至 ${targetLabel}` : '已打开原网页');
        } else {
          onToast?.('success', '已打开原网页并定位到该画面');
        }
      } catch (error) {
        onToast?.(
          'error',
          `打开原网页失败：${error instanceof Error ? error.message : String(error)}`
        );
      }
    },
    [snapshot, onOpenWebSource, onToast]
  );

  const handleOpenInWorkbench = useCallback(
    async (seconds?: number | null): Promise<void> => {
      if (!snapshot?.sourceUrl || !onOpenCourse) return;
      setMenuOpen(false);
      try {
        const ok = await onOpenCourse(snapshot.sourceUrl, seconds ?? null);
        if (!ok) return;
      } catch (error) {
        onToast?.(
          'error',
          `在学习台打开失败：${error instanceof Error ? error.message : String(error)}`
        );
      }
    },
    [snapshot, onOpenCourse, onToast]
  );

  const copyTextBridge = useCallback(
    (text: string): Promise<boolean> => {
      if (onCopyText) return onCopyText(text);
      if (typeof window !== 'undefined' && window.studydesk?.copyText) {
        return window.studydesk.copyText(text);
      }
      return Promise.resolve(false);
    },
    [onCopyText]
  );

  const handleTranscriptJump = useCallback(
    async (line: TaskTranscriptLine): Promise<void> => {
      if (!snapshot || !onOpenCourse) return;
      const plan = resolveTranscriptJumpPlan(snapshot, line);
      if (!plan.ok) return;
      setJumpingTranscriptId(line.id);
      try {
        await invokeTranscriptJump({ snapshot, line, onOpenCourse });
      } catch (error) {
        onToast?.('error', `回跳失败：${error instanceof Error ? error.message : String(error)}`);
      } finally {
        setJumpingTranscriptId((prev) => (prev === line.id ? null : prev));
      }
    },
    [snapshot, onOpenCourse, onToast]
  );

  const handleCopyTranscript = useCallback(
    async (line: TaskTranscriptLine): Promise<void> => {
      setCopyingTranscriptId(line.id);
      try {
        const outcome = await invokeTranscriptCopy({
          snapshot,
          line,
          copyText: copyTextBridge
        });
        if (outcome.ok) onToast?.('success', '已复制带时刻引用');
        else onToast?.('error', outcome.error ?? '复制带时刻引用失败');
      } finally {
        setCopyingTranscriptId((prev) => (prev === line.id ? null : prev));
      }
    },
    [snapshot, copyTextBridge, onToast]
  );

  if (!open) return null;

  const applyMarks = async (
    changes: Array<{ cardId: string; value: 'useful' | 'unnecessary' | null }>,
    undo = false
  ): Promise<void> => {
    if (!snapshot || !window.studydesk?.tasks?.setFrameValues || changes.length === 0) return;
    const requestTaskId = snapshot.taskId;
    try {
      const result = await window.studydesk.tasks.setFrameValues({
        taskId: requestTaskId,
        changes
      });
      if (!result.ok) {
        onToast?.('error', result.error ?? '标记失败');
        return;
      }
      if (activeTaskIdRef.current !== requestTaskId) return;
      const writtenSeq = nextFrameMarkOpSeq();
      const overrideUpdates = [
        ...changes,
        ...result.changed.map((entry) => ({ cardId: entry.cardId, value: entry.after }))
      ];
      setMarkOverrides((previous) =>
        recordFrameMarkOverrides(previous, overrideUpdates, writtenSeq)
      );
      setMarkMenu(null);
      if (undo) setMarkUndo(null);
      else if (result.changed.length) {
        const value = changes[0]?.value;
        const label =
          value === 'useful' ? '已标为有用' : value === 'unnecessary' ? '已标为废帧' : '已清除标记';
        setMarkUndo({
          message: `${label} ${result.changed.length} 张（原图保留）`,
          changes: result.changed
        });
      }
    } catch (error) {
      onToast?.('error', error instanceof Error ? error.message : '标记失败');
    }
  };
  const renderMarkMenu = (
    kind: 'batch' | 'single',
    ids: string[],
    current?: 'useful' | 'unnecessary'
  ): ReactElement => {
    const boundSingleCardId = kind === 'single' ? (ids[0] ?? null) : null;
    const isOpen =
      kind === 'batch'
        ? markMenu?.kind === 'batch'
        : markMenu?.kind === 'single' &&
          boundSingleCardId !== null &&
          markMenu.cardId === boundSingleCardId;
    const lockedSingleCardId =
      kind === 'single' && isOpen && markMenu?.kind === 'single' ? markMenu.cardId : null;
    return (
      <div className="frame-mark-wrap">
        <button
          type="button"
          className="ghost-button compact frame-mark-button"
          disabled={!ids.length}
          aria-expanded={isOpen}
          onClick={() => {
            if (isOpen) {
              setMarkMenu(null);
            } else if (kind === 'batch') {
              setMarkMenu({ kind: 'batch' });
            } else if (boundSingleCardId) {
              setMarkMenu({ kind: 'single', cardId: boundSingleCardId });
            }
          }}
        >
          标记
        </button>
        {isOpen ? (
          <div className="frame-mark-menu" role="menu">
            {(
              [
                ['useful', '标为有用'],
                ['unnecessary', '标为废帧'],
                [null, '清除标记']
              ] as const
            ).map(([value, label]) => (
              <button
                key={label}
                type="button"
                role="menuitem"
                disabled={kind === 'single' && value === null && !current}
                onClick={() => {
                  if (kind === 'single') {
                    const targetCardId = resolveSingleMarkSubmitTarget(
                      lockedSingleCardId ? { kind: 'single', cardId: lockedSingleCardId } : null,
                      activeLightboxFrame?.cardId ?? null
                    );
                    if (!targetCardId) {
                      setMarkMenu(null);
                      return;
                    }
                    void applyMarks([{ cardId: targetCardId, value }]);
                    return;
                  }
                  void applyMarks(ids.map((cardId) => ({ cardId, value })));
                }}
              >
                {label}
                <span>{kind === 'single' && current === value ? '✓' : ''}</span>
              </button>
            ))}
          </div>
        ) : null}
      </div>
    );
  };
  const transcripts = snapshot?.transcripts ?? [];
  const summary = snapshot?.summary;
  const galleryWindow = computeGalleryWindow(visibleItems, windowStart, GALLERY_WINDOW_SIZE);
  const maxWindowStart = galleryWindow.maxWindowStart;
  const galleryRangeLabel = formatGalleryRangeLabel(
    galleryWindow.rangeLabel,
    wasteFilter.hiddenCount
  );
  const toggleHideWaste = (): void => {
    const nextHide = !wasteFilter.isHiding;
    setHideWaste(nextHide);
    if (nextHide) {
      const nextFilter = buildFilteredGalleryFrames(frames, true);
      const nextVisibleIds = new Set(nextFilter.visibleItems.map((item) => item.frame.cardId));
      setSelectedCardIds((prev) => pruneSelectionToVisible(prev, nextVisibleIds));
      if (selectionAnchorCardId.current && !nextVisibleIds.has(selectionAnchorCardId.current)) {
        selectionAnchorCardId.current = null;
      }
      setConfirmDeleteCardId((prev) => (prev && !nextVisibleIds.has(prev) ? null : prev));
      setConfirmBatchDelete(false);
      setWindowStart((prev) => clampWindowStart(prev, nextFilter.visibleItems.length));
    } else {
      setWindowStart((prev) => clampWindowStart(prev, frames.length));
    }
  };
  const selectFrame = (visibleIndex: number, shift: boolean): void => {
    const item = visibleItems[visibleIndex];
    if (!item) return;
    if (!multiSelectMode) setMultiSelectMode(true);
    if (shift && selectionAnchorCardId.current !== null) {
      const anchorCardId = selectionAnchorCardId.current;
      setSelectedCardIds((previous) =>
        selectFrameRangeByCardId(
          visibleItems.map((entry) => entry.frame.cardId),
          previous,
          anchorCardId,
          item.frame.cardId
        )
      );
    } else {
      toggleCardSelected(item.frame.cardId);
    }
  };
  const jumpToGlobalFrame = (targetGlobalIndex: number): void => {
    const target = frames[targetGlobalIndex];
    if (!target) return;
    const targetVisibleIdx = visibleItems.findIndex((item) => item.frame.cardId === target.cardId);
    setMarkMenu(null);
    if (targetVisibleIdx >= 0) {
      moveLightbox(targetVisibleIdx);
      return;
    }
    setHideWaste(false);
    setLightboxTarget({ cardId: target.cardId, fallbackIndex: targetGlobalIndex });
    setWindowStart(windowStartForIndex(targetGlobalIndex, frames.length));
    onToast?.('info', `已显示全部画面以定位原帧 #${targetGlobalIndex + 1}`);
  };

  const windowTimeSpan = (() => {
    if (galleryWindow.visibleFrames.length === 0) return '';
    const first = galleryWindow.visibleFrames[0]?.frame.anchorSeconds;
    const last =
      galleryWindow.visibleFrames[galleryWindow.visibleFrames.length - 1]?.frame.anchorSeconds;
    if (typeof first !== 'number' || typeof last !== 'number') return '';
    return `${formatCoverageClock(first)} – ${formatCoverageClock(last)}`;
  })();

  const totalFrames = snapshot?.stats?.frames ?? snapshot?.totalFrames ?? frames.length;
  const totalTranscripts = Math.max(
    snapshot?.stats?.transcripts ?? 0,
    snapshot?.totalTranscripts ?? 0,
    transcripts.length
  );
  const transcriptTaskKey = open ? snapshotTaskId : null;
  const transcriptQuery = activeTranscriptSearchQuery(transcriptSearch, transcriptTaskKey);
  const filteredTranscripts = filterTranscriptLines(transcripts, transcriptQuery);
  const audioDurationLabel =
    snapshot?.stats?.audioDurationLabel || formatCoverageClock(summary?.audioRecordedSeconds ?? 0);
  const videoDurationLabel =
    snapshot?.stats?.videoDurationLabel ||
    (coverage?.durationSeconds ? formatCoverageClock(coverage.durationSeconds) : '');
  const sourceKindLabel =
    snapshot?.kind === 'local_video'
      ? '本地视频'
      : snapshot?.kind === 'web_distill'
        ? '网页视频'
        : '手动摘录';
  const hostingLabel =
    snapshot?.videoStorage === 'vault-move' || snapshot?.videoStorage === 'vault-copy'
      ? 'Vault 托管'
      : '';
  const sourceDisplayName =
    snapshot?.sourceDisplayName ||
    (snapshot?.kind === 'web_distill'
      ? (() => {
          try {
            return new URL(snapshot.sourceUrl).host;
          } catch {
            return '';
          }
        })()
      : '');
  const sourceInfoParts = [sourceKindLabel, hostingLabel, sourceDisplayName].filter(Boolean);
  const anchorDistribution = getFrameAnchorDistribution(coverage, frames);
  const effectiveTaskStatus = taskStatus ?? snapshot?.status;
  const canRunAsr =
    Boolean(onRunOfflineAsr) &&
    Boolean(
      summary?.needsAsrAction ||
      (snapshot && (snapshot.pendingAudioChunks > 0 || snapshot.failedAudioChunks > 0)) ||
      (summary && summary.audioRecordedSeconds > 0 && transcripts.length === 0)
    );
  const statusText = (() => {
    if (
      snapshot?.status === 'preparing' &&
      snapshot.kind === 'web_distill' &&
      snapshot.interruptedAt
    ) {
      return '已暂停';
    }
    switch (snapshot?.status) {
      case 'ready_for_agent':
        return '待蒸馏';
      case 'preparing':
        return '备料中';
      case 'queued':
        return '排队中';
      case 'distilled':
        return '已完成';
      case 'failed':
        return '失败';
      default:
        return '已取消';
    }
  })();

  return (
    <section
      className="distill-subview material-inspector-drawer"
      role="region"
      aria-label="素材详情子视图"
      data-testid="task-material-drawer"
      data-subview="material-inspector"
    >
      <header className="material-inspector-header">
        <div className="material-inspector-identity">
          <button
            type="button"
            className="ghost-button compact distill-back-button"
            onClick={onClose}
            data-testid="back-to-task-queue"
            aria-label="返回任务队列"
          >
            <ArrowLeftIcon size={14} />
            <span>返回任务队列</span>
          </button>
          <div className="material-inspector-title-block">
            <div className="material-inspector-title-line">
              <h1 className="material-inspector-title">
                {snapshot ? cleanTaskDisplayTitle(snapshot.title) : '素材详情加载中…'}
              </h1>
              {snapshot ? (
                <span
                  className={`task-status-badge is-${
                    snapshot.status === 'preparing' &&
                    snapshot.kind === 'web_distill' &&
                    snapshot.interruptedAt
                      ? 'paused'
                      : snapshot.status
                  }`}
                  data-testid="inspector-status-badge"
                >
                  {statusText}
                </span>
              ) : null}
            </div>
            {snapshot ? (
              <p className="material-source-line" data-testid="inspector-source-line">
                {sourceInfoParts.join(' · ')}
              </p>
            ) : null}
            {snapshot?.kind === 'local_video' && snapshot.sourceVideoMissing ? (
              <span
                className="material-source-warning"
                role="status"
                data-testid="source-video-missing"
              >
                <WarningIcon size={13} />
                <span>原视频文件不可用</span>
              </span>
            ) : null}
          </div>
        </div>
        <div className="material-inspector-head-actions">
          {snapshot?.kind === 'local_video' && snapshot.sourceVideoMissing && onRelinkLocalVideo ? (
            <button
              type="button"
              className="paper-button compact fixed-size-btn"
              disabled={relinking}
              aria-busy={relinking}
              onClick={() => void handleRelinkVideo()}
              data-testid="inspector-relink-video"
            >
              <FixedLabelButtonContent
                active={relinking}
                idle={<span>重新定位视频</span>}
                busy={<span>定位中…</span>}
              />
            </button>
          ) : snapshot?.kind === 'local_video' && !snapshot.sourceVideoMissing && onVideoAction ? (
            <button
              type="button"
              className="paper-button compact material-source-action"
              onClick={() => void handleVideoAction('open')}
              data-testid="inspector-open-video"
            >
              <PlayIcon size={14} />
              <span>打开原视频</span>
            </button>
          ) : snapshot?.kind === 'web_distill' && snapshot.sourceUrl && onOpenCourse ? (
            <button
              type="button"
              className="paper-button compact material-source-action"
              onClick={() => void handleOpenInWorkbench()}
              data-testid="inspector-open-web"
            >
              <OpenExternalIcon size={14} />
              <span>在工作台打开</span>
            </button>
          ) : null}

          <button
            type="button"
            className={`icon-button material-refresh-btn${loading ? ' is-refreshing' : ''}`}
            title="刷新快照"
            aria-label="刷新快照"
            disabled={!onRefresh || loading}
            onClick={() => {
              if (onRefresh) void onRefresh();
            }}
            data-testid="inspector-refresh"
          >
            <RefreshIcon size={15} />
          </button>

          <div className="task-overflow material-head-overflow" ref={overflowWrapRef}>
            <button
              ref={overflowBtnRef}
              type="button"
              className={`icon-button task-overflow-btn${menuOpen ? ' is-open' : ''}`}
              aria-label="素材详情更多操作"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => {
                if (menuOpen) closeOverflowMenu(false);
                else openOverflowMenu();
              }}
              onKeyDown={(event) => {
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault();
                  if (!menuOpen) openOverflowMenu();
                  const direction = event.key === 'ArrowDown' ? 'first' : 'last';
                  setTimeout(() => focusMenuItem(direction), 0);
                }
              }}
              data-testid="inspector-overflow-btn"
            >
              <MoreIcon size={15} />
            </button>
            <div
              ref={overflowMenuRef}
              className={`task-overflow-menu${menuOpen ? ' is-open' : ''}${menuPlacement?.placement === 'top' ? ' is-flipped-up' : ''}`}
              style={
                menuOpen && menuPlacement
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
              aria-label="素材详情更多操作"
              aria-hidden={!menuOpen}
              data-testid="inspector-overflow-menu"
            >
              {snapshot ? (
                <button
                  type="button"
                  role="menuitem"
                  className="task-overflow-item"
                  data-testid="open-add-frame"
                  onClick={() => {
                    setMenuOpen(false);
                    setAddFormOpen(true);
                    setAddError(null);
                  }}
                >
                  + 补充画面
                </button>
              ) : null}
              {snapshot && onRunOfflineAsr && canRunAsr ? (
                <button
                  type="button"
                  role="menuitem"
                  className="task-overflow-item"
                  disabled={runningAsr}
                  aria-busy={runningAsr}
                  onClick={() => {
                    setMenuOpen(false);
                    onRunOfflineAsr(snapshot.taskId);
                  }}
                  data-testid="inspector-run-asr"
                >
                  <WaveIcon size={14} />
                  <span>{runningAsr ? '转写中…' : '立即转写'}</span>
                </button>
              ) : null}
              {snapshot && onCopyAgent && effectiveTaskStatus === 'ready_for_agent' ? (
                <button
                  type="button"
                  role="menuitem"
                  className="task-overflow-item"
                  onClick={() => {
                    setMenuOpen(false);
                    onCopyAgent();
                  }}
                  data-testid="inspector-copy-agent"
                >
                  复制给 Agent
                </button>
              ) : null}
              {snapshot?.kind === 'local_video' && onVideoAction ? (
                <button
                  type="button"
                  role="menuitem"
                  className="task-overflow-item"
                  onClick={() => void handleVideoAction('reveal')}
                  data-testid="inspector-reveal-video"
                >
                  <FolderOpenIcon size={14} />
                  <span>{desktopShortcutLabels().revealShow}原视频</span>
                </button>
              ) : null}
              {snapshot?.kind === 'web_distill' && snapshot.webJumpSupported && onOpenWebSource ? (
                <button
                  type="button"
                  role="menuitem"
                  className="task-overflow-item"
                  onClick={() => void handleOpenWebSource()}
                  data-testid="inspector-open-external"
                >
                  <OpenExternalIcon size={14} />
                  <span>在外部浏览器打开</span>
                </button>
              ) : null}
              {snapshot && onGenerateAiDraft && effectiveTaskStatus === 'ready_for_agent' ? (
                <button
                  type="button"
                  role="menuitem"
                  className="task-overflow-item"
                  disabled={!canGenerateAiDraft || generatingAiDraft}
                  aria-busy={generatingAiDraft}
                  onClick={() => {
                    setMenuOpen(false);
                    onGenerateAiDraft(snapshot.taskId);
                  }}
                  title={
                    canGenerateAiDraft
                      ? '使用自配模型生成私有 AI 初稿（审阅后再发布）'
                      : '请先在设置中配置 OpenAI 兼容模型'
                  }
                  data-testid="inspector-ai-draft"
                >
                  <SparklesIcon size={14} />
                  <span>{generatingAiDraft ? '生成中…' : 'AI 私有初稿'}</span>
                </button>
              ) : null}
              {snapshot ? (
                <button
                  type="button"
                  role="menuitem"
                  className="task-overflow-item"
                  onClick={() => {
                    setMenuOpen(false);
                    setTechModalOpen(true);
                  }}
                  data-testid="inspector-tech-details"
                >
                  <SlidersIcon size={14} />
                  <span>查看技术元数据</span>
                </button>
              ) : null}
            </div>
          </div>
        </div>
      </header>

      {loading && !snapshot ? (
        <div className="material-inspector-loading">正在读取截图、语音转写与伴看笔记…</div>
      ) : error && !snapshot ? (
        <div
          className="vault-conflict-box material-inspector-error"
          role="alert"
          data-testid="inspector-error"
        >
          <p>读取任务素材失败：{error}</p>
          {onRefresh ? (
            <button
              type="button"
              className="paper-button compact"
              onClick={() => void onRefresh()}
              data-testid="inspector-retry"
            >
              重试
            </button>
          ) : null}
        </div>
      ) : snapshot && !snapshot.ok ? (
        <div className="vault-conflict-box" role="alert">
          无法读取本任务素材：{snapshot.error || '任务不存在或素材已移除'}
        </div>
      ) : snapshot ? (
        <>
          <div className="material-stat-strip" data-testid="material-stat-strip">
            <div className="material-stat-cell">
              <span className="material-stat-label">关键画面</span>
              <strong className="material-stat-value">{totalFrames} 张</strong>
            </div>
            <div className="material-stat-cell">
              <span className="material-stat-label">语音转写</span>
              <strong className="material-stat-value">{totalTranscripts} 条</strong>
            </div>
            <div className="material-stat-cell">
              <span className="material-stat-label">录音时长</span>
              <strong className="material-stat-value">{audioDurationLabel || '—'}</strong>
            </div>
            <div className="material-stat-cell">
              <span className="material-stat-label">视频时长</span>
              <strong className="material-stat-value">{videoDurationLabel || '—'}</strong>
            </div>
          </div>

          <div className="material-inspector-tabs" role="tablist" aria-label="素材视图切换">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'frames'}
              className={`material-underline-tab${tab === 'frames' ? ' is-active' : ''}`}
              onClick={() => setTab('frames')}
              data-testid="inspector-tab-frames"
            >
              <FilmIcon size={13} />
              关键画面 ({totalFrames})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'transcripts'}
              className={`material-underline-tab${tab === 'transcripts' ? ' is-active' : ''}`}
              onClick={() => setTab('transcripts')}
              data-testid="inspector-tab-transcripts"
            >
              <WaveIcon size={13} />
              语音转写 ({totalTranscripts})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'note'}
              className={`material-underline-tab${tab === 'note' ? ' is-active' : ''}`}
              onClick={() => setTab('note')}
              data-testid="inspector-tab-note"
            >
              <NotesIcon size={13} />
              伴看笔记与覆盖率
            </button>
          </div>

          {tab === 'frames' ? (
            <div
              className={`gallery-selection-toolbar${multiSelectMode ? ' is-multi-select' : ''}`}
              role="toolbar"
              aria-label="画面选择工具"
              data-testid="gallery-selection-toolbar"
            >
              <span className="gallery-selection-hint" data-testid="gallery-selection-hint">
                {multiSelectMode ? `已选 ${selectedCardIds.size} 张` : '点左上角勾选框批量管理画面'}
              </span>
              <div className="gallery-tab-actions">
                {multiSelectMode ? (
                  <>
                    <button
                      type="button"
                      className="ghost-button compact"
                      onClick={() =>
                        setSelectedCardIds(
                          new Set(visibleItems.map((item) => item.frame.cardId))
                        )
                      }
                    >
                      全选
                    </button>
                    <button
                      type="button"
                      className="ghost-button compact"
                      data-testid="gallery-clear-selection"
                      onClick={() => {
                        setSelectedCardIds(new Set());
                        selectionAnchorCardId.current = null;
                        setConfirmBatchDelete(false);
                      }}
                    >
                      清空
                    </button>
                    {renderMarkMenu('batch', [...selectedCardIds])}
                    {onDeleteFrame || onDeleteFrames ? (
                      <StableActionButton
                        className="paper-button compact danger"
                        idleLabel={`批量删除已选 (${selectedCardIds.size})`}
                        busyLabel={`删除中… (${selectedCardIds.size})`}
                        reserveLabels={['批量删除已选 (999)', '删除中… (999)']}
                        phase={batchDeleting ? 'busy' : 'idle'}
                        disabled={selectedCardIds.size === 0 || batchDeleting}
                        onClick={() => setConfirmBatchDelete(true)}
                        data-testid="batch-delete-selected"
                      />
                    ) : null}
                  </>
                ) : null}
                <StableActionButton
                  className={`paper-button compact gallery-hide-waste-btn${wasteFilter.isHiding ? ' is-active' : ''}`}
                  idleLabel={
                    wasteFilter.isHiding
                      ? `显示全部 (已藏 ${wasteFilter.hiddenCount})`
                      : `隐藏废帧 (${wasteFilter.wasteCount})`
                  }
                  reserveLabels={[
                    `隐藏废帧 (${wasteFilter.wasteCount})`,
                    `显示全部 (已藏 ${wasteFilter.wasteCount})`
                  ]}
                  aria-pressed={wasteFilter.isHiding}
                  disabled={wasteFilter.wasteCount === 0 && !wasteFilter.isHiding}
                  title={
                    wasteFilter.wasteCount === 0
                      ? '当前没有已标记的废帧或重复帧'
                      : wasteFilter.isHiding
                        ? '点击重新显示全部画面（原图未删除）'
                        : '仅在画廊视图隐藏废帧与重复帧，不删除原图'
                  }
                  onClick={toggleHideWaste}
                  data-testid="toggle-hide-waste-frames"
                />
                <StableActionButton
                  className={`paper-button compact${multiSelectMode ? ' primary' : ''}`}
                  idleLabel={multiSelectMode ? '退出多选' : '多选管理'}
                  reserveLabels={['多选管理', '退出多选']}
                  aria-pressed={multiSelectMode}
                  onClick={() => {
                    if (multiSelectMode) {
                      setMultiSelectMode(false);
                      setSelectedCardIds(new Set());
                      selectionAnchorCardId.current = null;
                    } else {
                      setMultiSelectMode(true);
                    }
                    setConfirmBatchDelete(false);
                    setConfirmDeleteCardId(null);
                  }}
                  data-testid="toggle-gallery-multi-select"
                />
              </div>
            </div>
          ) : null}

          {tab === 'frames' ? (
            <div
              className={`gallery-subview-body${multiSelectMode ? ' has-multi-select-bar' : ''}`}
              data-testid="gallery-subview-body"
            >
              <div className="gallery-window-bar" data-testid="gallery-window-bar">
                <div className="gallery-window-meta">
                  <span className="gallery-range-label mono" data-testid="gallery-range-label">
                    {galleryRangeLabel}
                  </span>
                  {windowTimeSpan ? (
                    <span className="gallery-time-span mono" data-testid="gallery-time-span">
                      · {windowTimeSpan}
                    </span>
                  ) : null}
                </div>
                <div className="gallery-window-controls">
                  <input
                    type="range"
                    className="gallery-window-range"
                    aria-label="画面窗口进度条"
                    min={0}
                    max={maxWindowStart}
                    step={1}
                    value={galleryWindow.windowStart}
                    disabled={maxWindowStart === 0}
                    onChange={(e) => setWindowStart(Number(e.target.value))}
                    data-testid="gallery-window-slider"
                  />
                  <div className="gallery-window-buttons">
                    <button
                      type="button"
                      className="ghost-button compact gallery-nav-btn"
                      disabled={galleryWindow.windowStart === 0}
                      onClick={() => setWindowStart(0)}
                      data-testid="gallery-window-first"
                    >
                      开头
                    </button>
                    <button
                      type="button"
                      className="ghost-button compact gallery-nav-btn"
                      disabled={galleryWindow.windowStart === 0}
                      onClick={() =>
                        setWindowStart((start) =>
                          nextWindowStart(start, 'prev', visibleFrameCount, GALLERY_WINDOW_SIZE)
                        )
                      }
                      data-testid="gallery-window-prev"
                    >
                      上一组
                    </button>
                    <button
                      type="button"
                      className="ghost-button compact gallery-nav-btn"
                      disabled={galleryWindow.windowStart >= maxWindowStart}
                      onClick={() =>
                        setWindowStart((start) =>
                          nextWindowStart(start, 'next', visibleFrameCount, GALLERY_WINDOW_SIZE)
                        )
                      }
                      data-testid="gallery-window-next"
                    >
                      下一组
                    </button>
                    <button
                      type="button"
                      className="ghost-button compact gallery-nav-btn"
                      disabled={galleryWindow.windowStart >= maxWindowStart}
                      onClick={() => setWindowStart(maxWindowStart)}
                      data-testid="gallery-window-last"
                    >
                      末尾
                    </button>
                  </div>
                </div>
              </div>

              {frames.length === 0 ? (
                <div className="material-empty-box">
                  当前任务还没有可展示的画面截图。可在右上角更多操作中选择「补充画面」手动添加关键截图。
                </div>
              ) : visibleItems.length === 0 && wasteFilter.isHiding ? (
                <div
                  className="material-empty-box gallery-all-hidden-empty"
                  data-testid="gallery-all-hidden-empty"
                >
                  <p>当前所有画面均已标为废帧并隐藏</p>
                  <button
                    type="button"
                    className="paper-button compact"
                    onClick={() => setHideWaste(false)}
                    data-testid="show-all-hidden-frames"
                  >
                    显示全部画面
                  </button>
                </div>
              ) : (
                <div className="material-frame-grid" data-testid="inspector-frame-grid">
                  {galleryWindow.visibleFrames.map((item, localIdx) => {
                    const visibleIdx = galleryWindow.windowStart + localIdx;
                    const { frame, globalIndex, frameNumber, mark } = item;
                    const checked = selectedCardIds.has(frame.cardId);
                    const showCheckbox = multiSelectMode || checked || selectedCardIds.size > 0;
                    const thumbTitle =
                      multiSelectMode || selectedCardIds.size > 0
                        ? '点击选择画面，Shift 点击连续选择'
                        : mark.tooltip
                          ? `${mark.tooltip} · 点击放大查看原图`
                          : '点击放大查看清晰原图（支持 ← / → 连续翻页）';
                    return (
                      <article
                        key={frame.cardId}
                        className={`material-frame-card${checked ? ' is-selected' : ''}${mark.cardClassName ? ` ${mark.cardClassName}` : ''}`}
                        data-card-id={frame.cardId}
                        data-global-index={globalIndex}
                        data-mark-state={mark.visualState}
                        data-mark-source={mark.source}
                        onClick={(event) => {
                          if (
                            (multiSelectMode || selectedCardIds.size > 0) &&
                            !(event.target as HTMLElement).closest(
                              'button, input, label, [role=dialog]'
                            )
                          )
                            selectFrame(visibleIdx, event.shiftKey);
                        }}
                        data-testid="gallery-frame-card"
                      >
                        <button
                          type="button"
                          className="material-frame-thumb-btn"
                          onClick={(event) => {
                            event.stopPropagation();
                            if (multiSelectMode || selectedCardIds.size > 0)
                              selectFrame(visibleIdx, event.shiftKey);
                            else moveLightbox(visibleIdx);
                          }}
                          title={thumbTitle}
                        >
                          {frame.imageUrl && frame.fileExists ? (
                            <img
                              src={frame.imageUrl}
                              alt={`${frame.anchorLabel || '画面'} 截图`}
                              className="material-frame-img"
                              loading="lazy"
                              decoding="async"
                            />
                          ) : (
                            <div className="material-frame-missing">原图文件不存在</div>
                          )}
                          {frame.anchorLabel ? (
                            <span className="material-frame-time mono">{frame.anchorLabel}</span>
                          ) : null}
                          <span className="material-frame-index mono">
                            <span>#{frameNumber}</span>
                            {mark.badgeText ? (
                              <span className={mark.badgeClassName} data-testid="frame-mark-badge">
                                {mark.badgeText}
                              </span>
                            ) : null}
                            {mark.duplicateHintText ? (
                              <span className="frame-mark-dup-ref" data-testid="frame-mark-dup-ref">
                                {mark.duplicateHintText}
                              </span>
                            ) : null}
                          </span>
                        </button>
                        {showCheckbox ? (
                          <label
                            className="material-frame-select"
                            onClick={(event) => event.stopPropagation()}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onClick={(event) => {
                                checkboxShiftRef.current = event.shiftKey;
                              }}
                              onChange={(event) =>
                                selectFrame(
                                  visibleIdx,
                                  consumeCheckboxShift(
                                    (event?.nativeEvent as MouseEvent | undefined)?.shiftKey ===
                                      true
                                  )
                                )
                              }
                              aria-label={`选择第 ${frameNumber} 张画面`}
                              data-testid={`select-frame-${frame.cardId}`}
                            />
                            <span
                              className={`material-select-glyph${checked ? ' is-checked' : ''}`}
                              aria-hidden="true"
                            >
                              {checked ? (
                                <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
                                  <path
                                    d="M3.5 8.5 6.5 11.5 12.5 4.5"
                                    stroke="currentColor"
                                    strokeWidth="2"
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                  />
                                </svg>
                              ) : null}
                            </span>
                          </label>
                        ) : (
                          <button
                            type="button"
                            className="material-frame-select material-frame-select-btn"
                            onClick={(event) => {
                              event.stopPropagation();
                              selectFrame(visibleIdx, event.shiftKey);
                            }}
                            title="勾选以批量管理画面"
                            aria-label={`勾选第 ${frameNumber} 张画面`}
                            aria-pressed={checked}
                            data-testid={`toggle-select-dot-${frame.cardId}`}
                          >
                            <span className="material-select-glyph" aria-hidden="true" />
                          </button>
                        )}
                        <div className="material-frame-foot">
                          <span className="material-frame-source" title={frame.sourceLabel}>
                            {frame.sourceLabel}
                          </span>
                          {onDeleteFrame ? (
                            <span className="material-frame-delete-slot">
                              {deletingCardId === frame.cardId ? (
                                <span className="frame-deleting-label mono">删除中…</span>
                              ) : (
                                <button
                                  type="button"
                                  className="icon-button danger"
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    setConfirmDeleteCardId((prev) =>
                                      prev === frame.cardId ? null : frame.cardId
                                    );
                                  }}
                                  title="从素材中删除这张画面"
                                  aria-label="从素材中删除这张画面"
                                >
                                  <TrashIcon size={12} />
                                </button>
                              )}
                            </span>
                          ) : null}
                        </div>
                        {frame.note ? <p className="material-frame-note">{frame.note}</p> : null}
                        {confirmDeleteCardId === frame.cardId && deletingCardId !== frame.cardId ? (
                          <div
                            className="frame-delete-popover"
                            role="dialog"
                            aria-label="确认删除这张画面"
                            data-testid={`delete-popover-${frame.cardId}`}
                            onClick={(event) => event.stopPropagation()}
                          >
                            <p>移除这张画面？</p>
                            <div className="frame-delete-popover-actions">
                              <button
                                type="button"
                                className="paper-button compact danger fixed-width-chip"
                                onClick={() => void handleConfirmDeleteFrame(frame.cardId)}
                              >
                                确认删帧
                              </button>
                              <button
                                type="button"
                                className="ghost-button compact"
                                onClick={() => setConfirmDeleteCardId(null)}
                              >
                                取消
                              </button>
                            </div>
                          </div>
                        ) : null}
                      </article>
                    );
                  })}
                </div>
              )}
            </div>
          ) : null}

          {tab === 'transcripts' ? (
            transcripts.length === 0 ? (
              <div className="material-empty-box">
                <p>
                  {summary && summary.audioRecordedSeconds > 0
                    ? `已录制 ${formatCoverageClock(summary.audioRecordedSeconds)} 音频，尚未转为文字。`
                    : '本任务暂无语音转写记录。'}
                </p>
                {onRunOfflineAsr && canRunAsr ? (
                  <button
                    type="button"
                    className="paper-button primary compact fixed-size-btn"
                    disabled={runningAsr}
                    aria-busy={runningAsr}
                    onClick={() => onRunOfflineAsr(snapshot.taskId)}
                    data-testid="transcripts-run-asr"
                  >
                    <FixedLabelButtonContent
                      active={runningAsr}
                      idle={<span>立即转写补全</span>}
                      busy={<span>正在转写…</span>}
                    />
                  </button>
                ) : null}
              </div>
            ) : (
              <TranscriptTabView
                snapshot={snapshot}
                transcripts={filteredTranscripts}
                loadedCount={transcripts.length}
                totalCount={totalTranscripts}
                query={transcriptQuery}
                onQueryChange={(query) =>
                  dispatchTranscriptSearch({
                    type: 'set-query',
                    taskId: transcriptTaskKey,
                    query
                  })
                }
                onJump={onOpenCourse ? (line) => void handleTranscriptJump(line) : undefined}
                onCopy={(line) => void handleCopyTranscript(line)}
                jumpingLineId={jumpingTranscriptId}
                copyingLineId={copyingTranscriptId}
                canRunAsr={canRunAsr}
                runningAsr={runningAsr}
                onRunOfflineAsr={
                  onRunOfflineAsr ? () => onRunOfflineAsr(snapshot.taskId) : undefined
                }
              />
            )
          ) : null}

          {tab === 'note' ? (
            <div className="material-note-coverage-wrap">
              {coverage && coverage.durationSeconds && coverage.durationSeconds > 0 ? (
                <div className="coverage-visual-box" data-testid="coverage-visual-box">
                  <div className="coverage-visual-head">
                    <strong>
                      音频时间轴覆盖率：{formatCoveragePercent(coverage.coverageRatio)}
                    </strong>
                    <span className="mono">
                      总时长 {formatCoverageClock(coverage.durationSeconds)} · 已采画面{' '}
                      {anchorDistribution.points.length} 张
                    </span>
                  </div>
                  {!anchorDistribution.hasAudioCoverage ? (
                    <p
                      className="coverage-no-audio-note"
                      data-testid="coverage-no-audio-note"
                      role="status"
                    >
                      当前尚无音频覆盖区间（已用淡色刻度点标出 {anchorDistribution.points.length}{' '}
                      处已采画面分布，可对照画面核对补录需求）。
                    </p>
                  ) : null}
                  <div
                    className="coverage-timeline-bar"
                    aria-label="音频覆盖与已采画面分布时间轴"
                    data-testid="coverage-timeline-bar"
                  >
                    {coverage.audioCoveredRanges.map(([start, end], i) => {
                      const total = coverage.durationSeconds || 1;
                      const left = Math.max(0, Math.min(100, (start / total) * 100));
                      const width = Math.max(
                        0.8,
                        Math.min(100 - left, ((end - start) / total) * 100)
                      );
                      return (
                        <span
                          key={`${start}-${end}-${i}`}
                          className="coverage-segment is-covered"
                          style={{ left: `${left}%`, width: `${width}%` }}
                          title={`已覆盖 ${formatCoverageClock(start)}–${formatCoverageClock(end)}`}
                        />
                      );
                    })}
                    {anchorDistribution.points.map((sec, index) => {
                      const left = Math.max(
                        0,
                        Math.min(100, (sec / anchorDistribution.durationSeconds) * 100)
                      );
                      return (
                        <span
                          key={`frame-anchor-${index}`}
                          className="coverage-frame-tick"
                          style={{ left: `${left}%` }}
                          title={`已采画面 ${formatCoverageClock(sec)}`}
                          data-testid="coverage-frame-tick"
                        />
                      );
                    })}
                  </div>
                  <div className="coverage-legend">
                    <span>
                      <i className="coverage-legend-swatch is-audio" />
                      音频已覆盖区间
                    </span>
                    <span>
                      <i className="coverage-legend-swatch is-frame" />
                      已采画面位置
                    </span>
                  </div>
                  {coverage.missingGaps.length > 0 ? (
                    <ul className="coverage-gap-list">
                      {coverage.missingGaps.map((gap) => (
                        <li key={gap.id} className="coverage-gap-row">
                          <span className="mono">
                            未覆盖 {formatCoverageClock(gap.startSeconds)} –{' '}
                            {formatCoverageClock(gap.endSeconds)}（约{' '}
                            {Math.round(gap.durationSeconds)} 秒）
                          </span>
                          {coverage.canBackfill && onStartBackfill ? (
                            <button
                              type="button"
                              className="paper-button compact fixed-size-btn backfill-btn"
                              disabled={startingGapId === gap.id}
                              aria-busy={startingGapId === gap.id}
                              onClick={() => {
                                setStartingGapId(gap.id);
                                void Promise.resolve(
                                  onStartBackfill({
                                    taskId: snapshot.taskId,
                                    gapStartSeconds: gap.startSeconds,
                                    gapEndSeconds: gap.endSeconds
                                  })
                                )
                                  .catch(() => undefined)
                                  .finally(() => setStartingGapId(null));
                              }}
                            >
                              <FixedLabelButtonContent
                                active={startingGapId === gap.id}
                                idle={<span>定向补录这段</span>}
                                busy={<span>启动中…</span>}
                              />
                            </button>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}

              {snapshot.foregroundNote?.markdown?.trim() ? (
                <div className="material-fg-note-box">
                  <div className="material-fg-note-head">
                    <strong>关联的前台伴看笔记（将与本任务一起提供给 Agent）</strong>
                  </div>
                  <div className="md-preview">
                    {renderPaperMarkdown(snapshot.foregroundNote.markdown)}
                  </div>
                </div>
              ) : (
                <p className="material-empty-inline">暂无前台伴看笔记。</p>
              )}
            </div>
          ) : null}
        </>
      ) : (
        <div className="material-inspector-loading">正在准备素材详情视图…</div>
      )}

      {/* Detached Fixed Confirm Overlay for Batch Frame Deletion (Astra R1 P1-11) */}
      {confirmBatchDelete && selectedCardIds.size > 0 && snapshot ? (
        <div
          className="distill-modal-overlay distill-modal-overlay-top"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !batchDeleting) {
              setConfirmBatchDelete(false);
            }
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget && !batchDeleting) {
              setConfirmBatchDelete(false);
            }
          }}
          data-testid="batch-delete-confirm-overlay"
        >
          <div
            className="distill-modal-card distill-modal-compact"
            role="alertdialog"
            aria-modal="true"
            aria-label="确认批量删除画面"
            data-testid="batch-delete-confirm-modal"
          >
            <div className="drawer-head">
              <h2>确认批量移除画面</h2>
              <button
                type="button"
                className="icon-button"
                disabled={batchDeleting}
                onClick={() => setConfirmBatchDelete(false)}
                aria-label="关闭批量删除确认"
              >
                <CloseIcon size={13} />
              </button>
            </div>
            <p className="gallery-batch-confirm-desc">
              将从本任务待蒸馏素材中移除已选的 <strong>{selectedCardIds.size}</strong>{' '}
              张画面（不影响原始视频文件）。
            </p>
            <div className="card-actions">
              <StableActionButton
                className="paper-button compact danger"
                idleLabel={`确认删除 (${selectedCardIds.size})`}
                busyLabel={`删除中… (${selectedCardIds.size})`}
                reserveLabels={['确认删除 (999)', '删除中… (999)']}
                phase={batchDeleting ? 'busy' : 'idle'}
                disabled={batchDeleting}
                onClick={() => void handleBatchDelete()}
                data-testid="confirm-batch-delete-frames"
              />
              <button
                type="button"
                className="ghost-button compact"
                disabled={batchDeleting}
                onClick={() => setConfirmBatchDelete(false)}
                data-testid="cancel-batch-delete-frames"
              >
                取消
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Compact Fixed Modal for Supplementing a Frame */}
      {addFormOpen && snapshot ? (
        <div
          className="distill-modal-overlay distill-modal-overlay-top"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeAddForm();
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget) closeAddForm();
          }}
          data-testid="add-frame-overlay"
        >
          <div
            className="distill-modal-card distill-modal-compact"
            role="dialog"
            aria-modal="true"
            aria-label="补充画面"
            data-testid="add-frame-dialog"
          >
            <div className="drawer-head">
              <h2>补充画面</h2>
              <button
                type="button"
                className="icon-button"
                onClick={closeAddForm}
                disabled={submittingAddFrame}
                aria-label="关闭补充画面"
              >
                <CloseIcon size={13} />
              </button>
            </div>
            <form className="add-frame-form" onSubmit={(e) => void handleSubmitAddFrame(e)}>
              <label className="field-stack">
                <span>本地图片（PNG / JPG / WebP，≤ 10 MiB）</span>
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={handlePickAddFile}
                  data-testid="add-frame-file-input"
                />
              </label>
              {addFile ? (
                <p className="add-frame-file-meta mono">
                  已选：{addFile.name}（{(addFile.size / 1024).toFixed(1)} KB）
                </p>
              ) : null}
              <label className="field-stack">
                <span>来源时刻（可选，mm:ss，如 02:15）</span>
                <input
                  className="paper-input mono"
                  type="text"
                  placeholder="留空则追加到末尾"
                  value={addAnchor}
                  onChange={(e) => setAddAnchor(e.target.value)}
                  data-testid="add-frame-anchor-input"
                />
              </label>
              <label className="field-stack">
                <span>画面说明（可选）</span>
                <input
                  className="paper-input"
                  type="text"
                  placeholder="例如：补写的关键公式推导"
                  value={addNote}
                  onChange={(e) => setAddNote(e.target.value)}
                  data-testid="add-frame-note-input"
                />
              </label>
              {addError ? (
                <p className="add-frame-error" role="alert" data-testid="add-frame-error">
                  {addError}
                </p>
              ) : null}
              <div className="card-actions">
                <button
                  type="submit"
                  className="paper-button primary compact fixed-size-btn submit-frame-btn"
                  disabled={submittingAddFrame}
                  aria-busy={submittingAddFrame}
                  data-testid="submit-add-frame"
                >
                  <FixedLabelButtonContent
                    active={submittingAddFrame}
                    idle={<span>提交</span>}
                    busy={<span>提交中…</span>}
                  />
                </button>
                <button
                  type="button"
                  className="ghost-button compact"
                  disabled={submittingAddFrame}
                  onClick={closeAddForm}
                >
                  取消
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {techModalOpen && summary ? (
        <div
          className="distill-modal-overlay distill-modal-overlay-top"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setTechModalOpen(false);
          }}
          data-testid="inspector-tech-modal-overlay"
        >
          <div
            className="distill-modal-card distill-modal-compact"
            role="dialog"
            aria-modal="true"
            aria-label="技术元数据"
            data-testid="inspector-tech-modal"
          >
            <div className="drawer-head">
              <h2>技术元数据</h2>
              <button
                type="button"
                className="icon-button"
                onClick={() => setTechModalOpen(false)}
                aria-label="关闭技术元数据"
              >
                <CloseIcon size={13} />
              </button>
            </div>
            <p className="ingest-desc">以下为素材采样与素材包绑定的原始技术说明，仅供排查使用。</p>
            <pre className="agent-code task-tech-modal-pre">
              {summary.technicalDetail || '暂无技术元数据'}
            </pre>
          </div>
        </div>
      ) : null}

      {/* Full-Resolution Paper Lightbox (visible frame sequence + global #N reference) */}
      {activeLightboxFrame && activeLightboxItem && activeLightboxMark ? (
        <div
          ref={lightboxBackdropRef}
          className="cmd-palette-backdrop distill-lightbox-backdrop"
          role="presentation"
          data-top-modal="true"
          onMouseDown={(event) => {
            if (
              event.target === event.currentTarget &&
              (isTopModal(MATERIAL_LIGHTBOX_MODAL_ID) || getTopModalCount() === 0)
            ) {
              setLightboxTarget(null);
            }
          }}
          data-testid="lightbox-backdrop"
        >
          <div
            ref={lightboxRef}
            tabIndex={-1}
            className="material-lightbox-modal"
            role="dialog"
            aria-modal="true"
            aria-label="放大查看画面截图"
            data-testid="material-lightbox"
          >
            <div className="material-lightbox-bar">
              <span className="mono" data-testid="lightbox-counter">
                {(activeLightboxIdx ?? 0) + 1} / {visibleFrameCount}
                {wasteFilter.isHiding ? ` (#${activeLightboxItem.frameNumber})` : ''}
                {activeLightboxFrame.anchorLabel
                  ? ` · ${activeLightboxFrame.anchorLabel}`
                  : ''} · {activeLightboxFrame.sourceLabel}
              </span>
              <div className="material-lightbox-controls">
                {renderMarkMenu(
                  'single',
                  [activeLightboxFrame.cardId],
                  activeLightboxFrame.userFrameValue
                )}
                {visibleFrameCount > 1 ? (
                  <>
                    <button
                      type="button"
                      className="ghost-button compact"
                      onClick={() => stepLightbox(-1)}
                      data-testid="lightbox-prev"
                    >
                      上一张 ←
                    </button>
                    <button
                      type="button"
                      className="ghost-button compact"
                      onClick={() => stepLightbox(1)}
                      data-testid="lightbox-next"
                    >
                      下一张 →
                    </button>
                  </>
                ) : null}
                {snapshot?.kind === 'local_video' && onVideoAction ? (
                  <button
                    type="button"
                    className="ghost-button compact"
                    onClick={() => void handleVideoAction('open')}
                    data-testid="lightbox-open-video"
                  >
                    <PlayIcon size={13} />
                    <span>打开原视频</span>
                  </button>
                ) : null}
                {snapshot?.kind === 'web_distill' &&
                snapshot.webJumpSupported &&
                onOpenWebSource ? (
                  <>
                    <button
                      type="button"
                      className="ghost-button compact"
                      onClick={() =>
                        void handleOpenWebSource({
                          seconds: activeLightboxFrame.anchorSeconds ?? undefined,
                          cardId: activeLightboxFrame.cardId,
                          anchorLabel: activeLightboxFrame.anchorLabel || undefined
                        })
                      }
                      data-testid="lightbox-open-web-frame"
                    >
                      <OpenExternalIcon size={13} />
                      <span>在原网页跳至此帧</span>
                    </button>
                    {onOpenCourse && snapshot.sourceUrl ? (
                      <button
                        type="button"
                        className="ghost-button compact"
                        onClick={() =>
                          void handleOpenInWorkbench(activeLightboxFrame.anchorSeconds)
                        }
                        data-testid="lightbox-open-in-workbench"
                      >
                        <MonitorPlayIcon size={13} />
                        <span>在工作台打开</span>
                      </button>
                    ) : null}
                  </>
                ) : null}
                <button
                  type="button"
                  className="icon-button"
                  onClick={() => setLightboxTarget(null)}
                  aria-label="关闭大图预览"
                  data-testid="close-lightbox"
                >
                  <CloseIcon size={14} />
                </button>
              </div>
            </div>
            {activeLightboxMark.lightbox.hasMark ? (
              <div
                className={`material-lightbox-mark-strip is-${activeLightboxMark.lightbox.primaryTone}`}
                data-testid="lightbox-mark-detail"
              >
                <span className="material-lightbox-mark-primary">
                  {activeLightboxMark.lightbox.primaryText}
                </span>
                {activeLightboxMark.lightbox.duplicateTarget ? (
                  <>
                    <span className="material-lightbox-mark-sep" aria-hidden="true">
                      ·
                    </span>
                    <button
                      type="button"
                      className="material-lightbox-dup-link mono"
                      onClick={() =>
                        jumpToGlobalFrame(activeLightboxMark.lightbox.duplicateTarget!.globalIndex)
                      }
                      data-testid="lightbox-duplicate-jump"
                    >
                      同 #{activeLightboxMark.lightbox.duplicateTarget.frameNumber}
                      {activeLightboxMark.lightbox.duplicateTarget.anchorLabel
                        ? ` (${activeLightboxMark.lightbox.duplicateTarget.anchorLabel})`
                        : ''}
                    </button>
                  </>
                ) : activeLightboxMark.lightbox.unresolvedDuplicate ? (
                  <span className="material-lightbox-mark-secondary">· 原帧未在当前画廊</span>
                ) : null}
                {activeLightboxMark.lightbox.secondaryPrefix ? (
                  <span className="material-lightbox-mark-secondary">
                    （{activeLightboxMark.lightbox.secondaryPrefix}
                    {activeLightboxMark.lightbox.secondaryDuplicateTarget ? (
                      <>
                        {' · '}
                        <button
                          type="button"
                          className="material-lightbox-dup-link mono"
                          onClick={() =>
                            jumpToGlobalFrame(
                              activeLightboxMark.lightbox.secondaryDuplicateTarget!.globalIndex
                            )
                          }
                          data-testid="lightbox-duplicate-jump"
                        >
                          同 #{activeLightboxMark.lightbox.secondaryDuplicateTarget.frameNumber}
                        </button>
                      </>
                    ) : null}
                    ）
                  </span>
                ) : null}
              </div>
            ) : null}
            <div className="material-lightbox-stage">
              <img
                src={activeLightboxFrame.imageUrl}
                alt={activeLightboxFrame.anchorLabel || '画面截图原图'}
                className="material-lightbox-img"
              />
            </div>
          </div>
        </div>
      ) : null}
      {markUndo ? (
        <div className="frame-mark-toast" role="status">
          <span>{markUndo.message}</span>
          <button
            type="button"
            onClick={() =>
              void applyMarks(
                markUndo.changes.map(({ cardId, before }) => ({ cardId, value: before })),
                true
              )
            }
          >
            撤销
          </button>
        </div>
      ) : null}
    </section>
  );
}

/**
 * #242 fixed-size state button helper: both idle and busy labels occupy the
 * exact same inline-grid cell (`grid-area: 1 / 1`), so switching states never
 * changes the rendered width or height by even 1px.
 */
export function FixedLabelButtonContent({
  active,
  idle,
  busy
}: {
  active: boolean;
  idle: ReactElement | string;
  busy: ReactElement | string;
}): ReactElement {
  return (
    <span className={`btn-state-swap${active ? ' is-active' : ''}`}>
      <span className="btn-state-layer btn-state-idle" aria-hidden={active || undefined}>
        {idle}
      </span>
      <span className="btn-state-layer btn-state-busy" aria-hidden={!active || undefined}>
        {busy}
      </span>
    </span>
  );
}
