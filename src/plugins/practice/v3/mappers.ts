import {
  PRACTICE_V3_QUESTION_TYPES,
  PRACTICE_V3_VERDICTS,
  type PracticeV3Actor,
  type PracticeV3AttemptNote,
  type PracticeV3BlackboardBatch,
  type PracticeV3BlackboardBatchStatus,
  type PracticeV3BlackboardCard,
  type PracticeV3Correction,
  type PracticeV3DecidedVerdict,
  type PracticeV3Issue,
  type PracticeV3IssueReply,
  type PracticeV3IssueSourceKind,
  type PracticeV3IssueStatus,
  type PracticeV3NoteKind,
  type PracticeV3Paper,
  type PracticeV3PaperMode,
  type PracticeV3Question,
  type PracticeV3QuestionProjection,
  type PracticeV3QuestionRevision,
  type PracticeV3QuestionStatus,
  type PracticeV3QuestionType,
  type PracticeV3ReviewEvent,
  type PracticeV3ReviewEventType,
  type PracticeV3ReviewLastResult,
  type PracticeV3ReviewScheduleEntry,
  type PracticeV3SourceAnchor,
  type PracticeV3SourceFilter,
  type PracticeV3StudySet,
  type PracticeV3StudySetMember,
  type PracticeV3Tag,
  type PracticeV3TagSource,
  type PracticeV3TimingCoverage,
  type PracticeV3Verdict
} from '../../../shared/practiceV3Contract';
import { isRecord, type Row } from './domain';

export function stringOr(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

export function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

export function numberOr(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function booleanFromDb(value: unknown): boolean {
  return Number(value) === 1;
}

export function parseJsonArray(raw: unknown): unknown[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function parseStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === 'string');
  }
  return parseJsonArray(raw).filter((item): item is string => typeof item === 'string');
}

export function parseNumberArray(raw: unknown): number[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => Number(item)).filter((item) => Number.isInteger(item) && item >= 0);
  }
  return parseJsonArray(raw)
    .map((item) => Number(item))
    .filter((item) => Number.isInteger(item) && item >= 0);
}

export function parseSourceAnchor(raw: unknown): PracticeV3SourceAnchor | null {
  const parsed =
    typeof raw === 'string'
      ? (() => {
          try {
            return JSON.parse(raw) as unknown;
          } catch {
            return null;
          }
        })()
      : raw;
  return isRecord(parsed) ? (parsed as PracticeV3SourceAnchor) : null;
}

export function toQuestionType(value: unknown): PracticeV3QuestionType {
  return typeof value === 'string' &&
    PRACTICE_V3_QUESTION_TYPES.includes(value as PracticeV3QuestionType)
    ? (value as PracticeV3QuestionType)
    : 'single';
}

export function toQuestionStatus(value: unknown): PracticeV3QuestionStatus {
  return value === 'reviewed' || value === 'archived' || value === 'pending' ? value : 'pending';
}

export function toVerdict(value: unknown): PracticeV3Verdict | null {
  return typeof value === 'string' && PRACTICE_V3_VERDICTS.includes(value as PracticeV3Verdict)
    ? (value as PracticeV3Verdict)
    : null;
}

export function toDecidedVerdict(value: unknown): PracticeV3DecidedVerdict | null {
  return value === 'correct' || value === 'incorrect' || value === 'partial' ? value : null;
}

export function toPaperMode(value: unknown): PracticeV3PaperMode {
  return value === 'blackboard_batch' || value === 'study_set' ? value : 'practice';
}

export function toTimingCoverage(value: unknown): PracticeV3TimingCoverage {
  return value === 'partial' ? 'partial' : 'full';
}

export function toTagSource(value: unknown): PracticeV3TagSource {
  return value === 'agent' || value === 'auto_dwell' ? value : 'user';
}

export function toNoteKind(value: unknown): PracticeV3NoteKind {
  return value === 'summary' || value === 'selection' ? value : 'note';
}

export function toActor(value: unknown, fallback: PracticeV3Actor = 'user'): PracticeV3Actor {
  return value === 'agent' || value === 'user' ? value : fallback;
}

export function toIssueStatus(value: unknown): PracticeV3IssueStatus {
  return value === 'answered' || value === 'resolved' ? value : 'pending';
}

export function toIssueSourceKind(value: unknown): PracticeV3IssueSourceKind {
  if (value === 'auto_wrong' || value === 'user_note' || value === 'agent') return value;
  return 'manual';
}

export function toBlackboardStatus(value: unknown): PracticeV3BlackboardBatchStatus {
  return value === 'archived' ? 'archived' : 'active';
}

export function toReviewEventType(value: unknown): PracticeV3ReviewEventType {
  if (
    value === 'reset' ||
    value === 'graduated' ||
    value === 'rescheduled' ||
    value === 'removed'
  ) {
    return value;
  }
  return 'created';
}

