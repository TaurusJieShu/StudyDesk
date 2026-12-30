import { desktopSystemLabels } from '../../shared/shortcutLabels';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DocumentKind, DocumentRecord } from '../../shared/pdfPpt';
import {
  commandBudgetStats,
  CommandError,
  commandFailureText,
  messageOf,
  pythonCommandLabel,
  resolveExecutable,
  resolvePython,
  resolveSoffice,
  runCommand,
  setCommandBudgetLimit,
  tailText
} from './commands';
import { publishFileAtomic, readPngSizeFromFile, writeFileAtomic } from './crop';
import {
  createPrivateBoundedSnapshotSync,
  hashBoundedFileSync,
  readBoundedFileSync,
  MAX_PDF_PPT_SOURCE_BYTES,
  MAX_PDF_PPT_TEXT_CACHE_BYTES,
  type PrivateBoundedSnapshot
} from './boundedFileRead';
import {
  MAX_PPTX_CACHE_ENTRIES,
  MAX_PPTX_FILE_BYTES,
  parsePptxSlidesWithOrder,
  type PptxSlide
} from './pptx';
import type { PdfPptStore } from './store';

export const PDFINFO_TIMEOUT_MS = 15_000;
export const PDFTOPPM_TIMEOUT_MS = 30_000;
export const PDFTEXT_TIMEOUT_MS = 15_000;
export const SOFFICE_TIMEOUT_MS = 45_000;
export const QLMANAGE_TIMEOUT_MS = 20_000;
export const SVG_RASTER_TIMEOUT_MS = 20_000;
export const PDF_RENDER_DPI = 150;
export const TEXT_CARD_WIDTH = 1600;
export const TEXT_CARD_HEIGHT = 1600;
export const DEFAULT_RENDER_CONCURRENCY = 2;
/** Bump when page layout/rendering parameters change in an incompatible way. */
export const PDF_PPT_LAYOUT_VERSION = 'l2';

export type PdfPptErrorKind = 'password' | 'corrupt' | 'missing_tool' | 'other';

class SnapshotChangedError extends Error {
  constructor(message = '文档版本已变化，请重新加载页面后再试') {
    super(message);
    this.name = 'SnapshotChangedError';
  }
}

/** Classifies tool output / stderr into actionable error kinds (P10). */
export function classifyPdfErrorText(text: string): PdfPptErrorKind {
  const lower = String(text ?? '').toLowerCase();
  if (
    /incorrect password|password|encrypted|needs_pass|authentication required|decrypt|crypto/.test(
      lower
    )
  ) {
    return 'password';
  }
  if (
    /not a pdf|invalid pdf|不是合法|损坏|syntax error|couldn't find trailer|could not find trailer|corrupt|damaged|malformed|failed to open|fitz-open-failed|fitz-render-failed|fitz-empty|no pages|unexpected eof/.test(
      lower
    )
  ) {
    return 'corrupt';
  }
  if (
    /not found|enoent|未找到|未安装|缺少|command not found|no such file|cannot execute|无法执行/.test(
      lower
    )
  ) {
    return 'missing_tool';
  }
  return 'other';
}

/** Stable render-cache version derived from the source file fingerprint (P05). */
export function sourceSnapshotFor(doc: { sourceFingerprint?: string | null }): string {
  const fingerprint =
    typeof doc.sourceFingerprint === 'string' && doc.sourceFingerprint
      ? doc.sourceFingerprint
      : 'unknown';
  return `src-${crypto.createHash('sha256').update(fingerprint).digest('hex').slice(0, 12)}`;
}

export type RenderMode = 'full' | 'preview' | 'text-card';

function defaultRenderModeFor(doc: {
  kind?: DocumentKind;
  convertedPdfPath?: string | null;
  previewOnly?: boolean;
  sourceFingerprint?: string | null;
}): RenderMode {
  if (doc.kind === 'pdf') return 'full';
  if (doc.convertedPdfPath) return 'full';
  if (doc.previewOnly) return 'preview';
  if (doc.kind === 'pptx') return 'text-card';
  if (doc.kind === 'ppt') return 'preview';
  return doc.sourceFingerprint ? 'full' : 'text-card';
}

function sourceVersionForParts(
  sourceToken: string,
  mode: RenderMode,
  conversionRevision?: string | null
): string {
  const conversion =
    mode === 'full' && conversionRevision
      ? `conv-${conversionRevision.slice(0, 8)}`
      : mode === 'full' && conversionRevision === null
        ? 'conv-legacy'
        : 'none';
  return `${sourceToken}-${PDF_PPT_LAYOUT_VERSION}-${mode}-${conversion}`;
}

export function conversionRevisionForFile(filePath: string): string | undefined {
  const fingerprint = fileFingerprint(filePath);
  if (!fingerprint) return undefined;
  return conversionRevisionForFingerprint(fingerprint);
}

function conversionRevisionForFingerprint(fingerprint: string): string {
  return crypto.createHash('sha256').update(fingerprint).digest('hex').slice(0, 8);
}

/**
 * P0-01/P1-09: public immutable page snapshot. The source fingerprint identifies
 * document content; the mode distinguishes full conversion from fallback
 * preview/text cards so their coordinates and caches never mix.
 */
export function documentVersionFor(
  doc: {
    sourceFingerprint?: string | null;
    convertedPdfPath?: string | null;
    previewOnly?: boolean;
    conversionRevision?: string | null;
    kind?: DocumentKind;
  },
  mode?: RenderMode
): string {
  const resolvedMode = mode ?? defaultRenderModeFor(doc);
  const conversionRevision =
    resolvedMode === 'full' && doc.convertedPdfPath ? (doc.conversionRevision ?? null) : undefined;
  return sourceVersionForParts(sourceSnapshotFor(doc), resolvedMode, conversionRevision);
}

export function versionForFingerprint(fingerprint: string | null): string {
  return crypto
    .createHash('sha256')
    .update(fingerprint ?? 'unknown')
    .digest('hex')
    .slice(0, 12);
}

/**
 * Streaming content SHA-256 fingerprint used to detect same-path file
 * replacement even when size and mtime are preserved (Astra #06 P0-02).
 */
export function fileFingerprint(filePath: string): string | null {
  try {
    return hashBoundedFileSync(filePath, {
      maxBytes: MAX_PDF_PPT_SOURCE_BYTES,
      allowEmpty: true
    }).fingerprint;
  } catch {
    return null;
  }
}

/**
 * P07: bounded async render pool. Limits concurrent subprocess renders (<= 2
 * by default). `run` keeps FIFO ordering; `runLatest` supersedes queued pages
 * of the same document while preserving running work, other documents and
 * non-cancellable crop/excerpt tasks.
 */
export type RenderPoolOutcome<T> = { status: 'completed'; value: T } | { status: 'superseded' };

export interface RenderQueueOptions {
  /** Higher priority runs first (crop/excerpt tasks sit above page flipping). */
  priority?: number;
  /** Interactive page flips can be superseded by a newer page for the same doc. */
  cancellable?: boolean;
  /**
   * P07: reading-window identity. Rendering one document in two windows must
   * not let one window's page flip supersede the other's queue. Defaults to
   * `'main'`.
   */
  windowId?: string;
}

export const RENDER_PRIORITY_PAGE = 0;
export const RENDER_PRIORITY_CROP = 10;

interface RenderQueueEntry {
  key: string | null;
  priority: number;
  cancellable: boolean;
  promote: boolean;
  task: () => Promise<unknown>;
  resolve: (outcome: RenderPoolOutcome<unknown>) => void;
  reject: (error: unknown) => void;
}

export class RenderPool {
  private active = 0;
  private readonly queue: RenderQueueEntry[] = [];
  private readonly activeKeys = new Set<string>();

  constructor(readonly limit: number = DEFAULT_RENDER_CONCURRENCY) {}

