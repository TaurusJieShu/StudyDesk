import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { FlashcardsService } from '../../src/plugins/flashcards/service';
import { VaultRelPathMigration } from '../../src/entities/notes/vaultRelPathMigration';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-migration-'));
  roots.push(root);
  const vault = path.join(root, 'vault');
  fs.mkdirSync(vault);
  const dbPath = path.join(root, 'studydesk.db');
  const service = new FlashcardsService({ dbPath, now: () => new Date('2026-01-01T00:00:00Z') });
  const migration = new VaultRelPathMigration(dbPath);
  const write = (rel: string, text: string) => {
    const file = path.join(vault, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  const move = (oldRelPath: string, newRelPath: string, opId: string, isDirectory = false) => {
    const result = migration.migrateRelPath({ oldRelPath, newRelPath, opId, isDirectory });
    if (result.ok) {
      const target = path.join(vault, newRelPath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.renameSync(path.join(vault, oldRelPath), target);
    }
    return result;
  };
  return { vault, dbPath, service, migration, write, move };
}

describe('vault flashcard path migration', () => {
  it('preserves identity and reviews across image destination rewrites', () => {
    const f = fixture();
    try {
      const oldRelPath = 'notes/a/card.md',
        newRelPath = 'notes/b/card.md';
      const beforeContent = '![Q](card.png) :: answer',
        afterContent = '![Q](assets/card.png) :: answer';
      f.write(oldRelPath, beforeContent);
      f.service.syncFromVault(f.vault);
      const card = f.service.listCards()[0]!;
      expect(f.service.submitReview({ cardId: card.id, rating: 3 }).ok).toBe(true);
      const logs = f.service.listReviewLogs();
      const due = f.service.getCard(card.id)?.dueAt;
      expect(
        f.migration.migrateRelPath({
          oldRelPath,
          newRelPath,
          isDirectory: false,
          opId: 'image-move',
          beforeContent,
          afterContent
        })
      ).toEqual({ ok: true });
      fs.unlinkSync(path.join(f.vault, oldRelPath));
      f.write(newRelPath, afterContent);
      f.service.syncFromVault(f.vault);
      expect(f.service.listCards()).toHaveLength(1);
      expect(f.service.getCard(card.id)).toMatchObject({
        reps: 1,
        dueAt: due,
        front: '![Q](assets/card.png)'
      });
      expect(f.service.listReviewLogs()).toEqual(logs);
      expect(
        f.migration.migrateRelPath({
          oldRelPath,
          newRelPath: 'notes/else.md',
          isDirectory: false,
          opId: 'image-move'
        }).ok
      ).toBe(false);
    } finally {
      f.service.close();
    }
  });
  it('preserves reviews, scheduling and duplicate order while old path reuse gets a new identity', () => {
    const f = fixture();
    try {
      const a = 'notes/a/one.md',
        b = 'notes/b/two.md';
      f.write(a, 'same :: first\nsame :: second\n');
      f.service.syncFromVault(f.vault);
      const before = f.service.listCards().sort((x, y) => x.sourceLine - y.sourceLine);
      for (const card of before)
        expect(f.service.submitReview({ cardId: card.id, rating: 3 }).ok).toBe(true);
      const reviewed = before.map((c) => f.service.getCard(c.id));
      const logs = f.service.listReviewLogs();
      expect(f.move(a, b, 'move')).toEqual({ ok: true });
      f.service.syncFromVault(f.vault, { file: b });
      f.service.syncFromVault(f.vault);
      const moved = f.service.listCards().sort((x, y) => x.sourceLine - y.sourceLine);
      expect(moved.map((c) => c.id)).toEqual(before.map((c) => c.id));
      expect(moved.map((c) => [c.reps, c.dueAt, c.stability])).toEqual(
        reviewed.map((c) => [c?.reps, c?.dueAt, c?.stability])
      );
      expect(f.service.listReviewLogs()).toEqual(logs);
      expect(moved.map((c) => c.deck)).toEqual(['b', 'b']);
      f.write(a, 'same :: a new answer\n');
      f.service.syncFromVault(f.vault, { file: a });
      const fresh = f.service.listCards().find((c) => c.sourceRelPath === a)!;
      expect(before.map((c) => c.id)).not.toContain(fresh.id);
      expect(f.service.listReviewLogs(fresh.id)).toEqual([]);
      fs.unlinkSync(path.join(f.vault, a));
      f.service.syncFromVault(f.vault, { file: a });
      expect(
        f.migration.migrateRelPath({
          oldRelPath: b,
          newRelPath: a,
          isDirectory: false,
          opId: 'collision'
        }).ok
      ).toBe(false);
      expect(f.service.getCard(before[0]!.id)?.sourceRelPath).toBe(b);
      expect(f.service.listReviewLogs()).toEqual(logs);
    } finally {
      f.service.close();
    }
  });
  it('preserves double-digit duplicate ordinals and backfills legacy cards once', () => {
    const f = fixture();
    try {
      const a = 'notes/a/legacy.md',
        b = 'notes/b/legacy.md';
      f.write(a, Array.from({ length: 12 }, (_, i) => `repeat :: answer ${i}\n`).join(''));
      f.service.syncFromVault(f.vault);
      const ids = f.service
        .listCards()
        .sort((x, y) => x.sourceLine - y.sourceLine)
        .map((c) => c.id);
      f.service.close();
      const db = new DatabaseSync(f.dbPath);
      db.exec('DROP TABLE flashcard_parse_map');
      db.close();
      f.service.configure({ dbPath: f.dbPath });
      expect(f.move(a, b, 'legacy')).toEqual({ ok: true });
      f.service.syncFromVault(f.vault);
      expect(
        f.service
          .listCards()
          .sort((x, y) => x.sourceLine - y.sourceLine)
          .map((c) => c.id)
      ).toEqual(ids);
      f.service.close();
      f.service.configure({ dbPath: f.dbPath });
      f.service.syncFromVault(f.vault);
      expect(f.service.listCards()).toHaveLength(12);
    } finally {
      f.service.close();
    }
  });
  it('handles a round trip and preserves explicit decks equal to the old path-derived deck', () => {
    const f = fixture();
    try {
      const a = 'notes/a/one.md',
        b = 'notes/b/two.md';
      f.write(a, '#flashcards/a\nquestion :: answer\n');
      f.service.syncFromVault(f.vault);
      const card = f.service.listCards()[0]!;
      f.service.submitReview({ cardId: card.id, rating: 3 });
      expect(f.move(a, b, 'out')).toEqual({ ok: true });
      expect(f.service.getCard(card.id)?.deck).toBe('a');
      expect(f.move(b, a, 'back')).toEqual({ ok: true });
      f.service.syncFromVault(f.vault);
      expect(f.service.listCards()[0]?.id).toBe(card.id);
      expect(f.service.getCard(card.id)?.reps).toBe(1);
    } finally {
      f.service.close();
    }
  });
  it('moves exact directory segments and lesson paths and replays op IDs idempotently', () => {
    const f = fixture();
    try {
      f.write('notes/a/b/x%_.md', 'one :: 1\n');
      f.write('notes/a/b/sub/_.md', 'two :: 2\n');
      f.write('notes/a/b2/x.md', 'three :: 3\n');
      f.write('notes/a/bX/x.md', 'four :: 4\n');
      f.service.syncFromVault(f.vault);
      const db = new DatabaseSync(f.dbPath);
      db.exec(
        "CREATE TABLE lesson_notes (lesson_key TEXT PRIMARY KEY, vault_rel_path TEXT); INSERT INTO lesson_notes VALUES ('a','notes/a/b/x%_.md'), ('b','notes/a/b2/x.md')"
      );
      db.exec(`CREATE TABLE study_desk_items (id TEXT PRIMARY KEY, note_rel_path TEXT, task_id TEXT, pack_id TEXT, distilled_at TEXT, source_key TEXT, hidden INTEGER);
        INSERT INTO study_desk_items VALUES
          ('visible', 'notes/a/b/x%_.md', 't1', 'p1', 'done', 's1', 0),
          ('hidden', 'notes/a/b/sub/_.md', 't2', 'p2', 'done', 's2', 1),
          ('other', 'notes/a/b2/x.md', 't3', 'p3', 'done', 's3', 0)`);
      expect(f.move('notes/a/b', 'notes/z/new', 'dir', true)).toEqual({ ok: true });
      expect(db.prepare('SELECT note_rel_path, task_id, pack_id, distilled_at, source_key FROM study_desk_items ORDER BY id').all()).toEqual([
        { note_rel_path: 'notes/z/new/sub/_.md', task_id: 't2', pack_id: 'p2', distilled_at: 'done', source_key: 's2' },
        { note_rel_path: 'notes/a/b2/x.md', task_id: 't3', pack_id: 'p3', distilled_at: 'done', source_key: 's3' },
        { note_rel_path: 'notes/z/new/x%_.md', task_id: 't1', pack_id: 'p1', distilled_at: 'done', source_key: 's1' }
      ]);

      expect(
        f.migration.migrateRelPath({
          oldRelPath: 'notes/a/b',
          newRelPath: 'notes/z/new',
          isDirectory: true,
          opId: 'dir'
        })
      ).toEqual({ ok: true });
      expect(
        db
          .prepare('SELECT * FROM lesson_notes ORDER BY lesson_key')
          .all()
          .map((r) => r.vault_rel_path)
      ).toEqual(['notes/z/new/x%_.md', 'notes/a/b2/x.md']);
      expect(
        f.service
          .listCards()
          .map((c) => c.sourceRelPath)
          .sort()
      ).toEqual(
        ['notes/a/b2/x.md', 'notes/a/bX/x.md', 'notes/z/new/sub/_.md', 'notes/z/new/x%_.md'].sort()
      );
      db.close();
    } finally {
      f.service.close();
    }
  });
  it('rolls back all references on an archived target collision', () => {
    const f = fixture();
    try {
      const a = 'notes/a/one.md',
        b = 'notes/b/two.md';
      f.write(a, 'same :: one\n');
      f.write(b, 'same :: two\n');
      f.service.syncFromVault(f.vault);
      fs.unlinkSync(path.join(f.vault, b));
      f.service.syncFromVault(f.vault, { file: b });
      const db = new DatabaseSync(f.dbPath);
      db.exec(
        `CREATE TABLE lesson_notes (vault_rel_path TEXT); INSERT INTO lesson_notes VALUES ('${a}')`
      );
      const before = db.prepare('SELECT * FROM flashcard_parse_map ORDER BY parse_id').all();
      expect(
        f.migration.migrateRelPath({
          oldRelPath: a,
          newRelPath: b,
          opId: 'bad',
          isDirectory: false
        })
      ).toMatchObject({ ok: false });
      expect(db.prepare('SELECT * FROM flashcard_parse_map ORDER BY parse_id').all()).toEqual(
        before
      );
      expect(db.prepare('SELECT * FROM lesson_notes').get()?.vault_rel_path).toBe(a);
      expect(db.prepare('SELECT COUNT(*) AS n FROM vault_migration_ops').get()?.n).toBe(0);
      db.close();
    } finally {
      f.service.close();
    }
  });
  it('reports hasAppliedOp only for committed operations and returns false before commit or after rollback', () => {
    const f = fixture();
    try {
      const a = 'notes/a/one.md',
        b = 'notes/b/two.md',
        c = 'notes/c/three.md';
      expect(f.migration.hasAppliedOp('committed')).toBe(false);
      expect(f.migration.hasAppliedOp('')).toBe(false);

      f.write(a, 'same :: one\n');
      f.write(b, 'same :: two\n');
      f.service.syncFromVault(f.vault);
      fs.unlinkSync(path.join(f.vault, b));
      f.service.syncFromVault(f.vault, { file: b });

      expect(
        f.migration.migrateRelPath({
          oldRelPath: a,
          newRelPath: b,
          opId: 'rolled-back',
          isDirectory: false
        }).ok
      ).toBe(false);
      expect(f.migration.hasAppliedOp('rolled-back')).toBe(false);
      expect(f.migration.hasAppliedOp('committed')).toBe(false);

      expect(f.move(a, c, 'committed')).toEqual({ ok: true });
      expect(f.migration.hasAppliedOp('committed')).toBe(true);
      expect(f.migration.hasAppliedOp('rolled-back')).toBe(false);
      expect(f.migration.hasAppliedOp('never-seen')).toBe(false);
      expect(new VaultRelPathMigration(f.dbPath).hasAppliedOp('committed')).toBe(true);
    } finally {
      f.service.close();
    }
  });
});
