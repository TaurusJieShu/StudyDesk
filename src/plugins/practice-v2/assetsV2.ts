import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import {
  PracticeV2ErrorCode,
  type PrivateImageAssetV2,
  type StagePrivateImageV2Input,
  type StagedPrivateImageV2
} from '../../shared/practiceV2';
import { PracticeV2DomainError, domainError, isRecord } from './validationV2';

export const PRACTICE_V2_ASSET_LIMITS = {
  maxBytes: 8 * 1024 * 1024,
  maxEdge: 8192,
  maxPixels: 16_000_000,
  stagingTtlMs: 30 * 60 * 1000,
  maxStagingMetadataBytes: 16 * 1024
} as const;

const ASSET_DIR_SEGMENTS = ['store', 'assets', 'practice-v2'] as const;
const UPLOAD_ID_PATTERN = /^upload_[0-9a-f]{32}$/;
const ASSET_ID_PATTERN = /^asset_[0-9a-f]{32}$/;
const ASSET_REL_PATH_PATTERN = /^assets\/practice-v2\/(asset_[0-9a-f]{32})\.png$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf
]);

interface ImageDimensions {
  width: number;
  height: number;
}

interface NormalizedPrivateImage {
  uploadId: string;
  assetId: string;
  sourceMimeType: 'image/png' | 'image/jpeg';
  mimeType: 'image/png';
  width: number;
  height: number;
  bytes: number;
  sha256: string;
  createdAt: string;
  expiresAt: string;
  data: Buffer;
}

interface StagingMetadata {
  uploadId: string;
  assetId: string;
  sourceMimeType: 'image/png' | 'image/jpeg';
  mimeType: 'image/png';
  width: number;
  height: number;
  bytes: number;
  sha256: string;
  createdAt: string;
  expiresAt: string;
}

export interface PublishedPrivateImage {
  uploadId: string;
  assetId: string;
  relPath: string;
  mimeType: 'image/png';
  width: number;
  height: number;
  bytes: number;
  sha256: string;
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isPng(bytes: Buffer): boolean {
  return bytes.length >= PNG_SIGNATURE.length && bytes.subarray(0, 8).equals(PNG_SIGNATURE);
}

function isJpeg(bytes: Buffer): boolean {
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

function assertDimensions(dimensions: ImageDimensions): void {
  const { width, height } = dimensions;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'image dimensions are invalid');
  }
  if (
    width > PRACTICE_V2_ASSET_LIMITS.maxEdge ||
    height > PRACTICE_V2_ASSET_LIMITS.maxEdge ||
    width * height > PRACTICE_V2_ASSET_LIMITS.maxPixels
  ) {
    throw domainError(
      PracticeV2ErrorCode.LIMIT_EXCEEDED,
      'image dimensions exceed the allowed limit',
      {
        width,
        height,
        maxEdge: PRACTICE_V2_ASSET_LIMITS.maxEdge,
        maxPixels: PRACTICE_V2_ASSET_LIMITS.maxPixels
      }
    );
  }
}

function inspectPng(bytes: Buffer): ImageDimensions {
  if (!isPng(bytes) || bytes.length < 33) {
    throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'invalid PNG signature');
  }
  const ihdrLength = bytes.readUInt32BE(8);
  const ihdrType = bytes.toString('ascii', 12, 16);
  if (ihdrLength !== 13 || ihdrType !== 'IHDR') {
    throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'invalid PNG header');
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  assertDimensions({ width, height });

  let offset = 8;
  let seenIdat = false;
  let seenIend = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const dataEnd = offset + 8 + length;
    const chunkEnd = dataEnd + 4;
    if (dataEnd < offset || chunkEnd > bytes.length) {
      throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'truncated PNG chunk');
    }
    if (type === 'acTL') {
      throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'animated PNG is not allowed');
    }
    if (type === 'IDAT') seenIdat = true;
    if (type === 'IEND') {
      seenIend = true;
      break;
    }
    offset = chunkEnd;
  }
  if (!seenIdat || !seenIend) {
    throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'incomplete PNG stream');
  }
  return { width, height };
}

