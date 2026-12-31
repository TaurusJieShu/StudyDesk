import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AnnotationStore } from '../../src/core/annotationStore';
import type { PluginKernelContext, TranscriberLike } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry, type EnumerableRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import { packIdFor, taskPackIdFor } from '../../src/entities/vpm/pack';
import {
  ASR_CHUNK_LIMITS,
  mergeChunkTranscripts,
  runLocalVideoSplit
} from '../../src/plugins/video-distill/localSplit';
import {
  VideoDistillServiceImpl,
  type VideoDistillServiceOptions
} from '../../src/plugins/video-distill/service';
import { DistillPipelineService } from '../../src/plugins/video-distill/pipelineService';
import { createVideoDistillRoutes } from '../../src/plugins/video-distill/routes';
import {
  defaultDraftsDir,
  privateDraftLatestMetaPath,
  boundDraftVersionPath
} from '../../src/plugins/video-distill/aiDraft';
import {
  createTranscriber,
  OpenAiApiTranscriber,
  parseOpenAiTranscriptionBody
} from '../../src/main/transcriber';
import {
  createMainPipelineEngine,
  type MainPipelineEngineDeps
} from '../../src/main/pipelineEngine';
import { DEFAULT_STUDYDESK_SETTINGS } from '../../src/shared/settings';
import type { WebAutoCaptureState } from '../../src/shared/webOps';
import type { DistillTask } from '../../src/shared/tasks';

const DAY = '2026-12-24';

let tmpRoot: string;
let threeChunkVideoPath: string;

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

function makeWav(seconds: number, sampleRate = 16_000): Buffer {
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
  for (let index = 0; index < sampleCount; index += 1) {
    const sample = Math.round(Math.sin((index / sampleRate) * Math.PI * 2 * 440) * 12_000);
    buffer.writeInt16LE(sample, 44 + index * 2);
  }
  return buffer;
}

function runFfmpeg(args: string[]): void {
  const result = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    encoding: 'utf8',
    timeout: 30_000
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `ffmpeg fixture failed: ${result.error?.message ?? String(result.stderr).slice(0, 400)}`
    );
  }
}

function listFilesRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full));
    else out.push(full);
  }
  return out;
}

function captureFrameSequence(
  frames: Array<{ png: Buffer; anchorSeconds: number; url?: string; durationSeconds?: number }>
): () => Promise<{
  png: Buffer;
  anchorSeconds: number;
  durationSeconds: number;
  title: string;
  url: string;
  paused: boolean;
  captureSource: 'video-canvas';
  playbackRate: number;
  seeking: boolean;
  readyState: number;
}> {
  let cursor = 0;
  return async () => {
    const entry = frames[Math.min(cursor, frames.length - 1)]!;
    cursor += 1;
    return {
      png: entry.png,
      anchorSeconds: entry.anchorSeconds,
      durationSeconds: entry.durationSeconds ?? 60,
      title: 'v071 测试',
      url: entry.url ?? 'http://127.0.0.1:9/v071.html',
      paused: false,
      captureSource: 'video-canvas',
      playbackRate: 1,
      seeking: false,
      readyState: 4
    };
  };
}

interface FixtureOptions {
  transcribe?: TranscriberLike['transcribe'];
  transcriber?: TranscriberLike;
  service?: Partial<VideoDistillServiceOptions>;
  scenePollMs?: number;
  day?: string;
}

interface Fixture {
  root: string;
  vaultRoot: string;
  store: StudyStore;
  tasks: TaskStore;
  annotations: AnnotationStore;
  events: EventBus;
  routes: PluginRouteRegistry;
  service: VideoDistillServiceImpl;
  ctx: PluginKernelContext;
  transcribeCalls: Array<{ wavPath: string; context?: unknown }>;
  setDay: (day: string) => void;
}

function setupFixture(name: string, options: FixtureOptions = {}): Fixture {
  const root = path.join(tmpRoot, name);
  const vaultRoot = path.join(root, 'vault');
  fs.mkdirSync(vaultRoot, { recursive: true });
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const events = new EventBus();
  const routes = new PluginRouteRegistry();
  const transcribeCalls: Array<{ wavPath: string; context?: unknown }> = [];
  const transcriber: TranscriberLike =
    options.transcriber ??
    ({
      name: 'whisper-cli',
      detail: 'whisper-cli · ggml-test.bin',
      transcribe: async (wavPath, context) => {
        transcribeCalls.push({ wavPath, context });
        if (options.transcribe) return options.transcribe(wavPath, context);
        return {
          ok: true,
          segments: [{ time: 0, text: '转写句子' }],
          engine: 'whisper-cli',
          detail: 'whisper-cli · ggml-test.bin'
        };
      }
    } as TranscriberLike);
  let currentDay = options.day ?? DAY;
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot,
    store,
    tasks,
    annotations,
    transcriber,
    events,
    routes,
    getDay: () => currentDay,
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
    scenePollMs: options.scenePollMs ?? 20,
    ...options.service
  });
  service.setContext(ctx);
  return {
    root,
    vaultRoot,
    store,
    tasks,
    annotations,
    events,
    routes,
    service,
    ctx,
    transcribeCalls,
    setDay: (day: string) => {
      currentDay = day;
    }
  };
}

async function closeFixture(fixture: Fixture): Promise<void> {
  await fixture.service.dispose().catch(() => undefined);
  fixture.tasks.close();
  fixture.annotations.close();
  fixture.store.close();
}

async function waitForTask(
  tasks: TaskStore,
  id: string,
  predicate: (task: DistillTask) => boolean,
  timeoutMs = 20_000
): Promise<DistillTask> {
  const deadline = Date.now() + timeoutMs;
  let last: DistillTask | null = null;
  while (Date.now() < deadline) {
    last = tasks.getTask(id);
    if (last && predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(
    `task ${id} not ready in ${timeoutMs}ms: status=${last?.status ?? 'missing'} progress=${last?.progress ?? -1} error=${last?.error ?? ''}`
  );
}

async function startJsonServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) => void
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      handler(req, res, Buffer.concat(chunks));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
}

