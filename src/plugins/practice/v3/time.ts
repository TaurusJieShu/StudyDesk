import { dayKey } from '../../../entities/card/time';
import {
  PRACTICE_V3_REVIEW_BASE_DAYS,
  PRACTICE_V3_SPRINT_WINDOW_DAYS,
  PracticeV3ErrorCode
} from '../../../shared/practiceV3Contract';
import { practiceV3Error } from './domain';

export const STUDY_DAY_ROLLOVER_HOUR = 5;
export const DAY_MS = 86_400_000;

export interface StudyDayParts {
  year: number;
  month: number;
  day: number;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** Learning-day key in the machine's local timezone; rolls over at 05:00. */
export function studyDayKey(date: Date): string {
  return dayKey(date, STUDY_DAY_ROLLOVER_HOUR);
}

export function parseStudyDay(value: string): StudyDayParts | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1970 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(year, month - 1, day);
  if (probe.getFullYear() !== year || probe.getMonth() !== month - 1 || probe.getDate() !== day) {
    return null;
  }
  return { year, month, day };
}

export function isValidStudyDay(value: unknown): value is string {
  return typeof value === 'string' && parseStudyDay(value) !== null;
}

export function formatStudyDay(parts: StudyDayParts): string {
  return `${String(parts.year).padStart(4, '0')}-${pad2(parts.month)}-${pad2(parts.day)}`;
}

export function addStudyDays(day: string, delta: number): string {
  const parts = parseStudyDay(day);
  if (!parts) {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, `invalid study day: ${day}`);
  }
  const shifted = new Date(parts.year, parts.month - 1, parts.day + Math.trunc(delta));
  return formatStudyDay({
    year: shifted.getFullYear(),
    month: shifted.getMonth() + 1,
    day: shifted.getDate()
  });
}

/** First instant (local 05:00) belonging to the given learning day, as UTC ISO. */
export function studyDayStartIso(day: string): string {
  const parts = parseStudyDay(day);
  if (!parts) {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, `invalid study day: ${day}`);
  }
  return new Date(
    parts.year,
    parts.month - 1,
    parts.day,
    STUDY_DAY_ROLLOVER_HOUR,
    0,
    0,
    0
  ).toISOString();
}

export function studyDaysBetween(fromDay: string, toDay: string): number | null {
  const from = parseStudyDay(fromDay);
  const to = parseStudyDay(toDay);
  if (!from || !to) return null;
  const fromUtc = Date.UTC(from.year, from.month - 1, from.day);
  const toUtc = Date.UTC(to.year, to.month - 1, to.day);
  return Math.round((toUtc - fromUtc) / DAY_MS);
}

/** Validates/normalizes an optional exam date (`YYYY-MM-DD` or null). */
export function normalizeExamDate(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'examDate must be YYYY-MM-DD or null');
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!isValidStudyDay(trimmed)) {
    throw practiceV3Error(
      PracticeV3ErrorCode.INVALID_INPUT,
      'examDate must be a real calendar date in YYYY-MM-DD format'
    );
  }
  return trimmed;
}

/**
 * Sprint scaling: outside ≤40 days or when sprint mode is off, wrong items
 * come back after 3 learning days. Inside the window the base interval is
 * scaled linearly by days-until-exam and clamped to at least 1 day.
 */
export function computeReviewIntervalDays(params: {
  now: Date;
  sprintMode?: boolean | null;
  examDate?: string | null;
}): number {
  if (!params.sprintMode || !params.examDate) return PRACTICE_V3_REVIEW_BASE_DAYS;
  if (!isValidStudyDay(params.examDate)) return PRACTICE_V3_REVIEW_BASE_DAYS;
  const days = studyDaysBetween(studyDayKey(params.now), params.examDate);
  if (days === null || days < 0 || days > PRACTICE_V3_SPRINT_WINDOW_DAYS) {
    return PRACTICE_V3_REVIEW_BASE_DAYS;
  }
  return Math.max(
    1,
    Math.round((PRACTICE_V3_REVIEW_BASE_DAYS * days) / PRACTICE_V3_SPRINT_WINDOW_DAYS)
  );
}

/** Due timestamp is the start of the learning day `intervalDays` after today. */
export function computeReviewDueAt(now: Date, intervalDays: number): string {
  const interval = Math.max(1, Math.round(intervalDays));
  const dueDay = addStudyDays(studyDayKey(now), interval);
  return studyDayStartIso(dueDay);
}

export function normalizeDueAtInput(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw practiceV3Error(
      PracticeV3ErrorCode.INVALID_INPUT,
      'dueAt must be a YYYY-MM-DD study day or ISO timestamp'
    );
  }
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    if (!isValidStudyDay(trimmed)) {
      throw practiceV3Error(
        PracticeV3ErrorCode.INVALID_INPUT,
        'dueAt must be a real calendar date'
      );
    }
    return studyDayStartIso(trimmed);
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'dueAt is not a valid timestamp');
  }
  return parsed.toISOString();
}

export function fallbackTitleForSource(source: string, now: Date): string {
  const day = studyDayKey(now);
  switch (source) {
    case 'due':
      return `到期复习 ${day}`;
    case 'scheduled':
      return `计划复习 ${day}`;
    case 'fresh':
      return `新题练习 ${day}`;
    case 'mastered':
      return `已掌握巩固 ${day}`;
    case 'blackboard_batch':
      return `心流黑板共刷 ${day}`;
    case 'study_set':
      return `专题练习 ${day}`;
    case 'all':
      return `全部题目练习 ${day}`;
    default:
      return `错题练习 ${day}`;
  }
}
