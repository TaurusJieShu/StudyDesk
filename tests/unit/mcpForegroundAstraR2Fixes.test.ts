import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnnotationStore } from '../../src/core/annotationStore';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import type { PluginKernelContext, TranscriberLike } from '../../src/core/contracts';
import { TaskStore } from '../../src/core/taskStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import {
  FOREGROUND_TAIL_CONFIRM_TIMEOUT_TEXT,
  ForegroundDistillController,
  type ForegroundDistillControllerDeps
} from '../../src/main/foregroundDistillController';
import { createVideoDistillPlugin } from '../../src/plugins/video-distill';
import { createWebCapturePlugin, type WebContentsLike } from '../../src/plugins/web-capture';
import type { PlaybackState } from '../../src/shared/ipc';
import type { DistillTask, DistillTaskActionResult, StartWebDistillInput } from '../../src/shared/tasks';
import type { WebOpCommand } from '../../src/shared/webOps';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DAY = '2026-12-31';
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);
const tempDirs: string[] = [];

function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeWav(durationSeconds = 1, sampleRate = 8000): Buffer {
  const samples = Math.max(1, Math.round(durationSeconds * sampleRate));
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write('WAVE', 8);
  wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples * 2, 40);
  return wav;
}

function makePlayback(overrides: Partial<PlaybackState> = {}): PlaybackState {
  const pageUrl = overrides.media?.pageUrl ?? 'https://www.douyin.com/jingxuan';
  const mediaKey = overrides.mediaKey ?? overrides.media?.mediaKey ?? 'douyin:vid-a';
  const videoId = overrides.media?.videoId ?? (mediaKey.includes(':') ? mediaKey.split(':')[1] : 'vid-a');
  return {
    found: true,
    currentTime: 10,
    duration: 120,
    paused: false,
    ended: false,
    error: null,
    playbackRate: 1,
    seeking: false,
    readyState: 4,
    media: {
      platform: 'douyin',
      videoId,
      mediaKey,
      src: `https://cdn.example.test/${videoId}.mp4`,
      title: `视频 ${videoId}`,
      author: '讲师',
      singleVideoUrl: `https://www.douyin.com/video/${videoId}`,
      durationSeconds: 120,
      pageUrl,
      stable: true,
      isFeedEntry: true,
      anchorSeconds: 10,
      paused: false,
      ended: false,
      visibleFraction: 1,
      ...(overrides.media ?? {})
    },
    mediaKey,
    mediaTitle: `视频 ${videoId}`,
    ...overrides
  };
}

function makeTask(id: string, overrides: Partial<DistillTask> = {}): DistillTask {
  return {
    id,
    packId: 'a'.repeat(32),
    kind: 'web_distill',
    status: 'preparing',
    title: `任务 ${id}`,
    subject: '',
    course: '课程 A',
    lesson: '第 1 讲',
    sourceUrl: 'https://www.douyin.com/jingxuan',
    localPath: null,
    day: DAY,
    progress: 10,
    progressLabel: '采集中',
    frameCount: 1,
    segmentCount: 0,
    durationSeconds: 120,
    coverageNote: '',
    asrMode: 'offline',
    asrProvider: 'local-whisper',
    captureAudio: true,
    source: 'web-auto',
    mediaKey: 'douyin:vid-a',
    projectId: null,
    archivedAt: null,
    interruptedAt: null,
    error: null,
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    ...overrides
  };
}

