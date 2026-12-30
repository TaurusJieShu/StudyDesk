import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AnnotationStore } from '../../src/core/annotationStore';
import type { PluginKernelContext, TranscriberLike } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import { createZip } from '../../src/entities/vpm/zip';
import {
  createPdfPptPlugin,
  PDF_PPT_IPC_CHANNELS,
  type PdfPptPlugin
} from '../../src/plugins/pdf-ppt';
import { writeFileAtomic } from '../../src/plugins/pdf-ppt/crop';
import {
  DocumentRenderer,
  documentVersionFor,
  fileFingerprint
} from '../../src/plugins/pdf-ppt/renderer';
import type { PdfPptStore } from '../../src/plugins/pdf-ppt/store';
import { PracticeV3Service } from '../../src/plugins/practice/v3/service';
import { pdfInstallHint } from '../../src/plugins/pdf-ppt/renderer';
import { TRUSTED_IPC_POLICIES } from '../../src/main/trustedIpc';
import { IPC } from '../../src/shared/ipc';
import type { DocumentRecord } from '../../src/shared/pdfPpt';
import {
  PdfDraftStore,
  anchoredScrollAfterZoom,
  canStartPdfCrop,
  consumeNonceOnce,
  describePdfDeleteConfirm,
  excerptReceiptMatches,
  isPdfTextDrawerVisible,
  normalizeCropPoint,
  pdfDraftKey
} from '../../src/renderer/src/modules/pdf/pdfWorkspaceState';

const DAY = '2026-12-30';
let tmpRoot = '';

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-pdf-polish-'));
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function makePng(width = 1200, height = 1600): Buffer {
  const png = new PNG({ width, height });
  // Four-corner markers make crop alignment failures visible when decoded.
  const colors: Array<[number, number, number]> = [
    [230, 60, 60],
    [60, 160, 90],
    [60, 110, 220],
    [220, 170, 40]
  ];
  const positions = [
    [0, 0],
    [width - 4, 0],
    [0, height - 4],
    [width - 4, height - 4]
  ];
  positions.forEach(([left, top], index) => {
    const color = colors[index]!;
    for (let y = top; y < top + 4; y += 1) {
      for (let x = left; x < left + 4; x += 1) {
        const offset = (y * width + x) * 4;
        png.data[offset] = color[0];
        png.data[offset + 1] = color[1];
        png.data[offset + 2] = color[2];
        png.data[offset + 3] = 255;
      }
    }
  });
  return PNG.sync.write(png);
}

interface Fixture {
  root: string;
  vaultRoot: string;
  store: StudyStore;
  tasks: TaskStore;
  annotations: AnnotationStore;
  plugin: PdfPptPlugin;
  practiceV3: PracticeV3Service;
}

function setupFixture(name: string): Fixture {
  const root = path.join(tmpRoot, name);
  const vaultRoot = path.join(root, 'vault');
  fs.mkdirSync(vaultRoot, { recursive: true });
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const routes = new PluginRouteRegistry();
  const transcriber: TranscriberLike = {
    name: 'unit-stub',
    detail: 'unit-stub',
    transcribe: async () => ({ ok: true, segments: [], engine: 'unit-stub', detail: 'unit-stub' })
  };
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot,
    store,
    tasks,
    annotations,
    transcriber,
    events: new EventBus(),
    routes,
    getDay: () => DAY,
    getReceiverUrl: () => 'http://127.0.0.1:47821',
    log: () => undefined,
    safeRun: async (_pluginId, _label, fn) => {
      try {
        return await fn();
      } catch {
        return null;
      }
    }
  };
  const plugin = createPdfPptPlugin();
  plugin.init(ctx);
  const practiceV3 = new PracticeV3Service(store.dbPath, root);
  plugin.service.setPracticeV3Service(practiceV3);
  return { root, vaultRoot, store, tasks, annotations, plugin, practiceV3 };
}

function closeFixture(fixture: Fixture): void {
  fixture.practiceV3.close();
  fixture.plugin.dispose();
  fixture.tasks.close();
  fixture.annotations.close();
  fixture.store.close();
}

function internalState(service: PdfPptPlugin['service']): {
  store: PdfPptStore;
  renderer: DocumentRenderer;
} {
  return (
    service as unknown as {
      state: { store: PdfPptStore; renderer: DocumentRenderer };
    }
  ).state;
}

