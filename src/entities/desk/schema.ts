import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { isAllowedVideoExtension } from '../notes/vaultVideoStorage';
import {
  isSafeVaultVideoRelPath,
  matchVaultDistillNote,
  parseWebSource,
  scanVaultDistillNotes,
  type VaultDistillNoteIndex
} from './sourceIdentity';

type Row = Record<string, unknown>;

export const STUDY_DESK_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS study_projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    goal TEXT,
    color INTEGER NOT NULL DEFAULT 0 CHECK (color BETWEEN 0 AND 4),
    start_date TEXT CHECK (
      start_date IS NULL OR (
        length(start_date) = 10 AND
        start_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
      )
    ),
    target_date TEXT CHECK (
      target_date IS NULL OR (
        length(target_date) = 10 AND
        target_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
      )
    ),
    sort_order INTEGER NOT NULL DEFAULT 0,
    archived_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (start_date IS NULL OR target_date IS NULL OR start_date <= target_date)
  );

  CREATE INDEX IF NOT EXISTS idx_study_projects_order
    ON study_projects (archived_at, sort_order, created_at);

  CREATE TABLE IF NOT EXISTS study_desk_items (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('web_video', 'local_video', 'todo')),
    title TEXT NOT NULL,
    project_id TEXT REFERENCES study_projects(id) ON DELETE SET NULL,
    source_key TEXT,
    source_url TEXT,
    local_path TEXT,
    vault_rel_path TEXT,
    relative_dir TEXT,
    sha256 TEXT,
    bytes INTEGER CHECK (bytes IS NULL OR bytes > 0),
    task_id TEXT,
    pack_id TEXT,
    note_rel_path TEXT,
    distilled_at TEXT,
    todo_done_at TEXT,
    due_date TEXT CHECK (
      due_date IS NULL OR (
        length(due_date) = 10 AND
        due_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
      )
    ),
    sort_order INTEGER NOT NULL DEFAULT 0,
    hidden INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)),
    claim_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_desk_items_source_key_unique
    ON study_desk_items (source_key) WHERE source_key IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_desk_items_task_id
    ON study_desk_items (task_id);
  CREATE INDEX IF NOT EXISTS idx_desk_items_project
    ON study_desk_items (project_id, hidden, sort_order);
  CREATE INDEX IF NOT EXISTS idx_desk_items_visible
    ON study_desk_items (hidden, sort_order, created_at);