async function startRouteServer(registry: EnumerableRouteRegistry): Promise<{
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
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-v071-media-unit-'));
  threeChunkVideoPath = path.join(tmpRoot, 'three-chunk.mp4');
  runFfmpeg([
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=160x90:rate=4:duration=2.5',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=16000:duration=2.5',
    '-c:v',
    'mpeg4',
    '-q:v',
    '8',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-shortest',
    threeChunkVideoPath
  ]);
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('v0.7.1 R2 persistence ACK decoupled from slow ASR', () => {
  it('acks chunk 1 in <200ms with a 5s ASR, still accepts final chunk 2 after stop, and stores each chunk exactly once', async () => {
    let asrCalls = 0;
    const fixture = setupFixture('r2-decoupled', {
      transcribe: async () => {
        asrCalls += 1;
        const call = asrCalls;
        if (call === 1) await new Promise((resolve) => setTimeout(resolve, 5000));
        return {
          ok: true,
          segments: [{ time: 0, text: call === 1 ? '前一块慢转写' : '末片十八秒转写' }],
          engine: 'whisper-cli',
          detail: 'whisper-cli · ggml-test.bin'
        };
      }
    });
    try {
      const url = 'http://127.0.0.1:9/r2.html';
      const seq = captureFrameSequence([{ png: makePng(10, 20, 30), anchorSeconds: 0, url }]);
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: 'R2 慢识别',
          course: 'R2 课程',
          lesson: '第 1 讲',
          detectionMode: 'scene',
          captureAudio: true
        },
        seq
      );
      const taskId = started.task!.id;
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1);

      const firstStartedAt = Date.now();
      const first = await fixture.service.ingestAudioChunk({
        taskId,
        wav: makeWav(2),
        durationSeconds: 2,
        windowEndSeconds: 10,
        sampleRate: 16_000,
        videoStartSeconds: 0,
        videoEndSeconds: 10,
        chunkSeq: 1
      });
      const firstElapsedMs = Date.now() - firstStartedAt;
      expect(firstElapsedMs).toBeLessThan(200);
      expect(first.ok).toBe(true);
      expect(first.persisted).toBe(true);
      expect(first.cardId).toBeTruthy();
      // The 5s ASR has not finished: the ACK only confirms durable persistence.
      expect(first.segments).toBe(0);
      expect(fixture.tasks.listAudioChunks(taskId)).toHaveLength(1);

      const stopStartedAt = Date.now();
      const stopped = await fixture.service.stopWebDistill();
      expect(Date.now() - stopStartedAt).toBeLessThan(150);
      expect(stopped).toEqual({ ok: true, stoppedTaskId: taskId });
      // The session is finalizing while chunk 1's ASR is still running.
      expect(fixture.tasks.getTask(taskId)?.status).toBe('preparing');
      expect(fixture.service.getAutoCaptureState().active).toBe(false);

      const second = await fixture.service.ingestAudioChunk({
        taskId,
        wav: makeWav(2),
        durationSeconds: 2,
        windowEndSeconds: 28,
        sampleRate: 16_000,
        videoStartSeconds: 10,
        videoEndSeconds: 28,
        chunkSeq: 2,
        final: true
      });
      expect(second.ok).toBe(true);
      expect(second.persisted).toBe(true);
      expect(second.cardId).toBeTruthy();
      expect(second.cardId).not.toBe(first.cardId);
      expect(second.audioSeconds).toBe(4);

      // A repeated final flush is acked idempotently and never stored twice.
      const duplicate = await fixture.service.ingestAudioChunk({
        taskId,
        wav: makeWav(2),
        durationSeconds: 2,
        windowEndSeconds: 28,
        sampleRate: 16_000,
        videoStartSeconds: 10,
        videoEndSeconds: 28,
        chunkSeq: 2,
        final: true
      });
      expect(duplicate.ok).toBe(true);
      expect(duplicate.persisted).toBe(true);
      expect(duplicate.segments).toBe(0);

      await fixture.service.waitForSessionAudioDrain(taskId, 15_000);
      const task = await waitForTask(
        fixture.tasks,
        taskId,
        (item) => item.status === 'ready_for_agent',
        5000
      );
      expect(task.status).toBe('ready_for_agent');
      expect(task.progress).toBe(100);
      expect(task.segmentCount).toBe(2);
      expect(task.failedAudioChunks).toBe(0);
      expect(task.pendingAudioChunks).toBe(0);
      expect(task.audioChunkCount).toBe(2);

      const rows = fixture.tasks.listAudioChunks(taskId);
      expect(rows.map((row) => row.chunkSeq)).toEqual([1, 2]);
      expect(rows.every((row) => row.status === 'ok')).toBe(true);
      expect(rows.every((row) => row.segments.length === 1)).toBe(true);
      expect(new Set(rows.map((row) => row.cardId)).size).toBe(2);
      expect(fixture.transcribeCalls).toHaveLength(2);
      const wavs = fs
        .readdirSync(path.join(fixture.store.root, 'audio', DAY))
        .filter((name) => name.endsWith('.wav'));
      expect(wavs).toHaveLength(2);
      for (const row of rows) {
        expect(fixture.store.readCardWithMeta(row.cardId)?.transcript).toHaveLength(1);
      }
    } finally {
      await closeFixture(fixture);
    }
  }, 60_000);
});

