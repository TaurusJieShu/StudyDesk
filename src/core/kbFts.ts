import type { DatabaseSync, StatementSync } from 'node:sqlite';

type Row = Record<string, unknown>;

export const KB_CHUNKS_FTS_TABLE = 'kb_chunks_fts';

const FTS_TOKENIZER = 'unicode61 remove_diacritics 2';
const FTS_BOUNDARY_TOKEN = 'zzkbsepzz';
const YAML_FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n)*/;
const TOKEN_PART_RE = /[A-Za-z0-9_]+|[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;
const CJK_RUN_RE = /^[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+$/;
const ASCII_WORD_RE = /[a-z0-9]+/g;
const SNIPPET_BOUNDARY_CHARS = new Set([
  ' ',
  '\t',
  '\n',
  '。',
  '，',
  '、',
  '；',
  '：',
  '！',
  '？',
  '“',
  '”',
  '‘',
  '’',
  '「',
  '」',
  '『',
  '』',
  '《',
  '》',
  '（',
  '）',
  '【',
  '】',
  '.',
  ',',
  ';',
  ':',
  '!',
  '?',
  '"',
  "'",
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
  '/',
  '\\',
  '|',
  '·',
  '—',
  '–'
]);
const SNIPPET_SNAP_LIMIT = 24;

export interface KbFtsQueryPlan {
  /** FTS5 MATCH expression built from CJK bigram/trigram phrases and ASCII words. */
  match: string;
  /** Human-readable query terms, used for `matchedTerms` reporting. */
  terms: string[];
}

export type KbFtsSearchRow = Record<string, unknown> & { fts_rank: number };

export type KbFtsSearchOutcome =
  | { status: 'ok'; rows: KbFtsSearchRow[] }
  | { status: 'unsupported' }
  | { status: 'error'; error: string };

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  return null;
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function stripFrontmatter(text: string): string {
  return text.replace(YAML_FRONTMATTER_RE, '');
}

/**
 * Builds the token string indexed by FTS5 `unicode61`.
 *
 * ASCII words are indexed as-is (the tokenizer splits underscores/diacritics).
 * CJK runs get unigrams, overlapping bigrams and overlapping trigrams separated
 * by a boundary sentinel, so FTS5 phrase queries can require the exact ordered
 * character sequence without any external native tokenizer.
 */
export function buildKbFtsTokenString(text: string): string {
  const tokens: string[] = [];
  const source = String(text ?? '');
  for (const match of source.matchAll(TOKEN_PART_RE)) {
    const part = match[0];
    if (CJK_RUN_RE.test(part)) {
      tokens.push(FTS_BOUNDARY_TOKEN);
      for (const char of part) tokens.push(char);
      if (part.length >= 2) {
        tokens.push(FTS_BOUNDARY_TOKEN);
        for (let index = 0; index < part.length - 1; index += 1) {
          tokens.push(part.slice(index, index + 2));
        }
        if (part.length >= 3) {
          tokens.push(FTS_BOUNDARY_TOKEN);
          for (let index = 0; index < part.length - 2; index += 1) {
            tokens.push(part.slice(index, index + 3));
          }
        }
      }
      tokens.push(FTS_BOUNDARY_TOKEN);
    } else {
      tokens.push(part.toLowerCase());
    }
  }
  return tokens.join(' ');
}

/** Extracts user-facing query terms (CJK runs and multi-character ASCII words). */
export function extractQueryTerms(query: string): string[] {
  const raw = String(query ?? '').trim();
  if (!raw) return [];
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const match of raw.matchAll(TOKEN_PART_RE)) {
    const part = match[0];
    if (!CJK_RUN_RE.test(part) && part.length < 2) continue;
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(part);
  }
  if (terms.length === 0) terms.push(raw);
  return terms;
}

/**
 * Builds the FTS5 MATCH expression for a query. Returns `null` when the query
 * relies on punctuation/symbols that only the legacy substring scorer handles
 * (for example `C++`), so the caller falls back to the full keyword scan.
 */
export function buildKbFtsQuery(query: string): KbFtsQueryPlan | null {
  const trimmed = String(query ?? '').trim();
  if (!trimmed) return null;
  const parts = trimmed.match(TOKEN_PART_RE) ?? [];
  if (parts.length === 0) return null;
  const stripped = trimmed.replace(/\s+/g, '');
  if (parts.join('') !== stripped) return null;

  const groups: string[] = [];
  const seenGroups = new Set<string>();
  const pushGroup = (group: string): void => {
    if (seenGroups.has(group)) return;
    seenGroups.add(group);
    groups.push(group);
  };

  for (const part of parts) {
    if (CJK_RUN_RE.test(part)) {
      if (part.length === 1) {
        pushGroup(`"${part}"`);
        continue;
      }
      const bigrams: string[] = [];
      for (let index = 0; index < part.length - 1; index += 1) {
        bigrams.push(part.slice(index, index + 2));
      }
      const bigramPhrase = `"${bigrams.join(' ')}"`;
      if (part.length >= 3) {
        const trigrams: string[] = [];
        for (let index = 0; index < part.length - 2; index += 1) {
          trigrams.push(part.slice(index, index + 3));
        }
        pushGroup(`(${bigramPhrase} AND "${trigrams.join(' ')}")`);
      } else {
        pushGroup(bigramPhrase);
      }
      continue;
    }
    const words = part.toLowerCase().match(ASCII_WORD_RE) ?? [];
    if (words.length === 0) return null;
    pushGroup(`"${words.join(' ')}"`);
  }
  if (groups.length === 0) return null;
  return { match: groups.join(' OR '), terms: extractQueryTerms(trimmed) };
}

/** Returns which query terms actually occur in the matched chunk. */
export function matchQueryTerms(content: string, query: string): string[] {
  const raw = String(query ?? '').trim();
  if (!raw) return [];
  const lower = String(content ?? '').toLowerCase();
  const found: string[] = [];
  const seen = new Set<string>();
  const record = (term: string): void => {
    const key = term.toLowerCase();
    if (!term || seen.has(key)) return;
    if (!lower.includes(key)) return;
    seen.add(key);
    found.push(term);
  };
  record(raw);
  for (const term of extractQueryTerms(raw)) record(term);
  return found;
}

function queryCandidates(query: string): string[] {
  const candidates: string[] = [];
  const remember = (value: string): void => {
    if (value && !candidates.includes(value)) candidates.push(value);
  };
  remember(normalizeWhitespace(String(query ?? '')).toLowerCase());
  for (const term of extractQueryTerms(String(query ?? ''))) remember(term.toLowerCase());
  return candidates;
}

export interface KbMatchSpan {
  index: number;
  length: number;
}

/** Finds the earliest occurrence of any query term in `text` (case-insensitive). */
export function findFirstMatchSpan(text: string, query: string): KbMatchSpan | null {
  const lower = String(text ?? '').toLowerCase();
  let best: KbMatchSpan | null = null;
  for (const candidate of queryCandidates(query)) {
    const at = lower.indexOf(candidate);
    if (at < 0) continue;
    if (!best || at < best.index) best = { index: at, length: candidate.length };
  }
  return best;
}

function isSnippetBoundaryAt(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return true;
  const before = text[index - 1] ?? '';
  const after = text[index] ?? '';
  return SNIPPET_BOUNDARY_CHARS.has(before) || SNIPPET_BOUNDARY_CHARS.has(after);
}

/**
 * Extracts a clean context window around the first matched query term.
 *
 * Leading YAML frontmatter is skipped, whitespace is collapsed, and the window
 * is snapped to word/sentence boundaries when possible while never exceeding
 * `maxChars` (ellipsis included).
 */
export function extractMatchSnippet(body: string, query: string, maxChars = 180): string {
  const requested = Math.floor(Number(maxChars));
  const budget = Math.max(1, Number.isFinite(requested) && requested > 0 ? requested : 180);
  const clean = normalizeWhitespace(stripFrontmatter(String(body ?? '')));
  if (!clean) return '';
  if (clean.length <= budget) return clean;
  if (budget < 4) return clean.slice(0, budget);

  const span = findFirstMatchSpan(clean, query);
  if (!span) {
    const head = clean.slice(0, budget - 1).trimEnd();
    return head ? `${head}…` : '';
  }
  const matchStart = span.index;
  const matchLength = span.length;

  const core = budget - 2;
  const safeMatchLength = Math.min(matchLength, core);
  const matchEnd = Math.min(clean.length, matchStart + safeMatchLength);
  const maxWindowStart = Math.max(0, clean.length - core);
  let start = matchStart - Math.floor(Math.max(0, core - safeMatchLength) * 0.4);
  start = Math.max(0, Math.min(maxWindowStart, start));
  let end = Math.min(clean.length, start + core);
  if (end < matchEnd) {
    end = matchEnd;
    start = Math.max(0, end - core);
  }

  if (start > 0 && start < matchStart && !isSnippetBoundaryAt(clean, start)) {
    const limit = Math.min(matchStart, start + SNIPPET_SNAP_LIMIT);
    for (let index = start + 1; index <= limit; index += 1) {
      if (isSnippetBoundaryAt(clean, index)) {
        start = index;
        break;
      }
    }
  }
  if (end < clean.length && end > matchEnd && !isSnippetBoundaryAt(clean, end)) {
    const limit = Math.max(matchEnd, end - SNIPPET_SNAP_LIMIT);
    for (let index = end - 1; index >= limit; index -= 1) {
      if (isSnippetBoundaryAt(clean, index)) {
        end = index;
        break;
      }
    }
  }
  while (start < matchStart && SNIPPET_BOUNDARY_CHARS.has(clean[start] ?? '')) start += 1;
  while (end > matchEnd && SNIPPET_BOUNDARY_CHARS.has(clean[end - 1] ?? '')) end -= 1;

  const prefix = start > 0 ? '…' : '';
  const suffix = end < clean.length ? '…' : '';
  return `${prefix}${clean.slice(start, end)}${suffix}`;
}

/** Converts an FTS5 `bm25()` rank (smaller/negative is better) into a positive score. */
export function normalizeBm25Score(rank: unknown): number {
  const value = asFiniteNumber(rank);
  if (value === null) return 0;
  const score = -value;
  if (score <= 0) return 0;
  return Math.round(score * 1e8) / 1e8;
}

/** Defensive probe: returns false when the bundled SQLite lacks the FTS5 module. */
export function detectFts5(db: DatabaseSync): boolean {
  try {
    db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS temp.kb_fts5_probe USING fts5(token)');
    db.exec('DROP TABLE IF EXISTS temp.kb_fts5_probe');
    return true;
  } catch {
    try {
      db.exec('DROP TABLE IF EXISTS temp.kb_fts5_probe');
    } catch {
      // ignore cleanup failure
    }
    return false;
  }
}

function ftsTableExists(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(KB_CHUNKS_FTS_TABLE) as Row | undefined;
  return Boolean(row);
}

function createFtsTable(db: DatabaseSync): void {
  db.exec(
    `CREATE VIRTUAL TABLE IF NOT EXISTS ${KB_CHUNKS_FTS_TABLE} USING fts5(
       chunk_id UNINDEXED,
       content_hash UNINDEXED,
       tokens,
       tokenize = '${FTS_TOKENIZER}'
     )`
  );
}

/** True when the existing FTS table carries the content_hash sync marker column. */
function ftsTableHasContentHash(db: DatabaseSync): boolean {
  try {
    const columns = db.prepare(`PRAGMA table_info(${KB_CHUNKS_FTS_TABLE})`).all() as Row[];
    return columns.some((row) => String(row.name) === 'content_hash');
  } catch {
    return false;
  }
}

/**
 * Classifies a real SQLite error as a transient lock (retry later) rather
 * than a permanent "this database has no usable FTS5" condition. Locked
 * writers must never silently turn the FTS acceleration off forever.
 */
export function isTransientFtsLockError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? `${error.name} ${error.message} ${(error as { code?: unknown }).code ?? ''}`
      : String(error);
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(message);
}

