import type {
  VaultSaveDocumentRequest,
  VaultSaveDocumentResult
} from '../../../../shared/vaultWorkspace';
import { resolveMissingRestoreOutcome } from './vaultTabsState';

type Failure = Extract<VaultSaveDocumentResult, { ok: false }>;
export type SaveCommit = {
  vaultId: string;
  tabId: string;
  epoch: number;
  editSeq: number;
  expectedSha256: string;
  body: string;
  relPath: string;
  forceOverwrite?: boolean;
};
export type SaveFailureKind = 'transient' | 'locked' | 'conflict';

export function classifySaveFailure(failure: Failure): SaveFailureKind {
  if (failure.code === 'conflict') return 'conflict';
  if (failure.code === 'locked') return 'locked';
  return 'transient';
}
type Entry = {
  vaultId: string;
  tabId: string;
  epoch: number;
  relPath: string;
  body: string;
  savedBody: string;
  sha256: string;
  editSeq: number;
  composing: boolean;
  paused: Failure | null;
  failureGeneration: number;
  timer: ReturnType<typeof setTimeout> | null;
  flight: Promise<void> | null;
  force: boolean;
};
export type VaultSaveQueueOptions = {
  save: (request: VaultSaveDocumentRequest, commit: SaveCommit) => Promise<VaultSaveDocumentResult>;
  onSaved?: (commit: SaveCommit, result: Extract<VaultSaveDocumentResult, { ok: true }>) => void;
  onPaused?: (commit: SaveCommit, result: Failure) => void;
  debounceMs?: number;
};
export class VaultSaveQueue {
  private entries = new Map<string, Entry>();
  private nextEpoch = 0;
  constructor(private options: VaultSaveQueueOptions) {}
  register(input: {
    vaultId: string;
    tabId: string;
    relPath: string;
    body: string;
    sha256: string;
  }): number {
    this.remove(input.tabId);
    const epoch = ++this.nextEpoch;
    this.entries.set(input.tabId, {
      ...input,
      epoch,
      savedBody: input.body,
      editSeq: 0,
      composing: false,
      paused: null,
      failureGeneration: 0,
      timer: null,
      flight: null,
      force: false
    });
    return epoch;
  }
  remove(tabId: string): void {
    const e = this.entries.get(tabId);
    if (e?.timer) clearTimeout(e.timer);
    this.entries.delete(tabId);
  }
  isBusy(tabId: string): boolean {
    const e = this.entries.get(tabId);
    return Boolean(e && (e.flight || e.composing));
  }
  async waitForFlight(tabId: string): Promise<void> {
    const e = this.entries.get(tabId);
    if (e?.flight) await e.flight;
  }
  async settle(tabId: string): Promise<void> {
    await this.flushTab(tabId);
    await this.waitForFlight(tabId);
  }
  hasPending(): boolean {
    return [...this.entries.values()].some(
      (e) => e.flight || e.composing || e.paused || e.force || e.body !== e.savedBody
    );
  }
  hasPendingTab(tabId: string): boolean {
    const e = this.entries.get(tabId);
    return Boolean(e && (e.flight || e.composing || e.paused || e.force || e.body !== e.savedBody));
  }
  move(tabId: string, relPath: string): void {
    const e = this.entries.get(tabId);
    if (e) e.relPath = relPath;
  }
  update(tabId: string, body: string): void {
    const e = this.entries.get(tabId);
    if (!e || e.body === body) return;
    e.body = body;
    e.editSeq++;
    this.schedule(e);
  }
  setComposing(tabId: string, composing: boolean): void {
    const e = this.entries.get(tabId);
    if (!e) return;
    e.composing = composing;
    if (composing && e.timer) {
      clearTimeout(e.timer);
      e.timer = null;
    }
    if (!composing) this.schedule(e);
  }
  private schedule(e: Entry): void {
    if (e.timer) clearTimeout(e.timer);
    e.timer = null;
    if (e.composing || e.paused || e.body === e.savedBody) return;
    e.timer = setTimeout(() => {
      e.timer = null;
      void this.flushTab(e.tabId);
    }, this.options.debounceMs ?? 800);
  }
  async flushTab(tabId: string): Promise<boolean> {
    const e = this.entries.get(tabId);
    if (!e) return true;
    if (e.timer) {
      clearTimeout(e.timer);
      e.timer = null;
    }
    while (this.entries.get(tabId) === e) {
      if (e.flight) {
        await e.flight;
        continue;
      }
      if (e.paused) return false;
      if (e.composing) return false;
      if (e.body === e.savedBody && !e.force) return true;
      const commit: SaveCommit = {
        vaultId: e.vaultId,
        tabId,
        epoch: e.epoch,
        editSeq: e.editSeq,
        expectedSha256: e.sha256,
        body: e.body,
        relPath: e.relPath,
        ...(e.force ? { forceOverwrite: true } : {})
      };
      e.force = false;
      e.flight = (async () => {
        let result: VaultSaveDocumentResult;
        try {
          result = await this.options.save(
            {
              relPath: commit.relPath,
              body: commit.body,
              expectedSha256: commit.expectedSha256,
              opId: crypto.randomUUID(),
              ...(commit.forceOverwrite ? { forceOverwrite: true } : {})
            },
            commit
          );
        } catch (error) {
          result = { ok: false, code: 'error', error: String(error) };
        }
        if (this.entries.get(tabId) !== e) return;
        if (result.ok) {
          e.sha256 = result.sha256;
          e.savedBody = commit.body;
          e.paused = null;
          this.options.onSaved?.(commit, result);
        } else {
          e.paused = result;
          e.failureGeneration += 1;
          this.options.onPaused?.(commit, result);
        }
      })();
      try {
        await e.flight;
      } finally {
        e.flight = null;
      }
    }
    return false;
  }
  async flushAll(): Promise<boolean> {
    while (true) {
      const results = await Promise.all([...this.entries.keys()].map((id) => this.flushTab(id)));
      if (!results.every(Boolean)) return false;
      if (!this.hasPending()) return true;
    }
  }
  rebaseProperties(tabId: string, sha256: string): void {
    const entry = this.entries.get(tabId);
    if (!entry || entry.flight) return;
    entry.sha256 = sha256;
    this.schedule(entry);
  }
  reload(tabId: string, body: string, sha256: string): void {
    const e = this.entries.get(tabId);
    if (!e || e.flight) return;
    e.body = body;
    e.savedBody = body;
    e.sha256 = sha256;
    e.editSeq++;
    e.paused = null;
  }
  acceptDiskRevision(tabId: string, body: string, sha256: string): void {
    const e = this.entries.get(tabId);
    if (!e || e.flight) return;
    e.body = body;
    e.savedBody = body;
    e.sha256 = sha256;
    e.editSeq += 1;
    e.paused = null;
    if (e.timer) {
      clearTimeout(e.timer);
      e.timer = null;
    }
  }
  overwrite(tabId: string, diskSha256: string): Promise<boolean> {
    const e = this.entries.get(tabId);
    if (!e || e.flight) return Promise.resolve(false);
    if (e.paused?.code === 'missing') return Promise.resolve(false);
    e.sha256 = diskSha256;
    e.paused = null;
    e.force = true;
    return this.flushTab(tabId);
  }
  resume(tabId: string): void {
    const e = this.entries.get(tabId);
    if (!e || e.flight) return;
    e.paused = null;
    this.schedule(e);
  }
  failure(tabId: string): Failure | null {
    return this.entries.get(tabId)?.paused ?? null;
  }
  failureGeneration(tabId: string): number {
    return this.entries.get(tabId)?.failureGeneration ?? 0;
  }
  /**
   * V03: a deleted file/directory pauses the dirty entry but must never unregister it.
   * The original CAS summary stays in `sha256`, so `hasPending()` remains true and the
   * window can block exit until the user retries, restores, or explicitly copies.
   */
  pauseMissing(tabId: string, error = '笔记文件已移除或移动'): void {
    const e = this.entries.get(tabId);
    if (!e) return;
    if (e.timer) {
      clearTimeout(e.timer);
      e.timer = null;
    }
    e.force = false;
    e.paused = { ok: false, code: 'missing', error };
    e.failureGeneration += 1;
  }
  /** The restored disk revision is still the one this draft was based on. */
  resumeMissingIfSame(tabId: string, diskSha256: string): 'same' | 'conflict' | 'none' {
    const e = this.entries.get(tabId);
    if (!e || e.paused?.code !== 'missing') return 'none';
    if (resolveMissingRestoreOutcome(e.sha256, diskSha256) === 'same') {
      e.paused = null;
      this.schedule(e);
      return 'same';
    }
    return 'conflict';
  }
  /** A restored file with a different summary becomes an explicit conflict. */
  conflictMissing(
    tabId: string,
    disk: { sha256: string; mtimeMs: number; body: string }
  ): void {
    const e = this.entries.get(tabId);
    if (!e || e.paused?.code !== 'missing') return;
    e.paused = {
      ok: false,
      code: 'conflict',
      error: '文件恢复后的内容与本地草稿所基于的版本不一致',
      diskSha256: disk.sha256,
      diskMtimeMs: disk.mtimeMs,
      diskBody: disk.body
    };
    e.failureGeneration += 1;
  }
  expectedSha256(tabId: string): string | null {
    return this.entries.get(tabId)?.sha256 ?? null;
  }
  entrySnapshot(tabId: string): { body: string; sha256: string; paused: Failure | null } | null {
    const e = this.entries.get(tabId);
    return e ? { body: e.body, sha256: e.sha256, paused: e.paused } : null;
  }
  retry(tabId: string): Promise<boolean> {
    const e = this.entries.get(tabId);
    if (!e || e.flight) return Promise.resolve(false);
    // V02: a conflict may only proceed after an explicit overwrite with the disk hash.
    if (e.paused?.code === 'conflict' || e.paused?.code === 'missing') return Promise.resolve(false);
    e.paused = null;
    return this.flushTab(tabId);
  }
}
