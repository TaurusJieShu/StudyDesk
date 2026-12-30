import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AnnotationStore } from '../../src/core/annotationStore';
import type { PluginKernelContext, TranscriberLike } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import { shouldSkipRevisitAudio } from '../../src/plugins/video-distill/timelineAudio';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM extension module exercised directly.
import {
  listSealedSegments,
  persistSealedSegment,
  resetSealedAudioDbCache
} from '../../extension/lib/audioStore.js';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM extension module exercised directly.
import {
  pendingAudioDetailText,
  pendingAudioSummaryText
} from '../../extension/lib/pendingAudio.js';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM extension module exercised directly.
import { offscreenIdleDecision } from '../../extension/lib/recorderStatus.js';

const DAY = '2026-12-30';
const COURSE = '高等数学 · 微积分';
const LESSON_URL = 'https://www.bilibili.com/video/BV1fixR1Test';
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === 'object' ? (value as JsonRecord) : {};
}

function jsonResponse(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(payload)
  };
}

async function waitUntil(predicate: () => boolean, attempts = 300, stepMs = 10): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error('waitUntil timed out');
}

function runFfmpeg(args: string[]): void {
  const result = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    encoding: 'utf8',
    timeout: 30_000
  });
  if (result.error || result.status !== 0) {
    throw new Error(`ffmpeg failed: ${result.error?.message ?? String(result.stderr)}`);
  }
}

function makeFakeIndexedDb(options: {
  mode?: 'ok' | 'put-error' | 'tx-abort' | 'tx-error';
  seed?: JsonRecord[];
} = {}) {
  const stores = new Map<string, Map<string, JsonRecord>>();
  const initialStore = new Map<string, JsonRecord>();
  for (const item of options.seed || []) {
    if (item && typeof item.operationId === 'string') {
      initialStore.set(item.operationId, { ...item });
    }
  }
  stores.set('sealed_segments', initialStore);
  let mode: 'ok' | 'put-error' | 'tx-abort' | 'tx-error' = options.mode || 'ok';

  const makeRequest = (exec: () => unknown) => {
    const request: JsonRecord = {};
    queueMicrotask(() => {
      try {
        request.result = exec();
        if (typeof request.onsuccess === 'function') {
          (request.onsuccess as (event: unknown) => void)({ target: request });
        }
      } catch (error) {
        request.error = error;
        if (typeof request.onerror === 'function') {
          (request.onerror as (event: unknown) => void)({ target: request });
        }
      }
    });
    return request;
  };

  const factory = {
    open: () => {
      const request: JsonRecord = {};
      queueMicrotask(() => {
        const db = {
          objectStoreNames: { contains: (name: string) => stores.has(name) },
          createObjectStore: (name: string) => {
            if (!stores.has(name)) stores.set(name, new Map());
            return { name };
          },
          transaction: (name: string) => {
            const tx: JsonRecord = {};
            const fireComplete = () => {
              queueMicrotask(() => {
                if (typeof tx.oncomplete === 'function') {
                  (tx.oncomplete as (event: unknown) => void)({ target: tx });
                }
              });
            };
            const fireAbort = (error: Error) => {
              tx.error = error;
              queueMicrotask(() => {
                if (typeof tx.onabort === 'function') {
                  (tx.onabort as (event: unknown) => void)({ target: tx });
                }
              });
            };
            const fireError = (error: Error) => {
              tx.error = error;
              queueMicrotask(() => {
                if (typeof tx.onerror === 'function') {
                  (tx.onerror as (event: unknown) => void)({ target: tx });
                }
              });
            };
            tx.objectStore = () => {
              if (!stores.has(name)) stores.set(name, new Map());
              const store = stores.get(name)!;
              return {
                put: (value: JsonRecord) =>
                  makeRequest(() => {
                    if (mode === 'put-error') {
                      const err = new Error('QuotaExceededError: 离线存储已满');
                      fireAbort(err);
                      throw err;
                    }
                    if (mode === 'tx-abort') {
                      // put request itself succeeds, then the transaction aborts before commit
                      fireAbort(new Error('AbortError: 事务提交前中止'));
                      return value.operationId;
                    }
                    if (mode === 'tx-error') {
                      fireError(new Error('UnknownError: 事务写入错误'));
                      return value.operationId;
                    }
                    store.set(String(value.operationId), value);
                    fireComplete();
                    return value.operationId;
                  }),
                getAll: () =>
                  makeRequest(() => {
                    const values = Array.from(store.values());
                    fireComplete();
                    return values;
                  }),
                delete: (key: string) =>
                  makeRequest(() => {
                    store.delete(key);
                    fireComplete();
                    return undefined;
                  })
              };
            };
            return tx;
          }
        };
        request.result = db;
        if (typeof request.onupgradeneeded === 'function') {
          (request.onupgradeneeded as (event: unknown) => void)({ target: request });
        }
        if (typeof request.onsuccess === 'function') {
          (request.onsuccess as (event: unknown) => void)({ target: request });
        }
      });
      return request;
    }
  };

  return {
    factory,
    stores,
    setMode(next: 'ok' | 'put-error' | 'tx-abort' | 'tx-error') {
      mode = next;
    },
    size() {
      return stores.get('sealed_segments')?.size ?? 0;
    }
  };
}

class FakeWebSocket {
  static lastUrl = '';
  static failAll = false;
  static savedCardId = 'audio-ws-1';
  readyState = 0;
  bufferedAmount = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;

  constructor(url: string) {
    FakeWebSocket.lastUrl = url;
    queueMicrotask(() => {
      if (FakeWebSocket.failAll) {
        if (this.onerror) this.onerror();
        return;
      }
      if (this.onmessage) {
        this.onmessage({ data: JSON.stringify({ type: 'ready' }) });
      }
    });
  }

  send(data: unknown) {
    if (typeof data !== 'string') return;
    let parsed: JsonRecord;
    try {
      parsed = JSON.parse(data) as JsonRecord;
    } catch {
      return;
    }
    if (parsed.type === 'start') {
      queueMicrotask(() => {
        if (this.onmessage) this.onmessage({ data: JSON.stringify({ type: 'started' }) });
      });
    } else if (parsed.type === 'end') {
      queueMicrotask(() => {
        if (FakeWebSocket.failAll) {
          if (this.onerror) this.onerror();
          return;
        }
        if (this.onmessage) {
          this.onmessage({
            data: JSON.stringify({
              type: 'saved',
              cardId: FakeWebSocket.savedCardId,
              anchor: '0:08'
            })
          });
        }
      });
    }
  }

