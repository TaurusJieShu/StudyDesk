import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PNG } from 'pngjs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

vi.mock('electron', () => {
  const noop = (): void => undefined;
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/studydesk-w48-mock',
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
import { StudyStore } from '../../src/entities/store/studyStore';
import { packIdFor } from '../../src/entities/vpm/pack';
import {
  activeNoteRefsForCard,
  collectPersistedCardNoteReferences,
  extractCardRefsFromMarkdown,
  normalizeAudioDrainStatus,
  rememberActiveNoteRefs,
  taskFrameCitationGuard,
  toDistillAudioChunkPayload,
  waitForDistillSessionDrain,
  type ActiveNoteRefRegistry
} from '../../src/main/main';
import { createReceiver, type ReceiverHandle } from '../../src/main/receiver';
import {
  PDF_PPT_IPC_CHANNELS,
  createPdfPptPlugin,
  pdfRenderScopeFromEvent,
  registerPdfPptIpc
} from '../../src/plugins/pdf-ppt';
import type { PdfPptPlugin } from '../../src/plugins/pdf-ppt';
import { DocumentRenderer, fileFingerprint } from '../../src/plugins/pdf-ppt/renderer';
import type { PdfPptStore } from '../../src/plugins/pdf-ppt/store';
import type { PdfPptService } from '../../src/plugins/pdf-ppt/service';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import {
  BOOST_RATE,
  HOLD_THRESHOLD_MS,
  createVideoShortcutController,
  type ShortcutFocusState,
  type ShortcutVideoLike
} from '../../src/plugins/web-capture/shortcuts';
import { autoCaptureSessionIdOf } from '../../src/renderer/src/features/audio/useCourseAudio';
import type { DistillAudioChunkPayload } from '../../src/shared/ipc';
import type { DocumentRecord } from '../../src/shared/pdfPpt';
import type { DistillTask } from '../../src/shared/tasks';
import { EMPTY_AUTO_CAPTURE, type WebAutoCaptureState } from '../../src/shared/webOps';

const DAY = '2026-12-25';
const COURSE = 'W48 Astra R5 课程';
const LESSON_URL = 'https://example.test/course/w48-r5-lesson';
const PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

let tmpRoot = '';

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-w48-r5-distill-shell-'));
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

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

function makeWav(seconds: number, sampleRate = 8_000, fill = 1): Buffer {
  const sampleCount = Math.round(seconds * sampleRate);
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
  buffer.fill(fill % 251, 44);
  return buffer;
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`condition not met in ${timeoutMs}ms: ${label}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// P0-3 — TaskStore capture_session_id schema + session-scoped dedupe
// ---------------------------------------------------------------------------

describe('P0-3 task_audio_chunks capture_session_id', () => {
  it('migrates an existing DB: adds capture_session_id and allows seq=1 in a new session', () => {
    const dbPath = path.join(tmpRoot, 'p03-legacy.db');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE task_audio_chunks (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        card_id TEXT NOT NULL DEFAULT '',
        chunk_index INTEGER NOT NULL DEFAULT 0,
        chunk_seq INTEGER,
        audio_rel_path TEXT NOT NULL DEFAULT '',
        start_sec REAL,
        end_sec REAL,
        playback_rate REAL NOT NULL DEFAULT 1,
        asr_provider TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        segments_json TEXT NOT NULL DEFAULT '[]',
        error TEXT,
        source TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_task_audio_chunks_task_seq_unique
        ON task_audio_chunks (task_id, chunk_seq) WHERE chunk_seq IS NOT NULL;
      INSERT INTO task_audio_chunks (
        id, task_id, card_id, chunk_index, chunk_seq, audio_rel_path, start_sec, end_sec,
        playback_rate, status, segments_json, source, created_at, updated_at
      ) VALUES (
        'tac-legacy', 'task-1', 'card-1', 0, 1, 'audio/day/card-1.wav', 0, 10,
        1, 'ok', '[]', 'web-auto-capture', '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z'
      );
    `);
    legacy.close();

    const tasks = new TaskStore(dbPath);
    tasks.init();
    try {
      const legacyRow = tasks.findAudioChunkBySeq('task-1', 1);
      expect(legacyRow?.captureSessionId).toBe('');

      // A fresh backfill session starting again at seq=1 must be persisted, not discarded.
      const fresh = tasks.recordAudioChunk({
        taskId: 'task-1',
        cardId: 'card-2',
        chunkSeq: 1,
        captureSessionId: 'session-2',
        audioRelPath: 'audio/day/card-2.wav'
      });
      expect(fresh.captureSessionId).toBe('session-2');
      expect(tasks.listAudioChunks('task-1')).toHaveLength(2);
      expect(tasks.findAudioChunkBySeq('task-1', 1, 'session-2')?.id).toBe(fresh.id);
      expect(tasks.findAudioChunkBySeq('task-1', 1, 'session-1')).toBeNull();
    } finally {
      tasks.close();
    }
  });

  it('dedupes (task, captureSession, seq) replays while keeping legacy empty-session dedupe', () => {
    const tasks = new TaskStore(path.join(tmpRoot, 'p03-dedupe.db'));
    tasks.init();
    try {
      const first = tasks.recordAudioChunk({
        taskId: 'task-1',
        cardId: 'card-1',
        chunkSeq: 1,
        captureSessionId: 's1',
        audioRelPath: 'a.wav'
      });
      const replay = tasks.recordAudioChunk({
        taskId: 'task-1',
        cardId: 'card-1',
        chunkSeq: 1,
        captureSessionId: 's1',
        audioRelPath: 'a.wav'
      });
      expect(replay.id).toBe(first.id);
      expect(tasks.listAudioChunks('task-1')).toHaveLength(1);

      const secondSession = tasks.recordAudioChunk({
        taskId: 'task-1',
        cardId: 'card-2',
        chunkSeq: 1,
        captureSessionId: 's2',
        audioRelPath: 'b.wav'
      });
      expect(secondSession.id).not.toBe(first.id);
      expect(tasks.listAudioChunks('task-1')).toHaveLength(2);

      // Legacy callers (no captureSessionId) still dedupe on (taskId, chunkSeq).
      const legacyFirst = tasks.recordAudioChunk({
        taskId: 'task-legacy',
        cardId: 'c',
        chunkSeq: 4
      });
      const legacyReplay = tasks.recordAudioChunk({
        taskId: 'task-legacy',
        cardId: 'c',
        chunkSeq: 4
      });
      expect(legacyReplay.id).toBe(legacyFirst.id);
      expect(tasks.listAudioChunks('task-legacy')).toHaveLength(1);
    } finally {
      tasks.close();
    }
  });
});

