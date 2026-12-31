import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TaskStore } from '../../src/core/taskStore';
import { StudyDeskHomeService } from '../../src/entities/desk/service';
import {
  PrepareQueueScheduler,
  classifyDownloadFailure,
  platformKeyForSource,
  type BackgroundWebPrepareRunner,
  type PrepareQueueDownloadRequest
} from '../../src/plugins/video-distill';
import { CommandError } from '../../src/plugins/video-distill/commands';
import { IPC } from '../../src/shared/ipc';
import {
  computePrepareBatchCounts,
  formatPrepareBatchSummaryText,
  formatPrepareEnqueueToast,
  prepareBatchCountsSum,
  type PrepareBatchView
} from '../../src/shared/types';
import {
  TRUSTED_IPC_POLICIES,
  isRoleAllowedForChannel
} from '../../src/main/trustedIpc';
import { PrepareBatchSummary } from '../../src/renderer/src/ui/PrepareBatchSummary';
import { StudyDeskHomeView } from '../../src/renderer/src/modules/desk-home/StudyDeskHomeView';
import { DistillQueueModule } from '../../src/renderer/src/modules/DistillQueueModule';
import type { StudyDeskSnapshot } from '../../src/renderer/src/modules/desk-home/types';
import type { DistillTask } from '../../src/shared/tasks';

const tempDirs: string[] = [];

function createTempDb(): { dir: string; vaultDir: string; dbPath: string; taskStore: TaskStore } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-pq-a1-'));
  const vaultDir = path.join(dir, 'vault');
  fs.mkdirSync(path.join(vaultDir, 'notes'), { recursive: true });
  tempDirs.push(dir);
  const dbPath = path.join(dir, 'studydesk.db');
  const taskStore = new TaskStore(dbPath);
  taskStore.init();
  return { dir, vaultDir, dbPath, taskStore };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitFor timed out');
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
});

