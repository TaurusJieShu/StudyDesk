import type {
  LessonNoteActionResult,
  LessonNoteRecord,
  SaveLessonNoteInput
} from '../../../shared/ipc';

/**
 * RC-BLOCKER-01: one editing epoch groups every save queued since a lesson was
 * loaded, reset, adopted from the server, or explicitly overwritten. Saves in
 * the same epoch share this baseline; a new epoch can never feed its revision
 * into an older epoch's pending queue.
 */
export interface LessonNoteEditEpoch {
  epochId: number;
  lessonKey: string;
  baseRevision: number;
  aborted: boolean;
}

export interface LessonNoteSaveOutcome {
  ok: boolean;
  /** Whether the underlying save IPC was actually invoked for this request. */
  sent: boolean;
  /** True when the request was dropped because its epoch was already aborted. */
  skipped?: boolean;
  result?: LessonNoteActionResult;
  error?: unknown;
}

export interface EnqueueLessonNoteSaveInput {
  epoch: LessonNoteEditEpoch;
  clientSaveSeq: number;
  courseUrl: string;
  courseTitle: string;
  markdown: string;
  day?: string;
  save: (input: SaveLessonNoteInput) => Promise<LessonNoteActionResult>;
}

export interface PendingLessonDraft {
  epoch: LessonNoteEditEpoch;
  lessonKey: string;
  clientSaveSeq: number;
  courseUrl: string;
  courseTitle: string;
  markdown: string;
  promise: Promise<LessonNoteSaveOutcome>;
}

export interface EpochConflictInfo {
  serverNote: LessonNoteRecord;
  message: string;
}

const MAX_SETTLED_DEDUPE_ENTRIES = 128;
const MAX_EPOCH_CONFLICT_ENTRIES = 64;

/**
 * Serializes CAS saves per lesson inside epoch-isolated queues.
 *
 * - Within one epoch, only a successful prior save may advance `baseRevision`.
 * - Any failed save (`!res.ok` or thrown error) aborts the whole epoch, so all
 *   already-queued older saves short-circuit without touching the save IPC.
 * - Identical `(epoch, lesson, clientSaveSeq)` requests share one promise and
 *   can never double-send.
 * - Tracks window-level pending drafts per lesson so a remounting NotesPanel
 *   adopts in-flight edits/citations instead of overwriting them with stale DB
 *   reads (Astra R9).
 */
export class LessonNoteSaveQueue {
  private nextEpochId = 0;
  private readonly chains = new Map<string, Promise<LessonNoteSaveOutcome>>();
  private readonly deduped = new Map<string, Promise<LessonNoteSaveOutcome>>();
  private readonly activeDedupeKeys = new Set<string>();
  private readonly settledDedupeOrder: string[] = [];
  private readonly inFlightCounts = new Map<string, number>();
  private readonly pendingDrafts = new Map<string, PendingLessonDraft>();
  private readonly epochConflicts = new Map<number, EpochConflictInfo>();

  createEpoch(lessonKey: string, baseRevision: number): LessonNoteEditEpoch {
    this.nextEpochId += 1;
    return {
      epochId: this.nextEpochId,
      lessonKey,
      baseRevision:
        typeof baseRevision === 'number' && Number.isFinite(baseRevision)
          ? Math.trunc(baseRevision)
          : 0,
      aborted: false
    };
  }

  abortEpoch(epoch: LessonNoteEditEpoch): void {
    epoch.aborted = true;
  }

  getPendingDraft(lessonKey: string): PendingLessonDraft | null {
    return this.pendingDrafts.get(lessonKey) ?? null;
  }

  getEpochConflict(epochId: number): EpochConflictInfo | null {
    return this.epochConflicts.get(epochId) ?? null;
  }

  async waitForLessonIdle(lessonKey: string): Promise<LessonNoteSaveOutcome | null> {
    let lastOutcome: LessonNoteSaveOutcome | null = null;
    // Loop in case another save was enqueued while awaiting the prior tail.
    while (true) {
      const chain = this.chains.get(lessonKey);
      if (!chain) return lastOutcome;
      lastOutcome = await chain.catch(() => ({ ok: false, sent: false }));
      if (this.chains.get(lessonKey) === chain && (this.inFlightCounts.get(lessonKey) ?? 0) === 0) {
        return lastOutcome;
      }
    }
  }

