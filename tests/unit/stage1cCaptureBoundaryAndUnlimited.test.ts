import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnnotationStore } from '../../src/core/annotationStore';
import type { PluginKernelContext, TranscriberLike } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import { ForegroundDistillController, type ForegroundDistillServiceLike } from '../../src/main/foregroundDistillController';
import {
  isDouyinShortUrl,
  resolveDouyinShortUrl,
  type ShortUrlHttpResponse
} from '../../src/main/resolveDouyinShortUrl';
import {
  buildVideoMcpStatus,
  handleVideoMcpRoute,
  projectVideoTask,
  type VideoMcpContext
} from '../../src/main/videoMcpRoutes';
import {
  computeSettleReprobeDelayMs,
  computeVideoTimePollMs
} from '../../src/plugins/video-distill/sceneDetector';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import {
  isResolvableDouyinShortUrl,
  parseWebVideoSource
} from '../../src/renderer/src/modules/desk-home/client';
import { classifyBoundary, isAtFiniteEndFrame, tailGuardWindowSeconds } from '../../src/shared/captureBoundary';
import { effectiveCaptureAudio, resolveFramePolicy } from '../../src/shared/distillPolicy';
import type { CapturedCourseFrame, DistillTask, PlaybackState } from '../../src/shared/tasks';

const DAY = '2026-12-31';
const tempDirs: string[] = [];

