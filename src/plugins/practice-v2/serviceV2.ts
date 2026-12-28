import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AttemptRecord,
  CorrectionRecord,
  PracticePaper,
  QuestionRecord,
  QuestionSourceAnchor,
  QuestionType,
  ReviewBucket
} from '../../shared/practice';
import {
  PRACTICE_V2_DEFAULT_PREFS,
  PracticeV2ErrorCode,
  ROOT_CAUSES_V2,
  practiceV2Failure,
  practiceV2Success,
  type AppendQuestionNoteV2Input,
  type ArchiveQuestionV2Input,
  type ArchiveQuestionV2Result,
  type AttemptReflectionV2,
  type AttemptTimelineEntryV2,
  type CommitPrivateImageV2Input,
  type CorrectAttemptV2Input,
  type CorrectAttemptV2Result,
  type CreateQuestionV2Input,
  type DashboardV2,
  type DefaultBatchSizeV2,
  type EvidenceResolutionV2,
  type EvidenceTargetV2,
  type ExportSheetPreviewV2,
  type ExportSheetV2Input,
  type ExportSheetV2Result,
  type FinishPaperV2Input,
  type HesitateThresholdSecondsV2,
  type ListQuestionsV2Filter,
  type PaperDraftStageV2,
  type PaperItemStatusV2,
  type PaperItemUpdateV2,
  type PaperItemV2,
  type PaperMetaV2,
  type PaperProgressItemV2,
  type PaperProgressV2,
  type PaperReviewItemV2,
  type PaperReviewV2,
  type PracticeV2Api,
  type PracticeV2Capabilities,
  type PracticeV2Page,
  type PracticeV2Prefs,
  type PracticeV2Result,
  type PracticeV2SessionMode,
  type PreviewSheetV2Input,
  type PrivateImageAssetV2,
  type QuestionDetailV2,
  type QuestionListItemV2,
  type QuestionMetaV2,
  type QuestionMutationResultV2,
  type QuestionNoteV2,
  type QuestionSortV2,
  type ResolveEvidenceV2Input,
  type SaveItemProgressV2Input,
  type SetPrefsV2Input,
  type SkipPaperItemV2Input,
  type StagePrivateImageV2Input,
  type StartSessionV2Input,
  type StagedPrivateImageV2,
  type SubmitAttemptV2Input,
  type SubmitAttemptV2Result,
  type UpdateQuestionV2Input
} from '../../shared/practiceV2';
import type { PracticeSyncReadCtx, PracticeSyncWriteCtx } from '../practice/store';
import { PracticeService } from '../practice/service';
import type { UpdateQuestionInput } from '../../shared/practice';
import {
  DAY_MS,
  normalizeHesitateThreshold,
  selectQuestionsForPaper,
  type PaperCandidate
} from '../practice/scheduler';
import { PracticeV2AssetStore, privateImageAssetToPublic } from './assetsV2';
import {
  legacyAnchorFromEvidenceTarget,
  normalizeEvidenceTargetV2,
  resolveEvidenceV2FromSources,
  parseStoredEvidence
} from './evidenceV2';
import {
  PracticeV2Exporter,
  validateExportSheetSourceInput,
  type ExportSheetQuestionSourceV2,
  type ExportSheetSnapshotV2,
  type PreparedExportSheetV2,
  type PdfPrinterV2
} from './exportV2';
import {
  countNotesByQuestion,
  initPracticeV2Schema,
  insertIdempotency,
  insertPaperItem,
  listAllReflections,
  listAssetsByQuestion,
  listPaperItems,
  listPaperMetas,
  listPrefs,
  listQuestionMetas,
  listQuestionNotes,
  listReflectionsByPaper,
  listReflectionsByQuestion,
  readAttemptReflection,
  readIdempotency,
  readPaperItem,
  readPaperMeta,
  readQuestionMeta,
  updatePaperItemWithVersion,
  writeAsset,
  writeAttemptReflection,
  writePaperMeta,
  writePref,
  writeQuestionMeta,
  writeQuestionNote,
  type QuestionMetaRowV2
} from './storeV2';
import {
  PracticeV2DomainError,
  assertAssetSlot,
  assertDefaultBatchSize,
  assertDraftStage,
  assertHesitateThreshold,
  assertKnownKeys,
  assertQuestionType,
  assertRecallGrade,
  assertRecord,
  assertRootCause,
  canonicalJson,
  domainError,
  examCutoffIsoForDate,
  inputHash,
  isRecord,
  normalizeClientProcessTags,
  normalizeExamDate,
  normalizeRootCauseList,
  optionalLongText,
  optionalText,
  requireBoolean,
  requireInteger,
  requireText
} from './validationV2';

const MAX_LIST_LIMIT = 200;
const MAX_ANSWER_LENGTH = 100_000;
const MAX_SEARCH_LENGTH = 200;
const MAX_NOTE_LENGTH = 10_000;
const MAX_TAGS_PER_SESSION = 100;
const IDEMPOTENCY_RETENTION_MS = 90 * DAY_MS;
const ACTIVE_PAPER_LIMIT = 8;

export interface PracticeV2ServiceOptions {
  dbPath: string;
  userDataDir: string;
  now?: () => Date;
  log?: (type: string, data?: object) => void;
  baseService?: PracticeService;
  pdfPrinter?: PdfPrinterV2 | null;
}

interface SessionPolicy {
  mode: PracticeV2SessionMode;
  examDate: string | null;
  examCutoffIso: string | null;
  thresholdSeconds: HesitateThresholdSecondsV2;
}

interface NormalizedSubmitInput {
  requestId: string;
  paperId: string;
  questionId: string;
  expectedVersion: number;
  userAnswer: string;
  activeMs: number;
  recallGrade: 1 | 2 | 3 | 4;
  manualHesitant: boolean;
  userDismissedHesitation: boolean;
  processTags: Array<'guessed' | 'no_idea' | 'revisit'>;
  rootCauses: ReturnType<typeof normalizeRootCauseList>;
  scratchpadText: string;
  reflectionNote: string;
}

interface PreparedExport {
  prepared: PreparedExportSheetV2;
}

function newId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function numberOr(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function toQuestionType(value: unknown): QuestionType {
  return value === 'single' || value === 'multi' || value === 'blank' || value === 'essay'
    ? value
    : 'single';
}

function cloneQuestion(question: QuestionRecord): QuestionRecord {
  return {
    ...question,
    options: [...question.options],
    sourceAnchor: question.sourceAnchor ? { ...question.sourceAnchor } : null
  };
}

function toPaperQuestion(question: QuestionRecord): QuestionRecord {
  return cloneQuestion(question);
}

function mapMetaRow(row: QuestionMetaRowV2 | null, questionId: string): QuestionMetaV2 {
  const parsed = parseStoredEvidence(row?.evidenceJson ?? null);
  const target = parsed.valid ? parsed.target : null;
  return {
    questionId,
    archivedAt: row?.archivedAt ?? null,
    initialRootCause: row?.initialRootCause ?? null,
    evidence: target,
    evidenceRevision: row?.evidenceRevision ?? 0,
    updatedAt: row?.updatedAt ?? null
  };
}

function parseOptions(raw: unknown): string[] {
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

function toQuestionFromRow(row: Record<string, unknown>, now: Date): QuestionRecord {
  const attemptCount = Math.max(0, numberOr(row.attempt_count, 0));
  const box = Math.max(0, Math.min(5, numberOr(row.box, 0)));
  const lastCorrect =
    row.last_correct === null || row.last_correct === undefined
      ? null
      : Number(row.last_correct) === 1;
  const lastHesitant = Number(row.last_hesitant) === 1;
  const nextReviewAt =
    typeof row.next_review_at === 'string' && row.next_review_at ? row.next_review_at : null;
  let bucket: ReviewBucket = 'unpracticed';
  if (attemptCount > 0) {
    if (box >= 4 && lastCorrect === true && !lastHesitant) {
      bucket = 'mastered';
    } else if (!nextReviewAt || Date.parse(nextReviewAt) <= now.getTime()) {
      bucket = 'due';
    } else {
      bucket = 'upcoming';
    }
  }
  const sourceAnchor = ((): QuestionSourceAnchor | null => {
    if (typeof row.source_anchor !== 'string' || !row.source_anchor) return null;
    try {
      const parsed: unknown = JSON.parse(row.source_anchor);
      if (!isRecord(parsed)) return null;
      if (
        parsed.kind !== 'video_card' &&
        parsed.kind !== 'pdf_excerpt' &&
        parsed.kind !== 'vault_note' &&
        parsed.kind !== 'manual'
      ) {
        return null;
      }
      const anchor: QuestionSourceAnchor = { kind: parsed.kind };
      if (typeof parsed.refId === 'string' && parsed.refId) anchor.refId = parsed.refId;
      if (typeof parsed.label === 'string' && parsed.label) anchor.label = parsed.label;
      if (typeof parsed.url === 'string' && parsed.url) anchor.url = parsed.url;
      if (typeof parsed.seconds === 'number' && Number.isFinite(parsed.seconds)) {
        anchor.seconds = parsed.seconds;
      }
      if (typeof parsed.page === 'number' && Number.isFinite(parsed.page)) {
        anchor.page = parsed.page;
      }
      return anchor;
    } catch {
      return null;
    }
  })();
  const imageRelPath =
    typeof row.image_rel_path === 'string' && row.image_rel_path ? row.image_rel_path : null;
  const imageUrl = imageRelPath
    ? /^[a-z][a-z0-9+.-]*:\/\//i.test(imageRelPath) || imageRelPath.startsWith('data:')
      ? imageRelPath
      : `studydesk-asset://vault/${imageRelPath
          .split('/')
          .map((segment) => encodeURIComponent(segment))
          .join('/')}`
    : null;
  return {
    id: stringOr(row.id, ''),
    subject: stringOr(row.subject, ''),
    module: stringOr(row.module, ''),
    chapter: stringOr(row.chapter, ''),
    topic: stringOr(row.topic, ''),
    type: toQuestionType(row.type),
    stem: stringOr(row.stem, ''),
    options: parseOptions(row.options),
    answer: stringOr(row.answer, ''),
    analysis: stringOr(row.analysis, ''),
    imageRelPath,
    imageUrl,
    sourceAnchor,
    bucket,
    box,
    easeFactor: numberOr(row.ease_factor, 2.5),
    intervalDays: Math.max(0, numberOr(row.interval_days, 0)),
    nextReviewAt,
    attemptCount,
    wrongCount: Math.max(0, numberOr(row.wrong_count, 0)),
    lastAttemptAt:
      typeof row.last_attempt_at === 'string' && row.last_attempt_at ? row.last_attempt_at : null,
    revision: Math.max(1, numberOr(row.revision, 1)),
    createdAt: stringOr(row.created_at, ''),
    updatedAt: stringOr(row.updated_at, '')
  };
}

function rowToAttempt(row: Record<string, unknown>): AttemptRecord {
  const booleanOrNull = (value: unknown): boolean | null =>
    value === null || value === undefined ? null : Number(value) === 1;
  const confidence =
    row.confidence === 'hesitant' || row.confidence === 'guessed' ? row.confidence : 'sure';
  return {
    id: stringOr(row.id, ''),
    questionId: stringOr(row.question_id, ''),
    paperId: typeof row.paper_id === 'string' && row.paper_id ? row.paper_id : null,
    userAnswer: stringOr(row.user_answer, ''),
    isCorrect: booleanOrNull(row.is_correct),
    effectiveCorrect: booleanOrNull(row.effective_correct),
    activeSeconds: Math.max(0, numberOr(row.active_seconds, 0)),
    hesitant: Number(row.hesitant) === 1,
    confidence,
    userNote: stringOr(row.user_note, ''),
    agentNote: stringOr(row.agent_note, ''),
    createdAt: stringOr(row.created_at, '')
  };
}

function latestAttemptsByQuestion(ctx: PracticeSyncReadCtx): Map<string, AttemptRecord> {
  const rows = ctx.db
    .prepare(
      `SELECT * FROM practice_attempts
       ORDER BY question_id ASC, created_at ASC, rowid ASC`
    )
    .all() as Array<Record<string, unknown>>;
  const latest = new Map<string, AttemptRecord>();
  for (const row of rows) {
    const attempt = rowToAttempt(row);
    latest.set(attempt.questionId, attempt);
  }
  return latest;
}

function recentHesitantQuestionIds(
  latestAttempts: Map<string, AttemptRecord>,
  now: Date
): Set<string> {
  const since = now.getTime() - 7 * DAY_MS;
  const ids = new Set<string>();
  for (const [questionId, attempt] of latestAttempts) {
    const at = Date.parse(attempt.createdAt);
    if (Number.isFinite(at) && at >= since && attempt.hesitant) ids.add(questionId);
  }
  return ids;
}

function hesitantCountsByQuestion(ctx: PracticeSyncReadCtx): Map<string, number> {
  const rows = ctx.db
    .prepare(
      `SELECT question_id, SUM(CASE WHEN hesitant = 1 THEN 1 ELSE 0 END) AS hesitant_count
       FROM practice_attempts GROUP BY question_id`
    )
    .all() as Array<Record<string, unknown>>;
  const counts = new Map<string, number>();
  for (const row of rows) {
    const questionId = stringOr(row.question_id, '');
    if (questionId) counts.set(questionId, Math.max(0, numberOr(row.hesitant_count, 0)));
  }
  return counts;
}

function latestReflectionCauses(
  reflections: Map<string, AttemptReflectionV2[]>,
  questionId: string
): NonNullable<(typeof ROOT_CAUSES_V2)[number]>[] {
  return reflections.get(questionId)?.[0]?.rootCauses ?? [];
}

function questionEffectiveRootCauses(
  meta: QuestionMetaRowV2 | null | undefined,
  reflections: Map<string, AttemptReflectionV2[]>,
  questionId: string
): Array<(typeof ROOT_CAUSES_V2)[number]> {
  const causes = new Set<(typeof ROOT_CAUSES_V2)[number]>();
  if (meta?.initialRootCause) causes.add(meta.initialRootCause);
  for (const cause of latestReflectionCauses(reflections, questionId)) causes.add(cause);
  return [...causes];
}

function orderedQuestionIds(paper: PracticePaper): string[] {
  const frozenIds = paper.frozenQuestions.map((question) => question.id);
  const ids = frozenIds.length > 0 ? frozenIds : paper.questionIds;
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  return unique;
}

function frozenQuestionMap(paper: PracticePaper): Map<string, QuestionRecord> {
  const map = new Map<string, QuestionRecord>();
  for (const question of paper.frozenQuestions) map.set(question.id, question);
  return map;
}

function defaultTitleForMode(mode: PracticeV2SessionMode, now: Date): string {
  const labels: Record<PracticeV2SessionMode, string> = {
    daily: '今日复练',
    hesitant: '近期犹豫复练',
    root_cause: '错因专项',
    unpracticed: '新错初练',
    custom: '自选复练',
    single: '单题复练'
  };
  const pad = (value: number): string => String(value).padStart(2, '0');
  const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  return `${labels[mode]} ${day}`;
}

function bucketRank(bucket: ReviewBucket): number {
  if (bucket === 'due') return 0;
  if (bucket === 'unpracticed') return 1;
  if (bucket === 'upcoming') return 2;
  return 3;
}

function sortQuestionList(
  items: QuestionListItemV2[],
  sort: QuestionSortV2 | undefined
): QuestionListItemV2[] {
  const copy = [...items];
  if (sort === 'recent_added') {
    return copy.sort((left, right) => {
      const leftAt = Date.parse(left.question.createdAt) || 0;
      const rightAt = Date.parse(right.question.createdAt) || 0;
      return rightAt - leftAt || left.question.id.localeCompare(right.question.id);
    });
  }
  if (sort === 'most_hesitant') {
    return copy.sort((left, right) => {
      return (
        right.hesitantCount - left.hesitantCount ||
        right.question.wrongCount - left.question.wrongCount ||
        left.question.id.localeCompare(right.question.id)
      );
    });
  }
  if (sort === 'most_wrong') {
    return copy.sort((left, right) => {
      return (
        right.question.wrongCount - left.question.wrongCount ||
        left.question.id.localeCompare(right.question.id)
      );
    });
  }
  return copy.sort((left, right) => {
    const latestLeft = left.question.lastAttemptAt ? Date.parse(left.question.lastAttemptAt) : 0;
    const latestRight = right.question.lastAttemptAt ? Date.parse(right.question.lastAttemptAt) : 0;
    return (
      latestRight - latestLeft ||
      bucketRank(left.question.bucket) - bucketRank(right.question.bucket) ||
      left.question.id.localeCompare(right.question.id)
    );
  });
}

function isArchiveStatus(value: unknown): value is 'active' | 'archived' | 'all' {
  return value === 'active' || value === 'archived' || value === 'all';
}

function normalizeListFilter(filter: unknown, prefs: PracticeV2Prefs): ListQuestionsV2Filter {
  if (filter === undefined || filter === null) {
    return { archiveStatus: 'active', sort: 'recent_review', limit: 100, offset: 0 };
  }
  const record = assertRecord(filter, 'filter');
  assertKnownKeys(
    record,
    [
      'search',
      'sourceKind',
      'rootCause',
      'archiveStatus',
      'buckets',
      'types',
      'subject',
      'module',
      'chapter',
      'topic',
      'sort',
      'limit',
      'offset'
    ],
    'filter'
  );
  const output: ListQuestionsV2Filter = {
    archiveStatus: 'active',
    sort: 'recent_review',
    limit: prefs.defaultBatchSize === 'allDue' ? MAX_LIST_LIMIT : Math.min(MAX_LIST_LIMIT, 100),
    offset: 0
  };
  if (record.search !== undefined) {
    output.search = optionalText(record.search, 'filter.search', MAX_SEARCH_LENGTH);
  }
  if (record.sourceKind !== undefined) {
    if (
      record.sourceKind !== 'pdf_excerpt' &&
      record.sourceKind !== 'video_card' &&
      record.sourceKind !== 'vault_note' &&
      record.sourceKind !== 'manual' &&
      record.sourceKind !== 'none'
    ) {
      throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'filter.sourceKind is invalid');
    }
    output.sourceKind = record.sourceKind;
  }
  if (record.rootCause !== undefined) {
    output.rootCause = assertRootCause(record.rootCause, 'filter.rootCause');
  }
  if (record.archiveStatus !== undefined) {
    if (!isArchiveStatus(record.archiveStatus)) {
      throw domainError(
        PracticeV2ErrorCode.INVALID_INPUT,
        'filter.archiveStatus must be active, archived or all'
      );
    }
    output.archiveStatus = record.archiveStatus;
  }
  if (record.buckets !== undefined) {
    if (
      !Array.isArray(record.buckets) ||
      !record.buckets.every(
        (value) =>
          value === 'due' || value === 'upcoming' || value === 'unpracticed' || value === 'mastered'
      )
    ) {
      throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'filter.buckets is invalid');
    }
    output.buckets = [...record.buckets] as ReviewBucket[];
  }
  if (record.types !== undefined) {
    if (!Array.isArray(record.types)) {
      throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'filter.types must be an array');
    }
    output.types = record.types.map((value, index) =>
      assertQuestionType(value, `filter.types[${index}]`)
    );
  }
  for (const field of ['subject', 'module', 'chapter', 'topic'] as const) {
    if (record[field] !== undefined) {
      output[field] = optionalText(record[field], `filter.${field}`, 200);
    }
  }
  if (record.sort !== undefined) {
    if (
      record.sort !== 'recent_review' &&
      record.sort !== 'recent_added' &&
      record.sort !== 'most_hesitant' &&
      record.sort !== 'most_wrong'
    ) {
      throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'filter.sort is invalid');
    }
    output.sort = record.sort;
  }
  if (record.limit !== undefined) {
    output.limit = requireInteger(record.limit, 'filter.limit', 1, MAX_LIST_LIMIT);
  }
  if (record.offset !== undefined) {
    output.offset = requireInteger(record.offset, 'filter.offset', 0, 1_000_000);
  }
  return output;
}

