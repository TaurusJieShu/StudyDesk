import crypto from 'node:crypto';
import { TitleProbe, type TitleFetcher } from './titleProbe';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DESK_LIMITS,
  type DeskArchiveProjectResult,
  type DeskBatchAddDetail,
  type DeskBatchAddInput,
  type DeskBatchAddResult,
  type DeskBatchEntryInput,
  type DeskBatchOutcome,
  type DeskErrorCode,
  type DeskErrorResult,
  type DeskHideItemResult,
  type DeskItemKind,
  type DeskOpenNoteTarget,
  type DeskOpenSourceTarget,
  type DeskProjectColor,
  type DeskSaveProjectResult,
  type DeskStartDistillResult,
  type DeskStartDistillTarget,
  type DeskUpdateItemResult,
  type DeskVaultVideoListResult,
  type StudyDeskItem,
  type StudyDeskSnapshot,
  type StudyDeskSnapshotCounts,
  type StudyProject,
  type StudyProjectProgress
} from '../../shared/studyDeskHomeContract';
import type { DistillTaskStatus } from '../../shared/tasks';
import { redactUrlForLog } from '../../shared/webSourceJump';
import { sanitizeOutwardUrl, sanitizeUrlCredentialsInText } from '../../shared/url';
import { hasControlCharacters } from '../notes/obsidianUri';
import { isAllowedVideoExtension, resolveVaultHostedVideoPath } from '../notes/vaultVideoStorage';
import {
  backfillExistingDistillSources as runSchemaBackfill,
  distillTaskSourceFromRow,
  ensureStudyDeskTables,
  initStudyDeskSchema,
  isVideoDistillTask,
  runImmediate,
  taskLocalCandidatePaths,
  type BackfillDistillSourceResult,
  type DistillTaskSourceRow
} from './schema';
import {
  authorizeLocalVideoPath,
  classifyBatchTextLine,
  deriveVaultVideoRelPath,
  hashOpaqueVaultVideoId,
  isSafeVaultNoteRelPath,
  isSafeVaultVideoRelPath,
  isDouyinFeedContainerUrl,
  localVideoSourceKey,
  matchVaultDistillNote,
  normalizeLocalPath,
  parseWebSource,
  resolveLocalVideoIdentities,
  revalidateLocalVideoIdentity,
  scanVaultDistillNotes,
  type LocalVideoIdentitySuccess,
  type VaultDistillNoteBinding,
  type VaultDistillNoteIndex,
  type WebSourceParseSuccess
} from './sourceIdentity';

type Row = Record<string, unknown>;

const TASK_STATUSES: readonly DistillTaskStatus[] = [
  'queued',
  'preparing',
  'ready_for_agent',
  'distilled',
  'failed',
  'cancelled'
];
const ACTIVE_TASK_STATUSES: ReadonlySet<DistillTaskStatus> = new Set([
  'queued',
  'preparing',
  'ready_for_agent'
]);
const RETRYABLE_TASK_STATUSES: ReadonlySet<DistillTaskStatus> = new Set(['failed', 'cancelled']);
const LOCAL_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ALLOWED_UPDATE_ITEM_KEYS: ReadonlySet<string> = new Set([
  'id',
  'title',
  'projectId',
  'dueDate',
  'sortOrder',
  'todoDone',
  'todoDoneAt',
  'hidden'
]);
const ALLOWED_SAVE_PROJECT_KEYS: ReadonlySet<string> = new Set([
  'id',
  'name',
  'goal',
  'color',
  'startDate',
  'targetDate',
  'sortOrder'
]);
const ALLOWED_BATCH_KEYS: ReadonlySet<string> = new Set([
  'entries',
  'text',
  'lines',
  'projectId',
  'newProjectName',
  'dueDate',
  'vaultVideoId',
  'vaultVideoIds',
  'localPickToken',
  'localPickTokens'
]);
const ALLOWED_ENTRY_KEYS: ReadonlySet<string> = new Set([
  'kind',
  'text',
  'url',
  'title',
  'dueDate',
  'vaultVideoId',
  'localPickToken'
]);
const MAX_VAULT_LIST_ENTRIES = 20_000;
const MAX_VAULT_LIST_DEPTH = 8;
const MAX_NOTE_SCAN_FOR_LEGACY = 128;

interface ProjectRow {
  id: string;
  name: string;
  goal: string | null;
  color: number;
  start_date: string | null;
  target_date: string | null;
  sort_order: number;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

interface DeskItemRow {
  id: string;
  kind: DeskItemKind;
  title: string;
  project_id: string | null;
  source_key: string | null;
  source_url: string | null;
  local_path: string | null;
  vault_rel_path: string | null;
  relative_dir: string | null;
  sha256: string | null;
  bytes: number | null;
  task_id: string | null;
  pack_id: string | null;
  note_rel_path: string | null;
  distilled_at: string | null;
  todo_done_at: string | null;
  due_date: string | null;
  sort_order: number;
  hidden: number;
  claim_id: string | null;
  created_at: string;
  updated_at: string;
}

interface LocalPickEntry {
  senderId: string;
  paths: string[];
  rootDirName?: string;
  relativeDirs?: Record<string, string | null>;
  createdAtMs: number;
  expiresAtMs: number;
}

interface ScannedVaultVideo {
  id: string;
  displayName: string;
  relPath: string;
  absPath: string;
  bytes: number;
}

type VaultScanResult =
  { ok: true; videos: ScannedVaultVideo[] } | { ok: false; code: DeskErrorCode; error: string };

type VaultVideoDirResolution =
  | { ok: true; missing: false; rootReal: string; videosDirReal: string }
  | { ok: true; missing: true }
  | { ok: false; code: DeskErrorCode; error: string };

interface PreparedBatchEntry {
  index: number;
  kind: DeskItemKind;
  label: string | null;
  title: string | null;
  dueDate: string | null | undefined;
  web?: WebSourceParseSuccess;
  explicitTitle?: boolean;
  localPath?: string;
  expectedVaultRelPath?: string | null;
  relativeDir?: string | null;
  rootDirName?: string;
  identity?: LocalVideoIdentitySuccess;
  invalid?: { outcome: 'invalid' | 'needsVerification'; reason: string; message: string };
  sourceLine?: string;
}

type DeskBatchAddDetailInternal = DeskBatchAddDetail & { sourceLine?: string };

export type DeskMcpItem = Pick<
  StudyDeskItem,
  | 'id'
  | 'kind'
  | 'title'
  | 'projectId'
  | 'sourceUrl'
  | 'sortOrder'
  | 'dueDate'
  | 'todoDoneAt'
  | 'hidden'
  | 'status'
  | 'completed'
>;

export interface DeskInternalStartItem {
  /** Strictly sanitized outward projection (never carries raw credentials or non-allowlisted query/hash). */
  item: StudyDeskItem;
  /** Main-process-only original persisted URL (preserves params such as `?episode=22` and SPA `#/learn/...`). */
  rawSourceUrl: string | null;
  /** Main-process-only canonical source identity key (never exposed to outward MCP/HTTP/renderer DTOs). */
  canonicalSourceKey: string | null;
}

function toMcpItem(value: StudyDeskItem): DeskMcpItem {
  const sourceUrl = sanitizeOutwardUrl(value.sourceUrl);
  let title = sanitizeDerivedTitle(value.title);
  if (value.kind === 'local_video' && (path.isAbsolute(title) || /^[a-z]:[\\/]/i.test(title)))
    title = path.posix.basename(title.replace(/\\/g, '/'));
  title = sanitizeDerivedTitle(title);
  return {
    id: value.id,
    kind: value.kind,
    title,
    projectId: value.projectId,
    sourceUrl,
    sortOrder: value.sortOrder,
    dueDate: value.dueDate,
    todoDoneAt: value.todoDoneAt,
    hidden: value.hidden,
    status: value.status,
    completed: value.completed
  };
}

function outwardSourceKey(raw: string | null): string | null {
  if (!raw) return null;
  if (/^web:url:/i.test(raw) || raw.includes('://')) {
    return `web:ref:${crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32)}`;
  }
  return raw;
}

export interface DeskMcpItemInput {
  id?: string;
  kind: 'web_video' | 'todo';
  title?: string;
  sourceUrl?: string;
  projectId?: string | null;
  sortOrder?: number;
  dueDate?: string | null;
}

export interface DeskMcpItemResult {
  index: number;
  id?: string;
  outcome: DeskBatchOutcome | 'updated';
  code?: string;
  error?: string;
}

export interface StudyDeskHomeServiceOptions {
  dbPath?: string;
  db?: DatabaseSync;
  vaultRoot?: string | (() => string | null | undefined) | null;
  now?: () => Date;
  pickTokenTtlMs?: number;
  localHashConcurrency?: number;
  backfillOnInit?: boolean;
  fetcher?: TitleFetcher;
  onDeskChanged?: () => void;
}

export type DeskLocalPickConsumeResult =
  | {
      ok: true;
      paths: string[];
      expiresAt: string;
      rootDirName?: string;
      relativeDirs?: Record<string, string | null>;
    }
  | DeskErrorResult;

export interface DeskLocalPickTokenInfo {
  fileCount: number;
  expiresAt: string;
}

export interface DeskRecordDistilledCredentialInput {
  taskId: string;
  packId?: string | null;
  noteRelPath?: string | null;
  distilledAt?: string | null;
  /** When true, marks the credential as distilled; omitted infers from the task row. */
  distilled?: boolean;
  kind?: 'web_video' | 'local_video';
  sourceKey?: string | null;
  sourceUrl?: string | null;
  localPath?: string | null;
  vaultRelPath?: string | null;
  sha256?: string | null;
  bytes?: number | null;
  title?: string | null;
  projectId?: string | null;
}

export type DeskRecordDistilledCredentialResult =
  | {
      ok: true;
      itemId: string | null;
      sourceKey: string | null;
      created: boolean;
      updated: boolean;
      needsSourceLink: boolean;
      skipped: boolean;
      reason?: string;
    }
  | DeskErrorResult;

export type DeskOpenSourceResolution = { ok: true; target: DeskOpenSourceTarget } | DeskErrorResult;

export type DeskOpenNoteResolution = { ok: true; target: DeskOpenNoteTarget } | DeskErrorResult;

export type DeskStartDistillResolution =
  | { ok: true; target: DeskStartDistillTarget }
  | (DeskErrorResult & { noteRelPath?: string; noteMissing?: boolean });

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function emptyVaultDistillNoteIndex(): VaultDistillNoteIndex {
  return {
    notes: [],
    byTaskId: new Map(),
    byPackId: new Map(),
    errors: []
  };
}

class DeskOperationError extends Error {
  readonly code: DeskErrorCode;

  constructor(code: DeskErrorCode, message: string) {
    super(message);
    this.name = 'DeskOperationError';
    this.code = code;
  }
}

function hasControlOrNul(value: string): boolean {
  return value.includes('\0') || hasControlCharacters(value);
}

function errorResult(code: DeskErrorCode, error: string): DeskErrorResult {
  return { ok: false, code, error };
}

function safeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function validateId(
  value: unknown,
  label = 'ID'
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof value !== 'string') return { ok: false, error: `缺少${label}` };
  const trimmed = value.trim();
  if (!trimmed) return { ok: false, error: `缺少${label}` };
  if (trimmed.length > DESK_LIMITS.MAX_ID_CHARS || hasControlOrNul(trimmed)) {
    return { ok: false, error: `${label}格式无效` };
  }
  return { ok: true, value: trimmed };
}

function validateTitle(
  value: unknown,
  label = '标题'
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof value !== 'string') return { ok: false, error: `${label}不能为空` };
  const trimmed = value.trim();
  if (!trimmed) return { ok: false, error: `${label}不能为空` };
  if (hasControlCharacters(trimmed)) return { ok: false, error: `${label}不能包含控制字符` };
  if (Array.from(trimmed).length > DESK_LIMITS.MAX_TITLE_CHARS) {
    return { ok: false, error: `${label}过长` };
  }
  return { ok: true, value: trimmed };
}

function sanitizeDerivedTitle(raw: string, fallback = '未命名条目'): string {
  const text = sanitizeUrlCredentialsInText(raw);
  let cleaned = '';
  for (const char of text.normalize('NFC')) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 32 || (code >= 0x7f && code <= 0x9f)) continue;
    cleaned += char;
  }
  cleaned = cleaned.trim();
  if (!cleaned) return fallback;
  if (Array.from(cleaned).length <= DESK_LIMITS.MAX_TITLE_CHARS) return cleaned;
  return `${Array.from(cleaned)
    .slice(0, DESK_LIMITS.MAX_TITLE_CHARS - 1)
    .join('')}…`;
}

function normalizeOptionalDate(
  value: unknown,
  label: string
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, error: `${label}必须是 YYYY-MM-DD` };
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: null };
  const match = LOCAL_DATE_RE.exec(trimmed);
  if (!match?.[1] || !match[2] || !match[3]) {
    return { ok: false, error: `${label}必须是本地 YYYY-MM-DD 日期` };
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return { ok: false, error: `${label}不是有效的日历日期` };
  }
  return { ok: true, value: trimmed };
}

function normalizeProjectColor(
  value: unknown,
  fallback: DeskProjectColor = 0
): { ok: true; value: DeskProjectColor } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, value: fallback };
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 4) {
    return { ok: false, error: '项目颜色必须为 0-4 的整数' };
  }
  return { ok: true, value: value as DeskProjectColor };
}

function normalizeSortOrder(
  value: unknown
): { ok: true; value: number } | { ok: false; error: string } {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < -1_000_000_000 ||
    value > 1_000_000_000
  ) {
    return { ok: false, error: '排序值必须是安全整数' };
  }
  return { ok: true, value };
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function nullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function integerValue(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
}

function localizeKind(value: unknown): DeskItemKind {
  return value === 'web_video' || value === 'local_video' || value === 'todo' ? value : 'todo';
}

function toProjectRow(raw: Row): ProjectRow {
  const color = integerValue(raw.color, 0);
  return {
    id: String(raw.id ?? ''),
    name: String(raw.name ?? ''),
    goal: nullableString(raw.goal),
    color: color >= 0 && color <= 4 ? color : 0,
    start_date: nullableString(raw.start_date),
    target_date: nullableString(raw.target_date),
    sort_order: integerValue(raw.sort_order, 0),
    archived_at: nullableString(raw.archived_at),
    created_at: String(raw.created_at ?? ''),
    updated_at: String(raw.updated_at ?? '')
  };
}

function toDeskItemRow(raw: Row): DeskItemRow {
  const hidden = integerValue(raw.hidden, 0) === 1 ? 1 : 0;
  return {
    id: String(raw.id ?? ''),
    kind: localizeKind(raw.kind),
    title: String(raw.title ?? ''),
    project_id: nullableString(raw.project_id),
    source_key: nullableString(raw.source_key),
    source_url: nullableString(raw.source_url),
    local_path: nullableString(raw.local_path),
    vault_rel_path: nullableString(raw.vault_rel_path),
    relative_dir: nullableString(raw.relative_dir),
    sha256: nullableString(raw.sha256),
    bytes: nullableNumber(raw.bytes),
    task_id: nullableString(raw.task_id),
    pack_id: nullableString(raw.pack_id),
    note_rel_path: nullableString(raw.note_rel_path),
    distilled_at: nullableString(raw.distilled_at),
    todo_done_at: nullableString(raw.todo_done_at),
    due_date: nullableString(raw.due_date),
    sort_order: integerValue(raw.sort_order, 0),
    hidden,
    claim_id: nullableString(raw.claim_id),
    created_at: String(raw.created_at ?? ''),
    updated_at: String(raw.updated_at ?? '')
  };
}

