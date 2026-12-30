import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PdfPptModule } from '../../src/renderer/src/modules/PdfPptModule';
import {
  EXCERPTS_WIDTH_DEFAULT,
  EXCERPTS_WIDTH_MAX,
  EXCERPTS_WIDTH_MIN,
  PDF_PANE_WIDTHS_STORAGE_KEY,
  SHELF_WIDTH_DEFAULT,
  SHELF_WIDTH_MAX,
  SHELF_WIDTH_MIN,
  clampExcerptsWidth,
  clampPaneWidth,
  clampShelfWidth,
  clearPendingDelete,
  defaultPaneWidths,
  documentKindLabel,
  filterDocuments,
  isDocDeletePending,
  isExcerptDeletePending,
  isSupportedDocumentPath,
  loadPaneWidths,
  normalizePaneWidths,
  nudgePaneWidth,
  requestDocDelete,
  requestExcerptDelete,
  resetPaneWidth,
  resizePaneTo,
  savePaneWidths
} from '../../src/renderer/src/modules/pdf/pdfWorkspaceState';
import type { PdfPaneWidthStorage } from '../../src/renderer/src/modules/pdf/pdfWorkspaceState';
import type { DocumentRecord } from '../../src/shared/pdfPpt';

const REPO_ROOT = path.resolve(__dirname, '../..');
const MODULE_PATH = path.join(REPO_ROOT, 'src/renderer/src/modules/PdfPptModule.tsx');
const CSS_PATH = path.join(REPO_ROOT, 'src/renderer/src/styles/pdf-reader.css');

const source = fs.readFileSync(MODULE_PATH, 'utf8');
const css = fs.readFileSync(CSS_PATH, 'utf8');

class MemoryStorage implements PdfPaneWidthStorage {
  readonly entries = new Map<string, string>();

  getItem(key: string): string | null {
    return this.entries.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.entries.set(key, value);
  }
}

function makeDoc(
  params: Pick<DocumentRecord, 'id' | 'title' | 'kind'> & Partial<DocumentRecord>
): DocumentRecord {
  return {
    subject: '',
    filePath: `/tmp/${params.id}.${params.kind}`,
    convertedPdfPath: null,
    pageCount: 12,
    lastPage: 1,
    excerptCount: 0,
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:00.000Z',
    ...params
  };
}