function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function waitTick(ms = 20): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await waitTick(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function makeDistinctCardPng(seed: number, sharpOverlay = false): Buffer {
  const width = 160;
  const height = 90;
  const png = new PNG({ width, height });
  const bgR = 24 + ((seed * 53) % 180);
  const bgG = 28 + ((seed * 97) % 180);
  const bgB = 32 + ((seed * 131) % 180);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      const checker = ((Math.floor(x / (6 + (seed % 5))) + Math.floor(y / (5 + (seed % 4)))) + seed) % 2 === 0;
      const band = (y > 10 + (seed % 6) * 8 && y < 28 + (seed % 6) * 8 && x > 14 && x < 146);
      const sharp =
        sharpOverlay &&
        y >= 18 &&
        y <= 72 &&
        x >= 20 &&
        x <= 140 &&
        ((x + y) % 4 === 0 || y % 6 === 0);
      if (sharp) {
        png.data[idx] = 250;
        png.data[idx + 1] = 250;
        png.data[idx + 2] = 250;
      } else if (band) {
        png.data[idx] = 255 - bgR;
        png.data[idx + 1] = 255 - bgG;
        png.data[idx + 2] = 255 - bgB;
      } else if (checker) {
        png.data[idx] = bgR;
        png.data[idx + 1] = bgG;
        png.data[idx + 2] = bgB;
      } else {
        png.data[idx] = Math.min(255, bgR + 40);
        png.data[idx + 1] = Math.min(255, bgG + 35);
        png.data[idx + 2] = Math.min(255, bgB + 30);
      }
      png.data[idx + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

function makeServiceFixture(
  name: string,
  options: {
    scenePollMs?: number;
    getPollIntervalMs?: (base: number, rate: number) => number;
    transcriber?: TranscriberLike;
  } = {}
) {
  const root = makeTmp(`sd-s1c-${name}-`);
  const vaultRoot = makeTmp(`sd-s1c-vault-${name}-`);
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const events = new EventBus();
  const routes = new PluginRouteRegistry();
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot,
    store,
    tasks,
    annotations,
    events,
    routes,
    transcriber: options.transcriber ?? {
      name: 'unit-stub',
      detail: 'unit-stub',
      transcribe: async () => ({
        ok: true,
        segments: [],
        engine: 'unit-stub',
        detail: 'unit-stub'
      })
    },
    getDay: () => DAY,
    getReceiverUrl: () => 'http://127.0.0.1:47821',
    log: () => undefined,
    safeRun: async (_pluginId, _label, fn) => fn()
  };
  const service = new VideoDistillServiceImpl({
    ...(options.scenePollMs !== undefined ? { scenePollMs: options.scenePollMs } : {}),
    ...(options.getPollIntervalMs ? { getPollIntervalMs: options.getPollIntervalMs } : {}),
    finalChunkGraceMs: 0,
    audioStopTimeoutMs: 500,
    disposeDrainTimeoutMs: 500,
    ...(options.transcriber ? { transcriber: options.transcriber } : {})
  });
  service.setContext(ctx);
  return { root, vaultRoot, store, tasks, service, ctx };
}

function makePlayback(overrides: Partial<PlaybackState> = {}): PlaybackState {
  const baseUrl = 'https://www.douyin.com/video/7400000000000000001';
  return {
    found: true,
    currentTime: 10,
    duration: 288.6,
    paused: false,
    ended: false,
    playbackRate: 1,
    seeking: false,
    readyState: 4,
    mediaKey: 'douyin:7400000000000000001',
    videoId: '7400000000000000001',
    media: {
      platform: 'douyin',
      pageUrl: baseUrl,
      mediaKey: 'douyin:7400000000000000001',
      videoId: '7400000000000000001',
      title: '视频 A 标题',
      author: '作者 A',
      src: 'https://cdn.example.test/a.mp4',
      isFeedEntry: false
    },
    ...overrides
  } as PlaybackState;
}

function makeControllerHarness(options: {
  autoFinalizeOnEnded?: boolean;
  pauseReturnsMismatchFirst?: boolean;
  flushGate?: Promise<{ ok: boolean }>;
  onStop?: (input?: unknown) => void;
  getStateError?: Error | null;
} = {}) {
  const taskA: DistillTask = {
    id: 'task_a',
    packId: 'a'.repeat(32),
    kind: 'web_distill',
    status: 'preparing',
    title: '视频 A 标题',
    subject: '',
    course: '视频 A 标题',
    lesson: '01',
    sourceUrl: 'https://www.douyin.com/video/7400000000000000001',
    localPath: null,
    day: DAY,
    progress: 20,
    progressLabel: '采集中',
    frameCount: 5,
    segmentCount: 0,
    durationSeconds: 288.6,
    coverageNote: '',
    asrMode: 'offline',
    asrProvider: 'local-whisper',
    captureAudio: true,
    source: 'web-auto-capture',
    mediaKey: 'douyin:7400000000000000001',
    projectId: null,
    archivedAt: null,
    interruptedAt: null,
    error: null,
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z'
  };
  let active = {
    active: false,
    taskId: null as string | null,
    sourceUrl: null as string | null,
    pageUrl: null as string | null,
    mediaKey: null as string | null,
    captureAudio: true,
    captureSessionId: null as string | null,
    suspendedForLessonSwitch: false
  };
  let currentUrl = taskA.sourceUrl;
  let playback = makePlayback();
  const webOps: Array<Record<string, unknown>> = [];
  const flushes: Array<{ taskId: string; reason: string; captureSessionId?: string }> = [];
  const manualStops: Array<Record<string, unknown>> = [];
  let pauseCalls = 0;

  const taskStore = {
    getTask: (id: string) => (id === taskA.id ? { ...taskA } : null),
    updateTask: (patch: Partial<DistillTask> & { id: string }) => {
      if (patch.id === taskA.id) Object.assign(taskA, patch);
      return { ...taskA };
    },
    listAudioChunks: () => []
  };

  const service: ForegroundDistillServiceLike = {
    getAutoCaptureState: () => {
      if (options.getStateError) throw options.getStateError;
      return { ...active };
    },
    getCaptureLifecycle: (taskId?: string) => {
      if (!active.active || (taskId && taskId !== active.taskId)) {
        return {
          kind: 'none',
          taskId: taskId ?? null,
          captureSessionId: null,
          generation: 0,
          phase: taskA.status === 'ready_for_agent' ? 'sealed' : 'idle',
          boundMedia: null,
          acceptingFrames: false,
          acceptingAudio: false,
          stopReason: null,
          tailConfirmed: null,
          allowedActions: []
        };
      }
      return {
        kind: 'foreground',
        taskId: active.taskId,
        captureSessionId: active.captureSessionId,
        generation: 1,
        phase: 'capturing',
        boundMedia: { mediaKey: active.mediaKey, url: active.sourceUrl },
        acceptingFrames: true,
        acceptingAudio: true,
        stopReason: null,
        tailConfirmed: null,
        allowedActions: ['stop', 'pause']
      };
    },
    startWebDistill: vi.fn(async () => {
      active = {
        active: true,
        taskId: taskA.id,
        sourceUrl: taskA.sourceUrl,
        pageUrl: taskA.sourceUrl,
        mediaKey: taskA.mediaKey,
        captureAudio: true,
        captureSessionId: 'cap_a_1',
        suspendedForLessonSwitch: false
      };
      return { ok: true, task: { ...taskA } };
    }),
    stopWebDistill: vi.fn(async (input?: unknown) => {
      options.onStop?.(input);
      taskA.status = 'ready_for_agent';
      active = {
        active: false,
        taskId: null,
        sourceUrl: null,
        pageUrl: null,
        mediaKey: null,
        captureAudio: false,
        captureSessionId: null,
        suspendedForLessonSwitch: false
      };
      return { ok: true, stoppedTaskId: taskA.id };
    })
  };

  const controller = new ForegroundDistillController({
    getService: () => service,
    getTaskStore: () => taskStore,
    getCurrentCourseUrl: () => currentUrl,
    getPlaybackSnapshot: () => playback,
    isCourseViewVisible: () => true,
    ensureWorkbench: async () => ({ ok: true }),
    navigateCourse: async (url) => {
      currentUrl = url;
      return { ok: true };
    },
    isStartSeqCurrent: () => true,
    getOutputMuted: () => true,
    setOutputMuted: () => true,
    probePlayback: async () => playback,
    runWebOp: async (op) => {
      webOps.push(op as unknown as Record<string, unknown>);
      if (op.op === 'ensure-paused') {
        pauseCalls += 1;
        if (options.pauseReturnsMismatchFirst && pauseCalls === 1 && op.expectedMediaKey) {
          return { ok: false, code: 'MEDIA_MISMATCH' };
        }
      }
      return { ok: true };
    },
    requestAudioFlush: async (taskId, reason, opts) => {
      flushes.push({ taskId, reason, captureSessionId: opts?.captureSessionId });
      if (options.flushGate) return options.flushGate;
      return { ok: true };
    },
    waitForDrain: async () => ({ drained: true, timedOut: false, pendingChunks: 0 }),
    captureCourseFrame: async () => null,
    notifyManualStop: (info) => {
      manualStops.push(info as unknown as Record<string, unknown>);
    }
  });

  return {
    controller,
    service,
    taskA,
    webOps,
    flushes,
    manualStops,
    setCurrentUrl: (url: string) => {
      currentUrl = url;
    },
    setPlayback: (next: PlaybackState) => {
      playback = next;
    },
    setActive: (next: typeof active) => {
      active = next;
    },
    getActive: () => active
  };
}

describe('Stage 1C · Issue #32 capture boundary, auto-pause & MCP stop/cancel', () => {
  it('classifies ended, near_eof, tail_rewind, and identity switches without false positives on mid-video seek or live growth', () => {
    expect(tailGuardWindowSeconds(288.6, 0.5)).toBeCloseTo(1.5, 5);
    expect(isAtFiniteEndFrame(288.55, 288.6, false)).toBe(true);
    expect(isAtFiniteEndFrame(288.55, 288.6, true)).toBe(false);

    const baseState = {
      mediaKey: 'douyin:7400000000000000001',
      videoId: '7400000000000000001',
      canonicalUrl: 'https://www.douyin.com/video/7400000000000000001',
      mediaSrc: 'https://cdn.example.test/a.mp4',
      durationSeconds: 288.6,
      lastAnchorSeconds: 287.8,
      maxObservedAnchor: 287.8,
      sawPlayingOrProgress: true,
      endedArmed: true,
      effectiveStepSec: 0.5
    };

    const ended = classifyBoundary(baseState, {
      found: true,
      currentTime: 288.6,
      durationSeconds: 288.6,
      ended: true,
      mediaKey: 'douyin:7400000000000000001'
    });
    expect(ended).toMatchObject({ boundary: true, kind: 'confirmed', reason: 'ended' });

    const rewind = classifyBoundary(baseState, {
      found: true,
      currentTime: 0.3,
      durationSeconds: 288.6,
      paused: false,
      ended: false,
      mediaKey: 'douyin:7400000000000000001'
    });
    expect(rewind).toMatchObject({ boundary: true, kind: 'confirmed', reason: 'tail_rewind' });
    expect(rewind.cutoffAnchorSeconds).toBeLessThanOrEqual(288.6);

    const mediaChanged = classifyBoundary(baseState, {
      found: true,
      currentTime: 0.2,
      durationSeconds: 180,
      mediaKey: 'douyin:7400000000000000002',
      videoId: '7400000000000000002'
    });
    expect(mediaChanged).toMatchObject({ boundary: true, kind: 'confirmed', reason: 'video_id_changed' });

    // Mid-video manual rewind and live MSE growth never trigger a false boundary.
    const midRewind = classifyBoundary(
      { ...baseState, lastAnchorSeconds: 120, maxObservedAnchor: 120, endedArmed: false },
      { found: true, currentTime: 60, durationSeconds: 288.6, paused: false, ended: false, mediaKey: baseState.mediaKey }
    );
    expect(midRewind.boundary).toBe(false);

    const liveGrowth = classifyBoundary(
      { ...baseState, lastAnchorSeconds: 90, maxObservedAnchor: 90, durationSeconds: 100, endedArmed: false },
      { found: true, currentTime: 96, durationSeconds: 120, paused: false, ended: false, mediaSrc: baseState.mediaSrc }
    );
    expect(liveGrowth.boundary).toBe(false);
  });

  it('A (288.6s) + B auto-next: seals on ended, tail_rewind, and mediaKey switch with proactive ensure-paused and zero B bleed', async () => {
    // 1. ended on A with initial MEDIA_MISMATCH retries unbound pause
    const hEnded = makeControllerHarness({ pauseReturnsMismatchFirst: true });
    await hEnded.controller.start({ url: hEnded.taskA.sourceUrl, autoFinalizeOnEnded: true });
    hEnded.controller.observePlayback(makePlayback({ currentTime: 288.6, duration: 288.6, ended: true, paused: true }));
    await waitFor(() => vi.mocked(hEnded.service.stopWebDistill).mock.calls.length === 1, 2000, 'ended stop');
    const endedPauseOps = hEnded.webOps.filter((op) => op.op === 'ensure-paused');
    expect(endedPauseOps.length).toBeGreaterThanOrEqual(2);
    expect(endedPauseOps[0]?.expectedMediaKey).toBe('douyin:7400000000000000001');
    expect(endedPauseOps[1]?.expectedMediaKey).toBeUndefined();
    expect(hEnded.flushes).toEqual([
      { taskId: 'task_a', reason: 'stop', captureSessionId: 'cap_a_1' }
    ]);
    expect(hEnded.service.stopWebDistill).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedTaskId: 'task_a',
        expectedCaptureSessionId: 'cap_a_1',
        stopReason: 'ended'
      })
    );
    expect(hEnded.taskA.title).toBe('视频 A 标题');

    // 2. No ended flag: direct auto-next / tail rewind resets to 0.2s and pauses unbound immediately
    const hRewind = makeControllerHarness();
    await hRewind.controller.start({ url: hRewind.taskA.sourceUrl, autoFinalizeOnEnded: true });
    hRewind.controller.observePlayback(makePlayback({ currentTime: 287.8, duration: 288.6, paused: false, ended: false }));
    hRewind.controller.observePlayback(
      makePlayback({
        currentTime: 0.2,
        duration: 288.6,
        paused: false,
        ended: false,
        media: { ...makePlayback().media!, title: '视频 B 标题' }
      })
    );
    await waitFor(() => vi.mocked(hRewind.service.stopWebDistill).mock.calls.length === 1, 2000, 'rewind stop');
    const pauseOps = hRewind.webOps.filter((op) => op.op === 'ensure-paused');
    expect(pauseOps.length).toBeGreaterThanOrEqual(1);
    expect(pauseOps[0]?.expectedMediaKey).toBeUndefined();
    expect(hRewind.service.stopWebDistill).toHaveBeenCalledWith(
      expect.objectContaining({ stopReason: 'tail_rewind' })
    );
    expect(hRewind.taskA.title).toBe('视频 A 标题');

    // 3. mediaKey change even when autoFinalizeOnEnded=false STILL stops, shuts write gate, and pauses
    const hHold = makeControllerHarness();
    await hHold.controller.start({ url: hHold.taskA.sourceUrl, autoFinalizeOnEnded: false });
    hHold.controller.observePlayback(
      makePlayback({
        currentTime: 0.5,
        duration: 180,
        mediaKey: 'douyin:7400000000000000002',
        videoId: '7400000000000000002',
        media: {
          ...makePlayback().media!,
          mediaKey: 'douyin:7400000000000000002',
          videoId: '7400000000000000002',
          title: '视频 B 标题'
        }
      })
    );
    await waitFor(() => vi.mocked(hHold.service.stopWebDistill).mock.calls.length === 1, 2000, 'hold stop');
    expect(hHold.webOps.some((op) => op.op === 'ensure-paused')).toBe(true);
    expect(hHold.taskA.title).toBe('视频 A 标题');
  });

  it('stop/control during draining returns finalizing 202 and cancel_task supports web-auto tasks', async () => {
    let releaseFlush!: (val: { ok: boolean }) => void;
    const flushGate = new Promise<{ ok: boolean }>((resolve) => {
      releaseFlush = resolve;
    });
    const h = makeControllerHarness({ flushGate });
    await h.controller.start({ url: h.taskA.sourceUrl, autoFinalizeOnEnded: true });
    const firstStop = h.controller.control({ action: 'stop', taskId: 'task_a' });
    await waitTick(15);

    const secondStopPromise = h.controller.control({ action: 'stop', taskId: 'task_a' });
    releaseFlush({ ok: true });
    const [firstRes, secondRes] = await Promise.all([firstStop, secondStopPromise]);
    expect(firstRes.ok).toBe(true);
    expect(secondRes.ok).toBe(true);
    expect(h.service.stopWebDistill).toHaveBeenCalledTimes(1);

    // After stop, control('stop') returns already_stopped instead of 409 NO_ACTIVE_SESSION.
    const postStop = await h.controller.control({ action: 'stop', taskId: 'task_a' });
    expect(postStop.ok).toBe(true);
    expect(postStop.already_stopped).toBe(true);

    // readAutoCaptureStrict surfaces read failure as 503 SESSION_STATE_UNAVAILABLE.
    const hErr = makeControllerHarness({ getStateError: new Error('db locked') });
    await expect(hErr.controller.control({ action: 'stop' })).rejects.toMatchObject({
      status: 503,
      code: 'SESSION_STATE_UNAVAILABLE'
    });

    // videoMcpRoutes: draining control returns HTTP 202, and cancel_task cancels web-auto tasks.
    const webTask: DistillTask = { ...h.taskA, id: 'task_web_1', status: 'preparing', source: 'web-auto-capture' };
    const cancelledCalls: string[] = [];
    const pausedCalls: string[] = [];
    const routeCtx: VideoMcpContext = {
      appVersion: '0.7.10',
      platform: 'darwin',
      probes: {
        ffmpeg: async () => ({ status: 'ready', version: '7', detail: 'ok' }),
        ffprobe: async () => ({ status: 'ready', version: '7', detail: 'ok' }),
        ytDlp: async () => ({ status: 'ready', version: '2026', detail: 'ok' }),
        asr: async () => ({ status: 'ready', detail: 'ok' })
      } as unknown as VideoMcpContext['probes'],
      plugins: {
        videoDistill: { id: 'video-distill', enabled: true, loaded: true } as unknown as VideoMcpContext['plugins']['videoDistill'],
        transcriber: { id: 'transcriber', enabled: true, loaded: true } as unknown as VideoMcpContext['plugins']['transcriber']
      },
      taskStore: {
        getTask: (id) => (id === webTask.id ? { ...webTask } : null),
        listTasks: () => [{ ...webTask }],
        updateTask: (patch) => {
          Object.assign(webTask, patch);
          return { ...webTask };
        },
        listAudioChunks: () => []
      } as unknown as VideoMcpContext['taskStore'],
      service: {
        getAutoCaptureState: () => ({ active: true, taskId: webTask.id }),
        isRunningTask: (id) => id === webTask.id,
        getCaptureLifecycle: (id) =>
          id === webTask.id
            ? {
                kind: 'foreground',
                taskId: webTask.id,
                captureSessionId: 'cap_web_1',
                generation: 1,
                phase: 'capturing',
                boundMedia: { mediaKey: webTask.mediaKey, url: webTask.sourceUrl },
                acceptingFrames: true,
                acceptingAudio: true,
                stopReason: null,
                tailConfirmed: null,
                allowedActions: ['stop', 'pause', 'cancel']
              }
            : null,
        cancelTask: (id) => {
          cancelledCalls.push(id);
          webTask.status = 'cancelled';
          return { ok: true, task: { ...webTask } };
        }
      } as unknown as VideoMcpContext['service'],
      foreground: {
        getSnapshot: () => null,
        start: async () => ({ ok: true }),
        control: async (input) => {
          if (input.action === 'pause') {
            pausedCalls.push(input.taskId ?? '');
            return { ok: true, action: 'pause', task_id: input.taskId ?? null };
          }
          return { ok: true, action: input.action, task_id: input.taskId ?? null, finalizing: true, phase: 'draining', allowed_actions: ['stop'] };
        }
      } as unknown as VideoMcpContext['foreground'],
      desk: null,
      notesVault: null,
      settings: () => ({}) as ReturnType<VideoMcpContext['settings']>,
      resolveCapabilities: () => ['control_video_distill', 'cancel_task'],
      build: { version: '0.7.10', channel: 'test' }
    };

    const drainingResp = await handleVideoMcpRoute(
      routeCtx,
      'POST',
      '/api/tasks/control-video',
      Buffer.from(JSON.stringify({ action: 'stop', task_id: webTask.id }))
    );
    expect(drainingResp?.status).toBe(202);
    expect(drainingResp?.body.finalizing).toBe(true);

    const cancelResp = await handleVideoMcpRoute(
      routeCtx,
      'POST',
      `/api/tasks/${webTask.id}/cancel`,
      Buffer.from('{}')
    );
    expect(cancelResp?.status).toBe(200);
    expect(pausedCalls).toEqual([webTask.id]);
    expect(cancelledCalls).toEqual([webTask.id]);

    // Background web-auto capture task is also cancellable without 409 UNSUPPORTED_TASK.
    const bgTask: DistillTask = { ...h.taskA, id: 'task_bg_1', status: 'preparing', source: 'web-auto-capture' };
    const origGetTask = routeCtx.taskStore!.getTask;
    routeCtx.taskStore!.getTask = (id) => (id === bgTask.id ? { ...bgTask } : origGetTask(id));
    const origLifecycle = routeCtx.service!.getCaptureLifecycle!;
    routeCtx.service!.getCaptureLifecycle = (id) =>
      id === bgTask.id
        ? {
            kind: 'background',
            taskId: bgTask.id,
            captureSessionId: 'cap_bg_1',
            generation: 1,
            phase: 'capturing',
            boundMedia: { mediaKey: bgTask.mediaKey, url: bgTask.sourceUrl },
            acceptingFrames: true,
            acceptingAudio: true,
            stopReason: null,
            tailConfirmed: null,
            allowedActions: ['cancel']
          }
        : origLifecycle(id);
    const origCancel = routeCtx.service!.cancelTask!;
    routeCtx.service!.cancelTask = (id) => {
      if (id === bgTask.id) {
        cancelledCalls.push(id);
        bgTask.status = 'cancelled';
        return { ok: true, task: { ...bgTask } };
      }
      return origCancel(id);
    };
    const bgCancelResp = await handleVideoMcpRoute(
      routeCtx,
      'POST',
      `/api/tasks/${bgTask.id}/cancel`,
      Buffer.from('{}')
    );
    expect(bgCancelResp?.status).toBe(200);
    expect(cancelledCalls).toEqual([webTask.id, bgTask.id]);

    // build metadata reserved field passes through buildVideoMcpStatus.
    const status = await buildVideoMcpStatus({
      appVersion: '0.7.10',
      platform: 'darwin',
      probes: routeCtx.probes,
      plugins: routeCtx.plugins,
      capabilities: routeCtx.resolveCapabilities(),
      build: { version: '0.7.10', channel: 'test' }
    });
    expect(status.build).toEqual({ version: '0.7.10', channel: 'test' });
  });
});

