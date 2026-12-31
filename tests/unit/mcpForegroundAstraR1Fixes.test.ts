import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error -- plain ESM module has no TypeScript declarations.
import { renderStudyDeskGuideMarkdown } from '../../scripts/mcp-guide.mjs';
// @ts-expect-error -- plain ESM module has no TypeScript declarations.
import {
  VIDEO_DISTILL_TOOL_ANNOTATIONS,
  VIDEO_DISTILL_TOOLS,
  createVideoDistillMcpTools
} from '../../scripts/video-mcp-tools.mjs';
import { AnnotationStore } from '../../src/core/annotationStore';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import type { PluginKernelContext, TranscriberLike } from '../../src/core/contracts';
import { StudyStore } from '../../src/entities/store/studyStore';
import { TaskStore } from '../../src/core/taskStore';
import { NotesVault } from '../../src/entities/notes/notesVault';
import {
  FOREGROUND_TAIL_CONFIRM_TIMEOUT_TEXT,
  ForegroundDistillController,
  ForegroundDistillError,
  type ForegroundDistillControllerDeps
} from '../../src/main/foregroundDistillController';
import { createReceiver, type ReceiverHandle } from '../../src/main/receiver';
import type { VideoMcpContext } from '../../src/main/videoMcpRoutes';
import { createVideoDistillPlugin } from '../../src/plugins/video-distill';
import type { PlaybackState } from '../../src/shared/ipc';
import { resolveLessonDedupeKey } from '../../src/shared/mediaIdentity';
import { sanitizeUserErrorSummary } from '../../src/shared/sanitizeError';
import type { DistillTask, DistillTaskActionResult, StartWebDistillInput } from '../../src/shared/tasks';
import { isSameLessonUrl } from '../../src/shared/url';
import { redactUrlsForLog } from '../../src/shared/urlPrivacy';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DAY = '2026-12-31';
const TOKEN = 'astra-r1-fix-test-token';
const tempDirs: string[] = [];

