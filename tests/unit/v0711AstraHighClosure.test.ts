import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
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

const reactHarness = vi.hoisted(() => {
  interface RefSlot {
    current: unknown;
  }
  interface StateSlot {
    value: unknown;
  }
  interface EffectSlot {
    fn: () => void | (() => void);
    deps: unknown[] | undefined;
    cleanup: void | (() => void);
  }
  interface CallbackSlot {
    fn: unknown;
    deps: unknown[] | undefined;
  }
  const state = {
    refs: [] as RefSlot[],
    refIdx: 0,
    states: [] as StateSlot[],
    stateIdx: 0,
    effects: [] as EffectSlot[],
    effectIdx: 0,
    callbacks: [] as CallbackSlot[],
    callbackIdx: 0,
    pendingEffects: [] as EffectSlot[],
    depsEqual(a: unknown[] | undefined, b: unknown[] | undefined): boolean {
      if (!a || !b || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i += 1) {
        if (!Object.is(a[i], b[i])) return false;
      }
      return true;
    },
    reset(): void {
      for (const eff of this.effects) {
        if (typeof eff.cleanup === 'function') eff.cleanup();
      }
      this.refs = [];
      this.refIdx = 0;
      this.states = [];
      this.stateIdx = 0;
      this.effects = [];
      this.effectIdx = 0;
      this.callbacks = [];
      this.callbackIdx = 0;
      this.pendingEffects = [];
    },
    beginRender(): void {
      this.refIdx = 0;
      this.stateIdx = 0;
      this.effectIdx = 0;
      this.callbackIdx = 0;
      this.pendingEffects = [];
    },
    flushEffectsInOrder(): void {
      // Execute queued effects strictly in source declaration order (mirrors React commit phase).
      for (const eff of this.pendingEffects) {
        if (typeof eff.cleanup === 'function') eff.cleanup();
        eff.cleanup = eff.fn();
      }
      this.pendingEffects = [];
    }
  };
  return state;
});

vi.mock('react', () => ({
  useRef: (initial: unknown) => {
    const idx = reactHarness.refIdx++;
    if (!reactHarness.refs[idx]) {
      reactHarness.refs[idx] = { current: initial };
    }
    return reactHarness.refs[idx];
  },
  useState: (initial: unknown) => {
    const idx = reactHarness.stateIdx++;
    if (!reactHarness.states[idx]) {
      const value = typeof initial === 'function' ? (initial as () => unknown)() : initial;
      reactHarness.states[idx] = { value };
    }
    const slot = reactHarness.states[idx]!;
    const setState = (next: unknown) => {
      slot.value = typeof next === 'function' ? (next as (prev: unknown) => unknown)(slot.value) : next;
    };
    return [slot.value, setState];
  },
  useCallback: (fn: unknown, deps?: unknown[]) => {
    const idx = reactHarness.callbackIdx++;
    const prev = reactHarness.callbacks[idx];
    if (!prev || !reactHarness.depsEqual(prev.deps, deps)) {
      reactHarness.callbacks[idx] = { fn, deps };
    }
    return reactHarness.callbacks[idx]!.fn;
  },
  useMemo: (factory: () => unknown, deps?: unknown[]) => {
    const idx = reactHarness.callbackIdx++;
    const prev = reactHarness.callbacks[idx];
    if (!prev || !reactHarness.depsEqual(prev.deps, deps)) {
      reactHarness.callbacks[idx] = { fn: factory(), deps };
    }
    return reactHarness.callbacks[idx]!.fn;
  },
  useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
    const idx = reactHarness.effectIdx++;
    const prev = reactHarness.effects[idx];
    if (!prev || !reactHarness.depsEqual(prev.deps, deps)) {
      const slot: { fn: () => void | (() => void); deps: unknown[] | undefined; cleanup: void | (() => void) } = {
        fn,
        deps,
        cleanup: prev?.cleanup
      };
      reactHarness.effects[idx] = slot;
      reactHarness.pendingEffects.push(slot);
    }
  }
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
  PluginKernelContext,
  TranscriberLike
} from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore, taskAudioChunkStoreOf } from '../../src/core/taskStore';
import { StudyDeskHomeService } from '../../src/entities/desk/service';
import { writeDistillNote } from '../../src/entities/notes/distillNote';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { StudyStore } from '../../src/entities/store/studyStore';
import {
  ForegroundDistillController,
  ForegroundDistillError,
  PRE_SAMPLE_SEEK_TO_START_TOLERANCE_SECONDS
} from '../../src/main/foregroundDistillController';
import { isPlaybackProbeFresh } from '../../src/main/pollStateGuard';
import {
  handleVideoMcpRoute,
  type VideoMcpContext
} from '../../src/main/videoMcpRoutes';
import {
  canBisectRange,
  normalizeChunkTranscriptSegments,
  runLocalVideoSplit,
  transcribeWavChunked,
  writeAsrChunkWavMetaAtomic
} from '../../src/plugins/video-distill/localSplit';
import {
  parseAsrPartCheckpoints,
  remapSegmentsPreservingFlags,
  serializeAsrPartCheckpoints,
  VideoDistillServiceImpl
} from '../../src/plugins/video-distill/service';
import { verifyVaultCompletionForTask } from '../../src/plugins/video-distill/vaultPublishJournal';
import {
  ensurePausedScript,
  ensurePlayingScript,
  seekAbsoluteScript,
  setRateScript
} from '../../src/plugins/web-capture/index';
import { useCourseAudio } from '../../src/renderer/src/features/audio/useCourseAudio';
import type { PlaybackState } from '../../src/shared/ipc';
import { checkDistillCompletion, evaluatePartialAsrRescue } from '../../src/shared/tasks';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'studydesk-v0711-astra-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeWavBuffer(durationSeconds = 10, sampleRate = 16_000): Buffer {
  const sampleCount = Math.max(1, Math.round(durationSeconds * sampleRate));
  const dataSize = sampleCount * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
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
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < sampleCount; i += 1) {
    buf.writeInt16LE(Math.round(Math.sin(i / 20) * 5000), 44 + i * 2);
  }
  return buf;
}

