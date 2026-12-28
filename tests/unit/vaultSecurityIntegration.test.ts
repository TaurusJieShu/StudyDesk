import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VaultWorkspace } from '../../src/entities/notes/vaultWorkspace';
import { VaultPublishLock } from '../../src/entities/notes/vaultPublishLock';
import { frontmatterCodec } from '../../src/entities/notes/frontmatterCodec';
import * as assets from '../../src/entities/notes/vaultAssetMigrator';
import { readSafeRegularFile } from '../../src/entities/notes/safeFileRead';
import { IMAGE_ASSET_MAX_BYTES } from '../../src/shared/assetBudgets';
import { VaultRelPathMigration } from '../../src/entities/notes/vaultRelPathMigration';
import { FlashcardsService } from '../../src/plugins/flashcards/service';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-security-'));
  roots.push(root);
  const p = (rel: string) => path.join(root, rel);
  for (const dir of ['notes/A', 'notes/B/sub', 'private', 'drafts'])
    fs.mkdirSync(p(dir), { recursive: true });
  const draftsDir = p('drafts');
  const protection = new VaultPublishLock({
    draftsDir,
    getTaskStatus: () => 'draft',
    hasPendingRun: () => false
  });
  const relPathMigration = new VaultRelPathMigration(p('db.sqlite'));
  const assetMigrator = {
    ...assets,
    planMarkdownAssetMigration: ({
      markdown,
      sourceRelPath,
      targetRelPath
    }: {
      markdown: string;
      sourceRelPath: string;
      targetRelPath: string;
    }) =>
      assets.planMarkdownAssetMigration({
        body: markdown,
        sourceNoteRelPath: sourceRelPath,
        targetNoteRelPath: targetRelPath,
        resolveExistingFile: (rel) => {
          if (!rel.startsWith('notes/')) return null;
          const read = readSafeRegularFile(p(rel), {
            maxBytes: IMAGE_ASSET_MAX_BYTES,
            root
          });
          return read.ok && assets.isImageFile(rel, read.data) ? read.data : null;
        },
        probeExistingFile: (rel) => assets.probeVaultAssetTarget(root, rel),
        existingTargetAssets: {}
      })
  };
  const workspace = new VaultWorkspace({
    getVaultRoot: () => root,
    draftsDir,
    codec: frontmatterCodec,
    protection,
    relPathMigration,
    assetMigrator,
    systemActions: { trashItem: async () => {}, revealInFileManager: async () => {} }
  });
  return { root, p, workspace };
}
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
it('blocks private assets and forged bindings and preserves mixed-EOL read-only state', async () => {
  const { p, workspace: w } = setup();
  expect(
    (
      await w.createNote({
        parentRelPath: 'notes/A',
        name: 'bound',
        initialBody: '---\nstudydesk: note\ndistill_task_id: fake\n---\nx'
      })
    ).ok
  ).toBe(false);
  fs.writeFileSync(p('private/secret.md'), 'private :: answer');
  fs.writeFileSync(p('notes/A/n.md'), '![x](../../private/secret.md)');
  expect(
    (await w.move({ sourceRelPath: 'notes/A/n.md', targetParentRelPath: 'notes/B/sub' })).ok
  ).toBe(false);
  expect(fs.existsSync(p('notes/B/sub/assets/secret.md'))).toBe(false);
  fs.writeFileSync(p('notes/A/mixed.md'), 'foo\r\nbar\n');
  expect((await w.readDocument('notes/A/mixed.md')).document?.readOnly).toBe(true);
});
it('keeps flashcard identity and review progress across image migration, copying independent bytes', async () => {
  const { root, p, workspace: w } = setup();
  fs.writeFileSync(p('notes/A/card.md'), '---\n# ![x](card.png)\n---\n![Q](card.png) :: answer');
  fs.writeFileSync(p('notes/A/card.png'), png);
  const cards = new FlashcardsService({ dbPath: p('db.sqlite') });
  try {
    cards.syncFromVault(root);
    const card = cards.listCards()[0]!;
    expect(card).toBeDefined();
    cards.submitReview({ cardId: card.id, rating: 3 });
    const movedResult = await w.move({
      sourceRelPath: 'notes/A/card.md',
      targetParentRelPath: 'notes/B/sub'
    });
    expect(movedResult, JSON.stringify(movedResult)).toMatchObject({ ok: true });
    expect(fs.statSync(p('notes/A/card.png')).ino).not.toBe(
      fs.statSync(p('notes/B/sub/assets/card.png')).ino
    );
    expect(fs.readFileSync(p('notes/B/sub/card.md'), 'utf8')).toContain('# ![x](card.png)');
    cards.syncFromVault(root);
    const moved = cards.listCards()[0]!;
    expect(moved.id).toBe(card.id);
    expect(moved.reps).toBe(1);
    expect(cards.listReviewLogs()).toHaveLength(1);
  } finally {
    cards.close();
  }
});
it('preserves the source when a committed destination disappears before recovery', async () => {
  const { p, workspace: w } = setup();
  fs.writeFileSync(p('notes/A/lost.md'), 'only copy');
  const original = fs.unlinkSync;
  const spy = vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
    if (String(file).endsWith('/A/lost.md')) throw new Error('interrupted');
    return original(file);
  });
  const moved = await w.move({
    sourceRelPath: 'notes/A/lost.md',
    targetParentRelPath: 'notes/B/sub'
  });
  spy.mockRestore();
  expect(moved).toMatchObject({ ok: false, code: 'partial' });
  fs.unlinkSync(p('notes/B/sub/lost.md'));
  expect((await w.recoverPendingMoveJournals()).status).toBe('partial');
  expect(fs.readFileSync(p('notes/A/lost.md'), 'utf8')).toBe('only copy');
});
it('blocks a directory move that changes an external relative reference', async () => {
  const { p, workspace: w } = setup();
  fs.writeFileSync(p('notes/shared.png'), png);
  fs.writeFileSync(p('notes/A/n.md'), '![x](../shared.png)');
  const result = await w.preflightMove({
    sourceRelPath: 'notes/A',
    targetParentRelPath: 'notes/B/sub'
  });
  expect(result.ok && result.allowed).toBe(false);
  if (result.ok && !result.allowed) {
    expect(result.blockers).toEqual([
      '跨目录引用失效：n.md 中的「../shared.png」指向目录外部，移动后会失效'
    ]);
  }
});

