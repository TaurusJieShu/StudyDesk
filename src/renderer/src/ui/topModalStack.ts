import { useEffect, useLayoutEffect, useRef } from 'react';

export interface TopModalKeyEventLike {
  key: string;
  shiftKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  preventDefault?: () => void;
  stopPropagation?: () => void;
  stopImmediatePropagation?: () => void;
}

export interface TopModalRegistrationOptions {
  id?: string;
  container: HTMLElement | null;
  /** Full-screen backdrop/layer that must stack above lower modals. */
  layer?: HTMLElement | null;
  onClose: () => void;
  initialFocus?: HTMLElement | null;
  fallbackFocus?: HTMLElement | null;
  trigger?: HTMLElement | null;
  doc?: Document | null;
  win?: Window | null;
}

interface TopModalRecord {
  id: string;
  container: HTMLElement | null;
  layer: HTMLElement | null;
  onClose: () => void;
  initialFocus: HTMLElement | null;
  returnFocus: HTMLElement | null;
  fallbackFocus: HTMLElement | null;
  doc: Document | null;
  win: Window | null;
  unregistered: boolean;
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]'
].join(',');

export const TOP_MODAL_Z_INDEX_BASE = 1300;
export const TOP_MODAL_Z_INDEX_STEP = 10;

const stack: TopModalRecord[] = [];
const nativeRestoreListeners = new Set<(doc: Document | null) => void>();
const attachedWindows = new WeakSet<object>();
let restoreTarget: HTMLElement | null = null;
let restoreFallback: HTMLElement | null = null;
let restoreDoc: Document | null = null;
let restoreWin: Window | null = null;
let pendingRestore: TopModalRecord | null = null;
let restoreFlushScheduled = false;
let imeComposing = false;
let modalCounter = 0;

function applyModalLayerDepth(
  layer: HTMLElement | null | undefined,
  container: HTMLElement | null | undefined,
  depth: number
): void {
  const zIndex = TOP_MODAL_Z_INDEX_BASE + depth * TOP_MODAL_Z_INDEX_STEP;
  for (const element of [layer, container]) {
    if (!element) continue;
    const style = (
      element as {
        style?: {
          zIndex?: string;
          setProperty?: (property: string, value: string) => void;
        };
      }
    ).style;
    if (!style) continue;
    try {
      style.zIndex = String(zIndex);
      style.setProperty?.('--top-modal-depth', String(depth));
      style.setProperty?.('--top-modal-z-index', String(zIndex));
    } catch {
      // Synthetic DOM stubs may not implement writable style; ignore.
    }
  }
}

function reapplyTopModalDepths(): void {
  stack.forEach((record, depth) => {
    applyModalLayerDepth(record.layer, record.container, depth);
  });
}

function queryElement(doc: Document | null, selector: string): HTMLElement | null {
  if (!doc || typeof doc.querySelector !== 'function') return null;
  return doc.querySelector<HTMLElement>(selector);
}

function isUsableElement(
  element: HTMLElement | null | undefined,
  doc: Document | null
): element is HTMLElement {
  if (!element) return false;
  if (element.isConnected === false) return false;
  if (doc && typeof doc.contains === 'function' && !doc.contains(element)) return false;
  if (element.hidden === true) return false;
  if ((element as HTMLButtonElement).disabled === true) return false;
  if (
    typeof element.getAttribute === 'function' &&
    element.getAttribute('aria-hidden') === 'true'
  ) {
    return false;
  }
  return typeof element.focus === 'function';
}

function focusElement(element: HTMLElement | null | undefined, doc: Document | null): boolean {
  if (!isUsableElement(element, doc)) return false;
  try {
    element.focus();
    return true;
  } catch {
    return false;
  }
}

function focusContainer(container: HTMLElement | null, doc: Document | null): boolean {
  if (!container) return false;
  if (container.tabIndex < 0) container.tabIndex = -1;
  return focusElement(container, doc);
}

function isFocusableVisible(element: HTMLElement): boolean {
  if (element.hidden === true) return false;
  if ((element as HTMLButtonElement).disabled === true) return false;
  if (
    typeof element.getAttribute === 'function' &&
    element.getAttribute('aria-hidden') === 'true'
  ) {
    return false;
  }
  if (typeof element.tabIndex === 'number' && element.tabIndex < 0 && !element.isContentEditable) {
    return false;
  }
  const ownerView = (element as { ownerDocument?: Document | null }).ownerDocument?.defaultView;
  const view = ownerView ?? (typeof window !== 'undefined' ? window : null);
  if (view && typeof view.getComputedStyle === 'function') {
    const style = view.getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
  }
  if (typeof element.getClientRects === 'function') {
    const rects = element.getClientRects();
    if (rects.length === 0) return false;
  }
  return true;
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  if (!container || typeof container.querySelectorAll !== 'function') return [];
  const nodes = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return nodes.filter((element) => isFocusableVisible(element));
}