  get activeCount(): number {
    return this.active;
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  isRunning(key: string): boolean {
    return this.activeKeys.has(key);
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    const outcome = await this.submit<T>(task, {
      key: null,
      priority: RENDER_PRIORITY_PAGE,
      cancellable: false,
      promote: false
    });
    if (outcome.status === 'superseded') {
      throw new Error('render pool task was superseded unexpectedly');
    }
    return outcome.value;
  }

  /**
   * P07: keyed scheduler for interactive page flips. A newer cancellable
   * request for the same key (docId) resolves still-queued older pages as
   * `superseded`, keeps running work and other docIds, and jumps ahead of
   * queued pages while staying behind high-priority crop/excerpt tasks.
   */
  runLatest<T>(
    key: string,
    task: () => Promise<T>,
    options: RenderQueueOptions = {}
  ): Promise<RenderPoolOutcome<T>> {
    const cancellable = options.cancellable !== false;
    return this.submit<T>(task, {
      key,
      priority: options.priority ?? RENDER_PRIORITY_PAGE,
      cancellable,
      promote: cancellable
    });
  }

  /**
   * P1-06: cancel only work that has not started yet. Running work is left
   * alone so another window / non-cancellable excerpt subscriber can finish.
   */
  cancelQueued(key: string): number {
    let cancelled = 0;
    for (let index = this.queue.length - 1; index >= 0; index -= 1) {
      const queued = this.queue[index]!;
      if (queued.key !== key) continue;
      this.queue.splice(index, 1);
      queued.resolve({ status: 'superseded' });
      cancelled += 1;
    }
    return cancelled;
  }

  /** Raise the queued priority for a key without touching running tasks. */
  reprioritize(key: string, priority: number): void {
    for (const queued of this.queue) {
      if (queued.key === key) queued.priority = Math.max(queued.priority, priority);
    }
  }

  /** P1-07: remove every queued entry whose key starts with a document id. */
  cancelQueuedPrefix(prefix: string): number {
    let cancelled = 0;
    for (let index = this.queue.length - 1; index >= 0; index -= 1) {
      const queued = this.queue[index]!;
      if (!queued.key || !queued.key.startsWith(prefix)) continue;
      this.queue.splice(index, 1);
      queued.resolve({ status: 'superseded' });
      cancelled += 1;
    }
    return cancelled;
  }

  private submit<T>(
    task: () => Promise<T>,
    options: { key: string | null; priority: number; cancellable: boolean; promote: boolean }
  ): Promise<RenderPoolOutcome<T>> {
    return new Promise<RenderPoolOutcome<T>>((resolve, reject) => {
      const entry: RenderQueueEntry = {
        key: options.key,
        priority: options.priority,
        cancellable: options.cancellable,
        promote: options.promote,
        task,
        resolve: resolve as (outcome: RenderPoolOutcome<unknown>) => void,
        reject
      };
      if (entry.cancellable && entry.key) {
        for (let index = this.queue.length - 1; index >= 0; index -= 1) {
          const queued = this.queue[index]!;
          if (!queued.cancellable || queued.key !== entry.key) continue;
          this.queue.splice(index, 1);
          queued.resolve({ status: 'superseded' });
        }
      }
      if (this.active < this.limit && this.queue.length === 0) {
        this.startEntry(entry);
        return;
      }
      let insertAt = this.queue.length;
      if (entry.promote) {
        insertAt = 0;
        while (insertAt < this.queue.length && this.queue[insertAt]!.priority > entry.priority) {
          insertAt += 1;
        }
      } else {
        while (insertAt > 0 && this.queue[insertAt - 1]!.priority < entry.priority) {
          insertAt -= 1;
        }
      }
      this.queue.splice(insertAt, 0, entry);
    });
  }

  private startEntry(entry: RenderQueueEntry): void {
    this.active += 1;
    if (entry.key) this.activeKeys.add(entry.key);
    void Promise.resolve()
      .then(() => entry.task())
      .then(
        (value) => entry.resolve({ status: 'completed', value }),
        (error) => entry.reject(error)
      )
      .finally(() => {
        this.active -= 1;
        if (entry.key) this.activeKeys.delete(entry.key);
        this.drain();
      });
  }

  private drain(): void {
    while (this.active < this.limit && this.queue.length > 0) {
      let bestIndex = 0;
      for (let index = 1; index < this.queue.length; index += 1) {
        if (this.queue[index]!.priority > this.queue[bestIndex]!.priority) bestIndex = index;
      }
      const [entry] = this.queue.splice(bestIndex, 1);
      if (entry) this.startEntry(entry);
    }
  }
}

const FONT_FAMILY =
  "'PingFang SC','Hiragino Sans GB','Microsoft YaHei','Noto Sans CJK SC','Noto Sans SC',sans-serif";

const FITZ_PROBE_SCRIPT = [
  'import sys',
  'try:',
  '    import fitz',
  'except Exception as exc:',
  '    sys.stderr.write("fitz-missing: %s" % exc)',
  '    raise SystemExit(3)',
  'try:',
  '    doc = fitz.open(sys.argv[1])',
  '    if getattr(doc, "needs_pass", 0):',
  '        sys.stderr.write("fitz-needs-pass: encrypted PDF requires password")',
  '        raise SystemExit(6)',
  '    count = int(doc.page_count)',
  'except Exception as exc:',
  '    sys.stderr.write("fitz-open-failed: %s" % exc)',
  '    raise SystemExit(4)',
  'if count < 1:',
  '    sys.stderr.write("fitz-empty: 0 pages")',
  '    raise SystemExit(5)',
  'print(count)'
].join('\n');

const FITZ_RENDER_SCRIPT = [
  'import sys',
  'try:',
  '    import fitz',
  'except Exception as exc:',
  '    sys.stderr.write("fitz-missing: %s" % exc)',
  '    raise SystemExit(3)',
  'try:',
  '    doc = fitz.open(sys.argv[1])',
  '    if getattr(doc, "needs_pass", 0):',
  '        sys.stderr.write("fitz-needs-pass: encrypted PDF requires password")',
  '        raise SystemExit(6)',
  '    page_no = int(sys.argv[2])',
  '    out_path = sys.argv[3]',
  '    if page_no < 1 or page_no > doc.page_count:',
  '        sys.stderr.write("fitz-page-range: %d/%d" % (page_no, doc.page_count))',
  '        raise SystemExit(4)',
  '    page = doc.load_page(page_no - 1)',
  '    pix = page.get_pixmap(dpi=150)',
  '    pix.save(out_path)',
  '    print("%d %d" % (pix.width, pix.height))',
  'except SystemExit:',
  '    raise',
  'except Exception as exc:',
  '    sys.stderr.write("fitz-render-failed: %s" % exc)',
  '    raise SystemExit(5)'
].join('\n');

const FITZ_TEXT_SCRIPT = [
  'import sys',
  'try:',
  '    import fitz',
  'except Exception as exc:',
  '    sys.stderr.write("fitz-missing: %s" % exc)',
  '    raise SystemExit(3)',
  'try:',
  '    doc = fitz.open(sys.argv[1])',
  '    if getattr(doc, "needs_pass", 0):',
  '        sys.stderr.write("fitz-needs-pass: encrypted PDF requires password")',
  '        raise SystemExit(6)',
  '    page_no = int(sys.argv[2])',
  '    if page_no < 1 or page_no > doc.page_count:',
  '        sys.stderr.write("fitz-page-range: %d/%d" % (page_no, doc.page_count))',
  '        raise SystemExit(4)',
  '    page = doc.load_page(page_no - 1)',
  '    sys.stdout.write(page.get_text("text") or "")',
  'except SystemExit:',
  '    raise',
  'except Exception as exc:',
  '    sys.stderr.write("fitz-text-failed: %s" % exc)',
  '    raise SystemExit(5)'
].join('\n');

// P01: extract ONLY the text inside the user's bbox clip (never the whole page).
const FITZ_REGION_TEXT_SCRIPT = [
  'import sys',
  'try:',
  '    import fitz',
  'except Exception as exc:',
  '    sys.stderr.write("fitz-missing: %s" % exc)',
  '    raise SystemExit(3)',
  'try:',
  '    doc = fitz.open(sys.argv[1])',
  '    if getattr(doc, "needs_pass", 0):',
  '        sys.stderr.write("fitz-needs-pass: encrypted PDF requires password")',
  '        raise SystemExit(6)',
  '    page_no = int(sys.argv[2])',
  '    if page_no < 1 or page_no > doc.page_count:',
  '        sys.stderr.write("fitz-page-range: %d/%d" % (page_no, doc.page_count))',
  '        raise SystemExit(4)',
  '    page = doc.load_page(page_no - 1)',
  '    rect = page.rect',
  '    x = float(sys.argv[3]); y = float(sys.argv[4]); w = float(sys.argv[5]); h = float(sys.argv[6])',
  '    clip = fitz.Rect(rect.x0 + x * rect.width, rect.y0 + y * rect.height, rect.x0 + (x + w) * rect.width, rect.y0 + (y + h) * rect.height)',
  '    sys.stdout.write(page.get_text("text", clip=clip) or "")',
  'except SystemExit:',
  '    raise',
  'except Exception as exc:',
  '    sys.stderr.write("fitz-region-text-failed: %s" % exc)',
  '    raise SystemExit(5)'
].join('\n');

const CAIROSVG_SCRIPT = [
  'import sys',
  'try:',
  '    import cairosvg',
  'except Exception as exc:',
  '    sys.stderr.write("cairosvg-missing: %s" % exc)',
  '    raise SystemExit(3)',
  'try:',
  '    cairosvg.svg2png(url=sys.argv[1], write_to=sys.argv[2], output_width=1600, output_height=1600)',
  'except Exception as exc:',
  '    sys.stderr.write("cairosvg-failed: %s" % exc)',
  '    raise SystemExit(4)'
].join('\n');

export interface ProbeDocumentInput {
  docId: string;
  filePath: string;
  kind: DocumentKind;
  /** Render-cache version (derived from source fingerprint) for converted/preview caches. */
  version?: string;
  signal?: AbortSignal;
  /** Internal: allow conversion-only probing without recursively re-entering single-flight. */
  conversionOnly?: boolean;
}

export type ProbeDocumentResult =
  | {
      ok: true;
      pageCount: number;
      convertedPdfPath: string | null;
      engine: string;
      previewOnly?: boolean;
      pageCountUnknown?: boolean;
      conversionRevision?: string;
    }
  | { ok: false; error: string; errorKind?: PdfPptErrorKind };

export interface RenderPageData {
  ok: boolean;
  page: number;
  pageCount: number;
  width: number;
  height: number;
  imageRelPath: string;
  imageDataUrl: string | null;
  pageText: string;
  engine: string;
  error?: string;
  errorKind?: PdfPptErrorKind;
  previewOnly?: boolean;
  /** P07: true when this page was dropped for a newer request of the same doc. */
  superseded?: boolean;
  /** True when the source snapshot changed during rendering/extraction. */
  reloadRequired?: boolean;
  sourceVersion?: string;
  /** D08: only PNG-backed pages may collect a crop box. */
  canCrop?: boolean;
  canCropReason?: string;
  dependencyHint?: string;
  /**
   * Exact snapshot metadata consumed by excerpt saving. Not exposed over the
   * API; service validates and persists it against the page image/text.
   */
  snapshot?: { sourceVersion: string; pageText: string };
}

interface PngImageResult {
  ok: boolean;
  imageRelPath: string;
  width: number;
  height: number;
  engine: string;
  error?: string;
  errorKind?: PdfPptErrorKind;
  /** P07: queued page replaced by a newer page request for the same document. */
  superseded?: boolean;
  /** True when the PDF content changed between snapshot capture and publish. */
  snapshotChanged?: boolean;
  canCrop?: boolean;
  canCropReason?: string;
  dependencyHint?: string;
}

interface RenderSubscription {
  docId: string;
  page: number;
  version: string;
  mode: RenderMode;
  physicalKey: string;
  windowId: string;
  priority: number;
  cancellable: boolean;
  cancelled: boolean;
  resolve: (outcome: RenderPoolOutcome<PngImageResult>) => void;
}

export interface ExtractedPageText {
  text: string;
  engine: string;
}

function normalizePageText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/\f/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function pdfInstallHint(): string {
  const pythonCommand = pythonCommandLabel();
  return (
    `请安装 poppler（${desktopSystemLabels(process.platform).poppler}），` +
    `或安装 PyMuPDF（${pythonCommand} -m pip install pymupdf）后重试。`
  );
}

function pdfToolsHint(notes: string[]): string {
  const detail = notes.filter(Boolean).join('；') || '未能探测 PDF';
  return `${detail}。${pdfInstallHint()}`;
}

function describeFitzFailure(prefix: string, error: unknown): string {
  const pythonCommand = pythonCommandLabel();
  if (error instanceof CommandError) {
    if (/fitz-missing|No module named ['"]?fitz/i.test(error.detail)) {
      return `${prefix}：${pythonCommand} 未安装 PyMuPDF（fitz）`;
    }
    if (error.kind === 'not_found') return `${prefix}：系统未找到 ${pythonCommand}`;
    return `${prefix}：${error.detail}`;
  }
  return `${prefix}：${messageOf(error)}`;
}

export async function probePdfPageCount(
  pdfPath: string,
  signal?: AbortSignal
): Promise<
  | { ok: true; pageCount: number; engine: string }
  | { ok: false; error: string; errorKind: PdfPptErrorKind }
> {
  const notes: string[] = [];
  const kinds: PdfPptErrorKind[] = [];
  try {
    const result = await runCommand('pdfinfo', [pdfPath], {
      timeoutMs: PDFINFO_TIMEOUT_MS,
      signal
    });
    const match = /^Pages:\s+(\d+)\s*$/m.exec(result.stdout);
    const count = match?.[1] ? Number(match[1]) : NaN;
    if (Number.isInteger(count) && count > 0) {
      return { ok: true, pageCount: count, engine: 'pdfinfo' };
    }
    notes.push('pdfinfo 输出缺少 Pages 字段');
  } catch (error) {
    const failure = commandFailureText('pdfinfo 读取页数失败', error);
    notes.push(failure);
    kinds.push(classifyPdfErrorText(failure));
  }

  const python = resolvePython();
  if (!python) {
    notes.push(`系统未找到 ${pythonCommandLabel()}（无法使用 PyMuPDF 降级）`);
    kinds.push('missing_tool');
  } else {
    try {
      const result = await runCommand(
        python.command,
        [...python.prefixArgs, '-c', FITZ_PROBE_SCRIPT, pdfPath],
        { timeoutMs: PDFINFO_TIMEOUT_MS, signal }
      );
      const count = Number(result.stdout.trim());
      if (Number.isInteger(count) && count > 0) {
        return { ok: true, pageCount: count, engine: 'fitz' };
      }
      notes.push('PyMuPDF 返回了无效页数');
    } catch (error) {
      const failure = describeFitzFailure('python3 + PyMuPDF 读取页数失败', error);
      notes.push(failure);
      kinds.push(classifyPdfErrorText(failure));
    }
  }
  if (kinds.includes('password')) {
    return {
      ok: false,
      error:
        '该 PDF 受密码保护 / 已加密，无法读取。请使用经过授权可读的副本（先解除密码或导出无密码 PDF）后重试。',
      errorKind: 'password'
    };
  }
  if (kinds.includes('corrupt')) {
    return {
      ok: false,
      error:
        'PDF 文件已损坏或不是有效的 PDF（无法解析页数）。请重新下载 / 重新导出该文件，或确认文件类型后重试。',
      errorKind: 'corrupt'
    };
  }
  if (kinds.every((kind) => kind === 'missing_tool')) {
    return { ok: false, error: pdfToolsHint(notes), errorKind: 'missing_tool' };
  }
  return { ok: false, error: pdfToolsHint(notes), errorKind: 'other' };
}

/**
 * Best-effort page text extraction: pdftotext when present, PyMuPDF as a
 * fallback. Scanned pages simply yield an empty string.
 */
export async function extractPdfPageText(
  pdfPath: string,
  page: number,
  signal?: AbortSignal
): Promise<{ text: string; engine: string }> {
  try {
    const result = await runCommand(
      'pdftotext',
      ['-f', String(page), '-l', String(page), '-enc', 'UTF-8', '-layout', pdfPath, '-'],
      { timeoutMs: PDFTEXT_TIMEOUT_MS, signal }
    );
    return { text: normalizePageText(result.stdout), engine: 'pdftotext' };
  } catch {
    // fall through to fitz
  }
  const python = resolvePython();
  if (python) {
    try {
      const result = await runCommand(
        python.command,
        [...python.prefixArgs, '-c', FITZ_TEXT_SCRIPT, pdfPath, String(page)],
        { timeoutMs: PDFTEXT_TIMEOUT_MS, signal }
      );
      return { text: normalizePageText(result.stdout), engine: 'fitz-text' };
    } catch {
      // best-effort extraction only
    }
  }
  return { text: '', engine: 'none' };
}

/**
 * P01: extract text strictly inside the normalized bbox. Returns empty text
 * when no clipping extraction is possible — callers must NOT fall back to
 * page-prefix text as if it were a quote.
 */
export async function extractPdfRegionText(
  pdfPath: string,
  page: number,
  bbox: { x: number; y: number; width: number; height: number },
  signal?: AbortSignal
): Promise<{ text: string; engine: string }> {
  const python = resolvePython();
  if (python) {
    try {
      const result = await runCommand(
        python.command,
        [
          ...python.prefixArgs,
          '-c',
          FITZ_REGION_TEXT_SCRIPT,
          pdfPath,
          String(page),
          String(bbox.x),
          String(bbox.y),
          String(bbox.width),
          String(bbox.height)
        ],
        { timeoutMs: PDFTEXT_TIMEOUT_MS, signal }
      );
      const text = normalizePageText(result.stdout);
      if (text) return { text, engine: 'fitz-clip' };
    } catch {
      // fall through to pdftotext -x/-y/-W/-H
    }
  }
  try {
    const info = await runCommand('pdfinfo', ['-f', String(page), '-l', String(page), pdfPath], {
      timeoutMs: PDFINFO_TIMEOUT_MS,
      signal
    });
    const sizeMatch = new RegExp(
      `^Page\\s+${page}\\s+size:\\s+([0-9.]+)\\s+x\\s+([0-9.]+)\\s+pts`,
      'm'
    ).exec(info.stdout);
    const pageWidth = sizeMatch?.[1] ? Number(sizeMatch[1]) : NaN;
    const pageHeight = sizeMatch?.[2] ? Number(sizeMatch[2]) : NaN;
    if (!Number.isFinite(pageWidth) || !Number.isFinite(pageHeight)) {
      return { text: '', engine: 'none' };
    }
    const x = Math.max(0, Math.floor(bbox.x * pageWidth));
    const y = Math.max(0, Math.floor(bbox.y * pageHeight));
    const w = Math.max(1, Math.ceil(bbox.width * pageWidth));
    const h = Math.max(1, Math.ceil(bbox.height * pageHeight));
    const result = await runCommand(
      'pdftotext',
      [
        '-f',
        String(page),
        '-l',
        String(page),
        '-x',
        String(x),
        '-y',
        String(y),
        '-W',
        String(w),
        '-H',
        String(h),
        '-enc',
        'UTF-8',
        '-layout',
        pdfPath,
        '-'
      ],
      { timeoutMs: PDFTEXT_TIMEOUT_MS, signal }
    );
    const text = normalizePageText(result.stdout);
    return { text, engine: text ? 'pdftotext-region' : 'none' };
  } catch {
    return { text: '', engine: 'none' };
  }
}

export interface ConvertResult {
  ok: boolean;
  notFound?: boolean;
  error?: string;
}

export async function convertWithSoffice(
  sourcePath: string,
  targetPdfPath: string,
  signal?: AbortSignal
): Promise<ConvertResult> {
  const soffice = resolveSoffice();
  if (!soffice) {
    return { ok: false, notFound: true, error: '系统未找到 soffice（LibreOffice）' };
  }
  const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const outDir = path.join(os.tmpdir(), `studydesk-soffice-out-${stamp}`);
  const profileDir = path.join(os.tmpdir(), `studydesk-soffice-profile-${stamp}`);
  fs.mkdirSync(outDir, { recursive: true });
  try {
    const args = [
      '--headless',
      '--nologo',
      '--norestore',
      '--nolockcheck',
      `-env:UserInstallation=${pathToFileURL(profileDir).href}`,
      '--convert-to',
      'pdf',
      '--outdir',
      outDir,
      sourcePath
    ];
    const result = await runCommand(soffice, args, { timeoutMs: SOFFICE_TIMEOUT_MS, signal });
    if (signal?.aborted) return { ok: false, error: 'LibreOffice 转换任务已取消' };
    const produced = fs
      .readdirSync(outDir)
      .filter((name) => name.toLowerCase().endsWith('.pdf'))
      .map((name) => path.join(outDir, name))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
    if (!produced) {
      const detail = tailText(result.stderr.trim() || result.stdout.trim(), 400);
      return { ok: false, error: `LibreOffice 未生成 PDF${detail ? `：${detail}` : ''}` };
    }
    publishFileAtomic(produced, targetPdfPath);
    return { ok: true };
  } catch (error) {
    if (error instanceof CommandError && error.kind === 'not_found') {
      return { ok: false, notFound: true, error: '系统未找到 soffice（LibreOffice）' };
    }
    return { ok: false, error: commandFailureText('LibreOffice 转 PDF 失败', error) };
  } finally {
    for (const dir of [outDir, profileDir]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // each temp dir is cleaned independently (P2-03)
      }
    }
  }
}

async function qlmanageToPng(
  sourcePath: string,
  targetPngPath: string,
  size: number,
  signal?: AbortSignal
): Promise<{ ok: boolean; error?: string }> {
  if (process.platform !== 'darwin') return { ok: false, error: 'qlmanage 仅 macOS 可用' };
  const qlmanage = resolveExecutable('qlmanage', ['/usr/bin/qlmanage']);
  if (!qlmanage) return { ok: false, error: '系统未找到 qlmanage' };
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-ql-'));
  try {
    await runCommand(qlmanage, ['-t', '-s', String(size), '-o', outDir, sourcePath], {
      timeoutMs: QLMANAGE_TIMEOUT_MS,
      signal
    });
    const pngs = fs
      .readdirSync(outDir)
      .filter((name) => name.toLowerCase().endsWith('.png'))
      .map((name) => path.join(outDir, name));
    const picked = pngs[0];
    if (!picked) return { ok: false, error: 'qlmanage 未生成预览图' };
    if (!readPngSizeFromFile(picked)) {
      return { ok: false, error: 'qlmanage 生成的预览不是合法 PNG' };
    }
    publishFileAtomic(picked, targetPngPath);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: commandFailureText('qlmanage 生成预览图失败', error) };
  } finally {
    try {
      fs.rmSync(outDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup; the primary result/error is preserved
    }
  }
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function charWidthUnits(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  if (code > 0x2e7f) return 1;
  if (char === ' ' || char === '\t') return 0.35;
  if (/[A-Z0-9]/.test(char)) return 0.62;
  if (/[a-z]/.test(char)) return 0.52;
  return 0.5;
}

function wrapParagraph(paragraph: string, fontSize: number, maxWidth: number): string[] {
  const clean = paragraph.replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const lines: string[] = [];
  let current = '';
  let currentWidth = 0;
  for (const char of clean) {
    const width = charWidthUnits(char) * fontSize;
    if (current && currentWidth + width > maxWidth) {
      const lastSpace = current.lastIndexOf(' ');
      if (lastSpace > current.length * 0.5 && /[A-Za-z0-9]/.test(char)) {
        lines.push(current.slice(0, lastSpace).trimEnd());
        current = current.slice(lastSpace + 1) + char;
        currentWidth = Array.from(current).reduce(
          (sum, item) => sum + charWidthUnits(item) * fontSize,
          0
        );
      } else {
        lines.push(current.trimEnd());
        current = char === ' ' ? '' : char;
        currentWidth = current ? width : 0;
      }
    } else {
      current += char;
      currentWidth += width;
    }
  }
  if (current.trim()) lines.push(current.trimEnd());
  return lines;
}

export function buildSlideTextCardSvg(input: {
  title: string;
  page: number;
  pageCount: number;
  text: string;
}): string {
  const contentLeft = 110;
  const contentTop = 250;
  const contentBottom = 1410;
  const maxWidth = TEXT_CARD_WIDTH - contentLeft * 2;
  const rawText = input.text.trim();
  let fontSize = 42;
  let lines: string[] = [];
  while (fontSize >= 22) {
    lines = rawText
      ? rawText.split(/\r?\n/).flatMap((paragraph) => wrapParagraph(paragraph, fontSize, maxWidth))
      : [];
    const lineHeight = Math.round(fontSize * 1.5);
    if (contentTop + fontSize + lines.length * lineHeight <= contentBottom) break;
    fontSize -= 2;
  }
  const lineHeight = Math.round(fontSize * 1.5);
  const maxLines = Math.max(
    1,
    Math.floor((contentBottom - contentTop - fontSize) / lineHeight) + 1
  );
  let truncated = false;
  if (lines.length > maxLines) {
    lines = lines.slice(0, maxLines);
    truncated = true;
  }
  if (lines.length === 0) lines = ['（本页没有可提取的文本；可能是图片型幻灯片。）'];

  const textNodes = lines
    .map((line, index) => {
      const y = contentTop + fontSize + index * lineHeight;
      return `<text x="${contentLeft}" y="${y}" font-size="${fontSize}" fill="#2b2a26" font-family="${FONT_FAMILY}">${xmlEscape(line)}</text>`;
    })
    .join('\n    ');
  const footerSuffix = truncated ? ' · 文本较长，已截断（完整内容见 pageText）' : '';

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${TEXT_CARD_WIDTH}" height="${TEXT_CARD_HEIGHT}" viewBox="0 0 ${TEXT_CARD_WIDTH} ${TEXT_CARD_HEIGHT}">`,
    `  <rect width="${TEXT_CARD_WIDTH}" height="${TEXT_CARD_HEIGHT}" fill="#faf6ef"/>`,
    '  <rect width="1600" height="150" fill="#fffdf9"/>',
    '  <rect y="150" width="1600" height="4" fill="#1f6f5c"/>',
    `  <text x="80" y="92" font-size="44" font-weight="600" fill="#1f3b33" font-family="${FONT_FAMILY}">${xmlEscape(input.title || '未命名文档')}</text>`,
    `  <text x="1520" y="92" text-anchor="end" font-size="28" fill="#1f6f5c" font-family="${FONT_FAMILY}">第 ${input.page} / ${input.pageCount} 页 · 文本讲义卡片</text>`,
    '  <rect x="70" y="200" width="1460" height="1260" rx="24" fill="#fffdf9" stroke="#e6dccb" stroke-width="2"/>',
    `    ${textNodes}`,
    `  <text x="80" y="1540" font-size="24" fill="#7a6f5d" font-family="${FONT_FAMILY}">StudyDesk 纯 Node PPTX 文本卡片（未安装 LibreOffice）${footerSuffix}</text>`,
    '</svg>'
  ].join('\n');
}

export function svgDataUrl(svg: string): string {
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}

function reserveTempPath(targetPath: string, tag: string): string {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = `${targetPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.${tag}.tmp`;
    let fd: number | null = null;
    try {
      fd = fs.openSync(candidate, 'wx', 0o600);
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close failure
        }
      }
    }
  }
  throw new Error(`无法创建临时文件：${targetPath}`);
}

