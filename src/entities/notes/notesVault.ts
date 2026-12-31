import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { formatLocalIso } from '../card/time';
import {
  fitWindowsFilename,
  isPathInsideRoot,
  sanitizeWindowsSegment,
  withWindowsRetrySync
} from '../../shared/winPathCompat';
import { readSafeRegularFile } from './safeFileRead';
import { validateVaultRelPath } from './vaultPathCodec';

export type NoteKind = 'preview' | 'review' | 'other';

export const NOTE_KIND_LABEL: Record<NoteKind, string> = {
  preview: '预习',
  review: '复习',
  other: '笔记'
};
export const NOTE_KIND_BY_LABEL: Record<string, NoteKind> = { 预习: 'preview', 复习: 'review' };

export interface NoteWriteInput {
  subject: string;
  course: string;
  lesson: string;
  kind?: NoteKind;
  /** Markdown body (without frontmatter; frontmatter is composed by the vault). */
  body?: string;
  /** Alias accepted for foreground lesson notes. */
  markdown?: string;
  organizedBy?: string;
  sourceMaterial?: string;
  extraFrontmatter?: Record<string, string | string[] | boolean>;
  overwrite?: boolean;
  /** Protect task-bound notes from a taskless external write. */
  preserveDistillBinding?: boolean;
  /**
   * R1: explicit write strategy. `overwrite` on an existing file requires a
   * matching `expectedHash` (the review-confirmed revision); legacy callers
   * that only set `overwrite: true` keep their historical behavior.
   */
  mode?: 'create' | 'new_copy' | 'overwrite';
  /** Optional optimistic guard: refuse when the existing file hash differs. */
  expectedHash?: string;
  /** 1 = primary path; >1 appends a collision-avoiding `-N` copy suffix. */
  variant?: number;
}

export interface ExclusiveNoteProof {
  dev: string;
  ino: string;
  birthtimeNs: string;
  fileHash: string;
  tempName: string;
}

export type BeforeExclusiveNoteLink = (proof: ExclusiveNoteProof) => void;

export function matchesExclusiveNoteIdentity(
  stats: fs.BigIntStats,
  proof: ExclusiveNoteProof
): boolean {
  return (
    stats.isFile() &&
    stats.dev.toString() === proof.dev &&
    stats.ino.toString() === proof.ino &&
    stats.birthtimeNs.toString() === proof.birthtimeNs
  );
}

export interface NoteWriteResult {
  ok: boolean;
  path?: string;
  bytes?: number;
  error?: string;
  conflict?: boolean;
  existingPath?: string;
  existingRelPath?: string;
  existingHash?: string;
  reused?: boolean;
  supersededDraft?: boolean;
  archivedDraftPath?: string;
  warnings?: string[];
  code?: string;
  hint?: string;
}

export interface NoteAssetInput {
  subject: string;
  course: string;
  /** Path inside the course's `assets/` folder, e.g. `二叉树的中序遍历/树示例.png`. */
  assetPath: string;
  buffer: Buffer;
  overwrite?: boolean;
}

export interface NoteAssetResult {
  ok: boolean;
  /** Vault-relative path, e.g. `notes/数据结构/…/assets/二叉树的中序遍历/树示例.png`. */
  path?: string;
  /** Path relative to the note file, for `![](...)` links. */
  link?: string;
  bytes?: number;
  error?: string;
}

export interface NoteSummary {
  relPath: string;
  kind: NoteKind | 'other';
  subject: string;
  course: string;
  lesson: string;
  title: string;
  bytes: number;
  updatedAt: string;
  distillSourceUrls?: string[];
}

export const NOTE_READ_MAX_BYTES = 2 * 1024 * 1024;
export const NOTE_READ_DEFAULT_LIMIT = 16_384;
export const NOTE_READ_MAX_LIMIT = 65_536;
export const NOTE_READ_MAX_REL_PATH = 2048;

export interface NoteReadRequest {
  relPath: string;
  offset?: number;
  limit?: number;
}

export type NoteReadResult =
  | {
      ok: true;
      relPath: string;
      markdown: string;
      bytes: number;
      sha256: string;
      offset: number;
      nextOffset: number | null;
      truncated: boolean;
    }
  | {
      ok: false;
      status: number;
      code: string;
      error: string;
    };

const WINDOWS_DEVICE_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 32 || (code >= 127 && code <= 159)) return true;
  }
  return false;
}

/**
 * Issue #23 restricted read-only note access. Only Vault-managed
 * `notes/<subject>/<course>/.../*.md` regular files are readable; symlinks,
 * junctions, traversal, hidden/asset segments, Windows device names and
 * files beyond 2 MiB are rejected before unbounded reads occur.
 */
function validateReaderRelPath(
  raw: unknown
): { ok: true; relPath: string } | { ok: false; error: string } {
  if (typeof raw !== 'string' || !raw) return { ok: false, error: 'rel_path 必须是非空字符串' };
  if (raw.length > NOTE_READ_MAX_REL_PATH) {
    return { ok: false, error: `rel_path 超过 ${NOTE_READ_MAX_REL_PATH} 字符上限` };
  }
  if (raw.includes('\\')) return { ok: false, error: 'rel_path 不能包含反斜杠' };
  if (hasControlChars(raw)) return { ok: false, error: 'rel_path 包含控制字符' };
  if (!validateVaultRelPath(raw)) return { ok: false, error: 'rel_path 不是安全的 Vault 相对路径' };
  const parts = raw.split('/');
  if (
    parts.length < 4 ||
    parts[0] !== 'notes' ||
    !raw.endsWith('.md') ||
    parts.some(
      (part) =>
        !part ||
        part === '.' ||
        part === '..' ||
        part.startsWith('.') ||
        part.toLowerCase() === 'assets' ||
        part.includes(':') ||
        /[. ]$/.test(part) ||
        WINDOWS_DEVICE_NAME_RE.test(part)
    )
  ) {
    return {
      ok: false,
      error: '只允许读取 notes/<学科>/<课程>/.../*.md 托管成品笔记'
    };
  }
  return { ok: true, relPath: raw };
}

function pageByCodePoint(
  markdown: string,
  offset: number,
  limit: number
): { text: string; nextOffset: number | null } {
  const codePoints = Array.from(markdown);
  const text = codePoints.slice(offset, offset + limit).join('');
  const next = offset + limit < codePoints.length ? offset + limit : null;
  return { text, nextOffset: next };
}

export interface CardImageAsset {
  cardId: string;
  buffer: Buffer;
  extension: 'png' | 'jpg';
}

export interface VaultCardImageRewriteOptions {
  subject: string;
  course: string;
  resolveCardImage: (cardId: string) => CardImageAsset | null;
  /** Validate + rewrite links without writing image assets (used for conflict pre-checks). */
  dryRun?: boolean;
  /** R1: records every asset write so a failed note commit can roll the vault back. */
  onAssetWritten?: (asset: VaultWrittenAsset) => void;
}

export interface VaultWrittenAsset {
  relPath: string;
  /** True when this rewrite created the file (safe to delete on rollback). */
  created: boolean;
  /** Previous bytes when an existing asset was overwritten (restored on rollback). */
  previous: Buffer | null;
}

export interface VaultCardImageRewriteResult {
  ok: boolean;
  markdown: string;
  rewritten: number;
  error?: string;
}

export const VAULT_OVERWRITE_CONFLICT_ERROR =
  '目标笔记自上次检查后已被外部修改，请重新核对后再覆盖或另存为新副本';

/** Per-path-segment UTF-8 byte budget, leaving room for suffixes and extensions. */
const MAX_SEGMENT_BYTES = 120;
const STABLE_HASH_BYTES = 8;

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function hashVaultContent(data: Buffer | string): string {
  return sha256Hex(data);
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false };
  let output = '';
  let used = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8');
    if (used + size > maxBytes) break;
    output += char;
    used += size;
  }
  return { text: output, truncated: true };
}

