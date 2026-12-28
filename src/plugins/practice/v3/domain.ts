import { createHash } from 'node:crypto';
import {
  PRACTICE_V3_ERROR_RETRYABLE,
  PRACTICE_V3_ERROR_STATUS,
  PracticeV3ErrorCode,
  type PracticeV3ErrorInfo
} from '../../../shared/practiceV3Contract';

export type Row = Record<string, unknown>;

export class PracticeV3DomainError extends Error {
  readonly code: PracticeV3ErrorCode;
  readonly status: number;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(code: PracticeV3ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'PracticeV3DomainError';
    this.code = code;
    this.status = PRACTICE_V3_ERROR_STATUS[code];
    this.retryable = PRACTICE_V3_ERROR_RETRYABLE[code];
    if (details) this.details = details;
  }
}

export function practiceV3Error(
  code: PracticeV3ErrorCode,
  message: string,
  details?: Record<string, unknown>
): PracticeV3DomainError {
  return new PracticeV3DomainError(code, message, details);
}

export function practiceV3ErrorInfo(error: PracticeV3DomainError): PracticeV3ErrorInfo {
  const info: PracticeV3ErrorInfo = {
    code: error.code,
    message: error.message,
    retryable: error.retryable,
    status: error.status
  };
  if (error.details) info.details = error.details;
  return info;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function assertRecord(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, `${field} must be an object`);
  }
  return value;
}

export function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

export function requireText(value: unknown, field: string, maxLength = 20000): string {
  if (typeof value !== 'string') {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, `${field} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, `${field} is required`);
  }
  if (trimmed.length > maxLength) {
    throw practiceV3Error(PracticeV3ErrorCode.LIMIT_EXCEEDED, `${field} is too long`, {
      field,
      maxLength
    });
  }
  return trimmed;
}

export function optionalText(value: unknown, field: string, maxLength = 20000): string | undefined {
  if (value === undefined) return undefined;
  if (value === null) return '';
  if (typeof value !== 'string') {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, `${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw practiceV3Error(PracticeV3ErrorCode.LIMIT_EXCEEDED, `${field} is too long`, {
      field,
      maxLength
    });
  }
  return trimmed;
}

/** Preserves leading/trailing whitespace (used for free-form answers/analysis). */
export function optionalRawText(
  value: unknown,
  field: string,
  maxLength = 100000
): string | undefined {
  if (value === undefined) return undefined;
  if (value === null) return '';
  if (typeof value !== 'string') {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, `${field} must be a string`);
  }
  if (value.length > maxLength) {
    throw practiceV3Error(PracticeV3ErrorCode.LIMIT_EXCEEDED, `${field} is too long`, {
      field,
      maxLength
    });
  }
  return value;
}

export function optionalNullableText(
  value: unknown,
  field: string,
  maxLength = 20000
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, `${field} must be a string or null`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw practiceV3Error(PracticeV3ErrorCode.LIMIT_EXCEEDED, `${field} is too long`, {
      field,
      maxLength
    });
  }
  return trimmed || null;
}

export function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, `${field} must be a boolean`);
  }
  return value;
}

export function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, `${field} must be a boolean`);
  }
  return value;
}

export function requireInteger(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, `${field} must be an integer`);
  }
  if (value < min) {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, `${field} must be >= ${min}`, {
      field,
      min,
      max
    });
  }
  if (value > max) {
    throw practiceV3Error(PracticeV3ErrorCode.LIMIT_EXCEEDED, `${field} must be <= ${max}`, {
      field,
      min,
      max
    });
  }
  return value;
}

export function optionalInteger(
  value: unknown,
  field: string,
  min: number,
  max: number
): number | undefined {
  if (value === undefined || value === null) return undefined;
  return requireInteger(value, field, min, max);
}

export function optionalFiniteNumber(
  value: unknown,
  field: string,
  min: number,
  max: number
): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, `${field} must be a finite number`);
  }
  if (value < min) {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, `${field} must be >= ${min}`);
  }
  if (value > max) {
    throw practiceV3Error(PracticeV3ErrorCode.LIMIT_EXCEEDED, `${field} must be <= ${max}`);
  }
  return value;
}