function inspectJpeg(bytes: Buffer): ImageDimensions {
  if (!isJpeg(bytes)) {
    throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'invalid JPEG signature');
  }
  let offset = 2;
  while (offset + 1 < bytes.length) {
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) break;
    const marker = bytes[offset];
    offset += 1;
    if (marker === undefined) break;
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) break;
    const segmentLength = bytes.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.length) {
      throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'truncated JPEG segment');
    }
    if (JPEG_SOF_MARKERS.has(marker)) {
      if (segmentLength < 7) {
        throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'invalid JPEG frame header');
      }
      const height = bytes.readUInt16BE(offset + 3);
      const width = bytes.readUInt16BE(offset + 5);
      assertDimensions({ width, height });
      return { width, height };
    }
    offset += segmentLength;
  }
  throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'JPEG frame header missing');
}

function encodePngFromRgba(width: number, height: number, rgba: Buffer): Buffer {
  const png = new PNG({ width, height });
  if (rgba.length !== width * height * 4) {
    throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'decoded image size mismatch');
  }
  rgba.copy(png.data);
  let encoded: Buffer;
  try {
    encoded = PNG.sync.write(png, {
      colorType: 6,
      inputColorType: 6,
      inputHasAlpha: true,
      bitDepth: 8,
      deflateLevel: 9
    });
  } catch {
    throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'could not re-encode image');
  }
  if (encoded.length > PRACTICE_V2_ASSET_LIMITS.maxBytes) {
    throw domainError(
      PracticeV2ErrorCode.LIMIT_EXCEEDED,
      'normalized image exceeds the size limit',
      { maxBytes: PRACTICE_V2_ASSET_LIMITS.maxBytes }
    );
  }
  return encoded;
}

function decodePngStrict(bytes: Buffer, expected: ImageDimensions): Buffer {
  let decoded: PNG;
  try {
    decoded = PNG.sync.read(bytes, { checkCRC: true });
  } catch {
    throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'corrupt PNG data');
  }
  if (decoded.width !== expected.width || decoded.height !== expected.height) {
    throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'PNG dimensions mismatch');
  }
  return Buffer.from(decoded.data);
}

function decodeJpegStrict(bytes: Buffer, expected: ImageDimensions): Buffer {
  let decoded: jpeg.RawImageData<Buffer>;
  try {
    decoded = jpeg.decode(bytes, {
      useTArray: false,
      formatAsRGBA: true,
      maxResolutionInMP: 16,
      maxMemoryUsageInMB: 64,
      tolerantDecoding: false
    });
  } catch {
    throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'corrupt JPEG data');
  }
  if (decoded.width !== expected.width || decoded.height !== expected.height) {
    throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'JPEG dimensions mismatch');
  }
  return Buffer.from(decoded.data);
}

function decodeBase64Image(value: unknown): Buffer {
  if (typeof value !== 'string') {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'imageBase64 must be a string');
  }
  const maxBase64Length = Math.ceil(PRACTICE_V2_ASSET_LIMITS.maxBytes / 3) * 4;
  if (!value) {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'imageBase64 is required');
  }
  if (value.length > maxBase64Length) {
    throw domainError(PracticeV2ErrorCode.LIMIT_EXCEEDED, 'image exceeds the 8 MiB limit', {
      maxBytes: PRACTICE_V2_ASSET_LIMITS.maxBytes
    });
  }
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'imageBase64 is not valid base64');
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length === 0) {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'image bytes are empty');
  }
  if (bytes.length > PRACTICE_V2_ASSET_LIMITS.maxBytes) {
    throw domainError(PracticeV2ErrorCode.LIMIT_EXCEEDED, 'image exceeds the 8 MiB limit', {
      maxBytes: PRACTICE_V2_ASSET_LIMITS.maxBytes
    });
  }
  return bytes;
}