function sanitizeSegment(raw: string, label: string, maxBytes = MAX_SEGMENT_BYTES): string {
  const original = raw ?? '';
  const cleaned = original
    .split('')
    .filter((char) => char >= ' ')
    .join('')
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/\.+$/, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error(`${label} 不能为空`);
  }
  if (process.platform === 'win32') {
    const safe = sanitizeWindowsSegment(cleaned, maxBytes);
    if (safe === cleaned && cleaned === original) return safe;
    const reserved = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[ .:]|$)/i.test(cleaned);
    const truncated = Buffer.byteLength(cleaned) > maxBytes;
    // Preserve existing sanitized names when only illegal characters changed.
    if (!reserved && !truncated) return safe;
    // Bind names that could collide (reserved device aliases, truncation) to
    // the original input so CON/CON_ and overlong collisions stay distinct.
    const hash = sha256Hex(original).slice(0, STABLE_HASH_BYTES);
    const suffix = `-${hash}`;
    const extension = /^\.[^.]+$/.test(path.extname(safe)) ? path.extname(safe) : '';
    const stem = extension ? safe.slice(0, -extension.length) : safe;
    const baseBudget = Math.max(1, maxBytes - Buffer.byteLength(suffix));
    return `${truncateUtf8(stem, baseBudget).text.replace(/[ .]+$/g, '') || 'x'}${suffix}${extension}`;
  }
  const normalized = cleaned !== original;
  const measured = truncateUtf8(cleaned, maxBytes);
  const truncated = measured.truncated || Buffer.byteLength(cleaned, 'utf8') > maxBytes;
  if (!normalized && !truncated) return cleaned;
  const hash = sha256Hex(original).slice(0, STABLE_HASH_BYTES);
  const suffix = `-${hash}`;
  const baseBudget = Math.max(1, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  const base = truncateUtf8(cleaned, baseBudget).text.trim();
  return `${base || 'x'}-${hash}`;
}

function yaml(value: string): string {
  return JSON.stringify(value);
}

const FRONTMATTER_RE = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m;

export function noteBody(markdown: string): string {
  const frontmatter = FRONTMATTER_RE.exec(markdown);
  return (frontmatter?.index === 0 ? markdown.slice(frontmatter[0].length) : markdown).trim();
}

export function hasNoteContent(markdown: string): boolean {
  return (
    noteBody(markdown)
      .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
      .trim() !== ''
  );
}

export interface DistillNoteBindings {
  isStudyDeskNote: boolean;
  taskId: string | null;
  packId: string | null;
  taskIds: string[];
  packIds: string[];
  sourceUrls: string[];
  /** Present and true when duplicate keys, mismatched list lengths, or scalar/list contradictions exist. */
  hasConflict?: boolean;
  conflictReason?: string;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return String(JSON.parse(trimmed));
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function stripInlineYamlComment(raw: string): string {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote === '"') {
      if (ch === '\\') i += 1;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        if (raw[i + 1] === "'") i += 1;
        else quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]!))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function parseFlowYamlList(raw: string): string[] | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  const parts: string[] = [];
  let start = 0;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (quote === '"') {
      if (ch === '\\') i += 1;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        if (inner[i + 1] === "'") i += 1;
        else quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ',') {
      parts.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  if (quote !== null) return null;
  parts.push(inner.slice(start));
  const items: string[] = [];
  for (const part of parts) {
    const withoutComment = stripInlineYamlComment(part).trim();
    if (!withoutComment) continue;
    items.push(unquoteYamlScalar(withoutComment));
  }
  return items;
}

function dedupeStrings(values: ReadonlyArray<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function normalizeFrontmatterKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return unquoteYamlScalar(trimmed).trim().toLowerCase();
  }
  return trimmed.toLowerCase();
}

const SYSTEM_BINDING_SCALAR_KEYS = ['studydesk', 'distill_task_id', 'distill_pack_id'] as const;
const SYSTEM_BINDING_LIST_KEYS = [
  'distill_task_ids',
  'distill_pack_ids',
  'distill_source_urls'
] as const;

export interface ParsedFrontmatterFieldsDetailed {
  fields: Record<string, string>;
  valuesByNormalizedKey: Map<string, string[]>;
  conflicts: Set<string>;
}

export function parseFrontmatterFieldsDetailed(markdown: string): ParsedFrontmatterFieldsDetailed {
  const match = FRONTMATTER_RE.exec(markdown);
  const fields: Record<string, string> = {};
  const valuesByNormalizedKey = new Map<string, string[]>();
  const conflicts = new Set<string>();
  if (match?.index !== 0) return { fields, valuesByNormalizedKey, conflicts };
  for (const line of (match[1] ?? '').split(/\r?\n/)) {
    const field = /^("[^"]+"|'[^']+'|[A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(line);
    if (!field?.[1] || field[2] === undefined) continue;
    const rawKey = field[1].trim();
    const normalizedKey = normalizeFrontmatterKey(rawKey);
    const cleaned = stripInlineYamlComment(field[2]);
    const value = unquoteYamlScalar(cleaned);
    const seen = valuesByNormalizedKey.get(normalizedKey) ?? [];
    seen.push(value);
    valuesByNormalizedKey.set(normalizedKey, seen);
    if (seen.length > 1) {
      conflicts.add(normalizedKey);
    } else {
      fields[rawKey] = value;
      if (normalizedKey !== rawKey) fields[normalizedKey] = value;
    }
  }
  return { fields, valuesByNormalizedKey, conflicts };
}

export function parseFrontmatterFields(markdown: string): Record<string, string> {
  return parseFrontmatterFieldsDetailed(markdown).fields;
}

export interface ParsedFrontmatterListsDetailed {
  lists: Record<string, string[]>;
  conflicts: Set<string>;
  presentKeys: Set<string>;
}

/**
 * Parses YAML list properties from frontmatter, supporting both inline flow
 * sequences (`[a, b]`) and indented block lists (`- item`), skipping blank and
 * `#` comment lines while preserving positional order and quoted empty items.
 */
export function parseFrontmatterListsDetailed(markdown: string): ParsedFrontmatterListsDetailed {
  const match = FRONTMATTER_RE.exec(markdown);
  const lists: Record<string, string[]> = {};
  const conflicts = new Set<string>();
  const presentKeys = new Set<string>();
  if (match?.index !== 0) return { lists, conflicts, presentKeys };
  const lines = (match[1] ?? '').split(/\r?\n/);
  const systemListSet = new Set<string>(SYSTEM_BINDING_LIST_KEYS);
  for (let i = 0; i < lines.length; i += 1) {
    const field = /^("[^"]+"|'[^']+'|[A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(lines[i] ?? '');
    if (!field?.[1]) continue;
    const key = normalizeFrontmatterKey(field[1]);
    const rawInline = (field[2] ?? '').trim();
    const inlineValue = stripInlineYamlComment(rawInline);
    if (presentKeys.has(key) && systemListSet.has(key)) {
      conflicts.add(key);
      continue;
    }
    if (inlineValue) {
      const parsedFlow = parseFlowYamlList(inlineValue);
      if (parsedFlow !== null) {
        presentKeys.add(key);
        lists[key] = parsedFlow;
      } else if (systemListSet.has(key)) {
        presentKeys.add(key);
        conflicts.add(key);
      }
      continue;
    }
    const items: string[] = [];
    let malformedBlock = false;
    let j = i + 1;
    let indent: string | null = null;
    while (j < lines.length) {
      const next = lines[j] ?? '';
      if (!next.trim() || /^[ \t]*#/.test(next)) {
        j += 1;
        continue;
      }
      const itemMatch = /^([ \t]+)-[ \t]*(.*)$/.exec(next);
      if (!itemMatch) {
        if (/^[ \t]+/.test(next)) {
          malformedBlock = true;
          j += 1;
          continue;
        }
        break;
      }
      if (indent === null) indent = itemMatch[1]!;
      if (itemMatch[1] !== indent) {
        malformedBlock = true;
        j += 1;
        continue;
      }
      const withoutComment = stripInlineYamlComment(itemMatch[2] ?? '').trim();
      if (!withoutComment) {
        if (systemListSet.has(key)) {
          malformedBlock = true;
        }
        items.push('');
        j += 1;
        continue;
      }
      items.push(unquoteYamlScalar(withoutComment));
      j += 1;
    }
    if (malformedBlock) {
      if (systemListSet.has(key)) {
        presentKeys.add(key);
        conflicts.add(key);
      }
      i = j - 1;
      continue;
    }
    if (items.length > 0) {
      presentKeys.add(key);
      lists[key] = items;
      i = j - 1;
    }
  }
  return { lists, conflicts, presentKeys };
}

