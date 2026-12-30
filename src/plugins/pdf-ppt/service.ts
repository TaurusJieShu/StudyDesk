import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { PluginKernelContext } from '../../core/contracts';
import { cardIdFor, formatLocalIso } from '../../entities/card/time';
import { buildPacks, packIdFor } from '../../entities/vpm/pack';
import { getActivePracticeV3Service, type PracticeV3Service } from '../practice/v3/service';
import type {
  DocumentActionResult,
  DocumentExcerpt,
  DocumentKind,
  DocumentPageRender,
  DocumentRecord,
  ExcerptActionResult,
  ImportDocumentInput,
  PdfPptApi,
  PickDocumentResult,
  PromoteExcerptToPracticeV3Result,
  SaveDocumentExcerptInput
} from '../../shared/pdfPpt';
import { errorMessage as practiceV3ErrorMessage } from '../practice/v3/domain';
import type { DistillTask } from '../../shared/tasks';
import { pythonCommandLabel } from './commands';
import { MAX_PNG_FILE_BYTES, cropPngFile, normalizeBBox, readPngSize } from './crop';
import { readBoundedFileSync } from './boundedFileRead';
import { DocumentRenderer, fileFingerprint, versionForFingerprint } from './renderer';
import {
  canonicalDocumentPath,
  PdfPptStore,
  type DocumentPatch,
  type StoredExcerpt
} from './store';

interface ServiceState {
  ctx: PluginKernelContext;
  store: PdfPptStore;
  renderer: DocumentRenderer;
  disposed: boolean;
  deletingDocs: Set<string>;
  inflightImports: Map<string, { fingerprint: string; promise: Promise<DocumentActionResult> }>;
  practiceV3: PracticeV3Service | null;
}

function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

function cleanText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\r\n?/g, '\n').trim().slice(0, maxLength);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const tag = item.replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    tags.push(tag);
    if (tags.length >= 20) break;
  }
  return tags;
}

function parsePageNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isInteger(value) ? value : null;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

export function documentKindForPath(filePath: string): DocumentKind | null {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.pdf') return 'pdf';
  if (ext === '.pptx') return 'pptx';
  if (ext === '.ppt') return 'ppt';
  return null;
}

/**
 * Matches the existing card asset protocol (`studydesk-asset://vault/<rel>`)
 * so Electron's protocol handler (store.resolveAsset) and pure Node tests see
 * the same legal URL shape.
 */
export function assetUrlFor(storeRelativePath: string): string {
  const encoded = storeRelativePath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `studydesk-asset://vault/${encoded}`;
}

function toExcerpt(stored: StoredExcerpt): DocumentExcerpt {
  return { ...stored, imageUrl: assetUrlFor(stored.imageRelPath) };
}

function composeCardNote(
  doc: DocumentRecord,
  excerpt: StoredExcerpt,
  pageText: string,
  hasSnapshot: boolean
): string {
  const lines: string[] = [`【文档摘录】《${doc.title}》· 第 ${excerpt.page} 页`];
  const note = excerpt.note.trim();
  if (note) lines.push('', `备注：${note}`);
  const quote = excerpt.quoteText.trim();
  if (quote) lines.push('', `摘录文本：${quote}`);
  const text = pageText.trim();
  if (text) {
    const capped = text.length > 8000 ? `${text.slice(0, 8000)}…` : text;
    lines.push('', '页码文本：', capped);
  }
  if (!text && !hasSnapshot) {
    lines.push(
      '',
      '版本提示：该摘录缺少对应版本的页文本快照，卡片仅使用摘录时保存的引文，未混用当前版本页面文本。'
    );
  }
  if (excerpt.tags.length > 0) lines.push('', `标签：${excerpt.tags.join('、')}`);
  return lines.join('\n');
}

/**
 * Cut-2 plugin service: local PDF / PPT reading, normalized bbox excerpts and
 * one-click promotion into the unified "用户区待蒸馏任务" queue.
 */
export class PdfPptService implements PdfPptApi {
  private state: ServiceState | null = null;
  private pickHandler: (() => Promise<PickDocumentResult>) | null = null;
  private readonly lastWindowPage = new Map<string, number>();
  private practiceV3Service: PracticeV3Service | null = null;

  setContext(ctx: PluginKernelContext): void {
    if (this.state) {
      this.state.disposed = true;
      this.state.renderer.cancelAllWork();
      this.state.store.close();
    }
    const store = new PdfPptStore({ dbPath: ctx.store.dbPath, storeRoot: ctx.store.root });
    store.init();
    this.state = {
      ctx,
      store,
      renderer: new DocumentRenderer(store),
      disposed: false,
      deletingDocs: new Set<string>(),
      inflightImports: new Map(),
      practiceV3: this.practiceV3Service
    };
  }

  async dispose(): Promise<void> {
    const state = this.state;
    this.state = null;
    if (!state) return;
    state.disposed = true;
    state.renderer.cancelAllWork();
    const drained = await state.renderer.drain(5_000);
    if (!drained.drained) {
      state.ctx.log('pdf-dispose-drain-timeout', { pending: drained.pending });
    }
    state.inflightImports.clear();
    this.lastWindowPage.clear();
    state.store.close();
  }

  setPickHandler(handler: (() => Promise<PickDocumentResult>) | null): void {
    this.pickHandler = handler;
  }

  /** Main-process wiring for the narrow excerpt→Practice V3 operation (D02). */
  setPracticeV3Service(service: PracticeV3Service | null): void {
    this.practiceV3Service = service;
    if (this.state) this.state.practiceV3 = service;
  }

  async pickDocument(): Promise<PickDocumentResult> {
    if (this.pickHandler) return this.pickHandler();
    return { canceled: true, filePath: null, fileName: null };
  }

