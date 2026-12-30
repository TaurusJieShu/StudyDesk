import type { DocumentRecord, NormalizedBBox } from '../../../../shared/pdfPpt';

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

export interface PdfDocDeleteScope {
  title: string;
  excerptCount: number;
}

export interface PdfExcerptDeleteScope {
  page: number;
}

/** Exact copy for the inline confirmation (D01). */
export function describePdfDeleteConfirm(
  pending: PdfPendingDelete,
  doc: PdfDocDeleteScope | null,
  excerpt: PdfExcerptDeleteScope | null
): { title: string; detail: string } {
  if (pending?.kind === 'doc') {
    const title = doc?.title ?? '该文档';
    const count = Math.max(0, Math.floor(doc?.excerptCount ?? 0));
    return {
      title: `确认移除《${title}》？`,
      detail:
        count > 0
          ? `将删除 ${count} 条摘录、批注和截图，保留原文件。`
          : '将移除文档记录与页面缓存，保留原文件。'
    };
  }
  if (pending?.kind === 'excerpt') {
    const page = Math.max(1, Math.floor(excerpt?.page ?? 1));
    return {
      title: '删除这条摘录？',
      detail: `删除第 ${page} 页这条摘录（含截图与批注），保留原文件。`
    };
  }
  return { title: '确认移除？', detail: '仅移除记录，保留原文件。' };
}

/**
 * D05: a nonce is consumed exactly once per mounted reader. Keeping the set
 * here (not in WorkbenchPage) lets the module dedupe stale open/zoom commands.
 */
export function consumeNonceOnce(
  seen: Set<number>,
  nonce: number | undefined | null,
  limit = 32
): boolean {
  if (typeof nonce !== 'number' || !Number.isFinite(nonce)) return false;
  if (seen.has(nonce)) return false;
  seen.add(nonce);
  while (seen.size > limit) {
    const oldest = seen.values().next().value as number | undefined;
    if (oldest === undefined) break;
    seen.delete(oldest);
  }
  return true;
}

export interface PdfCropDraft {
  box: NormalizedBBox | null;
  note: string;
  rev?: number;
}

/** D07: drafts must survive module unmount/remount within the same app session. */
const sessionPdfDrafts = new Map<string, PdfCropDraft>();

function sessionDrafts(): Map<string, PdfCropDraft> {
  return sessionPdfDrafts;
}

export function pdfDraftKey(docId: string, page: number, version: string): string {
  return `${docId}::${Math.max(1, Math.floor(page))}::${version}`;
}

/**
 * D07: store/restore the unsubmitted box and note by document + page + source
 * version. Saving or an explicit cancel removes the key; flipping pages does not.
 */
export class PdfDraftStore {
  private readonly drafts = sessionDrafts();

  save(key: string, draft: PdfCropDraft): void {
    if (!draft.box && !draft.note.trim()) {
      this.drafts.delete(key);
      return;
    }
    this.drafts.delete(key);
    this.drafts.set(key, {
      box: draft.box ? { ...draft.box } : null,
      note: draft.note,
      ...(draft.rev !== undefined ? { rev: draft.rev } : {})
    });
    while (this.drafts.size > 24) {
      const oldest = this.drafts.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.drafts.delete(oldest);
    }
  }

  get(key: string): PdfCropDraft | null {
    const draft = this.drafts.get(key);
    if (!draft) return null;
    this.drafts.delete(key);
    this.drafts.set(key, draft);
    return {
      box: draft.box ? { ...draft.box } : null,
      note: draft.note,
      ...(draft.rev !== undefined ? { rev: draft.rev } : {})
    };
  }

  clear(key: string, expectedRev?: number): void {
    if (expectedRev !== undefined) {
      const existing = this.drafts.get(key);
      if (!existing || existing.rev !== expectedRev) return;
    }
    this.drafts.delete(key);
  }

  get size(): number {
    return this.drafts.size;
  }
}

