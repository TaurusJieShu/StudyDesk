import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TaskStore } from '../../src/core/taskStore';
import { EventBus } from '../../src/core/eventBus';
import { StudyStore } from '../../src/entities/store/studyStore';
import type { CapturedCourseFrame, PluginKernelContext } from '../../src/core/contracts';
import {
  evaluateBgRecorderPermissionRequest,
  evaluateBackgroundDisplayMediaRequest,
  evaluateLocalShellNavigation,
  evaluatePermissionRequest,
  routeDisplayMediaRequest,
  type AutoCaptureSessionState,
  type BackgroundCaptureIntent,
  type DisplayMediaIntent
} from '../../src/main/shellSecurityPolicy';
import {
  BackgroundWebPrepareHost,
  type BgHiddenWindowHandle,
  type BgPageProbeResult,
  type BgRecorderBridge,
  type BgSessionServiceAdapter
} from '../../src/main/bgRecorder/host';
import {
  BG_RECORDER_AUDIO_CONSTRAINTS,
  clampBgVideoRect,
  classifyBgPageAccessIssue,
  encodeChunksTo16kMonoWav,
  resolveSafePlaybackRate
} from '../../src/main/bgRecorder/protocol';
import {
  PrepareQueueScheduler,
  type BackgroundWebPrepareRunner
} from '../../src/plugins/video-distill/prepareQueue';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import { readWavInfo } from '../../src/plugins/transcriber/audioConvert';
import type { DistillTask } from '../../src/shared/tasks';

const tempDirs: string[] = [];

function createTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-a2-unit-'));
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
        segments: [{ time: 0, text: 'hello world' }],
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
  // Valid 2x2 non-empty PNG buffer.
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

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(condition: () => boolean, timeoutMs = 2500): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('Item 310 A2 — centralized displayMedia routing & permission isolation', () => {
  const recorderEntry = '/app/resources/bg-recorder/recorder.html';
  const recorderUrl = pathToFileURL(recorderEntry).href;
  const workbenchEntry = '/app/dist/renderer/index.html';

  it('grants display-capture ONLY to exact bg-recorder main frame and denies persist:course remote pages', () => {
    expect(
      evaluateBgRecorderPermissionRequest({
        permission: 'display-capture',
        requestingUrl: recorderUrl,
        isMainFrame: true,
        recorderEntryFile: recorderEntry,
        platform: 'darwin'
      })
    ).toBe(true);

    // Query/hash/subframe/other permissions are denied.
    expect(
      evaluateLocalShellNavigation(`${recorderUrl}?evil=1`, {
        surface: 'bg-recorder',
        entryFile: recorderEntry,
        platform: 'darwin'
      }).allow
    ).toBe(false);
    expect(
      evaluateBgRecorderPermissionRequest({
        permission: 'display-capture',
        requestingUrl: recorderUrl,
        isMainFrame: false,
        recorderEntryFile: recorderEntry,
        platform: 'darwin'
      })
    ).toBe(false);
    expect(
      evaluateBgRecorderPermissionRequest({
        permission: 'media',
        requestingUrl: recorderUrl,
        isMainFrame: true,
        recorderEntryFile: recorderEntry,
        platform: 'darwin'
      })
    ).toBe(false);
    expect(
      evaluatePermissionRequest({
        session: 'bg-recorder',
        permission: 'display-capture',
        requestingUrl: 'https://example.edu/video',
        isMainFrame: true,
        bgRecorderEntryFile: recorderEntry,
        platform: 'darwin'
      })
    ).toBe(false);
    // Remote course session must never gain display-capture!
    expect(
      evaluatePermissionRequest({
        session: 'course',
        permission: 'display-capture',
        requestingUrl: 'https://www.bilibili.com/video/BV1xx411c7mD',
        isMainFrame: true,
        workbenchEntryFile: workbenchEntry
      })
    ).toBe(false);
  });

  it('routes foreground and background independently without cross-wiring or overwriting', () => {
    const nowMs = 10_000;
    const fgIntent: DisplayMediaIntent = {
      intentId: 'fg-1',
      ownerWebContentsId: 10,
      active: true,
      mode: 'auto-distill',
      taskId: 'task-fg',
      captureSessionId: 'ses-fg',
      captureAudio: true,
      reportedAtMs: nowMs,
      documentGeneration: 1
    };
    const fgAuto: AutoCaptureSessionState = {
      active: true,
      taskId: 'task-fg',
      captureSessionId: 'ses-fg',
      captureAudio: true
    };
    const bgIntent: BackgroundCaptureIntent = {
      intentId: 'bg-1',
      recorderWebContentsId: 99,
      targetWebContentsId: 200,
      taskId: 'task-bg',
      captureSessionId: 'ses-bg',
      generation: 3,
      active: true,
      issuedAtMs: nowMs - 1000,
      expiresAtMs: nowMs + 5000
    };

    // 1. Foreground workbench routes to foreground with caller echo setting.
    const fgRes = routeDisplayMediaRequest({
      foregroundRequest: {
        audioRequested: true,
        videoRequested: true,
        requestingWebContentsDestroyed: false,
        requestingWebContentsId: 10,
        isTrustedWorkbenchMainFrame: true,
        documentGeneration: 1
      },
      foregroundIntent: fgIntent,
      foregroundAutoSession: fgAuto,
      foregroundSource: {
        courseWebContentsMatches: true,
        courseViewDestroyed: false,
        mainFrameDestroyed: false,
        courseMediaAlive: true
      },
      foregroundEnableLocalEcho: true,
      backgroundRequest: {
        audioRequested: true,
        videoRequested: true,
        requestingWebContentsDestroyed: false,
        requestingWebContentsId: 10,
        isTrustedBgRecorderMainFrame: false,
        activeTargetWebContentsId: 200,
        targetDestroyed: false,
        targetMainFrameDestroyed: false
      },
      backgroundIntent: bgIntent,
      nowMs
    });
    expect(fgRes).toEqual({ route: 'foreground', allow: true, enableLocalEcho: true });

    // 2. Trusted bg-recorder routes to background with FORCED enableLocalEcho: false.
    const bgRes = routeDisplayMediaRequest({
      foregroundRequest: {
        audioRequested: true,
        videoRequested: true,
        requestingWebContentsDestroyed: false,
        requestingWebContentsId: 99,
        isTrustedWorkbenchMainFrame: false,
        documentGeneration: 1
      },
      foregroundIntent: fgIntent,
      foregroundAutoSession: fgAuto,
      foregroundSource: {
        courseWebContentsMatches: true,
        courseViewDestroyed: false,
        mainFrameDestroyed: false,
        courseMediaAlive: true
      },
      foregroundEnableLocalEcho: true,
      backgroundRequest: {
        audioRequested: true,
        videoRequested: true,
        requestingWebContentsDestroyed: false,
        requestingWebContentsId: 99,
        isTrustedBgRecorderMainFrame: true,
        activeTargetWebContentsId: 200,
        targetDestroyed: false,
        targetMainFrameDestroyed: false
      },
      backgroundIntent: bgIntent,
      nowMs
    });
    expect(bgRes).toEqual({
      route: 'background',
      allow: true,
      enableLocalEcho: false,
      targetWebContentsId: 200
    });

    // 3. Expired, cross-page/wrong-target, wrong-recorder, and remote-page requests are denied.
    expect(
      evaluateBackgroundDisplayMediaRequest(
        {
          audioRequested: true,
          videoRequested: true,
          requestingWebContentsDestroyed: false,
          requestingWebContentsId: 99,
          isTrustedBgRecorderMainFrame: true,
          activeTargetWebContentsId: 200,
          targetDestroyed: false,
          targetMainFrameDestroyed: false
        },
        bgIntent,
        nowMs + 10_000
      )
    ).toEqual({ allow: false, reason: 'expired-intent' });

    expect(
      evaluateBackgroundDisplayMediaRequest(
        {
          audioRequested: true,
          videoRequested: true,
          requestingWebContentsDestroyed: false,
          requestingWebContentsId: 99,
          isTrustedBgRecorderMainFrame: true,
          activeTargetWebContentsId: 999,
          targetDestroyed: false,
          targetMainFrameDestroyed: false
        },
        bgIntent,
        nowMs
      )
    ).toEqual({ allow: false, reason: 'target-mismatch' });

    expect(
      evaluateBackgroundDisplayMediaRequest(
        {
          audioRequested: true,
          videoRequested: true,
          requestingWebContentsDestroyed: false,
          requestingWebContentsId: 77,
          isTrustedBgRecorderMainFrame: true,
          activeTargetWebContentsId: 200,
          targetDestroyed: false,
          targetMainFrameDestroyed: false
        },
        bgIntent,
        nowMs
      )
    ).toEqual({ allow: false, reason: 'untrusted-requester' });

    const remoteRes = routeDisplayMediaRequest({
      foregroundRequest: {
        audioRequested: true,
        videoRequested: true,
        requestingWebContentsDestroyed: false,
        requestingWebContentsId: 200,
        isTrustedWorkbenchMainFrame: false,
        documentGeneration: 1
      },
      foregroundIntent: fgIntent,
      foregroundAutoSession: fgAuto,
      foregroundSource: {
        courseWebContentsMatches: true,
        courseViewDestroyed: false,
        mainFrameDestroyed: false,
        courseMediaAlive: true
      },
      foregroundEnableLocalEcho: true,
      backgroundRequest: {
        audioRequested: true,
        videoRequested: true,
        requestingWebContentsDestroyed: false,
        requestingWebContentsId: 200,
        isTrustedBgRecorderMainFrame: false,
        activeTargetWebContentsId: 200,
        targetDestroyed: false,
        targetMainFrameDestroyed: false
      },
      backgroundIntent: bgIntent,
      nowMs
    });
    expect(remoteRes.allow).toBe(false);
    expect(remoteRes.route).toBe('denied');
  });
});

