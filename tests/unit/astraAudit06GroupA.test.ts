import crypto from 'node:crypto';
import type http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginKernelContext } from '../../src/core/contracts';
import { StudyStore } from '../../src/entities/store/studyStore';
import { readSafeRegularFile } from '../../src/entities/notes/safeFileRead';
import { resolveVaultAssetProtocolRequest } from '../../src/main/vaultAssetProtocol';
import { createReceiver } from '../../src/main/receiver';
import { cropPngFile, readPngSizeFromFile, writeFileAtomic } from '../../src/plugins/pdf-ppt/crop';
import { createPdfPptRoutes } from '../../src/plugins/pdf-ppt/routes';
import { PdfPptService } from '../../src/plugins/pdf-ppt/service';
import {
  DocumentRenderer,
  documentVersionFor,
  fileFingerprint
} from '../../src/plugins/pdf-ppt/renderer';
import { PdfPptStore } from '../../src/plugins/pdf-ppt/store';
import { createVideoDistillRoutes } from '../../src/plugins/video-distill/routes';
import { createFlashcardsRoutes } from '../../src/plugins/flashcards/routes';
import {
  excerptDraftTransition,
  renderedSnapshotMatchesTarget
} from '../../src/renderer/src/modules/PdfPptModule';
import type { DocumentPageRender, DocumentRecord, PdfPptApi } from '../../src/shared/pdfPpt';
import {
  renderUninstallSection,
  simulateManifestUninstall,
  validateUninstallManifestPath
} from '../../scripts/package-win.mjs';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
  for (const cleanup of cleanups.reverse()) {
    try {
      await cleanup();
    } catch {
      // best-effort test isolation
    }
  }
  cleanups.length = 0;
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makePng(width = 32, height = 18): Buffer {
  const png = new PNG({ width, height });
  png.data.fill(255);
  return PNG.sync.write(png);
}

function sameLengthPdf(marker: string): Buffer {
  return Buffer.from(`%PDF-1.4\n${marker.padEnd(64, 'x')}\n%%EOF\n`, 'utf8');
}

function createServiceContext(root: string): {
  ctx: PluginKernelContext;
  store: StudyStore;
  logs: Array<{ type: string; data?: object }>;
} {
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  cleanups.push(() => store.close());
  const logs: Array<{ type: string; data?: object }> = [];
  const ctx = {
    userDataDir: root,
    vaultRoot: path.join(root, 'vault'),
    store,
    getDay: () => '2026-12-28',
    log: (type: string, data?: object) => logs.push({ type, data }),
    events: { emit: () => undefined }
  } as unknown as PluginKernelContext;
  return { ctx, store, logs };
}

