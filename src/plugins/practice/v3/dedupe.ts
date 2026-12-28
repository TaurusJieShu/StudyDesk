import type { DatabaseSync } from 'node:sqlite';
import {
  PRACTICE_V3_MAX_IMAGES_PER_QUESTION,
  PRACTICE_V3_QUESTION_STATUSES,
  PRACTICE_V3_QUESTION_TYPES,
  PRACTICE_V3_SIMILARITY_LIMIT,
  PRACTICE_V3_SIMILARITY_THRESHOLD,
  PracticeV3ErrorCode,
  type PracticeV3DecidedVerdict,
  type PracticeV3QuestionStatus,
  type PracticeV3QuestionType,
  type PracticeV3SourceAnchor
} from '../../../shared/practiceV3Contract';
import {
  isJsonSafeObject,
  isRecord,
  normalizeStringList,
  optionalInteger,
  optionalRawText,
  optionalText,
  practiceV3Error,
  requireText,
  sha256Hex,
  type Row
} from './domain';
import { parseStringArray } from './mappers';

export interface NormalizedQuestionInput {
  id: string | null;
  subject: string | undefined;
  type: PracticeV3QuestionType | undefined;
  stem: string | undefined;
  options: string[] | undefined;
  answer: string | undefined;
  analysis: string | undefined;
  module: string | undefined;
  chapter: string | undefined;
  topic: string | undefined;
  source: string | undefined;
  sourceAnchor: PracticeV3SourceAnchor | null | undefined;
  images: string[] | undefined;
  difficulty: number | undefined;
  status: PracticeV3QuestionStatus | undefined;
  contentRevision: number | undefined;
  reason: string;
}

export interface QuestionContent {
  type: PracticeV3QuestionType;
  stem: string;
  options: string[];
  answer: string;
}

export type SelectionParseResult =
  { ok: true; indices: number[] } | { ok: false; reason: 'empty' | 'unparseable' | 'out-of-range' };

export interface PracticeV3SimilarityHint {
  id: string;
  score: number;
  stem: string;
}

export interface PracticeV3MatchResult {
  duplicates: string[];
  similar: PracticeV3SimilarityHint[];
}

function isQuestionType(value: unknown): value is PracticeV3QuestionType {
  return (
    typeof value === 'string' &&
    PRACTICE_V3_QUESTION_TYPES.includes(value as PracticeV3QuestionType)
  );
}

function isQuestionStatus(value: unknown): value is PracticeV3QuestionStatus {
  return (
    typeof value === 'string' &&
    PRACTICE_V3_QUESTION_STATUSES.includes(value as PracticeV3QuestionStatus)
  );
}

function coerceAnswerString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    return value.join(',');
  }
  throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'answer must be a string');
}

function normalizeOptionsInput(raw: unknown, type: PracticeV3QuestionType): string[] {
  if (raw === undefined || raw === null) {
    if (type === 'single' || type === 'multi') {
      throw practiceV3Error(
        PracticeV3ErrorCode.INVALID_INPUT,
        'options must contain at least two choices for single/multi questions'
      );
    }
    return [];
  }
  if (!Array.isArray(raw)) {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'options must be an array of strings');
  }
  if (raw.length > 10) {
    throw practiceV3Error(
      PracticeV3ErrorCode.LIMIT_EXCEEDED,
      'options may contain at most 10 items'
    );
  }
  const options: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') {
      throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'options must be strings');
    }
    const trimmed = entry.trim();
    if (trimmed.length > 1000) {
      throw practiceV3Error(
        PracticeV3ErrorCode.LIMIT_EXCEEDED,
        'each option is limited to 1000 chars'
      );
    }
    if (trimmed) options.push(trimmed);
  }
  if (type === 'single' || type === 'multi') {
    if (options.length < 2) {
      throw practiceV3Error(
        PracticeV3ErrorCode.INVALID_INPUT,
        'options must contain at least two choices for single/multi questions'
      );
    }
    return options;
  }
  return [];
}

