import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';
import type { NormalizedBBox } from '../../shared/pdfPpt';
import {
  MAX_PDF_PPT_SOURCE_BYTES,
  readBoundedFileSync,
  withBoundedRegularFileSync,
  type BoundedFileReadLimits
} from './boundedFileRead';

/** P1-10: hard budgets for synchronous PNG decoding and excerpt cropping. */
export const MAX_PNG_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_PNG_DIMENSION = 16_384;
export const MAX_PNG_PIXELS = 64_000_000;
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

export interface PixelRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export type NormalizedBBoxResult =
  { ok: true; bbox: NormalizedBBox } | { ok: false; error: string };

export interface PngSize {
  width: number;
  height: number;
}

export interface CropResult {
  png: Buffer;
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
  rect: PixelRect;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Intersects a normalized bbox with the page bounds. Endpoints are computed
 * from the original x/y + width/height before clamping so a negative origin
 * never shifts the selection (P2-02).
 */
export function normalizeBBox(input: NormalizedBBox): NormalizedBBoxResult {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: 'bbox 必须是 { x, y, width, height } 对象' };
  }
  const rawValues = [input.x, input.y, input.width, input.height];
  if (rawValues.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
    return { ok: false, error: 'bbox 的 x / y / width / height 必须都是有限数字' };
  }
  if (input.width <= 0 || input.height <= 0) {
    return { ok: false, error: 'bbox 的 width 和 height 必须大于 0' };
  }
  const rawRight = input.x + input.width;
  const rawBottom = input.y + input.height;
  if (!Number.isFinite(rawRight) || !Number.isFinite(rawBottom)) {
    return { ok: false, error: 'bbox 的边界超出可表示范围' };
  }
  const left = clamp(input.x, 0, 1);
  const top = clamp(input.y, 0, 1);
  const right = clamp(rawRight, 0, 1);
  const bottom = clamp(rawBottom, 0, 1);
  if (right <= left || bottom <= top) {
    return { ok: false, error: 'bbox 与页面 0..1 范围没有交集，请重新框选' };
  }
  return { ok: true, bbox: { x: left, y: top, width: right - left, height: bottom - top } };
}

export function readPngSize(buffer: Buffer): PngSize | null {
  if (!Buffer.isBuffer(buffer) || buffer.length < 33) return null;
  if (buffer.length > MAX_PNG_FILE_BYTES) return null;
  if (buffer.readUInt32BE(0) !== 0x89504e47 || buffer.readUInt32BE(4) !== 0x0d0a1a0a) return null;
  if (buffer.readUInt32BE(8) !== 13 || buffer.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    width > MAX_PNG_DIMENSION ||
    height > MAX_PNG_DIMENSION ||
    width * height > MAX_PNG_PIXELS
  ) {
    return null;
  }
  return { width, height };
}

export function readPngSizeFromFile(filePath: string): PngSize | null {
  try {
    return withBoundedRegularFileSync(
      filePath,
      { maxBytes: MAX_PNG_FILE_BYTES, allowEmpty: true },
      (fd) => {
        const header = Buffer.alloc(33);
        const bytes = fs.readSync(fd, header, 0, header.length, 0);
        if (bytes < header.length) return null;
        return readPngSize(header);
      }
    );
  } catch {
    return null;
  }
}