describe('Item 310 A2 — BackgroundWebPrepareHost state machine, sealing, track-ended, pitch & cross-origin frames', () => {
  function makeBaseProbe(overrides: Partial<BgPageProbeResult> = {}): BgPageProbeResult {
    return {
      found: true,
      url: 'https://course.example.edu/ep1',
      title: 'EP1',
      bodyTextSnippet: 'Lecture content',
      hasPasswordInput: false,
      hasCaptchaFrame: false,
      hasPlayableVideo: true,
      drmDetected: false,
      readyState: 4,
      videoWidth: 1280,
      videoHeight: 720,
      currentTime: 0,
      duration: 5,
      paused: true,
      ended: false,
      playbackRate: 1,
      preservesPitch: true,
      mozPreservesPitch: null,
      webkitPreservesPitch: null,
      videoErrorCode: null,
      videoErrorMessage: null,
      rect: { x: 160, y: 74, width: 960, height: 540 },
      ...overrides
    };
  }

  it('enforces mute ordering, per-episode fresh windows, APM disable, and cross-origin rect-only fallback', async () => {
    const eventsLog: string[] = [];
    const createdWinIds: number[] = [];
    const recorderSessions: string[] = [];
    const capturePageCalls: Array<{ rect: unknown; opts: unknown }> = [];
    const ingestedChunks: Array<{ taskId: string; sessionId: string; final?: boolean; wavLen: number }> = [];
    let currentFrameCapture: (() => Promise<CapturedCourseFrame | null>) | null = null;
    let activeWinId = 100;
    let pollStep = 0;

    let handlers: {
      onChunk: (sessionId: string, sampleRate: number, chunk: Float32Array) => void;
      onEvent: (sessionId: string, event: string, detail: Record<string, unknown> | null) => void;
    } | null = null;
    let intentState: BackgroundCaptureIntent | null = null;
    let activeTarget: unknown = null;

    const recorder: BgRecorderBridge = {
      getWebContentsId: async () => 55,
      start: async (sessionId, opts) => {
        expect(opts?.audioConstraints).toEqual(BG_RECORDER_AUDIO_CONSTRAINTS);
        recorderSessions.push(sessionId);
        eventsLog.push(`rec-start:${sessionId}`);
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
      stop: async (sessionId) => {
        eventsLog.push(`rec-stop:${sessionId}`);
        return {
          sessionId,
          sampleRate: 48_000,
          samplesSent: 48_000,
          durationSec: 1,
          callbacks: 10
        };
      },
      setHandlers: (h) => {
        handlers = h;
      },
      dispose: async () => undefined
    };

    const service: BgSessionServiceAdapter = {
      startBackgroundWebSession: async (input, captureFrame) => {
        currentFrameCapture = captureFrame;
        const sid = `bg-ses-${recorderSessions.length + 1}`;
        eventsLog.push(`svc-start:${sid}`);
        return {
          ok: true,
          captureSessionId: sid,
          task: {
            id: `task-${sid}`,
            kind: 'web_distill',
            status: 'preparing',
            title: input.title ?? 'ep',
            subject: '',
            course: '',
            lesson: '',
            sourceUrl: input.url ?? '',
            localPath: null,
            day: '2026-12-31',
            progress: 0,
            progressLabel: '',
            frameCount: 0,
            segmentCount: 0,
            createdAt: '',
            updatedAt: ''
          } as DistillTask
        };
      },
      ingestBackgroundAudioChunk: async (payload) => {
        ingestedChunks.push({
          taskId: payload.taskId,
          sessionId: payload.captureSessionId,
          final: payload.final,
          wavLen: payload.wav.byteLength
        });
        eventsLog.push(`chunk:${payload.captureSessionId}:final=${String(payload.final)}`);
        return { ok: true, persisted: true };
      },
      sealBackgroundWebSession: async (taskId, sid, options) => {
        eventsLog.push(`svc-seal:${sid}:${options?.reason}`);
        return {
          ok: options?.reason === 'ended',
          task: { id: taskId, status: 'ready_for_agent', pendingAudioChunks: 1 } as DistillTask,
          needsOfflineAsr: true
        };
      }
    };

    const createWindow = async (): Promise<BgHiddenWindowHandle> => {
      const id = ++activeWinId;
      createdWinIds.push(id);
      let loadedUrl = '';
      let destroyed = false;
      pollStep = 0;
      return {
        webContentsId: id,
        setAudioMuted: (muted) => eventsLog.push(`mute:${id}:${muted}`),
        loadURL: async (url) => {
          loadedUrl = url;
          eventsLog.push(`load:${id}`);
        },
        getURL: () => loadedUrl,
        getTitle: () => `Video ${id}`,
        getContentBounds: () => ({ width: 1280, height: 720 }),
        getZoomFactor: () => 1,
        executeJavaScript: async <T,>(script: string): Promise<T> => {
          if (script.includes('v.play()')) {
            eventsLog.push(`play:${id}`);
            // Emit real PCM chunk while playing and invoke cross-origin frame capture while window is alive.
            handlers?.onChunk(
              `bg-ses-${recorderSessions.length}`,
              48_000,
              makeSineFloat32(1000, 48_000, 1.0)
            );
            if (currentFrameCapture) {
              const liveFrame = await currentFrameCapture();
              eventsLog.push(`frame:${liveFrame?.captureSource ?? 'null'}`);
            }
            return { ok: true, paused: false, currentTime: 0.1 } as T;
          }
          if (script.includes('v.pause()') && !script.includes('playbackRate =')) {
            eventsLog.push(`pause:${id}`);
            return { ok: true, paused: true, currentTime: 5, ended: true } as T;
          }
          if (script.includes('playbackRate =')) {
            return { ok: true, paused: true, currentTime: 0, duration: 5, playbackRate: 1 } as T;
          }
          if (script.includes('__sdPickVideo')) {
            // Simulate cross-origin tainted canvas on Tier-1 VIDEO_FRAME_PROBE.
            return {
              found: true,
              ok: false,
              reason: 'tainted',
              currentTime: 1,
              duration: 5,
              paused: false,
              ended: false,
              videoWidth: 1280,
              videoHeight: 720,
              contentRect: { x: 160, y: 74, width: 960, height: 540 }
            } as T;
          }
          pollStep += 1;
          return makeBaseProbe({
            url: loadedUrl,
            currentTime: pollStep >= 2 ? 5 : 1,
            ended: pollStep >= 2
          }) as T;
        },
        capturePageRect: async (rect, opts) => {
          capturePageCalls.push({ rect, opts });
          return makeTinyPng();
        },
        isDestroyed: () => destroyed,
        destroy: () => {
          destroyed = true;
          eventsLog.push(`destroy:${id}`);
        }
      };
    };

    const host = new BackgroundWebPrepareHost({
      createWindow,
      recorder,
      service,
      intentRegistry: {
        setIntent: (i) => {
          intentState = i;
        },
        getIntent: () => intentState,
        getActiveTargetWebContents: () => activeTarget as never,
        setActiveTargetWebContents: (wc) => {
          activeTarget = wc;
        }
      },
      videoFrameProbeScript: '/* __sdPickVideo */',
      platform: 'darwin',
      pollIntervalMs: 1,
      settleMs: 1,
      tailDrainMs: 1
    });

    const ep1 = await host.runItem(
      {
        id: 'item-1',
        batchId: 'b1',
        sortOrder: 0,
        deskItemId: null,
        taskId: null,
        sourceUrl: 'https://course.example.edu/ep1',
        canonicalKey: 'ep1',
        title: 'EP1',
        platformKey: 'course.example.edu',
        route: 'web',
        status: 'recording',
        reasonCode: null,
        reasonText: null,
        attempt: 1,
        createdAt: '',
        updatedAt: '',
        rawSourceUrl: 'https://course.example.edu/ep1'
      },
      new AbortController().signal
    );
    expect(ep1).toEqual({ ok: true, taskId: 'task-bg-ses-1', needsOfflineAsr: true });

    // Cross-origin tainted frame fell back strictly to capturePageRect({ stayHidden: true }).
    expect(eventsLog).toContain('frame:video-rect');
    expect(capturePageCalls).toHaveLength(1);
    expect(capturePageCalls[0]!.opts).toEqual({ stayHidden: true });
    expect(await currentFrameCapture?.()).toBeNull(); // window destroyed after episode!

    // Check strict macOS mute order & teardown order for EP1:
    expect(eventsLog.indexOf('mute:101:true')).toBeLessThan(eventsLog.indexOf('load:101'));
    expect(eventsLog.indexOf('rec-start:bg-ses-1')).toBeLessThan(eventsLog.indexOf('play:101'));
    expect(eventsLog).not.toContain('mute:101:false'); // macOS stays muted!
    expect(eventsLog.indexOf('pause:101')).toBeLessThan(eventsLog.indexOf('rec-stop:bg-ses-1'));
    expect(eventsLog.indexOf('rec-stop:bg-ses-1')).toBeLessThan(eventsLog.indexOf('svc-seal:bg-ses-1:ended'));
    expect(eventsLog.indexOf('svc-seal:bg-ses-1:ended')).toBeLessThan(eventsLog.indexOf('destroy:101'));

    // Run EP2 and verify a brand-new window & brand-new session were created.
    const ep2 = await host.runItem(
      {
        id: 'item-2',
        batchId: 'b1',
        sortOrder: 1,
        deskItemId: null,
        taskId: null,
        sourceUrl: 'https://course.example.edu/ep2',
        canonicalKey: 'ep2',
        title: 'EP2',
        platformKey: 'course.example.edu',
        route: 'web',
        status: 'recording',
        reasonCode: null,
        reasonText: null,
        attempt: 1,
        createdAt: '',
        updatedAt: '',
        rawSourceUrl: 'https://course.example.edu/ep2'
      },
      new AbortController().signal
    );
    expect(ep2.ok).toBe(true);
    expect(createdWinIds).toEqual([101, 102]);
    expect(recorderSessions).toEqual(['bg-ses-1', 'bg-ses-2']);
    expect(capturePageCalls).toHaveLength(2);
    expect(ingestedChunks.filter((c) => c.final)).toHaveLength(2);
    expect(ingestedChunks[0]!.wavLen).toBeGreaterThan(30_000);
    expect(intentState).toBeNull();
  });

  it('drops trailing silence chunks immediately on track-ended and downgrades 2x to 1x when preservesPitch=false', async () => {
    let handlers: {
      onChunk: (sessionId: string, sampleRate: number, chunk: Float32Array) => void;
      onEvent: (sessionId: string, event: string, detail: Record<string, unknown> | null) => void;
    } | null = null;
    const unmutedEvents: boolean[] = [];
    let appliedPlaybackRate: number | null = null;
    let ingestedBytes = 0;

    const host = new BackgroundWebPrepareHost({
      platform: 'win32', // non-macOS unmutes ONLY while active capture runs
      preferredPlaybackRate: 2,
      pollIntervalMs: 10,
      settleMs: 1,
      tailDrainMs: 1,
      createWindow: async () => {
        let destroyed = false;
        return {
          webContentsId: 300,
          setAudioMuted: (muted) => unmutedEvents.push(muted),
          loadURL: async () => undefined,
          getURL: () => 'https://course.example.edu/ep-pitch',
          getTitle: () => 'Pitch Test',
          getContentBounds: () => ({ width: 1280, height: 720 }),
          getZoomFactor: () => 1,
          executeJavaScript: async <T,>(script: string): Promise<T> => {
            if (script.includes('playbackRate =')) {
              const m = /playbackRate = ([0-9.]+)/.exec(script);
              appliedPlaybackRate = m ? Number(m[1]) : null;
              return { ok: true, paused: true, currentTime: 0, duration: 10 } as T;
            }
            if (script.includes('v.play()')) {
              handlers?.onChunk('bg-track-end', 48_000, makeSineFloat32(440, 48_000, 0.6));
              // Fire track-ended, then attempt to inject a trailing silence chunk!
              handlers?.onEvent('bg-track-end', 'track-ended', { readyState: 'ended' });
              handlers?.onChunk('bg-track-end', 48_000, new Float32Array(48_000 * 3));
              return { ok: true, paused: false, currentTime: 0.6 } as T;
            }
            if (script.includes('v.pause()')) {
              return { ok: true, paused: true, currentTime: 0.6, ended: false } as T;
            }
            return makeBaseProbe({
              url: 'https://course.example.edu/ep-pitch',
              preservesPitch: false,
              duration: 10
            }) as T;
          },
          capturePageRect: async () => makeTinyPng(),
          isDestroyed: () => destroyed,
          destroy: () => {
            destroyed = true;
          }
        };
      },
      recorder: {
        getWebContentsId: async () => 56,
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
          handlers = h;
        },
        dispose: async () => undefined
      },
      service: {
        startBackgroundWebSession: async () => ({
          ok: true,
          captureSessionId: 'bg-track-end',
          task: { id: 'task-te' } as DistillTask
        }),
        ingestBackgroundAudioChunk: async (payload) => {
          ingestedBytes += payload.wav.byteLength;
          return { ok: true, persisted: true };
        },
        sealBackgroundWebSession: async (taskId) => ({
          ok: true,
          task: { id: taskId, status: 'preparing' } as DistillTask,
          needsOfflineAsr: false
        })
      },
      intentRegistry: {
        setIntent: () => undefined,
        getIntent: () => null,
        getActiveTargetWebContents: () => null,
        setActiveTargetWebContents: () => undefined
      },
      videoFrameProbeScript: '/* probe */'
    });

    const result = await host.runItem(
      {
        id: 'item-te',
        batchId: 'b1',
        sortOrder: 0,
        deskItemId: null,
        taskId: null,
        sourceUrl: 'https://course.example.edu/ep-pitch',
        canonicalKey: 'ep-pitch',
        title: 'Pitch Test',
        platformKey: 'course.example.edu',
        route: 'web',
        status: 'recording',
        reasonCode: null,
        reasonText: null,
        attempt: 1,
        createdAt: '',
        updatedAt: '',
        rawSourceUrl: 'https://course.example.edu/ep-pitch'
      },
      new AbortController().signal
    );

    expect(appliedPlaybackRate).toBe(1); // downgraded from 2x because preservesPitch=false!
    expect(unmutedEvents[0]).toBe(true); // muted on creation
    expect(unmutedEvents).toContain(false); // non-macOS unmuted only while active
    expect(unmutedEvents.at(-1)).toBe(true); // re-muted before stopping stream
    // Only the 0.6s chunk (~19 KB WAV at 16 kHz mono 16-bit) landed; 3s silence dropped!
    expect(ingestedBytes).toBeGreaterThan(15_000);
    expect(ingestedBytes).toBeLessThan(25_000);
    expect(result.ok).toBe(false);
  });

  it('validates pure protocol helpers: 16k WAV encoding, preservesPitch, rect clamping, login/DRM classification', () => {
    const encoded = encodeChunksTo16kMonoWav([makeSineFloat32(1000, 48_000, 1.0)], 48_000);
    const wavPath = path.join(os.tmpdir(), `sd-a2-wav-${Date.now()}.wav`);
    fs.writeFileSync(wavPath, encoded.wav);
    try {
      const info = readWavInfo(wavPath);
      expect(info?.sampleRate).toBe(16_000);
      expect(info?.channels).toBe(1);
      expect(info?.bitsPerSample).toBe(16);
      expect(info?.durationSeconds).toBeCloseTo(1.0, 2);
    } finally {
      fs.rmSync(wavPath, { force: true });
    }

    expect(resolveSafePlaybackRate({ preferredRate: 2, preservesPitch: true })).toBe(2);
    expect(resolveSafePlaybackRate({ preferredRate: 2, preservesPitch: false })).toBe(1);
    expect(resolveSafePlaybackRate({ preferredRate: 1, preservesPitch: true })).toBe(1);
    expect(clampBgVideoRect({ x: 100, y: 50, width: 960, height: 540 }, { width: 1280, height: 720 }, 1)).toEqual({
      x: 100,
      y: 50,
      width: 960,
      height: 540
    });
    expect(clampBgVideoRect({ x: 0, y: 0, width: 20, height: 20 }, { width: 1280, height: 720 }, 1)).toBeNull();
    expect(classifyBgPageAccessIssue({ url: 'https://passport.bilibili.com/login', hasPlayableVideo: false })?.reasonCode).toBe('needs_login');
    expect(classifyBgPageAccessIssue({ url: 'https://course.example.edu/ep1', bodyTextSnippet: '登录', hasPlayableVideo: true })).toBeNull();
    expect(classifyBgPageAccessIssue({ url: 'https://course.example.edu/ep1', drmDetected: true, hasPlayableVideo: true })?.reasonCode).toBe('drm_protected');
    expect(classifyBgPageAccessIssue({ url: 'https://course.example.edu/ep1', hasCaptchaFrame: true, hasPlayableVideo: false })?.reasonCode).toBe('captcha_required');
  });

  it('returns structured needs_action for no-video / login wall / autoplay block and never crashes', async () => {
    const makeHost = (scenario: 'no-video' | 'login' | 'autoplay') =>
      new BackgroundWebPrepareHost({
        videoReadyTimeoutMs: 40,
        pollIntervalMs: 5,
        settleMs: 0,
        tailDrainMs: 0,
        createWindow: async () => {
          let destroyed = false;
          return {
            webContentsId: 401,
            setAudioMuted: () => undefined,
            loadURL: async () => undefined,
            getURL: () =>
              scenario === 'login' ? 'https://accounts.example.edu/login' : 'https://course.example.edu/x',
            getTitle: () => 'Test',
            getContentBounds: () => ({ width: 1280, height: 720 }),
            getZoomFactor: () => 1,
            executeJavaScript: async <T,>(script: string): Promise<T> => {
              if (scenario === 'autoplay' && script.includes('v.play()')) {
                return { ok: false, errorName: 'NotAllowedError', errorMessage: 'blocked' } as T;
              }
              if (scenario === 'no-video') {
                return makeBaseProbe({ found: false, hasPlayableVideo: false, rect: null }) as T;
              }
              return makeBaseProbe({ url: 'https://course.example.edu/x' }) as T;
            },
            capturePageRect: async () => null,
            isDestroyed: () => destroyed,
            destroy: () => {
              destroyed = true;
            }
          };
        },
        recorder: {
          getWebContentsId: async () => 58,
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
            captureSessionId: 's-na',
            task: { id: 't-na' } as DistillTask
          }),
          ingestBackgroundAudioChunk: async () => ({ ok: true, persisted: true }),
          sealBackgroundWebSession: async () => ({ ok: false, task: null, needsOfflineAsr: false })
        },
        intentRegistry: {
          setIntent: () => undefined,
          getIntent: () => null,
          getActiveTargetWebContents: () => null,
          setActiveTargetWebContents: () => undefined
        },
        videoFrameProbeScript: '/* probe */'
      });

    const baseItem = {
      id: 'item-na',
      batchId: 'b1',
      sortOrder: 0,
      deskItemId: null,
      taskId: null,
      sourceUrl: 'https://course.example.edu/x',
      canonicalKey: 'x',
      title: 'X',
      platformKey: 'course.example.edu',
      route: 'web' as const,
      status: 'recording' as const,
      reasonCode: null,
      reasonText: null,
      attempt: 1,
      createdAt: '',
      updatedAt: '',
      rawSourceUrl: 'https://course.example.edu/x'
    };

    const rNoVideo = await makeHost('no-video').runItem(baseItem, new AbortController().signal);
    expect(rNoVideo.needsAction).toBe(true);
    expect(rNoVideo.reasonCode).toBe('no_video_detected');

    const rLogin = await makeHost('login').runItem(baseItem, new AbortController().signal);
    expect(rLogin.needsAction).toBe(true);
    expect(rLogin.reasonCode).toBe('needs_login');

    const rAutoplay = await makeHost('autoplay').runItem(baseItem, new AbortController().signal);
    expect(rAutoplay.needsAction).toBe(true);
    expect(rAutoplay.reasonCode).toBe('autoplay_blocked');
  });
});

