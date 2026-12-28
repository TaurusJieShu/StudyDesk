import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AnnotationStoreLike } from './contracts';
import type { AnnotationColor, WebAnnotation, WebAnnotationKind } from '../shared/webOps';

type Row = Record<string, unknown>;

const ANNOTATION_KINDS: readonly WebAnnotationKind[] = ['highlight', 'note', 'bookmark'];
const ANNOTATION_COLORS: readonly AnnotationColor[] = ['sage', 'amber', 'terracotta'];

function normalizeKind(value: unknown): WebAnnotationKind {
  return ANNOTATION_KINDS.includes(value as WebAnnotationKind)
    ? (value as WebAnnotationKind)
    : 'highlight';
}

function normalizeColor(value: unknown): AnnotationColor {
  return ANNOTATION_COLORS.includes(value as AnnotationColor)
    ? (value as AnnotationColor)
    : 'amber';
}

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function rowToAnnotation(row: Row): WebAnnotation {
  return {
    id: String(row.id ?? ''),
    day: String(row.day ?? ''),
    url: String(row.url ?? ''),
    course: String(row.course ?? ''),
    kind: normalizeKind(row.kind),
    quote: String(row.quote ?? ''),
    comment: String(row.comment ?? ''),
    selector: String(row.selector ?? ''),
    color: normalizeColor(row.color),
    anchorSeconds: numberOrNull(row.anchor_seconds),
    createdAt: String(row.created_at ?? '')
  };
}

export type AddAnnotationInput = Omit<WebAnnotation, 'id' | 'createdAt'> & {
  id?: string;
  createdAt?: string;
};

export interface AnnotationStoreOptions {
  dbPath: string;
  now?: () => Date;
}

/**
 * On-page web highlights & annotations stored in the shared `studydesk.db`
 * (SQLite WAL). Idempotent `init()` mirrors `TaskStore`.
 */
export class AnnotationStore implements AnnotationStoreLike {
  readonly dbPath: string;
  private readonly now: () => Date;
  private db: DatabaseSync | null = null;

  constructor(options: AnnotationStoreOptions | string) {
    const config = typeof options === 'string' ? { dbPath: options } : options;
    this.dbPath = config.dbPath === ':memory:' ? ':memory:' : path.resolve(config.dbPath);
    this.now = config.now ?? (() => new Date());
  }

  init(): void {
    if (this.db) return;
    if (this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }
    const db = new DatabaseSync(this.dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS web_annotations (
        id TEXT PRIMARY KEY,
        day TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL DEFAULT '',
        course TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT 'highlight',
        quote TEXT NOT NULL DEFAULT '',
        comment TEXT NOT NULL DEFAULT '',
        selector TEXT NOT NULL DEFAULT '',
        color TEXT NOT NULL DEFAULT 'amber',
        anchor_seconds REAL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_web_annotations_day
        ON web_annotations (day, created_at);
      CREATE INDEX IF NOT EXISTS idx_web_annotations_url
        ON web_annotations (url, created_at);
    `);
    this.db = db;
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
    if (!this.db) throw new Error('annotation store is not initialized');
    return this.db;
  }

  addAnnotation(input: AddAnnotationInput): WebAnnotation {
    const id =
      typeof input.id === 'string' && input.id.trim()
        ? input.id.trim()
        : `ann_${crypto.randomBytes(8).toString('hex')}`;
    const createdAt =
      typeof input.createdAt === 'string' && input.createdAt
        ? input.createdAt
        : this.now().toISOString();
    const annotation: WebAnnotation = {
      id,
      day: typeof input.day === 'string' ? input.day : '',
      url: typeof input.url === 'string' ? input.url : '',
      course: typeof input.course === 'string' ? input.course : '',
      kind: normalizeKind(input.kind),
      quote: typeof input.quote === 'string' ? input.quote : '',
      comment: typeof input.comment === 'string' ? input.comment : '',
      selector: typeof input.selector === 'string' ? input.selector : '',
      color: normalizeColor(input.color),
      anchorSeconds: numberOrNull(input.anchorSeconds),
      createdAt
    };
    this.database()
      .prepare(
        `INSERT OR REPLACE INTO web_annotations (
           id, day, url, course, kind, quote, comment, selector, color, anchor_seconds, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        annotation.id,
        annotation.day,
        annotation.url,
        annotation.course,
        annotation.kind,
        annotation.quote,
        annotation.comment,
        annotation.selector,
        annotation.color,
        annotation.anchorSeconds,
        annotation.createdAt
      );
    return annotation;
  }

  listAnnotations(filter?: { day?: string; url?: string }): WebAnnotation[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.day) {
      clauses.push('day = ?');
      params.push(filter.day);
    }
    if (filter?.url) {
      clauses.push('url = ?');
      params.push(filter.url);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.database()
      .prepare(`SELECT * FROM web_annotations ${where} ORDER BY created_at ASC, rowid ASC`)
      .all(...params) as Row[];
    return rows.map(rowToAnnotation);
  }

  deleteAnnotation(id: string): boolean {
    if (!id) return false;
    const result = this.database().prepare('DELETE FROM web_annotations WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  clearByUrl(url: string): number {
    if (!url) return 0;
    const result = this.database().prepare('DELETE FROM web_annotations WHERE url = ?').run(url);
    return Number(result.changes) || 0;
  }

  countAnnotations(): number {
    const row = this.database().prepare('SELECT COUNT(*) AS n FROM web_annotations').get() as
      Row | undefined;
    return row ? Number(row.n) || 0 : 0;
  }
}
