import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const READ_CHUNK_BYTES = 256 * 1024;

export const MAX_PDF_PPT_SOURCE_BYTES = 512 * 1024 * 1024;
export const MAX_PDF_PPT_TEXT_CACHE_BYTES = 16 * 1024 * 1024;

export interface BoundedFileReadLimits {
  maxBytes: number;
  allowEmpty?: boolean;
}

export type BoundedFileReadFailureReason =
  'invalid-limit' | 'not-regular-file' | 'empty' | 'too-large' | 'changed' | 'io-error';

export class BoundedFileReadError extends Error {
  constructor(
    readonly reason: BoundedFileReadFailureReason,
    message: string
  ) {
    super(message);
    this.name = 'BoundedFileReadError';
  }
}

function sameOpenFileIdentity(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function assertBoundedRegularStat(stat: fs.BigIntStats, limits: BoundedFileReadLimits): void {
  if (!stat.isFile()) {
    throw new BoundedFileReadError('not-regular-file', '目标不是普通文件');
  }
  if (!limits.allowEmpty && stat.size === 0n) {
    throw new BoundedFileReadError('empty', '文件为空');
  }
  if (stat.size > BigInt(limits.maxBytes)) {
    throw new BoundedFileReadError('too-large', `文件大小超过 ${limits.maxBytes} 字节上限`);
  }
  if (stat.size > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new BoundedFileReadError('too-large', '文件大小超出可安全读取范围');
  }
}

/**
 * Opens a regular file with O_NOFOLLOW | O_NONBLOCK, validates the descriptor
 * rather than a pathname pre-stat, runs a bounded operation, then proves the
 * opened inode did not change or grow while it was being used.
 */
export function withBoundedRegularFileSync<T>(
  filePath: string,
  limits: BoundedFileReadLimits,
  use: (fd: number, stat: fs.BigIntStats) => T
): T {
  const maxBytes = Number(limits?.maxBytes);
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new BoundedFileReadError('invalid-limit', '读取上限无效');
  }
  const normalizedLimits: BoundedFileReadLimits = {
    maxBytes: Math.floor(maxBytes),
    allowEmpty: limits.allowEmpty === true
  };
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | NOFOLLOW | NONBLOCK);
    const opened = fs.fstatSync(fd, { bigint: true });
    assertBoundedRegularStat(opened, normalizedLimits);
    const value = use(fd, opened);
    const after = fs.fstatSync(fd, { bigint: true });
    if (!sameOpenFileIdentity(opened, after)) {
      throw new BoundedFileReadError('changed', '文件读取期间发生变化');
    }
    return value;
  } catch (error) {
    if (error instanceof BoundedFileReadError) throw error;
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP') {
      throw new BoundedFileReadError('not-regular-file', '拒绝读取符号链接');
    }
    if (code === 'EISDIR' || code === 'ENOTDIR') {
      throw new BoundedFileReadError('not-regular-file', '目标不是普通文件');
    }
    throw new BoundedFileReadError(
      'io-error',
      error instanceof Error ? error.message : String(error)
    );
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // best-effort close
      }
    }
  }
}

/**
 * Streams a bounded regular file through SHA-256 without loading the whole
 * file into memory. The digest is returned only when the opened inode remains
 * unchanged from the first read through the final read.
 */
export function hashBoundedFileSync(
  filePath: string,
  limits: BoundedFileReadLimits
): { fingerprint: string; size: number } {
  return withBoundedRegularFileSync(filePath, limits, (fd, opened) => {
    const expected = Number(opened.size);
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(1, expected)));
    let offset = 0;
    while (offset < expected) {
      const toRead = Math.min(buffer.length, expected - offset);
      const count = fs.readSync(fd, buffer, 0, toRead, offset);
      if (count <= 0) {
        throw new BoundedFileReadError('changed', '文件读取过程中提前结束');
      }
      hash.update(buffer.subarray(0, count));
      offset += count;
    }
    return { fingerprint: hash.digest('hex'), size: expected };
  });
}

/**
 * Reads an entire bounded regular file from one verified descriptor and
 * computes its content SHA-256 in the same pass.
 */
