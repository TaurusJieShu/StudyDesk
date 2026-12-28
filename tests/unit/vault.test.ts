import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { parseVaultArg, resolveVaultPath } from '../../src/entities/vault/resolveVaultPath';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

let tmpRoot: string;
let vault: NotesVault;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-notes-'));
  vault = new NotesVault(path.join(tmpRoot, 'vault'));
  vault.init();
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('resolveVaultPath', () => {
  it('prefers explicit arg, then env, then config, then ~/StudyDeskNotes', () => {
    const base = { homeDir: '/Users/example', config: { vaultPath: '/cfg/vault' } };
    expect(
      resolveVaultPath({ ...base, explicit: '/cli/vault', env: { STUDYDESK_VAULT: '/env/vault' } })
    ).toBe(path.resolve('/cli/vault'));
    expect(resolveVaultPath({ ...base, env: { STUDYDESK_VAULT: '/env/vault' } })).toBe(
      path.resolve('/env/vault')
    );
    expect(resolveVaultPath(base)).toBe(path.resolve('/cfg/vault'));
    expect(resolveVaultPath({ homeDir: '/Users/example' })).toBe(
      path.resolve('/Users/example/StudyDeskNotes')
    );
  });

  it('expands ~/ against the home directory', () => {
    expect(resolveVaultPath({ homeDir: '/Users/example', explicit: '~/Notes/学习台' })).toBe(
      path.resolve('/Users/example/Notes/学习台')
    );
  });

  it('parses --vault= and --vault value forms', () => {
    expect(parseVaultArg(['electron', '.', '--vault=/tmp/a'])).toBe('/tmp/a');
    expect(parseVaultArg(['electron', '.', '--vault', '/tmp/b'])).toBe('/tmp/b');
    expect(parseVaultArg(['electron', '.'])).toBeNull();
  });
});

