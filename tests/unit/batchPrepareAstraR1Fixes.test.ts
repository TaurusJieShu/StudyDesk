import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { WebContents } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TaskStore } from '../../src/core/taskStore';
import { EventBus } from '../../src/core/eventBus';
import { StudyStore } from '../../src/entities/store/studyStore';
import type { PluginKernelContext } from '../../src/core/contracts';
import {
  evaluateBackgroundDisplayMediaRequest,
  type BackgroundCaptureIntent
} from '../../src/main/shellSecurityPolicy';
import {
  BackgroundWebPrepareHost,
  type BgHiddenWindowHandle,
  type BgPageProbeResult,
  type BgRecorderBridge
} from '../../src/main/bgRecorder/host';
import { classifyBgPageAccessIssue } from '../../src/main/bgRecorder/protocol';
import { buildBgPauseAndPrepareScript } from '../../src/main/bgRecorder/probe';
import {
  PrepareQueueScheduler,
  type BackgroundWebPrepareRunner
} from '../../src/plugins/video-distill/prepareQueue';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import { effectiveCaptureAudio } from '../../src/shared/distillPolicy';
import type { DistillAudioChunkPayload } from '../../src/shared/ipc';
import type { DistillTask } from '../../src/shared/tasks';
import type { PrepareBatchItemRecord } from '../../src/shared/types';

const tempDirs: string[] = [];

function createTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-astra-r1-'));
  tempDirs.push(dir);
  const vaultRoot = path.join(dir, 'vault');
  const storeRoot = path.join(dir, 'store');
  fs.mkdirSync(vaultRoot, { recursive: true });
  fs.mkdirSync(storeRoot, { recursive: true });
  const taskStore = new TaskStore(path.join(dir, 'tasks.db'));
  taskStore.init();
  const studyStore = new StudyStore(storeRoot);
  studyStore.init?.();
  const events = new EventBus();
  const ctx: PluginKernelContext = {
    userDataDir: dir,
    vaultRoot,
    store: studyStore as unknown as PluginKernelContext['store'],
    tasks: taskStore,
    annotations: {
      listByDay: () => [],
      listByUrl: () => [],
      add: () => {
        throw new Error('unused');
      },
      remove: () => false
    } as unknown as PluginKernelContext['annotations'],
    transcriber: {
      name: 'mock',
      detail: 'mock',
      transcribe: async () => ({
        ok: true,
        segments: [{ time: 0, text: 'hello' }],
        engine: 'mock',
        detail: 'mock'
      })
    },
    events,
    routes: { registerRoute: () => undefined },
    getDay: () => '2026-12-31',
    getReceiverUrl: () => 'http://127.0.0.1:47821',
    log: () => undefined,
    safeRun: async (_id, _label, fn) => await fn()
  };
  return { dir, vaultRoot, storeRoot, taskStore, studyStore, events, ctx };
}

function makeTinyPng(): Buffer {
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8DwH4iBAAA8DgP+2X2NAAAAAABJRU5ErkJggg==',
    'base64'
  );
}

function makeSineFloat32(freqHz: number, sampleRate: number, durationSec: number): Float32Array {
  const n = Math.floor(sampleRate * durationSec);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    out[i] = 0.25 * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return out;
}

function makeItem(overrides: Partial<PrepareBatchItemRecord> & { rawSourceUrl: string | null }) {
  return {
    id: overrides.id ?? 'item-1',
    batchId: overrides.batchId ?? 'batch-1',
    sortOrder: overrides.sortOrder ?? 0,
    deskItemId: overrides.deskItemId ?? null,
    taskId: overrides.taskId ?? null,
    sourceUrl: overrides.sourceUrl ?? (overrides.rawSourceUrl ?? ''),
    canonicalKey: overrides.canonicalKey ?? 'key-1',
    title: overrides.title ?? 'Test Lesson',
    platformKey: overrides.platformKey ?? 'course.example.edu',
    route: overrides.route ?? 'web',
    status: overrides.status ?? 'queued',
    reasonCode: overrides.reasonCode ?? null,
    reasonText: overrides.reasonText ?? null,
    attempt: overrides.attempt ?? 0,
    createdAt: '',
    updatedAt: '',
    rawSourceUrl: overrides.rawSourceUrl
  };
}

function makeProbe(overrides: Partial<BgPageProbeResult> = {}): BgPageProbeResult {
  return {
    found: true,
    url: 'https://course.example.edu/lesson-a',
    title: 'Lesson A',
    bodyTextSnippet: 'Course content',
    hasPasswordInput: false,
    hasCaptchaFrame: false,
    hasPlayableVideo: true,
    drmDetected: false,
    readyState: 4,
    videoWidth: 1280,
    videoHeight: 720,
    currentTime: 0,
    duration: 30,
    paused: false,
    ended: false,
    playbackRate: 1,
    preservesPitch: true,
    mozPreservesPitch: true,
    webkitPreservesPitch: true,
    muted: false,
    volume: 1,
    mediaSrc: 'https://cdn.example.edu/a.mp4',
    videoErrorCode: null,
    videoErrorMessage: null,
    rect: { x: 160, y: 74, width: 960, height: 540 },
    ...overrides
  };
}

function makeIntentRegistry() {
  let intent: BackgroundCaptureIntent | null = null;
  let activeTarget: unknown = null;
  const setCalls: Array<BackgroundCaptureIntent | null> = [];
  return {
    setCalls,
    registry: {
      setIntent: (next: BackgroundCaptureIntent | null) => {
        intent = next;
        setCalls.push(next);
      },
      getIntent: () => intent,
      getActiveTargetWebContents: () => activeTarget as WebContents | null,
      setActiveTargetWebContents: (wc: unknown) => {
        activeTarget = wc;
      }
    }
  };
}

async function waitFor(condition: () => boolean, timeoutMs = 2500): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup error
    }
  }
});

