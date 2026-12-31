import { desktopSystemLabels } from '../../../shared/shortcutLabels';
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import type { NoteSummary } from '../../../entities/notes/notesVault';
import type { VaultNoteReadResult, VaultNoteRevealResult } from '../../../shared/ipc';
import type { ModuleSurfaceMode } from '../../../shared/modules';
import type {
  VaultMovePreflightResult,
  VaultSearchNoteHit,
  VaultTreeNode,
  VaultTreeResult
} from '../../../shared/vaultWorkspace';
import { FlashcardsReviewDrawer, type FlashcardsClientApi } from '../ui/FlashcardsReviewDrawer';
import { StableActionButton } from '../ui/StableActionButton';
import { VaultFileTree } from './vault/VaultFileTree';
import {
  loadRecentNotes,
  recordRecentNote,
  renameRecentNote,
  removeRecentNote
} from './vault/vaultRecentNotes';
import { matchVaultWorkspaceShortcut } from './vault/vaultShortcuts';
import { matchesShortcutEvent } from '../../../shared/shortcutRegistry';
import { useEffectiveShortcuts } from '../features/shortcuts/effectiveShortcuts';
import { VaultEditorPane } from './vault/VaultEditorPane';
import { VaultTabBar } from './vault/VaultTabBar';
import { FlashcardIcon, PopoutWindowIcon } from './vault/VaultIcons';
import { summarizeMoveBlockers } from './vault/vaultTreeState';
import { useVaultWorkspaceHost, type VaultWorkspaceHost } from './vault/useVaultWorkspaceHost';
import {
  type VaultCloseEligibilitySnapshot,
  resolveExistingCopyParent,
  saveCopyWithStatus
} from './vault/vaultCopyRecovery';
import '../styles/vault-workspace.css';
import '../styles/vault-tree.css';

export interface VaultNotesModuleProps {
  vaultPath: string;
  active?: boolean;
  notes: NoteSummary[];
  surfaceMode: ModuleSurfaceMode;
  openRelPath?: { relPath: string; nonce: number } | null;
  newNoteRequest?: { nonce: number } | null;
  onConsumeNewNoteRequest?: () => void;
  flashcardsApi?: FlashcardsClientApi;
  onRevealPath: (targetPath: string) => void;
  onRevealNote: (relPath: string) => Promise<VaultNoteRevealResult>;
  onReadNote?: (relPath: string) => Promise<VaultNoteReadResult>;
  onCopyText?: (text: string) => Promise<boolean>;
  onToast?: (tone: 'info' | 'success' | 'error', text: string) => void;
  onDetachWindow?: () => void;
  vaultHost?: VaultWorkspaceHost;
}

const TREE_WIDTH_STORAGE_KEY = 'studydesk.vaultTreeWidth';
const TREE_COLLAPSED_STORAGE_KEY = 'studydesk.vaultTreeCollapsed';
export const FLASHCARD_DRAWER_FLUSH_FAILED_MESSAGE =
  '仍有未保存的笔记草稿，请先解决保存问题后再打开闪卡，避免读到旧稿';
const EMPTY_TREE: Extract<VaultTreeResult, { ok: true }> = {
  ok: true,
  vaultRootName: 'Vault',
  rootNodes: [],
  assetVersion: 0
};

function clampTreeWidth(width: number): number {
  return Math.max(240, Math.min(360, Math.round(width)));
}

function readStoredTreeWidth(): number {
  try {
    if (typeof window !== 'undefined') {
      const raw = window.localStorage.getItem(TREE_WIDTH_STORAGE_KEY);
      if (raw) {
        const parsed = Number(raw);
        if (Number.isFinite(parsed)) return clampTreeWidth(parsed);
      }
    }
  } catch {
    // localStorage unavailable (SSR / private mode).
  }
  return 280;
}

function readStoredTreeCollapsed(): boolean {
  try {
    if (typeof window !== 'undefined') {
      return window.localStorage.getItem(TREE_COLLAPSED_STORAGE_KEY) === '1';
    }
  } catch {
    // ignore storage errors
  }
  return false;
}

function vaultWorkspaceApi() {
  if (typeof window === 'undefined') return undefined;
  return window.studydesk?.vaultWorkspace;
}

function collectTreeFiles(nodes: VaultTreeNode[], out: VaultTreeNode[] = []): VaultTreeNode[] {
  for (const node of nodes) {
    if (node.kind === 'file') out.push(node);
    else if (node.children) collectTreeFiles(node.children, out);
  }
  return out;
}

function collectTreeFolders(
  nodes: VaultTreeNode[],
  out: string[] = ['']
): string[] {
  for (const node of nodes) {
    if (node.kind !== 'folder') continue;
    out.push(node.relPath);
    if (node.children) collectTreeFolders(node.children, out);
  }
  return out;
}

function parentRelPathOf(relPath: string): string {
  const parts = relPath.split('/');
  parts.pop();
  return parts.join('/');
}

function baseNameStem(relPath: string): string {
  const base = relPath.split('/').pop() ?? relPath;
  return base.toLowerCase().endsWith('.md') ? base.slice(0, -3) : base;
}

/**
 * A04: resolve the open-in-Obsidian target strictly from `activeTab.relPath`
 * (never from `activeTabId` fallback like `vault-tab-1`).
 */
export function resolveActiveVaultRelPath(
  tabs: ReadonlyArray<{ tabId: string; relPath: string }>,
  activeTabId: string | null
): string | null {
  if (!activeTabId) return null;
  return tabs.find((tab) => tab.tabId === activeTabId)?.relPath ?? null;
}