function makePng(width = 64, height = 48, rgb: [number, number, number] = [45, 95, 165]): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      png.data[idx] = (rgb[0] + x) & 255;
      png.data[idx + 1] = (rgb[1] + y) & 255;
      png.data[idx + 2] = rgb[2];
      png.data[idx + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

function createTestEnv(options?: {
  transcribe?: TranscriberLike['transcribe'];
  resolveLocalFallbackProvider?: () => 'local-whisper' | 'macos-speech' | null;
}) {
  const rootDir = makeTempDir();
  const userDataDir = path.join(rootDir, 'userData');
  const storeRoot = path.join(rootDir, 'store');
  const vaultRoot = path.join(rootDir, 'vault');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(storeRoot, { recursive: true });
  fs.mkdirSync(vaultRoot, { recursive: true });
  const dbPath = path.join(storeRoot, 'studydesk.db');
  const store = new StudyStore(storeRoot);
  store.init();
  const tasks = new TaskStore(dbPath);
  tasks.init();
  const desk = new StudyDeskHomeService({
    dbPath,
    vaultRoot: () => vaultRoot,
    backfillOnInit: false
  });
  desk.init();
  const vault = new NotesVault(vaultRoot);
  vault.init();
  const events = new EventBus();
  const routes = new PluginRouteRegistry();
  const transcriber: TranscriberLike = {
    name: 'mock-asr',
    transcribe:
      options?.transcribe ??
      (async () => ({
        ok: true,
        segments: [{ time: 0.5, to: 1.5, text: 'demo' }],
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
    log: () => undefined
  };
  const service = new VideoDistillServiceImpl({
    scenePollMs: 60_000,
    finalChunkGraceMs: 20,
    ...(options?.resolveLocalFallbackProvider
      ? { resolveLocalFallbackProvider: options.resolveLocalFallbackProvider }
      : {})
  });
  service.setContext(ctx);
  return {
    rootDir,
    dbPath,
    store,
    tasks,
    desk,
    vault,
    ctx,
    service,
    cleanup: async () => {
      await service.stopWebDistill().catch(() => undefined);
      tasks.close();
      desk.close();
      store.close();
    }
  };
}

function makePlayback(overrides?: Partial<PlaybackState>): PlaybackState {
  return {
    found: true,
    currentTime: 90,
    duration: 240,
    paused: true,
    ended: false,
    error: null,
    playbackRate: 1,
    seeking: false,
    readyState: 4,
    elementMuted: false,
    mediaKey: 'douyin:A',
    videoId: 'A',
    media: {
      platform: 'douyin',
      isFeedEntry: false,
      videoId: 'A',
      singleVideoUrl: 'https://www.douyin.com/video/A',
      title: 'Video A',
      author: 'Teacher',
      titleSource: 'dom',
      titleVerified: true,
      identityConflict: false,
      src: 'https://cdn.example/a.mp4',
      durationSeconds: 240,
      ended: false,
      mediaKey: 'douyin:A',
      stable: true,
      videoToken: '1:abc:240:A',
      visibleFraction: 1,
      pageUrl: 'https://www.douyin.com/video/A',
      anchorSeconds: 90,
      paused: true
    },
    ...overrides
  };
}

function runScriptWithMockDom(
  script: string,
  mediaOverride: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const video = {
    currentTime: 50,
    duration: 120,
    paused: true,
    ended: false,
    seeking: false,
    readyState: 4,
    playbackRate: 1,
    defaultPlaybackRate: 1,
    seekable: { length: 1, start: () => 0, end: () => 120 },
    getBoundingClientRect: () => ({ width: 800, height: 450, top: 0, left: 0, right: 800, bottom: 450 }),
    play: async () => {
      video.paused = false;
    },
    pause: () => {
      video.paused = true;
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined
  };
  const win = {
    innerWidth: 1280,
    innerHeight: 720,
    location: { href: 'https://www.douyin.com/video/A', pathname: '/video/A', search: '', hash: '' },
    document: {
      querySelectorAll: (sel: string) => (sel === 'video' ? [video] : []),
      querySelector: () => null,
      title: 'Douyin',
      body: null
    },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
  };
  const sandbox = {
    window: win,
    document: win.document,
    location: win.location,
    URL,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: win.requestAnimationFrame,
    __sdMediaOverride: mediaOverride
  };
  // Patch the generated script's __sdMediaIdentity return value to deterministically
  // inject a same-key identityConflict=true payload (URL=A, DOM=B).
  const patched = script.replace(
    /function __sdMediaIdentity\([^)]*\)\s*\{/,
    'function __sdMediaIdentity() { return globalThis.__sdMediaOverride;'
  );
  return Promise.resolve(vm.runInNewContext(patched, sandbox) as Record<string, unknown>);
}

afterEach(() => {
  commandMockState.handler = null;
  reactHarness.reset();
  vi.unstubAllGlobals();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('StudyDesk v0.7.11 Astra High Closure (4 P1 + 7 P2)', () => {
  it('P1-1: useCourseAudio preserves 48,000 pending clean PCM samples in final flush when autoCapture stops (Effect #1 -> Effect #2 order)', async () => {
    const submitted: Array<Record<string, unknown>> = [];
    vi.stubGlobal('window', {
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      studydesk: {
        submitDistillAudioChunk: async (payload: Record<string, unknown>) => {
          submitted.push(payload);
          return { ok: true, persisted: true };
        },
        onAudioGrabRequest: () => () => undefined,
        onDistillAudioFlush: () => () => undefined,
        onRequestDistillAudioFlush: () => () => undefined,
        onRequestAudioChunk: () => () => undefined,
        reportAudioState: () => undefined,
        reportAudioCaptureState: () => undefined
      }
    });
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getDisplayMedia: async () => {
          throw new Error('headless-mock');
        }
      }
    });

    const baseOpts = {
      enabled: true,
      courseUrl: 'https://www.douyin.com/video/A',
      playback: makePlayback({ paused: false, currentTime: 25, mediaKey: 'douyin:A' }),
      autoCapture: {
        active: true,
        taskId: 'task-tail-1',
        captureAudio: true,
        captureSessionId: 'sess-tail-1',
        mediaKey: 'douyin:A',
        audioQuarantined: false,
        audioQuarantineEpoch: 2
      }
    };

    // 1. Mount active session
    reactHarness.beginRender();
    useCourseAudio(baseOpts);
    reactHarness.flushEffectsInOrder();

    // Locate sessionChunksRef (Float32Array[]), sessionSamplesRef (0), sessionTaskIdRef ('task-tail-1')
    const sessionChunksIdx = reactHarness.refs.findIndex(
      (r, idx) =>
        Array.isArray(r.current) &&
        reactHarness.refs[idx + 1]?.current === 0 &&
        reactHarness.refs[idx + 2]?.current === 'task-tail-1'
    );
    expect(sessionChunksIdx).toBeGreaterThanOrEqual(0);
    const sampleBuf = new Float32Array(48_000);
    for (let i = 0; i < sampleBuf.length; i += 1) {
      sampleBuf[i] = Math.sin(i / 30) * 0.25;
    }
    reactHarness.refs[sessionChunksIdx]!.current = [sampleBuf];
    reactHarness.refs[sessionChunksIdx + 1]!.current = 48_000;

    // 2. Auto-stop flips active -> false (quarantine session key becomes null BEFORE Effect #2 runs!)
    reactHarness.beginRender();
    useCourseAudio({
      ...baseOpts,
      autoCapture: {
        active: false,
        taskId: null,
        captureAudio: true,
        captureSessionId: undefined,
        mediaKey: null,
        audioQuarantined: false,
        audioQuarantineEpoch: 0
      }
    });
    reactHarness.flushEffectsInOrder();
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(submitted).toHaveLength(1);
    const finalPacket = submitted[0]!;
    expect(finalPacket.taskId).toBe('task-tail-1');
    expect(finalPacket.captureSessionId).toBe('sess-tail-1');
    expect(finalPacket.quarantineEpoch).toBe(2);
    expect(finalPacket.final).toBe(true);
    expect(finalPacket.durationSeconds).toBeCloseTo(1.0, 2);
    const wav = finalPacket.wav as Uint8Array;
    // 48,000 samples @ 48kHz -> 16,000 samples @ 16kHz -> 32,000 PCM bytes + 44 header = 32,044 bytes
    expect(wav.byteLength).toBe(44 + 16_000 * 2);

    // 2b. Verify quarantined stop (identityConflict=true) drops buffered audio and emits empty final only.
    submitted.length = 0;
    reactHarness.reset();
    reactHarness.beginRender();
    useCourseAudio(baseOpts);
    reactHarness.flushEffectsInOrder();
    const qIdx = reactHarness.refs.findIndex(
      (r, idx) =>
        Array.isArray(r.current) &&
        reactHarness.refs[idx + 1]?.current === 0 &&
        reactHarness.refs[idx + 2]?.current === 'task-tail-1'
    );
    expect(qIdx).toBeGreaterThanOrEqual(0);
    reactHarness.refs[qIdx]!.current = [sampleBuf];
    reactHarness.refs[qIdx + 1]!.current = 48_000;
    reactHarness.beginRender();
    useCourseAudio({
      ...baseOpts,
      playback: makePlayback({
        paused: false,
        currentTime: 26,
        mediaKey: 'douyin:A',
        media: { ...makePlayback().media!, observedDomVideoId: 'B', identityConflict: true }
      }),
      autoCapture: {
        active: false,
        taskId: null,
        captureAudio: true,
        captureSessionId: undefined,
        mediaKey: null,
        audioQuarantined: false,
        audioQuarantineEpoch: 0
      }
    });
    reactHarness.flushEffectsInOrder();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(submitted).toHaveLength(1);
    expect((submitted[0]!.wav as Uint8Array).byteLength).toBe(0);
    expect(submitted[0]!.final).toBe(true);

    // 3. Also verify service rejects non-integer / negative quarantineEpoch instead of Math.floor(0.5) -> 0
    const env = createTestEnv();
    try {
      const started = await env.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: 'https://www.douyin.com/video/A',
          mediaKey: 'douyin:A',
          captureAudio: true
        },
        async () => ({
          png: makePng(),
          width: 64,
          height: 48,
          anchorSeconds: 1,
          courseUrl: 'https://www.douyin.com/video/A',
          courseTitle: 'Demo',
          durationSeconds: 120
        })
      );
      expect(started.ok).toBe(true);
      const state = env.service.getAutoCaptureState();
      const nonIntRes = await env.service.ingestAudioChunk({
        taskId: started.task!.id,
        captureSessionId: state.captureSessionId,
        wav: makeWavBuffer(1),
        durationSeconds: 1,
        windowEndSeconds: 1,
        videoStartSeconds: 0,
        videoEndSeconds: 1,
        playbackRate: 1,
        sampleRate: 16_000,
        chunkSeq: 1,
        quarantineEpoch: 0.5,
        final: false
      });
      expect(nonIntRes.ok).toBe(false);
      expect(nonIntRes.error).toContain('非负整数');
    } finally {
      await env.cleanup();
    }
  });

  it('P1-2: pre_sample rejects allow_viewport_fallback, never skips seekToStart on ready-probe timeout, and rejects post-seek drift > 0.15s', async () => {
    const env = createTestEnv();
    try {
      // 1) videoMcpRoutes rejects pre_sample=true + allow_viewport_fallback=true
      const mcpCtx: VideoMcpContext = {
        getDay: () => '2026-12-31',
        settings: () =>
          ({
            distill: { captureAudio: true, contentProfile: 'slides', contentUseAdvanced: false },
            asr: { mode: 'offline', provider: 'local-whisper' }
          }) as unknown as ReturnType<VideoMcpContext['settings']>,
        taskStore: env.tasks as unknown as VideoMcpContext['taskStore'],
        service: env.service as unknown as VideoMcpContext['service'],
        foreground: null,
        desk: env.desk as unknown as VideoMcpContext['desk'],
        notesVault: env.vault,
        notes: {} as VideoMcpContext['notes']
      };
      const routeRes = await handleVideoMcpRoute(mcpCtx, 'POST', '/api/tasks/start-video', {
        mode: 'auto_capture',
        url: 'https://www.douyin.com/video/A',
        pre_sample: true,
        allow_viewport_fallback: true
      });
      expect(routeRes).not.toBeNull();
      expect(routeRes!.status).toBe(400);
      expect((routeRes!.body as { code?: string }).code).toBe('INVALID_ARGUMENT');

      // 2) Ready probe times out (null), then later probe returns 90s: controller MUST abort without calling startWebDistill
      let probeCalls = 0;
      let startCalled = 0;
      let ensurePlayCalled = 0;
      const controllerTimeout = new ForegroundDistillController({
        getService: () =>
          ({
            getAutoCaptureState: () => ({ active: false, taskId: null }),
            startWebDistill: async () => {
              startCalled += 1;
              return { ok: false, error: 'should not be called' };
            }
          }) as unknown as ConstructorParameters<typeof ForegroundDistillController>[0]['getService'] extends () => infer R ? NonNullable<R> : never,
        getTaskStore: () => env.tasks,
        getCurrentCourseUrl: () => 'https://www.douyin.com/video/A',
        ensureWorkbench: async () => ({ ok: true }),
        isCourseViewVisible: () => true,
        navigateCourse: async () => ({ ok: true }),
        probePlayback: async () => {
          probeCalls += 1;
          return probeCalls <= 2 ? null : makePlayback({ currentTime: 90 });
        },
        runWebOp: async (cmd) => {
          if (cmd.op === 'ensure-playing') ensurePlayCalled += 1;
          return { ok: true };
        },
        captureCourseFrame: async () => ({
          png: makePng(),
          width: 64,
          height: 48,
          anchorSeconds: 90,
          courseUrl: 'https://www.douyin.com/video/A',
          courseTitle: 'A',
          durationSeconds: 240
        }),
        getOutputMuted: () => true,
        setOutputMuted: () => true,
        videoReadyTimeoutMs: 25,
        pollIntervalMs: 10,
        sleep: async () => undefined
      });
      await expect(
        controllerTimeout.start({
          url: 'https://www.douyin.com/video/A',
          preSample: true,
          autoPlay: true
        })
      ).rejects.toMatchObject({ code: 'SEEK_TO_START_FAILED' });
      expect(ensurePlayCalled).toBe(0);
      expect(startCalled).toBe(0);

      // 3) seek returns 0, post-seek probe drifted to 1.9s (> 0.15s tolerance) -> MUST reject without ensure-playing/startWebDistill
      let phase: 'ready' | 'postSeek' = 'ready';
      const controllerDrift = new ForegroundDistillController({
        getService: () =>
          ({
            getAutoCaptureState: () => ({ active: false, taskId: null }),
            startWebDistill: async () => {
              startCalled += 1;
              return { ok: false, error: 'should not be called' };
            }
          }) as unknown as ConstructorParameters<typeof ForegroundDistillController>[0]['getService'] extends () => infer R ? NonNullable<R> : never,
        getTaskStore: () => env.tasks,
        getCurrentCourseUrl: () => 'https://www.douyin.com/video/A',
        ensureWorkbench: async () => ({ ok: true }),
        isCourseViewVisible: () => true,
        navigateCourse: async () => ({ ok: true }),
        probePlayback: async () =>
          phase === 'ready'
            ? makePlayback({ currentTime: 90 })
            : makePlayback({ currentTime: 1.9 }),
        seekToStart: async () => {
          phase = 'postSeek';
          return { ok: true, actualTime: 0, mediaKey: 'douyin:A' };
        },
        runWebOp: async (cmd) => {
          if (cmd.op === 'ensure-playing') ensurePlayCalled += 1;
          return { ok: true };
        },
        captureCourseFrame: async () => ({
          png: makePng(),
          width: 64,
          height: 48,
          anchorSeconds: 0,
          courseUrl: 'https://www.douyin.com/video/A',
          courseTitle: 'A',
          durationSeconds: 240
        }),
        getOutputMuted: () => true,
        setOutputMuted: () => true,
        sleep: async () => undefined
      });
      expect(PRE_SAMPLE_SEEK_TO_START_TOLERANCE_SECONDS).toBe(0.15);
      await expect(
        controllerDrift.start({
          url: 'https://www.douyin.com/video/A',
          preSample: true,
          autoPlay: true
        })
      ).rejects.toMatchObject({ code: 'SEEK_TO_START_FAILED' });
      expect(ensurePlayCalled).toBe(0);
      expect(startCalled).toBe(0);
    } finally {
      await env.cleanup();
    }
  });

  it('P1-3: blocks same-key identityConflict in web-capture scripts & continuePreSample, and service checks task ID before reusing active session', async () => {
    const conflictMedia = {
      platform: 'douyin',
      mediaKey: 'douyin:A',
      videoId: 'A',
      observedDomVideoId: 'B',
      identityConflict: true
    };
    const seekConflict = await runScriptWithMockDom(
      seekAbsoluteScript({ seconds: 0, expectedMediaKey: 'douyin:A' }),
      conflictMedia
    );
    expect(seekConflict.ok).toBe(false);
    expect(seekConflict.code).toBe('MEDIA_MISMATCH');

    const playConflict = await runScriptWithMockDom(ensurePlayingScript('douyin:A'), conflictMedia);
    expect(playConflict.ok).toBe(false);
    expect(playConflict.code).toBe('MEDIA_MISMATCH');

    const pauseConflict = await runScriptWithMockDom(ensurePausedScript('douyin:A'), conflictMedia);
    expect(pauseConflict.ok).toBe(false);
    expect(pauseConflict.code).toBe('MEDIA_MISMATCH');

    const rateConflict = await runScriptWithMockDom(setRateScript(1.5, 'douyin:A'), conflictMedia);
    expect(rateConflict.ok).toBe(false);
    expect(rateConflict.code).toBe('MEDIA_MISMATCH');

    const env = createTestEnv();
    try {
      const taskT = env.tasks.createTask({
        kind: 'web_distill',
        status: 'preparing',
        title: 'Pre-sample T',
        subject: 'Math',
        course: 'Algebra',
        lesson: 'L1',
        sourceUrl: 'https://www.douyin.com/video/A',
        localPath: null,
        day: '2026-12-31',
        mediaKey: 'douyin:A',
        preview: {
          phase: 'awaiting_strategy',
          targetSeconds: 20,
          sourceMode: 'auto_capture',
          frameCount: 2,
          transcriptReady: true,
          updatedAt: new Date().toISOString()
        }
      });

      const calls: string[] = [];
      const controller = new ForegroundDistillController({
        getService: () =>
          ({
            getAutoCaptureState: () => ({ active: false, taskId: null }),
            startWebDistill: async () => {
              calls.push('startWebDistill');
              return { ok: false, error: 'must not run' };
            }
          }) as unknown as ConstructorParameters<typeof ForegroundDistillController>[0]['getService'] extends () => infer R ? NonNullable<R> : never,
        getTaskStore: () => env.tasks,
        getCurrentCourseUrl: () => 'https://www.douyin.com/video/A',
        ensureWorkbench: async () => ({ ok: true }),
        isCourseViewVisible: () => true,
        navigateCourse: async () => ({ ok: true }),
        probePlayback: async () => {
          const base = makePlayback({ currentTime: 25, mediaKey: 'douyin:A' });
          return {
            ...base,
            media: { ...base.media!, observedDomVideoId: 'B', identityConflict: true }
          };
        },
        seekToStart: async () => {
          calls.push('seekToStart');
          return { ok: true, actualTime: 0 };
        },
        runWebOp: async (cmd) => {
          calls.push(cmd.op);
          return { ok: true };
        },
        captureCourseFrame: async () => ({
          png: makePng(),
          width: 64,
          height: 48,
          anchorSeconds: 0,
          courseUrl: 'https://www.douyin.com/video/A',
          courseTitle: 'A',
          durationSeconds: 240
        }),
        getOutputMuted: () => true,
        setOutputMuted: () => true,
        sleep: async () => undefined
      });
      await expect(
        controller.start({
          url: 'https://www.douyin.com/video/A',
          continueFromPreSampleTaskId: taskT.id,
          autoPlay: true
        })
      ).rejects.toBeInstanceOf(ForegroundDistillError);
      expect(calls).toEqual([]);
      expect(env.tasks.getTask(taskT.id)?.preview?.phase).toBe('awaiting_strategy');

      // Direct service.startWebDistill with active same-URL task U must NOT return U when continuing T!
      const startedU = await env.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: 'https://www.douyin.com/video/A',
          mediaKey: 'douyin:A',
          captureAudio: false
        },
        async () => ({
          png: makePng(),
          width: 64,
          height: 48,
          anchorSeconds: 1,
          courseUrl: 'https://www.douyin.com/video/A',
          courseTitle: 'A',
          durationSeconds: 240
        })
      );
      expect(startedU.ok).toBe(true);
      const taskUId = startedU.task!.id;
      expect(taskUId).not.toBe(taskT.id);

      const continueAttempt = await env.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: 'https://www.douyin.com/video/A',
          mediaKey: 'douyin:A',
          continueFromPreSampleTaskId: taskT.id,
          disallowReplaceActiveSession: true,
          captureAudio: false
        },
        async () => ({
          png: makePng(),
          width: 64,
          height: 48,
          anchorSeconds: 1,
          courseUrl: 'https://www.douyin.com/video/A',
          courseTitle: 'A',
          durationSeconds: 240
        })
      );
      expect(continueAttempt.ok).toBe(false);
      expect(continueAttempt.task?.id).not.toBe(taskUId);
    } finally {
      await env.cleanup();
    }
  });

  it('P1-4: silent ok+[] chunks and zero-evidence tasks are never rescuable for write or completion', () => {
    const env = createTestEnv();
    try {
      const packId = 'b'.repeat(32);
      const silentTask = env.tasks.createTask({
        kind: 'local_video',
        status: 'failed',
        packId,
        title: '静音空任务',
        subject: 'CS',
        course: 'Silent',
        lesson: 'L1',
        sourceUrl: 'file:///tmp/silent.mp4',
        localPath: '/tmp/silent.mp4',
        day: '2026-12-31',
        frameCount: 0,
        segmentCount: 0,
        audioChunkCount: 2,
        failedAudioChunks: 1,
        pendingAudioChunks: 0
      });
      const silentChunks = [
        { status: 'ok', segments: [] },
        { status: 'failed', segments: [] }
      ];
      expect(evaluatePartialAsrRescue(silentTask, silentChunks)).toEqual({
        rescuable: false,
        summary: { frameCount: 0, transcribedChunkCount: 0, failedChunkCount: 1, totalChunkCount: 2 }
      });
      expect(
        evaluatePartialAsrRescue(silentTask, [
          { status: 'ok', segments: [{ time: 0.5, text: '   ' }] },
          { status: 'failed', segments: [] }
        ]).rescuable
      ).toBe(false);
      // Missing chunk rows must NOT infer 1/2 from total - failed - pending when segmentCount === 0!
      expect(evaluatePartialAsrRescue(silentTask, null)).toEqual({
        rescuable: false,
        summary: { frameCount: 0, transcribedChunkCount: 0, failedChunkCount: 1, totalChunkCount: 2 }
      });
      // Real segmentCount evidence rescues when chunk rows are absent.
      expect(evaluatePartialAsrRescue({ ...silentTask, segmentCount: 4 }, null)).toEqual({
        rescuable: true,
        summary: { frameCount: 0, transcribedChunkCount: 1, failedChunkCount: 1, totalChunkCount: 2 }
      });
      // Write & completion gates both refuse silent empty task even with allowPartialAsr: true
      const writeRes = writeDistillNote(env.vault, silentTask, '## 空', {
        allowPartialAsr: true,
        getTaskAudioChunks: () => silentChunks
      });
      expect(writeRes.ok).toBe(false);
      expect(
        checkDistillCompletion(silentTask, packId, {
          allowPartialAsr: true,
          chunks: silentChunks
        })
      ).not.toBeNull();
      const verifyRes = verifyVaultCompletionForTask({
        vault: env.vault,
        task: silentTask,
        expectedPackId: packId,
        allowPartialAsr: true,
        getTaskAudioChunks: () => silentChunks
      });
      expect(verifyRes.error).not.toBeNull();
    } finally {
      void env.cleanup();
    }
  });

  it('P2-1: supplemental frame SQLite transaction unconditionally rejects keyless local_video tasks', async () => {
    const env = createTestEnv();
    try {
      const localTask = env.tasks.createTask({
        kind: 'local_video',
        status: 'ready_for_agent',
        title: 'Local Keyless',
        subject: 'Math',
        course: 'Calc',
        lesson: 'L1',
        sourceUrl: 'file:///tmp/calc.mp4',
        localPath: '/tmp/calc.mp4',
        day: '2026-12-31',
        frameCount: 0
      });
      const txResult = env.tasks.insertSupplementalCardAndIncrementTask({
        taskId: localTask.id,
        card: {
          id: 'tx-bypass-attempt',
          day: '2026-12-31',
          created: new Date().toISOString(),
          course: 'Calc',
          courseUrl: 'file:///tmp/calc.mp4',
          anchor: '00:05',
          anchorSeconds: 5,
          image: 'assets/2026-12-31/tx-bypass-attempt.jpg',
          width: 64,
          height: 48,
          note: 'no key',
          durationSeconds: 120
        }
      });
      expect(txResult.ok).toBe(false);
      if (!txResult.ok) expect(txResult.code).toBe('MEDIA_MISMATCH');
      expect(env.tasks.getTask(localTask.id)?.frameCount).toBe(0);
      expect(env.store.readCardWithMeta('tx-bypass-attempt')).toBeNull();
      // Even passing requireMediaMatchForLocal: false at runtime cannot bypass!
      const runtimeBypass = (env.tasks.insertSupplementalCardAndIncrementTask as unknown as (
        input: Record<string, unknown>
      ) => { ok: boolean; code?: string })({
        taskId: localTask.id,
        requireMediaMatchForLocal: false,
        card: {
          id: 'tx-bypass-false',
          day: '2026-12-31',
          created: new Date().toISOString(),
          course: 'Calc',
          courseUrl: 'file:///tmp/calc.mp4',
          anchor: '00:06',
          anchorSeconds: 6,
          image: 'assets/2026-12-31/tx-bypass-false.jpg',
          width: 64,
          height: 48,
          note: 'false flag',
          durationSeconds: 120
        }
      });
      expect(runtimeBypass.ok).toBe(false);
      expect(runtimeBypass.code).toBe('MEDIA_MISMATCH');
    } finally {
      await env.cleanup();
    }
  });

  it('P2-2: isPlaybackProbeFresh rejects URL changes, WebContents replacement, and A->B->A navigation generation bumps', () => {
    const wc1 = { id: 1 };
    const wc2 = { id: 2 };
    expect(
      isPlaybackProbeFresh(
        { wc: wc1, url: 'https://www.douyin.com/video/A', navigationGeneration: 3 },
        { wc: wc1, url: 'https://www.douyin.com/video/A', navigationGeneration: 3 }
      )
    ).toBe(true);
    expect(
      isPlaybackProbeFresh(
        { wc: wc1, url: 'https://www.douyin.com/video/A', navigationGeneration: 3 },
        { wc: wc1, url: 'https://www.douyin.com/video/B', navigationGeneration: 3 }
      )
    ).toBe(false);
    expect(
      isPlaybackProbeFresh(
        { wc: wc1, url: 'https://www.douyin.com/video/A', navigationGeneration: 3 },
        { wc: wc1, url: 'https://www.douyin.com/video/A', navigationGeneration: 5 }
      )
    ).toBe(false);
    expect(
      isPlaybackProbeFresh(
        { wc: wc1, url: 'https://www.douyin.com/video/A', navigationGeneration: 3 },
        { wc: wc2, url: 'https://www.douyin.com/video/A', navigationGeneration: 3 }
      )
    ).toBe(false);
  });

  it('P2-3 & P2-4: bisection enforces both halves >= 15s and depth <= 2, and web offline audio enforces [start, end) half-open leaf bounds', async () => {
    expect(canBisectRange(0, 60, 30, 0)).toBe(true);
    expect(canBisectRange(0, 30, 15, 1)).toBe(true);
    expect(canBisectRange(0, 30, 15, 2)).toBe(false);
    expect(canBisectRange(0, 57, 28.5, 0)).toBe(true);
    expect(canBisectRange(0, 28.5, 14.25, 1)).toBe(false);
    expect(canBisectRange(0, 21, 10.5, 0)).toBe(false);

    const wavDir = makeTempDir('studydesk-p234-');
    const wav60 = path.join(wavDir, 'clip-60.wav');
    const wav21 = path.join(wavDir, 'clip-21.wav');
    fs.writeFileSync(wav60, makeWavBuffer(60));
    fs.writeFileSync(wav21, makeWavBuffer(21));

    commandMockState.handler = async (_cmd, args) => {
      const outPath = args[args.length - 1]!;
      const ssIdx = args.indexOf('-ss');
      const toIdx = args.indexOf('-to');
      const s = ssIdx >= 0 ? Number(args[ssIdx + 1]) : 0;
      const e = toIdx >= 0 ? Number(args[toIdx + 1]) : s + 15;
      fs.writeFileSync(outPath, makeWavBuffer(Math.max(1, e - s)));
      return { stdout: '', stderr: '' };
    };

    // P2-3: 21s timeout never splits to 10.5s
    const calls21: number[] = [];
    const env21 = createTestEnv({
      transcribe: async (audioPath) => {
        const dur = (fs.readFileSync(audioPath).length - 44) / (16_000 * 2);
        calls21.push(Number(dur.toFixed(2)));
        return {
          ok: false,
          error: 'timeout',
          engine: 'openai-api',
          errorKind: 'timeout',
          timedOut: true
        };
      }
    });
    try {
      await transcribeWavChunked(env21.ctx, wav21, {
        course: 'Test',
        provider: 'openai-api',
        maxChunkSeconds: 60
      });
      expect(calls21).toEqual([21]);
    } finally {
      await env21.cleanup();
    }

    // P2-4: enforcePhysicalBounds=false (web offline audio) with 60s -> 4x15s,
    // every leaf returns [0.5s, 15.5s]; result MUST have exact 4 starts (0.5, 15.5, 30.5, 45.5), NO duplicates, NO 60.5!
    const envBounds = createTestEnv({
      transcribe: async (audioPath) => {
        const dur = (fs.readFileSync(audioPath).length - 44) / (16_000 * 2);
        if (dur > 18) {
          return {
            ok: false,
            error: 'timeout',
            engine: 'openai-api',
            errorKind: 'timeout',
            timedOut: true
          };
        }
        return {
          ok: true,
          segments: [
            { time: 0.5, to: 1.5, text: 'inside' },
            { time: 15.5, to: 16.5, text: 'overflow' }
          ],
          engine: 'openai-api',
          detail: 'openai-api · whisper-1'
        };
      }
    });
    try {
      const outcome = await transcribeWavChunked(envBounds.ctx, wav60, {
        course: 'Test',
        provider: 'openai-api',
        maxChunkSeconds: 60,
        enforcePhysicalBounds: false
      });
      expect(outcome.failedChunks).toBe(0);
      expect(outcome.segments.map((s) => s.time)).toEqual([0.5, 15.5, 30.5, 45.5]);
    } finally {
      await envBounds.cleanup();
    }
  });

  it('P2-5: aggregates failure counts by stable chunkId and persists untruncated stats independently of coverage_note truncation', async () => {
    const callByPath = new Map<string, number>();
    const env = createTestEnv({
      transcribe: async (audioPath) => {
        const base = path.basename(audioPath);
        const count = (callByPath.get(base) ?? 0) + 1;
        callByPath.set(base, count);
        if (base.includes('fail-timeout')) {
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
          error: 'ASR API 返回 HTTP 500：boom',
          engine: 'openai-api',
          errorKind: 'http-5xx',
          timedOut: false
        };
      }
    });
    try {
      const task = env.tasks.createTask({
        kind: 'local_video',
        status: 'failed',
        title: 'Multi Chunk One Card',
        subject: 'CS',
        course: 'OS',
        lesson: 'L1',
        sourceUrl: 'file:///tmp/os.mp4',
        localPath: null,
        day: '2026-12-31',
        asrMode: 'offline',
        asrProvider: 'openai-api',
        coverageNote: '已录制 120s'
      });
      const wavA = env.store.writeAudio('2026-12-31', 'fail-timeout-0', makeWavBuffer(10), 'wav');
      const wavB = env.store.writeAudio('2026-12-31', 'fail-500-1', makeWavBuffer(10), 'wav');
      writeAsrChunkWavMetaAtomic(env.store.resolveAsset(wavA), {
        taskId: task.id,
        cardId: 'card-A',
        rawDurationSeconds: 10,
        videoStartSeconds: 0,
        videoEndSeconds: 10
      });
      writeAsrChunkWavMetaAtomic(env.store.resolveAsset(wavB), {
        taskId: task.id,
        cardId: 'card-A',
        rawDurationSeconds: 10,
        videoStartSeconds: 10,
        videoEndSeconds: 20
      });
      env.store.saveCard({
        id: 'card-A',
        day: '2026-12-31',
        created: new Date().toISOString(),
        source: 'local',
        track: 'distill',
        course: 'OS',
        courseUrl: 'file:///tmp/os.mp4',
        anchorSeconds: 0,
        image: 'assets/2026-12-31/card-A.png',
        png: makePng(),
        audio: wavA,
        captions: [],
        transcript: [],
        note: 'frame',
        width: 64,
        height: 48,
        taskId: task.id
      });
      const chunkStore = taskAudioChunkStoreOf(env.tasks)!;
      const chunk1 = chunkStore.recordAudioChunk({
        taskId: task.id,
        cardId: 'card-A',
        chunkIndex: 0,
        chunkSeq: 0,
        audioRelPath: wavA,
        startSec: 0,
        endSec: 10,
        playbackRate: 1,
        asrProvider: 'openai-api',
        status: 'failed',
        segments: [],
        error: 'init',
        source: 'local-video-split'
      });
      const chunk2 = chunkStore.recordAudioChunk({
        taskId: task.id,
        cardId: 'card-A',
        chunkIndex: 1,
        chunkSeq: 1,
        audioRelPath: wavB,
        startSec: 10,
        endSec: 20,
        playbackRate: 1,
        asrProvider: 'openai-api',
        status: 'failed',
        segments: [],
        error: 'init',
        source: 'local-video-split'
      });

      for (let i = 0; i < 3; i += 1) {
        await env.service.runOfflineAsr(task.id);
      }
      const updated = env.tasks.getTask(task.id)!;
      expect(updated.coverageNote).toContain(`${chunk1.id} ×3（3×timeout）`);
      expect(updated.coverageNote).toContain(`${chunk2.id} ×3（3×http500）`);
      expect(updated.coverageNote).not.toContain('card-A ×6');

      // Add 10 more failing chunks so coverage_note truncates display, then verify round 2 keeps ALL 12 chunks intact in asrErrorStatsJson!
      const extraIds: string[] = [];
      for (let j = 2; j < 12; j += 1) {
        const w = env.store.writeAudio('2026-12-31', `fail-500-extra-${j}`, makeWavBuffer(5), 'wav');
        writeAsrChunkWavMetaAtomic(env.store.resolveAsset(w), {
          taskId: task.id,
          cardId: 'card-A',
          rawDurationSeconds: 5,
          videoStartSeconds: j * 5,
          videoEndSeconds: (j + 1) * 5
        });
        const rec = chunkStore.recordAudioChunk({
          taskId: task.id,
          cardId: 'card-A',
          chunkIndex: j,
          chunkSeq: j,
          audioRelPath: w,
          startSec: j * 5,
          endSec: (j + 1) * 5,
          playbackRate: 1,
          asrProvider: 'openai-api',
          status: 'failed',
          segments: [],
          error: 'init',
          source: 'local-video-split'
        });
        extraIds.push(rec.id);
      }
      await env.service.runOfflineAsr(task.id);
      await env.service.runOfflineAsr(task.id);
      const afterMany = env.tasks.getTask(task.id)!;
      expect(afterMany.coverageNote.length).toBeLessThanOrEqual(600);
      expect(afterMany.coverageNote).toContain('另有');
      const persisted = JSON.parse(afterMany.asrErrorStatsJson ?? '{}') as Record<
        string,
        { total: number; kinds: Record<string, number> }
      >;
      expect(persisted[chunk1.id]?.total).toBe(5);
      expect(persisted[chunk2.id]?.total).toBe(5);
      for (const extraId of extraIds) {
        expect(persisted[extraId]?.total).toBe(2);
        expect(persisted[extraId]?.kinds.http500).toBe(2);
      }
    } finally {
      await env.cleanup();
    }
  });

  it('P2-6: writeAsrChunkWavMetaAtomic retries and fails cleanly when sidecar cannot be written (directory collision)', () => {
    const dir = makeTempDir('studydesk-p26-');
    const wavPath = path.join(dir, 'chunk.wav');
    fs.writeFileSync(wavPath, makeWavBuffer(5));
    // Place a directory at `<wav>.meta.json` so renameSync fails on both attempts.
    fs.mkdirSync(`${wavPath}.meta.json`);
    const ok = writeAsrChunkWavMetaAtomic(wavPath, {
      taskId: 't1',
      cardId: 'c1',
      rawDurationSeconds: 5,
      videoStartSeconds: 0,
      videoEndSeconds: 5
    });
    expect(ok).toBe(false);
    // Ensure no leftover .tmp-meta-* files remain.
    expect(fs.readdirSync(dir).filter((f) => f.startsWith('.tmp-meta-'))).toEqual([]);
  });

  it('P2-6b: runLocalVideoSplit backfills owning cardId onto independent multi-chunk sidecars', async () => {
    const env = createTestEnv();
    try {
      const videoPath = path.join(env.rootDir, 'lesson-120s.mp4');
      fs.writeFileSync(videoPath, 'fake-mp4');
      const samplePng = makePng(64, 48, [30, 120, 200]);
      commandMockState.handler = async (cmd, args) => {
        if (cmd.includes('ffprobe')) {
          return {
            stdout: JSON.stringify({
              format: { duration: '120' },
              streams: [
                { codec_type: 'video', width: 64, height: 48, duration: '120' },
                { codec_type: 'audio', duration: '120' }
              ]
            }),
            stderr: ''
          };
        }
        const outPath = args[args.length - 1]!;
        if (outPath.endsWith('.wav')) {
          const ssIdx = args.indexOf('-ss');
          const toIdx = args.indexOf('-to');
          const s = ssIdx >= 0 ? Number(args[ssIdx + 1]) : 0;
          const e = toIdx >= 0 ? Number(args[toIdx + 1]) : 120;
          fs.writeFileSync(outPath, makeWavBuffer(Math.max(1, e - s)));
          return { stdout: '', stderr: '' };
        }
        if (outPath.includes('%')) {
          const frameDir = path.dirname(outPath);
          fs.mkdirSync(frameDir, { recursive: true });
          fs.writeFileSync(path.join(frameDir, 'frame-0001.png'), samplePng);
          return { stdout: '', stderr: 'pts_time:0.0' };
        }
        if (outPath.endsWith('.png') || outPath.endsWith('.jpg')) {
          fs.writeFileSync(outPath, samplePng);
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      };
      const task = env.tasks.createTask({
        kind: 'local_video',
        status: 'preparing',
        title: 'Multi-chunk sidecar',
        subject: 'CS',
        course: 'Net',
        lesson: 'L1',
        sourceUrl: `file://${videoPath}`,
        localPath: videoPath,
        day: '2026-12-31',
        asrMode: 'offline',
        asrProvider: 'openai-api'
      });
      await runLocalVideoSplit({
        ctx: env.ctx,
        task,
        filePath: videoPath,
        sourceUrl: `file://${videoPath}`,
        day: '2026-12-31',
        title: 'Multi-chunk sidecar',
        subject: 'CS',
        course: 'Net',
        lesson: 'L1',
        frameMode: 'interval',
        intervalSeconds: 300,
        runAsr: false,
        asrMode: 'offline',
        asrProvider: 'openai-api',
        captureAudio: true
      });
      const rows = taskAudioChunkStoreOf(env.tasks)!.listAudioChunks(task.id);
      expect(rows.length).toBeGreaterThanOrEqual(2);
      const uniqueCardIds = new Set(rows.map((r) => r.cardId).filter(Boolean));
      expect(uniqueCardIds.size).toBe(1);
      const ownerCardId = [...uniqueCardIds][0]!;
      for (const row of rows) {
        expect(row.audioRelPath).toBeTruthy();
        const metaAbs = `${env.store.resolveAsset(row.audioRelPath)}.meta.json`;
        expect(fs.existsSync(metaAbs)).toBe(true);
        const meta = JSON.parse(fs.readFileSync(metaAbs, 'utf8')) as { cardId?: string; taskId?: string };
        expect(meta.taskId).toBe(task.id);
        expect(meta.cardId).toBe(ownerCardId);
      }
    } finally {
      await env.cleanup();
    }
  });

  it('P2-7: preserves actual fallback execution engine in outcome.source, segment.source/fallback_engine, normalize, remap, and checkpoint round-trip', async () => {
    const wavDir = makeTempDir('studydesk-p27-');
    const wav16 = path.join(wavDir, 'clip-16.wav');
    fs.writeFileSync(wav16, makeWavBuffer(16));
    const env = createTestEnv({
      resolveLocalFallbackProvider: () => 'local-whisper',
      transcribe: async (_audioPath, context) => {
        const provider = (context as { provider?: string } | undefined)?.provider;
        if (provider === 'openai-api') {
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
          segments: [{ time: 0.5, to: 1.5, text: '本地兜底句子' }],
          engine: 'whisper-cli',
          detail: 'local-whisper · small'
        };
      }
    });
    try {
      const outcome = await transcribeWavChunked(env.ctx, wav16, {
        course: 'Test',
        provider: 'openai-api',
        resolveLocalFallbackProvider: () => 'local-whisper'
      });
      expect(outcome.failedChunks).toBe(0);
      expect(outcome.source).toBe('local-whisper');
      expect(outcome.fallbackEngines).toEqual(['local-whisper']);
      expect(outcome.segments[0]?.fallback_engine).toBe('local-whisper');
      expect(outcome.segments[0]?.source).toBe('local-whisper');

      // normalizeChunkTranscriptSegments retains fallback_engine & source
      const normalized = normalizeChunkTranscriptSegments(outcome.segments, {
        chunkStartSec: 10,
        chunkEndSec: 30
      });
      expect(normalized[0]?.fallback_engine).toBe('local-whisper');
      expect(normalized[0]?.source).toBe('local-whisper');

      // remapSegmentsPreservingFlags retains to, source, precision, fallback_engine
      const remapped = remapSegmentsPreservingFlags(
        [{ time: 1, to: 2, text: 'hi', source: 'local-whisper', precision: 'exact', fallback_engine: 'local-whisper' }],
        { playbackRate: 1.5, normalizedTo1x: false }
      );
      expect(remapped[0]?.fallback_engine).toBe('local-whisper');
      expect(remapped[0]?.source).toBe('local-whisper');
      expect(remapped[0]?.precision).toBe('exact');
      expect(remapped[0]?.to).toBe(3);

      // asr_parts_json serialize -> parse round-trip retains fallbackEngine + per-segment fallback_engine/source
      const meta = { provider: 'openai-api' as const, audioIdentity: 'sha256:abc', configFingerprint: 'fp1' };
      const serialized = serializeAsrPartCheckpoints(outcome.partCheckpoints, meta);
      expect(serialized).toBeTruthy();
      const parsed = parseAsrPartCheckpoints(serialized, meta);
      expect(parsed.invalidated).toBe(false);
      expect(parsed.checkpoints[0]?.fallbackEngine).toBe('local-whisper');
      expect(parsed.checkpoints[0]?.segments[0]?.fallback_engine).toBe('local-whisper');
      expect(parsed.checkpoints[0]?.segments[0]?.source).toBe('local-whisper');
    } finally {
      await env.cleanup();
    }
  });

  it('P2-4 regression: resuming legacy asr_parts_json sub-chunks filters out-of-bounds segments to [startSec, endSec)', async () => {
    const wavDir = makeTempDir('studydesk-p24-legacy-cp-');
    const wav60 = path.join(wavDir, 'web-60.wav');
    fs.writeFileSync(wav60, makeWavBuffer(60));
    commandMockState.handler = async (_cmd, args) => {
      const outPath = args[args.length - 1]!;
      const ssIdx = args.indexOf('-ss');
      const toIdx = args.indexOf('-to');
      const s = ssIdx >= 0 ? Number(args[ssIdx + 1]) : 0;
      const e = toIdx >= 0 ? Number(args[toIdx + 1]) : s + 15;
      fs.writeFileSync(outPath, makeWavBuffer(Math.max(1, e - s)));
      return { stdout: '', stderr: '' };
    };
    const transcribedCalls: number[] = [];
    const env = createTestEnv({
      transcribe: async (audioPath) => {
        const dur = (fs.readFileSync(audioPath).length - 44) / (16_000 * 2);
        transcribedCalls.push(Number(dur.toFixed(2)));
        return {
          ok: true,
          segments: [
            { time: 0.5, to: 1.5, text: 'leaf-4-inside' },
            { time: 15.5, to: 16.5, text: 'leaf-4-overflow' }
          ],
          engine: 'openai-api',
          detail: 'openai-api · whisper-1'
        };
      }
    });
    try {
      const outcome = await transcribeWavChunked(env.ctx, wav60, {
        course: 'Test',
        provider: 'openai-api',
        maxChunkSeconds: 60,
        enforcePhysicalBounds: false,
        resumePartCheckpoints: [
          {
            key: '0.0.0',
            parentIndex: 0,
            startSec: 0,
            endSec: 15,
            status: 'ok',
            segments: [
              { time: 0.5, to: 1.5, text: 'leaf-1-inside' },
              { time: 15.5, to: 16.5, text: 'leaf-1-overflow' }
            ],
            error: null
          },
          {
            key: '0.0.1',
            parentIndex: 0,
            startSec: 15,
            endSec: 30,
            status: 'ok',
            segments: [
              { time: 15.5, to: 16.5, text: 'leaf-2-inside' },
              { time: 30.5, to: 31.5, text: 'leaf-2-overflow' }
            ],
            error: null
          },
          {
            key: '0.1.0',
            parentIndex: 0,
            startSec: 30,
            endSec: 45,
            status: 'ok',
            segments: [
              { time: 30.5, to: 31.5, text: 'leaf-3-inside' },
              { time: 45.5, to: 46.5, text: 'leaf-3-overflow' }
            ],
            error: null
          },
          {
            key: '0.1.1',
            parentIndex: 0,
            startSec: 45,
            endSec: 60,
            status: 'failed',
            segments: [],
            error: 'timeout'
          }
        ]
      });
      expect(outcome.failedChunks).toBe(0);
      expect(transcribedCalls).toEqual([15]);
      expect(outcome.segments.map((s) => s.time)).toEqual([0.5, 15.5, 30.5, 45.5]);
      expect(outcome.segments.map((s) => s.text)).toEqual([
        'leaf-1-inside',
        'leaf-2-inside',
        'leaf-3-inside',
        'leaf-4-inside'
      ]);
      // Re-emitted checkpoints for resumed leaves are also trimmed to [startSec, endSec).
      const leaf1 = outcome.partCheckpoints.find((cp) => cp.key === '0.0.0');
      expect(leaf1?.segments.map((s) => s.time)).toEqual([0.5]);
    } finally {
      await env.cleanup();
    }
  });

  it('P2-5 regression: read-card failure paths aggregate by row.id instead of collapsing multiple chunks onto row.cardId', async () => {
    const env = createTestEnv();
    try {
      const task = env.tasks.createTask({
        kind: 'local_video',
        status: 'failed',
        title: 'Read Card Failure Per Chunk',
        subject: 'CS',
        course: 'DB',
        lesson: 'L1',
        sourceUrl: 'file:///tmp/db.mp4',
        localPath: null,
        day: '2026-12-31',
        asrMode: 'offline',
        asrProvider: 'openai-api',
        coverageNote: '已录制 20s'
      });
      const wavA = env.store.writeAudio('2026-12-31', 'readfail-a', makeWavBuffer(10), 'wav');
      const wavB = env.store.writeAudio('2026-12-31', 'readfail-b', makeWavBuffer(10), 'wav');
      writeAsrChunkWavMetaAtomic(env.store.resolveAsset(wavA), {
        taskId: task.id,
        cardId: 'card-A',
        rawDurationSeconds: 10,
        videoStartSeconds: 0,
        videoEndSeconds: 10
      });
      writeAsrChunkWavMetaAtomic(env.store.resolveAsset(wavB), {
        taskId: task.id,
        cardId: 'card-A',
        rawDurationSeconds: 10,
        videoStartSeconds: 10,
        videoEndSeconds: 20
      });
      env.store.saveCard({
        id: 'card-A',
        day: '2026-12-31',
        created: new Date().toISOString(),
        source: 'local',
        track: 'distill',
        course: 'DB',
        courseUrl: 'file:///tmp/db.mp4',
        anchorSeconds: 0,
        image: 'assets/2026-12-31/card-A.png',
        png: makePng(),
        audio: wavA,
        captions: [],
        transcript: [],
        note: 'frame',
        width: 64,
        height: 48,
        taskId: task.id
      });
      const chunkStore = taskAudioChunkStoreOf(env.tasks)!;
      const chunk1 = chunkStore.recordAudioChunk({
        taskId: task.id,
        cardId: 'card-A',
        chunkIndex: 0,
        chunkSeq: 0,
        audioRelPath: wavA,
        startSec: 0,
        endSec: 10,
        playbackRate: 1,
        asrProvider: 'openai-api',
        status: 'failed',
        segments: [],
        error: 'init',
        source: 'local-video-split'
      });
      const chunk2 = chunkStore.recordAudioChunk({
        taskId: task.id,
        cardId: 'card-A',
        chunkIndex: 1,
        chunkSeq: 1,
        audioRelPath: wavB,
        startSec: 10,
        endSec: 20,
        playbackRate: 1,
        asrProvider: 'openai-api',
        status: 'failed',
        segments: [],
        error: 'init',
        source: 'local-video-split'
      });
      // Arm fault injection only once runWorkDir is allocated, so candidate
      // setup succeeds normally. Then throw on:
      //  - chunk 1's initial loop read (first read-failure site)
      //  - chunk 2's verifyPreProvider read (second read-failure site)
      const origMkdtempSync = fs.mkdtempSync.bind(fs);
      let afterRunWorkDir = false;
      vi.spyOn(fs, 'mkdtempSync').mockImplementation((prefix, options) => {
        const created = origMkdtempSync(prefix, options);
        if (String(prefix).includes('asr-run-')) afterRunWorkDir = true;
        return created;
      });
      const origReadCard = env.store.readCardWithMeta.bind(env.store);
      let postWorkDirReads = 0;
      vi.spyOn(env.store, 'readCardWithMeta').mockImplementation((cardId) => {
        if (afterRunWorkDir && cardId === 'card-A') {
          postWorkDirReads += 1;
          // #1 = batchCardAudioRel snapshot before loop
          // #2 = chunk 1 initial read inside loop (throws -> site 1)
          // #3 = chunk 2 initial read inside loop (succeeds)
          // #4 = chunk 2 materializeRetryChunkAudio read (succeeds)
          // #5 = chunk 2 verifyPreProvider read (throws -> site 2)
          if (postWorkDirReads === 2 || postWorkDirReads === 5) {
            throw new Error('SQLITE_BUSY');
          }
        }
        return origReadCard(cardId);
      });
      await env.service.runOfflineAsr(task.id);
      const updated = env.tasks.getTask(task.id)!;
      expect(updated.error).toContain(`${chunk1.id}: 读取卡片失败`);
      expect(updated.error).toContain(`${chunk2.id}: 转写前读取卡片失败`);
      const stats = JSON.parse(updated.asrErrorStatsJson ?? '{}') as Record<
        string,
        { total: number; kinds: Record<string, number> }
      >;
      expect(stats[chunk1.id]?.total).toBe(1);
      expect(stats[chunk2.id]?.total).toBe(1);
      expect(stats['card-A']).toBeUndefined();
      expect(updated.coverageNote).not.toContain('card-A ×2');
    } finally {
      vi.restoreAllMocks();
      await env.cleanup();
    }
  });

  it('P2-7 regression: mixed fallback success (left local-whisper, right failed) keeps request envelope so same-config retry reuses left leaf', async () => {
    commandMockState.handler = async (_cmd, args) => {
      const outPath = args[args.length - 1]!;
      const ssIdx = args.indexOf('-ss');
      const toIdx = args.indexOf('-to');
      const s = ssIdx >= 0 ? Number(args[ssIdx + 1]) : 0;
      const e = toIdx >= 0 ? Number(args[toIdx + 1]) : s + 15;
      fs.writeFileSync(outPath, makeWavBuffer(Math.max(1, e - s)));
      return { stdout: '', stderr: '' };
    };
    let round = 1;
    const round1Calls: string[] = [];
    const round2Calls: string[] = [];
    const env = createTestEnv({
      resolveLocalFallbackProvider: () => 'local-whisper',
      transcribe: async (audioPath, context) => {
        const provider = (context as { provider?: string } | undefined)?.provider ?? 'unknown';
        const base = path.basename(audioPath);
        const dur = Number(((fs.readFileSync(audioPath).length - 44) / (16_000 * 2)).toFixed(1));
        if (round === 1) {
          round1Calls.push(`${provider}:${base}:${dur}`);
          if (dur > 18) {
            return {
              ok: false,
              error: 'OpenAI 兼容 ASR 请求超时（15s）',
              engine: 'openai-api',
              errorKind: 'timeout',
              timedOut: true
            };
          }
          if (base.endsWith('0.0.wav')) {
            if (provider === 'openai-api') {
              return {
                ok: false,
                error: 'OpenAI 兼容 ASR 请求超时（15s）',
                engine: 'openai-api',
                errorKind: 'timeout',
                timedOut: true
              };
            }
            return {
              ok: true,
              segments: [{ time: 0.5, to: 1.5, text: '左片本地兜底' }],
              engine: 'whisper-cli',
              detail: 'local-whisper · small'
            };
          }
          // Right leaf fails on both openai-api and local fallback in round 1.
          return {
            ok: false,
            error: 'OpenAI 兼容 ASR 请求超时（15s）',
            engine: provider,
            errorKind: 'timeout',
            timedOut: true
          };
        }
        round2Calls.push(`${provider}:${base}:${dur}`);
        return {
          ok: true,
          segments: [{ time: 0.5, to: 1.5, text: '右片远端重试成功' }],
          engine: 'openai-api',
          detail: 'openai-api · whisper-1'
        };
      }
    });
    try {
      const task = env.tasks.createTask({
        kind: 'local_video',
        status: 'failed',
        title: 'Mixed Fallback Resume',
        subject: 'CS',
        course: 'Algo',
        lesson: 'L1',
        sourceUrl: 'file:///tmp/algo.mp4',
        localPath: null,
        day: '2026-12-31',
        asrMode: 'offline',
        asrProvider: 'openai-api',
        coverageNote: '已录制 30s'
      });
      const wav30 = env.store.writeAudio('2026-12-31', 'mixed-30s', makeWavBuffer(30), 'wav');
      writeAsrChunkWavMetaAtomic(env.store.resolveAsset(wav30), {
        taskId: task.id,
        cardId: 'card-M',
        rawDurationSeconds: 30,
        videoStartSeconds: 0,
        videoEndSeconds: 30
      });
      env.store.saveCard({
        id: 'card-M',
        day: '2026-12-31',
        created: new Date().toISOString(),
        source: 'local',
        track: 'distill',
        course: 'Algo',
        courseUrl: 'file:///tmp/algo.mp4',
        anchorSeconds: 0,
        image: 'assets/2026-12-31/card-M.png',
        png: makePng(),
        audio: wav30,
        captions: [],
        transcript: [],
        note: 'frame',
        width: 64,
        height: 48,
        taskId: task.id
      });
      const chunkStore = taskAudioChunkStoreOf(env.tasks)!;
      const chunk = chunkStore.recordAudioChunk({
        taskId: task.id,
        cardId: 'card-M',
        chunkIndex: 0,
        chunkSeq: 0,
        audioRelPath: wav30,
        startSec: 0,
        endSec: 30,
        playbackRate: 1,
        asrProvider: 'openai-api',
        status: 'failed',
        segments: [],
        error: 'init',
        source: 'local-video-split'
      });

      const res1 = await env.service.runOfflineAsr(task.id);
      expect(res1.ok).toBe(false);
      expect(round1Calls.length).toBeGreaterThanOrEqual(4);
      const afterRound1 = chunkStore.listAudioChunks(task.id).find((r) => r.id === chunk.id)!;
      expect(afterRound1.asrPartsJson).toBeTruthy();
      const rawEnvelope = JSON.parse(afterRound1.asrPartsJson!) as {
        v: number;
        provider: string;
        checkpoints: Array<{
          key: string;
          status: string;
          fallbackEngine?: string;
          segments: Array<{ source?: string; fallback_engine?: string }>;
        }>;
      };
      // Outer envelope matches REQUEST provider (openai-api), while left leaf preserves local-whisper.
      expect(rawEnvelope.v).toBe(2);
      expect(rawEnvelope.provider).toBe('openai-api');
      const leftCp = rawEnvelope.checkpoints.find((cp) => cp.key === '0.0');
      expect(leftCp?.status).toBe('ok');
      expect(leftCp?.fallbackEngine).toBe('local-whisper');
      expect(leftCp?.segments[0]?.source).toBe('local-whisper');
      expect(leftCp?.segments[0]?.fallback_engine).toBe('local-whisper');

      // Retry with the exact same openai-api config: MUST reuse left leaf (0.0) and only call right leaf (0.1).
      round = 2;
      const res2 = await env.service.runOfflineAsr(task.id);
      expect(res2.ok).toBe(true);
      expect(round2Calls).toHaveLength(1);
      expect(round2Calls[0]).toContain('openai-api:asr-leaf-0.1.wav:15');
      const afterRound2 = chunkStore.listAudioChunks(task.id).find((r) => r.id === chunk.id)!;
      expect(afterRound2.status).toBe('ok');
      expect(afterRound2.segments.map((s) => s.text)).toEqual(['左片本地兜底', '右片远端重试成功']);
      expect(afterRound2.segments[0]?.source).toBe('local-whisper');
      expect(afterRound2.segments[0]?.fallback_engine).toBe('local-whisper');
      expect(afterRound2.segments[1]?.source).toBeUndefined();
      expect(afterRound2.segments[1]?.fallback_engine).toBeUndefined();
    } finally {
      await env.cleanup();
    }
  });
});