  close() {
    this.readyState = 3;
  }
}

function createFakeOffscreenMediaEnv() {
  const recorders: Array<{
    state: string;
    mimeType: string;
    ondataavailable: ((event: { data: Blob }) => void) | null;
    onstop: (() => void) | null;
    onerror: ((event: { error: Error }) => void) | null;
    start: () => void;
    stop: () => void;
  }> = [];

  class FakeMediaRecorder {
    static isTypeSupported = () => true;
    state = 'inactive';
    mimeType = 'audio/webm;codecs=opus';
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    onerror: ((event: { error: Error }) => void) | null = null;
    constructor() {
      recorders.push(this);
    }
    start() {
      this.state = 'recording';
    }
    stop() {
      if (this.state === 'inactive') return;
      this.state = 'inactive';
      queueMicrotask(() => {
        if (this.onstop) this.onstop();
      });
    }
  }

  class FakeAudioContext {
    state = 'running';
    sampleRate = 48000;
    destination = {};
    createMediaStreamSource() {
      return { connect: () => undefined, disconnect: () => undefined };
    }
    async resume() {
      this.state = 'running';
    }
    async close() {
      this.state = 'closed';
    }
  }

  const track = {
    kind: 'audio',
    readyState: 'live',
    muted: false,
    enabled: true,
    stop: () => {
      track.readyState = 'ended';
    },
    getSettings: () => ({}),
    addEventListener: () => undefined
  };

  return {
    recorders,
    MediaRecorder: FakeMediaRecorder,
    AudioContext: FakeAudioContext,
    navigator: {
      mediaDevices: {
        getUserMedia: async () => ({
          getAudioTracks: () => [track],
          getTracks: () => [track]
        })
      }
    },
    emitChunk(index: number, bytes: Uint8Array) {
      const rec = recorders[index];
      if (!rec || !rec.ondataavailable) throw new Error(`no recorder[${index}]`);
      rec.ondataavailable({ data: new Blob([bytes as BlobPart], { type: 'audio/webm' }) });
    }
  };
}

let tmpRoot = '';
let sample10sWav = '';
let sample10sWebm = '';

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-fix-r1-'));
  sample10sWav = path.join(tmpRoot, 'sine-10s.wav');
  sample10sWebm = path.join(tmpRoot, 'sine-10s.webm');
  runFfmpeg([
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=16000:duration=10',
    '-ac',
    '1',
    '-ar',
    '16000',
    '-c:a',
    'pcm_s16le',
    sample10sWav
  ]);
  runFfmpeg([
    '-i',
    sample10sWav,
    '-c:a',
    'libopus',
    '-b:a',
    '24k',
    sample10sWebm
  ]);
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

afterEach(() => {
  resetSealedAudioDbCache();
  FakeWebSocket.failAll = false;
  FakeWebSocket.savedCardId = 'audio-ws-1';
  vi.unstubAllGlobals();
  vi.resetModules();
});

function makeDistillFixture(
  name: string,
  options: {
    ffmpegBin?: string;
    stripChunkStore?: boolean;
    autoFinalizeOnLessonSwitch?: boolean;
  } = {}
) {
  const root = path.join(tmpRoot, `${name}-${Math.random().toString(16).slice(2, 8)}`);
  fs.mkdirSync(root, { recursive: true });
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const realTasks = new TaskStore(store.dbPath);
  realTasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const events = new EventBus();
  const routes = new PluginRouteRegistry();
  let activeTranscriber: TranscriberLike = {
    name: 'whisper-cli',
    detail: 'whisper-cli · test',
    transcribe: async () => ({
      ok: true,
      segments: [{ time: 8, text: '窗口第 8 秒内容' }],
      engine: 'whisper-cli',
      detail: 'whisper-cli · test'
    })
  };
  const tasksFacade = options.stripChunkStore
    ? ({
        init: () => realTasks.init(),
        close: () => realTasks.close(),
        createTask: (input: Parameters<TaskStore['createTask']>[0]) => realTasks.createTask(input),
        updateTask: (input: Parameters<TaskStore['updateTask']>[0]) => realTasks.updateTask(input),
        getTask: (id: string) => realTasks.getTask(id),
        listTasks: (filter?: Parameters<TaskStore['listTasks']>[0]) => realTasks.listTasks(filter),
        deleteTask: (id: string) => realTasks.deleteTask(id)
      } as unknown as TaskStore)
    : realTasks;
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot: path.join(root, 'vault'),
    store,
    tasks: tasksFacade,
    annotations,
    get transcriber() {
      return activeTranscriber;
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
  const service = new VideoDistillServiceImpl({
    getDefaultAsrProvider: () => 'local-whisper',
    ...(options.ffmpegBin ? { ffmpegBin: options.ffmpegBin } : {}),
    ...(options.autoFinalizeOnLessonSwitch !== undefined
      ? { getAutoFinalizeOnLessonSwitch: () => options.autoFinalizeOnLessonSwitch! }
      : {})
  });
  service.setContext(ctx);
  return {
    root,
    store,
    tasks: realTasks,
    annotations,
    service,
    setTranscriber(next: TranscriberLike) {
      activeTranscriber = next;
    },
    async close() {
      await service.dispose().catch(() => undefined);
      realTasks.close();
      annotations.close();
      store.close();
    }
  };
}

function pcmWavSeconds(wavPath: string): number {
  const buf = fs.readFileSync(wavPath);
  if (buf.length <= 44) return 0;
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'data') return size / 32_000;
    offset += 8 + size + (size % 2);
  }
  return (buf.length - 44) / 32_000;
}

