import fs from 'node:fs';
import path from 'node:path';
import { isPathInsideRoot } from '../shared/winPathCompat';
import { decodeMarkdownLinkPath } from '../entities/notes/vaultPathCodec';
import { readSafeRegularFile } from '../entities/notes/safeFileRead';

/** W30: default per-image / per-note budgets for inlining vault-relative screenshots. */
export const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_INLINE_TOTAL_BYTES = 16 * 1024 * 1024;

export interface InlineVaultImageOptions {
  maxImageBytes?: number;
  maxTotalBytes?: number;
}

export interface InlineVaultImagesResult {
  markdown: string;
  inlinedCount: number;
  skippedCount: number;
}

/** Raster-only whitelist: `.svg` is deliberately absent (inline SVG can carry scripts). */
const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
};

/** Matches `![alt](destination)` on a single line; titles are split off afterwards. */
const IMAGE_LINK_PATTERN = /!\[([^\]]*)\]\(([^)\n]+)\)/g;

interface FenceState {
  marker: '`' | '~';
  length: number;
}

interface InlineState {
  vaultRoot: string;
  realVaultRoot: string;
  noteDir: string;
  maxImageBytes: number;
  maxTotalBytes: number;
  usedBytes: number;
  inlinedCount: number;
  skippedCount: number;
}

interface ParsedImageDestination {
  target: string;
  /** Leading whitespace + optional quoted title, preserved verbatim on rewrite. */
  suffix: string;
}

function resolveLimit(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

function isInsideDir(parent: string, child: string): boolean {
  return isPathInsideRoot(parent, child);
}

function realpathOrResolve(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function isIgnoredTarget(destination: string): boolean {
  // http(s)://, data:, studydesk-card: and every other URI scheme are not vault paths.
  if (/^[a-z][a-z0-9+.-]*:/i.test(destination)) return true;
  return destination.startsWith('//') || destination.startsWith('#');
}

function isQuotedTitle(text: string): boolean {
  return /^\s+(?:"[^"]*"|'[^']*')$/.test(text);
}

function parseImageDestination(raw: string): ParsedImageDestination | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('<')) {
    const end = trimmed.indexOf('>');
    if (end <= 1) return null;
    const suffix = trimmed.slice(end + 1).replace(/\s+$/, '');
    if (suffix && !isQuotedTitle(suffix)) return null;
    return { target: trimmed.slice(1, end), suffix };
  }
  const titled = /^(.+?)\s+("[^"]*"|'[^']*')$/.exec(trimmed);
  if (titled?.[1] && titled[2]) return { target: titled[1], suffix: ` ${titled[2]}` };
  return { target: trimmed, suffix: '' };
}

/** Ranges covered by inline backtick code spans so `![x](y)` inside code is not rewritten. */
function inlineCodeRanges(line: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let index = 0;
  while (index < line.length) {
    if (line[index] !== '`') {
      index += 1;
      continue;
    }
    let open = index;
    while (line[open] === '`') open += 1;
    const runLength = open - index;
    let search = open;
    let close = -1;
    while (search < line.length) {
      if (line[search] !== '`') {
        search += 1;
        continue;
      }
      let end = search;
      while (line[end] === '`') end += 1;
      if (end - search === runLength) {
        close = end;
        break;
      }
      search = end;
    }
    if (close === -1) {
      index = open;
      continue;
    }
    ranges.push([index, close]);
    index = close;
  }
  return ranges;
}

function isOffsetInRanges(offset: number, ranges: Array<[number, number]>): boolean {
  return ranges.some(([start, end]) => offset >= start && offset < end);
}

/**
 * Converts one image destination into a `data:` URL, or returns null when the
 * target must be skipped (external URL, escape attempt, non-image, over budget).
 */
