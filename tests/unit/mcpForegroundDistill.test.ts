import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error -- plain ESM MCP server has no TypeScript declarations.
import { createNoteTools, handleRequest } from '../../scripts/notes-mcp-server.mjs';
// @ts-expect-error -- plain ESM MCP tool module has no TypeScript declarations.
import {
  VIDEO_DISTILL_TOOL_NAMES,
  validateControlVideoMcpArgs,
  validateStartVideoMcpArgs
} from '../../scripts/video-mcp-tools.mjs';
import { TaskStore } from '../../src/core/taskStore';
import { StudyDeskHomeService } from '../../src/entities/desk/service';
import { NotesVault } from '../../src/entities/notes/notesVault';
import {
  ForegroundDistillController,
  ForegroundDistillError,
  type ForegroundDistillControllerDeps
} from '../../src/main/foregroundDistillController';
import {
  createReceiver,
  isVideoMcpRoutePath,
  type ReceiverHandle
} from '../../src/main/receiver';
import { createVideoMcpDeskAdapter } from '../../src/main/videoMcpContext';
import {
  CAPABILITY_NAMES,
  isOwnedVideoMcpRoute,
  type VideoMcpContext
} from '../../src/main/videoMcpRoutes';
import { createWebCapturePlugin, type WebContentsLike } from '../../src/plugins/web-capture';
import type { PlaybackState } from '../../src/shared/ipc';
import type {
  DistillTask,
  DistillTaskActionResult,
  StartWebDistillInput
} from '../../src/shared/tasks';
import type { WebOpCommand } from '../../src/shared/webOps';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MCP_SCRIPT = path.join(REPO_ROOT, 'scripts', 'mcp.mjs');
const DAY = '2026-12-31';
const TOKEN = 'mcp-fg-distill-test-token';

const tempDirs: string[] = [];

function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePlayback(overrides: Partial<PlaybackState> = {}): PlaybackState {
  return {
    found: true,
    currentTime: 12,
    duration: 120,
    paused: false,
    ended: false,
    error: null,
    playbackRate: 1,
    seeking: false,
    readyState: 4,
    media: {
      platform: 'generic',
      videoId: 'vid-1',
      mediaKey: 'generic:vid-1',
      src: 'https://cdn.example.test/video.mp4',
      title: '测试课程',
      author: '讲师',
      singleVideoUrl: 'https://course.example.test/lesson?episode=1',
      durationSeconds: 120,
      pageUrl: 'https://course.example.test/lesson?episode=1',
      stable: true,
      isFeedEntry: false,
      anchorSeconds: 12,
      paused: false,
      ended: false,
      visibleFraction: 1
    },
    mediaKey: 'generic:vid-1',
    mediaTitle: '测试课程',
    ...overrides
  };
}

function waitTick(ms = 20): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await waitTick(10);
  }
  throw new Error('timed out waiting for predicate');
}

interface MockWebFixture {
  wc: WebContentsLike;
  video: {
    paused: boolean;
    ended: boolean;
    playbackRate: number;
    defaultPlaybackRate: number;
    readyState: number;
    currentTime: number;
    duration: number;
    playCalls: number;
    pauseCalls: number;
    play: () => Promise<void>;
    pause: () => void;
    getBoundingClientRect: () => { left: number; top: number; width: number; height: number };
    isConnected: boolean;
    getAttribute: (name: string) => string | null;
    hasAttribute: () => boolean;
  };
}

