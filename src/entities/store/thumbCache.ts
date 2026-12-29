import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as jpeg from 'jpeg-js';
import { nodeImageProcessor } from '../vpm/nodeImageProcessor';

export const THUMB_CACHE_MAX_WIDTH = 360;
export const THUMB_CACHE_MIN_WIDTH = 16;
export const THUMB_JPEG_QUALITY = 75;
export const THUMB_CACHE_MAX_SOURCE_BYTES = 32 * 1024 * 1024;
export const THUMB_CACHE_MAX_MEMORY_BYTES = 48 * 1024 * 1024;
export const THUMB_CACHE_MAX_MEMORY_ENTRIES = 512;

export interface ThumbnailProcessor {
  size?(buffer: Buffer): { width: number; height: number };
  renderFrame(
    buffer: Buffer,
    targetWidth: number
  ): { buffer: Buffer; width: number; height: number };
}

export interface ThumbnailNativeImage {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(options: {
    width?: number;
    height?: number;
    quality?: 'good' | 'better' | 'best';
  }): ThumbnailNativeImage;
  toJPEG(quality: number): Buffer;
}

export interface ThumbnailNativeImageFactory {
  createFromBuffer(buffer: Buffer): ThumbnailNativeImage;
}

export interface GetOrCreateThumbnailInput {
  absPath: string;
  width: number;
  userDataDir?: string;
  cacheDir?: string;
  nativeImage?: ThumbnailNativeImageFactory;
  processor?: ThumbnailProcessor;
  maxSourceBytes?: number;
  useMemoryCache?: boolean;
}

export type ThumbnailCacheSource = 'memory' | 'disk' | 'generated';

export type GetOrCreateThumbnailResult =
  | {
      ok: true;
      buffer: Buffer;
      key: string;
      path: string;
      mimeType: 'image/jpeg';
      source: ThumbnailCacheSource;
    }
  | { ok: false; error: string };

export interface ResolveAssetThumbnailInput {
  requestUrl: string;
  absPath: string;
  contentType: string;
  userDataDir: string;
  nativeImage?: ThumbnailNativeImageFactory;
  processor?: ThumbnailProcessor;
}

interface MemoryCacheEntry {
  buffer: Buffer;
  bytes: number;
}

const memoryCache = new Map<string, MemoryCacheEntry>();
let memoryCacheBytes = 0;
const inFlight = new Map<string, Promise<GetOrCreateThumbnailResult>>();

export function resolveThumbCacheDir(userDataDir: string): string {
  return path.join(userDataDir, 'cache', 'thumbs');
}

export function thumbCacheFilePath(cacheDir: string, key: string): string {
  return path.join(cacheDir, `${key}.jpg`);
}

/** `sha256(absPath + mtime + size + w)` — any source identity or width change busts the cache. */
export function buildThumbCacheKey(
  absPath: string,
  mtimeMs: number,
  size: number,
  width: number
): string {
  return crypto.createHash('sha256').update(`${absPath}|${mtimeMs}|${size}|${width}`).digest('hex');
}

export function parseThumbnailWidthFromUrl(rawUrl: string): number | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  const raw = url.searchParams.get('w');
  if (raw === null || raw.trim() === '') return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.max(THUMB_CACHE_MIN_WIDTH, Math.min(THUMB_CACHE_MAX_WIDTH, Math.floor(parsed)));
}

function isSupportedThumbnailContentType(contentType: string): boolean {
  const normalized = contentType.toLowerCase();
  return normalized === 'image/jpeg' || normalized === 'image/png' || normalized === 'image/webp';
}

function isJpegBuffer(buffer: Buffer): boolean {
  return (
    buffer.length > 16 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[buffer.length - 2] === 0xff &&
    buffer[buffer.length - 1] === 0xd9
  );
}

function recallMemoryCache(memoryKey: string): Buffer | null {
  const entry = memoryCache.get(memoryKey);
  if (!entry) return null;
  memoryCache.delete(memoryKey);
  memoryCache.set(memoryKey, entry);
  return entry.buffer;
}