function insertDoc(
  store: PdfPptStore,
  id: string,
  filePath: string,
  pageCount = 2
): DocumentRecord {
  return store.insertDocument({
    id,
    kind: 'pdf',
    title: `文档 ${id}`,
    subject: '测试',
    filePath,
    convertedPdfPath: null,
    pageCount,
    lastPage: 1,
    sourceFingerprint: fileFingerprint(filePath) ?? `fp-${id}`,
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z'
  });
}

function stubExcerpt(
  store: PdfPptStore,
  docId: string,
  id: string,
  imageRelPath: string,
  page = 1
): void {
  writeFileAtomic(store.resolveAsset(imageRelPath), makePng(320, 200));
  store.insertExcerpt({
    id,
    docId,
    page,
    bbox: { x: 0.1, y: 0.1, width: 0.4, height: 0.3 },
    imageRelPath,
    note: '题图批注',
    quoteText: '题干引文',
    tags: [],
    createdAt: '2026-12-30T00:00:01.000Z',
    sourceVersion: documentVersionFor({ sourceFingerprint: `fp-${docId}` }, 'full'),
    sourcePageText: 'PAGE TEXT'
  });
}

describe('D01 exact delete copy and independent question image', () => {
  it('describes a whole-document removal with the real excerpt count and keeps the original file', () => {
    const copy = describePdfDeleteConfirm(
      { kind: 'doc', docId: 'doc-a' },
      { title: '离散数学', excerptCount: 3 },
      null
    );
    expect(copy.title).toBe('确认移除《离散数学》？');
    expect(copy.detail).toContain('3 条摘录');
    expect(copy.detail).toContain('保留原文件');
    expect(copy.detail).not.toContain('仅从文档库移除记录');
    expect(
      describePdfDeleteConfirm(
        { kind: 'doc', docId: 'doc-a' },
        { title: 'X', excerptCount: 0 },
        null
      ).detail
    ).toContain('保留原文件');
  });

  it('describes a single-excerpt removal by page and never claims only the document record is removed', () => {
    const copy = describePdfDeleteConfirm({ kind: 'excerpt', excerptId: 'exc-1' }, null, {
      page: 17
    });
    expect(copy.title).toBe('删除这条摘录？');
    expect(copy.detail).toContain('第 17 页');
    expect(copy.detail).toContain('截图');
    expect(copy.detail).toContain('保留原文件');
  });

  it('keeps an excerpt image that was independently uploaded to Practice V3 when its document is removed', async () => {
    const fixture = setupFixture('d01-image');
    try {
      const pdfPath = path.join(fixture.root, 'lesson.pdf');
      fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
      const state = internalState(fixture.plugin.service);
      const doc = insertDoc(state.store, 'doc-d01', pdfPath, 2);
      const imageRelPath = state.store.excerptRelPath(doc.id, 'exc-d01');
      stubExcerpt(state.store, doc.id, 'exc-d01', imageRelPath);
      const promoted = await fixture.plugin.service.promoteExcerptToPracticeV3('exc-d01');
      expect(promoted.ok).toBe(true);
      expect(promoted.questionId).toBeTruthy();
      const context = fixture.practiceV3.getQuestionContext({
        questionIds: [promoted.questionId!]
      });
      const v3ImagePath = fixture.practiceV3.resolveManagedImageAbsolutePath(
        context.items[0]?.question.images[0] ?? ''
      );
      expect(v3ImagePath).toContain('practice-v3');
      expect(fs.existsSync(v3ImagePath)).toBe(true);
      expect(
        fs.readFileSync(v3ImagePath).equals(fs.readFileSync(state.store.resolveAsset(imageRelPath)))
      ).toBe(true);
      const deleted = await fixture.plugin.service.deleteDocument(doc.id);
      expect(deleted.ok).toBe(true);
      expect(fs.existsSync(v3ImagePath)).toBe(true);
      // The independent V3 asset is the durable copy the question reads.
      // The source excerpt image may be cleaned once no DB row references it.
      expect(fs.existsSync(state.store.resolveAsset(imageRelPath))).toBe(false);
    } finally {
      closeFixture(fixture);
    }
  });
});

