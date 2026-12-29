import { useEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent, KeyboardEvent as ReactKeyboardEvent } from 'react';
import type {
  VaultMovePreflightResult,
  VaultSearchNoteHit,
  VaultTreeNode
} from '../../../../shared/vaultWorkspace';
import {
  ancestorFolderPaths,
  filterTreeNodes,
  flattenVisibleTree,
  sortTreeNodes,
  summarizeMoveBlockers,
  validateLocalDragDrop
} from './vaultTreeState';
import { VaultTreeContextMenu } from './VaultTreeContextMenu';
import { isImeKeyEvent } from '../../ui/TaskMaterialDrawer';
import {
  ChevronRightIcon,
  CloseIcon,
  FileTextIcon,
  FilterIcon,
  FolderIcon,
  FolderOpenIcon,
  NewFolderIcon,
  NewNoteIcon,
  SearchIcon,
  SidebarCollapseIcon,
  TextSearchIcon
} from './VaultIcons';
import '../../styles/vault-tree.css';

export interface VaultFileTreeProps {
  vaultRootName: string;
  rootNodes: VaultTreeNode[];
  activeRelPath: string | null;
  incomplete?: boolean;
  warning?: string;
  width: number;
  onCollapse: () => void;
  searchMode: 'tree' | 'content';
  searchQuery: string;
  onSearchQueryChange: (query: string) => void;
  onSearchModeChange: (mode: 'tree' | 'content') => void;
  contentSearchHits?: VaultSearchNoteHit[];
  contentSearchLoading?: boolean;
  dragEnabled?: boolean;
  onPreflightMove: (
    sourceRelPath: string,
    targetParentRelPath: string
  ) => Promise<VaultMovePreflightResult>;
  onOpenFile: (relPath: string, options?: { newTab?: boolean }) => void;
  onCreateNote: (parentRelPath: string, name: string) => void | Promise<void>;
  onCreateFolder: (parentRelPath: string, name: string) => void | Promise<void>;
  onRename: (relPath: string, newName: string) => void | Promise<void>;
  onMove: (sourceRelPath: string, targetParentRelPath: string) => void | Promise<void>;
  onTrash: (relPath: string) => void | Promise<void>;
  onOpenInObsidian?: (relPath: string) => void;
  onReveal: (relPath: string) => void | Promise<void>;
}

type Edit = { kind: 'note' | 'folder' | 'rename'; parent: string; path?: string; value: string };

const protectedNode = (node: VaultTreeNode) =>
  node.relPath === 'notes' || node.isGeneratedMoc || node.name === '_MOC.md';

export function resolveVisibleFocusPath(
  visiblePaths: readonly string[],
  focusPath: string | null,
  activeRelPath: string | null
): string | null {
  if (visiblePaths.length === 0) return null;
  if (focusPath && visiblePaths.includes(focusPath)) return focusPath;
  if (activeRelPath && visiblePaths.includes(activeRelPath)) return activeRelPath;
  return visiblePaths[0] ?? null;
}

export interface TreeDropHighlight {
  path: string;
  allowed: boolean;
  reason?: string;
}

export function sameTreeDropHighlight(
  prev: TreeDropHighlight | null,
  next: TreeDropHighlight
): boolean {
  return Boolean(
    prev &&
      prev.path === next.path &&
      prev.allowed === next.allowed &&
      prev.reason === next.reason
  );
}

