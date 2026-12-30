import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_HESITATION_THRESHOLD_SECONDS,
  isFlashcardRating,
  type ExportAnkiTsvOptions,
  type FlashcardDeckSummary,
  type FlashcardRecord,
  type FlashcardReviewLog,
  type FlashcardsSummary,
  type FsrsIntervalPreview,
  type ListDueCardsOptions,
  type ParsedFlashcard,
  type SubmitReviewInput,
  type SubmitReviewResult,
  type SyncVaultOptions,
  type SyncVaultResult
} from '../../shared/flashcards';
import { formatInterval, initialFsrsState, previewIntervals, scheduleCard } from './fsrs';
import { normalizeSourceRelPath, parseFlashcardsFromMarkdown } from './parser';
import { FlashcardsStore, type FlashcardsSyncOperations } from './store';

export const ANKI_TSV_HEADER_LINES: readonly string[] = [
  '#separator:Tab',
  '#html:false',
  '#notetype:Basic',
  '#deck:StudyDesk',
  '#tags column:3'
];

export interface FlashcardsServiceOptions {
  dbPath: string;
  userDataDir?: string;
  /** Injectable clock for deterministic tests. */
  now?: () => Date;
  log?: (type: string, data?: object) => void;
}

function compareText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function compareCardsForExport(a: FlashcardRecord, b: FlashcardRecord): number {
  return (
    compareText(a.deck, b.deck) ||
    compareText(a.sourceRelPath, b.sourceRelPath) ||
    a.sourceLine - b.sourceLine ||
    compareText(a.id, b.id)
  );
}

