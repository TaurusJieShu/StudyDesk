import type { VaultSaveDocumentResult } from '../../../../shared/vaultWorkspace';

export type VaultViewMode = 'live' | 'reading' | 'source';
export type VaultTab = {
  tabId: string;
  relPath: string;
  title: string;
  body: string;
  savedBody: string;
  sha256: string;
  mtimeMs: number;
  dirty: boolean;
  missing: boolean;
  conflict: Extract<VaultSaveDocumentResult, { ok: false }> | null;
  viewMode: VaultViewMode;
  lastAccess: number;
};
export type VaultTabsState = {
  tabs: VaultTab[];
  activeTabId: string | null;
  history: string[];
  historyIndex: number;
  maxTabs: number;
  nextId: number;
  clock: number;
  notice: string | null;
};
export type VaultTabsAction =
  | {
      type: 'openTab';
      relPath: string;
      newTab?: boolean;
      body?: string;
      sha256?: string;
      mtimeMs?: number;
      protectedTabIds?: string[];
    }
  | { type: 'closeTab'; tabId: string }
  | { type: 'setActiveTab'; tabId: string }
  | { type: 'reorderTabs'; fromId: string; toId: string }
  | { type: 'updateTabDraft'; tabId: string; body: string }
  | { type: 'markTabSaved'; tabId: string; sha256: string; mtimeMs: number; savedBody: string }
  | { type: 'markTabConflict'; tabId: string; conflictPayload: VaultTab['conflict'] }
  | {
      type: 'applyExternalRelPathMove';
      oldRelPath: string;
      newRelPath: string;
      isDirectory: boolean;
    }
  | { type: 'markTabMissing'; relPath: string }
  | { type: 'goBack' | 'goForward'; protectedTabIds?: string[] }
  | { type: 'setTabViewMode'; tabId: string; viewMode: VaultViewMode };
export const createVaultTabsState = (maxTabs = 12): VaultTabsState => ({
  tabs: [],
  activeTabId: null,
  history: [],
  historyIndex: -1,
  maxTabs: Math.max(1, maxTabs),
  nextId: 1,
  clock: 0,
  notice: null
});
const title = (path: string) => (path.split('/').pop() ?? path).replace(/\.md$/i, '');
function activate(state: VaultTabsState, tabId: string, record = true): VaultTabsState {
  const tab = state.tabs.find((t) => t.tabId === tabId);
  if (!tab) return state;
  const clock = state.clock + 1;
  const history =
    record && state.history[state.historyIndex] !== tab.relPath
      ? [...state.history.slice(0, state.historyIndex + 1), tab.relPath]
      : state.history;
  return {
    ...state,
    tabs: state.tabs.map((t) => (t.tabId === tabId ? { ...t, lastAccess: clock } : t)),
    activeTabId: tabId,
    clock,
    history,
    historyIndex: record ? history.length - 1 : state.historyIndex,
    notice: null
  };
}
export function vaultTabsReducer(state: VaultTabsState, action: VaultTabsAction): VaultTabsState {
  switch (action.type) {
    case 'openTab': {
      const existing = state.tabs.find((t) => t.relPath === action.relPath);
      if (existing) return activate(state, existing.tabId);
      let tabs = state.tabs;
      if (tabs.length >= state.maxTabs) {
        const victim = tabs
          .filter((t) => !t.dirty && !action.protectedTabIds?.includes(t.tabId))
          .sort((a, b) => a.lastAccess - b.lastAccess)[0];
        if (!victim) return { ...state, notice: '所有标签都有未保存的更改' };
        tabs = tabs.filter((t) => t.tabId !== victim.tabId);
      }
      const body = action.body ?? '';
      const tabId = `vault-tab-${state.nextId}`;
      const tab: VaultTab = {
        tabId,
        relPath: action.relPath,
        title: title(action.relPath),
        body,
        savedBody: body,
        sha256: action.sha256 ?? '',
        mtimeMs: action.mtimeMs ?? 0,
        dirty: false,
        missing: false,
        conflict: null,
        viewMode: 'live',
        lastAccess: state.clock + 1
      };
      return activate({ ...state, tabs: [...tabs, tab], nextId: state.nextId + 1 }, tabId);
    }
    case 'closeTab': {
      const tab = state.tabs.find((t) => t.tabId === action.tabId);
      if (!tab) return state;
      if (tab.dirty) return { ...state, notice: '请先保存更改' };
      const tabs = state.tabs.filter((t) => t.tabId !== action.tabId);
      const next = tabs.slice().sort((a, b) => b.lastAccess - a.lastAccess)[0];
      const result = {
        ...state,
        tabs,
        activeTabId: state.activeTabId === action.tabId ? (next?.tabId ?? null) : state.activeTabId,
        notice: null
      };
      return state.activeTabId === action.tabId && next ? activate(result, next.tabId) : result;
    }
    case 'setActiveTab':
      return activate(state, action.tabId);
    case 'reorderTabs': {
      const from = state.tabs.findIndex((t) => t.tabId === action.fromId),
        to = state.tabs.findIndex((t) => t.tabId === action.toId);
      if (from < 0 || to < 0 || from === to) return state;
      const tabs = [...state.tabs];
      const [tab] = tabs.splice(from, 1);
      if (tab) tabs.splice(to, 0, tab);
      return { ...state, tabs };
    }
    case 'updateTabDraft':
      return {
        ...state,
        tabs: state.tabs.map((t) =>
          t.tabId === action.tabId
            ? { ...t, body: action.body, dirty: action.body !== t.savedBody }
            : t
        )
      };
    case 'markTabSaved':
      return {
        ...state,
        tabs: state.tabs.map((t) =>
          t.tabId === action.tabId
            ? {
                ...t,
                sha256: action.sha256,
                mtimeMs: action.mtimeMs,
                savedBody: action.savedBody,
                dirty: t.body !== action.savedBody,
                conflict: null
              }
            : t
        )
      };
    case 'markTabConflict':
      return {
        ...state,
        tabs: state.tabs.map((t) =>
          t.tabId === action.tabId ? { ...t, conflict: action.conflictPayload } : t
        )
      };
    case 'markTabMissing':
      return {
        ...state,
        tabs: state.tabs.map((t) => (t.relPath === action.relPath ? { ...t, missing: true } : t))
      };
    case 'setTabViewMode':
      return {
        ...state,
        tabs: state.tabs.map((t) =>
          t.tabId === action.tabId ? { ...t, viewMode: action.viewMode } : t
        )
      };
    case 'applyExternalRelPathMove': {
      const move = (p: string) =>
        p === action.oldRelPath
          ? action.newRelPath
          : action.isDirectory && p.startsWith(`${action.oldRelPath}/`)
            ? action.newRelPath + p.slice(action.oldRelPath.length)
            : p;
      return {
        ...state,
        tabs: state.tabs.map((t) => {
          const relPath = move(t.relPath);
          return relPath === t.relPath ? t : { ...t, relPath, title: title(relPath) };
        }),
        history: state.history.map(move)
      };
    }
    case 'goBack':
    case 'goForward': {
      const index = state.historyIndex + (action.type === 'goBack' ? -1 : 1);
      if (index < 0 || index >= state.history.length) return state;
      const path = state.history[index];
      const found = state.tabs.find((t) => t.relPath === path);
      if (found) return activate({ ...state, historyIndex: index }, found.tabId, false);
      const opened = vaultTabsReducer(
        { ...state, historyIndex: index },
        { type: 'openTab', relPath: path!, protectedTabIds: action.protectedTabIds }
      );
      return opened.notice ? state : { ...opened, history: state.history, historyIndex: index };
    }
  }
}
