import fs from 'node:fs';
import path from 'node:path';
import { isPathInsideRootCaseExact } from '../../shared/winPathCompat';

/**
 * Audit #03 P1-04: one bounded regular-file reader shared by every asset
 * entry point. It removes the "stat first, re-read by path later" TOCTOU and
 * the FIFO/device blocking risk:
 *
 *   1. lstat every path segment, rejecting symlinks and non-directories while
 *      also verifying the realpath stays inside the allowed root;
 *   2. open the leaf with `O_NOFOLLOW | O_NONBLOCK` where supported, so a
 *      swapped FIFO cannot block the main process even for an instant;
 *   3. fstat the descriptor, require a regular file within the byte budget,
 *      and compare dev/ino against the pre-open lstat;
 *   4. read exactly the bounded length from that same descriptor and close it
 *      in `finally`.
 */
export interface SafeReadLimits {
  /** Maximum number of bytes accepted; must be a positive integer. */
  maxBytes: number;
  /** Minimum number of bytes; defaults to 1 (empty files rejected). */
  minBytes?: number;
}

export type SafeFileReadFailure =
  | 'invalid-path'
  | 'not-found'
  | 'not-regular-file'
  | 'too-large'
  | 'empty'
  | 'changed'
  | 'io-error';

export type SafeFileReadResult =
  | {
      ok: true;
      data: Buffer;
      realPath: string;
      stat: fs.BigIntStats;
    }
  | { ok: false; reason: SafeFileReadFailure; error?: string };

export interface SafeFileReadOptions extends SafeReadLimits {
  /** Root that the resolved real path must stay strictly inside. */
  root?: string;
  /** Canonical root already pinned by a caller (e.g. vault asset protocol). */
  canonicalRoot?: string;
  /** When true, the root itself is allowed (defaults to false). */
  allowRoot?: boolean;
  /** Explicitly allow a zero-byte regular file (e.g. empty Markdown notes). */
  allowEmpty?: boolean;
  /** Optional extra segment predicate (e.g. hidden segments). */
  segmentFilter?: (segment: string) => boolean;
}

const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

function isInsideRoot(root: string, target: string, allowRoot: boolean): boolean {
  if (process.platform === 'win32') {
    if (target === root) return allowRoot;
    return isPathInsideRootCaseExact(root, target, 'win32');
  }
  if (target === root) return allowRoot;
  const relative = path.relative(root, target);
  return (
    Boolean(relative) &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function failure(reason: SafeFileReadFailure, error?: unknown): SafeFileReadResult {
  return {
    ok: false,
    reason,
    ...(error === undefined
      ? {}
      : { error: error instanceof Error ? error.message : String(error) })
  };
}

/**
 * Walks `relativePath` from `rootAbs` verifying every existing segment is a
 * genuine directory (and not a symlink), then returns the leaf's absolute
 * lexical path. Missing leaves are tolerated (a create target), missing
 * parent segments fail closed.
 */
export function secureLexicalPath(
  rootAbs: string,
  relativePath: string
): { ok: true; target: string } | { ok: false; reason: SafeFileReadFailure } {
  if (
    typeof relativePath !== 'string' ||
    !relativePath ||
    relativePath.includes('\\') ||
    relativePath.includes('\0') ||
    path.isAbsolute(relativePath) ||
    /^[a-z]:/i.test(relativePath)
  ) {
    return { ok: false, reason: 'invalid-path' };
  }
  const segments = relativePath.split('/');
  if (segments.some((part) => !part || part === '.' || part === '..')) {
    return { ok: false, reason: 'invalid-path' };
  }
  let current = rootAbs;
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index]!);
    const last = index === segments.length - 1;
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' && last) return { ok: true, target: current };
      return {
        ok: false,
        reason: code === 'ENOENT' || code === 'ENOTDIR' ? 'not-found' : 'io-error'
      };
    }
    if (stat.isSymbolicLink()) return { ok: false, reason: 'invalid-path' };
    if (!last && !stat.isDirectory()) return { ok: false, reason: 'invalid-path' };
  }
  return { ok: true, target: current };
}

/**
 * Reads one regular file with bounded size, symlink rejection and descriptor
 * identity verification. Never throws; all failures are typed.
 */