describe('Item 310 A2 — VideoDistillServiceImpl background session isolation & Item 301 resume', () => {
  it('isolates background (taskId, captureSessionId) from foreground this.session and preserves resumable coverage on yield', async () => {
    const { ctx, taskStore } = createTempEnv();
    const service = new VideoDistillServiceImpl({ scenePollMs: 1000, finalChunkGraceMs: 20 });
    service.setContext(ctx);
    const png = makeTinyPng();

    // 1. Start foreground session on Bilibili.
    const fgStart = await service.startWebDistill(
      {
        mode: 'auto_capture',
        url: 'https://www.bilibili.com/video/BV1fg0000001',
        title: '前台课程',
        captureAudio: true,
        asrMode: 'offline'
      },
      async () => ({
        png,
        anchorSeconds: 1,
        durationSeconds: 120,
        title: '前台课程',
        url: 'https://www.bilibili.com/video/BV1fg0000001',
        paused: false,
        captureSource: 'video-canvas'
      })
    );
    expect(fgStart.ok).toBe(true);
    const fgStateBefore = service.getAutoCaptureState() as { taskId: string; captureSessionId?: string };
    expect(fgStateBefore.taskId).toBe(fgStart.task!.id);

    // 2. Start isolated background session on another site.
    const bgStart = await service.startBackgroundWebSession(
      {
        mode: 'auto_capture',
        url: 'https://course.example.edu/lesson-1',
        title: '后台课程',
        captureAudio: true,
        asrMode: 'offline',
        durationSeconds: 60
      },
      async () => ({
        png,
        anchorSeconds: 4,
        durationSeconds: 60,
        title: '后台课程',
        url: 'https://course.example.edu/lesson-1',
        paused: false,
        captureSource: 'video-rect'
      })
    );
    expect(bgStart.ok).toBe(true);
    expect(bgStart.captureSessionId).toBeTruthy();
    expect(bgStart.task!.id).not.toBe(fgStart.task!.id);

    // Foreground getAutoCaptureState() MUST stay bound to foreground!
    const fgStateDuring = service.getAutoCaptureState() as { taskId: string; captureSessionId?: string };
    expect(fgStateDuring.taskId).toBe(fgStart.task!.id);
    expect(fgStateDuring.captureSessionId).toBe(fgStateBefore.captureSessionId);

    // Cross-route rejection: foreground sessionId rejected by ingestBackgroundAudioChunk!
    const crossReject = await service.ingestBackgroundAudioChunk({
      taskId: fgStart.task!.id,
      captureSessionId: fgStateBefore.captureSessionId!,
      wav: new Uint8Array(encodeChunksTo16kMonoWav([makeSineFloat32(440, 16_000, 1)], 16_000).wav),
      durationSeconds: 1,
      windowEndSeconds: 1,
      sampleRate: 16_000,
      chunkSeq: 1
    });
    expect(crossReject.ok).toBe(false);

    // Ingest real 16k WAV into background session.
    const bgWav = encodeChunksTo16kMonoWav([makeSineFloat32(1000, 16_000, 2)], 16_000).wav;
    const bgChunk = await service.ingestBackgroundAudioChunk({
      taskId: bgStart.task!.id,
      captureSessionId: bgStart.captureSessionId!,
      wav: new Uint8Array(bgWav),
      durationSeconds: 2,
      videoStartSeconds: 0,
      videoEndSeconds: 2,
      windowEndSeconds: 2,
      sampleRate: 16_000,
      chunkSeq: 1,
      courseUrl: 'https://course.example.edu/lesson-1',
      splitReason: 'pause',
      final: true
    });
    expect(bgChunk.ok).toBe(true);
    expect(bgChunk.persisted).toBe(true);

    // Yield background session: saves Item 301 resumable state, leaves foreground untouched!
    const yielded = await service.sealBackgroundWebSession(
      bgStart.task!.id,
      bgStart.captureSessionId!,
      { reason: 'yield', tailConfirmed: true, note: '前台正在看同站课程，已让行' }
    );
    expect(yielded.ok).toBe(true);
    expect(yielded.needsOfflineAsr).toBe(false);
    const savedBg = taskStore.getTask(bgStart.task!.id)!;
    expect(savedBg.status).toBe('preparing');
    expect(savedBg.interruptedAt).toBeTruthy();
    expect(savedBg.pendingAudioChunks).toBeGreaterThanOrEqual(1);
    expect(service.getAutoCaptureState().taskId).toBe(fgStart.task!.id);

    // Resume background session: reuses exact same taskId and reports resumeSeekSeconds >= 2!
    const resumed = await service.startBackgroundWebSession(
      {
        mode: 'auto_capture',
        url: 'https://course.example.edu/lesson-1',
        title: '后台课程',
        captureAudio: true,
        asrMode: 'offline',
        resumeTaskId: bgStart.task!.id
      },
      async () => null
    );
    expect(resumed.ok).toBe(true);
    expect(resumed.task!.id).toBe(bgStart.task!.id);
    expect(resumed.resumeSeekSeconds).toBeGreaterThanOrEqual(2);

    // Ingest remaining [2, 60] audio chunk so the resumed 60s episode reaches complete coverage before natural ended.
    const restWav = encodeChunksTo16kMonoWav([makeSineFloat32(880, 16_000, 1)], 16_000).wav;
    const restChunk = await service.ingestBackgroundAudioChunk({
      taskId: resumed.task!.id,
      captureSessionId: resumed.captureSessionId!,
      wav: new Uint8Array(restWav),
      durationSeconds: 1,
      videoStartSeconds: 2,
      videoEndSeconds: 60,
      windowEndSeconds: 60,
      sampleRate: 16_000,
      chunkSeq: 1,
      courseUrl: 'https://course.example.edu/lesson-1',
      splitReason: 'stop',
      final: true
    });
    expect(restChunk.ok).toBe(true);

    // Seal on natural ended -> ready_for_agent + needsOfflineAsr=true; foreground STILL alive!
    const finished = await service.sealBackgroundWebSession(
      resumed.task!.id,
      resumed.captureSessionId!,
      { reason: 'ended', tailConfirmed: true }
    );
    expect(finished.ok).toBe(true);
    expect(finished.needsOfflineAsr).toBe(true);
    expect(taskStore.getTask(bgStart.task!.id)!.status).toBe('ready_for_agent');
    expect(service.getAutoCaptureState().active).toBe(true);
    expect(service.getAutoCaptureState().taskId).toBe(fgStart.task!.id);

    await service.dispose();
  });
});