function makeWebCaptureFixture(initial: { paused: boolean; ended?: boolean }): MockWebFixture {
  const video = {
    paused: initial.paused,
    ended: initial.ended ?? false,
    playbackRate: 1,
    defaultPlaybackRate: 1,
    readyState: 4,
    currentTime: initial.ended ? 100 : 10,
    duration: 100,
    playCalls: 0,
    pauseCalls: 0,
    isConnected: true,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 360 }),
    getAttribute: () => null,
    hasAttribute: () => false,
    play: async () => {
      video.playCalls += 1;
      video.paused = false;
      video.ended = false;
    },
    pause: () => {
      video.pauseCalls += 1;
      video.paused = true;
    }
  };
  const winObj: Record<string, unknown> = {
    innerWidth: 1280,
    innerHeight: 720,
    getComputedStyle: () => ({
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      overflow: 'visible',
      overflowX: 'visible',
      overflowY: 'visible',
      contain: 'none'
    })
  };
  const docObj = {
    querySelectorAll: (selector: string) => (selector === 'video' ? [video] : [])
  };
  const wc: WebContentsLike = {
    on: () => wc,
    isDestroyed: () => false,
    getURL: () => 'https://course.example.test/lesson?episode=1',
    getTitle: () => '测试课',
    reload: () => undefined,
    insertCSS: async () => 'css',
    executeJavaScript: async (code: string) =>
      vm.runInNewContext(code, { window: winObj, document: docObj, Date, Number, Math })
  };
  return { wc, video };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Item 322 WebCapture idempotent play/pause WebOps', () => {
  it('ensure-playing plays paused/ended videos and never pauses an already playing video', async () => {
    const playing = makeWebCaptureFixture({ paused: false, ended: false });
    const pluginA = createWebCapturePlugin({
      getWebContents: () => playing.wc,
      getSession: () => null,
      getExtensionDir: () => ''
    });
    expect(await pluginA.runWebOp({ op: 'ensure-playing' })).toMatchObject({ ok: true });
    expect(playing.video.paused).toBe(false);
    expect(playing.video.playCalls).toBe(0);
    expect(playing.video.pauseCalls).toBe(0);

    const paused = makeWebCaptureFixture({ paused: true, ended: false });
    const pluginB = createWebCapturePlugin({
      getWebContents: () => paused.wc,
      getSession: () => null,
      getExtensionDir: () => ''
    });
    expect(await pluginB.runWebOp({ op: 'ensure-playing' })).toMatchObject({ ok: true });
    expect(paused.video.paused).toBe(false);
    expect(paused.video.playCalls).toBe(1);

    const ended = makeWebCaptureFixture({ paused: true, ended: true });
    const pluginC = createWebCapturePlugin({
      getWebContents: () => ended.wc,
      getSession: () => null,
      getExtensionDir: () => ''
    });
    expect(await pluginC.runWebOp({ op: 'ensure-playing' })).toMatchObject({ ok: true });
    expect(ended.video.ended).toBe(false);
    expect(ended.video.paused).toBe(false);
    expect(ended.video.playCalls).toBe(1);
  });

  it('ensure-paused pauses playing videos and never toggles an already paused video', async () => {
    const paused = makeWebCaptureFixture({ paused: true });
    const pluginA = createWebCapturePlugin({
      getWebContents: () => paused.wc,
      getSession: () => null,
      getExtensionDir: () => ''
    });
    expect(await pluginA.runWebOp({ op: 'ensure-paused' })).toMatchObject({ ok: true });
    expect(paused.video.paused).toBe(true);
    expect(paused.video.playCalls).toBe(0);
    expect(paused.video.pauseCalls).toBe(0);

    const playing = makeWebCaptureFixture({ paused: false });
    const pluginB = createWebCapturePlugin({
      getWebContents: () => playing.wc,
      getSession: () => null,
      getExtensionDir: () => ''
    });
    expect(await pluginB.runWebOp({ op: 'ensure-paused' })).toMatchObject({ ok: true });
    expect(playing.video.paused).toBe(true);
    expect(playing.video.pauseCalls).toBe(1);
  });
});

describe('Item 322 MCP argument validation', () => {
  it('keeps default start_video_distill backward compatible and rejects foreground-only keys in download_url', () => {
    expect(validateStartVideoMcpArgs({ url: 'https://example.test/watch?v=1' })).toEqual({
      url: 'https://example.test/watch?v=1'
    });
    expect(validateStartVideoMcpArgs({ desk_item_id: 'desk_1' })).toEqual({
      desk_item_id: 'desk_1'
    });
    expect(
      validateStartVideoMcpArgs({
        url: 'https://example.test/watch?v=1',
        content_profile: 'slides',
        capture_audio: false,
        asr_mode: 'offline',
        asr_provider: 'local-whisper',
        detection_mode: 'interval',
        sensitivity: 'high',
        interval_seconds: 15
      })
    ).toMatchObject({
      url: 'https://example.test/watch?v=1',
      content_profile: 'slides',
      capture_audio: false,
      asr_mode: 'offline',
      asr_provider: 'local-whisper',
      detection_mode: 'interval',
      sensitivity: 'high',
      interval_seconds: 15
    });

    for (const fgArg of [
      { output_muted: true },
      { playback_rate: 1.5 },
      { auto_play: false },
      { auto_finalize_on_ended: false },
      { auto_run_offline_asr: false },
      { allow_viewport_fallback: true }
    ]) {
      expect(() =>
        validateStartVideoMcpArgs({ url: 'https://example.test/watch?v=1', ...fgArg })
      ).toThrow(/auto_capture/);
      expect(() =>
        validateStartVideoMcpArgs({
          url: 'https://example.test/watch?v=1',
          mode: 'download_url',
          ...fgArg
        })
      ).toThrow(/auto_capture/);
    }

    expect(() =>
      validateStartVideoMcpArgs({
        url: 'https://example.test/watch?v=1',
        mode: 'auto_capture',
        playback_rate: 5
      })
    ).toThrow(/0\.25–4/);
    expect(() =>
      validateStartVideoMcpArgs({
        url: 'https://example.test/watch?v=1',
        interval_seconds: 2
      })
    ).toThrow(/3–300/);
    expect(() =>
      validateStartVideoMcpArgs({
        url: 'http://127.0.0.1:47821/video',
        mode: 'auto_capture'
      })
    ).toThrow(/公开 http\(s\)/);
  });

  it('accepts full foreground auto_capture options and validates control_video_distill strictly', () => {
    expect(
      validateStartVideoMcpArgs({
        url: 'https://www.douyin.com/video/1234567890',
        mode: 'auto_capture',
        content_profile: 'code_demo',
        capture_audio: true,
        asr_mode: 'offline',
        asr_provider: 'macos-speech',
        detection_mode: 'hybrid',
        sensitivity: 'medium',
        interval_seconds: 10,
        output_muted: true,
        playback_rate: 2,
        auto_play: true,
        auto_finalize_on_ended: true,
        auto_run_offline_asr: true,
        allow_viewport_fallback: false
      })
    ).toMatchObject({
      mode: 'auto_capture',
      output_muted: true,
      playback_rate: 2,
      auto_play: true,
      auto_finalize_on_ended: true,
      auto_run_offline_asr: true,
      allow_viewport_fallback: false
    });

    expect(() => validateControlVideoMcpArgs({ action: 'update' })).toThrow(/至少需要提供/);
    expect(() =>
      validateControlVideoMcpArgs({ action: 'play', output_muted: true })
    ).toThrow(/不接受参数/);
    expect(() =>
      validateControlVideoMcpArgs({ action: 'stop', playback_rate: 2 })
    ).toThrow(/不接受参数/);
    expect(
      validateControlVideoMcpArgs({ action: 'stop', task_id: 'task_1', auto_run_offline_asr: true })
    ).toEqual({
      action: 'stop',
      task_id: 'task_1',
      auto_run_offline_asr: true
    });
    expect(
      validateControlVideoMcpArgs({
        action: 'update',
        output_muted: false,
        playback_rate: 1.75,
        auto_finalize_on_ended: false,
        auto_run_offline_asr: true
      })
    ).toEqual({
      action: 'update',
      output_muted: false,
      playback_rate: 1.75,
      auto_finalize_on_ended: false,
      auto_run_offline_asr: true
    });
  });
});