function waitTick(ms = 20): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await waitTick(15);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeWebCaptureMediaFixture(options: {
  url: string;
  videoId: string;
  paused: boolean;
  ended?: boolean;
  playbackRate?: number;
}) {
  const state = {
    url: options.url,
    videoId: options.videoId
  };
  const video = {
    paused: options.paused,
    ended: options.ended ?? false,
    currentTime: 5,
    duration: 120,
    readyState: 4,
    playbackRate: options.playbackRate ?? 1,
    defaultPlaybackRate: options.playbackRate ?? 1,
    videoWidth: 1280,
    videoHeight: 720,
    currentSrc: `https://cdn.example.test/${state.videoId}.mp4`,
    src: `https://cdn.example.test/${state.videoId}.mp4`,
    playCalls: 0,
    pauseCalls: 0,
    getAttribute(name: string) {
      if (name === 'data-video-id') return state.videoId;
      if (name === 'src') return `https://cdn.example.test/${state.videoId}.mp4`;
      return null;
    },
    querySelectorAll: () => [],
    querySelector: () => null,
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 640, height: 360 }),
    play() {
      this.playCalls += 1;
      this.paused = false;
      this.ended = false;
      return Promise.resolve();
    },
    pause() {
      this.pauseCalls += 1;
      this.paused = true;
    }
  };
  const winObj = {
    location: {
      get href() {
        return state.url;
      }
    },
    innerWidth: 1280,
    innerHeight: 720,
    __studydeskMediaState: null as unknown,
    getComputedStyle: () => ({
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      clipPath: 'none',
      contain: 'none'
    })
  };
  const docObj = {
    title: '测试页',
    querySelectorAll: (selector: string) => (selector === 'video' ? [video] : []),
    querySelector: () => null
  };
  const wc: WebContentsLike = {
    on: () => wc,
    isDestroyed: () => false,
    getURL: () => state.url,
    getTitle: () => '测试页',
    reload: () => undefined,
    insertCSS: async () => 'css',
    executeJavaScript: async (code: string) =>
      vm.runInNewContext(code, { window: winObj, document: docObj, Date, Number, Math, URL })
  };
  const plugin = createWebCapturePlugin({
    getWebContents: () => wc,
    getSession: () => null,
    getExtensionDir: () => ''
  });
  return {
    plugin,
    video,
    switchMedia: (nextVideoId: string, nextUrl = state.url) => {
      state.videoId = nextVideoId;
      state.url = nextUrl;
      video.currentSrc = `https://cdn.example.test/${nextVideoId}.mp4`;
      video.src = `https://cdn.example.test/${nextVideoId}.mp4`;
    }
  };
}

