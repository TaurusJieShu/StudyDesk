import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  VaultChangedEvent,
  VaultDocument,
  VaultWorkspaceApi,
  VaultPropertyPatchOp
} from '../../../../shared/vaultWorkspace';
import { VaultSaveQueue } from './vaultSaveQueue';
import {
  createVaultTabsState,
  vaultTabsReducer,
  type VaultTabsAction,
  type VaultTabsState,
  type VaultViewMode
} from './vaultTabsState';

type ToastFn = (tone: 'info' | 'success' | 'error', text: string) => void;

export type OpenVaultDocumentOptions = {
  viewMode?: VaultViewMode;
  document?: VaultDocument;
};

function getVaultWorkspaceApi(): VaultWorkspaceApi | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.studydesk?.vaultWorkspace;
}

function mapMovedRelPath(
  relPath: string,
  oldRelPath: string,
  newRelPath: string,
  isDir: boolean
): string {
  if (relPath === oldRelPath) return newRelPath;
  if (isDir && relPath.startsWith(`${oldRelPath}/`))
    return `${newRelPath}${relPath.slice(oldRelPath.length)}`;
  return relPath;
}

export function useVaultWorkspaceHost(options: {
  vaultPath: string;
  enabled?: boolean;
  onToast?: ToastFn;
}) {
  const enabled = options.enabled !== false;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const onToastRef = useRef(options.onToast);
  onToastRef.current = options.onToast;
  const vaultPathRef = useRef(options.vaultPath);
  vaultPathRef.current = options.vaultPath;

  const stateRef = useRef<VaultTabsState>(createVaultTabsState());
  const [, bumpRender] = useState(0);
  const rerender = useCallback(() => bumpRender((n) => n + 1), []);
  const documentsRef = useRef<Record<string, VaultDocument | undefined>>({});
  const epochsRef = useRef<Record<string, number>>({});
  const saveStatusRef = useRef<Record<string, string>>({});
  const composingRef = useRef<Set<string>>(new Set());
  const externalNoticeShaRef = useRef<Record<string, string>>({});
  const recentWritesRef = useRef<Map<string, number>>(new Map());
  const pendingNavigationRef = useRef<Array<() => void>>([]);
  const loadingPathsRef = useRef<Set<string>>(new Set());
  const [assetVersion, setAssetVersion] = useState(0);
  const assetVersionRef = useRef(0);

  const queueRef = useRef<VaultSaveQueue | null>(null);
  const applyAction = useCallback(
    (action: VaultTabsAction) => {
      const previous = stateRef.current;
      const protectedTabIds = previous.tabs
        .filter((tab) => composingRef.current.has(tab.tabId) || queueRef.current?.isBusy(tab.tabId))
        .map((tab) => tab.tabId);
      const adjusted =
        action.type === 'openTab' || action.type === 'goBack' || action.type === 'goForward'
          ? { ...action, protectedTabIds }
          : action;
      stateRef.current = vaultTabsReducer(previous, adjusted);
      for (const tab of previous.tabs) {
        if (stateRef.current.tabs.some((item) => item.tabId === tab.tabId)) continue;
        queueRef.current?.remove(tab.tabId);
        delete documentsRef.current[tab.tabId];
        delete epochsRef.current[tab.tabId];
        delete saveStatusRef.current[tab.tabId];
        delete externalNoticeShaRef.current[tab.tabId];
      }
      rerender();
    },
    [rerender]
  );

  const getQueue = useCallback((): VaultSaveQueue => {
    if (queueRef.current) return queueRef.current;
    queueRef.current = new VaultSaveQueue({
      debounceMs: 800,
      save: async (req) => {
        const api = getVaultWorkspaceApi();
        if (!api) return { ok: false, code: 'error', error: '当前环境未接入笔记库工作区' };
        return api.saveDocument(req);
      },
      onSaved: (commit, result) => {
        if (epochsRef.current[commit.tabId] !== commit.epoch) return;
        const tab = stateRef.current.tabs.find((t) => t.tabId === commit.tabId);
        const now = Date.now();
        if (result.opId)
          recentWritesRef.current.set(
            JSON.stringify([commit.vaultId, commit.relPath, result.opId, result.sha256]),
            now
          );
        for (const [key, ts] of recentWritesRef.current) {
          if (now - ts > 30_000) recentWritesRef.current.delete(key);
        }
        applyAction({
          type: 'markTabSaved',
          tabId: commit.tabId,
          sha256: result.sha256,
          mtimeMs: result.mtimeMs,
          savedBody: commit.body
        });
        saveStatusRef.current[commit.tabId] = result.unchanged ? '已是最新' : '已保存';
        delete externalNoticeShaRef.current[commit.tabId];
        if (tab) {
          const doc = documentsRef.current[commit.tabId];
          if (doc && doc.sha256 === result.sha256 && doc.body === commit.body) {
            documentsRef.current[commit.tabId] = { ...doc, mtimeMs: result.mtimeMs };
          } else if (doc) {
            void getVaultWorkspaceApi()
              ?.readDocument(tab.relPath)
              .then((res) => {
                if (
                  res.ok &&
                  epochsRef.current[commit.tabId] === commit.epoch &&
                  res.document.sha256 === result.sha256
                ) {
                  documentsRef.current[commit.tabId] = res.document;
                  rerender();
                }
              });
          }
        }
        rerender();
      },
      onPaused: (commit, result) => {
        if (epochsRef.current[commit.tabId] !== commit.epoch) return;
        if (result.code === 'conflict') {
          applyAction({ type: 'markTabConflict', tabId: commit.tabId, conflictPayload: result });
          saveStatusRef.current[commit.tabId] = '保存冲突';
        } else {
          saveStatusRef.current[commit.tabId] =
            result.code === 'locked' ? '只读锁定' : `保存失败：${result.error}`;
          onToastRef.current?.('error', `保存失败：${result.error}`);
        }
        rerender();
      }
    });
    return queueRef.current;
  }, [applyAction, rerender]);

  const updateDocumentMeta = useCallback((tabId: string, doc: VaultDocument) => {
    documentsRef.current[tabId] = doc;
    const nextVersion = Math.max(assetVersionRef.current, doc.assetVersion);
    if (nextVersion !== assetVersionRef.current) {
      assetVersionRef.current = nextVersion;
      setAssetVersion(nextVersion);
    }
  }, []);

  const loadDocumentIntoTab = useCallback(
    async (tabId: string, relPath: string, provided?: VaultDocument): Promise<boolean> => {
      let doc = provided;
      if (!doc) {
        const api = getVaultWorkspaceApi();
        if (!api) return false;
        const res = await api.readDocument(relPath);
        if (!res.ok) {
          if (res.code === 'missing') {
            applyAction({ type: 'markTabMissing', relPath });
            onToastRef.current?.('error', `笔记不存在或已被移动：${relPath}`);
          } else {
            onToastRef.current?.('error', `读取笔记失败：${res.error}`);
          }
          return false;
        }
        doc = res.document;
      }
      const tab = stateRef.current.tabs.find((t) => t.tabId === tabId);
      if (!tab) return false;
      updateDocumentMeta(tabId, doc);
      applyAction({ type: 'updateTabDraft', tabId, body: doc.body });
      applyAction({
        type: 'markTabSaved',
        tabId,
        sha256: doc.sha256,
        mtimeMs: doc.mtimeMs,
        savedBody: doc.body
      });
      epochsRef.current[tabId] = getQueue().register({
        vaultId: vaultPathRef.current || 'vault',
        tabId,
        relPath: doc.relPath,
        body: doc.body,
        sha256: doc.sha256
      });
      saveStatusRef.current[tabId] = '已加载';
      rerender();
      return true;
    },
    [applyAction, getQueue, rerender, updateDocumentMeta]
  );

  const openDocument = useCallback(
    async (rawRelPath: string, opts?: OpenVaultDocumentOptions): Promise<void> => {
      if (composingRef.current.has(stateRef.current.activeTabId ?? '')) {
        pendingNavigationRef.current.push(() => {
          void openDocument(rawRelPath, opts);
        });
        return;
      }
      const relPath = rawRelPath.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!relPath) return;
      const applyViewMode = (tabId: string) => {
        if (!opts?.viewMode) return;
        const tab = stateRef.current.tabs.find((t) => t.tabId === tabId);
        if (tab) applyAction({ type: 'setTabViewMode', tabId, viewMode: opts.viewMode! });
      };
      const existing = stateRef.current.tabs.find((t) => t.relPath === relPath);
      if (existing) {
        applyAction({ type: 'setActiveTab', tabId: existing.tabId });
        applyViewMode(existing.tabId);
        if (!documentsRef.current[existing.tabId]) {
          await loadDocumentIntoTab(existing.tabId, relPath, opts?.document);
        }
        return;
      }
      if (opts?.document) {
        const doc = opts.document;
        const prevTabIds = new Set(stateRef.current.tabs.map((t) => t.tabId));
        applyAction({ type: 'openTab', relPath: doc.relPath });
        const tab =
          stateRef.current.tabs.find(
            (t) => t.relPath === doc.relPath && !prevTabIds.has(t.tabId)
          ) ?? stateRef.current.tabs.find((t) => t.relPath === doc.relPath);
        if (!tab) {
          onToastRef.current?.('info', stateRef.current.notice ?? '无法打开新标签');
          return;
        }
        applyViewMode(tab.tabId);
        await loadDocumentIntoTab(tab.tabId, doc.relPath, doc);
        return;
      }

      const api = getVaultWorkspaceApi();
      if (!api) return;
      if (loadingPathsRef.current.has(relPath)) {
        return;
      }
      loadingPathsRef.current.add(relPath);
      try {
        const res = await api.readDocument(relPath);
        if (!res.ok) {
          if (res.code === 'missing') {
            onToastRef.current?.('error', `笔记不存在或已被移动：${relPath}`);
          } else {
            onToastRef.current?.('error', `无法打开笔记：${res.error}`);
          }
          return;
        }
        const doc = res.document;
        if (composingRef.current.has(stateRef.current.activeTabId ?? '')) {
          pendingNavigationRef.current.push(() => {
            void openDocument(doc.relPath, { ...opts, document: doc });
          });
          return;
        }
        const already = stateRef.current.tabs.find((t) => t.relPath === doc.relPath);
        const prevTabIds = new Set(stateRef.current.tabs.map((t) => t.tabId));
        applyAction({ type: 'openTab', relPath: doc.relPath });
        const tab =
          stateRef.current.tabs.find(
            (t) => t.relPath === doc.relPath && !prevTabIds.has(t.tabId)
          ) ?? stateRef.current.tabs.find((t) => t.relPath === doc.relPath);
        if (tab) {
          applyViewMode(tab.tabId);
          if (already && tab.dirty) {
            updateDocumentMeta(tab.tabId, doc);
            applyAction({ type: 'setActiveTab', tabId: tab.tabId });
            rerender();
          } else {
            await loadDocumentIntoTab(tab.tabId, doc.relPath, doc);
          }
        } else {
          onToastRef.current?.('info', stateRef.current.notice ?? '标签数量已达上限，请先关闭标签');
        }
      } catch (error) {
        onToastRef.current?.(
          'error',
          `打开笔记异常：${error instanceof Error ? error.message : String(error)}`
        );
      } finally {
        loadingPathsRef.current.delete(relPath);
      }
    },
    [applyAction, loadDocumentIntoTab, rerender, updateDocumentMeta]
  );

  const closeTab = useCallback(
    async (tabId: string): Promise<void> => {
      const tab = stateRef.current.tabs.find((t) => t.tabId === tabId);
      if (!tab) return;
      const queue = getQueue();
      {
        const ok = await queue.flushTab(tabId);
        if (!ok) {
          onToastRef.current?.('info', '笔记有未保存更改，请先保存或解决冲突后再关闭标签');
          return;
        }
      }
      queue.remove(tabId);
      delete documentsRef.current[tabId];
      delete saveStatusRef.current[tabId];
      delete epochsRef.current[tabId];
      applyAction({ type: 'closeTab', tabId });
    },
    [applyAction, getQueue]
  );

  const dispatchRef = useRef<(action: VaultTabsAction) => void>(() => {});
  const dispatch = useCallback(
    (action: VaultTabsAction) => {
      if (action.type === 'closeTab') {
        void closeTab(action.tabId);
        return;
      }
      if (
        ['setActiveTab', 'setTabViewMode', 'goBack', 'goForward'].includes(action.type) &&
        composingRef.current.has(stateRef.current.activeTabId ?? '')
      ) {
        pendingNavigationRef.current.push(() => dispatchRef.current(action));
        return;
      }
      applyAction(action);
      if (action.type === 'goBack' || action.type === 'goForward') {
        const tab = stateRef.current.tabs.find(
          (item) => item.tabId === stateRef.current.activeTabId
        );
        if (tab && !documentsRef.current[tab.tabId])
          void loadDocumentIntoTab(tab.tabId, tab.relPath);
      }
    },
    [applyAction, closeTab, loadDocumentIntoTab]
  );

  dispatchRef.current = dispatch;

  const updateDraft = useCallback(
    (tabId: string, body: string) => {
      applyAction({ type: 'updateTabDraft', tabId, body });
      getQueue().update(tabId, body);
      saveStatusRef.current[tabId] = '编辑中…';
    },
    [applyAction, getQueue]
  );

  const setComposing = useCallback(
    (tabId: string, composing: boolean) => {
      if (composing) composingRef.current.add(tabId);
      if (composing) getQueue().setComposing(tabId, true);
      else
        queueMicrotask(() => {
          composingRef.current.delete(tabId);
          getQueue().setComposing(tabId, false);
          const pending = pendingNavigationRef.current.splice(0);
          pending.forEach((run) => run());
        });
    },
    [getQueue]
  );

  const saveTab = useCallback(
    async (tabId: string): Promise<boolean> => {
      const ok = await getQueue().flushTab(tabId);
      if (!ok) {
        const tab = stateRef.current.tabs.find((t) => t.tabId === tabId);
        if (tab?.dirty && !tab.conflict)
          onToastRef.current?.('info', '笔记正在编辑组合输入或已锁定');
      } else {
        const tab = stateRef.current.tabs.find((t) => t.tabId === tabId);
        if (tab?.dirty) saveStatusRef.current[tabId] = '正在保存…';
      }
      rerender();
      return ok;
    },
    [getQueue, rerender]
  );

  const patchProperties = useCallback(
    async (
      tabId: string,
      operations: VaultPropertyPatchOp[]
    ): Promise<{ ok: boolean; error?: string }> => {
      const api = getVaultWorkspaceApi();
      if (!api?.patchProperties) return { ok: false, error: '属性编辑不可用' };
      if (!(await getQueue().flushTab(tabId))) return { ok: false, error: '请先解决未保存的更改' };
      const tab = stateRef.current.tabs.find((item) => item.tabId === tabId);
      if (!tab || composingRef.current.has(tabId)) return { ok: false, error: '笔记不可编辑' };
      getQueue().setComposing(tabId, true);
      try {
        const result = await api.patchProperties({
          relPath: tab.relPath,
          expectedSha256: tab.sha256,
          operations
        });
        if (!result.ok) return result;
        const current = stateRef.current.tabs.find((item) => item.tabId === tabId);
        if (!current || current.relPath !== tab.relPath) return { ok: true };
        updateDocumentMeta(tabId, result.document);
        getQueue().rebaseProperties(tabId, result.document.sha256);
        applyAction({
          type: 'markTabSaved',
          tabId,
          sha256: result.document.sha256,
          mtimeMs: result.document.mtimeMs,
          savedBody: result.document.body
        });
        onToastRef.current?.('success', '属性已保存');
        rerender();
        return { ok: true };
      } catch (error) {
        return { ok: false, error: String(error) };
      } finally {
        getQueue().setComposing(tabId, composingRef.current.has(tabId));
      }
    },
    [applyAction, getQueue, rerender, updateDocumentMeta]
  );

  const flushAll = useCallback(async (): Promise<boolean> => {
    return getQueue().flushAll();
  }, [getQueue]);

  const reloadTab = useCallback(
    async (tabId: string): Promise<void> => {
      const tab = stateRef.current.tabs.find((t) => t.tabId === tabId);
      if (!tab) return;
      await loadDocumentIntoTab(tabId, tab.relPath);
    },
    [loadDocumentIntoTab]
  );

  const overwriteTab = useCallback(
    async (tabId: string, diskSha256: string): Promise<void> => {
      await getQueue().overwrite(tabId, diskSha256);
      rerender();
    },
    [getQueue, rerender]
  );

  const removeTabImmediate = useCallback(
    (tabId: string) => {
      getQueue().remove(tabId);
      delete documentsRef.current[tabId];
      delete saveStatusRef.current[tabId];
      delete epochsRef.current[tabId];
      applyAction({ type: 'closeTab', tabId });
    },
    [applyAction, getQueue]
  );

  const handleExternalEvent = useCallback(
    async (event: VaultChangedEvent) => {
      if (
        typeof event.assetVersion === 'number' &&
        event.assetVersion !== assetVersionRef.current
      ) {
        assetVersionRef.current = event.assetVersion;
        setAssetVersion(event.assetVersion);
      }
      if (event.kind === 'asset') return;

      const oldRelPath = event.oldRelPath;
      const newRelPath = event.newRelPath;
      if (event.kind === 'moved' && oldRelPath && newRelPath) {
        for (const tab of stateRef.current.tabs) {
          const nextPath = mapMovedRelPath(
            tab.relPath,
            oldRelPath,
            newRelPath,
            Boolean(event.isDirectory)
          );
          if (nextPath !== tab.relPath) {
            getQueue().move(tab.tabId, nextPath);
            const doc = documentsRef.current[tab.tabId];
            if (doc) {
              documentsRef.current[tab.tabId] = {
                ...doc,
                relPath: nextPath,
                name: nextPath.split('/').pop() ?? doc.name
              };
            }
          }
        }
        applyAction({
          type: 'applyExternalRelPathMove',
          oldRelPath,
          newRelPath,
          isDirectory: Boolean(event.isDirectory)
        });
      }

      if (event.kind === 'trashed') {
        const paths = new Set(event.relPaths);
        if (oldRelPath) paths.add(oldRelPath);
        for (const tab of [...stateRef.current.tabs]) {
          const hit =
            paths.has(tab.relPath) ||
            (event.isDirectory && oldRelPath && tab.relPath.startsWith(`${oldRelPath}/`));
          if (!hit) continue;
          if (tab.dirty || getQueue().isBusy(tab.tabId)) {
            applyAction({ type: 'markTabMissing', relPath: tab.relPath });
            onToastRef.current?.('error', `外部删除了已打开且有未保存更改的笔记：${tab.relPath}`);
          } else {
            removeTabImmediate(tab.tabId);
          }
        }
      }

      const api = getVaultWorkspaceApi();
      if (!api) return;
      const relFilter = new Set(event.relPaths ?? []);
      for (const tab of stateRef.current.tabs) {
        if (
          relFilter.size > 0 &&
          !event.fullRefresh &&
          event.kind !== 'moved' &&
          !relFilter.has(tab.relPath)
        ) {
          continue;
        }
        if (composingRef.current.has(tab.tabId)) continue;
        await getQueue().waitForFlight(tab.tabId);
        if (
          composingRef.current.has(tab.tabId) ||
          !stateRef.current.tabs.some(
            (item) => item.tabId === tab.tabId && item.relPath === tab.relPath
          )
        )
          continue;
        const res = await api.readDocument(tab.relPath).catch(() => null);
        if (!res) continue;
        if (!res.ok) {
          if (res.code === 'missing' && !tab.dirty) {
            applyAction({ type: 'markTabMissing', relPath: tab.relPath });
          }
          continue;
        }
        const doc = res.document;
        const key = JSON.stringify([
          vaultPathRef.current || 'vault',
          tab.relPath,
          event.opId,
          doc.sha256
        ]);
        const writtenAt =
          event.opId && event.newSha256 === doc.sha256
            ? recentWritesRef.current.get(key)
            : undefined;
        if (writtenAt !== undefined && Date.now() - writtenAt < 30_000) continue;
        const current = stateRef.current.tabs.find((t) => t.tabId === tab.tabId);
        if (!current) continue;
        updateDocumentMeta(tab.tabId, doc);
        if (doc.sha256 === current.sha256) {
          if (!current.dirty && !current.conflict)
            applyAction({
              type: 'markTabSaved',
              tabId: tab.tabId,
              sha256: doc.sha256,
              mtimeMs: doc.mtimeMs,
              savedBody: current.savedBody
            });
          continue;
        }
        if (!current.dirty) {
          applyAction({ type: 'updateTabDraft', tabId: tab.tabId, body: doc.body });
          applyAction({
            type: 'markTabSaved',
            tabId: tab.tabId,
            sha256: doc.sha256,
            mtimeMs: doc.mtimeMs,
            savedBody: doc.body
          });
          getQueue().reload(tab.tabId, doc.body, doc.sha256);
          saveStatusRef.current[tab.tabId] = '已同步外部修改';
          rerender();
        } else if (externalNoticeShaRef.current[tab.tabId] !== doc.sha256) {
          externalNoticeShaRef.current[tab.tabId] = doc.sha256;
          saveStatusRef.current[tab.tabId] = '磁盘已被外部修改';
          onToastRef.current?.(
            'info',
            `「${current.title}」已被外部修改，本地未保存草稿已保留（可另存副本或对比后覆盖）`
          );
          rerender();
        }
      }
    },
    [applyAction, getQueue, removeTabImmediate, rerender, updateDocumentMeta]
  );

  useEffect(() => {
    if (!enabled) return;
    const api = getVaultWorkspaceApi();
    if (!api) return;
    const unsubscribe = api.onChanged((event) => {
      void handleExternalEvent(event);
    });
    return unsubscribe;
  }, [enabled, handleExternalEvent]);

  return useMemo(
    () => ({
      get state() {
        return stateRef.current;
      },
      get documents() {
        return documentsRef.current;
      },
      get saveStatus() {
        return saveStatusRef.current;
      },
      assetVersion,
      dispatch,
      openDocument,
      closeTab,
      removeTabImmediate,
      updateDraft,
      setComposing,
      saveTab,
      patchProperties,
      flushAll,
      hasPending: () => getQueue().hasPending(),
      reloadTab,
      overwriteTab
    }),
    [
      assetVersion,
      dispatch,
      openDocument,
      closeTab,
      removeTabImmediate,
      updateDraft,
      setComposing,
      saveTab,
      patchProperties,
      flushAll,
      reloadTab,
      overwriteTab
    ]
  );
}

export type VaultWorkspaceHost = ReturnType<typeof useVaultWorkspaceHost>;