describe('D02 narrow excerpt id IPC writes Practice V3 with real id', () => {
  it('exposes the narrow channel to both workbench and detached PDF windows only', () => {
    expect(IPC.PdfPromoteExcerptV3).toBe('pdf:promote-excerpt-v3');
    expect(PDF_PPT_IPC_CHANNELS.promoteExcerptToPracticeV3).toBe('pdf:promote-excerpt-v3');
    expect(TRUSTED_IPC_POLICIES[IPC.PdfPromoteExcerptV3]).toEqual({
      workbench: true,
      modules: ['pdf']
    });
  });

  it('saves into practice_v3_questions (not legacy practice_questions) and returns the question id', async () => {
    const fixture = setupFixture('d02-save');
    try {
      const pdfPath = path.join(fixture.root, 'excerpt.pdf');
      fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
      const state = internalState(fixture.plugin.service);
      const doc = insertDoc(state.store, 'doc-d02', pdfPath, 2);
      stubExcerpt(state.store, doc.id, 'exc-d02', state.store.excerptRelPath(doc.id, 'exc-d02'));
      const result = await fixture.plugin.service.promoteExcerptToPracticeV3('exc-d02');
      expect(result.ok).toBe(true);
      expect(result.questionId).toMatch(/^q3_/);
      expect(result.error).toBeUndefined();
      const db = new DatabaseSync(fixture.store.dbPath);
      try {
        const v3 = db
          .prepare(
            'SELECT id, source, source_anchor_json, images_json FROM practice_v3_questions WHERE id = ?'
          )
          .get(result.questionId!);
        expect(v3).toBeTruthy();
        expect(String(v3?.source)).toBe('pdf-excerpt');
        expect(String(v3?.source_anchor_json)).toContain('pdf_excerpt');
        expect(String(v3?.images_json)).toContain('assets/practice-v3/');
        const legacyTable = db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'practice_questions'"
          )
          .get();
        if (legacyTable) {
          const legacy = db.prepare('SELECT COUNT(*) AS n FROM practice_questions').get() as {
            n: number;
          };
          expect(legacy.n).toBe(0);
        }
      } finally {
        db.close();
      }
    } finally {
      closeFixture(fixture);
    }
  });

  it('returns a visible real error instead of a boolean when the excerpt id is invalid', async () => {
    const fixture = setupFixture('d02-error');
    try {
      const result = await fixture.plugin.service.promoteExcerptToPracticeV3('missing-excerpt');
      expect(result.ok).toBe(false);
      expect(result.error).toContain('摘录不存在');
    } finally {
      closeFixture(fixture);
    }
  });
});

describe('D03 hot-cache page flip avoids private snapshot copies', () => {
  it('creates zero temp copies and far fewer source reads when both PNG and text caches hit', async () => {
    const fixture = setupFixture('d03-hot');
    try {
      const pdfPath = path.join(fixture.root, 'hot.pdf');
      fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
      const state = internalState(fixture.plugin.service);
      const doc = insertDoc(state.store, 'doc-d03', pdfPath, 4);
      const version = state.renderer.sourceVersionForDocument(doc);
      writeFileAtomic(
        state.store.resolveAsset(state.store.pageCacheRelPath(doc.id, 1, version, 'full')),
        makePng(320, 200)
      );
      writeFileAtomic(
        state.store.resolveAsset(state.store.pageTextCacheRelPath(doc.id, 1, version, 'full')),
        'CACHED PAGE TEXT'
      );
      const renderer = state.renderer;
      renderer.resetRenderIoCounters();
      const rendered = await renderer.renderPage(doc, 1);
      expect(rendered.ok).toBe(true);
      expect(rendered.engine).toBe('cache');
      expect(rendered.pageText).toBe('CACHED PAGE TEXT');
      expect(rendered.canCrop).toBe(true);
      const stats = renderer.renderIoStats();
      expect(stats.snapshotCopies).toBe(0);
      expect(stats.sourceHashes).toBeLessThanOrEqual(1);
    } finally {
      closeFixture(fixture);
    }
  });

  it('invalidates immediately when the same path is replaced in place', async () => {
    const fixture = setupFixture('d03-replace');
    try {
      const pdfPath = path.join(fixture.root, 'replace.pdf');
      fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
      const state = internalState(fixture.plugin.service);
      const doc = insertDoc(state.store, 'doc-d03r', pdfPath, 2);
      let renders = 0;
      state.renderer.renderPdfPageImageNow = async (...args: unknown[]) => {
        renders += 1;
        const relPath = String(args[4]);
        fs.mkdirSync(path.dirname(state.store.resolveAsset(relPath)), { recursive: true });
        fs.writeFileSync(state.store.resolveAsset(relPath), makePng(320, 200));
        return { ok: true, imageRelPath: relPath, width: 320, height: 200, engine: 'stub' };
      };
      state.renderer.getPageText = async () => ({ text: 'COLD', engine: 'stub' });
      const first = await state.renderer.renderPage(doc, 1);
      expect(first.ok).toBe(true);
      expect(renders).toBe(1);
      // Prime both caches with an explicit hot render.
      const warm = await state.renderer.renderPage(doc, 1);
      expect(warm.ok).toBe(true);
      expect(renders).toBe(1);
      const original = fs.readFileSync(pdfPath);
      const changed = Buffer.from(original);
      changed[changed.length - 1] = changed[changed.length - 1] === 0x0a ? 0x0d : 0x0a;
      fs.writeFileSync(pdfPath, changed);
      const after = await state.renderer.renderPage(doc, 1);
      expect(after.ok).toBe(false);
      expect(after.reloadRequired).toBe(true);
      expect(renders).toBe(1);
    } finally {
      closeFixture(fixture);
    }
  });
});

