import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DistillTask } from '../../src/shared/tasks';
import type { FlashcardRecord, FlashcardsSummary, SyncVaultResult } from '../../src/shared/flashcards';
import {
  extractDistillSeriesTag,
  groupDistillQueueTasks
} from '../../src/shared/distillQueueGrouping';
import {
  clearThumbnailMemoryCache,
  getOrCreateThumbnail,
  pruneThumbnailDiskCache
} from '../../src/entities/store/thumbCache';
import { FlashcardsService } from '../../src/plugins/flashcards/service';
import {
  applyFlashcardQueueLoadResult,
  canRateLoadedFlashcard,
  FlashcardsReviewDrawer,
  isFlashcardInSelectedDeck,
  planFlashcardPendingSync,
  runFlashcardSyncStep
} from '../../src/renderer/src/ui/FlashcardsReviewDrawer';
import { VaultSaveQueue } from '../../src/renderer/src/modules/vault/vaultSaveQueue';
import {
  consumeVaultFlashcardChanges,
  consumeVaultFlashcardFullSync,
  createVaultFlashcardSyncState,
  createVaultTabsState,
  listVaultFlashcardChanges,
  markVaultFlashcardFullSyncNeeded,
  recordVaultFlashcardChange,
  vaultTabsReducer
} from '../../src/renderer/src/modules/vault/vaultTabsState';

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  clearThumbnailMemoryCache();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeCard(overrides: Partial<FlashcardRecord> = {}): FlashcardRecord {
  return {
    id: 'card-a',
    deck: 'A',
    kind: 'basic',
    front: 'front A',
    back: 'back A',
    sourceRelPath: 'notes/A/one.md',
    sourceLine: 1,
    anchorSeconds: null,
    contentHash: 'hash-a',
    state: 'new',
    stability: 0,
    difficulty: 0,
    elapsedDays: 0,
    scheduledDays: 0,
    reps: 0,
    lapses: 0,
    dueAt: '2026-12-30T00:00:00.000Z',
    lastReviewedAt: null,
    archived: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides
  };
}

function makeSummary(overrides: Partial<FlashcardsSummary> = {}): FlashcardsSummary {
  return {
    total: 2,
    dueToday: 2,
    newCards: 2,
    mastered: 0,
    learning: 0,
    review: 0,
    relearning: 0,
    archived: 0,
    decks: [
      { deck: 'A', total: 1, due: 1, newCount: 1, mastered: 0, learning: 0, review: 0, relearning: 0 },
      { deck: 'B', total: 1, due: 1, newCount: 1, mastered: 0, learning: 0, review: 0, relearning: 0 }
    ],
    ...overrides
  };
}

function makeTask(id: string, title: string, overrides: Partial<DistillTask> = {}): DistillTask {
  return {
    id,
    packId: null,
    kind: 'web_distill',
    status: 'ready_for_agent',
    title,
    subject: '综合',
    course: '',
    lesson: '',
    sourceUrl: `https://example.test/${id}`,
    localPath: null,
    day: '2026-12-30',
    progress: 100,
    progressLabel: '',
    frameCount: 1,
    segmentCount: 0,
    durationSeconds: null,
    coverageNote: '',
    pendingAudioChunks: 0,
    failedAudioChunks: 0,
    projectId: null,
    archivedAt: null,
    error: null,
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    ...overrides
  };
}