// ---------------------------------------------------------------------------
// P0-3 — video-distill service: fresh backfill WAV at seq=1 is never discarded
// ---------------------------------------------------------------------------

type SessionChunkPayload = DistillAudioChunkPayload & { captureSessionId?: string };

interface DistillFixture {
  root: string;
  store: StudyStore;
  tasks: TaskStore;
  annotations: AnnotationStore;
  events: EventBus;
  routes: PluginRouteRegistry;
  service: VideoDistillServiceImpl;
  ctx: PluginKernelContext;
  logs: Array<{ type: string; data: Record<string, unknown> }>;
  toasts: Array<{ tone: string; text: string }>;
  state: { transcribeDelayMs: number; transcribeCalls: number };
}

function setupDistillFixture(
  name: string,
  options: { audioStopTimeoutMs?: number } = {}
): DistillFixture {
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
  const logs: Array<{ type: string; data: Record<string, unknown> }> = [];
  const toasts: Array<{ tone: string; text: string }> = [];
  events.on('toast', (payload) => {
    toasts.push({ tone: payload.tone, text: payload.text });
  });
  const state = { transcribeDelayMs: 0, transcribeCalls: 0 };
  const transcriber: TranscriberLike = {
    name: 'whisper-cli',
    detail: 'whisper-cli · ggml-test.bin',
    transcribe: async () => {
      state.transcribeCalls += 1;
      if (state.transcribeDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, state.transcribeDelayMs));
      }
      return {
        ok: true,
        segments: [{ time: 0, text: '补录转写句子' }],
        engine: 'whisper-cli',
        detail: 'whisper-cli · ggml-test.bin'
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
    log: (type, data) => {
      logs.push({ type, data: (data ?? {}) as Record<string, unknown> });
    },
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
    ...(typeof options.audioStopTimeoutMs === 'number'
      ? { audioStopTimeoutMs: options.audioStopTimeoutMs }
      : {})
  });
  service.setContext(ctx);
  return { root, store, tasks, annotations, events, routes, service, ctx, logs, toasts, state };
}

async function closeDistillFixture(fixture: DistillFixture): Promise<void> {
  await fixture.service.dispose().catch(() => undefined);
  fixture.tasks.close();
  fixture.annotations.close();
  fixture.store.close();
}

let cardCounter = 0;

function addDistillCard(
  fixture: DistillFixture,
  options: {
    anchorSeconds: number;
    audioWindowStart: number | null;
    audioDurationSeconds: number | null;
  }
): string {
  cardCounter += 1;
  const id = `w48-card-${String(cardCounter).padStart(4, '0')}`;
  fixture.store.saveCard({
    id,
    day: DAY,
    created: new Date().toISOString(),
    source: 'webview',
    track: 'distill',
    course: COURSE,
    courseUrl: LESSON_URL,
    anchorSeconds: options.anchorSeconds,
    transcript: [{ time: 0, text: `片段 ${options.anchorSeconds}s` }],
    audio: `audio/${DAY}/${id}.wav`,
    note: 'w48 fixture',
    width: 32,
    height: 18,
    png: makePng(options.anchorSeconds % 255, (options.anchorSeconds * 3) % 255, 90),
    durationSeconds: 300,
    audioWindowStart: options.audioWindowStart,
    audioDurationSeconds: options.audioDurationSeconds
  });
  return id;
}

function seedCoveredTask(fixture: DistillFixture): { taskId: string } {
  addDistillCard(fixture, { anchorSeconds: 0, audioWindowStart: 0, audioDurationSeconds: 120 });
  addDistillCard(fixture, {
    anchorSeconds: 180,
    audioWindowStart: 180,
    audioDurationSeconds: 120
  });
  const task: DistillTask = fixture.tasks.createTask({
    kind: 'web_distill',
    status: 'ready_for_agent',
    packId: packIdFor(DAY, COURSE, LESSON_URL),
    title: 'W48 第 1 讲',
    course: COURSE,
    lesson: '第 1 讲',
    sourceUrl: LESSON_URL,
    day: DAY,
    progress: 100,
    progressLabel: '等待 Agent 蒸馏',
    coverageNote: '初始覆盖说明',
    frameCount: 2,
    segmentCount: 2,
    audioChunkCount: 2,
    durationSeconds: 300
  });
  return { taskId: task.id };
}

