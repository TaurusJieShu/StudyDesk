import { describe, expect, it } from 'vitest';
import type { VaultTreeNode } from '../../src/shared/vaultWorkspace';
import {
  ancestorFolderPaths,
  collectFolderPaths,
  filterTreeNodes,
  flattenVisibleTree,
  sortTreeNodes,
  summarizeMoveBlockers,
  validateLocalDragDrop
} from '../../src/renderer/src/modules/vault/vaultTreeState';
const file = (relPath: string, updatedAt?: string): VaultTreeNode => ({
  kind: 'file',
  relPath,
  name: relPath.split('/').at(-1)!,
  parentRelPath: relPath.split('/').slice(0, -1).join('/'),
  scope: relPath.startsWith('notes/') ? 'managed_notes' : 'vault_outside',
  updatedAt
});
const folder = (relPath: string, children: VaultTreeNode[] = []): VaultTreeNode => ({
  ...file(relPath),
  kind: 'folder',
  scope: relPath === 'notes' || relPath.startsWith('notes/') ? 'managed_notes' : 'vault_outside',
  children
});
const tree = [
  folder('notes', [
    folder('notes/课程', [file('notes/课程/笔记10.md'), file('notes/课程/笔记2.md')]),
    folder('notes/assets', [file('notes/assets/image.png')]),
    file('notes/_MOC.md')
  ]),
  folder('私人', [file('私人/Idea.md')])
];
describe('vault tree state', () => {
  it('sorts folders first, recursively and numerically, in both name directions', () => {
    const nodes = [file('z'), folder('b'), file('a10'), file('a2'), folder('a')];
    expect(sortTreeNodes(nodes, 'name-asc').map((n) => n.name)).toEqual([
      'a',
      'b',
      'a2',
      'a10',
      'z'
    ]);
    expect(sortTreeNodes(nodes, 'name-desc').map((n) => n.name)).toEqual([
      'b',
      'a',
      'z',
      'a10',
      'a2'
    ]);
    expect(nodes[0]?.name).toBe('z');
  });
  it('sorts by modification time and keeps folders ahead of files', () => {
    const nodes = [file('new', '2026-01-02'), folder('dir'), file('old', '2025-01-01')];
    expect(sortTreeNodes(nodes, 'mtime-desc').map((n) => n.name)).toEqual(['dir', 'new', 'old']);
    expect(sortTreeNodes(nodes, 'mtime-asc').map((n) => n.name)).toEqual(['dir', 'old', 'new']);
  });
  it('filters assets by default and retains matching paths with ancestors', () => {
    expect(
      collectFolderPaths(filterTreeNodes(tree, '', { showAssets: false }).nodes)
    ).not.toContain('notes/assets');
    expect(collectFolderPaths(filterTreeNodes(tree, '', { showAssets: true }).nodes)).toContain(
      'notes/assets'
    );
    const result = filterTreeNodes(tree, '笔记2', { showAssets: false });
    expect(result.matchCount).toBe(1);
    expect(result.autoExpandPaths).toEqual(['notes', 'notes/课程']);
    expect(
      flattenVisibleTree(result.nodes, new Set(result.autoExpandPaths)).map((r) => r.node.relPath)
    ).toEqual(['notes', 'notes/课程', 'notes/课程/笔记2.md']);
    expect(filterTreeNodes(tree, 'IDEA', { showAssets: false }).matchCount).toBe(1);
    expect(filterTreeNodes(tree, 'image', { showAssets: false }).matchCount).toBe(0);
  });
  it('collects folders and flattens only expanded rows in navigation order', () => {
    const all = collectFolderPaths(tree);
    expect(all).toEqual(['notes', 'notes/课程', 'notes/assets', '私人']);
    expect(ancestorFolderPaths('notes/课程/笔记2.md')).toEqual(['notes', 'notes/课程']);
    expect(flattenVisibleTree(tree, new Set()).map((r) => r.node.relPath)).toEqual([
      'notes',
      '私人'
    ]);
    const rows = flattenVisibleTree(tree, new Set(all));
    expect(rows.find((r) => r.node.name === '笔记2.md')?.depth).toBe(2);
    expect(rows.map((r) => r.node.relPath).indexOf('notes/课程/笔记2.md')).toBeGreaterThan(
      rows.map((r) => r.node.relPath).indexOf('notes/课程')
    );
  });
  it('rejects self, descendants, same parent, boundary, assets and generated files', () => {
    const source = folder('notes/课程');
    for (const target of [
      'notes/课程',
      'notes/课程/子目录',
      'notes',
      '私人',
      'notes/assets',
      'notes/assets/sub'
    ])
      expect(validateLocalDragDrop(source, target).allowed).toBe(false);
    expect(validateLocalDragDrop(file('notes/_MOC.md'), 'notes/课程').allowed).toBe(false);
    expect(validateLocalDragDrop(file('私人/Idea.md'), 'notes').reason).toContain('受管笔记');
    expect(validateLocalDragDrop(file('notes/课程/笔记2.md'), 'notes/其他').allowed).toBe(true);
    expect(validateLocalDragDrop(file('私人/Idea.md'), '').allowed).toBe(true);
  });
  it('summarizes move blockers into a concise Chinese notice', () => {
    const blockers = Array.from(
      { length: 20 },
      (_, index) =>
        `跨目录引用失效：课程${index}-AI预整理.md 中的「../shared.png」指向目录外部，移动后会失效`
    );
    const summary = summarizeMoveBlockers(blockers);
    expect(summary).toContain('移动被阻止：有 20 处跨目录引用失效');
    expect(summary).toContain('（如 ');
    expect(summary.match(/指向目录外部，移动后会失效/g) ?? []).toHaveLength(2);
    expect(summary.length).toBeLessThan(240);
    expect(summarizeMoveBlockers([])).toBe('移动被阻止：路径受保护或冲突');
    expect(summarizeMoveBlockers(['目标已存在'])).toBe('移动被阻止：目标已存在');
    expect(summarizeMoveBlockers(['目录包含隐藏项: notes/A/.DS_Store'])).toBe(
      '移动被阻止：目录包含隐藏项: notes/A/.DS_Store'
    );
    expect(
      summarizeMoveBlockers([
        '跨目录引用失效：数据操作实现-AI预整理.md 中的「../shared.png」指向目录外部，移动后会失效',
        '相对引用不安全：m.md 中的「../link.png」指向符号链接'
      ])
    ).toBe(
      '移动被阻止：数据操作实现-AI预整理.md 中的「../shared.png」指向目录外部，移动后会失效；m.md 中的「../link.png」指向符号链接'
    );
  });
});
