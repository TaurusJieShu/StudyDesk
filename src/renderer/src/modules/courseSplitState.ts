export type CourseSplitOrientation = 'horizontal' | 'vertical';

export interface CourseSplitRatios {
  horizontal: number;
  vertical: number;
}

export interface CourseSplitRatioStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const COURSE_SPLIT_RATIOS_STORAGE_KEY = 'studydesk.courseSplitRatios';

export const COURSE_SPLIT_DEFAULT_HORIZONTAL = 0.56;
export const COURSE_SPLIT_DEFAULT_VERTICAL = 0.58;
export const COURSE_SPLIT_MIN_HORIZONTAL = 0.25;
export const COURSE_SPLIT_MIN_VERTICAL = 0.28;
export const COURSE_SPLIT_MAX = 0.78;

export function isCourseSplitOrientation(value: unknown): value is CourseSplitOrientation {
  return value === 'horizontal' || value === 'vertical';
}

export function defaultCourseSplitRatio(orientation: CourseSplitOrientation): number {
  return orientation === 'vertical'
    ? COURSE_SPLIT_DEFAULT_VERTICAL
    : COURSE_SPLIT_DEFAULT_HORIZONTAL;
}

export function defaultCourseSplitRatios(): CourseSplitRatios {
  return {
    horizontal: COURSE_SPLIT_DEFAULT_HORIZONTAL,
    vertical: COURSE_SPLIT_DEFAULT_VERTICAL
  };
}

export function courseSplitRatioBounds(orientation: CourseSplitOrientation): {
  min: number;
  max: number;
} {
  return {
    min: orientation === 'vertical' ? COURSE_SPLIT_MIN_VERTICAL : COURSE_SPLIT_MIN_HORIZONTAL,
    max: COURSE_SPLIT_MAX
  };
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Clamps a ratio to the orientation's working range. Non-numeric or non-finite
 * values fall back to the orientation default instead of poisoning layout math.
 */
export function clampCourseSplitRatio(orientation: CourseSplitOrientation, value: unknown): number {
  const numeric = toFiniteNumber(value);
  if (numeric === null) return defaultCourseSplitRatio(orientation);
  const { min, max } = courseSplitRatioBounds(orientation);
  const clamped = Math.min(max, Math.max(min, numeric));
  return Math.round(clamped * 100) / 100;
}

/** Normalizes persisted or in-memory ratios; corrupt fields fall back individually. */
export function normalizeCourseSplitRatios(input: unknown): CourseSplitRatios {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return defaultCourseSplitRatios();
  }
  const record = input as Record<string, unknown>;
  const read = (key: CourseSplitOrientation): unknown =>
    Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
  return {
    horizontal: clampCourseSplitRatio('horizontal', read('horizontal')),
    vertical: clampCourseSplitRatio('vertical', read('vertical'))
  };
}

function resolveStorage(storage?: CourseSplitRatioStorage | null): CourseSplitRatioStorage | null {
  if (storage !== undefined) return storage;
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
  } catch {
    return null;
  }
  return null;
}

/** Loads per-orientation ratios; missing or corrupted storage restores defaults. */
export function loadCourseSplitRatios(storage?: CourseSplitRatioStorage | null): CourseSplitRatios {
  const fallback = defaultCourseSplitRatios();
  try {
    const target = resolveStorage(storage);
    if (!target) return fallback;
    const raw = target.getItem(COURSE_SPLIT_RATIOS_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fallback;
    return normalizeCourseSplitRatios(parsed);
  } catch {
    return fallback;
  }
}

/** Persists both orientation ratios clamped to their valid ranges. */
export function saveCourseSplitRatios(
  ratios: CourseSplitRatios,
  storage?: CourseSplitRatioStorage | null
): CourseSplitRatios {
  const normalized = normalizeCourseSplitRatios(ratios);
  try {
    const target = resolveStorage(storage);
    target?.setItem(COURSE_SPLIT_RATIOS_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // localStorage can be unavailable (SSR / private mode / quota); ratios stay in memory.
  }
  return normalized;
}

/** Updates one orientation while leaving the other perspective untouched. */
export function setCourseSplitRatio(
  ratios: CourseSplitRatios,
  orientation: CourseSplitOrientation,
  value: unknown
): CourseSplitRatios {
  return {
    ...normalizeCourseSplitRatios(ratios),
    [orientation]: clampCourseSplitRatio(orientation, value)
  };
}

/** Resets one orientation to its default (0.56 horizontal / 0.58 vertical). */
export function resetCourseSplitRatio(
  ratios: CourseSplitRatios,
  orientation: CourseSplitOrientation
): CourseSplitRatios {
  return {
    ...normalizeCourseSplitRatios(ratios),
    [orientation]: defaultCourseSplitRatio(orientation)
  };
}

/**
 * Double-click / Enter reset helper: restores the orientation default and
 * persists it so the next launch reuses the reset value.
 */
export function resetCourseSplitRatioAndSave(
  ratios: CourseSplitRatios,
  orientation: CourseSplitOrientation,
  storage?: CourseSplitRatioStorage | null
): CourseSplitRatios {
  return saveCourseSplitRatios(resetCourseSplitRatio(ratios, orientation), storage);
}