export function runOpenActiveInObsidianAction(deps: {
  tabs: ReadonlyArray<{ tabId: string; relPath: string }>;
  activeTabId: string | null;
  openInObsidian: (relPath: string) => Promise<unknown> | unknown;
  onToast?: (tone: 'info' | 'success' | 'error', text: string) => void;
}): boolean {
  const relPath = resolveActiveVaultRelPath(deps.tabs, deps.activeTabId);
  if (!relPath) {
    deps.onToast?.('info', '请先打开一篇笔记库笔记');
    return false;
  }
  void deps.openInObsidian(relPath);
  return true;
}

async function openVaultRelPathInObsidian(
  relPath: string,
  onToast?: (tone: 'info' | 'success' | 'error', text: string) => void
): Promise<void> {
  const api = vaultWorkspaceApi();
  if (!api?.openInObsidian) {
    onToast?.('error', '当前环境未接入 Obsidian 打开接口');
    return;
  }
  try {
    const result = await api.openInObsidian({ relPath });
    if (!result || !result.ok) onToast?.('error', result?.error ?? '无法打开 Obsidian');
  } catch (error) {
    onToast?.('error', error instanceof Error ? error.message : '无法打开 Obsidian');
  }
}

/**
 * A05: one-shot pending new-note request consumption. Runs only when Vault becomes
 * `active`, marks the nonce consumed before invoking creation, and returns true only once.
 */
export function consumeVaultNewNoteRequestOnce(
  request: { nonce: number } | null,
  state: { active: boolean; flashcardsOpen: boolean; lastConsumedNonce: number | null },
  actions: { onConsumed: () => void; onCreate: () => void }
): { consumed: boolean; lastConsumedNonce: number | null } {
  if (!state.active || state.flashcardsOpen || !request) {
    return { consumed: false, lastConsumedNonce: state.lastConsumedNonce };
  }
  if (state.lastConsumedNonce === request.nonce) {
    return { consumed: false, lastConsumedNonce: state.lastConsumedNonce };
  }
  actions.onConsumed();
  actions.onCreate();
  return { consumed: true, lastConsumedNonce: request.nonce };
}

function resolveRelativePosix(fromDir: string, relative: string): string {
  const stack = fromDir ? fromDir.split('/').filter(Boolean) : [];
  for (const part of relative.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') stack.pop();
    else stack.push(part);
  }
  return stack.join('/');
}

