import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  PRACTICE_V3_IMAGE_MAX_BYTES,
  PracticeV3ErrorCode,
  type PracticeV3ImageAsset,
  type PracticeV3ImageMimeType,
  type PracticeV3ImageUploadInput
} from '../../../shared/practiceV3Contract';
import { isRecord, practiceV3Error, sha256Hex } from './domain';

export const PRACTICE_V3_IMAGE_REL_PREFIX = 'assets/practice-v3/';
export const PRACTICE_V3_IMAGE_EXTENSIONS = ['png', 'jpg', 'webp'] as const;

type ImageExtension = (typeof PRACTICE_V3_IMAGE_EXTENSIONS)[number];

const ASSET_ID_PATTERN = /^img_([0-9a-f]{64})$/;
const REL_PATH_PATTERN = /^assets\/practice-v3\/(img_[0-9a-f]{64})\.(png|jpg|webp)$/;
const DATA_URL_PATTERN = /^data:([^;,]+)?(?:;[^,]*)?;base64,([\s\S]*)$/i;
const MAX_IMAGE_EDGE = 16384;
const MAX_IMAGE_PIXELS = 120_000_000;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf
]);
const MIME_BY_EXT: Readonly<Record<ImageExtension, PracticeV3ImageMimeType>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp'
};
const EXT_BY_MIME: Readonly<Record<string, ImageExtension>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp'
};

export interface DetectedPracticeV3Image {
  mimeType: PracticeV3ImageMimeType;
  ext: ImageExtension;
  width: number;
  height: number;
}

export interface InspectedPracticeV3Image {
  asset: PracticeV3ImageAsset;
  absPath: string;
}

function lstatSafe(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function normalizeDeclaredMime(value: unknown): PracticeV3ImageMimeType | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'mimeType must be a string');
  }
  const normalized = value.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!normalized) return null;
  const ext = EXT_BY_MIME[normalized];
  if (!ext) {
    throw practiceV3Error(
      PracticeV3ErrorCode.UNSUPPORTED_IMAGE_TYPE,
      'only PNG, JPEG and WEBP images are supported'
    );
  }
  return MIME_BY_EXT[ext];
}

function assertDimensions(width: number, height: number): void {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > MAX_IMAGE_EDGE ||
    height > MAX_IMAGE_EDGE ||
    width * height > MAX_IMAGE_PIXELS
  ) {
    throw practiceV3Error(PracticeV3ErrorCode.IMAGE_CORRUPT, 'image dimensions are invalid');
  }
}

function detectPng(bytes: Buffer): DetectedPracticeV3Image {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw practiceV3Error(PracticeV3ErrorCode.IMAGE_CORRUPT, 'invalid PNG signature');
  }
  const ihdrLength = bytes.readUInt32BE(8);
  const ihdrType = bytes.toString('ascii', 12, 16);
  if (ihdrLength !== 13 || ihdrType !== 'IHDR') {
    throw practiceV3Error(PracticeV3ErrorCode.IMAGE_CORRUPT, 'invalid PNG header');
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  assertDimensions(width, height);
  let offset = 8;
  let sawIdat = false;
  let sawIend = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const dataEnd = offset + 8 + length;
    const chunkEnd = dataEnd + 4;
    if (dataEnd < offset || chunkEnd > bytes.length) {
      throw practiceV3Error(PracticeV3ErrorCode.IMAGE_CORRUPT, 'truncated PNG chunk');
    }
    if (type === 'acTL') {
      throw practiceV3Error(
        PracticeV3ErrorCode.UNSUPPORTED_IMAGE_TYPE,
        'animated PNG is not allowed'
      );
    }
    if (type === 'IDAT') sawIdat = true;
    if (type === 'IEND') {
      sawIend = true;
      break;
    }
    offset = chunkEnd;
  }
  if (!sawIdat || !sawIend) {
    throw practiceV3Error(PracticeV3ErrorCode.IMAGE_CORRUPT, 'incomplete PNG stream');
  }
  return { mimeType: 'image/png', ext: 'png', width, height };
}

