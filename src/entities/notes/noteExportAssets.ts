import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  decodeMarkdownLinkPath,
  encodeMarkdownLinkPath,
  validateVaultRelPath
} from './vaultPathCodec';
import {
  EXPORT_ASSETS_MAX_BYTES,
  EXPORT_ASSETS_MAX_COUNT,
  IMAGE_ASSET_MAX_BYTES
} from '../../shared/assetBudgets';

export class ExportAssetBudgetError extends Error {
  readonly code = 'asset_budget_exceeded' as const;
  constructor(message: string) {
    super(message);
    this.name = 'ExportAssetBudgetError';
  }
}

export const EXPORT_HUMAN_FRONTMATTER_KEYS = [
  'title',
  'tags',
  'date',
  'subject',
  'course',
  'lesson'
] as const;

export type ExportHumanFrontmatterKey = (typeof EXPORT_HUMAN_FRONTMATTER_KEYS)[number];

export interface ExportDocumentMeta {
  title: string;
  eyebrow?: string;
  subject?: string;
  course?: string;
  lesson?: string;
  date?: string;
  tags: string[];
}

export interface ExportedAssetItem {
  key: string;
  fileName: string;
  hash: string;
  ext: 'png' | 'jpg' | 'webp' | 'gif';
  mime: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  bytes: Buffer;
}

export interface ResolvedImageData {
  bytes: Buffer;
  ext?: string;
}

export interface PreparedMarkdownExport {
  markdown: string;
  meta: ExportDocumentMeta;
  assets: ExportedAssetItem[];
  assetsDirName: string | null;
  warnings: string[];
}

export interface PreparedPdfExport {
  markdown: string;
  meta: ExportDocumentMeta;
  assets: ExportedAssetItem[];
  assetKeys: string[];
  warnings: string[];
}

interface RawFrontmatterEntry {
  key: string;
  scalar?: string;
  list?: string[];
}

function normalizeFrontmatterKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim().toLowerCase();
  }
  return trimmed.toLowerCase();
}

export function isInternalMachineFrontmatterKey(rawKey: string): boolean {
  const key = normalizeFrontmatterKey(rawKey);
  if (!key) return true;
  if (key.startsWith('studydesk') || key.startsWith('distill_')) return true;
  return new Set([
    'distill_task_id',
    'distill_task_ids',
    'distill_pack_id',
    'distill_pack_ids',
    'distill_source_urls',
    'distill_source_url',
    'source_url',
    'source_urls',
    'course_url',
    'video_url',
    'audio_path',
    'local_path',
    'vault_path',
    'file_path',
    'pack_id',
    'task_id',
    'organized_at',
    'synced_at',
    'content_hash',
    'sha256',
    'note_rel_path'
  ]).has(key);
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === 'string' ? parsed.trim() : String(parsed);
    } catch {
      return trimmed.slice(1, -1).trim();
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'").trim();
  }
  // Strip unquoted trailing inline comment separated by whitespace.
  const commentIndex = trimmed.search(/\s+#/);
  return (commentIndex >= 0 ? trimmed.slice(0, commentIndex) : trimmed).trim();
}

function parseFlowYamlList(raw: string): string[] {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let current = '';
  let quote = '';
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < inner.length) {
        current += ch + inner[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ',') {
      const val = unquoteYamlScalar(current);
      if (val) items.push(val);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = unquoteYamlScalar(current);
  if (tail) items.push(tail);
  return items;
}

function splitAndParseFrontmatter(source: string): {
  entries: RawFrontmatterEntry[];
  body: string;
} {
  const normalized = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/);
  if (!match || !match[1]) {
    return { entries: [], body: normalized };
  }
  const rawYaml = match[1];
  const body = normalized.slice(match[0].length);
  const lines = rawYaml.split('\n');
  const entries: RawFrontmatterEntry[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      i += 1;
      continue;
    }
    // Skip indented continuation lines of keys we already parsed/ignored.
    if (/^[ \t]/.test(line)) {
      i += 1;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) {
      i += 1;
      continue;
    }
    const key = normalizeFrontmatterKey(line.slice(0, colon));
    const rest = line.slice(colon + 1).trim();
    if (!rest || rest === '|' || rest === '|-') {
      // Check for YAML block list items (`  - item`) below this key.
      const listItems: string[] = [];
      let j = i + 1;
      while (j < lines.length) {
        const sub = lines[j]!;
        if (!sub.trim() || sub.trim().startsWith('#')) {
          j += 1;
          continue;
        }
        const itemMatch = sub.match(/^[ \t]+-[ \t]+(.*)$/);
        if (itemMatch) {
          const val = unquoteYamlScalar(itemMatch[1] ?? '');
          if (val) listItems.push(val);
          j += 1;
          continue;
        }
        if (/^[ \t]+/.test(sub)) {
          j += 1;
          continue;
        }
        break;
      }
      if (listItems.length > 0) {
        entries.push({ key, list: listItems });
        i = j;
        continue;
      }
      i = j;
      continue;
    }
    if (rest.startsWith('[') && rest.endsWith(']')) {
      entries.push({ key, list: parseFlowYamlList(rest) });
      i += 1;
      continue;
    }
    const val = unquoteYamlScalar(rest);
    if (val) {
      entries.push({ key, scalar: val });
    }
    i += 1;
  }
  return { entries, body };
}