  getDedupedCacheSizeForTest(): number {
    return this.deduped.size;
  }

  private markDedupeSettled(dedupKey: string): void {
    this.activeDedupeKeys.delete(dedupKey);
    this.settledDedupeOrder.push(dedupKey);
    while (this.settledDedupeOrder.length > MAX_SETTLED_DEDUPE_ENTRIES) {
      const oldest = this.settledDedupeOrder.shift();
      if (oldest && !this.activeDedupeKeys.has(oldest)) {
        this.deduped.delete(oldest);
      }
    }
  }

  enqueue(request: EnqueueLessonNoteSaveInput): Promise<LessonNoteSaveOutcome> {
    const { epoch, clientSaveSeq } = request;
    const lessonKey = epoch.lessonKey || request.courseUrl;
    if (!lessonKey) {
      return Promise.resolve({ ok: false, sent: false, skipped: true });
    }
    const dedupKey = `${epoch.epochId}::${lessonKey}::${clientSaveSeq}`;
    const existing = this.deduped.get(dedupKey);
    if (existing) return existing;

    if (epoch.aborted) {
      const skipped = Promise.resolve<LessonNoteSaveOutcome>({
        ok: false,
        sent: false,
        skipped: true
      });
      this.deduped.set(dedupKey, skipped);
      this.markDedupeSettled(dedupKey);
      return skipped;
    }

    this.activeDedupeKeys.add(dedupKey);
    this.inFlightCounts.set(lessonKey, (this.inFlightCounts.get(lessonKey) ?? 0) + 1);

    const previous =
      this.chains.get(lessonKey) ??
      Promise.resolve<LessonNoteSaveOutcome>({ ok: true, sent: false });
    const run = previous
      .catch(() => ({ ok: false, sent: false }))
      .then(async (): Promise<LessonNoteSaveOutcome> => {
        if (epoch.aborted) {
          return { ok: false, sent: false, skipped: true };
        }
        try {
          const result = await request.save({
            courseUrl: request.courseUrl,
            courseTitle: request.courseTitle,
            markdown: request.markdown,
            ...(request.day ? { day: request.day } : {}),
            expectedRevision: epoch.baseRevision,
            clientSaveSeq
          });
          if (result?.ok) {
            if (
              typeof result.note?.revision === 'number' &&
              Number.isFinite(result.note.revision)
            ) {
              epoch.baseRevision = result.note.revision;
            }
            return { ok: true, sent: true, result };
          }
          epoch.aborted = true;
          if ((result?.conflict || result?.staleIgnored) && result.note) {
            this.epochConflicts.delete(epoch.epochId);
            this.epochConflicts.set(epoch.epochId, {
              serverNote: result.note,
              message: result.error || '该讲笔记已在另一处更新，已保留你的草稿避免静默覆盖。'
            });
            while (this.epochConflicts.size > MAX_EPOCH_CONFLICT_ENTRIES) {
              const oldestKey = this.epochConflicts.keys().next().value;
              if (oldestKey === undefined) break;
              this.epochConflicts.delete(oldestKey);
            }
          }
          return { ok: false, sent: true, result };
        } catch (error) {
          epoch.aborted = true;
          return { ok: false, sent: true, error };
        }
      })
      .finally(() => {
        this.markDedupeSettled(dedupKey);
        const remaining = (this.inFlightCounts.get(lessonKey) ?? 1) - 1;
        if (remaining <= 0) {
          this.inFlightCounts.delete(lessonKey);
          if (this.pendingDrafts.get(lessonKey)?.promise === run) {
            this.pendingDrafts.delete(lessonKey);
          }
          if (this.chains.get(lessonKey) === run) {
            this.chains.delete(lessonKey);
          }
        } else {
          this.inFlightCounts.set(lessonKey, remaining);
        }
      });

    this.chains.set(lessonKey, run);
    this.deduped.set(dedupKey, run);
    this.pendingDrafts.set(lessonKey, {
      epoch,
      lessonKey,
      clientSaveSeq,
      courseUrl: request.courseUrl,
      courseTitle: request.courseTitle,
      markdown: request.markdown,
      promise: run
    });
    return run;
  }
}

