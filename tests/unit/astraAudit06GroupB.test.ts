import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const noop = (): void => undefined;
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/studydesk-astra-06-electron-mock',
    setPath: noop,
    setName: noop,
    commandLine: { appendSwitch: noop },
    requestSingleInstanceLock: () => true,
    whenReady: () => new Promise(() => undefined),
    on: noop,
    quit: noop,
    exit: noop
  };
  class FakeBrowserWindow {}
  return {
    app,
    BrowserWindow: FakeBrowserWindow,
    Menu: { setApplicationMenu: noop, buildFromTemplate: () => ({}) },
    WebContentsView: class {},
    dialog: {},
    ipcMain: { handle: noop, on: noop },
    nativeTheme: {},
    session: { defaultSession: {}, fromPartition: () => ({}) },
    protocol: { registerSchemesAsPrivileged: noop, handle: noop },
    clipboard: {},
    shell: {}
  };
});

import { AnnotationStore } from '../../src/core/annotationStore';
import type {
  CapturedCourseFrame,
  PluginKernelContext,
  TranscriberLike
} from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { resetCardTranscribeFences } from '../../src/core/transcribeFence';
import { StudyStore } from '../../src/entities/store/studyStore';
import { VaultPublishLock } from '../../src/entities/notes/vaultPublishLock';
import {
  CARD_AUDIO_RETRY_CHANGED_ERROR,
  enforceExtensionCaptureAsrPrivacy,
  retryCardTranscribe
} from '../../src/main/main';
import {
  assessVaultPublishRuns,
  mergeVaultPublishRunSources
} from '../../src/main/vaultPublishRunStatus';
import {
  buildBackfillCoverageNote,
  evaluateBackfillOutcome
} from '../../src/plugins/video-distill/coverageBackfill';
import {
  computeAudioFileVersion,
  VideoDistillServiceImpl,
  enforceLocalTaskAsrPrivacy,
  resolveLocalVideoSplitParams
} from '../../src/plugins/video-distill/service';
import {
  localFormSubmissionOverrides,
  localPresetFormFor,
  mergeRemainingWebInput,
  submitLocalVideoBatch,
  submitWebUrlBatch
} from '../../src/renderer/src/modules/DistillQueueModule';
import {
  DRAFT_RECOVERY_PREFIX,
  clearDraftRecovery,
  clearDraftRecoveryExact,
  draftRecoveryExactMatches,
  findOwnVerifiedDraftRecovery,
  readDraftRecoveryByExactKey,
  recoveryStorageKey,
  runConflictDraftCopy,
  writeDraftRecovery,
  type LessonNoteRecord,
  type RecoveryStorage
} from '../../src/renderer/src/ui/lessonNoteSaveQueue';
import {
  DISTILL_PRESETS,
  resolveDistillPresetParams,
  type DistillContentPresetId
} from '../../src/shared/distillPolicy';
import type { DistillAudioChunkPayload } from '../../src/shared/ipc';

const DAY = '2026-12-28';
const COURSE = 'Astra #06 GroupB 回归课程';
const LESSON_URL = 'https://example.test/astra/audit-06-group-b';

let tmpRoot = '';

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-astra-06-b-'));
});

afterAll(() => {
  resetCardTranscribeFences();
  vi.unstubAllGlobals();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function makePng(red: number, green: number, blue: number, width = 32, height = 18): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      png.data[offset] = red;
      png.data[offset + 1] = green;
      png.data[offset + 2] = blue;
      png.data[offset + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

function makeWav(seconds = 1, sampleRate = 8_000, fill = 0): Buffer {
  const sampleCount = Math.max(1, Math.round(seconds * sampleRate));
  const dataBytes = sampleCount * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataBytes, 40);
  buffer.fill(fill, 44);
  return buffer;
}

function sha256(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

interface Fixture {
  root: string;
  store: StudyStore;
  tasks: TaskStore;
  annotations: AnnotationStore;
  events: EventBus;
  service: VideoDistillServiceImpl;
  ctx: PluginKernelContext;
  transcribeCalls: Array<{ wavPath: string; context?: unknown }>;
  toasts: Array<{ tone: string; text: string }>;
}

function setupFixture(name: string): Fixture {
  const root = path.join(tmpRoot, name);
  fs.mkdirSync(root, { recursive: true });
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const events = new EventBus();
  const routes = new PluginRouteRegistry();
  const toasts: Array<{ tone: string; text: string }> = [];
  events.on('toast', (payload) => {
    toasts.push({ tone: payload.tone, text: payload.text });
  });
  const transcribeCalls: Array<{ wavPath: string; context?: unknown }> = [];
  const transcriber: TranscriberLike = {
    name: 'whisper-cli',
    detail: 'whisper-cli · ggml-astra06b.bin',
    transcribe: async (wavPath, context) => {
      transcribeCalls.push({ wavPath, context });
      return {
        ok: true,
        segments: [{ time: 0, text: '本地转写' }],
        engine: 'whisper-cli',
        detail: 'whisper-cli · ggml-astra06b.bin'
      };
    }
  };
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot: path.join(root, 'vault'),
    store,
    tasks,
    annotations,
    transcriber,
    events,
    routes,
    getDay: () => DAY,
    getReceiverUrl: () => 'http://127.0.0.1:47822',
    log: () => undefined,
    safeRun: async (_pluginId, _label, fn) => {
      try {
        return await fn();
      } catch {
        return null;
      }
    }
  };
  const service = new VideoDistillServiceImpl({
    scenePollMs: 20,
    finalChunkGraceMs: 20,
    getDefaultAsrProvider: () => 'openai-api'
  });
  service.setContext(ctx);
  return { root, store, tasks, annotations, events, service, ctx, transcribeCalls, toasts };
}

async function closeFixture(fixture: Fixture): Promise<void> {
  await fixture.service.dispose().catch(() => undefined);
  fixture.tasks.close();
  fixture.annotations.close();
  fixture.store.close();
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`condition not met in ${timeoutMs}ms: ${label}`);
}

function saveAudioCard(
  fixture: Fixture,
  id: string,
  taskId: string | null,
  audioRel: string,
  overrides: Partial<Parameters<StudyStore['saveCard']>[0]> = {}
): void {
  fixture.store.saveCard({
    id,
    day: DAY,
    created: new Date().toISOString(),
    source: 'webview',
    track: 'distill',
    course: COURSE,
    courseUrl: LESSON_URL,
    anchorSeconds: 0,
    audio: audioRel,
    transcript: [],
    note: 'astra 06 group b fixture',
    width: 32,
    height: 18,
    png: makePng(1, 2, 3),
    audioOnly: true,
    hasImage: false,
    audioWindowStart: 0,
    audioDurationSeconds: 1,
    taskId,
    ...overrides
  });
}

function createWebTask(
  fixture: Fixture,
  overrides: Partial<Parameters<TaskStore['createTask']>[0]> = {}
): string {
  return fixture.tasks.createTask({
    kind: 'web_distill',
    status: 'ready_for_agent',
    title: 'Astra #06 GroupB',
    course: COURSE,
    lesson: '第 1 讲',
    sourceUrl: LESSON_URL,
    day: DAY,
    progress: 100,
    progressLabel: '等待 Agent 蒸馏',
    coverageNote: '初始覆盖说明',
    asrProvider: 'local-whisper',
    ...overrides
  }).id;
}

function frameSequence(
  frames: Array<{ png: Buffer; anchorSeconds: number; url?: string }>
): () => Promise<CapturedCourseFrame> {
  let cursor = 0;
  return async () => {
    const entry = frames[Math.min(cursor, frames.length - 1)]!;
    cursor += 1;
    return {
      png: entry.png,
      anchorSeconds: entry.anchorSeconds,
      durationSeconds: 120,
      title: COURSE,
      url: entry.url ?? LESSON_URL,
      paused: false,
      captureSource: 'video-canvas',
      playbackRate: 1,
      seeking: false,
      readyState: 4
    };
  };
}

function controllableCapture(initialAnchor: number): {
  captureFrame: () => Promise<CapturedCourseFrame>;
  setAnchor: (seconds: number) => void;
  calls: () => number;
} {
  let anchor = initialAnchor;
  let calls = 0;
  return {
    captureFrame: async () => {
      calls += 1;
      return {
        png: makePng(Math.round(anchor) % 255, 90, 120),
        anchorSeconds: anchor,
        durationSeconds: 120,
        title: COURSE,
        url: LESSON_URL,
        paused: false,
        captureSource: 'video-canvas',
        playbackRate: 1,
        seeking: false,
        readyState: 4
      };
    },
    setAnchor: (seconds: number) => {
      anchor = seconds;
    },
    calls: () => calls
  };
}

function chunkPayload(
  taskId: string,
  chunkSeq: number,
  startSeconds: number,
  endSeconds: number,
  options: {
    final?: boolean;
    wav?: Buffer;
    durationSeconds?: number;
    captureSessionId?: string;
    flushRequestId?: string;
    rendererGeneration?: number;
  } = {}
): DistillAudioChunkPayload {
  return {
    taskId,
    wav: options.wav ?? makeWav(1),
    durationSeconds: options.durationSeconds ?? 1,
    windowEndSeconds: endSeconds,
    sampleRate: 8_000,
    videoStartSeconds: startSeconds,
    videoEndSeconds: endSeconds,
    chunkSeq,
    ...(options.final === true ? { final: true } : {}),
    ...(options.captureSessionId ? { captureSessionId: options.captureSessionId } : {}),
    ...(options.flushRequestId ? { flushRequestId: options.flushRequestId } : {}),
    ...(options.rendererGeneration !== undefined
      ? { rendererGeneration: options.rendererGeneration }
      : {})
  } as DistillAudioChunkPayload;
}

function captureSessionIdOf(fixture: Fixture): string {
  const state = fixture.service.getAutoCaptureState() as { captureSessionId?: string };
  return String(state.captureSessionId ?? '');
}

function createMemoryStorage(): RecoveryStorage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    }
  };
}

