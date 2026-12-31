import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnnotationStore } from '../../src/core/annotationStore';
import type { PluginKernelContext, TranscriberLike } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore, taskAudioChunkStoreOf } from '../../src/core/taskStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import {
  BackgroundWebPrepareHost,
  type BgHiddenWindowHandle,
  type BgRecorderBridge
} from '../../src/main/bgRecorder/host';
import {
  ForegroundDistillController,
  type ForegroundDistillServiceLike
} from '../../src/main/foregroundDistillController';
import { handleVideoMcpRoute, type VideoMcpContext } from '../../src/main/videoMcpRoutes';
import {
  buildCoverageNote,
  buildTimeoutSeekTimestamps,
  effectiveIntervalSeconds,
  extractFrameRefsWithMeta,
  extractSmartFrames,
  pairIndexedFrameFilesWithPts,
  planLocalFrameSampling,
  probeVideo
} from '../../src/plugins/video-distill/localSplit';
import {
  PrepareQueueScheduler,
  type BackgroundWebPrepareRunner
} from '../../src/plugins/video-distill/prepareQueue';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import { classifyBoundary } from '../../src/shared/captureBoundary';
import type { CapturedCourseFrame, DistillTask, PlaybackState } from '../../src/shared/tasks';
import type { PrepareBatchItemRecord } from '../../src/shared/types';

const DAY = '2026-12-31';
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const FIXTURE_MP4 = path.join(REPO_ROOT, 'tests', 'fixtures', 'course-fixture.mp4');
const tempDirs: string[] = [];

