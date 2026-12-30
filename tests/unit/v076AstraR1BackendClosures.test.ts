import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const noop = (): void => undefined;
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/studydesk-astra-r1-mock',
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
import type { PluginKernelContext, TranscriberLike } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import {
  beginCardTranscribe,
  isCurrentCardTranscribe,
  resetCardTranscribeFences
} from '../../src/core/transcribeFence';
import { StudyStore } from '../../src/entities/store/studyStore';
import { deleteTaskFrame, inspectTaskMaterials } from '../../src/entities/store/taskInspector';
import {
  MAX_IPC_IMAGE_BYTES,
  handleCardInsertInlineImage,
  handleTasksAddFrame,
  parseInlineImageDataUrl,
  retryCardTranscribe
} from '../../src/main/main';
import { testOpenAiEndpoint } from '../../src/main/settingsStore';
import { DEFAULT_STUDYDESK_SETTINGS } from '../../src/shared/settings';
import {
  OpenAiApiTranscriber,
  createTranscriber,
  isLoopbackOrPrivateBaseUrl
} from '../../src/main/transcriber';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import { canonicalizeLessonUrl } from '../../src/shared/url';

const DAY = '2026-12-25';
const NEXT_DAY = '2026-12-26';
const THIRD_DAY = '2026-12-28';
const COURSE_A = '线性代数 · 特征值';
const COURSE_B = '微积分 · 泰勒展开';
const LESSON_A_URL = 'https://www.bilibili.com/video/BV1astraA';
const LESSON_B_URL = 'https://www.bilibili.com/video/BV1astraB';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const TINY_PNG = Buffer.from(TINY_PNG_BASE64, 'base64');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const MAIN_SOURCE = path.join(REPO_ROOT, 'src/main/main.ts');
const OFFSCREEN_SOURCE = path.join(REPO_ROOT, 'extension/offscreen.js');

let tmpRoot = '';
let webmA = '';
let webmB = '';

function runFfmpeg(args: string[]): void {
  const result = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    encoding: 'utf8',
    timeout: 30_000
  });
  if (result.error || result.status !== 0) {
    throw new Error(`ffmpeg fixture failed: ${result.error?.message ?? String(result.stderr)}`);
  }
}

function makeWav(seconds = 1, sampleRate = 16_000): Buffer {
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

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-astra-r1-backend-'));
  webmA = path.join(tmpRoot, 'rec-a.webm');
  webmB = path.join(tmpRoot, 'rec-b.webm');
  runFfmpeg([
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=16000:duration=0.6',
    '-c:a',
    'libopus',
    '-b:a',
    '24k',
    webmA
  ]);
  runFfmpeg([
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=880:sample_rate=16000:duration=0.6',
    '-c:a',
    'libopus',
    '-b:a',
    '24k',
    webmB
  ]);
});