// ---------------------------------------------------------------------------
// P0-01: single-card retry ownership fail-closed, zero remote
// ---------------------------------------------------------------------------
describe('Astra #06 P0-01: retry ownership anomalies fail closed with zero remote calls', () => {
  it('forces local for local locks, missing tasks, task query errors and multi-owner chunks', async () => {
    const fetchCalls: string[] = [];
    vi.stubGlobal('fetch', async (input: unknown) => {
      fetchCalls.push(String(input));
      throw new Error('network is forbidden in this offline regression');
    });
    const fixture = setupFixture('p0-01-matrix');
    const originalGetTask = fixture.tasks.getTask.bind(fixture.tasks);
    try {
      const providersUsed: string[] = [];
      const runRetry = async (cardId: string): Promise<boolean> => {
        const resolution = fixture.service.resolveCardAsrProviderForRetry(cardId);
        const privacy = enforceLocalTaskAsrPrivacy({
          taskAsrProvider: resolution.provider,
          requestedProvider: null,
          allowRemoteOverride: false,
          ownership: resolution.ownership,
          lockOk: resolution.ok,
          lockError: resolution.error
        });
        if (!privacy.ok) {
          // Mirrors the main-process integration: a fail-closed resolution
          // returns an explicit error instead of retrying.
          expect(privacy.provider).not.toBe('openai-api');
          return false;
        }
        const result = await retryCardTranscribe(
          {
            store: fixture.store,
            provider: privacy.provider,
            transcriber: {
              transcribe: async (_wavPath, context) => {
                providersUsed.push(context?.provider ?? 'GLOBAL_DEFAULT_OPENAI');
                return {
                  ok: true,
                  segments: [{ time: 0, text: '重试' }],
                  rawUnits: [],
                  engine: 'whisper-cli',
                  detail: 'whisper-cli'
                };
              }
            }
          },
          cardId
        );
        expect(result.ok).toBe(true);
        return true;
      };

      // Normal local task lock: local provider, retried locally.
      const localTask = createWebTask(fixture, { asrProvider: 'local-whisper' });
      const localAudio = fixture.store.writeAudio(DAY, 'p0-local', makeWav(1), 'wav');
      saveAudioCard(fixture, 'p0-local', localTask, localAudio);
      const normal = fixture.service.resolveCardAsrProviderForRetry('p0-local');
      expect(normal).toMatchObject({
        ok: true,
        ownership: 'task',
        provider: 'local-whisper',
        taskId: localTask
      });
      expect(await runRetry('p0-local')).toBe(true);

      // Missing task: fail closed, forced local, no retry.
      const ghostAudio = fixture.store.writeAudio(DAY, 'p0-ghost', makeWav(1), 'wav');
      saveAudioCard(fixture, 'p0-ghost', 'ghost-task-p0', ghostAudio);
      const ghost = fixture.service.resolveCardAsrProviderForRetry('p0-ghost');
      expect(ghost.ok).toBe(false);
      expect(ghost.ownership).toBe('unknown');
      expect(ghost.reason).toBe('task_missing');
      expect(ghost.provider).toBe('local-whisper');
      expect(await runRetry('p0-ghost')).toBe(false);

      // Task query throws: fail closed, forced local, no retry.
      const throwTask = createWebTask(fixture, { asrProvider: 'local-whisper' });
      const throwAudio = fixture.store.writeAudio(DAY, 'p0-throw', makeWav(1), 'wav');
      saveAudioCard(fixture, 'p0-throw', throwTask, throwAudio);
      fixture.tasks.getTask = ((id: string) => {
        if (id === throwTask) throw new Error('SQLITE_BUSY');
        return originalGetTask(id);
      }) as typeof fixture.tasks.getTask;
      const thrown = fixture.service.resolveCardAsrProviderForRetry('p0-throw');
      expect(thrown.ok).toBe(false);
      expect(thrown.reason).toBe('task_query_failed');
      expect(thrown.provider).toBe('local-whisper');
      expect(await runRetry('p0-throw')).toBe(false);
      fixture.tasks.getTask = originalGetTask as typeof fixture.tasks.getTask;

      // Two chunk owners for one card: fail closed, forced local, no retry.
      const ownerA = createWebTask(fixture, { asrProvider: 'local-whisper' });
      const ownerB = createWebTask(fixture, { asrProvider: 'openai-api' });
      const multiAudio = fixture.store.writeAudio(DAY, 'p0-multi', makeWav(1), 'wav');
      saveAudioCard(fixture, 'p0-multi', null, multiAudio);
      fixture.tasks.recordAudioChunk({
        taskId: ownerA,
        cardId: 'p0-multi',
        chunkSeq: 1,
        captureSessionId: 'session-a',
        audioRelPath: multiAudio,
        asrProvider: 'local-whisper'
      });
      fixture.tasks.recordAudioChunk({
        taskId: ownerB,
        cardId: 'p0-multi',
        chunkSeq: 2,
        captureSessionId: 'session-b',
        audioRelPath: multiAudio,
        asrProvider: 'openai-api'
      });
      const multi = fixture.service.resolveCardAsrProviderForRetry('p0-multi');
      expect(multi.ok).toBe(false);
      expect(multi.reason).toBe('owner_conflict');
      expect(multi.provider).toBe('local-whisper');
      expect(await runRetry('p0-multi')).toBe(false);

      // Only a proven standalone manual note may use the caller's default.
      const standaloneAudio = fixture.store.writeAudio(DAY, 'p0-standalone', makeWav(1), 'wav');
      saveAudioCard(fixture, 'p0-standalone', null, standaloneAudio, { track: 'manual' });
      const standalone = fixture.service.resolveCardAsrProviderForRetry('p0-standalone');
      expect(standalone).toMatchObject({ ok: true, ownership: 'standalone', provider: null });
      expect(await runRetry('p0-standalone')).toBe(true);
      expect(providersUsed).toEqual(['local-whisper', 'GLOBAL_DEFAULT_OPENAI']);
      expect(fetchCalls).toEqual([]);
    } finally {
      fixture.tasks.getTask = originalGetTask as typeof fixture.tasks.getTask;
      await closeFixture(fixture);
      vi.unstubAllGlobals();
    }
  }, 60_000);

  it('keeps the durable local privacy marker after the owning task is deleted', async () => {
    const fetchCalls: string[] = [];
    vi.stubGlobal('fetch', async (input: unknown) => {
      fetchCalls.push(String(input));
      throw new Error('network is forbidden in this offline regression');
    });
    const fixture = setupFixture('p0-01-sidecar');
    try {
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: LESSON_URL,
          title: COURSE,
          course: COURSE,
          lesson: '第 1 讲',
          detectionMode: 'scene',
          captureAudio: true,
          asrMode: 'offline',
          asrProvider: 'local-whisper'
        } as Parameters<VideoDistillServiceImpl['startWebDistill']>[0],
        frameSequence([{ png: makePng(3, 4, 5), anchorSeconds: 0 }])
      );
      const taskId = started.task!.id;
      const sessionId = captureSessionIdOf(fixture);
      await waitFor(() => fixture.store.listAllWithMeta().length > 0, 'first frame');
      const chunk = await fixture.service.ingestAudioChunk(
        chunkPayload(taskId, 1, 0, 10, {
          captureSessionId: sessionId,
          wav: makeWav(1, 8_000, 7)
        })
      );
      expect(chunk.ok).toBe(true);
      expect(chunk.cardId).toBeTruthy();
      const card = fixture.store.readCardWithMeta(chunk.cardId!)!;
      const audioAbs = fixture.store.resolveAsset(card.audio!);
      const meta = JSON.parse(fs.readFileSync(`${audioAbs}.meta.json`, 'utf8')) as {
        taskId?: string;
        asrProvider?: string;
        asrLocalOnly?: boolean;
      };
      expect(meta.taskId).toBe(taskId);
      expect(meta.asrProvider).toBe('local-whisper');
      expect(meta.asrLocalOnly).toBe(true);

      expect(fixture.tasks.deleteTask(taskId)).toBe(true);
      const resolution = fixture.service.resolveCardAsrProviderForRetry(chunk.cardId!);
      expect(resolution.ok).toBe(false);
      expect(resolution.reason).toBe('task_missing');
      expect(resolution.provider).toBe('local-whisper');
      expect(fetchCalls).toEqual([]);
      await fixture.service.stopWebDistill();
    } finally {
      await closeFixture(fixture);
      vi.unstubAllGlobals();
    }
  }, 60_000);

  it('rejects an unreadable sidecar instead of treating the card as standalone', () => {
    const fixture = setupFixture('p0-01-unreadable');
    try {
      const audioRel = fixture.store.writeAudio(DAY, 'p0-unreadable', makeWav(1), 'wav');
      const audioAbs = fixture.store.resolveAsset(audioRel);
      fs.writeFileSync(`${audioAbs}.meta.json`, '{not-json', 'utf8');
      saveAudioCard(fixture, 'p0-unreadable', null, audioRel, { track: 'manual' });
      const resolution = fixture.service.resolveCardAsrProviderForRetry('p0-unreadable');
      expect(resolution.ok).toBe(false);
      expect(resolution.reason).toBe('privacy_marker_unreadable');
      expect(resolution.provider).toBe('local-whisper');
    } finally {
      void closeFixture(fixture);
    }
  });

  it('binds one card read to an audio version and rejects a same-path swap with zero remote calls', async () => {
    const fetchCalls: string[] = [];
    vi.stubGlobal('fetch', async (input: unknown) => {
      fetchCalls.push(String(input));
      throw new Error('network is forbidden in this offline regression');
    });
    const fixture = setupFixture('p0-01-single-read-binding');
    const withMetaSpy = vi.spyOn(fixture.store, 'readCardWithMeta');
    const readCardSpy = vi.spyOn(fixture.store, 'readCard');
    const findDaySpy = vi.spyOn(fixture.store, 'findCardDay');
    try {
      const remoteTask = createWebTask(fixture, { asrProvider: 'openai-api' });
      const audioRel = fixture.store.writeAudio(DAY, 'p0-bind', makeWav(1, 8_000, 3), 'wav');
      saveAudioCard(fixture, 'p0-bind', remoteTask, audioRel);

      const resolution = fixture.service.resolveCardAsrProviderForRetry('p0-bind');
      expect(resolution).toMatchObject({
        ok: true,
        ownership: 'task',
        provider: 'openai-api',
        taskId: remoteTask
      });
      expect(resolution.binding).toMatchObject({
        day: DAY,
        cardId: 'p0-bind',
        taskId: remoteTask,
        canonicalAudioPath: audioRel
      });
      expect(resolution.binding?.audioVersion).toBe(
        computeAudioFileVersion(fixture.store.resolveAsset(audioRel))
      );
      expect(withMetaSpy).toHaveBeenCalledTimes(1);

      // Same card id + same canonical path, but the actual local audio bytes swap.
      const audioAbs = fixture.store.resolveAsset(audioRel);
      fs.writeFileSync(audioAbs, makeWav(1, 8_000, 9));
      const transcriberCalls: Array<{ audioPath: string; provider?: string }> = [];
      const result = await retryCardTranscribe(
        {
          store: fixture.store,
          binding: resolution.binding,
          provider: 'openai-api',
          transcriber: {
            transcribe: async (audioPath, context) => {
              transcriberCalls.push({ audioPath, provider: context?.provider });
              return {
                ok: true,
                segments: [{ time: 0, text: '不应执行' }],
                engine: 'whisper-cli',
                detail: 'fake'
              };
            }
          }
        },
        'p0-bind'
      );
      expect(result.ok).toBe(false);
      expect(result.error).toBe(CARD_AUDIO_RETRY_CHANGED_ERROR);
      expect(transcriberCalls).toEqual([]);
      expect(fetchCalls).toEqual([]);
      // The executor never re-read the card: total readCardWithMeta is still 1.
      expect(withMetaSpy).toHaveBeenCalledTimes(1);
      expect(readCardSpy).not.toHaveBeenCalled();
      expect(findDaySpy).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      await closeFixture(fixture);
      vi.unstubAllGlobals();
    }
  });

  it('gates extension captures carrying a local taskId with zero remote calls on query failure', async () => {
    const fixture = setupFixture('p0-01-extension-task-gate');
    const originalGetTask = fixture.tasks.getTask.bind(fixture.tasks);
    try {
      const localTask = createWebTask(fixture, { asrProvider: 'local-whisper' });
      const audioRel = fixture.store.writeAudio(DAY, 'ext-local', makeWav(1, 8_000, 4), 'webm');
      saveAudioCard(fixture, 'ext-local', localTask, audioRel, { track: 'manual' });

      const auth = enforceExtensionCaptureAsrPrivacy({
        cardId: 'ext-local',
        taskIdHint: localTask,
        service: fixture.service
      });
      expect(auth.ok).toBe(true);
      expect(auth.provider).toBe('local-whisper');
      expect(auth.binding).toMatchObject({
        cardId: 'ext-local',
        taskId: localTask,
        canonicalAudioPath: audioRel
      });

      const providersUsed: string[] = [];
      const transcript = await retryCardTranscribe(
        {
          store: fixture.store,
          binding: auth.binding,
          provider: auth.provider,
          transcriber: {
            transcribe: async (_audioPath, context) => {
              providersUsed.push(context?.provider ?? 'GLOBAL_DEFAULT');
              return {
                ok: true,
                segments: [{ time: 0, text: '本地转写' }],
                engine: 'whisper-cli',
                detail: 'fake'
              };
            }
          }
        },
        'ext-local'
      );
      expect(transcript.ok).toBe(true);
      expect(providersUsed).toEqual(['local-whisper']);

      // Task query failure must preserve audio and refuse auto-transcription.
      fixture.tasks.getTask = (() => {
        throw Object.assign(new Error('SQLITE_BUSY'), { code: 'SQLITE_BUSY' });
      }) as typeof fixture.tasks.getTask;
      const denied = enforceExtensionCaptureAsrPrivacy({
        cardId: 'ext-local',
        taskIdHint: localTask,
        service: fixture.service
      });
      expect(denied.ok).toBe(false);
      expect(denied.provider).not.toBe('openai-api');
      expect(denied.error).toBeTruthy();
      expect(providersUsed).toEqual(['local-whisper']);
      expect(fs.existsSync(fixture.store.resolveAsset(audioRel))).toBe(true);
    } finally {
      fixture.tasks.getTask = originalGetTask;
      await closeFixture(fixture);
    }
  });
});