function parsePrefsRows(rows: ReturnType<typeof listPrefs>): PracticeV2Prefs {
  const prefs: PracticeV2Prefs = { ...PRACTICE_V2_DEFAULT_PREFS };
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.valueJson);
    } catch {
      continue;
    }
    if (row.key === 'hesitateThresholdSeconds') {
      if (parsed === 0 || parsed === 30 || parsed === 45 || parsed === 60 || parsed === 90) {
        prefs.hesitateThresholdSeconds = parsed;
      }
    } else if (row.key === 'defaultBatchSize') {
      if (parsed === 10 || parsed === 15 || parsed === 'allDue') {
        prefs.defaultBatchSize = parsed;
      }
    }
  }
  return prefs;
}

function readQuestionsAndMeta(ctx: PracticeSyncReadCtx): {
  questions: QuestionRecord[];
  metaById: Map<string, QuestionMetaRowV2>;
} {
  const rows = ctx.db
    .prepare('SELECT * FROM practice_questions ORDER BY created_at ASC, id ASC')
    .all() as Array<Record<string, unknown>>;
  return {
    questions: rows.map((row) => toQuestionFromRow(row, ctx.now)),
    metaById: listQuestionMetas(ctx.db)
  };
}

function latestReflectionsByQuestion(ctx: PracticeSyncReadCtx): Map<string, AttemptReflectionV2[]> {
  const reflections = listAllReflections(ctx.db);
  const grouped = new Map<string, AttemptReflectionV2[]>();
  for (const reflection of reflections) {
    const list = grouped.get(reflection.questionId) ?? [];
    if (list.length < 7) list.push(reflection);
    grouped.set(reflection.questionId, list);
  }
  return grouped;
}

function verdictForGrade(grade: 1 | 2 | 3 | 4): boolean {
  return grade >= 3;
}

function confidenceFor(
  effectiveHesitant: boolean,
  processTags: readonly string[]
): 'sure' | 'hesitant' | 'guessed' {
  if (processTags.includes('guessed')) return 'guessed';
  return effectiveHesitant ? 'hesitant' : 'sure';
}

function toTimeline(
  attempts: AttemptRecord[],
  corrections: CorrectionRecord[],
  reflections: AttemptReflectionV2[]
): AttemptTimelineEntryV2[] {
  const correctionsByAttempt = new Map<string, CorrectionRecord[]>();
  for (const correction of corrections) {
    const list = correctionsByAttempt.get(correction.attemptId) ?? [];
    list.push(correction);
    correctionsByAttempt.set(correction.attemptId, list);
  }
  const reflectionByAttempt = new Map<string, AttemptReflectionV2>();
  for (const reflection of reflections) {
    reflectionByAttempt.set(reflection.attemptId, reflection);
  }
  return attempts.map((attempt) => ({
    attempt,
    reflection: reflectionByAttempt.get(attempt.id) ?? null,
    corrections: correctionsByAttempt.get(attempt.id) ?? []
  }));
}

function readQuestionRow(ctx: PracticeSyncReadCtx, questionId: string): QuestionRecord | null {
  const row = ctx.db.prepare('SELECT * FROM practice_questions WHERE id = ?').get(questionId) as
    Record<string, unknown> | undefined;
  return row ? toQuestionFromRow(row, ctx.now) : null;
}

export class PracticeV2Service implements PracticeV2Api {
  private readonly base: PracticeService;
  private readonly options: PracticeV2ServiceOptions;
  private assets: PracticeV2AssetStore | null = null;
  private exporter: PracticeV2Exporter | null = null;
  private ready = false;
  private degradedReason: string | null = null;
  private ownsBase = false;

  constructor(options: PracticeV2ServiceOptions) {
    this.options = options;
    this.base =
      options.baseService ??
      new PracticeService({
        dbPath: options.dbPath,
        userDataDir: options.userDataDir,
        now: options.now,
        log: options.log
      });
    this.ownsBase = !options.baseService;
    this.configure();
  }