function formatYamlScalar(value: string): string {
  const cleaned = value.replace(/\r?\n/g, ' ').trim();
  if (
    !cleaned ||
    /[:#[\]{}&*!|>'"%@`,?]/.test(cleaned) ||
    /^(?:true|false|null|~|\d+(?:\.\d+)?)$/i.test(cleaned) ||
    cleaned !== value
  ) {
    return JSON.stringify(cleaned);
  }
  return cleaned;
}

function buildHumanFrontmatter(
  entries: RawFrontmatterEntry[]
): { yaml: string | null; metaFields: Partial<ExportDocumentMeta> } {
  const allowed = new Set<string>(EXPORT_HUMAN_FRONTMATTER_KEYS);
  const picked = new Map<ExportHumanFrontmatterKey, RawFrontmatterEntry>();
  for (const entry of entries) {
    if (isInternalMachineFrontmatterKey(entry.key)) continue;
    if (!allowed.has(entry.key)) continue;
    const key = entry.key as ExportHumanFrontmatterKey;
    if (!picked.has(key)) picked.set(key, entry);
  }

  const lines: string[] = [];
  const metaFields: Partial<ExportDocumentMeta> = {};

  for (const key of EXPORT_HUMAN_FRONTMATTER_KEYS) {
    const entry = picked.get(key);
    if (!entry) continue;
    if (key === 'tags') {
      const items = entry.list ?? (entry.scalar ? entry.scalar.split(/[,，]/).map((s) => s.trim()).filter(Boolean) : []);
      const unique = [...new Set(items.filter(Boolean))];
      if (unique.length === 0) continue;
      metaFields.tags = unique;
      lines.push('tags:');
      for (const item of unique) lines.push(`  - ${formatYamlScalar(item)}`);
      continue;
    }
    const value = entry.scalar?.trim() || (entry.list?.[0]?.trim() ?? '');
    if (!value) continue;
    if (key === 'title') metaFields.title = value;
    else if (key === 'date') metaFields.date = value;
    else if (key === 'subject') metaFields.subject = value;
    else if (key === 'course') metaFields.course = value;
    else if (key === 'lesson') metaFields.lesson = value;
    lines.push(`${key}: ${formatYamlScalar(value)}`);
  }

  if (lines.length === 0) return { yaml: null, metaFields };
  return { yaml: `---\n${lines.join('\n')}\n---\n\n`, metaFields };
}

function extractFirstH1(body: string): string | null {
  const lines = body.split('\n');
  let fence: { char: string; len: number } | null = null;
  for (const line of lines) {
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (
        f &&
        f[1]![0] === fence.char &&
        f[1]!.length >= fence.len &&
        new RegExp(`^ {0,3}${fence.char}{${fence.len},}\\s*$`).test(line.trimEnd())
      ) {
        fence = null;
      }
      continue;
    }
    if (f) {
      fence = { char: f[1]![0]!, len: f[1]!.length };
      continue;
    }
    const h1 = /^ {0,3}#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (h1?.[1]) return h1[1].trim();
  }
  return null;
}