function controllableCapture(initialAnchor: number): {
  captureFrame: () => Promise<CapturedCourseFrame>;
} {
  const captureFrame = async (): Promise<CapturedCourseFrame> => {
    const rounded = Math.round(initialAnchor);
    return {
      png: makePng(rounded % 256, (rounded * 5) % 256, 120),
      anchorSeconds: initialAnchor,
      durationSeconds: 300,
      title: 'W48 第 1 讲',
      url: LESSON_URL,
      paused: false,
      captureSource: 'video-canvas',
      playbackRate: 1,
      seeking: false,
      readyState: 4
    };
  };
  return { captureFrame };
}

function sessionChunkPayload(
  taskId: string,
  chunkSeq: number,
  startSeconds: number,
  endSeconds: number,
  options: { wav?: Buffer; captureSessionId?: string; final?: boolean } = {}
): SessionChunkPayload {
  return {
    taskId,
    wav: options.wav ?? makeWav(1),
    durationSeconds: 1,
    windowEndSeconds: endSeconds,
    sampleRate: 8_000,
    videoStartSeconds: startSeconds,
    videoEndSeconds: endSeconds,
    chunkSeq,
    ...(options.captureSessionId !== undefined
      ? { captureSessionId: options.captureSessionId }
      : {}),
    ...(options.final === true ? { final: true } : {})
  };
}

function captureSessionIdOf(state: WebAutoCaptureState): string | undefined {
  return (state as WebAutoCaptureState & { captureSessionId?: string }).captureSessionId;
}

describe('P0-3 gap backfill captureSessionId', () => {
  it('saves BOTH recordings when seq=1 repeats across session 1 and backfill session 2, deduping only inside session 2', async () => {
    const fixture = setupDistillFixture('p03-backfill-two-sessions');
    try {
      const { taskId } = seedCoveredTask(fixture);
      const capture = controllableCapture(125);

      const first = await fixture.service.startGapBackfill({
        taskId,
        gapStartSeconds: 120,
        gapEndSeconds: 180,
        captureFrame: capture.captureFrame
      });
      expect(first.ok).toBe(true);
      const session1Id = captureSessionIdOf(fixture.service.getAutoCaptureState());
      expect(session1Id).toBeTruthy();
      await waitFor(() => fixture.store.listAllWithMeta().length > 2, 'session 1 frame');

      const wavA = makeWav(1, 8_000, 7);
      const chunkA = await fixture.service.ingestAudioChunk(
        sessionChunkPayload(taskId, 1, 120, 130, {
          wav: wavA,
          captureSessionId: session1Id
        })
      );
      expect(chunkA.ok).toBe(true);
      expect(chunkA.persisted).toBe(true);

      const stopped = await fixture.service.stopWebDistill();
      expect(stopped.stoppedTaskId).toBe(taskId);
      await fixture.service.waitForSessionAudioDrain(taskId, 5_000);

      const second = await fixture.service.startGapBackfill({
        taskId,
        gapStartSeconds: 120,
        gapEndSeconds: 180,
        captureFrame: capture.captureFrame
      });
      expect(second.ok).toBe(true);
      const session2Id = captureSessionIdOf(fixture.service.getAutoCaptureState());
      expect(session2Id).toBeTruthy();
      expect(session2Id).not.toBe(session1Id);

      const wavB = makeWav(1, 8_000, 99);
      const chunkB = await fixture.service.ingestAudioChunk(
        sessionChunkPayload(taskId, 1, 120, 130, {
          wav: wavB,
          captureSessionId: session2Id
        })
      );
      expect(chunkB.ok).toBe(true);
      expect(chunkB.persisted).toBe(true);

      const replayB = await fixture.service.ingestAudioChunk(
        sessionChunkPayload(taskId, 1, 120, 130, {
          wav: wavB,
          captureSessionId: session2Id
        })
      );
      expect(replayB).toMatchObject({ ok: true, persisted: true, segments: 0 });

      const rows = fixture.tasks.listAudioChunks(taskId);
      expect(rows).toHaveLength(2);
      expect(new Set(rows.map((row) => row.captureSessionId)).size).toBe(2);
      expect(new Set(rows.map((row) => row.audioRelPath)).size).toBe(2);
      expect(new Set(rows.map((row) => row.captureSessionId))).toEqual(
        new Set([session1Id, session2Id])
      );
    } finally {
      await closeDistillFixture(fixture);
    }
  }, 60_000);

  it('scopes legacy payloads (no captureSessionId) to the active session so a backfill restart still saves seq=1', async () => {
    const fixture = setupDistillFixture('p03-legacy-renderer');
    try {
      const { taskId } = seedCoveredTask(fixture);
      const capture = controllableCapture(125);
      await fixture.service.startGapBackfill({
        taskId,
        gapStartSeconds: 120,
        gapEndSeconds: 180,
        captureFrame: capture.captureFrame
      });
      await waitFor(() => fixture.store.listAllWithMeta().length > 2, 'session 1 frame');
      const first = await fixture.service.ingestAudioChunk(
        sessionChunkPayload(taskId, 1, 120, 130, { wav: makeWav(1, 8_000, 11) })
      );
      expect(first.ok).toBe(true);
      await fixture.service.stopWebDistill();
      await fixture.service.waitForSessionAudioDrain(taskId, 5_000);

      await fixture.service.startGapBackfill({
        taskId,
        gapStartSeconds: 120,
        gapEndSeconds: 180,
        captureFrame: capture.captureFrame
      });
      const second = await fixture.service.ingestAudioChunk(
        sessionChunkPayload(taskId, 1, 120, 130, { wav: makeWav(1, 8_000, 42) })
      );
      expect(second.ok).toBe(true);
      expect(second.persisted).toBe(true);
      expect(fixture.tasks.listAudioChunks(taskId)).toHaveLength(2);
    } finally {
      await closeDistillFixture(fixture);
    }
  }, 60_000);

  it('exposes a fresh captureSessionId per auto-capture/backfill session and forwards it through main IPC parsing', () => {
    const sample: WebAutoCaptureState & { captureSessionId?: string } = {
      ...EMPTY_AUTO_CAPTURE,
      captureSessionId: 'session-xyz'
    };
    expect(autoCaptureSessionIdOf(sample)).toBe('session-xyz');
    expect(autoCaptureSessionIdOf(EMPTY_AUTO_CAPTURE)).toBeNull();

    const payload = toDistillAudioChunkPayload({
      taskId: 'task-1',
      wav: new Uint8Array([1, 2, 3]),
      durationSeconds: 1,
      windowEndSeconds: 1,
      sampleRate: 16000,
      chunkSeq: 1,
      captureSessionId: ' session-xyz '
    });
    expect(payload?.captureSessionId).toBe('session-xyz');
  });
});