function inlineImageTarget(destination: string, state: InlineState): string | null {
  if (!destination || isIgnoredTarget(destination)) return null;
  // Strip URL query/fragment before percent-decoding so a literal `%23` filename survives.
  const withoutQuery = destination.split(/[?#]/, 1)[0] ?? '';
  if (!withoutQuery) return null;
  const decoded = decodeMarkdownLinkPath(withoutQuery);
  if (decoded === null) {
    state.skippedCount += 1;
    return null;
  }
  const normalized = decoded.replace(/\\/g, '/');
  if (!normalized || normalized.includes('\0')) {
    state.skippedCount += 1;
    return null;
  }
  if (normalized.startsWith('/') || path.isAbsolute(normalized)) {
    state.skippedCount += 1;
    return null;
  }
  const targetAbs = path.resolve(state.noteDir, normalized);
  if (!isInsideDir(state.vaultRoot, targetAbs)) {
    state.skippedCount += 1;
    return null;
  }
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(targetAbs);
  } catch {
    state.skippedCount += 1;
    return null;
  }
  // A symlink inside the vault must not read a file outside the vault, nor a non-image.
  if (!isInsideDir(state.realVaultRoot, realTarget)) {
    state.skippedCount += 1;
    return null;
  }
  const mime = MIME_BY_EXTENSION[path.extname(realTarget).toLowerCase()];
  if (!mime) {
    state.skippedCount += 1;
    return null;
  }
  // Audit #03 P1-04: one bounded descriptor read, no stat-then-read-by-path
  // window. The vault-root containment is already proven above.
  const remainingBudget = state.maxTotalBytes - state.usedBytes;
  if (remainingBudget <= 0) {
    state.skippedCount += 1;
    return null;
  }
  const read = readSafeRegularFile(realTarget, {
    maxBytes: Math.min(state.maxImageBytes, remainingBudget),
    root: state.vaultRoot
  });
  if (!read.ok || read.data.length <= 0) {
    state.skippedCount += 1;
    return null;
  }
  const bytes = read.data;
  state.usedBytes += bytes.length;
  state.inlinedCount += 1;
  return `data:${mime};base64,${bytes.toString('base64')}`;
}

function inlineLineImages(line: string, state: InlineState): string {
  if (!line.includes('![')) return line;
  const codeRanges = inlineCodeRanges(line);
  return line.replace(IMAGE_LINK_PATTERN, (match, alt: string, inner: string, offset: number) => {
    if (isOffsetInRanges(offset, codeRanges)) return match;
    const parsed = parseImageDestination(inner);
    if (!parsed) return match;
    const dataUrl = inlineImageTarget(parsed.target, state);
    if (!dataUrl) return match;
    return `![${alt}](${dataUrl}${parsed.suffix})`;
  });
}

function detectFenceOpen(line: string): FenceState | null {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match?.[1]) return null;
  const marker = match[1][0] === '~' ? '~' : '`';
  // CommonMark: a backtick fence's info string may not contain backticks.
  if (marker === '`' && (match[2] ?? '').includes('`')) return null;
  return { marker, length: match[1].length };
}

function isFenceClose(line: string, fence: FenceState): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
  if (!match?.[1]) return false;
  return match[1][0] === fence.marker && match[1].length >= fence.length;
}

/**
 * W30: inlines vault-relative raster images referenced by a finished note as
 * `data:` URLs so the built-in Vault reader can show local screenshots.
 *
 * - Fenced code blocks and inline code spans are left untouched.
 * - External URLs (`http(s)://`, `data:`, `studydesk-card:`, any URI scheme) are ignored.
 * - Targets are resolved against the note's directory and must stay inside the
 *   vault after both lexical normalisation and `realpath` (symlink escape guard).
 * - Only png / jpg / jpeg / webp / gif are inlined; everything else is skipped
 *   in place, keeping the original relative path and alt text.
 */
export function inlineVaultRelativeImages(
  markdown: string,
  noteRelPath: string,
  vaultRoot: string,
  opts: InlineVaultImageOptions = {}
): InlineVaultImagesResult {
  if (!markdown || !markdown.includes('![')) {
    return { markdown, inlinedCount: 0, skippedCount: 0 };
  }
  const vaultRootAbs = path.resolve(vaultRoot);
  const noteAbs = path.resolve(vaultRootAbs, noteRelPath.replace(/\\/g, '/'));
  const state: InlineState = {
    vaultRoot: vaultRootAbs,
    realVaultRoot: realpathOrResolve(vaultRootAbs),
    noteDir: path.dirname(noteAbs),
    maxImageBytes: resolveLimit(opts.maxImageBytes, MAX_INLINE_IMAGE_BYTES),
    maxTotalBytes: resolveLimit(opts.maxTotalBytes, MAX_INLINE_TOTAL_BYTES),
    usedBytes: 0,
    inlinedCount: 0,
    skippedCount: 0
  };
  const lines = markdown.split('\n');
  let fence: FenceState | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? '';
    const hasCarriageReturn = rawLine.endsWith('\r');
    const line = hasCarriageReturn ? rawLine.slice(0, -1) : rawLine;
    if (fence) {
      if (isFenceClose(line, fence)) fence = null;
      continue;
    }
    const opened = detectFenceOpen(line);
    if (opened) {
      fence = opened;
      continue;
    }
    const next = inlineLineImages(line, state);
    if (next !== line) lines[index] = hasCarriageReturn ? `${next}\r` : next;
  }
  return {
    markdown: lines.join('\n'),
    inlinedCount: state.inlinedCount,
    skippedCount: state.skippedCount
  };
}
