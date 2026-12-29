import { desktopSystemLabels } from '../../shared/shortcutLabels';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isControlCharCode } from './obsidianUri';
import type { LocalVideoHostingMode } from '../../shared/tasks';

const vaultLocks = new Map<string, Promise<void>>();

export async function withVaultVideoLock<T>(root: string, action: () => Promise<T>): Promise<T> {
  let key = path.resolve(root);
  try {
    key = fs.realpathSync(key);
  } catch {
    /* A missing root is rejected by the operation. */
  }
  key = comparablePath(key);
  const previous = vaultLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => next);
  vaultLocks.set(key, tail);
  await previous;
  try {
    return await action();
  } finally {
    release();
    if (vaultLocks.get(key) === tail) vaultLocks.delete(key);
  }
}

export type { LocalVideoHostingMode, VideoStorageMode } from '../../shared/tasks';

export const VAULT_VIDEO_DIR = 'media/videos';
export const MAX_VIDEO_FILENAME_ATTEMPTS = 128;
export const MAX_VIDEO_STEM_CHARS = 80;

export const VIDEO_EXTENSIONS: ReadonlySet<string> = new Set([
  '.mp4',
  '.mkv',
  '.webm',
  '.mov',
  '.m4v',
  '.avi',
  '.flv',
  '.ts'
]);

const MAX_VIDEO_STEM_BYTES = 180;
const MAX_GITIGNORE_BYTES = 4 * 1024 * 1024;
const STREAM_HIGH_WATER_MARK = 256 * 1024;
const NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const HARDLINK_FALLBACK_CODES = new Set([
  'EXDEV',
  'EPERM',
  'ENOTSUP',
  'ENOSYS',
  'EOPNOTSUPP',
  'EMLINK'
]);

export type VaultVideoErrorCode =
  | 'invalid_input'
  | 'invalid_source'
  | 'unsupported_format'
  | 'empty_file'
  | 'symlink_rejected'
  | 'not_regular_file'
  | 'source_changed'
  | 'invalid_vault'
  | 'target_changed'
  | 'trash_unavailable'
  | 'trash_failed'
  | 'name_conflict'
  | 'io_error';

export interface HostLocalVideoToVaultInput {
  vaultRoot: string;
  sourcePath: string;
  relativeDir?: string | null;
  expectedSha256?: string | null;
  expectedBytes?: number | null;
  /** `move` (default) trashes the original only after the Vault copy is verified. */
  mode?: LocalVideoHostingMode;
  /** Required for `move` when the source is outside the Vault; never silently unlinks. */
  trashFile?: (absPath: string) => Promise<void>;
}

export type HostLocalVideoToVaultResult =
  | {
      ok: true;
      absPath: string;
      relPath: string;
      displayName: string;
      sha256: string;
      bytes: number;
      reused: boolean;
      mode: LocalVideoHostingMode;
      sourceTrashed: boolean;
    }
  | { ok: false; code: VaultVideoErrorCode; error: string };

export type ResolveVaultHostedVideoPathResult =
  | { ok: true; absPath: string; relPath: string; displayName: string; exists: boolean }
  | {
      ok: false;
      absPath: null;
      relPath: string;
      displayName: null;
      exists: false;
      error: string;
    };

export interface EnsureVaultMediaGitignoreResult {
  updated: boolean;
  alreadyIgnored: boolean;
}

export type ComputeVideoFileSha256Result =
  { ok: true; sha256: string; bytes: number } | { ok: false; error: string };

export type VerifyVaultHostedVideoResult =
  | { ok: true; absPath: string; sha256: string; bytes: number }
  | { ok: false; error: string; absPath?: string };

interface OpenedVideoSourceOk {
  ok: true;
  fd: number;
  sourcePath: string;
  stat: fs.BigIntStats;
  ext: string;
  stem: string;
}

interface OpenedVideoSourceFail {
  ok: false;
  code: VaultVideoErrorCode;
  error: string;
}

interface VaultVideosDirectory {
  realRoot: string;
  videosDir: string;
  videosDirReal: string;
  videosDirStat: fs.BigIntStats;
  segments: string[];
  identities: fs.BigIntStats[];
}

interface CandidateEntries {
  exactEntry: string | null;
  aliasEntry: string | null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (isControlCharCode(value.charCodeAt(index))) return true;
  }
  return false;
}

function normalizedPath(value: string): string {
  if (process.platform !== 'win32') return value;
  const unprefixed = value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');
  return path.win32.normalize(unprefixed);
}

