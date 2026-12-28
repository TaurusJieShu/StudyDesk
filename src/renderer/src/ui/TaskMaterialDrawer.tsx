import {
  useCallback,
  useEffect,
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
  lastError?: string;
}

export interface TaskMaterialDrawerProps {
  open: boolean;
  loading: boolean;
  snapshot: TaskMaterialSnapshot | null;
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
  snapshot,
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
  const [windowStart, setWindowStart] = useState(0);
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [techModalOpen, setTechModalOpen] = useState(false);
  const [relinking, setRelinking] = useState(false);
  const [confirmDeleteCardId, setConfirmDeleteCardId] = useState<string | null>(null);
  const [deletingCardId, setDeletingCardId] = useState<string | null>(null);
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const selectionAnchorCardId = useRef<string | null>(null);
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

  const snapshotTaskId = snapshot?.taskId ?? null;
  const snapshotFrameCount = snapshot?.frames.length ?? 0;
  const lightboxOpen = open && lightboxIdx !== null && lightboxIdx < snapshotFrameCount;
  useTopModal({
    id: MATERIAL_LIGHTBOX_MODAL_ID,
    open: lightboxOpen,
    getContainer: () => lightboxRef.current,
    getLayer: () => lightboxBackdropRef.current,
    onClose: () => setLightboxIdx(null)
  });

