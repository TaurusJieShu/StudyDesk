import type { DocumentRecord } from '../../../../shared/pdfPpt';

export const PDF_PANE_WIDTHS_STORAGE_KEY = 'studydesk.pdf.paneWidths.v1';

export const SHELF_WIDTH_DEFAULT = 240;
export const SHELF_WIDTH_MIN = 180;
export const SHELF_WIDTH_MAX = 360;
export const EXCERPTS_WIDTH_DEFAULT = 296;
export const EXCERPTS_WIDTH_MIN = 220;
export const EXCERPTS_WIDTH_MAX = 420;

export interface PdfPaneWidths {
  shelfWidth: number;
  excerptsWidth: number;
}

export type PdfPaneSide = 'shelf' | 'excerpts';

export interface PdfPaneWidthStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export type PdfPendingDelete =
  { kind: 'doc'; docId: string } | { kind: 'excerpt'; excerptId: string } | null;

export function defaultPaneWidths(): PdfPaneWidths {
  return { shelfWidth: SHELF_WIDTH_DEFAULT, excerptsWidth: EXCERPTS_WIDTH_DEFAULT };
}

export function clampShelfWidth(value: number): number {
  if (!Number.isFinite(value)) return SHELF_WIDTH_DEFAULT;
  return Math.round(Math.min(SHELF_WIDTH_MAX, Math.max(SHELF_WIDTH_MIN, value)));
}

export function clampExcerptsWidth(value: number): number {
  if (!Number.isFinite(value)) return EXCERPTS_WIDTH_DEFAULT;
  return Math.round(Math.min(EXCERPTS_WIDTH_MAX, Math.max(EXCERPTS_WIDTH_MIN, value)));
}

export function clampPaneWidth(side: PdfPaneSide, value: number): number {
  return side === 'shelf' ? clampShelfWidth(value) : clampExcerptsWidth(value);
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function normalizePaneWidths(input: unknown): PdfPaneWidths {
  const fallback = defaultPaneWidths();
  if (!input || typeof input !== 'object') return fallback;
  const record = input as Record<string, unknown>;
  const shelf = toFiniteNumber(record.shelfWidth);
  const excerpts = toFiniteNumber(record.excerptsWidth);
  return {
    shelfWidth: shelf === null ? fallback.shelfWidth : clampShelfWidth(shelf),
    excerptsWidth: excerpts === null ? fallback.excerptsWidth : clampExcerptsWidth(excerpts)
  };
}

function resolveStorage(storage?: PdfPaneWidthStorage | null): PdfPaneWidthStorage | null {
  if (storage !== undefined) return storage;
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
  } catch {
    return null;
  }
  return null;
}

export function loadPaneWidths(storage?: PdfPaneWidthStorage | null): PdfPaneWidths {
  const fallback = defaultPaneWidths();
  try {
    const target = resolveStorage(storage);
    if (!target) return fallback;
    const raw = target.getItem(PDF_PANE_WIDTHS_STORAGE_KEY);
    if (!raw) return fallback;
    return normalizePaneWidths(JSON.parse(raw) as unknown);
  } catch {
    return fallback;
  }
}

export function savePaneWidths(widths: PdfPaneWidths, storage?: PdfPaneWidthStorage | null): void {
  try {
    const target = resolveStorage(storage);
    if (!target) return;
    target.setItem(PDF_PANE_WIDTHS_STORAGE_KEY, JSON.stringify(normalizePaneWidths(widths)));
  } catch {
    // localStorage can be unavailable (SSR / private mode / quota); widths stay in memory.
  }
}

export function resizePaneTo(
  widths: PdfPaneWidths,
  side: PdfPaneSide,
  width: number
): PdfPaneWidths {
  if (side === 'shelf') {
    return { ...widths, shelfWidth: clampShelfWidth(width) };
  }
  return { ...widths, excerptsWidth: clampExcerptsWidth(width) };
}

export function nudgePaneWidth(
  widths: PdfPaneWidths,
  side: PdfPaneSide,
  delta: number
): PdfPaneWidths {
  if (side === 'shelf') {
    return { ...widths, shelfWidth: clampShelfWidth(widths.shelfWidth + delta) };
  }
  return { ...widths, excerptsWidth: clampExcerptsWidth(widths.excerptsWidth + delta) };
}

export function resetPaneWidth(widths: PdfPaneWidths, side: PdfPaneSide): PdfPaneWidths {
  if (side === 'shelf') return { ...widths, shelfWidth: SHELF_WIDTH_DEFAULT };
  return { ...widths, excerptsWidth: EXCERPTS_WIDTH_DEFAULT };
}

export function filterDocuments(docs: readonly DocumentRecord[], query: string): DocumentRecord[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...docs];
  return docs.filter((doc) => {
    const title = doc.title.toLowerCase();
    const kind = doc.kind.toLowerCase();
    return title.includes(needle) || kind.includes(needle) || `.${kind}`.includes(needle);
  });
}

export function documentKindLabel(kind: DocumentRecord['kind']): string {
  if (kind === 'pptx') return 'PPTX';
  if (kind === 'ppt') return 'PPT';
  return 'PDF';
}

const SUPPORTED_DOCUMENT_EXTENSIONS = ['.pdf', '.ppt', '.pptx'] as const;

export function isSupportedDocumentPath(filePath: string): boolean {
  const normalized = filePath.trim().toLowerCase();
  if (!normalized) return false;
  return SUPPORTED_DOCUMENT_EXTENSIONS.some((extension) => normalized.endsWith(extension));
}

export function requestDocDelete(current: PdfPendingDelete, docId: string): PdfPendingDelete {
  if (current && current.kind === 'doc' && current.docId === docId) return null;
  return { kind: 'doc', docId };
}

export function requestExcerptDelete(
  current: PdfPendingDelete,
  excerptId: string
): PdfPendingDelete {
  if (current && current.kind === 'excerpt' && current.excerptId === excerptId) return null;
  return { kind: 'excerpt', excerptId };
}

export function clearPendingDelete(): PdfPendingDelete {
  return null;
}

export function isDocDeletePending(state: PdfPendingDelete, docId: string): boolean {
  return Boolean(state && state.kind === 'doc' && state.docId === docId);
}

export function isExcerptDeletePending(state: PdfPendingDelete, excerptId: string): boolean {
  return Boolean(state && state.kind === 'excerpt' && state.excerptId === excerptId);
}