describe('v0.7.1 R5 immutable AI draft versions and expectedDraftHash publishing', () => {
  it('rejects a stale expectedDraftHash (no Vault writes) and publishes the reviewed snapshot once the hash matches', async () => {
    let generated = 0;
    const fixture = setupFixture('r5-immutable-drafts', {
      service: {
        generateAiDraft: async (task) => {
          generated += 1;
          return {
            ok: true,
            taskId: task.id,
            draftMarkdown:
              generated === 1 ? '# 草稿 A\n\n- 第一版要点' : '# 草稿 B\n\n- 第二版要点',
            model: 'mock-llm',
            chars: 20
          };
        }
      }
    });
    fixture.routes.registerRoute(
      'video-distill',
      createVideoDistillRoutes(fixture.service, fixture.ctx)
    );
    const server = await startRouteServer(fixture.routes);
    try {
      const task = fixture.tasks.createTask({
        kind: 'manual_notes',
        status: 'ready_for_agent',
        title: 'R5 草稿任务',
        subject: '数据结构',
        course: '数据结构课程',
        lesson: '第 1 讲',
        day: DAY
      });
      const draftsDir = defaultDraftsDir(fixture.store.root);

      const genA = await fixture.service.generateAiDraft(task.id);
      expect(genA.ok).toBe(true);
      expect(genA.draftHash).toMatch(/^[a-f0-9]{64}$/);
      expect(genA.draftPath).toBe(boundDraftVersionPath(draftsDir, task.id, genA.draftId!));
      expect(fs.existsSync(genA.draftPath!)).toBe(true);

      const genB = await fixture.service.generateAiDraft(task.id);
      expect(genB.ok).toBe(true);
      expect(genB.draftHash).toMatch(/^[a-f0-9]{64}$/);
      expect(genB.draftHash).not.toBe(genA.draftHash);
      expect(genB.draftPath).not.toBe(genA.draftPath);
      // Both immutable snapshots are kept; the latest pointer moves to B.
      expect(fs.existsSync(genA.draftPath!)).toBe(true);
      expect(fs.existsSync(genB.draftPath!)).toBe(true);
      const latest = JSON.parse(
        fs.readFileSync(privateDraftLatestMetaPath(draftsDir, task.id), 'utf8')
      ) as { draftHash: string; draftPath: string; model: string; createdAt: string };
      expect(latest.draftHash).toBe(genB.draftHash);
      expect(latest.draftPath).toBe(genB.draftPath);
      expect(latest.model).toBe('mock-llm');
      expect(latest.createdAt).toBeTruthy();

      const read = await fixture.service.readAiDraft(task.id);
      expect(read).toMatchObject({
        ok: true,
        draftHash: genB.draftHash,
        draftMarkdown: '# 草稿 B\n\n- 第二版要点'
      });

      const stale = await fixture.service.publishAiDraft({
        taskId: task.id,
        expectedDraftId: genA.draftId,
        expectedDraftHash: genA.draftHash
      });
      expect(stale.ok).toBe(false);
      expect(stale.staleDraft).toBe(true);
      expect(stale.draftHash).toBe(genB.draftHash);
      expect(stale.draftMarkdown).toBe('# 草稿 B\n\n- 第二版要点');
      expect(stale.error).toBe(
        '该任务的 AI 草稿已被重新生成，请先重新预览最新版本后再确认存入 Vault。'
      );
      expect(listFilesRecursive(fixture.vaultRoot)).toEqual([]);

      const staleRoute = await fetch(
        `${server.url}/api/tasks/${encodeURIComponent(task.id)}/ai-draft/publish`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ expectedDraftHash: genA.draftHash, expectedDraftId: genA.draftId })
        }
      );
      expect(staleRoute.status).toBe(409);
      const staleBody = (await staleRoute.json()) as { staleDraft?: boolean; draftHash?: string };
      expect(staleBody.staleDraft).toBe(true);
      expect(staleBody.draftHash).toBe(genB.draftHash);
      expect(listFilesRecursive(fixture.vaultRoot)).toEqual([]);

      const published = await fixture.service.publishAiDraft({
        taskId: task.id,
        expectedDraftId: genB.draftId,
        expectedDraftHash: genB.draftHash
      });
      expect(published.ok).toBe(true);
      expect(published.publishedToVault).toBe(true);
      expect(published.draftHash).toBe(genB.draftHash);
      const content = fs.readFileSync(
        path.join(fixture.vaultRoot, ...published.relPath!.split('/')),
        'utf8'
      );
      expect(content).toContain('# 草稿 B');
      expect(content).toContain('第二版要点');
      expect(content).not.toContain('草稿 A');
    } finally {
      await server.close();
      await closeFixture(fixture);
    }
  });
});