describe('Item 310 Phase 1 (A1) — Prepare Queue Persistence & Scheduling', () => {
  it('enqueues 70 items into lightweight queue rows without creating 70 fake distill_tasks, deduplicates, skips distilled, and links audio-only tasks straight to ASR', async () => {
    const { taskStore, vaultDir, dbPath } = createTempDb();
    const desk = new StudyDeskHomeService({ dbPath, vaultRoot: vaultDir });
    desk.init();

    // First add all 70 items to StudyDesk Home (including one with sensitive token & episode param).
    const lines: string[] = [
      'https://www.bilibili.com/video/BV1000000001?token=secret-token-value',
      'https://www.bilibili.com/video/BV1000000002',
      'https://www.bilibili.com/video/BV1000000003?episode=1&token=abc123'
    ];
    for (let i = 4; i <= 70; i += 1) {
      lines.push(`https://www.bilibili.com/video/BV100000${String(i).padStart(4, '0')}`);
    }
    const added = await desk.addBatch({ text: lines.join('\n') });
    expect(added.ok).toBe(true);

    const initialSnapshot = desk.getSnapshot();
    const itemByKey = new Map(initialSnapshot.items.map((item) => [item.sourceKey, item]));

    // Now mark item 1 as already distilled (desk credential + Vault note) and item 2 as an
    // interrupted audio-only task waiting solely for offline ASR.
    const distilledTask = taskStore.createTask({
      kind: 'web_distill',
      status: 'distilled',
      title: '已蒸馏课程',
      sourceUrl: 'https://www.bilibili.com/video/BV1000000001',
      day: '2026-12-30'
    });
    const noteRel = 'notes/已蒸馏课程.md';
    fs.writeFileSync(
      path.join(vaultDir, noteRel),
      `---\ntask_id: ${distilledTask.id}\n---\n# 成品笔记\n`,
      'utf8'
    );
    taskStore.recordPublishedDistillNote({ taskId: distilledTask.id, noteRelPath: noteRel });

    const audioTask = taskStore.createTask({
      kind: 'web_distill',
      status: 'ready_for_agent',
      title: '仅有音频待转写',
      sourceUrl: 'https://www.bilibili.com/video/BV1000000002',
      day: '2026-12-30',
      hasAudio: true,
      pendingAudioChunks: 3,
      segmentCount: 0,
      interruptedAt: null
    });
    const attached = desk.attachTaskToItem(
      itemByKey.get('web:bvid:BV1000000002:p=1')!.id,
      audioTask.id,
      audioTask.packId
    );
    expect(attached.ok).toBe(true);

    const deskIds: string[] = [
      itemByKey.get('web:bvid:BV1000000001:p=1')!.id,
      itemByKey.get('web:bvid:BV1000000002:p=1')!.id,
      itemByKey.get('web:bvid:BV1000000003:p=1')!.id,
      // Duplicate inside same batch
      itemByKey.get('web:bvid:BV1000000003:p=1')!.id
    ];
    for (let i = 4; i <= 70; i += 1) {
      const bvid = `BV100000${String(i).padStart(4, '0')}`;
      deskIds.push(itemByKey.get(`web:bvid:${bvid}:p=1`)!.id);
    }

    // Add a separate duplicate canonical URL with tracking query via a second task list check later
    const beforeTaskCount = taskStore.countTasks();
    const downloadCalls: PrepareQueueDownloadRequest[] = [];
    const asrCalls: string[] = [];
    const gate = deferred();

    const scheduler = new PrepareQueueScheduler({
      taskStore,
      deskService: desk,
      downloadAndSplit: async (req) => {
        downloadCalls.push(req);
        await gate.promise;
        return {
          ok: false,
          task: null,
          needsOfflineAsr: false,
          aborted: true,
          reasonCode: 'paused_by_user',
          reasonText: '已暂停',
          rateLimited: false,
          eligibleForWebFallback: false
        };
      },
      runOfflineAsr: async (taskId) => {
        asrCalls.push(taskId);
        return { ok: true };
      }
    });

    const result = scheduler.enqueue({
      source: 'desk',
      itemIds: deskIds,
      title: '高数 70 集'
    });
    expect(result.ok).toBe(true);
    if (!result.ok || !result.batch) throw new Error('expected batch');

    // Only 70 items in queue (1 distilled skipped + 69 queued), ZERO new distill_tasks rows created up front!
    expect(result.skippedDistilledCount).toBe(1);
    expect(result.skippedDuplicateCount).toBe(1);
    expect(result.enqueuedCount).toBe(69);
    expect(result.linkedExistingCount).toBe(1);
    expect(result.batch.items).toHaveLength(70);
    expect(taskStore.countTasks()).toBe(beforeTaskCount);

    // Ensure token credential never persisted into prepare_batch_items.source_url,
    // while rawSourceUrl delivered to downloadAndSplit keeps `?episode=1`.
    const persistedUrls = result.batch.items.map((item) => item.sourceUrl).join('\n');
    expect(persistedUrls).not.toContain('secret-token-value');
    expect(persistedUrls).not.toContain('abc123');
    const firstDistilledRow = result.batch.items[0]!;
    expect(firstDistilledRow.status).toBe('skipped');
    expect(firstDistilledRow.reasonText).toBe('已蒸馏跳过');

    // Audio-only task went straight to offline ASR slot without re-downloading!
    await waitFor(() => asrCalls.includes(audioTask.id));
    expect(downloadCalls.every((call) => call.item.taskId !== audioTask.id)).toBe(true);
    expect(downloadCalls).toHaveLength(1); // 1 Bilibili at a time!
    expect(downloadCalls[0]!.rawSourceUrl).toContain('episode=1');

    // Also test canonical_key dedupe across two distinct task IDs pointing at the same Bilibili video.
    const dupA = taskStore.createTask({
      kind: 'web_distill',
      status: 'queued',
      title: '同源任务A',
      sourceUrl: 'https://www.bilibili.com/video/BV1000000999?spm_id_from=a',
      day: '2026-12-30'
    });
    const dupB = taskStore.createTask({
      kind: 'web_distill',
      status: 'queued',
      title: '同源任务B',
      sourceUrl: 'https://www.bilibili.com/video/BV1000000999?spm_id_from=b',
      day: '2026-12-30'
    });
    const dupEnq = scheduler.enqueue({ source: 'tasks', itemIds: [dupA.id, dupB.id] });
    expect(dupEnq.ok).toBe(true);
    if (dupEnq.ok && dupEnq.batch) {
      expect(dupEnq.skippedDuplicateCount).toBe(1);
      expect(dupEnq.batch.items).toHaveLength(1);
      scheduler.cancel(dupEnq.batch.id);
    }

    // Pause cleanly releases test gate.
    scheduler.pause(result.batch.id);
    gate.resolve();
    await flushMicrotasks();
    desk.close();
    taskStore.close();
  });

  it('enforces true download concurrency <=2 globally and <=1 per platform, holding slots until downloadAndSplit settles', async () => {
    const { taskStore } = createTempDb();
    const tasks = [
      taskStore.createTask({
        kind: 'web_distill',
        status: 'queued',
        title: 'B1',
        sourceUrl: 'https://www.bilibili.com/video/BV1000000101',
        day: '2026-12-30'
      }),
      taskStore.createTask({
        kind: 'web_distill',
        status: 'queued',
        title: 'B2',
        sourceUrl: 'https://www.bilibili.com/video/BV1000000102',
        day: '2026-12-30'
      }),
      taskStore.createTask({
        kind: 'web_distill',
        status: 'queued',
        title: 'Y1',
        sourceUrl: 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
        day: '2026-12-30'
      }),
      taskStore.createTask({
        kind: 'web_distill',
        status: 'queued',
        title: 'Y2',
        sourceUrl: 'https://www.youtube.com/watch?v=bbbbbbbbbbb',
        day: '2026-12-30'
      }),
      taskStore.createTask({
        kind: 'local_video',
        status: 'queued',
        title: 'L1',
        localPath: '/tmp/fake-l1.mp4',
        day: '2026-12-30'
      })
    ];

    let activeGlobal = 0;
    let peakGlobal = 0;
    const activeByPlatform = new Map<string, number>();
    const peakByPlatform = new Map<string, number>();
    const gates = new Map<string, ReturnType<typeof deferred>>();
    const started: string[] = [];

    const scheduler = new PrepareQueueScheduler({
      taskStore,
      downloadAndSplit: async (req) => {
        const key = req.item.platformKey;
        const gate = deferred();
        gates.set(req.item.title, gate);
        started.push(req.item.title);
        activeGlobal += 1;
        peakGlobal = Math.max(peakGlobal, activeGlobal);
        const pCount = (activeByPlatform.get(key) ?? 0) + 1;
        activeByPlatform.set(key, pCount);
        peakByPlatform.set(key, Math.max(peakByPlatform.get(key) ?? 0, pCount));
        try {
          await gate.promise;
          return {
            ok: true,
            task: taskStore.getTask(req.item.taskId!),
            needsOfflineAsr: false,
            aborted: false,
            reasonCode: null,
            reasonText: null,
            rateLimited: false,
            eligibleForWebFallback: false
          };
        } finally {
          activeGlobal -= 1;
          activeByPlatform.set(key, (activeByPlatform.get(key) ?? 1) - 1);
        }
      },
      runOfflineAsr: async () => ({ ok: true })
    });

    const enq = scheduler.enqueue({ source: 'tasks', itemIds: tasks.map((t) => t.id) });
    expect(enq.ok).toBe(true);
    await waitFor(() => started.length === 2);
    // B1 (bilibili) and Y1 (youtube) start concurrently; B2 (same platform as B1), Y2, L1 must wait!
    expect(started).toEqual(['B1', 'Y1']);
    expect(scheduler.getActiveSlotCounts().downloads).toBe(2);

    // Finish B1 -> B2 starts while Y1 is still running.
    gates.get('B1')!.resolve();
    await waitFor(() => started.length === 3);
    expect(started).toEqual(['B1', 'Y1', 'B2']);

    // Finish Y1 -> Y2 starts while B2 is still running.
    gates.get('Y1')!.resolve();
    await waitFor(() => started.length === 4);
    expect(started).toEqual(['B1', 'Y1', 'B2', 'Y2']);

    // Finish B2 -> L1 starts while Y2 is still running.
    gates.get('B2')!.resolve();
    await waitFor(() => started.length === 5);
    expect(started).toEqual(['B1', 'Y1', 'B2', 'Y2', 'L1']);

    gates.get('Y2')!.resolve();
    gates.get('L1')!.resolve();
    await waitFor(() => scheduler.listBatches()[0]?.status === 'completed');

    expect(peakGlobal).toBe(2);
    expect(peakByPlatform.get('bilibili')).toBe(1);
    expect(peakByPlatform.get('youtube')).toBe(1);
    expect(peakByPlatform.get('local')).toBe(1);
    expect(scheduler.getActiveSlotCounts().downloads).toBe(0);
    taskStore.close();
  });

  it('overlaps 1-way serial offline ASR pipeline with subsequent downloads', async () => {
    const { taskStore } = createTempDb();
    const tasks = [1, 2, 3].map((idx) =>
      taskStore.createTask({
        kind: 'web_distill',
        status: 'queued',
        title: `EP${idx}`,
        sourceUrl: `https://www.bilibili.com/video/BV100000020${idx}`,
        day: '2026-12-30'
      })
    );

    const asrGates = new Map<string, ReturnType<typeof deferred>>();
    const dlGates = new Map<string, ReturnType<typeof deferred>>();
    const events: string[] = [];
    let activeAsr = 0;
    let peakAsr = 0;
    let overlapObserved = false;

    const scheduler = new PrepareQueueScheduler({
      taskStore,
      downloadAndSplit: async (req) => {
        events.push(`dl-start:${req.item.title}`);
        if (activeAsr > 0) overlapObserved = true;
        const gate = deferred();
        dlGates.set(req.item.title, gate);
        await gate.promise;
        events.push(`dl-end:${req.item.title}`);
        return {
          ok: true,
          task: taskStore.updateTask({
            id: req.item.taskId!,
            status: 'ready_for_agent',
            asrMode: 'offline',
            pendingAudioChunks: 2,
            hasAudio: true
          }),
          needsOfflineAsr: true,
          aborted: false,
          reasonCode: null,
          reasonText: null,
          rateLimited: false,
          eligibleForWebFallback: false
        };
      },
      runOfflineAsr: async (taskId) => {
        const title = taskStore.getTask(taskId)?.title ?? taskId;
        events.push(`asr-start:${title}`);
        activeAsr += 1;
        peakAsr = Math.max(peakAsr, activeAsr);
        const gate = deferred();
        asrGates.set(title, gate);
        await gate.promise;
        activeAsr -= 1;
        events.push(`asr-end:${title}`);
        taskStore.updateTask({ id: taskId, pendingAudioChunks: 0, segmentCount: 5 });
        return { ok: true };
      }
    });

    scheduler.enqueue({ source: 'tasks', itemIds: tasks.map((t) => t.id) });
    await waitFor(() => dlGates.has('EP1'));
    dlGates.get('EP1')!.resolve();

    // EP1 enters ASR while EP2 immediately starts downloading!
    await waitFor(() => asrGates.has('EP1') && dlGates.has('EP2'));
    expect(overlapObserved).toBe(true);

    // Finish EP2 download while EP1 ASR is still running -> EP3 starts downloading, EP2 queues behind EP1 in ASR!
    dlGates.get('EP2')!.resolve();
    await waitFor(() => dlGates.has('EP3'));
    expect(asrGates.has('EP2')).toBe(false);
    expect(peakAsr).toBe(1);

    asrGates.get('EP1')!.resolve();
    await waitFor(() => asrGates.has('EP2'));
    dlGates.get('EP3')!.resolve();
    asrGates.get('EP2')!.resolve();
    await waitFor(() => asrGates.has('EP3'));
    asrGates.get('EP3')!.resolve();

    await waitFor(() => scheduler.listBatches()[0]?.status === 'completed');
    expect(peakAsr).toBe(1);
    expect(scheduler.listBatches()[0]!.counts.done).toBe(3);
    taskStore.close();
  });

  it('auto-skips needs_action items and pauses only the rate-limited platform on 412/429 without blocking other platforms', async () => {
    const { taskStore } = createTempDb();
    const tasks = [
      taskStore.createTask({
        kind: 'web_distill',
        status: 'queued',
        title: 'Unsupported1',
        sourceUrl: 'https://course.example.com/lesson/1',
        day: '2026-12-30'
      }),
      taskStore.createTask({
        kind: 'web_distill',
        status: 'queued',
        title: 'BiliHit412',
        sourceUrl: 'https://www.bilibili.com/video/BV1000000301',
        day: '2026-12-30'
      }),
      taskStore.createTask({
        kind: 'web_distill',
        status: 'queued',
        title: 'BiliPending',
        sourceUrl: 'https://www.bilibili.com/video/BV1000000302',
        day: '2026-12-30'
      }),
      taskStore.createTask({
        kind: 'web_distill',
        status: 'queued',
        title: 'YTContinues',
        sourceUrl: 'https://www.youtube.com/watch?v=ccccccccccc',
        day: '2026-12-30'
      })
    ];
    const notifications: string[] = [];
    const called: string[] = [];

    const scheduler = new PrepareQueueScheduler({
      taskStore,
      onNotify: (_tone, text) => notifications.push(text),
      downloadAndSplit: async (req) => {
        called.push(req.item.title);
        if (req.item.title === 'Unsupported1') {
          return {
            ok: false,
            task: null,
            needsOfflineAsr: false,
            aborted: false,
            reasonCode: 'unsupported_direct_download',
            reasonText: '不支持直下 · 在学习台打开',
            rateLimited: false,
            eligibleForWebFallback: true
          };
        }
        if (req.item.title === 'BiliHit412') {
          return {
            ok: false,
            task: null,
            needsOfflineAsr: false,
            aborted: false,
            reasonCode: 'rate_limited',
            reasonText: '风控拦截 (412) · 已暂停同平台',
            rateLimited: true,
            eligibleForWebFallback: false
          };
        }
        const readyTask = taskStore.updateTask({
          id: req.item.taskId!,
          status: 'ready_for_agent'
        });
        return {
          ok: true,
          task: readyTask,
          needsOfflineAsr: false,
          aborted: false,
          reasonCode: null,
          reasonText: null,
          rateLimited: false,
          eligibleForWebFallback: false
        };
      },
      runOfflineAsr: async () => ({ ok: true })
    });

    scheduler.enqueue({ source: 'tasks', itemIds: tasks.map((t) => t.id) });
    await waitFor(() => called.includes('YTContinues'));
    await flushMicrotasks();

    const batch = scheduler.listBatches()[0]!;
    const byTitle = new Map(batch.items.map((item) => [item.title, item]));
    expect(byTitle.get('Unsupported1')?.status).toBe('needs_action');
    expect(byTitle.get('BiliHit412')?.status).toBe('needs_action');
    expect(byTitle.get('BiliPending')?.status).toBe('paused');
    expect(byTitle.get('YTContinues')?.status).toBe('done');
    expect(called).not.toContain('BiliPending');
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toContain('B 站');
    expect(batch.status).toBe('paused');

    expect(classifyDownloadFailure(new CommandError('yt-dlp', 'not_found', 'missing')).code).toBe(
      'ytdlp_missing'
    );
    expect(
      classifyDownloadFailure(new CommandError('yt-dlp', 'failed', 'HTTP Error 429')).rateLimited
    ).toBe(true);
    expect(platformKeyForSource('https://www.bilibili.com/video/BV1', 'web_video')).toBe(
      'bilibili'
    );
    taskStore.close();
  });

  it('handles pause, resume, cancel (preserving saved tasks/materials), and safe startup reconciliation', async () => {
    const { taskStore } = createTempDb();
    const t1 = taskStore.createTask({
      kind: 'web_distill',
      status: 'ready_for_agent',
      title: 'AlreadySaved',
      frameCount: 12,
      sourceUrl: 'https://www.bilibili.com/video/BV1000000401',
      day: '2026-12-30'
    });
    const t2 = taskStore.createTask({
      kind: 'web_distill',
      status: 'queued',
      title: 'DownloadingItem',
      sourceUrl: 'https://www.bilibili.com/video/BV1000000402',
      day: '2026-12-30'
    });
    const t3 = taskStore.createTask({
      kind: 'web_distill',
      status: 'queued',
      title: 'QueuedItem',
      sourceUrl: 'https://www.youtube.com/watch?v=ddddddddddd',
      day: '2026-12-30'
    });

    const gate = deferred();
    let dlCalls = 0;
    const scheduler = new PrepareQueueScheduler({
      taskStore,
      downloadAndSplit: async (req) => {
        dlCalls += 1;
        await new Promise<void>((resolve) => {
          const onAbort = () => resolve();
          if (req.signal.aborted) return resolve();
          req.signal.addEventListener('abort', onAbort, { once: true });
          void gate.promise.then(() => {
            req.signal.removeEventListener('abort', onAbort);
            resolve();
          });
        });
        if (req.signal.aborted) {
          return {
            ok: false,
            task: null,
            needsOfflineAsr: false,
            aborted: true,
            reasonCode: null,
            reasonText: null,
            rateLimited: false,
            eligibleForWebFallback: false
          };
        }
        const readyTask = taskStore.updateTask({
          id: req.item.taskId!,
          status: 'ready_for_agent'
        });
        return {
          ok: true,
          task: readyTask,
          needsOfflineAsr: false,
          aborted: false,
          reasonCode: null,
          reasonText: null,
          rateLimited: false,
          eligibleForWebFallback: false
        };
      },
      runOfflineAsr: async () => ({ ok: true })
    });

    const enq = scheduler.enqueue({ source: 'tasks', itemIds: [t1.id, t2.id, t3.id] });
    expect(enq.ok).toBe(true);
    const batchId = enq.ok && enq.batch ? enq.batch.id : '';
    await waitFor(() => dlCalls >= 1);

    // Pause stops in-flight items cleanly.
    const paused = scheduler.pause(batchId);
    expect(paused.ok).toBe(true);
    await waitFor(() =>
      scheduler
        .listBatches()[0]!
        .items.filter((i) => i.title === 'DownloadingItem' || i.title === 'QueuedItem')
        .every((i) => i.status === 'paused')
    );
    expect(scheduler.listBatches()[0]!.status).toBe('paused');

    // Resume restarts queued/paused items.
    const resumed = scheduler.resume(batchId);
    expect(resumed.ok).toBe(true);
    expect(scheduler.listBatches()[0]!.status).toBe('running');

    // Cancel transitions pending/active items to canceled without deleting any distill_task!
    const canceled = scheduler.cancel(batchId);
    expect(canceled.ok).toBe(true);
    expect(canceled.ok && canceled.batch?.status).toBe('canceled');
    expect(taskStore.getTask(t1.id)?.frameCount).toBe(12);
    expect(taskStore.getTask(t2.id)).not.toBeNull();
    expect(taskStore.getTask(t3.id)).not.toBeNull();

    // Dismiss removes ONLY batch metadata rows.
    await flushMicrotasks();
    const dismissed = scheduler.dismissBatch(batchId);
    expect(dismissed.ok).toBe(true);
    expect(scheduler.listBatches()).toHaveLength(0);
    expect(taskStore.getTask(t1.id)).not.toBeNull();

    // Startup reconciliation test: running batch -> paused, downloading/recording -> paused(app_restarted),
    // transcribing stays transcribing, done stays done, ZERO auto-calls!
    const { batch: dirty } = taskStore.createPrepareBatch(
      { title: 'CrashBatch', status: 'running' },
      [
        { sortOrder: 0, title: 'D', status: 'downloading', platformKey: 'bilibili' },
        { sortOrder: 1, title: 'R', status: 'recording', platformKey: 'bilibili' },
        { sortOrder: 2, title: 'T', status: 'transcribing', taskId: t2.id, platformKey: 'bilibili' },
        { sortOrder: 3, title: 'OK', status: 'done', taskId: t1.id, platformKey: 'bilibili' }
      ]
    );
    const autoCalls: string[] = [];
    const rebooted = new PrepareQueueScheduler({
      taskStore,
      downloadAndSplit: async (req) => {
        autoCalls.push(req.item.title);
        return {
          ok: true,
          task: null,
          needsOfflineAsr: false,
          aborted: false,
          reasonCode: null,
          reasonText: null,
          rateLimited: false,
          eligibleForWebFallback: false
        };
      },
      runOfflineAsr: async (id) => {
        autoCalls.push(`asr:${id}`);
        return { ok: true };
      }
    });
    const rec = rebooted.reconcileOnStartup();
    expect(rec).toEqual({ pausedBatches: 1, pausedItems: 2, keptTranscribing: 1 });
    expect(autoCalls).toEqual([]);
    const after = rebooted.getBatchView(dirty.id)!;
    expect(after.status).toBe('paused');
    const afterByTitle = new Map(after.items.map((item) => [item.title, item]));
    expect(afterByTitle.get('D')?.status).toBe('paused');
    expect(afterByTitle.get('D')?.reasonCode).toBe('app_restarted');
    expect(afterByTitle.get('D')?.reasonText).toBe('应用重启已暂停，点继续恢复');
    expect(afterByTitle.get('R')?.status).toBe('paused');
    expect(afterByTitle.get('R')?.reasonCode).toBe('app_restarted');
    expect(afterByTitle.get('T')?.status).toBe('transcribing');
    expect(afterByTitle.get('OK')?.status).toBe('done');

    gate.resolve();
    taskStore.close();
  });

  it('invokes injected BackgroundWebPrepareRunner once on download fallback with 1-way concurrency limit', async () => {
    const { taskStore } = createTempDb();
    const tasks = [1, 2].map((idx) =>
      taskStore.createTask({
        kind: 'web_distill',
        status: 'queued',
        title: `WebFallback${idx}`,
        sourceUrl: `https://course.example.com/v/${idx}`,
        day: '2026-12-30'
      })
    );
    const webGates = new Map<string, ReturnType<typeof deferred>>();
    let activeWeb = 0;
    let peakWeb = 0;
    const webCalls: string[] = [];
    const dlCalls = new Map<string, number>();

    const webRunner: BackgroundWebPrepareRunner = {
      isAvailable: () => true,
      runItem: async (item) => {
        webCalls.push(item.title);
        activeWeb += 1;
        peakWeb = Math.max(peakWeb, activeWeb);
        const gate = deferred();
        webGates.set(item.title, gate);
        await gate.promise;
        activeWeb -= 1;
        if (item.title === 'WebFallback1') {
          return {
            ok: true,
            taskId: item.taskId,
            needsOfflineAsr: false
          };
        }
        return {
          ok: false,
          needsAction: true,
          reasonCode: 'needs_login',
          reasonText: '需登录 · 在学习台打开'
        };
      }
    };

    const scheduler = new PrepareQueueScheduler({
      taskStore,
      webRunner,
      downloadAndSplit: async (req) => {
        dlCalls.set(req.item.title, (dlCalls.get(req.item.title) ?? 0) + 1);
        return {
          ok: false,
          task: null,
          needsOfflineAsr: false,
          aborted: false,
          reasonCode: 'unsupported_direct_download',
          reasonText: '不支持直下 · 在学习台打开',
          rateLimited: false,
          eligibleForWebFallback: true
        };
      },
      runOfflineAsr: async () => ({ ok: true })
    });

    scheduler.enqueue({ source: 'tasks', itemIds: tasks.map((t) => t.id) });
    await waitFor(() => webGates.has('WebFallback1'));
    expect(peakWeb).toBe(1);
    webGates.get('WebFallback1')!.resolve();
    await waitFor(() => webGates.has('WebFallback2'));
    webGates.get('WebFallback2')!.resolve();
    await waitFor(() => scheduler.listBatches()[0]?.status === 'completed');

    expect(peakWeb).toBe(1);
    expect(webCalls).toEqual(['WebFallback1', 'WebFallback2']);
    expect(dlCalls.get('WebFallback1')).toBe(1);
    expect(dlCalls.get('WebFallback2')).toBe(1);
    const items = new Map(scheduler.listBatches()[0]!.items.map((i) => [i.title, i]));
    expect(items.get('WebFallback1')?.status).toBe('done');
    expect(items.get('WebFallback2')?.status).toBe('needs_action');
    expect(items.get('WebFallback2')?.reasonText).toBe('需登录 · 在学习台打开');
    taskStore.close();
  });

  it('keeps bucket counts strictly self-consistent, enforces trusted IPC policies, and renders Desk Home & Distill Pool UI cleanly', () => {
    const items = [
      { status: 'done' as const },
      { status: 'done' as const },
      { status: 'downloading' as const },
      { status: 'transcribing' as const },
      { status: 'queued' as const },
      { status: 'queued' as const },
      { status: 'needs_action' as const },
      { status: 'failed' as const },
      { status: 'skipped' as const },
      { status: 'paused' as const }
    ];
    const counts = computePrepareBatchCounts(items);
    expect(prepareBatchCountsSum(counts)).toBe(counts.totalCount);
    expect(counts.totalCount).toBe(10);
    expect(formatPrepareBatchSummaryText(counts)).toBe(
      '已完成 2 · 下载 1 · 转写 1 · 排队 2 · 已暂停 1 · 需处理 1 · 失败 1 · 跳过 1'
    );
    expect(
      formatPrepareEnqueueToast({
        ok: true,
        batch: null,
        enqueuedCount: 5,
        skippedDistilledCount: 1,
        skippedDuplicateCount: 0,
        skippedOtherCount: 0,
        linkedExistingCount: 0
      })
    ).toBe('已加入后台备料队列 · 5 项（跳过 1 项已蒸馏）');

    // Verify trusted IPC access policies: workbench + module:tasks ONLY, selector & other modules denied.
    const channels = [
      IPC.PrepareQueueList,
      IPC.PrepareQueueEnqueue,
      IPC.PrepareQueuePause,
      IPC.PrepareQueueResume,
      IPC.PrepareQueueCancel,
      IPC.PrepareQueueRetryItem,
      IPC.PrepareQueueDismissBatch
    ];
    for (const channel of channels) {
      expect(TRUSTED_IPC_POLICIES[channel], channel).toEqual({
        workbench: true,
        modules: ['tasks']
      });
      expect(isRoleAllowedForChannel(channel, 'workbench')).toBe(true);
      expect(isRoleAllowedForChannel(channel, 'module:tasks')).toBe(true);
      expect(isRoleAllowedForChannel(channel, 'module:notes')).toBe(false);
      expect(isRoleAllowedForChannel(channel, 'module:vault')).toBe(false);
      expect(isRoleAllowedForChannel(channel, 'selector')).toBe(false);
    }

    // Verify Desk Home multi-select bar counts ONLY preparable video items (excludes Todo & distilled).
    const snapshot: StudyDeskSnapshot = {
      generatedAt: '2026-12-30T12:00:00.000Z',
      projects: [],
      archivedProjects: [],
      warnings: [],
      counts: {
        totalVisible: 4,
        openTodos: 1,
        doneTodos: 0,
        waitingVideos: 2,
        activeVideos: 0,
        distilledVideos: 1,
        failedVideos: 0,
        activeProjects: 0,
        archivedProjects: 0
      },
      items: [
        {
          id: 'd1',
          kind: 'web_video',
          title: '高数第 1 讲',
          projectId: null,
          projectName: null,
          projectColor: null,
          projectArchived: false,
          sourceKey: 'web:bvid:BV1000000001:p=1',
          sourceUrl: 'https://www.bilibili.com/video/BV1000000001',
          localPath: null,
          vaultRelPath: null,
          sha256: null,
          bytes: null,
          taskId: null,
          packId: null,
          noteRelPath: null,
          distilledAt: null,
          todoDoneAt: null,
          dueDate: null,
          sortOrder: 0,
          hidden: false,
          claimId: null,
          createdAt: '2026-12-30T10:00:00.000Z',
          updatedAt: '2026-12-30T10:00:00.000Z',
          status: 'video_waiting',
          linkedTaskStatus: null,
          completed: false,
          noteMissing: false,
          noteConflict: false
        },
        {
          id: 'd2',
          kind: 'web_video',
          title: '高数第 2 讲',
          projectId: null,
          projectName: null,
          projectColor: null,
          projectArchived: false,
          sourceKey: 'web:bvid:BV1000000002:p=1',
          sourceUrl: 'https://www.bilibili.com/video/BV1000000002',
          localPath: null,
          vaultRelPath: null,
          sha256: null,
          bytes: null,
          taskId: null,
          packId: null,
          noteRelPath: null,
          distilledAt: null,
          todoDoneAt: null,
          dueDate: null,
          sortOrder: 1,
          hidden: false,
          claimId: null,
          createdAt: '2026-12-30T10:00:00.000Z',
          updatedAt: '2026-12-30T10:00:00.000Z',
          status: 'video_waiting',
          linkedTaskStatus: null,
          completed: false,
          noteMissing: false,
          noteConflict: false
        },
        {
          id: 'd3',
          kind: 'todo',
          title: '完成课后习题',
          projectId: null,
          projectName: null,
          projectColor: null,
          projectArchived: false,
          sourceKey: null,
          sourceUrl: null,
          localPath: null,
          vaultRelPath: null,
          sha256: null,
          bytes: null,
          taskId: null,
          packId: null,
          noteRelPath: null,
          distilledAt: null,
          todoDoneAt: null,
          dueDate: null,
          sortOrder: 2,
          hidden: false,
          claimId: null,
          createdAt: '2026-12-30T10:00:00.000Z',
          updatedAt: '2026-12-30T10:00:00.000Z',
          status: 'todo_open',
          linkedTaskStatus: null,
          completed: false,
          noteMissing: false,
          noteConflict: false
        },
        {
          id: 'd4',
          kind: 'web_video',
          title: '已蒸馏线性代数',
          projectId: null,
          projectName: null,
          projectColor: null,
          projectArchived: false,
          sourceKey: 'web:bvid:BV1000000004:p=1',
          sourceUrl: 'https://www.bilibili.com/video/BV1000000004',
          localPath: null,
          vaultRelPath: null,
          sha256: null,
          bytes: null,
          taskId: 't_done',
          packId: null,
          noteRelPath: 'notes/done.md',
          distilledAt: '2026-12-30T09:00:00.000Z',
          todoDoneAt: null,
          dueDate: null,
          sortOrder: 3,
          hidden: false,
          claimId: null,
          createdAt: '2026-12-30T10:00:00.000Z',
          updatedAt: '2026-12-30T10:00:00.000Z',
          status: 'video_distilled',
          linkedTaskStatus: 'distilled',
          completed: true,
          noteMissing: false,
          noteConflict: false
        }
      ]
    };

    const deskHtml = renderToStaticMarkup(
      createElement(StudyDeskHomeView, {
        state: null,
        initialSnapshot: snapshot,
        initialFilter: 'all',
        initialSelecting: true,
        initialSelectedIds: ['d1', 'd2', 'd3', 'd4']
      })
    );
    expect(deskHtml).toContain('data-testid="desk-bulk-prepare"');
    expect(deskHtml).toContain('后台备料 (2)');

    // Verify collapsible PrepareBatchSummary & DistillQueueModule integration.
    const batchItems = [
      {
        id: 'pi1',
        batchId: 'pb1',
        sortOrder: 0,
        deskItemId: 'd1',
        taskId: 'task_1',
        sourceUrl: 'https://www.bilibili.com/video/BV1000000001',
        canonicalKey: 'web:bvid:BV1000000001:p=1',
        title: '高等数学 · 第一讲 极限与连续',
        platformKey: 'bilibili',
        route: 'auto' as const,
        status: 'done' as const,
        reasonCode: null,
        reasonText: '素材已备好，待蒸馏',
        attempt: 1,
        createdAt: '2026-12-30T10:00:00.000Z',
        updatedAt: '2026-12-30T10:01:00.000Z'
      },
      {
        id: 'pi2',
        batchId: 'pb1',
        sortOrder: 1,
        deskItemId: 'd2',
        taskId: null,
        sourceUrl: 'https://course.example.com/lesson/2',
        canonicalKey: 'web:url:https://course.example.com/lesson/2',
        title: '高等数学 · 第二讲 无穷小比较',
        platformKey: 'course.example.com',
        route: 'auto' as const,
        status: 'needs_action' as const,
        reasonCode: 'unsupported_direct_download' as const,
        reasonText: '不支持直下 · 在学习台打开',
        attempt: 1,
        createdAt: '2026-12-30T10:00:00.000Z',
        updatedAt: '2026-12-30T10:01:00.000Z'
      },
      {
        id: 'pi3',
        batchId: 'pb1',
        sortOrder: 2,
        deskItemId: 'd3',
        taskId: 'task_3',
        sourceUrl: 'https://www.youtube.com/watch?v=eeeeeeeeeee',
        canonicalKey: 'web:url:https://www.youtube.com/watch?v=eeeeeeeeeee',
        title: '高等数学 · 第三讲 洛必达法则',
        platformKey: 'youtube',
        route: 'auto' as const,
        status: 'failed' as const,
        reasonCode: 'download_timeout' as const,
        reasonText: '下载超时 (45s) · 可重试或学习台打开',
        attempt: 1,
        createdAt: '2026-12-30T10:00:00.000Z',
        updatedAt: '2026-12-30T10:01:00.000Z'
      }
    ];
    const batchView: PrepareBatchView = {
      id: 'pb1',
      title: '高数上 · 批量备料',
      status: 'running',
      totalCount: 3,
      createdAt: '2026-12-30T10:00:00.000Z',
      updatedAt: '2026-12-30T10:01:00.000Z',
      counts: computePrepareBatchCounts(batchItems),
      items: batchItems
    };

    const collapsedHtml = renderToStaticMarkup(
      createElement(PrepareBatchSummary, {
        batches: [batchView],
        onPause: vi.fn(),
        onResume: vi.fn(),
        onCancel: vi.fn(),
        onRetryItem: vi.fn(),
        onDismissBatch: vi.fn()
      })
    );
    expect(collapsedHtml).toContain('高数上 · 批量备料');
    expect(collapsedHtml).toContain('已完成 1 · 需处理 1 · 失败 1');
    expect(collapsedHtml).toContain('暂停');
    expect(collapsedHtml).not.toContain('data-testid="prepare-batch-items"');

    const expandedHtml = renderToStaticMarkup(
      createElement(DistillQueueModule, {
        state: {
          day: '2026-12-30',
          selectedDay: '2026-12-30',
          availableDays: ['2026-12-30'],
          vaultPath: '/tmp/vault',
          course: { url: '', title: '', loading: false, failed: null },
          browserNav: { canGoBack: false, canGoForward: false, loading: false },
          autoCapture: {
            active: false,
            taskId: null,
            url: '',
            title: '',
            intervalSeconds: 10,
            capturedFrames: 0,
            skippedDuplicates: 0,
            startedAt: null,
            lastCaptureAt: null
          },
          playback: { found: false, currentTime: 0, duration: null, paused: true, error: null },
          cardCount: 0,
          selectionActive: false,
          audio: {
            listening: false,
            grabbing: false,
            grabbingCardId: null,
            lastError: null,
            ringSeconds: 0,
            transcriber: 'local-whisper',
            transcriberDetail: ''
          },
          echoEnabled: false,
          currentCardId: null,
          notes: [],
          tasks: [] as DistillTask[],
          annotations: [],
          plugins: [],
          chromeBridge: { connected: false, lastSeenAt: null, version: null, origin: null }
        },
        surfaceMode: 'embedded',
        prepareBatches: [batchView],
        defaultExpandedBatchIds: ['pb1'],
        onPickLocalVideo: vi.fn(),
        onSubmitLocalVideo: vi.fn(),
        onStartWebDistill: vi.fn(),
        onStopWebDistill: vi.fn(),
        onPromoteManual: vi.fn(),
        onUpdateTask: vi.fn(),
        onDeleteTask: vi.fn(),
        onCopyText: vi.fn(),
        onToast: vi.fn()
      })
    );
    expect(expandedHtml).toContain('data-testid="prepare-batch-items"');
    expect(expandedHtml).toContain('不支持直下 · 在学习台打开');
    expect(expandedHtml).toContain('学习台打开');
    expect(expandedHtml).toContain('重试');
  });
});
