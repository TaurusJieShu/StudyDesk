import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

vi.mock('electron', () => {
  const noop = (): void => undefined;
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/studydesk-w40-mock',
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

import type {
  AnnotationStoreLike,
  CardStoreLike,
  TaskStoreLike,
  TranscriberLike
} from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginKernel } from '../../src/core/kernel';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { createCardRecord } from '../../src/entities/card/model';
import type { TranscriptSegment } from '../../src/entities/transcript/segment';
import { StudyStore } from '../../src/entities/store/studyStore';
import {
  CARD_AUDIO_RETRY_MISSING_ERROR,
  RENDERER_AUDIO_FLUSH_TIMEOUT_MS,
  completeDistillAudioFlush,
  hasAudioSubmitPlaybackFallback,
  mapExtensionTranscriptTimeline,
  mapTranscriptToCourseTimeline,
  maskPairingToken,
  requestRendererAudioFlush,
  resolveCardAudioFile,
  retryCardTranscribe,
  type CardRetryTranscribeStore
} from '../../src/main/main';
import {
  createReceiver,
  type ReceiverHandle,
  type ReceiverRouteSource
} from '../../src/main/receiver';
import { createFlashcardsPlugin, FLASHCARDS_IPC_CHANNELS } from '../../src/plugins/flashcards';
import { IPC } from '../../src/shared/ipc';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PRELOAD_APP = path.join(REPO_ROOT, 'src/preload/app.ts');
const MAIN_SOURCE = path.join(REPO_ROOT, 'src/main/main.ts');
const IPC_SOURCE = path.join(REPO_ROOT, 'src/shared/ipc.ts');

const DAY = '2026-12-25';
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

const NEW_IPC_KEYS = [
  'TasksInspect',
  'TasksFrameThumbs',
  'TasksDeleteFrame',
  'TasksGetCoverage',
  'TasksStartBackfill',
  'AgentGetPairingToken',
  'AgentRotatePairingToken',
  'CardRetryTranscribe',
  'FlashcardsSummary',
  'FlashcardsListDecks',
  'FlashcardsListDue',
  'FlashcardsGetCard',
  'FlashcardsSync',
  'FlashcardsSubmitReview',
  'FlashcardsExportAnki',
  'FlashcardsListReviews'
] as const;

let tmpRoot = '';

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-w40-main-'));
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

async function startAuthReceiver(token: string): Promise<ReceiverHandle> {
  const routes: ReceiverRouteSource = {
    list: () => [
      {
        pluginId: 'test-auth',
        handler: (_req, res) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, route: 'test-auth' }));
          return true;
        }
      }
    ]
  };
  return createReceiver({
    token,
    port: 0,
    routes,
    onCapture: () => ({ cardId: 'card-1', anchor: '0:00' })
  });
}

function wsReady(url: string): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => reject(new Error('ws ready timeout')), 3000);
    ws.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    ws.on('message', (data) => {
      try {
        const parsed = JSON.parse(data.toString()) as { type?: string };
        if (parsed.type === 'ready') {
          clearTimeout(timer);
          ws.close();
          resolve(true);
        }
      } catch {
        // ignore non-JSON frames
      }
    });
  });
}

function wsRejected(url: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const ws = new WebSocket(url);
    let settled = false;
    const done = (value: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => done(true), 1500);
    ws.on('open', () => {
      ws.close();
      done(false);
    });
    ws.on('error', () => done(true));
    ws.on('unexpected-response', () => done(true));
  });
}

async function startRouteServer(registry: PluginRouteRegistry): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const handled = await registry.match(req, res, url);
        if (!handled && !res.headersSent) {
          res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'not found' }));
        }
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              ok: false,
              error: error instanceof Error ? error.message : String(error)
            })
          );
        } else if (!res.writableEnded) {
          res.end();
        }
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

function writeTinyWav(store: StudyStore, day: string, cardId: string): string {
  const pcm = Buffer.alloc(3200);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return store.writeAudio(day, cardId, Buffer.concat([header, pcm]), 'wav');
}