describe('v0.7.1 N02 task-owned audio chunks isolate offline ASR', () => {
  it.each(['macos-speech', 'local-whisper'] as const)(
    'keeps %s offline retries and pipeline transcribe local until an explicit remote override',
    async (lockedProvider) => {
      const settings = structuredClone(DEFAULT_STUDYDESK_SETTINGS);
      settings.asr.provider = 'openai-api';
      settings.asr.openai = {
        enabled: true,
        baseUrl: 'https://asr.example.invalid/v1',
        apiKey: 'test-key',
        model: 'test'
      };
      const fetchMock = vi.fn(async () => Response.json({ text: 'remote transcript' }));
      vi.stubGlobal('fetch', fetchMock);
      const transcriber = createTranscriber({
        helperPath: path.join(tmpRoot, 'absent-speech'),
        platform: 'darwin',
        osRelease: '24.6.0',
        env: { PATH: '' },
        appDataDir: tmpRoot,
        resourcesDir: tmpRoot,
        getSettings: () => settings
      });
      const fixture = setupFixture(`locked-real-transcriber-${lockedProvider}`, {
        transcriber,
        service: { getDefaultAsrProvider: () => 'openai-api' }
      });
      try {
        const url = 'http://127.0.0.1:9/locked.html';
        const started = await fixture.service.startWebDistill(
          {
            mode: 'auto_capture',
            url,
            title: 'locked',
            course: 'course',
            lesson: 'lesson',
            detectionMode: 'scene',
            captureAudio: true,
            asrMode: 'offline',
            asrProvider: lockedProvider
          } as Parameters<VideoDistillServiceImpl['startWebDistill']>[0],
          captureFrameSequence([{ png: makePng(1, 2, 3), anchorSeconds: 0, url }])
        );
        const id = started.task!.id;
        await waitForTask(fixture.tasks, id, (task) => task.frameCount >= 1);
        expect(
          (
            await fixture.service.ingestAudioChunk({
              taskId: id,
              wav: makeWav(2),
              durationSeconds: 2,
              windowEndSeconds: 8,
              sampleRate: 16_000,
              videoStartSeconds: 0,
              videoEndSeconds: 8,
              chunkSeq: 1
            })
          ).ok
        ).toBe(true);
        await fixture.service.stopWebDistill();
        expect(fixture.tasks.getTask(id)?.asrProvider).toBe(lockedProvider);
        expect(fixture.tasks.listAudioChunks(id)[0]?.asrProvider).toBe(lockedProvider);
        const row = fixture.tasks.listAudioChunks(id)[0]!;
        fixture.tasks.updateAudioChunk(row.id, { status: 'failed', asrProvider: 'openai-api' });
        await fixture.service.runOfflineAsr(id);
        expect(fetchMock).toHaveBeenCalledTimes(0);
        fixture.tasks.updateAudioChunk(row.id, { status: 'failed', asrProvider: 'openai-api' });
        const engine = createMainPipelineEngine({
          getService: () => fixture.service,
          getTask: (taskId: string) => fixture.tasks.getTask(taskId),
          getSettings: () => settings,
          notesVault: {}
        } as MainPipelineEngineDeps);
        const pipeline = new DistillPipelineService({
          storePath: path.join(fixture.root, 'pipeline.json'),
          engine
        });
        const step = pipeline as unknown as {
          runTranscribeStep: (run: { taskId: string }, task: DistillTask) => Promise<unknown>;
        };
        await expect(
          step.runTranscribeStep({ taskId: id }, fixture.tasks.getTask(id)!)
        ).rejects.toThrow();
        pipeline.dispose();
        expect(fetchMock).toHaveBeenCalledTimes(0);
        expect(
          (await fixture.service.runOfflineAsr(id, { overrideProvider: 'openai-api' })).ok
        ).toBe(false);
        expect(fetchMock).toHaveBeenCalledTimes(0);
        await fixture.service.runOfflineAsr(id, { allowRemoteOverride: true });
        expect(fetchMock).toHaveBeenCalledTimes(0);
        expect(fixture.tasks.getTask(id)?.asrProvider).toBe(lockedProvider);
        const result = await fixture.service.runOfflineAsr(id, {
          overrideProvider: 'openai-api',
          allowRemoteOverride: true
        });
        expect(result.ok).toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(1);
      } finally {
        await closeFixture(fixture);
        vi.unstubAllGlobals();
      }
    }
  );

  it('only retries the task’s own chunks with the locked provider and never sends another task’s or a manual card’s audio', async () => {
    const fixture = setupFixture('n02-isolation');
    try {
      const url = 'http://127.0.0.1:9/n02.html';
      const startOfflineTask = async (
        asrProvider: 'local-whisper' | 'openai-api'
      ): Promise<string> => {
        const seq = captureFrameSequence([{ png: makePng(11, 22, 33), anchorSeconds: 0, url }]);
        const started = await fixture.service.startWebDistill(
          {
            mode: 'auto_capture',
            url,
            title: `N02 ${asrProvider}`,
            course: 'N02 课程',
            lesson: '第 1 讲',
            detectionMode: 'scene',
            captureAudio: true,
            asrMode: 'offline',
            asrProvider
          } as unknown as Parameters<VideoDistillServiceImpl['startWebDistill']>[0],
          seq
        );
        const taskId = started.task!.id;
        await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1);
        const ingested = await fixture.service.ingestAudioChunk({
          taskId,
          wav: makeWav(2),
          durationSeconds: 2,
          windowEndSeconds: 8,
          sampleRate: 16_000,
          videoStartSeconds: 0,
          videoEndSeconds: 8,
          chunkSeq: 1
        });
        expect(ingested.ok).toBe(true);
        await fixture.service.stopWebDistill();
        return taskId;
      };

      const taskA = await startOfflineTask('local-whisper');
      const taskB = await startOfflineTask('openai-api');

      // A foreground manual audio card on the same day/lesson must never be touched.
      const manualId = '20261224-093000-manual';
      const manualRel = fixture.store.writeAudio(DAY, manualId, makeWav(1), 'wav');
      fixture.store.saveCard({
        id: manualId,
        day: DAY,
        created: '2026-12-24T09:30:00+08:00',
        source: 'webview',
        track: 'manual',
        course: 'N02 课程',
        courseUrl: url,
        anchorSeconds: 0,
        audio: manualRel,
        transcript: [],
        note: '手动无转写卡',
        width: 32,
        height: 18,
        png: makePng(1, 2, 3)
      });

      const rowsA = fixture.tasks.listAudioChunks(taskA);
      const rowsB = fixture.tasks.listAudioChunks(taskB);
      expect(rowsA).toHaveLength(1);
      expect(rowsB).toHaveLength(1);
      expect(rowsA[0]!.taskId).toBe(taskA);
      expect(rowsA[0]!.asrProvider).toBe('local-whisper');
      expect(rowsB[0]!.asrProvider).toBe('openai-api');
      expect(rowsB[0]!.cardId).not.toBe(rowsA[0]!.cardId);
      expect(rowsB[0]!.cardId).not.toBe(manualId);

      const runB = await fixture.service.runOfflineAsr(taskB);
      expect(runB.ok).toBe(true);
      expect(fixture.transcribeCalls).toHaveLength(1);
      expect(fixture.transcribeCalls[0]?.wavPath).toBe(
        fixture.store.resolveAsset(rowsB[0]!.audioRelPath)
      );
      expect((fixture.transcribeCalls[0]?.context as { provider?: string })?.provider).toBe(
        'openai-api'
      );
      expect(fixture.tasks.listAudioChunks(taskB)[0]?.status).toBe('ok');
      expect(fixture.tasks.listAudioChunks(taskA)[0]?.status).toBe('pending');
      expect(fixture.tasks.getTask(taskA)?.pendingAudioChunks).toBe(1);
      expect(fixture.store.readCardWithMeta(rowsA[0]!.cardId)?.transcript).toEqual([]);
      expect(fixture.store.readCardWithMeta(manualId)?.transcript).toEqual([]);
      expect(fixture.store.readCardWithMeta(rowsB[0]!.cardId)?.transcript).toHaveLength(1);

      const runA = await fixture.service.runOfflineAsr(taskA);
      expect(runA.ok).toBe(true);
      expect(fixture.transcribeCalls).toHaveLength(2);
      expect(fixture.transcribeCalls[1]?.wavPath).toBe(
        fixture.store.resolveAsset(rowsA[0]!.audioRelPath)
      );
      expect((fixture.transcribeCalls[1]?.context as { provider?: string })?.provider).toBe(
        'local-whisper'
      );
      expect(fixture.store.readCardWithMeta(manualId)?.transcript).toEqual([]);
    } finally {
      await closeFixture(fixture);
    }
  }, 30_000);
});