afterAll(() => {
  resetCardTranscribeFences();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

interface BackendFixture {
  root: string;
  store: StudyStore;
  tasks: TaskStore;
  annotations: AnnotationStore;
  events: EventBus;
  routes: PluginRouteRegistry;
  ctx: PluginKernelContext;
  service: VideoDistillServiceImpl;
  provider: { value: 'local-whisper' | 'macos-speech' | 'openai-api' };
  setTranscriber: (next: TranscriberLike) => void;
  close: () => Promise<void>;
}

function makeFixture(
  name: string,
  initialProvider: 'local-whisper' | 'macos-speech' | 'openai-api' = 'local-whisper'
): BackendFixture {
  const root = path.join(tmpRoot, `${name}-${Math.random().toString(16).slice(2, 8)}`);
  fs.mkdirSync(root, { recursive: true });
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const events = new EventBus();
  const routes = new PluginRouteRegistry();
  const provider = { value: initialProvider };
  let activeTranscriber: TranscriberLike = {
    name: 'whisper-cli',
    detail: 'whisper-cli · ggml-test.bin',
    transcribe: async () => ({
      ok: true,
      segments: [{ time: 0, text: '默认转写文本' }],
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
    getDefaultAsrProvider: () => provider.value
  });
  service.setContext(ctx);
  return {
    root,
    store,
    tasks,
    annotations,
    events,
    routes,
    ctx,
    service,
    provider,
    setTranscriber: (next) => {
      activeTranscriber = next;
    },
    close: async () => {
      await service.dispose();
      annotations.close();
      tasks.close();
      store.close();
    }
  };
}

function saveExtCard(
  store: StudyStore,
  id: string,
  overrides: Partial<Parameters<StudyStore['saveCard']>[0]> = {}
) {
  return store.saveCard({
    id,
    day: DAY,
    created: '2026-12-25T10:00:00.000+08:00',
    source: 'extension',
    track: 'distill',
    course: COURSE_A,
    courseUrl: LESSON_A_URL,
    anchorSeconds: 10,
    audio: null,
    captions: [],
    transcript: [],
    width: 640,
    height: 360,
    png: TINY_PNG,
    ...overrides
  });
}

describe('Astra R1 B1: strict card ownership isolation across promote, inspect, delete and ASR', () => {
  it('excludes foreign-owned cards from promote cardIds/audioCardIds/frameCount/chunks AND blocks cross-task hard delete', async () => {
    const f = makeFixture('b1-ownership');
    try {
      const taskA = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        status: 'ready_for_agent',
        title: 'Task A',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY,
        sessionId: 'sess-a'
      });
      const foreignAudioRel = f.store.writeAudio(DAY, 'foreign_card', makeWav(1), 'wav');
      const foreignSaved = saveExtCard(f.store, 'foreign_card', {
        taskId: taskA.id,
        audio: foreignAudioRel,
        audioDurationSeconds: 12,
        anchorSeconds: 20
      });
      saveExtCard(f.store, 'own_card', {
        taskId: null,
        anchorSeconds: 30
      });

      const promoted = f.service.promoteManualSession({
        source: 'extension',
        kind: 'web_distill',
        sessionId: 'sess-b',
        day: DAY,
        course: COURSE_A,
        courseUrl: LESSON_A_URL,
        cardIds: ['foreign_card', 'own_card'],
        audioCardIds: ['foreign_card']
      });
      expect(promoted.ok).toBe(true);
      expect(promoted.rejectedCardIds).toEqual(['foreign_card']);
      const taskB = promoted.task!;
      expect(taskB.id).not.toBe(taskA.id);
      expect(taskB.cardIds).toEqual(['own_card']);
      expect(taskB.audioCardIds ?? []).not.toContain('foreign_card');
      expect(taskB.frameCount).toBe(1);
      // Task B must NOT have created a task_audio_chunks row for Task A's foreign card.
      expect(f.tasks.listAudioChunks(taskB.id).some((r) => r.cardId === 'foreign_card')).toBe(
        false
      );
      // Even if a corrupted historical DB listed foreign_card inside taskB.cardIds,
      // inspectTaskMaterials excludes it and deleteTaskFrame refuses to delete Task A's card!
      f.tasks.updateTask({ id: taskB.id, cardIds: ['own_card', 'foreign_card'] });
      const snap = inspectTaskMaterials({ store: f.store, tasks: f.tasks }, taskB.id);
      expect(snap.frames.map((fr) => fr.cardId)).toEqual(['own_card']);
      const delRes = deleteTaskFrame({ store: f.store, tasks: f.tasks }, taskB.id, 'foreign_card');
      expect(delRes.ok).toBe(false);
      // Task A's card and image asset are completely intact.
      expect(f.store.readCard(DAY, 'foreign_card')?.taskId).toBe(taskA.id);
      expect(fs.existsSync(f.store.resolveAsset(foreignSaved.card.image))).toBe(true);
    } finally {
      await f.close();
    }
  });
});

describe('Astra R1 P0-1: read-only list/inspect and unambiguous audio claiming', () => {
  it('removes historical-recovery mutations from IPC.TasksList and IPC.TasksInspect in main.ts', () => {
    const src = fs.readFileSync(MAIN_SOURCE, 'utf8');
    expect(src).not.toContain('recoverHistoricalAudioBestEffort');
  });

  it('never steals a newer standalone manual recording or second-round session onto an existing chunkless task', async () => {
    const f = makeFixture('p0-1-no-steal');
    try {
      const taskA = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        status: 'ready_for_agent',
        title: 'Task A',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY,
        sessionId: 'sess-a'
      });
      // Recording B arrives BEFORE B's promote with its own sessionId sidecar.
      const relB = f.store.writeAudio(DAY, 'round_b_audio', makeWav(1), 'wav');
      saveExtCard(f.store, 'round_b_audio', {
        taskId: null,
        audio: relB,
        audioOnly: true,
        hasImage: false,
        audioDurationSeconds: 5
      });
      fs.writeFileSync(
        `${f.store.resolveAsset(relB)}.meta.json`,
        JSON.stringify({
          version: 1,
          taskId: '',
          cardId: 'round_b_audio',
          sessionId: 'sess-b',
          captureKind: 'web_distill',
          playbackRate: 1,
          rawDurationSeconds: 5,
          videoStartSeconds: 0,
          videoEndSeconds: 5,
          normalized: false
        }),
        'utf8'
      );
      // Standalone manual recording also arrives without sessionId.
      const relManual = f.store.writeAudio(DAY, 'standalone_manual', makeWav(1), 'wav');
      saveExtCard(f.store, 'standalone_manual', {
        taskId: null,
        track: 'manual',
        audio: relManual,
        audioOnly: true,
        hasImage: false,
        audioDurationSeconds: 4
      });
      fs.writeFileSync(
        `${f.store.resolveAsset(relManual)}.meta.json`,
        JSON.stringify({
          version: 1,
          taskId: '',
          cardId: 'standalone_manual',
          sessionId: '',
          captureKind: 'manual',
          playbackRate: 1,
          rawDurationSeconds: 4,
          videoStartSeconds: 0,
          videoEndSeconds: 4,
          normalized: false
        }),
        'utf8'
      );

      expect(f.service.recoverHistoricalExtensionAudio(taskA.id)).toBe(0);
      const asrRes = await f.service.runOfflineAsr(taskA.id);
      expect(asrRes.ok).toBe(false);
      expect(f.store.readCard(DAY, 'round_b_audio')?.taskId).toBeNull();
      expect(f.store.readCard(DAY, 'standalone_manual')?.taskId).toBeNull();
      expect(f.tasks.listAudioChunks(taskA.id)).toHaveLength(0);
    } finally {
      await f.close();
    }
  });
});

