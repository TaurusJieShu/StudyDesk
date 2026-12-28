import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const noop = (): void => undefined;
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/studydesk-astra-r7-mock',
    setPath: noop,
    setName: noop,
    commandLine: { appendSwitch: noop },
    requestSingleInstanceLock: () => true,
    whenReady: () => new Promise(() => undefined),
    on: noop,
    quit: noop,
    exit: noop
  };
  class FakeBrowserWindow {}
  return {
    app,
    BrowserWindow: FakeBrowserWindow,
    Menu: { setApplicationMenu: noop, buildFromTemplate: () => ({}) },
    WebContentsView: class {},
    dialog: {},
    ipcMain: { handle: noop, on: noop },
    nativeTheme: {},
    session: { defaultSession: {}, fromPartition: () => ({}) },
    protocol: { registerSchemesAsPrivileged: noop, handle: noop },
    clipboard: {},
    shell: {}
  };
});

import { StudyStore } from '../../src/entities/store/studyStore';
import {
  LessonNoteRefFence,
  activeNoteRefsForCard,
  applyLessonNoteSyncRefs,
  attachNoteRefLifecycleCleanup,
  handleLessonNoteSaveRequest,
  mergeCardReferences,
  normalizeActiveNoteRefs,
  normalizeCardDeleteRequest,
  planCardDelete,
  registerLessonNoteSaveRefs,
  taskFrameCitationGuard,
  type ActiveNoteRefRegistry
} from '../../src/main/main';
import type { LessonNoteActionResult, SaveLessonNoteInput } from '../../src/shared/lessonNote';
import { canonicalizeLessonUrl } from '../../src/shared/url';
import {
  CLIENT_SAVE_SEQ_STORAGE_KEY,
  ClientSaveSeqAllocator,
  LessonNoteSaveQueue,
  clearDraftRecovery,
  decideVaultBaselineAdoption,
  preservedRecoveryMarkdownForLesson,
  readDraftRecovery,
  writeDraftRecovery,
  type RecoveryStorage
} from '../../src/renderer/src/ui/lessonNoteSaveQueue';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-astra-r7-notes-'));
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    try {
      cleanup?.();
    } catch {
      // Best-effort temp cleanup.
    }
  }
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function openStorePair(name: string): { storeA: StudyStore; storeB: StudyStore } {
  const dir = path.join(tmpRoot, name);
  const storeA = new StudyStore(dir);
  storeA.init();
  const storeB = new StudyStore(dir);
  storeB.init();
  cleanups.push(() => {
    storeA.close();
    storeB.close();
  });
  return { storeA, storeB };
}

function createMemoryStorage(): RecoveryStorage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    key: (index: number) => [...map.keys()][index] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
    removeItem: (key: string) => {
      map.delete(key);
    }
  };
}

