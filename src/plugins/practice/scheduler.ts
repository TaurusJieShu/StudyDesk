import type {
  AttemptRecord,
  PracticeIntensity,
  QuestionRecord,
  QuestionType,
  ReviewBucket
} from '../../shared/practice';

/**
 * Pure spaced-repetition scheduler for the practice plugin.
 *
 * - Four mutually-exclusive buckets: unpracticed -> mastered -> due -> upcoming
 * - SM-2 style box/interval progression with hesitation downgrade
 * - Exam-proximity compression and wrong-question weighting for paper selection
 *
 * Every function here is deterministic and side-effect free so it can be unit
 * tested without SQLite or Electron.
 */

export const DEFAULT_HESITATE_THRESHOLD_SECONDS = 45;
export const DEFAULT_EASE_FACTOR = 2.5;
export const MIN_EASE_FACTOR = 1.3;
export const MAX_BOX = 5;
export const MASTERED_BOX = 4;
export const HESITANT_BOX_CAP = 2;
export const EXAM_WINDOW_DAYS = 30;
export const DAY_MS = 86_400_000;
export const DEFAULT_RECENT_CORRECT_WINDOW_DAYS = 3;

export const INTENSITY_COUNTS: Readonly<Record<PracticeIntensity, number>> = {
  smart: 12,
  light: 8,
  standard: 15,
  sprint: 30
};

/** Confident-correct interval ladder (box 1..5) at the default ease factor. */
export const CONFIDENT_INTERVALS: readonly number[] = [1, 3, 7, 15, 30];

export type TimeInput = Date | string | number;

