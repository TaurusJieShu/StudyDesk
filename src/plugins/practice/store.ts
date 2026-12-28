import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AttemptRecord,
  CorrectionRecord,
  PracticeIntensity,
  PracticePaper,
  QuestionRecord,
  QuestionSourceAnchor,
  QuestionType,
  ReviewBucket
} from '../../shared/practice';
import {
  DEFAULT_EASE_FACTOR,
  DEFAULT_HESITATE_THRESHOLD_SECONDS,
  determineReviewBucket,
  toDate,
  type TimeInput
} from './scheduler';

type Row = Record<string, unknown>;

const QUESTION_TYPES: readonly QuestionType[] = ['single', 'multi', 'blank', 'essay'];
const INTENSITIES: readonly PracticeIntensity[] = ['smart', 'light', 'standard', 'sprint'];
const ANCHOR_KINDS: readonly QuestionSourceAnchor['kind'][] = [
  'video_card',
  'pdf_excerpt',
  'vault_note',
  'manual'
];
const ASSET_PROTOCOL = 'studydesk-asset';

export interface QuestionSchedulingMeta {
  lastCorrect: boolean | null;
  lastHesitant: boolean;
  consecutiveWrong: number;
  priority: number;
  hesitantCount: number;
}

export interface StoredQuestion {
  question: QuestionRecord;
  meta: QuestionSchedulingMeta;
}

export interface QuestionContentUpdate {
  subject: string;
  module: string;
  chapter: string;
  topic: string;
  type: QuestionType;
  stem: string;
  options: string[];
  answer: string;
  analysis: string;
  revision: number;
  updatedAt: string;
}

export interface QuestionScheduleUpdate {
  bucket: ReviewBucket;
  box: number;
  easeFactor: number;
  intervalDays: number;
  nextReviewAt: string | null;
  attemptCount: number;
  wrongCount: number;
  hesitantCount: number;
  lastCorrect: boolean | null;
  lastHesitant: boolean;
  consecutiveWrong: number;
  priority: number;
  lastAttemptAt: string | null;
  updatedAt: string;
}

export interface QuestionRevisionRecord {
  id: string;
  questionId: string;
  revision: number;
  changedFields: string[];
  snapshot: QuestionRecord | null;
  createdAt: string;
}

export interface PracticeSyncReadCtx {
  readonly db: DatabaseSync;
  readonly now: Date;
  getStoredQuestion(id: string, now?: TimeInput, persistBuckets?: boolean): StoredQuestion | null;
  listStoredQuestions(now?: TimeInput, persistBuckets?: boolean): StoredQuestion[];
  getPaper(id: string): PracticePaper | null;
  listPapers(): PracticePaper[];
  getAttempt(id: string): AttemptRecord | null;
  listAttempts(questionId: string): AttemptRecord[];
  listAttemptsSince(sinceIso: string): AttemptRecord[];
  listCorrections(questionId: string): CorrectionRecord[];
  listQuestionRevisions(questionId: string): QuestionRevisionRecord[];
  hasV2PaperMeta(paperId: string): boolean;
  getAttemptExamDates(questionId: string): Map<string, string | null>;
}

export interface PracticeSyncWriteCtx extends PracticeSyncReadCtx {
  insertQuestion(question: QuestionRecord, changedFields: string[]): void;
  updateQuestionContent(
    id: string,
    update: QuestionContentUpdate,
    changedFields: string[],
    now?: TimeInput
  ): StoredQuestion | null;
  insertPaper(paper: PracticePaper): void;
  writeQuestionSchedule(id: string, schedule: QuestionScheduleUpdate): void;
  recordAttempt(attempt: AttemptRecord, schedule: QuestionScheduleUpdate): void;
  applyCorrection(correction: CorrectionRecord, schedule: QuestionScheduleUpdate): void;
  completePaper(id: string, completedAt: string): PracticePaper | null;
  setQuestionSourceAnchor(id: string, anchor: QuestionSourceAnchor | null, updatedAt: string): void;
  setQuestionImageRelPath(id: string, imageRelPath: string | null, updatedAt: string): void;
  setQuestionRevision(id: string, revision: number, updatedAt: string): void;
  appendQuestionRevision(
    questionId: string,
    revision: number,
    changedFields: string[],
    snapshot: QuestionRecord,
    createdAt: string
  ): void;
}