  useEffect(() => {
    setLightboxIdx(null);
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

  // Keep windowStart valid when frames are added or removed on the same task.
  useEffect(() => {
    setWindowStart((prev) => clampWindowStart(prev, snapshotFrameCount));
  }, [snapshotFrameCount]);

  const lastFrameCountRef = useRef(snapshotFrameCount);

  // When a frame was just added via "+ 补充画面", locate the exact card by its
  // returned `cardId` (Astra R1 P2-1), even if its timestamp places it at index 0
  // among 299 frames. Wait for the refreshed snapshot containing `cardId` rather
  // than jumping blindly to the tail page.
  useEffect(() => {
    if (!pendingLocate || !snapshot) {
      lastFrameCountRef.current = snapshotFrameCount;
      return;
    }
    if (pendingLocate.cardId) {
      const exactIdx = snapshot.frames.findIndex((f) => f.cardId === pendingLocate.cardId);
      if (exactIdx >= 0) {
        lastFrameCountRef.current = snapshotFrameCount;
        setWindowStart(windowStartForIndex(exactIdx, snapshotFrameCount));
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
        lastFrameCountRef.current = snapshotFrameCount;
        setPendingLocate(null);
        onToastRef.current?.(
          'info',
          `画面已补充保存，但当前快照上限为前 ${snapshot.frames.length} 张（共 ${snapshot.totalFrames} 张），新画面位于当前可见范围之外`
        );
      }
      return;
    }
    if (snapshotFrameCount <= lastFrameCountRef.current) {
      if (
        pendingLocate.note &&
        snapshot.frames.some((f) => f.note?.trim() === pendingLocate.note)
      ) {
        const idx = snapshot.frames.findLastIndex((f) => f.note?.trim() === pendingLocate.note);
        if (idx >= 0) setWindowStart(windowStartForIndex(idx, snapshotFrameCount));
        setPendingLocate(null);
      }
      return;
    }
    lastFrameCountRef.current = snapshotFrameCount;
    if (typeof pendingLocate.anchorSeconds === 'number') {
      const targetSec = pendingLocate.anchorSeconds;
      const matchIdx = snapshot.frames.findIndex(
        (f) =>
          typeof f.anchorSeconds === 'number' &&
          Math.abs(f.anchorSeconds - targetSec) < 0.5 &&
          (!pendingLocate.note || f.note?.trim() === pendingLocate.note)
      );
      if (matchIdx >= 0) {
        setWindowStart(windowStartForIndex(matchIdx, snapshotFrameCount));
        setPendingLocate(null);
        return;
      }
    }
    setWindowStart(windowStartForIndex(snapshotFrameCount - 1, snapshotFrameCount));
    setPendingLocate(null);
  }, [pendingLocate, snapshot, snapshotFrameCount]);

  // Clamp lightbox index if snapshot shrank while previewing.
  useEffect(() => {
    if (lightboxIdx !== null && lightboxIdx >= snapshotFrameCount) {
      setLightboxIdx(snapshotFrameCount > 0 ? snapshotFrameCount - 1 : null);
    }
  }, [lightboxIdx, snapshotFrameCount]);

  const moveLightbox = useCallback(
    (nextIdx: number | null): void => {
      setLightboxIdx(nextIdx);
      if (nextIdx !== null && snapshotFrameCount > 0) {
        setWindowStart(windowStartForIndex(nextIdx, snapshotFrameCount));
      }
    },
    [snapshotFrameCount]
  );

  const stepLightbox = useCallback(
    (delta: number): void => {
      const nextIdx = nextLightboxIndex(lightboxIdx, delta, snapshotFrameCount);
      moveLightbox(nextIdx);
    },
    [lightboxIdx, snapshotFrameCount, moveLightbox]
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
      // Audit #07 Wave 1-B: an IME-composed Escape belongs to the input
      // method, never to the drawer/modal close chain.
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        if (
          getTopModalCount() > 0 ||
          (typeof document !== 'undefined' && document.querySelector('[data-top-modal="true"]'))
        ) {
          return;
        }
        event.preventDefault();
        if (lightboxIdx !== null) {
          setLightboxIdx(null);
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
        if (menuOpen) {
          setMenuOpen(false);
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
        lightboxIdx !== null &&
        snapshotFrameCount > 0 &&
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
    lightboxIdx,
    snapshotFrameCount,
    addFormOpen,
    confirmDeleteCardId,
    confirmBatchDelete,
    menuOpen,
    multiSelectMode,
    techModalOpen,
    stepLightbox,
    closeAddForm
  ]);

  const handleConfirmDeleteFrame = useCallback(
    async (cardId: string): Promise<void> => {
      if (!snapshot || !onDeleteFrame || deletingCardId) return;
      const targetIndex = snapshot.frames.findIndex((f) => f.cardId === cardId);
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
          const nextCount = Math.max(0, snapshotFrameCount - 1);
          setWindowStart((start) => clampWindowStart(start, nextCount));
          if (lightboxIdx !== null) {
            const removedGlobalIdx = targetIndex >= 0 ? targetIndex : lightboxIdx;
            moveLightbox(nextCount === 0 ? null : Math.min(removedGlobalIdx, nextCount - 1));
          }
        }
      } finally {
        setDeletingCardId(null);
      }
    },
    [snapshot, onDeleteFrame, deletingCardId, lightboxIdx, snapshotFrameCount, moveLightbox]
  );

  const handleBatchDelete = useCallback(async (): Promise<void> => {
    if (!snapshot || batchDeleting) return;
    const ids = snapshot.frames
      .filter((frame) => selectedCardIds.has(frame.cardId))
      .map((frame) => frame.cardId);
    if (ids.length === 0) return;
    setBatchDeleting(true);
    try {
      let summary: BatchDeleteSummary;
      if (onDeleteFrames) {
        summary = await onDeleteFrames(snapshot.taskId, ids);
      } else if (onDeleteFrame) {
        let okCount = 0;
        let failCount = 0;
        for (const cardId of ids) {
          try {
            const ok = await onDeleteFrame(snapshot.taskId, cardId);
            if (ok) okCount += 1;
            else failCount += 1;
          } catch {
            failCount += 1;
          }
        }
        summary = { okCount, failCount };
      } else {
        return;
      }
      onToast?.(
        summary.failCount > 0 ? 'info' : 'success',
        summary.failCount > 0
          ? `批量删帧完成：成功 ${summary.okCount} 张，失败 ${summary.failCount} 张${summary.lastError ? `（${summary.lastError}）` : ''}`
          : `已批量移除 ${summary.okCount} 张画面`
      );
      setSelectedCardIds(new Set());
      selectionAnchorCardId.current = null;
      setConfirmBatchDelete(false);
      setMultiSelectMode(false);
      setLightboxIdx(null);
      const approxRemaining = Math.max(0, snapshotFrameCount - summary.okCount);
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
    snapshotFrameCount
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

  const frames = snapshot?.frames ?? [];
  const transcripts = snapshot?.transcripts ?? [];
  const summary = snapshot?.summary;
  const galleryWindow = computeGalleryWindow(frames, windowStart, GALLERY_WINDOW_SIZE);
  const maxWindowStart = galleryWindow.maxWindowStart;
  const selectFrame = (index: number, shift: boolean): void => {
    const frame = frames[index];
    if (!frame) return;
    if (shift && selectionAnchorCardId.current !== null) {
      const anchorCardId = selectionAnchorCardId.current;
      setSelectedCardIds((previous) =>
        selectFrameRangeByCardId(
          frames.map((item) => item.cardId),
          previous,
          anchorCardId,
          frame.cardId
        )
      );
    } else {
      toggleCardSelected(frame.cardId);
    }
  };
  const activeLightboxFrame = lightboxIdx !== null ? (frames[lightboxIdx] ?? null) : null;

  const windowTimeSpan = (() => {
    if (galleryWindow.visibleFrames.length === 0) return '';
    const first = galleryWindow.visibleFrames[0]?.anchorSeconds;
    const last = galleryWindow.visibleFrames[galleryWindow.visibleFrames.length - 1]?.anchorSeconds;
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
                  className={`task-status-badge is-${snapshot.status}`}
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
          </div>
        </div>
        <div className="material-inspector-head-actions">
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
          ) : snapshot?.kind === 'web_distill' && snapshot.webJumpSupported && onOpenWebSource ? (
            <button
              type="button"
              className="paper-button compact material-source-action"
              onClick={() => void handleOpenWebSource()}
              data-testid="inspector-open-web"
            >
              <OpenExternalIcon size={14} />
              <span>打开原网页</span>
            </button>
          ) : null}

          {snapshot && onRunOfflineAsr && canRunAsr ? (
            <button
              type="button"
              className="paper-button primary compact fixed-size-btn"
              disabled={runningAsr}
              aria-busy={runningAsr}
              onClick={() => onRunOfflineAsr(snapshot.taskId)}
              data-testid="inspector-run-asr"
            >
              <FixedLabelButtonContent
                active={runningAsr}
                idle={
                  <>
                    <WaveIcon size={13} />
                    <span>立即转写</span>
                  </>
                }
                busy={<span>转写中…</span>}
              />
            </button>
          ) : snapshot && onCopyAgent && effectiveTaskStatus === 'ready_for_agent' ? (
            <button
              type="button"
              className="paper-button primary compact fixed-size-btn"
              onClick={onCopyAgent}
              data-testid="inspector-copy-agent"
            >
              <span>复制给 Agent</span>
            </button>
          ) : null}

          <div className="task-overflow material-head-overflow">
            <button
              type="button"
              className={`icon-button task-overflow-btn${menuOpen ? ' is-open' : ''}`}
              aria-label="素材详情更多操作"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((prev) => !prev)}
              data-testid="inspector-overflow-btn"
            >
              <MoreIcon size={15} />
            </button>
            <div
              className={`task-overflow-menu${menuOpen ? ' is-open' : ''}`}
              role="menu"
              aria-label="素材详情更多操作"
              aria-hidden={!menuOpen}
              data-testid="inspector-overflow-menu"
            >
              {snapshot && onRefresh ? (
                <button
                  type="button"
                  role="menuitem"
                  className="task-overflow-item"
                  disabled={loading}
                  onClick={() => {
                    setMenuOpen(false);
                    void onRefresh();
                  }}
                  data-testid="inspector-refresh"
                >
                  <RefreshIcon size={14} />
                  <span>{loading ? '刷新中…' : '刷新快照'}</span>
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
                  <span>在 Finder 显示原视频</span>
                </button>
              ) : null}
              {snapshot?.kind === 'web_distill' && onOpenCourse && snapshot.sourceUrl ? (
                <button
                  type="button"
                  role="menuitem"
                  className="task-overflow-item"
                  onClick={() => void handleOpenInWorkbench()}
                  data-testid="inspector-open-workbench"
                >
                  <MonitorPlayIcon size={14} />
                  <span>在工作台打开网页</span>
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
            <div className="gallery-subview-body" data-testid="gallery-subview-body">
              <div className="gallery-toolbar" data-testid="gallery-toolbar">
                <div className="gallery-toolbar-left">
                  <StableActionButton
                    className={`paper-button compact${multiSelectMode ? ' primary' : ''}`}
                    idleLabel={multiSelectMode ? '退出多选' : '多选管理'}
                    reserveLabels={['多选管理', '退出多选']}
                    aria-pressed={multiSelectMode}
                    onClick={() => {
                      setMultiSelectMode((prev) => !prev);
                      setSelectedCardIds(new Set());
                      selectionAnchorCardId.current = null;
                      setConfirmBatchDelete(false);
                      setConfirmDeleteCardId(null);
                    }}
                    data-testid="toggle-gallery-multi-select"
                  />
                  {onDeleteFrame || onDeleteFrames ? (
                    <StableActionButton
                      className={`paper-button compact danger${
                        !multiSelectMode && selectedCardIds.size === 0
                          ? ' gallery-toolbar-slot-hidden'
                          : ''
                      }`}
                      idleLabel={
                        selectedCardIds.size > 0
                          ? `批量删除已选 (${selectedCardIds.size})`
                          : '批量删除已选 (0)'
                      }
                      busyLabel={`删除中… (${selectedCardIds.size})`}
                      reserveLabels={['批量删除已选 (999)', '删除中… (999)']}
                      phase={batchDeleting ? 'busy' : 'idle'}
                      disabled={selectedCardIds.size === 0 || batchDeleting}
                      aria-hidden={
                        !multiSelectMode && selectedCardIds.size === 0 ? true : undefined
                      }
                      tabIndex={!multiSelectMode && selectedCardIds.size === 0 ? -1 : undefined}
                      onClick={() => setConfirmBatchDelete(true)}
                      data-testid="batch-delete-selected"
                    />
                  ) : null}
                </div>
                <span
                  className={`gallery-select-hint${
                    multiSelectMode && selectedCardIds.size === 0
                      ? ''
                      : ' gallery-toolbar-slot-hidden'
                  }`}
                  aria-hidden={!(multiSelectMode && selectedCardIds.size === 0) ? true : undefined}
                >
                  点击画面选择，Shift 点击可连续选择
                </span>
                <div className="gallery-toolbar-right">
                  {multiSelectMode ? (
                    <>
                      <button
                        type="button"
                        className="ghost-button compact"
                        onClick={() =>
                          setSelectedCardIds(
                            (prev) =>
                              new Set([
                                ...prev,
                                ...galleryWindow.visibleFrames.map((frame) => frame.cardId)
                              ])
                          )
                        }
                      >
                        全选本页
                      </button>
                      {frames.length > galleryWindow.visibleFrames.length ? (
                        <button
                          type="button"
                          className="ghost-button compact"
                          onClick={() =>
                            setSelectedCardIds(new Set(frames.map((frame) => frame.cardId)))
                          }
                        >
                          全选全部
                          {snapshot && snapshot.totalFrames > frames.length
                            ? `（已加载 ${frames.length} 张）`
                            : ''}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="ghost-button compact"
                        onClick={() =>
                          setSelectedCardIds(
                            (prev) =>
                              new Set(
                                frames
                                  .filter((frame) => !prev.has(frame.cardId))
                                  .map((frame) => frame.cardId)
                              )
                          )
                        }
                      >
                        反选
                      </button>
                    </>
                  ) : null}
                  <StableActionButton
                    className={`ghost-button compact${
                      !multiSelectMode && selectedCardIds.size === 0
                        ? ' gallery-toolbar-slot-hidden'
                        : ''
                    }`}
                    idleLabel="清空选择"
                    reserveLabels={['清空选择']}
                    disabled={selectedCardIds.size === 0}
                    aria-hidden={!multiSelectMode && selectedCardIds.size === 0 ? true : undefined}
                    tabIndex={!multiSelectMode && selectedCardIds.size === 0 ? -1 : undefined}
                    onClick={() => {
                      setSelectedCardIds(new Set());
                      selectionAnchorCardId.current = null;
                      setConfirmBatchDelete(false);
                    }}
                    data-testid="gallery-clear-selection"
                  />
                  <StableActionButton
                    className="paper-button compact add-frame-btn"
                    idleLabel="+ 补充画面"
                    reserveLabels={['+ 补充画面']}
                    onClick={() => {
                      setAddFormOpen(true);
                      setAddError(null);
                    }}
                    data-testid="open-add-frame"
                  />
                </div>
              </div>

              <div className="gallery-window-bar" data-testid="gallery-window-bar">
                <div className="gallery-window-meta">
                  <span className="gallery-range-label mono" data-testid="gallery-range-label">
                    {galleryWindow.rangeLabel}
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
                          nextWindowStart(start, 'prev', frames.length, GALLERY_WINDOW_SIZE)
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
                          nextWindowStart(start, 'next', frames.length, GALLERY_WINDOW_SIZE)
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
                  当前任务还没有可展示的画面截图。可点右上角「+ 补充画面」手动添加关键截图。
                </div>
              ) : (
                <div className="material-frame-grid" data-testid="inspector-frame-grid">
                  {galleryWindow.visibleFrames.map((frame, localIdx) => {
                    const globalIdx = galleryWindow.windowStart + localIdx;
                    const checked = selectedCardIds.has(frame.cardId);
                    const showCheckbox = multiSelectMode || checked || selectedCardIds.size > 0;
                    return (
                      <article
                        key={frame.cardId}
                        className={`material-frame-card${checked ? ' is-selected' : ''}`}
                        data-card-id={frame.cardId}
                        data-global-index={globalIdx}
                        onClick={(event) => {
                          if (multiSelectMode && event.target === event.currentTarget)
                            selectFrame(globalIdx, event.shiftKey);
                        }}
                        data-testid="gallery-frame-card"
                      >
                        <button
                          type="button"
                          className="material-frame-thumb-btn"
                          onClick={(event) =>
                            multiSelectMode
                              ? selectFrame(globalIdx, event.shiftKey)
                              : moveLightbox(globalIdx)
                          }
                          title="点击放大查看清晰原图（支持 ← / → 连续翻页）"
                        >
                          {frame.imageUrl && frame.fileExists ? (
                            <img
                              src={frame.imageUrl}
                              alt={`${frame.anchorLabel || '画面'} 截图`}
                              className="material-frame-img"
                              loading="lazy"
                            />
                          ) : (
                            <div className="material-frame-missing">原图文件不存在</div>
                          )}
                          {frame.anchorLabel ? (
                            <span className="material-frame-time mono">{frame.anchorLabel}</span>
                          ) : null}
                          <span className="material-frame-index mono">#{globalIdx + 1}</span>
                        </button>
                        {multiSelectMode ? (
                          <button
                            type="button"
                            className="material-frame-preview"
                            title="放大预览"
                            aria-label="放大预览"
                            onClick={() => moveLightbox(globalIdx)}
                          >
                            ⊕
                          </button>
                        ) : null}
                        {showCheckbox ? (
                          <label className="material-frame-select">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(event) =>
                                selectFrame(
                                  globalIdx,
                                  (event?.nativeEvent as MouseEvent | undefined)?.shiftKey === true
                                )
                              }
                              aria-label={`选择第 ${globalIdx + 1} 张画面`}
                              data-testid={`select-frame-${frame.cardId}`}
                            />
                          </label>
                        ) : (
                          <button
                            type="button"
                            className="material-frame-select material-frame-select-btn"
                            onClick={(event) => selectFrame(globalIdx, event.shiftKey)}
                            title="勾选以批量管理画面"
                            aria-label={`勾选第 ${globalIdx + 1} 张画面`}
                          >
                            <span className="material-select-dot" />
                          </button>
                        )}
                        <div
                          className="material-frame-foot"
                          onClick={(event) => {
                            if (multiSelectMode && !(event.target as HTMLElement).closest('button'))
                              selectFrame(globalIdx, event.shiftKey);
                          }}
                        >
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
                                  onClick={() =>
                                    setConfirmDeleteCardId((prev) =>
                                      prev === frame.cardId ? null : frame.cardId
                                    )
                                  }
                                  title="移除这张废帧（不影响视频原文件）"
                                  aria-label={`移除 ${frame.anchorLabel || '该'} 画面`}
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

      {/* Full-Resolution Paper Lightbox (global frame index) */}
      {activeLightboxFrame ? (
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
              setLightboxIdx(null);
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
                {(lightboxIdx ?? 0) + 1} / {frames.length}
                {activeLightboxFrame.anchorLabel
                  ? ` · ${activeLightboxFrame.anchorLabel}`
                  : ''} · {activeLightboxFrame.sourceLabel}
              </span>
              <div className="material-lightbox-controls">
                {frames.length > 1 ? (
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
                  onClick={() => setLightboxIdx(null)}
                  aria-label="关闭大图预览"
                  data-testid="close-lightbox"
                >
                  <CloseIcon size={14} />
                </button>
              </div>
            </div>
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
