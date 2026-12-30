import type { VaultSaveDocumentResult } from '../../../../shared/vaultWorkspace';

export type VaultViewMode = 'live' | 'reading' | 'source';
export const DEFAULT_VAULT_HISTORY: Extract<VaultSaveDocumentResult, { ok: false }> = {
  ok: false,
  code: 'error',
  error: '外部文件版本已变化'
};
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
  contentEpoch: number;
  draftRevision: number;
  conflict: Extract<VaultSaveDocumentResult, { ok: false }> | null;
  failedContentEpoch: number | null;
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
  | { type: 'forceCloseTab'; tabId: string }
  | { type: 'setActiveTab'; tabId: string }
  | { type: 'reorderTabs'; fromId: string; toId: string }
  | { type: 'updateTabDraft'; tabId: string; body: string }
  | { type: 'markTabContentEpoch'; tabId: string }
  | { type: 'markTabSaved'; tabId: string; sha256: string; mtimeMs: number; savedBody: string }
  | { type: 'markTabConflict'; tabId: string; conflictPayload: VaultTab['conflict'] }
  | { type: 'markTabFailure'; tabId: string; failure: VaultTab['conflict'] }
  | { type: 'clearTabFailure'; tabId: string }
  | { type: 'clearTabFailureIf'; tabId: string; failureCode: string; failureError: string }
  | {
      type: 'applyExternalRelPathMove';
      oldRelPath: string;
      newRelPath: string;
      isDirectory: boolean;
    }
  | { type: 'markTabMissing'; relPath: string }
  | { type: 'clearTabMissing'; tabId: string }
  | { type: 'goBack' | 'goForward'; protectedTabIds?: string[] }
  | { type: 'setTabViewMode'; tabId: string; viewMode: VaultViewMode };

/**
 * V03: a deleted file/directory must keep the dirty document visible, even after
 * the external event drops it from disk. Only a true (non-dirty) file gets removed.
 */
export function planTrashedTabs(
  tabs: readonly VaultTab[],
  event: { relPaths: readonly string[]; oldRelPath?: string; isDirectory?: boolean },
  isBusy: (tabId: string) => boolean
): { missingTabIds: string[]; removeTabIds: string[] } {
  const paths = new Set(event.relPaths);
  if (event.oldRelPath) paths.add(event.oldRelPath);
  const prefix = event.isDirectory && event.oldRelPath ? `${event.oldRelPath}/` : null;
  const missingTabIds: string[] = [];
  const removeTabIds: string[] = [];
  for (const tab of tabs) {
    const hit = paths.has(tab.relPath) || (prefix !== null && tab.relPath.startsWith(prefix));
    if (!hit) continue;
    if (tab.dirty || isBusy(tab.tabId)) missingTabIds.push(tab.tabId);
    else removeTabIds.push(tab.tabId);
  }
  return { missingTabIds, removeTabIds };
}

/** V03: the reducer decides whether an ordinary close is legal before host cleanup runs. */
export function planVaultTabClose(
  state: VaultTabsState,
  tabId: string
): { closed: boolean; state: VaultTabsState } {
  const next = vaultTabsReducer(state, { type: 'closeTab', tabId });
  return { closed: !next.tabs.some((tab) => tab.tabId === tabId), state: next };
}

/** V03: the restore path only allows a same-summary continuation; any other disk version conflicts. */
export function resolveMissingRestoreOutcome(
  expectedSha256: string,
  diskSha256: string
): 'same' | 'conflict' {
  return expectedSha256 === diskSha256 ? 'same' : 'conflict';
}

export type VaultFlashcardChange = {
  path: string;
  revision: number;
};

export type VaultFlashcardSyncState = {
  nextRevision: number;
  changes: Record<string, number>;
  needsFullSync: boolean;
  externalEpoch: number;
};

export function createVaultFlashcardSyncState(
  initial: { nextRevision?: number; externalEpoch?: number } = {}
): VaultFlashcardSyncState {
  return {
    nextRevision: initial.nextRevision ?? 0,
    changes: {},
    needsFullSync: false,
    externalEpoch: initial.externalEpoch ?? 0
  };
}

/** Records a persisted note write with a monotonic revision so flushAll never loses sync scope. */
export function recordVaultFlashcardChange(
  state: VaultFlashcardSyncState,
  relPath: string
): VaultFlashcardSyncState {
  const normalized = relPath.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) return state;
  const nextRevision = state.nextRevision + 1;
  return {
    ...state,
    nextRevision,
    changes: { ...state.changes, [normalized]: nextRevision }
  };
}