describe('Stage 1C · Unlimited frames (max_frames=0), settle reprobe & policy checks', () => {
  it('resolves frame policies and respects explicit captureAudio=false while rejecting audio_only conflicts', async () => {
    expect(resolveFramePolicy({ contentProfile: 'talking_head' })).toEqual({ kind: 'unlimited' });
    expect(resolveFramePolicy({ contentProfile: 'talking_head', maxFrames: 0 })).toEqual({ kind: 'unlimited' });
    expect(resolveFramePolicy({ contentProfile: 'talking_head', maxFrames: 8 })).toEqual({ kind: 'bounded', limit: 8 });
    expect(resolveFramePolicy({ contentProfile: 'audio_only' })).toEqual({ kind: 'none' });
    expect(() => resolveFramePolicy({ contentProfile: 'audio_only', maxFrames: 5 })).toThrow();
    expect(() => resolveFramePolicy({ contentProfile: 'talking_head', maxFrames: -1 })).toThrow();

    expect(effectiveCaptureAudio('talking_head', false)).toBe(false);
    expect(effectiveCaptureAudio('talking_head', undefined)).toBe(true);
    expect(effectiveCaptureAudio('audio_only', false)).toBe(true);

    const fx = makeServiceFixture('conflicts', { scenePollMs: 10 });
    try {
      const badAudioOnly = await fx.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: 'https://course.example.test/audio-only',
          contentProfile: 'audio_only',
          captureAudio: false
        },
        async () => null
      );
      expect(badAudioOnly.ok).toBe(false);

      const badAudioFrames = await fx.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: 'https://course.example.test/audio-only-frames',
          contentProfile: 'audio_only',
          maxFrames: 4
        },
        async () => null
      );
      expect(badAudioFrames.ok).toBe(false);
    } finally {
      await fx.service.stopWebDistill();
    }
  });

  it('292s talking_head with 12 distinct cards: maxFrames=0 keeps all 12 without pool eviction; explicit maxFrames=8 caps via pool', async () => {
    const fxUnlimited = makeServiceFixture('unlimited-12', {
      scenePollMs: 1,
      getPollIntervalMs: (base) => base
    });
    const url = 'https://www.douyin.com/video/7400000000000000123';
    const cardPngs = Array.from({ length: 12 }, (_, i) => makeDistinctCardPng(i + 1));
    let step = 0;
    const started = await fxUnlimited.service.startWebDistill(
      {
        mode: 'auto_capture',
        url,
        title: '口播数据卡测试',
        course: '口播数据卡测试',
        contentProfile: 'talking_head',
        contentUseAdvanced: false,
        captureAudio: false,
        mediaKey: 'douyin:7400000000000000123',
        mediaTitleVerified: false,
        durationSeconds: 292
      },
      async (): Promise<CapturedCourseFrame> => {
        // First 12 ticks emit distinct cards spaced across 292s; next 12 repeat card #12.
        const idx = step < 12 ? step : 11;
        const anchor = step < 12 ? Math.min(290, step * 24) : Math.min(291, 264 + (step - 11) * 2);
        step += 1;
        return {
          png: cardPngs[idx]!,
          anchorSeconds: anchor,
          durationSeconds: 292,
          title: '口播数据卡测试',
          url,
          paused: false,
          captureSource: 'video-canvas',
          videoWidth: 160,
          videoHeight: 90,
          playbackRate: 1,
          seeking: false,
          readyState: 4,
          mediaKey: 'douyin:7400000000000000123',
          mediaTitle: '待验证标题',
          mediaTitleVerified: false
        };
      }
    );
    expect(started.ok, started.error).toBe(true);
    const taskId = started.task!.id;
    await waitFor(() => step >= 24, 5000, '24 unlimited probes');
    const liveState = fxUnlimited.service.getAutoCaptureState();
    expect(liveState.poolActive).toBe(false);
    expect(liveState.replacedFrames ?? 0).toBe(0);
    expect(liveState.capturedFrames).toBe(12);
    expect(liveState.skippedDuplicates).toBeGreaterThanOrEqual(1);
    expect(liveState.progressLabel ?? '').not.toContain('媒体 ');
    expect(fxUnlimited.service.getCaptureLifecycle(taskId).phase).toBe('capturing');
    await fxUnlimited.service.stopWebDistill();
    const taskAfter = fxUnlimited.tasks.getTask(taskId)!;
    expect(taskAfter.maxFrames).toBe(0);
    expect(taskAfter.samplingStats).toMatchObject({
      policy: 'unlimited',
      max_frames: 0,
      pool_active: false,
      replaced_frames: 0,
      auto_frames: 12
    });
    expect(fxUnlimited.store.listCardsByTaskId(taskId).filter((c) => c.hasImage !== false)).toHaveLength(12);

    // Explicit maxFrames=8 still activates the priority pool.
    const fxBounded = makeServiceFixture('bounded-8', {
      scenePollMs: 1,
      getPollIntervalMs: (base) => base
    });
    let bStep = 0;
    const bStarted = await fxBounded.service.startWebDistill(
      {
        mode: 'auto_capture',
        url: 'https://www.douyin.com/video/7400000000000000456',
        title: '有界池测试',
        course: '有界池测试',
        contentProfile: 'talking_head',
        maxFrames: 8,
        captureAudio: false,
        durationSeconds: 292
      },
      async () => {
        const idx = bStep % 12;
        const anchor = Math.min(290, bStep * 24);
        bStep += 1;
        return {
          png: cardPngs[idx]!,
          anchorSeconds: anchor,
          durationSeconds: 292,
          title: '有界池测试',
          url: 'https://www.douyin.com/video/7400000000000000456',
          paused: false,
          captureSource: 'video-canvas',
          videoWidth: 160,
          videoHeight: 90,
          playbackRate: 1,
          seeking: false,
          readyState: 4
        };
      }
    );
    expect(bStarted.ok, bStarted.error).toBe(true);
    const bTaskId = bStarted.task!.id;
    await waitFor(() => bStep >= 12, 5000, '12 bounded probes');
    const bState = fxBounded.service.getAutoCaptureState();
    expect(bState.poolActive).toBe(true);
    expect(bState.effectiveMaxFrames).toBe(8);
    expect(bState.capturedFrames).toBeLessThanOrEqual(8);
    await fxBounded.service.stopWebDistill();
    expect(fxBounded.tasks.getTask(bTaskId)?.samplingStats?.policy).toBe('bounded');
    expect(fxBounded.tasks.getTask(bTaskId)?.samplingStats?.pool_active).toBe(true);
  });

  it('replaces a half-animated card in-place on settle reprobe without extra frame count', async () => {
    vi.useFakeTimers();
    const fx = makeServiceFixture('settle-reprobe');
    const basePng = makeDistinctCardPng(1, false);
    const halfCard = makeDistinctCardPng(8, false);
    const settledCard = makeDistinctCardPng(8, true);
    let call = 0;
    const started = await fx.service.startWebDistill(
      {
        mode: 'auto_capture',
        url: 'https://course.example.test/settle',
        contentProfile: 'slides',
        captureAudio: false,
        durationSeconds: 60
      },
      async () => {
        call += 1;
        const png = call === 1 ? basePng : call === 2 ? halfCard : settledCard;
        const anchor = call === 1 ? 0 : call === 2 ? 4 : 4.45;
        return {
          png,
          anchorSeconds: anchor,
          durationSeconds: 60,
          title: '动效字卡',
          url: 'https://course.example.test/settle',
          paused: false,
          captureSource: 'video-canvas',
          videoWidth: 160,
          videoHeight: 90,
          playbackRate: 1,
          seeking: false,
          readyState: 4
        };
      }
    );
    expect(started.ok, started.error).toBe(true);
    const taskId = started.task!.id;
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(500);
    await vi.advanceTimersByTimeAsync(460);
    expect(call).toBeGreaterThanOrEqual(3);
    const state = fx.service.getAutoCaptureState();
    expect(state.capturedFrames).toBe(2);
    expect(state.replacedFrames ?? 0).toBe(0);
    await fx.service.stopWebDistill();
    expect(fx.store.listCardsByTaskId(taskId).filter((c) => c.hasImage !== false)).toHaveLength(2);
  });
});

