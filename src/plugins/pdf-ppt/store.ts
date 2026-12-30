import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  DocumentExcerpt,
  DocumentKind,
  DocumentRecord,
  NormalizedBBox
} from '../../shared/pdfPpt';

type Row = Record<string, unknown>;

export interface PdfPptStoreConfig {
  /** Main StudyDesk database (`studydesk.db`), shared with cards/tasks. */
  dbPath: string;
  /** Private store root (defaults to the directory containing dbPath). */
  storeRoot?: string;
}

export interface NewDocumentRecord {
  id: string;
  kind: DocumentKind;
  title: string;
  subject: string;
  filePath: string;
  convertedPdfPath: string | null;
  pageCount: number;
  lastPage: number;
  createdAt: string;
  updatedAt: string;
  sourceFingerprint?: string | null;
  previewOnly?: boolean;
  pageCountUnknown?: boolean;
  conversionRevision?: string | null;
}

export interface NewExcerptRecord {
  id: string;
  docId: string;
  page: number;
  bbox: NormalizedBBox;
  imageRelPath: string;
  note: string;
  quoteText: string;
  tags: string[];
  createdAt: string;
  sourceVersion?: string | null;
  /** Frozen page text for this excerpt snapshot; null means legacy/no snapshot. */
  sourcePageText?: string | null;
}

export type StoredExcerpt = Omit<DocumentExcerpt, 'imageUrl'>;

export interface StoredPageSnapshot {
  docId: string;
  sourceVersion: string;
  page: number;
  pageText: string;
  createdAt: string;
}

export interface DocumentPatch {
  title?: string;
  subject?: string;
  convertedPdfPath?: string | null;
  pageCount?: number;
  lastPage?: number;
  updatedAt?: string;
  sourceFingerprint?: string | null;
  previewOnly?: boolean;
  pageCountUnknown?: boolean;
  conversionRevision?: string | null;
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const SAFE_VERSION = /^[A-Za-z0-9_.-]{1,40}$/;

/** Resolve symlinks / dot segments so one physical file has one durable key. */
export function canonicalDocumentPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  }
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function asKind(value: unknown): DocumentKind {
  return value === 'ppt' || value === 'pptx' ? value : 'pdf';
}

function parseTags(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

function parseBBox(raw: unknown): NormalizedBBox {
  const fallback: NormalizedBBox = { x: 0, y: 0, width: 1, height: 1 };
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return fallback;
    const record = parsed as Record<string, unknown>;
    return {
      x: asNumber(record.x),
      y: asNumber(record.y),
      width: asNumber(record.width),
      height: asNumber(record.height)
    };
  } catch {
    return fallback;
  }
}

function rowToDocument(row: Row): DocumentRecord {
  const pageCount = Math.max(0, Math.floor(asNumber(row.page_count)));
  const lastPage = Math.min(
    Math.max(1, Math.floor(asNumber(row.last_page, 1))),
    Math.max(1, pageCount)
  );
  return {
    id: asString(row.id),
    kind: asKind(row.kind),
    title: asString(row.title),
    subject: asString(row.subject),
    filePath: asString(row.file_path),
    convertedPdfPath:
      typeof row.converted_pdf_path === 'string' && row.converted_pdf_path
        ? row.converted_pdf_path
        : null,
    pageCount,
    lastPage,
    excerptCount: Math.max(0, Math.floor(asNumber(row.excerpt_count))),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
    sourceFingerprint:
      typeof row.source_fingerprint === 'string' && row.source_fingerprint
        ? row.source_fingerprint
        : undefined,
    previewOnly: asNumber(row.preview_only) === 1,
    pageCountUnknown: asNumber(row.page_count_unknown) === 1,
    conversionRevision:
      typeof row.conversion_revision === 'string' && row.conversion_revision
        ? row.conversion_revision
        : undefined
  };
}

function rowToExcerpt(row: Row): StoredExcerpt {
  return {
    id: asString(row.id),
    docId: asString(row.doc_id),
    docTitle: asString(row.doc_title),
    subject: asString(row.doc_subject),
    page: Math.max(1, Math.floor(asNumber(row.page, 1))),
    bbox: parseBBox(row.bbox_json),
    imageRelPath: asString(row.image_rel_path),
    note: asString(row.note),
    quoteText: asString(row.quote_text),
    tags: parseTags(row.tags_json),
    createdAt: asString(row.created_at),
    sourceVersion:
      typeof row.source_version === 'string' && row.source_version ? row.source_version : undefined,
    sourcePageText:
      typeof row.source_page_text === 'string' && asNumber(row.source_text_captured) === 1
        ? row.source_page_text
        : undefined
  };
}

