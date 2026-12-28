import type { QuestionSourceAnchor } from '../../shared/practice';
import {
  PracticeV2ErrorCode,
  type EvidenceResolutionStatusV2,
  type EvidenceResolutionV2,
  type EvidenceTargetV2,
  type PdfExcerptEvidenceV2,
  type VideoCardEvidenceV2,
  type VaultNoteEvidenceV2
} from '../../shared/practiceV2';
import type { QuestionMetaRowV2 } from './storeV2';
import { assertKnownKeys, domainError, isRecord, sha256Hex } from './validationV2';

const MAX_DISPLAY_LENGTH = 160;

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function cleanDisplay(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  let withoutControls = '';
  for (const char of value) {
    const code = char.charCodeAt(0);
    withoutControls += code < 32 || code === 127 ? ' ' : char;
  }
  const cleaned = withoutControls.replace(/\s+/g, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.length > MAX_DISPLAY_LENGTH
    ? `${cleaned.slice(0, MAX_DISPLAY_LENGTH - 1)}…`
    : cleaned;
}

function readOptionalString(
  record: Record<string, unknown>,
  key: string,
  field: string,
  maxLength: number
): string | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, `${field}.${key} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxLength) {
    throw domainError(PracticeV2ErrorCode.LIMIT_EXCEEDED, `${field}.${key} is too long`, {
      maxLength
    });
  }
  return trimmed;
}

function readRequiredString(
  record: Record<string, unknown>,
  key: string,
  field: string,
  maxLength: number
): string {
  const value = readOptionalString(record, key, field, maxLength);
  if (!value) {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, `${field}.${key} is required`);
  }
  return value;
}

function readOptionalNumber(
  record: Record<string, unknown>,
  key: string,
  field: string,
  min: number,
  max: number
): number | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, `${field}.${key} must be a finite number`);
  }
  if (value < min || value > max) {
    throw domainError(PracticeV2ErrorCode.LIMIT_EXCEEDED, `${field}.${key} is out of range`, {
      min,
      max
    });
  }
  return value;
}

function validateBboxJson(raw: string): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length !== 4) return false;
    return parsed.every(
      (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
    );
  } catch {
    return false;
  }
}

function validateRelativeSegmentPath(
  raw: string,
  options: { mdOnly: boolean; rejectReserved: boolean }
): { ok: true; relPath: string } | { ok: false; reason: string } {
  if (!raw || raw.length > 512) return { ok: false, reason: 'invalid-path-length' };
  if (hasControlChars(raw) || raw.includes('\\')) return { ok: false, reason: 'unsafe-chars' };
  if (raw.startsWith('/') || raw.startsWith('~')) return { ok: false, reason: 'absolute-path' };
  if (/^[A-Za-z]:/.test(raw)) return { ok: false, reason: 'drive-path' };
  if (raw.includes('?') || raw.includes('#')) return { ok: false, reason: 'query-or-fragment' };
  const segments = raw.split('/');
  if (segments.some((segment) => segment.length === 0)) {
    return { ok: false, reason: 'empty-segment' };
  }
  for (const segment of segments) {
    if (segment === '.' || segment === '..') return { ok: false, reason: 'dot-segment' };
    if (segment.startsWith('.')) return { ok: false, reason: 'hidden-segment' };
    if (options.rejectReserved && segment.toLowerCase() === 'assets') {
      return { ok: false, reason: 'reserved-assets-segment' };
    }
  }
  if (options.mdOnly && !raw.toLowerCase().endsWith('.md')) {
    return { ok: false, reason: 'not-markdown' };
  }
  return { ok: true, relPath: raw };
}

export function validateVaultNotePath(
  raw: unknown
): { ok: true; relPath: string } | { ok: false; reason: string } {
  if (typeof raw !== 'string') return { ok: false, reason: 'not-a-string' };
  return validateRelativeSegmentPath(raw, { mdOnly: true, rejectReserved: true });
}

export function validateEvidenceRelPath(
  raw: unknown
): { ok: true; relPath: string } | { ok: false; reason: string } {
  if (typeof raw !== 'string') return { ok: false, reason: 'not-a-string' };
  return validateRelativeSegmentPath(raw, { mdOnly: false, rejectReserved: true });
}

export function sanitizeHttpUrl(
  raw: string
): { ok: true; url: string } | { ok: false; reason: string } {
  if (!raw || raw.length > 2048) return { ok: false, reason: 'invalid-url-length' };
  if (hasControlChars(raw) || raw.includes('\\')) {
    return { ok: false, reason: 'unsafe-url-chars' };
  }
  if (raw.startsWith('//')) return { ok: false, reason: 'protocol-relative-url' };
  if (!/^https?:\/\//i.test(raw)) return { ok: false, reason: 'unsupported-url-protocol' };
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, reason: 'invalid-url' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'unsupported-url-protocol' };
  }
  if (!parsed.hostname) return { ok: false, reason: 'missing-url-host' };
  if (parsed.username || parsed.password) return { ok: false, reason: 'url-userinfo' };
  parsed.hash = '';
  for (const key of [...parsed.searchParams.keys()]) {
    if (
      /^(auth|authorization|code|key|sig|signature|session|sessionid)$/i.test(key) ||
      /(token|secret|password|passwd|api[_-]?key)/i.test(key)
    ) {
      parsed.searchParams.delete(key);
    }
  }
  return { ok: true, url: parsed.toString() };
}

function validateEvidenceTargetValue(
  record: Record<string, unknown>,
  field: string
): EvidenceTargetV2 {
  const kind = record.kind;
  if (kind === 'pdf_excerpt') {
    assertKnownKeys(
      record,
      ['kind', 'refId', 'docId', 'page', 'bboxJson', 'quoteText', 'relPath', 'label'],
      field
    );
    const refId = readRequiredString(record, 'refId', field, 240);
    const target: PdfExcerptEvidenceV2 = { kind: 'pdf_excerpt', refId };
    const docId = readOptionalString(record, 'docId', field, 240);
    if (docId) target.docId = docId;
    const page = readOptionalNumber(record, 'page', field, 1, 1_000_000);
    if (page !== undefined) {
      if (!Number.isInteger(page)) {
        throw domainError(
          PracticeV2ErrorCode.INVALID_INPUT,
          `${field}.page must be a positive integer`
        );
      }
      target.page = page;
    }
    const bboxJson = readOptionalString(record, 'bboxJson', field, 240);
    if (bboxJson) {
      if (!validateBboxJson(bboxJson)) {
        throw domainError(
          PracticeV2ErrorCode.INVALID_INPUT,
          `${field}.bboxJson must be four numbers between 0 and 1`
        );
      }
      target.bboxJson = bboxJson;
    }
    const quoteText = readOptionalString(record, 'quoteText', field, 4000);
    if (quoteText) target.quoteText = quoteText;
    const relPathRaw = readOptionalString(record, 'relPath', field, 512);
    if (relPathRaw) {
      const relPath = validateEvidenceRelPath(relPathRaw);
      if (!relPath.ok) {
        throw domainError(
          PracticeV2ErrorCode.INVALID_INPUT,
          `${field}.relPath is unsafe: ${relPath.reason}`
        );
      }
      target.relPath = relPath.relPath;
    }
    const label = readOptionalString(record, 'label', field, 200);
    if (label) target.label = label;
    return target;
  }

  if (kind === 'video_card') {
    assertKnownKeys(
      record,
      ['kind', 'refId', 'label', 'url', 'seconds', 'durationSeconds', 'courseId'],
      field
    );
    const refId = readRequiredString(record, 'refId', field, 240);
    const target: VideoCardEvidenceV2 = { kind: 'video_card', refId };
    const label = readOptionalString(record, 'label', field, 200);
    if (label) target.label = label;
    const urlRaw = readOptionalString(record, 'url', field, 2048);
    if (urlRaw) {
      const safe = sanitizeHttpUrl(urlRaw);
      if (!safe.ok) {
        throw domainError(
          PracticeV2ErrorCode.INVALID_INPUT,
          `${field}.url is unsafe: ${safe.reason}`
        );
      }
      target.url = safe.url;
    }
    const seconds = readOptionalNumber(record, 'seconds', field, 0, 1_000_000_000);
    if (seconds !== undefined) target.seconds = seconds;
    const durationSeconds = readOptionalNumber(record, 'durationSeconds', field, 0, 1_000_000_000);
    if (durationSeconds !== undefined) target.durationSeconds = durationSeconds;
    const courseId = readOptionalString(record, 'courseId', field, 240);
    if (courseId) target.courseId = courseId;
    return target;
  }

  if (kind === 'vault_note') {
    assertKnownKeys(record, ['kind', 'relPath', 'heading', 'vaultId', 'label'], field);
    const relPathRaw = readRequiredString(record, 'relPath', field, 512);
    const relPath = validateVaultNotePath(relPathRaw);
    if (!relPath.ok) {
      throw domainError(
        PracticeV2ErrorCode.INVALID_INPUT,
        `${field}.relPath is unsafe: ${relPath.reason}`
      );
    }
    const target: VaultNoteEvidenceV2 = { kind: 'vault_note', relPath: relPath.relPath };
    const heading = readOptionalString(record, 'heading', field, 300);
    if (heading) target.heading = heading;
    const vaultId = readOptionalString(record, 'vaultId', field, 160);
    if (vaultId) target.vaultId = vaultId;
    const label = readOptionalString(record, 'label', field, 200);
    if (label) target.label = label;
    return target;
  }

  if (kind === 'manual') {
    assertKnownKeys(record, ['kind', 'label'], field);
    const target: EvidenceTargetV2 = { kind: 'manual' };
    const label = readOptionalString(record, 'label', field, 300);
    if (label) target.label = label;
    return target;
  }

  throw domainError(
    PracticeV2ErrorCode.INVALID_INPUT,
    `${field}.kind must be pdf_excerpt, video_card, vault_note or manual`
  );
}

export function normalizeEvidenceTargetV2(
  value: unknown,
  field = 'evidence'
): EvidenceTargetV2 | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, `${field} must be an object or null`);
  }
  return validateEvidenceTargetValue(value, field);
}

export interface ParsedStoredEvidenceV2 {
  recorded: boolean;
  target: EvidenceTargetV2 | null;
  valid: boolean;
}

export function parseStoredEvidence(evidenceJson: string | null): ParsedStoredEvidenceV2 {
  if (evidenceJson === null) return { recorded: false, target: null, valid: true };
  const trimmed = evidenceJson.trim();
  if (!trimmed) return { recorded: true, target: null, valid: false };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed === null) return { recorded: true, target: null, valid: true };
    if (!isRecord(parsed)) return { recorded: true, target: null, valid: false };
    return {
      recorded: true,
      target: validateEvidenceTargetValue(parsed, 'evidence'),
      valid: true
    };
  } catch {
    return { recorded: true, target: null, valid: false };
  }
}

export function legacyAnchorFromEvidenceTarget(
  target: EvidenceTargetV2 | null
): QuestionSourceAnchor | null {
  if (!target) return null;
  if (target.kind === 'pdf_excerpt') {
    const anchor: QuestionSourceAnchor = { kind: 'pdf_excerpt', refId: target.refId };
    if (target.label) anchor.label = target.label;
    if (target.page !== undefined) anchor.page = target.page;
    return anchor;
  }
  if (target.kind === 'video_card') {
    const anchor: QuestionSourceAnchor = { kind: 'video_card', refId: target.refId };
    if (target.label) anchor.label = target.label;
    if (target.url) anchor.url = target.url;
    if (target.seconds !== undefined) anchor.seconds = target.seconds;
    return anchor;
  }
  if (target.kind === 'vault_note') {
    const anchor: QuestionSourceAnchor = {
      kind: 'vault_note',
      refId: target.relPath,
      label: target.label ?? target.heading ?? target.relPath
    };
    return anchor;
  }
  const anchor: QuestionSourceAnchor = { kind: 'manual' };
  if (target.label) anchor.label = target.label;
  return anchor;
}

export interface LegacyEvidenceConversion {
  target: EvidenceTargetV2 | null;
  problem: string | null;
}

export function evidenceTargetFromLegacyAnchor(
  anchor: QuestionSourceAnchor | null | undefined
): LegacyEvidenceConversion {
  if (!anchor) return { target: null, problem: null };
  if (anchor.kind === 'manual') {
    return {
      target: anchor.label ? { kind: 'manual', label: anchor.label } : { kind: 'manual' },
      problem: null
    };
  }
  if (anchor.kind === 'pdf_excerpt') {
    if (!anchor.refId) return { target: null, problem: 'legacy-pdf-ref-missing' };
    const target: PdfExcerptEvidenceV2 = { kind: 'pdf_excerpt', refId: anchor.refId };
    if (anchor.label) target.label = anchor.label;
    if (typeof anchor.page === 'number' && Number.isInteger(anchor.page) && anchor.page >= 1) {
      target.page = anchor.page;
    }
    return { target, problem: null };
  }
  if (anchor.kind === 'video_card') {
    if (!anchor.refId) return { target: null, problem: 'legacy-video-ref-missing' };
    const target: VideoCardEvidenceV2 = { kind: 'video_card', refId: anchor.refId };
    if (anchor.label) target.label = anchor.label;
    if (anchor.url) {
      const safe = sanitizeHttpUrl(anchor.url);
      target.url = safe.ok ? safe.url : anchor.url;
    }
    if (
      typeof anchor.seconds === 'number' &&
      Number.isFinite(anchor.seconds) &&
      anchor.seconds >= 0
    ) {
      target.seconds = anchor.seconds;
    }
    return { target, problem: null };
  }
  if (anchor.kind === 'vault_note') {
    const relPath = validateVaultNotePath(anchor.refId);
    if (!relPath.ok) return { target: null, problem: `legacy-vault-path-${relPath.reason}` };
    const target: VaultNoteEvidenceV2 = { kind: 'vault_note', relPath: relPath.relPath };
    if (anchor.label) target.label = anchor.label;
    return { target, problem: null };
  }
  return { target: null, problem: 'unsupported-legacy-anchor' };
}

function formatSeconds(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`;
}