describe('Stage 1C · Video-time rate-aware polling & legacy DB migration', () => {
  it('scales polling strictly with playbackRate (1x=500ms, 2x=250ms, 3x=167ms) with no concurrent re-entry', async () => {
    expect(computeVideoTimePollMs(1, 500)).toBe(500);
    expect(computeVideoTimePollMs(2, 500)).toBe(250);
    expect(computeVideoTimePollMs(3, 500)).toBe(167);
    expect(computeVideoTimePollMs(10, 500)).toBe(120);
    expect(computeSettleReprobeDelayMs(1, 0.45)).toBe(450);
    expect(computeSettleReprobeDelayMs(3, 0.45)).toBe(150);

    vi.useFakeTimers();
    const fx = makeServiceFixture('rate-scaling');
    let rate = 1;
    let inFlight = 0;
    let maxInFlight = 0;
    const callTimes: number[] = [];
    const staticPng = makeDistinctCardPng(3);
    const started = await fx.service.startWebDistill(
      {
        mode: 'auto_capture',
        url: 'https://course.example.test/rate',
        contentProfile: 'slides',
        captureAudio: false,
        playbackRate: 1,
        durationSeconds: 300
      },
      async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        callTimes.push(Date.now());
        inFlight -= 1;
        return {
          png: staticPng,
          anchorSeconds: callTimes.length * rate,
          durationSeconds: 300,
          title: '倍速轮询',
          url: 'https://course.example.test/rate',
          paused: false,
          captureSource: 'video-canvas',
          videoWidth: 160,
          videoHeight: 90,
          playbackRate: rate,
          seeking: false,
          readyState: 4
        };
      }
    );
    expect(started.ok).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(500);
    expect(callTimes).toHaveLength(2);
    expect(callTimes[1]! - callTimes[0]!).toBe(500);

    rate = 2;
    await vi.advanceTimersByTimeAsync(500); // fires at t=1000 (sees rate=2), then arms 250ms
    await vi.advanceTimersByTimeAsync(250);
    expect(callTimes[callTimes.length - 1]! - callTimes[callTimes.length - 2]!).toBe(250);

    rate = 3;
    await vi.advanceTimersByTimeAsync(250); // fires and sees rate=3, arms 167ms
    await vi.advanceTimersByTimeAsync(167);
    expect(callTimes[callTimes.length - 1]! - callTimes[callTimes.length - 2]!).toBe(167);
    expect(maxInFlight).toBe(1);
    await fx.service.stopWebDistill();
  });

  it('migrates a legacy SQLite schema cleanly by adding nullable max_frames, sampling_stats_json, and asr_parts_json', () => {
    const dir = makeTmp('sd-s1c-legacy-db-');
    const dbPath = path.join(dir, 'legacy.sqlite');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE distill_tasks (
        id TEXT PRIMARY KEY,
        pack_id TEXT,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        title TEXT NOT NULL,
        subject TEXT NOT NULL DEFAULT '',
        course TEXT NOT NULL DEFAULT '',
        lesson TEXT NOT NULL DEFAULT '',
        source_url TEXT NOT NULL DEFAULT '',
        local_path TEXT,
        day TEXT NOT NULL,
        progress INTEGER NOT NULL DEFAULT 0,
        progress_label TEXT NOT NULL DEFAULT '',
        frame_count INTEGER NOT NULL DEFAULT 0,
        segment_count INTEGER NOT NULL DEFAULT 0,
        duration_seconds REAL,
        coverage_note TEXT NOT NULL DEFAULT '',
        asr_mode TEXT NOT NULL DEFAULT 'realtime',
        asr_provider TEXT,
        capture_audio INTEGER,
        source TEXT,
        media_key TEXT,
        project_id TEXT,
        archived_at TEXT,
        interrupted_at TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE task_audio_chunks (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        card_id TEXT NOT NULL DEFAULT '',
        chunk_index INTEGER NOT NULL DEFAULT 0,
        chunk_seq INTEGER,
        capture_session_id TEXT NOT NULL DEFAULT '',
        audio_rel_path TEXT NOT NULL DEFAULT '',
        start_sec REAL,
        end_sec REAL,
        playback_rate REAL NOT NULL DEFAULT 1,
        asr_provider TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        segments_json TEXT NOT NULL DEFAULT '[]',
        error TEXT,
        source TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    legacy.close();

    const store = new TaskStore(dbPath);
    store.init();
    const check = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const taskCols = (check.prepare('PRAGMA table_info(distill_tasks)').all() as Array<{ name: string }>).map(
        (c) => c.name
      );
      const chunkCols = (check.prepare('PRAGMA table_info(task_audio_chunks)').all() as Array<{ name: string }>).map(
        (c) => c.name
      );
      expect(taskCols).toContain('max_frames');
      expect(taskCols).toContain('sampling_stats_json');
      expect(chunkCols).toContain('asr_parts_json');
    } finally {
      check.close();
    }

    const created = store.createTask({
      kind: 'web_distill',
      status: 'ready_for_agent',
      title: '迁移测试',
      sourceUrl: 'https://course.example.test/m',
      day: DAY
    });
    const updated = store.updateTask({
      id: created.id,
      maxFrames: 0,
      samplingStats: {
        policy: 'unlimited',
        max_frames: 0,
        pool_active: false,
        replaced_frames: 0,
        auto_frames: 12,
        manual_frames: 1,
        skipped_duplicates: 4,
        target_video_ms: 500
      }
    });
    expect(updated?.maxFrames).toBe(0);
    const projected = projectVideoTask(updated!, {
      appVersion: '0.7.10',
      platform: 'darwin',
      probes: {} as VideoMcpContext['probes'],
      plugins: { videoDistill: null, transcriber: null },
      taskStore: null,
      service: null,
      desk: null,
      notesVault: null,
      settings: () => ({}) as ReturnType<VideoMcpContext['settings']>,
      resolveCapabilities: () => []
    });
    expect(projected.sampling).toEqual({
      policy: 'unlimited',
      max_frames: 0,
      pool_active: false,
      replaced_frames: 0,
      auto_frames: 12,
      manual_frames: 1,
      skipped_duplicates: 4,
      target_video_ms: 500
    });
    store.close();
  });
});