function comparablePath(value: string): string {
  const normalized = normalizedPath(value);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isStrictlyInside(rootReal: string, candidate: string): boolean {
  const relative = path.relative(comparablePath(rootReal), comparablePath(candidate));
  return (
    relative !== '' &&
    !path.isAbsolute(relative) &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`)
  );
}

function closeQuietly(fd: number | undefined): void {
  if (fd === undefined) return;
  try {
    fs.closeSync(fd);
  } catch {
    // best effort close
  }
}

async function unlinkQuietly(
  targetPath: string | undefined,
  expected: fs.BigIntStats | undefined
): Promise<void> {
  if (!targetPath || !expected) return;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const current = fs.lstatSync(targetPath, { bigint: true });
      if (
        current.isSymbolicLink() ||
        !current.isFile() ||
        current.dev !== expected.dev ||
        current.ino !== expected.ino
      )
        return;
      fs.unlinkSync(targetPath);
      return;
    } catch (error) {
      if (
        process.platform !== 'win32' ||
        !['EBUSY', 'EPERM'].includes(errorCode(error) ?? '') ||
        attempt === 2
      )
        return;
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
}

async function linkWithTransientRetry(
  source: string,
  target: string,
  sourceStat: fs.BigIntStats,
  assertDirectories: () => void = () => undefined
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    assertDirectories();
    if (!lstatPathMatchesInode(source, sourceStat)) throw new Error('源文件在落位期间发生变化');
    try {
      fs.linkSync(source, target);
      assertDirectories();
      return;
    } catch (error) {
      if (process.platform !== 'win32' || errorCode(error) !== 'EBUSY' || attempt >= 2) throw error;
      try {
        fs.lstatSync(target);
        throw Object.assign(new Error('目标已存在'), { code: 'EEXIST' });
      } catch (targetError) {
        if (errorCode(targetError) !== 'ENOENT') throw targetError;
      }
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
}

function writeAllSync(fd: number, buffer: Buffer): void {
  let offset = 0;
  while (offset < buffer.length) {
    const written = fs.writeSync(fd, buffer, offset, buffer.length - offset);
    if (!Number.isFinite(written) || written <= 0) {
      throw new Error('写入 Vault 视频文件失败：写入字节数为 0');
    }
    offset += written;
  }
}

function writeAll(fd: number, buffer: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    let offset = 0;
    const writeNext = (): void => {
      if (offset >= buffer.length) {
        resolve();
        return;
      }
      fs.write(fd, buffer, offset, buffer.length - offset, null, (error, bytesWritten) => {
        if (error) {
          reject(error);
          return;
        }
        if (!Number.isFinite(bytesWritten) || bytesWritten <= 0) {
          reject(new Error('写入 Vault 视频文件失败：写入字节数为 0'));
          return;
        }
        offset += bytesWritten;
        writeNext();
      });
    };
    writeNext();
  });
}

export function isAllowedVideoExtension(filePathOrExt: string): boolean {
  if (typeof filePathOrExt !== 'string') return false;
  const value = filePathOrExt.trim();
  if (!value) return false;
  const isBareExt =
    value.startsWith('.') &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !value.slice(1).includes('.');
  const ext = isBareExt ? value.toLowerCase() : path.extname(value).toLowerCase();
  return VIDEO_EXTENSIONS.has(ext);
}

/**
 * Produces a readable, cross-platform-safe video stem:
 * control chars removed, path separators/Windows-illegal chars collapsed,
 * NFC normalized, reserved device names prefixed, and length-bounded.
 */
export function sanitizeVaultVideoStem(rawStem: string): string {
  const normalized = (typeof rawStem === 'string' ? rawStem : '').normalize('NFC');
  let cleaned = '';
  for (const char of normalized) {
    const code = char.codePointAt(0) ?? 0;
    if (isControlCharCode(code)) continue;
    if (/[\\/:*?"<>|\s]/.test(char)) {
      cleaned += '-';
      continue;
    }
    cleaned += char;
  }
  cleaned = cleaned
    .replace(/-+/g, '-')
    .replace(/^[-.]+/, '')
    .replace(/[-. ]+$/, '');
  if (!cleaned) cleaned = 'video';

  const firstSegment = cleaned.split('.')[0] ?? cleaned;
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(firstSegment)) {
    cleaned = `video-${cleaned}`;
  }

  let bounded = '';
  let chars = 0;
  let bytes = 0;
  for (const char of cleaned) {
    if (chars >= MAX_VIDEO_STEM_CHARS) break;
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > MAX_VIDEO_STEM_BYTES) break;
    bounded += char;
    chars += 1;
    bytes += size;
  }
  bounded = bounded.replace(/[-. ]+$/, '');
  return bounded || 'video';
}

function resolveVaultRootReal(vaultRoot: unknown): string {
  if (typeof vaultRoot !== 'string' || !vaultRoot.trim()) {
    throw new Error('Vault 根目录不能为空');
  }
  if (vaultRoot.includes('\0') || hasControlCharacters(vaultRoot)) {
    throw new Error('Vault 根目录包含非法控制字符');
  }
  if (!path.isAbsolute(vaultRoot)) {
    throw new Error('Vault 根目录必须是绝对路径');
  }
  let real: string;
  try {
    fs.lstatSync(vaultRoot);
    real = fs.realpathSync(vaultRoot);
  } catch (error) {
    throw new Error(`Vault 根目录不存在或无法访问：${errorMessage(error)}`);
  }
  const realStat = fs.lstatSync(real, { bigint: true });
  if (realStat.isSymbolicLink() || !realStat.isDirectory()) {
    throw new Error('Vault 根目录不是有效目录');
  }
  return real;
}

function ensureVaultVideosDirectory(vaultRoot: unknown, relativeDir?: string | null): VaultVideosDirectory {
  const parts = relativeDir == null ? [] : relativeDir.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || /[\\:\x00-\x1f\x7f]/.test(part) || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new Error('无效的相对目录');
  }
  const segments = ['media', 'videos', ...parts];
  const identities: fs.BigIntStats[] = [];
  const realRoot = resolveVaultRootReal(vaultRoot);
  let current = realRoot;
  let lastStat = fs.lstatSync(realRoot, { bigint: true });
  for (const segment of segments) {
    current = path.join(current, segment);
    let lstat: fs.BigIntStats | null = null;
    try {
      lstat = fs.lstatSync(current, { bigint: true });
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
    if (!lstat) {
      try {
        fs.mkdirSync(current, { mode: 0o755 });
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') throw error;
      }
      lstat = fs.lstatSync(current, { bigint: true });
    }
    if (lstat.isSymbolicLink()) {
      throw new Error(`Vault 媒体目录不能是符号链接：${segment}`);
    }
    if (!lstat.isDirectory()) {
      throw new Error(`Vault 媒体路径不是目录：${segment}`);
    }
    const real = fs.realpathSync(current);
    if (!isStrictlyInside(realRoot, real)) {
      throw new Error('Vault 媒体目录逃逸到 Vault 根目录之外');
    }
    const after = fs.lstatSync(current, { bigint: true });
    if (
      after.isSymbolicLink() ||
      !after.isDirectory() ||
      after.dev !== lstat.dev ||
      after.ino !== lstat.ino
    ) {
      throw new Error('Vault 媒体目录在校验期间发生变化');
    }
    lastStat = after;
    identities.push(after);
  }
  const videosDirReal = fs.realpathSync(current);
  if (!isStrictlyInside(realRoot, videosDirReal)) {
    throw new Error('Vault 视频目录逃逸到 Vault 根目录之外');
  }
  return { realRoot, videosDir: current, videosDirReal, videosDirStat: lastStat, segments, identities };
}

/**
 * Re-proves the full media/videos directory chain identity before retries,
 * after linking, and before trashFile: an externally swapped junction must
 * fail closed and keep the source.
 */
function assertVaultVideosDirectoryUnchanged(dirs: VaultVideosDirectory): void {
  let current = dirs.realRoot;
  for (const [index, segment] of dirs.segments.entries()) {
    current = path.join(current, segment);
    const stat = fs.lstatSync(current, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isDirectory() || stat.dev !== dirs.identities[index]!.dev || stat.ino !== dirs.identities[index]!.ino) {
      throw new Error(`Vault 媒体目录在写入期间发生变化：${segment}`);
    }
    const real = fs.realpathSync(current);
    if (!isStrictlyInside(dirs.realRoot, real)) {
      throw new Error('Vault 媒体目录在写入期间逃逸到根目录之外');
    }
  }
  const final = fs.lstatSync(dirs.videosDir, { bigint: true });
  if (
    final.isSymbolicLink() ||
    !final.isDirectory() ||
    final.dev !== dirs.videosDirStat.dev ||
    final.ino !== dirs.videosDirStat.ino
  ) {
    throw new Error('Vault 视频目录身份在写入期间发生变化');
  }
}

function assertTargetOwnedInVideosDir(
  dirs: VaultVideosDirectory,
  targetPath: string,
  expected: fs.BigIntStats
): void {
  assertVaultVideosDirectoryUnchanged(dirs);
  if (path.dirname(comparablePath(targetPath)) !== comparablePath(dirs.videosDirReal)) {
    throw new Error('Vault 视频目标目录与发布位置不一致');
  }
  const current = fs.lstatSync(targetPath, { bigint: true });
  if (
    current.isSymbolicLink() ||
    !current.isFile() ||
    current.dev !== expected.dev ||
    current.ino !== expected.ino ||
    current.size !== expected.size
  ) {
    throw new Error('Vault 视频目标归属核验失败');
  }
}

function openVerifiedVideoSource(rawPath: unknown): OpenedVideoSourceOk | OpenedVideoSourceFail {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { ok: false, code: 'invalid_input', error: '视频源路径不能为空' };
  }
  if (rawPath.includes('\0') || hasControlCharacters(rawPath)) {
    return { ok: false, code: 'invalid_input', error: '视频源路径包含非法控制字符' };
  }
  const sourcePath = path.resolve(rawPath);
  let lstat: fs.BigIntStats;
  try {
    lstat = fs.lstatSync(sourcePath, { bigint: true });
  } catch {
    return { ok: false, code: 'invalid_source', error: `视频文件不存在或无法访问：${sourcePath}` };
  }
  if (lstat.isSymbolicLink()) {
    return { ok: false, code: 'symlink_rejected', error: '不支持符号链接视频文件，请选择真实文件' };
  }
  if (!lstat.isFile()) {
    return {
      ok: false,
      code: 'not_regular_file',
      error: '视频源必须是普通文件（不支持目录、FIFO 或设备）'
    };
  }
  const ext = path.extname(sourcePath).toLowerCase();
  if (!VIDEO_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      code: 'unsupported_format',
      error: `不支持的视频格式 ${ext || '（无扩展名）'}；支持 ${Array.from(VIDEO_EXTENSIONS).join(' / ')}`
    };
  }
  if (lstat.size <= 0n) {
    return { ok: false, code: 'empty_file', error: '视频文件为空（0 字节），无法托管' };
  }
  if (lstat.size > BigInt(Number.MAX_SAFE_INTEGER)) {
    return { ok: false, code: 'invalid_source', error: '视频文件过大，超出安全校验范围' };
  }

  let fd: number | undefined;
  try {
    fd = fs.openSync(sourcePath, fs.constants.O_RDONLY | NO_FOLLOW | NONBLOCK);
    const fstat = fs.fstatSync(fd, { bigint: true });
    if (!fstat.isFile()) {
      closeQuietly(fd);
      fd = undefined;
      return { ok: false, code: 'not_regular_file', error: '视频源不是普通文件' };
    }
    if (fstat.dev !== lstat.dev || fstat.ino !== lstat.ino || fstat.size !== lstat.size) {
      closeQuietly(fd);
      fd = undefined;
      return { ok: false, code: 'source_changed', error: '视频文件在校验期间发生变化，请重试' };
    }
    const opened: OpenedVideoSourceOk = {
      ok: true,
      fd,
      sourcePath,
      stat: fstat,
      ext,
      stem: path.basename(sourcePath, path.extname(sourcePath))
    };
    fd = undefined;
    return opened;
  } catch (error) {
    closeQuietly(fd);
    if (errorCode(error) === 'ELOOP') {
      return { ok: false, code: 'symlink_rejected', error: '不支持符号链接视频文件' };
    }
    return {
      ok: false,
      code: 'invalid_source',
      error: `无法安全打开视频文件：${errorMessage(error)}`
    };
  }
}

function isSameFileStat(fd: number, initial: fs.BigIntStats): boolean {
  try {
    const current = fs.fstatSync(fd, { bigint: true });
    return (
      current.isFile() &&
      current.dev === initial.dev &&
      current.ino === initial.ino &&
      current.size === initial.size &&
      current.mtimeNs === initial.mtimeNs &&
      current.ctimeNs === initial.ctimeNs
    );
  } catch {
    return false;
  }
}

/**
 * Same identity/size/mtime without ctime: creating our own hardlink changes
 * the inode's ctime, so ctime must only be compared when no link was added.
 */
function isSameFileContentStat(fd: number, initial: fs.BigIntStats): boolean {
  try {
    const current = fs.fstatSync(fd, { bigint: true });
    return (
      current.isFile() &&
      current.dev === initial.dev &&
      current.ino === initial.ino &&
      current.size === initial.size &&
      current.mtimeNs === initial.mtimeNs
    );
  } catch {
    return false;
  }
}

function lstatPathMatchesInode(absPath: string, expected: fs.BigIntStats): boolean {
  try {
    const stat = fs.lstatSync(absPath, { bigint: true });
    return (
      !stat.isSymbolicLink() &&
      stat.isFile() &&
      stat.dev === expected.dev &&
      stat.ino === expected.ino &&
      stat.size === expected.size
    );
  } catch {
    return false;
  }
}

async function hashFdStream(
  fd: number,
  expectedBytes: number
): Promise<{ sha256: string; bytes: number }> {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream('', {
    fd,
    autoClose: false,
    start: 0,
    highWaterMark: STREAM_HIGH_WATER_MARK
  });
  let bytes = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    hash.update(buffer);
    bytes += buffer.length;
    if (bytes > expectedBytes) break;
  }
  return { sha256: hash.digest('hex'), bytes };
}

async function copyFdStreamToFdAndHash(
  sourceFd: number,
  destFd: number,
  expectedBytes: number
): Promise<{ sha256: string; bytes: number }> {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream('', {
    fd: sourceFd,
    autoClose: false,
    start: 0,
    highWaterMark: STREAM_HIGH_WATER_MARK
  });
  let bytes = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    hash.update(buffer);
    bytes += buffer.length;
    if (bytes > expectedBytes) {
      throw new Error('源视频在复制期间增大，已中止托管');
    }
    await writeAll(destFd, buffer);
  }
  return { sha256: hash.digest('hex'), bytes };
}

async function hashExistingRegularFile(
  absPath: string,
  priorLstat?: fs.BigIntStats
): Promise<
  { ok: true; sha256: string; bytes: number; stat: fs.BigIntStats } | { ok: false; reason: string }
> {
  let lstat: fs.BigIntStats;
  try {
    lstat = priorLstat ?? fs.lstatSync(absPath, { bigint: true });
  } catch (error) {
    return { ok: false, reason: errorMessage(error) };
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return { ok: false, reason: '目标不是普通文件' };
  }
  if (lstat.size <= 0n || lstat.size > BigInt(Number.MAX_SAFE_INTEGER)) {
    return { ok: false, reason: '目标文件大小无效' };
  }
  let fd: number | undefined;
  try {
    fd = fs.openSync(absPath, fs.constants.O_RDONLY | NO_FOLLOW | NONBLOCK);
    const fstat = fs.fstatSync(fd, { bigint: true });
    if (
      !fstat.isFile() ||
      fstat.dev !== lstat.dev ||
      fstat.ino !== lstat.ino ||
      fstat.size !== lstat.size
    ) {
      return { ok: false, reason: '目标文件在校验期间发生变化' };
    }
    const hashed = await hashFdStream(fd, Number(fstat.size));
    if (hashed.bytes !== Number(fstat.size)) {
      return { ok: false, reason: '目标文件读取字节数不一致' };
    }
    if (!isSameFileStat(fd, fstat)) {
      return { ok: false, reason: '目标文件在读取期间发生变化' };
    }
    return { ok: true, sha256: hashed.sha256, bytes: hashed.bytes, stat: fstat };
  } catch (error) {
    return { ok: false, reason: errorMessage(error) };
  } finally {
    closeQuietly(fd);
  }
}

async function targetMatchesContent(
  targetPath: string,
  expectedSha256: string,
  expectedBytes: number
): Promise<{ ok: true; stat: fs.BigIntStats } | { ok: false; reason: string }> {
  try {
    const lstat = fs.lstatSync(targetPath, { bigint: true });
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      return { ok: false, reason: 'not-file' };
    }
    if (lstat.size !== BigInt(expectedBytes)) {
      return { ok: false, reason: 'size-mismatch' };
    }
    const hashed = await hashExistingRegularFile(targetPath, lstat);
    if (!hashed.ok) return hashed;
    if (hashed.sha256 !== expectedSha256 || hashed.bytes !== expectedBytes) {
      return { ok: false, reason: 'hash-mismatch' };
    }
    return { ok: true, stat: hashed.stat };
  } catch (error) {
    return { ok: false, reason: errorMessage(error) };
  }
}

function candidateNameFor(stem: string, sha256: string, ext: string, attempt: number): string {
  const hash8 = sha256.slice(0, 8);
  const suffix = attempt === 0 ? '' : `-${attempt + 1}`;
  return `${stem}-${hash8}${suffix}${ext}`;
}

function inspectCandidateEntries(videosDir: string, candidateName: string): CandidateEntries {
  let entries: string[];
  try {
    entries = fs.readdirSync(videosDir);
  } catch {
    return { exactEntry: null, aliasEntry: null };
  }
  const wanted = candidateName.normalize('NFC');
  const wantedLower = wanted.toLowerCase();
  let exactEntry: string | null = null;
  let aliasEntry: string | null = null;
  for (const entry of entries) {
    const normalized = entry.normalize('NFC');
    if (normalized === wanted) {
      exactEntry = entry;
      break;
    }
    if (!aliasEntry && normalized.toLowerCase() === wantedLower) {
      aliasEntry = entry;
    }
  }
  return { exactEntry, aliasEntry };
}

function createTempFileInVideosDir(videosDir: string): { fd: number; tempPath: string } {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const tempPath = path.join(
      videosDir,
      `.studydesk-video-${crypto.randomBytes(16).toString('hex')}.tmp`
    );
    let fd: number | undefined;
    try {
      fd = fs.openSync(
        tempPath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NO_FOLLOW,
        0o644
      );
      try {
        fs.fchmodSync(fd, 0o644);
      } catch {
        // Best effort; umask defaults are still acceptable.
      }
      const created = { fd, tempPath };
      fd = undefined;
      return created;
    } catch (error) {
      closeQuietly(fd);
      if (errorCode(error) === 'EEXIST') continue;
      throw error;
    }
  }
  throw new Error('无法在 Vault 视频目录创建临时文件');
}

async function rollbackNewTarget(targetPath: string, expectedStat: fs.BigIntStats): Promise<void> {
  try {
    const current = fs.lstatSync(targetPath, { bigint: true });
    if (current.isSymbolicLink() || !current.isFile()) return;
    if (current.dev !== expectedStat.dev || current.ino !== expectedStat.ino) return;
    fs.unlinkSync(targetPath);
  } catch {
    // Best effort rollback: never delete a file we cannot prove we created.
  }
}

/**
 * Hosts a local video under `<vaultRoot>/media/videos/<safe-stem>-<sha8>.<ext>`.
 *
 * Security invariants:
 * - source must be a non-empty regular file with a whitelisted video extension
 *   (symlinks/FIFOs/devices rejected; fd opened with O_NOFOLLOW and fstat-checked);
 * - target directory segments are lstat-verified and realpath-contained;
 * - all hashing/copying is streamed (never readFileSync on video bytes);
 * - existing files are never overwritten; matching identical content is reused;
 * - move mode only calls the injected `trashFile` after verified placement and
 *   never silently unlinks the source; failure keeps the source intact.
 */
export async function hostLocalVideoToVault(
  input: HostLocalVideoToVaultInput
): Promise<HostLocalVideoToVaultResult> {
  return withVaultVideoLock(input?.vaultRoot || '', () => hostLocalVideoToVaultLocked(input));
}

export async function hostLocalVideoToVaultLocked(
  input: HostLocalVideoToVaultInput
): Promise<HostLocalVideoToVaultResult> {
  const fail = (code: VaultVideoErrorCode, error: string): HostLocalVideoToVaultResult => ({
    ok: false,
    code,
    error
  });
  if (!input || typeof input !== 'object') {
    return fail('invalid_input', '托管参数无效');
  }
  const mode: LocalVideoHostingMode = input.mode ?? 'move';
  if (mode !== 'move' && mode !== 'copy') {
    return fail('invalid_input', 'mode 必须是 move 或 copy');
  }

  const opened = openVerifiedVideoSource(input.sourcePath);
  if (!opened.ok) return fail(opened.code, opened.error);
  const srcFd = opened.fd;
  let sourceFd: number | undefined = srcFd;
  let tempFd: number | undefined;
  let tempIdentity: fs.BigIntStats | undefined;
  let tempPath: string | undefined;

  try {
    const { sourcePath, stat: srcStat, ext, stem } = opened;
    const srcBytes = Number(srcStat.size);
    const sourceHash = await hashFdStream(srcFd, srcBytes);
    if (
      sourceHash.bytes !== srcBytes ||
      !isSameFileStat(srcFd, srcStat) ||
      !lstatPathMatchesInode(sourcePath, srcStat)
    ) {
      return fail('source_changed', '源视频在读取期间发生变化，已中止托管');
    }
    const sha256 = sourceHash.sha256;
    const bytes = sourceHash.bytes;
    if (
      (input.expectedSha256 && input.expectedSha256 !== sha256) ||
      (input.expectedBytes != null && input.expectedBytes !== bytes)
    ) {
      return fail(
        'source_changed',
        '所选文件与原视频内容不一致，请重新选择原文件或新建本地视频任务'
      );
    }

    let dirs: VaultVideosDirectory;
    try {
      dirs = ensureVaultVideosDirectory(input.vaultRoot, input.relativeDir);
    } catch (error) {
      return fail('invalid_vault', errorMessage(error));
    }
    const { videosDirReal, videosDirStat } = dirs;
    const assertDirectories = (): void => assertVaultVideosDirectoryUnchanged(dirs);

    let sourceReal = '';
    try {
      sourceReal = fs.realpathSync(sourcePath);
    } catch {
      sourceReal = '';
    }
    const videosRoot = path.join(dirs.realRoot, 'media', 'videos');
    if (sourceReal && isStrictlyInside(videosRoot, sourceReal)) {
      const relFromVideos = path
        .relative(normalizedPath(videosRoot), normalizedPath(sourceReal))
        .split(path.sep)
        .join('/');
      const relPath = `${VAULT_VIDEO_DIR}/${relFromVideos}`;
      return {
        ok: true,
        absPath: sourceReal,
        relPath,
        displayName: path.basename(sourceReal),
        sha256,
        bytes,
        reused: true,
        mode,
        sourceTrashed: false
      };
    }

    if (mode === 'move' && typeof input.trashFile !== 'function') {
      return fail(
        'trash_unavailable',
        `未配置系统${desktopSystemLabels(process.platform).trash}能力，无法安全移动原视频；请改用复制模式或配置 trashFile`
      );
    }

    const vaultSuccess = (
      targetPath: string,
      reused: boolean,
      sourceTrashed: boolean
    ): HostLocalVideoToVaultResult => ({
      ok: true,
      absPath: targetPath,
      relPath: path.relative(dirs.realRoot, targetPath).split(path.sep).join('/'),
      displayName: path.basename(targetPath),
      sha256,
      bytes,
      reused,
      mode,
      sourceTrashed
    });

    const reuseExisting = async (
      targetPath: string,
      targetStat: fs.BigIntStats
    ): Promise<HostLocalVideoToVaultResult> => {
      if (mode === 'copy') return vaultSuccess(targetPath, true, false);
      if (targetStat.dev === srcStat.dev && targetStat.ino === srcStat.ino) {
        try {
          assertDirectories();
          assertTargetOwnedInVideosDir(dirs, targetPath, targetStat);
        } catch (error) {
          return fail('target_changed', errorMessage(error));
        }
        return vaultSuccess(targetPath, true, false);
      }
      if (!lstatPathMatchesInode(sourcePath, srcStat)) {
        return fail('source_changed', `源视频路径已被替换或移动，已中止移入${desktopSystemLabels(process.platform).trash}`);
      }
      try {
        assertDirectories();
        assertTargetOwnedInVideosDir(dirs, targetPath, targetStat);
        await input.trashFile!(sourcePath);
      } catch (error) {
        return fail('trash_failed', `移入系统${desktopSystemLabels(process.platform).trash}失败，原文件已保留：${errorMessage(error)}`);
      }
      return vaultSuccess(targetPath, true, true);
    };

    const finishPublished = async (
      targetPath: string,
      targetStat: fs.BigIntStats
    ): Promise<HostLocalVideoToVaultResult> => {
      if (mode === 'copy') return vaultSuccess(targetPath, false, false);
      if (!lstatPathMatchesInode(sourcePath, srcStat)) {
        await rollbackNewTarget(targetPath, targetStat);
        return fail('source_changed', '源视频路径已被替换或移动，已撤销新写入的 Vault 副本');
      }
      try {
        assertDirectories();
        assertTargetOwnedInVideosDir(dirs, targetPath, targetStat);
        await input.trashFile!(sourcePath);
      } catch (error) {
        await rollbackNewTarget(targetPath, targetStat);
        return fail(
          'trash_failed',
          `移入系统${desktopSystemLabels(process.platform).trash}失败，已撤销新副本并保留原文件：${errorMessage(error)}`
        );
      }
      return vaultSuccess(targetPath, false, true);
    };

    // Reuse verified content anywhere under media/videos, without following links.
    const pendingDirectories = [''];
    while (pendingDirectories.length) {
      const relative = pendingDirectories.pop()!;
      let candidateDirs: VaultVideosDirectory;
      try { candidateDirs = ensureVaultVideosDirectory(input.vaultRoot, relative || null); } catch { continue; }
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(candidateDirs.videosDirReal, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          pendingDirectories.push(relative ? `${relative}/${entry.name}` : entry.name);
        } else if (entry.isFile() && candidateDirs.videosDirReal !== videosDirReal && isAllowedVideoExtension(entry.name)) {
          const candidate = path.join(candidateDirs.videosDirReal, entry.name);
          const match = await targetMatchesContent(candidate, sha256, bytes);
          if (match.ok) {
            try { assertTargetOwnedInVideosDir(candidateDirs, candidate, match.stat); } catch { continue; }
            dirs = candidateDirs;
            return await reuseExisting(candidate, match.stat);
          }
        }
      }
    }

    const safeStem = sanitizeVaultVideoStem(stem);

    // Same-device move: atomic no-replace hardlink + inode verification, then
    // trash the source. Filesystems without hardlink support fall back to the
    // streamed copy + verify + trash channel below.
    if (mode === 'move' && srcStat.dev === videosDirStat.dev) {
      let fallbackToStream = false;
      for (let attempt = 0; attempt < MAX_VIDEO_FILENAME_ATTEMPTS; attempt += 1) {
        const name = candidateNameFor(safeStem, sha256, ext, attempt);
        const state = inspectCandidateEntries(videosDirReal, name);
        if (state.exactEntry) {
          const targetPath = path.join(videosDirReal, state.exactEntry);
          const match = await targetMatchesContent(targetPath, sha256, bytes);
          if (match.ok) return await reuseExisting(targetPath, match.stat);
          continue;
        }
        if (state.aliasEntry) continue;

        const targetPath = path.join(videosDirReal, name);
        if (!lstatPathMatchesInode(sourcePath, srcStat)) {
          return fail('source_changed', '源视频路径在校验期间发生变化，已中止托管');
        }
        try {
          await linkWithTransientRetry(sourcePath, targetPath, srcStat, assertDirectories);
        } catch (error) {
          const code = errorCode(error);
          if (code === 'EEXIST') {
            const after = inspectCandidateEntries(videosDirReal, name);
            if (after.exactEntry) {
              const afterPath = path.join(videosDirReal, after.exactEntry);
              const match = await targetMatchesContent(afterPath, sha256, bytes);
              if (match.ok) return await reuseExisting(afterPath, match.stat);
            }
            continue;
          }
          if (code && HARDLINK_FALLBACK_CODES.has(code)) {
            fallbackToStream = true;
            break;
          }
          return fail('io_error', `创建 Vault 视频硬链接失败：${errorMessage(error)}`);
        }

        let targetStat: fs.BigIntStats;
        try {
          targetStat = fs.lstatSync(targetPath, { bigint: true });
        } catch (error) {
          await rollbackNewTarget(targetPath, srcStat);
          return fail('target_changed', `核验 Vault 视频落位失败：${errorMessage(error)}`);
        }
        if (
          targetStat.isSymbolicLink() ||
          !targetStat.isFile() ||
          targetStat.dev !== srcStat.dev ||
          targetStat.ino !== srcStat.ino ||
          targetStat.size !== srcStat.size
        ) {
          await rollbackNewTarget(targetPath, srcStat);
          return fail('target_changed', 'Vault 视频落位 inode 核验失败，已撤销新链接');
        }
        if (!isSameFileContentStat(srcFd, srcStat)) {
          await rollbackNewTarget(targetPath, srcStat);
          return fail('source_changed', '源视频在落位期间发生变化，已撤销新链接');
        }
        return await finishPublished(targetPath, targetStat);
      }
      if (!fallbackToStream) {
        return fail('name_conflict', '无法分配不冲突的 Vault 视频文件名（已尝试 128 个）');
      }
    }

    // Streaming channel: copy mode, cross-device move, or hardlink fallback.
    const createdTemp = createTempFileInVideosDir(videosDirReal);
    tempFd = createdTemp.fd;
    const srcTempPath = createdTemp.tempPath;
    tempPath = srcTempPath;
    tempIdentity = fs.fstatSync(createdTemp.fd, { bigint: true });

    const copied = await copyFdStreamToFdAndHash(srcFd, createdTemp.fd, bytes);
    if (copied.bytes !== bytes || copied.sha256 !== sha256) {
      return fail('source_changed', '源视频在复制期间发生变化，已中止托管');
    }
    if (!isSameFileStat(srcFd, srcStat)) {
      return fail('source_changed', '源视频在复制期间发生变化，已中止托管');
    }
    const tempStat = fs.fstatSync(createdTemp.fd, { bigint: true });
    if (!tempStat.isFile() || tempStat.size !== BigInt(bytes)) {
      return fail('io_error', 'Vault 视频临时文件校验失败');
    }
    fs.fsyncSync(createdTemp.fd);
    closeQuietly(createdTemp.fd);
    tempFd = undefined;

    for (let attempt = 0; attempt < MAX_VIDEO_FILENAME_ATTEMPTS; attempt += 1) {
      const name = candidateNameFor(safeStem, sha256, ext, attempt);
      const state = inspectCandidateEntries(videosDirReal, name);
      if (state.exactEntry) {
        const targetPath = path.join(videosDirReal, state.exactEntry);
        const match = await targetMatchesContent(targetPath, sha256, bytes);
        if (match.ok) return await reuseExisting(targetPath, match.stat);
        continue;
      }
      if (state.aliasEntry) continue;

      const targetPath = path.join(videosDirReal, name);
      try {
        await linkWithTransientRetry(srcTempPath, targetPath, tempStat, assertDirectories);
      } catch (error) {
        const code = errorCode(error);
        if (code === 'EEXIST') {
          const after = inspectCandidateEntries(videosDirReal, name);
          if (after.exactEntry) {
            const afterPath = path.join(videosDirReal, after.exactEntry);
            const match = await targetMatchesContent(afterPath, sha256, bytes);
            if (match.ok) return await reuseExisting(afterPath, match.stat);
          }
          continue;
        }
        if (code && HARDLINK_FALLBACK_CODES.has(code)) {
          return fail('io_error', '当前卷不支持原子不覆盖落位，已保留原视频');
        }
        return fail('io_error', `发布 Vault 视频失败：${errorMessage(error)}`);
      }

      let targetStat: fs.BigIntStats;
      try {
        targetStat = fs.lstatSync(targetPath, { bigint: true });
      } catch (error) {
        await rollbackNewTarget(targetPath, tempStat);
        return fail('target_changed', `核验 Vault 视频落位失败：${errorMessage(error)}`);
      }
      if (
        targetStat.isSymbolicLink() ||
        !targetStat.isFile() ||
        targetStat.dev !== tempStat.dev ||
        targetStat.ino !== tempStat.ino ||
        targetStat.size !== BigInt(bytes)
      ) {
        await rollbackNewTarget(targetPath, tempStat);
        return fail('target_changed', 'Vault 视频落位 inode 核验失败，已撤销新文件');
      }
      return await finishPublished(targetPath, targetStat);
    }
    return fail('name_conflict', '无法分配不冲突的 Vault 视频文件名（已尝试 128 个）');
  } catch (error) {
    return fail('io_error', `托管视频失败：${errorMessage(error)}`);
  } finally {
    closeQuietly(tempFd);
    closeQuietly(sourceFd);
    await unlinkQuietly(tempPath, tempIdentity);
    sourceFd = undefined;
    tempFd = undefined;
    tempPath = undefined;
  }
}

/**
 * Resolves `<vaultRoot>/media/videos/...` for read-only lookups. Rejects NUL,
 * traversal, non-`media/videos/` prefixes, non-video extensions and symlinks in
 * any segment; returns the realpath-verified absolute path and `exists` state.
 */
export function resolveVaultHostedVideoPath(
  vaultRoot: string,
  relPath: string
): ResolveVaultHostedVideoPathResult {
  const fail = (error: string): ResolveVaultHostedVideoPathResult => ({
    ok: false,
    absPath: null,
    relPath: '',
    displayName: null,
    exists: false,
    error
  });

  try {
    if (typeof vaultRoot !== 'string' || !vaultRoot.trim()) return fail('Vault 根目录无效');
    if (typeof relPath !== 'string' || !relPath) return fail('视频相对路径不能为空');
    if (relPath.includes('\0') || hasControlCharacters(relPath)) {
      return fail('视频相对路径包含控制字符');
    }
    if (relPath.includes('\\') || relPath.startsWith('/') || path.isAbsolute(relPath)) {
      return fail('视频相对路径必须是 Vault 内 POSIX 相对路径');
    }
    if (relPath.trim() !== relPath) return fail('视频相对路径不能包含首尾空白');
    const parts = relPath.split('/');
    if (parts.length < 3 || parts.some((part) => !part || part === '.' || part === '..')) {
      return fail('视频相对路径包含非法片段');
    }
    if (parts[0] !== 'media' || parts[1] !== 'videos') {
      return fail('视频必须位于 media/videos/ 目录下');
    }
    const filename = parts[parts.length - 1]!;
    if (!VIDEO_EXTENSIONS.has(path.extname(filename).toLowerCase())) {
      return fail('不支持的视频格式');
    }

    let realRoot: string;
    try {
      realRoot = resolveVaultRootReal(vaultRoot);
    } catch (error) {
      return fail(errorMessage(error));
    }

    let current = realRoot;
    for (let index = 0; index < 2; index += 1) {
      const segment = parts[index]!;
      current = path.join(current, segment);
      let lstat: fs.BigIntStats;
      try {
        lstat = fs.lstatSync(current, { bigint: true });
      } catch (error) {
        if (errorCode(error) === 'ENOENT') {
          return {
            ok: true,
            absPath: path.join(realRoot, ...parts),
            relPath: parts.join('/'),
            displayName: filename,
            exists: false
          };
        }
        throw error;
      }
      if (lstat.isSymbolicLink()) return fail(`Vault 目录不能是符号链接：${segment}`);
      if (!lstat.isDirectory()) return fail(`Vault 路径不是目录：${segment}`);
      const real = fs.realpathSync(current);
      if (!isStrictlyInside(realRoot, real)) return fail('Vault 媒体目录逃逸到 Vault 外');
      const after = fs.lstatSync(current, { bigint: true });
      if (
        after.isSymbolicLink() ||
        !after.isDirectory() ||
        after.dev !== lstat.dev ||
        after.ino !== lstat.ino
      ) {
        return fail('Vault 媒体目录在校验期间发生变化');
      }
    }

    const videosDirReal = fs.realpathSync(current);
    const remaining = parts.slice(2);
    let leafPath = current;
    for (let index = 0; index < remaining.length; index += 1) {
      const segment = remaining[index]!;
      leafPath = path.join(leafPath, segment);
      const isLeaf = index === remaining.length - 1;
      let lstat: fs.BigIntStats;
      try {
        lstat = fs.lstatSync(leafPath, { bigint: true });
      } catch (error) {
        if (errorCode(error) === 'ENOENT') {
          return {
            ok: true,
            absPath: path.join(realRoot, ...parts),
            relPath: parts.join('/'),
            displayName: filename,
            exists: false
          };
        }
        throw error;
      }
      if (lstat.isSymbolicLink()) return fail('Vault 视频路径不能包含符号链接');
      if (!isLeaf) {
        if (!lstat.isDirectory()) return fail('Vault 视频子路径不是目录');
        const realDir = fs.realpathSync(leafPath);
        if (!isStrictlyInside(videosDirReal, realDir)) {
          return fail('Vault 视频子路径逃逸到 media/videos 外');
        }
        const after = fs.lstatSync(leafPath, { bigint: true });
        if (
          after.isSymbolicLink() ||
          !after.isDirectory() ||
          after.dev !== lstat.dev ||
          after.ino !== lstat.ino
        ) {
          return fail('Vault 视频子路径在校验期间发生变化');
        }
        continue;
      }
      if (!lstat.isFile()) return fail('托管的视频不是普通文件');
      if (lstat.size <= 0n) return fail('托管的视频文件为空');
      const realFile = fs.realpathSync(leafPath);
      if (!isStrictlyInside(videosDirReal, realFile)) {
        return fail('托管的视频逃逸到 media/videos 外');
      }
      const after = fs.lstatSync(leafPath, { bigint: true });
      if (
        after.isSymbolicLink() ||
        !after.isFile() ||
        after.dev !== lstat.dev ||
        after.ino !== lstat.ino ||
        after.size !== lstat.size
      ) {
        return fail('托管视频在校验期间发生变化');
      }
      return {
        ok: true,
        absPath: realFile,
        relPath: parts.join('/'),
        displayName: path.basename(realFile),
        exists: true
      };
    }
    return fail('托管的视频路径无效');
  } catch (error) {
    return fail(errorMessage(error));
  }
}

function isMediaVideosIgnored(content: string): boolean {
  let ignored = false;
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('!')) ignored = false;
    else if (/^\/?media\/videos\/$/.test(line)) ignored = true;
  }
  return ignored;
}

/**
 * Ensures `<vaultRoot>/.gitignore` ignores `media/videos/`. Existing content is
 * never overwritten: the rule block is appended atomically with O_APPEND, and a
 * symlinked/non-regular `.gitignore` is rejected.
 */
export function ensureVaultMediaGitignore(vaultRoot: string): EnsureVaultMediaGitignoreResult {
  const realRoot = resolveVaultRootReal(vaultRoot);
  const gitignorePath = path.join(realRoot, '.gitignore');
  const comment = '# StudyDesk: keep large hosted videos out of sync tools';
  const rule = 'media/videos/';

  for (let attempt = 0; attempt < 4; attempt += 1) {
    let lstat: fs.BigIntStats | null = null;
    try {
      lstat = fs.lstatSync(gitignorePath, { bigint: true });
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }

    if (!lstat) {
      let fd: number | undefined;
      try {
        fd = fs.openSync(
          gitignorePath,
          fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NO_FOLLOW,
          0o644
        );
        try {
          fs.fchmodSync(fd, 0o644);
        } catch {
          // best effort
        }
        writeAllSync(fd, Buffer.from(`${comment}\n${rule}\n`, 'utf8'));
        fs.fsyncSync(fd);
        return { updated: true, alreadyIgnored: false };
      } catch (error) {
        if (errorCode(error) === 'EEXIST') continue;
        throw error;
      } finally {
        closeQuietly(fd);
      }
    }

    if (lstat.isSymbolicLink()) {
      throw new Error('Vault .gitignore 不能是符号链接');
    }
    if (!lstat.isFile()) {
      throw new Error('Vault .gitignore 不是普通文件');
    }

    let existing = '';
    let readFd: number | undefined;
    try {
      readFd = fs.openSync(gitignorePath, fs.constants.O_RDONLY | NO_FOLLOW | NONBLOCK);
      const fstat = fs.fstatSync(readFd, { bigint: true });
      if (!fstat.isFile() || fstat.dev !== lstat.dev || fstat.ino !== lstat.ino) {
        throw new Error('Vault .gitignore 在校验期间发生变化');
      }
      if (fstat.size > BigInt(MAX_GITIGNORE_BYTES)) {
        throw new Error('Vault .gitignore 文件过大，已拒绝修改');
      }
      const buffer = Buffer.alloc(Number(fstat.size));
      let offset = 0;
      while (offset < buffer.length) {
        const read = fs.readSync(readFd, buffer, offset, buffer.length - offset, null);
        if (read <= 0) break;
        offset += read;
      }
      existing = buffer.subarray(0, offset).toString('utf8');
      if (!isSameFileStat(readFd, fstat)) {
        throw new Error('Vault .gitignore 在读取期间发生变化');
      }
    } finally {
      closeQuietly(readFd);
    }

    if (isMediaVideosIgnored(existing)) {
      return { updated: false, alreadyIgnored: true };
    }

    let appendFd: number | undefined;
    try {
      appendFd = fs.openSync(
        gitignorePath,
        fs.constants.O_WRONLY | fs.constants.O_APPEND | NO_FOLLOW
      );
      const fstat = fs.fstatSync(appendFd, { bigint: true });
      if (!fstat.isFile() || fstat.dev !== lstat.dev || fstat.ino !== lstat.ino) {
        throw new Error('Vault .gitignore 在校验期间发生变化');
      }
      const prefix = existing.length === 0 ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
      writeAllSync(appendFd, Buffer.from(`${prefix}${comment}\n${rule}\n`, 'utf8'));
      fs.fsyncSync(appendFd);
      return { updated: true, alreadyIgnored: false };
    } finally {
      closeQuietly(appendFd);
    }
  }
  throw new Error('无法安全创建或更新 Vault .gitignore');
}

/** Public streaming hash helper for already-resolved regular video files. */
export async function computeVideoFileSha256(
  absPath: string
): Promise<ComputeVideoFileSha256Result> {
  if (
    typeof absPath !== 'string' ||
    !absPath ||
    absPath.includes('\0') ||
    hasControlCharacters(absPath)
  ) {
    return { ok: false, error: '视频文件路径无效' };
  }
  if (!path.isAbsolute(absPath)) {
    return { ok: false, error: '视频文件路径必须是绝对路径' };
  }
  const hashed = await hashExistingRegularFile(absPath);
  if (!hashed.ok) return { ok: false, error: hashed.reason };
  return { ok: true, sha256: hashed.sha256, bytes: hashed.bytes };
}

/**
 * Re-resolves a hosted Vault video and verifies its streamed SHA-256/byte size
 * against stored metadata before an explicit destructive action is allowed.
 */
export async function verifyVaultHostedVideoSha256(
  vaultRoot: string,
  relPath: string,
  expectedSha256: string,
  expectedBytes?: number | null
): Promise<VerifyVaultHostedVideoResult> {
  if (typeof expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(expectedSha256)) {
    return { ok: false, error: '缺少有效的视频 SHA-256 记录，无法校验文件完整性' };
  }
  const resolved = resolveVaultHostedVideoPath(vaultRoot, relPath);
  if (!resolved.ok) return { ok: false, error: resolved.error };
  if (!resolved.exists) {
    return { ok: false, error: '托管视频文件不存在', absPath: resolved.absPath };
  }
  const actual = await computeVideoFileSha256(resolved.absPath);
  if (!actual.ok) return { ok: false, error: actual.error, absPath: resolved.absPath };
  if (actual.sha256.toLowerCase() !== expectedSha256.toLowerCase()) {
    return { ok: false, error: '托管视频内容已变化（SHA-256 不一致）', absPath: resolved.absPath };
  }
  if (
    typeof expectedBytes === 'number' &&
    Number.isFinite(expectedBytes) &&
    expectedBytes >= 0 &&
    actual.bytes !== Math.floor(expectedBytes)
  ) {
    return { ok: false, error: '托管视频大小与记录不一致', absPath: resolved.absPath };
  }
  return { ok: true, absPath: resolved.absPath, sha256: actual.sha256, bytes: actual.bytes };
}
