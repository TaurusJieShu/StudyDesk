import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  PRACTICE_V3_BLACKBOARD_ACTIONS,
  PRACTICE_V3_DEFAULT_PREFERENCES,
  PRACTICE_V3_ISSUE_SOURCE_KINDS,
  PRACTICE_V3_ISSUE_STATUSES,
  PRACTICE_V3_MAX_ANSWER_IMAGES,
  PRACTICE_V3_MAX_CONTEXT_QUESTIONS,
  PRACTICE_V3_MAX_PAPER_ITEMS,
  PRACTICE_V3_MAX_QUESTIONS_PER_SAVE,
  PRACTICE_V3_MAX_STUDY_SET_MEMBERS,
  PRACTICE_V3_NO_IDEA_TAG_ID,
  PRACTICE_V3_NO_IDEA_TAG_KEY,
  PRACTICE_V3_PAPER_SOURCES,
  PRACTICE_V3_QUESTION_STATUSES,
  PRACTICE_V3_QUESTION_TYPES,
  PRACTICE_V3_TIME_ESTIMATE_SECONDS,
  PRACTICE_V3_WEAK_FAILURE_RATE,
  PRACTICE_V3_WEAK_MIN_DISTINCT_QUESTIONS,
  PRACTICE_V3_WEAK_MIN_JUDGED_ATTEMPTS,
  PracticeV3ErrorCode,
  type PracticeV3Actor,
  type PracticeV3AnalyticsFilter,
  type PracticeV3AnalyticsGroup,
  type PracticeV3AnalyticsResult,
  type PracticeV3AttemptContext,
  type PracticeV3AttemptTag,
  type PracticeV3BlackboardAction,
  type PracticeV3BlackboardAttempt,
  type PracticeV3BlackboardBatch,
  type PracticeV3BlackboardCard,
  type PracticeV3BlackboardCardView,
  type PracticeV3BlackboardQuery,
  type PracticeV3BlackboardView,
  type PracticeV3Correction,
  type PracticeV3CorrectAttemptInput,
  type PracticeV3CorrectAttemptResult,
  type PracticeV3CreateIssueInput,
  type PracticeV3CreatePaperInput,
  type PracticeV3DecidedVerdict,
  type PracticeV3DraftSaveResult,
  type PracticeV3GradingQueueFilter,
  type PracticeV3GradingQueueItem,
  type PracticeV3GradingQueueResult,
  type PracticeV3GetPaperOptions,
  type PracticeV3ImageAsset,
  type PracticeV3ImageUploadInput,
  type PracticeV3Issue,
  type PracticeV3IssueFilter,
  type PracticeV3IssueListResult,
  type PracticeV3IssueReply,
  type PracticeV3IssueSourceKind,
  type PracticeV3IssueStatus,
  type PracticeV3IssueWithContext,
  type PracticeV3ListTagsFilter,
  type PracticeV3ListTagsResult,
  type PracticeV3ManageBlackboardInput,
  type PracticeV3ManageBlackboardResult,
  type PracticeV3ManageReviewInput,
  type PracticeV3ManageReviewItemResult,
  type PracticeV3ManageReviewResult,
  type PracticeV3NoteKind,
  type PracticeV3Overview,
  type PracticeV3Paper,
  type PracticeV3PaperDetail,
  type PracticeV3PaperItemView,
  type PracticeV3PaperMode,
  type PracticeV3PaperSource,
  type PracticeV3Preferences,
  type PracticeV3Question,
  type PracticeV3QuestionContextInput,
  type PracticeV3QuestionContextItem,
  type PracticeV3QuestionContextResult,
  type PracticeV3QuestionFilter,
  type PracticeV3QuestionInput,
  type PracticeV3QuestionListItem,
  type PracticeV3QuestionListResult,
  type PracticeV3QuestionRevision,
  type PracticeV3QuestionStatus,
  type PracticeV3QuestionType,
  type PracticeV3RecordResultsInput,
  type PracticeV3RecordResultsResult,
  type PracticeV3ResolvedAnswerImage,
  type PracticeV3ReviewEventType,
  type PracticeV3ReviewScheduleEntry,
  type PracticeV3SaveDraftInput,
  type PracticeV3SavePreferencesInput,
  type PracticeV3SaveQuestionItemResult,
  type PracticeV3SaveQuestionsInput,
  type PracticeV3SaveQuestionsResult,
  type PracticeV3SaveQuestionsSummary,
  type PracticeV3SaveStudySetInput,
  type PracticeV3SaveTagInput,
  type PracticeV3SourceFilter,
  type PracticeV3StudySet,
  type PracticeV3StudySetListResult,
  type PracticeV3StudySetMember,
  type PracticeV3StudySetView,
  type PracticeV3SubmitPaperInput,
  type PracticeV3SubmitResult,
  type PracticeV3SubmitSummary,
  type PracticeV3Tag,
  type PracticeV3TimingCoverage,
  type PracticeV3UpdateIssueInput,
  type PracticeV3Verdict
} from '../../../shared/practiceV3Contract';
import {
  QuestionMatchIndex,
  computeQuestionDedupeKey,
  finalizeQuestionContent,
  gradeObjectiveAnswer,
  normalizeExcludedOptions,
  normalizeQuestionInput,
  normalizeUserAnswerForQuestionType,
  type NormalizedQuestionInput,
  type QuestionContent
} from './dedupe';
import {
  PracticeV3DomainError,
  assertRecord,
  canonicalJson,
  errorMessage,
  hasOwn,
  isRecord,
  normalizeColor,
  normalizeShortcut,
  normalizeSlug,
  normalizeStringList,
  normalizeTagKey,
  optionalBoolean,
  optionalFiniteNumber,
  optionalInteger,
  optionalRawText,
  optionalText,
  parseOptionalOperationId,
  practiceV3Error,
  requireBoolean,
  requireInteger,
  requireText,
  roundTo,
  type Row
} from './domain';
import { PracticeV3ImageStore } from './imageStore';
import {
  booleanFromDb,
  countVerdicts,
  parseNumberArray,
  parseSnapshotQuestion,
  parseStringArray,
  projectQuestion,
  rowToAttemptNote,
  rowToBlackboardBatch,
  rowToBlackboardCard,
  rowToCorrection,
  rowToIssue,
  rowToIssueReply,
  rowToPaper,
  rowToQuestion,
  rowToQuestionRevision,
  rowToReviewSchedule,
  rowToStudySet,
  rowToStudySetMember,
  rowToTag,
  stringOr,
  stringOrNull,
  toDecidedVerdict,
  toPaperMode,
  toTimingCoverage,
  toVerdict,
  type PracticeV3AttemptNoteRow
} from './mappers';
import { checkOperationReceipt, computeReceiptRequestHash, saveOperationReceipt } from './receipts';
import { initPracticeV3Schema } from './schema';
import {
  computeReviewDueAt,
  computeReviewIntervalDays,
  fallbackTitleForSource,
  isValidStudyDay,
  normalizeDueAtInput,
  normalizeExamDate,
  studyDayStartIso
} from './time';

export interface PracticeV3ServiceOptions {
  dbPath: string;
  userDataDir: string;
  now?: () => Date;
  log?: (type: string, data?: object) => void;
  imageStore?: PracticeV3ImageStore;
}

interface PaperItemRow {
  flaggedForIssue: boolean;
  id: string;
  paperId: string;
  questionId: string;
  position: number;
  snapshotJson: string;
  userAnswer: string;
  excludedOptions: number[];
  answerImages: string[];
  autoVerdict: PracticeV3Verdict | null;
  effectiveVerdict: PracticeV3Verdict | null;
  gradingComment: string;
  activeSeconds: number;
  timingCoverage: PracticeV3TimingCoverage;
  updatedAt: string;
}

interface PaperItemWithPaper extends PaperItemRow {
  paperTitle: string;
  paperMode: PracticeV3PaperMode;
  paperFinishedAt: string | null;
}

interface ReviewOptions {
  sprintMode: boolean;
  examDate: string | null;
}

interface PreparedQuestion {
  index: number;
  mode: 'create' | 'update';
  normalized: NormalizedQuestionInput | null;
  parseErrorCode: PracticeV3ErrorCode | null;
  parseError: string | null;
}

interface PlannedQuestion {
  item: PracticeV3SaveQuestionItemResult;
  write:
    | {
        kind: 'create';
        id: string;
        question: PracticeV3Question;
        reason: string;
      }
    | {
        kind: 'update';
        id: string;
        question: PracticeV3Question;
        changedFields: string[];
        reason: string;
      }
    | null;
  errorCode: PracticeV3ErrorCode | null;
}

const QUESTION_EDITABLE_FIELDS = [
  'subject',
  'type',
  'stem',
  'options',
  'answer',
  'analysis',
  'module',
  'chapter',
  'topic',
  'source',
  'sourceAnchor',
  'images',
  'difficulty',
  'status'
] as const;

function newId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}

let activePracticeV3Service: PracticeV3Service | null = null;

/**
 * Main-process service locator used by narrow cross-plugin operations (e.g.
 * PDF excerpt→Practice V3 conversion) without opening the whole V3 IPC surface.
 */
export function getActivePracticeV3Service(): PracticeV3Service | null {
  return activePracticeV3Service;
}

function setActivePracticeV3Service(service: PracticeV3Service): void {
  activePracticeV3Service = service;
}

