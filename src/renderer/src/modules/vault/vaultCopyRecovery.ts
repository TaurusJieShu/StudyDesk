export type SaveCopyResult = { ok: true; relPath: string } | { ok: false; error: string };

export type VaultCopySourceSnapshot = {
  tabId: string;
  body: string;
  contentEpoch: number;
  draftRevision: number;
  failedContentEpoch: number | null;
  failureCode: string;
  failureError: string;
  failureGeneration: number;
};

export type VaultCopyCloseCandidate = VaultCloseEligibilitySnapshot & {
  missing: boolean;
  conflictCode?: string;
  conflictError?: string;
};

export type VaultCloseEligibilitySnapshot = {
  tabId: string;
  body: string;
  contentEpoch: number;
  draftRevision: number;
  failedContentEpoch: number | null;
};

export function isVaultCopyTabUnchanged(
  snapshot: VaultCloseEligibilitySnapshot,
  tab: VaultCloseEligibilitySnapshot | null
): boolean {
  return Boolean(
    tab &&
      tab.tabId === snapshot.tabId &&
      tab.body === snapshot.body &&
      tab.contentEpoch === snapshot.contentEpoch &&
      tab.draftRevision === snapshot.draftRevision &&
      tab.failedContentEpoch === snapshot.failedContentEpoch &&
      Boolean(snapshot.tabId)
  );
}

/** Save a detached copy of a failed draft and only report success after it exists. */
export async function saveCopyWithStatus(input: {
  body: string;
  parentRelPath: string;
  stem: string;
  createNote: (args: {
    parentRelPath: string;
    name: string;
    initialBody: string;
  }) => Promise<{ ok: true; relPath: string } | { ok: false; code: string; error: string }>;
  maxAttempts?: number;
}): Promise<SaveCopyResult> {
  const attempts = Math.max(1, input.maxAttempts ?? 50);
  for (let i = 1; i <= attempts; i += 1) {
    const name = `${input.stem}-副本${i > 1 ? `-${i}` : ''}.md`;
    const created = await input.createNote({
      parentRelPath: input.parentRelPath,
      name,
      initialBody: input.body
    });
    if (created.ok) return { ok: true, relPath: created.relPath };
    if (created.code !== 'conflict') {
      return { ok: false, error: created.error };
    }
  }
  return { ok: false, error: '可用副本文件名已耗尽，请重命名后再试' };
}

/**
 * V02: only the exact draft that was copied may authorize discarding the source tab.
 * Any later edit, accepted retry/reload, or mismatch in the failed generation revokes it.
 */
export function isVaultCopyCloseEligible(input: {
  snapshot: VaultCopySourceSnapshot | null;
  tab: VaultCopyCloseCandidate | null;
  queueFailure: { code: string; error: string } | null;
  queueEntryBody: string | null;
  tabBody: string | null;
  failureGeneration: number;
  busy: boolean;
}): boolean {
  const { snapshot, tab, queueFailure, queueEntryBody, tabBody, failureGeneration, busy } = input;
  if (!snapshot || !tab || !queueFailure || busy) return false;
  if (!snapshot.tabId || tab.tabId !== snapshot.tabId) return false;
  // Prefer the live editor tab; fall back to the queue for missing documents.
  const liveBody = tabBody ?? queueEntryBody;
  if (liveBody !== snapshot.body || tab.body !== snapshot.body) return false;
  if (tab.contentEpoch !== snapshot.contentEpoch) return false;
  if (tab.draftRevision !== snapshot.draftRevision) return false;
  if (tab.failedContentEpoch !== snapshot.failedContentEpoch) return false;
  if (queueFailure.code !== snapshot.failureCode || queueFailure.error !== snapshot.failureError)
    return false;
  if (failureGeneration !== snapshot.failureGeneration) return false;
  if (tab.conflictCode !== queueFailure.code || tab.conflictError !== queueFailure.error)
    return false;
  return true;
}

/** Choose a parent directory that still exists; never copy into a trashed ancestor. */
export function resolveExistingCopyParent(
  defaultParentRelPath: string,
  existingFolders: readonly string[]
): string | null {
  const folders = new Set(existingFolders.map((folder) => folder.replace(/\/+$/, '')));
  if (folders.has(defaultParentRelPath)) return defaultParentRelPath;
  const ancestor = defaultParentRelPath
    .split('/')
    .reduce<string[]>((parts, part) => [...parts, ...(part ? [part] : [])], [])
    .map((_, index, parts) => parts.slice(0, parts.length - index).join('/'))
    .find((candidate) => candidate !== defaultParentRelPath && folders.has(candidate));
  if (ancestor) return ancestor;
  if (folders.has('notes')) return 'notes';
  return folders.has('') ? '' : null;
}

/**
 * Drop exactly one failed queue entry after its draft has been copied. Other
 * pending tabs remain intact and can continue saving.
 */
export function clearDiscardedQueueEntry<T extends { remove: (tabId: string) => void }>(
  queue: T,
  tabId: string
): T {
  queue.remove(tabId);
  return queue;
}