function isThenable(value: unknown): boolean {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function parseStringArray(raw: unknown): string[] {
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

function parseAnchor(raw: unknown): QuestionSourceAnchor | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.kind !== 'string' ||
      !ANCHOR_KINDS.includes(record.kind as QuestionSourceAnchor['kind'])
    ) {
      return null;
    }
    const anchor: QuestionSourceAnchor = { kind: record.kind as QuestionSourceAnchor['kind'] };
    if (typeof record.refId === 'string' && record.refId) anchor.refId = record.refId;
    if (typeof record.label === 'string' && record.label) anchor.label = record.label;
    if (typeof record.url === 'string' && record.url) anchor.url = record.url;
    if (typeof record.seconds === 'number' && Number.isFinite(record.seconds)) {
      anchor.seconds = record.seconds;
    }
    if (typeof record.page === 'number' && Number.isFinite(record.page)) {
      anchor.page = record.page;
    }
    return anchor;
  } catch {
    return null;
  }
}

function booleanOrNull(value: unknown): boolean | null {
  if (value === null || value === undefined) return null;
  return Number(value) === 1;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function toQuestionType(value: unknown): QuestionType {
  return typeof value === 'string' && QUESTION_TYPES.includes(value as QuestionType)
    ? (value as QuestionType)
    : 'single';
}

function toIntensity(value: unknown): PracticeIntensity {
  return typeof value === 'string' && INTENSITIES.includes(value as PracticeIntensity)
    ? (value as PracticeIntensity)
    : 'smart';
}

export function buildImageUrl(imageRelPath: string | null): string | null {
  if (!imageRelPath) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(imageRelPath) || imageRelPath.startsWith('data:')) {
    return imageRelPath;
  }
  const encoded = imageRelPath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `${ASSET_PROTOCOL}://vault/${encoded}`;
}

function parseFrozenQuestions(raw: unknown): QuestionRecord[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is QuestionRecord =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as QuestionRecord).id === 'string' &&
        typeof (item as QuestionRecord).stem === 'string'
    );
  } catch {
    return [];
  }
}

function rowToStoredQuestion(row: Row, now: Date): StoredQuestion {
  const attemptCount = Number(row.attempt_count) || 0;
  const box = Math.min(5, Math.max(0, Number(row.box) || 0));
  const lastCorrect = booleanOrNull(row.last_correct);
  const lastHesitant = Number(row.last_hesitant) === 1;
  const nextReviewAt = stringOrNull(row.next_review_at);
  const imageRelPath = stringOrNull(row.image_rel_path);
  const easeRaw = Number(row.ease_factor);
  const intervalRaw = Number(row.interval_days);
  const question: QuestionRecord = {
    id: String(row.id ?? ''),
    subject: String(row.subject ?? ''),
    module: String(row.module ?? ''),
    chapter: String(row.chapter ?? ''),
    topic: String(row.topic ?? ''),
    type: toQuestionType(row.type),
    stem: String(row.stem ?? ''),
    options: parseStringArray(row.options),
    answer: String(row.answer ?? ''),
    analysis: String(row.analysis ?? ''),
    imageRelPath,
    imageUrl: buildImageUrl(imageRelPath),
    sourceAnchor: parseAnchor(row.source_anchor),
    bucket: determineReviewBucket(
      { attemptCount, box, lastCorrect, lastHesitant, nextReviewAt },
      now
    ),
    box,
    easeFactor: Number.isFinite(easeRaw) && easeRaw > 0 ? easeRaw : DEFAULT_EASE_FACTOR,
    intervalDays: Number.isFinite(intervalRaw) && intervalRaw >= 0 ? intervalRaw : 0,
    nextReviewAt,
    attemptCount,
    wrongCount: Number(row.wrong_count) || 0,
    lastAttemptAt: stringOrNull(row.last_attempt_at),
    revision: Math.max(1, Number(row.revision) || 1),
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? '')
  };
  return {
    question,
    meta: {
      lastCorrect,
      lastHesitant,
      consecutiveWrong: Number(row.consecutive_wrong) || 0,
      priority: Number(row.priority) || 0,
      hesitantCount: Number(row.hesitant_count) || 0
    }
  };
}