function detectJpeg(bytes: Buffer): DetectedPracticeV3Image {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
    throw practiceV3Error(PracticeV3ErrorCode.IMAGE_CORRUPT, 'invalid JPEG signature');
  }
  let offset = 2;
  while (offset + 1 < bytes.length) {
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) break;
    const marker = bytes[offset];
    offset += 1;
    if (marker === undefined || marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) break;
    const segmentLength = bytes.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.length) {
      throw practiceV3Error(PracticeV3ErrorCode.IMAGE_CORRUPT, 'truncated JPEG segment');
    }
    if (JPEG_SOF_MARKERS.has(marker)) {
      if (segmentLength < 7) {
        throw practiceV3Error(PracticeV3ErrorCode.IMAGE_CORRUPT, 'invalid JPEG frame header');
      }
      const height = bytes.readUInt16BE(offset + 3);
      const width = bytes.readUInt16BE(offset + 5);
      assertDimensions(width, height);
      return { mimeType: 'image/jpeg', ext: 'jpg', width, height };
    }
    offset += segmentLength;
  }
  throw practiceV3Error(PracticeV3ErrorCode.IMAGE_CORRUPT, 'JPEG frame header missing');
}

function detectWebp(bytes: Buffer): DetectedPracticeV3Image {
  if (
    bytes.length < 20 ||
    bytes.toString('ascii', 0, 4) !== 'RIFF' ||
    bytes.toString('ascii', 8, 12) !== 'WEBP'
  ) {
    throw practiceV3Error(PracticeV3ErrorCode.IMAGE_CORRUPT, 'invalid WEBP header');
  }
  const riffSize = bytes.readUInt32LE(4);
  if (riffSize < 12) {
    throw practiceV3Error(PracticeV3ErrorCode.IMAGE_CORRUPT, 'invalid WEBP RIFF size');
  }
  const chunkType = bytes.toString('ascii', 12, 16);
  const chunkSize = bytes.readUInt32LE(16);
  if (20 + chunkSize > bytes.length) {
    throw practiceV3Error(PracticeV3ErrorCode.IMAGE_CORRUPT, 'truncated WEBP chunk');
  }
  let width = 0;
  let height = 0;
  if (chunkType === 'VP8 ') {
    if (chunkSize < 10 || bytes.length < 30) {
      throw practiceV3Error(PracticeV3ErrorCode.IMAGE_CORRUPT, 'invalid WEBP VP8 frame');
    }
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) {
      throw practiceV3Error(PracticeV3ErrorCode.IMAGE_CORRUPT, 'invalid WEBP VP8 start code');
    }
    width = bytes.readUInt16LE(26) & 0x3fff;
    height = bytes.readUInt16LE(28) & 0x3fff;
  } else if (chunkType === 'VP8L') {
    if (chunkSize < 5 || bytes.length < 25 || bytes[20] !== 0x2f) {
      throw practiceV3Error(PracticeV3ErrorCode.IMAGE_CORRUPT, 'invalid WEBP VP8L header');
    }
    const bits = bytes.readUInt32LE(21);
    width = (bits & 0x3fff) + 1;
    height = ((bits >>> 14) & 0x3fff) + 1;
  } else if (chunkType === 'VP8X') {
    if (chunkSize < 10 || bytes.length < 30) {
      throw practiceV3Error(PracticeV3ErrorCode.IMAGE_CORRUPT, 'invalid WEBP VP8X header');
    }
    width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
    height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
  } else {
    throw practiceV3Error(PracticeV3ErrorCode.IMAGE_CORRUPT, 'unsupported WEBP chunk');
  }
  assertDimensions(width, height);
  return { mimeType: 'image/webp', ext: 'webp', width, height };
}

export function detectPracticeV3Image(bytes: Buffer): DetectedPracticeV3Image {
  if (bytes.length === 0) {
    throw practiceV3Error(PracticeV3ErrorCode.IMAGE_CORRUPT, 'image bytes are empty');
  }
  if (bytes.length > PRACTICE_V3_IMAGE_MAX_BYTES) {
    throw practiceV3Error(PracticeV3ErrorCode.IMAGE_TOO_LARGE, 'image exceeds the 10 MiB limit', {
      maxBytes: PRACTICE_V3_IMAGE_MAX_BYTES
    });
  }
  if (bytes.length >= PNG_SIGNATURE.length && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return detectPng(bytes);
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return detectJpeg(bytes);
  }
  if (
    bytes.length >= 12 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return detectWebp(bytes);
  }
  throw practiceV3Error(
    PracticeV3ErrorCode.UNSUPPORTED_IMAGE_TYPE,
    'only PNG, JPEG and WEBP images are supported'
  );
}