function normalizeImage(input: StagePrivateImageV2Input, now: Date): NormalizedPrivateImage {
  if (input.mimeType !== 'image/png' && input.mimeType !== 'image/jpeg') {
    throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'only PNG and JPEG images are allowed');
  }
  const source = decodeBase64Image(input.imageBase64);
  const actualPng = isPng(source);
  const actualJpeg = isJpeg(source);
  if (
    (input.mimeType === 'image/png' && !actualPng) ||
    (input.mimeType === 'image/jpeg' && !actualJpeg)
  ) {
    throw domainError(
      PracticeV2ErrorCode.UNSAFE_ASSET,
      'image format does not match the declared MIME type'
    );
  }
  const dimensions = actualPng ? inspectPng(source) : inspectJpeg(source);
  const rgba = actualPng
    ? decodePngStrict(source, dimensions)
    : decodeJpegStrict(source, dimensions);
  const encoded = encodePngFromRgba(dimensions.width, dimensions.height, rgba);
  const verified = inspectPng(encoded);
  decodePngStrict(encoded, verified);
  const uploadId = `upload_${randomBytes(16).toString('hex')}`;
  const assetId = `asset_${randomBytes(16).toString('hex')}`;
  return {
    uploadId,
    assetId,
    sourceMimeType: input.mimeType,
    mimeType: 'image/png',
    width: verified.width,
    height: verified.height,
    bytes: encoded.length,
    sha256: sha256(encoded),
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + PRACTICE_V2_ASSET_LIMITS.stagingTtlMs).toISOString(),
    data: encoded
  };
}

export class PracticeV2AssetStore {
  private readonly canonicalUserDataDir: string;

  constructor(userDataDir: string) {
    this.canonicalUserDataDir = fs.realpathSync(path.resolve(userDataDir));
  }