interface EvaluatedEvidence {
  status: EvidenceResolutionStatusV2;
  target: EvidenceTargetV2 | null;
  displayLabel: string;
  displayDetail: string;
  safeUrl: string | null;
  reason: string | null;
}

function evaluateEvidenceTarget(target: EvidenceTargetV2): EvaluatedEvidence {
  if (target.kind === 'pdf_excerpt') {
    const label = cleanDisplay(target.label, 'PDF 摘录');
    if (!target.refId) {
      return {
        status: 'invalid',
        target: null,
        displayLabel: label,
        displayDetail: '来源标识缺失',
        safeUrl: null,
        reason: 'missing-ref-id'
      };
    }
    if (target.page === undefined) {
      return {
        status: 'partial',
        target,
        displayLabel: label,
        displayDetail: '未记录页码',
        safeUrl: null,
        reason: 'missing-page'
      };
    }
    if (!Number.isInteger(target.page) || target.page < 1) {
      return {
        status: 'invalid',
        target: null,
        displayLabel: label,
        displayDetail: '页码无效',
        safeUrl: null,
        reason: 'invalid-page'
      };
    }
    return {
      status: 'ready',
      target,
      displayLabel: label,
      displayDetail: `P.${target.page}`,
      safeUrl: null,
      reason: null
    };
  }

  if (target.kind === 'video_card') {
    const label = cleanDisplay(target.label, '视频卡');
    if (!target.refId) {
      return {
        status: 'invalid',
        target: null,
        displayLabel: label,
        displayDetail: '来源标识缺失',
        safeUrl: null,
        reason: 'missing-ref-id'
      };
    }
    if (!target.url) {
      return {
        status: 'partial',
        target,
        displayLabel: label,
        displayDetail: '仅记录视频卡',
        safeUrl: null,
        reason: 'missing-url'
      };
    }
    const url = sanitizeHttpUrl(target.url);
    if (!url.ok) {
      return {
        status: 'invalid',
        target: null,
        displayLabel: label,
        displayDetail: '链接无效',
        safeUrl: null,
        reason: url.reason
      };
    }
    if (target.seconds === undefined) {
      return {
        status: 'partial',
        target: { ...target, url: url.url },
        displayLabel: label,
        displayDetail: '仅定位到课程',
        safeUrl: url.url,
        reason: 'missing-time'
      };
    }
    if (!Number.isFinite(target.seconds) || target.seconds < 0) {
      return {
        status: 'invalid',
        target: null,
        displayLabel: label,
        displayDetail: '时间点无效',
        safeUrl: url.url,
        reason: 'invalid-time'
      };
    }
    if (target.durationSeconds !== undefined && target.seconds > target.durationSeconds) {
      return {
        status: 'partial',
        target: { ...target, url: url.url },
        displayLabel: label,
        displayDetail: '时间点超出时长',
        safeUrl: url.url,
        reason: 'time-out-of-range'
      };
    }
    return {
      status: 'ready',
      target: { ...target, url: url.url },
      displayLabel: label,
      displayDetail: formatSeconds(target.seconds),
      safeUrl: url.url,
      reason: null
    };
  }

  if (target.kind === 'vault_note') {
    const label = cleanDisplay(target.label, 'Vault 笔记');
    const checked = validateVaultNotePath(target.relPath);
    if (!checked.ok) {
      return {
        status: 'invalid',
        target: null,
        displayLabel: label,
        displayDetail: '笔记路径无效',
        safeUrl: null,
        reason: checked.reason
      };
    }
    const heading = cleanDisplay(target.heading, '');
    return {
      status: 'ready',
      target: { ...target, relPath: checked.relPath },
      displayLabel: label,
      displayDetail: heading ? `标题：${heading}` : 'Vault 笔记',
      safeUrl: null,
      reason: null
    };
  }

  const label = cleanDisplay(target.label, '手动录入');
  if (!target.label) {
    return {
      status: 'missing',
      target,
      displayLabel: label,
      displayDetail: '未填写来源说明',
      safeUrl: null,
      reason: 'manual-label-missing'
    };
  }
  return {
    status: 'ready',
    target,
    displayLabel: label,
    displayDetail: label,
    safeUrl: null,
    reason: null
  };
}