function decodeBase64Image(value: string): Buffer {
  let payload = value.trim();
  let declaredMime: string | undefined;
  if (payload.startsWith('data:')) {
    const match = DATA_URL_PATTERN.exec(payload);
    if (!match) {
      throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'invalid image data URL');
    }
    declaredMime = match[1];
    payload = match[2] ?? '';
  }
  payload = payload.replace(/\s+/g, '');
  if (!payload) {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'imageBase64 is required');
  }
  const maxBase64Length = Math.ceil(PRACTICE_V3_IMAGE_MAX_BYTES / 3) * 4 + 4;
  if (payload.length > maxBase64Length) {
    throw practiceV3Error(PracticeV3ErrorCode.IMAGE_TOO_LARGE, 'image exceeds the 10 MiB limit', {
      maxBytes: PRACTICE_V3_IMAGE_MAX_BYTES
    });
  }
  payload = payload.replace(/-/g, '+').replace(/_/g, '/');
  const remainder = payload.length % 4;
  if (remainder === 1) {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'imageBase64 is not valid base64');
  }
  if (remainder > 0) payload = payload.padEnd(payload.length + (4 - remainder), '=');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'imageBase64 is not valid base64');
  }
  const bytes = Buffer.from(payload, 'base64');
  if (bytes.length === 0) {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'image bytes are empty');
  }
  if (bytes.length > PRACTICE_V3_IMAGE_MAX_BYTES) {
    throw practiceV3Error(PracticeV3ErrorCode.IMAGE_TOO_LARGE, 'image exceeds the 10 MiB limit', {
      maxBytes: PRACTICE_V3_IMAGE_MAX_BYTES
    });
  }
  if (declaredMime !== undefined) {
    // Validate early so a data URL with an unsupported media type fails consistently.
    normalizeDeclaredMime(declaredMime);
  }
  return bytes;
}

export function isManagedPracticeV3ImageRef(ref: string): boolean {
  return ASSET_ID_PATTERN.test(ref) || REL_PATH_PATTERN.test(ref);
}

interface ParsedManagedRef {
  assetId: string;
  hash: string;
  ext: ImageExtension | null;
}

function parseManagedRef(ref: string): ParsedManagedRef {
  if (typeof ref !== 'string' || !ref) {
    throw practiceV3Error(PracticeV3ErrorCode.UNSAFE_IMAGE_PATH, 'invalid managed image reference');
  }
  if (path.isAbsolute(ref) || ref.includes('\\') || ref.includes('\0') || ref.includes('..')) {
    throw practiceV3Error(
      PracticeV3ErrorCode.UNSAFE_IMAGE_PATH,
      'only managed practice-v3 image IDs or relative paths are allowed'
    );
  }
  const assetMatch = ASSET_ID_PATTERN.exec(ref);
  if (assetMatch?.[1]) {
    return { assetId: `img_${assetMatch[1]}`, hash: assetMatch[1], ext: null };
  }
  const relMatch = REL_PATH_PATTERN.exec(ref);
  if (relMatch?.[1] && relMatch[2]) {
    const assetId = relMatch[1];
    return {
      assetId,
      hash: assetId.slice('img_'.length),
      ext: relMatch[2] as ImageExtension
    };
  }
  throw practiceV3Error(
    PracticeV3ErrorCode.UNSAFE_IMAGE_PATH,
    'only managed practice-v3 image IDs or relative paths are allowed'
  );
}

/**
 * Content-addressed image store under `<userDataDir>/store/assets/practice-v3`.
 * Files are named `img_<sha256>.<ext>` and validated with lstat/realpath/no-follow
 * reads so symlinks, hard links and path traversal cannot escape the root.
 */
export class PracticeV3ImageStore {
  private readonly canonicalUserDataDir: string;
  private readonly now: () => Date;