describe('v0.7.1 A05/A09 chunk-level retry and merge for local video ASR', () => {
  it('keeps chunks 0 and 2 delivered when chunk 1 fails twice, then merges 0→1→2 and preserves adjacent repeats', async () => {
    let middleFailures = 0;
    const fixture = setupFixture('a05-chunk-retry', {
      transcribe: async (wavPath) => {
        const match = /asr-(?:chunk-)?(\d{3})\.wav$/.exec(wavPath);
        const index = match?.[1] ?? '000';
        if (index === '001' && middleFailures < 2) {
          middleFailures += 1;
          return { ok: false, error: 'middle chunk exploded' };
        }
        const table: Record<string, Array<{ time: number; text: string }>> = {
          '000': [
            { time: 0.1, text: '块0-A' },
            { time: 0.9, text: '边界句' }
          ],
          '001': [
            { time: 0, text: '边界句' },
            { time: 0.5, text: '块1-B' }
          ],
          '002': [{ time: 0.1, text: '块2-C' }]
        };
        return {
          ok: true,
          segments: table[index] ?? [{ time: 0, text: `块${index}` }],
          engine: 'whisper-cli',
          detail: 'whisper-cli · ggml-test.bin'
        };
      },
      service: {
        getDefaultAsrProvider: () => 'local-whisper'
      }
    });
    const originalMaxSeconds = ASR_CHUNK_LIMITS['local-whisper'].maxSeconds;
    ASR_CHUNK_LIMITS['local-whisper'].maxSeconds = 1;
    try {
      const sourceUrl = pathToFileURL(threeChunkVideoPath).href;
      const task = fixture.tasks.createTask({
        kind: 'local_video',
        status: 'preparing',
        title: 'A05 三块视频',
        subject: '测试',
        course: 'A05 课程',
        lesson: '第 1 讲',
        sourceUrl,
        day: DAY,
        asrMode: 'realtime',
        asrProvider: 'local-whisper'
      });
      const split = await runLocalVideoSplit({
        ctx: fixture.ctx,
        task,
        filePath: threeChunkVideoPath,
        sourceUrl,
        day: DAY,
        title: task.title,
        subject: '',
        course: 'A05 课程',
        lesson: '第 1 讲',
        frameMode: 'interval',
        intervalSeconds: 1,
        runAsr: true,
        asrMode: 'realtime',
        asrProvider: 'local-whisper',
        captureAudio: true
      });
      expect(split).not.toBeNull();

      let current = fixture.tasks.getTask(task.id)!;
      expect(current.status).toBe('ready_for_agent');
      expect(current.failedAudioChunks).toBe(1);
      // A05/A09: failed chunks are never also counted as pending.
      expect(current.pendingAudioChunks).toBe(0);
      expect(current.audioChunkCount).toBe(3);
      expect(current.segmentCount).toBe(3);

      const rowsAfterSplit = fixture.tasks.listAudioChunks(task.id);
      expect(rowsAfterSplit.map((row) => row.chunkIndex)).toEqual([0, 1, 2]);
      expect(rowsAfterSplit.map((row) => row.status)).toEqual(['ok', 'failed', 'ok']);
      expect(rowsAfterSplit.map((row) => row.startSec)).toEqual([0, 1, 2]);
      for (const row of rowsAfterSplit) {
        expect(row.audioRelPath).toBeTruthy();
        expect(fs.existsSync(fixture.store.resolveAsset(row.audioRelPath))).toBe(true);
        expect(row.endSec ?? 0).toBeGreaterThan(row.startSec ?? 0);
        expect(row.asrProvider).toBe('local-whisper');
      }
      // Issue #26: each chunk binds to its owning frame card instead of piling onto card 0.
      const cardIds = rowsAfterSplit.map((row) => row.cardId);
      expect(new Set(cardIds).size).toBe(3);
      const cardTexts = (cardId: string): string[] =>
        (fixture.store.readCardWithMeta(cardId)?.transcript ?? []).map((segment) => segment.text);
      const transcriptTexts = (): string[] =>
        fixture.store
          .listCardsByTaskId(task.id)
          .sort((a, b) => a.anchorSeconds - b.anchorSeconds)
          .flatMap((card) => card.transcript.map((segment) => segment.text));
      expect(cardTexts(cardIds[0]!)).toEqual(['块0-A', '边界句']);
      expect(cardTexts(cardIds[1]!)).toEqual([]);
      expect(cardTexts(cardIds[2]!)).toEqual(['块2-C']);
      expect(transcriptTexts()).toEqual(['块0-A', '边界句', '块2-C']);

      // Retry 1: chunk 1 fails again — the outstanding failure count must not be cleared.
      const retryOne = await fixture.service.runOfflineAsr(task.id);
      // Contract upgrade (Item 251): all retried chunks failed -> ok:false with real error.
      expect(retryOne.ok).toBe(false);
      expect(retryOne.error).toBeTruthy();
      current = fixture.tasks.getTask(task.id)!;
      expect(current.failedAudioChunks).toBe(1);
      expect(current.pendingAudioChunks).toBe(0);
      expect(current.segmentCount).toBe(3);
      expect(transcriptTexts()).toEqual(['块0-A', '边界句', '块2-C']);
      expect(fixture.tasks.listAudioChunks(task.id).map((row) => row.status)).toEqual([
        'ok',
        'failed',
        'ok'
      ]);

      // Retry 2: chunk 1 succeeds; both non-overlapping chunks keep their boundary line.
      const retryTwo = await fixture.service.runOfflineAsr(task.id);
      expect(retryTwo.ok).toBe(true);
      current = fixture.tasks.getTask(task.id)!;
      expect(current.failedAudioChunks).toBe(0);
      expect(current.pendingAudioChunks).toBe(0);
      expect(current.segmentCount).toBe(5);
      expect(current.status).toBe('ready_for_agent');
      expect(fixture.tasks.listAudioChunks(task.id).map((row) => row.status)).toEqual([
        'ok',
        'ok',
        'ok'
      ]);
      expect(cardTexts(cardIds[1]!)).toEqual(['边界句', '块1-B']);
      expect(transcriptTexts()).toEqual(['块0-A', '边界句', '边界句', '块1-B', '块2-C']);
      expect(fixture.transcribeCalls).toHaveLength(5);
    } finally {
      ASR_CHUNK_LIMITS['local-whisper'].maxSeconds = originalMaxSeconds;
      await closeFixture(fixture);
    }
  }, 60_000);

  it('mergeChunkTranscripts orders by chunk index and preserves repeats with unknown bounds', () => {
    const merged = mergeChunkTranscripts([
      { index: 2, segments: [{ time: 4, text: '第三块' }] },
      {
        index: 0,
        segments: [
          { time: 0, text: '第一块' },
          { time: 1.5, text: '重复句' }
        ]
      },
      {
        index: 1,
        segments: [
          { time: 2, text: '重复句' },
          { time: 3, text: '第二块' }
        ]
      }
    ]);
    expect(merged.map((segment) => segment.text)).toEqual([
      '第一块',
      '重复句',
      '重复句',
      '第二块',
      '第三块'
    ]);
    expect(merged.map((segment) => segment.time)).toEqual([0, 1.5, 2, 3, 4]);
  });
});

