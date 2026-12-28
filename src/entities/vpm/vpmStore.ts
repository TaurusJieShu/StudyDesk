import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export interface ArtifactRow {
  id: string;
  pack: string;
  kind: 'frame' | 'region';
  cardId: string;
  t: number;
  sampledT: number;
  width: number;
  height: number;
  mimeType: 'image/jpeg' | 'image/png';
  sha256: string;
  region: Record<string, unknown> | null;
  created: number;
}

export interface VpmRecord {
  id: string;
  kind: 'evidence' | 'issue';
  pack: string;
  status: string;
  created: number;
  updated: number;
  data: Record<string, unknown>;
  history: Array<Record<string, unknown>>;
}

export interface ExportRow {
  id: string;
  pack: string;
  filename: string;
  filePath: string;
  size: number;
  sha256: string;
  created: number;
  missing: unknown[];
  limitations: string[];
}

type Row = Record<string, unknown>;
type RecordTable = 'vpm_evidence' | 'vpm_issues';

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToArtifact(row: Row): ArtifactRow {
  return {
    id: String(row.id ?? ''),
    pack: String(row.pack ?? ''),
    kind: row.kind === 'region' ? 'region' : 'frame',
    cardId: String(row.card_id ?? ''),
    t: Number(row.t) || 0,
    sampledT: Number(row.sampled_t) || 0,
    width: Number(row.width) || 0,
    height: Number(row.height) || 0,
    mimeType: row.mime_type === 'image/png' ? 'image/png' : 'image/jpeg',
    sha256: String(row.sha256 ?? ''),
    region: parseJson<Record<string, unknown> | null>(row.region, null),
    created: Number(row.created) || 0
  };
}

function rowToRecord(row: Row, kind: 'evidence' | 'issue'): VpmRecord {
  return {
    id: String(row.id ?? ''),
    kind,
    pack: String(row.pack ?? ''),
    status: String(row.status ?? ''),
    created: Number(row.created) || 0,
    updated: Number(row.updated) || 0,
    data: parseJson<Record<string, unknown>>(row.data, {}),
    history: parseJson<Array<Record<string, unknown>>>(row.history, [])
  };
}

function rowToExport(row: Row): ExportRow {
  return {
    id: String(row.id ?? ''),
    pack: String(row.pack ?? ''),
    filename: String(row.filename ?? ''),
    filePath: String(row.file_path ?? ''),
    size: Number(row.size) || 0,
    sha256: String(row.sha256 ?? ''),
    created: Number(row.created) || 0,
    missing: parseJson<unknown[]>(row.missing, []),
    limitations: parseJson<string[]>(row.limitations, [])
  };
}

/**
 * VPM-compatible review records live next to the capture store (same
 * studydesk.db): artifacts, evidence, issues and exported review bundles.
 * They are backend material, never written into the vault.
 */
export class VpmStore {
  readonly dbPath: string;
  private db: DatabaseSync | null = null;

  constructor(dbPath: string) {
    this.dbPath = path.resolve(dbPath);
  }

