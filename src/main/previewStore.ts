import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { redactWindowsPaths, sanitizeUserErrorSummary } from '../shared/sanitizeError';

export const MAX_PREVIEW_FRAMES = 8;
export const DEFAULT_PREVIEW_PAGE_LIMIT = 4;
export const MAX_PREVIEW_PAGE_LIMIT = 8;
export const MAX_PREVIEW_FRAME_WIDTH = 960;
export const MAX_PREVIEW_FRAME_BYTES = 512 * 1024;
export const MAX_PREVIEW_TRANSCRIPT_CHARS = 12_000;
export const MAX_PREVIEW_TRANSCRIPT_SEGMENTS = 300;

const SAFE_TASK_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const SAFE_FRAME_FILE_PATTERN = /^frame-\d{3}\.jpg$/;
const SAFE_STAGED_FILE_PATTERN = /^staged-source\.[a-z0-9]{1,8}$/i;
const SAFE_EXT_PATTERN = /^\.[a-z0-9]{1,8}$/i;
const PREVIEW_MANIFEST_NAME = 'manifest.json';

export interface PreviewManifestFrame {
  index: number;
  timeSeconds: number;
  fileName: string;
}

export interface PreviewTranscriptSegment {
  time: number;
  text: string;
}

export interface PreviewManifest {
  frames: PreviewManifestFrame[];
  transcriptText: string;
  transcriptSegments: PreviewTranscriptSegment[];
  transcriptError: string | null;
  capturedSeconds: number;
  targetSeconds: number;
  shortFull: boolean;
  updatedAt: string;
}

export interface WritePreviewFrameInput {
  timeSeconds: number;
  /** Encoded JPEG or PNG bytes; automatically normalized & resized to JPEG. */
  buffer: Buffer;
}

export interface WritePreviewArtifactsInput {
  frames: WritePreviewFrameInput[];
  transcriptText?: string;
  transcriptSegments?: PreviewTranscriptSegment[];
  transcriptError?: string | null;
  capturedSeconds: number;
  targetSeconds: number;
  shortFull?: boolean;
  updatedAt?: string;
}

export interface PreviewPageFrame {
  index: number;
  time_s: number;
  data_base64: string;
  mime_type: 'image/jpeg';
}

export interface PreviewPageResult {
  frames: PreviewPageFrame[];
  transcript: string;
  transcript_segments: PreviewTranscriptSegment[];
  transcript_error: string | null;
  captured_seconds: number;
  target_seconds: number;
  short_full: boolean;
  offset: number;
  next_offset: number | null;
  total: number;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function sanitizePreviewError(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const cleaned = sanitizeUserErrorSummary(redactWindowsPaths(raw.trim(), '[path]'), 400);
  // Strip any absolute POSIX home/temp path fragments defensively.
  const stripped = cleaned.replace(/(?:\/[A-Za-z0-9._-]+){2,}/g, (match) => {
    const base = path.posix.basename(match);
    return base ? `[path]/${base}` : '[path]';
  });
  return stripped || null;
}

/**
 * Validates that `taskId` is strictly a single safe path segment so callers
 * can never traverse outside `<userData>/store/previews/`.
 */
export function validatePreviewTaskId(taskId: string): string {
  if (typeof taskId !== 'string') {
    throw new Error('无效的任务 ID：必须为非空字符串');
  }
  if (!taskId || taskId.trim() !== taskId) {
    throw new Error('无效的任务 ID：不能包含首尾空白');
  }
  if (taskId.length > 128) {
    throw new Error('无效的任务 ID：长度超出限制');
  }
  if (
    taskId === '.' ||
    taskId === '..' ||
    taskId.includes('/') ||
    taskId.includes('\\') ||
    taskId.includes('\0') ||
    taskId.includes(':') ||
    !SAFE_TASK_ID_PATTERN.test(taskId)
  ) {
    throw new Error('无效的任务 ID：仅允许单路径段安全字符');
  }
  return taskId;
}

export function previewRootDir(baseDir: string): string {
  return path.join(path.resolve(baseDir), 'store', 'previews');
}

export function resolvePreviewDir(baseDir: string, taskId: string): string {
  const safeId = validatePreviewTaskId(taskId);
  const root = previewRootDir(baseDir);
  const resolved = path.resolve(root, safeId);
  if (resolved === root || !resolved.startsWith(root + path.sep)) {
    throw new Error('预览目录路径越界');
  }
  return resolved;
}

export function resolveStagedSourcePath(baseDir: string, taskId: string, ext: string): string {
  const dir = resolvePreviewDir(baseDir, taskId);
  const normalizedExt = ext.trim().toLowerCase();
  if (!SAFE_EXT_PATTERN.test(normalizedExt)) {
    throw new Error(`不支持的预采样暂存文件扩展名：${ext}`);
  }
  const resolved = path.resolve(dir, `staged-source${normalizedExt}`);
  if (!resolved.startsWith(dir + path.sep)) {
    throw new Error('暂存源文件路径越界');
  }
  return resolved;
}

/**
 * Checks whether `candidatePath` points strictly to an owned `staged-source.*`
 * file inside `<baseDir>/store/previews/<safeTaskId>/`.
 */
export function isOwnedStagedSourcePath(
  baseDir: string,
  taskId: string,
  candidatePath: string | null | undefined
): boolean {
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) return false;
  try {
    const dir = resolvePreviewDir(baseDir, taskId);
    const resolved = path.resolve(candidatePath);
    if (!resolved.startsWith(dir + path.sep)) return false;
    const rel = path.relative(dir, resolved);
    if (rel.includes('/') || rel.includes('\\') || rel === '..' || rel === '.') return false;
    return SAFE_STAGED_FILE_PATTERN.test(rel);
  } catch {
    return false;
  }
}