function saveStoreCard(store: StudyStore, id: string): void {
  store.saveCard({
    id,
    day: DAY,
    created: '2026-12-25T09:00:00+08:00',
    course: '数据结构',
    courseUrl: 'https://example.test/lesson/1',
    anchorSeconds: 5,
    width: 64,
    height: 64,
    png: TINY_PNG
  });
}

function buildCardRecord(id: string, audio: string | null) {
  return createCardRecord({
    id,
    day: DAY,
    created: '2026-12-25T09:00:00+08:00',
    course: '数据结构',
    courseUrl: 'https://example.test/lesson/1',
    anchorSeconds: 5,
    image: 'assets/x.png',
    audio,
    width: 64,
    height: 64
  });
}

describe('maskPairingToken (Item 241)', () => {
  it('shows only the last 4 characters and never leaks the full token', () => {
    const token = '0123456789abcdef';
    const masked = maskPairingToken(token);
    expect(masked).toBe('••••••••cdef');
    expect(masked.endsWith(token.slice(-4))).toBe(true);
    expect(masked).not.toContain(token);
    expect(masked).not.toContain(token.slice(0, 8));
    expect(masked.replace(/•/g, '')).toBe(token.slice(-4));
  });

  it('fully masks short and empty tokens', () => {
    expect(maskPairingToken('')).toBe('••••');
    expect(maskPairingToken('abc')).toBe('••••');
    expect(maskPairingToken('1234567')).toBe('••••');
    expect(maskPairingToken('12345678')).toBe('••••••••5678');
    expect(maskPairingToken('12345678')).not.toBe('12345678');
  });
});

describe('LocalReceiver hot token update', () => {
  it('rejects the old token with 401 and accepts the new token with 200 immediately', async () => {
    const oldToken = 'old-token-a1b2c3d4e5f6';
    const newToken = 'new-token-9z8y7x6w5v4u';
    const receiver = await startAuthReceiver(oldToken);
    try {
      const initial = await fetch(`${receiver.url}/api/test`, {
        headers: { 'x-studydesk-token': oldToken }
      });
      expect(initial.status).toBe(200);
      expect(receiver.token).toBe(oldToken);

      receiver.setToken(newToken);
      expect(receiver.token).toBe(newToken);

      const stale = await fetch(`${receiver.url}/api/test`, {
        headers: { 'x-studydesk-token': oldToken }
      });
      expect(stale.status).toBe(401);

      const fresh = await fetch(`${receiver.url}/api/test`, {
        headers: { authorization: `Bearer ${newToken}` }
      });
      expect(fresh.status).toBe(200);
      await expect(fresh.json()).resolves.toMatchObject({ ok: true, route: 'test-auth' });
    } finally {
      await receiver.close();
    }
  });

  it('rejects empty tokens and keeps the previous token active', async () => {
    const token = 'token-keep-77441122';
    const receiver = await startAuthReceiver(token);
    try {
      expect(() => receiver.setToken('   ')).toThrow();
      expect(receiver.token).toBe(token);
      const res = await fetch(`${receiver.url}/api/test?token=${token}`);
      expect(res.status).toBe(200);
    } finally {
      await receiver.close();
    }
  });

  it('rejects WebSocket upgrades with the old token and accepts the new token after setToken', async () => {
    const oldToken = 'ws-old-token-11223344';
    const newToken = 'ws-new-token-55667788';
    const receiver = await startAuthReceiver(oldToken);
    try {
      expect(await wsReady(`ws://127.0.0.1:${receiver.port}/api/ws?token=${oldToken}`)).toBe(true);
      receiver.setToken(newToken);
      expect(await wsRejected(`ws://127.0.0.1:${receiver.port}/api/ws?token=${oldToken}`)).toBe(
        true
      );
      expect(await wsReady(`ws://127.0.0.1:${receiver.port}/api/ws?token=${newToken}`)).toBe(true);
    } finally {
      await receiver.close();
    }
  });
});