export function readBoundedFileSync(
  filePath: string,
  limits: BoundedFileReadLimits
): { data: Buffer; fingerprint: string; size: number } {
  return withBoundedRegularFileSync(filePath, limits, (fd, opened) => {
    const expected = Number(opened.size);
    const data = Buffer.allocUnsafe(expected);
    const hash = crypto.createHash('sha256');
    let offset = 0;
    while (offset < expected) {
      const toRead = Math.min(READ_CHUNK_BYTES, expected - offset);
      const count = fs.readSync(fd, data, offset, toRead, offset);
      if (count <= 0) {
        throw new BoundedFileReadError('changed', '文件读取过程中提前结束');
      }
      hash.update(data.subarray(offset, offset + count));
      offset += count;
    }
    return { data, fingerprint: hash.digest('hex'), size: expected };
  });
}

export interface PrivateBoundedSnapshot {
  filePath: string;
  /** Original source path for the stat-stability check. */
  sourcePath: string;
  sourceStat: fs.BigIntStats;
  fingerprint: string;
  size: number;
  cleanup(): void;
}

/**
 * Audit #07 P0-02: freeze one bounded read of a source PDF into a private
 * temporary copy, verify the copy's own SHA-256 in a second pass, and hand
 * only that immutable path to render/text/region subprocesses. A caller must
 * call `cleanup()` in a finally block.
 */
export function createPrivateBoundedSnapshotSync(
  sourcePath: string,
  limits: BoundedFileReadLimits
): PrivateBoundedSnapshot {
  const maxBytes = Number(limits?.maxBytes);
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new BoundedFileReadError('invalid-limit', '读取上限无效');
  }
  const normalizedLimits: BoundedFileReadLimits = {
    maxBytes: Math.floor(maxBytes),
    allowEmpty: limits.allowEmpty === true
  };
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-pdf-snapshot-'));
  const snapshotPath = path.join(tempDir, 'snapshot.pdf');
  let tempFd: number | null = null;
  let sourceStat: fs.BigIntStats | null = null;
  try {
    const copied = withBoundedRegularFileSync(sourcePath, normalizedLimits, (sourceFd, opened) => {
      sourceStat = opened;
      const expected = Number(opened.size);
      const hash = crypto.createHash('sha256');
      const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(1, expected)));
      const fd = fs.openSync(snapshotPath, 'wx', 0o600);
      tempFd = fd;
      let offset = 0;
      while (offset < expected) {
        const toRead = Math.min(buffer.length, expected - offset);
        const count = fs.readSync(sourceFd, buffer, 0, toRead, offset);
        if (count <= 0) {
          throw new BoundedFileReadError('changed', '文件读取过程中提前结束');
        }
        hash.update(buffer.subarray(0, count));
        let written = 0;
        while (written < count) {
          const wrote = fs.writeSync(fd, buffer, written, count - written);
          if (wrote <= 0) throw new BoundedFileReadError('io-error', '写入私有快照失败');
          written += wrote;
        }
        offset += count;
      }
      return { fingerprint: hash.digest('hex'), size: expected };
    });
    if (tempFd !== null) {
      fs.fsyncSync(tempFd);
      fs.closeSync(tempFd);
      tempFd = null;
    }
    const verified = hashBoundedFileSync(snapshotPath, normalizedLimits);
    if (verified.fingerprint !== copied.fingerprint || verified.size !== copied.size) {
      throw new BoundedFileReadError('changed', '私有快照摘要校验失败');
    }
    return {
      filePath: snapshotPath,
      sourcePath,
      sourceStat: sourceStat ?? fs.statSync(sourcePath, { bigint: true }),
      fingerprint: copied.fingerprint,
      size: copied.size,
      cleanup: () => {
        try {
          fs.rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // best-effort temp cleanup
        }
      }
    };
  } catch (error) {
    if (tempFd !== null) {
      try {
        fs.closeSync(tempFd);
      } catch {
        // best-effort close
      }
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // best-effort temp cleanup
    }
    if (error instanceof BoundedFileReadError) throw error;
    throw new BoundedFileReadError(
      'io-error',
      error instanceof Error ? error.message : String(error)
    );
  }
}
