import crypto from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { HttpRouteMatch } from './contracts';
import type { StudyStore } from '../entities/store/studyStore';
import type { TranscriptTimeFrame } from '../entities/vpm/pack';
import {
  resolveTranscriptTimeFrame,
  round3,
  transcriptSegmentStartSeconds
} from '../entities/vpm/pack';
import {
  canonicalizeLessonUrl,
  isSafeOpenAiBaseUrl,
  sanitizeOutwardUrl,
  sanitizeUrlCredentialsInText
} from '../shared/url';
import type { KbReindexResult, KbSearchHit, KbSearchResult, KbStatus } from '../shared/kb';
import type { OpenAiEndpointConfig } from '../shared/settings';
import { redactSensitiveText } from '../main/receiver';
import { subscribeSettingsSaved } from '../main/settingsStore';
import {
  buildKbFtsQuery,
  extractMatchSnippet,
  findFirstMatchSpan,
  initKbFtsIndexDetailed,
  isTransientFtsLockError,
  KB_CHUNKS_FTS_TABLE,
  KbFtsWriter,
  matchQueryTerms,
  normalizeBm25Score,
  rebuildKbFtsIndexDetailed
} from './kbFts';

type Row = Record<string, unknown>;
type KbChunkKind = KbSearchHit['kind'];

const CHUNK_SIZE = 800;
const CHUNK_OVERLAP = 120;
const MAX_SNIPPET = 160;
const EMBEDDING_TIMEOUT_MS = 20_000;
const EMBEDDING_BATCH_SIZE = 16;
const YAML_FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n)*/;
const FTS_CANDIDATE_LIMIT = 200;
/** SQLite caps bound parameters (999 on older builds); delete stale rows in small batches. */
const STALE_DELETE_BATCH = 400;
const DEFAULT_BUSY_TIMEOUT_MS = 5000;
/**
 * Transcript chunks used raw `segment.time` seconds before v2. That drifted from
 * the material page whenever a recording window started after 0s (e.g. 600+12
 * indexed as 00:12 instead of 10:12). Bump this version whenever the stored
 * timestamp mapping or format changes; legacy rows are then flagged stale and
 * rebuilt with the shared VPM frame mapper.
 */
export const KB_TRANSCRIPT_TIMEBASE_VERSION = 2;
const KB_TRANSCRIPT_TIMEBASE_META_KEY = 'transcript_timebase_version';
const TRANSCRIPT_UNKNOWN_TIME_MARKER = '[--:--]';
const TRANSCRIPT_LINE_TIMESTAMP_RE = /^\[(?:(≈)?(\d+):([0-5]\d)(?: ≈)?|--:--)\]/gm;

export interface KbStoreStatus extends KbStatus {
  /** Timebase mapper version this store writes into transcript chunks. */
  transcriptTimebaseVersion: number;
  /** True while legacy transcript chunks still need a timebase rebuild. */
  transcriptTimebaseStale: boolean;
}

export interface KbStoreOptions {
  dbPath: string;
  /** Forces the legacy keyword scorer (used to exercise the no-FTS5 fallback). */
  disableFts?: boolean;
  /** SQLite busy timeout in ms (default 5000). Tests may lower it to surface locks quickly. */
  busyTimeoutMs?: number;
}

interface EmbeddingConfigLike extends OpenAiEndpointConfig {
  dimensions?: number;
}

interface CandidateChunk {
  id: string;
  kind: KbChunkKind;
  title: string;
  content: string;
  sourcePath: string;
  lessonKey: string | null;
  courseUrl: string | null;
  docId: string | null;
  page: number | null;
  anchorSeconds: number | null;
  contentHash: string;
}

interface ChunkMetadata {
  docId?: string | null;
  page?: number | null;
  anchorSeconds?: number | null;
}

interface CandidateCollection {
  chunks: CandidateChunk[];
  /** Kinds whose full scan completed without read errors (eligible for stale cleanup). */
  scannedKinds: Set<CandidateChunk['kind']>;
  /** Exact note source paths whose read failed; keep their previous indexed rows. */
  preservedSourcePaths: Set<string>;
  /** Directory prefixes that could not be listed; keep old rows beneath them. */
  preservedSourcePrefixes: string[];
  warnings: string[];
}

interface EmbedQueueItem {
  chunk: CandidateChunk;
  expectedContentHash: string;
  expectedModel: string;
  expectedEndpoint: string;
  expectedGeneration: number;
}

interface PaidEmbeddingRequest {
  key: string;
  promise: Promise<{ vectors: number[][]; dimensionsRejected: boolean }>;
  controller: AbortController;
}

interface ReindexRunState {
  key: string;
  promise: Promise<KbReindexResult>;
  controller: AbortController;
  rootKey: string;
  vaultOnly: boolean;
}

interface VectorReuseCandidate {
  vector: number[];
  endpoint: string;
  model: string;
  dimensions: number;
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function vaultRootKeyOf(vaultRoot: string): string {
  const resolved = path.resolve(vaultRoot);
  let canonical = resolved;
  try {
    canonical = fs.realpathSync.native
      ? fs.realpathSync.native(resolved)
      : fs.realpathSync(resolved);
  } catch {
    canonical = resolved;
  }
  return sha256(canonical);
}

function parseStoredVector(raw: unknown): number[] | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const vector: number[] = [];
    for (const value of parsed) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return null;
      vector.push(value);
    }
    return vector;
  } catch {
    return null;
  }
}

