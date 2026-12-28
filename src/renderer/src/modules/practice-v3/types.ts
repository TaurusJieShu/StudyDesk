/**
 * Practice V3 (WQS V1) renderer contract.
 *
 * Reuses the frozen shared contract one-to-one; only renderer-only aliases,
 * UI copy and formatting helpers live in this module.
 */

import {
  PRACTICE_V3_DEFAULT_PREFERENCES,
  PRACTICE_V3_DEFAULT_TAGS,
  PRACTICE_V3_IMAGE_MAX_BYTES,
  PRACTICE_V3_MAX_ANSWER_IMAGES,
  PRACTICE_V3_REVIEW_BASE_DAYS,
  PRACTICE_V3_WEAK_MIN_DISTINCT_QUESTIONS,
  PRACTICE_V3_WEAK_MIN_JUDGED_ATTEMPTS,
  buildPracticeV3ImageUrl,
  type PracticeV3AnalyticsResult,
  type PracticeV3AttemptNote,
  type PracticeV3AttemptTag,
  type PracticeV3BlackboardBatch,
  type PracticeV3BlackboardCardView,
  type PracticeV3BlackboardView,
  type PracticeV3Envelope,
  type PracticeV3ErrorInfo,
  type PracticeV3IssueStatus,
  type PracticeV3IssueWithContext,
  type PracticeV3Paper,
  type PracticeV3PaperDetail,
  type PracticeV3PaperItemView,
  type PracticeV3Preferences,
  type PracticeV3Question,
  type PracticeV3QuestionListItem,
  type PracticeV3QuestionType,
  type PracticeV3StudySetView,
  type PracticeV3Tag,
  type PracticeV3Verdict
} from '../../../../shared/practiceV3Contract';

export * from '../../../../shared/practiceV3Contract';

/* -------------------------------------------------------------------------- */
/* Renderer aliases (same shapes as the shared contract)                      */
/* -------------------------------------------------------------------------- */

export type PracticeV3Result<T> = PracticeV3Envelope<T>;
export type PracticeV3Error = PracticeV3ErrorInfo;

export type QuestionV3 = PracticeV3Question;
export type QuestionListItemV3 = PracticeV3QuestionListItem;
export type QuestionTypeV3 = PracticeV3QuestionType;
export type PracticeV3Page<T> = {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
};
export type TagV3 = PracticeV3Tag;
export type AttemptTagV3 = PracticeV3AttemptTag;
export type PaperV3 = PracticeV3Paper;
export type PaperItemV3 = PracticeV3PaperItemView;
export type PaperDetailV3 = PracticeV3PaperDetail;
export type AttemptNoteV3 = PracticeV3AttemptNote;
export type IssueWithContextV3 = PracticeV3IssueWithContext;
export type BlackboardBatchV3 = PracticeV3BlackboardBatch;
export type BlackboardCardV3 = PracticeV3BlackboardCardView;
export type BlackboardSnapshotV3 = PracticeV3BlackboardView;
export type StudySetV3 = PracticeV3StudySetView;
export type PracticeAnalyticsV3 = PracticeV3AnalyticsResult;
export type PracticeV3Prefs = PracticeV3Preferences;

export type PracticeV3Tab = 'arena' | 'issues' | 'blackboard' | 'bank';

export const PRACTICE_V3_TABS: ReadonlyArray<{ id: PracticeV3Tab; label: string }> = [
  { id: 'arena', label: '练习台' },
  { id: 'issues', label: '疑问心流' },
  { id: 'blackboard', label: '心流黑板' },
  { id: 'bank', label: '题库与专题' }
];

export type PracticeV3ToastTone = 'info' | 'success' | 'error';
export type PracticeV3ToastHandler = (tone: PracticeV3ToastTone, text: string) => void;

export const ANSWER_IMAGE_MAX_COUNT = PRACTICE_V3_MAX_ANSWER_IMAGES;
export const ANSWER_IMAGE_MAX_BYTES = PRACTICE_V3_IMAGE_MAX_BYTES;
export const WEAK_DIAGNOSIS_MIN_SAMPLES = PRACTICE_V3_WEAK_MIN_JUDGED_ATTEMPTS;
export const WEAK_DIAGNOSIS_MIN_QUESTIONS = PRACTICE_V3_WEAK_MIN_DISTINCT_QUESTIONS;
export const REVIEW_DEFAULT_DAYS = PRACTICE_V3_REVIEW_BASE_DAYS;
export const DEFAULT_PRACTICE_V3_PREFS: PracticeV3Preferences = PRACTICE_V3_DEFAULT_PREFERENCES;

export const QUESTION_TYPE_LABELS_V3: Readonly<Record<PracticeV3QuestionType, string>> = {
  single: '单选',
  multi: '多选',
  fill: '填空',
  essay: '解答'
};

export const VERDICT_LABELS_V3: Readonly<Record<PracticeV3Verdict, string>> = {
  correct: '正确',
  incorrect: '错误',
  partial: '半对',
  pending: '待批改',
  skipped: '空白'
};