describe('Item 310 A2 — PrepareQueueScheduler foreground same-site yield, needs_action skip, fallback & ASR handoff', () => {
  it('defers same-site queued web items, yields active recording preserving taskId, and runs other sites immediately', async () => {
    const { taskStore } = createTempEnv();
    const biliTask = taskStore.createTask({
      kind: 'web_distill',
      status: 'preparing',
      title: 'B站课程',
      sourceUrl: 'https://www.bilibili.com/video/BV1yield00001',
      day: '2026-12-31',
      interruptedAt: '2026-12-31T00:00:00Z'
    });
    const ytTask = taskStore.createTask({
      kind: 'web_distill',
      status: 'queued',
      title: 'YT课程',
      sourceUrl: 'https://www.youtube.com/watch?v=ytYield0001',
      day: '2026-12-31'
    });

    const biliStarted = deferred<void>();
    const ytStarted = deferred<void>();
    const ytFinish = deferred<void>();
    const webCalls: string[] = [];

    const runner: BackgroundWebPrepareRunner = {
      isAvailable: () => true,
      runItem: async (item, signal) => {
        webCalls.push(item.platformKey);
        if (item.platformKey === 'bilibili') {
          biliStarted.resolve();
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return {
            ok: false,
            paused: true,
            yielded: true,
            taskId: biliTask.id,
            reasonCode: 'foreground_same_site_yield',
            reasonText: '前台正在看同站课程，已让行'
          };
        }
        ytStarted.resolve();
        await ytFinish.promise;
        return { ok: true, taskId: ytTask.id, needsOfflineAsr: false };
      }
    };

    const scheduler = new PrepareQueueScheduler({
      taskStore,
      webRunner: runner,
      downloadAndSplit: async (req) => ({
        ok: false,
        task: null,
        needsOfflineAsr: false,
        aborted: false,
        reasonCode: 'unsupported_direct_download',
        reasonText: '不支持直下',
        rateLimited: false,
        eligibleForWebFallback: req.item.platformKey === 'bilibili' || req.item.platformKey === 'youtube'
      }),
      runOfflineAsr: async () => ({ ok: true })
    });

    const enq = scheduler.enqueue({ source: 'tasks', itemIds: [biliTask.id, ytTask.id] });
    expect(enq.ok).toBe(true);
    if (!enq.ok || !enq.batch) throw new Error('expected batch');

    await biliStarted.promise;
    // User opens Bilibili in foreground -> active background Bilibili yields, YouTube takes the freed web slot!
    scheduler.notifyForegroundPlatform('bilibili');
    await ytStarted.promise;

    const midView = scheduler.getBatchView(enq.batch.id)!;
    const biliRow = midView.items.find((i) => i.platformKey === 'bilibili')!;
    expect(biliRow.status).toBe('paused');
    expect(biliRow.taskId).toBe(biliTask.id);
    expect(biliRow.reasonCode).toBe('foreground_same_site_yield');
    expect(biliRow.reasonText).toContain('前台正在看同站课程，已让行');

    ytFinish.resolve();
    await waitFor(() => scheduler.getBatchView(enq.batch!.id)!.items.find((i) => i.platformKey === 'youtube')?.status === 'done');
    expect(webCalls).toEqual(['bilibili', 'youtube']);
  });

  it('auto-falls back once on download rejection, skips needs_action to next episode, and overlaps offline ASR with next web capture', async () => {
    const { taskStore } = createTempEnv();
    const t1 = taskStore.createTask({
      kind: 'web_distill',
      status: 'queued',
      title: 'EP1-NoVideo',
      sourceUrl: 'https://course.example.edu/ep1',
      day: '2026-12-31'
    });
    const t2 = taskStore.createTask({
      kind: 'web_distill',
      status: 'queued',
      title: 'EP2-OkWithAsr',
      sourceUrl: 'https://course.example.edu/ep2',
      day: '2026-12-31'
    });
    const t3 = taskStore.createTask({
      kind: 'web_distill',
      status: 'queued',
      title: 'EP3-NextWeb',
      sourceUrl: 'https://course.example.edu/ep3',
      day: '2026-12-31'
    });

    const dlAttempts = new Map<string, number>();
    const webAttempts = new Map<string, number>();
    const asrStarted = deferred<void>();
    const ep3Started = deferred<void>();
    const asrFinish = deferred<void>();

    const scheduler = new PrepareQueueScheduler({
      taskStore,
      webRunner: {
        isAvailable: () => true,
        runItem: async (item) => {
          webAttempts.set(item.title, (webAttempts.get(item.title) ?? 0) + 1);
          if (item.title === 'EP1-NoVideo') {
            return {
              ok: false,
              needsAction: true,
              reasonCode: 'no_video_detected',
              reasonText: '未检测到可播放视频 · 在学习台打开'
            };
          }
          if (item.title === 'EP2-OkWithAsr') {
            return { ok: true, taskId: t2.id, needsOfflineAsr: true };
          }
          ep3Started.resolve();
          return { ok: true, taskId: t3.id, needsOfflineAsr: false };
        }
      },
      downloadAndSplit: async (req) => {
        dlAttempts.set(req.item.title, (dlAttempts.get(req.item.title) ?? 0) + 1);
        return {
          ok: false,
          task: null,
          needsOfflineAsr: false,
          aborted: false,
          reasonCode: 'unsupported_direct_download',
          reasonText: '不支持直下',
          rateLimited: false,
          eligibleForWebFallback: true
        };
      },
      runOfflineAsr: async () => {
        asrStarted.resolve();
        await asrFinish.promise;
        return { ok: true };
      }
    });

    const enq = scheduler.enqueue({ source: 'tasks', itemIds: [t1.id, t2.id, t3.id] });
    expect(enq.ok).toBe(true);
    if (!enq.ok || !enq.batch) throw new Error('expected batch');

    // EP1 failed with needs_action and skipped; EP2 finished web and entered offline ASR;
    // EP3 started web capture concurrently while EP2's ASR was still running!
    await asrStarted.promise;
    await ep3Started.promise;
    asrFinish.resolve();
    await waitFor(() => scheduler.getBatchView(enq.batch!.id)!.status === 'completed');

    const finalView = scheduler.getBatchView(enq.batch.id)!;
    expect(finalView.items.find((i) => i.title === 'EP1-NoVideo')?.status).toBe('needs_action');
    expect(finalView.items.find((i) => i.title === 'EP2-OkWithAsr')?.status).toBe('done');
    expect(finalView.items.find((i) => i.title === 'EP3-NextWeb')?.status).toBe('done');
    // Each item fell back to web at most once (no retry loop).
    expect(webAttempts.get('EP1-NoVideo')).toBe(1);
    expect(webAttempts.get('EP2-OkWithAsr')).toBe(1);
    expect(webAttempts.get('EP3-NextWeb')).toBe(1);
  });

  it('defers queued same-site web items before opening a window and resumes when foreground leaves', async () => {
    const { taskStore } = createTempEnv();
    const t = taskStore.createTask({
      kind: 'web_distill',
      status: 'queued',
      title: 'Deferred-EP',
      sourceUrl: 'https://www.bilibili.com/video/BV1defer00001',
      day: '2026-12-31'
    });
    let webRuns = 0;
    const scheduler = new PrepareQueueScheduler({
      taskStore,
      webRunner: {
        isAvailable: () => true,
        runItem: async () => {
          webRuns += 1;
          return { ok: true, taskId: t.id, needsOfflineAsr: false };
        }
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
      runOfflineAsr: async () => ({ ok: true })
    });

    scheduler.notifyForegroundPlatform('bilibili');
    const enq = scheduler.enqueue({ source: 'tasks', itemIds: [t.id] });
    expect(enq.ok).toBe(true);
    if (!enq.ok || !enq.batch) throw new Error('expected batch');
    await waitFor(
      () => scheduler.getBatchView(enq.batch!.id)!.items[0]?.reasonCode === 'foreground_same_site_yield'
    );
    expect(webRuns).toBe(0);
    expect(scheduler.getBatchView(enq.batch.id)!.items[0]!.status).toBe('queued');
    expect(scheduler.getBatchView(enq.batch.id)!.items[0]!.reasonText).toContain('前台正在看同站课程，已让行');

    scheduler.notifyForegroundPlatform('youtube');
    await waitFor(() => scheduler.getBatchView(enq.batch!.id)!.items[0]?.status === 'done');
    expect(webRuns).toBe(1);
  });

  it('ships minimal recorder assets enforcing APM disable, videoTrack.stop, and immediate AudioContext close on track-ended', () => {
    const html = fs.readFileSync(
      path.resolve('resources/bg-recorder/recorder.html'),
      'utf8'
    );
    expect(html).toContain('echoCancellation: false');
    expect(html).toContain('noiseSuppression: false');
    expect(html).toContain('autoGainControl: false');
    expect(html).toContain('vt.stop()');
    expect(html).toContain("addEventListener('ended'");
    expect(html).toContain('teardownNodesAndClose(state)');
    expect(html).toContain('AudioWorkletNode');
    expect(html).toContain('createScriptProcessor');

    const preload = fs.readFileSync(path.resolve('src/preload/bgRecorder.ts'), 'utf8');
    expect(preload).toContain("exposeInMainWorld('sdBgRecorder'");
    expect(preload).not.toMatch(/\brequire\s*\(\s*['"](?:node:)?(?:fs|child_process|path|os)['"]\s*\)/);
    expect(preload).not.toMatch(/\bfrom\s+['"](?:node:)?(?:fs|child_process|path|os)['"]/);
  });
});