export function listVaultFlashcardChanges(
  state: VaultFlashcardSyncState
): VaultFlashcardChange[] {
  return Object.entries(state.changes)
    .map(([path, revision]) => ({ path, revision }))
    .sort((a, b) => a.revision - b.revision || a.path.localeCompare(b.path));
}

export function markVaultFlashcardFullSyncNeeded(
  state: VaultFlashcardSyncState
): VaultFlashcardSyncState {
  return {
    ...state,
    needsFullSync: true,
    externalEpoch: state.externalEpoch + 1
  };
}

/** Consumes only entries whose recorded revision still matches the revision synced successfully. */
export function consumeVaultFlashcardChanges(
  state: VaultFlashcardSyncState,
  synced: readonly VaultFlashcardChange[]
): VaultFlashcardSyncState {
  if (synced.length === 0) return state;
  let nextChanges: Record<string, number> | null = null;
  for (const item of synced) {
    if (state.changes[item.path] !== item.revision) continue;
    if (!nextChanges) nextChanges = { ...state.changes };
    delete nextChanges[item.path];
  }
  return nextChanges ? { ...state, changes: nextChanges } : state;
}

/** Consumes a full sync snapshot without discarding edits or external events that arrived mid-flight. */
export function consumeVaultFlashcardFullSync(
  state: VaultFlashcardSyncState,
  snapshot: { changes: readonly VaultFlashcardChange[]; externalEpoch: number }
): VaultFlashcardSyncState {
  const afterChanges = consumeVaultFlashcardChanges(state, snapshot.changes);
  if (afterChanges.externalEpoch !== snapshot.externalEpoch) return afterChanges;
  if (!afterChanges.needsFullSync) return afterChanges;
  return { ...afterChanges, needsFullSync: false };
}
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
        contentEpoch: 0,
        draftRevision: 0,
        conflict: null,
        failedContentEpoch: null,
        viewMode: 'live',
        lastAccess: state.clock + 1
      };
      return activate({ ...state, tabs: [...tabs, tab], nextId: state.nextId + 1 }, tabId);
    }
    case 'closeTab':
    case 'forceCloseTab': {
      const tab = state.tabs.find((t) => t.tabId === action.tabId);
      if (!tab) return state;
      if (action.type === 'closeTab' && tab.dirty) return { ...state, notice: '请先保存更改' };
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
            ? {
                ...t,
                body: action.body,
                dirty: action.body !== t.savedBody,
                draftRevision: t.body === action.body ? t.draftRevision : t.draftRevision + 1
              }
            : t
        )
      };
    case 'markTabContentEpoch':
      return {
        ...state,
        tabs: state.tabs.map((t) =>
          t.tabId === action.tabId ? { ...t, contentEpoch: t.contentEpoch + 1 } : t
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
                missing: false,
                conflict: null,
                failedContentEpoch: null
              }
            : t
        )
      };
    case 'markTabConflict':
      return {
        ...state,
        tabs: state.tabs.map((t) =>
          t.tabId === action.tabId
            ? {
                ...t,
                conflict: action.conflictPayload,
                failedContentEpoch: t.contentEpoch
              }
            : t
        )
      };
    case 'markTabFailure':
      return {
        ...state,
        tabs: state.tabs.map((t) =>
          t.tabId === action.tabId
            ? { ...t, conflict: action.failure, failedContentEpoch: t.contentEpoch }
            : t
        )
      };
    case 'clearTabFailure':
      return {
        ...state,
        tabs: state.tabs.map((t) =>
          t.tabId === action.tabId ? { ...t, conflict: null, failedContentEpoch: null } : t
        )
      };
    case 'clearTabFailureIf':
      return {
        ...state,
        tabs: state.tabs.map((t) =>
          t.tabId === action.tabId &&
          t.conflict?.code === action.failureCode &&
          t.conflict.error === action.failureError
            ? { ...t, conflict: null, failedContentEpoch: null }
            : t
        )
      };
    case 'markTabMissing':
      return {
        ...state,
        tabs: state.tabs.map((t) => (t.relPath === action.relPath ? { ...t, missing: true } : t))
      };
    case 'clearTabMissing':
      return {
        ...state,
        tabs: state.tabs.map((t) => (t.tabId === action.tabId ? { ...t, missing: false } : t))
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
