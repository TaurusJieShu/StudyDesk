import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  VaultChangedEvent,
  VaultDocument,
  VaultSaveDocumentResult,
  VaultWorkspaceApi,
  VaultPropertyPatchOp
} from '../../../../shared/vaultWorkspace';
import { VaultSaveQueue } from './vaultSaveQueue';
import { isVaultCopyCloseEligible } from './vaultCopyRecovery';
import {
  consumeVaultFlashcardChanges,
  consumeVaultFlashcardFullSync,
  createVaultFlashcardSyncState,
  createVaultTabsState,
  listVaultFlashcardChanges,
  markVaultFlashcardFullSyncNeeded,
  planVaultTabClose,
  planTrashedTabs,
  recordVaultFlashcardChange,
  resolveMissingRestoreOutcome,
  vaultTabsReducer,
  type VaultFlashcardChange,
  type VaultFlashcardSyncState,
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
  const failureRef = useRef<Record<string, Extract<VaultSaveDocumentResult, { ok: false }>>>({});
  const copySnapshotRef = useRef<{
    tabId: string;
    body: string;
    contentEpoch: number;
    draftRevision: number;
    failedContentEpoch: number | null;
    failureCode: string;
    failureError: string;
    failureGeneration: number;
  } | null>(null);
  const composingRef = useRef<Set<string>>(new Set());
  const externalNoticeShaRef = useRef<Record<string, string>>({});
  const recentWritesRef = useRef<Map<string, number>>(new Map());
  const recentWriteOpIdsRef = useRef<Map<string, number>>(new Map());
  const flashcardSyncRef = useRef<VaultFlashcardSyncState>(createVaultFlashcardSyncState());
  const prevVaultPathRef = useRef<string>(options.vaultPath);
  const pendingNavigationRef = useRef<Array<() => void>>([]);
  const loadingPathsRef = useRef<Set<string>>(new Set());
  const [assetVersion, setAssetVersion] = useState(0);
  const assetVersionRef = useRef(0);

  useEffect(() => {
    if (prevVaultPathRef.current === options.vaultPath) return;
    prevVaultPathRef.current = options.vaultPath;
    recentWriteOpIdsRef.current.clear();
    flashcardSyncRef.current = createVaultFlashcardSyncState({
      nextRevision: flashcardSyncRef.current.nextRevision,
      externalEpoch: flashcardSyncRef.current.externalEpoch + 1
    });
  }, [options.vaultPath]);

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
      if (copySnapshotRef.current) {
        const expected = copySnapshotRef.current;
        const tabId = expected.tabId;
        const tab = stateRef.current.tabs.find((item) => item.tabId === tabId);
        if (
          !tab ||
          tab.body !== expected.body ||
          tab.contentEpoch !== expected.contentEpoch ||
          tab.draftRevision !== expected.draftRevision ||
          tab.conflict?.code !== expected.failureCode ||
          tab.conflict.error !== expected.failureError
        )
          copySnapshotRef.current = null;
      }
      for (const tab of previous.tabs) {
        if (stateRef.current.tabs.some((item) => item.tabId === tab.tabId)) continue;
        queueRef.current?.remove(tab.tabId);
        delete failureRef.current[tab.tabId];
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
        const now = Date.now();
        for (const [opId, ts] of recentWriteOpIdsRef.current) {
          if (now - ts > 30_000) recentWriteOpIdsRef.current.delete(opId);
        }
        if (req.opId) recentWriteOpIdsRef.current.set(req.opId, now);
        try {
          const result = await api.saveDocument(req);
          if (!result.ok && req.opId) recentWriteOpIdsRef.current.delete(req.opId);
          return result;
        } catch (error) {
          if (req.opId) recentWriteOpIdsRef.current.delete(req.opId);
          throw error;
        }
      },
      onSaved: (commit, result) => {
        if (!result.unchanged) {
          flashcardSyncRef.current = recordVaultFlashcardChange(
            flashcardSyncRef.current,
            commit.relPath
          );
        }
        if (epochsRef.current[commit.tabId] !== commit.epoch) return;
        delete failureRef.current[commit.tabId];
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
        failureRef.current[commit.tabId] = result;
        if (result.code === 'conflict') {
          applyAction({ type: 'markTabConflict', tabId: commit.tabId, conflictPayload: result });
          saveStatusRef.current[commit.tabId] = '保存冲突';
        } else {
          applyAction({ type: 'markTabFailure', tabId: commit.tabId, failure: result });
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
    const snapshot = copySnapshotRef.current;
    if (snapshot?.tabId === tabId && snapshot.failedContentEpoch !== null) {
      const tab = stateRef.current.tabs.find((item) => item.tabId === tabId);
      if (tab && tab.contentEpoch !== snapshot.contentEpoch) copySnapshotRef.current = null;
    }
    documentsRef.current[tabId] = doc;
    const nextVersion = Math.max(assetVersionRef.current, doc.assetVersion);
    if (nextVersion !== assetVersionRef.current) {
      assetVersionRef.current = nextVersion;
      setAssetVersion(nextVersion);
    }
  }, []);

  const bumpContentEpoch = useCallback(
    (tabId: string) => {
      applyAction({ type: 'markTabContentEpoch', tabId });
    },
    [applyAction]
  );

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
            failureRef.current[tabId] = {
              ok: false,
              code: 'missing',
              error: '笔记文件已移除或移动'
            };
            const tab = stateRef.current.tabs.find((t) => t.tabId === tabId);
            if (tab?.dirty) getQueue().pauseMissing(tabId, '笔记文件已移除或移动');
            else getQueue().remove(tabId);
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
      if (copySnapshotRef.current?.tabId === tabId) copySnapshotRef.current = null;
      updateDocumentMeta(tabId, doc);
      applyAction({ type: 'updateTabDraft', tabId, body: doc.body });
      bumpContentEpoch(tabId);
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
      delete failureRef.current[tabId];
      getQueue().acceptDiskRevision(tabId, doc.body, doc.sha256);
      rerender();
      return true;
    },
    [applyAction, bumpContentEpoch, getQueue, rerender, updateDocumentMeta]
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
      if (!queue.entrySnapshot(tabId)) {
        // V03: a restored/clean tab may have no queue entry; the reducer is the
        // only authority for whether an ordinary close is allowed.
        const planned = planVaultTabClose(stateRef.current, tabId);
        if (!planned.closed) {
          onToastRef.current?.('info', '笔记有未保存更改，请先保存或解决冲突后再关闭标签');
          return;
        }
        queue.remove(tabId);
        delete failureRef.current[tabId];
        delete documentsRef.current[tabId];
        delete saveStatusRef.current[tabId];
        delete epochsRef.current[tabId];
        if (copySnapshotRef.current?.tabId === tabId) copySnapshotRef.current = null;
        stateRef.current = planned.state;
        rerender();
        return;
      }
      const ok = await queue.flushTab(tabId);
      if (!ok) {
        // V03: never delete the queue/failure/doc before the reducer accepted the close.
        onToastRef.current?.('info', '笔记有未保存更改，请先保存或解决冲突后再关闭标签');
        return;
      }
      const planned = planVaultTabClose(stateRef.current, tabId);
      if (!planned.closed) {
        onToastRef.current?.('info', '笔记有未保存更改，请先保存或解决冲突后再关闭标签');
        return;
      }
      if (copySnapshotRef.current?.tabId === tabId) copySnapshotRef.current = null;
      queue.remove(tabId);
      delete failureRef.current[tabId];
      delete documentsRef.current[tabId];
      delete saveStatusRef.current[tabId];
      delete epochsRef.current[tabId];
      stateRef.current = planned.state;
      rerender();
    },
    [getQueue, rerender]
  );

  const retryTab = useCallback(
    async (tabId: string): Promise<boolean> => {
      const queue = getQueue();
      const failure = queue.failure(tabId);
      const missing =
        failure?.code === 'missing' || failureRef.current[tabId]?.code === 'missing';
      if (missing) {
        const tab = stateRef.current.tabs.find((item) => item.tabId === tabId);
        if (!tab) return false;
        if (tab.dirty || failure?.code === 'missing') {
          const res = await getVaultWorkspaceApi()
            ?.readDocument(tab.relPath)
            .catch(() => null);
          if (!res?.ok) return false;
          updateDocumentMeta(tabId, res.document);
          const resumed = resolveMissingRestoreOutcome(
            queue.expectedSha256(tabId) ?? '',
            res.document.sha256
          );
          if (resumed === 'conflict') {
            delete failureRef.current[tabId];
            getQueue().conflictMissing(tabId, {
              sha256: res.document.sha256,
              mtimeMs: res.document.mtimeMs,
              body: res.document.body
            });
            applyAction({
              type: 'markTabConflict',
              tabId,
              conflictPayload: {
                ok: false,
                code: 'conflict',
                error: '文件恢复后的内容与本地草稿所基于的版本不一致',
                diskSha256: res.document.sha256,
                diskMtimeMs: res.document.mtimeMs,
                diskBody: res.document.body,
                diskDocument: res.document
              }
            });
            failureRef.current[tabId] = {
              ok: false,
              code: 'conflict',
              error: '文件恢复后的内容与本地草稿所基于的版本不一致',
              diskSha256: res.document.sha256,
              diskMtimeMs: res.document.mtimeMs,
              diskBody: res.document.body,
              diskDocument: res.document
            };
            saveStatusRef.current[tabId] = '保存冲突';
            onToastRef.current?.('info', '文件已恢复但内容不同，本地草稿已转为冲突');
            rerender();
            return false;
          }
          if (resumed === 'same') {
            queue.resumeMissingIfSame(tabId, res.document.sha256);
            delete failureRef.current[tabId];
            applyAction({ type: 'clearTabMissing', tabId });
            applyAction({ type: 'clearTabFailureIf', tabId, failureCode: 'missing', failureError: '笔记文件已移除或移动' });
            saveStatusRef.current[tabId] = '正在续写已恢复的笔记…';
            rerender();
            const ok = await queue.flushTab(tabId);
            if (ok) {
              applyAction({ type: 'clearTabFailure', tabId });
              saveStatusRef.current[tabId] = '已保存';
            }
            rerender();
            return ok;
          }
          return false;
        }
        delete failureRef.current[tabId];
        const ok = await loadDocumentIntoTab(tabId, tab.relPath);
        if (ok) {
          delete failureRef.current[tabId];
          applyAction({ type: 'clearTabMissing', tabId });
          rerender();
        }
        return ok;
      }
      if (!failure) {
        const ok = await queue.flushTab(tabId);
        rerender();
        return ok;
      }
      if (failure.code === 'locked') {
        saveStatusRef.current[tabId] = '正在重新检查锁定…';
        rerender();
        const tab = stateRef.current.tabs.find((item) => item.tabId === tabId);
        if (tab) {
          const doc = await getVaultWorkspaceApi()
            ?.readDocument(tab.relPath)
            .catch(() => null);
          if (doc?.ok) updateDocumentMeta(tabId, doc.document);
        }
      }
      const ok = await queue.retry(tabId);
      if (ok) {
        delete failureRef.current[tabId];
        applyAction({ type: 'clearTabFailure', tabId });
        saveStatusRef.current[tabId] = '已重试保存';
        if (copySnapshotRef.current?.tabId === tabId) copySnapshotRef.current = null;
      }
      rerender();
      return ok;
    },
    [applyAction, getQueue, loadDocumentIntoTab, rerender, updateDocumentMeta]
  );

  const markCopiedDraft = useCallback(
    (
      tabId: string,
      copyRelPath: string,
      snapshot: {
        body: string;
        contentEpoch: number;
        draftRevision: number;
        failedContentEpoch: number | null;
        failureCode: string;
        failureError: string;
        failureGeneration: number;
      }
    ): void => {
      copySnapshotRef.current = { tabId, ...snapshot };
      void copyRelPath;
    },
    []
  );

  const clearCopiedDraft = useCallback((tabId: string): void => {
    if (copySnapshotRef.current?.tabId === tabId) copySnapshotRef.current = null;
  }, []);

  const closeFailedTab = useCallback(
    async (tabId: string): Promise<boolean> => {
      const snapshot = copySnapshotRef.current;
      const queue = getQueue();
      const failureGeneration = queue.failureGeneration(tabId);
      // Force the freshest in-memory draft to its final attempt so an in-flight
      // save either commits it or surfaces its failure before we compare bodies.
      await queue.settle(tabId);
      if (queue.isBusy(tabId)) {
        onToastRef.current?.('info', '笔记仍在写入，请稍后再关闭原草稿');
        return false;
      }
      const current = stateRef.current.tabs.find((item) => item.tabId === tabId) ?? null;
      const queueFailure = queue.failure(tabId);
      const queueEntry = queue.entrySnapshot(tabId);
      const eligible = isVaultCopyCloseEligible({
        snapshot,
        tab: current
          ? {
              tabId: current.tabId,
              body: current.body,
              contentEpoch: current.contentEpoch,
              draftRevision: current.draftRevision,
              failedContentEpoch: current.failedContentEpoch,
              missing: current.missing,
              ...(current.conflict
                ? { conflictCode: current.conflict.code, conflictError: current.conflict.error }
                : {})
            }
          : null,
        queueFailure,
        queueEntryBody: queueEntry?.body ?? null,
        tabBody: current?.body ?? null,
        failureGeneration,
        busy: queue.isBusy(tabId)
      });
      if (!eligible) {
        copySnapshotRef.current = null;
        onToastRef.current?.(
          'info',
          '原笔记在另存副本后又有更改，已保留原草稿以免丢失新正文；请重新另存或保存'
        );
        rerender();
        return false;
      }
      if (queue.hasPendingTab(tabId)) queue.remove(tabId);
      delete failureRef.current[tabId];
      copySnapshotRef.current = null;
      stateRef.current = vaultTabsReducer(stateRef.current, { type: 'forceCloseTab', tabId });
      rerender();
      return true;
    },
    [getQueue, rerender]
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
        if (tab?.dirty && !tab.conflict) {
          const failure = getQueue().failure(tabId);
          onToastRef.current?.(
            'info',
            failure ? '保存未完成，可使用「重试保存」或「另存副本」' : '笔记正在编辑组合输入'
          );
        }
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
        flashcardSyncRef.current = recordVaultFlashcardChange(
          flashcardSyncRef.current,
          tab.relPath
        );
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

  const getPendingFlashcardSync = useCallback(
    () => ({
      changes: listVaultFlashcardChanges(flashcardSyncRef.current),
      needsFullSync: flashcardSyncRef.current.needsFullSync,
      externalEpoch: flashcardSyncRef.current.externalEpoch
    }),
    []
  );

  const consumeFlashcardChanges = useCallback((synced: readonly VaultFlashcardChange[]) => {
    flashcardSyncRef.current = consumeVaultFlashcardChanges(flashcardSyncRef.current, synced);
  }, []);

  const consumeFlashcardFullSync = useCallback(
    (snapshot: { changes: readonly VaultFlashcardChange[]; externalEpoch: number }) => {
      flashcardSyncRef.current = consumeVaultFlashcardFullSync(flashcardSyncRef.current, snapshot);
    },
    []
  );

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
      const ok = await getQueue().overwrite(tabId, diskSha256);
      if (ok) delete failureRef.current[tabId];
      rerender();
    },
    [getQueue, rerender]
  );

  const removeTabImmediate = useCallback(
    (tabId: string) => {
      getQueue().remove(tabId);
      delete failureRef.current[tabId];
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
      const isLocalSaveEcho =
        event.kind === 'document' &&
        !event.fullRefresh &&
        typeof event.opId === 'string' &&
        recentWriteOpIdsRef.current.has(event.opId);
      if (!isLocalSaveEcho) {
        flashcardSyncRef.current = markVaultFlashcardFullSyncNeeded(flashcardSyncRef.current);
      }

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
        const plan = planTrashedTabs(stateRef.current.tabs, event, (tabId) =>
          getQueue().isBusy(tabId)
        );
        for (const tabId of plan.missingTabIds) {
          const tab = stateRef.current.tabs.find((item) => item.tabId === tabId);
          if (!tab) continue;
          applyAction({ type: 'markTabMissing', relPath: tab.relPath });
          failureRef.current[tabId] = {
            ok: false,
            code: 'missing',
            error: '外部删除了笔记文件'
          };
          getQueue().pauseMissing(tabId, '外部删除了笔记文件');
          onToastRef.current?.('error', `外部删除了已打开且有未保存更改的笔记：${tab.relPath}`);
        }
        for (const tabId of plan.removeTabIds) removeTabImmediate(tabId);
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
          if (res.code === 'missing') {
            applyAction({ type: 'markTabMissing', relPath: tab.relPath });
            if (tab.dirty || getQueue().isBusy(tab.tabId)) {
              failureRef.current[tab.tabId] = {
                ok: false,
                code: 'missing',
                error: '外部删除了笔记文件'
              };
              getQueue().pauseMissing(tab.tabId, '外部删除了笔记文件');
            }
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
        if (current.missing) {
          applyAction({ type: 'clearTabMissing', tabId: tab.tabId });
          if (failureRef.current[tab.tabId]?.code === 'missing') {
            delete failureRef.current[tab.tabId];
          }
        }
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
          bumpContentEpoch(tab.tabId);
          applyAction({
            type: 'markTabSaved',
            tabId: tab.tabId,
            sha256: doc.sha256,
            mtimeMs: doc.mtimeMs,
            savedBody: doc.body
          });
          getQueue().acceptDiskRevision(tab.tabId, doc.body, doc.sha256);
          delete failureRef.current[tab.tabId];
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
    [applyAction, bumpContentEpoch, getQueue, removeTabImmediate, rerender, updateDocumentMeta]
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
      get failures() {
        return failureRef.current;
      },
      assetVersion,
      dispatch,
      openDocument,
      closeTab,
      removeTabImmediate,
      updateDraft,
      setComposing,
      saveTab,
      retryTab,
      closeFailedTab,
      markCopiedDraft,
      clearCopiedDraft,
      patchProperties,
      flushAll,
      getPendingFlashcardSync,
      consumeFlashcardChanges,
      consumeFlashcardFullSync,
      hasPending: () => getQueue().hasPending(),
      failureGeneration: (tabId: string) => getQueue().failureGeneration(tabId),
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
      retryTab,
      closeFailedTab,
      markCopiedDraft,
      clearCopiedDraft,
      patchProperties,
      flushAll,
      getPendingFlashcardSync,
      consumeFlashcardChanges,
      consumeFlashcardFullSync,
      reloadTab,
      overwriteTab
    ]
  );
}

export type VaultWorkspaceHost = ReturnType<typeof useVaultWorkspaceHost>;