describe('pdfWorkspaceState — pane width clamp and persistence', () => {
  it('clamps shelf width into 180–360 and excerpts width into 220–420', () => {
    expect(SHELF_WIDTH_DEFAULT).toBe(240);
    expect(EXCERPTS_WIDTH_DEFAULT).toBe(296);
    expect(clampShelfWidth(100)).toBe(SHELF_WIDTH_MIN);
    expect(clampShelfWidth(999)).toBe(SHELF_WIDTH_MAX);
    expect(clampShelfWidth(301.6)).toBe(302);
    expect(clampShelfWidth(Number.NaN)).toBe(SHELF_WIDTH_DEFAULT);
    expect(clampExcerptsWidth(50)).toBe(EXCERPTS_WIDTH_MIN);
    expect(clampExcerptsWidth(900)).toBe(EXCERPTS_WIDTH_MAX);
    expect(clampExcerptsWidth(Number.POSITIVE_INFINITY)).toBe(EXCERPTS_WIDTH_DEFAULT);
    expect(clampPaneWidth('shelf', 150)).toBe(SHELF_WIDTH_MIN);
    expect(clampPaneWidth('excerpts', 500)).toBe(EXCERPTS_WIDTH_MAX);
    expect(defaultPaneWidths()).toEqual({
      shelfWidth: SHELF_WIDTH_DEFAULT,
      excerptsWidth: EXCERPTS_WIDTH_DEFAULT
    });
  });

  it('normalizes untrusted pane width input field by field', () => {
    expect(normalizePaneWidths(null)).toEqual(defaultPaneWidths());
    expect(normalizePaneWidths('bad')).toEqual(defaultPaneWidths());
    expect(normalizePaneWidths({ shelfWidth: '300', excerptsWidth: '400' })).toEqual({
      shelfWidth: 300,
      excerptsWidth: 400
    });
    expect(normalizePaneWidths({ shelfWidth: 9999, excerptsWidth: -5 })).toEqual({
      shelfWidth: SHELF_WIDTH_MAX,
      excerptsWidth: EXCERPTS_WIDTH_MIN
    });
    expect(normalizePaneWidths({ shelfWidth: Number.NaN, excerptsWidth: 'nope' })).toEqual(
      defaultPaneWidths()
    );
  });

  it('persists to localStorage and reads back clamped', () => {
    const storage = new MemoryStorage();
    savePaneWidths({ shelfWidth: 280, excerptsWidth: 340 }, storage);
    const raw = storage.getItem(PDF_PANE_WIDTHS_STORAGE_KEY);
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw ?? '{}')).toEqual({ shelfWidth: 280, excerptsWidth: 340 });
    expect(loadPaneWidths(storage)).toEqual({ shelfWidth: 280, excerptsWidth: 340 });

    storage.setItem(
      PDF_PANE_WIDTHS_STORAGE_KEY,
      JSON.stringify({ shelfWidth: 999, excerptsWidth: 1 })
    );
    expect(loadPaneWidths(storage)).toEqual({
      shelfWidth: SHELF_WIDTH_MAX,
      excerptsWidth: EXCERPTS_WIDTH_MIN
    });
  });

  it('degrades to defaults for missing, corrupt, or throwing localStorage', () => {
    const storage = new MemoryStorage();
    expect(loadPaneWidths(storage)).toEqual(defaultPaneWidths());

    storage.setItem(PDF_PANE_WIDTHS_STORAGE_KEY, '{broken-json');
    expect(loadPaneWidths(storage)).toEqual(defaultPaneWidths());

    storage.setItem(PDF_PANE_WIDTHS_STORAGE_KEY, JSON.stringify({ shelfWidth: 'oops' }));
    expect(loadPaneWidths(storage)).toEqual(defaultPaneWidths());

    const throwingStorage: PdfPaneWidthStorage = {
      getItem: () => {
        throw new Error('storage denied');
      },
      setItem: () => {
        throw new Error('quota exceeded');
      }
    };
    expect(loadPaneWidths(throwingStorage)).toEqual(defaultPaneWidths());
    expect(() =>
      savePaneWidths({ shelfWidth: 250, excerptsWidth: 300 }, throwingStorage)
    ).not.toThrow();
    expect(loadPaneWidths(null)).toEqual(defaultPaneWidths());
  });

  it('computes drag, keyboard nudge, and double-click reset widths', () => {
    expect(resizePaneTo({ shelfWidth: 240, excerptsWidth: 296 }, 'shelf', 999)).toEqual({
      shelfWidth: SHELF_WIDTH_MAX,
      excerptsWidth: 296
    });
    expect(nudgePaneWidth({ shelfWidth: 240, excerptsWidth: 296 }, 'excerpts', 20)).toEqual({
      shelfWidth: 240,
      excerptsWidth: 316
    });
    expect(nudgePaneWidth({ shelfWidth: 190, excerptsWidth: 296 }, 'shelf', -50)).toEqual({
      shelfWidth: SHELF_WIDTH_MIN,
      excerptsWidth: 296
    });
    expect(resetPaneWidth({ shelfWidth: 300, excerptsWidth: 380 }, 'shelf')).toEqual({
      shelfWidth: SHELF_WIDTH_DEFAULT,
      excerptsWidth: 380
    });
    expect(resetPaneWidth({ shelfWidth: 300, excerptsWidth: 380 }, 'excerpts')).toEqual({
      shelfWidth: 300,
      excerptsWidth: EXCERPTS_WIDTH_DEFAULT
    });
  });
});