function makePng(width: number, height: number, seed: number): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      png.data[i] = (x * 7 + seed * 19) % 255;
      png.data[i + 1] = (y * 11 + seed * 29) % 255;
      png.data[i + 2] = ((x + y) * 5 + seed * 37) % 255;
      png.data[i + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

function sha256Name(seed: string): string {
  return `${crypto.createHash('sha256').update(seed).digest('hex')}.jpg`;
}

describe('R3 #6 P1 — flashcard deck switch failure consistency', () => {
  it('clears the previous deck queue on listDue/summary failure, blocks rating A, and recovers on retry', () => {
    const cardA = makeCard({ id: 'a-1', deck: 'A' });
    const cardB = makeCard({ id: 'b-1', deck: 'B', front: 'front B', back: 'back B' });
    const rated = new Set<string>();

    // Initial load of deck A succeeds atomically.
    const loadedA = applyFlashcardQueueLoadResult({
      deck: 'A',
      result: { ok: true, summary: makeSummary(), dueCards: [cardA] },
      ratedCardIds: rated
    });
    expect(loadedA.queueState).toEqual({ loadedDeck: 'A', cards: [cardA] });
    expect(loadedA.loadError).toBeNull();
    expect(
      canRateLoadedFlashcard({
        card: cardA,
        loadedDeck: loadedA.queueState.loadedDeck,
        selectedDeck: 'A',
        loadError: null,
        idle: true
      })
    ).toBe(true);

    // Immediately while switching selector from A -> B (before B resolves), A cannot be rated.
    expect(
      canRateLoadedFlashcard({
        card: cardA,
        loadedDeck: loadedA.queueState.loadedDeck,
        selectedDeck: 'B',
        loadError: null,
        idle: true
      })
    ).toBe(false);

    // Deck B listDue/summary fails: previous A queue is cleared and retry metadata is recorded.
    const failedB = applyFlashcardQueueLoadResult({
      deck: 'B',
      result: {
        ok: false,
        message: '闪卡同步失败：listDue failed',
        runSync: false,
        forceFullScan: false
      },
      ratedCardIds: rated
    });
    expect(failedB.queueState).toEqual({ loadedDeck: null, cards: [] });
    expect(failedB.loadError).toEqual({
      deck: 'B',
      message: '闪卡同步失败：listDue failed',
      runSync: false,
      forceFullScan: false
    });
    expect(
      canRateLoadedFlashcard({
        card: cardA,
        loadedDeck: failedB.queueState.loadedDeck,
        selectedDeck: 'B',
        loadError: failedB.loadError?.message ?? null,
        idle: true
      })
    ).toBe(false);

    // Even if a buggy response for B includes card A, deck membership validation rejects it.
    const pollutedB = applyFlashcardQueueLoadResult({
      deck: 'B',
      result: { ok: true, summary: makeSummary(), dueCards: [cardA, cardB] },
      ratedCardIds: rated
    });
    expect(pollutedB.queueState).toEqual({ loadedDeck: 'B', cards: [cardB] });
    expect(isFlashcardInSelectedDeck(cardA, 'B')).toBe(false);
    expect(isFlashcardInSelectedDeck(makeCard({ deck: '数学/线性代数' }), '数学')).toBe(true);
    expect(
      canRateLoadedFlashcard({
        card: cardA,
        loadedDeck: 'B',
        selectedDeck: 'B',
        loadError: null,
        idle: true
      })
    ).toBe(false);
    expect(
      canRateLoadedFlashcard({
        card: cardB,
        loadedDeck: pollutedB.queueState.loadedDeck,
        selectedDeck: 'B',
        loadError: null,
        idle: true
      })
    ).toBe(true);
  });

  it('wires atomic queue guard, error retry button, and stale-error check in FlashcardsReviewDrawer', () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, '../../src/renderer/src/ui/FlashcardsReviewDrawer.tsx'),
      'utf8'
    );
    expect(source).toContain('canRateLoadedFlashcard');
    expect(source).toContain('applyFlashcardQueueLoadResult');
    expect(source).toContain('data-testid="flashcards-load-error"');
    expect(source).toContain('data-testid="flashcards-retry"');
    expect(source).toMatch(/catch\s*\(error\)\s*\{\s*if\s*\(!isCurrentFlashcardRequest/);

    const html = renderToStaticMarkup(
      createElement(FlashcardsReviewDrawer, {
        open: true,
        onClose: () => undefined
      })
    );
    expect(html).toContain('data-testid="flashcards-review-drawer"');
  });
});