describe('Stage 1C · Douyin share short-link whitelist expansion', () => {
  it('expands valid v.douyin.com links (302 & 405 HEAD->GET fallback) and rejects unsafe inputs', async () => {
    expect(isDouyinShortUrl('https://v.douyin.com/iAbC_12-x/')).toBe(true);
    expect(isDouyinShortUrl('http://v.douyin.com/iAbC/')).toBe(false);
    expect(isDouyinShortUrl('https://user:pass@v.douyin.com/iAbC/')).toBe(false);
    expect(isDouyinShortUrl('https://v.douyin.com:8443/iAbC/')).toBe(false);
    expect(isDouyinShortUrl('https://evil.example.test/iAbC/')).toBe(false);
    expect(isDouyinShortUrl('https://v.douyin.com/a%2fb')).toBe(false);

    // 302 direct to www.douyin.com/video/<id>
    const direct = await resolveDouyinShortUrl('https://v.douyin.com/iAbC_12-x/', {
      requestFn: async (url, method): Promise<ShortUrlHttpResponse> => {
        expect(method).toBe('HEAD');
        expect(url.hostname).toBe('v.douyin.com');
        return { statusCode: 302, location: 'https://www.douyin.com/video/7412345678901234567?foo=1' };
      }
    });
    expect(direct).toEqual({
      ok: true,
      canonicalUrl: 'https://www.douyin.com/video/7412345678901234567',
      videoId: '7412345678901234567',
      hops: 1
    });

    // 405 HEAD -> single GET fallback -> iesdouyin share/video
    const methods: string[] = [];
    const fallback = await resolveDouyinShortUrl('https://v.douyin.com/head405/', {
      requestFn: async (_url, method) => {
        methods.push(method);
        if (method === 'HEAD') return { statusCode: 405, location: null };
        return { statusCode: 302, location: 'https://www.iesdouyin.com/share/video/7412345678901234568/' };
      }
    });
    expect(methods).toEqual(['HEAD', 'GET']);
    expect(fallback).toMatchObject({
      ok: true,
      canonicalUrl: 'https://www.douyin.com/video/7412345678901234568',
      hops: 1
    });

    // Reject 4-hop chain, off-whitelist redirect, userinfo, non-443, and loop.
    let hopCount = 0;
    const fourHops = await resolveDouyinShortUrl('https://v.douyin.com/hop1', {
      requestFn: async () => {
        hopCount += 1;
        if (hopCount < 4) return { statusCode: 302, location: `https://v.douyin.com/hop${hopCount + 1}` };
        return { statusCode: 302, location: 'https://www.douyin.com/video/7412345678901234569' };
      }
    });
    expect(fourHops.ok).toBe(false);
    if (!fourHops.ok) expect(fourHops.code).toBe('SHORT_LINK_BLOCKED');

    const offHost = await resolveDouyinShortUrl('https://v.douyin.com/badhost', {
      requestFn: async () => ({ statusCode: 302, location: 'https://evil.example.test/video/7412345678901234569' })
    });
    expect(offHost.ok).toBe(false);

    const loop = await resolveDouyinShortUrl('https://v.douyin.com/loop1', {
      requestFn: async () => ({ statusCode: 302, location: 'https://v.douyin.com/loop1' })
    });
    expect(loop.ok).toBe(false);

    const badEntry = await resolveDouyinShortUrl('https://user:pass@v.douyin.com:8443/abc');
    expect(badEntry.ok).toBe(false);

    // desk-home/client.ts allows v.douyin.com purely (zero network) while keeping b23.tv rejected.
    expect(isResolvableDouyinShortUrl('https://v.douyin.com/iAbC_12-x/')).toBe(true);
    expect(parseWebVideoSource('https://v.douyin.com/iAbC_12-x/').ok).toBe(true);
    const b23 = parseWebVideoSource('https://b23.tv/abcdefg');
    expect(b23.ok).toBe(false);
    if (!b23.ok) expect(b23.reason).toBe('short_link');
  });

  it('expands v.douyin.com in start_video_distill before starting foreground capture with zero Cookie', async () => {
    let startedUrl = '';
    const expanded: string[] = [];
    const routeCtx: VideoMcpContext = {
      appVersion: '0.7.10',
      platform: 'darwin',
      probes: {
        ffmpeg: async () => ({ status: 'ready', version: '7', detail: 'ok' }),
        ffprobe: async () => ({ status: 'ready', version: '7', detail: 'ok' }),
        ytDlp: async () => ({ status: 'ready', version: '2026', detail: 'ok' }),
        asr: async () => ({ status: 'ready', detail: 'ok' })
      } as unknown as VideoMcpContext['probes'],
      plugins: {
        videoDistill: { id: 'video-distill', enabled: true, loaded: true } as unknown as VideoMcpContext['plugins']['videoDistill'],
        transcriber: { id: 'transcriber', enabled: true, loaded: true } as unknown as VideoMcpContext['plugins']['transcriber']
      },
      taskStore: {
        getTask: () => null,
        listTasks: () => [],
        listAudioChunks: () => []
      } as unknown as VideoMcpContext['taskStore'],
      service: {
        getAutoCaptureState: () => ({ active: false, taskId: null })
      } as unknown as VideoMcpContext['service'],
      foreground: {
        getSnapshot: () => null,
        start: async (opts) => {
          startedUrl = opts.url;
          return { ok: true, task: { id: 'task_dy_1', status: 'preparing', sourceUrl: opts.url } as DistillTask };
        },
        control: async () => ({ ok: true, action: 'stop', task_id: null })
      } as unknown as VideoMcpContext['foreground'],
      desk: null,
      notesVault: null,
      settings: () => ({
        asr: { provider: 'local-whisper' },
        distill: {}
      }) as ReturnType<VideoMcpContext['settings']>,
      resolveCapabilities: () => ['start_video_distill'],
      resolveDouyinShortUrl: async (url) => {
        expanded.push(url);
        return {
          ok: true,
          canonicalUrl: 'https://www.douyin.com/video/7412345678901234570',
          videoId: '7412345678901234570',
          hops: 1
        };
      }
    };

    const startResp = await handleVideoMcpRoute(
      routeCtx,
      'POST',
      '/api/tasks/start-video',
      Buffer.from(
        JSON.stringify({
          url: 'https://v.douyin.com/shortOk/',
          mode: 'auto_capture',
          capture_audio: false
        })
      )
    );
    expect(startResp?.status).toBe(202);
    expect(expanded).toEqual(['https://v.douyin.com/shortOk/']);
    expect(startedUrl).toBe('https://www.douyin.com/video/7412345678901234570');

    // Static guard: default resolver request headers never include Cookie.
    const resolverSrc = fs.readFileSync(path.resolve('src/main/resolveDouyinShortUrl.ts'), 'utf8');
    expect(resolverSrc).not.toMatch(/Cookie\s*:/i);
  });
});