function projectToModel(row: ProjectRow): StudyProject {
  return {
    id: row.id,
    name: row.name,
    goal: row.goal,
    color: row.color as DeskProjectColor,
    startDate: row.start_date,
    targetDate: row.target_date,
    sortOrder: row.sort_order,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function normalizeTaskStatus(value: unknown): DistillTaskStatus | null {
  return typeof value === 'string' && (TASK_STATUSES as readonly string[]).includes(value)
    ? (value as DistillTaskStatus)
    : null;
}

function isActiveTaskStatus(value: unknown): boolean {
  const status = normalizeTaskStatus(value);
  return status !== null && ACTIVE_TASK_STATUSES.has(status);
}

function isRetryableTaskStatus(value: unknown): boolean {
  const status = normalizeTaskStatus(value);
  return status !== null && RETRYABLE_TASK_STATUSES.has(status);
}

function sortTasksNewestFirst(tasks: DistillTaskSourceRow[]): DistillTaskSourceRow[] {
  return [...tasks].sort((left, right) => {
    const byUpdated = right.updatedAt.localeCompare(left.updatedAt);
    if (byUpdated !== 0) return byUpdated;
    const byCreated = right.createdAt.localeCompare(left.createdAt);
    if (byCreated !== 0) return byCreated;
    return right.id.localeCompare(left.id);
  });
}

function uniqueTasks(
  tasks: Array<DistillTaskSourceRow | null | undefined>
): DistillTaskSourceRow[] {
  const seen = new Set<string>();
  const out: DistillTaskSourceRow[] = [];
  for (const task of tasks) {
    if (!task || !task.id || seen.has(task.id)) continue;
    seen.add(task.id);
    out.push(task);
  }
  return out;
}

function validLocalSha(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(trimmed) ? trimmed : null;
}

function validPositiveInteger(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return null;
  return value;
}

function safeBasenameForLabel(filePath: string): string {
  return path.basename(filePath);
}

function fileStemForTitle(filePath: string): string {
  const ext = path.extname(filePath);
  const stem = path.basename(filePath, ext);
  return sanitizeDerivedTitle(stem || path.basename(filePath), '本地视频');
}

function isStrictlyInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative !== '' &&
    !path.isAbsolute(relative) &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`)
  );
}

function batchFailure(code: DeskErrorCode, error: string): DeskBatchAddResult {
  return {
    ok: false,
    code,
    error,
    added: 0,
    skippedDistilled: 0,
    skippedDuplicate: 0,
    linkedExisting: 0,
    invalid: 0,
    needsVerification: 0,
    details: []
  };
}

function batchDetail(
  index: number,
  outcome: DeskBatchOutcome,
  kind: DeskItemKind | null,
  title: string | null,
  label: string | null,
  reason: string,
  message: string,
  extra: Partial<DeskBatchAddDetail> & { sourceLine?: string } = {}
): DeskBatchAddDetailInternal {
  return { index, outcome, kind, title, label, reason, message, ...extra };
}

function finalizeBatchResult(details: DeskBatchAddDetailInternal[]): DeskBatchAddResult {
  const result: DeskBatchAddResult = {
    ok: true,
    added: 0,
    skippedDistilled: 0,
    skippedDuplicate: 0,
    linkedExisting: 0,
    invalid: 0,
    needsVerification: 0,
    details
  };
  for (const detail of details) {
    switch (detail.outcome) {
      case 'added':
        result.added += 1;
        break;
      case 'skippedDistilled':
        result.skippedDistilled += 1;
        break;
      case 'skippedDuplicate':
        result.skippedDuplicate += 1;
        break;
      case 'linkedExisting':
        result.linkedExisting += 1;
        break;
      case 'invalid':
        result.invalid += 1;
        break;
      case 'needsVerification':
        result.needsVerification += 1;
        break;
    }
  }
  return result;
}

function requestVaultRootOf(
  option: string | (() => string | null | undefined) | null | undefined
): string | null {
  if (typeof option === 'string') {
    const trimmed = option.trim();
    return trimmed || null;
  }
  if (typeof option === 'function') {
    try {
      const value = option();
      return typeof value === 'string' && value.trim() ? value.trim() : null;
    } catch {
      return null;
    }
  }
  return null;
}

function resolveVaultVideoDirs(vaultDir: string | null): VaultVideoDirResolution {
  if (!vaultDir || typeof vaultDir !== 'string' || !vaultDir.trim()) {
    return { ok: false, code: 'INVALID_INPUT', error: '未配置 Vault 根目录' };
  }
  const trimmed = vaultDir.trim();
  if (!path.isAbsolute(trimmed) || hasControlCharacters(trimmed)) {
    return { ok: false, code: 'INVALID_INPUT', error: 'Vault 根目录路径无效' };
  }
  let rootReal: string;
  try {
    rootReal = normalizeLocalPath(fs.realpathSync(trimmed));
    const rootStat = fs.lstatSync(rootReal, { bigint: true });
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return { ok: false, code: 'INVALID_INPUT', error: 'Vault 根目录不是有效目录' };
    }
  } catch {
    return { ok: false, code: 'INVALID_INPUT', error: 'Vault 根目录不存在或无法访问' };
  }
  let current = rootReal;
  for (const segment of ['media', 'videos']) {
    const next = path.join(current, segment);
    let before: fs.BigIntStats;
    try {
      before = fs.lstatSync(next, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ok: true, missing: true };
      }
      return { ok: false, code: 'VALIDATION_FAILED', error: 'Vault 媒体目录无法访问' };
    }
    if (before.isSymbolicLink() || !before.isDirectory()) {
      return {
        ok: false,
        code: 'VALIDATION_FAILED',
        error: 'Vault 媒体目录不能是符号链接或非目录'
      };
    }
    let real: string;
    try {
      real = normalizeLocalPath(fs.realpathSync(next));
    } catch {
      return { ok: false, code: 'VALIDATION_FAILED', error: 'Vault 媒体目录无法访问' };
    }
    if (!isStrictlyInside(rootReal, real)) {
      return { ok: false, code: 'VALIDATION_FAILED', error: 'Vault 媒体目录逃逸到 Vault 外' };
    }
    let after: fs.BigIntStats;
    try {
      after = fs.lstatSync(next, { bigint: true });
    } catch {
      return { ok: false, code: 'VALIDATION_FAILED', error: 'Vault 媒体目录无法访问' };
    }
    if (
      after.isSymbolicLink() ||
      !after.isDirectory() ||
      after.dev !== before.dev ||
      after.ino !== before.ino
    ) {
      return { ok: false, code: 'VALIDATION_FAILED', error: 'Vault 媒体目录校验期间发生变化' };
    }
    current = real;
  }
  return { ok: true, missing: false, rootReal, videosDirReal: current };
}

function scanVaultVideoDirectory(vaultDir: string | null): VaultScanResult {
  const resolved = resolveVaultVideoDirs(vaultDir);
  if (!resolved.ok) return resolved;
  if (resolved.missing) return { ok: true, videos: [] };
  const videosDirReal = resolved.videosDirReal;
  const videos: ScannedVaultVideo[] = [];
  let scannedEntries = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_VAULT_LIST_DEPTH || scannedEntries >= MAX_VAULT_LIST_ENTRIES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      scannedEntries += 1;
      if (scannedEntries > MAX_VAULT_LIST_ENTRIES) return;
      if (entry.name.startsWith('.')) continue;
      const abs = path.join(dir, entry.name);
      let before: fs.BigIntStats;
      try {
        before = fs.lstatSync(abs, { bigint: true });
      } catch {
        continue;
      }
      if (before.isSymbolicLink()) continue;
      if (before.isDirectory()) {
        let realDir: string;
        try {
          realDir = normalizeLocalPath(fs.realpathSync(abs));
        } catch {
          continue;
        }
        if (!isStrictlyInside(videosDirReal, realDir)) continue;
        let after: fs.BigIntStats;
        try {
          after = fs.lstatSync(abs, { bigint: true });
        } catch {
          continue;
        }
        if (
          after.isSymbolicLink() ||
          !after.isDirectory() ||
          after.dev !== before.dev ||
          after.ino !== before.ino
        ) {
          continue;
        }
        walk(realDir, depth + 1);
        continue;
      }
      if (!before.isFile() || before.size <= 0n) continue;
      if (before.size > BigInt(Number.MAX_SAFE_INTEGER)) continue;
      if (!isAllowedVideoExtension(abs)) continue;
      let realFile: string;
      try {
        realFile = normalizeLocalPath(fs.realpathSync(abs));
      } catch {
        continue;
      }
      if (!isStrictlyInside(videosDirReal, realFile)) continue;
      let after: fs.BigIntStats;
      try {
        after = fs.lstatSync(realFile, { bigint: true });
      } catch {
        continue;
      }
      if (
        after.isSymbolicLink() ||
        !after.isFile() ||
        after.dev !== before.dev ||
        after.ino !== before.ino ||
        after.size !== before.size ||
        after.size <= 0n
      ) {
        continue;
      }
      const relative = path.relative(videosDirReal, realFile);
      if (
        !relative ||
        path.isAbsolute(relative) ||
        relative === '..' ||
        relative.startsWith(`..${path.sep}`)
      ) {
        continue;
      }
      const parts = relative.split(path.sep);
      if (parts.some((part) => !part || part === '.' || part === '..')) continue;
      const displayName = parts.join('/');
      videos.push({
        id: hashOpaqueVaultVideoId(displayName),
        displayName,
        relPath: `media/videos/${displayName}`,
        absPath: realFile,
        bytes: Number(after.size)
      });
    }
  };
  walk(videosDirReal, 0);
  videos.sort((left, right) => left.displayName.localeCompare(right.displayName));
  return { ok: true, videos };
}

/**
 * Backend engine for the 「研习案头」 home refactor. All database writes are
 * synchronous short transactions; streaming hashes are always computed before
 * opening a transaction, and file identity is re-proved inside the transaction
 * immediately before insert/restore.
 */
export class StudyDeskHomeService {
  readonly dbPath: string;
  private db: DatabaseSync | null = null;
  private readonly externalDb: DatabaseSync | null;
  private readonly ownsDb: boolean;
  private readonly vaultRootOption: string | (() => string | null | undefined) | null;
  private readonly now: () => Date;
  private readonly pickTokenTtlMs: number;
  private readonly localHashConcurrency: number;
  private readonly backfillOnInit: boolean;
  private readonly titleProbe: TitleProbe;
  private readonly onDeskChanged?: () => void;
  private readonly legacyTitleAttempts = new Set<string>();
  private legacyTitlesPending = 0;
  private readonly legacyProbeBacklog: Array<{ id: string; url: string; title: string }> = [];
  private titleNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pickTokens = new Map<string, LocalPickEntry>();
  private readonly legacyLocalTaskHashes = new Map<string, { sha256: string; bytes: number }>();
  private legacyReconcileInFlight: Promise<void> | null = null;
  private initialized = false;

  constructor(options: StudyDeskHomeServiceOptions | string) {
    const config: StudyDeskHomeServiceOptions =
      typeof options === 'string' ? { dbPath: options } : options;
    this.titleProbe = new TitleProbe(config.fetcher);
    this.onDeskChanged = config.onDeskChanged;
    this.externalDb = config.db ?? null;
    this.ownsDb = this.externalDb === null;
    if (this.externalDb) {
      this.dbPath = config.dbPath ?? ':memory:';
      this.db = this.externalDb;
    } else {
      if (!config.dbPath || !config.dbPath.trim()) {
        throw new Error('StudyDeskHomeService requires dbPath or db');
      }
      this.dbPath = config.dbPath === ':memory:' ? ':memory:' : path.resolve(config.dbPath);
    }
    this.vaultRootOption = config.vaultRoot ?? null;
    this.now = config.now ?? (() => new Date());
    const ttl = Number(config.pickTokenTtlMs ?? DESK_LIMITS.LOCAL_PICK_TOKEN_TTL_MS);
    this.pickTokenTtlMs = Number.isFinite(ttl) && ttl > 0 ? Math.floor(ttl) : 120_000;
    const concurrency = Number(config.localHashConcurrency ?? 2);
    this.localHashConcurrency = Number.isFinite(concurrency)
      ? Math.max(1, Math.min(4, Math.floor(concurrency)))
      : 2;
    this.backfillOnInit = config.backfillOnInit !== false;
  }

  init(): void {
    if (this.initialized) return;
    if (this.externalDb) {
      this.db = this.externalDb;
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
      ensureStudyDeskTables(this.db);
    } else if (!this.db) {
      if (this.dbPath !== ':memory:') {
        fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
      }
      this.db = new DatabaseSync(this.dbPath);
      initStudyDeskSchema(this.db);
    } else {
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
      ensureStudyDeskTables(this.db);
    }
    this.initialized = true;
    if (this.backfillOnInit) {
      this.backfillExistingDistillSources();
      // Legacy external local files have no recorded digest yet; hash them
      // off the startup path and cache/record their trusted identities.
      void this.reconcileLegacyLocalVideoTasks();
    }
  }

  close(): void {
    if (this.titleNoticeTimer) {
      clearTimeout(this.titleNoticeTimer);
      this.titleNoticeTimer = null;
    }
    this.legacyProbeBacklog.length = 0;
    if (this.ownsDb) {
      try {
        this.db?.close();
      } catch {
        // ignore
      }
      this.db = null;
    }
    this.initialized = false;
  }

  private database(): DatabaseSync {
    if (!this.initialized) this.init();
    if (!this.db) throw new Error('StudyDeskHomeService is not initialized');
    return this.db;
  }

  private getVaultRoot(): string | null {
    return requestVaultRootOf(this.vaultRootOption);
  }

  private nowIso(): string {
    return this.now().toISOString();
  }

  private loadTaskRows(db: DatabaseSync): DistillTaskSourceRow[] {
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'distill_tasks'")
      .get();
    if (!table) return [];
    const rows = db.prepare('SELECT * FROM distill_tasks').all() as Row[];
    return rows.map(distillTaskSourceFromRow);
  }

  private loadTaskRowById(db: DatabaseSync, taskId: string): DistillTaskSourceRow | null {
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'distill_tasks'")
      .get();
    if (!table) return null;
    const row = db.prepare('SELECT * FROM distill_tasks WHERE id = ?').get(taskId) as
      Row | undefined;
    return row ? distillTaskSourceFromRow(row) : null;
  }

  private buildTaskIndexes(tasks: DistillTaskSourceRow[]): {
    byId: Map<string, DistillTaskSourceRow>;
    web: Map<string, DistillTaskSourceRow[]>;
    local: Map<string, DistillTaskSourceRow[]>;
  } {
    const byId = new Map<string, DistillTaskSourceRow>();
    const web = new Map<string, DistillTaskSourceRow[]>();
    const local = new Map<string, DistillTaskSourceRow[]>();
    for (const task of tasks) {
      if (task.id) byId.set(task.id, task);
      if (!isVideoDistillTask(task)) continue;
      if (task.kind === 'web_distill') {
        const parsed = parseWebSource(task.sourceUrl);
        if (!parsed.ok) continue;
        const list = web.get(parsed.sourceKey) ?? [];
        list.push(task);
        web.set(parsed.sourceKey, list);
      } else if (task.kind === 'local_video') {
        let sha = validLocalSha(task.vaultVideoSha256);
        if (!sha) sha = this.legacyLocalTaskHashes.get(task.id)?.sha256 ?? null;
        if (!sha) continue;
        const list = local.get(sha) ?? [];
        list.push(task);
        local.set(sha, list);
      }
    }
    return { byId, web, local };
  }

  backfillExistingDistillSources(): BackfillDistillSourceResult {
    return runSchemaBackfill(this.database(), {
      now: this.now,
      vaultRoot: this.getVaultRoot()
    });
  }

  private hydrateItem(
    row: DeskItemRow,
    projects: Map<string, ProjectRow>,
    tasks: Map<string, DistillTaskSourceRow>,
    noteIndex: VaultDistillNoteIndex
  ): StudyDeskItem {
    const project = row.project_id ? (projects.get(row.project_id) ?? null) : null;
    const safeTitle = sanitizeDerivedTitle(row.title);
    if (row.kind === 'todo') {
      return {
        id: row.id,
        kind: 'todo',
        title: safeTitle,
        projectId: row.project_id,
        projectName: project?.name ?? null,
        projectColor: project ? (project.color as DeskProjectColor) : null,
        projectArchived: project?.archived_at != null,
        sourceKey: null,
        sourceUrl: null,
        localPath: null,
        vaultRelPath: null,
        relativeDir: null,
        sha256: null,
        bytes: null,
        taskId: null,
        packId: null,
        noteRelPath: null,
        distilledAt: null,
        todoDoneAt: row.todo_done_at,
        dueDate: row.due_date,
        sortOrder: row.sort_order,
        hidden: row.hidden === 1,
        claimId: row.claim_id,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        status: row.todo_done_at ? 'todo_done' : 'todo_open',
        linkedTaskStatus: null,
        linkedTaskError: null,
        completed: row.todo_done_at !== null,
        noteMissing: false,
        noteConflict: false
      };
    }

    const linkedRaw = row.task_id ? tasks.get(row.task_id) : undefined;
    const linkedTask = linkedRaw && isVideoDistillTask(linkedRaw) ? linkedRaw : null;
    const linkedTaskStatus = linkedTask ? normalizeTaskStatus(linkedTask.status) : null;
    const effectivePackId = linkedTask?.packId ?? row.pack_id;
    const noteMatch = matchVaultDistillNote(noteIndex, {
      taskId: row.task_id,
      packId: effectivePackId
    });
    const note = noteMatch.status === 'verified' ? noteMatch.note : null;
    const noteConflict = noteMatch.status === 'conflict';
    const taskDistilled = linkedTaskStatus === 'distilled';
    const persistedDistilled = row.distilled_at !== null;
    const distilledEvidence = persistedDistilled || taskDistilled || note !== null;

    let status: StudyDeskItem['status'];
    if (noteConflict) status = 'video_distilled_conflict';
    else if (distilledEvidence && note) status = 'video_distilled';
    else if (distilledEvidence) status = 'video_distilled_note_missing';
    else if (linkedTaskStatus === 'queued') status = 'video_queued';
    else if (linkedTaskStatus === 'preparing') status = 'video_preparing';
    else if (linkedTaskStatus === 'ready_for_agent') status = 'video_ready_for_agent';
    else if (linkedTaskStatus === 'failed') status = 'video_failed';
    else if (linkedTaskStatus === 'cancelled') status = 'video_cancelled';
    else status = 'video_waiting';

    const noteMissing = distilledEvidence && !note && !noteConflict;
    const completed = status === 'video_distilled';
    const derivedDistilledAt =
      row.distilled_at ??
      (taskDistilled && linkedTask ? linkedTask.updatedAt || null : null) ??
      (note ? new Date(note.mtimeMs).toISOString() : null);

    return {
      id: row.id,
      kind: row.kind,
      title: safeTitle,
      projectId: row.project_id,
      projectName: project?.name ?? null,
      projectColor: project ? (project.color as DeskProjectColor) : null,
      projectArchived: project?.archived_at != null,
      sourceKey: outwardSourceKey(row.source_key),
      sourceUrl: sanitizeOutwardUrl(row.source_url),
      localPath: row.local_path,
      vaultRelPath: row.vault_rel_path,
      relativeDir: row.relative_dir,
      sha256: row.sha256,
      bytes: row.bytes,
      taskId: row.task_id,
      packId: effectivePackId,
      noteRelPath: note?.relPath ?? null,
      distilledAt: derivedDistilledAt,
      todoDoneAt: null,
      dueDate: row.due_date,
      sortOrder: row.sort_order,
      hidden: row.hidden === 1,
      claimId: row.claim_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      status,
      linkedTaskStatus,
      linkedTaskError: linkedTaskStatus === 'failed' ? (linkedTask?.error ?? null) : null,
      completed,
      noteMissing,
      noteConflict
    };
  }

  getSnapshot(): StudyDeskSnapshot {
    const db = this.database();
    const generatedAt = this.nowIso();
    const projectRows = (
      db
        .prepare(
          'SELECT * FROM study_projects ORDER BY (archived_at IS NOT NULL) ASC, sort_order ASC, created_at ASC, id ASC'
        )
        .all() as Row[]
    ).map(toProjectRow);
    const itemRows = (
      db
        .prepare(
          'SELECT * FROM study_desk_items WHERE hidden = 0 ORDER BY sort_order ASC, created_at DESC, id ASC'
        )
        .all() as Row[]
    ).map(toDeskItemRow);
    this.queueLegacyBilibiliTitles(itemRows);
    const taskRows = this.loadTaskRows(db);
    const taskById = new Map<string, DistillTaskSourceRow>();
    for (const task of taskRows) {
      if (task.id) taskById.set(task.id, task);
    }
    const projectMap = new Map<string, ProjectRow>();
    for (const project of projectRows) projectMap.set(project.id, project);
    const noteIndex = scanVaultDistillNotes(this.getVaultRoot());
    const items = itemRows.map((row) => this.hydrateItem(row, projectMap, taskById, noteIndex));
    const legacyGapRow = db
      .prepare(
        "SELECT COUNT(*) AS count FROM study_desk_items WHERE hidden = 1 AND claim_id = 'needs_source_link'"
      )
      .get() as Row | undefined;
    const legacyGapCount = integerValue(legacyGapRow?.count, 0);

    const counts: StudyDeskSnapshotCounts = {
      visibleItems: items.length,
      openTodos: items.filter((item) => item.kind === 'todo' && !item.completed).length,
      confirmedVideos: items.filter((item) => item.kind !== 'todo' && item.completed).length,
      missingNotes: items.filter((item) => item.noteMissing).length,
      noteConflicts: items.filter((item) => item.noteConflict).length,
      unprojected: items.filter((item) => item.projectId === null).length
    };

    const progressByProject = new Map<string, { total: number; done: number }>();
    for (const item of items) {
      if (!item.projectId) continue;
      const bucket = progressByProject.get(item.projectId) ?? { total: 0, done: 0 };
      bucket.total += 1;
      if (item.completed) bucket.done += 1;
      progressByProject.set(item.projectId, bucket);
    }

    const projects: StudyProjectProgress[] = [];
    const archivedProjects: StudyProject[] = [];
    for (const project of projectRows) {
      const base = projectToModel(project);
      if (project.archived_at) {
        archivedProjects.push(base);
        continue;
      }
      const bucket = progressByProject.get(project.id) ?? { total: 0, done: 0 };
      projects.push({
        ...base,
        totalCount: bucket.total,
        doneCount: bucket.done,
        progress: bucket.total > 0 ? bucket.done / bucket.total : 0
      });
    }
    return {
      generatedAt,
      projects,
      archivedProjects,
      items,
      counts,
      warnings: [
        ...noteIndex.errors,
        ...(legacyGapCount > 0
          ? [`有 ${legacyGapCount} 条历史完成凭据缺少来源身份，需人工关联`]
          : [])
      ]
    };
  }

  listProjects(
    input: { includeArchived?: boolean } = {}
  ): { ok: true; projects: StudyProject[] } | DeskErrorResult {
    if (input.includeArchived !== undefined && typeof input.includeArchived !== 'boolean')
      return errorResult('INVALID_INPUT', '项目筛选无效');
    const rows = this.database()
      .prepare(
        'SELECT * FROM study_projects ORDER BY (archived_at IS NOT NULL), sort_order, created_at, id'
      )
      .all() as Row[];
    return {
      ok: true,
      projects: rows
        .map(toProjectRow)
        .filter((row) => input.includeArchived || !row.archived_at)
        .map(projectToModel)
    };
  }

  upsertProject(input: unknown): DeskSaveProjectResult {
    return this.saveProject(input);
  }

  listItems(
    input: {
      projectId?: string | null;
      kind?: DeskItemKind;
      hidden?: boolean | null;
      completed?: boolean;
    } = {}
  ): { ok: true; items: DeskMcpItem[] } | DeskErrorResult {
    if (
      (input.projectId != null && !validateId(input.projectId, '项目 ID').ok) ||
      (input.kind !== undefined && !['web_video', 'local_video', 'todo'].includes(input.kind)) ||
      (input.hidden !== undefined && input.hidden !== null && typeof input.hidden !== 'boolean') ||
      (input.completed !== undefined && typeof input.completed !== 'boolean')
    )
      return errorResult('INVALID_INPUT', '条目筛选无效');
    const db = this.database();
    const projects = new Map(
      (db.prepare('SELECT * FROM study_projects').all() as Row[])
        .map(toProjectRow)
        .map((row) => [row.id, row] as const)
    );
    const tasks = new Map(this.loadTaskRows(db).map((task) => [task.id, task] as const));
    const notes = scanVaultDistillNotes(this.getVaultRoot());
    const rows = (
      db
        .prepare('SELECT * FROM study_desk_items ORDER BY sort_order, created_at DESC, id')
        .all() as Row[]
    ).map(toDeskItemRow);
    const hidden = input.hidden === undefined ? false : input.hidden;
    const items = rows
      .filter(
        (row) =>
          (hidden === null || (row.hidden === 1) === hidden) &&
          (input.projectId === undefined || row.project_id === input.projectId) &&
          (input.kind === undefined || row.kind === input.kind)
      )
      .map((row) => this.hydrateItem(row, projects, tasks, notes))
      .filter((item) => input.completed === undefined || item.completed === input.completed)
      .map(toMcpItem);
    return { ok: true, items };
  }

  private findStartItemRow(input: {
    itemId?: unknown;
    sourceKey?: unknown;
  }): { ok: true; row: DeskItemRow | null } | DeskErrorResult {
    const idRaw = input?.itemId;
    const sourceKeyRaw = input?.sourceKey;
    let row: Row | undefined;
    if (idRaw !== undefined) {
      const checked = validateId(idRaw, '条目 ID');
      if (!checked.ok) return errorResult('INVALID_INPUT', checked.error);
      row = this.database()
        .prepare('SELECT * FROM study_desk_items WHERE id = ? LIMIT 1')
        .get(checked.value) as Row | undefined;
    } else if (typeof sourceKeyRaw === 'string') {
      const sourceKey = sourceKeyRaw.trim();
      if (
        !sourceKey ||
        sourceKey.length > 8192 ||
        hasControlCharacters(sourceKey) ||
        !/^web:(?:bvid:.+|url:.+)$/.test(sourceKey)
      ) {
        return errorResult('INVALID_INPUT', '来源标识无效');
      }
      // Hidden items still carry the same source_key, so prefer a visible row
      // and keep this lookup read-only: the caller decides whether the hidden
      // row should be restored.
      row = this.database()
        .prepare(
          "SELECT * FROM study_desk_items WHERE source_key = ? AND kind = 'web_video' ORDER BY hidden ASC, updated_at DESC LIMIT 1"
        )
        .get(sourceKey) as Row | undefined;
    } else {
      return errorResult('INVALID_INPUT', '缺少条目 ID 或来源标识');
    }
    return { ok: true, row: row ? toDeskItemRow(row) : null };
  }

  private hydrateStartItemRow(deskRow: DeskItemRow): StudyDeskItem {
    const db = this.database();
    const projects = new Map<string, ProjectRow>();
    if (deskRow.project_id) {
      const projectRow = db
        .prepare('SELECT * FROM study_projects WHERE id = ?')
        .get(deskRow.project_id) as Row | undefined;
      if (projectRow) {
        const project = toProjectRow(projectRow);
        projects.set(project.id, project);
      }
    }
    const tasks = new Map<string, DistillTaskSourceRow>();
    if (deskRow.task_id) {
      const linked = this.loadTaskRowById(db, deskRow.task_id);
      if (linked) tasks.set(linked.id, linked);
    }
    const notes = scanVaultDistillNotes(this.getVaultRoot());
    return this.hydrateItem(deskRow, projects, tasks, notes);
  }

  /**
   * Issue #23 read-only lookup for the authenticated MCP start route: exact
   * item id (including hidden/todo/local so callers can reject precisely) or
   * exact persisted web sourceKey. It never mutates rows or probes URLs.
   * Returned `item` is strictly sanitized for outward use.
   */
  lookupStartItem(input: {
    itemId?: unknown;
    sourceKey?: unknown;
  }): { ok: true; item: StudyDeskItem | null } | DeskErrorResult {
    try {
      const found = this.findStartItemRow(input);
      if (!found.ok) return found;
      if (!found.row) return { ok: true, item: null };
      return { ok: true, item: this.hydrateStartItemRow(found.row) };
    } catch (error) {
      return errorResult('INTERNAL_ERROR', safeErrorMessage(error));
    }
  }

  /**
   * Main-process-only lookup preserving the raw persisted source URL and
   * canonical source key for locking, dedupe, download startup, and task
   * rebinding (so non-allowlisted query/hash params like `?episode=22` and
   * `#/learn/...` are not lost). Never expose `rawSourceUrl` or
   * `canonicalSourceKey` to outward API, MCP, or renderer DTOs.
   */
  lookupStartItemInternal(input: {
    itemId?: unknown;
    sourceKey?: unknown;
  }): { ok: true; result: DeskInternalStartItem | null } | DeskErrorResult {
    try {
      const found = this.findStartItemRow(input);
      if (!found.ok) return found;
      if (!found.row) return { ok: true, result: null };
      const deskRow = found.row;
      const item = this.hydrateStartItemRow(deskRow);
      let canonicalSourceKey = deskRow.source_key;
      if (deskRow.kind === 'web_video' && !canonicalSourceKey && deskRow.source_url) {
        const parsed = parseWebSource(deskRow.source_url);
        if (parsed.ok) canonicalSourceKey = parsed.sourceKey;
      }
      return {
        ok: true,
        result: {
          item,
          rawSourceUrl: deskRow.source_url,
          canonicalSourceKey
        }
      };
    } catch (error) {
      return errorResult('INTERNAL_ERROR', safeErrorMessage(error));
    }
  }

  private orderedVisibleIds(db: DatabaseSync): string[] {
    return (
      db
        .prepare(
          'SELECT id FROM study_desk_items WHERE hidden = 0 ORDER BY sort_order, created_at DESC, id'
        )
        .all() as Row[]
    ).map((row) => String(row.id));
  }

  private numberVisibleIds(db: DatabaseSync, ids: string[]): void {
    const update = db.prepare('UPDATE study_desk_items SET sort_order = ? WHERE id = ?');
    ids.forEach((id, index) => update.run(index, id));
  }

  reorderItems(input: { itemIds: string[] }): { ok: true; itemIds: string[] } | DeskErrorResult {
    if (
      !input ||
      !Array.isArray(input.itemIds) ||
      input.itemIds.length === 0 ||
      input.itemIds.some((id) => !validateId(id, '条目 ID').ok) ||
      new Set(input.itemIds).size !== input.itemIds.length
    )
      return errorResult('INVALID_INPUT', '排序条目无效');
    return runImmediate(this.database(), (db) => {
      const ordered = this.orderedVisibleIds(db);
      const selected = new Set(input.itemIds);
      if (input.itemIds.some((id) => !ordered.includes(id)))
        return errorResult('ITEM_NOT_FOUND', '排序条目不存在或已隐藏');
      let next = 0;
      const reordered = ordered.map((id) => (selected.has(id) ? input.itemIds[next++]! : id));
      this.numberVisibleIds(db, reordered);
      return { ok: true as const, itemIds: [...input.itemIds] };
    });
  }

  async upsertItems(input: {
    items: DeskMcpItemInput[];
  }): Promise<
    { ok: true; results: DeskMcpItemResult[]; createdProjectId?: string | null } | DeskErrorResult
  > {
    if (
      !input ||
      !Array.isArray(input.items) ||
      input.items.length === 0 ||
      input.items.length > DESK_LIMITS.MAX_BATCH_ENTRIES
    )
      return errorResult('INVALID_INPUT', '批量条目数量无效');
    try {
      const db = this.database();
      const noteIndex = input.items.every((entry) => isPlainObject(entry) && entry.kind === 'todo')
        ? emptyVaultDistillNoteIndex()
        : scanVaultDistillNotes(this.getVaultRoot());
      const queuedTitles: Array<{ id: string; url: string; title: string }> = [];
      const result = runImmediate(db, (tx) => {
        const results: DeskMcpItemResult[] = [];
        const seenSources = new Set<string>();
        const autoGroupIds: string[] = [];
        const positions: Array<{ id: string; order: number }> = [];
        for (let index = 0; index < input.items.length; index++) {
          const entry = input.items[index];
          const reject = (message: string, code = 'INVALID_INPUT') =>
            results.push({ index, outcome: 'invalid', code, error: message });
          if (
            !isPlainObject(entry) ||
            Object.keys(entry).some(
              (key) =>
                !['id', 'kind', 'title', 'sourceUrl', 'projectId', 'sortOrder', 'dueDate'].includes(
                  key
                )
            ) ||
            (entry.kind !== 'web_video' && entry.kind !== 'todo')
          ) {
            reject('条目格式无效');
            continue;
          }
          if (entry.id !== undefined && !validateId(entry.id, '条目 ID').ok) {
            reject('条目 ID 无效');
            continue;
          }
          if (entry.title !== undefined && !validateTitle(entry.title).ok) {
            reject('标题无效');
            continue;
          }
          if (
            entry.kind === 'todo' &&
            entry.id === undefined &&
            (typeof entry.title !== 'string' || !entry.title.trim())
          ) {
            reject('Todo 必须提供标题');
            continue;
          }
          if (entry.dueDate !== undefined && !normalizeOptionalDate(entry.dueDate, '期限').ok) {
            reject('期限无效');
            continue;
          }
          if (
            entry.sortOrder !== undefined &&
            (!normalizeSortOrder(entry.sortOrder).ok || entry.sortOrder < 0)
          ) {
            reject('排序无效');
            continue;
          }
          if (entry.projectId !== undefined && entry.projectId !== null) {
            if (!validateId(entry.projectId, '项目 ID').ok) {
              reject('项目 ID 无效');
              continue;
            }
            const project = tx
              .prepare('SELECT archived_at FROM study_projects WHERE id = ?')
              .get(entry.projectId) as Row | undefined;
            if (!project || project.archived_at) {
              reject('项目不存在或已归档', project ? 'PROJECT_ARCHIVED' : 'PROJECT_NOT_FOUND');
              continue;
            }
          }
          let existing = entry.id
            ? (tx.prepare('SELECT * FROM study_desk_items WHERE id = ?').get(entry.id) as
                Row | undefined)
            : undefined;
          if (entry.id && !existing) {
            reject('条目不存在', 'ITEM_NOT_FOUND');
            continue;
          }
          let web: WebSourceParseSuccess | undefined;
          if (entry.kind === 'web_video') {
            if (typeof entry.sourceUrl !== 'string') {
              reject('网页视频必须提供来源');
              continue;
            }
            const parsed = parseWebSource(entry.sourceUrl);
            if (!parsed.ok) {
              reject(parsed.message, 'INVALID_URL');
              continue;
            }
            web = parsed;
            if (seenSources.has(parsed.sourceKey)) {
              results.push({ index, outcome: 'skippedDuplicate' });
              continue;
            }
            if (
              existing &&
              (existing.kind !== 'web_video' || existing.source_key !== parsed.sourceKey)
            ) {
              reject('条目与来源身份不匹配');
              continue;
            }
            seenSources.add(parsed.sourceKey);
            if (!existing)
              existing = tx
                .prepare('SELECT * FROM study_desk_items WHERE source_key = ?')
                .get(parsed.sourceKey) as Row | undefined;
          } else if (existing && existing.kind !== 'todo') {
            reject('条目类型不匹配');
            continue;
          }
          if (existing && entry.kind === 'todo') {
            const update = this.updateItem(
              {
                id: existing.id,
                ...(entry.title !== undefined ? { title: entry.title } : {}),
                ...(entry.projectId !== undefined ? { projectId: entry.projectId } : {}),
                ...(entry.dueDate !== undefined ? { dueDate: entry.dueDate } : {})
              },
              noteIndex
            );
            if (!update.ok) {
              reject(update.error, update.code);
              continue;
            }
            results.push({ index, id: update.item.id, outcome: 'updated' });
            if (entry.sortOrder !== undefined && !update.item.hidden)
              positions.push({ id: update.item.id, order: entry.sortOrder });
            continue;
          }
          const prepared: PreparedBatchEntry = {
            index,
            kind: entry.kind,
            title: entry.title?.trim() ?? web?.label ?? null,
            label: web ? redactUrlForLog(web.sourceUrl) : null,
            dueDate: entry.dueDate,
            web,
            explicitTitle: entry.title !== undefined
          };
          const projectId =
            entry.projectId !== undefined
              ? entry.projectId
              : existing
                ? nullableString(existing.project_id)
                : null;
          const detail = this.writePreparedBatch(
            tx,
            [prepared],
            projectId,
            undefined,
            noteIndex
          )[0]!;
          if (
            detail.outcome === 'invalid' ||
            detail.outcome === 'needsVerification' ||
            detail.outcome === 'skippedDistilled'
          ) {
            results.push({
              index,
              ...(detail.itemId && detail.outcome !== 'skippedDistilled'
                ? { id: detail.itemId }
                : {}),
              outcome: detail.outcome,
              error: detail.message
            });
            continue;
          }
          const id = detail.itemId!;
          if (existing) {
            const update = this.updateItem(
              {
                id,
                ...(entry.title !== undefined ? { title: entry.title } : {}),
                ...(entry.projectId !== undefined ? { projectId: entry.projectId } : {}),
                ...(entry.dueDate !== undefined ? { dueDate: entry.dueDate } : {})
              },
              noteIndex
            );
            if (!update.ok) {
              reject(update.error, update.code);
              continue;
            }
          }
          const newlyVisible = !existing || detail.reason === 'restored_hidden_item';
          const qualifiesForAutoGrouping = !existing && detail.outcome === 'added';
          if (
            entry.kind === 'web_video' &&
            qualifiesForAutoGrouping &&
            entry.projectId === undefined
          )
            autoGroupIds.push(id);
          if (entry.sortOrder !== undefined) positions.push({ id, order: entry.sortOrder });
          if (web && newlyVisible && entry.title === undefined)
            queuedTitles.push({ id, url: web.sourceUrl, title: web.label });
          results.push({
            index,
            id,
            outcome: existing && !newlyVisible ? 'updated' : detail.outcome
          });
        }
        let createdProjectId: string | null = null;
        if (autoGroupIds.length > 3) {
          const project = this.saveProject({ name: '未命名项目' });
          if (!project.ok) throw new DeskOperationError(project.code, project.error);
          createdProjectId = project.project.id;
          for (const id of autoGroupIds)
            tx.prepare('UPDATE study_desk_items SET project_id = ? WHERE id = ?').run(
              createdProjectId,
              id
            );
        }
        if (positions.length) {
          const ids = this.orderedVisibleIds(tx);
          const offsets = new Map<number, number>();
          for (const position of positions) {
            const old = ids.indexOf(position.id);
            if (old < 0) continue;
            ids.splice(old, 1);
            const offset = offsets.get(position.order) ?? 0;
            ids.splice(Math.min(position.order + offset, ids.length), 0, position.id);
            offsets.set(position.order, offset + 1);
          }
          this.numberVisibleIds(tx, ids);
        }
        return { ok: true as const, results, createdProjectId };
      });
      for (const title of queuedTitles) this.queueTitle(title.id, title.url, title.title);
      return result;
    } catch (error) {
      return error instanceof DeskOperationError
        ? errorResult(error.code, error.message)
        : errorResult('INTERNAL_ERROR', safeErrorMessage(error));
    }
  }

  saveProject(input: unknown): DeskSaveProjectResult {
    try {
      if (!isPlainObject(input)) return errorResult('INVALID_INPUT', '项目参数无效');
      if (Object.keys(input).some((key) => !ALLOWED_SAVE_PROJECT_KEYS.has(key))) {
        return errorResult('INVALID_INPUT', '项目包含不允许更新的字段');
      }
      let id: string | undefined;
      if (input.id !== undefined) {
        const checked = validateId(input.id, '项目 ID');
        if (!checked.ok) return errorResult('INVALID_INPUT', checked.error);
        id = checked.value;
      }
      if (typeof input.name !== 'string') return errorResult('INVALID_INPUT', '项目名称不能为空');
      const name = input.name.trim();
      if (!name) return errorResult('INVALID_INPUT', '项目名称不能为空');
      if (hasControlCharacters(name))
        return errorResult('INVALID_INPUT', '项目名称不能包含控制字符');
      if (Array.from(name).length > DESK_LIMITS.MAX_PROJECT_NAME_CHARS) {
        return errorResult('INVALID_INPUT', '项目名称过长');
      }

      let goal: string | null | undefined;
      if (input.goal !== undefined) {
        if (input.goal === null) goal = null;
        else if (typeof input.goal === 'string') {
          if (input.goal.includes('\0'))
            return errorResult('INVALID_INPUT', '项目目标包含非法字符');
          const trimmed = input.goal.trim();
          if (Array.from(trimmed).length > DESK_LIMITS.MAX_PROJECT_GOAL_CHARS) {
            return errorResult('INVALID_INPUT', '项目目标过长');
          }
          goal = trimmed || null;
        } else {
          return errorResult('INVALID_INPUT', '项目目标格式无效');
        }
      }

      let startDate: string | null | undefined;
      if (input.startDate !== undefined) {
        const parsed = normalizeOptionalDate(input.startDate, '开始日期');
        if (!parsed.ok) return errorResult('VALIDATION_FAILED', parsed.error);
        startDate = parsed.value;
      }
      let targetDate: string | null | undefined;
      if (input.targetDate !== undefined) {
        const parsed = normalizeOptionalDate(input.targetDate, '目标日期');
        if (!parsed.ok) return errorResult('VALIDATION_FAILED', parsed.error);
        targetDate = parsed.value;
      }
      let sortOrder: number | undefined;
      if (input.sortOrder !== undefined) {
        const parsed = normalizeSortOrder(input.sortOrder);
        if (!parsed.ok) return errorResult('INVALID_INPUT', parsed.error);
        sortOrder = parsed.value;
      }

      const stored = runImmediate(this.database(), (db) => {
        const stamp = this.nowIso();
        if (id) {
          const existingRaw = db.prepare('SELECT * FROM study_projects WHERE id = ?').get(id) as
            Row | undefined;
          if (!existingRaw) {
            return { ok: false as const, code: 'PROJECT_NOT_FOUND' as const, error: '项目不存在' };
          }
          const existing = toProjectRow(existingRaw);
          const colorResult = normalizeProjectColor(
            input.color,
            existing.color as DeskProjectColor
          );
          if (!colorResult.ok) {
            return {
              ok: false as const,
              code: 'VALIDATION_FAILED' as const,
              error: colorResult.error
            };
          }
          const nextStart = startDate === undefined ? existing.start_date : startDate;
          const nextTarget = targetDate === undefined ? existing.target_date : targetDate;
          if (nextStart && nextTarget && nextStart > nextTarget) {
            return {
              ok: false as const,
              code: 'VALIDATION_FAILED' as const,
              error: '开始日期不能晚于目标日期'
            };
          }
          const nextGoal = goal === undefined ? existing.goal : goal;
          const nextSort = sortOrder === undefined ? existing.sort_order : sortOrder;
          db.prepare(
            `UPDATE study_projects SET
               name = ?, goal = ?, color = ?, start_date = ?, target_date = ?, sort_order = ?,
               updated_at = ?
             WHERE id = ?`
          ).run(name, nextGoal, colorResult.value, nextStart, nextTarget, nextSort, stamp, id);
          const row = db.prepare('SELECT * FROM study_projects WHERE id = ?').get(id) as Row;
          return { ok: true as const, project: projectToModel(toProjectRow(row)) };
        }

        const colorResult = normalizeProjectColor(input.color, 0);
        if (!colorResult.ok) {
          return {
            ok: false as const,
            code: 'VALIDATION_FAILED' as const,
            error: colorResult.error
          };
        }
        const nextStart = startDate ?? null;
        const nextTarget = targetDate ?? null;
        if (nextStart && nextTarget && nextStart > nextTarget) {
          return {
            ok: false as const,
            code: 'VALIDATION_FAILED' as const,
            error: '开始日期不能晚于目标日期'
          };
        }
        let nextSort = sortOrder;
        if (nextSort === undefined) {
          const row = db
            .prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM study_projects')
            .get() as Row | undefined;
          nextSort = integerValue(row?.next_order, 0);
        }
        const newId = `proj_${crypto.randomBytes(8).toString('hex')}`;
        db.prepare(
          `INSERT INTO study_projects (
             id, name, goal, color, start_date, target_date, sort_order, archived_at,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
        ).run(
          newId,
          name,
          goal ?? null,
          colorResult.value,
          nextStart,
          nextTarget,
          nextSort,
          stamp,
          stamp
        );
        const row = db.prepare('SELECT * FROM study_projects WHERE id = ?').get(newId) as Row;
        return { ok: true as const, project: projectToModel(toProjectRow(row)) };
      });
      if (!stored.ok) return errorResult(stored.code, stored.error);
      return { ok: true, project: stored.project };
    } catch (error) {
      return errorResult('INTERNAL_ERROR', safeErrorMessage(error));
    }
  }

  archiveProject(input: string | { projectId: string }): DeskArchiveProjectResult {
    try {
      const rawId = typeof input === 'string' ? input : isPlainObject(input) ? input.projectId : '';
      const checked = validateId(rawId, '项目 ID');
      if (!checked.ok) return errorResult('INVALID_INPUT', checked.error);
      const projectId = checked.value;
      const stored = runImmediate(this.database(), (db) => {
        const existingRaw = db
          .prepare('SELECT * FROM study_projects WHERE id = ?')
          .get(projectId) as Row | undefined;
        if (!existingRaw) {
          return { ok: false as const, code: 'PROJECT_NOT_FOUND' as const, error: '项目不存在' };
        }
        const stamp = this.nowIso();
        if (!nullableString(existingRaw.archived_at)) {
          db.prepare('UPDATE study_projects SET archived_at = ?, updated_at = ? WHERE id = ?').run(
            stamp,
            stamp,
            projectId
          );
        }
        const row = db.prepare('SELECT * FROM study_projects WHERE id = ?').get(projectId) as Row;
        return { ok: true as const, project: projectToModel(toProjectRow(row)) };
      });
      if (!stored.ok) return errorResult(stored.code, stored.error);
      return { ok: true, project: stored.project };
    } catch (error) {
      return errorResult('INTERNAL_ERROR', safeErrorMessage(error));
    }
  }

  updateItem(input: unknown, noteIndexInput?: VaultDistillNoteIndex): DeskUpdateItemResult {
    try {
      if (!isPlainObject(input)) return errorResult('INVALID_INPUT', '条目更新参数无效');
      if (Object.keys(input).some((key) => !ALLOWED_UPDATE_ITEM_KEYS.has(key))) {
        return errorResult('INVALID_INPUT', '仅允许更新标题、项目、期限、排序或完成状态');
      }
      const idCheck = validateId(input.id, '条目 ID');
      if (!idCheck.ok) return errorResult('INVALID_INPUT', idCheck.error);
      const id = idCheck.value;

      let title: string | undefined;
      if (input.title !== undefined) {
        const checked = validateTitle(input.title);
        if (!checked.ok) return errorResult('VALIDATION_FAILED', checked.error);
        title = sanitizeDerivedTitle(checked.value);
      }
      let projectId: string | null | undefined;
      if (input.projectId !== undefined) {
        if (input.projectId === null || input.projectId === '') projectId = null;
        else {
          const checked = validateId(input.projectId, '项目 ID');
          if (!checked.ok) return errorResult('INVALID_INPUT', checked.error);
          projectId = checked.value;
        }
      }
      let dueDate: string | null | undefined;
      if (input.dueDate !== undefined) {
        const parsed = normalizeOptionalDate(input.dueDate, '期限');
        if (!parsed.ok) return errorResult('VALIDATION_FAILED', parsed.error);
        dueDate = parsed.value;
      }
      let sortOrder: number | undefined;
      if (input.sortOrder !== undefined) {
        const parsed = normalizeSortOrder(input.sortOrder);
        if (!parsed.ok) return errorResult('INVALID_INPUT', parsed.error);
        sortOrder = parsed.value;
      }
      if (input.todoDone !== undefined && typeof input.todoDone !== 'boolean') {
        return errorResult('INVALID_INPUT', 'todoDone 必须是布尔值');
      }
      if (input.hidden !== undefined && typeof input.hidden !== 'boolean')
        return errorResult('INVALID_INPUT', 'hidden 必须是布尔值');
      if (input.todoDoneAt !== undefined && input.todoDoneAt !== null) {
        const value = input.todoDoneAt;
        const match =
          typeof value === 'string'
            ? /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.exec(
                value
              )
            : null;
        if (
          !match ||
          !normalizeOptionalDate(match[1], '完成日期').ok ||
          Number(match[2]) > 23 ||
          Number(match[3]) > 59 ||
          Number(match[4]) > 59 ||
          (match[5] !== 'Z' &&
            (Number(match[5]!.slice(1, 3)) > 23 || Number(match[5]!.slice(4, 6)) > 59)) ||
          !Number.isFinite(Date.parse(value as string))
        )
          return errorResult('VALIDATION_FAILED', '完成时间必须是有效 ISO 时间');
      }
      if (input.todoDoneAt !== undefined && input.todoDone !== undefined)
        return errorResult('INVALID_INPUT', '完成时间参数冲突');

      const updated = runImmediate(this.database(), (db) => {
        const existingRaw = db.prepare('SELECT * FROM study_desk_items WHERE id = ?').get(id) as
          Row | undefined;
        if (!existingRaw) {
          return { ok: false as const, code: 'ITEM_NOT_FOUND' as const, error: '条目不存在' };
        }
        const existing = toDeskItemRow(existingRaw);
        if (projectId) {
          const project = db.prepare('SELECT * FROM study_projects WHERE id = ?').get(projectId) as
            Row | undefined;
          if (!project) {
            return { ok: false as const, code: 'PROJECT_NOT_FOUND' as const, error: '项目不存在' };
          }
          if (nullableString(project.archived_at)) {
            return { ok: false as const, code: 'PROJECT_ARCHIVED' as const, error: '项目已归档' };
          }
        }
        if (
          (input.todoDone !== undefined || input.todoDoneAt !== undefined) &&
          existing.kind !== 'todo'
        ) {
          return {
            ok: false as const,
            code: 'VALIDATION_FAILED' as const,
            error: '仅 Todo 条目支持勾选完成'
          };
        }
        if (existing.hidden === 1 && input.hidden === false && existing.kind !== 'todo') {
          const tasks = new Map(this.loadTaskRows(db).map((task) => [task.id, task] as const));
          const item = this.hydrateItem(
            existing,
            new Map(),
            tasks,
            noteIndexInput ?? scanVaultDistillNotes(this.getVaultRoot())
          );
          if (
            item.status.startsWith('video_distilled') ||
            existing.claim_id === 'credential' ||
            existing.claim_id === 'needs_source_link'
          )
            return errorResult('ALREADY_DISTILLED', '不能恢复已蒸馏凭证');
        }
        const stamp = this.nowIso();
        const updates: Array<[string, string | number | null]> = [];
        if (title !== undefined) updates.push(['title', title]);
        if (projectId !== undefined) updates.push(['project_id', projectId]);
        if (dueDate !== undefined) updates.push(['due_date', dueDate]);
        if (sortOrder !== undefined) updates.push(['sort_order', sortOrder]);
        if (input.hidden !== undefined) updates.push(['hidden', input.hidden ? 1 : 0]);
        if (input.todoDoneAt !== undefined)
          updates.push(['todo_done_at', input.todoDoneAt as string | null]);
        if (input.todoDone !== undefined) {
          const doneAt = input.todoDone ? (existing.todo_done_at ?? stamp) : null;
          updates.push(['todo_done_at', doneAt]);
        }
        if (updates.length > 0) {
          const setSql = updates.map(([column]) => `${column} = ?`).join(', ');
          db.prepare(`UPDATE study_desk_items SET ${setSql}, updated_at = ? WHERE id = ?`).run(
            ...updates.map(([, value]) => value),
            stamp,
            id
          );
        }
        const row = db.prepare('SELECT * FROM study_desk_items WHERE id = ?').get(id) as Row;
        return { ok: true as const, row: toDeskItemRow(row) };
      });
      if (!updated.ok) return errorResult(updated.code, updated.error);
      const projectRows = (
        this.database().prepare('SELECT * FROM study_projects').all() as Row[]
      ).map(toProjectRow);
      const projectMap = new Map(projectRows.map((project) => [project.id, project]));
      const taskMap = new Map(
        this.loadTaskRows(this.database()).map((task) => [task.id, task] as const)
      );
      const item = this.hydrateItem(
        updated.row,
        projectMap,
        taskMap,
        noteIndexInput ?? scanVaultDistillNotes(this.getVaultRoot())
      );
      return { ok: true, item };
    } catch (error) {
      return errorResult('INTERNAL_ERROR', safeErrorMessage(error));
    }
  }

  updateMcpItem(input: unknown): { ok: true; item: DeskMcpItem } | DeskErrorResult {
    if (!isPlainObject(input)) return errorResult('INVALID_INPUT', '条目参数无效');
    if (
      input.sortOrder !== undefined &&
      (!normalizeSortOrder(input.sortOrder).ok || (input.sortOrder as number) < 0)
    )
      return errorResult('INVALID_INPUT', '排序无效');
    return runImmediate(this.database(), (db) => {
      const updated = this.updateItem(input);
      if (!updated.ok) return updated;
      if (input.sortOrder === undefined || updated.item.hidden)
        return { ok: true as const, item: toMcpItem(updated.item) };
      const ids = this.orderedVisibleIds(db).filter((id) => id !== updated.item.id);
      ids.splice(Math.min(input.sortOrder as number, ids.length), 0, updated.item.id);
      this.numberVisibleIds(db, ids);
      const refreshed = this.listItems({ hidden: null });
      if (!refreshed.ok) return refreshed;
      return {
        ok: true as const,
        item: refreshed.items.find((item) => item.id === updated.item.id)!
      };
    });
  }

  hideItem(itemId: unknown): DeskHideItemResult {
    try {
      const checked = validateId(itemId, '条目 ID');
      if (!checked.ok) return errorResult('INVALID_INPUT', checked.error);
      const id = checked.value;
      const result = runImmediate(this.database(), (db) => {
        const existing = db.prepare('SELECT id FROM study_desk_items WHERE id = ?').get(id);
        if (!existing) return { ok: false as const, error: '条目不存在' };
        db.prepare('UPDATE study_desk_items SET hidden = 1, updated_at = ? WHERE id = ?').run(
          this.nowIso(),
          id
        );
        return { ok: true as const };
      });
      if (!result.ok) return errorResult('ITEM_NOT_FOUND', result.error);
      return { ok: true, itemId: id };
    } catch (error) {
      return errorResult('INTERNAL_ERROR', safeErrorMessage(error));
    }
  }

  issueLocalPickToken(
    senderId: string,
    verifiedPaths: readonly string[],
    directory?: { rootDirName: string; relativeDirs: Record<string, string | null> }
  ): string | null {
    try {
      if (typeof senderId !== 'string' || !senderId.trim()) return null;
      const sender = senderId.trim();
      if (sender.length > DESK_LIMITS.MAX_ID_CHARS || hasControlCharacters(sender)) return null;
      if (!Array.isArray(verifiedPaths) || verifiedPaths.length === 0) return null;
      if (
        verifiedPaths.length >
        (directory ? DESK_LIMITS.MAX_BATCH_ENTRIES : DESK_LIMITS.MAX_PICK_PATHS)
      )
        return null;
      this.pruneExpiredPickTokens();
      const authorized: string[] = [];
      const seen = new Set<string>();
      for (const candidate of verifiedPaths) {
        const checked = authorizeLocalVideoPath(candidate);
        if (!checked.ok) return null;
        if (seen.has(checked.path)) continue;
        seen.add(checked.path);
        authorized.push(checked.path);
      }
      if (authorized.length === 0) return null;
      const token = `deskpick_${crypto.randomBytes(32).toString('base64url')}`;
      const nowMs = this.now().getTime();
      this.pickTokens.set(token, {
        senderId: sender,
        paths: authorized,
        ...directory,
        createdAtMs: nowMs,
        expiresAtMs: nowMs + this.pickTokenTtlMs
      });
      return token;
    } catch {
      return null;
    }
  }

  getLocalPickTokenInfo(token: string): DeskLocalPickTokenInfo | null {
    if (typeof token !== 'string' || !token) return null;
    const entry = this.pickTokens.get(token);
    if (!entry) return null;
    if (entry.expiresAtMs <= this.now().getTime()) {
      this.pickTokens.delete(token);
      return null;
    }
    return {
      fileCount: entry.paths.length,
      expiresAt: new Date(entry.expiresAtMs).toISOString()
    };
  }

  /** Read-only preflight: validates sender and expiry without consuming a token. */
  private peekLocalPickToken(senderId: string, rawToken: unknown): number | null {
    if (typeof rawToken !== 'string' || !rawToken.trim()) return null;
    const entry = this.pickTokens.get(rawToken.trim());
    if (!entry) return null;
    if (entry.senderId !== senderId) return null;
    if (entry.expiresAtMs <= this.now().getTime()) return null;
    return entry.paths.length;
  }

  consumeLocalPickToken(senderId: string, token: string): DeskLocalPickConsumeResult {
    const sender = typeof senderId === 'string' ? senderId.trim() : '';
    if (!sender || typeof token !== 'string' || !token.trim()) {
      return errorResult('INVALID_PICK_TOKEN', '本地视频授权令牌无效或不属于当前窗口');
    }
    const entry = this.pickTokens.get(token.trim());
    if (!entry) {
      return errorResult('INVALID_PICK_TOKEN', '本地视频授权令牌无效或已使用');
    }
    if (entry.senderId !== sender) {
      return errorResult('INVALID_PICK_TOKEN', '本地视频授权令牌不属于当前发送者');
    }
    this.pickTokens.delete(token.trim());
    if (entry.expiresAtMs <= this.now().getTime()) {
      return errorResult('PICK_TOKEN_EXPIRED', '本地视频授权令牌已过期，请重新选择');
    }
    return {
      ok: true,
      paths: [...entry.paths],
      rootDirName: entry.rootDirName,
      relativeDirs: entry.relativeDirs,
      expiresAt: new Date(entry.expiresAtMs).toISOString()
    };
  }

  private pruneExpiredPickTokens(): void {
    const nowMs = this.now().getTime();
    for (const [token, entry] of this.pickTokens.entries()) {
      if (entry.expiresAtMs <= nowMs) this.pickTokens.delete(token);
    }
  }

  listVaultVideos(vaultDir?: string | null): DeskVaultVideoListResult {
    const scanned = scanVaultVideoDirectory(
      vaultDir === undefined || vaultDir === null ? this.getVaultRoot() : vaultDir
    );
    if (!scanned.ok) return errorResult(scanned.code, scanned.error);
    return {
      ok: true,
      videos: scanned.videos.map((video) => ({ id: video.id, displayName: video.displayName }))
    };
  }

  private async reconcileLegacyLocalVideoTasks(): Promise<void> {
    if (this.legacyReconcileInFlight) {
      await this.legacyReconcileInFlight;
      return;
    }
    const flight = this.runLegacyLocalVideoReconcile().catch(() => undefined);
    this.legacyReconcileInFlight = flight;
    try {
      await flight;
    } finally {
      if (this.legacyReconcileInFlight === flight) this.legacyReconcileInFlight = null;
    }
  }

  private async runLegacyLocalVideoReconcile(): Promise<void> {
    const db = this.database();
    const tasks = this.loadTaskRows(db);
    const pending = tasks.filter(
      (task) =>
        task.kind === 'local_video' &&
        isVideoDistillTask(task) &&
        !validLocalSha(task.vaultVideoSha256) &&
        !this.legacyLocalTaskHashes.has(task.id)
    );
    if (pending.length === 0) return;
    const vaultRoot = this.getVaultRoot();
    const candidates: Array<{
      task: DistillTaskSourceRow;
      path: string;
      vaultRelHint: string | null;
    }> = [];
    for (const task of pending.slice(0, MAX_NOTE_SCAN_FOR_LEGACY)) {
      let candidate: string | null = null;
      if (task.vaultVideoRelPath && vaultRoot) {
        const resolved = resolveVaultHostedVideoPath(vaultRoot, task.vaultVideoRelPath);
        if (resolved.ok && resolved.exists) candidate = resolved.absPath;
      }
      if (!candidate) {
        candidate = taskLocalCandidatePaths(task).find((entry) => path.isAbsolute(entry)) ?? null;
      }
      if (!candidate) {
        continue;
      }
      candidates.push({ task, path: candidate, vaultRelHint: task.vaultVideoRelPath });
    }
    if (candidates.length === 0) return;
    const identities = await resolveLocalVideoIdentities(
      candidates.map((entry) => entry.path),
      { vaultRoot, concurrency: this.localHashConcurrency }
    );
    const noteIndex = scanVaultDistillNotes(vaultRoot);
    const credentialInputs: DeskRecordDistilledCredentialInput[] = [];
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index]!;
      const identity = identities[index];
      if (!identity?.ok) {
        continue;
      }
      if (
        candidate.vaultRelHint &&
        identity.vaultRelPath !== normalizeVaultRelInput(candidate.vaultRelHint)
      ) {
        continue;
      }
      this.legacyLocalTaskHashes.set(candidate.task.id, {
        sha256: identity.sha256,
        bytes: identity.bytes
      });
      const noteMatch = matchVaultDistillNote(noteIndex, {
        taskId: candidate.task.id,
        packId: candidate.task.packId
      });
      const noteVerified = noteMatch.status === 'verified' ? noteMatch.note : null;
      const distilled = candidate.task.status === 'distilled' || noteVerified !== null;
      if (!distilled) continue;
      credentialInputs.push({
        taskId: candidate.task.id,
        packId: candidate.task.packId,
        noteRelPath: noteVerified?.relPath ?? null,
        distilled: true,
        distilledAt:
          candidate.task.status === 'distilled'
            ? candidate.task.updatedAt || this.nowIso()
            : new Date(noteVerified?.mtimeMs ?? this.now().getTime()).toISOString(),
        kind: 'local_video',
        title:
          candidate.task.title || candidate.task.lesson || fileStemForTitle(identity.localPath),
        sha256: identity.sha256,
        bytes: identity.bytes,
        localPath: identity.localPath,
        vaultRelPath: identity.vaultRelPath
      });
    }
    if (credentialInputs.length > 0) {
      runImmediate(db, () => {
        for (const input of credentialInputs) {
          this.recordDistilledCredential(input);
        }
      });
    }
  }

  private consumeTokenAsEntries(
    senderId: string,
    token: unknown,
    title: string | null,
    dueDate: string | null | undefined,
    prepared: PreparedBatchEntry[]
  ): void {
    const normalizedToken = typeof token === 'string' ? token.trim() : '';
    if (!normalizedToken) {
      prepared.push({
        index: 0,
        kind: 'local_video',
        label: '本地视频',
        title,
        dueDate,
        invalid: {
          outcome: 'invalid',
          reason: 'invalid_pick_token',
          message: '缺少本地视频授权令牌，请重新选择本地视频'
        }
      });
      return;
    }
    const consumed = this.consumeLocalPickToken(senderId, normalizedToken);
    if (!consumed.ok) {
      prepared.push({
        index: 0,
        kind: 'local_video',
        label: '本地视频',
        title,
        dueDate,
        invalid: {
          outcome: 'invalid',
          reason:
            consumed.code === 'PICK_TOKEN_EXPIRED' ? 'pick_token_expired' : 'invalid_pick_token',
          message: consumed.error
        }
      });
      return;
    }
    for (const verifiedPath of consumed.paths) {
      const derivedTitle =
        title && consumed.paths.length === 1 ? title : fileStemForTitle(verifiedPath);
      prepared.push({
        index: 0,
        kind: 'local_video',
        label: safeBasenameForLabel(verifiedPath),
        title: derivedTitle,
        dueDate,
        localPath: verifiedPath,
        relativeDir: consumed.relativeDirs?.[verifiedPath] ?? null,
        rootDirName: consumed.rootDirName
      });
    }
  }

  private async prepareBatchEntries(
    input: DeskBatchAddInput,
    senderId: string
  ): Promise<
    | {
        ok: true;
        prepared: PreparedBatchEntry[];
        projectId: string | null;
        defaultDueDate: string | null | undefined;
      }
    | { ok: false; code: DeskErrorCode; error: string }
  > {
    if (!isPlainObject(input))
      return { ok: false, code: 'INVALID_INPUT', error: '批量录入参数无效' };
    if (Object.keys(input).some((key) => !ALLOWED_BATCH_KEYS.has(key))) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        error: '批量录入不接受路径、哈希或完成态等客户端字段'
      };
    }
    let projectId: string | null = null;
    if (input.projectId !== undefined && input.projectId !== null && input.projectId !== '') {
      const checked = validateId(input.projectId, '项目 ID');
      if (!checked.ok) return { ok: false, code: 'INVALID_INPUT', error: checked.error };
      projectId = checked.value;
    }
    let defaultDueDate: string | null | undefined;
    if (input.dueDate !== undefined) {
      const parsed = normalizeOptionalDate(input.dueDate, '期限');
      if (!parsed.ok) return { ok: false, code: 'VALIDATION_FAILED', error: parsed.error };
      defaultDueDate = parsed.value;
    }
    if (input.text !== undefined) {
      if (typeof input.text !== 'string') {
        return { ok: false, code: 'INVALID_INPUT', error: '粘贴文本必须是字符串' };
      }
      if (Buffer.byteLength(input.text, 'utf8') > DESK_LIMITS.MAX_TEXT_BYTES) {
        return { ok: false, code: 'INVALID_INPUT', error: '粘贴文本过长' };
      }
    }
    if (input.lines !== undefined) {
      if (!Array.isArray(input.lines) || input.lines.some((line) => typeof line !== 'string')) {
        return { ok: false, code: 'INVALID_INPUT', error: '逐行文本格式无效' };
      }
      if (input.lines.length > DESK_LIMITS.MAX_PASTED_LINES) {
        return { ok: false, code: 'INVALID_INPUT', error: '粘贴行数过多' };
      }
    }
    if (input.entries !== undefined) {
      if (!Array.isArray(input.entries) || input.entries.length > DESK_LIMITS.MAX_BATCH_ENTRIES) {
        return { ok: false, code: 'INVALID_INPUT', error: '批量条目数量无效' };
      }
      for (const rawEntry of input.entries) {
        if (!isPlainObject(rawEntry)) {
          return { ok: false, code: 'INVALID_INPUT', error: '批量条目格式无效' };
        }
        if (Object.keys(rawEntry).some((key) => !ALLOWED_ENTRY_KEYS.has(key))) {
          return {
            ok: false,
            code: 'INVALID_INPUT',
            error: '批量条目不接受路径、哈希或完成态等客户端字段'
          };
        }
      }
    }
    if (input.vaultVideoIds !== undefined) {
      if (
        !Array.isArray(input.vaultVideoIds) ||
        input.vaultVideoIds.length > DESK_LIMITS.MAX_BATCH_ENTRIES ||
        input.vaultVideoIds.some((id) => typeof id !== 'string')
      ) {
        return { ok: false, code: 'INVALID_INPUT', error: 'Vault 视频标识列表无效' };
      }
    }
    if (input.localPickTokens !== undefined) {
      if (
        !Array.isArray(input.localPickTokens) ||
        input.localPickTokens.length > DESK_LIMITS.MAX_PICK_PATHS ||
        input.localPickTokens.some((token) => typeof token !== 'string')
      ) {
        return { ok: false, code: 'INVALID_INPUT', error: '本地视频授权令牌列表无效' };
      }
    }
    if (input.localPickToken !== undefined && input.localPickToken !== null) {
      if (typeof input.localPickToken !== 'string') {
        return { ok: false, code: 'INVALID_INPUT', error: '本地视频授权令牌无效' };
      }
    }

    const pastedLines = [
      ...(typeof input.text === 'string' ? input.text.split(/\r?\n/) : []),
      ...(input.lines ?? [])
    ];
    const nonEmptyPastedLines = pastedLines.filter((line) => line.trim());
    const vaultIdCount =
      (typeof input.vaultVideoId === 'string' && input.vaultVideoId.trim() ? 1 : 0) +
      (input.vaultVideoIds?.filter((id) => typeof id === 'string' && id.trim()).length ?? 0);
    const entryInputs = Array.isArray(input.entries) ? input.entries : [];
    let projectedCount = nonEmptyPastedLines.length + vaultIdCount;
    for (const rawEntry of entryInputs) {
      if (!isPlainObject(rawEntry)) {
        projectedCount += 1;
        continue;
      }
      if (rawEntry.kind === 'local_video') {
        projectedCount += this.peekLocalPickToken(senderId, rawEntry.localPickToken) ?? 1;
        continue;
      }
      if (
        rawEntry.kind === 'auto' &&
        !(typeof rawEntry.text === 'string' && rawEntry.text.trim()) &&
        !(typeof rawEntry.url === 'string' && rawEntry.url.trim())
      ) {
        continue;
      }
      projectedCount += 1;
    }
    const earlyTokens: unknown[] = [
      ...(input.localPickToken !== undefined && input.localPickToken !== null
        ? [input.localPickToken]
        : []),
      ...(input.localPickTokens ?? [])
    ];
    for (const rawToken of earlyTokens) {
      projectedCount += this.peekLocalPickToken(senderId, rawToken) ?? 1;
    }
    if (projectedCount > DESK_LIMITS.MAX_BATCH_ENTRIES) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        error: '批量条目数量过多，本地视频授权令牌尚未消费，请减少内容后重试'
      };
    }

    const prepared: PreparedBatchEntry[] = [];
    const addAutoText = (
      rawText: string,
      explicitTitle: string | null | undefined,
      dueDate: string | null | undefined
    ): void => {
      const classified = classifyBatchTextLine(rawText);
      if (classified.kind === 'empty') return;
      if (classified.kind === 'todo') {
        if (Array.from(classified.text).length > DESK_LIMITS.MAX_TITLE_CHARS) {
          prepared.push({
            index: 0,
            kind: 'todo',
            label: '文本',
            title: explicitTitle ?? classified.text,
            dueDate,
            sourceLine: rawText,
            invalid: { outcome: 'invalid', reason: 'title_too_long', message: '待办内容过长' }
          });
          return;
        }
        prepared.push({
          index: 0,
          kind: 'todo',
          label: null,
          title: explicitTitle ?? classified.text,
          dueDate
        });
        return;
      }
      if (classified.kind === 'web_video') {
        prepared.push({
          index: 0,
          kind: 'web_video',
          label: redactUrlForLog(classified.source.sourceUrl),
          title: explicitTitle ?? classified.source.label,
          dueDate,
          explicitTitle: explicitTitle != null,
          web: classified.source
        });
        return;
      }
      prepared.push({
        index: 0,
        kind: 'web_video',
        label: classified.label,
        title: explicitTitle ?? null,
        dueDate,
        sourceLine: rawText,
        invalid: {
          outcome: 'invalid',
          reason: classified.reason,
          message: classified.message
        }
      });
    };

    const resolveEntryDueDate = (
      entryDueDate: unknown
    ): { ok: true; value: string | null | undefined } | { ok: false; error: string } => {
      if (entryDueDate === undefined) return { ok: true, value: undefined };
      const parsed = normalizeOptionalDate(entryDueDate, '期限');
      if (!parsed.ok) return { ok: false, error: parsed.error };
      return { ok: true, value: parsed.value };
    };

    const resolveEntryTitle = (
      rawTitle: unknown
    ): { ok: true; value: string | null } | { ok: false; error: string } => {
      if (rawTitle === undefined || rawTitle === null || rawTitle === '') {
        return { ok: true, value: null };
      }
      const checked = validateTitle(rawTitle);
      if (!checked.ok) return { ok: false, error: checked.error };
      return { ok: true, value: checked.value };
    };

    if (input.entries) {
      for (const rawEntry of input.entries) {
        if (!isPlainObject(rawEntry)) continue;
        const entry = rawEntry as DeskBatchEntryInput;
        const kind = entry.kind ?? 'auto';
        if (
          kind !== 'auto' &&
          kind !== 'todo' &&
          kind !== 'web_video' &&
          kind !== 'local_video' &&
          kind !== 'vault_video'
        ) {
          prepared.push({
            index: 0,
            kind: 'todo',
            label: '条目',
            title: null,
            dueDate: undefined,
            invalid: { outcome: 'invalid', reason: 'invalid_kind', message: '条目类型无效' }
          });
          continue;
        }
        const dueResult = resolveEntryDueDate(entry.dueDate);
        if (!dueResult.ok) {
          prepared.push({
            index: 0,
            kind:
              kind === 'web_video'
                ? 'web_video'
                : kind === 'local_video' || kind === 'vault_video'
                  ? 'local_video'
                  : 'todo',
            label: '条目',
            title: null,
            dueDate: undefined,
            invalid: { outcome: 'invalid', reason: 'invalid_due_date', message: dueResult.error }
          });
          continue;
        }
        const titleResult = resolveEntryTitle(entry.title);
        if (!titleResult.ok) {
          prepared.push({
            index: 0,
            kind:
              kind === 'web_video'
                ? 'web_video'
                : kind === 'local_video' || kind === 'vault_video'
                  ? 'local_video'
                  : 'todo',
            label: '条目',
            title: null,
            dueDate: dueResult.value,
            invalid: { outcome: 'invalid', reason: 'invalid_title', message: titleResult.error }
          });
          continue;
        }
        const explicitTitle = titleResult.value;
        if (kind === 'auto') {
          addAutoText(entry.text ?? entry.url ?? '', explicitTitle, dueResult.value);
          continue;
        }
        if (kind === 'todo') {
          if (!(entry.text ?? '').trim()) {
            prepared.push({
              index: 0,
              kind: 'todo',
              label: '待办',
              title: explicitTitle,
              dueDate: dueResult.value,
              invalid: { outcome: 'invalid', reason: 'empty_todo', message: '待办内容不能为空' }
            });
          } else {
            addAutoText(entry.text ?? '', explicitTitle, dueResult.value);
          }
          continue;
        }
        if (kind === 'web_video') {
          const candidateUrl = entry.url ?? entry.text ?? '';
          const parsed = parseWebSource(candidateUrl);
          if (parsed.ok) {
            prepared.push({
              index: 0,
              kind: 'web_video',
              label: redactUrlForLog(parsed.sourceUrl),
              title: explicitTitle ?? parsed.label,
              dueDate: dueResult.value,
              explicitTitle: explicitTitle != null,
              web: parsed
            });
          } else {
            prepared.push({
              index: 0,
              kind: 'web_video',
              label: '链接',
              title: explicitTitle,
              dueDate: dueResult.value,
              invalid: { outcome: 'invalid', reason: parsed.reason, message: parsed.message }
            });
          }
          continue;
        }
        if (kind === 'vault_video') {
          const vaultVideoId =
            typeof entry.vaultVideoId === 'string' ? entry.vaultVideoId.trim() : '';
          if (!vaultVideoId) {
            prepared.push({
              index: 0,
              kind: 'local_video',
              label: 'Vault 视频',
              title: explicitTitle,
              dueDate: dueResult.value,
              invalid: {
                outcome: 'invalid',
                reason: 'invalid_vault_video',
                message: '缺少受管视频标识，请重新从 Vault 视频列表选择'
              }
            });
          } else {
            prepared.push({
              index: 0,
              kind: 'local_video',
              label: 'Vault 视频',
              title: explicitTitle,
              dueDate: dueResult.value,
              expectedVaultRelPath: undefined,
              localPath: `vault-id:${vaultVideoId}`
            });
          }
          continue;
        }
        this.consumeTokenAsEntries(
          senderId,
          entry.localPickToken,
          explicitTitle,
          dueResult.value,
          prepared
        );
      }
    }

    for (const line of pastedLines) {
      addAutoText(line, null, undefined);
    }

    const rawVaultIds: string[] = [];
    if (typeof input.vaultVideoId === 'string' && input.vaultVideoId.trim()) {
      rawVaultIds.push(input.vaultVideoId.trim());
    }
    if (input.vaultVideoIds) {
      for (const id of input.vaultVideoIds) {
        if (typeof id === 'string' && id.trim()) rawVaultIds.push(id.trim());
      }
    }
    for (const vaultVideoId of rawVaultIds) {
      prepared.push({
        index: 0,
        kind: 'local_video',
        label: 'Vault 视频',
        title: null,
        dueDate: undefined,
        localPath: `vault-id:${vaultVideoId}`
      });
    }

    const tokens: unknown[] = [];
    if (input.localPickToken !== undefined && input.localPickToken !== null) {
      tokens.push(input.localPickToken);
    }
    if (input.localPickTokens) tokens.push(...input.localPickTokens);
    const uniqueTokens = [
      ...new Set(tokens.map((token) => (typeof token === 'string' ? token.trim() : '')))
    ];
    const peeks = uniqueTokens.map((token) => (token ? this.getLocalPickTokenInfo(token) : null));
    const projectedWithTokens =
      prepared.length + peeks.reduce((sum, info) => sum + (info?.fileCount ?? 1), 0);
    if (projectedWithTokens > DESK_LIMITS.MAX_BATCH_ENTRIES) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        error: '批量条目数量过多，本地视频令牌尚未消费，请减少内容后重试'
      };
    }
    for (const token of tokens) {
      this.consumeTokenAsEntries(senderId, token, null, undefined, prepared);
    }

    if (prepared.length === 0) {
      return { ok: false, code: 'INVALID_INPUT', error: '没有可录入的内容' };
    }
    if (prepared.length > DESK_LIMITS.MAX_BATCH_ENTRIES) {
      return { ok: false, code: 'INVALID_INPUT', error: '批量条目数量过多' };
    }
    for (let index = 0; index < prepared.length; index += 1) {
      prepared[index]!.index = index;
    }
    return { ok: true, prepared, projectId, defaultDueDate };
  }

  private async resolvePreparedMedia(prepared: PreparedBatchEntry[]): Promise<void> {
    const vaultEntries = prepared.filter(
      (entry) =>
        !entry.invalid && entry.localPath !== undefined && entry.localPath.startsWith('vault-id:')
    );
    if (vaultEntries.length > 0) {
      const scanned = scanVaultVideoDirectory(this.getVaultRoot());
      if (!scanned.ok) {
        for (const entry of vaultEntries) {
          entry.invalid = {
            outcome: 'invalid',
            reason: 'invalid_vault_video',
            message: scanned.error
          };
          entry.localPath = undefined;
        }
      } else {
        const byId = new Map(scanned.videos.map((video) => [video.id, video] as const));
        for (const entry of vaultEntries) {
          const requestedId = entry.localPath?.slice('vault-id:'.length) ?? '';
          const found = byId.get(requestedId);
          if (!found) {
            entry.invalid = {
              outcome: 'invalid',
              reason: 'invalid_vault_video',
              message: '受管视频标识无效，请重新从 Vault 视频列表选择'
            };
            entry.localPath = undefined;
            continue;
          }
          entry.localPath = found.absPath;
          entry.expectedVaultRelPath = found.relPath;
          entry.label = found.displayName;
          if (!entry.title) {
            entry.title = fileStemForTitle(found.displayName);
          }
        }
      }
    }

    const localEntries = prepared.filter(
      (entry) =>
        !entry.invalid && entry.localPath !== undefined && !entry.localPath.startsWith('vault-id:')
    );
    if (localEntries.length === 0) return;
    const vaultRoot = this.getVaultRoot();
    const identities = await resolveLocalVideoIdentities(
      localEntries.map((entry) => entry.localPath ?? ''),
      { vaultRoot, concurrency: this.localHashConcurrency }
    );
    for (let index = 0; index < localEntries.length; index += 1) {
      const entry = localEntries[index]!;
      const identity = identities[index];
      if (!identity?.ok) {
        const changed = identity?.code === 'source_changed';
        entry.invalid = {
          outcome: changed ? 'needsVerification' : 'invalid',
          reason: identity?.code ?? 'hash_failed',
          message: identity?.error ?? '读取视频内容失败，请重试'
        };
        continue;
      }
      if (
        entry.expectedVaultRelPath !== undefined &&
        identity.vaultRelPath !== entry.expectedVaultRelPath
      ) {
        entry.invalid = {
          outcome: 'invalid',
          reason: 'vault_path_changed',
          message: 'Vault 视频位置已变化，请重新选择'
        };
        continue;
      }
      entry.identity = identity;
      if (!entry.label) entry.label = safeBasenameForLabel(identity.localPath);
      if (!entry.title) entry.title = fileStemForTitle(identity.localPath);
    }
  }

  private matchDistilledEvidence(params: {
    existing: DeskItemRow | null;
    matchingTasks: DistillTaskSourceRow[];
    taskById: Map<string, DistillTaskSourceRow>;
    noteIndex: VaultDistillNoteIndex;
    nowIso: string;
  }): {
    distilled: boolean;
    note: VaultDistillNoteBinding | null;
    noteConflict: boolean;
    task: DistillTaskSourceRow | null;
    taskId: string | null;
    packId: string | null;
    distilledAt: string | null;
    noteMissing: boolean;
  } {
    const { existing, matchingTasks, taskById, noteIndex, nowIso } = params;
    const linkedTask = existing?.task_id ? (taskById.get(existing.task_id) ?? null) : null;
    const inspectTasks = uniqueTasks([
      ...matchingTasks,
      linkedTask && isVideoDistillTask(linkedTask) ? linkedTask : null
    ]);
    let noteConflict = false;
    const verifiedNotes = new Map<string, VaultDistillNoteBinding>();
    const recordMatch = (match: ReturnType<typeof matchVaultDistillNote>): void => {
      if (match.status === 'verified') verifiedNotes.set(match.note.relPath, match.note);
      else if (match.status === 'conflict') noteConflict = true;
    };
    for (const task of inspectTasks) {
      recordMatch(
        matchVaultDistillNote(noteIndex, {
          taskId: task.id,
          packId: task.packId ?? existing?.pack_id ?? null
        })
      );
    }
    if (
      existing &&
      (existing.task_id || existing.pack_id) &&
      (!existing.task_id || !taskById.has(existing.task_id))
    ) {
      recordMatch(
        matchVaultDistillNote(noteIndex, {
          taskId: existing.task_id,
          packId: existing.pack_id
        })
      );
    }
    if (verifiedNotes.size > 1) noteConflict = true;
    const verifiedNote =
      !noteConflict && verifiedNotes.size === 1
        ? (Array.from(verifiedNotes.values())[0] ?? null)
        : null;
    const distilledTask = inspectTasks.find((task) => task.status === 'distilled') ?? null;
    const representativeTask = distilledTask ?? inspectTasks[0] ?? null;
    const persistedDistilled = existing?.distilled_at != null;
    const distilled =
      persistedDistilled || distilledTask !== null || verifiedNote !== null || noteConflict;
    const noteMissing = distilled && !verifiedNote && !noteConflict;
    const taskId = representativeTask?.id ?? existing?.task_id ?? null;
    const packId = representativeTask?.packId ?? existing?.pack_id ?? verifiedNote?.packId ?? null;
    const distilledAt = persistedDistilled
      ? existing!.distilled_at
      : distilledTask !== null
        ? distilledTask.updatedAt || nowIso
        : verifiedNote !== null
          ? new Date(verifiedNote.mtimeMs).toISOString()
          : null;
    return {
      distilled,
      note: verifiedNote,
      noteConflict,
      task: representativeTask,
      taskId,
      packId,
      distilledAt,
      noteMissing
    };
  }

  async addBatch(input: DeskBatchAddInput, senderId = ''): Promise<DeskBatchAddResult> {
    try {
      const draft = await this.prepareBatchEntries(input, senderId);
      if (!draft.ok) return batchFailure(draft.code, draft.error);
      const { prepared, projectId, defaultDueDate } = draft;
      const db = this.database();
      if (projectId) {
        const project = db.prepare('SELECT * FROM study_projects WHERE id = ?').get(projectId) as
          Row | undefined;
        if (!project) return batchFailure('PROJECT_NOT_FOUND', '项目不存在');
        if (nullableString(project.archived_at))
          return batchFailure('PROJECT_ARCHIVED', '项目已归档');
      }
      await this.resolvePreparedMedia(prepared);
      if (prepared.some((entry) => entry.identity)) {
        await this.reconcileLegacyLocalVideoTasks();
      }
      const noteIndex = prepared.every((entry) => entry.kind === 'todo')
        ? emptyVaultDistillNoteIndex()
        : scanVaultDistillNotes(this.getVaultRoot());
      if (
        input.newProjectName != null &&
        (typeof input.newProjectName !== 'string' ||
          !input.newProjectName.trim() ||
          input.newProjectName.trim().length > DESK_LIMITS.MAX_PROJECT_NAME_CHARS ||
          hasControlCharacters(input.newProjectName))
      )
        return batchFailure('INVALID_INPUT', '项目名称无效');
      if (projectId && input.newProjectName)
        return batchFailure('INVALID_INPUT', '不能同时选择项目和新建项目');
      const result = runImmediate(db, (tx) => {
        const details = this.writePreparedBatch(
          tx,
          prepared,
          projectId,
          defaultDueDate,
          noteIndex,
          input.projectId !== undefined
        );
        const visible = details.filter(
          (d) =>
            d.itemId &&
            (d.outcome === 'added' ||
              d.outcome === 'linkedExisting' ||
              d.reason === 'restored_hidden_item')
        );
        const videos = details.filter(
          (d) =>
            d.itemId &&
            d.kind !== 'todo' &&
            (d.outcome === 'added' || d.outcome === 'linkedExisting')
        );
        let createdProjectId: string | null = null;
        if (
          !projectId &&
          ((input.newProjectName && visible.length) || (!input.newProjectName && videos.length > 3))
        ) {
          const saved = this.saveProject({
            name:
              input.newProjectName?.trim() ||
              prepared.find((e) => e.rootDirName)?.rootDirName ||
              '未命名项目'
          });
          if (!saved.ok) throw new DeskOperationError(saved.code, saved.error);
          createdProjectId = saved.project.id;
          const selected = input.newProjectName ? visible : videos;
          for (const detail of selected)
            tx.prepare('UPDATE study_desk_items SET project_id = ? WHERE id = ?').run(
              createdProjectId,
              detail.itemId!
            );
        }
        for (const detail of details) {
          const entry = prepared[detail.index];
          if (
            detail.itemId &&
            entry?.relativeDir !== undefined &&
            (detail.outcome === 'added' ||
              detail.outcome === 'linkedExisting' ||
              detail.reason === 'restored_hidden_item')
          ) {
            tx.prepare('UPDATE study_desk_items SET relative_dir = ? WHERE id = ?').run(
              entry.relativeDir ?? null,
              detail.itemId
            );
          }
        }
        return { ...finalizeBatchResult(details), createdProjectId };
      });
      for (const detail of result.details) {
        const entry = prepared[detail.index];
        if (
          detail.itemId &&
          entry?.web &&
          !entry.explicitTitle &&
          entry.title === entry.web.label &&
          (detail.outcome === 'added' || detail.outcome === 'linkedExisting')
        )
          this.queueTitle(detail.itemId, entry.web.sourceUrl, entry.title);
      }
      return result;
    } catch (error) {
      if (error instanceof DeskOperationError) {
        return batchFailure(error.code, error.message);
      }
      return batchFailure('INTERNAL_ERROR', safeErrorMessage(error));
    }
  }

  private writePreparedBatch(
    db: DatabaseSync,
    prepared: PreparedBatchEntry[],
    projectId: string | null,
    defaultDueDate: string | null | undefined,
    noteIndex: VaultDistillNoteIndex,
    projectSpecified = true
  ): DeskBatchAddDetailInternal[] {
    if (projectId) {
      const project = db.prepare('SELECT * FROM study_projects WHERE id = ?').get(projectId) as
        Row | undefined;
      if (!project) throw new DeskOperationError('PROJECT_NOT_FOUND', '项目不存在');
      if (nullableString(project.archived_at)) {
        throw new DeskOperationError('PROJECT_ARCHIVED', '项目已归档');
      }
    }
    const tasks = this.loadTaskRows(db);
    const taskIndexes = this.buildTaskIndexes(tasks);
    const now = this.nowIso();
    const vaultRoot = this.getVaultRoot();
    const emptyNoteIndex = emptyVaultDistillNoteIndex();
    const noteIndexForKind = (kind: DeskItemKind): VaultDistillNoteIndex =>
      kind === 'todo' ? emptyNoteIndex : noteIndex;
    const details: DeskBatchAddDetail[] = [];
    let nextSortOrder = Number(
      (
        db
          .prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM study_desk_items')
          .get() as Row
      ).next
    );

    const insertItem = (item: {
      kind: DeskItemKind;
      title: string;
      projectId: string | null;
      sourceKey: string | null;
      sourceUrl: string | null;
      localPath: string | null;
      vaultRelPath: string | null;
      sha256: string | null;
      bytes: number | null;
      taskId: string | null;
      packId: string | null;
      noteRelPath: string | null;
      distilledAt: string | null;
      dueDate: string | null;
      hidden: number;
      claimId: string | null;
    }): string => {
      const id = `desk_${crypto.randomBytes(8).toString('hex')}`;
      db.prepare(
        `INSERT INTO study_desk_items (
           id, kind, title, project_id, source_key, source_url, local_path, vault_rel_path,
           sha256, bytes, task_id, pack_id, note_rel_path, distilled_at, todo_done_at, due_date,
           sort_order, hidden, claim_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        item.kind,
        item.title,
        item.projectId,
        item.sourceKey,
        item.sourceUrl,
        item.localPath,
        item.vaultRelPath,
        item.sha256,
        item.bytes,
        item.taskId,
        item.packId,
        item.noteRelPath,
        item.distilledAt,
        item.dueDate,
        item.hidden ? 0 : nextSortOrder++,
        item.hidden,
        item.claimId,
        now,
        now
      );
      return id;
    };

    const findExistingBySource = (sourceKey: string): DeskItemRow | null => {
      const row = db
        .prepare('SELECT * FROM study_desk_items WHERE source_key = ? LIMIT 1')
        .get(sourceKey) as Row | undefined;
      return row ? toDeskItemRow(row) : null;
    };

    const persistCredentialForExisting = (
      existing: DeskItemRow,
      evidence: ReturnType<StudyDeskHomeService['matchDistilledEvidence']>,
      source: {
        kind: DeskItemKind;
        title: string;
        sourceKey: string;
        sourceUrl: string | null;
        localPath: string | null;
        vaultRelPath: string | null;
        sha256: string | null;
        bytes: number | null;
      }
    ): string => {
      const sameTask = !existing.task_id || existing.task_id === evidence.taskId;
      const nextTaskId = existing.task_id ?? evidence.taskId;
      const nextPackId = sameTask ? (evidence.packId ?? existing.pack_id) : existing.pack_id;
      const nextNoteRel =
        sameTask && evidence.note ? evidence.note.relPath : existing.note_rel_path;
      const nextDistilled = existing.distilled_at ?? evidence.distilledAt;
      const nextSourceUrl = existing.source_url ?? source.sourceUrl;
      const nextLocalPath = existing.local_path ?? source.localPath;
      const nextVaultRel = existing.vault_rel_path ?? source.vaultRelPath;
      const nextSha = existing.sha256 ?? source.sha256;
      const nextBytes = existing.bytes ?? source.bytes;
      db.prepare(
        `UPDATE study_desk_items SET
           source_url = ?, local_path = ?, vault_rel_path = ?, sha256 = ?, bytes = ?,
           task_id = ?, pack_id = ?, note_rel_path = ?, distilled_at = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        nextSourceUrl,
        nextLocalPath,
        nextVaultRel,
        nextSha,
        nextBytes,
        nextTaskId,
        nextPackId,
        nextNoteRel,
        nextDistilled,
        now,
        existing.id
      );
      return existing.id;
    };

    for (const entry of prepared) {
      if (entry.invalid) {
        details.push(
          batchDetail(
            entry.index,
            entry.invalid.outcome,
            entry.kind,
            entry.title,
            entry.label,
            entry.invalid.reason,
            entry.invalid.message,
            entry.sourceLine !== undefined ? { sourceLine: entry.sourceLine } : {}
          )
        );
        continue;
      }
      const effectiveDueDate =
        entry.dueDate !== undefined ? entry.dueDate : (defaultDueDate ?? null);

      if (entry.kind === 'todo') {
        const titleCheck = validateTitle(entry.title ?? '', '待办内容');
        if (!titleCheck.ok) {
          details.push(
            batchDetail(
              entry.index,
              'invalid',
              'todo',
              entry.title,
              entry.label,
              'invalid_title',
              titleCheck.error
            )
          );
          continue;
        }
        const safeTodoTitle = sanitizeDerivedTitle(titleCheck.value);
        const itemId = insertItem({
          kind: 'todo',
          title: safeTodoTitle,
          projectId,
          sourceKey: null,
          sourceUrl: null,
          localPath: null,
          vaultRelPath: null,
          sha256: null,
          bytes: null,
          taskId: null,
          packId: null,
          noteRelPath: null,
          distilledAt: null,
          dueDate: effectiveDueDate,
          hidden: 0,
          claimId: null
        });
        details.push(
          batchDetail(
            entry.index,
            'added',
            'todo',
            safeTodoTitle,
            entry.label,
            'added_todo',
            '已添加到案头清单',
            { itemId }
          )
        );
        continue;
      }

      let sourceKey = '';
      let sourceUrl: string | null = null;
      let localPath: string | null = null;
      let vaultRelPath: string | null = null;
      let sha256: string | null = null;
      let bytes: number | null = null;
      let title = '';
      let label = entry.label;
      let matchingTasks: DistillTaskSourceRow[] = [];

      if (entry.kind === 'web_video') {
        if (!entry.web) {
          details.push(
            batchDetail(
              entry.index,
              'invalid',
              'web_video',
              entry.title,
              entry.label,
              'invalid_url',
              '链接格式无效'
            )
          );
          continue;
        }
        sourceKey = entry.web.sourceKey;
        sourceUrl = entry.web.sourceUrl;
        title = sanitizeDerivedTitle(entry.title ?? entry.web.label, '网页视频');
        label = redactUrlForLog(entry.web.sourceUrl);
        matchingTasks = taskIndexes.web.get(sourceKey) ?? [];
      } else {
        const identity = entry.identity;
        if (!identity) {
          details.push(
            batchDetail(
              entry.index,
              'needsVerification',
              'local_video',
              entry.title,
              entry.label,
              'missing_identity',
              '视频身份尚未核验，请重试'
            )
          );
          continue;
        }
        const revalidation = revalidateLocalVideoIdentity(identity, { vaultRoot });
        if (!revalidation.ok) {
          details.push(
            batchDetail(
              entry.index,
              'needsVerification',
              'local_video',
              entry.title,
              entry.label,
              'file_changed',
              revalidation.error
            )
          );
          continue;
        }
        sourceKey = identity.sourceKey;
        localPath = identity.localPath;
        vaultRelPath = identity.vaultRelPath;
        sha256 = identity.sha256;
        bytes = identity.bytes;
        title = sanitizeDerivedTitle(
          entry.title ?? fileStemForTitle(identity.localPath),
          '本地视频'
        );
        label = label ?? safeBasenameForLabel(identity.localPath);
        const allSameHash = taskIndexes.local.get(identity.sha256) ?? [];
        if (
          allSameHash.length > 0 &&
          !allSameHash.some(
            (task) => task.vaultVideoBytes === null || task.vaultVideoBytes === bytes
          )
        ) {
          details.push(
            batchDetail(
              entry.index,
              'needsVerification',
              'local_video',
              title,
              label,
              'task_bytes_mismatch',
              '检测到同摘要但字节数不一致的历史任务，请先核验'
            )
          );
          continue;
        }
        matchingTasks = allSameHash.filter(
          (task) => task.vaultVideoBytes === null || task.vaultVideoBytes === bytes
        );
      }

      const existing = findExistingBySource(sourceKey);
      if (
        existing &&
        entry.kind === 'local_video' &&
        existing.bytes !== null &&
        bytes !== null &&
        existing.bytes !== bytes
      ) {
        details.push(
          batchDetail(
            entry.index,
            'needsVerification',
            'local_video',
            title,
            label,
            'bytes_mismatch',
            '检测到同摘要但字节数不一致的记录，请先核验'
          )
        );
        continue;
      }

      const evidence = this.matchDistilledEvidence({
        existing,
        matchingTasks,
        taskById: taskIndexes.byId,
        noteIndex: noteIndexForKind(entry.kind),
        nowIso: now
      });

      // Layer 1: distilled red line (task, persisted credential, or verified note).
      if (evidence.distilled) {
        let itemId: string;
        if (existing) {
          itemId = persistCredentialForExisting(existing, evidence, {
            kind: entry.kind,
            title,
            sourceKey,
            sourceUrl,
            localPath,
            vaultRelPath,
            sha256,
            bytes
          });
        } else {
          itemId = insertItem({
            kind: entry.kind,
            title,
            projectId,
            sourceKey,
            sourceUrl,
            localPath,
            vaultRelPath,
            sha256,
            bytes,
            taskId: evidence.taskId,
            packId: evidence.packId,
            noteRelPath: evidence.note?.relPath ?? null,
            distilledAt: evidence.distilledAt ?? null,
            dueDate: effectiveDueDate,
            hidden: 1,
            claimId: 'credential'
          });
        }
        details.push(
          batchDetail(
            entry.index,
            'skippedDistilled',
            entry.kind,
            title,
            label,
            evidence.noteConflict
              ? 'distilled_note_conflict'
              : evidence.noteMissing
                ? 'distilled_note_missing'
                : 'already_distilled',
            evidence.noteConflict
              ? '成品笔记绑定存在冲突，请先修复 Vault 绑定后再录入'
              : evidence.noteMissing
                ? '已蒸馏 · 笔记待找回'
                : '该来源已蒸馏，不能重复录入',
            {
              itemId,
              sourceKey,
              ...(evidence.taskId ? { taskId: evidence.taskId } : {}),
              ...(evidence.note ? { noteRelPath: evidence.note.relPath } : {}),
              noteMissing: evidence.noteMissing,
              noteConflict: evidence.noteConflict
            }
          )
        );
        continue;
      }

      const linkedTask = existing?.task_id
        ? (taskIndexes.byId.get(existing.task_id) ?? null)
        : null;
      const combinedTasks = uniqueTasks([
        ...matchingTasks,
        linkedTask && isVideoDistillTask(linkedTask) ? linkedTask : null
      ]);
      const activeTasks = sortTasksNewestFirst(
        combinedTasks.filter((task) => isActiveTaskStatus(task.status))
      );
      const retryTasks = sortTasksNewestFirst(
        combinedTasks.filter((task) => isRetryableTaskStatus(task.status))
      );
      const chosenTask = activeTasks[0] ?? retryTasks[0] ?? null;
      const candidateTaskIds =
        activeTasks.length > 1 ? activeTasks.map((task) => task.id) : undefined;
      const retryable = activeTasks.length === 0 && retryTasks.length > 0;

      // Layer 2: existing visible duplicate or hidden uncompleted row restoration.
      if (existing) {
        if (existing.hidden === 0) {
          if (
            chosenTask &&
            existing.task_id !== chosenTask.id &&
            (!linkedTask || !isActiveTaskStatus(linkedTask.status))
          ) {
            db.prepare(
              'UPDATE study_desk_items SET task_id = ?, pack_id = ?, updated_at = ? WHERE id = ?'
            ).run(chosenTask.id, chosenTask.packId ?? existing.pack_id, now, existing.id);
          }
          details.push(
            batchDetail(
              entry.index,
              'skippedDuplicate',
              existing.kind,
              existing.title,
              label,
              'duplicate_item',
              '该来源已在案头清单中',
              {
                itemId: existing.id,
                sourceKey,
                ...(chosenTask
                  ? { taskId: chosenTask.id }
                  : existing.task_id
                    ? { taskId: existing.task_id }
                    : {}),
                ...(candidateTaskIds ? { candidateTaskIds } : {})
              }
            )
          );
          continue;
        }

        const restoreTaskId = chosenTask?.id ?? existing.task_id;
        const nextRestoreProjectId = projectSpecified ? projectId : existing.project_id;
        const restorePackId = chosenTask?.packId ?? existing.pack_id;
        const restoreDueDate =
          entry.dueDate !== undefined
            ? entry.dueDate
            : defaultDueDate !== undefined
              ? defaultDueDate
              : existing.due_date;
        db.prepare(
          `UPDATE study_desk_items SET
             title = ?, project_id = ?, source_url = ?, local_path = ?, vault_rel_path = ?,
             sha256 = ?, bytes = ?, task_id = ?, pack_id = ?, due_date = ?, hidden = 0, sort_order = ?,
             updated_at = ?
           WHERE id = ?`
        ).run(
          entry.explicitTitle ? entry.title || existing.title : existing.title,
          nextRestoreProjectId,
          sourceUrl,
          localPath,
          vaultRelPath,
          sha256,
          bytes,
          restoreTaskId,
          restorePackId,
          restoreDueDate,
          nextSortOrder++,
          now,
          existing.id
        );
        details.push(
          batchDetail(
            entry.index,
            'skippedDuplicate',
            existing.kind,
            title || existing.title,
            label,
            'restored_hidden_item',
            '已恢复之前隐藏的同来源条目',
            {
              itemId: existing.id,
              sourceKey,
              ...(restoreTaskId ? { taskId: restoreTaskId } : {}),
              ...(candidateTaskIds ? { candidateTaskIds } : {}),
              ...(retryable ? { retryable: true } : {})
            }
          )
        );
        continue;
      }

      // Layer 3: link an active/retryable task, or add a plain desk row.
      let outcome: DeskBatchOutcome;
      let reason: string;
      let message: string;
      if (activeTasks.length > 0) {
        outcome = 'linkedExisting';
        reason = activeTasks.length > 1 ? 'multiple_active_tasks' : 'linked_active_task';
        message =
          activeTasks.length > 1
            ? `检测到 ${activeTasks.length} 个进行中的同源任务，已关联最近更新的一项；请确认候选任务`
            : '已关联进行中的同源蒸馏任务';
      } else if (retryTasks.length > 0) {
        outcome = 'linkedExisting';
        reason = 'linked_retryable_task';
        message = '已关联未完成的同源任务，可重试蒸馏';
      } else {
        outcome = 'added';
        reason = 'added';
        message = '已添加到案头清单';
      }
      const itemId = insertItem({
        kind: entry.kind,
        title,
        projectId,
        sourceKey,
        sourceUrl,
        localPath,
        vaultRelPath,
        sha256,
        bytes,
        taskId: chosenTask?.id ?? null,
        packId: chosenTask?.packId ?? null,
        noteRelPath: null,
        distilledAt: null,
        dueDate: effectiveDueDate,
        hidden: 0,
        claimId: null
      });
      details.push(
        batchDetail(entry.index, outcome, entry.kind, title, label, reason, message, {
          itemId,
          sourceKey,
          ...(chosenTask ? { taskId: chosenTask.id, retryable: retryable || undefined } : {}),
          ...(candidateTaskIds ? { candidateTaskIds } : {})
        })
      );
    }
    return details;
  }

  private resolveStoredLocalSource(
    row: DeskItemRow
  ): { ok: true; localPath: string; vaultRelPath: string | null } | DeskErrorResult {
    const vaultRoot = this.getVaultRoot();
    if (row.vault_rel_path) {
      if (!vaultRoot) {
        return errorResult('INVALID_LOCAL_VIDEO', '未配置 Vault 根目录，无法定位托管视频');
      }
      const resolved = resolveVaultHostedVideoPath(vaultRoot, row.vault_rel_path);
      if (!resolved.ok || !resolved.exists) {
        return errorResult('INVALID_LOCAL_VIDEO', '托管的本地视频不存在或路径无效');
      }
      try {
        const stat = fs.lstatSync(resolved.absPath, { bigint: true });
        if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0n) {
          return errorResult('INVALID_LOCAL_VIDEO', '托管的本地视频不是有效普通文件');
        }
        if (row.bytes !== null && Number(stat.size) !== row.bytes) {
          return errorResult('INVALID_LOCAL_VIDEO', '托管视频大小与记录不一致，请重新核验');
        }
      } catch {
        return errorResult('INVALID_LOCAL_VIDEO', '托管视频无法访问');
      }
      return { ok: true, localPath: resolved.absPath, vaultRelPath: row.vault_rel_path };
    }
    if (!row.local_path) {
      return errorResult('INVALID_LOCAL_VIDEO', '本地视频路径缺失，请重新选择文件');
    }
    const authorized = authorizeLocalVideoPath(row.local_path);
    if (!authorized.ok) {
      return errorResult('INVALID_LOCAL_VIDEO', authorized.error);
    }
    if (row.bytes !== null) {
      try {
        const stat = fs.lstatSync(authorized.path, { bigint: true });
        if (Number(stat.size) !== row.bytes) {
          return errorResult('INVALID_LOCAL_VIDEO', '本地视频大小与记录不一致，请重新核验');
        }
      } catch {
        return errorResult('INVALID_LOCAL_VIDEO', '本地视频无法访问');
      }
    }
    return {
      ok: true,
      localPath: authorized.path,
      vaultRelPath: vaultRoot ? deriveVaultVideoRelPath(vaultRoot, authorized.path) : null
    };
  }

  private findVisibleItem(itemId: unknown): DeskItemRow | DeskErrorResult {
    const checked = validateId(itemId, '条目 ID');
    if (!checked.ok) return errorResult('INVALID_INPUT', checked.error);
    const row = this.database()
      .prepare('SELECT * FROM study_desk_items WHERE id = ? AND hidden = 0')
      .get(checked.value) as Row | undefined;
    if (!row) return errorResult('ITEM_NOT_FOUND', '条目不存在或已从案头移除');
    return toDeskItemRow(row);
  }

  private findOpenableItem(itemId: unknown): DeskItemRow | DeskErrorResult {
    const checked = validateId(itemId, '条目 ID');
    if (!checked.ok) return errorResult('INVALID_INPUT', checked.error);
    const row = this.database()
      .prepare(
        `SELECT * FROM study_desk_items
         WHERE id = ?
           AND (hidden = 0 OR (hidden = 1 AND distilled_at IS NOT NULL AND claim_id = 'credential'))
         LIMIT 1`
      )
      .get(checked.value) as Row | undefined;
    if (!row) return errorResult('ITEM_NOT_FOUND', '条目不存在或已从案头移除');
    return toDeskItemRow(row);
  }

  resolveOpenSource(itemId: unknown): DeskOpenSourceResolution {
    try {
      const row = this.findVisibleItem(itemId);
      if ('ok' in row) return row;
      if (row.kind === 'todo') {
        return errorResult('VALIDATION_FAILED', 'Todo 没有可打开的媒体来源');
      }
      if (row.kind === 'web_video') {
        const parsed = parseWebSource(row.source_url ?? '');
        if (!parsed.ok) return errorResult('INVALID_URL', '来源链接无效，无法打开');
        return {
          ok: true,
          target: {
            itemId: row.id,
            kind: 'web_video',
            title: row.title,
            sourceKey: row.source_key ?? parsed.sourceKey,
            sourceUrl: parsed.sourceUrl,
            localPath: null,
            vaultRelPath: null
          }
        };
      }
      const local = this.resolveStoredLocalSource(row);
      if (!local.ok) return local;
      return {
        ok: true,
        target: {
          itemId: row.id,
          kind: 'local_video',
          title: row.title,
          sourceKey: row.source_key,
          sourceUrl: null,
          localPath: local.localPath,
          vaultRelPath: local.vaultRelPath
        }
      };
    } catch (error) {
      return errorResult('INTERNAL_ERROR', safeErrorMessage(error));
    }
  }

  resolveOpenNote(itemId: unknown): DeskOpenNoteResolution {
    try {
      const row = this.findOpenableItem(itemId);
      if ('ok' in row) return row;
      if (row.kind === 'todo') return errorResult('NO_NOTE', 'Todo 条目没有成品笔记');
      const db = this.database();
      const task = row.task_id ? this.loadTaskRowById(db, row.task_id) : null;
      const effectivePackId = task?.packId ?? row.pack_id;
      const vaultRoot = this.getVaultRoot();
      const noteIndex = scanVaultDistillNotes(vaultRoot);
      const matched = matchVaultDistillNote(noteIndex, {
        taskId: row.task_id,
        packId: effectivePackId
      });
      if (matched.status === 'conflict') {
        return errorResult('NOTE_CONFLICT', '成品笔记绑定存在冲突，请先在 Vault 中修复');
      }
      if (matched.status === 'verified') {
        if (!vaultRoot) return errorResult('NO_NOTE', '未配置 Vault 根目录');
        return {
          ok: true,
          target: {
            itemId: row.id,
            taskId: row.task_id ?? matched.note.taskId ?? '',
            packId: effectivePackId ?? matched.note.packId ?? '',
            relPath: matched.note.relPath,
            vaultRoot,
            title: row.title
          }
        };
      }
      const taskDistilled = task?.status === 'distilled';
      if (row.distilled_at || taskDistilled) {
        return errorResult('NOTE_MISSING', '已蒸馏 · 笔记待找回');
      }
      return errorResult('NO_NOTE', '该条目尚未生成可核验的成品笔记');
    } catch (error) {
      return errorResult('INTERNAL_ERROR', safeErrorMessage(error));
    }
  }

  async resolveStartDistill(itemId: unknown): Promise<DeskStartDistillResolution> {
    try {
      const row = this.findVisibleItem(itemId);
      if ('ok' in row) return row;
      if (row.kind === 'todo') {
        return errorResult('VALIDATION_FAILED', 'Todo 不能开始蒸馏');
      }
      if (row.kind === 'local_video' && row.sha256) {
        await this.reconcileLegacyLocalVideoTasks();
      }
      const db = this.database();
      const tasks = this.loadTaskRows(db);
      const indexes = this.buildTaskIndexes(tasks);
      let sourceKey: string | null = null;
      let sourceUrl: string | null = null;
      let localPath: string | null = null;
      let vaultRelPath: string | null = null;
      let sha256: string | null = null;
      let bytes: number | null = null;
      let matchingTasks: DistillTaskSourceRow[] = [];

      if (row.kind === 'web_video') {
        const parsed = parseWebSource(row.source_url ?? '');
        if (parsed.ok) {
          sourceKey = parsed.sourceKey;
          sourceUrl = parsed.sourceUrl;
        } else if (row.source_key) {
          sourceKey = row.source_key;
        }
        if (sourceKey) matchingTasks = indexes.web.get(sourceKey) ?? [];
      } else {
        sha256 = validLocalSha(row.sha256);
        bytes = validPositiveInteger(row.bytes);
        if (sha256) {
          sourceKey = localVideoSourceKey(sha256);
          const allSameHash = indexes.local.get(sha256) ?? [];
          matchingTasks = allSameHash.filter(
            (task) => task.vaultVideoBytes === null || task.vaultVideoBytes === bytes
          );
        }
      }
      const linkedTask = row.task_id ? (indexes.byId.get(row.task_id) ?? null) : null;
      matchingTasks = uniqueTasks([
        ...matchingTasks,
        linkedTask && isVideoDistillTask(linkedTask) ? linkedTask : null
      ]);
      const noteIndex = scanVaultDistillNotes(this.getVaultRoot());
      const evidence = this.matchDistilledEvidence({
        existing: row,
        matchingTasks,
        taskById: indexes.byId,
        noteIndex,
        nowIso: this.nowIso()
      });
      if (evidence.distilled) {
        return {
          ok: false,
          code: evidence.noteConflict
            ? 'NOTE_CONFLICT'
            : evidence.noteMissing
              ? 'ALREADY_DISTILLED'
              : 'ALREADY_DISTILLED',
          error: evidence.noteConflict
            ? '成品笔记绑定存在冲突，请先修复 Vault 绑定'
            : evidence.noteMissing
              ? '已蒸馏 · 笔记待找回'
              : '该来源已蒸馏，无需重复创建任务',
          ...(evidence.note ? { noteRelPath: evidence.note.relPath } : {}),
          noteMissing: evidence.noteMissing
        };
      }
      if (row.kind === 'web_video') {
        if (!sourceKey || !sourceUrl) {
          return errorResult('INVALID_URL', '来源链接无效，无法开始蒸馏');
        }
      } else {
        if (!sha256 || !sourceKey) {
          return errorResult('VALIDATION_FAILED', '本地视频缺少可信摘要，请重新添加后再蒸馏');
        }
        const local = this.resolveStoredLocalSource(row);
        if (!local.ok) return local;
        localPath = local.localPath;
        vaultRelPath = local.vaultRelPath;
      }
      const activeTasks = sortTasksNewestFirst(
        matchingTasks.filter((task) => isActiveTaskStatus(task.status))
      );
      const retryTasks = sortTasksNewestFirst(
        matchingTasks.filter((task) => isRetryableTaskStatus(task.status))
      );
      const existingTaskId = activeTasks[0]?.id ?? retryTasks[0]?.id ?? row.task_id ?? null;
      const retryable = activeTasks.length === 0 && retryTasks.length > 0;
      return {
        ok: true,
        target: {
          itemId: row.id,
          kind: row.kind,
          title: row.title,
          projectId: row.project_id,
          sourceKey,
          sourceUrl,
          localPath,
          vaultRelPath,
          relativeDir: row.relative_dir,
          sha256,
          bytes,
          existingTaskId,
          ...(activeTasks.length > 0 ? { activeTaskIds: activeTasks.map((task) => task.id) } : {}),
          retryable
        }
      };
    } catch (error) {
      return errorResult('INTERNAL_ERROR', safeErrorMessage(error));
    }
  }

  private queueLegacyBilibiliTitles(rows: readonly DeskItemRow[]): void {
    const candidates: Array<{ id: string; url: string; title: string }> = [];
    for (const row of rows) {
      if (
        row.kind !== 'web_video' ||
        !row.source_url ||
        !/^BV[0-9A-Za-z]{10}$/.test(row.title.trim()) ||
        this.legacyTitleAttempts.has(row.id)
      )
        continue;
      const source = parseWebSource(row.source_url);
      if (!source.ok || source.bvid !== row.title.trim()) continue;
      this.legacyTitleAttempts.add(row.id);
      candidates.push({ id: row.id, url: row.source_url, title: row.title });
    }
    if (candidates.length === 0) return;
    this.legacyProbeBacklog.push(...candidates);
    this.pumpLegacyProbeBacklog();
  }

  private pumpLegacyProbeBacklog(): void {
    const legacyWindowBudget = 12;
    while (this.legacyTitlesPending < legacyWindowBudget && this.legacyProbeBacklog.length > 0) {
      const next = this.legacyProbeBacklog.shift();
      if (!next || !this.initialized) {
        this.legacyProbeBacklog.length = 0;
        return;
      }
      this.legacyTitlesPending++;
      void this.queueTitle(next.id, next.url, next.title, true).finally(() => {
        this.legacyTitlesPending--;
        // Continuation lives in finally: even when an entire window fails without any
        // onDeskChanged notification, the next queued BV items still get scheduled.
        if (this.legacyProbeBacklog.length > 0) {
          this.pumpLegacyProbeBacklog();
        }
      });
    }
  }

  private async queueTitle(
    id: string,
    url: string,
    oldTitle: string,
    isLegacyBackfill = false
  ): Promise<void> {
    try {
      const title = await this.titleProbe.probe(url);
      if (!title || title === oldTitle || !this.initialized || !this.db) return;
      const changed = this.db
        .prepare(
          'UPDATE study_desk_items SET title = ?, updated_at = ? WHERE id = ? AND source_url = ? AND title = ? AND hidden = 0'
        )
        .run(title.slice(0, DESK_LIMITS.MAX_TITLE_CHARS), this.nowIso(), id, url, oldTitle);
      if (changed.changes && this.onDeskChanged) {
        this.scheduleTitleNotice(isLegacyBackfill ? 24 : 0);
      }
    } catch {
      /* A probe is best-effort and the database may have closed. */
    }
  }

  private scheduleTitleNotice(delayMs: number): void {
    if (this.titleNoticeTimer) return;
    this.titleNoticeTimer = setTimeout(() => {
      this.titleNoticeTimer = null;
      try {
        this.onDeskChanged?.();
      } catch {
        /* Notification failure must never stall title probing. */
      }
    }, delayMs);
  }

  refreshItemTitle(itemId: string): { ok: true; queued: boolean } | DeskErrorResult {
    if (!validateId(itemId, '条目 ID').ok) return errorResult('INVALID_INPUT', '条目 ID 无效');
    const row = this.database()
      .prepare('SELECT * FROM study_desk_items WHERE id = ? AND hidden = 0')
      .get(itemId) as Row | undefined;
    if (!row) return errorResult('ITEM_NOT_FOUND', '条目不存在');
    const item = toDeskItemRow(row);
    if (item.kind !== 'web_video' || !item.source_url) return { ok: true, queued: false };
    void this.queueTitle(item.id, item.source_url, item.title);
    return { ok: true, queued: true };
  }

  moveItems(input: {
    itemIds: string[];
    projectId: string | null;
  }): { ok: true; moved: number } | DeskErrorResult {
    try {
      if (
        !input ||
        !Array.isArray(input.itemIds) ||
        input.itemIds.length > DESK_LIMITS.MAX_BATCH_ENTRIES ||
        !input.itemIds.length ||
        new Set(input.itemIds).size !== input.itemIds.length ||
        input.itemIds.some((id) => !validateId(id, '条目 ID').ok) ||
        (input.projectId !== null && !validateId(input.projectId, '项目 ID').ok)
      )
        return errorResult('INVALID_INPUT', '条目或项目无效');
      return runImmediate(this.database(), (db) => {
        if (input.projectId) {
          const project = db
            .prepare('SELECT archived_at FROM study_projects WHERE id = ?')
            .get(input.projectId) as Row | undefined;
          if (!project) return errorResult('PROJECT_NOT_FOUND', '项目不存在');
          if (project.archived_at) return errorResult('PROJECT_ARCHIVED', '项目已归档');
        }
        for (const id of input.itemIds)
          if (!db.prepare('SELECT id FROM study_desk_items WHERE id = ? AND hidden = 0').get(id))
            return errorResult('ITEM_NOT_FOUND', '条目不存在');
        for (const id of input.itemIds)
          db.prepare('UPDATE study_desk_items SET project_id = ?, updated_at = ? WHERE id = ?').run(
            input.projectId,
            this.nowIso(),
            id
          );
        return { ok: true as const, moved: input.itemIds.length };
      });
    } catch (error) {
      return errorResult('INTERNAL_ERROR', safeErrorMessage(error));
    }
  }

  attachTaskToItem(
    itemId: unknown,
    taskId: unknown,
    packId?: string | null,
    vaultRelPath?: string | null
  ): DeskStartDistillResult {
    try {
      const itemCheck = validateId(itemId, '条目 ID');
      if (!itemCheck.ok) return errorResult('INVALID_INPUT', itemCheck.error);
      const taskCheck = validateId(taskId, '任务 ID');
      if (!taskCheck.ok) return errorResult('INVALID_INPUT', taskCheck.error);
      const id = itemCheck.value;
      const tid = taskCheck.value;
      const result = runImmediate(this.database(), (db) => {
        const itemRaw = db
          .prepare('SELECT * FROM study_desk_items WHERE id = ? AND hidden = 0')
          .get(id) as Row | undefined;
        if (!itemRaw) {
          return { ok: false as const, code: 'ITEM_NOT_FOUND' as const, error: '条目不存在' };
        }
        const item = toDeskItemRow(itemRaw);
        if (item.kind === 'todo') {
          return {
            ok: false as const,
            code: 'VALIDATION_FAILED' as const,
            error: 'Todo 不能关联蒸馏任务'
          };
        }
        const task = this.loadTaskRowById(db, tid);
        if (!task || !isVideoDistillTask(task)) {
          return {
            ok: false as const,
            code: 'VALIDATION_FAILED' as const,
            error: '任务不存在或不是视频任务'
          };
        }
        if (item.kind === 'web_video') {
          const parsed = parseWebSource(task.sourceUrl);
          if (!parsed.ok || (item.source_key && parsed.sourceKey !== item.source_key)) {
            return {
              ok: false as const,
              code: 'VALIDATION_FAILED' as const,
              error: '任务来源与条目不一致'
            };
          }
        } else {
          const taskSha = validLocalSha(task.vaultVideoSha256);
          if (taskSha) {
            if (!item.sha256 || taskSha !== validLocalSha(item.sha256)) {
              return {
                ok: false as const,
                code: 'VALIDATION_FAILED' as const,
                error: '任务来源与本地视频摘要不一致'
              };
            }
          } else {
            const taskPath = task.localPath || task.sourceOriginalPath;
            const comparableTaskPath =
              taskPath && path.isAbsolute(taskPath) ? path.resolve(taskPath) : null;
            const comparableItemPath =
              item.local_path && path.isAbsolute(item.local_path)
                ? path.resolve(item.local_path)
                : null;
            if (
              !comparableTaskPath ||
              !comparableItemPath ||
              comparableTaskPath !== comparableItemPath
            ) {
              return {
                ok: false as const,
                code: 'VALIDATION_FAILED' as const,
                error: '任务来源与本地视频不一致'
              };
            }
          }
        }
        if (item.task_id && item.task_id !== tid) {
          const existingTask = this.loadTaskRowById(db, item.task_id);
          if (existingTask && isActiveTaskStatus(existingTask.status)) {
            return {
              ok: false as const,
              code: 'VALIDATION_FAILED' as const,
              error: '该条目已有关联的进行中任务'
            };
          }
        }
        const checkedPack =
          packId === undefined || packId === null
            ? null
            : typeof packId === 'string'
              ? packId.trim() || null
              : null;
        const nextPack = checkedPack ?? task.packId ?? item.pack_id;
        const verifiedVaultPath =
          item.kind === 'local_video' &&
          vaultRelPath &&
          isSafeVaultVideoRelPath(vaultRelPath) &&
          task.vaultVideoSha256 &&
          validLocalSha(task.vaultVideoSha256) === validLocalSha(item.sha256)
            ? vaultRelPath
            : null;
        db.prepare(
          'UPDATE study_desk_items SET task_id = ?, pack_id = ?, vault_rel_path = COALESCE(?, vault_rel_path), updated_at = ? WHERE id = ?'
        ).run(tid, nextPack, verifiedVaultPath, this.nowIso(), id);
        return { ok: true as const, taskId: tid, packId: nextPack };
      });
      if (!result.ok) return errorResult(result.code, result.error);
      return { ok: true, itemId: id, taskId: result.taskId, packId: result.packId };
    } catch (error) {
      return errorResult('INTERNAL_ERROR', safeErrorMessage(error));
    }
  }

  recordDistilledCredential(
    input: DeskRecordDistilledCredentialInput,
    connection?: DatabaseSync | null
  ): DeskRecordDistilledCredentialResult {
    try {
      const db = connection ?? this.database();
      return runImmediate(db, () => this.recordDistilledCredentialInline(db, input));
    } catch (error) {
      return errorResult('INTERNAL_ERROR', safeErrorMessage(error));
    }
  }

  private recordDistilledCredentialInline(
    db: DatabaseSync,
    input: DeskRecordDistilledCredentialInput
  ): DeskRecordDistilledCredentialResult {
    ensureStudyDeskTables(db);
    const taskIdCheck = validateId(input?.taskId, '任务 ID');
    if (!taskIdCheck.ok) return errorResult('INVALID_INPUT', taskIdCheck.error);
    const taskId = taskIdCheck.value;
    const task = this.loadTaskRowById(db, taskId);
    if (task && !isVideoDistillTask(task)) {
      return {
        ok: true,
        itemId: null,
        sourceKey: null,
        created: false,
        updated: false,
        needsSourceLink: false,
        skipped: true,
        reason: 'non_video_task'
      };
    }
    if (input.kind !== undefined && input.kind !== 'web_video' && input.kind !== 'local_video') {
      return errorResult('INVALID_INPUT', '来源类型无效');
    }
    const linkedItemRow = db
      .prepare(
        "SELECT * FROM study_desk_items WHERE task_id = ? AND kind IN ('web_video', 'local_video') ORDER BY hidden ASC, created_at ASC LIMIT 1"
      )
      .get(taskId) as Row | undefined;
    const linkedItem = linkedItemRow ? toDeskItemRow(linkedItemRow) : null;
    const kind: 'web_video' | 'local_video' | null =
      input.kind ??
      (task?.kind === 'web_distill'
        ? 'web_video'
        : task?.kind === 'local_video'
          ? 'local_video'
          : linkedItem?.kind === 'web_video' || linkedItem?.kind === 'local_video'
            ? linkedItem.kind
            : null);
    if (!kind) {
      return {
        ok: true,
        itemId: null,
        sourceKey: null,
        created: false,
        updated: false,
        needsSourceLink: false,
        skipped: true,
        reason: 'missing_kind'
      };
    }

    const packId = nullableString(input.packId) ?? task?.packId ?? linkedItem?.pack_id ?? null;
    let noteRelPath: string | null = null;
    if (input.noteRelPath !== undefined && input.noteRelPath !== null && input.noteRelPath !== '') {
      if (!isSafeVaultNoteRelPath(input.noteRelPath)) {
        return errorResult('INVALID_INPUT', '成品笔记相对路径无效');
      }
      noteRelPath = input.noteRelPath.trim();
    }
    const nowIso = this.nowIso();
    const explicitDistilledAt =
      input.distilledAt !== undefined && input.distilledAt !== null && input.distilledAt !== '';
    const distilled =
      explicitDistilledAt ||
      input.distilled === true ||
      noteRelPath !== null ||
      task?.status === 'distilled';
    const distilledAt = distilled
      ? (nullableString(input.distilledAt) ??
        (task?.status === 'distilled' ? task.updatedAt || nowIso : nowIso))
      : null;

    // An unfinished task is not a completion credential. Preserve user rows
    // (including user-hidden rows), unbind dead task/pack references, and
    // remove only system-only residual placeholders for this exact task.
    const hasDistilledLink = Boolean(
      db
        .prepare(
          'SELECT 1 FROM study_desk_items WHERE task_id = ? AND (distilled_at IS NOT NULL OR note_rel_path IS NOT NULL) LIMIT 1'
        )
        .get(taskId)
    );
    if (!distilled && !hasDistilledLink) {
      db.prepare(
        `DELETE FROM study_desk_items
         WHERE task_id = ? AND hidden = 1 AND claim_id IN ('credential', 'needs_source_link')
           AND distilled_at IS NULL AND note_rel_path IS NULL`
      ).run(taskId);
      db.prepare(
        `UPDATE study_desk_items
         SET task_id = NULL, pack_id = NULL, updated_at = ?
         WHERE task_id = ? AND distilled_at IS NULL AND note_rel_path IS NULL`
      ).run(nowIso, taskId);
      return {
        ok: true,
        itemId: null,
        sourceKey: null,
        created: false,
        updated: false,
        needsSourceLink: false,
        skipped: true,
        reason: 'no_credential'
      };
    }

    let sourceKey: string | null = null;
    let sourceUrl: string | null = null;
    let localPath: string | null = null;
    let vaultRelPath: string | null = null;
    let sha256: string | null = null;
    let bytes: number | null = null;
    let feedContainerUrl = false;
    let title = sanitizeDerivedTitle(
      nullableString(input.title) ??
        task?.title ??
        task?.lesson ??
        linkedItem?.title ??
        (kind === 'web_video' ? '网页视频' : '本地视频'),
      kind === 'web_video' ? '网页视频' : '本地视频'
    );

    if (kind === 'web_video') {
      const rawUrl =
        nullableString(input.sourceUrl) ?? task?.sourceUrl ?? linkedItem?.source_url ?? null;
      const candidates = [
        nullableString(input.sourceUrl),
        nullableString(task?.sourceUrl),
        nullableString(linkedItem?.source_url)
      ].filter((value): value is string => Boolean(value));
      let parsed: ReturnType<typeof parseWebSource> | null = null;
      for (const candidate of candidates) {
        const attempt = parseWebSource(candidate);
        if (attempt.ok) {
          parsed = attempt;
          break;
        }
      }
      if (parsed?.ok) {
        sourceKey = parsed.sourceKey;
        sourceUrl = parsed.sourceUrl;
        if (helpTitleUnset(input.title)) title = sanitizeDerivedTitle(parsed.label, '网页视频');
      } else if (
        candidates.length > 0 &&
        candidates.every((value) => isDouyinFeedContainerUrl(value))
      ) {
        feedContainerUrl = true;
        sourceUrl = rawUrl;
      } else if (!task) {
        const provided = nullableString(input.sourceKey);
        if (provided && /^web:(?:bvid:.+|url:.+)$/.test(provided)) sourceKey = provided;
        sourceUrl = rawUrl;
      } else if (rawUrl) {
        sourceUrl = rawUrl;
      }
    } else {
      sha256 =
        validLocalSha(input.sha256) ??
        validLocalSha(task?.vaultVideoSha256) ??
        validLocalSha(linkedItem?.sha256);
      bytes =
        validPositiveInteger(input.bytes) ?? task?.vaultVideoBytes ?? linkedItem?.bytes ?? null;
      const providedVaultRel =
        nullableString(input.vaultRelPath) ?? task?.vaultVideoRelPath ?? linkedItem?.vault_rel_path;
      vaultRelPath =
        providedVaultRel && isSafeVaultVideoRelPath(providedVaultRel) ? providedVaultRel : null;
      const providedLocal =
        nullableString(input.localPath) ?? task?.localPath ?? linkedItem?.local_path;
      localPath = providedLocal
        ? path.isAbsolute(providedLocal)
          ? normalizeLocalPath(providedLocal)
          : providedLocal
        : null;
      if (sha256) sourceKey = localVideoSourceKey(sha256);
      else {
        const provided = nullableString(input.sourceKey);
        if (provided && /^local:sha256:[0-9a-f]{64}$/i.test(provided)) {
          sourceKey = `local:sha256:${provided.slice('local:sha256:'.length).toLowerCase()}`;
        }
      }
      if (helpTitleUnset(input.title) && vaultRelPath) {
        title = sanitizeDerivedTitle(path.posix.basename(vaultRelPath), '本地视频');
      }
    }

    if (kind === 'web_video' && !sourceKey && feedContainerUrl) {
      return {
        ok: true,
        itemId: null,
        sourceKey: null,
        created: false,
        updated: false,
        needsSourceLink: false,
        skipped: true,
        reason: 'feed_container_url'
      };
    }

    const findExisting = (): DeskItemRow | null => {
      if (sourceKey) {
        const bySource = db
          .prepare('SELECT * FROM study_desk_items WHERE source_key = ? LIMIT 1')
          .get(sourceKey) as Row | undefined;
        if (bySource) return toDeskItemRow(bySource);
      }
      const byTask = db
        .prepare(
          "SELECT * FROM study_desk_items WHERE task_id = ? AND kind IN ('web_video', 'local_video') ORDER BY hidden ASC, created_at ASC LIMIT 1"
        )
        .get(taskId) as Row | undefined;
      return byTask ? toDeskItemRow(byTask) : null;
    };

    let existing = findExisting();
    if (!sourceKey && !existing && !distilled && !noteRelPath && !packId) {
      return {
        ok: true,
        itemId: null,
        sourceKey: null,
        created: false,
        updated: false,
        needsSourceLink: false,
        skipped: true,
        reason: 'no_credential'
      };
    }

    if (existing && sourceKey && existing.source_key && existing.source_key !== sourceKey) {
      // Same task but a different file/web identity: never overwrite the
      // original record. Try a dedicated row for the new source key instead.
      const byNewSource = db
        .prepare('SELECT * FROM study_desk_items WHERE source_key = ? LIMIT 1')
        .get(sourceKey) as Row | undefined;
      existing = byNewSource ? toDeskItemRow(byNewSource) : null;
    }

    if (existing) {
      const sameTask = !existing.task_id || existing.task_id === taskId;
      const canWriteSource = !existing.source_key || existing.source_key === sourceKey;
      const nextSourceKey = existing.source_key ?? sourceKey;
      const nextSourceUrl = canWriteSource
        ? (existing.source_url ?? sourceUrl)
        : existing.source_url;
      const nextLocalPath = canWriteSource
        ? (existing.local_path ?? localPath)
        : existing.local_path;
      const nextVaultRel = canWriteSource
        ? (existing.vault_rel_path ?? vaultRelPath)
        : existing.vault_rel_path;
      const nextSha = canWriteSource ? (existing.sha256 ?? sha256) : existing.sha256;
      const nextBytes = canWriteSource ? (existing.bytes ?? bytes) : existing.bytes;
      const nextTaskId = existing.task_id ?? taskId;
      const nextPack = sameTask ? (packId ?? existing.pack_id) : existing.pack_id;
      const nextNote = sameTask && noteRelPath ? noteRelPath : existing.note_rel_path;
      const nextDistilled = existing.distilled_at ?? distilledAt;
      if (
        nextSourceKey !== existing.source_key ||
        nextSourceUrl !== existing.source_url ||
        nextLocalPath !== existing.local_path ||
        nextVaultRel !== existing.vault_rel_path ||
        nextSha !== existing.sha256 ||
        nextBytes !== existing.bytes ||
        nextTaskId !== existing.task_id ||
        nextPack !== existing.pack_id ||
        nextNote !== existing.note_rel_path ||
        nextDistilled !== existing.distilled_at
      ) {
        db.prepare(
          `UPDATE study_desk_items SET
             source_key = ?, source_url = ?, local_path = ?, vault_rel_path = ?, sha256 = ?,
             bytes = ?, task_id = ?, pack_id = ?, note_rel_path = ?, distilled_at = ?, updated_at = ?
           WHERE id = ?`
        ).run(
          nextSourceKey,
          nextSourceUrl,
          nextLocalPath,
          nextVaultRel,
          nextSha,
          nextBytes,
          nextTaskId,
          nextPack,
          nextNote,
          nextDistilled,
          nowIso,
          existing.id
        );
        return {
          ok: true,
          itemId: existing.id,
          sourceKey: nextSourceKey,
          created: false,
          updated: true,
          needsSourceLink: !nextSourceKey,
          skipped: false
        };
      }
      return {
        ok: true,
        itemId: existing.id,
        sourceKey: nextSourceKey,
        created: false,
        updated: false,
        needsSourceLink: !nextSourceKey,
        skipped: false
      };
    }

    const id = `desk_${crypto.randomBytes(8).toString('hex')}`;
    const createdAt = task?.createdAt || nowIso;
    let credentialProjectId = nullableString(input.projectId);
    if (credentialProjectId) {
      const projectExists = db
        .prepare('SELECT id FROM study_projects WHERE id = ?')
        .get(credentialProjectId);
      if (!projectExists) credentialProjectId = null;
    }
    db.prepare(
      `INSERT INTO study_desk_items (
         id, kind, title, project_id, source_key, source_url, local_path, vault_rel_path,
         sha256, bytes, task_id, pack_id, note_rel_path, distilled_at, todo_done_at, due_date,
         sort_order, hidden, claim_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, 1, ?, ?, ?)`
    ).run(
      id,
      kind,
      title,
      credentialProjectId,
      sourceKey,
      sourceUrl,
      localPath,
      vaultRelPath,
      sha256,
      bytes,
      taskId,
      packId,
      noteRelPath,
      distilledAt,
      sourceKey ? 'credential' : 'needs_source_link',
      createdAt,
      nowIso
    );
    return {
      ok: true,
      itemId: id,
      sourceKey,
      created: true,
      updated: false,
      needsSourceLink: !sourceKey,
      skipped: false
    };
  }
}

function helpTitleUnset(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && !value.trim());
}

function normalizeVaultRelInput(value: string): string | null {
  if (!isSafeVaultVideoRelPath(value)) return null;
  return value;
}

/**
 * Same-connection hook for TaskStore. It respects an already-open transaction
 * (`db.isTransaction`) so marking complete, publishing a note, or physically
 * deleting a task can retain the red-line credential atomically.
 */
export function recordDistilledCredentialInDb(
  db: DatabaseSync,
  input: DeskRecordDistilledCredentialInput,
  now: () => Date = () => new Date()
): DeskRecordDistilledCredentialResult {
  const service = new StudyDeskHomeService({
    db,
    now,
    backfillOnInit: false
  });
  service.init();
  return service.recordDistilledCredential(input, db);
}

export function createStudyDeskHomeService(
  options: StudyDeskHomeServiceOptions | string
): StudyDeskHomeService {
  const service = new StudyDeskHomeService(options);
  service.init();
  return service;
}
