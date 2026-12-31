import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactElement
} from 'react';
import type { AppState } from '../../../../shared/ipc';
import { isModuleVisible, type ModuleId, type OptionalModuleId } from '../../../../shared/modules';
import type { PluginHealth } from '../../../../shared/plugin';
import { desktopShortcutLabels, desktopSystemLabels } from '../../../../shared/shortcutLabels';
import {
  formatPrepareEnqueueToast,
  type PrepareQueueBridgeApi
} from '../../../../shared/types';
import { analyzeIntakeText, isValidIsoDate, resolveWindowDeskHomeClient } from './client';
import { getTopModalCount } from '../../ui/topModalStack';
import { isImeKeyEvent } from '../../ui/TaskMaterialDrawer';
import {
  CheckIcon,
  CloseIcon,
  LocalVideoIcon,
  MoreIcon,
  PlusIcon,
  SearchIcon,
  VaultVideoIcon,
  WebVideoIcon
} from './icons';
import {
  DESK_LIMITS,
  type DeskBatchAddDetail,
  type DeskBatchAddInput,
  type DeskBatchAddResult,
  type DeskBatchOutcome,
  type DeskFilter,
  type DeskHomeClient,
  type DeskItemStatus,
  type DeskItemStatusDescription,
  type DeskPrimaryAction,
  type DeskProjectColor,
  type DeskSaveProjectInput,
  type DeskUpdateItemInput,
  type DeskVaultVideoOption,
  type ProjectDateRangePercent,
  type ProjectTimelineScale,
  type StudyDeskItem,
  type StudyDeskSnapshot,
  type StudyProject,
  type StudyProjectProgress
} from './types';
import './desk-home.css';
import {
  restoreScrollTop,
  type HomeSessionState
} from '../../features/studyDesk/moduleSessionCache';

export interface StudyDeskHomeViewProps {
  state: AppState | null;
  hiddenModules?: readonly OptionalModuleId[];
  plugins?: readonly PluginHealth[];
  onNavigate?: (id: ModuleId) => void;
  onOpenSearch?: () => void;
  onResumeLastCourse?: (url: string) => void;
  onOpenCourseUrl?: (url: string) => void;
  onOpenDistillTask?: (taskId: string) => void;
  onOpenVaultNote?: (relPath: string) => void;
  /** HomeModule bridge compatibility (three-line takeover). */
  onSearch?: () => void;
  onContinue?: (url: string) => void;
  onOpenNote?: (relPath: string) => void;
  onOpenWeb?: () => void;
  onOpenLocal?: () => void;
  /** Injectable client (tests/previews); defaults to `window.studyDesk?.desk`. */
  client?: DeskHomeClient;
  /** Injectable prepare-queue bridge (tests/previews); defaults to `window.studyDesk?.prepareQueue`. */
  prepareQueueClient?: PrepareQueueBridgeApi;
  /** Deterministic initial multi-select state (SSR tests/previews). */
  initialSelecting?: boolean;
  /** Deterministic initially selected item ids (SSR tests/previews). */
  initialSelectedIds?: readonly string[];
  /** Deterministic snapshot for SSR tests and previews. */
  initialSnapshot?: StudyDeskSnapshot;
  initialFilter?: DeskFilter;
  initialProjectId?: string | null;
  initialProjectsExpanded?: boolean;
  today?: string;
  sessionCache?: { home?: HomeSessionState };
}

export const DESK_FILTERS: readonly { id: DeskFilter; label: string }[] = [
  { id: 'open', label: '待完成' },
  { id: 'today', label: '今日' },
  { id: 'all', label: '全部' },
  { id: 'video', label: '视频' },
  { id: 'todo', label: '待办' },
  { id: 'done', label: '已完成' }
];

export const PROJECT_COLORS: readonly {
  value: DeskProjectColor;
  label: string;
  hex: string;
}[] = [
  { value: 0, label: '松绿', hex: '#1f6f5c' },
  { value: 1, label: '赭石', hex: '#c2410c' },
  { value: 2, label: '黛蓝', hex: '#4f6b84' },
  { value: 3, label: '苔绿', hex: '#687a45' },
  { value: 4, label: '紫檀', hex: '#7a5570' }
];

export const MAX_VISIBLE_PROJECTS = 4;
const INITIAL_GROUP_ROWS = 12;
export const GROUP_PAGE_STEP = 24;
export const DESK_REFRESH_MERGE_WINDOW_MS = 120;

export interface DeskGroupNode {
  key: string;
  projectId: string;
  path: string;
  label: string;
  fullTitle: string;
  depth: number;
  items: StudyDeskItem[];
  directItems: StudyDeskItem[];
  doneCount: number;
  totalCount: number;
  children: DeskGroupNode[];
}

export interface DeskGroupTreeIndex {
  roots: DeskGroupNode[];
  nodesByKey: Map<string, DeskGroupNode>;
  nextVideoByGroupKey: Map<string, Map<string, StudyDeskItem>>;
}

export function buildDeskGroupTree(filteredItems: readonly StudyDeskItem[]): DeskGroupTreeIndex {
  const roots: DeskGroupNode[] = [];
  const nodesByKey = new Map<string, DeskGroupNode>();
  const nextVideoByGroupKey = new Map<string, Map<string, StudyDeskItem>>();
  const byProject = new Map<string, StudyDeskItem[]>();
  for (const item of filteredItems) {
    const pid = item.projectId ?? '';
    const list = byProject.get(pid);
    if (list) list.push(item);
    else byProject.set(pid, [item]);
  }

  for (const [projectId, projectItems] of byProject) {
    const sorted = [...projectItems].sort((a, b) => a.sortOrder - b.sortOrder);
    const label = sorted[0]?.projectName ?? '未归类';
    const root: DeskGroupNode = {
      key: `${projectId}:`,
      projectId,
      path: '',
      label,
      fullTitle: label,
      depth: 0,
      items: sorted,
      directItems: [],
      doneCount: sorted.filter((item) => item.completed).length,
      totalCount: sorted.length,
      children: []
    };
    nodesByKey.set(root.key, root);
    roots.push(root);

    const subtreeMap = new Map<string, StudyDeskItem[]>();
    subtreeMap.set('', sorted);
    for (const item of sorted) {
      const parts = (item.relativeDir ?? '').split('/').filter(Boolean);
      for (let depth = 0; depth <= parts.length; depth += 1) {
        const pathKey = `${projectId}:${parts.slice(0, depth).join('/')}`;
        let arr = subtreeMap.get(pathKey);
        if (!arr) {
          arr = [];
          subtreeMap.set(pathKey, arr);
        }
        arr.push(item);
      }
    }

    const populate = (node: DeskGroupNode): void => {
      const nodeItems = subtreeMap.get(`${projectId}:${node.path}`) ?? [];
      node.items = nodeItems;
      node.doneCount = nodeItems.filter((item) => item.completed).length;
      node.totalCount = nodeItems.length;
      node.directItems = nodeItems.filter(
        (item) => (item.relativeDir ?? '').split('/').filter(Boolean).length === node.depth
      );
      const nextMap = new Map<string, StudyDeskItem>();
      const videos = node.directItems.filter((item) => item.kind !== 'todo');
      videos.forEach((video, index) => {
        const next = videos[index + 1];
        if (next) nextMap.set(video.id, next);
      });
      nextVideoByGroupKey.set(node.key, nextMap);

      const childParts = new Set<string>();
      for (const item of nodeItems) {
        const part = (item.relativeDir ?? '').split('/').filter(Boolean)[node.depth];
        if (part) childParts.add(part);
      }
      for (const part of childParts) {
        const childPath = node.path ? `${node.path}/${part}` : part;
        const childKey = `${projectId}:${childPath}`;
        let child = nodesByKey.get(childKey);
        if (!child) {
          child = {
            key: childKey,
            projectId,
            path: childPath,
            label: part,
            fullTitle: `${label} / ${childPath}`,
            depth: node.depth + 1,
            items: [],
            directItems: [],
            doneCount: 0,
            totalCount: 0,
            children: []
          };
          nodesByKey.set(childKey, child);
        }
        node.children.push(child);
      }
      for (const child of node.children) populate(child);
    };
    populate(root);
  }

  return { roots, nodesByKey, nextVideoByGroupKey };
}

export function createDeskRefreshCoalescer<T>(options: {
  fetch: () => Promise<T>;
  apply: (snapshot: T) => void;
  onError: (error: unknown, silent: boolean) => void;
  windowMs?: number;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
}): { request: (silent?: boolean, immediate?: boolean) => Promise<void>; dispose: () => void } {
  const windowMs = options.windowMs ?? DESK_REFRESH_MERGE_WINDOW_MS;
  const schedule = options.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const cancel =
    options.cancel ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let inFlight = false;
  let timer: unknown = null;
  let disposed = false;
  let pendingSilent = true;
  let pendingWaiters: Array<() => void> = [];

  const settleBatch = (list: Array<() => void>): void => {
    for (const resolve of list) resolve();
  };

  const startBatch = async (): Promise<void> => {
    inFlight = true;
    const silent = pendingSilent;
    const activeWaiters = pendingWaiters;
    pendingSilent = true;
    pendingWaiters = [];
    try {
      const next = await options.fetch();
      if (disposed) return;
      options.apply(next);
    } catch (error) {
      if (!disposed) options.onError(error, silent);
    } finally {
      inFlight = false;
      settleBatch(activeWaiters);
      if (!disposed && pendingWaiters.length > 0 && !timer) {
        void startBatch();
      }
    }
  };

  const flushScheduled = (): void => {
    timer = null;
    if (disposed) return;
    if (!inFlight) {
      void startBatch();
    }
  };

  const request = (silent = false, immediate = false): Promise<void> => {
    if (disposed) return Promise.resolve();
    const p = new Promise<void>((resolve) => {
      pendingSilent = pendingSilent && silent;
      pendingWaiters.push(resolve);
    });
    if (!inFlight && !timer) {
      if (immediate) {
        void startBatch();
      } else {
        timer = schedule(flushScheduled, windowMs);
      }
    }
    return p;
  };

  return {
    request,
    dispose: () => {
      disposed = true;
      if (timer) cancel(timer);
      timer = null;
      settleBatch(pendingWaiters);
      pendingWaiters = [];
    }
  };
}

export const BATCH_OUTCOME_LABELS: Readonly<Record<DeskBatchOutcome, string>> = {
  added: '新增',
  skippedDistilled: '跳过已蒸馏',
  skippedDuplicate: '跳过重复',
  linkedExisting: '挂接已有进行中任务',
  invalid: '无效行',
  needsVerification: '待核验'
};

export interface ContinueTarget {
  url: string;
  title: string;
  source: string;
}

