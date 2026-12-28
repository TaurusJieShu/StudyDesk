import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isControlCharCode, resolveVaultRegularFile } from './obsidianUri';
import { encodeMarkdownLinkPath } from './vaultPathCodec';

export const DEFAULT_MAX_PASTE_IMAGE_BYTES = 8 * 1024 * 1024;

const NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const MAX_FILENAME_ATTEMPTS = 128;
const MAX_STEM_BYTES = 80;

interface ImageKind {
  ext: 'png' | 'jpg' | 'webp' | 'gif';
  mimeType: string;
}

export type SavePastedVaultImageResult =
  | {
      ok: true;
      assetRelPath: string;
      markdownLink: string;
      markdownSnippet: string;
      bytes: number;
      sha256: string;
      mimeType: string;
    }
  | {
      ok: false;
      code:
        | 'invalid_input'
        | 'invalid_limit'
        | 'empty_image'
        | 'too_large'
        | 'unsupported_format'
        | 'invalid_note'
        | 'missing'
        | 'name_conflict'
        | 'io_error'
        | 'error';
      error: string;
    };

export interface SavePastedVaultImageInput {
  vaultRoot: string;
  noteRelPath: string;
  bytes: Buffer | Uint8Array;
  suggestedName?: string;
  mimeType?: string;
  maxBytes?: number;
}

function detectImageKind(bytes: Buffer): ImageKind | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { ext: 'png', mimeType: 'image/png' };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: 'jpg', mimeType: 'image/jpeg' };
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { ext: 'webp', mimeType: 'image/webp' };
  }
  if (bytes.length >= 6 && bytes.toString('latin1', 0, 6) === 'GIF87a') {
    return { ext: 'gif', mimeType: 'image/gif' };
  }
  if (bytes.length >= 6 && bytes.toString('latin1', 0, 6) === 'GIF89a') {
    return { ext: 'gif', mimeType: 'image/gif' };
  }
  return null;
}

function isInsideRoot(realRoot: string, candidate: string): boolean {
  const relative = path.relative(realRoot, candidate);
  return (
    relative !== '' &&
    !path.isAbsolute(relative) &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`)
  );
}

function formatLocalStamp(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

function truncateUtf8(text: string, maxBytes: number): string {
  let output = '';
  let used = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8');
    if (used + size > maxBytes) break;
    output += char;
    used += size;
  }
  return output;
}

/**
 * Sanitize a caller-supplied name into a safe, readable stem.
 * Strips any directory components, disallowed filesystem/markdown-link characters,
 * leading dots, and reserved Windows device names.
 */
export function sanitizePastedImageStem(suggestedName?: string): string | null {
  if (typeof suggestedName !== 'string' || suggestedName.length === 0) return null;
  const basename = suggestedName.replace(/\\/g, '/').split('/').pop() ?? '';
  const withoutExt = basename.replace(/\.[^.]*$/, '');
  const cleaned = withoutExt
    .split('')
    .filter((char) => !isControlCharCode(char.charCodeAt(0)))
    .join('')
    .normalize('NFC')
    .replace(/[\s\\/:*?"<>|#%[\]()!&'+`~@^={}]+/g, '-')
    .replace(/-+/g, '-')
    .trim()
    .replace(/^[-.]+/, '')
    .replace(/[. -]+$/, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') return null;
  const bounded = truncateUtf8(cleaned, MAX_STEM_BYTES).replace(/[. -]+$/, '');
  if (!bounded) return null;
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(bounded)) return `img-${bounded}`;
  return bounded;
}

function ensureSafeAssetsDir(rootReal: string, noteDirAbs: string): string {
  const assetsDir = path.join(noteDirAbs, 'assets');
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(assetsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    try {
      fs.mkdirSync(assetsDir, { mode: 0o755 });
    } catch (mkdirError) {
      if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError;
    }
    stat = fs.lstatSync(assetsDir);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('assets directory must be a real directory (symlinks are not allowed)');
  }
  const realAssetsDir = fs.realpathSync(assetsDir);
  if (!isInsideRoot(rootReal, realAssetsDir)) {
    throw new Error('assets directory resolves outside the vault root');
  }
  // Re-lstat after realpath to guard against a concurrent swap to a symlink.
  const finalStat = fs.lstatSync(assetsDir);
  if (finalStat.isSymbolicLink() || !finalStat.isDirectory() || finalStat.ino !== stat.ino) {
    throw new Error('assets directory changed during validation');
  }
  return assetsDir;
}

