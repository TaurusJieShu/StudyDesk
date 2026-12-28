import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type NoteRevisionActor = 'user' | 'agent' | 'ai-draft' | 'restore';

export interface NoteRevisionRecord {
  id: string;
  relPath: string;
  revision: number;
  contentHash: string;
  actor: NoteRevisionActor;
  reason: string;
  operationId: string | null;
  body: string;
  createdAt: string;
}

export interface NoteRevisionSummary {
  id: string;
  relPath: string;
  revision: number;
  contentHash: string;
  actor: NoteRevisionActor;
  reason: string;
  operationId: string | null;
  createdAt: string;
  bytes: number;
}

export interface RecordNoteRevisionInput {
  relPath: string;
  body: string;
  actor: NoteRevisionActor;
  reason: string;
  operationId?: string | null;
}

export interface ExecuteIdempotentParams<T> {
  kind: string;
  operationId: string;
  requestPayload: unknown;
  run: () => T | Promise<T>;
}

export interface ExecuteIdempotentResult<T> {
  replayed: boolean;
  conflict?: boolean;
  error?: string;
  result?: T;
}

export interface OperationReceiptStoreOptions {
  /** Old revisions beyond this cap per relPath are pruned (default 50). */
  maxRevisionsPerNote?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => Date;
}

export const OPERATION_ID_CONFLICT_ERROR = 'operation_id 已用于不同请求参数，拒绝覆盖回放（409）';

export const DEFAULT_MAX_REVISIONS_PER_NOTE = 50;

const MAX_LIST_LIMIT = 500;
const NOTE_REVISION_ACTORS: NoteRevisionActor[] = ['user', 'agent', 'ai-draft', 'restore'];

type Row = Record<string, unknown>;