/** Parses/validates one question payload (create or partial update) without touching the DB. */
export function normalizeQuestionInput(
  raw: unknown,
  mode: 'create' | 'update'
): NormalizedQuestionInput {
  if (!isRecord(raw)) {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'question must be an object');
  }
  const id = mode === 'update' ? requireText(raw.id, 'id', 128) : null;

  const subjectRaw = raw.subject;
  const subject =
    subjectRaw !== undefined
      ? requireText(subjectRaw, 'subject', 120)
      : mode === 'create'
        ? (() => {
            throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'subject is required');
          })()
        : undefined;

  const typeRaw = raw.type;
  let type: PracticeV3QuestionType | undefined;
  if (typeRaw !== undefined) {
    if (!isQuestionType(typeRaw)) {
      throw practiceV3Error(
        PracticeV3ErrorCode.INVALID_INPUT,
        'type must be single, multi, fill or essay'
      );
    }
    type = typeRaw;
  } else if (mode === 'create') {
    throw practiceV3Error(
      PracticeV3ErrorCode.INVALID_INPUT,
      'type is required (single, multi, fill or essay)'
    );
  }

  let stem: string | undefined;
  if (raw.stem !== undefined) {
    stem = requireText(raw.stem, 'stem', 20000);
  } else if (mode === 'create') {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'stem is required');
  }

  let options: string[] | undefined;
  if (raw.options !== undefined) {
    const optionType = type ?? 'single';
    options = normalizeOptionsInput(raw.options, optionType);
  }

  const answer =
    raw.answer !== undefined
      ? optionalRawText(coerceAnswerString(raw.answer), 'answer', 100000)
      : undefined;
  const analysis =
    raw.analysis !== undefined ? optionalRawText(raw.analysis, 'analysis', 100000) : undefined;
  const moduleName = raw.module !== undefined ? optionalText(raw.module, 'module', 200) : undefined;
  const chapter = raw.chapter !== undefined ? optionalText(raw.chapter, 'chapter', 200) : undefined;
  const topic = raw.topic !== undefined ? optionalText(raw.topic, 'topic', 200) : undefined;
  const source = raw.source !== undefined ? optionalText(raw.source, 'source', 200) : undefined;

  let sourceAnchor: PracticeV3SourceAnchor | null | undefined;
  if (raw.sourceAnchor !== undefined) {
    sourceAnchor = isJsonSafeObject(
      raw.sourceAnchor,
      'sourceAnchor',
      16384
    ) as PracticeV3SourceAnchor | null;
  }

  let images: string[] | undefined;
  if (raw.images !== undefined) {
    images = normalizeStringList(raw.images, 'images', {
      maxItems: PRACTICE_V3_MAX_IMAGES_PER_QUESTION,
      maxLength: 512
    });
  }

  let status: PracticeV3QuestionStatus | undefined;
  if (raw.status !== undefined) {
    if (!isQuestionStatus(raw.status)) {
      throw practiceV3Error(
        PracticeV3ErrorCode.INVALID_INPUT,
        'status must be pending, reviewed or archived'
      );
    }
    status = raw.status;
  }

  const revisionRaw =
    raw.contentRevision !== undefined ? raw.contentRevision : raw.expectedRevision;
  const contentRevision =
    revisionRaw !== undefined
      ? optionalInteger(revisionRaw, 'contentRevision', 1, 1_000_000_000)
      : undefined;

  return {
    id,
    subject,
    type,
    stem,
    options,
    answer,
    analysis,
    module: moduleName,
    chapter,
    topic,
    source,
    sourceAnchor,
    images,
    difficulty: optionalInteger(raw.difficulty, 'difficulty', 0, 5),
    status,
    contentRevision,
    reason: optionalText(raw.reason, 'reason', 500) ?? ''
  };
}