export type VaultBaselineDecision = 'adopt' | 'conflict' | 'ignore';

/**
 * P0-1: a Vault export may advance the in-memory CAS baseline only when the
 * returned DB note still contains the exact exported draft and no newer local
 * edit exists. Otherwise a newer cross-window note must stay a true conflict.
 */
export function decideVaultBaselineAdoption(input: {
  exportedMarkdown: string;
  serverNote: Pick<LessonNoteRecord, 'markdown' | 'revision'>;
  currentRevision: number;
  dirtySeq: number;
  snapshotSeq: number;
}): VaultBaselineDecision {
  if (input.serverNote.markdown === input.exportedMarkdown) {
    return input.dirtySeq === input.snapshotSeq ? 'adopt' : 'ignore';
  }
  const serverRevision =
    typeof input.serverNote.revision === 'number' && Number.isFinite(input.serverNote.revision)
      ? input.serverNote.revision
      : 0;
  return serverRevision > input.currentRevision ? 'conflict' : 'ignore';
}

export const DRAFT_RECOVERY_PREFIX = 'studydesk.draftRecovery.';
export const CLIENT_SAVE_SEQ_STORAGE_KEY = 'studydesk.lessonNote.clientSaveSeq';

export interface RecoveryStorage {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ClientSaveSeqAllocatorOptions {
  sessionStorage?: Pick<RecoveryStorage, 'getItem' | 'setItem'> | null;
  recoveryStorage?: RecoveryStorage | null;
  storageKey?: string;
}

function defaultSessionStorage(): Pick<RecoveryStorage, 'getItem' | 'setItem'> | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function parseNonNegativeInt(raw: string | null): number {
  if (!raw) return 0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
}

function scanMaxDraftRecoverySeq(storage: RecoveryStorage | null): number {
  if (!storage) return 0;
  let maxSeq = 0;
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (!key || !key.startsWith(DRAFT_RECOVERY_PREFIX)) continue;
      const raw = storage.getItem(key);
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as Partial<DraftRecoveryRecord>;
        if (typeof parsed.seq === 'number' && Number.isFinite(parsed.seq) && parsed.seq > maxSeq) {
          maxSeq = Math.trunc(parsed.seq);
        }
      } catch {
        // ignore malformed recovery entry
      }
    }
  } catch {
    // ignore storage iteration failures
  }
  return maxSeq;
}

/**
 * Window-wide monotonic `clientSaveSeq` allocator (Astra R8 RC-BLOCKER-01):
 * - Survives React unmount/remount across Workbench <-> Notes Focus layout switches.
 * - Persists its high-water mark to `sessionStorage` so same-tab reloads never
 *   regress below sequences already accepted by the main-process ref fence.
 * - Seeds above any leftover `DRAFT_RECOVERY_PREFIX` record in `localStorage` so
 *   a new panel's recovery draft always outranks older unmount receipts.
 */
export class ClientSaveSeqAllocator {
  private value = 0;
  private seededFromRecovery = false;
  private readonly sessionStorageOpt:
    Pick<RecoveryStorage, 'getItem' | 'setItem'> | null | undefined;
  private readonly recoveryStorageOpt: RecoveryStorage | null | undefined;
  private readonly storageKey: string;

  constructor(options: ClientSaveSeqAllocatorOptions = {}) {
    this.sessionStorageOpt = options.sessionStorage;
    this.recoveryStorageOpt = options.recoveryStorage;
    this.storageKey = options.storageKey ?? CLIENT_SAVE_SEQ_STORAGE_KEY;
  }

  private resolveSessionStorage(): Pick<RecoveryStorage, 'getItem' | 'setItem'> | null {
    return this.sessionStorageOpt === undefined ? defaultSessionStorage() : this.sessionStorageOpt;
  }

  private resolveRecoveryStorage(): RecoveryStorage | null {
    return this.recoveryStorageOpt === undefined
      ? defaultRecoveryStorage()
      : this.recoveryStorageOpt;
  }