  async importDocument(input: ImportDocumentInput): Promise<DocumentActionResult> {
    const state = this.state;
    if (!state) return { ok: false, error: 'pdf-ppt 插件尚未初始化' };
    if (state.disposed) return { ok: false, error: 'pdf-ppt 插件正在关闭，已拒绝新的导入' };
    const rawPath = typeof input?.filePath === 'string' ? input.filePath.trim() : '';
    if (!rawPath) return { ok: false, error: 'filePath 不能为空，请选择 PDF / PPT / PPTX 文件' };
    const requestedPath = path.resolve(rawPath);
    const abs = canonicalDocumentPath(requestedPath);
    const kind = documentKindForPath(abs) ?? documentKindForPath(requestedPath);
    if (!kind) {
      const ext = path.extname(abs) || path.extname(requestedPath);
      return {
        ok: false,
        error: `不支持的文件类型 ${ext || '（无扩展名）'}；仅支持 .pdf / .ppt / .pptx`
      };
    }
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const fingerprint = fileFingerprint(abs);
      if (!fingerprint) {
        return {
          ok: false,
          error: `文件不存在、不是普通文件或无法读取：${requestedPath}`
        };
      }
      const pending = state.inflightImports.get(abs);
      if (pending) {
        // Same content version: coalesce (first caller's metadata wins).
        // Different version: wait and re-probe instead of returning stale A.
        if (pending.fingerprint === fingerprint) return pending.promise;
        // P2-01: a different content version must not join the old probe.
        // Let the old version settle, then re-read and probe the new content.
        await pending.promise.catch(() => undefined);
        if (state.disposed) {
          return { ok: false, error: 'pdf-ppt 插件正在关闭，已拒绝新的导入' };
        }
        continue;
      }
      const task = this.importDocumentCanonical(state, input, abs, kind, fingerprint).catch(
        (error): DocumentActionResult => ({
          ok: false,
          error: `导入文档失败：${errorMessage(error)}`
        })
      );
      const entry = { fingerprint, promise: task };
      state.inflightImports.set(abs, entry);
      const cleanup = (): void => {
        if (state.inflightImports.get(abs) === entry) state.inflightImports.delete(abs);
      };
      void task.then(cleanup, cleanup);
      return task;
    }
    return {
      ok: false,
      error: '文件内容在导入期间持续变化，已拒绝写入过期版本；请稍后重试'
    };
  }

  private cleanupTemporaryDocDir(state: ServiceState, docId: string): void {
    try {
      fs.rmSync(state.store.resolveAsset(state.store.docDirRel(docId)), {
        recursive: true,
        force: true
      });
    } catch {
      // best-effort cleanup for a losing concurrent import id
    }
  }

  private async importDocumentCanonical(
    state: ServiceState,
    input: ImportDocumentInput,
    abs: string,
    kind: DocumentKind,
    fingerprint: string
  ): Promise<DocumentActionResult> {
    const verifySnapshot = (docId?: string): string | null => {
      if (state.disposed) return 'pdf-ppt 插件正在关闭，已取消导入';
      if (docId && state.deletingDocs.has(docId)) return `文档正在删除：${docId}`;
      if (fileFingerprint(abs) !== fingerprint) {
        return '文件在导入期间发生变化，请重新导入';
      }
      if (docId && !state.store.getDocument(docId)) {
        return `文档已删除：${docId}`;
      }
      return null;
    };
    const existing = state.store.findDocumentByPath(abs);
    if (existing) {
      const patch: DocumentPatch = {};
      const title = cleanText(input?.title, 200);
      if (title && title !== existing.title) patch.title = title;
      if (typeof input?.subject === 'string') {
        const subject = cleanText(input.subject, 100);
        if (subject !== existing.subject) patch.subject = subject;
      }
      // P05: same-path file replaced -> re-probe page count and move render
      // caches to a new fingerprint version directory.
      const fingerprintChanged = existing.sourceFingerprint !== fingerprint;
      if (fingerprintChanged) {
        state.renderer.cancelDocumentWork(existing.id);
        const probe = await state.renderer.probeDocument({
          docId: existing.id,
          filePath: abs,
          kind: existing.kind,
          version: versionForFingerprint(fingerprint)
        });
        const snapshotError = verifySnapshot(existing.id);
        if (snapshotError) return { ok: false, error: snapshotError };
        if (!probe.ok) return { ok: false, error: probe.error };
        patch.pageCount = probe.pageCount;
        patch.convertedPdfPath = probe.convertedPdfPath;
        patch.conversionRevision = probe.conversionRevision ?? null;
        patch.sourceFingerprint = fingerprint;
        patch.previewOnly = probe.previewOnly === true;
        patch.pageCountUnknown = probe.pageCountUnknown === true;
      } else if (
        existing.previewOnly === true ||
        (existing.kind !== 'pdf' && !existing.convertedPdfPath)
      ) {
        // P15: allow re-probing after LibreOffice gets installed.
        state.renderer.cancelDocumentWork(existing.id);
        const probe = await state.renderer.probeDocument({
          docId: existing.id,
          filePath: abs,
          kind: existing.kind,
          version: versionForFingerprint(fingerprint)
        });
        const snapshotError = verifySnapshot(existing.id);
        if (snapshotError) return { ok: false, error: snapshotError };
        if (probe.ok && probe.convertedPdfPath) {
          patch.pageCount = probe.pageCount;
          patch.convertedPdfPath = probe.convertedPdfPath;
          patch.conversionRevision = probe.conversionRevision ?? null;
          patch.previewOnly = false;
          patch.pageCountUnknown = probe.pageCountUnknown === true;
        }
      }
      if (Object.keys(patch).length > 0) {
        const snapshotError = verifySnapshot(existing.id);
        if (snapshotError) return { ok: false, error: snapshotError };
        patch.updatedAt = new Date().toISOString();
        const updated = state.store.updateDocument(existing.id, patch);
        return updated
          ? { ok: true, document: updated }
          : { ok: false, error: `文档已删除或更新失败：${existing.id}` };
      }
      const snapshotError = verifySnapshot(existing.id);
      if (snapshotError) return { ok: false, error: snapshotError };
      const current = state.store.getDocument(existing.id);
      return current
        ? { ok: true, document: current }
        : { ok: false, error: `文档已删除：${existing.id}` };
    }
    const id = newId('doc');
    const now = new Date().toISOString();
    const title =
      cleanText(input?.title, 200) || path.basename(abs, path.extname(abs)).trim() || '未命名文档';
    const subject = cleanText(input?.subject, 100);
    const probe = await state.renderer.probeDocument({
      docId: id,
      filePath: abs,
      kind,
      version: versionForFingerprint(fingerprint)
    });
    const probeSnapshotError = verifySnapshot();
    if (probeSnapshotError) {
      this.cleanupTemporaryDocDir(state, id);
      return { ok: false, error: probeSnapshotError };
    }
    if (!probe.ok) {
      this.cleanupTemporaryDocDir(state, id);
      return { ok: false, error: probe.error };
    }
    const racedExisting = state.store.findDocumentByPath(abs);
    if (racedExisting) {
      this.cleanupTemporaryDocDir(state, id);
      if (
        racedExisting.sourceFingerprint === fingerprint &&
        !state.deletingDocs.has(racedExisting.id)
      ) {
        const current = state.store.getDocument(racedExisting.id);
        if (!current) {
          return { ok: false, error: `文档已删除：${racedExisting.id}` };
        }
        state.ctx.log('pdf-import-reused', {
          id: current.id,
          kind: current.kind
        });
        return { ok: true, document: current };
      }
      return { ok: false, error: '文件在导入期间发生变化，请重新导入' };
    }
    const preInsertSnapshotError = verifySnapshot();
    if (preInsertSnapshotError) {
      this.cleanupTemporaryDocDir(state, id);
      return { ok: false, error: preInsertSnapshotError };
    }
    try {
      const document = state.store.insertDocument({
        id,
        kind,
        title,
        subject,
        filePath: abs,
        convertedPdfPath: probe.convertedPdfPath,
        conversionRevision: probe.conversionRevision ?? null,
        pageCount: probe.pageCount,
        lastPage: 1,
        createdAt: now,
        updatedAt: now,
        sourceFingerprint: fingerprint,
        previewOnly: probe.previewOnly === true,
        pageCountUnknown: probe.pageCountUnknown === true
      });
      if (document.id !== id) this.cleanupTemporaryDocDir(state, id);
      state.ctx.log('pdf-import', {
        id: document.id,
        kind: document.kind,
        pageCount: document.pageCount,
        engine: probe.engine
      });
      return { ok: true, document };
    } catch (error) {
      return { ok: false, error: `保存文档记录失败：${errorMessage(error)}` };
    }
  }

  async listDocuments(): Promise<DocumentRecord[]> {
    return this.state ? this.state.store.listDocuments() : [];
  }

  async deleteDocument(docId: string): Promise<{ ok: boolean; error?: string }> {
    const state = this.state;
    if (!state) return { ok: false, error: 'pdf-ppt 插件尚未初始化' };
    if (state.disposed) return { ok: false, error: 'pdf-ppt 插件正在关闭，已拒绝删除' };
    if (typeof docId !== 'string' || !PdfPptStore.isValidId(docId)) {
      return { ok: false, error: `文档不存在：${String(docId)}` };
    }
    if (state.deletingDocs.has(docId)) {
      return { ok: false, error: `文档正在删除：${docId}` };
    }
    const doc = state.store.getDocument(docId);
    if (!doc) return { ok: false, error: `文档不存在：${docId}` };
    state.deletingDocs.add(docId);
    const excerptsToDelete = state.store.listExcerpts(docId);
    const referencedImages = excerptsToDelete
      .map((excerpt) => excerpt.imageRelPath)
      .filter((relPath) => this.isExcerptImageReferenced(state, relPath, { excludeDocId: docId }));
    // P1-07: invalidate first, abort running tools, then remove rows. Any
    // in-flight publication is generation-checked and cannot resurrect caches.
    state.renderer.cancelDocumentWork(docId);
    for (const key of [...this.lastWindowPage.keys()]) {
      if (key.startsWith(`${docId}:`)) this.lastWindowPage.delete(key);
    }
    // Let callers currently awaiting this document observe its rows before the
    // record disappears, then invalidate once more immediately before delete.
    const drained = await state.renderer.drain(5_000, docId, { waitForRunning: true });
    if (!drained.drained) {
      state.deletingDocs.delete(docId);
      state.ctx.log('pdf-delete-drain-timeout', { docId, pending: drained.pending });
      return {
        ok: false,
        error: `文档仍有 ${drained.pending} 个在途任务，已拒绝删除以避免缓存复活，请稍后重试`
      };
    }
    // Invalidate again after all waits settle, immediately before deleting.
    state.renderer.cancelDocumentWork(docId);
    try {
      const deleted = state.store.deleteDocument(docId);
      if (!deleted) {
        state.deletingDocs.delete(docId);
        return { ok: false, error: `文档删除未生效：${docId}` };
      }
    } catch (error) {
      state.deletingDocs.delete(docId);
      return { ok: false, error: `删除文档失败：${errorMessage(error)}` };
    }
    try {
      const docDirAbs = state.store.resolveAsset(state.store.docDirRel(docId));
      if (referencedImages.length === 0) {
        fs.rmSync(docDirAbs, { recursive: true, force: true });
      } else {
        // D01: keep any file still referenced by another record, and remove
        // only the unreferenced excerpt images and render caches.
        for (const entry of fs.readdirSync(docDirAbs, { withFileTypes: true })) {
          const entryAbs = path.join(docDirAbs, entry.name);
          const entryRel = `${state.store.docDirRel(docId)}/${entry.name}`;
          if (!entry.isDirectory() && referencedImages.includes(entryRel)) continue;
          fs.rmSync(entryAbs, { recursive: true, force: true });
        }
      }
    } catch (error) {
      state.deletingDocs.delete(docId);
      state.ctx.log('pdf-delete-cache-cleanup-error', {
        docId,
        message: errorMessage(error)
      });
      return { ok: false, error: `文档记录已删除，但缓存目录清理失败：${errorMessage(error)}` };
    }
    state.deletingDocs.delete(docId);
    return { ok: true };
  }

  /**
   * P05: cheap fingerprint check used before excerpt cropping so a replaced
   * file at the same path is re-probed/versioned even without re-import.
   */
  private async refreshDocumentFromFile(
    state: ServiceState,
    doc: DocumentRecord
  ): Promise<DocumentRecord> {
    const fingerprint = state.renderer.sourceFingerprintFor(doc.filePath);
    if (fingerprint === null) {
      throw new Error(`文档原文件不存在或无法读取：${doc.filePath}`);
    }
    if (doc.sourceFingerprint === fingerprint && doc.previewOnly !== true) return doc;
    const probe = await state.renderer.probeDocument({
      docId: doc.id,
      filePath: doc.filePath,
      kind: doc.kind,
      version: versionForFingerprint(fingerprint)
    });
    if (state.disposed || state.deletingDocs.has(doc.id)) {
      throw new Error('文档正在删除或插件正在关闭，无法刷新版本');
    }
    if (!probe.ok) throw new Error(probe.error);
    if (fileFingerprint(doc.filePath) !== fingerprint) {
      throw new Error('文件在探测期间发生变化，请重新加载页面后再试');
    }
    if (doc.sourceFingerprint !== fingerprint || !probe.previewOnly) {
      const updated = state.store.updateDocument(doc.id, {
        pageCount: probe.pageCount,
        convertedPdfPath: probe.convertedPdfPath,
        conversionRevision: probe.conversionRevision ?? null,
        sourceFingerprint: fingerprint,
        previewOnly: probe.previewOnly === true,
        pageCountUnknown: probe.pageCountUnknown === true,
        updatedAt: new Date().toISOString()
      });
      if (!updated) throw new Error('文档已删除，无法更新版本');
      return updated;
    }
    const current = state.store.getDocument(doc.id);
    if (!current) throw new Error('文档已删除');
    return current;
  }

  private snapshotIsCurrent(state: ServiceState, docId: string, sourceVersion: string): boolean {
    if (state.deletingDocs.has(docId)) return false;
    const latest = state.store.getDocument(docId);
    if (!latest) return false;
    const fingerprint = state.renderer.sourceFingerprintFor(latest.filePath);
    if (!fingerprint || latest.sourceFingerprint !== fingerprint) return false;
    return state.renderer.sourceVersionForDocument(latest) === sourceVersion;
  }

  /**
   * D01: return true when another excerpt (outside the record being removed)
   * or an existing Practice question still references this exact asset file.
   */
  private isExcerptImageReferenced(
    state: ServiceState,
    imageRelPath: string,
    options: { excludeExcerptId?: string; excludeDocId?: string } = {}
  ): boolean {
    if (!imageRelPath) return false;
    for (const excerpt of state.store.listExcerpts()) {
      if (excerpt.id === options.excludeExcerptId) continue;
      if (excerpt.docId === options.excludeDocId) continue;
      if (excerpt.imageRelPath === imageRelPath) return true;
    }
    return state.store.listQuestionImageRefs().includes(imageRelPath);
  }

  private removeExcerptImageIfUnreferenced(
    state: ServiceState,
    imageRelPath: string,
    options: { excludeExcerptId?: string; excludeDocId?: string } = {}
  ): boolean {
    if (!imageRelPath) return false;
    if (this.isExcerptImageReferenced(state, imageRelPath, options)) return false;
    try {
      fs.rmSync(state.store.resolveAsset(imageRelPath), { force: true });
      return true;
    } catch {
      return false;
    }
  }

  private dependencyHintForFailure(text: string): string {
    const pythonCommand = pythonCommandLabel();
    if (/cairosvg|pymupdf|fitz|pip/i.test(text)) {
      return `安装依赖：${pythonCommand} -m pip install pymupdf cairosvg`;
    }
    if (/rsvg/i.test(text)) {
      return `安装依赖：rsvg-convert（或 ${pythonCommand} -m pip install cairosvg）`;
    }
    if (/soffice|libreoffice|ppt|pptx/i.test(text)) {
      return `安装 LibreOffice（soffice）可逐页裁切；或安装 rsvg-convert / ${pythonCommand} -m pip install cairosvg 光栅化文本卡片`;
    }
    return `可安装 LibreOffice、poppler，或使用 ${pythonCommand} -m pip install pymupdf cairosvg 后重试`;
  }

  /**
   * P1-4: `options.scope` isolates the render queue per Electron window
   * (`win:<id>`); HTTP route callers default to `'http'`.
   */
  async renderPage(
    docId: string,
    page: number,
    options: { scope?: string } = {}
  ): Promise<DocumentPageRender> {
    const state = this.state;
    const pageNumber = parsePageNumber(page) ?? 0;
    const failure = (
      pageCount: number,
      error: string,
      extra: {
        errorKind?: DocumentPageRender['errorKind'];
        previewOnly?: boolean;
        reloadRequired?: boolean;
        sourceVersion?: string;
        pageText?: string;
        engine?: string;
        canCrop?: boolean;
        canCropReason?: string;
        dependencyHint?: string;
      } = {}
    ): DocumentPageRender => ({
      ok: false,
      docId: typeof docId === 'string' ? docId : '',
      page: pageNumber,
      pageCount,
      width: 0,
      height: 0,
      imageUrl: '',
      pageText: extra.pageText ?? '',
      engine: extra.engine ?? 'none',
      ...(extra.errorKind ? { errorKind: extra.errorKind } : {}),
      ...(extra.previewOnly ? { previewOnly: true } : {}),
      ...(extra.reloadRequired ? { reloadRequired: true } : {}),
      ...(extra.sourceVersion ? { sourceVersion: extra.sourceVersion } : {}),
      ...(extra.canCrop !== undefined ? { canCrop: extra.canCrop } : {}),
      ...(extra.canCropReason ? { canCropReason: extra.canCropReason } : {}),
      ...(extra.dependencyHint ? { dependencyHint: extra.dependencyHint } : {}),
      error
    });
    if (!state) return failure(0, 'pdf-ppt 插件尚未初始化');
    if (state.disposed) return failure(0, 'pdf-ppt 插件正在关闭，已拒绝页面渲染');
    if (typeof docId !== 'string' || !docId.trim()) return failure(0, 'docId 不能为空');
    if (state.deletingDocs.has(docId)) return failure(0, `文档正在删除：${docId}`);
    let doc = state.store.getDocument(docId);
    if (!doc) return failure(0, `文档不存在：${docId}`);
    // P05: detect a replaced file at the same path during render as well.
    const fingerprint = state.renderer.sourceFingerprintFor(doc.filePath);
    if (fingerprint === null) {
      return failure(doc.pageCount, `文档原文件不存在或已被移动：${doc.filePath}`, {
        previewOnly: doc.previewOnly === true
      });
    }
    if (doc.sourceFingerprint !== fingerprint || doc.previewOnly === true) {
      const probe = await state.renderer.probeDocument({
        docId: doc.id,
        filePath: doc.filePath,
        kind: doc.kind,
        version: versionForFingerprint(fingerprint)
      });
      if (state.disposed || state.deletingDocs.has(doc.id)) {
        return failure(doc.pageCount, `文档正在删除或插件已关闭：${doc.id}`, {
          reloadRequired: true
        });
      }
      if (state.renderer.sourceFingerprintFor(doc.filePath) !== fingerprint) {
        return failure(doc.pageCount, '文件在探测期间发生变化，请重新加载页面后再试', {
          reloadRequired: true,
          previewOnly: doc.previewOnly === true
        });
      }
      if (!probe.ok && doc.sourceFingerprint !== fingerprint) {
        return failure(doc.pageCount, probe.error, {
          errorKind: probe.errorKind,
          previewOnly: doc.previewOnly === true,
          reloadRequired: true,
          sourceVersion: state.renderer.sourceVersionForDocument(doc)
        });
      }
      if (probe.ok && (doc.sourceFingerprint !== fingerprint || !probe.previewOnly)) {
        const updated = state.store.updateDocument(doc.id, {
          pageCount: probe.pageCount,
          convertedPdfPath: probe.convertedPdfPath,
          conversionRevision: probe.conversionRevision ?? null,
          sourceFingerprint: fingerprint,
          previewOnly: probe.previewOnly === true,
          pageCountUnknown: probe.pageCountUnknown === true,
          updatedAt: new Date().toISOString()
        });
        if (!updated) {
          return failure(doc.pageCount, `文档已删除或更新失败：${doc.id}`, {
            reloadRequired: true
          });
        }
        doc = updated;
      }
    }
    if (pageNumber < 1 || pageNumber > Math.max(1, doc.pageCount)) {
      if (doc.previewOnly === true && pageNumber > 1) {
        return failure(
          doc.pageCount,
          `该旧版 PPT 目前只有封面预览（Quick Look），总页数未知；无法定位第 ${pageNumber} 页。安装 LibreOffice 后可重新探测并导入完整页数。`,
          { previewOnly: true, sourceVersion: state.renderer.sourceVersionForDocument(doc) }
        );
      }
      const suffix = doc.pageCountUnknown
        ? '（总页数未知：仅有封面预览）'
        : `（共 ${doc.pageCount} 页）`;
      return failure(doc.pageCount, `页码超出范围：${String(page)}${suffix}`, {
        previewOnly: doc.previewOnly === true
      });
    }
    const scope = options.scope ?? 'http';
    if (scope !== 'http') {
      const previous = this.lastWindowPage.get(`${doc.id}:${scope}`);
      if (previous !== undefined && previous !== pageNumber) {
        state.renderer.cancelWindowPage(doc.id, scope);
      }
      this.lastWindowPage.set(`${doc.id}:${scope}`, pageNumber);
    }
    try {
      const rendered = await state.renderer.renderPage(doc, pageNumber, {
        windowId: scope
      });
      if (!rendered.ok) {
        const canCropReason = rendered.error ?? '页面渲染失败，暂不可框选';
        const dependencyHint = /text-card|svg|soffice|libreoffice|rsvg|cairo/i.test(
          `${canCropReason} ${rendered.engine}`
        )
          ? this.dependencyHintForFailure(`${canCropReason} ${rendered.engine}`)
          : undefined;
        return {
          ok: false,
          docId: doc.id,
          page: pageNumber,
          pageCount: rendered.pageCount,
          width: 0,
          height: 0,
          imageUrl: '',
          pageText: rendered.pageText,
          engine: rendered.engine,
          ...(rendered.errorKind ? { errorKind: rendered.errorKind } : {}),
          ...(rendered.reloadRequired ? { reloadRequired: true } : {}),
          ...(rendered.sourceVersion ? { sourceVersion: rendered.sourceVersion } : {}),
          canCrop: false,
          canCropReason,
          ...(dependencyHint ? { dependencyHint } : {}),
          ...(doc.previewOnly ? { previewOnly: true } : {}),
          error: rendered.error ?? '页面渲染失败'
        };
      }
      const latestDoc = state.store.getDocument(doc.id);
      const latestVersion = latestDoc ? state.renderer.sourceVersionForDocument(latestDoc) : null;
      const versionMatches =
        rendered.sourceVersion !== undefined
          ? latestVersion === rendered.sourceVersion
          : latestVersion === state.renderer.sourceVersionForDocument(doc);
      if (
        !latestDoc ||
        state.deletingDocs.has(doc.id) ||
        state.renderer.sourceFingerprintFor(latestDoc.filePath) !== latestDoc.sourceFingerprint ||
        !versionMatches
      ) {
        return failure(rendered.pageCount, '文档版本已在渲染期间发生变化，请重新加载页面后再试', {
          reloadRequired: true,
          sourceVersion: rendered.sourceVersion,
          previewOnly: doc.previewOnly === true
        });
      }
      // P2-06: only a successful, current page may advance reading position.
      state.store.touchLastPage(doc.id, pageNumber);
      const derivedCanCrop = Boolean(
        rendered.imageRelPath && !/text-card|svg/i.test(rendered.engine)
      );
      const canCrop = rendered.canCrop ?? derivedCanCrop;
      const canCropReason =
        rendered.canCropReason ??
        (canCrop
          ? undefined
          : '当前页只有文本卡片 SVG（缺少 LibreOffice / SVG 光栅化工具），无法框选裁切');
      const dependencyHint =
        rendered.dependencyHint ??
        (canCrop ? undefined : this.dependencyHintForFailure(canCropReason ?? ''));
      return {
        ok: true,
        docId: doc.id,
        page: pageNumber,
        pageCount: rendered.pageCount,
        width: rendered.width,
        height: rendered.height,
        imageUrl: rendered.imageRelPath
          ? assetUrlFor(rendered.imageRelPath)
          : (rendered.imageDataUrl ?? ''),
        pageText: rendered.pageText,
        engine: rendered.engine,
        ...(rendered.sourceVersion ? { sourceVersion: rendered.sourceVersion } : {}),
        canCrop,
        ...(canCropReason ? { canCropReason } : {}),
        ...(dependencyHint ? { dependencyHint } : {}),
        ...(doc.previewOnly ? { previewOnly: true } : {})
      };
    } catch (error) {
      return failure(doc.pageCount, `页面渲染失败：${errorMessage(error)}`, {
        previewOnly: doc.previewOnly === true
      });
    }
  }

  async saveExcerpt(input: SaveDocumentExcerptInput): Promise<ExcerptActionResult> {
    const state = this.state;
    if (!state) return { ok: false, error: 'pdf-ppt 插件尚未初始化' };
    if (state.disposed) return { ok: false, error: 'pdf-ppt 插件正在关闭，已拒绝保存摘录' };
    if (typeof input?.docId === 'string' && state.deletingDocs.has(input.docId.trim())) {
      return { ok: false, error: `文档正在删除：${input.docId.trim()}` };
    }
    if (!input || typeof input !== 'object') return { ok: false, error: '摘录参数无效' };
    const docId = typeof input.docId === 'string' ? input.docId.trim() : '';
    if (!docId) return { ok: false, error: 'docId 不能为空' };
    if (
      input.expectedSourceVersion !== undefined &&
      (typeof input.expectedSourceVersion !== 'string' || !input.expectedSourceVersion.trim())
    ) {
      return { ok: false, error: 'expectedSourceVersion 必须是非空字符串' };
    }
    const expectedSourceVersion =
      typeof input.expectedSourceVersion === 'string' && input.expectedSourceVersion.trim()
        ? input.expectedSourceVersion.trim()
        : undefined;
    let doc = state.store.getDocument(docId);
    if (!doc) return { ok: false, error: `文档不存在：${docId}` };
    const beforeFingerprint = fileFingerprint(doc.filePath);
    if (beforeFingerprint === null) {
      return {
        ok: false,
        error: `文档原文件不存在或已被移动：${doc.filePath}，请重新导入或重新加载页面`,
        reloadRequired: true
      };
    }
    const originalSourceVersion = doc.sourceFingerprint
      ? state.renderer.sourceVersionForDocument(doc)
      : undefined;
    try {
      doc = await this.refreshDocumentFromFile(state, doc);
    } catch (error) {
      return {
        ok: false,
        error: `重新探测文档失败，请重新加载页面后再保存摘录：${errorMessage(error)}`,
        reloadRequired: true
      };
    }
    const currentFingerprint = fileFingerprint(doc.filePath);
    if (
      currentFingerprint === null ||
      (doc.sourceFingerprint !== undefined && doc.sourceFingerprint !== currentFingerprint)
    ) {
      return {
        ok: false,
        error: '文档版本已变化或重新探测失败，请重新加载页面后再保存摘录',
        reloadRequired: true
      };
    }
    const currentSourceVersion = state.renderer.sourceVersionForDocument(doc);
    if (originalSourceVersion !== undefined && currentSourceVersion !== originalSourceVersion) {
      return {
        ok: false,
        error: '文档版本在保存前发生变化（重新探测得到新版本），请重新加载页面后再保存摘录',
        reloadRequired: true
      };
    }
    if (expectedSourceVersion !== undefined && expectedSourceVersion !== currentSourceVersion) {
      return {
        ok: false,
        error: '文档版本已变化（与页面快照不一致），请重新加载页面后再保存摘录',
        reloadRequired: true
      };
    }
    const page = parsePageNumber(input.page);
    if (page === null || page < 1 || page > Math.max(1, doc.pageCount)) {
      return { ok: false, error: `页码超出范围：${String(input.page)}（共 ${doc.pageCount} 页）` };
    }
    const normalized = normalizeBBox(input.bbox);
    if (!normalized.ok) return { ok: false, error: `bbox 无效：${normalized.error}` };
    let rendered: Awaited<ReturnType<DocumentRenderer['ensurePagePng']>>;
    try {
      rendered = await state.renderer.ensurePagePng(doc, page, currentSourceVersion);
    } catch (error) {
      const message = errorMessage(error);
      return {
        ok: false,
        error: `页面渲染失败：${message}`,
        ...(/版本|重新加载|发生变化/.test(message) ? { reloadRequired: true } : {})
      };
    }
    if (!rendered.ok) {
      return {
        ok: false,
        error: rendered.error ?? '页面渲染失败，无法裁切摘录',
        ...(rendered.reloadRequired === true || /版本|重新加载|发生变化/.test(rendered.error ?? '')
          ? { reloadRequired: true }
          : {})
      };
    }
    if (!rendered.imageRelPath) {
      return { ok: false, error: '当前页没有可裁切的 PNG 页面图' };
    }
    const renderedSourceVersion = rendered.sourceVersion;
    if (
      !renderedSourceVersion ||
      renderedSourceVersion !== currentSourceVersion ||
      !this.snapshotIsCurrent(state, docId, renderedSourceVersion)
    ) {
      return {
        ok: false,
        error: '页面快照与摘录请求版本不一致（文档可能已被替换），请重新加载页面后再保存摘录',
        reloadRequired: true
      };
    }
    const note = cleanText(input.note, 10000);
    // P01: never treat whole-page (or page-prefix) text as a bbox quote. The
    // old renderer auto-filled quoteText with pageText.slice(0, 300); discard
    // that and extract the real text inside bbox when possible, else keep
    // quoteText empty (only explicit user text is saved as-is).
    const rawQuote = cleanText(input.quoteText, 20000);
    const normalizedPage = (rendered.pageText ?? '').replace(/\s+/g, ' ').trim();
    const normalizedQuote = rawQuote.replace(/\s+/g, ' ').trim();
    const pagePrefix = normalizedPage.slice(0, 300).trim();
    const autoFilledQuote =
      normalizedQuote.length > 0 &&
      normalizedPage.length > 0 &&
      (normalizedQuote === pagePrefix || normalizedQuote === normalizedPage);
    let quoteText = autoFilledQuote ? '' : rawQuote;
    if (!quoteText) {
      try {
        const region = await state.renderer.extractRegionText(
          doc,
          page,
          normalized.bbox,
          renderedSourceVersion
        );
        const regionText = cleanText(region.text, 20000);
        if (regionText) quoteText = regionText;
      } catch {
        quoteText = '';
      }
    }
    if (!this.snapshotIsCurrent(state, docId, renderedSourceVersion)) {
      return {
        ok: false,
        error: '抽取区域文本时文档版本发生变化，请重新加载页面后再保存摘录',
        reloadRequired: true
      };
    }
    const tags = normalizeTags(input.tags);
    const createdAt = new Date().toISOString();
    const excerptId = newId('exc');
    const imageRelPath = state.store.excerptRelPath(docId, excerptId);
    let excerptPublished = false;
    try {
      const imageAbs = state.store.resolveAsset(imageRelPath);
      const tempImage = `${imageAbs}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      let tempImageCreated = false;
      try {
        cropPngFile(state.store.resolveAsset(rendered.imageRelPath), normalized.bbox, tempImage);
        tempImageCreated = true;
        if (!this.snapshotIsCurrent(state, docId, renderedSourceVersion)) {
          throw new Error('文档版本已在裁切期间变化，请重新加载页面后再保存摘录');
        }
        fs.renameSync(tempImage, imageAbs);
        excerptPublished = true;
      } finally {
        if (tempImageCreated) {
          try {
            fs.rmSync(tempImage, { force: true });
          } catch {
            // best-effort temp cleanup
          }
        }
      }
      // P04: excerpt insert + parent document touch in ONE transaction.
      const stored = state.store.insertExcerptTransactional(
        {
          id: excerptId,
          docId,
          page,
          bbox: normalized.bbox,
          imageRelPath,
          note,
          quoteText,
          tags,
          createdAt,
          sourceVersion: renderedSourceVersion,
          sourcePageText: rendered.pageText
        },
        {
          updatedAt: createdAt,
          lastPage: page,
          ...(doc.sourceFingerprint ? { requireSourceFingerprint: doc.sourceFingerprint } : {})
        }
      );
      return { ok: true, excerpt: toExcerpt(stored) };
    } catch (error) {
      if (excerptPublished) {
        try {
          fs.rmSync(state.store.resolveAsset(imageRelPath), { force: true });
        } catch {
          // ignore rollback cleanup errors
        }
      }
      return {
        ok: false,
        error: `保存摘录失败：${errorMessage(error)}`,
        ...(/版本|version/i.test(errorMessage(error)) ? { reloadRequired: true } : {})
      };
    }
  }

  async listExcerpts(docId?: string): Promise<DocumentExcerpt[]> {
    const state = this.state;
    if (!state) return [];
    const filter = typeof docId === 'string' && docId.trim() ? docId.trim() : undefined;
    return state.store.listExcerpts(filter).map(toExcerpt);
  }

  async deleteExcerpt(excerptId: string): Promise<{ ok: boolean; error?: string }> {
    const state = this.state;
    if (!state) return { ok: false, error: 'pdf-ppt 插件尚未初始化' };
    if (typeof excerptId !== 'string' || !PdfPptStore.isValidId(excerptId)) {
      return { ok: false, error: `摘录不存在：${String(excerptId)}` };
    }
    const stored = state.store.getExcerpt(excerptId);
    if (!stored) return { ok: false, error: `摘录不存在：${excerptId}` };
    state.store.deleteExcerpt(excerptId);
    state.store.touchDocument(stored.docId);
    this.removeExcerptImageIfUnreferenced(state, stored.imageRelPath);
    return { ok: true };
  }

  /**
   * D02: narrow excerpt→Practice V3 conversion. Reads the saved excerpt image
   * from the private PDF store, independently uploads it to the V3 asset store
   * and saves a V3 question via `uploadImage` + `saveQuestions`.
   */
  async promoteExcerptToPracticeV3(excerptId: string): Promise<PromoteExcerptToPracticeV3Result> {
    const state = this.state;
    if (!state) return { ok: false, error: 'pdf-ppt 插件尚未初始化' };
    if (state.disposed) return { ok: false, error: 'pdf-ppt 插件正在关闭，已拒绝转错题' };
    if (typeof excerptId !== 'string' || !PdfPptStore.isValidId(excerptId)) {
      return { ok: false, error: `摘录不存在：${String(excerptId)}` };
    }
    const stored = state.store.getExcerpt(excerptId);
    if (!stored) return { ok: false, error: `摘录不存在：${excerptId}` };
    const doc = state.store.getDocument(stored.docId);
    if (!doc) return { ok: false, error: `摘录所属文档不存在：${stored.docId}` };
    const practice = state.practiceV3 ?? this.practiceV3Service ?? getActivePracticeV3Service();
    if (!practice) return { ok: false, error: 'Practice V3 尚未初始化，无法转错题' };
    let imageBytes: Buffer;
    try {
      imageBytes = readBoundedFileSync(state.store.resolveAsset(stored.imageRelPath), {
        maxBytes: MAX_PNG_FILE_BYTES
      }).data;
    } catch (error) {
      return {
        ok: false,
        error: `读取摘录题图失败（${stored.imageRelPath}）：${errorMessage(error)}`
      };
    }
    try {
      const asset = practice.uploadImage({
        bytes: imageBytes,
        mimeType: 'image/png',
        filename: `${stored.id}.png`
      });
      const note = stored.note.trim();
      const quote = stored.quoteText.trim();
      const stem = note
        ? `【文档摘录 P.${stored.page}】${note}${quote ? `\n${quote}` : ''}`
        : quote
          ? `【文档摘录 P.${stored.page}】${quote}`
          : `【文档摘录 P.${stored.page}】《${doc.title}》第 ${stored.page} 页重点`;
      const saved = practice.saveQuestions({
        operationId: `pdf-excerpt-v3-${stored.id}`,
        questions: [
          {
            subject: stored.subject || doc.subject || '未分类',
            type: 'essay',
            stem,
            answer: '待补充参考答案',
            analysis: '',
            chapter: doc.title,
            source: 'pdf-excerpt',
            sourceAnchor: {
              kind: 'pdf_excerpt',
              refId: stored.id,
              label: `${doc.title} P.${stored.page}`,
              page: stored.page,
              docId: doc.id,
              bbox: stored.bbox
            },
            images: [asset.relPath],
            status: 'pending'
          }
        ]
      });
      const item = saved.items[0];
      const questionId = item?.id ?? null;
      if (!questionId || item?.action === 'error') {
        return {
          ok: false,
          error: item?.issues?.[0] ?? 'Practice V3 未返回题号，转错题失败'
        };
      }
      return {
        ok: true,
        questionId,
        ...(item?.action === 'duplicate' ? { duplicate: true } : {})
      };
    } catch (error) {
      return {
        ok: false,
        error: `转错题失败：${practiceV3ErrorMessage(error)}`
      };
    }
  }

  async promoteToDistillTask(
    docId: string
  ): Promise<{ ok: boolean; taskId?: string; error?: string }> {
    const state = this.state;
    if (!state) return { ok: false, error: 'pdf-ppt 插件尚未初始化' };
    if (typeof docId !== 'string' || !PdfPptStore.isValidId(docId)) {
      return { ok: false, error: `文档不存在：${String(docId)}` };
    }
    if (state.deletingDocs.has(docId)) {
      return { ok: false, error: `文档正在删除：${docId}` };
    }
    const doc = state.store.getDocument(docId);
    if (!doc) return { ok: false, error: `文档不存在：${docId}` };
    const excerpts = state.store.listExcerpts(docId);
    if (excerpts.length === 0) {
      return {
        ok: false,
        error: `《${doc.title}》还没有摘录，先框选保存至少一张摘录再入蒸馏池`
      };
    }
    const ctx = state.ctx;
    const today = ctx.getDay();
    const course = doc.title;
    const sourceUrl = pathToFileURL(doc.filePath).href;
    const sorted = [...excerpts].sort(
      (a, b) =>
        a.page - b.page || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
    );
    // P02: resolve each excerpt to its REAL persisted card (existing cards
    // keep their original day); only brand-new excerpts are saved under today.
    const cardsByDay = new Map<string, { count: number; textCount: number; pages: Set<number> }>();
    let createdCards = 0;
    let missingSnapshotCount = 0;
    for (const excerpt of sorted) {
      let png: Buffer;
      try {
        const imagePath = state.store.resolveAsset(excerpt.imageRelPath);
        png = readBoundedFileSync(imagePath, { maxBytes: MAX_PNG_FILE_BYTES }).data;
      } catch {
        return { ok: false, error: `摘录图片缺失或超过大小上限，无法入池：${excerpt.id}` };
      }
      const size = readPngSize(png) ?? { width: 0, height: 0 };
      // P0-01: use the page text frozen with this excerpt's source snapshot.
      // Never re-extract from the current document, which may be a newer
      // revision with different coordinates/text.
      let pageText = '';
      let hasSnapshot = false;
      if (excerpt.sourcePageText !== undefined) {
        pageText = excerpt.sourcePageText;
        hasSnapshot = true;
      } else if (excerpt.sourceVersion) {
        const snapshot = state.store.getPageSnapshot(doc.id, excerpt.sourceVersion, excerpt.page);
        if (snapshot) {
          pageText = snapshot.pageText;
          hasSnapshot = true;
        }
      }
      if (!hasSnapshot) {
        missingSnapshotCount += 1;
      }
      const hasText = Boolean(excerpt.quoteText.trim() || pageText.trim());
      const parsedDate = new Date(excerpt.createdAt);
      const createdDate = Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate;
      const cardId = cardIdFor(createdDate, `pdf-${excerpt.id.replace(/^exc-/, '')}`);
      let existingCard: ReturnType<typeof ctx.store.readCardWithMeta> = null;
      try {
        existingCard = ctx.store.readCardWithMeta(cardId);
      } catch {
        existingCard = null;
      }
      let cardDay = existingCard?.day ?? today;
      if (!existingCard) {
        const captions = pageText
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .slice(0, 60);
        try {
          // captureSource/track are persisted once the store migration lands;
          // cast keeps this forward-compatible with the frozen card contract.
          ctx.store.saveCard({
            id: cardId,
            day: today,
            created: formatLocalIso(createdDate),
            source: 'webview',
            track: 'manual',
            captureSource: 'pdf-excerpt',
            course,
            courseUrl: sourceUrl,
            anchorSeconds: Math.max(0, excerpt.page - 1),
            captions,
            transcript: [],
            note: composeCardNote(doc, excerpt, pageText, hasSnapshot),
            width: size.width,
            height: size.height,
            png,
            durationSeconds: null,
            audioWindowStart: null,
            audioDurationSeconds: null,
            transcriptSource: null
          } as Parameters<typeof ctx.store.saveCard>[0]);
        } catch (error) {
          return {
            ok: false,
            error: `写入摘录卡片失败（${excerpt.id}）：${errorMessage(error)}`
          };
        }
        cardDay = today;
        createdCards += 1;
      }
      const bucket = cardsByDay.get(cardDay) ?? {
        count: 0,
        textCount: 0,
        pages: new Set<number>()
      };
      bucket.count += 1;
      if (hasText) bucket.textCount += 1;
      bucket.pages.add(excerpt.page);
      cardsByDay.set(cardDay, bucket);
    }
    if (createdCards > 0) ctx.events.emit('cards:changed', { day: today });

    // Resolve the pack from the real card days — never fabricate a new-day pack.
    let packDay = today;
    if (!cardsByDay.has(packDay)) {
      const ranked = Array.from(cardsByDay.entries()).sort(
        (a, b) => b[1].count - a[1].count || b[0].localeCompare(a[0])
      );
      packDay = ranked[0]?.[0] ?? today;
    }
    const packId = packIdFor(packDay, course, sourceUrl);
    let packBuild: ReturnType<typeof buildPacks>[number] | undefined;
    try {
      packBuild = buildPacks(ctx.store.listAllWithMeta()).find(
        (build) => build.manifest.pack === packId
      );
    } catch {
      packBuild = undefined;
    }
    if (!packBuild) {
      return {
        ok: false,
        error: `素材包不存在或无法解析（pack=${packId}，day=${packDay}）：已拒绝创建空壳待蒸馏任务`
      };
    }
    const frameCount = packBuild.manifest.counts.scenes;
    const dayBucket = cardsByDay.get(packDay);
    const segmentCount = dayBucket?.textCount ?? 0;
    const pages = Array.from(dayBucket?.pages ?? []).sort((a, b) => a - b);
    const pagesText =
      pages.length === 0
        ? '无'
        : pages.length <= 8
          ? pages.join('、')
          : `${pages.slice(0, 8).join('、')} 等 ${pages.length} 页`;
    const coverageNote =
      `PDF/PPT 文档摘录：《${doc.title}》（${doc.kind.toUpperCase()}，共 ${doc.pageCount} 页），` +
      `${frameCount} 张框选摘录截图（真实入包采样帧），覆盖第 ${pagesText} 页；` +
      `其中 ${segmentCount} 张带摘录文本或页码文本；截图与页码文本是证据，不是成品笔记，` +
      '请用 MCP + video-notes 整理后再写回 Vault。' +
      (missingSnapshotCount > 0
        ? `其中 ${missingSnapshotCount} 张旧摘录缺少对应版本的页文本快照，已仅保留已有 quoteText，未混用当前版本页文本。`
        : '');

    let existingTask: DistillTask | undefined;
    try {
      existingTask = ctx.tasks
        .listTasks({ kind: 'manual_notes' })
        .find((task) => task.packId === packId && task.status !== 'cancelled');
    } catch {
      existingTask = undefined;
    }
    if (existingTask) {
      // P03: never silently reuse a finished task after new excerpts appear.
      const previousFrames = existingTask.frameCount ?? 0;
      const contentGrew = frameCount > previousFrames || segmentCount !== existingTask.segmentCount;
      const countsStale =
        frameCount !== previousFrames || segmentCount !== existingTask.segmentCount;
      const applyTaskUpdate = (
        patch: Parameters<typeof ctx.tasks.updateTask>[0],
        check: (task: DistillTask | null) => boolean
      ): { ok: true } | { ok: false; error: string } => {
        let failedMessage: string | null = null;
        try {
          const updated = ctx.tasks.updateTask(patch);
          if (updated) return { ok: true };
        } catch (error) {
          failedMessage = errorMessage(error);
        }
        // P03: updateTask returned null or threw — re-read to verify whether the
        // write actually landed. Never report success unless the task reflects it.
        let reread: DistillTask | null = null;
        try {
          reread = ctx.tasks.getTask(existingTask.id);
        } catch {
          reread = null;
        }
        if (reread && check(reread)) return { ok: true };
        return {
          ok: false,
          error: failedMessage
            ? `更新待蒸馏任务失败（task=${existingTask.id}）：${failedMessage}`
            : `更新待蒸馏任务失败（task=${existingTask.id}）：任务更新未生效，请重试`
        };
      };
      if (existingTask.status === 'distilled' || existingTask.status === 'failed') {
        if (contentGrew) {
          const reopened = applyTaskUpdate(
            {
              id: existingTask.id,
              status: 'ready_for_agent',
              progress: 100,
              progressLabel: '追加摘录后重新待蒸馏',
              frameCount,
              segmentCount,
              coverageNote: `${coverageNote}（原任务为 ${existingTask.status}；检测到新增摘录，已重新打开待办）`,
              error: null
            },
            (task) =>
              !!task &&
              task.status === 'ready_for_agent' &&
              (task.frameCount ?? 0) === frameCount &&
              task.segmentCount === segmentCount
          );
          if (!reopened.ok) return { ok: false, error: reopened.error };
        }
        ctx.events.emit('tasks:changed', { taskId: existingTask.id });
        return { ok: true, taskId: existingTask.id };
      }
      if (countsStale) {
        const updated = applyTaskUpdate(
          {
            id: existingTask.id,
            frameCount,
            segmentCount,
            coverageNote,
            progress: 100,
            progressLabel: '文档摘录已更新，等待 Agent 蒸馏'
          },
          (task) =>
            !!task && (task.frameCount ?? 0) === frameCount && task.segmentCount === segmentCount
        );
        if (!updated.ok) return { ok: false, error: updated.error };
      }
      ctx.events.emit('tasks:changed', { taskId: existingTask.id });
      return { ok: true, taskId: existingTask.id };
    }
    let task: DistillTask;
    try {
      task = ctx.tasks.createTask({
        kind: 'manual_notes',
        status: 'ready_for_agent',
        packId,
        title: `${doc.title} · 文档摘录`,
        subject: doc.subject,
        course,
        lesson: doc.title,
        sourceUrl,
        localPath: doc.filePath,
        day: packDay,
        progress: 100,
        progressLabel: '文档摘录已入池，等待 Agent 蒸馏',
        frameCount,
        segmentCount,
        durationSeconds: null,
        coverageNote
      });
    } catch (error) {
      return { ok: false, error: `创建待蒸馏任务失败：${errorMessage(error)}` };
    }
    ctx.events.emit('tasks:changed', { taskId: task.id });
    return { ok: true, taskId: task.id };
  }
}