function makeTinyWavBuffer(seconds = 1): Buffer {
  const sampleRate = 16_000;
  const samples = Math.max(1, Math.round(seconds * sampleRate));
  const dataBytes = samples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

describe('Fix R1 #1 P0 — IndexedDB write/abort honesty and memory-only audio retention', () => {
  it('audioStore waits for tx.oncomplete and returns false on put error, tx abort, or tx error', async () => {
    const idb = makeFakeIndexedDb({ mode: 'put-error' });
    const record = {
      operationId: 'op-idb-1:seg-0',
      sessionId: 'auto-1-a',
      segmentIndex: 0,
      receiverOrigin: 'http://127.0.0.1:47821',
      meta: { sessionId: 'auto-1-a' },
      blob: new Blob(['bytes'], { type: 'audio/webm' }),
      bytes: 5
    };
    expect(await persistSealedSegment(record, idb.factory)).toBe(false);
    expect(await listSealedSegments(idb.factory)).toEqual([]);

    idb.setMode('tx-abort');
    expect(await persistSealedSegment(record, idb.factory)).toBe(false);
    expect(await listSealedSegments(idb.factory)).toEqual([]);

    idb.setMode('tx-error');
    expect(await persistSealedSegment(record, idb.factory)).toBe(false);
    expect(await listSealedSegments(idb.factory)).toEqual([]);

    idb.setMode('ok');
    expect(await persistSealedSegment(record, idb.factory)).toBe(true);
    expect(await listSealedSegments(idb.factory)).toHaveLength(1);
  });

  it('offscreen retains blob, reports memoryOnlyPendingCount without inflating durableAudioCount, blocks accumulation, and delivers on manual retry (put error)', async () => {
    const idb = makeFakeIndexedDb({ mode: 'put-error' });
    const media = createFakeOffscreenMediaEnv();
    FakeWebSocket.failAll = true;
    let offscreenListener:
      | ((msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => unknown)
      | null = null;
    const bgMessages: JsonRecord[] = [];

    const chromeMock = {
      runtime: {
        onMessage: {
          addListener: (fn: NonNullable<typeof offscreenListener>) => {
            offscreenListener = fn;
          }
        },
        sendMessage: async (msg: JsonRecord) => {
          if (msg.type === 'SD_BG_GET_UPLOAD_CONFIG') {
            return {
              ok: true,
              config: { receiverUrl: 'http://127.0.0.1:47821', token: 'tok-local' }
            };
          }
          bgMessages.push(msg);
          return { ok: true, ackedOperationIds: [] };
        }
      }
    };

    const sendOffscreen = (payload: JsonRecord): Promise<JsonRecord> =>
      new Promise((resolve) => {
        offscreenListener!({ ...payload, target: 'offscreen' }, {}, (res) =>
          resolve(asRecord(res))
        );
      });

    vi.stubGlobal('chrome', chromeMock);
    vi.stubGlobal('indexedDB', idb.factory);
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        if (FakeWebSocket.failAll) throw new Error('ECONNREFUSED');
        return jsonResponse({ ok: true, cardId: 'audio-retry-put', anchor: '0:05' });
      })
    );
    vi.stubGlobal('MediaRecorder', media.MediaRecorder);
    vi.stubGlobal('AudioContext', media.AudioContext);
    vi.stubGlobal('navigator', media.navigator);

    await import('../../extension/offscreen.js');
    await Promise.resolve();

    const started = await sendOffscreen({
      type: 'SD_OFFSCREEN_START',
      streamId: 'stream-1',
      tabId: 1,
      ownerId: 'owner-1',
      operationId: 'op-mem-put',
      segmentOperationIdPrefix: 'op-mem-put',
      meta: { sessionId: 'auto-1-mem', localSessionId: 1, kind: 'web_distill', track: 'distill' },
      config: { receiverUrl: 'http://127.0.0.1:47821', token: 'tok-local' }
    });
    expect(started.ok).toBe(true);
    media.emitChunk(0, new Uint8Array([1, 2, 3, 4, 5]));

    const stopped = await sendOffscreen({
      type: 'SD_OFFSCREEN_STOP',
      ownerId: 'owner-1',
      finalMetaPatch: { captions: [], captionIntervals: [] }
    });
    expect(stopped.ok).toBe(false);
    expect(stopped.pendingUploads).toBe(1);
    expect(stopped.durableAudioCount).toBe(0);
    expect(stopped.memoryOnlyPendingCount).toBe(1);
    expect(stopped.storageBlocked).toBe(true);
    expect(idb.size()).toBe(0);
    expect(offscreenIdleDecision(stopped)).toBe('keep');

    expect(
      pendingAudioSummaryText(Number(stopped.pendingUploads), stopped)
    ).toContain('离线存储已满/写入失败');
    expect(pendingAudioDetailText(stopped)).toContain('请勿关闭浏览器并点击重试');

    const blockedStart = await sendOffscreen({
      type: 'SD_OFFSCREEN_START',
      streamId: 'stream-2',
      tabId: 1,
      ownerId: 'owner-2',
      operationId: 'op-blocked',
      meta: { sessionId: 'auto-2-blocked' },
      config: { receiverUrl: 'http://127.0.0.1:47821', token: 'tok-local' }
    });
    expect(blockedStart.ok).toBe(false);
    expect(blockedStart.code).toBe('storage_full');

    // Receiver recovers — manual retry delivers retained blob cleanly.
    FakeWebSocket.failAll = false;
    FakeWebSocket.savedCardId = 'audio-retry-put';
    const retried = await sendOffscreen({ type: 'SD_OFFSCREEN_RETRY_PENDING' });
    expect(retried.ok).toBe(true);
    expect(retried.retried).toBe(1);
    expect(retried.succeeded).toBe(1);
    expect(retried.pendingUploads).toBe(0);
    expect(retried.durableAudioCount).toBe(0);
    expect(retried.memoryOnlyPendingCount).toBe(0);
    expect(retried.storageBlocked).toBe(false);
    expect(asRecord((retried.uploaded as unknown[])[0])).toMatchObject({
      ok: true,
      cardId: 'audio-retry-put',
      sessionId: 'auto-1-mem',
      operationId: 'op-mem-put:seg-0'
    });
  });

  it('offscreen handles put success followed by tx.onabort as unpersisted memory-only and allows manual retry', async () => {
    const idb = makeFakeIndexedDb({ mode: 'tx-abort' });
    const media = createFakeOffscreenMediaEnv();
    FakeWebSocket.failAll = true;
    let offscreenListener:
      | ((msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => unknown)
      | null = null;

    vi.stubGlobal('chrome', {
      runtime: {
        onMessage: {
          addListener: (fn: NonNullable<typeof offscreenListener>) => {
            offscreenListener = fn;
          }
        },
        sendMessage: async (msg: JsonRecord) => {
          if (msg.type === 'SD_BG_GET_UPLOAD_CONFIG') {
            return {
              ok: true,
              config: { receiverUrl: 'http://127.0.0.1:47821', token: 'tok-local' }
            };
          }
          return { ok: true, ackedOperationIds: [] };
        }
      }
    });
    vi.stubGlobal('indexedDB', idb.factory);
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        if (FakeWebSocket.failAll) throw new Error('ECONNREFUSED');
        return jsonResponse({ ok: true, cardId: 'audio-abort-1', anchor: '0:06' });
      })
    );
    vi.stubGlobal('MediaRecorder', media.MediaRecorder);
    vi.stubGlobal('AudioContext', media.AudioContext);
    vi.stubGlobal('navigator', media.navigator);

    const sendOffscreen = (payload: JsonRecord): Promise<JsonRecord> =>
      new Promise((resolve) => {
        offscreenListener!({ ...payload, target: 'offscreen' }, {}, (res) =>
          resolve(asRecord(res))
        );
      });

    await import('../../extension/offscreen.js');
    await Promise.resolve();

    await sendOffscreen({
      type: 'SD_OFFSCREEN_START',
      streamId: 'stream-abort',
      tabId: 2,
      ownerId: 'owner-abort',
      operationId: 'op-mem-abort',
      segmentOperationIdPrefix: 'op-mem-abort',
      meta: { sessionId: 'auto-1-abort', localSessionId: 1, kind: 'web_distill', track: 'distill' },
      config: { receiverUrl: 'http://127.0.0.1:47821', token: 'tok-local' }
    });
    media.emitChunk(0, new Uint8Array([9, 8, 7, 6]));

    const stopped = await sendOffscreen({
      type: 'SD_OFFSCREEN_STOP',
      ownerId: 'owner-abort',
      finalMetaPatch: { captions: [], captionIntervals: [] }
    });
    expect(stopped.pendingUploads).toBe(1);
    expect(stopped.durableAudioCount).toBe(0);
    expect(stopped.memoryOnlyPendingCount).toBe(1);
    expect(stopped.storageBlocked).toBe(true);
    expect(idb.size()).toBe(0);

    // Triggering a manual retry while receiver is back online delivers the blob.
    FakeWebSocket.failAll = false;
    FakeWebSocket.savedCardId = 'audio-abort-1';
    const retried = await sendOffscreen({ type: 'SD_OFFSCREEN_RETRY_PENDING' });
    expect(retried.succeeded).toBe(1);
    expect(retried.memoryOnlyPendingCount).toBe(0);
    expect(retried.durableAudioCount).toBe(0);
    expect(asRecord((retried.uploaded as unknown[])[0]).cardId).toBe('audio-abort-1');
  });

  it('offscreen seals the active recording instead of starting a new offline slice when roll persistence aborts', async () => {
    const idb = makeFakeIndexedDb({ mode: 'tx-abort' });
    const media = createFakeOffscreenMediaEnv();
    FakeWebSocket.failAll = true;
    let offscreenListener:
      | ((msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => unknown)
      | null = null;
    const bgMessages: JsonRecord[] = [];

    vi.stubGlobal('chrome', {
      runtime: {
        onMessage: {
          addListener: (fn: NonNullable<typeof offscreenListener>) => {
            offscreenListener = fn;
          }
        },
        sendMessage: async (msg: JsonRecord) => {
          if (msg.type === 'SD_BG_GET_UPLOAD_CONFIG') {
            return {
              ok: true,
              config: { receiverUrl: 'http://127.0.0.1:47821', token: 'tok-local' }
            };
          }
          bgMessages.push(msg);
          return { ok: true, ackedOperationIds: [] };
        }
      }
    });
    vi.stubGlobal('indexedDB', idb.factory);
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      })
    );
    vi.stubGlobal('MediaRecorder', media.MediaRecorder);
    vi.stubGlobal('AudioContext', media.AudioContext);
    vi.stubGlobal('navigator', media.navigator);

    const sendOffscreen = (payload: JsonRecord): Promise<JsonRecord> =>
      new Promise((resolve) => {
        offscreenListener!({ ...payload, target: 'offscreen' }, {}, (res) =>
          resolve(asRecord(res))
        );
      });

    await import('../../extension/offscreen.js');
    await Promise.resolve();

    await sendOffscreen({
      type: 'SD_OFFSCREEN_START',
      streamId: 'stream-roll',
      tabId: 3,
      ownerId: 'owner-roll',
      operationId: 'op-roll',
      segmentOperationIdPrefix: 'op-roll',
      meta: { sessionId: 'auto-1-roll', localSessionId: 1, kind: 'web_distill', track: 'distill' },
      config: { receiverUrl: 'http://127.0.0.1:47821', token: 'tok-local' }
    });
    // Emit a chunk >= 16 MiB to trigger rotateSegment automatically.
    media.emitChunk(0, new Uint8Array(16 * 1024 * 1024));

    await waitUntil(
      () =>
        bgMessages.some(
          (m) => m.type === 'SD_BG_PENDING_AUDIO_UPDATE' && Number(m.memoryOnlyPendingCount) > 0
        ),
      300,
      10
    );
    const state = await sendOffscreen({ type: 'SD_OFFSCREEN_STATE' });
    expect(state.active).toBeNull();
    expect(state.memoryOnlyPendingCount).toBe(1);
    expect(state.durableAudioCount).toBe(0);
    expect(state.storageBlocked).toBe(true);
    expect(idb.size()).toBe(0);
  });
});

