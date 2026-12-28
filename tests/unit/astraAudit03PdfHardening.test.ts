import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';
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
  commandBudgetStats,
  runCommand,
  setCommandBudgetLimit
} from '../../src/plugins/pdf-ppt/commands';
import {
  MAX_PNG_DIMENSION,
  MAX_PNG_FILE_BYTES,
  MAX_PNG_PIXELS,
  cropPngBuffer,
  normalizeBBox,
  readPngSize,
  readPngSizeFromFile,
  writeFileAtomic
} from '../../src/plugins/pdf-ppt/crop';
import { PdfPptService } from '../../src/plugins/pdf-ppt/service';
import {
  MAX_PPTX_CACHE_ENTRIES,
  MAX_ZIP_ENTRIES,
  listZipEntries,
  parsePptxSlidesFromBuffer
} from '../../src/plugins/pdf-ppt/pptx';
import {
  DocumentRenderer,
  documentVersionFor,
  fileFingerprint,
  sourceSnapshotFor
} from '../../src/plugins/pdf-ppt/renderer';
import { canonicalDocumentPath, PdfPptStore } from '../../src/plugins/pdf-ppt/store';
import type { DocumentRecord } from '../../src/shared/pdfPpt';

const DAY = '2026-12-28';
let tmpRoot = '';
const cleanups: Array<() => void | Promise<void>> = [];

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-audit03-pdf-'));
});

