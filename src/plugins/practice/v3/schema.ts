import type { DatabaseSync } from 'node:sqlite';
import { PRACTICE_V3_DEFAULT_TAGS } from '../../../shared/practiceV3Contract';

export const PRACTICE_V3_TABLE_NAMES = [
  'practice_v3_questions',
  'practice_v3_question_revisions',
  'practice_v3_papers',
  'practice_v3_paper_items',
  'practice_v3_tags',
  'practice_v3_attempt_tags',
  'practice_v3_attempt_notes',
  'practice_v3_corrections',
  'practice_v3_review_schedule',
  'practice_v3_review_events',
  'practice_v3_study_sets',
  'practice_v3_study_set_members',
  'practice_v3_issues',
  'practice_v3_issue_replies',
  'practice_v3_blackboard_batches',
  'practice_v3_blackboard_cards',
  'practice_v3_op_receipts',
  'practice_v3_preferences'
] as const;

const SCHEMA_SQL = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS practice_v3_questions (
    id TEXT PRIMARY KEY,
    subject TEXT NOT NULL DEFAULT '',
    type TEXT NOT NULL DEFAULT 'single'
      CHECK (type IN ('single', 'multi', 'fill', 'essay')),
    stem TEXT NOT NULL DEFAULT '',
    options_json TEXT NOT NULL DEFAULT '[]',
    answer TEXT NOT NULL DEFAULT '',
    analysis TEXT NOT NULL DEFAULT '',
    module TEXT NOT NULL DEFAULT '',
    chapter TEXT NOT NULL DEFAULT '',
    topic TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT '',
    source_anchor_json TEXT,
    images_json TEXT NOT NULL DEFAULT '[]',
    difficulty INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'reviewed', 'archived')),
    content_revision INTEGER NOT NULL DEFAULT 1,
    dedupe_key TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_practice_v3_questions_dedupe
    ON practice_v3_questions (dedupe_key);
  CREATE INDEX IF NOT EXISTS idx_practice_v3_questions_taxonomy
    ON practice_v3_questions (subject, module, chapter, topic);
  CREATE INDEX IF NOT EXISTS idx_practice_v3_questions_status
    ON practice_v3_questions (status, updated_at);
  CREATE INDEX IF NOT EXISTS idx_practice_v3_questions_type
    ON practice_v3_questions (type);
  CREATE INDEX IF NOT EXISTS idx_practice_v3_questions_topic
    ON practice_v3_questions (topic);

  CREATE TABLE IF NOT EXISTS practice_v3_question_revisions (
    id TEXT PRIMARY KEY,
    question_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    snapshot_json TEXT NOT NULL,
    changed_fields_json TEXT NOT NULL DEFAULT '[]',
    reason TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    UNIQUE (question_id, revision)
  );
  CREATE INDEX IF NOT EXISTS idx_practice_v3_question_revisions_question
    ON practice_v3_question_revisions (question_id, revision);

  CREATE TABLE IF NOT EXISTS practice_v3_papers (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    mode TEXT NOT NULL DEFAULT 'practice'
      CHECK (mode IN ('practice', 'blackboard_batch', 'study_set')),
    source_filter_json TEXT NOT NULL DEFAULT '{}',
    blackboard_batch_id TEXT,
    judged INTEGER NOT NULL DEFAULT 0 CHECK (judged IN (0, 1)),
    draft_version INTEGER NOT NULL DEFAULT 0,
    score INTEGER NOT NULL DEFAULT 0,
    total_score INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_practice_v3_papers_judged
    ON practice_v3_papers (judged, created_at);
  CREATE INDEX IF NOT EXISTS idx_practice_v3_papers_batch
    ON practice_v3_papers (blackboard_batch_id);
  CREATE INDEX IF NOT EXISTS idx_practice_v3_papers_mode
    ON practice_v3_papers (mode, created_at);

  CREATE TABLE IF NOT EXISTS practice_v3_paper_items (
    id TEXT PRIMARY KEY,
    paper_id TEXT NOT NULL,
    question_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    snapshot_json TEXT NOT NULL,
    user_answer TEXT NOT NULL DEFAULT '',
    flagged_for_issue INTEGER NOT NULL DEFAULT 0,
    excluded_options_json TEXT NOT NULL DEFAULT '[]',
    answer_images_json TEXT NOT NULL DEFAULT '[]',
    auto_verdict TEXT
      CHECK (auto_verdict IS NULL OR auto_verdict IN ('correct', 'incorrect', 'partial', 'pending', 'skipped')),
    effective_verdict TEXT
      CHECK (effective_verdict IS NULL OR effective_verdict IN ('correct', 'incorrect', 'partial', 'pending', 'skipped')),
    grading_comment TEXT NOT NULL DEFAULT '',
    active_seconds REAL NOT NULL DEFAULT 0,
    timing_coverage TEXT NOT NULL DEFAULT 'full'
      CHECK (timing_coverage IN ('full', 'partial')),
    updated_at TEXT NOT NULL,
    UNIQUE (paper_id, question_id)
  );
  CREATE INDEX IF NOT EXISTS idx_practice_v3_paper_items_order
    ON practice_v3_paper_items (paper_id, position);
  CREATE INDEX IF NOT EXISTS idx_practice_v3_paper_items_question
    ON practice_v3_paper_items (question_id);
  CREATE INDEX IF NOT EXISTS idx_practice_v3_paper_items_verdict
    ON practice_v3_paper_items (paper_id, effective_verdict);

  CREATE TABLE IF NOT EXISTS practice_v3_tags (
    id TEXT PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '#64748b',
    shortcut TEXT NOT NULL DEFAULT '',
    builtin INTEGER NOT NULL DEFAULT 0 CHECK (builtin IN (0, 1)),
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_practice_v3_tags_archived
    ON practice_v3_tags (archived, builtin);

  CREATE TABLE IF NOT EXISTS practice_v3_attempt_tags (
    paper_id TEXT NOT NULL,
    question_id TEXT NOT NULL,
    tag_id TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'user'
      CHECK (source IN ('user', 'agent', 'auto_dwell')),
    created_at TEXT NOT NULL,
    PRIMARY KEY (paper_id, question_id, tag_id)
  );
  CREATE INDEX IF NOT EXISTS idx_practice_v3_attempt_tags_question
    ON practice_v3_attempt_tags (question_id, tag_id);
  CREATE INDEX IF NOT EXISTS idx_practice_v3_attempt_tags_tag
    ON practice_v3_attempt_tags (tag_id);

  CREATE TABLE IF NOT EXISTS practice_v3_attempt_notes (
    id TEXT PRIMARY KEY,
    paper_id TEXT NOT NULL,
    question_id TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'note'
      CHECK (kind IN ('note', 'summary', 'selection')),
    quote_text TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL DEFAULT '',
    issue_id TEXT,
    actor TEXT NOT NULL DEFAULT 'user'
      CHECK (actor IN ('user', 'agent')),
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    to_issue INTEGER NOT NULL DEFAULT 0 CHECK (to_issue IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_practice_v3_attempt_notes_pair
    ON practice_v3_attempt_notes (paper_id, question_id, kind);
  CREATE INDEX IF NOT EXISTS idx_practice_v3_attempt_notes_issue
    ON practice_v3_attempt_notes (issue_id);

  CREATE TABLE IF NOT EXISTS practice_v3_corrections (
    id TEXT PRIMARY KEY,
    paper_id TEXT NOT NULL,
    question_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    expected_result TEXT NOT NULL,
    corrected_result TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    operator TEXT NOT NULL DEFAULT 'agent',
    created_at TEXT NOT NULL,
    UNIQUE (paper_id, question_id, revision)
  );
  CREATE INDEX IF NOT EXISTS idx_practice_v3_corrections_pair
    ON practice_v3_corrections (paper_id, question_id, revision);

  CREATE TABLE IF NOT EXISTS practice_v3_review_schedule (
    question_id TEXT PRIMARY KEY,
    due_at TEXT NOT NULL,
    last_result TEXT,
    wrong_count INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_practice_v3_review_schedule_due
    ON practice_v3_review_schedule (due_at);

  CREATE TABLE IF NOT EXISTS practice_v3_review_events (
    id TEXT PRIMARY KEY,
    question_id TEXT NOT NULL,
    event TEXT NOT NULL
      CHECK (event IN ('created', 'reset', 'graduated', 'rescheduled', 'removed')),
    due_at TEXT,
    paper_id TEXT,
    reason TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_practice_v3_review_events_question
    ON practice_v3_review_events (question_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_practice_v3_review_events_paper
    ON practice_v3_review_events (paper_id);
  CREATE INDEX IF NOT EXISTS idx_practice_v3_review_events_created
    ON practice_v3_review_events (created_at);

  CREATE TABLE IF NOT EXISTS practice_v3_study_sets (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_practice_v3_study_sets_archived
    ON practice_v3_study_sets (archived, updated_at);

  CREATE TABLE IF NOT EXISTS practice_v3_study_set_members (
    study_set_id TEXT NOT NULL,
    question_id TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    reason TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (study_set_id, question_id)
  );
  CREATE INDEX IF NOT EXISTS idx_practice_v3_study_set_members_order
    ON practice_v3_study_set_members (study_set_id, position);
  CREATE INDEX IF NOT EXISTS idx_practice_v3_study_set_members_question
    ON practice_v3_study_set_members (question_id);

  CREATE TABLE IF NOT EXISTS practice_v3_issues (
    id TEXT PRIMARY KEY,
    question_id TEXT NOT NULL,
    paper_id TEXT,
    question_text TEXT NOT NULL DEFAULT '',
    quote_text TEXT NOT NULL DEFAULT '',
    source_kind TEXT NOT NULL DEFAULT 'manual'
      CHECK (source_kind IN ('auto_wrong', 'user_note', 'manual', 'agent')),
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'answered', 'resolved')),
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_practice_v3_issues_status
    ON practice_v3_issues (status, updated_at);
  CREATE INDEX IF NOT EXISTS idx_practice_v3_issues_question
    ON practice_v3_issues (question_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_practice_v3_issues_pair
    ON practice_v3_issues (paper_id, question_id);

  CREATE TABLE IF NOT EXISTS practice_v3_issue_replies (
    id TEXT PRIMARY KEY,
    issue_id TEXT NOT NULL,
    body TEXT NOT NULL,
    actor TEXT NOT NULL CHECK (actor IN ('agent', 'user')),
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_practice_v3_issue_replies_issue
    ON practice_v3_issue_replies (issue_id, created_at);

  CREATE TABLE IF NOT EXISTS practice_v3_blackboard_batches (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    created_by TEXT NOT NULL DEFAULT 'user' CHECK (created_by IN ('agent', 'user')),
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_practice_v3_blackboard_batches_status
    ON practice_v3_blackboard_batches (status, sort_order, created_at);
  CREATE INDEX IF NOT EXISTS idx_practice_v3_blackboard_batches_category
    ON practice_v3_blackboard_batches (category);

  CREATE TABLE IF NOT EXISTS practice_v3_blackboard_cards (
    id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL,
    issue_id TEXT,
    question_id TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    compare_note TEXT NOT NULL DEFAULT '',
    pinned_by TEXT NOT NULL DEFAULT 'user' CHECK (pinned_by IN ('agent', 'user')),
    resolved_at TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (batch_id, question_id)
  );
  CREATE INDEX IF NOT EXISTS idx_practice_v3_blackboard_cards_order
    ON practice_v3_blackboard_cards (batch_id, position);
  CREATE INDEX IF NOT EXISTS idx_practice_v3_blackboard_cards_issue
    ON practice_v3_blackboard_cards (issue_id);
  CREATE INDEX IF NOT EXISTS idx_practice_v3_blackboard_cards_question
    ON practice_v3_blackboard_cards (question_id);

  CREATE TABLE IF NOT EXISTS practice_v3_op_receipts (
    kind TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    summary_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (kind, operation_id)
  );
  CREATE INDEX IF NOT EXISTS idx_practice_v3_op_receipts_created
    ON practice_v3_op_receipts (created_at);

  CREATE TABLE IF NOT EXISTS practice_v3_preferences (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TRIGGER IF NOT EXISTS practice_v3_questions_no_delete
  BEFORE DELETE ON practice_v3_questions
  BEGIN
    SELECT RAISE(ABORT, 'practice_v3_questions are soft-archived, not deleted');
  END;

  CREATE TRIGGER IF NOT EXISTS practice_v3_question_revisions_no_update
  BEFORE UPDATE ON practice_v3_question_revisions
  BEGIN
    SELECT RAISE(ABORT, 'practice_v3_question_revisions is append-only');
  END;
  CREATE TRIGGER IF NOT EXISTS practice_v3_question_revisions_no_delete
  BEFORE DELETE ON practice_v3_question_revisions
  BEGIN
    SELECT RAISE(ABORT, 'practice_v3_question_revisions is append-only');
  END;

  CREATE TRIGGER IF NOT EXISTS practice_v3_corrections_no_update
  BEFORE UPDATE ON practice_v3_corrections
  BEGIN
    SELECT RAISE(ABORT, 'practice_v3_corrections is append-only');
  END;
  CREATE TRIGGER IF NOT EXISTS practice_v3_corrections_no_delete
  BEFORE DELETE ON practice_v3_corrections
  BEGIN
    SELECT RAISE(ABORT, 'practice_v3_corrections is append-only');
  END;

  CREATE TRIGGER IF NOT EXISTS practice_v3_issue_replies_no_update
  BEFORE UPDATE ON practice_v3_issue_replies
  BEGIN
    SELECT RAISE(ABORT, 'practice_v3_issue_replies is append-only');
  END;
  CREATE TRIGGER IF NOT EXISTS practice_v3_issue_replies_no_delete
  BEFORE DELETE ON practice_v3_issue_replies
  BEGIN
    SELECT RAISE(ABORT, 'practice_v3_issue_replies is append-only');
  END;

  CREATE TRIGGER IF NOT EXISTS practice_v3_review_events_no_update
  BEFORE UPDATE ON practice_v3_review_events
  BEGIN
    SELECT RAISE(ABORT, 'practice_v3_review_events is append-only');
  END;
  CREATE TRIGGER IF NOT EXISTS practice_v3_review_events_no_delete
  BEFORE DELETE ON practice_v3_review_events
  BEGIN
    SELECT RAISE(ABORT, 'practice_v3_review_events is append-only');
  END;
`;

/** Idempotent schema migration + built-in quick tag seed. */
export function initPracticeV3Schema(db: DatabaseSync, now: Date = new Date()): void {
  db.exec(SCHEMA_SQL);
  const columns = db.prepare('PRAGMA table_info(practice_v3_paper_items)').all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === 'flagged_for_issue')) {
    db.exec('ALTER TABLE practice_v3_paper_items ADD COLUMN flagged_for_issue INTEGER NOT NULL DEFAULT 0');
  }
  seedPracticeV3DefaultTags(db, now);
}

export function seedPracticeV3DefaultTags(db: DatabaseSync, now: Date = new Date()): void {
  const createdAt = now.toISOString();
  const statement = db.prepare(
    `INSERT OR IGNORE INTO practice_v3_tags
      (id, key, label, color, shortcut, builtin, archived, created_at)
     VALUES (?, ?, ?, ?, ?, 1, 0, ?)`
  );
  for (const tag of PRACTICE_V3_DEFAULT_TAGS) {
    statement.run(tag.id, tag.key, tag.label, tag.color, tag.shortcut, createdAt);
  }
}