function sanitizeKbSourcePath(raw: string): string {
  const value = String(raw ?? '');
  if (!value) return '';
  if (/^https?:\/\//i.test(value)) return sanitizeOutwardUrl(value) ?? '[redacted-url]';
  const schemeMatch = /^([a-z][a-z0-9+.-]*:\/\/)([\s\S]*)$/i.exec(value);
  if (!schemeMatch) return sanitizeUrlCredentialsInText(value);
  const prefix = schemeMatch[1] ?? '';
  const rest = schemeMatch[2] ?? '';
  if (/^file:\/\//i.test(prefix)) return '[local-path]';
  if (!/^(?:lesson-note|transcript):\/\//i.test(prefix)) return value;
  let decoded = rest;
  try {
    decoded = decodeURIComponent(rest);
  } catch {
    decoded = rest;
  }
  decoded = decoded.replace(/file:\/\/[^\s"'<>]+/gi, '[local-path]');
  const urlMatch = /https?:\/\/[^\s"'<>]+/i.exec(decoded);
  if (urlMatch?.[0]) {
    const safeUrl = sanitizeOutwardUrl(urlMatch[0]);
    if (safeUrl) {
      return `${prefix}${encodeURIComponent(decoded.replace(urlMatch[0], safeUrl))}`;
    }
  }
  return `${prefix}${encodeURIComponent(sanitizeUrlCredentialsInText(decoded))}`;
}

function opaqueKbLessonKey(raw: string | null): string | null {
  if (!raw) return null;
  if (/^kb-lesson:[0-9a-f]{24}$/i.test(raw)) return raw;
  return `kb-lesson:${sha256(raw).slice(0, 24)}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeDimensions(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return Math.round(value);
}

function vaultNoteTitle(rawMarkdown: string, relPath: string): string {
  const heading = /^#\s+(.+)$/m.exec(rawMarkdown)?.[1]?.trim();
  if (heading) return heading;
  const lessonLine = /^lesson:\s*(.+)$/m.exec(rawMarkdown)?.[1]?.trim();
  if (lessonLine) {
    let lesson = lessonLine;
    if (lesson.startsWith('"') && lesson.endsWith('"')) {
      try {
        lesson = String(JSON.parse(lesson));
      } catch {
        lesson = lesson.slice(1, -1);
      }
    }
    if (lesson) return lesson;
  }
  const stem = path.posix.basename(relPath).replace(/\.md$/i, '');
  return stem || relPath;
}

/** Removes a leading YAML frontmatter block so KB snippets contain only prose. */
export function stripYamlFrontmatter(markdown: string): string {
  return markdown.replace(YAML_FRONTMATTER_RE, '');
}

export function chunkText(text: string, size = CHUNK_SIZE, overlap = CHUNK_OVERLAP): string[] {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];
  if (normalized.length <= size) return [normalized];
  const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
  const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;
  const clampBoundary = (boundary: number): number => {
    if (boundary <= 0 || boundary >= normalized.length) return boundary;
    if (isHighSurrogate(normalized.charCodeAt(boundary - 1))) return boundary - 1;
    if (isLowSurrogate(normalized.charCodeAt(boundary))) return boundary - 1;
    return boundary;
  };
  const safeOverlap = Math.max(0, Math.min(overlap, size - 1));
  const chunks: string[] = [];
  let start = 0;
  while (start < normalized.length) {
    let end = Math.min(normalized.length, start + size);
    if (end < normalized.length) {
      const minBoundary = start + Math.floor(size * 0.6);
      const paragraph = normalized.lastIndexOf('\n\n', end);
      const line = normalized.lastIndexOf('\n', end);
      const sentence = Math.max(
        normalized.lastIndexOf('。', end),
        normalized.lastIndexOf('！', end),
        normalized.lastIndexOf('？', end),
        normalized.lastIndexOf('. ', end)
      );
      if (paragraph > minBoundary) end = paragraph;
      else if (line > minBoundary) end = line;
      else if (sentence >= minBoundary) end = sentence + 1;
      end = clampBoundary(end);
    }
    end = clampBoundary(end);
    const piece = normalized.slice(start, end).trim();
    if (piece) chunks.push(piece);
    if (end >= normalized.length) break;
    start = clampBoundary(Math.max(0, end - safeOverlap));
    while (start < normalized.length && isLowSurrogate(normalized.charCodeAt(start)) && start > 0)
      start += 1;
  }
  return chunks;
}

function chunkId(kind: string, sourceKey: string, index: number): string {
  return sha256(`${kind}\u0000${sourceKey}\u0000${index}`).slice(0, 32);
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function nullableNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  return null;
}

function isFiniteSegmentTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function formatIndexedTranscriptLine(
  text: string,
  mappedSeconds: number | null,
  options: { estimated: boolean; unanchored: boolean }
): string {
  if (mappedSeconds === null) return `${TRANSCRIPT_UNKNOWN_TIME_MARKER} ${text}`;
  const total = Math.max(0, Math.floor(mappedSeconds));
  const minutes = Math.floor(total / 60);
  const seconds = String(total % 60).padStart(2, '0');
  if (options.unanchored) return `[≈${minutes}:${seconds}] ${text}`;
  if (options.estimated) return `[${minutes}:${seconds} ≈] ${text}`;
  return `[${minutes}:${seconds}] ${text}`;
}

function transcriptAnchorSeconds(content: string, query: string): number | null {
  const span = findFirstMatchSpan(content, query);
  if (!span) return null;
  let anchor: number | null = null;
  for (const match of content.matchAll(TRANSCRIPT_LINE_TIMESTAMP_RE)) {
    const at = match.index ?? 0;
    if (at > span.index) break;
    // `[≈m:ss]` marks a window-relative time whose audio window start is
    // unknown, and `[--:--]` marks a missing time. Both must clear any earlier
    // anchor so an untimed line never jumps to a previous sentence's second.
    if (match[1] === '≈' || match[2] === undefined || match[3] === undefined) {
      anchor = null;
      continue;
    }
    const minutes = Number(match[2]);
    const seconds = Number(match[3]);
    anchor = Number.isFinite(minutes) && Number.isFinite(seconds) ? minutes * 60 + seconds : null;
  }
  return anchor;
}

function pushCandidateChunks(
  collection: CandidateCollection,
  kind: KbChunkKind,
  title: string,
  content: string,
  sourcePath: string,
  sourceKey: string,
  lessonKey: string | null,
  courseUrl: string | null,
  metadata: ChunkMetadata = {}
): void {
  const safeTitle = sanitizeUrlCredentialsInText(title);
  const safeContent = sanitizeUrlCredentialsInText(content);
  const safeSourcePath = sanitizeKbSourcePath(sourcePath);
  const safeLessonKey = opaqueKbLessonKey(lessonKey);
  const safeCourseUrl = courseUrl ? sanitizeOutwardUrl(courseUrl) : null;
  const pieces = chunkText(safeContent);
  pieces.forEach((piece, index) => {
    collection.chunks.push({
      id: chunkId(kind, sourceKey, index),
      kind,
      title: safeTitle,
      content: piece,
      sourcePath: safeSourcePath,
      lessonKey: safeLessonKey,
      courseUrl: safeCourseUrl,
      docId: metadata.docId ?? null,
      page: metadata.page ?? null,
      anchorSeconds: metadata.anchorSeconds ?? null,
      contentHash: sha256(piece)
    });
  });
}

function collectPdfExcerpts(db: DatabaseSync, collection: CandidateCollection): void {
  try {
    const tables = db
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'table' AND name IN ('pdf_documents', 'pdf_excerpts')`
      )
      .all() as Row[];
    const names = new Set(tables.map((row) => String(row.name)));
    if (!names.has('pdf_documents') || !names.has('pdf_excerpts')) {
      // Clean, empty source: the pdf-ppt plugin has not initialized its tables yet.
      collection.scannedKinds.add('pdf_excerpt');
      return;
    }
    const rows = db
      .prepare(
        `SELECT e.id AS excerpt_id, e.doc_id AS doc_id, e.page AS page,
                e.note AS note, e.quote_text AS quote_text, d.title AS doc_title
         FROM pdf_excerpts e
         JOIN pdf_documents d ON d.id = e.doc_id
         ORDER BY e.doc_id ASC, e.page ASC, e.created_at ASC, e.id ASC`
      )
      .all() as Row[];
    for (const row of rows) {
      const excerptId = String(row.excerpt_id ?? '').trim();
      const docId = String(row.doc_id ?? '').trim();
      if (!excerptId || !docId) continue;
      const quote = String(row.quote_text ?? '').trim();
      const note = String(row.note ?? '').trim();
      const content = [quote, note].filter((part) => part.length > 0).join('\n');
      if (!content) continue;
      const rawPage = Number(row.page);
      const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
      const docTitle = String(row.doc_title ?? '').trim();
      pushCandidateChunks(
        collection,
        'pdf_excerpt',
        docTitle || `未命名文档 ${docId}`,
        content,
        `pdf-excerpt://${encodeURIComponent(docId)}/${encodeURIComponent(excerptId)}`,
        `${docId}\u0000${excerptId}`,
        null,
        null,
        { docId, page }
      );
    }
    collection.scannedKinds.add('pdf_excerpt');
  } catch (error) {
    collection.warnings.push(`PDF 摘录扫描失败，已保留旧索引：${errorMessage(error)}`);
  }
}

function embeddingConfigured(config: EmbeddingConfigLike): boolean {
  return Boolean(
    config.enabled && config.baseUrl.trim() && config.apiKey.trim() && normalizeBase(config.baseUrl)
  );
}

function normalizeBase(raw: string): string | null {
  if (!isSafeOpenAiBaseUrl(raw)) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password || parsed.hash) return null;
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/**
 * Parses an OpenAI-compatible `/embeddings` payload. Entries are paired strictly
 * by `item.index`; duplicates, out-of-range/missing indices, inconsistent
 * dimensions and NaN/Infinity values are rejected instead of guessed.
 */
function parseEmbeddingResponse(body: unknown, expectedCount: number): number[][] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('Embedding API 响应必须是 JSON 对象');
  }
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data)) throw new Error('Embedding API 响应缺少 data 数组');
  if (data.length !== expectedCount) {
    throw new Error(`Embedding API 返回 ${data.length} 个向量，期望 ${expectedCount}`);
  }
  const vectors: Array<number[] | null> = new Array(expectedCount).fill(null);
  let expectedDimension: number | null = null;
  for (let position = 0; position < data.length; position += 1) {
    const entry = data[position];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Embedding API 第 ${position + 1} 项格式非法`);
    }
    const indexValue = (entry as { index?: unknown }).index;
    if (typeof indexValue !== 'number' || !Number.isInteger(indexValue)) {
      throw new Error(`Embedding API 第 ${position + 1} 项缺少整数 index`);
    }
    if (indexValue < 0 || indexValue >= expectedCount) {
      throw new Error(`Embedding API index 越界：${indexValue}`);
    }
    if (vectors[indexValue] !== null) {
      throw new Error(`Embedding API 返回重复 index：${indexValue}`);
    }
    const embedding = (entry as { embedding?: unknown }).embedding;
    if (!Array.isArray(embedding) || embedding.length === 0) {
      throw new Error(`Embedding API index ${indexValue} 的向量为空`);
    }
    const vector: number[] = [];
    for (const value of embedding) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error(`Embedding API index ${indexValue} 的向量包含 NaN/Infinity 或非数字`);
      }
      vector.push(value);
    }
    if (expectedDimension === null) expectedDimension = vector.length;
    else if (vector.length !== expectedDimension) {
      throw new Error(
        `Embedding API 返回的向量维度不一致（${expectedDimension} vs ${vector.length}）`
      );
    }
    vectors[indexValue] = vector;
  }
  for (let index = 0; index < expectedCount; index += 1) {
    if (vectors[index] === null) throw new Error(`Embedding API 缺少 index ${index} 的向量`);
  }
  return vectors as number[][];
}

async function requestEmbeddings(
  config: EmbeddingConfigLike,
  inputs: string[],
  callerSignal?: AbortSignal,
  allowDimensions = true,
  canContinue?: () => boolean
): Promise<{ vectors: number[][]; dimensionsRejected: boolean }> {
  const base = normalizeBase(config.baseUrl);
  if (!base) throw new Error('Embedding Base URL 必须是 http/https');
  const apiKey = config.apiKey.trim();
  const redact = (text: string): string => (apiKey ? text.split(apiKey).join('[redacted]') : text);
  const safeInputs = inputs.map((item) => sanitizeUrlCredentialsInText(item));
  const dimensions = normalizeDimensions(config.dimensions);
  const controller = new AbortController();
  let dimensionsRejected = false;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, EMBEDDING_TIMEOUT_MS);
  const onAbort = (): void => controller.abort();
  callerSignal?.addEventListener('abort', onAbort, { once: true });
  if (callerSignal?.aborted) controller.abort();
  const ensureAllowed = (): void => {
    if (callerSignal?.aborted || (canContinue && !canContinue())) {
      controller.abort();
      throw new Error('Embedding 重建已取消');
    }
  };
  const post = async (includeDimensions: boolean): Promise<Response> => {
    ensureAllowed();
    const payload: Record<string, unknown> = { model: config.model, input: safeInputs };
    if (includeDimensions && dimensions !== null) payload.dimensions = dimensions;
    return fetch(`${base}/embeddings`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
      redirect: 'error'
    });
  };
  try {
    let response = await post(dimensions !== null && allowDimensions);
    ensureAllowed();
    let raw = await response.text();
    ensureAllowed();
    if (dimensions !== null && allowDimensions && response.status === 400) {
      // Compatible servers that reject the optional `dimensions` field get one retry without it,
      // but only if the caller has not cancelled or disabled embedding in the meantime.
      ensureAllowed();
      response = await post(false);
      ensureAllowed();
      raw = await response.text();
      ensureAllowed();
      dimensionsRejected = response.ok;
    }
    if (!response.ok) {
      const safeRaw = redact(raw).slice(0, 200);
      throw new Error(`Embedding API 返回 HTTP ${response.status}${safeRaw ? `：${safeRaw}` : ''}`);
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new Error('Embedding API 返回的不是 JSON');
    }
    return { vectors: parseEmbeddingResponse(body, safeInputs.length), dimensionsRejected };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      if (callerSignal?.aborted || (canContinue && !canContinue()))
        throw new Error('Embedding 重建已取消');
      if (timedOut) throw new Error('Embedding API 请求超时（20s）');
      throw new Error('Embedding API 请求已取消');
    }
    if (error instanceof Error) throw new Error(redact(error.message));
    throw error;
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onAbort);
  }
}

function cosineSimilarity(a: number[], b: number[]): number | null {
  if (a.length === 0 || a.length !== b.length) return null;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index]!;
    const right = b[index]!;
    dot += left * right;
    normA += left * left;
    normB += right * right;
  }
  if (normA <= 0 || normB <= 0) return null;
  return dot / Math.sqrt(normA * normB);
}

function tokenize(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens = new Set<string>();
  for (const word of lower.match(/[a-z0-9_]{2,}/g) ?? []) tokens.add(word);
  for (const run of lower.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length <= 2) tokens.add(run);
    else {
      for (let index = 0; index < run.length - 1; index += 1) {
        tokens.add(run.slice(index, index + 2));
      }
    }
  }
  return [...tokens];
}

function keywordScore(content: string, query: string): number {
  const lower = content.toLowerCase();
  const compactQuery = query.trim().toLowerCase();
  let score = 0;
  if (compactQuery && lower.includes(compactQuery)) score += compactQuery.length * 4;
  for (const token of tokenize(query)) {
    let cursor = 0;
    let count = 0;
    while (cursor < lower.length) {
      const found = lower.indexOf(token, cursor);
      if (found < 0) break;
      count += 1;
      cursor = found + token.length;
    }
    if (count > 0) score += count * token.length;
  }
  return score;
}

export class KbStore {
  readonly dbPath: string;
  private readonly disableFts: boolean;
  private readonly busyTimeoutMs: number;
  private db: DatabaseSync | null = null;
  private generation = 0;
  private ftsAvailable = false;
  /**
   * FTS5 is present but a transient SQLITE_BUSY/LOCKED prevented a rebuild or
   * write. Never treated as a permanent module failure: the next reindex or
   * search retries the integrity check instead of silently degrading forever.
   */
  private ftsTransient = false;
  private transcriptTimebaseStale = false;
  private activeVaultRootKey: string | null = null;
  private embeddingConfigKey: string | null = null;
  private embeddingAbort: AbortController | null = null;
  private readonly inFlightPaid = new Map<string, PaidEmbeddingRequest>();
  private readonly searchEmbeddingAborts = new Set<AbortController>();
  private readonly reindexRuns: ReindexRunState[] = [];
  private readonly dimensionsUnsupported = new Set<string>();

  constructor(options: string | KbStoreOptions) {
    const rawPath = typeof options === 'string' ? options : options.dbPath;
    this.dbPath = rawPath === ':memory:' ? ':memory:' : path.resolve(rawPath);
    this.disableFts = typeof options === 'string' ? false : options.disableFts === true;
    const requestedBusy = typeof options === 'string' ? undefined : Number(options.busyTimeoutMs);
    this.busyTimeoutMs =
      Number.isFinite(requestedBusy) && (requestedBusy as number) >= 0
        ? Math.floor(requestedBusy as number)
        : DEFAULT_BUSY_TIMEOUT_MS;
  }

  init(): void {
    if (this.db) return;
    if (this.dbPath !== ':memory:') fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    const db = new DatabaseSync(this.dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = ${this.busyTimeoutMs};
      CREATE TABLE IF NOT EXISTS kb_chunks (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        source_path TEXT NOT NULL,
        lesson_key TEXT,
        course_url TEXT,
        doc_id TEXT,
        page INTEGER,
        anchor_seconds REAL,
        content_hash TEXT NOT NULL,
        embedding_json TEXT,
        embedding_model TEXT,
        embedding_dimensions INTEGER,
        embedding_endpoint TEXT,
        index_generation INTEGER NOT NULL DEFAULT 0,
        timebase_version INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_kb_chunks_kind ON kb_chunks (kind);
      CREATE INDEX IF NOT EXISTS idx_kb_chunks_hash ON kb_chunks (content_hash);
      CREATE TABLE IF NOT EXISTS kb_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    const columns = new Set(
      (db.prepare('PRAGMA table_info(kb_chunks)').all() as Row[]).map((row) => String(row.name))
    );
    const extraColumns: Array<[string, string]> = [
      ['embedding_dimensions', 'INTEGER'],
      ['embedding_endpoint', 'TEXT'],
      ['index_generation', 'INTEGER NOT NULL DEFAULT 0'],
      ['doc_id', 'TEXT'],
      ['page', 'INTEGER'],
      ['anchor_seconds', 'REAL'],
      ['timebase_version', 'INTEGER NOT NULL DEFAULT 0'],
      ['vault_root_key', 'TEXT']
    ];
    for (const [name, type] of extraColumns) {
      if (!columns.has(name)) db.exec(`ALTER TABLE kb_chunks ADD COLUMN ${name} ${type}`);
    }
    const maxGeneration = db.prepare('SELECT MAX(index_generation) AS g FROM kb_chunks').get() as
      Row | undefined;
    this.generation = Math.max(0, Number(maxGeneration?.g) || 0);
    this.refreshTranscriptTimebaseState(db);
    if (this.disableFts) {
      this.ftsAvailable = false;
      this.ftsTransient = false;
    } else {
      const fts = initKbFtsIndexDetailed(db);
      this.ftsAvailable = fts.available;
      this.ftsTransient = fts.transientError;
    }
    this.db = db;
  }

  private configuredEmbeddingKey(config: EmbeddingConfigLike): string | null {
    if (!embeddingConfigured(config)) return null;
    const endpoint = normalizeBase(config.baseUrl);
    if (!endpoint || !isSafeOpenAiBaseUrl(config.baseUrl)) return null;
    return sha256(
      JSON.stringify({
        endpoint,
        model: config.model.trim(),
        dimensions: normalizeDimensions(config.dimensions),
        key: sha256(config.apiKey.trim())
      })
    );
  }

  private observeEmbeddingConfig(config: EmbeddingConfigLike): string | null {
    const nextKey = this.configuredEmbeddingKey(config);
    if (nextKey !== this.embeddingConfigKey) {
      this.cancelEmbedding();
      this.embeddingConfigKey = nextKey;
    }
    return nextKey;
  }

  /**
   * Checks whether any Vault note row carries a persisted root key. Fails
   * closed (`true`) on database read errors so callers never treat a failed
   * probe as permission to expose Vault notes.
   */
  private rootKeysExist(): boolean {
    try {
      return Boolean(
        this.database()
          .prepare(
            "SELECT 1 FROM kb_chunks WHERE kind = 'vault_note' AND vault_root_key IS NOT NULL LIMIT 1"
          )
          .get()
      );
    } catch {
      return true;
    }
  }

  /**
   * Signals that legacy `vault_note` rows with `vault_root_key IS NULL` exist
   * and need a local reindex for the active Vault. Legacy NULL rows are never
   * exposed or implicitly claimed for a Vault root.
   */
  hasLegacyUnscopedVaultNotes(): boolean {
    try {
      return Boolean(
        this.database()
          .prepare(
            "SELECT 1 FROM kb_chunks WHERE kind = 'vault_note' AND vault_root_key IS NULL LIMIT 1"
          )
          .get()
      );
    } catch {
      return false;
    }
  }

  /** Aborts any old configuration's in-flight paid batches and search embeddings. */
  cancelEmbedding(): void {
    this.embeddingAbort?.abort();
    this.embeddingAbort = null;
    for (const request of this.inFlightPaid.values()) request.controller.abort();
    this.inFlightPaid.clear();
    for (const controller of this.searchEmbeddingAborts) controller.abort();
    this.searchEmbeddingAborts.clear();
    for (const run of this.reindexRuns) run.controller.abort();
  }

  setActiveVaultRoot(vaultRoot: string): void {
    const trimmed = typeof vaultRoot === 'string' ? vaultRoot.trim() : '';
    const nextKey = trimmed ? vaultRootKeyOf(trimmed) : null;
    if (this.activeVaultRootKey !== nextKey) {
      this.cancelEmbedding();
      this.activeVaultRootKey = nextKey;
    }
  }

  getActiveVaultRootKey(): string | null {
    return this.activeVaultRootKey;
  }

  private countStaleTranscriptRows(db: DatabaseSync): number {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS n FROM kb_chunks
         WHERE kind = 'transcript' AND COALESCE(timebase_version, 0) < ?`
      )
      .get(KB_TRANSCRIPT_TIMEBASE_VERSION) as Row | undefined;
    return Math.max(0, Number(row?.n) || 0);
  }

  private writeTranscriptTimebaseMeta(db: DatabaseSync): void {
    db.prepare(
      `INSERT INTO kb_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run(KB_TRANSCRIPT_TIMEBASE_META_KEY, String(KB_TRANSCRIPT_TIMEBASE_VERSION));
  }

  private refreshTranscriptTimebaseState(db: DatabaseSync): void {
    this.transcriptTimebaseStale = this.countStaleTranscriptRows(db) > 0;
    if (!this.transcriptTimebaseStale) this.writeTranscriptTimebaseMeta(db);
  }

  /** True when transcript chunks were indexed with an older timebase mapper. */
  isTranscriptTimebaseStale(): boolean {
    return this.transcriptTimebaseStale;
  }

  /**
   * A lock only defers FTS repair. Retry the full hash/integrity check before
   * deciding to use FTS again so a temporary `database is locked` can never
   * masquerade as a permanently missing FTS5 module.
   */
  private ensureFtsHealthy(): void {
    if (this.disableFts || this.ftsAvailable || !this.ftsTransient || !this.db) return;
    const db = this.db;
    const retried = initKbFtsIndexDetailed(db);
    if (retried.available && !retried.transientError) {
      this.ftsAvailable = true;
      this.ftsTransient = false;
    } else if (!retried.transientError) {
      // The module genuinely disappeared: stop retrying on every query.
      this.ftsTransient = false;
    }
  }

  close(): void {
    try {
      this.db?.close();
    } catch {
      // ignore
    }
    this.db = null;
  }

  private database(): DatabaseSync {
    if (!this.db) this.init();
    if (!this.db) throw new Error('kb store is not initialized');
    return this.db;
  }

  /**
   * SQL predicate that limits Vault notes to the active root while keeping
   * course notes and PDF excerpts (which are root-independent) searchable.
   * When the active Vault root is unknown (or probing root keys fails), this
   * strictly fails closed and hides all `vault_note` rows including legacy NULL rows.
   */
  private vaultScope(alias = ''): { sql: string; args: string[] } {
    const prefix = alias ? `${alias}.` : '';
    const rootKey = this.activeVaultRootKey;
    if (rootKey) {
      return {
        sql: ` AND (${prefix}kind <> 'vault_note' OR ${prefix}vault_root_key = ?)`,
        args: [rootKey]
      };
    }
    // Probe persisted root keys fail-closed: regardless of whether any root key
    // exists or probing throws, hide all vault_note rows when active root is unknown.
    try {
      void this.rootKeysExist();
    } catch {
      // Fail closed.
    }
    return { sql: ` AND ${prefix}kind <> 'vault_note'`, args: [] };
  }

  getStatus(embeddingConfig: EmbeddingConfigLike): KbStoreStatus {
    const db = this.database();
    this.ensureFtsHealthy();
    this.observeEmbeddingConfig(embeddingConfig);
    const scope = this.vaultScope();
    const rootClause = scope.sql;
    const rootArgs = scope.args;
    const rows = db
      .prepare(
        'SELECT kind, COUNT(*) AS chunks, COUNT(DISTINCT source_path) AS sources FROM kb_chunks GROUP BY kind'
      )
      .all() as Row[];
    const byKind = new Map<string, { chunks: number; sources: number }>();
    for (const row of rows) {
      byKind.set(String(row.kind), {
        chunks: Number(row.chunks) || 0,
        sources: Number(row.sources) || 0
      });
    }
    const endpointKey = normalizeBase(embeddingConfig.baseUrl);
    const configuredDimensions = normalizeDimensions(embeddingConfig.dimensions);
    const total = db.prepare('SELECT COUNT(*) AS n FROM kb_chunks').get() as Row | undefined;
    const dimensionClause =
      configuredDimensions === null
        ? ' AND embedding_dimensions IS NOT NULL'
        : ' AND embedding_dimensions = ?';
    const embedded = db
      .prepare(
        `SELECT COUNT(*) AS n FROM kb_chunks
         WHERE embedding_json IS NOT NULL AND embedding_model = ? AND embedding_endpoint = ?${dimensionClause}${rootClause}`
      )
      .get(
        embeddingConfig.model,
        endpointKey ?? '',
        ...(configuredDimensions === null ? [] : [configuredDimensions]),
        ...rootArgs
      ) as Row | undefined;
    const last = db.prepare('SELECT MAX(updated_at) AS at FROM kb_chunks').get() as Row | undefined;
    const dimensionRows = db
      .prepare(
        `SELECT DISTINCT embedding_dimensions AS dim FROM kb_chunks
         WHERE embedding_json IS NOT NULL AND embedding_model = ? AND embedding_endpoint = ?
           AND embedding_dimensions IS NOT NULL${rootClause}`
      )
      .all(embeddingConfig.model, endpointKey ?? '', ...rootArgs) as Row[];
    const currentDimensions = [
      ...new Set(
        dimensionRows.map((row) => Number(row.dim)).filter((dim) => Number.isFinite(dim) && dim > 0)
      )
    ];
    const dimensionMismatch =
      currentDimensions.length > 1 ||
      (configuredDimensions !== null &&
        currentDimensions.some((dim) => dim !== configuredDimensions));
    return {
      chunkCount: Number(total?.n) || 0,
      noteCount: byKind.get('vault_note')?.sources ?? 0,
      lessonNoteCount: byKind.get('lesson_note')?.sources ?? 0,
      transcriptCount: byKind.get('transcript')?.sources ?? 0,
      pdfExcerptCount: byKind.get('pdf_excerpt')?.sources ?? 0,
      embeddingConfigured: embeddingConfigured(embeddingConfig),
      embeddingModel: embeddingConfig.model,
      embeddedChunkCount: Number(embedded?.n) || 0,
      lastIndexedAt: typeof last?.at === 'string' && last.at ? last.at : null,
      embeddingDimensions:
        currentDimensions.length === 1 ? currentDimensions[0]! : (configuredDimensions ?? null),
      embeddingEndpointKey: endpointKey,
      dimensionMismatch,
      ftsEnabled: this.ftsAvailable,
      transcriptTimebaseVersion: KB_TRANSCRIPT_TIMEBASE_VERSION,
      transcriptTimebaseStale: this.transcriptTimebaseStale
    };
  }

  private collectCandidates(
    store: StudyStore,
    vaultRoot: string,
    db: DatabaseSync,
    vaultOnly: boolean,
    includeStaleTranscriptRepair: boolean
  ): CandidateCollection {
    const collection: CandidateCollection = {
      chunks: [],
      scannedKinds: new Set(),
      preservedSourcePaths: new Set(),
      preservedSourcePrefixes: [],
      warnings: []
    };
    const pushChunks = (
      kind: KbChunkKind,
      title: string,
      content: string,
      sourcePath: string,
      sourceKey: string,
      lessonKey: string | null,
      courseUrl: string | null,
      metadata: ChunkMetadata = {}
    ): void => {
      pushCandidateChunks(
        collection,
        kind,
        title,
        content,
        sourcePath,
        sourceKey,
        lessonKey,
        courseUrl,
        metadata
      );
    };

    const resolvedVault = path.resolve(vaultRoot);
    const notesDir = path.join(resolvedVault, 'notes');
    const vaultRootKey = vaultRootKeyOf(vaultRoot);
    if (!fs.existsSync(resolvedVault)) {
      collection.warnings.push(`Vault 目录不存在，已保留旧索引：${resolvedVault}`);
    } else {
      let notesRootReady = false;
      const walk = (dir: string): void => {
        let entries: fs.Dirent[];
        try {
          const rootStat = fs.lstatSync(resolvedVault);
          const notesStat = fs.lstatSync(notesDir);
          const realRoot = fs.realpathSync(resolvedVault);
          const realNotes = fs.realpathSync(notesDir);
          const stat = fs.lstatSync(dir);
          const real = fs.realpathSync(dir);
          if (
            rootStat.isSymbolicLink() ||
            !rootStat.isDirectory() ||
            notesStat.isSymbolicLink() ||
            !notesStat.isDirectory() ||
            realNotes !== path.join(realRoot, 'notes') ||
            stat.isSymbolicLink() ||
            !stat.isDirectory() ||
            (real !== realNotes && !real.startsWith(realNotes + path.sep))
          )
            throw new Error('Invalid managed notes scan root or directory');
          entries = fs.readdirSync(dir, { withFileTypes: true });
          if (dir === notesDir) notesRootReady = true;
        } catch (error) {
          const relative = path.relative(resolvedVault, dir).split(path.sep).join('/');
          if (dir === notesDir) {
            notesRootReady = false;
          } else if (relative) {
            collection.preservedSourcePrefixes.push(`${relative}/`);
          }
          collection.warnings.push(
            `Vault 目录读取失败，已保留旧索引：${dir}（${errorMessage(error)}）`
          );
          return;
        }
        for (const entry of entries) {
          const abs = path.join(dir, entry.name);
          if (entry.isSymbolicLink()) {
            const relPath = path.relative(resolvedVault, abs).split(path.sep).join('/');
            collection.preservedSourcePaths.add(relPath);
            collection.warnings.push(`Vault 存在符号链接，已跳过该路径：${abs}`);
            continue;
          }
          if (entry.isDirectory()) {
            if (entry.name.toLowerCase() === 'assets' || entry.name.startsWith('.')) continue;
            walk(abs);
            continue;
          }
          if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
          const relPath = path.relative(resolvedVault, abs).split(path.sep).join('/');
          let raw: string;
          try {
            raw = fs.readFileSync(abs, 'utf8');
          } catch (error) {
            collection.preservedSourcePaths.add(relPath);
            collection.warnings.push(
              `Vault 笔记读取失败，已保留旧索引与该路径记录：${relPath}（${errorMessage(error)}）`
            );
            continue;
          }
          const content = stripYamlFrontmatter(raw);
          if (!content.trim()) continue;
          pushChunks(
            'vault_note',
            vaultNoteTitle(raw, relPath),
            content,
            relPath,
            `${vaultRootKey}\u0000${relPath}`,
            null,
            null
          );
        }
      };
      walk(notesDir);
      if (notesRootReady) collection.scannedKinds.add('vault_note');
    }

    if (vaultOnly) {
      if (includeStaleTranscriptRepair) this.collectTranscriptCandidates(store, collection);
      return collection;
    }
    try {
      for (const note of store.listLessonNotes()) {
        if (!note.markdown.trim()) continue;
        pushChunks(
          'lesson_note',
          note.courseTitle || note.lessonKey,
          note.markdown,
          `lesson-note://${encodeURIComponent(note.lessonKey)}`,
          note.lessonKey,
          note.lessonKey,
          note.courseUrl
        );
      }
      collection.scannedKinds.add('lesson_note');
    } catch (error) {
      collection.warnings.push(`随堂笔记扫描失败，已保留旧索引：${errorMessage(error)}`);
    }

    this.collectTranscriptCandidates(store, collection);
    collectPdfExcerpts(db, collection);
    return collection;
  }

  /**
   * Indexes captured transcripts on the same lesson timeline as the material
   * page by reusing `entities/vpm/pack.ts`'s shared mapper. Raw segment times
   * are never emitted directly: window-relative, legacy absolute and mixed
   * legacy cards all resolve through `resolveTranscriptTimeFrame`.
   */
  private collectTranscriptCandidates(store: StudyStore, collection: CandidateCollection): void {
    try {
      const groups = new Map<
        string,
        { day: string; course: string; courseUrl: string; lines: string[] }
      >();
      for (const card of store.listAllWithMeta()) {
        if (!Array.isArray(card.transcript) || card.transcript.length === 0) continue;
        const frame: TranscriptTimeFrame = resolveTranscriptTimeFrame(card);
        const unanchored = !frame.absolute && frame.audioWindowStart === null;
        const courseUrl = canonicalizeLessonUrl(card.courseUrl);
        const key = `${card.day}\u0000${courseUrl || card.course}`;
        const group = groups.get(key) ?? {
          day: card.day,
          course: card.course || courseUrl || '课程',
          courseUrl,
          lines: []
        };
        for (const segment of card.transcript) {
          if (!segment || typeof segment.text !== 'string') continue;
          const text = segment.text.trim();
          if (!text) continue;
          if (!isFiniteSegmentTime(segment.time)) {
            group.lines.push(`${TRANSCRIPT_UNKNOWN_TIME_MARKER} ${text}`);
            continue;
          }
          const mapped = round3(transcriptSegmentStartSeconds(frame, segment.time));
          const estimated = frame.timebaseEstimated || segment.timeEstimated === true;
          group.lines.push(formatIndexedTranscriptLine(text, mapped, { estimated, unanchored }));
        }
        if (group.lines.length > 0) groups.set(key, group);
      }
      for (const [key, group] of groups) {
        pushCandidateChunks(
          collection,
          'transcript',
          `${group.course} · ${group.day}`,
          `# ${group.course}（${group.day}）\n${group.lines.join('\n')}`,
          `transcript://${encodeURIComponent(key)}`,
          key,
          group.courseUrl || null,
          group.courseUrl || null
        );
      }
      collection.scannedKinds.add('transcript');
    } catch (error) {
      collection.warnings.push(`转写扫描失败，已保留旧索引：${errorMessage(error)}`);
    }
  }

  async reindex(input: {
    store: StudyStore;
    vaultRoot: string;
    embeddingConfig: EmbeddingConfigLike;
    /** Refresh Vault Markdown in the local keyword index after a note changes. */
    vaultOnly?: boolean;
    signal?: AbortSignal;
  }): Promise<KbReindexResult> {
    const requestedRootKey = vaultRootKeyOf(input.vaultRoot);
    if (this.activeVaultRootKey !== null && this.activeVaultRootKey !== requestedRootKey) {
      this.cancelEmbedding();
      this.activeVaultRootKey = requestedRootKey;
    }
    const configKey = this.observeEmbeddingConfig(input.embeddingConfig);
    const db = this.database();
    const vaultOnly = input.vaultOnly === true;
    const repairStaleTranscripts = vaultOnly && this.transcriptTimebaseStale;
    const collection = this.collectCandidates(
      input.store,
      input.vaultRoot,
      db,
      vaultOnly,
      repairStaleTranscripts
    );
    const contentKey = sha256(
      JSON.stringify(
        collection.chunks.map((chunk) => [
          chunk.id,
          chunk.kind,
          chunk.title,
          chunk.sourcePath,
          chunk.lessonKey,
          chunk.courseUrl,
          chunk.contentHash
        ])
      )
    );
    const runKey = sha256(JSON.stringify([requestedRootKey, vaultOnly, configKey, contentKey]));
    const existingRun = this.reindexRuns.find(
      (run) => run.key === runKey && !run.controller.signal.aborted
    );
    if (existingRun) return existingRun.promise;
    let superseded = false;
    for (const run of this.reindexRuns) {
      if (
        !run.controller.signal.aborted &&
        run.rootKey === requestedRootKey &&
        run.vaultOnly === vaultOnly
      ) {
        run.controller.abort();
        superseded = true;
      }
    }
    if (superseded) this.cancelEmbedding();
    if (input.signal?.aborted) {
      return {
        ok: false,
        status: this.getStatus(input.embeddingConfig),
        embeddedNew: 0,
        error: '知识库重建已取消'
      };
    }
    const controller = new AbortController();
    const onInputAbort = (): void => controller.abort();
    input.signal?.addEventListener('abort', onInputAbort, { once: true });
    const execution = this.runReindex(
      input,
      collection,
      requestedRootKey,
      configKey,
      controller
    ).finally(() => {
      input.signal?.removeEventListener('abort', onInputAbort);
      const index = this.reindexRuns.findIndex((run) => run.controller === controller);
      if (index >= 0) this.reindexRuns.splice(index, 1);
    });
    const tracked: ReindexRunState = {
      key: runKey,
      promise: execution,
      controller,
      rootKey: requestedRootKey,
      vaultOnly
    };
    this.reindexRuns.push(tracked);
    return execution;
  }

  private async runReindex(
    input: {
      store: StudyStore;
      vaultRoot: string;
      embeddingConfig: EmbeddingConfigLike;
      vaultOnly?: boolean;
      signal?: AbortSignal;
    },
    collection: CandidateCollection,
    requestedRootKey: string,
    configKey: string | null,
    controller: AbortController
  ): Promise<KbReindexResult> {
    const embeddingConfigKeyAtStart = configKey;
    this.embeddingAbort = controller;
    const signal = controller.signal;
    const db = this.database();
    const generation = ++this.generation;
    const vaultOnly = input.vaultOnly === true;
    const candidates = collection.chunks;
    const candidateById = new Map(candidates.map((chunk) => [chunk.id, chunk]));
    const repairStaleTranscripts = vaultOnly && this.transcriptTimebaseStale;
    const includeAllKinds = !vaultOnly || repairStaleTranscripts;
    const existingRows = db
      .prepare(
        `SELECT id, kind, title, source_path, lesson_key, course_url, content_hash,
                embedding_json, embedding_model, embedding_dimensions, embedding_endpoint,
                doc_id, page, anchor_seconds, timebase_version, vault_root_key
         FROM kb_chunks${includeAllKinds ? '' : " WHERE kind = 'vault_note'"}`
      )
      .all() as Row[];
    const existing = new Map<string, Row>();
    for (const row of existingRows) existing.set(String(row.id), row);
    const shouldEmbed = !vaultOnly && embeddingConfigured(input.embeddingConfig);
    const embeddingModel = input.embeddingConfig.model;
    const embeddingEndpoint = normalizeBase(input.embeddingConfig.baseUrl) ?? '';
    const configuredDimensions = normalizeDimensions(input.embeddingConfig.dimensions);
    const now = new Date().toISOString();
    const embedQueue: EmbedQueueItem[] = [];
    const reusableByHash = new Map<string, VectorReuseCandidate[]>();
    for (const row of existingRows) {
      const vector = parseStoredVector(row.embedding_json);
      if (!vector) continue;
      const endpoint = nullableString(row.embedding_endpoint);
      const model = nullableString(row.embedding_model);
      const dimensions = nullableNumber(row.embedding_dimensions);
      if (!endpoint || !model || dimensions === null) continue;
      const key = String(row.content_hash ?? '');
      if (!key) continue;
      const list = reusableByHash.get(key) ?? [];
      list.push({ vector, endpoint, model, dimensions });
      reusableByHash.set(key, list);
    }
    const reusableVectorFor = (contentHash: string): VectorReuseCandidate | undefined =>
      reusableByHash
        .get(contentHash)
        ?.find(
          (candidate) =>
            candidate.endpoint === embeddingEndpoint &&
            candidate.model === embeddingModel &&
            (configuredDimensions === null || candidate.dimensions === configuredDimensions)
        );
    const keepIds = new Set(candidates.map((chunk) => chunk.id));
    const staleIds = existingRows
      .filter((row) => {
        const id = String(row.id);
        if (keepIds.has(id)) return false;
        // Only sources scanned without read errors may drop missing chunks (D05).
        const sourcePath = nullableString(row.source_path) ?? '';
        const storedRoot = nullableString(row.vault_root_key);
        if (
          String(row.kind) === 'vault_note' &&
          storedRoot !== null &&
          storedRoot !== requestedRootKey
        ) {
          return collection.scannedKinds.has('vault_note');
        }
        const preserved =
          String(row.kind) === 'vault_note' &&
          (collection.preservedSourcePaths.has(sourcePath) ||
            collection.preservedSourcePrefixes.some((prefix) => sourcePath.startsWith(prefix)));
        if (preserved) return false;
        const rootScopedMatch =
          String(row.kind) !== 'vault_note' ||
          storedRoot === null ||
          storedRoot === requestedRootKey;
        return rootScopedMatch && collection.scannedKinds.has(String(row.kind) as KbChunkKind);
      })
      .map((row) => String(row.id));
    const upsert = db.prepare(
      `INSERT INTO kb_chunks
         (id, kind, title, content, source_path, lesson_key, course_url, content_hash,
          doc_id, page, anchor_seconds, timebase_version,
          embedding_json, embedding_model, embedding_dimensions, embedding_endpoint, vault_root_key,
          index_generation, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         kind = excluded.kind,
         title = excluded.title,
         content = excluded.content,
         source_path = excluded.source_path,
         lesson_key = excluded.lesson_key,
         course_url = excluded.course_url,
         content_hash = excluded.content_hash,
         doc_id = excluded.doc_id,
         page = excluded.page,
         anchor_seconds = excluded.anchor_seconds,
         timebase_version = excluded.timebase_version,
         vault_root_key = excluded.vault_root_key,
         embedding_json = NULL,
         embedding_model = NULL,
         embedding_dimensions = NULL,
         embedding_endpoint = NULL,
         index_generation = excluded.index_generation,
         updated_at = excluded.updated_at`
    );
    const updateMetadata = db.prepare(
      `UPDATE kb_chunks
         SET kind = ?, title = ?, source_path = ?, lesson_key = ?, course_url = ?,
             doc_id = ?, page = ?, anchor_seconds = ?, timebase_version = ?, vault_root_key = ?,
             index_generation = MAX(index_generation, ?), updated_at = ?
       WHERE id = ? AND content_hash = ?`
    );
    const updateGeneration = db.prepare(
      'UPDATE kb_chunks SET index_generation = MAX(index_generation, ?) WHERE id = ? AND content_hash = ?'
    );
    const updateReusedVector = db.prepare(
      `UPDATE kb_chunks
         SET embedding_json = ?, embedding_model = ?, embedding_dimensions = ?,
             embedding_endpoint = ?, updated_at = ?
       WHERE id = ? AND content_hash = ?`
    );
    const chunkTimebaseVersion = (kind: KbChunkKind): number =>
      kind === 'transcript' ? KB_TRANSCRIPT_TIMEBASE_VERSION : 0;
    const changedIds: string[] = [];

    const applyChunkTransaction = (withFts: boolean): void => {
      changedIds.length = 0;
      embedQueue.length = 0;
      const fts = withFts ? new KbFtsWriter(db) : null;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const chunk of candidates) {
          const current = existing.get(chunk.id);
          const unchanged = current && String(current.content_hash) === chunk.contentHash;
          if (unchanged) {
            const currentTimebaseVersion = Math.max(0, Number(current.timebase_version) || 0);
            const nextTimebaseVersion = chunkTimebaseVersion(chunk.kind);
            const metadataChanged =
              String(current.kind ?? '') !== chunk.kind ||
              String(current.title ?? '') !== chunk.title ||
              String(current.source_path ?? '') !== chunk.sourcePath ||
              nullableString(current.lesson_key) !== chunk.lessonKey ||
              nullableString(current.course_url) !== chunk.courseUrl ||
              nullableString(current.doc_id) !== chunk.docId ||
              nullableNumber(current.page) !== chunk.page ||
              nullableNumber(current.anchor_seconds) !== chunk.anchorSeconds ||
              currentTimebaseVersion !== nextTimebaseVersion ||
              nullableString(current.vault_root_key) !==
                (chunk.kind === 'vault_note' ? requestedRootKey : null);
            if (metadataChanged) {
              updateMetadata.run(
                chunk.kind,
                chunk.title,
                chunk.sourcePath,
                chunk.lessonKey,
                chunk.courseUrl,
                chunk.docId,
                chunk.page,
                chunk.anchorSeconds,
                nextTimebaseVersion,
                chunk.kind === 'vault_note' ? requestedRootKey : null,
                generation,
                now,
                chunk.id,
                chunk.contentHash
              );
            } else if (!vaultOnly) {
              updateGeneration.run(generation, chunk.id, chunk.contentHash);
            }
            const hasUsableEmbedding =
              Boolean(current.embedding_json) &&
              String(current.embedding_model ?? '') === embeddingModel &&
              String(current.embedding_endpoint ?? '') === embeddingEndpoint &&
              (configuredDimensions === null ||
                Number(current.embedding_dimensions) === configuredDimensions);
            const reusable = reusableVectorFor(chunk.contentHash);
            if (!hasUsableEmbedding && reusable) {
              updateReusedVector.run(
                JSON.stringify(reusable!.vector),
                embeddingModel,
                reusable!.dimensions,
                embeddingEndpoint,
                now,
                chunk.id,
                chunk.contentHash
              );
            } else if (shouldEmbed && !hasUsableEmbedding) {
              embedQueue.push({
                chunk,
                expectedContentHash: chunk.contentHash,
                expectedModel: String(current.embedding_model ?? ''),
                expectedEndpoint: String(current.embedding_endpoint ?? ''),
                expectedGeneration: generation
              });
            }
            continue;
          }
          upsert.run(
            chunk.id,
            chunk.kind,
            chunk.title,
            chunk.content,
            chunk.sourcePath,
            chunk.lessonKey,
            chunk.courseUrl,
            chunk.contentHash,
            chunk.docId,
            chunk.page,
            chunk.anchorSeconds,
            chunkTimebaseVersion(chunk.kind),
            chunk.kind === 'vault_note' ? requestedRootKey : null,
            generation,
            now
          );
          changedIds.push(chunk.id);
          const reusable = reusableVectorFor(chunk.contentHash);
          if (reusable) {
            updateReusedVector.run(
              JSON.stringify(reusable!.vector),
              embeddingModel,
              reusable!.dimensions,
              embeddingEndpoint,
              now,
              chunk.id,
              chunk.contentHash
            );
          } else if (shouldEmbed) {
            embedQueue.push({
              chunk,
              expectedContentHash: chunk.contentHash,
              expectedModel: '',
              expectedEndpoint: '',
              expectedGeneration: generation
            });
          }
        }
        if (staleIds.length > 0) {
          // P0: never spread ~100k ids into one statement — that overflows the
          // JS argument stack (Maximum call stack size exceeded) and also
          // exceeds SQLite's bound-parameter limit. Delete in bounded batches.
          for (let offset = 0; offset < staleIds.length; offset += STALE_DELETE_BATCH) {
            const batch = staleIds.slice(offset, offset + STALE_DELETE_BATCH);
            const placeholders = batch.map(() => '?').join(',');
            if (fts) {
              const staleRows = db
                .prepare(`SELECT rowid AS row_id FROM kb_chunks WHERE id IN (${placeholders})`)
                .all(...batch) as Row[];
              for (const row of staleRows) {
                const rowId = nullableNumber(row.row_id);
                if (rowId !== null) fts.remove(rowId);
              }
            }
            db.prepare(`DELETE FROM kb_chunks WHERE id IN (${placeholders})`).run(...batch);
          }
        }
        if (fts && changedIds.length > 0) {
          const selectRowId = db.prepare('SELECT rowid AS row_id FROM kb_chunks WHERE id = ?');
          for (const id of changedIds) {
            const row = selectRowId.get(id) as Row | undefined;
            const chunk = candidateById.get(id);
            const rowId = nullableNumber(row?.row_id);
            if (rowId === null || !chunk) continue;
            fts.replace(rowId, chunk.id, chunk.contentHash, chunk.content);
          }
        }
        db.exec('COMMIT');
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore rollback failure
        }
        throw error;
      }
    };

    const warnings = [...collection.warnings];
    this.ensureFtsHealthy();
    if (!this.ftsAvailable) {
      applyChunkTransaction(false);
    } else {
      try {
        applyChunkTransaction(true);
        this.ftsTransient = false;
      } catch (error) {
        // The transaction rolled back both tables; retry without FTS so indexing
        // never fails because of the optional FTS5 acceleration layer.
        const transient = isTransientFtsLockError(error);
        if (transient) {
          // A temporary SQLITE_BUSY/LOCKED must never permanently disable FTS.
          // Keep the capability and remember that a rebuild may be pending.
          this.ftsTransient = true;
          const repair = rebuildKbFtsIndexDetailed(db);
          if (repair.ok) {
            this.ftsAvailable = true;
            this.ftsTransient = false;
          } else if (!repair.transientError) {
            this.ftsAvailable = false;
            this.ftsTransient = false;
          }
          warnings.push(
            `FTS5 索引本次因数据库繁忙（临时锁）回退关键词扫描，将在稍后自动重建：${errorMessage(
              error
            )}`
          );
        } else {
          this.ftsAvailable = false;
          this.ftsTransient = false;
          warnings.push(`FTS5 索引同步失败，已回退关键词扫描：${errorMessage(error)}`);
        }
        // If the lock is still held this throws before writing anything, so
        // the FTS capability stays as it was (transient) instead of flipping
        // to a permanent false.
        applyChunkTransaction(false);
        if (this.ftsAvailable) {
          // Content committed without FTS tokens: rebuild before trusting FTS.
          const repair = rebuildKbFtsIndexDetailed(db);
          if (repair.ok) {
            this.ftsTransient = false;
          } else if (repair.transientError) {
            this.ftsAvailable = false;
            this.ftsTransient = true;
          } else {
            this.ftsAvailable = false;
            this.ftsTransient = false;
          }
        }
      }
    }

    // A full reindex (or the targeted repair triggered by a vault-only refresh)
    // has reconciled every transcript chunk; clear the legacy marker and stamp
    // the meta version once no old rows remain.
    if (collection.scannedKinds.has('transcript')) {
      this.refreshTranscriptTimebaseState(db);
    }

    let embeddedNew = 0;
    let embedStatus: 'none' | 'complete' | 'partial' | 'retryable' | 'failed' = 'none';
    if (!signal.aborted && shouldEmbed) {
      const staleVectorIds = db
        .prepare(
          `SELECT id FROM kb_chunks
           WHERE embedding_json IS NOT NULL AND embedding_endpoint <> ?
             ${requestedRootKey ? "AND (kind <> 'vault_note' OR vault_root_key = ?)" : "AND kind <> 'vault_note'"}`
        )
        .all(embeddingEndpoint, ...(requestedRootKey ? [requestedRootKey] : [])) as Row[];
      if (staleVectorIds.length > 0) {
        const clear = db.prepare(
          'UPDATE kb_chunks SET embedding_json = NULL, embedding_dimensions = NULL WHERE id = ?'
        );
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const row of staleVectorIds) clear.run(String(row.id));
          db.exec('COMMIT');
        } catch {
          try {
            db.exec('ROLLBACK');
          } catch {
            // ignore rollback failure
          }
        }
      }
    }
    const dimensionMismatchMetaKey = configKey ? `embedding_dimension_mismatch:${configKey}` : null;
    const recordedDimensionMismatch =
      shouldEmbed && configuredDimensions !== null && dimensionMismatchMetaKey
        ? nullableString(
            (
              db
                .prepare('SELECT value FROM kb_meta WHERE key = ?')
                .get(dimensionMismatchMetaKey) as Row | undefined
            )?.value
          )
        : null;
    if (recordedDimensionMismatch) {
      warnings.push(
        `Embedding 维度不符：配置 ${configuredDimensions}，服务端实际 ${recordedDimensionMismatch}；请改用实际维度后重建，未继续发送付费请求`
      );
      embedStatus = 'failed';
      embedQueue.length = 0;
    }
    if (shouldEmbed && embedQueue.length > 0) {
      embedStatus = 'complete';
      let unsubscribeSettings: (() => void) | null = null;
      if (embeddingConfigKeyAtStart) {
        unsubscribeSettings = subscribeSettingsSaved((saved) => {
          const nextKey = this.configuredEmbeddingKey(saved.embedding);
          if (nextKey !== this.embeddingConfigKey) {
            this.cancelEmbedding();
            this.embeddingConfigKey = nextKey;
          }
        });
      }
      try {
        const update = db.prepare(
          `UPDATE kb_chunks
             SET embedding_json = ?, embedding_model = ?, embedding_dimensions = ?,
                 embedding_endpoint = ?, updated_at = ?
           WHERE id = ? AND content_hash = ? AND index_generation = ?
             AND COALESCE(embedding_model, '') = ? AND COALESCE(embedding_endpoint, '') = ?`
        );
        const currentRow = db.prepare(
          `SELECT content_hash, index_generation, embedding_json, embedding_model,
                  embedding_dimensions, embedding_endpoint
           FROM kb_chunks WHERE id = ?`
        );
        for (let offset = 0; offset < embedQueue.length; offset += EMBEDDING_BATCH_SIZE) {
          if (signal.aborted) {
            warnings.push('Embedding 重建已取消：已发出的请求无法撤回，后续批次已停止');
            embedStatus = 'retryable';
            break;
          }
          if (this.embeddingConfigKey !== embeddingConfigKeyAtStart) {
            warnings.push('Embedding 配置已变化，旧批次已停止');
            embedStatus = 'retryable';
            break;
          }
          const batch = embedQueue.slice(offset, offset + EMBEDDING_BATCH_SIZE).filter((item) => {
            const row = currentRow.get(item.chunk.id) as Row | undefined;
            if (!row) return false;
            if (String(row.content_hash ?? '') !== item.expectedContentHash) return false;
            if (Number(row.index_generation) !== item.expectedGeneration) return false;
            if (this.embeddingConfigKey !== embeddingConfigKeyAtStart) return false;
            const completed =
              Boolean(row.embedding_json) &&
              String(row.embedding_model ?? '') === embeddingModel &&
              String(row.embedding_endpoint ?? '') === embeddingEndpoint &&
              (configuredDimensions === null ||
                Number(row.embedding_dimensions) === configuredDimensions);
            return !completed;
          });
          if (this.embeddingConfigKey !== embeddingConfigKeyAtStart) {
            warnings.push('Embedding 配置已变化，旧批次已停止');
            embedStatus = 'retryable';
            break;
          }
          if (batch.length === 0) continue;
          const currentConfig = this.embeddingConfigKey;
          if (
            !currentConfig ||
            !embeddingConfigured(input.embeddingConfig) ||
            !isSafeOpenAiBaseUrl(input.embeddingConfig.baseUrl)
          ) {
            warnings.push('Embedding 已停用或端点配置不安全，未再发送后续批次');
            embedStatus = 'retryable';
            break;
          }
          const safeBatchInputs = batch.map((item) =>
            sanitizeUrlCredentialsInText(item.chunk.content)
          );
          const requestKey = `${currentConfig}:${sha256(JSON.stringify(safeBatchInputs))}`;
          let paid = this.inFlightPaid.get(requestKey);
          if (!paid) {
            const controller = new AbortController();
            const promise = requestEmbeddings(
              input.embeddingConfig,
              safeBatchInputs,
              controller.signal,
              !this.dimensionsUnsupported.has(currentConfig),
              () =>
                !controller.signal.aborted &&
                this.embeddingConfigKey === currentConfig &&
                embeddingConfigured(input.embeddingConfig)
            );
            paid = { key: requestKey, promise, controller };
            this.inFlightPaid.set(requestKey, paid);
            void promise
              .catch(() => undefined)
              .finally(() => {
                if (this.inFlightPaid.get(requestKey) === paid)
                  this.inFlightPaid.delete(requestKey);
              });
          }
          const embeddingResponse = await paid.promise;
          const { vectors } = embeddingResponse;
          if (embeddingResponse.dimensionsRejected) {
            this.dimensionsUnsupported.add(currentConfig);
          }
          const firstVector = vectors[0];
          if (!firstVector || firstVector.length === 0) {
            throw new Error('Embedding API 返回空向量');
          }
          const expectedDimensions = normalizeDimensions(input.embeddingConfig.dimensions);
          if (expectedDimensions !== null && firstVector.length !== expectedDimensions) {
            const reason = `维度不符：配置 ${expectedDimensions}，服务端实际 ${firstVector.length}；已停止后续批次，请改用实际维度后重建`;
            warnings.push(`Embedding ${reason}`);
            if (dimensionMismatchMetaKey) {
              db.prepare(
                `INSERT INTO kb_meta (key, value) VALUES (?, ?)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value`
              ).run(dimensionMismatchMetaKey, String(firstVector.length));
            }
          }
          const stamp = new Date().toISOString();
          for (let index = 0; index < batch.length; index += 1) {
            const item = batch[index]!;
            const vector = vectors[index]!;
            const result = update.run(
              JSON.stringify(vector),
              embeddingModel,
              vector.length,
              embeddingEndpoint,
              stamp,
              item.chunk.id,
              item.expectedContentHash,
              item.expectedGeneration,
              item.expectedModel,
              item.expectedEndpoint
            );
            if (Number(result.changes) > 0) {
              embeddedNew += 1;
            }
          }
          if (expectedDimensions !== null && firstVector.length !== expectedDimensions) {
            embedStatus = 'failed';
            break;
          }
        }
      } catch (error) {
        const message = sanitizeUrlCredentialsInText(errorMessage(error));
        const retryable = /HTTP 429|HTTP 5\d\d|超时|timeout|冷却|稍后|已取消|取消/i.test(message);
        embedStatus = retryable ? 'retryable' : 'failed';
        warnings.push(
          retryable
            ? `Embedding 索引失败（关键词索引已保留，请稍后重试）：${message}`
            : `Embedding 索引失败（关键词索引已保留）：${message}`
        );
      } finally {
        unsubscribeSettings?.();
      }
    }
    if (this.embeddingAbort === controller) this.embeddingAbort = null;
    if (this.activeVaultRootKey === null) this.activeVaultRootKey = requestedRootKey;
    const embeddingFailed =
      shouldEmbed && (embedStatus === 'failed' || embedStatus === 'retryable');
    return {
      ok: !embeddingFailed,
      status: this.getStatus(input.embeddingConfig),
      embeddedNew,
      ...(warnings.length > 0 ? { warning: warnings.join('；') } : {}),
      ...(embeddingFailed ? { error: warnings[warnings.length - 1] ?? 'Embedding 重建失败' } : {})
    };
  }

  private rowToHit(row: Row, query: string, score: number, mode: KbSearchHit['mode']): KbSearchHit {
    const content = sanitizeUrlCredentialsInText(String(row.content ?? ''));
    const kind = String(row.kind ?? '') as KbSearchHit['kind'];
    const storedAnchor = nullableNumber(row.anchor_seconds);
    return {
      id: String(row.id),
      kind,
      title: sanitizeUrlCredentialsInText(String(row.title ?? '')),
      snippet: extractMatchSnippet(content, query, MAX_SNIPPET),
      score,
      sourcePath: sanitizeKbSourcePath(String(row.source_path ?? '')),
      lessonKey: opaqueKbLessonKey(nullableString(row.lesson_key)),
      courseUrl: sanitizeOutwardUrl(nullableString(row.course_url)),
      docId: nullableString(row.doc_id),
      page: nullableNumber(row.page),
      anchorSeconds:
        storedAnchor ?? (kind === 'transcript' ? transcriptAnchorSeconds(content, query) : null),
      matchedTerms: matchQueryTerms(content, query),
      mode
    };
  }

  private keywordSearch(db: DatabaseSync, query: string, limit: number): KbSearchHit[] {
    this.ensureFtsHealthy();
    const scope = this.vaultScope('c');
    const rootScopeSql = scope.sql;
    const rootScopeArgs = scope.args;
    if (this.ftsAvailable) {
      const plan = buildKbFtsQuery(query);
      let outcome:
        | { status: 'ok'; rows: Array<Row & { fts_rank: number }> }
        | { status: 'unsupported' }
        | { status: 'error'; error: string };
      if (!plan) {
        outcome = { status: 'unsupported' };
      } else {
        try {
          const ftsRows = db
            .prepare(
              `SELECT c.id, c.kind, c.title, c.source_path, c.lesson_key, c.course_url,
                      c.content, c.doc_id, c.page, c.anchor_seconds,
                      bm25(${KB_CHUNKS_FTS_TABLE}) AS fts_rank
               FROM ${KB_CHUNKS_FTS_TABLE}
               JOIN kb_chunks c ON c.rowid = ${KB_CHUNKS_FTS_TABLE}.rowid
               WHERE ${KB_CHUNKS_FTS_TABLE} MATCH ?${rootScopeSql}
               ORDER BY fts_rank ASC, c.id ASC
               LIMIT ?`
            )
            .all(plan.match, ...rootScopeArgs, Math.max(1, Math.floor(limit))) as Array<
            Row & { fts_rank: number }
          >;
          outcome = { status: 'ok', rows: ftsRows };
        } catch (error) {
          outcome = { status: 'error', error: errorMessage(error) };
        }
      }
      if (outcome.status === 'ok') {
        let maxScore = 0;
        const scored = outcome.rows.map((row) => {
          const score = normalizeBm25Score(row.fts_rank);
          if (score > maxScore) maxScore = score;
          return { row, score };
        });
        return scored.map(({ row, score }) =>
          this.rowToHit(row, query, maxScore > 0 ? score / maxScore : 1, 'keyword')
        );
      }
      if (outcome.status === 'error') {
        if (isTransientFtsLockError(outcome.error)) {
          // Locked readers keep FTS enabled; the keyword scorer still answers
          // this query and the next search retries the index.
          this.ftsTransient = true;
        } else {
          this.ftsAvailable = false;
        }
      }
    }
    const rows = db
      .prepare(
        `SELECT id, kind, title, source_path, lesson_key, course_url, content,
                doc_id, page, anchor_seconds
         FROM kb_chunks c
         WHERE 1 = 1${rootScopeSql}`
      )
      .all(...rootScopeArgs) as Row[];
    const scoredRows: Array<{ row: Row; score: number }> = [];
    for (const row of rows) {
      const content = String(row.content ?? '');
      const score = keywordScore(content, query);
      if (score <= 0) continue;
      scoredRows.push({ row, score });
    }
    scoredRows.sort(
      (a, b) => b.score - a.score || String(a.row.id).localeCompare(String(b.row.id))
    );
    return scoredRows
      .slice(0, limit)
      .map(({ row, score }) => this.rowToHit(row, query, score, 'keyword'));
  }

  async search(
    query: string,
    limit: number,
    embeddingConfig: EmbeddingConfigLike
  ): Promise<KbSearchResult> {
    const db = this.database();
    this.observeEmbeddingConfig(embeddingConfig);
    const trimmed = (query ?? '').trim();
    const safeLimit = Math.max(1, Math.min(50, Math.round(Number(limit) || 8)));
    if (!trimmed) return { ok: false, mode: 'keyword', hits: [], error: '查询内容不能为空' };

    let vectorHits: KbSearchHit[] | null = null;
    let vectorError: string | null = null;
    let vectorRequestFailed = false;
    const rootKeyAtStart = this.activeVaultRootKey;
    const configKeyAtStart = this.embeddingConfigKey;
    const vectorScope = this.vaultScope();
    const vectorRootClause = vectorScope.sql;
    const vectorRootArgs = vectorScope.args;
    if (embeddingConfigured(embeddingConfig)) {
      const searchAbort = new AbortController();
      this.searchEmbeddingAborts.add(searchAbort);
      const unsubscribeSettings = subscribeSettingsSaved((saved) => {
        const nextKey = this.configuredEmbeddingKey(saved.embedding);
        if (nextKey !== this.embeddingConfigKey) {
          this.cancelEmbedding();
          this.embeddingConfigKey = nextKey;
        }
      });
      try {
        const endpoint = normalizeBase(embeddingConfig.baseUrl) ?? '';
        const dimensions = normalizeDimensions(embeddingConfig.dimensions);
        const usableDimensionClause =
          dimensions === null
            ? ' AND embedding_dimensions IS NOT NULL'
            : ' AND embedding_dimensions = ?';
        const usable = db
          .prepare(
            `SELECT COUNT(*) AS n FROM kb_chunks
             WHERE embedding_json IS NOT NULL AND embedding_model = ? AND embedding_endpoint = ?
               ${usableDimensionClause}${vectorRootClause}`
          )
          .get(
            embeddingConfig.model,
            endpoint,
            ...(dimensions === null ? [] : [dimensions]),
            ...vectorRootArgs
          ) as Row | undefined;
        const usableCount = Number(usable?.n) || 0;
        if (usableCount === 0) {
          vectorError =
            '当前模型、端点与维度下没有可用向量；已直接使用本地关键词检索，请先重建向量';
        } else {
          const configKey = this.embeddingConfigKey;
          const canContinue = (): boolean =>
            !searchAbort.signal.aborted &&
            this.embeddingConfigKey === configKeyAtStart &&
            this.activeVaultRootKey === rootKeyAtStart &&
            embeddingConfigured(embeddingConfig);
          const embeddingResponse = await requestEmbeddings(
            embeddingConfig,
            [trimmed],
            searchAbort.signal,
            !configKey || !this.dimensionsUnsupported.has(configKey),
            canContinue
          );
          if (
            searchAbort.signal.aborted ||
            this.embeddingConfigKey !== configKeyAtStart ||
            !embeddingConfigured(embeddingConfig)
          ) {
            vectorError = 'Embedding 已停用或配置已变化，已改用本地关键词检索';
            vectorRequestFailed = true;
            vectorHits = null;
          } else if (this.activeVaultRootKey !== rootKeyAtStart) {
            vectorError = '知识库 Vault 已切换，已放弃旧根向量结果并按当前根检索';
            vectorRequestFailed = true;
            vectorHits = null;
          } else {
            if (embeddingResponse.dimensionsRejected && configKey) {
              this.dimensionsUnsupported.add(configKey);
            }
            const [queryVector] = embeddingResponse.vectors;
            if (queryVector && queryVector.length > 0) {
              if (dimensions !== null && queryVector.length !== dimensions) {
                throw new Error(
                  `Embedding 维度不符：配置 ${dimensions}，服务端实际 ${queryVector.length}；已改用本地关键词检索`
                );
              }
              const currentScope = this.vaultScope();
              const selected: Array<{ row: Row; score: number }> = [];
              const candidateRows = db
                .prepare(
                  `SELECT id, kind, title, source_path, lesson_key, course_url, content,
                        doc_id, page, anchor_seconds, embedding_json
                 FROM kb_chunks
                 WHERE embedding_json IS NOT NULL
                   AND embedding_model = ?
                   AND embedding_endpoint = ?
                   AND embedding_dimensions = ?${currentScope.sql}`
                )
                .all(
                  embeddingConfig.model,
                  endpoint,
                  queryVector.length,
                  ...currentScope.args
                ) as Row[];
              for (const row of candidateRows) {
                const vector = parseStoredVector(row.embedding_json);
                if (!vector || vector.length !== queryVector.length) continue;
                const score = cosineSimilarity(queryVector, vector);
                if (score === null) continue;
                selected.push({ row, score });
              }
              selected.sort(
                (a, b) => b.score - a.score || String(a.row.id).localeCompare(String(b.row.id))
              );
              if (selected.length > 0) {
                vectorHits = selected
                  .slice(0, Math.max(safeLimit * 4, 20))
                  .map(({ row, score }) =>
                    this.rowToHit(row, trimmed, Math.round(score * 10000) / 10000, 'embedding')
                  );
              }
            }
          }
        }
      } catch (error) {
        // Vector search failed; FTS5/keyword recall below still keeps search usable offline.
        vectorError = sanitizeUrlCredentialsInText(errorMessage(error));
        vectorRequestFailed = true;
        vectorHits = null;
      } finally {
        unsubscribeSettings();
        this.searchEmbeddingAborts.delete(searchAbort);
      }
    }

    const keywordHits = this.keywordSearch(
      db,
      trimmed,
      Math.max(FTS_CANDIDATE_LIMIT, safeLimit * 10)
    );
    if (!vectorHits) {
      return {
        ok: !vectorRequestFailed,
        mode: 'keyword',
        hits: keywordHits.slice(0, safeLimit),
        ...(vectorError ? { error: vectorError } : {})
      };
    }

    // Hybrid recall: merge vector + FTS5/keyword hits, dedupe by sourcePath + id.
    const maxKeyword = keywordHits[0]?.score ?? 0;
    const merged = new Map<
      string,
      { hit: KbSearchHit; vectorNorm: number | null; keywordNorm: number | null }
    >();
    for (const hit of keywordHits) {
      const key = `${hit.sourcePath}\u0000${hit.id}`;
      merged.set(key, {
        hit,
        vectorNorm: null,
        keywordNorm: maxKeyword > 0 ? Math.min(1, hit.score / maxKeyword) : 1
      });
    }
    for (const hit of vectorHits) {
      const key = `${hit.sourcePath}\u0000${hit.id}`;
      const vectorNorm = Math.max(0, Math.min(1, hit.score));
      const existing = merged.get(key);
      if (existing) {
        existing.vectorNorm = vectorNorm;
        const keywordMatched = (existing.hit.matchedTerms ?? []).length > 0;
        existing.hit = {
          ...hit,
          snippet: keywordMatched ? existing.hit.snippet : hit.snippet,
          matchedTerms: keywordMatched ? existing.hit.matchedTerms : hit.matchedTerms
        };
      } else {
        merged.set(key, { hit, vectorNorm, keywordNorm: null });
      }
    }
    const hybrid: KbSearchHit[] = [];
    for (const entry of merged.values()) {
      const vectorPart = (entry.vectorNorm ?? 0) * 0.45;
      const keywordPart = (entry.keywordNorm ?? 0) * 0.45;
      const bothBonus = entry.vectorNorm !== null && entry.keywordNorm !== null ? 0.1 : 0;
      const score = Math.min(1, vectorPart + keywordPart + bothBonus);
      hybrid.push({
        ...entry.hit,
        mode: entry.vectorNorm !== null ? 'embedding' : 'keyword',
        score: Math.round(score * 10000) / 10000
      });
    }
    hybrid.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    return { ok: true, mode: 'embedding', hits: hybrid.slice(0, safeLimit) };
  }
}

