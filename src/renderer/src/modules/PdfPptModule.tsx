import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type RefObject
} from 'react';
import type { ModuleSurfaceMode } from '../../../shared/modules';
import type {
  DocumentExcerpt,
  DocumentPageRender,
  DocumentRecord,
  NormalizedBBox,
  SaveDocumentExcerptInput
} from '../../../shared/pdfPpt';
import type { CreateQuestionInput } from '../../../shared/practice';
import { clampRestoredPage, type PdfSessionState } from '../features/studyDesk/moduleSessionCache';
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckListIcon,
  CrosshairIcon,
  DistillQueueIcon,
  DocumentIcon,
  EyeIcon,
  PopoutIcon,
  SearchIcon,
  TrashIcon
} from '../ui/Icons';
import { StableActionButton } from '../ui/StableActionButton';
import { getTopModalCount, trapTabKey } from '../ui/topModalStack';
import { desktopShortcutLabels } from '../../../shared/shortcutLabels';
import {
  anchoredScrollFromImageRect,
  canStartPdfCrop,
  EXCERPTS_WIDTH_MAX,
  EXCERPTS_WIDTH_MIN,
  SHELF_WIDTH_MAX,
  SHELF_WIDTH_MIN,
  clampExcerptsWidth,
  clampShelfWidth,
  clearPendingDelete,
  consumeNonceOnce,
  describePdfDeleteConfirm,
  documentKindLabel,
  filterDocuments,
  isDocDeletePending,
  isExcerptDeletePending,
  isPdfTextDrawerVisible,
  isSupportedDocumentPath,
  loadPaneWidths,
  normalizeCropPoint,
  nudgePaneWidth,
  PdfDraftStore,
  pdfDraftKey,
  requestDocDelete,
  requestExcerptDelete,
  resetPaneWidth,
  resolveCurrentPageText,
  savePaneWidths,
  shouldApplyExcerptReceipt
} from './pdf/pdfWorkspaceState';
import type { PdfPaneSide, PdfPaneWidths, PdfPendingDelete } from './pdf/pdfWorkspaceState';
import '../styles/pdf-reader.css';

/** Only duplicates inside the current selection batch are skipped. */
export function dedupeImportBatch(rawPaths: readonly string[]): {
  paths: string[];
  duplicateCount: number;
} {
  const paths = [...new Set(rawPaths)];
  return { paths, duplicateCount: rawPaths.length - paths.length };
}

/** Compare against the pre-import library snapshot (existing paths are still re-imported). */
export function classifyImportOutcome(
  previous: Pick<DocumentRecord, 'updatedAt'> | undefined,
  imported: Pick<DocumentRecord, 'updatedAt'>
): 'added' | 'updated' | 'unchanged' {
  if (!previous) return 'added';
  return previous.updatedAt === imported.updatedAt ? 'unchanged' : 'updated';
}

function importPathKey(filePath: string): string {
  return filePath.normalize('NFC').toLowerCase();
}

/**
 * Audit #03 P0-01: when the backend refuses an excerpt because the document
 * revision changed (or re-probing failed), the current selection + note must
 * survive so the user can reload and retry instead of losing the draft.
 */
export function describeExcerptSaveFailure(result: {
  ok: boolean;
  error?: string;
  reloadRequired?: boolean;
}): { message: string; reloadRequired: boolean } {
  if (result.reloadRequired === true) {
    return {
      message: `文档已变更，请重新加载当前页后再保存${result.error ? `（${result.error}）` : ''}`,
      reloadRequired: true
    };
  }
  return { message: result.error ?? '保存摘录失败', reloadRequired: false };
}

/**
 * Audit #03 P0-01: build the save request from the framed page snapshot.
 * The immutable `sourceVersion` reported by renderPage must travel with the
 * excerpt; omitting it (legacy pages) keeps the backend's own re-validation.
 */
export function buildExcerptSaveInput(params: {
  docId: string;
  page: number;
  bbox: NormalizedBBox;
  note: string;
  sourceVersion?: string;
}): SaveDocumentExcerptInput {
  return {
    docId: params.docId,
    page: params.page,
    bbox: params.bbox,
    ...(params.sourceVersion ? { expectedSourceVersion: params.sourceVersion } : {}),
    note: params.note,
    quoteText: ''
  };
}

/**
 * P2-02: a same-document/same-page reload keeps the user's note text but
 * clears the old normalized box so the new revision must be re-framed.
 * Switching document or page still clears both draft fields.
 */
export function excerptDraftTransition(
  previousRenderKey: string | null,
  nextRenderKey: string | null
): { preserveNote: boolean; clearBox: true } {
  return {
    preserveNote: previousRenderKey !== null && previousRenderKey === nextRenderKey,
    clearBox: true
  };
}

export function renderedSnapshotMatchesTarget(
  rendered: DocumentPageRender | null,
  docId: string | null,
  page: number,
  sourceVersion?: string
): boolean {
  if (!rendered?.ok || !docId || rendered.docId !== docId || rendered.page !== page) return false;
  if (sourceVersion !== undefined && rendered.sourceVersion !== sourceVersion) return false;
  return true;
}

interface PdfPptModuleProps {
  surfaceMode: ModuleSurfaceMode;
  zoomCommand?: { action: 'in' | 'out' | 'reset'; nonce: number } | null;
  openDocRequest?: { docId: string; page?: number | null; nonce: number } | null;
  onToast: (tone: 'info' | 'success' | 'error', text: string) => void;
  /**
   * Legacy compatibility hook retained for WorkbenchPage. The actual conversion
   * always goes through the narrow `excerptId` IPC (D02); presence of this hook
   * only signals that Practice V3 is visible/enabled.
   */
  onCreateQuestionFromExcerpt?: (input: CreateQuestionInput) => Promise<boolean>;
  onDetachWindow?: () => void;
  sessionCache?: { pdf?: PdfSessionState };
}

const MIN_PDF_ZOOM = 0.5;
const MAX_PDF_ZOOM = 2.5;
const clampPdfZoom = (value: number): number =>
  Math.round(Math.min(MAX_PDF_ZOOM, Math.max(MIN_PDF_ZOOM, value)) * 100) / 100;
const PANE_KEY_STEP = 16;

// D05: nonce consumption must survive a module unmount/remount. WorkbenchPage
// keeps the old request prop, so a component-local set would replay it.
const consumedPdfOpenNonces = new Set<number>();
const consumedPdfZoomNonces = new Set<number>();

function PanelLeftIcon({ size = 15 }: { size?: number }): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="2" y="2.5" width="12" height="11" rx="2" />
      <path d="M6 2.5v11" />
    </svg>
  );
}

function PanelRightIcon({ size = 15 }: { size?: number }): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="2" y="2.5" width="12" height="11" rx="2" />
      <path d="M10 2.5v11" />
    </svg>
  );
}

function MoreIcon({ size = 15 }: { size?: number }): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="3.5" cy="8" r="1" fill="currentColor" stroke="none" />
      <circle cx="8" cy="8" r="1" fill="currentColor" stroke="none" />
      <circle cx="12.5" cy="8" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

export type PdfEscLayer = 'deleteConfirm' | 'moreMenu' | 'text' | 'kbdCrop';

export interface PdfEscLayerState {
  deleteConfirm: boolean;
  moreMenu: boolean;
  text: boolean;
  kbdCrop: boolean;
}

export interface PdfEscLayerSequence {
  deleteConfirm: number;
  moreMenu: number;
  text: number;
  kbdCrop: number;
}

const PDF_ESC_LAYER_ORDER: readonly PdfEscLayer[] = [
  'deleteConfirm',
  'moreMenu',
  'text',
  'kbdCrop'
];

/** Picks the most recently opened layer that is still open (Astra B07). */
export function resolvePdfEscLayer(
  open: PdfEscLayerState,
  openedAt: Readonly<PdfEscLayerSequence>
): PdfEscLayer | null {
  let top: PdfEscLayer | null = null;
  let topSequence = -1;
  for (const layer of PDF_ESC_LAYER_ORDER) {
    if (!open[layer]) continue;
    const sequence = openedAt[layer] ?? 0;
    if (sequence > topSequence) {
      topSequence = sequence;
      top = layer;
    }
  }
  return top;
}

/** Closes exactly one layer (the topmost) and leaves every other layer open. */
export function closePdfEscLayer(
  open: PdfEscLayerState,
  openedAt: Readonly<PdfEscLayerSequence>
): { layer: PdfEscLayer | null; nextOpen: PdfEscLayerState } {
  const layer = resolvePdfEscLayer(open, openedAt);
  if (!layer) return { layer: null, nextOpen: open };
  const nextOpen: PdfEscLayerState = { ...open };
  nextOpen[layer] = false;
  return { layer, nextOpen };
}

export function shouldHandlePdfEscape(
  event: { key: string; defaultPrevented?: boolean; isComposing?: boolean; keyCode?: number },
  composing = false
): boolean {
  if (event.key !== 'Escape') return false;
  if (event.defaultPrevented === true) return false;
  if (composing || event.isComposing === true || event.keyCode === 229) return false;
  return true;
}

export function isPdfPagingSuspended(open: {
  deleteConfirm: boolean;
  moreMenu: boolean;
  text: boolean;
}): boolean {
  return open.deleteConfirm || open.moreMenu || open.text;
}

export interface PdfAnchorRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export const PDF_DELETE_CONFIRM_WIDTH = 288;
export const PDF_DELETE_CONFIRM_HEIGHT = 104;

/**
 * Anchors the delete confirmation to its trigger (right-aligned, flipping
 * above when the row is near the viewport bottom) so it never inserts a row
 * into the list and pushes content down (Astra B02).
 */
export function placePdfDeleteConfirm(
  anchor: PdfAnchorRect,
  popover: { width: number; height: number },
  viewport: { width: number; height: number }
): { left: number; top: number; placement: 'below' | 'above' } {
  const margin = 8;
  const gap = 6;
  const width = Math.max(0, popover.width);
  const height = Math.max(0, popover.height);
  const maxLeft = Math.max(margin, viewport.width - margin - width);
  const left = Math.min(Math.max(margin, anchor.left + anchor.width - width), maxLeft);
  let placement: 'below' | 'above' = 'below';
  let top = anchor.top + anchor.height + gap;
  if (top + height > viewport.height - margin) {
    const above = anchor.top - gap - height;
    if (above >= margin) {
      top = above;
      placement = 'above';
    } else {
      top = Math.max(margin, viewport.height - margin - height);
    }
  }
  return { left: Math.round(left), top: Math.round(top), placement };
}