  constructor(userDataDir: string, options: { now?: () => Date } = {}) {
    const resolved = path.resolve(userDataDir);
    fs.mkdirSync(resolved, { recursive: true });
    const real = fs.realpathSync(resolved);
    const stat = fs.lstatSync(real);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw practiceV3Error(
        PracticeV3ErrorCode.UNSAFE_IMAGE_PATH,
        'practice-v3 image base directory is invalid'
      );
    }
    this.canonicalUserDataDir = real;
    this.now = options.now ?? (() => new Date());
  }

  private ensureAssetRoot(create: boolean): string {
    let current = this.canonicalUserDataDir;
    for (const segment of ['store', 'assets', 'practice-v3']) {
      current = path.join(current, segment);
      if (
        current !== this.canonicalUserDataDir &&
        !current.startsWith(`${this.canonicalUserDataDir}${path.sep}`)
      ) {
        throw practiceV3Error(
          PracticeV3ErrorCode.UNSAFE_IMAGE_PATH,
          'image directory escaped the user data root'
        );
      }
      let stat = lstatSafe(current);
      if (!stat) {
        if (!create) {
          throw practiceV3Error(PracticeV3ErrorCode.IMAGE_NOT_FOUND, 'managed image was not found');
        }
        try {
          fs.mkdirSync(current, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        stat = lstatSafe(current);
      }
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
        throw practiceV3Error(
          PracticeV3ErrorCode.UNSAFE_IMAGE_PATH,
          'image directory contains a symbolic link or non-directory'
        );
      }
      const resolved = fs.realpathSync(current);
      if (resolved !== current) {
        throw practiceV3Error(
          PracticeV3ErrorCode.UNSAFE_IMAGE_PATH,
          'image directory contains a symbolic link'
        );
      }
    }
    return current;
  }

  private writeExclusive(filePath: string, data: Buffer): void {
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
      if (code === 'ELOOP') {
        throw practiceV3Error(
          PracticeV3ErrorCode.UNSAFE_IMAGE_PATH,
          'image target is a symbolic link'
        );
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
  }

  private readRegularFileNoFollow(filePath: string): Buffer {
    const before = lstatSafe(filePath);
    if (!before) {
      throw practiceV3Error(PracticeV3ErrorCode.IMAGE_NOT_FOUND, 'managed image was not found');
    }
    if (before.isSymbolicLink() || !before.isFile()) {
      throw practiceV3Error(
        PracticeV3ErrorCode.UNSAFE_IMAGE_PATH,
        'managed image must be a regular file'
      );
    }
    if (before.nlink !== 1) {
      throw practiceV3Error(
        PracticeV3ErrorCode.UNSAFE_IMAGE_PATH,
        'managed image must not have additional hard links'
      );
    }
    if (before.size <= 0) {
      throw practiceV3Error(PracticeV3ErrorCode.IMAGE_CORRUPT, 'managed image is empty');
    }
    if (before.size > PRACTICE_V3_IMAGE_MAX_BYTES) {
      throw practiceV3Error(
        PracticeV3ErrorCode.IMAGE_TOO_LARGE,
        'managed image exceeds the 10 MiB limit'
      );
    }
    const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
    let fd: number;
    try {
      fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ELOOP') {
        throw practiceV3Error(
          PracticeV3ErrorCode.UNSAFE_IMAGE_PATH,
          'managed image is a symbolic link'
        );
      }
      if (code === 'ENOENT') {
        throw practiceV3Error(PracticeV3ErrorCode.IMAGE_NOT_FOUND, 'managed image was not found');
      }
      throw error;
    }
    try {
      const afterOpen = fs.fstatSync(fd);
      if (
        !afterOpen.isFile() ||
        afterOpen.nlink !== 1 ||
        afterOpen.dev !== before.dev ||
        afterOpen.ino !== before.ino ||
        afterOpen.size !== before.size
      ) {
        throw practiceV3Error(
          PracticeV3ErrorCode.UNSAFE_IMAGE_PATH,
          'managed image changed while opening'
        );
      }
      const bytes = fs.readFileSync(fd);
      if (bytes.length !== before.size) {
        throw practiceV3Error(
          PracticeV3ErrorCode.IMAGE_CORRUPT,
          'managed image changed while reading'
        );
      }
      return bytes;
    } finally {
      fs.closeSync(fd);
    }
  }

  upload(input: PracticeV3ImageUploadInput): PracticeV3ImageAsset {
    if (!isRecord(input)) {
      throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'image input must be an object');
    }
    let bytes: Buffer;
    let declaredMime: PracticeV3ImageMimeType | null = null;
    if (input.bytes instanceof Uint8Array) {
      bytes = Buffer.from(input.bytes);
      declaredMime = normalizeDeclaredMime(input.mimeType);
    } else if (typeof input.dataUrl === 'string') {
      const match = DATA_URL_PATTERN.exec(input.dataUrl.trim());
      if (!match) {
        throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'invalid image data URL');
      }
      declaredMime = normalizeDeclaredMime(match[1] ?? input.mimeType);
      if (input.mimeType !== undefined) {
        const explicit = normalizeDeclaredMime(input.mimeType);
        if (declaredMime && explicit && declaredMime !== explicit) {
          throw practiceV3Error(
            PracticeV3ErrorCode.UNSUPPORTED_IMAGE_TYPE,
            'declared mimeType does not match the data URL'
          );
        }
        declaredMime = explicit ?? declaredMime;
      }
      bytes = decodeBase64Image(input.dataUrl);
    } else if (typeof input.imageBase64 === 'string') {
      declaredMime = normalizeDeclaredMime(input.mimeType);
      bytes = decodeBase64Image(input.imageBase64);
    } else {
      throw practiceV3Error(
        PracticeV3ErrorCode.INVALID_INPUT,
        'imageBase64, dataUrl or bytes is required'
      );
    }
    if (bytes.length > PRACTICE_V3_IMAGE_MAX_BYTES) {
      throw practiceV3Error(PracticeV3ErrorCode.IMAGE_TOO_LARGE, 'image exceeds the 10 MiB limit', {
        maxBytes: PRACTICE_V3_IMAGE_MAX_BYTES
      });
    }
    const detected = detectPracticeV3Image(bytes);
    if (declaredMime && declaredMime !== detected.mimeType) {
      throw practiceV3Error(
        PracticeV3ErrorCode.UNSUPPORTED_IMAGE_TYPE,
        `declared ${declaredMime} does not match detected ${detected.mimeType}`
      );
    }
    const hash = sha256Hex(bytes);
    const assetId = `img_${hash}`;
    const relPath = `${PRACTICE_V3_IMAGE_REL_PREFIX}${assetId}.${detected.ext}`;
    const root = this.ensureAssetRoot(true);
    const targetPath = path.join(root, `${assetId}.${detected.ext}`);
    const existing = lstatSafe(targetPath);
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw practiceV3Error(
          PracticeV3ErrorCode.UNSAFE_IMAGE_PATH,
          'existing asset path is not a regular file'
        );
      }
      const existingBytes = this.readRegularFileNoFollow(targetPath);
      if (sha256Hex(existingBytes) !== hash) {
        throw practiceV3Error(
          PracticeV3ErrorCode.IMAGE_CORRUPT,
          'existing content-addressed image does not match its digest'
        );
      }
      return {
        assetId,
        relPath,
        mimeType: detected.mimeType,
        bytes: existingBytes.length,
        width: detected.width,
        height: detected.height,
        sha256: hash,
        deduped: true,
        createdAt: existing.mtime.toISOString()
      };
    }
    const tempPath = path.join(
      root,
      `.tmp-${process.pid}-${randomBytes(8).toString('hex')}.${detected.ext}`
    );
    try {
      this.writeExclusive(tempPath, bytes);
      fs.renameSync(tempPath, targetPath);
    } catch (error) {
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // best-effort temp cleanup
      }
      throw error;
    }
    const stat = lstatSafe(targetPath);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      try {
        fs.unlinkSync(targetPath);
      } catch {
        // best-effort cleanup
      }
      throw practiceV3Error(
        PracticeV3ErrorCode.UNSAFE_IMAGE_PATH,
        'published image is not a regular file'
      );
    }
    const realTarget = fs.realpathSync(targetPath);
    if (realTarget !== targetPath || !realTarget.startsWith(`${root}${path.sep}`)) {
      throw practiceV3Error(
        PracticeV3ErrorCode.UNSAFE_IMAGE_PATH,
        'published image escaped the managed root'
      );
    }
    try {
      const dirFd = fs.openSync(root, fs.constants.O_RDONLY);
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      // Directory fsync is not supported on every filesystem.
    }
    return {
      assetId,
      relPath,
      mimeType: detected.mimeType,
      bytes: bytes.length,
      width: detected.width,
      height: detected.height,
      sha256: hash,
      deduped: false,
      createdAt: this.now().toISOString()
    };
  }

  inspectWithAbsolutePath(ref: string): InspectedPracticeV3Image {
    const parsed = parseManagedRef(ref);
    const root = this.ensureAssetRoot(false);
    let ext: ImageExtension;
    let targetPath: string;
    if (parsed.ext) {
      ext = parsed.ext;
      targetPath = path.join(root, `${parsed.assetId}.${ext}`);
      if (!lstatSafe(targetPath)) {
        throw practiceV3Error(PracticeV3ErrorCode.IMAGE_NOT_FOUND, 'managed image was not found');
      }
    } else {
      let found: { ext: ImageExtension; path: string } | null = null;
      for (const candidate of PRACTICE_V3_IMAGE_EXTENSIONS) {
        const candidatePath = path.join(root, `${parsed.assetId}.${candidate}`);
        if (lstatSafe(candidatePath)) {
          found = { ext: candidate, path: candidatePath };
          break;
        }
      }
      if (!found) {
        throw practiceV3Error(PracticeV3ErrorCode.IMAGE_NOT_FOUND, 'managed image was not found');
      }
      ext = found.ext;
      targetPath = found.path;
    }
    const stat = lstatSafe(targetPath);
    if (!stat) {
      throw practiceV3Error(PracticeV3ErrorCode.IMAGE_NOT_FOUND, 'managed image was not found');
    }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
      throw practiceV3Error(
        PracticeV3ErrorCode.UNSAFE_IMAGE_PATH,
        'managed image must be a regular file without links'
      );
    }
    const realTarget = fs.realpathSync(targetPath);
    if (realTarget !== targetPath || !realTarget.startsWith(`${root}${path.sep}`)) {
      throw practiceV3Error(
        PracticeV3ErrorCode.UNSAFE_IMAGE_PATH,
        'managed image resolved outside the managed root'
      );
    }
    const bytes = this.readRegularFileNoFollow(targetPath);
    const hash = sha256Hex(bytes);
    if (hash !== parsed.hash) {
      throw practiceV3Error(
        PracticeV3ErrorCode.IMAGE_CORRUPT,
        'managed image content does not match its asset digest'
      );
    }
    const detected = detectPracticeV3Image(bytes);
    if (detected.ext !== ext || detected.mimeType !== MIME_BY_EXT[ext]) {
      throw practiceV3Error(
        PracticeV3ErrorCode.IMAGE_CORRUPT,
        'managed image format does not match its file extension'
      );
    }
    const relPath = `${PRACTICE_V3_IMAGE_REL_PREFIX}${parsed.assetId}.${ext}`;
    const asset: PracticeV3ImageAsset = {
      assetId: parsed.assetId,
      relPath,
      mimeType: detected.mimeType,
      bytes: bytes.length,
      width: detected.width,
      height: detected.height,
      sha256: hash,
      deduped: true,
      createdAt: stat.mtime.toISOString()
    };
    return { asset, absPath: targetPath };
  }

  inspectManagedImage(ref: string): PracticeV3ImageAsset {
    return this.inspectWithAbsolutePath(ref).asset;
  }

  resolveSafeAbsolutePath(ref: string): string {
    return this.inspectWithAbsolutePath(ref).absPath;
  }

  readManagedImage(ref: string): { asset: PracticeV3ImageAsset; bytes: Buffer } {
    const inspected = this.inspectWithAbsolutePath(ref);
    return {
      asset: inspected.asset,
      bytes: this.readRegularFileNoFollow(inspected.absPath)
    };
  }
}