// ---------------------------------------------------------------------------
// P1-1 — receiver revokes live WebSockets on token rotation
// ---------------------------------------------------------------------------

let activeReceiver: ReceiverHandle | null = null;

afterEach(async () => {
  if (activeReceiver) {
    await activeReceiver.close().catch(() => undefined);
    activeReceiver = null;
  }
});

async function startR5Receiver(options: {
  token: string;
  maxConcurrentBytes?: number;
}): Promise<{ receiver: ReceiverHandle; captures: { count: number } }> {
  const captures = { count: 0 };
  const receiver = await createReceiver({
    token: options.token,
    port: 0,
    ...(typeof options.maxConcurrentBytes === 'number'
      ? { maxConcurrentBytes: options.maxConcurrentBytes }
      : {}),
    onCapture: () => {
      captures.count += 1;
      return { cardId: `card-${captures.count}`, anchor: '0:01' };
    },
    routes: {
      list: () => [
        {
          pluginId: 'w48-test',
          handler: (_req, res, url) => {
            if (url.pathname !== '/api/w48-ping') return false;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
            return true;
          }
        }
      ]
    }
  });
  activeReceiver = receiver;
  return { receiver, captures };
}

function openReceiverWs(receiver: ReceiverHandle, token: string): WebSocket {
  return new WebSocket(`ws://127.0.0.1:${receiver.port}/api/ws?token=${encodeURIComponent(token)}`);
}

function waitForWsMessage(
  ws: WebSocket,
  predicate: (message: Record<string, unknown>) => boolean
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('timed out waiting for WebSocket message'));
    }, 5_000);
    const cleanup = (): void => {
      clearTimeout(timer);
      ws.off('message', onMessage);
      ws.off('error', onError);
    };
    const onMessage = (data: unknown): void => {
      try {
        const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (predicate(parsed)) {
          cleanup();
          resolve(parsed);
        }
      } catch {
        // ignore non-JSON frames
      }
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    ws.on('message', onMessage);
    ws.on('error', onError);
  });
}

function waitForWsClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });
}

function httpGetStatus(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      })
      .on('error', reject);
  });
}

describe('P1-1 receiver revokes live WebSockets on token rotation', () => {
  it('closes a pre-rotation socket with 4001 immediately and never accepts its queued capture', async () => {
    const { receiver, captures } = await startR5Receiver({ token: 'token-old' });
    const ws = openReceiverWs(receiver, 'token-old');
    await waitForWsMessage(ws, (message) => message.type === 'ready');

    const closed = waitForWsClose(ws);
    // Queue a capture in the same tick as rotation: the server must drop it.
    ws.send(
      JSON.stringify({
        type: 'start',
        meta: { image: PNG_DATA_URL, url: LESSON_URL, title: 'W48', t: 1 }
      })
    );
    ws.send(JSON.stringify({ type: 'end' }));
    receiver.setToken('token-new');

    const closeInfo = await closed;
    expect(closeInfo.code).toBe(4001);
    expect(closeInfo.reason).toBe('token_rotated');
    await sleep(80);
    expect(receiver.token).toBe('token-new');
    // No capture was saved from the revoked socket.
    expect(captures.count).toBe(0);
  });

  it('rejects the old token and lets fresh HTTP + WS connections with the new token succeed', async () => {
    const { receiver } = await startR5Receiver({ token: 'token-old' });
    expect(
      await httpGetStatus(`http://127.0.0.1:${receiver.port}/api/w48-ping?token=token-old`)
    ).toBe(200);

    receiver.setToken('token-new');
    expect(
      await httpGetStatus(`http://127.0.0.1:${receiver.port}/api/w48-ping?token=token-old`)
    ).toBe(401);
    expect(
      await httpGetStatus(`http://127.0.0.1:${receiver.port}/api/w48-ping?token=token-new`)
    ).toBe(200);

    const oldWs = openReceiverWs(receiver, 'token-old');
    const oldRejected = await new Promise<boolean>((resolve) => {
      oldWs.on('open', () => resolve(false));
      oldWs.on('error', () => resolve(true));
      oldWs.on('unexpected-response', () => resolve(true));
    });
    expect(oldRejected).toBe(true);

    const ws = openReceiverWs(receiver, 'token-new');
    await waitForWsMessage(ws, (message) => message.type === 'ready');
    ws.send(
      JSON.stringify({
        type: 'start',
        meta: { image: PNG_DATA_URL, url: LESSON_URL, title: 'W48', t: 1, source: 'r5-test' }
      })
    );
    ws.send(Buffer.from([1, 2, 3]));
    const saved = waitForWsMessage(ws, (message) => message.type === 'saved');
    ws.send(JSON.stringify({ type: 'end' }));
    const outcome = await saved;
    expect(outcome.ok).toBe(true);
    ws.close();
  });

  it('releases in-flight byte reservations held by a revoked socket', async () => {
    const { receiver } = await startR5Receiver({ token: 'token-old', maxConcurrentBytes: 1_000 });
    const ws1 = openReceiverWs(receiver, 'token-old');
    await waitForWsMessage(ws1, (message) => message.type === 'ready');
    ws1.send(JSON.stringify({ type: 'start', meta: { image: PNG_DATA_URL } }));
    ws1.send(Buffer.alloc(600, 1));
    ws1.send(JSON.stringify({ type: 'ping' }));
    await waitForWsMessage(ws1, (message) => message.type === 'pong');

    const closed = waitForWsClose(ws1);
    receiver.setToken('token-new');
    await closed;

    const ws2 = openReceiverWs(receiver, 'token-new');
    await waitForWsMessage(ws2, (message) => message.type === 'ready');
    ws2.send(
      JSON.stringify({
        type: 'start',
        meta: { image: PNG_DATA_URL, url: LESSON_URL, title: 'W48', t: 1, source: 'r5-test' }
      })
    );
    ws2.send(Buffer.alloc(600, 2));
    const outcome = waitForWsMessage(
      ws2,
      (message) => message.type === 'saved' || message.type === 'error'
    );
    ws2.send(JSON.stringify({ type: 'end' }));
    const result = await outcome;
    expect(result.type).toBe('saved');
    ws2.close();
  });
});