export async function rasterizeSvgToPng(
  svgPath: string,
  targetPngPath: string,
  signal?: AbortSignal
): Promise<{ ok: boolean; engine: string; error?: string }> {
  const attempts: string[] = [];
  if (process.platform === 'darwin') {
    const result = await qlmanageToPng(svgPath, targetPngPath, TEXT_CARD_WIDTH, signal);
    if (result.ok) return { ok: true, engine: 'qlmanage' };
    attempts.push(result.error ?? 'qlmanage 失败');
  }
  const rsvg = resolveExecutable('rsvg-convert');
  if (rsvg) {
    let tempPng: string | null = null;
    try {
      tempPng = reserveTempPath(targetPngPath, 'rsvg');
      await runCommand(
        rsvg,
        ['-w', String(TEXT_CARD_WIDTH), '-h', String(TEXT_CARD_HEIGHT), '-o', tempPng, svgPath],
        { timeoutMs: SVG_RASTER_TIMEOUT_MS, signal }
      );
      if (readPngSizeFromFile(tempPng)) {
        publishFileAtomic(tempPng, targetPngPath);
        tempPng = null;
        return { ok: true, engine: 'rsvg-convert' };
      }
      attempts.push('rsvg-convert 未生成合法 PNG');
    } catch (error) {
      attempts.push(commandFailureText('rsvg-convert 失败', error));
    } finally {
      if (tempPng) {
        try {
          fs.rmSync(tempPng, { force: true });
        } catch {
          // best-effort cleanup
        }
      }
    }
  }
  const python = resolvePython();
  if (python) {
    let tempPng: string | null = null;
    try {
      tempPng = reserveTempPath(targetPngPath, 'cairosvg');
      await runCommand(
        python.command,
        [...python.prefixArgs, '-c', CAIROSVG_SCRIPT, svgPath, tempPng],
        { timeoutMs: SVG_RASTER_TIMEOUT_MS, signal }
      );
      if (readPngSizeFromFile(tempPng)) {
        publishFileAtomic(tempPng, targetPngPath);
        tempPng = null;
        return { ok: true, engine: 'cairosvg' };
      }
      attempts.push('cairosvg 未生成合法 PNG');
    } catch (error) {
      attempts.push(
        /cairosvg-missing|No module named ['"]?cairosvg/i.test(
          error instanceof Error ? error.message : ''
        )
          ? `${pythonCommandLabel()} 未安装 cairosvg`
          : commandFailureText('cairosvg 失败', error)
      );
    } finally {
      if (tempPng) {
        try {
          fs.rmSync(tempPng, { force: true });
        } catch {
          // best-effort cleanup
        }
      }
    }
  }
  return { ok: false, engine: 'none', error: attempts.join('；') || '系统缺少 SVG 光栅化工具' };
}

function combineEngines(imageEngine: string, textEngine: string): string {
  if (textEngine === 'none' || !textEngine) return imageEngine;
  if (imageEngine === 'cache' && textEngine === 'cache') return 'cache';
  return `${imageEngine}+${textEngine}`;
}

/**
 * Cross-platform page renderer + text extractor with cache-first reads:
 *   PDF       → pdfinfo / pdftoppm / pdftotext, falling back to python3 + fitz
 *   PPT/PPTX  → soffice PDF cache, then PDF pipeline; without LibreOffice the
 *               pure-Node PPTX XML parser feeds a text-card SVG→PNG fallback
 *               (plus optional macOS qlmanage preview).
 */
export class DocumentRenderer {
  private readonly pptxCache = new Map<
    string,
    { fingerprint: string; slides: PptxSlide[]; orderKnown: boolean }
  >();
  private readonly pool: RenderPool;
  private readonly inflightRenders = new Map<
    string,
    {
      key: string;
      subscribers: Set<RenderSubscription>;
      promise: Promise<PngImageResult>;
    }
  >();
  private readonly conversions = new Map<
    string,
    Promise<{ result: ConvertResult; convertedAbs: string; convertedRel: string }>
  >();
  private readonly probes = new Map<string, Promise<ProbeDocumentResult>>();
  private readonly textExtractions = new Map<string, Promise<ExtractedPageText>>();
  private readonly generations = new Map<string, number>();
  private readonly activeControllers = new Map<string, Set<AbortController>>();
  private readonly latestWindowPage = new Map<string, RenderSubscription>();
  private readonly activeOperations = new Map<string, Set<Promise<unknown>>>();
  private readonly verifiedFileVersions = new Map<
    string,
    { statKey: string; fingerprint: string }
  >();
  private readonly ioCounters = {
    sourceHashes: 0,
    snapshotCopies: 0,
    cacheReads: 0
  };