describe('Fix R1 #2 P1 — restart auto-retry merges audio cardId back into original lesson session', () => {
  it('auto-retried durable segment after Chrome restart merges screenshot + audio cardId into one task without duplicates', async () => {
    const sealedAudioRecord = {
      operationId: 'op-r1:seg-0',
      sessionId: 'auto-1-restart99',
      segmentIndex: 0,
      segmentTotal: 1,
      receiverOrigin: 'http://127.0.0.1:47821',
      mimeType: 'audio/webm;codecs=opus',
      meta: {
        sessionId: 'auto-1-restart99',
        localSessionId: 1,
        kind: 'web_distill',
        track: 'distill',
        label: 'distill-audio-restart'
      },
      blob: new Blob(['sealed-audio-bytes'], { type: 'audio/webm' }),
      bytes: 18,
      attempts: 1
    };
    const idb = makeFakeIndexedDb({ mode: 'ok', seed: [sealedAudioRecord] });
    const store: JsonRecord = {
      sd_settings: {
        receiverUrl: 'http://127.0.0.1:47821',
        token: 'tok-restart',
        syncAudioWithDistill: true,
        smartFrameDedup: true,
        autoPromoteOnStop: true,
        dedupSensitivity: 'medium',
        autoIntervalSeconds: 3
      },
      sd_auto_capture: {
        active: false,
        sessionId: 2,
        captureSessionId: 'auto-2-later',
        url: 'https://www.bilibili.com/video/BV1later',
        lessonUrl: 'https://www.bilibili.com/video/BV1later',
        title: 'P2 后续课程',
        capturedFrames: 0,
        cardIds: [],
        audioCardIds: [],
        audioCardId: null,
        audioPending: false,
        withAudio: true,
        autoPromote: true,
        completedSessions: [
          {
            sessionId: 1,
            captureSessionId: 'auto-1-restart99',
            url: LESSON_URL,
            lessonUrl: LESSON_URL,
            title: 'P1 极限与连续',
            course: COURSE,
            lessonTitle: 'P1 极限与连续',
            capturedFrames: 1,
            cardIds: ['frame-shot-1'],
            audioCardIds: [],
            audioCardId: null,
            audioPending: true,
            withAudio: true,
            startedAt: '2026-12-30T09:00:00.000Z',
            stoppedAt: '2026-12-30T09:10:00.000Z'
          }
        ],
        sealedSessions: [
          {
            sessionId: 1,
            captureSessionId: 'auto-1-restart99',
            url: LESSON_URL,
            lessonUrl: LESSON_URL,
            title: 'P1 极限与连续',
            course: COURSE,
            lessonTitle: 'P1 极限与连续',
            capturedFrames: 1,
            cardIds: ['frame-shot-1'],
            audioCardIds: [],
            audioCardId: null,
            audioPending: true,
            withAudio: true,
            archiveStatus: 'pending',
            startedAt: '2026-12-30T09:00:00.000Z',
            stoppedAt: '2026-12-30T09:10:00.000Z'
          }
        ]
      }
    };

    const listeners: Array<
      (msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => unknown
    > = [];
    const promoteBodies: JsonRecord[] = [];
    FakeWebSocket.failAll = false;
    FakeWebSocket.savedCardId = 'audio-restart-1';

    const dispatch = (message: JsonRecord, sender: unknown = {}): Promise<JsonRecord> =>
      new Promise((resolve) => {
        const targetIsOffscreen = message.target === 'offscreen';
        const listener = targetIsOffscreen ? listeners[1] : listeners[0];
        if (!listener) {
          resolve({ ok: false, error: 'listener not ready' });
          return;
        }
        listener(message, sender, (response: unknown) => resolve(asRecord(response)));
      });

    const chromeMock = {
      runtime: {
        id: 'test-ext-id',
        onMessage: {
          addListener: (fn: (typeof listeners)[number]) => {
            listeners.push(fn);
          }
        },
        onInstalled: { addListener: () => undefined },
        onStartup: { addListener: () => undefined },
        getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
        sendMessage: async (message: JsonRecord) =>
          dispatch(message, {
            url:
              message.target === 'offscreen'
                ? 'chrome-extension://test-ext-id/background.js'
                : 'chrome-extension://test-ext-id/offscreen.html'
          })
      },
      tabs: {
        get: async () => ({ id: 1, url: LESSON_URL, title: 'P1 极限与连续' }),
        query: async () => [{ id: 1, url: LESSON_URL, title: 'P1 极限与连续' }],
        sendMessage: async () => ({ ok: true }),
        onUpdated: { addListener: () => undefined },
        onRemoved: { addListener: () => undefined }
      },
      windows: { get: async () => ({ focused: true }) },
      scripting: { executeScript: async () => [{ result: null }] },
      action: {
        setBadgeText: async () => undefined,
        setBadgeBackgroundColor: async () => undefined,
        setTitle: async () => undefined
      },
      commands: { onCommand: { addListener: () => undefined } },
      offscreen: {
        createDocument: async () => undefined,
        closeDocument: async () => undefined
      },
      storage: {
        local: {
          get: async (key: string) => ({ [key]: store[key] }),
          set: async (patch: JsonRecord) => {
            Object.assign(store, patch);
          }
        }
      }
    };

    vi.stubGlobal('chrome', chromeMock);
    vi.stubGlobal('indexedDB', idb.factory);
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: { body?: string }) => {
        const url = String(input);
        if (url.endsWith('/api/tasks/promote')) {
          const body =
            init && typeof init.body === 'string' ? (JSON.parse(init.body) as JsonRecord) : {};
          promoteBodies.push(body);
          return jsonResponse({ ok: true, task: { id: 'task-restart-1', title: body.title } });
        }
        return jsonResponse({ ok: true, cardId: 'audio-restart-1', anchor: '0:08' });
      })
    );

    // Load background first, then offscreen (triggers restoreSealedAudioSegments -> auto retry).
    await import('../../extension/background.js');
    await Promise.resolve();
    await import('../../extension/offscreen.js');

    await waitUntil(() => promoteBodies.length >= 1, 300, 15);
    expect(promoteBodies).toHaveLength(1);
    const body = promoteBodies[0]!;
    expect(body.sessionId).toBe('auto-1-restart99');
    expect(body.cardIds).toEqual(['frame-shot-1', 'audio-restart-1']);
    expect(body.audioCardIds).toEqual(['audio-restart-1']);
    expect(body.audioCardId).toBe('audio-restart-1');
    expect(idb.size()).toBe(0);

    // Replaying the same uploaded settlement must never duplicate the cardId or re-promote.
    const dup = await dispatch({
      type: 'SD_BG_PENDING_AUDIO_UPDATE',
      pendingUploads: 0,
      remainingBySessionId: {},
      uploaded: [
        {
          ok: true,
          cardId: 'audio-restart-1',
          sessionId: 'auto-1-restart99',
          operationId: 'op-r1:seg-0',
          segmentIndex: 0
        }
      ]
    });
    expect(dup.ok).toBe(true);
    expect(promoteBodies).toHaveLength(1);
  });

  it('matches sealedSessions by exact full sessionId and holds audioPending until settlement ACKs', async () => {
    const store: JsonRecord = {
      sd_settings: {
        receiverUrl: 'http://127.0.0.1:47821',
        token: 'tok-seal',
        autoPromoteOnStop: false
      },
      sd_auto_capture: {
        active: true,
        sessionId: 1,
        captureSessionId: 'auto-1-newsession',
        url: 'https://www.bilibili.com/video/BV1new',
        lessonUrl: 'https://www.bilibili.com/video/BV1new',
        title: '新会话',
        capturedFrames: 0,
        cardIds: [],
        audioCardIds: [],
        audioCardId: null,
        audioPending: false,
        autoPromote: false,
        completedSessions: [],
        sealedSessions: [
          {
            sessionId: 1,
            captureSessionId: 'auto-1-oldsession',
            url: LESSON_URL,
            lessonUrl: LESSON_URL,
            title: '旧会话',
            capturedFrames: 1,
            cardIds: ['frame-old-1'],
            audioCardIds: [],
            audioCardId: null,
            audioPending: true,
            archiveStatus: 'pending',
            stoppedAt: '2026-12-30T08:00:00.000Z'
          }
        ]
      }
    };
    const listeners: Array<
      (msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => unknown
    > = [];
    vi.stubGlobal('chrome', {
      runtime: {
        onMessage: {
          addListener: (fn: (typeof listeners)[number]) => listeners.push(fn)
        },
        onInstalled: { addListener: () => undefined },
        onStartup: { addListener: () => undefined },
        getContexts: async () => [],
        sendMessage: async () => undefined
      },
      tabs: {
        onUpdated: { addListener: () => undefined },
        onRemoved: { addListener: () => undefined }
      },
      action: {
        setBadgeText: async () => undefined,
        setBadgeBackgroundColor: async () => undefined,
        setTitle: async () => undefined
      },
      commands: { onCommand: { addListener: () => undefined } },
      storage: {
        local: {
          get: async (key: string) => ({ [key]: store[key] }),
          set: async (patch: JsonRecord) => Object.assign(store, patch)
        }
      }
    });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ok: true })));

    await import('../../extension/background.js');
    await Promise.resolve();
    const sendBg = (msg: JsonRecord): Promise<JsonRecord> =>
      new Promise((resolve) =>
        listeners[0]!(msg, {}, (res) => resolve(asRecord(res)))
      );

    // Premature zero pending count while settlement is unacked must NOT clear audioPending.
    await sendBg({
      type: 'SD_BG_PENDING_AUDIO_UPDATE',
      pendingUploads: 0,
      remainingBySessionId: {},
      pendingSettlementCount: 1,
      unackedSettlementsBySessionId: { 'auto-1-oldsession': 1 },
      unackedOperationIds: ['op-old:seg-0'],
      uploaded: []
    });
    let auto = asRecord(store.sd_auto_capture);
    expect(asRecord((auto.sealedSessions as unknown[])[0]).audioPending).toBe(true);

    // Now the exact full sessionId receipt arrives — merges into old session ONLY.
    const merged = await sendBg({
      type: 'SD_BG_PENDING_AUDIO_UPDATE',
      pendingUploads: 0,
      remainingBySessionId: {},
      pendingSettlementCount: 1,
      unackedSettlementsBySessionId: { 'auto-1-oldsession': 1 },
      unackedOperationIds: ['op-old:seg-0'],
      uploaded: [
        {
          ok: true,
          cardId: 'audio-old-1',
          sessionId: 'auto-1-oldsession',
          operationId: 'op-old:seg-0',
          segmentIndex: 0
        }
      ]
    });
    expect(merged.ackedOperationIds).toEqual(['op-old:seg-0']);
    auto = asRecord(store.sd_auto_capture);
    expect(auto.audioCardIds).toEqual([]);
    expect(auto.cardIds).toEqual([]);
    const sealedOld = asRecord((auto.sealedSessions as unknown[])[0]);
    expect(sealedOld.audioPending).toBe(false);
    expect(sealedOld.audioCardIds).toEqual(['audio-old-1']);
    expect(sealedOld.cardIds).toEqual(['frame-old-1', 'audio-old-1']);
    expect((auto.completedSessions as unknown[]).length).toBe(1);
  });
});

