import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TaskStore } from '../../src/core/taskStore';
import { EventBus } from '../../src/core/eventBus';
import { StudyStore } from '../../src/entities/store/studyStore';
import type { PluginKernelContext } from '../../src/core/contracts';
import type { BackgroundCaptureIntent } from '../../src/main/shellSecurityPolicy';
import {
  BackgroundWebPrepareHost,
  isEquivalentInitialLessonLanding,
  type BgHiddenWindowHandle,
  type BgPageProbeResult,
  type BgRecorderBridge
} from '../../src/main/bgRecorder/host';
import { encodeChunksTo16kMonoWav } from '../../src/main/bgRecorder/protocol';
import { BG_IDENTITY_CHECK_SCRIPT, BG_PAGE_PROBE_SCRIPT } from '../../src/main/bgRecorder/probe';
import { PrepareQueueScheduler } from '../../src/plugins/video-distill/prepareQueue';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import { computeContinuousAudioCoveredEnd } from '../../src/plugins/video-distill/timelineAudio';
import { readWavInfo } from '../../src/plugins/transcriber/audioConvert';
import {
  buildMediaKey,
  normalizeMediaIdentity,
  platformVideoIdFromUrl,
  stableMediaKeyFromUrl
} from '../../src/shared/mediaIdentity';
import type { DistillAudioChunkPayload } from '../../src/shared/ipc';
import type { DistillTask } from '../../src/shared/tasks';
import type { PrepareBatchItemRecord } from '../../src/shared/types';
import type { WebContents } from 'electron';

const tempDirs: string[] = [];

function createTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-astra-r2-'));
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
        segments: [{ time: 0, text: 'transcribed lecture' }],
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
  const n = Math.round(sampleRate * durationSec);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    out[i] = 0.25 * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return out;
}

function makeSineSamples(freqHz: number, sampleRate: number, count: number): Float32Array {
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = 0.3 * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return out;
}

function makeItem(overrides: Partial<PrepareBatchItemRecord> & { rawSourceUrl: string | null }) {
  return {
    id: overrides.id ?? 'item-r2',
    batchId: overrides.batchId ?? 'batch-r2',
    sortOrder: overrides.sortOrder ?? 0,
    deskItemId: overrides.deskItemId ?? null,
    taskId: overrides.taskId ?? null,
    sourceUrl: overrides.sourceUrl ?? (overrides.rawSourceUrl ?? ''),
    canonicalKey: overrides.canonicalKey ?? 'key-r2',
    title: overrides.title ?? 'R2 Lesson',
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
    url: 'https://course.example.edu/a',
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
    mediaKey: null,
    mediaStable: false,
    rect: { x: 160, y: 74, width: 960, height: 540 },
    ...overrides
  };
}

function makeIntentRegistry() {
  let intent: BackgroundCaptureIntent | null = null;
  let activeTarget: unknown = null;
  return {
    registry: {
      setIntent: (next: BackgroundCaptureIntent | null) => {
        intent = next;
      },
      getIntent: () => intent,
      getActiveTargetWebContents: () => activeTarget as WebContents | null,
      setActiveTargetWebContents: (wc: unknown) => {
        activeTarget = wc;
      }
    }
  };
}

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