describe('v0.7.5 IPC constants and preload bridge static guards', () => {
  it('defines every new IPC constant with a unique non-empty channel', () => {
    for (const key of NEW_IPC_KEYS) {
      const value = (IPC as Record<string, string>)[key];
      expect(typeof value, `IPC.${key} missing`).toBe('string');
      expect(value?.trim().length ?? 0).toBeGreaterThan(0);
    }
    const values = Object.values(IPC);
    expect(new Set(values).size).toBe(values.length);
    expect(IPC.TasksInspect).toBe('tasks:inspect');
    expect(IPC.TasksFrameThumbs).toBe('tasks:frame-thumbs');
    expect(IPC.TasksDeleteFrame).toBe('tasks:delete-frame');
    expect(IPC.TasksGetCoverage).toBe('tasks:get-coverage');
    expect(IPC.TasksStartBackfill).toBe('tasks:start-backfill');
    expect(IPC.CardRetryTranscribe).toBe('card:retry-transcribe');
  });

  it('reuses the exact flashcard channel names from the w32 plugin IPC table', () => {
    const known = new Set(Object.values(IPC));
    expect(FLASHCARDS_IPC_CHANNELS).toHaveLength(8);
    for (const channel of FLASHCARDS_IPC_CHANNELS) {
      expect(known.has(channel)).toBe(true);
    }
    expect(IPC.FlashcardsSummary).toBe('flashcards:summary');
    expect(IPC.FlashcardsListDue).toBe('flashcards:list-due');
    expect(IPC.FlashcardsSubmitReview).toBe('flashcards:submit-review');
    expect(IPC.FlashcardsExportAnki).toBe('flashcards:export-anki');
  });

  it('references every new IPC constant from the preload bridge', () => {
    const preload = fs.readFileSync(PRELOAD_APP, 'utf8');
    for (const key of NEW_IPC_KEYS) {
      expect(preload, `preload is missing IPC.${key}`).toContain(`IPC.${key}`);
    }
    for (const surface of [
      'tasks: {',
      'inspect:',
      'frameThumbs:',
      'deleteFrame:',
      'getCoverage:',
      'startBackfill:',
      'agent: {',
      'getPairingToken:',
      'rotatePairingToken:',
      'retryCardTranscribe:',
      'flashcards: {'
    ]) {
      expect(preload).toContain(surface);
    }
  });

  it('keeps preload free of bare channel literals', () => {
    const preload = fs.readFileSync(PRELOAD_APP, 'utf8');
    const channelLiteral = /['"`][a-z][a-z0-9-]*:[a-z0-9-]+['"`]/;
    const bareIpcRendererCall =
      /ipcRenderer\s*\.\s*(?:invoke|send|on|sendSync|removeListener)\s*\(\s*['"`]/;
    expect(preload).not.toMatch(channelLiteral);
    expect(preload).not.toMatch(bareIpcRendererCall);
  });

  it('never puts receiverToken inside AppState', () => {
    const source = fs.readFileSync(IPC_SOURCE, 'utf8');
    const match = /export interface AppState \{([\s\S]*?)\n\}/.exec(source);
    expect(match).not.toBeNull();
    expect(match?.[1] ?? '').not.toContain('receiverToken');
  });

  it('wires all v0.7.5 services in main.ts (static wiring guard)', () => {
    const source = fs.readFileSync(MAIN_SOURCE, 'utf8');
    for (const needle of [
      'createFlashcardsPlugin()',
      'registerFlashcardsIpc(trustedIpc, flashcardsPlugin.service',
      'rotateReceiverToken(userDataDir)',
      'receiver.setToken(newToken)',
      'inspectTaskMaterials(taskInspectorDeps()',
      'listTaskFrameThumbs(taskInspectorDeps()',
      'deleteTaskFrame(inspectorDeps, taskId, cardId',
      'service.getTaskCoverage(taskId)',
      'service.startGapBackfill(',
      'maskPairingToken(newToken)',
      "appendLog('pairing-token-rotated'"
    ]) {
      expect(source, `main.ts missing: ${needle}`).toContain(needle);
    }
  });
});

describe('flashcards plugin kernel registration', () => {
  it('registers into StudyDeskKernel alongside existing routes and serves /api/flashcards/summary', async () => {
    const root = path.join(tmpRoot, 'flashcards-kernel');
    const vaultRoot = path.join(root, 'vault');
    const notesDir = path.join(vaultRoot, 'notes', '学科', '课程');
    fs.mkdirSync(notesDir, { recursive: true });
    fs.writeFileSync(path.join(notesDir, '闪卡.md'), '二叉树的遍历 :: 前序 中序 后序\n', 'utf8');

    const events = new EventBus();
    const routes = new PluginRouteRegistry();
    const storeDir = path.join(root, 'store');
    fs.mkdirSync(storeDir, { recursive: true });
    const kernel = new PluginKernel({
      userDataDir: root,
      vaultRoot,
      store: {
        root: storeDir,
        dbPath: path.join(storeDir, 'studydesk.db')
      } as unknown as CardStoreLike,
      tasks: {} as unknown as TaskStoreLike,
      annotations: {} as unknown as AnnotationStoreLike,
      transcriber: {
        name: 'unit-stub',
        detail: 'unit-stub',
        transcribe: async () => ({
          ok: true,
          segments: [],
          engine: 'unit-stub',
          detail: 'unit-stub'
        })
      } as TranscriberLike,
      events,
      routes,
      getDay: () => DAY,
      getReceiverUrl: () => 'http://127.0.0.1:47821',
      log: () => undefined
    });

    routes.registerRoute('vault-mcp', (_req, res, url) => {
      if (url.pathname !== '/api/vault-mcp') return false;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, route: 'vault-mcp' }));
      return true;
    });
    kernel.register(createFlashcardsPlugin());
    await kernel.initAll();
    await kernel.startAll();

    expect(kernel.getHealthFor('flashcards')).toMatchObject({ state: 'active', error: null });
    expect(routes.list().map((route) => route.pluginId)).toEqual(['vault-mcp', 'flashcards']);

    const server = await startRouteServer(routes);
    try {
      const syncResponse = await fetch(`${server.url}/api/flashcards/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}'
      });
      expect(syncResponse.status).toBe(200);
      const syncBody = (await syncResponse.json()) as {
        ok: boolean;
        result: { added: number; totalActive: number };
      };
      expect(syncBody.ok).toBe(true);
      expect(syncBody.result).toMatchObject({ added: 1, totalActive: 1 });

      const summaryResponse = await fetch(`${server.url}/api/flashcards/summary`);
      expect(summaryResponse.status).toBe(200);
      const summaryBody = (await summaryResponse.json()) as {
        ok: boolean;
        summary: { total: number; dueToday: number };
      };
      expect(summaryBody.ok).toBe(true);
      expect(summaryBody.summary.total).toBe(1);
      expect(summaryBody.summary.dueToday).toBe(1);

      const existingRoute = await fetch(`${server.url}/api/vault-mcp`);
      expect(existingRoute.status).toBe(200);
      await expect(existingRoute.json()).resolves.toMatchObject({ route: 'vault-mcp' });
    } finally {
      await server.close();
      await kernel.disposeAll();
    }
  });
});

describe('A13 transcript timeEstimated preservation', () => {
  it('preserves timeEstimated and segmentId through mapTranscriptToCourseTimeline', () => {
    const timeline = mapTranscriptToCourseTimeline(
      [{ time: 5, text: '估算句', timeEstimated: true, segmentId: 'seg_estimate' }],
      [
        {
          videoStartSeconds: 120,
          videoEndSeconds: 150,
          playbackRate: 2,
          durationSeconds: 15,
          wavOffsetSeconds: 0
        }
      ],
      { playbackBeforeCurrentTime: 150, durationSeconds: 15 }
    );
    expect(timeline.timeEstimated).toBe(true);
    expect(timeline.segments).toEqual([
      { time: 10, text: '估算句', segmentId: 'seg_estimate', timeEstimated: true }
    ]);
  });

  it('preserves per-segment flags in the non-continuous (seek) branch', () => {
    const timeline = mapTranscriptToCourseTimeline(
      [
        { time: 5, text: '第一段', timeEstimated: true },
        { time: 35, text: '回跳段' }
      ],
      [
        {
          videoStartSeconds: 120,
          videoEndSeconds: 150,
          playbackRate: 1,
          durationSeconds: 30,
          wavOffsetSeconds: 0
        },
        {
          videoStartSeconds: 100,
          videoEndSeconds: 120,
          playbackRate: 1,
          durationSeconds: 20,
          wavOffsetSeconds: 30
        }
      ],
      { playbackBeforeCurrentTime: 120, durationSeconds: 50 }
    );
    expect(timeline.transcriptTimeBase).toBe('course_absolute');
    expect(timeline.segments.map((segment) => segment.time)).toEqual([105, 125]);
    expect(timeline.segments.find((segment) => segment.text === '第一段')?.timeEstimated).toBe(
      true
    );
    expect(
      timeline.segments.find((segment) => segment.text === '回跳段')?.timeEstimated
    ).toBeUndefined();
  });

  it('marks mapped timestamps estimated when playbackRate fell back to 1x', () => {
    expect(
      hasAudioSubmitPlaybackFallback({
        segments: [
          {
            videoStartSeconds: 10,
            videoEndSeconds: 20,
            playbackRate: Number.NaN,
            durationSeconds: 10,
            wavOffsetSeconds: 0
          }
        ]
      })
    ).toBe(true);
    expect(hasAudioSubmitPlaybackFallback({ videoStartSeconds: 100 })).toBe(true);
    expect(hasAudioSubmitPlaybackFallback({ videoStartSeconds: 100, playbackRate: 2 })).toBe(false);

    const timeline = mapTranscriptToCourseTimeline(
      [{ time: 5, text: '无速率' }],
      [
        {
          videoStartSeconds: 100,
          videoEndSeconds: 130,
          playbackRate: 0,
          durationSeconds: 30,
          wavOffsetSeconds: 0
        }
      ],
      { playbackBeforeCurrentTime: 130, durationSeconds: 30 }
    );
    expect(timeline.timeEstimated).toBe(true);
    expect(timeline.segments[0]?.timeEstimated).toBe(true);
  });

  it('preserves per-segment timeEstimated through extension rateSegments mapping', () => {
    const mapped = mapExtensionTranscriptTimeline(
      [
        { time: 5, text: '估算', timeEstimated: true },
        { time: 10, text: '实测' }
      ],
      {
        rateSegments: [
          {
            wallStartMs: 0,
            wallEndMs: 15_000,
            videoStart: 120,
            videoEnd: 150,
            playbackRate: 2
          }
        ]
      }
    );
    expect(mapped.segments[0]).toMatchObject({ time: 10, timeEstimated: true });
    expect(mapped.segments[1]?.timeEstimated).toBeUndefined();
  });
});

describe('A15 card audio retry helper', () => {
  it('re-runs the transcriber on a valid persisted WAV and stores transcript + status', async () => {
    const store = new StudyStore(path.join(tmpRoot, 'a15-ok'));
    store.init();
    try {
      saveStoreCard(store, 'card-a15-ok');
      const wavRel = writeTinyWav(store, DAY, 'card-a15-ok');
      store.setTranscript(DAY, 'card-a15-ok', [], wavRel, {
        audioWindowStart: 100,
        audioDurationSeconds: 30
      });
      store.setTranscriptStatus(DAY, 'card-a15-ok', 'failed', 'first attempt failed');

      const calls: Array<{ wavPath: string; course?: string }> = [];
      const changed: string[] = [];
      const result = await retryCardTranscribe(
        {
          store,
          transcriber: {
            transcribe: async (wavPath, context) => {
              calls.push({ wavPath, course: context?.course });
              const segment: TranscriptSegment = { time: 3, text: '重试成功' };
              Object.defineProperty(segment, 'timeEstimated', { value: true, enumerable: false });
              Object.defineProperty(segment, 'segmentId', {
                value: 'seg_retry_1',
                enumerable: false
              });
              return {
                ok: true,
                segments: [segment],
                rawUnits: [],
                engine: 'stub',
                detail: 'stub'
              };
            }
          },
          onCardChanged: (day) => changed.push(day)
        },
        'card-a15-ok'
      );

      expect(result).toMatchObject({
        ok: true,
        cardId: 'card-a15-ok',
        segments: 1,
        transcriptStatus: 'ok'
      });
      expect(calls).toHaveLength(1);
      expect(path.resolve(calls[0]?.wavPath ?? '')).toBe(store.resolveAsset(wavRel));
      expect(calls[0]?.course).toBe('数据结构');

      const card = store.readCard(DAY, 'card-a15-ok');
      expect(card?.transcript).toEqual([
        { time: 3, text: '重试成功', segmentId: 'seg_retry_1', timeEstimated: true }
      ]);
      expect(card?.transcriptStatus).toBe('ok');
      expect(card?.transcriptError).toBeNull();
      expect(changed).toContain(DAY);
    } finally {
      store.close();
    }
  });

  it('refuses a card without saved audio and never calls the transcriber', async () => {
    const store = new StudyStore(path.join(tmpRoot, 'a15-missing'));
    store.init();
    try {
      saveStoreCard(store, 'card-a15-missing');
      store.setTranscriptStatus(DAY, 'card-a15-missing', 'failed', '原始转写失败');
      let called = 0;
      const result = await retryCardTranscribe(
        {
          store,
          transcriber: {
            transcribe: async () => {
              called += 1;
              return { ok: false, error: 'should not run' };
            }
          }
        },
        'card-a15-missing'
      );
      expect(result).toEqual({
        ok: false,
        cardId: 'card-a15-missing',
        segments: 0,
        error: CARD_AUDIO_RETRY_MISSING_ERROR
      });
      expect(called).toBe(0);
      expect(store.readCard(DAY, 'card-a15-missing')?.transcriptStatus).toBe('failed');
    } finally {
      store.close();
    }
  });

  it('rejects escaped and absolute-outside audio paths without reading outside the store', async () => {
    const storeRoot = path.join(tmpRoot, 'a15-escape', 'store');
    fs.mkdirSync(storeRoot, { recursive: true });
    const outside = path.join(tmpRoot, 'a15-escape', 'outside.wav');
    fs.writeFileSync(outside, Buffer.from('outside-audio'));

    let called = 0;
    const transcriber = {
      transcribe: async () => {
        called += 1;
        return { ok: false as const, error: 'should not run' };
      }
    };

    for (const audio of ['../../outside.wav', outside]) {
      const card = buildCardRecord('card-a15-escape', audio);
      const stubStore: CardRetryTranscribeStore = {
        root: storeRoot,
        findCardDay: () => DAY,
        readCard: () => card,
        resolveAsset: (rel) => path.join(storeRoot, rel),
        setTranscript: () => {
          throw new Error('must not persist escaped audio');
        },
        setTranscriptStatus: () => {
          throw new Error('must not change status for refused retry');
        }
      };
      const result = await retryCardTranscribe({ store: stubStore, transcriber }, card.id);
      expect(result).toEqual({
        ok: false,
        cardId: 'card-a15-escape',
        segments: 0,
        error: CARD_AUDIO_RETRY_MISSING_ERROR
      });
    }
    expect(called).toBe(0);
  });

  it('rejects symlinks inside the store that resolve outside the store root', () => {
    const storeRoot = path.join(tmpRoot, 'a15-symlink', 'store');
    const audioDir = path.join(storeRoot, 'audio', DAY);
    fs.mkdirSync(audioDir, { recursive: true });
    const outside = path.join(tmpRoot, 'a15-symlink', 'outside.wav');
    fs.writeFileSync(outside, Buffer.from('outside-audio'));
    const link = path.join(audioDir, 'card-link.wav');
    fs.symlinkSync(outside, link);

    expect(resolveCardAudioFile(storeRoot, `audio/${DAY}/card-link.wav`)).toBeNull();
    expect(resolveCardAudioFile(storeRoot, '../../outside.wav')).toBeNull();
    expect(resolveCardAudioFile(storeRoot, outside)).toBeNull();
  });

  it('marks transcriptStatus failed and preserves the previous transcript when ASR fails', async () => {
    const store = new StudyStore(path.join(tmpRoot, 'a15-fail'));
    store.init();
    try {
      saveStoreCard(store, 'card-a15-fail');
      const wavRel = writeTinyWav(store, DAY, 'card-a15-fail');
      store.setTranscript(DAY, 'card-a15-fail', [{ time: 1, text: '旧原话' }], wavRel);
      store.setTranscriptStatus(DAY, 'card-a15-fail', 'ok', null);

      const result = await retryCardTranscribe(
        {
          store,
          transcriber: {
            transcribe: async () => ({ ok: false, error: 'ASR 服务不可用' })
          }
        },
        'card-a15-fail'
      );
      expect(result).toMatchObject({
        ok: false,
        cardId: 'card-a15-fail',
        segments: 0,
        transcriptStatus: 'failed',
        error: 'ASR 服务不可用'
      });
      const card = store.readCard(DAY, 'card-a15-fail');
      expect(card?.transcript).toEqual([{ time: 1, text: '旧原话' }]);
      expect(card?.transcriptStatus).toBe('failed');
      expect(card?.transcriptError).toBe('ASR 服务不可用');
    } finally {
      store.close();
    }
  });
});

describe('R2 renderer audio flush: confirmed ACK vs timeout', () => {
  it('uses a 600ms default confirmation timeout', () => {
    expect(RENDERER_AUDIO_FLUSH_TIMEOUT_MS).toBe(600);
  });

  it('returns { ok: true, flushed: true } only when the renderer final-chunk ACK arrives', async () => {
    const logs: Array<{ type: string; data?: object }> = [];
    const sent: Array<{ taskId: string; reason: string }> = [];
    const pending = requestRendererAudioFlush('task-confirm', 'lesson_switch', {
      send: (payload) => {
        sent.push(payload);
        queueMicrotask(() => {
          completeDistillAudioFlush(payload.taskId);
        });
      },
      log: (type, data) => logs.push({ type, data })
    });
    const outcome = await pending;
    expect(outcome).toEqual({ ok: true, flushed: true });
    expect(sent).toEqual([{ taskId: 'task-confirm', reason: 'lesson_switch' }]);
    expect(logs.map((entry) => entry.type)).toEqual(['renderer-audio-flush-confirmed']);
  });

  it('returns { ok: false, timedOut: true } and never claims flush success on timeout', async () => {
    vi.useFakeTimers();
    try {
      const logs: Array<{ type: string; data?: object }> = [];
      const pending = requestRendererAudioFlush('task-timeout', 'stop', {
        send: () => undefined,
        log: (type, data) => logs.push({ type, data })
      });
      await vi.advanceTimersByTimeAsync(RENDERER_AUDIO_FLUSH_TIMEOUT_MS);
      const outcome = await pending;
      expect(outcome).toEqual({ ok: false, timedOut: true });
      expect(logs.some((entry) => entry.type === 'renderer-audio-flush-confirmed')).toBe(false);
      const timeoutLog = logs.find((entry) => entry.type === 'renderer-audio-flush-timeout');
      expect(timeoutLog).toBeDefined();
      expect(timeoutLog?.data).toMatchObject({ timedOut: true });
      expect(JSON.stringify(timeoutLog?.data)).not.toContain('flushed');
    } finally {
      vi.useRealTimers();
    }
  });
});
