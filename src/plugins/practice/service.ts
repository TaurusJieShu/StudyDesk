import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AttemptRecord,
  CorrectAttemptInput,
  CorrectionRecord,
  CreateQuestionInput,
  GeneratePaperInput,
  PracticeApi,
  PracticeIntensity,
  PracticePaper,
  PracticeSummary,
  QuestionFilter,
  QuestionRecord,
  QuestionSourceAnchor,
  QuestionType,
  ReviewBucket,
  SubmitAttemptInput,
  UpdateQuestionInput
} from '../../shared/practice';
import { renderPaperMarkdown, safePaperFileName } from './markdown';
import {
  computeHesitant,
  DEFAULT_EASE_FACTOR,
  DEFAULT_HESITATE_THRESHOLD_SECONDS,
  DAY_MS,
  normalizeHesitateThreshold,
  replayScheduleFromAttempts,
  selectQuestionsForPaper,
  updateScheduleAfterAttempt,
  type PaperCandidate
} from './scheduler';
import {
  buildImageUrl,
  PracticeStore,
  type PracticeSyncReadCtx,
  type PracticeSyncWriteCtx,
  type QuestionRevisionRecord,
  type QuestionScheduleUpdate,
  type StoredQuestion
} from './store';

export interface PracticeServiceOptions {
  dbPath: string;
  userDataDir: string;
  /** Injectable clock for deterministic tests and the smoke runner. */
  now?: () => Date;
  log?: (type: string, data?: object) => void;
}

type Fail = { ok: false; error: string };

const QUESTION_TYPES: readonly QuestionType[] = ['single', 'multi', 'blank', 'essay'];
const REVIEW_BUCKETS: readonly ReviewBucket[] = ['due', 'upcoming', 'unpracticed', 'mastered'];
const INTENSITIES: readonly PracticeIntensity[] = ['smart', 'light', 'standard', 'sprint'];
const CONFIDENCES: readonly AttemptRecord['confidence'][] = ['sure', 'hesitant', 'guessed'];
const ANCHOR_KINDS: readonly QuestionSourceAnchor['kind'][] = [
  'video_card',
  'pdf_excerpt',
  'vault_note',
  'manual'
];

export const RECENT_ATTEMPT_WINDOW_DAYS = 7;
export const RECENT_CORRECT_WINDOW_DAYS = 3;

export interface PracticeAttemptPrecomputed {
  isCorrect: boolean;
  hesitant: boolean;
  confidence: AttemptRecord['confidence'];
  examDate?: string | null;
}

export interface PracticeSubmitAttemptKernelOptions {
  precomputed?: PracticeAttemptPrecomputed;
  allowV2ManagedPaper?: boolean;
}

export interface PracticeQuestionWriteOptions {
  allowEmptyAnswer?: boolean;
}

const CONTENT_FIELDS = [
  'subject',
  'module',
  'chapter',
  'topic',
  'type',
  'stem',
  'options',
  'answer',
  'analysis'
] as const;

function fail(error: string): Fail {
  return { ok: false, error };
}

function newId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeOptionalText(value: unknown): string | null {
  const text = normalizeText(value);
  return text ? text : null;
}

function distinctSorted(values: string[]): string[] {
  const unique = new Set<string>();
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed) unique.add(trimmed);
  }
  return [...unique].sort();
}

export function isQuestionType(value: unknown): value is QuestionType {
  return typeof value === 'string' && QUESTION_TYPES.includes(value as QuestionType);
}

export function isReviewBucket(value: unknown): value is ReviewBucket {
  return typeof value === 'string' && REVIEW_BUCKETS.includes(value as ReviewBucket);
}

export function isPracticeIntensity(value: unknown): value is PracticeIntensity {
  return typeof value === 'string' && INTENSITIES.includes(value as PracticeIntensity);
}

function normalizeOptions(
  raw: unknown
): { ok: true; options: string[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, options: [] };
  if (!Array.isArray(raw)) return { ok: false, error: 'options must be an array of strings' };
  const options: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      return { ok: false, error: 'options must be an array of strings' };
    }
    options.push(item.trim());
  }
  return { ok: true, options };
}

