import { DatabaseSync } from 'node:sqlite';
import {
  deriveDeckFromPath,
  normalizeFront,
  stableCardId,
  parseFlashcardsFromMarkdown
} from '../../plugins/flashcards/parser';
import { extractMarkdownReferences, applyOffsetReplacements } from './vaultAssetMigrator';
import { FlashcardsStore } from '../../plugins/flashcards/store';
import type { FlashcardKind } from '../../shared/flashcards';
import type { VaultRelPathMigrationPort, VaultRelPathMigrationResult } from './vaultWorkspacePorts';

type Row = Record<string, unknown>;

/** Migrates database references without ever changing a card's identity or review log. */
export class VaultRelPathMigration implements VaultRelPathMigrationPort {
  constructor(private readonly dbPath: string) {}

  hasAppliedOp(
    opId: string,
    expected?: { oldRelPath: string; newRelPath: string; isDirectory: boolean }
  ): boolean {
    if (!opId) return false;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(this.dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 2000');
      const row = db
        .prepare(
          'SELECT old_rel_path, new_rel_path, is_directory FROM vault_migration_ops WHERE op_id = ?'
        )
        .get(opId) as Row | undefined;
      if (
        row &&
        expected &&
        (row.old_rel_path !== expected.oldRelPath ||
          row.new_rel_path !== expected.newRelPath ||
          Number(row.is_directory) !== Number(expected.isDirectory))
      )
        throw new Error('Migration operation parameters do not match');
      return Boolean(row);
    } finally {
      db?.close();
    }
  }