`;

/**
 * Creates the two desk tables and all indexes without touching user data.
 * Safe to call repeatedly against the existing shared `studydesk.db`.
 */
export function ensureStudyDeskTables(db: DatabaseSync): void {
  db.exec(STUDY_DESK_TABLE_SQL);
  const columns = db.prepare('PRAGMA table_info(study_desk_items)').all() as Row[];
  if (!columns.some((column) => column.name === 'relative_dir')) {
    db.exec('ALTER TABLE study_desk_items ADD COLUMN relative_dir TEXT');
  }
}

export function initStudyDeskSchema(
  db: DatabaseSync,
  options: { setJournalMode?: boolean } = {}
): void {
  if (options.setJournalMode !== false) {
    try {
      db.exec('PRAGMA journal_mode = WAL');
    } catch {
      // In-memory or restricted databases may refuse WAL; continue with defaults.
    }
  }
  db.exec('PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  ensureStudyDeskTables(db);
}

/** Runs a synchronous callback in the connection's current transaction or a fresh one. */
export function runImmediate<T>(db: DatabaseSync, fn: (db: DatabaseSync) => T): T {
  if (db.isTransaction) return fn(db);
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn(db);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback failure
    }
    throw error;
  }
}

function stringValue(value: unknown): string {
  return typeof value === 'string'
    ? value
    : value === null || value === undefined
      ? ''
      : String(value);
}

function nullableString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function nullablePositiveInt(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.floor(parsed);
}

export type DistillTaskSourceKind = 'manual_notes' | 'web_distill' | 'local_video' | 'other';

export interface DistillTaskSourceRow {
  id: string;
  packId: string | null;
  contentProfile: string | null;
  kind: DistillTaskSourceKind;
  status: string;
  error: string | null;
  title: string;
  lesson: string;
  sourceUrl: string;
  localPath: string | null;
  vaultVideoRelPath: string | null;
  vaultVideoSha256: string | null;
  vaultVideoBytes: number | null;
  sourceOriginalPath: string | null;
  createdAt: string;
  updatedAt: string;
}

function normalizeTaskKind(value: unknown): DistillTaskSourceKind {
  if (value === 'manual_notes' || value === 'web_distill' || value === 'local_video') return value;
  return 'other';
}

export function distillTaskSourceFromRow(row: Row): DistillTaskSourceRow {
  return {
    id: stringValue(row.id),
    packId: nullableString(row.pack_id),
    contentProfile: nullableString(row.content_profile),
    kind: normalizeTaskKind(row.kind),
    status: stringValue(row.status) || 'queued',
    error: nullableString(row.error),
    title: stringValue(row.title),
    lesson: stringValue(row.lesson),
    sourceUrl: stringValue(row.source_url),
    localPath: nullableString(row.local_path),
    vaultVideoRelPath: nullableString(row.vault_video_rel_path),
    vaultVideoSha256: nullableString(row.vault_video_sha256),
    vaultVideoBytes: nullablePositiveInt(row.vault_video_bytes),
    sourceOriginalPath: nullableString(row.source_original_path),
    createdAt: stringValue(row.created_at),
    updatedAt: stringValue(row.updated_at)
  };
}

function safeFileUrlPath(raw: string): string | null {
  if (!/^file:\/\//i.test(raw)) return null;
  try {
    const resolved = fileURLToPath(raw);
    return path.isAbsolute(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

export function taskLocalCandidatePaths(task: DistillTaskSourceRow): string[] {
  const raw = [
    task.vaultVideoRelPath,
    task.localPath,
    task.sourceOriginalPath,
    safeFileUrlPath(task.sourceUrl)
  ].filter((value): value is string => Boolean(value && value.trim()));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Only video-bearing distill tasks protect the source identity. `manual_notes`
 * and audio-only captures must never seal an entire lesson page.
 */
export function isVideoDistillTask(task: DistillTaskSourceRow): boolean {
  if (task.kind === 'manual_notes' || task.kind === 'other') return false;
  if (task.contentProfile === 'audio_only') return false;
  if (task.kind === 'web_distill') return true;
  if (task.kind === 'local_video') {
    const candidates = taskLocalCandidatePaths(task);
    if (candidates.some((candidate) => isAllowedVideoExtension(candidate))) return true;
    const hasKnownFile = candidates.some((candidate) => Boolean(path.extname(candidate)));
    if (hasKnownFile) return false;
    return true;
  }
  return false;
}

export interface BackfillDistillSourceOptions {
  now?: () => Date;
  vaultRoot?: string | null;
  noteIndex?: VaultDistillNoteIndex | null;
  /** Optional synchronous resolver for legacy local files that lack a digest. */
  resolveLocalDigest?: (task: DistillTaskSourceRow) => {
    sha256: string;
    bytes: number;
    localPath?: string | null;
    vaultRelPath?: string | null;
  } | null;
}

export interface BackfillDistillSourceIssue {
  taskId: string;
  code: 'invalid_url' | 'short_link' | 'missing_digest' | 'note_conflict' | 'source_conflict';
  message: string;
}

export interface BackfillDistillSourceResult {
  scanned: number;
  indexed: number;
  updated: number;
  skippedNonVideo: number;
  issues: BackfillDistillSourceIssue[];
}

interface ExistingDeskRow {
  id: string;
  kind: string;
  source_key: string | null;
  source_url: string | null;
  local_path: string | null;
  vault_rel_path: string | null;
  sha256: string | null;
  bytes: number | null;
  task_id: string | null;
  pack_id: string | null;
  note_rel_path: string | null;
  distilled_at: string | null;
  hidden: number;
  created_at: string;
}

function readExistingDeskRow(db: DatabaseSync, sql: string, value: string): ExistingDeskRow | null {
  const row = db.prepare(sql).get(value) as Row | undefined;
  if (!row) return null;
  return {
    id: stringValue(row.id),
    kind: stringValue(row.kind),
    source_key: nullableString(row.source_key),
    source_url: nullableString(row.source_url),
    local_path: nullableString(row.local_path),
    vault_rel_path: nullableString(row.vault_rel_path),
    sha256: nullableString(row.sha256),
    bytes: nullablePositiveInt(row.bytes),
    task_id: nullableString(row.task_id),
    pack_id: nullableString(row.pack_id),
    note_rel_path: nullableString(row.note_rel_path),
    distilled_at: nullableString(row.distilled_at),
    hidden: Number(row.hidden) === 1 ? 1 : 0,
    created_at: stringValue(row.created_at)
  };
}

/**
 * First-migration backfill: scans existing video distill tasks (skipping
 * `manual_notes` and audio-only captures) and materializes hidden desk
 * credentials keyed by trusted source identity. It also indexes verified Vault
 * finished notes when a Vault root / note index is supplied. Existing visible
 * rows are enriched, never duplicated or un-hidden.
 */
export function backfillExistingDistillSources(
  db: DatabaseSync,
  options: BackfillDistillSourceOptions = {}
): BackfillDistillSourceResult {
  ensureStudyDeskTables(db);
  const result: BackfillDistillSourceResult = {
    scanned: 0,
    indexed: 0,
    updated: 0,
    skippedNonVideo: 0,
    issues: []
  };
  const hasTaskTable = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'distill_tasks'")
    .get();
  if (!hasTaskTable) return result;

  const nowIso = (options.now ? options.now() : new Date()).toISOString();
  const noteIndex =
    options.noteIndex !== undefined
      ? options.noteIndex
      : options.vaultRoot
        ? scanVaultDistillNotes(options.vaultRoot)
        : null;

  return runImmediate(db, () => {
    const taskRows = db.prepare('SELECT * FROM distill_tasks').all() as Row[];
    for (const rawTask of taskRows) {
      result.scanned += 1;
      const task = distillTaskSourceFromRow(rawTask);
      if (!task.id) continue;
      if (!isVideoDistillTask(task)) {
        result.skippedNonVideo += 1;
        continue;
      }

      let noteRelPath: string | null = null;
      let noteVerified = false;
      let noteMtimeMs: number | null = null;
      if (noteIndex) {
        const matched = matchVaultDistillNote(noteIndex, {
          taskId: task.id,
          packId: task.packId
        });
        if (matched.status === 'verified') {
          noteVerified = true;
          noteRelPath = matched.note.relPath;
          noteMtimeMs = matched.note.mtimeMs;
        } else if (matched.status === 'conflict') {
          result.issues.push({
            taskId: task.id,
            code: 'note_conflict',
            message: '成品笔记与任务绑定存在冲突，已保留完成状态但未指向具体笔记'
          });
        }
      }

      const distilled = task.status === 'distilled' || noteVerified;
      const distilledAt = distilled
        ? noteVerified && noteMtimeMs !== null
          ? new Date(noteMtimeMs).toISOString()
          : task.updatedAt || nowIso
        : null;

      let kind: 'web_video' | 'local_video';
      let sourceKey: string;
      let sourceUrl: string | null = null;
      let localPath: string | null = null;
      let vaultRelPath: string | null = null;
      let sha256: string | null = null;
      let bytes: number | null = null;
      let title: string;

      if (task.kind === 'web_distill') {
        const parsed = parseWebSource(task.sourceUrl);
        if (!parsed.ok) {
          result.issues.push({
            taskId: task.id,
            code: parsed.reason === 'short_link' ? 'short_link' : 'invalid_url',
            message: parsed.message
          });
          continue;
        }
        kind = 'web_video';
        sourceKey = parsed.sourceKey;
        sourceUrl = parsed.sourceUrl;
        title = task.title || task.lesson || parsed.label;
      } else {
        kind = 'local_video';
        let digestSha = task.vaultVideoSha256?.toLowerCase() ?? '';
        let digestBytes = task.vaultVideoBytes;
        let resolvedLocalPath = task.localPath;
        let resolvedVaultRel = task.vaultVideoRelPath;
        if ((!/^[0-9a-f]{64}$/.test(digestSha) || !digestBytes) && options.resolveLocalDigest) {
          const resolved = options.resolveLocalDigest(task);
          if (resolved) {
            digestSha = resolved.sha256.toLowerCase();
            digestBytes = resolved.bytes;
            resolvedLocalPath = resolved.localPath ?? resolvedLocalPath;
            resolvedVaultRel = resolved.vaultRelPath ?? resolvedVaultRel;
          }
        }
        if (!/^[0-9a-f]{64}$/.test(digestSha)) {
          result.issues.push({
            taskId: task.id,
            code: 'missing_digest',
            message: '本地视频任务缺少可信 SHA-256，已跳过自动回填以避免按文件名误封'
          });
          continue;
        }
        if (!digestBytes || !Number.isSafeInteger(digestBytes)) {
          result.issues.push({
            taskId: task.id,
            code: 'missing_digest',
            message: '本地视频任务缺少字节数校验，请重新核验源文件'
          });
        }
        sha256 = digestSha;
        bytes = digestBytes && digestBytes > 0 ? digestBytes : null;
        sourceKey = `local:sha256:${digestSha}`;
        vaultRelPath =
          resolvedVaultRel && isSafeVaultVideoRelPath(resolvedVaultRel) ? resolvedVaultRel : null;
        localPath = resolvedLocalPath ? path.normalize(resolvedLocalPath) : null;
        title =
          task.title ||
          task.lesson ||
          (vaultRelPath ? path.posix.basename(vaultRelPath) : '') ||
          (localPath ? path.basename(localPath, path.extname(localPath)) : '') ||
          '本地视频';
      }

      let existing = readExistingDeskRow(
        db,
        'SELECT * FROM study_desk_items WHERE source_key = ? LIMIT 1',
        sourceKey
      );
      if (!existing) {
        existing = readExistingDeskRow(
          db,
          "SELECT * FROM study_desk_items WHERE task_id = ? AND kind IN ('web_video', 'local_video') ORDER BY hidden ASC, created_at ASC LIMIT 1",
          task.id
        );
      }

      if (existing) {
        if (existing.source_key && existing.source_key !== sourceKey) {
          result.issues.push({
            taskId: task.id,
            code: 'source_conflict',
            message: '该任务已绑定另一来源身份，未覆盖已有防重记录'
          });
          continue;
        }
        const sameTask = !existing.task_id || existing.task_id === task.id;
        const nextSourceKey = existing.source_key ?? sourceKey;
        const nextTaskId = existing.task_id ?? task.id;
        const nextPackId = sameTask ? (task.packId ?? existing.pack_id) : existing.pack_id;
        const nextNoteRel = noteRelPath && sameTask ? noteRelPath : existing.note_rel_path;
        const nextDistilledAt = existing.distilled_at ?? distilledAt;
        const nextSourceUrl = existing.source_url ?? sourceUrl;
        const nextLocalPath = existing.local_path ?? localPath;
        const nextVaultRel = existing.vault_rel_path ?? vaultRelPath;
        const nextSha = existing.sha256 ?? sha256;
        const nextBytes = existing.bytes ?? bytes;
        if (
          nextSourceKey !== existing.source_key ||
          nextTaskId !== existing.task_id ||
          nextPackId !== existing.pack_id ||
          nextNoteRel !== existing.note_rel_path ||
          nextDistilledAt !== existing.distilled_at ||
          nextSourceUrl !== existing.source_url ||
          nextLocalPath !== existing.local_path ||
          nextVaultRel !== existing.vault_rel_path ||
          nextSha !== existing.sha256 ||
          nextBytes !== existing.bytes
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
            nextPackId,
            nextNoteRel,
            nextDistilledAt,
            nowIso,
            existing.id
          );
          result.updated += 1;
        }
        continue;
      }

      const id = `desk_${crypto.randomBytes(8).toString('hex')}`;
      db.prepare(
        `INSERT INTO study_desk_items (
           id, kind, title, project_id, source_key, source_url, local_path, vault_rel_path,
           sha256, bytes, task_id, pack_id, note_rel_path, distilled_at, todo_done_at, due_date,
           sort_order, hidden, claim_id, created_at, updated_at
         ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, 1, 'backfill', ?, ?)`
      ).run(
        id,
        kind,
        title,
        sourceKey,
        sourceUrl,
        localPath,
        vaultRelPath,
        sha256,
        bytes,
        task.id,
        task.packId,
        noteRelPath,
        distilledAt,
        task.createdAt || nowIso,
        nowIso
      );
      result.indexed += 1;
    }
    return result;
  });
}