  private readSessionHighWater(): number {
    const store = this.resolveSessionStorage();
    if (!store) return 0;
    try {
      return parseNonNegativeInt(store.getItem(this.storageKey));
    } catch {
      return 0;
    }
  }

  next(): number {
    let floor = Math.max(this.value, this.readSessionHighWater());
    if (!this.seededFromRecovery) {
      this.seededFromRecovery = true;
      floor = Math.max(floor, scanMaxDraftRecoverySeq(this.resolveRecoveryStorage()));
    }
    const nextValue = floor + 1;
    this.value = nextValue;
    const store = this.resolveSessionStorage();
    if (store) {
      try {
        store.setItem(this.storageKey, String(nextValue));
      } catch {
        // ignore storage quota errors
      }
    }
    return nextValue;
  }

  current(): number {
    return Math.max(this.value, this.readSessionHighWater());
  }

  resetForTest(): void {
    this.value = 0;
    this.seededFromRecovery = false;
  }
}

export const windowClientSaveSeqAllocator = new ClientSaveSeqAllocator();
export const sharedLessonNoteSaveQueue = new LessonNoteSaveQueue();

export function allocateClientSaveSeq(): number {
  return windowClientSaveSeqAllocator.next();
}

export function peekClientSaveSeq(): number {
  return windowClientSaveSeqAllocator.current();
}

export function resetClientSaveSeqForTest(): void {
  windowClientSaveSeqAllocator.resetForTest();
}

export interface DraftRecoveryRecord {
  lessonKey: string;
  courseUrl: string;
  courseTitle: string;
  markdown: string;
  revision: number;
  /** `clientSaveSeq` that produced this recovery copy. */
  seq: number;
  savedAt: string;
  storageKey?: string;
}

export interface DraftRecoveryOptions {
  storage?: RecoveryStorage | null;
  scope?: string;
}

export type RecoveryRefScanResult =
  { ok: true; refs: Array<{ cardId: string; lessonLabel: string }> } | { ok: false; error: string };

export type DraftRecoveryScanResult =
  { ok: true; records: DraftRecoveryRecord[] } | { ok: false; error: string };

function defaultRecoveryStorage(): RecoveryStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function resolveRecoveryStorageForScan(
  options: DraftRecoveryOptions
): { ok: true; storage: RecoveryStorage | null } | { ok: false; error: string } {
  if (options.storage !== undefined) return { ok: true, storage: options.storage };
  if (typeof window === 'undefined') return { ok: true, storage: null };
  try {
    return { ok: true, storage: window.localStorage ?? null };
  } catch (error) {
    return {
      ok: false,
      error: `无法读取本地恢复稿存储：${error instanceof Error ? error.message : String(error)}`
    };
  }
}

function recoveryScanErrorMessage(error: unknown): string {
  return `无法读取本地恢复稿：${error instanceof Error ? error.message : String(error)}`;
}

export function draftRecoveryWindowScope(search?: string): string {
  const rawSearch =
    search ??
    (typeof window !== 'undefined' && window.location?.search ? window.location.search : '');
  return rawSearch ? `win_${rawSearch.replace(/[^a-zA-Z0-9_-]/g, '_')}` : 'win_main';
}

export function recoveryStorageKey(
  lessonKey: string,
  scope: string = draftRecoveryWindowScope()
): string {
  return `${DRAFT_RECOVERY_PREFIX}${scope}::${lessonKey}`;
}

export function writeDraftRecovery(
  record: DraftRecoveryRecord,
  options: DraftRecoveryOptions = {}
): void {
  if (!record.lessonKey) return;
  const storage = options.storage === undefined ? defaultRecoveryStorage() : options.storage;
  if (!storage) return;
  try {
    const key = recoveryStorageKey(record.lessonKey, options.scope);
    storage.setItem(key, JSON.stringify({ ...record, storageKey: key }));
  } catch {
    // ignore storage quota errors
  }
}