  private lstatSafe(targetPath: string): fs.Stats | null {
    try {
      return fs.lstatSync(targetPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  private ensurePrivateDir(segments: readonly string[]): string {
    let current = this.canonicalUserDataDir;
    for (const segment of segments) {
      if (!segment || segment === '.' || segment === '..' || segment.includes('/')) {
        throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'unsafe directory segment');
      }
      current = path.join(current, segment);
      if (
        current !== this.canonicalUserDataDir &&
        !current.startsWith(`${this.canonicalUserDataDir}${path.sep}`)
      ) {
        throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'asset path escaped userData');
      }
      let stat = this.lstatSafe(current);
      if (!stat) {
        try {
          fs.mkdirSync(current, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        stat = this.lstatSafe(current);
      }
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
        throw domainError(
          PracticeV2ErrorCode.UNSAFE_ASSET,
          'asset directory contains a symbolic link or non-directory'
        );
      }
      const resolved = fs.realpathSync(current);
      if (
        resolved !== current ||
        (resolved !== this.canonicalUserDataDir &&
          !resolved.startsWith(`${this.canonicalUserDataDir}${path.sep}`))
      ) {
        throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'asset directory escaped userData');
      }
    }
    return current;
  }

  private assetRoot(create: boolean): string {
    if (!create) {
      let current = this.canonicalUserDataDir;
      for (const segment of ASSET_DIR_SEGMENTS) {
        current = path.join(current, segment);
        const stat = this.lstatSafe(current);
        if (!stat) {
          throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'asset directory is missing', {
            reason: 'missing-asset'
          });
        }
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'unsafe asset directory');
        }
        const resolved = fs.realpathSync(current);
        if (resolved !== current) {
          throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'unsafe asset directory');
        }
      }
      return current;
    }
    return this.ensurePrivateDir(ASSET_DIR_SEGMENTS);
  }

  private stagingDir(create: boolean): string {
    const root = this.assetRoot(create);
    const staging = path.join(root, '.staging');
    if (!create) return staging;
    return this.ensurePrivateDir([...ASSET_DIR_SEGMENTS, '.staging']);
  }

  private writePrivateFileExclusive(filePath: string, data: Buffer): void {
    const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
    let fd: number;
    try {
      fd = fs.openSync(
        filePath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow,
        0o600
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        throw domainError(PracticeV2ErrorCode.CONFLICT, 'asset target already exists');
      }
      if (code === 'ELOOP') {
        throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'asset target is a symbolic link');
      }
      throw error;
    }
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.chmodSync(filePath, 0o600);
    try {
      const dirFd = fs.openSync(path.dirname(filePath), fs.constants.O_RDONLY);
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      // Directory fsync is not available on every filesystem.
    }
  }

  private readRegularFileNoFollow(filePath: string, maxBytes: number): Buffer {
    const before = this.lstatSafe(filePath);
    if (!before) {
      throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'asset file is missing', {
        reason: 'missing-asset'
      });
    }
    if (before.isSymbolicLink() || !before.isFile()) {
      throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'asset path must be a regular file');
    }
    if (before.nlink !== 1) {
      throw domainError(
        PracticeV2ErrorCode.UNSAFE_ASSET,
        'asset file must not have additional hard links'
      );
    }
    if (before.size > maxBytes) {
      throw domainError(PracticeV2ErrorCode.LIMIT_EXCEEDED, 'asset file exceeds the allowed size');
    }
    const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
    let fd: number;
    try {
      fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
        throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'asset file is a symbolic link');
      }
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'asset file is missing', {
          reason: 'missing-asset'
        });
      }
      throw error;
    }
    try {
      const afterOpen = fs.fstatSync(fd);
      if (
        !afterOpen.isFile() ||
        afterOpen.nlink !== 1 ||
        afterOpen.dev !== before.dev ||
        afterOpen.ino !== before.ino
      ) {
        throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'asset file changed while opening');
      }
      const chunks: Buffer[] = [];
      let total = 0;
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1));
      while (true) {
        const read = fs.readSync(fd, chunk, 0, chunk.length, null);
        if (read <= 0) break;
        total += read;
        if (total > maxBytes) {
          throw domainError(
            PracticeV2ErrorCode.LIMIT_EXCEEDED,
            'asset file exceeds the allowed size'
          );
        }
        chunks.push(Buffer.from(chunk.subarray(0, read)));
      }
      const afterRead = fs.fstatSync(fd);
      if (afterRead.size !== total) {
        throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'asset file changed while reading');
      }
      return Buffer.concat(chunks, total);
    } finally {
      fs.closeSync(fd);
    }
  }

  private cleanupExpiredStaging(stagingDir: string, now: Date): void {
    for (const name of fs.readdirSync(stagingDir)) {
      if (!/^upload_[0-9a-f]{32}\.(png|json)$/.test(name)) continue;
      const fullPath = path.join(stagingDir, name);
      const stat = this.lstatSafe(fullPath);
      if (!stat) continue;
      if (stat.isSymbolicLink()) {
        fs.unlinkSync(fullPath);
        continue;
      }
      if (!stat.isFile()) continue;
      if (now.getTime() - stat.mtimeMs > PRACTICE_V2_ASSET_LIMITS.stagingTtlMs) {
        fs.unlinkSync(fullPath);
      }
    }
  }

  stagePrivateImage(input: StagePrivateImageV2Input, now: Date): StagedPrivateImageV2 {
    if (!isRecord(input)) {
      throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'image input must be an object');
    }
    const normalized = normalizeImage(
      {
        imageBase64: input.imageBase64,
        mimeType: input.mimeType
      },
      now
    );
    const stagingDir = this.stagingDir(true);
    this.cleanupExpiredStaging(stagingDir, now);
    const pngPath = path.join(stagingDir, `${normalized.uploadId}.png`);
    const metaPath = path.join(stagingDir, `${normalized.uploadId}.json`);
    const metadata: StagingMetadata = {
      uploadId: normalized.uploadId,
      assetId: normalized.assetId,
      sourceMimeType: normalized.sourceMimeType,
      mimeType: normalized.mimeType,
      width: normalized.width,
      height: normalized.height,
      bytes: normalized.bytes,
      sha256: normalized.sha256,
      createdAt: normalized.createdAt,
      expiresAt: normalized.expiresAt
    };
    this.writePrivateFileExclusive(pngPath, normalized.data);
    try {
      this.writePrivateFileExclusive(metaPath, Buffer.from(JSON.stringify(metadata), 'utf8'));
    } catch (error) {
      try {
        fs.unlinkSync(pngPath);
      } catch {
        // ignore cleanup failure
      }
      throw error;
    }
    return {
      uploadId: normalized.uploadId,
      mimeType: 'image/png',
      sourceMimeType: normalized.sourceMimeType,
      width: normalized.width,
      height: normalized.height,
      bytes: normalized.bytes,
      sha256: normalized.sha256,
      expiresAt: normalized.expiresAt
    };
  }

  private readStagingMetadata(uploadId: string): StagingMetadata {
    if (!UPLOAD_ID_PATTERN.test(uploadId)) {
      throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'invalid uploadId');
    }
    const stagingDir = this.stagingDir(false);
    const metaPath = path.join(stagingDir, `${uploadId}.json`);
    let raw: Buffer;
    try {
      raw = this.readRegularFileNoFollow(
        metaPath,
        PRACTICE_V2_ASSET_LIMITS.maxStagingMetadataBytes
      );
    } catch (error) {
      if (error instanceof PracticeV2DomainError && error.details?.reason === 'missing-asset') {
        throw domainError(PracticeV2ErrorCode.NOT_FOUND, 'staged image was not found');
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'staged metadata is corrupt');
    }
    if (!isRecord(parsed)) {
      throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'staged metadata is corrupt');
    }
    const {
      uploadId: storedUploadId,
      assetId,
      sourceMimeType,
      mimeType,
      width,
      height,
      bytes,
      sha256: storedSha,
      createdAt,
      expiresAt
    } = parsed;
    if (
      storedUploadId !== uploadId ||
      typeof assetId !== 'string' ||
      !ASSET_ID_PATTERN.test(assetId) ||
      (sourceMimeType !== 'image/png' && sourceMimeType !== 'image/jpeg') ||
      mimeType !== 'image/png' ||
      typeof width !== 'number' ||
      typeof height !== 'number' ||
      typeof bytes !== 'number' ||
      typeof storedSha !== 'string' ||
      !/^[0-9a-f]{64}$/.test(storedSha) ||
      typeof createdAt !== 'string' ||
      typeof expiresAt !== 'string'
    ) {
      throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'staged metadata is invalid');
    }
    assertDimensions({ width, height });
    if (!Number.isInteger(bytes) || bytes <= 0 || bytes > PRACTICE_V2_ASSET_LIMITS.maxBytes) {
      throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'staged metadata size is invalid');
    }
    return {
      uploadId,
      assetId,
      sourceMimeType,
      mimeType: 'image/png',
      width,
      height,
      bytes,
      sha256: storedSha,
      createdAt,
      expiresAt
    };
  }

  publishStagedImage(uploadId: string, now: Date): PublishedPrivateImage {
    const metadata = this.readStagingMetadata(uploadId);
    if (
      !Number.isFinite(Date.parse(metadata.expiresAt)) ||
      Date.parse(metadata.expiresAt) <= now.getTime()
    ) {
      this.discardStagedUpload(uploadId);
      throw domainError(PracticeV2ErrorCode.NOT_FOUND, 'staged image has expired');
    }
    const stagingDir = this.stagingDir(false);
    const stagedBytes = this.readRegularFileNoFollow(
      path.join(stagingDir, `${uploadId}.png`),
      PRACTICE_V2_ASSET_LIMITS.maxBytes
    );
    if (stagedBytes.length !== metadata.bytes || sha256(stagedBytes) !== metadata.sha256) {
      throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'staged image checksum mismatch');
    }
    const dims = inspectPng(stagedBytes);
    if (dims.width !== metadata.width || dims.height !== metadata.height) {
      throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'staged image dimensions mismatch');
    }
    decodePngStrict(stagedBytes, dims);
    const assetRoot = this.assetRoot(true);
    const finalPath = path.join(assetRoot, `${metadata.assetId}.png`);
    const existing = this.lstatSafe(finalPath);
    if (existing) {
      throw domainError(PracticeV2ErrorCode.CONFLICT, 'published asset already exists');
    }
    this.writePrivateFileExclusive(finalPath, stagedBytes);
    const verified = this.lstatSafe(finalPath);
    if (!verified || verified.isSymbolicLink() || !verified.isFile()) {
      try {
        fs.unlinkSync(finalPath);
      } catch {
        // ignore cleanup failure
      }
      throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'published asset is not a regular file');
    }
    return {
      uploadId,
      assetId: metadata.assetId,
      relPath: `assets/practice-v2/${metadata.assetId}.png`,
      mimeType: 'image/png',
      width: metadata.width,
      height: metadata.height,
      bytes: metadata.bytes,
      sha256: metadata.sha256
    };
  }

  finalizeStagedUpload(uploadId: string): void {
    this.discardStagedUpload(uploadId);
  }

  discardStagedUpload(uploadId: string): void {
    if (!UPLOAD_ID_PATTERN.test(uploadId)) return;
    let stagingDir: string;
    try {
      stagingDir = path.join(this.assetRoot(false), '.staging');
    } catch {
      return;
    }
    for (const suffix of ['.png', '.json']) {
      const target = path.join(stagingDir, `${uploadId}${suffix}`);
      const stat = this.lstatSafe(target);
      if (!stat) continue;
      if (stat.isDirectory()) continue;
      try {
        fs.unlinkSync(target);
      } catch {
        // best-effort cleanup
      }
    }
  }

  removePublishedAsset(relPath: string): void {
    const match = ASSET_REL_PATH_PATTERN.exec(relPath);
    if (!match?.[1]) return;
    let assetRoot: string;
    try {
      assetRoot = this.assetRoot(false);
    } catch {
      return;
    }
    const target = path.join(assetRoot, `${match[1]}.png`);
    const stat = this.lstatSafe(target);
    if (!stat || stat.isDirectory()) return;
    try {
      fs.unlinkSync(target);
    } catch {
      // best-effort rollback cleanup
    }
  }

  readPublishedAsset(relPath: string): Buffer {
    const match = ASSET_REL_PATH_PATTERN.exec(relPath);
    if (!match?.[1]) {
      throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'unsafe asset path');
    }
    const assetRoot = this.assetRoot(false);
    const target = path.join(assetRoot, `${match[1]}.png`);
    const bytes = this.readRegularFileNoFollow(target, PRACTICE_V2_ASSET_LIMITS.maxBytes);
    const dims = inspectPng(bytes);
    decodePngStrict(bytes, dims);
    return bytes;
  }
}

export function isPracticeV2AssetRelPath(relPath: string): boolean {
  return ASSET_REL_PATH_PATTERN.test(relPath);
}

export function privateImageAssetToPublic(
  asset: PublishedPrivateImage,
  questionId: string,
  slot: PrivateImageAssetV2['slot'],
  createdAt: string
): PrivateImageAssetV2 {
  return {
    assetId: asset.assetId,
    questionId,
    slot,
    relPath: asset.relPath,
    mimeType: asset.mimeType,
    width: asset.width,
    height: asset.height,
    bytes: asset.bytes,
    sha256: asset.sha256,
    createdAt
  };
}