describe('Astra R1 P0-2 & P1-12: exclusive per-run temp dirs for concurrent ASR and cleanup', () => {
  it('isolates concurrent same-day WebM offline ASR runs and leaves zero temp WAV files; hard delete cleans legacy -asr.wav', async () => {
    const f = makeFixture('p0-2-concurrent');
    try {
      const task1 = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        status: 'ready_for_agent',
        title: 'Concurrent 1',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      const task2 = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        status: 'ready_for_agent',
        title: 'Concurrent 2',
        course: COURSE_B,
        sourceUrl: canonicalizeLessonUrl(LESSON_B_URL),
        day: DAY
      });
      const rel1 = f.store.writeAudio(DAY, 'conc_card_1', fs.readFileSync(webmA), 'webm');
      const rel2 = f.store.writeAudio(DAY, 'conc_card_2', fs.readFileSync(webmB), 'webm');
      saveExtCard(f.store, 'conc_card_1', {
        taskId: task1.id,
        audio: rel1,
        audioOnly: true,
        hasImage: false,
        audioDurationSeconds: 1
      });
      saveExtCard(f.store, 'conc_card_2', {
        taskId: task2.id,
        course: COURSE_B,
        courseUrl: LESSON_B_URL,
        audio: rel2,
        audioOnly: true,
        hasImage: false,
        audioDurationSeconds: 1
      });
      f.tasks.recordAudioChunk({
        taskId: task1.id,
        cardId: 'conc_card_1',
        chunkIndex: 0,
        chunkSeq: null,
        captureSessionId: 's1',
        audioRelPath: rel1,
        startSec: 0,
        endSec: 1,
        status: 'pending',
        segments: [],
        source: 'extension-audio'
      });
      f.tasks.recordAudioChunk({
        taskId: task2.id,
        cardId: 'conc_card_2',
        chunkIndex: 0,
        chunkSeq: null,
        captureSessionId: 's2',
        audioRelPath: rel2,
        startSec: 0,
        endSec: 1,
        status: 'pending',
        segments: [],
        source: 'extension-audio'
      });

      const observedDirs = new Set<string>();
      const observedPaths: string[] = [];
      f.setTranscriber({
        name: 'whisper-cli',
        detail: 'whisper-cli · test',
        transcribe: async (wavPath, context) => {
          observedPaths.push(wavPath);
          observedDirs.add(path.dirname(wavPath));
          // Interleave execution across the two concurrent runs.
          await new Promise((resolve) => setTimeout(resolve, 35));
          expect(fs.existsSync(wavPath)).toBe(true);
          const course = (context as { course?: string } | undefined)?.course ?? '';
          return {
            ok: true,
            segments: [{ time: 0, text: course.includes('微积分') ? '音频B原话' : '音频A原话' }],
            engine: 'whisper-cli',
            detail: 'whisper-cli · test'
          };
        }
      });

      const [res1, res2] = await Promise.all([
        f.service.runOfflineAsr(task1.id),
        f.service.runOfflineAsr(task2.id)
      ]);
      expect(res1.ok).toBe(true);
      expect(res2.ok).toBe(true);
      expect(observedDirs.size).toBe(2);
      expect(f.store.readCard(DAY, 'conc_card_1')?.transcript[0]?.text).toBe('音频A原话');
      expect(f.store.readCard(DAY, 'conc_card_2')?.transcript[0]?.text).toBe('音频B原话');
      // All temp WAV files and workdirs are cleaned up.
      for (const wav of observedPaths) {
        expect(fs.existsSync(wav)).toBe(false);
      }
      // P1-12: legacy `${id}-asr.wav` orphan is also removed on card hard delete.
      const legacyOrphan = path.join(
        path.dirname(f.store.resolveAsset(rel1)),
        'conc_card_1-asr.wav'
      );
      fs.writeFileSync(legacyOrphan, makeWav(1));
      expect(fs.existsSync(legacyOrphan)).toBe(true);
      const del = f.store.deleteCard(DAY, 'conc_card_1', {
        expectedOwnerTaskId: task1.id
      });
      expect(del).toBe(true);
      expect(fs.existsSync(legacyOrphan)).toBe(false);
    } finally {
      await f.close();
    }
  });
});