export function readDraftRecovery(
  lessonKey: string,
  options: DraftRecoveryOptions = {}
): DraftRecoveryRecord | null {
  if (!lessonKey) return null;
  const storage = options.storage === undefined ? defaultRecoveryStorage() : options.storage;
  if (!storage) return null;
  try {
    const ownKey = recoveryStorageKey(lessonKey, options.scope);
    const candidateKeys = [ownKey, `${DRAFT_RECOVERY_PREFIX}${lessonKey}`];
    // Scan any other window recovery entries for this lesson (e.g. after restart) newest first.
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (
        key &&
        key.startsWith(DRAFT_RECOVERY_PREFIX) &&
        key.endsWith(`::${lessonKey}`) &&
        key !== ownKey
      ) {
        candidateKeys.push(key);
      }
    }
    for (const key of candidateKeys) {
      const raw = storage.getItem(key);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as Partial<DraftRecoveryRecord>;
      if (typeof parsed.markdown !== 'string') continue;
      return {
        lessonKey,
        courseUrl: typeof parsed.courseUrl === 'string' ? parsed.courseUrl : '',
        courseTitle: typeof parsed.courseTitle === 'string' ? parsed.courseTitle : '',
        markdown: parsed.markdown,
        revision: typeof parsed.revision === 'number' ? parsed.revision : 0,
        seq: typeof parsed.seq === 'number' && Number.isFinite(parsed.seq) ? parsed.seq : 0,
        savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : '',
        storageKey: key
      };
    }
    return null;
  } catch {
    return null;
  }
}

function storedRecoverySeq(storage: RecoveryStorage, key: string): number | null {
  const raw = storage.getItem(key);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<DraftRecoveryRecord>;
    return typeof parsed.seq === 'number' && Number.isFinite(parsed.seq) ? parsed.seq : 0;
  } catch {
    return 0;
  }
}

/**
 * R3: clears a recovery copy only when it is not newer than `maxClearedSeq`.
 * Without `maxClearedSeq` the caller is explicitly discarding the copy.
 */
/**
 * Astra R10: returns the unpersisted recovery markdown that must keep its live
 * citations protected when leaving a lesson without discarding the backup.
 */
export function preservedRecoveryMarkdownForLesson(
  lessonKey: string,
  options: DraftRecoveryOptions = {}
): string {
  const recovered = readDraftRecovery(lessonKey, options);
  return recovered && recovered.markdown.trim() ? recovered.markdown : '';
}

/**
 * Astra #02-11: pure loader for every undiscarded crash-recovery draft in a
 * storage scope. Callers merge these citations with live/persisted note refs
 * before allowing a screenshot deletion.
 */
export function scanUndiscardedDraftRecoveries(
  options: DraftRecoveryOptions = {}
): DraftRecoveryScanResult {
  const resolved = resolveRecoveryStorageForScan(options);
  if (!resolved.ok) return resolved;
  const storage = resolved.storage;
  if (!storage) return { ok: true, records: [] };
  // Astra #02-11: crash recovery protection must cover every window scope,
  // not only the scope of the window that happens to be open now. A restart
  // or layout switch can otherwise drop citations that only exist in an older
  // recovery draft.
  const scopePrefix =
    options.scope !== undefined
      ? `${DRAFT_RECOVERY_PREFIX}${options.scope}::`
      : DRAFT_RECOVERY_PREFIX;
  const records: DraftRecoveryRecord[] = [];
  const seenKeys = new Set<string>();
  try {
    const length = storage.length;
    if (!Number.isFinite(length) || length < 0) {
      return { ok: false, error: '无法读取本地恢复稿索引' };
    }
    for (let index = 0; index < length; index += 1) {
      const key = storage.key(index);
      if (!key || !key.startsWith(scopePrefix)) continue;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const raw = storage.getItem(key);
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as Partial<DraftRecoveryRecord>;
        if (typeof parsed.markdown !== 'string') continue;
        const suffix = key.slice(DRAFT_RECOVERY_PREFIX.length);
        const scopeSeparator = suffix.indexOf('::');
        const lessonKey =
          options.scope !== undefined
            ? key.slice(scopePrefix.length)
            : scopeSeparator >= 0
              ? suffix.slice(scopeSeparator + 2)
              : suffix;
        if (!lessonKey) continue;
        records.push({
          lessonKey,
          courseUrl: typeof parsed.courseUrl === 'string' ? parsed.courseUrl : '',
          courseTitle: typeof parsed.courseTitle === 'string' ? parsed.courseTitle : '',
          markdown: parsed.markdown,
          revision: typeof parsed.revision === 'number' ? parsed.revision : 0,
          seq: typeof parsed.seq === 'number' && Number.isFinite(parsed.seq) ? parsed.seq : 0,
          savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : '',
          storageKey: key
        });
      } catch {
        // ignore malformed recovery entry
      }
    }
  } catch (error) {
    return { ok: false, error: recoveryScanErrorMessage(error) };
  }
  return {
    ok: true,
    records: records.sort(
      (left, right) =>
        (right.seq ?? 0) - (left.seq ?? 0) || left.lessonKey.localeCompare(right.lessonKey)
    )
  };
}

