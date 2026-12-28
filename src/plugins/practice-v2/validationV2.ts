import { createHash } from 'node:crypto';
import type { QuestionType } from '../../shared/practice';
import {
  DEFAULT_BATCH_SIZES_V2,
  HESITATE_THRESHOLDS_V2,
  PRACTICE_V2_ERROR_RETRYABLE,
  PracticeV2ErrorCode,
  RECALL_GRADES_V2,
  ROOT_CAUSES_V2,
  type ClientProcessTagV2,
  type DefaultBatchSizeV2,
  type HesitateThresholdSecondsV2,
  type PaperDraftStageV2,
  type QuestionAssetSlotV2,
  type RecallGradeV2,
  type RootCauseV2
} from '../../shared/practiceV2';

export class PracticeV2DomainError extends Error {
  readonly code: PracticeV2ErrorCode;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(code: PracticeV2ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'PracticeV2DomainError';
    this.code = code;
    this.retryable = PRACTICE_V2_ERROR_RETRYABLE[code];
    if (details) this.details = details;
  }
}

export function domainError(
  code: PracticeV2ErrorCode,
  message: string,
  details?: Record<string, unknown>
): PracticeV2DomainError {
  return new PracticeV2DomainError(code, message, details);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function assertRecord(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, `${field} must be an object`);
  }
  return value;
}

export function assertKnownKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  field: string
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!allowedSet.has(key)) {
      throw domainError(PracticeV2ErrorCode.INVALID_INPUT, `${field}.${key} is not allowed`, {
        field,
        key
      });
    }
  }
}

export function requireText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string') {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, `${field} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, `${field} is required`);
  }
  if (trimmed.length > maxLength) {
    throw domainError(PracticeV2ErrorCode.LIMIT_EXCEEDED, `${field} is too long`, {
      field,
      maxLength
    });
  }
  return trimmed;
}