function rowToAttempt(row: Row): AttemptRecord {
  const confidence =
    row.confidence === 'hesitant' || row.confidence === 'guessed' ? row.confidence : 'sure';
  return {
    id: String(row.id ?? ''),
    questionId: String(row.question_id ?? ''),
    paperId: stringOrNull(row.paper_id),
    userAnswer: String(row.user_answer ?? ''),
    isCorrect: booleanOrNull(row.is_correct),
    effectiveCorrect: booleanOrNull(row.effective_correct),
    activeSeconds: Number(row.active_seconds) || 0,
    hesitant: Number(row.hesitant) === 1,
    confidence,
    userNote: String(row.user_note ?? ''),
    agentNote: String(row.agent_note ?? ''),
    createdAt: String(row.created_at ?? '')
  };
}

function rowToCorrection(row: Row): CorrectionRecord {
  return {
    id: String(row.id ?? ''),
    attemptId: String(row.attempt_id ?? ''),
    questionId: String(row.question_id ?? ''),
    previousCorrect: booleanOrNull(row.previous_correct),
    newCorrect: Number(row.new_correct) === 1,
    reason: String(row.reason ?? ''),
    createdAt: String(row.created_at ?? '')
  };
}

function rowToPaper(row: Row): PracticePaper {
  const threshold = Number(row.hesitate_threshold_seconds);
  return {
    id: String(row.id ?? ''),
    title: String(row.title ?? ''),
    intensity: toIntensity(row.intensity),
    status: row.status === 'completed' ? 'completed' : 'active',
    questionIds: parseStringArray(row.question_ids),
    frozenQuestions: parseFrozenQuestions(row.frozen_questions_json),
    hesitateThresholdSeconds:
      Number.isFinite(threshold) && threshold > 0 ? threshold : DEFAULT_HESITATE_THRESHOLD_SECONDS,
    createdAt: String(row.created_at ?? ''),
    completedAt: stringOrNull(row.completed_at)
  };
}

function rowToRevision(row: Row): QuestionRevisionRecord {
  let snapshot: QuestionRecord | null = null;
  if (typeof row.snapshot_json === 'string' && row.snapshot_json) {
    try {
      const parsed: unknown = JSON.parse(row.snapshot_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        snapshot = parsed as QuestionRecord;
      }
    } catch {
      snapshot = null;
    }
  }
  return {
    id: String(row.id ?? ''),
    questionId: String(row.question_id ?? ''),
    revision: Number(row.revision) || 1,
    changedFields: parseStringArray(row.changed_fields),
    snapshot,
    createdAt: String(row.created_at ?? '')
  };
}

/**
 * Practice tables live in the shared studydesk.db (SQLite WAL):
 * practice_questions, practice_question_revisions, practice_papers,
 * practice_attempts and the append-only practice_corrections audit log.
 */
export class PracticeStore {
  readonly dbPath: string;
  private db: DatabaseSync | null = null;
  private activeWriteCtx: PracticeSyncWriteCtx | null = null;
  private activeWriteDb: DatabaseSync | null = null;

  constructor(dbPath: string) {
    this.dbPath = path.resolve(dbPath);
  }