function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Windows / virtual filesystems may ignore chmod.
  }
}

function atomicWriteFilePrivate(targetPath: string, data: Buffer | string): void {
  const dir = path.dirname(targetPath);
  ensurePrivateDir(dir);
  const tmpPath = path.join(
    dir,
    `.tmp-${path.basename(targetPath)}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  );
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, buf);
    fs.fsyncSync(fd);
  } catch (error) {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    throw error;
  }
  fs.closeSync(fd);
  fs.renameSync(tmpPath, targetPath);
  try {
    fs.chmodSync(targetPath, 0o600);
  } catch {
    // Best effort on non-POSIX filesystems.
  }
}

/**
 * Atomically moves a downloaded source file into private preview storage so
 * deleting the yt-dlp temp directory never destroys the file before
 * `continuePreSample` runs.
 */
export function stageDownloadedSourceFile(
  baseDir: string,
  taskId: string,
  sourceFilePath: string
): string {
  const ext = path.extname(sourceFilePath).toLowerCase() || '.mp4';
  const target = resolveStagedSourcePath(baseDir, taskId, ext);
  const dir = path.dirname(target);
  ensurePrivateDir(dir);
  // Remove any previous staged-source.* owned by this task.
  for (const name of fs.readdirSync(dir)) {
    if (SAFE_STAGED_FILE_PATTERN.test(name)) {
      const full = path.join(dir, name);
      if (full !== target) {
        try {
          fs.rmSync(full, { force: true });
        } catch {
          // Best effort cleanup.
        }
      }
    }
  }
  try {
    fs.renameSync(sourceFilePath, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'EXDEV') throw error;
    const tmpTarget = `${target}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.copyFileSync(sourceFilePath, tmpTarget);
      const fd = fs.openSync(tmpTarget, 'r');
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmpTarget, target);
    } catch (copyError) {
      try {
        fs.rmSync(tmpTarget, { force: true });
      } catch {
        // ignore
      }
      throw copyError;
    }
    try {
      fs.rmSync(sourceFilePath, { force: true });
    } catch {
      // Source tempDir cleanup will remove it.
    }
  }
  try {
    fs.chmodSync(target, 0o600);
  } catch {
    // Best effort on non-POSIX filesystems.
  }
  return target;
}