  init(): void {
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS vpm_artifacts (
        id TEXT PRIMARY KEY,
        pack TEXT NOT NULL,
        kind TEXT NOT NULL,
        card_id TEXT NOT NULL,
        t REAL NOT NULL,
        sampled_t REAL NOT NULL,
        width INTEGER NOT NULL,
        height INTEGER NOT NULL,
        mime_type TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        region TEXT,
        created INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_vpm_artifacts_pack ON vpm_artifacts (pack);
      CREATE TABLE IF NOT EXISTS vpm_evidence (
        id TEXT PRIMARY KEY,
        pack TEXT NOT NULL,
        status TEXT NOT NULL,
        created INTEGER NOT NULL,
        updated INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        idempotency_key TEXT UNIQUE,
        data TEXT NOT NULL,
        history TEXT NOT NULL DEFAULT '[]'
      );
      CREATE INDEX IF NOT EXISTS idx_vpm_evidence_pack ON vpm_evidence (pack, created);
      CREATE TABLE IF NOT EXISTS vpm_issues (
        id TEXT PRIMARY KEY,
        pack TEXT NOT NULL,
        status TEXT NOT NULL,
        created INTEGER NOT NULL,
        updated INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        idempotency_key TEXT UNIQUE,
        data TEXT NOT NULL,
        history TEXT NOT NULL DEFAULT '[]'
      );
      CREATE INDEX IF NOT EXISTS idx_vpm_issues_pack ON vpm_issues (pack, status, created);
      CREATE TABLE IF NOT EXISTS vpm_exports (
        id TEXT PRIMARY KEY,
        pack TEXT NOT NULL,
        filename TEXT NOT NULL,
        file_path TEXT NOT NULL,
        size INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        created INTEGER NOT NULL,
        missing TEXT NOT NULL DEFAULT '[]',
        limitations TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE IF NOT EXISTS vpm_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated INTEGER NOT NULL
      );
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
    if (!this.db) throw new Error('vpm store is not initialized');
    return this.db;
  }

  insertArtifact(row: ArtifactRow): ArtifactRow {
    const existing = this.getArtifact(row.id);
    if (existing) return existing;
    this.database()
      .prepare(
        `INSERT INTO vpm_artifacts (id, pack, kind, card_id, t, sampled_t, width, height, mime_type, sha256, region, created)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.id,
        row.pack,
        row.kind,
        row.cardId,
        row.t,
        row.sampledT,
        row.width,
        row.height,
        row.mimeType,
        row.sha256,
        row.region ? JSON.stringify(row.region) : null,
        row.created
      );
    return row;
  }

  getArtifact(id: string): ArtifactRow | null {
    const row = this.database().prepare('SELECT * FROM vpm_artifacts WHERE id = ?').get(id) as
      Row | undefined;
    return row ? rowToArtifact(row) : null;
  }

  findByKey(table: RecordTable, key: string): VpmRecord | null {
    const row = this.database()
      .prepare(`SELECT * FROM ${table} WHERE idempotency_key = ?`)
      .get(key) as Row | undefined;
    return row ? rowToRecord(row, table === 'vpm_evidence' ? 'evidence' : 'issue') : null;
  }

  findByHash(table: RecordTable, pack: string, contentHash: string): VpmRecord | null {
    const row = this.database()
      .prepare(
        `SELECT * FROM ${table} WHERE pack = ? AND content_hash = ? ORDER BY created ASC LIMIT 1`
      )
      .get(pack, contentHash) as Row | undefined;
    return row ? rowToRecord(row, table === 'vpm_evidence' ? 'evidence' : 'issue') : null;
  }

  insertRecord(
    table: RecordTable,
    record: VpmRecord,
    contentHash: string,
    idempotencyKey: string | null
  ): void {
    this.database()
      .prepare(
        `INSERT INTO ${table} (id, pack, status, created, updated, content_hash, idempotency_key, data, history)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.pack,
        record.status,
        record.created,
        record.updated,
        contentHash,
        idempotencyKey,
        JSON.stringify(record.data),
        JSON.stringify(record.history)
      );
  }

  getRecord(table: RecordTable, id: string): VpmRecord | null {
    const row = this.database().prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as
      Row | undefined;
    return row ? rowToRecord(row, table === 'vpm_evidence' ? 'evidence' : 'issue') : null;
  }

  updateRecord(
    table: RecordTable,
    id: string,
    status: string,
    history: Array<Record<string, unknown>>,
    updated: number
  ): VpmRecord | null {
    this.database()
      .prepare(`UPDATE ${table} SET status = ?, history = ?, updated = ? WHERE id = ?`)
      .run(status, JSON.stringify(history), updated, id);
    return this.getRecord(table, id);
  }

  listRecords(
    table: RecordTable,
    options: { pack?: string; status?: string; offset: number; limit: number }
  ): { items: VpmRecord[]; total: number } {
    const clauses: string[] = [];
    const params: Array<string> = [];
    if (options.pack) {
      clauses.push('pack = ?');
      params.push(options.pack);
    }
    if (options.status) {
      clauses.push('status = ?');
      params.push(options.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const countRow = this.database()
      .prepare(`SELECT COUNT(*) AS n FROM ${table} ${where}`)
      .get(...params) as Row | undefined;
    const rows = this.database()
      .prepare(`SELECT * FROM ${table} ${where} ORDER BY created DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, options.limit, options.offset) as Row[];
    const kind = table === 'vpm_evidence' ? 'evidence' : 'issue';
    return {
      items: rows.map((row) => rowToRecord(row, kind)),
      total: countRow ? Number(countRow.n) || 0 : 0
    };
  }

  insertExport(row: ExportRow): void {
    this.database()
      .prepare(
        `INSERT INTO vpm_exports (id, pack, filename, file_path, size, sha256, created, missing, limitations)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.id,
        row.pack,
        row.filename,
        row.filePath,
        row.size,
        row.sha256,
        row.created,
        JSON.stringify(row.missing),
        JSON.stringify(row.limitations)
      );
  }

  getExport(id: string): ExportRow | null {
    const row = this.database().prepare('SELECT * FROM vpm_exports WHERE id = ?').get(id) as
      Row | undefined;
    return row ? rowToExport(row) : null;
  }

  getMeta(key: string): string | null {
    if (typeof key !== 'string' || !key) return null;
    const row = this.database().prepare('SELECT value FROM vpm_meta WHERE key = ?').get(key) as
      Row | undefined;
    return row && typeof row.value === 'string' ? row.value : null;
  }

  setMeta(key: string, value: string, updated: number): void {
    if (typeof key !== 'string' || !key) return;
    this.database()
      .prepare(
        `INSERT INTO vpm_meta (key, value, updated) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated = excluded.updated`
      )
      .run(key, value, Number.isFinite(updated) ? Math.floor(updated) : 0);
  }
}
