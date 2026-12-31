import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { PNG } from 'pngjs';
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const noop = (): void => undefined;
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/studydesk-w55-mock',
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
  DISTILL_TAIL_CONFIRM_TIMEOUT_TEXT,
  RENDERER_AUDIO_FLUSH_TIMEOUT_MS,
  autoCaptureSessionIdOf,
  buildRendererAudioFlushPayload,
  completeDistillAudioFlush,
  distillAudioFlushAckMatches,
  requestRendererAudioFlush,
  resolveAssetProtocolTarget,
  toDistillAudioChunkPayload
} from '../../src/main/main';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import {
  BOOST_RATE,
  HOLD_THRESHOLD_MS,
  SHORTCUT_HUD_ID,
  SHORTCUT_STATE_CONSOLE_PREFIX,
  buildVideoShortcutsScript,
  createVideoShortcutController,
  type ShortcutFocusState,
  type ShortcutKeyEventLike,
  type ShortcutVideoLike
} from '../../src/plugins/web-capture/shortcuts';
import { VIDEO_PICKER_FN } from '../../src/plugins/web-capture';
import type { DistillAudioChunkPayload, DistillAudioFlushPayload } from '../../src/shared/ipc';
import type { DistillTask } from '../../src/shared/tasks';
import type { WebAutoCaptureState } from '../../src/shared/webOps';

const REPO_ROOT = path.resolve(__dirname, '../..');
const MAIN_SOURCE = fs.readFileSync(path.join(REPO_ROOT, 'src/main/main.ts'), 'utf8');
const RENDERER_AUDIO_SOURCE = fs.readFileSync(
  path.join(REPO_ROOT, 'src/renderer/src/features/audio/useCourseAudio.ts'),
  'utf8'
);

const DAY = '2026-12-25';
const COURSE = 'W55 Astra R6 课程';
const LESSON_URL = 'https://example.test/course/w55-r6-lesson';

let tmpRoot = '';