export function parseFrontmatterLists(markdown: string): Record<string, string[]> {
  return parseFrontmatterListsDetailed(markdown).lists;
}

/**
 * Validates positional `(taskId, packId)` bindings shared by `NotesVault` and
 * `sourceIdentity`. Rejects duplicate keys, mismatched list lengths, duplicate
 * task IDs inside `distill_task_ids`, and scalar vs index-0 contradictions.
 */
export function resolveAlignedDistillPairs(input: {
  scalarTaskId: string | null;
  scalarPackId: string | null;
  hasTaskList: boolean;
  hasPackList: boolean;
  listTaskIds: ReadonlyArray<string>;
  listPackIds: ReadonlyArray<string>;
}):
  | {
      ok: true;
      taskId: string | null;
      packId: string | null;
      taskIds: string[];
      packIds: string[];
    }
  | { ok: false; reason: string } {
  const scalarTaskId = input.scalarTaskId?.trim() || null;
  const scalarPackId = input.scalarPackId?.trim() || null;
  if (!input.hasTaskList && !input.hasPackList) {
    return {
      ok: true,
      taskId: scalarTaskId,
      packId: scalarPackId,
      taskIds: scalarTaskId ? [scalarTaskId] : [],
      packIds: scalarPackId !== null ? [scalarPackId] : []
    };
  }
  if (!input.hasTaskList && input.hasPackList) {
    return { ok: false, reason: '存在 distill_pack_ids 但缺少 distill_task_ids' };
  }
  const rawTaskIds = input.listTaskIds.map((id) => id.trim());
  const rawPackIds = input.listPackIds.map((id) => id.trim());
  if (rawTaskIds.some((id) => !id)) {
    return { ok: false, reason: 'distill_task_ids 包含空任务 ID' };
  }
  if (new Set(rawTaskIds).size !== rawTaskIds.length) {
    return { ok: false, reason: 'distill_task_ids 包含重复任务 ID' };
  }
  if (input.hasPackList) {
    if (rawTaskIds.length !== rawPackIds.length) {
      return { ok: false, reason: 'distill_task_ids 与 distill_pack_ids 长度不一致' };
    }
  } else if (scalarPackId !== null) {
    return { ok: false, reason: '存在 distill_task_ids 与 distill_pack_id 但缺少 distill_pack_ids' };
  }
  const alignedPackIds = input.hasPackList ? rawPackIds : rawTaskIds.map(() => '');
  if (rawTaskIds.length === 0 && (scalarTaskId !== null || scalarPackId !== null)) {
    return { ok: false, reason: 'distill_task_ids 为空但标量绑定非空' };
  }
  if (rawTaskIds.length > 0 && scalarTaskId !== null && scalarTaskId !== rawTaskIds[0]) {
    return { ok: false, reason: 'distill_task_id 与 distill_task_ids[0] 不一致' };
  }
  if (rawTaskIds.length > 0 && (scalarPackId ?? '') !== (alignedPackIds[0] ?? '')) {
    return { ok: false, reason: 'distill_pack_id 与 distill_pack_ids[0] 不一致' };
  }
  const primaryTaskId = scalarTaskId ?? rawTaskIds[0] ?? null;
  const primaryPackId = scalarPackId ?? (alignedPackIds[0] ? alignedPackIds[0]! : null);
  return {
    ok: true,
    taskId: primaryTaskId,
    packId: primaryPackId,
    taskIds: rawTaskIds,
    packIds: alignedPackIds
  };
}

/**
 * Extracts single- and multi-source distill bindings from a note's frontmatter.
 * Remains 100% compatible with legacy scalar-only `distill_task_id` /
 * `distill_pack_id` notes while strictly preserving positional `(taskId, packId)`
 * pairing and surfacing duplicate/malformed conflicts via `hasConflict`.
 */
export function parseDistillNoteBindings(markdown: string): DistillNoteBindings {
  const fieldsDetailed = parseFrontmatterFieldsDetailed(markdown);
  const listsDetailed = parseFrontmatterListsDetailed(markdown);
  const { fields, valuesByNormalizedKey } = fieldsDetailed;
  const conflictKeys = [
    ...SYSTEM_BINDING_SCALAR_KEYS.filter((key) => fieldsDetailed.conflicts.has(key)),
    ...SYSTEM_BINDING_LIST_KEYS.filter((key) => listsDetailed.conflicts.has(key))
  ];
  const seenStudyDeskValues = valuesByNormalizedKey.get('studydesk') ?? [];
  const isStudyDeskNote = seenStudyDeskValues.some((value) => value.toLowerCase() === 'note');
  const sourceUrls = dedupeStrings(listsDetailed.lists.distill_source_urls ?? []);

  if (conflictKeys.length > 0) {
    const allSeenTaskIds = dedupeStrings([
      ...(valuesByNormalizedKey.get('distill_task_id') ?? []),
      ...(listsDetailed.lists.distill_task_ids ?? [])
    ]);
    const allSeenPackIds = (listsDetailed.lists.distill_pack_ids ?? []).map((v) => v.trim());
    return {
      isStudyDeskNote,
      taskId: fields.distill_task_id?.trim() || null,
      packId: fields.distill_pack_id?.trim() || null,
      taskIds: allSeenTaskIds,
      packIds: allSeenPackIds,
      sourceUrls: [],
      hasConflict: true,
      conflictReason: `系统绑定字段冲突或格式非法：${conflictKeys.join(', ')}`
    };
  }

  const aligned = resolveAlignedDistillPairs({
    scalarTaskId: fields.distill_task_id?.trim() || null,
    scalarPackId: fields.distill_pack_id?.trim() || null,
    hasTaskList: listsDetailed.presentKeys.has('distill_task_ids'),
    hasPackList: listsDetailed.presentKeys.has('distill_pack_ids'),
    listTaskIds: listsDetailed.lists.distill_task_ids ?? [],
    listPackIds: listsDetailed.lists.distill_pack_ids ?? []
  });
  if (!aligned.ok) {
    const allSeenTaskIds = dedupeStrings([
      ...(valuesByNormalizedKey.get('distill_task_id') ?? []),
      ...(listsDetailed.lists.distill_task_ids ?? [])
    ]);
    return {
      isStudyDeskNote,
      taskId: fields.distill_task_id?.trim() || null,
      packId: fields.distill_pack_id?.trim() || null,
      taskIds: allSeenTaskIds,
      packIds: (listsDetailed.lists.distill_pack_ids ?? []).map((v) => v.trim()),
      sourceUrls: [],
      hasConflict: true,
      conflictReason: aligned.reason
    };
  }

  return {
    isStudyDeskNote,
    taskId: aligned.taskId,
    packId: aligned.packId,
    taskIds: aligned.taskIds,
    packIds: aligned.packIds,
    sourceUrls
  };
}

/** Strict positional `(taskId, packId)` match used across verification and recovery. */
export function bindingMatchesTaskPack(
  bindings: DistillNoteBindings,
  taskId: string,
  expectedPack: string
): boolean {
  if (!bindings.isStudyDeskNote || bindings.hasConflict) return false;
  const idx = bindings.taskIds.indexOf(taskId);
  if (idx < 0) return false;
  return (bindings.packIds[idx] ?? '') === expectedPack;
}