describe('D04 content-rect normalization and anchored zoom', () => {
  it('normalizes high-zoom pointers against the actual image rect (50/100/250%)', () => {
    const cases = [
      { width: 600, height: 800 },
      { width: 1200, height: 1600 },
      { width: 3000, height: 4000 }
    ];
    for (const rect of cases) {
      const point = normalizeCropPoint({
        clientX: 100 + rect.width / 2,
        clientY: 50 + rect.height / 2,
        rect: { left: 100, top: 50, ...rect }
      });
      expect(point?.x).toBeCloseTo(0.5, 6);
      expect(point?.y).toBeCloseTo(0.5, 6);
    }
    expect(
      normalizeCropPoint({ clientX: 0, clientY: 0, rect: { left: 0, top: 0, width: 0, height: 0 } })
    ).toBeNull();
    expect(canStartPdfCrop({ ok: true, canCrop: false })).toBe(false);
    expect(canStartPdfCrop({ ok: true })).toBe(true);
  });

  it('compensates scroll so the point under the cursor keeps its page position', () => {
    const result = anchoredScrollAfterZoom({
      scrollLeft: 100,
      scrollTop: 40,
      viewportX: 300,
      viewportY: 200,
      zoomBefore: 1,
      zoomAfter: 1.1,
      pageWidthBefore: 1200,
      pageHeightBefore: 1600
    });
    // (100 + 300) * 1.1 - 300 = 140; (40 + 200) * 1.1 - 200 = 64.
    expect(result).toEqual({ scrollLeft: 140, scrollTop: 64 });
  });
});

describe('D05 lastPage persistence and nonce dedupe', () => {
  it('consumes each navigation/zoom nonce once per process, even across module remounts', () => {
    const seen = new Set<number>();
    expect(consumeNonceOnce(seen, 101)).toBe(true);
    expect(consumeNonceOnce(seen, 101)).toBe(false);
    expect(consumeNonceOnce(seen, 102)).toBe(true);
    expect(consumeNonceOnce(seen, null)).toBe(false);
    const seenZoom = new Set<number>();
    expect(consumeNonceOnce(seenZoom, 55)).toBe(true);
    expect(consumeNonceOnce(seenZoom, 55)).toBe(false);
  });
});

describe('D06 scanned-page text drawer and paging', () => {
  it('treats an empty page text as not visible and reports it as a lightweight notice', () => {
    expect(
      isPdfTextDrawerVisible(
        { ok: true, docId: 'd1', page: 4, pageText: '   ', sourceVersion: 'v1' },
        'd1',
        4
      )
    ).toBe(false);
    expect(
      isPdfTextDrawerVisible(
        { ok: true, docId: 'd1', page: 4, pageText: 'scanned text', sourceVersion: 'v1' },
        'd1',
        4
      )
    ).toBe(true);
    expect(
      isPdfTextDrawerVisible(
        { ok: true, docId: 'd1', page: 3, pageText: 'old', sourceVersion: 'v1' },
        'd1',
        4
      )
    ).toBe(false);
  });
});

describe('D07 draft survival and receipt isolation', () => {
  it('restores the unsubmitted box/note by doc/page/version and clears only on save/cancel', () => {
    const store = new PdfDraftStore();
    const key1 = pdfDraftKey('doc-a', 1, 'v1');
    store.save(key1, { box: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 }, note: '草稿' });
    expect(store.get(key1)?.box).toEqual({ x: 0.1, y: 0.2, width: 0.3, height: 0.4 });
    expect(store.get(key1)?.note).toBe('草稿');
    store.clear(key1);
    expect(store.get(key1)).toBeNull();
    const key2 = pdfDraftKey('doc-a', 2, 'v1');
    store.save(key2, { box: null, note: '只有批注' });
    expect(store.get(key2)?.note).toBe('只有批注');
  });

  it('only accepts a receipt for the exact doc/page/version still displayed', () => {
    expect(
      excerptReceiptMatches(
        { docId: 'a', page: 1, sourceVersion: 'v1' },
        { docId: 'a', page: 1, sourceVersion: 'v1' }
      )
    ).toBe(true);
    expect(
      excerptReceiptMatches(
        { docId: 'a', page: 2, sourceVersion: 'v1' },
        { docId: 'a', page: 1, sourceVersion: 'v1' }
      )
    ).toBe(false);
    expect(
      excerptReceiptMatches(
        { docId: 'a', page: 1, sourceVersion: 'v2' },
        { docId: 'a', page: 1, sourceVersion: 'v1' }
      )
    ).toBe(false);
    expect(excerptReceiptMatches(null, { docId: 'a', page: 1, sourceVersion: 'v1' })).toBe(false);
  });
});