/**
 * True when the FTS table mirrors `kb_chunks` rowids/ids AND content hashes
 * one-to-one. Hash equality is essential: a reindex performed while FTS was
 * disabled keeps the same rowids/ids but replaces the body text, which would
 * otherwise leave old tokens pointing at new content.
 */
export function kbFtsIndexInSync(db: DatabaseSync): boolean {
  try {
    const stats = db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM kb_chunks) AS chunk_count,
           (SELECT COUNT(*) FROM ${KB_CHUNKS_FTS_TABLE}) AS fts_count,
           (SELECT COUNT(*) FROM kb_chunks c
             WHERE NOT EXISTS (
               SELECT 1 FROM ${KB_CHUNKS_FTS_TABLE} f
               WHERE f.rowid = c.rowid AND f.chunk_id = c.id
                 AND f.content_hash = c.content_hash
             )) AS missing,
           (SELECT COUNT(*) FROM ${KB_CHUNKS_FTS_TABLE} f
             WHERE NOT EXISTS (
               SELECT 1 FROM kb_chunks c
               WHERE c.rowid = f.rowid AND c.id = f.chunk_id
                 AND c.content_hash = f.content_hash
             )) AS orphans`
      )
      .get() as Row | undefined;
    return (
      asFiniteNumber(stats?.chunk_count) === asFiniteNumber(stats?.fts_count) &&
      asFiniteNumber(stats?.missing) === 0 &&
      asFiniteNumber(stats?.orphans) === 0
    );
  } catch {
    return false;
  }
}

export interface KbFtsRebuildResult {
  ok: boolean;
  transientError: boolean;
  error?: string;
}

/** Rebuilds the FTS index from every existing `kb_chunks` row in one transaction. */
export function rebuildKbFtsIndexDetailed(db: DatabaseSync): KbFtsRebuildResult {
  try {
    if (ftsTableExists(db) && !ftsTableHasContentHash(db)) {
      db.exec(`DROP TABLE IF EXISTS ${KB_CHUNKS_FTS_TABLE}`);
    }
    createFtsTable(db);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`DELETE FROM ${KB_CHUNKS_FTS_TABLE}`);
      const chunks = db
        .prepare('SELECT rowid AS row_id, id, content_hash, content FROM kb_chunks')
        .all() as Row[];
      const insert = db.prepare(
        `INSERT INTO ${KB_CHUNKS_FTS_TABLE} (rowid, chunk_id, content_hash, tokens) VALUES (?, ?, ?, ?)`
      );
      for (const chunk of chunks) {
        const rowId = asFiniteNumber(chunk.row_id);
        if (rowId === null) continue;
        insert.run(
          rowId,
          String(chunk.id ?? ''),
          String(chunk.content_hash ?? ''),
          buildKbFtsTokenString(String(chunk.content ?? ''))
        );
      }
      db.exec('COMMIT');
      return { ok: true, transientError: false };
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw error;
    }
  } catch (error) {
    return {
      ok: false,
      transientError: isTransientFtsLockError(error),
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

export function rebuildKbFtsIndex(db: DatabaseSync): boolean {
  return rebuildKbFtsIndexDetailed(db).ok;
}

export interface KbFtsInitResult {
  /** FTS is usable right now (module present and the index verified/rebuilt). */
  available: boolean;
  rebuilt: boolean;
  /** True when SQLite was (or may still be) temporarily locked — retry later, never permanent. */
  transientError: boolean;
  error?: string;
}

/**
 * Probes FTS5, creates `kb_chunks_fts` idempotently, and backfills/repairs it
 * when it is missing, uses the legacy schema, or is out of sync with
 * `kb_chunks` (rowids/ids/content hashes).
 */
export function initKbFtsIndexDetailed(db: DatabaseSync): KbFtsInitResult {
  if (!detectFts5(db)) {
    return { available: false, rebuilt: false, transientError: false };
  }
  try {
    const existed = ftsTableExists(db);
    const schemaOutdated = existed && !ftsTableHasContentHash(db);
    if (existed && schemaOutdated) db.exec(`DROP TABLE IF EXISTS ${KB_CHUNKS_FTS_TABLE}`);
    if (!existed || schemaOutdated || !kbFtsIndexInSync(db)) {
      const rebuilt = rebuildKbFtsIndexDetailed(db);
      if (rebuilt.ok) return { available: true, rebuilt: true, transientError: false };
      return {
        available: false,
        rebuilt: false,
        transientError: rebuilt.transientError,
        ...(rebuilt.error ? { error: rebuilt.error } : {})
      };
    }
    return { available: true, rebuilt: false, transientError: false };
  } catch (error) {
    const transient = isTransientFtsLockError(error);
    return {
      available: false,
      rebuilt: false,
      transientError: transient,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

export function initKbFtsIndex(db: DatabaseSync): boolean {
  return initKbFtsIndexDetailed(db).available;
}

/** Prepared, transaction-friendly writer used by `KbStore.reindex`. */
export class KbFtsWriter {
  private readonly removeStmt: StatementSync;
  private readonly insertStmt: StatementSync;

  constructor(db: DatabaseSync) {
    this.removeStmt = db.prepare(`DELETE FROM ${KB_CHUNKS_FTS_TABLE} WHERE rowid = ?`);
    this.insertStmt = db.prepare(
      `INSERT INTO ${KB_CHUNKS_FTS_TABLE} (rowid, chunk_id, content_hash, tokens) VALUES (?, ?, ?, ?)`
    );
  }

  replace(rowid: number, chunkId: string, contentHash: string, content: string): void {
    this.removeStmt.run(rowid);
    this.insertStmt.run(rowid, chunkId, contentHash, buildKbFtsTokenString(content));
  }

  remove(rowid: number): void {
    this.removeStmt.run(rowid);
  }
}

/** Runs a BM25-ranked FTS5 query joined back to `kb_chunks` by rowid. */
export function searchKbFtsIndex(
  db: DatabaseSync,
  query: string,
  limit: number
): KbFtsSearchOutcome {
  const plan = buildKbFtsQuery(query);
  if (!plan) return { status: 'unsupported' };
  try {
    const rows = db
      .prepare(
        `SELECT c.id, c.kind, c.title, c.source_path, c.lesson_key, c.course_url, c.content,
                c.doc_id, c.page, c.anchor_seconds,
                bm25(${KB_CHUNKS_FTS_TABLE}) AS fts_rank
         FROM ${KB_CHUNKS_FTS_TABLE}
         JOIN kb_chunks c ON c.rowid = ${KB_CHUNKS_FTS_TABLE}.rowid
         WHERE ${KB_CHUNKS_FTS_TABLE} MATCH ?
         ORDER BY fts_rank ASC, c.id ASC
         LIMIT ?`
      )
      .all(plan.match, Math.max(1, Math.floor(limit))) as Row[];
    return { status: 'ok', rows: rows as KbFtsSearchRow[] };
  } catch (error) {
    return { status: 'error', error: error instanceof Error ? error.message : String(error) };
  }
}
