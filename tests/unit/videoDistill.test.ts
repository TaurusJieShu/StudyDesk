import { writeDistillNote } from '../../src/entities/notes/distillNote';
import { NotesVault } from '../../src/entities/notes/notesVault';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AnnotationStore } from '../../src/core/annotationStore';
import type { PluginKernelContext, TranscriberLike } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry, type EnumerableRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import { seedDemoPack } from '../../src/entities/vpm/demoPack';
import { startVpmDemoServer, type VpmDemoServerHandle } from '../../src/main/vpmDemoServer';
import { createVideoDistillPlugin, type VideoDistillPlugin } from '../../src/plugins/video-distill';
import { resolveExecutable } from '../../src/plugins/pdf-ppt/commands';
import type { DistillTask, StartWebDistillInput } from '../../src/shared/tasks';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM MCP server is exercised directly.
import { createNoteTools, handleRequest } from '../../scripts/notes-mcp-server.mjs';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DAY = '2026-12-24';

let tmpRoot: string;

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-video-distill-unit-'));
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

interface PluginFixture {
  root: string;
  vaultRoot: string;
  store: StudyStore;
  tasks: TaskStore;
  annotations: AnnotationStore;
  events: EventBus;
  routes: PluginRouteRegistry;
  plugin: VideoDistillPlugin;
  ctx: PluginKernelContext;
  logs: Array<{ type: string; data: Record<string, unknown> }>;
}

interface PluginSetupOptions {
  transcribeDelayMs?: number;
  transcribeSegments?: Array<{ time: number; text: string }>;
  scenePollMs?: number;
  onTranscribe?: (wavPath: string) => void;
}

function setupPlugin(name: string, setup: PluginSetupOptions = {}): PluginFixture {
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
  const transcribeDelayMs = setup.transcribeDelayMs ?? 0;
  const logs: Array<{ type: string; data: Record<string, unknown> }> = [];
  const transcriber: TranscriberLike = {
    name: 'unit-stub',
    detail: 'unit-stub',
    transcribe: async (wavPath) => {
      setup.onTranscribe?.(wavPath);
      if (transcribeDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, transcribeDelayMs));
      }
      return {
        ok: true,
        segments:
          setup.transcribeSegments ??
          (transcribeDelayMs > 0 ? [{ time: 0, text: '慢速转写段落' }] : []),
        engine: 'unit-stub',
        detail: 'unit-stub'
      };
    }
  };
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot,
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
  const plugin = createVideoDistillPlugin({ scenePollMs: setup.scenePollMs });
  plugin.init(ctx);
  return { root, vaultRoot, store, tasks, annotations, events, routes, plugin, ctx, logs };
}

function closePlugin(fixture: PluginFixture): void {
  fixture.plugin.dispose();
  fixture.tasks.close();
  fixture.annotations.close();
  fixture.store.close();
}

function makePng(red: number, green: number, blue: number, width = 96, height = 64): Buffer {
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

function createTestVideo(filePath: string): void {
  const ffmpeg = resolveExecutable('ffmpeg');
  if (!ffmpeg) throw new Error('ffmpeg not available');
  const result = spawnSync(
    ffmpeg,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=640x360:rate=30',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=44100',
      '-t',
      '2',
      '-c:v',
      'mpeg4',
      '-q:v',
      '4',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      '-movflags',
      '+faststart',
      filePath
    ],
    { encoding: 'utf8', timeout: 20_000 }
  );
  if (result.error || result.status !== 0) {
    throw new Error(
      `ffmpeg synthesis failed: ${result.error?.message ?? String(result.stderr).slice(0, 500)}`
    );
  }
  expect(fs.statSync(filePath).size).toBeGreaterThan(1_000);
}

async function waitForTask(
  store: TaskStore,
  id: string,
  predicate: (task: DistillTask) => boolean,
  timeoutMs = 45_000
): Promise<DistillTask> {
  const deadline = Date.now() + timeoutMs;
  let last: DistillTask | null = null;
  while (Date.now() < deadline) {
    last = store.getTask(id);
    if (last && predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(
    `task ${id} condition not met within ${timeoutMs}ms: status=${last?.status ?? 'missing'} progress=${last?.progress ?? -1} error=${last?.error ?? ''}`
  );
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
  label: string
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`condition not met within ${timeoutMs}ms: ${label}`);
}

function makeSineWav(seconds: number, sampleRate = 16_000): Buffer {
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
    const sample = Math.round(Math.sin((index / sampleRate) * Math.PI * 2 * 440) * 12000);
    buffer.writeInt16LE(sample, 44 + index * 2);
  }
  return buffer;
}