  constructor(
    private readonly store: PdfPptStore,
    options: {
      poolLimit?: number;
      commandLimit?: number;
      convert?: typeof convertWithSoffice;
      extractPageText?: typeof extractPdfPageText;
      extractRegionText?: typeof extractPdfRegionText;
      probePdf?: typeof probePdfPageCount;
      rasterizeSvg?: typeof rasterizeSvgToPng;
    } = {}
  ) {
    this.pool = new RenderPool(options.poolLimit ?? DEFAULT_RENDER_CONCURRENCY);
    setCommandBudgetLimit(options.commandLimit ?? options.poolLimit ?? DEFAULT_RENDER_CONCURRENCY);
    this.convert =
      options.convert ??
      ((sourcePath, targetPdfPath, signal) =>
        convertWithSoffice(sourcePath, targetPdfPath, signal));
    this.extractPageText =
      options.extractPageText ??
      ((pdfPath, page, signal) => extractPdfPageText(pdfPath, page, signal));
    this.extractRegionTextFn =
      options.extractRegionText ??
      ((pdfPath, page, bbox, signal) => extractPdfRegionText(pdfPath, page, bbox, signal));
    this.probePdf = options.probePdf ?? ((pdfPath, signal) => probePdfPageCount(pdfPath, signal));
    this.rasterizeSvg =
      options.rasterizeSvg ??
      ((svgPath, targetPngPath, signal) => rasterizeSvgToPng(svgPath, targetPngPath, signal));
  }

  private readonly convert: typeof convertWithSoffice;
  private readonly extractPageText: typeof extractPdfPageText;
  private readonly extractRegionTextFn: typeof extractPdfRegionText;
  private readonly probePdf: typeof probePdfPageCount;
  private readonly rasterizeSvg: typeof rasterizeSvgToPng;

  /** Exposed for tests / diagnostics: bounded render concurrency (P07). */
  renderPoolStats(): { active: number; pending: number; limit: number } {
    return {
      active: this.pool.activeCount,
      pending: this.pool.pendingCount,
      limit: this.pool.limit
    };
  }

  /** D03 test/diagnostic counters for the hot-cache short path. */
  resetRenderIoCounters(): void {
    this.ioCounters.sourceHashes = 0;
    this.ioCounters.snapshotCopies = 0;
    this.ioCounters.cacheReads = 0;
  }

  renderIoStats(): { sourceHashes: number; snapshotCopies: number; cacheReads: number } {
    return { ...this.ioCounters };
  }

  private statKeyFor(stat: fs.BigIntStats): string {
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  }

  /**
   * Stat-first fingerprint validation. A repeated render of an unchanged file
   * performs only cheap stat calls; the expensive SHA-256 pass runs only when
   * the inode/size/mtime/ctime identity changes (including same-path replace
   * with an mtime-preserving write).
   */
  private fingerprintFromStat(filePath: string, stat: fs.BigIntStats | null): string | null {
    if (!stat) return null;
    const resolved = path.resolve(filePath);
    const key = this.statKeyFor(stat);
    const cached = this.verifiedFileVersions.get(resolved);
    if (cached && cached.statKey === key) {
      return cached.fingerprint;
    }
    this.ioCounters.sourceHashes += 1;
    const fingerprint = fileFingerprint(resolved);
    if (!fingerprint) return null;
    this.verifiedFileVersions.set(resolved, {
      statKey: key,
      fingerprint
    });
    while (this.verifiedFileVersions.size > 64) {
      const oldest = this.verifiedFileVersions.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.verifiedFileVersions.delete(oldest);
    }
    return fingerprint;
  }

  /** Public stat-first source fingerprint used by the service entry/exit checks. */
  sourceFingerprintFor(filePath: string): string | null {
    let stat: fs.BigIntStats;
    try {
      stat = fs.statSync(filePath, { bigint: true });
    } catch {
      return null;
    }
    if (!stat.isFile()) return null;
    return this.fingerprintFromStat(filePath, stat);
  }

  private sameStatInequality(before: fs.BigIntStats, after: fs.BigIntStats): boolean {
    return (
      before.dev === after.dev &&
      before.ino === after.ino &&
      before.size === after.size &&
      before.mtimeNs === after.mtimeNs &&
      before.ctimeNs === after.ctimeNs
    );
  }

  private assertStatUnchanged(filePath: string, expected: fs.BigIntStats): void {
    let current: fs.BigIntStats;
    try {
      current = fs.statSync(filePath, { bigint: true });
    } catch {
      throw new SnapshotChangedError(`文档已不可读取：${filePath}`);
    }
    if (!current.isFile() || !this.sameStatInequality(expected, current)) {
      throw new SnapshotChangedError();
    }
  }

  /**
   * D03: a cache hit still has to prove the source did not change. Cheap path:
   * compare the stat captured immediately before the cache lookup, then hash
   * only when size/mtime differs. That catches a same-path replacement while
   * avoiding a full file read on every hot page flip.
   */
  private sourceStillMatchesSnapshot(snapshot: { path: string; stat: fs.BigIntStats }): boolean {
    let current: fs.BigIntStats;
    try {
      current = fs.statSync(snapshot.path, { bigint: true });
    } catch {
      return false;
    }
    if (!current.isFile() || !this.sameStatInequality(snapshot.stat, current)) {
      // A same-path replacement is exactly what the cheap path must notice.
      this.verifiedFileVersions.delete(path.resolve(snapshot.path));
      return false;
    }
    return true;
  }

  private tryHotCachePage(
    doc: DocumentRecord,
    page: number,
    sourceVersion: string,
    mode: RenderMode,
    sourceStat: fs.BigIntStats,
    generation: number
  ): RenderPageData | null {
    if (!this.isGenerationCurrent(doc.id, generation)) return null;
    const pngRel = this.store.pageCacheRelPath(doc.id, page, sourceVersion, mode);
    const pngAbs = this.store.resolveAsset(pngRel);
    this.ioCounters.cacheReads += 1;
    const imageSize = readPngSizeFromFile(pngAbs);
    if (!imageSize) return null;
    const textRel = this.store.pageTextCacheRelPath(doc.id, page, sourceVersion, mode);
    const textAbs = this.store.resolveAsset(textRel);
    let pageText = '';
    this.ioCounters.cacheReads += 1;
    try {
      pageText = readBoundedFileSync(textAbs, {
        maxBytes: MAX_PDF_PPT_TEXT_CACHE_BYTES,
        allowEmpty: true
      }).data.toString('utf8');
    } catch {
      return null;
    }
    if (!this.sourceStillMatchesSnapshot({ path: doc.filePath, stat: sourceStat })) {
      return null;
    }
    if (!this.isGenerationCurrent(doc.id, generation)) return null;
    // The source was validated by stat immediately before the cache lookup.
    return {
      ok: true,
      page,
      pageCount: Math.max(1, doc.pageCount),
      width: imageSize.width,
      height: imageSize.height,
      imageRelPath: pngRel,
      imageDataUrl: null,
      pageText,
      engine: combineEngines('cache', 'cache'),
      sourceVersion,
      canCrop: true,
      snapshot: { sourceVersion, pageText }
    };
  }

  private renderModeForDocument(doc: DocumentRecord): RenderMode {
    if (doc.kind === 'pdf') return 'full';
    if (this.resolvePdfPath(doc)) return 'full';
    if (doc.previewOnly === true) return 'preview';
    return 'text-card';
  }

  /** Public snapshot id for the document's current render mode. */
  sourceVersionForDocument(doc: DocumentRecord, mode?: RenderMode): string {
    const resolvedMode = mode ?? this.renderModeForDocument(doc);
    let conversionRevision: string | undefined = doc.conversionRevision ?? undefined;
    if (resolvedMode === 'full' && doc.convertedPdfPath) {
      try {
        const convertedAbs = path.isAbsolute(doc.convertedPdfPath)
          ? doc.convertedPdfPath
          : this.store.resolveAsset(doc.convertedPdfPath);
        conversionRevision =
          conversionRevisionForFile(convertedAbs) ?? doc.conversionRevision ?? undefined;
      } catch {
        conversionRevision = doc.conversionRevision ?? undefined;
      }
    }
    return documentVersionFor({ ...doc, conversionRevision }, resolvedMode);
  }

  private captureDocumentSnapshot(
    doc: DocumentRecord,
    mode?: RenderMode,
    preverified?: { sourceFingerprint: string; sourceStat: fs.BigIntStats }
  ):
    | {
        ok: true;
        version: string;
        sourceFingerprint: string;
        pdfAbs: string | null;
        pdfFingerprint: string | null;
        sourceStat: fs.BigIntStats;
      }
    | { ok: false; error: string; version: string } {
    const initialStat = preverified
      ? preverified.sourceStat
      : (() => {
          try {
            return fs.statSync(doc.filePath, { bigint: true });
          } catch {
            return null;
          }
        })();
    const sourceFingerprint = preverified
      ? preverified.sourceFingerprint
      : initialStat
        ? this.fingerprintFromStat(doc.filePath, initialStat)
        : null;
    const afterStat = preverified
      ? preverified.sourceStat
      : (() => {
          try {
            return fs.statSync(doc.filePath, { bigint: true });
          } catch {
            return null;
          }
        })();
    if (
      !sourceFingerprint ||
      !initialStat ||
      !afterStat ||
      !initialStat.isFile() ||
      initialStat.dev !== afterStat.dev ||
      initialStat.ino !== afterStat.ino ||
      initialStat.size !== afterStat.size ||
      initialStat.mtimeNs !== afterStat.mtimeNs ||
      initialStat.ctimeNs !== afterStat.ctimeNs
    ) {
      return {
        ok: false,
        error: `文档原文件不存在、不可读取或在读取期间发生变化：${doc.filePath}`,
        version: this.sourceVersionForDocument(doc, mode)
      };
    }
    if (doc.sourceFingerprint && doc.sourceFingerprint !== sourceFingerprint) {
      return {
        ok: false,
        error: '文档版本已变化，请重新加载页面后再试',
        version: this.sourceVersionForDocument(doc, mode)
      };
    }
    const resolvedMode = mode ?? this.renderModeForDocument(doc);
    let pdfAbs: string | null = null;
    let pdfFingerprint: string | null = null;
    if (resolvedMode === 'full') {
      pdfAbs = this.resolvePdfPath(doc);
      if (!pdfAbs) {
        return {
          ok: false,
          error: '文档转换 PDF 缺失，请重新导入或安装 LibreOffice 后重试',
          version: this.sourceVersionForDocument(doc, resolvedMode)
        };
      }
      pdfFingerprint =
        doc.kind === 'pdf' && path.resolve(pdfAbs) === path.resolve(doc.filePath)
          ? sourceFingerprint
          : this.sourceFingerprintFor(pdfAbs);
      if (!pdfFingerprint) {
        return {
          ok: false,
          error: '文档转换 PDF 无法读取，请重新导入后再试',
          version: this.sourceVersionForDocument(doc, resolvedMode)
        };
      }
    }
    const conversionRevision =
      resolvedMode === 'full' && doc.kind !== 'pdf' && doc.convertedPdfPath && pdfFingerprint
        ? conversionRevisionForFingerprint(pdfFingerprint)
        : (doc.conversionRevision ?? undefined);
    const version = documentVersionFor(
      { ...doc, sourceFingerprint, conversionRevision },
      resolvedMode
    );
    return {
      ok: true,
      version,
      sourceFingerprint,
      pdfAbs,
      pdfFingerprint,
      sourceStat: afterStat
    };
  }

  private assertFileSnapshot(filePath: string | null, expectedFingerprint: string | null): void {
    if (!filePath || !expectedFingerprint) return;
    if (fileFingerprint(filePath) !== expectedFingerprint) {
      throw new SnapshotChangedError();
    }
  }

  /**
   * Audit #07 P0-02: freeze the source/converted PDF into one private copy for
   * the whole request so render, page-text and region-text tools never reopen
   * a mutable path that can go A -> B -> A mid-extraction.
   */
  private createRequestPdfSnapshot(
    pdfAbs: string,
    expectedFingerprint: string | null
  ): { ok: true; snapshot: PrivateBoundedSnapshot } | { ok: false; error: string } {
    this.ioCounters.snapshotCopies += 1;
    try {
      const snapshot = createPrivateBoundedSnapshotSync(pdfAbs, {
        maxBytes: MAX_PDF_PPT_SOURCE_BYTES,
        allowEmpty: false
      });
      if (expectedFingerprint && snapshot.fingerprint !== expectedFingerprint) {
        snapshot.cleanup();
        return {
          ok: false,
          error: 'PDF 内容在创建私有快照时发生变化，请重新加载页面后再试'
        };
      }
      return { ok: true, snapshot };
    } catch (error) {
      return { ok: false, error: `读取 PDF 私有快照失败：${messageOf(error)}` };
    }
  }

  private verifyPrivateSnapshot(snapshot: PrivateBoundedSnapshot): void {
    try {
      const current = hashBoundedFileSync(snapshot.filePath, {
        maxBytes: MAX_PDF_PPT_SOURCE_BYTES,
        allowEmpty: false
      });
      if (current.fingerprint !== snapshot.fingerprint || current.size !== snapshot.size) {
        throw new SnapshotChangedError('PDF 私有快照摘要校验失败，请重新加载页面后再试');
      }
    } catch (error) {
      if (error instanceof SnapshotChangedError) throw error;
      throw new SnapshotChangedError('PDF 私有快照无法复核，请重新加载页面后再试');
    }
  }

