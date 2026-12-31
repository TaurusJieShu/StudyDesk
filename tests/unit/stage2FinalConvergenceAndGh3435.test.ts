import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import * as jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it, vi } from 'vitest';

const commandMockState = vi.hoisted(() => ({
  handler: null as
    | ((
        cmd: string,
        args: string[],
        options?: unknown
      ) => Promise<{ stdout: string; stderr: string }>)
    | null
}));

vi.mock('../../src/plugins/video-distill/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/plugins/video-distill/commands')>();
  return {
    ...actual,
    runCommand: (cmd: string, args: string[], options?: unknown) => {
      if (commandMockState.handler) {
        return commandMockState.handler(cmd, args, options);
      }
      return actual.runCommand(cmd, args, options as Parameters<typeof actual.runCommand>[2]);
    }
  };
});

import type {
  CapturedCourseFrame,
  PluginKernelContext,
  TranscriberLike
} from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore, taskAudioChunkStoreOf } from '../../src/core/taskStore';
import { StudyDeskHomeService } from '../../src/entities/desk/service';
import { createNotesApi } from '../../src/entities/notes/notesApi';
import {
  ExportAssetBudgetError,
  prepareMarkdownExport
} from '../../src/entities/notes/noteExportAssets';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { StudyStore } from '../../src/entities/store/studyStore';
import {
  ForegroundDistillController,
  ForegroundDistillError
} from '../../src/main/foregroundDistillController';
import { createReceiver } from '../../src/main/receiver';
import { createStudyPlayerController } from '../../src/main/studyPlayerController';
import { OpenAiApiTranscriber } from '../../src/main/transcriber';
import {
  handleVideoMcpRoute,
  type VideoMcpContext
} from '../../src/main/videoMcpRoutes';
import {
  transcribeWavChunked,
  writeAsrChunkWavMetaAtomic
} from '../../src/plugins/video-distill/localSplit';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import type { PlaybackState } from '../../src/shared/ipc';
import type { DistillTask } from '../../src/shared/tasks';
import type { WebAutoCaptureState } from '../../src/shared/webOps';

const tempDirs: string[] = [];
const activeServers: http.Server[] = [];

function makeTempDir(prefix = 'studydesk-final-gh3435-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePng(width = 64, height = 48, rgb: [number, number, number] = [40, 110, 180]): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      png.data[idx] = (rgb[0] + x * 2) & 255;
      png.data[idx + 1] = (rgb[1] + y * 3) & 255;
      png.data[idx + 2] = rgb[2];
      png.data[idx + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

function makeJpeg(width = 64, height = 48, rgb: [number, number, number] = [60, 130, 170]): Buffer {
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = rgb[0];
    data[i * 4 + 1] = rgb[1];
    data[i * 4 + 2] = rgb[2];
    data[i * 4 + 3] = 255;
  }
  return Buffer.from(jpeg.encode({ data, width, height }, 80).data);
}

function makeWavBuffer(seconds: number, sampleRate = 16_000): Buffer {
  const samples = Math.max(1, Math.floor(seconds * sampleRate));
  const dataBytes = samples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples; i += 1) {
    buf.writeInt16LE(Math.round(Math.sin((i / sampleRate) * Math.PI * 2 * 440) * 6000), 44 + i * 2);
  }
  return buf;
}

function createEnv(options?: {
  transcribe?: TranscriberLike['transcribe'];
  resolveLocalFallbackProvider?: () => 'local-whisper' | 'macos-speech' | null;
}) {
  const rootDir = makeTempDir();
  const userDataDir = path.join(rootDir, 'userdata');
  const storeRoot = path.join(userDataDir, 'store');
  const vaultRoot = path.join(rootDir, 'vault');
  fs.mkdirSync(storeRoot, { recursive: true });
  fs.mkdirSync(path.join(vaultRoot, 'notes'), { recursive: true });

  const dbPath = path.join(storeRoot, 'studydesk.sqlite');
  const store = new StudyStore(storeRoot, { dbPath });
  store.init();
  const tasks = new TaskStore(dbPath);
  tasks.init();
  const events = new EventBus();
  const routes = new PluginRouteRegistry();
  const logs: Array<{ type: string; data?: object }> = [];
  const transcriber: TranscriberLike & {
    transcribe: NonNullable<TranscriberLike['transcribe']>;
  } = {
    name: 'mock-asr',
    detail: 'mock-asr',
    transcribe:
      options?.transcribe ??
      (async () => ({
        ok: true,
        segments: [{ time: 0.5, to: 1.5, text: '测试转写句子' }],
        engine: 'openai-api',
        detail: 'openai-api · whisper-1'
      }))
  };
  const ctx: PluginKernelContext = {
    appVersion: '0.7.10',
    userDataDir,
    vaultRoot,
    store,
    tasks,
    events,
    routes,
    transcriber: {
      name: transcriber.name,
      detail: transcriber.detail,
      transcribe: (wavPath, context) =>
        (transcriber.transcribe as (p: string, c?: unknown) => Promise<never>)(wavPath, context),
      transcribeAudioFile: async () => {
        throw new Error('unused');
      },
      ffmpegAvailable: () => true
    },
    getDay: () => '2026-12-31',
    log: (type, data) => logs.push({ type, data })
  };

  let controller!: ForegroundDistillController;
  const service = new VideoDistillServiceImpl({
    finalChunkGraceMs: 20,
    ...(options?.resolveLocalFallbackProvider
      ? { resolveLocalFallbackProvider: options.resolveLocalFallbackProvider }
      : {}),
    onPreSampleBoundary: (event) => controller?.handlePreSampleBoundary(event),
    continueForegroundPreSample: async ({ taskId, task, strategy }) => {
      try {
        const res = await controller.continuePreSample({ taskId, task, strategy });
        return { ok: true, task: res.task };
      } catch (error) {
        if (error instanceof ForegroundDistillError) {
          return { ok: false, code: error.code, error: error.message };
        }
        throw error;
      }
    }
  });
  service.setContext(ctx);
  const vault = new NotesVault(vaultRoot);
  vault.init();
  const desk = new StudyDeskHomeService({
    dbPath,
    vaultRoot: () => vaultRoot,
    backfillOnInit: false
  });
  desk.init();

  return {
    rootDir,
    userDataDir,
    storeRoot,
    vaultRoot,
    dbPath,
    store,
    tasks,
    events,
    logs,
    ctx,
    service,
    vault,
    desk,
    setController: (c: ForegroundDistillController) => {
      controller = c;
    },
    cleanup: async () => {
      await service.dispose();
      desk.close();
      tasks.close();
      store.close();
    }
  };
}