describe('pdfWorkspaceState — document filter, format labels, drag validation, confirm state', () => {
  const docs = [
    makeDoc({ id: 'doc-pdf', title: '线性代数精讲', kind: 'pdf' }),
    makeDoc({ id: 'doc-pptx', title: '操作系统导论', kind: 'pptx' }),
    makeDoc({ id: 'doc-ppt', title: '编译原理概览', kind: 'ppt' })
  ];

  it('filters documents by title and format, case-insensitively', () => {
    expect(filterDocuments(docs, '').map((doc) => doc.id)).toEqual([
      'doc-pdf',
      'doc-pptx',
      'doc-ppt'
    ]);
    expect(filterDocuments(docs, '   ').map((doc) => doc.id)).toEqual([
      'doc-pdf',
      'doc-pptx',
      'doc-ppt'
    ]);
    expect(filterDocuments(docs, '线性代数').map((doc) => doc.id)).toEqual(['doc-pdf']);
    expect(filterDocuments(docs, 'PDF').map((doc) => doc.id)).toEqual(['doc-pdf']);
    expect(filterDocuments(docs, 'ppt').map((doc) => doc.id)).toEqual(['doc-pptx', 'doc-ppt']);
    expect(filterDocuments(docs, 'PPTX').map((doc) => doc.id)).toEqual(['doc-pptx']);
    expect(filterDocuments(docs, '.pptx').map((doc) => doc.id)).toEqual(['doc-pptx']);
    expect(filterDocuments(docs, '不存在')).toEqual([]);
  });

  it('formats document badges and validates supported drop extensions', () => {
    expect(documentKindLabel('pdf')).toBe('PDF');
    expect(documentKindLabel('ppt')).toBe('PPT');
    expect(documentKindLabel('pptx')).toBe('PPTX');
    expect(isSupportedDocumentPath('/Users/me/notes.PDF')).toBe(true);
    expect(isSupportedDocumentPath('/Users/me/deck.ppt')).toBe(true);
    expect(isSupportedDocumentPath('/Users/me/deck.pptx')).toBe(true);
    expect(isSupportedDocumentPath('/Users/me/notes.docx')).toBe(false);
    expect(isSupportedDocumentPath('   ')).toBe(false);
  });

  it('tracks inline delete confirmation per document / excerpt target', () => {
    let state = requestDocDelete(null, 'doc-a');
    expect(isDocDeletePending(state, 'doc-a')).toBe(true);
    expect(isExcerptDeletePending(state, 'doc-a')).toBe(false);

    state = requestDocDelete(state, 'doc-a');
    expect(state).toBeNull();

    state = requestExcerptDelete(null, 'excerpt-1');
    expect(isExcerptDeletePending(state, 'excerpt-1')).toBe(true);
    expect(isDocDeletePending(state, 'doc-a')).toBe(false);

    state = requestDocDelete(state, 'doc-b');
    expect(isDocDeletePending(state, 'doc-b')).toBe(true);
    expect(isExcerptDeletePending(state, 'excerpt-1')).toBe(false);

    expect(clearPendingDelete()).toBeNull();
  });
});