export function bboxToPixelRect(
  bbox: NormalizedBBox,
  imageWidth: number,
  imageHeight: number
): PixelRect {
  const left = clamp(Math.floor(bbox.x * imageWidth), 0, Math.max(0, imageWidth - 1));
  const top = clamp(Math.floor(bbox.y * imageHeight), 0, Math.max(0, imageHeight - 1));
  const right = clamp(Math.ceil((bbox.x + bbox.width) * imageWidth), left + 1, imageWidth);
  const bottom = clamp(Math.ceil((bbox.y + bbox.height) * imageHeight), top + 1, imageHeight);
  return { left, top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
}

export function cropPngBuffer(pngBuffer: Buffer, bboxInput: NormalizedBBox): CropResult {
  const normalized = normalizeBBox(bboxInput);
  if (!normalized.ok) throw new Error(normalized.error);
  if (
    !Buffer.isBuffer(pngBuffer) ||
    pngBuffer.length === 0 ||
    pngBuffer.length > MAX_PNG_FILE_BYTES
  ) {
    throw new Error(`页面 PNG 超过文件大小上限（${MAX_PNG_FILE_BYTES} 字节）或为空，已拒绝解码`);
  }
  const declaredSize = readPngSize(pngBuffer);
  if (!declaredSize) {
    throw new Error(
      `页面 PNG 的 IHDR 尺寸无效或超过上限（单边 ${MAX_PNG_DIMENSION}px / 总像素 ${MAX_PNG_PIXELS}），已拒绝解码`
    );
  }
  let source: PNG;
  try {
    source = PNG.sync.read(pngBuffer);
  } catch (error) {
    throw new Error(
      `页面图片不是合法 PNG：${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (source.width !== declaredSize.width || source.height !== declaredSize.height) {
    throw new Error('页面 PNG 的 IHDR 尺寸与实际解码尺寸不一致，已拒绝裁切');
  }
  const rect = bboxToPixelRect(normalized.bbox, source.width, source.height);
  const output = new PNG({ width: rect.width, height: rect.height });
  const rowBytes = rect.width * 4;
  for (let row = 0; row < rect.height; row += 1) {
    const sourceStart = ((rect.top + row) * source.width + rect.left) * 4;
    const targetStart = row * rowBytes;
    source.data.copy(output.data, targetStart, sourceStart, sourceStart + rowBytes);
  }
  const png = PNG.sync.write(output);
  return {
    png,
    width: rect.width,
    height: rect.height,
    sourceWidth: source.width,
    sourceHeight: source.height,
    rect
  };
}

export function writeFileAtomic(targetPath: string, data: Buffer | string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  let fd: number | null = null;
  let tempCreated = false;
  try {
    fd = fs.openSync(tempPath, 'wx', 0o600);
    tempCreated = true;
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    let offset = 0;
    while (offset < buffer.length) {
      const written = fs.writeSync(fd, buffer, offset, buffer.length - offset, null);
      if (written <= 0) throw new Error('写入临时文件时没有取得进展');
      offset += written;
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tempPath, targetPath);
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failures during cleanup
      }
    }
    if (tempCreated) {
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {
        // best-effort cleanup; the operation's primary error is preserved
      }
    }
  }
}

/**
 * P2-03: atomically publish an externally produced file. A first rename is
 * attempted; cross-device failures fall back to an exclusive same-directory
 * temp copy so a partial target is never visible.
 */
export function publishFileAtomic(sourcePath: string, targetPath: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  try {
    fs.renameSync(sourcePath, targetPath);
    return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'ENOTEMPTY') throw error;
  }
  let tempPath: string | null = null;
  let tempCreated = false;
  try {
    tempPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.copy.tmp`;
    const sourceFd = fs.openSync(sourcePath, fs.constants.O_RDONLY | NOFOLLOW | NONBLOCK);
    try {
      const sourceStat = fs.fstatSync(sourceFd, { bigint: true });
      if (
        !sourceStat.isFile() ||
        sourceStat.size <= 0n ||
        sourceStat.size > BigInt(MAX_PDF_PPT_SOURCE_BYTES)
      ) {
        throw new Error('复制源不是普通文件或超过大小上限');
      }
      const expectedBytes = Number(sourceStat.size);
      const targetFd = fs.openSync(tempPath, 'wx', 0o600);
      tempCreated = true;
      try {
        const buffer = Buffer.allocUnsafe(1024 * 1024);
        let position = 0;
        while (position < expectedBytes) {
          const bytes = fs.readSync(
            sourceFd,
            buffer,
            0,
            Math.min(buffer.length, expectedBytes - position),
            position
          );
          if (bytes <= 0) break;
          let written = 0;
          while (written < bytes) {
            const wrote = fs.writeSync(targetFd, buffer, written, bytes - written, null);
            if (wrote <= 0) throw new Error('复制临时文件时没有取得进展');
            written += wrote;
          }
          position += bytes;
        }
        if (position !== expectedBytes) {
          throw new Error(`复制不完整（期望 ${expectedBytes} 字节，实际 ${position} 字节）`);
        }
        const sourceAfter = fs.fstatSync(sourceFd, { bigint: true });
        if (
          sourceAfter.dev !== sourceStat.dev ||
          sourceAfter.ino !== sourceStat.ino ||
          sourceAfter.size !== sourceStat.size ||
          sourceAfter.mtimeNs !== sourceStat.mtimeNs ||
          sourceAfter.ctimeNs !== sourceStat.ctimeNs
        ) {
          throw new Error('复制期间源文件发生变化');
        }
        fs.fsyncSync(targetFd);
      } finally {
        fs.closeSync(targetFd);
      }
    } finally {
      fs.closeSync(sourceFd);
    }
    fs.renameSync(tempPath, targetPath);
    tempPath = null;
    try {
      fs.unlinkSync(sourcePath);
    } catch {
      // source cleanup is best-effort after the target was published
    }
  } finally {
    if (tempPath && tempCreated) {
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {
        // preserve the primary error
      }
    }
  }
}

export function cropPngFile(
  sourcePath: string,
  bbox: NormalizedBBox,
  targetPath: string
): CropResult {
  let source: Buffer;
  try {
    const limits: BoundedFileReadLimits = { maxBytes: MAX_PNG_FILE_BYTES };
    source = readBoundedFileSync(sourcePath, limits).data;
  } catch (error) {
    throw new Error(
      `读取页面图片失败：${sourcePath}（${error instanceof Error ? error.message : String(error)}）`
    );
  }
  const result = cropPngBuffer(source, bbox);
  writeFileAtomic(targetPath, result.png);
  return result;
}