export function escapeTsvField(value: string): string {
  const normalized = String(value ?? '').replace(/\r\n?/g, '\n');
  if (/[\t\n"]/.test(normalized)) {
    return `"${normalized.replace(/"/g, '""')}"`;
  }
  return normalized;
}

function sanitizeTagPart(value: string): string {
  const cleaned = String(value ?? '')
    .trim()
    .replace(/\s+/g, '_')
    .replace(/[#,"']/g, '_')
    .replace(/::+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || '_';
}

export function buildAnkiDeckTag(deck: string): string {
  const parts = deck
    .split('/')
    .map((part) => sanitizeTagPart(part))
    .filter((part) => part.length > 0);
  return ['deck', ...parts].join('::');
}

export function formatAnchorTag(anchorSeconds: number): string {
  const total = Math.max(0, Math.round(anchorSeconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${hours}h${mm}m${ss}s` : `${minutes}m${ss}s`;
}

export function buildAnkiTags(
  card: Pick<FlashcardRecord, 'deck' | 'kind' | 'sourceRelPath' | 'sourceLine' | 'anchorSeconds'>,
  includeSourceAnchor = true
): string[] {
  const tags = ['flashcards', buildAnkiDeckTag(card.deck), `kind::${card.kind}`];
  if (includeSourceAnchor) {
    tags.push(`studydesk::source::${sanitizeTagPart(card.sourceRelPath)}::L${card.sourceLine}`);
    if (card.anchorSeconds !== null && Number.isFinite(card.anchorSeconds)) {
      tags.push(`studydesk::anchor::${formatAnchorTag(card.anchorSeconds)}`);
    }
  }
  return tags;
}

function toVaultRelPath(vaultRoot: string, file: string): string {
  const normalizedInput = file.replace(/\\/g, '/');
  const absolute = path.isAbsolute(normalizedInput)
    ? path.resolve(normalizedInput)
    : path.resolve(vaultRoot, normalizedInput);
  const relative = path.relative(vaultRoot, absolute);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('file must be inside vault root');
  }
  return normalizeSourceRelPath(relative.split(path.sep).join('/'));
}

function isWithinVaultRoot(realRoot: string, candidate: string): boolean {
  const relative = path.relative(realRoot, candidate);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

type VaultFileResolution =
  { ok: true; realPath: string } | { ok: false; reason: 'missing' | 'outside' };

/**
 * P1-6: a vault file may only be read when its lexical path is inside the
 * vault, its realpath (after following symlinks) stays inside the real vault
 * root, and it is a regular file. Escaping symlinks never read outside Vault.
 */
function resolveVaultFileForRead(
  vaultRoot: string,
  candidateAbs: string,
  cachedRealRoot?: string
): VaultFileResolution {
  const rootAbs = path.resolve(vaultRoot);
  const lexical = path.resolve(candidateAbs);
  const lexicalRelative = path.relative(rootAbs, lexical);
  if (
    !lexicalRelative ||
    lexicalRelative === '..' ||
    lexicalRelative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(lexicalRelative)
  ) {
    return { ok: false, reason: 'outside' };
  }
  let realRoot: string;
  try {
    realRoot = cachedRealRoot ?? fs.realpathSync(rootAbs);
  } catch {
    return { ok: false, reason: 'missing' };
  }
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(lexical);
  } catch {
    return { ok: false, reason: 'missing' };
  }
  if (!isWithinVaultRoot(realRoot, realTarget)) {
    return { ok: false, reason: 'outside' };
  }
  try {
    if (!fs.statSync(realTarget).isFile()) return { ok: false, reason: 'missing' };
  } catch {
    return { ok: false, reason: 'missing' };
  }
  return { ok: true, realPath: realTarget };
}

function listMarkdownFiles(
  vaultRoot: string,
  notesDir: string
): Array<{ relPath: string; realPath: string }> {
  const rootStat = fs.lstatSync(vaultRoot);
  const notesStat = fs.lstatSync(notesDir);
  if (
    rootStat.isSymbolicLink() ||
    !rootStat.isDirectory() ||
    notesStat.isSymbolicLink() ||
    !notesStat.isDirectory()
  ) {
    throw new Error('Invalid vault or notes scan root');
  }
  const realRoot = fs.realpathSync(vaultRoot);
  if (fs.realpathSync(notesDir) !== path.join(realRoot, 'notes')) {
    throw new Error('Notes scan root is outside the managed directory');
  }
  const results: Array<{ relPath: string; realPath: string }> = [];
  const walk = (dir: string): void => {
    const stat = fs.lstatSync(dir);
    const real = fs.realpathSync(dir);
    if (
      stat.isSymbolicLink() ||
      !stat.isDirectory() ||
      (real !== path.join(realRoot, 'notes') &&
        !real.startsWith(path.join(realRoot, 'notes') + path.sep))
    )
      throw new Error('Invalid notes scan directory');
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (
        entry.name.startsWith('.') ||
        (entry.isDirectory() && entry.name.toLowerCase() === 'assets')
      )
        continue;
      if (entry.isSymbolicLink())
        throw new Error(`Symlink in notes scan: ${path.join(dir, entry.name)}`);
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(absolute);
        continue;
      }
      if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue;
      const resolved = resolveVaultFileForRead(vaultRoot, absolute, realRoot);
      if (!resolved.ok) continue;
      const relative = path.relative(vaultRoot, absolute).split(path.sep).join('/');
      results.push({ relPath: normalizeSourceRelPath(relative), realPath: resolved.realPath });
    }
  };
  walk(notesDir);
  results.sort((a, b) => compareText(a.relPath, b.relPath));
  return results;
}

/**
 * FlashcardsService owns the sidecar store. All Vault access is read-only:
 * Markdown files are parsed as snapshots and never rewritten.
 */
export class FlashcardsService {
  private store: FlashcardsStore | null = null;
  private options: FlashcardsServiceOptions | null = null;

  constructor(options?: FlashcardsServiceOptions);
  constructor(dbPath: string, userDataDir?: string, now?: () => Date);
  constructor(
    optionsOrDbPath?: FlashcardsServiceOptions | string,
    userDataDir?: string,
    now?: () => Date
  ) {
    if (typeof optionsOrDbPath === 'string') {
      this.configure({
        dbPath: optionsOrDbPath,
        userDataDir: userDataDir ?? path.dirname(optionsOrDbPath),
        now
      });
    } else if (optionsOrDbPath) {
      this.configure(optionsOrDbPath);
    }
  }

  configure(options: FlashcardsServiceOptions): void {
    this.close();
    this.options = options;
    this.store = new FlashcardsStore(options.dbPath);
    this.store.init();
  }

  close(): void {
    this.store?.close();
    this.store = null;
  }

  private db(): FlashcardsStore {
    if (!this.store) throw new Error('FlashcardsService is not configured');
    return this.store;
  }

  private now(): Date {
    const factory = this.options?.now;
    const value = factory ? factory() : new Date();
    return value instanceof Date ? new Date(value.getTime()) : new Date(value);
  }

  /**
   * Incrementally syncs parsed cards from the Vault into SQLite.
   * - Full scan: every `notes/**\/*.md` file.
   * - Single file: pass `options.file` (vault-relative or absolute inside vault).
   * Cards absent from the scanned scope are soft-archived (`archived = 1`).
   * Re-appearing cards are revived with their FSRS history intact.
   */
  syncFromVault(vaultRoot: string, options: SyncVaultOptions = {}): SyncVaultResult {
    const rawRoot = typeof vaultRoot === 'string' ? vaultRoot.trim() : '';
    if (!rawRoot) throw new Error('vault root is required');
    const root = path.resolve(rawRoot);
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
      throw new Error(`vault root is not a directory: ${rawRoot}`);
    }
    const nowIso = this.now().toISOString();
    const store = this.db();
    let scannedFiles = 0;
    let singleRelPath: string | null = null;
    const parsedCards: ParsedFlashcard[] = [];
    const explicitDecks = new Map<string, boolean>();
    const marker = `__path_deck_${randomUUID()}__`;
    const parse = (content: string, rel: string): void => {
      const cards = parseFlashcardsFromMarkdown(content, rel, parseOptions);
      const marked = parseFlashcardsFromMarkdown(content, rel, { ...parseOptions, deck: marker });
      cards.forEach((card, index) =>
        explicitDecks.set(card.id, Boolean(options.deck?.trim()) || marked[index]?.deck !== marker)
      );
      parsedCards.push(...cards);
    };

    const parseOptions = {
      clozeMode: options.clozeMode,
      deck: options.deck
    };

    if (typeof options.file === 'string' && options.file.trim()) {
      singleRelPath = toVaultRelPath(root, options.file.trim());
      const absolute = path.join(root, ...singleRelPath.split('/'));
      const resolved = resolveVaultFileForRead(root, absolute);
      if (!resolved.ok && resolved.reason === 'outside') {
        throw new Error('file must be inside vault root');
      }
      if (resolved.ok) {
        scannedFiles = 1;
        const content = fs.readFileSync(resolved.realPath, 'utf8');
        parse(content, singleRelPath);
      }
    } else {
      const files = listMarkdownFiles(root, path.join(root, 'notes'));
      for (const file of files) {
        const content = fs.readFileSync(file.realPath, 'utf8');
        parse(content, file.relPath);
        scannedFiles += 1;
      }
    }

    const operations: FlashcardsSyncOperations = { inserts: [], updates: [], archives: [] };
    store.transaction(() => {
      for (const card of parsedCards) {
        const parseId = card.id;
        card.id = store.resolveParseId(parseId);
        store.setDeckExplicit(card.id, explicitDecks.get(parseId) ?? false);
      }
      const existingCards = store.listCards({ includeArchived: true });
      const existingById = new Map(existingCards.map((card) => [card.id, card]));
      const parsedIds = new Set(parsedCards.map((card) => card.id));
      for (const parsed of parsedCards) {
        const existing = existingById.get(parsed.id);
        if (!existing) {
          operations.inserts.push({
            ...parsed,
            archived: false,
            ...initialFsrsState(nowIso),
            createdAt: nowIso,
            updatedAt: nowIso
          });
          continue;
        }
        const changed =
          existing.archived ||
          existing.deck !== parsed.deck ||
          existing.kind !== parsed.kind ||
          existing.front !== parsed.front ||
          existing.back !== parsed.back ||
          existing.sourceRelPath !== parsed.sourceRelPath ||
          existing.sourceLine !== parsed.sourceLine ||
          existing.anchorSeconds !== parsed.anchorSeconds ||
          existing.contentHash !== parsed.contentHash;
        if (changed) operations.updates.push(parsed);
      }

      for (const existing of existingCards) {
        if (existing.archived) continue;
        if (parsedIds.has(existing.id)) continue;
        const inScope = singleRelPath
          ? existing.sourceRelPath === singleRelPath
          : existing.sourceRelPath === 'notes' || existing.sourceRelPath.startsWith('notes/');
        if (!inScope) continue;
        operations.archives.push(existing.id);
      }

      store.applySync(operations, nowIso, true);
    });
    const added = operations.inserts.length;
    const updated = operations.updates.length;
    const archived = operations.archives.length;

    const totalActive = store.countActive();
    this.options?.log?.('vault-synced', {
      scannedFiles,
      added,
      updated,
      archived,
      totalActive
    });
    return { scannedFiles, added, updated, archived, totalActive };
  }

  getSummary(): FlashcardsSummary {
    return this.db().getSummary(this.now().toISOString());
  }

  /** FSRS preview for one persisted card, without mutating scheduling state. */
  previewCard(cardId: string): FsrsIntervalPreview[] | null {
    const card = this.db().getCard(cardId);
    return card ? previewIntervals(card, this.now()) : null;
  }

  listDecks(): FlashcardDeckSummary[] {
    return this.getSummary().decks;
  }

  listDueCards(options: ListDueCardsOptions = {}): FlashcardRecord[] {
    const normalized: ListDueCardsOptions = {};
    if (typeof options.deck === 'string' && options.deck.trim()) {
      normalized.deck = options.deck.trim();
    }
    if (typeof options.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0) {
      normalized.limit = options.limit;
    }
    if (options.includeNew === false) normalized.includeNew = false;
    return this.db().listDueCards(this.now().toISOString(), normalized);
  }

  listCards(options: { includeArchived?: boolean } = {}): FlashcardRecord[] {
    return this.db().listCards(options);
  }

  getCard(id: string): FlashcardRecord | null {
    if (typeof id !== 'string' || !id.trim()) return null;
    return this.db().getCard(id.trim());
  }

  listReviewLogs(cardId?: string): FlashcardReviewLog[] {
    const id = typeof cardId === 'string' && cardId.trim() ? cardId.trim() : undefined;
    return this.db().listReviewLogs(id);
  }

  submitReview(input: SubmitReviewInput): SubmitReviewResult {
    if (!input || typeof input !== 'object') {
      return { ok: false, error: 'invalid review input' };
    }
    const cardId = typeof input.cardId === 'string' ? input.cardId.trim() : '';
    if (!cardId) return { ok: false, error: 'cardId is required' };
    if (!isFlashcardRating(input.rating)) {
      return { ok: false, error: 'rating must be an integer between 1 and 4' };
    }
    const elapsedMs =
      typeof input.elapsedMs === 'number' &&
      Number.isFinite(input.elapsedMs) &&
      input.elapsedMs >= 0
        ? input.elapsedMs
        : 0;
    const thresholdSeconds =
      typeof input.hesitationThresholdSeconds === 'number' &&
      Number.isFinite(input.hesitationThresholdSeconds) &&
      input.hesitationThresholdSeconds > 0
        ? input.hesitationThresholdSeconds
        : DEFAULT_HESITATION_THRESHOLD_SECONDS;

    const store = this.db();
    const existing = store.getCard(cardId);
    if (!existing) return { ok: false, error: 'card not found' };
    if (existing.archived) return { ok: false, error: 'card is archived' };

    const now = this.now();
    const nowIso = now.toISOString();
    const scheduled = scheduleCard(existing, input.rating, now);
    const review: FlashcardReviewLog = {
      id: `frev_${randomUUID()}`,
      cardId: existing.id,
      rating: input.rating,
      elapsedMs,
      hesitated: elapsedMs >= thresholdSeconds * 1000,
      prevStability: existing.stability,
      nextStability: scheduled.stability,
      prevDueAt: existing.dueAt,
      nextDueAt: scheduled.dueAt,
      reviewedAt: nowIso
    };
    store.applyReview(existing.id, scheduled, review);
    const updated = store.getCard(existing.id);
    if (!updated) return { ok: false, error: 'card not found after review' };

    const preview = previewIntervals(updated, now);
    const appliedIntervalMs = Math.max(0, Date.parse(scheduled.dueAt) - now.getTime());
    const appliedIntervalLabel = formatInterval(appliedIntervalMs);
    this.options?.log?.('review-submitted', {
      cardId: existing.id,
      rating: input.rating,
      state: updated.state,
      nextIntervalLabel: appliedIntervalLabel
    });
    return {
      ok: true,
      card: updated,
      review,
      preview,
      appliedIntervalLabel
    };
  }

  exportAnkiTsv(options: ExportAnkiTsvOptions = {}): string {
    const deckFilter = typeof options.deck === 'string' ? options.deck.trim() : '';
    const includeSourceAnchor = options.includeSourceAnchor !== false;
    const cards = this.db()
      .listCards()
      .filter(
        (card) => !deckFilter || card.deck === deckFilter || card.deck.startsWith(`${deckFilter}/`)
      )
      .sort(compareCardsForExport);
    const lines: string[] = [...ANKI_TSV_HEADER_LINES];
    for (const card of cards) {
      const tags = buildAnkiTags(card, includeSourceAnchor);
      lines.push(
        [
          escapeTsvField(card.front),
          escapeTsvField(card.back),
          escapeTsvField(tags.join(' '))
        ].join('\t')
      );
    }
    return `${lines.join('\n')}\n`;
  }
}