export function toDate(value: TimeInput): Date {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid date: ${String(value)}`);
  }
  return date;
}

export function normalizeHesitateThreshold(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : DEFAULT_HESITATE_THRESHOLD_SECONDS;
}

export interface HesitationInput {
  activeSeconds: number;
  confidence?: 'sure' | 'hesitant' | 'guessed' | null;
  hesitateThresholdSeconds?: number | null;
}

/**
 * Auto-hesitation: dwell time reaching the threshold, or the user explicitly
 * marking hesitation (confidence "hesitant" / "guessed").
 */
export function computeHesitant(input: HesitationInput): boolean {
  const threshold = normalizeHesitateThreshold(input.hesitateThresholdSeconds);
  const active =
    typeof input.activeSeconds === 'number' && Number.isFinite(input.activeSeconds)
      ? Math.max(0, input.activeSeconds)
      : 0;
  const selfFlagged = input.confidence === 'hesitant' || input.confidence === 'guessed';
  return selfFlagged || active >= threshold;
}

export interface ReviewBucketState {
  attemptCount: number;
  box: number;
  lastCorrect: boolean | null;
  lastHesitant: boolean;
  nextReviewAt: string | null;
}

/**
 * Four mutually-exclusive review buckets:
 * 1. never attempted -> unpracticed
 * 2. mastered (box >= 4, latest attempt correct and not hesitant) -> mastered
 * 3. nextReviewAt <= now -> due
 * 4. otherwise -> upcoming
 */
export function determineReviewBucket(
  state: ReviewBucketState,
  now: TimeInput = new Date()
): ReviewBucket {
  if (!Number.isFinite(state.attemptCount) || state.attemptCount <= 0) return 'unpracticed';
  if (state.box >= MASTERED_BOX && state.lastCorrect === true && !state.lastHesitant) {
    return 'mastered';
  }
  if (!state.nextReviewAt) return 'due';
  const dueAt = new Date(state.nextReviewAt).getTime();
  if (!Number.isFinite(dueAt) || dueAt <= toDate(now).getTime()) return 'due';
  return 'upcoming';
}

export interface SchedulingState {
  box: number;
  easeFactor: number;
  intervalDays: number;
  consecutiveWrong: number;
  lastCorrect: boolean | null;
  lastHesitant: boolean;
}

export interface SchedulingOutcome {
  box: number;
  easeFactor: number;
  intervalDays: number;
  nextReviewAt: string;
  consecutiveWrong: number;
  /** 1 when the question missed twice in a row (next-day priority). */
  priority: number;
  lastCorrect: boolean;
  lastHesitant: boolean;
  bucket: ReviewBucket;
}

export function emptySchedulingState(): SchedulingState {
  return {
    box: 0,
    easeFactor: DEFAULT_EASE_FACTOR,
    intervalDays: 0,
    consecutiveWrong: 0,
    lastCorrect: null,
    lastHesitant: false
  };
}

function clampBox(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(MAX_BOX, Math.max(0, Math.floor(value)));
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export interface ScheduleOptions {
  examDate?: string | null;
}

/**
 * Interval update after one attempt:
 * - wrong: box = 0, interval = 1 day, ease -= 0.2 (min 1.3); two misses in a
 *   row set the next-day priority flag.
 * - correct but hesitant: box +1 capped at 2, interval = clamp(round(prev*1.2), 1, 3),
 *   never reaches mastered.
 * - correct and confident: box +1 up to 5, interval follows 1 -> 3 -> 7 -> 15 -> 30
 *   scaled by easeFactor, box >= 4 enters mastered.
 */
export function updateScheduleAfterAttempt(
  previous: SchedulingState,
  result: { isCorrect: boolean; hesitant?: boolean },
  now: TimeInput = new Date(),
  options?: ScheduleOptions
): SchedulingOutcome {
  const nowDate = toDate(now);
  const hesitant = Boolean(result.hesitant);
  const prevBox = clampBox(previous.box);
  const prevEase =
    typeof previous.easeFactor === 'number' && Number.isFinite(previous.easeFactor)
      ? Math.max(MIN_EASE_FACTOR, previous.easeFactor)
      : DEFAULT_EASE_FACTOR;
  const prevInterval =
    typeof previous.intervalDays === 'number' && Number.isFinite(previous.intervalDays)
      ? Math.max(0, previous.intervalDays)
      : 0;
  const prevWrongStreak =
    typeof previous.consecutiveWrong === 'number' && Number.isFinite(previous.consecutiveWrong)
      ? Math.max(0, Math.floor(previous.consecutiveWrong))
      : 0;

  if (!result.isCorrect) {
    const consecutiveWrong = prevWrongStreak + 1;
    return finalizeOutcome(
      {
        box: 0,
        easeFactor: roundTo(Math.max(MIN_EASE_FACTOR, prevEase - 0.2), 2),
        intervalDays: compressIntervalForExam(1, options?.examDate, nowDate),
        consecutiveWrong,
        priority: consecutiveWrong >= 2 ? 1 : 0,
        lastCorrect: false,
        lastHesitant: hesitant
      },
      nowDate
    );
  }

  if (hesitant) {
    const nextBox = Math.min(HESITANT_BOX_CAP, prevBox + 1);
    const rawInterval = Math.min(3, Math.max(1, Math.round(prevInterval * 1.2)));
    return finalizeOutcome(
      {
        box: nextBox,
        easeFactor: prevEase,
        intervalDays: compressIntervalForExam(rawInterval, options?.examDate, nowDate),
        consecutiveWrong: 0,
        priority: 0,
        lastCorrect: true,
        lastHesitant: true
      },
      nowDate
    );
  }

  const nextBox = Math.min(MAX_BOX, prevBox + 1);
  const base =
    CONFIDENT_INTERVALS[nextBox - 1] ?? CONFIDENT_INTERVALS[CONFIDENT_INTERVALS.length - 1] ?? 30;
  const scaled = Math.max(1, Math.round(base * (prevEase / DEFAULT_EASE_FACTOR)));
  return finalizeOutcome(
    {
      box: nextBox,
      easeFactor: prevEase,
      intervalDays: compressIntervalForExam(scaled, options?.examDate, nowDate),
      consecutiveWrong: 0,
      priority: 0,
      lastCorrect: true,
      lastHesitant: false
    },
    nowDate
  );
}

function finalizeOutcome(
  state: Omit<SchedulingOutcome, 'nextReviewAt' | 'bucket'>,
  now: Date
): SchedulingOutcome {
  const nextReviewAt = new Date(now.getTime() + state.intervalDays * DAY_MS).toISOString();
  const bucket = determineReviewBucket(
    {
      attemptCount: 1,
      box: state.box,
      lastCorrect: state.lastCorrect,
      lastHesitant: state.lastHesitant,
      nextReviewAt
    },
    now
  );
  return { ...state, nextReviewAt, bucket };
}

/** Parses YYYY-MM-DD as local end-of-day; other ISO strings as-is. */
export function parseExamDate(examDate: string | null | undefined): Date | null {
  if (typeof examDate !== 'string') return null;
  const trimmed = examDate.trim();
  if (!trimmed) return null;
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly?.[1] && dateOnly[2] && dateOnly[3]) {
    const parsed = new Date(
      Number(dateOnly[1]),
      Number(dateOnly[2]) - 1,
      Number(dateOnly[3]),
      23,
      59,
      59,
      999
    );
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function daysUntilExam(
  examDate: string | null | undefined,
  now: TimeInput = new Date()
): number | null {
  const exam = parseExamDate(examDate);
  if (!exam) return null;
  const delta = exam.getTime() - toDate(now).getTime();
  if (delta < 0) return null;
  return Math.ceil(delta / DAY_MS);
}

/** 0 when no exam or outside the 30-day sprint window; approaches 1 on exam day. */
export function examUrgency(
  examDate: string | null | undefined,
  now: TimeInput = new Date()
): number {
  const days = daysUntilExam(examDate, now);
  if (days === null || days > EXAM_WINDOW_DAYS) return 0;
  const clamped = Math.max(0, Math.min(EXAM_WINDOW_DAYS, days));
  return roundTo((EXAM_WINDOW_DAYS + 1 - clamped) / (EXAM_WINDOW_DAYS + 1), 4);
}

/**
 * Compresses long review intervals when the exam is within 30 days so the
 * learner revisits material before test day instead of after it.
 */
export function compressIntervalForExam(
  intervalDays: number,
  examDate: string | null | undefined,
  now: TimeInput = new Date()
): number {
  const interval = Math.max(1, Math.round(Number.isFinite(intervalDays) ? intervalDays : 1));
  const days = daysUntilExam(examDate, now);
  if (days === null || days > EXAM_WINDOW_DAYS) return interval;
  const urgency = examUrgency(examDate, now);
  const cap = days <= 3 ? 1 : days <= 7 ? 2 : days <= 14 ? 4 : days <= 21 ? 7 : 14;
  const dampened = Math.max(1, Math.round(interval * (1 - 0.5 * urgency)));
  return Math.max(1, Math.min(interval, cap, dampened));
}

export type ReplayAttempt = Pick<
  AttemptRecord,
  'isCorrect' | 'effectiveCorrect' | 'hesitant' | 'createdAt'
> & {
  /** Optional per-attempt immutable exam cutoff (ISO or YYYY-MM-DD). */
  examDate?: string | null;
};

export interface ReplayOutcome {
  attemptCount: number;
  wrongCount: number;
  hesitantCount: number;
  box: number;
  easeFactor: number;
  intervalDays: number;
  nextReviewAt: string | null;
  lastAttemptAt: string | null;
  lastCorrect: boolean | null;
  lastHesitant: boolean;
  consecutiveWrong: number;
  priority: number;
  bucket: ReviewBucket;
}

/**
 * Replays a question's whole attempt history in chronological order using the
 * current effective judgments. Used after a correction so the review schedule
 * is fully derivable from the append-only evidence chain.
 */
export function replayScheduleFromAttempts(
  attempts: readonly ReplayAttempt[],
  now: TimeInput = new Date()
): ReplayOutcome {
  const ordered = attempts
    .map((attempt, index) => ({ attempt, index }))
    .sort((left, right) => {
      const leftAt = new Date(left.attempt.createdAt).getTime();
      const rightAt = new Date(right.attempt.createdAt).getTime();
      if (Number.isFinite(leftAt) && Number.isFinite(rightAt) && leftAt !== rightAt) {
        return leftAt - rightAt;
      }
      return left.index - right.index;
    })
    .map((entry) => entry.attempt);

  const nowDate = toDate(now);
  let state = emptySchedulingState();
  let wrongCount = 0;
  let hesitantCount = 0;
  let nextReviewAt: string | null = null;
  let lastAttemptAt: string | null = null;
  let priority = 0;

  for (const attempt of ordered) {
    const correct = attempt.effectiveCorrect ?? attempt.isCorrect ?? false;
    const hesitant = Boolean(attempt.hesitant);
    const rawAt = new Date(attempt.createdAt);
    const at = Number.isNaN(rawAt.getTime()) ? nowDate : rawAt;
    const outcome = updateScheduleAfterAttempt(
      state,
      { isCorrect: correct, hesitant },
      at,
      attempt.examDate ? { examDate: attempt.examDate } : undefined
    );
    state = {
      box: outcome.box,
      easeFactor: outcome.easeFactor,
      intervalDays: outcome.intervalDays,
      consecutiveWrong: outcome.consecutiveWrong,
      lastCorrect: outcome.lastCorrect,
      lastHesitant: outcome.lastHesitant
    };
    nextReviewAt = outcome.nextReviewAt;
    priority = outcome.priority;
    lastAttemptAt = at.toISOString();
    if (!correct) wrongCount += 1;
    if (hesitant) hesitantCount += 1;
  }

  const bucket = determineReviewBucket(
    {
      attemptCount: ordered.length,
      box: state.box,
      lastCorrect: state.lastCorrect,
      lastHesitant: state.lastHesitant,
      nextReviewAt
    },
    nowDate
  );

  return {
    attemptCount: ordered.length,
    wrongCount,
    hesitantCount,
    box: state.box,
    easeFactor: state.easeFactor,
    intervalDays: state.intervalDays,
    nextReviewAt,
    lastAttemptAt,
    lastCorrect: state.lastCorrect,
    lastHesitant: state.lastHesitant,
    consecutiveWrong: state.consecutiveWrong,
    priority,
    bucket
  };
}

export interface PaperCandidate {
  question: QuestionRecord;
  everHesitant?: boolean;
  hesitantCount?: number;
  priority?: number;
  consecutiveWrong?: number;
  lastCorrect?: boolean | null;
  recentlyCorrect?: boolean;
}

export interface SelectQuestionsOptions {
  intensity: PracticeIntensity;
  count?: number;
  buckets?: ReviewBucket[];
  types?: QuestionType[];
  subject?: string;
  module?: string;
  chapter?: string;
  topic?: string;
  avoidRecentlyCorrect?: boolean;
  examDate?: string | null;
  now?: TimeInput;
  recentCorrectWindowDays?: number;
}

export function resolvePaperCount(intensity: PracticeIntensity, count?: number): number {
  if (typeof count === 'number' && Number.isFinite(count) && count > 0) {
    return Math.max(1, Math.floor(count));
  }
  return INTENSITY_COUNTS[intensity] ?? INTENSITY_COUNTS.smart;
}

function isPaperCandidate(value: QuestionRecord | PaperCandidate): value is PaperCandidate {
  const candidate = value as PaperCandidate;
  return typeof candidate.question === 'object' && candidate.question !== null;
}

function isRecentlyCorrect(candidate: PaperCandidate, now: Date, windowDays: number): boolean {
  if (typeof candidate.recentlyCorrect === 'boolean') return candidate.recentlyCorrect;
  if (candidate.lastCorrect !== true) return false;
  const lastAttemptAt = candidate.question.lastAttemptAt;
  if (!lastAttemptAt) return false;
  const at = new Date(lastAttemptAt).getTime();
  if (!Number.isFinite(at)) return false;
  return now.getTime() - at <= Math.max(0, windowDays) * DAY_MS;
}

function overdueDays(question: QuestionRecord, now: Date): number {
  if (!question.nextReviewAt) return 0;
  const dueAt = new Date(question.nextReviewAt).getTime();
  if (!Number.isFinite(dueAt)) return 0;
  return Math.max(0, (now.getTime() - dueAt) / DAY_MS);
}

function waitDays(question: QuestionRecord, now: Date): number {
  if (!question.nextReviewAt) return 0;
  const dueAt = new Date(question.nextReviewAt).getTime();
  if (!Number.isFinite(dueAt)) return 0;
  return Math.max(0, (dueAt - now.getTime()) / DAY_MS);
}

function bucketRank(bucket: ReviewBucket): number {
  if (bucket === 'due') return 0;
  if (bucket === 'unpracticed') return 1;
  if (bucket === 'upcoming') return 2;
  return 3;
}

function isEverHesitant(candidate: PaperCandidate): boolean {
  return candidate.everHesitant === true || (candidate.hesitantCount ?? 0) > 0;
}

function compareQuestionId(left: QuestionRecord, right: QuestionRecord): number {
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

function compareDue(left: PaperCandidate, right: PaperCandidate, now: Date): number {
  const overdueDelta = overdueDays(right.question, now) - overdueDays(left.question, now);
  if (overdueDelta !== 0) return overdueDelta;
  const wrongDelta = right.question.wrongCount - left.question.wrongCount;
  if (wrongDelta !== 0) return wrongDelta;
  const priorityDelta = (right.priority ?? 0) - (left.priority ?? 0);
  if (priorityDelta !== 0) return priorityDelta;
  const hesitantDelta = Number(isEverHesitant(right)) - Number(isEverHesitant(left));
  if (hesitantDelta !== 0) return hesitantDelta;
  const waitDelta = waitDays(left.question, now) - waitDays(right.question, now);
  if (waitDelta !== 0) return waitDelta;
  return compareQuestionId(left.question, right.question);
}

function compareHesitant(left: PaperCandidate, right: PaperCandidate, now: Date): number {
  const wrongDelta = right.question.wrongCount - left.question.wrongCount;
  if (wrongDelta !== 0) return wrongDelta;
  const rankDelta = bucketRank(left.question.bucket) - bucketRank(right.question.bucket);
  if (rankDelta !== 0) return rankDelta;
  const waitDelta = waitDays(left.question, now) - waitDays(right.question, now);
  if (waitDelta !== 0) return waitDelta;
  return compareQuestionId(left.question, right.question);
}

function compareUnpracticed(left: PaperCandidate, right: PaperCandidate): number {
  const createdLeft = left.question.createdAt;
  const createdRight = right.question.createdAt;
  if (createdLeft !== createdRight) return createdLeft < createdRight ? -1 : 1;
  return compareQuestionId(left.question, right.question);
}

function upcomingScore(candidate: PaperCandidate, now: Date, urgency: number): number {
  const question = candidate.question;
  const waitFactor = 1 - 0.5 * urgency;
  const wrongWeight = question.wrongCount * (1 + 2 * urgency);
  const priorityBoost = (candidate.priority ?? 0) * 0.5 * (1 + urgency);
  const waitPenalty = waitDays(question, now) * 0.35 * waitFactor;
  const boxPenalty = question.box * 0.2;
  return wrongWeight + priorityBoost - waitPenalty - boxPenalty;
}

function compareUpcoming(
  left: PaperCandidate,
  right: PaperCandidate,
  now: Date,
  urgency: number
): number {
  const scoreDelta = upcomingScore(right, now, urgency) - upcomingScore(left, now, urgency);
  if (scoreDelta !== 0) return scoreDelta;
  const waitDelta = waitDays(left.question, now) - waitDays(right.question, now);
  if (waitDelta !== 0) return waitDelta;
  return compareQuestionId(left.question, right.question);
}

function compareMastered(left: PaperCandidate, right: PaperCandidate, now: Date): number {
  const leftAt = left.question.lastAttemptAt ? new Date(left.question.lastAttemptAt).getTime() : 0;
  const rightAt = right.question.lastAttemptAt
    ? new Date(right.question.lastAttemptAt).getTime()
    : 0;
  const delta = (Number.isFinite(leftAt) ? leftAt : 0) - (Number.isFinite(rightAt) ? rightAt : 0);
  if (delta !== 0) return delta;
  const waitDelta = waitDays(left.question, now) - waitDays(right.question, now);
  if (waitDelta !== 0) return waitDelta;
  return compareQuestionId(left.question, right.question);
}

/**
 * Deterministic paper selection:
 * due (most overdue, most wrong) -> ever-hesitant -> unpracticed -> upcoming
 * (exam-weighted when an exam is within 30 days) -> mastered.
 */
export function selectQuestionsForPaper(
  input: readonly (QuestionRecord | PaperCandidate)[],
  options: SelectQuestionsOptions
): QuestionRecord[] {
  const now = toDate(options.now ?? new Date());
  const targetCount = resolvePaperCount(options.intensity, options.count);
  const bucketFilter =
    options.buckets && options.buckets.length > 0 ? new Set<ReviewBucket>(options.buckets) : null;
  const typeFilter =
    options.types && options.types.length > 0 ? new Set<QuestionType>(options.types) : null;
  const windowDays = options.recentCorrectWindowDays ?? DEFAULT_RECENT_CORRECT_WINDOW_DAYS;

  const seen = new Set<string>();
  const candidates: PaperCandidate[] = [];
  for (const entry of input) {
    const candidate = isPaperCandidate(entry) ? entry : { question: entry };
    const question = candidate.question;
    if (!question || seen.has(question.id)) continue;
    if (bucketFilter && !bucketFilter.has(question.bucket)) continue;
    if (typeFilter && !typeFilter.has(question.type)) continue;
    if (options.subject && question.subject !== options.subject) continue;
    if (options.module && question.module !== options.module) continue;
    if (options.chapter && question.chapter !== options.chapter) continue;
    if (options.topic && question.topic !== options.topic) continue;
    if (options.avoidRecentlyCorrect && isRecentlyCorrect(candidate, now, windowDays)) continue;
    seen.add(question.id);
    candidates.push(candidate);
  }

  const urgency = examUrgency(options.examDate, now);
  const dueTier: PaperCandidate[] = [];
  const hesitantTier: PaperCandidate[] = [];
  const unpracticedTier: PaperCandidate[] = [];
  const upcomingTier: PaperCandidate[] = [];
  const masteredTier: PaperCandidate[] = [];

  for (const candidate of candidates) {
    const bucket = candidate.question.bucket;
    if (bucket === 'due') {
      dueTier.push(candidate);
    } else if (isEverHesitant(candidate)) {
      hesitantTier.push(candidate);
    } else if (bucket === 'unpracticed') {
      unpracticedTier.push(candidate);
    } else if (bucket === 'upcoming') {
      upcomingTier.push(candidate);
    } else {
      masteredTier.push(candidate);
    }
  }

  dueTier.sort((left, right) => compareDue(left, right, now));
  hesitantTier.sort((left, right) => compareHesitant(left, right, now));
  unpracticedTier.sort(compareUnpracticed);
  upcomingTier.sort((left, right) => compareUpcoming(left, right, now, urgency));
  masteredTier.sort((left, right) => compareMastered(left, right, now));

  const selected: QuestionRecord[] = [];
  for (const tier of [dueTier, hesitantTier, unpracticedTier, upcomingTier, masteredTier]) {
    for (const candidate of tier) {
      if (selected.length >= targetCount) return selected;
      selected.push(candidate.question);
    }
  }
  return selected;
}