function createPdfStore(root: string): PdfPptStore {
  const store = new PdfPptStore({ dbPath: path.join(root, 'studydesk.db'), storeRoot: root });
  store.init();
  cleanups.push(() => store.close());
  return store;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('Astra #06 P0-02 — PDF/PPT content-hashed snapshots', () => {
  it('hashes same-size same-mtime replacements by SHA-256 and rejects stale excerpt saves with zero writes', async () => {
    const root = tempDir('sd-audit06-p0-02-');
    const { ctx } = createServiceContext(root);
    const pdfPath = path.join(root, 'lecture.pdf');
    const bytesA = sameLengthPdf('CONTENT-A');
    const bytesB = sameLengthPdf('CONTENT-B');
    const fixed = new Date('2026-01-02T03:04:05.000Z');
    fs.writeFileSync(pdfPath, bytesA);
    fs.utimesSync(pdfPath, fixed, fixed);
    const beforeStat = fs.statSync(pdfPath);
    const fpA = fileFingerprint(pdfPath);
    expect(fpA).toBe(crypto.createHash('sha256').update(bytesA).digest('hex'));

    fs.writeFileSync(pdfPath, bytesB);
    fs.utimesSync(pdfPath, fixed, fixed);
    const afterStat = fs.statSync(pdfPath);
    expect(afterStat.size).toBe(beforeStat.size);
    expect(Math.trunc(afterStat.mtimeMs)).toBe(Math.trunc(beforeStat.mtimeMs));
    const fpB = fileFingerprint(pdfPath);
    expect(fpB).toBe(crypto.createHash('sha256').update(bytesB).digest('hex'));
    expect(fpB).not.toBe(fpA);

    fs.writeFileSync(pdfPath, bytesA);
    fs.utimesSync(pdfPath, fixed, fixed);
    const service = new PdfPptService();
    service.setContext(ctx);
    cleanups.push(() => service.dispose());
    const state = (
      service as unknown as { state: { store: PdfPptStore; renderer: DocumentRenderer } }
    ).state;
    const doc = state.store.insertDocument({
      id: 'doc-p0-02',
      kind: 'pdf',
      title: 'p0-02',
      subject: '',
      filePath: pdfPath,
      convertedPdfPath: null,
      pageCount: 1,
      lastPage: 1,
      createdAt: fixed.toISOString(),
      updatedAt: fixed.toISOString(),
      sourceFingerprint: fpA
    });
    const versionA = state.renderer.sourceVersionForDocument(doc);
    state.renderer.probeDocument = async () => ({
      ok: true,
      pageCount: 1,
      convertedPdfPath: null,
      engine: 'stub',
      previewOnly: false,
      pageCountUnknown: false
    });

    fs.writeFileSync(pdfPath, bytesB);
    fs.utimesSync(pdfPath, fixed, fixed);
    const saved = await service.saveExcerpt({
      docId: doc.id,
      page: 1,
      bbox: { x: 0, y: 0, width: 1, height: 1 },
      expectedSourceVersion: versionA,
      quoteText: ''
    });
    expect(saved.ok).toBe(false);
    expect(saved.reloadRequired).toBe(true);
    expect(state.store.listExcerpts(doc.id)).toHaveLength(0);
    expect(fs.existsSync(state.store.resolveAsset(state.store.docDirRel(doc.id)))).toBe(false);
  });

  it('rejects a same-size replacement during region extraction and never persists the mixed snapshot', async () => {
    const root = tempDir('sd-audit06-p0-02-region-');
    const { ctx } = createServiceContext(root);
    const pdfPath = path.join(root, 'region.pdf');
    const fixed = new Date('2026-01-02T03:04:05.000Z');
    const bytesA = sameLengthPdf('REGION-A');
    const bytesB = sameLengthPdf('REGION-B');
    fs.writeFileSync(pdfPath, bytesA);
    fs.utimesSync(pdfPath, fixed, fixed);
    const service = new PdfPptService();
    service.setContext(ctx);
    cleanups.push(() => service.dispose());
    const state = (
      service as unknown as { state: { store: PdfPptStore; renderer: DocumentRenderer } }
    ).state;
    const doc = state.store.insertDocument({
      id: 'doc-region-race',
      kind: 'pdf',
      title: 'race',
      subject: '',
      filePath: pdfPath,
      convertedPdfPath: null,
      pageCount: 1,
      lastPage: 1,
      createdAt: fixed.toISOString(),
      updatedAt: fixed.toISOString(),
      sourceFingerprint: fileFingerprint(pdfPath)
    });
    const versionA = state.renderer.sourceVersionForDocument(doc);
    const imageRel = `assets/docs/${doc.id}/pages/page-1.png`;
    writeFileAtomic(state.store.resolveAsset(imageRel), makePng());
    state.renderer.ensurePagePng = async () => ({
      ok: true,
      page: 1,
      pageCount: 1,
      width: 32,
      height: 18,
      imageRelPath: imageRel,
      imageDataUrl: null,
      pageText: 'PAGE-A',
      engine: 'stub',
      sourceVersion: versionA
    });
    state.renderer.extractRegionText = async () => {
      fs.writeFileSync(pdfPath, bytesB);
      fs.utimesSync(pdfPath, fixed, fixed);
      return { text: 'REGION-FROM-B', engine: 'stub' };
    };

    const saved = await service.saveExcerpt({
      docId: doc.id,
      page: 1,
      bbox: { x: 0, y: 0, width: 0.5, height: 0.5 },
      expectedSourceVersion: versionA,
      quoteText: ''
    });
    expect(saved.ok).toBe(false);
    expect(saved.reloadRequired).toBe(true);
    expect(state.store.listExcerpts(doc.id)).toHaveLength(0);
    const docDir = state.store.resolveAsset(state.store.docDirRel(doc.id));
    expect(fs.readdirSync(docDir).filter((name) => name.startsWith('exc-'))).toEqual([]);
  });

  it('rejects mid-extraction page text replacement without publishing a cache, and hashes converted PDFs', async () => {
    const root = tempDir('sd-audit06-p0-02-text-');
    const store = createPdfStore(root);
    const pdfPath = path.join(root, 'text.pdf');
    const fixed = new Date('2026-01-02T03:04:05.000Z');
    const bytesA = sameLengthPdf('TEXT-A');
    const bytesB = sameLengthPdf('TEXT-B');
    fs.writeFileSync(pdfPath, bytesA);
    fs.utimesSync(pdfPath, fixed, fixed);
    const doc: DocumentRecord = {
      id: 'doc-text-race',
      kind: 'pdf',
      title: 'text-race',
      subject: '',
      filePath: pdfPath,
      convertedPdfPath: null,
      pageCount: 1,
      lastPage: 1,
      excerptCount: 0,
      createdAt: fixed.toISOString(),
      updatedAt: fixed.toISOString(),
      sourceFingerprint: fileFingerprint(pdfPath)
    };
    const versionA = documentVersionFor(doc, 'full');
    let extractorCalls = 0;
    const renderer = new DocumentRenderer(store, {
      extractPageText: async () => {
        extractorCalls += 1;
        fs.writeFileSync(pdfPath, bytesB);
        fs.utimesSync(pdfPath, fixed, fixed);
        return { text: 'MIXED_TEXT', engine: 'stub' };
      }
    });
    const internals = renderer as unknown as {
      renderPdfPageImageNow: (...args: unknown[]) => Promise<unknown>;
    };
    internals.renderPdfPageImageNow = async () => ({
      ok: true,
      imageRelPath: `assets/docs/${doc.id}/pages/page-1.png`,
      width: 32,
      height: 18,
      engine: 'stub'
    });
    const rendered = await renderer.renderPage(doc, 1);
    expect(extractorCalls).toBe(1);
    expect(rendered.ok).toBe(false);
    expect(rendered.reloadRequired).toBe(true);
    expect(rendered.pageText).not.toContain('MIXED_TEXT');
    expect(
      fs.existsSync(store.resolveAsset(store.pageTextCacheRelPath(doc.id, 1, versionA, 'full')))
    ).toBe(false);

    const convertedPath = path.join(root, 'converted.pdf');
    const convertedDoc: DocumentRecord = {
      ...doc,
      id: 'doc-converted-hash',
      kind: 'ppt',
      convertedPdfPath: 'converted.pdf',
      sourceFingerprint: fileFingerprint(pdfPath)
    };
    fs.writeFileSync(convertedPath, bytesA);
    fs.utimesSync(convertedPath, fixed, fixed);
    const v1 = renderer.sourceVersionForDocument(convertedDoc, 'full');
    const bumped = new Date(fixed.getTime() + 5000);
    fs.utimesSync(convertedPath, bumped, bumped);
    expect(renderer.sourceVersionForDocument(convertedDoc, 'full')).toBe(v1);
    fs.writeFileSync(convertedPath, bytesB);
    fs.utimesSync(convertedPath, fixed, fixed);
    expect(renderer.sourceVersionForDocument(convertedDoc, 'full')).not.toBe(v1);
  });

  it('freezes A→B→A into one private snapshot for page text and region extraction, then cleans up', async () => {
    const root = tempDir('sd-audit07-p0-02-aba-');
    const store = createPdfStore(root);
    const pdfPath = path.join(root, 'aba.pdf');
    const fixed = new Date('2026-01-02T03:04:05.000Z');
    const bytesA = sameLengthPdf('ABA-CONTENT-A');
    const bytesB = sameLengthPdf('ABA-CONTENT-B');
    fs.writeFileSync(pdfPath, bytesA);
    fs.utimesSync(pdfPath, fixed, fixed);
    const doc: DocumentRecord = {
      id: 'doc-ba-aba',
      kind: 'pdf',
      title: 'aba',
      subject: '',
      filePath: pdfPath,
      convertedPdfPath: null,
      pageCount: 1,
      lastPage: 1,
      excerptCount: 0,
      createdAt: fixed.toISOString(),
      updatedAt: fixed.toISOString(),
      sourceFingerprint: fileFingerprint(pdfPath)
    };
    const versionA = documentVersionFor(doc, 'full');
    const snapshotPaths: string[] = [];
    const flipOriginal = (): void => {
      fs.writeFileSync(pdfPath, bytesB);
      fs.utimesSync(pdfPath, fixed, fixed);
      fs.writeFileSync(pdfPath, bytesA);
      fs.utimesSync(pdfPath, fixed, fixed);
    };
    const renderer = new DocumentRenderer(store, {
      extractPageText: async (snapshotPath) => {
        snapshotPaths.push(snapshotPath);
        const body = fs.readFileSync(snapshotPath, 'utf8');
        flipOriginal();
        return { text: body.includes('ABA-CONTENT-A') ? 'TEXT-A' : 'TEXT-B', engine: 'stub' };
      },
      extractRegionText: async (snapshotPath) => {
        snapshotPaths.push(snapshotPath);
        const body = fs.readFileSync(snapshotPath, 'utf8');
        flipOriginal();
        return { text: body.includes('ABA-CONTENT-A') ? 'REGION-A' : 'REGION-B', engine: 'stub' };
      }
    });
    const internals = renderer as unknown as {
      renderPdfPageImageNow: (...args: unknown[]) => Promise<unknown>;
    };
    internals.renderPdfPageImageNow = async () => ({
      ok: true,
      imageRelPath: `assets/docs/${doc.id}/pages/page-1.png`,
      width: 32,
      height: 18,
      engine: 'stub'
    });

    const rendered = await renderer.renderPage(doc, 1);
    expect(rendered.ok).toBe(true);
    expect(rendered.pageText).toBe('TEXT-A');
    expect(snapshotPaths[0]).toBeDefined();
    expect(snapshotPaths[0]).not.toBe(pdfPath);
    expect(fs.existsSync(snapshotPaths[0]!)).toBe(false);

    const region = await renderer.extractRegionText(
      doc,
      1,
      { x: 0, y: 0, width: 0.5, height: 0.5 },
      versionA
    );
    expect(region.text).toBe('REGION-A');
    expect(snapshotPaths[1]).toBeDefined();
    expect(snapshotPaths[1]).not.toBe(pdfPath);
    expect(fs.existsSync(snapshotPaths[1]!)).toBe(false);

    // If B is present when the extraction starts, version A must be refused.
    fs.writeFileSync(pdfPath, bytesB);
    fs.utimesSync(pdfPath, fixed, fixed);
    const callsBefore = snapshotPaths.length;
    await expect(
      renderer.extractRegionText(doc, 1, { x: 0, y: 0, width: 0.5, height: 0.5 }, versionA)
    ).rejects.toThrow();
    expect(snapshotPaths.length).toBe(callsBefore);
  });

  it('never mixes cached A image with B quote text when the source flips A→B→A mid-extract', async () => {
    const root = tempDir('sd-audit07-p0-02-save-aba-');
    const { ctx } = createServiceContext(root);
    const pdfPath = path.join(root, 'save-aba.pdf');
    const fixed = new Date('2026-01-02T03:04:05.000Z');
    const bytesA = sameLengthPdf('SAVE-ABA-A');
    const bytesB = sameLengthPdf('SAVE-ABA-B');
    fs.writeFileSync(pdfPath, bytesA);
    fs.utimesSync(pdfPath, fixed, fixed);
    const service = new PdfPptService();
    service.setContext(ctx);
    cleanups.push(() => service.dispose());
    const state = (
      service as unknown as { state: { store: PdfPptStore; renderer: DocumentRenderer } }
    ).state;
    const doc = state.store.insertDocument({
      id: 'doc-save-aba',
      kind: 'pdf',
      title: 'save-aba',
      subject: '',
      filePath: pdfPath,
      convertedPdfPath: null,
      pageCount: 1,
      lastPage: 1,
      createdAt: fixed.toISOString(),
      updatedAt: fixed.toISOString(),
      sourceFingerprint: fileFingerprint(pdfPath)
    });
    const versionA = state.renderer.sourceVersionForDocument(doc);
    let snapshotUsed: string | null = null;
    const renderer = new DocumentRenderer(state.store, {
      extractRegionText: async (snapshotPath) => {
        snapshotUsed = snapshotPath;
        const body = fs.readFileSync(snapshotPath, 'utf8');
        // The tool read its snapshot while the mutable original flips A→B→A.
        fs.writeFileSync(pdfPath, bytesB);
        fs.utimesSync(pdfPath, fixed, fixed);
        fs.writeFileSync(pdfPath, bytesA);
        fs.utimesSync(pdfPath, fixed, fixed);
        return {
          text: body.includes('SAVE-ABA-A') ? 'REGION-A' : 'REGION-B',
          engine: 'stub'
        };
      }
    });
    state.renderer = renderer;
    const imageRel = `assets/docs/${doc.id}/pages/page-1.png`;
    writeFileAtomic(state.store.resolveAsset(imageRel), makePng());
    renderer.ensurePagePng = async () => ({
      ok: true,
      page: 1,
      pageCount: 1,
      width: 32,
      height: 18,
      imageRelPath: imageRel,
      imageDataUrl: null,
      pageText: 'PAGE-A',
      engine: 'stub',
      sourceVersion: versionA
    });

    const saved = await service.saveExcerpt({
      docId: doc.id,
      page: 1,
      bbox: { x: 0, y: 0, width: 0.5, height: 0.5 },
      expectedSourceVersion: versionA,
      quoteText: ''
    });
    expect(saved.ok).toBe(true);
    expect(saved.excerpt?.quoteText).toBe('REGION-A');
    expect(saved.excerpt?.quoteText).not.toContain('REGION-B');
    expect(snapshotUsed).toBeTruthy();
    expect(snapshotUsed).not.toBe(pdfPath);
    expect(fs.existsSync(snapshotUsed!)).toBe(false);
  });
});

describe('Astra #06 P0-03 — extension live credential query and lossless pending audio', () => {
  interface OffscreenHarness {
    send: (message: Record<string, unknown>) => Promise<Record<string, unknown>>;
    setConfigSequence: (responses: Array<Record<string, unknown> | Error>) => void;
    configQueries: () => number;
    wsUrls: string[];
    fetchTokens: string[];
    setFetchMode: (mode: 'ok' | 'fail') => void;
    emitChunk: (text: string) => void;
  }

  async function createRuntimeOnlyOffscreen(initialToken: string): Promise<OffscreenHarness> {
    vi.resetModules();
    const listeners: Array<
      (message: unknown, sender: unknown, sendResponse: (response: unknown) => void) => unknown
    > = [];
    const wsUrls: string[] = [];
    const fetchTokens: string[] = [];
    const configResponses: Array<Record<string, unknown> | Error> = [];
    let configQueryCount = 0;
    let fetchMode: 'ok' | 'fail' = 'fail';
    const recorders: Array<{
      state: string;
      mimeType: string;
      ondataavailable: ((event: { data: Blob }) => void) | null;
      onstop: (() => void) | null;
      start: () => void;
      stop: () => void;
    }> = [];

    class TestMediaRecorder {
      static isTypeSupported(): boolean {
        return true;
      }
      state = 'inactive';
      mimeType: string;
      ondataavailable: ((event: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      constructor(_stream: unknown, options?: { mimeType?: string }) {
        this.mimeType = options?.mimeType || 'audio/webm;codecs=opus';
        recorders.push(this);
      }
      start(): void {
        this.state = 'recording';
      }
      stop(): void {
        if (this.state === 'inactive') return;
        this.state = 'inactive';
        queueMicrotask(() => this.onstop?.());
      }
    }

    class TestWebSocket {
      readyState = 0;
      bufferedAmount = 0;
      onmessage: ((event: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((event: { code: number }) => void) | null = null;
      constructor(readonly url: string) {
        wsUrls.push(url);
        queueMicrotask(() => this.onerror?.());
      }
      send(): void {
        // WS always fails in these credential-path tests.
      }
      close(): void {
        this.readyState = 3;
      }
    }

    const track = {
      kind: 'audio',
      readyState: 'live',
      muted: false,
      enabled: true,
      addEventListener: () => undefined,
      getSettings: () => ({ sampleRate: 48000 }),
      stop() {
        this.readyState = 'ended';
      }
    };
    const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
    class TestAudioContext {
      state = 'running';
      sampleRate = 48000;
      destination = {};
      createMediaStreamSource() {
        return { connect: () => undefined, disconnect: () => undefined };
      }
      async resume() {
        this.state = 'running';
      }
      async close() {
        this.state = 'closed';
      }
    }

    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => stream } });
    vi.stubGlobal('MediaRecorder', TestMediaRecorder);
    vi.stubGlobal('AudioContext', TestAudioContext);
    vi.stubGlobal('WebSocket', TestWebSocket);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: unknown, init?: { headers?: Record<string, string> }) => {
        const token = init?.headers?.['x-studydesk-token'];
        if (typeof token === 'string') fetchTokens.push(token);
        return fetchMode === 'ok'
          ? {
              ok: true,
              status: 200,
              text: async () => JSON.stringify({ ok: true, cardId: 'audio-binary' })
            }
          : {
              ok: false,
              status: 503,
              text: async () => JSON.stringify({ ok: false, error: 'offline' })
            };
      })
    );
    vi.stubGlobal('chrome', {
      runtime: {
        onMessage: {
          addListener: (
            fn: (
              message: unknown,
              sender: unknown,
              sendResponse: (response: unknown) => void
            ) => unknown
          ) => {
            listeners.push(fn);
          }
        },
        sendMessage: async (message: { type?: string }) => {
          if (message && message.type === 'SD_BG_GET_UPLOAD_CONFIG') {
            configQueryCount += 1;
            const next = configResponses.shift();
            if (next instanceof Error) throw next;
            return next ?? { ok: false, code: 'unpaired', error: 'not paired' };
          }
          return { ok: true };
        }
      }
    });

    await import('../../extension/offscreen.js');
    const send = (message: Record<string, unknown>): Promise<Record<string, unknown>> =>
      new Promise((resolve) => {
        const listener = listeners[0];
        if (!listener) {
          resolve({ ok: false, error: 'no offscreen listener' });
          return;
        }
        listener({ target: 'offscreen', ...message }, {}, (response: unknown) =>
          resolve((response ?? {}) as Record<string, unknown>)
        );
      });
    const started = await send({
      type: 'SD_OFFSCREEN_START',
      streamId: 'stream-runtime',
      tabId: 7,
      label: 'runtime-only-audio',
      ownerId: 'owner-runtime',
      operationId: 'op-runtime',
      segmentOperationIdPrefix: 'op-runtime',
      meta: { sessionId: 'runtime-session', url: 'https://example.test', title: 'P1', t: 1 },
      config: { receiverUrl: 'http://127.0.0.1:47821', token: initialToken }
    });
    expect(started.ok).toBe(true);
    return {
      send,
      setConfigSequence: (responses) => {
        configResponses.splice(0, configResponses.length, ...responses);
      },
      configQueries: () => configQueryCount,
      wsUrls,
      fetchTokens,
      setFetchMode: (mode) => {
        fetchMode = mode;
      },
      emitChunk: (text) => {
        const recorder = recorders[recorders.length - 1];
        if (!recorder) throw new Error('no recorder');
        recorder.ondataavailable?.({ data: new Blob([text], { type: recorder.mimeType }) });
      }
    };
  }

  async function stopAndReadPending(harness: OffscreenHarness): Promise<Record<string, unknown>> {
    harness.emitChunk('AUDIO-DATA');
    return harness.send({
      type: 'SD_OFFSCREEN_STOP',
      ownerId: 'owner-runtime',
      finalMetaPatch: { captions: [], captionIntervals: [] }
    });
  }

  it('runtime-only: queries background before WS and again before the HTTP fallback', async () => {
    const harness = await createRuntimeOnlyOffscreen('enqueue-old-token');
    const liveConfig = {
      ok: true,
      config: { receiverUrl: 'http://127.0.0.1:47821', token: 'runtime-live-token' }
    };
    harness.setConfigSequence([liveConfig, liveConfig]);
    harness.setFetchMode('ok');
    const stopped = await stopAndReadPending(harness);
    expect(stopped.ok).toBe(true);
    expect(Number(stopped.pendingUploads)).toBe(0);
    expect(harness.configQueries()).toBeGreaterThanOrEqual(2);
    expect(harness.wsUrls).toHaveLength(1);
    expect(harness.wsUrls[0]).toContain(encodeURIComponent('runtime-live-token'));
    expect(harness.wsUrls[0]).not.toContain('enqueue-old-token');
    expect(harness.fetchTokens).toEqual(['runtime-live-token']);
  });

  it('cleared/unpaired: query failure or missing token sends nothing and keeps the blob queued', async () => {
    const harness = await createRuntimeOnlyOffscreen('old-token');
    harness.setConfigSequence([
      new Error('service worker unavailable'),
      new Error('service worker unavailable'),
      new Error('service worker unavailable'),
      new Error('service worker unavailable'),
      new Error('service worker unavailable'),
      { ok: false, code: 'unpaired' }
    ]);
    harness.setFetchMode('ok');
    const stopped = await stopAndReadPending(harness);
    expect(stopped.ok).toBe(false);
    expect(Number(stopped.pendingUploads)).toBeGreaterThanOrEqual(1);
    expect(harness.wsUrls).toHaveLength(0);
    expect(harness.fetchTokens).toHaveLength(0);

    harness.setConfigSequence([{ ok: false, code: 'unpaired' }]);
    const retried = await harness.send({ type: 'SD_OFFSCREEN_RETRY_PENDING' });
    expect(Number(retried.succeeded)).toBe(0);
    expect(Number(retried.pendingUploads)).toBeGreaterThanOrEqual(1);
    expect(harness.wsUrls).toHaveLength(0);
    expect(harness.fetchTokens).toHaveLength(0);
  });

  it('changed port: refuses cross-target sends and keeps first-attempt audio in the pending queue', async () => {
    const harness = await createRuntimeOnlyOffscreen('port-a-token');
    harness.setConfigSequence([
      {
        ok: true,
        config: { receiverUrl: 'http://127.0.0.1:47999', token: 'port-b-token' }
      },
      {
        ok: true,
        config: { receiverUrl: 'http://127.0.0.1:47999', token: 'port-b-token' }
      },
      {
        ok: true,
        config: { receiverUrl: 'http://127.0.0.1:47999', token: 'port-b-token' }
      },
      {
        ok: true,
        config: { receiverUrl: 'http://127.0.0.1:47999', token: 'port-b-token' }
      }
    ]);
    harness.setFetchMode('ok');
    const stopped = await stopAndReadPending(harness);
    expect(stopped.ok).toBe(false);
    expect(Number(stopped.pendingUploads)).toBeGreaterThanOrEqual(1);
    expect(harness.wsUrls).toHaveLength(0);
    expect(harness.fetchTokens).toHaveLength(0);
    const retried = await harness.send({ type: 'SD_OFFSCREEN_RETRY_PENDING' });
    expect(Number(retried.succeeded)).toBe(0);
    expect(Number(retried.pendingUploads)).toBeGreaterThanOrEqual(1);
    expect(harness.wsUrls).toHaveLength(0);
    expect(harness.fetchTokens).toHaveLength(0);
  });

  it('same port token rotation: uses the live token for WS and re-queries before HTTP fallback', async () => {
    const harness = await createRuntimeOnlyOffscreen('old-port-token');
    harness.setConfigSequence([
      {
        ok: true,
        config: { receiverUrl: 'http://127.0.0.1:47821', token: 'rotated-ws-token' }
      },
      {
        ok: true,
        config: { receiverUrl: 'http://127.0.0.1:47821', token: 'rotated-http-token' }
      }
    ]);
    harness.setFetchMode('ok');
    const stopped = await stopAndReadPending(harness);
    expect(stopped.ok).toBe(true);
    expect(Number(stopped.pendingUploads)).toBe(0);
    expect(harness.configQueries()).toBeGreaterThanOrEqual(2);
    expect(harness.wsUrls[0]).toContain(encodeURIComponent('rotated-ws-token'));
    expect(harness.fetchTokens).toEqual(['rotated-http-token']);
    expect([...harness.wsUrls, ...harness.fetchTokens].join('\n')).not.toContain('old-port-token');
  });

  it('background returns live settings only to the offscreen requester', async () => {
    vi.resetModules();
    const listeners: Array<
      (message: unknown, sender: unknown, sendResponse: (response: unknown) => void) => unknown
    > = [];
    const store: Record<string, unknown> = {
      sd_settings: {
        receiverUrl: 'http://127.0.0.1:47821',
        token: 'live-background-token'
      }
    };
    vi.stubGlobal('chrome', {
      runtime: {
        id: 'test-extension-id',
        onMessage: {
          addListener: (
            fn: (
              message: unknown,
              sender: unknown,
              sendResponse: (response: unknown) => void
            ) => unknown
          ) => {
            listeners.push(fn);
          }
        },
        onInstalled: { addListener: () => undefined },
        onStartup: { addListener: () => undefined },
        getContexts: async () => [],
        sendMessage: async () => ({ ok: true })
      },
      tabs: {
        onUpdated: { addListener: () => undefined },
        onRemoved: { addListener: () => undefined },
        query: async () => [],
        get: async () => {
          throw new Error('no tab');
        },
        sendMessage: async () => ({ ok: true })
      },
      windows: { get: async () => ({ focused: true }) },
      scripting: { executeScript: async () => [{ result: null }] },
      action: {
        setBadgeText: async () => undefined,
        setBadgeBackgroundColor: async () => undefined,
        setTitle: async () => undefined
      },
      commands: { onCommand: { addListener: () => undefined } },
      storage: {
        local: {
          get: async (key: string) => ({ [key]: store[key] }),
          set: async (patch: Record<string, unknown>) => {
            Object.assign(store, patch);
          }
        }
      }
    });
    await import('../../extension/background.js');
    const listener = listeners[0];
    expect(listener).toBeTruthy();
    const ask = (sender: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        listener?.({ type: 'SD_BG_GET_UPLOAD_CONFIG' }, sender, (response: unknown) =>
          resolve((response ?? {}) as Record<string, unknown>)
        );
      });
    const offscreen = await ask({
      url: 'chrome-extension://test-extension-id/offscreen.html'
    });
    expect(offscreen).toEqual({
      ok: true,
      config: {
        receiverUrl: 'http://127.0.0.1:47821',
        token: 'live-background-token'
      }
    });
    const popup = await ask({
      url: 'chrome-extension://test-extension-id/popup.html'
    });
    expect(popup).toMatchObject({ ok: false, code: 'forbidden' });
    store.sd_settings = {
      receiverUrl: 'http://127.0.0.1:47821',
      token: ''
    };
    const unpaired = await ask({
      url: 'chrome-extension://test-extension-id/offscreen.html'
    });
    expect(unpaired).toMatchObject({ ok: false, code: 'unpaired' });
  });
});