const DOCUMENT_SELECT = `
  SELECT d.*,
    (SELECT COUNT(*) FROM pdf_excerpts e WHERE e.doc_id = d.id) AS excerpt_count
  FROM pdf_documents d
`;

const EXCERPT_SELECT = `
  SELECT e.*, d.title AS doc_title, d.subject AS doc_subject
  FROM pdf_excerpts e
  JOIN pdf_documents d ON d.id = e.doc_id
`;

/**
 * PDF / PPT documents and normalized-bbox excerpts live inside the private
 * StudyDesk store (same SQLite database as cards/tasks, never the vault):
 *   assets/docs/<docId>/pages/page-<n>.png   page render cache
 *   assets/docs/<docId>/converted.pdf        PPT/PPTX LibreOffice cache
 *   assets/docs/<docId>/<excerptId>.png      cropped excerpt screenshot
 */
export class PdfPptStore {
  readonly dbPath: string;
  readonly root: string;
  private db: DatabaseSync | null = null;

  constructor(config: PdfPptStoreConfig) {
    this.dbPath = path.resolve(config.dbPath);
    this.root = config.storeRoot ? path.resolve(config.storeRoot) : path.dirname(this.dbPath);
  }

  init(): void {
    fs.mkdirSync(this.root, { recursive: true });
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    fs.mkdirSync(this.resolveAsset('assets/docs'), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS pdf_documents (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        subject TEXT NOT NULL DEFAULT '',
        file_path TEXT NOT NULL,
        canonical_file_path TEXT,
        converted_pdf_path TEXT,
        page_count INTEGER NOT NULL DEFAULT 0,
        last_page INTEGER NOT NULL DEFAULT 1,
        source_fingerprint TEXT,
        preview_only INTEGER NOT NULL DEFAULT 0,
        page_count_unknown INTEGER NOT NULL DEFAULT 0,
        conversion_revision TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pdf_excerpts (
        id TEXT PRIMARY KEY,
        doc_id TEXT NOT NULL,
        page INTEGER NOT NULL,
        bbox_json TEXT NOT NULL,
        image_rel_path TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        quote_text TEXT NOT NULL DEFAULT '',
        tags_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        source_version TEXT,
        source_page_text TEXT,
        source_text_captured INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (doc_id) REFERENCES pdf_documents (id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS pdf_page_snapshots (
        doc_id TEXT NOT NULL,
        source_version TEXT NOT NULL,
        page INTEGER NOT NULL,
        page_text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (doc_id, source_version, page),
        FOREIGN KEY (doc_id) REFERENCES pdf_documents (id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_pdf_documents_updated ON pdf_documents (updated_at);
      CREATE INDEX IF NOT EXISTS idx_pdf_excerpts_doc ON pdf_excerpts (doc_id, page, created_at);
    `);
    const documentColumns = new Set(
      (this.db.prepare('PRAGMA table_info(pdf_documents)').all() as Row[]).map((row) =>
        String(row.name)
      )
    );
    if (!documentColumns.has('source_fingerprint')) {
      this.db.exec('ALTER TABLE pdf_documents ADD COLUMN source_fingerprint TEXT');
    }
    if (!documentColumns.has('preview_only')) {
      this.db.exec('ALTER TABLE pdf_documents ADD COLUMN preview_only INTEGER NOT NULL DEFAULT 0');
    }
    if (!documentColumns.has('page_count_unknown')) {
      this.db.exec(
        'ALTER TABLE pdf_documents ADD COLUMN page_count_unknown INTEGER NOT NULL DEFAULT 0'
      );
    }
    if (!documentColumns.has('conversion_revision')) {
      this.db.exec('ALTER TABLE pdf_documents ADD COLUMN conversion_revision TEXT');
    }
    if (!documentColumns.has('canonical_file_path')) {
      this.db.exec('ALTER TABLE pdf_documents ADD COLUMN canonical_file_path TEXT');
    }
    const excerptColumns = new Set(
      (this.db.prepare('PRAGMA table_info(pdf_excerpts)').all() as Row[]).map((row) =>
        String(row.name)
      )
    );
    if (!excerptColumns.has('source_version')) {
      this.db.exec('ALTER TABLE pdf_excerpts ADD COLUMN source_version TEXT');
    }
    if (!excerptColumns.has('source_page_text')) {
      this.db.exec('ALTER TABLE pdf_excerpts ADD COLUMN source_page_text TEXT');
    }
    if (!excerptColumns.has('source_text_captured')) {
      this.db.exec(
        'ALTER TABLE pdf_excerpts ADD COLUMN source_text_captured INTEGER NOT NULL DEFAULT 0'
      );
    }
    this.migrateDocumentPaths();
  }

  /**
   * Astra #12 P1: make canonical path unique even on databases created before
   * the column existed. Duplicate rows are folded into the oldest/most-used
   * record so excerpt and snapshot references survive; only orphan cache dirs
   * without excerpts are removed.
   */
  private migrateDocumentPaths(): void {
    const db = this.db;
    if (!db) return;
    const rows = db
      .prepare(
        `SELECT rowid AS row_id, id, file_path, canonical_file_path, updated_at
         FROM pdf_documents
         ORDER BY created_at ASC, rowid ASC`
      )
      .all() as Row[];
    const groups = new Map<string, Row[]>();
    let needsMigration = false;
    for (const row of rows) {
      const canonical = canonicalDocumentPath(asString(row.file_path));
      if (row.file_path !== canonical || row.canonical_file_path !== canonical) {
        needsMigration = true;
      }
      const group = groups.get(canonical);
      if (group) {
        group.push(row);
        needsMigration = true;
      } else {
        groups.set(canonical, [row]);
      }
    }
    if (needsMigration) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const removableDocDirs: string[] = [];
        for (const [canonical, group] of groups) {
          let keeper = group[0]!;
          let keeperExcerpts = -1;
          for (const row of group) {
            const count = this.countExcerpts(asString(row.id));
            if (count > keeperExcerpts) {
              keeper = row;
              keeperExcerpts = count;
            }
          }
          const keeperId = asString(keeper.id);
          for (const row of group) {
            if (row === keeper) continue;
            const duplicateId = asString(row.id);
            const duplicateExcerpts = this.countExcerpts(duplicateId);
            db.prepare(
              `INSERT OR IGNORE INTO pdf_page_snapshots
                 (doc_id, source_version, page, page_text, created_at)
               SELECT ?, source_version, page, page_text, created_at
               FROM pdf_page_snapshots WHERE doc_id = ?`
            ).run(keeperId, duplicateId);
            db.prepare('DELETE FROM pdf_page_snapshots WHERE doc_id = ?').run(duplicateId);
            db.prepare('UPDATE pdf_excerpts SET doc_id = ? WHERE doc_id = ?').run(
              keeperId,
              duplicateId
            );
            db.prepare('UPDATE pdf_documents SET updated_at = MAX(updated_at, ?) WHERE id = ?').run(
              asString(row.updated_at),
              keeperId
            );
            db.prepare('DELETE FROM pdf_documents WHERE id = ?').run(duplicateId);
            if (duplicateExcerpts === 0) removableDocDirs.push(duplicateId);
          }
          db.prepare(
            'UPDATE pdf_documents SET file_path = ?, canonical_file_path = ? WHERE id = ?'
          ).run(canonical, canonical, keeperId);
        }
        db.exec('COMMIT');
        for (const duplicateId of removableDocDirs) {
          try {
            fs.rmSync(this.resolveAsset(this.docDirRel(duplicateId)), {
              recursive: true,
              force: true
            });
          } catch {
            // best-effort cleanup; uniqueness must not depend on cache deletion
          }
        }
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore rollback failure
        }
        throw error;
      }
    }
    db.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_pdf_documents_canonical_path ON pdf_documents (canonical_file_path)'
    );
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
    if (!this.db) throw new Error('pdf-ppt store is not initialized');
    return this.db;
  }

  static isValidId(value: string): boolean {
    return SAFE_ID.test(value);
  }

  private assertSafeId(value: string, label: string): string {
    if (!SAFE_ID.test(value)) throw new Error(`非法的 ${label}：${value}`);
    return value;
  }

  resolveAsset(relativePath: string): string {
    if (!relativePath || path.isAbsolute(relativePath)) {
      throw new Error(`Refusing empty or absolute store path: ${relativePath}`);
    }
    const resolvedRoot = path.resolve(this.root);
    const target = path.resolve(resolvedRoot, relativePath);
    const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
    if (target !== resolvedRoot && !target.startsWith(prefix)) {
      throw new Error(`Refusing path outside study store: ${relativePath}`);
    }
    return target;
  }

  docDirRel(docId: string): string {
    return `assets/docs/${this.assertSafeId(docId, 'docId')}`;
  }

  private assertVersion(version: string): string {
    return SAFE_VERSION.test(version) ? version : 'v0';
  }

  versionDirRel(docId: string, version: string): string {
    return `${this.docDirRel(docId)}/${this.assertVersion(version)}`;
  }

  /**
   * P1-09: page caches are namespaced by source snapshot AND render mode. A
   * preview/XML fallback therefore can never be reused after a later full
   * LibreOffice conversion of the same unchanged source fingerprint.
   */
  pageCacheRelPath(
    docId: string,
    page: number,
    version: string,
    mode: 'full' | 'preview' | 'text-card'
  ): string {
    return `${this.versionDirRel(docId, version)}/${mode}/pages/page-${page}.png`;
  }

  pageTextCacheRelPath(
    docId: string,
    page: number,
    version: string,
    mode: 'full' | 'preview' | 'text-card'
  ): string {
    return `${this.versionDirRel(docId, version)}/${mode}/pages/page-${page}.txt`;
  }

  pageSvgCacheRelPath(
    docId: string,
    page: number,
    version: string,
    mode: 'full' | 'preview' | 'text-card'
  ): string {
    return `${this.versionDirRel(docId, version)}/${mode}/pages/page-${page}.svg`;
  }

  pageRelPath(docId: string, page: number, version = 'v0'): string {
    if (!Number.isInteger(page) || page < 1) throw new Error(`非法页码：${page}`);
    return `${this.versionDirRel(docId, version)}/pages/page-${page}.png`;
  }

  pageTextRelPath(docId: string, page: number, version = 'v0'): string {
    if (!Number.isInteger(page) || page < 1) throw new Error(`非法页码：${page}`);
    return `${this.versionDirRel(docId, version)}/pages/page-${page}.txt`;
  }

  pageSvgRelPath(docId: string, page: number, version = 'v0'): string {
    if (!Number.isInteger(page) || page < 1) throw new Error(`非法页码：${page}`);
    return `${this.versionDirRel(docId, version)}/pages/page-${page}.svg`;
  }

  convertedPdfRelPath(docId: string, version = 'v0'): string {
    return `${this.versionDirRel(docId, version)}/converted.pdf`;
  }

  excerptRelPath(docId: string, excerptId: string): string {
    return `${this.docDirRel(docId)}/${this.assertSafeId(excerptId, 'excerptId')}.png`;
  }

  insertDocument(input: NewDocumentRecord): DocumentRecord {
    const requestedId = this.assertSafeId(input.id, 'docId');
    const canonicalPath = canonicalDocumentPath(input.filePath);
    const pageCount = Math.max(0, Math.floor(input.pageCount));
    const db = this.database();
    db.exec('BEGIN IMMEDIATE');
    let resultId = requestedId;
    try {
      const existingRow = db
        .prepare(
          `SELECT id, converted_pdf_path, conversion_revision
           FROM pdf_documents
           WHERE canonical_file_path = ? OR file_path = ?
           ORDER BY created_at ASC, rowid ASC
           LIMIT 1`
        )
        .get(canonicalPath, canonicalPath) as Row | undefined;
      if (existingRow) {
        const existingId = asString(existingRow.id);
        const incomingConverted = input.convertedPdfPath;
        const convertedBelongsToNewId =
          existingId !== requestedId &&
          typeof incomingConverted === 'string' &&
          incomingConverted.startsWith(`assets/docs/${requestedId}/`);
        const existingConverted =
          typeof existingRow.converted_pdf_path === 'string' && existingRow.converted_pdf_path
            ? existingRow.converted_pdf_path
            : null;
        const existingRevision =
          typeof existingRow.conversion_revision === 'string' && existingRow.conversion_revision
            ? existingRow.conversion_revision
            : null;
        db.prepare(
          `UPDATE pdf_documents SET
             kind = ?, title = ?, subject = ?, file_path = ?, canonical_file_path = ?,
             converted_pdf_path = ?, page_count = ?,
             last_page = MIN(MAX(1, last_page), MAX(1, ?)),
             source_fingerprint = ?, preview_only = ?, page_count_unknown = ?,
             conversion_revision = ?, updated_at = ?
           WHERE id = ?`
        ).run(
          input.kind,
          input.title,
          input.subject,
          canonicalPath,
          canonicalPath,
          convertedBelongsToNewId ? existingConverted : incomingConverted,
          pageCount,
          pageCount,
          input.sourceFingerprint ?? null,
          input.previewOnly ? 1 : 0,
          input.pageCountUnknown ? 1 : 0,
          convertedBelongsToNewId ? existingRevision : (input.conversionRevision ?? null),
          input.updatedAt,
          existingId
        );
        resultId = existingId;
      } else {
        db.prepare(
          `INSERT INTO pdf_documents
            (id, kind, title, subject, file_path, canonical_file_path, converted_pdf_path,
             page_count, last_page, source_fingerprint, preview_only, page_count_unknown,
             conversion_revision, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          requestedId,
          input.kind,
          input.title,
          input.subject,
          canonicalPath,
          canonicalPath,
          input.convertedPdfPath,
          pageCount,
          Math.max(1, Math.min(Math.floor(input.lastPage), Math.max(1, pageCount))),
          input.sourceFingerprint ?? null,
          input.previewOnly ? 1 : 0,
          input.pageCountUnknown ? 1 : 0,
          input.conversionRevision ?? null,
          input.createdAt,
          input.updatedAt
        );
      }
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw error;
    }
    const created = this.getDocument(resultId);
    if (!created) throw new Error(`写入文档记录后无法读取：${resultId}`);
    return created;
  }

  getDocument(id: string): DocumentRecord | null {
    if (!SAFE_ID.test(id)) return null;
    const row = this.database().prepare(`${DOCUMENT_SELECT} WHERE d.id = ?`).get(id) as
      Row | undefined;
    return row ? rowToDocument(row) : null;
  }

  findDocumentByPath(filePath: string): DocumentRecord | null {
    const canonicalPath = canonicalDocumentPath(filePath);
    const row = this.database().prepare(
      `${DOCUMENT_SELECT}
         WHERE d.canonical_file_path = ? OR d.file_path = ?
         ORDER BY d.created_at ASC, d.rowid ASC
         LIMIT 1`
    );
    const found = row.get(canonicalPath, canonicalPath) as Row | undefined;
    return found ? rowToDocument(found) : null;
  }

  listDocuments(): DocumentRecord[] {
    const rows = this.database()
      .prepare(`${DOCUMENT_SELECT} ORDER BY d.updated_at DESC, d.created_at DESC, d.id ASC`)
      .all() as Row[];
    return rows.map(rowToDocument);
  }

  updateDocument(id: string, patch: DocumentPatch): DocumentRecord | null {
    const existing = this.getDocument(id);
    if (!existing) return null;
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    if (patch.title !== undefined) {
      sets.push('title = ?');
      params.push(patch.title);
    }
    if (patch.subject !== undefined) {
      sets.push('subject = ?');
      params.push(patch.subject);
    }
    if (patch.convertedPdfPath !== undefined) {
      sets.push('converted_pdf_path = ?');
      params.push(patch.convertedPdfPath);
    }
    let pageCount = existing.pageCount;
    if (patch.pageCount !== undefined) {
      pageCount = Math.max(0, Math.floor(patch.pageCount));
      sets.push('page_count = ?', 'last_page = MIN(MAX(1, last_page), MAX(1, ?))');
      params.push(pageCount, pageCount);
    }
    if (patch.lastPage !== undefined) {
      const clamped = Math.max(1, Math.min(Math.floor(patch.lastPage), Math.max(1, pageCount)));
      sets.push('last_page = ?');
      params.push(clamped);
    }
    if (patch.sourceFingerprint !== undefined) {
      sets.push('source_fingerprint = ?');
      params.push(patch.sourceFingerprint);
    }
    if (patch.previewOnly !== undefined) {
      sets.push('preview_only = ?');
      params.push(patch.previewOnly ? 1 : 0);
    }
    if (patch.pageCountUnknown !== undefined) {
      sets.push('page_count_unknown = ?');
      params.push(patch.pageCountUnknown ? 1 : 0);
    }
    if (patch.conversionRevision !== undefined) {
      sets.push('conversion_revision = ?');
      params.push(patch.conversionRevision);
    }
    sets.push('updated_at = ?');
    params.push(patch.updatedAt ?? new Date().toISOString());
    params.push(id);
    this.database()
      .prepare(`UPDATE pdf_documents SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params);
    return this.getDocument(id);
  }

  touchLastPage(id: string, page: number): DocumentRecord | null {
    const doc = this.getDocument(id);
    if (!doc) return null;
    return this.updateDocument(id, { lastPage: page });
  }

  touchDocument(id: string): void {
    this.database()
      .prepare('UPDATE pdf_documents SET updated_at = ? WHERE id = ?')
      .run(new Date().toISOString(), id);
  }

  deleteDocument(id: string): boolean {
    if (!SAFE_ID.test(id)) return false;
    const db = this.database();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM pdf_excerpts WHERE doc_id = ?').run(id);
      const result = db.prepare('DELETE FROM pdf_documents WHERE id = ?').run(id);
      db.exec('COMMIT');
      return Number(result.changes) > 0;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw error;
    }
  }

  insertExcerpt(input: NewExcerptRecord): StoredExcerpt {
    this.database()
      .prepare(
        `INSERT INTO pdf_excerpts
          (id, doc_id, page, bbox_json, image_rel_path, note, quote_text, tags_json, created_at,
           source_version, source_page_text, source_text_captured)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        this.assertSafeId(input.id, 'excerptId'),
        this.assertSafeId(input.docId, 'docId'),
        Math.max(1, Math.floor(input.page)),
        JSON.stringify(input.bbox),
        input.imageRelPath,
        input.note,
        input.quoteText,
        JSON.stringify(input.tags),
        input.createdAt,
        input.sourceVersion ?? null,
        input.sourcePageText ?? null,
        input.sourcePageText === undefined || input.sourcePageText === null ? 0 : 1
      );
    const created = this.getExcerpt(input.id);
    if (!created) throw new Error(`写入摘录记录后无法读取：${input.id}`);
    return created;
  }

  /**
   * P04: insert the excerpt and touch the parent document inside ONE SQLite
   * transaction so a partial failure never leaves a dangling row/image pair.
   */
  insertExcerptTransactional(
    input: NewExcerptRecord,
    documentPatch: {
      updatedAt: string;
      lastPage?: number;
      /** When set, re-check the document fingerprint inside the transaction. */
      requireSourceFingerprint?: string;
    }
  ): StoredExcerpt {
    const db = this.database();
    db.exec('BEGIN IMMEDIATE');
    try {
      if (
        documentPatch.requireSourceFingerprint !== undefined &&
        this.getDocumentFingerprint(input.docId) !== documentPatch.requireSourceFingerprint
      ) {
        throw new Error(
          '文档版本已变化，请重新加载页面后再保存摘录（expected source version no longer matches）'
        );
      }
      this.insertExcerpt(input);
      const updated = this.updateDocument(input.docId, {
        updatedAt: documentPatch.updatedAt,
        ...(documentPatch.lastPage !== undefined ? { lastPage: documentPatch.lastPage } : {})
      });
      if (!updated) throw new Error(`文档记录不存在：${input.docId}`);
      if (input.sourceVersion) {
        if (input.sourcePageText !== undefined && input.sourcePageText !== null) {
          db.prepare(
            `INSERT INTO pdf_page_snapshots (doc_id, source_version, page, page_text, created_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(doc_id, source_version, page) DO UPDATE SET
               page_text = excluded.page_text,
               created_at = excluded.created_at`
          ).run(
            input.docId,
            input.sourceVersion,
            input.page,
            input.sourcePageText,
            input.createdAt
          );
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw error;
    }
    const created = this.getExcerpt(input.id);
    if (!created) throw new Error(`写入摘录记录后无法读取：${input.id}`);
    return created;
  }

  getExcerpt(id: string): StoredExcerpt | null {
    if (!SAFE_ID.test(id)) return null;
    const row = this.database().prepare(`${EXCERPT_SELECT} WHERE e.id = ?`).get(id) as
      Row | undefined;
    return row ? rowToExcerpt(row) : null;
  }

  listExcerpts(docId?: string): StoredExcerpt[] {
    const db = this.database();
    const rows = (
      docId
        ? db
            .prepare(`${EXCERPT_SELECT} WHERE e.doc_id = ? ORDER BY e.created_at ASC, e.rowid ASC`)
            .all(docId)
        : db.prepare(`${EXCERPT_SELECT} ORDER BY e.created_at ASC, e.rowid ASC`).all()
    ) as Row[];
    return rows.map(rowToExcerpt);
  }

  /** Excerpt image assets referenced by V3 wrong questions (D01). */
  listQuestionImageRefs(): string[] {
    const db = this.database();
    const hasV3 = db
      .prepare(
        "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'practice_v3_questions'"
      )
      .get() as Row | undefined;
    const refs = new Set<string>();
    if (hasV3) {
      const rows = db
        .prepare(
          "SELECT images_json FROM practice_v3_questions WHERE images_json IS NOT NULL AND images_json != '' AND images_json != '[]'"
        )
        .all() as Row[];
      for (const row of rows) {
        for (const ref of parseTags(row.images_json)) refs.add(ref);
      }
    }
    // Legacy practice_questions may store the pdf excerpt path directly.
    const hasLegacy = db
      .prepare(
        "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'practice_questions'"
      )
      .get() as Row | undefined;
    const legacy = hasLegacy
      ? (db
          .prepare(
            "SELECT image_rel_path FROM practice_questions WHERE image_rel_path IS NOT NULL AND image_rel_path LIKE 'assets/docs/%'"
          )
          .all() as Row[])
      : [];
    for (const row of legacy) {
      const value = asString(row.image_rel_path).trim();
      if (value) refs.add(value);
    }
    return [...refs];
  }

  deleteExcerpt(id: string): boolean {
    if (!SAFE_ID.test(id)) return false;
    const result = this.database().prepare('DELETE FROM pdf_excerpts WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  countExcerpts(docId: string): number {
    const row = this.database()
      .prepare('SELECT COUNT(*) AS n FROM pdf_excerpts WHERE doc_id = ?')
      .get(docId) as Row | undefined;
    return row ? Math.max(0, Math.floor(asNumber(row.n))) : 0;
  }

  getDocumentFingerprint(id: string): string | null {
    if (!SAFE_ID.test(id)) return null;
    const row = this.database()
      .prepare('SELECT source_fingerprint FROM pdf_documents WHERE id = ?')
      .get(id) as Row | undefined;
    return typeof row?.source_fingerprint === 'string' ? row.source_fingerprint : null;
  }

  savePageSnapshot(input: StoredPageSnapshot): void {
    this.database()
      .prepare(
        `INSERT INTO pdf_page_snapshots (doc_id, source_version, page, page_text, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(doc_id, source_version, page) DO UPDATE SET
           page_text = excluded.page_text,
           created_at = excluded.created_at`
      )
      .run(
        this.assertSafeId(input.docId, 'docId'),
        input.sourceVersion,
        Math.max(1, Math.floor(input.page)),
        input.pageText,
        input.createdAt
      );
  }

  getPageSnapshot(docId: string, sourceVersion: string, page: number): StoredPageSnapshot | null {
    if (!SAFE_ID.test(docId) || !sourceVersion) return null;
    const row = this.database()
      .prepare(
        `SELECT doc_id, source_version, page, page_text, created_at
         FROM pdf_page_snapshots
         WHERE doc_id = ? AND source_version = ? AND page = ?`
      )
      .get(docId, sourceVersion, Math.max(1, Math.floor(page))) as Row | undefined;
    if (!row) return null;
    return {
      docId: asString(row.doc_id),
      sourceVersion: asString(row.source_version),
      page: Math.max(1, Math.floor(asNumber(row.page, 1))),
      pageText: asString(row.page_text),
      createdAt: asString(row.created_at)
    };
  }
}