function normalizeTitleCompare(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

export function dedupeLeadingH1(body: string, mastheadTitle: string): string {
  const trimmedLeading = body.replace(/^\s+/, '');
  const h1Match = /^ {0,3}#[ \t]+([^\n]+?)(?:[ \t]+#+)?[ \t]*(?:\n+|$)/.exec(trimmedLeading);
  if (!h1Match?.[1]) return body;
  const h1Norm = normalizeTitleCompare(h1Match[1]);
  const titleNorm = normalizeTitleCompare(mastheadTitle);
  if (!h1Norm || !titleNorm || h1Norm !== titleNorm) return body;
  return trimmedLeading.slice(h1Match[0].length).replace(/^\n+/, '');
}

export function deriveExportMeta(
  source: string,
  fallbackStem: string
): { meta: ExportDocumentMeta; humanFrontmatterYaml: string | null; body: string } {
  const { entries, body } = splitAndParseFrontmatter(source);
  const { yaml, metaFields } = buildHumanFrontmatter(entries);
  const firstH1 = extractFirstH1(body);
  const title = (metaFields.title || firstH1 || fallbackStem || '未命名笔记').trim();
  const eyebrowParts: string[] = [];
  for (const part of [metaFields.subject, metaFields.course, metaFields.lesson]) {
    const clean = part?.trim();
    if (!clean) continue;
    if (eyebrowParts.some((existing) => normalizeTitleCompare(existing) === normalizeTitleCompare(clean))) {
      continue;
    }
    if (normalizeTitleCompare(clean) === normalizeTitleCompare(title)) continue;
    eyebrowParts.push(clean);
  }
  return {
    meta: {
      title,
      ...(eyebrowParts.length > 0 ? { eyebrow: eyebrowParts.join(' · ') } : {}),
      ...(metaFields.subject ? { subject: metaFields.subject } : {}),
      ...(metaFields.course ? { course: metaFields.course } : {}),
      ...(metaFields.lesson ? { lesson: metaFields.lesson } : {}),
      ...(metaFields.date ? { date: metaFields.date } : {}),
      tags: metaFields.tags ?? []
    },
    humanFrontmatterYaml: yaml,
    body
  };
}

export function sniffRasterImage(
  bytes: Buffer
): { ext: 'png' | 'jpg' | 'webp' | 'gif'; mime: ExportedAssetItem['mime'] } | null {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) return null;
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return { ext: 'png', mime: 'image/png' };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  if (
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }
  const gifHeader = bytes.subarray(0, 6).toString('ascii');
  if (gifHeader === 'GIF87a' || gifHeader === 'GIF89a') {
    return { ext: 'gif', mime: 'image/gif' };
  }
  return null;
}

/** Masks fenced code, indented code, HTML comments, inline code, and math spans preserving length. */
function maskNonProse(body: string): string {
  const chars = body.split('');
  const hide = (start: number, end: number): void => {
    for (let i = Math.max(0, start); i < Math.min(end, chars.length); i += 1) {
      if (chars[i] !== '\n') chars[i] = ' ';
    }
  };
  let fence: { char: string; len: number } | null = null;
  let offset = 0;
  for (const line of body.match(/[^\n]*(?:\n|$)/g) ?? []) {
    if (!line) break;
    const quote = /^(?: {0,3}> ?)*/.exec(line)![0];
    const content = line.slice(quote.length);
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(content);
    if (fence) {
      hide(offset, offset + line.length);
      if (
        f &&
        f[1]![0] === fence.char &&
        f[1]!.length >= fence.len &&
        new RegExp(`^ {0,3}${fence.char}{${fence.len},}\\s*$`).test(content.trimEnd())
      ) {
        fence = null;
      }
    } else if (f && (f[1]![0] !== '`' || !content.slice(f[0].length).includes('`'))) {
      fence = { char: f[1]![0]!, len: f[1]!.length };
      hide(offset, offset + line.length);
    } else if (/^(?: {4}|\t)/.test(content)) {
      hide(offset, offset + line.length);
    }
    offset += line.length;
  }
  let i = 0;
  while (i < chars.length) {
    if (chars[i] === '\\') {
      hide(i, Math.min(i + 2, chars.length));
      i += 2;
      continue;
    }
    if (chars[i] === '<' && body.startsWith('<!--', i)) {
      const end = body.indexOf('-->', i + 4);
      const stop = end < 0 ? chars.length : end + 3;
      hide(i, stop);
      i = stop;
      continue;
    }
    if (chars[i] === '`') {
      let run = 1;
      while (chars[i + run] === '`') run += 1;
      let pos = i + run;
      let close = -1;
      while (pos < chars.length) {
        if (chars[pos] !== '`') {
          pos += 1;
          continue;
        }
        let matched = 1;
        while (chars[pos + matched] === '`') matched += 1;
        if (matched === run) {
          close = pos;
          break;
        }
        pos += matched;
      }
      if (close >= 0) {
        hide(i, close + run);
        i = close + run;
        continue;
      }
      i += run;
      continue;
    }
    if (chars[i] === '$' && chars[i + 1] === '$') {
      const close = body.indexOf('$$', i + 2);
      if (close >= 0) {
        hide(i, close + 2);
        i = close + 2;
        continue;
      }
    }
    i += 1;
  }
  return chars.join('');
}

