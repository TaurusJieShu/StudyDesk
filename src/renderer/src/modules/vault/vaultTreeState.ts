import type { VaultTreeNode } from '../../../../shared/vaultWorkspace';

export type TreeSortMode = 'name-asc' | 'name-desc' | 'mtime-desc' | 'mtime-asc';
export type VisibleTreeRow = { node: VaultTreeNode; depth: number };
const compareName = (a: VaultTreeNode, b: VaultTreeNode): number =>
  a.name.localeCompare(b.name, 'zh-CN', { numeric: true });

export function sortTreeNodes(nodes: VaultTreeNode[], sortMode: TreeSortMode): VaultTreeNode[] {
  return nodes
    .map((node) =>
      node.kind === 'folder' && node.children
        ? { ...node, children: sortTreeNodes(node.children, sortMode) }
        : node
    )
    .sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
      if (sortMode === 'name-asc') return compareName(a, b);
      if (sortMode === 'name-desc') return -compareName(a, b);
      const aTime = Date.parse(a.updatedAt ?? '') || 0;
      const bTime = Date.parse(b.updatedAt ?? '') || 0;
      return (sortMode === 'mtime-asc' ? aTime - bTime : bTime - aTime) || compareName(a, b);
    });
}

export function ancestorFolderPaths(relPath: string): string[] {
  const parts = relPath.split('/').filter(Boolean);
  return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join('/'));
}
export function collectFolderPaths(nodes: VaultTreeNode[]): string[] {
  return nodes.flatMap((node) =>
    node.kind === 'folder' ? [node.relPath, ...collectFolderPaths(node.children ?? [])] : []
  );
}
export function filterTreeNodes(
  nodes: VaultTreeNode[],
  query: string,
  { showAssets }: { showAssets: boolean }
): {
  nodes: VaultTreeNode[];
  autoExpandPaths: string[];
  matchCount: number;
} {
  const needle = query.trim().toLocaleLowerCase();
  const expanded = new Set<string>();
  let matchCount = 0;
  const visit = (items: VaultTreeNode[]): VaultTreeNode[] =>
    items.flatMap((node) => {
      if (!showAssets && node.kind === 'folder' && node.name.toLocaleLowerCase() === 'assets')
        return [];
      const children = node.kind === 'folder' ? visit(node.children ?? []) : [];
      const matches =
        Boolean(needle) &&
        (node.name.toLocaleLowerCase().includes(needle) ||
          node.relPath.toLocaleLowerCase().includes(needle));
      if (matches) {
        matchCount++;
        ancestorFolderPaths(node.relPath).forEach((path) => expanded.add(path));
      }
      if (needle && !matches && children.length === 0) return [];
      return [node.kind === 'folder' ? { ...node, children } : node];
    });
  return { nodes: visit(nodes), autoExpandPaths: [...expanded], matchCount };
}
export function validateLocalDragDrop(
  source: VaultTreeNode,
  targetFolderRelPath: string
): { allowed: boolean; reason?: string } {
  if (source.isGeneratedMoc || source.name === '_MOC.md')
    return { allowed: false, reason: '生成的 _MOC.md 不能移动' };
  if (targetFolderRelPath.split('/').some((part) => part.toLocaleLowerCase() === 'assets'))
    return { allowed: false, reason: '不能移入 assets 目录' };
  if (
    source.relPath === targetFolderRelPath ||
    (source.kind === 'folder' && targetFolderRelPath.startsWith(`${source.relPath}/`))
  )
    return { allowed: false, reason: '不能移入自身或其子目录' };
  if (source.parentRelPath === targetFolderRelPath)
    return { allowed: false, reason: '已经位于此目录' };
  const targetManaged = targetFolderRelPath === 'notes' || targetFolderRelPath.startsWith('notes/');
  if ((source.scope === 'managed_notes') !== targetManaged)
    return { allowed: false, reason: '暂不支持将 notes/ 内的受管笔记移出或移入外部目录' };
  return { allowed: true };
}

const MOVE_REFERENCE_BLOCKER_GROUPS = [
  { prefix: '跨目录引用失效：', label: '跨目录引用失效' },
  { prefix: '图片引用无法改写：', label: '图片引用无法改写' },
  { prefix: '相对引用越界：', label: '相对引用越界' },
  { prefix: '相对引用不安全：', label: '相对引用不安全' },
  { prefix: '图片引用越界：', label: '图片引用越界' },
  { prefix: '图片引用不安全：', label: '图片引用不安全' }
] as const;

function compactText(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

export function summarizeMoveBlockers(blockers: string[], maxExamples = 2): string {
  const unique = [...new Set(blockers.map((blocker) => blocker.trim()).filter(Boolean))];
  if (unique.length === 0) return '移动被阻止：路径受保护或冲突';
  const sections: string[] = [];
  const handled = new Set<string>();
  for (const group of MOVE_REFERENCE_BLOCKER_GROUPS) {
    const matched = unique.filter((blocker) => blocker.startsWith(group.prefix));
    if (matched.length === 0) continue;
    for (const blocker of matched) handled.add(blocker);
    if (matched.length === 1) {
      sections.push(matched[0]!.slice(group.prefix.length));
      continue;
    }
    const examples = matched
      .slice(0, maxExamples)
      .map((blocker) => compactText(blocker.slice(group.prefix.length), 80))
      .join('；');
    sections.push(`有 ${matched.length} 处${group.label}${examples ? `（如 ${examples}）` : ''}`);
  }
  const other = unique.filter((blocker) => !handled.has(blocker));
  if (other.length > 0) {
    const shown = other.slice(0, maxExamples).map((blocker) => compactText(blocker, 80));
    const more = other.length > shown.length ? ` 等 ${other.length} 项` : '';
    sections.push(`${shown.join('；')}${more}`);
  }
  return `移动被阻止：${sections.join('；')}`;
}

export function flattenVisibleTree(
  nodes: VaultTreeNode[],
  expandedSet: ReadonlySet<string>
): VisibleTreeRow[] {
  const visit = (items: VaultTreeNode[], depth: number): VisibleTreeRow[] =>
    items.flatMap((node) => [
      { node, depth },
      ...(node.kind === 'folder' && expandedSet.has(node.relPath)
        ? visit(node.children ?? [], depth + 1)
        : [])
    ]);
  return visit(nodes, 0);
}