function evidenceMatchesLegacyAnchor(
  target: EvidenceTargetV2,
  anchor: QuestionSourceAnchor
): boolean {
  if (target.kind !== anchor.kind) return false;
  if ((target.label ?? '') !== (anchor.label ?? '')) return false;
  if (target.kind === 'pdf_excerpt') {
    return target.refId === (anchor.refId ?? '') && target.page === anchor.page;
  }
  if (target.kind === 'video_card') {
    const targetUrl = target.url ? sanitizeHttpUrl(target.url) : null;
    const legacyUrl = anchor.url ? sanitizeHttpUrl(anchor.url) : null;
    const targetSafe = targetUrl?.ok ? targetUrl.url : target.url;
    const legacySafe = legacyUrl?.ok ? legacyUrl.url : anchor.url;
    return (
      target.refId === (anchor.refId ?? '') &&
      target.seconds === anchor.seconds &&
      targetSafe === legacySafe
    );
  }
  if (target.kind === 'vault_note') {
    return target.relPath === (anchor.refId ?? '');
  }
  return (target.label ?? '') === (anchor.label ?? '');
}

export interface ResolveEvidenceInputV2 {
  questionId: string;
  paperId: string | null;
  meta: QuestionMetaRowV2 | null;
  liveLegacyAnchor: QuestionSourceAnchor | null;
  frozenLegacyAnchor?: QuestionSourceAnchor | null;
  now: Date;
}