describe('R3 #11 P2 — incremental flashcard sync survives flushAll clearing dirty', () => {
  it('runs single-file incremental sync after auto-save and syncs repeat edits to the same file', async () => {
    const root = makeTempDir('studydesk-r3-flashcard-sync-');
    const vaultDir = path.join(root, 'vault');
    const dbPath = path.join(root, 'userdata', 'studydesk.db');
    fs.mkdirSync(path.join(vaultDir, 'notes'), { recursive: true });
    for (let i = 1; i <= 25; i += 1) {
      const name = `note-${String(i).padStart(2, '0')}.md`;
      fs.writeFileSync(path.join(vaultDir, 'notes', name), `问题${i} :: 答案${i}\n`, 'utf8');
    }

    const service = new FlashcardsService({ dbPath, userDataDir: path.join(root, 'userdata') });
    try {
      const syncCalls: Array<{ file?: string } | undefined> = [];
      const syncApi = async (args?: { file?: string }): Promise<SyncVaultResult> => {
        syncCalls.push(args);
        return service.syncFromVault(vaultDir, args);
      };

      // Simulate initial full index.
      const firstResult = await syncApi();
      expect(firstResult.scannedFiles).toBe(25);
      expect(firstResult.totalActive).toBe(25);
      syncCalls.length = 0;

      // Wire vaultTabsState + VaultSaveQueue + persisted change tracker.
      let tabsState = vaultTabsReducer(createVaultTabsState(), {
        type: 'openTab',
        relPath: 'notes/note-01.md',
        body: '问题1 :: 答案1\n',
        sha256: 'sha-1'
      });
      const tabId = tabsState.activeTabId!;
      let syncState = createVaultFlashcardSyncState();
      const queue = new VaultSaveQueue({
        debounceMs: 1000,
        save: async (req) => {
          fs.writeFileSync(path.join(vaultDir, req.relPath), req.body, 'utf8');
          return {
            ok: true,
            relPath: req.relPath,
            sha256: crypto.createHash('sha256').update(req.body).digest('hex'),
            mtimeMs: Date.now(),
            unchanged: false
          };
        },
        onSaved: (commit, result) => {
          if (!result.unchanged) {
            syncState = recordVaultFlashcardChange(syncState, commit.relPath);
          }
          tabsState = vaultTabsReducer(tabsState, {
            type: 'markTabSaved',
            tabId: commit.tabId,
            sha256: result.sha256,
            mtimeMs: result.mtimeMs,
            savedBody: commit.body
          });
        }
      });
      queue.register({
        vaultId: 'vault',
        tabId,
        relPath: 'notes/note-01.md',
        body: '问题1 :: 答案1\n',
        sha256: 'sha-1'
      });

      // First edit + flushAll clears tab.dirty, yet revision 1 stays pending.
      const bodyV2 = '问题1 :: 答案1\n新问题A :: 新答案A\n';
      tabsState = vaultTabsReducer(tabsState, { type: 'updateTabDraft', tabId, body: bodyV2 });
      queue.update(tabId, bodyV2);
      expect(await queue.flushAll()).toBe(true);
      expect(tabsState.tabs[0]?.dirty).toBe(false);
      expect(listVaultFlashcardChanges(syncState)).toEqual([
        { path: 'notes/note-01.md', revision: 1 }
      ]);

      const syncedFiles = new Set<string>();
      const syncedRevisions = new Map<string, number>();

      // Open drawer #1: only note-01.md is synced incrementally (no full 25-file scan).
      const step1 = await runFlashcardSyncStep({
        sync: syncApi,
        pendingSnapshot: {
          changes: listVaultFlashcardChanges(syncState),
          needsFullSync: syncState.needsFullSync,
          externalEpoch: syncState.externalEpoch
        },
        syncedFiles,
        syncedRevisions,
        onConsumePendingChanges: (synced) => {
          syncState = consumeVaultFlashcardChanges(syncState, synced);
        },
        onConsumeFullSync: (snapshot) => {
          syncState = consumeVaultFlashcardFullSync(syncState, snapshot);
        }
      });
      expect(step1.fullScan).toBe(false);
      expect(syncCalls).toEqual([{ file: 'notes/note-01.md' }]);
      expect(listVaultFlashcardChanges(syncState)).toEqual([]);
      expect(service.listCards().some((c) => c.front === '新问题A')).toBe(true);

      // Second edit to the same file + flushAll -> revision 2 triggers incremental sync again.
      syncCalls.length = 0;
      const bodyV3 = `${bodyV2}新问题B :: 新答案B\n`;
      tabsState = vaultTabsReducer(tabsState, { type: 'updateTabDraft', tabId, body: bodyV3 });
      queue.update(tabId, bodyV3);
      expect(await queue.flushAll()).toBe(true);
      expect(tabsState.tabs[0]?.dirty).toBe(false);
      expect(listVaultFlashcardChanges(syncState)).toEqual([
        { path: 'notes/note-01.md', revision: 2 }
      ]);

      const step2 = await runFlashcardSyncStep({
        sync: syncApi,
        pendingSnapshot: {
          changes: listVaultFlashcardChanges(syncState),
          needsFullSync: syncState.needsFullSync,
          externalEpoch: syncState.externalEpoch
        },
        syncedFiles,
        syncedRevisions,
        onConsumePendingChanges: (synced) => {
          syncState = consumeVaultFlashcardChanges(syncState, synced);
        },
        onConsumeFullSync: (snapshot) => {
          syncState = consumeVaultFlashcardFullSync(syncState, snapshot);
        }
      });
      expect(step2.fullScan).toBe(false);
      expect(syncCalls).toEqual([{ file: 'notes/note-01.md' }]);
      expect(listVaultFlashcardChanges(syncState)).toEqual([]);
      expect(service.listCards().some((c) => c.front === '新问题B')).toBe(true);
    } finally {
      service.close();
    }
  });

  it('retains failed revisions, preserves concurrent newer revisions, and falls back to full sync on external changes', async () => {
    let syncState = createVaultFlashcardSyncState();
    syncState = recordVaultFlashcardChange(syncState, 'notes/a.md');
    const rev1 = listVaultFlashcardChanges(syncState);
    expect(rev1).toEqual([{ path: 'notes/a.md', revision: 1 }]);

    const syncedFiles = new Set<string>();
    const syncedRevisions = new Map<string, number>();

    // Failure keeps revision 1 pending and does not mark it synced.
    await runFlashcardSyncStep({
      sync: async () => {
        throw new Error('temporary I/O error');
      },
      pendingSnapshot: {
        changes: rev1,
        needsFullSync: false,
        externalEpoch: syncState.externalEpoch
      },
      syncedFiles,
      syncedRevisions,
      onConsumePendingChanges: (synced) => {
        syncState = consumeVaultFlashcardChanges(syncState, synced);
      }
    });
    expect(listVaultFlashcardChanges(syncState)).toEqual([{ path: 'notes/a.md', revision: 1 }]);
    expect(syncedRevisions.size).toBe(0);

    // Concurrent edit bumps notes/a.md to revision 2 while revision 1 sync completes.
    const calls: Array<{ file?: string } | undefined> = [];
    await runFlashcardSyncStep({
      sync: async (args) => {
        calls.push(args);
        syncState = recordVaultFlashcardChange(syncState, 'notes/a.md');
        return { scannedFiles: 1, added: 0, updated: 0, archived: 0, totalActive: 1 };
      },
      pendingSnapshot: {
        changes: rev1,
        needsFullSync: false,
        externalEpoch: syncState.externalEpoch
      },
      syncedFiles,
      syncedRevisions,
      onConsumePendingChanges: (synced) => {
        syncState = consumeVaultFlashcardChanges(syncState, synced);
      }
    });
    expect(calls).toEqual([{ file: 'notes/a.md' }]);
    // Revision 2 MUST survive consuming revision 1.
    expect(listVaultFlashcardChanges(syncState)).toEqual([{ path: 'notes/a.md', revision: 2 }]);
    expect(
      planFlashcardPendingSync({
        changes: listVaultFlashcardChanges(syncState),
        syncedRevisions
      })
    ).toEqual({ changesToSync: [{ path: 'notes/a.md', revision: 2 }], fullScan: false });

    // External change triggers full scan and preserves newer external epoch arriving mid-flight.
    syncState = markVaultFlashcardFullSyncNeeded(syncState);
    const fullSnapshot = {
      changes: listVaultFlashcardChanges(syncState),
      needsFullSync: syncState.needsFullSync,
      externalEpoch: syncState.externalEpoch
    };
    const fullCalls: Array<{ file?: string } | undefined> = [];
    const fullStep = await runFlashcardSyncStep({
      sync: async (args) => {
        fullCalls.push(args);
        syncState = markVaultFlashcardFullSyncNeeded(syncState);
        return { scannedFiles: 10, added: 0, updated: 0, archived: 0, totalActive: 10 };
      },
      pendingSnapshot: fullSnapshot,
      syncedFiles,
      syncedRevisions,
      onConsumeFullSync: (snapshot) => {
        syncState = consumeVaultFlashcardFullSync(syncState, snapshot);
      }
    });
    expect(fullStep.fullScan).toBe(true);
    expect(fullCalls).toEqual([undefined]);
    expect(syncState.needsFullSync).toBe(true);
    expect(syncedRevisions.size).toBe(0);
    expect(listVaultFlashcardChanges(syncState)).toEqual([]);

    // Next full sync with no concurrent external change clears needsFullSync cleanly.
    const cleanEpochSnapshot = {
      changes: listVaultFlashcardChanges(syncState),
      needsFullSync: syncState.needsFullSync,
      externalEpoch: syncState.externalEpoch
    };
    await runFlashcardSyncStep({
      sync: async () => ({ scannedFiles: 10, added: 0, updated: 0, archived: 0, totalActive: 10 }),
      pendingSnapshot: cleanEpochSnapshot,
      syncedFiles,
      syncedRevisions,
      onConsumeFullSync: (snapshot) => {
        syncState = consumeVaultFlashcardFullSync(syncState, snapshot);
      }
    });
    expect(syncState.needsFullSync).toBe(false);
  });

  it('wires pendingSync consumption in VaultNotesModule and local save echo filtering in useVaultWorkspaceHost', () => {
    const hostSource = fs.readFileSync(
      path.resolve(__dirname, '../../src/renderer/src/modules/vault/useVaultWorkspaceHost.ts'),
      'utf8'
    );
    const vaultSource = fs.readFileSync(
      path.resolve(__dirname, '../../src/renderer/src/modules/VaultNotesModule.tsx'),
      'utf8'
    );
    expect(hostSource).toContain('recentWriteOpIdsRef');
    expect(hostSource).toContain('isLocalSaveEcho');
    expect(hostSource).toContain('getPendingFlashcardSync');
    expect(hostSource).toContain('consumeFlashcardChanges');
    expect(hostSource).toContain('consumeFlashcardFullSync');
    expect(vaultSource).toContain('pendingSync: host.getPendingFlashcardSync');
    expect(vaultSource).toContain('onConsumePendingChanges: host.consumeFlashcardChanges');
    expect(vaultSource).toContain('onConsumeFullSync: host.consumeFlashcardFullSync');
  });
});