afterAll(async () => {
  for (const cleanup of cleanups.reverse()) {
    try {
      await cleanup();
    } catch {
      // best-effort test isolation
    }
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function makePng(width = 32, height = 18): Buffer {
  const png = new PNG({ width, height });
  png.data.fill(255);
  return PNG.sync.write(png);
}

function makeDoc(root: string, id: string, filePath: string, pageCount = 12): DocumentRecord {
  return {
    id,
    kind: 'pdf',
    title: id,
    subject: '',
    filePath,
    convertedPdfPath: null,
    pageCount,
    lastPage: 1,
    excerptCount: 0,
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:00.000Z',
    sourceFingerprint: fileFingerprint(filePath) ?? `fingerprint-${id}`,
    previewOnly: false,
    pageCountUnknown: false
  };
}

function makeStore(name: string): { root: string; store: PdfPptStore } {
  const root = path.join(tmpRoot, name);
  fs.mkdirSync(root, { recursive: true });
  const store = new PdfPptStore({ dbPath: path.join(root, 'studydesk.db'), storeRoot: root });
  store.init();
  cleanups.push(() => store.close());
  return { root, store };
}

function makeContext(root: string): {
  ctx: PluginKernelContext;
  store: StudyStore;
  tasks: TaskStore;
  annotations: AnnotationStore;
  routes: PluginRouteRegistry;
} {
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
    vaultRoot: path.join(root, 'vault'),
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
  cleanups.push(async () => {
    tasks.close();
    annotations.close();
    store.close();
  });
  return { ctx, store, tasks, annotations, routes };
}

describe('Astra #03 P0-01 immutable excerpt snapshots', () => {
  it('rejects a stale expectedSourceVersion without creating an excerpt or temp file', async () => {
    const { root } = makeStore('p0-stale');
    const { ctx } = makeContext(root);
    const pdfPath = path.join(root, 'lecture.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
    const service = new PdfPptService();
    service.setContext(ctx);
    cleanups.push(() => service.dispose());
    const state = (
      service as unknown as { state: { store: PdfPptStore; renderer: DocumentRenderer } }
    ).state;
    const doc = state.store.insertDocument({
      id: 'doc-p0',
      kind: 'pdf',
      title: 'p0',
      subject: '',
      filePath: pdfPath,
      convertedPdfPath: null,
      pageCount: 2,
      lastPage: 1,
      sourceFingerprint: fileFingerprint(pdfPath) ?? 'fp-v2',
      createdAt: '2026-12-28T00:00:00.000Z',
      updatedAt: '2026-12-28T00:00:00.000Z'
    });
    state.renderer.ensurePagePng = async () => ({
      ok: true,
      page: 1,
      pageCount: 2,
      width: 32,
      height: 18,
      imageRelPath: 'assets/docs/doc-p0/pages/page-1.png',
      imageDataUrl: null,
      pageText: 'CURRENT',
      engine: 'stub',
      sourceVersion: documentVersionFor(doc, 'full')
    });
    const saved = await service.saveExcerpt({
      docId: doc.id,
      page: 1,
      bbox: { x: 0, y: 0, width: 1, height: 1 },
      expectedSourceVersion: documentVersionFor({ sourceFingerprint: 'fp-v1' }, 'full')
    });
    expect(saved.ok).toBe(false);
    expect(saved.reloadRequired).toBe(true);
    expect(saved.error).toContain('版本');
    expect(state.store.listExcerpts(doc.id)).toHaveLength(0);
  });

  it('rejects saving when re-probing a replaced file fails, even without expectedSourceVersion', async () => {
    const { root } = makeStore('p0-probe-fail');
    const { ctx } = makeContext(root);
    const pdfPath = path.join(root, 'lecture.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
    const service = new PdfPptService();
    service.setContext(ctx);
    cleanups.push(() => service.dispose());
    const state = (
      service as unknown as { state: { store: PdfPptStore; renderer: DocumentRenderer } }
    ).state;
    const doc = state.store.insertDocument({
      id: 'doc-probe-fail',
      kind: 'pdf',
      title: 'probe-fail',
      subject: '',
      filePath: pdfPath,
      convertedPdfPath: null,
      pageCount: 2,
      lastPage: 1,
      sourceFingerprint: 'stale-fingerprint',
      createdAt: '2026-12-28T00:00:00.000Z',
      updatedAt: '2026-12-28T00:00:00.000Z'
    });
    state.renderer.probeDocument = async () => ({
      ok: false,
      error: 'simulated re-probe failure',
      errorKind: 'other'
    });
    const saved = await service.saveExcerpt({
      docId: doc.id,
      page: 1,
      bbox: { x: 0, y: 0, width: 1, height: 1 }
    });
    expect(saved.ok).toBe(false);
    expect(saved.reloadRequired).toBe(true);
    expect(saved.error).toContain('重新加载');
    expect(state.store.listExcerpts(doc.id)).toHaveLength(0);
  });

  it('accepts the current expectedSourceVersion and persists the frozen page text snapshot', async () => {
    const { root } = makeStore('p0-current');
    const { ctx } = makeContext(root);
    const pdfPath = path.join(root, 'current.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
    const service = new PdfPptService();
    service.setContext(ctx);
    cleanups.push(() => service.dispose());
    const state = (
      service as unknown as { state: { store: PdfPptStore; renderer: DocumentRenderer } }
    ).state;
    const doc = state.store.insertDocument({
      id: 'doc-current',
      kind: 'pdf',
      title: 'current',
      subject: '',
      filePath: pdfPath,
      convertedPdfPath: null,
      pageCount: 1,
      lastPage: 1,
      sourceFingerprint: fileFingerprint(pdfPath) ?? 'fp-current',
      createdAt: '2026-12-28T00:00:00.000Z',
      updatedAt: '2026-12-28T00:00:00.000Z'
    });
    const expected = state.renderer.sourceVersionForDocument(doc);
    const pageRel = state.store.pageCacheRelPath(doc.id, 1, expected, 'full');
    writeFileAtomic(state.store.resolveAsset(pageRel), makePng());
    state.renderer.ensurePagePng = async () => ({
      ok: true,
      page: 1,
      pageCount: 1,
      width: 32,
      height: 18,
      imageRelPath: pageRel,
      imageDataUrl: null,
      pageText: 'FROZEN_PAGE_TEXT',
      engine: 'stub',
      sourceVersion: expected
    });
    state.renderer.extractRegionText = async () => ({ text: 'REGION_TEXT', engine: 'stub' });
    const saved = await service.saveExcerpt({
      docId: doc.id,
      page: 1,
      bbox: { x: 0.1, y: 0.1, width: 0.4, height: 0.4 },
      expectedSourceVersion: expected
    });
    expect(saved.ok).toBe(true);
    expect(saved.excerpt?.sourceVersion).toBe(expected);
    expect(saved.excerpt?.sourcePageText).toBe('FROZEN_PAGE_TEXT');
    expect(saved.excerpt?.quoteText).toBe('REGION_TEXT');
    expect(state.store.getPageSnapshot(doc.id, expected, 1)?.pageText).toBe('FROZEN_PAGE_TEXT');
  });

  it('promotes from the excerpt snapshot, never from the current V2 page text', async () => {
    const { root } = makeStore('p0-promote');
    const { ctx, tasks } = makeContext(root);
    const pdfPath = path.join(root, 'lecture.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
    const service = new PdfPptService();
    service.setContext(ctx);
    cleanups.push(() => service.dispose());
    const state = (
      service as unknown as { state: { store: PdfPptStore; renderer: DocumentRenderer } }
    ).state;
    const doc = state.store.insertDocument({
      id: 'doc-promote',
      kind: 'pdf',
      title: 'promote',
      subject: '',
      filePath: pdfPath,
      convertedPdfPath: null,
      pageCount: 1,
      lastPage: 1,
      sourceFingerprint: 'fp-v1',
      createdAt: '2026-12-28T00:00:00.000Z',
      updatedAt: '2026-12-28T00:00:00.000Z'
    });
    const v1 = documentVersionFor(doc, 'full');
    const imageRelPath = state.store.excerptRelPath(doc.id, 'exc-v1');
    writeFileAtomic(state.store.resolveAsset(imageRelPath), makePng());
    state.store.insertExcerpt({
      id: 'exc-v1',
      docId: doc.id,
      page: 1,
      bbox: { x: 0, y: 0, width: 1, height: 1 },
      imageRelPath,
      note: '',
      quoteText: 'REGION_V1',
      tags: [],
      createdAt: '2026-12-28T00:00:01.000Z',
      sourceVersion: v1
    });
    state.store.savePageSnapshot({
      docId: doc.id,
      sourceVersion: v1,
      page: 1,
      pageText: 'PAGE_TEXT_V1',
      createdAt: '2026-12-28T00:00:01.000Z'
    });
    state.store.updateDocument(doc.id, {
      sourceFingerprint: 'fp-v2',
      updatedAt: '2026-12-28T00:00:02.000Z'
    });
    state.renderer.readPageText = async () => ({ text: 'PAGE_TEXT_V2', engine: 'stub' });
    const promoted = await service.promoteToDistillTask(doc.id);
    expect(promoted.ok).toBe(true);
    const task = tasks.getTask(promoted.taskId!);
    expect(task).toBeTruthy();
    const card = ctx.store.listDay(DAY)[0];
    expect(card?.note).toContain('PAGE_TEXT_V1');
    expect(card?.note).not.toContain('PAGE_TEXT_V2');
  });

  it('promotes a legacy excerpt without a snapshot using quoteText and an explicit warning', async () => {
    const { root } = makeStore('p0-legacy');
    const { ctx, tasks } = makeContext(root);
    const pdfPath = path.join(root, 'legacy.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
    const service = new PdfPptService();
    service.setContext(ctx);
    cleanups.push(() => service.dispose());
    const state = (
      service as unknown as { state: { store: PdfPptStore; renderer: DocumentRenderer } }
    ).state;
    const doc = state.store.insertDocument({
      id: 'doc-legacy',
      kind: 'pdf',
      title: 'legacy',
      subject: '',
      filePath: pdfPath,
      convertedPdfPath: null,
      pageCount: 1,
      lastPage: 1,
      sourceFingerprint: 'legacy-fp',
      createdAt: '2026-12-28T00:00:00.000Z',
      updatedAt: '2026-12-28T00:00:00.000Z'
    });
    const imageRelPath = state.store.excerptRelPath(doc.id, 'exc-legacy');
    writeFileAtomic(state.store.resolveAsset(imageRelPath), makePng());
    state.store.insertExcerpt({
      id: 'exc-legacy',
      docId: doc.id,
      page: 1,
      bbox: { x: 0, y: 0, width: 1, height: 1 },
      imageRelPath,
      note: '',
      quoteText: 'LEGACY_QUOTE_ONLY',
      tags: [],
      createdAt: '2026-12-28T00:00:01.000Z'
    });
    state.renderer.readPageText = async () => ({ text: 'CURRENT_V2_TEXT', engine: 'stub' });
    const promoted = await service.promoteToDistillTask(doc.id);
    expect(promoted.ok).toBe(true);
    expect(tasks.getTask(promoted.taskId!)).toBeTruthy();
    const card = ctx.store.listDay(DAY)[0];
    expect(card?.note).toContain('LEGACY_QUOTE_ONLY');
    expect(card?.note).toContain('缺少对应版本的页文本快照');
    expect(card?.note).not.toContain('CURRENT_V2_TEXT');
  });
});

describe('Astra #12 PDF import canonicalization and concurrency', () => {
  it('coalesces concurrent imports of the same canonical path into one in-flight probe', async () => {
    const { root } = makeStore('import-coalesce');
    const { ctx } = makeContext(root);
    const pdfPath = path.join(root, 'coalesce.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
    let aliasPath = path.join(root, 'nested', '..', 'coalesce.pdf');
    fs.mkdirSync(path.join(root, 'nested'), { recursive: true });
    const symlinkPath = path.join(root, 'coalesce-link.pdf');
    try {
      fs.symlinkSync(pdfPath, symlinkPath);
      aliasPath = symlinkPath;
    } catch {
      // dot-segment alias still exercises path.resolve canonicalization
    }
    const service = new PdfPptService();
    service.setContext(ctx);
    cleanups.push(() => service.dispose());
    const state = (
      service as unknown as { state: { store: PdfPptStore; renderer: DocumentRenderer } }
    ).state;
    let probeCalls = 0;
    state.renderer.probeDocument = async () => {
      probeCalls += 1;
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      return {
        ok: true,
        pageCount: 2,
        convertedPdfPath: null,
        engine: 'stub',
        previewOnly: false,
        pageCountUnknown: false
      };
    };
    const [first, second] = await Promise.all([
      service.importDocument({ filePath: pdfPath, title: '并发讲义' }),
      service.importDocument({ filePath: aliasPath, title: '并发讲义' })
    ]);
    expect(probeCalls).toBe(1);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(first.document?.id).toBeTruthy();
    expect(second.document?.id).toBe(first.document?.id);
    const docs = state.store.listDocuments();
    expect(docs).toHaveLength(1);
    expect(docs[0]?.filePath).toBe(canonicalDocumentPath(pdfPath));
  });

  it('keeps one database row when two service instances import the same path concurrently', async () => {
    const { root } = makeStore('import-cross-instance');
    const { ctx } = makeContext(root);
    const pdfPath = path.join(root, 'cross-instance.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
    const firstService = new PdfPptService();
    const secondService = new PdfPptService();
    firstService.setContext(ctx);
    secondService.setContext(ctx);
    cleanups.push(() => secondService.dispose());
    cleanups.push(() => firstService.dispose());
    const firstState = (
      firstService as unknown as { state: { store: PdfPptStore; renderer: DocumentRenderer } }
    ).state;
    const secondState = (
      secondService as unknown as { state: { store: PdfPptStore; renderer: DocumentRenderer } }
    ).state;
    const delayedProbe = async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      return {
        ok: true as const,
        pageCount: 2,
        convertedPdfPath: null,
        engine: 'stub',
        previewOnly: false,
        pageCountUnknown: false
      };
    };
    firstState.renderer.probeDocument = delayedProbe;
    secondState.renderer.probeDocument = delayedProbe;
    const [first, second] = await Promise.all([
      firstService.importDocument({ filePath: pdfPath, title: '跨实例讲义' }),
      secondService.importDocument({ filePath: pdfPath, title: '跨实例讲义' })
    ]);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.document?.id).toBe(first.document?.id);
    expect(firstState.store.listDocuments()).toHaveLength(1);
    expect(secondState.store.listDocuments()).toHaveLength(1);
  });

  it('reuses and updates the existing record when a replaced file is reimported', async () => {
    const { root } = makeStore('import-replace');
    const { ctx } = makeContext(root);
    const pdfPath = path.join(root, 'replace.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\nfirst version\n%%EOF\n');
    const service = new PdfPptService();
    service.setContext(ctx);
    cleanups.push(() => service.dispose());
    const state = (
      service as unknown as { state: { store: PdfPptStore; renderer: DocumentRenderer } }
    ).state;
    let pages = 2;
    state.renderer.probeDocument = async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      return {
        ok: true,
        pageCount: pages,
        convertedPdfPath: null,
        engine: 'stub',
        previewOnly: false,
        pageCountUnknown: false
      };
    };
    const first = await service.importDocument({ filePath: pdfPath, title: '替换讲义' });
    expect(first.ok).toBe(true);
    const firstId = first.document?.id;
    const firstFingerprint = first.document?.sourceFingerprint;
    expect(firstId).toBeTruthy();

    fs.writeFileSync(pdfPath, `%PDF-1.4\n${'replacement '.repeat(20)}%%EOF\n`);
    const bumped = new Date(Date.now() + 5_000);
    fs.utimesSync(pdfPath, bumped, bumped);
    pages = 4;
    fs.mkdirSync(path.join(root, 'alias-dir'), { recursive: true });
    const aliasPath = path.join(root, 'alias-dir', '..', 'replace.pdf');
    const second = await service.importDocument({ filePath: aliasPath, title: '替换讲义' });
    expect(second.ok).toBe(true);
    expect(second.document?.id).toBe(firstId);
    expect(second.document?.pageCount).toBe(4);
    expect(second.document?.sourceFingerprint).not.toBe(firstFingerprint);
    expect(state.store.listDocuments()).toHaveLength(1);
  });

  it('enforces canonical path uniqueness in the store transaction', () => {
    const { root, store } = makeStore('store-canonical-unique');
    const pdfPath = path.join(root, 'store-unique.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
    const aliasPath = path.join(root, 'nested', '..', 'store-unique.pdf');
    const first = store.insertDocument({
      id: 'doc-store-a',
      kind: 'pdf',
      title: '原始标题',
      subject: '',
      filePath: pdfPath,
      convertedPdfPath: null,
      pageCount: 2,
      lastPage: 1,
      createdAt: '2026-12-28T00:00:00.000Z',
      updatedAt: '2026-12-28T00:00:00.000Z',
      sourceFingerprint: 'fp-store-a'
    });
    const reused = store.insertDocument({
      id: 'doc-store-b',
      kind: 'pdf',
      title: '更新后的标题',
      subject: '并发',
      filePath: aliasPath,
      convertedPdfPath: null,
      pageCount: 5,
      lastPage: 1,
      createdAt: '2026-12-28T00:00:01.000Z',
      updatedAt: '2026-12-28T00:00:01.000Z',
      sourceFingerprint: 'fp-store-b'
    });
    expect(reused.id).toBe(first.id);
    expect(reused.title).toBe('更新后的标题');
    expect(reused.subject).toBe('并发');
    expect(reused.pageCount).toBe(5);
    expect(store.listDocuments()).toHaveLength(1);
    expect(store.findDocumentByPath(aliasPath)?.id).toBe(first.id);
  });

  it('migrates legacy duplicate canonical rows before creating the unique index', () => {
    const root = path.join(tmpRoot, 'legacy-canonical-dupes');
    fs.mkdirSync(root, { recursive: true });
    const pdfPath = path.join(root, 'legacy.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
    const dbPath = path.join(root, 'studydesk.db');
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE pdf_documents (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        subject TEXT NOT NULL DEFAULT '',
        file_path TEXT NOT NULL,
        converted_pdf_path TEXT,
        page_count INTEGER NOT NULL DEFAULT 0,
        last_page INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    const insert = raw.prepare(
      `INSERT INTO pdf_documents
        (id, kind, title, subject, file_path, converted_pdf_path, page_count, last_page,
         created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    insert.run(
      'legacy-a',
      'pdf',
      'Legacy A',
      '',
      pdfPath,
      null,
      2,
      1,
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z'
    );
    insert.run(
      'legacy-b',
      'pdf',
      'Legacy B',
      '',
      path.join(root, 'nested', '..', 'legacy.pdf'),
      null,
      2,
      1,
      '2026-01-02T00:00:00.000Z',
      '2026-01-02T00:00:00.000Z'
    );
    raw.close();

    const store = new PdfPptStore({ dbPath, storeRoot: root });
    store.init();
    cleanups.push(() => store.close());
    const docs = store.listDocuments();
    expect(docs).toHaveLength(1);
    expect(docs[0]?.id).toBe('legacy-a');
    expect(docs[0]?.filePath).toBe(canonicalDocumentPath(pdfPath));

    const check = new DatabaseSync(dbPath);
    try {
      const index = check
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_pdf_documents_canonical_path'"
        )
        .get();
      expect(index).toBeTruthy();
    } finally {
      check.close();
    }

    const reused = store.insertDocument({
      id: 'legacy-c',
      kind: 'pdf',
      title: 'Legacy C',
      subject: '',
      filePath: pdfPath,
      convertedPdfPath: null,
      pageCount: 2,
      lastPage: 1,
      createdAt: '2026-01-03T00:00:00.000Z',
      updatedAt: '2026-01-03T00:00:00.000Z'
    });
    expect(reused.id).toBe('legacy-a');
    expect(store.listDocuments()).toHaveLength(1);
  });
});

describe('Astra #03 P1-06 subscriber-scoped render cancellation', () => {
  it('does not let one window cancel the shared page render needed by another window or excerpt', async () => {
    const { root, store } = makeStore('p1-06');
    const pdfPath = path.join(root, 'dummy.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
    const renderer = new DocumentRenderer(store, { poolLimit: 1 });
    const doc = makeDoc(root, 'doc-sub', pdfPath, 12);
    const internals = renderer as unknown as {
      renderPdfPageImageNow: (...args: unknown[]) => Promise<unknown>;
      getPageText: (...args: unknown[]) => Promise<{ text: string; engine: string }>;
    };
    const started: number[] = [];
    internals.renderPdfPageImageNow = async (...args: unknown[]) => {
      started.push(Number(args[2]));
      await new Promise((resolve) => setTimeout(resolve, 60));
      return {
        ok: true,
        imageRelPath: '',
        width: 32,
        height: 18,
        engine: 'stub'
      };
    };
    internals.getPageText = async () => ({ text: '', engine: 'none' });

    const pageOne = renderer.renderPage(doc, 1, { windowId: 'w1' });
    const pageTwoW1 = renderer.renderPage(doc, 2, { windowId: 'w1' });
    const pageTwoW2 = renderer.renderPage(doc, 2, { windowId: 'w2' });
    const pageTwoCrop = renderer.ensurePagePng(doc, 2);
    const pageThreeW1 = renderer.renderPage(doc, 3, { windowId: 'w1' });
    renderer.cancelWindowPage(doc.id, 'w1');
    const [one, twoOne, twoTwo, crop, three] = await Promise.all([
      pageOne,
      pageTwoW1,
      pageTwoW2,
      pageTwoCrop,
      pageThreeW1
    ]);
    // w1 retires its own results when it leaves; shared page-2 work must still
    // complete for w2 and the excerpt subscriber.
    expect(one.ok || one.superseded).toBe(true);
    expect(twoOne.ok).toBe(false);
    expect(twoOne.superseded).toBe(true);
    expect(twoTwo.ok).toBe(true);
    expect(crop.sourceVersion).toBe(documentVersionFor(doc, 'full'));
    expect(three.ok).toBe(false);
    expect(three.superseded).toBe(true);
    expect(started).toContain(2);
    expect(started).not.toContain(3);
  });
});

describe('Astra #03 P1-07 generation invalidation and P2-06 page clamp', () => {
  it('does not publish a cache after delete invalidates a queued/running generation', async () => {
    const { root, store } = makeStore('p1-07');
    const pdfPath = path.join(root, 'dummy.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
    const renderer = new DocumentRenderer(store, { poolLimit: 1 });
    const doc = makeDoc(root, 'doc-del', pdfPath, 12);
    const internals = renderer as unknown as {
      renderPdfPageImageNow: (...args: unknown[]) => Promise<unknown>;
      getPageText: (...args: unknown[]) => Promise<{ text: string; engine: string }>;
    };
    internals.renderPdfPageImageNow = async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      return {
        ok: true,
        imageRelPath: '',
        width: 32,
        height: 18,
        engine: 'stub'
      };
    };
    internals.getPageText = async () => ({ text: '', engine: 'none' });
    const pageOne = renderer.renderPage(doc, 1);
    const pageTwo = renderer.renderPage(doc, 2);
    await new Promise((resolve) => setTimeout(resolve, 5));
    renderer.cancelDocumentWork(doc.id);
    const drained = await renderer.drain(1_000);
    const [one, two] = await Promise.all([pageOne, pageTwo]);
    expect(drained.drained).toBe(true);
    expect(one.ok && two.ok && one.page === 1 && two.page === 2).toBe(false);
    expect(one.ok && one.page === 1).toBe(false);

    const db = new PdfPptStore({ dbPath: store.dbPath, storeRoot: root });
    db.init();
    cleanups.push(() => db.close());
    db.insertDocument({
      id: 'doc-clamp',
      kind: 'pdf',
      title: 'clamp',
      subject: '',
      filePath: pdfPath,
      convertedPdfPath: null,
      pageCount: 2,
      lastPage: 6,
      createdAt: '2026-12-28T00:00:00.000Z',
      updatedAt: '2026-12-28T00:00:00.000Z'
    });
    db.updateDocument('doc-clamp', { pageCount: 2 });
    expect(db.getDocument('doc-clamp')?.lastPage).toBe(2);
  });

  it('bounded dispose drains active render work before closing the store', async () => {
    const { root } = makeStore('p1-07-dispose');
    const { ctx } = makeContext(root);
    const pdfPath = path.join(root, 'dispose.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
    const service = new PdfPptService();
    service.setContext(ctx);
    const state = (
      service as unknown as { state: { store: PdfPptStore; renderer: DocumentRenderer } }
    ).state;
    state.store.insertDocument({
      id: 'doc-dispose',
      kind: 'pdf',
      title: 'dispose',
      subject: '',
      filePath: pdfPath,
      convertedPdfPath: null,
      pageCount: 2,
      lastPage: 1,
      sourceFingerprint: 'fp',
      createdAt: '2026-12-28T00:00:00.000Z',
      updatedAt: '2026-12-28T00:00:00.000Z'
    });
    state.renderer.renderPage = async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return {
        ok: true,
        page: 1,
        pageCount: 2,
        width: 32,
        height: 18,
        imageRelPath: '',
        imageDataUrl: null,
        pageText: '',
        engine: 'stub'
      };
    };
    const pending = service.renderPage('doc-dispose', 1);
    await service.dispose();
    await expect(pending).resolves.toBeTruthy();
    expect((service as unknown as { state: unknown }).state).toBeNull();
  });

  it('service deletion drains in-flight work before removing rows and caches', async () => {
    const { root } = makeStore('p1-07-service');
    const { ctx } = makeContext(root);
    const pdfPath = path.join(root, 'delete.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
    const service = new PdfPptService();
    service.setContext(ctx);
    cleanups.push(() => service.dispose());
    const state = (
      service as unknown as { state: { store: PdfPptStore; renderer: DocumentRenderer } }
    ).state;
    const doc = state.store.insertDocument({
      id: 'doc-delete-service',
      kind: 'pdf',
      title: 'delete-service',
      subject: '',
      filePath: pdfPath,
      convertedPdfPath: null,
      pageCount: 3,
      lastPage: 1,
      sourceFingerprint: fileFingerprint(pdfPath) ?? 'fp-delete',
      createdAt: '2026-12-28T00:00:00.000Z',
      updatedAt: '2026-12-28T00:00:00.000Z'
    });
    let lateWritePath = '';
    state.renderer.renderPdfPageImageNow = async (...args: unknown[]) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const imageRelPath = String(args[4]);
      lateWritePath = state.store.resolveAsset(imageRelPath);
      fs.mkdirSync(path.dirname(lateWritePath), { recursive: true });
      fs.writeFileSync(lateWritePath, makePng());
      return {
        ok: true,
        imageRelPath,
        width: 32,
        height: 18,
        engine: 'stub'
      };
    };
    state.renderer.getPageText = async () => ({ text: '', engine: 'none' });
    const pendingOne = service.renderPage(doc.id, 1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const pendingTwo = service.renderPage(doc.id, 2);
    const deleted = await service.deleteDocument(doc.id);
    const results = await Promise.all([pendingOne, pendingTwo]);
    expect(deleted.ok).toBe(true);
    expect(results).toHaveLength(2);
    expect(state.store.getDocument(doc.id)).toBeNull();
    expect(lateWritePath).toBeTruthy();
    expect(fs.existsSync(lateWritePath)).toBe(false);
    expect(fs.existsSync(state.store.resolveAsset(state.store.docDirRel(doc.id)))).toBe(false);
  });
});

describe('Astra #03 P1-08 / P1-09 conversion and cache-mode isolation', () => {
  it('shares one conversion and one text extraction for the same snapshot/page', async () => {
    const { root, store } = makeStore('p1-08');
    const pptPath = path.join(root, 'deck.ppt');
    fs.writeFileSync(pptPath, 'not a real ppt');
    const doc = makeDoc(root, 'doc-convert', pptPath, 1);
    let conversions = 0;
    let texts = 0;
    const renderer = new DocumentRenderer(store, {
      poolLimit: 1,
      commandLimit: 1,
      convert: async () => {
        conversions += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        fs.writeFileSync(path.join(root, 'converted.pdf'), '%PDF-1.4\n%%EOF\n');
        return { ok: true };
      },
      extractPageText: async () => {
        texts += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { text: 'TEXT', engine: 'stub' };
      }
    });
    const internals = renderer as unknown as {
      cachedConversion: (
        docId: string,
        version: string,
        sourcePath: string,
        signal: AbortSignal | undefined,
        generation: number
      ) => Promise<{ result: { ok: boolean }; convertedAbs: string; convertedRel: string }>;
    };
    const originalConversion = internals.cachedConversion.bind(renderer);
    const textDocument: DocumentRecord = {
      ...doc,
      convertedPdfPath: 'assets/docs/doc-convert/converted.pdf'
    };
    const textInternals = renderer as unknown as {
      getPageText: (
        doc: DocumentRecord,
        page: number,
        pdfAbs: string | null,
        mode?: string,
        generation?: number
      ) => Promise<{ text: string; engine: string }>;
    };
    const originalText = textInternals.getPageText.bind(renderer);
    const version = documentVersionFor(textDocument, 'full');
    await Promise.all([
      originalConversion(doc.id, version, pptPath, undefined, 0),
      originalConversion(doc.id, version, pptPath, undefined, 0),
      originalConversion(doc.id, version, pptPath, undefined, 0)
    ]);
    expect(conversions).toBe(1);
    await Promise.all([
      textInternals.getPageText(textDocument, 1, path.join(root, 'converted.pdf'), 'full', 0),
      textInternals.getPageText(textDocument, 1, path.join(root, 'converted.pdf'), 'full', 0),
      textInternals.getPageText(textDocument, 1, path.join(root, 'converted.pdf'), 'full', 0)
    ]);
    expect(texts).toBe(1);
    void originalText;
  });

  it('shares conversion plus PDF probing as one single-flight promise per doc/snapshot', async () => {
    const { root, store } = makeStore('p1-08-probe');
    const pptPath = path.join(root, 'deck.ppt');
    fs.writeFileSync(pptPath, 'not a real ppt');
    let conversions = 0;
    let probes = 0;
    const renderer = new DocumentRenderer(store, {
      poolLimit: 1,
      convert: async (_source, target) => {
        conversions += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, '%PDF-1.4\n%%EOF\n');
        return { ok: true };
      },
      probePdf: async () => {
        probes += 1;
        return { ok: true, pageCount: 2, engine: 'stub' };
      }
    });
    const [a, b, c] = await Promise.all([
      renderer.probeDocument({
        docId: 'doc-sf',
        filePath: pptPath,
        kind: 'ppt',
        version: 'abcdef123456'
      }),
      renderer.probeDocument({
        docId: 'doc-sf',
        filePath: pptPath,
        kind: 'ppt',
        version: 'abcdef123456'
      }),
      renderer.probeDocument({
        docId: 'doc-sf',
        filePath: pptPath,
        kind: 'ppt',
        version: 'abcdef123456'
      })
    ]);
    expect(a.ok && b.ok && c.ok).toBe(true);
    expect(conversions).toBe(1);
    expect(probes).toBe(1);
  });

  it('bounds concurrent external tools and cancels a queued command', async () => {
    setCommandBudgetLimit(1);
    try {
      let maxActive = 0;
      const sampler = setInterval(() => {
        maxActive = Math.max(maxActive, commandBudgetStats().active);
      }, 2);
      await Promise.all(
        [0, 1, 2].map(() =>
          runCommand(process.execPath, ['-e', 'setTimeout(() => {}, 80)'], { timeoutMs: 3_000 })
        )
      );
      clearInterval(sampler);
      expect(maxActive).toBe(1);
      expect(commandBudgetStats().limit).toBe(1);

      const first = runCommand(process.execPath, ['-e', 'setTimeout(() => {}, 120)'], {
        timeoutMs: 3_000
      });
      const controller = new AbortController();
      const queued = runCommand(process.execPath, ['-e', 'process.exit(0)'], {
        timeoutMs: 3_000,
        signal: controller.signal
      });
      controller.abort();
      await expect(queued).rejects.toThrow(/取消/);
      await first;
      expect(commandBudgetStats().pending).toBe(0);
    } finally {
      setCommandBudgetLimit(2);
    }
  }, 20_000);

  it('keeps preview and full-conversion caches in different namespaces', () => {
    const { store } = makeStore('p1-09');
    const source = { sourceFingerprint: 'fp-mode', kind: 'pptx' as const, convertedPdfPath: null };
    const previewVersion = documentVersionFor(source, 'preview');
    const fullVersion = documentVersionFor(
      { ...source, convertedPdfPath: 'converted.pdf', conversionRevision: 'a1' },
      'full'
    );
    const fullVersion2 = documentVersionFor(
      { ...source, convertedPdfPath: 'converted.pdf', conversionRevision: 'b2' },
      'full'
    );
    const textCardVersion = documentVersionFor(source, 'text-card');
    const preview = store.pageCacheRelPath('doc-mode', 1, previewVersion, 'preview');
    const full = store.pageCacheRelPath('doc-mode', 1, fullVersion, 'full');
    const textCard = store.pageCacheRelPath('doc-mode', 1, textCardVersion, 'text-card');
    expect(preview).not.toBe(full);
    expect(full).not.toBe(textCard);
    expect(fullVersion).not.toBe(fullVersion2);
    expect(fullVersion).toContain('-conv-a1');
    expect(previewVersion).toContain('-l2-preview-');
  });

  it('ignores old preview/XML caches after LibreOffice completes a full conversion', async () => {
    const { root, store } = makeStore('p1-09-upgrade');
    const pptxPath = path.join(root, 'upgrade.pptx');
    fs.writeFileSync(pptxPath, 'placeholder');
    const doc = {
      ...makeDoc(root, 'doc-upgrade', pptxPath, 2),
      kind: 'pptx' as const,
      sourceFingerprint: fileFingerprint(pptxPath) ?? 'fp-upgrade'
    };
    store.insertDocument(doc);
    const oldTextCardVersion = documentVersionFor(doc, 'text-card');
    const oldPreviewVersion = documentVersionFor(doc, 'preview');
    writeFileAtomic(
      store.resolveAsset(store.pageCacheRelPath(doc.id, 1, oldTextCardVersion, 'text-card')),
      makePng()
    );
    writeFileAtomic(
      store.resolveAsset(store.pageCacheRelPath(doc.id, 1, oldPreviewVersion, 'preview')),
      makePng()
    );
    writeFileAtomic(
      store.resolveAsset(store.pageRelPath(doc.id, 1, sourceSnapshotFor(doc))),
      makePng()
    );
    let fullRenders = 0;
    const renderer = new DocumentRenderer(store, {
      poolLimit: 1,
      convert: async (_source, target) => {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, '%PDF-1.4\n%%EOF\n');
        return { ok: true };
      },
      probePdf: async () => ({ ok: true, pageCount: 2, engine: 'stub' }),
      extractPageText: async () => ({ text: 'NEW_FULL_TEXT', engine: 'stub' })
    });
    const internals = renderer as unknown as {
      renderPdfPageImageNow: (...args: unknown[]) => Promise<unknown>;
    };
    internals.renderPdfPageImageNow = async (...args: unknown[]) => {
      fullRenders += 1;
      expect(String(args[3])).toContain('-l2-full-conv-');
      expect(String(args[4])).toContain('/full/pages/');
      return {
        ok: true,
        imageRelPath: String(args[4]),
        width: 32,
        height: 18,
        engine: 'full-new'
      };
    };
    const rendered = await renderer.renderPage(doc, 1);
    expect(rendered.ok).toBe(true);
    expect(fullRenders).toBe(1);
    expect(rendered.engine).toBe('full-new+stub');
    expect(rendered.pageText).toBe('NEW_FULL_TEXT');
    expect(rendered.sourceVersion).toContain('-l2-full-conv-');
    expect(rendered.imageRelPath).toContain('/full/pages/');
    const updated = store.getDocument(doc.id)!;
    expect(updated.convertedPdfPath).toBeTruthy();
    expect(updated.conversionRevision).toBeTruthy();
    expect(renderer.sourceVersionForDocument(updated)).toBe(rendered.sourceVersion);
    const convertedAbs = store.resolveAsset(updated.convertedPdfPath!);
    const beforeVersion = renderer.sourceVersionForDocument(updated);
    const beforeStat = fs.statSync(convertedAbs);
    const bumped = new Date(Date.now() + 5_000);
    fs.utimesSync(convertedAbs, bumped, bumped);
    expect(renderer.sourceVersionForDocument(updated)).toBe(beforeVersion);
    const changed = Buffer.from(fs.readFileSync(convertedAbs));
    changed[7] = changed[7] === 0x34 ? 0x35 : 0x34;
    fs.writeFileSync(convertedAbs, changed);
    fs.utimesSync(convertedAbs, beforeStat.atime, beforeStat.mtime);
    expect(renderer.sourceVersionForDocument(updated)).not.toBe(beforeVersion);
  });
});

describe('Astra #03 P1-10 / P2-02 / P2-03 resource and bbox guards', () => {
  it('rejects oversized PNG IHDR before decode and computes strict bbox intersection', () => {
    const huge = makePng(2, 2);
    huge.writeUInt32BE(MAX_PNG_DIMENSION + 1, 16);
    expect(readPngSize(huge)).toBeNull();
    expect(() => cropPngBuffer(huge, { x: 0, y: 0, width: 1, height: 1 })).toThrow(/IHDR|上限/);

    expect(normalizeBBox({ x: -0.5, y: 0, width: 0.25, height: 0.3 })).toEqual({
      ok: false,
      error: expect.stringContaining('没有交集')
    });
    expect(normalizeBBox({ x: -0.1, y: 0, width: 0.25, height: 0.3 })).toEqual({
      ok: true,
      bbox: expect.objectContaining({ x: 0, width: 0.15 })
    });
    expect(normalizeBBox({ x: 1, y: 0, width: 0.2, height: 0.2 }).ok).toBe(false);
    expect(MAX_PNG_PIXELS).toBeGreaterThan(0);

    const sparse = path.join(tmpRoot, 'oversized.png');
    const fd = fs.openSync(sparse, 'w');
    try {
      fs.writeFileSync(fd, makePng().subarray(0, 33));
      fs.ftruncateSync(fd, MAX_PNG_FILE_BYTES + 1);
    } finally {
      fs.closeSync(fd);
    }
    expect(readPngSizeFromFile(sparse)).toBeNull();
  });

  it('rejects oversized ZIP metadata and never leaves a write temp file on failure', () => {
    const entries = Array.from({ length: MAX_ZIP_ENTRIES + 1 }, (_, index) => ({
      name: `f${index}.txt`,
      data: Buffer.from('x')
    }));
    expect(() => listZipEntries(createZip(entries))).toThrow(/条目数/);

    const dir = path.join(tmpRoot, 'p2-03');
    fs.mkdirSync(dir, { recursive: true });
    const targetDir = path.join(dir, 'existing-dir');
    fs.mkdirSync(targetDir);
    expect(() => writeFileAtomic(targetDir, 'x')).toThrow();
    expect(fs.readdirSync(dir).filter((name) => name.includes('.tmp'))).toEqual([]);
  });

  it('limits PPTX inflation output even when the declared size lies', () => {
    const xml = '<p:sld><a:p><a:r><a:t>hello</a:t></a:r></a:p></p:sld>';
    const zip = createZip([{ name: 'ppt/slides/slide1.xml', data: Buffer.from(xml) }]);
    // Switch both headers/compressed payload to DEFLATE while understating the
    // declared output. Inflate must reject the actual output budget.
    const compressed = zlib.deflateRawSync(Buffer.from(xml));
    const nameLength = Buffer.byteLength('ppt/slides/slide1.xml');
    const localStart = 0;
    const dataStart = 30 + nameLength;
    const centralOffset = zip.readUInt32LE(zip.length - 6);
    const centralNameStart = centralOffset + 46;
    const eocdStart = zip.length - 22;
    const trailingLocal = zip.subarray(localStart, localStart + 30);
    trailingLocal.writeUInt16LE(8, 8);
    trailingLocal.writeUInt32LE(compressed.length, 18);
    trailingLocal.writeUInt32LE(5, 22);
    const localName = zip.subarray(30, dataStart);
    const central = Buffer.from(zip.subarray(centralOffset, eocdStart));
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(5, 24);
    const eocd = Buffer.from(zip.subarray(eocdStart));
    eocd.writeUInt32LE(central.length, 12);
    const patched = Buffer.concat([trailingLocal, localName, compressed, central, eocd]);
    const patchedLocalLength = 30 + nameLength + compressed.length;
    patched.writeUInt32LE(patchedLocalLength, patched.length - 6);
    void centralNameStart;
    expect(() => parsePptxSlidesFromBuffer(patched)).toThrow(/上限/);
  });

  it('rejects slides whose extracted text exceeds the per-slide hard cap', () => {
    const hugeText = 'x'.repeat(200_001);
    const xml = `<p:sld><a:p><a:r><a:t>${hugeText}</a:t></a:r></a:p></p:sld>`;
    const zip = createZip([{ name: 'ppt/slides/slide1.xml', data: Buffer.from(xml) }]);
    expect(() => parsePptxSlidesFromBuffer(zip)).toThrow(/文本超过上限/);
  });

  it('keeps the parsed-slide cache bounded and refreshes LRU order on hits', async () => {
    const { root, store } = makeStore('p1-10-lru');
    const renderer = new DocumentRenderer(store);
    const slideZip = createZip([
      {
        name: 'ppt/slides/slide1.xml',
        data: Buffer.from('<p:sld><a:p><a:r><a:t>LRU_SLIDE</a:t></a:r></a:p></p:sld>')
      }
    ]);
    const docs: DocumentRecord[] = [];
    for (let index = 0; index < MAX_PPTX_CACHE_ENTRIES + 1; index += 1) {
      const filePath = path.join(root, `lru-${index}.pptx`);
      fs.writeFileSync(filePath, slideZip);
      const doc: DocumentRecord = {
        ...makeDoc(root, `doc-lru-${index}`, filePath, 1),
        kind: 'pptx',
        sourceFingerprint: fileFingerprint(filePath) ?? `lru-${index}`
      };
      docs.push(doc);
    }
    const parseSlides = (
      renderer as unknown as {
        readPptxSlides: (doc: DocumentRecord) => {
          ok: boolean;
          slides?: Array<{ text: string }>;
        };
      }
    ).readPptxSlides.bind(renderer);
    for (let index = 0; index < MAX_PPTX_CACHE_ENTRIES; index += 1) {
      const parsed = parseSlides(docs[index]!);
      expect(parsed.ok).toBe(true);
      expect(parsed.slides?.[0]?.text).toContain('LRU_SLIDE');
    }
    const cache = (
      renderer as unknown as { pptxCache: Map<string, { slides: Array<{ text: string }> }> }
    ).pptxCache;
    expect(cache.size).toBe(MAX_PPTX_CACHE_ENTRIES);
    parseSlides(docs[0]!);
    parseSlides(docs[MAX_PPTX_CACHE_ENTRIES]!);
    expect(cache.size).toBe(MAX_PPTX_CACHE_ENTRIES);
    expect(cache.has('doc-lru-0')).toBe(true);
    expect(cache.has('doc-lru-1')).toBe(false);
  });
});