export function trapTabKey(
  event: TopModalKeyEventLike,
  container: HTMLElement | null,
  doc?: Document | null
): boolean {
  if (event.key !== 'Tab' || !container) return false;
  const activeDoc = doc ?? (typeof document !== 'undefined' ? document : null);
  const focusables = getFocusableElements(container);
  if (focusables.length === 0) {
    event.preventDefault?.();
    focusContainer(container, activeDoc);
    return true;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (!first || !last) return false;
  const active = activeDoc?.activeElement ?? null;
  const inside =
    active !== null && typeof container.contains === 'function' && container.contains(active);
  const currentIndex =
    inside && active !== container ? focusables.indexOf(active as HTMLElement) : -1;
  if (currentIndex < 0) {
    event.preventDefault?.();
    (event.shiftKey ? last : first).focus();
    return true;
  }
  if (event.shiftKey && currentIndex === 0) {
    event.preventDefault?.();
    last.focus();
    return true;
  }
  if (!event.shiftKey && currentIndex === focusables.length - 1) {
    event.preventDefault?.();
    first.focus();
    return true;
  }
  return false;
}

function focusSafeFallback(
  doc: Document | null,
  preferred: HTMLElement | null
): HTMLElement | null {
  const candidates: Array<HTMLElement | null> = [
    preferred,
    queryElement(doc, '[data-top-modal-fallback]'),
    queryElement(doc, 'main'),
    queryElement(doc, '#root'),
    doc?.body ?? null,
    doc?.documentElement ?? null
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (typeof candidate.tabIndex === 'number' && candidate.tabIndex < 0) {
      candidate.tabIndex = -1;
    }
    if (focusElement(candidate, doc)) return candidate;
  }
  return null;
}

function focusModalEntry(record: TopModalRecord): void {
  if (focusElement(record.initialFocus, record.doc)) return;
  if (record.container) {
    const first = getFocusableElements(record.container)[0];
    if (focusElement(first, record.doc)) return;
    focusContainer(record.container, record.doc);
  }
}

function getActiveElement(doc: Document | null): HTMLElement | null {
  if (!doc) return null;
  const active = doc.activeElement;
  if (!active) return null;
  return active as HTMLElement;
}

function isMeaningfulTrigger(
  element: HTMLElement | null,
  doc: Document | null
): element is HTMLElement {
  if (!element) return false;
  if (doc && (element === doc.body || element === doc.documentElement)) return false;
  return element.isConnected !== false;
}

function isInsideOpenModal(element: HTMLElement | null): boolean {
  if (!element) return false;
  return stack.some(
    (record) =>
      record.container !== null &&
      typeof record.container.contains === 'function' &&
      record.container.contains(element)
  );
}

function notifyNativeRestore(doc: Document | null, win: Window | null): void {
  for (const listener of Array.from(nativeRestoreListeners)) {
    try {
      listener(doc);
    } catch {
      // ignore listener failures; focus restoration already completed
    }
  }
  if (win && typeof win.dispatchEvent === 'function' && typeof CustomEvent !== 'undefined') {
    try {
      win.dispatchEvent(new CustomEvent('studydesk:top-modals-closed'));
    } catch {
      // ignore custom event dispatch failures in non-browser environments
    }
  }
}

function restoreAfterLastClose(removed: TopModalRecord): void {
  const doc = restoreDoc ?? removed.doc;
  const fallback = restoreFallback ?? removed.fallbackFocus;
  const win = restoreWin ?? removed.win;
  const trigger = restoreTarget;
  restoreTarget = null;
  restoreFallback = null;
  restoreDoc = null;
  restoreWin = null;
  if (!focusElement(trigger, doc)) {
    focusSafeFallback(doc, fallback);
  }
  notifyNativeRestore(doc, win);
}

export function flushPendingTopModalRestore(): void {
  const pending = pendingRestore;
  pendingRestore = null;
  if (!pending || stack.length > 0) return;
  restoreAfterLastClose(pending);
}

function schedulePendingRestoreFlush(): void {
  if (restoreFlushScheduled) return;
  restoreFlushScheduled = true;
  const run = (): void => {
    restoreFlushScheduled = false;
    flushPendingTopModalRestore();
  };
  if (typeof queueMicrotask === 'function') queueMicrotask(run);
  else Promise.resolve().then(run);
}

function focusAfterTopClose(removed: TopModalRecord, nextTop: TopModalRecord): void {
  const doc = nextTop.doc ?? removed.doc;
  const returnFocus = removed.returnFocus;
  if (returnFocus && isUsableElement(returnFocus, doc)) {
    const belongsToNextTop =
      !nextTop.container ||
      typeof nextTop.container.contains !== 'function' ||
      nextTop.container.contains(returnFocus);
    if (belongsToNextTop && focusElement(returnFocus, doc)) return;
  }
  focusModalEntry(nextTop);
}

function unregisterTopModal(record: TopModalRecord): void {
  if (record.unregistered) return;
  record.unregistered = true;
  const index = stack.indexOf(record);
  if (index < 0) return;
  const wasTop = index === stack.length - 1;
  stack.splice(index, 1);
  reapplyTopModalDepths();
  imeComposing = false;
  if (!wasTop) return;
  const nextTop = stack[stack.length - 1];
  if (nextTop) {
    focusAfterTopClose(record, nextTop);
    return;
  }
  pendingRestore = record;
  schedulePendingRestoreFlush();
}

export function registerTopModal(options: TopModalRegistrationOptions): () => void {
  const doc =
    options.doc !== undefined ? options.doc : typeof document !== 'undefined' ? document : null;
  const win =
    options.win !== undefined ? options.win : typeof window !== 'undefined' ? window : null;
  if (win) ensureWindowListener(win);
  const wasEmpty = stack.length === 0;
  const handoff = wasEmpty && pendingRestore !== null;
  if (handoff) pendingRestore = null;
  if (stack.length > 0) pendingRestore = null;
  const active = options.trigger ?? getActiveElement(doc);
  let returnFocus: HTMLElement | null = null;
  if (wasEmpty && !handoff) {
    restoreTarget = isMeaningfulTrigger(active, doc) ? active : null;
    restoreFallback = options.fallbackFocus ?? null;
    restoreDoc = doc;
    restoreWin = win;
  } else if (!wasEmpty) {
    returnFocus = isInsideOpenModal(active) ? active : null;
  }
  const record: TopModalRecord = {
    id: options.id ?? `top-modal-${++modalCounter}`,
    container: options.container,
    layer: options.layer ?? null,
    onClose: options.onClose,
    initialFocus: options.initialFocus ?? null,
    returnFocus,
    fallbackFocus: options.fallbackFocus ?? null,
    doc,
    win,
    unregistered: false
  };
  stack.push(record);
  reapplyTopModalDepths();
  focusModalEntry(record);
  return () => unregisterTopModal(record);
}

export function handleTopModalKeyDown(event: TopModalKeyEventLike): boolean {
  if (stack.length === 0) return false;
  if (imeComposing || event.isComposing || event.keyCode === 229) {
    if (event.key === 'Escape') event.stopImmediatePropagation?.();
    return false;
  }
  const top = stack[stack.length - 1];
  if (!top) return false;
  if (event.key === 'Escape') {
    event.preventDefault?.();
    event.stopPropagation?.();
    event.stopImmediatePropagation?.();
    top.onClose();
    return true;
  }
  if (event.key === 'Tab') {
    return trapTabKey(event, top.container, top.doc);
  }
  return false;
}

function ensureWindowListener(win: Window): void {
  if (!win || attachedWindows.has(win) || typeof win.addEventListener !== 'function') return;
  attachedWindows.add(win);
  win.addEventListener(
    'keydown',
    (event: Event) => {
      handleTopModalKeyDown(event as unknown as TopModalKeyEventLike);
    },
    true
  );
  win.addEventListener(
    'compositionstart',
    () => {
      if (stack.length > 0) imeComposing = true;
    },
    true
  );
  win.addEventListener(
    'compositionend',
    () => {
      imeComposing = false;
    },
    true
  );
  win.addEventListener(
    'blur',
    () => {
      imeComposing = false;
    },
    true
  );
}

if (typeof window !== 'undefined') ensureWindowListener(window);

export function getTopModalCount(): number {
  return stack.length;
}

export function getTopModalId(): string | null {
  return stack[stack.length - 1]?.id ?? null;
}

export function isTopModal(id: string): boolean {
  return getTopModalId() === id;
}

export function isNativeViewSuspended(): boolean {
  return stack.length > 0;
}

export function subscribeNativeViewRestore(listener: (doc: Document | null) => void): () => void {
  nativeRestoreListeners.add(listener);
  return () => {
    nativeRestoreListeners.delete(listener);
  };
}

export function resetTopModalStack(): void {
  for (const record of stack) record.unregistered = true;
  stack.length = 0;
  restoreTarget = null;
  restoreFallback = null;
  restoreDoc = null;
  restoreWin = null;
  pendingRestore = null;
  restoreFlushScheduled = false;
  imeComposing = false;
}

export interface UseTopModalOptions {
  id: string;
  open: boolean;
  getContainer: () => HTMLElement | null;
  getLayer?: () => HTMLElement | null;
  getInitialFocus?: () => HTMLElement | null;
  getFallbackFocus?: () => HTMLElement | null;
  onClose: () => void;
}

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export function useTopModal(options: UseTopModalOptions): void {
  const { id, open } = options;
  const onCloseRef = useRef(options.onClose);
  onCloseRef.current = options.onClose;
  const getContainerRef = useRef(options.getContainer);
  getContainerRef.current = options.getContainer;
  const getLayerRef = useRef(options.getLayer);
  getLayerRef.current = options.getLayer;
  const getInitialFocusRef = useRef(options.getInitialFocus);
  getInitialFocusRef.current = options.getInitialFocus;
  const getFallbackFocusRef = useRef(options.getFallbackFocus);
  getFallbackFocusRef.current = options.getFallbackFocus;
  useIsomorphicLayoutEffect(() => {
    if (!open) return undefined;
    return registerTopModal({
      id,
      container: getContainerRef.current(),
      layer: getLayerRef.current?.() ?? null,
      initialFocus: getInitialFocusRef.current?.() ?? null,
      fallbackFocus: getFallbackFocusRef.current?.() ?? null,
      onClose: () => onCloseRef.current()
    });
  }, [id, open]);
}