function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  const valueType = typeof value;
  if (valueType === 'string' || valueType === 'boolean') return JSON.stringify(value);
  if (valueType === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (valueType === 'bigint') return JSON.stringify(String(value));
  if (valueType === 'undefined' || valueType === 'function' || valueType === 'symbol') {
    return 'null';
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => {
      const itemType = typeof item;
      return itemType === 'undefined' || itemType === 'function' || itemType === 'symbol'
        ? 'null'
        : canonicalJson(item);
    });
    return `[${items.join(',')}]`;
  }
  const object = value as { toJSON?: unknown } & Record<string, unknown>;
  if (typeof object.toJSON === 'function') {
    return canonicalJson((object.toJSON as () => unknown).call(object));
  }
  const keys = Object.keys(object)
    .filter((key) => {
      const entry = object[key];
      const entryType = typeof entry;
      return entry !== undefined && entryType !== 'function' && entryType !== 'symbol';
    })
    .sort();
  const fields = keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`);
  return `{${fields.join(',')}}`;
}

/** Deterministic canonical-JSON SHA-256 used to detect operation_id payload conflicts. */
export function computeRequestHash(payload: unknown): string {
  return crypto.createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');
}

function normalizeRelPath(relPath: string): string {
  const normalized = String(relPath ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
  if (!normalized) throw new Error('relPath 不能为空');
  return normalized;
}

function normalizeActor(actor: unknown): NoteRevisionActor {
  if (typeof actor === 'string' && NOTE_REVISION_ACTORS.includes(actor as NoteRevisionActor)) {
    return actor as NoteRevisionActor;
  }
  throw new Error(`未知的修订 actor：${String(actor)}`);
}

function actorFromRow(value: unknown): NoteRevisionActor {
  return typeof value === 'string' && NOTE_REVISION_ACTORS.includes(value as NoteRevisionActor)
    ? (value as NoteRevisionActor)
    : 'user';
}

function rowToSummary(row: Row): NoteRevisionSummary {
  return {
    id: String(row.id ?? ''),
    relPath: String(row.rel_path ?? ''),
    revision: Number(row.revision) || 0,
    contentHash: String(row.content_hash ?? ''),
    actor: actorFromRow(row.actor),
    reason: String(row.reason ?? ''),
    operationId: typeof row.operation_id === 'string' && row.operation_id ? row.operation_id : null,
    createdAt: String(row.created_at ?? ''),
    bytes: Number(row.body_bytes) || 0
  };
}

function rowToRecord(row: Row): NoteRevisionRecord {
  return {
    id: String(row.id ?? ''),
    relPath: String(row.rel_path ?? ''),
    revision: Number(row.revision) || 0,
    contentHash: String(row.content_hash ?? ''),
    actor: actorFromRow(row.actor),
    reason: String(row.reason ?? ''),
    operationId: typeof row.operation_id === 'string' && row.operation_id ? row.operation_id : null,
    body: String(row.body ?? ''),
    createdAt: String(row.created_at ?? '')
  };
}

interface InflightOperation {
  requestHash: string;
  promise: Promise<unknown>;
}

/**
 * Lightweight SQLite store for idempotent operation receipts and note
 * revision snapshots. It can reuse StudyDesk's shared `studydesk.db` (pass
 * `store.dbPath`) or run on a standalone SQLite path.
 */
export class OperationReceiptStore {
  readonly dbPath: string;
  readonly maxRevisionsPerNote: number;
  private readonly now: () => Date;
  private readonly inflight = new Map<string, InflightOperation>();
  private db: DatabaseSync | null = null;

  constructor(dbPath: string, options: OperationReceiptStoreOptions = {}) {
    this.dbPath = path.resolve(dbPath);
    const requestedMax = options.maxRevisionsPerNote;
    this.maxRevisionsPerNote =
      typeof requestedMax === 'number' && Number.isInteger(requestedMax) && requestedMax >= 1
        ? requestedMax
        : DEFAULT_MAX_REVISIONS_PER_NOTE;
    this.now = options.now ?? (() => new Date());
  }

  init(): void {
    if (this.db) return;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS operation_receipts (
        kind TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        response_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (kind, operation_id)
      );
      CREATE TABLE IF NOT EXISTS note_revisions (
        id TEXT PRIMARY KEY,
        rel_path TEXT NOT NULL,
        revision INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        actor TEXT NOT NULL,
        reason TEXT NOT NULL,
        operation_id TEXT,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_note_revisions_path_revision
        ON note_revisions (rel_path, revision DESC);
    `);
  }

  close(): void {
    try {
      this.db?.close();
    } catch {
      // ignore
    }
    this.db = null;
  }

  private database(): DatabaseSync {
    if (!this.db) this.init();
    if (!this.db) throw new Error('operation receipt store is not initialized');
    return this.db;
  }

  private getReceiptRow(kind: string, operationId: string): Row | undefined {
    return this.database()
      .prepare(
        'SELECT request_hash, response_json FROM operation_receipts WHERE kind = ? AND operation_id = ?'
      )
      .get(kind, operationId) as Row | undefined;
  }

  private replayFromRow<T>(row: Row, requestHash: string): ExecuteIdempotentResult<T> {
    if (String(row.request_hash ?? '') !== requestHash) {
      return { replayed: false, conflict: true, error: OPERATION_ID_CONFLICT_ERROR };
    }
    try {
      const result = JSON.parse(String(row.response_json ?? 'null')) as T;
      return { replayed: true, result };
    } catch (error) {
      return {
        replayed: false,
        error: `操作回执损坏：${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  /**
   * Runs `run` at most once per (kind, operationId). Identical payload replays
   * return the stored result without re-running; a different payload returns a
   * 409-style conflict without running or overwriting the receipt.
   */
  async executeIdempotent<T>(
    params: ExecuteIdempotentParams<T>
  ): Promise<ExecuteIdempotentResult<T>> {
    const kind = typeof params.kind === 'string' ? params.kind.trim() : '';
    const operationId = typeof params.operationId === 'string' ? params.operationId.trim() : '';
    if (!kind) throw new Error('kind 不能为空');
    if (!operationId) throw new Error('operationId 不能为空');
    const requestHash = computeRequestHash(params.requestPayload);

    const existing = this.getReceiptRow(kind, operationId);
    if (existing) return this.replayFromRow<T>(existing, requestHash);

    const inflightKey = `${kind}\u0000${operationId}`;
    const pending = this.inflight.get(inflightKey);
    if (pending) {
      if (pending.requestHash !== requestHash) {
        return { replayed: false, conflict: true, error: OPERATION_ID_CONFLICT_ERROR };
      }
      const result = (await pending.promise) as T;
      return { replayed: true, result };
    }

    const promise = Promise.resolve().then(() => params.run());
    this.inflight.set(inflightKey, { requestHash, promise });
    try {
      const result = await promise;
      const responseJson = JSON.stringify(result === undefined ? null : result);
      const createdAt = this.now().toISOString();
      const inserted = this.database()
        .prepare(
          `INSERT OR IGNORE INTO operation_receipts
             (kind, operation_id, request_hash, response_json, created_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(kind, operationId, requestHash, responseJson, createdAt);
      if (Number(inserted.changes) === 0) {
        const raced = this.getReceiptRow(kind, operationId);
        if (raced) return this.replayFromRow<T>(raced, requestHash);
      }
      return { replayed: false, result };
    } finally {
      this.inflight.delete(inflightKey);
    }
  }

  /**
   * Stores a full body snapshot as the next strictly monotonic revision for
   * `relPath`, pruning revisions beyond `maxRevisionsPerNote`.
   */
  recordNoteRevision(input: RecordNoteRevisionInput): NoteRevisionRecord {
    const relPath = normalizeRelPath(input.relPath);
    const body = typeof input.body === 'string' ? input.body : '';
    const actor = normalizeActor(input.actor);
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    const operationId =
      typeof input.operationId === 'string' && input.operationId.trim()
        ? input.operationId.trim()
        : null;
    const contentHash = crypto.createHash('sha256').update(body, 'utf8').digest('hex');
    const createdAt = this.now().toISOString();
    const db = this.database();

    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db
        .prepare(
          'SELECT COALESCE(MAX(revision), 0) AS max_revision FROM note_revisions WHERE rel_path = ?'
        )
        .get(relPath) as Row | undefined;
      const revision = (row ? Number(row.max_revision) || 0 : 0) + 1;
      const record: NoteRevisionRecord = {
        id: `rev_${crypto.randomBytes(12).toString('hex')}`,
        relPath,
        revision,
        contentHash,
        actor,
        reason,
        operationId,
        body,
        createdAt
      };
      db.prepare(
        `INSERT INTO note_revisions
           (id, rel_path, revision, content_hash, actor, reason, operation_id, body, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        record.id,
        record.relPath,
        record.revision,
        record.contentHash,
        record.actor,
        record.reason,
        record.operationId,
        record.body,
        record.createdAt
      );
      db.prepare(
        `DELETE FROM note_revisions
         WHERE rel_path = ?
           AND revision NOT IN (
             SELECT revision FROM note_revisions
             WHERE rel_path = ?
             ORDER BY revision DESC
             LIMIT ?
           )`
      ).run(relPath, relPath, this.maxRevisionsPerNote);
      db.exec('COMMIT');
      return record;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw error;
    }
  }

  /** Lists revision metadata newest-first without loading the full bodies. */
  listNoteRevisions(relPath: string, limit = 50): NoteRevisionSummary[] {
    const normalized = normalizeRelPath(relPath);
    const requested = typeof limit === 'number' && Number.isFinite(limit) ? Math.trunc(limit) : 50;
    const safeLimit = Math.min(MAX_LIST_LIMIT, Math.max(1, requested));
    const rows = this.database()
      .prepare(
        `SELECT id, rel_path, revision, content_hash, actor, reason, operation_id, created_at,
                LENGTH(CAST(body AS BLOB)) AS body_bytes
         FROM note_revisions
         WHERE rel_path = ?
         ORDER BY revision DESC
         LIMIT ?`
      )
      .all(normalized, safeLimit) as Row[];
    return rows.map(rowToSummary);
  }

  /** Returns one full revision snapshot including its body, or null. */
  getNoteRevision(relPath: string, revision: number): NoteRevisionRecord | null {
    const normalized = normalizeRelPath(relPath);
    if (typeof revision !== 'number' || !Number.isFinite(revision)) return null;
    const row = this.database()
      .prepare('SELECT * FROM note_revisions WHERE rel_path = ? AND revision = ? LIMIT 1')
      .get(normalized, Math.trunc(revision)) as Row | undefined;
    return row ? rowToRecord(row) : null;
  }
}