export function toReviewLastResult(value: unknown): PracticeV3ReviewLastResult {
  if (value === 'manual') return 'manual';
  return toVerdict(value);
}

export function rowToQuestion(row: Row): PracticeV3Question {
  return {
    id: stringOr(row.id),
    subject: stringOr(row.subject),
    type: toQuestionType(row.type),
    stem: stringOr(row.stem),
    options: parseStringArray(row.options_json),
    answer: stringOr(row.answer),
    analysis: stringOr(row.analysis),
    module: stringOr(row.module),
    chapter: stringOr(row.chapter),
    topic: stringOr(row.topic),
    source: stringOr(row.source),
    sourceAnchor: parseSourceAnchor(row.source_anchor_json),
    images: parseStringArray(row.images_json),
    difficulty: Math.max(0, Math.min(5, Math.floor(numberOr(row.difficulty, 0)))),
    status: toQuestionStatus(row.status),
    contentRevision: Math.max(1, Math.floor(numberOr(row.content_revision, 1))),
    dedupeKey: stringOr(row.dedupe_key),
    createdAt: stringOr(row.created_at),
    updatedAt: stringOr(row.updated_at)
  };
}

/** Snapshot JSON stores the camel-cased API question shape frozen at creation time. */
export function snapshotToQuestion(raw: Row, fallbackId = ''): PracticeV3Question {
  const type = toQuestionType(raw.type);
  const options = Array.isArray(raw.options)
    ? raw.options.filter((item): item is string => typeof item === 'string')
    : parseStringArray(raw.options);
  const images = Array.isArray(raw.images)
    ? raw.images.filter((item): item is string => typeof item === 'string')
    : parseStringArray(raw.images);
  const revisionRaw = Number(raw.contentRevision);
  return {
    id: stringOr(raw.id, fallbackId),
    subject: stringOr(raw.subject),
    type,
    stem: stringOr(raw.stem),
    options,
    answer: stringOr(raw.answer),
    analysis: stringOr(raw.analysis),
    module: stringOr(raw.module),
    chapter: stringOr(raw.chapter),
    topic: stringOr(raw.topic),
    source: stringOr(raw.source),
    sourceAnchor: parseSourceAnchor(raw.sourceAnchor),
    images,
    difficulty: Math.max(0, Math.min(5, Math.floor(numberOr(raw.difficulty, 0)))),
    status: toQuestionStatus(raw.status),
    contentRevision: Math.max(1, Math.floor(Number.isFinite(revisionRaw) ? revisionRaw : 1)),
    dedupeKey: stringOr(raw.dedupeKey),
    createdAt: stringOr(raw.createdAt),
    updatedAt: stringOr(raw.updatedAt)
  };
}

export function rowToQuestionRevision(row: Row): PracticeV3QuestionRevision {
  const snapshotRaw = typeof row.snapshot_json === 'string' ? row.snapshot_json : '{}';
  let snapshot: PracticeV3Question;
  try {
    const parsed: unknown = JSON.parse(snapshotRaw);
    snapshot = isRecord(parsed)
      ? snapshotToQuestion(parsed, stringOr(row.question_id))
      : snapshotToQuestion({}, stringOr(row.question_id));
  } catch {
    snapshot = snapshotToQuestion({}, stringOr(row.question_id));
  }
  return {
    id: stringOr(row.id),
    questionId: stringOr(row.question_id),
    revision: Math.max(1, Math.floor(numberOr(row.revision, 1))),
    snapshot,
    changedFields: parseStringArray(row.changed_fields_json),
    reason: stringOr(row.reason),
    createdAt: stringOr(row.created_at)
  };
}

export function parseSourceFilter(raw: unknown): PracticeV3SourceFilter {
  const parsed =
    typeof raw === 'string'
      ? (() => {
          try {
            return JSON.parse(raw) as unknown;
          } catch {
            return null;
          }
        })()
      : raw;
  if (!isRecord(parsed)) return { source: 'custom' };
  const source = parsed.source;
  const filter: PracticeV3SourceFilter = {
    source:
      source === 'due' ||
      source === 'scheduled' ||
      source === 'fresh' ||
      source === 'mastered' ||
      source === 'all' ||
      source === 'blackboard_batch' ||
      source === 'study_set' ||
      source === 'custom'
        ? source
        : 'custom'
  };
  if (typeof parsed.count === 'number') filter.count = parsed.count;
  if (typeof parsed.budgetSeconds === 'number') filter.budgetSeconds = parsed.budgetSeconds;
  if (typeof parsed.subject === 'string') filter.subject = parsed.subject;
  if (typeof parsed.module === 'string') filter.module = parsed.module;
  if (typeof parsed.chapter === 'string') filter.chapter = parsed.chapter;
  if (typeof parsed.topic === 'string') filter.topic = parsed.topic;
  if (Array.isArray(parsed.types)) {
    filter.types = parsed.types.filter(
      (item): item is PracticeV3QuestionType =>
        typeof item === 'string' &&
        PRACTICE_V3_QUESTION_TYPES.includes(item as PracticeV3QuestionType)
    );
  }
  if (typeof parsed.studySetId === 'string') filter.studySetId = parsed.studySetId;
  if (typeof parsed.blackboardBatchId === 'string') {
    filter.blackboardBatchId = parsed.blackboardBatchId;
  }
  if (Array.isArray(parsed.questionIds)) {
    filter.questionIds = parsed.questionIds.filter(
      (item): item is string => typeof item === 'string'
    );
  }
  if (typeof parsed.shuffle === 'boolean') filter.shuffle = parsed.shuffle;
  if (typeof parsed.title === 'string') filter.title = parsed.title;
  return filter;
}

