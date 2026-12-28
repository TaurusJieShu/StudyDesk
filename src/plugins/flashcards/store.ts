import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  MASTERED_STABILITY_DAYS,
  isFlashcardKind,
  isFlashcardRating,
  isFlashcardState,
  type FlashcardDeckSummary,
  type FlashcardFsrsState,
  type FlashcardRecord,
  type FlashcardReviewLog,
  type FlashcardsSummary,
  type ListDueCardsOptions,
  type ParsedFlashcard
} from '../../shared/flashcards';

type Row = Record<string, unknown>;

export interface FlashcardsSyncOperations {
  inserts: FlashcardRecord[];
  updates: ParsedFlashcard[];
  archives: string[];
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function rowToFlashcard(row: Row): FlashcardRecord {
  const anchorRaw = row.anchor_seconds;
  const anchorSeconds =
    anchorRaw === null || anchorRaw === undefined || !Number.isFinite(Number(anchorRaw))
      ? null
      : Number(anchorRaw);
  const lastReviewedRaw = row.last_reviewed_at;
  return {
    id: String(row.id ?? ''),
    deck: String(row.deck ?? ''),
    kind: isFlashcardKind(row.kind) ? row.kind : 'basic',
    front: String(row.front ?? ''),
    back: String(row.back ?? ''),
    sourceRelPath: String(row.source_rel_path ?? ''),
    sourceLine: Math.max(1, Number(row.source_line) || 1),
    anchorSeconds,
    contentHash: String(row.content_hash ?? ''),
    archived: Number(row.archived) === 1,
    state: isFlashcardState(row.state) ? row.state : 'new',
    stability: Number(row.stability) || 0,
    difficulty: Number(row.difficulty) || 0,
    elapsedDays: Number(row.elapsed_days) || 0,
    scheduledDays: Number(row.scheduled_days) || 0,
    reps: Number(row.reps) || 0,
    lapses: Number(row.lapses) || 0,
    dueAt: String(row.due_at ?? ''),
    lastReviewedAt:
      typeof lastReviewedRaw === 'string' && lastReviewedRaw.length > 0 ? lastReviewedRaw : null,
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? '')
  };
}

function rowToReview(row: Row): FlashcardReviewLog {
  const rating = Number(row.rating);
  return {
    id: String(row.id ?? ''),
    cardId: String(row.card_id ?? ''),
    rating: isFlashcardRating(rating) ? rating : 1,
    elapsedMs: Number(row.elapsed_ms) || 0,
    hesitated: Number(row.hesitated) === 1,
    prevStability: Number(row.prev_stability) || 0,
    nextStability: Number(row.next_stability) || 0,
    prevDueAt: String(row.prev_due_at ?? ''),
    nextDueAt: String(row.next_due_at ?? ''),
    reviewedAt: String(row.reviewed_at ?? '')
  };
}

/**
 * Flashcard state lives in the shared `studydesk.db` (SQLite WAL) next to the
 * user's Vault. Two tables only:
 * - `flashcards`: parsed card snapshot + FSRS-4.5 scheduling state
 * - `flashcard_reviews`: append-only immutable review audit log
 * Soft archival keeps history when a card disappears from the Vault; SQLite
 * triggers reject UPDATE/DELETE on the review log.
 */
export class FlashcardsStore {
  readonly dbPath: string;
  private db: DatabaseSync | null = null;

  constructor(dbPath: string) {
    this.dbPath = path.resolve(dbPath);
  }