function optionLetter(index: number): string {
  return String.fromCharCode(65 + index);
}

function selectionFromTokens(tokens: unknown[], optionCount: number): SelectionParseResult {
  if (tokens.length === 0) return { ok: true, indices: [] };
  const indices = new Set<number>();
  for (const token of tokens) {
    if (typeof token === 'number') {
      if (!Number.isInteger(token) || token < 0 || token >= optionCount) {
        return { ok: false, reason: 'out-of-range' };
      }
      indices.add(token);
      continue;
    }
    if (typeof token !== 'string') return { ok: false, reason: 'unparseable' };
    const trimmed = token.trim();
    if (!trimmed) continue;
    if (/^[A-Za-z]$/.test(trimmed)) {
      const index = trimmed.toUpperCase().charCodeAt(0) - 65;
      if (index < 0 || index >= optionCount) return { ok: false, reason: 'out-of-range' };
      indices.add(index);
      continue;
    }
    if (/^\d+$/.test(trimmed)) {
      const index = Number(trimmed);
      if (!Number.isInteger(index) || index < 0 || index >= optionCount) {
        return { ok: false, reason: 'out-of-range' };
      }
      indices.add(index);
      continue;
    }
    return { ok: false, reason: 'unparseable' };
  }
  return { ok: true, indices: [...indices].sort((left, right) => left - right) };
}

/**
 * Interprets a selection as 0-based option indices. Accepts `"A"`, `"AB"`,
 * `"A,B"`, `"0,2"`, `["A", "C"]` or an exact option text.
 */
export function parseOptionSelection(raw: unknown, optionCount: number): SelectionParseResult {
  if (raw === undefined || raw === null) return { ok: false, reason: 'empty' };
  if (Array.isArray(raw)) {
    if (raw.length === 0) return { ok: true, indices: [] };
    return selectionFromTokens(raw, optionCount);
  }
  if (typeof raw === 'number') return selectionFromTokens([raw], optionCount);
  if (typeof raw !== 'string') return { ok: false, reason: 'unparseable' };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: 'empty' };
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return selectionFromTokens(parsed, optionCount);
    } catch {
      return { ok: false, reason: 'unparseable' };
    }
  }
  if (/^[A-Za-z](?:[\s,，;；+]*[A-Za-z])*$/u.test(trimmed)) {
    const letters = trimmed.match(/[A-Za-z]/g) ?? [];
    return selectionFromTokens(letters, optionCount);
  }
  if (/^\d+(?:[\s,，;；+]*\d+)*$/u.test(trimmed)) {
    const numbers = trimmed.match(/\d+/g) ?? [];
    return selectionFromTokens(numbers, optionCount);
  }
  if (/^[A-Za-z](?:[\s,，;；+]*\d+)*$/u.test(trimmed)) {
    return { ok: false, reason: 'out-of-range' };
  }
  return { ok: false, reason: 'unparseable' };
}

function looksLikeSelection(raw: string): boolean {
  return /^[A-Za-z0-9](?:[\s,，;；+]*[A-Za-z0-9])*$/u.test(raw.trim());
}

export function normalizeDedupeText(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[?.!。？！]+$/u, '')
    .trim();
}

function normalizeOptionForDedupe(value: string): string {
  return normalizeDedupeText(value.replace(/^\s*\(?[A-Za-z]\)?[.、:：)\s]+\s*/u, ''));
}

export function computeQuestionDedupeKey(content: {
  type: PracticeV3QuestionType;
  stem: string;
  options: readonly string[];
}): string {
  const options = content.options.map(normalizeOptionForDedupe).join('\u241f');
  return sha256Hex(`${content.type}\u241e${normalizeDedupeText(content.stem)}\u241e${options}`);
}