describe('v0.7.1 B03 ingestAudioChunk validates courseUrl ownership', () => {
  it('rejects a new-lesson chunk without writing anything and still accepts audio from the bound lesson', async () => {
    const fixture = setupFixture('b03-course-guard', {
      service: { getAutoFinalizeOnLessonSwitch: () => false }
    });
    try {
      const urlA = 'http://127.0.0.1:9/b03-a.html';
      const urlB = 'http://127.0.0.1:9/b03-b.html';
      const seq = captureFrameSequence([
        { png: makePng(20, 120, 20), anchorSeconds: 0, url: urlA }
      ]);
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: urlA,
          title: 'B03 课程甲',
          course: 'B03 课程',
          lesson: '第 1 讲',
          detectionMode: 'scene',
          captureAudio: true
        },
        seq
      );
      const taskId = started.task!.id;
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1);

      const rejected = await fixture.service.ingestAudioChunk({
        taskId,
        wav: makeWav(2),
        durationSeconds: 2,
        windowEndSeconds: 5,
        sampleRate: 16_000,
        videoStartSeconds: 0,
        videoEndSeconds: 5,
        chunkSeq: 1,
        courseUrl: urlB
      });
      expect(rejected).toEqual({
        ok: false,
        persisted: false,
        error: '当前页面已切换至其他课程，已拒绝将新课音频混入旧蒸馏任务'
      });
      expect(fixture.transcribeCalls).toHaveLength(0);
      expect(fixture.tasks.listAudioChunks(taskId)).toHaveLength(0);
      expect(fixture.store.listDay(DAY).filter((card) => Boolean(card.audio))).toHaveLength(0);
      expect(fixture.service.getAutoCaptureState().audioChunks).toBe(0);
      expect(fixture.tasks.getTask(taskId)?.audioChunkCount ?? 0).toBe(0);

      // Same lesson with tracking noise is canonicalized and accepted.
      const accepted = await fixture.service.ingestAudioChunk({
        taskId,
        wav: makeWav(2),
        durationSeconds: 2,
        windowEndSeconds: 5,
        sampleRate: 16_000,
        videoStartSeconds: 0,
        videoEndSeconds: 5,
        chunkSeq: 1,
        courseUrl: `${urlA}?spm_id_from=333`
      });
      expect(accepted.ok).toBe(true);
      expect(accepted.persisted).toBe(true);
      expect(fixture.tasks.listAudioChunks(taskId)).toHaveLength(1);
      await fixture.service.stopWebDistill();
      const done = await waitForTask(
        fixture.tasks,
        taskId,
        (task) => task.status === 'ready_for_agent'
      );
      expect(done.segmentCount).toBe(1);
    } finally {
      await closeFixture(fixture);
    }
  }, 30_000);
});

