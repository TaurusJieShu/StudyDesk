import type { DistillTask, DistillTaskStatus } from './tasks';

export const DISTILL_QUEUE_SEARCH_DEBOUNCE_MS = 150;
export const DISTILL_GROUP_INITIAL_LIMIT = 12;
export const DISTILL_GROUP_EXPAND_STEP = 24;

export const DISTILL_QUEUE_STATUS_FILTERS = [
  'all',
  'ready_for_agent',
  'preparing',
  'distilled',
  'failed',
  'cancelled',
  'archived'
] as const;

export type DistillQueueStatusBucket = Exclude<DistillTaskStatus, 'queued'>;
export type DistillQueueStatusFilter =
  'all' | 'archived' | (typeof DISTILL_QUEUE_STATUS_FILTERS)[number];
export type DistillQueueViewMode = 'grouped' | 'timeline';

export type DistillQueueGroupKind = 'project' | 'series' | 'pending-other' | 'history-other';

export interface DistillQueueProjectRef {
  id: string;
  name: string;
}

/** True only for a non-blank active project id/name; archived or blank rows are excluded. */
export function isSelectableDistillQueueProject(project: {
  id?: unknown;
  name?: unknown;
  archivedAt?: unknown;
}): project is { id: string; name: string } {
  return (
    typeof project.id === 'string' &&
    project.id.trim() !== '' &&
    typeof project.name === 'string' &&
    project.name.trim() !== '' &&
    (project.archivedAt === null || project.archivedAt === undefined || project.archivedAt === '')
  );
}

export interface DistillQueueTaskLike extends DistillTask {
  /** Optional linked StudyDesk project name; task records in AppState stay unchanged. */
  projectName?: string | null;
  /** Explicit removal marker: suppress automatic project re-inference while null projectId. */
  projectRemovedAt?: string | null;
}

export interface DistillQueueGroupingOptions {
  statusFilter?: DistillQueueStatusFilter;
  searchQuery?: string;
  projectNameByTaskId?: Readonly<Record<string, string | null | undefined>>;
  /** StudyDesk desk projects (id + name); used for explicit projectId names and same-name merges. */
  projects?: readonly (DistillQueueProjectRef | string)[];
  /** Existing desk project names only (same-name merge helper). */
  projectNames?: readonly string[];
  /** Expand completed-only groups too (used when the user explicitly filters/searches history). */
  expandHistory?: boolean;
}

export interface DistillQueueGroup {
  key: string;
  kind: DistillQueueGroupKind;
  label: string;
  tasks: DistillQueueTaskLike[];
  pendingCount: number;
  completedCount: number;
  totalCount: number;
  defaultExpanded: boolean;
}

export interface DistillGroupPage<T = DistillQueueTaskLike> {
  visibleTasks: T[];
  visibleCount: number;
  hiddenCount: number;
  limit: number;
}

const PENDING_STATUSES: ReadonlySet<DistillTaskStatus> = new Set([
  'queued',
  'preparing',
  'ready_for_agent',
  'failed'
]);

const SERIES_TAG_PATTERN =
  /【([^】]{1,48})】|［([^］]{1,48})］|「([^」]{1,48})」|\[([^\]]{1,48})\]/g;
const TRAILING_SERIES_TAG_PATTERN =
  /【([^】]{1,48})】[\s。，、；：！？.!?,;:…—–\-~～·•]*$/;

export function distillQueueStatusBucket(status: DistillTaskStatus): DistillQueueStatusBucket {
  return status === 'queued' ? 'preparing' : status;
}

export function isPendingDistillStatus(status: DistillTaskStatus): boolean {
  return PENDING_STATUSES.has(status);
}

export function isCompletedDistillStatus(status: DistillTaskStatus): boolean {
  return status === 'distilled';
}

export interface ExtractedSeriesTag {
  /** Normalized identity used for matching across bracket styles and spacing. */
  key: string;
  /** Original bracketed label, e.g. `【动手学深度学习v2】`. */
  label: string;
}