export function VaultNotesModule({
  vaultPath,
  active = true,
  notes,
  surfaceMode,
  openRelPath = null,
  newNoteRequest = null,
  onConsumeNewNoteRequest,
  flashcardsApi,
  onRevealPath,
  onRevealNote,
  onReadNote,
  onCopyText,
  onToast,
  onDetachWindow,
  vaultHost: externalVaultHost
}: VaultNotesModuleProps): ReactElement {
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const internalHost = useVaultWorkspaceHost({
    vaultPath,
    onToast,
    enabled: !externalVaultHost
  });
  const host = externalVaultHost ?? internalHost;
  const [outline, setOutline] = useState(false);
  const [recent, setRecent] = useState(() =>
    loadRecentNotes(typeof window === 'undefined' ? null : window.localStorage, vaultPath)
  );
  useEffect(() => {
    setRecent(
      loadRecentNotes(typeof window === 'undefined' ? null : window.localStorage, vaultPath)
    );
  }, [vaultPath]);
  const [flashcardsOpen, setFlashcardsOpen] = useState(false);
  const [flashcardDueCount, setFlashcardDueCount] = useState(0);
  const [lastSavedCopy, setLastSavedCopy] = useState<{
    sourceTabId: string;
    relPath: string;
    snapshot: VaultCloseEligibilitySnapshot;
  } | null>(null);
  const [tree, setTree] = useState<Extract<VaultTreeResult, { ok: true }>>(EMPTY_TREE);
  const [treeWidth, setTreeWidth] = useState<number>(readStoredTreeWidth);
  const [treeCollapsed, setTreeCollapsed] = useState<boolean>(readStoredTreeCollapsed);
  const [searchMode, setSearchMode] = useState<'tree' | 'content'>('tree');
  const [searchQuery, setSearchQuery] = useState('');
  const [contentHits, setContentHits] = useState<VaultSearchNoteHit[]>([]);
  const [contentLoading, setContentLoading] = useState(false);
  const [refreshingTree, setRefreshingTree] = useState(false);
  const [exportingFormat, setExportingFormat] = useState<'markdown' | 'pdf' | null>(null);
  const exportingRef = useRef(false);
  const lastOpenNonceRef = useRef<number | null>(null);
  const treeMountedRef = useRef(true);
  const activeTab =
    host.state.tabs.find((tab) => tab.tabId === host.state.activeTabId) ?? undefined;
  void onReadNote;

  const handleOpenInObsidian = useCallback(
    async (relPath: string) => {
      await openVaultRelPathInObsidian(relPath, onToast);
    },
    [onToast]
  );

  useEffect(() => {
    if (!flashcardsApi || flashcardsOpen) return;
    let alive = true;
    void flashcardsApi
      .summary()
      .then((summary) => {
        if (!alive) return;
        const due = Number(summary?.dueToday ?? 0);
        setFlashcardDueCount(Number.isFinite(due) ? Math.max(0, Math.floor(due)) : 0);
      })
      .catch(() => {
        if (alive) setFlashcardDueCount(0);
      });
    return () => {
      alive = false;
    };
  }, [flashcardsApi, flashcardsOpen, vaultPath]);

  const openFlashcards = useCallback(async () => {
    const flushed = await host.flushAll();
    if (!flushed) {
      onToastRef.current?.('error', FLASHCARD_DRAWER_FLUSH_FAILED_MESSAGE);
      return;
    }
    setFlashcardsOpen(true);
  }, [host]);

  useEffect(() => {
    treeMountedRef.current = true;
    return () => {
      treeMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem(TREE_WIDTH_STORAGE_KEY, String(treeWidth));
    } catch {
      // ignore storage errors
    }
  }, [treeWidth]);

  useEffect(() => {
    try {
      window.localStorage.setItem(TREE_COLLAPSED_STORAGE_KEY, treeCollapsed ? '1' : '0');
    } catch {
      // ignore storage errors
    }
  }, [treeCollapsed]);

  useEffect(() => {
    const onBeforeUnload = () => {
      void host.flushAll();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [host]);

  const effectiveShortcuts = useEffectiveShortcuts();
  const handleOpenInObsidianRef = useRef(handleOpenInObsidian);
  handleOpenInObsidianRef.current = handleOpenInObsidian;
  const openActiveInObsidian = useCallback(() => {
    runOpenActiveInObsidianAction({
      tabs: host.state.tabs,
      activeTabId: host.state.activeTabId ?? null,
      openInObsidian: (relPath) => handleOpenInObsidianRef.current(relPath),
      onToast
    });
  }, [host.state.tabs, host.state.activeTabId, onToast]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!active || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (
        (window as unknown as { __studydeskShortcutCapture?: boolean }).__studydeskShortcutCapture
      )
        return;
      if (flashcardsOpen) return;
      if (matchesShortcutEvent(event, effectiveShortcuts['notes.saveNote'])) {
        event.preventDefault();
        if (host.state.activeTabId) void host.saveTab(host.state.activeTabId);
        else void host.flushAll();
        return;
      }
      if (
        effectiveShortcuts['notes.openInObsidian'] &&
        matchesShortcutEvent(event, effectiveShortcuts['notes.openInObsidian'])
      ) {
        event.preventDefault();
        openActiveInObsidian();
      }
    };
    const onCustomCommand = (event: Event): void => {
      if (!active) return;
      if (flashcardsOpen) return;
      const commandId = (event as CustomEvent<{ commandId?: string }>).detail?.commandId;
      if (commandId === 'notes.openInObsidian') openActiveInObsidian();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('studydesk:shortcut-command', onCustomCommand);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('studydesk:shortcut-command', onCustomCommand);
    };
  }, [host, active, effectiveShortcuts, openActiveInObsidian, flashcardsOpen]);

  const refreshTree = useCallback(async (): Promise<void> => {
    const api = vaultWorkspaceApi();
    if (!api) return;
    if (treeMountedRef.current) setRefreshingTree(true);
    try {
      const result = await api.tree();
      if (!treeMountedRef.current) return;
      if (result.ok) {
        setTree(result);
      } else {
        onToastRef.current?.('error', `读取目录失败：${result.error}`);
      }
    } catch (error) {
      if (treeMountedRef.current) {
        onToastRef.current?.(
          'error',
          `读取目录异常：${error instanceof Error ? error.message : String(error)}`
        );
      }
    } finally {
      if (treeMountedRef.current) setRefreshingTree(false);
    }
  }, []);

  useEffect(() => {
    void refreshTree();
  }, [refreshTree, vaultPath]);

  useEffect(() => {
    const api = vaultWorkspaceApi();
    if (!api) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = api.onChanged((event) => {
      if (event.kind === 'moved' && event.oldRelPath && event.newRelPath)
        setRecent(
          renameRecentNote(
            window.localStorage,
            vaultPath,
            event.oldRelPath,
            event.newRelPath,
            !!event.isDirectory
          )
        );
      if (event.kind === 'trashed')
        for (const relPath of event.relPaths)
          setRecent(removeRecentNote(window.localStorage, vaultPath, relPath, true));
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void refreshTree();
      }, 180);
    });
    return () => {
      if (timer) clearTimeout(timer);
      unsubscribe();
    };
  }, [refreshTree, vaultPath]);

  // Keep notes/ full-text search working through vaultWorkspace.searchNotes (legacy fallback included).
  useEffect(() => {
    if (searchMode !== 'content') return;
    const query = searchQuery.trim();
    if (!query) {
      setContentHits([]);
      setContentLoading(false);
      return;
    }
    let alive = true;
    setContentLoading(true);
    const timer = setTimeout(() => {
      const api = vaultWorkspaceApi();
      if (api) {
        void api
          .searchNotes({ query, limit: 80 })
          .then((result) => {
            if (!alive) return;
            setContentLoading(false);
            if (result.ok) setContentHits(result.hits);
            else onToast?.('error', `正文搜索失败：${result.error}`);
          })
          .catch(() => {
            if (alive) setContentLoading(false);
          });
        return;
      }
      const needle = query.toLowerCase();
      setContentHits(
        notes
          .filter((note) =>
            `${note.title} ${note.subject} ${note.course} ${note.relPath}`
              .toLowerCase()
              .includes(needle)
          )
          .slice(0, 80)
          .map((note) => ({
            relPath: note.relPath,
            title: note.title,
            snippet: `${note.subject} / ${note.course}`,
            scope: 'managed_notes'
          }))
      );
      setContentLoading(false);
    }, 180);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [searchMode, searchQuery, notes, onToast]);

  const handleOpenVaultNote = useCallback(
    async (rawRelPath: string): Promise<void> => {
      let relPath = rawRelPath.trim().replace(/\\/g, '/');
      if (!relPath) return;
      if (vaultPath && relPath.startsWith(`${vaultPath.replace(/\\/g, '/')}/`)) {
        relPath = relPath.slice(vaultPath.replace(/\\/g, '/').length + 1);
      }
      relPath = relPath.replace(/^\/+/, '');
      const api = vaultWorkspaceApi();
      if (!api) {
        const summary = notes.find((n) => n.relPath === relPath);
        onToast?.(
          'error',
          summary
            ? `未连接笔记库工作区接口，无法在内嵌编辑器打开「${summary.title}」`
            : `未找到笔记：${relPath}`
        );
        return;
      }
      await host.openDocument(relPath);
      const opened = host.state.tabs.find((tab) => tab.relPath === relPath);
      if (opened)
        setRecent(
          recordRecentNote(window.localStorage, vaultPath, { relPath, title: opened.title })
        );
      void refreshTree();
    },
    [host, notes, onToast, refreshTree, vaultPath]
  );

  const handleOpenVaultNoteRef = useRef(handleOpenVaultNote);
  handleOpenVaultNoteRef.current = handleOpenVaultNote;

  useEffect(() => {
    if (!openRelPath?.relPath || openRelPath.nonce === lastOpenNonceRef.current) return;
    lastOpenNonceRef.current = openRelPath.nonce;
    void handleOpenVaultNoteRef.current(openRelPath.relPath);
  }, [openRelPath]);

  const handleClickWikilink = useCallback(
    (target: string): void => {
      const cleanTarget = target
        .split('#')[0]!
        .split('|')[0]!
        .trim()
        .replace(/\\/g, '/')
        .replace(/\.md$/i, '');
      if (!cleanTarget) {
        onToast?.('info', 'Wikilink 仅指向标题锚点，请在当前笔记内查看');
        return;
      }
      const files = collectTreeFiles(tree.rootNodes).filter((node) => !node.isGeneratedMoc);
      const exact = files.filter((node) => {
        const noExt = node.relPath.replace(/\.md$/i, '');
        return (
          node.relPath.toLowerCase() === `${cleanTarget}.md`.toLowerCase() ||
          noExt.toLowerCase() === cleanTarget.toLowerCase()
        );
      });
      let candidates = exact;
      if (candidates.length === 0 && activeTab?.relPath && cleanTarget.includes('/')) {
        const relativeResolved = resolveRelativePosix(
          parentRelPathOf(activeTab.relPath),
          cleanTarget
        ).toLowerCase();
        candidates = files.filter(
          (node) => node.relPath.replace(/\.md$/i, '').toLowerCase() === relativeResolved
        );
      }
      if (candidates.length === 0) {
        const stem = cleanTarget.toLowerCase();
        candidates = files.filter((node) => {
          const nodeStem = baseNameStem(node.relPath).toLowerCase();
          const noExt = node.relPath.replace(/\.md$/i, '').toLowerCase();
          return nodeStem === stem || noExt.endsWith(`/${stem}`);
        });
      }
      if (candidates.length === 1) {
        void handleOpenVaultNote(candidates[0]!.relPath);
        return;
      }
      if (candidates.length > 1) {
        const preview = candidates
          .slice(0, 4)
          .map((node) => node.relPath)
          .join('、');
        onToast?.(
          'info',
          `「${target}」匹配到 ${candidates.length} 篇同名笔记，请在目录树选择具体路径：${preview}${candidates.length > 4 ? ' 等' : ''}`
        );
        return;
      }
      onToast?.('error', `未找到链接指向的笔记「${target}」，请确认路径或先新建该笔记`);
    },
    [activeTab?.relPath, handleOpenVaultNote, onToast, tree.rootNodes]
  );

  const performMove = useCallback(
    async (sourceRelPath: string, targetParentRelPath: string, newName?: string): Promise<void> => {
      const api = vaultWorkspaceApi();
      if (!api) {
        onToast?.('error', '当前环境未接入笔记库移动接口');
        return;
      }
      const preflight = await api.preflightMove({
        sourceRelPath,
        targetParentRelPath,
        ...(newName ? { newName } : {})
      });
      if (!preflight.ok) {
        onToast?.('error', `移动预检失败：${preflight.error}`);
        return;
      }
      if (!preflight.allowed) {
        onToast?.('error', summarizeMoveBlockers(preflight.blockers));
        return;
      }
      const opId = `mv-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const result = await api.move({
        sourceRelPath,
        targetParentRelPath,
        ...(newName ? { newName } : {}),
        opId
      });
      if (!result.ok) {
        const detail = result.blockers?.length
          ? summarizeMoveBlockers(result.blockers)
          : `移动未完成：${result.error}`;
        const partial = result.partialPaths?.length
          ? `（涉及文件：${result.partialPaths.join('、')}）`
          : '';
        onToast?.('error', `${detail}${partial}`);
        void refreshTree();
        return;
      }
      setRecent(
        renameRecentNote(
          window.localStorage,
          vaultPath,
          result.sourceRelPath,
          result.targetRelPath,
          result.isDirectory
        )
      );
      host.dispatch({
        type: 'applyExternalRelPathMove',
        oldRelPath: result.sourceRelPath,
        newRelPath: result.targetRelPath,
        isDirectory: result.isDirectory
      });
      void refreshTree();
      onToast?.(
        'success',
        result.isDirectory
          ? `已移动目录到 ${result.targetRelPath}`
          : `已移动到 ${result.targetRelPath}（迁移附图 ${result.migratedAssetsCount} 张，改写图片链接 ${result.rewrittenLinksCount} 处）`
      );
    },
    [host, onToast, refreshTree, vaultPath]
  );

  const handlePreflightMove = useCallback(
    async (
      sourceRelPath: string,
      targetParentRelPath: string
    ): Promise<VaultMovePreflightResult> => {
      const api = vaultWorkspaceApi();
      if (!api) return { ok: false, code: 'error', error: '当前环境未接入笔记库工作区' };
      return api.preflightMove({ sourceRelPath, targetParentRelPath });
    },
    []
  );

  const handleCreateNote = useCallback(
    async (parentRelPath: string, name: string): Promise<void> => {
      const api = vaultWorkspaceApi();
      if (!api) {
        onToast?.('error', '当前环境未接入笔记库新建接口');
        return;
      }
      const result = await api.createNote({ parentRelPath, name });
      if (!result.ok) {
        onToast?.('error', `新建笔记失败：${result.error}`);
        return;
      }
      await refreshTree();
      await host.openDocument(result.relPath, { document: result.document });
      setRecent(
        recordRecentNote(window.localStorage, vaultPath, {
          relPath: result.relPath,
          title: baseNameStem(result.relPath)
        })
      );
      onToast?.('success', `已新建笔记 ${result.relPath}`);
    },
    [host, onToast, refreshTree, vaultPath]
  );

  const handleCreateFolder = useCallback(
    async (parentRelPath: string, name: string): Promise<void> => {
      const api = vaultWorkspaceApi();
      if (!api) {
        onToast?.('error', '当前环境未接入笔记库新建接口');
        return;
      }
      const result = await api.createFolder({ parentRelPath, name });
      if (!result.ok) {
        onToast?.('error', `新建文件夹失败：${result.error}`);
        return;
      }
      await refreshTree();
      onToast?.('success', `已新建文件夹 ${result.relPath}`);
    },
    [onToast, refreshTree]
  );

  const handleRename = useCallback(
    async (relPath: string, newName: string): Promise<void> => {
      await performMove(relPath, parentRelPathOf(relPath), newName);
    },
    [performMove]
  );

  const handleTrash = useCallback(
    async (relPath: string): Promise<void> => {
      const api = vaultWorkspaceApi();
      if (!api) {
        onToast?.('error', '当前环境未接入笔记库删除接口');
        return;
      }
      const result = await api.trash({ relPath });
      if (!result.ok) {
        onToast?.('error', `移入${desktopSystemLabels().trash}失败：${result.error}`);
        return;
      }
      setRecent(removeRecentNote(window.localStorage, vaultPath, relPath, true));
      void refreshTree();
      onToast?.('success', `已将「${relPath}」移入${desktopSystemLabels().trash}`);
    },
    [onToast, refreshTree, vaultPath]
  );

  const createNewNoteShortcutRef = useRef<(() => void) | null>(null);
  const createNewNoteShortcut = useCallback((): void => {
    void handleCreateNote('notes', `未命名笔记-${Date.now().toString(36).slice(-4)}`);
  }, [handleCreateNote]);
  createNewNoteShortcutRef.current = createNewNoteShortcut;

  const lastConsumedNewNoteNonceRef = useRef<number | null>(null);
  const onConsumeNewNoteRequestRef = useRef(onConsumeNewNoteRequest);
  onConsumeNewNoteRequestRef.current = onConsumeNewNoteRequest;
  useEffect(() => {
    if (!active || !newNoteRequest) return;
    const result = consumeVaultNewNoteRequestOnce(
      newNoteRequest,
      {
        active,
        flashcardsOpen,
        lastConsumedNonce: lastConsumedNewNoteNonceRef.current
      },
      {
        onConsumed: () => onConsumeNewNoteRequestRef.current?.(),
        onCreate: () => createNewNoteShortcutRef.current?.()
      }
    );
    lastConsumedNewNoteNonceRef.current = result.lastConsumedNonce;
  }, [active, newNoteRequest, flashcardsOpen]);

  useEffect(() => {
    if (active || !newNoteRequest) return undefined;
    const timer = setTimeout(() => {
      if (lastConsumedNewNoteNonceRef.current === newNoteRequest.nonce) return;
      lastConsumedNewNoteNonceRef.current = newNoteRequest.nonce;
      onConsumeNewNoteRequestRef.current?.();
    }, 10_000);
    return () => clearTimeout(timer);
  }, [active, newNoteRequest]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        !active ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        flashcardsOpen ||
        (window as unknown as { __studydeskShortcutCapture?: boolean }).__studydeskShortcutCapture
      ) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (
        matchesShortcutEvent(event, effectiveShortcuts['notes.saveNote']) ||
        matchesShortcutEvent(event, effectiveShortcuts['notes.toggleSourceMode'])
      ) {
        return;
      }
      if (matchesShortcutEvent(event, effectiveShortcuts['notes.newNote'])) {
        event.preventDefault();
        createNewNoteShortcut();
        return;
      }
      const shortcut = matchVaultWorkspaceShortcut(event, {
        hasActiveTab: !!host.state.activeTabId,
        isComposing: event.isComposing,
        isEditingText: !!target?.closest('input, textarea, [contenteditable="true"]'),
        platform: /Mac/i.test(navigator.platform) ? 'darwin' : 'other'
      });
      if (!shortcut || shortcut === 'new_note') return;
      event.preventDefault();
      switch (shortcut) {
        case 'close_tab':
          if (host.state.activeTabId) void host.closeTab(host.state.activeTabId);
          break;
        case 'toggle_tree':
          setTreeCollapsed((value) => !value);
          break;
        case 'toggle_outline':
          setOutline((value) => !value);
          break;
        case 'history_back':
          host.dispatch({ type: 'goBack' });
          break;
        case 'history_forward':
          host.dispatch({ type: 'goForward' });
          break;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    const onCustomCommand = (event: Event): void => {
      if (!active || flashcardsOpen) return;
      const commandId = (event as CustomEvent<{ commandId?: string }>).detail?.commandId;
      if (commandId === 'notes.newNote') {
        createNewNoteShortcut();
      }
    };
    window.addEventListener('studydesk:shortcut-command', onCustomCommand);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('studydesk:shortcut-command', onCustomCommand);
    };
  }, [active, host, createNewNoteShortcut, effectiveShortcuts, flashcardsOpen]);

  const handleReveal = useCallback(
    async (relPath: string): Promise<void> => {
      const api = vaultWorkspaceApi();
      if (!api) {
        const res = await onRevealNote(relPath);
        if (!res.ok) onToast?.('error', res.error);
        return;
      }
      const result = await api.reveal({ relPath });
      if (!result.ok) onToast?.('error', `定位失败：${result.error}`);
    },
    [onRevealNote, onToast]
  );

  const handleExportDocument = useCallback(
    async (tabId: string, format: 'markdown' | 'pdf'): Promise<void> => {
      if (exportingRef.current) return;
      const tab = host.state.tabs.find((item) => item.tabId === tabId);
      if (!tab) return;
      const api = vaultWorkspaceApi();
      if (!api?.exportDocument) {
        onToast?.('error', '当前环境未接入导出接口');
        return;
      }
      exportingRef.current = true;
      setExportingFormat(format);
      try {
        // Always flush/save any dirty edits first so the exported artifact matches the editor.
        if (tab.dirty) {
          const saved = await host.saveTab(tabId);
          if (!saved) {
            onToast?.('error', '当前草稿尚未保存成功，已取消导出以免写入旧内容');
            return;
          }
        }
        const latestTab = host.state.tabs.find((item) => item.tabId === tabId) ?? tab;
        const result = await api.exportDocument({
          relPath: latestTab.relPath,
          format,
          markdown: latestTab.body
        });
        if (!result.ok) {
          onToast?.('error', `导出失败：${result.error}`);
          return;
        }
        if (result.canceled) return;
        const assetHint =
          format === 'markdown' && result.assetCount > 0
            ? `（含 ${result.assetCount} 张附图）`
            : '';
        onToast?.('success', `已导出「${result.fileName}」${assetHint}`);
        if (result.warning) {
          onToast?.('info', `部分资源提示：${result.warning}`);
        }
      } catch (error) {
        onToast?.('error', `导出失败：${error instanceof Error ? error.message : String(error)}`);
      } finally {
        exportingRef.current = false;
        setExportingFormat(null);
      }
    },
    [host, onToast]
  );

  const handleSaveCopy = useCallback(
    async (tabId: string): Promise<void> => {
      const tab = host.state.tabs.find((t) => t.tabId === tabId);
      if (!tab) return;
      const api = vaultWorkspaceApi();
      if (!api) return;
      const failure = host.failures[tabId] ?? tab.conflict;
      if (!failure) {
        onToast?.('error', '当前笔记没有可另存的失败草稿');
        return;
      }
      host.clearCopiedDraft(tabId);
      setLastSavedCopy(null);
      const latestTree = await api.tree().catch(() => null);
      const folders = latestTree?.ok ? collectTreeFolders(latestTree.rootNodes) : [];
      const parent = resolveExistingCopyParent(parentRelPathOf(tab.relPath), folders);
      if (parent === null) {
        onToast?.('error', '原目录已被移除，未找到可用的现有文件夹，请先新建或选择目录');
        return;
      }
      const stem = baseNameStem(tab.relPath).replace(/(?:-无绑定)?-副本(?:-\d+)?$/, '');
      const captured = {
        body: tab.body,
        contentEpoch: tab.contentEpoch,
        draftRevision: tab.draftRevision,
        failedContentEpoch: tab.failedContentEpoch,
        failureCode: failure.code,
        failureError: failure.error,
        failureGeneration: host.failureGeneration(tabId)
      };
      const copied = await saveCopyWithStatus({
        body: captured.body,
        parentRelPath: parent,
        stem,
        createNote: (args) => api.createNote(args)
      });
      if (!copied.ok) {
        host.clearCopiedDraft(tabId);
        setLastSavedCopy(null);
        onToast?.('error', `另存副本失败：${copied.error}`);
        return;
      }
      await refreshTree();
      const document = await api.readDocument(copied.relPath);
      if (document.ok) {
        await host.openDocument(copied.relPath, { document: document.document });
      } else {
        await host.openDocument(copied.relPath);
      }
      host.markCopiedDraft(tabId, copied.relPath, captured);
      setLastSavedCopy({
        sourceTabId: tabId,
        relPath: copied.relPath,
        snapshot: {
          tabId,
          body: captured.body,
          contentEpoch: captured.contentEpoch,
          draftRevision: captured.draftRevision,
          failedContentEpoch: captured.failedContentEpoch
        }
      });
      onToast?.('success', `已另存无绑定副本：${copied.relPath}`);
    },
    [host, onToast, refreshTree]
  );

  const handleSelectDirectory = useCallback((relPath: string) => {
    setTreeCollapsed(false);
    setSearchMode('tree');
    setSearchQuery(relPath);
  }, []);

  const handleBreadcrumbRename = useCallback(
    (relPath: string) => {
      const next =
        typeof window !== 'undefined' ? window.prompt('重命名笔记', baseNameStem(relPath)) : null;
      if (next && next.trim() && next.trim() !== baseNameStem(relPath)) {
        void handleRename(relPath, next.trim());
      }
    },
    [handleRename]
  );

  const startDividerDrag = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = treeWidth;
      const onMovePointer = (e: PointerEvent) => {
        setTreeWidth(clampTreeWidth(startWidth + e.clientX - startX));
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMovePointer);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMovePointer);
      window.addEventListener('pointerup', onUp, { once: true });
    },
    [treeWidth]
  );

  const vaultRootName =
    tree.vaultRootName !== 'Vault'
      ? tree.vaultRootName
      : vaultPath.split('/').filter(Boolean).pop() || 'Vault';

  return (
    <section
      className={`vault-module vault-workspace-module is-${surfaceMode}`}
      aria-label="笔记库"
      data-testid="vault-module"
    >
      <FlashcardsReviewDrawer
        open={flashcardsOpen}
        api={flashcardsApi}
        dirtyFiles={() => host.state.tabs.filter((tab) => tab.dirty).map((tab) => tab.relPath)}
        {...(host.getPendingFlashcardSync ? { pendingSync: host.getPendingFlashcardSync } : {})}
        {...(host.consumeFlashcardChanges
          ? { onConsumePendingChanges: host.consumeFlashcardChanges }
          : {})}
        {...(host.consumeFlashcardFullSync
          ? { onConsumeFullSync: host.consumeFlashcardFullSync }
          : {})}
        onClose={() => setFlashcardsOpen(false)}
        onOpenVaultNote={(relPath) => {
          void handleOpenVaultNote(relPath);
        }}
        onCopyText={onCopyText}
        onToast={onToast}
      />

      <div className="vault-split-layout" data-testid="vault-split-layout">
        {!treeCollapsed ? (
          <>
            <div className="vault-tree-pane" style={{ width: treeWidth, flexBasis: treeWidth }}>
              <VaultFileTree
                vaultRootName={vaultRootName}
                rootNodes={tree.rootNodes}
                activeRelPath={activeTab?.relPath ?? null}
                {...(tree.incomplete ? { incomplete: true } : {})}
                {...(tree.warning ? { warning: tree.warning } : {})}
                width={treeWidth}
                onCollapse={() => setTreeCollapsed(true)}
                searchMode={searchMode}
                searchQuery={searchQuery}
                onSearchQueryChange={setSearchQuery}
                onSearchModeChange={setSearchMode}
                contentSearchHits={contentHits}
                contentSearchLoading={contentLoading}
                onPreflightMove={handlePreflightMove}
                onOpenFile={(relPath) => void handleOpenVaultNote(relPath)}
                onCreateNote={handleCreateNote}
                onCreateFolder={handleCreateFolder}
                onRename={handleRename}
                onMove={(source, targetParent) => {
                  void performMove(source, targetParent);
                }}
                onTrash={(relPath) => void handleTrash(relPath)}
                onReveal={(relPath) => void handleReveal(relPath)}
                onOpenInObsidian={(relPath) => void handleOpenInObsidian(relPath)}
              />
            </div>
            <div
              className="vault-pane-divider"
              role="separator"
              aria-label="拖拽调整目录树宽度"
              aria-orientation="vertical"
              aria-valuemin={240}
              aria-valuemax={360}
              aria-valuenow={treeWidth}
              tabIndex={0}
              onPointerDown={startDividerDrag}
              onKeyDown={(event) => {
                if (event.key === 'ArrowLeft') {
                  event.preventDefault();
                  setTreeWidth((w) => clampTreeWidth(w - 16));
                } else if (event.key === 'ArrowRight') {
                  event.preventDefault();
                  setTreeWidth((w) => clampTreeWidth(w + 16));
                }
              }}
            />
          </>
        ) : null}
        <div className="vault-editor-host">
          {host.state.tabs.length > 0 ? (
            <VaultTabBar
              tabs={host.state.tabs}
              activeTabId={host.state.activeTabId}
              readOnlyPaths={host.state.tabs
                .filter((tab) => host.documents[tab.tabId]?.readOnly)
                .map((tab) => tab.relPath)}
              treeCollapsed={treeCollapsed}
              onExpandTree={() => setTreeCollapsed(false)}
              trailing={
                <>
                  {flashcardsApi ? (
                    <StableActionButton
                      className={`paper-button compact vault-flashcards-button${flashcardsOpen ? ' is-active' : ''}`}
                      idleLabel={flashcardsOpen ? '收起闪卡' : '闪卡复习'}
                      reserveLabels={['闪卡复习', '收起闪卡']}
                      icon={<FlashcardIcon size={14} />}
                      trailing={
                        <span
                          className={`vault-flashcard-count${flashcardDueCount > 0 ? '' : ' is-empty'}`}
                          aria-hidden={flashcardDueCount === 0 ? true : undefined}
                        >
                          {flashcardDueCount > 99 ? '99+' : flashcardDueCount}
                        </span>
                      }
                      aria-label={
                        flashcardsOpen
                          ? '收起闪卡'
                          : flashcardDueCount > 0
                            ? `闪卡复习，今日到期 ${flashcardDueCount} 张`
                            : '闪卡复习'
                      }
                      title={flashcardsOpen ? '收起闪卡' : '闪卡复习'}
                      onClick={() => {
                        if (flashcardsOpen) setFlashcardsOpen(false);
                        else void openFlashcards();
                      }}
                      data-testid="btn-toggle-flashcards"
                    />
                  ) : null}
                  {onDetachWindow && surfaceMode !== 'detached' ? (
                    <button
                      type="button"
                      className="vault-icon-button vault-tabbar-action"
                      aria-label="在独立窗口打开"
                      title="在独立窗口打开"
                      onClick={onDetachWindow}
                    >
                      <PopoutWindowIcon size={15} />
                    </button>
                  ) : null}
                </>
              }
              onSelect={(tabId) => host.dispatch({ type: 'setActiveTab', tabId })}
              onClose={(tabId) => void host.closeTab(tabId)}
              onReorder={(fromId, toId) => host.dispatch({ type: 'reorderTabs', fromId, toId })}
              onCreate={() =>
                void handleCreateNote('notes', `未命名笔记-${Date.now().toString(36).slice(-4)}`)
              }
            />
          ) : null}
          <VaultEditorPane
            active={active}
            state={host.state}
            documents={host.documents}
            dispatch={host.dispatch}
            recent={recent}
            outline={outline}
            treeCollapsed={treeCollapsed}
            onExpandTree={() => setTreeCollapsed(false)}
            onToggleOutline={() => setOutline((value) => !value)}
            onPatchProperties={host.patchProperties}
            onOpenInObsidian={(relPath) => void handleOpenInObsidian(relPath)}
            onPasteImage={async (tabId, file) => {
              const tab = host.state.tabs.find((item) => item.tabId === tabId);
              const api = vaultWorkspaceApi();
              if (!tab || !api?.savePastedImage || file.size > 8 * 1024 * 1024) {
                onToast?.('error', '无法保存图片或图片超过 8 MiB');
                return null;
              }
              try {
                const result = await api.savePastedImage({
                  relPath: tab.relPath,
                  bytes: new Uint8Array(await file.arrayBuffer()),
                  suggestedName: file.name,
                  mimeType: file.type
                });
                if (!result.ok) {
                  onToast?.('error', result.error);
                  return null;
                }
                return result.markdownSnippet;
              } catch (error) {
                onToast?.('error', String(error));
                return null;
              }
            }}
            onOpen={(relPath) => void handleOpenVaultNote(relPath)}
            onCreate={() =>
              void handleCreateNote('notes', `未命名笔记-${Date.now().toString(36).slice(-4)}`)
            }
            {...(vaultPath ? { onOpenVaultRoot: () => onRevealPath(vaultPath) } : {})}
            onSave={(tabId) => void host.saveTab(tabId)}
            onDraftChange={(tabId, body) => host.updateDraft(tabId, body)}
            onCompositionChange={(tabId, composing) => host.setComposing(tabId, composing)}
            onReveal={(relPath) => void handleReveal(relPath)}
            onExportDocument={(tabId, format) => void handleExportDocument(tabId, format)}
            exportingFormat={exportingFormat}
            onRefresh={() => void refreshTree()}
            refreshing={refreshingTree}
            onTrash={(relPath) => void handleTrash(relPath)}
            onSelectDirectory={handleSelectDirectory}
            onRename={handleBreadcrumbRename}
            onReload={(tabId) => void host.reloadTab(tabId)}
            onSaveCopy={(tabId) => void handleSaveCopy(tabId)}
            onRetry={host.retryTab}
            {...(vaultWorkspaceApi()?.clearStaleLock
              ? {
                  onClearStaleLock: (tabId: string) => {
                    const tab = host.state.tabs.find((item) => item.tabId === tabId);
                    const api = vaultWorkspaceApi();
                    if (!tab || !api?.clearStaleLock) return;
                    void api.clearStaleLock(tab.relPath).then((result) => {
                      if (!result.ok) onToast?.('error', result.error);
                      else {
                        onToast?.('success', '已解除过期锁定');
                        void host.reloadTab(tabId);
                      }
                    });
                  }
                }
              : {})}
            onOverwrite={(tabId, diskSha256) => void host.overwriteTab(tabId, diskSha256)}
            onClickWikilink={handleClickWikilink}
            saveStatus={host.saveStatus}
            assetVersion={host.assetVersion}
            flashcardEntry={
              flashcardsApi
                ? {
                    dueCount: flashcardDueCount,
                    open: flashcardsOpen,
                    onToggle: () => {
                      if (flashcardsOpen) setFlashcardsOpen(false);
                      else void openFlashcards();
                    }
                  }
                : undefined
            }
            failureReasons={Object.fromEntries(
              Object.entries(host.failures).map(([tabId, failure]) => [tabId, failure.error])
            )}
            {...(lastSavedCopy ? { copySnapshot: lastSavedCopy.snapshot } : {})}
            {...(lastSavedCopy
              ? {
                  conflictTabId: lastSavedCopy.sourceTabId,
                  conflictReasons: [`副本已保存至 ${lastSavedCopy.relPath}`],
                  onCloseFailedTab: (tabId: string) => {
                    void host.closeFailedTab(tabId).then((closed) => {
                      setLastSavedCopy(null);
                      if (!closed) {
                        host.clearCopiedDraft(tabId);
                      }
                    });
                  }
                }
              : {})}
            notice={
              host.state.notice ??
              (activeTab
                ? host.saveStatus[activeTab.tabId] === '磁盘已被外部修改'
                  ? '此笔记在磁盘上已被外部修改，本地未保存草稿已保留'
                  : undefined
                : undefined)
            }
          />
        </div>
      </div>
    </section>
  );
}