describe('v0.7.1 E11 promote grouping and reopening', () => {
  it('creates one pack and task for every (day, canonical lesson) group across a 05:00 day boundary', async () => {
    const fixture = setupFixture('e11-multi-day');
    try {
      const url = 'http://127.0.0.1:9/e11-cross.html';
      const day1 = '2026-12-24';
      const day2 = '2026-12-25';
      const base = {
        source: 'webview' as const,
        track: 'manual' as const,
        course: 'E11 跨日课程',
        courseUrl: url,
        width: 32,
        height: 18
      };
      fixture.store.saveCard({
        ...base,
        id: '20261224-045900-e111',
        day: day1,
        created: '2026-12-24T04:59:00+08:00',
        anchorSeconds: 1,
        note: 'd1-1',
        transcript: [{ time: 0, text: '第一日句' }],
        png: makePng(1, 1, 1)
      });
      fixture.store.saveCard({
        ...base,
        id: '20261224-050100-e112',
        day: day1,
        created: '2026-12-24T05:01:00+08:00',
        anchorSeconds: 2,
        note: 'd1-2',
        transcript: [],
        png: makePng(2, 2, 2)
      });
      fixture.store.saveCard({
        ...base,
        id: '20261225-050500-e113',
        day: day2,
        created: '2026-12-25T05:05:00+08:00',
        anchorSeconds: 3,
        note: 'd2-1',
        transcript: [{ time: 0, text: '第二日句' }],
        png: makePng(3, 3, 3)
      });
      const promoted = fixture.service.promoteManualSession({
        day: day2,
        cardIds: ['20261224-045900-e111', '20261224-050100-e112', '20261225-050500-e113'],
        title: '跨日入池'
      } as Parameters<VideoDistillServiceImpl['promoteManualSession']>[0]);
      expect(promoted.ok).toBe(true);
      const all = [promoted.task!, ...(promoted.extraTasks ?? [])];
      expect(all).toHaveLength(2);
      const byDay = new Map(all.map((task) => [task.day, task]));
      expect(byDay.get(day1)?.packId).toBe(packIdFor(day1, 'E11 跨日课程', url));
      expect(byDay.get(day2)?.packId).toBe(packIdFor(day2, 'E11 跨日课程', url));
      expect(byDay.get(day1)?.frameCount).toBe(2);
      expect(byDay.get(day1)?.segmentCount).toBe(1);
      expect(byDay.get(day2)?.frameCount).toBe(1);
      expect(byDay.get(day2)?.segmentCount).toBe(1);
      expect(fixture.tasks.listTasks({ kind: 'manual_notes' })).toHaveLength(2);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('reopens a distilled task to ready_for_agent when new cards are appended to the same (day, lesson)', async () => {
    const fixture = setupFixture('e11-reopen');
    try {
      const url = 'http://127.0.0.1:9/e11-reopen.html';
      const base = {
        day: DAY,
        source: 'webview' as const,
        track: 'manual' as const,
        course: 'E11 追加课程',
        courseUrl: url,
        width: 32,
        height: 18
      };
      const addCard = (id: string, anchorSeconds: number, withTranscript: boolean): void => {
        fixture.store.saveCard({
          ...base,
          id,
          created: `2026-12-24T10:0${anchorSeconds}:00+08:00`,
          anchorSeconds,
          note: `note-${anchorSeconds}`,
          transcript: withTranscript ? [{ time: 0, text: `句子-${anchorSeconds}` }] : [],
          png: makePng(anchorSeconds, 10, 10)
        });
      };
      addCard('20261224-100100-e121', 1, true);
      addCard('20261224-100200-e122', 2, false);
      const first = fixture.service.promoteManualSession({
        day: DAY,
        cardIds: ['20261224-100100-e121', '20261224-100200-e122']
      } as Parameters<VideoDistillServiceImpl['promoteManualSession']>[0]);
      expect(first.ok).toBe(true);
      const taskId = first.task!.id;
      expect(first.task?.status).toBe('ready_for_agent');
      expect(first.task?.frameCount).toBe(2);
      expect(first.task?.segmentCount).toBe(1);

      fixture.tasks.updateTask({ id: taskId, status: 'distilled', progress: 100 });
      addCard('20261224-100300-e123', 3, true);
      const again = fixture.service.promoteManualSession({
        day: DAY,
        cardIds: ['20261224-100100-e121', '20261224-100200-e122', '20261224-100300-e123']
      } as Parameters<VideoDistillServiceImpl['promoteManualSession']>[0]);
      expect(again.ok).toBe(true);
      expect(again.task?.id).toBe(taskId);
      expect(again.task?.status).toBe('ready_for_agent');
      expect(again.task?.frameCount).toBe(3);
      expect(again.task?.segmentCount).toBe(2);
      expect(again.task?.coverageNote).toContain('3 张手动卡片');
      expect(again.task?.progressLabel).toContain('重新打开');
    } finally {
      await closeFixture(fixture);
    }
  });
});

describe('v0.7.1 D02 active session exposes its locked learning day', () => {
  it('keeps session.day, cards and packId on the start day even when getDay() rolls past 05:00 mid-session', async () => {
    const fixture = setupFixture('d02-day-lock', { scenePollMs: 15 });
    try {
      const url = 'http://127.0.0.1:9/d02.html';
      const palette: Array<[number, number, number]> = [
        [200, 30, 30],
        [30, 30, 200],
        [30, 200, 30]
      ];
      let calls = 0;
      const captureFrame = async (): Promise<{
        png: Buffer;
        anchorSeconds: number;
        durationSeconds: number;
        title: string;
        url: string;
        paused: boolean;
        captureSource: 'video-canvas';
        playbackRate: number;
        seeking: boolean;
        readyState: number;
      }> => {
        const call = calls;
        calls += 1;
        const [red, green, blue] = palette[Math.min(call, palette.length - 1)]!;
        return {
          png: makePng(red, green, blue),
          anchorSeconds: call * 5,
          durationSeconds: 120,
          title: 'D02 跨日',
          url,
          paused: false,
          captureSource: 'video-canvas',
          playbackRate: 1,
          seeking: false,
          readyState: 4
        };
      };
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: 'D02 跨日',
          course: 'D02 课程',
          lesson: '第 1 讲',
          detectionMode: 'scene',
          captureAudio: false
        },
        captureFrame
      );
      const taskId = started.task!.id;
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1);

      const stateBefore = fixture.service.getAutoCaptureState() as WebAutoCaptureState & {
        day?: string;
        sourceUrl?: string;
      };
      expect(stateBefore.taskId).toBe(taskId);
      expect(stateBefore.day).toBe(DAY);
      expect(stateBefore.sourceUrl).toBe(url);
      expect(fixture.tasks.getTask(taskId)).toMatchObject({ day: DAY, sourceUrl: url });

      // Simulate the clock crossing 05:00 while the same lecture is still recording.
      fixture.setDay('2026-12-25');
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 2);
      const stateAfter = fixture.service.getAutoCaptureState() as WebAutoCaptureState & {
        day?: string;
        sourceUrl?: string;
      };
      expect(stateAfter.day).toBe(DAY);
      expect(stateAfter.sourceUrl).toBe(url);
      await fixture.service.stopWebDistill();
      const done = fixture.tasks.getTask(taskId)!;
      expect(done.status).toBe('ready_for_agent');
      expect(done.day).toBe(DAY);
      expect(done.packId).toBe(taskPackIdFor(taskId, DAY, 'D02 课程', url));
      expect(fixture.store.listDay(DAY)).toHaveLength(2);
      expect(fixture.store.listDay('2026-12-25')).toHaveLength(0);
    } finally {
      await closeFixture(fixture);
    }
  }, 30_000);
});

