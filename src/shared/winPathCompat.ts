import path from 'node:path';
import { createHash } from 'node:crypto';

/** Final user-visible notes/assets name budget, separate from temp space. */
export const WINDOWS_MAX_PATH_LENGTH = 220;
/** `.studydesk-tmp-<pid>-<12 hex>` plus a separator. */
export const WINDOWS_TEMP_NAME_RESERVE = 36;

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[ .:]|$)/i;

function truncateBytes(value: string, maxBytes: number): string {
  let output = '';
  for (const char of value) {
    if (Buffer.byteLength(output + char) > maxBytes) break;
    output += char;
  }
  return output;
}

function stableSuffix(original: string): string {
  return `-${createHash('sha256').update(original).digest('hex').slice(0, 8)}`;
}

function addStableSuffix(value: string, original: string, budget: number): string {
  const suffix = stableSuffix(original);
  const extension = /\.[^.]*$/.exec(value)?.[0] ?? '';
  const stem = extension ? value.slice(0, -extension.length) : value;
  const stemBudget = Math.max(1, budget - Buffer.byteLength(suffix) - Buffer.byteLength(extension));
  const trimmed = truncateBytes(stem, stemBudget).replace(/[ .]+$/g, '') || 'x';
  return `${trimmed}${suffix}${extension}`;
}

/** Sanitize one Windows filename segment while respecting a UTF-8 byte budget. */
export function sanitizeWindowsSegment(segment: string, maxBytes = 120): string {
  const original = String(segment ?? '');
  let value = [...original]
    .map((char) => (char.charCodeAt(0) < 32 ? '-' : char))
    .join('')
    .replace(/[<>:"/\\|?*]/g, '-')
    .replace(/[ .]+$/g, '');
  if (!value) value = '_';
  const budget = Math.max(1, maxBytes);
  const normalized = value !== original;
  const oversized = Buffer.byteLength(value) > budget;
  let result = oversized ? truncateBytes(value, budget) : value;
  result = result.replace(/[ .]+$/g, '') || '_';
  // Reserved device names (including superscript aliases and extension-before-
  // space forms) must never survive, and their stable hash keeps CON/CON_
  // and other near-miss inputs from colliding.
  if (WINDOWS_RESERVED_NAME.test(result) || normalized || oversized) {
    result = addStableSuffix(result, original, budget);
    if (WINDOWS_RESERVED_NAME.test(result)) {
      result = addStableSuffix(`x-${result}`, original, budget);
    }
  }
  if (Buffer.byteLength(result) > budget) {
    // A very small explicit budget can make the suffix itself too long.
    const suffix = stableSuffix(original);
    const extension = /\.[^.]*$/.exec(result)?.[0] ?? '';
    const stemBudget = Math.max(
      0,
      budget - Buffer.byteLength(suffix) - Buffer.byteLength(extension)
    );
    result = `${truncateBytes(result, stemBudget)}${suffix}`.slice(0, budget);
  }
  return result;
}

/** Fit a note filename to a conservative Windows full-path limit, or fail closed. */
export function fitWindowsFilename(
  directory: string,
  filename: string,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform === 'win32') {
    const directoryLength = path.win32.join(directory, '').length;
    // MAX_PATH covers the directory plus the longest temp name; the returned
    // display filename is additionally fit to the 220 budget.
    if (directoryLength + WINDOWS_TEMP_NAME_RESERVE > 260) {
      throw new Error('笔记目录路径过长，无法安全创建临时文件');
    }
  }
  if (
    platform !== 'win32' ||
    path.win32.join(directory, filename).length <= WINDOWS_MAX_PATH_LENGTH
  ) {
    return filename;
  }
  const extension = path.win32.extname(filename);
  const stem = filename.slice(0, filename.length - extension.length);
  const hash = createHash('sha256').update(filename).digest('hex').slice(0, 8);
  const suffix = `-${hash}${extension}`;
  const stableSuffixLength = Buffer.byteLength(suffix);
  const directoryPrefix = path.win32.join(directory, '').length;
  if (directoryPrefix + WINDOWS_TEMP_NAME_RESERVE > 260) {
    throw new Error('笔记目录路径过长，无法安全创建文件');
  }
  // The final stem must fit beside a *fresh* hash suffix added to this name.
  const budget =
    WINDOWS_MAX_PATH_LENGTH - directoryPrefix - stableSuffixLength - stableSuffixLength;
  if (budget < 1) throw new Error('笔记目录路径过长，无法安全创建文件');
  let prefix = '';
  for (const char of stem) {
    if (prefix.length + char.length > budget) break;
    prefix += char;
  }
  return `${prefix.replace(/[ .]+$/g, '')}${suffix}`;
}

export function normalizeWinPathForCompare(
  p: string,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform !== 'win32') return path.resolve(p);
  let value = p.replace(/\//g, '\\');
  if (/^\\\\\?\\UNC\\/i.test(value)) value = `\\\\${value.slice(8)}`;
  else if (value.startsWith('\\\\?\\')) value = value.slice(4);
  return path.win32.resolve(value).toLowerCase();
}

export function isPathInsideRoot(
  root: string,
  candidate: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  const rootPath = normalizeWinPathForCompare(root, platform);
  const childPath = normalizeWinPathForCompare(candidate, platform);
  const mod = platform === 'win32' ? path.win32 : path;
  const relative = mod.relative(rootPath, childPath);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${mod.sep}`) &&
    !mod.isAbsolute(relative)
  );
}

/**
 * Strict, case-exact containment for realpaths. Windows otherwise compares
 * case-insensitively, which would conflate `C:\Store` with a `C:\store`
 * sibling on a case-sensitive volume.
 */
export function isPathInsideRootCaseExact(
  root: string,
  candidate: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  const pathMod = platform === 'win32' ? path.win32 : path;
  const normalize = (value: string): string => {
    if (platform !== 'win32') return path.resolve(value);
    let normalized = value.replace(/\//g, '\\');
    if (/^\\\\\?\\UNC\\/i.test(normalized)) normalized = `\\\\${normalized.slice(8)}`;
    else if (normalized.startsWith('\\\\?\\')) normalized = normalized.slice(4);
    return normalized.replace(/\\+$/, '');
  };
  const normalizedRoot = normalize(root);
  const normalizedCandidate = normalize(candidate);
  if (
    normalizedCandidate.length <= normalizedRoot.length ||
    normalizedCandidate.slice(0, normalizedRoot.length) !== normalizedRoot
  ) {
    return false;
  }
  const relative = pathMod.relative(normalizedRoot, normalizedCandidate);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${pathMod.sep}`) &&
    !pathMod.isAbsolute(relative)
  );
}

interface RetryOptions {
  retries?: number;
  delayMs?: number;
  platform?: NodeJS.Platform;
}
function retryable(error: unknown, options: RetryOptions, attempt: number): boolean {
  return (
    (options.platform ?? process.platform) === 'win32' &&
    attempt < (options.retries ?? 3) &&
    ['EBUSY', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException)?.code ?? '')
  );
}
export function withWindowsRetrySync<T>(fn: () => T, options: RetryOptions = {}): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (error) {
      if (!retryable(error, options, attempt)) throw error;
      Atomics.wait(
        new Int32Array(new SharedArrayBuffer(4)),
        0,
        0,
        (options.delayMs ?? 40) * (attempt + 1)
      );
    }
  }
}
export async function withWindowsRetry<T>(
  fn: () => Promise<T>,
  options: RetryOptions = {}
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (!retryable(error, options, attempt)) throw error;
      await new Promise((resolve) => setTimeout(resolve, (options.delayMs ?? 40) * (attempt + 1)));
    }
  }
}