describe('Item 322 ForegroundDistillController orchestration and boundaries', () => {
  function createHarness(overrides: Partial<ForegroundDistillControllerDeps> = {}) {
    const events: string[] = [];
    const logs: Array<{ type: string; data?: object }> = [];
    const tasksMap = new Map<string, DistillTask>();
    const chunksMap = new Map<string, Array<{ status: string }>>();
    let active: {
      active: boolean;
      taskId: string | null;
      sourceUrl?: string;
      captureAudio?: boolean;
      captureSessionId?: string;
      asrMode?: 'realtime' | 'offline';
    } = { active: false, taskId: null };
    let currentUrl = 'https://other.example.test/';
    let muted = false;
    let rate = 1;
    let visible = true;
    let playback: PlaybackState | null = makePlayback();
    const startCalls: StartWebDistillInput[] = [];
    const flushCalls: Array<{ taskId: string; reason: string }> = [];
    const drainCalls: string[] = [];
    const stopCalls: string[] = [];
    const asrCalls: string[] = [];
    const finishCalls: string[] = [];
    const webOps: WebOpCommand[] = [];

    const service = {
      getAutoCaptureState: () => active,
      startWebDistill: vi.fn(async (input: StartWebDistillInput) => {
        events.push('startWebDistill');
        startCalls.push(input);
        const task: DistillTask = {
          id: 'fg_task_1',
          packId: 'a'.repeat(32),
          kind: 'web_distill',
          status: 'preparing',
          title: input.title ?? '课程',
          subject: '',
          course: input.course ?? '课程',
          lesson: input.lesson ?? '课程',
          sourceUrl: input.url ?? '',
          localPath: null,
          day: DAY,
          progress: 5,
          progressLabel: '采集中',
          frameCount: 0,
          segmentCount: 0,
          durationSeconds: input.durationSeconds ?? 120,
          coverageNote: '',
          asrMode: input.asrMode ?? 'offline',
          asrProvider: input.asrProvider ?? 'local-whisper',
          captureAudio: input.captureAudio !== false,
          source: 'web-auto',
          projectId: null,
          archivedAt: null,
          error: null,
          createdAt: '2026-12-31T00:00:00.000Z',
          updatedAt: '2026-12-31T00:00:00.000Z'
        };
        tasksMap.set(task.id, task);
        active = {
          active: true,
          taskId: task.id,
          sourceUrl: task.sourceUrl,
          captureAudio: task.captureAudio,
          captureSessionId: 'sess-1',
          asrMode: task.asrMode
        };
        return { ok: true, task } satisfies DistillTaskActionResult;
      }),
      stopWebDistill: vi.fn(async () => {
        const stoppedId = active.taskId;
        events.push('stopWebDistill');
        if (stoppedId) stopCalls.push(stoppedId);
        active = { active: false, taskId: null };
        if (stoppedId && tasksMap.has(stoppedId)) {
          tasksMap.set(stoppedId, { ...tasksMap.get(stoppedId)!, status: 'ready_for_agent' });
        }
        return { ok: true, stoppedTaskId: stoppedId };
      }),
      runOfflineAsr: vi.fn(async (taskId: string) => {
        events.push('runOfflineAsr');
        asrCalls.push(taskId);
        return { ok: true, task: tasksMap.get(taskId) };
      }),
      finishInterruptedPreparation: vi.fn(async (taskId: string) => {
        finishCalls.push(taskId);
        const task = tasksMap.get(taskId);
        if (!task) return { ok: false, error: 'missing' };
        const updated = { ...task, status: 'ready_for_agent' as const, interruptedAt: null };
        tasksMap.set(taskId, updated);
        return { ok: true, task: updated };
      })
    };

    const controller = new ForegroundDistillController({
      getService: () => service,
      getTaskStore: () => ({
        getTask: (id) => tasksMap.get(id) ?? null,
        listAudioChunks: (id) => chunksMap.get(id) ?? [],
        updateTask: (input) => {
          const id = String(input.id ?? '');
          const cur = tasksMap.get(id);
          if (!cur) return null;
          const next = { ...cur, ...input } as DistillTask;
          tasksMap.set(id, next);
          return next;
        }
      }),
      isCourseViewVisible: () => visible,
      ensureWorkbench: async () => {
        events.push('ensureWorkbench');
        return { ok: true };
      },
      navigateCourse: async (url) => {
        events.push('navigateCourse');
        currentUrl = url;
        return { ok: true };
      },
      getCurrentCourseUrl: () => currentUrl,
      probePlayback: async () => playback,
      getPlaybackSnapshot: () => playback,
      runWebOp: async (cmd) => {
        webOps.push(cmd);
        events.push(`webOp:${cmd.op}`);
        if (cmd.op === 'set-rate') {
          rate = cmd.rate;
          if (playback) playback = { ...playback, playbackRate: cmd.rate };
        }
        if (cmd.op === 'ensure-playing' && playback) playback = { ...playback, paused: false, ended: false };
        if (cmd.op === 'ensure-paused' && playback) playback = { ...playback, paused: true };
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
      requestAudioFlush: async (taskId, reason) => {
        events.push('flush');
        flushCalls.push({ taskId, reason });
        return { ok: true };
      },
      waitForDrain: async (taskId) => {
        events.push('drain');
        drainCalls.push(taskId);
        return { drained: true, timedOut: false, pendingChunks: 0 };
      },
      log: (type, data) => logs.push({ type, data }),
      sleep: async () => undefined,
      workbenchVisibleTimeoutMs: 50,
      videoReadyTimeoutMs: 50,
      pollIntervalMs: 10,
      ...overrides
    });

    return {
      controller,
      service,
      events,
      logs,
      tasksMap,
      chunksMap,
      startCalls,
      flushCalls,
      drainCalls,
      stopCalls,
      asrCalls,
      finishCalls,
      webOps,
      setActive: (next: typeof active) => {
        active = next;
      },
      setVisible: (next: boolean) => {
        visible = next;
      },
      setPlayback: (next: PlaybackState | null) => {
        playback = next;
      }
    };
  }

  it('blocks with WORKBENCH_SWITCH_BLOCKED when Vault/Practice flush prevents leaving', async () => {
    const h = createHarness({
      ensureWorkbench: async () => ({
        ok: false,
        reason: 'vault_flush_blocked',
        error: '笔记保存冲突，已留在笔记库'
      })
    });
    await expect(
      h.controller.start({ url: 'https://course.example.test/lesson?episode=1' })
    ).rejects.toMatchObject<Partial<ForegroundDistillError>>({
      status: 409,
      code: 'WORKBENCH_SWITCH_BLOCKED'
    });
    expect(h.startCalls).toHaveLength(0);
  });

  it('returns TASK_BUSY when another different lesson is actively recording', async () => {
    const h = createHarness();
    h.setActive({
      active: true,
      taskId: 'existing_other',
      sourceUrl: 'https://course.example.test/lesson?episode=1'
    });
    await expect(
      h.controller.start({ url: 'https://course.example.test/lesson?episode=2' })
    ).rejects.toMatchObject<Partial<ForegroundDistillError>>({
      status: 409,
      code: 'TASK_BUSY'
    });
    expect(h.startCalls).toHaveLength(0);
  });

  it('applies output_muted -> playback_rate -> ensure-playing BEFORE startWebDistill and redacts log URLs', async () => {
    const h = createHarness();
    const secretUrl = 'https://course.example.test/lesson?episode=2&token=supersecret#access_token=abc';
    h.setPlayback(
      makePlayback({
        media: {
          ...makePlayback().media!,
          pageUrl: 'https://course.example.test/lesson?episode=2'
        }
      })
    );
    const res = await h.controller.start({
      url: secretUrl,
      outputMuted: true,
      playbackRate: 1.5,
      autoPlay: true,
      asrMode: 'offline',
      autoFinalizeOnEnded: true,
      autoRunOfflineAsr: true
    });
    expect(res.ok).toBe(true);
    expect(h.events.indexOf('mute:true')).toBeGreaterThan(-1);
    expect(h.events.indexOf('mute:true')).toBeLessThan(h.events.indexOf('webOp:set-rate'));
    expect(h.events.indexOf('webOp:set-rate')).toBeLessThan(h.events.indexOf('webOp:ensure-playing'));
    expect(h.events.indexOf('webOp:ensure-playing')).toBeLessThan(h.events.indexOf('startWebDistill'));
    expect(h.webOps.some((op) => op.op === 'toggle-play')).toBe(false);
    const logBlob = JSON.stringify(h.logs);
    expect(logBlob).not.toContain('supersecret');
    expect(logBlob).not.toContain('access_token=abc');
  });

  it('returns VIDEO_NOT_READY without viewport fallback when video times out', async () => {
    const h = createHarness();
    h.setPlayback({ ...makePlayback(), found: false, readyState: 0 });
    await expect(
      h.controller.start({
        url: 'https://course.example.test/login-wall',
        allowViewportFallback: false
      })
    ).rejects.toMatchObject<Partial<ForegroundDistillError>>({
      status: 422,
      code: 'VIDEO_NOT_READY',
      message: expect.stringContaining('未检测到可播放视频')
    });
    expect(h.startCalls).toHaveLength(0);
  });

  it('auto-finalizes once on ended rising edge, flushes tail audio, and triggers offline ASR', async () => {
    const h = createHarness();
    await h.controller.start({
      url: 'https://course.example.test/lesson?episode=1',
      asrMode: 'offline',
      autoFinalizeOnEnded: true,
      autoRunOfflineAsr: true
    });
    h.chunksMap.set('fg_task_1', [{ status: 'pending' }, { status: 'pending' }]);

    // Still playing -> no finalize
    h.controller.observePlayback(makePlayback({ currentTime: 80, paused: false, ended: false }));
    expect(h.stopCalls).toHaveLength(0);

    // Rising edge false -> true -> flush + drain + stop + runOfflineAsr
    h.controller.observePlayback(makePlayback({ currentTime: 120, paused: true, ended: true }));
    // Duplicate ended events + concurrent stop must NOT double-stop or double-ASR
    h.controller.observePlayback(makePlayback({ currentTime: 120, paused: true, ended: true }));
    await waitFor(() => h.asrCalls.length === 1);
    expect(h.flushCalls).toEqual([{ taskId: 'fg_task_1', reason: 'stop' }]);
    expect(h.drainCalls).toEqual(['fg_task_1']);
    expect(h.stopCalls).toEqual(['fg_task_1']);
    expect(h.asrCalls).toEqual(['fg_task_1']);
    expect(h.events.indexOf('flush')).toBeLessThan(h.events.indexOf('drain'));
    expect(h.events.indexOf('drain')).toBeLessThan(h.events.indexOf('stopWebDistill'));
    expect(h.events.indexOf('stopWebDistill')).toBeLessThan(h.events.indexOf('runOfflineAsr'));
  });

  it('records task error instead of crashing if auto offline ASR rejects', async () => {
    const h = createHarness();
    h.service.runOfflineAsr.mockRejectedValueOnce(new Error('whisper failed'));
    await h.controller.start({
      url: 'https://course.example.test/lesson?episode=1',
      asrMode: 'offline',
      autoFinalizeOnEnded: true,
      autoRunOfflineAsr: true
    });
    h.chunksMap.set('fg_task_1', [{ status: 'pending' }]);
    h.controller.observePlayback(makePlayback({ currentTime: 120, paused: true, ended: true }));
    await waitFor(() => h.tasksMap.get('fg_task_1')?.status === 'failed');
    expect(h.tasksMap.get('fg_task_1')?.error).toContain('whisper failed');
  });

  it('handles control update/play/pause/stop/finish_preparation and task_id mismatch protection', async () => {
    const h = createHarness();
    await h.controller.start({
      url: 'https://course.example.test/lesson?episode=1',
      outputMuted: false,
      playbackRate: 1,
      asrMode: 'offline',
      autoRunOfflineAsr: false
    });
    await expect(
      h.controller.control({ action: 'pause', taskId: 'wrong_task' })
    ).rejects.toMatchObject<Partial<ForegroundDistillError>>({
      status: 409,
      code: 'TASK_MISMATCH'
    });

    const updated = await h.controller.control({
      action: 'update',
      taskId: 'fg_task_1',
      outputMuted: true,
      playbackRate: 2,
      autoFinalizeOnEnded: false
    });
    expect(updated.foreground_control).toMatchObject({
      active: true,
      output_muted: true,
      playback_rate: 2,
      auto_finalize_on_ended: false
    });

    await h.controller.control({ action: 'pause', taskId: 'fg_task_1' });
    await h.controller.control({ action: 'play', taskId: 'fg_task_1' });
    expect(h.webOps.some((op) => op.op === 'ensure-paused')).toBe(true);
    expect(h.webOps.some((op) => op.op === 'ensure-playing')).toBe(true);

    h.chunksMap.set('fg_task_1', [{ status: 'pending' }]);
    const stopped = await h.controller.control({
      action: 'stop',
      taskId: 'fg_task_1',
      autoRunOfflineAsr: true
    });
    expect(stopped).toMatchObject({
      ok: true,
      action: 'stop',
      stopped: true,
      offline_asr_triggered: true
    });
    await waitFor(() => h.asrCalls.length === 1);

    // Interrupted 301 task finish_preparation
    h.tasksMap.set('interrupted_301', {
      ...h.tasksMap.get('fg_task_1')!,
      id: 'interrupted_301',
      status: 'preparing',
      interruptedAt: '2026-12-31T00:00:00.000Z'
    });
    const finished = await h.controller.control({
      action: 'finish_preparation',
      taskId: 'interrupted_301'
    });
    expect(finished.ok).toBe(true);
    expect(h.finishCalls).toEqual(['interrupted_301']);
  });
});

describe('Item 322 receiver + stdio MCP integration (56/58 tools)', () => {
  let root = '';
  let tasks: TaskStore | null = null;
  let desk: StudyDeskHomeService | null = null;
  let notesVault: NotesVault | null = null;
  let receiver: ReceiverHandle | null = null;
  let ytDlpCalls = 0;
  let asrProbeCalls = 0;
  let startDownloadCalls: StartWebDistillInput[] = [];
  let fgActive = false;
  let fgTaskId: string | null = null;
  let fgTaskSeq = 0;
  let fgOutputMuted = false;
  let fgPlaybackRate = 1;
  let fgLastStartOpts: Record<string, unknown> | null = null;
  let fgDownloadRejectedOnce = false;
  let ytDlpReady = false;

  beforeEach(async () => {
    root = makeTmp('sd-mcp-fg-e2e-');
    const vaultRoot = path.join(root, 'vault');
    fs.mkdirSync(vaultRoot, { recursive: true });
    notesVault = new NotesVault(vaultRoot);
    notesVault.init();
    const dbPath = path.join(root, 'studydesk.db');
    desk = new StudyDeskHomeService({
      dbPath,
      vaultRoot,
      backfillOnInit: false,
      fetcher: (async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch
    });
    desk.init();
    tasks = new TaskStore(dbPath);
    tasks.init();
    ytDlpCalls = 0;
    asrProbeCalls = 0;
    startDownloadCalls = [];
    fgActive = false;
    fgTaskId = null;
    fgTaskSeq = 0;
    fgOutputMuted = false;
    fgPlaybackRate = 1;
    fgLastStartOpts = null;
    fgDownloadRejectedOnce = false;
    ytDlpReady = false;

    const ctx: VideoMcpContext = {
      appVersion: '0.7.10',
      platform: process.platform,
      probes: {
        ytDlp: () => {
          ytDlpCalls += 1;
          return { state: ytDlpReady ? 'ready' : 'missing' };
        },
        ffmpeg: () => ({ state: 'ready' }),
        ffprobe: () => ({ state: 'ready' }),
        asr: () => {
          asrProbeCalls += 1;
          return {
            state: 'configured',
            provider: 'local-whisper',
            effective_provider: 'local-whisper',
            mode: 'offline'
          };
        }
      },
      plugins: {
        videoDistill: { version: '0.4.0', state: 'active' },
        transcriber: { version: '0.4.0', state: 'active' }
      },
      taskStore: tasks as unknown as VideoMcpContext['taskStore'],
      service: {
        startWebDistill: async (input) => {
          startDownloadCalls.push(input);
          if (fgDownloadRejectedOnce) {
            return { ok: false, error: 'HTTP 412 需要登录' };
          }
          const task = tasks!.createTask({
            id: `dl_${startDownloadCalls.length}`,
            kind: 'web_distill',
            status: 'queued',
            title: input.title ?? 'dl',
            sourceUrl: input.url ?? '',
            day: DAY,
            source: 'download_url',
            captureAudio: input.captureAudio,
            asrMode: input.asrMode,
            asrProvider: input.asrProvider
          });
          return { ok: true, task };
        },
        runOfflineAsr: async (id) => ({ ok: true, task: tasks!.getTask(id) ?? undefined }),
        cancelTask: (id) => ({ ok: true, task: tasks!.getTask(id) ?? undefined }),
        isRunningTask: () => false
      },
      foreground: {
        start: async (options) => {
          fgLastStartOpts = { ...options };
          fgOutputMuted = Boolean(options.outputMuted);
          fgPlaybackRate = options.playbackRate ?? 1;
          const task = tasks!.createTask({
            id: `fg_live_${++fgTaskSeq}`,
            packId: fgTaskSeq.toString(16).padStart(32, 'b'),
            kind: 'web_distill',
            status: 'preparing',
            title: options.title ?? 'fg',
            sourceUrl: options.url,
            day: DAY,
            source: 'web-auto',
            captureAudio: options.captureAudio,
            asrMode: options.asrMode,
            asrProvider: options.asrProvider
          });
          fgActive = true;
          fgTaskId = task.id;
          return {
            ok: true,
            reused: false,
            task,
            foreground_control: {
              active: true,
              output_muted: fgOutputMuted,
              playback_rate: fgPlaybackRate,
              paused: options.autoPlay === false,
              ended: false,
              auto_finalize_on_ended: options.autoFinalizeOnEnded !== false,
              auto_run_offline_asr: options.autoRunOfflineAsr !== false
            }
          };
        },
        control: async (input) => {
          if (input.outputMuted !== undefined) fgOutputMuted = input.outputMuted;
          if (input.playbackRate !== undefined) fgPlaybackRate = input.playbackRate;
          if (input.action === 'stop' || input.action === 'finish_preparation') {
            fgActive = false;
            tasks!.updateTask({ id: fgTaskId!, status: 'ready_for_agent' });
            return {
              ok: true,
              action: input.action,
              task_id: fgTaskId!,
              stopped: true,
              offline_asr_triggered: input.autoRunOfflineAsr === true,
              task: tasks!.getTask(fgTaskId!)
            };
          }
          return {
            ok: true,
            action: input.action,
            task_id: fgTaskId!,
            foreground_control: {
              active: fgActive,
              output_muted: fgOutputMuted,
              playback_rate: fgPlaybackRate,
              paused: input.action === 'pause',
              ended: false,
              auto_finalize_on_ended: input.autoFinalizeOnEnded ?? true,
              auto_run_offline_asr: input.autoRunOfflineAsr ?? true
            }
          };
        },
        getSnapshot: (taskId) =>
          fgActive && fgTaskId === taskId
            ? {
                active: true,
                output_muted: fgOutputMuted,
                playback_rate: fgPlaybackRate,
                paused: false,
                ended: false,
                auto_finalize_on_ended: true,
                auto_run_offline_asr: true
              }
            : null
      },
      desk: createVideoMcpDeskAdapter(desk),
      notesVault,
      notes: { readNote: (input) => notesVault!.readNote(input) },
      settings: () => ({
        distill: {
          contentProfile: 'slides',
          defaultDetectionMode: 'scene',
          defaultSensitivity: 'medium',
          defaultIntervalSeconds: 10,
          captureAudio: true
        },
        asr: { mode: 'offline', provider: 'local-whisper' }
      }),
      resolveCapabilities: () => [...CAPABILITY_NAMES]
    };

    receiver = await createReceiver({
      token: TOKEN,
      port: 0,
      onCapture: () => ({ cardId: 'x', anchor: '0' }),
      notes: { readNote: (input) => notesVault!.readNote(input) } as never,
      desk: createVideoMcpDeskAdapter(desk),
      videoMcp: ctx
    });
  });

  afterEach(async () => {
    await receiver?.close();
    receiver = null;
    tasks?.close();
    tasks = null;
    desk?.close();
    desk = null;
  });

  it('protects /api/tasks/control-video with auth and origin checks', async () => {
    expect(isOwnedVideoMcpRoute('/api/tasks/control-video')).toBe(true);
    expect(isVideoMcpRoutePath('/api/tasks/control-video')).toBe(true);

    const noAuth = await fetch(`${receiver!.url}/api/tasks/control-video`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'pause' })
    });
    expect(noAuth.status).toBe(401);

    const badOrigin = await fetch(`${receiver!.url}/api/tasks/control-video`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-studydesk-token': TOKEN,
        origin: 'https://evil.example'
      },
      body: JSON.stringify({ action: 'pause' })
    });
    expect(badOrigin.status).toBe(403);
  });

  it('runs full auto_capture start (no yt-dlp, no ASR when muted capture off), desk URL preservation, control, and DOWNLOAD_REJECTED guidance', async () => {
    const tools = createNoteTools({
      apiUrl: receiver!.url,
      token: TOKEN,
      frameFeedbackEnabled: false
    });
    expect(tools.tools).toHaveLength(56);
    expect(VIDEO_DISTILL_TOOL_NAMES).toContain('control_video_distill');

    // Add a desk item whose raw URL has both ?episode= and #/learn/
    const added = await desk!.upsertItems({
      items: [
        {
          kind: 'web_video',
          title: '需登录网课',
          sourceUrl: 'https://course.example.test/player?episode=2#/learn/3'
        }
      ]
    });
    const deskItemId = added.results[0]?.id as string;

    // 1. auto_capture with capture_audio=false skips BOTH yt-dlp and ASR preflight
    const startedRes = (await handleRequest(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'start_video_distill',
          arguments: {
            desk_item_id: deskItemId,
            mode: 'auto_capture',
            content_profile: 'code_demo',
            capture_audio: false,
            detection_mode: 'interval',
            interval_seconds: 12,
            output_muted: true,
            playback_rate: 1.5
          }
        }
      },
      tools
    )) as { result: { isError?: boolean; structuredContent: Record<string, unknown> } };
    expect(startedRes.result.isError).toBeUndefined();
    expect(startedRes.result.structuredContent).toMatchObject({
      ok: true,
      outcome: 'started',
      desk_item_id: deskItemId,
      foreground_control: {
        active: true,
        output_muted: true,
        playback_rate: 1.5
      }
    });
    expect(ytDlpCalls).toBe(0);
    expect(asrProbeCalls).toBe(0);
    expect(fgLastStartOpts).toMatchObject({
      url: 'https://course.example.test/player?episode=2#/learn/3',
      contentProfile: 'code_demo',
      contentUseAdvanced: true,
      detectionMode: 'interval',
      intervalSeconds: 12,
      captureAudio: false,
      outputMuted: true,
      playbackRate: 1.5
    });

    // 2. get_task returns foreground_control snapshot while active
    const taskRes = (await handleRequest(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'get_task', arguments: { task_id: 'fg_live_1' } }
      },
      tools
    )) as { result: { structuredContent: { task: Record<string, unknown> } } };
    expect(taskRes.result.structuredContent.task.foreground_control).toMatchObject({
      active: true,
      output_muted: true,
      playback_rate: 1.5
    });

    // 3. control_video_distill update & stop
    const updRes = (await handleRequest(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'control_video_distill',
          arguments: { action: 'update', task_id: 'fg_live_1', playback_rate: 2, output_muted: false }
        }
      },
      tools
    )) as { result: { structuredContent: Record<string, unknown> } };
    expect(updRes.result.structuredContent).toMatchObject({
      ok: true,
      action: 'update',
      foreground_control: { output_muted: false, playback_rate: 2 }
    });

    const stopRes = (await handleRequest(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'control_video_distill',
          arguments: { action: 'stop', task_id: 'fg_live_1', auto_run_offline_asr: true }
        }
      },
      tools
    )) as { result: { structuredContent: Record<string, unknown> } };
    expect(stopRes.result.structuredContent).toMatchObject({
      ok: true,
      action: 'stop',
      stopped: true,
      offline_asr_triggered: true
    });

    // 4. DOWNLOAD_REJECTED next_action guidance (both get_task projection and immediate error)
    tasks!.createTask({
      id: 'dl_rejected_1',
      kind: 'web_distill',
      status: 'failed',
      title: '抖音受限',
      sourceUrl: 'https://www.douyin.com/video/777777',
      day: DAY,
      source: 'download_url',
      error: 'HTTP 412 需要登录'
    });
    const rejTask = (await handleRequest(
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'get_task', arguments: { task_id: 'dl_rejected_1' } }
      },
      tools
    )) as {
      result: { structuredContent: { task: { error: { code: string; next_action?: string } } } };
    };
    expect(rejTask.result.structuredContent.task.error.code).toBe('DOWNLOAD_REJECTED');
    expect(rejTask.result.structuredContent.task.error.next_action).toContain(
      'mode="auto_capture", output_muted=true'
    );

    // 5. Switching from that empty failed download_url task to auto_capture starts foreground capture seamlessly
    const fallbackStart = (await handleRequest(
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'start_video_distill',
          arguments: {
            url: 'https://www.douyin.com/video/777777',
            mode: 'auto_capture',
            capture_audio: false,
            output_muted: true
          }
        }
      },
      tools
    )) as { result: { isError?: boolean; structuredContent: Record<string, unknown> } };
    expect(fallbackStart.result.isError).toBeUndefined();
    expect(fallbackStart.result.structuredContent.outcome).toBe('started');

    // 6. Direct receiver rejects foreground-only keys in download_url mode
    const badDownload = await fetch(`${receiver!.url}/api/tasks/start-video`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-studydesk-token': TOKEN
      },
      body: JSON.stringify({
        url: 'https://example.test/watch?v=bad',
        output_muted: true
      })
    });
    expect(badDownload.status).toBe(400);
    expect(await badDownload.json()).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });

    // 7. Immediate DOWNLOAD_REJECTED from download_url returns next_action guiding auto_capture
    ytDlpReady = true;
    fgDownloadRejectedOnce = true;
    const immediateReject = (await handleRequest(
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'start_video_distill',
          arguments: { url: 'https://www.douyin.com/video/888888' }
        }
      },
      tools
    )) as { result: { isError?: boolean; structuredContent: Record<string, unknown> } };
    expect(immediateReject.result.isError).toBe(true);
    expect(immediateReject.result.structuredContent).toMatchObject({
      ok: false,
      code: 'DOWNLOAD_REJECTED',
      next_action: expect.stringContaining('mode="auto_capture", output_muted=true')
    });

    // 8. audio_only rejects explicit capture_audio=false, and defaults to captureAudio=true when omitted
    fgActive = false;
    fgTaskId = null;
    asrProbeCalls = 0;
    const audioOnlyConflict = (await handleRequest(
      {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'start_video_distill',
          arguments: {
            url: 'https://course.example.test/audio-only-lesson',
            mode: 'auto_capture',
            content_profile: 'audio_only',
            capture_audio: false
          }
        }
      },
      tools
    )) as { result: { isError?: boolean; structuredContent: Record<string, unknown> } };
    expect(audioOnlyConflict.result.isError).toBe(true);
    expect(audioOnlyConflict.result.structuredContent).toMatchObject({
      code: 'INVALID_ARGUMENT',
      status: 422
    });

    const audioOnlyStart = (await handleRequest(
      {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: {
          name: 'start_video_distill',
          arguments: {
            url: 'https://course.example.test/audio-only-lesson',
            mode: 'auto_capture',
            content_profile: 'audio_only'
          }
        }
      },
      tools
    )) as { result: { isError?: boolean; structuredContent: Record<string, unknown> } };
    expect(
      audioOnlyStart.result.isError,
      JSON.stringify(audioOnlyStart.result.structuredContent)
    ).toBeUndefined();
    expect(asrProbeCalls).toBe(1);
    expect(fgLastStartOpts?.captureAudio).toBe(true);
  });

  it('passes node scripts/mcp.mjs --demo --check with 56 core tools and exposes 58 with frameFeedbackEnabled', () => {
    const demoRoot = makeTmp('sd-fg-demo-check-');
    const result = spawnSync(process.execPath, [MCP_SCRIPT, '--demo', '--check'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 55_000,
      env: {
        ...process.env,
        STUDYDESK_USER_DATA: path.join(demoRoot, 'userdata'),
        STUDYDESK_DEMO_DIR: path.join(demoRoot, 'demo'),
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost'
      }
    });
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    expect(result.status, output.slice(-2000)).toBe(0);
    expect(output).toContain('MCP 工具：56 个（全部带 annotations）');
    expect(output).toContain('control_video_distill');

    const enabledTools = createNoteTools({
      apiUrl: receiver!.url,
      token: TOKEN,
      frameFeedbackEnabled: true
    });
    expect(enabledTools.tools).toHaveLength(58);
  }, 60_000);
});