/** Final normalization/validation after partial updates are merged with current values. */
export function finalizeQuestionContent(input: {
  type: PracticeV3QuestionType;
  stem: string;
  options: string[];
  answer: string;
}): QuestionContent {
  const stem = requireText(input.stem, 'stem', 20000);
  if (input.type === 'single' || input.type === 'multi') {
    const options = normalizeOptionsInput(input.options, input.type);
    const trimmedAnswer = input.answer.trim();
    let answer = '';
    if (trimmedAnswer) {
      const parsed = parseOptionSelection(trimmedAnswer, options.length);
      if (parsed.ok) {
        if (parsed.indices.length === 0) {
          answer = '';
        } else if (input.type === 'single') {
          if (parsed.indices.length !== 1) {
            throw practiceV3Error(
              PracticeV3ErrorCode.INVALID_INPUT,
              'single choice answer must select exactly one option'
            );
          }
          answer = optionLetter(parsed.indices[0] ?? 0);
        } else {
          answer = parsed.indices.map(optionLetter).join('');
        }
      } else if (parsed.reason === 'out-of-range' || looksLikeSelection(trimmedAnswer)) {
        throw practiceV3Error(
          PracticeV3ErrorCode.INVALID_INPUT,
          'answer references an option outside the option list'
        );
      } else {
        answer = trimmedAnswer;
      }
    }
    return { type: input.type, stem, options, answer };
  }
  return {
    type: input.type,
    stem,
    options: [],
    answer: input.answer.trim()
  };
}

export function normalizeUserAnswerForQuestionType(
  raw: unknown,
  type: PracticeV3QuestionType,
  optionCount: number
): string {
  if (raw === undefined || raw === null) return '';
  if (type === 'fill' || type === 'essay') {
    if (typeof raw === 'string') return raw.trim();
    if (Array.isArray(raw) && raw.every((entry) => typeof entry === 'string')) {
      return raw.join('\n').trim();
    }
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'userAnswer must be a string');
  }
  if (Array.isArray(raw)) {
    if (raw.length === 0) return '';
    const parsed = parseOptionSelection(raw, optionCount);
    if (!parsed.ok) {
      throw practiceV3Error(
        PracticeV3ErrorCode.INVALID_INPUT,
        'userAnswer contains an option outside the option list'
      );
    }
    if (type === 'single' && parsed.indices.length > 1) {
      throw practiceV3Error(
        PracticeV3ErrorCode.INVALID_INPUT,
        'single choice userAnswer must select exactly one option'
      );
    }
    return parsed.indices.map(optionLetter).join('');
  }
  if (typeof raw !== 'string') {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'userAnswer must be a string');
  }
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const parsed = parseOptionSelection(trimmed, optionCount);
  if (parsed.ok) {
    if (type === 'single' && parsed.indices.length > 1) {
      throw practiceV3Error(
        PracticeV3ErrorCode.INVALID_INPUT,
        'single choice userAnswer must select exactly one option'
      );
    }
    return parsed.indices.map(optionLetter).join('');
  }
  if (parsed.reason === 'out-of-range' || looksLikeSelection(trimmed)) {
    throw practiceV3Error(
      PracticeV3ErrorCode.INVALID_INPUT,
      'userAnswer references an option outside the option list'
    );
  }
  return trimmed;
}

export function normalizeExcludedOptions(raw: unknown, optionCount: number): number[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'excludedOptions must be an array');
  }
  if (raw.length > 20) {
    throw practiceV3Error(
      PracticeV3ErrorCode.LIMIT_EXCEEDED,
      'excludedOptions contains too many items'
    );
  }
  const indices = new Set<number>();
  for (const entry of raw) {
    const parsed = parseOptionSelection(entry, optionCount);
    if (!parsed.ok) {
      throw practiceV3Error(
        PracticeV3ErrorCode.INVALID_INPUT,
        'excludedOptions must reference valid option letters or indices'
      );
    }
    for (const index of parsed.indices) indices.add(index);
  }
  return [...indices].sort((left, right) => left - right);
}