export function optionalText(value: unknown, field: string, maxLength: number): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, `${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw domainError(PracticeV2ErrorCode.LIMIT_EXCEEDED, `${field} is too long`, {
      field,
      maxLength
    });
  }
  return trimmed;
}

export function optionalLongText(value: unknown, field: string, maxLength: number): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, `${field} must be a string`);
  }
  if (value.length > maxLength) {
    throw domainError(PracticeV2ErrorCode.LIMIT_EXCEEDED, `${field} is too long`, {
      field,
      maxLength
    });
  }
  return value;
}

export function requireInteger(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, `${field} must be an integer`);
  }
  if (value < min) {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, `${field} is out of range`, {
      field,
      min,
      max
    });
  }
  if (value > max) {
    throw domainError(PracticeV2ErrorCode.LIMIT_EXCEEDED, `${field} is out of range`, {
      field,
      min,
      max
    });
  }
  return value;
}

export function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, `${field} must be a boolean`);
  }
  return value;
}

export function assertQuestionType(value: unknown, field = 'type'): QuestionType {
  if (value !== 'single' && value !== 'multi' && value !== 'blank' && value !== 'essay') {
    throw domainError(
      PracticeV2ErrorCode.INVALID_INPUT,
      `${field} must be single, multi, blank or essay`
    );
  }
  return value;
}

export function assertRootCause(value: unknown, field = 'rootCause'): RootCauseV2 {
  if (typeof value !== 'string' || !ROOT_CAUSES_V2.includes(value as RootCauseV2)) {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, `${field} is not a supported root cause`);
  }
  return value as RootCauseV2;
}

export function normalizeRootCauseList(value: unknown, field: string): RootCauseV2[] {
  if (!Array.isArray(value)) {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, `${field} must be an array`);
  }
  if (value.length > ROOT_CAUSES_V2.length) {
    throw domainError(PracticeV2ErrorCode.LIMIT_EXCEEDED, `${field} has too many items`);
  }
  const unique = new Set<RootCauseV2>();
  for (const item of value) unique.add(assertRootCause(item, field));
  return [...unique];
}

const CLIENT_PROCESS_TAGS = ['guessed', 'no_idea', 'revisit'] as const;

export function normalizeClientProcessTags(value: unknown, field: string): ClientProcessTagV2[] {
  if (!Array.isArray(value)) {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, `${field} must be an array`);
  }
  const unique = new Set<ClientProcessTagV2>();
  for (const item of value) {
    if (typeof item !== 'string' || !CLIENT_PROCESS_TAGS.includes(item as ClientProcessTagV2)) {
      throw domainError(
        PracticeV2ErrorCode.INVALID_INPUT,
        `${field} contains an unsupported process tag`
      );
    }
    unique.add(item as ClientProcessTagV2);
  }
  return [...unique];
}

export function assertRecallGrade(value: unknown, field = 'recallGrade'): RecallGradeV2 {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    !RECALL_GRADES_V2.includes(value as RecallGradeV2)
  ) {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, `${field} must be 1, 2, 3 or 4`);
  }
  return value as RecallGradeV2;
}

export function assertHesitateThreshold(
  value: unknown,
  field = 'hesitateThresholdSeconds'
): HesitateThresholdSecondsV2 {
  if (
    typeof value !== 'number' ||
    !HESITATE_THRESHOLDS_V2.includes(value as HesitateThresholdSecondsV2)
  ) {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, `${field} must be 0, 30, 45, 60 or 90`);
  }
  return value as HesitateThresholdSecondsV2;
}

export function assertDefaultBatchSize(
  value: unknown,
  field = 'defaultBatchSize'
): DefaultBatchSizeV2 {
  if (value !== 'allDue' && !DEFAULT_BATCH_SIZES_V2.includes(value as DefaultBatchSizeV2)) {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, `${field} must be 10, 15 or allDue`);
  }
  return value as DefaultBatchSizeV2;
}

export function assertDraftStage(value: unknown): PaperDraftStageV2 {
  if (value !== 'prompt' && value !== 'revealed' && value !== 'review') {
    throw domainError(
      PracticeV2ErrorCode.INVALID_INPUT,
      'draftStage must be prompt, revealed or review'
    );
  }
  return value;
}

export function assertAssetSlot(value: unknown): QuestionAssetSlotV2 {
  if (value !== 'stem' && value !== 'answer' && value !== 'analysis' && value !== 'evidence') {
    throw domainError(
      PracticeV2ErrorCode.INVALID_INPUT,
      'slot must be stem, answer, analysis or evidence'
    );
  }
  return value;
}

export function normalizeExamDate(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'examDate must be YYYY-MM-DD or null');
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match?.[1] || !match[2] || !match[3]) {
    throw domainError(
      PracticeV2ErrorCode.INVALID_INPUT,
      'examDate must be a real calendar date in YYYY-MM-DD format'
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(0);
  probe.setFullYear(year, month - 1, day);
  probe.setHours(23, 59, 59, 999);
  if (
    probe.getFullYear() !== year ||
    probe.getMonth() !== month - 1 ||
    probe.getDate() !== day ||
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    throw domainError(
      PracticeV2ErrorCode.INVALID_INPUT,
      'examDate must be a real calendar date in YYYY-MM-DD format'
    );
  }
  return `${match[1]}-${match[2]}-${match[3]}`;
}

export function examCutoffIsoForDate(
  examDate: string | null,
  now: Date = new Date()
): string | null {
  if (!examDate) return null;
  const normalized = normalizeExamDate(examDate);
  if (!normalized) return null;
  const [year, month, day] = normalized.split('-').map(Number);
  if (year === undefined || month === undefined || day === undefined) return null;
  const offset = -now.getTimezoneOffset();
  const cutoff = new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999) - offset * 60_000);
  return cutoff.toISOString();
}

export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (Array.isArray(value)) {
    return `[${value
      .map((item) => (item === undefined ? 'null' : canonicalJson(item)))
      .join(',')}]`;
  }
  if (isRecord(value)) {
    const entries = Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(',')}}`;
  }
  throw new Error('Unsupported value in canonical JSON');
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function inputHash(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}