describe('Fix R1 #8 P1 & #9 P2 — constant 3x single rateSegments atempo 1x restore and legacy card remap', () => {
  it('#8 normalizes single continuous constant 3x rateSegments to ~30s audio and scales time once', async () => {
    const f = makeDistillFixture('constant-3x');
    try {
      const webmRel = f.store.writeAudio(DAY, 'c3x_card', fs.readFileSync(sample10sWebm), 'webm');
      fs.writeFileSync(
        `${f.store.resolveAsset(webmRel)}.meta.json`,
        JSON.stringify({
          version: 1,
          taskId: '',
          cardId: 'c3x_card',
          sessionId: 'sess-c3x',
          captureKind: 'web_distill',
          playbackRate: 1, // stale top-level rate; single segment rate 3x must win
          rawDurationSeconds: 10,
          videoStartSeconds: 0,
          videoEndSeconds: 30,
          normalized: false,
          rateSegments: [
            {
              wallStartMs: 1000,
              wallEndMs: 11000,
              videoStart: 5,
              videoEnd: 35,
              playbackRate: 3,
              paused: false
            }
          ]
        }),
        'utf8'
      );
      f.store.saveCard({
        id: 'c3x_card',
        day: DAY,
        created: '2026-12-30T10:00:00.000+08:00',
        source: 'extension',
        track: 'distill',
        course: COURSE,
        courseUrl: LESSON_URL,
        title: '恒速 3x',
        width: 64,
        height: 36,
        png: TINY_PNG,
        audio: webmRel,
        audioOnly: true,
        hasImage: false,
        anchorSeconds: 5,
        audioWindowStart: 0,
        audioDurationSeconds: 10,
        transcript: [],
        transcriptStatus: 'pending'
      });
      const promoted = f.service.promoteManualSession({
        source: 'extension',
        kind: 'web_distill',
        sessionId: 'sess-c3x',
        cardIds: ['c3x_card'],
        audioCardIds: ['c3x_card'],
        day: DAY,
        course: COURSE,
        courseUrl: LESSON_URL
      });
      expect(promoted.ok).toBe(true);

      let seenDuration = 0;
      f.setTranscriber({
        name: 'whisper-cli',
        detail: 'whisper-cli · 1x check',
        transcribe: async (wavPath) => {
          seenDuration = pcmWavSeconds(wavPath);
          return {
            ok: true,
            segments: [{ time: 8, text: '恒速三倍还原测试' }],
            engine: 'whisper-cli',
            detail: 'whisper-cli · 1x check'
          };
        }
      });

      const res = await f.service.runOfflineAsr(promoted.task!.id);
      expect(res.ok, res.error).toBe(true);
      expect(seenDuration).toBeGreaterThan(28.5);
      expect(seenDuration).toBeLessThan(31.5);
      const card = f.store.readCard(DAY, 'c3x_card')!;
      expect(card.transcript[0]?.time).toBe(8);
      expect(f.store.readCardWithMeta('c3x_card')!.audioWindowStart).toBe(5);
    } finally {
      await f.close();
    }
  });

  it('#8 keeps multi-segment variable-rate and paused rateSegments on the segment-mapping path', async () => {
    const f = makeDistillFixture('var-rate-keep');
    try {
      const webmRel = f.store.writeAudio(DAY, 'var_card', fs.readFileSync(sample10sWebm), 'webm');
      fs.writeFileSync(
        `${f.store.resolveAsset(webmRel)}.meta.json`,
        JSON.stringify({
          version: 1,
          taskId: '',
          cardId: 'var_card',
          sessionId: 'sess-var-keep',
          captureKind: 'web_distill',
          playbackRate: 2.5,
          rawDurationSeconds: 10,
          videoStartSeconds: 0,
          videoEndSeconds: 25,
          normalized: false,
          rateSegments: [
            { wallStartMs: 0, wallEndMs: 5000, videoStart: 0, videoEnd: 10, playbackRate: 2 },
            { wallStartMs: 5000, wallEndMs: 10000, videoStart: 10, videoEnd: 25, playbackRate: 3 }
          ]
        }),
        'utf8'
      );
      f.store.saveCard({
        id: 'var_card',
        day: DAY,
        created: '2026-12-30T10:00:00.000+08:00',
        source: 'extension',
        track: 'distill',
        course: COURSE,
        courseUrl: LESSON_URL,
        title: '多段变速',
        width: 64,
        height: 36,
        png: TINY_PNG,
        audio: webmRel,
        audioOnly: true,
        hasImage: false,
        anchorSeconds: 0,
        audioWindowStart: 0,
        audioDurationSeconds: 10,
        transcript: [],
        transcriptStatus: 'pending'
      });
      const promoted = f.service.promoteManualSession({
        source: 'extension',
        kind: 'web_distill',
        sessionId: 'sess-var-keep',
        cardIds: ['var_card'],
        audioCardIds: ['var_card'],
        day: DAY,
        course: COURSE,
        courseUrl: LESSON_URL
      });
      let seenDuration = 0;
      f.setTranscriber({
        name: 'whisper-cli',
        detail: 'whisper-cli · var',
        transcribe: async (wavPath) => {
          seenDuration = pcmWavSeconds(wavPath);
          return {
            ok: true,
            segments: [{ time: 7, text: '变速第二段' }],
            engine: 'whisper-cli',
            detail: 'whisper-cli · var'
          };
        }
      });
      const res = await f.service.runOfflineAsr(promoted.task!.id);
      expect(res.ok, res.error).toBe(true);
      expect(seenDuration).toBeGreaterThan(9);
      expect(seenDuration).toBeLessThan(11.5);
      // 5s@2x (10s) + 2s@3x (6s) = 16s
      expect(f.store.readCard(DAY, 'var_card')!.transcript[0]?.time).toBe(16);
    } finally {
      await f.close();
    }
  });

  it('#8 keeps a partial single-segment rateSegments (not covering full recording) off the atempo branch', async () => {
    const f = makeDistillFixture('partial-single-seg');
    try {
      const webmRel = f.store.writeAudio(DAY, 'part_card', fs.readFileSync(sample10sWebm), 'webm');
      fs.writeFileSync(
        `${f.store.resolveAsset(webmRel)}.meta.json`,
        JSON.stringify({
          version: 1,
          taskId: '',
          cardId: 'part_card',
          sessionId: 'sess-part',
          captureKind: 'web_distill',
          playbackRate: 3,
          rawDurationSeconds: 10,
          videoStartSeconds: 0,
          videoEndSeconds: 15,
          normalized: false,
          rateSegments: [
            { wallStartMs: 0, wallEndMs: 5000, videoStart: 0, videoEnd: 15, playbackRate: 3 }
          ]
        }),
        'utf8'
      );
      f.store.saveCard({
        id: 'part_card',
        day: DAY,
        created: '2026-12-30T10:00:00.000+08:00',
        source: 'extension',
        track: 'distill',
        course: COURSE,
        courseUrl: LESSON_URL,
        title: '未覆全段',
        width: 64,
        height: 36,
        png: TINY_PNG,
        audio: webmRel,
        audioOnly: true,
        hasImage: false,
        anchorSeconds: 0,
        audioWindowStart: 0,
        audioDurationSeconds: 10,
        transcript: [],
        transcriptStatus: 'pending'
      });
      const promoted = f.service.promoteManualSession({
        source: 'extension',
        kind: 'web_distill',
        sessionId: 'sess-part',
        cardIds: ['part_card'],
        audioCardIds: ['part_card'],
        day: DAY,
        course: COURSE,
        courseUrl: LESSON_URL
      });
      let seenDuration = 0;
      f.setTranscriber({
        name: 'whisper-cli',
        detail: 'whisper-cli · partial',
        transcribe: async (wavPath) => {
          seenDuration = pcmWavSeconds(wavPath);
          return {
            ok: true,
            segments: [{ time: 2, text: '未覆全段测试' }],
            engine: 'whisper-cli',
            detail: 'whisper-cli · partial'
          };
        }
      });
      const res = await f.service.runOfflineAsr(promoted.task!.id);
      expect(res.ok, res.error).toBe(true);
      expect(seenDuration).toBeGreaterThan(9);
      expect(seenDuration).toBeLessThan(11.5);
      expect(f.store.readCard(DAY, 'part_card')!.transcript[0]?.time).toBe(6);
    } finally {
      await f.close();
    }
  });

  it('#9 legacy card fallback maps window 8s -> 8s when 1x restore succeeds and 8s -> 24s when it fails', async () => {
    const fOk = makeDistillFixture('legacy-ok', { stripChunkStore: true });
    const fFail = makeDistillFixture('legacy-fail', {
      stripChunkStore: true,
      ffmpegBin: '/nonexistent/ffmpeg-missing'
    });
    try {
      for (const [fx, cardId, expectedTime] of [
        [fOk, 'leg_ok', 8],
        [fFail, 'leg_fail', 24]
      ] as const) {
        const wavRel = fx.store.writeAudio(DAY, cardId, fs.readFileSync(sample10sWav), 'wav');
        fs.writeFileSync(
          `${fx.store.resolveAsset(wavRel)}.meta.json`,
          JSON.stringify({
            version: 1,
            taskId: '',
            cardId,
            sessionId: `sess-${cardId}`,
            captureKind: 'web_distill',
            playbackRate: 3,
            rawDurationSeconds: 10,
            videoStartSeconds: 4,
            videoEndSeconds: 34,
            normalized: false
          }),
          'utf8'
        );
        fx.store.saveCard({
          id: cardId,
          day: DAY,
          created: '2026-12-30T10:00:00.000+08:00',
          source: 'extension',
          track: 'distill',
          course: COURSE,
          courseUrl: LESSON_URL,
          title: cardId,
          width: 64,
          height: 36,
          png: TINY_PNG,
          audio: wavRel,
          audioOnly: true,
          hasImage: false,
          anchorSeconds: 4,
          audioWindowStart: 4,
          audioDurationSeconds: 10,
          transcript: [],
          transcriptStatus: 'pending'
        });
        const promoted = fx.service.promoteManualSession({
          source: 'extension',
          kind: 'web_distill',
          sessionId: `sess-${cardId}`,
          cardIds: [cardId],
          audioCardIds: [cardId],
          day: DAY,
          course: COURSE,
          courseUrl: LESSON_URL
        });
        expect(promoted.ok).toBe(true);
        const res = await fx.service.runOfflineAsr(promoted.task!.id);
        expect(res.ok).toBe(true);
        const card = fx.store.readCard(DAY, cardId)!;
        expect(card.transcript[0]?.time).toBe(expectedTime);
      }
    } finally {
      await fOk.close();
      await fFail.close();
    }
  });
});