export function rowToPaper(row: Row): PracticeV3Paper {
  return {
    id: stringOr(row.id),
    title: stringOr(row.title),
    mode: toPaperMode(row.mode),
    sourceFilter: parseSourceFilter(row.source_filter_json),
    blackboardBatchId: stringOrNull(row.blackboard_batch_id),
    judged: booleanFromDb(row.judged),
    draftVersion: Math.max(0, Math.floor(numberOr(row.draft_version, 0))),
    score: Math.max(0, Math.floor(numberOr(row.score, 0))),
    totalScore: Math.max(0, Math.floor(numberOr(row.total_score, 0))),
    startedAt: stringOr(row.started_at),
    finishedAt: stringOrNull(row.finished_at),
    createdAt: stringOr(row.created_at),
    updatedAt: stringOr(row.updated_at)
  };
}

export function rowToReviewSchedule(row: Row): PracticeV3ReviewScheduleEntry {
  return {
    questionId: stringOr(row.question_id),
    dueAt: stringOr(row.due_at),
    lastResult: toReviewLastResult(row.last_result),
    wrongCount: Math.max(0, Math.floor(numberOr(row.wrong_count, 0))),
    updatedAt: stringOr(row.updated_at)
  };
}

export function rowToReviewEvent(row: Row): PracticeV3ReviewEvent {
  return {
    id: stringOr(row.id),
    questionId: stringOr(row.question_id),
    event: toReviewEventType(row.event),
    dueAt: stringOrNull(row.due_at),
    paperId: stringOrNull(row.paper_id),
    reason: stringOr(row.reason),
    createdAt: stringOr(row.created_at)
  };
}

export function rowToTag(row: Row): PracticeV3Tag {
  return {
    id: stringOr(row.id),
    key: stringOr(row.key),
    label: stringOr(row.label),
    color: stringOr(row.color, '#64748b'),
    shortcut: stringOr(row.shortcut),
    builtin: booleanFromDb(row.builtin),
    archived: booleanFromDb(row.archived),
    createdAt: stringOr(row.created_at)
  };
}

export function rowToAttemptNote(row: Row): PracticeV3AttemptNoteRow {
  return {
    id: stringOr(row.id),
    paperId: stringOr(row.paper_id),
    questionId: stringOr(row.question_id),
    kind: toNoteKind(row.kind),
    quoteText: stringOr(row.quote_text),
    body: stringOr(row.body),
    issueId: stringOrNull(row.issue_id),
    actor: toActor(row.actor),
    archived: booleanFromDb(row.archived),
    toIssue: booleanFromDb(row.to_issue),
    createdAt: stringOr(row.created_at),
    updatedAt: stringOr(row.updated_at)
  };
}

export interface PracticeV3AttemptNoteRow extends PracticeV3AttemptNote {
  toIssue: boolean;
}

export function rowToCorrection(row: Row): PracticeV3Correction {
  return {
    id: stringOr(row.id),
    paperId: stringOr(row.paper_id),
    questionId: stringOr(row.question_id),
    revision: Math.max(1, Math.floor(numberOr(row.revision, 1))),
    expectedResult: toDecidedVerdict(row.expected_result) ?? 'incorrect',
    correctedResult: toDecidedVerdict(row.corrected_result) ?? 'correct',
    reason: stringOr(row.reason),
    operator: stringOr(row.operator, 'agent'),
    createdAt: stringOr(row.created_at)
  };
}

export function rowToIssue(row: Row): PracticeV3Issue {
  return {
    id: stringOr(row.id),
    questionId: stringOr(row.question_id),
    paperId: stringOrNull(row.paper_id),
    questionText: stringOr(row.question_text),
    quoteText: stringOr(row.quote_text),
    sourceKind: toIssueSourceKind(row.source_kind),
    status: toIssueStatus(row.status),
    version: Math.max(1, Math.floor(numberOr(row.version, 1))),
    createdAt: stringOr(row.created_at),
    updatedAt: stringOr(row.updated_at)
  };
}

