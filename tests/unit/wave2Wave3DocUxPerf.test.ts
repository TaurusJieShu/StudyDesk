import fs from 'node:fs';
import path from 'node:path';
import { createElement, Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PDF_DELETE_CONFIRM_HEIGHT,
  PDF_DELETE_CONFIRM_WIDTH,
  closePdfEscLayer,
  isPdfPagingSuspended,
  placePdfDeleteConfirm,
  resolvePdfEscLayer,
  shouldHandlePdfEscape,
  type PdfEscLayerSequence,
  type PdfEscLayerState
} from '../../src/renderer/src/modules/PdfPptModule';
import {
  BANK_SEARCH_DEBOUNCE_MS,
  BankSearchDebouncer,
  resolveBankSearchKeyIntent
} from '../../src/renderer/src/modules/practice-v3/PracticeV3BankView';
import { applyResolvedIssueToOverview } from '../../src/renderer/src/modules/practice-v3/PracticeV3Root';
import type { PracticeV3Overview } from '../../src/renderer/src/modules/practice-v3/types';
import {
  MARKDOWN_HEADING_CACHE_LIMIT,
  extractMarkdownHeadings,
  getMarkdownHeadingCacheStats,
  renderPaperMarkdown,
  resetMarkdownHeadingCache
} from '../../src/renderer/src/ui/MarkdownRenderer';
import {
  flushPendingTopModalRestore,
  registerTopModal,
  resetTopModalStack,
  type TopModalKeyEventLike
} from '../../src/renderer/src/ui/topModalStack';
import { WindowManager, type ViewLike, type WindowLike } from '../../src/core/windowManager';

const REPO_ROOT = path.resolve(__dirname, '../..');
const read = (relativePath: string): string =>
  fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');

const PDF_SOURCE = read('src/renderer/src/modules/PdfPptModule.tsx');
const PDF_CSS = read('src/renderer/src/styles/pdf-reader.css');
const BANK_SOURCE = read('src/renderer/src/modules/practice-v3/PracticeV3BankView.tsx');
const ROOT_SOURCE = read('src/renderer/src/modules/practice-v3/PracticeV3Root.tsx');