describe('R3 #12 P2 — trailing series tag priority for multi-tag distill titles', () => {
  it('splits 【直播精华】01【数学】 and 【直播精华】02【物理】 into distinct series groups', () => {
    expect(extractDistillSeriesTag('【直播精华】01【数学】')).toEqual({
      key: '数学',
      label: '【数学】'
    });
    expect(extractDistillSeriesTag('【直播精华】02【物理】')).toEqual({
      key: '物理',
      label: '【物理】'
    });
    expect(extractDistillSeriesTag('【直播精华】03【数学】！ ')).toEqual({
      key: '数学',
      label: '【数学】'
    });
    // Blank trailing tag falls back to existing bracket rule.
    expect(extractDistillSeriesTag('【直播精华】04【   】')).toEqual({
      key: '直播精华',
      label: '【直播精华】'
    });
    // Existing prefix and single trailing tag regressions stay intact.
    expect(extractDistillSeriesTag('【动手学深度学习v2】第 1 讲')).toEqual({
      key: '动手学深度学习v2',
      label: '【动手学深度学习v2】'
    });
    expect(extractDistillSeriesTag('04 数据操作 + 数据预处理【动手学深度学习v2】')).toEqual({
      key: '动手学深度学习v2',
      label: '【动手学深度学习v2】'
    });

    const groups = groupDistillQueueTasks(
      [
        makeTask('m1', '【直播精华】01【数学】'),
        makeTask('m2', '【直播精华】03【数学】'),
        makeTask('p1', '【直播精华】02【物理】'),
        makeTask('p2', '【直播精华】04【物理】'),
        makeTask('proj', '【直播精华】05【数学】', { projectId: 'proj_custom' })
      ],
      { projects: [{ id: 'proj_custom', name: '专题复习' }] }
    );
    expect(groups.find((g) => g.key === 'series:直播精华')).toBeUndefined();
    expect(groups.find((g) => g.key === 'series:数学')?.tasks.map((t) => t.id).sort()).toEqual([
      'm1',
      'm2'
    ]);
    expect(groups.find((g) => g.key === 'series:物理')?.tasks.map((t) => t.id).sort()).toEqual([
      'p1',
      'p2'
    ]);
    expect(groups.find((g) => g.key === 'project:专题复习')?.tasks.map((t) => t.id)).toEqual([
      'proj'
    ]);
  });
});