function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function waitTick(ms = 15): Promise<void> {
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

function makeWavBuffer(durationSeconds: number, sampleRate = 16_000): Buffer {
  const dataBytes = Math.round(durationSeconds * sampleRate * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataBytes, 40);
  const pcm = Buffer.alloc(dataBytes);
  for (let i = 0; i < dataBytes / 2; i += 1) {
    pcm.writeInt16LE(Math.round(Math.sin(i * 0.1) * 4000), i * 2);
  }
  return Buffer.concat([header, pcm]);
}

function makePatternPng(seed: number, sharp = false, subtle = false): Buffer {
  const width = 160;
  const height = 90;
  const png = new PNG({ width, height });
  const bgR = 20 + ((seed * 53) % 180);
  const bgG = 28 + ((seed * 97) % 180);
  const bgB = 36 + ((seed * 131) % 180);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      const cell = ((Math.floor(x / 8) + Math.floor(y / 6) + seed) % 2) === 0;
      const sharpLine = sharp
        ? y >= 18 && y <= 72 && x >= 20 && x <= 140 && (x % 4 === 0 || y % 5 === 0)
        : subtle
          ? y >= 28 && y <= 58 && x >= 30 && x <= 130 && (y % 6 === 0 && x % 4 < 2)
          : false;
      if (sharpLine) {
        png.data[idx] = 250;
        png.data[idx + 1] = 250;
        png.data[idx + 2] = 250;
      } else if (cell) {
        png.data[idx] = bgR;
        png.data[idx + 1] = bgG;
        png.data[idx + 2] = bgB;
      } else {
        png.data[idx] = Math.min(255, bgR + 45);
        png.data[idx + 1] = Math.min(255, bgG + 40);
        png.data[idx + 2] = Math.min(255, bgB + 35);
      }
      png.data[idx + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

function makeServiceEnv(
  name: string,
  options: {
    transcriber?: TranscriberLike;
    getDefaultMaxFrames?: () => number | undefined;
    getAsrConfigFingerprint?: (provider: 'local-whisper' | 'macos-speech' | 'openai-api') => {
      provider: 'local-whisper' | 'macos-speech' | 'openai-api';
      normalizedBase?: string;
      model?: string;
      language?: string;
    };
    onConfirmedBoundary?: (event: {
      taskId: string;
      captureSessionId: string;
      reason: string;
      isBackground: boolean;
      cutoffAnchorSeconds: number | null;
    }) => void;
    finalChunkGraceMs?: number;
    windowCloseDrainTimeoutMs?: number;
    scenePollMs?: number;
  } = {}
) {
  const root = makeTmp(`sd-lanea-${name}-`);
  const vaultRoot = makeTmp(`sd-lanea-vault-${name}-`);
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const events = new EventBus();
  const routes = new PluginRouteRegistry();
  const transcriber: TranscriberLike = options.transcriber ?? {
    name: 'unit-stub',
    detail: 'unit-stub',
    transcribe: async () => ({
      ok: true,
      segments: [],
      engine: 'unit-stub',
      detail: 'unit-stub'
    })
  };
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot,
    store,
    tasks,
    annotations,
    events,
    routes,
    transcriber,
    getDay: () => DAY,
    getReceiverUrl: () => 'http://127.0.0.1:47821',
    log: () => undefined,
    safeRun: async (_id, _label, fn) => fn()
  };
  const service = new VideoDistillServiceImpl({
    finalChunkGraceMs: options.finalChunkGraceMs ?? 0,
    windowCloseDrainTimeoutMs: options.windowCloseDrainTimeoutMs ?? 4500,
    audioStopTimeoutMs: 500,
    disposeDrainTimeoutMs: 500,
    ...(options.scenePollMs !== undefined ? { scenePollMs: options.scenePollMs } : {}),
    ...(options.getDefaultMaxFrames ? { getDefaultMaxFrames: options.getDefaultMaxFrames } : {}),
    ...(options.getAsrConfigFingerprint
      ? { getAsrConfigFingerprint: options.getAsrConfigFingerprint }
      : {}),
    ...(options.onConfirmedBoundary ? { onConfirmedBoundary: options.onConfirmedBoundary } : {})
  });
  service.setContext(ctx);
  return { root, vaultRoot, store, tasks, events, ctx, service };
}

function makePlayback(overrides: Partial<PlaybackState> = {}): PlaybackState {
  const url = 'https://www.douyin.com/video/7400000000000000001';
  return {
    found: true,
    currentTime: 10,
    duration: 100,
    paused: false,
    ended: false,
    seeking: false,
    playbackRate: 1,
    readyState: 4,
    mediaKey: 'douyin:7400000000000000001',
    videoId: '7400000000000000001',
    media: {
      platform: 'douyin',
      pageUrl: url,
      mediaKey: 'douyin:7400000000000000001',
      videoId: '7400000000000000001',
      title: '视频 A',
      author: '作者 A',
      src: 'https://cdn.example.test/a.mp4',
      isFeedEntry: false,
      elementGeneration: 1,
      durationSeconds: 100,
      ended: false,
      stable: true,
      videoToken: 'tok-a',
      singleVideoUrl: url
    },
    ...overrides
  } as PlaybackState;
}

describe('Stage 1 Astra xhigh Fix Lane A', () => {
  it('P1-01: unlimited smart_284 keeps frames across all 3 FFmpeg sliding windows without -copyts drop', async () => {
    const workDir = makeTmp('sd-lanea-p101-');
    const probed = await probeVideo(FIXTURE_MP4);
    expect(probed.durationSeconds).toBeGreaterThanOrEqual(8.5);
    const fixtureRes = await extractSmartFrames(FIXTURE_MP4, {
      probe: { ...probed, durationSeconds: 8.5 },
      workDir,
      frameMode: 'hybrid',
      intervalSeconds: 1,
      budget: 0,
      maxCandidatesPerWindow: 3,
      useAdvanced: true,
      sensitivity: 'high'
    });
    expect(fixtureRes).not.toBeNull();
    expect(fixtureRes!.pipelineKind).toBe('smart_284');
    // Previously `-copyts` gave 3 + 1 + 0 = 4 coarse frames; without `-copyts` all 3 windows yield frames.
    expect(fixtureRes!.coarseCount).toBeGreaterThanOrEqual(9);

    // Build a real 9s 3-scene MP4 (distinct colors at 0..3s, 3..6s, 6..9s) and assert every window keeps an output frame.
    const threeSceneMp4 = path.join(workDir, 'three-scenes.mp4');
    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=0x1e3a8a:s=320x180:d=3:r=25',
      '-f', 'lavfi', '-i', 'color=c=0x15803d:s=320x180:d=3:r=25',
      '-f', 'lavfi', '-i', 'color=c=0xb91c1c:s=320x180:d=3:r=25',
      '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]',
      '-map', '[v]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      threeSceneMp4
    ]);
    const sceneWorkDir = makeTmp('sd-lanea-p101-scenes-');
    const sceneProbe = await probeVideo(threeSceneMp4);
    const sceneRes = await extractSmartFrames(threeSceneMp4, {
      probe: sceneProbe,
      workDir: sceneWorkDir,
      frameMode: 'hybrid',
      intervalSeconds: 1,
      budget: 0,
      maxCandidatesPerWindow: 3,
      useAdvanced: true,
      sensitivity: 'high'
    });
    expect(sceneRes).not.toBeNull();
    expect(sceneRes!.pipelineKind).toBe('smart_284');
    const times = sceneRes!.frames.map((f) => f.t);
    expect(times.some((t) => t >= 0 && t < 2.5)).toBe(true);
    expect(times.some((t) => t >= 2.5 && t < 5.5)).toBe(true);
    expect(times.some((t) => t >= 5.5 && t <= 9.0)).toBe(true);
  }, 30_000);

  it('P1-02: quarantines identityConflict and pending src+duration jump before mutating cards/audio/meta, then resumes on recovery', async () => {
    const conflictVerdict = classifyBoundary(
      {
        mediaKey: 'douyin:7723875293237204451',
        videoId: '7723875293237204451',
        canonicalUrl: 'https://www.douyin.com/video/7723875293237204451',
        mediaSrc: 'https://cdn.example.test/a.mp4',
        durationSeconds: 100,
        lastAnchorSeconds: 40,
        maxObservedAnchor: 40,
        sawPlayingOrProgress: true
      },
      {
        found: true,
        currentTime: 1,
        durationSeconds: 100,
        paused: false,
        ended: false,
        mediaKey: 'douyin:7723875293237204451',
        videoId: '7723875293237204451',
        canonicalUrl: 'https://www.douyin.com/video/7723875293237204451',
        mediaSrc: 'https://cdn.example.test/b.mp4',
        identityConflict: true
      }
    );
    expect(conflictVerdict).toMatchObject({
      boundary: true,
      kind: 'pending',
      reason: 'identity_conflict'
    });

    const env = makeServiceEnv('p102', { scenePollMs: 60_000 });
    const frameA = makePatternPng(1);
    const frameB = makePatternPng(20, true);
    const frameA2 = makePatternPng(45, true);
    const frames: CapturedCourseFrame[] = [
      {
        png: frameA,
        anchorSeconds: 40,
        durationSeconds: 100,
        title: '视频 A',
        url: 'https://www.douyin.com/video/7723875293237204451',
        mediaKey: 'douyin:7723875293237204451',
        videoId: '7723875293237204451',
        mediaSrc: 'https://cdn.example.test/a.mp4',
        mediaTitle: '视频 A',
        paused: false,
        ended: false,
        captureSource: 'video-canvas'
      },
      {
        png: frameB,
        anchorSeconds: 1,
        durationSeconds: 100,
        title: '视频 B',
        url: 'https://www.douyin.com/video/7723875293237204451',
        mediaKey: 'douyin:7723875293237204451',
        videoId: '7723875293237204451',
        mediaSrc: 'https://cdn.example.test/b.mp4',
        mediaTitle: '视频 B 误标题',
        identityConflict: true,
        paused: false,
        ended: false,
        captureSource: 'video-canvas'
      } as CapturedCourseFrame,
      {
        png: frameB,
        anchorSeconds: 2,
        durationSeconds: 220,
        title: '视频 B 跳转',
        url: 'https://www.douyin.com/video/7723875293237204451',
        mediaKey: 'douyin:7723875293237204451',
        videoId: '7723875293237204451',
        mediaSrc: 'https://cdn.example.test/other.mp4',
        paused: false,
        ended: false,
        captureSource: 'video-canvas'
      },
      {
        png: frameA2,
        anchorSeconds: 45,
        durationSeconds: 100,
        title: '视频 A',
        url: 'https://www.douyin.com/video/7723875293237204451',
        mediaKey: 'douyin:7723875293237204451',
        videoId: '7723875293237204451',
        mediaSrc: 'https://cdn.example.test/a.mp4',
        mediaTitle: '视频 A',
        identityConflict: false,
        paused: false,
        ended: false,
        captureSource: 'video-canvas'
      } as CapturedCourseFrame
    ];
    let idx = 0;
    const captureFn = async () => frames[Math.min(idx++, frames.length - 1)]!;
    const started = await env.service.startWebDistill(
      {
        mode: 'auto_capture',
        url: 'https://www.douyin.com/video/7723875293237204451',
        mediaKey: 'douyin:7723875293237204451',
        videoId: '7723875293237204451',
        title: '视频 A',
        detectionMode: 'scene',
        captureAudio: true,
        asrMode: 'offline'
      },
      captureFn
    );
    expect(started.ok).toBe(true);
    const taskId = started.task!.id;
    const sid = env.service.getAutoCaptureState().captureSessionId!;
    const session = (env.service as unknown as { session: { timer: NodeJS.Timeout } }).session;
    clearTimeout(session.timer);
    await waitFor(() => env.store.listAllWithMeta().filter((c) => c.taskId === taskId).length === 1);

    const runTick = () =>
      (env.service as unknown as { captureTick: (s: unknown, ms: number) => Promise<void> }).captureTick(
        (env.service as unknown as { session: unknown }).session,
        1500
      );

    // Frame 2: identityConflict=true -> zero card/audio growth, title unchanged.
    await runTick();
    expect(env.store.listAllWithMeta().filter((c) => c.taskId === taskId).length).toBe(1);
    const conflictAudio = await env.service.ingestAudioChunk({
      taskId,
      captureSessionId: sid,
      wav: new Uint8Array(makeWavBuffer(2)),
      durationSeconds: 2,
      videoStartSeconds: 40,
      videoEndSeconds: 42,
      playbackRate: 1,
      sampleRate: 16_000,
      chunkSeq: 1,
      courseUrl: 'https://www.douyin.com/video/7723875293237204451',
      mediaKey: 'douyin:7723875293237204451',
      splitReason: 'interval',
      final: false
    });
    expect(conflictAudio.ok).toBe(false);
    expect(taskAudioChunkStoreOf(env.tasks)?.listAudioChunks(taskId).length ?? 0).toBe(0);
    expect(env.tasks.getTask(taskId)?.title).toBe('视频 A');

    // Frame 3: src + duration jump (pending) -> still quarantined.
    await runTick();
    expect(env.store.listAllWithMeta().filter((c) => c.taskId === taskId).length).toBe(1);
    expect(taskAudioChunkStoreOf(env.tasks)?.listAudioChunks(taskId).length ?? 0).toBe(0);

    // Frame 4: recovers to original identity A -> cards and audio resume.
    await runTick();
    expect(env.store.listAllWithMeta().filter((c) => c.taskId === taskId).length).toBe(2);
    const recoveredAudio = await env.service.ingestAudioChunk({
      taskId,
      captureSessionId: sid,
      wav: new Uint8Array(makeWavBuffer(2)),
      durationSeconds: 2,
      videoStartSeconds: 45,
      videoEndSeconds: 47,
      playbackRate: 1,
      sampleRate: 16_000,
      chunkSeq: 2,
      courseUrl: 'https://www.douyin.com/video/7723875293237204451',
      mediaKey: 'douyin:7723875293237204451',
      quarantineEpoch: env.service.getAutoCaptureState().audioQuarantineEpoch,
      splitReason: 'interval',
      final: false
    });
    expect(recoveredAudio.ok).toBe(true);
    expect(env.tasks.getTask(taskId)?.title).toBe('视频 A');
    await env.service.stopWebDistill({ expectedTaskId: taskId });
  });

  it('P1-03: bgRecorder captureBgFrame checks probe.media against locked identity before polling and after capturePageRect', async () => {
    const env = makeServiceEnv('p103');
    const urlA = 'https://www.douyin.com/video/7400000000000000100';
    let docGen = 1;
    let frameProbeCall = 0;
    let capturedFn: (() => Promise<CapturedCourseFrame | null>) | null = null;
    const pngB = makePatternPng(33, true);
    const fakeWin: BgHiddenWindowHandle = {
      webContentsId: 101,
      setAudioMuted: () => undefined,
      loadURL: async () => undefined,
      getURL: () => urlA,
      getTitle: () => '视频 A',
      getContentBounds: () => ({ width: 1280, height: 720 }),
      getZoomFactor: () => 1,
      getDocumentGeneration: () => docGen,
      getLastMainFrameHttpStatus: () => 200,
      executeJavaScript: async <T = unknown>(script: string): Promise<T> => {
        if (script.includes('dataUrl') || script.includes('contentRect')) {
          frameProbeCall += 1;
          if (frameProbeCall === 1) {
            return {
              found: true,
              ok: true,
              dataUrl: `data:image/png;base64,${pngB.toString('base64')}`,
              currentTime: 2,
              duration: 120,
              paused: false,
              ended: false,
              videoWidth: 1280,
              videoHeight: 720,
              playbackRate: 1,
              media: {
                platform: 'douyin',
                pageUrl: urlA,
                mediaKey: 'douyin:7400000000000000200',
                videoId: '7400000000000000200',
                src: 'https://cdn.example.test/b.mp4',
                stable: true
              }
            } as unknown as T;
          }
          return {
            found: true,
            ok: false,
            reason: 'tainted',
            contentRect: { x: 0, y: 0, width: 640, height: 360 },
            currentTime: 3,
            duration: 120,
            paused: false,
            ended: false,
            media: {
              platform: 'douyin',
              pageUrl: urlA,
              mediaKey: 'douyin:7400000000000000100',
              videoId: '7400000000000000100',
              src: 'https://cdn.example.test/a.mp4',
              stable: true
            }
          } as unknown as T;
        }
        if (script.includes('video.play')) {
          return { ok: true } as unknown as T;
        }
        if (script.includes('seeked')) {
          return { ok: true, currentTime: 0, seeked: true } as unknown as T;
        }
        return {
          found: true,
          hasPlayableVideo: true,
          readyState: 4,
          videoWidth: 1280,
          videoHeight: 720,
          currentTime: 0,
          duration: 120,
          paused: false,
          ended: false,
          playbackRate: 1,
          preservesPitch: true,
          mozPreservesPitch: true,
          webkitPreservesPitch: true,
          url: urlA,
          mediaSrc: 'https://cdn.example.test/a.mp4',
          mediaKey: 'douyin:7400000000000000100',
          mediaStable: true,
          videoId: '7400000000000000100',
          rect: { x: 0, y: 0, width: 640, height: 360 }
        } as unknown as T;
      },
      capturePageRect: async () => {
        docGen = 2;
        return pngB;
      },
      isDestroyed: () => false,
      destroy: () => undefined
    };

    const host = new BackgroundWebPrepareHost({
      createWindow: async () => fakeWin,
      recorder: {
        getWebContentsId: async () => 102,
        start: async () => ({ ok: true, trackLive: true }),
        stop: async () => null,
        setHandlers: () => undefined,
        dispose: async () => undefined
      } satisfies BgRecorderBridge,
      service: {
        startBackgroundWebSession: async (input, capFn) => {
          capturedFn = capFn as () => Promise<CapturedCourseFrame | null>;
          const started = await env.service.startBackgroundWebSession(input, async () => null);
          if (started.ok && started.captureSessionId) {
            // Assert B frame from probe.media is rejected BEFORE monitor poll.
            const swapped = await capturedFn!();
            expect(swapped).toBeNull();
          }
          return started;
        },
        ingestBackgroundAudioChunk: (p) => env.service.ingestBackgroundAudioChunk(p),
        sealBackgroundWebSession: (tid, sid, o) => env.service.sealBackgroundWebSession(tid, sid, o),
        registerBackgroundCancelHandle: (tid, sid, fn) =>
          env.service.registerBackgroundCancelHandle(tid, sid, fn)
      },
      intentRegistry: {
        setIntent: () => undefined,
        setActiveTargetWebContents: () => undefined
      } as unknown as ConstructorParameters<typeof BackgroundWebPrepareHost>[0]['intentRegistry'],
      videoFrameProbeScript: '/* dataUrl contentRect */',
      getCaptureAudio: () => false,
      pollIntervalMs: 10
    });

    const res = await host.runItem(
      {
        id: 'item_p103',
        batchId: 'batch_p103',
        sourceUrl: urlA,
        rawSourceUrl: urlA,
        platformKey: 'douyin',
        title: '视频 A',
        status: 'recording',
        route: 'web',
        attempt: 1
      } as PrepareBatchItemRecord & { rawSourceUrl: string },
      new AbortController().signal
    );
    expect(res.ok).toBe(false);
    expect(res.reasonText).toContain('媒体切换');
    expect(env.store.listAllWithMeta().length).toBe(0);
  });

  it('P1-04 & P1-05: workbench-started session seals on EOF (incl. audio_only) and preserves non-empty final tail window', async () => {
    let controller!: ForegroundDistillController;
    const env = makeServiceEnv('p104-p105', {
      scenePollMs: 60_000,
      windowCloseDrainTimeoutMs: 4500,
      onConfirmedBoundary: (event) => controller.handleConfirmedServiceBoundary(event)
    });
    const url = 'https://www.douyin.com/video/7400000000000000001';
    const tailFlushDone = vi.fn();
    let frameCall = 0;
    const framePng = makePatternPng(5);
    const captureFn = async (): Promise<CapturedCourseFrame> => {
      frameCall += 1;
      if (frameCall === 1) {
        return {
          png: framePng,
          anchorSeconds: 10,
          durationSeconds: 100,
          title: '视频 A',
          url,
          mediaKey: 'douyin:7400000000000000001',
          paused: false,
          ended: false,
          captureSource: 'video-canvas'
        };
      }
      // Screenshot probe discovers EOF BEFORE final audio chunk arrives!
      return {
        png: framePng,
        anchorSeconds: 100,
        durationSeconds: 100,
        title: '视频 A',
        url,
        mediaKey: 'douyin:7400000000000000001',
        paused: true,
        ended: true,
        captureSource: 'video-canvas'
      };
    };

    controller = new ForegroundDistillController({
      getService: () => env.service as unknown as ForegroundDistillServiceLike,
      getTaskStore: () => env.tasks,
      getCurrentCourseUrl: () => url,
      runWebOp: async () => ({ ok: true }),
      setOutputMuted: () => undefined,
      getOutputMuted: () => false,
      captureCourseFrame: captureFn,
      requestAudioFlush: async (taskId, _reason, opts) => {
        // Deliver a non-empty final tail chunk AFTER screenshot already saw ended!
        const res = await env.service.ingestAudioChunk({
          taskId,
          captureSessionId: opts?.captureSessionId,
          wav: new Uint8Array(makeWavBuffer(2)),
          durationSeconds: 2,
          videoStartSeconds: 98,
          videoEndSeconds: 100,
          playbackRate: 1,
          sampleRate: 16_000,
          chunkSeq: 1,
          courseUrl: url,
          mediaKey: 'douyin:7400000000000000001',
          splitReason: 'stop',
          final: true
        });
        tailFlushDone(res);
        return { ok: res.ok };
      },
      waitForDrain: async () => ({ drained: true, timedOut: false, pendingChunks: 0 })
    });

    // Simulate workbench UI direct startWebDistill + registration
    const first = await env.service.startWebDistill(
      {
        mode: 'auto_capture',
        url,
        mediaKey: 'douyin:7400000000000000001',
        title: '视频 A',
        captureAudio: true,
        asrMode: 'offline'
      },
      captureFn
    );
    expect(first.ok).toBe(true);
    const firstSid = env.service.getAutoCaptureState().captureSessionId!;
    controller.registerExternalSession(first.task!.id, {
      autoFinalizeOnEnded: true,
      autoRunOfflineAsr: false
    });
    const session = (env.service as unknown as { session: { timer: NodeJS.Timeout } }).session;
    clearTimeout(session.timer);
    await waitFor(() => env.store.listAllWithMeta().filter((c) => c.taskId === first.task!.id).length === 1);

    // Screenshot tick hits ended first -> triggers unified finalizer while keeping tail window open.
    await (env.service as unknown as { captureTick: (s: unknown, ms: number) => Promise<void> }).captureTick(
      (env.service as unknown as { session: unknown }).session,
      1500
    );
    await waitFor(() => !env.service.getAutoCaptureState().active, 3000, 'first session sealed');
    expect(tailFlushDone).toHaveBeenCalledWith(expect.objectContaining({ ok: true, persisted: true }));
    expect(taskAudioChunkStoreOf(env.tasks)?.listAudioChunks(first.task!.id).length).toBe(1);

    // Reopening the same lesson creates a new captureSessionId (old session sealed).
    const second = await env.service.startWebDistill(
      {
        mode: 'auto_capture',
        url,
        mediaKey: 'douyin:7400000000000000001',
        title: '视频 A',
        contentProfile: 'audio_only',
        captureAudio: true,
        asrMode: 'offline'
      },
      captureFn
    );
    expect(second.ok).toBe(true);
    const secondSid = env.service.getAutoCaptureState().captureSessionId!;
    expect(secondSid).not.toBe(firstSid);

    // audio_only session registered externally seals on playback ended.
    controller.registerExternalSession(second.task!.id, {
      autoFinalizeOnEnded: true,
      autoRunOfflineAsr: false
    });
    controller.observePlayback(makePlayback({ currentTime: 100, duration: 100, ended: true, paused: true }));
    await waitFor(() => !env.service.getAutoCaptureState().active, 3000, 'audio_only sealed');

    // Also verify tail window expiry rejects late chunks AND background captureTick EOF preserves non-empty final chunk.
    const third = await env.service.startWebDistill(
      {
        mode: 'auto_capture',
        url,
        mediaKey: 'douyin:7400000000000000001',
        title: '视频 A',
        captureAudio: true,
        asrMode: 'offline'
      },
      captureFn
    );
    const thirdSession = (
      env.service as unknown as {
        session: {
          timer: NodeJS.Timeout;
          tailWindowOpen?: boolean;
          tailWindowDeadlineAt?: number | null;
          captureSessionId: string;
        };
      }
    ).session;
    clearTimeout(thirdSession.timer);
    thirdSession.tailWindowOpen = true;
    thirdSession.tailWindowDeadlineAt = Date.now() - 10;
    const lateRes = await env.service.ingestAudioChunk({
      taskId: third.task!.id,
      captureSessionId: thirdSession.captureSessionId,
      wav: new Uint8Array(makeWavBuffer(2)),
      durationSeconds: 2,
      videoStartSeconds: 98,
      videoEndSeconds: 100,
      playbackRate: 1,
      sampleRate: 16_000,
      chunkSeq: 1,
      courseUrl: url,
      mediaKey: 'douyin:7400000000000000001',
      splitReason: 'stop',
      final: true
    });
    expect(lateRes.ok).toBe(false);
    await env.service.stopWebDistill({ expectedTaskId: third.task!.id });

    // Background P1-05: screenshot sees ended first, then non-empty final chunk still lands cleanly.
    let bgTickCall = 0;
    const bgStarted = await env.service.startBackgroundWebSession(
      {
        mode: 'auto_capture',
        url,
        mediaKey: 'douyin:7400000000000000001',
        title: '后台视频 A',
        captureAudio: true,
        asrMode: 'offline'
      },
      async () => {
        bgTickCall += 1;
        return {
          png: framePng,
          anchorSeconds: bgTickCall === 1 ? 10 : 100,
          durationSeconds: 100,
          title: '后台视频 A',
          url,
          mediaKey: 'douyin:7400000000000000001',
          paused: bgTickCall > 1,
          ended: bgTickCall > 1,
          captureSource: 'video-canvas'
        };
      }
    );
    expect(bgStarted.ok).toBe(true);
    const bgMap = (env.service as unknown as { backgroundSessions: Map<string, { timer: NodeJS.Timeout }> }).backgroundSessions;
    const bgSession = bgMap.get(bgStarted.captureSessionId!)!;
    clearTimeout(bgSession.timer);
    const bgTick = () =>
      (env.service as unknown as { captureTick: (s: unknown, ms: number) => Promise<void> }).captureTick(
        bgSession,
        1500
      );
    await bgTick();
    await bgTick();
    const bgFinal = await env.service.ingestBackgroundAudioChunk({
      taskId: bgStarted.task!.id,
      captureSessionId: bgStarted.captureSessionId!,
      wav: new Uint8Array(makeWavBuffer(2)),
      durationSeconds: 2,
      videoStartSeconds: 98,
      videoEndSeconds: 100,
      playbackRate: 1,
      sampleRate: 16_000,
      chunkSeq: 1,
      courseUrl: url,
      mediaKey: 'douyin:7400000000000000001',
      splitReason: 'stop',
      final: true
    });
    expect(bgFinal.ok).toBe(true);
    expect(bgFinal.persisted).toBe(true);
    const bgSealed = await env.service.sealBackgroundWebSession(
      bgStarted.task!.id,
      bgStarted.captureSessionId!,
      { reason: 'ended', tailConfirmed: true }
    );
    expect(bgSealed.ok).toBe(true);
  });

  it('P1-06: finalizeManagedSession freezes service synchronously and refuses unbound pause / flush after A->B switch during await', async () => {
    let navSeq = 1;
    let active = {
      active: true,
      taskId: 'task_a',
      sourceUrl: 'https://www.douyin.com/video/7400000000000000001',
      pageUrl: 'https://www.douyin.com/video/7400000000000000001',
      mediaKey: 'douyin:7400000000000000001',
      captureAudio: true,
      captureSessionId: 'sid_a'
    };
    const ops: string[] = [];
    const service: ForegroundDistillServiceLike = {
      getAutoCaptureState: () => ({ ...active }),
      startWebDistill: async () => ({ ok: false }),
      stopWebDistill: async () => {
        ops.push('stop');
        return { ok: true, stoppedTaskId: 'task_a' };
      },
      freezeSessionWrites: (tid, sid) => {
        ops.push(`freeze:${tid}:${sid}`);
        return true;
      }
    };
    const controller = new ForegroundDistillController({
      getService: () => service,
      getTaskStore: () => ({ getTask: () => null, updateTask: () => null, listAudioChunks: () => [] }),
      getCurrentCourseUrl: () => active.pageUrl,
      isStartSeqCurrent: (seq) => seq === navSeq,
      runWebOp: async (cmd) => {
        ops.push(`op:${cmd.op}:${cmd.expectedMediaKey ?? 'unbound'}`);
        // User switches to B during the first pause await!
        navSeq = 2;
        active = {
          active: true,
          taskId: 'task_b',
          sourceUrl: 'https://www.douyin.com/video/7400000000000000002',
          pageUrl: 'https://www.douyin.com/video/7400000000000000002',
          mediaKey: 'douyin:7400000000000000002',
          captureAudio: true,
          captureSessionId: 'sid_b'
        };
        return { ok: false, code: 'MEDIA_MISMATCH' };
      },
      setOutputMuted: () => undefined,
      getOutputMuted: () => false,
      captureCourseFrame: async () => null,
      requestAudioFlush: async (tid) => {
        ops.push(`flush:${tid}`);
        return { ok: true };
      },
      waitForDrain: async () => ({ drained: true, timedOut: false, pendingChunks: 0 })
    });
    controller.registerExternalSession('task_a', { autoFinalizeOnEnded: true, startSeq: 1 });
    controller.observePlayback(makePlayback({ currentTime: 100, duration: 100, ended: true, paused: true }));
    await waitTick(40);
    expect(ops).toEqual([
      'freeze:task_a:sid_a',
      'op:ensure-paused:douyin:7400000000000000001'
    ]);
    // Verify renderer hook also rejects stale task/session flushes before mutating buffer/pause flags.
    const hookSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src', 'renderer', 'src', 'features', 'audio', 'useCourseAudio.ts'),
      'utf8'
    );
    const guardAt = hookSrc.indexOf('Reject stale flush requests BEFORE pausing accumulation');
    const pauseAt = hookSrc.indexOf('pausedForLessonSwitchRef.current = true;', guardAt);
    expect(guardAt).toBeGreaterThan(0);
    expect(pauseAt).toBeGreaterThan(guardAt);
  });

  it('P1-07: stale finalizeIfLessonSwitched never seals a later task C', async () => {
    const env = makeServiceEnv('p107', { scenePollMs: 60_000 });
    const startedC = await env.service.startWebDistill(
      {
        mode: 'auto_capture',
        url: 'https://www.douyin.com/video/7400000000000000003',
        mediaKey: 'douyin:7400000000000000003',
        title: '视频 C',
        captureAudio: false
      },
      async () => null
    );
    expect(startedC.ok).toBe(true);
    const staleRes = await env.service.finalizeIfLessonSwitched(
      'https://www.douyin.com/video/7400000000000000002',
      'douyin:7400000000000000002',
      { expectedTaskId: 'task_a', expectedCaptureSessionId: 'sid_a' }
    );
    expect(staleRes.stopped).toBe(false);
    expect(env.service.getAutoCaptureState().active).toBe(true);
    expect(env.service.getAutoCaptureState().taskId).toBe(startedC.task!.id);
    await env.service.stopWebDistill({ expectedTaskId: startedC.task!.id });
  });

  it('P1-08: cancel_task aborts background runner (with/without audio), waits cleanup, clears sessionsByTask, frees queue slot, and is idempotent', async () => {
    for (const withAudio of [false, true]) {
      const env = makeServiceEnv(`p108-${withAudio}`);
      let aborted = false;
      let cleanedUp = false;
      let boundTaskId: string | null = null;
      const runner: BackgroundWebPrepareRunner = {
        isAvailable: () => true,
        runItem: async (item, signal, hooks) => {
          const started = await env.service.startBackgroundWebSession(
            {
              mode: 'auto_capture',
              url: item.rawSourceUrl!,
              title: item.title,
              captureAudio: withAudio,
              asrMode: 'offline'
            },
            async () => null
          );
          boundTaskId = started.task!.id;
          hooks?.onTaskBound?.(boundTaskId, started.captureSessionId!);
          let resolveDone!: () => void;
          const donePromise = new Promise<void>((r) => {
            resolveDone = r;
          });
          const unreg = env.service.registerBackgroundCancelHandle(
            boundTaskId,
            started.captureSessionId!,
            async () => {
              aborted = true;
              await waitTick(20);
              cleanedUp = true;
              resolveDone();
            }
          );
          await new Promise<void>((resolve) => {
            const onAbort = () => resolve();
            signal.addEventListener('abort', onAbort, { once: true });
            void donePromise.then(resolve);
          });
          unreg();
          await env.service.sealBackgroundWebSession(boundTaskId, started.captureSessionId!, {
            reason: 'cancel',
            tailConfirmed: false
          });
          return { ok: false, taskId: boundTaskId, reasonCode: 'canceled_by_user', reasonText: '已取消' };
        }
      };
      const deskItemId = `desk_p108_${withAudio ? 'audio' : 'noaudio'}`;
      const scheduler = new PrepareQueueScheduler({
        taskStore: env.tasks,
        deskService: {
          lookupStartItemInternal: ({ itemId }) => ({
            ok: true,
            result:
              itemId === deskItemId
                ? {
                    item: {
                      id: deskItemId,
                      kind: 'web_video',
                      title: '后台课程',
                      sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD',
                      taskId: null,
                      distillState: 'none',
                      projectName: null,
                      sha256: null
                    } as never,
                    rawSourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD',
                    canonicalSourceKey: 'web:bilibili:BV1xx411c7mD'
                  }
                : null
          }),
          resolveStartDistill: async (itemId) => ({
            ok: true,
            target: {
              itemId,
              kind: 'web_video',
              title: '后台课程',
              sourceKey: 'web:bilibili:BV1xx411c7mD',
              sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD',
              localPath: null
            }
          })
        },
        downloadAndSplit: async () => ({
          ok: false,
          task: null,
          needsOfflineAsr: false,
          aborted: false,
          reasonCode: 'unsupported_direct_download',
          reasonText: '不支持直下',
          rateLimited: false,
          eligibleForWebFallback: true
        }),
        runOfflineAsr: async () => ({ ok: true }),
        webRunner: runner
      });
      const enq = scheduler.enqueue({ source: 'desk', itemIds: [deskItemId] });
      expect(enq.ok).toBe(true);
      await waitFor(() => boundTaskId !== null, 2000, 'bg task bound');
      const taskId = boundTaskId!;

      const mcpCtx = {
        appVersion: '0.7.10',
        platform: 'darwin',
        probes: {} as VideoMcpContext['probes'],
        plugins: { videoDistill: { id: 'video-distill', enabled: true, loaded: true } } as VideoMcpContext['plugins'],
        taskStore: env.tasks,
        service: env.service,
        resolveCapabilities: () => ({} as ReturnType<VideoMcpContext['resolveCapabilities']>)
      } as unknown as VideoMcpContext;

      const cancel1 = await handleVideoMcpRoute(
        mcpCtx,
        'POST',
        `/api/tasks/${encodeURIComponent(taskId)}/cancel`,
        Buffer.from('{}')
      );
      expect(cancel1?.status).toBe(200);
      expect(aborted).toBe(true);
      expect(cleanedUp).toBe(true);
      expect(
        (env.service as unknown as { sessionsByTask: Map<string, unknown> }).sessionsByTask.has(taskId)
      ).toBe(false);
      await waitFor(() => scheduler.getActiveSlotCounts().web === 0, 2000, 'queue slot released');

      const cancel2 = await handleVideoMcpRoute(
        mcpCtx,
        'POST',
        `/api/tasks/${encodeURIComponent(taskId)}/cancel`,
        Buffer.from('{}')
      );
      expect(cancel2?.status).toBe(200);
      expect(cancel2?.body.outcome).toBe('already_cancelled');
    }
  });

  it('P1-11: ASR checkpoints reuse matching leaf with precision fields and invalidate on config/provider/audio change', async () => {
    let model = 'model-v1';
    let language = 'zh';
    let baseUrl = 'https://asr.example.test/v1/';
    const calls: string[] = [];
    let leaf1ShouldFail = true;
    const transcriber: TranscriberLike = {
      name: 'openai-api',
      detail: 'openai-api',
      transcribe: async (audioPath) => {
        const name = path.basename(audioPath);
        calls.push(`${model}:${language}:${baseUrl}:${name}`);
        if (!name.startsWith('asr-leaf-')) {
          return {
            ok: false,
            error: 'timeout',
            timedOut: true,
            errorKind: 'timeout',
            engine: 'openai-api',
            detail: `openai-api · ${model}`
          };
        }
        if (name.endsWith('.1.wav') && leaf1ShouldFail) {
          return {
            ok: false,
            error: 'invalid chunk payload',
            errorKind: 'http-4xx',
            timedOut: false,
            engine: 'openai-api',
            detail: `openai-api · ${model}`
          };
        }
        return {
          ok: true,
          segments: [{ time: 1, text: `seg-${name}`, timeEstimated: true, to: 3, precision: 'estimated' }],
          engine: 'openai-api',
          detail: `openai-api · ${model}`
        };
      }
    };
    const env = makeServiceEnv('p111', {
      transcriber,
      getAsrConfigFingerprint: (provider) => ({
        provider,
        normalizedBase: baseUrl,
        model,
        language
      })
    });
    const relAudio = env.store.writeAudio(DAY, 'card-p111', makeWavBuffer(60), 'wav');
    const task = env.tasks.createTask({
      kind: 'web_distill',
      status: 'ready_for_agent',
      title: 'ASR 断点测试',
      subject: '',
      course: '课程',
      lesson: '01',
      sourceUrl: 'https://example.test/asr',
      localPath: null,
      day: DAY,
      asrMode: 'offline',
      asrProvider: 'openai-api',
      captureAudio: true,
      source: 'local_video'
    });
    env.store.saveCard({
      id: 'card-p111',
      day: DAY,
      created: '2026-12-31T00:00:00.000Z',
      source: 'webview',
      track: 'distill',
      course: '课程',
      courseUrl: 'https://example.test/asr',
      anchorSeconds: 0,
      audio: relAudio,
      captions: [],
      transcript: [],
      note: '',
      width: 100,
      height: 100,
      png: makePatternPng(2),
      taskId: task.id,
      durationSeconds: 64
    });
    const chunkStore = taskAudioChunkStoreOf(env.tasks)!;
    const row = chunkStore.recordAudioChunk({
      taskId: task.id,
      cardId: 'card-p111',
      chunkIndex: 0,
      audioRelPath: relAudio,
      startSec: 0,
      endSec: 60,
      playbackRate: 1,
      asrProvider: 'openai-api',
      status: 'failed',
      segments: [],
      source: 'local-video-split'
    });

    // Run 1: 64s times out -> bisects -> leaf 0 ok, leaf 1 fails.
    const r1 = await env.service.runOfflineAsr(task.id);
    expect(r1.ok).toBe(false);
    const savedV2 = chunkStore.listAudioChunks(task.id)[0]!.asrPartsJson!;
    expect(savedV2).toBeTruthy();
    const parsedV2 = JSON.parse(savedV2);
    expect(parsedV2.v).toBe(2);
    expect(parsedV2.checkpoints[0].segments[0].timeEstimated).toBe(true);
    expect(parsedV2.checkpoints[0].segments[0].precision).toBe('estimated');

    // Run 2: SAME config -> leaf 0 skipped, only leaf 1 retried (still fails).
    calls.length = 0;
    const r2 = await env.service.runOfflineAsr(task.id);
    expect(r2.ok).toBe(false);
    expect(calls.some((c) => c.endsWith('.0.wav'))).toBe(false);
    expect(calls.some((c) => c.endsWith('.1.wav'))).toBe(true);

    // Run 3: switch model -> invalidates checkpoint and re-runs BOTH leaves!
    model = 'model-v2';
    leaf1ShouldFail = false;
    calls.length = 0;
    const r3 = await env.service.runOfflineAsr(task.id);
    expect(r3.ok).toBe(true);
    expect(calls.some((c) => c.endsWith('.0.wav'))).toBe(true);
    expect(calls.some((c) => c.endsWith('.1.wav'))).toBe(true);
    const mergedCard = env.store.readCardWithMeta('card-p111')!;
    expect(mergedCard.transcript.some((s) => s.text.includes('.0.wav') && s.timeEstimated === true)).toBe(true);

    // Also verify legacy bare array checkpoint is rejected cleanly.
    chunkStore.updateAudioChunk(row.id, {
      status: 'failed',
      segments: [],
      asrPartsJson: JSON.stringify([
        { key: '0.0', parentIndex: 0, startSec: 0, endSec: 32, status: 'ok', segments: [{ time: 0, text: 'legacy' }], error: null },
        { key: '0.1', parentIndex: 0, startSec: 32, endSec: 64, status: 'failed', segments: [], error: 'err' }
      ])
    });
    language = 'en';
    baseUrl = 'https://asr.example.test/v2';
    calls.length = 0;
    await env.service.runOfflineAsr(task.id);
    expect(calls.some((c) => c.endsWith('.0.wav'))).toBe(true);
  });

  it('P2-01: user seek resets tail_rewind guard & interval baseline while keeping no-seek loop detection', async () => {
    const h = makeServiceEnv('p201', { scenePollMs: 60_000 });
    const url = 'https://www.douyin.com/video/7400000000000000001';
    const stopSpy = vi.fn(async () => ({ ok: true, stoppedTaskId: 'task_seek' }));
    let active = {
      active: true,
      taskId: 'task_seek',
      sourceUrl: url,
      pageUrl: url,
      mediaKey: 'douyin:7400000000000000001',
      captureAudio: false,
      captureSessionId: 'sid_seek'
    };
    const controller = new ForegroundDistillController({
      getService: () => ({
        getAutoCaptureState: () => active,
        startWebDistill: async () => ({ ok: false }),
        stopWebDistill: stopSpy
      }),
      getTaskStore: () => ({ getTask: () => null, updateTask: () => null, listAudioChunks: () => [] }),
      getCurrentCourseUrl: () => url,
      runWebOp: async () => ({ ok: true }),
      setOutputMuted: () => undefined,
      getOutputMuted: () => false,
      captureCourseFrame: async () => null,
      requestAudioFlush: async () => ({ ok: true }),
      waitForDrain: async () => ({ drained: true, timedOut: false, pendingChunks: 0 })
    });
    controller.registerExternalSession('task_seek', { autoFinalizeOnEnded: true });
    controller.observePlayback(makePlayback({ currentTime: 99, duration: 100, paused: false, seeking: false }));
    controller.observePlayback(makePlayback({ currentTime: 20, duration: 100, paused: false, seeking: true }));
    controller.observePlayback(makePlayback({ currentTime: 20, duration: 100, paused: false, seeking: false }));
    await waitTick(20);
    expect(stopSpy).not.toHaveBeenCalled();

    // Without seeking=true, jumping from 99s -> 0.2s STILL triggers tail_rewind.
    controller.observePlayback(makePlayback({ currentTime: 99, duration: 100, paused: false, seeking: false }));
    controller.observePlayback(makePlayback({ currentTime: 0.2, duration: 100, paused: false, seeking: false }));
    await waitFor(() => stopSpy.mock.calls.length === 1, 2000, 'tail_rewind triggered');

    // Unlimited interval mode: 80s -> seek to uncovered 20s captures immediately.
    const frames: CapturedCourseFrame[] = [
      { png: makePatternPng(1), anchorSeconds: 80, durationSeconds: 120, url, paused: false, ended: false, captureSource: 'video-canvas' },
      { png: makePatternPng(2), anchorSeconds: 20, durationSeconds: 120, url, paused: false, ended: false, seeking: true, captureSource: 'video-canvas' },
      { png: makePatternPng(3, true), anchorSeconds: 20, durationSeconds: 120, url, paused: false, ended: false, seeking: false, captureSource: 'video-canvas' }
    ];
    let fIdx = 0;
    const started = await h.service.startWebDistill(
      {
        mode: 'auto_capture',
        url,
        title: '间隔拖动',
        detectionMode: 'interval',
        intervalSeconds: 10,
        maxFrames: 0,
        captureAudio: false
      },
      async () => frames[Math.min(fIdx++, frames.length - 1)]!
    );
    const s = (h.service as unknown as { session: { timer: NodeJS.Timeout } }).session;
    clearTimeout(s.timer);
    await waitFor(() => h.store.listAllWithMeta().filter((c) => c.taskId === started.task!.id).length === 1);
    const tick = () =>
      (h.service as unknown as { captureTick: (s: unknown, ms: number) => Promise<void> }).captureTick(
        (h.service as unknown as { session: unknown }).session,
        1500
      );
    await tick();
    await tick();
    const cards = h.store.listAllWithMeta().filter((c) => c.taskId === started.task!.id);
    expect(cards.map((c) => c.anchorSeconds)).toEqual([80, 20]);
    await h.service.stopWebDistill({ expectedTaskId: started.task!.id });
  });

  it('P2-02: settle reprobe refuses cross-seek replacement and updates captureAnchors on valid in-place replace', async () => {
    const env = makeServiceEnv('p202', { scenePollMs: 60_000 });
    const url = 'https://www.douyin.com/video/7400000000000000001';
    const basePng = makePatternPng(10, false, false);
    const sharperPng = makePatternPng(10, false, true);
    const seq: CapturedCourseFrame[] = [
      { png: basePng, anchorSeconds: 80, durationSeconds: 120, url, mediaKey: 'douyin:7400000000000000001', paused: false, ended: false, captureSource: 'video-canvas' },
      { png: sharperPng, anchorSeconds: 20, durationSeconds: 120, url, mediaKey: 'douyin:7400000000000000001', paused: false, ended: false, captureSource: 'video-canvas' },
      { png: sharperPng, anchorSeconds: 81, durationSeconds: 120, url, mediaKey: 'douyin:7400000000000000001', paused: false, ended: false, captureSource: 'video-canvas' }
    ];
    let i = 0;
    const started = await env.service.startWebDistill(
      {
        mode: 'auto_capture',
        url,
        mediaKey: 'douyin:7400000000000000001',
        title: '二探测试',
        detectionMode: 'scene',
        captureAudio: false
      },
      async () => seq[Math.min(i++, seq.length - 1)]!
    );
    const session = (
      env.service as unknown as {
        session: {
          timer: NodeJS.Timeout;
          generation: number;
          mediaKey: string | null;
          cardIds: string[];
          captureAnchors: number[];
          visualProbe: {
            reprobeInFlight?: boolean;
            reprobeBaseCardId?: string | null;
            reprobeBaseAnchorSeconds?: number | null;
            reprobeBaseClarity?: number;
            reprobeBaseEdges?: number;
            reprobeBaseMediaKey?: string | null;
            reprobeBaseGeneration?: number | null;
          };
        };
      }
    ).session;
    clearTimeout(session.timer);
    await waitFor(() => session.cardIds.length === 1);
    const card80 = session.cardIds[0]!;

    // Trigger reprobe across seek_backward (80s -> 20s): must NOT replace card80!
    session.visualProbe.reprobeInFlight = true;
    session.visualProbe.reprobeBaseCardId = card80;
    session.visualProbe.reprobeBaseAnchorSeconds = 80;
    session.visualProbe.reprobeBaseClarity = 0;
    session.visualProbe.reprobeBaseEdges = 0;
    session.visualProbe.reprobeBaseMediaKey = 'douyin:7400000000000000001';
    session.visualProbe.reprobeBaseGeneration = session.generation;
    await (env.service as unknown as { captureTick: (s: unknown, ms: number) => Promise<void> }).captureTick(session, 1500);
    expect(session.cardIds).toContain(card80);

    // Valid small forward window (80s -> 81s) in a clean session (card80b is the 2nd card, i.e. web-auto-sample).
    await env.service.stopWebDistill({ expectedTaskId: started.task!.id });
    const introPng = makePatternPng(3, false, false);
    const seqValid: CapturedCourseFrame[] = [
      { png: introPng, anchorSeconds: 10, durationSeconds: 120, url, mediaKey: 'douyin:7400000000000000001', paused: false, ended: false, captureSource: 'video-canvas' },
      { png: basePng, anchorSeconds: 80, durationSeconds: 120, url, mediaKey: 'douyin:7400000000000000001', paused: false, ended: false, captureSource: 'video-canvas' },
      { png: sharperPng, anchorSeconds: 81, durationSeconds: 120, url, mediaKey: 'douyin:7400000000000000001', paused: false, ended: false, captureSource: 'video-canvas' }
    ];
    let j = 0;
    const started2 = await env.service.startWebDistill(
      {
        mode: 'auto_capture',
        url,
        mediaKey: 'douyin:7400000000000000001',
        title: '二探测试-正向',
        detectionMode: 'scene',
        captureAudio: false
      },
      async () => seqValid[Math.min(j++, seqValid.length - 1)]!
    );
    const session2 = (
      env.service as unknown as {
        session: {
          timer: NodeJS.Timeout;
          generation: number;
          mediaKey: string | null;
          cardIds: string[];
          captureAnchors: number[];
          visualProbe: {
            reprobeInFlight?: boolean;
            reprobeBaseCardId?: string | null;
            reprobeBaseAnchorSeconds?: number | null;
            reprobeBaseClarity?: number;
            reprobeBaseEdges?: number;
            reprobeBaseMediaKey?: string | null;
            reprobeBaseGeneration?: number | null;
          };
        };
      }
    ).session;
    clearTimeout(session2.timer);
    await waitFor(() => session2.cardIds.length === 1);
    await (env.service as unknown as { captureTick: (s: unknown, ms: number) => Promise<void> }).captureTick(session2, 1500);
    await waitFor(() => session2.cardIds.length === 2);
    const card80b = session2.cardIds[1]!;
    session2.visualProbe.reprobeInFlight = true;
    session2.visualProbe.reprobeBaseCardId = card80b;
    session2.visualProbe.reprobeBaseAnchorSeconds = 80;
    session2.visualProbe.reprobeBaseClarity = 0;
    session2.visualProbe.reprobeBaseEdges = 0;
    session2.visualProbe.reprobeBaseMediaKey = 'douyin:7400000000000000001';
    session2.visualProbe.reprobeBaseGeneration = session2.generation;
    await (env.service as unknown as { captureTick: (s: unknown, ms: number) => Promise<void> }).captureTick(session2, 1500);
    expect(session2.cardIds).not.toContain(card80b);
    expect(session2.captureAnchors).toContain(81);
    await env.service.stopWebDistill({ expectedTaskId: started2.task!.id });
  });

  it('P2-03: merges explicit offline ASR intent when joining finalizePromise and returns already_stopped during phase=asr', async () => {
    let releaseFlush!: (val: { ok: boolean }) => void;
    const flushGate = new Promise<{ ok: boolean }>((r) => {
      releaseFlush = r;
    });
    const asrCalls: string[] = [];
    let phase: 'capturing' | 'draining' | 'asr' | 'sealed' = 'capturing';
    let active = true;
    const task: DistillTask = {
      id: 'task_p203',
      packId: 'p'.repeat(32),
      kind: 'web_distill',
      status: 'preparing',
      title: 'T',
      subject: '',
      course: 'C',
      lesson: 'L',
      sourceUrl: 'https://www.douyin.com/video/7400000000000000001',
      localPath: null,
      day: DAY,
      progress: 10,
      progressLabel: '',
      frameCount: 1,
      segmentCount: 0,
      durationSeconds: 100,
      coverageNote: '',
      asrMode: 'realtime',
      asrProvider: 'local-whisper',
      captureAudio: true,
      pendingAudioChunks: 1,
      source: 'web-auto-capture',
      projectId: null,
      archivedAt: null,
      interruptedAt: null,
      error: null,
      createdAt: '2026-12-31T00:00:00.000Z',
      updatedAt: '2026-12-31T00:00:00.000Z'
    };
    const service: ForegroundDistillServiceLike = {
      getAutoCaptureState: () => ({
        active,
        taskId: active ? task.id : null,
        sourceUrl: task.sourceUrl,
        mediaKey: 'douyin:7400000000000000001',
        captureAudio: true,
        captureSessionId: 'sid_p203'
      }),
      startWebDistill: async () => ({ ok: false }),
      stopWebDistill: async () => {
        active = false;
        phase = 'sealed';
        return { ok: true, stoppedTaskId: task.id };
      },
      runOfflineAsr: async (id) => {
        asrCalls.push(id);
        phase = 'asr';
        return { ok: true, task };
      },
      getCaptureLifecycle: () => ({
        kind: phase === 'asr' ? 'offline_asr' : 'foreground',
        taskId: task.id,
        captureSessionId: 'sid_p203',
        generation: 1,
        phase,
        boundMedia: null,
        acceptingFrames: false,
        acceptingAudio: false,
        stopReason: null,
        tailConfirmed: true,
        allowedActions: phase === 'asr' ? ['cancel', 'get_task'] : ['get_task']
      })
    };
    const controller = new ForegroundDistillController({
      getService: () => service,
      getTaskStore: () => ({
        getTask: () => ({ ...task }),
        updateTask: () => ({ ...task }),
        listAudioChunks: () => [{ status: 'pending' }]
      }),
      getCurrentCourseUrl: () => task.sourceUrl,
      runWebOp: async () => ({ ok: true }),
      setOutputMuted: () => undefined,
      getOutputMuted: () => false,
      captureCourseFrame: async () => null,
      requestAudioFlush: async () => {
        phase = 'draining';
        return flushGate;
      },
      waitForDrain: async () => ({ drained: true, timedOut: false, pendingChunks: 0 })
    });
    controller.registerExternalSession(task.id, { autoFinalizeOnEnded: true, autoRunOfflineAsr: false });
    const first = controller.control({ action: 'stop', taskId: task.id, autoRunOfflineAsr: false });
    await waitTick(15);
    const joinedFinish = controller.control({ action: 'finish_preparation', taskId: task.id });
    releaseFlush({ ok: true });
    const [, finishRes] = await Promise.all([first, joinedFinish]);
    await waitFor(() => asrCalls.length === 1, 2000, 'offline ASR triggered once');
    expect(finishRes.offline_asr_triggered).toBe(true);
    expect(finishRes.phase).not.toBe('draining');
    expect(finishRes.already_stopped).toBe(true);

    // Calling stop while phase === 'asr' returns already_stopped instead of 409.
    phase = 'asr';
    const duringAsr = await controller.control({ action: 'stop', taskId: task.id });
    expect(duringAsr.ok).toBe(true);
    expect(duringAsr.already_stopped).toBe(true);
    expect(duringAsr.phase).toBe('asr');
  });

  it('P2-04: numeric frame-index pairing aligns frame-10000.png correctly and extractFrameRefsWithMeta is lazy', async () => {
    const files = ['frame-0000.png', 'frame-1000.png', 'frame-10000.png', 'frame-1001.png'];
    const pts = Array.from({ length: 10_001 }, (_, i) => i);
    const paired = pairIndexedFrameFilesWithPts(files, pts, {
      prefix: 'frame',
      durationSeconds: 10_001,
      effectiveInterval: 1
    });
    const last = paired.find((p) => p.file === 'frame-10000.png');
    expect(last?.frameIndex).toBe(10_000);
    expect(last?.t).toBe(10_000);

    const workDir = makeTmp('sd-lanea-p204-');
    const refs = await extractFrameRefsWithMeta(FIXTURE_MP4, {
      frameMode: 'interval',
      intervalSeconds: 10,
      durationSeconds: 36,
      workDir,
      maxFrames: 3
    });
    expect(refs.frames.length).toBe(3);
    expect(typeof refs.frames[0]!.filePath).toBe('string');
    expect('png' in refs.frames[0]!).toBe(false);
    expect(fs.existsSync(refs.frames[0]!.filePath)).toBe(true);
  });

  it('P2-05: legal max_frames=1 is never bumped to 2 across planner, seek fallback, interval, and coverage note', async () => {
    const plan = planLocalFrameSampling(100, 10, 'interval', 1);
    expect(plan.budget).toBe(1);
    expect(effectiveIntervalSeconds(10, 100, 1)).toBe(100);
    expect(buildTimeoutSeekTimestamps(100, 1)).toEqual([0]);

    const workDir = makeTmp('sd-lanea-p205-');
    const intervalOne = await extractFrameRefsWithMeta(FIXTURE_MP4, {
      frameMode: 'interval',
      intervalSeconds: 5,
      durationSeconds: 36,
      workDir,
      maxFrames: 1
    });
    expect(intervalOne.frames.length).toBe(1);
    const note = buildCoverageNote({
      filePath: FIXTURE_MP4,
      frameMode: 'interval',
      intervalSeconds: 5,
      effectiveInterval: 36,
      frameCount: 1,
      probe: { durationSeconds: 36, width: 320, height: 180, hasAudio: false, audioDurationSeconds: null },
      wavBuffer: null,
      audioSeconds: null,
      captureAudio: false,
      asrMode: 'offline',
      runAsr: false,
      segmentCount: 0,
      transcriptSource: null,
      chunkCount: 0,
      failedChunks: 0,
      transcriptErrors: [],
      estimatedTimestamps: false,
      frameBudget: 1
    });
    expect(note).toContain('上限 1 帧');
    expect(note).not.toContain('上限 2 帧');
  });

  it('P2-06: resumeDownloadTask preserves explicit maxFrames (both 12 and 0) when default settings change', async () => {
    let defaultMaxFrames = 0;
    const env = makeServiceEnv('p206', { getDefaultMaxFrames: () => defaultMaxFrames });
    const startSpy = vi
      .spyOn(env.service, 'startWebDistill')
      .mockResolvedValue({ ok: true });

    const task12 = env.tasks.createTask({
      kind: 'web_distill',
      status: 'failed',
      title: 'T12',
      subject: '',
      course: 'C',
      lesson: 'L',
      sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD',
      localPath: null,
      day: DAY,
      source: 'download_url',
      contentProfile: 'slides',
      detectionMode: 'hybrid',
      intervalSeconds: 10,
      maxFrames: 12,
      captureAudio: true,
      asrMode: 'offline'
    });
    defaultMaxFrames = 0;
    await env.service.resumeDownloadTask(task12.id);
    expect(startSpy).toHaveBeenLastCalledWith(expect.objectContaining({ maxFrames: 12, resumeTaskId: task12.id }));

    const task0 = env.tasks.createTask({
      kind: 'web_distill',
      status: 'failed',
      title: 'T0',
      subject: '',
      course: 'C',
      lesson: 'L',
      sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mE',
      localPath: null,
      day: DAY,
      source: 'download_url',
      contentProfile: 'slides',
      detectionMode: 'hybrid',
      intervalSeconds: 10,
      maxFrames: 0,
      captureAudio: true,
      asrMode: 'offline'
    });
    defaultMaxFrames = 15;
    await env.service.resumeDownloadTask(task0.id);
    expect(startSpy).toHaveBeenLastCalledWith(expect.objectContaining({ maxFrames: 0, resumeTaskId: task0.id }));
  });
});