describe('Astra R1 Fixes — 10 P1 + 5 P2 deterministic offline regressions', () => {
  it('#01: locks target doc generation and course/media identity; revokes intent and drops cross-lesson audio on switch', async () => {
    // 1. Policy-level doc generation mismatch check.
    const now = 1_000_000;
    const pinnedIntent: BackgroundCaptureIntent = {
      intentId: 'bg-doc',
      recorderWebContentsId: 10,
      targetWebContentsId: 20,
      targetDocumentGeneration: 3,
      taskId: 'task-a',
      captureSessionId: 'ses-a',
      generation: 1,
      active: true,
      issuedAtMs: now - 100,
      expiresAtMs: now + 5_000
    };
    const denied = evaluateBackgroundDisplayMediaRequest(
      {
        audioRequested: true,
        videoRequested: true,
        requestingWebContentsDestroyed: false,
        requestingWebContentsId: 10,
        isTrustedBgRecorderMainFrame: true,
        activeTargetWebContentsId: 20,
        targetDocumentGeneration: 4,
        targetDestroyed: false,
        targetMainFrameDestroyed: false
      },
      pinnedIntent,
      now
    );
    expect(denied).toEqual({ allow: false, reason: 'target-mismatch' });

    // 2. Host-level SPA / cross-doc switch drops ambiguous un-flushed audio, mutes immediately, clears intent, seals with empty closure.
    let recHandlers: Parameters<BgRecorderBridge['setHandlers']>[0] | null = null;
    let navListener: ((info: { url: string; isSameDocument: boolean; generation: number }) => void) | null = null;
    const muteLog: boolean[] = [];
    const ingested: Array<DistillAudioChunkPayload & { captureSessionId: string }> = [];
    const sealReasons: string[] = [];
    const intentReg = makeIntentRegistry();
    let docGen = 1;
    let currentUrl = 'https://course.example.edu/lesson-a';

    const host = new BackgroundWebPrepareHost({
      platform: 'win32',
      pollIntervalMs: 20,
      settleMs: 0,
      tailDrainMs: 0,
      intentRegistry: intentReg.registry,
      videoFrameProbeScript: '/* frame */',
      createWindow: async (): Promise<BgHiddenWindowHandle> => ({
        webContentsId: 20,
        setAudioMuted: (m) => muteLog.push(m),
        loadURL: async (u) => {
          currentUrl = u;
        },
        getURL: () => currentUrl,
        getTitle: () => 'Lesson A',
        getContentBounds: () => ({ width: 1280, height: 720 }),
        getZoomFactor: () => 1,
        getDocumentGeneration: () => docGen,
        executeJavaScript: async <T,>(script: string): Promise<T> => {
          if (script.includes('v.play()')) {
            // Emit buffered Lesson A audio, then cross-doc navigate to Lesson B before flush!
            recHandlers?.onChunk('ses-a', 48_000, makeSineFloat32(440, 48_000, 1.0));
            docGen = 2;
            currentUrl = 'https://course.example.edu/lesson-b';
            navListener?.({ url: currentUrl, isSameDocument: false, generation: docGen });
            // Attempt to inject Lesson B audio right after switch.
            recHandlers?.onChunk('ses-a', 48_000, makeSineFloat32(880, 48_000, 1.0));
            return { ok: true, paused: false, currentTime: 1 } as T;
          }
          if (script.includes('playbackRate =')) {
            return { ok: true, paused: true, currentTime: 0, duration: 30 } as T;
          }
          if (script.includes('v.pause()')) {
            return { ok: true, paused: true, currentTime: 1, ended: false } as T;
          }
          return makeProbe({ url: currentUrl }) as T;
        },
        capturePageRect: async () => makeTinyPng(),
        isDestroyed: () => false,
        destroy: () => undefined,
        onMainFrameNavigation: (l) => {
          navListener = l;
          return () => {
            navListener = null;
          };
        }
      }),
      recorder: {
        getWebContentsId: async () => 10,
        start: async (sessionId) => ({
          sessionId,
          sampleRate: 48_000,
          contextState: 'running',
          trackReadyState: 'live',
          audioTrackCount: 1,
          videoTrackCount: 1,
          captureMode: 'worklet',
          workletReady: true
        }),
        stop: async () => null,
        setHandlers: (h) => {
          recHandlers = h;
        },
        dispose: async () => undefined
      },
      service: {
        startBackgroundWebSession: async () => ({
          ok: true,
          captureSessionId: 'ses-a',
          task: { id: 'task-a' } as DistillTask
        }),
        ingestBackgroundAudioChunk: async (payload) => {
          ingested.push(payload);
          return { ok: true, persisted: true };
        },
        sealBackgroundWebSession: async (_taskId, _sid, opts) => {
          sealReasons.push(opts?.reason ?? 'none');
          return { ok: true, task: { id: 'task-a', status: 'preparing' } as DistillTask, needsOfflineAsr: false };
        }
      }
    });

    const res = await host.runItem(
      makeItem({ rawSourceUrl: 'https://course.example.edu/lesson-a' }),
      new AbortController().signal
    );
    expect(res.ok).toBe(false);
    expect(res.paused).toBe(true);
    expect(muteLog.at(-1)).toBe(true);
    expect(intentReg.registry.getIntent()).toBeNull();
    // Only empty closure packet sent; zero cross-boundary/Lesson B audio written!
    expect(ingested.every((c) => c.wav.byteLength === 0 && c.final === true && c.splitReason === 'lesson_switch')).toBe(true);
    expect(sealReasons).toEqual(['pause']);

    // 3. Service-level guard rejects mismatched courseUrl / mediaKey on background session.
    const { ctx } = createTempEnv();
    const service = new VideoDistillServiceImpl();
    service.setContext(ctx);
    const started = await service.startBackgroundWebSession(
      {
        mode: 'auto_capture',
        url: 'https://course.example.edu/lesson-a',
        title: 'Lesson A',
        captureAudio: true,
        mediaKey: 'example:lesson-a'
      },
      async () => null
    );
    expect(started.ok).toBe(true);
    const rejectedUrl = await service.ingestBackgroundAudioChunk({
      taskId: started.task!.id,
      captureSessionId: started.captureSessionId!,
      wav: new Uint8Array(256),
      durationSeconds: 1,
      windowEndSeconds: 1,
      sampleRate: 16_000,
      chunkSeq: 1,
      courseUrl: 'https://course.example.edu/lesson-b',
      mediaKey: 'example:lesson-a',
      splitReason: 'interval',
      final: false
    });
    expect(rejectedUrl.ok).toBe(false);
    const rejectedMedia = await service.ingestBackgroundAudioChunk({
      taskId: started.task!.id,
      captureSessionId: started.captureSessionId!,
      wav: new Uint8Array(256),
      durationSeconds: 1,
      windowEndSeconds: 1,
      sampleRate: 16_000,
      chunkSeq: 2,
      courseUrl: 'https://course.example.edu/lesson-a',
      mediaKey: 'example:lesson-b',
      splitReason: 'interval',
      final: false
    });
    expect(rejectedMedia.ok).toBe(false);
    await service.dispose();
  });

  it('#02: canceling a batch with a queued linked foreground task never calls cancelTask or kills foreground recording', async () => {
    const { ctx, taskStore } = createTempEnv();
    const service = new VideoDistillServiceImpl();
    service.setContext(ctx);

    const fg = await service.startWebDistill(
      {
        mode: 'auto_capture',
        url: 'https://www.bilibili.com/video/BV1fg0000001',
        title: 'Foreground Live',
        captureAudio: true,
        asrMode: 'offline'
      },
      async () => null
    );
    expect(fg.ok).toBe(true);
    const blockerTask = taskStore.createTask({
      kind: 'web_distill',
      status: 'queued',
      title: 'Blocker Bili',
      sourceUrl: 'https://www.bilibili.com/video/BV1fg0000002',
      day: '2026-12-31'
    });

    const cancelSpy = vi.fn((id: string) => {
      service.cancelTask(id);
    });
    const scheduler = new PrepareQueueScheduler({
      taskStore,
      cancelTask: cancelSpy,
      downloadAndSplit: async (req) => {
        await new Promise<void>((resolve) => {
          if (req.signal.aborted) resolve();
          else req.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return {
          ok: false,
          task: null,
          needsOfflineAsr: false,
          aborted: true,
          reasonCode: 'canceled_by_user',
          reasonText: '已取消',
          rateLimited: false,
          eligibleForWebFallback: false
        };
      },
      runOfflineAsr: async () => ({ ok: true })
    });

    // blockerTask occupies the sole bilibili download slot; fg.task stays queued in the batch.
    const enq = scheduler.enqueue({
      source: 'tasks',
      itemIds: [blockerTask.id, fg.task!.id]
    });
    expect(enq.ok && enq.batch).toBeTruthy();
    await waitFor(() => scheduler.getActiveSlotCounts().downloads === 1);

    scheduler.cancel(enq.batch!.id);
    await flushMicrotasks();

    expect(cancelSpy).not.toHaveBeenCalled();
    expect(service.getAutoCaptureState().active).toBe(true);
    expect(service.getAutoCaptureState().taskId).toBe(fg.task!.id);
    expect(taskStore.getTask(fg.task!.id)?.status).toBe('preparing');
    await service.dispose();
  });

  it('#03: interrupted web task with pending audio chunks resumes web route end-to-end instead of ASR-only shortcut', async () => {
    const { ctx, taskStore } = createTempEnv();
    const service = new VideoDistillServiceImpl();
    service.setContext(ctx);

    const framePng = makeTinyPng();
    const bgStart = await service.startBackgroundWebSession(
      {
        mode: 'auto_capture',
        url: 'https://course.example.edu/ep-resume',
        title: '中断续录课',
        captureAudio: true,
        asrMode: 'offline'
      },
      async () => ({
        png: framePng,
        anchorSeconds: 10,
        durationSeconds: 120,
        url: 'https://course.example.edu/ep-resume',
        title: '中断续录课',
        paused: false,
        ended: false,
        videoWidth: 1280,
        videoHeight: 720,
        captureSource: 'video-canvas'
      })
    );
    expect(bgStart.ok).toBe(true);

    // Persist 1 real WAV chunk, then seal as interrupted pause.
    const chunkBuf = Buffer.alloc(1600, 1);
    chunkBuf.write('RIFF', 0);
    const ingestRes = await service.ingestBackgroundAudioChunk({
      taskId: bgStart.task!.id,
      captureSessionId: bgStart.captureSessionId!,
      wav: new Uint8Array(chunkBuf),
      durationSeconds: 2,
      windowEndSeconds: 12,
      videoStartSeconds: 10,
      videoEndSeconds: 12,
      sampleRate: 16_000,
      chunkSeq: 1,
      courseUrl: 'https://course.example.edu/ep-resume',
      splitReason: 'interval',
      final: false
    });
    expect(ingestRes.ok).toBe(true);
    const sealed = await service.sealBackgroundWebSession(
      bgStart.task!.id,
      bgStart.captureSessionId!,
      { reason: 'pause', tailConfirmed: true }
    );
    expect(sealed.ok).toBe(true);
    const pausedTask = taskStore.getTask(bgStart.task!.id)!;
    expect(pausedTask.status).toBe('preparing');
    expect(pausedTask.interruptedAt).toBeTruthy();
    expect(pausedTask.pendingAudioChunks).toBeGreaterThanOrEqual(1);

    // Feed that REAL sealed interrupted task into PrepareQueueScheduler!
    const callOrder: string[] = [];
    const resumedTaskIds: Array<string | null> = [];
    const webRunner: BackgroundWebPrepareRunner = {
      isAvailable: () => true,
      runItem: async (item) => {
        callOrder.push(`web:${item.route}`);
        resumedTaskIds.push(item.taskId);
        taskStore.updateTask({ id: item.taskId!, status: 'ready_for_agent', interruptedAt: null });
        return { ok: true, taskId: item.taskId, needsOfflineAsr: true };
      }
    };
    const scheduler = new PrepareQueueScheduler({
      taskStore,
      webRunner,
      downloadAndSplit: async () => {
        callOrder.push('download');
        return {
          ok: false,
          task: null,
          needsOfflineAsr: false,
          aborted: false,
          reasonCode: 'download_failed',
          reasonText: 'should not download',
          rateLimited: false,
          eligibleForWebFallback: false
        };
      },
      runOfflineAsr: async (taskId) => {
        callOrder.push(`asr:${taskId}`);
        taskStore.updateTask({ id: taskId, pendingAudioChunks: 0, failedAudioChunks: 0 });
        return { ok: true };
      }
    });

    const enq = scheduler.enqueue({ source: 'tasks', itemIds: [pausedTask.id] });
    expect(enq.ok).toBe(true);
    await waitFor(() => callOrder.includes(`asr:${pausedTask.id}`));
    await flushMicrotasks();

    expect(callOrder).toEqual(['web:web', `asr:${pausedTask.id}`]);
    expect(resumedTaskIds).toEqual([pausedTask.id]);
    expect(scheduler.getBatchView(enq.batch!.id)?.items[0]?.status).toBe('done');
    await service.dispose();
  });

  it('#04: paused 0-material download restarts cleanly and never reports a preparing task as done', async () => {
    const { ctx, taskStore, dir } = createTempEnv();
    const service = new VideoDistillServiceImpl();
    service.setContext(ctx);

    const pausedDl = taskStore.createTask({
      kind: 'web_distill',
      status: 'preparing',
      source: 'download_url',
      title: 'Paused Download',
      sourceUrl: 'https://www.bilibili.com/video/BV1dlpause01',
      day: '2026-12-31',
      interruptedAt: '2026-12-31T00:00:00.000Z'
    });

    // Put a deterministic fake yt-dlp on PATH so startDownloadUrlLocked genuinely restarts download instead of short-circuiting.
    const binDir = path.join(dir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const markerFile = path.join(dir, 'ytdlp-invoked.txt');
    const fakeYtDlp = path.join(binDir, 'yt-dlp');
    fs.writeFileSync(
      fakeYtDlp,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2026.01.01"; exit 0; fi\necho "invoked" > "${markerFile}"\necho "HTTP Error 500" >&2\nexit 1\n`,
      { mode: 0o755 }
    );
    const oldPath = process.env.PATH ?? '';
    process.env.PATH = `${binDir}${path.delimiter}${oldPath}`;
    try {
      const outcome = await service.prepareDownloadUrlForQueue({
        mode: 'download_url',
        url: 'https://www.bilibili.com/video/BV1dlpause01',
        title: 'Paused Download',
        asrMode: 'offline'
      });
      // Re-invoked yt-dlp on the SAME taskId (not short-circuited as fake ok:true!).
      expect(fs.existsSync(markerFile)).toBe(true);
      expect(outcome.ok).toBe(false);
      expect(outcome.task?.id).toBe(pausedDl.id);
    } finally {
      process.env.PATH = oldPath;
    }

    // Scheduler defense-in-depth: ok:true with still-preparing task must be marked failed, never done.
    const stuckTask = taskStore.createTask({
      kind: 'web_distill',
      status: 'preparing',
      source: 'download_url',
      title: 'Stuck Preparing',
      sourceUrl: 'https://www.youtube.com/watch?v=stuck000001',
      day: '2026-12-31'
    });
    const scheduler = new PrepareQueueScheduler({
      taskStore,
      downloadAndSplit: async () => ({
        ok: true,
        task: taskStore.getTask(stuckTask.id),
        needsOfflineAsr: false,
        aborted: false,
        reasonCode: null,
        reasonText: null,
        rateLimited: false,
        eligibleForWebFallback: false
      }),
      runOfflineAsr: async () => ({ ok: true })
    });
    const enq = scheduler.enqueue({ source: 'tasks', itemIds: [stuckTask.id] });
    await waitFor(() => scheduler.getBatchView(enq.batch!.id)?.items[0]?.status === 'failed');
    expect(scheduler.getBatchView(enq.batch!.id)?.items[0]?.status).toBe('failed');
    await service.dispose();
  });

  it('#05: non-macOS track-ended or abort during settleMs keeps window muted and never calls play()', async () => {
    for (const trigger of ['track-ended', 'abort'] as const) {
      let recHandlers: Parameters<BgRecorderBridge['setHandlers']>[0] | null = null;
      const ops: string[] = [];
      let playCalled = false;
      const controller = new AbortController();

      const host = new BackgroundWebPrepareHost({
        platform: 'win32',
        settleMs: 50,
        tailDrainMs: 0,
        intentRegistry: makeIntentRegistry().registry,
        videoFrameProbeScript: '/* frame */',
        sleep: async (ms) => {
          if (ms === 50) {
            if (trigger === 'track-ended') {
              recHandlers?.onEvent('ses-5', 'track-ended', { readyState: 'ended' });
            } else {
              controller.abort();
            }
            return;
          }
          await new Promise<void>((resolve) => setTimeout(resolve, ms));
        },
        createWindow: async (): Promise<BgHiddenWindowHandle> => ({
          webContentsId: 50,
          setAudioMuted: (m) => ops.push(`mute:${m}`),
          loadURL: async () => undefined,
          getURL: () => 'https://course.example.edu/ep-5',
          getTitle: () => 'Ep 5',
          getContentBounds: () => ({ width: 1280, height: 720 }),
          getZoomFactor: () => 1,
          executeJavaScript: async <T,>(script: string): Promise<T> => {
            if (script.includes('v.play()')) {
              playCalled = true;
              return { ok: true } as T;
            }
            if (script.includes('playbackRate =')) {
              return { ok: true, paused: true, currentTime: 0, duration: 30 } as T;
            }
            if (script.includes('v.pause()')) {
              ops.push('pause-script');
              return { ok: true, paused: true, currentTime: 0 } as T;
            }
            return makeProbe({ url: 'https://course.example.edu/ep-5' }) as T;
          },
          capturePageRect: async () => makeTinyPng(),
          isDestroyed: () => false,
          destroy: () => undefined
        }),
        recorder: {
          getWebContentsId: async () => 5,
          start: async (sessionId) => ({
            sessionId,
            sampleRate: 48_000,
            contextState: 'running',
            trackReadyState: 'live',
            audioTrackCount: 1,
            videoTrackCount: 1,
            captureMode: 'worklet',
            workletReady: true
          }),
          stop: async () => null,
          setHandlers: (h) => {
            recHandlers = h;
          },
          dispose: async () => undefined
        },
        service: {
          startBackgroundWebSession: async () => ({
            ok: true,
            captureSessionId: 'ses-5',
            task: { id: 'task-5' } as DistillTask
          }),
          ingestBackgroundAudioChunk: async () => ({ ok: true, persisted: true }),
          sealBackgroundWebSession: async (tid) => ({
            ok: true,
            task: { id: tid, status: 'preparing' } as DistillTask,
            needsOfflineAsr: false
          })
        }
      });

      const res = await host.runItem(
        makeItem({ rawSourceUrl: 'https://course.example.edu/ep-5' }),
        controller.signal
      );
      expect(res.ok).toBe(false);
      expect(ops).not.toContain('mute:false');
      expect(playCalled).toBe(false);
      expect(ops.indexOf('mute:true')).toBeLessThan(ops.indexOf('pause-script'));
    }
  });

  it('#06: hanging play() and cleanup scripts time out and free the sole web slot; stalled playback exits cleanly', async () => {
    const { taskStore } = createTempEnv();
    const destroyedWins: string[] = [];
    const seenUrls: string[] = [];

    const host = new BackgroundWebPrepareHost({
      platform: 'darwin',
      scriptTimeoutMs: 70,
      cleanupScriptTimeoutMs: 60,
      stallTimeoutMs: 120,
      pollIntervalMs: 20,
      settleMs: 0,
      tailDrainMs: 0,
      intentRegistry: makeIntentRegistry().registry,
      videoFrameProbeScript: '/* frame */',
      createWindow: async (): Promise<BgHiddenWindowHandle> => {
        let currentUrl = '';
        return {
          webContentsId: 60 + seenUrls.length,
          setAudioMuted: () => undefined,
          loadURL: async (u) => {
            currentUrl = u;
            seenUrls.push(u);
          },
          getURL: () => currentUrl,
          getTitle: () => 'Ep 6',
          getContentBounds: () => ({ width: 1280, height: 720 }),
          getZoomFactor: () => 1,
          executeJavaScript: async <T,>(script: string): Promise<T> => {
            if (currentUrl.includes('hang-play') && script.includes('v.play()')) {
              return new Promise<T>(() => undefined);
            }
            if (currentUrl.includes('hang-play') && script.includes('v.pause()') && !script.includes('playbackRate =')) {
              return new Promise<T>(() => undefined);
            }
            if (script.includes('playbackRate =')) {
              return { ok: true, paused: true, currentTime: 5, duration: 100 } as T;
            }
            if (script.includes('v.play()')) {
              return { ok: true, paused: false, currentTime: 5 } as T;
            }
            if (script.includes('v.pause()')) {
              return { ok: true, paused: true, currentTime: 5 } as T;
            }
            // stalled: currentTime never moves past 5, ended stays false
            return makeProbe({ url: currentUrl, currentTime: 5, ended: false }) as T;
          },
          capturePageRect: async () => makeTinyPng(),
          isDestroyed: () => false,
          destroy: () => {
            destroyedWins.push(currentUrl);
          }
        };
      },
      recorder: {
        getWebContentsId: async () => 6,
        start: async (sessionId) => ({
          sessionId,
          sampleRate: 48_000,
          contextState: 'running',
          trackReadyState: 'live',
          audioTrackCount: 1,
          videoTrackCount: 1,
          captureMode: 'worklet',
          workletReady: true
        }),
        stop: async () => null,
        setHandlers: () => undefined,
        dispose: async () => undefined
      },
      service: {
        startBackgroundWebSession: async (input) => ({
          ok: true,
          captureSessionId: `ses-${seenUrls.length}`,
          task: { id: `task-${seenUrls.length}`, sourceUrl: input.url } as DistillTask
        }),
        ingestBackgroundAudioChunk: async () => ({ ok: true, persisted: true }),
        sealBackgroundWebSession: async (tid) => ({
          ok: true,
          task: { id: tid, status: 'preparing' } as DistillTask,
          needsOfflineAsr: false
        })
      }
    });

    const t1 = taskStore.createTask({
      kind: 'web_distill',
      status: 'preparing',
      title: 'Hang Play',
      sourceUrl: 'https://course.example.edu/hang-play',
      day: '2026-12-31',
      interruptedAt: '2026-12-31T00:00:00Z'
    });
    const t2 = taskStore.createTask({
      kind: 'web_distill',
      status: 'preparing',
      title: 'Stalled Video',
      sourceUrl: 'https://course.example.edu/stalled',
      day: '2026-12-31',
      interruptedAt: '2026-12-31T00:00:00Z'
    });

    const scheduler = new PrepareQueueScheduler({
      taskStore,
      webRunner: host,
      downloadAndSplit: async () => ({
        ok: false,
        task: null,
        needsOfflineAsr: false,
        aborted: false,
        reasonCode: 'download_failed',
        reasonText: 'unused',
        rateLimited: false,
        eligibleForWebFallback: false
      }),
      runOfflineAsr: async () => ({ ok: true })
    });

    const enq = scheduler.enqueue({ source: 'tasks', itemIds: [t1.id, t2.id] });
    await waitFor(() => destroyedWins.length === 2, 3000);
    await flushMicrotasks();

    expect(scheduler.getActiveSlotCounts().web).toBe(0);
    const items = scheduler.getBatchView(enq.batch!.id)!.items;
    expect(items[0]?.status).toBe('failed');
    expect(items[0]?.reasonText).toContain('超时');
    expect(items[1]?.status).toBe('paused');
    expect(items[1]?.reasonText).toContain('未前进');
  });

  it('#07: chunk write failure or seal failure never reports success (and service rejects unconfirmed tail)', async () => {
    const { ctx, taskStore } = createTempEnv();
    const service = new VideoDistillServiceImpl();
    service.setContext(ctx);
    const bgStart = await service.startBackgroundWebSession(
      {
        mode: 'auto_capture',
        url: 'https://course.example.edu/ep-7',
        title: 'Tail Fail',
        captureAudio: true
      },
      async () => ({
        png: makeTinyPng(),
        anchorSeconds: 1,
        durationSeconds: 10,
        url: 'https://course.example.edu/ep-7',
        title: 'Tail Fail',
        paused: false,
        ended: false,
        videoWidth: 1280,
        videoHeight: 720,
        captureSource: 'video-canvas'
      })
    );
    const refused = await service.sealBackgroundWebSession(
      bgStart.task!.id,
      bgStart.captureSessionId!,
      { reason: 'ended', tailConfirmed: false, error: '尾段写入失败' }
    );
    expect(refused.ok).toBe(false);
    expect(taskStore.getTask(bgStart.task!.id)?.status).toBe('preparing');
    expect(taskStore.getTask(bgStart.task!.id)?.interruptedAt).toBeTruthy();
    await service.dispose();

    // Host downgrades natural ended when ingest rejects tail or seal throws.
    for (const mode of ['chunk-reject', 'seal-throw'] as const) {
      let recHandlers: Parameters<BgRecorderBridge['setHandlers']>[0] | null = null;
      let poll = 0;
      const host = new BackgroundWebPrepareHost({
        pollIntervalMs: 10,
        settleMs: 0,
        tailDrainMs: 0,
        intentRegistry: makeIntentRegistry().registry,
        videoFrameProbeScript: '/* frame */',
        createWindow: async (): Promise<BgHiddenWindowHandle> => ({
          webContentsId: 70,
          setAudioMuted: () => undefined,
          loadURL: async () => undefined,
          getURL: () => 'https://course.example.edu/ep-7',
          getTitle: () => 'Ep 7',
          getContentBounds: () => ({ width: 1280, height: 720 }),
          getZoomFactor: () => 1,
          executeJavaScript: async <T,>(script: string): Promise<T> => {
            if (script.includes('v.play()')) {
              recHandlers?.onChunk('ses-7', 48_000, makeSineFloat32(440, 48_000, 0.8));
              return { ok: true } as T;
            }
            if (script.includes('playbackRate =')) {
              return { ok: true, paused: true, currentTime: 0, duration: 5 } as T;
            }
            if (script.includes('v.pause()')) {
              return { ok: true, paused: true, currentTime: 5, ended: true } as T;
            }
            poll += 1;
            return makeProbe({
              url: 'https://course.example.edu/ep-7',
              currentTime: poll >= 2 ? 5 : 1,
              ended: poll >= 2
            }) as T;
          },
          capturePageRect: async () => makeTinyPng(),
          isDestroyed: () => false,
          destroy: () => undefined
        }),
        recorder: {
          getWebContentsId: async () => 7,
          start: async (sessionId) => ({
            sessionId,
            sampleRate: 48_000,
            contextState: 'running',
            trackReadyState: 'live',
            audioTrackCount: 1,
            videoTrackCount: 1,
            captureMode: 'worklet',
            workletReady: true
          }),
          stop: async () => null,
          setHandlers: (h) => {
            recHandlers = h;
          },
          dispose: async () => undefined
        },
        service: {
          startBackgroundWebSession: async () => ({
            ok: true,
            captureSessionId: 'ses-7',
            task: { id: 'task-7' } as DistillTask
          }),
          ingestBackgroundAudioChunk: async () =>
            mode === 'chunk-reject'
              ? { ok: false, persisted: false, error: 'disk full' }
              : { ok: true, persisted: true },
          sealBackgroundWebSession: async () => {
            if (mode === 'seal-throw') throw new Error('seal boom');
            return { ok: false, task: { id: 'task-7', status: 'preparing' } as DistillTask, needsOfflineAsr: false };
          }
        }
      });

      const res = await host.runItem(
        makeItem({ rawSourceUrl: 'https://course.example.edu/ep-7' }),
        new AbortController().signal
      );
      expect(res.ok).toBe(false);
    }
  });

  it('#08: honors captureAudio=false across effectiveCaptureAudio, BackgroundWebPrepareHost, and TaskStore persistence', async () => {
    expect(effectiveCaptureAudio('slide_deck', false)).toBe(false);
    expect(effectiveCaptureAudio('audio_only', false)).toBe(true);

    const { ctx, taskStore } = createTempEnv();
    const service = new VideoDistillServiceImpl();
    service.setContext(ctx);
    const created = await service.startBackgroundWebSession(
      {
        mode: 'auto_capture',
        url: 'https://course.example.edu/ep-silent-setting',
        title: 'No Audio Mode',
        contentProfile: 'slide_deck',
        captureAudio: false
      },
      async () => null
    );
    expect(created.ok).toBe(true);
    expect(taskStore.getTask(created.task!.id)?.captureAudio).toBe(false);
    await service.dispose();

    const mutes: boolean[] = [];
    const recorderStart = vi.fn();
    let passedCaptureAudio: boolean | undefined;
    const intentReg = makeIntentRegistry();
    let poll = 0;

    const host = new BackgroundWebPrepareHost({
      platform: 'win32',
      pollIntervalMs: 10,
      settleMs: 0,
      tailDrainMs: 0,
      getContentProfile: () => 'slide_deck',
      getCaptureAudio: () => false,
      intentRegistry: intentReg.registry,
      videoFrameProbeScript: '/* frame */',
      createWindow: async (): Promise<BgHiddenWindowHandle> => ({
        webContentsId: 80,
        setAudioMuted: (m) => mutes.push(m),
        loadURL: async () => undefined,
        getURL: () => 'https://course.example.edu/ep-8',
        getTitle: () => 'Ep 8',
        getContentBounds: () => ({ width: 1280, height: 720 }),
        getZoomFactor: () => 1,
        executeJavaScript: async <T,>(script: string): Promise<T> => {
          if (script.includes('playbackRate =')) {
            return { ok: true, paused: true, currentTime: 0, duration: 5 } as T;
          }
          if (script.includes('v.play()')) {
            return { ok: true } as T;
          }
          if (script.includes('v.pause()')) {
            return { ok: true, paused: true, currentTime: 5, ended: true } as T;
          }
          poll += 1;
          return makeProbe({
            url: 'https://course.example.edu/ep-8',
            currentTime: poll >= 2 ? 5 : 1,
            ended: poll >= 2
          }) as T;
        },
        capturePageRect: async () => makeTinyPng(),
        isDestroyed: () => false,
        destroy: () => undefined
      }),
      recorder: {
        getWebContentsId: async () => {
          throw new Error('must not touch recorder when captureAudio=false');
        },
        start: recorderStart,
        stop: async () => null,
        setHandlers: () => undefined,
        dispose: async () => undefined
      },
      service: {
        startBackgroundWebSession: async (input) => {
          passedCaptureAudio = input.captureAudio;
          return {
            ok: true,
            captureSessionId: 'ses-8',
            task: { id: 'task-8', captureAudio: false } as DistillTask
          };
        },
        ingestBackgroundAudioChunk: async () => {
          throw new Error('must not ingest audio when captureAudio=false');
        },
        sealBackgroundWebSession: async (tid) => ({
          ok: true,
          task: { id: tid, status: 'ready_for_agent', captureAudio: false } as DistillTask,
          needsOfflineAsr: true
        })
      }
    });

    const res = await host.runItem(
      makeItem({ rawSourceUrl: 'https://course.example.edu/ep-8' }),
      new AbortController().signal
    );
    expect(res.ok).toBe(true);
    expect(res.needsOfflineAsr).toBe(false);
    expect(passedCaptureAudio).toBe(false);
    expect(recorderStart).not.toHaveBeenCalled();
    expect(mutes).not.toContain(false);
    expect(intentReg.setCalls.every((entry) => entry === null)).toBe(true);
  });

  it('#09: retrying a single failed item in a paused batch keeps batch paused and does not dispatch siblings', async () => {
    const { taskStore } = createTempEnv();
    const tA = taskStore.createTask({
      kind: 'web_distill',
      status: 'queued',
      title: 'A',
      sourceUrl: 'https://www.bilibili.com/video/BV1retryA0001',
      day: '2026-12-31'
    });
    const tB = taskStore.createTask({
      kind: 'web_distill',
      status: 'queued',
      title: 'B',
      sourceUrl: 'https://www.youtube.com/watch?v=retryB00001',
      day: '2026-12-31'
    });
    const tC = taskStore.createTask({
      kind: 'web_distill',
      status: 'queued',
      title: 'C',
      sourceUrl: 'https://www.douyin.com/video/70000000001',
      day: '2026-12-31'
    });

    const dispatched: string[] = [];
    const scheduler = new PrepareQueueScheduler({
      taskStore,
      downloadAndSplit: async (req) => {
        dispatched.push(req.item.title);
        const ready = taskStore.updateTask({ id: req.item.taskId!, status: 'ready_for_agent' });
        return {
          ok: true,
          task: ready,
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

    const enq = scheduler.enqueue({ source: 'tasks', itemIds: [tA.id, tB.id, tC.id] });
    const batchId = enq.batch!.id;
    scheduler.pause(batchId);
    await flushMicrotasks();
    dispatched.length = 0;

    // Simulate A failed while B and C remain queued inside a paused batch.
    const batch = scheduler.getBatchView(batchId)!;
    const itemA = batch.items.find((i) => i.title === 'A')!;
    const itemB = batch.items.find((i) => i.title === 'B')!;
    const itemC = batch.items.find((i) => i.title === 'C')!;
    taskStore.updatePrepareBatchItem(itemA.id, { status: 'failed', reasonCode: 'download_failed', reasonText: '临时失败' });
    taskStore.updatePrepareBatchItem(itemB.id, { status: 'queued' });
    taskStore.updatePrepareBatchItem(itemC.id, { status: 'queued' });
    taskStore.updatePrepareBatchStatus(batchId, 'paused');

    const retried = scheduler.retryItem(itemA.id);
    expect(retried.ok).toBe(true);
    await waitFor(() => dispatched.includes('A'));
    await flushMicrotasks();

    expect(dispatched).toEqual(['A']);
    const after = scheduler.getBatchView(batchId)!;
    expect(after.status).toBe('paused');
    expect(after.items.find((i) => i.id === itemB.id)?.status).toBe('queued');
    expect(after.items.find((i) => i.id === itemC.id)?.status).toBe('queued');
  });

  it('#10: seeks new tasks to 0, unmutes <video> element, uses measured currentTime, and warns on all-zero PCM', async () => {
    const script = buildBgPauseAndPrepareScript({
      playbackRate: 1,
      seekSeconds: 0,
      ensureUnmuted: true,
      seekTimeoutMs: 1000
    });
    expect(script).toContain('v.muted = false');
    expect(script).toContain('v.volume = 1');
    expect(script).toContain('const targetSeek = 0;');
    expect(script).toContain("addEventListener('seeked'");

    // Case A: resumed task measures currentTime=125 -> audio chunk timeline starts at 125 (not hardcoded 0).
    let recHandlers: Parameters<BgRecorderBridge['setHandlers']>[0] | null = null;
    const capturedChunks: DistillAudioChunkPayload[] = [];
    const prepareScripts: string[] = [];
    let poll = 0;
    const makeHost = (allZero: boolean, resumeSeekSeconds: number | null) =>
      new BackgroundWebPrepareHost({
        pollIntervalMs: 10,
        settleMs: 0,
        tailDrainMs: 0,
        intentRegistry: makeIntentRegistry().registry,
        videoFrameProbeScript: '/* frame */',
        createWindow: async (): Promise<BgHiddenWindowHandle> => ({
          webContentsId: 100,
          setAudioMuted: () => undefined,
          loadURL: async () => undefined,
          getURL: () => 'https://course.example.edu/ep-10',
          getTitle: () => 'Ep 10',
          getContentBounds: () => ({ width: 1280, height: 720 }),
          getZoomFactor: () => 1,
          executeJavaScript: async <T,>(js: string): Promise<T> => {
            if (js.includes('playbackRate =')) {
              prepareScripts.push(js);
              return {
                ok: true,
                paused: true,
                currentTime: resumeSeekSeconds ? 125 : 0,
                duration: 600
              } as T;
            }
            if (js.includes('v.play()')) {
              recHandlers?.onChunk(
                'ses-10',
                48_000,
                allZero ? new Float32Array(48_000) : makeSineFloat32(440, 48_000, 0.8)
              );
              return { ok: true } as T;
            }
            if (js.includes('v.pause()')) {
              return { ok: true, paused: true, currentTime: 130, ended: true } as T;
            }
            poll += 1;
            return makeProbe({
              url: 'https://course.example.edu/ep-10',
              currentTime: poll >= 2 ? 130 : (resumeSeekSeconds ? 125 : 1),
              duration: 600,
              ended: poll >= 2
            }) as T;
          },
          capturePageRect: async () => makeTinyPng(),
          isDestroyed: () => false,
          destroy: () => undefined
        }),
        recorder: {
          getWebContentsId: async () => 10,
          start: async (sessionId) => ({
            sessionId,
            sampleRate: 48_000,
            contextState: 'running',
            trackReadyState: 'live',
            audioTrackCount: 1,
            videoTrackCount: 1,
            captureMode: 'worklet',
            workletReady: true
          }),
          stop: async () => null,
          setHandlers: (h) => {
            recHandlers = h;
          },
          dispose: async () => undefined
        },
        service: {
          startBackgroundWebSession: async () => ({
            ok: true,
            captureSessionId: 'ses-10',
            task: { id: 'task-10' } as DistillTask,
            resumeSeekSeconds
          }),
          ingestBackgroundAudioChunk: async (payload) => {
            capturedChunks.push(payload);
            return { ok: true, persisted: true };
          },
          sealBackgroundWebSession: async (tid) => ({
            ok: true,
            task: { id: tid, status: 'ready_for_agent' } as DistillTask,
            needsOfflineAsr: true
          })
        }
      });

    const okRes = await makeHost(false, 120).runItem(
      makeItem({ rawSourceUrl: 'https://course.example.edu/ep-10' }),
      new AbortController().signal
    );
    expect(okRes.ok).toBe(true);
    expect(capturedChunks[0]?.videoStartSeconds).toBe(125);
    expect(prepareScripts.some((s) => s.includes('const targetSeek = 120;'))).toBe(true);

    // Case B: all-zero PCM on a brand-new task warns clearly instead of reporting silent success.
    prepareScripts.length = 0;
    poll = 0;
    const silentRes = await makeHost(true, null).runItem(
      makeItem({ rawSourceUrl: 'https://course.example.edu/ep-10' }),
      new AbortController().signal
    );
    expect(silentRes.ok).toBe(false);
    expect(silentRes.needsAction).toBe(true);
    expect(silentRes.reasonCode).toBe('audio_silent');
    expect(silentRes.reasonText).toContain('静音');
    expect(prepareScripts.some((s) => s.includes('const targetSeek = 0;'))).toBe(true);
  });

  it('#11: accepts tail PCM arriving during drain window and worklet flush on normal stop', async () => {
    const html = fs.readFileSync(
      path.resolve(process.cwd(), 'resources/bg-recorder/recorder.html'),
      'utf8'
    );
    expect(html).toContain("msg.type === 'flush'");
    expect(html).toContain("type: 'flushed'");
    expect(html).toContain("st.tap.port.postMessage({ type: 'flush' })");

    let recHandlers: Parameters<BgRecorderBridge['setHandlers']>[0] | null = null;
    const ingested: DistillAudioChunkPayload[] = [];
    let poll = 0;

    const host = new BackgroundWebPrepareHost({
      pollIntervalMs: 10,
      settleMs: 0,
      tailDrainMs: 25,
      intentRegistry: makeIntentRegistry().registry,
      videoFrameProbeScript: '/* frame */',
      sleep: async (ms) => {
        if (ms === 25) {
          // Trailing chunk emitted during the 250ms drain window!
          recHandlers?.onChunk('ses-11', 48_000, makeSineFloat32(440, 48_000, 0.5));
          return;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, ms));
      },
      createWindow: async (): Promise<BgHiddenWindowHandle> => ({
        webContentsId: 110,
        setAudioMuted: () => undefined,
        loadURL: async () => undefined,
        getURL: () => 'https://course.example.edu/ep-11',
        getTitle: () => 'Ep 11',
        getContentBounds: () => ({ width: 1280, height: 720 }),
        getZoomFactor: () => 1,
        executeJavaScript: async <T,>(script: string): Promise<T> => {
          if (script.includes('v.play()')) {
            recHandlers?.onChunk('ses-11', 48_000, makeSineFloat32(440, 48_000, 0.5));
            return { ok: true } as T;
          }
          if (script.includes('playbackRate =')) {
            return { ok: true, paused: true, currentTime: 0, duration: 2 } as T;
          }
          if (script.includes('v.pause()')) {
            return { ok: true, paused: true, currentTime: 2, ended: true } as T;
          }
          poll += 1;
          return makeProbe({
            url: 'https://course.example.edu/ep-11',
            currentTime: poll >= 2 ? 2 : 0.5,
            duration: 2,
            ended: poll >= 2
          }) as T;
        },
        capturePageRect: async () => makeTinyPng(),
        isDestroyed: () => false,
        destroy: () => undefined
      }),
      recorder: {
        getWebContentsId: async () => 11,
        start: async (sessionId) => ({
          sessionId,
          sampleRate: 48_000,
          contextState: 'running',
          trackReadyState: 'live',
          audioTrackCount: 1,
          videoTrackCount: 1,
          captureMode: 'worklet',
          workletReady: true
        }),
        stop: async (sessionId) => {
          // Final <2048 worklet flush chunk emitted right inside stop()!
          recHandlers?.onChunk(sessionId, 48_000, makeSineFloat32(440, 48_000, 0.03));
          return null;
        },
        setHandlers: (h) => {
          recHandlers = h;
        },
        dispose: async () => undefined
      },
      service: {
        startBackgroundWebSession: async () => ({
          ok: true,
          captureSessionId: 'ses-11',
          task: { id: 'task-11' } as DistillTask
        }),
        ingestBackgroundAudioChunk: async (payload) => {
          ingested.push(payload);
          return { ok: true, persisted: true };
        },
        sealBackgroundWebSession: async (tid) => ({
          ok: true,
          task: { id: tid, status: 'ready_for_agent' } as DistillTask,
          needsOfflineAsr: true
        })
      }
    });

    const res = await host.runItem(
      makeItem({ rawSourceUrl: 'https://course.example.edu/ep-11' }),
      new AbortController().signal
    );
    expect(res.ok).toBe(true);
    // 0.5s main + 0.5s drain + 0.03s worklet flush = ~1.03s total!
    expect(ingested[0]?.durationSeconds).toBeGreaterThan(1.0);
  });

  it('#12: classifies main-document HTTP 412 and 429 as structured rateLimited and triggers breaker', async () => {
    expect(classifyBgPageAccessIssue({ url: 'https://www.bilibili.com/video/BV1', httpStatus: 412 })).toMatchObject({
      reasonCode: 'rate_limited',
      rateLimited: true
    });
    expect(classifyBgPageAccessIssue({ url: 'https://www.bilibili.com/video/BV1', httpStatus: 429 })).toMatchObject({
      reasonCode: 'rate_limited',
      rateLimited: true
    });

    const host = new BackgroundWebPrepareHost({
      intentRegistry: makeIntentRegistry().registry,
      videoFrameProbeScript: '/* frame */',
      createWindow: async (): Promise<BgHiddenWindowHandle> => ({
        webContentsId: 120,
        setAudioMuted: () => undefined,
        loadURL: async () => undefined,
        getURL: () => 'https://www.bilibili.com/video/BV1412',
        getTitle: () => '412',
        getContentBounds: () => ({ width: 1280, height: 720 }),
        getZoomFactor: () => 1,
        getLastMainFrameHttpStatus: () => 412,
        executeJavaScript: async <T,>() => makeProbe({ hasPlayableVideo: false }) as T,
        capturePageRect: async () => null,
        isDestroyed: () => false,
        destroy: () => undefined
      }),
      recorder: {
        getWebContentsId: async () => 12,
        start: async () => {
          throw new Error('should not start recorder on 412');
        },
        stop: async () => null,
        setHandlers: () => undefined,
        dispose: async () => undefined
      },
      service: {
        startBackgroundWebSession: async () => {
          throw new Error('should not start session on 412');
        },
        ingestBackgroundAudioChunk: async () => ({ ok: false, persisted: false }),
        sealBackgroundWebSession: async () => ({ ok: false, task: null, needsOfflineAsr: false })
      }
    });

    const res = await host.runItem(
      makeItem({ rawSourceUrl: 'https://www.bilibili.com/video/BV1412', platformKey: 'bilibili' }),
      new AbortController().signal
    );
    expect(res.ok).toBe(false);
    expect(res.needsAction).toBe(true);
    expect(res.rateLimited).toBe(true);
    expect(res.reasonCode).toBe('rate_limited');
  });

  it('#13: reconciles a newly enqueued batch to paused immediately when platform breaker pauses all its items', async () => {
    const { taskStore } = createTempEnv();
    const b1 = taskStore.createTask({
      kind: 'web_distill',
      status: 'queued',
      title: 'Trigger429',
      sourceUrl: 'https://www.bilibili.com/video/BV1trig429',
      day: '2026-12-31'
    });
    const b2 = taskStore.createTask({
      kind: 'web_distill',
      status: 'queued',
      title: 'BlockedNew',
      sourceUrl: 'https://www.bilibili.com/video/BV1blk429',
      day: '2026-12-31'
    });
    const events: Array<{ reason: string; batchId?: string }> = [];
    const scheduler = new PrepareQueueScheduler({
      taskStore,
      onChanged: (e) => events.push(e),
      downloadAndSplit: async () => ({
        ok: false,
        task: null,
        needsOfflineAsr: false,
        aborted: false,
        reasonCode: 'rate_limited',
        reasonText: '平台限流 (429) · 已暂停同平台',
        rateLimited: true,
        eligibleForWebFallback: false
      }),
      runOfflineAsr: async () => ({ ok: true })
    });

    const first = scheduler.enqueue({ source: 'tasks', itemIds: [b1.id] });
    await waitFor(() => scheduler.getBatchView(first.batch!.id)?.status === 'completed');

    events.length = 0;
    const second = scheduler.enqueue({ source: 'tasks', itemIds: [b2.id] });
    await flushMicrotasks();

    const view = scheduler.getBatchView(second.batch!.id)!;
    expect(view.status).toBe('paused');
    expect(view.items[0]?.status).toBe('paused');
    expect(events.some((e) => e.batchId === second.batch!.id && e.reason === 'progress')).toBe(true);
  });

  it('#14: marks batch item failed (never done) when offline ASR reports failedChunks > 0 or leftover pending/failed chunks', async () => {
    const { taskStore } = createTempEnv();
    const partialTask = taskStore.createTask({
      kind: 'web_distill',
      status: 'ready_for_agent',
      title: 'Partial ASR',
      sourceUrl: 'https://course.example.edu/ep-14a',
      day: '2026-12-31',
      hasAudio: true,
      pendingAudioChunks: 1,
      failedAudioChunks: 1
    });
    const leftoverTask = taskStore.createTask({
      kind: 'web_distill',
      status: 'ready_for_agent',
      title: 'Leftover Pending',
      sourceUrl: 'https://course.example.edu/ep-14b',
      day: '2026-12-31',
      hasAudio: true,
      pendingAudioChunks: 2,
      failedAudioChunks: 0
    });

    const scheduler = new PrepareQueueScheduler({
      taskStore,
      downloadAndSplit: async () => ({
        ok: false,
        task: null,
        needsOfflineAsr: false,
        aborted: false,
        reasonCode: 'download_failed',
        reasonText: 'unused',
        rateLimited: false,
        eligibleForWebFallback: false
      }),
      runOfflineAsr: async (taskId) => {
        if (taskId === partialTask.id) {
          return { ok: true, failedChunks: 1, succeededChunks: 2 };
        }
        // Returns ok:true with failedChunks:0, yet DB still has pendingAudioChunks=2!
        return { ok: true, failedChunks: 0, succeededChunks: 1 };
      }
    });

    const enq = scheduler.enqueue({ source: 'tasks', itemIds: [partialTask.id, leftoverTask.id] });
    await waitFor(() =>
      scheduler.getBatchView(enq.batch!.id)!.items.every((i) => i.status === 'failed')
    );

    const view = scheduler.getBatchView(enq.batch!.id)!;
    expect(view.items[0]?.status).toBe('failed');
    expect(view.items[0]?.reasonText).toContain('部分失败');
    expect(view.items[1]?.status).toBe('failed');
    expect(view.items[1]?.reasonText).toContain('待转写');
    expect(view.counts.done).toBe(0);
  });

  it('#15 (+ #01/#12 adapter): destroys idle hidden recorder window after stop and captures doc-gen / HTTP status', async () => {
    const createdWindows: FakeWindow[] = [];
    const ipcHandlers = new Map<string, (...args: unknown[]) => void>();
    let nextWcId = 1;

    class FakeWebContents extends EventEmitter {
      id = nextWcId++;
      mainFrame = { destroyed: false };
      setAudioMuted = vi.fn();
      setWindowOpenHandler = vi.fn();
      getURL = vi.fn(() => 'https://www.bilibili.com/video/BV1test');
      getTitle = vi.fn(() => 'Test');
      getZoomFactor = vi.fn(() => 1);
      executeJavaScript = vi.fn(async () => ({}));
      capturePage = vi.fn(async () => null);
      send = vi.fn((_channel: string, msg: { reqId: number; op: string }) => {
        const reply = ipcHandlers.get('sd-bg-recorder:reply');
        const ownerWin = createdWindows.find((w) => w.webContents === this);
        if (!reply || !ownerWin) return;
        const data =
          msg.op === 'start'
            ? { sessionId: 's1', sampleRate: 48_000, contextState: 'running', trackReadyState: 'live', audioTrackCount: 1, videoTrackCount: 0, captureMode: 'worklet', workletReady: true }
            : null;
        setImmediate(() => {
          reply({ sender: this, senderFrame: this.mainFrame }, { reqId: msg.reqId, payload: { ok: true, data } });
        });
      });
    }

    class FakeWindow extends EventEmitter {
      webContents = new FakeWebContents();
      destroyed = false;
      setFullScreenable = vi.fn();
      setFullScreen = vi.fn();
      loadFile = vi.fn(async () => undefined);
      loadURL = vi.fn(async () => undefined);
      getContentBounds = vi.fn(() => ({ width: 1280, height: 720 }));
      isDestroyed = vi.fn(() => this.destroyed);
      destroy = vi.fn(() => {
        this.destroyed = true;
        this.emit('closed');
      });
      constructor() {
        super();
        createdWindows.push(this);
      }
    }

    vi.doMock('electron', () => ({
      BrowserWindow: FakeWindow,
      ipcMain: {
        on: (ch: string, fn: (...args: unknown[]) => void) => ipcHandlers.set(ch, fn),
        removeAllListeners: (ch: string) => ipcHandlers.delete(ch)
      },
      session: {
        fromPartition: () => ({})
      }
    }));

    const { createElectronBgRecorderAdapter } = await import('../../src/main/bgRecorder/electronAdapter');
    const intentReg = makeIntentRegistry();
    const adapter = createElectronBgRecorderAdapter({
      recorderHtmlFile: '/fake/recorder.html',
      recorderPreloadFile: '/fake/preload.js',
      intentRegistry: intentReg.registry,
      installSessionPolicies: () => undefined
    });

    const bgHandle = await adapter.createWindow();
    const bgWin = createdWindows[0]!;
    expect(bgHandle.getDocumentGeneration?.()).toBe(0);

    // Pin intent to doc generation 0, then trigger cross-document navigation -> intent revoked immediately!
    intentReg.registry.setIntent({
      intentId: 'bg-nav',
      recorderWebContentsId: 99,
      targetWebContentsId: bgHandle.webContentsId,
      targetDocumentGeneration: 0,
      taskId: 't1',
      captureSessionId: 's1',
      generation: 1,
      active: true,
      issuedAtMs: Date.now() - 10,
      expiresAtMs: Date.now() + 5000
    });
    bgWin.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: 'https://www.bilibili.com/video/BV2other' });
    expect(bgHandle.getDocumentGeneration?.()).toBe(1);
    expect(adapter.getActiveTargetDocumentGeneration()).toBe(1);
    expect(intentReg.registry.getIntent()).toBeNull();

    // Main-frame did-navigate records HTTP 412 status code.
    bgWin.webContents.emit('did-navigate', {}, 'https://www.bilibili.com/video/BV2other', 412);
    expect(bgHandle.getLastMainFrameHttpStatus?.()).toBe(412);

    // Recorder window is destroyed automatically when stop() finishes so it never blocks Windows window-all-closed!
    await adapter.recorder.start('s1');
    const recWin = createdWindows[1]!;
    expect(recWin.isDestroyed()).toBe(false);
    await adapter.recorder.stop('s1');
    expect(recWin.isDestroyed()).toBe(true);
    expect(adapter.getRecorderWebContents()).toBeNull();
    expect(adapter.destroyRecorderWindowIfIdle()).toBe(false);

    bgHandle.destroy();
    await adapter.recorder.dispose();

    // Static guard: main.ts wires maybeDestroyBgRecorderIfNoVisibleWindows on window close events.
    const mainSource = fs.readFileSync(path.resolve(process.cwd(), 'src/main/main.ts'), 'utf8');
    expect(mainSource.match(/maybeDestroyBgRecorderIfNoVisibleWindows\(\)/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
  });
});
