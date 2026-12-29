import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VaultWorkspace } from '../../src/entities/notes/vaultWorkspace';
import { getVaultBoundTaskId } from '../../src/entities/notes/vaultBoundTask';
import { VaultPublishLock } from '../../src/entities/notes/vaultPublishLock';
import { frontmatterCodec } from '../../src/entities/notes/frontmatterCodec';
import * as assets from '../../src/entities/notes/vaultAssetMigrator';
import { VaultRelPathMigration } from '../../src/entities/notes/vaultRelPathMigration';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function setup(status = 'draft', active = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-security-'));
  roots.push(root);
  const p = (rel: string) => path.join(root, rel);
  for (const dir of ['notes/A', 'notes/B/sub', 'private', 'drafts'])
    fs.mkdirSync(p(dir), { recursive: true });
  const draftsDir = p('drafts');
  const protection = new VaultPublishLock({
    draftsDir,
    getTaskStatus: () => status,
    hasActiveRun: () => active,
    getBoundTaskId: (rel) => getVaultBoundTaskId(root, rel)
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
        resolveExistingFile: (rel) => (fs.existsSync(p(rel)) ? fs.readFileSync(p(rel)) : null),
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
  return { root, p, workspace, protection };
}
import { VaultSaveQueue } from '../../src/renderer/src/modules/vault/vaultSaveQueue';
it('observes ordinary reference definitions', async () => {
  const { p, workspace: w } = setup();
  fs.writeFileSync(p('notes/shared.md'), 'outside');
  fs.writeFileSync(p('notes/A/n.md'), '[x][id]\n\n[id]: ../shared.md\n');
  const req = { sourceRelPath: 'notes/A', targetParentRelPath: 'notes/B/sub' };
  const pre = await w.preflightMove(req);
  const move = await w.move(req);
  expect(pre.ok && pre.allowed).toBe(false);
  expect(move.ok).toBe(false);
});
it('observes concurrent flush', async () => {
  let done!: () => void;
  const wait = new Promise<void>((r) => (done = r));
  const q = new VaultSaveQueue({
    save: async (req) => {
      await wait;
      return {
        ok: true,
        sha256: 'new',
        relPath: req.relPath,
        unchanged: false,
        mtimeMs: 0,
        opId: 'x'
      };
    }
  });
  for (const tabId of ['a', 'b'])
    q.register({ tabId, body: '', vaultId: 'v', relPath: tabId + '.md', sha256: 'old' });
  q.update('b', 'busy');
  const all = q.flushAll();
  q.update('a', 'fresh');
  done();
  expect(await all).toBe(true);
  expect(q.hasPending()).toBe(false);
  q.remove('a');
  q.remove('b');
});
it('observes patch near limit', async () => {
  const { p, workspace: w } = setup();
  const relPath = 'notes/A/max.md';
  const prefix = '---\ntitle: t\n---\n';
  fs.writeFileSync(p(relPath), prefix + 'x'.repeat(10485760 - prefix.length - 1));
  const doc = await w.readDocument(relPath);
  if (!doc.ok) throw Error(doc.error);
  const patch = await w.patchProperties({
    relPath,
    expectedSha256: doc.document.sha256,
    operations: [{ op: 'set_scalar', key: 'title', value: 'long title' }]
  });
  expect(patch.ok).toBe(false);
  expect((await w.readDocument(relPath)).document?.sha256).toBe(doc.document.sha256);
});
it('observes CRLF move', async () => {
  const { p, workspace: w } = setup();
  const sourceRelPath = 'notes/A/line.md';
  fs.writeFileSync(p(sourceRelPath), '---\r\ntitle: t\r\n---\r\na\r\nb\r\n');
  const result = await w.move({ sourceRelPath, targetParentRelPath: 'notes/B/sub' });
  const rel = 'notes/B/sub/line.md';
  const doc = await w.readDocument(rel);
  expect(result.ok).toBe(true);
  expect(fs.readFileSync(p(rel), 'utf8')).toBe('---\r\ntitle: t\r\n---\r\na\r\nb\r\n');
  expect(doc.ok && doc.document.readOnly).toBe(false);
});
it('preserves CRLF while rewriting image links', async () => {
  const { p, workspace: w } = setup();
  fs.writeFileSync(p('notes/A/img.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  fs.writeFileSync(p('notes/A/img.md'), '---\r\ntitle: t\r\n---\r\n![x](img.png)\r\n');
  const result = await w.move({
    sourceRelPath: 'notes/A/img.md',
    targetParentRelPath: 'notes/B/sub'
  });
  expect(result.ok).toBe(true);
  expect(fs.readFileSync(p('notes/B/sub/img.md'), 'utf8')).toBe(
    '---\r\ntitle: t\r\n---\r\n![x](assets/img.png)\r\n'
  );
  const doc = await w.readDocument('notes/B/sub/img.md');
  expect(doc.ok && doc.document.readOnly).toBe(false);
});

function intent(p: (rel: string) => string, target: string): void {
  fs.mkdirSync(p('drafts/publish-intents'), { recursive: true });
  fs.writeFileSync(
    p('drafts/publish-intents/t.json'),
    JSON.stringify({ version: 1, taskId: 't', draftHash: 'a'.repeat(64), relPath: target })
  );
}
it('allows creation and moves with an unrelated completed intent', async () => {
  const { p, workspace } = setup('distilled');
  fs.writeFileSync(p('notes/A/old.md'), 'old');
  intent(p, 'notes/B/other.md');
  expect((await workspace.createNote({ parentRelPath: 'notes/A', name: 'new.md' })).ok).toBe(true);
  expect(
    (await workspace.move({ sourceRelPath: 'notes/A/old.md', targetParentRelPath: 'notes/B/sub' }))
      .ok
  ).toBe(true);
});
it('blocks actual reserved paths and ancestors', async () => {
  const { p, protection, workspace } = setup('draft', true);
  intent(p, 'notes/B/sub/reserved.md');
  expect(protection.inspectReservedTarget('notes/B/sub/reserved.md').locked).toBe(true);
  expect(protection.inspectReservedTarget('notes/B/sub').locked).toBe(true);
  expect(
    (await workspace.createNote({ parentRelPath: 'notes/B/sub', name: 'reserved.md' })).ok
  ).toBe(false);
  fs.writeFileSync(p('notes/A/reserved.md'), 'note');
  const move = await workspace.preflightMove({
    sourceRelPath: 'notes/A/reserved.md',
    targetParentRelPath: 'notes/B/sub'
  });
  expect(move.ok && move.allowed).toBe(false);
});
it('does not lock an existing file when binding reads fail', () => {
  const { p, protection } = setup('distilled');
  fs.writeFileSync(p('notes/A/existing.md'), 'text');
  intent(p, 'notes/B/other.md');
  const original = fs.readFileSync;
  vi.spyOn(fs, 'readFileSync').mockImplementation(((
    file: fs.PathOrFileDescriptor,
    ...args: unknown[]
  ) => {
    if (String(file) === fs.realpathSync(p('notes/A/existing.md'))) {
      const error = new Error('I/O error') as NodeJS.ErrnoException;
      error.code = 'EIO';
      throw error;
    }
    return (original as (...args: unknown[]) => unknown)(file, ...args);
  }) as typeof fs.readFileSync);
  expect(protection.inspectPathProtection('notes/A/existing.md')).toEqual({
    locked: false,
    state: 'none'
  });
});
it('permits internal literal wiki links and task checkboxes', async () => {
  const { p, workspace } = setup();
  fs.writeFileSync(p('notes/A/plain.md'), 'plain');
  fs.writeFileSync(p('notes/A/100%.md'), 'percent');
  fs.writeFileSync(
    p('notes/A/n.md'),
    '[[plain.md]]\n[[100%.md]]\n- [ ] todo\n- [x] done\n* [X] done\n1. [ ] item\n'
  );
  const result = await workspace.preflightMove({
    sourceRelPath: 'notes/A',
    targetParentRelPath: 'notes/B/sub'
  });
  expect(result.ok && result.allowed, JSON.stringify(result)).toBe(true);
});
it('permits moving an AI pre-organized directory with timestamps and internal assets', async () => {
  const { p, workspace } = setup();
  fs.mkdirSync(p('notes/A/assets'), { recursive: true });
  fs.writeFileSync(
    p('notes/A/assets/table.png'),
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1])
  );
  fs.writeFileSync(
    p('notes/A/课程安排-AI预整理.md'),
    [
      '# 课程安排',
      '- [0:00] 开场',
      '- [1:00] 环境安装',
      '- [1:26] 学习路线 [待证] [1]',
      '',
      '![课程表](assets/table.png)'
    ].join('\n')
  );
  const req = { sourceRelPath: 'notes/A', targetParentRelPath: 'notes/B/sub' };
  const pre = await workspace.preflightMove(req);
  expect(pre.ok && pre.allowed, JSON.stringify(pre)).toBe(true);
  const move = await workspace.move(req);
  expect(move.ok).toBe(true);
  expect(fs.existsSync(p('notes/B/sub/A/课程安排-AI预整理.md'))).toBe(true);
  expect(fs.existsSync(p('notes/B/sub/A/assets/table.png'))).toBe(true);
});
