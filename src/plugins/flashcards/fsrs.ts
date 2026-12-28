import {
  FLASHCARD_RATINGS,
  MASTERED_STABILITY_DAYS,
  isFlashcardRating,
  isFlashcardState,
  type FlashcardFsrsState,
  type FlashcardRating,
  type FlashcardState,
  type FsrsIntervalPreview
} from '../../shared/flashcards';

export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

/**
 * FSRS-4.5 default parameters (17 weights):
 * 0-3 initial stability (Again/Hard/Good/Easy), 4-5 initial difficulty,
 * 6-7 difficulty update, 8-10 stability growth on recall, 11-14 stability
 * after a lapse, 15 hard penalty, 16 easy bonus.
 */
export const FSRS_45_WEIGHTS: readonly number[] = [
  0.4872, 1.4003, 3.7145, 13.8206, 5.1618, 1.2298, 0.8975, 0.031, 1.6474, 0.1367, 1.0461, 2.1072,
  0.0793, 0.3246, 1.587, 0.2272, 2.8755
];

export const FSRS_DECAY = -0.5;
export const FSRS_FACTOR = 19 / 81;
export const DEFAULT_DESIRED_RETENTION = 0.9;
export const AGAIN_STEP_MINUTES = 10;
export const HARD_STEP_MINUTES = 15;
export const MIN_STABILITY_DAYS = 0.1;
export const MAX_STABILITY_DAYS = 36_500;
export const MIN_DIFFICULTY = 1;
export const MAX_DIFFICULTY = 10;

export type FsrsScheduleResult = FlashcardFsrsState;

export interface FsrsOptions {
  /** Target retention used to convert stability into a review interval (default 0.9). */
  desiredRetention?: number;
  /** Override the 17 FSRS-4.5 weights (mainly for deterministic experiments). */
  weights?: readonly number[];
  /** Short-term learning/relearning step for Again, in minutes (default 10). */
  againStepMinutes?: number;
  /** Short-term learning/relearning step for Hard, in minutes (default 15). */
  hardStepMinutes?: number;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function clampStability(value: number): number {
  return clamp(Number(value), MIN_STABILITY_DAYS, MAX_STABILITY_DAYS);
}

export function clampDifficulty(value: number): number {
  return clamp(Number(value), MIN_DIFFICULTY, MAX_DIFFICULTY);
}

function safeStability(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return clampStability(numeric);
}

function safeDifficulty(value: unknown, fallback: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return clampDifficulty(fallback);
  return clampDifficulty(numeric);
}

function toDate(value: Date | string | number): Date {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw new RangeError('now must be a valid date');
  }
  return date;
}

function resolveWeights(weights?: readonly number[]): readonly number[] {
  if (
    Array.isArray(weights) &&
    weights.length >= 17 &&
    weights.every((weight) => typeof weight === 'number' && Number.isFinite(weight))
  ) {
    return weights;
  }
  return FSRS_45_WEIGHTS;
}

function resolveRetention(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_DESIRED_RETENTION;
  return clamp(value, 0.5, 0.99);
}

function resolveStepMinutes(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return value;
}

export function initialFsrsState(createdAt: string): FlashcardFsrsState {
  return {
    state: 'new',
    stability: 0,
    difficulty: 0,
    elapsedDays: 0,
    scheduledDays: 0,
    reps: 0,
    lapses: 0,
    dueAt: createdAt,
    lastReviewedAt: null
  };
}

/**
 * FSRS-4.5 power-law forgetting curve with decay -0.5:
 * `R(t, S) = (1 + (19/81) * t / S) ^ (-0.5)`.
 */
export function forgettingCurve(elapsedDays: number, stability: number): number {
  if (!Number.isFinite(stability) || stability <= 0) return 0;
  const elapsed = Number.isFinite(elapsedDays) && elapsedDays > 0 ? elapsedDays : 0;
  if (elapsed === 0) return 1;
  return Math.pow(1 + (FSRS_FACTOR * elapsed) / stability, FSRS_DECAY);
}