function rememberMemoryCache(memoryKey: string, buffer: Buffer): void {
  const previous = memoryCache.get(memoryKey);
  if (previous) {
    memoryCacheBytes -= previous.bytes;
    memoryCache.delete(memoryKey);
  }
  const bytes = buffer.byteLength;
  memoryCache.set(memoryKey, { buffer, bytes });
  memoryCacheBytes += bytes;
  while (
    memoryCache.size > THUMB_CACHE_MAX_MEMORY_ENTRIES ||
    memoryCacheBytes > THUMB_CACHE_MAX_MEMORY_BYTES
  ) {
    const oldestKey = memoryCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = memoryCache.get(oldestKey);
    if (oldest) memoryCacheBytes -= oldest.bytes;
    memoryCache.delete(oldestKey);
  }
}

export function clearThumbnailMemoryCache(): void {
  memoryCache.clear();
  memoryCacheBytes = 0;
}

export function getThumbnailMemoryCacheStats(): { entries: number; bytes: number } {
  return { entries: memoryCache.size, bytes: memoryCacheBytes };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function encodeWithNativeImage(
  factory: ThumbnailNativeImageFactory,
  source: Buffer,
  width: number
): Buffer {
  const image = factory.createFromBuffer(source);
  if (image.isEmpty()) throw new Error('无法解码原图');
  const original = image.getSize();
  const targetWidth = Math.max(1, Math.min(width, original.width || width));
  const resized =
    targetWidth < (original.width || targetWidth)
      ? image.resize({ width: targetWidth, quality: 'good' })
      : image;
  return Buffer.from(resized.toJPEG(THUMB_JPEG_QUALITY));
}

function encodeWithNodeProcessor(
  processor: ThumbnailProcessor,
  source: Buffer,
  width: number
): Buffer {
  const rendered = processor.renderFrame(source, width);
  const decoded = jpeg.decode(rendered.buffer, { useTArray: true, formatAsRGBA: true });
  const encoded = jpeg.encode(
    { data: Buffer.from(decoded.data), width: decoded.width, height: decoded.height },
    THUMB_JPEG_QUALITY
  );
  return Buffer.from(encoded.data);
}

async function generateThumbnail(
  source: Buffer,
  width: number,
  input: GetOrCreateThumbnailInput
): Promise<Buffer> {
  const buffer = input.nativeImage
    ? encodeWithNativeImage(input.nativeImage, source, width)
    : encodeWithNodeProcessor(input.processor ?? nodeImageProcessor, source, width);
  if (!isJpegBuffer(buffer)) throw new Error('缩略图编码失败');
  return buffer;
}

async function writeDiskCacheAtomic(filePath: string, buffer: Buffer): Promise<void> {
  const directory = path.dirname(filePath);
  await fs.promises.mkdir(directory, { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    await fs.promises.writeFile(tempPath, buffer);
    await fs.promises.rename(tempPath, filePath);
  } catch (error) {
    try {
      await fs.promises.unlink(tempPath);
    } catch {
      // Best-effort cleanup of a partial temp write.
    }
    throw error;
  }
}

async function getOrCreateThumbnailUncached(
  input: GetOrCreateThumbnailInput,
  absPath: string,
  cacheDir: string,
  width: number,
  key: string,
  memoryKey: string
): Promise<GetOrCreateThumbnailResult> {
  const diskPath = thumbCacheFilePath(cacheDir, key);

  try {
    const cached = await fs.promises.readFile(diskPath);
    if (isJpegBuffer(cached)) {
      if (input.useMemoryCache !== false) rememberMemoryCache(memoryKey, cached);
      return {
        ok: true,
        buffer: cached,
        key,
        path: diskPath,
        mimeType: 'image/jpeg',
        source: 'disk'
      };
    }
    await fs.promises.unlink(diskPath).catch(() => undefined);
  } catch {
    // Missing/unreadable cache entry: regenerate below.
  }

  try {
    const source = await fs.promises.readFile(absPath);
    const maxSourceBytes = input.maxSourceBytes ?? THUMB_CACHE_MAX_SOURCE_BYTES;
    if (source.length <= 0 || source.length > maxSourceBytes) {
      return { ok: false, error: '缩略图源文件大小不可用' };
    }
    const buffer = await generateThumbnail(source, width, input);
    if (input.useMemoryCache !== false) rememberMemoryCache(memoryKey, buffer);
    await writeDiskCacheAtomic(diskPath, buffer).catch(() => undefined);
    return {
      ok: true,
      buffer,
      key,
      path: diskPath,
      mimeType: 'image/jpeg',
      source: 'generated'
    };
  } catch (error) {
    return { ok: false, error: `缩略图生成失败：${errorText(error)}` };
  }
}

/**
 * Returns a cached 360px-max JPEG thumbnail, or a structured failure so callers
 * can transparently serve the original asset instead of showing a broken image.
 */
export async function getOrCreateThumbnail(
  input: GetOrCreateThumbnailInput
): Promise<GetOrCreateThumbnailResult> {
  const absPath = typeof input.absPath === 'string' ? input.absPath.trim() : '';
  if (!absPath) return { ok: false, error: '缩略图源路径为空' };
  if (typeof input.width !== 'number' || !Number.isFinite(input.width) || input.width <= 0) {
    return { ok: false, error: '缩略图宽度无效' };
  }
  const width = Math.max(
    THUMB_CACHE_MIN_WIDTH,
    Math.min(THUMB_CACHE_MAX_WIDTH, Math.floor(input.width))
  );
  const cacheDir = input.cacheDir?.trim()
    ? path.resolve(input.cacheDir)
    : input.userDataDir?.trim()
      ? resolveThumbCacheDir(path.resolve(input.userDataDir))
      : '';
  if (!cacheDir) return { ok: false, error: '缩略图缓存目录未配置' };

  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(absPath);
  } catch (error) {
    return { ok: false, error: `无法读取缩略图源：${errorText(error)}` };
  }
  if (!stat.isFile()) return { ok: false, error: '缩略图源不是普通文件' };
  const maxSourceBytes = input.maxSourceBytes ?? THUMB_CACHE_MAX_SOURCE_BYTES;
  if (stat.size <= 0 || stat.size > maxSourceBytes) {
    return { ok: false, error: '缩略图源文件大小不可用' };
  }

  const key = buildThumbCacheKey(absPath, stat.mtimeMs, stat.size, width);
  const memoryKey = `${cacheDir}\0${key}`;
  if (input.useMemoryCache !== false) {
    const remembered = recallMemoryCache(memoryKey);
    if (remembered) {
      return {
        ok: true,
        buffer: remembered,
        key,
        path: thumbCacheFilePath(cacheDir, key),
        mimeType: 'image/jpeg',
        source: 'memory'
      };
    }
  }

  const existing = inFlight.get(memoryKey);
  if (existing) return existing;
  const pending = getOrCreateThumbnailUncached(
    input,
    absPath,
    cacheDir,
    width,
    key,
    memoryKey
  ).finally(() => {
    inFlight.delete(memoryKey);
  });
  inFlight.set(memoryKey, pending);
  return pending;
}

/**
 * Protocol-facing adapter: returns `null` for requests without a valid `?w=`
 * param or whenever thumbnail generation fails, so the caller falls back to
 * the original asset bytes.
 */
export async function resolveAssetThumbnail(
  input: ResolveAssetThumbnailInput
): Promise<{ buffer: Buffer; contentType: 'image/jpeg'; key: string } | null> {
  if (!isSupportedThumbnailContentType(input.contentType)) return null;
  const width = parseThumbnailWidthFromUrl(input.requestUrl);
  if (width === null) return null;
  try {
    const result = await getOrCreateThumbnail({
      absPath: input.absPath,
      width,
      userDataDir: input.userDataDir,
      nativeImage: input.nativeImage,
      processor: input.processor
    });
    if (!result.ok) return null;
    return { buffer: result.buffer, contentType: 'image/jpeg', key: result.key };
  } catch {
    return null;
  }
}
