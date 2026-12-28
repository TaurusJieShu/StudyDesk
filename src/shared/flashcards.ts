/**
 * v0.7.5 Flashcards contract: Obsidian Spaced-Repetition native syntax +
 * FSRS-4.5 spaced repetition. The Vault (Markdown) stays the single source of
 * truth for card content; all scheduling state lives in the sidecar SQLite DB.
 */

export type FlashcardKind = 'basic' | 'reversed' | 'cloze';

export type FlashcardState = 'new' | 'learning' | 'review' | 'relearning';

/** 1 = Again, 2 = Hard, 3 = Good, 4 = Easy. */
export type FlashcardRating = 1 | 2 | 3 | 4;

export const FLASHCARD_KINDS: readonly FlashcardKind[] = ['basic', 'reversed', 'cloze'];
export const FLASHCARD_STATES: readonly FlashcardState[] = [
  'new',
  'learning',
  'review',
  'relearning'
];
export const FLASHCARD_RATINGS: readonly FlashcardRating[] = [1, 2, 3, 4];

/** Dwell time at or above this threshold auto-marks a review as hesitant. */
export const DEFAULT_HESITATION_THRESHOLD_SECONDS = 45;

/** A review-state card whose stability reaches this many days counts as mastered. */
export const MASTERED_STABILITY_DAYS = 21;

export interface ParsedFlashcard {
  /** Content-addressed stable id: sourceRelPath + kind + normalizedFront. */
  id: string;
  deck: string;
  kind: FlashcardKind;
  front: string;
  back: string;
  sourceRelPath: string;
  /** 1-based line in the source Markdown file. */
  sourceLine: number;
  anchorSeconds: number | null;
  contentHash: string;
}

export interface FlashcardFsrsState {
  state: FlashcardState;
  /** Memory stability in days. */
  stability: number;
  /** Difficulty in [1, 10]. */
  difficulty: number;
  /** Days elapsed since the previous review at the time of the last review. */
  elapsedDays: number;
  /** Interval scheduled by the last review, in days (fractional for minute steps). */
  scheduledDays: number;
  reps: number;
  lapses: number;
  /** ISO timestamp when the card is next due. */
  dueAt: string;
  /** ISO timestamp of the previous review, null for never-reviewed cards. */
  lastReviewedAt: string | null;
}

export interface FlashcardRecord extends ParsedFlashcard, FlashcardFsrsState {
  archived: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Append-only immutable review audit entry. */
export interface FlashcardReviewLog {
  id: string;
  cardId: string;
  rating: FlashcardRating;
  elapsedMs: number;
  hesitated: boolean;
  prevStability: number;
  nextStability: number;
  prevDueAt: string;
  nextDueAt: string;
  reviewedAt: string;
}

export interface FsrsIntervalPreview {
  rating: FlashcardRating;
  /** Human-readable interval label, e.g. "10 分钟" / "4 天". */
  label: string;
  intervalMs: number;
  intervalDays: number;
  dueAt: string;
}

export interface FlashcardDeckSummary {
  deck: string;
  total: number;
  due: number;
  newCount: number;
  mastered: number;
  learning: number;
  review: number;
  relearning: number;
}

export interface FlashcardsSummary {
  total: number;
  /** Active cards whose due_at <= now (includes overdue and new cards). */
  dueToday: number;
  newCards: number;
  mastered: number;
  learning: number;
  review: number;
  relearning: number;
  archived: number;
  decks: FlashcardDeckSummary[];
}

export interface SyncVaultResult {
  scannedFiles: number;
  added: number;
  updated: number;
  archived: number;
  totalActive: number;
}

export interface SyncVaultOptions {
  /** Vault-relative (or absolute-inside-vault) single Markdown file to sync. */
  file?: string;
  /** Explicit default deck overriding path-derived deck. */
  deck?: string;
  /** Force `==cloze==` parsing even without a `#flashcards` tag. */
  clozeMode?: boolean;
}

export interface ListDueCardsOptions {
  /** Deck filter; a deck also matches its nested sub-decks (`deck/...`). */
  deck?: string;
  /** Maximum number of cards to return; omitted returns all due cards. */
  limit?: number;
  /** Include `new` cards (default true). */
  includeNew?: boolean;
}

export interface SubmitReviewInput {
  cardId: string;
  rating: FlashcardRating;
  elapsedMs?: number;
  hesitationThresholdSeconds?: number;
}

export interface SubmitReviewResult {
  ok: boolean;
  card?: FlashcardRecord;
  review?: FlashcardReviewLog;
  /** Four button previews computed for the updated card at the review time. */
  preview?: FsrsIntervalPreview[];
  /** Label of the interval that was actually applied by this review. */
  appliedIntervalLabel?: string;
  error?: string;
}

export interface ExportAnkiTsvOptions {
  deck?: string;
  /** Append `studydesk::source::...` and anchor tags for traceability (default true). */
  includeSourceAnchor?: boolean;
}

export function isFlashcardKind(value: unknown): value is FlashcardKind {
  return typeof value === 'string' && FLASHCARD_KINDS.includes(value as FlashcardKind);
}

export function isFlashcardState(value: unknown): value is FlashcardState {
  return typeof value === 'string' && FLASHCARD_STATES.includes(value as FlashcardState);
}

export function isFlashcardRating(value: unknown): value is FlashcardRating {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    FLASHCARD_RATINGS.includes(value as FlashcardRating)
  );
}