function sendJson(res: http.ServerResponse, status: number, body: object): void {
  if (res.headersSent) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store'
  });
  res.end(text);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req as AsyncIterable<Buffer | string>) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > 1024 * 1024) throw new Error('请求体过大');
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks, total).toString('utf8').trim();
  if (!text) return {};
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('请求体必须是 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}

/** Authenticated KB HTTP surface registered through the plugin route registry. */
export function createKbRoutes(
  kb: KbStore,
  getEmbeddingConfig: () => EmbeddingConfigLike,
  reindexDeps: () => { store: StudyStore; vaultRoot: string },
  onIndexChanged?: () => void
): HttpRouteMatch {
  return async (req, res, url) => {
    try {
      const deps = reindexDeps();
      kb.setActiveVaultRoot(typeof deps.vaultRoot === 'string' ? deps.vaultRoot : '');
      if (url.pathname === '/api/kb/status' && req.method === 'GET') {
        if (!embeddingConfigured(getEmbeddingConfig())) kb.cancelEmbedding();
        const status = kb.getStatus(getEmbeddingConfig());
        sendJson(res, 200, { ok: true, ...status, status });
        return true;
      }
      if (url.pathname === '/api/kb/reindex' && req.method === 'POST') {
        const result = await kb.reindex({
          store: deps.store,
          vaultRoot: deps.vaultRoot,
          embeddingConfig: getEmbeddingConfig()
        });
        try {
          onIndexChanged?.();
        } catch {
          // UI refresh is best-effort.
        }
        sendJson(res, 200, result);
        return true;
      }
      if (url.pathname === '/api/kb/search' && req.method === 'POST') {
        if (!embeddingConfigured(getEmbeddingConfig())) kb.cancelEmbedding();
        const body = await readJsonBody(req);
        const query = typeof body.query === 'string' ? body.query : '';
        const limit = typeof body.limit === 'number' ? body.limit : 8;
        const result = await kb.search(query, limit, getEmbeddingConfig());
        sendJson(res, 200, result);
        return true;
      }
      return false;
    } catch (error) {
      sendJson(res, 400, {
        ok: false,
        error: redactSensitiveText(error instanceof Error ? error.message : String(error))
      });
      return true;
    }
  };
}