export function normalizeStringList(
  value: unknown,
  field: string,
  options: { maxItems: number; maxLength: number; allowEmpty?: boolean } = {
    maxItems: 200,
    maxLength: 1000
  }
): string[] {
  if (!Array.isArray(value)) {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, `${field} must be an array`);
  }
  if (value.length > options.maxItems) {
    throw practiceV3Error(PracticeV3ErrorCode.LIMIT_EXCEEDED, `${field} has too many items`, {
      field,
      maxItems: options.maxItems
    });
  }
  const items: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') {
      throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, `${field} must contain strings`);
    }
    const trimmed = entry.trim();
    if (!trimmed && !options.allowEmpty) {
      throw practiceV3Error(
        PracticeV3ErrorCode.INVALID_INPUT,
        `${field} must not contain empty values`
      );
    }
    if (trimmed.length > options.maxLength) {
      throw practiceV3Error(PracticeV3ErrorCode.LIMIT_EXCEEDED, `${field} item is too long`, {
        field,
        maxLength: options.maxLength
      });
    }
    if (trimmed) items.push(trimmed);
  }
  return items;
}

export function parseOptionalOperationId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'operationId must be a string');
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 128) {
    throw practiceV3Error(PracticeV3ErrorCode.LIMIT_EXCEEDED, 'operationId is too long', {
      maxLength: 128
    });
  }
  if (hasControlCharacters(trimmed)) {
    throw practiceV3Error(
      PracticeV3ErrorCode.INVALID_INPUT,
      'operationId must not contain control characters'
    );
  }
  return trimmed;
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) {
    return value.map((entry) => (entry === undefined ? null : canonicalizeValue(entry)));
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry === undefined) continue;
      output[key] = canonicalizeValue(entry);
    }
    return output;
  }
  return null;
}

/** Deterministic JSON used for request hashes and duplicate comparisons. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

export function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

export function normalizeColor(value: unknown, field = 'color'): string {
  const text = requireText(value, field, 16).toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(text)) return text;
  if (/^#[0-9a-f]{3}$/.test(text)) {
    const [r, g, b] = [text[1] ?? '0', text[2] ?? '0', text[3] ?? '0'];
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  throw practiceV3Error(
    PracticeV3ErrorCode.INVALID_INPUT,
    `${field} must be a hex color like #f59e0b`
  );
}

export function normalizeShortcut(value: unknown, field = 'shortcut'): string {
  if (value === undefined) return '';
  if (value === null) return '';
  if (typeof value !== 'string') {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, `${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length > 12) {
    throw practiceV3Error(PracticeV3ErrorCode.LIMIT_EXCEEDED, `${field} is too long`, {
      field,
      maxLength: 12
    });
  }
  if (hasControlCharacters(trimmed)) {
    throw practiceV3Error(
      PracticeV3ErrorCode.INVALID_INPUT,
      `${field} must not contain control characters`
    );
  }
  return trimmed;
}

export function normalizeTagKey(value: unknown): string {
  const raw = requireText(value, 'key', 48).normalize('NFKC').toLowerCase();
  const normalized = raw.replace(/\s+/g, '_');
  if (!/^[\p{L}\p{N}_-]+$/u.test(normalized)) {
    throw practiceV3Error(
      PracticeV3ErrorCode.INVALID_INPUT,
      'key may only contain letters, numbers, underscores and dashes'
    );
  }
  return normalized;
}

export function normalizeSlug(value: string): string {
  const normalized = value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return normalized;
}

export function parseJsonValue(raw: unknown): unknown {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

export function asJsonObject(raw: unknown): Record<string, unknown> | null {
  const parsed = typeof raw === 'string' ? parseJsonValue(raw) : raw;
  return isRecord(parsed) ? parsed : null;
}

export function isJsonSafeObject(
  value: unknown,
  field: string,
  maxBytes = 16384
): PracticeV3JsonObject | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, `${field} must be an object or null`);
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, `${field} must be JSON serializable`);
  }
  if (!serialized) {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, `${field} must be JSON serializable`);
  }
  if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    throw practiceV3Error(PracticeV3ErrorCode.LIMIT_EXCEEDED, `${field} is too large`, {
      field,
      maxBytes
    });
  }
  return JSON.parse(serialized) as PracticeV3JsonObject;
}

export type PracticeV3JsonObject = Record<string, unknown>;