describe('R3 #13 P2 — bounded disk eviction for hashed thumbnail cache', () => {
  it('evicts oldest hashed .jpg entries down to byte/count budget while keeping newest and .tmp files', async () => {
    const cacheDir = makeTempDir('studydesk-r3-thumb-prune-');
    const baseMs = Date.parse('2026-12-30T00:00:00.000Z');
    const names = [1, 2, 3, 4, 5].map((i) => sha256Name(`thumb-${i}`));
    names.forEach((name, idx) => {
      const filePath = path.join(cacheDir, name);
      fs.writeFileSync(filePath, Buffer.alloc(100, idx + 1));
      const ts = new Date(baseMs + idx * 10_000);
      fs.utimesSync(filePath, ts, ts);
    });
    const tmpName = `${names[0]}.1234.abcdef.tmp`;
    const tmpPath = path.join(cacheDir, tmpName);
    fs.writeFileSync(tmpPath, Buffer.alloc(200, 9));
    const customName = 'original.jpg';
    const customPath = path.join(cacheDir, customName);
    fs.writeFileSync(customPath, Buffer.alloc(200, 8));

    const result = await pruneThumbnailDiskCache(cacheDir, {
      maxBytes: 250,
      maxEntries: 10
    });
    expect(result).toEqual({
      scannedFiles: 5,
      deletedFiles: 3,
      deletedBytes: 300,
      remainingFiles: 2,
      remainingBytes: 200
    });
    expect(fs.existsSync(path.join(cacheDir, names[0]!))).toBe(false);
    expect(fs.existsSync(path.join(cacheDir, names[1]!))).toBe(false);
    expect(fs.existsSync(path.join(cacheDir, names[2]!))).toBe(false);
    expect(fs.existsSync(path.join(cacheDir, names[3]!))).toBe(true);
    expect(fs.existsSync(path.join(cacheDir, names[4]!))).toBe(true);
    expect(fs.existsSync(tmpPath)).toBe(true);
    expect(fs.existsSync(customPath)).toBe(true);

    // Enforcing entry cap independently also removes the oldest remaining hashed file.
    const countPrune = await pruneThumbnailDiskCache(cacheDir, {
      maxBytes: 10_000,
      maxEntries: 1
    });
    expect(countPrune.deletedFiles).toBe(1);
    expect(fs.existsSync(path.join(cacheDir, names[3]!))).toBe(false);
    expect(fs.existsSync(path.join(cacheDir, names[4]!))).toBe(true);
    expect(fs.existsSync(tmpPath)).toBe(true);
    expect(fs.existsSync(customPath)).toBe(true);
  });

  it('tolerates single-file unlink failures and triggers throttled pruning on getOrCreateThumbnail writes', async () => {
    const root = makeTempDir('studydesk-r3-thumb-write-');
    const cacheDir = path.join(root, 'cache', 'thumbs');
    fs.mkdirSync(cacheDir, { recursive: true });
    const baseMs = Date.parse('2026-12-30T01:00:00.000Z');
    const oldA = sha256Name('old-a');
    const oldB = sha256Name('old-b');
    const oldC = sha256Name('old-c');
    [oldA, oldB, oldC].forEach((name, idx) => {
      const filePath = path.join(cacheDir, name);
      fs.writeFileSync(filePath, Buffer.alloc(100, idx));
      const ts = new Date(baseMs + idx * 5_000);
      fs.utimesSync(filePath, ts, ts);
    });
    const realUnlink = fs.promises.unlink.bind(fs.promises);
    const unlinkSpy = vi.spyOn(fs.promises, 'unlink').mockImplementation(async (target) => {
      if (String(target).endsWith(oldA)) {
        throw new Error('EACCES: locked');
      }
      return realUnlink(target);
    });

    const partial = await pruneThumbnailDiskCache(cacheDir, { maxBytes: 10_000, maxEntries: 2 });
    expect(unlinkSpy).toHaveBeenCalled();
    expect(partial.deletedFiles).toBe(1);
    expect(fs.existsSync(path.join(cacheDir, oldA))).toBe(true);
    expect(fs.existsSync(path.join(cacheDir, oldB))).toBe(false);
    expect(fs.existsSync(path.join(cacheDir, oldC))).toBe(true);
    unlinkSpy.mockRestore();

    // Write-triggered pruning honors injected maxDiskEntries & pruneWriteCount while keeping newest and .tmp.
    const writeCacheDir = path.join(root, 'write-cache');
    fs.mkdirSync(writeCacheDir, { recursive: true });
    const keepTmp = path.join(writeCacheDir, `${sha256Name('inflight')}.999.tmp`);
    fs.writeFileSync(keepTmp, Buffer.from('partial'));
    const sources = [1, 2, 3].map((i) => {
      const src = path.join(root, `src-${i}.png`);
      fs.writeFileSync(src, makePng(64, 64, i));
      return src;
    });
    const results = [];
    for (const src of sources) {
      results.push(
        await getOrCreateThumbnail({
          absPath: src,
          width: 48,
          cacheDir: writeCacheDir,
          useMemoryCache: false,
          maxDiskEntries: 1,
          pruneWriteCount: 1,
          pruneIntervalMs: 60_000
        })
      );
    }
    expect(results.every((r) => r.ok)).toBe(true);
    const remainingFiles = fs.readdirSync(writeCacheDir).sort();
    const newest = results[2];
    expect(newest?.ok).toBe(true);
    if (!newest?.ok) return;
    expect(remainingFiles).toContain(path.basename(newest.path));
    expect(remainingFiles).toContain(path.basename(keepTmp));
    expect(remainingFiles.filter((name) => /^[0-9a-f]{64}\.jpg$/.test(name))).toHaveLength(1);
  });
});