afterAll(() => {
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function ensureTmpRoot(): string {
  if (!tmpRoot) tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-w55-r6-'));
  return tmpRoot;
}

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

// ---------------------------------------------------------------------------
// P1-2 — (taskId, captureSessionId, flushRequestId) flush waiter binding
// ---------------------------------------------------------------------------

describe('Vault desktop integration redline', () => {
  it('routes Obsidian through the guarded desktop action', () => {
    expect(MAIN_SOURCE).toContain('openExternal: (uri) => desktop.openExternal(uri)');
    expect(MAIN_SOURCE).toContain('createSilentTestGuard');
  });
});

describe('P1-2 flush waiter binds (taskId, captureSessionId, flushRequestId)', () => {
  it('parses captureSessionId + flushRequestId through the main IPC payload sanitizer', () => {
    const payload = toDistillAudioChunkPayload({
      taskId: ' task-r6 ',
      wav: new Uint8Array([1, 2, 3]),
      durationSeconds: 1,
      windowEndSeconds: 1,
      sampleRate: 16_000,
      chunkSeq: 4,
      final: true,
      captureSessionId: ' session-b ',
      flushRequestId: ' req-b '
    });
    expect(payload?.taskId).toBe('task-r6');
    expect(payload?.captureSessionId).toBe('session-b');
    expect(payload?.flushRequestId).toBe('req-b');
    expect(payload?.final).toBe(true);
  });

  it('generates a unique flushRequestId per session-bound request and carries captureSessionId', () => {
    const first = buildRendererAudioFlushPayload('task-r6', 'lesson_switch', 'session-b');
    const second = buildRendererAudioFlushPayload('task-r6', 'lesson_switch', 'session-b');
    expect(first.taskId).toBe('task-r6');
    expect(first.reason).toBe('lesson_switch');
    expect(first.captureSessionId).toBe('session-b');
    expect(first.flushRequestId).toBeTruthy();
    expect(second.flushRequestId).toBeTruthy();
    expect(first.flushRequestId).not.toBe(second.flushRequestId);

    expect(autoCaptureSessionIdOf({ captureSessionId: ' session-b ' })).toBe('session-b');
    expect(autoCaptureSessionIdOf({})).toBeUndefined();
    expect(autoCaptureSessionIdOf(null)).toBeUndefined();
  });

  it('distillAudioFlushAckMatches requires the full triple once the waiter is bound', () => {
    const waiter = { taskId: 'task-r6', captureSessionId: 'session-b', flushRequestId: 'req-b' };
    expect(
      distillAudioFlushAckMatches(waiter, {
        taskId: 'task-r6',
        captureSessionId: 'session-b',
        flushRequestId: 'req-b'
      })
    ).toBe(true);
    // Old session A replay.
    expect(
      distillAudioFlushAckMatches(waiter, {
        taskId: 'task-r6',
        captureSessionId: 'session-a',
        flushRequestId: 'req-a'
      })
    ).toBe(false);
    // Legacy taskId-only replay.
    expect(distillAudioFlushAckMatches(waiter, { taskId: 'task-r6' })).toBe(false);
    // Same session, stale request id.
    expect(
      distillAudioFlushAckMatches(waiter, {
        taskId: 'task-r6',
        captureSessionId: 'session-b',
        flushRequestId: 'req-old'
      })
    ).toBe(false);
    // Same request id, wrong session.
    expect(
      distillAudioFlushAckMatches(waiter, {
        taskId: 'task-r6',
        captureSessionId: 'session-a',
        flushRequestId: 'req-b'
      })
    ).toBe(false);
    // Legacy waiters (not session-bound) stay taskId-scoped.
    expect(distillAudioFlushAckMatches({ taskId: 'task-legacy' }, { taskId: 'task-legacy' })).toBe(
      true
    );
  });

  it('Astra counterexample: stale session A replay never resolves session B wait; matching triple does', async () => {
    vi.useFakeTimers();
    try {
      const logs: Array<{ type: string; data?: object }> = [];
      let reqB = '';
      const pending = requestRendererAudioFlush('task-r6', 'lesson_switch', {
        captureSessionId: 'session-b',
        timeoutMs: RENDERER_AUDIO_FLUSH_TIMEOUT_MS,
        send: (payload) => {
          reqB = (payload as DistillAudioFlushPayload).flushRequestId ?? '';
          expect((payload as DistillAudioFlushPayload).captureSessionId).toBe('session-b');
          expect(reqB).toBeTruthy();
          // Session A's delayed final replay (service dedupe ACK ok=true) and
          // legacy replays must never release session B's waiter.
          expect(
            completeDistillAudioFlush({
              taskId: 'task-r6',
              captureSessionId: 'session-a',
              flushRequestId: 'req-a'
            })
          ).toBe(false);
          expect(completeDistillAudioFlush('task-r6')).toBe(false);
          expect(
            completeDistillAudioFlush({
              taskId: 'task-r6',
              captureSessionId: 'session-b',
              flushRequestId: 'req-old'
            })
          ).toBe(false);
          expect(
            completeDistillAudioFlush({
              taskId: 'task-r6',
              captureSessionId: 'session-a',
              flushRequestId: reqB
            })
          ).toBe(false);
          queueMicrotask(() => {
            expect(
              completeDistillAudioFlush({
                taskId: 'task-r6',
                captureSessionId: 'session-b',
                flushRequestId: reqB
              })
            ).toBe(true);
          });
        },
        log: (type, data) => logs.push({ type, data })
      });
      const outcome = await pending;
      expect(outcome).toEqual({ ok: true, flushed: true });
      expect(logs.map((entry) => entry.type)).toEqual(['renderer-audio-flush-confirmed']);
      const confirmed = logs[0]?.data as Record<string, unknown>;
      expect(confirmed).toMatchObject({
        taskId: 'task-r6',
        captureSessionId: 'session-b',
        flushRequestId: reqB,
        flushed: true
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('stale final ACKs leave the waiter pending until timeout returns honest timed_out', async () => {
    vi.useFakeTimers();
    try {
      const logs: Array<{ type: string; data?: object }> = [];
      let settled: string | null = null;
      const pending = requestRendererAudioFlush('task-timeout-r6', 'stop', {
        captureSessionId: 'session-b',
        timeoutMs: RENDERER_AUDIO_FLUSH_TIMEOUT_MS,
        send: (payload) => {
          const reqB = (payload as DistillAudioFlushPayload).flushRequestId ?? '';
          expect(reqB).toBeTruthy();
          // Only stale replays arrive; B's own final never shows up.
          expect(
            completeDistillAudioFlush({
              taskId: 'task-timeout-r6',
              captureSessionId: 'session-a',
              flushRequestId: 'req-a'
            })
          ).toBe(false);
          expect(completeDistillAudioFlush('task-timeout-r6')).toBe(false);
        },
        log: (type, data) => logs.push({ type, data })
      });
      void pending.then((outcome) => {
        settled = outcome.ok ? 'ok' : 'timeout';
      });
      await Promise.resolve();
      expect(settled).toBeNull();
      await vi.advanceTimersByTimeAsync(RENDERER_AUDIO_FLUSH_TIMEOUT_MS);
      const outcome = await pending;
      expect(outcome).toEqual({ ok: false, timedOut: true });
      expect(settled).toBe('timeout');
      expect(logs.some((entry) => entry.type === 'renderer-audio-flush-confirmed')).toBe(false);
      const timeoutLog = logs.find((entry) => entry.type === 'renderer-audio-flush-timeout');
      expect(timeoutLog?.data).toMatchObject({
        taskId: 'task-timeout-r6',
        captureSessionId: 'session-b',
        timedOut: true,
        timeoutMs: RENDERER_AUDIO_FLUSH_TIMEOUT_MS
      });
      expect(JSON.stringify(timeoutLog?.data)).not.toContain('flushed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('timeout copy is honest and never claims audio is already kept locally', () => {
    expect(DISTILL_TAIL_CONFIRM_TIMEOUT_TEXT).toContain('尾音确认超时');
    expect(DISTILL_TAIL_CONFIRM_TIMEOUT_TEXT).toContain('最后数秒音频可能仍在传输或尚未确认落盘');
    expect(DISTILL_TAIL_CONFIRM_TIMEOUT_TEXT).toContain('可在待蒸馏抽屉核对或补录');
    expect(DISTILL_TAIL_CONFIRM_TIMEOUT_TEXT).not.toContain('已保留在本地');
    expect(MAIN_SOURCE).not.toContain('已保留在本地');
    expect(MAIN_SOURCE).toContain("toast('info', DISTILL_TAIL_CONFIRM_TIMEOUT_TEXT)");
    // Both production flush call sites bind the snapshotted capture session.
    expect(MAIN_SOURCE).toContain('const expectedTaskId = state.taskId;');
    expect(MAIN_SOURCE).toContain(
      'const expectedCaptureSessionId = autoCaptureSessionIdOf(state);'
    );
    expect(MAIN_SOURCE).toContain("requestRendererAudioFlush(expectedTaskId, 'lesson_switch', {");
    expect(MAIN_SOURCE).toContain("requestRendererAudioFlush(state.taskId, 'stop', {");
    expect(MAIN_SOURCE).toContain('captureSessionId: expectedCaptureSessionId');
    // Renderer echoes flushRequestId + captureSessionId onto the final chunk.
    expect(RENDERER_AUDIO_SOURCE).toMatch(
      /flushOptions\?\.captureSessionId\s*\?\?\s*captureSessionIdRef\.current/
    );
    expect(RENDERER_AUDIO_SOURCE).toMatch(
      /flushRequestId\s*\?\s*\{\s*flushRequestId\s*\}\s*:\s*\{\s*\}/
    );
    expect(RENDERER_AUDIO_SOURCE).toContain('flushMeta.flushRequestId');
    expect(RENDERER_AUDIO_SOURCE).toContain('flushMeta.captureSessionId');
  });
});

// ---------------------------------------------------------------------------
// P1-2 — video-distill service routes strictly by captureSessionId and echoes it
// ---------------------------------------------------------------------------

let cardCounter = 0;

interface DistillFixture {
  root: string;
  store: StudyStore;
  tasks: TaskStore;
  annotations: AnnotationStore;
  events: EventBus;
  routes: PluginRouteRegistry;
  service: VideoDistillServiceImpl;
  ctx: PluginKernelContext;
}

function setupDistillFixture(name: string): DistillFixture {
  const root = path.join(ensureTmpRoot(), name);
  fs.mkdirSync(root, { recursive: true });
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const events = new EventBus();
  const routes = new PluginRouteRegistry();
  const transcriber: TranscriberLike = {
    name: 'whisper-cli',
    detail: 'whisper-cli · ggml-test.bin',
    transcribe: async () => ({
      ok: true,
      segments: [{ time: 0, text: 'r6 补录转写句子' }],
      engine: 'whisper-cli',
      detail: 'whisper-cli · ggml-test.bin'
    })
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
  const service = new VideoDistillServiceImpl({ scenePollMs: 20, finalChunkGraceMs: 20 });
  service.setContext(ctx);
  return { root, store, tasks, annotations, events, routes, service, ctx };
}

async function closeDistillFixture(fixture: DistillFixture): Promise<void> {
  await fixture.service.dispose().catch(() => undefined);
  fixture.tasks.close();
  fixture.annotations.close();
  fixture.store.close();
}

function addDistillCard(
  fixture: DistillFixture,
  options: { anchorSeconds: number; audioWindowStart: number; audioDurationSeconds: number }
): string {
  cardCounter += 1;
  const id = `w55-card-${String(cardCounter).padStart(4, '0')}`;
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
    note: 'w55 fixture',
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
    title: 'W55 第 1 讲',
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

function controllableCapture(anchor: number): { captureFrame: () => Promise<CapturedCourseFrame> } {
  const captureFrame = async (): Promise<CapturedCourseFrame> => {
    const rounded = Math.round(anchor);
    return {
      png: makePng(rounded % 256, (rounded * 5) % 256, 120),
      anchorSeconds: anchor,
      durationSeconds: 300,
      title: 'W55 第 1 讲',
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
  options: {
    wav?: Buffer | Uint8Array;
    durationSeconds?: number;
    captureSessionId?: string;
    flushRequestId?: string;
    final?: boolean;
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
    ...(options.captureSessionId !== undefined
      ? { captureSessionId: options.captureSessionId }
      : {}),
    ...(options.flushRequestId !== undefined ? { flushRequestId: options.flushRequestId } : {}),
    ...(options.final === true ? { final: true } : {})
  };
}

function captureSessionIdOf(state: WebAutoCaptureState): string | undefined {
  return (state as WebAutoCaptureState & { captureSessionId?: string }).captureSessionId;
}

describe('P1-2 service routes by captureSessionId and echoes the accepting session', () => {
  it('old session A replay never lands in (or releases) newer session B; B final carries session B', async () => {
    const fixture = setupDistillFixture('p12-session-routing');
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

      const chunkA = await fixture.service.ingestAudioChunk(
        sessionChunkPayload(taskId, 1, 120, 130, {
          wav: makeWav(1, 8_000, 7),
          captureSessionId: session1Id,
          flushRequestId: 'req-a'
        })
      );
      expect(chunkA.ok).toBe(true);
      expect(chunkA.persisted).toBe(true);
      expect(chunkA.captureSessionId).toBe(session1Id);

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

      const chunkB = await fixture.service.ingestAudioChunk(
        sessionChunkPayload(taskId, 1, 120, 130, {
          wav: makeWav(1, 8_000, 42),
          captureSessionId: session2Id,
          flushRequestId: 'req-b'
        })
      );
      expect(chunkB.ok).toBe(true);
      expect(chunkB.captureSessionId).toBe(session2Id);
      expect(fixture.tasks.listAudioChunks(taskId)).toHaveLength(2);

      // Session A's delayed final replay: idempotent ACK that echoes session A,
      // never session B (so a B-bound flush waiter cannot be released).
      const replayA = await fixture.service.ingestAudioChunk(
        sessionChunkPayload(taskId, 1, 120, 130, {
          wav: makeWav(1, 8_000, 7),
          captureSessionId: session1Id,
          flushRequestId: 'req-a',
          final: true
        })
      );
      expect(replayA.ok).toBe(true);
      expect(replayA.captureSessionId).toBe(session1Id);
      expect(fixture.tasks.listAudioChunks(taskId)).toHaveLength(2);

      // A stale session chunk that was never persisted is rejected outright
      // instead of being written into session B.
      const ghostA = await fixture.service.ingestAudioChunk(
        sessionChunkPayload(taskId, 99, 140, 150, {
          wav: makeWav(1, 8_000, 5),
          captureSessionId: session1Id,
          flushRequestId: 'req-a2',
          final: true
        })
      );
      expect(ghostA.ok).toBe(false);
      expect(ghostA.captureSessionId).toBe(session1Id);
      expect(fixture.tasks.listAudioChunks(taskId)).toHaveLength(2);

      // Session B's own final is accepted and echoes session B.
      const finalB = await fixture.service.ingestAudioChunk(
        sessionChunkPayload(taskId, 2, 130, 140, {
          wav: makeWav(1, 8_000, 43),
          captureSessionId: session2Id,
          flushRequestId: 'req-b2',
          final: true
        })
      );
      expect(finalB.ok).toBe(true);
      expect(finalB.persisted).toBe(true);
      expect(finalB.captureSessionId).toBe(session2Id);
      expect(fixture.tasks.listAudioChunks(taskId)).toHaveLength(3);

      // A second final for the same already-closed active session (renderer's
      // own lesson-switch flush followed by the main-requested flush) is an
      // idempotent closure ACK echoing session B.
      const closingAck = await fixture.service.ingestAudioChunk(
        sessionChunkPayload(taskId, 3, 140, 150, {
          wav: new Uint8Array(0),
          durationSeconds: 0,
          captureSessionId: session2Id,
          flushRequestId: 'req-b3',
          final: true
        })
      );
      expect(closingAck.ok).toBe(true);
      expect(closingAck.persisted).toBe(true);
      expect(closingAck.captureSessionId).toBe(session2Id);
      expect(fixture.tasks.listAudioChunks(taskId)).toHaveLength(3);
    } finally {
      await closeDistillFixture(fixture);
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// P1-6 — studydesk-asset:// regular-file gate (FIFO/dir/socket/symlink)
// ---------------------------------------------------------------------------

function r6AssetUrl(relPath: string): string {
  const encoded = relPath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `studydesk-asset://vault/${encoded}`;
}

describe('P1-6 studydesk-asset protocol regular-file gate', () => {
  it('accepts regular files inside the store and returns a proper content type', () => {
    const root = path.join(ensureTmpRoot(), 'p16-ok');
    const store = new StudyStore(path.join(root, 'store'));
    store.init();
    try {
      const rel = 'assets/2026-12-25/ok.png';
      const abs = path.join(store.root, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, makePng(10, 20, 30));

      const resolved = resolveAssetProtocolTarget(store, r6AssetUrl(rel));
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        expect(resolved.absPath).toBe(abs);
        expect(resolved.relativePath).toBe(rel);
        expect(resolved.contentType).toBe('image/png');
      }
      const withQuery = resolveAssetProtocolTarget(store, `${r6AssetUrl(rel)}?cacheBust=1`);
      expect(withQuery.ok).toBe(true);
    } finally {
      store.close();
    }
  });

  it('rejects directories, missing files and escaping symlinks without reading', () => {
    const root = path.join(ensureTmpRoot(), 'p16-dir-symlink');
    const store = new StudyStore(path.join(root, 'store'));
    store.init();
    const readSpy = vi.spyOn(fs, 'readFileSync');
    try {
      fs.mkdirSync(path.join(store.root, 'assets', 'nested'), { recursive: true });
      const dirResolved = resolveAssetProtocolTarget(store, r6AssetUrl('assets/nested'));
      expect(dirResolved.ok).toBe(false);
      if (!dirResolved.ok) expect(dirResolved.status).toBe(404);

      const missing = resolveAssetProtocolTarget(store, r6AssetUrl('assets/missing.png'));
      expect(missing.ok).toBe(false);
      if (!missing.ok) expect(missing.status).toBe(404);

      const outside = path.join(root, 'outside-secret.png');
      fs.writeFileSync(outside, 'outside-secret-bytes');
      fs.symlinkSync(outside, path.join(store.root, 'assets', 'escape.png'));
      const escapeResolved = resolveAssetProtocolTarget(store, r6AssetUrl('assets/escape.png'));
      expect(escapeResolved.ok).toBe(false);
      if (!escapeResolved.ok) expect([403, 404]).toContain(escapeResolved.status);

      const lexicalEscape = resolveAssetProtocolTarget(
        store,
        'studydesk-asset://vault/%2e%2e/%2e%2e/outside-secret.png'
      );
      expect(lexicalEscape.ok).toBe(false);
    } finally {
      readSpy.mockRestore();
      store.close();
    }
    expect(readSpy).not.toHaveBeenCalled();
  });

  it('rejects a real FIFO immediately without blocking or calling readFileSync', () => {
    const root = path.join(ensureTmpRoot(), 'p16-fifo');
    const store = new StudyStore(path.join(root, 'store'));
    store.init();
    try {
      const fifoAbs = path.join(store.root, 'assets', 'named-pipe.png');
      let fifoCreated = false;
      try {
        execFileSync('mkfifo', [fifoAbs], { stdio: 'ignore' });
        fifoCreated = true;
      } catch {
        fifoCreated = false;
      }
      if (process.platform !== 'win32') {
        expect(fifoCreated).toBe(true);
      }
      if (!fifoCreated) return;
      expect(fs.statSync(fifoAbs).isFIFO()).toBe(true);

      const readSpy = vi.spyOn(fs, 'readFileSync');
      const startedAt = Date.now();
      try {
        const resolved = resolveAssetProtocolTarget(store, r6AssetUrl('assets/named-pipe.png'));
        const elapsedMs = Date.now() - startedAt;
        expect(resolved.ok).toBe(false);
        if (!resolved.ok) expect([403, 404]).toContain(resolved.status);
        expect(elapsedMs).toBeLessThan(1_000);
        expect(readSpy).not.toHaveBeenCalled();
      } finally {
        readSpy.mockRestore();
      }
    } finally {
      store.close();
    }
  });

  it('rejects a Unix domain socket inside the store root', async () => {
    if (process.platform === 'win32') return;
    // macOS sockaddr_un paths are capped at 104 bytes, so keep this store short.
    const root = fs.mkdtempSync(
      path.join(process.platform === 'darwin' ? '/tmp' : os.tmpdir(), 'sd-r6-')
    );
    const store = new StudyStore(path.join(root, 's'));
    store.init();
    const socketPath = path.join(store.root, 'assets', 'control.sock');
    const server = net.createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(socketPath, () => resolve());
      });
      const resolved = resolveAssetProtocolTarget(store, r6AssetUrl('assets/control.sock'));
      expect(resolved.ok).toBe(false);
      if (!resolved.ok) expect([403, 404]).toContain(resolved.status);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(socketPath, { force: true });
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('main protocol handler is wired through the tested regular-file helper', () => {
    expect(MAIN_SOURCE).toContain('resolveAssetProtocolTarget(store, request.url)');
    const handlerBlock = MAIN_SOURCE.slice(
      MAIN_SOURCE.indexOf('protocol.handle(ASSET_PROTOCOL'),
      MAIN_SOURCE.indexOf('protocol.handle(ASSET_PROTOCOL') + 1400
    );
    expect(handlerBlock).not.toContain('fs.existsSync');
    expect(handlerBlock).toContain('resolved.ok');
    // P1-04: reads now go through the bounded regular-file helper, not a
    // stat-then-readFileSync path.
    expect(handlerBlock).toContain('readSafeRegularFile(resolved.absPath');
    expect(handlerBlock).not.toContain('fs.readFileSync(resolved.absPath)');
  });
});

// ---------------------------------------------------------------------------
// P1-7 — boost-time rate capture + same-page SPA lesson switch reset
// ---------------------------------------------------------------------------

function makeControllerHarness(rates: { a: number; b: number }): {
  controller: ReturnType<typeof createVideoShortcutController>;
  videoA: ShortcutVideoLike;
  videoB: ShortcutVideoLike;
  setCurrent: (video: ShortcutVideoLike) => void;
  advance: (ms: number) => void;
  boostHuds: number[];
  rateChanges: number[];
  hideBoostCalls: () => number;
} {
  let nowMs = 0;
  let timerSeq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const videoA: ShortcutVideoLike = {
    playbackRate: rates.a,
    currentTime: 30,
    duration: 100,
    paused: false,
    isConnected: true,
    currentSrc: 'https://cdn.example.test/lesson-a.mp4'
  };
  const videoB: ShortcutVideoLike = {
    playbackRate: rates.b,
    currentTime: 60,
    duration: 100,
    paused: false,
    isConnected: true,
    currentSrc: 'https://cdn.example.test/lesson-b.mp4'
  };
  let current: ShortcutVideoLike = videoA;
  const focus: ShortcutFocusState = { editable: false, composing: false, known: true };
  const boostHuds: number[] = [];
  const rateChanges: number[] = [];
  let hideBoostCount = 0;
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
    showBoost: (rate) => boostHuds.push(rate),
    hideBoost: () => {
      hideBoostCount += 1;
    },
    onRateChanged: (rate) => rateChanges.push(rate),
    holdThresholdMs: HOLD_THRESHOLD_MS,
    boostRate: BOOST_RATE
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
    advance,
    boostHuds,
    rateChanges,
    hideBoostCalls: () => hideBoostCount
  };
}

describe('P1-7 boost-time playbackRate capture', () => {
  it('Astra counterexample: A=1.25x keydown, swap to B=1.75x before 240ms → B boosts and restores to 1.75x', () => {
    const harness = makeControllerHarness({ a: 1.25, b: 1.75 });
    expect(harness.controller.keyDown({ key: 'ArrowRight' })).toBe(true);
    harness.advance(100);
    // Player swaps to video B before the hold threshold fires.
    harness.setCurrent(harness.videoB);
    harness.advance(140);
    expect(harness.videoB.playbackRate).toBe(BOOST_RATE);
    expect(harness.videoA.playbackRate).toBe(1.25);
    expect(harness.controller.isBoostActive()).toBe(true);
    expect(harness.controller.getState().savedRate).toBe(1.75);
    expect(harness.boostHuds).toEqual([1.75]);

    expect(harness.controller.keyUp({ key: 'ArrowRight' })).toBe(true);
    expect(harness.videoB.playbackRate).toBe(1.75);
    expect(harness.videoA.playbackRate).toBe(1.25);
    expect(harness.controller.isBoostActive()).toBe(false);
    expect(harness.rateChanges).toEqual([BOOST_RATE, 1.75]);
    expect(harness.hideBoostCalls()).toBe(1);
  });

  it('navigation-safe release restores the same connected same-source video', () => {
    const harness = makeControllerHarness({ a: 1.5, b: 1.5 });
    harness.controller.keyDown({ key: 'ArrowRight' });
    harness.advance(HOLD_THRESHOLD_MS);
    expect(harness.videoA.playbackRate).toBe(BOOST_RATE);
    expect(harness.controller.isBoostedVideoStale()).toBe(false);

    expect(harness.controller.release({ reason: 'navigation', navigationSafe: true })).toBe(true);
    expect(harness.videoA.playbackRate).toBe(1.5);
    expect(harness.videoA.playbackRate).not.toBe(3);
    expect(harness.controller.isBoostActive()).toBe(false);
    expect(harness.hideBoostCalls()).toBe(1);
  });

  it('navigation-safe release never pollutes a replaced video B', () => {
    const harness = makeControllerHarness({ a: 1.75, b: 1.25 });
    harness.controller.keyDown({ key: 'ArrowRight' });
    harness.advance(HOLD_THRESHOLD_MS);
    expect(harness.videoA.playbackRate).toBe(BOOST_RATE);

    // Site disconnects A and mounts B; B ships with its own 1.25x rate.
    harness.videoA.isConnected = false;
    harness.setCurrent(harness.videoB);
    expect(harness.controller.isBoostedVideoStale()).toBe(true);
    expect(harness.controller.release({ reason: 'video-replaced', navigationSafe: true })).toBe(
      true
    );
    expect(harness.videoB.playbackRate).toBe(1.25);
    expect(harness.videoA.playbackRate).toBe(BOOST_RATE);
    expect(harness.controller.isBoostActive()).toBe(false);
    expect(harness.controller.getState()).toMatchObject({
      heldKey: null,
      pressedAt: null,
      boostActive: false,
      timerPending: false
    });
  });

  it('navigation-safe release skips restore when the boosted element switched media source', () => {
    const harness = makeControllerHarness({ a: 1.75, b: 1.5 });
    harness.controller.keyDown({ key: 'ArrowRight' });
    harness.advance(HOLD_THRESHOLD_MS);
    expect(harness.videoA.playbackRate).toBe(BOOST_RATE);

    // Same <video> element is repurposed for the next lesson and already set
    // to the new lesson's own rate.
    harness.videoA.currentSrc = 'https://cdn.example.test/lesson-b.mp4';
    harness.videoA.playbackRate = 1.25;
    expect(harness.controller.isBoostedVideoStale()).toBe(true);
    expect(harness.controller.release({ reason: 'video-emptied', navigationSafe: true })).toBe(
      true
    );
    expect(harness.videoA.playbackRate).toBe(1.25);
    expect(harness.controller.isBoostActive()).toBe(false);
  });
});

// --- fake DOM for the injected page script ---------------------------------

interface R6FakeListener {
  (event: unknown): void;
}

interface R6FakeShadowRoot {
  children: R6FakeElement[];
  appendChild(child: R6FakeElement): R6FakeElement;
  querySelector(selector: string): R6FakeElement | null;
}

interface R6FakeElement {
  tagName: string;
  id: string;
  className: string;
  textContent: string;
  style: { cssText: string };
  attrs: Map<string, string>;
  children: R6FakeElement[];
  parentNode: R6FakeElement | null;
  shadowRoot: R6FakeShadowRoot | null;
  contentDocument: null;
  contentWindow: null;
  isContentEditable: boolean;
  paused: boolean;
  playbackRate: number;
  currentTime: number;
  duration: number;
  readyState: number;
  currentSrc: string;
  readonly isConnected: boolean;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
  appendChild(child: R6FakeElement): R6FakeElement;
  removeChild(child: R6FakeElement): R6FakeElement;
  attachShadow(init: { mode: string }): R6FakeShadowRoot;
  querySelectorAll(selector: string): R6FakeElement[];
  querySelector(selector: string): R6FakeElement | null;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
  play(): Promise<void>;
  pause(): void;
}

interface R6FakeDocument {
  documentElement: R6FakeElement;
  head: R6FakeElement;
  body: R6FakeElement;
  activeElement: R6FakeElement | null;
  hidden: boolean;
  visibilityState: string;
  fullscreenElement: R6FakeElement | null;
  createElement(tagName: string): R6FakeElement;
  getElementById(id: string): R6FakeElement | null;
  querySelectorAll(selector: string): R6FakeElement[];
  querySelector(selector: string): R6FakeElement | null;
  addEventListener(type: string, listener: R6FakeListener, capture?: boolean): void;
  dispatch(type: string, event: unknown): void;
  listenerCount(type: string): number;
}

interface R6FakeWindow {
  innerWidth: number;
  innerHeight: number;
  document: R6FakeDocument;
  location: { href: string };
  history: {
    pushState: (data: unknown, title: string, url?: string | null) => void;
    replaceState: (data: unknown, title: string, url?: string | null) => void;
  };
  __studydeskActiveVideo?: R6FakeElement | null;
  __studydeskVideoShortcuts?: {
    installed: boolean;
    state(): {
      pressedAt: number | null;
      savedRate: number;
      boostActive: boolean;
      heldKey: string | null;
      longPressReached: boolean;
      timerPending: boolean;
    };
    release(reason?: string, pressedAtUpperBound?: number): boolean;
  };
  addEventListener(type: string, listener: R6FakeListener, capture?: boolean): void;
  dispatch(type: string, event: unknown): void;
  listenerCount(type: string): number;
  [key: string]: unknown;
}

function r6MatchesSelector(element: R6FakeElement, selector: string): boolean {
  if (selector === '*') return true;
  if (selector.startsWith('.')) {
    return String(element.className).split(/\s+/).includes(selector.slice(1));
  }
  if (selector.startsWith('#')) return element.id === selector.slice(1);
  return element.tagName === selector.toUpperCase();
}

function makeR6ListenerHub(): {
  add(type: string, listener: R6FakeListener): void;
  dispatch(type: string, event: unknown): void;
  count(type: string): number;
} {
  const listeners = new Map<string, R6FakeListener[]>();
  return {
    add: (type, listener) => {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
    dispatch: (type, event) => {
      for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
    },
    count: (type) => (listeners.get(type) ?? []).length
  };
}

function makeR6FakeDocument(): R6FakeDocument {
  const hub = makeR6ListenerHub();
  const doc: R6FakeDocument = {
    documentElement: null as unknown as R6FakeElement,
    head: null as unknown as R6FakeElement,
    body: null as unknown as R6FakeElement,
    activeElement: null,
    hidden: false,
    visibilityState: 'visible',
    fullscreenElement: null,
    createElement: (tagName) => makeR6FakeElement(tagName, doc),
    getElementById: (id) => {
      const walk = (node: R6FakeElement): R6FakeElement | null => {
        if (node.id === id) return node;
        for (const child of node.children) {
          const found = walk(child);
          if (found) return found;
        }
        return null;
      };
      return doc.documentElement ? walk(doc.documentElement) : null;
    },
    querySelectorAll: (selector) => {
      const found: R6FakeElement[] = [];
      const walk = (node: R6FakeElement): void => {
        for (const child of node.children) {
          if (r6MatchesSelector(child, selector)) found.push(child);
          walk(child);
          if (child.shadowRoot) {
            for (const shadowChild of child.shadowRoot.children) {
              if (r6MatchesSelector(shadowChild, selector)) found.push(shadowChild);
            }
          }
        }
      };
      if (doc.documentElement) walk(doc.documentElement);
      return found;
    },
    querySelector: (selector) => doc.querySelectorAll(selector)[0] ?? null,
    addEventListener: (type, listener) => hub.add(type, listener),
    dispatch: (type, event) => hub.dispatch(type, event),
    listenerCount: (type) => hub.count(type)
  };
  doc.documentElement = doc.createElement('html');
  doc.head = doc.createElement('head');
  doc.body = doc.createElement('body');
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);
  doc.activeElement = doc.body;
  return doc;
}

function makeR6FakeElement(tagName: string, doc: R6FakeDocument): R6FakeElement {
  const element: R6FakeElement = {
    tagName: tagName.toUpperCase(),
    id: '',
    className: '',
    textContent: '',
    style: { cssText: '' },
    attrs: new Map<string, string>(),
    children: [],
    parentNode: null,
    shadowRoot: null,
    contentDocument: null,
    contentWindow: null,
    isContentEditable: false,
    paused: false,
    playbackRate: 1,
    currentTime: 0,
    duration: 100,
    readyState: 4,
    currentSrc: '',
    get isConnected() {
      let node: R6FakeElement | null = element;
      while (node) {
        if (node === doc.documentElement) return true;
        node = node.parentNode;
      }
      return false;
    },
    setAttribute(name, value) {
      element.attrs.set(name, String(value));
    },
    getAttribute(name) {
      return element.attrs.has(name) ? (element.attrs.get(name) as string) : null;
    },
    removeAttribute(name) {
      element.attrs.delete(name);
    },
    appendChild(child) {
      child.parentNode = element;
      element.children.push(child);
      return child;
    },
    removeChild(child) {
      const index = element.children.indexOf(child);
      if (index >= 0) element.children.splice(index, 1);
      if (child.parentNode === element) child.parentNode = null;
      return child;
    },
    attachShadow() {
      const shadow: R6FakeShadowRoot = {
        children: [],
        appendChild(child) {
          child.parentNode = element;
          shadow.children.push(child);
          return child;
        },
        querySelector(selector) {
          return shadow.children.find((child) => r6MatchesSelector(child, selector)) ?? null;
        }
      };
      element.shadowRoot = shadow;
      return shadow;
    },
    querySelectorAll(selector) {
      const found: R6FakeElement[] = [];
      const walk = (node: R6FakeElement): void => {
        for (const child of node.children) {
          if (r6MatchesSelector(child, selector)) found.push(child);
          walk(child);
        }
      };
      walk(element);
      return found;
    },
    querySelector(selector) {
      return element.querySelectorAll(selector)[0] ?? null;
    },
    getBoundingClientRect() {
      if (element.tagName === 'VIDEO') {
        return { left: 0, top: 0, width: 640, height: 360 };
      }
      return { left: 0, top: 0, width: 100, height: 100 };
    },
    play() {
      element.paused = false;
      return Promise.resolve();
    },
    pause() {
      element.paused = true;
    }
  };
  return element;
}

function makeR6FakeWindow(doc: R6FakeDocument): R6FakeWindow {
  const hub = makeR6ListenerHub();
  const location = { href: 'https://example.test/course/lesson-a' };
  const applyUrl = (url?: string | null): void => {
    if (typeof url === 'string' && url) {
      location.href = new URL(url, location.href).href;
    }
  };
  const win: R6FakeWindow = {
    innerWidth: 1280,
    innerHeight: 720,
    document: doc,
    location,
    history: {
      pushState: (_data: unknown, _title: string, url?: string | null) => applyUrl(url),
      replaceState: (_data: unknown, _title: string, url?: string | null) => applyUrl(url)
    },
    addEventListener: (type, listener) => hub.add(type, listener),
    dispatch: (type, event) => hub.dispatch(type, event),
    listenerCount: (type) => hub.count(type)
  };
  return win;
}

class R6ManualScheduler {
  private now = 0;
  private seq = 0;
  private readonly tasks = new Map<number, { at: number; fn: () => void }>();

  setTimeout = (fn: () => void, ms?: number): number => {
    this.seq += 1;
    this.tasks.set(this.seq, { at: this.now + (Number(ms) || 0), fn });
    return this.seq;
  };

  clearTimeout = (id: number): void => {
    this.tasks.delete(Number(id));
  };

  advance(ms: number): void {
    this.now += ms;
    for (;;) {
      let due: [number, { at: number; fn: () => void }] | null = null;
      for (const entry of this.tasks) {
        if (entry[1].at <= this.now && (!due || entry[1].at < due[1].at)) due = entry;
      }
      if (!due) return;
      this.tasks.delete(due[0]);
      due[1].fn();
    }
  }
}

interface R6KeyboardEvent extends ShortcutKeyEventLike {
  defaultPrevented: boolean;
  propagationStopped: boolean;
  preventDefault(): void;
  stopImmediatePropagation(): void;
  stopPropagation(): void;
}

function makeR6KeyEvent(key: string, init: Partial<ShortcutKeyEventLike> = {}): R6KeyboardEvent {
  const event: R6KeyboardEvent = {
    key,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      event.defaultPrevented = true;
    },
    stopImmediatePropagation() {
      event.propagationStopped = true;
    },
    stopPropagation() {
      event.propagationStopped = true;
    },
    ...init
  };
  return event;
}

interface R6ShortcutsPage {
  win: R6FakeWindow;
  doc: R6FakeDocument;
  videoA: R6FakeElement;
  logs: string[];
  scheduler: R6ManualScheduler;
  dispatchKey(
    type: 'keydown' | 'keyup',
    key: string,
    init?: Partial<ShortcutKeyEventLike>
  ): R6KeyboardEvent;
  addVideo(rate: number, currentSrc: string): R6FakeElement;
  replaceVideo(oldVideo: R6FakeElement, rate: number, currentSrc: string): R6FakeElement;
  triggerDomMutation(): void;
  hud(): R6FakeElement | null;
  hudPill(): R6FakeElement | null;
}

function makeR6ShortcutsPage(): R6ShortcutsPage {
  const doc = makeR6FakeDocument();
  const win = makeR6FakeWindow(doc);
  const logs: string[] = [];
  const scheduler = new R6ManualScheduler();
  let observerCallback: (() => void) | null = null;
  class FakeMutationObserver {
    constructor(callback: () => void) {
      observerCallback = callback;
    }
    observe(): void {}
    disconnect(): void {}
  }
  const addVideo = (rate: number, currentSrc: string): R6FakeElement => {
    const video = doc.createElement('video');
    video.playbackRate = rate;
    video.currentSrc = currentSrc;
    video.currentTime = 30;
    doc.body.appendChild(video);
    return video;
  };
  const videoA = addVideo(1.5, 'https://cdn.example.test/lesson-a.mp4');
  const run = new Function(
    'window',
    'document',
    'console',
    'setTimeout',
    'clearTimeout',
    'MutationObserver',
    `return ${buildVideoShortcutsScript({ videoPickerSource: VIDEO_PICKER_FN })};`
  ) as (
    targetWin: R6FakeWindow,
    targetDoc: R6FakeDocument,
    consoleObj: { debug: (message: string) => void },
    setTimeoutFn: (fn: () => void, ms?: number) => number,
    clearTimeoutFn: (id: number) => void,
    mutationObserver: typeof FakeMutationObserver
  ) => boolean;
  const installed = run(
    win,
    doc,
    { debug: (message) => logs.push(message) },
    scheduler.setTimeout,
    scheduler.clearTimeout,
    FakeMutationObserver
  );
  if (!installed) throw new Error('shortcuts script did not install');
  return {
    win,
    doc,
    videoA,
    logs,
    scheduler,
    dispatchKey: (type, key, init) => {
      const event = makeR6KeyEvent(key, init);
      win.dispatch(type, event);
      return event;
    },
    addVideo,
    replaceVideo: (oldVideo, rate, currentSrc) => {
      doc.body.removeChild(oldVideo);
      return addVideo(rate, currentSrc);
    },
    triggerDomMutation: () => {
      observerCallback?.();
    },
    hud: () => doc.getElementById(SHORTCUT_HUD_ID),
    hudPill: () => {
      const host = doc.getElementById(SHORTCUT_HUD_ID);
      if (!host || !host.shadowRoot) return null;
      return host.shadowRoot.querySelector('.studydesk-shortcut-pill');
    }
  };
}

describe('P1-7 injected script resets boost on same-page SPA lesson switches', () => {
  it('is valid JavaScript and installs SPA navigation + media reset listeners', () => {
    const script = buildVideoShortcutsScript({ videoPickerSource: VIDEO_PICKER_FN });
    expect(() => new Function(script)).not.toThrow();
    expect(script).toContain('popstate');
    expect(script).toContain('hashchange');
    expect(script).toContain('pushState');
    expect(script).toContain('replaceState');
    expect(script).toContain('emptied');
    expect(script).toContain('isBoostedVideoStale');
    expect(script).toContain('navigationSafe');

    const page = makeR6ShortcutsPage();
    expect(page.win.listenerCount('popstate')).toBe(1);
    expect(page.win.listenerCount('hashchange')).toBe(1);
    expect(page.doc.listenerCount('emptied')).toBe(1);
    expect(page.doc.listenerCount('loadstart')).toBe(1);
  });

  it('history.pushState during boost restores the same video, exits boost and hides the HUD without pagehide/keyup', () => {
    const page = makeR6ShortcutsPage();
    page.videoA.playbackRate = 1.5;
    page.dispatchKey('keydown', 'ArrowRight');
    page.scheduler.advance(HOLD_THRESHOLD_MS);
    expect(page.videoA.playbackRate).toBe(BOOST_RATE);
    expect(page.win.__studydeskVideoShortcuts?.state().boostActive).toBe(true);
    expect(page.hud()?.getAttribute('data-visible')).toBe('1');
    expect(page.hud()?.getAttribute('data-boost')).toBe('1');
    expect(page.hudPill()?.textContent).toBe('⏩ 3.0x 倍速快进（松开恢复 1.5x）');

    // SPA lesson switch: no pagehide, no keyup.
    page.win.history.pushState({}, '', '/course/lesson-b');
    expect(page.win.location.href).toBe('https://example.test/course/lesson-b');
    expect(page.win.__studydeskVideoShortcuts?.state()).toMatchObject({
      boostActive: false,
      heldKey: null,
      pressedAt: null,
      timerPending: false
    });
    expect(page.videoA.playbackRate).toBe(1.5);
    expect(page.hud()?.getAttribute('data-visible')).toBeNull();
    expect(page.hud()?.getAttribute('data-boost')).toBeNull();
    expect(page.logs.at(-1)).toBe(
      `${SHORTCUT_STATE_CONSOLE_PREFIX}${JSON.stringify({ type: 'rate', rate: 1.5 })}`
    );

    // The late physical keyup is swallowed and must never seek the new lesson.
    const before = page.videoA.currentTime;
    const up = page.dispatchKey('keyup', 'ArrowRight');
    expect(up.defaultPrevented).toBe(true);
    expect(page.videoA.currentTime).toBe(before);
  });

  it('replaceState / popstate / hashchange also exit boost without pagehide or keyup', () => {
    for (const signal of ['replaceState', 'popstate', 'hashchange'] as const) {
      const page = makeR6ShortcutsPage();
      page.videoA.playbackRate = 1.75;
      page.dispatchKey('keydown', 'ArrowRight');
      page.scheduler.advance(HOLD_THRESHOLD_MS);
      expect(page.videoA.playbackRate).toBe(BOOST_RATE);
      if (signal === 'replaceState') {
        page.win.history.replaceState({}, '', '/course/lesson-b');
      } else if (signal === 'popstate') {
        page.win.location.href = 'https://example.test/course/lesson-b';
        page.win.dispatch('popstate', {});
      } else {
        page.win.location.href = 'https://example.test/course/lesson-b#section';
        page.win.dispatch('hashchange', {});
      }
      expect(page.win.__studydeskVideoShortcuts?.state().boostActive).toBe(false);
      expect(page.win.__studydeskVideoShortcuts?.state().heldKey).toBeNull();
      expect(page.videoA.playbackRate).toBe(1.75);
      expect(page.hud()?.getAttribute('data-visible')).toBeNull();
    }
  });

  it('video DOM replacement during boost clears state and never pollutes the new video rate', () => {
    const page = makeR6ShortcutsPage();
    page.videoA.playbackRate = 1.75;
    page.dispatchKey('keydown', 'ArrowRight');
    page.scheduler.advance(HOLD_THRESHOLD_MS);
    expect(page.videoA.playbackRate).toBe(BOOST_RATE);
    expect(page.win.__studydeskVideoShortcuts?.state().boostActive).toBe(true);

    // Site disconnects video A and mounts video B with its own 1.25x rate.
    const videoB = page.replaceVideo(page.videoA, 1.25, 'https://cdn.example.test/lesson-b.mp4');
    expect(page.videoA.isConnected).toBe(false);
    expect(videoB.isConnected).toBe(true);
    page.triggerDomMutation();

    expect(page.win.__studydeskVideoShortcuts?.state()).toMatchObject({
      boostActive: false,
      heldKey: null,
      pressedAt: null,
      timerPending: false
    });
    expect(videoB.playbackRate).toBe(1.25);
    expect(page.videoA.playbackRate).toBe(BOOST_RATE);
    expect(page.hud()?.getAttribute('data-visible')).toBeNull();
    expect(page.hud()?.getAttribute('data-boost')).toBeNull();

    // Late keyup from the old lesson does not seek or touch B.
    const before = videoB.currentTime;
    page.dispatchKey('keyup', 'ArrowRight');
    expect(videoB.currentTime).toBe(before);
    expect(videoB.playbackRate).toBe(1.25);
  });

  it('video emptied with a swapped source clears state without clobbering the new lesson rate', () => {
    const page = makeR6ShortcutsPage();
    page.videoA.playbackRate = 1.75;
    page.dispatchKey('keydown', 'ArrowRight');
    page.scheduler.advance(HOLD_THRESHOLD_MS);
    expect(page.videoA.playbackRate).toBe(BOOST_RATE);

    // Same <video> element gets the next lesson's source and rate; the media
    // element fires `emptied` while the old boost is still active.
    page.videoA.currentSrc = 'https://cdn.example.test/lesson-b.mp4';
    page.videoA.playbackRate = 1.25;
    page.doc.dispatch('emptied', { type: 'emptied', target: page.videoA });

    expect(page.win.__studydeskVideoShortcuts?.state().boostActive).toBe(false);
    expect(page.win.__studydeskVideoShortcuts?.state().heldKey).toBeNull();
    expect(page.videoA.playbackRate).toBe(1.25);
    expect(page.hud()?.getAttribute('data-visible')).toBeNull();
    page.dispatchKey('keyup', 'ArrowRight');
    expect(page.videoA.playbackRate).toBe(1.25);
  });

  it('SPA navigation before the 240ms threshold cancels the pending hold (no boost on the new lesson)', () => {
    const page = makeR6ShortcutsPage();
    page.videoA.playbackRate = 1.5;
    page.dispatchKey('keydown', 'ArrowRight');
    page.scheduler.advance(100);
    page.win.history.pushState({}, '', '/course/lesson-b');
    page.scheduler.advance(500);
    expect(page.videoA.playbackRate).toBe(1.5);
    expect(page.win.__studydeskVideoShortcuts?.state()).toMatchObject({
      boostActive: false,
      heldKey: null,
      timerPending: false
    });
    const before = page.videoA.currentTime;
    page.dispatchKey('keyup', 'ArrowRight');
    expect(page.videoA.currentTime).toBe(before);
  });
});