describe('NotesVault', () => {
  it('composes finished notes under notes/<subject>/<course>/<lesson>-预习|-复习.md', () => {
    const preview = vault.writeNote({
      subject: '数据结构',
      course: '数据结构（第 3 版）',
      lesson: '12.2 二叉树的中序遍历',
      kind: 'preview',
      body: '# 12.2 二叉树的中序遍历 · 预习\n\n## 一页树\n\n内容',
      sourceMaterial: '2026-12-24 素材包'
    });
    expect(preview.ok).toBe(true);
    expect(preview.path).toBe('notes/数据结构/数据结构（第 3 版）/12.2 二叉树的中序遍历-预习.md');
    expect(preview.bytes).toBeGreaterThan(100);

    const abs = path.join(vault.root, ...preview.path!.split('/'));
    const markdown = fs.readFileSync(abs, 'utf8');
    expect(markdown).toMatch(/^---\n/);
    expect(markdown).toContain('studydesk: note');
    expect(markdown).toContain('kind: "预习"');
    expect(markdown).toContain('subject: "数据结构"');
    expect(markdown).toContain('course: "数据结构（第 3 版）"');
    expect(markdown).toContain('lesson: "12.2 二叉树的中序遍历"');
    expect(markdown).toContain('organized_by: "agent"');
    expect(markdown).toContain('source_material: "2026-12-24 素材包"');
    expect(markdown).toContain('# 12.2 二叉树的中序遍历 · 预习');
    expect(markdown).not.toMatch(/cards\/|assets\/2026-12-24|老师原话/);
  });

  it('does not overwrite an existing finished note unless overwrite is explicit', () => {
    const base = {
      subject: '数据结构',
      course: '数据结构（第 3 版）',
      lesson: '12.2 二叉树的中序遍历',
      kind: 'review' as const
    };
    const first = vault.writeNote({ ...base, body: '# 第一版\n\n原文' });
    expect(first.ok).toBe(true);
    const second = vault.writeNote({ ...base, body: '# 第二版\n\n覆盖' });
    expect(second.ok).toBe(false);
    expect(second.error?.startsWith('exists')).toBe(true);
    const abs = path.join(vault.root, ...first.path!.split('/'));
    expect(fs.readFileSync(abs, 'utf8')).toContain('# 第一版');

    const third = vault.writeNote({ ...base, body: '# 第二版\n\n覆盖', overwrite: true });
    expect(third.ok).toBe(true);
    expect(fs.readFileSync(abs, 'utf8')).toContain('# 第二版');
  });

  it('rejects empty bodies, unsafe asset paths and non-images', () => {
    expect(
      vault.writeNote({
        subject: '数据结构',
        course: '课程',
        lesson: '讲次',
        kind: 'preview',
        body: '   \n  '
      }).ok
    ).toBe(false);
    expect(() => vault.noteRelPath('..', '课程', '讲次', 'preview')).toThrow();
    expect(vault.noteRelPath('数据结构', '课程', '../逃逸', 'review')).not.toContain('..');
    expect(() => vault.validateNoteRelPath('notes/../secret.md')).toThrow();
    expect(() => vault.validateNoteRelPath('cards/2026-12-24/a.md')).toThrow();
    expect(
      vault.writeNoteAsset({
        subject: '数据结构',
        course: '课程',
        assetPath: '../evil.png',
        buffer: TINY_PNG
      }).ok
    ).toBe(false);
    expect(
      vault.writeNoteAsset({
        subject: '数据结构',
        course: '课程',
        assetPath: 'note.txt',
        buffer: TINY_PNG
      }).ok
    ).toBe(false);
  });

  it('writes note assets next to the notes and returns a link relative to the note file', () => {
    const result = vault.writeNoteAsset({
      subject: '数据结构',
      course: '数据结构（第 3 版）',
      assetPath: '12.2 二叉树的中序遍历/遍历示例.png',
      buffer: TINY_PNG
    });
    expect(result.ok).toBe(true);
    expect(result.path).toBe(
      'notes/数据结构/数据结构（第 3 版）/assets/12.2 二叉树的中序遍历/遍历示例.png'
    );
    expect(result.link).toBe('assets/12.2 二叉树的中序遍历/遍历示例.png');
    const abs = path.join(vault.root, ...result.path!.split('/'));
    expect(fs.readFileSync(abs).equals(TINY_PNG)).toBe(true);

    const again = vault.writeNoteAsset({
      subject: '数据结构',
      course: '数据结构（第 3 版）',
      assetPath: '12.2 二叉树的中序遍历/遍历示例.png',
      buffer: TINY_PNG
    });
    expect(again.ok).toBe(false);
    expect(again.error?.startsWith('exists')).toBe(true);

    const flat = vault.writeNoteAsset({
      subject: '数据结构',
      course: '数据结构（第 3 版）',
      assetPath: 'cover.png',
      buffer: TINY_PNG
    });
    expect(flat.link).toBe('assets/cover.png');
    expect(
      vault.writeNoteAsset({
        subject: '数据结构',
        course: '数据结构（第 3 版）',
        assetPath: 'big.png',
        buffer: Buffer.alloc(8 * 1024 * 1024 + 1)
      }).ok
    ).toBe(false);
  });

  it('lists finished notes for the UI, including files written directly by Obsidian or an Agent', () => {
    vault.writeNote({
      subject: '数据结构',
      course: '数据结构（第 3 版）',
      lesson: '12.2 二叉树的中序遍历',
      kind: 'preview',
      body: '# 中序遍历 · 预习\n\n正文'
    });
    vault.writeNote({
      subject: '数据结构',
      course: '数据结构（第 3 版）',
      lesson: '12.2 二叉树的中序遍历',
      kind: 'review',
      body: '# 中序遍历 · 复习\n\n正文'
    });
    const directDir = path.join(vault.root, 'notes', '算法', '手写课程');
    fs.mkdirSync(directDir, { recursive: true });
    fs.writeFileSync(path.join(directDir, '第 1 讲-预习.md'), '# 手写笔记\n\n---\nkind: 预习\n');
    fs.mkdirSync(path.join(vault.root, 'notes', '算法', '手写课程', 'assets'), {
      recursive: true
    });
    fs.writeFileSync(
      path.join(vault.root, 'notes', '算法', '手写课程', 'assets', 'x.png'),
      TINY_PNG
    );
    fs.writeFileSync(path.join(vault.root, 'notes', '算法', '手写课程', 'ignore.txt'), 'x');

    const notes = vault.listNotes();
    expect(notes).toHaveLength(3);
    expect(notes.map((note) => note.relPath).sort()).toEqual(
      [
        'notes/算法/手写课程/第 1 讲-预习.md',
        'notes/数据结构/数据结构（第 3 版）/12.2 二叉树的中序遍历-预习.md',
        'notes/数据结构/数据结构（第 3 版）/12.2 二叉树的中序遍历-复习.md'
      ].sort()
    );
    const preview = notes.find(
      (note) => note.relPath.endsWith('-预习.md') && note.subject === '数据结构'
    );
    expect(preview).toMatchObject({
      kind: 'preview',
      subject: '数据结构',
      course: '数据结构（第 3 版）',
      title: '中序遍历 · 预习'
    });
    const review = notes.find((note) => note.relPath.endsWith('-复习.md'));
    expect(review?.kind).toBe('review');
    const direct = notes.find((note) => note.subject === '算法');
    expect(direct?.kind).toBe('preview');
    expect(direct?.title).toBe('手写笔记');
  });
});