function readExistingMatchingFile(
  candidate: string,
  bytes: Buffer,
  expectedSha256: string
): boolean {
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(candidate);
  } catch {
    return false;
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) return false;

  let fd: number | undefined;
  try {
    fd = fs.openSync(candidate, fs.constants.O_RDONLY | NO_FOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size !== bytes.length || stat.ino !== lstat.ino) return false;
    const existing = fs.readFileSync(fd);
    if (existing.length !== bytes.length) return false;
    if (!crypto.timingSafeEqual(existing, bytes)) return false;
    return crypto.createHash('sha256').update(existing).digest('hex') === expectedSha256;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // best effort close
      }
    }
  }
}

/**
 * Reuse an asset already saved from identical bytes, even if the later paste
 * carries a different `suggestedName`. Every filename written by this module
 * embeds `-${sha256.slice(0, 8)}`, and matches are confirmed by full byte and
 * SHA-256 equality without following symlinks.
 */
function findExistingAssetByContent(
  assetsDir: string,
  kind: ImageKind,
  sha256: string,
  bytes: Buffer
): string | null {
  const marker = `-${sha256.slice(0, 8)}`;
  const extension = `.${kind.ext}`;
  let entries: string[];
  try {
    entries = fs.readdirSync(assetsDir);
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (entry.startsWith('.') || !entry.endsWith(extension) || !entry.includes(marker)) {
      continue;
    }
    if (readExistingMatchingFile(path.join(assetsDir, entry), bytes, sha256)) {
      return entry;
    }
  }
  return null;
}

function buildCandidates(
  kind: ImageKind,
  sha256: string,
  suggestedName: string | undefined
): string[] {
  const hash8 = sha256.slice(0, 8);
  const stamp = formatLocalStamp(new Date());
  const stem = sanitizePastedImageStem(suggestedName);
  const candidates: string[] = [];
  const pushFamily = (base: string, withHashSuffix: boolean): void => {
    for (let attempt = 0; attempt < MAX_FILENAME_ATTEMPTS; attempt += 1) {
      const collisionSuffix = attempt === 0 ? '' : `-${attempt + 1}`;
      const hashSuffix = withHashSuffix ? `-${hash8}` : '';
      candidates.push(`${base}${hashSuffix}${collisionSuffix}.${kind.ext}`);
    }
  };
  if (stem) pushFamily(stem, true);
  pushFamily(`pasted-${stamp}-${hash8}`, false);
  return candidates;
}

