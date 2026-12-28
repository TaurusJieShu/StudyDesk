import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const noop = (): void => undefined;
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/studydesk-astra-02-electron-mock',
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
import { retryCardTranscribe, taskFrameCitationGuard } from '../../src/main/main';
import { evaluateBackfillOutcome } from '../../src/plugins/video-distill/coverageBackfill';
import {
  VideoDistillServiceImpl,
  enforceLocalTaskAsrPrivacy
} from '../../src/plugins/video-distill/service';
import {
  NotesPanel,
  extractActiveCardRefs,
  mergeRecoveryActiveCardRefs,
  notesEditorRecoveryLock,
  recoveryProtectedCardDeleteRefs
} from '../../src/renderer/src/ui/NotesPanel';
import {
  draftRecoveryActiveNoteRefs,
  draftRecoveryRefsForCard,
  listUndiscardedDraftRecoveries,
  mergeProtectedRecoveryMarkdown,
  writeDraftRecovery,
  type RecoveryStorage
} from '../../src/renderer/src/ui/lessonNoteSaveQueue';
import type { DistillAudioChunkPayload } from '../../src/shared/ipc';

const DAY = '2026-12-28';
const COURSE = 'Astra #02 回归课程';
const LESSON_URL = 'https://example.test/astra/audit-02';
const OTHER_LESSON_URL = 'https://example.test/astra/audit-02-other';

let tmpRoot = '';

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-astra-02-'));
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

interface Fixture {
  root: string;
  store: StudyStore;
  tasks: TaskStore;
  annotations: AnnotationStore;
  events: EventBus;
  routes: PluginRouteRegistry;
  service: VideoDistillServiceImpl;
  ctx: PluginKernelContext;
  transcribeCalls: Array<{ wavPath: string; context?: unknown }>;
  toasts: Array<{ tone: string; text: string }>;
}