/** True only for notes explicitly marked as an AI-generated draft placeholder. */
export function isAiDraftNoteContent(markdown: string): boolean {
  const meta = parseFrontmatterFields(markdown);
  return (
    meta.organized_by === 'ai-draft' && (meta.studydesk === 'note' || meta.studydesk === 'ai-draft')
  );
}

export interface NoteTargetInspection {
  ok: boolean;
  relPath: string;
  exists: boolean;
  isRegularFile: boolean;
  isAiDraft: boolean;
  meta: Record<string, string>;
  content?: string;
  hash?: string;
  error?: string;
}

/**
 * Vault = finished notes only (Obsidian-readable). The capture ledger lives in
 * StudyStore; nothing in here knows about screenshots/transcripts/anchors
 * except what a finished note deliberately cites.
 */
export class NotesVault {
  readonly root: string;
  readonly notesDir: string;

  constructor(root: string) {
    this.root = path.resolve(root);
    this.notesDir = path.join(this.root, 'notes');
  }

  init(): void {
    fs.mkdirSync(this.notesDir, { recursive: true });
  }

  private assertInside(absPath: string): string {
    const resolved = path.resolve(absPath);
    if (!isPathInsideRoot(this.root, resolved)) {
      throw new Error(`Refusing path outside vault: ${absPath}`);
    }
    return resolved;
  }

  private directoryIdentity(dir: string, expected?: fs.BigIntStats): fs.BigIntStats {
    const current = fs.lstatSync(dir, { bigint: true });
    if (current.isSymbolicLink() || !current.isDirectory()) {
      throw new Error(`Vault 目录不能是符号链接或非目录：${dir}`);
    }
    if (expected && (current.dev !== expected.dev || current.ino !== expected.ino)) {
      throw new Error('Vault 目录在写入校验期间发生变化，已停止以避免写错位置');
    }
    return current;
  }

  private static tempIdentity(file: string): fs.BigIntStats | null {
    try {
      const stat = fs.lstatSync(file, { bigint: true });
      return stat.isFile() && !stat.isSymbolicLink() ? stat : null;
    } catch {
      return null;
    }
  }

  private static sameTempIdentity(actual: fs.BigIntStats, expected: fs.BigIntStats): boolean {
    return (
      actual.isFile() &&
      !actual.isSymbolicLink() &&
      actual.dev === expected.dev &&
      actual.ino === expected.ino &&
      actual.birthtimeNs === expected.birthtimeNs &&
      actual.size === expected.size
    );
  }

  private assertOwnedTemp(
    temp: string,
    expected: fs.BigIntStats,
    dirIdentity: fs.BigIntStats
  ): void {
    this.directoryIdentity(path.dirname(temp), dirIdentity);
    const actual = NotesVault.tempIdentity(temp);
    if (!actual || !NotesVault.sameTempIdentity(actual, expected)) {
      throw new Error('临时文件身份在写入期间发生变化，已停止以保证不覆盖他人文件');
    }
  }

  private cleanupOwnedTemp(
    temp: string,
    expected: fs.BigIntStats | null,
    dirIdentity: fs.BigIntStats | null
  ): void {
    if (!expected || !dirIdentity) return;
    try {
      this.directoryIdentity(path.dirname(temp), dirIdentity);
      const actual = NotesVault.tempIdentity(temp);
      if (!actual || !NotesVault.sameTempIdentity(actual, expected)) return;
      fs.unlinkSync(temp);
    } catch {
      // Never remove a file whose directory or identity can no longer be proven.
    }
  }

  private atomicWrite(absPath: string, data: Buffer | string): void {
    const target = this.assertInside(absPath);
    const dir = path.dirname(target);
    fs.mkdirSync(dir, { recursive: true });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const temp = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
      let fd: number | null = null;
      let ownedStat: fs.BigIntStats | null = null;
      let dirIdentity: fs.BigIntStats | null = null;
      let failedToOpen = false;
      try {
        dirIdentity = this.directoryIdentity(dir);
        try {
          fd = fs.openSync(temp, 'wx', 0o600);
          ownedStat = fs.fstatSync(fd, { bigint: true });
        } catch (error) {
          failedToOpen = true;
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            if (attempt < 4) continue;
          }
          throw error;
        }
        fs.writeFileSync(fd, data);
        fs.fsyncSync(fd);
        ownedStat = fs.fstatSync(fd, { bigint: true });
        fs.closeSync(fd);
        fd = null;
        withWindowsRetrySync(() => {
          this.assertOwnedTemp(temp, ownedStat!, dirIdentity!);
          fs.renameSync(temp, target);
        });
        const published = fs.lstatSync(target, { bigint: true });
        if (
          published.isSymbolicLink() ||
          !published.isFile() ||
          published.dev !== ownedStat!.dev ||
          published.ino !== ownedStat!.ino ||
          published.size !== BigInt(Buffer.byteLength(data))
        ) {
          throw new Error('Vault 文件发布后身份核验失败，已停止且不会删除未确认文件');
        }
        return;
      } catch (error) {
        if (fd !== null) {
          try {
            ownedStat = fs.fstatSync(fd, { bigint: true });
          } catch {
            // Keep the last proven identity; cleanup then fails closed.
          }
        }
        if (!failedToOpen) this.cleanupOwnedTemp(temp, ownedStat, dirIdentity);
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EEXIST' && attempt < 4) continue;
        throw error;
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
    throw new Error(`无法创建临时文件：${target}`);
  }