function makePlayback(overrides: Partial<PlaybackState> = {}): PlaybackState {
  const url = overrides.media?.pageUrl ?? 'https://www.douyin.com/video/111';
  const mediaKey = overrides.mediaKey ?? overrides.media?.mediaKey ?? 'douyin:111';
  return {
    found: true,
    currentTime: 0,
    duration: 600,
    paused: false,
    ended: false,
    error: null,
    playbackRate: 1,
    seeking: false,
    readyState: 4,
    mediaKey,
    videoId: mediaKey.split(':')[1] ?? mediaKey,
    mediaTitle: '测试课程视频',
    media: {
      mediaKey,
      videoId: mediaKey.split(':')[1] ?? mediaKey,
      src: 'https://cdn.example.test/video-a.mp4',
      title: '测试课程视频',
      durationSeconds: 600,
      pageUrl: url,
      stable: true,
      titleVerified: true,
      identityConflict: false,
      ...(overrides.media ?? {})
    },
    ...overrides
  };
}

afterEach(() => {
  commandMockState.handler = null;
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    srv.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Stage 2 Final Convergence (Astra 5 P1 + 2 P2) + GitHub Issues #34 & #35', () => {
  it('P1-1: resets quarantine epoch per session and requires exact epoch match for foreground audio packets', async () => {
    const env = createEnv();
    try {
      const url1 = 'https://www.douyin.com/video/101';
      const start1 = await env.service.startWebDistill(
        { mode: 'auto_capture', url: url1, mediaKey: 'douyin:101', captureAudio: true },
        async (): Promise<CapturedCourseFrame> => ({
          png: makePng(64, 48, [10, 80, 160]),
          anchorSeconds: 5,
          durationSeconds: 300,
          url: url1,
          title: 'Session 1',
          mediaKey: 'douyin:101',
          paused: false,
          ended: false,
          captureSource: 'video-canvas'
        })
      );
      expect(start1.ok).toBe(true);
      const t1 = start1.task!.id;
      const s1 = env.service.getAutoCaptureState().captureSessionId!;
      expect(env.service.getAutoCaptureState().audioQuarantineEpoch).toBe(0);

      // Session 1 experiences one quarantine conflict (0 -> 1), recovers, then stops.
      env.service.bindActiveSessionMedia({
        mediaKey: 'douyin:101',
        identityConflict: true,
        titleVerified: false
      });
      expect(env.service.getAutoCaptureState().audioQuarantineEpoch).toBe(1);
      env.service.bindActiveSessionMedia({
        mediaKey: 'douyin:101',
        identityConflict: false,
        titleVerified: true
      });
      await env.service.stopWebDistill({ expectedTaskId: t1, expectedCaptureSessionId: s1 });

      // Session 2 starts fresh from server epoch 0.
      const url2 = 'https://www.douyin.com/video/202';
      const start2 = await env.service.startWebDistill(
        { mode: 'auto_capture', url: url2, mediaKey: 'douyin:202', captureAudio: true },
        async (): Promise<CapturedCourseFrame> => ({
          png: makePng(64, 48, [120, 40, 80]),
          anchorSeconds: 2,
          durationSeconds: 300,
          url: url2,
          title: 'Session 2',
          mediaKey: 'douyin:202',
          paused: false,
          ended: false,
          captureSource: 'video-canvas'
        })
      );
      expect(start2.ok).toBe(true);
      const t2 = start2.task!.id;
      const s2 = env.service.getAutoCaptureState().captureSessionId!;
      expect(env.service.getAutoCaptureState().audioQuarantineEpoch).toBe(0);

      // Stale epoch 1 leaked from session 1 is rejected immediately (exact match required!).
      const leakedEpoch = await env.service.ingestAudioChunk({
        taskId: t2,
        captureSessionId: s2,
        wav: new Uint8Array(makeWavBuffer(2)),
        durationSeconds: 2,
        videoStartSeconds: 2,
        videoEndSeconds: 4,
        playbackRate: 1,
        sampleRate: 16_000,
        chunkSeq: 1,
        courseUrl: url2,
        mediaKey: 'douyin:202',
        quarantineEpoch: 1,
        splitReason: 'interval',
        final: false
      });
      expect(leakedEpoch.ok).toBe(false);

      // Session 2 enters quarantine (0 -> 1) and recovers at 1.
      env.service.bindActiveSessionMedia({
        mediaKey: 'douyin:202',
        identityConflict: true,
        titleVerified: false
      });
      expect(env.service.getAutoCaptureState().audioQuarantineEpoch).toBe(1);
      env.service.bindActiveSessionMedia({
        mediaKey: 'douyin:202',
        identityConflict: false,
        titleVerified: true
      });

      // Late pre-conflict packet (epoch 0), drifted future packet (epoch 2), and missing epoch are ALL rejected.
      for (const badEpoch of [0, 2, undefined] as const) {
        const rejected = await env.service.ingestAudioChunk({
          taskId: t2,
          captureSessionId: s2,
          wav: new Uint8Array(makeWavBuffer(2)),
          durationSeconds: 2,
          videoStartSeconds: 6,
          videoEndSeconds: 8,
          playbackRate: 1,
          sampleRate: 16_000,
          chunkSeq: badEpoch === undefined ? 4 : badEpoch + 2,
          courseUrl: url2,
          mediaKey: 'douyin:202',
          ...(badEpoch !== undefined ? { quarantineEpoch: badEpoch } : {}),
          splitReason: 'interval',
          final: false
        });
        expect(rejected.ok).toBe(false);
      }

      // Exact matching epoch 1 packet succeeds.
      const accepted = await env.service.ingestAudioChunk({
        taskId: t2,
        captureSessionId: s2,
        wav: new Uint8Array(makeWavBuffer(2)),
        durationSeconds: 2,
        videoStartSeconds: 8,
        videoEndSeconds: 10,
        playbackRate: 1,
        sampleRate: 16_000,
        chunkSeq: 5,
        courseUrl: url2,
        mediaKey: 'douyin:202',
        quarantineEpoch: 1,
        splitReason: 'interval',
        final: false
      });
      expect(accepted.ok).toBe(true);

      // Verify useCourseAudio.ts resets quarantine state per session and isolates local cuts.
      const hookSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/renderer/src/features/audio/useCourseAudio.ts'),
        'utf8'
      );
      expect(hookSrc).toContain('quarantineSessionKeyRef');
      expect(hookSrc).toContain('localQuarantineCutRef');
      expect(hookSrc).toContain('chunkQuarantineCut !== localQuarantineCutRef.current');
    } finally {
      await env.cleanup();
    }
  });

  it('P1-2: foreground pre-sample and continue_capture require verified seek-to-0s before starting playback', async () => {
    const env = createEnv();
    try {
      const url = 'https://www.douyin.com/video/303';
      let currentTime = 90;
      let shouldFailSeek = true;
      const ops: string[] = [];

      const controller = new ForegroundDistillController({
        getService: () => env.service,
        getTaskStore: () => env.tasks,
        isCourseViewVisible: () => true,
        ensureWorkbench: async () => ({ ok: true }),
        navigateCourse: async () => ({ ok: true }),
        getCurrentCourseUrl: () => url,
        probePlayback: async () => makePlayback({ currentTime, mediaKey: 'douyin:303', media: { mediaKey: 'douyin:303', pageUrl: url, title: '回零测试课', stable: true, titleVerified: true, identityConflict: false } }),
        getPlaybackSnapshot: () => makePlayback({ currentTime, mediaKey: 'douyin:303', media: { mediaKey: 'douyin:303', pageUrl: url, title: '回零测试课', stable: true, titleVerified: true, identityConflict: false } }),
        runWebOp: async (cmd) => {
          ops.push(cmd.op);
          return { ok: true };
        },
        seekToStart: async () => {
          ops.push('seek-to-start');
          if (shouldFailSeek) return { ok: false, error: '播放器不支持定位' };
          currentTime = 0;
          return { ok: true, actualTime: 0 };
        },
        setOutputMuted: () => true,
        getOutputMuted: () => true,
        captureCourseFrame: async (): Promise<CapturedCourseFrame> => ({
          png: makePng(64, 48, [30, 90, 150]),
          anchorSeconds: currentTime,
          durationSeconds: 600,
          url,
          title: '回零测试课',
          mediaKey: 'douyin:303',
          paused: false,
          ended: false,
          captureSource: 'video-canvas'
        }),
        requestAudioFlush: async () => ({ ok: true }),
        waitForDrain: async () => ({ drained: true, timedOut: false, pendingChunks: 0 }),
        pollIntervalMs: 10
      });
      env.setController(controller);

      // 1) Pre-sample at 90s fails cleanly when seekToStart fails (no ensure-playing, no session).
      await expect(controller.start({ url, preSample: true })).rejects.toMatchObject({
        code: 'SEEK_TO_START_FAILED'
      });
      expect(ops).toContain('seek-to-start');
      expect(ops).not.toContain('ensure-playing');
      expect(env.service.getAutoCaptureState().active).toBe(false);

      // 2) Pre-sample succeeds once seekToStart resets currentTime to 0s.
      ops.length = 0;
      shouldFailSeek = false;
      const started = await controller.start({ url, preSample: true, captureAudio: false });
      expect(started.ok).toBe(true);
      expect(ops.indexOf('seek-to-start')).toBeGreaterThanOrEqual(0);
      expect(ops.indexOf('ensure-playing')).toBeGreaterThan(ops.indexOf('seek-to-start'));
      const taskId = started.task.id;

      // Transition pre-sample task into awaiting_strategy and test continue_capture seek failure.
      await env.service.finalizePreSampleSession({
        expectedTaskId: taskId,
        stopReason: 'pre_sample_target',
        capturedSeconds: 20
      });
      expect(env.tasks.getTask(taskId)?.preview?.phase).toBe('awaiting_strategy');

      ops.length = 0;
      currentTime = 45;
      shouldFailSeek = true;
      const contRes = await env.service.continuePreSample(taskId, { detectionMode: 'scene' });
      expect(contRes.ok).toBe(false);
      expect(contRes.code).toBe('SEEK_TO_START_FAILED');
      expect(ops).not.toContain('ensure-playing');
      expect(env.tasks.getTask(taskId)?.preview?.phase).toBe('awaiting_strategy');
    } finally {
      await env.cleanup();
    }
  });

  it('P1-3: continue_capture locks original task/media, rejects same-URL switch to B and active task U, and never stays stuck in continuing', async () => {
    const env = createEnv();
    try {
      const url = 'https://www.douyin.com/jingxuan';
      let currentMediaKey = 'douyin:AAA';
      const ops: string[] = [];

      const taskT = env.tasks.createTask({
        kind: 'web_distill',
        status: 'preparing',
        title: 'Task T',
        subject: 'Math',
        course: 'Course',
        lesson: 'Lesson T',
        sourceUrl: url,
        localPath: null,
        day: '2026-12-31',
        source: 'web-auto',
        mediaKey: 'douyin:AAA',
        preview: {
          phase: 'awaiting_strategy',
          targetSeconds: 20,
          sourceMode: 'auto_capture',
          frameCount: 2,
          transcriptReady: false,
          updatedAt: new Date().toISOString()
        }
      });

      const controller = new ForegroundDistillController({
        getService: () => env.service,
        getTaskStore: () => env.tasks,
        isCourseViewVisible: () => true,
        ensureWorkbench: async () => ({ ok: true }),
        navigateCourse: async () => ({ ok: true }),
        getCurrentCourseUrl: () => url,
        probePlayback: async () =>
          makePlayback({
            currentTime: 0,
            mediaKey: currentMediaKey,
            media: {
              mediaKey: currentMediaKey,
              videoId: currentMediaKey.split(':')[1]!,
              src: `https://cdn.example.test/${currentMediaKey}.mp4`,
              title: `Title ${currentMediaKey}`,
              pageUrl: url,
              stable: true,
              titleVerified: true,
              identityConflict: false
            }
          }),
        getPlaybackSnapshot: () => makePlayback({ mediaKey: currentMediaKey, media: { mediaKey: currentMediaKey, pageUrl: url, stable: true, titleVerified: true, identityConflict: false } }),
        runWebOp: async (cmd) => {
          ops.push(cmd.op);
          return { ok: true };
        },
        seekToStart: async () => {
          ops.push('seek-to-start');
          return { ok: true, actualTime: 0 };
        },
        setOutputMuted: () => true,
        getOutputMuted: () => true,
        captureCourseFrame: async (): Promise<CapturedCourseFrame> => ({
          png: makePng(64, 48, [10, 50, 90]),
          anchorSeconds: 0,
          durationSeconds: 300,
          url,
          title: 'Frame',
          mediaKey: currentMediaKey,
          captureSource: 'video-canvas'
        }),
        requestAudioFlush: async () => ({ ok: true }),
        waitForDrain: async () => ({ drained: true, timedOut: false, pendingChunks: 0 }),
        pollIntervalMs: 10
      });
      env.setController(controller);

      // 1) Same URL switched to media B -> refused BEFORE seek/play/update; T stays awaiting_strategy.
      currentMediaKey = 'douyin:BBB';
      const mismatchRes = await env.service.continuePreSample(taskT.id, { detectionMode: 'scene' });
      expect(mismatchRes.ok).toBe(false);
      expect(mismatchRes.code).toBe('NAVIGATION_CHANGED');
      expect(ops).toEqual([]);
      expect(env.tasks.getTask(taskT.id)?.preview?.phase).toBe('awaiting_strategy');
      expect(env.tasks.getTask(taskT.id)?.mediaKey).toBe('douyin:AAA');

      // 2) Active task U on same URL -> refused with TASK_BUSY, U is never reused, T stays awaiting_strategy.
      currentMediaKey = 'douyin:AAA';
      const startedU = await env.service.startWebDistill(
        { mode: 'auto_capture', url, mediaKey: 'douyin:AAA', captureAudio: false },
        async () => ({
          png: makePng(64, 48, [20, 60, 100]),
          anchorSeconds: 1,
          durationSeconds: 300,
          url,
          title: 'Task U',
          mediaKey: 'douyin:AAA',
          captureSource: 'video-canvas'
        })
      );
      expect(startedU.ok).toBe(true);
      const taskUId = startedU.task!.id;
      expect(taskUId).not.toBe(taskT.id);

      const busyRes = await env.service.continuePreSample(taskT.id, { detectionMode: 'scene' });
      expect(busyRes.ok).toBe(false);
      expect(busyRes.code).toBe('TASK_BUSY');
      expect(env.tasks.getTask(taskT.id)?.preview?.phase).toBe('awaiting_strategy');

      // 3) Route guard also rejects a lying service returning task U's id for continue_capture(T).
      const mockCtx = {
        appVersion: '0.7.10',
        platform: process.platform,
        taskStore: env.tasks,
        service: {
          continuePreSample: async () => ({
            ok: true,
            task: env.tasks.getTask(taskUId)!
          })
        }
      } as unknown as VideoMcpContext;
      const routeRes = await handleVideoMcpRoute(
        mockCtx,
        'POST',
        '/api/tasks/control-video',
        Buffer.from(
          JSON.stringify({
            action: 'continue_capture',
            task_id: taskT.id,
            strategy: { detection_mode: 'scene' }
          })
        )
      );
      expect(routeRes?.status).toBe(409);
      expect(routeRes?.body.code).toBe('TASK_BUSY');
    } finally {
      await env.cleanup();
    }
  });

  it('P1-4: appendSupplementalFrame rejects manual_notes PDF tasks and unprovable local_video tasks (entry + SQLite tx)', async () => {
    const env = createEnv();
    try {
      const jpg = makeJpeg();
      const manualTask = env.tasks.createTask({
        kind: 'manual_notes',
        status: 'ready_for_agent',
        title: 'PDF 讲义速记',
        subject: 'Math',
        course: 'Algebra',
        lesson: 'Ch1',
        sourceUrl: 'file:///tmp/demo-notes.pdf',
        localPath: '/tmp/demo-notes.pdf',
        day: '2026-12-31',
        frameCount: 1
      });
      const localTask = env.tasks.createTask({
        kind: 'local_video',
        status: 'ready_for_agent',
        title: '本地课程录像',
        subject: 'Math',
        course: 'Algebra',
        lesson: 'Ch2',
        sourceUrl: 'file:///tmp/demo-video.mp4',
        localPath: '/tmp/demo-video.mp4',
        day: '2026-12-31',
        frameCount: 1
      });
      const webTask = env.tasks.createTask({
        kind: 'web_distill',
        status: 'ready_for_agent',
        title: '网页课程',
        subject: 'Math',
        course: 'Algebra',
        lesson: 'Ch3',
        sourceUrl: 'https://www.douyin.com/video/555',
        localPath: null,
        day: '2026-12-31',
        mediaKey: 'douyin:555',
        frameCount: 1
      });

      const manualRes = await env.service.appendSupplementalFrame({
        taskId: manualTask.id,
        jpeg: jpg,
        anchorSeconds: 10,
        mediaIdentity: { pageUrl: 'https://www.douyin.com/video/555', mediaKey: 'douyin:555' }
      });
      expect(manualRes.ok).toBe(false);
      expect(manualRes.code).toBe('INVALID_TASK_KIND');
      expect(env.tasks.getTask(manualTask.id)?.frameCount).toBe(1);

      const manualTx = env.tasks.insertSupplementalCardAndIncrementTask({
        taskId: manualTask.id,
        card: {
          id: 'tx-manual-card',
          day: '2026-12-31',
          created: new Date().toISOString(),
          course: 'Algebra',
          courseUrl: 'file:///tmp/demo-notes.pdf',
          anchor: '00:10',
          anchorSeconds: 10,
          image: 'assets/2026-12-31/tx-manual-card.jpg',
          width: 64,
          height: 48,
          note: 'bad',
          durationSeconds: null
        }
      });
      expect(manualTx.ok).toBe(false);
      if (!manualTx.ok) expect(manualTx.code).toBe('INVALID_TASK_KIND');

      const localRes = await env.service.appendSupplementalFrame({
        taskId: localTask.id,
        jpeg: jpg,
        anchorSeconds: 10,
        mediaIdentity: { pageUrl: 'https://www.douyin.com/video/555', mediaKey: 'douyin:555' }
      });
      expect(localRes.ok).toBe(false);
      expect(localRes.code).toBe('MEDIA_MISMATCH');

      const localTx = env.tasks.insertSupplementalCardAndIncrementTask({
        taskId: localTask.id,
        card: {
          id: 'tx-local-card',
          day: '2026-12-31',
          created: new Date().toISOString(),
          course: 'Algebra',
          courseUrl: 'file:///tmp/demo-video.mp4',
          anchor: '00:10',
          anchorSeconds: 10,
          image: 'assets/2026-12-31/tx-local-card.jpg',
          width: 64,
          height: 48,
          note: 'bad',
          durationSeconds: 120
        }
      });
      expect(localTx.ok).toBe(false);
      if (!localTx.ok) expect(localTx.code).toBe('MEDIA_MISMATCH');

      const okRes = await env.service.appendSupplementalFrame({
        taskId: webTask.id,
        jpeg: jpg,
        anchorSeconds: 10,
        mediaIdentity: { pageUrl: 'https://www.douyin.com/video/555', mediaKey: 'douyin:555' }
      });
      expect(okRes.ok).toBe(true);
      expect(env.tasks.getTask(webTask.id)?.frameCount).toBe(2);
    } finally {
      await env.cleanup();
    }
  });

  it('P1-5: capture_frame and appendSupplementalFrame block identityConflict and keep player capture side-effect-free', async () => {
    const env = createEnv();
    try {
      const jpg = makeJpeg();
      const webTask = env.tasks.createTask({
        kind: 'web_distill',
        status: 'ready_for_agent',
        title: '冲突测试课',
        subject: 'CS',
        course: 'OS',
        lesson: 'L1',
        sourceUrl: 'https://www.douyin.com/video/777',
        localPath: null,
        day: '2026-12-31',
        mediaKey: 'douyin:777',
        frameCount: 0
      });

      const directConflict = await env.service.appendSupplementalFrame({
        taskId: webTask.id,
        jpeg: jpg,
        anchorSeconds: 5,
        mediaIdentity: {
          pageUrl: 'https://www.douyin.com/video/777',
          mediaKey: 'douyin:777',
          identityConflict: true
        }
      });
      expect(directConflict.ok).toBe(false);
      expect(directConflict.code).toBe('MEDIA_MISMATCH');

      let appendCalled = 0;
      const controller = createStudyPlayerController({
        openUrl: async () => undefined,
        execOp: async () => ({ ok: true }),
        readPlayback: async () => ({
          available: true,
          fresh: true,
          pageUrl: 'https://www.douyin.com/video/777',
          currentTime: 5,
          duration: 60,
          paused: true,
          mediaIdentity: { mediaKey: 'douyin:777', identityConflict: false }
        }),
        captureVideoFrame: async () => ({
          ok: true,
          buffer: makePng(64, 48),
          mimeType: 'image/png',
          currentTime: 5,
          duration: 60,
          paused: true,
          sourceKind: 'video-canvas',
          pageUrl: 'https://www.douyin.com/video/777',
          mediaIdentity: {
            mediaKey: 'douyin:777',
            pageUrl: 'https://www.douyin.com/video/777',
            identityConflict: true
          }
        }),
        appendSupplementalFrame: async () => {
          appendCalled += 1;
          return { card_id: 'should-not-write', task_id: webTask.id };
        }
      });

      const pureRes = await controller.control({ action: 'capture_frame' });
      expect(pureRes.status).toBe(409);
      expect(pureRes.body.code).toBe('MEDIA_MISMATCH');

      const appendRes = await controller.control({
        action: 'capture_frame',
        append_to_task_id: webTask.id
      });
      expect(appendRes.status).toBe(409);
      expect(appendRes.body.code).toBe('MEDIA_MISMATCH');
      expect(appendCalled).toBe(0);

      // Verify main.ts passes skipDistillObserve: true and propagates identityConflict.
      const mainSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/main/main.ts'), 'utf8');
      expect(mainSrc).toContain('skipDistillObserve: true');
      expect(mainSrc).toContain('if (frame.identityConflict === true)');
    } finally {
      await env.cleanup();
    }
  });

  it('P2-1 & P2-2: enforces cumulative raw read byte budget and nullable stale-aware player probes', () => {
    const tinyPng = makePng(12, 12, [90, 140, 180]);
    const padded = Buffer.concat([tinyPng, Buffer.alloc(Math.max(0, 1024 - tinyPng.length))]);
    const md = Array.from({ length: 20 }, (_, i) => `![dup${i}](assets/d-${i}.png)`).join('\n');
    let reads = 0;
    expect(() =>
      prepareMarkdownExport({
        source: md,
        noteRelPath: 'notes/test.md',
        outputFileStem: 'test',
        maxTotalBytes: 1024,
        maxAssetCount: 1,
        resolveVaultImage: () => {
          reads += 1;
          return { bytes: Buffer.from(padded) };
        }
      })
    ).toThrow(ExportAssetBudgetError);
    expect(reads).toBe(2);

    const mainSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/main/main.ts'), 'utf8');
    expect(mainSrc).toMatch(/readPlayback: async \(\) => \{[\s\S]*?probePlaybackNow\(900\)/);
    expect(mainSrc).toMatch(/readPlayerStatus: async \(\) => \{[\s\S]*?probePlaybackNow\(900\)/);
    expect(mainSrc).toContain('fresh: false');
    expect(mainSrc).toContain('stale: !live');
  });

  it('Issue #34: classifies HTTP 5xx/4xx, deeply bisects 57s chunks on HTTP 500, falls back one-way to local-whisper, aggregates coverage_note across 8 retries, and writes .wav.meta.json atomically', async () => {
    // 1) OpenAiApiTranscriber returns errorKind 'http-5xx' on 500 and 'http-4xx' on 400.
    let statusToReturn = 500;
    const server = http.createServer((_req, res) => {
      res.writeHead(statusToReturn, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `err-${statusToReturn}` } }));
    });
    activeServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const wavDir = makeTempDir('studydesk-gh34-');
    const wav57 = path.join(wavDir, 'clip-57s.wav');
    fs.writeFileSync(wav57, makeWavBuffer(57));

    const openAi = new OpenAiApiTranscriber(() => ({
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'test-key',
      model: 'whisper-1',
      language: 'zh',
      requestTimeoutSeconds: 10
    }));
    statusToReturn = 500;
    const r500 = await openAi.transcribe(wav57);
    expect(r500.ok).toBe(false);
    if (!r500.ok) expect(r500.errorKind).toBe('http-5xx');
    statusToReturn = 400;
    const r400 = await openAi.transcribe(wav57);
    expect(r400.ok).toBe(false);
    if (!r400.ok) expect(r400.errorKind).toBe('http-4xx');

    // Mock ffmpeg slicing so recursive bisection writes real valid WAVs for each sub-range.
    commandMockState.handler = async (_cmd, args) => {
      const outPath = args[args.length - 1]!;
      const ssIdx = args.indexOf('-ss');
      const toIdx = args.indexOf('-to');
      const tIdx = args.indexOf('-t');
      const s = ssIdx >= 0 ? Number(args[ssIdx + 1]) : 0;
      const dur =
        toIdx >= 0
          ? Math.max(1, Number(args[toIdx + 1]) - s)
          : tIdx >= 0
            ? Math.max(1, Number(args[tIdx + 1]))
            : 14.25;
      fs.writeFileSync(outPath, makeWavBuffer(dur));
      return { stdout: '', stderr: '' };
    };

    // 2) HTTP 500 on 60s chunk auto-bisects 60 -> 30 -> 15 (both halves >= 15s, depth <= 2) and succeeds;
    //    57s stops at 28.5s (never produces 14.25s < 15s).
    const wav60 = path.join(wavDir, 'clip-60s.wav');
    fs.writeFileSync(wav60, makeWavBuffer(60));
    const callDurs: number[] = [];
    const envBisect = createEnv({
      transcribe: async (audioPath) => {
        const buf = fs.readFileSync(audioPath);
        const dur = (buf.length - 44) / (16_000 * 2);
        callDurs.push(Number(dur.toFixed(2)));
        if (dur > 18) {
          return {
            ok: false,
            error: 'ASR API 返回 HTTP 500',
            engine: 'openai-api',
            errorKind: 'http-5xx',
            timedOut: false
          };
        }
        return {
          ok: true,
          segments: [{ time: 0.5, to: 1.5, text: `ok-${Math.round(dur)}s` }],
          engine: 'openai-api',
          detail: 'openai-api · whisper-1'
        };
      }
    });
    try {
      const outcome = await transcribeWavChunked(envBisect.ctx, wav60, {
        course: 'Test',
        provider: 'openai-api',
        maxChunkSeconds: 60
      });
      expect(outcome.failedChunks).toBe(0);
      expect(outcome.segments.length).toBe(4);
      expect(callDurs.some((d) => d >= 59)).toBe(true);
      expect(callDurs.some((d) => Math.abs(d - 30) <= 0.1)).toBe(true);
      expect(callDurs.some((d) => Math.abs(d - 15) <= 0.1)).toBe(true);
      expect(callDurs.every((d) => d >= 15 - 0.01)).toBe(true);
      expect(outcome.partCheckpoints?.filter((p) => p.status === 'ok')).toHaveLength(4);
    } finally {
      await envBisect.cleanup();
    }

    const callDurs57: number[] = [];
    const envBisect57 = createEnv({
      transcribe: async (audioPath) => {
        const buf = fs.readFileSync(audioPath);
        const dur = (buf.length - 44) / (16_000 * 2);
        callDurs57.push(Number(dur.toFixed(2)));
        return {
          ok: false,
          error: 'ASR API 返回 HTTP 500',
          engine: 'openai-api',
          errorKind: 'http-5xx',
          timedOut: false
        };
      }
    });
    try {
      const outcome57 = await transcribeWavChunked(envBisect57.ctx, wav57, {
        course: 'Test',
        provider: 'openai-api',
        maxChunkSeconds: 60
      });
      expect(outcome57.failedChunks).toBe(1);
      expect(callDurs57.some((d) => Math.abs(d - 28.5) <= 0.1)).toBe(true);
      expect(callDurs57.every((d) => d >= 15 - 0.01)).toBe(true);
    } finally {
      await envBisect57.cleanup();
    }

    // 3) Deterministic remote HTTP 500 after bisection falls back ONE-WAY to local-whisper, never local -> remote!
    const providersCalled: string[] = [];
    const envFallback = createEnv({
      resolveLocalFallbackProvider: () => 'local-whisper',
      transcribe: async (_audioPath, context) => {
        const p = (context as { provider?: string } | undefined)?.provider ?? 'unknown';
        providersCalled.push(p);
        if (p === 'openai-api') {
          return {
            ok: false,
            error: 'ASR API 返回 HTTP 500',
            engine: 'openai-api',
            errorKind: 'http-5xx',
            timedOut: false
          };
        }
        return {
          ok: true,
          segments: [{ time: 0.5, to: 1.5, text: '本地兜底转写' }],
          engine: 'whisper-cli',
          detail: 'local-whisper · small'
        };
      }
    });
    try {
      const wav16 = path.join(wavDir, 'clip-16s.wav');
      fs.writeFileSync(wav16, makeWavBuffer(16));
      const fbOutcome = await transcribeWavChunked(envFallback.ctx, wav16, {
        course: 'Test',
        provider: 'openai-api',
        resolveLocalFallbackProvider: () => 'local-whisper'
      });
      expect(fbOutcome.failedChunks).toBe(0);
      expect(fbOutcome.fallbackChunks).toBe(1);
      expect(fbOutcome.fallbackEngines).toEqual(['local-whisper']);
      expect(fbOutcome.segments[0]?.fallback_engine).toBe('local-whisper');
      expect(providersCalled).toEqual(['openai-api', 'local-whisper']);

      // Never fall back from local-whisper to openai-api!
      const reverseCalls: string[] = [];
      const envNoReverse = createEnv({
        transcribe: async (_audioPath, context) => {
          reverseCalls.push((context as { provider?: string } | undefined)?.provider ?? 'unknown');
          return {
            ok: false,
            error: 'local whisper failed',
            engine: 'whisper-cli',
            errorKind: 'timeout',
            timedOut: true
          };
        }
      });
      try {
        const revOutcome = await transcribeWavChunked(envNoReverse.ctx, wav16, {
          course: 'Test',
          provider: 'local-whisper',
          localFallbackProviders: ['openai-api']
        });
        expect(revOutcome.failedChunks).toBe(1);
        expect(reverseCalls).toEqual(['local-whisper']);
      } finally {
        await envNoReverse.cleanup();
      }
    } finally {
      await envFallback.cleanup();
    }

    // 4) 8 retries of runOfflineAsr aggregate coverage_note without unbounded growth + write .wav.meta.json atomically.
    let retryIdx = 0;
    const envRetry = createEnv({
      transcribe: async () => {
        retryIdx += 1;
        if (retryIdx <= 5) {
          return {
            ok: false,
            error: 'OpenAI 兼容 ASR 请求超时（15s）',
            engine: 'openai-api',
            errorKind: 'timeout',
            timedOut: true
          };
        }
        return {
          ok: false,
          error: 'ASR API 返回 HTTP 500：upstream boom',
          engine: 'openai-api',
          errorKind: 'http-5xx',
          timedOut: false
        };
      }
    });
    try {
      const task = envRetry.tasks.createTask({
        kind: 'local_video',
        status: 'failed',
        title: '聚合测试',
        subject: 'CS',
        course: 'Net',
        lesson: 'L1',
        sourceUrl: 'file:///tmp/demo.mp4',
        localPath: null,
        day: '2026-12-31',
        asrMode: 'offline',
        asrProvider: 'openai-api',
        coverageNote: '已录制 120s'
      });
      const audioRel = envRetry.store.writeAudio('2026-12-31', `${task.id}-asr-000`, makeWavBuffer(12), 'wav');
      const wroteMeta = writeAsrChunkWavMetaAtomic(envRetry.store.resolveAsset(audioRel), {
        taskId: task.id,
        cardId: 'card-agg',
        rawDurationSeconds: 12,
        videoStartSeconds: 0,
        videoEndSeconds: 12,
        asrProvider: 'openai-api'
      });
      expect(wroteMeta).toBe(true);
      const parsedMeta = JSON.parse(
        fs.readFileSync(`${envRetry.store.resolveAsset(audioRel)}.meta.json`, 'utf8')
      ) as { videoStartSeconds: number; videoEndSeconds: number };
      expect(parsedMeta.videoStartSeconds).toBe(0);
      expect(parsedMeta.videoEndSeconds).toBe(12);

      envRetry.store.saveCard({
        id: 'card-agg',
        day: '2026-12-31',
        created: new Date().toISOString(),
        source: 'local',
        track: 'distill',
        course: 'Net',
        courseUrl: 'file:///tmp/demo.mp4',
        anchorSeconds: 0,
        image: 'assets/2026-12-31/card-agg.png',
        png: makePng(32, 24),
        audio: audioRel,
        captions: [],
        transcript: [],
        note: 'frame',
        width: 32,
        height: 24,
        taskId: task.id
      });
      const chunkStore = taskAudioChunkStoreOf(envRetry.tasks)!;
      const recordedChunk = chunkStore.recordAudioChunk({
        taskId: task.id,
        cardId: 'card-agg',
        chunkIndex: 0,
        chunkSeq: 0,
        audioRelPath: audioRel,
        startSec: 0,
        endSec: 12,
        playbackRate: 1,
        asrProvider: 'openai-api',
        status: 'failed',
        segments: [],
        error: 'init fail',
        source: 'local-video-split'
      });

      for (let i = 0; i < 8; i += 1) {
        await envRetry.service.runOfflineAsr(task.id);
      }
      const note = envRetry.tasks.getTask(task.id)?.coverageNote ?? '';
      expect(note.length).toBeLessThanOrEqual(600);
      expect((note.match(/离线 ASR 失败/g) ?? []).length).toBe(1);
      expect(note).toContain(`${recordedChunk.id} ×8（5×timeout / 3×http500）`);
    } finally {
      await envRetry.cleanup();
    }
  });

  it('Issue #35: supports allow_partial_asr rescue for 31/32 failed tasks, clears desk video_failed, and strictly rejects empty or awaiting_strategy tasks', async () => {
    const env = createEnv();
    try {
      const packId = 'a'.repeat(32);
      const task = env.tasks.createTask({
        kind: 'local_video',
        status: 'failed',
        packId,
        title: '部分失败课',
        subject: 'Physics',
        course: 'Mechanics',
        lesson: '01 Newton',
        sourceUrl: 'file:///tmp/newton.mp4',
        localPath: '/tmp/newton.mp4',
        day: '2026-12-31',
        frameCount: 12,
        segmentCount: 310,
        audioChunkCount: 32,
        failedAudioChunks: 1,
        pendingAudioChunks: 0,
        coverageNote: '已录制 600s；离线 ASR 部分完成：31/32',
        error: 'chunk 31 timed out'
      });
      const chunkStore = taskAudioChunkStoreOf(env.tasks)!;
      for (let i = 0; i < 32; i += 1) {
        chunkStore.recordAudioChunk({
          taskId: task.id,
          cardId: '',
          chunkIndex: i,
          chunkSeq: i,
          audioRelPath: `audio/2026-12-31/c-${i}.wav`,
          startSec: i * 10,
          endSec: (i + 1) * 10,
          playbackRate: 1,
          asrProvider: 'openai-api',
          status: i === 31 ? 'failed' : 'ok',
          segments: i === 31 ? [] : [{ time: i * 10, text: `seg-${i}` }],
          error: i === 31 ? 'timeout' : null,
          source: 'local-video-split'
        });
      }

      // Bind a StudyDesk item to this task -> initially video_failed!
      const sampleVideoAbs = path.join(env.rootDir, 'newton.mp4');
      fs.writeFileSync(sampleVideoAbs, 'fake-newton-video');
      const pickToken = env.desk.issueLocalPickToken('test-sender', [sampleVideoAbs]);
      expect(pickToken).toBeTruthy();
      const added = await env.desk.addBatch(
        { entries: [{ kind: 'local_video', title: '部分失败课', localPickToken: pickToken! }] },
        'test-sender'
      );
      expect(added.ok).toBe(true);
      const listedBefore0 = env.desk.listItems({ hidden: null, kind: 'local_video' });
      expect(listedBefore0.ok).toBe(true);
      const deskItemId = listedBefore0.items[0]!.id;
      const bindDb = new DatabaseSync(env.dbPath);
      try {
        bindDb
          .prepare('UPDATE study_desk_items SET task_id = ?, pack_id = ? WHERE id = ?')
          .run(task.id, packId, deskItemId);
      } finally {
        bindDb.close();
      }
      const beforeDesk = env.desk.getSnapshot().items.find((it) => it.taskId === task.id);
      expect(beforeDesk?.status).toBe('video_failed');

      const notesApi = createNotesApi({
        store: env.store,
        vaultRoot: env.vaultRoot,
        defaultDay: () => '2026-12-31',
        exportRoot: path.join(env.rootDir, 'exports'),
        apiBase: () => 'http://127.0.0.1:0',
        getTask: (id) => env.tasks.getTask(id),
        getTaskAudioChunks: (id) => env.tasks.listAudioChunks(id),
        onDistillNotePublished: (publishedTask, relPath) => {
          env.tasks.recordPublishedDistillNote({
            taskId: publishedTask.id,
            noteRelPath: relPath,
            packId: publishedTask.packId ?? null
          });
        }
      });

      const receiver = await createReceiver({
        token: 'tok-test',
        port: 0,
        host: '127.0.0.1',
        onCapture: () => ({ error: 'unused' }),
        notes: notesApi,
        notesVault: env.vault,
        tasks: env.tasks
      });
      const postJson = async (method: string, urlPath: string, body: unknown) => {
        const res = await fetch(`${receiver.url}${urlPath}`, {
          method,
          headers: {
            authorization: 'Bearer tok-test',
            'content-type': 'application/json'
          },
          body: JSON.stringify(body)
        });
        return { status: res.status, json: (await res.json()) as Record<string, unknown> };
      };

      try {
        // 1) write_note WITHOUT allow_partial_asr -> 422 with actionable hint.
        const wDenied = await postJson('POST', '/api/notes/write', {
          subject: 'Physics',
          course: 'Mechanics',
          lesson: '01 Newton',
          taskId: task.id,
          packId,
          body: '# Newton\n\n注：第 32 段音频转写缺失。'
        });
        expect(wDenied.status).toBe(422);
        expect(String(wDenied.json.hint ?? '')).toContain('31/32');
        expect(String(wDenied.json.hint ?? '')).toContain('allow_partial_asr: true');

        // 2) write_note WITH allow_partial_asr: true -> 200, writes partial_asr: true.
        const wOk = await postJson('POST', '/api/notes/write', {
          subject: 'Physics',
          course: 'Mechanics',
          lesson: '01 Newton',
          taskId: task.id,
          packId,
          allow_partial_asr: true,
          body: '# Newton\n\n注：第 32 段音频转写缺失。'
        });
        expect(wOk.status).toBe(200);
        const relPath = String(wOk.json.path ?? '');
        const writtenMd = fs.readFileSync(path.join(env.vaultRoot, ...relPath.split('/')), 'utf8');
        expect(writtenMd).toContain(`distill_task_id: "${task.id}"`);
        expect(writtenMd).toContain('partial_asr: true');

        // 3) mark_task_distilled WITHOUT allow_partial_asr -> 409 with actionable hint.
        const mDenied = await postJson('PATCH', `/api/tasks/${task.id}`, {
          status: 'distilled',
          expectedPackId: packId
        });
        expect(mDenied.status).toBe(409);
        expect(String(mDenied.json.hint ?? '')).toContain('allow_partial_asr: true');

        // 4) mark_task_distilled WITH allow_partial_asr: true -> 200, distilled, desk leaves video_failed!
        const mOk = await postJson('PATCH', `/api/tasks/${task.id}`, {
          status: 'distilled',
          expectedPackId: packId,
          allow_partial_asr: true
        });
        expect(mOk.status).toBe(200);
        const closedTask = env.tasks.getTask(task.id);
        expect(closedTask?.status).toBe('distilled');
        expect(closedTask?.error).toBeNull();
        expect(closedTask?.coverageNote).toContain('allow_partial_asr: true');

        const afterDesk = env.desk.getSnapshot().items.find((it) => it.taskId === task.id);
        expect(afterDesk?.status).toBe('video_distilled');
        expect(afterDesk?.completed).toBe(true);
        expect(afterDesk?.noteRelPath).toBe(relPath);
        expect(afterDesk?.linkedTaskError).toBeNull();

        // 5) Empty material failed task and awaiting_strategy task are STRICTLY rejected even with allow_partial_asr: true.
        const emptyTask = env.tasks.createTask({
          kind: 'local_video',
          status: 'failed',
          packId: 'b'.repeat(32),
          title: '空素材失败课',
          subject: 'Physics',
          course: 'Mechanics',
          lesson: '02 Empty',
          sourceUrl: 'file:///tmp/empty.mp4',
          localPath: null,
          day: '2026-12-31',
          frameCount: 0,
          segmentCount: 0,
          audioChunkCount: 1,
          failedAudioChunks: 1,
          pendingAudioChunks: 0
        });
        const emptyWrite = await postJson('POST', '/api/notes/write', {
          subject: 'Physics',
          course: 'Mechanics',
          lesson: '02 Empty',
          taskId: emptyTask.id,
          packId: 'b'.repeat(32),
          allow_partial_asr: true,
          body: '# Empty'
        });
        expect(emptyWrite.status).toBe(422);
        const emptyMark = await postJson('PATCH', `/api/tasks/${emptyTask.id}`, {
          status: 'distilled',
          expectedPackId: 'b'.repeat(32),
          allow_partial_asr: true
        });
        expect(emptyMark.status).toBe(409);

        const waitingTask = env.tasks.createTask({
          kind: 'web_distill',
          status: 'preparing',
          packId: 'c'.repeat(32),
          title: '等待策略课',
          subject: 'Physics',
          course: 'Mechanics',
          lesson: '03 Wait',
          sourceUrl: 'https://www.douyin.com/video/999',
          localPath: null,
          day: '2026-12-31',
          frameCount: 4,
          preview: {
            phase: 'awaiting_strategy',
            targetSeconds: 20,
            sourceMode: 'auto_capture',
            frameCount: 4,
            transcriptReady: false,
            updatedAt: new Date().toISOString()
          }
        });
        const waitWrite = await postJson('POST', '/api/notes/write', {
          subject: 'Physics',
          course: 'Mechanics',
          lesson: '03 Wait',
          taskId: waitingTask.id,
          packId: 'c'.repeat(32),
          allow_partial_asr: true,
          body: '# Wait'
        });
        expect(waitWrite.status).toBe(422);
      } finally {
        await receiver.close();
      }
    } finally {
      await env.cleanup();
    }
  });
});