export function readSafeRegularFile(
  absPath: string,
  options: SafeFileReadOptions
): SafeFileReadResult {
  const maxBytes = Number(options?.maxBytes);
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return failure('invalid-path');
  const allowEmpty = options?.allowEmpty === true;
  const minBytes =
    options?.minBytes === undefined
      ? allowEmpty
        ? 0
        : 1
      : Number.isFinite(options.minBytes) && options.minBytes >= 0
        ? Math.floor(options.minBytes)
        : 1;
  if (typeof absPath !== 'string' || !absPath || absPath.includes('\0')) {
    return failure('invalid-path');
  }
  const leaf = path.basename(absPath);
  if (!leaf || leaf === '.' || leaf === '..') return failure('invalid-path');

  let fd: number | null = null;
  try {
    const rootPath = options.root;
    let rootReal: string | null = null;
    let rootIdentity: fs.BigIntStats | null = null;
    if (rootPath) {
      try {
        rootReal = fs.realpathSync(rootPath);
        if (options.canonicalRoot) {
          const pinned = path.resolve(options.canonicalRoot);
          if (path.resolve(rootReal) !== pinned) return failure('invalid-path');
          rootReal = pinned;
        }
        rootIdentity = fs.lstatSync(rootReal, { bigint: true });
        if (!rootIdentity.isDirectory() || rootIdentity.isSymbolicLink()) {
          return failure('invalid-path');
        }
      } catch {
        return failure('invalid-path');
      }
    }

    // 1. Pre-open leaf check: reject symlinks and non-regular files before open.
    let before: fs.BigIntStats;
    try {
      before = fs.lstatSync(absPath, { bigint: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return failure(code === 'ENOENT' || code === 'ENOTDIR' ? 'not-found' : 'io-error', error);
    }
    if (before.isSymbolicLink()) return failure('invalid-path');
    if (!before.isFile()) return failure('not-regular-file');
    if (before.size <= 0n && !allowEmpty) return failure('empty');
    if (before.size > BigInt(maxBytes)) return failure('too-large');

    // 2. Containment: the resolved parent/leaf must stay inside the root.
    let realPath: string;
    try {
      realPath = fs.realpathSync(absPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return failure(code === 'ENOENT' ? 'not-found' : 'io-error', error);
    }
    if (rootReal) {
      if (!isInsideRoot(rootReal, realPath, options.allowRoot === true)) {
        return failure('invalid-path');
      }
    }

    // 3. O_NOFOLLOW (and O_NONBLOCK where available) so a swapped FIFO cannot
    //    block the main thread between the lstat and the open.
    fd = fs.openSync(realPath, fs.constants.O_RDONLY | NOFOLLOW | NONBLOCK);
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile()) return failure('not-regular-file');
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) {
      return failure('changed');
    }
    if (opened.size <= 0n && !allowEmpty) return failure('empty');
    if (opened.size > BigInt(maxBytes)) return failure('too-large');
    if (opened.size < BigInt(minBytes)) return failure('empty');

    // 4. Carry the canonical root through the open: prove the root directory
    //    and the resolved path still identify the same inodes after open.
    if (rootReal) {
      try {
        const rootAfter = rootPath ? fs.realpathSync(rootPath) : rootReal;
        const normalizePath = (value: string): string =>
          process.platform === 'win32' ? path.win32.normalize(value) : path.resolve(value);
        if (normalizePath(rootAfter) !== normalizePath(rootReal)) {
          return failure('changed');
        }
        const rootStatAfter = fs.lstatSync(rootReal, { bigint: true });
        if (
          !rootStatAfter.isDirectory() ||
          rootStatAfter.isSymbolicLink() ||
          !rootIdentity ||
          rootStatAfter.dev !== rootIdentity.dev ||
          rootStatAfter.ino !== rootIdentity.ino
        ) {
          return failure('changed');
        }
        for (const candidate of [realPath, absPath]) {
          const currentReal = fs.realpathSync(candidate);
          if (!isInsideRoot(rootReal, currentReal, options.allowRoot === true)) {
            return failure('invalid-path');
          }
          const currentStat = fs.lstatSync(currentReal, { bigint: true });
          if (
            !currentStat.isFile() ||
            currentStat.dev !== opened.dev ||
            currentStat.ino !== opened.ino ||
            currentStat.size !== opened.size
          ) {
            return failure('changed');
          }
        }
      } catch {
        return failure('changed');
      }
    }

    // 5. Bound the read to the verified size and confirm nothing grew underneath.
    const expected = Number(opened.size);
    const data = Buffer.alloc(expected);
    let offset = 0;
    while (offset < expected) {
      const count = fs.readSync(fd, data, offset, expected - offset, offset);
      if (count <= 0) return failure('changed');
      offset += count;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    if (after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size) {
      return failure('changed');
    }
    return { ok: true, data, realPath, stat: after };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || code === 'ENOTDIR' || code === 'EISDIR') {
      return failure('invalid-path', error);
    }
    if (code === 'ENOENT') return failure('not-found', error);
    return failure('io-error', error);
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // best effort close
      }
    }
  }
}

/**
 * Convenience: resolve a vault/store-relative path safely, then read it with
 * the shared bounded reader. Segment filters can reject hidden names.
 */
export function readSafeRelativeFile(
  rootAbs: string,
  relativePath: string,
  options: SafeFileReadOptions
): SafeFileReadResult {
  if (typeof rootAbs !== 'string' || !rootAbs) return failure('invalid-path');
  const lexical = secureLexicalPath(rootAbs, relativePath);
  if (!lexical.ok) return failure(lexical.reason);
  if (options.segmentFilter) {
    const parts = relativePath.split('/');
    if (parts.some((part) => options.segmentFilter!(part))) return failure('invalid-path');
  }
  return readSafeRegularFile(lexical.target, {
    ...options,
    root: rootAbs
  });
}