describe('D08 canCrop false and Windows py -3 hint', () => {
  it('reports canCrop:false with a copyable reason for the SVG fallback', async () => {
    const fixture = setupFixture('d08-svg');
    try {
      const pptxPath = path.join(fixture.root, 'fallback.pptx');
      const slideXml = (marker: string): string =>
        [
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
          '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"',
          '  xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">',
          '  <p:cSld><p:spTree><p:sp><p:txBody>',
          `    <a:p><a:r><a:t>${marker}</a:t></a:r></a:p>`,
          '  </p:txBody></p:sp></p:spTree></p:cSld>',
          '</p:sld>'
        ].join('\n');
      fs.writeFileSync(
        pptxPath,
        createZip([
          {
            name: '[Content_Types].xml',
            data: Buffer.from(
              '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
              'utf8'
            )
          },
          { name: 'ppt/slides/slide1.xml', data: Buffer.from(slideXml('第一页'), 'utf8') },
          { name: 'ppt/slides/slide2.xml', data: Buffer.from(slideXml('第二页降级'), 'utf8') }
        ])
      );
      const state = internalState(fixture.plugin.service);
      const doc = state.store.insertDocument({
        id: 'doc-d08',
        kind: 'pptx',
        title: '降级页',
        subject: '',
        filePath: pptxPath,
        convertedPdfPath: null,
        pageCount: 2,
        lastPage: 1,
        sourceFingerprint: fileFingerprint(pptxPath) ?? 'fp-d08',
        previewOnly: false,
        pageCountUnknown: false,
        createdAt: '2026-12-30T00:00:00.000Z',
        updatedAt: '2026-12-30T00:00:00.000Z'
      });
      const renderer = new DocumentRenderer(state.store, {
        poolLimit: 1,
        probePdf: async () => ({ ok: true, pageCount: 1, engine: 'stub' }),
        rasterizeSvg: async () => ({ ok: false, engine: 'none', error: 'stub missing' }),
        extractPageText: async () => ({ text: '', engine: 'none' })
      });
      const fallback = await (
        renderer as unknown as {
          renderTextFieldCard: (
            doc: DocumentRecord,
            page: number
          ) => Promise<{
            ok: boolean;
            canCrop?: boolean;
            canCropReason?: string;
            dependencyHint?: string;
          }>;
        }
      ).renderTextFieldCard(doc, 2);
      expect(fallback.ok).toBe(true);
      expect(fallback.canCrop).toBe(false);
      expect(fallback.canCropReason).toContain('无法框选');
      expect(fallback.dependencyHint).toContain('poppler');
    } finally {
      closeFixture(fixture);
    }
  });

  it('uses the resolved Windows launcher label (py -3) in dependency hints', () => {
    const hint = pdfInstallHint();
    expect(hint).toContain('poppler');
    expect(hint).toMatch(/(py -3|python3|python)\s+-m pip install pymupdf/);
    expect(hint).not.toMatch(/\bpython3 未安装/);
  });
});

describe('D02 IPC contract surface', () => {
  it('preload exposes exactly one promoteExcerptToPracticeV3 method and shares the channel', () => {
    const preload = fs.readFileSync(path.join(__dirname, '../../src/preload/app.ts'), 'utf8');
    expect(preload).toContain('promoteExcerptToPracticeV3:');
    expect(preload).toContain('IPC.PdfPromoteExcerptV3');
    const registry = fs.readFileSync(
      path.join(__dirname, '../../src/plugins/pdf-ppt/index.ts'),
      'utf8'
    );
    expect(registry).toContain('promoteExcerptToPracticeV3');
    const trusted = fs.readFileSync(path.join(__dirname, '../../src/main/trustedIpc.ts'), 'utf8');
    expect(trusted).toContain('[IPC.PdfPromoteExcerptV3]: WORKBENCH_PDF');
  });
});