  /** P1-07: invalidate a document generation and abort its in-flight tools. */
  cancelDocumentWork(docId: string): void {
    this.generations.set(docId, (this.generations.get(docId) ?? 0) + 1);
    const controllers = this.activeControllers.get(docId);
    if (controllers) {
      for (const controller of controllers) {
        try {
          controller.abort();
        } catch {
          // ignore abort errors
        }
      }
      this.activeControllers.delete(docId);
    }
    for (const [key, entry] of this.inflightRenders) {
      if (!key.startsWith(`${docId}:`)) continue;
      for (const subscriber of entry.subscribers) {
        if (subscriber.cancelled) continue;
        subscriber.cancelled = true;
        subscriber.resolve({ status: 'superseded' });
      }
      entry.subscribers.clear();
      this.inflightRenders.delete(key);
    }
    for (const [key, subscriber] of this.latestWindowPage) {
      if (subscriber.docId === docId) this.latestWindowPage.delete(key);
    }
    this.pool.cancelQueuedPrefix(`${docId}:`);
  }

  /** Dispose helper: invalidate every known document and clear all queues. */
  cancelAllWork(): void {
    const docIds = new Set<string>([
      ...this.generations.keys(),
      ...this.activeControllers.keys(),
      ...this.activeOperations.keys(),
      ...Array.from(this.inflightRenders.keys(), (key) => key.split(':')[0] ?? '')
    ]);
    for (const docId of docIds) {
      if (docId) this.cancelDocumentWork(docId);
    }
    this.pool.cancelQueuedPrefix('');
  }