describe('Fix R1 #10 P2 & #11 P2 — short slow-playback tail and revisit final state transition', () => {
  it('#10 shouldSkipRevisitAudio keeps uncovered and partially covered short tails, skips fully covered', () => {
    expect(shouldSkipRevisitAudio(10, 10.4, [])).toEqual({
      skip: false,
      overlapRatio: 0,
      uncoveredSeconds: expect.closeTo(0.4, 5)
    });
    expect(shouldSkipRevisitAudio(10, 10.4, [[0, 9]])).toEqual({
      skip: false,
      overlapRatio: 0,
      uncoveredSeconds: expect.closeTo(0.4, 5)
    });
    expect(shouldSkipRevisitAudio(10, 10.4, [[9, 10.2]]).skip).toBe(false);
    expect(shouldSkipRevisitAudio(10, 10.4, [[9, 11]]).skip).toBe(true);
    expect(shouldSkipRevisitAudio(10, 10.4, [[10, 10.39]]).skip).toBe(true);
  });

  it('#11 revisit final tail with autoFinalizeOnLessonSwitch=false suspends task, skips duplicate card, and allows resume', async () => {
    const f = makeDistillFixture('revisit-final', { autoFinalizeOnLessonSwitch: false });
    try {
      const started = await f.service.startWebDistill(
        {
          mode: 'auto_capture',
          title: '微积分 · 极限',
          course: COURSE,
          url: LESSON_URL,
          captureAudio: true,
          autoFinalizeOnLessonSwitch: false,
          contentProfile: 'long_lecture'
        },
        async () => null
      );
      expect(started.ok).toBe(true);
      const taskId = started.task!.id;
      const internal = f.service as unknown as {
        session: {
          captureSessionId: string;
          suspendedForLessonSwitch: boolean;
          receptionClosed: boolean;
          finalChunkReceived: boolean;
          pendingFinalFlushIds: Map<string, number>;
          acceptedFinalFlushIds: Set<string>;
        } | null;
      };
      const captureSessionId = internal.session!.captureSessionId;

      // Chunk 0: normal audio covering [0, 10]
      const first = await f.service.ingestAudioChunk({
        taskId,
        chunkSeq: 0,
        courseUrl: LESSON_URL,
        wav: makeTinyWavBuffer(10),
        sampleRate: 16_000,
        durationSeconds: 10,
        windowEndSeconds: 10,
        videoStartSeconds: 0,
        videoEndSeconds: 10,
        playbackRate: 1,
        captureSessionId
      } as Parameters<VideoDistillServiceImpl['ingestAudioChunk']>[0]);
      expect(first.ok).toBe(true);
      const cardsAfterFirst = f.store.listDay(DAY).filter((c) => c.taskId === taskId && c.audio);
      expect(cardsAfterFirst).toHaveLength(1);

      // Register flush id and send a final lesson_switch chunk rewound into [2, 9].
      expect(
        f.service.registerRendererAudioFlush({
          taskId,
          captureSessionId,
          flushRequestId: 'flush-revisit-1'
        })
      ).toBe(true);

      const revisitFinal = await f.service.ingestAudioChunk({
        taskId,
        chunkSeq: 1,
        courseUrl: LESSON_URL,
        wav: makeTinyWavBuffer(7),
        sampleRate: 16_000,
        durationSeconds: 7,
        windowEndSeconds: 9,
        videoStartSeconds: 2,
        videoEndSeconds: 9,
        playbackRate: 1,
        final: true,
        splitReason: 'lesson_switch',
        captureSessionId,
        flushRequestId: 'flush-revisit-1'
      } as Parameters<VideoDistillServiceImpl['ingestAudioChunk']>[0]);
      expect(revisitFinal.ok).toBe(true);
      expect(revisitFinal.skippedRevisit).toBe(true);

      // Still only 1 audio card written.
      expect(f.store.listDay(DAY).filter((c) => c.taskId === taskId && c.audio)).toHaveLength(1);

      expect(internal.session).not.toBeNull();
      expect(internal.session!.suspendedForLessonSwitch).toBe(true);
      expect(internal.session!.receptionClosed).toBe(false);
      expect(internal.session!.finalChunkReceived).toBe(false);
      expect(internal.session!.pendingFinalFlushIds.has('flush-revisit-1')).toBe(false);
      expect(internal.session!.acceptedFinalFlushIds.has('flush-revisit-1')).toBe(true);

      // Returning to the original lesson resumes cleanly and writes the continuation card.
      const resumed = await f.service.ingestAudioChunk({
        taskId,
        chunkSeq: 2,
        courseUrl: LESSON_URL,
        wav: makeTinyWavBuffer(6),
        sampleRate: 16_000,
        durationSeconds: 6,
        windowEndSeconds: 16,
        videoStartSeconds: 10,
        videoEndSeconds: 16,
        playbackRate: 1,
        captureSessionId
      } as Parameters<VideoDistillServiceImpl['ingestAudioChunk']>[0]);
      expect(resumed.ok).toBe(true);
      expect(internal.session!.suspendedForLessonSwitch).toBe(false);
      expect(f.store.listDay(DAY).filter((c) => c.taskId === taskId && c.audio)).toHaveLength(2);
    } finally {
      await f.close();
    }
  });
});
