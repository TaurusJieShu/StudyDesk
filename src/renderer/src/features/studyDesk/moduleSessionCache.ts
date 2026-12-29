import type { DeskFilter } from '../../modules/desk-home/types';

export interface HomeSessionState {
  filter: DeskFilter;
  selectedProjectId: string | null;
  showAllProjects: boolean;
  expandedGroups: string[];
  groupVisibleLimits: Record<string, number>;
  scrollTop: number;
  snapshot?: unknown;
}

export type QueueFilterStatus =
  | 'all'
  | 'ready_for_agent'
  | 'preparing'
  | 'distilled'
  | 'failed'
  | 'cancelled'
  | 'archived';

export interface QueueSessionState {
  filterStatus: QueueFilterStatus;
  inspectingTaskId: string | null;
  returnFocusTaskId: string | null;
  scrollTop: number;
}

export interface PdfSessionState {
  activeDocId: string | null;
  page: number;
  pdfZoom: number;
  fitMode: 'width' | 'page' | 'custom';
}

export interface WorkbenchModuleSessionCache {
  home?: HomeSessionState;
  queue?: QueueSessionState;
  pdf?: PdfSessionState;
}

/**
 * C06: lightweight in-memory session cache owned by WorkbenchPage's React tree.
 * It lives across module switches inside the workbench window, but never keeps
 * hidden modules mounted (so they never duplicate global listeners).
 */
export function createWorkbenchModuleSessionCache(): WorkbenchModuleSessionCache {
  return {};
}

export function restoreScrollTop(element: HTMLElement | null, scrollTop: number): void {
  if (!element || scrollTop <= 0) return;
  try {
    element.scrollTop = scrollTop;
  } catch {
    // Element may not be attached yet in tests.
  }
}

export function focusTaskTitleButton(
  root: HTMLElement | null,
  taskId: string | null | undefined
): boolean {
  if (!root || !taskId || typeof root.querySelector !== 'function') return false;
  const escaped = taskId.replace(/["\\]/g, '\\$&');
  const row = root.querySelector<HTMLElement>(`li[data-task-id="${escaped}"]`);
  const button =
    row?.querySelector<HTMLButtonElement>('.task-title-link') ??
    root.querySelector<HTMLButtonElement>(`li[data-task-id="${escaped}"] button.task-title-link`);
  if (!button || button.isConnected === false) return false;
  try {
    button.focus();
    return true;
  } catch {
    return false;
  }
}

export function clampRestoredPage(page: number, pageCount: number): number {
  const safeCount = Number.isFinite(pageCount) && pageCount > 0 ? Math.floor(pageCount) : 1;
  const safePage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
  return Math.min(safeCount, safePage);
}