function PdfDeleteConfirm({
  confirm,
  onConfirm,
  onCancel,
  placement,
  popoverRef,
  cancelRef
}: {
  confirm: { title: string; detail: string };
  onConfirm: () => void;
  onCancel: () => void;
  placement: { left: number; top: number; placement: 'below' | 'above' } | null;
  popoverRef: RefObject<HTMLDivElement | null>;
  cancelRef: RefObject<HTMLButtonElement | null>;
}): ReactElement {
  return (
    <div
      ref={popoverRef}
      className={`pdf-inline-confirm pdf-delete-confirm${
        placement ? ` is-anchored is-${placement.placement}` : ' is-centered'
      }`}
      role="alertdialog"
      aria-modal="true"
      aria-label="确认移除"
      data-testid="pdf-inline-confirm"
      style={placement ? { left: `${placement.left}px`, top: `${placement.top}px` } : undefined}
      onKeyDown={(event) => {
        if (event.key === 'Tab') trapTabKey(event, popoverRef.current);
      }}
    >
      <div className="pdf-inline-confirm-copy">
        <strong>{confirm.title}</strong>
        <span>{confirm.detail}</span>
      </div>
      <div className="pdf-inline-confirm-actions">
        <button
          type="button"
          className="pdf-inline-confirm-btn is-danger"
          onClick={onConfirm}
          data-testid="pdf-confirm-remove"
        >
          移除
        </button>
        <button
          type="button"
          ref={cancelRef}
          className="pdf-inline-confirm-btn"
          onClick={onCancel}
          data-testid="pdf-confirm-cancel"
        >
          取消
        </button>
      </div>
    </div>
  );
}

function hasFilePayload(event: { dataTransfer: DataTransfer | null }): boolean {
  const types = event.dataTransfer?.types;
  if (!types) return false;
  return Array.from(types).includes('Files');
}

export function listenForPanePointerDrag(
  target: Window,
  activePointerId: number,
  move: (event: PointerEvent) => void,
  onFinish: () => void
): () => void {
  const onMove = (event: PointerEvent): void => {
    if (event.pointerId === activePointerId) move(event);
  };
  const cleanup = (): void => {
    target.removeEventListener('pointermove', onMove);
    target.removeEventListener('pointerup', onEnd);
    target.removeEventListener('pointercancel', onEnd);
    target.removeEventListener('blur', cleanup);
    onFinish();
  };
  const onEnd = (event: PointerEvent): void => {
    if (event.pointerId === activePointerId) cleanup();
  };
  target.addEventListener('pointermove', onMove);
  target.addEventListener('pointerup', onEnd);
  target.addEventListener('pointercancel', onEnd);
  target.addEventListener('blur', cleanup);
  return cleanup;
}