  private configure(): void {
    const dbPath = this.options.dbPath;
    if (!fs.existsSync(path.dirname(dbPath))) {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    try {
      this.base.runWriteSync((ctx) => {
        initPracticeV2Schema(ctx.db);
        ctx.db
          .prepare('DELETE FROM practice_v2_idempotency WHERE created_at < ?')
          .run(new Date(ctx.now.getTime() - IDEMPOTENCY_RETENTION_MS).toISOString());
      });
      this.degradedReason = null;
    } catch (error) {
      this.degradedReason =
        error instanceof Error ? error.message : 'Practice V2 sidecar schema failed';
      this.ready = false;
      throw error;
    }
    this.assets = new PracticeV2AssetStore(this.options.userDataDir);
    this.exporter = new PracticeV2Exporter({
      userDataDir: this.options.userDataDir,
      readVerifiedAsset: (relPath) => {
        const assetStore = this.requireAssets();
        return assetStore.readPublishedAsset(relPath);
      },
      pdfPrinter: this.options.pdfPrinter ?? null
    });
    this.ready = true;
  }

  close(): void {
    if (this.ownsBase) this.base.close();
    this.ready = false;
  }

  health(): { ready: boolean; dbPath: string } {
    return { ready: this.ready, dbPath: this.options.dbPath };
  }

  degraded(): { degraded: boolean; reason: string | null } {
    return { degraded: this.degradedReason !== null, reason: this.degradedReason };
  }

  /** Bounded, verified read of a published private image for the asset protocol. */
  readPracticeV2Asset(relPath: string): Buffer {
    this.requireReady();
    return this.requireAssets().readPublishedAsset(relPath);
  }

  getPracticeV2Capabilities(): PracticeV2Capabilities {
    return {
      ready: this.ready,
      ipcOnly: true,
      httpRoutesMounted: false,
      aiDiagnosis: false,
      autoEvidenceLookup: false,
      pdfPrinting: Boolean(this.options.pdfPrinter),
      mainProcessDrive: true,
      supportsOffline: true,
      supportsAiDiagnosis: false,
      supportedSessionModes: ['daily', 'hesitant', 'root_cause', 'unpracticed', 'custom', 'single']
    };
  }

  private requireReady(): void {
    if (!this.ready) {
      throw domainError(PracticeV2ErrorCode.NOT_READY, 'Practice V2 is not ready');
    }
  }

  private requireAssets(): PracticeV2AssetStore {
    this.requireReady();
    if (!this.assets) {
      throw domainError(PracticeV2ErrorCode.NOT_READY, 'Practice V2 asset store is not ready');
    }
    return this.assets;
  }

  private requireExporter(): PracticeV2Exporter {
    this.requireReady();
    if (!this.exporter) {
      throw domainError(PracticeV2ErrorCode.NOT_READY, 'Practice V2 exporter is not ready');
    }
    return this.exporter;
  }

  private now(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  private read<T>(fn: (ctx: PracticeSyncReadCtx, now: Date) => T): PracticeV2Result<T> {
    try {
      this.requireReady();
      return practiceV2Success(this.base.runReadSync((ctx) => fn(ctx, ctx.now)));
    } catch (error) {
      return this.toFailure(error);
    }
  }

  private toFailure(error: unknown): PracticeV2Result<never> {
    if (error instanceof PracticeV2DomainError) {
      return practiceV2Failure(error.code, error.message, error.details);
    }
    const message = error instanceof Error ? error.message : String(error);
    return practiceV2Failure(PracticeV2ErrorCode.CONFLICT, message);
  }

  private getPrefsFromCtx(ctx: PracticeSyncReadCtx): PracticeV2Prefs {
    return parsePrefsRows(listPrefs(ctx.db));
  }

  private getPaperMetaFromCtx(ctx: PracticeSyncReadCtx, paperId: string): PaperMetaV2 | null {
    return readPaperMeta(ctx.db, paperId);
  }

  private buildPaperItems(
    ctx: PracticeSyncReadCtx,
    paper: PracticePaper,
    meta: PaperMetaV2,
    isLegacy: boolean
  ): PaperProgressItemV2[] {
    const ids = orderedQuestionIds(paper);
    const frozen = frozenQuestionMap(paper);
    const stored = new Map(
      readQuestionsAndMeta(ctx).questions.map((question) => [question.id, question])
    );
    const existingItems = new Map(
      listPaperItems(ctx.db, paper.id).map((item) => [item.questionId, item])
    );
    const reflectionByQuestion = new Map<string, AttemptReflectionV2>();
    const reflectionByAttempt = new Map<string, AttemptReflectionV2>();
    for (const reflection of listReflectionsByPaper(ctx.db, paper.id)) {
      reflectionByQuestion.set(reflection.questionId, reflection);
      reflectionByAttempt.set(reflection.attemptId, reflection);
    }
    const metaById = listQuestionMetas(ctx.db);
    return ids.map((questionId, orderIndex) => {
      const questionMeta = metaById.get(questionId);
      const live = stored.get(questionId) ?? null;
      const frozenQuestion = frozen.get(questionId);
      const paperAttempts = ctx
        .listAttempts(questionId)
        .filter((attempt) => attempt.paperId === paper.id);
      const latestAttempt = paperAttempts[paperAttempts.length - 1] ?? null;
      let item =
        existingItems.get(questionId) ??
        ({
          paperId: paper.id,
          questionId,
          orderIndex,
          status: 'pending',
          attemptId: null,
          draftAnswer: '',
          draftScratchpad: '',
          draftStage: 'prompt',
          elapsedMs: 0,
          version: 1,
          updatedAt: meta.updatedAt
        } satisfies PaperItemV2);
      if (isLegacy && !existingItems.has(questionId) && latestAttempt) {
        item = {
          ...item,
          status: 'answered',
          attemptId: latestAttempt.id,
          draftAnswer: latestAttempt.userAnswer,
          draftStage: 'review',
          elapsedMs: Math.max(item.elapsedMs, Math.round(latestAttempt.activeSeconds * 1000)),
          updatedAt: latestAttempt.createdAt
        };
      }
      const question = frozenQuestion ?? live;
      if (!question) {
        throw domainError(
          PracticeV2ErrorCode.QUESTION_UNAVAILABLE,
          'paper references a missing question',
          { paperId: paper.id, questionId }
        );
      }
      const questionAvailable = Boolean(live) && !questionMeta?.archivedAt;
      const effectiveStatus =
        item.status !== 'answered' && !questionAvailable ? 'unavailable' : item.status;
      const reflection =
        (item.attemptId ? reflectionByAttempt.get(item.attemptId) : null) ??
        reflectionByQuestion.get(questionId) ??
        null;
      return {
        ...item,
        status: effectiveStatus,
        question,
        reflection,
        questionAvailable
      };
    });
  }

  private paperProgressFromCtx(ctx: PracticeSyncReadCtx, paperId: string): PaperProgressV2 {
    const paper = ctx.getPaper(paperId);
    if (!paper) {
      throw domainError(PracticeV2ErrorCode.NOT_FOUND, 'paper not found');
    }
    const meta = this.getPaperMetaFromCtx(ctx, paperId);
    const isLegacy = meta === null;
    const effectiveMeta: PaperMetaV2 =
      meta ??
      ({
        paperId,
        sessionMode: 'daily',
        examDate: null,
        examCutoffIso: null,
        thresholdSeconds: normalizeHesitateThreshold(paper.hesitateThresholdSeconds) as
          0 | 30 | 45 | 60 | 90,
        currentIndex: 0,
        version: 1,
        statusDetail: paper.status === 'completed' ? 'completed' : 'in_progress',
        updatedAt: paper.createdAt
      } satisfies PaperMetaV2);
    const items = this.buildPaperItems(ctx, paper, effectiveMeta, isLegacy);
    const answeredCount = items.filter((item) => item.status === 'answered').length;
    const skippedCount = items.filter((item) => item.status === 'skipped').length;
    const unavailableCount = items.filter((item) => item.status === 'unavailable').length;
    const pendingCount = items.filter((item) => item.status === 'pending').length;
    const completed = paper.status === 'completed';
    const next = completed
      ? null
      : (items.find((item) => item.status === 'pending' && item.questionAvailable) ??
        items.find((item) => item.status === 'skipped' && item.questionAvailable) ??
        null);
    const computedCurrentIndex = next ? next.orderIndex : isLegacy ? 0 : effectiveMeta.currentIndex;
    return {
      paper,
      meta: { ...effectiveMeta, currentIndex: computedCurrentIndex },
      items,
      answeredCount,
      skippedCount,
      pendingCount,
      unavailableCount,
      nextQuestionId: next?.questionId ?? null,
      completed,
      isLegacy
    };
  }

  private resolveEvidenceForEntry(
    ctx: PracticeSyncReadCtx,
    paperId: string | null,
    questionId: string,
    liveLegacyAnchor: QuestionSourceAnchor | null,
    frozenLegacyAnchor?: QuestionSourceAnchor | null
  ): EvidenceResolutionV2 {
    const meta = readQuestionMeta(ctx.db, questionId);
    return resolveEvidenceV2FromSources({
      questionId,
      paperId,
      meta,
      liveLegacyAnchor,
      frozenLegacyAnchor: frozenLegacyAnchor ?? null,
      now: ctx.now
    });
  }

  private selectDailyQuestions(
    active: QuestionRecord[],
    latestAttempts: Map<string, AttemptRecord>,
    batch: DefaultBatchSizeV2,
    now: Date
  ): QuestionRecord[] {
    const recentHesitantIds = recentHesitantQuestionIds(latestAttempts, now);
    const due = active.filter((question) => question.bucket === 'due');
    if (batch === 'allDue') {
      const dueCandidates: PaperCandidate[] = due.map((question) => ({
        question,
        everHesitant: false,
        recentlyCorrect: false
      }));
      if (dueCandidates.length === 0) return [];
      return selectQuestionsForPaper(dueCandidates, {
        intensity: 'smart',
        count: dueCandidates.length,
        now
      }).map(toPaperQuestion);
    }
    const candidates: PaperCandidate[] = active
      .filter(
        (question) =>
          question.bucket === 'due' ||
          recentHesitantIds.has(question.id) ||
          question.bucket === 'unpracticed'
      )
      .map((question) => ({
        question,
        everHesitant: recentHesitantIds.has(question.id),
        recentlyCorrect: false
      }));
    if (candidates.length === 0) return [];
    return selectQuestionsForPaper(candidates, {
      intensity: 'smart',
      count: batch,
      now
    }).map(toPaperQuestion);
  }

  async getDashboardV2(): Promise<PracticeV2Result<DashboardV2>> {
    return this.read((ctx) => {
      const prefs = this.getPrefsFromCtx(ctx);
      const { questions, metaById } = readQuestionsAndMeta(ctx);
      const active = questions.filter((question) => !metaById.get(question.id)?.archivedAt);
      const activeIds = new Set(active.map((question) => question.id));
      const sinceIso = new Date(ctx.now.getTime() - 7 * DAY_MS).toISOString();
      const recentAttempts = ctx
        .listAttemptsSince(sinceIso)
        .filter((attempt) => activeIds.has(attempt.questionId));
      const latestAttempts = latestAttemptsByQuestion(ctx);
      const reflectionsByQuestion = latestReflectionsByQuestion(ctx);
      const recentHesitantIds = new Set(
        [...recentHesitantQuestionIds(latestAttempts, ctx.now)].filter((questionId) =>
          activeIds.has(questionId)
        )
      );
      const due = active.filter((question) => question.bucket === 'due').length;
      const unpracticed = active.filter((question) => question.bucket === 'unpracticed').length;
      const hesitant = recentHesitantIds.size;
      const suggested = this.selectDailyQuestions(
        active,
        latestAttempts,
        prefs.defaultBatchSize,
        ctx.now
      );
      const rootCauses: Record<(typeof ROOT_CAUSES_V2)[number], number> = {
        concept_confusion: 0,
        approach_blocked: 0,
        misread: 0,
        calculation: 0,
        memory_fade: 0
      };
      for (const question of active) {
        const causes = questionEffectiveRootCauses(
          metaById.get(question.id),
          reflectionsByQuestion,
          question.id
        );
        for (const cause of causes) rootCauses[cause] += 1;
      }
      const activePapers = this.buildActivePapers(ctx);
      const judged = recentAttempts.filter((attempt) => attempt.effectiveCorrect !== null);
      const correct = judged.filter((attempt) => attempt.effectiveCorrect === true).length;
      let primaryRootCause: (typeof ROOT_CAUSES_V2)[number] | null = null;
      let primaryCount = 0;
      for (const cause of ROOT_CAUSES_V2) {
        if (rootCauses[cause] > primaryCount) {
          primaryCount = rootCauses[cause];
          primaryRootCause = cause;
        }
      }
      return {
        daily: {
          due,
          recentHesitant: recentHesitantIds.size,
          unpracticed,
          suggestedCount: suggested.length,
          suggestedQuestionIds: suggested.map((question) => question.id)
        },
        activePapers,
        weakPoints: {
          hesitant,
          rootCauses,
          unpracticed
        },
        recent: {
          attempts: recentAttempts.length,
          judged: judged.length,
          correct,
          stableRate:
            judged.length > 0 ? Math.round((correct / judged.length) * 10000) / 10000 : null,
          primaryRootCause: primaryCount > 0 ? primaryRootCause : null
        },
        prefs
      } satisfies DashboardV2;
    });
  }

  private buildActivePapers(ctx: PracticeSyncReadCtx): DashboardV2['activePapers'] {
    const metas = listPaperMetas(ctx.db);
    const result: DashboardV2['activePapers'] = [];
    for (const meta of metas) {
      if (result.length >= ACTIVE_PAPER_LIMIT) break;
      if (meta.statusDetail === 'completed' || meta.statusDetail === 'finished') continue;
      const paper = ctx.getPaper(meta.paperId);
      if (!paper || paper.status === 'completed') continue;
      const items = listPaperItems(ctx.db, meta.paperId);
      const answeredCount = items.filter((item) => item.status === 'answered').length;
      const nextQuestionId = items.find((item) => item.status === 'pending')?.questionId ?? null;
      result.push({
        paperId: paper.id,
        title: paper.title,
        mode: meta.sessionMode,
        answeredCount,
        totalCount: items.length,
        currentIndex: meta.currentIndex,
        nextQuestionId,
        updatedAt: meta.updatedAt,
        statusDetail: meta.statusDetail
      });
    }
    for (const paper of ctx.listPapers()) {
      if (result.length >= ACTIVE_PAPER_LIMIT) break;
      if (paper.status === 'completed') continue;
      if (readPaperMeta(ctx.db, paper.id)) continue;
      const legacyAttempts = ctx.listAttemptsSince(paper.createdAt);
      const answeredIds = new Set(
        legacyAttempts
          .filter((attempt) => attempt.paperId === paper.id)
          .map((attempt) => attempt.questionId)
      );
      const questionIds = orderedQuestionIds(paper);
      const next = questionIds.find((id) => !answeredIds.has(id)) ?? null;
      result.push({
        paperId: paper.id,
        title: paper.title,
        mode: 'daily',
        answeredCount: questionIds.filter((id) => answeredIds.has(id)).length,
        totalCount: questionIds.length,
        currentIndex: Math.max(
          0,
          questionIds.findIndex((id) => id === next)
        ),
        nextQuestionId: next,
        updatedAt: paper.createdAt,
        statusDetail: 'in_progress'
      });
    }
    return result;
  }

  private normalizeStartInput(input: StartSessionV2Input): {
    mode: PracticeV2SessionMode;
    title?: string;
    examDate: string | null;
    thresholdSeconds: HesitateThresholdSecondsV2 | null;
    requestId: string | null;
    batch?: DefaultBatchSizeV2;
    rootCause?: (typeof ROOT_CAUSES_V2)[number];
    questionIds?: string[];
    questionId?: string;
  } {
    if (!isRecord(input)) {
      throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'session input must be an object');
    }
    const mode = input.mode;
    if (
      mode !== 'daily' &&
      mode !== 'hesitant' &&
      mode !== 'root_cause' &&
      mode !== 'unpracticed' &&
      mode !== 'custom' &&
      mode !== 'single'
    ) {
      throw domainError(
        PracticeV2ErrorCode.INVALID_INPUT,
        'mode must be daily, hesitant, root_cause, unpracticed, custom or single'
      );
    }
    const commonKeys = ['mode', 'title', 'examDate', 'hesitateThresholdSeconds', 'requestId'];
    const allowed =
      mode === 'daily'
        ? [...commonKeys, 'batch']
        : mode === 'root_cause'
          ? [...commonKeys, 'rootCause']
          : mode === 'custom'
            ? [...commonKeys, 'questionIds']
            : mode === 'single'
              ? [...commonKeys, 'questionId']
              : commonKeys;
    assertKnownKeys(input, allowed, 'session');
    const examDate = normalizeExamDate(input.examDate);
    const thresholdSeconds =
      input.hesitateThresholdSeconds === undefined
        ? null
        : assertHesitateThreshold(input.hesitateThresholdSeconds);
    const title = input.title === undefined ? undefined : optionalText(input.title, 'title', 200);
    const requestId =
      input.requestId === undefined ? null : requireText(input.requestId, 'requestId', 160);
    if (mode === 'daily') {
      return {
        mode,
        title,
        examDate,
        thresholdSeconds,
        requestId,
        batch: input.batch === undefined ? undefined : assertDefaultBatchSize(input.batch, 'batch')
      };
    }
    if (mode === 'root_cause') {
      return {
        mode,
        title,
        examDate,
        thresholdSeconds,
        requestId,
        rootCause: assertRootCause(input.rootCause)
      };
    }
    if (mode === 'custom') {
      if (!Array.isArray(input.questionIds)) {
        throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'questionIds must be an array');
      }
      const ids: string[] = [];
      const seen = new Set<string>();
      for (const item of input.questionIds) {
        const id = requireText(item, 'questionIds[]', 240);
        if (seen.has(id)) continue;
        seen.add(id);
        ids.push(id);
      }
      if (ids.length === 0) {
        throw domainError(
          PracticeV2ErrorCode.INVALID_INPUT,
          'custom session needs at least one question'
        );
      }
      if (ids.length > MAX_TAGS_PER_SESSION) {
        throw domainError(
          PracticeV2ErrorCode.LIMIT_EXCEEDED,
          `custom session may contain at most ${MAX_TAGS_PER_SESSION} questions`
        );
      }
      return { mode, title, examDate, thresholdSeconds, requestId, questionIds: ids };
    }
    if (mode === 'single') {
      return {
        mode,
        title,
        examDate,
        thresholdSeconds,
        requestId,
        questionId: requireText(input.questionId, 'questionId', 240)
      };
    }
    return { mode, title, examDate, thresholdSeconds, requestId };
  }