  init(): void {
    if (this.db) return;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    const db = new DatabaseSync(this.dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS flashcards (
        id TEXT PRIMARY KEY,
        deck TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT 'basic',
        front TEXT NOT NULL DEFAULT '',
        back TEXT NOT NULL DEFAULT '',
        source_rel_path TEXT NOT NULL DEFAULT '',
        source_line INTEGER NOT NULL DEFAULT 1,
        anchor_seconds REAL,
        content_hash TEXT NOT NULL DEFAULT '',
        archived INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'new',
        stability REAL NOT NULL DEFAULT 0,
        difficulty REAL NOT NULL DEFAULT 0,
        elapsed_days REAL NOT NULL DEFAULT 0,
        scheduled_days REAL NOT NULL DEFAULT 0,
        reps INTEGER NOT NULL DEFAULT 0,
        lapses INTEGER NOT NULL DEFAULT 0,
        due_at TEXT NOT NULL,
        last_reviewed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_flashcards_due
        ON flashcards (archived, due_at);
      CREATE INDEX IF NOT EXISTS idx_flashcards_deck
        ON flashcards (deck);
      CREATE INDEX IF NOT EXISTS idx_flashcards_source
        ON flashcards (source_rel_path);

      CREATE TABLE IF NOT EXISTS flashcard_reviews (
        id TEXT PRIMARY KEY,
        card_id TEXT NOT NULL,
        rating INTEGER NOT NULL,
        elapsed_ms REAL NOT NULL DEFAULT 0,
        hesitated INTEGER NOT NULL DEFAULT 0,
        prev_stability REAL NOT NULL DEFAULT 0,
        next_stability REAL NOT NULL DEFAULT 0,
        prev_due_at TEXT NOT NULL DEFAULT '',
        next_due_at TEXT NOT NULL DEFAULT '',
        reviewed_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_flashcard_reviews_card
        ON flashcard_reviews (card_id, reviewed_at);
      CREATE INDEX IF NOT EXISTS idx_flashcard_reviews_reviewed
        ON flashcard_reviews (reviewed_at);

      CREATE TRIGGER IF NOT EXISTS flashcard_reviews_no_update
        BEFORE UPDATE ON flashcard_reviews
      BEGIN
        SELECT RAISE(ABORT, 'flashcard_reviews is append-only');
      END;
      CREATE TRIGGER IF NOT EXISTS flashcard_reviews_no_delete
        BEFORE DELETE ON flashcard_reviews
      BEGIN
        SELECT RAISE(ABORT, 'flashcard_reviews is append-only');
      END;
    `);
    db.exec('BEGIN IMMEDIATE');
    try {
      const exists = db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'flashcard_parse_map'"
        )
        .get();
      db.exec(`CREATE TABLE IF NOT EXISTS flashcard_parse_map (parse_id TEXT PRIMARY KEY, card_id TEXT NOT NULL UNIQUE);
        CREATE TABLE IF NOT EXISTS vault_migration_ops (op_id TEXT PRIMARY KEY, old_rel_path TEXT NOT NULL, new_rel_path TEXT NOT NULL, is_directory INTEGER NOT NULL, applied_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS vault_flashcard_decks (card_id TEXT PRIMARY KEY, is_explicit INTEGER NOT NULL);`);
      if (!exists)
        db.exec(
          'INSERT OR IGNORE INTO flashcard_parse_map (parse_id, card_id) SELECT id, id FROM flashcards'
        );
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      db.close();
      throw error;
    }
    this.db = db;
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
    if (!this.db) throw new Error('flashcards store is not initialized');
    return this.db;
  }

  transaction<T>(fn: () => T): T {
    const db = this.database();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw error;
    }
  }

  getCard(id: string): FlashcardRecord | null {
    const row = this.database().prepare('SELECT * FROM flashcards WHERE id = ?').get(id) as
      Row | undefined;
    return row ? rowToFlashcard(row) : null;
  }

  listCards(options: { includeArchived?: boolean } = {}): FlashcardRecord[] {
    const where = options.includeArchived ? '' : 'WHERE archived = 0';
    const rows = this.database()
      .prepare(
        `SELECT * FROM flashcards ${where}
         ORDER BY deck ASC, source_rel_path ASC, source_line ASC, id ASC`
      )
      .all() as Row[];
    return rows.map(rowToFlashcard);
  }

  countActive(): number {
    const row = this.database()
      .prepare('SELECT COUNT(*) AS count FROM flashcards WHERE archived = 0')
      .get() as Row | undefined;
    return Number(row?.count) || 0;
  }

  resolveParseId(parseId: string): string {
    const db = this.database();
    const mapped = db
      .prepare('SELECT card_id FROM flashcard_parse_map WHERE parse_id = ?')
      .get(parseId) as Row | undefined;
    if (mapped) return String(mapped.card_id);
    let id = parseId;
    while (
      db
        .prepare(
          'SELECT 1 FROM flashcards WHERE id = ? UNION ALL SELECT 1 FROM flashcard_parse_map WHERE card_id = ?'
        )
        .get(id, id)
    ) {
      id = `fc_${createHash('sha256').update(`${parseId}\0${randomUUID()}`).digest('hex').slice(0, 24)}`;
    }
    db.prepare('INSERT INTO flashcard_parse_map (parse_id, card_id) VALUES (?, ?)').run(
      parseId,
      id
    );
    return id;
  }

  setDeckExplicit(cardId: string, explicit: boolean): void {
    this.database()
      .prepare(
        'INSERT INTO vault_flashcard_decks (card_id, is_explicit) VALUES (?, ?) ON CONFLICT(card_id) DO UPDATE SET is_explicit = excluded.is_explicit'
      )
      .run(cardId, explicit ? 1 : 0);
  }

  /** Applies every Vault sync mutation (inserts, snapshot updates, soft archives) atomically. */
  applySync(operations: FlashcardsSyncOperations, nowIso: string, inTransaction = false): void {
    if (
      operations.inserts.length === 0 &&
      operations.updates.length === 0 &&
      operations.archives.length === 0
    ) {
      return;
    }
    const apply = (): void => {
      for (const card of operations.inserts) this.insertCardRow(card);
      for (const card of operations.updates) this.updateCardSnapshotRow(card, nowIso);
      for (const id of operations.archives) this.archiveCardRow(id, nowIso);
    };
    if (inTransaction) apply();
    else this.transaction(apply);
  }

  private insertCardRow(card: FlashcardRecord): void {
    this.database()
      .prepare(
        `INSERT INTO flashcards (
          id, deck, kind, front, back, source_rel_path, source_line, anchor_seconds,
          content_hash, archived, state, stability, difficulty, elapsed_days, scheduled_days,
          reps, lapses, due_at, last_reviewed_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        card.id,
        card.deck,
        card.kind,
        card.front,
        card.back,
        card.sourceRelPath,
        card.sourceLine,
        card.anchorSeconds,
        card.contentHash,
        card.archived ? 1 : 0,
        card.state,
        card.stability,
        card.difficulty,
        card.elapsedDays,
        card.scheduledDays,
        card.reps,
        card.lapses,
        card.dueAt,
        card.lastReviewedAt,
        card.createdAt,
        card.updatedAt
      );
  }

  private updateCardSnapshotRow(card: ParsedFlashcard, nowIso: string): void {
    this.database()
      .prepare(
        `UPDATE flashcards
         SET deck = ?, kind = ?, front = ?, back = ?, source_rel_path = ?, source_line = ?,
             anchor_seconds = ?, content_hash = ?, archived = 0, updated_at = ?
         WHERE id = ?`
      )
      .run(
        card.deck,
        card.kind,
        card.front,
        card.back,
        card.sourceRelPath,
        card.sourceLine,
        card.anchorSeconds,
        card.contentHash,
        nowIso,
        card.id
      );
  }

  private archiveCardRow(id: string, nowIso: string): void {
    this.database()
      .prepare('UPDATE flashcards SET archived = 1, updated_at = ? WHERE id = ? AND archived = 0')
      .run(nowIso, id);
  }

  listDueCards(nowIso: string, options: ListDueCardsOptions = {}): FlashcardRecord[] {
    const clauses = ['archived = 0', 'due_at <= ?'];
    const params: Array<string | number> = [nowIso];
    const deck = typeof options.deck === 'string' ? options.deck.trim() : '';
    if (deck) {
      clauses.push("(deck = ? OR deck LIKE ? ESCAPE '\\')");
      params.push(deck, `${escapeLike(deck)}/%`);
    }
    if (options.includeNew === false) {
      clauses.push("state <> 'new'");
    }
    let sql = `SELECT * FROM flashcards WHERE ${clauses.join(' AND ')}
               ORDER BY due_at ASC, id ASC`;
    if (typeof options.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0) {
      sql += ' LIMIT ?';
      params.push(Math.min(1000, Math.floor(options.limit)));
    }
    const rows = this.database()
      .prepare(sql)
      .all(...params) as Row[];
    return rows.map(rowToFlashcard);
  }

  applyReview(cardId: string, fsrs: FlashcardFsrsState, review: FlashcardReviewLog): void {
    const db = this.database();
    this.transaction(() => {
      const result = db
        .prepare(
          `UPDATE flashcards
           SET state = ?, stability = ?, difficulty = ?, elapsed_days = ?, scheduled_days = ?,
               reps = ?, lapses = ?, due_at = ?, last_reviewed_at = ?, updated_at = ?
           WHERE id = ? AND archived = 0`
        )
        .run(
          fsrs.state,
          fsrs.stability,
          fsrs.difficulty,
          fsrs.elapsedDays,
          fsrs.scheduledDays,
          fsrs.reps,
          fsrs.lapses,
          fsrs.dueAt,
          fsrs.lastReviewedAt,
          review.reviewedAt,
          cardId
        );
      if (Number(result.changes) === 0) {
        throw new Error('flashcard not found or archived');
      }
      db.prepare(
        `INSERT INTO flashcard_reviews (
          id, card_id, rating, elapsed_ms, hesitated, prev_stability, next_stability,
          prev_due_at, next_due_at, reviewed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        review.id,
        review.cardId,
        review.rating,
        review.elapsedMs,
        review.hesitated ? 1 : 0,
        review.prevStability,
        review.nextStability,
        review.prevDueAt,
        review.nextDueAt,
        review.reviewedAt
      );
    });
  }

  listReviewLogs(cardId?: string): FlashcardReviewLog[] {
    const db = this.database();
    const rows = cardId
      ? (db
          .prepare(
            `SELECT * FROM flashcard_reviews WHERE card_id = ?
             ORDER BY reviewed_at ASC, rowid ASC`
          )
          .all(cardId) as Row[])
      : (db
          .prepare('SELECT * FROM flashcard_reviews ORDER BY reviewed_at ASC, rowid ASC')
          .all() as Row[]);
    return rows.map(rowToReview);
  }

  getSummary(nowIso: string): FlashcardsSummary {
    const db = this.database();
    const deckRows = db
      .prepare(
        `SELECT deck,
           COUNT(*) AS total,
           SUM(CASE WHEN due_at <= ? THEN 1 ELSE 0 END) AS due,
           SUM(CASE WHEN state = 'new' THEN 1 ELSE 0 END) AS new_cards,
           SUM(CASE WHEN state = 'review' AND stability >= ? THEN 1 ELSE 0 END) AS mastered,
           SUM(CASE WHEN state = 'learning' THEN 1 ELSE 0 END) AS learning,
           SUM(CASE WHEN state = 'review' THEN 1 ELSE 0 END) AS review,
           SUM(CASE WHEN state = 'relearning' THEN 1 ELSE 0 END) AS relearning
         FROM flashcards
         WHERE archived = 0
         GROUP BY deck
         ORDER BY deck ASC`
      )
      .all(nowIso, MASTERED_STABILITY_DAYS) as Row[];
    const archivedRow = db
      .prepare('SELECT COUNT(*) AS count FROM flashcards WHERE archived = 1')
      .get() as Row | undefined;

    const decks: FlashcardDeckSummary[] = deckRows.map((row) => ({
      deck: String(row.deck ?? ''),
      total: Number(row.total) || 0,
      due: Number(row.due) || 0,
      newCount: Number(row.new_cards) || 0,
      mastered: Number(row.mastered) || 0,
      learning: Number(row.learning) || 0,
      review: Number(row.review) || 0,
      relearning: Number(row.relearning) || 0
    }));
    const summary: FlashcardsSummary = {
      total: 0,
      dueToday: 0,
      newCards: 0,
      mastered: 0,
      learning: 0,
      review: 0,
      relearning: 0,
      archived: Number(archivedRow?.count) || 0,
      decks
    };
    for (const deck of decks) {
      summary.total += deck.total;
      summary.dueToday += deck.due;
      summary.newCards += deck.newCount;
      summary.mastered += deck.mastered;
      summary.learning += deck.learning;
      summary.review += deck.review;
      summary.relearning += deck.relearning;
    }
    return summary;
  }
}