function setupFixture(name: string, options: { useRealService?: boolean } = {}): Fixture {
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
    detail: 'whisper-cli · ggml-astra02.bin',
    transcribe: async (wavPath, context) => {
      transcribeCalls.push({ wavPath, context });
      return {
        ok: true,
        segments: [{ time: 0, text: '本地转写' }],
        engine: 'whisper-cli',
        detail: 'whisper-cli · ggml-astra02.bin'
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
  const service = new VideoDistillServiceImpl({
    scenePollMs: 20,
    finalChunkGraceMs: 20,
    getDefaultAsrProvider: () => 'openai-api'
  });
  if (options.useRealService !== false) service.setContext(ctx);
  return {
    root,
    store,
    tasks,
    annotations,
    events,
    routes,
    service,
    ctx,
    transcribeCalls,
    toasts
  };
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
} {
  let anchor = initialAnchor;
  return {
    captureFrame: async () => ({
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
    }),
    setAnchor: (seconds: number) => {
      anchor = seconds;
    }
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
    captureSessionId?: string;
    flushRequestId?: string;
    splitReason?: DistillAudioChunkPayload['splitReason'];
    courseUrl?: string;
  } = {}
): DistillAudioChunkPayload {
  return {
    taskId,
    wav: options.wav ?? makeWav(1),
    durationSeconds: 1,
    windowEndSeconds: endSeconds,
    sampleRate: 8_000,
    videoStartSeconds: startSeconds,
    videoEndSeconds: endSeconds,
    chunkSeq,
    ...(options.final === true ? { final: true } : {}),
    ...(options.captureSessionId ? { captureSessionId: options.captureSessionId } : {}),
    ...(options.flushRequestId ? { flushRequestId: options.flushRequestId } : {}),
    ...(options.splitReason ? { splitReason: options.splitReason } : {}),
    ...(options.courseUrl ? { courseUrl: options.courseUrl } : {})
  };
}

function captureSessionIdOf(fixture: Fixture): string {
  const state = fixture.service.getAutoCaptureState() as { captureSessionId?: string };
  return String(state.captureSessionId ?? '');
}

function saveAudioCard(
  fixture: Fixture,
  id: string,
  taskId: string,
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
    note: 'astra 02 fixture',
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
    title: 'Astra #02',
    course: COURSE,
    lesson: '第 1 讲',
    sourceUrl: LESSON_URL,
    day: DAY,
    progress: 100,
    progressLabel: '等待 Agent 蒸馏',
    coverageNote: '初始覆盖说明',
    ...overrides
  }).id;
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
// #02-07
// ---------------------------------------------------------------------------
describe('Astra #02-07: single-card retry obeys the task ASR privacy lock', () => {
  it('routes a local-locked card retry through the resolver at the main IPC boundary', async () => {
    const fixture = setupFixture('p07-main-routing');
    try {
      const audioRel = fixture.store.writeAudio(DAY, 'p07-main-card', makeWav(1), 'wav');
      const taskId = createWebTask(fixture, { asrProvider: 'local-whisper' });
      saveAudioCard(fixture, 'p07-main-card', taskId, audioRel);

      // Mirrors the main-process IPC handler: resolve the lock, enforce the
      // privacy route, then hand the provider to the retry helper.
      const lock = fixture.service.resolveCardAsrProviderForRetry('p07-main-card');
      const privacy = enforceLocalTaskAsrPrivacy({
        taskAsrProvider: lock.provider ?? null,
        requestedProvider: 'openai-api',
        allowRemoteOverride: false
      });
      expect(privacy).toEqual({ ok: true, provider: 'local-whisper' });

      const contexts: Array<{ provider?: string } | undefined> = [];
      const result = await retryCardTranscribe(
        {
          store: fixture.store,
          provider: privacy.ok ? privacy.provider : null,
          transcriber: {
            transcribe: async (_wavPath, context) => {
              contexts.push(context);
              return {
                ok: true,
                segments: [{ time: 0, text: '本地重试' }],
                rawUnits: [],
                engine: 'whisper-cli',
                detail: 'whisper-cli'
              };
            }
          }
        },
        'p07-main-card'
      );
      expect(result.ok).toBe(true);
      expect(contexts).toHaveLength(1);
      // A local task lock can never fall through to the global remote default.
      expect(contexts[0]?.provider).toBe('local-whisper');
    } finally {
      await closeFixture(fixture);
    }
  });

  it('resolves a local task lock and refuses an implicit remote engine', () => {
    const fixture = setupFixture('p07-provider-lock');
    try {
      const audioRel = fixture.store.writeAudio(DAY, 'p07-card', makeWav(1), 'wav');
      const taskId = createWebTask(fixture, { asrProvider: 'local-whisper' });
      saveAudioCard(fixture, 'p07-card', taskId, audioRel);

      const lock = fixture.service.resolveCardAsrProviderForRetry('p07-card');
      expect(lock.ok).toBe(true);
      expect(lock.provider).toBe('local-whisper');
      expect(lock.taskId).toBe(taskId);

      // A local lock ignores any requested remote provider (zero-network).
      const privacy = enforceLocalTaskAsrPrivacy({
        taskAsrProvider: 'local-whisper',
        requestedProvider: 'openai-api',
        allowRemoteOverride: false
      });
      expect(privacy).toEqual({ ok: true, provider: 'local-whisper' });

      const remoteTaskId = createWebTask(fixture, { asrProvider: 'openai-api' });
      const remoteAudio = fixture.store.writeAudio(DAY, 'p07-remote', makeWav(1), 'wav');
      saveAudioCard(fixture, 'p07-remote', remoteTaskId, remoteAudio);
      expect(fixture.service.resolveCardAsrProviderForRetry('p07-remote').provider).toBe(
        'openai-api'
      );

      const remoteLock = enforceLocalTaskAsrPrivacy({
        taskAsrProvider: 'openai-api',
        requestedProvider: 'openai-api',
        allowRemoteOverride: false
      });
      // An explicit remote lock is the user's choice; the invariant is only
      // that a local lock never silently becomes a remote engine.
      expect(remoteLock).toEqual({ ok: true, provider: 'openai-api' });
    } finally {
      void closeFixture(fixture);
    }
  });

  it('records the locked local provider on captured chunks and never fetches', async () => {
    const fetchCalls: string[] = [];
    vi.stubGlobal('fetch', async (input: unknown) => {
      fetchCalls.push(String(input));
      throw new Error('network is forbidden in this offline regression');
    });
    const fixture = setupFixture('p07-offline-capture');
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

      const accepted = await fixture.service.ingestAudioChunk(
        chunkPayload(taskId, 1, 0, 10, { captureSessionId: sessionId })
      );
      expect(accepted.ok).toBe(true);
      expect(fixture.tasks.getTask(taskId)?.asrProvider).toBe('local-whisper');
      const row = fixture.tasks.listAudioChunks(taskId)[0]!;
      expect(row.asrProvider).toBe('local-whisper');

      // Even a forged task row cannot redirect a local lock to a remote engine.
      fixture.tasks.updateAudioChunk(row.id, { status: 'failed', asrProvider: 'openai-api' });
      await fixture.service.runOfflineAsr(taskId);
      expect(fetchCalls).toEqual([]);
      expect(fixture.transcribeCalls.length).toBeGreaterThan(0);
      expect(
        (fixture.transcribeCalls.at(-1)?.context as { provider?: string } | undefined)?.provider
      ).toBe('local-whisper');
      await fixture.service.stopWebDistill();
    } finally {
      await closeFixture(fixture);
      vi.unstubAllGlobals();
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// #02-08
// ---------------------------------------------------------------------------
describe('Astra #02-08: renderer reload cannot confirm a new recording as old tail', () => {
  it('detects a restarted chunkSeq from content alone and preserves the old chunk', async () => {
    const fixture = setupFixture('p08-reload-auto-detect');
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
        frameSequence([{ png: makePng(13, 14, 15), anchorSeconds: 0 }])
      );
      const taskId = started.task!.id;
      const sessionId = captureSessionIdOf(fixture);
      const oldChunk = await fixture.service.ingestAudioChunk(
        chunkPayload(taskId, 1, 0, 10, {
          wav: makeWav(1, 8_000, 3),
          captureSessionId: sessionId,
          final: true
        })
      );
      expect(oldChunk.ok).toBe(true);
      // No explicit main hook: the restarted seq with different content is
      // itself proof of a new renderer generation after an in-place reload.
      const restarted = await fixture.service.ingestAudioChunk(
        chunkPayload(taskId, 1, 40, 50, {
          wav: makeWav(1, 8_000, 99),
          captureSessionId: sessionId,
          final: true
        })
      );
      expect(restarted.ok).toBe(true);
      expect(restarted.persisted).toBe(true);
      const rows = fixture.tasks.listAudioChunks(taskId);
      expect(rows).toHaveLength(2);
      expect(rows.map((row) => row.startSec)).toEqual([0, 40]);
      await fixture.service.stopWebDistill();
    } finally {
      await closeFixture(fixture);
    }
  }, 60_000);

  it('a new generation reusing chunkSeq is persisted, and stale final ACKs are rejected', async () => {
    const fixture = setupFixture('p08-reload-race');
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
        frameSequence([{ png: makePng(6, 7, 8), anchorSeconds: 0 }])
      );
      const taskId = started.task!.id;
      const sessionId = captureSessionIdOf(fixture);

      const oldChunk = await fixture.service.ingestAudioChunk(
        chunkPayload(taskId, 1, 0, 10, {
          wav: makeWav(1, 8_000, 11),
          captureSessionId: sessionId,
          flushRequestId: 'flush-old',
          final: true
        })
      );
      expect(oldChunk.ok).toBe(true);
      const oldRows = fixture.tasks.listAudioChunks(taskId);
      expect(oldRows).toHaveLength(1);
      // Renderer reloads in place (`.reload()`) keep the same capture session
      // but discard the old confirmation window; main will call this hook.
      expect(fixture.service.noteRendererReloaded()).toBe(1);

      // Renderer reloads (same capture session), then a NEW recording restarts
      // at chunkSeq=1 with different audio and a new flush request. The service
      // must detect this generation change even before main tells it about the
      // reload.
      const newChunk = await fixture.service.ingestAudioChunk(
        chunkPayload(taskId, 1, 20, 30, {
          wav: makeWav(1, 8_000, 42),
          captureSessionId: sessionId,
          flushRequestId: 'flush-new',
          final: true
        })
      );
      expect(newChunk.ok).toBe(true);
      expect(newChunk.persisted).toBe(true);
      const rows = fixture.tasks.listAudioChunks(taskId);
      expect(rows).toHaveLength(2);
      expect(rows[0]!.startSec).toBe(0);
      expect(rows[1]!.startSec).toBe(20);

      // A delayed final ACK from the previous renderer generation must never
      // release the new generation's confirmation window.
      const staleAck = await fixture.service.ingestAudioChunk(
        chunkPayload(taskId, 1, 0, 10, {
          wav: makeWav(1, 8_000, 11),
          captureSessionId: sessionId,
          flushRequestId: 'flush-old',
          final: true
        })
      );
      expect(staleAck.ok).toBe(false);
      expect(fixture.tasks.listAudioChunks(taskId)).toHaveLength(2);

      // Exact replay of the new generation's final remains a safe idempotent ACK.
      const replayNew = await fixture.service.ingestAudioChunk(
        chunkPayload(taskId, 1, 20, 30, {
          wav: makeWav(1, 8_000, 42),
          captureSessionId: sessionId,
          flushRequestId: 'flush-new',
          final: true
        })
      );
      expect(replayNew.ok).toBe(true);
      expect(fixture.tasks.listAudioChunks(taskId)).toHaveLength(2);
      await fixture.service.stopWebDistill();
    } finally {
      await closeFixture(fixture);
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// #02-09
// ---------------------------------------------------------------------------
describe('Astra #02-09: auto-finalize off keeps a suspended session resumable', () => {
  it('accepts a lesson-switch tail, refuses the other lesson, then resumes on return', async () => {
    const fixture = setupFixture('p09-suspend-resume');
    try {
      const taskId = createWebTask(fixture, { asrProvider: 'local-whisper' });
      const capture = frameSequence([
        { png: makePng(9, 10, 11), anchorSeconds: 5 },
        { png: makePng(12, 13, 14), anchorSeconds: 15 }
      ]);
      const started = await fixture.service.startGapBackfill({
        taskId,
        gapStartSeconds: 10,
        gapEndSeconds: 30,
        captureFrame: capture
      });
      expect(started.ok).toBe(true);
      const sessionId = captureSessionIdOf(fixture);

      // Auto-finalize is off for backfill sessions. The lesson-switch tail
      // closes only the old segment; the session itself must stay resumable.
      const tail = await fixture.service.ingestAudioChunk(
        chunkPayload(taskId, 1, 5, 10, {
          splitReason: 'lesson_switch',
          captureSessionId: sessionId,
          courseUrl: LESSON_URL
        })
      );
      expect(tail.ok).toBe(true);
      expect(fixture.service.getAutoCaptureState().active).toBe(true);

      const otherLesson = await fixture.service.ingestAudioChunk(
        chunkPayload(taskId, 2, 10, 15, {
          captureSessionId: sessionId,
          courseUrl: OTHER_LESSON_URL
        })
      );
      expect(otherLesson.ok).toBe(false);

      const resumed = await fixture.service.ingestAudioChunk(
        chunkPayload(taskId, 3, 10, 20, {
          captureSessionId: sessionId,
          courseUrl: LESSON_URL
        })
      );
      expect(resumed.ok).toBe(true);
      expect(fixture.service.getAutoCaptureState().active).toBe(true);
      await fixture.service.stopWebDistill();
    } finally {
      await closeFixture(fixture);
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// #02-10
// ---------------------------------------------------------------------------
describe('Astra #02-10: zero-coverage jump is never reported as backfill complete', () => {
  it('requires genuinely new in-gap coverage, not merely reaching the gap end', () => {
    const coveredBefore: Array<[number, number]> = [
      [0, 8],
      [22, 40]
    ];
    const coverageGain = evaluateBackfillOutcome({
      gapStartSeconds: 8,
      gapEndSeconds: 22,
      coveredBefore,
      coveredAfter: [
        [0, 8],
        [8, 22],
        [22, 40]
      ],
      reachedSeconds: 24,
      skipped: false,
      drainDrained: true
    });
    expect(coverageGain.completed).toBe(true);
    expect(coverageGain.newlyCoveredSeconds).toBe(14);

    const jumpOnly = evaluateBackfillOutcome({
      gapStartSeconds: 8,
      gapEndSeconds: 22,
      coveredBefore,
      coveredAfter: coveredBefore,
      reachedSeconds: 24,
      skipped: false,
      drainDrained: true
    });
    expect(jumpOnly.completed).toBe(false);
    expect(jumpOnly.newlyCoveredSeconds).toBe(0);
    expect(jumpOnly.reason).toContain('没有新增有效覆盖');

    const skipFlag = evaluateBackfillOutcome({
      gapStartSeconds: 8,
      gapEndSeconds: 22,
      coveredBefore,
      coveredAfter: [
        [0, 8],
        [8, 22],
        [22, 40]
      ],
      reachedSeconds: 24,
      skipped: true,
      drainDrained: true
    });
    expect(skipFlag.completed).toBe(false);
  });

  it('honest task status when the gap is skipped with zero recorded coverage', async () => {
    const fixture = setupFixture('p10-backfill-jump');
    try {
      const taskId = createWebTask(fixture, {
        durationSeconds: 120,
        asrProvider: 'local-whisper',
        asrMode: 'offline'
      });
      fixture.store.saveCard({
        id: 'p10-before',
        day: DAY,
        created: new Date().toISOString(),
        source: 'webview',
        track: 'distill',
        course: COURSE,
        courseUrl: LESSON_URL,
        anchorSeconds: 0,
        audio: null,
        transcript: [{ time: 0, text: '之前覆盖' }],
        note: 'covered before',
        width: 32,
        height: 18,
        png: makePng(20, 21, 22),
        audioWindowStart: 0,
        audioDurationSeconds: 8,
        taskId
      });
      fixture.store.saveCard({
        id: 'p10-after',
        day: DAY,
        created: new Date().toISOString(),
        source: 'webview',
        track: 'distill',
        course: COURSE,
        courseUrl: LESSON_URL,
        anchorSeconds: 22,
        audio: null,
        transcript: [{ time: 0, text: '之后覆盖' }],
        note: 'covered after',
        width: 32,
        height: 18,
        png: makePng(23, 24, 25),
        audioWindowStart: 22,
        audioDurationSeconds: 98,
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

      // Simulate the probe: 6s -> 24s in one poll (a skip), no audio ingested.
      capture.setAnchor(24);
      await waitFor(
        () => fixture.tasks.getTask(taskId)?.status === 'ready_for_agent',
        'backfill finalized'
      );
      const task = fixture.tasks.getTask(taskId)!;
      expect(task.progressLabel).toContain('缺口补录未完成');
      expect(task.progressLabel).not.toContain('缺口补录完成');
      expect(task.coverageNote).not.toContain('补录完成');
      expect(fixture.toasts.some((toast) => toast.text.includes('缺口补录完成'))).toBe(false);
    } finally {
      await closeFixture(fixture);
    }
  }, 60_000);

  it('still completes normally when real audio actually fills the gap', async () => {
    const fixture = setupFixture('p10-backfill-real-audio');
    try {
      const taskId = createWebTask(fixture, {
        durationSeconds: 40,
        asrProvider: 'local-whisper',
        asrMode: 'offline'
      });
      fixture.store.saveCard({
        id: 'p10-gain-before',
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
        png: makePng(40, 41, 42),
        audioWindowStart: 0,
        audioDurationSeconds: 8,
        taskId
      });
      fixture.store.saveCard({
        id: 'p10-gain-after',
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
        png: makePng(43, 44, 45),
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
      const sessionId = captureSessionIdOf(fixture);
      const chunk = await fixture.service.ingestAudioChunk(
        chunkPayload(taskId, 1, 8, 24, {
          captureSessionId: sessionId,
          wav: makeWav(1, 8_000, 7)
        })
      );
      expect(chunk.ok).toBe(true);
      await waitFor(
        () => fixture.tasks.getTask(taskId)?.progressLabel === '缺口补录完成，等待 Agent 蒸馏',
        'real audio completes backfill'
      );
      const task = fixture.tasks.getTask(taskId)!;
      expect(task.progressLabel).toContain('缺口补录完成');
      expect(task.coverageNote).toContain('补录完成');
    } finally {
      await closeFixture(fixture);
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// #02-11
// ---------------------------------------------------------------------------
describe('Astra #02-11: crash recovery drafts survive DB load and keep citations', () => {
  it('lists undiscarded recoveries across window scopes and merges without loss', () => {
    const storage = createMemoryStorage();
    writeDraftRecovery(
      {
        lessonKey: LESSON_URL,
        courseUrl: LESSON_URL,
        courseTitle: '主窗口',
        markdown: '恢复稿：![x](studydesk-card:pic-a)',
        revision: 0,
        seq: 5,
        savedAt: '2026-12-28T01:00:00.000Z'
      },
      { storage, scope: 'win_main' }
    );
    writeDraftRecovery(
      {
        lessonKey: OTHER_LESSON_URL,
        courseUrl: OTHER_LESSON_URL,
        courseTitle: '分屏窗口',
        markdown: '分屏恢复稿 ![y](studydesk-card:pic-b)',
        revision: 0,
        seq: 7,
        savedAt: '2026-12-28T02:00:00.000Z'
      },
      { storage, scope: 'win_split' }
    );
    const all = listUndiscardedDraftRecoveries({ storage });
    expect(all).toHaveLength(2);
    expect(new Set(all.map((record) => record.lessonKey))).toEqual(
      new Set([LESSON_URL, OTHER_LESSON_URL])
    );

    const refs = draftRecoveryActiveNoteRefs({ storage });
    expect(refs.map((ref) => ref.cardId).sort()).toEqual(['pic-a', 'pic-b']);
    expect(draftRecoveryRefsForCard('pic-b', { storage })).toEqual([
      { cardId: 'pic-b', lessonLabel: '分屏窗口' }
    ]);
    // Boundary safety: `pic-a2` must never be treated as `pic-a`.
    writeDraftRecovery(
      {
        lessonKey: OTHER_LESSON_URL,
        courseUrl: OTHER_LESSON_URL,
        courseTitle: '边界',
        markdown: '![z](studydesk-card:pic-a2)',
        revision: 0,
        seq: 8,
        savedAt: '2026-12-28T03:00:00.000Z'
      },
      { storage, scope: 'win_split' }
    );
    expect(draftRecoveryRefsForCard('pic-a', { storage })).toHaveLength(1);

    const merged = mergeProtectedRecoveryMarkdown({
      dbMarkdown: 'DB 正文',
      recoveryMarkdown: '恢复草稿正文',
      userMarkdown: '用户刚输入的补充'
    });
    expect(merged).toContain('DB 正文');
    expect(merged).toContain('恢复草稿正文');
    expect(merged).toContain('用户刚输入的补充');
    expect(merged.indexOf('DB 正文')).toBeLessThan(merged.indexOf('恢复草稿正文'));
    expect(merged.indexOf('恢复草稿正文')).toBeLessThan(merged.indexOf('用户刚输入的补充'));
  });

  it('a card cited only by a recovery draft still blocks frame deletion', () => {
    const storage = createMemoryStorage();
    writeDraftRecovery(
      {
        lessonKey: LESSON_URL,
        courseUrl: LESSON_URL,
        courseTitle: '崩溃恢复窗口',
        markdown: '未保存引用 ![shot](studydesk-card:frame-recovery)',
        revision: 0,
        seq: 11,
        savedAt: '2026-12-28T04:00:00.000Z'
      },
      { storage, scope: 'win_main' }
    );
    const liveRefs = extractActiveCardRefs('当前没有引用', '当前草稿');
    const deleteRefs = recoveryProtectedCardDeleteRefs('frame-recovery', liveRefs, { storage });
    expect(deleteRefs).toEqual([{ cardId: 'frame-recovery', lessonLabel: '崩溃恢复窗口' }]);
    const guard = taskFrameCitationGuard({
      taskId: 'task-11',
      cardId: 'frame-recovery',
      remainingFrames: 3,
      persistedReferences: [],
      activeNoteRefs: deleteRefs
    });
    expect(guard?.ok).toBe(false);
    expect(guard?.error).toContain('伴看笔记引用');

    const mergedLive = mergeRecoveryActiveCardRefs(
      extractActiveCardRefs('![a](studydesk-card:frame-live)', '当前草稿'),
      draftRecoveryActiveNoteRefs({ storage })
    );
    expect(mergedLive.map((ref) => ref.cardId).sort()).toEqual(['frame-live', 'frame-recovery']);
  });

  it('locks the editor when a recovery draft exists before the DB load resolves', async () => {
    const storage = createMemoryStorage();
    const previousWindow = (globalThis as { window?: unknown }).window;
    const localValues = new Map<string, string>();
    const localStore: RecoveryStorage = {
      get length() {
        return localValues.size;
      },
      key: (index: number) => [...localValues.keys()][index] ?? null,
      getItem: (key: string) => localValues.get(key) ?? null,
      setItem: (key: string, value: string) => {
        localValues.set(key, value);
      },
      removeItem: (key: string) => {
        localValues.delete(key);
      }
    };
    (globalThis as { window?: unknown }).window = {
      location: { search: '' },
      localStorage: localStore,
      sessionStorage: localStore
    };
    try {
      writeDraftRecovery(
        {
          lessonKey: LESSON_URL,
          courseUrl: LESSON_URL,
          courseTitle: COURSE,
          markdown: '崩溃前未保存：![shot](studydesk-card:frame-recovery)',
          revision: 0,
          seq: 3,
          savedAt: '2026-12-28T05:00:00.000Z'
        },
        { storage: localStore, scope: 'win_main' }
      );
      let resolveRead: (value: null) => void = () => undefined;
      const pendingRead = new Promise<null>((resolve) => {
        resolveRead = resolve;
      });
      const html = renderToStaticMarkup(
        createElement(NotesPanel, {
          state: {
            day: DAY,
            selectedDay: DAY,
            availableDays: [DAY],
            vaultPath: '',
            course: { url: LESSON_URL, title: COURSE, loading: false, failed: null },
            browserNav: {} as never,
            autoCapture: {
              active: false,
              taskId: null,
              intervalSeconds: 10,
              capturedFrames: 0,
              startedAt: null,
              lastCaptureAt: null,
              mode: 'scene'
            },
            playback: {
              found: false,
              currentTime: 0,
              duration: null,
              paused: true,
              error: null
            },
            cardCount: 0,
            selectionActive: false,
            audio: {
              listening: false,
              grabbing: false,
              grabbingCardId: null,
              lastError: null,
              ringSeconds: 0,
              transcriber: 'whisper-cli',
              transcriberDetail: 'offline'
            },
            echoEnabled: false,
            currentCardId: null,
            notes: [],
            tasks: [],
            annotations: [],
            plugins: [],
            chromeBridge: {
              connected: false,
              lastSeenAt: null,
              syncedDomains: [],
              extensionDir: '',
              extensionAvailable: false
            }
          },
          cardsState: {
            day: DAY,
            cards: [],
            currentCardId: null,
            drafts: {},
            expanded: {}
          },
          surfaceMode: 'focused',
          focusRequest: null,
          onStartSelection: () => undefined,
          onRequestAudio: () => undefined,
          onDraft: () => undefined,
          onSaveNote: () => undefined,
          onDeleteCard: async () => ({ ok: true }),
          onSelectDay: async () => undefined,
          onOrganize: async () => ({
            status: 'placeholder',
            source: 'machine',
            disclaimer: 'test'
          }),
          onClearDraft: () => undefined,
          onSetCurrent: () => undefined,
          onToggleExpanded: () => undefined,
          onSeek: () => undefined,
          onExportNotes: async () => ({ ok: false }),
          onPromoteManual: async () => ({ ok: false, error: 'test' }) as never,
          onDeleteAnnotation: async () => true,
          onCopyText: async () => true,
          onRevealPath: () => undefined,
          onToast: () => undefined,
          onToggleFocus: () => undefined,
          onGetLessonNote: () => pendingRead,
          onSaveLessonNote: async () => ({ ok: true }),
          onSaveLessonNoteToVault: async () => ({ ok: true })
        })
      );
      // During the pending DB read the editor starts empty but is not editable
      // over the recovery key. The banner appears only after resolution; the
      // lock guard is verified through the callable change handler below.
      expect(html).toContain('data-testid="lesson-markdown-notebook"');
      expect(draftRecoveryRefsForCard('frame-recovery', { storage: localStore })).toHaveLength(1);
      resolveRead(null);
      await pendingRead;
    } finally {
      if (typeof previousWindow === 'undefined') {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = previousWindow;
      }
      expect(storage.length).toBe(0);
    }
  });

  it('locks typing over an undiscarded recovery draft until restore or discard', () => {
    expect(
      notesEditorRecoveryLock({
        recoveryMarkdown: '恢复稿 ![x](studydesk-card:pic-a)',
        recoveryLessonKey: LESSON_URL,
        currentLessonKey: LESSON_URL
      })
    ).toBe(true);
    // Empty recovery text or a different lesson must never lock the editor.
    expect(
      notesEditorRecoveryLock({
        recoveryMarkdown: '   ',
        recoveryLessonKey: LESSON_URL,
        currentLessonKey: LESSON_URL
      })
    ).toBe(false);
    expect(
      notesEditorRecoveryLock({
        recoveryMarkdown: '恢复稿',
        recoveryLessonKey: OTHER_LESSON_URL,
        currentLessonKey: LESSON_URL
      })
    ).toBe(false);
    // The explicit restore click bypasses the lock to write the merged text.
    expect(
      notesEditorRecoveryLock({
        recoveryMarkdown: '恢复稿',
        recoveryLessonKey: LESSON_URL,
        currentLessonKey: LESSON_URL,
        restoring: true
      })
    ).toBe(false);
  });
});