function createControllerHarness(overrides: Partial<ForegroundDistillControllerDeps> = {}) {
  const tasksMap = new Map<string, DistillTask>();
  const chunksMap = new Map<string, Array<{ status: string }>>();
  const webOps: WebOpCommand[] = [];
  const muteCalls: boolean[] = [];
  const toasts: Array<{ tone: string; text: string }> = [];
  const logs: Array<{ type: string; data?: Record<string, unknown> }> = [];
  let active: {
    active: boolean;
    taskId: string | null;
    sourceUrl?: string;
    pageUrl?: string | null;
    mediaKey?: string | null;
    captureAudio?: boolean;
    captureSessionId?: string;
    asrMode?: 'realtime' | 'offline';
    suspendedForLessonSwitch?: boolean;
  } = { active: false, taskId: null };
  let currentUrl = 'https://www.douyin.com/jingxuan';
  let playback: PlaybackState | null = makePlayback();
  let muted = false;
  let rate = 1;
  let startSeq = 1;

  const service = {
    getAutoCaptureState: () => active,
    startWebDistill: vi.fn(async (input: StartWebDistillInput) => {
      const task = makeTask('task_a', {
        sourceUrl: input.url ?? '',
        mediaKey: input.mediaKey ?? null,
        asrMode: input.asrMode ?? 'offline',
        captureAudio: input.captureAudio !== false
      });
      tasksMap.set(task.id, task);
      active = {
        active: true,
        taskId: task.id,
        sourceUrl: task.sourceUrl,
        pageUrl: task.sourceUrl,
        mediaKey: task.mediaKey,
        captureAudio: task.captureAudio,
        captureSessionId: 'sess-a',
        asrMode: task.asrMode,
        suspendedForLessonSwitch: false
      };
      return { ok: true, task } satisfies DistillTaskActionResult;
    }),
    stopWebDistill: vi.fn(
      async (opts?: {
        expectedTaskId?: string;
        expectedCaptureSessionId?: string;
        tailUnconfirmedWarning?: string;
      }) => {
        if (
          active.active &&
          ((opts?.expectedTaskId && active.taskId !== opts.expectedTaskId) ||
            (opts?.expectedCaptureSessionId && active.captureSessionId !== opts.expectedCaptureSessionId))
        ) {
          return { ok: false, stoppedTaskId: null };
        }
        const stoppedId = active.taskId;
        active = { active: false, taskId: null };
        return { ok: true, stoppedTaskId: stoppedId };
      }
    ),
    runOfflineAsr: vi.fn(async (taskId: string) => ({ ok: true, task: tasksMap.get(taskId) })),
    finishInterruptedPreparation: vi.fn(async (taskId: string) => {
      const task = tasksMap.get(taskId);
      if (!task) return { ok: false, error: 'missing' };
      const updated = { ...task, status: 'ready_for_agent' as const, interruptedAt: null };
      tasksMap.set(taskId, updated);
      return { ok: true, task: updated, offlineAsrTriggered: false };
    })
  };

  const controller = new ForegroundDistillController({
    getService: () => service,
    getTaskStore: () => ({
      getTask: (id) => tasksMap.get(id) ?? null,
      listAudioChunks: (id) => chunksMap.get(id) ?? [],
      updateTask: (input) => {
        const id = String(input.id ?? '');
        const existing = tasksMap.get(id);
        if (!existing) return null;
        const next = { ...existing, ...input } as DistillTask;
        tasksMap.set(id, next);
        return next;
      }
    }),
    isCourseViewVisible: () => true,
    ensureWorkbench: async () => ({ ok: true }),
    navigateCourse: async (url) => {
      currentUrl = url;
      return { ok: true };
    },
    getCurrentCourseUrl: () => currentUrl,
    claimStartSeq: () => ++startSeq,
    isStartSeqCurrent: (seq) => seq === startSeq,
    probePlayback: async () => playback,
    getPlaybackSnapshot: () => playback,
    runWebOp: async (cmd) => {
      webOps.push(cmd);
      if (cmd.op === 'set-rate') rate = cmd.rate;
      return { ok: true };
    },
    setOutputMuted: (next) => {
      muteCalls.push(next);
      muted = next;
      return muted;
    },
    getOutputMuted: () => muted,
    getPlaybackRate: () => rate,
    captureCourseFrame: async () => ({ ok: true }),
    requestAudioFlush: async () => ({ ok: true }),
    waitForDrain: async () => ({ drained: true, timedOut: false, pendingChunks: 0 }),
    toast: (tone, text) => toasts.push({ tone, text }),
    log: (type, data) => logs.push({ type, data: data as Record<string, unknown> | undefined }),
    pollIntervalMs: 10,
    videoReadyTimeoutMs: 80,
    ...overrides
  });

  return {
    controller,
    service,
    tasksMap,
    chunksMap,
    webOps,
    muteCalls,
    toasts,
    logs,
    getActive: () => active,
    setActive: (next: typeof active) => {
      active = next;
    },
    setPlayback: (next: PlaybackState | null) => {
      playback = next;
    },
    setCurrentUrl: (next: string) => {
      currentUrl = next;
    },
    getMuted: () => muted
  };
}