/**
 * D07: a save receipt may only update UI state when the target document, page
 * and source revision are still the ones being displayed.
 */
export function excerptReceiptMatches(
  current: { docId: string; page: number; sourceVersion?: string } | null,
  target: { docId: string; page: number; sourceVersion?: string }
): boolean {
  return (
    current !== null &&
    current.docId === target.docId &&
    current.page === target.page &&
    (current.sourceVersion ?? '') === (target.sourceVersion ?? '')
  );
}

/**
 * R2 #08: a late save receipt may clear the composer or show an inline error
 * only when both the live rendered snapshot and the draft revision still match
 * the submitted draft.
 */
export function shouldApplyExcerptReceipt(input: {
  currentRendered: {
    ok: boolean;
    docId: string;
    page: number;
    sourceVersion?: string;
  } | null;
  target: {
    docId: string;
    page: number;
    sourceVersion?: string;
  };
  currentDraftRev: number;
  submittedDraftRev: number;
}): boolean {
  if (!input.currentRendered?.ok) return false;
  return (
    excerptReceiptMatches(
      {
        docId: input.currentRendered.docId,
        page: input.currentRendered.page,
        sourceVersion: input.currentRendered.sourceVersion
      },
      input.target
    ) && input.currentDraftRev === input.submittedDraftRev
  );
}

/**
 * R2 #12: returns the current page's extractable text only once loading has
 * finished and the rendered snapshot matches the active document and page.
 */
export function resolveCurrentPageText(
  loadingPage: boolean,
  rendered: {
    ok: boolean;
    docId: string;
    page: number;
    pageText?: string;
  } | null,
  docId: string | null,
  page: number
): { ready: boolean; text: string } {
  if (
    loadingPage ||
    !rendered?.ok ||
    !docId ||
    rendered.docId !== docId ||
    Number(rendered.page) !== Number(page)
  ) {
    return { ready: false, text: '' };
  }
  return { ready: true, text: String(rendered.pageText ?? '').trim() };
}

export function isPdfTextDrawerVisible(
  rendered: {
    ok: boolean;
    docId: string;
    page: number;
    pageText: string;
    sourceVersion?: string;
  } | null,
  docId: string | null,
  page: number
): boolean {
  if (!rendered?.ok || !docId || !page || !String(rendered.pageText ?? '').trim()) return false;
  return rendered.docId === docId && Number(rendered.page) === Number(page);
}

export function canStartPdfCrop(rendered: { ok: boolean; canCrop?: boolean } | null): boolean {
  return Boolean(rendered?.ok && (rendered.canCrop ?? true));
}

/** Paging stops for visible overlays/menus, never for an empty invisible drawer. */
export function isPdfPagingSuspended(open: {
  deleteConfirm: boolean;
  moreMenu: boolean;
  text: boolean;
}): boolean {
  return open.deleteConfirm || open.moreMenu || open.text;
}

/** D04: scroll compensation so the point under the cursor stays fixed. */
export function anchoredScrollAfterZoom(input: {
  scrollLeft: number;
  scrollTop: number;
  viewportX: number;
  viewportY: number;
  zoomBefore: number;
  zoomAfter: number;
  pageWidthBefore: number;
  pageHeightBefore: number;
}): { scrollLeft: number; scrollTop: number } {
  const ratio =
    input.zoomBefore > 0 && Number.isFinite(input.zoomBefore)
      ? input.zoomAfter / input.zoomBefore
      : 1;
  const pageLeft = input.scrollLeft + input.viewportX;
  const pageTop = input.scrollTop + input.viewportY;
  const nextLeft = pageLeft * ratio - input.viewportX;
  const nextTop = pageTop * ratio - input.viewportY;
  return {
    scrollLeft: Math.max(0, Math.round(nextLeft)),
    scrollTop: Math.max(0, Math.round(nextTop))
  };
}