// ---------------------------------------------------------------------------
// P1-2 — typed drain results + sessionGeneration fencing
// ---------------------------------------------------------------------------

describe('P1-2 sessionGeneration fence and typed drain status', () => {
  it('a slow generation-1 finalizer keeps generation-2 out until the same task has sealed', async () => {
    const fixture = setupDistillFixture('p12-gen-fence');
    try {
      const { taskId } = seedCoveredTask(fixture);
      const capture = controllableCapture(125);
      fixture.state.transcribeDelayMs = 250;

      const session1 = await fixture.service.startGapBackfill({
        taskId,
        gapStartSeconds: 120,
        gapEndSeconds: 180,
        captureFrame: capture.captureFrame
      });
      expect(session1.ok).toBe(true);
      await waitFor(() => fixture.store.listAllWithMeta().length > 2, 'generation 1 frame');
      const chunk = await fixture.service.ingestAudioChunk(
        sessionChunkPayload(taskId, 1, 120, 130)
      );
      expect(chunk.ok).toBe(true);

      // Stop generation 1 while its ASR chunk is still in flight (slow finalizer).
      const stopped = await fixture.service.stopWebDistill();
      expect(stopped.stoppedTaskId).toBe(taskId);

      const backfill = {
        taskId,
        gapStartSeconds: 120,
        gapEndSeconds: 180,
        captureFrame: capture.captureFrame
      };
      const blocked = await fixture.service.startGapBackfill(backfill);
      expect(blocked.ok).toBe(false);
      expect(fixture.tasks.getTask(taskId)?.status).toBe('preparing');
      const drain = await fixture.service.waitForSessionAudioDrain(taskId);
      expect(drain.drained).toBe(true);
      expect(fixture.tasks.getTask(taskId)?.status).toBe('ready_for_agent');
      expect(fixture.tasks.listAudioChunks(taskId)).toMatchObject([{ status: 'ok' }]);

      const session2 = await fixture.service.startGapBackfill(backfill);
      expect(session2.ok).toBe(true);
      expect(fixture.tasks.getTask(taskId)?.status).toBe('preparing');
      expect(fixture.tasks.getTask(taskId)?.progress).toBeLessThan(100);

      // Generation 2 itself still finalizes normally.
      await fixture.service.stopWebDistill();
      await waitFor(
        () => fixture.tasks.getTask(taskId)?.status === 'ready_for_agent',
        'generation 2 finalize'
      );
    } finally {
      await closeDistillFixture(fixture);
    }
  }, 60_000);

  it('waitForSessionAudioDrain resolves { drained, timedOut, pendingChunks } honestly', async () => {
    const fixture = setupDistillFixture('p12-drain-status');
    try {
      const { taskId } = seedCoveredTask(fixture);
      const capture = controllableCapture(125);
      await fixture.service.startGapBackfill({
        taskId,
        gapStartSeconds: 120,
        gapEndSeconds: 180,
        captureFrame: capture.captureFrame
      });
      await waitFor(() => fixture.store.listAllWithMeta().length > 2, 'backfill frame');
      fixture.state.transcribeDelayMs = 120;
      await fixture.service.ingestAudioChunk(sessionChunkPayload(taskId, 1, 120, 130));

      const timedOut = await fixture.service.waitForSessionAudioDrain(taskId, 25);
      expect(timedOut).toEqual({ drained: false, timedOut: true, pendingChunks: 1 });

      const drained = await fixture.service.waitForSessionAudioDrain(taskId, 5_000);
      expect(drained).toEqual({ drained: true, timedOut: false, pendingChunks: 0 });
    } finally {
      await closeDistillFixture(fixture);
    }
  }, 60_000);

  it('normalizes main-process drain outcomes and logs incomplete tails as timed out', async () => {
    expect(normalizeAudioDrainStatus(undefined)).toEqual({
      drained: true,
      timedOut: false,
      pendingChunks: 0
    });
    expect(normalizeAudioDrainStatus({ drained: true, timedOut: false, pendingChunks: 0 })).toEqual(
      { drained: true, timedOut: false, pendingChunks: 0 }
    );
    expect(normalizeAudioDrainStatus({ drained: false, timedOut: true, pendingChunks: 3 })).toEqual(
      { drained: false, timedOut: true, pendingChunks: 3 }
    );
    // A "drained" flag with pending chunks is still not complete.
    expect(normalizeAudioDrainStatus({ drained: true, pendingChunks: 2 })).toEqual({
      drained: false,
      timedOut: true,
      pendingChunks: 2
    });

    const logs: Array<{ type: string; data?: object }> = [];
    const fakeService = {
      waitForSessionAudioDrain: async () => ({ drained: false, timedOut: true, pendingChunks: 4 })
    } as unknown as Parameters<typeof waitForDistillSessionDrain>[0];
    const incomplete = await waitForDistillSessionDrain(
      fakeService,
      'task-drain',
      50,
      (type, data) => logs.push({ type, data })
    );
    expect(incomplete).toEqual({ drained: false, timedOut: true, pendingChunks: 4 });
    expect(logs.some((entry) => entry.type === 'distill-session-drain-incomplete')).toBe(true);

    const stalledLogs: Array<{ type: string; data?: object }> = [];
    const stalledService = {
      waitForSessionAudioDrain: () => new Promise(() => undefined)
    } as unknown as Parameters<typeof waitForDistillSessionDrain>[0];
    const stalled = await waitForDistillSessionDrain(
      stalledService,
      'task-stalled',
      10,
      (type, data) => stalledLogs.push({ type, data })
    );
    expect(stalled.drained).toBe(false);
    expect(stalled.timedOut).toBe(true);
    expect(stalled.pendingChunks).toBe(-1);
    expect(stalledLogs.some((entry) => entry.type === 'distill-session-drain-timeout')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// P1-4 — per-window PDF render queue isolation
// ---------------------------------------------------------------------------

interface PdfServiceFixture {
  root: string;
  plugin: PdfPptPlugin;
  service: PdfPptService;
  store: PdfPptStore;
  renderer: DocumentRenderer;
  doc: DocumentRecord;
  close: () => void;
}

let pdfFixtureCounter = 0;

function setupPdfServiceFixture(): PdfServiceFixture {
  pdfFixtureCounter += 1;
  const root = path.join(tmpRoot, `p14-pdf-${pdfFixtureCounter}`);
  fs.mkdirSync(root, { recursive: true });
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const events = new EventBus();
  const routes = new PluginRouteRegistry();
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot: path.join(root, 'vault'),
    store,
    tasks,
    annotations,
    transcriber: {
      name: 'unit-stub',
      detail: 'unit-stub',
      transcribe: async () => ({ ok: true, segments: [], engine: 'unit-stub', detail: 'unit-stub' })
    },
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
  const plugin = createPdfPptPlugin();
  plugin.init(ctx);
  const internals = plugin.service as unknown as {
    state: { store: PdfPptStore; renderer: DocumentRenderer };
  };
  const pdfPath = path.join(root, 'dummy.pdf');
  fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
  const now = new Date().toISOString();
  const doc = internals.state.store.insertDocument({
    id: 'doc-w48-r5',
    kind: 'pdf',
    title: 'doc-w48-r5',
    subject: '',
    filePath: pdfPath,
    convertedPdfPath: null,
    pageCount: 12,
    lastPage: 1,
    createdAt: now,
    updatedAt: now,
    sourceFingerprint: fileFingerprint(pdfPath)
  });
  const renderer = new DocumentRenderer(internals.state.store, { poolLimit: 1 });
  internals.state.renderer = renderer;
  return {
    root,
    plugin,
    service: plugin.service,
    store: internals.state.store,
    renderer,
    doc,
    close: () => {
      plugin.dispose();
      tasks.close();
      annotations.close();
      store.close();
    }
  };
}

describe('P1-4 PDF per-window render queue isolation', () => {
  it('derives win:<webContentsId> scopes and passes them through the IPC handler', async () => {
    expect(pdfRenderScopeFromEvent({ sender: { id: 42 } })).toBe('win:42');
    expect(pdfRenderScopeFromEvent({})).toBe('win:unknown');
    expect(pdfRenderScopeFromEvent(null)).toBe('win:unknown');

    const fixture = setupPdfServiceFixture();
    try {
      const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
      const ipcMain = {
        handle: (
          channel: string,
          listener: (event: unknown, ...args: unknown[]) => unknown
        ): void => {
          handlers.set(channel, listener);
        }
      };
      const spy = vi.spyOn(fixture.service, 'renderPage').mockResolvedValue({
        ok: true,
        docId: fixture.doc.id,
        page: 3,
        pageCount: 12,
        width: 10,
        height: 10,
        imageUrl: '',
        pageText: '',
        engine: 'stub'
      });
      registerPdfPptIpc(ipcMain, fixture.service);
      const handler = handlers.get(PDF_PPT_IPC_CHANNELS.renderPage);
      expect(handler).toBeTruthy();
      await handler?.({ sender: { id: 77 } }, { docId: fixture.doc.id, page: 3 });
      expect(spy).toHaveBeenCalledWith(fixture.doc.id, 3, { scope: 'win:77' });
      spy.mockRestore();
    } finally {
      fixture.close();
    }
  });

  it('passes per-window windowId to the renderer and defaults HTTP callers to "http"', async () => {
    const fixture = setupPdfServiceFixture();
    try {
      const seen: Array<string | undefined> = [];
      const internals = fixture.service as unknown as {
        state: { renderer: DocumentRenderer };
      };
      internals.state.renderer = {
        sourceFingerprintFor: () => fixture.doc.sourceFingerprint ?? 'fp-stub',
        renderPage: async (_doc: DocumentRecord, page: number, options?: { windowId?: string }) => {
          seen.push(options?.windowId);
          return {
            ok: true,
            page,
            pageCount: 12,
            width: 10,
            height: 10,
            imageRelPath: '',
            imageDataUrl: null,
            pageText: '',
            engine: 'stub'
          };
        }
      } as unknown as DocumentRenderer;

      await fixture.service.renderPage(fixture.doc.id, 1, { scope: 'win:1' });
      await fixture.service.renderPage(fixture.doc.id, 1, { scope: 'win:2' });
      await fixture.service.renderPage(fixture.doc.id, 1);
      expect(seen).toEqual(['win:1', 'win:2', 'http']);
    } finally {
      fixture.close();
    }
  });

  it('two concurrent PdfPptService.renderPage calls with distinct window scopes do not supersede each other', async () => {
    const fixture = setupPdfServiceFixture();
    try {
      const internals = fixture.renderer as unknown as {
        renderPdfPageImageNow: (...args: unknown[]) => Promise<unknown>;
        getPageText: (...args: unknown[]) => Promise<{ text: string; engine: string }>;
      };
      const started: number[] = [];
      internals.renderPdfPageImageNow = async (...args: unknown[]) => {
        started.push(Number(args[2]));
        await sleep(40);
        return { ok: true, imageRelPath: '', width: 10, height: 10, engine: 'stub' };
      };
      internals.getPageText = async () => ({ text: '', engine: 'none' });

      const [first, third, second] = await Promise.all([
        fixture.service.renderPage(fixture.doc.id, 1, { scope: 'win:1' }),
        fixture.service.renderPage(fixture.doc.id, 3, { scope: 'win:1' }),
        fixture.service.renderPage(fixture.doc.id, 2, { scope: 'win:2' })
      ]);
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      expect(third.ok).toBe(true);
      expect(started).toHaveLength(3);
      expect(new Set(started)).toEqual(new Set([1, 2, 3]));
    } finally {
      fixture.close();
    }
  }, 60_000);

  it('same-scope concurrent page flips still supersede (isolation comes from the scope key)', async () => {
    const fixture = setupPdfServiceFixture();
    try {
      const internals = fixture.renderer as unknown as {
        renderPdfPageImageNow: (...args: unknown[]) => Promise<unknown>;
        getPageText: (...args: unknown[]) => Promise<{ text: string; engine: string }>;
      };
      const started: number[] = [];
      internals.renderPdfPageImageNow = async (...args: unknown[]) => {
        started.push(Number(args[2]));
        await sleep(40);
        return { ok: true, imageRelPath: '', width: 10, height: 10, engine: 'stub' };
      };
      internals.getPageText = async () => ({ text: '', engine: 'none' });

      const results = await Promise.all([
        fixture.service.renderPage(fixture.doc.id, 1, { scope: 'win:1' }),
        fixture.service.renderPage(fixture.doc.id, 2, { scope: 'win:1' }),
        fixture.service.renderPage(fixture.doc.id, 3, { scope: 'win:1' })
      ]);
      expect(results[0]?.ok).toBe(true);
      expect(results[1].ok).toBe(false);
      expect(results[1].engine).toBe('superseded');
      expect(results[1].error ?? '').toContain('superseded');
      expect(results[2]?.ok).toBe(true);
      expect(started).toEqual([1, 3]);
    } finally {
      fixture.close();
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// P1-7 — Hold-→ 3.0x restores the exact boosted <video> element
// ---------------------------------------------------------------------------

function makeSwapHarness(initialRate: number): {
  controller: ReturnType<typeof createVideoShortcutController>;
  videoA: ShortcutVideoLike;
  videoB: ShortcutVideoLike;
  setCurrent: (video: ShortcutVideoLike) => void;
  advance: (ms: number) => void;
} {
  let nowMs = 0;
  let timerSeq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const videoA: ShortcutVideoLike = {
    playbackRate: initialRate,
    currentTime: 30,
    duration: 100,
    paused: false
  };
  const videoB: ShortcutVideoLike = {
    playbackRate: 1.5,
    currentTime: 60,
    duration: 100,
    paused: false
  };
  let current: ShortcutVideoLike = videoA;
  const focus: ShortcutFocusState = { editable: false, composing: false, known: true };
  const controller = createVideoShortcutController({
    getVideo: () => current,
    getFocusState: () => focus,
    now: () => nowMs,
    schedule: (callback, ms) => {
      timerSeq += 1;
      const id = timerSeq;
      timers.set(id, { at: nowMs + ms, fn: callback });
      return id;
    },
    cancelSchedule: (handle) => {
      timers.delete(handle as number);
    },
    holdThresholdMs: HOLD_THRESHOLD_MS
  });
  const advance = (ms: number): void => {
    nowMs += ms;
    for (const [id, timer] of [...timers]) {
      if (timer.at <= nowMs) {
        timers.delete(id);
        timer.fn();
      }
    }
  };
  return {
    controller,
    videoA,
    videoB,
    setCurrent: (video: ShortcutVideoLike) => {
      current = video;
    },
    advance
  };
}

describe('P1-7 Hold-→ 3.0x retains the exact boosted video element', () => {
  it('restores video A on keyup after the site swapped A → B mid-hold without touching B', () => {
    const harness = makeSwapHarness(1.25);
    expect(harness.controller.keyDown({ key: 'ArrowRight' })).toBe(true);
    harness.advance(HOLD_THRESHOLD_MS);
    expect(harness.videoA.playbackRate).toBe(BOOST_RATE);
    expect(harness.controller.isBoostActive()).toBe(true);

    // Site replaces the active <video> A with B during the hold.
    harness.setCurrent(harness.videoB);

    expect(harness.controller.keyUp({ key: 'ArrowRight' })).toBe(true);
    expect(harness.videoA.playbackRate).toBe(1.25);
    expect(harness.videoB.playbackRate).toBe(1.5);
    expect(harness.controller.isBoostActive()).toBe(false);
  });

  it('restores the retained element on blur/pagehide style release and never clobbers the new one', () => {
    const harness = makeSwapHarness(1.75);
    expect(harness.controller.keyDown({ key: 'ArrowRight' })).toBe(true);
    harness.advance(HOLD_THRESHOLD_MS + 10);
    expect(harness.videoA.playbackRate).toBe(BOOST_RATE);

    harness.setCurrent(harness.videoB);
    expect(harness.controller.release({ reason: 'blur' })).toBe(true);
    expect(harness.videoA.playbackRate).toBe(1.75);
    expect(harness.videoB.playbackRate).toBe(1.5);

    // A later hold boosts whichever element is current (B) from its own rate.
    expect(harness.controller.keyDown({ key: 'ArrowRight' })).toBe(true);
    harness.advance(HOLD_THRESHOLD_MS);
    expect(harness.videoB.playbackRate).toBe(BOOST_RATE);
    expect(harness.controller.keyUp({ key: 'ArrowRight' })).toBe(true);
    expect(harness.videoB.playbackRate).toBe(1.5);
    expect(harness.videoA.playbackRate).toBe(1.75);
  });
});

// ---------------------------------------------------------------------------
// P0-2 — cross-window active editor citation guard
// ---------------------------------------------------------------------------

describe('P0-2 cross-window active editor citation guard', () => {
  it('tracks each window’s live draft refs and blocks frame deletion with the exact error', () => {
    const registry: ActiveNoteRefRegistry = new Map();
    const window1Refs = extractCardRefsFromMarkdown(
      '前文\n![00:10 截图](studydesk-card:card-y)\n后文',
      '第 1 讲 · 随堂笔记'
    );
    expect(window1Refs).toEqual([{ cardId: 'card-y', lessonLabel: '第 1 讲 · 随堂笔记' }]);

    rememberActiveNoteRefs(registry, 101, window1Refs);
    const activeRefs = activeNoteRefsForCard(registry, 'card-y');
    expect(activeRefs).toHaveLength(1);

    // Window 2's delete only knows `{ taskId, cardId }`; the guard still sees window 1's draft.
    const blocked = taskFrameCitationGuard({
      taskId: 'task-1',
      cardId: 'card-y',
      remainingFrames: 3,
      persistedReferences: [],
      activeNoteRefs: activeRefs
    });
    expect(blocked).toEqual({
      ok: false,
      taskId: 'task-1',
      cardId: 'card-y',
      remainingFrames: 3,
      error: '该截图正被伴看笔记引用，请先从笔记移除引用后再删除'
    });

    // Clearing the window's refs (or destroying its webContents) unblocks deletion.
    rememberActiveNoteRefs(registry, 101, []);
    expect(activeNoteRefsForCard(registry, 'card-y')).toEqual([]);
    expect(
      taskFrameCitationGuard({
        taskId: 'task-1',
        cardId: 'card-y',
        remainingFrames: 3,
        persistedReferences: [],
        activeNoteRefs: activeNoteRefsForCard(registry, 'card-y')
      })
    ).toBeNull();
  });

  it('scans persisted lesson_notes references and blocks even when no window reports live refs', () => {
    const notes = [
      { markdown: '没有引用的笔记', courseTitle: '其他讲' },
      { markdown: '![截图](studydesk-card:card-z)', courseTitle: '第 2 讲' }
    ];
    expect(collectPersistedCardNoteReferences(notes, 'card-z')).toEqual(['第 2 讲']);
    expect(collectPersistedCardNoteReferences(notes, 'card-zz')).toEqual([]);

    const blocked = taskFrameCitationGuard({
      taskId: 'task-2',
      cardId: 'card-z',
      remainingFrames: 1,
      persistedReferences: collectPersistedCardNoteReferences(notes, 'card-z'),
      activeNoteRefs: []
    });
    expect(blocked?.ok).toBe(false);
    expect(blocked?.error).toBe('该截图正被伴看笔记引用，请先从笔记移除引用后再删除');
  });

  it('extracts unique refs and de-duplicates window + persisted labels', () => {
    const refs = extractCardRefsFromMarkdown(
      '![a](studydesk-card:card-1) ![b](studydesk-card:card-1) ![c](studydesk-card:card-2)',
      '草稿'
    );
    expect(refs.map((ref) => ref.cardId)).toEqual(['card-1', 'card-2']);

    const registry: ActiveNoteRefRegistry = new Map();
    rememberActiveNoteRefs(registry, 7, [{ cardId: 'card-1', lessonLabel: '第 1 讲' }]);
    const guard = taskFrameCitationGuard({
      taskId: 'task-3',
      cardId: 'card-1',
      remainingFrames: 2,
      persistedReferences: ['第 1 讲'],
      activeNoteRefs: activeNoteRefsForCard(registry, 'card-1')
    });
    expect(guard?.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// P2-1 — package.json version metadata
// ---------------------------------------------------------------------------

describe('P2-1 package metadata', () => {
  it('package.json version is 0.7.11', () => {
    const pkgPath = path.resolve(__dirname, '..', '..', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    expect(pkg.version).toBe('0.7.11');
  });
});