function normalizeIdentity(value: string): string {
  return value.replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Extracts a bracketed series/course tag from a task title.
 * A trailing non-empty `【系列名】` (ignoring trailing spaces/punctuation) wins
 * so multi-tag titles like `【直播精华】01【数学】` split by their series suffix.
 * When no trailing `【...】` tag is present, falls back to Chinese brackets
 * (`【】` / `［］` / `「」`) over ASCII `[]`, then longest, then earliest.
 */
export function extractDistillSeriesTag(title: string): ExtractedSeriesTag | null {
  const source = title ?? '';
  if (!source) return null;
  const trailing = TRAILING_SERIES_TAG_PATTERN.exec(source);
  if (trailing) {
    const rawContent = trailing[1] ?? '';
    const normalized = normalizeIdentity(rawContent);
    if (normalized) {
      return { key: normalized, label: `【${rawContent}】` };
    }
  }
  SERIES_TAG_PATTERN.lastIndex = 0;
  let best: {
    priority: number;
    length: number;
    index: number;
    tag: ExtractedSeriesTag;
  } | null = null;
  let match: RegExpExecArray | null;
  while ((match = SERIES_TAG_PATTERN.exec(source)) !== null) {
    const content = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? '').trim();
    const normalized = normalizeIdentity(content);
    if (!normalized) continue;
    const isChineseBracket =
      match[1] !== undefined || match[2] !== undefined || match[3] !== undefined;
    const priority = isChineseBracket ? 2 : 1;
    const length = normalized.length;
    if (
      !best ||
      priority > best.priority ||
      (priority === best.priority && length > best.length) ||
      (priority === best.priority && length === best.length && match.index < best.index)
    ) {
      best = {
        priority,
        length,
        index: match.index,
        tag: { key: normalized, label: match[0].trim() }
      };
    }
  }
  SERIES_TAG_PATTERN.lastIndex = 0;
  return best?.tag ?? null;
}