function isThenable(value: unknown): boolean {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function questionRowFingerprint(
  question: Pick<PracticeV3Question, 'id' | 'type' | 'stem' | 'options' | 'dedupeKey'>
): {
  id: string;
  type: PracticeV3QuestionType;
  stem: string;
  options: string[];
  dedupeKey: string;
} {
  return {
    id: question.id,
    type: question.type,
    stem: question.stem,
    options: [...question.options],
    dedupeKey: question.dedupeKey
  };
}

function sameJson(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function emptyPaperCounts(): PracticeV3PaperDetail['counts'] {
  return {
    total: 0,
    correct: 0,
    incorrect: 0,
    partial: 0,
    pending: 0,
    skipped: 0,
    unanswered: 0
  };
}

export class PracticeV3Service {
  private db: DatabaseSync | null = null;
  private options: PracticeV3ServiceOptions | null = null;
  private imageStoreInstance: PracticeV3ImageStore | null = null;
  private activeTx = false;

  constructor(options?: PracticeV3ServiceOptions);
  constructor(dbPath: string, userDataDir: string, now?: () => Date);
  constructor(
    optionsOrDbPath?: PracticeV3ServiceOptions | string,
    userDataDir?: string,
    now?: () => Date
  ) {
    if (typeof optionsOrDbPath === 'string') {
      this.configure({
        dbPath: optionsOrDbPath,
        userDataDir: userDataDir ?? path.dirname(optionsOrDbPath),
        now
      });
    } else if (optionsOrDbPath) {
      this.configure(optionsOrDbPath);
    }
  }

  configure(options: PracticeV3ServiceOptions): void {
    this.close();
    const dbPath = path.resolve(options.dbPath);
    const userDataDir = path.resolve(options.userDataDir);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.mkdirSync(userDataDir, { recursive: true });
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(
        'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;'
      );
      initPracticeV3Schema(db, this.clockFrom(options.now));
    } catch (error) {
      try {
        db.close();
      } catch {
        // ignore close failure during initialization
      }
      throw error;
    }
    this.db = db;
    this.options = { ...options, dbPath, userDataDir };
    setActivePracticeV3Service(this);
    this.imageStoreInstance =
      options.imageStore ??
      new PracticeV3ImageStore(userDataDir, { now: () => this.clockFrom(options.now) });
  }

  close(): void {
    if (activePracticeV3Service === this) activePracticeV3Service = null;
    try {
      this.db?.close();
    } catch {
      // ignore
    }
    this.db = null;
    this.options = null;
    this.imageStoreInstance = null;
    this.activeTx = false;
  }

  get dbPath(): string {
    return this.options?.dbPath ?? '';
  }

  get userDataDir(): string {
    return this.options?.userDataDir ?? '';
  }

  get imageStore(): PracticeV3ImageStore {
    if (!this.imageStoreInstance) throw new Error('PracticeV3Service is not configured');
    return this.imageStoreInstance;
  }

  private clockFrom(factory?: () => Date): Date {
    const value = factory ? factory() : new Date();
    return value instanceof Date ? new Date(value.getTime()) : new Date(value);
  }

  private now(): Date {
    return this.clockFrom(this.options?.now);
  }

  private database(): DatabaseSync {
    if (!this.db) throw new Error('PracticeV3Service is not configured');
    return this.db;
  }

  private log(type: string, data?: object): void {
    try {
      this.options?.log?.(type, data);
    } catch {
      // logging must never break a request
    }
  }

  /**
   * Single-connection synchronous transaction. Nested write helpers reuse the
   * active transaction so composite actions commit or roll back together.
   */
  runWriteSync<T>(fn: () => T): T {
    const db = this.database();
    if (this.activeTx) {
      const result = fn();
      if (isThenable(result)) {
        throw new Error('PracticeV3Service.runWriteSync callbacks must be synchronous');
      }
      return result;
    }
    db.exec('BEGIN IMMEDIATE');
    this.activeTx = true;
    try {
      const result = fn();
      if (isThenable(result)) {
        throw new Error('PracticeV3Service.runWriteSync callbacks must be synchronous');
      }
      db.exec('COMMIT');
      return result;
    } catch (error) {
      this.log('write-rollback', {
        code: error instanceof PracticeV3DomainError ? error.code : 'unexpected'
      });
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw error;
    } finally {
      this.activeTx = false;
    }
  }

  /** Read-only execution wrapper (never issues writes). */
  runReadSync<T>(fn: () => T): T {
    this.database();
    const result = fn();
    if (isThenable(result)) {
      throw new Error('PracticeV3Service.runReadSync callbacks must be synchronous');
    }
    return result;
  }

  /** Diagnostic only: SQLite total_changes() on this service's connection. */
  getWriteCount(): number {
    const row = this.database().prepare('SELECT total_changes() AS n').get() as Row | undefined;
    return Number(row?.n ?? 0);
  }

  // ---------------------------------------------------------------------------
  // Preference helpers (read-only unless explicitly saved)
  // ---------------------------------------------------------------------------

  private readPreferencesFromDb(): PracticeV3Preferences {
    const row = this.database()
      .prepare("SELECT value_json, updated_at FROM practice_v3_preferences WHERE key = 'default'")
      .get() as Row | undefined;
    if (!row) return { ...PRACTICE_V3_DEFAULT_PREFERENCES };
    let stored: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(String(row.value_json ?? '{}'));
      if (isRecord(parsed)) stored = parsed;
    } catch {
      stored = {};
    }
    const defaultSource = PRACTICE_V3_PAPER_SOURCES.includes(
      stored.defaultSource as PracticeV3PaperSource
    )
      ? (stored.defaultSource as PracticeV3PaperSource)
      : PRACTICE_V3_DEFAULT_PREFERENCES.defaultSource;
    return {
      sprintMode:
        typeof stored.sprintMode === 'boolean'
          ? stored.sprintMode
          : PRACTICE_V3_DEFAULT_PREFERENCES.sprintMode,
      examDate:
        typeof stored.examDate === 'string' && isValidStudyDay(stored.examDate)
          ? stored.examDate
          : null,
      autoAdvance:
        typeof stored.autoAdvance === 'boolean'
          ? stored.autoAdvance
          : PRACTICE_V3_DEFAULT_PREFERENCES.autoAdvance,
      autoAdvanceDelayMs:
        typeof stored.autoAdvanceDelayMs === 'number' && Number.isFinite(stored.autoAdvanceDelayMs)
          ? Math.max(0, Math.min(5000, Math.floor(stored.autoAdvanceDelayMs)))
          : PRACTICE_V3_DEFAULT_PREFERENCES.autoAdvanceDelayMs,
      defaultPaperCount:
        stored.defaultPaperCount === null
          ? null
          : typeof stored.defaultPaperCount === 'number' &&
              Number.isFinite(stored.defaultPaperCount)
            ? Math.max(1, Math.min(200, Math.floor(stored.defaultPaperCount)))
            : PRACTICE_V3_DEFAULT_PREFERENCES.defaultPaperCount,
      defaultBudgetSeconds:
        typeof stored.defaultBudgetSeconds === 'number' &&
        Number.isFinite(stored.defaultBudgetSeconds)
          ? Math.max(1, Math.min(86_400, Math.floor(stored.defaultBudgetSeconds)))
          : null,
      defaultSource,
      updatedAt: typeof row.updated_at === 'string' ? row.updated_at : null
    };
  }

  private resolveReviewOptions(override?: {
    sprintMode?: boolean;
    examDate?: string | null;
  }): ReviewOptions {
    const prefs = this.readPreferencesFromDb();
    const examDate =
      override?.examDate !== undefined ? normalizeExamDate(override.examDate) : prefs.examDate;
    return {
      sprintMode: override?.sprintMode !== undefined ? override.sprintMode : prefs.sprintMode,
      examDate
    };
  }

  private readReviewSchedule(questionId: string): PracticeV3ReviewScheduleEntry | null {
    const row = this.database()
      .prepare('SELECT * FROM practice_v3_review_schedule WHERE question_id = ?')
      .get(questionId) as Row | undefined;
    return row ? rowToReviewSchedule(row) : null;
  }

  // ---------------------------------------------------------------------------
  // Row readers
  // ---------------------------------------------------------------------------

  private readQuestionRow(questionId: string): PracticeV3Question | null {
    const row = this.database()
      .prepare('SELECT * FROM practice_v3_questions WHERE id = ?')
      .get(questionId) as Row | undefined;
    return row ? rowToQuestion(row) : null;
  }

  private requireQuestionRow(questionId: string): PracticeV3Question {
    const question = this.readQuestionRow(questionId);
    if (!question) {
      throw practiceV3Error(PracticeV3ErrorCode.NOT_FOUND, 'question not found', { questionId });
    }
    return question;
  }

  private readPaperRow(paperId: string): PracticeV3Paper | null {
    const row = this.database()
      .prepare('SELECT * FROM practice_v3_papers WHERE id = ?')
      .get(paperId) as Row | undefined;
    return row ? rowToPaper(row) : null;
  }

  private requirePaperRow(paperId: string): PracticeV3Paper {
    const paper = this.readPaperRow(paperId);
    if (!paper) {
      throw practiceV3Error(PracticeV3ErrorCode.NOT_FOUND, 'paper not found', { paperId });
    }
    return paper;
  }

  private mapPaperItemRow(row: Row): PaperItemRow {
    return {
      id: stringOr(row.id),
      paperId: stringOr(row.paper_id),
      questionId: stringOr(row.question_id),
      position: Math.floor(Number(row.position) || 0),
      snapshotJson: stringOr(row.snapshot_json),
      flaggedForIssue: Number(row.flagged_for_issue) === 1,
      userAnswer: stringOr(row.user_answer),
      excludedOptions: parseNumberArray(row.excluded_options_json),
      answerImages: parseStringArray(row.answer_images_json),
      autoVerdict: toVerdict(row.auto_verdict),
      effectiveVerdict: toVerdict(row.effective_verdict),
      gradingComment: stringOr(row.grading_comment),
      activeSeconds: Math.max(0, Number(row.active_seconds) || 0),
      timingCoverage: toTimingCoverage(row.timing_coverage),
      updatedAt: stringOr(row.updated_at)
    };
  }

  private readPaperItemRows(paperId: string): PaperItemRow[] {
    const rows = this.database()
      .prepare(
        `SELECT * FROM practice_v3_paper_items
         WHERE paper_id = ? ORDER BY position ASC, id ASC`
      )
      .all(paperId) as Row[];
    return rows.map((row) => this.mapPaperItemRow(row));
  }

  private readPaperItemRow(paperId: string, questionId: string): PaperItemRow | null {
    const row = this.database()
      .prepare('SELECT * FROM practice_v3_paper_items WHERE paper_id = ? AND question_id = ?')
      .get(paperId, questionId) as Row | undefined;
    return row ? this.mapPaperItemRow(row) : null;
  }

  private readQuestionRevisionsFromDb(questionId: string): PracticeV3QuestionRevision[] {
    const rows = this.database()
      .prepare(
        `SELECT * FROM practice_v3_question_revisions
         WHERE question_id = ? ORDER BY revision ASC, rowid ASC`
      )
      .all(questionId) as Row[];
    return rows.map(rowToQuestionRevision);
  }

  private resolveTagReference(ref: string): PracticeV3Tag | null {
    const trimmed = ref.trim();
    if (!trimmed) return null;
    const rows = this.database().prepare('SELECT * FROM practice_v3_tags').all() as Row[];
    const lower = trimmed.toLowerCase();
    let labelMatch: PracticeV3Tag | null = null;
    for (const row of rows) {
      const tag = rowToTag(row);
      if (tag.id === trimmed || tag.key.toLowerCase() === lower) return tag;
      if (!labelMatch && tag.label.toLowerCase() === lower) labelMatch = tag;
    }
    return labelMatch;
  }

  private readTagsByPaperQuestion(
    paperIds: readonly string[]
  ): Map<string, PracticeV3AttemptTag[]> {
    const map = new Map<string, PracticeV3AttemptTag[]>();
    if (paperIds.length === 0) return map;
    const placeholders = paperIds.map(() => '?').join(', ');
    const rows = this.database()
      .prepare(
        `SELECT at.paper_id AS attempt_paper_id, at.question_id AS attempt_question_id,
                at.source AS attempt_source, t.*
         FROM practice_v3_attempt_tags at
         JOIN practice_v3_tags t ON t.id = at.tag_id
         WHERE at.paper_id IN (${placeholders})
         ORDER BY t.builtin DESC, t.created_at ASC, t.id ASC`
      )
      .all(...paperIds) as Row[];
    for (const row of rows) {
      const key = `${stringOr(row.attempt_paper_id)}\u241f${stringOr(row.attempt_question_id)}`;
      const tag: PracticeV3AttemptTag = {
        ...rowToTag(row),
        source:
          row.attempt_source === 'agent' || row.attempt_source === 'auto_dwell'
            ? row.attempt_source
            : 'user'
      };
      const list = map.get(key) ?? [];
      list.push(tag);
      map.set(key, list);
    }
    return map;
  }

  private readNotesByPaperQuestion(
    paperIds: readonly string[],
    includeArchived = false
  ): Map<string, PracticeV3AttemptNoteRow[]> {
    const map = new Map<string, PracticeV3AttemptNoteRow[]>();
    if (paperIds.length === 0) return map;
    const placeholders = paperIds.map(() => '?').join(', ');
    const rows = this.database()
      .prepare(
        `SELECT * FROM practice_v3_attempt_notes
         WHERE paper_id IN (${placeholders})${includeArchived ? '' : ' AND archived = 0'}
         ORDER BY created_at ASC, rowid ASC`
      )
      .all(...paperIds) as Row[];
    for (const row of rows) {
      const note = rowToAttemptNote(row);
      const key = `${note.paperId}\u241f${note.questionId}`;
      const list = map.get(key) ?? [];
      list.push(note);
      map.set(key, list);
    }
    return map;
  }

  private readCorrectionsByPaperQuestion(
    paperIds: readonly string[]
  ): Map<string, PracticeV3Correction[]> {
    const map = new Map<string, PracticeV3Correction[]>();
    if (paperIds.length === 0) return map;
    const placeholders = paperIds.map(() => '?').join(', ');
    const rows = this.database()
      .prepare(
        `SELECT * FROM practice_v3_corrections
         WHERE paper_id IN (${placeholders})
         ORDER BY question_id ASC, revision ASC, rowid ASC`
      )
      .all(...paperIds) as Row[];
    for (const row of rows) {
      const correction = rowToCorrection(row);
      const key = `${correction.paperId}\u241f${correction.questionId}`;
      const list = map.get(key) ?? [];
      list.push(correction);
      map.set(key, list);
    }
    return map;
  }

  private readCorrectionById(correctionId: string): PracticeV3Correction | null {
    const row = this.database()
      .prepare('SELECT * FROM practice_v3_corrections WHERE id = ?')
      .get(correctionId) as Row | undefined;
    return row ? rowToCorrection(row) : null;
  }

  private buildAttemptContext(
    item: PaperItemRow,
    paper: PracticeV3Paper,
    relations: {
      tags: Map<string, PracticeV3AttemptTag[]>;
      notes: Map<string, PracticeV3AttemptNoteRow[]>;
      corrections: Map<string, PracticeV3Correction[]>;
    },
    includeAnswers: boolean
  ): PracticeV3AttemptContext {
    const key = `${paper.id}\u241f${item.questionId}`;
    const snapshot = parseSnapshotQuestion(item.snapshotJson, item.questionId);
    return {
      paperId: paper.id,
      paperTitle: paper.title,
      paperMode: paper.mode,
      paperFinishedAt: paper.finishedAt,
      questionId: item.questionId,
      position: item.position,
      snapshot: projectQuestion(snapshot, includeAnswers),
      userAnswer: item.userAnswer,
      excludedOptions: [...item.excludedOptions],
      answerImages: [...item.answerImages],
      autoVerdict: item.autoVerdict,
      effectiveVerdict: item.effectiveVerdict,
      gradingComment: item.gradingComment,
      activeSeconds: item.activeSeconds,
      timingCoverage: item.timingCoverage,
      tags: (relations.tags.get(key) ?? []).map((entry) => ({ ...entry })),
      notes: (relations.notes.get(key) ?? []).map(({ toIssue: _toIssue, ...note }) => {
        void _toIssue;
        return note;
      }),
      corrections: (relations.corrections.get(key) ?? []).map((entry) => ({ ...entry })),
      updatedAt: item.updatedAt
    };
  }

  private readPaperDetailInternal(paperId: string, includeAnswers: boolean): PracticeV3PaperDetail {
    const paper = this.requirePaperRow(paperId);
    const items = this.readPaperItemRows(paperId);
    const paperIds = [paperId];
    const relations = {
      tags: this.readTagsByPaperQuestion(paperIds),
      notes: this.readNotesByPaperQuestion(paperIds),
      corrections: this.readCorrectionsByPaperQuestion(paperIds)
    };
    const views: PracticeV3PaperItemView[] = items.map((item) => {
      const key = `${paperId}\u241f${item.questionId}`;
      const snapshot = parseSnapshotQuestion(item.snapshotJson, item.questionId);
      return {
        id: item.id,
        flaggedForIssue: item.flaggedForIssue,
        paperId: item.paperId,
        questionId: item.questionId,
        position: item.position,
        snapshot: projectQuestion(snapshot, includeAnswers),
        userAnswer: item.userAnswer,
        excludedOptions: [...item.excludedOptions],
        answerImages: [...item.answerImages],
        autoVerdict: item.autoVerdict,
        effectiveVerdict: item.effectiveVerdict,
        gradingComment: item.gradingComment,
        activeSeconds: item.activeSeconds,
        timingCoverage: item.timingCoverage,
        tags: (relations.tags.get(key) ?? []).map((entry) => ({ ...entry })),
        notes: (relations.notes.get(key) ?? []).map(({ toIssue: _toIssue, ...note }) => {
          void _toIssue;
          return note;
        }),
        corrections: (relations.corrections.get(key) ?? []).map((entry) => ({ ...entry })),
        updatedAt: item.updatedAt
      };
    });
    return {
      paper,
      items: views,
      counts: views.length > 0 ? countVerdicts(views) : emptyPaperCounts(),
      answersIncluded: includeAnswers
    };
  }

  private recordReviewEvent(input: {
    questionId: string;
    event: PracticeV3ReviewEventType;
    dueAt: string | null;
    paperId: string | null;
    reason: string;
    now: Date;
  }): void {
    this.database()
      .prepare(
        `INSERT INTO practice_v3_review_events
          (id, question_id, event, due_at, paper_id, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        newId('rev'),
        input.questionId,
        input.event,
        input.dueAt,
        input.paperId,
        input.reason,
        input.now.toISOString()
      );
  }

  private writeReviewSchedule(input: {
    questionId: string;
    dueAt: string;
    lastResult: string | null;
    wrongCount: number;
    now: Date;
  }): PracticeV3ReviewScheduleEntry {
    const db = this.database();
    db.prepare(
      `INSERT INTO practice_v3_review_schedule
        (question_id, due_at, last_result, wrong_count, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(question_id) DO UPDATE SET
         due_at = excluded.due_at,
         last_result = excluded.last_result,
         wrong_count = excluded.wrong_count,
         updated_at = excluded.updated_at`
    ).run(
      input.questionId,
      input.dueAt,
      input.lastResult,
      Math.max(0, Math.floor(input.wrongCount)),
      input.now.toISOString()
    );
    return this.readReviewSchedule(input.questionId) as PracticeV3ReviewScheduleEntry;
  }

  private applyReviewOutcome(input: {
    questionId: string;
    verdict: PracticeV3Verdict;
    paperId: string | null;
    now: Date;
    options: ReviewOptions;
    mode: 'attempt' | 'grading' | 'correction';
    reason?: string;
  }): {
    action: 'scheduled' | 'graduated' | 'unchanged';
    event: PracticeV3ReviewEventType | null;
    dueAt: string | null;
  } {
    if (input.verdict === 'correct') {
      this.database()
        .prepare('DELETE FROM practice_v3_review_schedule WHERE question_id = ?')
        .run(input.questionId);
      this.recordReviewEvent({
        questionId: input.questionId,
        event: 'graduated',
        dueAt: null,
        paperId: input.paperId,
        reason: input.reason ?? 'correct',
        now: input.now
      });
      return { action: 'graduated', event: 'graduated', dueAt: null };
    }
    if (input.verdict === 'incorrect' || input.verdict === 'partial') {
      const existing = this.readReviewSchedule(input.questionId);
      const interval = computeReviewIntervalDays({
        now: input.now,
        sprintMode: input.options.sprintMode,
        examDate: input.options.examDate
      });
      const dueAt = computeReviewDueAt(input.now, interval);
      const wrongCount = existing ? existing.wrongCount + (input.mode === 'correction' ? 0 : 1) : 1;
      this.writeReviewSchedule({
        questionId: input.questionId,
        dueAt,
        lastResult: input.verdict,
        wrongCount,
        now: input.now
      });
      const event: PracticeV3ReviewEventType = existing ? 'rescheduled' : 'created';
      this.recordReviewEvent({
        questionId: input.questionId,
        event,
        dueAt,
        paperId: input.paperId,
        reason: input.reason ?? (input.mode === 'correction' ? 'corrected' : 'wrong_answer'),
        now: input.now
      });
      return { action: 'scheduled', event, dueAt };
    }
    return { action: 'unchanged', event: null, dueAt: null };
  }

  // ---------------------------------------------------------------------------
  // Overview
  // ---------------------------------------------------------------------------

  getOverview(): PracticeV3Overview {
    return this.runReadSync(() => {
      const now = this.now();
      const nowIso = now.toISOString();
      const db = this.database();
      const count = (sql: string, ...params: string[]): number => {
        const row = db.prepare(sql).get(...params) as Row | undefined;
        return Number(row?.n ?? 0);
      };
      const active = count(
        "SELECT COUNT(*) AS n FROM practice_v3_questions WHERE status != 'archived'"
      );
      const archived = count(
        "SELECT COUNT(*) AS n FROM practice_v3_questions WHERE status = 'archived'"
      );
      const due = count(
        `SELECT COUNT(*) AS n
         FROM practice_v3_review_schedule rs
         JOIN practice_v3_questions q ON q.id = rs.question_id
         WHERE q.status != 'archived' AND rs.due_at <= ?`,
        nowIso
      );
      const scheduled = count(
        `SELECT COUNT(*) AS n
         FROM practice_v3_review_schedule rs
         JOIN practice_v3_questions q ON q.id = rs.question_id
         WHERE q.status != 'archived' AND rs.due_at > ?`,
        nowIso
      );
      const fresh = count(
        `SELECT COUNT(*) AS n
         FROM practice_v3_questions q
         WHERE q.status != 'archived'
           AND NOT EXISTS (
             SELECT 1 FROM practice_v3_review_schedule rs WHERE rs.question_id = q.id
           )
           AND NOT EXISTS (
             SELECT 1
             FROM practice_v3_paper_items pi
             JOIN practice_v3_papers p ON p.id = pi.paper_id
             WHERE pi.question_id = q.id AND p.judged = 1
           )`
      );
      const mastered = count(
        `SELECT COUNT(*) AS n
         FROM practice_v3_questions q
         WHERE q.status != 'archived'
           AND NOT EXISTS (
             SELECT 1 FROM practice_v3_review_schedule rs WHERE rs.question_id = q.id
           )
           AND (
             SELECT pi.effective_verdict
             FROM practice_v3_paper_items pi
             JOIN practice_v3_papers p ON p.id = pi.paper_id
             WHERE pi.question_id = q.id AND p.judged = 1
             ORDER BY p.finished_at DESC, p.created_at DESC, p.id DESC, pi.position ASC
             LIMIT 1
           ) = 'correct'`
      );
      const gradingQueue = count(
        `SELECT COUNT(*) AS n
         FROM practice_v3_paper_items pi
         JOIN practice_v3_papers p ON p.id = pi.paper_id
         WHERE p.judged = 1 AND pi.effective_verdict = 'pending'`
      );
      const issueRows = db
        .prepare('SELECT status, COUNT(*) AS n FROM practice_v3_issues GROUP BY status')
        .all() as Row[];
      const issues = { total: 0, pending: 0, answered: 0, resolved: 0 };
      for (const row of issueRows) {
        const n = Number(row.n ?? 0);
        const status = stringOr(row.status);
        issues.total += n;
        if (status === 'pending') issues.pending = n;
        else if (status === 'answered') issues.answered = n;
        else if (status === 'resolved') issues.resolved = n;
      }
      const activeBatchCount = count(
        "SELECT COUNT(*) AS n FROM practice_v3_blackboard_batches WHERE status = 'active'"
      );
      const currentBatchRow = db
        .prepare(
          `SELECT * FROM practice_v3_blackboard_batches
           WHERE status = 'active'
           ORDER BY sort_order ASC, created_at ASC, id ASC
           LIMIT 1`
        )
        .get() as Row | undefined;
      const currentBatch = currentBatchRow ? rowToBlackboardBatch(currentBatchRow) : null;
      const currentBatchCardCount = currentBatch
        ? count(
            'SELECT COUNT(*) AS n FROM practice_v3_blackboard_cards WHERE batch_id = ?',
            currentBatch.id
          )
        : 0;
      const currentBatchUnresolvedCount = currentBatch
        ? count(
            `SELECT COUNT(*) AS n FROM practice_v3_blackboard_cards
             WHERE batch_id = ? AND resolved_at IS NULL`,
            currentBatch.id
          )
        : 0;
      const studySetCount = count(
        'SELECT COUNT(*) AS n FROM practice_v3_study_sets WHERE archived = 0'
      );
      const tagCount = count('SELECT COUNT(*) AS n FROM practice_v3_tags WHERE archived = 0');
      const weekAgo = new Date(now.getTime() - 7 * 86_400_000).toISOString();
      const recentRows = db
        .prepare(
          `SELECT pi.effective_verdict AS verdict
           FROM practice_v3_paper_items pi
           JOIN practice_v3_papers p ON p.id = pi.paper_id
           WHERE p.judged = 1 AND COALESCE(p.finished_at, p.updated_at) >= ?`
        )
        .all(weekAgo) as Row[];
      let graded = 0;
      let correct = 0;
      for (const row of recentRows) {
        const verdict = toVerdict(row.verdict);
        if (verdict === 'correct') {
          graded += 1;
          correct += 1;
        } else if (verdict === 'incorrect' || verdict === 'partial') {
          graded += 1;
        }
      }
      return {
        questions: {
          total: active + archived,
          active,
          archived,
          due,
          scheduled,
          fresh,
          mastered
        },
        gradingQueue,
        issues,
        blackboard: {
          activeBatchCount,
          currentBatch,
          currentBatchCardCount,
          currentBatchUnresolvedCount
        },
        studies: {
          studySetCount,
          tagCount
        },
        recent: {
          attempts: recentRows.length,
          graded,
          correct,
          accuracy: graded > 0 ? roundTo(correct / graded, 4) : null
        },
        generatedAt: nowIso
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Preferences
  // ---------------------------------------------------------------------------

  getPreferences(): PracticeV3Preferences {
    return this.runReadSync(() => this.readPreferencesFromDb());
  }

  savePreferences(input: PracticeV3SavePreferencesInput): PracticeV3Preferences {
    const record = assertRecord(input, 'preferences');
    return this.runWriteSync(() => {
      const existing = this.readPreferencesFromDb();
      const next: PracticeV3Preferences = { ...existing };
      let changed = false;
      if (hasOwn(record, 'sprintMode') && record.sprintMode !== undefined) {
        next.sprintMode = requireBoolean(record.sprintMode, 'sprintMode');
        changed = true;
      }
      if (hasOwn(record, 'examDate') && record.examDate !== undefined) {
        next.examDate = normalizeExamDate(record.examDate);
        changed = true;
      }
      if (hasOwn(record, 'autoAdvance') && record.autoAdvance !== undefined) {
        next.autoAdvance = requireBoolean(record.autoAdvance, 'autoAdvance');
        changed = true;
      }
      if (hasOwn(record, 'autoAdvanceDelayMs') && record.autoAdvanceDelayMs !== undefined) {
        next.autoAdvanceDelayMs = requireInteger(
          record.autoAdvanceDelayMs,
          'autoAdvanceDelayMs',
          0,
          5000
        );
        changed = true;
      }
      if (hasOwn(record, 'defaultPaperCount')) {
        if (record.defaultPaperCount === null) {
          next.defaultPaperCount = null;
          changed = true;
        } else if (record.defaultPaperCount !== undefined) {
          next.defaultPaperCount = requireInteger(
            record.defaultPaperCount,
            'defaultPaperCount',
            1,
            200
          );
          changed = true;
        }
      }
      if (hasOwn(record, 'defaultBudgetSeconds')) {
        if (record.defaultBudgetSeconds === null) {
          next.defaultBudgetSeconds = null;
          changed = true;
        } else if (record.defaultBudgetSeconds !== undefined) {
          next.defaultBudgetSeconds = requireInteger(
            record.defaultBudgetSeconds,
            'defaultBudgetSeconds',
            1,
            86_400
          );
          changed = true;
        }
      }
      if (hasOwn(record, 'defaultSource') && record.defaultSource !== undefined) {
        if (!PRACTICE_V3_PAPER_SOURCES.includes(record.defaultSource as PracticeV3PaperSource)) {
          throw practiceV3Error(
            PracticeV3ErrorCode.INVALID_INPUT,
            'defaultSource is not a supported paper source'
          );
        }
        next.defaultSource = record.defaultSource as PracticeV3PaperSource;
        changed = true;
      }
      if (!changed) return existing;
      const nowIso = this.now().toISOString();
      const stored = {
        sprintMode: next.sprintMode,
        examDate: next.examDate,
        autoAdvance: next.autoAdvance,
        autoAdvanceDelayMs: next.autoAdvanceDelayMs,
        defaultPaperCount: next.defaultPaperCount,
        defaultBudgetSeconds: next.defaultBudgetSeconds,
        defaultSource: next.defaultSource
      };
      this.database()
        .prepare(
          `INSERT INTO practice_v3_preferences (key, value_json, updated_at)
           VALUES ('default', ?, ?)
           ON CONFLICT(key) DO UPDATE SET
             value_json = excluded.value_json,
             updated_at = excluded.updated_at`
        )
        .run(JSON.stringify(stored), nowIso);
      return { ...next, updatedAt: nowIso };
    });
  }

  // ---------------------------------------------------------------------------
  // Managed images
  // ---------------------------------------------------------------------------

  uploadImage(input: PracticeV3ImageUploadInput): PracticeV3ImageAsset {
    return this.imageStore.upload(input);
  }

  readManagedImage(ref: string): { asset: PracticeV3ImageAsset; bytes: Buffer } {
    return this.imageStore.readManagedImage(ref);
  }

  resolveManagedImageAbsolutePath(ref: string): string {
    return this.imageStore.resolveSafeAbsolutePath(ref);
  }

  // ---------------------------------------------------------------------------
  // Tags
  // ---------------------------------------------------------------------------

  private readTagRow(tagId: string): PracticeV3Tag | null {
    const row = this.database()
      .prepare('SELECT * FROM practice_v3_tags WHERE id = ?')
      .get(tagId) as Row | undefined;
    return row ? rowToTag(row) : null;
  }

  listTags(filter?: PracticeV3ListTagsFilter): PracticeV3ListTagsResult {
    return this.runReadSync(() => {
      const includeArchived =
        filter && hasOwn(filter as unknown as Record<string, unknown>, 'includeArchived')
          ? (optionalBoolean(filter.includeArchived, 'includeArchived') ?? false)
          : false;
      const rows = this.database()
        .prepare(
          `SELECT * FROM practice_v3_tags
           ${includeArchived ? '' : 'WHERE archived = 0'}
           ORDER BY archived ASC, builtin DESC,
             CASE key
               WHEN 'review' THEN 0
               WHEN 'hesitant' THEN 1
               WHEN 'guessed' THEN 2
               WHEN 'no_idea' THEN 3
               WHEN 'confused' THEN 4
               ELSE 5
             END,
             created_at ASC, id ASC`
        )
        .all() as Row[];
      const items = rows.map((row) => rowToTag(row));
      return { items, total: items.length };
    });
  }

  saveTag(input: PracticeV3SaveTagInput): PracticeV3Tag {
    const record = assertRecord(input, 'tag');
    const operationId = parseOptionalOperationId(record.operationId);
    const tagId = record.id !== undefined ? optionalText(record.id, 'id', 128) : undefined;
    const key = record.key !== undefined ? normalizeTagKey(record.key) : undefined;
    const label = record.label !== undefined ? requireText(record.label, 'label', 40) : undefined;
    const color = record.color !== undefined ? normalizeColor(record.color, 'color') : undefined;
    const shortcut =
      record.shortcut !== undefined ? normalizeShortcut(record.shortcut, 'shortcut') : undefined;
    const archived = optionalBoolean(record.archived, 'archived');
    const requestHash = computeReceiptRequestHash({
      kind: 'save_tag',
      targetId: tagId ?? null,
      expectedVersion: null,
      payload: {
        key: key ?? null,
        label: label ?? null,
        color: color ?? null,
        shortcut: shortcut ?? null,
        archived: archived ?? null
      }
    });
    return this.runWriteSync(() => {
      if (operationId) {
        const lookup = checkOperationReceipt(this.database(), 'save_tag', operationId, requestHash);
        if (lookup.hit) {
          const storedId = typeof lookup.summary?.tagId === 'string' ? lookup.summary.tagId : '';
          const tag = storedId ? this.readTagRow(storedId) : null;
          if (tag) return tag;
        }
      }
      const nowIso = this.now().toISOString();
      let result: PracticeV3Tag;
      if (tagId) {
        const existing = this.readTagRow(tagId);
        if (!existing) {
          throw practiceV3Error(PracticeV3ErrorCode.NOT_FOUND, 'tag not found', { tagId });
        }
        if (key !== undefined && existing.builtin && key !== existing.key) {
          throw practiceV3Error(
            PracticeV3ErrorCode.INVALID_INPUT,
            'built-in tag keys cannot be renamed'
          );
        }
        if (key !== undefined && key !== existing.key) {
          const conflict = this.database()
            .prepare('SELECT id FROM practice_v3_tags WHERE key = ? AND id != ?')
            .get(key, tagId) as Row | undefined;
          if (conflict) {
            throw practiceV3Error(PracticeV3ErrorCode.CONFLICT, 'tag key already exists', {
              key
            });
          }
        }
        const next: PracticeV3Tag = {
          ...existing,
          key: key ?? existing.key,
          label: label ?? existing.label,
          color: color ?? existing.color,
          shortcut: shortcut ?? existing.shortcut,
          archived: archived ?? existing.archived
        };
        if (
          next.key === existing.key &&
          next.label === existing.label &&
          next.color === existing.color &&
          next.shortcut === existing.shortcut &&
          next.archived === existing.archived
        ) {
          result = existing;
        } else {
          this.database()
            .prepare(
              `UPDATE practice_v3_tags
               SET key = ?, label = ?, color = ?, shortcut = ?, archived = ?
               WHERE id = ?`
            )
            .run(next.key, next.label, next.color, next.shortcut, next.archived ? 1 : 0, tagId);
          result = next;
        }
      } else {
        if (!key) {
          throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'key is required');
        }
        if (!label) {
          throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'label is required');
        }
        const conflict = this.database()
          .prepare('SELECT id FROM practice_v3_tags WHERE key = ?')
          .get(key) as Row | undefined;
        if (conflict) {
          throw practiceV3Error(PracticeV3ErrorCode.CONFLICT, 'tag key already exists', { key });
        }
        result = {
          id: newId('tag'),
          key,
          label,
          color: color ?? '#64748b',
          shortcut: shortcut ?? '',
          builtin: false,
          archived: archived ?? false,
          createdAt: nowIso
        };
        this.database()
          .prepare(
            `INSERT INTO practice_v3_tags
              (id, key, label, color, shortcut, builtin, archived, created_at)
             VALUES (?, ?, ?, ?, ?, 0, ?, ?)`
          )
          .run(
            result.id,
            result.key,
            result.label,
            result.color,
            result.shortcut,
            result.archived ? 1 : 0,
            result.createdAt
          );
      }
      if (operationId) {
        saveOperationReceipt(this.database(), {
          kind: 'save_tag',
          operationId,
          requestHash,
          summary: { tagId: result.id },
          now: this.now()
        });
      }
      return result;
    });
  }

  // ---------------------------------------------------------------------------
  // Question bank
  // ---------------------------------------------------------------------------

  private readQuestionTagsForIds(questionIds: readonly string[]): Map<string, PracticeV3Tag[]> {
    const map = new Map<string, PracticeV3Tag[]>();
    if (questionIds.length === 0) return map;
    const placeholders = questionIds.map(() => '?').join(', ');
    const rows = this.database()
      .prepare(
        `SELECT DISTINCT at.question_id AS attempt_question_id, t.*
         FROM practice_v3_attempt_tags at
         JOIN practice_v3_tags t ON t.id = at.tag_id
         WHERE at.question_id IN (${placeholders})
         ORDER BY t.builtin DESC, t.created_at ASC, t.id ASC`
      )
      .all(...questionIds) as Row[];
    for (const row of rows) {
      const questionId = stringOr(row.attempt_question_id);
      const list = map.get(questionId) ?? [];
      list.push(rowToTag(row));
      map.set(questionId, list);
    }
    return map;
  }

  private readReviewSchedulesForIds(
    questionIds: readonly string[]
  ): Map<string, PracticeV3ReviewScheduleEntry> {
    const map = new Map<string, PracticeV3ReviewScheduleEntry>();
    if (questionIds.length === 0) return map;
    const placeholders = questionIds.map(() => '?').join(', ');
    const rows = this.database()
      .prepare(`SELECT * FROM practice_v3_review_schedule WHERE question_id IN (${placeholders})`)
      .all(...questionIds) as Row[];
    for (const row of rows) {
      const entry = rowToReviewSchedule(row);
      map.set(entry.questionId, entry);
    }
    return map;
  }

  listQuestions(filter?: PracticeV3QuestionFilter): PracticeV3QuestionListResult {
    return this.runReadSync(() => {
      const record = filter ? assertRecord(filter, 'filter') : {};
      const page = optionalInteger(record.page, 'page', 1, 1_000_000) ?? 1;
      const pageSize = optionalInteger(record.pageSize, 'pageSize', 1, 200) ?? 50;
      const subject = optionalText(record.subject, 'subject', 120)?.trim() ?? '';
      const moduleName = optionalText(record.module, 'module', 200)?.trim() ?? '';
      const chapter = optionalText(record.chapter, 'chapter', 200)?.trim() ?? '';
      const topic = optionalText(record.topic, 'topic', 200)?.trim() ?? '';
      const search = (optionalText(record.q, 'q', 200) ?? '').toLowerCase();
      const statusRaw = record.status;
      let status: PracticeV3QuestionStatus | 'active' | 'all' | undefined;
      if (statusRaw !== undefined) {
        if (
          statusRaw !== 'active' &&
          statusRaw !== 'all' &&
          !PRACTICE_V3_QUESTION_STATUSES.includes(statusRaw as PracticeV3QuestionStatus)
        ) {
          throw practiceV3Error(
            PracticeV3ErrorCode.INVALID_INPUT,
            'invalid question status filter'
          );
        }
        status = statusRaw as PracticeV3QuestionStatus | 'active' | 'all';
      }
      const types: PracticeV3QuestionType[] = [];
      if (record.type !== undefined) {
        if (
          typeof record.type !== 'string' ||
          !PRACTICE_V3_QUESTION_TYPES.includes(record.type as PracticeV3QuestionType)
        ) {
          throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'invalid question type filter');
        }
        types.push(record.type as PracticeV3QuestionType);
      }
      if (record.types !== undefined) {
        if (!Array.isArray(record.types)) {
          throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'types must be an array');
        }
        for (const entry of record.types) {
          if (
            typeof entry !== 'string' ||
            !PRACTICE_V3_QUESTION_TYPES.includes(entry as PracticeV3QuestionType)
          ) {
            throw practiceV3Error(
              PracticeV3ErrorCode.INVALID_INPUT,
              'types must contain single, multi, fill or essay'
            );
          }
          if (!types.includes(entry as PracticeV3QuestionType)) {
            types.push(entry as PracticeV3QuestionType);
          }
        }
      }
      const includeArchived = optionalBoolean(record.includeArchived, 'includeArchived') ?? false;
      const params: string[] = [];
      const conditions: string[] = ['1 = 1'];
      if (status === 'all' || (includeArchived && status === undefined)) {
        // no status restriction
      } else if (status === undefined || status === 'active') {
        conditions.push("q.status != 'archived'");
      } else {
        conditions.push('q.status = ?');
        params.push(status);
      }
      if (subject) {
        conditions.push('q.subject = ?');
        params.push(subject);
      }
      if (moduleName) {
        conditions.push('q.module = ?');
        params.push(moduleName);
      }
      if (chapter) {
        conditions.push('q.chapter = ?');
        params.push(chapter);
      }
      if (topic) {
        conditions.push('q.topic = ?');
        params.push(topic);
      }
      if (types.length > 0) {
        conditions.push(`q.type IN (${types.map(() => '?').join(', ')})`);
        params.push(...types);
      }
      if (record.mistakes === true) {
        conditions.push(
          'EXISTS (SELECT 1 FROM practice_v3_review_schedule rs WHERE rs.question_id = q.id)'
        );
      } else if (record.mistakes !== undefined && typeof record.mistakes !== 'boolean') {
        throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'mistakes must be a boolean');
      }
      const studySetId = optionalText(record.studySetId, 'studySetId', 128)?.trim();
      if (studySetId) {
        conditions.push(
          `EXISTS (
             SELECT 1 FROM practice_v3_study_set_members m
             WHERE m.study_set_id = ? AND m.question_id = q.id
           )`
        );
        params.push(studySetId);
      }
      const tagRef = optionalText(record.tag, 'tag', 128)?.trim();
      if (tagRef) {
        const tag = this.resolveTagReference(tagRef);
        if (!tag) return { items: [], total: 0, page, pageSize };
        conditions.push(
          `EXISTS (
             SELECT 1 FROM practice_v3_attempt_tags at
             WHERE at.question_id = q.id AND at.tag_id = ?
           )`
        );
        params.push(tag.id);
      }
      const rows = this.database()
        .prepare(
          `SELECT q.* FROM practice_v3_questions q
           WHERE ${conditions.join(' AND ')}
           ORDER BY q.updated_at DESC, q.id ASC`
        )
        .all(...params) as Row[];
      let questions = rows.map((row) => rowToQuestion(row));
      if (search) {
        questions = questions.filter((question) => {
          const haystack = [
            question.stem,
            question.answer,
            question.analysis,
            question.subject,
            question.module,
            question.chapter,
            question.topic,
            question.options.join(' '),
            question.source
          ]
            .join('\n')
            .toLowerCase();
          return haystack.includes(search);
        });
      }
      const total = questions.length;
      const start = (page - 1) * pageSize;
      const pageQuestions = questions.slice(start, start + pageSize);
      const ids = pageQuestions.map((question) => question.id);
      const schedules = this.readReviewSchedulesForIds(ids);
      const tagsByQuestion = this.readQuestionTagsForIds(ids);
      const items: PracticeV3QuestionListItem[] = pageQuestions.map((question) => ({
        ...question,
        review: schedules.get(question.id) ?? null,
        tags: tagsByQuestion.get(question.id) ?? []
      }));
      return { items, total, page, pageSize };
    });
  }

  getQuestion(questionId: string): PracticeV3Question {
    const id = requireText(questionId, 'questionId', 128);
    return this.runReadSync(() => this.requireQuestionRow(id));
  }

  listQuestionRevisions(questionId: string): PracticeV3QuestionRevision[] {
    const id = requireText(questionId, 'questionId', 128);
    return this.runReadSync(() => {
      this.requireQuestionRow(id);
      return this.readQuestionRevisionsFromDb(id);
    });
  }

  private prepareQuestionInputs(questions: unknown[]): PreparedQuestion[] {
    const prepared: PreparedQuestion[] = [];
    for (let index = 0; index < questions.length; index += 1) {
      const raw = questions[index];
      const mode: 'create' | 'update' = isRecord(raw) && raw.id !== undefined ? 'update' : 'create';
      try {
        const normalized = normalizeQuestionInput(raw, mode);
        prepared.push({
          index,
          mode,
          normalized,
          parseErrorCode: null,
          parseError: null
        });
      } catch (error) {
        prepared.push({
          index,
          mode,
          normalized: null,
          parseErrorCode:
            error instanceof PracticeV3DomainError ? error.code : PracticeV3ErrorCode.INVALID_INPUT,
          parseError: errorMessage(error)
        });
      }
    }
    return prepared;
  }

  private buildQuestionsHashPayload(
    prepared: readonly PreparedQuestion[],
    dryRun: boolean
  ): unknown {
    return {
      dryRun,
      questions: prepared.map((entry) =>
        entry.normalized
          ? { index: entry.index, mode: entry.mode, ...entry.normalized }
          : { index: entry.index, mode: entry.mode, parseError: entry.parseError }
      )
    };
  }

  private readCurrentQuestionsForUpdate(
    prepared: readonly PreparedQuestion[]
  ): Map<string, PracticeV3Question> {
    const ids = new Set<string>();
    for (const entry of prepared) {
      if (entry.normalized?.id) ids.add(entry.normalized.id);
    }
    if (ids.size === 0) return new Map();
    const placeholders = [...ids].map(() => '?').join(', ');
    const rows = this.database()
      .prepare(`SELECT * FROM practice_v3_questions WHERE id IN (${placeholders})`)
      .all(...ids) as Row[];
    const map = new Map<string, PracticeV3Question>();
    for (const row of rows) {
      const question = rowToQuestion(row);
      map.set(question.id, question);
    }
    return map;
  }

  private planQuestionBatch(
    prepared: readonly PreparedQuestion[],
    currentById: Map<string, PracticeV3Question>,
    index: QuestionMatchIndex,
    now: Date,
    dryRun: boolean
  ): {
    plans: PlannedQuestion[];
    errors: PlannedQuestion[];
    summary: PracticeV3SaveQuestionsSummary;
  } {
    const nowIso = now.toISOString();
    const plans: PlannedQuestion[] = [];
    const errors: PlannedQuestion[] = [];
    const plannedIdToIndex = new Map<string, number>();

    const errorPlan = (
      entry: PreparedQuestion,
      code: PracticeV3ErrorCode,
      issues: string[],
      extra?: Partial<PracticeV3SaveQuestionItemResult>
    ): PlannedQuestion => {
      const item: PracticeV3SaveQuestionItemResult = {
        index: entry.index,
        id: entry.normalized?.id ?? null,
        action: 'error',
        revision: null,
        dedupeKey: null,
        duplicateOf: null,
        duplicateOfIndex: null,
        duplicates: [],
        similar: [],
        issues,
        archived: false,
        ...extra
      };
      return { item, write: null, errorCode: code };
    };

    for (const entry of prepared) {
      if (!entry.normalized) {
        const plan = errorPlan(entry, entry.parseErrorCode ?? PracticeV3ErrorCode.INVALID_INPUT, [
          entry.parseError ?? 'invalid question'
        ]);
        plans.push(plan);
        errors.push(plan);
        continue;
      }
      const normalized = entry.normalized;
      const current =
        entry.mode === 'update' && normalized.id ? (currentById.get(normalized.id) ?? null) : null;
      if (entry.mode === 'update') {
        if (!normalized.id || !current) {
          const plan = errorPlan(entry, PracticeV3ErrorCode.NOT_FOUND, [
            `question not found: ${normalized.id ?? ''}`
          ]);
          plans.push(plan);
          errors.push(plan);
          continue;
        }
        if (
          normalized.contentRevision !== undefined &&
          normalized.contentRevision !== current.contentRevision
        ) {
          const plan = errorPlan(
            entry,
            PracticeV3ErrorCode.STALE_CONTENT,
            [
              `stale content revision: expected ${normalized.contentRevision}, current ${current.contentRevision}`
            ],
            { id: current.id }
          );
          plans.push(plan);
          errors.push(plan);
          continue;
        }
      }
      const type = normalized.type ?? current?.type;
      if (!type) {
        const plan = errorPlan(entry, PracticeV3ErrorCode.INVALID_INPUT, ['type is required']);
        plans.push(plan);
        errors.push(plan);
        continue;
      }
      const stem = normalized.stem ?? current?.stem ?? '';
      const options = normalized.options ?? current?.options ?? [];
      const answer = normalized.answer ?? current?.answer ?? '';
      let content: QuestionContent;
      try {
        content = finalizeQuestionContent({ type, stem, options, answer });
      } catch (error) {
        const code =
          error instanceof PracticeV3DomainError ? error.code : PracticeV3ErrorCode.INVALID_INPUT;
        const plan = errorPlan(
          entry,
          code,
          [errorMessage(error)],
          current ? { id: current.id } : undefined
        );
        plans.push(plan);
        errors.push(plan);
        continue;
      }
      let images: string[] = current ? [...current.images] : [];
      if (normalized.images !== undefined) {
        try {
          const canonical: string[] = [];
          for (const ref of normalized.images) {
            const relPath = this.imageStore.inspectManagedImage(ref).relPath;
            if (!canonical.includes(relPath)) canonical.push(relPath);
          }
          images = canonical;
        } catch (error) {
          const code =
            error instanceof PracticeV3DomainError
              ? error.code
              : PracticeV3ErrorCode.UNSAFE_IMAGE_PATH;
          const plan = errorPlan(
            entry,
            code,
            [errorMessage(error)],
            current ? { id: current.id } : undefined
          );
          plans.push(plan);
          errors.push(plan);
          continue;
        }
      }
      const dedupeKey = computeQuestionDedupeKey({
        type: content.type,
        stem: content.stem,
        options: content.options
      });
      const match = index.match({
        type: content.type,
        stem: content.stem,
        options: content.options,
        dedupeKey,
        excludeId: current?.id ?? null
      });
      if (entry.mode === 'create') {
        if (match.duplicates.length > 0) {
          const duplicateOf = match.duplicates[0] ?? null;
          const duplicateOfIndex =
            duplicateOf && plannedIdToIndex.has(duplicateOf)
              ? (plannedIdToIndex.get(duplicateOf) ?? null)
              : null;
          const item: PracticeV3SaveQuestionItemResult = {
            index: entry.index,
            id: dryRun && duplicateOfIndex !== null ? null : duplicateOf,
            action: 'duplicate',
            revision: null,
            dedupeKey,
            duplicateOf: dryRun && duplicateOfIndex !== null ? null : duplicateOf,
            duplicateOfIndex,
            duplicates: [...match.duplicates],
            similar: match.similar,
            issues: [],
            archived: false
          };
          plans.push({ item, write: null, errorCode: null });
          continue;
        }
        const id = newId('q3');
        const status: PracticeV3QuestionStatus =
          normalized.status ?? (content.answer.trim() ? 'reviewed' : 'pending');
        const question: PracticeV3Question = {
          id,
          subject: normalized.subject ?? '',
          type: content.type,
          stem: content.stem,
          options: [...content.options],
          answer: content.answer,
          analysis: normalized.analysis ?? '',
          module: normalized.module ?? '',
          chapter: normalized.chapter ?? '',
          topic: normalized.topic ?? '',
          source: normalized.source ?? '',
          sourceAnchor: normalized.sourceAnchor ?? null,
          images,
          difficulty: normalized.difficulty ?? 0,
          status,
          contentRevision: 1,
          dedupeKey,
          createdAt: nowIso,
          updatedAt: nowIso
        };
        if (status !== 'archived') {
          index.add(questionRowFingerprint(question));
          plannedIdToIndex.set(id, entry.index);
        }
        const item: PracticeV3SaveQuestionItemResult = {
          index: entry.index,
          id: dryRun ? null : id,
          action: 'create',
          revision: 1,
          dedupeKey,
          duplicateOf: null,
          duplicateOfIndex: null,
          duplicates: [],
          similar: match.similar,
          issues: [],
          archived: status === 'archived'
        };
        plans.push({
          item,
          write: { kind: 'create', id, question, reason: normalized.reason || 'created' },
          errorCode: null
        });
        continue;
      }

      // Update path
      if (!current) continue;
      if (match.duplicates.length > 0) {
        const plan = errorPlan(
          entry,
          PracticeV3ErrorCode.CONFLICT,
          [`duplicate question content matches ${match.duplicates.join(', ')}`],
          { id: current.id, dedupeKey, duplicates: match.duplicates, similar: match.similar }
        );
        plans.push(plan);
        errors.push(plan);
        continue;
      }
      const status: PracticeV3QuestionStatus = normalized.status ?? current.status;
      const updated: PracticeV3Question = {
        ...current,
        subject: normalized.subject ?? current.subject,
        type: content.type,
        stem: content.stem,
        options: [...content.options],
        answer: content.answer,
        analysis: normalized.analysis ?? current.analysis,
        module: normalized.module ?? current.module,
        chapter: normalized.chapter ?? current.chapter,
        topic: normalized.topic ?? current.topic,
        source: normalized.source ?? current.source,
        sourceAnchor:
          normalized.sourceAnchor !== undefined ? normalized.sourceAnchor : current.sourceAnchor,
        images,
        difficulty: normalized.difficulty ?? current.difficulty,
        status,
        dedupeKey,
        updatedAt: nowIso
      };
      const changedFields: string[] = [];
      for (const field of QUESTION_EDITABLE_FIELDS) {
        if (!sameJson(current[field], updated[field])) changedFields.push(field);
      }
      if (changedFields.length === 0) {
        const item: PracticeV3SaveQuestionItemResult = {
          index: entry.index,
          id: current.id,
          action: 'unchanged',
          revision: current.contentRevision,
          dedupeKey,
          duplicateOf: null,
          duplicateOfIndex: null,
          duplicates: [],
          similar: match.similar,
          issues: [],
          archived: current.status === 'archived'
        };
        plans.push({ item, write: null, errorCode: null });
        continue;
      }
      updated.contentRevision = current.contentRevision + 1;
      const action =
        updated.status === 'archived' && current.status !== 'archived' ? 'archive' : 'update';
      index.remove(current.id);
      if (updated.status !== 'archived') {
        index.add(questionRowFingerprint(updated));
      }
      const item: PracticeV3SaveQuestionItemResult = {
        index: entry.index,
        id: current.id,
        action,
        revision: updated.contentRevision,
        dedupeKey,
        duplicateOf: null,
        duplicateOfIndex: null,
        duplicates: [],
        similar: match.similar,
        issues: [],
        archived: updated.status === 'archived'
      };
      plans.push({
        item,
        write: {
          kind: 'update',
          id: current.id,
          question: updated,
          changedFields,
          reason: normalized.reason || (action === 'archive' ? 'archive' : 'update')
        },
        errorCode: null
      });
    }

    const summary: PracticeV3SaveQuestionsSummary = {
      total: plans.length,
      created: 0,
      updated: 0,
      archived: 0,
      unchanged: 0,
      duplicates: 0,
      errors: 0,
      similar: 0
    };
    for (const plan of plans) {
      switch (plan.item.action) {
        case 'create':
          summary.created += 1;
          break;
        case 'update':
          summary.updated += 1;
          break;
        case 'archive':
          summary.archived += 1;
          break;
        case 'unchanged':
          summary.unchanged += 1;
          break;
        case 'duplicate':
          summary.duplicates += 1;
          break;
        case 'error':
          summary.errors += 1;
          break;
      }
      if (plan.item.similar.length > 0) summary.similar += 1;
    }
    return { plans, errors, summary };
  }

  private insertQuestionRow(question: PracticeV3Question): void {
    this.database()
      .prepare(
        `INSERT INTO practice_v3_questions (
          id, subject, type, stem, options_json, answer, analysis, module, chapter, topic,
          source, source_anchor_json, images_json, difficulty, status, content_revision,
          dedupe_key, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        question.id,
        question.subject,
        question.type,
        question.stem,
        JSON.stringify(question.options),
        question.answer,
        question.analysis,
        question.module,
        question.chapter,
        question.topic,
        question.source,
        question.sourceAnchor ? JSON.stringify(question.sourceAnchor) : null,
        JSON.stringify(question.images),
        question.difficulty,
        question.status,
        question.contentRevision,
        question.dedupeKey,
        question.createdAt,
        question.updatedAt
      );
  }

  private updateQuestionRow(question: PracticeV3Question): void {
    this.database()
      .prepare(
        `UPDATE practice_v3_questions SET
           subject = ?, type = ?, stem = ?, options_json = ?, answer = ?, analysis = ?,
           module = ?, chapter = ?, topic = ?, source = ?, source_anchor_json = ?,
           images_json = ?, difficulty = ?, status = ?, content_revision = ?,
           dedupe_key = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        question.subject,
        question.type,
        question.stem,
        JSON.stringify(question.options),
        question.answer,
        question.analysis,
        question.module,
        question.chapter,
        question.topic,
        question.source,
        question.sourceAnchor ? JSON.stringify(question.sourceAnchor) : null,
        JSON.stringify(question.images),
        question.difficulty,
        question.status,
        question.contentRevision,
        question.dedupeKey,
        question.updatedAt,
        question.id
      );
  }

  private insertQuestionRevision(
    question: PracticeV3Question,
    changedFields: string[],
    reason: string
  ): void {
    this.database()
      .prepare(
        `INSERT INTO practice_v3_question_revisions
          (id, question_id, revision, snapshot_json, changed_fields_json, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        newId('qrev'),
        question.id,
        question.contentRevision,
        JSON.stringify(question),
        JSON.stringify(changedFields),
        reason,
        question.updatedAt
      );
  }

  private replaySaveQuestions(
    summary: Record<string, unknown>,
    operationId: string
  ): PracticeV3SaveQuestionsResult {
    const rawItems = Array.isArray(summary.items) ? summary.items : [];
    const items: PracticeV3SaveQuestionItemResult[] = rawItems.map((raw, index) => {
      if (Array.isArray(raw)) {
        const entryIndex = typeof raw[0] === 'number' ? raw[0] : index;
        const entryId = typeof raw[1] === 'string' ? raw[1] : null;
        const action = stringOr(raw[2], 'unchanged') as PracticeV3SaveQuestionItemResult['action'];
        return {
          index: entryIndex,
          id: entryId,
          action,
          revision: null,
          dedupeKey: null,
          duplicateOf: action === 'duplicate' ? entryId : null,
          duplicateOfIndex: null,
          duplicates: [],
          similar: [],
          issues: [],
          archived: action === 'archive'
        };
      }
      const entry = isRecord(raw) ? raw : {};
      const action = stringOr(
        entry.action,
        'unchanged'
      ) as PracticeV3SaveQuestionItemResult['action'];
      return {
        index: typeof entry.index === 'number' ? entry.index : index,
        id: stringOrNull(entry.id),
        action,
        revision: typeof entry.revision === 'number' ? entry.revision : null,
        dedupeKey: null,
        duplicateOf: stringOrNull(entry.duplicateOf),
        duplicateOfIndex: null,
        duplicates: [],
        similar: [],
        issues: [],
        archived: entry.archived === true
      };
    });
    const rawSummary = isRecord(summary.summary) ? summary.summary : {};
    const counts = (key: keyof PracticeV3SaveQuestionsSummary): number =>
      typeof rawSummary[key] === 'number' ? Number(rawSummary[key]) : 0;
    return {
      dryRun: false,
      valid: true,
      operationId,
      items,
      summary: {
        total: counts('total'),
        created: counts('created'),
        updated: counts('updated'),
        archived: counts('archived'),
        unchanged: counts('unchanged'),
        duplicates: counts('duplicates'),
        errors: counts('errors'),
        similar: counts('similar')
      },
      replayed: true
    };
  }

  saveQuestions(input: PracticeV3SaveQuestionsInput): PracticeV3SaveQuestionsResult {
    const record = assertRecord(input, 'saveQuestions');
    if (!Array.isArray(record.questions)) {
      throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'questions must be an array');
    }
    if (record.questions.length === 0) {
      throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'questions must not be empty');
    }
    if (record.questions.length > PRACTICE_V3_MAX_QUESTIONS_PER_SAVE) {
      throw practiceV3Error(
        PracticeV3ErrorCode.LIMIT_EXCEEDED,
        `at most ${PRACTICE_V3_MAX_QUESTIONS_PER_SAVE} questions may be saved at once`,
        { max: PRACTICE_V3_MAX_QUESTIONS_PER_SAVE }
      );
    }
    const dryRun = optionalBoolean(record.dryRun, 'dryRun') ?? false;
    const operationId = parseOptionalOperationId(record.operationId);
    const prepared = this.prepareQuestionInputs(record.questions);
    const hashPayload = this.buildQuestionsHashPayload(prepared, dryRun);
    const requestHash = computeReceiptRequestHash({
      kind: 'save_questions',
      targetId: null,
      expectedVersion: null,
      payload: hashPayload
    });

    if (dryRun) {
      return this.runReadSync(() => {
        const now = this.now();
        const currentById = this.readCurrentQuestionsForUpdate(prepared);
        const index = QuestionMatchIndex.load(this.database());
        const planned = this.planQuestionBatch(prepared, currentById, index, now, true);
        return {
          dryRun: true,
          valid: planned.errors.length === 0,
          operationId,
          items: planned.plans.map((plan) => plan.item),
          summary: planned.summary,
          replayed: false
        };
      });
    }

    return this.runWriteSync(() => {
      const db = this.database();
      if (operationId) {
        const lookup = checkOperationReceipt(db, 'save_questions', operationId, requestHash);
        if (lookup.hit && lookup.summary) {
          return this.replaySaveQuestions(lookup.summary, operationId);
        }
      }
      const now = this.now();
      const currentById = this.readCurrentQuestionsForUpdate(prepared);
      const index = QuestionMatchIndex.load(db);
      const planned = this.planQuestionBatch(prepared, currentById, index, now, false);
      if (planned.errors.length > 0) {
        const first = planned.errors[0];
        const code = first?.errorCode ?? PracticeV3ErrorCode.INVALID_INPUT;
        const message = first?.item.issues[0] ?? 'question batch validation failed';
        throw new PracticeV3DomainError(code, message, {
          items: planned.plans.map((plan) => plan.item),
          summary: planned.summary
        });
      }
      for (const plan of planned.plans) {
        if (!plan.write) continue;
        if (plan.write.kind === 'create') {
          this.insertQuestionRow(plan.write.question);
          this.insertQuestionRevision(plan.write.question, ['created'], plan.write.reason);
        } else {
          this.updateQuestionRow(plan.write.question);
          this.insertQuestionRevision(
            plan.write.question,
            plan.write.changedFields,
            plan.write.reason
          );
        }
      }
      if (operationId) {
        // Compact triples keep a 200-question batch receipt well below the
        // lightweight summary budget (business IDs + counts only).
        const receiptItems = planned.plans.map((plan) => [
          plan.item.index,
          plan.item.id,
          plan.item.action
        ]);
        saveOperationReceipt(db, {
          kind: 'save_questions',
          operationId,
          requestHash,
          summary: { items: receiptItems, summary: planned.summary },
          now
        });
      }
      return {
        dryRun: false,
        valid: true,
        operationId,
        items: planned.plans.map((plan) => plan.item),
        summary: planned.summary,
        replayed: false
      };
    });
  }

  archiveQuestion(
    questionId: string,
    options: { expectedRevision?: number; reason?: string } = {}
  ): PracticeV3Question {
    const id = requireText(questionId, 'questionId', 128);
    const expectedRevision =
      options.expectedRevision !== undefined
        ? requireInteger(options.expectedRevision, 'expectedRevision', 1, 1_000_000_000)
        : undefined;
    const reason = optionalText(options.reason, 'reason', 500) ?? 'archive';
    const input: PracticeV3QuestionInput = {
      id,
      status: 'archived',
      contentRevision: expectedRevision,
      reason
    };
    this.saveQuestions({ questions: [input] });
    return this.getQuestion(id);
  }

  // ---------------------------------------------------------------------------
  // Issue context assembly shared by issues / question context / blackboard
  // ---------------------------------------------------------------------------

  private readIssueById(issueId: string): PracticeV3Issue | null {
    const row = this.database()
      .prepare('SELECT * FROM practice_v3_issues WHERE id = ?')
      .get(issueId) as Row | undefined;
    return row ? rowToIssue(row) : null;
  }

  private readPapersByIds(ids: readonly string[]): Map<string, PracticeV3Paper> {
    const map = new Map<string, PracticeV3Paper>();
    if (ids.length === 0) return map;
    const placeholders = ids.map(() => '?').join(', ');
    const rows = this.database()
      .prepare(`SELECT * FROM practice_v3_papers WHERE id IN (${placeholders})`)
      .all(...ids) as Row[];
    for (const row of rows) {
      const paper = rowToPaper(row);
      map.set(paper.id, paper);
    }
    return map;
  }

  private readQuestionsByIds(ids: readonly string[]): Map<string, PracticeV3Question> {
    const map = new Map<string, PracticeV3Question>();
    if (ids.length === 0) return map;
    const placeholders = ids.map(() => '?').join(', ');
    const rows = this.database()
      .prepare(`SELECT * FROM practice_v3_questions WHERE id IN (${placeholders})`)
      .all(...ids) as Row[];
    for (const row of rows) {
      const question = rowToQuestion(row);
      map.set(question.id, question);
    }
    return map;
  }

  private readRepliesByIssue(issueIds: readonly string[]): Map<string, PracticeV3IssueReply[]> {
    const map = new Map<string, PracticeV3IssueReply[]>();
    if (issueIds.length === 0) return map;
    const placeholders = issueIds.map(() => '?').join(', ');
    const rows = this.database()
      .prepare(
        `SELECT * FROM practice_v3_issue_replies
         WHERE issue_id IN (${placeholders})
         ORDER BY created_at ASC, rowid ASC`
      )
      .all(...issueIds) as Row[];
    for (const row of rows) {
      const reply = rowToIssueReply(row);
      const list = map.get(reply.issueId) ?? [];
      list.push(reply);
      map.set(reply.issueId, list);
    }
    return map;
  }

  private assembleIssueContexts(issues: readonly PracticeV3Issue[]): PracticeV3IssueWithContext[] {
    if (issues.length === 0) return [];
    const db = this.database();
    const questionIds = [...new Set(issues.map((issue) => issue.questionId))];
    const paperIds = [
      ...new Set(issues.map((issue) => issue.paperId).filter((id): id is string => Boolean(id)))
    ];
    const questions = this.readQuestionsByIds(questionIds);
    const papers = this.readPapersByIds(paperIds);
    const itemsByPair = new Map<string, PaperItemRow>();
    if (paperIds.length > 0) {
      const placeholders = paperIds.map(() => '?').join(', ');
      const rows = db
        .prepare(`SELECT * FROM practice_v3_paper_items WHERE paper_id IN (${placeholders})`)
        .all(...paperIds) as Row[];
      for (const row of rows) {
        const item = this.mapPaperItemRow(row);
        itemsByPair.set(`${item.paperId}\u241f${item.questionId}`, item);
      }
    }
    const relations = {
      tags: this.readTagsByPaperQuestion(paperIds),
      notes: this.readNotesByPaperQuestion(paperIds),
      corrections: this.readCorrectionsByPaperQuestion(paperIds)
    };
    const replies = this.readRepliesByIssue(issues.map((issue) => issue.id));
    return issues.map((issue) => {
      const paper = issue.paperId ? (papers.get(issue.paperId) ?? null) : null;
      const includeAnswers = issue.paperId === null ? true : paper?.judged === true;
      const liveQuestion = questions.get(issue.questionId) ?? null;
      const item = issue.paperId
        ? (itemsByPair.get(`${issue.paperId}\u241f${issue.questionId}`) ?? null)
        : null;
      return {
        ...issue,
        studyContext: {
          question: liveQuestion ? projectQuestion(liveQuestion, includeAnswers) : null,
          paper,
          attempt:
            item && paper ? this.buildAttemptContext(item, paper, relations, paper.judged) : null,
          replies: replies.get(issue.id) ?? []
        }
      };
    });
  }

  getQuestionContext(input: PracticeV3QuestionContextInput): PracticeV3QuestionContextResult {
    const record = assertRecord(input, 'questionContext');
    if (!Array.isArray(record.questionIds)) {
      throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'questionIds must be an array');
    }
    if (record.questionIds.length > PRACTICE_V3_MAX_CONTEXT_QUESTIONS) {
      throw practiceV3Error(
        PracticeV3ErrorCode.LIMIT_EXCEEDED,
        `at most ${PRACTICE_V3_MAX_CONTEXT_QUESTIONS} questionIds may be requested`,
        { max: PRACTICE_V3_MAX_CONTEXT_QUESTIONS }
      );
    }
    const uniqueIds: string[] = [];
    for (const raw of record.questionIds) {
      if (typeof raw !== 'string' && typeof raw !== 'number') {
        throw practiceV3Error(
          PracticeV3ErrorCode.INVALID_INPUT,
          'questionIds must contain strings or numbers'
        );
      }
      const id = String(raw).trim();
      if (!id) {
        throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'questionIds must not be empty');
      }
      if (!uniqueIds.includes(id)) uniqueIds.push(id);
    }
    const attemptLimit = optionalInteger(record.attemptLimit, 'attemptLimit', 1, 20) ?? 5;
    if (uniqueIds.length === 0) return { items: [] };
    return this.runReadSync(() => {
      const db = this.database();
      const questions = this.readQuestionsByIds(uniqueIds);
      const missing = uniqueIds.filter((id) => !questions.has(id));
      if (missing.length > 0) {
        throw practiceV3Error(PracticeV3ErrorCode.NOT_FOUND, 'question not found', { missing });
      }
      const schedules = this.readReviewSchedulesForIds(uniqueIds);
      const placeholders = uniqueIds.map(() => '?').join(', ');
      const itemRows = db
        .prepare(
          `SELECT pi.*, p.title AS paper_title, p.mode AS paper_mode,
                  p.finished_at AS paper_finished_at, p.created_at AS paper_created_at
           FROM practice_v3_paper_items pi
           JOIN practice_v3_papers p ON p.id = pi.paper_id
           WHERE p.judged = 1 AND pi.question_id IN (${placeholders})
           ORDER BY p.finished_at DESC, p.created_at DESC, p.id DESC, pi.position ASC`
        )
        .all(...uniqueIds) as Row[];
      const byQuestion = new Map<string, PaperItemWithPaper[]>();
      for (const row of itemRows) {
        const item: PaperItemWithPaper = {
          ...this.mapPaperItemRow(row),
          paperTitle: stringOr(row.paper_title),
          paperMode: toPaperMode(row.paper_mode),
          paperFinishedAt: stringOrNull(row.paper_finished_at)
        };
        const list = byQuestion.get(item.questionId) ?? [];
        if (list.length < attemptLimit) list.push(item);
        byQuestion.set(item.questionId, list);
      }
      const selectedPapers = [
        ...new Set([...byQuestion.values()].flat().map((item) => item.paperId))
      ];
      const papers = this.readPapersByIds(selectedPapers);
      const relations = {
        tags: this.readTagsByPaperQuestion(selectedPapers),
        notes: this.readNotesByPaperQuestion(selectedPapers),
        corrections: this.readCorrectionsByPaperQuestion(selectedPapers)
      };
      const issueRows = db
        .prepare(
          `SELECT * FROM practice_v3_issues
           WHERE question_id IN (${placeholders})
           ORDER BY created_at DESC, id DESC`
        )
        .all(...uniqueIds) as Row[];
      const issueContexts = this.assembleIssueContexts(issueRows.map(rowToIssue));
      const issuesByQuestion = new Map<string, PracticeV3IssueWithContext[]>();
      for (const issue of issueContexts) {
        const list = issuesByQuestion.get(issue.questionId) ?? [];
        list.push(issue);
        issuesByQuestion.set(issue.questionId, list);
      }
      const items: PracticeV3QuestionContextItem[] = uniqueIds.map((id) => {
        const question = questions.get(id) as PracticeV3Question;
        const attempts: PracticeV3AttemptContext[] = [];
        for (const itemWithPaper of byQuestion.get(id) ?? []) {
          const paper = papers.get(itemWithPaper.paperId);
          if (!paper) continue;
          attempts.push(this.buildAttemptContext(itemWithPaper, paper, relations, true));
        }
        return {
          question,
          review: schedules.get(id) ?? null,
          attempts,
          issues: issuesByQuestion.get(id) ?? []
        };
      });
      return { items };
    });
  }

  // ---------------------------------------------------------------------------
  // Papers: creation, detail, draft and submit
  // ---------------------------------------------------------------------------

  private selectPaperQuestions(input: {
    source: PracticeV3PaperSource;
    subject: string;
    module: string;
    chapter: string;
    topic: string;
    types: PracticeV3QuestionType[];
    studySetId: string | null;
    blackboardBatchId: string | null;
    questionIds: string[] | null;
    shuffle: boolean;
    count: number | null;
    budgetSeconds: number | null;
    now: Date;
  }): PracticeV3Question[] {
    const db = this.database();
    const nowIso = input.now.toISOString();
    let candidates: PracticeV3Question[] = [];
    if (input.source === 'custom') {
      const ids = input.questionIds ?? [];
      if (ids.length === 0) {
        throw practiceV3Error(
          PracticeV3ErrorCode.INVALID_INPUT,
          'questionIds is required for custom papers'
        );
      }
      const uniqueIds: string[] = [];
      for (const id of ids) {
        if (!uniqueIds.includes(id)) uniqueIds.push(id);
      }
      const questions = this.readQuestionsByIds(uniqueIds);
      const missing = uniqueIds.filter((id) => !questions.has(id));
      if (missing.length > 0) {
        throw practiceV3Error(PracticeV3ErrorCode.NOT_FOUND, 'question not found', { missing });
      }
      candidates = uniqueIds
        .map((id) => questions.get(id) as PracticeV3Question)
        .filter((question) => question.status !== 'archived');
    } else if (input.source === 'study_set') {
      if (!input.studySetId) {
        throw practiceV3Error(
          PracticeV3ErrorCode.INVALID_INPUT,
          'studySetId is required for study_set papers'
        );
      }
      const studySet = db
        .prepare('SELECT id FROM practice_v3_study_sets WHERE id = ?')
        .get(input.studySetId) as Row | undefined;
      if (!studySet) {
        throw practiceV3Error(PracticeV3ErrorCode.NOT_FOUND, 'study set not found', {
          studySetId: input.studySetId
        });
      }
      const rows = db
        .prepare(
          `SELECT q.* FROM practice_v3_study_set_members m
           JOIN practice_v3_questions q ON q.id = m.question_id
           WHERE m.study_set_id = ? AND q.status != 'archived'
           ORDER BY m.position ASC, m.question_id ASC`
        )
        .all(input.studySetId) as Row[];
      candidates = rows.map((row) => rowToQuestion(row));
    } else if (input.source === 'blackboard_batch') {
      if (!input.blackboardBatchId) {
        throw practiceV3Error(
          PracticeV3ErrorCode.INVALID_INPUT,
          'blackboardBatchId is required for blackboard_batch papers'
        );
      }
      const batch = db
        .prepare('SELECT id FROM practice_v3_blackboard_batches WHERE id = ?')
        .get(input.blackboardBatchId) as Row | undefined;
      if (!batch) {
        throw practiceV3Error(PracticeV3ErrorCode.NOT_FOUND, 'blackboard batch not found', {
          blackboardBatchId: input.blackboardBatchId
        });
      }
      const rows = db
        .prepare(
          `SELECT q.* FROM practice_v3_blackboard_cards c
           JOIN practice_v3_questions q ON q.id = c.question_id
           WHERE c.batch_id = ? AND q.status != 'archived'
           ORDER BY c.position ASC, c.created_at ASC, c.id ASC`
        )
        .all(input.blackboardBatchId) as Row[];
      candidates = rows.map((row) => rowToQuestion(row));
    } else if (input.source === 'due') {
      const rows = db
        .prepare(
          `SELECT q.* FROM practice_v3_review_schedule rs
           JOIN practice_v3_questions q ON q.id = rs.question_id
           WHERE q.status != 'archived' AND rs.due_at <= ?
           ORDER BY rs.due_at ASC, q.id ASC`
        )
        .all(nowIso) as Row[];
      candidates = rows.map((row) => rowToQuestion(row));
    } else if (input.source === 'scheduled') {
      const rows = db
        .prepare(
          `SELECT q.* FROM practice_v3_review_schedule rs
           JOIN practice_v3_questions q ON q.id = rs.question_id
           WHERE q.status != 'archived' AND rs.due_at > ?
           ORDER BY rs.due_at ASC, q.id ASC`
        )
        .all(nowIso) as Row[];
      candidates = rows.map((row) => rowToQuestion(row));
    } else if (input.source === 'fresh') {
      const rows = db
        .prepare(
          `SELECT q.* FROM practice_v3_questions q
           WHERE q.status != 'archived'
             AND NOT EXISTS (
               SELECT 1 FROM practice_v3_review_schedule rs WHERE rs.question_id = q.id
             )
             AND NOT EXISTS (
               SELECT 1 FROM practice_v3_paper_items pi
               JOIN practice_v3_papers p ON p.id = pi.paper_id
               WHERE pi.question_id = q.id AND p.judged = 1
             )
           ORDER BY q.created_at ASC, q.id ASC`
        )
        .all() as Row[];
      candidates = rows.map((row) => rowToQuestion(row));
    } else if (input.source === 'mastered') {
      const rows = db
        .prepare(
          `SELECT q.* FROM practice_v3_questions q
           WHERE q.status != 'archived'
             AND NOT EXISTS (
               SELECT 1 FROM practice_v3_review_schedule rs WHERE rs.question_id = q.id
             )
             AND (
               SELECT pi.effective_verdict
               FROM practice_v3_paper_items pi
               JOIN practice_v3_papers p ON p.id = pi.paper_id
               WHERE pi.question_id = q.id AND p.judged = 1
               ORDER BY p.finished_at DESC, p.created_at DESC, p.id DESC, pi.position ASC
               LIMIT 1
             ) = 'correct'
           ORDER BY q.updated_at DESC, q.id ASC`
        )
        .all() as Row[];
      candidates = rows.map((row) => rowToQuestion(row));
    } else {
      const rows = db
        .prepare(
          `SELECT q.* FROM practice_v3_questions q
           WHERE q.status != 'archived'
           ORDER BY q.created_at ASC, q.id ASC`
        )
        .all() as Row[];
      candidates = rows.map((row) => rowToQuestion(row));
    }

    candidates = candidates.filter((question) => {
      if (input.subject && question.subject !== input.subject) return false;
      if (input.module && question.module !== input.module) return false;
      if (input.chapter && question.chapter !== input.chapter) return false;
      if (input.topic && question.topic !== input.topic) return false;
      if (input.types.length > 0 && !input.types.includes(question.type)) return false;
      return true;
    });
    if (candidates.length === 0) {
      throw practiceV3Error(
        PracticeV3ErrorCode.INVALID_INPUT,
        'no questions matched the paper criteria',
        { source: input.source }
      );
    }
    const cap = Math.min(input.count ?? PRACTICE_V3_MAX_PAPER_ITEMS, PRACTICE_V3_MAX_PAPER_ITEMS);
    const selected: PracticeV3Question[] = [];
    let estimatedSeconds = 0;
    for (const question of candidates) {
      if (selected.length >= cap) break;
      const estimate = PRACTICE_V3_TIME_ESTIMATE_SECONDS[question.type] ?? 60;
      if (
        input.budgetSeconds !== null &&
        selected.length > 0 &&
        estimatedSeconds + estimate > input.budgetSeconds
      ) {
        break;
      }
      selected.push(question);
      estimatedSeconds += estimate;
    }
    if (input.shuffle && input.source !== 'due' && selected.length > 1) {
      for (let index = selected.length - 1; index > 0; index -= 1) {
        const swapIndex = Math.floor(Math.random() * (index + 1));
        const left = selected[index];
        const right = selected[swapIndex];
        if (left && right) {
          selected[index] = right;
          selected[swapIndex] = left;
        }
      }
    }
    return selected;
  }

  createPaper(input: PracticeV3CreatePaperInput): PracticeV3PaperDetail {
    const record = assertRecord(input, 'paper');
    const source = record.source;
    if (
      typeof source !== 'string' ||
      !PRACTICE_V3_PAPER_SOURCES.includes(source as PracticeV3PaperSource)
    ) {
      throw practiceV3Error(
        PracticeV3ErrorCode.INVALID_INPUT,
        'source must be due, scheduled, fresh, mastered, all, blackboard_batch, study_set or custom'
      );
    }
    const typedSource = source as PracticeV3PaperSource;
    const operationId = parseOptionalOperationId(record.operationId);
    const count = optionalInteger(record.count, 'count', 1, PRACTICE_V3_MAX_PAPER_ITEMS);
    const budgetSeconds = optionalInteger(record.budgetSeconds, 'budgetSeconds', 1, 86_400);
    const subject = (optionalText(record.subject, 'subject', 120) ?? '').trim() || undefined;
    const moduleName = (optionalText(record.module, 'module', 200) ?? '').trim() || undefined;
    const chapter = (optionalText(record.chapter, 'chapter', 200) ?? '').trim() || undefined;
    const topic = (optionalText(record.topic, 'topic', 200) ?? '').trim() || undefined;
    const rawTypes = record.types;
    const types: PracticeV3QuestionType[] = [];
    if (rawTypes !== undefined) {
      if (!Array.isArray(rawTypes)) {
        throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'types must be an array');
      }
      for (const entry of rawTypes) {
        if (
          typeof entry !== 'string' ||
          !PRACTICE_V3_QUESTION_TYPES.includes(entry as PracticeV3QuestionType)
        ) {
          throw practiceV3Error(
            PracticeV3ErrorCode.INVALID_INPUT,
            'types must contain single, multi, fill or essay'
          );
        }
        if (!types.includes(entry as PracticeV3QuestionType)) {
          types.push(entry as PracticeV3QuestionType);
        }
      }
    }
    const studySetId = (optionalText(record.studySetId, 'studySetId', 128) ?? '').trim() || null;
    const rawBatchId =
      record.blackboardBatchId !== undefined ? record.blackboardBatchId : record.batchId;
    const blackboardBatchId =
      (optionalText(rawBatchId, 'blackboardBatchId', 128) ?? '').trim() || null;
    let questionIds: string[] | null = null;
    if (record.questionIds !== undefined) {
      questionIds = normalizeStringList(record.questionIds, 'questionIds', {
        maxItems: PRACTICE_V3_MAX_PAPER_ITEMS,
        maxLength: 128
      });
    }
    const shuffle = optionalBoolean(record.shuffle, 'shuffle') ?? false;
    const title = optionalText(record.title, 'title', 200);
    const sourceFilter: PracticeV3SourceFilter = { source: typedSource };
    if (count !== undefined) sourceFilter.count = count;
    if (budgetSeconds !== undefined) sourceFilter.budgetSeconds = budgetSeconds;
    if (subject) sourceFilter.subject = subject;
    if (moduleName) sourceFilter.module = moduleName;
    if (chapter) sourceFilter.chapter = chapter;
    if (topic) sourceFilter.topic = topic;
    if (types.length > 0) sourceFilter.types = types;
    if (studySetId) sourceFilter.studySetId = studySetId;
    if (typedSource === 'blackboard_batch' && blackboardBatchId) {
      sourceFilter.blackboardBatchId = blackboardBatchId;
    }
    if (questionIds) sourceFilter.questionIds = questionIds;
    if (shuffle) sourceFilter.shuffle = true;
    if (title) sourceFilter.title = title;

    const requestHash = computeReceiptRequestHash({
      kind: 'create_paper',
      targetId: null,
      expectedVersion: null,
      payload: { sourceFilter }
    });
    return this.runWriteSync(() => {
      const db = this.database();
      if (operationId) {
        const lookup = checkOperationReceipt(db, 'create_paper', operationId, requestHash);
        if (lookup.hit) {
          const paperId = typeof lookup.summary?.paperId === 'string' ? lookup.summary.paperId : '';
          if (paperId) {
            return {
              ...this.readPaperDetailInternal(paperId, false),
              replayed: true
            };
          }
        }
      }
      const now = this.now();
      const nowIso = now.toISOString();
      const selected = this.selectPaperQuestions({
        source: typedSource,
        subject: subject ?? '',
        module: moduleName ?? '',
        chapter: chapter ?? '',
        topic: topic ?? '',
        types,
        studySetId: typedSource === 'study_set' ? studySetId : null,
        blackboardBatchId: typedSource === 'blackboard_batch' ? blackboardBatchId : null,
        questionIds: typedSource === 'custom' ? questionIds : null,
        shuffle,
        count: count ?? null,
        budgetSeconds: budgetSeconds ?? null,
        now
      });
      const paperId = newId('paper');
      const mode: PracticeV3PaperMode =
        typedSource === 'blackboard_batch'
          ? 'blackboard_batch'
          : typedSource === 'study_set'
            ? 'study_set'
            : 'practice';
      const paperTitle = title?.trim() || fallbackTitleForSource(typedSource, now);
      db.prepare(
        `INSERT INTO practice_v3_papers
          (id, title, mode, source_filter_json, blackboard_batch_id, judged, draft_version,
           score, total_score, started_at, finished_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, ?, NULL, ?, ?)`
      ).run(
        paperId,
        paperTitle,
        mode,
        JSON.stringify(sourceFilter),
        mode === 'blackboard_batch' ? blackboardBatchId : null,
        nowIso,
        nowIso,
        nowIso
      );
      const insertItem = db.prepare(
        `INSERT INTO practice_v3_paper_items
          (id, paper_id, question_id, position, snapshot_json, user_answer,
           excluded_options_json, answer_images_json, auto_verdict, effective_verdict,
           grading_comment, active_seconds, timing_coverage, updated_at)
         VALUES (?, ?, ?, ?, ?, '', '[]', '[]', NULL, NULL, '', 0, 'full', ?)`
      );
      selected.forEach((question, position) => {
        insertItem.run(
          newId('pitem'),
          paperId,
          question.id,
          position,
          JSON.stringify(question),
          nowIso
        );
      });
      if (operationId) {
        saveOperationReceipt(db, {
          kind: 'create_paper',
          operationId,
          requestHash,
          summary: { paperId, itemCount: selected.length, mode, source: typedSource },
          now
        });
      }
      return this.readPaperDetailInternal(paperId, false);
    });
  }

  getPaper(paperId: string, options?: PracticeV3GetPaperOptions): PracticeV3PaperDetail {
    const id = requireText(paperId, 'paperId', 128);
    return this.runReadSync(() => {
      const paper = this.requirePaperRow(id);
      let includeAnswers = paper.judged;
      if (options !== undefined) {
        const record = assertRecord(options, 'options');
        if (hasOwn(record, 'includeAnswers') && record.includeAnswers !== undefined) {
          const requested = requireBoolean(record.includeAnswers, 'includeAnswers');
          if (requested && !paper.judged) {
            throw practiceV3Error(
              PracticeV3ErrorCode.PAPER_NOT_JUDGED,
              'paper has not been judged yet',
              { paperId: id, judged: false }
            );
          }
          includeAnswers = requested;
        }
      }
      return this.readPaperDetailInternal(id, includeAnswers);
    });
  }

  private upsertDraftNoteByKind(
    paperId: string,
    questionId: string,
    kind: 'note' | 'summary',
    value: unknown,
    notes: PracticeV3AttemptNoteRow[],
    nowIso: string
  ): void {
    if (typeof value !== 'string') {
      throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, `${kind} must be a string`);
    }
    if (value.length > 50_000) {
      throw practiceV3Error(PracticeV3ErrorCode.LIMIT_EXCEEDED, `${kind} is too long`, {
        maxLength: 50_000
      });
    }
    const existing = [...notes]
      .reverse()
      .find((note) => note.kind === kind && note.actor === 'user');
    if (!existing) {
      if (!value.trim()) return;
      const created: PracticeV3AttemptNoteRow = {
        id: newId('note'),
        paperId,
        questionId,
        kind,
        quoteText: '',
        body: value,
        issueId: null,
        actor: 'user',
        archived: false,
        toIssue: false,
        createdAt: nowIso,
        updatedAt: nowIso
      };
      this.database()
        .prepare(
          `INSERT INTO practice_v3_attempt_notes
            (id, paper_id, question_id, kind, quote_text, body, issue_id, actor,
             archived, to_issue, created_at, updated_at)
           VALUES (?, ?, ?, ?, '', ?, NULL, 'user', 0, 0, ?, ?)`
        )
        .run(created.id, paperId, questionId, kind, value, nowIso, nowIso);
      notes.push(created);
      return;
    }
    const archived = value.trim() === '';
    this.database()
      .prepare(
        `UPDATE practice_v3_attempt_notes
         SET body = ?, archived = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(value, archived ? 1 : 0, nowIso, existing.id);
    existing.body = value;
    existing.archived = archived;
    existing.updatedAt = nowIso;
  }

  private parseNoteKind(value: unknown): PracticeV3NoteKind {
    if (value === 'note' || value === 'summary' || value === 'selection') return value;
    throw practiceV3Error(
      PracticeV3ErrorCode.INVALID_INPUT,
      'note kind must be note, summary or selection'
    );
  }

  saveDraft(paperId: string, input: PracticeV3SaveDraftInput): PracticeV3DraftSaveResult {
    const id = requireText(paperId, 'paperId', 128);
    const record = assertRecord(input, 'draft');
    if (!Array.isArray(record.items)) {
      throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'items must be an array');
    }
    const rawItems = record.items;
    if (record.items.length > PRACTICE_V3_MAX_PAPER_ITEMS) {
      throw practiceV3Error(
        PracticeV3ErrorCode.LIMIT_EXCEEDED,
        `at most ${PRACTICE_V3_MAX_PAPER_ITEMS} draft items may be saved`,
        { max: PRACTICE_V3_MAX_PAPER_ITEMS }
      );
    }
    const expectedDraftVersion =
      record.expectedDraftVersion !== undefined
        ? requireInteger(record.expectedDraftVersion, 'expectedDraftVersion', 0, 1_000_000_000)
        : undefined;
    return this.runWriteSync(() => {
      const db = this.database();
      const paper = this.requirePaperRow(id);
      if (paper.judged) {
        throw practiceV3Error(
          PracticeV3ErrorCode.PAPER_ALREADY_JUDGED,
          'paper has already been judged; drafts are read-only',
          { paperId: id }
        );
      }
      if (expectedDraftVersion !== undefined && expectedDraftVersion !== paper.draftVersion) {
        throw practiceV3Error(
          PracticeV3ErrorCode.DRAFT_VERSION_CONFLICT,
          'draft version conflict',
          { paperId: id, expected: expectedDraftVersion, current: paper.draftVersion }
        );
      }
      const now = this.now();
      const nowIso = now.toISOString();
      const existingItems = new Map(
        this.readPaperItemRows(id).map((item) => [item.questionId, item])
      );
      const notesByPair = this.readNotesByPaperQuestion([id], true);
      const seenQuestionIds = new Set<string>();

      for (const rawItem of rawItems) {
        const item = assertRecord(rawItem, 'draft item');
        const questionId = requireText(item.questionId, 'questionId', 128);
        if (seenQuestionIds.has(questionId)) {
          throw practiceV3Error(
            PracticeV3ErrorCode.INVALID_INPUT,
            `duplicate draft item for question ${questionId}`
          );
        }
        seenQuestionIds.add(questionId);
        const existing = existingItems.get(questionId);
        if (!existing) {
          throw practiceV3Error(
            PracticeV3ErrorCode.NOT_FOUND,
            'question is not part of this paper',
            {
              paperId: id,
              questionId
            }
          );
        }
        const snapshot = parseSnapshotQuestion(existing.snapshotJson, questionId);
        let nextUserAnswer = existing.userAnswer;
        if (hasOwn(item, 'userAnswer') && item.userAnswer !== undefined) {
          nextUserAnswer = normalizeUserAnswerForQuestionType(
            item.userAnswer,
            snapshot.type,
            snapshot.options.length
          );
        }
        let nextExcluded = existing.excludedOptions;
        if (hasOwn(item, 'excludedOptions') && item.excludedOptions !== undefined) {
          nextExcluded = normalizeExcludedOptions(item.excludedOptions, snapshot.options.length);
        }
        let nextAnswerImages = existing.answerImages;
        if (hasOwn(item, 'answerImages') && item.answerImages !== undefined) {
          if (!Array.isArray(item.answerImages)) {
            throw practiceV3Error(
              PracticeV3ErrorCode.INVALID_INPUT,
              'answerImages must be an array of managed image references'
            );
          }
          if (item.answerImages.length > PRACTICE_V3_MAX_ANSWER_IMAGES) {
            throw practiceV3Error(
              PracticeV3ErrorCode.LIMIT_EXCEEDED,
              `at most ${PRACTICE_V3_MAX_ANSWER_IMAGES} answer images are allowed`,
              { max: PRACTICE_V3_MAX_ANSWER_IMAGES }
            );
          }
          if (
            item.answerImages.length > 0 &&
            (snapshot.type === 'single' || snapshot.type === 'multi')
          ) {
            throw practiceV3Error(
              PracticeV3ErrorCode.INVALID_INPUT,
              'answer images are only allowed for fill/essay questions'
            );
          }
          const canonical: string[] = [];
          for (const rawRef of item.answerImages) {
            if (typeof rawRef !== 'string') {
              throw practiceV3Error(
                PracticeV3ErrorCode.UNSAFE_IMAGE_PATH,
                'answerImages must contain managed image IDs or relative paths'
              );
            }
            try {
              const asset = this.imageStore.inspectManagedImage(rawRef);
              if (!canonical.includes(asset.relPath)) canonical.push(asset.relPath);
            } catch (error) {
              if (
                !(error instanceof PracticeV3DomainError) ||
                error.code !== PracticeV3ErrorCode.IMAGE_NOT_FOUND ||
                !existing.answerImages.includes(rawRef)
              )
                throw error;
              if (!canonical.includes(rawRef)) canonical.push(rawRef);
            }
          }
          nextAnswerImages = canonical;
        }
        let nextActiveSeconds = existing.activeSeconds;
        if (hasOwn(item, 'activeSeconds') && item.activeSeconds !== undefined) {
          nextActiveSeconds =
            item.activeSeconds === null
              ? 0
              : (optionalFiniteNumber(item.activeSeconds, 'activeSeconds', 0, 86_400) ?? 0);
          nextActiveSeconds = roundTo(nextActiveSeconds, 3);
        }
        let nextCoverage = existing.timingCoverage;
        if (hasOwn(item, 'timingCoverage') && item.timingCoverage !== undefined) {
          if (item.timingCoverage !== 'full' && item.timingCoverage !== 'partial') {
            throw practiceV3Error(
              PracticeV3ErrorCode.INVALID_INPUT,
              'timingCoverage must be full or partial'
            );
          }
          nextCoverage = item.timingCoverage;
        }

        let tagsChanged = false;
        if (hasOwn(item, 'tagIds') && item.tagIds !== undefined) {
          const refs = normalizeStringList(item.tagIds, 'tagIds', {
            maxItems: 30,
            maxLength: 128
          });
          const resolved: PracticeV3Tag[] = [];
          for (const ref of refs) {
            const tag = this.resolveTagReference(ref);
            if (!tag) {
              throw practiceV3Error(PracticeV3ErrorCode.NOT_FOUND, 'tag not found', { tag: ref });
            }
            if (tag.archived) continue;
            if (!resolved.some((entry) => entry.id === tag.id)) resolved.push(tag);
          }
          db.prepare(
            'DELETE FROM practice_v3_attempt_tags WHERE paper_id = ? AND question_id = ?'
          ).run(id, questionId);
          const insertTag = db.prepare(
            `INSERT INTO practice_v3_attempt_tags (paper_id, question_id, tag_id, source, created_at)
             VALUES (?, ?, ?, 'user', ?)`
          );
          for (const tag of resolved) insertTag.run(id, questionId, tag.id, nowIso);
          tagsChanged = resolved.length > 0;
        }

        const key = `${id}\u241f${questionId}`;
        let pairNotes = notesByPair.get(key);
        if (!pairNotes) {
          pairNotes = [];
          notesByPair.set(key, pairNotes);
        }
        if (hasOwn(item, 'note') && item.note !== undefined) {
          this.upsertDraftNoteByKind(id, questionId, 'note', item.note, pairNotes, nowIso);
        }
        if (hasOwn(item, 'summaryNote') && item.summaryNote !== undefined) {
          this.upsertDraftNoteByKind(
            id,
            questionId,
            'summary',
            item.summaryNote,
            pairNotes,
            nowIso
          );
        }
        if (hasOwn(item, 'notes') && item.notes !== undefined) {
          if (!Array.isArray(item.notes)) {
            throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'notes must be an array');
          }
          if (item.notes.length > 100) {
            throw practiceV3Error(
              PracticeV3ErrorCode.LIMIT_EXCEEDED,
              'at most 100 notes may be saved per item'
            );
          }
          for (const rawNote of item.notes) {
            const note = assertRecord(rawNote, 'note');
            const noteId = optionalText(note.id, 'note.id', 128);
            if (noteId) {
              const existingNote = pairNotes.find((entry) => entry.id === noteId);
              if (!existingNote) {
                throw practiceV3Error(PracticeV3ErrorCode.NOT_FOUND, 'note not found', {
                  noteId
                });
              }
              if (existingNote.actor !== 'user') {
                throw practiceV3Error(
                  PracticeV3ErrorCode.INVALID_INPUT,
                  'agent notes cannot be edited by the user'
                );
              }
              const kind =
                note.kind !== undefined ? this.parseNoteKind(note.kind) : existingNote.kind;
              const quoteText =
                note.quoteText !== undefined
                  ? (optionalText(note.quoteText, 'note.quoteText', 5000) ?? '')
                  : existingNote.quoteText;
              const body =
                note.body !== undefined
                  ? (optionalRawText(note.body, 'note.body', 50_000) ?? '')
                  : existingNote.body;
              const toIssue =
                note.toIssue !== undefined
                  ? requireBoolean(note.toIssue, 'note.toIssue')
                  : existingNote.toIssue;
              const archived = body.trim() === '';
              db.prepare(
                `UPDATE practice_v3_attempt_notes
                 SET kind = ?, quote_text = ?, body = ?, archived = ?, to_issue = ?, updated_at = ?
                 WHERE id = ?`
              ).run(
                kind,
                quoteText,
                body,
                archived ? 1 : 0,
                toIssue ? 1 : 0,
                nowIso,
                existingNote.id
              );
              existingNote.kind = kind;
              existingNote.quoteText = quoteText;
              existingNote.body = body;
              existingNote.archived = archived;
              existingNote.toIssue = toIssue;
              existingNote.updatedAt = nowIso;
            } else {
              const body = optionalRawText(note.body, 'note.body', 50_000) ?? '';
              if (!body.trim()) continue;
              const kind = note.kind !== undefined ? this.parseNoteKind(note.kind) : 'note';
              const quoteText = optionalText(note.quoteText, 'note.quoteText', 5000) ?? '';
              const toIssue = optionalBoolean(note.toIssue, 'note.toIssue') ?? false;
              const created: PracticeV3AttemptNoteRow = {
                id: newId('note'),
                paperId: id,
                questionId,
                kind,
                quoteText,
                body,
                issueId: null,
                actor: 'user',
                archived: false,
                toIssue,
                createdAt: nowIso,
                updatedAt: nowIso
              };
              db.prepare(
                `INSERT INTO practice_v3_attempt_notes
                  (id, paper_id, question_id, kind, quote_text, body, issue_id, actor,
                   archived, to_issue, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, NULL, 'user', 0, ?, ?, ?)`
              ).run(
                created.id,
                id,
                questionId,
                kind,
                quoteText,
                body,
                toIssue ? 1 : 0,
                nowIso,
                nowIso
              );
              pairNotes.push(created);
            }
          }
        }
        if (
          hasOwn(item, 'flaggedForIssue') ||
          hasOwn(item, 'userAnswer') ||
          hasOwn(item, 'excludedOptions') ||
          hasOwn(item, 'answerImages') ||
          hasOwn(item, 'activeSeconds') ||
          hasOwn(item, 'timingCoverage') ||
          hasOwn(item, 'tagIds') ||
          hasOwn(item, 'note') ||
          hasOwn(item, 'summaryNote') ||
          hasOwn(item, 'notes') ||
          tagsChanged
        ) {
          db.prepare(
            `UPDATE practice_v3_paper_items
             SET user_answer = ?, excluded_options_json = ?, answer_images_json = ?,
                 active_seconds = ?, timing_coverage = ?, flagged_for_issue = ?, updated_at = ?
             WHERE id = ?`
          ).run(
            nextUserAnswer,
            JSON.stringify(nextExcluded),
            JSON.stringify(nextAnswerImages),
            nextActiveSeconds,
            nextCoverage,
            item.flaggedForIssue === undefined
              ? existing.flaggedForIssue
                ? 1
                : 0
              : requireBoolean(item.flaggedForIssue, 'flaggedForIssue')
                ? 1
                : 0,
            nowIso,
            existing.id
          );
        }
      }

      const cas = db
        .prepare(
          `UPDATE practice_v3_papers
           SET draft_version = draft_version + 1, updated_at = ?
           WHERE id = ? AND judged = 0 AND draft_version = ?`
        )
        .run(nowIso, id, paper.draftVersion);
      if (Number(cas.changes) < 1) {
        const latest = this.requirePaperRow(id);
        if (latest.judged) {
          throw practiceV3Error(
            PracticeV3ErrorCode.PAPER_ALREADY_JUDGED,
            'paper has already been judged; drafts are read-only',
            { paperId: id }
          );
        }
        throw practiceV3Error(
          PracticeV3ErrorCode.DRAFT_VERSION_CONFLICT,
          'draft version conflict',
          {
            paperId: id,
            expected: paper.draftVersion,
            current: latest.draftVersion
          }
        );
      }
      const detail = this.readPaperDetailInternal(id, false);
      return {
        paperId: id,
        draftVersion: paper.draftVersion + 1,
        updatedAt: nowIso,
        answersIncluded: false,
        items: detail.items
      };
    });
  }

  private findReusableIssueForPair(paperId: string, questionId: string): PracticeV3Issue | null {
    const row = this.database()
      .prepare(
        `SELECT * FROM practice_v3_issues
         WHERE paper_id = ? AND question_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(paperId, questionId) as Row | undefined;
    return row ? rowToIssue(row) : null;
  }

  private insertIssueRecord(input: {
    questionId: string;
    paperId: string | null;
    questionText: string;
    quoteText: string;
    sourceKind: PracticeV3IssueSourceKind;
    now: Date;
  }): PracticeV3Issue {
    const nowIso = input.now.toISOString();
    const issue: PracticeV3Issue = {
      id: newId('issue'),
      questionId: input.questionId,
      paperId: input.paperId,
      questionText: input.questionText,
      quoteText: input.quoteText,
      sourceKind: input.sourceKind,
      status: 'pending',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    this.database()
      .prepare(
        `INSERT INTO practice_v3_issues
          (id, question_id, paper_id, question_text, quote_text, source_kind, status,
           version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', 1, ?, ?)`
      )
      .run(
        issue.id,
        issue.questionId,
        issue.paperId,
        issue.questionText,
        issue.quoteText,
        issue.sourceKind,
        nowIso,
        nowIso
      );
    return issue;
  }

  private parseSubmitSummaryFromReceipt(
    summary: Record<string, unknown>
  ): PracticeV3SubmitSummary | null {
    const raw = isRecord(summary.summary) ? summary.summary : null;
    if (!raw) return null;
    const read = (key: keyof PracticeV3SubmitSummary): number =>
      typeof raw[key] === 'number' ? Number(raw[key]) : 0;
    return {
      total: read('total'),
      correct: read('correct'),
      incorrect: read('incorrect'),
      partial: read('partial'),
      pending: read('pending'),
      skipped: read('skipped'),
      score: read('score'),
      totalScore: read('totalScore'),
      issuesCreated: read('issuesCreated'),
      issuesReused: read('issuesReused'),
      scheduled: read('scheduled'),
      graduated: read('graduated')
    };
  }

  submitPaper(paperId: string, input?: PracticeV3SubmitPaperInput): PracticeV3SubmitResult {
    const id = requireText(paperId, 'paperId', 128);
    const record = input !== undefined ? assertRecord(input, 'submit') : {};
    const operationId = parseOptionalOperationId(record.operationId);
    const expectedDraftVersion =
      record.expectedDraftVersion !== undefined
        ? requireInteger(record.expectedDraftVersion, 'expectedDraftVersion', 0, 1_000_000_000)
        : undefined;
    const sprintModeOverride = optionalBoolean(record.sprintMode, 'sprintMode');
    const examDateProvided = hasOwn(record, 'examDate') && record.examDate !== undefined;
    const normalizedExamDate = examDateProvided ? normalizeExamDate(record.examDate) : undefined;
    const requestHash = computeReceiptRequestHash({
      kind: 'submit_paper',
      targetId: id,
      expectedVersion: expectedDraftVersion ?? null,
      payload: {
        expectedDraftVersion: expectedDraftVersion ?? null,
        sprintMode: sprintModeOverride ?? null,
        examDate: examDateProvided ? normalizedExamDate : null
      }
    });
    return this.runWriteSync(() => {
      const db = this.database();
      let paper = this.requirePaperRow(id);
      if (operationId) {
        const lookup = checkOperationReceipt(db, 'submit_paper', operationId, requestHash);
        if (lookup.hit && lookup.summary) {
          const detail = this.readPaperDetailInternal(id, paper.judged);
          const summary = this.parseSubmitSummaryFromReceipt(lookup.summary) ?? {
            total: detail.items.length,
            correct: detail.counts.correct,
            incorrect: detail.counts.incorrect,
            partial: detail.counts.partial,
            pending: detail.counts.pending,
            skipped: detail.counts.skipped,
            score: detail.paper.score,
            totalScore: detail.paper.totalScore,
            issuesCreated: 0,
            issuesReused: 0,
            scheduled: 0,
            graduated: 0
          };
          return { ...detail, summary, replayed: true };
        }
      }
      if (paper.judged) {
        throw practiceV3Error(
          PracticeV3ErrorCode.PAPER_ALREADY_JUDGED,
          'paper has already been judged',
          { paperId: id }
        );
      }
      if (expectedDraftVersion !== undefined && expectedDraftVersion !== paper.draftVersion) {
        throw practiceV3Error(
          PracticeV3ErrorCode.DRAFT_VERSION_CONFLICT,
          'draft version conflict',
          {
            paperId: id,
            expected: expectedDraftVersion,
            current: paper.draftVersion
          }
        );
      }
      const items = this.readPaperItemRows(id);
      if (items.length === 0) {
        throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'paper has no items to submit');
      }
      const now = this.now();
      const nowIso = now.toISOString();
      const cas = db
        .prepare(
          `UPDATE practice_v3_papers
           SET judged = 1, finished_at = ?, updated_at = ?
           WHERE id = ? AND judged = 0 AND draft_version = ?`
        )
        .run(nowIso, nowIso, id, paper.draftVersion);
      if (Number(cas.changes) < 1) {
        paper = this.requirePaperRow(id);
        if (paper.judged) {
          throw practiceV3Error(
            PracticeV3ErrorCode.PAPER_ALREADY_JUDGED,
            'paper has already been judged',
            { paperId: id }
          );
        }
        throw practiceV3Error(
          PracticeV3ErrorCode.DRAFT_VERSION_CONFLICT,
          'draft version conflict',
          {
            paperId: id,
            current: paper.draftVersion
          }
        );
      }
      const reviewOptions = this.resolveReviewOptions({
        sprintMode: sprintModeOverride,
        examDate: examDateProvided ? normalizedExamDate : undefined
      });
      const tagsByPair = this.readTagsByPaperQuestion([id]);
      const notesByPair = this.readNotesByPaperQuestion([id]);
      const summary: PracticeV3SubmitSummary = {
        total: items.length,
        correct: 0,
        incorrect: 0,
        partial: 0,
        pending: 0,
        skipped: 0,
        score: 0,
        totalScore: 0,
        issuesCreated: 0,
        issuesReused: 0,
        scheduled: 0,
        graduated: 0
      };
      const updateItem = db.prepare(
        `UPDATE practice_v3_paper_items
         SET auto_verdict = ?, effective_verdict = ?, answer_images_json = ?, updated_at = ?
         WHERE id = ?`
      );
      const linkNote = db.prepare(
        `UPDATE practice_v3_attempt_notes
         SET issue_id = COALESCE(issue_id, ?), updated_at = ?
         WHERE id = ?`
      );

      for (const item of items) {
        const snapshot = parseSnapshotQuestion(item.snapshotJson, item.questionId);
        if (item.answerImages.length > PRACTICE_V3_MAX_ANSWER_IMAGES) {
          throw practiceV3Error(
            PracticeV3ErrorCode.LIMIT_EXCEEDED,
            `at most ${PRACTICE_V3_MAX_ANSWER_IMAGES} answer images are allowed`,
            { questionId: item.questionId }
          );
        }
        if (
          item.answerImages.length > 0 &&
          (snapshot.type === 'single' || snapshot.type === 'multi')
        ) {
          throw practiceV3Error(
            PracticeV3ErrorCode.INVALID_INPUT,
            'answer images are only allowed for fill/essay questions',
            { questionId: item.questionId }
          );
        }
        const validatedImages = item.answerImages.map((ref) => {
          try {
            return this.imageStore.inspectManagedImage(ref).relPath;
          } catch (error) {
            if (
              error instanceof PracticeV3DomainError &&
              error.code === PracticeV3ErrorCode.IMAGE_NOT_FOUND
            )
              return ref;
            throw error;
          }
        });
        const key = `${id}\u241f${item.questionId}`;
        const tags = tagsByPair.get(key) ?? [];
        const noIdea = tags.some(
          (tag) =>
            tag.id === PRACTICE_V3_NO_IDEA_TAG_ID ||
            tag.key.toLowerCase() === PRACTICE_V3_NO_IDEA_TAG_KEY
        );
        const blank = item.userAnswer.trim() === '' && item.answerImages.length === 0;
        let verdict: PracticeV3Verdict;
        if (snapshot.type === 'single' || snapshot.type === 'multi') {
          verdict = gradeObjectiveAnswer(snapshot, item.userAnswer);
        } else {
          verdict = blank ? (noIdea ? 'incorrect' : 'skipped') : 'pending';
        }
        updateItem.run(verdict, verdict, JSON.stringify(validatedImages), nowIso, item.id);
        if (verdict === 'correct') summary.correct += 1;
        else if (verdict === 'incorrect') summary.incorrect += 1;
        else if (verdict === 'partial') summary.partial += 1;
        else if (verdict === 'pending') summary.pending += 1;
        else if (verdict === 'skipped') summary.skipped += 1;
        if (verdict !== 'skipped') summary.totalScore += 1;
        if (verdict === 'correct') summary.score += 1;

        const reviewOutcome = this.applyReviewOutcome({
          questionId: item.questionId,
          verdict,
          paperId: id,
          now,
          options: reviewOptions,
          mode: 'attempt'
        });
        if (reviewOutcome.action === 'scheduled') summary.scheduled += 1;
        if (reviewOutcome.action === 'graduated') summary.graduated += 1;

        const notes = notesByPair.get(key) ?? [];
        let issue: PracticeV3Issue | null = null;
        let issueWasCreated = false;
        const ensureIssue = (
          sourceKind: PracticeV3IssueSourceKind,
          quoteText: string
        ): PracticeV3Issue => {
          if (issue) return issue;
          const reusable = this.findReusableIssueForPair(id, item.questionId);
          if (reusable) {
            issue = reusable;
          } else {
            issue = this.insertIssueRecord({
              questionId: item.questionId,
              paperId: id,
              questionText: snapshot.stem,
              quoteText: quoteText.trim(),
              sourceKind,
              now
            });
            issueWasCreated = true;
          }
          return issue;
        };
        if (verdict === 'incorrect' || verdict === 'partial') {
          const quote =
            notes.find((note) => note.toIssue && note.quoteText.trim())?.quoteText ??
            notes.find((note) => note.quoteText.trim())?.quoteText ??
            '';
          ensureIssue('auto_wrong', quote);
        }
        if (item.flaggedForIssue) ensureIssue('user_note', '');
        for (const note of notes) {
          if (!note.toIssue) continue;
          const target = ensureIssue('user_note', note.quoteText ?? '');
          if (note.issueId !== target.id) {
            linkNote.run(target.id, nowIso, note.id);
            note.issueId = target.id;
          }
        }
        if (issue) {
          if (issueWasCreated) summary.issuesCreated += 1;
          else summary.issuesReused += 1;
        }
      }
      db.prepare(
        `UPDATE practice_v3_papers SET score = ?, total_score = ?, updated_at = ? WHERE id = ?`
      ).run(summary.score, summary.totalScore, nowIso, id);
      if (operationId) {
        saveOperationReceipt(db, {
          kind: 'submit_paper',
          operationId,
          requestHash,
          summary: { summary },
          now
        });
      }
      const detail = this.readPaperDetailInternal(id, true);
      return { ...detail, summary, replayed: false };
    });
  }

  // ---------------------------------------------------------------------------
  // Grading queue, agent results and append-only corrections
  // ---------------------------------------------------------------------------

  getGradingQueue(filter?: PracticeV3GradingQueueFilter): PracticeV3GradingQueueResult {
    return this.runReadSync(() => {
      const record = filter ? assertRecord(filter, 'filter') : {};
      const subjectFilter = (optionalText(record.subject, 'subject', 120) ?? '').trim();
      const limit = optionalInteger(record.limit, 'limit', 1, 500) ?? 100;
      const rows = this.database()
        .prepare(
          `SELECT pi.*, p.title AS paper_title, p.finished_at AS paper_finished_at
           FROM practice_v3_paper_items pi
           JOIN practice_v3_papers p ON p.id = pi.paper_id
           WHERE p.judged = 1 AND pi.effective_verdict = 'pending'
           ORDER BY p.finished_at ASC, p.id ASC, pi.position ASC`
        )
        .all() as Row[];
      const candidates = rows.map((row) => {
        const item = this.mapPaperItemRow(row);
        const snapshot = parseSnapshotQuestion(item.snapshotJson, item.questionId);
        return {
          item,
          snapshot,
          paperTitle: stringOr(row.paper_title),
          paperFinishedAt: stringOrNull(row.paper_finished_at),
          subject: snapshot.subject
        };
      });
      const filtered = subjectFilter
        ? candidates.filter((entry) => entry.subject === subjectFilter)
        : candidates;
      const selected = filtered.slice(0, limit);
      const paperIds = [...new Set(selected.map((entry) => entry.item.paperId))];
      const tags = this.readTagsByPaperQuestion(paperIds);
      const notes = this.readNotesByPaperQuestion(paperIds);
      const items: PracticeV3GradingQueueItem[] = selected.map((entry) => {
        const key = `${entry.item.paperId}\u241f${entry.item.questionId}`;
        const answerImages: PracticeV3ResolvedAnswerImage[] = [];
        const missingImages: string[] = [];
        for (const ref of entry.item.answerImages) {
          try {
            const inspected = this.imageStore.inspectWithAbsolutePath(ref);
            answerImages.push({
              relPath: inspected.asset.relPath,
              absPath: inspected.absPath,
              assetId: inspected.asset.assetId,
              mimeType: inspected.asset.mimeType,
              bytes: inspected.asset.bytes,
              width: inspected.asset.width,
              height: inspected.asset.height,
              sha256: inspected.asset.sha256
            });
          } catch {
            missingImages.push(ref);
          }
        }
        return {
          paperId: entry.item.paperId,
          paperTitle: entry.paperTitle,
          paperFinishedAt: entry.paperFinishedAt,
          questionId: entry.item.questionId,
          position: entry.item.position,
          snapshot: projectQuestion(entry.snapshot, true),
          userAnswer: entry.item.userAnswer,
          excludedOptions: [...entry.item.excludedOptions],
          answerImages,
          missingImages,
          tags: (tags.get(key) ?? []).map((tag) => ({ ...tag })),
          notes: (notes.get(key) ?? []).map(({ toIssue: _toIssue, ...note }) => {
            void _toIssue;
            return note;
          }),
          autoVerdict: entry.item.autoVerdict,
          effectiveVerdict: entry.item.effectiveVerdict,
          gradingComment: entry.item.gradingComment,
          activeSeconds: entry.item.activeSeconds,
          timingCoverage: entry.item.timingCoverage,
          updatedAt: entry.item.updatedAt
        };
      });
      return { items, total: filtered.length };
    });
  }

  private ensureIssueForGradedItem(
    paperId: string,
    item: PaperItemRow,
    sourceKind: PracticeV3IssueSourceKind,
    now: Date
  ): PracticeV3Issue {
    const reusable = this.findReusableIssueForPair(paperId, item.questionId);
    if (reusable) return reusable;
    const snapshot = parseSnapshotQuestion(item.snapshotJson, item.questionId);
    const notes =
      this.readNotesByPaperQuestion([paperId]).get(`${paperId}\u241f${item.questionId}`) ?? [];
    const quote = notes.find((note) => note.quoteText.trim())?.quoteText ?? '';
    return this.insertIssueRecord({
      questionId: item.questionId,
      paperId,
      questionText: snapshot.stem,
      quoteText: quote,
      sourceKind,
      now
    });
  }

  private recomputePaperScore(paperId: string, nowIso: string): void {
    const items = this.readPaperItemRows(paperId);
    let score = 0;
    let totalScore = 0;
    for (const item of items) {
      if (item.effectiveVerdict === 'correct') {
        score += 1;
        totalScore += 1;
      } else if (
        item.effectiveVerdict === 'incorrect' ||
        item.effectiveVerdict === 'partial' ||
        item.effectiveVerdict === 'pending'
      ) {
        totalScore += 1;
      }
    }
    this.database()
      .prepare(
        'UPDATE practice_v3_papers SET score = ?, total_score = ?, updated_at = ? WHERE id = ?'
      )
      .run(score, totalScore, nowIso, paperId);
  }

  recordResults(
    paperId: string,
    input: PracticeV3RecordResultsInput
  ): PracticeV3RecordResultsResult {
    const id = requireText(paperId, 'paperId', 128);
    const record = assertRecord(input, 'results');
    if (!Array.isArray(record.results)) {
      throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'results must be an array');
    }
    if (record.results.length === 0) {
      throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'results must not be empty');
    }
    if (record.results.length > PRACTICE_V3_MAX_PAPER_ITEMS) {
      throw practiceV3Error(
        PracticeV3ErrorCode.LIMIT_EXCEEDED,
        `at most ${PRACTICE_V3_MAX_PAPER_ITEMS} results may be recorded at once`
      );
    }
    const operationId = parseOptionalOperationId(record.operationId);
    const normalizedResults: Array<{
      questionId: string;
      result: PracticeV3DecidedVerdict;
      comment: string | undefined;
      operator: string;
    }> = [];
    const seenQuestions = new Set<string>();
    for (const rawEntry of record.results) {
      const entry = assertRecord(rawEntry, 'result');
      const questionId = requireText(entry.questionId, 'questionId', 128);
      if (seenQuestions.has(questionId)) {
        throw practiceV3Error(
          PracticeV3ErrorCode.INVALID_INPUT,
          `duplicate result for question ${questionId}`
        );
      }
      seenQuestions.add(questionId);
      const rawResult = entry.result !== undefined ? entry.result : entry.verdict;
      const result = toDecidedVerdict(rawResult);
      if (!result) {
        throw practiceV3Error(
          PracticeV3ErrorCode.INVALID_INPUT,
          'result must be correct, incorrect or partial'
        );
      }
      normalizedResults.push({
        questionId,
        result,
        comment:
          entry.comment !== undefined
            ? optionalRawText(entry.comment, 'comment', 10_000)
            : undefined,
        operator: optionalText(entry.operator, 'operator', 64) ?? 'agent'
      });
    }
    const requestHash = computeReceiptRequestHash({
      kind: 'record_results',
      targetId: id,
      expectedVersion: null,
      payload: { results: normalizedResults }
    });
    return this.runWriteSync(() => {
      const db = this.database();
      const paper = this.requirePaperRow(id);
      if (!paper.judged) {
        throw practiceV3Error(
          PracticeV3ErrorCode.PAPER_NOT_JUDGED,
          'results can only be recorded after the paper has been judged',
          { paperId: id, judged: false }
        );
      }
      if (operationId) {
        const lookup = checkOperationReceipt(db, 'record_results', operationId, requestHash);
        if (lookup.hit) {
          const detail = this.readPaperDetailInternal(id, true);
          return {
            paperId: id,
            updated: [],
            unchanged: [],
            skipped: [],
            errors: [],
            paper: detail.paper,
            items: detail.items,
            replayed: true
          };
        }
      }
      const now = this.now();
      const nowIso = now.toISOString();
      const reviewOptions = this.resolveReviewOptions();
      const updated: PracticeV3RecordResultsResult['updated'] = [];
      const unchanged: PracticeV3RecordResultsResult['unchanged'] = [];
      const skipped: PracticeV3RecordResultsResult['skipped'] = [];
      const errors: PracticeV3RecordResultsResult['errors'] = [];
      const updateItem = db.prepare(
        `UPDATE practice_v3_paper_items
         SET effective_verdict = ?, grading_comment = ?, updated_at = ?
         WHERE id = ?`
      );

      for (const entry of normalizedResults) {
        const item = this.readPaperItemRow(id, entry.questionId);
        if (!item) {
          errors.push({ questionId: entry.questionId, message: 'paper item not found' });
          continue;
        }
        const current = item.effectiveVerdict;
        const decided = current === 'correct' || current === 'incorrect' || current === 'partial';
        if (decided) {
          if (current === entry.result) {
            unchanged.push({ questionId: entry.questionId, result: entry.result });
          } else {
            skipped.push({
              questionId: entry.questionId,
              reason: 'already_graded',
              current,
              requested: entry.result
            });
          }
          continue;
        }
        if (current === 'skipped') {
          skipped.push({
            questionId: entry.questionId,
            reason: 'already_skipped',
            current,
            requested: entry.result
          });
          continue;
        }
        const nextComment = entry.comment !== undefined ? entry.comment : item.gradingComment;
        updateItem.run(entry.result, nextComment, nowIso, item.id);
        if (this.latestJudgedPaperIdForQuestion(entry.questionId) === id)
          this.applyReviewOutcome({
            questionId: entry.questionId,
            verdict: entry.result,
            paperId: id,
            now,
            options: reviewOptions,
            mode: 'grading',
            reason: entry.operator ? `graded_by_${entry.operator}` : 'graded_by_agent'
          });
        if (entry.result === 'incorrect' || entry.result === 'partial') {
          this.ensureIssueForGradedItem(
            id,
            { ...item, effectiveVerdict: entry.result },
            'agent',
            now
          );
        }
        updated.push({ questionId: entry.questionId, result: entry.result });
      }
      if (updated.length > 0) this.recomputePaperScore(id, nowIso);
      if (operationId) {
        saveOperationReceipt(db, {
          kind: 'record_results',
          operationId,
          requestHash,
          summary: {
            updated: updated.length,
            unchanged: unchanged.length,
            skipped: skipped.length,
            errors: errors.length
          },
          now
        });
      }
      const detail = this.readPaperDetailInternal(id, true);
      return {
        paperId: id,
        updated,
        unchanged,
        skipped,
        errors,
        paper: detail.paper,
        items: detail.items,
        replayed: false
      };
    });
  }

  private latestJudgedPaperIdForQuestion(questionId: string): string | null {
    const row = this.database()
      .prepare(
        `SELECT p.id AS paper_id
         FROM practice_v3_paper_items pi
         JOIN practice_v3_papers p ON p.id = pi.paper_id
         WHERE pi.question_id = ? AND p.judged = 1
         ORDER BY COALESCE(p.finished_at, p.updated_at) DESC, p.created_at DESC, p.id DESC
         LIMIT 1`
      )
      .get(questionId) as Row | undefined;
    return row ? stringOrNull(row.paper_id) : null;
  }

  correctAttempt(
    paperId: string,
    input: PracticeV3CorrectAttemptInput
  ): PracticeV3CorrectAttemptResult {
    const id = requireText(paperId, 'paperId', 128);
    const record = assertRecord(input, 'correction');
    const questionId = requireText(record.questionId, 'questionId', 128);
    const expectedResult = toDecidedVerdict(record.expectedResult);
    if (!expectedResult) {
      throw practiceV3Error(
        PracticeV3ErrorCode.INVALID_INPUT,
        'expectedResult must be correct, incorrect or partial'
      );
    }
    const correctedResult = toDecidedVerdict(record.correctedResult);
    if (!correctedResult) {
      throw practiceV3Error(
        PracticeV3ErrorCode.INVALID_INPUT,
        'correctedResult must be correct, incorrect or partial'
      );
    }
    const reason = requireText(record.reason, 'reason', 1000);
    const operator = optionalText(record.operator, 'operator', 64) ?? 'agent';
    const operationId = parseOptionalOperationId(record.operationId);
    const requestHash = computeReceiptRequestHash({
      kind: 'correct_attempt',
      targetId: id,
      expectedVersion: expectedResult,
      payload: { questionId, expectedResult, correctedResult, reason, operator }
    });
    return this.runWriteSync(() => {
      const db = this.database();
      const paper = this.requirePaperRow(id);
      if (!paper.judged) {
        throw practiceV3Error(
          PracticeV3ErrorCode.PAPER_NOT_JUDGED,
          'corrections can only be applied after the paper has been judged',
          { paperId: id, judged: false }
        );
      }
      if (operationId) {
        const lookup = checkOperationReceipt(db, 'correct_attempt', operationId, requestHash);
        if (lookup.hit) {
          const correctionId = stringOr(lookup.summary?.correctionId);
          const correction = correctionId ? this.readCorrectionById(correctionId) : null;
          const detail = this.readPaperDetailInternal(id, true);
          const itemView = detail.items.find((item) => item.questionId === questionId);
          if (correction && itemView) {
            return {
              paperId: id,
              correction,
              item: itemView,
              paper: detail.paper,
              scheduleUpdated: lookup.summary?.scheduleUpdated === true,
              review: this.readReviewSchedule(questionId),
              replayed: true
            };
          }
        }
      }
      const item = this.readPaperItemRow(id, questionId);
      if (!item) {
        throw practiceV3Error(PracticeV3ErrorCode.NOT_FOUND, 'paper item not found', {
          paperId: id,
          questionId
        });
      }
      const current = item.effectiveVerdict;
      if (current !== 'correct' && current !== 'incorrect' && current !== 'partial') {
        throw practiceV3Error(
          PracticeV3ErrorCode.CORRECTION_CONFLICT,
          'item has no decided verdict to correct; use recordResults first',
          { questionId, current }
        );
      }
      if (current !== expectedResult) {
        throw practiceV3Error(
          PracticeV3ErrorCode.CORRECTION_CONFLICT,
          'expectedResult does not match the current effective verdict',
          { questionId, expected: expectedResult, current }
        );
      }
      if (correctedResult === expectedResult) {
        throw practiceV3Error(
          PracticeV3ErrorCode.INVALID_INPUT,
          'correctedResult must differ from expectedResult'
        );
      }
      const now = this.now();
      const nowIso = now.toISOString();
      const revisionRow = db
        .prepare(
          `SELECT COALESCE(MAX(revision), 0) AS n
           FROM practice_v3_corrections WHERE paper_id = ? AND question_id = ?`
        )
        .get(id, questionId) as Row | undefined;
      const revision = Number(revisionRow?.n ?? 0) + 1;
      const correction: PracticeV3Correction = {
        id: newId('corr'),
        paperId: id,
        questionId,
        revision,
        expectedResult,
        correctedResult,
        reason,
        operator,
        createdAt: nowIso
      };
      db.prepare(
        `INSERT INTO practice_v3_corrections
          (id, paper_id, question_id, revision, expected_result, corrected_result,
           reason, operator, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        correction.id,
        correction.paperId,
        correction.questionId,
        correction.revision,
        correction.expectedResult,
        correction.correctedResult,
        correction.reason,
        correction.operator,
        correction.createdAt
      );
      db.prepare(
        `UPDATE practice_v3_paper_items
         SET effective_verdict = ?, updated_at = ?
         WHERE id = ?`
      ).run(correctedResult, nowIso, item.id);
      this.recomputePaperScore(id, nowIso);

      if (correctedResult === 'incorrect' || correctedResult === 'partial') {
        this.ensureIssueForGradedItem(
          id,
          { ...item, effectiveVerdict: correctedResult },
          'agent',
          now
        );
      }
      const latestPaperId = this.latestJudgedPaperIdForQuestion(questionId);
      const scheduleUpdated = latestPaperId === id;
      if (scheduleUpdated) {
        this.applyReviewOutcome({
          questionId,
          verdict: correctedResult,
          paperId: id,
          now,
          options: this.resolveReviewOptions(),
          mode: 'correction',
          reason: 'corrected_attempt'
        });
      }
      const review = this.readReviewSchedule(questionId);
      if (operationId) {
        saveOperationReceipt(db, {
          kind: 'correct_attempt',
          operationId,
          requestHash,
          summary: {
            correctionId: correction.id,
            questionId,
            revision,
            scheduleUpdated
          },
          now
        });
      }
      const detail = this.readPaperDetailInternal(id, true);
      const itemView = detail.items.find((entry) => entry.questionId === questionId);
      if (!itemView) {
        throw practiceV3Error(PracticeV3ErrorCode.NOT_FOUND, 'paper item not found');
      }
      return {
        paperId: id,
        correction,
        item: itemView,
        paper: detail.paper,
        scheduleUpdated,
        review,
        replayed: false
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Manual review scheduling
  // ---------------------------------------------------------------------------

  manageReview(input: PracticeV3ManageReviewInput): PracticeV3ManageReviewResult {
    const record = assertRecord(input, 'review');
    const action = record.action;
    if (action !== 'reschedule' && action !== 'reset' && action !== 'remove') {
      throw practiceV3Error(
        PracticeV3ErrorCode.INVALID_INPUT,
        'action must be reschedule, reset or remove'
      );
    }
    const ids: string[] = [];
    if (record.questionIds !== undefined) {
      if (!Array.isArray(record.questionIds)) {
        throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'questionIds must be an array');
      }
      for (const raw of record.questionIds) {
        const id = requireText(raw, 'questionIds[]', 128);
        if (!ids.includes(id)) ids.push(id);
      }
    }
    if (record.questionId !== undefined) {
      const id = requireText(record.questionId, 'questionId', 128);
      if (!ids.includes(id)) ids.push(id);
    }
    if (ids.length === 0) {
      throw practiceV3Error(
        PracticeV3ErrorCode.INVALID_INPUT,
        'questionId or questionIds is required'
      );
    }
    if (ids.length > 200) {
      throw practiceV3Error(PracticeV3ErrorCode.LIMIT_EXCEEDED, 'too many questionIds');
    }
    const normalizedDueAt = action === 'reschedule' ? normalizeDueAtInput(record.dueAt) : null;
    const reason = optionalText(record.reason, 'reason', 500) ?? '';
    const sprintModeOverride = optionalBoolean(record.sprintMode, 'sprintMode');
    const examDateProvided = hasOwn(record, 'examDate') && record.examDate !== undefined;
    const examDate = examDateProvided ? normalizeExamDate(record.examDate) : undefined;
    const operationId = parseOptionalOperationId(record.operationId);
    const requestHash = computeReceiptRequestHash({
      kind: 'manage_review',
      targetId: ids.length === 1 ? (ids[0] ?? null) : null,
      expectedVersion: null,
      payload: {
        action,
        questionIds: ids,
        dueAt: normalizedDueAt,
        reason,
        sprintMode: sprintModeOverride ?? null,
        examDate: examDateProvided ? examDate : null
      }
    });
    return this.runWriteSync(() => {
      const db = this.database();
      if (operationId) {
        const lookup = checkOperationReceipt(db, 'manage_review', operationId, requestHash);
        if (lookup.hit) {
          const schedules = this.readReviewSchedulesForIds(ids);
          const items: PracticeV3ManageReviewItemResult[] = ids.map((questionId) => {
            const review = schedules.get(questionId) ?? null;
            return { questionId, dueAt: review?.dueAt ?? null, review, event: null };
          });
          return {
            action,
            affected: typeof lookup.summary?.affected === 'number' ? lookup.summary.affected : 0,
            items,
            replayed: true
          };
        }
      }
      const questions = this.readQuestionsByIds(ids);
      const missing = ids.filter((id) => !questions.has(id));
      if (missing.length > 0) {
        throw practiceV3Error(PracticeV3ErrorCode.NOT_FOUND, 'question not found', { missing });
      }
      const now = this.now();
      const options = this.resolveReviewOptions({
        sprintMode: sprintModeOverride,
        examDate: examDateProvided ? examDate : undefined
      });
      const items: PracticeV3ManageReviewItemResult[] = [];
      let affected = 0;
      for (const questionId of ids) {
        const existing = this.readReviewSchedule(questionId);
        if (action === 'reschedule') {
          const dueAt = normalizedDueAt as string;
          const review = this.writeReviewSchedule({
            questionId,
            dueAt,
            lastResult: existing?.lastResult ?? null,
            wrongCount: existing?.wrongCount ?? 0,
            now
          });
          const event: PracticeV3ReviewEventType = existing ? 'rescheduled' : 'created';
          this.recordReviewEvent({
            questionId,
            event,
            dueAt,
            paperId: null,
            reason: reason || 'manual_reschedule',
            now
          });
          items.push({ questionId, dueAt, review, event });
          affected += 1;
        } else if (action === 'reset') {
          const interval = computeReviewIntervalDays({
            now,
            sprintMode: options.sprintMode,
            examDate: options.examDate
          });
          const dueAt = computeReviewDueAt(now, interval);
          const review = this.writeReviewSchedule({
            questionId,
            dueAt,
            lastResult: null,
            wrongCount: 0,
            now
          });
          this.recordReviewEvent({
            questionId,
            event: 'reset',
            dueAt,
            paperId: null,
            reason: reason || 'manual_reset',
            now
          });
          items.push({ questionId, dueAt, review, event: 'reset' });
          affected += 1;
        } else if (existing) {
          db.prepare('DELETE FROM practice_v3_review_schedule WHERE question_id = ?').run(
            questionId
          );
          this.recordReviewEvent({
            questionId,
            event: 'removed',
            dueAt: null,
            paperId: null,
            reason: reason || 'manual_remove',
            now
          });
          items.push({ questionId, dueAt: null, review: null, event: 'removed' });
          affected += 1;
        } else {
          items.push({ questionId, dueAt: null, review: null, event: null });
        }
      }
      if (operationId) {
        saveOperationReceipt(db, {
          kind: 'manage_review',
          operationId,
          requestHash,
          summary: { action, affected },
          now
        });
      }
      return { action, affected, items, replayed: false };
    });
  }

  // ---------------------------------------------------------------------------
  // Issue flow (疑问心流)
  // ---------------------------------------------------------------------------

  listIssues(filter?: PracticeV3IssueFilter): PracticeV3IssueListResult {
    return this.runReadSync(() => {
      const record = filter ? assertRecord(filter, 'filter') : {};
      const page = optionalInteger(record.page, 'page', 1, 1_000_000) ?? 1;
      const pageSize =
        optionalInteger(
          record.pageSize !== undefined ? record.pageSize : record.limit,
          'pageSize',
          1,
          200
        ) ?? 50;
      const conditions: string[] = ['1 = 1'];
      const params: string[] = [];
      if (record.status !== undefined) {
        if (record.status === 'all') {
          // no status filter
        } else if (
          typeof record.status === 'string' &&
          PRACTICE_V3_ISSUE_STATUSES.includes(record.status as PracticeV3IssueStatus)
        ) {
          conditions.push('i.status = ?');
          params.push(record.status);
        } else {
          throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'invalid issue status filter');
        }
      }
      const subject = (optionalText(record.subject, 'subject', 120) ?? '').trim();
      if (subject) {
        conditions.push(
          `EXISTS (
             SELECT 1 FROM practice_v3_questions q
             WHERE q.id = i.question_id AND q.subject = ?
           )`
        );
        params.push(subject);
      }
      const paperId = (optionalText(record.paperId, 'paperId', 128) ?? '').trim();
      if (paperId) {
        conditions.push('i.paper_id = ?');
        params.push(paperId);
      }
      const questionId = (optionalText(record.questionId, 'questionId', 128) ?? '').trim();
      if (questionId) {
        conditions.push('i.question_id = ?');
        params.push(questionId);
      }
      const tagRef = (optionalText(record.tag, 'tag', 128) ?? '').trim();
      if (tagRef) {
        const tag = this.resolveTagReference(tagRef);
        if (!tag) return { items: [], total: 0, page, pageSize };
        conditions.push(
          `EXISTS (
             SELECT 1 FROM practice_v3_attempt_tags at
             WHERE at.question_id = i.question_id
               AND (i.paper_id IS NULL OR at.paper_id = i.paper_id)
               AND at.tag_id = ?
           )`
        );
        params.push(tag.id);
      }
      if (record.hasNote !== undefined) {
        const hasNote = requireBoolean(record.hasNote, 'hasNote');
        const subquery = `i.paper_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM practice_v3_attempt_notes n
          WHERE n.paper_id = i.paper_id AND n.question_id = i.question_id
            AND n.archived = 0 AND n.body <> ''
        )`;
        conditions.push(hasNote ? subquery : `NOT (${subquery})`);
      }
      const where = conditions.join(' AND ');
      const totalRow = this.database()
        .prepare(`SELECT COUNT(*) AS n FROM practice_v3_issues i WHERE ${where}`)
        .get(...params) as Row | undefined;
      const total = Number(totalRow?.n ?? 0);
      const offset = (page - 1) * pageSize;
      const rows = this.database()
        .prepare(
          `SELECT i.* FROM practice_v3_issues i
           WHERE ${where}
           ORDER BY CASE i.status
             WHEN 'answered' THEN 0
             WHEN 'pending' THEN 1
             ELSE 2
           END, i.updated_at DESC, i.created_at DESC, i.id DESC
           LIMIT ? OFFSET ?`
        )
        .all(...params, pageSize, offset) as Row[];
      const issues = rows.map((row) => rowToIssue(row));
      return { items: this.assembleIssueContexts(issues), total, page, pageSize };
    });
  }

  createIssue(input: PracticeV3CreateIssueInput): PracticeV3IssueWithContext {
    const record = assertRecord(input, 'issue');
    const questionId = requireText(record.questionId, 'questionId', 128);
    const operationId = parseOptionalOperationId(record.operationId);
    let paperId =
      record.paperId === undefined || record.paperId === null
        ? null
        : requireText(record.paperId, 'paperId', 128);
    let sourceKind: PracticeV3IssueSourceKind | undefined;
    if (record.sourceKind !== undefined) {
      if (
        typeof record.sourceKind !== 'string' ||
        !PRACTICE_V3_ISSUE_SOURCE_KINDS.includes(record.sourceKind as PracticeV3IssueSourceKind)
      ) {
        throw practiceV3Error(
          PracticeV3ErrorCode.INVALID_INPUT,
          'sourceKind must be auto_wrong, user_note, manual or agent'
        );
      }
      sourceKind = record.sourceKind as PracticeV3IssueSourceKind;
    }
    const questionTextInput =
      record.questionText !== undefined
        ? optionalText(record.questionText, 'questionText', 20_000)
        : undefined;
    const quoteTextInput =
      record.quoteText !== undefined
        ? optionalText(record.quoteText, 'quoteText', 5000)
        : undefined;
    const noteId =
      record.noteId !== undefined ? optionalText(record.noteId, 'noteId', 128) : undefined;
    const requestHash = computeReceiptRequestHash({
      kind: 'create_issue',
      targetId: questionId,
      expectedVersion: null,
      payload: {
        questionId,
        paperId,
        sourceKind: sourceKind ?? null,
        questionText: questionTextInput ?? null,
        quoteText: quoteTextInput ?? null,
        noteId: noteId ?? null
      }
    });
    return this.runWriteSync(() => {
      const db = this.database();
      if (operationId) {
        const lookup = checkOperationReceipt(db, 'create_issue', operationId, requestHash);
        if (lookup.hit) {
          const issueId = stringOr(lookup.summary?.issueId);
          const existing = issueId ? this.readIssueById(issueId) : null;
          if (existing) {
            const [context] = this.assembleIssueContexts([existing]);
            if (context) return context;
          }
        }
      }
      const question = this.requireQuestionRow(questionId);
      let snapshotStem = question.stem;
      if (paperId) {
        this.requirePaperRow(paperId);
        const item = this.readPaperItemRow(paperId, questionId);
        if (!item) {
          throw practiceV3Error(
            PracticeV3ErrorCode.INVALID_INPUT,
            'question is not part of the supplied paper',
            { questionId, paperId }
          );
        }
        snapshotStem = parseSnapshotQuestion(item.snapshotJson, questionId).stem;
      }
      let noteRow: PracticeV3AttemptNoteRow | null = null;
      if (noteId) {
        const row = db
          .prepare('SELECT * FROM practice_v3_attempt_notes WHERE id = ?')
          .get(noteId) as Row | undefined;
        noteRow = row ? rowToAttemptNote(row) : null;
        if (!noteRow) {
          throw practiceV3Error(PracticeV3ErrorCode.NOT_FOUND, 'note not found', { noteId });
        }
        if (noteRow.questionId !== questionId) {
          throw practiceV3Error(
            PracticeV3ErrorCode.INVALID_INPUT,
            'note does not belong to the supplied question'
          );
        }
        if (paperId && noteRow.paperId !== paperId) {
          throw practiceV3Error(
            PracticeV3ErrorCode.INVALID_INPUT,
            'note does not belong to the supplied paper'
          );
        }
        if (!paperId) {
          paperId = noteRow.paperId;
          const item = this.readPaperItemRow(paperId, questionId);
          if (item) {
            snapshotStem = parseSnapshotQuestion(item.snapshotJson, questionId).stem;
          }
        }
      }
      const now = this.now();
      const issue = this.insertIssueRecord({
        questionId,
        paperId,
        questionText: questionTextInput || snapshotStem || question.stem,
        quoteText: quoteTextInput !== undefined ? quoteTextInput : (noteRow?.quoteText ?? ''),
        sourceKind: sourceKind ?? (noteRow ? 'user_note' : 'manual'),
        now
      });
      if (noteRow) {
        db.prepare(
          `UPDATE practice_v3_attempt_notes
           SET issue_id = ?, updated_at = ?
           WHERE id = ?`
        ).run(issue.id, now.toISOString(), noteRow.id);
      }
      if (operationId) {
        saveOperationReceipt(db, {
          kind: 'create_issue',
          operationId,
          requestHash,
          summary: { issueId: issue.id, questionId, status: issue.status, version: issue.version },
          now
        });
      }
      const [context] = this.assembleIssueContexts([issue]);
      if (!context) throw new Error('failed to assemble created issue context');
      return context;
    });
  }

  updateIssue(issueId: string, input: PracticeV3UpdateIssueInput): PracticeV3IssueWithContext {
    const id = requireText(issueId, 'issueId', 128);
    const record = assertRecord(input, 'issueUpdate');
    const expectedVersion = requireInteger(
      record.expectedVersion,
      'expectedVersion',
      1,
      1_000_000_000
    );
    const operationId = parseOptionalOperationId(record.operationId);
    let status: PracticeV3IssueStatus | undefined;
    if (record.status !== undefined) {
      if (
        typeof record.status !== 'string' ||
        !PRACTICE_V3_ISSUE_STATUSES.includes(record.status as PracticeV3IssueStatus)
      ) {
        throw practiceV3Error(
          PracticeV3ErrorCode.INVALID_INPUT,
          'status must be pending, answered or resolved'
        );
      }
      status = record.status as PracticeV3IssueStatus;
    }
    let replyBody: string | undefined;
    let actor: PracticeV3Actor = 'agent';
    if (record.actor !== undefined) {
      if (record.actor !== 'agent' && record.actor !== 'user') {
        throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'actor must be agent or user');
      }
      actor = record.actor;
    }
    if (record.reply !== undefined) {
      if (typeof record.reply === 'string') {
        replyBody = record.reply;
      } else {
        const reply = assertRecord(record.reply, 'reply');
        replyBody = requireText(reply.body, 'reply.body', 20_000);
        if (reply.actor !== undefined) {
          if (reply.actor !== 'agent' && reply.actor !== 'user') {
            throw practiceV3Error(
              PracticeV3ErrorCode.INVALID_INPUT,
              'reply.actor must be agent or user'
            );
          }
          actor = reply.actor;
        }
      }
    } else if (record.body !== undefined) {
      replyBody = record.body as string;
    }
    if (replyBody !== undefined) {
      replyBody = requireText(replyBody, 'reply', 20_000);
    }
    if (status === undefined && replyBody === undefined) {
      throw practiceV3Error(
        PracticeV3ErrorCode.INVALID_INPUT,
        'status or reply is required to update an issue'
      );
    }
    const requestHash = computeReceiptRequestHash({
      kind: 'update_issue',
      targetId: id,
      expectedVersion,
      payload: {
        expectedVersion,
        status: status ?? null,
        replyBody: replyBody ?? null,
        actor: replyBody !== undefined ? actor : null
      }
    });
    return this.runWriteSync(() => {
      const db = this.database();
      if (operationId) {
        const lookup = checkOperationReceipt(db, 'update_issue', operationId, requestHash);
        if (lookup.hit) {
          const current = this.readIssueById(id);
          if (current) {
            const [context] = this.assembleIssueContexts([current]);
            if (context) return context;
          }
        }
      }
      const issue = this.readIssueById(id);
      if (!issue) {
        throw practiceV3Error(PracticeV3ErrorCode.NOT_FOUND, 'issue not found', { issueId: id });
      }
      if (issue.version !== expectedVersion) {
        throw practiceV3Error(PracticeV3ErrorCode.VERSION_CONFLICT, 'issue version conflict', {
          issueId: id,
          expected: expectedVersion,
          current: issue.version
        });
      }
      const now = this.now();
      const nowIso = now.toISOString();
      const nextStatus: PracticeV3IssueStatus =
        status ??
        (replyBody !== undefined && issue.status === 'pending' ? 'answered' : issue.status);
      if (replyBody !== undefined) {
        db.prepare(
          `INSERT INTO practice_v3_issue_replies (id, issue_id, body, actor, created_at)
           VALUES (?, ?, ?, ?, ?)`
        ).run(newId('reply'), id, replyBody, actor, nowIso);
      }
      const cas = db
        .prepare(
          `UPDATE practice_v3_issues
           SET status = ?, version = version + 1, updated_at = ?
           WHERE id = ? AND version = ?`
        )
        .run(nextStatus, nowIso, id, expectedVersion);
      if (Number(cas.changes) < 1) {
        throw practiceV3Error(PracticeV3ErrorCode.VERSION_CONFLICT, 'issue version conflict', {
          issueId: id,
          expected: expectedVersion
        });
      }
      if (operationId) {
        saveOperationReceipt(db, {
          kind: 'update_issue',
          operationId,
          requestHash,
          summary: { issueId: id, status: nextStatus, version: issue.version + 1 },
          now
        });
      }
      const updated = this.readIssueById(id);
      if (!updated) throw new Error('issue disappeared after update');
      const [context] = this.assembleIssueContexts([updated]);
      if (!context) throw new Error('failed to assemble issue context');
      return context;
    });
  }

  // ---------------------------------------------------------------------------
  // Blackboard (心流黑板)
  // ---------------------------------------------------------------------------

  private readBlackboardBatchById(batchId: string): PracticeV3BlackboardBatch | null {
    const row = this.database()
      .prepare('SELECT * FROM practice_v3_blackboard_batches WHERE id = ?')
      .get(batchId) as Row | undefined;
    return row ? rowToBlackboardBatch(row) : null;
  }

  private readBlackboardBatchesFromDb(includeArchived: boolean): PracticeV3BlackboardBatch[] {
    const rows = this.database()
      .prepare(
        `SELECT * FROM practice_v3_blackboard_batches
         ${includeArchived ? '' : "WHERE status = 'active'"}
         ORDER BY sort_order ASC, created_at ASC, id ASC`
      )
      .all() as Row[];
    return rows.map((row) => rowToBlackboardBatch(row));
  }

  private readBlackboardCards(batchId: string): PracticeV3BlackboardCard[] {
    const rows = this.database()
      .prepare(
        `SELECT * FROM practice_v3_blackboard_cards
         WHERE batch_id = ?
         ORDER BY position ASC, created_at ASC, id ASC`
      )
      .all(batchId) as Row[];
    return rows.map((row) => rowToBlackboardCard(row));
  }

  private readCardViews(batchId: string): PracticeV3BlackboardCardView[] {
    const cards = this.readBlackboardCards(batchId);
    if (cards.length === 0) return [];
    const db = this.database();
    const questionIds = [...new Set(cards.map((card) => card.questionId))];
    const questions = this.readQuestionsByIds(questionIds);
    const issueIds = [
      ...new Set(cards.map((card) => card.issueId).filter((id): id is string => Boolean(id)))
    ];
    const issues = new Map<string, PracticeV3Issue>();
    if (issueIds.length > 0) {
      const placeholders = issueIds.map(() => '?').join(', ');
      const rows = db
        .prepare(`SELECT * FROM practice_v3_issues WHERE id IN (${placeholders})`)
        .all(...issueIds) as Row[];
      for (const row of rows) {
        const issue = rowToIssue(row);
        issues.set(issue.id, issue);
      }
    }
    const replies = this.readRepliesByIssue(issueIds);
    const questionPlaceholders = questionIds.map(() => '?').join(', ');
    const attemptRows = db
      .prepare(
        `SELECT pi.*, p.title AS paper_title, p.finished_at AS paper_finished_at,
                p.updated_at AS paper_updated_at, p.judged AS paper_judged
         FROM practice_v3_paper_items pi
         JOIN practice_v3_papers p ON p.id = pi.paper_id
         WHERE pi.question_id IN (${questionPlaceholders})
         ORDER BY COALESCE(p.finished_at, p.updated_at) DESC, p.created_at DESC,
                  p.id DESC, pi.position ASC`
      )
      .all(...questionIds) as Row[];
    const latestAttempt = new Map<string, PaperItemWithPaper>();
    const attemptsByPair = new Map<string, PaperItemWithPaper>();
    for (const row of attemptRows) {
      const item: PaperItemWithPaper = {
        ...this.mapPaperItemRow(row),
        paperTitle: stringOr(row.paper_title),
        paperMode: 'practice',
        paperFinishedAt: stringOrNull(row.paper_finished_at)
      };
      if (Number(row.paper_judged) === 1 && !latestAttempt.has(item.questionId))
        latestAttempt.set(item.questionId, item);
      attemptsByPair.set(`${item.paperId}\u241f${item.questionId}`, item);
    }
    const paperIds = [...new Set([...attemptsByPair.values()].map((attempt) => attempt.paperId))];
    const relations = {
      tags: this.readTagsByPaperQuestion(paperIds),
      notes: this.readNotesByPaperQuestion(paperIds),
      corrections: this.readCorrectionsByPaperQuestion(paperIds)
    };
    return cards.map((card) => {
      const issue = card.issueId ? (issues.get(card.issueId) ?? null) : null;
      const cardReplies = issue ? (replies.get(issue.id) ?? []) : [];
      const attemptRow = issue?.paperId
        ? attemptsByPair.get(`${issue.paperId}\u241f${card.questionId}`)
        : latestAttempt.get(card.questionId);
      let attempt: PracticeV3BlackboardAttempt | null = null;
      if (attemptRow) {
        const key = `${attemptRow.paperId}\u241f${card.questionId}`;
        const snapshot = parseSnapshotQuestion(attemptRow.snapshotJson, card.questionId);
        attempt = {
          paperId: attemptRow.paperId,
          paperTitle: attemptRow.paperTitle,
          paperFinishedAt: attemptRow.paperFinishedAt,
          snapshot: projectQuestion(snapshot, true),
          userAnswer: attemptRow.userAnswer,
          excludedOptions: [...attemptRow.excludedOptions],
          answerImages: [...attemptRow.answerImages],
          tags: (relations.tags.get(key) ?? []).map((tag) => ({ ...tag })),
          notes: (relations.notes.get(key) ?? []).map(({ toIssue: _toIssue, ...note }) => {
            void _toIssue;
            return note;
          }),
          autoVerdict: attemptRow.autoVerdict,
          effectiveVerdict: attemptRow.effectiveVerdict,
          gradingComment: attemptRow.gradingComment,
          updatedAt: attemptRow.updatedAt
        };
      }
      return {
        ...card,
        question: issue?.paperId
          ? attemptRow
            ? parseSnapshotQuestion(attemptRow.snapshotJson, card.questionId)
            : null
          : (questions.get(card.questionId) ?? null),
        attempt,
        issue,
        latestReply: cardReplies.length > 0 ? (cardReplies[cardReplies.length - 1] ?? null) : null,
        replyCount: cardReplies.length
      };
    });
  }

  private buildBlackboardViewForBatch(batchId: string): PracticeV3BlackboardView {
    return {
      batches: this.readBlackboardBatchesFromDb(true),
      currentBatchId: batchId,
      cards: this.readCardViews(batchId)
    };
  }

  getBlackboard(query?: PracticeV3BlackboardQuery): PracticeV3BlackboardView {
    return this.runReadSync(() => {
      const record = query ? assertRecord(query, 'blackboardQuery') : {};
      const batchId =
        record.batchId !== undefined ? requireText(record.batchId, 'batchId', 128) : undefined;
      const includeArchived = optionalBoolean(record.includeArchived, 'includeArchived') ?? false;
      let batches = this.readBlackboardBatchesFromDb(includeArchived);
      let currentBatchId: string | null = null;
      if (batchId) {
        const selected = this.readBlackboardBatchById(batchId);
        if (!selected) {
          throw practiceV3Error(PracticeV3ErrorCode.NOT_FOUND, 'blackboard batch not found', {
            batchId
          });
        }
        if (!batches.some((batch) => batch.id === selected.id)) {
          batches = [...batches, selected].sort((left, right) => {
            if (left.sortOrder !== right.sortOrder) return left.sortOrder - right.sortOrder;
            if (left.createdAt !== right.createdAt)
              return left.createdAt < right.createdAt ? -1 : 1;
            return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
          });
        }
        currentBatchId = batchId;
      } else {
        const active = this.readBlackboardBatchesFromDb(false);
        currentBatchId = active[0]?.id ?? null;
      }
      return {
        batches,
        currentBatchId,
        cards: currentBatchId ? this.readCardViews(currentBatchId) : []
      };
    });
  }

  private parseActorInput(value: unknown, field: string): PracticeV3Actor {
    if (value === 'agent' || value === 'user') return value;
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, `${field} must be agent or user`);
  }

  private cardMatchesSelectors(
    card: PracticeV3BlackboardCard,
    selectors: { cardIds: string[]; questionIds: string[]; issueIds: string[] }
  ): boolean {
    if (
      selectors.cardIds.length === 0 &&
      selectors.questionIds.length === 0 &&
      selectors.issueIds.length === 0
    ) {
      return true;
    }
    if (selectors.cardIds.includes(card.id)) return true;
    if (selectors.questionIds.includes(card.questionId)) return true;
    if (card.issueId && selectors.issueIds.includes(card.issueId)) return true;
    return false;
  }

  manageBlackboard(input: PracticeV3ManageBlackboardInput): PracticeV3ManageBlackboardResult {
    const record = assertRecord(input, 'blackboard');
    const action = record.action;
    if (
      typeof action !== 'string' ||
      !PRACTICE_V3_BLACKBOARD_ACTIONS.includes(action as PracticeV3BlackboardAction)
    ) {
      throw practiceV3Error(
        PracticeV3ErrorCode.INVALID_INPUT,
        'action must be create_batch, update_batch, archive_batch, pin, unpin, resolve_cards, clear_resolved or reorder'
      );
    }
    const typedAction = action as PracticeV3BlackboardAction;
    const operationId = parseOptionalOperationId(record.operationId);
    const batchId =
      record.batchId !== undefined ? requireText(record.batchId, 'batchId', 128) : undefined;
    const expectedVersion = optionalInteger(
      record.expectedVersion,
      'expectedVersion',
      1,
      1_000_000_000
    );
    const title = record.title !== undefined ? requireText(record.title, 'title', 200) : undefined;
    const summary =
      record.summary !== undefined
        ? (optionalText(record.summary, 'summary', 4000) ?? '')
        : undefined;
    const category =
      record.category !== undefined
        ? (optionalText(record.category, 'category', 100) ?? '')
        : undefined;
    const sortOrder = optionalInteger(record.sortOrder, 'sortOrder', 0, 1_000_000);
    const createdBy =
      record.createdBy !== undefined
        ? this.parseActorInput(record.createdBy, 'createdBy')
        : undefined;
    const pinnedBy =
      record.pinnedBy !== undefined ? this.parseActorInput(record.pinnedBy, 'pinnedBy') : undefined;
    let status: 'active' | 'archived' | undefined;
    if (record.status !== undefined) {
      if (record.status !== 'active' && record.status !== 'archived') {
        throw practiceV3Error(
          PracticeV3ErrorCode.INVALID_INPUT,
          'status must be active or archived'
        );
      }
      status = record.status;
    }
    const topLevelReopen =
      record.reopen !== undefined ? requireBoolean(record.reopen, 'reopen') : false;
    const topLevelOverwriteCompareNote =
      record.overwriteCompareNote !== undefined
        ? requireBoolean(record.overwriteCompareNote, 'overwriteCompareNote')
        : false;
    let pinItems:
      | Array<{
          questionId: string | null;
          issueId: string | null;
          position: number | null;
          compareNote: string | null;
          pinnedBy: PracticeV3Actor | null;
          reopen: boolean;
          overwriteCompareNote: boolean;
        }>
      | undefined;
    if (record.items !== undefined) {
      if (!Array.isArray(record.items)) {
        throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'items must be an array');
      }
      if (record.items.length === 0) {
        throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'items must not be empty');
      }
      if (record.items.length > PRACTICE_V3_MAX_PAPER_ITEMS) {
        throw practiceV3Error(
          PracticeV3ErrorCode.LIMIT_EXCEEDED,
          `at most ${PRACTICE_V3_MAX_PAPER_ITEMS} items may be pinned at once`
        );
      }
      pinItems = record.items.map((rawItem, index) => {
        const item = assertRecord(rawItem, `items[${index}]`);
        const questionId =
          item.questionId !== undefined ? requireText(item.questionId, 'questionId', 128) : null;
        const issueId =
          item.issueId !== undefined ? requireText(item.issueId, 'issueId', 128) : null;
        if (!questionId && !issueId) {
          throw practiceV3Error(
            PracticeV3ErrorCode.INVALID_INPUT,
            'each pinned item requires questionId or issueId'
          );
        }
        const position = optionalInteger(item.position, 'position', 0, 1_000_000_000) ?? null;
        let compareNote: string | null = null;
        if (item.compareNote !== undefined || item.summary !== undefined) {
          const rawNote = item.compareNote !== undefined ? item.compareNote : item.summary;
          compareNote = optionalText(rawNote, 'compareNote', 4000) ?? '';
        }
        const itemPinnedBy =
          item.pinnedBy !== undefined ? this.parseActorInput(item.pinnedBy, 'pinnedBy') : null;
        const reopen =
          item.reopen !== undefined ? requireBoolean(item.reopen, 'reopen') : topLevelReopen;
        const overwriteCompareNote =
          item.overwriteCompareNote !== undefined
            ? requireBoolean(item.overwriteCompareNote, 'overwriteCompareNote')
            : topLevelOverwriteCompareNote;
        return {
          questionId,
          issueId,
          position,
          compareNote,
          pinnedBy: itemPinnedBy,
          reopen,
          overwriteCompareNote
        };
      });
    }
    const cardIds =
      record.cardIds !== undefined
        ? normalizeStringList(record.cardIds, 'cardIds', { maxItems: 500, maxLength: 128 })
        : undefined;
    const questionIds =
      record.questionIds !== undefined
        ? normalizeStringList(record.questionIds, 'questionIds', { maxItems: 500, maxLength: 128 })
        : undefined;
    const issueIds =
      record.issueIds !== undefined
        ? normalizeStringList(record.issueIds, 'issueIds', { maxItems: 500, maxLength: 128 })
        : undefined;
    let orders: Array<{ cardId: string; position: number }> | undefined;
    if (record.orders !== undefined) {
      if (!Array.isArray(record.orders) || record.orders.length === 0) {
        throw practiceV3Error(
          PracticeV3ErrorCode.INVALID_INPUT,
          'orders must be a non-empty array'
        );
      }
      if (record.orders.length > 500) {
        throw practiceV3Error(PracticeV3ErrorCode.LIMIT_EXCEEDED, 'too many orders');
      }
      const seen = new Set<string>();
      orders = record.orders.map((rawOrder, index) => {
        const entry = assertRecord(rawOrder, `orders[${index}]`);
        const cardId = requireText(entry.cardId, 'orders[].cardId', 128);
        if (seen.has(cardId)) {
          throw practiceV3Error(
            PracticeV3ErrorCode.INVALID_INPUT,
            `duplicate order for card ${cardId}`
          );
        }
        seen.add(cardId);
        return {
          cardId,
          position: requireInteger(entry.position, 'orders[].position', 0, 1_000_000_000)
        };
      });
    }

    const requestHash = computeReceiptRequestHash({
      kind: 'manage_blackboard',
      targetId: batchId ?? null,
      expectedVersion: expectedVersion ?? null,
      payload: {
        action: typedAction,
        batchId: batchId ?? null,
        expectedVersion: expectedVersion ?? null,
        title: title ?? null,
        summary: summary ?? null,
        category: category ?? null,
        sortOrder: sortOrder ?? null,
        createdBy: createdBy ?? null,
        status: status ?? null,
        pinnedBy: pinnedBy ?? null,
        items: pinItems ?? null,
        cardIds: cardIds ?? null,
        questionIds: questionIds ?? null,
        issueIds: issueIds ?? null,
        orders: orders ?? null
      }
    });

    return this.runWriteSync(() => {
      const db = this.database();
      if (operationId) {
        const lookup = checkOperationReceipt(db, 'manage_blackboard', operationId, requestHash);
        if (lookup.hit) {
          const storedBatchId = stringOr(lookup.summary?.batchId);
          const batch = storedBatchId ? this.readBlackboardBatchById(storedBatchId) : null;
          if (batch) {
            return {
              view: this.buildBlackboardViewForBatch(batch.id),
              batch,
              affected: typeof lookup.summary?.affected === 'number' ? lookup.summary.affected : 0,
              replayed: true
            };
          }
        }
      }
      const now = this.now();
      const nowIso = now.toISOString();
      let targetBatchId = batchId ?? '';
      let affected = 0;

      if (typedAction === 'create_batch') {
        if (!title) {
          throw practiceV3Error(
            PracticeV3ErrorCode.INVALID_INPUT,
            'title is required for create_batch'
          );
        }
        const maxRow = db
          .prepare(
            'SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM practice_v3_blackboard_batches'
          )
          .get() as Row | undefined;
        const nextSort = Number(maxRow?.max_order ?? -1) + 1;
        targetBatchId = newId('batch');
        db.prepare(
          `INSERT INTO practice_v3_blackboard_batches
            (id, title, summary, category, sort_order, status, created_by, version,
             created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
        ).run(
          targetBatchId,
          title,
          summary ?? '',
          category ?? '',
          sortOrder ?? nextSort,
          status ?? 'active',
          createdBy ?? 'user',
          nowIso,
          nowIso
        );
        affected = 1;
        if (pinItems?.length) {
          const pinned = this.manageBlackboard({
            action: 'pin',
            batchId: targetBatchId,
            items: input.items
          });
          affected = pinned.affected;
        }
      } else {
        if (!batchId) {
          throw practiceV3Error(
            PracticeV3ErrorCode.INVALID_INPUT,
            `batchId is required for ${typedAction}`
          );
        }
        targetBatchId = batchId;
        const batch = this.readBlackboardBatchById(batchId);
        if (!batch) {
          throw practiceV3Error(PracticeV3ErrorCode.NOT_FOUND, 'blackboard batch not found', {
            batchId
          });
        }
        if (expectedVersion !== undefined && batch.version !== expectedVersion) {
          throw practiceV3Error(
            PracticeV3ErrorCode.VERSION_CONFLICT,
            'blackboard batch version conflict',
            {
              batchId,
              expected: expectedVersion,
              current: batch.version
            }
          );
        }
        if (typedAction === 'update_batch') {
          if (
            title === undefined &&
            summary === undefined &&
            category === undefined &&
            sortOrder === undefined &&
            status === undefined
          ) {
            throw practiceV3Error(
              PracticeV3ErrorCode.INVALID_INPUT,
              'update_batch requires at least one field to change'
            );
          }
          db.prepare(
            `UPDATE practice_v3_blackboard_batches
             SET title = ?, summary = ?, category = ?, sort_order = ?, status = ?,
                 version = version + 1, updated_at = ?
             WHERE id = ?`
          ).run(
            title ?? batch.title,
            summary ?? batch.summary,
            category ?? batch.category,
            sortOrder ?? batch.sortOrder,
            status ?? batch.status,
            nowIso,
            batchId
          );
          affected = 1;
        } else if (typedAction === 'archive_batch') {
          db.prepare(
            `UPDATE practice_v3_blackboard_batches
             SET status = 'archived', version = version + 1, updated_at = ?
             WHERE id = ?`
          ).run(nowIso, batchId);
          affected = 1;
        } else if (typedAction === 'pin') {
          if (batch.status !== 'active') {
            throw practiceV3Error(
              PracticeV3ErrorCode.CONFLICT,
              'cannot pin cards into an archived batch',
              { batchId }
            );
          }
          if (!pinItems || pinItems.length === 0) {
            throw practiceV3Error(
              PracticeV3ErrorCode.INVALID_INPUT,
              'pin requires a non-empty items array'
            );
          }
          const existingCards = this.readBlackboardCards(batchId);
          const byQuestion = new Map(existingCards.map((card) => [card.questionId, card]));
          let nextPosition =
            existingCards.reduce((max, card) => Math.max(max, card.position), -1) + 1;
          for (const item of pinItems) {
            let questionId: string;
            let issueId: string | null;
            if (item.issueId) {
              const issue = this.readIssueById(item.issueId);
              if (!issue) {
                throw practiceV3Error(PracticeV3ErrorCode.NOT_FOUND, 'issue not found', {
                  issueId: item.issueId
                });
              }
              if (item.questionId && item.questionId !== issue.questionId) {
                throw practiceV3Error(
                  PracticeV3ErrorCode.INVALID_INPUT,
                  'issueId does not belong to the supplied questionId'
                );
              }
              questionId = issue.questionId;
              issueId = issue.id;
            } else {
              if (!item.questionId) {
                throw practiceV3Error(
                  PracticeV3ErrorCode.INVALID_INPUT,
                  'pin item requires questionId or issueId'
                );
              }
              this.requireQuestionRow(item.questionId);
              questionId = item.questionId;
              issueId = byQuestion.get(questionId)?.issueId ?? null;
            }
            const existing = byQuestion.get(questionId);
            const position =
              item.position !== null
                ? item.position
                : existing
                  ? existing.position
                  : nextPosition++;
            const compareNote = existing
              ? item.compareNote !== null &&
                (item.overwriteCompareNote || item.compareNote.trim().length > 0)
                ? item.compareNote
                : existing.compareNote
              : (item.compareNote ?? '');
            const cardPinnedBy = item.pinnedBy ?? pinnedBy ?? existing?.pinnedBy ?? 'user';
            if (existing) {
              const nextResolvedAt = item.reopen ? null : existing.resolvedAt;
              db.prepare(
                `UPDATE practice_v3_blackboard_cards
                 SET issue_id = ?, position = ?, compare_note = ?, pinned_by = ?, resolved_at = ?
                 WHERE id = ?`
              ).run(issueId, position, compareNote, cardPinnedBy, nextResolvedAt, existing.id);
              existing.issueId = issueId;
              existing.position = position;
              existing.compareNote = compareNote;
              existing.pinnedBy = cardPinnedBy;
              existing.resolvedAt = nextResolvedAt;
            } else {
              const card: PracticeV3BlackboardCard = {
                id: newId('card'),
                batchId,
                issueId,
                questionId,
                position,
                compareNote,
                pinnedBy: cardPinnedBy,
                resolvedAt: null,
                createdAt: nowIso
              };
              db.prepare(
                `INSERT INTO practice_v3_blackboard_cards
                  (id, batch_id, issue_id, question_id, position, compare_note, pinned_by,
                   resolved_at, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`
              ).run(
                card.id,
                card.batchId,
                card.issueId,
                card.questionId,
                card.position,
                card.compareNote,
                card.pinnedBy,
                card.createdAt
              );
              byQuestion.set(questionId, card);
            }
          }
          db.prepare(
            `UPDATE practice_v3_blackboard_batches
             SET summary = ?, category = ?, sort_order = ?, version = version + 1, updated_at = ?
             WHERE id = ?`
          ).run(
            summary ?? batch.summary,
            category ?? batch.category,
            sortOrder ?? batch.sortOrder,
            nowIso,
            batchId
          );
          affected = pinItems.length;
        } else if (typedAction === 'unpin') {
          const selectors = {
            cardIds: cardIds ?? [],
            questionIds: questionIds ?? [],
            issueIds: issueIds ?? []
          };
          if (
            selectors.cardIds.length === 0 &&
            selectors.questionIds.length === 0 &&
            selectors.issueIds.length === 0
          ) {
            throw practiceV3Error(
              PracticeV3ErrorCode.INVALID_INPUT,
              'unpin requires cardIds, questionIds or issueIds'
            );
          }
          const cards = this.readBlackboardCards(batchId);
          const targets = cards.filter((card) => this.cardMatchesSelectors(card, selectors));
          for (const card of targets) {
            db.prepare(
              'DELETE FROM practice_v3_blackboard_cards WHERE id = ? AND batch_id = ?'
            ).run(card.id, batchId);
          }
          affected = targets.length;
          if (affected > 0) {
            db.prepare(
              `UPDATE practice_v3_blackboard_batches
               SET version = version + 1, updated_at = ?
               WHERE id = ?`
            ).run(nowIso, batchId);
          }
        } else if (typedAction === 'resolve_cards') {
          const selectors = {
            cardIds: cardIds ?? [],
            questionIds: questionIds ?? [],
            issueIds: issueIds ?? []
          };
          const cards = this.readBlackboardCards(batchId);
          const targets = cards.filter(
            (card) => card.resolvedAt === null && this.cardMatchesSelectors(card, selectors)
          );
          for (const card of targets) {
            db.prepare(
              `UPDATE practice_v3_blackboard_cards SET resolved_at = ?
               WHERE id = ? AND batch_id = ? AND resolved_at IS NULL`
            ).run(nowIso, card.id, batchId);
            if (card.issueId) {
              const issue = this.readIssueById(card.issueId);
              if (issue && issue.status !== 'resolved') {
                db.prepare(
                  `UPDATE practice_v3_issues
                   SET status = 'resolved', version = version + 1, updated_at = ?
                   WHERE id = ?`
                ).run(nowIso, issue.id);
              }
            }
          }
          affected = targets.length;
          if (affected > 0) {
            db.prepare(
              `UPDATE practice_v3_blackboard_batches
               SET version = version + 1, updated_at = ?
               WHERE id = ?`
            ).run(nowIso, batchId);
          }
        } else if (typedAction === 'clear_resolved') {
          const result = db
            .prepare(
              'DELETE FROM practice_v3_blackboard_cards WHERE batch_id = ? AND resolved_at IS NOT NULL'
            )
            .run(batchId);
          affected = Number(result.changes);
          if (affected > 0) {
            db.prepare(
              `UPDATE practice_v3_blackboard_batches
               SET version = version + 1, updated_at = ?
               WHERE id = ?`
            ).run(nowIso, batchId);
          }
        } else if (typedAction === 'reorder') {
          const cards = this.readBlackboardCards(batchId);
          const known = new Map(cards.map((card) => [card.id, card]));
          if (orders && orders.length > 0) {
            for (const order of orders) {
              if (!known.has(order.cardId)) {
                throw practiceV3Error(PracticeV3ErrorCode.NOT_FOUND, 'card not found in batch', {
                  cardId: order.cardId
                });
              }
            }
            for (const order of orders) {
              db.prepare(
                'UPDATE practice_v3_blackboard_cards SET position = ? WHERE id = ? AND batch_id = ?'
              ).run(order.position, order.cardId, batchId);
            }
            affected = orders.length;
          } else if (cardIds && cardIds.length > 0) {
            for (const cardId of cardIds) {
              if (!known.has(cardId)) {
                throw practiceV3Error(PracticeV3ErrorCode.NOT_FOUND, 'card not found in batch', {
                  cardId
                });
              }
            }
            const ordered = [...cardIds];
            for (const card of cards) {
              if (!ordered.includes(card.id)) ordered.push(card.id);
            }
            ordered.forEach((cardId, position) => {
              db.prepare(
                'UPDATE practice_v3_blackboard_cards SET position = ? WHERE id = ? AND batch_id = ?'
              ).run(position, cardId, batchId);
            });
            affected = ordered.length;
          } else {
            throw practiceV3Error(
              PracticeV3ErrorCode.INVALID_INPUT,
              'reorder requires orders or cardIds'
            );
          }
          if (affected > 0) {
            db.prepare(
              `UPDATE practice_v3_blackboard_batches
               SET version = version + 1, updated_at = ?
               WHERE id = ?`
            ).run(nowIso, batchId);
          }
        }
      }

      const updatedBatch = this.readBlackboardBatchById(targetBatchId);
      if (!updatedBatch) throw new Error('blackboard batch disappeared during manageBlackboard');
      if (operationId) {
        saveOperationReceipt(db, {
          kind: 'manage_blackboard',
          operationId,
          requestHash,
          summary: {
            action: typedAction,
            batchId: updatedBatch.id,
            affected,
            version: updatedBatch.version
          },
          now
        });
      }
      return {
        view: this.buildBlackboardViewForBatch(updatedBatch.id),
        batch: updatedBatch,
        affected,
        replayed: false
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Study sets
  // ---------------------------------------------------------------------------

  private readStudySetRow(id: string): PracticeV3StudySet | null {
    const row = this.database()
      .prepare('SELECT * FROM practice_v3_study_sets WHERE id = ?')
      .get(id) as Row | undefined;
    if (!row) return null;
    const mapped = rowToStudySet(row);
    return mapped;
  }

  private readStudySetMembers(studySetId: string): PracticeV3StudySetMember[] {
    const rows = this.database()
      .prepare(
        `SELECT * FROM practice_v3_study_set_members
         WHERE study_set_id = ?
         ORDER BY position ASC, question_id ASC`
      )
      .all(studySetId) as Row[];
    return rows.map((row) => rowToStudySetMember(row));
  }

  private buildStudySetView(studySet: PracticeV3StudySet): PracticeV3StudySetView {
    const members = this.readStudySetMembers(studySet.id);
    return { ...studySet, memberCount: members.length, members };
  }

  listStudySets(filter?: { includeArchived?: boolean }): PracticeV3StudySetListResult {
    return this.runReadSync(() => {
      const record = filter ? assertRecord(filter, 'studySetFilter') : {};
      const includeArchived = optionalBoolean(record.includeArchived, 'includeArchived') ?? false;
      const rows = this.database()
        .prepare(
          `SELECT * FROM practice_v3_study_sets
           ${includeArchived ? '' : 'WHERE archived = 0'}
           ORDER BY archived ASC, updated_at DESC, id ASC`
        )
        .all() as Row[];
      const items = rows.map((row) => this.buildStudySetView(rowToStudySet(row)));
      return { items, total: items.length };
    });
  }

  private allocateUniqueStudySetSlug(base: string, excludeId: string | null): string {
    const root = base || `set-${randomUUID().slice(0, 8)}`;
    let candidate = root;
    let suffix = 2;
    while (true) {
      const row = this.database()
        .prepare('SELECT id FROM practice_v3_study_sets WHERE slug = ? AND id != ?')
        .get(candidate, excludeId ?? '') as Row | undefined;
      if (!row) return candidate;
      candidate = `${root}-${suffix}`;
      suffix += 1;
    }
  }

  saveStudySet(input: PracticeV3SaveStudySetInput): PracticeV3StudySetView {
    const record = assertRecord(input, 'studySet');
    const operationId = parseOptionalOperationId(record.operationId);
    const id = record.id !== undefined ? requireText(record.id, 'id', 128) : undefined;
    const expectedVersion = optionalInteger(
      record.expectedVersion,
      'expectedVersion',
      1,
      1_000_000_000
    );
    let title: string | undefined;
    if (record.title !== undefined) {
      title = requireText(record.title, 'title', 200);
    }
    const description =
      record.description !== undefined
        ? (optionalText(record.description, 'description', 2000) ?? '')
        : undefined;
    let slug: string | undefined;
    if (record.slug !== undefined) {
      const rawSlug = requireText(record.slug, 'slug', 80);
      slug = normalizeSlug(rawSlug);
      if (!slug) {
        throw practiceV3Error(
          PracticeV3ErrorCode.INVALID_INPUT,
          'slug must contain letters or numbers'
        );
      }
    }
    const archived = optionalBoolean(record.archived, 'archived');
    let members: Array<{ questionId: string; reason: string }> | undefined;
    if (record.members !== undefined) {
      if (!Array.isArray(record.members)) {
        throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'members must be an array');
      }
      if (record.members.length > PRACTICE_V3_MAX_STUDY_SET_MEMBERS) {
        throw practiceV3Error(
          PracticeV3ErrorCode.LIMIT_EXCEEDED,
          `at most ${PRACTICE_V3_MAX_STUDY_SET_MEMBERS} members are allowed`
        );
      }
      const seen = new Set<string>();
      members = [];
      for (const rawMember of record.members) {
        const member = assertRecord(rawMember, 'member');
        const questionId = requireText(member.questionId, 'member.questionId', 128);
        if (seen.has(questionId)) continue;
        seen.add(questionId);
        members.push({
          questionId,
          reason: optionalText(member.reason, 'member.reason', 500) ?? ''
        });
      }
    } else if (record.questionIds !== undefined) {
      if (!Array.isArray(record.questionIds)) {
        throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'questionIds must be an array');
      }
      if (record.questionIds.length > PRACTICE_V3_MAX_STUDY_SET_MEMBERS) {
        throw practiceV3Error(
          PracticeV3ErrorCode.LIMIT_EXCEEDED,
          `at most ${PRACTICE_V3_MAX_STUDY_SET_MEMBERS} members are allowed`
        );
      }
      const seen = new Set<string>();
      members = [];
      for (const raw of record.questionIds) {
        const questionId = requireText(raw, 'questionIds[]', 128);
        if (seen.has(questionId)) continue;
        seen.add(questionId);
        members.push({ questionId, reason: '' });
      }
    }
    const requestHash = computeReceiptRequestHash({
      kind: 'save_study_set',
      targetId: id ?? null,
      expectedVersion: expectedVersion ?? null,
      payload: {
        id: id ?? null,
        slug: slug ?? null,
        title: title ?? null,
        description: description ?? null,
        archived: archived ?? null,
        members: members ?? null
      }
    });
    return this.runWriteSync(() => {
      const db = this.database();
      if (operationId) {
        const lookup = checkOperationReceipt(db, 'save_study_set', operationId, requestHash);
        if (lookup.hit) {
          const storedId = stringOr(lookup.summary?.studySetId);
          const existing = storedId ? this.readStudySetRow(storedId) : null;
          if (existing) return this.buildStudySetView(existing);
        }
      }
      if (members !== undefined && members.length > 0) {
        const questions = this.readQuestionsByIds(members.map((member) => member.questionId));
        const missing = members
          .map((member) => member.questionId)
          .filter((questionId) => !questions.has(questionId));
        if (missing.length > 0) {
          throw practiceV3Error(PracticeV3ErrorCode.NOT_FOUND, 'question not found', { missing });
        }
      }
      const nowIso = this.now().toISOString();
      let savedId: string;
      if (id) {
        const existing = this.readStudySetRow(id);
        if (!existing) {
          throw practiceV3Error(PracticeV3ErrorCode.NOT_FOUND, 'study set not found', {
            studySetId: id
          });
        }
        if (expectedVersion !== undefined && expectedVersion !== existing.version) {
          throw practiceV3Error(
            PracticeV3ErrorCode.VERSION_CONFLICT,
            'study set version conflict',
            {
              studySetId: id,
              expected: expectedVersion,
              current: existing.version
            }
          );
        }
        if (slug !== undefined) {
          const conflict = db
            .prepare('SELECT id FROM practice_v3_study_sets WHERE slug = ? AND id != ?')
            .get(slug, id) as Row | undefined;
          if (conflict) {
            throw practiceV3Error(PracticeV3ErrorCode.CONFLICT, 'study set slug already exists', {
              slug
            });
          }
        }
        const currentMembers = this.readStudySetMembers(id);
        let membersChanged = false;
        if (members !== undefined) {
          if (members.length !== currentMembers.length) {
            membersChanged = true;
          } else {
            for (let index = 0; index < members.length; index += 1) {
              const next = members[index];
              const current = currentMembers[index];
              if (
                !next ||
                !current ||
                next.questionId !== current.questionId ||
                next.reason !== current.reason
              ) {
                membersChanged = true;
                break;
              }
            }
          }
        }
        const nextTitle = title ?? existing.title;
        const nextDescription = description ?? existing.description;
        const nextSlug = slug ?? existing.slug;
        const nextArchived = archived ?? existing.archived;
        const changed =
          membersChanged ||
          nextTitle !== existing.title ||
          nextDescription !== existing.description ||
          nextSlug !== existing.slug ||
          nextArchived !== existing.archived;
        if (changed) {
          db.prepare(
            `UPDATE practice_v3_study_sets
             SET slug = ?, title = ?, description = ?, archived = ?,
                 version = version + 1, updated_at = ?
             WHERE id = ?`
          ).run(nextSlug, nextTitle, nextDescription, nextArchived ? 1 : 0, nowIso, id);
          if (members !== undefined) {
            db.prepare('DELETE FROM practice_v3_study_set_members WHERE study_set_id = ?').run(id);
            const insertMember = db.prepare(
              `INSERT INTO practice_v3_study_set_members
                (study_set_id, question_id, position, reason)
               VALUES (?, ?, ?, ?)`
            );
            members.forEach((member, position) => {
              insertMember.run(id, member.questionId, position, member.reason);
            });
          }
        }
        savedId = id;
      } else {
        if (!title) {
          throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'title is required');
        }
        let resolvedSlug: string;
        if (slug) {
          const conflict = db
            .prepare('SELECT id FROM practice_v3_study_sets WHERE slug = ?')
            .get(slug) as Row | undefined;
          if (conflict) {
            throw practiceV3Error(PracticeV3ErrorCode.CONFLICT, 'study set slug already exists', {
              slug
            });
          }
          resolvedSlug = slug;
        } else {
          resolvedSlug = this.allocateUniqueStudySetSlug(normalizeSlug(title), null);
        }
        savedId = newId('set');
        db.prepare(
          `INSERT INTO practice_v3_study_sets
            (id, slug, title, description, archived, version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?)`
        ).run(savedId, resolvedSlug, title, description ?? '', archived ? 1 : 0, nowIso, nowIso);
        if (members && members.length > 0) {
          const insertMember = db.prepare(
            `INSERT INTO practice_v3_study_set_members
              (study_set_id, question_id, position, reason)
             VALUES (?, ?, ?, ?)`
          );
          members.forEach((member, position) => {
            insertMember.run(savedId, member.questionId, position, member.reason);
          });
        }
      }
      if (operationId) {
        saveOperationReceipt(db, {
          kind: 'save_study_set',
          operationId,
          requestHash,
          summary: { studySetId: savedId },
          now: this.now()
        });
      }
      const saved = this.readStudySetRow(savedId);
      if (!saved) throw new Error('study set disappeared after save');
      return this.buildStudySetView(saved);
    });
  }

  // ---------------------------------------------------------------------------
  // Analytics
  // ---------------------------------------------------------------------------

  private normalizeAnalyticsBoundary(value: unknown, endOfDay: boolean): string {
    const text = requireText(value, endOfDay ? 'until' : 'since', 64);
    if (isValidStudyDay(text)) {
      const start = studyDayStartIso(text);
      return endOfDay ? new Date(new Date(start).getTime() + 86_400_000 - 1).toISOString() : start;
    }
    const parsed = new Date(text);
    if (Number.isNaN(parsed.getTime())) {
      throw practiceV3Error(
        PracticeV3ErrorCode.INVALID_INPUT,
        `${endOfDay ? 'until' : 'since'} must be a study day or ISO timestamp`
      );
    }
    return parsed.toISOString();
  }

  getAnalytics(filter?: PracticeV3AnalyticsFilter): PracticeV3AnalyticsResult {
    return this.runReadSync(() => {
      const record = filter ? assertRecord(filter, 'filter') : {};
      const subjectFilter = (optionalText(record.subject, 'subject', 120) ?? '').trim();
      const moduleFilter = (optionalText(record.module, 'module', 200) ?? '').trim();
      const chapterFilter = (optionalText(record.chapter, 'chapter', 200) ?? '').trim();
      const topicFilter = (optionalText(record.topic, 'topic', 200) ?? '').trim();
      const since =
        hasOwn(record, 'since') && record.since !== undefined
          ? this.normalizeAnalyticsBoundary(record.since, false)
          : null;
      const until =
        hasOwn(record, 'until') && record.until !== undefined
          ? this.normalizeAnalyticsBoundary(record.until, true)
          : null;
      const now = this.now();
      const db = this.database();

      interface Taxonomy {
        subject: string;
        module: string;
        chapter: string;
        topic: string;
      }

      const matchesTaxonomy = (value: Taxonomy): boolean => {
        if (subjectFilter && value.subject !== subjectFilter) return false;
        if (moduleFilter && value.module !== moduleFilter) return false;
        if (chapterFilter && value.chapter !== chapterFilter) return false;
        if (topicFilter && value.topic !== topicFilter) return false;
        return true;
      };

      const questionRows = db.prepare('SELECT * FROM practice_v3_questions').all() as Row[];
      const allQuestions = questionRows.map((row) => rowToQuestion(row));
      const liveById = new Map(allQuestions.map((question) => [question.id, question]));
      const scopedQuestions = allQuestions.filter((question) =>
        matchesTaxonomy({
          subject: question.subject,
          module: question.module,
          chapter: question.chapter,
          topic: question.topic
        })
      );

      interface ScopedAttempt extends Taxonomy {
        paperId: string;
        questionId: string;
        verdict: PracticeV3Verdict | null;
      }

      const itemRows = db
        .prepare(
          `SELECT pi.paper_id, pi.question_id, pi.snapshot_json, pi.effective_verdict,
                  p.finished_at, p.updated_at AS paper_updated_at
           FROM practice_v3_paper_items pi
           JOIN practice_v3_papers p ON p.id = pi.paper_id
           WHERE p.judged = 1`
        )
        .all() as Row[];
      const scopedAttempts: ScopedAttempt[] = [];
      for (const row of itemRows) {
        const paperTime = stringOrNull(row.finished_at) ?? stringOrNull(row.paper_updated_at) ?? '';
        if (since && paperTime < since) continue;
        if (until && paperTime > until) continue;
        const questionId = stringOr(row.question_id);
        const snapshot = parseSnapshotQuestion(stringOr(row.snapshot_json), questionId);
        const live = liveById.get(questionId);
        const taxonomy: Taxonomy = {
          subject: snapshot.subject || live?.subject || '',
          module: snapshot.module || live?.module || '',
          chapter: snapshot.chapter || live?.chapter || '',
          topic: snapshot.topic || live?.topic || ''
        };
        if (!matchesTaxonomy(taxonomy)) continue;
        scopedAttempts.push({
          paperId: stringOr(row.paper_id),
          questionId,
          verdict: toVerdict(row.effective_verdict),
          ...taxonomy
        });
      }

      const tagRows = db
        .prepare('SELECT id, key, label, archived FROM practice_v3_tags')
        .all() as Row[];
      const allTags = tagRows.map((row) => ({
        id: stringOr(row.id),
        key: stringOr(row.key),
        label: stringOr(row.label),
        archived: booleanFromDb(row.archived)
      }));
      const paperIds = [...new Set(scopedAttempts.map((attempt) => attempt.paperId))];
      const tagsByPair = new Map<
        string,
        Array<{ id: string; key: string; label: string; archived: boolean }>
      >();
      if (paperIds.length > 0) {
        const placeholders = paperIds.map(() => '?').join(', ');
        const attemptTagRows = db
          .prepare(
            `SELECT at.paper_id, at.question_id, t.id, t.key, t.label, t.archived
             FROM practice_v3_attempt_tags at
             JOIN practice_v3_tags t ON t.id = at.tag_id
             WHERE at.paper_id IN (${placeholders})
             ORDER BY at.paper_id, at.question_id, t.id`
          )
          .all(...paperIds) as Row[];
        for (const row of attemptTagRows) {
          const key = `${stringOr(row.paper_id)}\u241f${stringOr(row.question_id)}`;
          const list = tagsByPair.get(key) ?? [];
          const tagId = stringOr(row.id);
          if (!list.some((tag) => tag.id === tagId)) {
            list.push({
              id: tagId,
              key: stringOr(row.key),
              label: stringOr(row.label),
              archived: booleanFromDb(row.archived)
            });
          }
          tagsByPair.set(key, list);
        }
      }

      interface GroupAccumulator {
        dimension: 'subject' | 'topic' | 'tag';
        key: string;
        label: string;
        id?: string;
        correct: number;
        incorrect: number;
        partial: number;
        judgedAttempts: number;
        questions: Set<string>;
      }

      const subjectGroups = new Map<string, GroupAccumulator>();
      const topicGroups = new Map<string, GroupAccumulator>();
      const tagGroups = new Map<string, GroupAccumulator>();
      const ensureGroup = (
        map: Map<string, GroupAccumulator>,
        dimension: GroupAccumulator['dimension'],
        key: string,
        label: string,
        id?: string
      ): GroupAccumulator => {
        let group = map.get(key);
        if (!group) {
          group = {
            dimension,
            key,
            label,
            ...(id ? { id } : {}),
            correct: 0,
            incorrect: 0,
            partial: 0,
            judgedAttempts: 0,
            questions: new Set<string>()
          };
          map.set(key, group);
        }
        return group;
      };
      for (const question of scopedQuestions) {
        const subjectKey = question.subject || '(none)';
        ensureGroup(subjectGroups, 'subject', subjectKey, question.subject || '未分类');
        const topicKey = question.topic || '(none)';
        ensureGroup(topicGroups, 'topic', topicKey, question.topic || '未分类');
      }
      for (const tag of allTags) {
        if (!tag.archived) {
          ensureGroup(tagGroups, 'tag', tag.key, tag.label, tag.id);
        }
      }

      let correct = 0;
      let incorrect = 0;
      let partial = 0;
      let pending = 0;
      let skipped = 0;
      for (const attempt of scopedAttempts) {
        const verdict = attempt.verdict;
        if (verdict === 'pending') {
          pending += 1;
          continue;
        }
        if (verdict === 'skipped') {
          skipped += 1;
          continue;
        }
        if (verdict !== 'correct' && verdict !== 'incorrect' && verdict !== 'partial') continue;
        if (verdict === 'correct') correct += 1;
        else if (verdict === 'incorrect') incorrect += 1;
        else partial += 1;
        const subjectKey = attempt.subject || '(none)';
        const subject = ensureGroup(
          subjectGroups,
          'subject',
          subjectKey,
          attempt.subject || '未分类'
        );
        const topicKey = attempt.topic || '(none)';
        const topic = ensureGroup(topicGroups, 'topic', topicKey, attempt.topic || '未分类');
        const groups = [subject, topic];
        const pairKey = `${attempt.paperId}\u241f${attempt.questionId}`;
        for (const tag of tagsByPair.get(pairKey) ?? []) {
          const group = ensureGroup(tagGroups, 'tag', tag.key, tag.label, tag.id);
          groups.push(group);
        }
        for (const group of groups) {
          group.judgedAttempts += 1;
          group.questions.add(attempt.questionId);
          if (verdict === 'correct') group.correct += 1;
          else if (verdict === 'incorrect') group.incorrect += 1;
          else group.partial += 1;
        }
      }

      const finalize = (group: GroupAccumulator): PracticeV3AnalyticsGroup => {
        const failed = group.incorrect + group.partial;
        const failureRate =
          group.judgedAttempts > 0 ? roundTo(failed / group.judgedAttempts, 4) : null;
        const distinctQuestions = group.questions.size;
        const sampleSufficient =
          group.judgedAttempts >= PRACTICE_V3_WEAK_MIN_JUDGED_ATTEMPTS &&
          distinctQuestions >= PRACTICE_V3_WEAK_MIN_DISTINCT_QUESTIONS;
        const weakness: PracticeV3AnalyticsGroup['weakness'] = !sampleSufficient
          ? 'insufficient_sample'
          : (failureRate ?? 0) >= PRACTICE_V3_WEAK_FAILURE_RATE
            ? 'weak'
            : 'stable';
        return {
          dimension: group.dimension,
          key: group.key,
          label: group.label,
          ...(group.id ? { id: group.id } : {}),
          judgedAttempts: group.judgedAttempts,
          distinctQuestions,
          correct: group.correct,
          incorrect: group.incorrect,
          partial: group.partial,
          failed,
          failureRate,
          sampleSufficient,
          weakness
        };
      };
      const weaknessRank: Record<PracticeV3AnalyticsGroup['weakness'], number> = {
        weak: 0,
        stable: 1,
        insufficient_sample: 2
      };
      const compareGroups = (
        left: PracticeV3AnalyticsGroup,
        right: PracticeV3AnalyticsGroup
      ): number => {
        if (weaknessRank[left.weakness] !== weaknessRank[right.weakness]) {
          return weaknessRank[left.weakness] - weaknessRank[right.weakness];
        }
        if (right.judgedAttempts !== left.judgedAttempts) {
          return right.judgedAttempts - left.judgedAttempts;
        }
        const leftRate = left.failureRate ?? -1;
        const rightRate = right.failureRate ?? -1;
        if (rightRate !== leftRate) return rightRate - leftRate;
        if (left.dimension !== right.dimension) return left.dimension < right.dimension ? -1 : 1;
        return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
      };
      const bySubject = [...subjectGroups.values()].map(finalize).sort(compareGroups);
      const byTopic = [...topicGroups.values()].map(finalize).sort(compareGroups);
      const byTag = [...tagGroups.values()].map(finalize).sort(compareGroups);
      const weakDiagnostics = [...bySubject, ...byTopic, ...byTag]
        .filter((group) => group.weakness === 'weak')
        .sort((left, right) => {
          const leftRate = left.failureRate ?? 0;
          const rightRate = right.failureRate ?? 0;
          if (rightRate !== leftRate) return rightRate - leftRate;
          if (right.judgedAttempts !== left.judgedAttempts) {
            return right.judgedAttempts - left.judgedAttempts;
          }
          if (right.distinctQuestions !== left.distinctQuestions) {
            return right.distinctQuestions - left.distinctQuestions;
          }
          if (left.dimension !== right.dimension) return left.dimension < right.dimension ? -1 : 1;
          return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
        });

      const judgedAttempts = correct + incorrect + partial;
      return {
        generatedAt: now.toISOString(),
        overall: {
          totalQuestions: scopedQuestions.length,
          activeQuestions: scopedQuestions.filter((question) => question.status !== 'archived')
            .length,
          archivedQuestions: scopedQuestions.filter((question) => question.status === 'archived')
            .length,
          judgedAttempts,
          correct,
          incorrect,
          partial,
          failed: incorrect + partial,
          failureRate:
            judgedAttempts > 0 ? roundTo((incorrect + partial) / judgedAttempts, 4) : null,
          pending,
          skipped
        },
        bySubject,
        byTopic,
        byTag,
        weakDiagnostics,
        sampleThresholds: {
          minJudgedAttempts: PRACTICE_V3_WEAK_MIN_JUDGED_ATTEMPTS,
          minDistinctQuestions: PRACTICE_V3_WEAK_MIN_DISTINCT_QUESTIONS,
          weakFailureRate: PRACTICE_V3_WEAK_FAILURE_RATE
        }
      };
    });
  }
}