describe('PdfPptModule — Phase 4 two-state document workspace', () => {
  it('removes 408 / 高数 and narrow classroom wording', () => {
    expect(source).not.toContain('408');
    expect(source).not.toContain('高数');
    expect(source).not.toContain('学科归类');
    expect(source).not.toContain('subjectDraft');
    expect(source).not.toContain('讲义');
    expect(source).not.toContain('课件');
    expect(source).not.toMatch(/importDocument\(\s*\{[^}]*subject/);
    expect(source).toContain('importDocument({ filePath })');
  });

  it('renders a centered launch card instead of an empty three-column shell', () => {
    const html = renderToStaticMarkup(
      createElement(PdfPptModule, {
        surfaceMode: 'focused',
        onToast: () => undefined
      })
    );
    expect(html).toContain('data-testid="pdf-module"');
    expect(html).toContain('打开或拖入 PDF / PPT 开始精读与摘录');
    expect(html).toContain(
      '支持拖拽框选图表、公式或重点段落，按页码锚点保存摘录，随时送入待蒸馏或沉淀进笔记。'
    );
    expect(html).toContain('选择本机 PDF / PPT 文件');
    expect(html).toContain('data-testid="pdf-import-btn"');
    expect(html).not.toContain('pdf-layout');
    expect(html).not.toContain('pdf-shelf');
    expect(html).not.toContain('pdf-excerpts');
    expect(html).not.toContain('转错题');
  });

  it('implements the document library launcher with search, drop import and path fallback', () => {
    expect(source).toContain('文档库');
    expect(source).toContain('filterDocuments');
    expect(source).toContain('isSupportedDocumentPath');
    expect(source).toContain('onDragEnter');
    expect(source).toContain('onDragOver');
    expect(source).toContain('onDragLeave');
    expect(source).toContain('onDrop');
    expect(source).toContain('(file as File & { path?: string }).path');
    expect(source).toContain('选择本机 PDF / PPT 文件');
    expect(source).toContain('placeholder="按标题或格式筛选（PDF / PPTX）"');
    expect(source).toContain('pdf-library-dropzone');
    expect(source).toContain('pdf-doc-grid');
    expect(source).toContain('pdf-doc-card-delete');
  });

  it('anchors the left pane toggle far left (controls shelf) and right pane toggle far right (controls excerpts)', () => {
    const leftStart = source.indexOf('className="pdf-toolbar-left"');
    const centerStart = source.indexOf('className="pdf-toolbar-center"');
    const rightStart = source.indexOf('className="pdf-toolbar-right"');
    const layoutStart = source.indexOf('className={layoutClass}');
    expect(leftStart).toBeGreaterThan(-1);
    expect(centerStart).toBeGreaterThan(leftStart);
    expect(rightStart).toBeGreaterThan(centerStart);
    expect(layoutStart).toBeGreaterThan(rightStart);

    const leftBlock = source.slice(leftStart, centerStart);
    const centerBlock = source.slice(centerStart, rightStart);
    const rightBlock = source.slice(rightStart, layoutStart);

    expect(leftBlock).toContain('data-testid="pdf-toggle-shelf"');
    expect(leftBlock).toContain('setShowShelf');
    expect(leftBlock).toContain('左侧文档列表 (');
    expect(leftBlock).not.toContain('setShowExcerpts');
    expect(leftBlock.indexOf('data-testid="pdf-toggle-shelf"')).toBeLessThan(
      leftBlock.indexOf('pdf-library-back')
    );
    expect(leftBlock).toContain('title={activeDoc.title}');

    expect(centerBlock).toContain('data-testid="pdf-zoom-controls"');
    expect(centerBlock).toContain('page-counter');
    expect(centerBlock).toContain('适宽');
    expect(centerBlock).toContain('适页');

    expect(rightBlock).toContain('data-testid="pdf-toggle-excerpts"');
    expect(rightBlock).toContain('setShowExcerpts');
    expect(rightBlock).toContain('右侧摘录栏 (');
    expect(rightBlock).not.toContain('setShowShelf');
    expect(rightBlock).toContain('pdf-pane-count');
    expect(rightBlock.indexOf('data-testid="pdf-toggle-excerpts"')).toBeGreaterThan(
      rightBlock.indexOf('pdf-more-wrap')
    );
    expect(rightBlock).toContain('框选摘录');
    expect(rightBlock).toContain('退出框选');
    expect(rightBlock).toContain('键盘框选');
    expect(rightBlock).toContain('提交到待蒸馏');
    expect(rightBlock).toContain('暂无摘录，先框选并保存至少 1 条摘录');
  });

  it('wires two draggable pane separators with pointer, double-click and keyboard resizing', () => {
    expect(source).toContain('role="separator"');
    expect(source).toContain('aria-orientation="vertical"');
    expect(source).toContain('tabIndex={0}');
    expect(source).toContain('data-testid="pdf-shelf-resizer"');
    expect(source).toContain('data-testid="pdf-excerpts-resizer"');
    expect(source).toContain('onPointerDown');
    expect(source).toContain('onDoubleClick');
    expect(source).toContain('onKeyDown');
    expect(source).toContain('clampShelfWidth');
    expect(source).toContain('clampExcerptsWidth');
    expect(source).toContain('loadPaneWidths');
    expect(source).toContain('savePaneWidths');
    expect(source).toContain("event.key === '['");
    expect(source).toContain("event.key === ']'");
    expect(source).toContain('isContentEditable');
  });

  it('requires inline two-step confirmation for deleting documents and excerpts', () => {
    expect(source).not.toMatch(/window\.confirm\s*\(/);
    expect(source).toContain('requestDocDelete');
    expect(source).toContain('requestExcerptDelete');
    expect(source).toContain('isDocDeletePending');
    expect(source).toContain('isExcerptDeletePending');
    expect(source).toContain('describePdfDeleteConfirm');
    expect(source).toContain('confirm={deleteConfirmCopy}');
    expect(source).toContain('data-testid="pdf-confirm-remove"');
    expect(source).toContain('data-testid="pdf-confirm-cancel"');
    expect(source.match(/data-testid="pdf-inline-confirm"/g)?.length ?? 0).toBeGreaterThanOrEqual(
      1
    );
  });

  it('hides the wrong-question action when onCreateQuestionFromExcerpt is not passed', () => {
    expect(source).toMatch(
      /onCreateQuestionFromExcerpt \? \(\s*<StableActionButton[\s\S]{0,360}?idleLabel="转错题"/
    );
    const html = renderToStaticMarkup(
      createElement(PdfPptModule, {
        surfaceMode: 'docked',
        onToast: () => undefined
      })
    );
    expect(html).not.toContain('转错题');
  });

  it('keeps external zoom/open hooks, shortcuts, drawer, preview banner and race guards', () => {
    expect(source).toContain('zoomCommand');
    expect(source).toContain('openDocRequest');
    expect(source).toContain('promoteToDistillTask');
    expect(source).toContain('excerptsReqSeqByDocRef');
    expect(source).toContain('draftRevRef');
    expect(source).toContain('data-testid="pdf-preview-only"');
    expect(source).toContain('pdf-preview-only-banner sa-floating-notice');
    expect(source).toContain('sa-side-panel pdf-text-drawer');
    expect(source).toContain('pdf-excerpt-composer sa-floating-composer');
    expect(source).toContain('pdf-kbd-bbox-bar sa-floating-bar');
    expect(source).toContain("event.key === 'ArrowLeft'");
    expect(source).toContain("event.key === 'PageUp'");
    expect(source).toContain("event.key === 'ArrowRight'");
    expect(source).toContain("event.key === 'PageDown'");
    expect(source).toContain("'Escape'");
    expect(source).toContain('event.ctrlKey');
    expect(source).toContain('event.metaKey');
    expect(source).toContain("addEventListener('wheel', onWheel, { passive: false })");
    expect(source).toContain('event.deltaY < 0 ? 0.1 : -0.1');
  });

  it('ships a scoped pdf-reader.css with Paper geometry and legacy-override specificity', () => {
    expect(source).toContain("import '../styles/pdf-reader.css'");
    expect(css).toContain('.pdf-module .pdf-layout');
    expect(css).toContain('grid-template-columns: none;');
    expect(css).toContain('display: flex;');
    expect(css).toContain('cursor: col-resize;');
    expect(css).toContain('width: 10px;');
    expect(css).toContain('width: 2px;');
    expect(css).toContain('scrollbar-gutter: stable;');
    expect(css).toContain('var(--color-surface-subtle)');
    expect(css).toContain('--pdf-radius-xl: 12px');
    expect(css).toContain('--pdf-radius-lg: 10px');
    expect(css).toContain('--pdf-radius-md: 8px');
    expect(css).toContain('--pdf-radius-sm: 6px');
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });
});