export function localTodayIso(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function resolveContinueTarget(state: AppState | null): ContinueTarget | null {
  const course = state?.course as (AppState['course'] & { lastCourseUrl?: string }) | undefined;
  const url =
    course?.url && !course.url.startsWith('file:') && course.url !== 'about:blank'
      ? course.url
      : course?.lastCourseUrl;
  if (!url) return null;
  let source = url;
  try {
    source = new URL(url).hostname || url;
  } catch {
    /* Show the saved address. */
  }
  const title = course?.title && course.url === url ? course.title : source;
  return { url, title: title || source, source };
}

function isTodayItem(item: StudyDeskItem, today: string): boolean {
  if (item.createdAt.slice(0, 10) === today) return true;
  if (item.todoDoneAt?.slice(0, 10) === today) return true;
  if (item.distilledAt?.slice(0, 10) === today) return true;
  if (item.dueDate === today) return true;
  if (item.dueDate && item.dueDate < today && !item.completed) return true;
  return false;
}

export function filterDeskItems(
  items: readonly StudyDeskItem[],
  options: { filter: DeskFilter; projectId: string | null; today: string }
): StudyDeskItem[] {
  return items.filter((item) => {
    if (options.projectId && item.projectId !== options.projectId) return false;
    switch (options.filter) {
      case 'open':
        return !item.completed;
      case 'today':
        return isTodayItem(item, options.today);
      case 'all':
        return true;
      case 'video':
        return item.kind !== 'todo';
      case 'todo':
        return item.kind === 'todo';
      case 'done':
        return item.completed;
      default:
        return true;
    }
  });
}

function videoStatusDescription(
  status: Exclude<DeskItemStatus, 'todo_open' | 'todo_done'>,
  dueDate: string | null
): DeskItemStatusDescription {
  const dueSuffix =
    dueDate &&
    (status === 'video_waiting' ||
      status === 'video_queued' ||
      status === 'video_preparing' ||
      status === 'video_ready_for_agent')
      ? ` · 截止 ${dueDate}`
      : '';
  switch (status) {
    case 'video_waiting':
      return { label: `待蒸馏${dueSuffix}`, tone: 'neutral' };
    case 'video_queued':
      return { label: `排队中${dueSuffix}`, tone: 'neutral' };
    case 'video_preparing':
      return { label: `准备中${dueSuffix}`, tone: 'neutral' };
    case 'video_ready_for_agent':
      return { label: `可蒸馏${dueSuffix}`, tone: 'warning' };
    case 'video_distilled':
      return { label: '已蒸馏', tone: 'positive' };
    case 'video_distilled_note_missing':
      return { label: '已蒸馏 · 笔记待找回', tone: 'warning' };
    case 'video_distilled_conflict':
      return { label: '已蒸馏 · 笔记待核对', tone: 'danger' };
    case 'video_failed':
      return { label: '蒸馏失败', tone: 'danger' };
    case 'video_cancelled':
      return { label: '已取消', tone: 'neutral' };
    default:
      return { label: '待蒸馏', tone: 'neutral' };
  }
}

export function describeItemStatus(
  item: Pick<StudyDeskItem, 'kind' | 'status' | 'completed' | 'dueDate'>,
  today: string
): DeskItemStatusDescription {
  if (item.kind === 'todo') {
    if (item.completed || item.status === 'todo_done') {
      return { label: '已完成', tone: 'positive' };
    }
    if (item.dueDate === today) return { label: '今日到期', tone: 'warning' };
    if (item.dueDate && item.dueDate < today) {
      return { label: `已逾期 · ${item.dueDate}`, tone: 'danger' };
    }
    if (item.dueDate) return { label: `截止 ${item.dueDate}`, tone: 'neutral' };
    return { label: '待完成', tone: 'neutral' };
  }
  const status =
    item.status === 'todo_open' || item.status === 'todo_done' ? 'video_waiting' : item.status;
  return videoStatusDescription(status, item.dueDate);
}

export function resolveItemPrimaryAction(
  item: Pick<StudyDeskItem, 'kind' | 'status' | 'completed'>
): DeskPrimaryAction {
  if (item.kind === 'todo') {
    const done = item.completed || item.status === 'todo_done';
    return {
      kind: 'toggle',
      label: done ? '恢复' : '完成',
      disabled: false,
      disabledReason: null
    };
  }
  return {
    kind: 'open-source',
    label: item.kind === 'local_video' ? '打开播放' : '打开学习',
    disabled: false,
    disabledReason: null
  };
}

export function projectColorHex(color: DeskProjectColor | null | undefined): string {
  const found = PROJECT_COLORS.find((entry) => entry.value === color);
  return found?.hex ?? '#1f6f5c';
}

export function projectProgressPercent(
  project: Pick<StudyProjectProgress, 'doneCount' | 'totalCount'>
): number {
  if (project.totalCount <= 0) return 0;
  const raw = (project.doneCount / project.totalCount) * 100;
  return Math.max(0, Math.min(100, Math.round(raw * 10) / 10));
}

function isoDayNumber(value: string): number | null {
  if (!isValidIsoDate(value)) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1] ?? 0);
  const month = Number(match[2] ?? 0);
  const day = Number(match[3] ?? 0);
  return Date.UTC(year, month - 1, day) / 86_400_000;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Computes one shared calendar ruler across all active projects that carry a
 * complete start/target range. Missing-date projects are excluded.
 */
export function projectTimelineScale(
  projects: readonly Pick<StudyProject, 'startDate' | 'targetDate'>[]
): ProjectTimelineScale | null {
  let startDate: string | null = null;
  let endDate: string | null = null;
  let startDay: number | null = null;
  let endDay: number | null = null;
  for (const project of projects) {
    if (!project.startDate || !project.targetDate) continue;
    const projectStart = isoDayNumber(project.startDate);
    const projectEnd = isoDayNumber(project.targetDate);
    if (projectStart === null || projectEnd === null || projectEnd < projectStart) continue;
    if (startDay === null || projectStart < startDay) {
      startDay = projectStart;
      startDate = project.startDate;
    }
    if (endDay === null || projectEnd > endDay) {
      endDay = projectEnd;
      endDate = project.targetDate;
    }
  }
  if (startDate === null || endDate === null || startDay === null || endDay === null) return null;
  return { startDate, endDate, startDay, endDay };
}

/**
 * Positions a project's [startDate, targetDate] interval on the shared calendar
 * scale. Returns null when either date is missing (render a plain progress bar).
 */
export function projectDateRangePercent(
  project: Pick<StudyProject, 'startDate' | 'targetDate'>,
  scale: ProjectTimelineScale | null
): ProjectDateRangePercent | null {
  if (!scale || !project.startDate || !project.targetDate) return null;
  const projectStart = isoDayNumber(project.startDate);
  const projectEnd = isoDayNumber(project.targetDate);
  if (projectStart === null || projectEnd === null || projectEnd < projectStart) return null;
  const span = Math.max(1, scale.endDay - scale.startDay);
  let left = clamp(((projectStart - scale.startDay) / span) * 100, 0, 100);
  let right = clamp(((projectEnd - scale.startDay) / span) * 100, 0, 100);
  if (right - left < 2) {
    const center = (left + right) / 2;
    left = clamp(center - 1, 0, 98);
    right = clamp(center + 1, 0, 100);
  }
  return { left: round2(left), width: round2(Math.max(0, right - left)) };
}

export function formatProjectDateRange(
  project: Pick<StudyProject, 'startDate' | 'targetDate'>
): string | null {
  if (!project.startDate || !project.targetDate) return null;
  if (!isValidIsoDate(project.startDate) || !isValidIsoDate(project.targetDate)) return null;
  if (project.startDate > project.targetDate) return null;
  return `${project.startDate} 至 ${project.targetDate}`;
}

export function findProjectInSnapshot(
  snapshot: StudyDeskSnapshot,
  projectId: string | null
): StudyProjectProgress | StudyProject | null {
  if (!projectId) return null;
  return (
    snapshot.projects.find((project) => project.id === projectId) ??
    snapshot.archivedProjects.find((project) => project.id === projectId) ??
    null
  );
}

// ---------------------------------------------------------------------------
// Batch result notice
// ---------------------------------------------------------------------------

export interface DeskBatchNoticeProps {
  result: DeskBatchAddResult;
  onClose: () => void;
  onOpenNote?: (detail: DeskBatchAddDetail) => void;
  onLocateItem?: (itemId: string) => void;
  onOpenTask?: (taskId: string) => void;
}

function batchNoticeCounts(
  result: DeskBatchAddResult
): { outcome: DeskBatchOutcome; count: number }[] {
  const entries: { outcome: DeskBatchOutcome; count: number }[] = [
    { outcome: 'added', count: result.added },
    { outcome: 'skippedDistilled', count: result.skippedDistilled },
    { outcome: 'skippedDuplicate', count: result.skippedDuplicate },
    { outcome: 'linkedExisting', count: result.linkedExisting },
    { outcome: 'invalid', count: result.invalid },
    { outcome: 'needsVerification', count: result.needsVerification }
  ];
  return entries.filter((entry) => entry.count > 0);
}

function noticeTitle(result: DeskBatchAddResult): string {
  if (!result.ok) return '录入未完成';
  if (result.added > 0 || result.linkedExisting > 0) return '已整理入案头';
  if (result.invalid > 0 || result.needsVerification > 0) return '部分内容未能录入';
  return '录入结果';
}