export function savePastedVaultImage(
  params: SavePastedVaultImageInput
): SavePastedVaultImageResult {
  let tempPath: string | undefined;
  try {
    if (!params || typeof params !== 'object') {
      return { ok: false, code: 'invalid_input', error: 'Input parameters are required' };
    }
    const { bytes } = params;
    const maxBytes = params.maxBytes ?? DEFAULT_MAX_PASTE_IMAGE_BYTES;
    if (
      typeof maxBytes !== 'number' ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes <= 0 ||
      maxBytes > DEFAULT_MAX_PASTE_IMAGE_BYTES
    ) {
      return {
        ok: false,
        code: 'invalid_limit',
        error: `maxBytes must be a positive integer no greater than ${DEFAULT_MAX_PASTE_IMAGE_BYTES}`
      };
    }
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
      return { ok: false, code: 'empty_image', error: 'Image data is empty or not binary' };
    }
    if (bytes.byteLength > maxBytes) {
      return {
        ok: false,
        code: 'too_large',
        error: `Image exceeds the maximum allowed size of ${maxBytes} bytes`
      };
    }
    const buffer = Buffer.isBuffer(bytes)
      ? bytes
      : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    // Magic bytes are the sole source of truth; mimeType and suggestedName extensions are ignored.
    const kind = detectImageKind(buffer);
    if (!kind) {
      return {
        ok: false,
        code: 'unsupported_format',
        error: 'Unsupported image format: only real PNG, JPEG, WebP, and GIF are allowed'
      };
    }

    if (typeof params.noteRelPath !== 'string' || !params.noteRelPath.endsWith('.md')) {
      return {
        ok: false,
        code: 'invalid_note',
        error: 'noteRelPath must point to a lowercase .md file'
      };
    }

    const { root, file: noteAbs } = resolveVaultRegularFile(params.vaultRoot, params.noteRelPath);
    const noteDirAbs = path.dirname(noteAbs);
    const noteDirRel = path.posix.dirname(params.noteRelPath);

    const assetsDir = ensureSafeAssetsDir(root, noteDirAbs);
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');

    const reusable = findExistingAssetByContent(assetsDir, kind, sha256, buffer);
    if (reusable) {
      const assetRelToNote = `assets/${reusable}`;
      const markdownLink = encodeMarkdownLinkPath(assetRelToNote);
      const assetRelPath = noteDirRel === '.' ? assetRelToNote : `${noteDirRel}/${assetRelToNote}`;
      return {
        ok: true,
        assetRelPath,
        markdownLink,
        markdownSnippet: `![图片](${markdownLink})`,
        bytes: buffer.byteLength,
        sha256,
        mimeType: kind.mimeType
      };
    }

    // Write into an exclusive temp file inside assets/, fsync, set 0644, then publish with an
    // atomic no-replace hard link. Readers never observe partial content and no existing file
    // (or symlink) can ever be overwritten.
    for (let tempAttempt = 0; tempAttempt < 10 && !tempPath; tempAttempt += 1) {
      const candidateTemp = path.join(
        assetsDir,
        `.paste-${crypto.randomBytes(16).toString('hex')}.tmp`
      );
      let fd: number | undefined;
      try {
        fd = fs.openSync(candidateTemp, 'wx', 0o644);
        fs.fchmodSync(fd, 0o644);
        fs.writeFileSync(fd, buffer);
        fs.fsyncSync(fd);
        tempPath = candidateTemp;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        if (fd !== undefined) {
          try {
            fs.closeSync(fd);
          } catch {
            // best effort close
          }
        }
        try {
          fs.unlinkSync(candidateTemp);
        } catch {
          // best effort cleanup
        }
        throw error;
      } finally {
        if (fd !== undefined) {
          try {
            fs.closeSync(fd);
          } catch {
            // already closed or best-effort close
          }
        }
      }
    }
    if (!tempPath) {
      return { ok: false, code: 'io_error', error: 'Could not create a temporary asset file' };
    }

    const candidates = buildCandidates(kind, sha256, params.suggestedName);
    for (const filename of candidates) {
      const dest = path.join(assetsDir, filename);
      let published = false;
      try {
        fs.linkSync(tempPath, dest);
        published = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw error;
        }
      }

      if (published || readExistingMatchingFile(dest, buffer, sha256)) {
        const assetRelToNote = `assets/${filename}`;
        const markdownLink = encodeMarkdownLinkPath(assetRelToNote);
        const assetRelPath =
          noteDirRel === '.' ? assetRelToNote : `${noteDirRel}/${assetRelToNote}`;
        return {
          ok: true,
          assetRelPath,
          markdownLink,
          markdownSnippet: `![图片](${markdownLink})`,
          bytes: buffer.byteLength,
          sha256,
          mimeType: kind.mimeType
        };
      }
    }

    return {
      ok: false,
      code: 'name_conflict',
      error: 'Unable to allocate a non-conflicting asset filename'
    };
  } catch (error) {
    const nodeError = error as NodeJS.ErrnoException;
    return {
      ok: false,
      code: nodeError?.code === 'ENOENT' ? 'missing' : 'error',
      error: error instanceof Error ? error.message : String(error)
    };
  } finally {
    if (tempPath) {
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // best effort cleanup
      }
    }
  }
}