afterEach(() => {
  resetMarkdownHeadingCache();
  resetTopModalStack();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/* -------------------------------------------------------------------------- */
/* B02 — PDF delete confirmation is an anchored overlay                       */
/* -------------------------------------------------------------------------- */

describe('B02 — PDF delete confirmation anchors as an overlay instead of expanding rows', () => {
  it('places the confirmation under the trigger, right-aligned, and flips above near the bottom', () => {
    const below = placePdfDeleteConfirm(
      { left: 900, top: 120, width: 24, height: 24 },
      { width: PDF_DELETE_CONFIRM_WIDTH, height: PDF_DELETE_CONFIRM_HEIGHT },
      { width: 1280, height: 800 }
    );
    expect(below).toEqual({ left: 636, top: 150, placement: 'below' });

    const above = placePdfDeleteConfirm(
      { left: 900, top: 760, width: 24, height: 24 },
      { width: PDF_DELETE_CONFIRM_WIDTH, height: PDF_DELETE_CONFIRM_HEIGHT },
      { width: 1280, height: 800 }
    );
    expect(above.placement).toBe('above');
    expect(above.top).toBe(760 - 6 - PDF_DELETE_CONFIRM_HEIGHT);
    expect(above.left).toBe(636);
  });

  it('clamps horizontally inside narrow viewports', () => {
    const placed = placePdfDeleteConfirm(
      { left: 20, top: 40, width: 24, height: 24 },
      { width: PDF_DELETE_CONFIRM_WIDTH, height: PDF_DELETE_CONFIRM_HEIGHT },
      { width: 240, height: 320 }
    );
    expect(placed.left).toBe(8);
    expect(placed.top).toBe(70);
    expect(placed.placement).toBe('below');
  });

  it('renders one overlay confirmation outside the lists and restores focus on cancel', () => {
    expect(PDF_SOURCE).not.toContain('InlineDeleteConfirm');
    expect(PDF_SOURCE.match(/data-testid="pdf-inline-confirm"/g) ?? []).toHaveLength(1);
    expect(PDF_SOURCE).toContain('data-testid="pdf-delete-confirm-layer"');
    expect(PDF_SOURCE).toContain('placePdfDeleteConfirm');
    expect(PDF_SOURCE).toContain('trigger.focus()');

    const listStart = PDF_SOURCE.indexOf('className="doc-list"');
    const overlayStart = PDF_SOURCE.indexOf('data-testid="pdf-delete-confirm-layer"');
    expect(listStart).toBeGreaterThan(-1);
    expect(overlayStart).toBeGreaterThan(listStart);
    // No list row re-introduces the confirmation markup between the shelf and the overlay.
    expect(PDF_SOURCE.slice(listStart, overlayStart)).not.toContain('pdf-inline-confirm');

    expect(PDF_CSS).toMatch(/\.pdf-module \.pdf-delete-confirm-layer\s*\{[^}]*position:\s*fixed/);
    expect(PDF_CSS).toMatch(/\.pdf-module \.pdf-delete-confirm\s*\{[^}]*position:\s*fixed/);
    expect(PDF_CSS).not.toContain('.pdf-doc-card .pdf-inline-confirm');
  });
});

/* -------------------------------------------------------------------------- */
/* B07 — PDF Esc closes the most recently opened layer only                   */
/* -------------------------------------------------------------------------- */

const makeEscState = (overrides: Partial<PdfEscLayerState> = {}): PdfEscLayerState => ({
  deleteConfirm: false,
  moreMenu: false,
  text: false,
  kbdCrop: false,
  ...overrides
});

const makeEscSequence = (overrides: Partial<PdfEscLayerSequence> = {}): PdfEscLayerSequence => ({
  deleteConfirm: 0,
  moreMenu: 0,
  text: 0,
  kbdCrop: 0,
  ...overrides
});

describe('B07 — PDF Esc closes one layer at a time', () => {
  it('closes layers in reverse opening order and leaves lower layers intact', () => {
    const openedAt = makeEscSequence({ text: 1, moreMenu: 2, kbdCrop: 3, deleteConfirm: 4 });
    let state = makeEscState({ text: true, moreMenu: true, kbdCrop: true, deleteConfirm: true });
    const closed: Array<string | null> = [];
    for (let index = 0; index < 4; index += 1) {
      const step = closePdfEscLayer(state, openedAt);
      closed.push(step.layer);
      state = step.nextOpen;
    }
    expect(closed).toEqual(['deleteConfirm', 'kbdCrop', 'moreMenu', 'text']);
    expect(state).toEqual(makeEscState());
    expect(closePdfEscLayer(state, openedAt)).toEqual({
      layer: null,
      nextOpen: makeEscState()
    });
  });

  it('closes a menu above an open text drawer without clearing the drawer', () => {
    const openedAt = makeEscSequence({ text: 5, moreMenu: 6 });
    const step = closePdfEscLayer(makeEscState({ text: true, moreMenu: true }), openedAt);
    expect(step.layer).toBe('moreMenu');
    expect(step.nextOpen).toEqual(makeEscState({ text: true }));
    expect(resolvePdfEscLayer(step.nextOpen, openedAt)).toBe('text');
  });

  it('ignores IME composition and already-consumed Escape events', () => {
    expect(shouldHandlePdfEscape({ key: 'Escape' })).toBe(true);
    expect(shouldHandlePdfEscape({ key: 'Escape', defaultPrevented: true })).toBe(false);
    expect(shouldHandlePdfEscape({ key: 'Escape', isComposing: true })).toBe(false);
    expect(shouldHandlePdfEscape({ key: 'Escape', keyCode: 229 })).toBe(false);
    expect(shouldHandlePdfEscape({ key: 'Escape' }, true)).toBe(false);
    expect(shouldHandlePdfEscape({ key: 'Enter' })).toBe(false);
  });

  it('suspends global page-turn shortcuts while the delete confirmation is open', () => {
    expect(isPdfPagingSuspended({ deleteConfirm: true, moreMenu: false, text: false })).toBe(true);
    expect(isPdfPagingSuspended({ deleteConfirm: false, moreMenu: true, text: false })).toBe(true);
    expect(isPdfPagingSuspended({ deleteConfirm: false, moreMenu: false, text: true })).toBe(true);
    expect(isPdfPagingSuspended({ deleteConfirm: false, moreMenu: false, text: false })).toBe(
      false
    );
  });

  it('wires single-layer closing, menu focus restore, IME guards and paging pause', () => {
    expect(PDF_SOURCE).toContain('closePdfEscLayer(openLayers, escLayerSequenceRef.current)');
    expect(PDF_SOURCE).toContain('shouldHandlePdfEscape(event, pdfComposingRef.current)');
    expect(PDF_SOURCE).toContain('moreTriggerRef.current?.focus()');
    expect(PDF_SOURCE).toContain('isPdfPagingSuspended({');
    expect(PDF_SOURCE).toContain("window.addEventListener('compositionstart'");
    expect(PDF_SOURCE).toContain('event.stopPropagation()');

    const start = PDF_SOURCE.indexOf('const { layer } = closePdfEscLayer');
    const end = PDF_SOURCE.indexOf(
      '}, [showText, kbdCropOpen, moreMenuOpen, pendingDelete, cancelPendingDelete]);',
      start
    );
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = PDF_SOURCE.slice(start, end);
    // Only the single resolved layer is closed per Escape press.
    expect(block.match(/setMoreMenuOpen\(false\)/g) ?? []).toHaveLength(1);
    expect(block.match(/setShowText\(false\)/g) ?? []).toHaveLength(1);
    expect(block.match(/setKbdCropOpen\(false\)/g) ?? []).toHaveLength(1);
    expect(block).toContain('cancelPendingDelete()');
  });
});

/* -------------------------------------------------------------------------- */
/* C10 — PDF excerpt thumbnails are lazy, async and size-reserved             */
/* -------------------------------------------------------------------------- */

describe('C10 — PDF excerpt list images lazy-load without layout jump', () => {
  it('marks every excerpt image lazy/async with reserved dimensions', () => {
    expect(PDF_SOURCE).toMatch(
      /<img[\s\S]{0,200}?loading="lazy"[\s\S]{0,120}?decoding="async"[\s\S]{0,160}?width=\{320\}[\s\S]{0,80}?height=\{180\}/
    );
    expect(PDF_SOURCE).toContain('alt={`P.${item.page} 摘录`}');
    expect(PDF_CSS).toMatch(
      /\.pdf-module \.excerpt-card \.thumb-button\s*\{[^}]*aspect-ratio:\s*16 \/ 9/
    );
    expect(PDF_CSS).toMatch(
      /\.pdf-module \.excerpt-card \.thumb-button img\s*\{[^}]*aspect-ratio:\s*16 \/ 9/
    );
  });
});

/* -------------------------------------------------------------------------- */
/* B08 — Weak diagnosis drawer keyboard focus loop                            */
/* -------------------------------------------------------------------------- */

describe('B08 — weak diagnosis drawer closes with Esc and restores trigger focus', () => {
  it('registers the drawer on the top-modal stack with close-button focus and trigger restore', () => {
    expect(BANK_SOURCE).toContain('registerTopModal({');
    expect(BANK_SOURCE).toContain("id: 'pv3-weak-diagnosis'");
    expect(BANK_SOURCE).toContain('container: drawerRef.current');
    expect(BANK_SOURCE).toContain('layer: overlayRef.current');
    expect(BANK_SOURCE).toContain('initialFocus: closeButtonRef.current');
    expect(BANK_SOURCE).toContain('trigger: triggerRefRef.current?.current ?? null');
    expect(BANK_SOURCE).toContain('ref={closeButtonRef}');
    expect(BANK_SOURCE).toContain('data-testid="pv3-weak-diagnosis-close"');
    expect(BANK_SOURCE).toContain('const diagnosisTriggerRef = useRef<HTMLButtonElement>(null)');
    expect(BANK_SOURCE).toContain('triggerRef={diagnosisTriggerRef}');
    expect(BANK_SOURCE).toContain('aria-haspopup="dialog"');
  });

  it('keeps Tab inside the drawer and returns focus to the trigger after Esc', async () => {
    const doc = new FakeDocument();
    const win = new FakeWindow();
    const trigger = doc.createElement('diagnosis-trigger', 'button');
    const close = doc.createElement('close', 'button');
    const cancel = doc.createElement('cancel', 'button');
    const drawer = doc.createDialog('weak-diagnosis');
    drawer.focusables = [close, cancel];
    doc.activeElement = trigger;
    const onClose = vi.fn();

    const unregister = registerTopModal({
      id: 'pv3-weak-diagnosis',
      container: toElement(drawer),
      initialFocus: toElement(close),
      trigger: toElement(trigger),
      onClose,
      doc: toDocument(doc),
      win: toWindow(win)
    });

    expect(doc.activeElement).toBe(close);

    cancel.focus();
    const tabForward = new FakeKeyEvent({ key: 'Tab' });
    win.emit('keydown', tabForward);
    expect(doc.activeElement).toBe(close);
    expect(tabForward.defaultPrevented).toBe(true);

    const tabBackward = new FakeKeyEvent({ key: 'Tab', shiftKey: true });
    win.emit('keydown', tabBackward);
    expect(doc.activeElement).toBe(cancel);
    expect(tabBackward.defaultPrevented).toBe(true);

    const escape = new FakeKeyEvent({ key: 'Escape' });
    win.emit('keydown', escape);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(escape.defaultPrevented).toBe(true);
    expect(escape.immediateStopped).toBe(true);

    unregister();
    flushPendingTopModalRestore();
    await Promise.resolve();
    expect(doc.activeElement).toBe(trigger);
  });
});

/* -------------------------------------------------------------------------- */
/* C08 — Bank search debounce + local issue resolution                        */
/* -------------------------------------------------------------------------- */

describe('C08 — bank search debounce and Enter immediate query', () => {
  it('commits only the latest query after the 180ms debounce', () => {
    vi.useFakeTimers();
    const commits: string[] = [];
    const debouncer = new BankSearchDebouncer(BANK_SEARCH_DEBOUNCE_MS, (query) =>
      commits.push(query)
    );
    expect(BANK_SEARCH_DEBOUNCE_MS).toBe(180);
    debouncer.schedule('T');
    vi.advanceTimersByTime(100);
    debouncer.schedule('TC');
    vi.advanceTimersByTime(100);
    debouncer.schedule('TCP');
    expect(commits).toEqual([]);
    vi.advanceTimersByTime(179);
    expect(commits).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(commits).toEqual(['TCP']);
  });

  it('flushes immediately on Enter and drops the pending debounce', () => {
    vi.useFakeTimers();
    const commits: string[] = [];
    const debouncer = new BankSearchDebouncer(BANK_SEARCH_DEBOUNCE_MS, (query) =>
      commits.push(query)
    );
    debouncer.schedule('TCP');
    debouncer.flush('TCP');
    expect(commits).toEqual(['TCP']);
    vi.advanceTimersByTime(500);
    expect(commits).toEqual(['TCP']);
  });

  it('cancels pending commits (IME composition / clear / unmount)', () => {
    vi.useFakeTimers();
    const commits: string[] = [];
    const debouncer = new BankSearchDebouncer(BANK_SEARCH_DEBOUNCE_MS, (query) =>
      commits.push(query)
    );
    debouncer.schedule('tcp');
    debouncer.cancel();
    vi.advanceTimersByTime(500);
    expect(commits).toEqual([]);
  });

  it('treats Enter as immediate only outside IME composition and without modifiers', () => {
    expect(resolveBankSearchKeyIntent({ key: 'Enter' })).toBe('immediate');
    expect(resolveBankSearchKeyIntent({ key: 'Enter', isComposing: true })).toBe('ignore');
    expect(resolveBankSearchKeyIntent({ key: 'Enter', keyCode: 229 })).toBe('ignore');
    expect(resolveBankSearchKeyIntent({ key: 'Enter', nativeEvent: { isComposing: true } })).toBe(
      'ignore'
    );
    expect(resolveBankSearchKeyIntent({ key: 'Enter' }, true)).toBe('ignore');
    expect(resolveBankSearchKeyIntent({ key: 'Enter', shiftKey: true })).toBe('default');
    expect(resolveBankSearchKeyIntent({ key: 'Enter', metaKey: true })).toBe('default');
    expect(resolveBankSearchKeyIntent({ key: 'a' })).toBe('default');
  });

  it('wires immediate echo, composition-aware debounce and Enter flush into the bank input', () => {
    expect(BANK_SOURCE).toContain('value={searchDraft}');
    expect(BANK_SOURCE).toContain('onCompositionStart={handleSearchCompositionStart}');
    expect(BANK_SOURCE).toContain('onCompositionEnd={handleSearchCompositionEnd}');
    expect(BANK_SOURCE).toContain('onKeyDown={handleSearchKeyDown}');
    expect(BANK_SOURCE).toContain('searchDebouncerRef.current?.schedule(value)');
    expect(BANK_SOURCE).toContain('searchDebouncerRef.current?.flush(value)');
    expect(BANK_SOURCE).toContain('BANK_SEARCH_DEBOUNCE_MS = 180');
    expect(BANK_SOURCE).not.toContain(
      'onChange={(event) => onFilterChange({ q: event.target.value, page: 1 })}'
    );
  });
});

describe('C08 — resolving an issue updates issues and overview locally', () => {
  const overview: PracticeV3Overview = {
    questions: { total: 0, active: 0, archived: 0, due: 0, scheduled: 0, fresh: 0, mastered: 0 },
    gradingQueue: 0,
    issues: { total: 10, pending: 4, answered: 2, resolved: 4 },
    blackboard: {
      activeBatchCount: 0,
      currentBatch: null,
      currentBatchCardCount: 0,
      currentBatchUnresolvedCount: 0
    },
    studies: { studySetCount: 0, tagCount: 0 },
    recent: { attempts: 0, graded: 0, correct: 0, accuracy: null },
    generatedAt: '2026-12-29T00:00:00.000Z'
  };

  it('moves one issue from pending/answered to resolved without touching other counts', () => {
    expect(applyResolvedIssueToOverview(overview, 'pending')?.issues).toEqual({
      total: 10,
      pending: 3,
      answered: 2,
      resolved: 5
    });
    expect(applyResolvedIssueToOverview(overview, 'answered')?.issues).toEqual({
      total: 10,
      pending: 4,
      answered: 1,
      resolved: 5
    });
    expect(applyResolvedIssueToOverview(overview, 'resolved')).toBe(overview);
    expect(applyResolvedIssueToOverview(null, 'pending')).toBeNull();
  });

  it('stops pulling all seven shared groups on resolve and refreshes analytics on demand', () => {
    const start = ROOT_SOURCE.indexOf('const resolveIssue = useCallback(');
    const end = ROOT_SOURCE.indexOf('const pinIssue = useCallback(', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = ROOT_SOURCE.slice(start, end);
    expect(block).toContain(
      'setOverview((previous) => applyResolvedIssueToOverview(previous, target.status))'
    );
    expect(block.match(/void refreshShared\(\)/g) ?? []).toHaveLength(1);
    expect(ROOT_SOURCE).toContain('const refreshAnalytics = useCallback(');
    expect(ROOT_SOURCE).toContain('onDiagnosisOpen={() => void refreshAnalytics()}');
  });
});

/* -------------------------------------------------------------------------- */
/* C03 — Markdown heading extraction cache                                    */
/* -------------------------------------------------------------------------- */

describe('C03 — Markdown heading extraction caches per (markdown, prefix)', () => {
  const headingsMarkdown = Array.from({ length: 40 }, (_, index) => `## 标题 ${index + 1}`).join(
    '\n'
  );

  it('parses a 40-heading document once across 40 extract calls', () => {
    resetMarkdownHeadingCache();
    const first = extractMarkdownHeadings(headingsMarkdown, 'v-');
    for (let index = 0; index < 39; index += 1) {
      expect(extractMarkdownHeadings(headingsMarkdown, 'v-')).toBe(first);
    }
    expect(first).toHaveLength(40);
    expect(getMarkdownHeadingCacheStats()).toMatchObject({
      parses: 1,
      hits: 39,
      misses: 1,
      size: 1
    });
  });

  it('keeps duplicate heading suffixes stable and separates cache entries by prefix', () => {
    resetMarkdownHeadingCache();
    const markdown = '# Same\n## Same\n### Same\n';
    expect(extractMarkdownHeadings(markdown, 'a-').map((heading) => heading.id)).toEqual([
      'a-same',
      'a-same-2',
      'a-same-3'
    ]);
    expect(extractMarkdownHeadings(markdown, 'b-').map((heading) => heading.id)).toEqual([
      'b-same',
      'b-same-2',
      'b-same-3'
    ]);
    expect(getMarkdownHeadingCacheStats().parses).toBe(2);
  });

  it('renders heading ids from the cached line map without re-parsing per heading', () => {
    resetMarkdownHeadingCache();
    const tree = renderPaperMarkdown(headingsMarkdown, { headingIdPrefix: 'v-' });
    expect(getMarkdownHeadingCacheStats()).toMatchObject({ parses: 1, hits: 0, size: 1 });
    const html = renderToStaticMarkup(createElement(Fragment, null, tree));
    expect(html).toContain('id="v-标题-40"');

    renderPaperMarkdown(headingsMarkdown, { headingIdPrefix: 'v-' });
    expect(getMarkdownHeadingCacheStats()).toMatchObject({ parses: 1, hits: 1, size: 1 });
  });

  it('evicts the least recently used document beyond the 16-entry limit', () => {
    resetMarkdownHeadingCache();
    for (let index = 0; index < MARKDOWN_HEADING_CACHE_LIMIT; index += 1) {
      extractMarkdownHeadings(`# Doc ${index}`, 'v-');
    }
    expect(getMarkdownHeadingCacheStats()).toMatchObject({ parses: 16, size: 16 });

    // Touch doc 0 so doc 1 becomes the oldest entry.
    extractMarkdownHeadings('# Doc 0', 'v-');
    expect(getMarkdownHeadingCacheStats().hits).toBe(1);
    extractMarkdownHeadings('# Doc 16', 'v-');
    expect(getMarkdownHeadingCacheStats()).toMatchObject({ parses: 17, size: 16 });

    extractMarkdownHeadings('# Doc 0', 'v-');
    expect(getMarkdownHeadingCacheStats().hits).toBe(2);
    extractMarkdownHeadings('# Doc 1', 'v-');
    expect(getMarkdownHeadingCacheStats().parses).toBe(18);
  });
});

/* -------------------------------------------------------------------------- */
/* C07 — WindowManager bounds/visibility dedupe                               */
/* -------------------------------------------------------------------------- */

function makeSpyView(): {
  view: ViewLike;
  setBounds: ReturnType<typeof vi.fn>;
  setVisible: ReturnType<typeof vi.fn>;
} {
  const setBounds = vi.fn();
  const setVisible = vi.fn();
  return { view: { setBounds, setVisible }, setBounds, setVisible };
}

function makeWindow(): WindowLike {
  return {
    getContentBounds: () => ({ width: 1200, height: 800 }),
    isDestroyed: () => false
  };
}

describe('C07 — WindowManager skips duplicate native bounds and visibility calls', () => {
  it('skips repeated identical bounds/visibility reports from rAF, ResizeObserver and resize', () => {
    const course = makeSpyView();
    const selector = makeSpyView();
    const manager = new WindowManager({
      window: makeWindow(),
      courseView: course.view,
      selectorView: selector.view,
      topbarHeight: 48,
      courseRatio: 0.56
    });
    // Constructor applies the hidden fallback exactly once.
    expect(course.setBounds).toHaveBeenCalledTimes(1);
    expect(course.setVisible).toHaveBeenCalledTimes(1);
    expect(selector.setBounds).toHaveBeenCalledTimes(1);
    expect(selector.setVisible).toHaveBeenCalledTimes(1);

    const bounds = { x: 80, y: 100, width: 500, height: 300, visible: true };
    manager.setCourseBounds(bounds);
    expect(course.setBounds).toHaveBeenCalledTimes(2);
    expect(course.setBounds).toHaveBeenLastCalledWith({ x: 80, y: 100, width: 500, height: 300 });
    expect(course.setVisible).toHaveBeenCalledTimes(2);
    expect(selector.setBounds).toHaveBeenCalledTimes(2);
    expect(selector.setVisible).toHaveBeenCalledTimes(1);

    manager.setCourseBounds({ ...bounds });
    manager.layout();
    manager.layout();
    expect(course.setBounds).toHaveBeenCalledTimes(2);
    expect(course.setVisible).toHaveBeenCalledTimes(2);
    expect(selector.setBounds).toHaveBeenCalledTimes(2);
    expect(selector.setVisible).toHaveBeenCalledTimes(1);
  });

  it('delivers a hide immediately even when the rect is unchanged, then dedupes', () => {
    const course = makeSpyView();
    const manager = new WindowManager({
      window: makeWindow(),
      courseView: course.view,
      selectorView: makeSpyView().view
    });
    manager.setCourseBounds({ x: 20, y: 40, width: 400, height: 300, visible: true });
    const boundsCalls = course.setBounds.mock.calls.length;
    const visibleCalls = course.setVisible.mock.calls.length;

    manager.setCourseBounds({ x: 20, y: 40, width: 400, height: 300, visible: false });
    expect(course.setBounds.mock.calls.length).toBe(boundsCalls);
    expect(course.setVisible.mock.calls.length).toBe(visibleCalls + 1);
    expect(course.setVisible).toHaveBeenLastCalledWith(false);

    manager.setCourseBounds({ x: 20, y: 40, width: 400, height: 300, visible: false });
    expect(course.setBounds.mock.calls.length).toBe(boundsCalls);
    expect(course.setVisible.mock.calls.length).toBe(visibleCalls + 1);
  });

  it('dedupes selector visibility per view and still forwards real rect changes', () => {
    const course = makeSpyView();
    const selector = makeSpyView();
    const manager = new WindowManager({
      window: makeWindow(),
      courseView: course.view,
      selectorView: selector.view
    });
    manager.setCourseBounds({ x: 20, y: 40, width: 400, height: 300, visible: true });
    const selectorVisibleCalls = selector.setVisible.mock.calls.length;
    const courseVisibleCalls = course.setVisible.mock.calls.length;

    manager.setSelectionActive(true);
    expect(selector.setVisible).toHaveBeenCalledTimes(selectorVisibleCalls + 1);
    expect(selector.setVisible).toHaveBeenLastCalledWith(true);
    expect(course.setVisible).toHaveBeenCalledTimes(courseVisibleCalls);

    manager.setSelectionActive(true);
    expect(selector.setVisible).toHaveBeenCalledTimes(selectorVisibleCalls + 1);

    manager.setSelectionActive(false);
    expect(selector.setVisible).toHaveBeenLastCalledWith(false);

    manager.setCourseBounds({ x: 20, y: 40, width: 420, height: 300, visible: true });
    expect(course.setBounds).toHaveBeenLastCalledWith({ x: 20, y: 40, width: 420, height: 300 });
    expect(selector.setBounds).toHaveBeenLastCalledWith({
      x: 20,
      y: 40,
      width: 420,
      height: 300
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Minimal fake DOM for topModalStack focus/Esc behaviour                     */
/* -------------------------------------------------------------------------- */

class FakeElement {
  isConnected = true;
  hidden = false;
  disabled = false;
  tabIndex = -1;
  isContentEditable = false;
  ownerDocument: FakeDocument | null = null;
  private attributes = new Map<string, string>();

  constructor(
    readonly label: string,
    readonly tagName = 'div'
  ) {
    if (tagName === 'button' || tagName === 'input') this.tabIndex = 0;
  }

  focus(): void {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  getClientRects(): Array<{ width: number; height: number }> {
    return this.isConnected && !this.hidden ? [{ width: 10, height: 10 }] : [];
  }
}

class FakeDialog extends FakeElement {
  focusables: FakeElement[] = [];

  constructor(label: string) {
    super(label, 'div');
    this.tabIndex = -1;
  }

  querySelectorAll(): FakeElement[] {
    return this.focusables;
  }

  contains(node: unknown): boolean {
    return node === this || this.focusables.includes(node as FakeElement);
  }
}

class FakeDocument {
  activeElement: FakeElement | null;
  body: FakeElement;
  documentElement: FakeElement;
  main: FakeElement;
  defaultView = null;

  constructor() {
    this.body = this.createElement('body', 'body');
    this.documentElement = this.createElement('html', 'html');
    this.main = this.createElement('main', 'main');
    this.activeElement = this.body;
  }

  createElement(label: string, tagName = 'div'): FakeElement {
    const element = new FakeElement(label, tagName);
    element.ownerDocument = this;
    return element;
  }

  createDialog(label: string): FakeDialog {
    const dialog = new FakeDialog(label);
    dialog.ownerDocument = this;
    return dialog;
  }

  contains(node: unknown): boolean {
    if (!node || typeof node !== 'object') return false;
    return (node as FakeElement).isConnected !== false;
  }

  querySelector(): FakeElement | null {
    return null;
  }

  querySelectorAll(): FakeElement[] {
    return [];
  }
}

class FakeWindow {
  private listeners = new Map<string, Array<(event: unknown) => void>>();

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(): void {
    // Short-lived tests do not need listener cleanup.
  }

  dispatchEvent(): boolean {
    return true;
  }

  emit(type: string, event: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
      if (
        event &&
        typeof event === 'object' &&
        (event as { immediateStopped?: boolean }).immediateStopped
      ) {
        break;
      }
    }
  }
}

class FakeKeyEvent implements TopModalKeyEventLike {
  key = '';
  shiftKey = false;
  isComposing = false;
  keyCode = 0;
  defaultPrevented = false;
  propagationStopped = false;
  immediateStopped = false;

  constructor(overrides: Partial<TopModalKeyEventLike> = {}) {
    Object.assign(this, overrides);
  }

  preventDefault(): void {
    this.defaultPrevented = true;
  }

  stopPropagation(): void {
    this.propagationStopped = true;
  }

  stopImmediatePropagation(): void {
    this.immediateStopped = true;
  }
}

const toElement = (element: FakeElement): HTMLElement => element as unknown as HTMLElement;
const toDocument = (doc: FakeDocument): Document => doc as unknown as Document;
const toWindow = (win: FakeWindow): Window => win as unknown as Window;