interface ImageRefMatch {
  kind: 'markdown' | 'obsidian';
  start: number;
  end: number;
  alt: string;
  target: string;
  titlePart: string;
}

function parseImageDestination(
  body: string,
  startIdx: number
): { dest: string; titlePart: string; endIdx: number } | null {
  let i = startIdx;
  while (i < body.length && (body[i] === ' ' || body[i] === '\t')) i += 1;
  if (i >= body.length) return null;
  let dest = '';
  if (body[i] === '<') {
    const closeAngle = body.indexOf('>', i + 1);
    if (closeAngle < 0) return null;
    dest = body.slice(i + 1, closeAngle);
    i = closeAngle + 1;
  } else {
    let depth = 0;
    const destStart = i;
    while (i < body.length) {
      const ch = body[i]!;
      if (ch === '\\' && i + 1 < body.length) {
        i += 2;
        continue;
      }
      if (ch === '(') {
        depth += 1;
        i += 1;
        continue;
      }
      if (ch === ')') {
        if (depth === 0) break;
        depth -= 1;
        i += 1;
        continue;
      }
      if (ch === ' ' || ch === '\t' || ch === '\n') break;
      i += 1;
    }
    dest = body.slice(destStart, i);
  }
  if (!dest) return null;
  const titleStart = i;
  while (i < body.length && (body[i] === ' ' || body[i] === '\t')) i += 1;
  if (i < body.length && (body[i] === '"' || body[i] === "'")) {
    const quote = body[i]!;
    i += 1;
    while (i < body.length) {
      if (body[i] === '\\' && i + 1 < body.length) {
        i += 2;
        continue;
      }
      if (body[i] === quote) {
        i += 1;
        break;
      }
      i += 1;
    }
    while (i < body.length && (body[i] === ' ' || body[i] === '\t')) i += 1;
  }
  if (body[i] !== ')') return null;
  return { dest, titlePart: body.slice(titleStart, i), endIdx: i + 1 };
}

function findImageRefs(body: string): ImageRefMatch[] {
  const safe = maskNonProse(body);
  const matches: ImageRefMatch[] = [];
  let i = 0;
  while (i < safe.length) {
    if (safe[i] === '!' && safe[i + 1] === '[' && safe[i + 2] === '[') {
      const close = safe.indexOf(']]', i + 3);
      if (close > i + 3) {
        const inner = body.slice(i + 3, close);
        if (!inner.includes('\n')) {
          const pipeIdx = inner.indexOf('|');
          const target = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim();
          const alias = pipeIdx >= 0 ? inner.slice(pipeIdx + 1).trim() : '';
          const alt = alias && !/^\d+(?:x\d+)?$/i.test(alias) ? alias : '';
          if (target) {
            matches.push({ kind: 'obsidian', start: i, end: close + 2, alt, target, titlePart: '' });
          }
          i = close + 2;
          continue;
        }
      }
    }
    if (safe[i] === '!' && safe[i + 1] === '[') {
      let j = i + 2;
      let bracketDepth = 1;
      while (j < body.length && bracketDepth > 0) {
        if (body[j] === '\\' && j + 1 < body.length) {
          j += 2;
          continue;
        }
        if (body[j] === '[') bracketDepth += 1;
        else if (body[j] === ']') bracketDepth -= 1;
        j += 1;
      }
      if (bracketDepth === 0 && body[j] === '(') {
        const alt = body.slice(i + 2, j - 1);
        const parsed = parseImageDestination(body, j + 1);
        if (parsed) {
          matches.push({
            kind: 'markdown',
            start: i,
            end: parsed.endIdx,
            alt,
            target: parsed.dest,
            titlePart: parsed.titlePart
          });
          i = parsed.endIdx;
          continue;
        }
      }
    }
    i += 1;
  }
  return matches;
}