export function resolveEvidenceV2FromSources(input: ResolveEvidenceInputV2): EvidenceResolutionV2 {
  const evidenceRevision = input.meta?.evidenceRevision ?? 0;
  const checkedAt = input.now.toISOString();
  const resolveToken = `ev_${sha256Hex(
    [
      input.questionId,
      input.paperId ?? '',
      String(evidenceRevision),
      checkedAt,
      input.liveLegacyAnchor ? JSON.stringify(input.liveLegacyAnchor) : '',
      input.frozenLegacyAnchor ? JSON.stringify(input.frozenLegacyAnchor) : ''
    ].join('\u0000')
  ).slice(0, 32)}`;
  let source: EvidenceResolutionV2['source'] = 'none';
  let target: EvidenceTargetV2 | null = null;
  let problem: string | null = null;
  let forceInvalid = false;
  let forceMissingReason: string | null = null;

  if (input.meta && input.meta.evidenceJson !== null) {
    source = 'v2';
    const parsed = parseStoredEvidence(input.meta.evidenceJson);
    if (!parsed.valid) {
      forceInvalid = true;
      problem = 'corrupt-evidence-json';
    } else if (parsed.target === null) {
      forceMissingReason = 'removed';
    } else {
      target = parsed.target;
    }
  } else if (input.meta && input.meta.evidenceRevision > 0) {
    source = 'v2';
    forceMissingReason = 'removed';
  } else {
    const legacyAnchor = input.liveLegacyAnchor ?? input.frozenLegacyAnchor ?? null;
    if (legacyAnchor) {
      source = 'legacy';
      const converted = evidenceTargetFromLegacyAnchor(legacyAnchor);
      target = converted.target;
      problem = converted.problem;
    }
  }

  if (forceInvalid || (!target && problem)) {
    const label = cleanDisplay(
      target?.label ?? input.liveLegacyAnchor?.label ?? input.frozenLegacyAnchor?.label,
      '来源无效'
    );
    return {
      questionId: input.questionId,
      paperId: input.paperId,
      status: 'invalid',
      source,
      evidenceRevision,
      target: null,
      displayLabel: label,
      displayDetail: '需要重新关联',
      safeUrl: null,
      reason: problem,
      resolveToken,
      checkedAt
    };
  }

  if (!target) {
    return {
      questionId: input.questionId,
      paperId: input.paperId,
      status: 'missing',
      source,
      evidenceRevision,
      target: null,
      displayLabel: forceMissingReason === 'removed' ? '来源已移除' : '未关联来源',
      displayDetail: forceMissingReason === 'removed' ? '未关联可用来源' : '尚未补充来源',
      safeUrl: null,
      reason: forceMissingReason ?? 'not-recorded',
      resolveToken,
      checkedAt
    };
  }

  const evaluated = evaluateEvidenceTarget(target);
  if (
    evaluated.status !== 'invalid' &&
    input.paperId &&
    input.frozenLegacyAnchor &&
    !evidenceMatchesLegacyAnchor(
      (evaluated.target ?? target) as EvidenceTargetV2,
      input.frozenLegacyAnchor
    )
  ) {
    return {
      ...evaluated,
      questionId: input.questionId,
      paperId: input.paperId,
      status: 'changed',
      source,
      evidenceRevision,
      reason: 'source-changed',
      resolveToken,
      checkedAt
    };
  }

  return {
    ...evaluated,
    questionId: input.questionId,
    paperId: input.paperId,
    source,
    evidenceRevision,
    resolveToken,
    checkedAt
  };
}