  private chooseSessionQuestions(
    ctx: PracticeSyncWriteCtx,
    input: ReturnType<PracticeV2Service['normalizeStartInput']>,
    prefs: PracticeV2Prefs
  ): QuestionRecord[] {
    const { questions, metaById } = readQuestionsAndMeta(ctx);
    const active = questions.filter((question) => !metaById.get(question.id)?.archivedAt);
    const byId = new Map(active.map((question) => [question.id, question]));
    if (input.mode === 'custom') {
      const missing: string[] = [];
      const selected: QuestionRecord[] = [];
      for (const id of input.questionIds ?? []) {
        const question = byId.get(id);
        if (!question) {
          missing.push(id);
        } else {
          selected.push(toPaperQuestion(question));
        }
      }
      if (missing.length > 0) {
        throw domainError(
          PracticeV2ErrorCode.QUESTION_UNAVAILABLE,
          'one or more selected questions are unavailable',
          { questionIds: missing }
        );
      }
      return selected;
    }
    if (input.mode === 'single') {
      const question = byId.get(input.questionId ?? '');
      if (!question) {
        throw domainError(PracticeV2ErrorCode.QUESTION_UNAVAILABLE, 'question is unavailable');
      }
      return [toPaperQuestion(question)];
    }
    if (input.mode === 'unpracticed') {
      return active
        .filter((question) => question.bucket === 'unpracticed')
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
        .map(toPaperQuestion);
    }
    const latestAttempts = latestAttemptsByQuestion(ctx);
    if (input.mode === 'hesitant') {
      const hesitantIds = recentHesitantQuestionIds(latestAttempts, ctx.now);
      return active
        .filter((question) => hesitantIds.has(question.id))
        .sort((left, right) => {
          const leftAt = Date.parse(
            latestAttempts.get(left.id)?.createdAt ?? left.lastAttemptAt ?? ''
          );
          const rightAt = Date.parse(
            latestAttempts.get(right.id)?.createdAt ?? right.lastAttemptAt ?? ''
          );
          return (
            (Number.isFinite(rightAt) ? rightAt : 0) - (Number.isFinite(leftAt) ? leftAt : 0) ||
            right.wrongCount - left.wrongCount ||
            bucketRank(left.bucket) - bucketRank(right.bucket) ||
            left.id.localeCompare(right.id)
          );
        })
        .map(toPaperQuestion);
    }
    if (input.mode === 'root_cause') {
      const reflections = latestReflectionsByQuestion(ctx);
      return active
        .filter((question) =>
          questionEffectiveRootCauses(metaById.get(question.id), reflections, question.id).includes(
            input.rootCause as (typeof ROOT_CAUSES_V2)[number]
          )
        )
        .sort((left, right) => {
          return (
            right.wrongCount - left.wrongCount ||
            bucketRank(left.bucket) - bucketRank(right.bucket) ||
            left.id.localeCompare(right.id)
          );
        })
        .map(toPaperQuestion);
    }
    const batch: DefaultBatchSizeV2 = input.batch ?? prefs.defaultBatchSize;
    return this.selectDailyQuestions(active, latestAttempts, batch, ctx.now);
  }

  async startSessionV2(input: StartSessionV2Input): Promise<PracticeV2Result<PaperProgressV2>> {
    try {
      this.requireReady();
      const normalized = this.normalizeStartInput(input);
      return practiceV2Success(
        this.base.runWriteSync((ctx) => {
          const prefs = this.getPrefsFromCtx(ctx);
          const threshold = normalized.thresholdSeconds ?? prefs.hesitateThresholdSeconds;
          const policy: SessionPolicy = {
            mode: normalized.mode,
            examDate: normalized.examDate,
            examCutoffIso: examCutoffIsoForDate(normalized.examDate, ctx.now),
            thresholdSeconds: threshold
          };
          const command = 'startSessionV2';
          if (normalized.requestId) {
            const hash = inputHash({ ...normalized, threshold, policy });
            const existing = readIdempotency(ctx.db, normalized.requestId);
            if (existing) {
              if (existing.command !== command || existing.inputHash !== hash) {
                throw domainError(
                  PracticeV2ErrorCode.CONFLICT,
                  'requestId was already used for a different request'
                );
              }
              return JSON.parse(existing.resultJson) as PaperProgressV2;
            }
          }
          const selected = this.chooseSessionQuestions(ctx, normalized, prefs);
          if (selected.length === 0) {
            throw domainError(
              PracticeV2ErrorCode.NOT_FOUND,
              'no questions matched this session mode'
            );
          }
          const paperId = newId('paper');
          const title = normalized.title || defaultTitleForMode(normalized.mode, ctx.now);
          const paper: PracticePaper = {
            id: paperId,
            title,
            intensity: 'smart',
            status: 'active',
            questionIds: selected.map((question) => question.id),
            frozenQuestions: selected.map(cloneQuestion),
            hesitateThresholdSeconds: threshold,
            createdAt: ctx.now.toISOString(),
            completedAt: null
          };
          ctx.insertPaper(paper);
          const meta: PaperMetaV2 = {
            paperId,
            sessionMode: policy.mode,
            examDate: policy.examDate,
            examTimezoneOffsetMinutes: policy.examDate ? -ctx.now.getTimezoneOffset() : null,
            examCutoffIso: policy.examCutoffIso,
            thresholdSeconds: policy.thresholdSeconds,
            currentIndex: 0,
            version: 1,
            statusDetail: 'in_progress',
            updatedAt: ctx.now.toISOString()
          };
          writePaperMeta(ctx.db, meta);
          for (const [orderIndex, question] of selected.entries()) {
            insertPaperItem(ctx.db, {
              paperId,
              questionId: question.id,
              orderIndex,
              status: 'pending',
              attemptId: null,
              draftAnswer: '',
              draftScratchpad: '',
              draftStage: 'prompt',
              elapsedMs: 0,
              version: 1,
              updatedAt: ctx.now.toISOString()
            });
          }
          const result = this.paperProgressFromCtx(ctx, paperId);
          if (normalized.requestId) {
            insertIdempotency(ctx.db, {
              requestId: normalized.requestId,
              command,
              inputHash: inputHash({ ...normalized, threshold, policy }),
              resultJson: JSON.stringify(result),
              createdAt: ctx.now.toISOString()
            });
          }
          return result;
        })
      );
    } catch (error) {
      return this.toFailure(error);
    }
  }