/** Continuous interval (days) at which the forgetting curve reaches the target retention. */
export function intervalDaysForStability(
  stability: number,
  desiredRetention: number = DEFAULT_DESIRED_RETENTION
): number {
  if (!Number.isFinite(stability) || stability <= 0) return 0;
  const retention = resolveRetention(desiredRetention);
  const raw = (stability / FSRS_FACTOR) * (Math.pow(retention, 1 / FSRS_DECAY) - 1);
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

export function reviewIntervalDays(
  stability: number,
  desiredRetention: number = DEFAULT_DESIRED_RETENTION
): number {
  return Math.max(1, Math.round(intervalDaysForStability(stability, desiredRetention)));
}

export function initialStability(
  rating: FlashcardRating,
  weights: readonly number[] = FSRS_45_WEIGHTS
): number {
  const value = weights[rating - 1] ?? FSRS_45_WEIGHTS[rating - 1] ?? MIN_STABILITY_DAYS;
  return clampStability(value);
}

export function initialDifficulty(
  rating: FlashcardRating,
  weights: readonly number[] = FSRS_45_WEIGHTS
): number {
  const base = weights[4] ?? 5.1618;
  const delta = weights[5] ?? 1.2298;
  return clampDifficulty(base - (rating - 3) * delta);
}

export function updatedDifficulty(
  difficulty: number,
  rating: FlashcardRating,
  weights: readonly number[] = FSRS_45_WEIGHTS
): number {
  const meanReversion = weights[7] ?? 0.031;
  const delta = weights[6] ?? 0.8975;
  const baseDifficulty = weights[4] ?? 5.1618;
  const next =
    meanReversion * baseDifficulty + (1 - meanReversion) * (difficulty - delta * (rating - 3));
  return clampDifficulty(next);
}

export function successStability(
  stability: number,
  difficulty: number,
  retrievability: number,
  rating: FlashcardRating,
  weights: readonly number[] = FSRS_45_WEIGHTS
): number {
  const w8 = weights[8] ?? 1.6474;
  const w9 = weights[9] ?? 0.1367;
  const w10 = weights[10] ?? 1.0461;
  const hardPenalty = rating === 2 ? (weights[15] ?? 0.2272) : 1;
  const easyBonus = rating === 4 ? (weights[16] ?? 2.8755) : 1;
  const r = clamp(retrievability, 0, 1);
  const growth =
    Math.exp(w8) *
    Math.max(0, 11 - difficulty) *
    Math.pow(Math.max(stability, MIN_STABILITY_DAYS), -w9) *
    (Math.exp(w10 * (1 - r)) - 1) *
    hardPenalty *
    easyBonus;
  return clampStability(stability * (1 + Math.max(0, growth)));
}

export function forgetStability(
  stability: number,
  difficulty: number,
  retrievability: number,
  weights: readonly number[] = FSRS_45_WEIGHTS
): number {
  const w11 = weights[11] ?? 2.1072;
  const w12 = weights[12] ?? 0.0793;
  const w13 = weights[13] ?? 0.3246;
  const w14 = weights[14] ?? 1.587;
  const r = clamp(retrievability, 0, 1);
  const raw =
    w11 *
    Math.pow(clampDifficulty(difficulty), -w12) *
    (Math.pow(stability + 1, w13) - 1) *
    Math.exp(w14 * (1 - r));
  const capped = Math.min(raw, Math.max(MIN_STABILITY_DAYS, stability * 0.5));
  return clampStability(capped);
}

/**
 * Deterministic FSRS-4.5 state machine:
 * - new: Again -> learning (10 min); Hard/Good/Easy -> review from S0(G).
 * - learning: Again/Hard keep short steps; Good/Easy graduate to review.
 * - review: Again -> relearning (10 min, lapses+1, stability drops >= 50%);
 *   Hard/Good/Easy stay in review with non-decreasing intervals.
 * - relearning: Again/Hard keep short steps; Good/Easy graduate to review.
 */
export function scheduleCard(
  card: FlashcardFsrsState,
  rating: FlashcardRating,
  now: Date | string | number,
  options: FsrsOptions = {}
): FsrsScheduleResult {
  if (!isFlashcardRating(rating)) {
    throw new RangeError(`invalid flashcard rating: ${String(rating)}`);
  }
  const at = toDate(now);
  const nowMs = at.getTime();
  const nowIso = at.toISOString();
  const weights = resolveWeights(options.weights);
  const retention = resolveRetention(options.desiredRetention);
  const againMinutes = resolveStepMinutes(options.againStepMinutes, AGAIN_STEP_MINUTES);
  const hardMinutes = resolveStepMinutes(options.hardStepMinutes, HARD_STEP_MINUTES);

  const state: FlashcardState = isFlashcardState(card.state) ? card.state : 'new';
  const prevStability = safeStability(card.stability);
  const prevDifficulty = safeDifficulty(card.difficulty, initialDifficulty(3, weights));
  const reps = Math.max(0, Math.floor(Number(card.reps) || 0)) + 1;
  const lapses = Math.max(0, Math.floor(Number(card.lapses) || 0)) + (rating === 1 ? 1 : 0);
  const lastReviewedMs = card.lastReviewedAt ? Date.parse(card.lastReviewedAt) : Number.NaN;
  const elapsedDays =
    Number.isFinite(lastReviewedMs) && nowMs > lastReviewedMs
      ? (nowMs - lastReviewedMs) / DAY_MS
      : 0;

  const minutesStep = (minutes: number): { dueAt: string; scheduledDays: number } => ({
    dueAt: new Date(nowMs + minutes * MINUTE_MS).toISOString(),
    scheduledDays: minutes / (24 * 60)
  });
  const daysStep = (days: number): { dueAt: string; scheduledDays: number } => {
    const safeDays = Math.max(1, Math.round(days));
    return {
      dueAt: new Date(nowMs + safeDays * DAY_MS).toISOString(),
      scheduledDays: safeDays
    };
  };

  let nextState: FlashcardState = state;
  let stability = prevStability;
  let difficulty = prevDifficulty;
  let step: { dueAt: string; scheduledDays: number };

  if (state === 'new') {
    stability = initialStability(rating, weights);
    difficulty = initialDifficulty(rating, weights);
    if (rating === 1) {
      nextState = 'learning';
      step = minutesStep(againMinutes);
    } else {
      nextState = 'review';
      step = daysStep(reviewIntervalDays(stability, retention));
    }
  } else if (state === 'learning') {
    const baseStability = prevStability > 0 ? prevStability : initialStability(1, weights);
    const retrievability = forgettingCurve(elapsedDays, baseStability);
    if (rating === 1) {
      nextState = 'learning';
      stability = clampStability(baseStability * 0.5);
      difficulty = updatedDifficulty(prevDifficulty, rating, weights);
      step = minutesStep(againMinutes);
    } else if (rating === 2) {
      nextState = 'learning';
      stability = baseStability;
      difficulty = updatedDifficulty(prevDifficulty, rating, weights);
      step = minutesStep(hardMinutes);
    } else {
      nextState = 'review';
      stability = successStability(baseStability, prevDifficulty, retrievability, rating, weights);
      difficulty = updatedDifficulty(prevDifficulty, rating, weights);
      const goodStability = successStability(
        baseStability,
        prevDifficulty,
        retrievability,
        3,
        weights
      );
      const goodDays = reviewIntervalDays(goodStability, retention);
      const days =
        rating === 3 ? goodDays : Math.max(goodDays + 1, reviewIntervalDays(stability, retention));
      step = daysStep(days);
    }
  } else if (state === 'review') {
    const baseStability = prevStability > 0 ? prevStability : initialStability(3, weights);
    const retrievability = forgettingCurve(elapsedDays, baseStability);
    if (rating === 1) {
      nextState = 'relearning';
      stability = forgetStability(baseStability, prevDifficulty, retrievability, weights);
      difficulty = updatedDifficulty(prevDifficulty, rating, weights);
      step = minutesStep(againMinutes);
    } else {
      nextState = 'review';
      difficulty = updatedDifficulty(prevDifficulty, rating, weights);
      const hardStability = successStability(
        baseStability,
        prevDifficulty,
        retrievability,
        2,
        weights
      );
      const goodStability = successStability(
        baseStability,
        prevDifficulty,
        retrievability,
        3,
        weights
      );
      const easyStability = successStability(
        baseStability,
        prevDifficulty,
        retrievability,
        4,
        weights
      );
      const hardDays = reviewIntervalDays(hardStability, retention);
      const goodDays = Math.max(hardDays, reviewIntervalDays(goodStability, retention));
      const easyDays = Math.max(goodDays + 1, reviewIntervalDays(easyStability, retention));
      stability = rating === 2 ? hardStability : rating === 3 ? goodStability : easyStability;
      step = daysStep(rating === 2 ? hardDays : rating === 3 ? goodDays : easyDays);
    }
  } else {
    const baseStability = prevStability > 0 ? prevStability : initialStability(1, weights);
    const retrievability = forgettingCurve(elapsedDays, baseStability);
    if (rating === 1) {
      nextState = 'relearning';
      stability = clampStability(
        Math.min(
          baseStability * 0.5,
          forgetStability(baseStability, prevDifficulty, retrievability, weights)
        )
      );
      difficulty = updatedDifficulty(prevDifficulty, rating, weights);
      step = minutesStep(againMinutes);
    } else if (rating === 2) {
      nextState = 'relearning';
      stability = baseStability;
      difficulty = updatedDifficulty(prevDifficulty, rating, weights);
      step = minutesStep(hardMinutes);
    } else {
      nextState = 'review';
      stability = successStability(baseStability, prevDifficulty, retrievability, rating, weights);
      difficulty = updatedDifficulty(prevDifficulty, rating, weights);
      const goodStability = successStability(
        baseStability,
        prevDifficulty,
        retrievability,
        3,
        weights
      );
      const goodDays = reviewIntervalDays(goodStability, retention);
      const days =
        rating === 3 ? goodDays : Math.max(goodDays + 1, reviewIntervalDays(stability, retention));
      step = daysStep(days);
    }
  }

  return {
    state: nextState,
    stability,
    difficulty,
    elapsedDays,
    scheduledDays: step.scheduledDays,
    reps,
    lapses,
    dueAt: step.dueAt,
    lastReviewedAt: nowIso
  };
}

export function formatInterval(intervalMs: number): string {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return '0 分钟';
  if (intervalMs < MINUTE_MS) return `${Math.max(1, Math.round(intervalMs / 1000))} 秒`;
  if (intervalMs < HOUR_MS) return `${Math.max(1, Math.round(intervalMs / MINUTE_MS))} 分钟`;
  if (intervalMs < DAY_MS) return `${Math.max(1, Math.round(intervalMs / HOUR_MS))} 小时`;
  return `${Math.max(1, Math.round(intervalMs / DAY_MS))} 天`;
}

/**
 * One-shot preview of all four rating buttons in ascending interval order
 * (Again, Hard, Good, Easy). Pure: never mutates `card`.
 */
export function previewIntervals(
  card: FlashcardFsrsState,
  now: Date | string | number,
  options: FsrsOptions = {}
): FsrsIntervalPreview[] {
  const at = toDate(now);
  const nowMs = at.getTime();
  return FLASHCARD_RATINGS.map((rating) => {
    const next = scheduleCard(card, rating, at, options);
    const intervalMs = Math.max(0, Date.parse(next.dueAt) - nowMs);
    return {
      rating,
      label: formatInterval(intervalMs),
      intervalMs,
      intervalDays: next.scheduledDays,
      dueAt: next.dueAt
    };
  });
}

export function isMasteredCard(card: Pick<FlashcardFsrsState, 'state' | 'stability'>): boolean {
  return card.state === 'review' && card.stability >= MASTERED_STABILITY_DAYS;
}