/** Auto-grading for single/multi choice; `partial` is a non-empty subset for multi. */
export function gradeObjectiveAnswer(
  content: Pick<QuestionContent, 'type' | 'options' | 'answer'>,
  userAnswer: string
): PracticeV3DecidedVerdict {
  const optionsCount = content.options.length;
  const expected = parseOptionSelection(content.answer, optionsCount);
  const selected = parseOptionSelection(userAnswer, optionsCount);
  if (expected.ok && expected.indices.length > 0 && selected.ok) {
    const expectedSet = new Set(expected.indices);
    const selectedSet = new Set(selected.indices);
    if (selectedSet.size === 0) return 'incorrect';
    if (selectedSet.size === expectedSet.size) {
      let equal = true;
      for (const value of selectedSet) {
        if (!expectedSet.has(value)) {
          equal = false;
          break;
        }
      }
      if (equal) return 'correct';
    }
    if (
      content.type === 'multi' &&
      selectedSet.size > 0 &&
      selectedSet.size < expectedSet.size &&
      [...selectedSet].every((value) => expectedSet.has(value))
    ) {
      return 'partial';
    }
    return 'incorrect';
  }
  const expectedText = normalizeDedupeText(content.answer);
  const selectedText = normalizeDedupeText(userAnswer);
  return expectedText && expectedText === selectedText ? 'correct' : 'incorrect';
}

function stemBigrams(normalized: string): Set<string> {
  const output = new Set<string>();
  if (!normalized) return output;
  if (normalized.length === 1) {
    output.add(normalized);
    return output;
  }
  for (let index = 0; index < normalized.length - 1; index += 1) {
    output.add(normalized.slice(index, index + 2));
  }
  return output;
}

interface MatchIndexEntry {
  id: string;
  type: PracticeV3QuestionType;
  stem: string;
  options: string[];
  dedupeKey: string;
  normalizedStem: string;
  bigrams: Set<string>;
}

/**
 * In-memory read-only index of active question fingerprints. Built from five
 * columns only (never a full-table copy) and used for normalized duplicate
 * checks + loose bigram similarity hints.
 */
export class QuestionMatchIndex {
  private entries = new Map<string, MatchIndexEntry>();
  private byKey = new Map<string, Set<string>>();
  private byType = new Map<PracticeV3QuestionType, Map<string, Set<string>>>();

  static load(db: DatabaseSync): QuestionMatchIndex {
    const index = new QuestionMatchIndex();
    const rows = db
      .prepare(
        `SELECT id, type, stem, options_json, dedupe_key
         FROM practice_v3_questions
         WHERE status != 'archived'`
      )
      .all() as Row[];
    for (const row of rows) {
      const type =
        typeof row.type === 'string' &&
        PRACTICE_V3_QUESTION_TYPES.includes(row.type as PracticeV3QuestionType)
          ? (row.type as PracticeV3QuestionType)
          : 'single';
      const stem = typeof row.stem === 'string' ? row.stem : '';
      const options = parseStringArray(row.options_json);
      const dedupeKey =
        typeof row.dedupe_key === 'string' && row.dedupe_key
          ? row.dedupe_key
          : computeQuestionDedupeKey({ type, stem, options });
      index.add({
        id: typeof row.id === 'string' ? row.id : '',
        type,
        stem,
        options,
        dedupeKey
      });
    }
    return index;
  }

  clone(): QuestionMatchIndex {
    const copy = new QuestionMatchIndex();
    for (const entry of this.entries.values()) {
      copy.add({
        id: entry.id,
        type: entry.type,
        stem: entry.stem,
        options: [...entry.options],
        dedupeKey: entry.dedupeKey
      });
    }
    return copy;
  }