export function sanitizeExportFileStem(value: string, fallback = 'note'): string {
  const cleaned = Array.from(value)
    .filter((ch) => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127)
    .join('')
    .replace(/[/\\:*?"<>|]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^\.+|\.+$/g, '')
    .trim()
    .slice(0, 72)
    .trim();
  return cleaned || fallback;
}

function isSafeCardId(cardId: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(cardId) && !cardId.includes('..');
}

function decodeCardId(raw: string): string {
  const trimmed = raw.trim();
  try {
    return decodeURIComponent(trimmed).trim();
  } catch {
    return trimmed;
  }
}

export function resolveNoteRelativeAssetPath(noteRelPath: string, rawTarget: string): string | null {
  const stripped = rawTarget.split(/[?#]/, 1)[0]?.trim() ?? '';
  if (!stripped) return null;
  if (/^(?:[A-Za-z][A-Za-z0-9+.-]*:|\/\/|\/|\\)/.test(stripped)) return null;
  const decoded = decodeMarkdownLinkPath(
    stripped.replace(/\\([\\!"#$%&'()*+,\-./:;<=>?@[\]^_`{|}~])/g, '$1')
  );
  if (!decoded || decoded.includes('\\')) return null;
  const dirParts = noteRelPath.split('/').slice(0, -1);
  const stack = [...dirParts];
  for (const part of decoded.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length === 0) return null;
      stack.pop();
      continue;
    }
    if (part.startsWith('.') || /^[A-Za-z]:/.test(part)) return null;
    stack.push(part);
  }
  const rel = stack.join('/');
  return validateVaultRelPath(rel, { allowAssets: true }) ? rel : null;
}

type CachedAssetOutcome =
  | { ok: true; item: ExportedAssetItem }
  | { ok: false; warning: string };

function formatMiB(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  return mib >= 1 ? `${Number(mib.toFixed(1))} MiB` : `${bytes} B`;
}

function collectExportAssetsAndRewrite(params: {
  body: string;
  noteRelPath: string;
  assetsDirName: string;
  mode: 'markdown' | 'pdf';
  resolveVaultImage: (vaultRelPath: string) => ResolvedImageData | null;
  resolveCardImage?: (cardId: string) => ResolvedImageData | null;
  maxTotalBytes?: number;
  maxAssetCount?: number;
}): { body: string; assets: ExportedAssetItem[]; warnings: string[] } {
  const maxTotalBytes =
    typeof params.maxTotalBytes === 'number' && params.maxTotalBytes > 0
      ? params.maxTotalBytes
      : EXPORT_ASSETS_MAX_BYTES;
  const maxAssetCount =
    typeof params.maxAssetCount === 'number' && params.maxAssetCount > 0
      ? params.maxAssetCount
      : EXPORT_ASSETS_MAX_COUNT;
  const refs = findImageRefs(params.body);
  const assets: ExportedAssetItem[] = [];
  const byHash = new Map<string, ExportedAssetItem>();
  const refCache = new Map<string, CachedAssetOutcome | null>();
  const vaultMissCache = new Set<string>();
  const warnings: string[] = [];
  const replacements: Array<{ start: number; end: number; text: string }> = [];
  let totalBytes = 0;
  let totalRawReadBytes = 0;

  const recordRawReadBytes = (resolved: ResolvedImageData): void => {
    totalRawReadBytes += resolved.bytes.byteLength;
    if (totalRawReadBytes > maxTotalBytes) {
      throw new ExportAssetBudgetError(
        `导出图片原始读取总大小超出上限（当前将超过 ${formatMiB(maxTotalBytes)}），请精简重复图片或分批导出`
      );
    }
  };

  // P2-11: never retain raw Vault image Buffers outside `assets` (bounded by maxTotalBytes).
  // Resolved paths are materialized immediately into `refCache` (deduplicated by content hash),
  // and missing paths are recorded as zero-byte entries in `vaultMissCache`.
  const lookupVaultImageUncached = (relPath: string): ResolvedImageData | null => {
    if (vaultMissCache.has(relPath)) return null;
    const hit = params.resolveVaultImage(relPath);
    if (!hit) {
      vaultMissCache.add(relPath);
      return null;
    }
    return hit;
  };

  const materializeItem = (
    cacheKey: string,
    targetLabel: string,
    resolved: ResolvedImageData
  ): ExportedAssetItem | null => {
    // Astra Final P2-1: charge every uncached resolver read against the cumulative
    // export byte budget BEFORE deduplicating by content hash or format checks.
    recordRawReadBytes(resolved);
    if (resolved.bytes.byteLength === 0 || resolved.bytes.byteLength > IMAGE_ASSET_MAX_BYTES) {
      const warning = `跳过超过大小限制或为空的图片：${targetLabel}`;
      refCache.set(cacheKey, { ok: false, warning });
      warnings.push(warning);
      return null;
    }
    const sniffed = sniffRasterImage(resolved.bytes);
    if (!sniffed) {
      const warning = `跳过不支持的图片格式：${targetLabel}`;
      refCache.set(cacheKey, { ok: false, warning });
      warnings.push(warning);
      return null;
    }

    const hash = createHash('sha256').update(resolved.bytes).digest('hex').slice(0, 8);
    let item = byHash.get(hash);
    if (!item) {
      if (assets.length + 1 > maxAssetCount) {
        throw new ExportAssetBudgetError(
          `导出图片数量超出上限（最多 ${maxAssetCount} 张），请精简图片或分批导出`
        );
      }
      if (totalBytes + resolved.bytes.byteLength > maxTotalBytes) {
        throw new ExportAssetBudgetError(
          `导出图片总大小超出上限（当前将超过 ${formatMiB(maxTotalBytes)}），请压缩或分批导出`
        );
      }
      const seq = String(assets.length + 1).padStart(3, '0');
      const fileName = `fig-${seq}-${hash}.${sniffed.ext}`;
      item = {
        key: `export-assets/${fileName}`,
        fileName,
        hash,
        ext: sniffed.ext,
        mime: sniffed.mime,
        bytes: resolved.bytes
      };
      byHash.set(hash, item);
      assets.push(item);
      totalBytes += resolved.bytes.byteLength;
    }
    refCache.set(cacheKey, { ok: true, item });
    return item;
  };

  try {
    for (const ref of refs) {
      let item: ExportedAssetItem | null = null;
      if (ref.kind === 'markdown' && ref.target.startsWith('studydesk-card:')) {
        const cardId = decodeCardId(ref.target.slice('studydesk-card:'.length));
        if (!isSafeCardId(cardId)) {
          warnings.push(`跳过非法卡片图片引用：${ref.target}`);
          continue;
        }
        const cacheKey = `card:${cardId}`;
        if (refCache.has(cacheKey)) {
          const cached = refCache.get(cacheKey);
          if (!cached) {
            warnings.push(`未找到卡片图片：${cardId}`);
            continue;
          }
          if (!cached.ok) {
            warnings.push(cached.warning);
            continue;
          }
          item = cached.item;
        } else {
          const resolved = params.resolveCardImage?.(cardId) ?? null;
          if (!resolved) {
            refCache.set(cacheKey, null);
            warnings.push(`未找到卡片图片：${cardId}`);
            continue;
          }
          item = materializeItem(cacheKey, ref.target, resolved);
          if (!item) continue;
        }
      } else if (/^(?:https?|data|blob|file):/i.test(ref.target)) {
        // Never fetch remote URLs or touch arbitrary file:// URIs during export.
        continue;
      } else {
        const directRel = resolveNoteRelativeAssetPath(params.noteRelPath, ref.target);
        let matchedRel: string | null = null;
        let resolved: ResolvedImageData | null = null;
        if (directRel) {
          const cacheKey = `vault:${directRel}`;
          if (refCache.has(cacheKey)) {
            const cached = refCache.get(cacheKey);
            if (cached) {
              if (!cached.ok) {
                warnings.push(cached.warning);
                continue;
              }
              item = cached.item;
              matchedRel = directRel;
            }
          } else {
            const hit = lookupVaultImageUncached(directRel);
            if (hit) {
              matchedRel = directRel;
              resolved = hit;
            } else {
              refCache.set(cacheKey, null);
            }
          }
        }
        if (!item && !resolved && ref.kind === 'obsidian') {
          // Obsidian embeds may refer to `<noteDir>/assets/<target>` or vault-root relative path.
          const noteDir = path.posix.dirname(params.noteRelPath);
          const stripped = ref.target.split(/[?#]/, 1)[0]?.trim() ?? '';
          const fallbacks = [
            noteDir && noteDir !== '.' ? `${noteDir}/assets/${stripped}` : `assets/${stripped}`,
            stripped
          ];
          for (const candidate of fallbacks) {
            if (!validateVaultRelPath(candidate, { allowAssets: true })) continue;
            const cacheKey = `vault:${candidate}`;
            if (refCache.has(cacheKey)) {
              const cached = refCache.get(cacheKey);
              if (cached) {
                if (!cached.ok) {
                  warnings.push(cached.warning);
                  matchedRel = candidate;
                  break;
                }
                item = cached.item;
                matchedRel = candidate;
                break;
              }
              continue;
            }
            const hit = lookupVaultImageUncached(candidate);
            if (hit) {
              matchedRel = candidate;
              resolved = hit;
              break;
            }
            refCache.set(cacheKey, null);
          }
        }
        if (!item && resolved && matchedRel) {
          item = materializeItem(`vault:${matchedRel}`, ref.target, resolved);
          if (!item) continue;
        }
        if (!item) {
          if (!matchedRel) {
            warnings.push(`跳过未找到或非安全的图片引用：${ref.target}`);
          }
          continue;
        }
      }

      const dest =
        params.mode === 'markdown'
          ? encodeMarkdownLinkPath(`${params.assetsDirName}/${item.fileName}`)
          : item.key;
      const alt =
        ref.alt ||
        (ref.kind === 'obsidian'
          ? path.posix.basename(item.fileName, path.posix.extname(item.fileName))
          : '');
      const titleSuffix = ref.kind === 'markdown' && ref.titlePart ? ref.titlePart : '';
      replacements.push({
        start: ref.start,
        end: ref.end,
        text: `![${alt}](${dest}${titleSuffix})`
      });
    }
  } finally {
    refCache.clear();
    vaultMissCache.clear();
    byHash.clear();
  }

  // Apply replacements strictly in descending source offset order so earlier offsets stay intact.
  replacements.sort((a, b) => b.start - a.start || b.end - a.end);
  let output = params.body;
  for (const rep of replacements) {
    output = `${output.slice(0, rep.start)}${rep.text}${output.slice(rep.end)}`;
  }

  return { body: output, assets, warnings };
}

export function prepareMarkdownExport(params: {
  source: string;
  noteRelPath: string;
  outputFileStem: string;
  resolveVaultImage: (vaultRelPath: string) => ResolvedImageData | null;
  resolveCardImage?: (cardId: string) => ResolvedImageData | null;
  maxTotalBytes?: number;
  maxAssetCount?: number;
}): PreparedMarkdownExport {
  const { meta, humanFrontmatterYaml, body } = deriveExportMeta(
    params.source,
    params.outputFileStem
  );
  const assetsDirName = `${sanitizeExportFileStem(params.outputFileStem, 'note')}.assets`;
  const rewritten = collectExportAssetsAndRewrite({
    body,
    noteRelPath: params.noteRelPath,
    assetsDirName,
    mode: 'markdown',
    resolveVaultImage: params.resolveVaultImage,
    resolveCardImage: params.resolveCardImage,
    maxTotalBytes: params.maxTotalBytes,
    maxAssetCount: params.maxAssetCount
  });
  const finalMarkdown = `${humanFrontmatterYaml ?? ''}${rewritten.body.replace(/^\n+/, '')}`;
  return {
    markdown: finalMarkdown.endsWith('\n') ? finalMarkdown : `${finalMarkdown}\n`,
    meta,
    assets: rewritten.assets,
    assetsDirName: rewritten.assets.length > 0 ? assetsDirName : null,
    warnings: rewritten.warnings
  };
}

export function preparePdfExport(params: {
  source: string;
  noteRelPath: string;
  outputFileStem: string;
  resolveVaultImage: (vaultRelPath: string) => ResolvedImageData | null;
  resolveCardImage?: (cardId: string) => ResolvedImageData | null;
  maxTotalBytes?: number;
  maxAssetCount?: number;
}): PreparedPdfExport {
  const { meta, body } = deriveExportMeta(params.source, params.outputFileStem);
  const dedupedBody = dedupeLeadingH1(body, meta.title);
  const rewritten = collectExportAssetsAndRewrite({
    body: dedupedBody,
    noteRelPath: params.noteRelPath,
    assetsDirName: 'export-assets',
    mode: 'pdf',
    resolveVaultImage: params.resolveVaultImage,
    resolveCardImage: params.resolveCardImage,
    maxTotalBytes: params.maxTotalBytes,
    maxAssetCount: params.maxAssetCount
  });
  return {
    markdown: rewritten.body,
    meta,
    assets: rewritten.assets,
    assetKeys: rewritten.assets.map((item) => item.key),
    warnings: rewritten.warnings
  };
}