describe('Astra R1 P0-4 & P1-5: redirect rejection, IPv4-mapped IPv6 and keyless local ASR testEndpoint', () => {
  it('decodes WHATWG hex-normalized IPv4-mapped IPv6 and rejects public mapped addresses', () => {
    const mapped = (...octets: number[]) => `http://[::ffff:${octets.join('.')}]:8888/v1`;
    expect(isLoopbackOrPrivateBaseUrl('http://[::ffff:127.0.0.1]:8888/v1')).toBe(true);
    // RFC1918 / CGNAT inputs are constructed so no real private address is hardcoded.
    expect(isLoopbackOrPrivateBaseUrl(mapped(10, 0, 0, 5))).toBe(true);
    expect(isLoopbackOrPrivateBaseUrl(mapped(100, 64, 0, 9))).toBe(true);
    expect(isLoopbackOrPrivateBaseUrl(mapped(192, 168, 1, 2))).toBe(true);
    expect(isLoopbackOrPrivateBaseUrl('http://[::ffff:8.8.8.8]:8888/v1')).toBe(false);
    expect(isLoopbackOrPrivateBaseUrl('http://[::ffff:1.1.1.1]:8888/v1')).toBe(false);
  });

  it('rejects 307/308 redirects on OpenAiApiTranscriber and testEndpoint with zero second-hop requests', async () => {
    const wavPath = path.join(tmpRoot, 'redirect-probe.wav');
    fs.writeFileSync(wavPath, makeWav(1));
    const fetchCalls: string[] = [];
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      fetchCalls.push(String(url));
      expect(init?.redirect).toBe('manual');
      return new Response(null, {
        status: 307,
        headers: { location: 'https://evil.public.example/steal-audio' }
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const transcriber = new OpenAiApiTranscriber(() => ({
        enabled: true,
        baseUrl: 'http://127.0.0.1:8888/v1',
        apiKey: '',
        model: 'whisper-1',
        language: 'zh'
      }));
      const res = await transcriber.transcribe(wavPath);
      expect(res.ok).toBe(false);
      expect(fetchCalls).toHaveLength(1);

      const settings = structuredClone(DEFAULT_STUDYDESK_SETTINGS);
      const testRes = await testOpenAiEndpoint(settings, 'asr', {
        baseUrl: 'http://127.0.0.1:8888/v1',
        model: 'whisper-1'
      });
      expect(testRes.ok).toBe(false);
      expect(testRes.error).toContain('重定向');
      expect(fetchCalls).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
      fs.rmSync(wavPath, { force: true });
    }
  });

  it('allows keyless local ASR in testEndpoint (omitting Authorization) while rejecting public ASR and local LLM/Embedding without key', async () => {
    const seenHeaders: Array<string | undefined> = [];
    const server = http.createServer((req, res) => {
      seenHeaders.push(req.headers.authorization);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'whisper-1' }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    try {
      const settings = structuredClone(DEFAULT_STUDYDESK_SETTINGS);
      const localAsr = await testOpenAiEndpoint(settings, 'asr', {
        baseUrl: `http://127.0.0.1:${port}/v1`,
        model: 'whisper-1'
      });
      expect(localAsr.ok).toBe(true);
      expect(seenHeaders).toEqual([undefined]);

      const publicAsr = await testOpenAiEndpoint(settings, 'asr', {
        baseUrl: 'https://api.openai.com/v1',
        model: 'whisper-1'
      });
      expect(publicAsr.ok).toBe(false);
      expect(publicAsr.error).toContain('API Key');

      const localLlm = await testOpenAiEndpoint(settings, 'llm', {
        baseUrl: `http://127.0.0.1:${port}/v1`,
        model: 'gpt-4o-mini'
      });
      expect(localLlm.ok).toBe(false);

      const localEmb = await testOpenAiEndpoint(settings, 'embedding', {
        baseUrl: `http://127.0.0.1:${port}/v1`,
        model: 'text-embedding-3-small'
      });
      expect(localEmb.ok).toBe(false);
    } finally {
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    }
  });
});

describe('Astra R1 P1-1: session consistency, cross-midnight continuity, cancelled tombstone and failed preservation', () => {
  it('rejects cross-lesson sessionId replay, preserves cancelled tombstones, and keeps failed status on no-op replay', async () => {
    const f = makeFixture('p1-1-session');
    try {
      saveExtCard(f.store, 'p1_card', {
        course: COURSE_A,
        courseUrl: LESSON_A_URL,
        created: '2026-12-25T23:55:00.000+08:00'
      });
      saveExtCard(f.store, 'p2_card', {
        day: NEXT_DAY,
        course: COURSE_B,
        courseUrl: LESSON_B_URL,
        created: '2026-12-26T00:05:00.000+08:00'
      });
      saveExtCard(f.store, 'far_next_day_card', {
        day: NEXT_DAY,
        course: COURSE_A,
        courseUrl: LESSON_A_URL,
        created: '2026-12-26T18:00:00.000+08:00'
      });
      saveExtCard(f.store, 'midnight_card', {
        day: NEXT_DAY,
        course: COURSE_A,
        courseUrl: LESSON_A_URL,
        created: '2026-12-26T00:08:00.000+08:00'
      });
      saveExtCard(f.store, 'third_day_card', {
        day: THIRD_DAY,
        course: COURSE_A,
        courseUrl: LESSON_A_URL,
        created: '2026-12-28T10:00:00.000+08:00'
      });

      const first = f.service.promoteManualSession({
        source: 'extension',
        kind: 'web_distill',
        sessionId: 'sess-p1',
        day: DAY,
        course: COURSE_A,
        courseUrl: LESSON_A_URL,
        cardIds: ['p1_card']
      });
      expect(first.ok).toBe(true);
      const taskId = first.task!.id;

      // Cross-lesson replay with same sessionId must be rejected.
      const crossLesson = f.service.promoteManualSession({
        source: 'extension',
        kind: 'web_distill',
        sessionId: 'sess-p1',
        day: NEXT_DAY,
        course: COURSE_B,
        courseUrl: LESSON_B_URL,
        cardIds: ['p2_card']
      });
      expect(crossLesson.ok).toBe(false);
      expect(f.tasks.getTask(taskId)?.sourceUrl).toBe(canonicalizeLessonUrl(LESSON_A_URL));
      expect(f.tasks.getTask(taskId)?.cardIds).toEqual(['p1_card']);

      // Unproven far-apart next-day card (>6h gap) and 3rd-day card must be rejected.
      const farReplay = f.service.promoteManualSession({
        source: 'extension',
        kind: 'web_distill',
        sessionId: 'sess-p1',
        day: DAY,
        course: COURSE_A,
        courseUrl: LESSON_A_URL,
        cardIds: ['p1_card', 'far_next_day_card', 'third_day_card']
      });
      expect(farReplay.ok).toBe(true);
      expect(farReplay.rejectedCardIds).toContain('far_next_day_card');
      expect(farReplay.rejectedCardIds).toContain('third_day_card');
      expect(farReplay.task?.cardIds).toEqual(['p1_card']);

      // Continuous cross-midnight card (13 minutes later) IS accepted.
      const midnightReplay = f.service.promoteManualSession({
        source: 'extension',
        kind: 'web_distill',
        sessionId: 'sess-p1',
        day: DAY,
        course: COURSE_A,
        courseUrl: LESSON_A_URL,
        cardIds: ['p1_card', 'midnight_card']
      });
      expect(midnightReplay.ok).toBe(true);
      expect(midnightReplay.task?.cardIds).toEqual(['p1_card', 'midnight_card']);

      // Failed task replayed with no new material must STAY failed.
      f.tasks.updateTask({ id: taskId, status: 'failed', error: 'ASR error' });
      const noopReplay = f.service.promoteManualSession({
        source: 'extension',
        kind: 'web_distill',
        sessionId: 'sess-p1',
        day: DAY,
        course: COURSE_A,
        courseUrl: LESSON_A_URL,
        cardIds: ['p1_card', 'midnight_card']
      });
      expect(noopReplay.ok).toBe(true);
      expect(noopReplay.task?.status).toBe('failed');

      // Cancelled tombstone must reject replay and never create a duplicate task.
      f.tasks.updateTask({ id: taskId, status: 'cancelled' });
      const countBefore = f.tasks.listTasks().length;
      const cancelledReplay = f.service.promoteManualSession({
        source: 'extension',
        kind: 'web_distill',
        sessionId: 'sess-p1',
        day: DAY,
        course: COURSE_A,
        courseUrl: LESSON_A_URL,
        cardIds: ['p1_card']
      });
      expect(cancelledReplay.ok).toBe(false);
      expect(f.tasks.listTasks()).toHaveLength(countBefore);
    } finally {
      await f.close();
    }
  });
});

describe('Astra R1 P1-2: wall-clock audio duration vs playback-rate video timeline span', () => {
  it('keeps wall-clock 30s separate from 2x video span [10, 70] in offscreen meta, promote, and offline ASR remapping', async () => {
    const req = createRequire(import.meta.url);
    const offscreenMod = req(OFFSCREEN_SOURCE) as {
      buildUploadMeta: (
        baseMeta: Record<string, unknown>,
        wallClockMs: number,
        clockPatch?: Record<string, unknown> | null
      ) => Record<string, unknown>;
    };
    const meta = offscreenMod.buildUploadMeta(
      {
        url: LESSON_A_URL,
        title: COURSE_A,
        kind: 'web_distill',
        track: 'distill',
        audioOnly: true,
        hasImage: false,
        sessionId: 'sess-2x'
      },
      30_000,
      { videoStartSeconds: 10, videoEndSeconds: 70, playbackRate: 2 }
    );
    expect(meta.durationMs).toBe(30_000);
    expect(meta.audioDurationSeconds).toBe(30);
    expect(meta.videoStartSeconds).toBe(10);
    expect(meta.videoEndSeconds).toBe(70);
    expect(meta.videoSpanSeconds).toBe(60);
    expect(meta.playbackRate).toBe(2);

    const f = makeFixture('p1-2-rate');
    try {
      const rel = f.store.writeAudio(DAY, 'rate_audio', makeWav(1), 'wav');
      saveExtCard(f.store, 'rate_audio', {
        taskId: null,
        audio: rel,
        audioOnly: true,
        hasImage: false,
        audioWindowStart: 10,
        audioDurationSeconds: 30,
        anchorSeconds: 70
      });
      fs.writeFileSync(
        `${f.store.resolveAsset(rel)}.meta.json`,
        JSON.stringify({
          version: 1,
          taskId: '',
          cardId: 'rate_audio',
          sessionId: 'sess-2x',
          captureKind: 'web_distill',
          playbackRate: 2,
          rawDurationSeconds: 30,
          videoStartSeconds: 10,
          videoEndSeconds: 70,
          normalized: false
        }),
        'utf8'
      );

      const promoted = f.service.promoteManualSession({
        source: 'extension',
        kind: 'web_distill',
        sessionId: 'sess-2x',
        day: DAY,
        course: COURSE_A,
        courseUrl: LESSON_A_URL,
        cardIds: [],
        audioCardIds: ['rate_audio'],
        audioDurationSeconds: 30
      });
      expect(promoted.ok).toBe(true);
      expect(promoted.task?.audioRecordedSeconds).toBe(30);
      const chunk = f.tasks.listAudioChunks(promoted.task!.id)[0]!;
      expect(chunk.startSec).toBe(10);
      expect(chunk.endSec).toBe(70);
      expect(chunk.playbackRate).toBe(2);

      // Item 310: offline ASR restores 2× audio to 1× via ffmpeg atempo before
      // recognition, so the recognizer's own 15s timestamp is already in video
      // seconds and must NOT be multiplied by 2 again.
      f.setTranscriber({
        name: 'whisper-cli',
        detail: 'whisper-cli · test',
        transcribe: async () => ({
          ok: true,
          segments: [{ time: 15, text: '二倍速口述内容' }],
          engine: 'whisper-cli',
          detail: 'whisper-cli · test'
        })
      });
      const asr = await f.service.runOfflineAsr(promoted.task!.id);
      expect(asr.ok).toBe(true);
      const updatedCard = f.store.readCardWithMeta('rate_audio');
      expect(updatedCard?.transcript[0]?.time).toBe(15);
      expect(updatedCard?.audioDurationSeconds).toBe(30);
      expect(f.tasks.getTask(promoted.task!.id)?.audioRecordedSeconds).toBe(30);
    } finally {
      await f.close();
    }
  });
});

describe('Astra R1 P1-3: card transcription generation fence & pending truncated captions', () => {
  it('prevents stale background failure/completion from overwriting newer manual retry and keeps pending captions pending', async () => {
    const f = makeFixture('p1-3-fence');
    try {
      const rel = f.store.writeAudio(DAY, 'race_card', makeWav(1), 'wav');
      saveExtCard(f.store, 'race_card', {
        taskId: null,
        audio: rel,
        audioOnly: true,
        hasImage: false,
        audioDurationSeconds: 5,
        transcript: [{ time: 0, text: '截断字幕片段' }],
        transcriptSource: 'captions-truncated',
        transcriptStatus: 'pending'
      });

      const promoted = f.service.promoteManualSession({
        source: 'extension',
        kind: 'web_distill',
        sessionId: 'sess-p1-3',
        day: DAY,
        course: COURSE_A,
        courseUrl: LESSON_A_URL,
        cardIds: [],
        audioCardIds: ['race_card']
      });
      expect(promoted.ok).toBe(true);
      // Truncated captions with transcriptStatus='pending' must stay pending, not ok!
      expect(f.tasks.listAudioChunks(promoted.task!.id)[0]?.status).toBe('pending');

      // Start an older retryCardTranscribe (gen 1) that hangs until manual offline ASR (gen 2) finishes.
      let releaseOld!: () => void;
      const oldPromise = retryCardTranscribe(
        {
          store: f.store,
          transcriber: {
            name: 'whisper-cli',
            detail: 'old',
            transcribe: async () => {
              await new Promise<void>((resolve) => {
                releaseOld = resolve;
              });
              return { ok: false, error: 'stale background failure' };
            }
          }
        },
        'race_card'
      );
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Newer runOfflineAsr takes gen 2 and succeeds with fresh transcript.
      f.setTranscriber({
        name: 'openai-api',
        detail: 'openai-api · whisper-1',
        transcribe: async () => ({
          ok: true,
          segments: [{ time: 1, text: '新版手动转写结果' }],
          engine: 'openai-api',
          detail: 'openai-api · whisper-1'
        })
      });
      const newer = await f.service.runOfflineAsr(promoted.task!.id);
      expect(newer.ok).toBe(true);
      expect(f.store.readCard(DAY, 'race_card')?.transcriptStatus).toBe('ok');
      expect(f.store.readCard(DAY, 'race_card')?.transcript[0]?.text).toBe('新版手动转写结果');

      // Now release stale gen 1 failure -> must NOT clobber gen 2!
      releaseOld();
      await oldPromise;
      expect(f.store.readCard(DAY, 'race_card')?.transcriptStatus).toBe('ok');
      expect(f.store.readCard(DAY, 'race_card')?.transcript[0]?.text).toBe('新版手动转写结果');

      // Direct fence monotonicity sanity check.
      const g1 = beginCardTranscribe('fence_test');
      const g2 = beginCardTranscribe('fence_test');
      expect(isCurrentCardTranscribe('fence_test', g1)).toBe(false);
      expect(isCurrentCardTranscribe('fence_test', g2)).toBe(true);
    } finally {
      await f.close();
    }
  });
});

describe('Astra R1 P1-4: truthful executed engine reporting and fallback disclosure', () => {
  it('reports actual executed whisper-cli and discloses fallback when macos-speech is unavailable', async () => {
    const f = makeFixture('p1-4-fallback', 'macos-speech');
    try {
      const task = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        status: 'ready_for_agent',
        title: 'Fallback Test',
        asrProvider: 'macos-speech',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      const rel = f.store.writeAudio(DAY, 'fb_card', makeWav(1), 'wav');
      saveExtCard(f.store, 'fb_card', {
        taskId: task.id,
        audio: rel,
        audioOnly: true,
        hasImage: false,
        audioDurationSeconds: 1
      });
      f.tasks.recordAudioChunk({
        taskId: task.id,
        cardId: 'fb_card',
        chunkIndex: 0,
        chunkSeq: null,
        captureSessionId: 'fb',
        audioRelPath: rel,
        startSec: 0,
        endSec: 1,
        asrProvider: 'macos-speech',
        status: 'pending',
        segments: [],
        source: 'extension-audio'
      });

      // Transcriber actually falls back to whisper-cli even though macos-speech was requested.
      f.setTranscriber({
        name: 'whisper-cli',
        detail: 'whisper-cli · ggml-large.bin',
        transcribe: async () => ({
          ok: true,
          segments: [{ time: 0, text: '回退后的 Whisper 原话' }],
          engine: 'whisper-cli',
          detail: 'whisper-cli · ggml-large.bin'
        })
      });

      const res = await f.service.runOfflineAsr(task.id);
      expect(res.ok).toBe(true);
      expect(res.usedProvider).toBe('local-whisper');
      expect(res.usedProviderLabel).toContain('Whisper');
      expect(res.usedProviderLabel).toContain('回退');
      expect(res.message).toContain('回退');
      expect(f.tasks.getTask(task.id)?.asrProvider).toBe('macos-speech');
      expect(f.tasks.listAudioChunks(task.id)[0]?.asrProvider).toBe('macos-speech');
      expect(f.store.readCardWithMeta('fb_card')?.transcriptSource).toBe('local-whisper');

      // Also verify createTranscriber respects explicit env override.
      const envOverridden = createTranscriber({
        helperPath: '/nonexistent/helper',
        platform: 'linux',
        env: { STUDYDESK_TRANSCRIBER: 'openai-api' },
        getSettings: () => structuredClone(DEFAULT_STUDYDESK_SETTINGS)
      });
      expect(envOverridden.kind).toBe('openai-api');
    } finally {
      await f.close();
    }
  });
});

describe('Astra R1 P1-6: image IPC magic bytes, real decode and size cap', () => {
  it('rejects text-as-PNG ("Hello"), mismatched MIME, truncated JPEG, and oversized payloads before touching disk/DB', async () => {
    const f = makeFixture('p1-6-image');
    try {
      expect(parseInlineImageDataUrl('data:image/png;base64,SGVsbG8=').ok).toBe(false);
      // Valid PNG bytes misdeclared as JPEG -> rejected!
      expect(parseInlineImageDataUrl(`data:image/jpeg;base64,${TINY_PNG_BASE64}`).ok).toBe(false);
      // Truncated JPEG header -> rejected!
      const badJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64');
      expect(parseInlineImageDataUrl(`data:image/jpeg;base64,${badJpeg}`).ok).toBe(false);
      // Oversized raw string rejected before decode!
      const hugeRaw = `data:image/png;base64,${'A'.repeat(Math.ceil(MAX_IPC_IMAGE_BYTES / 3) * 4 + 1024)}`;
      expect(parseInlineImageDataUrl(hugeRaw).ok).toBe(false);

      const inlineRes = handleCardInsertInlineImage(
        {
          store: f.store,
          getDefaultDay: () => DAY,
          getCourseState: () => ({ url: LESSON_A_URL, title: COURSE_A }),
          getPlayback: () => ({ found: true, currentTime: 10, duration: 100 }),
          emit: () => undefined
        },
        { dataUrl: 'data:image/png;base64,SGVsbG8=' }
      );
      expect(inlineRes.ok).toBe(false);
      expect(f.store.listAllWithMeta()).toHaveLength(0);
    } finally {
      await f.close();
    }
  });
});

describe('Astra R1 P1-10: cross-day task frame deletion and addFrame count accuracy', () => {
  it('deletes a next-day frame belonging to a previous-day task and counts cross-day frames in handleTasksAddFrame', async () => {
    const f = makeFixture('p1-10-cross-day');
    try {
      const task = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        status: 'ready_for_agent',
        title: '跨午夜课程',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY,
        cardIds: ['day1_frame', 'day2_frame'],
        frameCount: 2
      });
      saveExtCard(f.store, 'day1_frame', { day: DAY, taskId: task.id, anchorSeconds: 10 });
      saveExtCard(f.store, 'day2_frame', { day: NEXT_DAY, taskId: task.id, anchorSeconds: 20 });

      // Add a new frame -> totalFrames must count both day1 and day2 frames (3 total)!
      const added = handleTasksAddFrame(
        { store: f.store, tasks: f.tasks, emit: () => undefined },
        {
          taskId: task.id,
          dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}`,
          anchorSeconds: 30,
          note: '跨日补帧'
        }
      );
      expect(added.ok).toBe(true);
      expect(added.totalFrames).toBe(3);

      // Delete the NEXT_DAY frame using task (whose task.day is DAY) -> must succeed!
      const deleted = deleteTaskFrame({ store: f.store, tasks: f.tasks }, task.id, 'day2_frame');
      expect(deleted.ok).toBe(true);
      expect(deleted.remainingFrames).toBe(2);
      expect(f.store.readCard(NEXT_DAY, 'day2_frame')).toBeNull();
      expect(f.tasks.getTask(task.id)?.cardIds).not.toContain('day2_frame');
      expect(f.tasks.getTask(task.id)?.frameCount).toBe(2);
    } finally {
      await f.close();
    }
  });
});