export function rowToIssueReply(row: Row): PracticeV3IssueReply {
  return {
    id: stringOr(row.id),
    issueId: stringOr(row.issue_id),
    body: stringOr(row.body),
    actor: toActor(row.actor, 'agent'),
    createdAt: stringOr(row.created_at)
  };
}

export function rowToStudySet(row: Row): PracticeV3StudySet {
  return {
    id: stringOr(row.id),
    slug: stringOr(row.slug),
    title: stringOr(row.title),
    description: stringOr(row.description),
    archived: booleanFromDb(row.archived),
    version: Math.max(1, Math.floor(numberOr(row.version, 1))),
    createdAt: stringOr(row.created_at),
    updatedAt: stringOr(row.updated_at)
  };
}

export function rowToStudySetMember(row: Row): PracticeV3StudySetMember {
  return {
    studySetId: stringOr(row.study_set_id),
    questionId: stringOr(row.question_id),
    position: Math.max(0, Math.floor(numberOr(row.position, 0))),
    reason: stringOr(row.reason)
  };
}

export function rowToBlackboardBatch(row: Row): PracticeV3BlackboardBatch {
  return {
    id: stringOr(row.id),
    title: stringOr(row.title),
    summary: stringOr(row.summary),
    category: stringOr(row.category),
    sortOrder: Math.floor(numberOr(row.sort_order, 0)),
    status: toBlackboardStatus(row.status),
    createdBy: toActor(row.created_by, 'user'),
    version: Math.max(1, Math.floor(numberOr(row.version, 1))),
    createdAt: stringOr(row.created_at),
    updatedAt: stringOr(row.updated_at)
  };
}

export function rowToBlackboardCard(row: Row): PracticeV3BlackboardCard {
  return {
    id: stringOr(row.id),
    batchId: stringOr(row.batch_id),
    issueId: stringOrNull(row.issue_id),
    questionId: stringOr(row.question_id),
    position: Math.floor(numberOr(row.position, 0)),
    compareNote: stringOr(row.compare_note),
    pinnedBy: toActor(row.pinned_by, 'user'),
    resolvedAt: stringOrNull(row.resolved_at),
    createdAt: stringOr(row.created_at)
  };
}

export function parseSnapshotQuestion(raw: unknown, fallbackId: string): PracticeV3Question {
  const parsed =
    typeof raw === 'string'
      ? (() => {
          try {
            return JSON.parse(raw) as unknown;
          } catch {
            return null;
          }
        })()
      : raw;
  if (!isRecord(parsed)) {
    return snapshotToQuestion({}, fallbackId);
  }
  return snapshotToQuestion(parsed, fallbackId);
}

/** Removes answer/analysis keys entirely (not just setting them to undefined). */
export function projectQuestion(
  question: PracticeV3Question,
  includeAnswers: boolean
): PracticeV3QuestionProjection {
  const projection: PracticeV3QuestionProjection = {
    id: question.id,
    subject: question.subject,
    type: question.type,
    stem: question.stem,
    options: [...question.options],
    module: question.module,
    chapter: question.chapter,
    topic: question.topic,
    source: question.source,
    sourceAnchor: question.sourceAnchor ? { ...question.sourceAnchor } : null,
    images: [...question.images],
    difficulty: question.difficulty,
    status: question.status,
    contentRevision: question.contentRevision,
    dedupeKey: question.dedupeKey,
    createdAt: question.createdAt,
    updatedAt: question.updatedAt
  };
  if (includeAnswers) {
    projection.answer = question.answer;
    projection.analysis = question.analysis;
  }
  return projection;
}

export function countVerdicts(
  entries: ReadonlyArray<{ effectiveVerdict: PracticeV3Verdict | null }>
): {
  total: number;
  correct: number;
  incorrect: number;
  partial: number;
  pending: number;
  skipped: number;
  unanswered: number;
} {
  const counts = {
    total: entries.length,
    correct: 0,
    incorrect: 0,
    partial: 0,
    pending: 0,
    skipped: 0,
    unanswered: 0
  };
  for (const entry of entries) {
    if (entry.effectiveVerdict === 'correct') counts.correct += 1;
    else if (entry.effectiveVerdict === 'incorrect') counts.incorrect += 1;
    else if (entry.effectiveVerdict === 'partial') counts.partial += 1;
    else if (entry.effectiveVerdict === 'pending') counts.pending += 1;
    else if (entry.effectiveVerdict === 'skipped') counts.skipped += 1;
    else counts.unanswered += 1;
  }
  return counts;
}