export function DeskBatchNotice({
  result,
  onClose,
  onOpenNote,
  onLocateItem,
  onOpenTask
}: DeskBatchNoticeProps): ReactElement {
  const groups = batchNoticeCounts(result);
  const details = result.details.filter((detail) => detail.outcome !== 'added');
  return (
    <section
      className={`sdh-notice${result.ok ? '' : ' sdh-notice--error'}`}
      role={result.ok ? 'status' : 'alert'}
      aria-live="polite"
      data-testid="desk-batch-notice"
      data-ok={result.ok ? 'true' : 'false'}
    >
      <div className="sdh-notice-head">
        <h3 className="sdh-notice-title">{noticeTitle(result)}</h3>
        <button
          type="button"
          className="sdh-icon-btn sdh-notice-close"
          aria-label="关闭提示"
          onClick={onClose}
        >
          <CloseIcon size={14} />
        </button>
      </div>
      {!result.ok ? (
        <p className="sdh-notice-error">{result.error ?? '操作失败，请稍后重试'}</p>
      ) : (
        <>
          <ul className="sdh-notice-groups">
            {groups.map((group) => (
              <li
                key={group.outcome}
                className={`sdh-notice-group sdh-notice-group--${group.outcome}`}
                data-outcome={group.outcome}
              >
                {BATCH_OUTCOME_LABELS[group.outcome]} {group.count}{' '}
                {group.outcome === 'invalid' ? '行' : '项'}
              </li>
            ))}
          </ul>
          {details.length > 0 ? (
            <ul className="sdh-notice-details">
              {details.map((detail, index) => {
                const key = `${detail.index}-${detail.outcome}-${index}`;
                const label = detail.title || detail.label || `第 ${detail.index + 1} 条`;
                const noteOpenable =
                  detail.outcome === 'skippedDistilled' &&
                  Boolean(detail.itemId) &&
                  Boolean(detail.noteRelPath) &&
                  !detail.noteMissing &&
                  !detail.noteConflict;
                return (
                  <li key={key} className="sdh-notice-detail" data-outcome={detail.outcome}>
                    <div className="sdh-notice-detail-text">
                      <span className="sdh-notice-detail-label">{label}</span>
                      <span className="sdh-notice-detail-message">{detail.message}</span>
                    </div>
                    <div className="sdh-notice-detail-actions">
                      {detail.outcome === 'skippedDistilled' && detail.itemId ? (
                        <button
                          type="button"
                          className="sdh-btn sdh-btn--xs sdh-btn--quiet"
                          disabled={!noteOpenable}
                          title={
                            detail.noteMissing
                              ? '已蒸馏 · 笔记待找回'
                              : detail.noteConflict
                                ? '已蒸馏 · 笔记待核对'
                                : undefined
                          }
                          onClick={() => onOpenNote?.(detail)}
                          data-action="open-note"
                        >
                          {noteOpenable ? '打开成品笔记' : '看成品笔记'}
                        </button>
                      ) : null}
                      {detail.outcome === 'skippedDuplicate' && detail.itemId ? (
                        <button
                          type="button"
                          className="sdh-btn sdh-btn--xs sdh-btn--quiet"
                          onClick={() => onLocateItem?.(detail.itemId as string)}
                          data-action="locate-item"
                        >
                          定位原行
                        </button>
                      ) : null}
                      {detail.outcome === 'linkedExisting' && detail.taskId ? (
                        <button
                          type="button"
                          className="sdh-btn sdh-btn--xs sdh-btn--quiet"
                          onClick={() => onOpenTask?.(detail.taskId as string)}
                          data-action="open-task"
                        >
                          查看任务
                        </button>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="sdh-notice-footnote">已按顺序加入案头清单。</p>
          )}
        </>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Floating dialogs (always overlays, never push the page layout)
// ---------------------------------------------------------------------------

interface ProjectDialogProps {
  mode: 'create' | 'edit' | 'archive';
  project?: StudyProject;
  defaultColor: DeskProjectColor;
  onClose: () => void;
  onSave?: (input: DeskSaveProjectInput) => Promise<string | null>;
  onArchive?: (project: StudyProject) => Promise<string | null>;
}

export function ProjectDialog({
  mode,
  project,
  defaultColor,
  onClose,
  onSave,
  onArchive
}: ProjectDialogProps): ReactElement {
  const titleId = useId();
  const [name, setName] = useState(project?.name ?? '');
  const [color, setColor] = useState<DeskProjectColor>(project?.color ?? defaultColor);
  const [startDate, setStartDate] = useState(project?.startDate ?? '');
  const [targetDate, setTargetDate] = useState(project?.targetDate ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeKeyEvent(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [busy, onClose]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    if (mode === 'archive') {
      if (!project || !onArchive) return;
      setBusy(true);
      setError(null);
      const message = await onArchive(project);
      setBusy(false);
      if (message) setError(message);
      else onClose();
      return;
    }
    const trimmed = name.trim();
    if (!trimmed) {
      setError('项目名称不能为空');
      return;
    }
    if (startDate && targetDate && startDate > targetDate) {
      setError('开始日期不能晚于目标日期');
      return;
    }
    if (!onSave) return;
    setBusy(true);
    setError(null);
    const message = await onSave({
      ...(project ? { id: project.id } : {}),
      name: trimmed,
      color,
      startDate: startDate || null,
      targetDate: targetDate || null
    });
    setBusy(false);
    if (message) setError(message);
    else onClose();
  };

  const title = mode === 'create' ? '新建项目' : mode === 'edit' ? '编辑项目' : '归档项目';
  return (
    <div
      className="sdh-modal-veil"
      data-sdh-modal-root
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div className="sdh-modal" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="sdh-modal-head">
          <h3 id={titleId} className="sdh-modal-title">
            {title}
          </h3>
          <button
            type="button"
            className="sdh-icon-btn"
            aria-label="关闭"
            onClick={onClose}
            disabled={busy}
          >
            <CloseIcon size={14} />
          </button>
        </div>
        <form className="sdh-form" onSubmit={(event) => void handleSubmit(event)}>
          {mode === 'archive' && project ? (
            <p className="sdh-modal-copy">
              归档后「{project.name}」不再出现在项目进度中，已有条目会继续保留。
            </p>
          ) : (
            <>
              <label className="sdh-field">
                <span>项目名称</span>
                <input
                  type="text"
                  value={name}
                  maxLength={DESK_LIMITS.MAX_PROJECT_NAME_CHARS}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="例如：线性代数"
                  autoFocus
                  disabled={busy}
                />
              </label>
              <div className="sdh-field">
                <span>色调</span>
                <div className="sdh-swatches" role="group" aria-label="项目色调">
                  {PROJECT_COLORS.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      className={`sdh-swatch${color === option.value ? ' is-selected' : ''}`}
                      aria-label={`色调：${option.label}`}
                      aria-pressed={color === option.value}
                      title={option.label}
                      onClick={() => setColor(option.value)}
                      disabled={busy}
                    >
                      <span
                        className="sdh-dot"
                        style={{ background: option.hex }}
                        aria-hidden="true"
                      />
                    </button>
                  ))}
                </div>
              </div>
              <div className="sdh-field-row">
                <label className="sdh-field">
                  <span>开始日期</span>
                  <input
                    type="date"
                    value={startDate}
                    max={targetDate || undefined}
                    onChange={(event) => setStartDate(event.target.value)}
                    disabled={busy}
                  />
                </label>
                <label className="sdh-field">
                  <span>目标日期</span>
                  <input
                    type="date"
                    value={targetDate}
                    min={startDate || undefined}
                    onChange={(event) => setTargetDate(event.target.value)}
                    disabled={busy}
                  />
                </label>
              </div>
            </>
          )}
          {error ? (
            <p className="sdh-form-error" role="alert">
              {error}
            </p>
          ) : null}
          <div className="sdh-modal-actions">
            <button
              type="button"
              className="sdh-btn sdh-btn--quiet"
              onClick={onClose}
              disabled={busy}
            >
              取消
            </button>
            <button
              type="submit"
              className={`sdh-btn ${mode === 'archive' ? 'sdh-btn--warm' : 'sdh-btn--primary'}`}
              disabled={busy}
            >
              {mode === 'create' ? '创建项目' : mode === 'edit' ? '保存修改' : '确认归档'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

interface ItemEditDialogProps {
  item: StudyDeskItem;
  projects: readonly StudyProject[];
  onClose: () => void;
  onSave: (input: DeskUpdateItemInput) => Promise<string | null>;
}

export function ItemEditDialog({
  item,
  projects,
  onClose,
  onSave
}: ItemEditDialogProps): ReactElement {
  const titleId = useId();
  const [title, setTitle] = useState(item.title);
  const [projectId, setProjectId] = useState(
    item.projectId && projects.some((project) => project.id === item.projectId)
      ? item.projectId
      : ''
  );
  const [dueDate, setDueDate] = useState(item.dueDate ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeKeyEvent(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [busy, onClose]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const trimmed = title.trim();
    if (!trimmed) {
      setError('标题不能为空');
      return;
    }
    setBusy(true);
    setError(null);
    const message = await onSave({
      id: item.id,
      title: trimmed,
      projectId: projectId || null,
      dueDate: dueDate || null
    });
    setBusy(false);
    if (message) setError(message);
    else onClose();
  };

  return (
    <div
      className="sdh-modal-veil"
      data-sdh-modal-root
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div className="sdh-modal" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="sdh-modal-head">
          <h3 id={titleId} className="sdh-modal-title">
            编辑条目
          </h3>
          <button
            type="button"
            className="sdh-icon-btn"
            aria-label="关闭"
            onClick={onClose}
            disabled={busy}
          >
            <CloseIcon size={14} />
          </button>
        </div>
        <form className="sdh-form" onSubmit={(event) => void handleSubmit(event)}>
          <label className="sdh-field">
            <span>标题</span>
            <input
              type="text"
              value={title}
              maxLength={DESK_LIMITS.MAX_TITLE_CHARS}
              onChange={(event) => setTitle(event.target.value)}
              autoFocus
              disabled={busy}
            />
          </label>
          <label className="sdh-field">
            <span>归属项目</span>
            <select
              value={projectId}
              onChange={(event) => setProjectId(event.target.value)}
              disabled={busy}
            >
              <option value="">未归类</option>
              {projects
                .filter((project) => project.archivedAt === null)
                .map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
            </select>
          </label>
          <label className="sdh-field">
            <span>截止日期（可选）</span>
            <input
              type="date"
              value={dueDate}
              onChange={(event) => setDueDate(event.target.value)}
              disabled={busy}
            />
          </label>
          {error ? (
            <p className="sdh-form-error" role="alert">
              {error}
            </p>
          ) : null}
          <div className="sdh-modal-actions">
            <button
              type="button"
              className="sdh-btn sdh-btn--quiet"
              onClick={onClose}
              disabled={busy}
            >
              取消
            </button>
            <button type="submit" className="sdh-btn sdh-btn--primary" disabled={busy}>
              保存
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

type ViewLoadState = 'idle' | 'loading' | 'ready' | 'error' | 'unavailable';

interface FlashMessage {
  tone: 'info' | 'error';
  message: string;
}

interface ItemMenuState {
  itemId: string;
  mode: 'main' | 'project';
}

// ---------------------------------------------------------------------------
// Main view
// ---------------------------------------------------------------------------

export function StudyDeskHomeView({
  state,
  hiddenModules = [],
  plugins = [],
  onNavigate,
  onOpenSearch,
  onResumeLastCourse,
  onOpenCourseUrl,
  onOpenDistillTask,
  onOpenVaultNote,
  onSearch,
  onContinue,
  onOpenNote,
  onOpenWeb,
  client: clientProp,
  prepareQueueClient: injectedPrepareQueueClient,
  initialSelecting = false,
  initialSelectedIds,
  initialSnapshot,
  initialFilter = 'open',
  initialProjectId = null,
  initialProjectsExpanded = false,
  today,
  sessionCache
}: StudyDeskHomeViewProps): ReactElement {
  const initialHomeCacheRef = useRef<HomeSessionState | undefined>(
    !initialSnapshot ? sessionCache?.home : undefined
  );
  const homeCache = initialHomeCacheRef.current;
  const initialSnapshotResolved =
    initialSnapshot ?? (homeCache?.snapshot as StudyDeskSnapshot | undefined) ?? null;
  const baseId = useId();
  const listHeadingId = `${baseId}-list`;
  const projectsHeadingId = `${baseId}-projects`;
  const currentToday = useMemo(() => today ?? localTodayIso(), [today]);
  const shortcuts = useMemo(() => desktopShortcutLabels(), []);
  const pdfVisible = isModuleVisible('pdf', hiddenModules, plugins);
  const practiceVisible = isModuleVisible('practice', hiddenModules, plugins);
  const openSearch = onOpenSearch ?? onSearch;
  const resumeLastCourse = onResumeLastCourse ?? onContinue;
  const openVaultNoteCallback = onOpenVaultNote ?? onOpenNote;
  const continueTarget = useMemo(() => resolveContinueTarget(state), [state]);

  const [client, setClient] = useState<DeskHomeClient | null>(() => clientProp ?? null);
  const [snapshot, setSnapshot] = useState<StudyDeskSnapshot | null>(initialSnapshotResolved);
  const snapshotRef = useRef<StudyDeskSnapshot | null>(initialSnapshotResolved);
  const [loadState, setLoadState] = useState<ViewLoadState>(() =>
    initialSnapshotResolved
      ? 'ready'
      : clientProp
        ? 'loading'
        : typeof window === 'undefined'
          ? 'unavailable'
          : 'idle'
  );
  const [loadError, setLoadError] = useState<string | null>(null);

  const [filter, setFilter] = useState<DeskFilter>(homeCache?.filter ?? initialFilter);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(
    homeCache?.selectedProjectId ?? initialProjectId
  );
  const [showAllProjects, setShowAllProjects] = useState(
    homeCache?.showAllProjects ?? initialProjectsExpanded
  );
  const [highlightedItemId, setHighlightedItemId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [flash, setFlash] = useState<FlashMessage | null>(null);

  const [intakeText, setIntakeText] = useState('');
  const [intakeProjectId, setIntakeProjectId] = useState('');
  const [newProjectName, setNewProjectName] = useState('');
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(
    () => new Set(homeCache?.expandedGroups ?? [])
  );
  const [groupVisibleLimits, setGroupVisibleLimits] = useState<Record<string, number>>(() => ({
    ...(homeCache?.groupVisibleLimits ?? {})
  }));
  const [selecting, setSelecting] = useState(initialSelecting);
  const [selectedItems, setSelectedItems] = useState<Set<string>>(
    () => new Set(initialSelectedIds ?? [])
  );
  const [moveProjectId, setMoveProjectId] = useState('');
  const [preparingBatch, setPreparingBatch] = useState(false);
  const [itemErrors, setItemErrors] = useState<Record<string, string>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const toggleSelection = (id: string): void =>
    setSelectedItems((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const [pendingLocalTokens, setPendingLocalTokens] = useState<
    { token: string; fileCount: number }[]
  >([]);
  const [pendingVaultVideos, setPendingVaultVideos] = useState<DeskVaultVideoOption[]>([]);
  const [intakeError, setIntakeError] = useState<string | null>(null);
  const [intakeBusy, setIntakeBusy] = useState(false);
  const [pickingLocal, setPickingLocal] = useState(false);
  const [vaultOpen, setVaultOpen] = useState(false);
  const [vaultLoading, setVaultLoading] = useState(false);
  const [vaultError, setVaultError] = useState<string | null>(null);
  const [vaultOptions, setVaultOptions] = useState<DeskVaultVideoOption[]>([]);
  const [batchResult, setBatchResult] = useState<DeskBatchAddResult | null>(null);

  const [itemMenu, setItemMenu] = useState<ItemMenuState | null>(null);
  const [projectMenuId, setProjectMenuId] = useState<string | null>(null);
  const [projectDialog, setProjectDialog] = useState<
    | { mode: 'create' }
    | { mode: 'edit'; project: StudyProject }
    | { mode: 'archive'; project: StudyProject }
    | null
  >(null);
  const [itemEdit, setItemEdit] = useState<StudyDeskItem | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollPortRef = useRef<HTMLDivElement | null>(null);
  const scrollTopRef = useRef<number>(homeCache?.scrollTop ?? 0);
  const latestHomeStateRef = useRef<HomeSessionState | null>(null);
  latestHomeStateRef.current = {
    filter,
    selectedProjectId,
    showAllProjects,
    expandedGroups: [...expandedGroups],
    groupVisibleLimits: { ...groupVisibleLimits },
    scrollTop: scrollTopRef.current,
    snapshot: snapshot ?? undefined
  };

  useLayoutEffect(() => {
    if (!sessionCache || !homeCache) return;
    const scrollEl = scrollPortRef.current;
    const applyScroll = (): void => {
      const target = homeCache.scrollTop;
      if (scrollEl) restoreScrollTop(scrollEl, target);
      scrollTopRef.current = target;
    };
    applyScroll();
    const raf = window.requestAnimationFrame(applyScroll);
    return () => window.cancelAnimationFrame(raf);
  }, [homeCache, sessionCache]);

  useEffect(() => {
    return () => {
      if (!sessionCache || !latestHomeStateRef.current) return;
      const scrollEl = scrollPortRef.current;
      sessionCache.home = {
        ...latestHomeStateRef.current,
        scrollTop: scrollEl ? scrollEl.scrollTop : scrollTopRef.current
      };
    };
  }, [sessionCache]);

  const showFlash = useCallback((tone: FlashMessage['tone'], message: string): void => {
    setFlash({ tone, message });
  }, []);

  useEffect(() => {
    if (!flash || typeof window === 'undefined') return;
    const timer = window.setTimeout(() => setFlash(null), 5200);
    return () => window.clearTimeout(timer);
  }, [flash]);

  useEffect(() => {
    if (clientProp) {
      setClient(clientProp);
      return;
    }
    const resolved = resolveWindowDeskHomeClient();
    setClient(resolved);
    if (!resolved) {
      setLoadState((current) => (current === 'idle' ? 'unavailable' : current));
    }
  }, [clientProp]);

  const refreshCoalescerRef = useRef<ReturnType<
    typeof createDeskRefreshCoalescer<StudyDeskSnapshot>
  > | null>(null);
  const refreshSnapshot = useCallback(
    (silent = false, immediate = false): Promise<void> => {
      if (!client || !refreshCoalescerRef.current) return Promise.resolve();
      return refreshCoalescerRef.current.request(silent, immediate);
    },
    [client]
  );

  useEffect(() => {
    if (!client) {
      refreshCoalescerRef.current?.dispose();
      refreshCoalescerRef.current = null;
      return;
    }
    const coalescer = createDeskRefreshCoalescer<StudyDeskSnapshot>({
      fetch: () => client.getSnapshot(),
      apply: (next) => {
        snapshotRef.current = next;
        setSnapshot(next);
        setLoadState('ready');
        setLoadError(null);
      },
      onError: (error, silent) => {
        if (silent) return;
        const message = error instanceof Error ? error.message : '读取案头失败';
        if (snapshotRef.current) showFlash('error', message);
        else {
          setLoadError(message);
          setLoadState('error');
        }
      }
    });
    refreshCoalescerRef.current = coalescer;
    return () => {
      coalescer.dispose();
      if (refreshCoalescerRef.current === coalescer) refreshCoalescerRef.current = null;
    };
  }, [client, showFlash]);

  const toggleGroup = (key: string, expanded: boolean): void => {
    setExpandedGroups((previous) => {
      const next = new Set(previous);
      if (expanded) next.delete(key);
      else next.add(key);
      return next;
    });
    if (expanded) {
      setGroupVisibleLimits((previous) => {
        const next = { ...previous };
        delete next[key];
        return next;
      });
    }
  };

  useEffect(() => {
    if (!client) return;
    let live = true;
    if (!snapshotRef.current) setLoadState('loading');
    void client
      .getSnapshot()
      .then((next) => {
        if (!live) return;
        snapshotRef.current = next;
        setSnapshot(next);
        setLoadState('ready');
        setLoadError(null);
      })
      .catch((error: unknown) => {
        if (!live) return;
        const message = error instanceof Error ? error.message : '读取案头失败';
        if (snapshotRef.current) showFlash('error', message);
        else {
          setLoadError(message);
          setLoadState('error');
        }
      });
    return () => {
      live = false;
    };
  }, [client, showFlash]);

  useEffect(() => {
    if (!client || typeof window === 'undefined') return;
    const onFocus = (): void => {
      void refreshSnapshot();
    };
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') void refreshSnapshot();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [client, refreshSnapshot]);

  useEffect(() => {
    if (!client || typeof window === 'undefined') return;
    const bridge = window.studyDesk?.desk ?? window.studydesk?.desk;
    const subscribe = bridge?.onChanged;
    if (typeof subscribe !== 'function') return;
    return subscribe(() => {
      void refreshSnapshot();
    });
  }, [client, refreshSnapshot]);

  useEffect(() => {
    if (!snapshot || !selectedProjectId) return;
    if (!findProjectInSnapshot(snapshot, selectedProjectId)) setSelectedProjectId(null);
  }, [snapshot, selectedProjectId]);

  useEffect(() => {
    if (!itemMenu && !projectMenuId && !vaultOpen) return;
    if (typeof document === 'undefined') return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (target instanceof Element && target.closest('[data-sdh-float-root]')) return;
      setItemMenu(null);
      setProjectMenuId(null);
      setVaultOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [itemMenu, projectMenuId, vaultOpen]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeKeyEvent(event)) return;
      if (itemMenu) {
        event.preventDefault();
        event.stopPropagation();
        setItemMenu(null);
        return;
      }
      if (projectMenuId) {
        event.preventDefault();
        event.stopPropagation();
        setProjectMenuId(null);
        return;
      }
      if (vaultOpen) {
        event.preventDefault();
        event.stopPropagation();
        setVaultOpen(false);
        return;
      }
      const upperOpen =
        getTopModalCount() > 0 ||
        projectDialog !== null ||
        itemEdit !== null ||
        (typeof document !== 'undefined' &&
          typeof document.querySelector === 'function' &&
          Boolean(
            document.querySelector(
              '[role="dialog"][aria-modal="true"], [role="alertdialog"], [data-top-modal="true"]'
            )
          ));
      if (upperOpen) return;
      if (selecting) {
        event.preventDefault();
        setSelectedItems(new Set());
        setSelecting(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [itemMenu, projectMenuId, vaultOpen, projectDialog, itemEdit, selecting]);

  useEffect(() => {
    if (!highlightedItemId || typeof window === 'undefined') return;
    const timer = window.setTimeout(() => setHighlightedItemId(null), 3200);
    return () => window.clearTimeout(timer);
  }, [highlightedItemId]);

  const activeProjects = snapshot?.projects ?? [];
  const archivedProjects = snapshot?.archivedProjects ?? [];
  const selectedProject = snapshot ? findProjectInSnapshot(snapshot, selectedProjectId) : null;
  const filteredItems = useMemo(
    () =>
      snapshot
        ? filterDeskItems(snapshot.items, {
            filter,
            projectId: selectedProjectId,
            today: currentToday
          })
        : [],
    [snapshot, filter, selectedProjectId, currentToday]
  );
  const deskGroupTree = useMemo(() => buildDeskGroupTree(filteredItems), [filteredItems]);
  const timelineScale = useMemo(() => projectTimelineScale(activeProjects), [activeProjects]);
  const visibleProjects = showAllProjects
    ? activeProjects
    : activeProjects.slice(0, MAX_VISIBLE_PROJECTS);
  const hiddenProjectCount = Math.max(0, activeProjects.length - MAX_VISIBLE_PROJECTS);
  const intakeAnalysis = useMemo(() => analyzeIntakeText(intakeText), [intakeText]);
  const canSubmitIntake =
    intakeText.trim().length > 0 || pendingLocalTokens.length > 0 || pendingVaultVideos.length > 0;
  const activeForSelect = activeProjects.filter((project) => project.archivedAt === null);

  useEffect(() => {
    if (!highlightedItemId || typeof document === 'undefined') return;
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(highlightedItemId)
        : highlightedItemId;
    const row = document.querySelector<HTMLElement>(`[data-item-id="${escaped}"]`);
    row?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [highlightedItemId, filteredItems]);

  const requireClient = (): DeskHomeClient | null => {
    if (client) return client;
    showFlash('error', '案头服务尚未就绪');
    return null;
  };

  const locateItem = useCallback(
    (itemId: string): void => {
      const current = snapshotRef.current;
      const target = current?.items.find((item) => item.id === itemId);
      if (!target) {
        setFilter('all');
        setSelectedProjectId(null);
      } else {
        const visible = filterDeskItems([target], {
          filter,
          projectId: selectedProjectId,
          today: currentToday
        });
        if (visible.length === 0) {
          setFilter('all');
          setSelectedProjectId(null);
        }
      }
      if (target) {
        const prefix = target.projectId ?? '';
        const parts = (target.relativeDir ?? '').split('/').filter(Boolean);
        const groupKey = `${prefix}:${parts.join('/')}`;
        const precedingRows = current?.items.filter(
          (item) =>
            item.projectId === target.projectId &&
            item.relativeDir === target.relativeDir &&
            item.id !== target.id &&
            item.sortOrder <= target.sortOrder
        );
        if (precedingRows && precedingRows.length >= INITIAL_GROUP_ROWS) {
          const orderedDirect = current?.items
            .filter(
              (item) => (item.projectId ?? '') === prefix && item.relativeDir === target.relativeDir
            )
            .sort((a, b) => a.sortOrder - b.sortOrder);
          const targetIdx = orderedDirect
            ? orderedDirect.findIndex((item) => item.id === target.id)
            : -1;
          const needed =
            targetIdx >= 0
              ? Math.max(
                  INITIAL_GROUP_ROWS,
                  Math.ceil((targetIdx + 1) / GROUP_PAGE_STEP) * GROUP_PAGE_STEP
                )
              : GROUP_PAGE_STEP + INITIAL_GROUP_ROWS;
          setGroupVisibleLimits((previous) => ({
            ...previous,
            [groupKey]: Math.max(previous[groupKey] ?? INITIAL_GROUP_ROWS, needed)
          }));
        }
        setExpandedGroups((previous) => {
          const next = new Set(previous);
          next.add(`${prefix}:`);
          parts.forEach((_, index) => next.add(`${prefix}:${parts.slice(0, index + 1).join('/')}`));
          return next;
        });
      }
      setItemMenu(null);
      setHighlightedItemId(itemId);
    },
    [filter, selectedProjectId, currentToday]
  );

  const toggleProjectFilter = (projectId: string): void => {
    setSelectedProjectId((current) => (current === projectId ? null : projectId));
  };

  const toggleTodo = async (item: StudyDeskItem): Promise<void> => {
    const activeClient = requireClient();
    if (!activeClient || busyId) return;
    setBusyId(item.id);
    const result = await activeClient.updateItem({ id: item.id, todoDone: !item.completed });
    setBusyId(null);
    if (!result.ok) {
      showFlash('error', result.error);
      return;
    }
    await refreshSnapshot();
  };

  const openNoteForItem = async (item: StudyDeskItem): Promise<void> => {
    if (
      item.noteMissing ||
      item.noteConflict ||
      item.status === 'video_distilled_note_missing' ||
      item.status === 'video_distilled_conflict'
    ) {
      return;
    }
    if (client) {
      setBusyId(item.id);
      const result = await client.openNote(item.id);
      setBusyId(null);
      if (!result.ok) showFlash('error', result.error);
      return;
    }
    if (item.noteRelPath && openVaultNoteCallback) {
      openVaultNoteCallback(item.noteRelPath);
      return;
    }
    const activeClient = requireClient();
    if (!activeClient) return;
    setBusyId(item.id);
    const result = await activeClient.openNote(item.id);
    setBusyId(null);
    if (!result.ok) showFlash('error', result.error);
  };

  const handlePrimaryAction = async (item: StudyDeskItem): Promise<void> => {
    const primary = resolveItemPrimaryAction(item);
    if (primary.disabled || busyId) return;
    if (primary.kind === 'toggle') {
      await toggleTodo(item);
      return;
    }
    if (primary.kind === 'open-note') {
      await openNoteForItem(item);
      return;
    }
    if (primary.kind === 'open-source') {
      if (client) {
        setBusyId(item.id);
        const result = await client.openSource(item.id);
        setBusyId(null);
        if (!result.ok) showFlash('error', result.error);
        return;
      }
      if (item.kind === 'web_video' && item.sourceUrl && onOpenCourseUrl) {
        onOpenCourseUrl(item.sourceUrl);
        return;
      }
      const activeClient = requireClient();
      if (!activeClient) return;
      setBusyId(item.id);
      const result = await activeClient.openSource(item.id);
      setBusyId(null);
      if (!result.ok) showFlash('error', result.error);
      return;
    }
  };

  const handleDistill = async (item: StudyDeskItem): Promise<void> => {
    if (busyId) return;
    setItemMenu(null);
    const activeClient = requireClient();
    if (!activeClient) return;
    setBusyId(item.id);
    const result = await activeClient.startDistill(item.id);
    setBusyId(null);
    if (!result.ok) {
      if (result.code === 'ALREADY_DISTILLED') {
        await refreshSnapshot();
        if (result.noteMissing) {
          showFlash('error', '已蒸馏 · 笔记待找回');
        } else if (client) {
          const openResult = await client.openNote(item.id);
          if (!openResult.ok) showFlash('error', openResult.error);
        } else if (result.noteRelPath && openVaultNoteCallback) {
          openVaultNoteCallback(result.noteRelPath);
        } else if (result.noteRelPath) {
          const openResult = await activeClient.openNote(item.id);
          if (!openResult.ok) showFlash('error', openResult.error);
        } else {
          showFlash('error', result.error ?? '开始蒸馏失败');
        }
      } else {
        setItemErrors((previous) => ({
          ...previous,
          [item.id]:
            String(result.code) === 'YTDLP_MISSING'
              ? '未安装 yt-dlp'
              : (result.error ?? '开始蒸馏失败')
        }));
        showFlash('error', result.error ?? '开始蒸馏失败');
      }
      return;
    }
    setItemErrors((previous) => {
      const next = { ...previous };
      delete next[item.id];
      return next;
    });
    await refreshSnapshot();
    showFlash('info', result.reused ? '已挂接已有蒸馏任务' : '已开始蒸馏');
    if (result.taskId) onOpenDistillTask?.(result.taskId);
  };

  const handlePickLocal = async (mode: 'files' | 'directory'): Promise<void> => {
    if (pickingLocal) return;
    const activeClient = requireClient();
    if (!activeClient) return;
    setIntakeError(null);
    setPickingLocal(true);
    const result = await activeClient.pickLocal({ mode });
    setPickingLocal(false);
    if (!result.ok) {
      if (result.canceled) return;
      setIntakeError(result.error ?? '本地视频选择失败');
      return;
    }
    if (!result.token) {
      setIntakeError('本地视频选择凭证无效，请重新选择');
      return;
    }
    if (pendingLocalTokens.some((entry) => entry.token === result.token)) return;
    if (pendingLocalTokens.length >= DESK_LIMITS.MAX_PICK_PATHS) {
      setIntakeError(`一次最多选择 ${DESK_LIMITS.MAX_PICK_PATHS} 个本地视频`);
      return;
    }
    setPendingLocalTokens([
      ...pendingLocalTokens,
      { token: result.token, fileCount: result.fileCount ?? 1 }
    ]);
  };

  const toggleVaultPicker = async (): Promise<void> => {
    if (vaultOpen) {
      setVaultOpen(false);
      return;
    }
    setItemMenu(null);
    setProjectMenuId(null);
    setVaultOpen(true);
    setVaultError(null);
    if (!client) {
      setVaultError('案头服务尚未就绪');
      return;
    }
    setVaultLoading(true);
    const result = await client.listVaultVideos();
    setVaultLoading(false);
    if (!result.ok) {
      setVaultError(result.error);
      return;
    }
    setVaultOptions(result.videos);
  };

  const toggleVaultOption = (option: DeskVaultVideoOption): void => {
    setPendingVaultVideos((current) =>
      current.some((video) => video.id === option.id)
        ? current.filter((video) => video.id !== option.id)
        : [...current, option]
    );
  };

  const handleSubmitIntake = async (event?: FormEvent<HTMLFormElement>): Promise<void> => {
    event?.preventDefault();
    if (intakeBusy) return;
    const activeClient = requireClient();
    if (!activeClient) return;
    const text = intakeText.trim();
    if (!text && pendingLocalTokens.length === 0 && pendingVaultVideos.length === 0) {
      setIntakeError('请粘贴视频链接或输入待办内容');
      return;
    }
    setIntakeError(null);
    setIntakeBusy(true);
    setFlash(null);
    const input: DeskBatchAddInput = {};
    if (text) input.text = text;
    if (intakeProjectId === '__new__') {
      if (!newProjectName.trim()) {
        setIntakeBusy(false);
        setIntakeError('请输入项目名');
        return;
      }
      input.newProjectName = newProjectName.trim();
    } else if (intakeProjectId) input.projectId = intakeProjectId;
    if (pendingLocalTokens.length > 0) {
      input.localPickTokens = pendingLocalTokens.map((entry) => entry.token);
    }
    if (pendingVaultVideos.length > 0) {
      input.vaultVideoIds = pendingVaultVideos.map((video) => video.id);
    }
    const result = await activeClient.addBatch(input);
    setIntakeBusy(false);
    setBatchResult(result);
    if (!result.ok) {
      setIntakeError(result.error ?? '录入失败，请稍后重试');
      return;
    }
    const failedLines = result.details
      .filter((detail) => {
        const sourceLine = (detail as DeskBatchAddDetail & { sourceLine?: unknown }).sourceLine;
        return detail.outcome === 'invalid' && typeof sourceLine === 'string';
      })
      .map((detail) => (detail as DeskBatchAddDetail & { sourceLine: string }).sourceLine);
    if (failedLines.length > 0) setIntakeText(failedLines.join('\n'));
    else setIntakeText('');
    setNewProjectName('');
    setIntakeProjectId('');
    setPendingLocalTokens([]);
    setPendingVaultVideos([]);
    setVaultOpen(false);
    await refreshSnapshot();
    const firstDuplicate = result.details.find(
      (detail) => detail.outcome === 'skippedDuplicate' && detail.itemId
    );
    if (firstDuplicate?.itemId) locateItem(firstDuplicate.itemId);
  };

  const handleNoticeOpenNote = async (detail: DeskBatchAddDetail): Promise<void> => {
    if (!detail.itemId || !detail.noteRelPath || detail.noteMissing || detail.noteConflict) return;
    if (client) {
      const result = await client.openNote(detail.itemId);
      if (!result.ok) showFlash('error', result.error);
      return;
    }
    if (openVaultNoteCallback) {
      openVaultNoteCallback(detail.noteRelPath);
      return;
    }
    const activeClient = requireClient();
    if (!activeClient) return;
    const result = await activeClient.openNote(detail.itemId);
    if (!result.ok) showFlash('error', result.error);
  };

  const handleNoticeOpenTask = (taskId: string): void => {
    if (onOpenDistillTask) onOpenDistillTask(taskId);
    else onNavigate?.('tasks');
  };

  const handleChangeItemProject = async (
    item: StudyDeskItem,
    projectId: string | null
  ): Promise<void> => {
    setItemMenu(null);
    const activeClient = requireClient();
    if (!activeClient) return;
    setBusyId(item.id);
    const result = await activeClient.updateItem({ id: item.id, projectId });
    setBusyId(null);
    if (!result.ok) {
      showFlash('error', result.error);
      return;
    }
    await refreshSnapshot();
    showFlash('info', projectId ? '已更改归属项目' : '已移入未归类');
  };

  const handleHideItem = async (item: StudyDeskItem): Promise<void> => {
    setItemMenu(null);
    const activeClient = requireClient();
    if (!activeClient) return;
    setBusyId(item.id);
    const result = await activeClient.hideItem(item.id);
    setBusyId(null);
    if (!result.ok) {
      showFlash('error', result.error);
      return;
    }
    await refreshSnapshot();
    showFlash('info', '已移出案头清单');
  };

  const handleSaveItem = async (input: DeskUpdateItemInput): Promise<string | null> => {
    if (!client) return '案头服务尚未就绪';
    const result = await client.updateItem(input);
    if (!result.ok) return result.error;
    await refreshSnapshot();
    showFlash('info', '条目已更新');
    return null;
  };

  const handleSaveProject = async (input: DeskSaveProjectInput): Promise<string | null> => {
    if (!client) return '案头服务尚未就绪';
    const result = await client.saveProject(input);
    if (!result.ok) return result.error;
    await refreshSnapshot();
    if (!input.id) setShowAllProjects(true);
    showFlash('info', input.id ? '项目已更新' : '项目已创建');
    return null;
  };

  const handleArchiveProject = async (project: StudyProject): Promise<string | null> => {
    if (!client) return '案头服务尚未就绪';
    const result = await client.archiveProject(project.id);
    if (!result.ok) return result.error;
    if (selectedProjectId === project.id) setSelectedProjectId(null);
    await refreshSnapshot();
    showFlash('info', `已归档「${project.name}」`);
    return null;
  };

  const handleRetryLoad = (): void => {
    if (client) {
      setLoadState('loading');
      void refreshSnapshot();
      return;
    }
    const resolved = resolveWindowDeskHomeClient();
    if (resolved) {
      setClient(resolved);
      return;
    }
    setLoadState('unavailable');
  };

  const inlineInvalidLines = intakeAnalysis.lines.filter((line) => line.kind === 'invalid');
  const summaryParts: string[] = [];
  if (intakeAnalysis.videoCount > 0) summaryParts.push(`识别视频 ${intakeAnalysis.videoCount}`);
  if (intakeAnalysis.todoCount > 0) summaryParts.push(`待办 ${intakeAnalysis.todoCount}`);
  if (inlineInvalidLines.length > 0) summaryParts.push(`无法识别 ${inlineInvalidLines.length} 行`);

  const renderStateCard = (): ReactElement => {
    if (loadState === 'error') {
      return (
        <section className="sdh-state" role="alert">
          <h2 className="sdh-state-title">案头暂时未能打开</h2>
          <p className="sdh-state-copy">{loadError ?? '读取本地案头数据失败。'}</p>
          <button type="button" className="sdh-btn sdh-btn--quiet" onClick={handleRetryLoad}>
            重试
          </button>
        </section>
      );
    }
    if (loadState === 'unavailable') {
      return (
        <section className="sdh-state" role="status">
          <h2 className="sdh-state-title">案头服务尚未就绪</h2>
          <p className="sdh-state-copy">本地清单与项目会在初始化完成后出现在这里。</p>
          <button type="button" className="sdh-btn sdh-btn--quiet" onClick={handleRetryLoad}>
            重新检查
          </button>
        </section>
      );
    }
    return (
      <section className="sdh-state" role="status">
        <h2 className="sdh-state-title">正在整理案头…</h2>
        <p className="sdh-state-copy">只读取本地记录，不会自动播放任何视频。</p>
      </section>
    );
  };

  const renderIntake = (): ReactElement => (
    <section className="sdh-intake" aria-label="快速录入" data-testid="desk-intake">
      <form className="sdh-intake-form" onSubmit={(event) => void handleSubmitIntake(event)}>
        <textarea
          className="sdh-intake-textarea"
          value={intakeText}
          rows={2}
          placeholder="粘贴网页视频链接（可多行），或直接输入待办；每行一条"
          aria-label="快速录入内容"
          data-testid="desk-intake-textarea"
          onChange={(event) => {
            setIntakeText(event.target.value);
            if (intakeError) setIntakeError(null);
          }}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
              event.preventDefault();
              void handleSubmitIntake();
            }
          }}
          disabled={intakeBusy}
        />
        <div
          className="sdh-intake-foot"
          title={
            intakeError ??
            (inlineInvalidLines.length
              ? inlineInvalidLines
                  .map((line) => `第 ${line.lineNumber} 行：${line.message ?? '链接格式无效'}`)
                  .join('\n')
              : undefined)
          }
        >
          {intakeError ? (
            <p className="sdh-intake-error" role="alert">
              {intakeError}
            </p>
          ) : inlineInvalidLines.length > 0 ? (
            <ul className="sdh-intake-errors" role="alert">
              {inlineInvalidLines.slice(0, 3).map((line) => (
                <li key={`${line.lineNumber}-${line.raw}`}>
                  第 {line.lineNumber} 行：{line.message ?? '链接格式无效'}
                </li>
              ))}
              {inlineInvalidLines.length > 3 ? (
                <li>另有 {inlineInvalidLines.length - 3} 行问题，提交后可在提示条查看</li>
              ) : null}
            </ul>
          ) : summaryParts.length > 0 ? (
            <p className="sdh-intake-summary" aria-live="polite">
              {summaryParts.join(' · ')}
            </p>
          ) : (
            <p className="sdh-intake-summary sdh-intake-summary--quiet">
              多行粘贴会自动拆成视频与待办；未选项目且新增视频超过 3 条时自动建项目。
            </p>
          )}
        </div>
        <div className="sdh-intake-controls">
          <div className="sdh-intake-picks">
            <select
              className="sdh-select"
              aria-label="归属项目"
              value={intakeProjectId}
              onChange={(event) => setIntakeProjectId(event.target.value)}
              disabled={intakeBusy}
            >
              <option value="">归属项目：未归类</option>
              <option value="__new__">新建项目…</option>
              {activeForSelect.map((project) => (
                <option key={project.id} value={project.id}>
                  归属项目：{project.name}
                </option>
              ))}
            </select>
            {intakeProjectId === '__new__' ? (
              <div className="sdh-new-project-popover" role="dialog" aria-label="新建项目">
                <label>
                  新项目名称
                  <input
                    className="sdh-select"
                    aria-label="新项目名称"
                    placeholder="输入项目名"
                    value={newProjectName}
                    onChange={(event) => setNewProjectName(event.target.value)}
                  />
                </label>
              </div>
            ) : null}
            <button
              type="button"
              className="sdh-btn sdh-btn--quiet sdh-pick-btn"
              onClick={() => void handlePickLocal('files')}
              disabled={intakeBusy || pickingLocal}
              data-testid="desk-pick-local"
              title="调用系统文件选择器；仅传递一次性令牌"
            >
              <LocalVideoIcon size={15} />
              <span>{pickingLocal ? '选择中…' : '选择视频（多选）'}</span>
            </button>
            <button
              type="button"
              className="sdh-btn sdh-btn--quiet sdh-pick-btn"
              disabled={intakeBusy || pickingLocal}
              onClick={() => void handlePickLocal('directory')}
            >
              选择文件夹（递归导入）
            </button>
            <div className="sdh-vault-pick" data-sdh-float-root>
              <button
                type="button"
                className="sdh-btn sdh-btn--quiet sdh-pick-btn"
                aria-haspopup="dialog"
                aria-expanded={vaultOpen}
                onClick={() => void toggleVaultPicker()}
                disabled={intakeBusy}
                data-testid="desk-pick-vault"
              >
                <VaultVideoIcon size={15} />
                <span>Vault 视频</span>
              </button>
              {vaultOpen ? (
                <div
                  className="sdh-popover sdh-vault-popover"
                  role="dialog"
                  aria-label="选择 Vault 视频"
                >
                  <div className="sdh-popover-head">
                    <span>已收纳视频</span>
                    <button
                      type="button"
                      className="sdh-icon-btn"
                      aria-label="关闭 Vault 视频列表"
                      onClick={() => setVaultOpen(false)}
                    >
                      <CloseIcon size={13} />
                    </button>
                  </div>
                  {vaultLoading ? (
                    <p className="sdh-popover-state">正在读取 Vault 视频…</p>
                  ) : vaultError ? (
                    <p className="sdh-popover-state sdh-popover-state--error" role="alert">
                      {vaultError}
                    </p>
                  ) : vaultOptions.length === 0 ? (
                    <p className="sdh-popover-state">Vault 中还没有已收纳的视频。</p>
                  ) : (
                    <ul className="sdh-vault-options">
                      {vaultOptions.map((option) => {
                        const checked = pendingVaultVideos.some((video) => video.id === option.id);
                        return (
                          <li key={option.id}>
                            <button
                              type="button"
                              className={`sdh-vault-option${checked ? ' is-checked' : ''}`}
                              role="checkbox"
                              aria-checked={checked}
                              onClick={() => toggleVaultOption(option)}
                            >
                              <span className="sdh-mini-check" aria-hidden="true">
                                {checked ? <CheckIcon size={12} /> : null}
                              </span>
                              <span className="sdh-vault-option-name">{option.displayName}</span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  <div className="sdh-popover-foot">
                    <button
                      type="button"
                      className="sdh-btn sdh-btn--xs sdh-btn--quiet"
                      onClick={() => setVaultOpen(false)}
                    >
                      完成
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
            {pendingLocalTokens.length > 0 || pendingVaultVideos.length > 0 ? (
              <div className="sdh-pick-summary" aria-label="已选择的视频">
                {pendingLocalTokens.length > 0 ? (
                  <span className="sdh-pick-chip">
                    本机视频 · {pendingLocalTokens.reduce((sum, entry) => sum + entry.fileCount, 0)}
                    <button
                      type="button"
                      className="sdh-chip-remove"
                      aria-label="移除已选本机视频"
                      onClick={() => setPendingLocalTokens([])}
                    >
                      <CloseIcon size={11} />
                    </button>
                  </span>
                ) : null}
                {pendingVaultVideos.length > 0 ? (
                  <span className="sdh-pick-chip">
                    Vault · {pendingVaultVideos.length}
                    <button
                      type="button"
                      className="sdh-chip-remove"
                      aria-label="移除已选 Vault 视频"
                      onClick={() => setPendingVaultVideos([])}
                    >
                      <CloseIcon size={11} />
                    </button>
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
          <button
            type="submit"
            className="sdh-btn sdh-btn--primary sdh-intake-submit"
            disabled={intakeBusy || !canSubmitIntake}
            data-testid="desk-intake-submit"
          >
            {intakeBusy ? '正在录入…' : '录入案头'}
          </button>
        </div>
      </form>
    </section>
  );

  const renderFilterBar = (): ReactElement => (
    <div className="sdh-filters" role="group" aria-label="清单筛选" data-testid="desk-filters">
      {DESK_FILTERS.map((entry) => (
        <button
          key={entry.id}
          type="button"
          className={`sdh-filter${filter === entry.id ? ' is-active' : ''}`}
          aria-pressed={filter === entry.id}
          data-filter={entry.id}
          onClick={() => setFilter(entry.id)}
        >
          {entry.label}
        </button>
      ))}
    </div>
  );

  const renderProjectFilter = (): ReactElement | null => {
    if (!selectedProject) return null;
    return (
      <div className="sdh-project-filter-row" data-testid="desk-project-filter">
        <span className="sdh-project-filter">
          <span
            className="sdh-dot"
            style={{ background: projectColorHex(selectedProject.color) }}
            aria-hidden="true"
          />
          <span className="sdh-project-filter-name">{selectedProject.name}</span>
          <button
            type="button"
            className="sdh-project-filter-clear"
            aria-label="清除项目筛选"
            onClick={() => setSelectedProjectId(null)}
          >
            清除
          </button>
        </span>
      </div>
    );
  };

  const renderItemRow = (item: StudyDeskItem, nextVideo?: StudyDeskItem): ReactElement => {
    const status = describeItemStatus(item, currentToday);
    const primary = resolveItemPrimaryAction(item);
    const menuOpen = itemMenu?.itemId === item.id;
    const highlighted = highlightedItemId === item.id;
    const busy = busyId === item.id;
    const rawItemError = itemErrors[item.id] ?? item.linkedTaskError;
    const itemError = rawItemError
      ?.replace(/https?:\/\/[^\s]+/g, '[链接]')
      .replace(/(?:[A-Za-z]:\\|\/)(?:[^\s:]+[\\/])+[^\s:]*/g, '[路径]');
    const isMissingTool =
      !!itemError && /yt-dlp/i.test(itemError) && /未安装|not found|missing/i.test(itemError);
    const isTodoDone = item.kind === 'todo' && (item.completed || item.status === 'todo_done');
    return (
      <li
        key={item.id}
        className={`sdh-item${highlighted ? ' is-highlighted' : ''}${selecting ? ' is-selecting' : ''}`}
        data-item-id={item.id}
        data-kind={item.kind}
        data-status={item.status}
        data-highlighted={highlighted ? 'true' : undefined}
        onClick={() => {
          if (selecting) toggleSelection(item.id);
        }}
      >
        <div className="sdh-item-row">
          {selecting ? (
            <button
              type="button"
              role="checkbox"
              aria-label={`选择：${item.title}`}
              aria-checked={selectedItems.has(item.id)}
              className={`sdh-check${selectedItems.has(item.id) ? ' is-checked' : ''}`}
              onClick={(event) => {
                event.stopPropagation();
                toggleSelection(item.id);
              }}
            >
              {selectedItems.has(item.id) ? <CheckIcon size={13} /> : null}
            </button>
          ) : item.kind === 'todo' ? (
            <button
              type="button"
              role="checkbox"
              aria-checked={item.completed}
              aria-label={item.completed ? `恢复待办：${item.title}` : `完成待办：${item.title}`}
              className={`sdh-check${item.completed ? ' is-checked' : ''}`}
              disabled={busy}
              onClick={(event) => {
                event.stopPropagation();
                void toggleTodo(item);
              }}
              data-sdh-slot="type"
              data-sdh-primary-action="toggle"
            >
              {item.completed ? <CheckIcon size={13} /> : null}
            </button>
          ) : (
            <span className="sdh-item-type" aria-hidden="true" data-sdh-slot="type">
              {item.kind === 'local_video' ? (
                <LocalVideoIcon size={16} />
              ) : (
                <WebVideoIcon size={16} />
              )}
            </span>
          )}
          <div className="sdh-item-body">
            <div className="sdh-item-line">
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  if (selecting) toggleSelection(item.id);
                  else void handlePrimaryAction(item);
                }}
                disabled={!!busyId && !selecting}
                className={`sdh-item-title${isTodoDone ? ' is-done' : ''}`}
                title={[item.title, item.sourceUrl ? item.sourceUrl.split(/[?#]/)[0] : null]
                  .filter(Boolean)
                  .join('\n')}
                data-sdh-slot="title"
              >
                {item.title}
              </button>
              {item.projectName ? (
                <span
                  className="sdh-item-project"
                  title={`归属项目：${item.projectName}${item.projectArchived ? '（已归档）' : ''}`}
                  data-sdh-slot="project"
                >
                  <span
                    className="sdh-dot sdh-item-project-dot"
                    style={{ background: projectColorHex(item.projectColor) }}
                    aria-hidden="true"
                  />
                  {item.projectName}
                </span>
              ) : null}
            </div>
            <div className="sdh-item-line sdh-item-line--meta">
              <span
                className={`sdh-item-status sdh-tone--${status.tone}`}
                data-sdh-slot="status"
                data-tone={status.tone}
              >
                {itemError ? '蒸馏失败' : status.label}
              </span>
              {itemError ? (
                <span
                  className="sdh-item-error"
                  title={itemError.replace(/https?:\/\/[^\s]+/g, '[链接]')}
                >
                  {isMissingTool
                    ? '未安装 yt-dlp'
                    : itemError.replace(/https?:\/\/[^\s]+/g, '[链接]')}
                </span>
              ) : null}
              {isMissingTool ? (
                <>
                  <button
                    type="button"
                    className="sdh-error-action"
                    disabled={selecting}
                    onClick={(event) => {
                      event.stopPropagation();
                      void navigator.clipboard
                        .writeText(desktopSystemLabels().ytDlp)
                        .then(() => {
                          setCopiedId(item.id);
                          window.setTimeout(() => setCopiedId(null), 2000);
                        })
                        .catch(() => showFlash('error', '复制失败'));
                    }}
                  >
                    {copiedId === item.id ? '已复制' : '复制安装命令'}
                  </button>
                  <button
                    type="button"
                    className="sdh-error-action"
                    disabled={selecting}
                    onClick={(event) => {
                      event.stopPropagation();
                      void handlePrimaryAction(item);
                    }}
                  >
                    学习台打开
                  </button>
                </>
              ) : null}
            </div>
          </div>
          {item.kind !== 'todo' ? (
            <button
              type="button"
              className={`sdh-btn sdh-btn--sm sdh-primary-action sdh-primary-action--${primary.kind}`}
              disabled={primary.disabled || !!busyId || selecting}
              title={primary.disabled ? (primary.disabledReason ?? undefined) : undefined}
              onClick={(event) => {
                event.stopPropagation();
                void handlePrimaryAction(item);
              }}
              data-sdh-slot="primary"
              data-sdh-primary-action={primary.kind}
            >
              {primary.label}
            </button>
          ) : null}
          <div
            className="sdh-item-more"
            data-sdh-float-root
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              className="sdh-icon-btn sdh-item-more-btn"
              aria-label={`更多操作：${item.title}`}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => {
                setProjectMenuId(null);
                setVaultOpen(false);
                setItemMenu((current) =>
                  current?.itemId === item.id ? null : { itemId: item.id, mode: 'main' }
                );
              }}
              disabled={!!busyId || selecting}
            >
              <MoreIcon size={16} />
            </button>
            {menuOpen ? (
              <div className="sdh-menu" role="menu">
                {itemMenu?.mode === 'project' ? (
                  <>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={item.projectId === null}
                      className="sdh-menu-item"
                      onClick={() => void handleChangeItemProject(item, null)}
                    >
                      未归类
                    </button>
                    {activeForSelect.map((project) => (
                      <button
                        key={project.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={item.projectId === project.id}
                        className="sdh-menu-item"
                        onClick={() => void handleChangeItemProject(item, project.id)}
                      >
                        <span
                          className="sdh-dot"
                          style={{ background: projectColorHex(project.color) }}
                          aria-hidden="true"
                        />
                        {project.name}
                      </button>
                    ))}
                  </>
                ) : (
                  <>
                    {item.kind !== 'todo' ? (
                      <>
                        <button
                          type="button"
                          role="menuitem"
                          className="sdh-menu-item"
                          onClick={() => void handleDistill(item)}
                        >
                          {item.status === 'video_failed' || item.status === 'video_cancelled'
                            ? '重新蒸馏'
                            : '一键蒸馏'}
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="sdh-menu-item"
                          disabled={!item.noteRelPath || item.noteMissing || item.noteConflict}
                          onClick={() => {
                            setItemMenu(null);
                            void openNoteForItem(item);
                          }}
                        >
                          查看笔记
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="sdh-menu-item"
                          disabled={!nextVideo}
                          onClick={() => {
                            setItemMenu(null);
                            if (nextVideo) void handlePrimaryAction(nextVideo);
                          }}
                        >
                          下一条
                        </button>
                        {item.kind === 'web_video' ? (
                          <button
                            type="button"
                            role="menuitem"
                            className="sdh-menu-item"
                            onClick={() => {
                              setItemMenu(null);
                              if (client?.refreshTitle)
                                void client.refreshTitle({ itemId: item.id }).then((result) => {
                                  if (!result.ok) showFlash('error', result.error);
                                  else showFlash('info', '已请求刷新标题');
                                });
                              else showFlash('error', '标题刷新服务尚未就绪');
                            }}
                          >
                            刷新标题
                          </button>
                        ) : null}
                      </>
                    ) : null}
                    <button
                      type="button"
                      role="menuitem"
                      className="sdh-menu-item"
                      onClick={() => {
                        setItemMenu(null);
                        setItemEdit(item);
                      }}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="sdh-menu-item"
                      onClick={() => setItemMenu({ itemId: item.id, mode: 'project' })}
                    >
                      改项目
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="sdh-menu-item sdh-menu-item--danger"
                      onClick={() => void handleHideItem(item)}
                    >
                      移出清单
                    </button>
                  </>
                )}
              </div>
            ) : null}
          </div>
        </div>
      </li>
    );
  };

  const renderListPane = (): ReactElement => (
    <section className="sdh-pane sdh-pane-list" aria-labelledby={listHeadingId}>
      <div className="sdh-pane-head">
        <h2 id={listHeadingId} className="sdh-pane-title">
          案头清单
        </h2>
        <button
          type="button"
          className="sdh-btn sdh-btn--xs sdh-btn--quiet sdh-select-mode"
          aria-pressed={selecting}
          onClick={() => {
            setItemMenu(null);
            setSelecting(!selecting);
            setSelectedItems(new Set());
          }}
        >
          {selecting ? '取消多选' : '多选'}
        </button>
      </div>
      <div className="sdh-list-tools">
        {renderFilterBar()}
        {renderProjectFilter()}
      </div>
      {selecting ? (
        (() => {
          const allDeskItems = snapshot?.items ?? [];
          const selectedDeskRows = allDeskItems.filter((item) => selectedItems.has(item.id));
          const selectedVideoRows = selectedDeskRows.filter((item) => item.kind !== 'todo');
          const preparableVideoRows = selectedVideoRows.filter(
            (item) =>
              item.status !== 'video_distilled' &&
              item.status !== 'video_distilled_note_missing' &&
              item.status !== 'video_distilled_conflict'
          );
          const preparableCount = preparableVideoRows.length;
          const handleBatchPrepare = (): void => {
            if (preparableCount === 0 || preparingBatch || busyId) return;
            const bridge =
              injectedPrepareQueueClient ??
              (typeof window !== 'undefined'
                ? (window.studyDesk?.prepareQueue ?? window.studydesk?.prepareQueue)
                : undefined);
            if (!bridge?.enqueue) {
              showFlash('error', '后台备料队列尚未就绪');
              return;
            }
            setPreparingBatch(true);
            setBusyId('prepare');
            void bridge
              .enqueue({
                source: 'desk',
                itemIds: selectedVideoRows.map((item) => item.id)
              })
              .then((result) => {
                if (!result.ok) {
                  showFlash('error', result.error);
                  return;
                }
                setSelectedItems(new Set());
                setSelecting(false);
                showFlash('info', formatPrepareEnqueueToast(result));
              })
              .catch((error: unknown) => {
                showFlash(
                  'error',
                  error instanceof Error ? error.message : '加入后台备料队列失败'
                );
              })
              .finally(() => {
                setPreparingBatch(false);
                setBusyId(null);
              });
          };
          return (
            <div className="sdh-selection-bar" role="region" aria-label="批量操作" data-testid="desk-selection-bar">
              <span className="sdh-selection-count">已选择 {selectedItems.size} 条</span>
              <select
                className="sdh-select"
                aria-label="目标项目"
                value={moveProjectId}
                onChange={(event) => setMoveProjectId(event.target.value)}
              >
                <option value="">未归类</option>
                {activeForSelect.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="sdh-btn sdh-btn--xs sdh-btn--quiet"
                disabled={!selectedItems.size || !!busyId}
                onClick={() => {
                  if (!client?.moveItems) {
                    showFlash('error', '批量归组服务尚未就绪');
                    return;
                  }
                  setBusyId('move');
                  void client
                    .moveItems({ itemIds: [...selectedItems], projectId: moveProjectId || null })
                    .then(async (result) => {
                      if (!result.ok) showFlash('error', result.error);
                      else {
                        setSelectedItems(new Set());
                        setSelecting(false);
                        await refreshSnapshot();
                      }
                    })
                    .finally(() => setBusyId(null));
                }}
              >
                移入项目
              </button>
              <button
                type="button"
                className="sdh-btn sdh-btn--xs sdh-btn--primary sdh-bulk-prepare-btn"
                disabled={preparableCount === 0 || !!busyId || preparingBatch}
                onClick={handleBatchPrepare}
                title={
                  preparableCount === 0
                    ? '所选条目中没有可备料的视频或链接（已排除待办与已蒸馏项）'
                    : `将 ${preparableCount} 项加入后台备料队列`
                }
                data-testid="desk-bulk-prepare"
              >
                <span className="sdh-fixed-label">
                  <span className={preparingBatch ? 'is-hidden' : undefined}>
                    后台备料 ({preparableCount})
                  </span>
                  <span className={preparingBatch ? undefined : 'is-hidden'} aria-hidden={!preparingBatch}>
                    入队中…
                  </span>
                </span>
              </button>
            </div>
          );
        })()
      ) : null}
      {filteredItems.length > 0 ? (
        <div className="sdh-groups" data-testid="desk-item-list">
          {deskGroupTree.roots.map(function renderGroup(node: DeskGroupNode): ReactElement {
            const key = node.key;
            const expanded = expandedGroups.has(key);
            const limit = groupVisibleLimits[key] ?? INITIAL_GROUP_ROWS;
            const direct = node.directItems;
            const visibleRows = direct.slice(0, limit);
            const remainingRows = Math.max(0, direct.length - visibleRows.length);
            const nextMap = deskGroupTree.nextVideoByGroupKey.get(key);
            return (
              <div className="sdh-group" key={key}>
                <button
                  type="button"
                  className="sdh-group-head"
                  aria-expanded={expanded}
                  title={node.fullTitle}
                  onClick={() => toggleGroup(key, expanded)}
                >
                  <span className="sdh-group-label" title={node.fullTitle}>
                    <span
                      className={`sdh-group-chevron${expanded ? ' is-expanded' : ''}`}
                      aria-hidden="true"
                    >
                      <svg
                        viewBox="0 0 16 16"
                        width="13"
                        height="13"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.7"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M6 3.5 10.5 8 6 12.5" />
                      </svg>
                    </span>
                    <span className="sdh-group-name" title={node.label}>
                      {node.label}
                    </span>
                  </span>
                  <span className="sdh-group-count">
                    {node.doneCount}/{node.totalCount}
                  </span>
                </button>
                {expanded ? (
                  <div className="sdh-group-content">
                    {visibleRows.length > 0 ? (
                      <ul className="sdh-items">
                        {visibleRows.map((item) =>
                          renderItemRow(
                            item,
                            item.kind === 'todo' ? undefined : nextMap?.get(item.id)
                          )
                        )}
                      </ul>
                    ) : null}
                    {node.children.map((child) => renderGroup(child))}
                    {remainingRows > 0 ? (
                      <button
                        type="button"
                        className="sdh-group-more"
                        onClick={() =>
                          setGroupVisibleLimits((previous) => ({
                            ...previous,
                            [key]: (previous[key] ?? INITIAL_GROUP_ROWS) + GROUP_PAGE_STEP
                          }))
                        }
                      >
                        展开其余 {remainingRows} 条
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="sdh-empty" data-testid="desk-list-empty">
          <p className="sdh-empty-title">
            {snapshot && snapshot.items.length === 0
              ? '案头还是空的'
              : selectedProject
                ? '这个项目下还没有匹配的条目'
                : '当前筛选下没有条目'}
          </p>
          <p className="sdh-empty-copy">
            {snapshot && snapshot.items.length === 0
              ? '粘贴视频链接或写一条待办，从上方录入开始。'
              : '可以切换筛选，或查看全部条目。'}
          </p>
          {selectedProjectId || filter !== 'all' ? (
            <button
              type="button"
              className="sdh-btn sdh-btn--xs sdh-btn--quiet"
              onClick={() => {
                setFilter('all');
                setSelectedProjectId(null);
              }}
            >
              查看全部
            </button>
          ) : null}
        </div>
      )}
    </section>
  );

  const renderProjectRow = (project: StudyProjectProgress): ReactElement => {
    const selected = selectedProjectId === project.id;
    const percent = projectProgressPercent(project);
    const dateRange = formatProjectDateRange(project);
    const rangePercent = dateRange ? projectDateRangePercent(project, timelineScale) : null;
    const menuOpen = projectMenuId === project.id;
    return (
      <li
        key={project.id}
        className={`sdh-project${selected ? ' is-selected' : ''}`}
        data-project-id={project.id}
        data-selected={selected ? 'true' : 'false'}
      >
        <button
          type="button"
          className="sdh-project-main"
          aria-pressed={selected}
          aria-label={`筛选项目：${project.name}`}
          onClick={() => toggleProjectFilter(project.id)}
        >
          <span className="sdh-project-top">
            <span className="sdh-project-name">
              <span
                className="sdh-dot sdh-project-dot"
                style={{ background: projectColorHex(project.color) }}
                aria-hidden="true"
              />
              <span className="sdh-project-name-text">{project.name}</span>
            </span>
            <span className={`sdh-project-count${project.totalCount === 0 ? ' is-empty' : ''}`}>
              {project.totalCount === 0 ? '暂无条目' : `${project.doneCount}/${project.totalCount}`}
            </span>
          </span>
          {dateRange ? <span className="sdh-project-range">{dateRange}</span> : null}
          <span
            className="sdh-progress"
            role="progressbar"
            aria-label={`${project.name} 完成进度`}
            aria-valuemin={0}
            aria-valuemax={Math.max(1, project.totalCount)}
            aria-valuenow={project.doneCount}
            data-sdh-progress-mode={rangePercent ? 'calendar' : 'simple'}
            data-progress={percent}
            data-range-left={rangePercent ? rangePercent.left : undefined}
            data-range-width={rangePercent ? rangePercent.width : undefined}
          >
            <span className="sdh-progress-track">
              {rangePercent ? (
                <span
                  className="sdh-progress-range"
                  style={{
                    left: `${rangePercent.left}%`,
                    width: `${rangePercent.width}%`
                  }}
                  aria-hidden="true"
                />
              ) : null}
              <span
                className="sdh-progress-fill"
                style={{ width: `${percent}%` }}
                aria-hidden="true"
              />
            </span>
          </span>
        </button>
        <div className="sdh-project-more" data-sdh-float-root>
          <button
            type="button"
            className="sdh-icon-btn sdh-project-more-btn"
            aria-label={`项目操作：${project.name}`}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => {
              setItemMenu(null);
              setVaultOpen(false);
              setProjectMenuId((current) => (current === project.id ? null : project.id));
            }}
          >
            <MoreIcon size={16} />
          </button>
          {menuOpen ? (
            <div className="sdh-menu sdh-menu--right" role="menu">
              <button
                type="button"
                role="menuitem"
                className="sdh-menu-item"
                onClick={() => {
                  setProjectMenuId(null);
                  setProjectDialog({ mode: 'edit', project });
                }}
              >
                编辑
              </button>
              <button
                type="button"
                role="menuitem"
                className="sdh-menu-item sdh-menu-item--danger"
                onClick={() => {
                  setProjectMenuId(null);
                  setProjectDialog({ mode: 'archive', project });
                }}
              >
                归档
              </button>
            </div>
          ) : null}
        </div>
      </li>
    );
  };

  const renderProjectsPane = (): ReactElement => (
    <aside className="sdh-pane sdh-pane-projects" aria-labelledby={projectsHeadingId}>
      <div className="sdh-pane-head">
        <h2 id={projectsHeadingId} className="sdh-pane-title">
          项目进度
        </h2>
        <button
          type="button"
          className="sdh-btn sdh-btn--xs sdh-btn--quiet sdh-project-create"
          onClick={() => {
            setProjectMenuId(null);
            setProjectDialog({ mode: 'create' });
          }}
          data-testid="desk-create-project"
        >
          <PlusIcon size={13} />
          <span>新建项目</span>
        </button>
      </div>
      {activeProjects.length > 0 ? (
        <>
          {timelineScale ? (
            <div className="sdh-scale" data-testid="desk-project-scale" aria-hidden="true">
              <span>{timelineScale.startDate}</span>
              <span>{timelineScale.endDate}</span>
            </div>
          ) : null}
          <ul className="sdh-projects-list" data-testid="desk-project-list">
            {visibleProjects.map((project) => renderProjectRow(project))}
          </ul>
          {activeProjects.length > MAX_VISIBLE_PROJECTS ? (
            <button
              type="button"
              className="sdh-projects-toggle"
              onClick={() => setShowAllProjects((current) => !current)}
              aria-expanded={showAllProjects}
            >
              {showAllProjects ? '收起项目' : `展开其余 ${hiddenProjectCount} 个项目`}
            </button>
          ) : null}
          {archivedProjects.length > 0 ? (
            <p className="sdh-archived-note">已归档 {archivedProjects.length} 个项目</p>
          ) : null}
        </>
      ) : (
        <div className="sdh-empty sdh-empty--projects" data-testid="desk-projects-empty">
          <p className="sdh-empty-title">还没有项目</p>
          <p className="sdh-empty-copy">用一个项目，把相关的视频与待办收在一起。</p>
        </div>
      )}
    </aside>
  );

  return (
    <div ref={rootRef} className="sdh-root" data-testid="studydesk-home">
      <div
        ref={(node) => {
          scrollPortRef.current = node;
        }}
        className="sdh-scroll"
        onScroll={(event) => {
          scrollTopRef.current = event.currentTarget.scrollTop;
        }}
      >
        <div className="sdh-page">
          <header className="sdh-header">
            <h1 className="sdh-title" data-testid="desk-page-title">
              研习案头
            </h1>
            <button
              type="button"
              className="sdh-search"
              onClick={() => openSearch?.()}
              aria-label={`搜索（${shortcuts.search}）`}
              data-testid="desk-search-button"
            >
              <SearchIcon size={15} />
              <span>搜索</span>
              <kbd className="sdh-kbd">{shortcuts.search}</kbd>
            </button>
          </header>

          <div className="sdh-continue-row" data-testid="desk-continue-line">
            {continueTarget ? (
              <button
                type="button"
                className="sdh-continue"
                onClick={() => resumeLastCourse?.(continueTarget.url)}
              >
                <span className="sdh-continue-label">继续学习</span>
                <span className="sdh-continue-title">{continueTarget.title}</span>
                {continueTarget.title !== continueTarget.source ? (
                  <span className="sdh-continue-source">{continueTarget.source}</span>
                ) : null}
                <span className="sdh-continue-go">继续</span>
              </button>
            ) : (
              <div className="sdh-continue sdh-continue--empty">
                <span className="sdh-continue-label">继续学习</span>
                <span className="sdh-continue-empty-copy">还没有最近的学习记录</span>
              </div>
            )}
          </div>

          {snapshot ? (
            <>
              {renderIntake()}
              <div className="sdh-columns">
                {renderListPane()}
                {renderProjectsPane()}
              </div>
            </>
          ) : (
            renderStateCard()
          )}

          <footer className="sdh-footer">
            <nav className="sdh-quiet-nav" aria-label="常用模块">
              <button
                type="button"
                onClick={() => (onOpenWeb ? onOpenWeb() : onNavigate?.('workbench'))}
              >
                学习台
              </button>
              <span aria-hidden="true">·</span>
              <button type="button" onClick={() => onNavigate?.('tasks')}>
                蒸馏池
              </button>
              <span aria-hidden="true">·</span>
              <button type="button" onClick={() => onNavigate?.('vault')}>
                笔记库
              </button>
              {pdfVisible ? (
                <>
                  <span aria-hidden="true">·</span>
                  <button type="button" onClick={() => onNavigate?.('pdf')}>
                    文档
                  </button>
                </>
              ) : null}
              {practiceVisible ? (
                <>
                  <span aria-hidden="true">·</span>
                  <button type="button" onClick={() => onNavigate?.('practice')}>
                    练习
                  </button>
                </>
              ) : null}
            </nav>
            <p className="sdh-footer-note">清单一律保存在本机。</p>
          </footer>
        </div>
      </div>

      {flash ? (
        <div
          className={`sdh-toast sdh-toast--${flash.tone}`}
          role={flash.tone === 'error' ? 'alert' : 'status'}
          data-testid="desk-toast"
        >
          <span>{flash.message}</span>
          <button
            type="button"
            className="sdh-icon-btn"
            aria-label="关闭提示"
            onClick={() => setFlash(null)}
          >
            <CloseIcon size={13} />
          </button>
        </div>
      ) : null}

      {batchResult ? (
        <DeskBatchNotice
          result={batchResult}
          onClose={() => setBatchResult(null)}
          onOpenNote={(detail) => void handleNoticeOpenNote(detail)}
          onLocateItem={locateItem}
          onOpenTask={handleNoticeOpenTask}
        />
      ) : null}

      {projectDialog ? (
        <ProjectDialog
          mode={projectDialog.mode}
          project={projectDialog.mode === 'create' ? undefined : projectDialog.project}
          defaultColor={(activeProjects.length % PROJECT_COLORS.length) as DeskProjectColor}
          onClose={() => setProjectDialog(null)}
          onSave={handleSaveProject}
          onArchive={handleArchiveProject}
        />
      ) : null}

      {itemEdit ? (
        <ItemEditDialog
          item={itemEdit}
          projects={activeProjects}
          onClose={() => setItemEdit(null)}
          onSave={handleSaveItem}
        />
      ) : null}
    </div>
  );
}