function readWavDurationSeconds(wav: Buffer): number {
  expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF');
  expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE');
  let offset = 12;
  let byteRate = 0;
  let sampleRate = 0;
  let channels = 0;
  let dataSize = 0;
  while (offset + 8 <= wav.length) {
    const id = wav.subarray(offset, offset + 4).toString('ascii');
    const size = wav.readUInt32LE(offset + 4);
    if (id === 'fmt ') {
      channels = wav.readUInt16LE(offset + 10);
      sampleRate = wav.readUInt32LE(offset + 12);
      byteRate = wav.readUInt32LE(offset + 16);
    } else if (id === 'data') {
      dataSize = size;
      break;
    }
    offset += 8 + size + (size % 2);
  }
  expect(channels).toBe(1);
  expect(sampleRate).toBe(16_000);
  expect(byteRate).toBeGreaterThan(0);
  return dataSize / byteRate;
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

function vaultEntries(vaultRoot: string): string[] {
  if (!fs.existsSync(vaultRoot)) return [];
  return fs.readdirSync(vaultRoot).sort();
}

describe('video-distill plugin', () => {
  it('splits a local 2s MP4 into frames + 16k mono WAV, writes StudyStore cards and leaves Vault empty', async () => {
    const fixture = setupPlugin('local-video');
    try {
      const videoPath = path.join(fixture.root, 'sample.mp4');
      createTestVideo(videoPath);
      const submitted = await fixture.plugin.service.submitLocalVideo({
        filePath: videoPath,
        title: '合成测试视频',
        subject: '数据结构',
        course: '合成课程',
        lesson: '第 1 讲',
        frameMode: 'interval',
        intervalSeconds: 1,
        runAsr: false
      });
      expect(submitted.ok).toBe(true);
      const taskId = submitted.task?.id;
      if (!taskId) throw new Error('submitLocalVideo did not return a task');
      expect(submitted.task).toMatchObject({
        kind: 'local_video',
        status: 'preparing',
        title: '合成测试视频'
      });

      const task = await waitForTask(
        fixture.tasks,
        taskId,
        (item) => item.status === 'ready_for_agent' || item.status === 'failed'
      );
      expect(task.status).toBe('ready_for_agent');
      expect(task.error).toBeNull();
      expect(task.packId).toMatch(/^[0-9a-f]{32}$/);
      expect(task.frameCount).toBeGreaterThanOrEqual(1);
      expect(task.durationSeconds ?? 0).toBeGreaterThan(1.5);
      expect(task.durationSeconds ?? 0).toBeLessThan(3);
      expect(task.coverageNote).toContain('16kHz');
      expect(task.coverageNote).toContain('WAV');

      const cards = fixture.store.listDay(DAY);
      expect(cards).toHaveLength(task.frameCount);
      for (const card of cards) {
        expect(card.note).toContain('本地视频采样帧');
        const imagePath = fixture.store.resolveAsset(card.image);
        expect(fs.existsSync(imagePath)).toBe(true);
        const image = fs.readFileSync(imagePath);
        expect(image.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      }

      const audioCard = cards.find((card) => card.audio);
      expect(audioCard).toBeDefined();
      const wavPath = fixture.store.resolveAsset(audioCard?.audio ?? '');
      expect(fs.existsSync(wavPath)).toBe(true);
      const wav = fs.readFileSync(wavPath);
      expect(wav.length).toBeGreaterThan(60_000);
      expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF');
      expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE');
      expect(wav.readUInt16LE(22)).toBe(1);
      expect(wav.readUInt32LE(24)).toBe(16_000);
      const wavSeconds = (wav.length - 44) / (16_000 * 2);
      expect(wavSeconds).toBeGreaterThan(1.7);
      expect(wavSeconds).toBeLessThan(2.3);
      expect(
        fixture.store.readCardWithMeta(audioCard!.id)?.audioDurationSeconds ?? 0
      ).toBeGreaterThan(1.5);
      expect(vaultEntries(fixture.vaultRoot)).toEqual([]);
    } finally {
      closePlugin(fixture);
    }
  }, 60_000);

  it('dedupes consecutive identical web frames and creates a new card for a different frame', async () => {
    const fixture = setupPlugin('web-dedupe');
    try {
      const red = makePng(220, 40, 40);
      const blue = makePng(30, 80, 230);
      const frames = [red, red, blue];
      let calls = 0;
      const started = await fixture.plugin.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: 'http://127.0.0.1:9/course.html',
          title: 'Web 去重测试',
          subject: '测试',
          course: 'Web 去重课程',
          lesson: '第 1 讲',
          intervalSeconds: 3
        },
        async () => {
          const png = frames[Math.min(calls, frames.length - 1)];
          const call = calls;
          calls += 1;
          if (!png) throw new Error('missing frame');
          return {
            png,
            anchorSeconds: call * 3,
            durationSeconds: 20,
            title: 'Web 去重测试',
            url: 'http://127.0.0.1:9/course.html'
          };
        }
      );
      expect(started.ok).toBe(true);
      const taskId = started.task?.id;
      if (!taskId) throw new Error('startWebDistill did not return a task');
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 2, 20_000);
      const stopped = await fixture.plugin.service.stopWebDistill();
      expect(stopped).toEqual({ ok: true, stoppedTaskId: taskId });

      const task = fixture.tasks.getTask(taskId);
      expect(task).toMatchObject({
        kind: 'web_distill',
        status: 'ready_for_agent',
        frameCount: 2
      });
      expect(task?.coverageNote).toContain('去重跳过 1 次');
      const webCards = fixture.store
        .listDay(DAY)
        .filter((card) => card.note.includes('Web 自动截屏'));
      expect(webCards).toHaveLength(2);
      const firstImage = fs.readFileSync(fixture.store.resolveAsset(webCards[0]?.image ?? ''));
      const secondImage = fs.readFileSync(fixture.store.resolveAsset(webCards[1]?.image ?? ''));
      expect(firstImage.equals(red)).toBe(true);
      expect(secondImage.equals(blue)).toBe(true);
      expect(firstImage.equals(secondImage)).toBe(false);
      expect(vaultEntries(fixture.vaultRoot)).toEqual([]);
    } finally {
      closePlugin(fixture);
    }
  }, 30_000);

  it('stops in <150ms while slow Whisper drains in the background, without duplicate tasks or ready logs', async () => {
    const fixture = setupPlugin('web-stop-responsiveness', { transcribeDelayMs: 400 });
    try {
      const url = 'http://127.0.0.1:9/responsive.html';
      const framePng = makePng(200, 90, 40);
      const captureFrame = async () => ({
        png: framePng,
        anchorSeconds: 1,
        durationSeconds: 20,
        title: '慢速 Whisper 停止响应',
        url
      });
      const started = await fixture.plugin.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: '慢速 Whisper 停止响应',
          subject: '测试',
          course: '慢速 Whisper 课程',
          lesson: '第 1 讲',
          intervalSeconds: 3
        },
        captureFrame
      );
      expect(started.ok).toBe(true);
      const taskId = started.task?.id;
      if (!taskId) throw new Error('startWebDistill did not return a task');
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1, 10_000);

      // Two audio chunks sit behind the 400ms-per-chunk mock Whisper.
      const wav = Buffer.alloc(256);
      const chunkOne = fixture.plugin.service.ingestAudioChunk({
        taskId,
        wav,
        durationSeconds: 1,
        windowEndSeconds: 1,
        sampleRate: 16_000,
        final: false
      });
      const chunkTwo = fixture.plugin.service.ingestAudioChunk({
        taskId,
        wav,
        durationSeconds: 1,
        windowEndSeconds: 2,
        sampleRate: 16_000,
        final: false
      });

      const stopStartedAt = Date.now();
      const results = await Promise.all([
        fixture.plugin.service.stopWebDistill(),
        fixture.plugin.service.stopWebDistill(),
        fixture.plugin.service.stopWebDistill(),
        fixture.plugin.service.stopWebDistill(),
        fixture.plugin.service.stopWebDistill()
      ]);
      const stopElapsedMs = Date.now() - stopStartedAt;
      expect(stopElapsedMs).toBeLessThan(150);
      expect(fixture.plugin.service.getAutoCaptureState().active).toBe(false);
      expect(results.every((result) => result.ok)).toBe(true);
      // Stage 1C idempotent finalizeOnce join: concurrent stop calls await the same finalization promise.
      expect(results.filter((result) => result.stoppedTaskId === taskId)).toHaveLength(5);
      expect(results.filter((result) => result.stoppedTaskId === null)).toHaveLength(0);

      const preparingTask = fixture.tasks.getTask(taskId);
      expect(preparingTask?.status).toBe('preparing');
      expect(preparingTask?.progress).toBe(92);
      expect(preparingTask?.progressLabel).toContain('后台完成剩余 2 段音频转写');

      // A new recording starts immediately while the old one still drains Whisper.
      const nextUrl = 'http://127.0.0.1:9/responsive-2.html';
      const nextStartedAt = Date.now();
      const next = await fixture.plugin.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: nextUrl,
          title: '新录制',
          subject: '测试',
          course: '新录制课程',
          lesson: '第 2 讲',
          intervalSeconds: 3
        },
        async () => ({
          png: makePng(30, 120, 210),
          anchorSeconds: 1,
          durationSeconds: 20,
          title: '新录制',
          url: nextUrl
        })
      );
      expect(Date.now() - nextStartedAt).toBeLessThan(150);
      expect(next.ok).toBe(true);
      const nextTaskId = next.task?.id ?? '';
      expect(nextTaskId).not.toBe(taskId);
      expect(fixture.plugin.service.getAutoCaptureState().active).toBe(true);
      expect(fixture.plugin.service.getAutoCaptureState().taskId).toBe(nextTaskId);
      expect(fixture.tasks.getTask(taskId)?.status).toBe('preparing');

      const readyTask = await waitForTask(
        fixture.tasks,
        taskId,
        (task) => task.status === 'ready_for_agent',
        10_000
      );
      expect(readyTask.frameCount).toBeGreaterThanOrEqual(1);
      expect(readyTask.segmentCount).toBe(2);
      expect(readyTask.progress).toBe(100);
      expect(readyTask.coverageNote).toContain('本机 Whisper 转写 2 段');
      const readyLogs = fixture.logs.filter(
        (entry) => entry.type === 'video-distill-web-ready' && entry.data.taskId === taskId
      );
      expect(readyLogs).toHaveLength(1);
      expect(
        fixture.logs.filter((entry) => entry.type === 'video-distill-audio-flush-timeout')
      ).toHaveLength(0);
      const chunks = await Promise.all([chunkOne, chunkTwo]);
      expect(chunks.every((chunk) => chunk.ok)).toBe(true);
    } finally {
      closePlugin(fixture);
    }
  }, 30_000);

  it('dedupes five concurrent auto-capture starts for the same lesson into one task', async () => {
    const fixture = setupPlugin('web-start-dedupe');
    try {
      const url = 'http://127.0.0.1:9/dedupe.html';
      const framePng = makePng(90, 180, 60);
      const captureFrame = async () => ({
        png: framePng,
        anchorSeconds: 1,
        durationSeconds: 20,
        title: '并发启动',
        url
      });
      const input: StartWebDistillInput = {
        mode: 'auto_capture',
        url,
        title: '并发启动',
        subject: '测试',
        course: '并发启动课程',
        lesson: '第 1 讲',
        intervalSeconds: 3
      };
      const results = await Promise.all([
        fixture.plugin.service.startWebDistill(input, captureFrame),
        fixture.plugin.service.startWebDistill(input, captureFrame),
        fixture.plugin.service.startWebDistill(input, captureFrame),
        fixture.plugin.service.startWebDistill(input, captureFrame),
        fixture.plugin.service.startWebDistill(input, captureFrame)
      ]);
      expect(fixture.tasks.listTasks({ kind: 'web_distill' })).toHaveLength(1);
      const taskId = fixture.tasks.listTasks({ kind: 'web_distill' })[0]?.id ?? '';
      expect(results.every((result) => result.ok)).toBe(true);
      for (const result of results) {
        expect(result.task?.id).toBe(taskId);
      }
      expect(fixture.plugin.service.getAutoCaptureState().active).toBe(true);
      expect(fixture.plugin.service.getAutoCaptureState().taskId).toBe(taskId);
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1, 10_000);
      const stopped = await fixture.plugin.service.stopWebDistill();
      expect(stopped).toEqual({ ok: true, stoppedTaskId: taskId });
      expect(fixture.tasks.getTask(taskId)?.status).toBe('ready_for_agent');
    } finally {
      closePlugin(fixture);
    }
  }, 20_000);

  it('cancels an active or finalizing web session cleanly without late ready writes', async () => {
    const fixture = setupPlugin('web-cancel-cleanup', { transcribeDelayMs: 300 });
    try {
      const url = 'http://127.0.0.1:9/cancel.html';
      const captureFrame = async () => ({
        png: makePng(120, 60, 200),
        anchorSeconds: 1,
        durationSeconds: 20,
        title: '取消测试',
        url
      });
      const started = await fixture.plugin.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: '取消测试',
          subject: '测试',
          course: '取消测试课程',
          lesson: '第 1 讲',
          intervalSeconds: 3
        },
        captureFrame
      );
      expect(started.ok).toBe(true);
      const activeTaskId = started.task?.id ?? '';
      await waitForTask(fixture.tasks, activeTaskId, (task) => task.frameCount >= 1, 10_000);
      const cancelledActive = fixture.plugin.service.cancelTask(activeTaskId);
      expect(cancelledActive.ok).toBe(true);
      expect(cancelledActive.task?.status).toBe('cancelled');
      expect(fixture.plugin.service.getAutoCaptureState().active).toBe(false);

      // A finalizing session is withdrawn from the background drain when cancelled.
      const secondUrl = 'http://127.0.0.1:9/cancel-2.html';
      const again = await fixture.plugin.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: secondUrl,
          title: '取消终态测试',
          subject: '测试',
          course: '取消终态课程',
          lesson: '第 2 讲',
          intervalSeconds: 3
        },
        async () => ({
          png: makePng(40, 160, 90),
          anchorSeconds: 1,
          durationSeconds: 20,
          title: '取消终态测试',
          url: secondUrl
        })
      );
      expect(again.ok).toBe(true);
      const finalizingTaskId = again.task?.id ?? '';
      await waitForTask(fixture.tasks, finalizingTaskId, (task) => task.frameCount >= 1, 10_000);
      const wav = Buffer.alloc(256);
      void fixture.plugin.service.ingestAudioChunk({
        taskId: finalizingTaskId,
        wav,
        durationSeconds: 1,
        windowEndSeconds: 1,
        sampleRate: 16_000,
        final: false
      });
      const stopped = await fixture.plugin.service.stopWebDistill();
      expect(stopped).toEqual({ ok: true, stoppedTaskId: finalizingTaskId });
      expect(fixture.plugin.service.getAutoCaptureState().active).toBe(false);
      expect(fixture.tasks.getTask(finalizingTaskId)?.status).toBe('preparing');
      const cancelledFinalizing = fixture.plugin.service.cancelTask(finalizingTaskId);
      expect(cancelledFinalizing.ok).toBe(true);
      expect(cancelledFinalizing.task?.status).toBe('cancelled');
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(fixture.tasks.getTask(finalizingTaskId)?.status).toBe('cancelled');
      expect(
        fixture.logs.filter(
          (entry) =>
            entry.type === 'video-distill-web-ready' && entry.data.taskId === finalizingTaskId
        )
      ).toHaveLength(0);
    } finally {
      closePlugin(fixture);
    }
  }, 20_000);

  it('promotes a manual S/A session into a ready_for_agent manual_notes task', () => {
    const fixture = setupPlugin('manual-promote');
    try {
      fixture.store.saveCard({
        id: '20261224-210000-abcd',
        day: DAY,
        created: '2026-12-24T21:00:00+08:00',
        source: 'webview',
        course: '手动抓课',
        courseUrl: 'http://127.0.0.1:9/manual.html',
        anchorSeconds: 5,
        width: 96,
        height: 64,
        note: '左 → 根 → 右',
        transcript: [{ time: 0, text: '中序遍历' }],
        durationSeconds: 12,
        png: makePng(20, 120, 180)
      });
      const promoted = fixture.plugin.service.promoteManualSession({
        day: DAY,
        course: '手动抓课',
        courseUrl: 'http://127.0.0.1:9/manual.html',
        title: '手动速记升级',
        subject: '数据结构',
        lesson: '二叉树'
      });
      expect(promoted.ok).toBe(true);
      expect(promoted.task).toMatchObject({
        kind: 'manual_notes',
        status: 'ready_for_agent',
        title: '手动速记升级',
        subject: '数据结构',
        frameCount: 1,
        segmentCount: 1,
        durationSeconds: 12
      });
      expect(promoted.task?.packId).toMatch(/^[0-9a-f]{32}$/);
      expect(promoted.task?.coverageNote).toContain('手动速记会话');

      const again = fixture.plugin.service.promoteManualSession({
        day: DAY,
        course: '手动抓课',
        courseUrl: 'http://127.0.0.1:9/manual.html'
      });
      expect(again.ok).toBe(true);
      expect(again.task?.id).toBe(promoted.task?.id);
      expect(fixture.tasks.listTasks({ kind: 'manual_notes' })).toHaveLength(1);
      expect(vaultEntries(fixture.vaultRoot)).toEqual([]);
    } finally {
      closePlugin(fixture);
    }
  });

  it('matches an extension promote payload whose raw page title is longer or whitespace-rich than cleanTitle', () => {
    const fixture = setupPlugin('manual-promote-long-title');
    try {
      const longTitle = `${'数据结构 · 超长标题 '.repeat(12)}中序遍历课堂实录`;
      const storedCourse = longTitle.replace(/\s+/g, ' ').trim().slice(0, 90);
      expect(longTitle.length).toBeGreaterThan(90);
      fixture.store.saveCard({
        id: '20261224-210500-abce',
        day: DAY,
        created: '2026-12-24T21:05:00+08:00',
        source: 'extension',
        course: storedCourse,
        courseUrl: 'https://www.bilibili.com/video/BV1longtitle',
        anchorSeconds: 1,
        width: 64,
        height: 40,
        note: '扩展抓帧',
        png: makePng(30, 90, 180)
      });
      const promoted = fixture.plugin.service.promoteManualSession({
        day: DAY,
        course: longTitle,
        courseUrl: 'https://www.bilibili.com/video/BV1longtitle',
        title: `${longTitle} · Web 自动截图蒸馏`
      });
      expect(promoted.ok).toBe(true);
      expect(promoted.task).toMatchObject({
        kind: 'manual_notes',
        status: 'ready_for_agent',
        course: storedCourse,
        frameCount: 1
      });
      expect(promoted.task?.coverageNote).toContain('手动速记会话');
      expect(vaultEntries(fixture.vaultRoot)).toEqual([]);
    } finally {
      closePlugin(fixture);
    }
  });

  it('serves GET/POST/PATCH/DELETE /api/tasks through PluginRouteRegistry', async () => {
    const fixture = setupPlugin('task-routes');
    const server = await startRouteServer(fixture.routes);
    try {
      fixture.store.saveCard({
        id: '20261224-211000-ef01',
        day: DAY,
        created: '2026-12-24T21:10:00+08:00',
        source: 'webview',
        course: 'HTTP 手动',
        courseUrl: 'http://127.0.0.1:9/http.html',
        anchorSeconds: 3,
        width: 96,
        height: 64,
        png: makePng(60, 160, 90)
      });

      const createdResponse = await fetch(`${server.url}/api/tasks/promote`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          day: DAY,
          course: 'HTTP 手动',
          courseUrl: 'http://127.0.0.1:9/http.html',
          title: 'HTTP 手动任务',
          subject: '数据结构'
        })
      });
      expect(createdResponse.status).toBe(200);
      const created = (await createdResponse.json()) as {
        ok: boolean;
        task: DistillTask;
      };
      expect(created.ok).toBe(true);
      expect(created.task).toMatchObject({
        kind: 'manual_notes',
        status: 'ready_for_agent',
        title: 'HTTP 手动任务'
      });

      const listResponse = await fetch(
        `${server.url}/api/tasks?status=ready_for_agent&kind=manual_notes`
      );
      expect(listResponse.status).toBe(200);
      const listed = (await listResponse.json()) as { ok: boolean; tasks: DistillTask[] };
      expect(listed.tasks.map((task) => task.id)).toContain(created.task.id);

      const note = writeDistillNote(new NotesVault(fixture.vaultRoot), created.task, {
        subject: '合成课',
        course: '测试',
        lesson: '一讲',
        body: '已写回一篇笔记。'
      });
      expect(note.ok).toBe(true);
      const patchResponse = await fetch(`${server.url}/api/tasks/${created.task.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'distilled', progress: 100, progressLabel: '已完成' })
      });
      expect(patchResponse.status).toBe(200);
      const patched = (await patchResponse.json()) as { ok: boolean; task: DistillTask };
      expect(patched.task).toMatchObject({
        status: 'distilled',
        progress: 100,
        progressLabel: '已完成'
      });

      const deleteResponse = await fetch(`${server.url}/api/tasks/${created.task.id}`, {
        method: 'DELETE'
      });
      expect(deleteResponse.status).toBe(200);
      expect(await deleteResponse.json()).toEqual({ ok: true });
      expect(fixture.tasks.getTask(created.task.id)).toBeNull();
      expect(fs.readFileSync(path.join(fixture.vaultRoot, note.path!), 'utf8')).toContain(
        '已写回一篇笔记。'
      );
    } finally {
      await server.close();
      closePlugin(fixture);
    }
  });
});

describe('v0.3.2 P0–P3 regressions', () => {
  let demo: VpmDemoServerHandle | null = null;
  let demoRoot: string | null = null;

  afterAll(async () => {
    if (demo) {
      await demo.close();
      demo = null;
    }
    if (demoRoot) {
      fs.rmSync(demoRoot, { recursive: true, force: true });
      demoRoot = null;
    }
  });

  it('demo server notes API, origin/token guards, save_path bundle, issue hint and 53 MCP tools', async () => {
    demoRoot = path.join(tmpRoot, 'demo-server');
    const storeRoot = path.join(demoRoot, 'store');
    const seeded = seedDemoPack({
      storeRoot,
      sampleDir: path.join(REPO_ROOT, 'tests', 'fixtures', 'vault-sample')
    });
    const token = crypto.randomBytes(18).toString('hex');
    demo = await startVpmDemoServer({ storeRoot, token });
    const auth = { authorization: `Bearer ${token}` };
    const jsonHeaders = { ...auth, 'content-type': 'application/json' };

    const badOrigin = await fetch(`${demo.url}/api/notes/list`, {
      headers: { ...auth, origin: 'https://evil.example' }
    });
    expect(badOrigin.status).toBe(403);

    const badToken = await fetch(`${demo.url}/api/vpm/rpc`, {
      method: 'POST',
      headers: { authorization: 'Bearer wrong-token', 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'list_packs', params: {} })
    });
    expect(badToken.status).toBe(401);

    const subject = '数据结构';
    const course = '数据结构（第 3 版）';
    const lesson = '12.2 二叉树的中序遍历';
    const asset = await fetch(`${demo.url}/api/notes/asset`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        subject,
        course,
        assetPath: `${lesson}/遍历示例.png`,
        base64: makePng(40, 130, 200).toString('base64')
      })
    });
    expect(asset.status).toBe(200);
    const assetBody = (await asset.json()) as { ok: boolean; path: string };
    expect(assetBody).toMatchObject({
      ok: true,
      path: `notes/${subject}/${course}/assets/${lesson}/遍历示例.png`
    });
    expect(fs.existsSync(path.join(demo.vaultRoot, ...assetBody.path.split('/')))).toBe(true);

    const noteBody = '# 二叉树中序遍历\n\n先左子树，再根节点，最后右子树。';
    const written = await fetch(`${demo.url}/api/notes/write`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        subject,
        course,
        lesson,
        kind: 'preview',
        body: noteBody,
        organizedBy: 'qa-unit'
      })
    });
    expect(written.status).toBe(200);
    const writtenBody = (await written.json()) as { ok: boolean; path: string };
    const noteAbs = path.join(demo.vaultRoot, ...writtenBody.path.split('/'));
    expect(writtenBody).toMatchObject({
      ok: true,
      path: `notes/${subject}/${course}/${lesson}-预习.md`
    });
    const noteRaw = fs.readFileSync(noteAbs, 'utf8');
    expect(noteRaw).toContain('studydesk: note');
    expect(noteRaw).toContain('kind: "预习"');
    expect(noteRaw).toContain('先左子树，再根节点，最后右子树。');

    const listedNotes = await fetch(`${demo.url}/api/notes/list`, { headers: auth });
    expect(listedNotes.status).toBe(200);
    const listedBody = (await listedNotes.json()) as {
      ok: boolean;
      notes: Array<{ relPath: string }>;
    };
    expect(listedBody.notes.map((note) => note.relPath)).toContain(writtenBody.path);

    const exportTarget = path.join(demoRoot, 'review-saved', 'bundle.zip');
    const bundleResponse = await fetch(`${demo.url}/api/vpm/rpc`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        method: 'export_review_bundle',
        params: { pack: seeded.packId, save_path: exportTarget }
      })
    });
    expect(bundleResponse.status).toBe(200);
    const bundleText = await bundleResponse.text();
    const bundleBody = JSON.parse(bundleText) as {
      ok: boolean;
      result: {
        saved?: { path: string; bytes: number; sha256: string };
        missing: unknown[];
      };
    };
    expect(bundleBody.ok).toBe(true);
    expect(bundleBody.result.missing).toEqual([]);
    expect(bundleBody.result.saved?.path).toBe(exportTarget);
    expect(bundleBody.result.saved?.bytes ?? 0).toBeGreaterThan(1_000);
    expect(fs.existsSync(exportTarget)).toBe(true);
    expect(fs.readFileSync(exportTarget).subarray(0, 4).toString('hex')).toBe('504b0304');
    expect(bundleText.includes(token)).toBe(false);

    const gapIssue = await fetch(`${demo.url}/api/vpm/rpc`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        method: 'report_issue',
        params: {
          pack: seeded.packId,
          start: 10,
          end: 12,
          summary: '转录缺口',
          category: 'missing_context',
          details: '0:30–0:36 未捕获',
          transcript_indices: [0]
        }
      })
    });
    expect(gapIssue.ok).toBe(false);
    const gapBody = (await gapIssue.json()) as { ok: boolean; error?: string };
    expect(gapBody.error).toContain('若为记录未捕获缺口');
    expect(gapBody.error).toContain('details');

    const tools = createNoteTools({
      apiUrl: 'http://127.0.0.1:1',
      token: 'not-used-for-tools-list'
    });
    const listed = (await handleRequest(
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      tools
    )) as {
      result: { tools: Array<{ name: string }> };
    };
    const names = listed.result.tools.map((tool) => tool.name);
    expect(names).toHaveLength(56);
    expect(names).toContain('list_distill_tasks');
    expect(names).toContain('mark_task_distilled');
    expect(names).toContain('search_knowledge_base');
  });
});

describe('v0.6.2 rate-aware seek/rewind and atempo audio wiring', () => {
  it('treats 3.0x normal playback (1.5s poll, +4.5s video) as duplicates without false seek jumps', async () => {
    const fixture = setupPlugin('rate-aware-3x', { scenePollMs: 1500 });
    try {
      const url = 'http://127.0.0.1:9/rate-3x.html';
      const slide = makePng(210, 200, 60);
      let calls = 0;
      const started = await fixture.plugin.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: '3x 倍速正常播放',
          subject: '测试',
          course: '3x 倍速课程',
          lesson: '第 1 讲',
          detectionMode: 'scene',
          sensitivity: 'medium',
          captureAudio: false
        },
        async () => {
          const call = calls;
          calls += 1;
          return {
            png: slide,
            anchorSeconds: call * 4.5,
            durationSeconds: 300,
            title: '3x 倍速正常播放',
            url,
            paused: false,
            captureSource: 'video-canvas' as const,
            playbackRate: 3,
            seeking: false,
            readyState: 4
          };
        }
      );
      expect(started.ok).toBe(true);
      const taskId = started.task?.id;
      if (!taskId) throw new Error('startWebDistill did not return a task');

      await waitForCondition(
        () => (fixture.plugin.service.getAutoCaptureState().skippedDuplicates ?? 0) >= 2,
        12_000,
        'two rate-aware duplicate ticks at 1.5s poll'
      );
      const state = fixture.plugin.service.getAutoCaptureState();
      expect(state.capturedFrames).toBe(1);
      expect(state.seekForwards).toBe(0);
      expect(state.seekBackwards).toBe(0);
      expect(state.revisitSkips).toBe(0);
      expect(state.skippedDuplicates).toBeGreaterThanOrEqual(2);

      const stopped = await fixture.plugin.service.stopWebDistill();
      expect(stopped).toEqual({ ok: true, stoppedTaskId: taskId });
      const task = fixture.tasks.getTask(taskId);
      expect(task?.frameCount).toBe(1);
      expect(task?.coverageNote).toContain('去重跳过 2 次');
      expect(task?.coverageNote).not.toContain('进度跳转');
      expect(task?.coverageNote).not.toContain('快进');
      const cards = fixture.store.listDay(DAY);
      expect(cards).toHaveLength(1);
      expect(cards[0]?.anchorSeconds).toBe(0);
    } finally {
      closePlugin(fixture);
    }
  }, 30_000);

  it('records seekForwards for a +25s jump and suppresses the rewound duplicate card', async () => {
    const fixture = setupPlugin('rate-aware-ff-rewind', { scenePollMs: 25 });
    try {
      const url = 'http://127.0.0.1:9/rate-ff-rewind.html';
      const slide = makePng(40, 170, 120);
      const anchors = [0, 25, 2];
      let cursor = 0;
      const started = await fixture.plugin.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: '快进与回看去重',
          subject: '测试',
          course: '快进回看课程',
          lesson: '第 1 讲',
          detectionMode: 'scene',
          sensitivity: 'medium',
          captureAudio: false
        },
        async () => {
          const anchor = anchors[Math.min(cursor, anchors.length - 1)] ?? 0;
          cursor += 1;
          return {
            png: slide,
            anchorSeconds: anchor,
            durationSeconds: 300,
            title: '快进与回看去重',
            url,
            paused: false,
            captureSource: 'video-canvas' as const,
            playbackRate: 1,
            seeking: false,
            readyState: 4
          };
        }
      );
      expect(started.ok).toBe(true);
      const taskId = started.task?.id;
      if (!taskId) throw new Error('startWebDistill did not return a task');

      await waitForCondition(
        () => (fixture.plugin.service.getAutoCaptureState().revisitSkips ?? 0) >= 1,
        8_000,
        'rewind revisit skip'
      );
      const state = fixture.plugin.service.getAutoCaptureState();
      expect(state.seekForwards).toBe(1);
      expect(state.seekBackwards).toBe(0);
      expect(state.revisitSkips).toBe(1);
      expect(state.capturedFrames).toBe(2);
      expect(state.skippedDuplicates).toBe(0);

      const stopped = await fixture.plugin.service.stopWebDistill();
      expect(stopped).toEqual({ ok: true, stoppedTaskId: taskId });
      const task = fixture.tasks.getTask(taskId);
      expect(task?.frameCount).toBe(2);
      expect(task?.coverageNote).toContain('快进 1 次');
      expect(task?.coverageNote).toContain('回看去重跳过 1 帧');
      const cards = fixture.store.listDay(DAY);
      expect(cards.map((card) => card.anchorSeconds)).toEqual([0, 25]);
      expect(cards[1]?.note).toBe('Web 自动蒸馏 · 快进跳转（纯净视频帧）');
    } finally {
      closePlugin(fixture);
    }
  }, 20_000);

  it('restores 3.0x audio to 1.0x via ffmpeg atempo, aligns timeline metadata and skips rewound audio duplicates', async () => {
    const transcribedPaths: string[] = [];
    const fixture = setupPlugin('audio-atempo-3x', {
      transcribeSegments: [{ time: 1, text: '三倍速课程片段' }],
      onTranscribe: (wavPath) => transcribedPaths.push(wavPath)
    });
    try {
      const url = 'http://127.0.0.1:9/atempo-3x.html';
      const started = await fixture.plugin.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: '3x 音频归一化',
          subject: '测试',
          course: '3x 音频课程',
          lesson: '第 1 讲',
          detectionMode: 'scene',
          sensitivity: 'medium',
          captureAudio: true
        },
        async () => ({
          png: makePng(80, 140, 200),
          anchorSeconds: 0,
          durationSeconds: 60,
          title: '3x 音频归一化',
          url,
          paused: false,
          captureSource: 'video-canvas' as const
        })
      );
      expect(started.ok).toBe(true);
      const taskId = started.task?.id;
      if (!taskId) throw new Error('startWebDistill did not return a task');
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1, 10_000);

      const wav = makeSineWav(2);
      const first = await fixture.plugin.service.ingestAudioChunk({
        taskId,
        wav,
        durationSeconds: 2,
        windowEndSeconds: 16,
        sampleRate: 16_000,
        videoStartSeconds: 10,
        videoEndSeconds: 16,
        playbackRate: 3
      });
      expect(first.ok).toBe(true);
      expect(first.persisted).toBe(true);
      expect(first.skippedRevisit).toBeUndefined();
      // R2: the ingest ACK only covers durable persistence; atempo + ASR finish
      // asynchronously on the per-session background transcription queue.
      await waitForTask(fixture.tasks, taskId, (task) => task.segmentCount >= 1, 20_000);
      expect(transcribedPaths).toHaveLength(1);

      const audioCards = fixture.store.listDay(DAY).filter((card) => Boolean(card.audio));
      expect(audioCards).toHaveLength(1);
      const audioCard = audioCards[0];
      if (!audioCard) throw new Error('audio card missing');
      const meta = fixture.store.readCardWithMeta(audioCard.id);
      expect(meta?.audioWindowStart).toBe(10);
      expect(meta?.audioDurationSeconds).toBe(6);
      expect(meta?.transcript).toEqual([{ time: 1, text: '三倍速课程片段' }]);

      const normalizedPath = fixture.store.resolveAsset(audioCard.audio ?? '');
      expect(transcribedPaths[0]).toBe(normalizedPath);
      const normalizedWav = fs.readFileSync(normalizedPath);
      expect(normalizedWav.equals(wav)).toBe(false);
      const normalizedSeconds = readWavDurationSeconds(normalizedWav);
      expect(normalizedSeconds).toBeGreaterThan(5.7);
      expect(normalizedSeconds).toBeLessThan(6.3);

      const duplicate = await fixture.plugin.service.ingestAudioChunk({
        taskId,
        wav: makeSineWav(2),
        durationSeconds: 2,
        windowEndSeconds: 16.5,
        sampleRate: 16_000,
        videoStartSeconds: 10.5,
        videoEndSeconds: 16.5,
        playbackRate: 3
      });
      expect(duplicate).toEqual({
        ok: true,
        skippedRevisit: true,
        segments: 0,
        audioSeconds: first.audioSeconds
      });
      expect(transcribedPaths).toHaveLength(1);
      expect(fixture.store.listDay(DAY).filter((card) => Boolean(card.audio))).toHaveLength(1);
      expect(fixture.plugin.service.getAutoCaptureState().audioChunks).toBe(1);

      const stopped = await fixture.plugin.service.stopWebDistill();
      expect(stopped.ok).toBe(true);
      const task = fixture.tasks.getTask(taskId);
      expect(task?.coverageNote).toContain('跳过重复音频 1 段');
    } finally {
      closePlugin(fixture);
    }
  }, 60_000);
});