export const ISSUE_STATUS_LABELS_V3: Readonly<Record<PracticeV3IssueStatus, string>> = {
  pending: '待解答',
  answered: '待我消化',
  resolved: '已解决'
};

export type TagColorId = 'pine' | 'ochre' | 'amber' | 'red' | 'green' | 'ink';

export interface TagColorOption {
  id: TagColorId;
  label: string;
  hex: string;
}

export const TAG_COLOR_PALETTE: readonly TagColorOption[] = [
  { id: 'pine', label: '松绿', hex: '#1f6f5c' },
  { id: 'ochre', label: '暖赭', hex: '#c2410c' },
  { id: 'amber', label: '琥珀', hex: '#8a5204' },
  { id: 'red', label: '朱红', hex: '#b02d23' },
  { id: 'green', label: '草绿', hex: '#1e6f46' },
  { id: 'ink', label: '墨灰', hex: '#5d5347' }
];

export const TAG_COLOR_OPTIONS: ReadonlyArray<{ id: TagColorId; label: string }> =
  TAG_COLOR_PALETTE.map((option) => ({ id: option.id, label: option.label }));

export const BUILTIN_TAG_PRESETS = PRACTICE_V3_DEFAULT_TAGS;

export function tagColorHex(color: TagColorId): string {
  return TAG_COLOR_PALETTE.find((option) => option.id === color)?.hex ?? '#1f6f5c';
}

export function tagColorId(color: string | undefined): TagColorId {
  const normalized = (color ?? '').trim().toLowerCase();
  const exact = TAG_COLOR_PALETTE.find(
    (option) => option.hex.toLowerCase() === normalized || option.id === normalized
  );
  if (exact) return exact.id;
  if (normalized === '#f59e0b') return 'amber';
  if (normalized === '#f97316') return 'ochre';
  if (normalized === '#8b5cf6') return 'ink';
  if (normalized === '#ef4444') return 'red';
  if (normalized === '#3b82f6') return 'pine';
  if (normalized === '#a83b0e') return 'ochre';
  return 'pine';
}

/* -------------------------------------------------------------------------- */
/* UI helpers                                                                 */
/* -------------------------------------------------------------------------- */

export function optionCodeAt(index: number): string {
  return String.fromCharCode(65 + index);
}

export function optionCodeFromText(option: string, index: number): string {
  const match = option.trim().match(/^([A-F])\s*[.、:：)\]]/i);
  return match?.[1] ? match[1].toUpperCase() : optionCodeAt(index);
}

export function optionBodyFromText(option: string): string {
  return option.trim().replace(/^([A-F])\s*[.、:：)\]]\s*/i, '');
}

/**
 * Parses the shared contract's normalized answer form ("ABD") as well as
 * "A,B,D", "A B D" and JSON arrays. Only option letters A–F are returned.
 */
export function parseAnswerCodes(answer: string): string[] {
  const trimmed = answer.trim();
  if (!trimmed) return [];
  if (/^[[\]"]/.test(trimmed)) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        const codes: string[] = [];
        for (const entry of parsed) {
          if (typeof entry === 'string' || typeof entry === 'number') {
            codes.push(...parseAnswerCodes(String(entry)));
          }
        }
        return Array.from(new Set(codes));
      }
    } catch {
      return [];
    }
  }
  if (/^[A-Fa-f](?:[\s,，、;/+]*[A-Fa-f])*$/.test(trimmed)) {
    const letters = trimmed.match(/[A-Fa-f]/g) ?? [];
    return Array.from(new Set(letters.map((letter) => letter.toUpperCase())));
  }
  return [];
}

/** Shared contract canonical form: sorted option letters with no separator ("ABD"). */
export function joinAnswerCodes(codes: readonly string[]): string {
  return Array.from(new Set(codes.map((code) => code.toUpperCase())))
    .filter((code) => /^[A-F]$/.test(code))
    .sort()
    .join('');
}

export function excludedOptionCodes(excluded: readonly number[]): string[] {
  return Array.from(new Set(excluded))
    .filter((index) => Number.isInteger(index) && index >= 0 && index < 26)
    .sort((left, right) => left - right)
    .map((index) => optionCodeAt(index));
}

export function isOptionExcluded(excluded: readonly number[], index: number): boolean {
  return excluded.includes(index);
}

export function verdictLabel(verdict: PracticeV3Verdict | null | undefined): string {
  if (!verdict) return '未判定';
  return VERDICT_LABELS_V3[verdict];
}

export function formatElapsedSeconds(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(safe / 60);
  const rest = safe % 60;
  return `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
}

export function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${month}-${day}`;
}

/** Resolves a managed practice-v3 image ref to a renderer-usable src. */
export function answerImageSrc(ref: string | null | undefined): string {
  const trimmed = (ref ?? '').trim();
  if (!trimmed) return '';
  if (/^(data:|blob:|https?:|file:|studydesk-asset:)/i.test(trimmed)) return trimmed;
  return buildPracticeV3ImageUrl(trimmed.replace(/^\/+/, '')) ?? '';
}
