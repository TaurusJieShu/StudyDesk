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
import { canonicalizeLessonUrl } from '../shared/url';
import type { KbReindexResult, KbSearchHit, KbSearchResult, KbStatus } from '../shared/kb';
import type { OpenAiEndpointConfig } from '../shared/settings';
import { redactSensitiveText } from '../main/receiver';
import {
  extractMatchSnippet,
  findFirstMatchSpan,
  initKbFtsIndexDetailed,
  isTransientFtsLockError,
  KbFtsWriter,
  matchQueryTerms,
  normalizeBm25Score,
  rebuildKbFtsIndexDetailed,
  searchKbFtsIndex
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
  warnings: string[];
}

interface EmbedQueueItem {
  chunk: CandidateChunk;
  expectedContentHash: string;
  expectedModel: string;
  expectedEndpoint: string;
  expectedGeneration: number;
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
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
  const safeOverlap = Math.max(0, Math.min(overlap, size - 1));
  const chunks: string[] = [];
  let start = 0;
  while (start < normalized.length) {
    let end = Math.min(normalized.length, start + size);
    if (end < normalized.length) {
      const boundary = normalized.lastIndexOf('\n', end);
      if (boundary > start + Math.floor(size * 0.6)) end = boundary;
    }
    const piece = normalized.slice(start, end).trim();
    if (piece) chunks.push(piece);
    if (end >= normalized.length) break;
    start = Math.max(0, end - safeOverlap);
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
  const pieces = chunkText(content);
  pieces.forEach((piece, index) => {
    collection.chunks.push({
      id: chunkId(kind, sourceKey, index),
      kind,
      title,
      content: piece,
      sourcePath,
      lessonKey,
      courseUrl,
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
  return Boolean(config.enabled && config.baseUrl.trim() && config.apiKey.trim());
}

function normalizeBase(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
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
  inputs: string[]
): Promise<number[][]> {
  const base = normalizeBase(config.baseUrl);
  if (!base) throw new Error('Embedding Base URL 必须是 http/https');
  const apiKey = config.apiKey.trim();
  const redact = (text: string): string => (apiKey ? text.split(apiKey).join('[redacted]') : text);
  const dimensions = normalizeDimensions(config.dimensions);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), EMBEDDING_TIMEOUT_MS);
  const post = async (includeDimensions: boolean): Promise<Response> => {
    const payload: Record<string, unknown> = { model: config.model, input: inputs };
    if (includeDimensions && dimensions !== null) payload.dimensions = dimensions;
    return fetch(`${base}/embeddings`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
  };
  try {
    let response = await post(dimensions !== null);
    let raw = await response.text();
    if (dimensions !== null && response.status === 400) {
      // Compatible servers that reject the optional `dimensions` field get one retry without it.
      response = await post(false);
      raw = await response.text();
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
    return parseEmbeddingResponse(body, inputs.length);
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error('Embedding API 请求超时（20s）');
    }
    if (error instanceof Error) throw new Error(redact(error.message));
    throw error;
  } finally {
    clearTimeout(timer);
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
      ['timebase_version', 'INTEGER NOT NULL DEFAULT 0']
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

  getStatus(embeddingConfig: EmbeddingConfigLike): KbStoreStatus {
    const db = this.database();
    this.ensureFtsHealthy();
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
    const total = db.prepare('SELECT COUNT(*) AS n FROM kb_chunks').get() as Row | undefined;
    const embedded = db
      .prepare('SELECT COUNT(*) AS n FROM kb_chunks WHERE embedding_json IS NOT NULL')
      .get() as Row | undefined;
    const last = db.prepare('SELECT MAX(updated_at) AS at FROM kb_chunks').get() as Row | undefined;
    const endpointKey = normalizeBase(embeddingConfig.baseUrl);
    const configuredDimensions = normalizeDimensions(embeddingConfig.dimensions);
    const dimensionRows = db
      .prepare(
        `SELECT DISTINCT embedding_dimensions AS dim FROM kb_chunks
         WHERE embedding_json IS NOT NULL AND embedding_model = ? AND embedding_endpoint = ?
           AND embedding_dimensions IS NOT NULL`
      )
      .all(embeddingConfig.model, endpointKey ?? '') as Row[];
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
    if (!fs.existsSync(resolvedVault)) {
      collection.warnings.push(`Vault 目录不存在，已保留旧索引：${resolvedVault}`);
    } else {
      let vaultScanFailed = false;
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
        } catch (error) {
          vaultScanFailed = true;
          collection.warnings.push(
            `Vault 目录读取失败，已保留旧索引：${dir}（${errorMessage(error)}）`
          );
          return;
        }
        for (const entry of entries) {
          const abs = path.join(dir, entry.name);
          if (entry.isSymbolicLink()) {
            vaultScanFailed = true;
            collection.warnings.push(`Vault 存在符号链接，已保留旧索引：${abs}`);
            continue;
          }
          if (entry.isDirectory()) {
            if (entry.name.toLowerCase() === 'assets' || entry.name.startsWith('.')) continue;
            walk(abs);
            continue;
          }
          if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
          const relPath = path.relative(resolvedVault, abs).split(path.sep).join('/');
          let raw: string;
          try {
            raw = fs.readFileSync(abs, 'utf8');
          } catch (error) {
            vaultScanFailed = true;
            collection.warnings.push(
              `Vault 笔记读取失败，已跳过并保留旧索引：${relPath}（${errorMessage(error)}）`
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
            relPath,
            null,
            null
          );
        }
      };
      walk(notesDir);
      if (!vaultScanFailed) collection.scannedKinds.add('vault_note');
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
  }): Promise<KbReindexResult> {
    const db = this.database();
    const generation = ++this.generation;
    const vaultOnly = input.vaultOnly === true;
    const repairStaleTranscripts = vaultOnly && this.transcriptTimebaseStale;
    const collection = this.collectCandidates(
      input.store,
      input.vaultRoot,
      db,
      vaultOnly,
      repairStaleTranscripts
    );
    const candidates = collection.chunks;
    const candidateById = new Map(candidates.map((chunk) => [chunk.id, chunk]));
    const includeAllKinds = !vaultOnly || repairStaleTranscripts;
    const existingRows = db
      .prepare(
        `SELECT id, kind, title, source_path, lesson_key, course_url, content_hash,
                embedding_json, embedding_model, embedding_dimensions, embedding_endpoint,
                doc_id, page, anchor_seconds, timebase_version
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
    const keepIds = new Set(candidates.map((chunk) => chunk.id));
    const staleIds = existingRows
      .filter((row) => {
        const id = String(row.id);
        if (keepIds.has(id)) return false;
        // Only sources scanned without read errors may drop missing chunks (D05).
        return collection.scannedKinds.has(String(row.kind) as KbChunkKind);
      })
      .map((row) => String(row.id));
    const upsert = db.prepare(
      `INSERT INTO kb_chunks
         (id, kind, title, content, source_path, lesson_key, course_url, content_hash,
          doc_id, page, anchor_seconds, timebase_version,
          embedding_json, embedding_model, embedding_dimensions, embedding_endpoint,
          index_generation, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)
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
             doc_id = ?, page = ?, anchor_seconds = ?, timebase_version = ?,
             index_generation = MAX(index_generation, ?), updated_at = ?
       WHERE id = ? AND content_hash = ?`
    );
    const updateGeneration = db.prepare(
      'UPDATE kb_chunks SET index_generation = MAX(index_generation, ?) WHERE id = ? AND content_hash = ?'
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
              currentTimebaseVersion !== nextTimebaseVersion;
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
            if (shouldEmbed && !hasUsableEmbedding) {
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
            generation,
            now
          );
          changedIds.push(chunk.id);
          if (shouldEmbed) {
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
    if (shouldEmbed && embedQueue.length > 0) {
      try {
        const update = db.prepare(
          `UPDATE kb_chunks
             SET embedding_json = ?, embedding_model = ?, embedding_dimensions = ?,
                 embedding_endpoint = ?, updated_at = ?
           WHERE id = ? AND content_hash = ? AND index_generation = ?
             AND COALESCE(embedding_model, '') = ? AND COALESCE(embedding_endpoint, '') = ?`
        );
        for (let offset = 0; offset < embedQueue.length; offset += EMBEDDING_BATCH_SIZE) {
          const batch = embedQueue.slice(offset, offset + EMBEDDING_BATCH_SIZE);
          const vectors = await requestEmbeddings(
            input.embeddingConfig,
            batch.map((item) => item.chunk.content)
          );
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
            if (Number(result.changes) > 0) embeddedNew += 1;
          }
        }
      } catch (error) {
        warnings.push(`Embedding 索引失败（关键词索引已保留）：${errorMessage(error)}`);
      }
    }
    return {
      ok: true,
      status: this.getStatus(input.embeddingConfig),
      embeddedNew,
      ...(warnings.length > 0 ? { warning: warnings.join('；') } : {})
    };
  }

  private rowToHit(row: Row, query: string, score: number, mode: KbSearchHit['mode']): KbSearchHit {
    const content = String(row.content ?? '');
    const kind = String(row.kind ?? '') as KbSearchHit['kind'];
    const storedAnchor = nullableNumber(row.anchor_seconds);
    return {
      id: String(row.id),
      kind,
      title: String(row.title ?? ''),
      snippet: extractMatchSnippet(content, query, MAX_SNIPPET),
      score,
      sourcePath: String(row.source_path ?? ''),
      lessonKey: nullableString(row.lesson_key),
      courseUrl: nullableString(row.course_url),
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
    if (this.ftsAvailable) {
      const outcome = searchKbFtsIndex(db, query, limit);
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
         FROM kb_chunks`
      )
      .all() as Row[];
    const hits: KbSearchHit[] = [];
    for (const row of rows) {
      const content = String(row.content ?? '');
      const score = keywordScore(content, query);
      if (score <= 0) continue;
      hits.push(this.rowToHit(row, query, score, 'keyword'));
    }
    hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    return hits.slice(0, limit);
  }

  async search(
    query: string,
    limit: number,
    embeddingConfig: EmbeddingConfigLike
  ): Promise<KbSearchResult> {
    const db = this.database();
    const trimmed = (query ?? '').trim();
    const safeLimit = Math.max(1, Math.min(50, Math.round(Number(limit) || 8)));
    if (!trimmed) return { ok: false, mode: 'keyword', hits: [], error: '查询内容不能为空' };

    let vectorHits: KbSearchHit[] | null = null;
    if (embeddingConfigured(embeddingConfig)) {
      try {
        const endpoint = normalizeBase(embeddingConfig.baseUrl) ?? '';
        const [queryVector] = await requestEmbeddings(embeddingConfig, [trimmed]);
        if (queryVector && queryVector.length > 0) {
          const candidateRows = db
            .prepare(
              `SELECT id, kind, title, source_path, lesson_key, course_url, content,
                      doc_id, page, anchor_seconds, embedding_json
               FROM kb_chunks
               WHERE embedding_json IS NOT NULL
                 AND embedding_model = ?
                 AND embedding_endpoint = ?
                 AND embedding_dimensions = ?`
            )
            .all(embeddingConfig.model, endpoint, queryVector.length) as Row[];
          if (candidateRows.length > 0) {
            const hits: KbSearchHit[] = [];
            for (const row of candidateRows) {
              let vector: number[] | null = null;
              try {
                const parsed: unknown = JSON.parse(String(row.embedding_json ?? '[]'));
                if (Array.isArray(parsed)) {
                  const valid: number[] = [];
                  let ok = true;
                  for (const value of parsed) {
                    if (typeof value !== 'number' || !Number.isFinite(value)) {
                      ok = false;
                      break;
                    }
                    valid.push(value);
                  }
                  if (ok) vector = valid;
                }
              } catch {
                vector = null;
              }
              if (!vector || vector.length !== queryVector.length) continue;
              const score = cosineSimilarity(queryVector, vector);
              if (score === null) continue;
              hits.push(
                this.rowToHit(row, trimmed, Math.round(score * 10000) / 10000, 'embedding')
              );
            }
            hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
            if (hits.length > 0) vectorHits = hits;
          }
        }
      } catch {
        // Vector search failed; FTS5/keyword recall below still keeps search usable offline.
        vectorHits = null;
      }
    }

    const keywordHits = this.keywordSearch(
      db,
      trimmed,
      Math.max(FTS_CANDIDATE_LIMIT, safeLimit * 10)
    );
    if (!vectorHits) {
      return { ok: true, mode: 'keyword', hits: keywordHits.slice(0, safeLimit) };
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
      if (url.pathname === '/api/kb/status' && req.method === 'GET') {
        const status = kb.getStatus(getEmbeddingConfig());
        sendJson(res, 200, { ok: true, ...status, status });
        return true;
      }
      if (url.pathname === '/api/kb/reindex' && req.method === 'POST') {
        const deps = reindexDeps();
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