function createRealPlugin(options: { transcribeDelayMs?: number } = {}) {
  const root = makeTmp('sd-astra-r2-plugin-');
  const vaultRoot = makeTmp('sd-astra-r2-vault-');
  const store = new StudyStore(path.join(root, 'study.sqlite'));
  const tasks = new TaskStore(path.join(root, 'tasks.sqlite'));
  const annotations = new AnnotationStore(path.join(root, 'annotations.sqlite'));
  const events = new EventBus();
  const routes = new PluginRouteRegistry();
  const transcriber: TranscriberLike = {
    name: 'unit-stub',
    detail: 'unit-stub',
    transcribe: async () => {
      if (options.transcribeDelayMs) await waitTick(options.transcribeDelayMs);
      return {
        ok: true,
        segments: [{ time: 0, text: '测试转写内容' }],
        engine: 'unit-stub',
        detail: 'unit-stub'
      };
    }
  };
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot,
    store,
    tasks,
    annotations,
    transcriber,
    events,
    routes,
    getDay: () => DAY,
    getReceiverUrl: () => 'http://127.0.0.1:47821',
    log: () => undefined,
    safeRun: async (_pluginId, _label, fn) => {
      try {
        return await fn();
      } catch {
        return null;
      }
    }
  };
  const plugin = createVideoDistillPlugin({
    scenePollMs: 50,
    finalChunkGraceMs: 20,
    audioStopTimeoutMs: 60
  });
  plugin.init(ctx);
  return {
    root,
    vaultRoot,
    store,
    tasks,
    annotations,
    events,
    routes,
    plugin,
    close: () => {
      plugin.dispose();
      tasks.close();
      annotations.close();
      store.close();
    }
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Astra R2 fixes for Item 322 foreground distill', () => {
  it('#1 P1 (a): same-URL switch from media A to media B during set-rate aborts before ensure-playing(B)', async () => {
    let activeMedia = makePlayback({ mediaKey: 'douyin:vid-a' });
    const h = createControllerHarness({
      probePlayback: async () => activeMedia,
      getPlaybackSnapshot: () => activeMedia,
      runWebOp: async (cmd) => {
        h.webOps.push(cmd);
        if (cmd.op === 'set-rate') {
          // Simulate same-URL media switch while set-rate is in flight (no URL change, no seq bump).
          activeMedia = makePlayback({ mediaKey: 'douyin:vid-b' });
        }
        return { ok: true };
      }
    });

    await expect(
      h.controller.start({
        url: 'https://www.douyin.com/jingxuan',
        playbackRate: 1.5,
        autoPlay: true
      })
    ).rejects.toMatchObject({ status: 409, code: 'NAVIGATION_CHANGED' });

    expect(h.webOps).toEqual([
      { op: 'set-rate', rate: 1.5, expectedMediaKey: 'douyin:vid-a' }
    ]);
    expect(h.webOps.some((op) => op.op === 'ensure-playing')).toBe(false);
    expect(h.service.startWebDistill).not.toHaveBeenCalled();

    // Also verify WebCapture player scripts enforce expectedMediaKey atomically in VM.
    const fixture = makeWebCaptureMediaFixture({
      url: 'https://www.douyin.com/jingxuan',
      videoId: 'vid-a',
      paused: true
    });
    expect(
      await fixture.plugin.runWebOp({ op: 'set-rate', rate: 1.5, expectedMediaKey: 'douyin:vid-a' })
    ).toMatchObject({ ok: true });
    expect(fixture.video.playbackRate).toBe(1.5);

    fixture.switchMedia('vid-b');
    fixture.video.paused = true;
    const playMismatch = await fixture.plugin.runWebOp({
      op: 'ensure-playing',
      expectedMediaKey: 'douyin:vid-a'
    });
    expect(playMismatch).toMatchObject({ ok: false, code: 'MEDIA_MISMATCH' });
    expect(fixture.video.playCalls).toBe(0);
    expect(fixture.video.paused).toBe(true);

    fixture.video.paused = false;
    const pauseMismatch = await fixture.plugin.runWebOp({
      op: 'ensure-paused',
      expectedMediaKey: 'douyin:vid-a'
    });
    expect(pauseMismatch).toMatchObject({ ok: false, code: 'MEDIA_MISMATCH' });
    expect(fixture.video.pauseCalls).toBe(0);
    expect(fixture.video.paused).toBe(false);

    const rateMismatch = await fixture.plugin.runWebOp({
      op: 'set-rate',
      rate: 2,
      expectedMediaKey: 'douyin:vid-a'
    });
    expect(rateMismatch).toMatchObject({ ok: false, code: 'MEDIA_MISMATCH' });
    expect(fixture.video.playbackRate).toBe(1.5);
    expect(fixture.plugin.getBrowserNavState().playbackRate).toBe(1.5);

    // Ensure main.ts bumps startWebDistillRequestSeq on same-URL forceMediaSwitch.
    const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/main/main.ts'), 'utf8');
    expect(mainSrc).toContain('if (!sameUrl || options.forceMediaSwitch === true)');
  });

  it('#1 P1 (b): null re-probe after binding media never falls back to stale readyProbe', async () => {
    let probeCalls = 0;
    const h = createControllerHarness({
      startDeadlineMs: 120,
      videoReadyTimeoutMs: 80,
      probePlayback: async () => {
        probeCalls += 1;
        if (probeCalls === 1) return makePlayback({ mediaKey: 'douyin:vid-a', readyState: 4 });
        return null;
      }
    });

    await expect(
      h.controller.start({
        url: 'https://www.douyin.com/jingxuan',
        autoPlay: true
      })
    ).rejects.toMatchObject({ status: 422, code: 'VIDEO_NOT_READY' });
    expect(probeCalls).toBeGreaterThanOrEqual(2);
    expect(h.service.startWebDistill).not.toHaveBeenCalled();

    // Transient null on re-probe recovers cleanly once a matching probe returns within budget.
    let transientCalls = 0;
    const hRecover = createControllerHarness({
      startDeadlineMs: 500,
      videoReadyTimeoutMs: 250,
      probePlayback: async () => {
        transientCalls += 1;
        if (transientCalls === 2) return null;
        return makePlayback({ mediaKey: 'douyin:vid-a', readyState: 4 });
      }
    });
    const started = await hRecover.controller.start({
      url: 'https://www.douyin.com/jingxuan',
      autoPlay: true
    });
    expect(started.ok).toBe(true);
    expect(transientCalls).toBe(3);
    expect(hRecover.service.startWebDistill).toHaveBeenCalledTimes(1);
  });

  it('#1 P1 (c): same-URL readyState upgrade from A (1) to B (4) aborts with NAVIGATION_CHANGED', async () => {
    let probeCalls = 0;
    const h = createControllerHarness({
      videoReadyTimeoutMs: 200,
      probePlayback: async () => {
        probeCalls += 1;
        if (probeCalls === 1) {
          return makePlayback({ mediaKey: 'douyin:vid-a', readyState: 1 });
        }
        return makePlayback({ mediaKey: 'douyin:vid-b', readyState: 4 });
      }
    });

    await expect(
      h.controller.start({
        url: 'https://www.douyin.com/jingxuan',
        playbackRate: 1.5,
        autoPlay: true
      })
    ).rejects.toMatchObject({ status: 409, code: 'NAVIGATION_CHANGED' });
    expect(probeCalls).toBe(2);
    expect(h.webOps).toEqual([]);
    expect(h.service.startWebDistill).not.toHaveBeenCalled();
  });

  it('#2 P1 (a): stale cached snapshot A never lets pause/play/set-rate touch B at same URL', async () => {
    const staleA = makePlayback({ mediaKey: 'douyin:vid-a' });
    let livePlayback = staleA;
    const h = createControllerHarness({
      getPlaybackSnapshot: () => staleA,
      probePlayback: async () => livePlayback
    });

    await h.controller.start({ url: 'https://www.douyin.com/jingxuan' });
    h.webOps.length = 0;
    h.muteCalls.length = 0;

    // Page switched to B on same URL while cached playbackState still reports A.
    livePlayback = makePlayback({ mediaKey: 'douyin:vid-b' });
    for (const input of [
      { action: 'pause' as const, taskId: 'task_a' },
      { action: 'play' as const, taskId: 'task_a' },
      { action: 'update' as const, taskId: 'task_a', playbackRate: 2 },
      { action: 'update' as const, taskId: 'task_a', outputMuted: false }
    ]) {
      await expect(h.controller.control(input)).rejects.toMatchObject({
        status: 409,
        code: 'TASK_MISMATCH'
      });
    }
    expect(h.webOps).toEqual([]);
    expect(h.muteCalls).toEqual([]);

    // Also verify script-level MEDIA_MISMATCH race (probe saw A, element switched to B before op ran).
    livePlayback = staleA;
    const hRace = createControllerHarness({
      getPlaybackSnapshot: () => staleA,
      probePlayback: async () => staleA,
      runWebOp: async (cmd) => {
        hRace.webOps.push(cmd);
        return { ok: false, code: 'MEDIA_MISMATCH', error: 'mismatch' };
      }
    });
    await hRace.controller.start({ url: 'https://www.douyin.com/jingxuan', autoPlay: false });
    hRace.webOps.length = 0;
    hRace.muteCalls.length = 0;
    await expect(
      hRace.controller.control({
        action: 'update',
        taskId: 'task_a',
        playbackRate: 1.5,
        outputMuted: false
      })
    ).rejects.toMatchObject({ status: 409, code: 'TASK_MISMATCH' });
    expect(hRace.webOps).toEqual([
      { op: 'set-rate', rate: 1.5, expectedMediaKey: 'douyin:vid-a' }
    ]);
    expect(hRace.muteCalls).toEqual([]);
  });

  it('#2 P1 (b): suspended task A rejects output_muted changes on update and reuse start, while keeping policy update and stop working', async () => {
    const h = createControllerHarness();
    await h.controller.start({
      url: 'https://www.douyin.com/jingxuan',
      outputMuted: true
    });
    h.muteCalls.length = 0;
    h.webOps.length = 0;

    h.setActive({ ...h.getActive(), suspendedForLessonSwitch: true });
    await expect(
      h.controller.control({ action: 'update', taskId: 'task_a', outputMuted: false })
    ).rejects.toMatchObject({ status: 409, code: 'TASK_MISMATCH' });
    expect(h.muteCalls).toEqual([]);
    expect(h.getMuted()).toBe(true);

    // Reuse start carrying only outputMuted must also be rejected when suspended.
    await expect(
      h.controller.start({ url: 'https://www.douyin.com/jingxuan', outputMuted: false })
    ).rejects.toMatchObject({ status: 409, code: 'TASK_MISMATCH' });
    expect(h.muteCalls).toEqual([]);

    // Policy-only updates still succeed while suspended.
    const policyRes = await h.controller.control({
      action: 'update',
      taskId: 'task_a',
      autoFinalizeOnEnded: false,
      autoRunOfflineAsr: true
    });
    expect(policyRes.ok).toBe(true);
    expect(policyRes.foreground_control).toMatchObject({
      auto_finalize_on_ended: false,
      auto_run_offline_asr: true
    });

    // Explicit stop still succeeds while suspended.
    const stopRes = await h.controller.control({ action: 'stop', taskId: 'task_a' });
    expect(stopRes.ok).toBe(true);
    expect(stopRes.stopped).toBe(true);
  });

  it('#9 P2: real VideoDistillServiceImpl preserves tail-unconfirmed warning across sync flush failure and async background drain timeout', async () => {
    // Case A: sync finalize path (flush fails, no pending audio in service queue).
    const fxSync = createRealPlugin();
    try {
      const controller = new ForegroundDistillController({
        getService: () => fxSync.plugin.service,
        getTaskStore: () => fxSync.tasks,
        isCourseViewVisible: () => true,
        ensureWorkbench: async () => ({ ok: true }),
        navigateCourse: async () => ({ ok: true }),
        getCurrentCourseUrl: () => 'https://course.example.test/sync-tail',
        probePlayback: async () =>
          makePlayback({
            mediaKey: 'generic:sync-tail',
            media: {
              ...makePlayback().media!,
              platform: 'generic',
              videoId: 'sync-tail',
              mediaKey: 'generic:sync-tail',
              pageUrl: 'https://course.example.test/sync-tail',
              isFeedEntry: false
            }
          }),
        runWebOp: async () => ({ ok: true }),
        setOutputMuted: (m) => m,
        getOutputMuted: () => true,
        captureCourseFrame: async () => ({
          png: PNG_1X1,
          anchorSeconds: 5,
          durationSeconds: 120,
          title: '同步尾音课',
          url: 'https://course.example.test/sync-tail',
          paused: false,
          ended: false,
          readyState: 4,
          captureSource: 'video-canvas' as const,
          videoWidth: 1,
          videoHeight: 1,
          mediaKey: 'generic:sync-tail',
          videoId: 'sync-tail'
        }),
        requestAudioFlush: async () => ({ ok: false, timedOut: true }),
        waitForDrain: async () => ({ drained: true, timedOut: false, pendingChunks: 0 }),
        drainTimeoutMs: 50,
        pollIntervalMs: 10
      });

      const started = await controller.start({
        url: 'https://course.example.test/sync-tail',
        captureAudio: true,
        asrMode: 'realtime',
        autoPlay: false
      });
      await waitFor(() => (fxSync.tasks.getTask(started.task.id)?.frameCount ?? 0) >= 1);

      const stopped = await controller.control({ action: 'stop', taskId: started.task.id });
      expect(stopped.tail_confirmed).toBe(false);
      expect(stopped.warnings).toEqual([FOREGROUND_TAIL_CONFIRM_TIMEOUT_TEXT]);
      await waitFor(() => fxSync.tasks.getTask(started.task.id)?.status === 'ready_for_agent');
      const finalSyncTask = fxSync.tasks.getTask(started.task.id)!;
      expect(finalSyncTask.coverageNote).toContain('Web 自动蒸馏');
      expect(finalSyncTask.coverageNote).toContain(FOREGROUND_TAIL_CONFIRM_TIMEOUT_TEXT);
    } finally {
      fxSync.close();
    }

    // Case B: async background finalize path (audio chunk still transcribing -> drain timeout).
    const fxAsync = createRealPlugin({ transcribeDelayMs: 400 });
    try {
      const controller = new ForegroundDistillController({
        getService: () => fxAsync.plugin.service,
        getTaskStore: () => fxAsync.tasks,
        isCourseViewVisible: () => true,
        ensureWorkbench: async () => ({ ok: true }),
        navigateCourse: async () => ({ ok: true }),
        getCurrentCourseUrl: () => 'https://course.example.test/async-tail',
        probePlayback: async () =>
          makePlayback({
            mediaKey: 'generic:async-tail',
            media: {
              ...makePlayback().media!,
              platform: 'generic',
              videoId: 'async-tail',
              mediaKey: 'generic:async-tail',
              pageUrl: 'https://course.example.test/async-tail',
              isFeedEntry: false
            }
          }),
        runWebOp: async () => ({ ok: true }),
        setOutputMuted: (m) => m,
        getOutputMuted: () => true,
        captureCourseFrame: async () => ({
          png: PNG_1X1,
          anchorSeconds: 5,
          durationSeconds: 120,
          title: '异步尾音课',
          url: 'https://course.example.test/async-tail',
          paused: false,
          ended: false,
          readyState: 4,
          captureSource: 'video-canvas' as const,
          videoWidth: 1,
          videoHeight: 1,
          mediaKey: 'generic:async-tail',
          videoId: 'async-tail'
        }),
        requestAudioFlush: async () => ({ ok: true }),
        waitForDrain: async () => ({ drained: false, timedOut: true, pendingChunks: 1 }),
        drainTimeoutMs: 40,
        pollIntervalMs: 10
      });

      const started = await controller.start({
        url: 'https://course.example.test/async-tail',
        captureAudio: true,
        asrMode: 'realtime',
        autoPlay: false
      });
      await waitFor(() => (fxAsync.tasks.getTask(started.task.id)?.frameCount ?? 0) >= 1);
      const sessionId = (fxAsync.plugin.service.getAutoCaptureState() as { captureSessionId?: string })
        .captureSessionId;
      // Start an in-flight chunk so stopWebDistill enters beginBackgroundFinalize().
      const pendingIngest = fxAsync.plugin.service.ingestAudioChunk({
        taskId: started.task.id,
        wav: makeWav(1, 8000),
        durationSeconds: 1,
        windowEndSeconds: 10,
        sampleRate: 8000,
        videoStartSeconds: 9,
        videoEndSeconds: 10,
        chunkSeq: 1,
        captureSessionId: sessionId
      });
      await waitTick(20);

      const stopped = await controller.control({ action: 'stop', taskId: started.task.id });
      expect(stopped.tail_confirmed).toBe(false);
      expect(stopped.warnings).toEqual([FOREGROUND_TAIL_CONFIRM_TIMEOUT_TEXT]);
      expect(fxAsync.tasks.getTask(started.task.id)?.status).toBe('preparing');
      await pendingIngest.catch(() => undefined);
      await waitFor(() => fxAsync.tasks.getTask(started.task.id)?.status === 'ready_for_agent', 5000);
      const finalAsyncTask = fxAsync.tasks.getTask(started.task.id)!;
      expect(finalAsyncTask.coverageNote).toContain('Web 自动蒸馏');
      expect(finalAsyncTask.coverageNote).toContain('排空超时');
      expect(finalAsyncTask.coverageNote).toContain(FOREGROUND_TAIL_CONFIRM_TIMEOUT_TEXT);
    } finally {
      fxAsync.close();
    }
  });
});