function safeDecodeUri(value: string): string {
  if (!value.includes('%')) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeSearchQuery(query: string | undefined): string {
  return (query ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Case-insensitive search over the visible title and source identity. Multiple
 * whitespace-separated keywords must all match (AND semantics).
 */
export function matchesDistillQueueSearch(
  task: Pick<
    DistillTask,
    'title' | 'course' | 'subject' | 'lesson' | 'sourceUrl' | 'localPath' | 'source'
  >,
  query: string | undefined
): boolean {
  const normalized = normalizeSearchQuery(query);
  if (!normalized) return true;
  const tokens = normalized.split(' ').filter(Boolean);
  if (tokens.length === 0) return true;
  const haystack = [
    task.title,
    task.course,
    task.subject,
    task.lesson,
    task.sourceUrl,
    task.localPath ?? '',
    task.source ?? ''
  ]
    .map((value) => safeDecodeUri(String(value ?? '')).toLowerCase())
    .join(' ');
  return tokens.every((token) => haystack.includes(token));
}

export function matchesDistillQueueStatus(
  task: Pick<DistillTask, 'status' | 'archivedAt'>,
  statusFilter: DistillQueueStatusFilter = 'all'
): boolean {
  if (statusFilter === 'archived') return Boolean(task.archivedAt);
  if (task.archivedAt) return false;
  return statusFilter === 'all' || distillQueueStatusBucket(task.status) === statusFilter;
}

export function filterDistillQueueTasks(
  tasks: readonly DistillQueueTaskLike[],
  options: Pick<DistillQueueGroupingOptions, 'statusFilter' | 'searchQuery'> = {}
): DistillQueueTaskLike[] {
  const statusFilter = options.statusFilter ?? 'all';
  const searchQuery = options.searchQuery;
  return tasks.filter(
    (task) =>
      matchesDistillQueueStatus(task, statusFilter) && matchesDistillQueueSearch(task, searchQuery)
  );
}

function taskTimeValue(task: Pick<DistillTask, 'createdAt' | 'updatedAt'>): number {
  for (const raw of [task.updatedAt, task.createdAt]) {
    const parsed = Date.parse(raw ?? '');
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

/** Newest-first time list, preserving the incoming order when timestamps tie. */
export function listDistillQueueTasks(
  tasks: readonly DistillQueueTaskLike[],
  options: Pick<DistillQueueGroupingOptions, 'statusFilter' | 'searchQuery'> = {}
): DistillQueueTaskLike[] {
  return filterDistillQueueTasks(tasks, options)
    .map((task, index) => ({ task, index, time: taskTimeValue(task) }))
    .sort((a, b) => b.time - a.time || a.index - b.index)
    .map((entry) => entry.task);
}

function projectNameOf(
  task: DistillQueueTaskLike,
  projectNameByTaskId: DistillQueueGroupingOptions['projectNameByTaskId']
): string | null {
  const mapped = projectNameByTaskId?.[task.id];
  const raw = typeof mapped === 'string' && mapped.trim() ? mapped : task.projectName;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.replace(/\s+/g, ' ').trim();
  return trimmed || null;
}

function normalizeProjectName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.replace(/\s+/g, ' ').trim();
  return trimmed || null;
}

function compareTimestampDesc(a: DistillQueueTaskLike[], b: DistillQueueTaskLike[]): number {
  const aLatest = a.reduce((max, task) => Math.max(max, taskTimeValue(task)), 0);
  const bLatest = b.reduce((max, task) => Math.max(max, taskTimeValue(task)), 0);
  return bLatest - aLatest;
}

const GROUP_KIND_ORDER: Record<DistillQueueGroupKind, number> = {
  project: 0,
  series: 1,
  'pending-other': 2,
  'history-other': 2
};

function historyOtherLabel(tasks: DistillQueueTaskLike[]): string {
  const hasDistilled = tasks.some((task) => task.status === 'distilled');
  const hasCancelled = tasks.some((task) => task.status === 'cancelled');
  if (hasDistilled && hasCancelled) return '已完成 / 其他';
  if (hasDistilled) return '已完成';
  if (hasCancelled) return '已取消';
  return '其他';
}

/**
 * Builds status-aware collapsible groups for the Distill Pool.
 *
 * Priority:
 *   1. Explicit `task.projectId` (resolved to the StudyDesk project name).
 *   2. Linked desk item project name (`projectNameByTaskId` / legacy `projectName`).
 *   3. Any-position `【系列名】` / `[系列名]` tag present on ≥2 tasks, merged
 *      into an existing same-name desk project header when one exists.
 *   4. Fallback `其他待处理` / `已完成 / 其他`.
 *
 * Archived tasks are strictly isolated from active buckets (and vice versa).
 */
export function groupDistillQueueTasks(
  tasks: readonly DistillQueueTaskLike[],
  options: DistillQueueGroupingOptions = {}
): DistillQueueGroup[] {
  const projectNameByTaskId = options.projectNameByTaskId;
  const projectNameById = new Map<string, string>();
  const knownProjectNames = new Map<string, string>();
  const rememberProject = (id: string | null | undefined, rawName: unknown): void => {
    const name = normalizeProjectName(rawName);
    if (!name) return;
    const identity = normalizeIdentity(name);
    if (!identity) return;
    if (id && !projectNameById.has(id)) projectNameById.set(id, name);
    if (!knownProjectNames.has(identity)) knownProjectNames.set(identity, name);
  };
  for (const project of options.projects ?? []) {
    if (typeof project === 'string') rememberProject(null, project);
    else rememberProject(project.id, project.name);
  }
  for (const name of options.projectNames ?? []) rememberProject(null, name);
  for (const name of Object.values(projectNameByTaskId ?? {})) rememberProject(null, name);
  for (const task of tasks) rememberProject(task.projectId ?? null, task.projectName);

  const archivedMode = options.statusFilter === 'archived';
  const seriesCounts = new Map<string, number>();
  const seriesTags = new Map<string, ExtractedSeriesTag | null>();

  for (const task of tasks) {
    if (archivedMode ? !task.archivedAt : Boolean(task.archivedAt)) continue;
    const tag = extractDistillSeriesTag(task.title);
    seriesTags.set(task.id, tag);
    if (tag) seriesCounts.set(tag.key, (seriesCounts.get(tag.key) ?? 0) + 1);
  }

  const filtered = filterDistillQueueTasks(tasks, options);
  const groups = new Map<
    string,
    {
      key: string;
      kind: DistillQueueGroupKind;
      label: string;
      tasks: DistillQueueTaskLike[];
    }
  >();

  for (const task of filtered) {
    const explicitProjectId =
      typeof task.projectId === 'string' && task.projectId.trim() ? task.projectId.trim() : null;
    const linkedProjectName =
      explicitProjectId || task.projectRemovedAt ? null : projectNameOf(task, projectNameByTaskId);
    let key: string;
    let kind: DistillQueueGroupKind;
    let label: string;

    if (explicitProjectId) {
      const explicitName =
        projectNameById.get(explicitProjectId) ??
        normalizeProjectName(task.projectName) ??
        normalizeProjectName(projectNameByTaskId?.[task.id]);
      const identity = explicitName ? normalizeIdentity(explicitName) : `id:${explicitProjectId}`;
      key = `project:${identity}`;
      kind = 'project';
      label = explicitName ? (knownProjectNames.get(identity) ?? explicitName) : '未命名项目';
    } else if (linkedProjectName) {
      const identity = normalizeIdentity(linkedProjectName);
      key = `project:${identity}`;
      kind = 'project';
      label = knownProjectNames.get(identity) ?? linkedProjectName;
    } else {
      const tag = task.projectRemovedAt ? null : (seriesTags.get(task.id) ?? null);
      const sameNameProject = tag ? knownProjectNames.get(tag.key) : undefined;
      if (tag && sameNameProject) {
        // A real desk project already owns this name: merge the series into
        // that project header instead of rendering a duplicate group.
        key = `project:${tag.key}`;
        kind = 'project';
        label = sameNameProject;
      } else if (tag && (seriesCounts.get(tag.key) ?? 0) >= 2) {
        key = `series:${tag.key}`;
        kind = 'series';
        label = tag.label;
      } else if (isPendingDistillStatus(task.status)) {
        key = 'other:pending';
        kind = 'pending-other';
        label = '其他待处理';
      } else {
        key = 'other:history';
        kind = 'history-other';
        label = '';
      }
    }

    let group = groups.get(key);
    if (!group) {
      group = { key, kind, label, tasks: [] };
      groups.set(key, group);
    }
    group.tasks.push(task);
  }

  const result: DistillQueueGroup[] = [];
  for (const group of groups.values()) {
    const pendingTasks = group.tasks.filter((task) => isPendingDistillStatus(task.status));
    const historyTasks = group.tasks.filter((task) => !isPendingDistillStatus(task.status));
    const orderedTasks = [...pendingTasks, ...historyTasks];
    const pendingCount = pendingTasks.length;
    const completedCount = orderedTasks.filter((task) =>
      isCompletedDistillStatus(task.status)
    ).length;
    result.push({
      key: group.key,
      kind: group.kind,
      label: group.kind === 'history-other' ? historyOtherLabel(orderedTasks) : group.label,
      tasks: orderedTasks,
      pendingCount,
      completedCount,
      totalCount: orderedTasks.length,
      defaultExpanded:
        pendingCount > 0 || options.expandHistory === true || options.statusFilter === 'archived'
    });
  }

  result.sort((a, b) => {
    const aHasPending = a.pendingCount > 0 ? 0 : 1;
    const bHasPending = b.pendingCount > 0 ? 0 : 1;
    if (aHasPending !== bHasPending) return aHasPending - bHasPending;

    if (aHasPending === 0) {
      if (a.pendingCount !== b.pendingCount) return b.pendingCount - a.pendingCount;
      const byRecency = compareTimestampDesc(a.tasks, b.tasks);
      if (byRecency !== 0) return byRecency;
      const byKind = GROUP_KIND_ORDER[a.kind] - GROUP_KIND_ORDER[b.kind];
      if (byKind !== 0) return byKind;
      return a.label.localeCompare(b.label);
    }

    const byKind = GROUP_KIND_ORDER[a.kind] - GROUP_KIND_ORDER[b.kind];
    if (byKind !== 0) return byKind;
    if (a.totalCount !== b.totalCount) return b.totalCount - a.totalCount;
    const byRecency = compareTimestampDesc(a.tasks, b.tasks);
    if (byRecency !== 0) return byRecency;
    return a.label.localeCompare(b.label);
  });

  return result;
}

function normalizeRequestedLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) {
    return DISTILL_GROUP_INITIAL_LIMIT;
  }
  return Math.max(1, Math.floor(limit));
}

export function paginateDistillGroupTasks<T>(
  tasks: readonly T[],
  requestedLimit?: number
): DistillGroupPage<T> {
  const limit = normalizeRequestedLimit(requestedLimit);
  const visibleTasks = tasks.slice(0, limit);
  return {
    visibleTasks: [...visibleTasks],
    visibleCount: visibleTasks.length,
    hiddenCount: Math.max(0, tasks.length - visibleTasks.length),
    limit
  };
}

/** Grows the group window by 24 from the 12-row baseline and clamps to the group size. */
export function expandDistillGroupLimit(currentLimit: number | undefined, total: number): number {
  const base =
    typeof currentLimit === 'number' && Number.isFinite(currentLimit) && currentLimit > 0
      ? Math.max(DISTILL_GROUP_INITIAL_LIMIT, Math.floor(currentLimit))
      : DISTILL_GROUP_INITIAL_LIMIT;
  const safeTotal = Math.max(0, Math.floor(Number.isFinite(total) ? total : 0));
  return Math.min(safeTotal, base + DISTILL_GROUP_EXPAND_STEP);
}