it('moves a directory containing missing images and code-like bracket calls', async () => {
  const { p, workspace: w } = setup();
  fs.mkdirSync(p('notes/A/assets'), { recursive: true });
  fs.writeFileSync(p('notes/A/assets/real.png'), png);
  const body = [
    '# 数据操作实现',
    '',
    '```python',
    'layers[0](x)',
    'tensors[i](j)',
    '```',
    '',
    '![旧图](assets/missing.png)',
    '![真实](assets/real.png)',
    '普通文本 [x](y) 与 [[尚未创建的笔记]]。'
  ].join('\n');
  fs.writeFileSync(p('notes/A/数据操作实现-AI预整理.md'), body);
  const req = { sourceRelPath: 'notes/A', targetParentRelPath: 'notes/B/sub' };
  const pre = await w.preflightMove(req);
  expect(pre.ok && pre.allowed, JSON.stringify(pre)).toBe(true);
  const moved = await w.move({ ...req, opId: 'missing-dir-move' });
  expect(moved.ok, JSON.stringify(moved)).toBe(true);
  expect(fs.readFileSync(p('notes/B/sub/A/数据操作实现-AI预整理.md'), 'utf8')).toBe(body);
  expect(fs.existsSync(p('notes/B/sub/A/assets/missing.png'))).toBe(false);
  expect(fs.readFileSync(p('notes/B/sub/A/assets/real.png'))).toEqual(png);
});

it('moves a single note with missing relative images without creating fake assets', async () => {
  const { p, workspace: w } = setup();
  const body = '![旧图](assets/missing.png)\n![旧图2](../old.png)\n普通文本 [x](y)\n';
  fs.writeFileSync(p('notes/A/n.md'), body);
  const result = await w.move({
    sourceRelPath: 'notes/A/n.md',
    targetParentRelPath: 'notes/B/sub',
    opId: 'missing-note-move'
  });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  expect(fs.readFileSync(p('notes/B/sub/n.md'), 'utf8')).toBe(body);
  expect(fs.existsSync(p('notes/B/sub/assets'))).toBe(false);
});

it('blocks symlink reference targets for directory and single-note moves', async () => {
  const { p, workspace: w } = setup();
  fs.mkdirSync(p('notes/A/assets'), { recursive: true });
  fs.writeFileSync(p('notes/A/assets/real.png'), png);
  fs.symlinkSync(p('notes/A/assets/real.png'), p('notes/link.png'));
  fs.writeFileSync(p('notes/A/dir-note.md'), '![x](../link.png)\n');
  const dirPre = await w.preflightMove({
    sourceRelPath: 'notes/A',
    targetParentRelPath: 'notes/B/sub'
  });
  expect(dirPre.ok && dirPre.allowed).toBe(false);
  if (dirPre.ok && !dirPre.allowed) {
    expect(dirPre.blockers).toEqual([
      '相对引用不安全：dir-note.md 中的「../link.png」指向符号链接'
    ]);
  }
  fs.symlinkSync(p('notes/A/assets/real.png'), p('notes/A/link.png'));
  fs.writeFileSync(p('notes/A/single.md'), '![x](link.png)\n');
  const single = await w.move({
    sourceRelPath: 'notes/A/single.md',
    targetParentRelPath: 'notes/B/sub',
    opId: 'symlink-note-move'
  });
  expect(single.ok).toBe(false);
  if (!single.ok) {
    expect(single.blockers ?? []).toEqual([
      '图片引用不安全：single.md 中的「link.png」指向符号链接'
    ]);
  }
  expect(fs.existsSync(p('notes/A/single.md'))).toBe(true);
});

it('rejects case aliases and blocks deletion of a directory containing a generated map', async () => {
  const { p, workspace: w } = setup();
  fs.writeFileSync(p('notes/A/bound.md'), 'protected');
  if (fs.existsSync(p('NOTES/A/bound.md'))) {
    expect((await w.readDocument('NOTES/A/bound.md')).ok).toBe(false);
  }
  fs.writeFileSync(p('notes/A/_MOC.md'), 'generated');
  expect((await w.trash({ relPath: 'notes/A' })).ok).toBe(false);
  expect(fs.existsSync(p('notes/A/_MOC.md'))).toBe(true);
});

it('retains the committed assets directory when recovery rolls forward', async () => {
  const { p, workspace: w } = setup();
  fs.writeFileSync(p('notes/A/image.md'), '![Q](card.png)');
  fs.writeFileSync(p('notes/A/card.png'), png);
  const original = fs.unlinkSync;
  const spy = vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
    if (String(file).endsWith('/A/image.md')) throw new Error('interrupted');
    return original(file);
  });
  const moved = await w.move({
    sourceRelPath: 'notes/A/image.md',
    targetParentRelPath: 'notes/B/sub'
  });
  spy.mockRestore();
  expect(moved).toMatchObject({ ok: false, code: 'partial' });
  expect((await w.recoverPendingMoveJournals()).status).toBe('ok');
  expect(fs.readFileSync(p('notes/B/sub/assets/card.png'))).toEqual(png);
  expect(fs.existsSync(p('notes/A/image.md'))).toBe(false);
});