describe('v0.7.1 A13 timeEstimated flags and stable segmentIds', () => {
  it('marks plain-text and missing-start segments as timeEstimated, keeps verbose_json timestamps real, and emits stable segmentIds', () => {
    const plain = parseOpenAiTranscriptionBody({ text: '只有纯文本' });
    expect(plain?.segments).toHaveLength(1);
    expect(plain?.segments.every((segment) => segment.timeEstimated === true)).toBe(true);
    expect(plain?.segments[0]?.segmentId).toBeTruthy();

    const multiLine = parseOpenAiTranscriptionBody({ text: '第一行\n第二行\n第三行' });
    expect(multiLine?.segments.map((segment) => segment.text)).toEqual([
      '第一行',
      '第二行',
      '第三行'
    ]);
    expect(multiLine?.segments.every((segment) => segment.timeEstimated === true)).toBe(true);
    expect(new Set(multiLine?.segments.map((segment) => segment.segmentId)).size).toBe(3);

    const missingStart = parseOpenAiTranscriptionBody({
      segments: [
        { text: '缺起点甲' },
        { timestamp: 4, text: '只有 timestamp 乙' },
        { start: 9, text: '真实起点丙' }
      ]
    });
    expect(missingStart?.segments[0]?.timeEstimated).toBe(true);
    expect(missingStart?.segments[1]?.timeEstimated).toBe(true);
    expect(missingStart?.segments[2]?.timeEstimated).not.toBe(true);
    expect(missingStart?.segments.every((segment) => Boolean(segment.segmentId))).toBe(true);

    const verbose = parseOpenAiTranscriptionBody({
      segments: [
        { start: 0, text: '第一句' },
        { start: 2.5, text: '第二句' }
      ]
    });
    expect(verbose?.timingUnknown).toBe(false);
    expect(verbose?.segments.every((segment) => segment.timeEstimated !== true)).toBe(true);
    expect(verbose?.segments.every((segment) => Boolean(segment.segmentId))).toBe(true);
    const reparsed = parseOpenAiTranscriptionBody({
      segments: [
        { start: 0, text: '第一句' },
        { start: 2.5, text: '第二句' }
      ]
    });
    expect(reparsed?.segments.map((segment) => segment.segmentId)).toEqual(
      verbose?.segments.map((segment) => segment.segmentId)
    );
  });

  it('persists timeEstimated and segmentId end-to-end for an OpenAI plain-text ASR response', async () => {
    const server = await startJsonServer((_req, res) => {
      sendJson(res, 200, { text: '只有纯文本' });
    });
    const fixture = setupFixture('a13-e2e');
    try {
      fixture.ctx.transcriber = new OpenAiApiTranscriber(() => ({
        enabled: true,
        baseUrl: `${server.url}/v1`,
        apiKey: 'unit-test-key',
        model: 'whisper-1'
      }));
      const url = 'http://127.0.0.1:9/a13.html';
      const seq = captureFrameSequence([{ png: makePng(50, 60, 70), anchorSeconds: 0, url }]);
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: 'A13 端到端',
          course: 'A13 课程',
          lesson: '第 1 讲',
          detectionMode: 'scene',
          captureAudio: true
        },
        seq
      );
      const taskId = started.task!.id;
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1);
      const ingested = await fixture.service.ingestAudioChunk({
        taskId,
        wav: makeWav(1),
        durationSeconds: 1,
        windowEndSeconds: 1,
        sampleRate: 16_000,
        videoStartSeconds: 0,
        videoEndSeconds: 1,
        chunkSeq: 1
      });
      expect(ingested.ok).toBe(true);
      await fixture.service.stopWebDistill();
      const done = await waitForTask(
        fixture.tasks,
        taskId,
        (task) => task.status === 'ready_for_agent'
      );
      expect(done.segmentCount).toBe(1);
      const audioCard = fixture.store.listDay(DAY).find((card) => Boolean(card.audio));
      expect(audioCard).toBeDefined();
      const transcript = fixture.store.readCardWithMeta(audioCard!.id)?.transcript ?? [];
      expect(transcript).toHaveLength(1);
      expect(transcript[0]).toMatchObject({ time: 0, text: '只有纯文本', timeEstimated: true });
      expect(transcript[0]?.segmentId).toBeTruthy();
    } finally {
      await server.close();
      await closeFixture(fixture);
    }
  }, 30_000);
});