  migrateRelPath(params: {
    oldRelPath: string;
    newRelPath: string;
    isDirectory: boolean;
    opId: string;
    beforeContent?: string;
    afterContent?: string;
  }): VaultRelPathMigrationResult {
    let db: DatabaseSync | undefined;
    let inTransaction = false;
    try {
      const { oldRelPath, newRelPath, isDirectory, opId } = params;
      if (
        !opId ||
        !oldRelPath ||
        !newRelPath ||
        [oldRelPath, newRelPath].some(
          (p) =>
            p.startsWith('/') ||
            p.endsWith('/') ||
            p.includes('\\') ||
            p.split('/').some((s) => !s || s === '.' || s === '..')
        )
      ) {
        throw new Error('Invalid migration path or operation ID');
      }
      // Initialize the shared schema and its one-time legacy backfill before opening the migration transaction.
      const store = new FlashcardsStore(this.dbPath);
      store.init();
      store.close();
      db = new DatabaseSync(this.dbPath);
      db.exec('PRAGMA busy_timeout = 2000; BEGIN IMMEDIATE');
      inTransaction = true;
      const applied = db
        .prepare(
          'SELECT old_rel_path, new_rel_path, is_directory FROM vault_migration_ops WHERE op_id = ?'
        )
        .get(opId) as Row | undefined;
      if (
        applied &&
        (applied.old_rel_path !== oldRelPath ||
          applied.new_rel_path !== newRelPath ||
          Number(applied.is_directory) !== Number(isDirectory))
      )
        throw new Error('Migration operation parameters do not match');
      if (applied) {
        db.exec('COMMIT');
        inTransaction = false;
        return { ok: true };
      }
      const predicate = (column: string): string =>
        isDirectory
          ? `(${column} = ? OR substr(${column}, 1, length(?) + 1) = ? || '/')`
          : `${column} = ?`;
      const args = isDirectory ? [oldRelPath, oldRelPath, oldRelPath] : [oldRelPath];
      const rows = db
        .prepare(
          `SELECT f.*, m.parse_id, d.is_explicit FROM flashcards f LEFT JOIN flashcard_parse_map m ON m.card_id = f.id LEFT JOIN vault_flashcard_decks d ON d.card_id = f.id WHERE ${predicate('f.source_rel_path')}`
        )
        .all(...args) as Row[];
      const remapped = new Map<string, string>();
      if (params.beforeContent !== undefined || params.afterContent !== undefined) {
        if (isDirectory || params.beforeContent === undefined || params.afterContent === undefined)
          throw new Error('Both contents are required for a single note migration');
        const before = parseFlashcardsFromMarkdown(params.beforeContent, oldRelPath);
        const after = parseFlashcardsFromMarkdown(params.afterContent, newRelPath);
        const structure = (text: string): string => {
          const refs = extractMarkdownReferences(text).filter(
            (r) => r.kind === 'image' || r.kind === 'embed'
          );
          return applyOffsetReplacements(
            text,
            refs.map((r) => ({ start: r.start, end: r.end, text: '<image>' }))
          );
        };
        const signature = (card: (typeof before)[number]) =>
          JSON.stringify([card.kind, structure(card.front), structure(card.back), card.sourceLine]);
        if (
          before.length !== after.length ||
          before.some((card, i) => signature(card) !== signature(after[i]!))
        )
          throw new Error('Cannot uniquely pair flashcards after content rewrite');
        const signatures = before.map(signature);
        if (new Set(signatures).size !== signatures.length)
          throw new Error('Ambiguous flashcard pairing');
        before.forEach((card, i) => remapped.set(card.id, after[i]!.id));
        if (rows.some((row) => !remapped.has(String(row.parse_id ?? ''))))
          throw new Error('Existing flashcard has no matching old parse ID');
      }
      const targets = new Set<string>();
      const plans = rows.map((row) => {
        const oldSource = String(row.source_rel_path);
        const newSource = newRelPath + oldSource.slice(oldRelPath.length);
        const oldParse = String(row.parse_id ?? '');
        if (
          params.beforeContent === undefined &&
          [String(row.front), String(row.back)].some((text) =>
            extractMarkdownReferences(text).some((ref) => ref.kind !== 'wikilink')
          )
        )
          throw new Error('Image flashcard migration requires beforeContent and afterContent');
        if (!oldParse) throw new Error(`Missing parse mapping for ${String(row.id)}`);
        const suffix = /(~(?:[2-9]|[1-9]\d+))$/.exec(oldParse)?.[1] ?? '';
        const nextParse =
          remapped.get(oldParse) ??
          stableCardId(newSource, row.kind as FlashcardKind, normalizeFront(String(row.front))) +
            suffix;
        const existing = db!
          .prepare('SELECT card_id FROM flashcard_parse_map WHERE parse_id = ?')
          .get(nextParse) as Row | undefined;
        if ((existing && String(existing.card_id) !== String(row.id)) || targets.has(nextParse)) {
          throw new Error(`Flashcard parse ID collision: ${nextParse}`);
        }
        targets.add(nextParse);
        const explicit =
          row.is_explicit == null
            ? String(row.deck) !== deriveDeckFromPath(oldSource)
            : Number(row.is_explicit) === 1;
        return {
          id: String(row.id),
          oldParse,
          nextParse,
          newSource,
          deck: explicit ? String(row.deck) : deriveDeckFromPath(newSource)
        };
      });
      const remove = db.prepare(
        'DELETE FROM flashcard_parse_map WHERE parse_id = ? AND card_id = ?'
      );
      const insert = db.prepare(
        'INSERT INTO flashcard_parse_map (parse_id, card_id) VALUES (?, ?)'
      );
      const update = db.prepare('UPDATE flashcards SET source_rel_path = ?, deck = ? WHERE id = ?');
      for (const plan of plans) remove.run(plan.oldParse, plan.id);
      for (const plan of plans) {
        insert.run(plan.nextParse, plan.id);
        update.run(plan.newSource, plan.deck, plan.id);
      }
      if (
        db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lesson_notes'")
          .get()
      ) {
        db.prepare(
          `UPDATE lesson_notes SET vault_rel_path = ? || substr(vault_rel_path, length(?) + 1) WHERE ${predicate('vault_rel_path')}`
        ).run(newRelPath, oldRelPath, ...args);
      }
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'study_desk_items'").get()) {
        db.prepare(
          `UPDATE study_desk_items SET note_rel_path = ? || substr(note_rel_path, length(?) + 1) WHERE ${predicate('note_rel_path')}`
        ).run(newRelPath, oldRelPath, ...args);
      }
      db.prepare(
        'INSERT INTO vault_migration_ops (op_id, old_rel_path, new_rel_path, is_directory, applied_at) VALUES (?, ?, ?, ?, ?)'
      ).run(opId, oldRelPath, newRelPath, isDirectory ? 1 : 0, new Date().toISOString());
      db.exec('COMMIT');
      inTransaction = false;
      return { ok: true };
    } catch (error) {
      if (inTransaction) db?.exec('ROLLBACK');
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      db?.close();
    }
  }
}