  /**
   * R1/P0-4: atomic exclusive publish — never exposes an empty placeholder at
   * the final path and never replaces a file that appeared after the caller's
   * existence check. The complete note is written + fsynced into a private
   * same-directory temp file, then published with `link(2)` (atomic no-replace
   * on POSIX: EEXIST when the target already exists, zero bytes ever visible
   * at the final path before the complete note is durable). Only our own temp
   * file is ever unlinked; the final path is never touched on EEXIST.
   */
  private atomicCreateExclusive(
    absPath: string,
    data: Buffer,
    beforeLink?: BeforeExclusiveNoteLink,
    afterLink?: BeforeExclusiveNoteLink
  ): void {
    const target = this.assertInside(absPath);
    const dir = path.dirname(target);
    fs.mkdirSync(dir, { recursive: true });
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      // O_EXCL reserves a unique private inode under the codebase's short
      // `.tmp-*` staging name; rename it into the dedicated exclusive-publish
      // namespace while the fd stays open so crash leftovers are identifiable.
      const staging = path.join(
        dir,
        `.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
      );
      const temp = path.join(
        dir,
        `.studydesk-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
      );
      let fd: number | null = null;
      let ownedTemp: string | null = null;
      let ownedStat: fs.BigIntStats | null = null;
      let dirIdentity: fs.BigIntStats | null = null;
      let retainOnFailure = false;
      let linkedOk = false;
      try {
        dirIdentity = this.directoryIdentity(dir);
        try {
          const initial = process.platform === 'win32' ? temp : staging;
          fd = withWindowsRetrySync(() => fs.openSync(initial, 'wx', 0o600));
          ownedTemp = initial;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            // We never obtained this name: do not unlink a pre-existing file.
            ownedTemp = null;
            lastError = error;
            continue;
          }
          throw error;
        }
        if (process.platform !== 'win32') {
          fs.renameSync(staging, temp);
          ownedTemp = temp;
        }
        fs.writeFileSync(fd, data);
        fs.fsyncSync(fd);
        const linkProofStats = fs.fstatSync(fd, { bigint: true });
        ownedStat = linkProofStats;
        if (beforeLink) {
          const stats = fs.fstatSync(fd, { bigint: true });
          if (stats.birthtimeNs <= 0n || stats.ino <= 0n) {
            throw new Error('当前文件系统无法提供独占创建所需的文件身份');
          }
          beforeLink({
            dev: stats.dev.toString(),
            ino: stats.ino.toString(),
            birthtimeNs: stats.birthtimeNs.toString(),
            fileHash: sha256Hex(data),
            tempName: path.basename(temp)
          });
          retainOnFailure = true;
        }
        fs.closeSync(fd);
        fd = null;
        try {
          // Atomic no-replace publish: fails cleanly with EEXIST if another
          // writer created the final path while we were writing the temp file.
          withWindowsRetrySync(() => {
            this.assertOwnedTemp(temp, ownedStat!, dirIdentity!);
            fs.linkSync(temp, target);
          });
          const linked = fs.lstatSync(target, { bigint: true });
          linkedOk = true;
          if (linked.isSymbolicLink() || !NotesVault.sameTempIdentity(linked, linkProofStats)) {
            throw new Error('发布目标身份与临时文件不一致，已停止且不会删除未确认文件');
          }
          if (afterLink) {
            afterLink({
              dev: linkProofStats.dev.toString(),
              ino: linkProofStats.ino.toString(),
              birthtimeNs: linkProofStats.birthtimeNs.toString(),
              fileHash: sha256Hex(data),
              tempName: path.basename(temp)
            });
          }
          this.assertOwnedTemp(temp, linkProofStats, dirIdentity);
        } catch (error) {
          if (fd !== null && !ownedStat) {
            try {
              ownedStat = fs.fstatSync(fd, { bigint: true });
            } catch {
              // Keep the last proven identity; cleanup then fails closed.
            }
          }
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'EEXIST') throw error;
          if (code === 'EPERM' || code === 'EXDEV' || code === 'ENOTSUP') {
            // Rare filesystems without hard links: fail closed. If a competing
            // target exists, report the standard conflict without overwriting.
            if (fs.existsSync(target)) {
              const conflict = new Error(`目标已存在：${target}`) as NodeJS.ErrnoException;
              conflict.code = 'EEXIST';
              throw conflict;
            }
            throw new Error(`当前文件系统不支持原子独占创建（hardlink 不可用）：${target}`);
          }
          throw error;
        }
        return;
      } finally {
        if (fd !== null) {
          try {
            fs.closeSync(fd);
          } catch {
            // best effort close
          }
        }
        // When a publish journal is used (`beforeLink`), keep the staging name
        // until the receipt is durably persisted so recovery can always prove
        // whether link(2) ever happened. Otherwise clean up as before.
        if (ownedTemp && !retainOnFailure && (!beforeLink || !linkedOk)) {
          // Clean up ONLY a temp file whose identity and parent directory we
          // can still prove are ours; never the final target.
          this.cleanupOwnedTemp(ownedTemp, ownedStat, dirIdentity);
        }
      }
    }
    throw new Error(
      `无法创建临时文件：${target}${lastError instanceof Error ? `（${lastError.message}）` : ''}`
    );
  }

  noteRelPath(
    subject: string,
    course: string,
    lesson: string,
    kind: NoteKind,
    variant = 1,
    platform: NodeJS.Platform = process.platform
  ): string {
    const kindSuffix = kind === 'other' ? '' : `-${NOTE_KIND_LABEL[kind]}`;
    const variantSuffix = variant > 1 ? `-${variant}` : '';
    const reservedBytes = Buffer.byteLength(`${variantSuffix}${kindSuffix}.md`, 'utf8');
    const s = sanitizeSegment(subject, '学科');
    const c = sanitizeSegment(course, '课程');
    const l = sanitizeSegment(lesson, '讲次', Math.max(1, MAX_SEGMENT_BYTES - reservedBytes));
    const filename = `${l}${variantSuffix}${kindSuffix}.md`;
    const directory =
      platform === 'win32'
        ? path.win32.join(this.root, 'notes', s, c)
        : path.join(this.root, 'notes', s, c);
    return path.posix.join('notes', s, c, fitWindowsFilename(directory, filename, platform));
  }

  assetRelPath(
    subject: string,
    course: string,
    assetPath: string,
    platform: NodeJS.Platform = process.platform
  ): string {
    const s = sanitizeSegment(subject, '学科');
    const c = sanitizeSegment(course, '课程');
    const parts = (assetPath ?? '')
      .replace(/\\/g, '/')
      .split('/')
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (parts.length === 0 || parts.some((part) => part === '.' || part === '..')) {
      throw new Error('图片路径不合法');
    }
    const file = parts[parts.length - 1] ?? '';
    const extensionMatch = /\.(png|jpe?g)$/i.exec(file);
    if (!extensionMatch) {
      throw new Error('只接受 png / jpg 图片');
    }
    const extension = extensionMatch[0];
    const stem = file.slice(0, file.length - extension.length);
    const maxStemBytes = Math.max(1, MAX_SEGMENT_BYTES - Buffer.byteLength(extension, 'utf8'));
    const safeFile = `${sanitizeSegment(stem, '图片文件名', maxStemBytes)}${extension}`;
    const safeParts = parts.slice(0, -1).map((part) => sanitizeSegment(part, '图片目录'));
    const directory =
      platform === 'win32'
        ? path.win32.join(this.root, 'notes', s, c, 'assets', ...safeParts, '')
        : path.join(this.root, 'notes', s, c, 'assets', ...safeParts);
    const fitted = fitWindowsFilename(directory, safeFile, platform);
    return path.posix.join('notes', s, c, 'assets', ...safeParts, fitted);
  }

  validateNoteRelPath(relPath: string): string {
    const normalized = relPath.replace(/\\/g, '/');
    if (
      normalized.startsWith('/') ||
      normalized.split('/').some((part) => part === '..' || part === '.')
    ) {
      throw new Error('笔记路径不合法');
    }
    const parts = normalized.split('/');
    if (parts.length < 4 || parts[0] !== 'notes' || !normalized.endsWith('.md')) {
      throw new Error('笔记路径必须位于 notes/<学科>/<课程>/，扩展名为 .md');
    }
    return this.assertInside(path.join(this.root, ...parts));
  }

  private checkNoteTarget(relPath: string): string {
    const target = this.validateNoteRelPath(relPath);
    let current = this.root;
    for (const part of relPath.split('/')) {
      current = path.join(current, part);
      try {
        const stat = fs.lstatSync(current);
        // Explicit symlink/junction rejection at every segment. On POSIX,
        // junction-like reparse points surface as symlinks; on Windows, an
        // unexpected type falls through as an invalid file/directory.
        if (stat.isSymbolicLink()) {
          throw new Error(`笔记路径包含符号链接：${relPath}`);
        }
        if (current === target ? !stat.isFile() : !stat.isDirectory()) {
          throw new Error(`笔记路径包含非普通文件或目录：${relPath}`);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
        throw error;
      }
    }
    return target;
  }

  private readRegularNote(absPath: string): { stat: fs.BigIntStats; buffer: Buffer } {
    const noFollow = (fs.constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
    const fd = fs.openSync(absPath, fs.constants.O_RDONLY | noFollow);
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error(`目标笔记不是普通文件：${absPath}`);
      }
      const pathStat = fs.lstatSync(absPath, { bigint: true });
      if (pathStat.isSymbolicLink() || pathStat.dev !== stat.dev || pathStat.ino !== stat.ino) {
        throw new Error('目标笔记路径在读取期间发生变化或包含符号链接');
      }
      const buffer = fs.readFileSync(fd);
      const after = fs.fstatSync(fd, { bigint: true });
      if (after.dev !== stat.dev || after.ino !== stat.ino || after.size !== stat.size) {
        throw new Error('目标笔记在读取期间发生变化');
      }
      return { stat: after, buffer };
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Safe read-only inspection of a Vault note target (never follows symlinks). */
  inspectNoteTarget(relPath: string): NoteTargetInspection {
    const normalized = relPath.replace(/\\/g, '/');
    const base: NoteTargetInspection = {
      ok: false,
      relPath: normalized,
      exists: false,
      isRegularFile: false,
      isAiDraft: false,
      meta: {}
    };
    try {
      const absPath = this.checkNoteTarget(normalized);
      let stat: fs.BigIntStats;
      try {
        stat = fs.lstatSync(absPath, { bigint: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...base, ok: true };
        throw error;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return { ...base, error: `目标笔记不是普通文件或包含符号链接：${normalized}` };
      }
      const realRoot = fs.realpathSync(this.root);
      const realTarget = fs.realpathSync(absPath);
      if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) {
        return { ...base, error: `目标笔记逃逸出 Vault：${normalized}` };
      }
      const { buffer } = this.readRegularNote(absPath);
      const content = buffer.toString('utf8');
      return {
        ok: true,
        relPath: normalized,
        exists: true,
        isRegularFile: true,
        isAiDraft: isAiDraftNoteContent(content),
        meta: parseFrontmatterFields(content),
        content,
        hash: sha256Hex(buffer)
      };
    } catch (error) {
      return {
        ...base,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }

  /**
   * Restricted read-only access for the authenticated MCP route. Uses the
   * same lexical/realpath/symlink checks as writes plus bounded raw-byte read
   * and strict UTF-8 decoding. Pagination is by Unicode code point.
   */
  readNote(request: NoteReadRequest): NoteReadResult {
    const checked = validateReaderRelPath(request?.relPath);
    if (!checked.ok) {
      return { ok: false, status: 400, code: 'INVALID_NOTE_PATH', error: checked.error };
    }
    const relPath = checked.relPath;
    if (
      request.offset !== undefined &&
      (typeof request.offset !== 'number' || !Number.isFinite(request.offset))
    ) {
      return { ok: false, status: 400, code: 'INVALID_ARGUMENT', error: 'offset 必须是数字' };
    }
    if (
      request.limit !== undefined &&
      (typeof request.limit !== 'number' || !Number.isFinite(request.limit))
    ) {
      return { ok: false, status: 400, code: 'INVALID_ARGUMENT', error: 'limit 必须是数字' };
    }
    const rawOffset = request.offset === undefined ? 0 : request.offset;
    if (!Number.isInteger(rawOffset) || rawOffset < 0) {
      return { ok: false, status: 400, code: 'INVALID_ARGUMENT', error: 'offset 必须是非负整数' };
    }
    const rawLimit = request.limit === undefined ? NOTE_READ_DEFAULT_LIMIT : Number(request.limit);
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > NOTE_READ_MAX_LIMIT) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_ARGUMENT',
        error: `limit 必须是 1-${NOTE_READ_MAX_LIMIT} 的整数`
      };
    }
    let absPath: string;
    try {
      absPath = this.checkNoteTarget(relPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return { ok: false, status: 404, code: 'NOTE_NOT_FOUND', error: '笔记不存在' };
      }
      return {
        ok: false,
        status: 400,
        code: 'INVALID_NOTE_PATH',
        error: '笔记路径不安全或包含符号链接'
      };
    }
    let canonicalRoot: string;
    try {
      canonicalRoot = fs.realpathSync(this.root);
    } catch {
      return { ok: false, status: 404, code: 'NOTE_NOT_FOUND', error: 'Vault 根目录不可访问' };
    }
    const read = readSafeRegularFile(absPath, {
      maxBytes: NOTE_READ_MAX_BYTES,
      root: this.root,
      canonicalRoot,
      allowEmpty: true
    });
    if (!read.ok) {
      if (read.reason === 'too-large') {
        return {
          ok: false,
          status: 413,
          code: 'NOTE_TOO_LARGE',
          error: '笔记超过 2 MiB 受限读取上限'
        };
      }
      if (read.reason === 'not-found') {
        return { ok: false, status: 404, code: 'NOTE_NOT_FOUND', error: '笔记不存在' };
      }
      if (read.reason === 'invalid-path' || read.reason === 'not-regular-file') {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_NOTE_PATH',
          error: '笔记路径不安全或不是普通文件'
        };
      }
      if (read.reason === 'changed') {
        return {
          ok: false,
          status: 409,
          code: 'NOTE_CHANGED',
          error: '笔记读取期间发生变化，请重试'
        };
      }
      return { ok: false, status: 500, code: 'NOTE_READ_FAILED', error: '无法读取笔记' };
    }
    let markdown: string;
    try {
      markdown = new TextDecoder('utf-8', { fatal: true }).decode(read.data);
    } catch {
      return { ok: false, status: 422, code: 'INVALID_ENCODING', error: '笔记不是有效 UTF-8 文本' };
    }
    const codePointLength = Array.from(markdown).length;
    if (rawOffset > codePointLength) {
      return { ok: false, status: 400, code: 'INVALID_ARGUMENT', error: 'offset 超出笔记长度' };
    }
    const page = pageByCodePoint(markdown, rawOffset, rawLimit);
    return {
      ok: true,
      relPath,
      markdown: page.text,
      bytes: read.data.length,
      sha256: sha256Hex(read.data),
      offset: rawOffset,
      nextOffset: page.nextOffset,
      truncated: page.nextOffset !== null
    };
  }

  /**
   * Explicit, verified replacement of an AI draft placeholder. The existing
   * file must be a regular in-Vault file whose frontmatter says
   * `organized_by: "ai-draft"`; the caller may archive it first. User-authored
   * finished notes are never overwritten here.
   */
  supersedeAiDraftNote(
    input: NoteWriteInput,
    options: {
      archive?: (backup: { relPath: string; fileHash: string; content: string }) => void;
    } = {}
  ): NoteWriteResult {
    try {
      const body = input.body ?? input.markdown ?? '';
      if (!hasNoteContent(body)) return { ok: false, error: '笔记正文不能为空' };
      const relPath = this.noteRelPath(
        input.subject,
        input.course,
        input.lesson,
        input.kind ?? 'other',
        input.variant ?? 1
      );
      const inspection = this.inspectNoteTarget(relPath);
      if (!inspection.ok) return { ok: false, error: inspection.error ?? '无法校验目标笔记' };
      if (!inspection.exists) {
        return {
          ok: false,
          conflict: true,
          path: relPath,
          existingRelPath: relPath,
          error: '目标路径没有 AI 预整理草稿，无法替换'
        };
      }
      if (!inspection.isRegularFile || !inspection.isAiDraft || inspection.content === undefined) {
        return {
          ok: false,
          conflict: true,
          path: relPath,
          existingPath: relPath,
          existingRelPath: relPath,
          existingHash: inspection.hash,
          error:
            'exists（目标路径不是 AI 预整理草稿 organized_by=ai-draft，拒绝覆盖用户手工成品笔记）'
        };
      }
      const absPath = this.checkNoteTarget(relPath);
      const original = this.readRegularNote(absPath);
      const originalHash = sha256Hex(original.buffer);
      const originalContent = original.buffer.toString('utf8');
      if (!isAiDraftNoteContent(originalContent)) {
        return {
          ok: false,
          conflict: true,
          path: relPath,
          existingPath: relPath,
          existingRelPath: relPath,
          existingHash: originalHash,
          error:
            'exists（目标路径不是 AI 预整理草稿 organized_by=ai-draft，拒绝覆盖用户手工成品笔记）'
        };
      }
      const originalBindings = parseDistillNoteBindings(originalContent);
      if (originalBindings.hasConflict) {
        return {
          ok: false,
          conflict: true,
          path: relPath,
          existingPath: relPath,
          existingRelPath: relPath,
          existingHash: originalHash,
          error: `exists（目标草稿系统绑定存在冲突，拒绝替换：${originalBindings.conflictReason ?? '绑定不一致'}）`
        };
      }
      options.archive?.({ relPath, fileHash: originalHash, content: originalContent });
      const markdown = this.composeMarkdown(input);
      const data = Buffer.from(markdown, 'utf8');
      const dir = path.dirname(absPath);
      fs.mkdirSync(dir, { recursive: true });
      const dirIdentity = this.directoryIdentity(dir);
      let tempPath: string | null = null;
      let tempStat: fs.BigIntStats | null = null;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const candidate = path.join(
          dir,
          `.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
        );
        let fd: number | null = null;
        try {
          fd = fs.openSync(candidate, 'wx', 0o600);
          tempStat = fs.fstatSync(fd, { bigint: true });
          tempPath = candidate;
          fs.writeFileSync(fd, data);
          fs.fsyncSync(fd);
          tempStat = fs.fstatSync(fd, { bigint: true });
          fs.closeSync(fd);
          fd = null;
          break;
        } catch (error) {
          if (fd !== null) {
            try {
              fs.closeSync(fd);
            } catch {
              // best effort close
            }
          }
          if (tempPath) {
            this.cleanupOwnedTemp(tempPath, tempStat, dirIdentity);
            tempPath = null;
            tempStat = null;
          }
          if ((error as NodeJS.ErrnoException).code === 'EEXIST' && attempt < 4) continue;
          throw error;
        }
      }
      if (!tempPath || !tempStat) throw new Error(`无法创建临时文件：${absPath}`);
      try {
        const current = this.readRegularNote(absPath);
        const currentHash = sha256Hex(current.buffer);
        if (
          current.stat.dev !== original.stat.dev ||
          current.stat.ino !== original.stat.ino ||
          current.stat.birthtimeNs !== original.stat.birthtimeNs ||
          currentHash !== originalHash ||
          !isAiDraftNoteContent(current.buffer.toString('utf8'))
        ) {
          throw new Error('替换期间目标 AI 草稿已发生变化，已停止且未覆盖');
        }
        this.directoryIdentity(dir, dirIdentity);
        this.assertOwnedTemp(tempPath, tempStat, dirIdentity);
        withWindowsRetrySync(() => fs.renameSync(tempPath!, absPath));
        const published = fs.lstatSync(absPath, { bigint: true });
        if (
          published.isSymbolicLink() ||
          !published.isFile() ||
          published.dev !== tempStat.dev ||
          published.ino !== tempStat.ino ||
          published.size !== BigInt(data.length)
        ) {
          throw new Error('Vault 文件发布后身份核验失败，已停止且不会删除未确认文件');
        }
        tempPath = null;
        return { ok: true, path: relPath, bytes: data.length };
      } finally {
        if (tempPath) this.cleanupOwnedTemp(tempPath, tempStat, dirIdentity);
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  composeMarkdown(input: NoteWriteInput, now = new Date()): string {
    const extra = input.extraFrontmatter ?? {};
    const lines = [
      '---',
      'studydesk: note',
      `kind: ${yaml(NOTE_KIND_LABEL[input.kind ?? 'other'])}`,
      `subject: ${yaml(input.subject)}`,
      `course: ${yaml(input.course)}`,
      `lesson: ${yaml(input.lesson)}`,
      `organized_by: ${yaml(input.organizedBy ?? 'agent')}`,
      `organized_at: ${yaml(formatLocalIso(now))}`,
      `source_material: ${yaml(input.sourceMaterial ?? 'StudyDesk 素材包')}`,
      ...Object.entries(extra).map(([key, value]) =>
        Array.isArray(value)
          ? `${key}: [${value.map((item) => yaml(item)).join(', ')}]`
          : typeof value === 'boolean'
            ? `${key}: ${value ? 'true' : 'false'}`
            : `${key}: ${yaml(value)}`
      ),
      '---',
      ''
    ];
    const body = noteBody(input.body ?? input.markdown ?? '');
    return `${lines.join('\n')}\n${body}\n`;
  }

  writeNote(
    input: NoteWriteInput,
    beforeLink?: BeforeExclusiveNoteLink,
    afterLink?: BeforeExclusiveNoteLink
  ): NoteWriteResult {
    try {
      const body = input.body ?? input.markdown ?? '';
      if (!hasNoteContent(body)) return { ok: false, error: '笔记正文不能为空' };
      const relPath = this.noteRelPath(
        input.subject,
        input.course,
        input.lesson,
        input.kind ?? 'other',
        input.variant ?? 1
      );
      const absPath = this.checkNoteTarget(relPath);
      const exists = fs.existsSync(absPath);
      const expectedHash =
        typeof input.expectedHash === 'string' && input.expectedHash.trim()
          ? input.expectedHash.trim().toLowerCase()
          : undefined;
      if (exists) {
        let existingHash: string | undefined;
        try {
          const existing = fs.readFileSync(absPath);
          existingHash = sha256Hex(existing);
          if (input.preserveDistillBinding) {
            const existingBindings = parseDistillNoteBindings(existing.toString('utf8'));
            const conflictMessage = existingBindings.hasConflict
              ? `exists（目标笔记系统绑定存在冲突，请在 Vault 中核对：${existingBindings.conflictReason ?? '绑定不一致'}）`
              : existingBindings.taskIds.length > 0
                ? 'exists（任务已有蒸馏笔记，请在 Vault 中编辑）'
                : 'exists（已有完整笔记默认不覆盖；外部无任务写入不会覆盖已有文件）';
            return {
              ok: false,
              path: relPath,
              conflict: true,
              existingPath: relPath,
              existingRelPath: relPath,
              existingHash,
              error: conflictMessage
            };
          }
        } catch (error) {
          if (input.preserveDistillBinding) throw error;
        }
        const matched = expectedHash !== undefined && expectedHash === existingHash;
        if (expectedHash !== undefined && !matched) {
          return {
            ok: false,
            path: relPath,
            conflict: true,
            existingPath: relPath,
            existingRelPath: relPath,
            existingHash,
            error: VAULT_OVERWRITE_CONFLICT_ERROR
          };
        }
        if (input.mode === 'overwrite') {
          // R1: overwriting an existing file is only allowed when the caller
          // proved it reviewed this exact revision (expectedHash bound).
          if (!matched) {
            return {
              ok: false,
              path: relPath,
              conflict: true,
              existingPath: relPath,
              existingRelPath: relPath,
              existingHash,
              error: VAULT_OVERWRITE_CONFLICT_ERROR
            };
          }
        } else if (input.overwrite !== true) {
          return {
            ok: false,
            path: relPath,
            conflict: true,
            existingPath: relPath,
            existingRelPath: relPath,
            existingHash,
            error: 'exists（已有完整笔记默认不覆盖；传 overwrite:true 与 expectedHash 才覆盖）'
          };
        }
      }
      const markdown = this.composeMarkdown(input);
      const buffer = Buffer.from(markdown, 'utf8');
      if (beforeLink && (input.mode === 'overwrite' || input.overwrite === true)) {
        return { ok: false, error: '带提交凭证的写入必须独占创建笔记' };
      }
      if (input.mode === 'overwrite' || input.overwrite === true) {
        this.atomicWrite(absPath, buffer);
      } else {
        try {
          this.atomicCreateExclusive(absPath, buffer, beforeLink, afterLink);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          let racedHash: string | undefined;
          try {
            racedHash = sha256Hex(fs.readFileSync(absPath));
          } catch {
            racedHash = undefined;
          }
          return {
            ok: false,
            path: relPath,
            conflict: true,
            existingPath: relPath,
            existingRelPath: relPath,
            ...(racedHash ? { existingHash: racedHash } : {}),
            error: 'exists（已有完整笔记默认不覆盖；传 overwrite:true 与 expectedHash 才覆盖）'
          };
        }
      }
      return { ok: true, path: relPath, bytes: Buffer.byteLength(markdown, 'utf8') };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  writeNoteAsset(input: NoteAssetInput): NoteAssetResult {
    try {
      if (!input.buffer || input.buffer.length === 0) return { ok: false, error: '图片为空' };
      if (input.buffer.length > 8 * 1024 * 1024) return { ok: false, error: '图片超过 8MB' };
      const relPath = this.assetRelPath(input.subject, input.course, input.assetPath);
      const absPath = this.assertInside(path.join(this.root, ...relPath.split('/')));
      const assertSafeComponents = (): void => {
        const rootStat = fs.lstatSync(this.root);
        if (rootStat.isSymbolicLink() || !rootStat.isDirectory())
          throw new Error('Vault 根目录不能是符号链接');
        const realRoot = fs.realpathSync(this.root);
        const parts = relPath.split('/');
        let current = this.root;
        for (let i = 0; i < parts.length; i += 1) {
          current = path.join(current, parts[i]!);
          try {
            const stat = fs.lstatSync(current);
            if (
              stat.isSymbolicLink() ||
              (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile())
            ) {
              throw new Error('图片路径包含符号链接或特殊文件');
            }
            const real = fs.realpathSync(current);
            if (real !== realRoot && !real.startsWith(`${realRoot}${path.sep}`))
              throw new Error('图片路径逃逸出 Vault');
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
        }
      };
      assertSafeComponents();
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      assertSafeComponents();
      if (!input.overwrite) {
        try {
          this.atomicCreateExclusive(absPath, input.buffer);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            return {
              ok: false,
              path: relPath,
              error: 'exists（图片已存在；传 overwrite:true 才覆盖）'
            };
          }
          throw error;
        }
      } else {
        this.atomicWrite(absPath, input.buffer);
      }
      const noteDirRel = relPath.split('/').slice(0, 3).join('/');
      const link = path.posix.relative(noteDirRel, relPath);
      return { ok: true, path: relPath, link, bytes: input.buffer.length };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private *noteFiles(dir = this.notesDir): Generator<{
    relPath: string;
    content: string;
    stat: fs.Stats;
  }> {
    let entries: fs.Dirent[];
    try {
      if (!fs.lstatSync(dir).isDirectory()) return;
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.toLowerCase() === 'assets' || entry.name.startsWith('.')) continue;
        yield* this.noteFiles(abs);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        try {
          const relPath = path.relative(this.root, abs).split(path.sep).join('/');
          yield { relPath, content: fs.readFileSync(abs, 'utf8'), stat: fs.statSync(abs) };
        } catch {
          // Notes may be moved or deleted while scanning.
        }
      }
    }
  }

  findDistillNotes(taskId: string): Array<{
    relPath: string;
    packId: string;
    packIds: string[];
    taskIds: string[];
    sourceUrls: string[];
    content: string;
    bytes: number;
    organizedBy: string;
    isAiDraft: boolean;
  }> {
    const results: Array<{
      relPath: string;
      packId: string;
      packIds: string[];
      taskIds: string[];
      sourceUrls: string[];
      content: string;
      bytes: number;
      organizedBy: string;
      isAiDraft: boolean;
    }> = [];
    for (const { relPath, content, stat } of this.noteFiles()) {
      const meta = parseFrontmatterFields(content);
      const bindings = parseDistillNoteBindings(content);
      if (bindings.isStudyDeskNote && bindings.taskIds.includes(taskId)) {
        results.push({
          relPath,
          packId: bindings.packId ?? bindings.packIds[0] ?? '',
          packIds: bindings.packIds,
          taskIds: bindings.taskIds,
          sourceUrls: bindings.sourceUrls,
          content,
          bytes: stat.size,
          organizedBy: meta.organized_by ?? '',
          isAiDraft: isAiDraftNoteContent(content)
        });
      }
    }
    return results.sort(
      (a, b) => Number(a.isAiDraft) - Number(b.isAiDraft) || a.relPath.localeCompare(b.relPath)
    );
  }

  findDistillNote(taskId: string): {
    relPath: string;
    packId: string;
    content: string;
    bytes: number;
  } | null {
    const first = this.findDistillNotes(taskId)[0];
    return first
      ? {
          relPath: first.relPath,
          packId: first.packId,
          content: first.content,
          bytes: first.bytes
        }
      : null;
  }

  listNotes(): NoteSummary[] {
    const results: NoteSummary[] = [];
    for (const { relPath, content, stat } of this.noteFiles()) {
      const parts = relPath.split('/');
      const subject = parts[1] ?? '';
      const course = parts[2] ?? '';
      const stem = path.posix.basename(relPath, '.md');
      let kind: NoteSummary['kind'] = 'other';
      let lesson = stem;
      for (const [label, value] of Object.entries(NOTE_KIND_BY_LABEL)) {
        if (stem.endsWith(`-${label}`)) {
          kind = value;
          lesson = stem.slice(0, -(label.length + 1));
          break;
        }
      }
      const meta = parseFrontmatterFields(content);
      const bindings = parseDistillNoteBindings(content);
      if (meta.kind === NOTE_KIND_LABEL.other) kind = 'other';
      else if (meta.kind && NOTE_KIND_BY_LABEL[meta.kind]) kind = NOTE_KIND_BY_LABEL[meta.kind]!;
      const heading = /^#\s+(.+)$/m.exec(content)?.[1]?.trim();
      results.push({
        relPath,
        kind,
        subject: meta.subject || subject,
        course: meta.course || course,
        lesson: meta.lesson || lesson,
        title: heading || lesson,
        bytes: stat.size,
        updatedAt: stat.mtime.toISOString(),
        ...(bindings.sourceUrls.length > 0 ? { distillSourceUrls: bindings.sourceUrls } : {})
      });
    }
    results.sort((a, b) => a.relPath.localeCompare(b.relPath));
    return results;
  }
}

const CARD_IMAGE_REF = /!\[([^\]]*)\]\(studydesk-card:([^)\s]+)((?:\s+(?:"[^"]*"|'[^']*'))?)\)/g;

function decodeCardId(raw: string): string {
  const trimmed = raw.trim();
  try {
    return decodeURIComponent(trimmed).trim();
  } catch {
    return trimmed;
  }
}

function isSafeCardId(cardId: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(cardId) && !cardId.includes('..');
}

/**
 * Rewrites foreground `![alt](studydesk-card:<cardId>)` references into valid
 * Obsidian relative links (`assets/<cardId>.<ext>`) while copying the matching
 * private-store screenshot into the vault's course `assets/` folder.
 */
export function rewriteCardImageRefs(
  vault: NotesVault,
  markdown: string,
  options: VaultCardImageRewriteOptions
): VaultCardImageRewriteResult {
  const links = new Map<string, string>();
  let rewritten = 0;
  let error: string | undefined;
  const output = markdown.replace(
    CARD_IMAGE_REF,
    (whole: string, alt: string, rawCardId: string, title = '') => {
      const cardId = decodeCardId(rawCardId);
      if (!isSafeCardId(cardId)) {
        error ??= `卡片 ID 不合法：${cardId || rawCardId}`;
        return whole;
      }
      let link = links.get(cardId);
      if (!link) {
        const asset = options.resolveCardImage(cardId);
        if (!asset) {
          error ??= `找不到卡片图片：${cardId}`;
          return whole;
        }
        if (options.dryRun) {
          link = `assets/${cardId}.${asset.extension}`;
        } else {
          const assetRelPath = vault.assetRelPath(
            options.subject,
            options.course,
            `${cardId}.${asset.extension}`
          );
          const assetAbsPath = path.join(vault.root, ...assetRelPath.split('/'));
          let previous: Buffer | null = null;
          try {
            if (fs.existsSync(assetAbsPath) && fs.statSync(assetAbsPath).isFile()) {
              previous = fs.readFileSync(assetAbsPath);
            }
          } catch {
            previous = null;
          }
          const written = vault.writeNoteAsset({
            subject: options.subject,
            course: options.course,
            assetPath: `${cardId}.${asset.extension}`,
            buffer: asset.buffer,
            overwrite: true
          });
          if (!written.ok || !written.link) {
            error ??= written.error ?? `写入卡片图片失败：${cardId}`;
            return whole;
          }
          try {
            options.onAssetWritten?.({
              relPath: written.path ?? assetRelPath,
              created: previous === null,
              previous
            });
          } catch {
            // Rollback bookkeeping must never fail the rewrite itself.
          }
          link = written.link;
        }
        links.set(cardId, link);
      }
      rewritten += 1;
      return `![${alt}](${link}${title ?? ''})`;
    }
  );
  if (error) return { ok: false, markdown, rewritten: 0, error };
  return { ok: true, markdown: output, rewritten };
}