describe('Astra #06 P1-05 — canonical vault containment and bounded descriptor reads', () => {
  it('carries the canonical root through the shared reader and rejects a post-check parent swap', () => {
    const base = tempDir('sd-audit06-vault-root-');
    const outside = tempDir('sd-audit06-vault-outside-');
    const root = path.join(base, 'vault');
    fs.mkdirSync(root, { recursive: true });
    const png = makePng(4, 4);
    fs.writeFileSync(path.join(root, 'pic.png'), png);
    fs.writeFileSync(path.join(outside, 'pic.png'), png);
    const pinnedRoot = fs.realpathSync(root);
    const outsideReal = fs.realpathSync(outside);
    const photoPath = path.join(pinnedRoot, 'pic.png');
    const backupRoot = path.join(base, 'vault-backup');
    let swapped = false;
    const realRealpath = fs.realpathSync.bind(fs);
    vi.spyOn(fs, 'realpathSync').mockImplementation(((target: fs.PathLike, options?: unknown) => {
      const result = realRealpath(target, options as never);
      if (!swapped && String(target) === photoPath) {
        swapped = true;
        fs.renameSync(pinnedRoot, backupRoot);
        fs.symlinkSync(outsideReal, pinnedRoot, 'dir');
      }
      return result;
    }) as typeof fs.realpathSync);
    try {
      const result = resolveVaultAssetProtocolRequest('studydesk-asset://vault-file/pic.png', {
        getVaultRoot: () => root,
        getStoreRoot: () => path.join(base, 'store'),
        resolveLegacyStoreTarget: () => ({ legacy: true })
      });
      expect(swapped).toBe(true);
      expect(result).toEqual({ status: 403 });
    } finally {
      try {
        fs.unlinkSync(pinnedRoot);
      } catch {
        // ignore
      }
      try {
        fs.renameSync(backupRoot, pinnedRoot);
      } catch {
        // ignore
      }
    }
  });

  it('allows zero-byte Markdown only when allowEmpty is explicit while images stay non-empty', () => {
    const root = tempDir('sd-audit06-empty-');
    const empty = path.join(root, 'empty.md');
    fs.writeFileSync(empty, '');
    expect(readSafeRegularFile(empty, { maxBytes: 32 })).toMatchObject({
      ok: false,
      reason: 'empty'
    });
    const read = readSafeRegularFile(empty, { maxBytes: 32, allowEmpty: true });
    expect(read).toMatchObject({ ok: true });
    if (read.ok) expect(read.data).toHaveLength(0);

    const vault = path.join(root, 'vault');
    fs.mkdirSync(vault);
    fs.writeFileSync(path.join(vault, 'empty.png'), '');
    expect(
      resolveVaultAssetProtocolRequest('studydesk-asset://vault-file/empty.png', {
        getVaultRoot: () => vault,
        getStoreRoot: () => path.join(root, 'store'),
        resolveLegacyStoreTarget: () => ({ legacy: true })
      })
    ).toEqual({ status: 403 });
  });

  it('rejects growth and non-regular files during cropPngFile bounded descriptor reads', () => {
    const root = tempDir('sd-audit06-crop-');
    const source = path.join(root, 'page.png');
    const target = path.join(root, 'crop.png');
    fs.writeFileSync(source, makePng(8, 8));
    expect(cropPngFile(source, { x: 0, y: 0, width: 0.5, height: 0.5 }, target)).toMatchObject({
      width: 4,
      height: 4
    });

    const realRead = fs.readSync.bind(fs);
    let appended = false;
    vi.spyOn(fs, 'readSync').mockImplementation(((
      fd: number,
      buffer: NodeJS.ArrayBufferView,
      offset?: number | null,
      length?: number | null,
      position?: number | bigint | null
    ) => {
      const count = realRead(fd, buffer, offset as number, length as number, position as number);
      if (!appended) {
        appended = true;
        fs.appendFileSync(source, Buffer.from([0]));
      }
      return count;
    }) as typeof fs.readSync);
    expect(() => cropPngFile(source, { x: 0, y: 0, width: 0.5, height: 0.5 }, target)).toThrow(
      /读取页面图片失败/
    );
    vi.restoreAllMocks();

    expect(readPngSizeFromFile(root)).toBeNull();
    expect(() => cropPngFile(root, { x: 0, y: 0, width: 0.5, height: 0.5 }, target)).toThrow(
      /读取页面图片失败/
    );
  });
});

