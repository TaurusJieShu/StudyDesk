import type { DatabaseSync } from 'node:sqlite';
import {
  HESITATE_THRESHOLDS_V2,
  PROCESS_TAGS_V2,
  ROOT_CAUSES_V2,
  type AttemptReflectionV2,
  type PaperItemStatusV2,
  type PaperItemV2,
  type PaperMetaV2,
  type PaperStatusDetailV2,
  type PracticeV2SessionMode,
  type PrivateImageAssetV2,
  type ProcessTagV2,
  type QuestionAssetSlotV2,
  type QuestionNoteV2,
  type RootCauseV2
} from '../../shared/practiceV2';

type Row = Record<string, unknown>;

export interface QuestionMetaRowV2 {
  questionId: string;
  archivedAt: string | null;
  initialRootCause: RootCauseV2 | null;
  evidenceJson: string | null;
  evidenceRevision: number;
  updatedAt: string;
}

export interface IdempotencyRowV2 {
  requestId: string;
  command: string;
  inputHash: string;
  resultJson: string;
  createdAt: string;
}

export interface StoredPrefsRowV2 {
  key: string;
  valueJson: string;
  updatedAt: string;
}

const SESSION_MODES: readonly PracticeV2SessionMode[] = [
  'daily',
  'hesitant',
  'root_cause',
  'unpracticed',
  'custom',
  'single'
];
const ITEM_STATUSES: readonly PaperItemStatusV2[] = [
  'pending',
  'skipped',
  'answered',
  'unavailable'
];
const STATUS_DETAILS: readonly PaperStatusDetailV2[] = [
  'in_progress',
  'paused',
  'completed',
  'finished'
];
const ASSET_SLOTS: readonly QuestionAssetSlotV2[] = ['stem', 'answer', 'analysis', 'evidence'];

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS practice_v2_attempt_reflections (
    attempt_id TEXT PRIMARY KEY,
    question_id TEXT NOT NULL,
    paper_id TEXT,
    exam_cutoff_iso TEXT,
    recall_grade INTEGER NOT NULL CHECK (recall_grade BETWEEN 1 AND 4),
    root_causes_json TEXT NOT NULL DEFAULT '[]',
    process_tags_json TEXT NOT NULL DEFAULT '[]',
    auto_hesitated INTEGER NOT NULL DEFAULT 0,
    user_dismissed_hesitation INTEGER NOT NULL DEFAULT 0,
    manual_hesitant INTEGER NOT NULL DEFAULT 0,
    scratchpad_text TEXT NOT NULL DEFAULT '',
    reflection_note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_practice_v2_reflections_question
    ON practice_v2_attempt_reflections (question_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_practice_v2_reflections_paper
    ON practice_v2_attempt_reflections (paper_id, created_at);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_practice_v2_reflections_paper_question
    ON practice_v2_attempt_reflections (paper_id, question_id)
    WHERE paper_id IS NOT NULL;

  CREATE TABLE IF NOT EXISTS practice_v2_question_meta (
    question_id TEXT PRIMARY KEY,
    archived_at TEXT,
    initial_root_cause TEXT,
    evidence_json TEXT,
    evidence_revision INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_practice_v2_question_meta_archived
    ON practice_v2_question_meta (archived_at);

  CREATE TABLE IF NOT EXISTS practice_v2_question_notes (
    id TEXT PRIMARY KEY,
    question_id TEXT NOT NULL,
    attempt_id TEXT,
    note TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_practice_v2_question_notes_question
    ON practice_v2_question_notes (question_id, created_at);
  CREATE TRIGGER IF NOT EXISTS practice_v2_question_notes_no_update
  BEFORE UPDATE ON practice_v2_question_notes
  BEGIN
    SELECT RAISE(ABORT, 'practice_v2_question_notes is append-only');
  END;
  CREATE TRIGGER IF NOT EXISTS practice_v2_question_notes_no_delete
  BEFORE DELETE ON practice_v2_question_notes
  BEGIN
    SELECT RAISE(ABORT, 'practice_v2_question_notes is append-only');
  END;

  CREATE TABLE IF NOT EXISTS practice_v2_paper_meta (
    paper_id TEXT PRIMARY KEY,
    session_mode TEXT NOT NULL DEFAULT 'daily',
    exam_date TEXT,
    exam_timezone_offset_minutes INTEGER,
    exam_cutoff_iso TEXT,
    threshold_seconds INTEGER NOT NULL DEFAULT 45,
    current_index INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 1,
    status_detail TEXT NOT NULL DEFAULT 'in_progress',
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_practice_v2_paper_meta_status
    ON practice_v2_paper_meta (status_detail, updated_at);

  CREATE TABLE IF NOT EXISTS practice_v2_paper_items (
    paper_id TEXT NOT NULL,
    question_id TEXT NOT NULL,
    order_index INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempt_id TEXT,
    draft_answer TEXT NOT NULL DEFAULT '',
    draft_scratchpad TEXT NOT NULL DEFAULT '',
    draft_stage TEXT NOT NULL DEFAULT 'prompt',
    elapsed_ms INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (paper_id, question_id)
  );
  CREATE INDEX IF NOT EXISTS idx_practice_v2_paper_items_order
    ON practice_v2_paper_items (paper_id, order_index);
  CREATE INDEX IF NOT EXISTS idx_practice_v2_paper_items_question
    ON practice_v2_paper_items (question_id, status);

  CREATE TABLE IF NOT EXISTS practice_v2_idempotency (
    request_id TEXT PRIMARY KEY,
    command TEXT NOT NULL,
    input_hash TEXT NOT NULL,
    result_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_practice_v2_idempotency_created
    ON practice_v2_idempotency (created_at);

  CREATE TABLE IF NOT EXISTS practice_v2_assets (
    asset_id TEXT PRIMARY KEY,
    question_id TEXT NOT NULL,
    slot TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    mime TEXT NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_practice_v2_assets_question
    ON practice_v2_assets (question_id, slot);
  CREATE INDEX IF NOT EXISTS idx_practice_v2_assets_rel_path
    ON practice_v2_assets (rel_path);

  CREATE TABLE IF NOT EXISTS practice_v2_prefs (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function numberOr(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function booleanFromDb(value: unknown): boolean {
  return Number(value) === 1;
}

function parseJsonArray(raw: unknown): unknown[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseRootCauses(raw: unknown): RootCauseV2[] {
  return parseJsonArray(raw).filter(
    (item): item is RootCauseV2 =>
      typeof item === 'string' && ROOT_CAUSES_V2.includes(item as RootCauseV2)
  );
}

function parseProcessTags(raw: unknown): ProcessTagV2[] {
  return parseJsonArray(raw).filter(
    (item): item is ProcessTagV2 =>
      typeof item === 'string' && PROCESS_TAGS_V2.includes(item as ProcessTagV2)
  );
}

function toSessionMode(raw: unknown): PracticeV2SessionMode {
  return typeof raw === 'string' && SESSION_MODES.includes(raw as PracticeV2SessionMode)
    ? (raw as PracticeV2SessionMode)
    : 'daily';
}

function toItemStatus(raw: unknown): PaperItemStatusV2 {
  return typeof raw === 'string' && ITEM_STATUSES.includes(raw as PaperItemStatusV2)
    ? (raw as PaperItemStatusV2)
    : 'pending';
}

function toStatusDetail(raw: unknown): PaperStatusDetailV2 {
  return typeof raw === 'string' && STATUS_DETAILS.includes(raw as PaperStatusDetailV2)
    ? (raw as PaperStatusDetailV2)
    : 'in_progress';
}

function toAssetSlot(raw: unknown): QuestionAssetSlotV2 {
  return typeof raw === 'string' && ASSET_SLOTS.includes(raw as QuestionAssetSlotV2)
    ? (raw as QuestionAssetSlotV2)
    : 'evidence';
}

function rowToQuestionMeta(row: Row): QuestionMetaRowV2 {
  return {
    questionId: String(row.question_id ?? ''),
    archivedAt: stringOrNull(row.archived_at),
    initialRootCause:
      typeof row.initial_root_cause === 'string' &&
      ROOT_CAUSES_V2.includes(row.initial_root_cause as RootCauseV2)
        ? (row.initial_root_cause as RootCauseV2)
        : null,
    evidenceJson: typeof row.evidence_json === 'string' ? row.evidence_json : null,
    evidenceRevision: Math.max(0, Math.floor(numberOr(row.evidence_revision, 0))),
    updatedAt: String(row.updated_at ?? '')
  };
}

function rowToReflection(row: Row): AttemptReflectionV2 {
  const grade = numberOr(row.recall_grade, 1);
  return {
    attemptId: String(row.attempt_id ?? ''),
    questionId: String(row.question_id ?? ''),
    paperId: stringOrNull(row.paper_id),
    examCutoffIso: stringOrNull(row.exam_cutoff_iso),
    recallGrade: (grade >= 1 && grade <= 4 ? Math.floor(grade) : 1) as 1 | 2 | 3 | 4,
    rootCauses: parseRootCauses(row.root_causes_json),
    processTags: parseProcessTags(row.process_tags_json),
    autoHesitated: booleanFromDb(row.auto_hesitated),
    userDismissedHesitation: booleanFromDb(row.user_dismissed_hesitation),
    manualHesitant: booleanFromDb(row.manual_hesitant),
    scratchpadText: String(row.scratchpad_text ?? ''),
    reflectionNote: String(row.reflection_note ?? ''),
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
    effectiveHesitant:
      booleanFromDb(row.manual_hesitant) ||
      (booleanFromDb(row.auto_hesitated) && !booleanFromDb(row.user_dismissed_hesitation)) ||
      grade === 2 ||
      parseProcessTags(row.process_tags_json).includes('guessed')
  };
}

function rowToPaperMeta(row: Row): PaperMetaV2 {
  const threshold = numberOr(row.threshold_seconds, 45);
  return {
    paperId: String(row.paper_id ?? ''),
    sessionMode: toSessionMode(row.session_mode),
    examDate: stringOrNull(row.exam_date),
    examTimezoneOffsetMinutes:
      row.exam_timezone_offset_minutes === null || row.exam_timezone_offset_minutes === undefined
        ? null
        : Math.max(-1440, Math.min(1440, numberOr(row.exam_timezone_offset_minutes, 0))),
    examCutoffIso: stringOrNull(row.exam_cutoff_iso),
    thresholdSeconds: HESITATE_THRESHOLDS_V2.includes(
      threshold as (typeof HESITATE_THRESHOLDS_V2)[number]
    )
      ? (threshold as (typeof HESITATE_THRESHOLDS_V2)[number])
      : 45,
    currentIndex: Math.max(0, Math.floor(numberOr(row.current_index, 0))),
    version: Math.max(1, Math.floor(numberOr(row.version, 1))),
    statusDetail: toStatusDetail(row.status_detail),
    updatedAt: String(row.updated_at ?? '')
  };
}

function rowToPaperItem(row: Row): PaperItemV2 {
  const stage = row.draft_stage;
  return {
    paperId: String(row.paper_id ?? ''),
    questionId: String(row.question_id ?? ''),
    orderIndex: Math.max(0, Math.floor(numberOr(row.order_index, 0))),
    status: toItemStatus(row.status),
    attemptId: stringOrNull(row.attempt_id),
    draftAnswer: String(row.draft_answer ?? ''),
    draftScratchpad: String(row.draft_scratchpad ?? ''),
    draftStage: stage === 'revealed' || stage === 'review' ? stage : 'prompt',
    elapsedMs: Math.max(0, Math.floor(numberOr(row.elapsed_ms, 0))),
    version: Math.max(1, Math.floor(numberOr(row.version, 1))),
    updatedAt: String(row.updated_at ?? '')
  };
}

function rowToQuestionNote(row: Row): QuestionNoteV2 {
  return {
    id: String(row.id ?? ''),
    questionId: String(row.question_id ?? ''),
    attemptId: stringOrNull(row.attempt_id),
    note: String(row.note ?? ''),
    createdAt: String(row.created_at ?? '')
  };
}

function rowToIdempotency(row: Row): IdempotencyRowV2 {
  return {
    requestId: String(row.request_id ?? ''),
    command: String(row.command ?? ''),
    inputHash: String(row.input_hash ?? ''),
    resultJson: String(row.result_json ?? ''),
    createdAt: String(row.created_at ?? '')
  };
}

function rowToAsset(row: Row): PrivateImageAssetV2 {
  return {
    assetId: String(row.asset_id ?? ''),
    questionId: String(row.question_id ?? ''),
    slot: toAssetSlot(row.slot),
    relPath: String(row.rel_path ?? ''),
    mimeType: 'image/png',
    width: Math.max(1, Math.floor(numberOr(row.width, 1))),
    height: Math.max(1, Math.floor(numberOr(row.height, 1))),
    bytes: Math.max(0, Math.floor(numberOr(row.bytes, 0))),
    sha256: String(row.sha256 ?? ''),
    createdAt: String(row.created_at ?? '')
  };
}

export function initPracticeV2Schema(db: DatabaseSync): void {
  db.exec(SCHEMA_SQL);
  const columns = db.prepare('PRAGMA table_info(practice_v2_paper_meta)').all() as Row[];
  if (!columns.some((row) => String(row.name ?? '') === 'exam_timezone_offset_minutes')) {
    db.exec('ALTER TABLE practice_v2_paper_meta ADD COLUMN exam_timezone_offset_minutes INTEGER');
  }
}

export function readQuestionMeta(db: DatabaseSync, questionId: string): QuestionMetaRowV2 | null {
  const row = db
    .prepare('SELECT * FROM practice_v2_question_meta WHERE question_id = ?')
    .get(questionId) as Row | undefined;
  return row ? rowToQuestionMeta(row) : null;
}

export function listQuestionMetas(db: DatabaseSync): Map<string, QuestionMetaRowV2> {
  const rows = db.prepare('SELECT * FROM practice_v2_question_meta').all() as Row[];
  const map = new Map<string, QuestionMetaRowV2>();
  for (const row of rows) {
    const meta = rowToQuestionMeta(row);
    map.set(meta.questionId, meta);
  }
  return map;
}

export function writeQuestionMeta(db: DatabaseSync, meta: QuestionMetaRowV2): void {
  db.prepare(
    `INSERT INTO practice_v2_question_meta (
       question_id, archived_at, initial_root_cause, evidence_json, evidence_revision, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(question_id) DO UPDATE SET
       archived_at = excluded.archived_at,
       initial_root_cause = excluded.initial_root_cause,
       evidence_json = excluded.evidence_json,
       evidence_revision = excluded.evidence_revision,
       updated_at = excluded.updated_at`
  ).run(
    meta.questionId,
    meta.archivedAt,
    meta.initialRootCause,
    meta.evidenceJson,
    meta.evidenceRevision,
    meta.updatedAt
  );
}

export function readAttemptReflection(
  db: DatabaseSync,
  attemptId: string
): AttemptReflectionV2 | null {
  const row = db
    .prepare('SELECT * FROM practice_v2_attempt_reflections WHERE attempt_id = ?')
    .get(attemptId) as Row | undefined;
  return row ? rowToReflection(row) : null;
}

export function listReflectionsByQuestion(
  db: DatabaseSync,
  questionId: string
): AttemptReflectionV2[] {
  const rows = db
    .prepare(
      `SELECT * FROM practice_v2_attempt_reflections
       WHERE question_id = ? ORDER BY created_at ASC, rowid ASC`
    )
    .all(questionId) as Row[];
  return rows.map(rowToReflection);
}

export function listReflectionsByPaper(db: DatabaseSync, paperId: string): AttemptReflectionV2[] {
  const rows = db
    .prepare(
      `SELECT * FROM practice_v2_attempt_reflections
       WHERE paper_id = ? ORDER BY created_at ASC, rowid ASC`
    )
    .all(paperId) as Row[];
  return rows.map(rowToReflection);
}

export function listAllReflections(db: DatabaseSync): AttemptReflectionV2[] {
  const rows = db
    .prepare('SELECT * FROM practice_v2_attempt_reflections ORDER BY created_at DESC, rowid DESC')
    .all() as Row[];
  return rows.map(rowToReflection);
}

export function writeAttemptReflection(db: DatabaseSync, reflection: AttemptReflectionV2): void {
  db.prepare(
    `INSERT INTO practice_v2_attempt_reflections (
       attempt_id, question_id, paper_id, exam_cutoff_iso, recall_grade,
       root_causes_json, process_tags_json, auto_hesitated, user_dismissed_hesitation,
       manual_hesitant, scratchpad_text, reflection_note, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    reflection.attemptId,
    reflection.questionId,
    reflection.paperId,
    reflection.examCutoffIso,
    reflection.recallGrade,
    JSON.stringify(reflection.rootCauses),
    JSON.stringify(reflection.processTags),
    reflection.autoHesitated ? 1 : 0,
    reflection.userDismissedHesitation ? 1 : 0,
    reflection.manualHesitant ? 1 : 0,
    reflection.scratchpadText,
    reflection.reflectionNote,
    reflection.createdAt,
    reflection.updatedAt
  );
}

export function readPaperMeta(db: DatabaseSync, paperId: string): PaperMetaV2 | null {
  const row = db.prepare('SELECT * FROM practice_v2_paper_meta WHERE paper_id = ?').get(paperId) as
    Row | undefined;
  return row ? rowToPaperMeta(row) : null;
}

export function listPaperMetas(db: DatabaseSync): PaperMetaV2[] {
  const rows = db
    .prepare('SELECT * FROM practice_v2_paper_meta ORDER BY updated_at DESC, rowid DESC')
    .all() as Row[];
  return rows.map(rowToPaperMeta);
}

export function writePaperMeta(db: DatabaseSync, meta: PaperMetaV2): void {
  db.prepare(
    `INSERT INTO practice_v2_paper_meta (
       paper_id, session_mode, exam_date, exam_timezone_offset_minutes, exam_cutoff_iso,
       threshold_seconds, current_index, version, status_detail, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(paper_id) DO UPDATE SET
       session_mode = excluded.session_mode,
       exam_date = excluded.exam_date,
       exam_timezone_offset_minutes = excluded.exam_timezone_offset_minutes,
       exam_cutoff_iso = excluded.exam_cutoff_iso,
       threshold_seconds = excluded.threshold_seconds,
       current_index = excluded.current_index,
       version = excluded.version,
       status_detail = excluded.status_detail,
       updated_at = excluded.updated_at`
  ).run(
    meta.paperId,
    meta.sessionMode,
    meta.examDate,
    meta.examTimezoneOffsetMinutes ?? null,
    meta.examCutoffIso,
    meta.thresholdSeconds,
    meta.currentIndex,
    meta.version,
    meta.statusDetail,
    meta.updatedAt
  );
}

export function readPaperItem(
  db: DatabaseSync,
  paperId: string,
  questionId: string
): PaperItemV2 | null {
  const row = db
    .prepare('SELECT * FROM practice_v2_paper_items WHERE paper_id = ? AND question_id = ?')
    .get(paperId, questionId) as Row | undefined;
  return row ? rowToPaperItem(row) : null;
}

export function listPaperItems(db: DatabaseSync, paperId: string): PaperItemV2[] {
  const rows = db
    .prepare(
      `SELECT * FROM practice_v2_paper_items
       WHERE paper_id = ? ORDER BY order_index ASC, rowid ASC`
    )
    .all(paperId) as Row[];
  return rows.map(rowToPaperItem);
}

export function insertPaperItem(db: DatabaseSync, item: PaperItemV2): void {
  db.prepare(
    `INSERT INTO practice_v2_paper_items (
       paper_id, question_id, order_index, status, attempt_id, draft_answer,
       draft_scratchpad, draft_stage, elapsed_ms, version, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    item.paperId,
    item.questionId,
    item.orderIndex,
    item.status,
    item.attemptId,
    item.draftAnswer,
    item.draftScratchpad,
    item.draftStage,
    item.elapsedMs,
    item.version,
    item.updatedAt
  );
}

export function updatePaperItemWithVersion(
  db: DatabaseSync,
  item: PaperItemV2,
  expectedVersion: number
): boolean {
  const result = db
    .prepare(
      `UPDATE practice_v2_paper_items
       SET status = ?, attempt_id = ?, draft_answer = ?, draft_scratchpad = ?,
           draft_stage = ?, elapsed_ms = ?, version = ?, updated_at = ?
       WHERE paper_id = ? AND question_id = ? AND version = ?`
    )
    .run(
      item.status,
      item.attemptId,
      item.draftAnswer,
      item.draftScratchpad,
      item.draftStage,
      item.elapsedMs,
      item.version,
      item.updatedAt,
      item.paperId,
      item.questionId,
      expectedVersion
    );
  return Number(result.changes) > 0;
}

export function writeQuestionNote(db: DatabaseSync, note: QuestionNoteV2): void {
  db.prepare(
    `INSERT INTO practice_v2_question_notes (id, question_id, attempt_id, note, created_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(note.id, note.questionId, note.attemptId, note.note, note.createdAt);
}

export function listQuestionNotes(db: DatabaseSync, questionId: string): QuestionNoteV2[] {
  const rows = db
    .prepare(
      `SELECT * FROM practice_v2_question_notes
       WHERE question_id = ? ORDER BY created_at ASC, rowid ASC`
    )
    .all(questionId) as Row[];
  return rows.map(rowToQuestionNote);
}

export function countNotesByQuestion(db: DatabaseSync): Map<string, number> {
  const rows = db
    .prepare(
      `SELECT question_id, COUNT(*) AS note_count
       FROM practice_v2_question_notes GROUP BY question_id`
    )
    .all() as Row[];
  const counts = new Map<string, number>();
  for (const row of rows) {
    counts.set(String(row.question_id ?? ''), Math.max(0, numberOr(row.note_count, 0)));
  }
  return counts;
}

export function readIdempotency(db: DatabaseSync, requestId: string): IdempotencyRowV2 | null {
  const row = db
    .prepare('SELECT * FROM practice_v2_idempotency WHERE request_id = ?')
    .get(requestId) as Row | undefined;
  return row ? rowToIdempotency(row) : null;
}

export function insertIdempotency(db: DatabaseSync, row: IdempotencyRowV2): void {
  db.prepare(
    `INSERT INTO practice_v2_idempotency (request_id, command, input_hash, result_json, created_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(row.requestId, row.command, row.inputHash, row.resultJson, row.createdAt);
}

export function readAsset(db: DatabaseSync, assetId: string): PrivateImageAssetV2 | null {
  const row = db.prepare('SELECT * FROM practice_v2_assets WHERE asset_id = ?').get(assetId) as
    Row | undefined;
  return row ? rowToAsset(row) : null;
}

export function listAssetsByQuestion(db: DatabaseSync, questionId: string): PrivateImageAssetV2[] {
  const rows = db
    .prepare(
      `SELECT * FROM practice_v2_assets
       WHERE question_id = ? ORDER BY created_at ASC, rowid ASC`
    )
    .all(questionId) as Row[];
  return rows.map(rowToAsset);
}

export function writeAsset(db: DatabaseSync, asset: PrivateImageAssetV2): void {
  db.prepare(
    `INSERT INTO practice_v2_assets (
       asset_id, question_id, slot, rel_path, mime, width, height, bytes, sha256, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    asset.assetId,
    asset.questionId,
    asset.slot,
    asset.relPath,
    asset.mimeType,
    asset.width,
    asset.height,
    asset.bytes,
    asset.sha256,
    asset.createdAt
  );
}

export function listPrefs(db: DatabaseSync): StoredPrefsRowV2[] {
  const rows = db
    .prepare('SELECT key, value_json, updated_at FROM practice_v2_prefs')
    .all() as Row[];
  return rows.map((row) => ({
    key: String(row.key ?? ''),
    valueJson: String(row.value_json ?? 'null'),
    updatedAt: String(row.updated_at ?? '')
  }));
}

export function writePref(
  db: DatabaseSync,
  key: string,
  valueJson: string,
  updatedAt: string
): void {
  db.prepare(
    `INSERT INTO practice_v2_prefs (key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value_json = excluded.value_json,
       updated_at = excluded.updated_at`
  ).run(key, valueJson, updatedAt);
}