function normalizeAnchor(
  raw: unknown
): { ok: true; anchor: QuestionSourceAnchor | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, anchor: null };
  if (!isRecord(raw)) return { ok: false, error: 'sourceAnchor must be an object' };
  const kind = raw.kind;
  if (typeof kind !== 'string' || !ANCHOR_KINDS.includes(kind as QuestionSourceAnchor['kind'])) {
    return {
      ok: false,
      error: 'sourceAnchor.kind must be video_card, pdf_excerpt, vault_note or manual'
    };
  }
  const anchor: QuestionSourceAnchor = { kind: kind as QuestionSourceAnchor['kind'] };
  const refId = normalizeOptionalText(raw.refId);
  if (refId) anchor.refId = refId;
  const label = normalizeOptionalText(raw.label);
  if (label) anchor.label = label;
  const url = normalizeOptionalText(raw.url);
  if (url) anchor.url = url;
  if (typeof raw.seconds === 'number' && Number.isFinite(raw.seconds)) {
    anchor.seconds = Math.max(0, raw.seconds);
  }
  if (typeof raw.page === 'number' && Number.isFinite(raw.page)) {
    anchor.page = Math.max(1, Math.floor(raw.page));
  }
  return { ok: true, anchor };
}

function cloneQuestion(question: QuestionRecord): QuestionRecord {
  return {
    ...question,
    options: [...question.options],
    sourceAnchor: question.sourceAnchor ? { ...question.sourceAnchor } : null
  };
}

function bucketSortRank(bucket: ReviewBucket): number {
  if (bucket === 'due') return 0;
  if (bucket === 'unpracticed') return 1;
  if (bucket === 'upcoming') return 2;
  return 3;
}