  init(): void {
    if (this.db) return;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    const db = new DatabaseSync(this.dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS practice_questions (
        id TEXT PRIMARY KEY,
        subject TEXT NOT NULL DEFAULT '',
        module TEXT NOT NULL DEFAULT '',
        chapter TEXT NOT NULL DEFAULT '',
        topic TEXT NOT NULL DEFAULT '',
        type TEXT NOT NULL DEFAULT 'single',
        stem TEXT NOT NULL DEFAULT '',
        options TEXT NOT NULL DEFAULT '[]',
        answer TEXT NOT NULL DEFAULT '',
        analysis TEXT NOT NULL DEFAULT '',
        image_rel_path TEXT,
        source_anchor TEXT,
        bucket TEXT NOT NULL DEFAULT 'unpracticed',
        box INTEGER NOT NULL DEFAULT 0,
        ease_factor REAL NOT NULL DEFAULT 2.5,
        interval_days REAL NOT NULL DEFAULT 0,
        next_review_at TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        wrong_count INTEGER NOT NULL DEFAULT 0,
        hesitant_count INTEGER NOT NULL DEFAULT 0,
        last_correct INTEGER,
        last_hesitant INTEGER NOT NULL DEFAULT 0,
        consecutive_wrong INTEGER NOT NULL DEFAULT 0,
        priority INTEGER NOT NULL DEFAULT 0,
        last_attempt_at TEXT,
        revision INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_practice_questions_next_review
        ON practice_questions (next_review_at);
      CREATE INDEX IF NOT EXISTS idx_practice_questions_taxonomy
        ON practice_questions (subject, module, chapter, topic);

      CREATE TABLE IF NOT EXISTS practice_question_revisions (
        id TEXT PRIMARY KEY,
        question_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        changed_fields TEXT NOT NULL DEFAULT '[]',
        snapshot_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_practice_revisions_question
        ON practice_question_revisions (question_id, revision);

      CREATE TABLE IF NOT EXISTS practice_papers (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        intensity TEXT NOT NULL DEFAULT 'smart',
        status TEXT NOT NULL DEFAULT 'active',
        question_ids TEXT NOT NULL DEFAULT '[]',
        frozen_questions_json TEXT NOT NULL DEFAULT '[]',
        hesitate_threshold_seconds REAL NOT NULL DEFAULT 45,
        created_at TEXT NOT NULL,
        completed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS practice_attempts (
        id TEXT PRIMARY KEY,
        question_id TEXT NOT NULL,
        paper_id TEXT,
        user_answer TEXT NOT NULL DEFAULT '',
        is_correct INTEGER,
        effective_correct INTEGER,
        active_seconds REAL NOT NULL DEFAULT 0,
        hesitant INTEGER NOT NULL DEFAULT 0,
        confidence TEXT NOT NULL DEFAULT 'sure',
        user_note TEXT NOT NULL DEFAULT '',
        agent_note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_practice_attempts_question
        ON practice_attempts (question_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_practice_attempts_created
        ON practice_attempts (created_at);

      CREATE TABLE IF NOT EXISTS practice_corrections (
        id TEXT PRIMARY KEY,
        attempt_id TEXT NOT NULL,
        question_id TEXT NOT NULL,
        previous_correct INTEGER,
        new_correct INTEGER NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_practice_corrections_question
        ON practice_corrections (question_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_practice_corrections_attempt
        ON practice_corrections (attempt_id, created_at);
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
    if (!this.db) throw new Error('practice store is not initialized');
    return this.db;
  }

  private invokeSync<T>(fn: (ctx: PracticeSyncWriteCtx) => T, ctx: PracticeSyncWriteCtx): T {
    const result = fn(ctx);
    if (isThenable(result)) {
      throw new Error('PracticeStore.runWriteSync callbacks must be synchronous');
    }
    return result;
  }

  private invokeReadSync<T>(fn: (ctx: PracticeSyncReadCtx) => T, ctx: PracticeSyncReadCtx): T {
    const result = fn(ctx);
    if (isThenable(result)) {
      throw new Error('PracticeStore.runReadSync callbacks must be synchronous');
    }
    return result;
  }

  private readContext(db: DatabaseSync, now: Date): PracticeSyncReadCtx {
    return {
      db,
      now,
      getStoredQuestion: (id, at, persistBuckets) =>
        this.readStoredQuestion(db, id, toDate(at ?? now), persistBuckets ?? false),
      listStoredQuestions: (at, persistBuckets) =>
        this.readStoredQuestions(db, toDate(at ?? now), persistBuckets ?? false),
      getPaper: (id) => this.readPaper(db, id),
      listPapers: () => this.readPapers(db),
      getAttempt: (id) => this.readAttempt(db, id),
      listAttempts: (questionId) => this.readAttempts(db, questionId),
      listAttemptsSince: (sinceIso) => this.readAttemptsSince(db, sinceIso),
      listCorrections: (questionId) => this.readCorrections(db, questionId),
      listQuestionRevisions: (questionId) => this.readQuestionRevisions(db, questionId),
      hasV2PaperMeta: (paperId) => this.hasV2PaperMetaRow(db, paperId),
      getAttemptExamDates: (questionId) => this.readAttemptExamDates(db, questionId)
    };
  }

  private writeContext(db: DatabaseSync, now: Date): PracticeSyncWriteCtx {
    const read = this.readContext(db, now);
    return {
      ...read,
      insertQuestion: (question, changedFields) =>
        this.insertQuestionRow(db, question, changedFields),
      updateQuestionContent: (id, update, changedFields, at) =>
        this.updateQuestionContentRow(db, id, update, changedFields, at ? toDate(at) : now),
      insertPaper: (paper) => this.insertPaperRow(db, paper),
      writeQuestionSchedule: (id, schedule) => this.writeQuestionScheduleRow(db, id, schedule),
      recordAttempt: (attempt, schedule) => this.recordAttemptRow(db, attempt, schedule),
      applyCorrection: (correction, schedule) => this.applyCorrectionRow(db, correction, schedule),
      completePaper: (id, completedAt) => this.completePaperRow(db, id, completedAt),
      setQuestionSourceAnchor: (id, anchor, updatedAt) =>
        this.setQuestionSourceAnchorRow(db, id, anchor, updatedAt),
      setQuestionImageRelPath: (id, imageRelPath, updatedAt) =>
        this.setQuestionImageRelPathRow(db, id, imageRelPath, updatedAt),
      setQuestionRevision: (id, revision, updatedAt) =>
        this.setQuestionRevisionRow(db, id, revision, updatedAt),
      appendQuestionRevision: (questionId, revision, changedFields, snapshot, createdAt) =>
        this.insertQuestionRevisionRow(db, questionId, revision, changedFields, snapshot, createdAt)
    };
  }

  /**
   * Single-connection synchronous atomic write entry point. All public writes
   * and V2 composite operations use this path so main tables, scheduling,
   * reflections and progress commit or roll back together.
   */
  runWriteSync<T>(fn: (ctx: PracticeSyncWriteCtx) => T, now: Date = new Date()): T {
    const db = this.database();
    if (this.activeWriteCtx) {
      if (this.activeWriteDb !== db) {
        throw new Error('nested PracticeStore transaction used a different connection');
      }
      return this.invokeSync(fn, this.activeWriteCtx);
    }
    db.exec('BEGIN IMMEDIATE');
    const ctx = this.writeContext(db, new Date(now.getTime()));
    this.activeWriteCtx = ctx;
    this.activeWriteDb = db;
    try {
      const result = this.invokeSync(fn, ctx);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw error;
    } finally {
      this.activeWriteCtx = null;
      this.activeWriteDb = null;
    }
  }

  runReadSync<T>(fn: (ctx: PracticeSyncReadCtx) => T, now: Date = new Date()): T {
    const db = this.database();
    if (this.activeWriteCtx) return this.invokeSync(fn, this.activeWriteCtx);
    const ctx = this.readContext(db, new Date(now.getTime()));
    return this.invokeReadSync(fn, ctx);
  }

  transaction<T>(fn: () => T): T;
  transaction<T>(fn: (ctx: PracticeSyncWriteCtx) => T): T;
  transaction<T>(fn: (ctx: PracticeSyncWriteCtx) => T): T {
    return this.runWriteSync(fn);
  }

  private insertQuestionRow(
    db: DatabaseSync,
    question: QuestionRecord,
    changedFields: string[]
  ): void {
    db.prepare(
      `INSERT INTO practice_questions (
        id, subject, module, chapter, topic, type, stem, options, answer, analysis,
        image_rel_path, source_anchor, bucket, box, ease_factor, interval_days,
        next_review_at, attempt_count, wrong_count, hesitant_count, last_correct,
        last_hesitant, consecutive_wrong, priority, last_attempt_at, revision,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      question.id,
      question.subject,
      question.module,
      question.chapter,
      question.topic,
      question.type,
      question.stem,
      JSON.stringify(question.options),
      question.answer,
      question.analysis,
      question.imageRelPath,
      question.sourceAnchor ? JSON.stringify(question.sourceAnchor) : null,
      question.bucket,
      question.box,
      question.easeFactor,
      question.intervalDays,
      question.nextReviewAt,
      question.attemptCount,
      question.wrongCount,
      0,
      null,
      0,
      0,
      0,
      question.lastAttemptAt,
      question.revision,
      question.createdAt,
      question.updatedAt
    );
    this.insertQuestionRevisionRow(
      db,
      question.id,
      question.revision,
      changedFields,
      question,
      question.createdAt
    );
  }

  insertQuestion(question: QuestionRecord, changedFields: string[]): void {
    this.runWriteSync((ctx) => ctx.insertQuestion(question, changedFields));
  }

  getStoredQuestion(id: string, now: TimeInput = new Date()): StoredQuestion | null {
    return this.readStoredQuestion(this.database(), id, toDate(now), true);
  }

  listStoredQuestions(now: TimeInput = new Date()): StoredQuestion[] {
    return this.readStoredQuestions(this.database(), toDate(now), true);
  }

  private readStoredQuestion(
    db: DatabaseSync,
    id: string,
    now: Date,
    persistBuckets: boolean
  ): StoredQuestion | null {
    const row = db.prepare('SELECT * FROM practice_questions WHERE id = ?').get(id) as
      Row | undefined;
    if (!row) return null;
    const stored = rowToStoredQuestion(row, now);
    if (persistBuckets) this.persistBucketIfChanged(db, row, stored.question);
    return stored;
  }

  private readStoredQuestions(
    db: DatabaseSync,
    now: Date,
    persistBuckets: boolean
  ): StoredQuestion[] {
    const rows = db
      .prepare('SELECT * FROM practice_questions ORDER BY created_at ASC, id ASC')
      .all() as Row[];
    return rows.map((row) => {
      const stored = rowToStoredQuestion(row, now);
      if (persistBuckets) this.persistBucketIfChanged(db, row, stored.question);
      return stored;
    });
  }

  /** Keeps the stored bucket column aligned with the time-derived bucket. */
  private persistBucketIfChanged(db: DatabaseSync, row: Row, question: QuestionRecord): void {
    if (String(row.bucket ?? '') === question.bucket) return;
    db.prepare('UPDATE practice_questions SET bucket = ? WHERE id = ?').run(
      question.bucket,
      question.id
    );
  }

  private updateQuestionContentRow(
    db: DatabaseSync,
    id: string,
    update: QuestionContentUpdate,
    changedFields: string[],
    now: Date
  ): StoredQuestion | null {
    const existing = db.prepare('SELECT id FROM practice_questions WHERE id = ?').get(id) as
      Row | undefined;
    if (!existing) return null;
    db.prepare(
      `UPDATE practice_questions
       SET subject = ?, module = ?, chapter = ?, topic = ?, type = ?, stem = ?, options = ?,
           answer = ?, analysis = ?, revision = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      update.subject,
      update.module,
      update.chapter,
      update.topic,
      update.type,
      update.stem,
      JSON.stringify(update.options),
      update.answer,
      update.analysis,
      update.revision,
      update.updatedAt,
      id
    );
    const row = db.prepare('SELECT * FROM practice_questions WHERE id = ?').get(id) as Row;
    const stored = rowToStoredQuestion(row, now);
    if (String(row.bucket ?? '') !== stored.question.bucket) {
      db.prepare('UPDATE practice_questions SET bucket = ? WHERE id = ?').run(
        stored.question.bucket,
        id
      );
    }
    this.insertQuestionRevisionRow(
      db,
      id,
      stored.question.revision,
      changedFields,
      stored.question,
      update.updatedAt
    );
    return stored;
  }

  updateQuestionContent(
    id: string,
    update: QuestionContentUpdate,
    changedFields: string[],
    now: TimeInput = new Date()
  ): StoredQuestion | null {
    return this.runWriteSync(
      (ctx) => ctx.updateQuestionContent(id, update, changedFields, now),
      toDate(now)
    );
  }

  deleteQuestion(id: string): boolean {
    const result = this.database().prepare('DELETE FROM practice_questions WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  listQuestionRevisions(questionId: string): QuestionRevisionRecord[] {
    return this.readQuestionRevisions(this.database(), questionId);
  }

  private readQuestionRevisions(db: DatabaseSync, questionId: string): QuestionRevisionRecord[] {
    const rows = db
      .prepare(
        `SELECT * FROM practice_question_revisions
         WHERE question_id = ? ORDER BY revision ASC, rowid ASC`
      )
      .all(questionId) as Row[];
    return rows.map(rowToRevision);
  }

  private insertQuestionRevisionRow(
    db: DatabaseSync,
    questionId: string,
    revision: number,
    changedFields: string[],
    snapshot: QuestionRecord,
    createdAt: string
  ): void {
    db.prepare(
      `INSERT INTO practice_question_revisions (id, question_id, revision, changed_fields, snapshot_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      `rev_${randomUUID()}`,
      questionId,
      revision,
      JSON.stringify(changedFields),
      JSON.stringify(snapshot),
      createdAt
    );
  }

  private writeQuestionScheduleRow(
    db: DatabaseSync,
    id: string,
    schedule: QuestionScheduleUpdate
  ): void {
    db.prepare(
      `UPDATE practice_questions
       SET bucket = ?, box = ?, ease_factor = ?, interval_days = ?, next_review_at = ?,
           attempt_count = ?, wrong_count = ?, hesitant_count = ?, last_correct = ?,
           last_hesitant = ?, consecutive_wrong = ?, priority = ?, last_attempt_at = ?,
           updated_at = ?
       WHERE id = ?`
    ).run(
      schedule.bucket,
      schedule.box,
      schedule.easeFactor,
      schedule.intervalDays,
      schedule.nextReviewAt,
      schedule.attemptCount,
      schedule.wrongCount,
      schedule.hesitantCount,
      schedule.lastCorrect === null ? null : schedule.lastCorrect ? 1 : 0,
      schedule.lastHesitant ? 1 : 0,
      schedule.consecutiveWrong,
      schedule.priority,
      schedule.lastAttemptAt,
      schedule.updatedAt,
      id
    );
  }

  private insertAttemptRow(db: DatabaseSync, attempt: AttemptRecord): void {
    db.prepare(
      `INSERT INTO practice_attempts (
          id, question_id, paper_id, user_answer, is_correct, effective_correct,
          active_seconds, hesitant, confidence, user_note, agent_note, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      attempt.id,
      attempt.questionId,
      attempt.paperId,
      attempt.userAnswer,
      attempt.isCorrect === null ? null : attempt.isCorrect ? 1 : 0,
      attempt.effectiveCorrect === null ? null : attempt.effectiveCorrect ? 1 : 0,
      attempt.activeSeconds,
      attempt.hesitant ? 1 : 0,
      attempt.confidence,
      attempt.userNote,
      attempt.agentNote,
      attempt.createdAt
    );
  }

  private recordAttemptRow(
    db: DatabaseSync,
    attempt: AttemptRecord,
    schedule: QuestionScheduleUpdate
  ): void {
    this.insertAttemptRow(db, attempt);
    this.writeQuestionScheduleRow(db, attempt.questionId, schedule);
  }

  recordAttempt(attempt: AttemptRecord, schedule: QuestionScheduleUpdate): void {
    this.runWriteSync((ctx) => ctx.recordAttempt(attempt, schedule));
  }

  private applyCorrectionRow(
    db: DatabaseSync,
    correction: CorrectionRecord,
    schedule: QuestionScheduleUpdate
  ): void {
    db.prepare(
      `INSERT INTO practice_corrections (id, attempt_id, question_id, previous_correct, new_correct, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      correction.id,
      correction.attemptId,
      correction.questionId,
      correction.previousCorrect === null ? null : correction.previousCorrect ? 1 : 0,
      correction.newCorrect ? 1 : 0,
      correction.reason,
      correction.createdAt
    );
    const update = db
      .prepare('UPDATE practice_attempts SET effective_correct = ? WHERE id = ?')
      .run(correction.newCorrect ? 1 : 0, correction.attemptId);
    if (Number(update.changes) < 1) {
      throw new Error('attempt not found while applying correction');
    }
    this.writeQuestionScheduleRow(db, correction.questionId, schedule);
  }

  applyCorrection(correction: CorrectionRecord, schedule: QuestionScheduleUpdate): void {
    this.runWriteSync((ctx) => ctx.applyCorrection(correction, schedule));
  }

  private readAttempt(db: DatabaseSync, id: string): AttemptRecord | null {
    const row = db.prepare('SELECT * FROM practice_attempts WHERE id = ?').get(id) as
      Row | undefined;
    return row ? rowToAttempt(row) : null;
  }

  getAttempt(id: string): AttemptRecord | null {
    return this.readAttempt(this.database(), id);
  }

  private readAttempts(db: DatabaseSync, questionId: string): AttemptRecord[] {
    const rows = db
      .prepare(
        `SELECT * FROM practice_attempts WHERE question_id = ?
         ORDER BY created_at ASC, rowid ASC`
      )
      .all(questionId) as Row[];
    return rows.map(rowToAttempt);
  }

  listAttempts(questionId: string): AttemptRecord[] {
    return this.readAttempts(this.database(), questionId);
  }

  private readAttemptsSince(db: DatabaseSync, sinceIso: string): AttemptRecord[] {
    const rows = db
      .prepare(
        `SELECT * FROM practice_attempts WHERE created_at >= ?
         ORDER BY created_at ASC, rowid ASC`
      )
      .all(sinceIso) as Row[];
    return rows.map(rowToAttempt);
  }

  listAttemptsSince(sinceIso: string): AttemptRecord[] {
    return this.readAttemptsSince(this.database(), sinceIso);
  }

  private readCorrections(db: DatabaseSync, questionId: string): CorrectionRecord[] {
    const rows = db
      .prepare(
        `SELECT * FROM practice_corrections WHERE question_id = ?
         ORDER BY created_at ASC, rowid ASC`
      )
      .all(questionId) as Row[];
    return rows.map(rowToCorrection);
  }

  listCorrections(questionId: string): CorrectionRecord[] {
    return this.readCorrections(this.database(), questionId);
  }

  private insertPaperRow(db: DatabaseSync, paper: PracticePaper): void {
    db.prepare(
      `INSERT INTO practice_papers (
        id, title, intensity, status, question_ids, frozen_questions_json,
        hesitate_threshold_seconds, created_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      paper.id,
      paper.title,
      paper.intensity,
      paper.status,
      JSON.stringify(paper.questionIds),
      JSON.stringify(paper.frozenQuestions),
      paper.hesitateThresholdSeconds,
      paper.createdAt,
      paper.completedAt
    );
  }

  insertPaper(paper: PracticePaper): void {
    this.runWriteSync((ctx) => ctx.insertPaper(paper));
  }

  private readPaper(db: DatabaseSync, id: string): PracticePaper | null {
    const row = db.prepare('SELECT * FROM practice_papers WHERE id = ?').get(id) as Row | undefined;
    return row ? rowToPaper(row) : null;
  }

  getPaper(id: string): PracticePaper | null {
    return this.readPaper(this.database(), id);
  }

  private readPapers(db: DatabaseSync): PracticePaper[] {
    const rows = db
      .prepare('SELECT * FROM practice_papers ORDER BY created_at DESC, rowid DESC')
      .all() as Row[];
    return rows.map(rowToPaper);
  }

  listPapers(): PracticePaper[] {
    return this.readPapers(this.database());
  }

  private completePaperRow(
    db: DatabaseSync,
    id: string,
    completedAt: string
  ): PracticePaper | null {
    db.prepare(
      `UPDATE practice_papers SET status = 'completed', completed_at = ?
         WHERE id = ? AND status != 'completed'`
    ).run(completedAt, id);
    return this.readPaper(db, id);
  }

  completePaper(id: string, completedAt: string): PracticePaper | null {
    return this.runWriteSync((ctx) => ctx.completePaper(id, completedAt));
  }

  private setQuestionSourceAnchorRow(
    db: DatabaseSync,
    id: string,
    anchor: QuestionSourceAnchor | null,
    updatedAt: string
  ): void {
    const result = db
      .prepare('UPDATE practice_questions SET source_anchor = ?, updated_at = ? WHERE id = ?')
      .run(anchor ? JSON.stringify(anchor) : null, updatedAt, id);
    if (Number(result.changes) < 1) {
      throw new Error('question not found while updating source anchor');
    }
  }

  private setQuestionImageRelPathRow(
    db: DatabaseSync,
    id: string,
    imageRelPath: string | null,
    updatedAt: string
  ): void {
    const result = db
      .prepare('UPDATE practice_questions SET image_rel_path = ?, updated_at = ? WHERE id = ?')
      .run(imageRelPath, updatedAt, id);
    if (Number(result.changes) < 1) {
      throw new Error('question not found while updating image path');
    }
  }

  private setQuestionRevisionRow(
    db: DatabaseSync,
    id: string,
    revision: number,
    updatedAt: string
  ): void {
    const result = db
      .prepare('UPDATE practice_questions SET revision = ?, updated_at = ? WHERE id = ?')
      .run(revision, updatedAt, id);
    if (Number(result.changes) < 1) {
      throw new Error('question not found while updating revision');
    }
  }

  private hasV2PaperMetaRow(db: DatabaseSync, paperId: string): boolean {
    const table = db
      .prepare(
        "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'practice_v2_paper_meta'"
      )
      .get() as Row | undefined;
    if (!table) return false;
    const row = db
      .prepare('SELECT 1 AS present FROM practice_v2_paper_meta WHERE paper_id = ?')
      .get(paperId) as Row | undefined;
    return Boolean(row);
  }

  private readAttemptExamDates(db: DatabaseSync, questionId: string): Map<string, string | null> {
    const table = db
      .prepare(
        "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'practice_v2_attempt_reflections'"
      )
      .get() as Row | undefined;
    if (!table) return new Map();
    const rows = db
      .prepare(
        `SELECT attempt_id, exam_cutoff_iso FROM practice_v2_attempt_reflections
         WHERE question_id = ?`
      )
      .all(questionId) as Row[];
    const result = new Map<string, string | null>();
    for (const row of rows) {
      result.set(String(row.attempt_id ?? ''), stringOrNull(row.exam_cutoff_iso));
    }
    return result;
  }
}