/**
 * R2 #10: adjust scroller offset after zoom layout commits using the pointer's
 * saved normalized image coordinate and the post-layout image bounding rect.
 * Works identically for scrolled pages, centered layouts, and fit-page to
 * custom-zoom transitions without double-counting `scrollTop`.
 */
export function anchoredScrollFromImageRect(input: {
  scrollLeft: number;
  scrollTop: number;
  pointerClientX: number;
  pointerClientY: number;
  imageRectAfter: { left: number; top: number; width: number; height: number };
  normalizedX: number;
  normalizedY: number;
}): { scrollLeft: number; scrollTop: number } {
  const rect = input.imageRectAfter;
  if (!(rect.width > 0) || !(rect.height > 0)) {
    return { scrollLeft: input.scrollLeft, scrollTop: input.scrollTop };
  }
  const anchorAfterClientX = rect.left + input.normalizedX * rect.width;
  const anchorAfterClientY = rect.top + input.normalizedY * rect.height;
  return {
    scrollLeft: Math.max(
      0,
      Math.round(input.scrollLeft + (anchorAfterClientX - input.pointerClientX))
    ),
    scrollTop: Math.max(
      0,
      Math.round(input.scrollTop + (anchorAfterClientY - input.pointerClientY))
    )
  };
}

/**
 * D04: compute the post-zoom scroll offset from the reader-visible page
 * rectangle. `viewLeft/viewTop` are the page's current position relative to
 * the scroller's viewport; the point under the cursor must keep the same
 * normalized position in the zoomed page.
 */
export function anchoredScrollFromRects(input: {
  scrollLeft: number;
  scrollTop: number;
  pointerClientX: number;
  pointerClientY: number;
  viewportRect: { left: number; top: number };
  pageRectBefore: { left: number; top: number; width: number; height: number };
  zoomBefore: number;
  zoomAfter: number;
}): { scrollLeft: number; scrollTop: number } {
  const before = input.pageRectBefore;
  if (!(before.width > 0) || !(before.height > 0)) {
    return { scrollLeft: input.scrollLeft, scrollTop: input.scrollTop };
  }
  const ratio =
    input.zoomBefore > 0 && Number.isFinite(input.zoomBefore)
      ? input.zoomAfter / input.zoomBefore
      : 1;
  const localX = input.pointerClientX - before.left;
  const localY = input.pointerClientY - before.top;
  const contentLeft = input.scrollLeft + before.left - input.viewportRect.left;
  const contentTop = input.scrollTop + before.top - input.viewportRect.top;
  const nextLeft = (contentLeft + localX) * ratio - localX - before.left + input.viewportRect.left;
  const nextTop = (contentTop + localY) * ratio - localY - before.top + input.viewportRect.top;
  return {
    scrollLeft: Math.max(0, Math.round(nextLeft)),
    scrollTop: Math.max(0, Math.round(nextTop))
  };
}

/**
 * D05: only an actually displayed page advances the local lastPage. Loading or
 * stale render responses must not overwrite the reading position.
 */
export function shouldPersistLastPage(
  rendered: { ok: boolean; docId: string; page: number } | null,
  docId: string | null,
  page: number
): boolean {
  return Boolean(
    rendered?.ok && docId && rendered.docId === docId && Number(rendered.page) === Number(page)
  );
}

/**
 * D04: normalize a pointer against the actual <img> content rect. Both the
 * selection overlay and this function must use the same rectangle.
 */
export function normalizeCropPoint(input: {
  clientX: number;
  clientY: number;
  rect: { left: number; top: number; width: number; height: number };
}): { x: number; y: number } | null {
  const { rect } = input;
  if (!(rect.width > 0) || !(rect.height > 0)) return null;
  return {
    x: Math.min(1, Math.max(0, (input.clientX - rect.left) / rect.width)),
    y: Math.min(1, Math.max(0, (input.clientY - rect.top) / rect.height))
  };
}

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