function compareQuestionsForList(left: QuestionRecord, right: QuestionRecord): number {
  const rankDelta = bucketSortRank(left.bucket) - bucketSortRank(right.bucket);
  if (rankDelta !== 0) return rankDelta;
  if (left.nextReviewAt && right.nextReviewAt && left.nextReviewAt !== right.nextReviewAt) {
    return left.nextReviewAt < right.nextReviewAt ? -1 : 1;
  }
  if (left.nextReviewAt && !right.nextReviewAt) return -1;
  if (!left.nextReviewAt && right.nextReviewAt) return 1;
  if (left.createdAt !== right.createdAt) return left.createdAt > right.createdAt ? -1 : 1;
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

const DEFAULT_PAPER_TITLES: Record<PracticeIntensity, string> = {
  smart: '智能组卷',
  light: '轻量练习',
  standard: '标准组卷',
  sprint: '冲刺模考'
};

function defaultPaperTitle(intensity: PracticeIntensity, now: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  return `${DEFAULT_PAPER_TITLES[intensity] ?? '错题复练'} ${day}`;
}

/**
 * PracticeService owns the SQLite store and implements the frozen PracticeApi.
 * Instantiate directly (tests/smoke) or through `createPracticePlugin()`.
 */
export class PracticeService implements PracticeApi {
  private store: PracticeStore | null = null;
  private options: PracticeServiceOptions | null = null;

  constructor(options?: PracticeServiceOptions);
  constructor(dbPath: string, userDataDir: string, now?: () => Date);
  constructor(
    optionsOrDbPath?: PracticeServiceOptions | string,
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

  configure(options: PracticeServiceOptions): void {
    this.close();
    this.options = options;
    this.store = new PracticeStore(options.dbPath);
    this.store.init();
  }

  close(): void {
    this.store?.close();
    this.store = null;
  }

  private db(): PracticeStore {
    if (!this.store) throw new Error('PracticeService is not configured');
    return this.store;
  }

  get dbPath(): string {
    return this.db().dbPath;
  }

  get userDataDir(): string {
    return this.options?.userDataDir ?? path.dirname(this.dbPath);
  }

  private now(): Date {
    const factory = this.options?.now;
    const value = factory ? factory() : new Date();
    return value instanceof Date ? new Date(value.getTime()) : new Date(value);
  }

  /**
   * Runs a synchronous callback in a single BEGIN IMMEDIATE transaction on
   * the practice store's connection. Nested calls reuse the active transaction.
   */
  runWriteSync<T>(fn: (ctx: PracticeSyncWriteCtx) => T): T {
    return this.db().runWriteSync(fn, this.now());
  }

  runReadSync<T>(fn: (ctx: PracticeSyncReadCtx) => T): T {
    return this.db().runReadSync(fn, this.now());
  }

  async getSummary(): Promise<PracticeSummary> {
    const now = this.now();
    const store = this.db();
    const questions = store.listStoredQuestions(now).map((entry) => entry.question);
    const counts: Record<ReviewBucket, number> = {
      due: 0,
      upcoming: 0,
      unpracticed: 0,
      mastered: 0
    };
    for (const question of questions) counts[question.bucket] += 1;
    const sinceIso = new Date(now.getTime() - RECENT_ATTEMPT_WINDOW_DAYS * DAY_MS).toISOString();
    const recent = store.listAttemptsSince(sinceIso);
    const judged = recent.filter((attempt) => attempt.effectiveCorrect !== null);
    const correct = judged.filter((attempt) => attempt.effectiveCorrect === true).length;
    return {
      total: questions.length,
      due: counts.due,
      upcoming: counts.upcoming,
      unpracticed: counts.unpracticed,
      mastered: counts.mastered,
      subjects: distinctSorted(questions.map((question) => question.subject)),
      modules: distinctSorted(questions.map((question) => question.module)),
      chapters: distinctSorted(questions.map((question) => question.chapter)),
      topics: distinctSorted(questions.map((question) => question.topic)),
      recentAttempts: recent.length,
      recentAccuracy:
        judged.length > 0 ? Math.round((correct / judged.length) * 10000) / 10000 : null,
      hesitateThresholdSeconds: DEFAULT_HESITATE_THRESHOLD_SECONDS
    };
  }

  async listQuestions(filter?: QuestionFilter): Promise<QuestionRecord[]> {
    const now = this.now();
    const questions = this.db()
      .listStoredQuestions(now)
      .map((entry) => entry.question);
    const buckets =
      filter?.buckets && filter.buckets.length > 0 ? new Set<ReviewBucket>(filter.buckets) : null;
    const types =
      filter?.types && filter.types.length > 0 ? new Set<QuestionType>(filter.types) : null;
    const search = typeof filter?.search === 'string' ? filter.search.trim().toLowerCase() : '';
    const filtered = questions.filter((question) => {
      if (filter?.subject && question.subject !== filter.subject) return false;
      if (filter?.module && question.module !== filter.module) return false;
      if (filter?.chapter && question.chapter !== filter.chapter) return false;
      if (filter?.topic && question.topic !== filter.topic) return false;
      if (buckets && !buckets.has(question.bucket)) return false;
      if (types && !types.has(question.type)) return false;
      if (search) {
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
        if (!haystack.includes(search)) return false;
      }
      return true;
    });
    return filtered.sort(compareQuestionsForList);
  }

  async createQuestion(
    input: CreateQuestionInput
  ): Promise<{ ok: boolean; question?: QuestionRecord; error?: string }> {
    const result = this.runWriteSync((ctx) => this.createQuestionInTx(ctx, input));
    if (result.ok && result.question) {
      this.options?.log?.('question-created', {
        id: result.question.id,
        subject: result.question.subject
      });
    }
    return result;
  }

  createQuestionInTx(
    ctx: PracticeSyncWriteCtx,
    input: CreateQuestionInput,
    options: PracticeQuestionWriteOptions = {}
  ): { ok: boolean; question?: QuestionRecord; error?: string } {
    if (!isRecord(input)) return fail('invalid question input');
    const subject = normalizeText(input.subject);
    if (!subject) return fail('subject is required');
    if (!isQuestionType(input.type)) return fail('type must be single, multi, blank or essay');
    const stem = normalizeText(input.stem);
    if (!stem) return fail('stem is required');
    const answer = normalizeText(input.answer);
    if (!answer && !options.allowEmptyAnswer) return fail('answer is required');
    const optionsResult = normalizeOptions(input.options);
    if (!optionsResult.ok) return fail(optionsResult.error);
    const anchorResult = normalizeAnchor(input.sourceAnchor);
    if (!anchorResult.ok) return fail(anchorResult.error);
    const now = ctx.now;
    const nowIso = now.toISOString();
    const imageRelPath = normalizeOptionalText(input.imageRelPath);
    const question: QuestionRecord = {
      id: newId('q'),
      subject,
      module: normalizeText(input.module),
      chapter: normalizeText(input.chapter),
      topic: normalizeText(input.topic),
      type: input.type,
      stem,
      options: optionsResult.options,
      answer,
      analysis: normalizeText(input.analysis),
      imageRelPath,
      imageUrl: buildImageUrl(imageRelPath),
      sourceAnchor: anchorResult.anchor,
      bucket: 'unpracticed',
      box: 0,
      easeFactor: DEFAULT_EASE_FACTOR,
      intervalDays: 0,
      nextReviewAt: null,
      attemptCount: 0,
      wrongCount: 0,
      lastAttemptAt: null,
      revision: 1,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    ctx.insertQuestion(question, ['created']);
    return { ok: true, question };
  }

  async updateQuestion(
    input: UpdateQuestionInput
  ): Promise<{ ok: boolean; question?: QuestionRecord; error?: string }> {
    const result = this.runWriteSync((ctx) => this.updateQuestionInTx(ctx, input));
    if (result.ok && result.question) {
      this.options?.log?.('question-updated', {
        id: result.question.id,
        revision: result.question.revision
      });
    }
    return result;
  }

  updateQuestionInTx(
    ctx: PracticeSyncWriteCtx,
    input: UpdateQuestionInput,
    options: PracticeQuestionWriteOptions = {}
  ): { ok: boolean; question?: QuestionRecord; error?: string } {
    if (!isRecord(input)) return fail('invalid update input');
    const id = normalizeText(input.id);
    if (!id) return fail('id is required');
    const now = ctx.now;
    const existing = ctx.getStoredQuestion(id, now, true);
    if (!existing) return fail('question not found');
    const current = existing.question;
    const next: Pick<QuestionRecord, (typeof CONTENT_FIELDS)[number]> = {
      subject: current.subject,
      module: current.module,
      chapter: current.chapter,
      topic: current.topic,
      type: current.type,
      stem: current.stem,
      options: [...current.options],
      answer: current.answer,
      analysis: current.analysis
    };
    if (input.subject !== undefined) {
      const subject = normalizeText(input.subject);
      if (!subject) return fail('subject must not be empty');
      next.subject = subject;
    }
    if (input.module !== undefined) next.module = normalizeText(input.module);
    if (input.chapter !== undefined) next.chapter = normalizeText(input.chapter);
    if (input.topic !== undefined) next.topic = normalizeText(input.topic);
    if (input.type !== undefined) {
      if (!isQuestionType(input.type)) return fail('type must be single, multi, blank or essay');
      next.type = input.type;
    }
    if (input.stem !== undefined) {
      const stem = normalizeText(input.stem);
      if (!stem) return fail('stem must not be empty');
      next.stem = stem;
    }
    if (input.options !== undefined) {
      const optionsResult = normalizeOptions(input.options);
      if (!optionsResult.ok) return fail(optionsResult.error);
      next.options = optionsResult.options;
    }
    if (input.answer !== undefined) {
      const answer = normalizeText(input.answer);
      if (!answer && !options.allowEmptyAnswer) return fail('answer must not be empty');
      next.answer = answer;
    }
    if (input.analysis !== undefined) next.analysis = normalizeText(input.analysis);

    const changedFields: string[] = [];
    for (const field of CONTENT_FIELDS) {
      if (JSON.stringify(next[field]) !== JSON.stringify(current[field])) {
        changedFields.push(field);
      }
    }
    if (changedFields.length === 0) return { ok: true, question: current };
    const updated = ctx.updateQuestionContent(
      id,
      {
        ...next,
        revision: current.revision + 1,
        updatedAt: now.toISOString()
      },
      changedFields,
      now
    );
    if (!updated) return fail('question not found');
    return { ok: true, question: updated.question };
  }

  async deleteQuestion(id: string): Promise<{ ok: boolean; error?: string }> {
    if (typeof id !== 'string' || !id.trim()) return fail('id is required');
    const deleted = this.db().deleteQuestion(id.trim());
    if (!deleted) return fail('question not found');
    return { ok: true };
  }

  async listQuestionRevisions(questionId: string): Promise<QuestionRevisionRecord[]> {
    if (typeof questionId !== 'string' || !questionId.trim()) return [];
    return this.db().listQuestionRevisions(questionId.trim());
  }

  async generatePaper(
    input: GeneratePaperInput
  ): Promise<{ ok: boolean; paper?: PracticePaper; error?: string }> {
    const result = this.runWriteSync((ctx) => this.generatePaperInTx(ctx, input));
    if (result.ok && result.paper) {
      this.options?.log?.('paper-generated', {
        id: result.paper.id,
        count: result.paper.frozenQuestions.length
      });
    }
    return result;
  }

  generatePaperInTx(
    ctx: PracticeSyncWriteCtx,
    input: GeneratePaperInput,
    filterEntries?: (entries: StoredQuestion[]) => StoredQuestion[]
  ): { ok: boolean; paper?: PracticePaper; error?: string } {
    if (!isRecord(input)) return fail('invalid paper input');
    if (!isPracticeIntensity(input.intensity)) {
      return fail('intensity must be smart, light, standard or sprint');
    }
    if (
      input.count !== undefined &&
      (typeof input.count !== 'number' || !Number.isFinite(input.count) || input.count <= 0)
    ) {
      return fail('count must be a positive number');
    }
    const now = ctx.now;
    const recentlyCorrect = this.recentlyCorrectIdsInTx(ctx, now);
    const allEntries = ctx.listStoredQuestions(now, true);
    const entries = filterEntries ? filterEntries(allEntries) : allEntries;
    const candidates: PaperCandidate[] = entries.map((entry) => ({
      question: entry.question,
      everHesitant: entry.meta.hesitantCount > 0,
      hesitantCount: entry.meta.hesitantCount,
      priority: entry.meta.priority,
      consecutiveWrong: entry.meta.consecutiveWrong,
      lastCorrect: entry.meta.lastCorrect,
      recentlyCorrect: recentlyCorrect.has(entry.question.id)
    }));
    const selected = selectQuestionsForPaper(candidates, {
      intensity: input.intensity,
      count: input.count,
      buckets: input.buckets,
      types: input.types,
      subject: input.subject,
      module: input.module,
      chapter: input.chapter,
      topic: input.topic,
      avoidRecentlyCorrect: input.avoidRecentlyCorrect,
      examDate: input.examDate ?? null,
      now
    });
    if (selected.length === 0) return fail('no questions matched the paper criteria');
    const paper: PracticePaper = {
      id: newId('paper'),
      title: normalizeText(input.title) || defaultPaperTitle(input.intensity, now),
      intensity: input.intensity,
      status: 'active',
      questionIds: selected.map((question) => question.id),
      frozenQuestions: selected.map(cloneQuestion),
      hesitateThresholdSeconds: normalizeHesitateThreshold(input.hesitateThresholdSeconds),
      createdAt: now.toISOString(),
      completedAt: null
    };
    ctx.insertPaper(paper);
    return { ok: true, paper };
  }

  async listPapers(): Promise<PracticePaper[]> {
    return this.db().listPapers();
  }

  async getPaper(paperId: string): Promise<PracticePaper | null> {
    if (typeof paperId !== 'string' || !paperId.trim()) return null;
    return this.db().getPaper(paperId.trim());
  }

  async submitAttempt(
    input: SubmitAttemptInput
  ): Promise<{ ok: boolean; attempt?: AttemptRecord; question?: QuestionRecord; error?: string }> {
    const result = this.runWriteSync((ctx) => this.submitAttemptInTx(ctx, input));
    if (result.ok && result.attempt) {
      this.options?.log?.('attempt-recorded', {
        id: result.attempt.id,
        questionId: result.attempt.questionId,
        hesitant: result.attempt.hesitant
      });
    }
    return result;
  }

  submitAttemptInTx(
    ctx: PracticeSyncWriteCtx,
    input: SubmitAttemptInput,
    kernelOptions?: PracticeSubmitAttemptKernelOptions
  ): { ok: boolean; attempt?: AttemptRecord; question?: QuestionRecord; error?: string } {
    if (!isRecord(input)) return fail('invalid attempt input');
    const questionId = normalizeText(input.questionId);
    if (!questionId) return fail('questionId is required');
    if (typeof input.isCorrect !== 'boolean') return fail('isCorrect must be a boolean');
    if (typeof input.userAnswer !== 'string') return fail('userAnswer must be a string');
    if (
      typeof input.activeSeconds !== 'number' ||
      !Number.isFinite(input.activeSeconds) ||
      input.activeSeconds < 0
    ) {
      return fail('activeSeconds must be a non-negative number');
    }
    if (input.confidence !== undefined && !CONFIDENCES.includes(input.confidence)) {
      return fail('confidence must be sure, hesitant or guessed');
    }
    if (input.userNote !== undefined && typeof input.userNote !== 'string') {
      return fail('userNote must be a string');
    }
    if (
      input.paperId !== undefined &&
      input.paperId !== null &&
      typeof input.paperId !== 'string'
    ) {
      return fail('paperId must be a string');
    }
    const now = ctx.now;
    const nowIso = now.toISOString();
    const stored = ctx.getStoredQuestion(questionId, now, false);
    if (!stored) return fail('question not found');
    const paperId =
      typeof input.paperId === 'string' && input.paperId.trim() ? input.paperId.trim() : null;
    if (paperId && !ctx.getPaper(paperId)) return fail('paper not found');
    if (paperId && ctx.hasV2PaperMeta(paperId) && !kernelOptions?.allowV2ManagedPaper) {
      return fail('paper is managed by Practice V2');
    }

    const activeSeconds = input.activeSeconds;
    const precomputed = kernelOptions?.precomputed;
    const isCorrect = precomputed ? precomputed.isCorrect : input.isCorrect;
    const hesitant = precomputed
      ? precomputed.hesitant
      : computeHesitant({
          activeSeconds,
          confidence: input.confidence ?? null,
          hesitateThresholdSeconds: input.hesitateThresholdSeconds
        });
    const confidence = precomputed
      ? precomputed.confidence
      : (input.confidence ?? (hesitant ? 'hesitant' : 'sure'));
    const attempt: AttemptRecord = {
      id: newId('att'),
      questionId,
      paperId,
      userAnswer: input.userAnswer,
      isCorrect,
      effectiveCorrect: isCorrect,
      activeSeconds,
      hesitant,
      confidence,
      userNote: input.userNote ?? '',
      agentNote: '',
      createdAt: nowIso
    };
    const outcome = updateScheduleAfterAttempt(
      {
        box: stored.question.box,
        easeFactor: stored.question.easeFactor,
        intervalDays: stored.question.intervalDays,
        consecutiveWrong: stored.meta.consecutiveWrong,
        lastCorrect: stored.meta.lastCorrect,
        lastHesitant: stored.meta.lastHesitant
      },
      { isCorrect, hesitant },
      now,
      precomputed?.examDate ? { examDate: precomputed.examDate } : undefined
    );
    const schedule: QuestionScheduleUpdate = {
      bucket: outcome.bucket,
      box: outcome.box,
      easeFactor: outcome.easeFactor,
      intervalDays: outcome.intervalDays,
      nextReviewAt: outcome.nextReviewAt,
      attemptCount: stored.question.attemptCount + 1,
      wrongCount: stored.question.wrongCount + (isCorrect ? 0 : 1),
      hesitantCount: stored.meta.hesitantCount + (hesitant ? 1 : 0),
      lastCorrect: outcome.lastCorrect,
      lastHesitant: outcome.lastHesitant,
      consecutiveWrong: outcome.consecutiveWrong,
      priority: outcome.priority,
      lastAttemptAt: nowIso,
      updatedAt: nowIso
    };
    ctx.recordAttempt(attempt, schedule);
    const updated = ctx.getStoredQuestion(questionId, now, false);
    return { ok: true, attempt, question: updated?.question };
  }

  async correctAttempt(input: CorrectAttemptInput): Promise<{
    ok: boolean;
    correction?: CorrectionRecord;
    question?: QuestionRecord;
    error?: string;
  }> {
    const result = this.runWriteSync((ctx) => this.correctAttemptInTx(ctx, input));
    if (result.ok && result.correction) {
      this.options?.log?.('attempt-corrected', {
        attemptId: result.correction.attemptId,
        questionId: result.correction.questionId,
        newCorrect: result.correction.newCorrect
      });
    }
    return result;
  }

  correctAttemptInTx(
    ctx: PracticeSyncWriteCtx,
    input: CorrectAttemptInput
  ): {
    ok: boolean;
    correction?: CorrectionRecord;
    question?: QuestionRecord;
    error?: string;
  } {
    if (!isRecord(input)) return fail('invalid correction input');
    const attemptId = normalizeText(input.attemptId);
    if (!attemptId) return fail('attemptId is required');
    if (typeof input.newCorrect !== 'boolean') return fail('newCorrect must be a boolean');
    const reason = normalizeText(input.reason);
    if (!reason) return fail('reason is required');
    const now = ctx.now;
    const nowIso = now.toISOString();
    const attempt = ctx.getAttempt(attemptId);
    if (!attempt) return fail('attempt not found');
    if (!ctx.getStoredQuestion(attempt.questionId, now, false)) return fail('question not found');
    const correction: CorrectionRecord = {
      id: newId('cor'),
      attemptId: attempt.id,
      questionId: attempt.questionId,
      previousCorrect: attempt.effectiveCorrect,
      newCorrect: input.newCorrect,
      reason,
      createdAt: nowIso
    };
    const attempts = ctx.listAttempts(attempt.questionId);
    const examDates = ctx.getAttemptExamDates(attempt.questionId);
    const replayedAttempts = attempts.map((item) =>
      item.id === attempt.id
        ? {
            ...item,
            effectiveCorrect: input.newCorrect,
            examDate: examDates.get(item.id) ?? null
          }
        : { ...item, examDate: examDates.get(item.id) ?? null }
    );
    const replay = replayScheduleFromAttempts(replayedAttempts, now);
    const schedule: QuestionScheduleUpdate = {
      bucket: replay.bucket,
      box: replay.box,
      easeFactor: replay.easeFactor,
      intervalDays: replay.intervalDays,
      nextReviewAt: replay.nextReviewAt,
      attemptCount: replay.attemptCount,
      wrongCount: replay.wrongCount,
      hesitantCount: replay.hesitantCount,
      lastCorrect: replay.lastCorrect,
      lastHesitant: replay.lastHesitant,
      consecutiveWrong: replay.consecutiveWrong,
      priority: replay.priority,
      lastAttemptAt: replay.lastAttemptAt,
      updatedAt: nowIso
    };
    ctx.applyCorrection(correction, schedule);
    const updated = ctx.getStoredQuestion(attempt.questionId, now, false);
    return { ok: true, correction, question: updated?.question };
  }

  async listAttempts(
    questionId: string
  ): Promise<{ attempts: AttemptRecord[]; corrections: CorrectionRecord[] }> {
    if (typeof questionId !== 'string' || !questionId.trim()) {
      return { attempts: [], corrections: [] };
    }
    const store = this.db();
    const id = questionId.trim();
    return { attempts: store.listAttempts(id), corrections: store.listCorrections(id) };
  }

  async completePaper(
    paperId: string
  ): Promise<{ ok: boolean; paper?: PracticePaper; error?: string }> {
    return this.runWriteSync((ctx) => this.completePaperInTx(ctx, paperId));
  }

  completePaperInTx(
    ctx: PracticeSyncWriteCtx,
    paperId: string
  ): { ok: boolean; paper?: PracticePaper; error?: string } {
    if (typeof paperId !== 'string' || !paperId.trim()) return fail('paperId is required');
    const existing = ctx.getPaper(paperId.trim());
    if (!existing) return fail('paper not found');
    if (ctx.hasV2PaperMeta(existing.id)) {
      return fail('paper is managed by Practice V2');
    }
    const paper = ctx.completePaper(existing.id, ctx.now.toISOString()) ?? existing;
    return { ok: true, paper };
  }

  async exportPaperMarkdown(
    paperId: string
  ): Promise<{ ok: boolean; path?: string; markdown?: string; error?: string }> {
    if (typeof paperId !== 'string' || !paperId.trim()) return fail('paperId is required');
    if (!this.options?.userDataDir) return fail('userDataDir is not configured');
    const store = this.db();
    const paper = store.getPaper(paperId.trim());
    if (!paper) return fail('paper not found');
    const markdown = renderPaperMarkdown(paper);
    const exportsRoot = path.resolve(this.options.userDataDir, 'exports', 'papers');
    fs.mkdirSync(exportsRoot, { recursive: true });
    const filePath = path.join(exportsRoot, safePaperFileName(paper.id));
    const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tempPath, markdown, 'utf8');
    fs.renameSync(tempPath, filePath);
    this.options.log?.('paper-exported', { id: paper.id, path: filePath });
    return { ok: true, path: filePath, markdown };
  }

  private recentlyCorrectIdsInTx(ctx: PracticeSyncReadCtx, now: Date): Set<string> {
    const sinceIso = new Date(now.getTime() - RECENT_CORRECT_WINDOW_DAYS * DAY_MS).toISOString();
    const attempts = ctx.listAttemptsSince(sinceIso);
    const latestByQuestion = new Map<string, AttemptRecord>();
    for (const attempt of attempts) latestByQuestion.set(attempt.questionId, attempt);
    const ids = new Set<string>();
    for (const [questionId, attempt] of latestByQuestion) {
      if (attempt.effectiveCorrect === true) ids.add(questionId);
    }
    return ids;
  }
}