describe('Astra #06 P1-06 — plugin routes and receiver 5xx redaction', () => {
  function mockRequest(method: string, body?: string): http.IncomingMessage {
    return {
      method,
      async *[Symbol.asyncIterator]() {
        if (body !== undefined) yield Buffer.from(body);
      }
    } as unknown as http.IncomingMessage;
  }

  function mockResponse(): {
    res: http.ServerResponse;
    state: { status: number; body: string };
  } {
    const state = { status: 0, body: '' };
    let headersSent = false;
    let writableEnded = false;
    const res = {
      get headersSent() {
        return headersSent;
      },
      get writableEnded() {
        return writableEnded;
      },
      writeHead(status: number) {
        state.status = status;
        headersSent = true;
        return this;
      },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) state.body += chunk.toString();
        writableEnded = true;
        return this;
      }
    } as unknown as http.ServerResponse;
    return { res, state };
  }

  const SENSITIVE =
    'Authorization: Bearer route-bearer-secret ?token=route-query-secret /Users/example/private/secret.pdf C:\\Users\\example\\private\\secret.pdf';

  it('keeps PDF, video-distill and flashcards route 5xx bodies and logs free of secrets and paths', async () => {
    const secretError = new Error(`synthetic ${SENSITIVE}`);
    const logs: string[] = [];
    const ctx = {
      log: (type: string, data?: object) => logs.push(JSON.stringify({ type, data })),
      tasks: {
        listTasks: () => {
          throw secretError;
        }
      }
    } as unknown as PluginKernelContext;

    const pdfService = {
      listDocuments: async () => {
        throw secretError;
      }
    } as unknown as PdfPptApi;
    const pdfRoute = createPdfPptRoutes(pdfService, ctx);
    const pdfRes = mockResponse();
    expect(
      await pdfRoute(mockRequest('GET'), pdfRes.res, new URL('http://127.0.0.1/api/pdf/documents'))
    ).toBe(true);
    expect(pdfRes.state.status).toBe(500);
    expect(JSON.parse(pdfRes.state.body)).toEqual({
      ok: false,
      error: 'internal server error',
      code: 'internal_error'
    });

    const videoRoute = createVideoDistillRoutes(
      {} as unknown as Parameters<typeof createVideoDistillRoutes>[0],
      ctx
    );
    const videoRes = mockResponse();
    expect(
      await videoRoute(mockRequest('GET'), videoRes.res, new URL('http://127.0.0.1/api/tasks'))
    ).toBe(true);
    expect(videoRes.state.status).toBe(500);
    expect(JSON.parse(videoRes.state.body)).toEqual({
      ok: false,
      error: 'internal server error',
      code: 'internal_error'
    });

    const flashcardsRoute = createFlashcardsRoutes({
      getSummary: () => {
        throw secretError;
      }
    } as unknown as Parameters<typeof createFlashcardsRoutes>[0]);
    const flashcardsRes = mockResponse();
    expect(
      await flashcardsRoute(
        mockRequest('GET'),
        flashcardsRes.res,
        new URL('http://127.0.0.1/api/flashcards/summary')
      )
    ).toBe(true);
    expect(flashcardsRes.state.status).toBe(500);
    expect(JSON.parse(flashcardsRes.state.body)).toEqual({
      ok: false,
      error: 'internal server error',
      code: 'internal_error'
    });

    const serialized = [
      pdfRes.state.body,
      videoRes.state.body,
      flashcardsRes.state.body,
      ...logs
    ].join('\n');
    for (const secret of [
      'route-bearer-secret',
      'route-query-secret',
      '/Users/example/private',
      'C:\\Users\\example\\private'
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('receiver replaces unexpected 5xx bodies, whitelists codes, and redacts route logs', async () => {
    const logs: string[] = [];
    const token = 'receiver-test-token';
    const receiver = await createReceiver({
      token,
      port: 0,
      logger: (type, data) => logs.push(JSON.stringify({ type, data })),
      onCapture: () => ({ cardId: 'unused', anchor: '0:00' }),
      routes: {
        list: () => [
          {
            pluginId: 'astra-p06',
            handler: async (_req, _res, url) => {
              if (!url.pathname.startsWith('/api/astra-p06')) return false;
              if (url.pathname === '/api/astra-p06/whitelisted') {
                throw Object.assign(new Error(SENSITIVE), {
                  status: 500,
                  code: 'artifact_corrupt'
                });
              }
              throw Object.assign(new Error(SENSITIVE), {
                status: 500,
                code: 'secret-code-from-exception'
              });
            }
          }
        ]
      }
    });
    cleanups.push(() => receiver.close());
    const headers = { 'x-studydesk-token': token };
    const allowed = await fetch(`${receiver.url}/api/astra-p06/whitelisted`, { headers });
    expect(allowed.status).toBe(500);
    expect(await allowed.json()).toEqual({
      ok: false,
      error: 'internal receiver error',
      code: 'artifact_corrupt'
    });
    const unexpected = await fetch(`${receiver.url}/api/astra-p06/unexpected`, { headers });
    expect(unexpected.status).toBe(500);
    expect(await unexpected.json()).toEqual({
      ok: false,
      error: 'internal receiver error',
      code: 'internal_error'
    });
    const serialized = logs.join('\n');
    for (const secret of [
      'route-bearer-secret',
      'route-query-secret',
      '/Users/example/private',
      'C:\\Users\\example\\private',
      'secret-code-from-exception'
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });
});

describe('Astra #06 P1-07 — NSIS manifest anchoring', () => {
  it('anchors every manifest Delete/RMDir to $INSTDIR, escapes literals, and rejects unsafe paths', () => {
    const section = renderUninstallSection([
      'StudyDesk.exe',
      'resources/app/$helper.js',
      'resources/app/dist/main.js'
    ]);
    const manifestLines = section
      .split('\n')
      .filter((line) => /^(?:Delete \/REBOOTOK|RMDir) "/.test(line));
    expect(manifestLines.length).toBeGreaterThan(3);
    for (const line of manifestLines) {
      if (line === 'RMDir "$INSTDIR"' || line === 'RMDir "$SMPROGRAMS\\StudyDesk"') continue;
      expect(line).toContain('"$INSTDIR\\');
    }
    expect(section).toContain('Delete /REBOOTOK "$INSTDIR\\resources\\app\\$$helper.js"');
    expect(section).toContain('RMDir "$INSTDIR\\resources\\app\\dist"');
    expect(section).toContain('RMDir "$SMPROGRAMS\\StudyDesk"');
    expect(section).not.toMatch(/RMDir\s+\/r/i);

    for (const invalid of [
      '/etc/passwd',
      '\\\\server\\share\\x',
      'C:\\Windows\\x',
      '..\\outside.js',
      'resources/../../outside.js',
      'resources/*.js',
      'resources/?.js',
      'resources//empty.js',
      'resources/CON',
      'resources/trailing. '
    ]) {
      expect(() => validateUninstallManifestPath(invalid)).toThrow(
        /Invalid uninstall manifest path/
      );
      expect(() => renderUninstallSection([invalid])).toThrow(/Invalid uninstall manifest path/);
    }
  });

  it('separates cwd from install root and never deletes same-name sentinels in cwd', () => {
    const cwd = tempDir('sd-audit06-uninstall-cwd-');
    const installRoot = tempDir('sd-audit06-uninstall-install-');
    const manifest = ['StudyDesk.exe', 'resources/app/main.js'];
    for (const root of [cwd, installRoot]) {
      for (const rel of manifest) {
        const target = path.join(root, ...rel.split('/'));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, root === cwd ? 'cwd-sentinel' : 'installed');
      }
    }
    fs.writeFileSync(path.join(installRoot, 'StudyDesk.installation'), 'marker');
    const keep = path.join(installRoot, 'resources', 'app', 'keep-added-later.txt');
    fs.writeFileSync(keep, 'keep');
    const previousCwd = process.cwd();
    try {
      process.chdir(cwd);
      const result = simulateManifestUninstall(installRoot, manifest);
      expect(result.ok).toBe(true);
      expect(fs.readFileSync(path.join(cwd, 'StudyDesk.exe'), 'utf8')).toBe('cwd-sentinel');
      expect(fs.readFileSync(path.join(cwd, 'resources', 'app', 'main.js'), 'utf8')).toBe(
        'cwd-sentinel'
      );
      expect(fs.existsSync(path.join(installRoot, 'StudyDesk.exe'))).toBe(false);
      expect(fs.existsSync(path.join(installRoot, 'resources', 'app', 'main.js'))).toBe(false);
      expect(fs.readFileSync(keep, 'utf8')).toBe('keep');
      expect(fs.existsSync(installRoot)).toBe(true);
    } finally {
      process.chdir(previousCwd);
    }
  });
});

describe('Astra #06 P2-01 — versioned import single-flight', () => {
  it('coalesces unchanged content and waits/re-probes when content changes mid-probe', async () => {
    const root = tempDir('sd-audit06-import-version-');
    const { ctx } = createServiceContext(root);
    const pdfPath = path.join(root, 'import.pdf');
    const fixed = new Date('2026-01-02T03:04:05.000Z');
    const bytesA = sameLengthPdf('IMPORT-A');
    const bytesB = sameLengthPdf('IMPORT-B');
    fs.writeFileSync(pdfPath, bytesA);
    fs.utimesSync(pdfPath, fixed, fixed);
    const service = new PdfPptService();
    service.setContext(ctx);
    cleanups.push(() => service.dispose());
    const state = (
      service as unknown as { state: { store: PdfPptStore; renderer: DocumentRenderer } }
    ).state;

    let sameVersionProbes = 0;
    const sameGate = deferred<{
      ok: true;
      pageCount: number;
      convertedPdfPath: null;
      engine: string;
      previewOnly: false;
      pageCountUnknown: false;
    }>();
    state.renderer.probeDocument = async () => {
      sameVersionProbes += 1;
      return sameGate.promise;
    };
    const sameA = service.importDocument({ filePath: pdfPath, title: 'first' });
    const sameB = service.importDocument({ filePath: pdfPath, title: 'second' });
    expect(sameVersionProbes).toBe(1);
    sameGate.resolve({
      ok: true,
      pageCount: 1,
      convertedPdfPath: null,
      engine: 'stub',
      previewOnly: false,
      pageCountUnknown: false
    });
    const [sameResultA, sameResultB] = await Promise.all([sameA, sameB]);
    expect(sameResultA.ok).toBe(true);
    expect(sameResultB.ok).toBe(true);
    expect(sameResultA.document?.id).toBe(sameResultB.document?.id);
    expect(sameResultA.document?.title).toBe('first');

    await service.deleteDocument(sameResultA.document!.id);
    state.renderer.probeDocument = async () => {
      throw new Error('placeholder');
    };
    fs.writeFileSync(pdfPath, bytesA);
    fs.utimesSync(pdfPath, fixed, fixed);
    let versionedProbes = 0;
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    state.renderer.probeDocument = async () => {
      versionedProbes += 1;
      if (versionedProbes === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
        return {
          ok: true as const,
          pageCount: 1,
          convertedPdfPath: null,
          engine: 'stub',
          previewOnly: false as const,
          pageCountUnknown: false as const
        };
      }
      return {
        ok: true as const,
        pageCount: 2,
        convertedPdfPath: null,
        engine: 'stub',
        previewOnly: false as const,
        pageCountUnknown: false as const
      };
    };
    const first = service.importDocument({ filePath: pdfPath, title: 'version-a' });
    await firstStarted.promise;
    fs.writeFileSync(pdfPath, bytesB);
    fs.utimesSync(pdfPath, fixed, fixed);
    const second = service.importDocument({ filePath: pdfPath, title: 'version-b' });
    await Promise.resolve();
    expect(versionedProbes).toBe(1);
    releaseFirst.resolve();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(versionedProbes).toBe(2);
    expect(firstResult.ok).toBe(false);
    expect(secondResult.ok).toBe(true);
    expect(secondResult.document?.pageCount).toBe(2);
    expect(secondResult.document?.sourceFingerprint).toBe(fileFingerprint(pdfPath));
    expect(state.store.listDocuments()).toHaveLength(1);
  });

  it('rechecks deletion before update and never reports a deleted existing row as success', async () => {
    const root = tempDir('sd-audit06-import-delete-');
    const { ctx } = createServiceContext(root);
    const pdfPath = path.join(root, 'delete.pdf');
    const fixed = new Date('2026-01-02T03:04:05.000Z');
    fs.writeFileSync(pdfPath, sameLengthPdf('DELETE-A'));
    fs.utimesSync(pdfPath, fixed, fixed);
    const service = new PdfPptService();
    service.setContext(ctx);
    cleanups.push(() => service.dispose());
    const state = (
      service as unknown as { state: { store: PdfPptStore; renderer: DocumentRenderer } }
    ).state;
    state.renderer.probeDocument = async () => ({
      ok: true,
      pageCount: 1,
      convertedPdfPath: null,
      engine: 'stub',
      previewOnly: false,
      pageCountUnknown: false
    });
    const imported = await service.importDocument({ filePath: pdfPath, title: 'initial' });
    expect(imported.ok).toBe(true);
    const docId = imported.document!.id;

    fs.writeFileSync(pdfPath, sameLengthPdf('DELETE-B'));
    fs.utimesSync(pdfPath, fixed, fixed);
    const probeStarted = deferred<void>();
    const releaseProbe = deferred<void>();
    state.renderer.probeDocument = async () => {
      probeStarted.resolve();
      await releaseProbe.promise;
      return {
        ok: true,
        pageCount: 2,
        convertedPdfPath: null,
        engine: 'stub',
        previewOnly: false,
        pageCountUnknown: false
      };
    };
    const pendingImport = service.importDocument({ filePath: pdfPath, title: 'raced-delete' });
    await probeStarted.promise;
    expect((await service.deleteDocument(docId)).ok).toBe(true);
    releaseProbe.resolve();
    const result = await pendingImport;
    expect(result.ok).toBe(false);
    expect(state.store.getDocument(docId)).toBeNull();

    const importedAgain = await service.importDocument({ filePath: pdfPath, title: 'again' });
    expect(importedAgain.ok).toBe(true);
    const updateSpy = vi.spyOn(state.store, 'updateDocument').mockReturnValue(null);
    const failedUpdate = await service.importDocument({
      filePath: pdfPath,
      title: 'must-not-pretend-success'
    });
    expect(failedUpdate.ok).toBe(false);
    updateSpy.mockRestore();
  });
});

describe('Astra #06 P2-02 — same-page reload keeps excerpt note and clears old box', () => {
  it('separates same-page reload from page/document switches and checks rendered target identity', () => {
    expect(excerptDraftTransition('doc-a:2', 'doc-a:2')).toEqual({
      preserveNote: true,
      clearBox: true
    });
    expect(excerptDraftTransition('doc-a:2', 'doc-a:3').preserveNote).toBe(false);
    expect(excerptDraftTransition('doc-a:2', 'doc-b:2').preserveNote).toBe(false);
    expect(excerptDraftTransition(null, 'doc-a:2').preserveNote).toBe(false);

    const rendered: DocumentPageRender = {
      ok: true,
      docId: 'doc-a',
      page: 2,
      pageCount: 5,
      width: 100,
      height: 100,
      imageUrl: 'studydesk-asset://vault/a.png',
      pageText: '',
      engine: 'stub',
      sourceVersion: 'src-v1-l2-full-none'
    };
    expect(renderedSnapshotMatchesTarget(rendered, 'doc-a', 2, 'src-v1-l2-full-none')).toBe(true);
    expect(renderedSnapshotMatchesTarget(rendered, 'doc-a', 3)).toBe(false);
    expect(renderedSnapshotMatchesTarget(rendered, 'doc-b', 2)).toBe(false);
    expect(renderedSnapshotMatchesTarget(rendered, 'doc-a', 2, 'src-v2-l2-full-none')).toBe(false);
    expect(renderedSnapshotMatchesTarget({ ...rendered, ok: false }, 'doc-a', 2)).toBe(false);
  });
});