function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePlayback(overrides: Partial<PlaybackState> = {}): PlaybackState {
  const pageUrl = overrides.media?.pageUrl ?? 'https://course.example.test/lesson?episode=1';
  const mediaKey = overrides.mediaKey ?? overrides.media?.mediaKey ?? 'generic:vid-a';
  return {
    found: true,
    currentTime: 25,
    duration: 120,
    paused: false,
    ended: false,
    error: null,
    playbackRate: 1,
    seeking: false,
    readyState: 4,
    media: {
      platform: 'generic',
      videoId: 'vid-a',
      mediaKey,
      src: 'https://cdn.example.test/a.mp4',
      title: '课程 A',
      author: '讲师',
      singleVideoUrl: pageUrl,
      durationSeconds: 120,
      pageUrl,
      stable: true,
      isFeedEntry: false,
      anchorSeconds: 25,
      paused: false,
      ended: false,
      visibleFraction: 1,
      ...(overrides.media ?? {})
    },
    mediaKey,
    mediaTitle: '课程 A',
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
    sourceUrl: 'https://course.example.test/lesson?episode=1',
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
    mediaKey: 'generic:vid-a',
    projectId: null,
    archivedAt: null,
    interruptedAt: null,
    error: null,
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    ...overrides
  };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function waitTick(ms = 20): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createRealPlugin(options: { transcribeDelayMs?: number; onTranscribe?: (wavPath: string) => void } = {}) {
  const root = makeTmp('sd-astra-r1-plugin-');
  const vaultRoot = makeTmp('sd-astra-r1-vault-');
  const store = new StudyStore(path.join(root, 'study.sqlite'));
  const tasks = new TaskStore(path.join(root, 'tasks.sqlite'));
  const annotations = new AnnotationStore(path.join(root, 'annotations.sqlite'));
  const events = new EventBus();
  const routes = new PluginRouteRegistry();
  const transcriber: TranscriberLike = {
    name: 'unit-stub',
    detail: 'unit-stub',
    transcribe: async (wavPath) => {
      options.onTranscribe?.(wavPath);
      if (options.transcribeDelayMs) {
        await waitTick(options.transcribeDelayMs);
      }
      return {
        ok: true,
        segments: [{ time: 0, text: '测试转写' }],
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
  const plugin = createVideoDistillPlugin({ scenePollMs: 60_000 });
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

function createControllerHarness(overrides: Partial<ForegroundDistillControllerDeps> = {}) {
  const events: string[] = [];
  const logs: Array<{ type: string; data?: Record<string, unknown> }> = [];
  const toasts: Array<{ tone: string; text: string }> = [];
  const manualStops: Array<{ url: string; mediaKey?: string | null; videoId?: string | null; stopped: boolean }> = [];
  const tasksMap = new Map<string, DistillTask>();
  const chunksMap = new Map<string, Array<{ status: string }>>();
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
  let currentUrl = 'https://course.example.test/lesson?episode=1';
  let playback: PlaybackState | null = makePlayback();
  let muted = false;
  let rate = 1;
  let startSeq = 1;
  const webOps: string[] = [];

  const service = {
    getAutoCaptureState: () => active,
    startWebDistill: vi.fn(async (input: StartWebDistillInput) => {
      events.push('startWebDistill');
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
        captureSessionId: 'sess-1',
        asrMode: task.asrMode,
        suspendedForLessonSwitch: false
      };
      return { ok: true, task } satisfies DistillTaskActionResult;
    }),
    stopWebDistill: vi.fn(async (opts?: { expectedTaskId?: string; expectedCaptureSessionId?: string }) => {
      events.push('stopWebDistill');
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
    }),
    runOfflineAsr: vi.fn(async (taskId: string) => ({ ok: true, task: tasksMap.get(taskId) })),
    finishInterruptedPreparation: vi.fn(async (taskId: string, opts?: { asyncOfflineAsr?: boolean }) => {
      const task = tasksMap.get(taskId);
      if (!task) return { ok: false, error: 'missing' };
      const pending = (chunksMap.get(taskId) ?? []).some((c) => c.status === 'pending');
      if (opts?.asyncOfflineAsr && pending) {
        return { ok: true, task, offlineAsrTriggered: true };
      }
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
      webOps.push(cmd.op);
      events.push(`webOp:${cmd.op}`);
      if (cmd.op === 'set-rate') rate = cmd.rate;
      return { ok: true };
    },
    setOutputMuted: (next) => {
      events.push(`mute:${next}`);
      muted = next;
      return muted;
    },
    getOutputMuted: () => muted,
    getPlaybackRate: () => rate,
    captureCourseFrame: async () => ({ ok: true }),
    requestAudioFlush: async () => ({ ok: true }),
    waitForDrain: async () => ({ drained: true, timedOut: false, pendingChunks: 0 }),
    notifyManualStop: (payload) => {
      events.push(`manualStop:${payload.stopped}`);
      manualStops.push(payload);
    },
    notifyStateChanged: () => {
      events.push(`stateChanged:${active.active}`);
    },
    toast: (tone, text) => {
      toasts.push({ tone, text });
    },
    log: (type, data) => {
      logs.push({ type, data: data as Record<string, unknown> | undefined });
    },
    pollIntervalMs: 10,
    ...overrides
  });

  return {
    controller,
    service,
    events,
    logs,
    toasts,
    manualStops,
    tasksMap,
    chunksMap,
    webOps,
    setActive: (next: typeof active) => {
      active = next;
    },
    getActive: () => active,
    setCurrentUrl: (next: string) => {
      currentUrl = next;
    },
    setPlayback: (next: PlaybackState | null) => {
      playback = next;
    },
    bumpExternalStartSeq: () => {
      startSeq += 1;
    }
  };
}

const receivers: ReceiverHandle[] = [];

afterEach(async () => {
  while (receivers.length > 0) {
    await receivers.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Astra R1 fixes for Item 322 foreground distill', () => {
  it('#1 P1: aborts start without touching player when page switches or UI starts B, and service refuses replacement', async () => {
    const h = createControllerHarness({
      probePlayback: async () => {
        h.setCurrentUrl('https://course.example.test/lesson?episode=2');
        h.bumpExternalStartSeq();
        return makePlayback({
          media: {
            ...makePlayback().media!,
            pageUrl: 'https://course.example.test/lesson?episode=2',
            mediaKey: 'generic:vid-b',
            videoId: 'vid-b'
          },
          mediaKey: 'generic:vid-b'
        });
      }
    });

    await expect(
      h.controller.start({
        url: 'https://course.example.test/lesson?episode=1',
        outputMuted: true,
        playbackRate: 1.5,
        autoPlay: true
      })
    ).rejects.toMatchObject({ status: 409, code: 'NAVIGATION_CHANGED' });
    expect(h.webOps).toEqual([]);
    expect(h.service.startWebDistill).not.toHaveBeenCalled();

    // Concurrent session B started mid-wait -> 409 TASK_BUSY
    const h2 = createControllerHarness({
      probePlayback: async () => {
        h2.setActive({
          active: true,
          taskId: 'task_b',
          sourceUrl: 'https://course.example.test/lesson?episode=2',
          captureSessionId: 'sess-b'
        });
        return makePlayback();
      }
    });
    await expect(
      h2.controller.start({
        url: 'https://course.example.test/lesson?episode=1',
        outputMuted: true,
        playbackRate: 1.5,
        autoPlay: true
      })
    ).rejects.toMatchObject({ status: 409, code: 'TASK_BUSY', extra: { task_id: 'task_b' } });
    expect(h2.webOps).toEqual([]);
    expect(h2.service.startWebDistill).not.toHaveBeenCalled();

    // Real service disallowReplaceActiveSession guard refuses to replace B
    const fx = createRealPlugin();
    try {
      const startedB = await fx.plugin.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: 'https://course.example.test/lesson?episode=2',
          mediaKey: 'generic:vid-b',
          captureAudio: false
        },
        async () => null
      );
      expect(startedB.ok, startedB.error).toBe(true);
      const before = fx.plugin.service.getAutoCaptureState();

      const rejectedA = await fx.plugin.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: 'https://course.example.test/lesson?episode=1',
          mediaKey: 'generic:vid-a',
          captureAudio: false,
          disallowReplaceActiveSession: true
        },
        async () => null
      );
      expect(rejectedA.ok).toBe(false);
      const after = fx.plugin.service.getAutoCaptureState();
      expect(after.active).toBe(true);
      expect(after.taskId).toBe(before.taskId);
      expect((after as { captureSessionId?: string }).captureSessionId).toBe(
        (before as { captureSessionId?: string }).captureSessionId
      );
    } finally {
      fx.close();
    }
  });

  it('#2 P1: suspended or mismatched lesson B cannot finalize A or receive A play/pause/set-rate', async () => {
    const h = createControllerHarness();
    await h.controller.start({
      url: 'https://course.example.test/lesson?episode=1',
      autoFinalizeOnEnded: true
    });
    h.webOps.length = 0;

    // Switch to B while A is suspended for lesson switch
    h.setCurrentUrl('https://course.example.test/lesson?episode=2');
    h.setActive({
      ...h.getActive(),
      suspendedForLessonSwitch: true
    });
    const playbackB = makePlayback({
      currentTime: 120,
      duration: 120,
      paused: true,
      ended: true,
      mediaKey: 'generic:vid-b',
      media: {
        ...makePlayback().media!,
        pageUrl: 'https://course.example.test/lesson?episode=2',
        mediaKey: 'generic:vid-b',
        videoId: 'vid-b'
      }
    });
    h.setPlayback(playbackB);
    h.controller.observePlayback(playbackB);
    await waitTick(30);
    expect(h.service.stopWebDistill).not.toHaveBeenCalled();

    // Player controls against A must return 409 TASK_MISMATCH and never touch B's player
    for (const input of [
      { action: 'play' as const, taskId: 'task_a' },
      { action: 'pause' as const, taskId: 'task_a' },
      { action: 'update' as const, taskId: 'task_a', playbackRate: 2 }
    ]) {
      await expect(h.controller.control(input)).rejects.toMatchObject({
        status: 409,
        code: 'TASK_MISMATCH'
      });
    }
    expect(h.webOps).toEqual([]);

    // Unsuspended A receiving a sample from B (different mediaKey/pageUrl) MUST
    // seal and pause at the boundary under Issue #32 instead of bleeding B into A.
    h.setActive({ ...h.getActive(), suspendedForLessonSwitch: false });
    h.controller.observePlayback(playbackB);
    await waitTick(30);
    expect(h.service.stopWebDistill).toHaveBeenCalledTimes(1);
    expect(h.service.stopWebDistill).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedTaskId: 'task_a',
        expectedCaptureSessionId: 'sess-1',
        stopReason: 'video_id_changed'
      })
    );

    // A subsequent explicit stop is idempotent (already stopped / no duplicate stopWebDistill)
    const stopRes = await h.controller.control({ action: 'stop', taskId: 'task_a' });
    expect(stopRes.ok).toBe(true);
    expect(h.service.stopWebDistill).toHaveBeenCalledTimes(1);

    // Real service exposes suspendedForLessonSwitch
    const fx = createRealPlugin();
    try {
      const started = await fx.plugin.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: 'https://course.example.test/lesson?episode=1',
          mediaKey: 'generic:vid-a',
          captureAudio: false
        },
        async () => null
      );
      expect(started.ok, started.error).toBe(true);
      expect(fx.plugin.service.suspendSessionForLessonSwitch?.(started.task!.id)).toBe(true);
      expect(fx.plugin.service.getAutoCaptureState().suspendedForLessonSwitch).toBe(true);
      expect(
        fx.plugin.service.resumeSessionForLessonSwitch?.(started.task!.id, 'generic:vid-a')
      ).toBe(true);
      expect(fx.plugin.service.getAutoCaptureState().suspendedForLessonSwitch).toBe(false);
    } finally {
      fx.close();
    }
  });

  it('#3 P1: late flush ACK never stops a newer task C or a new captureSessionId of the same taskId', async () => {
    // Case A: delayed flush ACK while task C replaces task A
    const flushA = deferred<{ ok: boolean }>();
    const hA = createControllerHarness({
      requestAudioFlush: () => flushA.promise
    });
    await hA.controller.start({ url: 'https://course.example.test/lesson?episode=1' });
    const stopPromiseA = hA.controller.control({ action: 'stop', taskId: 'task_a' });
    hA.setActive({
      active: true,
      taskId: 'task_c',
      sourceUrl: 'https://course.example.test/lesson?episode=3',
      pageUrl: 'https://course.example.test/lesson?episode=3',
      mediaKey: 'generic:vid-c',
      captureAudio: true,
      captureSessionId: 'sess-c'
    });
    flushA.resolve({ ok: true });
    const resA = await stopPromiseA;
    expect(resA.stopped).toBe(false);
    expect(hA.service.stopWebDistill).not.toHaveBeenCalled();
    expect(hA.getActive().taskId).toBe('task_c');
    expect(hA.manualStops.filter((m) => m.stopped)).toEqual([]);

    // Case B: delayed flush ACK while same taskId A restarts with sess-2
    const flushB = deferred<{ ok: boolean }>();
    const hB = createControllerHarness({
      requestAudioFlush: () => flushB.promise
    });
    await hB.controller.start({ url: 'https://course.example.test/lesson?episode=1' });
    const stopPromiseB = hB.controller.control({ action: 'stop', taskId: 'task_a' });
    hB.setActive({
      ...hB.getActive(),
      captureSessionId: 'sess-2'
    });
    flushB.resolve({ ok: true });
    const resB = await stopPromiseB;
    expect(resB.stopped).toBe(false);
    expect(hB.service.stopWebDistill).not.toHaveBeenCalled();
    expect(hB.getActive().captureSessionId).toBe('sess-2');

    // Case C: real service stopWebDistill enforces (expectedTaskId, expectedCaptureSessionId)
    const fx = createRealPlugin();
    try {
      const started1 = await fx.plugin.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: 'https://course.example.test/lesson?episode=1',
          captureAudio: false
        },
        async () => null
      );
      const sess1 = (fx.plugin.service.getAutoCaptureState() as { captureSessionId?: string })
        .captureSessionId!;
      expect(started1.ok, started1.error).toBe(true);
      expect(sess1).toBeTruthy();

      const wrongTask = await fx.plugin.service.stopWebDistill({
        expectedTaskId: 'other_task',
        expectedCaptureSessionId: sess1
      });
      expect(wrongTask).toEqual({ ok: false, stoppedTaskId: null });
      expect(fx.plugin.service.getAutoCaptureState().active).toBe(true);

      const wrongSession = await fx.plugin.service.stopWebDistill({
        expectedTaskId: started1.task!.id,
        expectedCaptureSessionId: 'stale-session-id'
      });
      expect(wrongSession).toEqual({ ok: false, stoppedTaskId: null });
      expect(fx.plugin.service.getAutoCaptureState().active).toBe(true);

      const exactStop = await fx.plugin.service.stopWebDistill({
        expectedTaskId: started1.task!.id,
        expectedCaptureSessionId: sess1
      });
      expect(exactStop).toEqual({ ok: true, stoppedTaskId: started1.task!.id });
      expect(fx.plugin.service.getAutoCaptureState().active).toBe(false);

      // No-arg compatibility still works
      const started2 = await fx.plugin.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: 'https://course.example.test/lesson?episode=2',
          captureAudio: false
        },
        async () => null
      );
      const compatStop = await fx.plugin.service.stopWebDistill();
      expect(compatStop).toEqual({ ok: true, stoppedTaskId: started2.task!.id });
    } finally {
      fx.close();
    }
  });

  it('#4 P1: redacts bare OAuth fragments across urlPrivacy, sanitizeError, controller, route errors, and progress_label', async () => {
    const rawSamples = [
      'player error #access_token=DEMO_ONLY_ACCESS&id_token=DEMO_ONLY_ID',
      'redirect failed:#token=DEMO_ONLY_TOK',
      'auth rejected #id_token=DEMO_ONLY_ID #heading-1 #t=120'
    ];
    for (const raw of rawSamples) {
      for (const cleaned of [redactUrlsForLog(raw), sanitizeUserErrorSummary(raw)]) {
        expect(cleaned).not.toContain('DEMO_ONLY_ACCESS');
        expect(cleaned).not.toContain('DEMO_ONLY_ID');
        expect(cleaned).not.toContain('DEMO_ONLY_TOK');
      }
    }
    expect(redactUrlsForLog('jump to #heading-1 at #t=120')).toContain('#heading-1');
    expect(redactUrlsForLog('jump to #heading-1 at #t=120')).toContain('#t=120');
    expect(sanitizeUserErrorSummary('jump to #heading-1 at #t=120')).toContain('#heading-1');
    expect(sanitizeUserErrorSummary('jump to #heading-1 at #t=120')).toContain('#t=120');

    // Controller error message redaction
    const h = createControllerHarness({
      runWebOp: async () => ({
        ok: false,
        error: '播放失败 #access_token=DEMO_ONLY_PLAYER&id_token=DEMO_ONLY_JWT #heading-1 #t=120'
      })
    });
    await h.controller.start({ url: 'https://course.example.test/lesson?episode=1' });
    let caught: unknown;
    try {
      await h.controller.control({ action: 'play', taskId: 'task_a' });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ForegroundDistillError);
    const errMsg = (caught as ForegroundDistillError).message;
    expect(errMsg).not.toContain('DEMO_ONLY_PLAYER');
    expect(errMsg).not.toContain('DEMO_ONLY_JWT');
    expect(errMsg).toContain('#heading-1');
    expect(errMsg).toContain('#t=120');

    // Receiver route error & task progress_label redaction
    const vaultRoot = makeTmp('sd-r1-privacy-vault-');
    const leakedTask = makeTask('task_leak', {
      progressLabel: '跳转 #access_token=DEMO_ONLY_LABEL&token=DEMO_ONLY_TOK2 #heading-1 #t=120'
    });
    const ctx: VideoMcpContext = {
      appVersion: '0.7.10',
      platform: 'darwin',
      probes: {
        ytDlp: () => ({ state: 'missing' }),
        ffmpeg: () => ({ state: 'ready' }),
        ffprobe: () => ({ state: 'ready' }),
        asr: () => ({ state: 'configured', provider: 'local-whisper', effective_provider: 'local-whisper', mode: 'offline' })
      },
      plugins: {
        videoDistill: { version: '0.4.0', state: 'active' },
        transcriber: { version: '0.4.0', state: 'active' }
      },
      taskStore: {
        getTask: (id) => (id === leakedTask.id ? leakedTask : null),
        updateTask: () => null
      },
      notesVault: new NotesVault(vaultRoot),
      foreground: {
        start: async () => {
          throw new ForegroundDistillError(
            422,
            'START_FAILED',
            '错误 #access_token=DEMO_ONLY_ROUTE&id_token=DEMO_ONLY_ROUTE_ID #heading-1 #t=120'
          );
        },
        control: async () => {
          throw new ForegroundDistillError(
            422,
            'VIDEO_NOT_READY',
            '控制失败 #token=DEMO_ONLY_CTRL #heading-1 #t=120'
          );
        },
        getSnapshot: () => null
      },
      settings: () => ({ vaultDir: vaultRoot, distill: {}, asr: { mode: 'offline', provider: 'local-whisper' } }),
      resolveCapabilities: () => ['start_video_distill', 'control_video_distill', 'get_task']
    };
    const receiver = await createReceiver({
      port: 0,
      token: TOKEN,
      onCapture: () => ({ cardId: 'x', anchor: '0' }),
      videoMcp: ctx
    });
    receivers.push(receiver);

    const statusResp = await fetch(`${receiver.url}/api/tasks/task_leak/status`, {
      headers: { 'x-studydesk-token': TOKEN }
    });
    const statusJson = (await statusResp.json()) as { task: { progress_label: string } };
    expect(statusJson.task.progress_label).not.toContain('DEMO_ONLY_LABEL');
    expect(statusJson.task.progress_label).not.toContain('DEMO_ONLY_TOK2');
    expect(statusJson.task.progress_label).toContain('#heading-1');
    expect(statusJson.task.progress_label).toContain('#t=120');

    const ctrlResp = await fetch(`${receiver.url}/api/tasks/control-video`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-studydesk-token': TOKEN },
      body: JSON.stringify({ action: 'play', task_id: 'task_leak' })
    });
    const ctrlJson = (await ctrlResp.json()) as { error: string };
    expect(ctrlResp.status).toBe(422);
    expect(ctrlJson.error).not.toContain('DEMO_ONLY_CTRL');
    expect(ctrlJson.error).toContain('#heading-1');
    expect(ctrlJson.error).toContain('#t=120');
  });

  it('#5 P1: marks control_video_distill openWorldHint=true and documents remote ASR', () => {
    expect(VIDEO_DISTILL_TOOL_ANNOTATIONS.control_video_distill.openWorldHint).toBe(true);
    const tool = VIDEO_DISTILL_TOOLS.find((t: { name: string }) => t.name === 'control_video_distill');
    expect(tool?.description).toContain('openai-api');
    expect(tool?.description).toContain('openWorldHint: true');
    const guide = renderStudyDeskGuideMarkdown({});
    expect(guide).toContain('control_video_distill');
    expect(guide).toContain('remote ASR');
  });

  it('#6 P2: finish_preparation on interrupted task accepts offline ASR asynchronously and deduplicates', async () => {
    let transcribeCalls = 0;
    const fx = createRealPlugin({
      transcribeDelayMs: 120,
      onTranscribe: () => {
        transcribeCalls += 1;
      }
    });
    try {
      const task = fx.tasks.createTask({
        kind: 'web_distill',
        status: 'preparing',
        title: '中断课',
        sourceUrl: 'https://course.example.test/interrupted',
        day: DAY,
        asrMode: 'offline',
        asrProvider: 'local-whisper',
        source: 'web-auto',
        frameCount: 0,
        segmentCount: 0,
        audioChunkCount: 1,
        pendingAudioChunks: 1,
        interruptedAt: '2026-12-31T01:00:00.000Z'
      });
      const sampleRate = 8000;
      const samples = sampleRate;
      const wavBuf = Buffer.alloc(44 + samples * 2);
      wavBuf.write('RIFF', 0);
      wavBuf.writeUInt32LE(36 + samples * 2, 4);
      wavBuf.write('WAVE', 8);
      wavBuf.write('fmt ', 12);
      wavBuf.writeUInt32LE(16, 16);
      wavBuf.writeUInt16LE(1, 20);
      wavBuf.writeUInt16LE(1, 22);
      wavBuf.writeUInt32LE(sampleRate, 24);
      wavBuf.writeUInt32LE(sampleRate * 2, 28);
      wavBuf.writeUInt16LE(2, 32);
      wavBuf.writeUInt16LE(16, 34);
      wavBuf.write('data', 36);
      wavBuf.writeUInt32LE(samples * 2, 40);
      const cardId = `${task.id}-a001`;
      const audioRel = fx.store.writeAudio(DAY, cardId, wavBuf, 'wav');
      const png1x1 = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64'
      );
      fx.store.saveCard({
        id: cardId,
        day: DAY,
        created: '2026-12-31T01:00:00.000Z',
        source: 'webview',
        track: 'distill',
        course: '中断课',
        courseUrl: 'https://course.example.test/interrupted',
        anchorSeconds: 0,
        width: 1,
        height: 1,
        png: png1x1,
        audio: audioRel,
        audioOnly: true,
        hasImage: false,
        audioWindowStart: 0,
        audioDurationSeconds: 1,
        transcriptStatus: 'pending',
        note: 'Web 自动蒸馏 · 连续音频段',
        taskId: task.id
      });
      fx.tasks.recordAudioChunk({
        taskId: task.id,
        cardId,
        chunkIndex: 0,
        audioRelPath: audioRel,
        startSec: 0,
        endSec: 1,
        status: 'pending',
        source: 'web-auto-capture'
      });

      const t0 = Date.now();
      const first = await fx.plugin.service.finishInterruptedPreparation!(task.id, {
        asyncOfflineAsr: true
      });
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeLessThan(100);
      expect(first.ok, first.error).toBe(true);
      expect(first.offlineAsrTriggered).toBe(true);

      // Duplicate concurrent finish_preparation does not spawn a second ASR run
      const second = await fx.plugin.service.finishInterruptedPreparation!(task.id, {
        asyncOfflineAsr: true
      });
      expect(second.ok, second.error).toBe(true);
      expect(second.offlineAsrTriggered).toBe(true);

      await waitTick(300);
      expect(transcribeCalls).toBe(1);
      const after = fx.tasks.getTask(task.id);
      expect(after?.interruptedAt ?? null).toBeNull();
      expect(after?.status).toBe('ready_for_agent');

      // Zero-pending interrupted task returns offlineAsrTriggered=false synchronously
      const noAsrTask = fx.tasks.createTask({
        kind: 'web_distill',
        status: 'preparing',
        title: '无待转写中断课',
        sourceUrl: 'https://course.example.test/interrupted-2',
        day: DAY,
        source: 'web-auto',
        frameCount: 1,
        segmentCount: 1,
        audioChunkCount: 0,
        pendingAudioChunks: 0,
        interruptedAt: '2026-12-31T01:00:00.000Z'
      });
      const noAsrRes = await fx.plugin.service.finishInterruptedPreparation!(noAsrTask.id, {
        asyncOfflineAsr: true
      });
      expect(noAsrRes.ok).toBe(true);
      expect(noAsrRes.offlineAsrTriggered).toBe(false);
      expect(noAsrRes.task?.status).toBe('ready_for_agent');
    } finally {
      fx.close();
    }
  });

  it('#7 P2: enforces internal start deadline (never plays or creates session after timeout) and 35s client timeout for auto_capture', async () => {
    const navDone = deferred<{ ok: boolean }>();
    const h = createControllerHarness({
      startDeadlineMs: 80,
      navigateCourse: async () => {
        setTimeout(() => navDone.resolve({ ok: true }), 180);
        return navDone.promise;
      }
    });
    h.setCurrentUrl('https://other.example.test/');
    const t0 = Date.now();
    await expect(
      h.controller.start({
        url: 'https://course.example.test/slow',
        outputMuted: true,
        playbackRate: 2,
        autoPlay: true
      })
    ).rejects.toMatchObject({ status: 504, code: 'START_TIMEOUT' });
    expect(Date.now() - t0).toBeLessThan(170);
    await waitTick(200);
    expect(h.webOps).toEqual([]);
    expect(h.service.startWebDistill).not.toHaveBeenCalled();

    // Verify client timeout: 35s for auto_capture, 30s for download_url
    const seenTimeouts: number[] = [];
    const origTimeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      seenTimeouts.push(ms);
      return origTimeout(ms);
    });
    try {
      const client = createVideoDistillMcpTools({
        apiUrl: 'http://127.0.0.1:1',
        token: TOKEN,
        fetchImpl: async () =>
          new Response(JSON.stringify({ ok: true, outcome: 'accepted', task: { task_id: 't1' } }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          })
      });
      await client.callTool('start_video_distill', {
        url: 'https://course.example.test/lesson',
        mode: 'auto_capture'
      });
      await client.callTool('start_video_distill', {
        url: 'https://course.example.test/lesson',
        mode: 'download_url'
      });
      expect(seenTimeouts).toEqual([35_000, 30_000]);
    } finally {
      spy.mockRestore();
    }
  });

  it('#8 P2: emits manual-stop before active=false broadcast and suppresses autoStartOnPlay restart until explicit start', async () => {
    const h = createControllerHarness();
    h.setPlayback(
      makePlayback({
        mediaKey: 'bilibili:BV1abc',
        media: {
          ...makePlayback().media!,
          platform: 'bilibili',
          videoId: 'BV1abc',
          mediaKey: 'bilibili:BV1abc',
          pageUrl: 'https://www.bilibili.com/video/BV1abc?p=2'
        }
      })
    );
    await h.controller.start({ url: 'https://www.bilibili.com/video/BV1abc?p=2' });
    h.events.length = 0;

    await h.controller.control({ action: 'stop', taskId: 'task_a' });
    const manualIdx = h.events.indexOf('manualStop:true');
    const stopIdx = h.events.indexOf('stopWebDistill');
    const stateIdx = h.events.indexOf('stateChanged:false');
    expect(manualIdx).toBeGreaterThanOrEqual(0);
    expect(manualIdx).toBeLessThan(stopIdx);
    expect(stopIdx).toBeLessThan(stateIdx);

    // Simulate WorkbenchPage autoStartOnPlay guard with the emitted signal
    let manualStoppedKey: string | null = null;
    const stopSignal = h.manualStops.find((s) => s.stopped)!;
    manualStoppedKey = resolveLessonDedupeKey(stopSignal.url, {
      ...(stopSignal.mediaKey ? { mediaKey: stopSignal.mediaKey } : {}),
      videoId: stopSignal.videoId ?? null
    });
    const autoStartKey = resolveLessonDedupeKey('https://www.bilibili.com/video/BV1abc?p=2', {
      platform: 'bilibili',
      videoId: 'BV1abc',
      mediaKey: 'bilibili:BV1abc'
    });
    expect(manualStoppedKey).toBe(autoStartKey);

    // Explicit start clears the stop marker
    await h.controller.start({ url: 'https://www.bilibili.com/video/BV1abc?p=2' });
    const clearSignal = h.manualStops.at(-1)!;
    expect(clearSignal.stopped).toBe(false);
    const clearKey = resolveLessonDedupeKey(clearSignal.url, {
      ...(clearSignal.mediaKey ? { mediaKey: clearSignal.mediaKey } : {}),
      videoId: clearSignal.videoId ?? null
    });
    if (clearKey && (manualStoppedKey === clearKey || isSameLessonUrl(stopSignal.url, clearSignal.url))) {
      manualStoppedKey = null;
    }
    expect(manualStoppedKey).toBeNull();

    // Ensure WorkbenchPage subscribes to onDistillManualStop
    const workbenchSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src/renderer/src/pages/WorkbenchPage.tsx'),
      'utf8'
    );
    expect(workbenchSrc).toContain('onDistillManualStop');
    expect(workbenchSrc).toContain('manualStoppedLessonRef.current = chosen');
  });

  it('#9 P2: surfaces tail_confirmed=false and warnings on flush/drain timeout across stop, ended, and route', async () => {
    const h = createControllerHarness({
      requestAudioFlush: async () => ({ ok: false, timedOut: true }),
      waitForDrain: async () => ({ drained: false, timedOut: true, pendingChunks: 2 })
    });
    await h.controller.start({ url: 'https://course.example.test/lesson?episode=1' });
    const stopRes = await h.controller.control({ action: 'stop', taskId: 'task_a' });
    expect(stopRes.tail_confirmed).toBe(false);
    expect(stopRes.warnings).toEqual([FOREGROUND_TAIL_CONFIRM_TIMEOUT_TEXT]);
    expect(h.toasts.some((t) => t.text === FOREGROUND_TAIL_CONFIRM_TIMEOUT_TEXT)).toBe(true);
    expect(h.tasksMap.get('task_a')?.coverageNote).toContain(FOREGROUND_TAIL_CONFIRM_TIMEOUT_TEXT);

    // Auto-finalize on ended also persists reminder and toasts warning
    const hEnded = createControllerHarness({
      requestAudioFlush: async () => ({ ok: false, timedOut: true })
    });
    await hEnded.controller.start({
      url: 'https://course.example.test/lesson?episode=1',
      autoFinalizeOnEnded: true
    });
    hEnded.controller.observePlayback(
      makePlayback({ currentTime: 120, duration: 120, paused: true, ended: true })
    );
    await waitTick(40);
    expect(hEnded.logs.some((l) => l.type === 'foreground-distill-tail-incomplete')).toBe(true);
    expect(hEnded.toasts.some((t) => t.text === FOREGROUND_TAIL_CONFIRM_TIMEOUT_TEXT)).toBe(true);
    expect(hEnded.tasksMap.get('task_a')?.coverageNote).toContain(
      FOREGROUND_TAIL_CONFIRM_TIMEOUT_TEXT
    );

    // Route forwards tail_confirmed & warnings verbatim (sanitized)
    const vaultRoot = makeTmp('sd-r1-warn-vault-');
    const receiver = await createReceiver({
      port: 0,
      token: TOKEN,
      onCapture: () => ({ cardId: 'x', anchor: '0' }),
      videoMcp: {
        appVersion: '0.7.10',
        platform: 'darwin',
        probes: {
          ytDlp: () => ({ state: 'missing' }),
          ffmpeg: () => ({ state: 'ready' }),
          ffprobe: () => ({ state: 'ready' }),
          asr: () => ({ state: 'configured', provider: 'local-whisper', effective_provider: 'local-whisper', mode: 'offline' })
        },
        plugins: {
          videoDistill: { version: '0.4.0', state: 'active' },
          transcriber: { version: '0.4.0', state: 'active' }
        },
        notesVault: new NotesVault(vaultRoot),
        foreground: {
          start: async () => {
            throw new Error('unused');
          },
          control: async () => ({
            ok: true,
            action: 'stop',
            task_id: 'task_a',
            stopped: true,
            offline_asr_triggered: false,
            tail_confirmed: false,
            warnings: [FOREGROUND_TAIL_CONFIRM_TIMEOUT_TEXT]
          }),
          getSnapshot: () => null
        },
        settings: () => ({ vaultDir: vaultRoot, distill: {}, asr: { mode: 'offline', provider: 'local-whisper' } }),
        resolveCapabilities: () => ['control_video_distill']
      }
    });
    receivers.push(receiver);
    const resp = await fetch(`${receiver.url}/api/tasks/control-video`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-studydesk-token': TOKEN },
      body: JSON.stringify({ action: 'stop', task_id: 'task_a' })
    });
    const json = (await resp.json()) as { tail_confirmed?: boolean; warnings?: string[] };
    expect(resp.status).toBe(200);
    expect(json.tail_confirmed).toBe(false);
    expect(json.warnings).toEqual([FOREGROUND_TAIL_CONFIRM_TIMEOUT_TEXT]);
  });
});