export function listUndiscardedDraftRecoveries(
  options: DraftRecoveryOptions = {}
): DraftRecoveryRecord[] {
  const scanned = scanUndiscardedDraftRecoveries(options);
  return scanned.ok ? scanned.records : [];
}

export function scanDraftRecoveryRefsForCard(
  cardId: string,
  options: DraftRecoveryOptions = {}
): RecoveryRefScanResult {
  const id = typeof cardId === 'string' ? cardId.trim() : '';
  if (!id) return { ok: true, refs: [] };
  const scanned = scanUndiscardedDraftRecoveries(options);
  if (!scanned.ok) return scanned;
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`studydesk-card:${escaped}(?![A-Za-z0-9._-])`);
  const refs: Array<{ cardId: string; lessonLabel: string }> = [];
  for (const record of scanned.records) {
    if (!pattern.test(record.markdown)) continue;
    const label = record.courseTitle.trim() || record.lessonKey.trim() || '崩溃恢复草稿（未保存）';
    refs.push({ cardId: id, lessonLabel: label });
  }
  return { ok: true, refs };
}

export function draftRecoveryRefsForCard(
  cardId: string,
  options: DraftRecoveryOptions = {}
): Array<{ cardId: string; lessonLabel: string }> {
  const scanned = scanDraftRecoveryRefsForCard(cardId, options);
  return scanned.ok ? scanned.refs : [];
}

/**
 * Returns every `studydesk-card:` reference still present in undiscarded crash
 * recovery drafts. This can be sent to the main process as live refs so a
 * post-crash window does not lose citation protection after reload cleanup.
 */
export function scanDraftRecoveryActiveNoteRefs(
  options: DraftRecoveryOptions = {}
): RecoveryRefScanResult {
  const scanned = scanUndiscardedDraftRecoveries(options);
  if (!scanned.ok) return scanned;
  const refs: Array<{ cardId: string; lessonLabel: string }> = [];
  const seen = new Set<string>();
  for (const record of scanned.records) {
    if (!record.markdown.trim()) continue;
    const label = record.courseTitle.trim() || record.lessonKey.trim() || '崩溃恢复草稿（未保存）';
    const pattern = /studydesk-card:([A-Za-z0-9_-]+)/g;
    let match: RegExpExecArray | null = null;
    while ((match = pattern.exec(record.markdown)) !== null) {
      const cardId = match[1];
      if (!cardId || seen.has(cardId)) continue;
      seen.add(cardId);
      refs.push({ cardId, lessonLabel: label });
    }
  }
  return { ok: true, refs };
}

export function draftRecoveryActiveNoteRefs(
  options: DraftRecoveryOptions = {}
): Array<{ cardId: string; lessonLabel: string }> {
  const scanned = scanDraftRecoveryActiveNoteRefs(options);
  return scanned.ok ? scanned.refs : [];
}

/**
 * Astra #02-11①: merges a crash-recovery draft with the DB baseline and any
 * staged user input without silently dropping either side. A recovery copy
 * that already equals (or is contained in) the baseline/staged text is not
 * duplicated.
 */