export function PdfPptModule({
  surfaceMode,
  zoomCommand = null,
  openDocRequest = null,
  onToast,
  onCreateQuestionFromExcerpt,
  onDetachWindow,
  sessionCache
}: PdfPptModuleProps): ReactElement {
  const shortcuts = desktopShortcutLabels();
  const initialPdfCacheRef = useRef<PdfSessionState | undefined>(
    openDocRequest ? undefined : sessionCache?.pdf
  );
  const pdfCache = initialPdfCacheRef.current;
  const [docs, setDocs] = useState<DocumentRecord[]>([]);
  const [activeDocId, setActiveDocId] = useState<string | null>(pdfCache?.activeDocId ?? null);
  const [page, setPage] = useState(pdfCache?.page ?? 1);
  const [rendered, setRendered] = useState<DocumentPageRender | null>(null);
  const [loadingPage, setLoadingPage] = useState(false);
  const [excerpts, setExcerpts] = useState<DocumentExcerpt[]>([]);
  const [cropMode, setCropMode] = useState(true);
  const [showText, setShowText] = useState(false);
  const [pdfZoom, setPdfZoom] = useState(pdfCache?.pdfZoom ?? 1);
  const [fitMode, setFitMode] = useState<'width' | 'page' | 'custom'>(pdfCache?.fitMode ?? 'width');
  const [showShelf, setShowShelf] = useState(true);
  const [showExcerpts, setShowExcerpts] = useState(true);
  const [paneWidths, setPaneWidths] = useState<PdfPaneWidths>(() => loadPaneWidths());
  const [draggingPane, setDraggingPane] = useState<PdfPaneSide | null>(null);
  const [docQuery, setDocQuery] = useState('');
  const [draggingFile, setDraggingFile] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<PdfPendingDelete>(null);
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [pendingBox, setPendingBox] = useState<NormalizedBBox | null>(null);
  const [excerptNote, setExcerptNote] = useState('');
  const [savingExcerpt, setSavingExcerpt] = useState(false);
  const [savedExcerpt, setSavedExcerpt] = useState(false);
  const [excerptSaveNotice, setExcerptSaveNotice] = useState<string | null>(null);
  const [excerptReloadRequired, setExcerptReloadRequired] = useState(false);
  const [kbdCropOpen, setKbdCropOpen] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importProgress, setImportProgress] = useState('');
  const importingRef = useRef(false);
  const [importFailures, setImportFailures] = useState<Array<{ name: string; error: string }>>([]);
  const [promoting, setPromoting] = useState(false);
  const [promotedDone, setPromotedDone] = useState(false);
  const [renderNonce, setRenderNonce] = useState(0);
  const [deleteAnchor, setDeleteAnchor] = useState<PdfAnchorRect | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const readerStageRef = useRef<HTMLDivElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const moreTriggerRef = useRef<HTMLButtonElement>(null);
  const deleteTriggerRef = useRef<HTMLElement | null>(null);
  const confirmRef = useRef<HTMLDivElement>(null);
  const confirmCancelRef = useRef<HTMLButtonElement>(null);
  const pdfComposingRef = useRef(false);
  const escLayerSequenceRef = useRef<PdfEscLayerSequence>({
    deleteConfirm: 0,
    moreMenu: 0,
    text: 0,
    kbdCrop: 0
  });
  const escLayerSeqCounterRef = useRef(0);
  const dragDepthRef = useRef(0);
  const paneDragCleanupRef = useRef<(() => void) | null>(null);
  const pageImageRef = useRef<HTMLImageElement>(null);
  const activeDocIdRef = useRef<string | null>(activeDocId);
  activeDocIdRef.current = activeDocId;
  const pageRef = useRef<number>(page);
  pageRef.current = page;
  const latestRenderedRef = useRef<DocumentPageRender | null>(rendered);
  latestRenderedRef.current = rendered;
  const loadingPageRef = useRef<boolean>(loadingPage);
  loadingPageRef.current = loadingPage;
  const totalPagesRef = useRef<number>(1);
  const saveInFlightCountRef = useRef(0);
  // Per-document sequence counters so finishing a save on Doc A NEVER invalidates an in-flight refresh for Doc B (P09).
  const excerptsReqSeqByDocRef = useRef<Map<string, number>>(new Map());
  const draftRevRef = useRef(0);
  const lastRenderKeyRef = useRef<string | null>(null);
  const draftStoreRef = useRef<PdfDraftStore>(new PdfDraftStore());
  const pendingDeleteDocRef = useRef<DocumentRecord | null>(null);
  const pendingDeleteExcerptRef = useRef<DocumentExcerpt | null>(null);
  const mouseAnchorRef = useRef<{ x: number; y: number; clientX: number; clientY: number } | null>(
    null
  );
  const pendingZoomAnchorRef = useRef<{
    nx: number;
    ny: number;
    pointerClientX: number;
    pointerClientY: number;
  } | null>(null);
  const wheelZoomPendingRef = useRef<WheelEvent | null>(null);
  const wheelZoomRafRef = useRef<number | null>(null);
  const persistCurrentDraftRef = useRef<() => void>(() => undefined);

  const markEscLayerOpened = useCallback((layer: PdfEscLayer): void => {
    escLayerSeqCounterRef.current += 1;
    escLayerSequenceRef.current[layer] = escLayerSeqCounterRef.current;
  }, []);

  const dismissPendingDelete = useCallback((): void => {
    deleteTriggerRef.current = null;
    pendingDeleteDocRef.current = null;
    pendingDeleteExcerptRef.current = null;
    setDeleteAnchor(null);
    setPendingDelete(clearPendingDelete());
  }, []);

  const cancelPendingDelete = useCallback((): void => {
    const trigger = deleteTriggerRef.current;
    deleteTriggerRef.current = null;
    pendingDeleteDocRef.current = null;
    pendingDeleteExcerptRef.current = null;
    setDeleteAnchor(null);
    setPendingDelete(clearPendingDelete());
    if (trigger && trigger.isConnected !== false) {
      try {
        trigger.focus();
      } catch {
        // Focus restore is best-effort if the row disappeared.
      }
    }
  }, []);

  const openDeleteConfirm = useCallback(
    (next: PdfPendingDelete, trigger: HTMLElement | null): void => {
      if (!next) {
        cancelPendingDelete();
        return;
      }
      pendingDeleteDocRef.current =
        next.kind === 'doc' ? (docs.find((doc) => doc.id === next.docId) ?? null) : null;
      pendingDeleteExcerptRef.current =
        next.kind === 'excerpt'
          ? (excerpts.find((excerpt) => excerpt.id === next.excerptId) ?? null)
          : null;
      deleteTriggerRef.current = trigger;
      if (trigger && typeof trigger.getBoundingClientRect === 'function') {
        const rect = trigger.getBoundingClientRect();
        setDeleteAnchor({
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height
        });
      } else {
        setDeleteAnchor(null);
      }
      markEscLayerOpened('deleteConfirm');
      setPendingDelete(next);
    },
    [cancelPendingDelete, docs, excerpts, markEscLayerOpened]
  );

  const activeDoc = docs.find((doc) => doc.id === activeDocId) ?? null;
  const visibleDocs = useMemo(() => filterDocuments(docs, docQuery), [docs, docQuery]);
  const totalPages = rendered?.pageCount ?? activeDoc?.pageCount ?? 1;
  totalPagesRef.current = totalPages;
  const currentPageText = resolveCurrentPageText(loadingPage, rendered, activeDocId, page);
  const pageTextReady = currentPageText.ready;
  const textVisible = !loadingPage && isPdfTextDrawerVisible(rendered, activeDocId, page);
  const cropAvailable = canStartPdfCrop(rendered);

  const refreshDocs = useCallback(async (): Promise<string | null> => {
    if (!window.studydesk?.pdf) return null;
    try {
      const list = await window.studydesk.pdf.listDocuments();
      setDocs(list);
      return null;
    } catch (error) {
      // Backend plugin may still be initializing; callers that explicitly
      // refresh after an import surface this independently instead of hiding it.
      return error instanceof Error ? error.message : String(error);
    }
  }, []);

  const refreshExcerpts = useCallback(async (docId: string | null) => {
    if (!window.studydesk?.pdf || !docId) {
      setExcerpts([]);
      return;
    }
    const nextSeq = (excerptsReqSeqByDocRef.current.get(docId) ?? 0) + 1;
    excerptsReqSeqByDocRef.current.set(docId, nextSeq);
    try {
      const list = await window.studydesk.pdf.listExcerpts(docId);
      // Guard against stale async responses after fast doc switches (P09).
      if (
        excerptsReqSeqByDocRef.current.get(docId) === nextSeq &&
        activeDocIdRef.current === docId
      ) {
        setExcerpts(list);
      }
    } catch {
      if (
        excerptsReqSeqByDocRef.current.get(docId) === nextSeq &&
        activeDocIdRef.current === docId
      ) {
        setExcerpts([]);
      }
    }
  }, []);

  useEffect(() => {
    void refreshDocs();
  }, [refreshDocs]);

  // C06: background calibration after restoring cached activeDocId / page.
  useEffect(() => {
    if (!pdfCache?.activeDocId || !docs.length) return;
    const found = docs.find((doc) => doc.id === pdfCache.activeDocId);
    if (!found) {
      if (activeDocId === pdfCache.activeDocId) {
        setActiveDocId(null);
        setPage(1);
      }
      return;
    }
    if (activeDocId === pdfCache.activeDocId) {
      const maxPages =
        rendered?.docId === found.id ? rendered.pageCount : (found.pageCount ?? pdfCache.page);
      const clamped = clampRestoredPage(page, maxPages);
      if (clamped !== page) setPage(clamped);
    }
  }, [docs]);

  const latestPdfCacheRef = useRef<PdfSessionState>({
    activeDocId,
    page,
    pdfZoom,
    fitMode
  });
  latestPdfCacheRef.current = { activeDocId, page, pdfZoom, fitMode };
  useEffect(() => {
    return () => {
      if (!sessionCache) return;
      sessionCache.pdf = { ...latestPdfCacheRef.current };
    };
  }, [sessionCache]);

  useEffect(() => {
    if (!openDocRequest?.docId) return;
    if (!consumeNonceOnce(consumedPdfOpenNonces, openDocRequest.nonce)) return;
    const requestedPage =
      typeof openDocRequest.page === 'number' && openDocRequest.page >= 1
        ? Math.floor(openDocRequest.page)
        : 1;
    setMoreMenuOpen(false);
    dismissPendingDelete();
    setShowText(false);
    setKbdCropOpen(false);
    if (openDocRequest.docId === activeDocId) {
      setPage(requestedPage);
    } else {
      setActiveDocId(openDocRequest.docId);
      setPage(
        typeof openDocRequest.page === 'number' && openDocRequest.page >= 1
          ? requestedPage
          : Math.max(
              1,
              docs.find((doc) => doc.id === openDocRequest.docId)?.lastPage ?? requestedPage
            )
      );
    }
    void refreshDocs();
  }, [activeDocId, docs, openDocRequest, refreshDocs, dismissPendingDelete]);

  useEffect(() => {
    if (!openDocRequest?.docId || activeDocId !== openDocRequest.docId) return;
    if (!consumedPdfOpenNonces.has(openDocRequest.nonce)) return;
    const requestedPage =
      typeof openDocRequest.page === 'number' && openDocRequest.page >= 1
        ? Math.floor(openDocRequest.page)
        : 1;
    if (page !== requestedPage) return;
    // A request that arrives before the document list resolves still needs to
    // enter the reader once the matching document exists.
    if (docs.some((doc) => doc.id === openDocRequest.docId) && !activeDoc) {
      setActiveDocId(openDocRequest.docId);
      setPage(requestedPage);
    }
  }, [activeDoc, activeDocId, docs, openDocRequest, page]);

  useEffect(() => {
    dismissPendingDelete();
    setMoreMenuOpen(false);
    setExcerpts([]);
    if (activeDocId) void refreshExcerpts(activeDocId);
  }, [activeDocId, refreshExcerpts, dismissPendingDelete]);

  useEffect(() => {
    pendingZoomAnchorRef.current = null;
    if (!activeDocId || !activeDoc || !window.studydesk?.pdf) {
      setRendered(null);
      lastRenderKeyRef.current = null;
      return;
    }
    const renderKey = `${activeDocId}:${page}`;
    const previousRenderKey = lastRenderKeyRef.current;
    const draftTransition = excerptDraftTransition(lastRenderKeyRef.current, renderKey);
    lastRenderKeyRef.current = renderKey;
    let alive = true;
    setLoadingPage(true);
    // D07: session drafts are keyed by docId/page/version. Switching back to
    // an earlier page restores the unsubmitted box + note; explicit save or
    // cancel clears both. A same-page reload keeps the note but must re-frame.
    draftRevRef.current += 1;
    setPendingBox(null);
    if (!draftTransition.preserveNote) setExcerptNote('');
    setExcerptSaveNotice(null);
    setExcerptReloadRequired(false);
    setDragStart(null);
    void window.studydesk.pdf
      .renderPage(activeDocId, page)
      .then((res) => {
        if (!alive) return;
        setRendered(res);
        if (res.ok && res.docId === activeDocId && res.page === page) {
          // D05: only a shown page advances local lastPage, so switching to
          // document B and back to A restores the real reading position.
          setDocs((previous) =>
            previous.map((doc) => (doc.id === activeDocId ? { ...doc, lastPage: page } : doc))
          );
          const draft = draftStoreRef.current.get(
            pdfDraftKey(activeDocId, page, res.sourceVersion ?? '')
          );
          if (draft) {
            draftRevRef.current += 1;
            setPendingBox(draft.box);
            setExcerptNote(draft.note);
          } else if (previousRenderKey === renderKey) {
            // Same-page reload: preserve the note but require re-framing.
            setExcerptNote((current) => current);
          }
        }
      })
      .catch((error: unknown) => {
        if (alive) {
          setRendered({
            ok: false,
            docId: activeDocId,
            page,
            pageCount: activeDoc?.pageCount ?? 1,
            width: 0,
            height: 0,
            imageUrl: '',
            pageText: '',
            engine: 'none',
            errorKind: 'other',
            error: error instanceof Error ? error.message : String(error)
          });
        }
      })
      .finally(() => {
        if (alive) setLoadingPage(false);
      });
    return () => {
      alive = false;
    };
  }, [activeDocId, page, activeDoc?.pageCount, renderNonce]);

  useEffect(() => {
    savePaneWidths(paneWidths);
  }, [paneWidths]);

  useEffect(() => {
    return () => {
      paneDragCleanupRef.current?.();
      paneDragCleanupRef.current = null;
    };
  }, []);

  const closeDocument = useCallback((): void => {
    persistCurrentDraftRef.current();
    draftRevRef.current += 1;
    setActiveDocId(null);
    setRendered(null);
    setPage(1);
    setPendingBox(null);
    setExcerptNote('');
    setDragStart(null);
    setShowText(false);
    setKbdCropOpen(false);
    setMoreMenuOpen(false);
    dismissPendingDelete();
  }, [dismissPendingDelete]);

  const openDocument = (doc: DocumentRecord): void => {
    persistCurrentDraftRef.current();
    setMoreMenuOpen(false);
    dismissPendingDelete();
    setShowText(false);
    setKbdCropOpen(false);
    if (doc.id === activeDocId) return;
    setActiveDocId(doc.id);
    setPage(Math.max(1, doc.lastPage || 1));
  };

  const importPathsLocked = useCallback(
    async (rawPaths: string[], skipped = 0): Promise<void> => {
      if (!window.studydesk?.pdf) return;
      const { paths, duplicateCount } = dedupeImportBatch(rawPaths);
      const skippedCount = skipped + duplicateCount;
      let added = 0;
      let updated = 0;
      let unchanged = 0;
      let first: DocumentRecord | null = null;
      const failures: Array<{ name: string; error: string }> = [];
      setImportFailures([]);
      let previousByPath = new Map<string, DocumentRecord>();
      try {
        const previous = await window.studydesk.pdf.listDocuments();
        previousByPath = new Map(previous.map((doc) => [importPathKey(doc.filePath), doc]));
      } catch (error) {
        // A snapshot failure must not skip the import; report it separately.
        onToast(
          'error',
          `读取文档列表失败，仍将尝试导入：${error instanceof Error ? error.message : String(error)}`
        );
      }
      try {
        for (const [index, filePath] of paths.entries()) {
          setImportProgress(`正在导入 ${index + 1} / ${paths.length}`);
          const fileName = filePath.split(/[\\/]/).pop() || filePath;
          try {
            const result = await window.studydesk.pdf.importDocument({ filePath });
            if (result.ok && result.document) {
              const outcome = classifyImportOutcome(
                previousByPath.get(importPathKey(filePath)),
                result.document
              );
              if (outcome === 'added') added += 1;
              else if (outcome === 'updated') updated += 1;
              else unchanged += 1;
              first ??= result.document;
            } else {
              failures.push({ name: fileName, error: result.error || '导入失败' });
            }
          } catch (error) {
            failures.push({
              name: fileName,
              error: error instanceof Error ? error.message : String(error)
            });
          }
        }
        setImportFailures(failures);
        const refreshError = await refreshDocs();
        if (refreshError) onToast('error', `文档列表刷新失败：${refreshError}`);
        if (first) {
          setDocQuery('');
          dismissPendingDelete();
          setActiveDocId(first.id);
          setPage(1);
        }
        const importedCount = added + updated + unchanged;
        const failedCount = skippedCount + failures.length;
        const detail = failures.length
          ? `；${failures.map((item) => `${item.name}：${item.error}`).join('；')}`
          : '';
        onToast(
          importedCount > 0 && failures.length === 0 ? 'success' : 'error',
          `已导入 ${importedCount} 份文档（新增 ${added} · 更新 ${updated} · 未变 ${unchanged}${failedCount ? ` · 跳过/失败 ${failedCount} 份` : ''}）${detail}`
        );
      } finally {
        setImportProgress('');
      }
    },
    [onToast, refreshDocs, dismissPendingDelete]
  );

  const importFromPaths = useCallback(
    async (paths: string[], skipped = 0): Promise<void> => {
      if (!window.studydesk?.pdf) return;
      if (importingRef.current) {
        onToast('info', '正在导入文档，请等待当前批次完成');
        return;
      }
      importingRef.current = true;
      setImporting(true);
      try {
        await importPathsLocked(paths, skipped);
      } finally {
        importingRef.current = false;
        setImporting(false);
        setImportProgress('');
      }
    },
    [importPathsLocked, onToast]
  );

  const handleImport = async (): Promise<void> => {
    if (!window.studydesk?.pdf) return;
    if (importingRef.current) {
      onToast('info', '正在导入文档，请等待当前批次完成');
      return;
    }
    // Single-flight lock is acquired BEFORE the native picker dialog opens so a
    // second click/drop cannot race a second batch or silently disappear.
    importingRef.current = true;
    setImporting(true);
    try {
      const picked = await window.studydesk.pdf.pickDocument();
      if (picked.canceled) return;
      const paths = picked.filePaths?.length
        ? picked.filePaths
        : picked.filePath
          ? [picked.filePath]
          : [];
      if (paths.length) await importPathsLocked(paths);
    } catch (error) {
      onToast('error', `导入文档异常：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      importingRef.current = false;
      setImporting(false);
      setImportProgress('');
    }
  };

  const handleDroppedFiles = async (files: FileList | null): Promise<void> => {
    if (!files?.length) return;
    const paths = Array.from(
      files,
      (file) =>
        window.studydesk?.getPathForFile?.(file) || (file as File & { path?: string }).path || ''
    );
    const supported = paths.filter((filePath) => isSupportedDocumentPath(filePath));
    if (!supported.length) {
      onToast('error', '无法读取文件路径或文件格式不支持，请选择本机 PDF / PPT 文件。');
      return;
    }
    await importFromPaths(supported, paths.length - supported.length);
  };

  const onStartDragEnter = (event: ReactDragEvent<HTMLDivElement>): void => {
    if (!hasFilePayload(event)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDraggingFile(true);
  };

  const onStartDragOver = (event: ReactDragEvent<HTMLDivElement>): void => {
    if (!hasFilePayload(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    if (!draggingFile) setDraggingFile(true);
  };

  const onStartDragLeave = (): void => {
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDraggingFile(false);
  };

  const onStartDrop = (event: ReactDragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    dragDepthRef.current = 0;
    setDraggingFile(false);
    void handleDroppedFiles(event.dataTransfer?.files ?? null);
  };

  const onModuleDragOver = (event: ReactDragEvent<HTMLElement>): void => {
    if (!activeDoc || !hasFilePayload(event)) return;
    event.preventDefault();
  };

  const onModuleDrop = (event: ReactDragEvent<HTMLElement>): void => {
    if (!activeDoc || !hasFilePayload(event)) return;
    event.preventDefault();
    void handleDroppedFiles(event.dataTransfer?.files ?? null);
  };

  const handleDeleteDoc = async (docId: string): Promise<void> => {
    dismissPendingDelete();
    if (!window.studydesk?.pdf) return;
    try {
      const res = await window.studydesk.pdf.deleteDocument(docId);
      if (res.ok) {
        onToast('info', '已从文档库移除记录（原文件未删除）');
        setDocs((previous) => previous.filter((doc) => doc.id !== docId));
        if (activeDocIdRef.current === docId) {
          closeDocument();
        }
        await refreshDocs();
      } else if (res.error) {
        onToast('error', res.error);
      }
    } catch (error) {
      onToast('error', `删除文档失败：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const handleDeleteExcerpt = async (excerptId: string): Promise<void> => {
    dismissPendingDelete();
    if (!window.studydesk?.pdf) return;
    try {
      const res = await window.studydesk.pdf.deleteExcerpt(excerptId);
      if (!res?.ok) {
        onToast('error', res?.error ?? '删除摘录失败');
        return;
      }
      setExcerpts((previous) => previous.filter((item) => item.id !== excerptId));
      await refreshExcerpts(activeDocId);
      await refreshDocs();
    } catch (error) {
      onToast('error', `删除摘录失败：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const normalizedPoint = (
    event: ReactPointerEvent<HTMLDivElement>
  ): { x: number; y: number } | null => {
    const el = pageImageRef.current;
    if (!el) return null;
    return normalizeCropPoint({
      clientX: event.clientX,
      clientY: event.clientY,
      rect: el.getBoundingClientRect()
    });
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (!cropMode || !rendered?.ok || !cropAvailable) return;
    const pt = normalizedPoint(event);
    if (!pt) return;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // ignore
    }
    draftRevRef.current += 1;
    setDragStart(pt);
    setPendingBox({ x: pt.x, y: pt.y, width: 0, height: 0 });
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (!dragStart) return;
    const pt = normalizedPoint(event);
    if (!pt) return;
    setPendingBox({
      x: Math.min(dragStart.x, pt.x),
      y: Math.min(dragStart.y, pt.y),
      width: Math.abs(pt.x - dragStart.x),
      height: Math.abs(pt.y - dragStart.y)
    });
  };

  const onPointerUp = (): void => {
    if (!dragStart) return;
    setDragStart(null);
    if (pendingBox && (pendingBox.width < 0.02 || pendingBox.height < 0.02)) {
      setPendingBox(null);
    } else if (
      activeDocId &&
      pendingBox &&
      renderedSnapshotMatchesTarget(rendered, activeDocId, page)
    ) {
      draftStoreRef.current.save(pdfDraftKey(activeDocId, page, rendered?.sourceVersion ?? ''), {
        box: pendingBox,
        note: excerptNote,
        rev: draftRevRef.current
      });
    }
  };

  const persistCurrentDraft = (): void => {
    if (!activeDocId) return;
    if (!renderedSnapshotMatchesTarget(rendered, activeDocId, page)) return;
    draftStoreRef.current.save(pdfDraftKey(activeDocId, page, rendered?.sourceVersion ?? ''), {
      box: pendingBox,
      note: excerptNote,
      rev: draftRevRef.current
    });
  };
  persistCurrentDraftRef.current = persistCurrentDraft;

  const goToPage = (next: number): void => {
    persistCurrentDraftRef.current();
    setPage(Math.max(1, Math.min(totalPagesRef.current, Math.floor(next) || 1)));
  };

  const handleSaveExcerpt = async (): Promise<void> => {
    if (!activeDoc || !pendingBox || !window.studydesk?.pdf) return;
    if (!cropAvailable) {
      onToast('error', rendered?.canCropReason || '当前页只渲染出文本卡片，无法保存裁切摘录');
      return;
    }
    const savedRev = draftRevRef.current;
    const targetDocId = activeDoc.id;
    const targetPage = page;
    const boxSnapshot = { ...pendingBox };
    const noteSnapshot = excerptNote.trim();
    const expectedSourceVersion = rendered?.ok ? rendered.sourceVersion : undefined;
    if (!renderedSnapshotMatchesTarget(rendered, targetDocId, targetPage, expectedSourceVersion)) {
      const message = '当前页面快照与所选文档或页码不一致，请重新加载当前页后再保存';
      setExcerptSaveNotice(message);
      setExcerptReloadRequired(true);
      onToast('error', message);
      return;
    }
    setExcerptSaveNotice(null);
    setExcerptReloadRequired(false);
    const targetDraftKey = pdfDraftKey(targetDocId, targetPage, expectedSourceVersion ?? '');
    // Persist the in-flight draft with its submission revision so a late
    // receipt can never wipe a newer edit saved under the same key.
    draftStoreRef.current.save(targetDraftKey, {
      box: boxSnapshot,
      note: excerptNote,
      rev: savedRev
    });
    saveInFlightCountRef.current += 1;
    setSavingExcerpt(true);
    try {
      // NEVER fabricate page-top 300 chars as bbox quoteText (P01): let backend extract bbox text or keep empty.
      const res = await window.studydesk.pdf.saveExcerpt(
        buildExcerptSaveInput({
          docId: targetDocId,
          page: targetPage,
          bbox: boxSnapshot,
          sourceVersion: expectedSourceVersion,
          note: noteSnapshot
        })
      );
      const applyReceipt = shouldApplyExcerptReceipt({
        currentRendered: latestRenderedRef.current,
        target: {
          docId: targetDocId,
          page: targetPage,
          sourceVersion: expectedSourceVersion
        },
        currentDraftRev: draftRevRef.current,
        submittedDraftRev: savedRev
      });
      if (res.ok) {
        draftStoreRef.current.clear(targetDraftKey, savedRev);
        if (applyReceipt) {
          setSavedExcerpt(true);
          setExcerptSaveNotice(null);
          setExcerptReloadRequired(false);
          window.setTimeout(() => setSavedExcerpt(false), 1600);
          setPendingBox(null);
          setExcerptNote('');
        }
        onToast('success', `已保存 P.${targetPage} 框选摘录`);
        // Only refresh the sidebar for targetDocId if it is still the active document (P09).
        if (activeDocIdRef.current === targetDocId) {
          await refreshExcerpts(targetDocId);
        }
        await refreshDocs();
      } else {
        // P0-01: keep the draft and surface a clear reload hint instead of
        // clearing the selection/note that the user just framed.
        const failure = describeExcerptSaveFailure(res);
        if (applyReceipt) {
          setExcerptSaveNotice(failure.message);
          setExcerptReloadRequired(failure.reloadRequired);
        }
        onToast('error', failure.message);
      }
    } catch (error) {
      const message = `保存摘录异常：${error instanceof Error ? error.message : String(error)}`;
      const applyReceipt = shouldApplyExcerptReceipt({
        currentRendered: latestRenderedRef.current,
        target: {
          docId: targetDocId,
          page: targetPage,
          sourceVersion: expectedSourceVersion
        },
        currentDraftRev: draftRevRef.current,
        submittedDraftRev: savedRev
      });
      if (applyReceipt) {
        setExcerptSaveNotice(message);
        setExcerptReloadRequired(false);
      }
      onToast('error', message);
    } finally {
      saveInFlightCountRef.current = Math.max(0, saveInFlightCountRef.current - 1);
      setSavingExcerpt(saveInFlightCountRef.current > 0);
    }
  };

  const handlePromoteDoc = async (): Promise<void> => {
    if (!activeDoc || !window.studydesk?.pdf) return;
    setPromoting(true);
    try {
      const res = await window.studydesk.pdf.promoteToDistillTask(activeDoc.id);
      if (res.ok) {
        setPromotedDone(true);
        window.setTimeout(() => setPromotedDone(false), 1600);
        onToast('success', '已将文档摘录提交到蒸馏池，可在「蒸馏池」交由 Agent 整理');
      } else {
        onToast('error', res.error ?? '提交待蒸馏任务失败');
      }
    } catch (error) {
      onToast('error', `提交待蒸馏失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setPromoting(false);
    }
  };

  const handleConvertExcerptToQuestion = async (
    excerpt: DocumentExcerpt
  ): Promise<string | null> => {
    if (!onCreateQuestionFromExcerpt) return null;
    if (!window.studydesk?.pdf?.promoteExcerptToPracticeV3) {
      onToast('error', '当前版本未提供转错题接口，请重启应用后重试');
      return null;
    }
    try {
      const res = await window.studydesk.pdf.promoteExcerptToPracticeV3(excerpt.id);
      if (!res.ok) {
        onToast('error', res.error || '转错题失败');
        return null;
      }
      const suffix = res.questionId ? `（题号 ${res.questionId}）` : '';
      onToast(
        'success',
        res.duplicate
          ? `P.${excerpt.page} 摘录已在 Practice V3 题库中${suffix}`
          : `已将 P.${excerpt.page} 摘录转为 Practice V3 错题${suffix}`
      );
      return res.questionId ?? null;
    } catch (error) {
      onToast('error', `转错题失败：${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  };

  const applyKeyboardBox = (next: NormalizedBBox): void => {
    if (!cropAvailable) return;
    draftRevRef.current += 1;
    const x = Math.min(0.95, Math.max(0, next.x));
    const y = Math.min(0.95, Math.max(0, next.y));
    const width = Math.min(1 - x, Math.max(0.05, next.width));
    const height = Math.min(1 - y, Math.max(0.05, next.height));
    setPendingBox({
      x: Math.round(x * 100) / 100,
      y: Math.round(y * 100) / 100,
      width: Math.round(width * 100) / 100,
      height: Math.round(height * 100) / 100
    });
  };

  const toggleKbdCrop = (): void => {
    if (!cropAvailable) {
      if (rendered?.ok) {
        onToast(
          'info',
          rendered.canCropReason ||
            '当前页只渲染出文本卡片，无法框选裁切；可先复制页文本或安装依赖后重试'
        );
      }
      return;
    }
    setKbdCropOpen((open) => {
      const next = !open;
      if (next && !pendingBox) {
        applyKeyboardBox({ x: 0.08, y: 0.1, width: 0.84, height: 0.4 });
      }
      return next;
    });
  };

  const stepPdfZoom = useCallback((delta: number) => {
    setFitMode('custom');
    setPdfZoom((current) => clampPdfZoom(current + delta));
  }, []);

  const resetPdfZoom = useCallback(() => {
    setFitMode('width');
    setPdfZoom(1);
  }, []);

  useEffect(() => {
    if (!zoomCommand) return;
    if (!consumeNonceOnce(consumedPdfZoomNonces, zoomCommand.nonce)) return;
    if (zoomCommand.action === 'in') stepPdfZoom(0.15);
    else if (zoomCommand.action === 'out') stepPdfZoom(-0.15);
    else resetPdfZoom();
  }, [zoomCommand, stepPdfZoom, resetPdfZoom]);

  useEffect(() => {
    if (!activeDoc) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.isComposing || event.keyCode === 229 || pdfComposingRef.current) return;
      if (
        getTopModalCount() > 0 ||
        isPdfPagingSuspended({
          deleteConfirm: pendingDelete !== null,
          moreMenu: moreMenuOpen,
          text: showText && textVisible
        })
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
      if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
        event.preventDefault();
        goToPage(page - 1);
      } else if (event.key === 'ArrowRight' || event.key === 'PageDown') {
        event.preventDefault();
        goToPage(page + 1);
      } else if (event.key === '[') {
        event.preventDefault();
        setShowShelf((visible) => !visible);
      } else if (event.key === ']') {
        event.preventDefault();
        setShowExcerpts((visible) => !visible);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeDoc, totalPages, pendingDelete, moreMenuOpen, showText, textVisible, page]);

  // Esc closes exactly the most recently opened layer (delete confirm →
  // page text → more menu → keyboard crop), never all layers at once (B07).
  useEffect(() => {
    const onCompositionStart = (): void => {
      pdfComposingRef.current = true;
    };
    const onCompositionEnd = (): void => {
      pdfComposingRef.current = false;
    };
    const onWindowBlur = (): void => {
      pdfComposingRef.current = false;
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!shouldHandlePdfEscape(event, pdfComposingRef.current)) return;
      const openLayers: PdfEscLayerState = {
        deleteConfirm: pendingDelete !== null,
        moreMenu: moreMenuOpen,
        text: showText,
        kbdCrop: kbdCropOpen
      };
      const { layer } = closePdfEscLayer(openLayers, escLayerSequenceRef.current);
      if (!layer) return;
      event.preventDefault();
      event.stopPropagation();
      if (layer === 'deleteConfirm') {
        cancelPendingDelete();
      } else if (layer === 'moreMenu') {
        setMoreMenuOpen(false);
        moreTriggerRef.current?.focus();
      } else if (layer === 'text') {
        setShowText(false);
        moreTriggerRef.current?.focus();
      } else {
        setKbdCropOpen(false);
        moreTriggerRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('compositionstart', onCompositionStart, true);
    window.addEventListener('compositionend', onCompositionEnd, true);
    window.addEventListener('blur', onWindowBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('compositionstart', onCompositionStart, true);
      window.removeEventListener('compositionend', onCompositionEnd, true);
      window.removeEventListener('blur', onWindowBlur);
    };
  }, [showText, kbdCropOpen, moreMenuOpen, pendingDelete, cancelPendingDelete]);

  // Focus the safer "取消" action when the delete confirmation opens, and
  // keep the anchored popover attached to its trigger while scrolling/resizing.
  useEffect(() => {
    if (!pendingDelete) return;
    confirmCancelRef.current?.focus();
    const updateAnchor = (): void => {
      const trigger = deleteTriggerRef.current;
      if (!trigger || trigger.isConnected === false) return;
      const rect = trigger.getBoundingClientRect();
      setDeleteAnchor({
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height
      });
    };
    window.addEventListener('scroll', updateAnchor, true);
    window.addEventListener('resize', updateAnchor);
    return () => {
      window.removeEventListener('scroll', updateAnchor, true);
      window.removeEventListener('resize', updateAnchor);
    };
  }, [pendingDelete]);

  useEffect(() => {
    if (!moreMenuOpen) return;
    const onPointerDown = (event: PointerEvent): void => {
      if (
        moreMenuRef.current &&
        event.target instanceof Node &&
        !moreMenuRef.current.contains(event.target)
      ) {
        setMoreMenuOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [moreMenuOpen]);

  useEffect(() => {
    const stage = readerStageRef.current;
    if (!stage || !activeDoc) return;
    const applyWheelZoom = (event: WheelEvent): void => {
      const zoomBefore = pdfZoom;
      const delta = event.deltaY < 0 ? 0.1 : -0.1;
      const zoomAfter = clampPdfZoom(zoomBefore + delta);
      if (zoomAfter === zoomBefore) return;
      const image = pageImageRef.current;
      if (image) {
        const rect = image.getBoundingClientRect();
        const inside =
          rect.width > 0 &&
          rect.height > 0 &&
          event.clientX >= rect.left &&
          event.clientX <= rect.right &&
          event.clientY >= rect.top &&
          event.clientY <= rect.bottom;
        if (inside) {
          const point = normalizeCropPoint({
            clientX: event.clientX,
            clientY: event.clientY,
            rect
          });
          if (point) {
            mouseAnchorRef.current = {
              ...point,
              clientX: event.clientX,
              clientY: event.clientY
            };
            pendingZoomAnchorRef.current = {
              nx: point.x,
              ny: point.y,
              pointerClientX: event.clientX,
              pointerClientY: event.clientY
            };
          } else {
            pendingZoomAnchorRef.current = null;
          }
        } else {
          pendingZoomAnchorRef.current = null;
        }
      } else {
        pendingZoomAnchorRef.current = null;
      }
      setFitMode('custom');
      setPdfZoom(zoomAfter);
    };
    const onWheel = (event: WheelEvent): void => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      // Coalesce high-frequency trackpad wheel events to one zoom per frame.
      wheelZoomPendingRef.current = event;
      if (wheelZoomRafRef.current !== null) return;
      wheelZoomRafRef.current = requestAnimationFrame(() => {
        wheelZoomRafRef.current = null;
        const pending = wheelZoomPendingRef.current;
        wheelZoomPendingRef.current = null;
        if (pending) applyWheelZoom(pending);
      });
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      stage.removeEventListener('wheel', onWheel);
      if (wheelZoomRafRef.current !== null) {
        cancelAnimationFrame(wheelZoomRafRef.current);
        wheelZoomRafRef.current = null;
      }
      wheelZoomPendingRef.current = null;
    };
  }, [activeDoc, pdfZoom]);

  useEffect(() => {
    const anchor = pendingZoomAnchorRef.current;
    if (!anchor) return;
    pendingZoomAnchorRef.current = null;
    const stage = readerStageRef.current;
    const image = pageImageRef.current;
    if (!stage || !image) return;
    const next = anchoredScrollFromImageRect({
      scrollLeft: stage.scrollLeft,
      scrollTop: stage.scrollTop,
      pointerClientX: anchor.pointerClientX,
      pointerClientY: anchor.pointerClientY,
      imageRectAfter: image.getBoundingClientRect(),
      normalizedX: anchor.nx,
      normalizedY: anchor.ny
    });
    stage.scrollLeft = next.scrollLeft;
    stage.scrollTop = next.scrollTop;
  }, [pdfZoom, fitMode]);

  const startPaneDrag = (side: PdfPaneSide, event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    paneDragCleanupRef.current?.();
    const activePointerId = event.pointerId;
    const startX = event.clientX;
    const startWidth = side === 'shelf' ? paneWidths.shelfWidth : paneWidths.excerptsWidth;
    setDraggingPane(side);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is best-effort; window listeners keep the drag alive.
    }
    const cleanup = listenForPanePointerDrag(
      window,
      activePointerId,
      (moveEvent) => {
        const delta = side === 'shelf' ? moveEvent.clientX - startX : startX - moveEvent.clientX;
        const nextWidth =
          side === 'shelf'
            ? clampShelfWidth(startWidth + delta)
            : clampExcerptsWidth(startWidth + delta);
        setPaneWidths((previous) =>
          side === 'shelf'
            ? { ...previous, shelfWidth: nextWidth }
            : { ...previous, excerptsWidth: nextWidth }
        );
      },
      () => {
        setDraggingPane(null);
        paneDragCleanupRef.current = null;
      }
    );
    paneDragCleanupRef.current = cleanup;
  };

  const handleResizerKeyDown = (
    side: PdfPaneSide,
    event: ReactKeyboardEvent<HTMLDivElement>
  ): void => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    event.stopPropagation();
    const direction = event.key === 'ArrowRight' ? 1 : -1;
    const delta = side === 'shelf' ? direction * PANE_KEY_STEP : -direction * PANE_KEY_STEP;
    setPaneWidths((previous) => nudgePaneWidth(previous, side, delta));
  };

  const resetPaneWidthToDefault = (side: PdfPaneSide): void => {
    setPaneWidths((previous) => resetPaneWidth(previous, side));
  };

  const layoutClass = `pdf-layout${!showShelf && !showExcerpts ? ' no-both' : !showShelf ? ' no-left' : !showExcerpts ? ' no-right' : ''}`;
  const deleteConfirmCopy = describePdfDeleteConfirm(
    pendingDelete,
    pendingDeleteDocRef.current,
    pendingDeleteExcerptRef.current
  );
  const deleteConfirmPlacement =
    pendingDelete && deleteAnchor && typeof window !== 'undefined'
      ? placePdfDeleteConfirm(
          deleteAnchor,
          { width: PDF_DELETE_CONFIRM_WIDTH, height: PDF_DELETE_CONFIRM_HEIGHT },
          { width: window.innerWidth, height: window.innerHeight }
        )
      : null;

  return (
    <section
      className={`pdf-module is-${surfaceMode}${activeDoc ? '' : docs.length === 0 ? ' is-launch' : ' is-library'}${draggingPane ? ' is-resizing' : ''}`}
      aria-label="PDF / PPT 文档精读与框选摘录"
      data-testid="pdf-module"
      onDragOver={onModuleDragOver}
      onDrop={onModuleDrop}
    >
      {importProgress ? (
        <div className="pdf-import-progress" role="status">
          {importProgress}
        </div>
      ) : null}
      {importFailures.length > 0 ? (
        <div className="pdf-import-failures" role="alert" data-testid="pdf-import-failures">
          <strong>导入失败（{importFailures.length}）</strong>
          <ul>
            {importFailures.map((failure, index) => (
              <li key={`${failure.name}-${index}`}>
                {failure.name}：{failure.error}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {activeDoc ? (
        <>
          <div
            className="pdf-toolbar pdf-reader-toolbar"
            role="toolbar"
            aria-label="文档阅读工具栏"
          >
            <div className="pdf-toolbar-left">
              <button
                type="button"
                className={`icon-button pdf-pane-toggle${showShelf ? ' is-active' : ''}`}
                onClick={() => setShowShelf((visible) => !visible)}
                aria-label={showShelf ? '收起左侧文档列表 ([)' : '展开左侧文档列表 ([)'}
                aria-pressed={showShelf}
                title={showShelf ? '收起左侧文档列表 ([)' : '展开左侧文档列表 ([)'}
                data-testid="pdf-toggle-shelf"
              >
                <PanelLeftIcon size={15} />
              </button>
              <StableActionButton
                className="ghost-button compact pdf-library-back"
                idleLabel="文档库"
                icon={<ArrowLeftIcon size={13} strokeWidth={1.6} />}
                onClick={closeDocument}
                title="返回文档库"
              />
              <span className="pdf-doc-title" title={activeDoc.title}>
                {activeDoc.title}
              </span>
            </div>

            <div className="pdf-toolbar-center">
              <button
                type="button"
                className="icon-button pdf-page-step"
                disabled={page <= 1}
                onClick={() => goToPage(page - 1)}
                aria-label="上一页"
                title="上一页（←）"
              >
                <ArrowLeftIcon size={13} strokeWidth={1.6} />
              </button>
              <span className="page-counter mono">
                P.{page} / {totalPages}
              </span>
              <button
                type="button"
                className="icon-button pdf-page-step"
                disabled={page >= totalPages}
                onClick={() => goToPage(page + 1)}
                aria-label="下一页"
                title="下一页（→）"
              >
                <ArrowRightIcon size={13} strokeWidth={1.6} />
              </button>

              <div
                className="pdf-zoom-group"
                role="group"
                aria-label="文档缩放"
                data-testid="pdf-zoom-controls"
              >
                <div
                  className={`zoom-pill${fitMode === 'custom' && Math.abs(pdfZoom - 1) > 0.01 ? ' is-zoomed' : ''}`}
                >
                  <button
                    type="button"
                    className="zoom-step-btn"
                    onClick={() => stepPdfZoom(-0.15)}
                    aria-label="缩小页面"
                    title={`缩小（${shortcuts.zoomOut}）`}
                  >
                    −
                  </button>
                  <StableActionButton
                    className="zoom-reset-btn mono pdf-zoom-reset"
                    idleLabel={fitMode === 'page' ? '适页' : `${Math.round(pdfZoom * 100)}%`}
                    reserveLabels={[
                      '适页',
                      '50%',
                      '67%',
                      '75%',
                      '90%',
                      '100%',
                      '110%',
                      '125%',
                      '150%',
                      '175%',
                      '200%',
                      '250%'
                    ]}
                    onClick={resetPdfZoom}
                    title={`重置为适应宽度（${shortcuts.resetZoom}）`}
                  />
                  <button
                    type="button"
                    className="zoom-step-btn"
                    onClick={() => stepPdfZoom(0.15)}
                    aria-label="放大页面"
                    title={`放大（${shortcuts.zoomIn}）`}
                  >
                    +
                  </button>
                </div>
                <button
                  type="button"
                  className={`pdf-fit-toggle${fitMode === 'page' ? ' is-page' : ' is-width'}`}
                  onClick={() => {
                    if (fitMode === 'page') {
                      setFitMode('width');
                      setPdfZoom(1);
                    } else {
                      setFitMode('page');
                      setPdfZoom(1);
                    }
                  }}
                  aria-label={
                    fitMode === 'page'
                      ? '当前适页，点击切换为适宽（适宽 ⇄ 适页）'
                      : '当前适宽，点击切换为适页（适宽 ⇄ 适页）'
                  }
                  title={
                    fitMode === 'page'
                      ? '当前适页，点击切换为适宽（适宽 ⇄ 适页）'
                      : '当前适宽，点击切换为适页（适宽 ⇄ 适页）'
                  }
                >
                  <span className={fitMode === 'page' ? '' : 'is-active'}>适宽</span>
                  <span className="pdf-fit-arrow" aria-hidden="true">
                    ⇄
                  </span>
                  <span className={fitMode === 'page' ? 'is-active' : ''}>适页</span>
                </button>
              </div>
            </div>

            <div className="pdf-toolbar-right">
              <StableActionButton
                className={`paper-button compact pdf-crop-toggle${cropMode ? ' primary' : ''}`}
                idleLabel={cropMode ? '退出框选' : '框选摘录'}
                reserveLabels={['框选摘录', '退出框选']}
                icon={<CrosshairIcon size={13} strokeWidth={1.6} />}
                aria-pressed={cropMode}
                onClick={() => setCropMode((active) => !active)}
                title={cropMode ? '点击退出框选摘录模式' : '点击在页面上拖拽框选摘录'}
              />
              <div className="pdf-more-wrap" ref={moreMenuRef}>
                <button
                  type="button"
                  ref={moreTriggerRef}
                  className={`icon-button pdf-more-trigger${moreMenuOpen ? ' is-active' : ''}`}
                  onClick={() => {
                    if (moreMenuOpen) {
                      setMoreMenuOpen(false);
                      return;
                    }
                    markEscLayerOpened('moreMenu');
                    setMoreMenuOpen(true);
                  }}
                  aria-label="更多操作"
                  aria-haspopup="menu"
                  aria-expanded={moreMenuOpen}
                  title="更多操作"
                  data-testid="pdf-more-trigger"
                >
                  <MoreIcon size={15} />
                </button>
                {moreMenuOpen ? (
                  <div
                    className="pdf-more-menu"
                    role="menu"
                    aria-label="更多阅读操作"
                    data-testid="pdf-more-menu"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      className="pdf-more-item"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        if (!kbdCropOpen) markEscLayerOpened('kbdCrop');
                        toggleKbdCrop();
                        moreTriggerRef.current?.focus();
                      }}
                    >
                      <CrosshairIcon size={14} strokeWidth={1.6} />
                      <span>{cropAvailable ? '键盘框选' : '键盘框选（不可用）'}</span>
                      {kbdCropOpen && cropAvailable ? (
                        <span className="pdf-more-meta">已开启</span>
                      ) : null}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="pdf-more-item"
                      disabled={!pageTextReady}
                      onClick={() => {
                        setMoreMenuOpen(false);
                        const current = resolveCurrentPageText(
                          loadingPageRef.current,
                          latestRenderedRef.current,
                          activeDocIdRef.current,
                          pageRef.current
                        );
                        if (!current.ready) {
                          onToast('info', '正在加载当前页，暂不可查看文本');
                        } else if (!current.text) {
                          onToast('info', '本页无可提取文字');
                          setShowText(false);
                        } else {
                          if (!showText) markEscLayerOpened('text');
                          setShowText((visible) => !visible);
                        }
                        moreTriggerRef.current?.focus();
                      }}
                    >
                      <EyeIcon size={14} strokeWidth={1.6} />
                      <span>{showText && textVisible ? '隐藏页文本' : '查看页文本'}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="pdf-more-item"
                      disabled={!pageTextReady}
                      onClick={() => {
                        setMoreMenuOpen(false);
                        const current = resolveCurrentPageText(
                          loadingPageRef.current,
                          latestRenderedRef.current,
                          activeDocIdRef.current,
                          pageRef.current
                        );
                        if (!current.ready) {
                          onToast('info', '正在加载当前页，暂不可复制文本');
                        } else if (!current.text) {
                          onToast('info', '本页无可提取文字');
                        } else {
                          void window.studydesk?.copyText?.(current.text);
                          onToast('info', '已复制本页文本');
                        }
                        moreTriggerRef.current?.focus();
                      }}
                    >
                      <EyeIcon size={14} strokeWidth={1.6} />
                      <span>复制页文本</span>
                    </button>
                    <div className="pdf-more-sep" role="separator" />
                    <button
                      type="button"
                      role="menuitem"
                      className="pdf-more-item"
                      disabled={excerpts.length === 0 || promoting}
                      onClick={() => void handlePromoteDoc()}
                      title={
                        excerpts.length === 0
                          ? '暂无摘录，先框选并保存至少 1 条摘录'
                          : '将本篇摘录提交到待蒸馏'
                      }
                    >
                      <DistillQueueIcon size={14} strokeWidth={1.6} />
                      <span>
                        {promoting ? '提交中…' : promotedDone ? '已入池' : '提交到待蒸馏'}
                      </span>
                    </button>
                    {excerpts.length === 0 ? (
                      <p className="pdf-more-reason">暂无摘录，先框选并保存至少 1 条摘录</p>
                    ) : null}
                    {onDetachWindow && surfaceMode !== 'detached' ? (
                      <>
                        <div className="pdf-more-sep" role="separator" />
                        <button
                          type="button"
                          role="menuitem"
                          className="pdf-more-item"
                          onClick={() => {
                            setMoreMenuOpen(false);
                            moreTriggerRef.current?.focus();
                            onDetachWindow?.();
                          }}
                        >
                          <PopoutIcon size={14} strokeWidth={1.6} />
                          <span>独立窗口打开</span>
                        </button>
                      </>
                    ) : null}
                  </div>
                ) : null}
              </div>
              <button
                type="button"
                className={`icon-button pdf-pane-toggle pdf-pane-toggle--right${showExcerpts ? ' is-active' : ''}`}
                onClick={() => setShowExcerpts((visible) => !visible)}
                aria-label={showExcerpts ? '收起右侧摘录栏 (])' : '展开右侧摘录栏 (])'}
                aria-pressed={showExcerpts}
                title={showExcerpts ? '收起右侧摘录栏 (])' : '展开右侧摘录栏 (])'}
                data-testid="pdf-toggle-excerpts"
              >
                <PanelRightIcon size={15} />
                <span className="pdf-pane-count mono">{excerpts.length}</span>
              </button>
            </div>
          </div>

          <div className={layoutClass} data-testid="pdf-layout">
            {showShelf ? (
              <>
                <aside
                  className="pdf-shelf"
                  aria-label="文档列表"
                  style={{
                    width: `${paneWidths.shelfWidth}px`,
                    flexBasis: `${paneWidths.shelfWidth}px`
                  }}
                >
                  <div className="shelf-head">
                    <span>文档列表</span>
                    <span className="mono">{docs.length}</span>
                  </div>
                  {docs.length === 0 ? (
                    <p className="shelf-empty">点击「文档库」导入 PDF / PPT 文档。</p>
                  ) : (
                    <ul className="doc-list">
                      {docs.map((doc) => {
                        const confirming = isDocDeletePending(pendingDelete, doc.id);
                        return (
                          <li
                            key={doc.id}
                            className={`doc-item${doc.id === activeDocId ? ' is-active' : ''}${confirming ? ' is-confirming' : ''}`}
                          >
                            <div className="doc-item-row">
                              <button
                                type="button"
                                className="doc-select-btn"
                                onClick={() => openDocument(doc)}
                                title={doc.title}
                              >
                                <span className="pdf-kind-badge">
                                  {documentKindLabel(doc.kind)}
                                </span>
                                <span className="doc-title">{doc.title}</span>
                                <span className="doc-meta mono">
                                  {doc.pageCountUnknown ? '页数未知' : `${doc.pageCount} 页`} ·{' '}
                                  {doc.excerptCount} 摘录
                                </span>
                              </button>
                              <button
                                type="button"
                                className="icon-button danger doc-delete-btn"
                                onClick={(event) =>
                                  openDeleteConfirm(
                                    requestDocDelete(pendingDelete, doc.id),
                                    event.currentTarget
                                  )
                                }
                                aria-label={`删除 ${doc.title}`}
                                title="从文档库移除记录（不删除原文件）"
                              >
                                <TrashIcon size={12} strokeWidth={1.6} />
                              </button>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </aside>
                <div
                  className={`pdf-pane-resizer${draggingPane === 'shelf' ? ' is-dragging' : ''}`}
                  role="separator"
                  aria-orientation="vertical"
                  aria-label="调整左侧文档列表宽度"
                  aria-valuemin={SHELF_WIDTH_MIN}
                  aria-valuemax={SHELF_WIDTH_MAX}
                  aria-valuenow={paneWidths.shelfWidth}
                  tabIndex={0}
                  title="拖拽调整宽度，双击恢复默认"
                  data-testid="pdf-shelf-resizer"
                  onPointerDown={(event) => startPaneDrag('shelf', event)}
                  onDoubleClick={() => resetPaneWidthToDefault('shelf')}
                  onKeyDown={(event) => handleResizerKeyDown('shelf', event)}
                />
              </>
            ) : null}

            <div ref={readerStageRef} className="pdf-reader-stage" data-testid="pdf-reader-stage">
              {activeDoc.previewOnly || rendered?.previewOnly || activeDoc.pageCountUnknown ? (
                <div
                  className="pdf-preview-only-banner sa-floating-notice sa-floating-notice--top"
                  role="status"
                  data-testid="pdf-preview-only"
                >
                  仅生成封面预览（总页数未知）。如需逐页阅读旧版 PPT，安装 LibreOffice
                  后重新导入即可自动更新。
                </div>
              ) : null}
              {kbdCropOpen && rendered?.ok ? (
                <div
                  className="pdf-kbd-bbox-bar sa-floating-bar"
                  role="region"
                  aria-label="键盘坐标框选"
                >
                  {!cropAvailable ? (
                    <>
                      <span>
                        {rendered.canCropReason || '当前页不可框选：只渲染出文本卡片，无法裁切截图'}
                      </span>
                      {rendered.dependencyHint ? (
                        <button
                          type="button"
                          className="ghost-button compact"
                          onClick={() =>
                            void window.studydesk?.copyText?.(rendered.dependencyHint ?? '')
                          }
                          title={rendered.dependencyHint}
                        >
                          复制安装命令
                        </button>
                      ) : null}
                    </>
                  ) : (
                    <>
                      <span className="filter-label">区域(%)</span>
                      {(
                        [
                          ['X', 'x'],
                          ['Y', 'y'],
                          ['宽', 'width'],
                          ['高', 'height']
                        ] as const
                      ).map(([label, key]) => (
                        <label key={key} className="inline-label">
                          {label}
                          <input
                            className="paper-input narrow mono"
                            type="number"
                            min={0}
                            max={100}
                            value={Math.round(((pendingBox?.[key] ?? 0.1) as number) * 100)}
                            onChange={(e) => {
                              const val =
                                Math.min(100, Math.max(0, Number(e.target.value) || 0)) / 100;
                              applyKeyboardBox({
                                x: pendingBox?.x ?? 0.08,
                                y: pendingBox?.y ?? 0.1,
                                width: pendingBox?.width ?? 0.84,
                                height: pendingBox?.height ?? 0.4,
                                [key]: val
                              });
                            }}
                          />
                        </label>
                      ))}
                      <button
                        type="button"
                        className="ghost-button compact"
                        onClick={() =>
                          applyKeyboardBox({ x: 0.05, y: 0.05, width: 0.9, height: 0.45 })
                        }
                      >
                        上半页
                      </button>
                      <button
                        type="button"
                        className="ghost-button compact"
                        onClick={() =>
                          applyKeyboardBox({ x: 0.05, y: 0.5, width: 0.9, height: 0.45 })
                        }
                      >
                        下半页
                      </button>
                      <button
                        type="button"
                        className="ghost-button compact"
                        onClick={() =>
                          applyKeyboardBox({ x: 0.02, y: 0.02, width: 0.96, height: 0.96 })
                        }
                      >
                        整页
                      </button>
                    </>
                  )}
                </div>
              ) : null}
              <div className="pdf-canvas-wrap">
                {loadingPage ? (
                  <div className="course-slot-placeholder">正在渲染第 {page} 页…</div>
                ) : rendered?.ok && rendered.imageUrl ? (
                  <div
                    ref={stageRef}
                    className={`pdf-page-frame${cropMode && cropAvailable ? ' is-cropping' : ''}${fitMode === 'page' ? ' is-fit-page' : ''}${fitMode === 'custom' ? ' is-custom' : ''}`}
                    style={
                      fitMode === 'custom'
                        ? { width: `${Math.round(pdfZoom * 100)}%`, maxWidth: 'none' }
                        : undefined
                    }
                    onPointerDown={onPointerDown}
                    onPointerMove={onPointerMove}
                    onPointerUp={onPointerUp}
                    onPointerCancel={() => setDragStart(null)}
                  >
                    <img
                      ref={pageImageRef}
                      src={rendered.imageUrl}
                      alt={`${activeDoc.title} 第 ${page} 页`}
                      draggable={false}
                    />
                    {!cropAvailable ? (
                      <div
                        className="pdf-crop-unavailable-note"
                        role="status"
                        data-testid="pdf-crop-unavailable"
                      >
                        <span>
                          {rendered.canCropReason || '当前页只渲染出文本卡片，无法框选裁切'}
                        </span>
                        {currentPageText.text ? (
                          <button
                            type="button"
                            className="ghost-button compact"
                            disabled={!pageTextReady}
                            onClick={() => {
                              const current = resolveCurrentPageText(
                                loadingPageRef.current,
                                latestRenderedRef.current,
                                activeDocIdRef.current,
                                pageRef.current
                              );
                              if (!current.ready || !current.text) {
                                onToast('info', '正在加载当前页，暂不可复制文本');
                                return;
                              }
                              void window.studydesk?.copyText?.(current.text);
                              onToast('info', '已复制本页文本');
                            }}
                          >
                            复制页文本
                          </button>
                        ) : (
                          <span className="pdf-crop-unavailable-note-muted">本页无可提取文字</span>
                        )}
                        {rendered.dependencyHint ? (
                          <button
                            type="button"
                            className="ghost-button compact"
                            title={rendered.dependencyHint}
                            onClick={() => {
                              void window.studydesk?.copyText?.(rendered.dependencyHint ?? '');
                              onToast('info', '已复制安装命令');
                            }}
                          >
                            复制安装命令
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                    {pendingBox && cropAvailable ? (
                      <div
                        className="pdf-crop-box"
                        style={{
                          left: `${pendingBox.x * 100}%`,
                          top: `${pendingBox.y * 100}%`,
                          width: `${pendingBox.width * 100}%`,
                          height: `${pendingBox.height * 100}%`
                        }}
                      />
                    ) : null}
                  </div>
                ) : (
                  <div className="paper-card pdf-fallback-card">
                    <h3>
                      {rendered?.errorKind === 'password'
                        ? '该文档受密码保护'
                        : rendered?.errorKind === 'corrupt'
                          ? '文档文件损坏或无法解析'
                          : `第 ${page} 页文本视图`}
                    </h3>
                    <p className="ingest-desc">
                      {rendered?.errorKind === 'password'
                        ? '请先导出经授权的无密码副本后再导入 StudyDesk。'
                        : rendered?.error || '该文件暂无图像预览，已提取页面纯文本供阅读与摘录。'}
                    </p>
                    <div className="card-actions">
                      <StableActionButton
                        className="paper-button compact"
                        idleLabel="重试渲染"
                        onClick={() => setRenderNonce((value) => value + 1)}
                      />
                    </div>
                    <pre className="agent-code">{rendered?.pageText || '（本页无可提取文字）'}</pre>
                  </div>
                )}
              </div>

              {pendingBox && cropAvailable ? (
                <div className="pdf-excerpt-composer sa-floating-composer">
                  {excerptSaveNotice ? (
                    <div
                      className={`pdf-excerpt-save-notice${
                        excerptReloadRequired ? ' is-reload-required' : ''
                      }`}
                      role="alert"
                      data-testid="pdf-excerpt-save-notice"
                    >
                      <span>{excerptSaveNotice}</span>
                      {excerptReloadRequired ? (
                        <StableActionButton
                          className="ghost-button compact"
                          idleLabel="重新加载当前页"
                          reserveLabels={['重新加载当前页']}
                          onClick={() => {
                            setExcerptSaveNotice(null);
                            setExcerptReloadRequired(false);
                            setRenderNonce((value) => value + 1);
                          }}
                          data-testid="pdf-excerpt-reload-page"
                        />
                      ) : null}
                    </div>
                  ) : null}
                  <input
                    className="paper-input"
                    type="text"
                    placeholder="为这块框选写一句批注或知识点标题（可留空）"
                    value={excerptNote}
                    onChange={(e) => {
                      draftRevRef.current += 1;
                      const nextNote = e.target.value;
                      setExcerptNote(nextNote);
                      if (
                        activeDocId &&
                        renderedSnapshotMatchesTarget(rendered, activeDocId, page)
                      ) {
                        draftStoreRef.current.save(
                          pdfDraftKey(activeDocId, page, rendered?.sourceVersion ?? ''),
                          { box: pendingBox, note: nextNote, rev: draftRevRef.current }
                        );
                      }
                    }}
                  />
                  <StableActionButton
                    className="paper-button primary compact pdf-excerpt-save"
                    idleLabel={cropAvailable ? `保存 P.${page} 摘录` : '当前页不可框选'}
                    busyLabel="保存中…"
                    doneLabel="已保存"
                    phase={savingExcerpt ? 'busy' : savedExcerpt ? 'done' : 'idle'}
                    reserveLabels={[
                      `保存 P.${page} 摘录`,
                      '保存 P.99 摘录',
                      '保存 P.999 摘录',
                      '保存 P.9999 摘录',
                      '保存中…',
                      '已保存'
                    ]}
                    spinner
                    disabled={savingExcerpt || !cropAvailable}
                    onClick={() => void handleSaveExcerpt()}
                  />
                  <StableActionButton
                    className="ghost-button compact"
                    idleLabel="取消"
                    onClick={() => {
                      draftRevRef.current += 1;
                      if (
                        activeDocId &&
                        renderedSnapshotMatchesTarget(rendered, activeDocId, page)
                      ) {
                        draftStoreRef.current.clear(
                          pdfDraftKey(activeDocId, page, rendered?.sourceVersion ?? '')
                        );
                      }
                      setPendingBox(null);
                      setExcerptNote('');
                    }}
                  />
                </div>
              ) : null}

              {showText && textVisible && rendered ? (
                <div
                  className="sa-side-panel pdf-text-drawer"
                  role="dialog"
                  aria-modal="true"
                  aria-label={`第 ${page} 页提取文本`}
                  data-testid="pdf-text-drawer"
                >
                  <div className="strip-head">
                    <strong>第 {page} 页提取文本</strong>
                    <span className="mono">{rendered.engine}</span>
                    <StableActionButton
                      className="ghost-button compact"
                      idleLabel="关闭"
                      onClick={() => setShowText(false)}
                    />
                  </div>
                  <pre className="agent-code">{rendered.pageText}</pre>
                </div>
              ) : null}
              {showText &&
              !loadingPage &&
              !textVisible &&
              renderedSnapshotMatchesTarget(rendered, activeDocId, page) ? (
                <div
                  className="pdf-text-empty-note sa-floating-notice"
                  role="status"
                  data-testid="pdf-text-empty-note"
                >
                  本页无可提取文字
                  <StableActionButton
                    className="ghost-button compact"
                    idleLabel="知道了"
                    reserveLabels={['知道了']}
                    onClick={() => setShowText(false)}
                  />
                </div>
              ) : null}
            </div>

            {showExcerpts ? (
              <>
                <div
                  className={`pdf-pane-resizer${draggingPane === 'excerpts' ? ' is-dragging' : ''}`}
                  role="separator"
                  aria-orientation="vertical"
                  aria-label="调整右侧摘录栏宽度"
                  aria-valuemin={EXCERPTS_WIDTH_MIN}
                  aria-valuemax={EXCERPTS_WIDTH_MAX}
                  aria-valuenow={paneWidths.excerptsWidth}
                  tabIndex={0}
                  title="拖拽调整宽度，双击恢复默认"
                  data-testid="pdf-excerpts-resizer"
                  onPointerDown={(event) => startPaneDrag('excerpts', event)}
                  onDoubleClick={() => resetPaneWidthToDefault('excerpts')}
                  onKeyDown={(event) => handleResizerKeyDown('excerpts', event)}
                />
                <aside
                  className="pdf-excerpts"
                  aria-label="本篇摘录"
                  style={{
                    width: `${paneWidths.excerptsWidth}px`,
                    flexBasis: `${paneWidths.excerptsWidth}px`
                  }}
                >
                  <div className="shelf-head">
                    <span>本篇摘录</span>
                    <span className="mono">{excerpts.length}</span>
                  </div>
                  {excerpts.length === 0 ? (
                    <p className="shelf-empty">
                      在页面上拖拽框选图表、公式或重点段落，保存带页码锚点的摘录。
                    </p>
                  ) : (
                    <ul className="excerpt-list">
                      {excerpts.map((item) => {
                        const confirming = isExcerptDeletePending(pendingDelete, item.id);
                        return (
                          <li
                            key={item.id}
                            className={`paper-card excerpt-card${confirming ? ' is-confirming' : ''}`}
                          >
                            <button
                              type="button"
                              className="thumb-button"
                              onClick={() => goToPage(item.page)}
                              title={`跳回第 ${item.page} 页`}
                            >
                              <img
                                src={item.imageUrl}
                                alt={`P.${item.page} 摘录`}
                                loading="lazy"
                                decoding="async"
                                width={320}
                                height={180}
                                draggable={false}
                              />
                            </button>
                            <div className="excerpt-body">
                              <div className="card-meta">
                                <button
                                  type="button"
                                  className="anchor-button"
                                  onClick={() => goToPage(item.page)}
                                >
                                  P.{item.page}
                                </button>
                                {onCreateQuestionFromExcerpt ? (
                                  <StableActionButton
                                    className="ghost-button compact pdf-excerpt-question-btn"
                                    idleLabel="转错题"
                                    icon={<CheckListIcon size={12} strokeWidth={1.6} />}
                                    onClick={() => {
                                      void handleConvertExcerptToQuestion(item).then(
                                        (questionId) => {
                                          if (!questionId) return;
                                          try {
                                            window.sessionStorage.setItem(
                                              'studydesk.practice.v3.focusQuestion',
                                              questionId
                                            );
                                          } catch {
                                            // The question id is still in the success toast.
                                          }
                                        }
                                      );
                                    }}
                                    title="转成错题进入复练池"
                                  />
                                ) : null}
                                <button
                                  type="button"
                                  className="icon-button danger card-delete-btn"
                                  onClick={(event) =>
                                    openDeleteConfirm(
                                      requestExcerptDelete(pendingDelete, item.id),
                                      event.currentTarget
                                    )
                                  }
                                  aria-label="删除摘录"
                                  title="移除这条摘录（不删除原文件）"
                                >
                                  <TrashIcon size={11} strokeWidth={1.6} />
                                </button>
                              </div>
                              {item.note ? <p className="excerpt-note">{item.note}</p> : null}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </aside>
              </>
            ) : null}
          </div>
        </>
      ) : (
        <div
          className={`pdf-start${draggingFile ? ' is-dragover' : ''}`}
          data-testid="pdf-start"
          onDragEnter={onStartDragEnter}
          onDragOver={onStartDragOver}
          onDragLeave={onStartDragLeave}
          onDrop={onStartDrop}
        >
          {docs.length === 0 ? (
            <div className="pdf-launch" data-testid="pdf-launch">
              <div className={`pdf-launch-card${draggingFile ? ' is-dragover' : ''}`}>
                <div className="pdf-launch-icon" aria-hidden="true">
                  <DocumentIcon size={28} strokeWidth={1.6} />
                </div>
                <span className="pdf-launch-eyebrow">本地 PDF / PPT 文档精读与框选摘录</span>
                <h1 className="pdf-launch-title">打开或拖入 PDF / PPT 开始精读与摘录</h1>
                <p className="pdf-launch-copy">
                  支持拖拽框选图表、公式或重点段落，按页码锚点保存摘录，随时送入待蒸馏或沉淀进笔记。
                </p>
                <StableActionButton
                  className="paper-button primary pdf-launch-cta"
                  idleLabel="选择本机 PDF / PPT 文件"
                  busyLabel="导入中…"
                  phase={importing ? 'busy' : 'idle'}
                  icon={<DocumentIcon size={14} strokeWidth={1.6} />}
                  spinner
                  onClick={() => void handleImport()}
                  data-testid="pdf-import-btn"
                />
                <p className="pdf-launch-hint">
                  支持 .pdf / .ppt / .pptx · 仅读取本地路径，不复制原文件
                </p>
              </div>
            </div>
          ) : (
            <div className="pdf-library" data-testid="pdf-library">
              <header className="pdf-library-head">
                <div className="pdf-library-title-wrap">
                  <h1 className="pdf-library-title">文档库</h1>
                  <span className="pdf-library-count">{docs.length} 份文档</span>
                </div>
                <div className="pdf-library-actions">
                  <div className="pdf-library-search">
                    <SearchIcon size={13} strokeWidth={1.6} />
                    <input
                      className="pdf-library-search-input"
                      type="search"
                      value={docQuery}
                      onChange={(event) => setDocQuery(event.target.value)}
                      placeholder="按标题或格式筛选（PDF / PPTX）"
                      aria-label="按标题或格式筛选文档"
                    />
                  </div>
                  <StableActionButton
                    className="paper-button primary compact"
                    idleLabel="导入 PDF / PPT"
                    busyLabel="导入中…"
                    phase={importing ? 'busy' : 'idle'}
                    icon={<DocumentIcon size={13} strokeWidth={1.6} />}
                    spinner
                    onClick={() => void handleImport()}
                    data-testid="pdf-import-btn"
                  />
                  {onDetachWindow && surfaceMode !== 'detached' ? (
                    <button
                      type="button"
                      className="icon-button pdf-library-detach"
                      onClick={onDetachWindow}
                      aria-label="独立窗口打开 PDF / PPT 文档"
                      title="独立窗口打开"
                    >
                      <PopoutIcon size={14} strokeWidth={1.6} />
                    </button>
                  ) : null}
                </div>
              </header>
              <div className={`pdf-library-dropzone${draggingFile ? ' is-dragover' : ''}`}>
                <DocumentIcon size={15} strokeWidth={1.6} />
                <span>拖入 PDF / PPT 文件即可导入</span>
                <span className="pdf-library-dropzone-hint">支持 .pdf / .ppt / .pptx</span>
              </div>
              {visibleDocs.length === 0 ? (
                <div className="pdf-library-empty">
                  <p>没有匹配「{docQuery.trim()}」的文档</p>
                  <button
                    type="button"
                    className="ghost-button compact"
                    onClick={() => setDocQuery('')}
                  >
                    清空筛选
                  </button>
                </div>
              ) : (
                <ul className="pdf-doc-grid" data-testid="pdf-doc-grid">
                  {visibleDocs.map((doc) => {
                    const confirming = isDocDeletePending(pendingDelete, doc.id);
                    return (
                      <li key={doc.id}>
                        <article className={`pdf-doc-card${confirming ? ' is-confirming' : ''}`}>
                          <button
                            type="button"
                            className="pdf-doc-card-main"
                            onClick={() => openDocument(doc)}
                            title={doc.title}
                          >
                            <span className="pdf-kind-badge">{documentKindLabel(doc.kind)}</span>
                            <span className="pdf-doc-card-title">{doc.title}</span>
                            <span className="pdf-doc-card-meta mono">
                              {doc.pageCountUnknown ? '页数未知' : `${doc.pageCount} 页`} ·{' '}
                              {doc.excerptCount} 条摘录
                            </span>
                          </button>
                          <button
                            type="button"
                            className="icon-button danger pdf-doc-card-delete"
                            onClick={(event) =>
                              openDeleteConfirm(
                                requestDocDelete(pendingDelete, doc.id),
                                event.currentTarget
                              )
                            }
                            aria-label={`删除 ${doc.title}`}
                            title="从文档库移除记录（不删除原文件）"
                          >
                            <TrashIcon size={12} strokeWidth={1.6} />
                          </button>
                        </article>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </div>
      )}
      {pendingDelete ? (
        <div
          className="pdf-delete-confirm-layer"
          data-testid="pdf-delete-confirm-layer"
          onPointerDown={(event) => {
            if (event.target === event.currentTarget) cancelPendingDelete();
          }}
        >
          <PdfDeleteConfirm
            confirm={deleteConfirmCopy}
            placement={deleteConfirmPlacement}
            popoverRef={confirmRef}
            cancelRef={confirmCancelRef}
            onConfirm={() => {
              if (pendingDelete.kind === 'doc') void handleDeleteDoc(pendingDelete.docId);
              else void handleDeleteExcerpt(pendingDelete.excerptId);
            }}
            onCancel={cancelPendingDelete}
          />
        </div>
      ) : null}
    </section>
  );
}