  async getPaperProgressV2(paperId: string): Promise<PracticeV2Result<PaperProgressV2>> {
    return this.read((ctx) => {
      if (typeof paperId !== 'string' || !paperId.trim()) {
        throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'paperId is required');
      }
      return this.paperProgressFromCtx(ctx, paperId.trim());
    });
  }

  async getPaperReviewV2(paperId: string): Promise<PracticeV2Result<PaperReviewV2>> {
    return this.read((ctx) => {
      if (typeof paperId !== 'string' || !paperId.trim()) {
        throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'paperId is required');
      }
      const id = paperId.trim();
      const progress = this.paperProgressFromCtx(ctx, id);
      const paper = progress.paper;
      const items: PaperReviewItemV2[] = progress.items.map((item) => {
        const attempts = ctx
          .listAttempts(item.questionId)
          .filter((attempt) => attempt.paperId === paper.id || attempt.id === item.attemptId);
        const attemptIds = new Set(attempts.map((attempt) => attempt.id));
        const corrections = ctx
          .listCorrections(item.questionId)
          .filter((correction) => attemptIds.has(correction.attemptId));
        const reflections = listReflectionsByQuestion(ctx.db, item.questionId).filter(
          (reflection) => attemptIds.has(reflection.attemptId)
        );
        const frozen = paper.frozenQuestions.find((question) => question.id === item.questionId);
        const live = readQuestionRow(ctx, item.questionId);
        const questionAttempts = ctx.listAttempts(item.questionId);
        return {
          ...item,
          attempts,
          questionAttempts,
          corrections,
          timeline: toTimeline(attempts, corrections, reflections),
          evidence: this.resolveEvidenceForEntry(
            ctx,
            id,
            item.questionId,
            live?.sourceAnchor ?? null,
            frozen?.sourceAnchor ?? null
          )
        };
      });
      const answered = items.filter((item) => item.status === 'answered');
      let correctCount = 0;
      const gradeDistribution: Record<1 | 2 | 3 | 4, number> = { 1: 0, 2: 0, 3: 0, 4: 0 };
      const causes = new Map<(typeof ROOT_CAUSES_V2)[number], number>();
      let totalElapsedMs = 0;
      let hesitantCount = 0;
      const retryQuestionIds: string[] = [];
      for (const item of items) {
        totalElapsedMs += item.elapsedMs;
        const latestAttempt =
          item.attempts.find((attempt) => attempt.id === item.attemptId) ??
          item.attempts[item.attempts.length - 1] ??
          null;
        const itemCorrect =
          latestAttempt?.effectiveCorrect ??
          (item.reflection ? verdictForGrade(item.reflection.recallGrade) : false);
        if (item.status === 'answered' && itemCorrect) correctCount += 1;
        if (item.reflection) {
          gradeDistribution[item.reflection.recallGrade] += 1;
          for (const cause of item.reflection.rootCauses) {
            causes.set(cause, (causes.get(cause) ?? 0) + 1);
          }
        }
        const hesitant =
          item.reflection?.effectiveHesitant === true || latestAttempt?.hesitant === true;
        if (item.status === 'answered' && hesitant) hesitantCount += 1;
        if (item.status === 'answered' && (!itemCorrect || hesitant)) {
          retryQuestionIds.push(item.questionId);
        }
      }
      const finalWrongCount = answered.length - correctCount;
      let primaryRootCause: (typeof ROOT_CAUSES_V2)[number] | null = null;
      let primaryCount = 0;
      for (const cause of ROOT_CAUSES_V2) {
        const count = causes.get(cause) ?? 0;
        if (count > primaryCount) {
          primaryCount = count;
          primaryRootCause = cause;
        }
      }
      return {
        paper,
        meta: progress.meta,
        items,
        answeredCount: answered.length,
        correctCount,
        wrongCount: finalWrongCount,
        totalElapsedMs,
        hesitantCount,
        gradeDistribution,
        primaryRootCause: primaryCount > 0 ? primaryRootCause : null,
        retryQuestionIds: [...new Set(retryQuestionIds)],
        completed: progress.completed,
        isLegacy: progress.isLegacy
      } satisfies PaperReviewV2;
    });
  }

  private normalizeSaveProgress(input: SaveItemProgressV2Input): {
    paperId: string;
    questionId: string;
    expectedVersion: number;
    draftAnswer?: string;
    draftScratchpad?: string;
    draftStage?: PaperDraftStageV2;
    elapsedMs?: number;
    currentIndex?: number;
  } {
    const record = assertRecord(input, 'progress');
    assertKnownKeys(
      record,
      [
        'paperId',
        'questionId',
        'expectedVersion',
        'draftAnswer',
        'draftScratchpad',
        'draftStage',
        'elapsedMs',
        'currentIndex'
      ],
      'progress'
    );
    return {
      paperId: requireText(record.paperId, 'paperId', 240),
      questionId: requireText(record.questionId, 'questionId', 240),
      expectedVersion: requireInteger(record.expectedVersion, 'expectedVersion', 1, 1_000_000_000),
      draftAnswer:
        record.draftAnswer === undefined
          ? undefined
          : optionalLongText(record.draftAnswer, 'draftAnswer', MAX_ANSWER_LENGTH),
      draftScratchpad:
        record.draftScratchpad === undefined
          ? undefined
          : optionalLongText(record.draftScratchpad, 'draftScratchpad', MAX_ANSWER_LENGTH),
      draftStage: record.draftStage === undefined ? undefined : assertDraftStage(record.draftStage),
      elapsedMs:
        record.elapsedMs === undefined
          ? undefined
          : requireInteger(record.elapsedMs, 'elapsedMs', 0, 86_400_000),
      currentIndex:
        record.currentIndex === undefined
          ? undefined
          : requireInteger(record.currentIndex, 'currentIndex', 0, 1_000_000)
    };
  }

  private updateStandardItem(
    ctx: PracticeSyncWriteCtx,
    paperId: string,
    questionId: string,
    expectedVersion: number,
    patch: {
      draftAnswer?: string;
      draftScratchpad?: string;
      draftStage?: PaperDraftStageV2;
      elapsedMs?: number;
      currentIndex?: number;
      status?: PaperItemStatusV2;
      attemptId?: string | null;
      bumpVersion?: boolean;
    }
  ): PaperItemUpdateV2 {
    const paper = ctx.getPaper(paperId);
    if (!paper) throw domainError(PracticeV2ErrorCode.NOT_FOUND, 'paper not found');
    const meta = readPaperMeta(ctx.db, paperId);
    if (!meta) {
      throw domainError(PracticeV2ErrorCode.NOT_FOUND, 'paper has no Practice V2 metadata');
    }
    if (meta.statusDetail === 'completed' || meta.statusDetail === 'finished') {
      throw domainError(PracticeV2ErrorCode.PAPER_COMPLETED, 'paper is already completed');
    }
    if (
      patch.currentIndex !== undefined &&
      patch.currentIndex >= listPaperItems(ctx.db, paperId).length
    ) {
      throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'currentIndex is out of range');
    }
    const item = readPaperItem(ctx.db, paperId, questionId);
    if (!item) {
      throw domainError(PracticeV2ErrorCode.NOT_FOUND, 'paper item not found');
    }
    if (item.status === 'unavailable') {
      const liveQuestion = ctx.getStoredQuestion(questionId, ctx.now, false);
      if (!liveQuestion || readQuestionMeta(ctx.db, questionId)?.archivedAt) {
        throw domainError(PracticeV2ErrorCode.QUESTION_UNAVAILABLE, 'question is unavailable');
      }
      patch.status = 'pending';
    }
    if (item.status === 'answered') {
      throw domainError(PracticeV2ErrorCode.ALREADY_ANSWERED, 'question was already answered');
    }
    if (
      patch.currentIndex !== undefined &&
      patch.currentIndex !== meta.currentIndex &&
      patch.currentIndex > item.orderIndex
    ) {
      patch.currentIndex = Math.min(patch.currentIndex, item.orderIndex);
    }
    if (item.version !== expectedVersion) {
      throw domainError(
        PracticeV2ErrorCode.STALE_VERSION,
        'paper item version changed; reload before saving',
        { expectedVersion, actualVersion: item.version }
      );
    }
    const next: PaperItemV2 = {
      ...item,
      draftAnswer: patch.draftAnswer !== undefined ? patch.draftAnswer : item.draftAnswer,
      draftScratchpad:
        patch.draftScratchpad !== undefined ? patch.draftScratchpad : item.draftScratchpad,
      draftStage: patch.draftStage ?? item.draftStage,
      elapsedMs: Math.max(
        item.elapsedMs,
        patch.elapsedMs !== undefined ? patch.elapsedMs : item.elapsedMs
      ),
      version: patch.bumpVersion === false ? item.version : item.version + 1,
      updatedAt: ctx.now.toISOString()
    };
    if (patch.status !== undefined) next.status = patch.status;
    if (patch.attemptId !== undefined) next.attemptId = patch.attemptId;
    if (!updatePaperItemWithVersion(ctx.db, next, expectedVersion)) {
      throw domainError(
        PracticeV2ErrorCode.STALE_VERSION,
        'paper item version changed; reload before saving'
      );
    }
    const nextPending =
      patch.status === 'skipped'
        ? listPaperItems(ctx.db, paperId).find((entry) => entry.status === 'pending')
        : null;
    const nextCurrentIndex = patch.currentIndex ?? nextPending?.orderIndex ?? meta.currentIndex;
    const nextMeta: PaperMetaV2 = {
      ...meta,
      currentIndex: nextCurrentIndex,
      version: meta.version + 1,
      statusDetail: 'in_progress',
      updatedAt: ctx.now.toISOString()
    };
    writePaperMeta(ctx.db, nextMeta);
    return {
      item: next,
      currentIndex: nextMeta.currentIndex,
      paperVersion: nextMeta.version
    };
  }

  async saveItemProgressV2(
    input: SaveItemProgressV2Input
  ): Promise<PracticeV2Result<PaperItemUpdateV2>> {
    try {
      const normalized = this.normalizeSaveProgress(input);
      return practiceV2Success(
        this.base.runWriteSync((ctx) =>
          this.updateStandardItem(
            ctx,
            normalized.paperId,
            normalized.questionId,
            normalized.expectedVersion,
            {
              draftAnswer: normalized.draftAnswer,
              draftScratchpad: normalized.draftScratchpad,
              draftStage: normalized.draftStage,
              elapsedMs: normalized.elapsedMs,
              currentIndex: normalized.currentIndex
            }
          )
        )
      );
    } catch (error) {
      return this.toFailure(error);
    }
  }

  async skipItemV2(input: SkipPaperItemV2Input): Promise<PracticeV2Result<PaperItemUpdateV2>> {
    try {
      const record = assertRecord(input, 'skip');
      assertKnownKeys(record, ['paperId', 'questionId', 'expectedVersion', 'currentIndex'], 'skip');
      const paperId = requireText(record.paperId, 'paperId', 240);
      const questionId = requireText(record.questionId, 'questionId', 240);
      const expectedVersion = requireInteger(
        record.expectedVersion,
        'expectedVersion',
        1,
        1_000_000_000
      );
      const currentIndex =
        record.currentIndex === undefined
          ? undefined
          : requireInteger(record.currentIndex, 'currentIndex', 0, 1_000_000);
      return practiceV2Success(
        this.base.runWriteSync((ctx) => {
          const item = readPaperItem(ctx.db, paperId, questionId);
          if (!item) throw domainError(PracticeV2ErrorCode.NOT_FOUND, 'paper item not found');
          if (item.status === 'answered') {
            throw domainError(
              PracticeV2ErrorCode.ALREADY_ANSWERED,
              'question was already answered'
            );
          }
          if (item.status === 'unavailable') {
            const liveQuestion = ctx.getStoredQuestion(questionId, ctx.now, false);
            if (!liveQuestion || readQuestionMeta(ctx.db, questionId)?.archivedAt) {
              throw domainError(
                PracticeV2ErrorCode.QUESTION_UNAVAILABLE,
                'question is unavailable'
              );
            }
          }
          return this.updateStandardItem(ctx, paperId, questionId, expectedVersion, {
            status: 'skipped',
            currentIndex
          });
        })
      );
    } catch (error) {
      return this.toFailure(error);
    }
  }

  async finishPaperV2(input: FinishPaperV2Input): Promise<PracticeV2Result<PaperProgressV2>> {
    try {
      const record = assertRecord(input, 'finish');
      assertKnownKeys(record, ['paperId', 'expectedVersion'], 'finish');
      const paperId = requireText(record.paperId, 'paperId', 240);
      const expectedVersion =
        record.expectedVersion === undefined
          ? null
          : requireInteger(record.expectedVersion, 'expectedVersion', 1, 1_000_000_000);
      return practiceV2Success(
        this.base.runWriteSync((ctx) => {
          const paper = ctx.getPaper(paperId);
          if (!paper) throw domainError(PracticeV2ErrorCode.NOT_FOUND, 'paper not found');
          const meta = readPaperMeta(ctx.db, paperId);
          if (!meta) {
            throw domainError(
              PracticeV2ErrorCode.NOT_FOUND,
              'finishPaperV2 only accepts Practice V2 papers'
            );
          }
          if (expectedVersion !== null && meta.version !== expectedVersion) {
            throw domainError(
              PracticeV2ErrorCode.STALE_VERSION,
              'paper version changed; reload before finishing',
              { expectedVersion, actualVersion: meta.version }
            );
          }
          if (meta.statusDetail !== 'completed' && meta.statusDetail !== 'finished') {
            const nowIso = ctx.now.toISOString();
            const existingItems = listPaperItems(ctx.db, paperId);
            const hadPending = existingItems.some((item) => item.status === 'pending');
            for (const item of existingItems) {
              if (item.status === 'pending') {
                const liveQuestion = ctx.getStoredQuestion(item.questionId, ctx.now, false);
                const archived = readQuestionMeta(ctx.db, item.questionId)?.archivedAt;
                const next: PaperItemV2 = {
                  ...item,
                  status: liveQuestion && !archived ? 'skipped' : 'unavailable',
                  version: item.version + 1,
                  updatedAt: nowIso
                };
                updatePaperItemWithVersion(ctx.db, next, item.version);
              }
            }
            ctx.completePaper(paperId, nowIso);
            writePaperMeta(ctx.db, {
              ...meta,
              statusDetail: hadPending ? 'finished' : 'completed',
              version: meta.version + 1,
              updatedAt: nowIso
            });
          }
          return this.paperProgressFromCtx(ctx, paperId);
        })
      );
    } catch (error) {
      return this.toFailure(error);
    }
  }

  private normalizeSubmitInput(input: SubmitAttemptV2Input): NormalizedSubmitInput {
    const record = assertRecord(input, 'attempt');
    assertKnownKeys(
      record,
      [
        'requestId',
        'paperId',
        'questionId',
        'expectedVersion',
        'userAnswer',
        'activeMs',
        'recallGrade',
        'manualHesitant',
        'userDismissedHesitation',
        'processTags',
        'rootCauses',
        'scratchpadText',
        'reflectionNote'
      ],
      'attempt'
    );
    return {
      requestId: requireText(record.requestId, 'requestId', 160),
      paperId: requireText(record.paperId, 'paperId', 240),
      questionId: requireText(record.questionId, 'questionId', 240),
      expectedVersion: requireInteger(record.expectedVersion, 'expectedVersion', 1, 1_000_000_000),
      userAnswer: optionalLongText(record.userAnswer, 'userAnswer', MAX_ANSWER_LENGTH),
      activeMs: requireInteger(record.activeMs, 'activeMs', 0, 86_400_000),
      recallGrade: assertRecallGrade(record.recallGrade),
      manualHesitant: requireBoolean(record.manualHesitant, 'manualHesitant'),
      userDismissedHesitation: requireBoolean(
        record.userDismissedHesitation,
        'userDismissedHesitation'
      ),
      processTags: normalizeClientProcessTags(record.processTags, 'processTags'),
      rootCauses: normalizeRootCauseList(record.rootCauses, 'rootCauses'),
      scratchpadText: optionalLongText(record.scratchpadText, 'scratchpadText', MAX_ANSWER_LENGTH),
      reflectionNote: optionalLongText(record.reflectionNote, 'reflectionNote', MAX_NOTE_LENGTH)
    };
  }

  async submitAttemptV2(
    input: SubmitAttemptV2Input
  ): Promise<PracticeV2Result<SubmitAttemptV2Result>> {
    try {
      const normalized = this.normalizeSubmitInput(input);
      return practiceV2Success(
        this.base.runWriteSync((ctx) => {
          const command = 'submitAttemptV2';
          const hash = inputHash(normalized);
          const replay = readIdempotency(ctx.db, normalized.requestId);
          if (replay) {
            if (replay.command !== command || replay.inputHash !== hash) {
              throw domainError(
                PracticeV2ErrorCode.CONFLICT,
                'requestId was already used for a different request'
              );
            }
            return JSON.parse(replay.resultJson) as SubmitAttemptV2Result;
          }
          const paper = ctx.getPaper(normalized.paperId);
          if (!paper) throw domainError(PracticeV2ErrorCode.NOT_FOUND, 'paper not found');
          const meta = readPaperMeta(ctx.db, normalized.paperId);
          if (!meta) {
            throw domainError(PracticeV2ErrorCode.NOT_FOUND, 'paper has no Practice V2 metadata');
          }
          if (meta.statusDetail === 'completed' || meta.statusDetail === 'finished') {
            throw domainError(PracticeV2ErrorCode.PAPER_COMPLETED, 'paper is already completed');
          }
          if (!orderedQuestionIds(paper).includes(normalized.questionId)) {
            throw domainError(
              PracticeV2ErrorCode.QUESTION_UNAVAILABLE,
              'question does not belong to this paper'
            );
          }
          const item = readPaperItem(ctx.db, normalized.paperId, normalized.questionId);
          if (!item) throw domainError(PracticeV2ErrorCode.NOT_FOUND, 'paper item not found');
          if (item.status === 'answered') {
            throw domainError(
              PracticeV2ErrorCode.ALREADY_ANSWERED,
              'question was already answered'
            );
          }
          if (item.status === 'unavailable') {
            const liveQuestion = ctx.getStoredQuestion(normalized.questionId, ctx.now, false);
            if (!liveQuestion) {
              throw domainError(
                PracticeV2ErrorCode.QUESTION_UNAVAILABLE,
                'question is unavailable'
              );
            }
          }
          if (item.version !== normalized.expectedVersion) {
            throw domainError(
              PracticeV2ErrorCode.STALE_VERSION,
              'paper item version changed; reload before submitting',
              { expectedVersion: normalized.expectedVersion, actualVersion: item.version }
            );
          }
          const stored = ctx.getStoredQuestion(normalized.questionId, ctx.now, false);
          if (!stored) {
            const fresh = readQuestionRow(ctx, normalized.questionId);
            if (!fresh) {
              throw domainError(PracticeV2ErrorCode.QUESTION_UNAVAILABLE, 'question was removed');
            }
          }
          const questionMeta = readQuestionMeta(ctx.db, normalized.questionId);
          if (questionMeta?.archivedAt) {
            throw domainError(PracticeV2ErrorCode.QUESTION_UNAVAILABLE, 'question is archived');
          }
          const activeSeconds = normalized.activeMs / 1000;
          const autoHesitated = meta.thresholdSeconds > 0 && activeSeconds >= meta.thresholdSeconds;
          const guessed = normalized.processTags.includes('guessed');
          const effectiveHesitant =
            (autoHesitated && !normalized.userDismissedHesitation) ||
            normalized.manualHesitant ||
            normalized.recallGrade === 2 ||
            guessed;
          const originalCorrect = verdictForGrade(normalized.recallGrade);
          const confidence = confidenceFor(effectiveHesitant, normalized.processTags);
          const processTags: AttemptReflectionV2['processTags'] = [
            ...(autoHesitated ? ['auto_hesitated' as const] : []),
            ...normalized.processTags
          ];
          const submitResult = this.base.submitAttemptInTx(
            ctx,
            {
              questionId: normalized.questionId,
              paperId: normalized.paperId,
              userAnswer: normalized.userAnswer,
              isCorrect: originalCorrect,
              activeSeconds,
              confidence,
              userNote: normalized.reflectionNote
            },
            {
              allowV2ManagedPaper: true,
              precomputed: {
                isCorrect: originalCorrect,
                hesitant: effectiveHesitant,
                confidence,
                examDate: meta.examCutoffIso
              }
            }
          );
          if (!submitResult.ok || !submitResult.attempt) {
            throw domainError(
              PracticeV2ErrorCode.CONFLICT,
              submitResult.error ?? 'attempt could not be recorded'
            );
          }
          const attempt = submitResult.attempt;
          const reflection: AttemptReflectionV2 = {
            attemptId: attempt.id,
            questionId: normalized.questionId,
            paperId: normalized.paperId,
            examCutoffIso: meta.examCutoffIso,
            recallGrade: normalized.recallGrade,
            rootCauses: normalized.rootCauses,
            processTags,
            autoHesitated,
            userDismissedHesitation: normalized.userDismissedHesitation,
            manualHesitant: normalized.manualHesitant,
            scratchpadText: normalized.scratchpadText,
            reflectionNote: normalized.reflectionNote,
            createdAt: attempt.createdAt,
            updatedAt: attempt.createdAt,
            effectiveHesitant
          };
          writeAttemptReflection(ctx.db, reflection);
          const nextItem: PaperItemV2 = {
            ...item,
            status: 'answered',
            attemptId: attempt.id,
            draftAnswer: normalized.userAnswer,
            draftScratchpad: normalized.scratchpadText,
            draftStage: 'review',
            elapsedMs: Math.max(item.elapsedMs, normalized.activeMs),
            version: item.version + 1,
            updatedAt: attempt.createdAt
          };
          if (!updatePaperItemWithVersion(ctx.db, nextItem, item.version)) {
            throw domainError(
              PracticeV2ErrorCode.STALE_VERSION,
              'paper item version changed during submit'
            );
          }
          const remaining = this.paperProgressFromCtx(ctx, normalized.paperId).items.filter(
            (paperItem) =>
              paperItem.questionAvailable &&
              (paperItem.status === 'pending' || paperItem.status === 'skipped')
          );
          const nextPending = remaining.find((paperItem) => paperItem.status === 'pending');
          const nextSkipped = remaining.find((paperItem) => paperItem.status === 'skipped');
          const allDone = !nextPending && !nextSkipped;
          const nextQuestionId = allDone
            ? null
            : (nextPending?.questionId ?? nextSkipped?.questionId ?? null);
          let completed = false;
          let statusDetail: PaperMetaV2['statusDetail'] = meta.statusDetail;
          const nextPaperVersion = meta.version + 1;
          if (allDone) {
            const nowIso = ctx.now.toISOString();
            ctx.completePaper(normalized.paperId, nowIso);
            completed = true;
            statusDetail = 'completed';
          }
          writePaperMeta(ctx.db, {
            ...meta,
            currentIndex: nextQuestionId
              ? Math.max(
                  0,
                  orderedQuestionIds(paper).findIndex((id) => id === nextQuestionId)
                )
              : meta.currentIndex,
            version: nextPaperVersion,
            statusDetail,
            updatedAt: ctx.now.toISOString()
          });
          const result: SubmitAttemptV2Result = {
            attemptId: attempt.id,
            paperId: normalized.paperId,
            questionId: normalized.questionId,
            userAnswer: normalized.userAnswer,
            createdAt: attempt.createdAt,
            originalCorrect,
            effectiveCorrect: originalCorrect,
            recallGrade: normalized.recallGrade,
            effectiveHesitant,
            autoHesitated,
            userDismissedHesitation: normalized.userDismissedHesitation,
            manualHesitant: normalized.manualHesitant,
            thresholdSeconds: meta.thresholdSeconds,
            confidence,
            processTags,
            rootCauses: normalized.rootCauses,
            itemVersion: nextItem.version,
            paperVersion: nextPaperVersion,
            nextQuestionId,
            completed,
            reflection
          };
          insertIdempotency(ctx.db, {
            requestId: normalized.requestId,
            command,
            inputHash: hash,
            resultJson: JSON.stringify(result),
            createdAt: ctx.now.toISOString()
          });
          return result;
        })
      );
    } catch (error) {
      return this.toFailure(error);
    }
  }

  async correctAttemptV2(
    input: CorrectAttemptV2Input
  ): Promise<PracticeV2Result<CorrectAttemptV2Result>> {
    try {
      const record = assertRecord(input, 'correction');
      assertKnownKeys(record, ['requestId', 'attemptId', 'newCorrect', 'reason'], 'correction');
      const attemptId = requireText(record.attemptId, 'attemptId', 240);
      const newCorrect = requireBoolean(record.newCorrect, 'newCorrect');
      const reason = requireText(record.reason, 'reason', MAX_NOTE_LENGTH);
      const requestId =
        record.requestId === undefined ? null : requireText(record.requestId, 'requestId', 160);
      const result = this.base.runWriteSync((ctx) => {
        const command = 'correctAttemptV2';
        const hash = inputHash({ attemptId, newCorrect, reason });
        if (requestId) {
          const replay = readIdempotency(ctx.db, requestId);
          if (replay) {
            if (replay.command !== command || replay.inputHash !== hash) {
              throw domainError(
                PracticeV2ErrorCode.CONFLICT,
                'requestId was already used for a different request'
              );
            }
            return JSON.parse(replay.resultJson) as CorrectAttemptV2Result;
          }
        }
        const existingAttempt = ctx.getAttempt(attemptId);
        if (!existingAttempt) {
          throw domainError(PracticeV2ErrorCode.NOT_FOUND, 'attempt not found');
        }
        if (!ctx.getStoredQuestion(existingAttempt.questionId, ctx.now, false)) {
          throw domainError(PracticeV2ErrorCode.NOT_FOUND, 'question not found');
        }
        const corrected = this.base.correctAttemptInTx(ctx, {
          attemptId,
          newCorrect,
          reason
        });
        if (!corrected.ok || !corrected.correction || !corrected.question) {
          throw domainError(
            PracticeV2ErrorCode.CONFLICT,
            corrected.error ?? 'correction could not be recorded'
          );
        }
        const paperId = existingAttempt.paperId;
        if (paperId) {
          const reflection = readAttemptReflection(ctx.db, attemptId);
          if (reflection) {
            const item = readPaperItem(ctx.db, paperId, corrected.question.id);
            if (item) {
              const nextItem: PaperItemV2 = {
                ...item,
                attemptId,
                version: item.version + 1,
                updatedAt: ctx.now.toISOString()
              };
              if (!updatePaperItemWithVersion(ctx.db, nextItem, item.version)) {
                throw domainError(
                  PracticeV2ErrorCode.STALE_VERSION,
                  'paper item version changed during correction'
                );
              }
            }
          }
        }
        const outcome: CorrectAttemptV2Result = {
          correction: corrected.correction,
          question: corrected.question,
          reflection: readAttemptReflection(ctx.db, attemptId)
        };
        if (requestId) {
          insertIdempotency(ctx.db, {
            requestId,
            command,
            inputHash: hash,
            resultJson: JSON.stringify(outcome),
            createdAt: ctx.now.toISOString()
          });
        }
        return outcome;
      });
      return practiceV2Success(result);
    } catch (error) {
      return this.toFailure(error);
    }
  }

  async listQuestionsV2(
    filter?: ListQuestionsV2Filter
  ): Promise<PracticeV2Result<PracticeV2Page<QuestionListItemV2>>> {
    return this.read((ctx) => {
      const prefs = this.getPrefsFromCtx(ctx);
      const normalized = normalizeListFilter(filter, prefs);
      const { questions, metaById } = readQuestionsAndMeta(ctx);
      const noteCounts = countNotesByQuestion(ctx.db);
      const hesitantCounts = hesitantCountsByQuestion(ctx);
      const reflections = latestReflectionsByQuestion(ctx);
      const items: QuestionListItemV2[] = [];
      for (const question of questions) {
        const meta = metaById.get(question.id) ?? null;
        if (normalized.archiveStatus === 'active' && meta?.archivedAt) continue;
        if (normalized.archiveStatus === 'archived' && !meta?.archivedAt) continue;
        if (normalized.buckets && !normalized.buckets.includes(question.bucket)) continue;
        if (normalized.types && !normalized.types.includes(question.type)) continue;
        if (normalized.subject && question.subject !== normalized.subject) continue;
        if (normalized.module && question.module !== normalized.module) continue;
        if (normalized.chapter && question.chapter !== normalized.chapter) continue;
        if (normalized.topic && question.topic !== normalized.topic) continue;
        const query = normalized.search?.toLowerCase() ?? '';
        if (query) {
          const haystack = [
            question.stem,
            question.answer,
            question.analysis,
            question.subject,
            question.module,
            question.chapter,
            question.topic,
            question.options.join(' ')
          ]
            .join('\n')
            .toLowerCase();
          if (!haystack.includes(query)) continue;
        }
        const evidence = this.resolveEvidenceForEntry(
          ctx,
          null,
          question.id,
          question.sourceAnchor,
          null
        );
        if (normalized.sourceKind) {
          const actualKind = evidence.target?.kind ?? 'none';
          if (actualKind !== normalized.sourceKind) continue;
        }
        const questionReflections = reflections.get(question.id) ?? [];
        const latest = questionReflections[0] ?? null;
        if (normalized.rootCause) {
          if (
            meta?.initialRootCause !== normalized.rootCause &&
            !latest?.rootCauses.includes(normalized.rootCause)
          ) {
            continue;
          }
        }
        items.push({
          question,
          archivedAt: meta?.archivedAt ?? null,
          initialRootCause: meta?.initialRootCause ?? null,
          latestRootCauses: latest?.rootCauses ?? [],
          effectiveRootCauses: questionEffectiveRootCauses(meta, reflections, question.id),
          hesitantCount: hesitantCounts.get(question.id) ?? 0,
          evidence: evidence.target,
          evidenceKind: evidence.target?.kind ?? null,
          evidenceRevision: meta?.evidenceRevision ?? 0,
          noteCount: noteCounts.get(question.id) ?? 0
        });
      }
      const sorted = sortQuestionList(items, normalized.sort);
      const offset = normalized.offset ?? 0;
      const limit = normalized.limit ?? 100;
      return {
        items: sorted.slice(offset, offset + limit),
        total: sorted.length,
        limit,
        offset
      };
    });
  }

  async getQuestionDetailV2(questionId: string): Promise<PracticeV2Result<QuestionDetailV2>> {
    return this.read((ctx) => {
      const id = requireText(questionId, 'questionId', 240);
      const question = readQuestionRow(ctx, id);
      const meta = readQuestionMeta(ctx.db, id);
      const frozen = (() => {
        for (const paper of ctx.listPapers()) {
          const match = paper.frozenQuestions.find((entry) => entry.id === id);
          if (match) return match;
        }
        return null;
      })();
      if (!question && !frozen) {
        throw domainError(PracticeV2ErrorCode.NOT_FOUND, 'question not found');
      }
      const attempts = ctx.listAttempts(id);
      const corrections = ctx.listCorrections(id);
      const reflections = listReflectionsByQuestion(ctx.db, id);
      const notes = listQuestionNotes(ctx.db, id);
      const revisions = ctx.listQuestionRevisions(id).map((revision) => ({
        id: revision.id,
        questionId: revision.questionId,
        revision: revision.revision,
        changedFields: revision.changedFields,
        snapshot: revision.snapshot,
        createdAt: revision.createdAt
      }));
      const effectiveQuestion = question ?? frozen;
      if (!effectiveQuestion) {
        throw domainError(PracticeV2ErrorCode.NOT_FOUND, 'question not found');
      }
      return {
        question: effectiveQuestion,
        meta: mapMetaRow(meta, id),
        evidence: this.resolveEvidenceForEntry(
          ctx,
          null,
          id,
          question?.sourceAnchor ?? null,
          frozen?.sourceAnchor ?? null
        ),
        attempts,
        corrections,
        reflections,
        notes,
        revisions,
        timeline: toTimeline(attempts, corrections, reflections)
      } satisfies QuestionDetailV2;
    });
  }

  private normalizeQuestionMutationInput(
    input: CreateQuestionV2Input,
    field: string
  ): CreateQuestionV2Input & {
    options: string[];
    evidenceProvided: boolean;
  } {
    const record = assertRecord(input, field);
    assertKnownKeys(
      record,
      [
        'subject',
        'module',
        'chapter',
        'topic',
        'type',
        'stem',
        'options',
        'answer',
        'analysis',
        'initialRootCause',
        'evidence',
        'requestId'
      ],
      field
    );
    const options = record.options === undefined ? [] : record.options;
    if (!Array.isArray(options)) {
      throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'options must be an array');
    }
    const evidenceProvided = record.evidence !== undefined;
    return {
      subject: requireText(record.subject, 'subject', 160),
      module: optionalText(record.module, 'module', 160),
      chapter: optionalText(record.chapter, 'chapter', 160),
      topic: optionalText(record.topic, 'topic', 160),
      type: assertQuestionType(record.type),
      stem: requireText(record.stem, 'stem', 200_000),
      options: options.map((item, index) => requireText(item, `options[${index}]`, 20_000)),
      answer: optionalLongText(record.answer, 'answer', MAX_ANSWER_LENGTH),
      analysis: optionalLongText(record.analysis, 'analysis', MAX_ANSWER_LENGTH),
      initialRootCause:
        record.initialRootCause === undefined || record.initialRootCause === null
          ? null
          : assertRootCause(record.initialRootCause, 'initialRootCause'),
      evidence: normalizeEvidenceTargetV2(record.evidence, 'evidence'),
      evidenceProvided,
      requestId:
        record.requestId === undefined ? undefined : requireText(record.requestId, 'requestId', 160)
    };
  }

  private insertQuestionMeta(
    ctx: PracticeSyncWriteCtx,
    questionId: string,
    initialRootCause: (typeof ROOT_CAUSES_V2)[number] | null,
    evidence: EvidenceTargetV2 | null,
    evidenceProvided: boolean
  ): void {
    writeQuestionMeta(ctx.db, {
      questionId,
      archivedAt: null,
      initialRootCause,
      evidenceJson:
        evidenceProvided && evidence !== null
          ? JSON.stringify(evidence)
          : evidenceProvided
            ? 'null'
            : null,
      evidenceRevision: evidenceProvided ? 1 : 0,
      updatedAt: ctx.now.toISOString()
    });
  }

  async createQuestionV2(
    input: CreateQuestionV2Input
  ): Promise<PracticeV2Result<QuestionMutationResultV2>> {
    try {
      const normalized = this.normalizeQuestionMutationInput(input, 'question');
      return practiceV2Success(
        this.base.runWriteSync((ctx) => {
          const command = 'createQuestionV2';
          if (normalized.requestId) {
            const hash = inputHash(normalized);
            const replay = readIdempotency(ctx.db, normalized.requestId);
            if (replay) {
              if (replay.command !== command || replay.inputHash !== hash) {
                throw domainError(
                  PracticeV2ErrorCode.CONFLICT,
                  'requestId was already used for a different request'
                );
              }
              return JSON.parse(replay.resultJson) as QuestionMutationResultV2;
            }
          }
          const created = this.base.createQuestionInTx(
            ctx,
            {
              subject: normalized.subject,
              module: normalized.module,
              chapter: normalized.chapter,
              topic: normalized.topic,
              type: normalized.type,
              stem: normalized.stem,
              options: normalized.options,
              answer: normalized.answer ?? '',
              analysis: normalized.analysis ?? '',
              imageRelPath: null,
              sourceAnchor: legacyAnchorFromEvidenceTarget(normalized.evidence ?? null)
            },
            { allowEmptyAnswer: true }
          );
          if (!created.ok || !created.question) {
            throw domainError(
              PracticeV2ErrorCode.INVALID_INPUT,
              created.error ?? 'question could not be created'
            );
          }
          this.insertQuestionMeta(
            ctx,
            created.question.id,
            normalized.initialRootCause ?? null,
            normalized.evidence ?? null,
            normalized.evidenceProvided
          );
          const result: QuestionMutationResultV2 = {
            question: created.question,
            meta: mapMetaRow(readQuestionMeta(ctx.db, created.question.id), created.question.id)
          };
          if (normalized.requestId) {
            insertIdempotency(ctx.db, {
              requestId: normalized.requestId,
              command,
              inputHash: inputHash(normalized),
              resultJson: JSON.stringify(result),
              createdAt: ctx.now.toISOString()
            });
          }
          return result;
        })
      );
    } catch (error) {
      return this.toFailure(error);
    }
  }

  async updateQuestionV2(
    input: UpdateQuestionV2Input
  ): Promise<PracticeV2Result<QuestionMutationResultV2>> {
    try {
      const record = assertRecord(input, 'question');
      assertKnownKeys(
        record,
        [
          'id',
          'expectedRevision',
          'subject',
          'module',
          'chapter',
          'topic',
          'type',
          'stem',
          'options',
          'answer',
          'analysis',
          'initialRootCause',
          'evidence',
          'requestId'
        ],
        'question'
      );
      const id = requireText(record.id, 'id', 240);
      const expectedRevision = requireInteger(
        record.expectedRevision,
        'expectedRevision',
        1,
        1_000_000_000
      );
      const requestId =
        record.requestId === undefined ? null : requireText(record.requestId, 'requestId', 160);
      const subject =
        record.subject === undefined ? undefined : requireText(record.subject, 'subject', 160);
      const module = optionalText(record.module, 'module', 160);
      const chapter = optionalText(record.chapter, 'chapter', 160);
      const topic = optionalText(record.topic, 'topic', 160);
      const type = record.type === undefined ? undefined : assertQuestionType(record.type);
      const stem =
        record.stem === undefined ? undefined : requireText(record.stem, 'stem', 200_000);
      let options: string[] | undefined;
      if (record.options !== undefined) {
        if (!Array.isArray(record.options)) {
          throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'options must be an array');
        }
        options = record.options.map((item, index) =>
          requireText(item, `options[${index}]`, 20_000)
        );
      }
      const answer =
        record.answer === undefined
          ? undefined
          : optionalLongText(record.answer, 'answer', MAX_ANSWER_LENGTH);
      const analysis =
        record.analysis === undefined
          ? undefined
          : optionalLongText(record.analysis, 'analysis', MAX_ANSWER_LENGTH);
      const initialRootCause =
        record.initialRootCause === undefined
          ? undefined
          : record.initialRootCause === null
            ? null
            : assertRootCause(record.initialRootCause, 'initialRootCause');
      const evidence =
        record.evidence === undefined
          ? undefined
          : normalizeEvidenceTargetV2(record.evidence, 'evidence');
      const result = this.base.runWriteSync((ctx) => {
        const command = 'updateQuestionV2';
        const hash = inputHash({ ...record, expectedRevision });
        if (requestId) {
          const replay = readIdempotency(ctx.db, requestId);
          if (replay) {
            if (replay.command !== command || replay.inputHash !== hash) {
              throw domainError(
                PracticeV2ErrorCode.CONFLICT,
                'requestId was already used for a different request'
              );
            }
            return JSON.parse(replay.resultJson) as QuestionMutationResultV2;
          }
        }
        const existing = ctx.getStoredQuestion(id, ctx.now, true);
        if (!existing) throw domainError(PracticeV2ErrorCode.NOT_FOUND, 'question not found');
        if (existing.question.revision !== expectedRevision) {
          throw domainError(
            PracticeV2ErrorCode.STALE_VERSION,
            'question revision changed; reload before saving',
            { expectedRevision, actualRevision: existing.question.revision }
          );
        }
        const update: UpdateQuestionInput = { id };
        if (subject !== undefined) update.subject = subject;
        if (module !== undefined) update.module = module;
        if (chapter !== undefined) update.chapter = chapter;
        if (topic !== undefined) update.topic = topic;
        if (type !== undefined) update.type = type;
        if (stem !== undefined) update.stem = stem;
        if (options !== undefined) update.options = options;
        if (answer !== undefined) update.answer = answer;
        if (analysis !== undefined) update.analysis = analysis;
        const updated = this.base.updateQuestionInTx(ctx, update, { allowEmptyAnswer: true });
        if (!updated.ok || !updated.question) {
          throw domainError(
            PracticeV2ErrorCode.INVALID_INPUT,
            updated.error ?? 'question could not be updated'
          );
        }
        const currentMeta = readQuestionMeta(ctx.db, id);
        const parsedCurrentEvidence = parseStoredEvidence(currentMeta?.evidenceJson ?? null);
        const evidenceProvided = evidence !== undefined;
        const nextEvidence = evidenceProvided ? (evidence ?? null) : parsedCurrentEvidence.target;
        const currentEvidenceRecorded =
          currentMeta?.evidenceJson !== null && currentMeta?.evidenceJson !== undefined;
        let evidenceChanged = false;
        if (evidenceProvided) {
          if (!currentEvidenceRecorded) {
            evidenceChanged = true;
          } else if (evidence === null) {
            evidenceChanged = currentMeta?.evidenceJson !== 'null';
          } else {
            evidenceChanged =
              !parsedCurrentEvidence.valid ||
              parsedCurrentEvidence.target === null ||
              canonicalJson(parsedCurrentEvidence.target) !== canonicalJson(evidence);
          }
        }
        const currentRootCause = currentMeta?.initialRootCause ?? null;
        const rootCauseChanged =
          initialRootCause !== undefined && initialRootCause !== currentRootCause;

        if (evidenceChanged) {
          const nowIso = ctx.now.toISOString();
          const anchor = legacyAnchorFromEvidenceTarget(nextEvidence);
          ctx.setQuestionSourceAnchor(id, anchor, nowIso);
          const afterContent = ctx.getStoredQuestion(id, ctx.now, false);
          if (afterContent) {
            const nextRevision = afterContent.question.revision + 1;
            ctx.setQuestionRevision(id, nextRevision, nowIso);
            const refreshed = ctx.getStoredQuestion(id, ctx.now, false);
            if (refreshed) {
              ctx.appendQuestionRevision(
                id,
                nextRevision,
                ['sourceAnchor'],
                refreshed.question,
                nowIso
              );
            }
          }
        }

        if (evidenceProvided || rootCauseChanged) {
          const evidenceJson = evidenceChanged
            ? nextEvidence === null
              ? 'null'
              : JSON.stringify(nextEvidence)
            : (currentMeta?.evidenceJson ?? null);
          writeQuestionMeta(ctx.db, {
            questionId: id,
            archivedAt: currentMeta?.archivedAt ?? null,
            initialRootCause: initialRootCause === undefined ? currentRootCause : initialRootCause,
            evidenceJson,
            evidenceRevision: evidenceChanged
              ? (currentMeta?.evidenceRevision ?? 0) + 1
              : (currentMeta?.evidenceRevision ?? 0),
            updatedAt: ctx.now.toISOString()
          });
        }
        const refreshedQuestion =
          ctx.getStoredQuestion(id, ctx.now, false)?.question ?? updated.question;
        const outcome: QuestionMutationResultV2 = {
          question: refreshedQuestion,
          meta: mapMetaRow(readQuestionMeta(ctx.db, id), id)
        };
        if (requestId) {
          insertIdempotency(ctx.db, {
            requestId,
            command,
            inputHash: hash,
            resultJson: JSON.stringify(outcome),
            createdAt: ctx.now.toISOString()
          });
        }
        return outcome;
      });
      return practiceV2Success(result);
    } catch (error) {
      return this.toFailure(error);
    }
  }

  async appendQuestionNoteV2(
    input: AppendQuestionNoteV2Input
  ): Promise<PracticeV2Result<QuestionNoteV2>> {
    try {
      const record = assertRecord(input, 'note');
      assertKnownKeys(record, ['questionId', 'attemptId', 'note', 'requestId'], 'note');
      const questionId = requireText(record.questionId, 'questionId', 240);
      const note = requireText(record.note, 'note', MAX_NOTE_LENGTH);
      const attemptId =
        record.attemptId === undefined || record.attemptId === null
          ? null
          : requireText(record.attemptId, 'attemptId', 240);
      const requestId =
        record.requestId === undefined ? null : requireText(record.requestId, 'requestId', 160);
      return practiceV2Success(
        this.base.runWriteSync((ctx) => {
          const command = 'appendQuestionNoteV2';
          const hash = inputHash({ questionId, attemptId, note });
          if (requestId) {
            const replay = readIdempotency(ctx.db, requestId);
            if (replay) {
              if (replay.command !== command || replay.inputHash !== hash) {
                throw domainError(
                  PracticeV2ErrorCode.CONFLICT,
                  'requestId was already used for a different request'
                );
              }
              return JSON.parse(replay.resultJson) as QuestionNoteV2;
            }
          }
          const question = ctx.getStoredQuestion(questionId, ctx.now, false);
          if (!question) throw domainError(PracticeV2ErrorCode.NOT_FOUND, 'question not found');
          if (attemptId) {
            const attempt = ctx.getAttempt(attemptId);
            if (!attempt || attempt.questionId !== questionId) {
              throw domainError(
                PracticeV2ErrorCode.INVALID_INPUT,
                'attempt does not belong to this question'
              );
            }
          }
          const created: QuestionNoteV2 = {
            id: newId('qnote'),
            questionId,
            attemptId,
            note,
            createdAt: ctx.now.toISOString()
          };
          writeQuestionNote(ctx.db, created);
          if (requestId) {
            insertIdempotency(ctx.db, {
              requestId,
              command,
              inputHash: hash,
              resultJson: JSON.stringify(created),
              createdAt: ctx.now.toISOString()
            });
          }
          return created;
        })
      );
    } catch (error) {
      return this.toFailure(error);
    }
  }

  async archiveQuestionV2(
    input: ArchiveQuestionV2Input
  ): Promise<PracticeV2Result<ArchiveQuestionV2Result>> {
    try {
      const record = assertRecord(input, 'archive');
      assertKnownKeys(record, ['questionId', 'archived'], 'archive');
      const questionId = requireText(record.questionId, 'questionId', 240);
      const archived = requireBoolean(record.archived, 'archived');
      return practiceV2Success(
        this.base.runWriteSync((ctx) => {
          const question = ctx.getStoredQuestion(questionId, ctx.now, false);
          if (!question) throw domainError(PracticeV2ErrorCode.NOT_FOUND, 'question not found');
          const current = readQuestionMeta(ctx.db, questionId);
          const nowIso = ctx.now.toISOString();
          const archivedAt = archived ? (current?.archivedAt ?? nowIso) : null;
          writeQuestionMeta(ctx.db, {
            questionId,
            archivedAt,
            initialRootCause: current?.initialRootCause ?? null,
            evidenceJson: current?.evidenceJson ?? null,
            evidenceRevision: current?.evidenceRevision ?? 0,
            updatedAt: nowIso
          });
          let updatedPaperItems = 0;
          for (const paperMeta of listPaperMetas(ctx.db)) {
            if (paperMeta.statusDetail === 'completed' || paperMeta.statusDetail === 'finished') {
              continue;
            }
            const item = readPaperItem(ctx.db, paperMeta.paperId, questionId);
            if (!item) continue;
            const eligible =
              (archived && item.status === 'pending') ||
              (!archived && item.status === 'unavailable');
            if (!eligible) continue;
            const next: PaperItemV2 = {
              ...item,
              status: archived ? 'unavailable' : 'pending',
              version: item.version + 1,
              updatedAt: nowIso
            };
            if (updatePaperItemWithVersion(ctx.db, next, item.version)) {
              updatedPaperItems += 1;
              writePaperMeta(ctx.db, {
                ...paperMeta,
                version: paperMeta.version + 1,
                updatedAt: nowIso
              });
            }
          }
          return {
            questionId,
            archived,
            archivedAt,
            updatedPaperItems
          } satisfies ArchiveQuestionV2Result;
        })
      );
    } catch (error) {
      return this.toFailure(error);
    }
  }

  async getPrefsV2(): Promise<PracticeV2Result<PracticeV2Prefs>> {
    return this.read((ctx) => this.getPrefsFromCtx(ctx));
  }

  async setPrefsV2(input: SetPrefsV2Input): Promise<PracticeV2Result<PracticeV2Prefs>> {
    try {
      const record = assertRecord(input, 'prefs');
      assertKnownKeys(record, ['hesitateThresholdSeconds', 'defaultBatchSize'], 'prefs');
      return practiceV2Success(
        this.base.runWriteSync((ctx) => {
          const nowIso = ctx.now.toISOString();
          if (record.hesitateThresholdSeconds !== undefined) {
            const value = assertHesitateThreshold(record.hesitateThresholdSeconds);
            writePref(ctx.db, 'hesitateThresholdSeconds', JSON.stringify(value), nowIso);
          }
          if (record.defaultBatchSize !== undefined) {
            const value = assertDefaultBatchSize(record.defaultBatchSize);
            writePref(ctx.db, 'defaultBatchSize', JSON.stringify(value), nowIso);
          }
          return this.getPrefsFromCtx(ctx);
        })
      );
    } catch (error) {
      return this.toFailure(error);
    }
  }

  async resolveEvidenceV2(
    input: ResolveEvidenceV2Input
  ): Promise<PracticeV2Result<EvidenceResolutionV2>> {
    try {
      const record = assertRecord(input, 'evidence');
      assertKnownKeys(record, ['questionId', 'paperId'], 'evidence');
      const questionId = requireText(record.questionId, 'questionId', 240);
      const paperId =
        record.paperId === undefined || record.paperId === null
          ? null
          : requireText(record.paperId, 'paperId', 240);
      return practiceV2Success(
        this.base.runReadSync((ctx) => {
          const live = readQuestionRow(ctx, questionId);
          let frozen: QuestionRecord | null = null;
          if (paperId) {
            const paper = ctx.getPaper(paperId);
            if (!paper) throw domainError(PracticeV2ErrorCode.NOT_FOUND, 'paper not found');
            frozen = paper.frozenQuestions.find((entry) => entry.id === questionId) ?? null;
            if (!orderedQuestionIds(paper).includes(questionId)) {
              throw domainError(
                PracticeV2ErrorCode.QUESTION_UNAVAILABLE,
                'question does not belong to this paper'
              );
            }
          }
          const question = live ?? frozen;
          if (!question) throw domainError(PracticeV2ErrorCode.NOT_FOUND, 'question not found');
          return this.resolveEvidenceForEntry(
            ctx,
            paperId,
            questionId,
            live?.sourceAnchor ?? null,
            frozen?.sourceAnchor ?? null
          );
        })
      );
    } catch (error) {
      return this.toFailure(error);
    }
  }

  async stagePrivateImageV2(
    input: StagePrivateImageV2Input
  ): Promise<PracticeV2Result<StagedPrivateImageV2>> {
    try {
      const record = assertRecord(input, 'image');
      assertKnownKeys(record, ['imageBase64', 'mimeType'], 'image');
      if (record.mimeType !== 'image/png' && record.mimeType !== 'image/jpeg') {
        throw domainError(
          PracticeV2ErrorCode.UNSAFE_ASSET,
          'mimeType must be image/png or image/jpeg'
        );
      }
      if (typeof record.imageBase64 !== 'string') {
        throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'imageBase64 must be a string');
      }
      return practiceV2Success(
        this.requireAssets().stagePrivateImage(
          { imageBase64: record.imageBase64, mimeType: record.mimeType },
          this.now()
        )
      );
    } catch (error) {
      return this.toFailure(error);
    }
  }

  async commitPrivateImageV2(
    input: CommitPrivateImageV2Input
  ): Promise<PracticeV2Result<PrivateImageAssetV2>> {
    try {
      const record = assertRecord(input, 'commit-image');
      assertKnownKeys(record, ['uploadId', 'questionId', 'slot'], 'commit-image');
      const uploadId = requireText(record.uploadId, 'uploadId', 80);
      const questionId = requireText(record.questionId, 'questionId', 240);
      const slot = assertAssetSlot(record.slot);
      const now = this.now();
      const assets = this.requireAssets();
      const published = assets.publishStagedImage(uploadId, now);
      let committed: PrivateImageAssetV2 | null = null;
      try {
        committed = this.base.runWriteSync((ctx) => {
          const question = ctx.getStoredQuestion(questionId, ctx.now, false);
          if (!question) throw domainError(PracticeV2ErrorCode.NOT_FOUND, 'question not found');
          const publicAsset = privateImageAssetToPublic(
            published,
            questionId,
            slot,
            ctx.now.toISOString()
          );
          writeAsset(ctx.db, publicAsset);
          if (slot === 'stem') {
            ctx.setQuestionImageRelPath(questionId, publicAsset.relPath, ctx.now.toISOString());
          }
          return publicAsset;
        });
        assets.finalizeStagedUpload(uploadId);
        return practiceV2Success(committed);
      } catch (error) {
        assets.removePublishedAsset(published.relPath);
        throw error;
      }
    } catch (error) {
      return this.toFailure(error);
    }
  }

  private buildExportSnapshot(
    ctx: PracticeSyncReadCtx,
    input: PreviewSheetV2Input | ExportSheetV2Input
  ): ExportSheetSnapshotV2 {
    const { source, options } = validateExportSheetSourceInput(input);
    let questions: ExportSheetQuestionSourceV2[];
    let title: string;
    let sourceKind: ExportSheetSnapshotV2['sourceKind'];
    if (source.kind === 'paper') {
      const paper = ctx.getPaper(source.paperId);
      if (!paper) throw domainError(PracticeV2ErrorCode.NOT_FOUND, 'paper not found');
      const frozen = frozenQuestionMap(paper);
      questions = orderedQuestionIds(paper).map((questionId) => {
        const frozenQuestion = frozen.get(questionId);
        const live = readQuestionRow(ctx, questionId);
        const question = frozenQuestion ?? live;
        if (!question) {
          throw domainError(
            PracticeV2ErrorCode.QUESTION_UNAVAILABLE,
            'export references a missing question'
          );
        }
        const attempts = ctx
          .listAttempts(questionId)
          .filter((attempt) => attempt.paperId === paper.id);
        const attemptIds = new Set(attempts.map((attempt) => attempt.id));
        const corrections = ctx
          .listCorrections(questionId)
          .filter((correction) => attemptIds.has(correction.attemptId));
        const reflections = listReflectionsByQuestion(ctx.db, questionId).filter((reflection) =>
          attemptIds.has(reflection.attemptId)
        );
        const frozenImagePath = question.imageRelPath;
        const assets = frozenImagePath
          ? listAssetsByQuestion(ctx.db, questionId).filter(
              (asset) => asset.relPath === frozenImagePath
            )
          : [];
        return {
          question,
          evidence: this.resolveEvidenceForEntry(
            ctx,
            paper.id,
            questionId,
            live?.sourceAnchor ?? null,
            frozenQuestion?.sourceAnchor ?? null
          ),
          assets,
          timeline: toTimeline(attempts, corrections, reflections)
        };
      });
      title = options.title ?? paper.title;
      sourceKind = 'paper';
    } else {
      const seen = new Set<string>();
      questions = [];
      for (const questionId of source.questionIds) {
        if (seen.has(questionId)) continue;
        seen.add(questionId);
        const question = readQuestionRow(ctx, questionId);
        if (!question) {
          throw domainError(
            PracticeV2ErrorCode.QUESTION_UNAVAILABLE,
            'export references a missing question',
            { questionId }
          );
        }
        if (readQuestionMeta(ctx.db, questionId)?.archivedAt) {
          throw domainError(
            PracticeV2ErrorCode.QUESTION_UNAVAILABLE,
            'export references an archived question',
            { questionId }
          );
        }
        const attempts = ctx.listAttempts(questionId);
        const corrections = ctx.listCorrections(questionId);
        const reflections = listReflectionsByQuestion(ctx.db, questionId);
        questions.push({
          question,
          evidence: this.resolveEvidenceForEntry(
            ctx,
            null,
            questionId,
            question.sourceAnchor,
            null
          ),
          assets: listAssetsByQuestion(ctx.db, questionId),
          timeline: toTimeline(attempts, corrections, reflections)
        });
      }
      title = options.title ?? '错题练习纸';
      sourceKind = 'questions';
    }
    return {
      title,
      sourceKind,
      createdAt: ctx.now.toISOString(),
      questions
    };
  }

  async previewSheetV2(
    input: PreviewSheetV2Input
  ): Promise<PracticeV2Result<ExportSheetPreviewV2>> {
    try {
      return this.read((ctx) => {
        const snapshot = this.buildExportSnapshot(ctx, input);
        return this.requireExporter().prepare(input, snapshot).preview;
      });
    } catch (error) {
      return this.toFailure(error);
    }
  }

  private async prepareForExport(input: ExportSheetV2Input): Promise<PreparedExport> {
    const snapshot = this.base.runReadSync((ctx) => this.buildExportSnapshot(ctx, input));
    const prepared = this.requireExporter().prepare(input, snapshot);
    return { prepared };
  }

  async exportSheetV2(input: ExportSheetV2Input): Promise<PracticeV2Result<ExportSheetV2Result>> {
    try {
      const record = assertRecord(input, 'export');
      if (record.format !== 'markdown' && record.format !== 'pdf') {
        throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'format must be markdown or pdf');
      }
      const pending = await this.prepareForExport(input);
      const written = await this.requireExporter().write(pending.prepared);
      return practiceV2Success({
        ...pending.prepared.preview,
        ...written
      } satisfies ExportSheetV2Result);
    } catch (error) {
      return this.toFailure(error);
    }
  }
}