export function mergeProtectedRecoveryMarkdown(input: {
  dbMarkdown: string;
  recoveryMarkdown: string;
  userMarkdown: string;
}): string {
  const parts: string[] = [];
  const push = (raw: string): void => {
    const text = typeof raw === 'string' ? raw : '';
    if (!text.trim()) return;
    if (parts.some((existing) => existing.includes(text))) return;
    if (parts.some((existing) => text.includes(existing))) {
      // The new block already contains an earlier one; drop only that subset
      // and keep the rest of the merge order intact.
      for (let index = parts.length - 1; index >= 0; index -= 1) {
        if (text.includes(parts[index]!)) parts.splice(index, 1);
      }
    }
    parts.push(text.replace(/\n+$/, ''));
  };
  push(input.dbMarkdown);
  push(input.recoveryMarkdown);
  push(input.userMarkdown);
  return parts.join('\n\n');
}

export function clearDraftRecovery(
  lessonKey: string,
  exactStorageKey?: string,
  maxClearedSeq?: number,
  options: DraftRecoveryOptions = {}
): boolean {
  if (!lessonKey && !exactStorageKey) return false;
  const storage = options.storage === undefined ? defaultRecoveryStorage() : options.storage;
  if (!storage) return false;
  const keys = new Set<string>();
  if (exactStorageKey) keys.add(exactStorageKey);
  if (lessonKey) {
    keys.add(recoveryStorageKey(lessonKey, options.scope));
    keys.add(`${DRAFT_RECOVERY_PREFIX}${lessonKey}`);
  }
  let cleared = false;
  for (const key of keys) {
    try {
      const seq = storedRecoverySeq(storage, key);
      if (seq === null) continue;
      if (
        maxClearedSeq !== undefined &&
        typeof maxClearedSeq === 'number' &&
        Number.isFinite(maxClearedSeq) &&
        seq > maxClearedSeq
      ) {
        continue;
      }
      storage.removeItem(key);
      cleared = true;
    } catch {
      // ignore
    }
  }
  return cleared;
}

export function readDraftRecoveryByExactKey(
  storageKey: string,
  options: DraftRecoveryOptions = {}
): DraftRecoveryRecord | null {
  if (!storageKey) return null;
  const resolved = resolveRecoveryStorageForScan(options);
  if (!resolved.ok || !resolved.storage) return null;
  try {
    const raw = resolved.storage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DraftRecoveryRecord>;
    if (typeof parsed.markdown !== 'string') return null;
    return {
      lessonKey: typeof parsed.lessonKey === 'string' ? parsed.lessonKey : '',
      courseUrl: typeof parsed.courseUrl === 'string' ? parsed.courseUrl : '',
      courseTitle: typeof parsed.courseTitle === 'string' ? parsed.courseTitle : '',
      markdown: parsed.markdown,
      revision: typeof parsed.revision === 'number' ? parsed.revision : 0,
      seq: typeof parsed.seq === 'number' && Number.isFinite(parsed.seq) ? parsed.seq : 0,
      savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : '',
      storageKey
    };
  } catch {
    return null;
  }
}

export interface VerifiedOwnDraftRecovery {
  lessonKey: string;
  storageKey: string;
  body: string;
  seq: number;
}

/**
 * Audit #07 P1-12: only the current window's exact key may be cleared, and
 * only when it still holds the exact copied body and seq.
 */
export function findOwnVerifiedDraftRecovery(
  lessonKey: string,
  body: string,
  seq: number,
  options: DraftRecoveryOptions = {}
): VerifiedOwnDraftRecovery | null {
  if (!lessonKey) return null;
  const storageKey = recoveryStorageKey(lessonKey, options.scope);
  const record = readDraftRecoveryByExactKey(storageKey, options);
  if (!record || record.markdown !== body || record.seq !== seq) return null;
  return { lessonKey, storageKey, body, seq };
}

export function draftRecoveryExactMatches(
  recovery: VerifiedOwnDraftRecovery,
  options: DraftRecoveryOptions = {}
): boolean {
  if (!recovery.lessonKey || !recovery.storageKey) return false;
  if (recovery.storageKey !== recoveryStorageKey(recovery.lessonKey, options.scope)) return false;
  const record = readDraftRecoveryByExactKey(recovery.storageKey, options);
  return Boolean(record && record.markdown === recovery.body && record.seq === recovery.seq);
}