function wavHasNonZeroPcm(wavPath: string): boolean {
  const buf = fs.readFileSync(wavPath);
  if (buf.length <= 44) return false;
  for (let i = 44; i + 1 < buf.length; i += 2) {
    if (Math.abs(buf.readInt16LE(i)) > 0) return true;
  }
  return false;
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

describe('Astra R2 Fixes — 3 P1 + 2 P2 offline regressions', () => {
  it('#01a: rejects mismatched initial landing (/a -> /ab, P1 -> P2) with 0 service writes while allowing equivalent redirects', async () => {
    expect(
      isEquivalentInitialLessonLanding(
        'http://course.example.edu/a?spm_id_from=1&utm_source=x',
        'https://www.course.example.edu/a/'
      )
    ).toBe(true);
    expect(
      isEquivalentInitialLessonLanding(
        'https://b23.tv/short123',
        'https://www.bilibili.com/video/BV1ab1234567?p=1&vd_source=zzz'
      )
    ).toBe(true);
    expect(
      isEquivalentInitialLessonLanding(
        'https://www.bilibili.com/video/BV1ab1234567?p=1',
        'https://www.bilibili.com/video/BV1ab1234567?vd_source=zzz'
      )
    ).toBe(true);
    expect(
      isEquivalentInitialLessonLanding(
        'https://course.example.edu/a',
        'https://course.example.edu/ab'
      )
    ).toBe(false);
    expect(
      isEquivalentInitialLessonLanding(
        'https://www.bilibili.com/video/BV1ab1234567?p=1',
        'https://www.bilibili.com/video/BV1ab1234567?p=2'
      )
    ).toBe(false);
    expect(
      isEquivalentInitialLessonLanding(
        'https://course.example.edu/a',
        'http://course.example.edu/a'
      )
    ).toBe(false);

    const { ctx, taskStore } = createTempEnv();
    const service = new VideoDistillServiceImpl();
    service.setContext(ctx);
    const startSpy = vi.spyOn(service, 'startBackgroundWebSession');
    const ingestSpy = vi.spyOn(service, 'ingestBackgroundAudioChunk');
    const sealSpy = vi.spyOn(service, 'sealBackgroundWebSession');

    const host = new BackgroundWebPrepareHost({
      intentRegistry: makeIntentRegistry().registry,
      videoFrameProbeScript: '/* frame */',
      service,
      createWindow: async (): Promise<BgHiddenWindowHandle> => ({
        webContentsId: 101,
        setAudioMuted: () => undefined,
        loadURL: async () => undefined,
        getURL: () => 'https://course.example.edu/ab',
        getTitle: () => 'Lesson AB',
        getContentBounds: () => ({ width: 1280, height: 720 }),
        getZoomFactor: () => 1,
        executeJavaScript: async <T,>() => makeProbe({ url: 'https://course.example.edu/ab' }) as T,
        capturePageRect: async () => makeTinyPng(),
        isDestroyed: () => false,
        destroy: () => undefined
      }),
      recorder: {
        getWebContentsId: async () => 11,
        start: async () => {
          throw new Error('must not attach recorder on mismatched landing');
        },
        stop: async () => null,
        setHandlers: () => undefined,
        dispose: async () => undefined
      }
    });

    const res = await host.runItem(
      makeItem({ rawSourceUrl: 'https://course.example.edu/a', taskId: null }),
      new AbortController().signal
    );
    expect(res.ok).toBe(false);
    expect(res.needsAction).toBe(true);
    expect(res.reasonCode).toBe('source_invalid');
    expect(startSpy).not.toHaveBeenCalled();
    expect(ingestSpy).not.toHaveBeenCalled();
    expect(sealSpy).not.toHaveBeenCalled();
    expect(taskStore.listTasks()).toHaveLength(0);
    await service.dispose();
  });

  it('#01b: drops cross-boundary buffered mixed chunk (477,000 A + 3,000 B on same URL) before service ever sees it', async () => {
    let recHandlers: Parameters<BgRecorderBridge['setHandlers']>[0] | null = null;
    let activeMedia: 'A' | 'B' = 'A';
    const submittedChunks: Array<DistillAudioChunkPayload & { captureSessionId: string }> = [];
    const intentReg = makeIntentRegistry();
    const muteLog: boolean[] = [];

    const host = new BackgroundWebPrepareHost({
      platform: 'win32',
      chunkDurationSeconds: 10, // 48,000 * 10 = 480,000 samples threshold
      pollIntervalMs: 25,
      settleMs: 0,
      tailDrainMs: 0,
      intentRegistry: intentReg.registry,
      videoFrameProbeScript: '/* frame */',
      createWindow: async (): Promise<BgHiddenWindowHandle> => ({
        webContentsId: 102,
        setAudioMuted: (m) => muteLog.push(m),
        loadURL: async () => undefined,
        getURL: () => 'https://www.douyin.com/jingxuan',
        getTitle: () => 'Feed',
        getContentBounds: () => ({ width: 1280, height: 720 }),
        getZoomFactor: () => 1,
        executeJavaScript: async <T,>(script: string): Promise<T> => {
          if (script.includes('v.play()')) {
            // 477,000 samples from Lesson A (< 480,000 threshold, stays buffered)
            recHandlers?.onChunk('ses-mix', 48_000, makeSineSamples(440, 48_000, 477_000));
            // 3,000 samples from Lesson B (crosses 480,000 -> queues flush!)
            recHandlers?.onChunk('ses-mix', 48_000, makeSineSamples(880, 48_000, 3_000));
            // Before the queued flush's pre-submit identity probe runs, page switches to B on the SAME URL!
            activeMedia = 'B';
            return { ok: true, paused: false, currentTime: 10 } as T;
          }
          if (script.includes('playbackRate =')) {
            return { ok: true, paused: true, currentTime: 0, duration: 60, seeked: true } as T;
          }
          if (script.includes('v.pause()')) {
            return { ok: true, paused: true, currentTime: 10, ended: false } as T;
          }
          const isA = activeMedia === 'A';
          return makeProbe({
            url: 'https://www.douyin.com/jingxuan',
            mediaSrc: isA ? 'https://cdn.example.edu/video-a.mp4' : 'https://cdn.example.edu/video-b.mp4',
            mediaKey: isA ? 'douyin:7000000000000000001' : 'douyin:7000000000000000002',
            mediaStable: true,
            currentTime: isA ? 10 : 0.2
          }) as T;
        },
        capturePageRect: async () => makeTinyPng(),
        isDestroyed: () => false,
        destroy: () => undefined
      }),
      recorder: {
        getWebContentsId: async () => 12,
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
          captureSessionId: 'ses-mix',
          task: { id: 'task-mix' } as DistillTask
        }),
        ingestBackgroundAudioChunk: async (payload) => {
          submittedChunks.push(payload);
          return { ok: true, persisted: true };
        },
        sealBackgroundWebSession: async (tid) => ({
          ok: true,
          task: { id: tid, status: 'preparing' } as DistillTask,
          needsOfflineAsr: false
        })
      }
    });

    const res = await host.runItem(
      makeItem({
        rawSourceUrl: 'https://www.douyin.com/jingxuan',
        platformKey: 'douyin'
      }),
      new AbortController().signal
    );
    expect(res.ok).toBe(false);
    expect(res.paused).toBe(true);
    expect(intentReg.registry.getIntent()).toBeNull();
    expect(muteLog.at(-1)).toBe(true);
    // CRITICAL: service must NEVER receive any non-empty mixed chunk!
    const nonEmptyChunks = submittedChunks.filter((c) => c.wav.byteLength > 0);
    expect(nonEmptyChunks).toHaveLength(0);
    expect(
      submittedChunks.every((c) => c.wav.byteLength === 0 && c.final === true)
    ).toBe(true);
  });

  it('#03: unifies foreground/background mediaKey rules (Bilibili P1 & Douyin) end-to-end through scheduler -> host -> service -> offline ASR, and rejects P1 vs P2', async () => {
    // Verify mediaIdentity.ts normalizes Bilibili #p2 and p=01 identically.
    expect(stableMediaKeyFromUrl('https://www.bilibili.com/video/BV1xx411c7mD?p=1')).toBe('bilibili:BV1xx411c7mD');
    expect(stableMediaKeyFromUrl('https://www.bilibili.com/video/BV1xx411c7mD?p=01')).toBe('bilibili:BV1xx411c7mD');
    expect(stableMediaKeyFromUrl('https://www.bilibili.com/video/BV1xx411c7mD?p=2')).toBe('bilibili:BV1xx411c7mD#p2');
    expect(stableMediaKeyFromUrl('https://www.douyin.com/video/7412345678901234567')).toBe('douyin:7412345678901234567');
    expect(stableMediaKeyFromUrl('https://course.example.edu/lesson-1')).toBeNull();

    const p2Norm = normalizeMediaIdentity(
      {
        platform: 'bilibili',
        videoId: 'BV1xx411c7mD#p2',
        mediaKey: 'bilibili:BV1xx411c7mD#p2',
        pageUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?p=2'
      },
      'https://www.bilibili.com/video/BV1xx411c7mD?p=2'
    );
    expect(p2Norm?.videoId).toBe('BV1xx411c7mD#p2');
    expect(p2Norm?.mediaKey).toBe('bilibili:BV1xx411c7mD#p2');

    // Execute real BG_PAGE_PROBE_SCRIPT & BG_IDENTITY_CHECK_SCRIPT against synthetic DOMs
    // to prove zero ReferenceErrors and exact foreground mediaKey parity (incl. P1/P2/p=01/Douyin).
    const runProbeAt = (pageUrl: string, script: string) => {
      const fakeVideo = {
        readyState: 4,
        videoWidth: 1280,
        videoHeight: 720,
        currentTime: 1,
        duration: 100,
        paused: false,
        ended: false,
        playbackRate: 1,
        preservesPitch: true,
        muted: false,
        volume: 1,
        currentSrc: 'https://cdn.example.edu/stream.mp4',
        src: 'https://cdn.example.edu/stream.mp4',
        error: null,
        mediaKeys: null,
        parentElement: null,
        getBoundingClientRect: () => ({ x: 0, y: 0, width: 1280, height: 720 }),
        querySelector: () => null,
        querySelectorAll: () => [],
        getAttribute: () => null
      };
      const fakeDoc = {
        title: 'Lesson',
        body: { innerText: 'Lesson content' },
        querySelector: () => null,
        querySelectorAll: (sel: string) => (sel === 'video' ? [fakeVideo] : [])
      };
      return vm.runInNewContext(script, {
        document: fakeDoc,
        location: { href: pageUrl },
        window: { location: { href: pageUrl } },
        URL
      }) as BgPageProbeResult;
    };
    const biliP1Probe = runProbeAt('https://www.bilibili.com/video/BV1probe0001?p=01', BG_PAGE_PROBE_SCRIPT);
    expect(biliP1Probe.mediaStable).toBe(true);
    expect(biliP1Probe.mediaKey).toBe('bilibili:BV1probe0001');
    const biliP2Probe = runProbeAt('https://www.bilibili.com/video/BV1probe0001?p=2', BG_IDENTITY_CHECK_SCRIPT);
    expect(biliP2Probe.mediaStable).toBe(true);
    expect(biliP2Probe.mediaKey).toBe('bilibili:BV1probe0001#p2');
    const douyinProbe = runProbeAt('https://www.douyin.com/video/7412345678901234567', BG_PAGE_PROBE_SCRIPT);
    expect(douyinProbe.mediaStable).toBe(true);
    expect(douyinProbe.mediaKey).toBe('douyin:7412345678901234567');

    const cases = [
      {
        label: 'bilibili-p1',
        url: 'https://www.bilibili.com/video/BV1handoffP1?p=1',
        platformKey: 'bilibili',
        mediaKey: buildMediaKey('bilibili', platformVideoIdFromUrl('https://www.bilibili.com/video/BV1handoffP1?p=1').videoId, '').mediaKey
      },
      {
        label: 'douyin-single',
        url: 'https://www.douyin.com/video/7412345678901234567',
        platformKey: 'douyin',
        mediaKey: buildMediaKey('douyin', platformVideoIdFromUrl('https://www.douyin.com/video/7412345678901234567').videoId, '').mediaKey
      }
    ];

    for (const tc of cases) {
      const { ctx, taskStore } = createTempEnv();
      const service = new VideoDistillServiceImpl();
      service.setContext(ctx);

      // Seed an interrupted foreground capture task with a real foreground mediaKey and 1 pending audio chunk.
      const fgStart = await service.startWebDistill(
        {
          mode: 'auto_capture',
          url: tc.url,
          title: `FG ${tc.label}`,
          mediaKey: tc.mediaKey,
          captureAudio: true,
          asrMode: 'offline',
          durationSeconds: 10
        },
        async () => ({
          png: makeTinyPng(),
          anchorSeconds: 1,
          durationSeconds: 10,
          url: tc.url,
          mediaKey: tc.mediaKey,
          title: `FG ${tc.label}`,
          paused: false,
          ended: false,
          videoWidth: 1280,
          videoHeight: 720,
          captureSource: 'video-canvas'
        })
      );
      expect(fgStart.ok).toBe(true);
      const fgWav = encodeChunksTo16kMonoWav([makeSineFloat32(440, 16_000, 2)], 16_000).wav;
      const fgChunk = await service.ingestAudioChunk({
        taskId: fgStart.task!.id,
        captureSessionId: fgStart.captureSessionId,
        wav: new Uint8Array(fgWav),
        durationSeconds: 2,
        windowEndSeconds: 2,
        videoStartSeconds: 0,
        videoEndSeconds: 2,
        playbackRate: 1,
        sampleRate: 16_000,
        chunkSeq: 1,
        courseUrl: tc.url,
        mediaKey: tc.mediaKey,
        splitReason: 'pause',
        final: true
      });
      expect(fgChunk.ok).toBe(true);
      service.pauseActiveSessionForWindowClose({ tailConfirmed: true });
      // Clear active foreground session as happens after restart.
      await service.dispose();

      const serviceAfterRestart = new VideoDistillServiceImpl();
      serviceAfterRestart.setContext(ctx);
      const interruptedTask = taskStore.getTask(fgStart.task!.id)!;
      expect(interruptedTask.mediaKey).toBe(tc.mediaKey);
      expect(interruptedTask.status).toBe('preparing');
      expect(interruptedTask.interruptedAt).toBeTruthy();
      expect(interruptedTask.pendingAudioChunks).toBe(1);

      let recHandlers: Parameters<BgRecorderBridge['setHandlers']>[0] | null = null;
      let poll = 0;
      const seenIngestMediaKeys: Array<string | undefined> = [];
      const ingestResults: boolean[] = [];

      const wrappedService = {
        startBackgroundWebSession: serviceAfterRestart.startBackgroundWebSession.bind(serviceAfterRestart),
        ingestBackgroundAudioChunk: async (payload: DistillAudioChunkPayload & { captureSessionId: string }) => {
          seenIngestMediaKeys.push(payload.mediaKey);
          const res = await serviceAfterRestart.ingestBackgroundAudioChunk(payload);
          ingestResults.push(res.ok);
          return res;
        },
        sealBackgroundWebSession: serviceAfterRestart.sealBackgroundWebSession.bind(serviceAfterRestart)
      };

      const host = new BackgroundWebPrepareHost({
        pollIntervalMs: 10,
        settleMs: 0,
        tailDrainMs: 0,
        intentRegistry: makeIntentRegistry().registry,
        videoFrameProbeScript: '/* frame */',
        service: wrappedService,
        createWindow: async (): Promise<BgHiddenWindowHandle> => ({
          webContentsId: 201,
          setAudioMuted: () => undefined,
          loadURL: async () => undefined,
          getURL: () => tc.url,
          getTitle: () => `FG ${tc.label}`,
          getContentBounds: () => ({ width: 1280, height: 720 }),
          getZoomFactor: () => 1,
          executeJavaScript: async <T,>(script: string): Promise<T> => {
            if (script.includes('v.play()')) {
              recHandlers?.onChunk(
                seenCaptureSid,
                48_000,
                makeSineFloat32(520, 48_000, 1.0)
              );
              return { ok: true, paused: false, currentTime: 2 } as T;
            }
            if (script.includes('playbackRate =')) {
              return { ok: true, paused: true, currentTime: 2, duration: 10, seeked: true } as T;
            }
            if (script.includes('v.pause()')) {
              return { ok: true, paused: true, currentTime: 10, ended: true } as T;
            }
            poll += 1;
            return makeProbe({
              url: tc.url,
              duration: 10,
              currentTime: poll >= 2 ? 10 : 3,
              ended: poll >= 2
            }) as T;
          },
          capturePageRect: async () => makeTinyPng(),
          isDestroyed: () => false,
          destroy: () => undefined
        }),
        recorder: {
          getWebContentsId: async () => 21,
          start: async (sessionId) => {
            seenCaptureSid = sessionId;
            return {
              sessionId,
              sampleRate: 48_000,
              contextState: 'running',
              trackReadyState: 'live',
              audioTrackCount: 1,
              videoTrackCount: 1,
              captureMode: 'worklet',
              workletReady: true
            };
          },
          stop: async () => null,
          setHandlers: (h) => {
            recHandlers = h;
          },
          dispose: async () => undefined
        }
      });
      let seenCaptureSid = '';

      const asrCalls: string[] = [];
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
        runOfflineAsr: async (taskId) => {
          asrCalls.push(taskId);
          return serviceAfterRestart.runOfflineAsr(taskId);
        }
      });

      const enq = scheduler.enqueue({ source: 'tasks', itemIds: [interruptedTask.id] });
      expect(enq.ok).toBe(true);
      await waitFor(() => scheduler.getBatchView(enq.batch!.id)?.items[0]?.status === 'done', 4000);

      expect(seenIngestMediaKeys.length).toBeGreaterThanOrEqual(1);
      expect(seenIngestMediaKeys.every((k) => k === tc.mediaKey)).toBe(true);
      expect(ingestResults.every((ok) => ok === true)).toBe(true);
      expect(asrCalls).toEqual([interruptedTask.id]);
      const finalTask = taskStore.getTask(interruptedTask.id)!;
      expect(finalTask.status).toBe('ready_for_agent');
      expect(finalTask.pendingAudioChunks).toBe(0);
      expect(taskStore.listAudioChunks(interruptedTask.id).length).toBeGreaterThanOrEqual(2);
      await serviceAfterRestart.dispose();
    }

    // Strict part separation: Bilibili P1 task MUST reject resuming as P2 and reject P2 chunk!
    const { ctx, taskStore } = createTempEnv();
    const service = new VideoDistillServiceImpl();
    service.setContext(ctx);
    const p1Task = taskStore.createTask({
      kind: 'web_distill',
      status: 'preparing',
      source: 'web-auto-capture',
      title: 'Bili P1',
      sourceUrl: 'https://www.bilibili.com/video/BV1partCheck0?p=1',
      mediaKey: 'bilibili:BV1partCheck0',
      day: '2026-12-31',
      interruptedAt: '2026-12-31T00:00:00.000Z'
    });
    const wrongPartStart = await service.startBackgroundWebSession(
      {
        mode: 'auto_capture',
        url: 'https://www.bilibili.com/video/BV1partCheck0?p=2',
        title: 'Bili P2',
        mediaKey: 'bilibili:BV1partCheck0#p2',
        resumeTaskId: p1Task.id,
        captureAudio: true
      },
      async () => null
    );
    expect(wrongPartStart.ok).toBe(false);
    expect(wrongPartStart.error).toContain('分 P');

    const okP1Start = await service.startBackgroundWebSession(
      {
        mode: 'auto_capture',
        url: 'https://www.bilibili.com/video/BV1partCheck0?p=1',
        title: 'Bili P1',
        mediaKey: 'bilibili:BV1partCheck0',
        resumeTaskId: p1Task.id,
        captureAudio: true
      },
      async () => null
    );
    expect(okP1Start.ok).toBe(true);
    const p2Chunk = await service.ingestBackgroundAudioChunk({
      taskId: p1Task.id,
      captureSessionId: okP1Start.captureSessionId!,
      wav: new Uint8Array(encodeChunksTo16kMonoWav([makeSineFloat32(440, 16_000, 1)], 16_000).wav),
      durationSeconds: 1,
      windowEndSeconds: 1,
      videoStartSeconds: 0,
      videoEndSeconds: 1,
      playbackRate: 1,
      sampleRate: 16_000,
      chunkSeq: 1,
      courseUrl: 'https://www.bilibili.com/video/BV1partCheck0?p=2',
      mediaKey: 'bilibili:BV1partCheck0#p2',
      splitReason: 'interval',
      final: false
    });
    expect(p2Chunk.ok).toBe(false);
    await service.dispose();
  });

  it('#10: blocks play when seeked=false at 600s, blocks 0-PCM completion, and resumes at <=30s when audio=30s and frame=55s', async () => {
    // 1. seeked=false && currentTime=600 -> never calls play(), never reports ok.
    let playCalled = false;
    const seekHost = new BackgroundWebPrepareHost({
      intentRegistry: makeIntentRegistry().registry,
      videoFrameProbeScript: '/* frame */',
      createWindow: async (): Promise<BgHiddenWindowHandle> => ({
        webContentsId: 301,
        setAudioMuted: () => undefined,
        loadURL: async () => undefined,
        getURL: () => 'https://course.example.edu/ep-seek',
        getTitle: () => 'Seek Fail',
        getContentBounds: () => ({ width: 1280, height: 720 }),
        getZoomFactor: () => 1,
        executeJavaScript: async <T,>(script: string): Promise<T> => {
          if (script.includes('v.play()')) {
            playCalled = true;
            return { ok: true } as T;
          }
          if (script.includes('playbackRate =')) {
            return { ok: true, paused: true, currentTime: 600, duration: 1200, seeked: false } as T;
          }
          if (script.includes('v.pause()')) {
            return { ok: true, paused: true, currentTime: 600 } as T;
          }
          return makeProbe({ url: 'https://course.example.edu/ep-seek', duration: 1200, currentTime: 600 }) as T;
        },
        capturePageRect: async () => makeTinyPng(),
        isDestroyed: () => false,
        destroy: () => undefined
      }),
      recorder: {
        getWebContentsId: async () => {
          throw new Error('must not touch recorder when seek failed');
        },
        start: async () => {
          throw new Error('must not start recorder when seek failed');
        },
        stop: async () => null,
        setHandlers: () => undefined,
        dispose: async () => undefined
      },
      service: {
        startBackgroundWebSession: async () => ({
          ok: true,
          captureSessionId: 'ses-seek',
          task: { id: 'task-seek' } as DistillTask,
          resumeSeekSeconds: null
        }),
        ingestBackgroundAudioChunk: async () => ({ ok: true, persisted: true }),
        sealBackgroundWebSession: async (tid) => ({
          ok: false,
          task: { id: tid, status: 'failed' } as DistillTask,
          needsOfflineAsr: false
        })
      }
    });
    const seekRes = await seekHost.runItem(
      makeItem({ rawSourceUrl: 'https://course.example.edu/ep-seek' }),
      new AbortController().signal
    );
    expect(seekRes.ok).toBe(false);
    expect(seekRes.needsAction).toBe(true);
    expect(seekRes.reasonText).toContain('600s');
    expect(playCalled).toBe(false);

    // 2. captureAudio=true with 0 PCM samples -> blocked from completing and skipping ASR.
    let zeroPoll = 0;
    const zeroHost = new BackgroundWebPrepareHost({
      pollIntervalMs: 10,
      settleMs: 0,
      tailDrainMs: 0,
      intentRegistry: makeIntentRegistry().registry,
      videoFrameProbeScript: '/* frame */',
      createWindow: async (): Promise<BgHiddenWindowHandle> => ({
        webContentsId: 302,
        setAudioMuted: () => undefined,
        loadURL: async () => undefined,
        getURL: () => 'https://course.example.edu/ep-zero-pcm',
        getTitle: () => 'Zero PCM',
        getContentBounds: () => ({ width: 1280, height: 720 }),
        getZoomFactor: () => 1,
        executeJavaScript: async <T,>(script: string): Promise<T> => {
          if (script.includes('playbackRate =')) {
            return { ok: true, paused: true, currentTime: 0, duration: 5, seeked: true } as T;
          }
          if (script.includes('v.play()')) {
            return { ok: true } as T;
          }
          if (script.includes('v.pause()')) {
            return { ok: true, paused: true, currentTime: 5, ended: true } as T;
          }
          zeroPoll += 1;
          return makeProbe({
            url: 'https://course.example.edu/ep-zero-pcm',
            duration: 5,
            currentTime: zeroPoll >= 2 ? 5 : 1,
            ended: zeroPoll >= 2
          }) as T;
        },
        capturePageRect: async () => makeTinyPng(),
        isDestroyed: () => false,
        destroy: () => undefined
      }),
      recorder: {
        getWebContentsId: async () => 32,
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
        startBackgroundWebSession: async () => ({
          ok: true,
          captureSessionId: 'ses-zero',
          task: { id: 'task-zero' } as DistillTask,
          resumeSeekSeconds: null
        }),
        ingestBackgroundAudioChunk: async () => ({ ok: true, persisted: true }),
        sealBackgroundWebSession: async (tid, _sid, opts) => ({
          ok: opts?.reason === 'ended',
          task: { id: tid, status: opts?.reason === 'ended' ? 'ready_for_agent' : 'failed' } as DistillTask,
          needsOfflineAsr: false
        })
      }
    });
    const zeroRes = await zeroHost.runItem(
      makeItem({ rawSourceUrl: 'https://course.example.edu/ep-zero-pcm' }),
      new AbortController().signal
    );
    expect(zeroRes.ok).toBe(false);
    expect(zeroRes.needsAction).toBe(true);
    expect(zeroRes.reasonCode).toBe('audio_silent');
    expect(zeroRes.reasonText).toContain('0 PCM');

    // 3. Pure helper + real service: audio 0..30s + frame 55s -> resumeSeekSeconds <= 30 (never skips 30..55s!).
    expect(computeContinuousAudioCoveredEnd([[0, 30], [45, 60]])).toBe(30);
    expect(computeContinuousAudioCoveredEnd([[15, 30]])).toBe(0);

    const { ctx } = createTempEnv();
    const service = new VideoDistillServiceImpl();
    service.setContext(ctx);
    let capturedFrames = 0;
    const initial = await service.startBackgroundWebSession(
      {
        mode: 'auto_capture',
        url: 'https://course.example.edu/ep-gap',
        title: 'Gap Lesson',
        captureAudio: true,
        durationSeconds: 120
      },
      async () => {
        capturedFrames += 1;
        return {
          png: makeTinyPng(),
          anchorSeconds: 55,
          durationSeconds: 120,
          url: 'https://course.example.edu/ep-gap',
          title: 'Gap Lesson',
          paused: false,
          ended: false,
          videoWidth: 1280,
          videoHeight: 720,
          captureSource: 'video-canvas'
        };
      }
    );
    expect(initial.ok).toBe(true);
    await waitFor(() => capturedFrames >= 1, 2000);
    // Explicitly record a real frame at 55s on disk while audio stops at 30s.
    ctx.store.saveCard({
      day: '2026-12-31',
      id: 'card-frame-55',
      created: '2026-12-31T00:00:55.000Z',
      png: makeTinyPng(),
      course: 'Gap Lesson',
      courseUrl: 'https://course.example.edu/ep-gap',
      anchorSeconds: 55,
      taskId: initial.task!.id,
      track: 'distill',
      captureSource: 'video-canvas',
      width: 2,
      height: 2
    });
    const wav30 = encodeChunksTo16kMonoWav([makeSineFloat32(440, 16_000, 1)], 16_000).wav;
    const chunkRes = await service.ingestBackgroundAudioChunk({
      taskId: initial.task!.id,
      captureSessionId: initial.captureSessionId!,
      wav: new Uint8Array(wav30),
      durationSeconds: 1,
      windowEndSeconds: 30,
      videoStartSeconds: 0,
      videoEndSeconds: 30,
      playbackRate: 1,
      sampleRate: 16_000,
      chunkSeq: 1,
      courseUrl: 'https://course.example.edu/ep-gap',
      splitReason: 'interval',
      final: false
    });
    expect(chunkRes.ok).toBe(true);
    await service.sealBackgroundWebSession(initial.task!.id, initial.captureSessionId!, {
      reason: 'pause',
      tailConfirmed: true
    });

    const resumed = await service.startBackgroundWebSession(
      {
        mode: 'auto_capture',
        url: 'https://course.example.edu/ep-gap',
        title: 'Gap Lesson',
        captureAudio: true,
        durationSeconds: 120,
        resumeTaskId: initial.task!.id
      },
      async () => null
    );
    expect(resumed.ok).toBe(true);
    expect(resumed.resumeSeekSeconds).not.toBeNull();
    expect(resumed.resumeSeekSeconds!).toBeLessThanOrEqual(30);

    // Also verify service refuses promoting a resumed task with incomplete audio coverage (30s / 120s) and 0 new chunks.
    const refusedIncomplete = await service.sealBackgroundWebSession(
      resumed.task!.id,
      resumed.captureSessionId!,
      { reason: 'ended', tailConfirmed: true }
    );
    expect(refusedIncomplete.ok).toBe(false);
    expect(ctx.tasks.getTask(initial.task!.id)?.status).toBe('preparing');
    await service.dispose();
  });

  it('#11: persists non-silent short final background tail (0.3s) to SQLite and disk WAV storage', async () => {
    const { ctx, taskStore } = createTempEnv();
    const service = new VideoDistillServiceImpl();
    service.setContext(ctx);
    const started = await service.startBackgroundWebSession(
      {
        mode: 'auto_capture',
        url: 'https://course.example.edu/ep-short-tail',
        title: 'Short Tail Lesson',
        captureAudio: true,
        durationSeconds: 1.3
      },
      async () => null
    );
    expect(started.ok).toBe(true);

    // First submit a full 1.0s chunk.
    const mainWav = encodeChunksTo16kMonoWav([makeSineFloat32(440, 16_000, 1.0)], 16_000).wav;
    const mainRes = await service.ingestBackgroundAudioChunk({
      taskId: started.task!.id,
      captureSessionId: started.captureSessionId!,
      wav: new Uint8Array(mainWav),
      durationSeconds: 1.0,
      windowEndSeconds: 1.0,
      videoStartSeconds: 0,
      videoEndSeconds: 1.0,
      playbackRate: 1,
      sampleRate: 16_000,
      chunkSeq: 1,
      courseUrl: 'https://course.example.edu/ep-short-tail',
      splitReason: 'interval',
      final: false
    });
    expect(mainRes.ok).toBe(true);
    expect(mainRes.persisted).toBe(true);

    // Then drain a 0.3s valid non-silent final tail.
    const tailWav = encodeChunksTo16kMonoWav([makeSineFloat32(660, 16_000, 0.3)], 16_000).wav;
    const tailRes = await service.ingestBackgroundAudioChunk({
      taskId: started.task!.id,
      captureSessionId: started.captureSessionId!,
      wav: new Uint8Array(tailWav),
      durationSeconds: 0.3,
      windowEndSeconds: 1.3,
      videoStartSeconds: 1.0,
      videoEndSeconds: 1.3,
      playbackRate: 1,
      sampleRate: 16_000,
      chunkSeq: 2,
      courseUrl: 'https://course.example.edu/ep-short-tail',
      splitReason: 'stop',
      final: true
    });
    expect(tailRes.ok).toBe(true);
    expect(tailRes.persisted).toBe(true);

    const rows = taskStore.listAudioChunks(started.task!.id);
    expect(rows).toHaveLength(2);
    const tailRow = rows.find((r) => r.chunkSeq === 2)!;
    expect(tailRow).toBeTruthy();
    const tailAbs = ctx.store.resolveAsset(tailRow.audioRelPath);
    expect(fs.existsSync(tailAbs)).toBe(true);
    expect(readWavInfo(tailAbs)?.durationSeconds).toBeCloseTo(0.3, 2);
    expect(wavHasNonZeroPcm(tailAbs)).toBe(true);

    await service.sealBackgroundWebSession(started.task!.id, started.captureSessionId!, {
      reason: 'ended',
      tailConfirmed: true
    });
    expect(taskStore.getTask(started.task!.id)?.status).toBe('ready_for_agent');
    await service.dispose();
  });

  it('#15: cleans up, clears activeSessionId, and destroys hidden recorder window when start resolves workletReady=false', async () => {
    const html = fs.readFileSync(
      path.resolve(process.cwd(), 'resources/bg-recorder/recorder.html'),
      'utf8'
    );
    expect(html).toContain('if (!workletReady || endedDuringInit)');

    const createdWindows: FakeWindow[] = [];
    const ipcHandlers = new Map<string, (...args: unknown[]) => void>();
    const sentOps: string[] = [];
    let nextWcId = 1;

    class FakeWebContents extends EventEmitter {
      id = nextWcId++;
      mainFrame = { destroyed: false };
      setAudioMuted = vi.fn();
      setWindowOpenHandler = vi.fn();
      getURL = vi.fn(() => 'https://course.example.edu/ep-15');
      getTitle = vi.fn(() => 'Ep 15');
      getZoomFactor = vi.fn(() => 1);
      executeJavaScript = vi.fn(async () => ({}));
      capturePage = vi.fn(async () => null);
      send = vi.fn((_channel: string, msg: { reqId: number; op: string }) => {
        sentOps.push(msg.op);
        const reply = ipcHandlers.get('sd-bg-recorder:reply');
        if (!reply) return;
        const data =
          msg.op === 'start'
            ? {
                sessionId: 's-timeout',
                sampleRate: 48_000,
                contextState: 'running',
                trackReadyState: 'live',
                audioTrackCount: 1,
                videoTrackCount: 0,
                captureMode: 'worklet',
                workletReady: false
              }
            : null;
        setImmediate(() => {
          reply(
            { sender: this, senderFrame: this.mainFrame },
            { reqId: msg.reqId, payload: { ok: true, data } }
          );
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

    const { createElectronBgRecorderAdapter } = await import(
      '../../src/main/bgRecorder/electronAdapter'
    );
    const adapter = createElectronBgRecorderAdapter({
      recorderHtmlFile: '/fake/recorder.html',
      recorderPreloadFile: '/fake/preload.js',
      intentRegistry: makeIntentRegistry().registry,
      installSessionPolicies: () => undefined
    });

    // Run through host with mocked window executeJavaScript returning playable video.
    const origCreate = adapter.createWindow;
    const wrappedHost = new BackgroundWebPrepareHost({
      intentRegistry: makeIntentRegistry().registry,
      videoFrameProbeScript: '/* frame */',
      recorder: adapter.recorder,
      createWindow: async () => {
        const handle = await origCreate();
        return {
          ...handle,
          getURL: () => 'https://course.example.edu/ep-15',
          executeJavaScript: async <T,>(script: string): Promise<T> => {
            if (script.includes('playbackRate =')) {
              return { ok: true, paused: true, currentTime: 0, duration: 30, seeked: true } as T;
            }
            if (script.includes('v.pause()')) {
              return { ok: true, paused: true, currentTime: 0 } as T;
            }
            return makeProbe({ url: 'https://course.example.edu/ep-15' }) as T;
          }
        };
      },
      service: {
        startBackgroundWebSession: async () => ({
          ok: true,
          captureSessionId: 's-timeout',
          task: { id: 'task-15' } as DistillTask,
          resumeSeekSeconds: null
        }),
        ingestBackgroundAudioChunk: async () => ({ ok: true, persisted: true }),
        sealBackgroundWebSession: async (tid) => ({
          ok: false,
          task: { id: tid, status: 'failed' } as DistillTask,
          needsOfflineAsr: false
        })
      }
    });

    const res = await wrappedHost.runItem(
      makeItem({ rawSourceUrl: 'https://course.example.edu/ep-15' }),
      new AbortController().signal
    );
    expect(res.ok).toBe(false);
    expect(res.reasonText).toContain('未就绪');
    // Adapter sent stop, cleared activeSessionId (destroyRecorderWindowIfIdle returns false because already destroyed),
    // and destroyed the hidden recorder window.
    expect(sentOps).toEqual(['start', 'stop']);
    const recWin = createdWindows[1]!;
    expect(recWin.isDestroyed()).toBe(true);
    expect(adapter.getRecorderWebContents()).toBeNull();
    expect(adapter.destroyRecorderWindowIfIdle()).toBe(false);
    await adapter.recorder.dispose();
  });

  it('Item 310 #01: drops unverified sub-threshold buffer and emits 0-byte closure when video vanishes or probe fails during sealing, while preserving valid 0.3s ended tail', async () => {
    const runSealScenario = async (
      scenario: 'video-missing-needs-action' | 'video-missing-ended' | 'probe-throw' | 'probe-error-field' | 'identity-missing' | 'valid-ended-tail'
    ) => {
      const submittedChunks: Array<DistillAudioChunkPayload & { captureSessionId: string }> = [];
      const sealCalls: Array<{
        taskId: string;
        captureSessionId: string;
        options?: { reason?: string; tailConfirmed?: boolean; note?: string; error?: string };
      }> = [];
      const muteLog: boolean[] = [];
      let recHandlers: Parameters<BgRecorderBridge['setHandlers']>[0] | null = null;
      let playStarted = false;
      let phase: 'ready' | 'playing' | 'sealing' = 'ready';
      const intentReg = makeIntentRegistry();
      const lessonUrl = 'https://www.douyin.com/jingxuan';
      const sid = `ses-${scenario}`;
      const tid = `task-${scenario}`;

      const host = new BackgroundWebPrepareHost({
        intentRegistry: intentReg.registry,
        videoFrameProbeScript: '/* frame */',
        settleMs: 0,
        tailDrainMs: 0,
        pollIntervalMs: 5,
        chunkDurationSeconds: 30,
        createWindow: async (): Promise<BgHiddenWindowHandle> => ({
          webContentsId: 201,
          setAudioMuted: (m) => muteLog.push(m),
          loadURL: async () => undefined,
          getURL: () => lessonUrl,
          getTitle: () => 'Feed Lesson',
          getContentBounds: () => ({ width: 1280, height: 720 }),
          getZoomFactor: () => 1,
          getDocumentGeneration: () => 1,
          executeJavaScript: async <T,>(script: string): Promise<T> => {
            if (script.includes('playbackRate =')) {
              return { ok: true, paused: true, currentTime: 0, duration: 30, seeked: true } as T;
            }
            if (script.includes('v.play()')) {
              playStarted = true;
              phase = 'playing';
              // Sub-threshold A+B / tail PCM (0.3s @ 48kHz = 14,400 samples << 30s threshold).
              recHandlers?.onChunk(sid, 48_000, makeSineSamples(440, 48_000, 12_000));
              if (scenario !== 'valid-ended-tail') {
                recHandlers?.onChunk(sid, 48_000, makeSineSamples(880, 48_000, 2_400));
              } else {
                recHandlers?.onChunk(sid, 48_000, makeSineSamples(440, 48_000, 2_400));
              }
              return { ok: true, paused: false, currentTime: 10 } as T;
            }
            if (script.includes('v.pause()')) {
              phase = 'sealing';
              return { ok: true, paused: true, currentTime: 30, ended: true } as T;
            }
            // Pre-submit identity probe script (BG_IDENTITY_CHECK_SCRIPT)
            if (script.includes('isFeedEntry') && !script.includes('hasPasswordInput')) {
              if (scenario === 'video-missing-needs-action' || scenario === 'video-missing-ended') {
                return {
                  found: false,
                  url: lessonUrl,
                  mediaSrc: null,
                  mediaKey: null,
                  mediaStable: false,
                  ended: false,
                  currentTime: 0,
                  duration: null
                } as T;
              }
              if (scenario === 'probe-throw') {
                throw new Error('eval crashed during seal');
              }
              if (scenario === 'probe-error-field') {
                return {
                  found: false,
                  url: lessonUrl,
                  mediaSrc: null,
                  mediaKey: null,
                  mediaStable: false,
                  error: 'identity-check-boom'
                } as T;
              }
              if (scenario === 'identity-missing') {
                return {
                  found: true,
                  url: lessonUrl,
                  mediaSrc: null,
                  mediaKey: null,
                  mediaStable: false,
                  ended: true,
                  currentTime: 30,
                  duration: 30
                } as T;
              }
              return {
                found: true,
                url: lessonUrl,
                mediaSrc: 'https://cdn.example.edu/video-a.mp4',
                mediaKey: 'douyin:7000000000000000001',
                mediaStable: true,
                ended: true,
                currentTime: 30,
                duration: 30
              } as T;
            }
            // Full page probe (BG_PAGE_PROBE_SCRIPT)
            if (playStarted && scenario === 'video-missing-needs-action') {
              return makeProbe({
                found: false,
                hasPlayableVideo: false,
                url: lessonUrl,
                mediaSrc: null,
                mediaKey: null,
                mediaStable: false,
                rect: null
              }) as T;
            }
            return makeProbe({
              url: lessonUrl,
              mediaSrc: 'https://cdn.example.edu/video-a.mp4',
              mediaKey: 'douyin:7000000000000000001',
              mediaStable: true,
              ended: playStarted,
              currentTime: playStarted ? 30 : 0,
              duration: 30
            }) as T;
          },
          capturePageRect: async () => makeTinyPng(),
          isDestroyed: () => false,
          destroy: () => undefined
        }),
        recorder: {
          getWebContentsId: async () => 22,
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
            captureSessionId: sid,
            task: { id: tid } as DistillTask
          }),
          ingestBackgroundAudioChunk: async (payload) => {
            submittedChunks.push(payload);
            return { ok: true, persisted: true };
          },
          sealBackgroundWebSession: async (taskId, captureSessionId, options) => {
            sealCalls.push({ taskId, captureSessionId, options });
            return {
              ok: true,
              task: { id: taskId, status: options?.reason === 'ended' ? 'ready_for_agent' : 'preparing' } as DistillTask,
              needsOfflineAsr: true
            };
          }
        }
      });

      const res = await host.runItem(
        makeItem({
          id: `item-${scenario}`,
          rawSourceUrl: lessonUrl,
          platformKey: 'douyin'
        }),
        new AbortController().signal
      );
      expect(phase).toBe('sealing');
      expect(intentReg.registry.getIntent()).toBeNull();
      expect(muteLog.at(-1)).toBe(true);
      return { res, submittedChunks, sealCalls };
    };

    // ① Sub-threshold A+B buffer + same-URL video disappeared (both needs_action and ended paths)
    for (const missingCase of ['video-missing-needs-action', 'video-missing-ended'] as const) {
      const { res, submittedChunks, sealCalls } = await runSealScenario(missingCase);
      expect(res.ok).toBe(false);
      expect(submittedChunks).toHaveLength(1);
      expect(submittedChunks[0]!.final).toBe(true);
      expect(submittedChunks[0]!.wav.byteLength).toBe(0);
      expect(submittedChunks[0]!.splitReason).toBe('lesson_switch');
      expect(sealCalls[0]?.options?.tailConfirmed).toBe(false);
    }

    // ② Pre-seal probe throw, probe error field, and missing locked media identity
    for (const badProbeCase of ['probe-throw', 'probe-error-field', 'identity-missing'] as const) {
      const { res, submittedChunks, sealCalls } = await runSealScenario(badProbeCase);
      expect(res.ok).toBe(false);
      expect(submittedChunks).toHaveLength(1);
      expect(submittedChunks[0]!.final).toBe(true);
      expect(submittedChunks[0]!.wav.byteLength).toBe(0);
      expect(sealCalls[0]?.options?.tailConfirmed).toBe(false);
    }

    // ③ Control: same-media normal ended with 0.3s non-empty tail continues to persist
    const okCase = await runSealScenario('valid-ended-tail');
    expect(okCase.res.ok).toBe(true);
    expect(okCase.submittedChunks).toHaveLength(1);
    expect(okCase.submittedChunks[0]!.final).toBe(true);
    expect(okCase.submittedChunks[0]!.wav.byteLength).toBeGreaterThan(44);
    expect(okCase.submittedChunks[0]!.durationSeconds).toBeCloseTo(0.3, 1);
    expect(okCase.sealCalls[0]?.options?.reason).toBe('ended');
    expect(okCase.sealCalls[0]?.options?.tailConfirmed).toBe(true);
  });
});