describe('RC-BLOCKER-01 counterexample 1: epoch-isolated CAS queue', () => {
  it('aborts the old epoch on first conflict and never lets reloaded r2 authorize the queued tail', async () => {
    const { storeA, storeB } = openStorePair('r7-counterexample-1');
    const courseUrl = 'https://example.test/astra-r7/counterexample-1';
    const lessonKey = canonicalizeLessonUrl(courseUrl);
    const seed = handleLessonNoteSaveRequest(storeA, {
      courseUrl,
      courseTitle: 'Astra R7',
      markdown: 'r1-base',
      expectedRevision: 0,
      clientSaveSeq: 1
    });
    expect(seed.ok).toBe(true);
    expect(seed.note?.revision).toBe(1);

    const queue = new LessonNoteSaveQueue();
    const oldEpoch = queue.createEpoch(lessonKey, 1);
    const sent: SaveLessonNoteInput[] = [];
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    const save = vi.fn(async (input: SaveLessonNoteInput): Promise<LessonNoteActionResult> => {
      sent.push(input);
      if (sent.length === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      return handleLessonNoteSaveRequest(storeA, input);
    });

    const firstOutcomePromise = queue.enqueue({
      epoch: oldEpoch,
      clientSaveSeq: 1,
      courseUrl,
      courseTitle: 'Astra R7',
      markdown: 'window-1 old seq1',
      save
    });
    await firstStarted.promise;

    // Window 2 advances the shared DB to r2 while window 1's first old save is still hanging.
    const window2 = handleLessonNoteSaveRequest(storeB, {
      courseUrl,
      courseTitle: 'Astra R7',
      markdown: 'window-2 r2',
      expectedRevision: 1,
      clientSaveSeq: 1
    });
    expect(window2.ok).toBe(true);
    expect(window2.note?.revision).toBe(2);

    // Window 1's last queued old save is already in the old epoch behind the hanging save.
    const tailOutcomePromise = queue.enqueue({
      epoch: oldEpoch,
      clientSaveSeq: 2,
      courseUrl,
      courseTitle: 'Astra R7',
      markdown: 'window-1 old seq2 TAIL',
      save
    });

    // Window 1 switches away and back: loading r2 creates a new epoch only.
    const reloaded = storeA.getLessonNote(courseUrl);
    expect(reloaded?.revision).toBe(2);
    expect(reloaded?.markdown).toBe('window-2 r2');
    const reloadedEpoch = queue.createEpoch(lessonKey, reloaded?.revision ?? 0);
    expect(reloadedEpoch.epochId).not.toBe(oldEpoch.epochId);
    expect(reloadedEpoch.baseRevision).toBe(2);
    expect(oldEpoch.baseRevision).toBe(1);

    releaseFirst.resolve();
    const firstOutcome = await firstOutcomePromise;
    const tailOutcome = await tailOutcomePromise;

    expect(firstOutcome.ok).toBe(false);
    expect(firstOutcome.sent).toBe(true);
    expect(firstOutcome.result?.conflict).toBe(true);
    expect(firstOutcome.result?.staleIgnored).toBe(true);
    expect(oldEpoch.aborted).toBe(true);
    expect(oldEpoch.baseRevision).toBe(1);

    expect(tailOutcome).toEqual({ ok: false, sent: false, skipped: true });
    expect(save).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      expectedRevision: 1,
      clientSaveSeq: 1,
      markdown: 'window-1 old seq1'
    });
    expect(sent.some((input) => input.markdown.includes('TAIL'))).toBe(false);
    expect(sent.some((input) => input.expectedRevision === 2)).toBe(false);

    const stored = storeB.getLessonNote(courseUrl);
    expect(stored?.revision).toBe(2);
    expect(stored?.markdown).toBe('window-2 r2');
  });

  it('serializes two rapid card-insert saves in one epoch as r0 -> r1 -> r2 without duplicate seq sends', async () => {
    const { storeA } = openStorePair('r7-two-card-inserts');
    const courseUrl = 'https://example.test/astra-r7/two-card-inserts';
    const lessonKey = canonicalizeLessonUrl(courseUrl);
    const queue = new LessonNoteSaveQueue();
    const epoch = queue.createEpoch(lessonKey, 0);
    const sent: SaveLessonNoteInput[] = [];
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    const save = vi.fn(async (input: SaveLessonNoteInput): Promise<LessonNoteActionResult> => {
      sent.push(input);
      if (sent.length === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      return handleLessonNoteSaveRequest(storeA, input);
    });

    const firstPromise = queue.enqueue({
      epoch,
      clientSaveSeq: 1,
      courseUrl,
      courseTitle: 'Astra R7',
      markdown: 'card X',
      save
    });
    await firstStarted.promise;

    // Same seq is deduplicated to the exact same promise; seq=2 waits for seq=1.
    const duplicatePromise = queue.enqueue({
      epoch,
      clientSaveSeq: 1,
      courseUrl,
      courseTitle: 'Astra R7',
      markdown: 'card X',
      save
    });
    const secondPromise = queue.enqueue({
      epoch,
      clientSaveSeq: 2,
      courseUrl,
      courseTitle: 'Astra R7',
      markdown: 'card X + Y',
      save
    });
    expect(duplicatePromise).toBe(firstPromise);
    expect(save).toHaveBeenCalledTimes(1);

    releaseFirst.resolve();
    const [firstOutcome, duplicateOutcome, secondOutcome] = await Promise.all([
      firstPromise,
      duplicatePromise,
      secondPromise
    ]);

    expect(firstOutcome).toEqual(duplicateOutcome);
    expect(firstOutcome.ok).toBe(true);
    expect(secondOutcome.ok).toBe(true);
    expect(firstOutcome.result?.conflict).toBeFalsy();
    expect(secondOutcome.result?.conflict).toBeFalsy();
    expect(save).toHaveBeenCalledTimes(2);
    expect(
      sent.map((input) => ({
        expectedRevision: input.expectedRevision,
        clientSaveSeq: input.clientSaveSeq
      }))
    ).toEqual([
      { expectedRevision: 0, clientSaveSeq: 1 },
      { expectedRevision: 1, clientSaveSeq: 2 }
    ]);
    expect(epoch.baseRevision).toBe(2);

    const stored = storeA.getLessonNote(courseUrl);
    expect(stored?.revision).toBe(2);
    expect(stored?.markdown).toBe('card X + Y');
  });

  it('aborts the epoch on a thrown error and short-circuits remaining queued saves', async () => {
    const queue = new LessonNoteSaveQueue();
    const epoch = queue.createEpoch('https://example.test/astra-r7/error', 0);
    const error = new Error('ipc failed');
    const save = vi.fn(async (): Promise<LessonNoteActionResult> => {
      throw error;
    });
    const first = queue.enqueue({
      epoch,
      clientSaveSeq: 1,
      courseUrl: epoch.lessonKey,
      courseTitle: 'Astra R7',
      markdown: 'first',
      save
    });
    const second = queue.enqueue({
      epoch,
      clientSaveSeq: 2,
      courseUrl: epoch.lessonKey,
      courseTitle: 'Astra R7',
      markdown: 'second',
      save
    });
    const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
    expect(firstOutcome).toMatchObject({ ok: false, sent: true, error });
    expect(secondOutcome).toEqual({ ok: false, sent: false, skipped: true });
    expect(epoch.aborted).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('does not mask a real cross-window conflict', async () => {
    const { storeA, storeB } = openStorePair('r7-true-conflict');
    const courseUrl = 'https://example.test/astra-r7/true-conflict';
    const lessonKey = canonicalizeLessonUrl(courseUrl);
    handleLessonNoteSaveRequest(storeA, {
      courseUrl,
      courseTitle: 'Astra R7',
      markdown: 'r1-base',
      expectedRevision: 0
    });
    const window2 = handleLessonNoteSaveRequest(storeB, {
      courseUrl,
      courseTitle: 'Astra R7',
      markdown: 'window-2 newer',
      expectedRevision: 1
    });
    expect(window2.ok).toBe(true);
    expect(window2.note?.revision).toBe(2);

    const queue = new LessonNoteSaveQueue();
    const epoch = queue.createEpoch(lessonKey, 1);
    const sent: SaveLessonNoteInput[] = [];
    const outcome = await queue.enqueue({
      epoch,
      clientSaveSeq: 2,
      courseUrl,
      courseTitle: 'Astra R7',
      markdown: 'window-1 stale',
      save: async (input) => {
        sent.push(input);
        return handleLessonNoteSaveRequest(storeA, input);
      }
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.sent).toBe(true);
    expect(outcome.result?.conflict).toBe(true);
    expect(outcome.result?.staleIgnored).toBe(true);
    expect(outcome.result?.note?.revision).toBe(2);
    expect(outcome.result?.note?.markdown).toBe('window-2 newer');
    expect(epoch.aborted).toBe(true);
    expect(epoch.baseRevision).toBe(1);
    expect(sent[0]?.expectedRevision).toBe(1);

    const stored = storeA.getLessonNote(courseUrl);
    expect(stored?.revision).toBe(2);
    expect(stored?.markdown).toBe('window-2 newer');
  });
});

describe('P0-2 decoupled live refs + monotonic clientSaveSeq fence', () => {
  it('blocks cross-window delete of Y immediately after 0ms sync and rejects the late seq=1 save rollback', () => {
    const registry: ActiveNoteRefRegistry = new Map();
    const fence = new LessonNoteRefFence(registry);
    const courseUrl = 'https://example.test/astra-r7/p02';
    const lessonKey = canonicalizeLessonUrl(courseUrl);

    // seq=1 save (without Y) reached the main process, but its IPC response is still pending.
    const seq1Save: Partial<SaveLessonNoteInput> = {
      courseUrl,
      courseTitle: 'Astra R7',
      markdown: '# notes\n![x](studydesk-card:card-x)',
      expectedRevision: 0,
      clientSaveSeq: 1
    };
    expect(registerLessonNoteSaveRefs(fence, 101, seq1Save)).toBe(true);
    expect(fence.activeRefsForCard('card-y')).toEqual([]);

    // User inserts Y (seq=2): the renderer calls syncLessonNoteRefs immediately, outside the CAS queue.
    const seq2Sync = {
      lessonKey,
      clientSaveSeq: 2,
      refs: [
        { cardId: 'card-x', lessonLabel: 'Astra R7' },
        { cardId: 'card-y', lessonLabel: 'Astra R7' }
      ]
    };
    expect(applyLessonNoteSyncRefs(fence, 101, seq2Sync)).toBe(true);
    expect(fence.getEntry(101, lessonKey)?.clientSaveSeq).toBe(2);
    expect(fence.activeRefsForCard('card-y')).toEqual([
      { cardId: 'card-y', lessonLabel: 'Astra R7' }
    ]);

    // Window 2 attempts CardDelete for Y: the same merge/plan logic used by the main handler blocks it.
    const deleteRequest = normalizeCardDeleteRequest({ cardId: 'card-y' });
    const crossWindowRefs = activeNoteRefsForCard(registry, deleteRequest.cardId);
    const mergedActiveRefs = normalizeActiveNoteRefs([
      ...(deleteRequest.options.activeNoteRefs ?? []),
      ...crossWindowRefs
    ]);
    const references = mergeCardReferences(deleteRequest.cardId, [], mergedActiveRefs);
    expect(
      planCardDelete({
        references,
        options: deleteRequest.options,
        archiveAvailable: true
      })
    ).toEqual({ action: 'confirm', referencedByNotes: ['Astra R7'] });

    // TasksDeleteFrame uses the same activeNoteRefs registry and rejects before mutating frames.
    expect(
      taskFrameCitationGuard({
        taskId: 'task-1',
        cardId: 'card-y',
        remainingFrames: 2,
        persistedReferences: [],
        activeNoteRefs: activeNoteRefsForCard(registry, 'card-y')
      })
    ).toEqual({
      ok: false,
      taskId: 'task-1',
      cardId: 'card-y',
      remainingFrames: 2,
      error: '该截图正被伴看笔记引用，请先从笔记移除引用后再删除'
    });

    // The hanging seq=1 save finally arrives without Y: strictly older seq can never roll Y back.
    expect(registerLessonNoteSaveRefs(fence, 101, seq1Save)).toBe(false);
    expect(fence.activeRefsForCard('card-y')).toHaveLength(1);
    // A seq-less legacy save also cannot erase a sequenced fence.
    expect(registerLessonNoteSaveRefs(fence, 101, { ...seq1Save, clientSaveSeq: undefined })).toBe(
      false
    );
    expect(fence.activeRefsForCard('card-y')).toHaveLength(1);

    // A newer seq=3 sync removing Y clears it, and replaying seq=2 cannot resurrect it.
    expect(applyLessonNoteSyncRefs(fence, 101, { lessonKey, clientSaveSeq: 3, refs: [] })).toBe(
      true
    );
    expect(fence.activeRefsForCard('card-y')).toEqual([]);
    expect(applyLessonNoteSyncRefs(fence, 101, seq2Sync)).toBe(false);
    expect(fence.activeRefsForCard('card-y')).toEqual([]);

    // Window close clears the whole webContents entry.
    expect(
      applyLessonNoteSyncRefs(fence, 101, {
        lessonKey,
        clientSaveSeq: 4,
        refs: [{ cardId: 'card-y', lessonLabel: 'Astra R7' }]
      })
    ).toBe(true);
    expect(fence.activeRefsForCard('card-y')).toHaveLength(1);
    fence.clearWebContents(101);
    expect(fence.getEntry(101, lessonKey)).toBeNull();
    expect(fence.activeRefsForCard('card-y')).toEqual([]);
    expect(activeNoteRefsForCard(registry, 'card-y')).toEqual([]);
  });

  it('fences each (webContentsId, lessonKey) independently and lets a newer sync supersede legacy refs', () => {
    const registry: ActiveNoteRefRegistry = new Map();
    const fence = new LessonNoteRefFence(registry);
    const lessonA = canonicalizeLessonUrl('https://example.test/astra-r7/lesson-a');
    const lessonB = canonicalizeLessonUrl('https://example.test/astra-r7/lesson-b');

    expect(
      applyLessonNoteSyncRefs(fence, 7, {
        lessonKey: lessonA,
        clientSaveSeq: 5,
        refs: [{ cardId: 'card-a', lessonLabel: 'Lesson A' }]
      })
    ).toBe(true);
    // A different lesson with a lower seq is not a rollback.
    expect(
      applyLessonNoteSyncRefs(fence, 7, {
        lessonKey: lessonB,
        clientSaveSeq: 1,
        refs: [{ cardId: 'card-b', lessonLabel: 'Lesson B' }]
      })
    ).toBe(true);
    // Another window with the same seq is also isolated.
    expect(
      applyLessonNoteSyncRefs(fence, 8, {
        lessonKey: lessonA,
        clientSaveSeq: 1,
        refs: [{ cardId: 'card-c', lessonLabel: 'Window 8' }]
      })
    ).toBe(true);
    expect(activeNoteRefsForCard(registry, 'card-a')).toHaveLength(1);
    expect(activeNoteRefsForCard(registry, 'card-b')).toHaveLength(1);
    expect(activeNoteRefsForCard(registry, 'card-c')).toHaveLength(1);

    // Legacy CardDelete refs are backward compatible, but a sequenced sync supersedes them.
    fence.applyLegacy(7, [{ cardId: 'card-b', lessonLabel: 'Legacy B' }]);
    expect(fence.activeRefsForCard('card-b').map((ref) => ref.lessonLabel)).toEqual([
      'Lesson B',
      'Legacy B'
    ]);
    expect(
      applyLessonNoteSyncRefs(fence, 7, {
        lessonKey: lessonB,
        clientSaveSeq: 2,
        refs: []
      })
    ).toBe(true);
    expect(fence.activeRefsForCard('card-b')).toEqual([]);
  });

  it('ignores malformed sync payloads without disturbing existing live refs', () => {
    const fence = new LessonNoteRefFence(new Map());
    const lessonKey = canonicalizeLessonUrl('https://example.test/astra-r7/p02-validate');
    expect(
      applyLessonNoteSyncRefs(fence, 9, {
        lessonKey,
        clientSaveSeq: 2,
        refs: [{ cardId: 'card-y', lessonLabel: 'Astra R7' }]
      })
    ).toBe(true);
    expect(applyLessonNoteSyncRefs(fence, 9, { lessonKey, clientSaveSeq: 1, refs: [] })).toBe(
      false
    );
    expect(applyLessonNoteSyncRefs(fence, 9, { lessonKey: '', clientSaveSeq: 3, refs: [] })).toBe(
      false
    );
    expect(applyLessonNoteSyncRefs(fence, 9, { lessonKey, clientSaveSeq: 'bad', refs: [] })).toBe(
      false
    );
    expect(fence.activeRefsForCard('card-y')).toHaveLength(1);
  });
});

describe('R3 seq-gated recovery cleanup', () => {
  it('keeps D2 recovery when D1 succeeds after a lesson switch and clears only on D2 (seq=2) success', async () => {
    const { storeA, storeB } = openStorePair('r7-r3-recovery');
    const courseUrl = 'https://example.test/astra-r7/r3-recovery';
    const lessonKey = canonicalizeLessonUrl(courseUrl);
    const storage = createMemoryStorage();
    const scope = 'win_r3';
    const seed = handleLessonNoteSaveRequest(storeA, {
      courseUrl,
      courseTitle: 'Astra R7',
      markdown: 'r1-base',
      expectedRevision: 0
    });
    expect(seed.ok).toBe(true);

    writeDraftRecovery(
      {
        lessonKey,
        courseUrl,
        courseTitle: 'Astra R7',
        markdown: 'D1',
        revision: 1,
        seq: 1,
        savedAt: '2026-12-25T10:00:00.000Z'
      },
      { storage, scope }
    );
    writeDraftRecovery(
      {
        lessonKey,
        courseUrl,
        courseTitle: 'Astra R7',
        markdown: 'D2',
        revision: 1,
        seq: 2,
        savedAt: '2026-12-25T10:00:01.000Z'
      },
      { storage, scope }
    );
    expect(readDraftRecovery(lessonKey, { storage, scope })).toMatchObject({
      markdown: 'D2',
      seq: 2
    });

    const queue = new LessonNoteSaveQueue();
    const epoch = queue.createEpoch(lessonKey, 1);
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    const secondStarted = deferred<void>();
    const releaseSecond = deferred<void>();
    let calls = 0;
    const save = vi.fn(async (input: SaveLessonNoteInput): Promise<LessonNoteActionResult> => {
      calls += 1;
      if (calls === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
      } else if (calls === 2) {
        secondStarted.resolve();
        await releaseSecond.promise;
      }
      return handleLessonNoteSaveRequest(storeA, input);
    });

    const d1Promise = queue.enqueue({
      epoch,
      clientSaveSeq: 1,
      courseUrl,
      courseTitle: 'Astra R7',
      markdown: 'D1',
      save
    });
    await firstStarted.promise;
    const d2Promise = queue.enqueue({
      epoch,
      clientSaveSeq: 2,
      courseUrl,
      courseTitle: 'Astra R7',
      markdown: 'D2',
      save
    });

    // The user has already switched lessons when D1's success receipt lands.
    releaseFirst.resolve();
    const d1Outcome = await d1Promise;
    expect(d1Outcome.ok).toBe(true);
    expect(d1Outcome.result?.note?.revision).toBe(2);
    // D1 success runs clearDraftRecovery(targetKey, undefined, 1) and must NOT remove D2.
    expect(clearDraftRecovery(lessonKey, undefined, 1, { storage, scope })).toBe(false);
    expect(readDraftRecovery(lessonKey, { storage, scope })).toMatchObject({
      markdown: 'D2',
      seq: 2
    });

    // D2 is now running; another window advances the DB to r3 before D2's CAS write returns.
    await secondStarted.promise;
    const window2 = handleLessonNoteSaveRequest(storeB, {
      courseUrl,
      courseTitle: 'Astra R7',
      markdown: 'window-2 r3',
      expectedRevision: 2,
      clientSaveSeq: 1
    });
    expect(window2.ok).toBe(true);
    expect(window2.note?.revision).toBe(3);

    releaseSecond.resolve();
    const d2Outcome = await d2Promise;
    expect(d2Outcome.ok).toBe(false);
    expect(d2Outcome.result?.conflict).toBe(true);
    expect(epoch.aborted).toBe(true);
    // D2 failed/conflicted: its recovery copy must remain intact and readable.
    expect(readDraftRecovery(lessonKey, { storage, scope })).toMatchObject({
      markdown: 'D2',
      seq: 2
    });

    // Only D2's own seq=2 success clears the recovery copy.
    const retryEpoch = queue.createEpoch(lessonKey, 3);
    const retryOutcome = await queue.enqueue({
      epoch: retryEpoch,
      clientSaveSeq: 2,
      courseUrl,
      courseTitle: 'Astra R7',
      markdown: 'D2',
      save
    });
    expect(retryOutcome.ok).toBe(true);
    expect(retryOutcome.result?.note?.markdown).toBe('D2');
    expect(clearDraftRecovery(lessonKey, undefined, 2, { storage, scope })).toBe(true);
    expect(readDraftRecovery(lessonKey, { storage, scope })).toBeNull();
  });

  it('gates exactStorageKey cleanup by stored seq as well', () => {
    const storage = createMemoryStorage();
    const lessonKey = canonicalizeLessonUrl('https://example.test/astra-r7/r3-exact-key');
    writeDraftRecovery(
      {
        lessonKey,
        courseUrl: lessonKey,
        courseTitle: 'Astra R7',
        markdown: 'foreign newer draft',
        revision: 2,
        seq: 7,
        savedAt: '2026-12-25T10:00:00.000Z'
      },
      { storage, scope: 'win_other' }
    );
    const recovered = readDraftRecovery(lessonKey, { storage, scope: 'win_main' });
    expect(recovered?.seq).toBe(7);
    expect(recovered?.storageKey).toBeDefined();

    expect(
      clearDraftRecovery(lessonKey, recovered?.storageKey, 6, { storage, scope: 'win_main' })
    ).toBe(false);
    expect(readDraftRecovery(lessonKey, { storage, scope: 'win_main' })?.seq).toBe(7);
    expect(
      clearDraftRecovery(lessonKey, recovered?.storageKey, 7, { storage, scope: 'win_main' })
    ).toBe(true);
    expect(readDraftRecovery(lessonKey, { storage, scope: 'win_main' })).toBeNull();
  });

  it('keeps the R3 empty-lesson revision-0 race from overwriting another window first draft', async () => {
    const { storeA, storeB } = openStorePair('r7-r3-empty');
    const courseUrl = 'https://example.test/astra-r7/r3-empty';
    const lessonKey = canonicalizeLessonUrl(courseUrl);
    const queue = new LessonNoteSaveQueue();
    const epochA = queue.createEpoch(lessonKey, 0);
    const epochB = queue.createEpoch(lessonKey, 0);

    const windowB = await queue.enqueue({
      epoch: epochB,
      clientSaveSeq: 1,
      courseUrl,
      courseTitle: 'Astra R7',
      markdown: 'window B first draft',
      save: async (input) => handleLessonNoteSaveRequest(storeB, input)
    });
    expect(windowB.ok).toBe(true);
    expect(windowB.result?.note?.revision).toBe(1);

    const windowA = await queue.enqueue({
      epoch: epochA,
      clientSaveSeq: 1,
      courseUrl,
      courseTitle: 'Astra R7',
      markdown: 'window A stale draft',
      save: async (input) => handleLessonNoteSaveRequest(storeA, input)
    });
    expect(windowA.ok).toBe(false);
    expect(windowA.result?.conflict).toBe(true);
    expect(windowA.result?.staleIgnored).toBe(true);
    expect(epochA.aborted).toBe(true);

    const stored = storeB.getLessonNote(courseUrl);
    expect(stored?.revision).toBe(1);
    expect(stored?.markdown).toBe('window B first draft');
  });
});

describe('P0-1 Vault baseline adoption guard', () => {
  const serverLookup = {
    lessonKey: 'https://example.test/astra-r7/p01',
    courseUrl: 'https://example.test/astra-r7/p01',
    courseTitle: 'Astra R7',
    day: '2026-12-25',
    updatedAt: '2026-12-25T10:00:00.000Z',
    vaultRelPath: null as string | null
  };

  it('adopts a server revision only when the returned DB note matches the exported draft', () => {
    expect(
      decideVaultBaselineAdoption({
        exportedMarkdown: 'exported draft',
        serverNote: { ...serverLookup, markdown: 'exported draft', revision: 4 },
        currentRevision: 2,
        dirtySeq: 3,
        snapshotSeq: 3
      })
    ).toBe('adopt');
    expect(
      decideVaultBaselineAdoption({
        exportedMarkdown: 'exported draft',
        serverNote: { ...serverLookup, markdown: 'exported draft', revision: 4 },
        currentRevision: 2,
        dirtySeq: 4,
        snapshotSeq: 3
      })
    ).toBe('ignore');
  });

  it('surfaces a true cross-window conflict instead of borrowing a newer revision', () => {
    expect(
      decideVaultBaselineAdoption({
        exportedMarkdown: 'stale local draft',
        serverNote: { ...serverLookup, markdown: 'window 2 newer draft', revision: 4 },
        currentRevision: 2,
        dirtySeq: 3,
        snapshotSeq: 3
      })
    ).toBe('conflict');
    expect(
      decideVaultBaselineAdoption({
        exportedMarkdown: 'stale local draft',
        serverNote: { ...serverLookup, markdown: 'window 2 newer draft', revision: 2 },
        currentRevision: 2,
        dirtySeq: 3,
        snapshotSeq: 3
      })
    ).toBe('ignore');
  });
});

describe('Astra R8 cross-mount & reload monotonic clientSaveSeq + ref fence lifecycle', () => {
  it('stays strictly monotonic across Workbench <-> Focus remounts, reloads, and leftover recovery drafts', () => {
    const sessionStore = createMemoryStorage();
    const localStore = createMemoryStorage();
    const lessonKey = canonicalizeLessonUrl('https://example.test/astra-r8/seed');
    writeDraftRecovery(
      {
        lessonKey,
        courseUrl: lessonKey,
        courseTitle: 'Astra R8',
        markdown: 'leftover draft',
        revision: 1,
        seq: 14,
        savedAt: '2026-12-25T15:00:00.000Z'
      },
      { storage: localStore, scope: 'win_main' }
    );

    const mount1 = new ClientSaveSeqAllocator({
      sessionStorage: sessionStore,
      recoveryStorage: localStore
    });
    expect(mount1.next()).toBe(15);
    expect(mount1.next()).toBe(16);
    expect(sessionStore.getItem(CLIENT_SAVE_SEQ_STORAGE_KEY)).toBe('16');

    // Simulate renderer reload with a fresh allocator instance backed by the same sessionStorage.
    const reloaded = new ClientSaveSeqAllocator({
      sessionStorage: sessionStore,
      recoveryStorage: localStore
    });
    expect(reloaded.next()).toBe(17);
    expect(reloaded.current()).toBe(17);
  });

  it('Astra R8 counterexample #1: Focus remount after seq=10 keeps live ref Y accepted and blocks cross-window delete while non-Y save is delayed', async () => {
    const { storeA, storeB } = openStorePair('r8-cross-mount-p02');
    const courseUrl = 'https://example.test/astra-r8/focus-p02';
    const lessonKey = canonicalizeLessonUrl(courseUrl);
    const cardY = '20261225-234001-cardY';
    storeA.saveCard({
      id: cardY,
      day: '2026-12-25',
      created: '2026-12-25T15:40:01.000Z',
      course: 'Astra R8',
      courseUrl,
      anchorSeconds: 15,
      width: 1,
      height: 1,
      png: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64'
      ),
      note: 'Card Y'
    });

    const sessionStore = createMemoryStorage();
    const localStore = createMemoryStorage();
    const allocator = new ClientSaveSeqAllocator({
      sessionStorage: sessionStore,
      recoveryStorage: localStore
    });
    const queue = new LessonNoteSaveQueue();
    const activeRegistry: ActiveNoteRefRegistry = new Map();
    const fence = new LessonNoteRefFence(activeRegistry);
    const mainWinId = 101;

    // Workbench mount saves without Y until clientSaveSeq reaches 10.
    const workbenchEpoch = queue.createEpoch(lessonKey, 0);
    let lastWorkbenchSeq = 0;
    for (let i = 0; i < 10; i += 1) {
      lastWorkbenchSeq = allocator.next();
      expect(
        applyLessonNoteSyncRefs(fence, mainWinId, {
          lessonKey,
          clientSaveSeq: lastWorkbenchSeq,
          refs: []
        })
      ).toBe(true);
      const saved = await queue.enqueue({
        epoch: workbenchEpoch,
        clientSaveSeq: lastWorkbenchSeq,
        courseUrl,
        courseTitle: 'Astra R8',
        markdown: `workbench draft ${i + 1}`,
        save: async (input) => {
          registerLessonNoteSaveRefs(fence, mainWinId, input);
          return handleLessonNoteSaveRequest(storeA, input);
        }
      });
      expect(saved.ok).toBe(true);
    }
    expect(lastWorkbenchSeq).toBe(10);

    // Unmount Workbench NotesPanel and mount Focus NotesPanel in the same webContents.
    const loaded = storeA.getLessonNote(courseUrl);
    const focusEpoch = queue.createEpoch(lessonKey, loaded?.revision ?? 0);
    const focusLoadSeq = allocator.next();
    expect(focusLoadSeq).toBe(11);
    expect(
      applyLessonNoteSyncRefs(fence, mainWinId, {
        lessonKey,
        clientSaveSeq: focusLoadSeq,
        refs: []
      })
    ).toBe(true);

    // Focus panel queues a non-Y save whose IPC response is delayed.
    const delayedNonY = deferred<LessonNoteActionResult>();
    const nonYSeq = allocator.next();
    expect(nonYSeq).toBe(12);
    const nonYSavePromise = queue.enqueue({
      epoch: focusEpoch,
      clientSaveSeq: nonYSeq,
      courseUrl,
      courseTitle: 'Astra R8',
      markdown: 'focus edit without Y',
      save: async () => delayedNonY.promise
    });

    // While nonYSeq=12 is still waiting, user inserts card Y (seq=13 > 10).
    const insertYSeq = allocator.next();
    expect(insertYSeq).toBe(13);
    const refAccepted = applyLessonNoteSyncRefs(fence, mainWinId, {
      lessonKey,
      clientSaveSeq: insertYSeq,
      refs: [{ cardId: cardY, lessonLabel: 'Astra R8' }]
    });
    expect(refAccepted).toBe(true);

    const insertYSavePromise = queue.enqueue({
      epoch: focusEpoch,
      clientSaveSeq: insertYSeq,
      courseUrl,
      courseTitle: 'Astra R8',
      markdown: `focus edit with ![截图](studydesk-card:${cardY})`,
      save: async (input) => {
        registerLessonNoteSaveRefs(fence, mainWinId, input);
        return handleLessonNoteSaveRequest(storeA, input);
      }
    });

    // Another window attempts to delete Y BEFORE non-Y save even resolves: MUST be blocked!
    const liveRefsNow = activeNoteRefsForCard(activeRegistry, cardY);
    expect(liveRefsNow).toHaveLength(1);
    const deleteRequest = normalizeCardDeleteRequest({ cardId: cardY });
    const references = mergeCardReferences(cardY, storeB.findCardReferences(cardY), liveRefsNow);
    expect(
      planCardDelete({
        references,
        options: deleteRequest.options,
        archiveAvailable: true
      })
    ).toEqual({ action: 'confirm', referencedByNotes: ['Astra R8'] });
    const crossWindowTaskDelete = taskFrameCitationGuard({
      taskId: 'task-r8',
      cardId: cardY,
      remainingFrames: 1,
      persistedReferences: [],
      activeNoteRefs: liveRefsNow
    });
    expect(crossWindowTaskDelete?.ok).toBe(false);

    // Now resolve the delayed older non-Y save (seq=12): fence must NOT roll back seq=13!
    const nonYInput: SaveLessonNoteInput = {
      courseUrl,
      courseTitle: 'Astra R8',
      markdown: 'focus edit without Y',
      expectedRevision: loaded?.revision ?? 0,
      clientSaveSeq: nonYSeq
    };
    expect(registerLessonNoteSaveRefs(fence, mainWinId, nonYInput)).toBe(false);
    delayedNonY.resolve(handleLessonNoteSaveRequest(storeA, nonYInput));

    const [r1, r2] = await Promise.all([nonYSavePromise, insertYSavePromise]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(storeB.getLessonNote(courseUrl)?.markdown).toContain(`studydesk-card:${cardY}`);
    expect(storeB.findCardReferences(cardY)).toHaveLength(1);
  });

  it('Astra R8 counterexample #2: delayed old Workbench unmount receipt (seq=10) never deletes newer Focus recovery copy (seq=12)', async () => {
    const { storeA } = openStorePair('r8-cross-mount-r3');
    const courseUrl = 'https://example.test/astra-r8/focus-r3';
    const lessonKey = canonicalizeLessonUrl(courseUrl);
    const sessionStore = createMemoryStorage();
    const localStore = createMemoryStorage();
    const allocator = new ClientSaveSeqAllocator({
      sessionStorage: sessionStore,
      recoveryStorage: localStore
    });
    const queue = new LessonNoteSaveQueue();

    // Advance old Workbench panel to seq=10.
    let unmountSeq = 0;
    for (let i = 0; i < 10; i += 1) {
      unmountSeq = allocator.next();
    }
    expect(unmountSeq).toBe(10);

    // Workbench unmounts with dirty draft seq=10 whose save response is delayed.
    const oldEpoch = queue.createEpoch(lessonKey, 0);
    writeDraftRecovery(
      {
        lessonKey,
        courseUrl,
        courseTitle: 'Astra R8',
        markdown: 'old workbench dirty draft',
        revision: 0,
        seq: unmountSeq,
        savedAt: '2026-12-25T15:40:00.000Z'
      },
      { storage: localStore, scope: 'win_main' }
    );
    const delayedUnmountSave = deferred<LessonNoteActionResult>();
    const oldUnmountPromise = queue
      .enqueue({
        epoch: oldEpoch,
        clientSaveSeq: unmountSeq,
        courseUrl,
        courseTitle: 'Astra R8',
        markdown: 'old workbench dirty draft',
        save: async () => delayedUnmountSave.promise
      })
      .then((outcome) => {
        if (outcome.ok && outcome.sent) {
          clearDraftRecovery(lessonKey, undefined, unmountSeq, {
            storage: localStore,
            scope: 'win_main'
          });
        }
        return outcome;
      });

    // Focus panel mounts, loads (seq=11), edits same lesson (seq=12 > 10), writes recovery copy.
    const focusLoadSeq = allocator.next();
    expect(focusLoadSeq).toBe(11);
    const focusEditSeq = allocator.next();
    expect(focusEditSeq).toBe(12);
    writeDraftRecovery(
      {
        lessonKey,
        courseUrl,
        courseTitle: 'Astra R8',
        markdown: 'newer focus draft that must survive',
        revision: 0,
        seq: focusEditSeq,
        savedAt: '2026-12-25T15:40:01.000Z'
      },
      { storage: localStore, scope: 'win_main' }
    );

    // Release delayed Workbench unmount save (seq=10) -> must NOT clear seq=12 recovery copy!
    delayedUnmountSave.resolve(
      handleLessonNoteSaveRequest(storeA, {
        courseUrl,
        courseTitle: 'Astra R8',
        markdown: 'old workbench dirty draft',
        expectedRevision: 0,
        clientSaveSeq: unmountSeq
      })
    );
    const unmountOutcome = await oldUnmountPromise;
    expect(unmountOutcome.ok).toBe(true);

    const surviving = readDraftRecovery(lessonKey, { storage: localStore, scope: 'win_main' });
    expect(surviving).not.toBeNull();
    expect(surviving?.seq).toBe(12);
    expect(surviving?.markdown).toBe('newer focus draft that must survive');
  });

  it('resets main-process LessonNoteRefFence on main-frame reload, crash, and destroy, while ignoring in-place and subframe navigations', () => {
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const onceListeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const fakeSender = {
      on(event: string, fn: (...args: unknown[]) => void) {
        const list = listeners.get(event) ?? [];
        list.push(fn);
        listeners.set(event, list);
      },
      once(event: string, fn: (...args: unknown[]) => void) {
        const list = onceListeners.get(event) ?? [];
        list.push(fn);
        onceListeners.set(event, list);
      }
    };
    const emit = (event: string, ...args: unknown[]): void => {
      for (const fn of listeners.get(event) ?? []) fn(...args);
      const onces = onceListeners.get(event) ?? [];
      onceListeners.delete(event);
      for (const fn of onces) fn(...args);
    };

    const activeRegistry: ActiveNoteRefRegistry = new Map();
    const fence = new LessonNoteRefFence(activeRegistry);
    const lessonKey = canonicalizeLessonUrl('https://example.test/astra-r8/reload');
    let destroyedCalled = 0;

    expect(
      attachNoteRefLifecycleCleanup(fence, activeRegistry, fakeSender, 77, () => {
        destroyedCalled += 1;
      })
    ).toBe(true);

    expect(
      applyLessonNoteSyncRefs(fence, 77, {
        lessonKey,
        clientSaveSeq: 10,
        refs: [{ cardId: 'card-a', lessonLabel: 'L1' }]
      })
    ).toBe(true);

    // In-place (hash/SPA) and subframe navigations must NOT clear live refs.
    emit('did-start-navigation', {}, 'file:///index.html#focus', true, true);
    emit('did-start-navigation', {}, 'https://subframe.test/', false, false);
    expect(activeNoteRefsForCard(activeRegistry, 'card-a')).toHaveLength(1);
    expect(
      applyLessonNoteSyncRefs(fence, 77, {
        lessonKey,
        clientSaveSeq: 2,
        refs: []
      })
    ).toBe(false);

    // Main-frame full reload MUST reset high-water mark so seq=1 after reload is accepted.
    emit('did-start-navigation', {}, 'file:///index.html', false, true);
    expect(activeNoteRefsForCard(activeRegistry, 'card-a')).toHaveLength(0);
    expect(
      applyLessonNoteSyncRefs(fence, 77, {
        lessonKey,
        clientSaveSeq: 1,
        refs: [{ cardId: 'card-b', lessonLabel: 'L1' }]
      })
    ).toBe(true);
    expect(activeNoteRefsForCard(activeRegistry, 'card-b')).toHaveLength(1);

    // Crash resets too.
    emit('render-process-gone', {}, { reason: 'crashed' });
    expect(activeNoteRefsForCard(activeRegistry, 'card-b')).toHaveLength(0);

    // Destroy resets and invokes onDestroyed callback.
    expect(
      applyLessonNoteSyncRefs(fence, 77, {
        lessonKey,
        clientSaveSeq: 3,
        refs: [{ cardId: 'card-c', lessonLabel: 'L1' }]
      })
    ).toBe(true);
    emit('destroyed');
    expect(activeNoteRefsForCard(activeRegistry, 'card-c')).toHaveLength(0);
    expect(destroyedCalled).toBe(1);
  });
});

describe('Astra R9 double-remount pending-draft takeover, conflict retention & stale-banner discard', () => {
  it('Astra R9 blocker subcase A: remounting back to Workbench while seq=12 is pending and seq=13 (Y) is queued preserves Y live refs and completes cleanly', async () => {
    const { storeA, storeB } = openStorePair('r9-double-remount-ok');
    const courseUrl = 'https://example.test/astra-r9/double-remount-ok';
    const lessonKey = canonicalizeLessonUrl(courseUrl);
    const cardY = '20261225-235501-r9y1';
    storeA.saveCard({
      id: cardY,
      day: '2026-12-25',
      created: '2026-12-25T15:55:01.000Z',
      course: 'Astra R9',
      courseUrl,
      anchorSeconds: 20,
      width: 1,
      height: 1,
      png: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64'
      ),
      note: 'Card Y'
    });

    const sessionStore = createMemoryStorage();
    const localStore = createMemoryStorage();
    const allocator = new ClientSaveSeqAllocator({
      sessionStorage: sessionStore,
      recoveryStorage: localStore
    });
    const queue = new LessonNoteSaveQueue();
    const activeRegistry: ActiveNoteRefRegistry = new Map();
    const fence = new LessonNoteRefFence(activeRegistry);
    const mainWinId = 201;

    // Workbench reaches seq=10 (without Y).
    const wbEpoch = queue.createEpoch(lessonKey, 0);
    for (let i = 0; i < 10; i += 1) {
      const s = allocator.next();
      expect(
        applyLessonNoteSyncRefs(fence, mainWinId, { lessonKey, clientSaveSeq: s, refs: [] })
      ).toBe(true);
      const res = await queue.enqueue({
        epoch: wbEpoch,
        clientSaveSeq: s,
        courseUrl,
        courseTitle: 'Astra R9',
        markdown: `wb ${i + 1}`,
        save: async (input) => {
          registerLessonNoteSaveRefs(fence, mainWinId, input);
          return handleLessonNoteSaveRequest(storeA, input);
        }
      });
      expect(res.ok).toBe(true);
    }

    // Focus mounts (seq=11), writes seq=12 (non-Y, DB write done but IPC reply held), then inserts Y (seq=13).
    const loadedRev = storeA.getLessonNote(courseUrl)?.revision ?? 0;
    const focusEpoch = queue.createEpoch(lessonKey, loadedRev);
    expect(allocator.next()).toBe(11);
    const seq12 = allocator.next();
    expect(seq12).toBe(12);
    const held12 = deferred<LessonNoteActionResult>();
    const save12Promise = queue.enqueue({
      epoch: focusEpoch,
      clientSaveSeq: seq12,
      courseUrl,
      courseTitle: 'Astra R9',
      markdown: 'focus without Y',
      save: async (input) => {
        // Simulate DB write completed while IPC response is still suspended.
        const dbRes = handleLessonNoteSaveRequest(storeA, input);
        void held12.promise;
        await held12.promise;
        return dbRes;
      }
    });

    const seq13 = allocator.next();
    expect(seq13).toBe(13);
    const mdWithY = `focus with ![Y](studydesk-card:${cardY})`;
    expect(
      applyLessonNoteSyncRefs(fence, mainWinId, {
        lessonKey,
        clientSaveSeq: seq13,
        refs: [{ cardId: cardY, lessonLabel: 'Astra R9' }]
      })
    ).toBe(true);
    const save13Promise = queue.enqueue({
      epoch: focusEpoch,
      clientSaveSeq: seq13,
      courseUrl,
      courseTitle: 'Astra R9',
      markdown: mdWithY,
      save: async (input) => {
        registerLessonNoteSaveRefs(fence, mainWinId, input);
        return handleLessonNoteSaveRequest(storeA, input);
      }
    });

    // While seq=12 is STILL held, Focus unmounts (flushNow dedups seq=13) and Workbench remounts!
    const unmountDedup = queue.enqueue({
      epoch: focusEpoch,
      clientSaveSeq: seq13,
      courseUrl,
      courseTitle: 'Astra R9',
      markdown: mdWithY,
      save: async () => {
        throw new Error('must dedup existing seq=13 promise');
      }
    });
    expect(unmountDedup).toBe(save13Promise);

    // Remounted Workbench sees the window-level pending draft (seq=13 with Y) and does NOT issue seq=14 empty refs!
    const adopted = queue.getPendingDraft(lessonKey);
    expect(adopted).not.toBeNull();
    expect(adopted?.clientSaveSeq).toBe(13);
    expect(adopted?.markdown).toBe(mdWithY);
    expect(allocator.current()).toBe(13);

    // Window 2 attempts to delete cardY BEFORE seq=12 resolves: MUST be blocked with requiresConfirm!
    const liveRefsWhileHeld = activeNoteRefsForCard(activeRegistry, cardY);
    expect(liveRefsWhileHeld).toHaveLength(1);
    const delPlan = planCardDelete({
      references: mergeCardReferences(cardY, storeB.findCardReferences(cardY), liveRefsWhileHeld),
      options: normalizeCardDeleteRequest({ cardId: cardY }).options,
      archiveAvailable: true
    });
    expect(delPlan).toEqual({ action: 'confirm', referencedByNotes: ['Astra R9'] });

    // Now release seq=12 -> seq=13 runs -> waitForLessonIdle finishes -> DB, editor, and refs all hold Y.
    held12.resolve({ ok: true });
    await queue.waitForLessonIdle(lessonKey);
    const [o12, o13] = await Promise.all([save12Promise, save13Promise]);
    expect(o12.ok).toBe(true);
    expect(o13.ok).toBe(true);
    expect(queue.getPendingDraft(lessonKey)).toBeNull();

    const finalRecord = storeB.getLessonNote(courseUrl);
    expect(finalRecord?.markdown).toBe(mdWithY);
    expect(storeB.findCardReferences(cardY)).toHaveLength(1);
    const reconcileSeq = allocator.next();
    expect(reconcileSeq).toBe(14);
    expect(
      applyLessonNoteSyncRefs(fence, mainWinId, {
        lessonKey,
        clientSaveSeq: reconcileSeq,
        refs: [{ cardId: cardY, lessonLabel: 'Astra R9' }]
      })
    ).toBe(true);
    expect(activeNoteRefsForCard(activeRegistry, cardY)).toHaveLength(1);
  });

  it('Astra R9 blocker subcase B: when seq=12 conflicts so seq=13 (Y) is skipped, remounted panel surfaces conflict and keeps Y protected', async () => {
    const { storeA, storeB } = openStorePair('r9-double-remount-conflict');
    const courseUrl = 'https://example.test/astra-r9/double-remount-conflict';
    const lessonKey = canonicalizeLessonUrl(courseUrl);
    const cardY = '20261225-235502-r9y2';
    storeA.saveCard({
      id: cardY,
      day: '2026-12-25',
      created: '2026-12-25T15:55:02.000Z',
      course: 'Astra R9',
      courseUrl,
      anchorSeconds: 25,
      width: 1,
      height: 1,
      png: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64'
      ),
      note: 'Card Y'
    });

    // Seed revision 1.
    const seed = handleLessonNoteSaveRequest(storeA, {
      courseUrl,
      courseTitle: 'Astra R9',
      markdown: 'initial r1',
      expectedRevision: 0,
      clientSaveSeq: 1
    });
    expect(seed.ok).toBe(true);
    expect(seed.note?.revision).toBe(1);

    // Window 2 writes revision 2 concurrently.
    const win2 = handleLessonNoteSaveRequest(storeB, {
      courseUrl,
      courseTitle: 'Astra R9',
      markdown: 'window 2 r2',
      expectedRevision: 1,
      clientSaveSeq: 1
    });
    expect(win2.ok).toBe(true);
    expect(win2.note?.revision).toBe(2);

    const queue = new LessonNoteSaveQueue();
    const activeRegistry: ActiveNoteRefRegistry = new Map();
    const fence = new LessonNoteRefFence(activeRegistry);
    const mainWinId = 202;

    // Focus panel (based on stale r1) queues delayed seq=12 and seq=13 (with Y).
    const focusEpoch = queue.createEpoch(lessonKey, 1);
    const held12 = deferred<LessonNoteActionResult>();
    const save12 = queue.enqueue({
      epoch: focusEpoch,
      clientSaveSeq: 12,
      courseUrl,
      courseTitle: 'Astra R9',
      markdown: 'stale non-Y edit',
      save: async () => held12.promise
    });

    const mdWithY = `stale draft with ![Y](studydesk-card:${cardY})`;
    expect(
      applyLessonNoteSyncRefs(fence, mainWinId, {
        lessonKey,
        clientSaveSeq: 13,
        refs: [{ cardId: cardY, lessonLabel: 'Astra R9' }]
      })
    ).toBe(true);
    const save13 = queue.enqueue({
      epoch: focusEpoch,
      clientSaveSeq: 13,
      courseUrl,
      courseTitle: 'Astra R9',
      markdown: mdWithY,
      save: async (input) => handleLessonNoteSaveRequest(storeA, input)
    });

    // Remount back to Workbench while 12 is pending -> adopts pending draft 13 (with Y).
    const adopted = queue.getPendingDraft(lessonKey);
    expect(adopted?.clientSaveSeq).toBe(13);
    expect(adopted?.markdown).toBe(mdWithY);

    // Release 12 with real SQLite conflict against Window 2's r2 -> aborts epoch & skips 13!
    const conflictRes = handleLessonNoteSaveRequest(storeA, {
      courseUrl,
      courseTitle: 'Astra R9',
      markdown: 'stale non-Y edit',
      expectedRevision: 1,
      clientSaveSeq: 12
    });
    expect(conflictRes.ok).toBe(false);
    expect(conflictRes.conflict).toBe(true);
    held12.resolve(conflictRes);

    await queue.waitForLessonIdle(lessonKey);
    const [o12, o13] = await Promise.all([save12, save13]);
    expect(o12.ok).toBe(false);
    expect(o13.sent).toBe(false);
    expect(o13.skipped).toBe(true);
    expect(focusEpoch.aborted).toBe(true);

    // Remounted panel retrieves epoch conflict info, keeps Y in editor & keeps Y protected in fence!
    const conflictInfo = queue.getEpochConflict(focusEpoch.epochId);
    expect(conflictInfo?.serverNote.revision).toBe(2);
    expect(conflictInfo?.serverNote.markdown).toBe('window 2 r2');
    expect(storeB.getLessonNote(courseUrl)?.markdown).toBe('window 2 r2');
    expect(activeNoteRefsForCard(activeRegistry, cardY)).toHaveLength(1);
    expect(
      planCardDelete({
        references: mergeCardReferences(
          cardY,
          storeB.findCardReferences(cardY),
          activeNoteRefsForCard(activeRegistry, cardY)
        ),
        options: normalizeCardDeleteRequest({ cardId: cardY }).options,
        archiveAvailable: true
      })
    ).toEqual({ action: 'confirm', referencedByNotes: ['Astra R9'] });
  });

  it('Astra R9 recovery discard: clicking a stale seq=10 banner discard after editing seq=12 never erases seq=12', () => {
    const localStore = createMemoryStorage();
    const lessonKey = canonicalizeLessonUrl('https://example.test/astra-r9/stale-discard');
    writeDraftRecovery(
      {
        lessonKey,
        courseUrl: lessonKey,
        courseTitle: 'Astra R9',
        markdown: 'unpersisted backup seq=10',
        revision: 1,
        seq: 10,
        savedAt: '2026-12-25T15:55:00.000Z'
      },
      { storage: localStore, scope: 'win_main' }
    );
    const shownBanner = readDraftRecovery(lessonKey, { storage: localStore, scope: 'win_main' });
    expect(shownBanner?.seq).toBe(10);

    // User edits a newer draft seq=12 before the 650ms debounce fires, overwriting the same key.
    writeDraftRecovery(
      {
        lessonKey,
        courseUrl: lessonKey,
        courseTitle: 'Astra R9',
        markdown: 'newer unsaved draft seq=12',
        revision: 1,
        seq: 12,
        savedAt: '2026-12-25T15:55:01.000Z'
      },
      { storage: localStore, scope: 'win_main' }
    );

    // Even if the stale seq=10 discard handler fires, seq-gated cleanup refuses to delete seq=12!
    const cleared = clearDraftRecovery(
      shownBanner!.lessonKey,
      shownBanner!.storageKey,
      shownBanner!.seq,
      { storage: localStore, scope: 'win_main' }
    );
    expect(cleared).toBe(false);
    const preserved = readDraftRecovery(lessonKey, { storage: localStore, scope: 'win_main' });
    expect(preserved?.seq).toBe(12);
    expect(preserved?.markdown).toBe('newer unsaved draft seq=12');
  });

  it('Astra R10 reload recovery protection across A -> B -> empty -> return A -> explicit discard & bounded caches', async () => {
    const { storeA, storeB } = openStorePair('r10-reload-switch-recovery');
    const urlA = 'https://example.test/astra-r10/lesson-a';
    const keyA = canonicalizeLessonUrl(urlA);
    const cardY = '20261226-000301-r10y';
    storeA.saveCard({
      id: cardY,
      day: '2026-12-26',
      created: '2026-12-25T16:03:01.000Z',
      course: 'Lesson A',
      courseUrl: urlA,
      anchorSeconds: 30,
      width: 1,
      height: 1,
      png: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64'
      ),
      note: 'Card Y'
    });
    // DB for A has only text without Y; localStorage recovery draft 13 holds Y.
    handleLessonNoteSaveRequest(storeA, {
      courseUrl: urlA,
      courseTitle: 'Lesson A',
      markdown: '# Lesson A persisted without Y',
      expectedRevision: 0,
      clientSaveSeq: 1
    });

    const localStore = createMemoryStorage();
    const sessionStore = createMemoryStorage();
    const allocator = new ClientSaveSeqAllocator({
      sessionStorage: sessionStore,
      recoveryStorage: localStore
    });
    const recoveryMd = `# Lesson A unpersisted\n\n![Y](studydesk-card:${cardY})`;
    writeDraftRecovery(
      {
        lessonKey: keyA,
        courseUrl: urlA,
        courseTitle: 'Lesson A',
        markdown: recoveryMd,
        revision: 1,
        seq: 13,
        savedAt: '2026-12-25T16:03:02.000Z'
      },
      { storage: localStore, scope: 'win_main' }
    );

    const activeRegistry: ActiveNoteRefRegistry = new Map();
    const fence = new LessonNoteRefFence(activeRegistry);
    const win1 = 301;

    // 1. Reload A: DB has no Y, recovery banner shows seq=13 -> merged refs protect Y.
    const loadSeq = allocator.next();
    expect(loadSeq).toBe(14);
    const recoveredA = readDraftRecovery(keyA, { storage: localStore, scope: 'win_main' });
    expect(recoveredA?.seq).toBe(13);
    const dbTextA = storeA.getLessonNote(urlA)?.markdown ?? '';
    expect(
      applyLessonNoteSyncRefs(fence, win1, {
        lessonKey: keyA,
        clientSaveSeq: loadSeq,
        refs: [{ cardId: cardY, lessonLabel: 'Lesson A' }]
      })
    ).toBe(true);
    expect(dbTextA).not.toContain(cardY);

    // 2. Without editing/restoring/discarding, switch clean from A -> B: preserved recovery keeps Y alive!
    const leaveToBSeq = allocator.next();
    expect(leaveToBSeq).toBe(15);
    const preservedOnB = preservedRecoveryMarkdownForLesson(keyA, {
      storage: localStore,
      scope: 'win_main'
    });
    expect(preservedOnB).toContain(cardY);
    expect(
      applyLessonNoteSyncRefs(fence, win1, {
        lessonKey: keyA,
        clientSaveSeq: leaveToBSeq,
        refs: [{ cardId: cardY, lessonLabel: 'Lesson A' }]
      })
    ).toBe(true);

    // Window 2 attempts to delete Y while Window 1 is on Lesson B: MUST still require confirmation!
    expect(
      planCardDelete({
        references: mergeCardReferences(
          cardY,
          storeB.findCardReferences(cardY),
          activeNoteRefsForCard(activeRegistry, cardY)
        ),
        options: normalizeCardDeleteRequest({ cardId: cardY }).options,
        archiveAvailable: true
      })
    ).toEqual({ action: 'confirm', referencedByNotes: ['Lesson A'] });

    // 3. Switch clean from A -> empty course: preserved recovery still keeps Y alive!
    const leaveToEmptySeq = allocator.next();
    expect(leaveToEmptySeq).toBe(16);
    expect(
      preservedRecoveryMarkdownForLesson(keyA, { storage: localStore, scope: 'win_main' })
    ).toContain(cardY);

    // 4. Return to A and explicitly discard backup (seq-gated): now Y protection is lifted!
    expect(
      clearDraftRecovery(keyA, recoveredA?.storageKey, recoveredA?.seq, {
        storage: localStore,
        scope: 'win_main'
      })
    ).toBe(true);
    expect(
      preservedRecoveryMarkdownForLesson(keyA, { storage: localStore, scope: 'win_main' })
    ).toBe('');
    const discardSyncSeq = allocator.next();
    expect(discardSyncSeq).toBe(17);
    expect(
      applyLessonNoteSyncRefs(fence, win1, {
        lessonKey: keyA,
        clientSaveSeq: discardSyncSeq,
        refs: []
      })
    ).toBe(true);
    expect(
      planCardDelete({
        references: mergeCardReferences(
          cardY,
          storeB.findCardReferences(cardY),
          activeNoteRefsForCard(activeRegistry, cardY)
        ),
        options: normalizeCardDeleteRequest({ cardId: cardY }).options,
        archiveAvailable: true
      })
    ).toEqual({ action: 'delete' });

    // Bounded settled dedupe cache size check.
    const queue = new LessonNoteSaveQueue();
    const lessonKey = canonicalizeLessonUrl('https://example.test/astra-r9/prune');
    const epoch = queue.createEpoch(lessonKey, 0);
    for (let i = 1; i <= 180; i += 1) {
      const outcome = await queue.enqueue({
        epoch,
        clientSaveSeq: i,
        courseUrl: lessonKey,
        courseTitle: 'Astra R9',
        markdown: `edit ${i}`,
        save: async () => ({
          ok: true,
          note: {
            lessonKey,
            courseUrl: lessonKey,
            courseTitle: 'Astra R9',
            day: '2026-12-25',
            markdown: `edit ${i}`,
            revision: i,
            updatedAt: '2026-12-25T15:55:00.000Z',
            vaultRelPath: null
          }
        })
      });
      expect(outcome.ok).toBe(true);
    }
    expect(queue.getDedupedCacheSizeForTest()).toBeLessThanOrEqual(128);
  });
});