function isJpegBuffer(buf: Buffer): boolean {
  return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

function isPngBuffer(buf: Buffer): boolean {
  return (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  );
}

function resizeRgbaNearest(
  src: Buffer | Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number
): Buffer {
  const out = Buffer.allocUnsafe(dstW * dstH * 4);
  for (let y = 0; y < dstH; y += 1) {
    const sy = Math.min(srcH - 1, Math.floor((y * srcH) / dstH));
    for (let x = 0; x < dstW; x += 1) {
      const sx = Math.min(srcW - 1, Math.floor((x * srcW) / dstW));
      const si = (sy * srcW + sx) * 4;
      const di = (y * dstW + x) * 4;
      out[di] = src[si]!;
      out[di + 1] = src[si + 1]!;
      out[di + 2] = src[si + 2]!;
      out[di + 3] = 255;
    }
  }
  return out;
}

/**
 * Normalizes a PNG or JPEG image buffer into a bounded-size JPEG suitable for
 * preview transport (pure JS via `pngjs` + `jpeg-js`, no Electron dependency).
 */
export function encodePreviewJpeg(
  input: Buffer,
  options: { maxWidth?: number; quality?: number; maxBytes?: number } = {}
): Buffer {
  const maxWidth = Math.max(160, Math.floor(options.maxWidth ?? MAX_PREVIEW_FRAME_WIDTH));
  const initialQuality = Math.max(30, Math.min(92, Math.floor(options.quality ?? 78)));
  const maxBytes = Math.max(16 * 1024, Math.floor(options.maxBytes ?? MAX_PREVIEW_FRAME_BYTES));

  if (isJpegBuffer(input) && input.length <= maxBytes) {
    try {
      const decoded = jpeg.decode(input, { useTArray: true, formatAsRGBA: true });
      if (decoded.width > 0 && decoded.height > 0 && decoded.width <= maxWidth) {
        return input;
      }
    } catch {
      // Fall through to decode error below.
    }
  }

  let width = 0;
  let height = 0;
  let data: Buffer | Uint8Array;
  if (isPngBuffer(input)) {
    const decoded = PNG.sync.read(input);
    width = decoded.width;
    height = decoded.height;
    data = decoded.data;
  } else if (isJpegBuffer(input)) {
    const decoded = jpeg.decode(input, { useTArray: true, formatAsRGBA: true });
    width = decoded.width;
    height = decoded.height;
    data = decoded.data;
  } else {
    throw new Error('预采样帧不是有效的 PNG 或 JPEG 图片');
  }
  if (width <= 0 || height <= 0) {
    throw new Error('预采样帧尺寸无效');
  }

  const encodeAt = (targetMaxW: number, quality: number): Buffer => {
    const scale = width > targetMaxW ? targetMaxW / width : 1;
    const dstW = Math.max(1, Math.round(width * scale));
    const dstH = Math.max(1, Math.round(height * scale));
    const rgba = scale < 1 ? resizeRgbaNearest(data, width, height, dstW, dstH) : data;
    const encoded = jpeg.encode({ data: rgba, width: dstW, height: dstH }, quality);
    return Buffer.from(encoded.data);
  };

  let out = encodeAt(maxWidth, initialQuality);
  if (out.length <= maxBytes) return out;
  const attempts: Array<[number, number]> = [
    [maxWidth, 62],
    [maxWidth, 48],
    [Math.min(maxWidth, 640), 55],
    [Math.min(maxWidth, 480), 42]
  ];
  for (const [w, q] of attempts) {
    out = encodeAt(w, q);
    if (out.length <= maxBytes) return out;
  }
  return out;
}

/**
 * Selects up to `maxFrames` representative entries while keeping the first and
 * last frames whenever possible.
 */
export function selectPreviewFrames<T>(entries: readonly T[], maxFrames = MAX_PREVIEW_FRAMES): T[] {
  const cap = Math.max(1, Math.min(MAX_PREVIEW_FRAMES, Math.floor(maxFrames)));
  if (entries.length <= cap) return [...entries];
  if (cap === 1) return [entries[0]!];
  const out: T[] = [];
  const last = entries.length - 1;
  for (let i = 0; i < cap; i += 1) {
    const idx = Math.round((i * last) / (cap - 1));
    out.push(entries[idx]!);
  }
  return out;
}

/**
 * Atomically writes preview JPEG frames (max 8) and `manifest.json` under
 * `<baseDir>/store/previews/<safeTaskId>/`, preserving any `staged-source.*`.
 */
export function writePreviewArtifacts(
  baseDir: string,
  taskId: string,
  input: WritePreviewArtifactsInput
): PreviewManifest {
  const dir = resolvePreviewDir(baseDir, taskId);
  ensurePrivateDir(dir);

  const selected = selectPreviewFrames(input.frames, MAX_PREVIEW_FRAMES);
  const manifestFrames: PreviewManifestFrame[] = [];
  const keptFiles = new Set<string>();

  for (let i = 0; i < selected.length; i += 1) {
    const item = selected[i]!;
    const fileName = `frame-${String(i + 1).padStart(3, '0')}.jpg`;
    const jpgBuffer = encodePreviewJpeg(item.buffer);
    atomicWriteFilePrivate(path.join(dir, fileName), jpgBuffer);
    keptFiles.add(fileName);
    const timeSeconds =
      typeof item.timeSeconds === 'number' && Number.isFinite(item.timeSeconds)
        ? Math.max(0, round3(item.timeSeconds))
        : 0;
    manifestFrames.push({
      index: i,
      timeSeconds,
      fileName
    });
  }

  // Remove stale frame-*.jpg from any earlier preview while preserving staged-source.*.
  for (const name of fs.readdirSync(dir)) {
    if (SAFE_FRAME_FILE_PATTERN.test(name) && !keptFiles.has(name)) {
      try {
        fs.rmSync(path.join(dir, name), { force: true });
      } catch {
        // Best effort cleanup.
      }
    }
  }

  const rawSegments = Array.isArray(input.transcriptSegments) ? input.transcriptSegments : [];
  const transcriptSegments: PreviewTranscriptSegment[] = [];
  for (const seg of rawSegments) {
    if (!seg || typeof seg.text !== 'string') continue;
    const text = seg.text.trim();
    if (!text) continue;
    const time =
      typeof seg.time === 'number' && Number.isFinite(seg.time) ? Math.max(0, round3(seg.time)) : 0;
    transcriptSegments.push({ time, text });
    if (transcriptSegments.length >= MAX_PREVIEW_TRANSCRIPT_SEGMENTS) break;
  }

  const rawText =
    typeof input.transcriptText === 'string' && input.transcriptText.trim()
      ? input.transcriptText.trim()
      : transcriptSegments.map((seg) => seg.text).join('\n');
  const transcriptText =
    rawText.length > MAX_PREVIEW_TRANSCRIPT_CHARS
      ? rawText.slice(0, MAX_PREVIEW_TRANSCRIPT_CHARS)
      : rawText;

  const targetSeconds =
    typeof input.targetSeconds === 'number' && Number.isFinite(input.targetSeconds)
      ? Math.max(0, round3(input.targetSeconds))
      : 0;
  const capturedSeconds =
    typeof input.capturedSeconds === 'number' && Number.isFinite(input.capturedSeconds)
      ? Math.max(0, round3(input.capturedSeconds))
      : 0;

  const manifest: PreviewManifest = {
    frames: manifestFrames,
    transcriptText,
    transcriptSegments,
    transcriptError: sanitizePreviewError(input.transcriptError),
    capturedSeconds,
    targetSeconds,
    shortFull: input.shortFull === true,
    updatedAt: input.updatedAt ?? new Date().toISOString()
  };

  atomicWriteFilePrivate(path.join(dir, PREVIEW_MANIFEST_NAME), JSON.stringify(manifest, null, 2));
  return manifest;
}

/**
 * Reads a paginated preview snapshot containing native JPEG base64 strings and
 * opening transcript text. Never returns any absolute filesystem path.
 */
export function readPreviewPage(
  baseDir: string,
  taskId: string,
  options: { offset?: number; limit?: number } = {}
): PreviewPageResult | null {
  const dir = resolvePreviewDir(baseDir, taskId);
  const manifestPath = path.join(dir, PREVIEW_MANIFEST_NAME);
  if (!fs.existsSync(manifestPath)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as unknown;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const manifest = parsed as Partial<PreviewManifest>;
  const rawFrames = Array.isArray(manifest.frames) ? manifest.frames : [];
  const validFrames = rawFrames.filter(
    (entry): entry is PreviewManifestFrame =>
      Boolean(entry) &&
      typeof entry === 'object' &&
      typeof entry.fileName === 'string' &&
      SAFE_FRAME_FILE_PATTERN.test(entry.fileName) &&
      typeof entry.index === 'number' &&
      Number.isFinite(entry.index) &&
      typeof entry.timeSeconds === 'number' &&
      Number.isFinite(entry.timeSeconds)
  );
  const total = validFrames.length;
  const rawOffset = options.offset;
  const offset =
    typeof rawOffset === 'number' && Number.isFinite(rawOffset)
      ? Math.max(0, Math.min(total, Math.floor(rawOffset)))
      : 0;
  const rawLimit = options.limit;
  const limit =
    typeof rawLimit === 'number' && Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(MAX_PREVIEW_PAGE_LIMIT, Math.floor(rawLimit)))
      : DEFAULT_PREVIEW_PAGE_LIMIT;

  const slice = validFrames.slice(offset, offset + limit);
  const frames: PreviewPageFrame[] = [];
  for (const entry of slice) {
    const filePath = path.resolve(dir, entry.fileName);
    if (!filePath.startsWith(dir + path.sep)) continue;
    let buf: Buffer;
    try {
      const stat = fs.lstatSync(filePath);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      buf = fs.readFileSync(filePath);
    } catch {
      continue;
    }
    frames.push({
      index: Math.max(0, Math.floor(entry.index)),
      time_s: Math.max(0, round3(entry.timeSeconds)),
      data_base64: buf.toString('base64'),
      mime_type: 'image/jpeg'
    });
  }
  const nextOffset = offset + slice.length < total ? offset + slice.length : null;
  const rawSegments = Array.isArray(manifest.transcriptSegments) ? manifest.transcriptSegments : [];
  const transcriptSegments: PreviewTranscriptSegment[] = rawSegments
    .filter(
      (seg): seg is PreviewTranscriptSegment =>
        Boolean(seg) &&
        typeof seg === 'object' &&
        typeof seg.text === 'string' &&
        typeof seg.time === 'number' &&
        Number.isFinite(seg.time)
    )
    .map((seg) => ({ time: Math.max(0, round3(seg.time)), text: seg.text }));

  return {
    frames,
    transcript: typeof manifest.transcriptText === 'string' ? manifest.transcriptText : '',
    transcript_segments: transcriptSegments,
    transcript_error: sanitizePreviewError(manifest.transcriptError),
    captured_seconds:
      typeof manifest.capturedSeconds === 'number' && Number.isFinite(manifest.capturedSeconds)
        ? Math.max(0, round3(manifest.capturedSeconds))
        : 0,
    target_seconds:
      typeof manifest.targetSeconds === 'number' && Number.isFinite(manifest.targetSeconds)
        ? Math.max(0, round3(manifest.targetSeconds))
        : 0,
    short_full: manifest.shortFull === true,
    offset,
    next_offset: nextOffset,
    total
  };
}

/**
 * Removes preview artifacts for `taskId`. By default removes the entire
 * `<baseDir>/store/previews/<safeTaskId>/` directory including owned
 * `staged-source.*`; pass `{ keepStagedSource: true }` while handing a staged
 * download over to the formal split pipeline.
 */
export function cleanupPreviewArtifacts(
  baseDir: string,
  taskId: string,
  options: { keepStagedSource?: boolean } = {}
): boolean {
  let dir: string;
  try {
    dir = resolvePreviewDir(baseDir, taskId);
  } catch {
    return false;
  }
  if (!fs.existsSync(dir)) return false;
  if (options.keepStagedSource) {
    let removedAny = false;
    for (const name of fs.readdirSync(dir)) {
      if (SAFE_STAGED_FILE_PATTERN.test(name)) continue;
      try {
        fs.rmSync(path.join(dir, name), { recursive: true, force: true });
        removedAny = true;
      } catch {
        // Best effort cleanup.
      }
    }
    return removedAny;
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes a single owned `staged-source.*` file (verifying it lives strictly
 * inside `<baseDir>/store/previews/<safeTaskId>/`) and deletes the parent dir
 * if it is now empty.
 */
export function cleanupStagedSourceFile(
  baseDir: string,
  taskId: string,
  stagedSourcePath?: string | null
): void {
  if (!stagedSourcePath || !isOwnedStagedSourcePath(baseDir, taskId, stagedSourcePath)) return;
  try {
    fs.rmSync(stagedSourcePath, { force: true });
    const dir = resolvePreviewDir(baseDir, taskId);
    if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
      fs.rmdirSync(dir);
    }
  } catch {
    // Best effort cleanup.
  }
}