  /** P1-07: bounded wait for running physical renders / tools to settle. */
  async drain(
    timeoutMs = 5_000,
    docId?: string,
    options: { waitForRunning?: boolean } = {}
  ): Promise<{ drained: boolean; pending: number }> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    const pendingOperations = (): number => {
      if (docId !== undefined) return this.activeOperations.get(docId)?.size ?? 0;
      let total = 0;
      for (const operations of this.activeOperations.values()) total += operations.size;
      return total;
    };
    const hasPending = (): boolean => {
      if (docId !== undefined) return pendingOperations() > 0;
      if (options.waitForRunning) {
        return (
          this.pool.activeCount > 0 || commandBudgetStats().active > 0 || pendingOperations() > 0
        );
      }
      return pendingOperations() > 0;
    };
    while (hasPending()) {
      if (Date.now() >= deadline) {
        const pending =
          docId !== undefined
            ? pendingOperations()
            : this.pool.activeCount + commandBudgetStats().active + pendingOperations();
        return {
          drained: false,
          pending
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return { drained: true, pending: 0 };
  }

  private trackOperation<T>(docId: string, promise: Promise<T>): Promise<T> {
    const operations = this.activeOperations.get(docId) ?? new Set<Promise<unknown>>();
    operations.add(promise);
    this.activeOperations.set(docId, operations);
    const cleanup = (): void => {
      operations.delete(promise);
      if (operations.size === 0) this.activeOperations.delete(docId);
    };
    void promise.then(cleanup, cleanup);
    return promise;
  }

  private generationFor(docId: string): number {
    return this.generations.get(docId) ?? 0;
  }

  private isGenerationCurrent(docId: string, generation: number): boolean {
    return this.generationFor(docId) === generation;
  }

  private controllerFor(docId: string): AbortController {
    const controller = new AbortController();
    const controllers = this.activeControllers.get(docId) ?? new Set<AbortController>();
    controllers.add(controller);
    this.activeControllers.set(docId, controllers);
    return controller;
  }

  private releaseController(docId: string, controller: AbortController): void {
    const controllers = this.activeControllers.get(docId);
    if (!controllers) return;
    controllers.delete(controller);
    if (controllers.size === 0) this.activeControllers.delete(docId);
  }

  private cachedConversion(
    docId: string,
    version: string,
    sourcePath: string,
    signal: AbortSignal | undefined,
    generation: number
  ): Promise<{ result: ConvertResult; convertedAbs: string; convertedRel: string }> {
    const rel = this.store.convertedPdfRelPath(docId, version);
    const abs = this.store.resolveAsset(rel);
    try {
      hashBoundedFileSync(abs, { maxBytes: MAX_PDF_PPT_SOURCE_BYTES });
      return Promise.resolve({ result: { ok: true }, convertedAbs: abs, convertedRel: rel });
    } catch {
      // missing, empty, non-regular or oversized cache -> reconvert below
    }
    const key = `${docId}:${version}`;
    const existing = this.conversions.get(key);
    if (existing) return existing;
    const task = this.trackOperation(
      docId,
      (async () => {
        const result = await this.convert(sourcePath, abs, signal);
        if (result.ok && !this.isGenerationCurrent(docId, generation)) {
          try {
            fs.rmSync(abs, { force: true });
          } catch {
            // ignore stale conversion cleanup
          }
          return {
            result: { ok: false, error: '文档已删除，转换结果已丢弃' },
            convertedAbs: abs,
            convertedRel: rel
          };
        }
        return { result, convertedAbs: abs, convertedRel: rel };
      })()
    );
    this.conversions.set(key, task);
    void task.then(
      () => {
        if (this.conversions.get(key) === task) this.conversions.delete(key);
      },
      () => {
        if (this.conversions.get(key) === task) this.conversions.delete(key);
      }
    );
    return task;
  }

  async probeDocument(input: ProbeDocumentInput): Promise<ProbeDocumentResult> {
    const version = input.version ?? 'v0';
    const fingerprintVersion = version.startsWith('src-') ? version : `src-${version}`;
    const key = `${input.kind}:${input.docId}:${fingerprintVersion}`;
    const existing = this.probes.get(key);
    if (existing) return existing;
    const generation = this.generationFor(input.docId);
    const controller = input.signal ? null : this.controllerFor(input.docId);
    const signal = input.signal ?? controller?.signal;
    const task = this.trackOperation(
      input.docId,
      (async (): Promise<ProbeDocumentResult> => {
        try {
          const result = await this.probeDocumentNow(input, fingerprintVersion, signal, generation);
          if (!this.isGenerationCurrent(input.docId, generation)) {
            return { ok: false, error: '文档已删除，探测结果已丢弃', errorKind: 'other' };
          }
          return result;
        } finally {
          if (controller) this.releaseController(input.docId, controller);
        }
      })()
    );
    this.probes.set(key, task);
    void task.then(
      () => {
        if (this.probes.get(key) === task) this.probes.delete(key);
      },
      () => {
        if (this.probes.get(key) === task) this.probes.delete(key);
      }
    );
    return task;
  }

  private async probeDocumentNow(
    input: ProbeDocumentInput,
    version: string,
    signal: AbortSignal | undefined,
    generation: number
  ): Promise<ProbeDocumentResult> {
    if (input.kind === 'pdf') {
      const probe = await this.probePdf(input.filePath, signal);
      if (!probe.ok) return probe;
      return {
        ok: true,
        pageCount: probe.pageCount,
        convertedPdfPath: null,
        engine: probe.engine,
        previewOnly: false,
        pageCountUnknown: false
      };
    }
    const conversion = await this.cachedConversion(
      input.docId,
      version,
      input.filePath,
      signal,
      generation
    );
    if (signal?.aborted) {
      return { ok: false, error: '文档探测任务已取消', errorKind: 'other' };
    }
    const failures: string[] = [];
    if (conversion.result.ok) {
      const probe = await this.probePdf(conversion.convertedAbs, signal);
      if (probe.ok) {
        return {
          ok: true,
          pageCount: probe.pageCount,
          convertedPdfPath: conversion.convertedRel,
          engine: `soffice+${probe.engine}`,
          previewOnly: false,
          pageCountUnknown: false,
          conversionRevision: conversionRevisionForFile(conversion.convertedAbs)
        };
      }
      failures.push(probe.error);
      try {
        fs.rmSync(conversion.convertedAbs, { force: true });
      } catch {
        // ignore stale/invalid converted PDF cleanup
      }
    } else {
      failures.push(conversion.result.error ?? 'LibreOffice 不可用');
    }
    if (input.kind === 'pptx') {
      try {
        const parsed = this.parsePptxFile(input.filePath, input.docId);
        return {
          ok: true,
          pageCount: parsed.slides.length,
          convertedPdfPath: null,
          engine: 'pptx-xml',
          previewOnly: false,
          pageCountUnknown: false
        };
      } catch (error) {
        failures.push(`PPTX XML 解析失败：${messageOf(error)}`);
      }
    } else if (process.platform === 'darwin') {
      const previewRel = this.store.pageCacheRelPath(
        input.docId,
        1,
        sourceVersionForParts(version, 'preview'),
        'preview'
      );
      const previewAbs = this.store.resolveAsset(previewRel);
      const preview = await qlmanageToPng(input.filePath, previewAbs, 1600, signal);
      if (preview.ok) {
        return {
          ok: true,
          pageCount: 1,
          convertedPdfPath: null,
          engine: 'qlmanage',
          previewOnly: true,
          pageCountUnknown: true
        };
      }
      failures.push(preview.error ?? 'qlmanage 生成预览失败');
    }
    const joined = failures.join('；') || '未知原因';
    const errorKind: PdfPptErrorKind = (() => {
      const classified = classifyPdfErrorText(joined);
      if (classified !== 'other') return classified;
      if (/(soffice|libreoffice|qlmanage|python3|未找到|未安装)/i.test(joined))
        return 'missing_tool';
      if (input.kind === 'pptx' && /zip|eocd|损坏|failed/i.test(joined)) return 'corrupt';
      return 'other';
    })();
    if (errorKind === 'password') {
      return {
        ok: false,
        error: `无法解析 ${input.kind.toUpperCase()} 文档：该文件受密码保护 / 已加密。请使用经过授权可读的副本（先解除密码）后重试。`,
        errorKind: 'password'
      };
    }
    if (errorKind === 'corrupt') {
      return {
        ok: false,
        error: `无法解析 ${input.kind.toUpperCase()} 文档：文件已损坏或格式无效（${joined}）。请重新导出该文件后重试。`,
        errorKind: 'corrupt'
      };
    }
    const hint =
      input.kind === 'ppt'
        ? `旧版 .ppt 需要 LibreOffice 才能完整转换，请安装 LibreOffice（${desktopSystemLabels(process.platform).libreOffice}）后重试。`
        : `请安装 LibreOffice（${desktopSystemLabels(process.platform).libreOffice}）后重试，或确认该 .pptx 文件未损坏。`;
    return {
      ok: false,
      error: `无法解析 ${input.kind.toUpperCase()} 文档：${joined}。${hint}`,
      errorKind
    };
  }

  private resolvePdfPath(doc: DocumentRecord): string | null {
    if (doc.kind === 'pdf') return doc.filePath;
    if (!doc.convertedPdfPath) return null;
    try {
      const candidate = path.isAbsolute(doc.convertedPdfPath)
        ? doc.convertedPdfPath
        : this.store.resolveAsset(doc.convertedPdfPath);
      return fs.existsSync(candidate) ? candidate : null;
    } catch {
      return null;
    }
  }

  private readPptxSlides(
    doc: DocumentRecord
  ): { ok: true; slides: PptxSlide[]; orderKnown: boolean } | { ok: false; error: string } {
    try {
      const parsed = this.parsePptxFile(doc.filePath, doc.id);
      if (doc.sourceFingerprint && parsed.fingerprint !== doc.sourceFingerprint) {
        return { ok: false, error: 'PPTX 文件内容已在读取期间发生变化，请重新加载页面' };
      }
      return { ok: true, slides: parsed.slides, orderKnown: parsed.orderKnown };
    } catch (error) {
      return { ok: false, error: `读取 PPTX 失败：${messageOf(error)}` };
    }
  }

  private parsePptxFile(
    filePath: string,
    docId?: string
  ): { fingerprint: string; slides: PptxSlide[]; orderKnown: boolean } {
    const bounded = readBoundedFileSync(filePath, {
      maxBytes: MAX_PPTX_FILE_BYTES,
      allowEmpty: false
    });
    const cached = docId ? this.pptxCache.get(docId) : undefined;
    if (cached && cached.fingerprint === bounded.fingerprint) {
      this.pptxCache.delete(docId!);
      this.pptxCache.set(docId!, cached);
      return cached;
    }
    const parsed = parsePptxSlidesWithOrder(bounded.data);
    const entry = {
      fingerprint: bounded.fingerprint,
      slides: parsed.slides,
      orderKnown: parsed.orderKnown
    };
    if (docId) {
      this.pptxCache.delete(docId);
      this.pptxCache.set(docId, entry);
      while (this.pptxCache.size > MAX_PPTX_CACHE_ENTRIES) {
        const oldest = this.pptxCache.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        this.pptxCache.delete(oldest);
      }
    }
    return entry;
  }

  private async renderPdfPageImage(
    pdfAbs: string,
    docId: string,
    page: number,
    version: string,
    queue: RenderQueueOptions = {},
    mode: RenderMode = 'full',
    generation?: number,
    expectedPdfFingerprint: string | null = null
  ): Promise<PngImageResult> {
    const effectiveGeneration = generation ?? this.generationFor(docId);
    if (!this.isGenerationCurrent(docId, effectiveGeneration)) {
      return {
        ok: false,
        imageRelPath: '',
        width: 0,
        height: 0,
        engine: 'cancelled',
        errorKind: 'other',
        error: '文档已删除或更新，页面渲染已取消'
      };
    }
    if (expectedPdfFingerprint && fileFingerprint(pdfAbs) !== expectedPdfFingerprint) {
      return {
        ok: false,
        imageRelPath: '',
        width: 0,
        height: 0,
        engine: 'none',
        errorKind: 'other',
        snapshotChanged: true,
        error: 'PDF 内容在渲染期间发生变化，请重新加载页面后再试'
      };
    }
    const rel = this.store.pageCacheRelPath(docId, page, version, mode);
    const abs = this.store.resolveAsset(rel);
    const cached = readPngSizeFromFile(abs);
    if (cached) {
      return {
        ok: true,
        imageRelPath: rel,
        width: cached.width,
        height: cached.height,
        engine: 'cache'
      };
    }
    const physicalKey = `${docId}:${page}:${version}:${mode}`;
    const windowId =
      typeof queue.windowId === 'string' && queue.windowId.trim() ? queue.windowId.trim() : 'main';
    let subscriber!: RenderSubscription;
    const membership = new Promise<RenderPoolOutcome<PngImageResult>>((resolve) => {
      subscriber = {
        docId,
        page,
        version,
        mode,
        physicalKey,
        windowId,
        priority: queue.priority ?? RENDER_PRIORITY_PAGE,
        cancellable: queue.cancellable !== false,
        cancelled: false,
        resolve
      };
    });
    const subscriberResult = membership.then((outcome) =>
      outcome.status === 'completed' ? outcome.value : this.supersededOutcome()
    );
    const windowPageKey = `${docId}:${windowId}`;
    if (subscriber.cancellable) {
      const previous = this.latestWindowPage.get(windowPageKey);
      if (previous && previous.page !== page && !previous.cancelled) {
        this.retireQueuedSubscription(previous);
      }
      this.latestWindowPage.set(windowPageKey, subscriber);
      const clearLatest = (): void => {
        if (this.latestWindowPage.get(windowPageKey) === subscriber) {
          this.latestWindowPage.delete(windowPageKey);
        }
      };
      void subscriberResult.then(clearLatest, clearLatest);
    } else {
      this.latestWindowPage.delete(windowPageKey);
    }
    const existingPhysical = this.inflightRenders.get(physicalKey);
    if (existingPhysical) {
      existingPhysical.subscribers.add(subscriber);
      if (!subscriber.cancellable) {
        this.pool.reprioritize(physicalKey, RENDER_PRIORITY_CROP);
      }
      return subscriberResult;
    }
    const subscribers = new Set<RenderSubscription>([subscriber]);
    let physicalEntry: {
      key: string;
      subscribers: Set<RenderSubscription>;
      promise: Promise<PngImageResult>;
    } | null = null;
    const promise = this.trackOperation(
      docId,
      (async (): Promise<PngImageResult> => {
        let outcome: RenderPoolOutcome<PngImageResult>;
        try {
          const task = () =>
            this.renderPdfPageImageNow(
              pdfAbs,
              docId,
              page,
              version,
              rel,
              abs,
              mode,
              effectiveGeneration,
              expectedPdfFingerprint
            );
          outcome = await this.pool.runLatest(physicalKey, task, {
            priority: queue.priority ?? RENDER_PRIORITY_PAGE,
            cancellable: true,
            windowId
          });
        } catch (error) {
          if (physicalEntry && this.inflightRenders.get(physicalKey) === physicalEntry) {
            this.inflightRenders.delete(physicalKey);
          }
          const failed: PngImageResult = {
            ok: false,
            imageRelPath: '',
            width: 0,
            height: 0,
            engine: 'none',
            errorKind: 'other',
            error: `页面渲染失败：${messageOf(error)}`
          };
          for (const entry of subscribers) {
            if (!entry.cancelled) entry.resolve({ status: 'completed', value: failed });
          }
          return failed;
        }
        if (physicalEntry && this.inflightRenders.get(physicalKey) === physicalEntry) {
          this.inflightRenders.delete(physicalKey);
        }
        if (outcome.status === 'superseded') {
          for (const entry of subscribers) {
            if (!entry.cancelled) entry.resolve({ status: 'superseded' });
          }
          return this.supersededOutcome();
        }
        for (const entry of subscribers) {
          if (!entry.cancelled) entry.resolve({ status: 'completed', value: outcome.value });
        }
        return outcome.value;
      })()
    );
    physicalEntry = {
      key: physicalKey,
      subscribers,
      promise
    };
    this.inflightRenders.set(physicalKey, physicalEntry);
    const removePhysical = (): void => {
      if (physicalEntry && this.inflightRenders.get(physicalKey) === physicalEntry) {
        this.inflightRenders.delete(physicalKey);
      }
    };
    void promise.then(removePhysical, removePhysical);
    return subscriberResult;
  }

  private retireQueuedSubscription(subscriber: RenderSubscription): void {
    if (subscriber.cancelled) return;
    if (this.pool.isRunning(subscriber.physicalKey)) return;
    subscriber.cancelled = true;
    subscriber.resolve({ status: 'superseded' });
    const entry = this.inflightRenders.get(subscriber.physicalKey);
    if (!entry) return;
    entry.subscribers.delete(subscriber);
    if (entry.subscribers.size === 0) {
      this.inflightRenders.delete(subscriber.physicalKey);
      this.pool.cancelQueued(subscriber.physicalKey);
    } else if (
      Array.from(entry.subscribers).some((member) => !member.cancellable && !member.cancelled)
    ) {
      this.pool.reprioritize(subscriber.physicalKey, RENDER_PRIORITY_CROP);
    }
  }

  private supersededOutcome(): PngImageResult {
    return {
      ok: false,
      imageRelPath: '',
      width: 0,
      height: 0,
      engine: 'superseded',
      errorKind: 'other',
      superseded: true,
      error: '页面渲染已跳过：同一窗口有更新的翻页请求（superseded）'
    };
  }

  /**
   * P1-06: a window leaving only cancels its own queued physical render. Other
   * windows or non-cancellable excerpt subscribers keep it alive and promote
   * it to crop priority.
   */
  cancelWindowPage(docId: string, windowId: string): void {
    const normalizedWindow = windowId.trim() || 'main';
    for (const [windowPageKey, subscriber] of this.latestWindowPage) {
      if (subscriber.docId !== docId || subscriber.windowId !== normalizedWindow) continue;
      this.latestWindowPage.delete(windowPageKey);
      this.retireQueuedSubscription(subscriber);
    }
  }

  private async renderPdfPageImageNow(
    pdfAbs: string,
    docId: string,
    page: number,
    _version: string,
    rel: string,
    abs: string,
    mode: RenderMode = 'full',
    generation = 0,
    expectedPdfFingerprint: string | null = null
  ): Promise<PngImageResult> {
    const controller = this.controllerFor(docId);
    const signal = controller.signal;
    if (!this.isGenerationCurrent(docId, generation)) {
      this.releaseController(docId, controller);
      return {
        ok: false,
        imageRelPath: '',
        width: 0,
        height: 0,
        engine: 'cancelled',
        error: '文档已删除或更新，页面渲染已取消'
      };
    }
    try {
      const failIfCancelled = (): PngImageResult | null =>
        !this.isGenerationCurrent(docId, generation) || signal.aborted
          ? {
              ok: false,
              imageRelPath: '',
              width: 0,
              height: 0,
              engine: 'cancelled',
              error: '文档已删除或更新，页面渲染已取消'
            }
          : null;
      const snapshotFailure = (): PngImageResult | null =>
        expectedPdfFingerprint && fileFingerprint(pdfAbs) !== expectedPdfFingerprint
          ? {
              ok: false,
              imageRelPath: '',
              width: 0,
              height: 0,
              engine: 'none',
              errorKind: 'other',
              snapshotChanged: true,
              error: 'PDF 内容在渲染期间发生变化，请重新加载页面后再试'
            }
          : null;
      const changedBeforeRun = snapshotFailure();
      if (changedBeforeRun) return changedBeforeRun;
      if (fs.existsSync(abs)) {
        try {
          fs.rmSync(abs, { force: true });
        } catch {
          // ignore
        }
      }
      const pagesDir = path.dirname(abs);
      fs.mkdirSync(pagesDir, { recursive: true });
      const failures: string[] = [];

      const uniqueSuffix = () =>
        `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
      const tmpPrefix = path.join(pagesDir, `page-${page}.${uniqueSuffix()}.tmp`);
      const tmpOut = `${tmpPrefix}.png`;
      try {
        await runCommand(
          'pdftoppm',
          [
            '-png',
            '-r',
            String(PDF_RENDER_DPI),
            '-f',
            String(page),
            '-l',
            String(page),
            '-singlefile',
            pdfAbs,
            tmpPrefix
          ],
          { timeoutMs: PDFTOPPM_TIMEOUT_MS, signal }
        );
        const size = readPngSizeFromFile(tmpOut);
        if (!size) throw new Error('pdftoppm 没有生成合法 PNG');
        const cancelled = failIfCancelled();
        if (cancelled) {
          try {
            fs.rmSync(tmpOut, { force: true });
          } catch {
            // ignore
          }
          return cancelled;
        }
        const snapshotChanged = snapshotFailure();
        if (snapshotChanged) {
          try {
            fs.rmSync(tmpOut, { force: true });
          } catch {
            // ignore
          }
          return snapshotChanged;
        }
        publishFileAtomic(tmpOut, abs);
        return {
          ok: true,
          imageRelPath: rel,
          width: size.width,
          height: size.height,
          engine: 'pdftoppm'
        };
      } catch (error) {
        failures.push(commandFailureText('pdftoppm 渲染失败', error));
        try {
          fs.rmSync(tmpOut, { force: true });
        } catch {
          // ignore
        }
      }

      const python = resolvePython();
      if (python) {
        const tmpOut = path.join(pagesDir, `page-${page}.${uniqueSuffix()}.fitz.png`);
        try {
          await runCommand(
            python.command,
            [...python.prefixArgs, '-c', FITZ_RENDER_SCRIPT, pdfAbs, String(page), tmpOut],
            { timeoutMs: PDFTOPPM_TIMEOUT_MS, signal }
          );
          const size = readPngSizeFromFile(tmpOut);
          if (!size) throw new Error('PyMuPDF 没有生成合法 PNG');
          const cancelled = failIfCancelled();
          if (cancelled) {
            try {
              fs.rmSync(tmpOut, { force: true });
            } catch {
              // ignore
            }
            return cancelled;
          }
          const snapshotChanged = snapshotFailure();
          if (snapshotChanged) {
            try {
              fs.rmSync(tmpOut, { force: true });
            } catch {
              // ignore
            }
            return snapshotChanged;
          }
          publishFileAtomic(tmpOut, abs);
          return {
            ok: true,
            imageRelPath: rel,
            width: size.width,
            height: size.height,
            engine: 'fitz'
          };
        } catch (error) {
          failures.push(describeFitzFailure('python3 + PyMuPDF 渲染失败', error));
          try {
            fs.rmSync(tmpOut, { force: true });
          } catch {
            // ignore
          }
        }
      } else {
        failures.push(`系统未找到 ${pythonCommandLabel()}（无法使用 PyMuPDF 降级）`);
      }

      const snapshotChanged = snapshotFailure();
      if (snapshotChanged) return snapshotChanged;
      void mode; // mode already selected the cache path; physical commands are shared
      const joined = failures.join('；');
      const classified = classifyPdfErrorText(joined);
      const errorKind: PdfPptErrorKind = (() => {
        if (classified !== 'other') return classified;
        if (/pdftoppm|python3|未找到|未安装/i.test(joined) && failures.length > 0) {
          const onlyMissing = failures.every((item) =>
            /未找到|未安装|not found|enoent/i.test(item)
          );
          if (onlyMissing) return 'missing_tool';
        }
        return 'other';
      })();
      if (errorKind === 'password') {
        return {
          ok: false,
          imageRelPath: '',
          width: 0,
          height: 0,
          engine: 'none',
          errorKind,
          error:
            '页面渲染失败：该 PDF 受密码保护 / 已加密，无法渲染。请使用经过授权可读的副本（解除密码）后重试。'
        };
      }
      if (errorKind === 'corrupt') {
        return {
          ok: false,
          imageRelPath: '',
          width: 0,
          height: 0,
          engine: 'none',
          errorKind,
          error: `页面渲染失败：PDF 文件已损坏或无效（${joined}）。请重新导出该文件后重试。`
        };
      }
      return {
        ok: false,
        imageRelPath: '',
        width: 0,
        height: 0,
        engine: 'none',
        errorKind,
        error: `页面渲染失败：${joined}。${pdfInstallHint()}`
      };
    } finally {
      this.releaseController(docId, controller);
    }
  }

  private async getPageText(
    doc: DocumentRecord,
    page: number,
    pdfAbs: string | null,
    mode: RenderMode = 'full',
    generation?: number,
    explicitVersion?: string,
    expectedPdfFingerprint: string | null = null,
    expectedSourceFingerprint: string | null = null
  ): Promise<{ text: string; engine: string }> {
    this.assertFileSnapshot(pdfAbs, expectedPdfFingerprint);
    this.assertFileSnapshot(doc.filePath, expectedSourceFingerprint);
    const version = explicitVersion ?? this.sourceVersionForDocument(doc, mode);
    const cacheAbs = this.store.resolveAsset(
      this.store.pageTextCacheRelPath(doc.id, page, version, mode)
    );
    try {
      const cached = readBoundedFileSync(cacheAbs, {
        maxBytes: MAX_PDF_PPT_TEXT_CACHE_BYTES,
        allowEmpty: true
      });
      return { text: cached.data.toString('utf8'), engine: 'cache' };
    } catch {
      // ignore cache read errors
    }
    let text = '';
    let engine = 'none';
    if (pdfAbs) {
      const effectiveGeneration = generation ?? this.generationFor(doc.id);
      const key = `${doc.id}:${version}:${page}`;
      const existing = this.textExtractions.get(key);
      const controller = this.controllerFor(doc.id);
      this.assertFileSnapshot(pdfAbs, expectedPdfFingerprint);
      const task =
        existing ??
        this.extractPageText(pdfAbs, page, controller.signal).then((extracted) => {
          if (!this.isGenerationCurrent(doc.id, effectiveGeneration)) {
            return { text: '', engine: 'cancelled' };
          }
          this.assertFileSnapshot(pdfAbs, expectedPdfFingerprint);
          this.assertFileSnapshot(doc.filePath, expectedSourceFingerprint);
          return extracted;
        });
      if (!existing) {
        this.textExtractions.set(key, task);
        const removeText = (): void => {
          if (this.textExtractions.get(key) === task) this.textExtractions.delete(key);
        };
        void task.then(removeText, removeText);
      }
      try {
        const extracted = await this.trackOperation(doc.id, task);
        if (extracted.engine !== 'none') {
          text = extracted.text;
          engine = extracted.engine;
        }
      } finally {
        if (controller) this.releaseController(doc.id, controller);
      }
    }
    if (!this.isGenerationCurrent(doc.id, generation ?? this.generationFor(doc.id))) {
      return { text: '', engine: 'cancelled' };
    }
    this.assertFileSnapshot(pdfAbs, expectedPdfFingerprint);
    this.assertFileSnapshot(doc.filePath, expectedSourceFingerprint);
    if (engine === 'none' && doc.kind === 'pptx') {
      const parsed = this.readPptxSlides(doc);
      const slide = parsed.ok ? parsed.slides[page - 1] : undefined;
      if (slide) {
        text =
          parsed.ok && !parsed.orderKnown
            ? `（幻灯片顺序未知：presentation.xml 关系缺失，已按文件编号兜底）\n${slide.text}`
            : slide.text;
        engine = 'pptx-xml';
      }
    }
    if (
      engine !== 'none' &&
      this.isGenerationCurrent(doc.id, generation ?? this.generationFor(doc.id))
    ) {
      this.assertFileSnapshot(pdfAbs, expectedPdfFingerprint);
      this.assertFileSnapshot(doc.filePath, expectedSourceFingerprint);
      try {
        writeFileAtomic(cacheAbs, text);
      } catch {
        // cache write is best-effort
      }
    }
    return { text, engine };
  }

  async readPageText(doc: DocumentRecord, page: number): Promise<{ text: string; engine: string }> {
    if (!Number.isInteger(page) || page < 1) return { text: '', engine: 'none' };
    const mode: RenderMode = doc.previewOnly
      ? 'preview'
      : this.resolvePdfPath(doc)
        ? 'full'
        : 'text-card';
    const snapshot = this.captureDocumentSnapshot(doc, mode);
    if (!snapshot.ok) return { text: '', engine: 'none' };
    let pinnedPdf: PrivateBoundedSnapshot | null = null;
    if (snapshot.pdfAbs && snapshot.pdfFingerprint) {
      const requestPdf = this.createRequestPdfSnapshot(snapshot.pdfAbs, snapshot.pdfFingerprint);
      if (!requestPdf.ok) return { text: '', engine: 'none' };
      pinnedPdf = requestPdf.snapshot;
    }
    try {
      return await this.trackOperation(
        doc.id,
        this.getPageText(
          doc,
          page,
          pinnedPdf?.filePath ?? snapshot.pdfAbs,
          mode,
          undefined,
          snapshot.version,
          pinnedPdf?.fingerprint ?? snapshot.pdfFingerprint,
          snapshot.sourceFingerprint
        )
      );
    } finally {
      pinnedPdf?.cleanup();
    }
  }

  private async renderTextFieldCard(
    doc: DocumentRecord,
    page: number,
    generation = this.generationFor(doc.id)
  ): Promise<RenderPageData> {
    const snapshot = this.captureDocumentSnapshot(doc, 'text-card');
    const provenance = snapshot.ok
      ? { sourceFingerprint: snapshot.sourceFingerprint, sourceStat: snapshot.sourceStat }
      : null;
    const assertSource = (): void => {
      if (!provenance) throw new SnapshotChangedError();
      this.assertStatUnchanged(doc.filePath, provenance.sourceStat);
    };
    const sourceVersion = snapshot.version;
    const version = sourceVersion;
    const pageCount = Math.max(1, doc.pageCount);
    const fail = (error: string, pageText = '', reloadRequired = !snapshot.ok): RenderPageData => ({
      ok: false,
      page,
      pageCount,
      width: 0,
      height: 0,
      imageRelPath: '',
      imageDataUrl: null,
      pageText,
      engine: 'none',
      error,
      sourceVersion,
      ...(reloadRequired ? { reloadRequired: true } : {})
    });
    if (!snapshot.ok) return fail(snapshot.error);
    if (!this.isGenerationCurrent(doc.id, generation)) {
      return fail('文档已删除或更新，文本卡片缓存未发布');
    }
    const versionDoc: DocumentRecord = { ...doc, sourceFingerprint: snapshot.sourceFingerprint };
    let pageText = '';
    if (doc.kind === 'pptx') {
      const parsed = this.readPptxSlides(versionDoc);
      if (!parsed.ok) return fail(parsed.error);
      const slide = parsed.slides[page - 1];
      if (!slide) return fail(`页码超出范围：${page}（共 ${parsed.slides.length} 页）`);
      pageText = parsed.orderKnown
        ? slide.text
        : `（幻灯片顺序未知：presentation.xml 关系缺失，已按文件编号兜底）\n${slide.text}`;
    }
    try {
      if (this.isGenerationCurrent(doc.id, generation)) {
        writeFileAtomic(
          this.store.resolveAsset(
            this.store.pageTextCacheRelPath(doc.id, page, version, 'text-card')
          ),
          pageText
        );
      }
    } catch {
      // cache write is best-effort
    }

    const pngRel = this.store.pageCacheRelPath(doc.id, page, version, 'text-card');
    const pngAbs = this.store.resolveAsset(pngRel);
    const cachedSize = readPngSizeFromFile(pngAbs);
    if (cachedSize) {
      return {
        ok: true,
        page,
        pageCount,
        width: cachedSize.width,
        height: cachedSize.height,
        imageRelPath: pngRel,
        imageDataUrl: null,
        pageText,
        engine: doc.kind === 'pptx' ? 'pptx-xml+cache' : 'cache',
        sourceVersion,
        canCrop: true
      };
    }
    const controller = this.controllerFor(doc.id);
    const signal = controller.signal;
    try {
      if (page === 1 && process.platform === 'darwin') {
        const preview = await qlmanageToPng(doc.filePath, pngAbs, 1600, signal);
        const size = readPngSizeFromFile(pngAbs);
        if (preview.ok && size && this.isGenerationCurrent(doc.id, generation)) {
          try {
            assertSource();
          } catch {
            try {
              fs.rmSync(pngAbs, { force: true });
            } catch {
              // ignore stale preview cleanup
            }
            return fail('文档版本已变化，请重新加载页面后再试', pageText, true);
          }
          return {
            ok: true,
            page,
            pageCount,
            width: size.width,
            height: size.height,
            imageRelPath: pngRel,
            imageDataUrl: null,
            pageText,
            engine: 'qlmanage',
            sourceVersion
          };
        }
      }
      if (!this.isGenerationCurrent(doc.id, generation)) {
        return fail('文档已删除或更新，文本卡片缓存未发布', pageText);
      }
      const svg = buildSlideTextCardSvg({ title: doc.title, page, pageCount, text: pageText });
      const svgRel = this.store.pageSvgCacheRelPath(doc.id, page, version, 'text-card');
      const svgAbs = this.store.resolveAsset(svgRel);
      try {
        if (this.isGenerationCurrent(doc.id, generation)) writeFileAtomic(svgAbs, svg);
      } catch {
        // ignore
      }
      const raster = await this.rasterizeSvg(svgAbs, pngAbs, signal);
      if (raster.ok) {
        const size = readPngSizeFromFile(pngAbs);
        if (size && this.isGenerationCurrent(doc.id, generation)) {
          try {
            assertSource();
          } catch {
            try {
              fs.rmSync(pngAbs, { force: true });
            } catch {
              // ignore stale raster cleanup
            }
            return fail('文档版本已变化，请重新加载页面后再试', pageText, true);
          }
          return {
            ok: true,
            page,
            pageCount,
            width: size.width,
            height: size.height,
            imageRelPath: pngRel,
            imageDataUrl: null,
            pageText,
            engine: `text-card(${raster.engine})`,
            sourceVersion,
            canCrop: true
          };
        }
      }
      if (!this.isGenerationCurrent(doc.id, generation)) {
        return fail('文档已删除或更新，文本卡片结果已丢弃', pageText);
      }
      try {
        assertSource();
      } catch {
        return fail('文档版本已变化，请重新加载页面后再试', pageText, true);
      }
      return {
        ok: true,
        page,
        pageCount,
        width: TEXT_CARD_WIDTH,
        height: TEXT_CARD_HEIGHT,
        imageRelPath: '',
        imageDataUrl: svgDataUrl(svg),
        pageText,
        engine: 'text-card-svg',
        sourceVersion,
        canCrop: false,
        canCropReason: '当前页只有文本卡片 SVG（缺少 LibreOffice / SVG 光栅化工具），无法框选裁切',
        dependencyHint: pdfInstallHint()
      };
    } finally {
      this.releaseController(doc.id, controller);
    }
  }

  private async renderPreviewPage(
    doc: DocumentRecord,
    page: number,
    generation = this.generationFor(doc.id)
  ): Promise<RenderPageData> {
    const snapshot = this.captureDocumentSnapshot(doc, 'preview');
    const asyncAssertSource = (): void => {
      if (!snapshot.ok) throw new SnapshotChangedError();
      this.assertStatUnchanged(doc.filePath, snapshot.sourceStat);
    };
    const sourceVersion = snapshot.version;
    const pageCount = Math.max(1, doc.pageCount);
    const fail = (error: string, reloadRequired = !snapshot.ok): RenderPageData => ({
      ok: false,
      page,
      pageCount,
      width: 0,
      height: 0,
      imageRelPath: '',
      imageDataUrl: null,
      pageText: '',
      engine: 'none',
      sourceVersion,
      error,
      previewOnly: true,
      ...(reloadRequired ? { reloadRequired: true } : {})
    });
    if (!snapshot.ok) return fail(snapshot.error);
    if (!this.isGenerationCurrent(doc.id, generation)) {
      return fail('文档已删除或更新，预览缓存未发布');
    }
    if (!Number.isInteger(page) || page !== 1) {
      return fail('旧版 PPT 封面预览只支持第 1 页');
    }
    const pngRel = this.store.pageCacheRelPath(doc.id, page, sourceVersion, 'preview');
    const pngAbs = this.store.resolveAsset(pngRel);
    const cached = readPngSizeFromFile(pngAbs);
    if (cached) {
      return {
        ok: true,
        page,
        pageCount,
        width: cached.width,
        height: cached.height,
        imageRelPath: pngRel,
        imageDataUrl: null,
        pageText: '',
        engine: 'cache',
        sourceVersion,
        previewOnly: true,
        snapshot: { sourceVersion, pageText: '' }
      };
    }
    if (process.platform !== 'darwin') {
      return fail('旧版 .ppt 封面预览（Quick Look）仅 macOS 可用，请安装 LibreOffice 后重试');
    }
    const controller = this.controllerFor(doc.id);
    try {
      const preview = await qlmanageToPng(doc.filePath, pngAbs, 1600, controller.signal);
      if (!this.isGenerationCurrent(doc.id, generation)) {
        return fail('文档已删除或更新，预览结果已丢弃');
      }
      const size = readPngSizeFromFile(pngAbs);
      if (!preview.ok || !size) {
        return fail(preview.error ?? 'qlmanage 未生成合法封面预览');
      }
      try {
        asyncAssertSource();
      } catch {
        try {
          fs.rmSync(pngAbs, { force: true });
        } catch {
          // ignore stale preview cleanup
        }
        return fail('文档版本已变化，请重新加载页面后再试', true);
      }
      return {
        ok: true,
        page,
        pageCount,
        width: size.width,
        height: size.height,
        imageRelPath: pngRel,
        imageDataUrl: null,
        pageText: '',
        engine: 'qlmanage',
        sourceVersion,
        previewOnly: true,
        canCrop: false,
        canCropReason: '旧版 PPT 仅有封面预览，无法框选裁切',
        snapshot: { sourceVersion, pageText: '' }
      };
    } finally {
      this.releaseController(doc.id, controller);
    }
  }

  async renderPage(
    doc: DocumentRecord,
    page: number,
    queue: RenderQueueOptions = {}
  ): Promise<RenderPageData> {
    return this.trackOperation(doc.id, this.renderPageInternal(doc, page, queue));
  }

  private async renderPageInternal(
    doc: DocumentRecord,
    page: number,
    queue: RenderQueueOptions = {}
  ): Promise<RenderPageData> {
    const requestedPage = Number.isInteger(page) ? page : Math.trunc(page);
    let currentDoc = doc;
    const fail = (
      pageCount: number,
      error: string,
      pageText = '',
      engine = 'none',
      errorKind?: PdfPptErrorKind,
      previewOnly = false,
      sourceVersion = this.sourceVersionForDocument(currentDoc),
      reloadRequired = false
    ): RenderPageData => ({
      ok: false,
      page: requestedPage,
      pageCount,
      width: 0,
      height: 0,
      imageRelPath: '',
      imageDataUrl: null,
      pageText,
      engine,
      error,
      ...(errorKind ? { errorKind } : {}),
      ...(previewOnly ? { previewOnly: true } : {}),
      ...(reloadRequired ? { reloadRequired: true } : {}),
      sourceVersion
    });
    let initialStat: fs.BigIntStats;
    try {
      initialStat = fs.statSync(currentDoc.filePath, { bigint: true });
    } catch {
      return fail(currentDoc.pageCount, `文档原文件不存在或已被移动：${currentDoc.filePath}`);
    }
    if (!initialStat.isFile()) {
      return fail(currentDoc.pageCount, `文档原文件不是普通文件：${currentDoc.filePath}`);
    }
    const initialSourceFingerprint = this.fingerprintFromStat(currentDoc.filePath, initialStat);
    if (!initialSourceFingerprint) {
      return fail(currentDoc.pageCount, `文档原文件不存在或已被移动：${currentDoc.filePath}`);
    }
    if (currentDoc.sourceFingerprint && currentDoc.sourceFingerprint !== initialSourceFingerprint) {
      return fail(
        currentDoc.pageCount,
        '文档版本已变化，请重新加载页面后再试',
        '',
        'none',
        'other',
        currentDoc.previewOnly === true,
        this.sourceVersionForDocument(currentDoc),
        true
      );
    }
    currentDoc = { ...currentDoc, sourceFingerprint: initialSourceFingerprint };
    if (
      !Number.isInteger(requestedPage) ||
      requestedPage < 1 ||
      requestedPage > Math.max(1, currentDoc.pageCount)
    ) {
      return fail(currentDoc.pageCount, `页码超出范围：${page}（共 ${currentDoc.pageCount} 页）`);
    }
    let pdfAbs = this.resolvePdfPath(currentDoc);
    let mode: RenderMode = pdfAbs ? 'full' : this.renderModeForDocument(currentDoc);
    if (!pdfAbs && currentDoc.kind !== 'pdf') {
      const generation = this.generationFor(currentDoc.id);
      const controller = this.controllerFor(currentDoc.id);
      try {
        const probe = await this.probeDocument({
          docId: currentDoc.id,
          filePath: currentDoc.filePath,
          kind: currentDoc.kind,
          version: sourceSnapshotFor(currentDoc),
          signal: controller.signal
        });
        if (!this.isGenerationCurrent(currentDoc.id, generation)) {
          return fail(
            currentDoc.pageCount,
            '文档已删除或更新，页面探测结果已丢弃',
            '',
            'cancelled',
            'other',
            currentDoc.previewOnly === true,
            this.sourceVersionForDocument(currentDoc, mode)
          );
        }
        if (probe.ok && probe.convertedPdfPath) {
          const convertedAbs = path.isAbsolute(probe.convertedPdfPath)
            ? probe.convertedPdfPath
            : this.store.resolveAsset(probe.convertedPdfPath);
          pdfAbs = convertedAbs;
          mode = 'full';
          const updated = this.store.updateDocument(currentDoc.id, {
            convertedPdfPath: probe.convertedPdfPath,
            conversionRevision: probe.conversionRevision ?? null,
            pageCount: probe.pageCount,
            previewOnly: false,
            pageCountUnknown: false,
            updatedAt: new Date().toISOString()
          });
          currentDoc = updated ?? {
            ...currentDoc,
            convertedPdfPath: probe.convertedPdfPath,
            conversionRevision: probe.conversionRevision,
            pageCount: probe.pageCount,
            previewOnly: false,
            pageCountUnknown: false
          };
          if (requestedPage > probe.pageCount) {
            return fail(
              probe.pageCount,
              `页码超出范围：${requestedPage}（共 ${probe.pageCount} 页）`,
              '',
              'none',
              undefined,
              false,
              this.sourceVersionForDocument(currentDoc, 'full')
            );
          }
        } else if (probe.ok) {
          mode = currentDoc.kind === 'pptx' ? 'text-card' : 'preview';
          if (probe.previewOnly && currentDoc.previewOnly !== true) {
            const updated = this.store.updateDocument(currentDoc.id, {
              pageCount: probe.pageCount,
              previewOnly: true,
              pageCountUnknown: probe.pageCountUnknown === true,
              updatedAt: new Date().toISOString()
            });
            currentDoc = updated ?? {
              ...currentDoc,
              pageCount: probe.pageCount,
              previewOnly: true,
              pageCountUnknown: probe.pageCountUnknown === true
            };
          }
        } else {
          mode = currentDoc.previewOnly
            ? 'preview'
            : currentDoc.kind === 'pptx'
              ? 'text-card'
              : 'preview';
        }
      } finally {
        this.releaseController(currentDoc.id, controller);
      }
    }
    const generation = this.generationFor(currentDoc.id);
    if (pdfAbs) {
      // D03 hot path: both PNG and text caches must exist for this exact
      // source version before we skip the private full-file snapshot.
      if (mode === 'full') {
        const probeVersion = documentVersionFor(
          { ...currentDoc, sourceFingerprint: initialSourceFingerprint },
          'full'
        );
        const hot = this.tryHotCachePage(
          currentDoc,
          requestedPage,
          probeVersion,
          mode,
          initialStat,
          generation
        );
        if (hot) return hot;
      }
      const snapshot = this.captureDocumentSnapshot(currentDoc, 'full', {
        sourceFingerprint: initialSourceFingerprint,
        sourceStat: initialStat
      });
      if (!snapshot.ok) {
        return fail(
          currentDoc.pageCount,
          snapshot.error,
          '',
          'none',
          'other',
          false,
          snapshot.version,
          true
        );
      }
      const coldProbe = documentVersionFor(
        { ...currentDoc, sourceFingerprint: snapshot.sourceFingerprint },
        'full'
      );
      const coldHot = this.tryHotCachePage(
        currentDoc,
        requestedPage,
        coldProbe,
        mode,
        initialStat,
        generation
      );
      if (coldHot) return coldHot;
      const requestPdf = this.createRequestPdfSnapshot(snapshot.pdfAbs!, snapshot.pdfFingerprint);
      if (!requestPdf.ok) {
        return fail(
          currentDoc.pageCount,
          requestPdf.error,
          '',
          'snapshot-changed',
          'other',
          false,
          snapshot.version,
          true
        );
      }
      const pinnedPdf = requestPdf.snapshot;
      try {
        const sourceVersion = snapshot.version;
        const version = sourceVersion;
        const pageCount = Math.max(1, currentDoc.pageCount);
        const image = await this.renderPdfPageImage(
          pinnedPdf.filePath,
          currentDoc.id,
          requestedPage,
          version,
          queue,
          mode,
          generation,
          pinnedPdf.fingerprint
        );
        if (image.superseded) {
          return {
            ...fail(
              pageCount,
              image.error ?? '页面渲染已跳过：同一文档有更新的翻页请求（superseded）',
              '',
              'superseded',
              'other',
              false,
              sourceVersion
            ),
            superseded: true
          };
        }
        if (!this.isGenerationCurrent(currentDoc.id, generation)) {
          return fail(
            pageCount,
            '文档已删除或更新，页面结果已丢弃',
            '',
            'cancelled',
            'other',
            false,
            sourceVersion
          );
        }
        if (image.snapshotChanged) {
          return fail(
            pageCount,
            image.error ?? '文档版本在渲染期间发生变化，请重新加载页面后再试',
            '',
            'snapshot-changed',
            'other',
            false,
            sourceVersion,
            true
          );
        }
        let text: { text: string; engine: string };
        try {
          text = await this.getPageText(
            currentDoc,
            requestedPage,
            pinnedPdf.filePath,
            mode,
            generation,
            sourceVersion,
            pinnedPdf.fingerprint,
            snapshot.sourceFingerprint
          );
        } catch (error) {
          const snapshotChanged = error instanceof SnapshotChangedError;
          return fail(
            pageCount,
            error instanceof Error ? error.message : String(error),
            '',
            snapshotChanged ? 'snapshot-changed' : 'none',
            'other',
            false,
            sourceVersion,
            snapshotChanged
          );
        }
        if (!this.isGenerationCurrent(currentDoc.id, generation)) {
          return fail(
            pageCount,
            '文档已删除或更新，页面结果已丢弃',
            '',
            'cancelled',
            'other',
            false,
            sourceVersion
          );
        }
        if (this.sourceFingerprintFor(currentDoc.filePath) !== snapshot.sourceFingerprint) {
          return fail(
            pageCount,
            '文档版本在提取页面内容期间发生变化，请重新加载页面后再试',
            '',
            'snapshot-changed',
            'other',
            false,
            sourceVersion,
            true
          );
        }
        try {
          this.verifyPrivateSnapshot(pinnedPdf);
        } catch (error) {
          return fail(
            pageCount,
            error instanceof Error ? error.message : String(error),
            '',
            'snapshot-changed',
            'other',
            false,
            sourceVersion,
            true
          );
        }
        if (!image.ok) {
          return fail(
            pageCount,
            image.error ?? '页面渲染失败',
            text.text,
            text.engine,
            image.errorKind,
            false,
            sourceVersion
          );
        }
        return {
          ok: true,
          page: requestedPage,
          pageCount,
          width: image.width,
          height: image.height,
          imageRelPath: image.imageRelPath,
          imageDataUrl: null,
          pageText: text.text,
          engine: combineEngines(image.engine, text.engine),
          sourceVersion,
          canCrop: image.canCrop ?? true,
          ...(image.canCropReason ? { canCropReason: image.canCropReason } : {}),
          ...(image.dependencyHint ? { dependencyHint: image.dependencyHint } : {}),
          snapshot: { sourceVersion, pageText: text.text }
        };
      } finally {
        pinnedPdf.cleanup();
      }
    }
    if (mode === 'preview') {
      return this.renderPreviewPage(currentDoc, requestedPage, generation);
    }
    const textCard = await this.renderTextFieldCard(currentDoc, requestedPage, generation);
    return {
      ...textCard,
      ...(textCard.sourceVersion
        ? {
            snapshot: {
              sourceVersion: textCard.sourceVersion,
              pageText: textCard.pageText
            }
          }
        : {})
    };
  }

  /**
   * P01: text that belongs to the user's bbox selection only. Empty when the
   * document has no extractable text layer (image-only PDF / text-card
   * fallback); callers keep quoteText empty rather than faking a quote.
   */
  async extractRegionText(
    doc: DocumentRecord,
    page: number,
    bbox: { x: number; y: number; width: number; height: number },
    sourceVersion?: string
  ): Promise<{ text: string; engine: string }> {
    return this.trackOperation(
      doc.id,
      this.extractRegionTextInternal(doc, page, bbox, sourceVersion)
    );
  }

  private async extractRegionTextInternal(
    doc: DocumentRecord,
    page: number,
    bbox: { x: number; y: number; width: number; height: number },
    sourceVersion?: string
  ): Promise<{ text: string; engine: string }> {
    if (!Number.isInteger(page) || page < 1) return { text: '', engine: 'none' };
    const snapshot = this.captureDocumentSnapshot(doc);
    if (!snapshot.ok) throw new SnapshotChangedError(snapshot.error);
    if (sourceVersion && sourceVersion !== snapshot.version) {
      throw new SnapshotChangedError(
        '页面快照版本与当前文档不一致，请重新加载页面后再抽取区域文本'
      );
    }
    if (!snapshot.pdfAbs || !snapshot.pdfFingerprint) return { text: '', engine: 'none' };
    const requestPdf = this.createRequestPdfSnapshot(snapshot.pdfAbs, snapshot.pdfFingerprint);
    if (!requestPdf.ok) throw new SnapshotChangedError(requestPdf.error);
    const pinnedPdf = requestPdf.snapshot;
    const controller = this.controllerFor(doc.id);
    try {
      const result = await this.extractRegionTextFn(
        pinnedPdf.filePath,
        page,
        bbox,
        controller.signal
      );
      this.verifyPrivateSnapshot(pinnedPdf);
      this.assertFileSnapshot(doc.filePath, snapshot.sourceFingerprint);
      return result;
    } finally {
      pinnedPdf.cleanup();
      this.releaseController(doc.id, controller);
    }
  }

  async ensurePagePng(
    doc: DocumentRecord,
    page: number,
    expectedSourceVersion?: string
  ): Promise<RenderPageData> {
    const rendered = await this.renderPage(doc, page, {
      priority: RENDER_PRIORITY_CROP,
      cancellable: false,
      windowId: `excerpt:${crypto.randomBytes(6).toString('hex')}`
    });
    if (expectedSourceVersion && rendered.sourceVersion !== expectedSourceVersion) {
      return {
        ...rendered,
        ok: false,
        reloadRequired: true,
        error: '页面快照版本与摘录请求不一致，请重新加载页面后再保存摘录'
      };
    }
    return this.requirePng(rendered);
  }

  /** Backward-compatible alias for callers that already used the long name. */
  async ensurePagePngForVersion(
    doc: DocumentRecord,
    page: number,
    expectedSourceVersion?: string
  ): Promise<RenderPageData> {
    return this.ensurePagePng(doc, page, expectedSourceVersion);
  }

  private requirePng(rendered: RenderPageData): RenderPageData {
    if (!rendered.ok) return rendered;
    if (rendered.imageRelPath) return rendered;
    return {
      ...rendered,
      ok: false,
      error:
        '当前页只有文本卡片 SVG（系统缺少 LibreOffice 与 SVG 光栅化工具），无法用 pngjs 裁切摘录；请安装 LibreOffice（soffice）或 rsvg-convert 后重试'
    };
  }
}