// ---------------------------------------------------------------------------
// P1-08: publish lock directory conflicts are never silently dropped
// ---------------------------------------------------------------------------
describe('Astra #06 P1-08: conflicting publish run mirrors stay locked', () => {
  const running = (taskId: string, extra: Record<string, unknown> = {}): unknown => ({
    id: 'run-conflict',
    taskId,
    status: 'running',
    steps: [{ kind: 'write_vault', enabled: true }],
    ...extra
  });

  it('collapses an exact mirror but keeps contradictory task/generation/write-step records malformed', () => {
    const mirror = running('task-a');
    const exact = mergeVaultPublishRunSources([mirror], [running('task-a')]);
    expect(exact.malformed).toBe(false);
    expect(exact.runs).toHaveLength(1);

    const taskConflict = mergeVaultPublishRunSources([running('task-a')], [running('task-b')]);
    expect(taskConflict.malformed).toBe(true);
    expect(taskConflict.runs).toHaveLength(2);
    const assessment = assessVaultPublishRuns(taskConflict.runs, { taskId: 'task-b' });
    expect(assessment).toEqual({ active: true, pending: true, malformed: true });

    const generationConflict = mergeVaultPublishRunSources(
      [running('task-a', { generationSeq: 1 })],
      [running('task-a', { generationSeq: 2 })]
    );
    expect(generationConflict.malformed).toBe(true);
    expect(generationConflict.runs).toHaveLength(2);

    const statusConflict = mergeVaultPublishRunSources(
      [running('task-a')],
      [running('task-a', { status: 'queued' })]
    );
    expect(statusConflict.malformed).toBe(true);
  });

  it('treats abandoned / recoveryAbandoned conflicts as malformed in both merge orders', () => {
    const base = {
      id: 'run-abandoned',
      taskId: 'task-a',
      status: 'failed',
      steps: [{ kind: 'write_vault', enabled: true }]
    };
    const abandoned = { ...base, abandoned: true };
    const notAbandoned = { ...base, abandoned: false };
    for (const [catalog, pending] of [
      [[abandoned], [notAbandoned]],
      [[notAbandoned], [abandoned]]
    ] as const) {
      const merged = mergeVaultPublishRunSources(catalog, pending);
      expect(merged.malformed).toBe(true);
      expect(merged.runs).toHaveLength(2);
      expect(assessVaultPublishRuns(merged.runs, { taskId: 'task-a' })).toEqual({
        active: true,
        pending: true,
        malformed: true
      });
    }
    const aliasMirror = mergeVaultPublishRunSources(
      [abandoned],
      [{ ...base, recoveryAbandoned: true }]
    );
    expect(aliasMirror).toMatchObject({ malformed: false });
    expect(aliasMirror.runs).toHaveLength(1);
    const aliasConflict = mergeVaultPublishRunSources(
      [abandoned],
      [{ ...base, recoveryAbandoned: false }]
    );
    expect(aliasConflict.malformed).toBe(true);
    expect(aliasConflict.runs).toHaveLength(2);
  });

  it('assess treats a duplicated conflicting run id as malformed even without pre-merge', () => {
    const assessment = assessVaultPublishRuns([running('task-a'), running('task-b')], {
      taskId: 'task-a'
    });
    expect(assessment).toEqual({ active: true, pending: true, malformed: true });
  });

  it('re-hashes the target and rechecks intent identity immediately before archiving', () => {
    const root = path.join(tmpRoot, 'p1-08-lock');
    const notesDir = path.join(root, 'notes');
    const draftsDir = path.join(root, 'drafts');
    fs.mkdirSync(notesDir, { recursive: true });
    fs.mkdirSync(path.join(draftsDir, 'publish-intents'), { recursive: true });
    const target = path.join(notesDir, 'a.md');
    const body = 'AAAA';
    const replacement = 'BBBB';
    fs.writeFileSync(target, body, 'utf8');
    const draftHash = sha256('draft');
    fs.writeFileSync(
      path.join(draftsDir, 'publish-intents', 't.json'),
      JSON.stringify({
        version: 1,
        taskId: 't',
        relPath: 'notes/a.md',
        draftHash,
        receipt: {
          relPath: 'notes/a.md',
          fileHash: sha256(body),
          bodyHash: sha256(body),
          draftHash
        }
      }),
      'utf8'
    );
    const stat = fs.lstatSync(target, { bigint: true });
    const identity = {
      dev: stat.dev.toString(),
      ino: stat.ino.toString(),
      birthtimeNs: stat.birthtimeNs.toString()
    };
    const lock = new VaultPublishLock({
      draftsDir,
      getTaskStatus: () => 'failed',
      hasPendingRun: () => false
    });
    expect(lock.inspectPathProtection('notes/a.md').canClearStaleLock).toBe(true);
    const originalRead = fs.readFileSync.bind(fs) as typeof fs.readFileSync;
    let injected = false;
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((
      file: unknown,
      options?: unknown
    ) => {
      const result = (originalRead as (f: unknown, o?: unknown) => unknown)(file, options);
      if (typeof file === 'number' && !injected && Buffer.isBuffer(result)) {
        injected = true;
        // Same inode, same size: only re-reading the bytes can detect this.
        fs.writeFileSync(target, replacement, 'utf8');
      }
      return result;
    }) as typeof fs.readFileSync);
    try {
      expect(() =>
        lock.clearStalePublishLock('notes/a.md', Buffer.from(body), identity, target)
      ).toThrow(/归档前发生变化/);
      expect(injected).toBe(true);
      expect(fs.existsSync(path.join(draftsDir, 'publish-intents', 't.json'))).toBe(true);
      const archiveDir = path.join(draftsDir, 'publish-intents-archive');
      expect(fs.existsSync(archiveDir) ? fs.readdirSync(archiveDir) : []).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// P1-10: empty final tails register flush ids and validate generations
// ---------------------------------------------------------------------------
describe('Astra #06 P1-10: empty final tails register flush requests and generations', () => {
  it('rejects a replayed empty tail after a renderer reload and accepts a registered new-generation tail', async () => {
    const fixture = setupFixture('p1-10-empty-final');
    try {
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: LESSON_URL,
          title: COURSE,
          course: COURSE,
          lesson: '第 1 讲',
          detectionMode: 'scene',
          captureAudio: true,
          asrMode: 'realtime',
          asrProvider: 'local-whisper'
        } as Parameters<VideoDistillServiceImpl['startWebDistill']>[0],
        frameSequence([{ png: makePng(7, 8, 9), anchorSeconds: 0 }])
      );
      const taskId = started.task!.id;
      const sessionId = captureSessionIdOf(fixture);
      expect(
        fixture.service.registerRendererAudioFlush({
          taskId,
          captureSessionId: sessionId,
          flushRequestId: 'flush-old-empty'
        })
      ).toBe(true);
      const first = await fixture.service.ingestAudioChunk(
        chunkPayload(taskId, 1, 0, 0, {
          final: true,
          wav: Buffer.alloc(0),
          durationSeconds: 0,
          captureSessionId: sessionId,
          flushRequestId: 'flush-old-empty'
        })
      );
      expect(first.ok).toBe(true);
      expect(fixture.service.noteRendererReloaded()).toBe(1);
      const replay = await fixture.service.ingestAudioChunk(
        chunkPayload(taskId, 1, 0, 0, {
          final: true,
          wav: Buffer.alloc(0),
          durationSeconds: 0,
          captureSessionId: sessionId,
          flushRequestId: 'flush-old-empty'
        })
      );
      expect(replay.ok).toBe(false);
      expect(String(replay.error)).toContain('已失效的渲染器代次');

      expect(
        fixture.service.registerRendererAudioFlush({
          taskId,
          captureSessionId: sessionId,
          flushRequestId: 'flush-new-empty'
        })
      ).toBe(true);
      const newGeneration = await fixture.service.ingestAudioChunk(
        chunkPayload(taskId, 2, 0, 0, {
          final: true,
          wav: Buffer.alloc(0),
          durationSeconds: 0,
          captureSessionId: sessionId,
          flushRequestId: 'flush-new-empty',
          rendererGeneration: 2
        })
      );
      expect(newGeneration.ok).toBe(true);
      await fixture.service.stopWebDistill();
    } finally {
      await closeFixture(fixture);
    }
  }, 60_000);

  it('accepts a legacy empty final without an id but refuses an unverifiable one after reload', async () => {
    const fixture = setupFixture('p1-10-empty-legacy');
    try {
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: LESSON_URL,
          title: COURSE,
          course: COURSE,
          lesson: '第 1 讲',
          detectionMode: 'scene',
          captureAudio: true,
          asrMode: 'offline',
          asrProvider: 'local-whisper'
        } as Parameters<VideoDistillServiceImpl['startWebDistill']>[0],
        frameSequence([{ png: makePng(10, 11, 12), anchorSeconds: 0 }])
      );
      const taskId = started.task!.id;
      const sessionId = captureSessionIdOf(fixture);
      const first = await fixture.service.ingestAudioChunk(
        chunkPayload(taskId, 1, 0, 0, {
          final: true,
          wav: Buffer.alloc(0),
          durationSeconds: 0,
          captureSessionId: sessionId
        })
      );
      expect(first.ok).toBe(true);
      expect(fixture.service.noteRendererReloaded()).toBe(1);
      const unverifiable = await fixture.service.ingestAudioChunk(
        chunkPayload(taskId, 2, 0, 0, {
          final: true,
          wav: Buffer.alloc(0),
          durationSeconds: 0,
          captureSessionId: sessionId
        })
      );
      expect(unverifiable.ok).toBe(false);
      expect(String(unverifiable.error)).toContain('旧代次空尾包');
      await fixture.service.stopWebDistill();
    } finally {
      await closeFixture(fixture);
    }
  }, 60_000);

  it('closes a new generation whose first chunkSeq=1 is an issued empty final', async () => {
    const fixture = setupFixture('p1-10-same-seq-empty-final');
    try {
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: LESSON_URL,
          title: COURSE,
          course: COURSE,
          lesson: '第 1 讲',
          detectionMode: 'scene',
          captureAudio: true,
          asrMode: 'realtime',
          asrProvider: 'local-whisper'
        } as Parameters<VideoDistillServiceImpl['startWebDistill']>[0],
        frameSequence([{ png: makePng(17, 18, 19), anchorSeconds: 0 }])
      );
      const taskId = started.task!.id;
      const sessionId = captureSessionIdOf(fixture);
      expect(
        fixture.service.registerRendererAudioFlush({
          taskId,
          captureSessionId: sessionId,
          flushRequestId: 'flush-old-seq1'
        })
      ).toBe(true);
      const first = await fixture.service.ingestAudioChunk(
        chunkPayload(taskId, 1, 0, 0, {
          final: true,
          wav: Buffer.alloc(0),
          durationSeconds: 0,
          captureSessionId: sessionId,
          flushRequestId: 'flush-old-seq1'
        })
      );
      expect(first.ok).toBe(true);
      expect(fixture.service.noteRendererReloaded()).toBe(1);

      expect(
        fixture.service.registerRendererAudioFlush({
          taskId,
          captureSessionId: sessionId,
          flushRequestId: 'flush-new-seq1'
        })
      ).toBe(true);
      const nextGeneration = await fixture.service.ingestAudioChunk(
        chunkPayload(taskId, 1, 0, 0, {
          final: true,
          wav: Buffer.alloc(0),
          durationSeconds: 0,
          captureSessionId: sessionId,
          flushRequestId: 'flush-new-seq1'
        })
      );
      expect(nextGeneration.ok).toBe(true);
      const session = (
        fixture.service as unknown as {
          session: {
            receptionClosed: boolean;
            pendingFinalFlushIds: Map<string, number>;
            acceptedFinalFlushIds: Set<string>;
          };
        }
      ).session;
      expect(session.receptionClosed).toBe(true);
      expect(session.pendingFinalFlushIds.has('flush-new-seq1')).toBe(false);
      expect(session.acceptedFinalFlushIds.has('flush-new-seq1')).toBe(true);
      await fixture.service.stopWebDistill();
    } finally {
      await closeFixture(fixture);
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// P1-11: audio_only backfill inherits the profile and never captures frames
// ---------------------------------------------------------------------------
describe('Astra #06 P1-11: audio-only web backfill stays audio-only', () => {
  it('inherits contentProfile=audio_only, never calls captureFrame, and drains via audio ranges', async () => {
    const fixture = setupFixture('p1-11-audio-only-backfill');
    try {
      const taskId = createWebTask(fixture, {
        durationSeconds: 40,
        contentProfile: 'audio_only',
        asrProvider: 'local-whisper',
        asrMode: 'offline'
      });
      fixture.store.saveCard({
        id: 'p1-11-before',
        day: DAY,
        created: new Date().toISOString(),
        source: 'webview',
        track: 'distill',
        course: COURSE,
        courseUrl: LESSON_URL,
        anchorSeconds: 0,
        audio: null,
        transcript: [{ time: 0, text: '前段' }],
        note: 'before',
        width: 32,
        height: 18,
        png: makePng(30, 31, 32),
        audioWindowStart: 0,
        audioDurationSeconds: 8,
        taskId
      });
      fixture.store.saveCard({
        id: 'p1-11-after',
        day: DAY,
        created: new Date().toISOString(),
        source: 'webview',
        track: 'distill',
        course: COURSE,
        courseUrl: LESSON_URL,
        anchorSeconds: 22,
        audio: null,
        transcript: [{ time: 0, text: '后段' }],
        note: 'after',
        width: 32,
        height: 18,
        png: makePng(33, 34, 35),
        audioWindowStart: 22,
        audioDurationSeconds: 18,
        taskId
      });
      const capture = controllableCapture(6);
      const started = await fixture.service.startGapBackfill({
        taskId,
        gapStartSeconds: 8,
        gapEndSeconds: 22,
        captureFrame: capture.captureFrame
      });
      expect(started.ok).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(capture.calls()).toBe(0);
      expect(fixture.service.getAutoCaptureState().capturedFrames).toBeGreaterThanOrEqual(2);

      const sessionId = captureSessionIdOf(fixture);
      const chunk = await fixture.service.ingestAudioChunk(
        chunkPayload(taskId, 1, 8, 24, {
          captureSessionId: sessionId,
          wav: makeWav(1, 8_000, 9)
        })
      );
      expect(chunk.ok).toBe(true);
      await waitFor(
        () => fixture.tasks.getTask(taskId)?.progressLabel === '缺口补录完成，等待 Agent 蒸馏',
        'audio-only backfill completes through audio coverage'
      );
      expect(capture.calls()).toBe(0);
      const task = fixture.tasks.getTask(taskId)!;
      expect(task.progress).toBe(100);
      expect(task.coverageNote).toContain('audio_only 纯音频模式');
      // Offline mode keeps the recorded chunk queued for explicit offline ASR
      // (never a drain timeout): the session itself finalized cleanly.
      expect(task.pendingAudioChunks).toBe(1);
      expect(task.failedAudioChunks ?? 0).toBe(0);
    } finally {
      await closeFixture(fixture);
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// P1-12: copy-my-draft waits for success before clearing the conflict
// ---------------------------------------------------------------------------
describe('Astra #06 P1-12: conflict copy waits for success before clearing drafts', () => {
  const serverNote: LessonNoteRecord = {
    lessonKey: LESSON_URL,
    courseUrl: LESSON_URL,
    courseTitle: '课程',
    markdown: '# 最新版',
    revision: 3,
    updatedAt: '2026-12-28T00:00:00.000Z'
  };
  const baseSnapshot = {
    lessonKey: LESSON_URL,
    markdown: '# 我的草稿',
    serverNote,
    epoch: { id: 'epoch-1' },
    seq: 7,
    recovery: { lessonKey: LESSON_URL, storageKey: 'draft:7', seq: 7 }
  };

  it('keeps conflict state and recovery bytes when the copy fails or rejects', async () => {
    const cleared: Array<{ storageKey?: string; seq?: number }> = [];
    const failed = await runConflictDraftCopy(baseSnapshot, {
      copyText: async () => false,
      readCurrent: () => ({ lessonKey: LESSON_URL, epoch: baseSnapshot.epoch, seq: 7 }),
      clearRecovery: (_lessonKey, storageKey, maxClearedSeq) => {
        cleared.push({ storageKey, seq: maxClearedSeq });
      }
    });
    expect(failed.status).toBe('copy_failed');
    expect(cleared).toHaveLength(0);

    const rejected = await runConflictDraftCopy(baseSnapshot, {
      copyText: async () => {
        throw new Error('clipboard denied');
      },
      readCurrent: () => ({ lessonKey: LESSON_URL, epoch: baseSnapshot.epoch, seq: 7 }),
      clearRecovery: (_lessonKey, storageKey, maxClearedSeq) => {
        cleared.push({ storageKey, seq: maxClearedSeq });
      }
    });
    expect(rejected).toMatchObject({ status: 'copy_failed', error: 'clipboard denied' });
    expect(cleared).toHaveLength(0);
  });

  it('clears only the exact copied recovery seq after lessonKey/epoch/seq stay unchanged', async () => {
    const cleared: Array<{ storageKey?: string; seq?: number }> = [];
    const copied = await runConflictDraftCopy(baseSnapshot, {
      copyText: async (text) => text === '# 我的草稿',
      readCurrent: () => ({ lessonKey: LESSON_URL, epoch: baseSnapshot.epoch, seq: 7 }),
      clearRecovery: (_lessonKey, storageKey, maxClearedSeq) => {
        cleared.push({ storageKey, seq: maxClearedSeq });
      }
    });
    expect(copied.status).toBe('copied');
    expect(cleared).toEqual([{ storageKey: 'draft:7', seq: 7 }]);

    const staleClears: Array<{ storageKey?: string; seq?: number }> = [];
    const stale = await runConflictDraftCopy(baseSnapshot, {
      copyText: async () => true,
      readCurrent: () => ({ lessonKey: LESSON_URL, epoch: baseSnapshot.epoch, seq: 8 }),
      clearRecovery: (_lessonKey, storageKey, maxClearedSeq) => {
        staleClears.push({ storageKey, seq: maxClearedSeq });
      }
    });
    expect(stale.status).toBe('stale');
    expect(staleClears).toHaveLength(0);
  });

  it('seq-gates clearDraftRecovery so a newer recovery copy survives', () => {
    const storage = createMemoryStorage();
    writeDraftRecovery(
      {
        lessonKey: LESSON_URL,
        courseUrl: LESSON_URL,
        courseTitle: '课程',
        markdown: 'newer',
        revision: 0,
        seq: 9,
        savedAt: '2026-12-28T00:00:00.000Z'
      },
      { storage }
    );
    expect(clearDraftRecovery(LESSON_URL, undefined, 7, { storage })).toBe(false);
    expect(storage.length).toBe(1);
    expect(clearDraftRecovery(LESSON_URL, undefined, 9, { storage })).toBe(true);
    expect(storage.length).toBe(0);
  });

  it('deletes only the verified current-window key, never foreign B or legacy C', async () => {
    const storage = createMemoryStorage();
    const ownKey = recoveryStorageKey(LESSON_URL, 'win_main');
    const foreignKey = recoveryStorageKey(LESSON_URL, 'win_notes');
    const legacyKey = `${DRAFT_RECOVERY_PREFIX}${LESSON_URL}`;
    writeDraftRecovery(
      {
        lessonKey: LESSON_URL,
        courseUrl: LESSON_URL,
        courseTitle: '课程',
        markdown: '异窗 B',
        revision: 0,
        seq: 12,
        savedAt: '2026-12-28T00:00:00.000Z'
      },
      { storage, scope: 'win_notes' }
    );
    storage.setItem(
      legacyKey,
      JSON.stringify({
        lessonKey: LESSON_URL,
        courseUrl: LESSON_URL,
        courseTitle: '课程',
        markdown: '旧格式 C',
        revision: 0,
        seq: 5,
        savedAt: '2026-12-28T00:00:00.000Z'
      })
    );

    // With only foreign/legacy copies there is no verified own-window match.
    expect(
      findOwnVerifiedDraftRecovery(LESSON_URL, '# 我的草稿', 7, {
        storage,
        scope: 'win_main'
      })
    ).toBeNull();
    const copiedWithoutOwn = await runConflictDraftCopy(
      { ...baseSnapshot, recovery: null },
      {
        copyText: async () => true,
        readCurrent: () => ({ lessonKey: LESSON_URL, epoch: baseSnapshot.epoch, seq: 7 }),
        clearRecovery: () => undefined
      }
    );
    expect(copiedWithoutOwn.status).toBe('copied');
    expect(readDraftRecoveryByExactKey(foreignKey, { storage })?.markdown).toBe('异窗 B');
    expect(readDraftRecoveryByExactKey(legacyKey, { storage })?.markdown).toBe('旧格式 C');

    // Now the current window has its own exact A/7 recovery alongside B and C.
    writeDraftRecovery(
      {
        lessonKey: LESSON_URL,
        courseUrl: LESSON_URL,
        courseTitle: '课程',
        markdown: '# 我的草稿',
        revision: 0,
        seq: 7,
        savedAt: '2026-12-28T00:00:00.000Z'
      },
      { storage, scope: 'win_main' }
    );
    const own = findOwnVerifiedDraftRecovery(LESSON_URL, '# 我的草稿', 7, {
      storage,
      scope: 'win_main'
    });
    expect(own).toEqual({
      lessonKey: LESSON_URL,
      storageKey: ownKey,
      body: '# 我的草稿',
      seq: 7
    });
    const copied = await runConflictDraftCopy(
      {
        ...baseSnapshot,
        recovery: {
          lessonKey: LESSON_URL,
          storageKey: ownKey,
          windowKey: ownKey,
          body: '# 我的草稿',
          seq: 7
        }
      },
      {
        copyText: async () => true,
        readCurrent: () => ({ lessonKey: LESSON_URL, epoch: baseSnapshot.epoch, seq: 7 }),
        verifyRecovery: (recovery) =>
          draftRecoveryExactMatches(recovery, { storage, scope: 'win_main' }),
        clearRecovery: (_lessonKey, storageKey, maxClearedSeq, expectedBody) => {
          if (storageKey && expectedBody !== undefined) {
            clearDraftRecoveryExact(
              {
                lessonKey: LESSON_URL,
                storageKey,
                body: expectedBody,
                seq: maxClearedSeq
              },
              { storage, scope: 'win_main' }
            );
          }
        }
      }
    );
    expect(copied.status).toBe('copied');
    expect(readDraftRecoveryByExactKey(ownKey, { storage })).toBeNull();
    expect(readDraftRecoveryByExactKey(foreignKey, { storage })?.markdown).toBe('异窗 B');
    expect(readDraftRecoveryByExactKey(legacyKey, { storage })?.markdown).toBe('旧格式 C');
  });

  it('re-verifies body/seq after copy success and refuses cleanup when the key changed', async () => {
    const storage = createMemoryStorage();
    const ownKey = recoveryStorageKey(LESSON_URL, 'win_main');
    writeDraftRecovery(
      {
        lessonKey: LESSON_URL,
        courseUrl: LESSON_URL,
        courseTitle: '课程',
        markdown: '# 我的草稿',
        revision: 0,
        seq: 7,
        savedAt: '2026-12-28T00:00:00.000Z'
      },
      { storage, scope: 'win_main' }
    );
    const recovery = {
      lessonKey: LESSON_URL,
      storageKey: ownKey,
      body: '# 我的草稿',
      seq: 7
    };
    expect(draftRecoveryExactMatches(recovery, { storage, scope: 'win_main' })).toBe(true);
    expect(clearDraftRecoveryExact(recovery, { storage, scope: 'win_main' })).toBe(true);
    expect(storage.length).toBe(0);

    writeDraftRecovery(
      {
        lessonKey: LESSON_URL,
        courseUrl: LESSON_URL,
        courseTitle: '课程',
        markdown: '# 更新后的草稿',
        revision: 0,
        seq: 8,
        savedAt: '2026-12-28T00:00:00.000Z'
      },
      { storage, scope: 'win_main' }
    );
    expect(draftRecoveryExactMatches(recovery, { storage, scope: 'win_main' })).toBe(false);
    expect(clearDraftRecoveryExact(recovery, { storage, scope: 'win_main' })).toBe(false);
    expect(readDraftRecoveryByExactKey(ownKey, { storage })?.seq).toBe(8);
  });
});

// ---------------------------------------------------------------------------
// P2-03: backfill stop stages only say "等待核验"; one outcome decides completion
// ---------------------------------------------------------------------------
describe('Astra #06 P2-03: no intermediate backfill history claims completion', () => {
  it('writes pending/incomplete/stopped wording without premature completion claims', () => {
    const report = {
      taskId: 't',
      durationSeconds: 40,
      audioCoveredRanges: [[0, 8] as [number, number]],
      audioUncoveredRanges: [],
      visualFrameTimes: [],
      coverageRatio: 0.2,
      missingGaps: []
    } as unknown as Parameters<typeof buildBackfillCoverageNote>[0]['report'];
    const pending = buildBackfillCoverageNote({
      report,
      gapStartSeconds: 8,
      gapEndSeconds: 22,
      beforeRatio: 0.2,
      completed: false,
      status: 'pending'
    });
    expect(pending).toContain('等待核验');
    expect(pending).not.toContain('补录完成');
    const incomplete = buildBackfillCoverageNote({
      report,
      gapStartSeconds: 8,
      gapEndSeconds: 22,
      beforeRatio: 0.2,
      completed: false,
      status: 'incomplete',
      drained: false,
      reason: '补录音频尚未完成落盘或转写排空，不能判定完成'
    });
    expect(incomplete).toContain('补录未完成');
    expect(incomplete).not.toContain('已无损排空');
    expect(incomplete).not.toContain('补录完成');
    const stopped = buildBackfillCoverageNote({
      report,
      gapStartSeconds: 8,
      gapEndSeconds: 22,
      beforeRatio: 0.2,
      completed: false,
      status: 'stopped',
      drained: false
    });
    expect(stopped).not.toContain('补录完成');
    expect(stopped).not.toContain('已无损排空');
    const completed = buildBackfillCoverageNote({
      report,
      gapStartSeconds: 8,
      gapEndSeconds: 22,
      beforeRatio: 0.2,
      completed: true,
      status: 'completed'
    });
    expect(completed).toContain('补录完成');
    const timeoutOutcome = evaluateBackfillOutcome({
      gapStartSeconds: 8,
      gapEndSeconds: 22,
      coveredBefore: [[0, 8]],
      coveredAfter: [[0, 8]],
      reachedSeconds: 24,
      skipped: false,
      drainDrained: false
    });
    expect(timeoutOutcome.completed).toBe(false);
    expect(timeoutOutcome.reason).toContain('排空');
  });

  it('never records 补录完成 for a zero-coverage jump or a partial-coverage stop', async () => {
    const fixture = setupFixture('p2-03-history');
    try {
      const scenarios: Array<{
        taskId: string;
        audio?: { start: number; end: number };
      }> = [];
      const setupBackfillTask = (id: string): string => {
        const taskId = createWebTask(fixture, {
          durationSeconds: 40,
          asrProvider: 'local-whisper',
          asrMode: 'offline'
        });
        fixture.store.saveCard({
          id: `${id}-before`,
          day: DAY,
          created: new Date().toISOString(),
          source: 'webview',
          track: 'distill',
          course: COURSE,
          courseUrl: LESSON_URL,
          anchorSeconds: 0,
          audio: null,
          transcript: [{ time: 0, text: '前段' }],
          note: 'before',
          width: 32,
          height: 18,
          png: makePng(50, 51, 52),
          audioWindowStart: 0,
          audioDurationSeconds: 8,
          taskId
        });
        fixture.store.saveCard({
          id: `${id}-after`,
          day: DAY,
          created: new Date().toISOString(),
          source: 'webview',
          track: 'distill',
          course: COURSE,
          courseUrl: LESSON_URL,
          anchorSeconds: 22,
          audio: null,
          transcript: [{ time: 0, text: '后段' }],
          note: 'after',
          width: 32,
          height: 18,
          png: makePng(53, 54, 55),
          audioWindowStart: 22,
          audioDurationSeconds: 18,
          taskId
        });
        return taskId;
      };

      const history: Array<{ progressLabel?: string; coverageNote?: string }> = [];
      const originalUpdateTask = fixture.tasks.updateTask.bind(fixture.tasks);
      fixture.tasks.updateTask = ((
        input: Parameters<TaskStore['updateTask']>[0]
      ): ReturnType<TaskStore['updateTask']> => {
        history.push({
          progressLabel: input.progressLabel,
          coverageNote: input.coverageNote
        });
        return originalUpdateTask(input);
      }) as typeof fixture.tasks.updateTask;

      const zeroTask = setupBackfillTask('p2-zero');
      const zeroCapture = controllableCapture(6);
      expect(
        (
          await fixture.service.startGapBackfill({
            taskId: zeroTask,
            gapStartSeconds: 8,
            gapEndSeconds: 22,
            captureFrame: zeroCapture.captureFrame
          })
        ).ok
      ).toBe(true);
      zeroCapture.setAnchor(24);
      await waitFor(
        () => (fixture.tasks.getTask(zeroTask)?.progressLabel ?? '').includes('缺口补录未完成'),
        'zero-coverage outcome'
      );
      scenarios.push({ taskId: zeroTask });
      await fixture.service.stopWebDistill();

      const partialTask = setupBackfillTask('p2-partial');
      const partialCapture = controllableCapture(6);
      expect(
        (
          await fixture.service.startGapBackfill({
            taskId: partialTask,
            gapStartSeconds: 8,
            gapEndSeconds: 22,
            captureFrame: partialCapture.captureFrame
          })
        ).ok
      ).toBe(true);
      const partialSession = captureSessionIdOf(fixture);
      expect(
        (
          await fixture.service.ingestAudioChunk(
            chunkPayload(partialTask, 1, 8, 15, {
              captureSessionId: partialSession,
              wav: makeWav(1, 8_000, 4)
            })
          )
        ).ok
      ).toBe(true);
      partialCapture.setAnchor(24);
      await waitFor(
        () => (fixture.tasks.getTask(partialTask)?.progressLabel ?? '').includes('缺口补录未完成'),
        'partial-coverage outcome'
      );
      scenarios.push({ taskId: partialTask });

      expect(scenarios).toHaveLength(2);
      expect(history.some((patch) => patch.progressLabel?.includes('等待核验'))).toBe(true);
      for (const patch of history) {
        expect(patch.progressLabel ?? '').not.toContain('补录完成');
        expect(patch.coverageNote ?? '').not.toContain('补录完成');
      }
      expect(fixture.toasts.some((toast) => toast.text.includes('缺口补录完成'))).toBe(false);
    } finally {
      await closeFixture(fixture);
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// P2-05: latest-ref drawer closing and six-scene local presets
// ---------------------------------------------------------------------------
describe('Astra #06 P2-05: queue submission uses latest refs and scene presets', () => {
  it('derives local form defaults from all six content presets', () => {
    const ids = Object.keys(DISTILL_PRESETS) as DistillContentPresetId[];
    expect(ids).toHaveLength(6);
    for (const id of ids) {
      const preset = resolveDistillPresetParams(id);
      const form = localPresetFormFor(id);
      expect(form.frameMode).toBe(
        preset.detectionMode === 'scene'
          ? 'scene'
          : preset.detectionMode === 'interval'
            ? 'interval'
            : 'hybrid'
      );
      expect(form.intervalSeconds).toBe(preset.intervalSeconds);
      const serviceParams = resolveLocalVideoSplitParams({ contentProfile: id });
      expect(serviceParams.contentProfile).toBe(id);
      expect(serviceParams.frameMode).toBe(form.frameMode);
      expect(serviceParams.intervalSeconds).toBe(form.intervalSeconds);
      expect(serviceParams.presetApplied).toBe(true);
    }
    expect(localPresetFormFor('talking_head')).toEqual({ frameMode: 'scene', intervalSeconds: 3 });
    expect(localPresetFormFor(undefined)).toEqual({ frameMode: 'hybrid', intervalSeconds: 12 });
  });

  it('only submits explicit tweaks over a preset and keeps explicit values otherwise', () => {
    expect(
      localFormSubmissionOverrides({
        profile: 'talking_head',
        frameModeTouched: false,
        intervalTouched: false,
        frameMode: 'scene',
        intervalSeconds: 3
      })
    ).toEqual({});
    expect(
      localFormSubmissionOverrides({
        profile: 'talking_head',
        frameModeTouched: true,
        intervalTouched: false,
        frameMode: 'hybrid',
        intervalSeconds: 3
      })
    ).toEqual({ frameMode: 'hybrid' });
    expect(
      localFormSubmissionOverrides({
        profile: 'talking_head',
        frameModeTouched: false,
        intervalTouched: true,
        frameMode: 'scene',
        intervalSeconds: 9
      })
    ).toEqual({ intervalSeconds: 9 });
    expect(
      localFormSubmissionOverrides({
        profile: undefined,
        frameModeTouched: false,
        intervalTouched: false,
        frameMode: 'interval',
        intervalSeconds: 20
      })
    ).toEqual({ frameMode: 'interval', intervalSeconds: 20 });
    const explicit = resolveLocalVideoSplitParams({
      contentProfile: 'talking_head',
      frameMode: 'interval',
      intervalSeconds: 7
    });
    expect(explicit).toMatchObject({ frameMode: 'interval', intervalSeconds: 7 });
  });

  it('serializes a local batch behind a delayed picker and keeps input appended mid-submit', async () => {
    const paths: string[] = [];
    let resolvePicker: (() => void) | null = null;
    const pickerPromise = new Promise<void>((resolve) => {
      resolvePicker = resolve;
    });
    const submitted: string[] = [];
    const pending = submitLocalVideoBatch({
      readPaths: () => [...paths],
      waitForPicker: () => pickerPromise,
      applyRemaining: (remaining) => {
        paths.length = 0;
        paths.push(...remaining);
      },
      submitOne: async (filePath) => {
        submitted.push(filePath);
        // Appended after the batch snapshot was captured, while submit runs.
        if (filePath === 'A.mp4') paths.push('C.mp4');
        if (filePath === 'B.mp4') return { ok: false, error: '转码失败' };
        return { ok: true };
      },
      isLatest: () => true,
      hasPendingInput: () => false
    });
    // The picker returns while the batch is waiting; its new path must be
    // included, never submitted behind the user's back from a stale snapshot.
    paths.push('A.mp4');
    resolvePicker!();
    const localResult = await pending;
    expect(submitted).toEqual(['A.mp4']);
    expect(localResult.submitted).toEqual(['A.mp4']);
    expect(localResult.failed.map((item) => item.path)).toEqual([]);
    expect(localResult.remaining).toEqual(['C.mp4']);
    expect(localResult.closeDrawer).toBe(false);

    const allSuccess = await submitLocalVideoBatch({
      readPaths: () => ['A.mp4'],
      waitForPicker: () => null,
      applyRemaining: () => undefined,
      submitOne: async () => ({ ok: true }),
      isLatest: () => true,
      hasPendingInput: () => false
    });
    expect(allSuccess.closeDrawer).toBe(true);
    const staleGeneration = await submitLocalVideoBatch({
      readPaths: () => ['A.mp4'],
      waitForPicker: () => null,
      applyRemaining: () => undefined,
      submitOne: async () => ({ ok: true }),
      isLatest: () => false,
      hasPendingInput: () => false
    });
    expect(staleGeneration.closeDrawer).toBe(false);
  });

  it('keeps failed web urls plus input appended mid-submit and preserves appended whitespace', async () => {
    const submitted: string[] = [];
    let liveInput = 'https://a.test/v\nhttps://b.test/v';
    const result = await submitWebUrlBatch({
      targets: ['https://a.test/v', 'https://b.test/v'],
      readCurrentInput: () => liveInput,
      applyRemainingInput: (remaining) => {
        liveInput = remaining;
      },
      submitOne: async (url) => {
        submitted.push(url);
        if (url === 'https://a.test/v') {
          liveInput = `${liveInput}\n  https://c.test/v  `;
        }
        if (url === 'https://b.test/v') return { ok: false, error: '下载失败' };
        return { ok: true };
      },
      isLatest: () => true
    });
    expect(submitted).toEqual(['https://a.test/v', 'https://b.test/v']);
    expect(result.remaining.split('\n')).toEqual(['https://b.test/v', '  https://c.test/v  ']);
    expect(result.closeDrawer).toBe(false);
    expect(mergeRemainingWebInput(['https://a.test/v'], [], '  https://new.test/v  ')).toBe(
      '  https://new.test/v  '
    );
    const allSucceeded = await submitWebUrlBatch({
      targets: ['https://a.test/v'],
      readCurrentInput: () => '',
      applyRemainingInput: () => undefined,
      submitOne: async () => ({ ok: true }),
      isLatest: () => true
    });
    expect(allSucceeded.closeDrawer).toBe(true);
    const lateSelector = await submitWebUrlBatch({
      targets: ['https://a.test/v'],
      readCurrentInput: () => '',
      applyRemainingInput: () => undefined,
      submitOne: async () => ({ ok: true }),
      isLatest: () => false
    });
    expect(lateSelector.closeDrawer).toBe(false);
  });
});