export function clearDraftRecoveryExact(
  recovery: VerifiedOwnDraftRecovery,
  options: DraftRecoveryOptions = {}
): boolean {
  if (!recovery.lessonKey || !recovery.storageKey) return false;
  if (recovery.storageKey !== recoveryStorageKey(recovery.lessonKey, options.scope)) return false;
  const resolved = resolveRecoveryStorageForScan(options);
  if (!resolved.ok || !resolved.storage) return false;
  try {
    const raw = resolved.storage.getItem(recovery.storageKey);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as Partial<DraftRecoveryRecord>;
    if (parsed.markdown !== recovery.body || parsed.seq !== recovery.seq) return false;
    resolved.storage.removeItem(recovery.storageKey);
    return true;
  } catch {
    return false;
  }
}

export interface ConflictDraftCopySnapshot {
  lessonKey: string;
  markdown: string;
  serverNote: LessonNoteRecord;
  /** Opaque epoch token; only identity equality matters. */
  epoch: unknown;
  seq: number;
  /** Recovery copy captured at click time; cleared only after a verified copy. */
  recovery: {
    lessonKey: string;
    storageKey?: string;
    /** Exact window key; when present it must match storageKey. */
    windowKey?: string;
    /** Exact copied body; verified again after onCopyText succeeds. */
    body?: string;
    seq: number;
  } | null;
}

export interface ConflictDraftCopyDeps {
  copyText: (text: string) => Promise<boolean>;
  readCurrent: () => { lessonKey: string; epoch: unknown; seq: number };
  /** Re-read the exact recovery key and verify body+seq before clearing. */
  verifyRecovery?: (recovery: {
    lessonKey: string;
    storageKey: string;
    body: string;
    seq: number;
  }) => boolean;
  clearRecovery: (
    lessonKey: string,
    exactStorageKey: string | undefined,
    maxClearedSeq: number,
    expectedBody?: string
  ) => void;
}

export type ConflictDraftCopyResult =
  | { status: 'copied'; serverNote: LessonNoteRecord }
  | { status: 'copy_failed'; error: string }
  | { status: 'stale'; serverNote: LessonNoteRecord };

/**
 * Astra #06 P1-12: "copy my draft and load latest" must wait for the copy to
 * succeed before touching the editor/recovery copy. A failed/rejected copy
 * leaves conflict state intact; a late copy only proceeds when
 * `lessonKey/epoch/seq` are unchanged, and cleanup is seq-gated to the exact
 * copied recovery version.
 */
export async function runConflictDraftCopy(
  snapshot: ConflictDraftCopySnapshot,
  deps: ConflictDraftCopyDeps
): Promise<ConflictDraftCopyResult> {
  let copied = false;
  try {
    copied = (await deps.copyText(snapshot.markdown)) === true;
  } catch (error) {
    return {
      status: 'copy_failed',
      error: error instanceof Error ? error.message : String(error)
    };
  }
  if (!copied) {
    return { status: 'copy_failed', error: '复制到剪贴板失败' };
  }
  const current = deps.readCurrent();
  if (
    current.lessonKey !== snapshot.lessonKey ||
    current.epoch !== snapshot.epoch ||
    current.seq !== snapshot.seq
  ) {
    return { status: 'stale', serverNote: snapshot.serverNote };
  }
  if (snapshot.recovery) {
    const recovery = snapshot.recovery;
    const exactKey = recovery.windowKey ?? recovery.storageKey;
    if (recovery.body !== undefined && exactKey && deps.verifyRecovery) {
      const stillMatches = deps.verifyRecovery({
        lessonKey: recovery.lessonKey,
        storageKey: exactKey,
        body: recovery.body,
        seq: recovery.seq
      });
      if (!stillMatches) return { status: 'copied', serverNote: snapshot.serverNote };
    }
    deps.clearRecovery(recovery.lessonKey, exactKey, recovery.seq, recovery.body);
  }
  return { status: 'copied', serverNote: snapshot.serverNote };
}