  add(entry: {
    id: string;
    type: PracticeV3QuestionType;
    stem: string;
    options: readonly string[];
    dedupeKey: string;
  }): void {
    if (!entry.id) return;
    this.remove(entry.id);
    const normalizedStem = normalizeDedupeText(entry.stem);
    const bigrams = stemBigrams(normalizedStem);
    const stored: MatchIndexEntry = {
      id: entry.id,
      type: entry.type,
      stem: entry.stem,
      options: [...entry.options],
      dedupeKey: entry.dedupeKey,
      normalizedStem,
      bigrams
    };
    this.entries.set(entry.id, stored);

    const keySet = this.byKey.get(entry.dedupeKey) ?? new Set<string>();
    keySet.add(entry.id);
    this.byKey.set(entry.dedupeKey, keySet);

    let typeIndex = this.byType.get(entry.type);
    if (!typeIndex) {
      typeIndex = new Map<string, Set<string>>();
      this.byType.set(entry.type, typeIndex);
    }
    for (const bigram of bigrams) {
      const ids = typeIndex.get(bigram) ?? new Set<string>();
      ids.add(entry.id);
      typeIndex.set(bigram, ids);
    }
  }

  remove(id: string): void {
    const existing = this.entries.get(id);
    if (!existing) return;
    this.entries.delete(id);
    const keySet = this.byKey.get(existing.dedupeKey);
    if (keySet) {
      keySet.delete(id);
      if (keySet.size === 0) this.byKey.delete(existing.dedupeKey);
    }
    const typeIndex = this.byType.get(existing.type);
    if (typeIndex) {
      for (const bigram of existing.bigrams) {
        const ids = typeIndex.get(bigram);
        if (!ids) continue;
        ids.delete(id);
        if (ids.size === 0) typeIndex.delete(bigram);
      }
    }
  }

  getDedupeKey(id: string): string | null {
    return this.entries.get(id)?.dedupeKey ?? null;
  }

  match(candidate: {
    type: PracticeV3QuestionType;
    stem: string;
    options: readonly string[];
    dedupeKey?: string;
    excludeId?: string | null;
  }): PracticeV3MatchResult {
    const excludeId = candidate.excludeId ?? null;
    const dedupeKey =
      candidate.dedupeKey ??
      computeQuestionDedupeKey({
        type: candidate.type,
        stem: candidate.stem,
        options: candidate.options
      });
    const duplicateSet = new Set<string>();
    for (const id of this.byKey.get(dedupeKey) ?? []) {
      if (id !== excludeId) duplicateSet.add(id);
    }
    const duplicates = [...duplicateSet].sort();

    const normalizedStem = normalizeDedupeText(candidate.stem);
    const candidateBigrams = stemBigrams(normalizedStem);
    const similar: PracticeV3SimilarityHint[] = [];
    if (normalizedStem.length >= 6 && candidateBigrams.size > 0) {
      const typeIndex = this.byType.get(candidate.type);
      if (typeIndex) {
        const sharedCounts = new Map<string, number>();
        for (const bigram of candidateBigrams) {
          for (const id of typeIndex.get(bigram) ?? []) {
            if (id === excludeId || duplicateSet.has(id)) continue;
            sharedCounts.set(id, (sharedCounts.get(id) ?? 0) + 1);
          }
        }
        for (const [id, shared] of sharedCounts) {
          const existing = this.entries.get(id);
          if (!existing || existing.normalizedStem.length < 6) continue;
          const ratio =
            Math.min(normalizedStem.length, existing.normalizedStem.length) /
            Math.max(normalizedStem.length, existing.normalizedStem.length);
          if (ratio < 0.55) continue;
          const score = (2 * shared) / (candidateBigrams.size + existing.bigrams.size);
          if (score >= PRACTICE_V3_SIMILARITY_THRESHOLD) {
            similar.push({ id, score: Math.round(score * 10000) / 10000, stem: existing.stem });
          }
        }
      }
    }
    similar.sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
    });
    return { duplicates, similar: similar.slice(0, PRACTICE_V3_SIMILARITY_LIMIT) };
  }
}