export function VaultFileTree(props: VaultFileTreeProps) {
  const { rootNodes, activeRelPath, searchMode, searchQuery } = props;
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set(['notes', ...(activeRelPath ? ancestorFolderPaths(activeRelPath) : [])])
  );
  const [edit, setEdit] = useState<Edit | null>(null);
  const [menu, setMenu] = useState<{ node: VaultTreeNode; x: number; y: number } | null>(null);
  const [drag, setDrag] = useState<VaultTreeNode | null>(null);
  const [drop, setDrop] = useState<{ path: string; allowed: boolean; reason?: string } | null>(
    null
  );
  const [message, setMessage] = useState('');
  const [focusPath, setFocusPath] = useState<string | null>(null);
  const composingRef = useRef(false);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverPath = useRef<string | null>(null);
  const rowRefs = useRef(new Map<string, HTMLDivElement>());

  useEffect(() => {
    if (activeRelPath)
      setExpanded((old) => new Set([...old, ...ancestorFolderPaths(activeRelPath)]));
  }, [activeRelPath]);

  useEffect(
    () => () => {
      if (hoverTimer.current) clearTimeout(hoverTimer.current);
    },
    []
  );

  const filtered = useMemo(
    () =>
      filterTreeNodes(
        sortTreeNodes(rootNodes, 'name-asc'),
        searchMode === 'tree' ? searchQuery : '',
        { showAssets: false }
      ),
    [rootNodes, searchMode, searchQuery]
  );
  const visibleExpanded = useMemo(
    () => new Set([...expanded, ...filtered.autoExpandPaths]),
    [expanded, filtered.autoExpandPaths]
  );
  const rows = useMemo(
    () => flattenVisibleTree(filtered.nodes, visibleExpanded),
    [filtered.nodes, visibleExpanded]
  );
  const visiblePaths = useMemo(() => rows.map((row) => row.node.relPath), [rows]);
  const effectiveFocusPath = useMemo(
    () => resolveVisibleFocusPath(visiblePaths, focusPath, activeRelPath),
    [visiblePaths, focusPath, activeRelPath]
  );
  useEffect(() => {
    if (effectiveFocusPath !== focusPath) setFocusPath(effectiveFocusPath);
  }, [effectiveFocusPath, focusPath]);

  const toggle = (path: string) =>
    setExpanded((old) => {
      const next = new Set(old);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  const startCreate = (kind: 'note' | 'folder', parent = '') => {
    setExpanded((old) => new Set([...old, parent]));
    setEdit({ kind, parent, value: '' });
  };
  const startRename = (node: VaultTreeNode) => {
    if (!protectedNode(node))
      setEdit({ kind: 'rename', parent: node.parentRelPath, path: node.relPath, value: node.name });
  };
  const submit = () => {
    if (!edit) return;
    const name = edit.value.trim();
    setEdit(null);
    if (!name) return;
    const action =
      edit.kind === 'rename'
        ? props.onRename(edit.path!, name)
        : edit.kind === 'note'
          ? props.onCreateNote(edit.parent, name)
          : props.onCreateFolder(edit.parent, name);
    Promise.resolve(action).catch((error: unknown) => setMessage(String(error)));
  };
  const input = (depth: number) => (
    <div className="vault-tree-edit" style={{ paddingLeft: 8 + depth * 14 }}>
      <input
        autoFocus
        tabIndex={0}
        aria-label={edit?.kind === 'rename' ? '重命名' : '新建名称'}
        value={edit?.value ?? ''}
        onChange={(event) => setEdit((old) => old && { ...old, value: event.target.value })}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={() => {
          composingRef.current = false;
        }}
        onKeyDown={(event) => {
          if (event.defaultPrevented || composingRef.current || isImeKeyEvent(event)) {
            if (event.key === 'Escape' && (composingRef.current || isImeKeyEvent(event))) {
              event.stopPropagation();
            }
            return;
          }
          if (event.key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            submit();
          }
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            setEdit(null);
          }
        }}
        onBlur={() => {
          if (composingRef.current) {
            setEdit(null);
            return;
          }
          submit();
        }}
      />
    </div>
  );
  const focus = (path: string) => {
    setFocusPath(path);
    rowRefs.current.get(path)?.focus();
  };
  const keyDown = (event: ReactKeyboardEvent, node: VaultTreeNode) => {
    if (event.defaultPrevented || isImeKeyEvent(event)) return;
    const index = rows.findIndex((row) => row.node.relPath === node.relPath);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = rows[index + (event.key === 'ArrowDown' ? 1 : -1)];
      if (next) focus(next.node.relPath);
    } else if (event.key === 'ArrowRight' && node.kind === 'folder') {
      event.preventDefault();
      if (!visibleExpanded.has(node.relPath)) setExpanded((old) => new Set([...old, node.relPath]));
      else if (rows[index + 1]?.depth === (rows[index]?.depth ?? 0) + 1)
        focus(rows[index + 1]!.node.relPath);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      if (
        node.kind === 'folder' &&
        visibleExpanded.has(node.relPath) &&
        !filtered.autoExpandPaths.includes(node.relPath)
      )
        toggle(node.relPath);
      else if (node.parentRelPath) focus(node.parentRelPath);
    } else if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
      event.preventDefault();
      if (node.kind === 'file') props.onOpenFile(node.relPath);
      else toggle(node.relPath);
    } else if (event.key === 'F2') {
      event.preventDefault();
      startRename(node);
    }
  };
  const clearHover = () => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
    hoverTimer.current = null;
    hoverPath.current = null;
  };
  const dragOver = (event: DragEvent, path: string) => {
    if (!drag || props.dragEnabled === false) return;
    event.preventDefault();
    event.stopPropagation();
    const result = validateLocalDragDrop(drag, path);
    event.dataTransfer.dropEffect = result.allowed ? 'move' : 'none';
    const nextDrop: TreeDropHighlight = {
      path,
      allowed: result.allowed,
      ...(result.reason !== undefined ? { reason: result.reason } : {})
    };
    setDrop((prev) => (sameTreeDropHighlight(prev, nextDrop) ? prev : nextDrop));
    if (result.allowed && hoverPath.current !== path) {
      clearHover();
      hoverPath.current = path;
      hoverTimer.current = setTimeout(() => setExpanded((old) => new Set([...old, path])), 500);
    } else if (!result.allowed) clearHover();
  };
  const doDrop = async (event: DragEvent, path: string) => {
    event.preventDefault();
    event.stopPropagation();
    clearHover();
    const source = drag;
    setDrag(null);
    setDrop(null);
    if (!source || props.dragEnabled === false) return;
    const local = validateLocalDragDrop(source, path);
    if (!local.allowed) {
      setMessage(local.reason ?? '无法移动');
      return;
    }
    try {
      const plan = await props.onPreflightMove(source.relPath, path);
      if (!plan.ok) {
        setMessage(plan.error);
        return;
      }
      if (!plan.allowed) {
        setMessage(summarizeMoveBlockers(plan.blockers));
        return;
      }
      await props.onMove(source.relPath, path);
      if (plan.warnings.length) setMessage(plan.warnings.join('；'));
    } catch (error) {
      setMessage(String(error));
    }
  };
  const searchModeLabel = searchMode === 'tree' ? '切换到全文搜索' : '切换到文件名筛选';

  return (
    <aside
      className="vault-tree"
      aria-label={`${props.vaultRootName} 文件树`}
      style={{ width: Math.max(240, Math.min(360, props.width)) }}
    >
      <div className="vault-tree-toolbar">
        <div className="vault-tree-search">
          <SearchIcon className="vault-tree-search-icon" size={14} />
          <input
            value={searchQuery}
            placeholder={searchMode === 'tree' ? '筛选文件名' : '搜索全文'}
            aria-label={searchMode === 'tree' ? '筛选文件名' : '搜索全文'}
            onChange={(event) => props.onSearchQueryChange(event.target.value)}
          />
          {searchQuery ? (
            <button
              type="button"
              className="vault-tree-search-clear"
              aria-label="清除搜索"
              title="清除搜索"
              onClick={() => props.onSearchQueryChange('')}
            >
              <CloseIcon size={12} />
            </button>
          ) : null}
          <button
            type="button"
            className="vault-tree-search-toggle"
            aria-label={searchModeLabel}
            title={searchModeLabel}
            aria-pressed={searchMode === 'content'}
            onClick={() => props.onSearchModeChange(searchMode === 'tree' ? 'content' : 'tree')}
          >
            {searchMode === 'tree' ? <TextSearchIcon size={14} /> : <FilterIcon size={14} />}
          </button>
        </div>
        <div className="vault-tree-actions">
          <button
            type="button"
            title="新建笔记"
            aria-label="新建笔记"
            onClick={() => startCreate('note', 'notes')}
          >
            <NewNoteIcon size={16} />
          </button>
          <button
            type="button"
            title="新建文件夹"
            aria-label="新建文件夹"
            onClick={() => startCreate('folder', 'notes')}
          >
            <NewFolderIcon size={16} />
          </button>
          <button type="button" title="收起目录" aria-label="收起目录" onClick={props.onCollapse}>
            <SidebarCollapseIcon size={16} />
          </button>
        </div>
      </div>
      <div
        className={`vault-tree-scroll${drop?.path === '' ? (drop.allowed ? ' is-root-drop' : ' is-root-forbidden') : ''}`}
        title={drop?.path === '' && !drop.allowed ? drop.reason : undefined}
        onDragOver={(event) => dragOver(event, '')}
        onDrop={(event) => void doDrop(event, '')}
      >
        {searchMode === 'content' ? (
          <div className="vault-tree-results">
            {props.contentSearchLoading ? (
              <p>正在搜索…</p>
            ) : (
              <p>{(props.contentSearchHits ?? []).length} 条结果</p>
            )}
            {(props.contentSearchHits ?? []).map((hit) => (
              <button type="button" key={hit.relPath} onClick={() => props.onOpenFile(hit.relPath)}>
                <span className="vault-tree-result-icon" aria-hidden="true">
                  <FileTextIcon size={15} />
                </span>
                <span className="vault-tree-result-body">
                  <strong>{hit.title}</strong>
                  <small>{hit.relPath}</small>
                  <span>{hit.snippet}</span>
                </span>
              </button>
            ))}
          </div>
        ) : (
          <div role="tree" aria-label="Vault 文件树">
            {searchQuery.trim() && (
              <div className="vault-tree-count">{filtered.matchCount} 条匹配</div>
            )}
            {edit && edit.parent === '' && edit.kind !== 'rename' && input(0)}
            {rows.map(({ node, depth }) => (
              <div key={node.relPath}>
                {edit?.kind === 'rename' && edit.path === node.relPath ? (
                  input(depth)
                ) : (
                  <div
                    ref={(element) => {
                      if (element) rowRefs.current.set(node.relPath, element);
                      else rowRefs.current.delete(node.relPath);
                    }}
                    role="treeitem"
                    aria-level={depth + 1}
                    aria-expanded={
                      node.kind === 'folder' ? visibleExpanded.has(node.relPath) : undefined
                    }
                    aria-selected={activeRelPath === node.relPath}
                    tabIndex={effectiveFocusPath === node.relPath ? 0 : -1}
                    className={`vault-tree-row${activeRelPath === node.relPath ? ' is-active' : ''}${drop?.path === node.relPath ? (drop.allowed ? ' is-drop' : ' is-forbidden') : ''}`}
                    style={{ paddingLeft: 8 + depth * 14 }}
                    title={
                      drop?.path === node.relPath && !drop.allowed ? drop.reason : node.relPath
                    }
                    draggable={props.dragEnabled !== false && !protectedNode(node)}
                    onFocus={() => setFocusPath(node.relPath)}
                    onKeyDown={(event) => keyDown(event, node)}
                    onClick={() =>
                      node.kind === 'folder' ? toggle(node.relPath) : props.onOpenFile(node.relPath)
                    }
                    onContextMenu={(event) => {
                      event.preventDefault();
                      setMenu({ node, x: event.clientX, y: event.clientY });
                    }}
                    onDragStart={(event) => {
                      event.stopPropagation();
                      setDrag(node);
                      event.dataTransfer.effectAllowed = 'move';
                      event.dataTransfer.setData('text/plain', node.relPath);
                    }}
                    onDragEnd={() => {
                      clearHover();
                      setDrag(null);
                      setDrop(null);
                    }}
                    onDragOver={
                      node.kind === 'folder'
                        ? (event) => dragOver(event, node.relPath)
                        : (event) => {
                            event.stopPropagation();
                            clearHover();
                            setDrop(null);
                          }
                    }
                    onDrop={
                      node.kind === 'folder'
                        ? (event) => void doDrop(event, node.relPath)
                        : (event) => event.stopPropagation()
                    }
                  >
                    <span
                      className="vault-tree-guides"
                      aria-hidden="true"
                      style={{ width: depth * 14 }}
                    />
                    <span
                      className={`vault-tree-chevron${node.kind === 'folder' && visibleExpanded.has(node.relPath) ? ' is-open' : ''}`}
                      aria-hidden="true"
                    >
                      {node.kind === 'folder' ? <ChevronRightIcon size={14} /> : null}
                    </span>
                    <span
                      className={`vault-tree-icon${node.isGeneratedMoc || node.name === '_MOC.md' ? ' is-moc' : ''}`}
                      aria-hidden="true"
                    >
                      {node.kind === 'folder' ? (
                        visibleExpanded.has(node.relPath) ? (
                          <FolderOpenIcon size={15} />
                        ) : (
                          <FolderIcon size={15} />
                        )
                      ) : (
                        <FileTextIcon size={15} />
                      )}
                    </span>
                    <span className="vault-tree-name">{node.name}</span>
                    {node.scope === 'vault_outside' && (
                      <span className="vault-tree-badge">仅本地</span>
                    )}
                  </div>
                )}
                {edit &&
                  edit.kind !== 'rename' &&
                  edit.parent === node.relPath &&
                  node.kind === 'folder' &&
                  input(depth + 1)}
              </div>
            ))}
          </div>
        )}
        {props.incomplete && (
          <div className="vault-tree-notice">
            {props.warning || '部分目录未能读取，列表可能不完整。'}
          </div>
        )}
        {message && (
          <div className="vault-tree-notice" role="status">
            <span title={message}>{message}</span>
            <button
              type="button"
              aria-label="关闭提示"
              title="关闭提示"
              onClick={() => setMessage('')}
            >
              <CloseIcon size={12} />
            </button>
          </div>
        )}
      </div>
      {menu && (
        <VaultTreeContextMenu
          node={menu.node}
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          onOpen={(newTab) => props.onOpenFile(menu.node.relPath, { newTab })}
          onCreateNote={() => startCreate('note', menu.node.relPath)}
          onCreateFolder={() => startCreate('folder', menu.node.relPath)}
          onRename={() => startRename(menu.node)}
          onReveal={() => void props.onReveal(menu.node.relPath)}
          onOpenInObsidian={props.onOpenInObsidian}
          onTrash={() => void props.onTrash(menu.node.relPath)}
        />
      )}
    </aside>
  );
}

export default VaultFileTree;
