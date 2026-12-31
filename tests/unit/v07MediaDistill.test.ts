import { writeDistillNote } from '../../src/entities/notes/distillNote';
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
import { NotesVault } from '../../src/entities/notes/notesVault';
import { StudyStore } from '../../src/entities/store/studyStore';
import { taskPackIdFor } from '../../src/entities/vpm/pack';
import {
  generateAiDraftForTask,
  defaultDraftsDir,
  boundDraftVersionPath,
  privateDraftLatestMetaPath,
  privateDraftVersionPath,
  readPrivateAiDraft,
  stripDraftFrontmatter,
  withPrivateDraftScope
} from '../../src/plugins/video-distill/aiDraft';
import { CommandError, runCommand } from '../../src/plugins/video-distill/commands';
import {
  ASR_CHUNK_LIMITS,
  MAX_SAMPLE_FRAMES,
  asrChunkLimitsFor,
  asrProviderLabel,
  buildCoverageNote,
  effectiveIntervalSeconds,
  formatFrameNote,
  planLocalFrameSampling,
  planTimeBuckets,
  runLocalVideoSplit,
  transcriptSourceLabel,
  transcribeWavChunked,
  wavDurationSeconds as wavBufferDurationSeconds
} from '../../src/plugins/video-distill/localSplit';
import {
  VideoDistillServiceImpl,
  type VideoDistillServiceOptions
} from '../../src/plugins/video-distill/service';
import { createVideoDistillRoutes } from '../../src/plugins/video-distill/routes';
import {
  planAudioChunks,
  remapTranscriptToVideoTimeline
} from '../../src/plugins/video-distill/timelineAudio';
import { convertToWav16kMono } from '../../src/plugins/transcriber/audioConvert';
import { createTranscriberPlugin } from '../../src/plugins/transcriber';
import { MIN_WHISPER_MODEL_BYTES } from '../../src/plugins/transcriber/whisperModelValidation';
import {
  MacSpeechTranscriber,
  OpenAiApiTranscriber,
  createTranscriber,
  parseOpenAiTranscriptionBody,
  redactApiSecrets,
  runSpeechHelper,
  whisperTimeoutMsForWav
} from '../../src/main/transcriber';
import {
  DEFAULT_STUDYDESK_SETTINGS,
  type OpenAiEndpointConfig,
  type StudyDeskSettings
} from '../../src/shared/settings';
import type { DistillTask } from '../../src/shared/tasks';

const DAY = '2026-12-24';
const REPO_ROOT = path.resolve(__dirname, '..', '..');

let tmpRoot: string;
let sampleVideoPath: string;
let sampleSilentVideoPath: string;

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
    const sample = Math.round(Math.sin((index / sampleRate) * Math.PI * 2 * 440) * 12000);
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

function writeExecutable(filePath: string, body: string): string {
  fs.writeFileSync(filePath, body, 'utf8');
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

function makeNodeScript(dir: string, name: string, body: string): string {
  const version =
    name === 'yt-dlp' ? "if (process.argv[2] === '--version') process.exit(0);\n" : '';
  return writeExecutable(path.join(dir, name), `#!${process.execPath}\n${version}${body}\n`);
}

function makeShScript(dir: string, name: string, body: string): string {
  const version = name === 'yt-dlp' ? 'if [ "$1" = "--version" ]; then exit 0; fi\n' : '';
  return writeExecutable(path.join(dir, name), `#!/bin/sh\n${version}${body}\n`);
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-v07-media-unit-'));
  sampleVideoPath = path.join(tmpRoot, 'sample.mp4');
  runFfmpeg([
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=320x180:rate=10:duration=3',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=16000:duration=3',
    '-c:v',
    'mpeg4',
    '-q:v',
    '5',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-shortest',
    sampleVideoPath
  ]);
  sampleSilentVideoPath = path.join(tmpRoot, 'silent.mp4');
  runFfmpeg([
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=320x180:rate=10:duration=2',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=16000:cl=mono',
    '-t',
    '2',
    '-c:v',
    'mpeg4',
    '-q:v',
    '5',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-shortest',
    sampleSilentVideoPath
  ]);
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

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
  logs: Array<{ type: string; data: Record<string, unknown> }>;
  saveCardInputs: Array<Record<string, unknown>>;
  transcribeCalls: Array<{ wavPath: string; context?: unknown }>;
}

interface FixtureOptions {
  transcribe?: TranscriberLike['transcribe'];
  transcriberName?: string;
  transcriberDetail?: string;
  service?: Partial<VideoDistillServiceOptions>;
  scenePollMs?: number;
  audioStopTimeoutMs?: number;
  finalChunkGraceMs?: number;
  disposeDrainTimeoutMs?: number;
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
  const logs: Array<{ type: string; data: Record<string, unknown> }> = [];
  const saveCardInputs: Array<Record<string, unknown>> = [];
  const originalSaveCard = store.saveCard.bind(store);
  store.saveCard = ((input: Parameters<StudyStore['saveCard']>[0]) => {
    saveCardInputs.push({ ...input });
    return originalSaveCard(input);
  }) as StudyStore['saveCard'];
  const transcribeCalls: Array<{ wavPath: string; context?: unknown }> = [];
  const transcriber: TranscriberLike = {
    name: options.transcriberName ?? 'whisper-cli',
    detail: options.transcriberDetail ?? 'whisper-cli · ggml-test.bin',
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
  const service = new VideoDistillServiceImpl({
    scenePollMs: options.scenePollMs ?? 20,
    getPollIntervalMs: (base) => base,
    audioStopTimeoutMs: options.audioStopTimeoutMs,
    finalChunkGraceMs: options.finalChunkGraceMs,
    disposeDrainTimeoutMs: options.disposeDrainTimeoutMs,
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
    logs,
    saveCardInputs,
    transcribeCalls
  };
}

async function closeFixture(fixture: Fixture): Promise<void> {
  await fixture.service.dispose().catch(() => undefined);
  fixture.tasks.close();
  fixture.annotations.close();
  fixture.store.close();
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
  label: string
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`condition not met within ${timeoutMs}ms: ${label}`);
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
): {
  captureFrame: () => Promise<{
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
  }>;
  calls: () => number;
} {
  let cursor = 0;
  const calls = (): number => cursor;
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
    const entry = frames[Math.min(cursor, frames.length - 1)]!;
    cursor += 1;
    return {
      png: entry.png,
      anchorSeconds: entry.anchorSeconds,
      durationSeconds: entry.durationSeconds ?? 60,
      title: 'v07 测试',
      url: entry.url ?? 'http://127.0.0.1:9/v07.html',
      paused: false,
      captureSource: 'video-canvas',
      playbackRate: 1,
      seeking: false,
      readyState: 4
    };
  };
  return { captureFrame, calls };
}

describe('v0.7 P0-5 private AI drafts (never auto-published to Vault)', () => {
  it('service.generateAiDraft writes <storeRoot>/drafts/<taskId>.md and publish requires explicit confirmation', async () => {
    const fixture = setupFixture('p05-service-draft', {
      service: {
        generateAiDraft: async (task) => ({
          ok: true,
          taskId: task.id,
          draftMarkdown: '# 预整理草稿\n\n- [待证] 待人工核对\n',
          model: 'mock-llm',
          chars: 30
        })
      }
    });
    try {
      const task = fixture.tasks.createTask({
        kind: 'manual_notes',
        status: 'ready_for_agent',
        title: 'AI 草稿任务',
        subject: '数据结构',
        course: '数据结构课程',
        lesson: '第 1 讲',
        day: DAY
      });
      const generated = await fixture.service.generateAiDraft(task.id);
      const draftsDir = defaultDraftsDir(fixture.store.root);
      expect(generated.ok).toBe(true);
      expect(generated.draftHash).toMatch(/^[a-f0-9]{64}$/);
      const expectedDraft = boundDraftVersionPath(draftsDir, task.id, generated.draftId!);
      expect(generated.draftPath).toBe(expectedDraft);
      expect(generated.draftMarkdown).toContain('[待证]');
      expect(generated.publishedToVault).toBe(false);
      expect(generated.requiresConfirm).toBe(true);
      expect(generated.model).toBe('mock-llm');
      expect(fs.existsSync(expectedDraft)).toBe(true);
      const pointer = JSON.parse(
        fs.readFileSync(privateDraftLatestMetaPath(draftsDir, task.id), 'utf8')
      ) as { draftHash: string; draftPath: string };
      expect(pointer.draftHash).toBe(generated.draftHash);
      expect(pointer.draftPath).toBe(expectedDraft);
      // Vault receives NOTHING before the user confirms.
      expect(listFilesRecursive(fixture.vaultRoot)).toEqual([]);
      const stored = fixture.tasks.getTask(task.id);
      expect(stored?.aiDraftPath).toBe(expectedDraft);
      expect(stored?.aiDraftModel).toBe('mock-llm');
      expect(stored?.aiDraftAt).toBeTruthy();

      const read = await fixture.service.readAiDraft(task.id);
      expect(read.ok).toBe(true);
      expect(read.draftHash).toBe(generated.draftHash);
      expect(read.draftMarkdown).toContain('[待证]');
      expect(read.publishedToVault).toBe(false);
      expect(read.requiresConfirm).toBe(true);

      // A pre-existing finished note with the same name is a conflict, never silently overwritten.
      const notesVault = new NotesVault(fixture.vaultRoot);
      notesVault.init();
      const primaryRel = notesVault.noteRelPath('数据结构', '数据结构课程', '第 1 讲', 'other');
      const primaryAbs = path.join(fixture.vaultRoot, ...primaryRel.split('/'));
      fs.mkdirSync(path.dirname(primaryAbs), { recursive: true });
      fs.writeFileSync(primaryAbs, '# 用户已完成的成品\n', 'utf8');

      const conflict = await fixture.service.publishAiDraft({
        taskId: task.id,
        expectedDraftId: generated.draftId,
        expectedDraftHash: generated.draftHash
      });
      expect(conflict.ok).toBe(false);
      expect(conflict.conflict).toBe(true);
      expect(conflict.existingRelPath).toBe(primaryRel);
      expect(fs.readFileSync(primaryAbs, 'utf8')).toBe('# 用户已完成的成品\n');

      const newCopy = await fixture.service.publishAiDraft({
        taskId: task.id,
        mode: 'new_copy',
        expectedDraftId: generated.draftId,
        expectedDraftHash: generated.draftHash
      });
      expect(newCopy.ok).toBe(false);
      const overwritten = await fixture.service.publishAiDraft({
        taskId: task.id,
        mode: 'overwrite',
        expectedDraftId: generated.draftId,
        expectedDraftHash: generated.draftHash
      });
      expect(overwritten.ok).toBe(false);
      expect(fs.readFileSync(primaryAbs, 'utf8')).toBe('# 用户已完成的成品\n');
      expect(listFilesRecursive(fixture.vaultRoot)).toHaveLength(1);
      expect(fs.existsSync(expectedDraft)).toBe(true);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('generateAiDraftForTask inside withPrivateDraftScope never writes the Vault', async () => {
    const fixture = setupFixture('p05-private-scope');
    const server = await startJsonServer((_req, res) => {
      sendJson(res, 200, {
        choices: [{ message: { content: '# 私有草稿\n\n- [待证] 缺证据\n' } }]
      });
    });
    try {
      const sourceUrl = 'https://example.test/p05';
      fixture.store.saveLessonNote({
        courseUrl: sourceUrl,
        courseTitle: '私有草稿课程',
        day: DAY,
        markdown: '# 随堂笔记\n\n- 用户要点'
      });
      const task = fixture.tasks.createTask({
        kind: 'manual_notes',
        status: 'ready_for_agent',
        title: '私有草稿任务',
        subject: '数据结构',
        course: '私有草稿课程',
        lesson: '第 1 讲',
        sourceUrl,
        day: DAY
      });
      const notesVault = new NotesVault(fixture.vaultRoot);
      notesVault.init();
      const settings = JSON.parse(JSON.stringify(DEFAULT_STUDYDESK_SETTINGS)) as StudyDeskSettings;
      settings.llm = {
        enabled: true,
        baseUrl: `${server.url}/v1`,
        apiKey: 'sk-private-test',
        model: 'mock-model'
      };
      const draftsDir = defaultDraftsDir(fixture.store.root);
      const result = await withPrivateDraftScope(draftsDir, () =>
        generateAiDraftForTask({
          task,
          store: fixture.store,
          vpmService: {
            getManifest: () => {
              throw new Error('no manifest');
            }
          },
          notesVault,
          settings
        })
      );
      expect(result.ok).toBe(true);
      expect(result.publishedToVault).toBe(false);
      expect(result.requiresConfirm).toBe(true);
      expect(result.draftHash).toMatch(/^[a-f0-9]{64}$/);
      expect(result.draftPath).toBe(privateDraftVersionPath(draftsDir, task.id, result.draftHash!));
      expect(fs.existsSync(result.draftPath!)).toBe(true);
      expect(listFilesRecursive(fixture.vaultRoot)).toEqual([]);
      const raw = fs.readFileSync(result.draftPath!, 'utf8');
      expect(raw).toContain('organized_by: "ai-draft"');
      expect(stripDraftFrontmatter(raw)).toContain('[待证]');
      expect(readPrivateAiDraft(draftsDir, task.id).draftMarkdown).toContain('[待证]');
    } finally {
      await server.close();
      await closeFixture(fixture);
    }
  });

  it('publishes one note and reuses it for identical reviewed requests', async () => {
    let draftMarkdown = '极限是描述趋近行为的量。';
    const fixture = setupFixture('p05-publish', {
      service: {
        generateAiDraft: async (task) => ({ ok: true, taskId: task.id, draftMarkdown, model: 'm' })
      }
    });
    try {
      const task = fixture.tasks.createTask({
        id: 'task_publish',
        kind: 'manual_notes',
        status: 'ready_for_agent',
        subject: '数学',
        course: '高数',
        lesson: '极限',
        title: '极限',
        day: DAY
      });
      const draft = await fixture.service.generateAiDraft(task.id);
      expect(draft.ok).toBe(true);
      const input = {
        taskId: task.id,
        expectedDraftHash: draft.draftHash,
        expectedDraftId: draft.draftId
      };
      const first = await fixture.service.publishAiDraft(input);
      expect(first.ok).toBe(true);
      expect(first.publishedToVault).toBe(true);
      const original = fs.readFileSync(first.absPath!, 'utf8');
      expect(await fixture.service.publishAiDraft(input)).toMatchObject({
        ok: true,
        relPath: first.relPath
      });
      draftMarkdown = '修改版草稿。';
      const updated = await fixture.service.generateAiDraft(task.id);
      expect(updated.ok).toBe(true);
      const second = await fixture.service.publishAiDraft({
        taskId: task.id,
        expectedDraftHash: updated.draftHash,
        expectedDraftId: updated.draftId
      });
      expect(second).toMatchObject({ ok: false, conflict: true, existingRelPath: first.relPath });
      expect(fs.readFileSync(first.absPath!, 'utf8')).toBe(original);
      expect(new NotesVault(fixture.vaultRoot).listNotes()).toHaveLength(1);
    } finally {
      await closeFixture(fixture);
    }
  });
});

describe('v0.7 P0-2 stop / lesson-switch tail audio drain', () => {
  it('dedupes chunkSeq, acks duplicates and waits for in-flight transcription on stop', async () => {
    let delayMs = 0;
    const fixture = setupFixture('p02-chunkseq', {
      transcribe: async () => {
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        return {
          ok: true,
          segments: [{ time: 0, text: '尾音片段' }],
          engine: 'whisper-cli',
          detail: 'whisper-cli · ggml-test.bin'
        };
      }
    });
    try {
      const url = 'http://127.0.0.1:9/p02.html';
      const { captureFrame } = captureFrameSequence([
        { png: makePng(60, 120, 200), anchorSeconds: 0, url }
      ]);
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: 'p02',
          course: 'p02 课程',
          detectionMode: 'scene',
          captureAudio: true
        },
        captureFrame
      );
      const taskId = started.task!.id;
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1);

      delayMs = 200;
      const wav = makeWav(1);
      const first = fixture.service.ingestAudioChunk({
        taskId,
        wav,
        durationSeconds: 1,
        windowEndSeconds: 1,
        sampleRate: 16_000,
        videoStartSeconds: 0,
        videoEndSeconds: 1,
        chunkSeq: 1,
        final: true
      });
      const duplicate = await fixture.service.ingestAudioChunk({
        taskId,
        wav,
        durationSeconds: 1,
        windowEndSeconds: 1,
        sampleRate: 16_000,
        videoStartSeconds: 0,
        videoEndSeconds: 1,
        chunkSeq: 1,
        final: true
      });
      expect(duplicate.ok).toBe(true);
      expect(duplicate.segments).toBe(0);

      const stopAt = Date.now();
      const stopped = await fixture.service.stopWebDistill();
      expect(Date.now() - stopAt).toBeLessThan(150);
      expect(stopped.stoppedTaskId).toBe(taskId);
      await fixture.service.waitForSessionAudioDrain(taskId, 5000);
      const drained = fixture.tasks.getTask(taskId);
      expect(drained?.status).toBe('ready_for_agent');
      expect(drained?.segmentCount).toBe(1);
      expect(fixture.transcribeCalls.length).toBe(1);
      expect((await first).ok).toBe(true);
    } finally {
      await closeFixture(fixture);
    }
  }, 90_000);

  it('accepts a late final:true chunk that arrives just after stopWebDistill begins', async () => {
    const fixture = setupFixture('p02-late-final');
    try {
      const url = 'http://127.0.0.1:9/p02-late.html';
      const { captureFrame } = captureFrameSequence([
        { png: makePng(80, 100, 220), anchorSeconds: 0, url }
      ]);
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: 'late',
          course: 'late 课程',
          detectionMode: 'scene',
          captureAudio: true
        },
        captureFrame
      );
      const taskId = started.task!.id;
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1);

      const stopPromise = fixture.service.stopWebDistill();
      await new Promise((resolve) => setTimeout(resolve, 30));
      const late = await fixture.service.ingestAudioChunk({
        taskId,
        wav: makeWav(1),
        durationSeconds: 1,
        windowEndSeconds: 1,
        sampleRate: 16_000,
        videoStartSeconds: 0,
        videoEndSeconds: 1,
        chunkSeq: 9,
        final: true
      });
      expect(late.ok).toBe(true);
      const stopped = await stopPromise;
      expect(stopped.stoppedTaskId).toBe(taskId);
      await fixture.service.waitForSessionAudioDrain(taskId, 5000);
      const task = await waitForTask(fixture.tasks, taskId, (t) => t.status === 'ready_for_agent');
      expect(task.segmentCount).toBe(1);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('drain timeout persists still-queued chunks as retryable failures and never reports 100% complete', async () => {
    const fixture = setupFixture('p02-drain-timeout', {
      audioStopTimeoutMs: 40,
      transcribe: async () => {
        await new Promise((resolve) => setTimeout(resolve, 350));
        return {
          ok: true,
          segments: [{ time: 0, text: '迟到成功' }],
          engine: 'whisper-cli',
          detail: 'whisper-cli · ggml-test.bin'
        };
      }
    });
    try {
      const url = 'http://127.0.0.1:9/p02-timeout.html';
      const { captureFrame } = captureFrameSequence([
        { png: makePng(50, 90, 160), anchorSeconds: 0, url }
      ]);
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: 'timeout',
          course: 'timeout 课程',
          detectionMode: 'scene',
          captureAudio: true
        },
        captureFrame
      );
      const taskId = started.task!.id;
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1);
      void fixture.service.ingestAudioChunk({
        taskId,
        wav: makeWav(1),
        durationSeconds: 1,
        windowEndSeconds: 1,
        sampleRate: 16_000,
        videoStartSeconds: 0,
        videoEndSeconds: 1,
        chunkSeq: 3
      });
      await fixture.service.stopWebDistill();
      await fixture.service.waitForSessionAudioDrain(taskId, 5000);
      const timedOut = fixture.tasks.getTask(taskId);
      expect(timedOut?.status).toBe('ready_for_agent');
      expect(timedOut?.progress).toBe(95);
      expect(timedOut?.progressLabel).toContain('排空超时');
      // A05/A09: a timed-out (failed) chunk is not counted as pending.
      expect(timedOut?.pendingAudioChunks).toBe(0);
      expect(timedOut?.failedAudioChunks).toBe(1);
      expect(timedOut?.coverageNote).toContain('排空超时');
      expect(timedOut?.coverageNote).toContain('可重试');
      const audioCard = fixture.store.listDay(DAY).find((card) => Boolean(card.audio));
      expect(audioCard).toBeDefined();
      expect(fixture.store.readCardWithMeta(audioCard!.id)?.transcript).toEqual([]);
      const metaPath = `${fixture.store.resolveAsset(audioCard!.audio!)}.meta.json`;
      expect(fs.existsSync(metaPath)).toBe(true);

      // The queued transcription eventually completes and clears the retryable failure.
      const completed = await waitForTask(
        fixture.tasks,
        taskId,
        (task) => (task.segmentCount ?? 0) >= 1,
        5000
      );
      expect(completed.failedAudioChunks).toBe(0);
      expect(completed.pendingAudioChunks).toBe(0);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('finalizeIfLessonSwitched waits for in-flight audio to persist before returning', async () => {
    const fixture = setupFixture('p02-switch-drain', {
      transcribe: async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return {
          ok: true,
          segments: [{ time: 0, text: '切课前尾音' }],
          engine: 'whisper-cli',
          detail: 'whisper-cli · ggml-test.bin'
        };
      }
    });
    try {
      const url = 'http://127.0.0.1:9/p02-old.html';
      const { captureFrame } = captureFrameSequence([
        { png: makePng(70, 80, 90), anchorSeconds: 0, url }
      ]);
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: 'switch',
          course: 'switch 课程',
          detectionMode: 'scene',
          captureAudio: true
        },
        captureFrame
      );
      const taskId = started.task!.id;
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1);
      const ingest = fixture.service.ingestAudioChunk({
        taskId,
        wav: makeWav(1),
        durationSeconds: 1,
        windowEndSeconds: 1,
        sampleRate: 16_000,
        videoStartSeconds: 0,
        videoEndSeconds: 1,
        chunkSeq: 1,
        final: true
      });
      const switched = await fixture.service.finalizeIfLessonSwitched(
        'http://127.0.0.1:9/p02-new.html'
      );
      expect(switched).toEqual({ stopped: true, taskId, title: 'switch' });
      const task = fixture.tasks.getTask(taskId);
      expect(task?.status).toBe('ready_for_agent');
      expect(task?.segmentCount).toBe(1);
      expect((await ingest).ok).toBe(true);
    } finally {
      await closeFixture(fixture);
    }
  });
});

describe('v0.7 A02/A03 audio companions never fake visual frames or eat the frame budget', () => {
  it('offline audio companion card is audioOnly, has no captured image and does not bump frameCount', async () => {
    const fixture = setupFixture('a02-companion');
    try {
      const url = 'http://127.0.0.1:9/a02.html';
      const seq = captureFrameSequence([{ png: makePng(200, 30, 30), anchorSeconds: 0, url }]);
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: 'a02',
          course: 'a02 课程',
          detectionMode: 'scene',
          captureAudio: true,
          asrMode: 'offline'
        },
        seq.captureFrame
      );
      const taskId = started.task!.id;
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1);
      const callsBefore = seq.calls();

      const result = await fixture.service.ingestAudioChunk({
        taskId,
        wav: makeWav(1),
        durationSeconds: 1,
        windowEndSeconds: 1,
        sampleRate: 16_000,
        videoStartSeconds: 20,
        videoEndSeconds: 21
      });
      expect(result.ok).toBe(true);
      expect(seq.calls()).toBe(callsBefore);

      const task = fixture.tasks.getTask(taskId);
      expect(task?.frameCount).toBe(1);
      expect(task?.audioChunkCount).toBe(1);

      const companionInput = fixture.saveCardInputs.find(
        (entry) => entry.captureSource === 'audio-companion'
      );
      expect(companionInput).toBeDefined();
      expect(companionInput?.audioOnly).toBe(true);
      expect(companionInput?.hasImage).toBe(false);
      const png = companionInput?.png as Buffer;
      expect(png.length).toBeLessThan(200);
      expect(png.equals(makePng(200, 30, 30))).toBe(false);

      const companionCard = fixture.store.listDay(DAY).find((card) => card.audio);
      expect(companionCard).toBeDefined();
      expect(companionCard?.anchorSeconds).toBe(20);
      expect(companionCard?.width).toBe(1);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('realtime chunks only attach to a visual frame whose anchor is inside the audio window', async () => {
    const fixture = setupFixture('a02-window');
    try {
      const url = 'http://127.0.0.1:9/a02-window.html';
      const seq = captureFrameSequence([{ png: makePng(10, 200, 10), anchorSeconds: 0, url }]);
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: 'a02w',
          course: 'a02w 课程',
          detectionMode: 'scene',
          captureAudio: true
        },
        seq.captureFrame
      );
      const taskId = started.task!.id;
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1);
      const result = await fixture.service.ingestAudioChunk({
        taskId,
        wav: makeWav(1),
        durationSeconds: 1,
        windowEndSeconds: 41,
        sampleRate: 16_000,
        videoStartSeconds: 40,
        videoEndSeconds: 41
      });
      expect(result.ok).toBe(true);
      const cards = fixture.store.listDay(DAY);
      expect(cards).toHaveLength(2);
      const visual = cards.find((card) => !card.audio);
      const audio = cards.find((card) => card.audio);
      expect(visual?.anchorSeconds).toBe(0);
      expect(audio?.anchorSeconds).toBe(40);
      expect(fixture.tasks.getTask(taskId)?.frameCount).toBe(1);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('keeps probing after reaching the 300-frame budget, reports the bounded pool and keeps recording audio', async () => {
    const fixture = setupFixture('a03-frame-limit', { scenePollMs: 1 });
    try {
      const url = 'http://127.0.0.1:9/a03.html';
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
        calls += 1;
        const palette: Array<[number, number, number]> = [
          [200, 30, 30],
          [30, 200, 30],
          [30, 30, 200],
          [200, 200, 30],
          [200, 30, 200],
          [30, 200, 200]
        ];
        const [red, green, blue] = palette[calls % palette.length]!;
        return {
          png: makePng(red, green, blue, 32, 18),
          anchorSeconds: Math.min(5990, calls * 5),
          durationSeconds: 6000,
          title: 'a03',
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
          title: 'a03',
          course: 'a03 课程',
          detectionMode: 'scene',
          captureAudio: true,
          maxFrames: 300
        },
        captureFrame
      );
      const taskId = started.task!.id;
      await waitForCondition(
        () => fixture.service.getAutoCaptureState().capturedFrames >= 300,
        20_000,
        '300 captured frames'
      );
      const callsAtLimit = calls;
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(calls).toBeGreaterThan(callsAtLimit);
      expect(fixture.service.getAutoCaptureState().capturedFrames).toBeLessThanOrEqual(300);
      expect(fixture.service.getAutoCaptureState().frameLimitReached).not.toBe(true);

      const audio = await fixture.service.ingestAudioChunk({
        taskId,
        wav: makeWav(1),
        durationSeconds: 1,
        windowEndSeconds: 1,
        sampleRate: 16_000
      });
      expect(audio.ok).toBe(true);
      await fixture.service.stopWebDistill();
      const task = fixture.tasks.getTask(taskId);
      expect(task?.frameCount).toBeLessThanOrEqual(300);
      expect(task?.frameLimitReached).toBe(false);
      expect(task?.coverageNote).toContain('优先池');
      expect(task?.audioChunkCount).toBe(1);
    } finally {
      await closeFixture(fixture);
    }
  }, 90_000);
});

describe('v0.7 A04 adaptive whisper timeout and drain budget', () => {
  it('scales whisper-cli timeout from real WAV duration and keeps the env override', () => {
    const dir = path.join(tmpRoot, 'a04-wav');
    fs.mkdirSync(dir, { recursive: true });
    const wav1 = path.join(dir, 'w1.wav');
    const wav30 = path.join(dir, 'w30.wav');
    const wav100 = path.join(dir, 'w100.wav');
    fs.writeFileSync(wav1, makeWav(1));
    fs.writeFileSync(wav30, makeWav(30));
    fs.writeFileSync(wav100, makeWav(100));
    expect(whisperTimeoutMsForWav(wav1, {})).toBe(45_000);
    expect(whisperTimeoutMsForWav(wav30, {})).toBe(75_000);
    expect(whisperTimeoutMsForWav(wav100, {})).toBe(180_000);
    expect(whisperTimeoutMsForWav(wav100, { STUDYDESK_WHISPER_TIMEOUT_MS: '12345' })).toBe(12345);
    expect(whisperTimeoutMsForWav(path.join(dir, 'missing.wav'), {})).toBe(45_000);
  });

  it('drain timeout is never shorter than a single whisper pass', async () => {
    const serviceModule = await import('../../src/plugins/video-distill/service');
    const transcriberModule = await import('../../src/main/transcriber');
    expect(serviceModule.AUDIO_DRAIN_MIN_TIMEOUT_MS).toBeGreaterThanOrEqual(
      transcriberModule.WHISPER_MIN_TIMEOUT_MS
    );
    expect(serviceModule.AUDIO_DRAIN_PER_CHUNK_TIMEOUT_MS).toBeGreaterThanOrEqual(
      transcriberModule.WHISPER_MIN_TIMEOUT_MS
    );
  });
});

describe('v0.7 A05 retryable ASR failures and task columns', () => {
  it('idempotently adds v0.7 columns to legacy distill_tasks and persists them', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const dbPath = path.join(tmpRoot, 'a05-legacy.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE distill_tasks (
        id TEXT PRIMARY KEY,
        pack_id TEXT,
        kind TEXT NOT NULL DEFAULT 'manual_notes',
        status TEXT NOT NULL DEFAULT 'queued',
        title TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL DEFAULT '',
        course TEXT NOT NULL DEFAULT '',
        lesson TEXT NOT NULL DEFAULT '',
        source_url TEXT NOT NULL DEFAULT '',
        local_path TEXT,
        day TEXT NOT NULL DEFAULT '',
        progress INTEGER NOT NULL DEFAULT 0,
        progress_label TEXT NOT NULL DEFAULT '',
        frame_count INTEGER NOT NULL DEFAULT 0,
        segment_count INTEGER NOT NULL DEFAULT 0,
        duration_seconds REAL,
        coverage_note TEXT NOT NULL DEFAULT '',
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO distill_tasks (id, status, day, created_at, updated_at)
      VALUES ('legacy-a05', 'ready_for_agent', '2026-12-24', '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z');
    `);
    db.close();
    const store = new TaskStore(dbPath);
    store.init();
    store.init();
    try {
      const columns = (
        (
          store as unknown as {
            db: { prepare: (sql: string) => { all: () => Array<{ name: string }> } };
          }
        ).db
          .prepare('PRAGMA table_info(distill_tasks)')
          .all() as Array<{ name: string }>
      ).map((row) => row.name);
      for (const name of [
        'failed_audio_chunks',
        'asr_provider',
        'audio_chunk_count',
        'frame_limit_reached',
        'replaced_frames',
        'ai_draft_path',
        'ai_draft_model',
        'ai_draft_at'
      ]) {
        expect(columns).toContain(name);
      }
      expect(store.getTask('legacy-a05')).toMatchObject({
        failedAudioChunks: 0,
        audioChunkCount: 0,
        frameLimitReached: false
      });
      const updated = store.updateTask({
        id: 'legacy-a05',
        failedAudioChunks: 2,
        asrProvider: 'openai-api',
        audioChunkCount: 5,
        frameLimitReached: true,
        aiDraftPath: 'drafts/legacy-a05.md',
        aiDraftModel: 'm',
        aiDraftAt: '2026-12-25T00:00:00.000Z'
      });
      expect(updated).toMatchObject({
        failedAudioChunks: 2,
        asrProvider: 'openai-api',
        audioChunkCount: 5,
        frameLimitReached: true,
        aiDraftPath: 'drafts/legacy-a05.md',
        aiDraftModel: 'm',
        aiDraftAt: '2026-12-25T00:00:00.000Z'
      });
    } finally {
      store.close();
    }
  });

  it('realtime ASR failure keeps the WAV, records failed chunk counts and can be retried offline', async () => {
    let fail = true;
    const fixture = setupFixture('a05-realtime-retry', {
      transcribe: async () => {
        if (fail) return { ok: false, error: 'whisper-cli not installed' };
        return {
          ok: true,
          segments: [{ time: 0, text: '离线重试成功' }],
          engine: 'whisper-cli',
          detail: 'whisper-cli · ggml-test.bin'
        };
      }
    });
    try {
      const url = 'http://127.0.0.1:9/a05.html';
      const seq = captureFrameSequence([{ png: makePng(40, 40, 40), anchorSeconds: 0, url }]);
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: 'a05',
          course: 'a05 课程',
          detectionMode: 'scene',
          captureAudio: true
        },
        seq.captureFrame
      );
      const taskId = started.task!.id;
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1);
      const result = await fixture.service.ingestAudioChunk({
        taskId,
        wav: makeWav(1),
        durationSeconds: 1,
        windowEndSeconds: 1,
        sampleRate: 16_000
      });
      expect(result.ok).toBe(true);
      expect(result.segments).toBe(0);
      let task = fixture.tasks.getTask(taskId);
      expect(task?.failedAudioChunks).toBe(1);
      expect(task?.pendingAudioChunks).toBe(0);
      expect(task?.coverageNote).toContain('转写失败 1 段');
      const audioCard = fixture.store.listDay(DAY).find((card) => Boolean(card.audio));
      expect(audioCard).toBeDefined();
      expect(fs.existsSync(fixture.store.resolveAsset(audioCard!.audio!))).toBe(true);
      expect(fixture.store.readCardWithMeta(audioCard!.id)?.transcript).toEqual([]);

      await fixture.service.stopWebDistill();
      fail = false;
      const retried = await fixture.service.runOfflineAsr(taskId);
      expect(retried.ok).toBe(true);
      task = fixture.tasks.getTask(taskId);
      expect(task?.pendingAudioChunks).toBe(0);
      expect(task?.failedAudioChunks).toBe(0);
      expect(task?.segmentCount).toBe(1);
      expect(fixture.transcribeCalls.length).toBe(2);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('offline partial failure never zeros pending chunks and retry only re-runs failed segments', async () => {
    let call = 0;
    const fixture = setupFixture('a05-offline-partial', {
      transcribe: async () => {
        call += 1;
        if (call === 2) return { ok: false, error: 'segment 2 exploded' };
        return {
          ok: true,
          segments: [{ time: 0, text: `段 ${call}` }],
          engine: 'whisper-cli',
          detail: 'whisper-cli · ggml-test.bin'
        };
      }
    });
    try {
      const url = 'http://127.0.0.1:9/a05-offline.html';
      const seq = captureFrameSequence([{ png: makePng(30, 60, 90), anchorSeconds: 0, url }]);
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: 'a05o',
          course: 'a05o 课程',
          detectionMode: 'scene',
          captureAudio: true,
          asrMode: 'offline'
        },
        seq.captureFrame
      );
      const taskId = started.task!.id;
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1);
      for (let index = 0; index < 3; index += 1) {
        const chunk = await fixture.service.ingestAudioChunk({
          taskId,
          wav: makeWav(1),
          durationSeconds: 1,
          windowEndSeconds: 5 * (index + 1),
          sampleRate: 16_000,
          videoStartSeconds: 5 * index,
          videoEndSeconds: 5 * (index + 1)
        });
        expect(chunk.ok).toBe(true);
      }
      expect(fixture.tasks.getTask(taskId)?.pendingAudioChunks).toBe(3);
      await fixture.service.stopWebDistill();
      const firstRun = await fixture.service.runOfflineAsr(taskId);
      expect(firstRun.ok).toBe(true);
      let task = fixture.tasks.getTask(taskId);
      expect(task?.pendingAudioChunks).toBe(0);
      expect(task?.failedAudioChunks).toBe(1);
      expect(task?.segmentCount).toBe(2);
      expect(task?.status).toBe('ready_for_agent');
      expect(task?.coverageNote).toContain('部分完成');
      expect(task?.coverageNote).toContain('仍有 1 段未完成');
      expect(fixture.transcribeCalls.length).toBe(3);

      const secondRun = await fixture.service.runOfflineAsr(taskId);
      expect(secondRun.ok).toBe(true);
      task = fixture.tasks.getTask(taskId);
      expect(task?.pendingAudioChunks).toBe(0);
      expect(task?.failedAudioChunks).toBe(0);
      expect(task?.segmentCount).toBe(3);
      expect(fixture.transcribeCalls.length).toBe(4);
      expect(task?.coverageNote).toContain('离线 ASR 完成');
    } finally {
      await closeFixture(fixture);
    }
  });
});

describe('v0.7 A06 offline speed metadata and shared timeline remap', () => {
  it('persists playbackRate/rawDuration/window/normalized and remaps when ffmpeg is unavailable', async () => {
    const fixture = setupFixture('a06-offline-meta', {
      transcribe: async () => ({
        ok: true,
        segments: [{ time: 1, text: '三倍速片段' }],
        engine: 'whisper-cli',
        detail: 'whisper-cli · ggml-test.bin'
      })
    });
    const savedPath = process.env.PATH;
    const emptyBin = path.join(tmpRoot, 'empty-bin-a06');
    fs.mkdirSync(emptyBin, { recursive: true });
    try {
      process.env.PATH = emptyBin;
      const url = 'http://127.0.0.1:9/a06.html';
      const seq = captureFrameSequence([{ png: makePng(20, 40, 60), anchorSeconds: 0, url }]);
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: 'a06',
          course: 'a06 课程',
          detectionMode: 'scene',
          captureAudio: true,
          asrMode: 'offline'
        },
        seq.captureFrame
      );
      const taskId = started.task!.id;
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1);
      const ingested = await fixture.service.ingestAudioChunk({
        taskId,
        wav: makeWav(2),
        durationSeconds: 2,
        windowEndSeconds: 16,
        sampleRate: 16_000,
        videoStartSeconds: 10,
        videoEndSeconds: 16,
        playbackRate: 3
      });
      expect(ingested.ok).toBe(true);
      const audioCard = fixture.store.listDay(DAY).find((card) => Boolean(card.audio));
      expect(audioCard).toBeDefined();
      const audioAbs = fixture.store.resolveAsset(audioCard!.audio!);
      const meta = JSON.parse(fs.readFileSync(`${audioAbs}.meta.json`, 'utf8')) as Record<
        string,
        unknown
      >;
      expect(meta).toMatchObject({
        version: 1,
        taskId,
        cardId: audioCard!.id,
        playbackRate: 3,
        rawDurationSeconds: 2,
        videoStartSeconds: 10,
        videoEndSeconds: 16,
        normalized: false
      });
      await fixture.service.stopWebDistill();
      const run = await fixture.service.runOfflineAsr(taskId);
      expect(run.ok).toBe(true);
      const metaAfter = fixture.store.readCardWithMeta(audioCard!.id);
      expect(metaAfter?.transcript).toEqual([{ time: 3, text: '三倍速片段' }]);
      expect(metaAfter?.audioWindowStart).toBe(10);
      expect(metaAfter?.audioDurationSeconds).toBe(6);
    } finally {
      process.env.PATH = savedPath;
      await closeFixture(fixture);
    }
  });

  it('realtime path uses the same remap helper when atempo failed (rate applied)', async () => {
    const fixture = setupFixture('a06-realtime-remap', {
      transcribe: async () => ({
        ok: true,
        segments: [{ time: 1, text: '实时片段' }],
        engine: 'whisper-cli',
        detail: 'whisper-cli · ggml-test.bin'
      })
    });
    const savedPath = process.env.PATH;
    const emptyBin = path.join(tmpRoot, 'empty-bin-a06-rt');
    fs.mkdirSync(emptyBin, { recursive: true });
    try {
      process.env.PATH = emptyBin;
      const url = 'http://127.0.0.1:9/a06-rt.html';
      const seq = captureFrameSequence([{ png: makePng(25, 45, 65), anchorSeconds: 0, url }]);
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: 'a06rt',
          course: 'a06rt 课程',
          detectionMode: 'scene',
          captureAudio: true
        },
        seq.captureFrame
      );
      const taskId = started.task!.id;
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1);
      const ingested = await fixture.service.ingestAudioChunk({
        taskId,
        wav: makeWav(2),
        durationSeconds: 2,
        windowEndSeconds: 16,
        sampleRate: 16_000,
        videoStartSeconds: 10,
        videoEndSeconds: 16,
        playbackRate: 3
      });
      expect(ingested.ok).toBe(true);
      const audioCard = fixture.store.listDay(DAY).find((card) => Boolean(card.audio));
      await waitForCondition(
        () => Boolean(fixture.store.readCardWithMeta(audioCard!.id)?.transcript?.length),
        5_000,
        'realtime transcript to be persisted'
      );
      const meta = fixture.store.readCardWithMeta(audioCard!.id);
      expect(meta?.transcript).toEqual([{ time: 3, text: '实时片段' }]);
      expect(
        remapTranscriptToVideoTimeline([{ time: 1, text: 'x' }], {
          playbackRate: 3,
          normalizedTo1x: false
        })
      ).toEqual([{ time: 3, text: 'x' }]);
      expect(
        remapTranscriptToVideoTimeline([{ time: 1, text: 'x' }], {
          playbackRate: 3,
          normalizedTo1x: true
        })
      ).toEqual([{ time: 1, text: 'x' }]);
    } finally {
      process.env.PATH = savedPath;
      await closeFixture(fixture);
    }
  });
});

describe('v0.7 A07 offline ASR cancellation and single-flight', () => {
  it('cancelTask stops the offline loop and a cancelled task never flips back', async () => {
    const fixture = setupFixture('a07-cancel', {
      transcribe: async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return {
          ok: true,
          segments: [{ time: 0, text: '段' }],
          engine: 'whisper-cli',
          detail: 'whisper-cli · ggml-test.bin'
        };
      }
    });
    try {
      const url = 'http://127.0.0.1:9/a07.html';
      const seq = captureFrameSequence([{ png: makePng(90, 90, 90), anchorSeconds: 0, url }]);
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: 'a07',
          course: 'a07 课程',
          detectionMode: 'scene',
          captureAudio: true,
          asrMode: 'offline'
        },
        seq.captureFrame
      );
      const taskId = started.task!.id;
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1);
      for (let index = 0; index < 3; index += 1) {
        await fixture.service.ingestAudioChunk({
          taskId,
          wav: makeWav(1),
          durationSeconds: 1,
          windowEndSeconds: 5 * (index + 1),
          sampleRate: 16_000,
          videoStartSeconds: 5 * index,
          videoEndSeconds: 5 * (index + 1)
        });
      }
      await fixture.service.stopWebDistill();
      const run = fixture.service.runOfflineAsr(taskId);
      await waitForCondition(() => fixture.transcribeCalls.length >= 1, 2000, 'first offline call');
      const cancelled = fixture.service.cancelTask(taskId);
      expect(cancelled.ok).toBe(true);
      expect(cancelled.task?.status).toBe('cancelled');
      await run;
      await new Promise((resolve) => setTimeout(resolve, 120));
      const task = fixture.tasks.getTask(taskId);
      expect(task?.status).toBe('cancelled');
      expect(fixture.transcribeCalls.length).toBeLessThan(3);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('rejects re-entry for the same task while different tasks run independently', async () => {
    const fixture = setupFixture('a07-singleflight', {
      transcribe: async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return {
          ok: true,
          segments: [{ time: 0, text: '独立任务' }],
          engine: 'whisper-cli',
          detail: 'whisper-cli · ggml-test.bin'
        };
      }
    });
    try {
      const makeOfflineTask = async (name: string): Promise<string> => {
        const url = `http://127.0.0.1:9/a07-${name}.html`;
        const seq = captureFrameSequence([{ png: makePng(15, 25, 35), anchorSeconds: 0, url }]);
        const started = await fixture.service.startWebDistill(
          {
            mode: 'auto_capture',
            url,
            title: name,
            course: `${name} 课程`,
            detectionMode: 'scene',
            captureAudio: true,
            asrMode: 'offline'
          },
          seq.captureFrame
        );
        const taskId = started.task!.id;
        await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1);
        await fixture.service.ingestAudioChunk({
          taskId,
          wav: makeWav(1),
          durationSeconds: 1,
          windowEndSeconds: 1,
          sampleRate: 16_000
        });
        await fixture.service.stopWebDistill();
        return taskId;
      };
      const taskA = await makeOfflineTask('a');
      const taskB = await makeOfflineTask('b');
      const runA = fixture.service.runOfflineAsr(taskA);
      const runB = fixture.service.runOfflineAsr(taskB);
      const dup = await fixture.service.runOfflineAsr(taskA);
      expect(dup.ok).toBe(false);
      expect(dup.error).toContain('正在运行');
      const [doneA, doneB] = await Promise.all([runA, runB]);
      expect(doneA.ok).toBe(true);
      expect(doneB.ok).toBe(true);
      expect(fixture.tasks.getTask(taskA)?.pendingAudioChunks).toBe(0);
      expect(fixture.tasks.getTask(taskB)?.pendingAudioChunks).toBe(0);
    } finally {
      await closeFixture(fixture);
    }
  });
});

describe('v0.7 A08 locked ASR provider, honest labels and transcriptSource', () => {
  it('locks asrProvider at task creation and keeps the label truthful after settings change', async () => {
    let provider: 'local-whisper' | 'macos-speech' | 'openai-api' = 'openai-api';
    const fixture = setupFixture('a08-lock', {
      service: {
        getDefaultAsrProvider: () => provider
      }
    });
    try {
      const url = 'http://127.0.0.1:9/a08.html';
      const seq = captureFrameSequence([{ png: makePng(55, 65, 75), anchorSeconds: 0, url }]);
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: 'a08',
          course: 'a08 课程',
          detectionMode: 'scene',
          captureAudio: true
        },
        seq.captureFrame
      );
      const taskId = started.task!.id;
      expect(started.task?.asrProvider).toBe('openai-api');
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1);

      provider = 'local-whisper';
      await fixture.service.ingestAudioChunk({
        taskId,
        wav: makeWav(1),
        durationSeconds: 1,
        windowEndSeconds: 1,
        sampleRate: 16_000
      });
      const context = fixture.transcribeCalls[0]?.context as { provider?: string } | undefined;
      expect(context?.provider).toBe('openai-api');
      const task = fixture.tasks.getTask(taskId);
      expect(task?.asrProvider).toBe('openai-api');
      expect(task?.coverageNote).toContain('自配 API 端点转写');
      expect(task?.coverageNote).not.toContain('本机 Whisper 转写');
      await fixture.service.stopWebDistill();

      const second = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: 'http://127.0.0.1:9/a08-2.html',
          title: 'a08b',
          course: 'a08b 课程',
          detectionMode: 'scene',
          captureAudio: true
        },
        captureFrameSequence([
          { png: makePng(56, 66, 76), anchorSeconds: 0, url: 'http://127.0.0.1:9/a08-2.html' }
        ]).captureFrame
      );
      expect(second.task?.asrProvider).toBe('local-whisper');
      await fixture.service.stopWebDistill();
    } finally {
      await closeFixture(fixture);
    }
  });

  it('maps transcriptSource to local-whisper / macos-speech / openai-api:<model>', () => {
    expect(
      transcriptSourceLabel(
        { ok: true, engine: 'whisper-cli', detail: 'whisper-cli · ggml-large-v3.bin' },
        undefined
      )
    ).toBe('local-whisper');
    expect(
      transcriptSourceLabel({ ok: true, engine: 'macos-speech', detail: 'macos-speech · zh-CN' })
    ).toBe('macos-speech');
    expect(
      transcriptSourceLabel({ ok: true, engine: 'openai-api', detail: 'openai-api · whisper-1' })
    ).toBe('openai-api:whisper-1');
    expect(transcriptSourceLabel({ ok: false, engine: 'whisper-cli' })).toBeNull();
    expect(asrProviderLabel('local-whisper')).toBe('本机 Whisper 转写');
    expect(asrProviderLabel('macos-speech')).toBe('macOS Speech 转写');
    expect(asrProviderLabel('openai-api')).toBe('自配 API 端点转写');
  });

  it('SettingsAwareTranscriber honours the task-locked provider context over global settings', async () => {
    const dir = path.join(tmpRoot, 'a08-transcriber');
    fs.mkdirSync(dir, { recursive: true });
    const whisperScript = makeNodeScript(
      dir,
      'whisper-cli',
      `const fs = require('node:fs');
const args = process.argv.slice(2);
const of = args[args.indexOf('-of') + 1];
fs.writeFileSync(of + '.json', JSON.stringify({
  transcription: [{ offsets: { from: 0, to: 1000 }, text: '本地锁定转写' }]
}));`
    );
    const modelPath = path.join(dir, 'ggml-test.bin');
    const modelHeader = Buffer.alloc(64);
    modelHeader.write('lmgg');
    [51865, 1500, 384, 6, 4, 448, 384, 6, 4, 80, 1].forEach((value, index) =>
      modelHeader.writeInt32LE(value, 4 + index * 4)
    );
    fs.writeFileSync(modelPath, modelHeader);
    fs.truncateSync(modelPath, MIN_WHISPER_MODEL_BYTES);
    const modelFd = fs.openSync(modelPath, 'r+');
    try {
      fs.writeSync(modelFd, Buffer.from([1]), 0, 1, MIN_WHISPER_MODEL_BYTES - 1);
    } finally {
      fs.closeSync(modelFd);
    }
    const wavPath = path.join(dir, 'one.wav');
    fs.writeFileSync(wavPath, makeWav(1));
    let hits = 0;
    const server = await startJsonServer((req, res) => {
      if (req.url !== '/v1/audio/transcriptions') {
        sendJson(res, 404, {});
        return;
      }
      hits += 1;
      sendJson(res, 200, { text: '远端转写', segments: [{ start: 0, text: '远端转写' }] });
    });
    try {
      const openAiConfig: OpenAiEndpointConfig = {
        enabled: true,
        baseUrl: `${server.url}/v1`,
        apiKey: 'sk-lock-test',
        model: 'whisper-1'
      };
      const settings = JSON.parse(JSON.stringify(DEFAULT_STUDYDESK_SETTINGS)) as StudyDeskSettings;
      settings.asr.provider = 'openai-api';
      settings.asr.openai = openAiConfig;
      const lockedToLocal = createTranscriber({
        helperPath: path.join(dir, 'missing-helper'),
        env: { PATH: '' },
        getSettings: () => settings,
        config: { whisperCliPath: whisperScript, whisperModelPath: modelPath }
      });
      const localResult = await lockedToLocal.transcribe(wavPath, { provider: 'local-whisper' });
      expect(localResult.ok).toBe(true);
      expect(hits).toBe(0);

      settings.asr.provider = 'local-whisper';
      const lockedToRemote = createTranscriber({
        helperPath: path.join(dir, 'missing-helper'),
        env: { PATH: '' },
        getSettings: () => settings,
        config: { whisperCliPath: whisperScript, whisperModelPath: modelPath }
      });
      const remoteResult = await lockedToRemote.transcribe(wavPath, { provider: 'openai-api' });
      expect(remoteResult.ok).toBe(true);
      expect(hits).toBe(1);
    } finally {
      await server.close();
    }
  });
});

describe('v0.7 A09 chunked ASR, retained frames and honest silence handling', () => {
  it('plans provider-sized chunks that respect duration and upload byte caps', () => {
    expect(ASR_CHUNK_LIMITS['openai-api'].maxSeconds).toBe(600);
    expect(ASR_CHUNK_LIMITS['openai-api'].maxBytes).toBe(18 * 1024 * 1024);
    expect(asrChunkLimitsFor('local-whisper').maxSeconds).toBe(900);
    const plan = planAudioChunks(3600, {
      maxSeconds: 600,
      maxBytes: 18 * 1024 * 1024,
      bytesPerSecond: 32_000
    });
    expect(plan.length).toBe(7);
    expect(plan[0]?.startSeconds).toBe(0);
    expect(plan[plan.length - 1]?.endSeconds).toBe(3600);
    for (const chunk of plan) {
      expect(chunk.endSeconds - chunk.startSeconds).toBeLessThanOrEqual(600);
      expect((chunk.endSeconds - chunk.startSeconds) * 32_000).toBeLessThanOrEqual(
        18 * 1024 * 1024
      );
    }
    expect(planAudioChunks(100, { maxSeconds: 900 })).toEqual([
      { index: 0, startSeconds: 0, endSeconds: 100 }
    ]);
    expect(planAudioChunks(0, { maxSeconds: 900 })).toEqual([]);
  });

  it('transcribeWavChunked offsets chunk timestamps and survives a single chunk failure', async () => {
    const fixture = setupFixture('a09-chunked', {
      transcribe: async () => ({
        ok: true,
        segments: [{ time: 1, text: '块内句子' }],
        engine: 'whisper-cli',
        detail: 'whisper-cli · m'
      })
    });
    try {
      const dir = path.join(fixture.root, 'a09');
      fs.mkdirSync(dir, { recursive: true });
      const wavPath = path.join(dir, 'long.wav');
      fs.writeFileSync(wavPath, makeWav(12));
      const outcome = await transcribeWavChunked(fixture.ctx, wavPath, {
        course: 'chunk 课程',
        provider: 'local-whisper',
        workDir: dir,
        maxChunkSeconds: 4
      });
      expect(outcome.chunkCount).toBe(3);
      expect(outcome.failedChunks).toBe(0);
      expect(outcome.segments.map((segment) => segment.time)).toEqual([1, 5, 9]);
      expect(outcome.source).toBe('local-whisper');

      let calls = 0;
      const failingFixture = setupFixture('a09-chunk-failure', {
        transcribe: async () => {
          calls += 1;
          if (calls === 2) return { ok: false, error: 'chunk 2 failed' };
          return {
            ok: true,
            segments: [{ time: 0, text: `块 ${calls}` }],
            engine: 'whisper-cli',
            detail: 'whisper-cli · m'
          };
        }
      });
      try {
        const failDir = path.join(failingFixture.root, 'a09');
        fs.mkdirSync(failDir, { recursive: true });
        const failWav = path.join(failDir, 'long.wav');
        fs.writeFileSync(failWav, makeWav(12));
        const failed = await transcribeWavChunked(failingFixture.ctx, failWav, {
          course: 'chunk 课程',
          provider: 'local-whisper',
          workDir: failDir,
          maxChunkSeconds: 4
        });
        expect(failed.chunkCount).toBe(3);
        expect(failed.failedChunks).toBe(1);
        expect(failed.errors).toHaveLength(1);
        expect(failed.segments.map((segment) => segment.time)).toEqual([0, 8]);
      } finally {
        await closeFixture(failingFixture);
      }
    } finally {
      await closeFixture(fixture);
    }
  });

  it('still saves extracted frames when ASR fails or the audio track is silent', async () => {
    const alwaysFail = setupFixture('a09-asr-fail', {
      transcribe: async () => ({ ok: false, error: 'whisper-cli not installed' })
    });
    try {
      const submitted = await alwaysFail.service.submitLocalVideo({
        filePath: sampleVideoPath,
        title: 'ASR 失败视频',
        course: 'ASR 失败课程',
        frameMode: 'interval',
        intervalSeconds: 1,
        runAsr: true
      });
      const task = await waitForTask(
        alwaysFail.tasks,
        submitted.task!.id,
        (item) => item.status === 'ready_for_agent' || item.status === 'failed'
      );
      expect(task.status).toBe('ready_for_agent');
      expect(task.frameCount).toBeGreaterThanOrEqual(1);
      expect(task.failedAudioChunks).toBeGreaterThanOrEqual(1);
      expect(task.pendingAudioChunks).toBe(0);
      expect(task.coverageNote).toContain('可提交离线 ASR 重试');
      const cards = alwaysFail.store.listDay(DAY);
      expect(cards.length).toBe(task.frameCount);
      for (const card of cards) {
        expect(fs.existsSync(alwaysFail.store.resolveAsset(card.image))).toBe(true);
      }
    } finally {
      await closeFixture(alwaysFail);
    }

    const silent = setupFixture('a09-silent', {
      transcribe: async () => ({ ok: false, error: 'whisper-cli 没有识别出语音' })
    });
    try {
      const submitted = await silent.service.submitLocalVideo({
        filePath: sampleSilentVideoPath,
        title: '静音音轨视频',
        course: '静音课程',
        frameMode: 'interval',
        intervalSeconds: 1,
        runAsr: true
      });
      const task = await waitForTask(
        silent.tasks,
        submitted.task!.id,
        (item) => item.status === 'ready_for_agent' || item.status === 'failed'
      );
      expect(task.status).toBe('ready_for_agent');
      expect(task.frameCount).toBeGreaterThanOrEqual(1);
      expect(silent.store.listDay(DAY).length).toBe(task.frameCount);
      expect(task.coverageNote).toContain('转写失败');
    } finally {
      await closeFixture(silent);
    }
  });
});

describe('v0.7 A10 uniform frame budget and estimated timestamps', () => {
  it('computes a dynamic resource budget and end-to-end buckets for a 90 minute lecture', () => {
    expect(MAX_SAMPLE_FRAMES).toBe(180);
    expect(effectiveIntervalSeconds(12, 5400)).toBeCloseTo(5400 / 179, 3);
    expect(effectiveIntervalSeconds(10, 120)).toBe(10);
    expect(effectiveIntervalSeconds(10, null)).toBe(10);
    expect(effectiveIntervalSeconds(12, 480)).toBe(12);
    const sampling = planLocalFrameSampling(5400, 12, 'hybrid');
    expect(sampling.budget).toBe(MAX_SAMPLE_FRAMES);
    expect(sampling.resourceLimited).toBe(true);
    expect(Math.ceil(5400 / sampling.effectiveIntervalSeconds)).toBeLessThanOrEqual(
      MAX_SAMPLE_FRAMES
    );
    const highChange22m = planLocalFrameSampling(1320, 12, 'hybrid');
    expect(highChange22m.budget).toBe(MAX_SAMPLE_FRAMES);
    expect(highChange22m.resourceLimited).toBe(false);
    expect(highChange22m.tailStartSeconds).toBe(1318);
    const buckets = planTimeBuckets(5400, 40);
    expect(buckets).toHaveLength(40);
    expect(buckets[0]?.startSeconds).toBe(0);
    expect(buckets[buckets.length - 1]?.endSeconds).toBe(5400);
    for (let index = 1; index < buckets.length; index += 1) {
      expect(buckets[index]?.startSeconds).toBe(buckets[index - 1]?.endSeconds);
      expect(
        (buckets[index]?.endSeconds ?? 0) - (buckets[index]?.startSeconds ?? 0)
      ).toBeLessThanOrEqual(135);
    }
  });

  it('hybrid extraction spreads frames across the whole video without a 40-frame ceiling', async () => {
    const dir = path.join(tmpRoot, 'a10-video');
    fs.mkdirSync(dir, { recursive: true });
    const videoPath = path.join(dir, 'long20s.mp4');
    runFfmpeg([
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=160x90:rate=5:duration=20',
      '-c:v',
      'mpeg4',
      '-q:v',
      '8',
      '-pix_fmt',
      'yuv420p',
      videoPath
    ]);
    const fixture = setupFixture('a10-extract');
    try {
      const workDir = path.join(dir, 'frames');
      fs.mkdirSync(workDir, { recursive: true });
      const { extractFrames } = await import('../../src/plugins/video-distill/localSplit');
      const frames = await extractFrames(videoPath, {
        frameMode: 'hybrid',
        intervalSeconds: 0.2,
        durationSeconds: 20,
        workDir
      });
      expect(frames.length).toBeGreaterThan(40);
      expect(frames.length).toBeLessThanOrEqual(MAX_SAMPLE_FRAMES);
      expect(frames[0]!.t).toBeLessThan(1.5);
      expect(frames[frames.length - 1]!.t).toBeGreaterThan(18);
    } finally {
      await closeFixture(fixture);
    }
  }, 60_000);

  it('marks estimated timestamps explicitly in card notes and coverage notes', () => {
    const note = formatFrameNote({
      index: 0,
      total: 1,
      t: 12,
      estimated: true,
      frameMode: 'interval',
      intervalSeconds: 12
    });
    expect(note).toContain('时间戳为按片长估算');
    const coverage = buildCoverageNote({
      filePath: '/tmp/x.mp4',
      frameMode: 'interval',
      intervalSeconds: 12,
      effectiveInterval: 135,
      frameCount: 40,
      probe: {
        durationSeconds: 5400,
        width: 1280,
        height: 720,
        hasAudio: false,
        audioDurationSeconds: null
      },
      wavBuffer: null,
      audioSeconds: null,
      captureAudio: true,
      asrMode: 'realtime',
      runAsr: false,
      segmentCount: 0,
      transcriptSource: null,
      chunkCount: 0,
      failedChunks: 0,
      transcriptErrors: [],
      estimatedTimestamps: true
    });
    expect(coverage).toContain('时间戳为按片长估算');
    expect(coverage).toContain(`上限 ${MAX_SAMPLE_FRAMES} 帧`);
  });
});

describe('v0.7 A11 AbortSignal kills child processes and skips later expensive stages', () => {
  it('runCommand aborts with SIGTERM and rejects as aborted', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const pending = runCommand(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      timeoutMs: 30_000,
      signal: controller.signal
    });
    setTimeout(() => controller.abort(), 60);
    await expect(pending).rejects.toMatchObject({ kind: 'aborted' });
    expect(Date.now() - started).toBeLessThan(3000);
    await expect(
      runCommand(process.execPath, ['-e', '0'], {
        timeoutMs: 1000,
        signal: AbortSignal.abort()
      })
    ).rejects.toBeInstanceOf(CommandError);
  });

  it('cancelling a local split leaves a cancelled task, zero cards and no temp dirs', async () => {
    const fixture = setupFixture('a11-cancel-split');
    try {
      const dir = path.join(fixture.root, 'a11');
      fs.mkdirSync(dir, { recursive: true });
      const video = path.join(dir, 'ten.mp4');
      runFfmpeg([
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=320x180:rate=10:duration=10',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=16000:duration=10',
        '-c:v',
        'mpeg4',
        '-q:v',
        '8',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-shortest',
        video
      ]);
      const submitted = await fixture.service.submitLocalVideo({
        filePath: video,
        title: '取消拆分',
        course: '取消课程',
        frameMode: 'hybrid',
        intervalSeconds: 1,
        runAsr: true
      });
      const taskId = submitted.task!.id;
      const cancelled = fixture.service.cancelTask(taskId);
      expect(cancelled.ok).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(fixture.tasks.getTask(taskId)?.status).toBe('cancelled');
      expect(fixture.store.listDay(DAY)).toHaveLength(0);
      const tmpDir = path.join(fixture.store.root, 'tmp');
      expect(fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir).length : 0).toBe(0);

      const aborted = await runLocalVideoSplit({
        ctx: fixture.ctx,
        task: fixture.tasks.createTask({
          kind: 'local_video',
          status: 'preparing',
          title: '预取消',
          day: DAY
        }),
        filePath: video,
        sourceUrl: 'file:///tmp/ten.mp4',
        day: DAY,
        title: '预取消',
        subject: '',
        course: 'c',
        lesson: 'l',
        frameMode: 'interval',
        intervalSeconds: 1,
        runAsr: false,
        signal: AbortSignal.abort()
      }).catch((error: unknown) => error);
      expect((aborted as Error).name).toBe('SplitCancelledError');
    } finally {
      await closeFixture(fixture);
    }
  }, 60_000);
});

describe('v0.7 A13 non-standard ASR timestamps and error redaction', () => {
  it('does not fake time:0 for missing/invalid segment starts and marks timingUnknown', () => {
    const plain = parseOpenAiTranscriptionBody({ text: '只有纯文本' });
    expect(plain?.segments).toHaveLength(1);
    expect(plain?.segments[0]).toMatchObject({
      time: 0,
      text: '只有纯文本',
      timeEstimated: true
    });
    expect(plain?.segments[0]?.segmentId).toBeTruthy();
    expect(plain?.timingUnknown).toBe(true);

    const missing = parseOpenAiTranscriptionBody({
      segments: [{ text: '第一句' }, { text: '第二句话很长很长' }, { text: '第三句' }]
    });
    expect(missing?.timingUnknown).toBe(true);
    expect(missing?.timingEstimated).toBe(true);
    expect(missing?.segments.map((segment) => segment.time)).toEqual([0, 1, 2.6]);
    expect(missing?.segments.every((segment) => segment.timeEstimated === true)).toBe(true);
    expect(new Set(missing?.segments.map((segment) => segment.segmentId)).size).toBe(3);
    expect(missing?.segments.every((segment) => Boolean(segment.segmentId))).toBe(true);

    const reversed = parseOpenAiTranscriptionBody({
      segments: [
        { start: 10, text: '后' },
        { start: 2, text: '前' }
      ]
    });
    expect(reversed?.segments.map((segment) => segment.time)).toEqual([2, 10]);
    expect(reversed?.timingUnknown).toBe(false);
    expect(reversed?.segments.every((segment) => segment.timeEstimated !== true)).toBe(true);
    expect(reversed?.segments.every((segment) => Boolean(segment.segmentId))).toBe(true);

    const invalid = parseOpenAiTranscriptionBody({
      segments: [
        { start: 'abc', text: '甲' },
        { start: 5, text: '乙' }
      ]
    });
    expect(invalid).toBeNull();
    expect(
      parseOpenAiTranscriptionBody({ segments: [{ start: { seconds: 1 }, text: '甲' }] })
    ).toBeNull();
    expect(parseOpenAiTranscriptionBody({ segments: [{ start: null, text: '甲' }] })).toBeNull();
    const numericStringStart = parseOpenAiTranscriptionBody({
      segments: [
        { start: '3.5', text: '甲' },
        { start: 5, text: '乙' }
      ]
    });
    expect(numericStringStart?.timingUnknown).toBe(false);
    expect(numericStringStart?.segments.map((segment) => segment.time)).toEqual([3.5, 5]);
    expect(parseOpenAiTranscriptionBody({})).toBeNull();
  });

  it('redacts api keys and Bearer tokens on every error branch', async () => {
    expect(
      redactApiSecrets('bad key sk-secret-1 Authorization: Bearer abc.def-123', 'sk-secret-1')
    ).toBe('bad key [redacted] Authorization: Bearer [redacted]');
    const dir = path.join(tmpRoot, 'a13-redact');
    fs.mkdirSync(dir, { recursive: true });
    const wavPath = path.join(dir, 'one.wav');
    fs.writeFileSync(wavPath, makeWav(1));
    let mode: 'segment' | 'error' | 'plain' = 'segment';
    const apiKey = 'sk-super-secret-value';
    const server = await startJsonServer((_req, res) => {
      if (mode === 'error') {
        sendJson(res, 401, { error: `invalid key ${apiKey} header Bearer leaked.token` });
        return;
      }
      if (mode === 'plain') {
        sendJson(res, 200, { text: '只有纯文本' });
        return;
      }
      sendJson(res, 200, {
        segments: [{ text: '没有起点一' }, { text: '没有起点二' }]
      });
    });
    try {
      const transcriber = new OpenAiApiTranscriber(() => ({
        enabled: true,
        baseUrl: `${server.url}/v1`,
        apiKey,
        model: 'whisper-1'
      }));
      const segmentsResult = await transcriber.transcribe(wavPath);
      expect(segmentsResult.ok).toBe(true);
      if (segmentsResult.ok) {
        expect(segmentsResult.segments[0]?.time).toBe(0);
        expect(segmentsResult.segments[1]!.time).toBeGreaterThan(0);
        expect(segmentsResult.detail).toContain('timingUnknown');
      }

      mode = 'error';
      const errorResult = await transcriber.transcribe(wavPath);
      expect(errorResult.ok).toBe(false);
      if (!errorResult.ok) {
        expect(errorResult.error).toContain('[redacted]');
        expect(errorResult.error).not.toContain(apiKey);
        expect(errorResult.error).not.toContain('leaked.token');
      }

      mode = 'plain';
      const plainResult = await transcriber.transcribe(wavPath);
      expect(plainResult.ok).toBe(true);
      if (plainResult.ok) {
        expect(plainResult.segments).toHaveLength(1);
        expect(plainResult.segments[0]).toMatchObject({
          time: 0,
          text: '只有纯文本',
          timeEstimated: true
        });
        expect(plainResult.segments[0]?.segmentId).toBeTruthy();
        expect(plainResult.detail).toContain('timingUnknown');
      }
    } finally {
      await server.close();
    }
  });
});

describe('v0.7 A14 macOS Speech model preparation is decoupled from the recognition timeout', () => {
  it('runSpeechHelper extends the budget on [preparing-model] and completes a slow first-run prepare', async () => {
    const dir = path.join(tmpRoot, 'a14-helper');
    fs.mkdirSync(dir, { recursive: true });
    const helper = makeShScript(
      dir,
      'speech-helper',
      `echo "[preparing-model] installing locale zh-CN" >&2
sleep 1.6
echo "[preparing-model] done" >&2
sleep 0.03
printf 'RESULT:{"text":"ok","units":[{"start":0,"end":1,"text":"ok"}]}\\n'`
    );
    const outcome = await runSpeechHelper(helper, [], {
      recognitionTimeoutMs: 1200,
      prepareTimeoutMs: 8000
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.sawPrepareState).toBe(true);
    expect(outcome.timedOut).toBe(false);

    const transcriber = new MacSpeechTranscriber(helper, 'zh-CN', {
      STUDYDESK_SPEECH_TIMEOUT_MS: '1200',
      STUDYDESK_SPEECH_PREPARE_TIMEOUT_MS: '8000'
    });
    const result = await transcriber.transcribe(path.join(dir, 'unused.wav'));
    expect(result.ok).toBe(true);
  });

  it('kills a hung helper after the recognition budget when no prepare state is announced', async () => {
    const dir = path.join(tmpRoot, 'a14-timeout');
    fs.mkdirSync(dir, { recursive: true });
    const helper = makeNodeScript(dir, 'hung-helper', `setTimeout(() => process.exit(0), 5000);`);
    const started = Date.now();
    const outcome = await runSpeechHelper(helper, [], {
      recognitionTimeoutMs: 100,
      prepareTimeoutMs: 2000
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('ships --prepare-only and [preparing-model] status lines in the Swift helper', () => {
    const swift = fs.readFileSync(
      path.join(REPO_ROOT, 'resources', 'transcribe-macos.swift'),
      'utf8'
    );
    expect(swift).toContain('--prepare-only');
    expect(swift).toContain('[preparing-model]');
  });
});

describe('v0.7 A15 structured Chrome audio conversion failures', () => {
  it('classifies disabled / missing / timeout / decode failures and keeps raw audio', async () => {
    const dir = path.join(tmpRoot, 'a15-convert');
    fs.mkdirSync(dir, { recursive: true });
    const input = path.join(dir, 'recorded.webm');
    const output = path.join(dir, 'out.wav');
    fs.writeFileSync(input, Buffer.from('not really audio'));

    const disabled = await convertToWav16kMono(input, output, { ffmpegPath: null });
    expect(disabled).toMatchObject({
      ok: false,
      converted: false,
      timedOut: false,
      keptRawAudio: true,
      errorKind: 'ffmpeg-disabled'
    });

    const missing = await convertToWav16kMono(input, output, {
      ffmpegPath: path.join(dir, 'no-such-ffmpeg')
    });
    expect(missing).toMatchObject({
      ok: false,
      timedOut: false,
      keptRawAudio: true,
      errorKind: 'ffmpeg-missing'
    });

    const slow = makeShScript(dir, 'slow-ffmpeg', 'sleep 5');
    const timedOut = await convertToWav16kMono(input, output, {
      ffmpegPath: slow,
      timeoutMs: 1000
    });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.keptRawAudio).toBe(true);
    expect(timedOut.errorKind).toBe('timeout');
    expect(timedOut.error).toContain('超时');

    const failing = makeShScript(dir, 'fail-ffmpeg', 'echo decode-boom >&2; exit 1');
    const decodeFailed = await convertToWav16kMono(input, output, { ffmpegPath: failing });
    expect(decodeFailed.ok).toBe(false);
    expect(decodeFailed.timedOut).toBe(false);
    expect(decodeFailed.keptRawAudio).toBe(true);
    expect(decodeFailed.errorKind).toBe('decode-failed');
    expect(fs.existsSync(input)).toBe(true);
  });

  it('transcribeAudioFile exposes timedOut/keptRawAudio for a timed-out conversion', async () => {
    const dir = path.join(tmpRoot, 'a15-plugin');
    fs.mkdirSync(dir, { recursive: true });
    const input = path.join(dir, 'rec.webm');
    fs.writeFileSync(input, Buffer.from('raw-audio-bytes'));
    const slow = makeShScript(dir, 'slow-ffmpeg', 'sleep 5');
    const plugin = createTranscriberPlugin({
      transcriber: {
        name: 'stub',
        detail: 'stub',
        transcribe: async () => ({ ok: true, segments: [], engine: 'stub', detail: 'stub' })
      },
      ffmpegPath: slow,
      convertTimeoutMs: 1000
    });
    const outcome = await plugin.service.transcribeAudioFile({
      audioPath: input,
      wavPath: path.join(dir, 'out.wav'),
      extension: 'webm'
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.timedOut).toBe(true);
    expect(outcome.keptRawAudio).toBe(true);
    expect(outcome.audioPathUsed).toBe(input);
    expect(outcome.wavPath).toBeNull();
    expect(outcome.error).toContain('超时');
  }, 30_000);
});

describe('v0.7 A16 URL download temp dirs, terminal state and B06 form fidelity', () => {
  it('cleans per-download temp dirs on failure/cancel and never flips a cancelled task', async () => {
    const dir = path.join(tmpRoot, 'a16-bin');
    fs.mkdirSync(dir, { recursive: true });
    const failingYtDlp = makeShScript(
      dir,
      'yt-dlp',
      `out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi
  shift
done
dir=$(dirname "$out")
printf 'partial' > "$dir/video.mp4.part"
exit 1`
    );
    const savedPath = process.env.PATH;
    const fixture = setupFixture('a16-download');
    try {
      // Put the fake yt-dlp first on PATH.
      const binDir = path.join(dir, 'fail');
      fs.mkdirSync(binDir, { recursive: true });
      fs.copyFileSync(failingYtDlp, path.join(binDir, 'yt-dlp'));
      fs.chmodSync(path.join(binDir, 'yt-dlp'), 0o755);
      process.env.PATH = `${binDir}${path.delimiter}${savedPath}`;
      const started = await fixture.service.startWebDistill({
        mode: 'download_url',
        url: 'http://example.test/fail',
        title: '下载失败测试'
      });
      const task = await waitForTask(
        fixture.tasks,
        started.task!.id,
        (item) => item.status === 'failed'
      );
      expect(task.error).toContain('yt-dlp');
      const downloadsRoot = path.join(fixture.root, 'store', 'downloads');
      expect(fs.existsSync(downloadsRoot) ? fs.readdirSync(downloadsRoot) : []).toEqual([]);
    } finally {
      process.env.PATH = savedPath;
      await closeFixture(fixture);
    }
  });

  it('cancelling an in-flight download keeps the cancelled terminal state and cleans temp files', async () => {
    const dir = path.join(tmpRoot, 'a16-cancel-bin');
    fs.mkdirSync(dir, { recursive: true });
    const slowYtDlp = makeShScript(
      dir,
      'yt-dlp',
      `out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi
  shift
done
dir=$(dirname "$out")
printf 'partial' > "$dir/video.mp4.part"
sleep 5`
    );
    const savedPath = process.env.PATH;
    const fixture = setupFixture('a16-cancel');
    try {
      process.env.PATH = `${dir}${path.delimiter}${savedPath}`;
      const started = await fixture.service.startWebDistill({
        mode: 'download_url',
        url: 'http://example.test/slow',
        title: '下载取消测试'
      });
      const taskId = started.task!.id;
      await new Promise((resolve) => setTimeout(resolve, 60));
      const cancelled = fixture.service.cancelTask(taskId);
      expect(cancelled.task?.status).toBe('cancelled');
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(fixture.tasks.getTask(taskId)?.status).toBe('cancelled');
      const downloadsRoot = path.join(fixture.root, 'store', 'downloads');
      expect(fs.existsSync(downloadsRoot) ? fs.readdirSync(downloadsRoot) : []).toEqual([]);
      expect(fs.existsSync(slowYtDlp)).toBe(true);
    } finally {
      process.env.PATH = savedPath;
      await closeFixture(fixture);
    }
  });

  it('download_url honours metadata title, offline asrMode, frameMode and captureAudio', async () => {
    const dir = path.join(tmpRoot, 'a16-ok-bin');
    fs.mkdirSync(dir, { recursive: true });
    const okYtDlp = makeNodeScript(
      dir,
      'yt-dlp',
      `const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const out = args[args.indexOf('-o') + 1];
const dir = path.dirname(out);
const video = path.join(dir, 'video.mp4');
fs.copyFileSync(process.env.FAKE_VIDEO_SOURCE, video);
fs.writeFileSync(path.join(dir, 'video.info.json'), JSON.stringify({ title: process.env.FAKE_VIDEO_TITLE }));
process.stdout.write('downloaded\\n');`
    );
    const savedPath = process.env.PATH;
    const savedSource = process.env.FAKE_VIDEO_SOURCE;
    const savedTitle = process.env.FAKE_VIDEO_TITLE;
    const fixture = setupFixture('a16-ok', {
      transcribe: async () => {
        throw new Error('offline mode must not transcribe at download time');
      }
    });
    try {
      process.env.PATH = `${dir}${path.delimiter}${savedPath}`;
      process.env.FAKE_VIDEO_SOURCE = sampleVideoPath;
      process.env.FAKE_VIDEO_TITLE = '乙课真实标题';
      const started = await fixture.service.startWebDistill({
        mode: 'download_url',
        url: 'http://example.test/lesson-b',
        asrMode: 'offline',
        frameMode: 'interval',
        intervalSeconds: 1,
        captureAudio: true
      });
      expect(started.ok).toBe(true);
      const task = await waitForTask(
        fixture.tasks,
        started.task!.id,
        (item) => item.status === 'ready_for_agent' || item.status === 'failed',
        40_000
      );
      expect(task.status).toBe('ready_for_agent');
      expect(task.title).toBe('乙课真实标题');
      expect(task.asrMode).toBe('offline');
      expect(task.pendingAudioChunks).toBe(1);
      expect(task.coverageNote).toContain('抽帧模式=interval');
      expect(task.coverageNote).toContain('离线模式未运行转写');
      expect(fixture.transcribeCalls.length).toBe(0);
      expect(fs.existsSync(okYtDlp)).toBe(true);
      const downloadsRoot = path.join(fixture.root, 'store', 'downloads');
      expect(fs.existsSync(downloadsRoot) ? fs.readdirSync(downloadsRoot) : []).toEqual([]);
    } finally {
      process.env.PATH = savedPath;
      if (savedSource === undefined) delete process.env.FAKE_VIDEO_SOURCE;
      else process.env.FAKE_VIDEO_SOURCE = savedSource;
      if (savedTitle === undefined) delete process.env.FAKE_VIDEO_TITLE;
      else process.env.FAKE_VIDEO_TITLE = savedTitle;
      await closeFixture(fixture);
    }
  }, 60_000);
});

describe('v0.7 A17 real WAV audio duration is never faked with the container duration', () => {
  it('parses WAV buffer duration from the fmt/data chunks', () => {
    expect(wavBufferDurationSeconds(makeWav(2))).toBeCloseTo(2, 2);
    expect(wavBufferDurationSeconds(Buffer.alloc(10))).toBeNull();
    expect(wavBufferDurationSeconds(Buffer.alloc(100))).toBeCloseTo((100 - 44) / 32_000, 3);
  });

  it('a 10s video with a 2s audio track reports ~2s audio coverage, not 10s', async () => {
    const dir = path.join(tmpRoot, 'a17-video');
    fs.mkdirSync(dir, { recursive: true });
    const videoPath = path.join(dir, 'short-audio.mp4');
    runFfmpeg([
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x180:rate=10:duration=10',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=16000:duration=2',
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-c:v',
      'mpeg4',
      '-q:v',
      '8',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-t',
      '10',
      videoPath
    ]);
    const fixture = setupFixture('a17-split');
    try {
      const submitted = await fixture.service.submitLocalVideo({
        filePath: videoPath,
        title: '短音轨长视频',
        course: '短音轨课程',
        frameMode: 'interval',
        intervalSeconds: 3,
        runAsr: false
      });
      const task = await waitForTask(
        fixture.tasks,
        submitted.task!.id,
        (item) => item.status === 'ready_for_agent' || item.status === 'failed',
        40_000
      );
      expect(task.status).toBe('ready_for_agent');
      expect(task.durationSeconds ?? 0).toBeGreaterThan(9);
      const audioCard = fixture.store.listDay(DAY).find((card) => Boolean(card.audio));
      expect(audioCard).toBeDefined();
      const meta = fixture.store.readCardWithMeta(audioCard!.id);
      expect(meta?.audioDurationSeconds ?? 0).toBeGreaterThan(1.5);
      expect(meta?.audioDurationSeconds ?? 0).toBeLessThan(3);
      expect(task.coverageNote).toContain('音轨真实时长');
      expect(task.coverageNote).toContain('小于容器');
    } finally {
      await closeFixture(fixture);
    }
  }, 60_000);
});

describe('v0.7 B02/B03 capture gaps and lesson-switch pause', () => {
  it('counts captureFrame() null results as gaps without failing the task', async () => {
    const fixture = setupFixture('b02-null');
    try {
      const url = 'http://127.0.0.1:9/b02.html';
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
      } | null> => {
        calls += 1;
        if (calls <= 2) return null;
        return {
          png: makePng(10, 20, 30),
          anchorSeconds: 0,
          durationSeconds: 60,
          title: 'b02',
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
          title: 'b02',
          course: 'b02 课程',
          detectionMode: 'scene',
          captureAudio: false
        },
        captureFrame
      );
      const taskId = started.task!.id;
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1);
      await waitForCondition(
        () => Boolean(fixture.tasks.getTask(taskId)?.coverageNote.includes('取帧失败缺口')),
        3000,
        'gap note'
      );
      expect(fixture.tasks.getTask(taskId)?.coverageNote).toContain('取帧失败缺口 2 次');
      await fixture.service.stopWebDistill();
      expect(fixture.tasks.getTask(taskId)?.status).toBe('ready_for_agent');
      expect(fixture.tasks.getTask(taskId)?.frameCount).toBe(1);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('pauses capture and marks awaiting ownership when the lesson URL changes (autoFinalize off)', async () => {
    const fixture = setupFixture('b03-switch', {
      service: { getAutoFinalizeOnLessonSwitch: () => false }
    });
    try {
      const urlA = 'http://127.0.0.1:9/b03-a.html';
      const urlB = 'http://127.0.0.1:9/b03-b.html';
      const seq = captureFrameSequence([
        { png: makePng(120, 10, 10), anchorSeconds: 0, url: urlA },
        { png: makePng(10, 120, 10), anchorSeconds: 1, url: urlB },
        { png: makePng(10, 10, 120), anchorSeconds: 2, url: urlB }
      ]);
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: urlA,
          title: 'b03',
          course: 'b03 课程',
          detectionMode: 'scene',
          captureAudio: false
        },
        seq.captureFrame
      );
      const taskId = started.task!.id;
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1);
      await waitForCondition(
        () => Boolean(fixture.tasks.getTask(taskId)?.progressLabel.includes('暂停抓帧')),
        3000,
        'lesson switch pause'
      );
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(fixture.service.getAutoCaptureState().capturedFrames).toBe(1);
      const cards = fixture.store.listDay(DAY);
      expect(cards).toHaveLength(1);
      expect(cards[0]?.courseUrl).toBe(urlA);
      expect(fixture.tasks.getTask(taskId)?.coverageNote).toContain('等待归属确认');
      const switched = await fixture.service.finalizeIfLessonSwitched(urlB);
      expect(switched.stopped).toBe(true);
      expect(fixture.tasks.getTask(taskId)?.status).toBe('ready_for_agent');
    } finally {
      await closeFixture(fixture);
    }
  });
});

describe('v0.7 E11/M04 promote precision and packId task resolution', () => {
  it('promoteManualSession honours explicit cardIds without mixing same-day manual cards', async () => {
    const fixture = setupFixture('e11-cardids');
    try {
      const base = {
        day: DAY,
        source: 'webview' as const,
        track: 'manual' as const,
        course: 'E11 课程',
        courseUrl: 'http://127.0.0.1:9/e11.html',
        width: 32,
        height: 18
      };
      fixture.store.saveCard({
        ...base,
        id: '20261224-100000-e111',
        created: '2026-12-24T10:00:00+08:00',
        anchorSeconds: 1,
        note: 'a1',
        transcript: [{ time: 0, text: 'a1' }],
        png: makePng(1, 2, 3)
      });
      fixture.store.saveCard({
        ...base,
        id: '20261224-100100-e112',
        created: '2026-12-24T10:01:00+08:00',
        anchorSeconds: 2,
        note: 'a2',
        transcript: [],
        png: makePng(2, 3, 4)
      });
      fixture.store.saveCard({
        ...base,
        id: '20261224-100200-e113',
        created: '2026-12-24T10:02:00+08:00',
        anchorSeconds: 3,
        note: 'other',
        transcript: [
          { time: 0, text: 'other1' },
          { time: 2, text: 'other2' }
        ],
        png: makePng(3, 4, 5)
      });
      const promoted = fixture.service.promoteManualSession({
        day: DAY,
        cardIds: ['20261224-100000-e111', '20261224-100100-e112'],
        title: '精准入池'
      } as Parameters<VideoDistillServiceImpl['promoteManualSession']>[0]);
      expect(promoted.ok).toBe(true);
      expect(promoted.task?.frameCount).toBe(2);
      expect(promoted.task?.segmentCount).toBe(1);
      expect(promoted.task?.coverageNote).toContain('2 张手动卡片');

      const unknown = fixture.service.promoteManualSession({
        day: DAY,
        cardIds: ['missing-card-id']
      } as Parameters<VideoDistillServiceImpl['promoteManualSession']>[0]);
      expect(unknown.ok).toBe(false);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('promoteManualSession resolves an explicit sessionId to the cards captured in that session', async () => {
    const fixture = setupFixture('e11-session');
    try {
      const url = 'http://127.0.0.1:9/e11-session.html';
      const seq = captureFrameSequence([
        { png: makePng(10, 10, 200), anchorSeconds: 0, url },
        { png: makePng(200, 10, 10), anchorSeconds: 5, url }
      ]);
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: '自动截图会话',
          course: 'E11 会话课程',
          detectionMode: 'scene',
          captureAudio: false
        },
        seq.captureFrame
      );
      const webTaskId = started.task!.id;
      await waitForTask(fixture.tasks, webTaskId, (task) => task.frameCount >= 2);
      await fixture.service.stopWebDistill();
      const promoted = fixture.service.promoteManualSession({
        sessionId: webTaskId,
        title: '按会话入池'
      } as Parameters<VideoDistillServiceImpl['promoteManualSession']>[0]);
      expect(promoted.ok).toBe(true);
      expect(promoted.task?.frameCount).toBe(2);
      expect(promoted.task?.packId).toBe(taskPackIdFor(webTaskId, DAY, 'E11 会话课程', url));
    } finally {
      await closeFixture(fixture);
    }
  });

  it('routes resolve packId only when exactly one ready_for_agent task matches (409 + candidates otherwise)', async () => {
    const fixture = setupFixture('m04-routes');
    fixture.routes.registerRoute(
      'video-distill',
      createVideoDistillRoutes(fixture.service, fixture.ctx)
    );
    const server = await startRouteServer(fixture.routes);
    try {
      const makeTask = (id: string, packId: string, status: DistillTask['status']): DistillTask =>
        fixture.tasks.createTask({
          id,
          packId,
          kind: 'web_distill',
          status,
          title: id,
          day: DAY
        });
      const packUnique = 'a'.repeat(32);
      makeTask('t-old', packUnique, 'distilled');
      makeTask('t-prep', packUnique, 'preparing');
      const ready = makeTask('t-ready', packUnique, 'ready_for_agent');
      const written = writeDistillNote(new NotesVault(fixture.vaultRoot), ready, {
        subject: '测试',
        course: '合成课程',
        lesson: '一讲',
        body: '有效课程笔记'
      });
      expect(written.ok).toBe(true);
      const okResponse = await fetch(`${server.url}/api/tasks/${packUnique}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'distilled', progress: 100 })
      });
      expect(okResponse.status).toBe(200);
      const okBody = (await okResponse.json()) as { ok: boolean; task: DistillTask };
      expect(okBody.task.id).toBe('t-ready');
      expect(okBody.task.status).toBe('distilled');
      expect(fixture.tasks.getTask('t-old')?.status).toBe('distilled');
      expect(fixture.tasks.getTask('t-prep')?.status).toBe('preparing');

      const packAmbiguous = 'b'.repeat(32);
      makeTask('t-r1', packAmbiguous, 'ready_for_agent');
      makeTask('t-r2', packAmbiguous, 'ready_for_agent');
      const conflict = await fetch(`${server.url}/api/tasks/${packAmbiguous}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'distilled' })
      });
      expect(conflict.status).toBe(409);
      const conflictBody = (await conflict.json()) as { ok: boolean; candidates?: string[] };
      expect(conflictBody.ok).toBe(false);
      expect(conflictBody.candidates?.sort()).toEqual(['t-r1', 't-r2']);
      expect(fixture.tasks.getTask('t-r1')?.status).toBe('ready_for_agent');

      const packNotReady = 'c'.repeat(32);
      makeTask('t-done', packNotReady, 'distilled');
      const notReady = await fetch(`${server.url}/api/tasks${'/'}${packNotReady}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'distilled' })
      });
      expect(notReady.status).toBe(409);
      const notReadyBody = (await notReady.json()) as { candidates?: string[] };
      expect(notReadyBody.candidates).toEqual(['t-done']);

      const direct = await fetch(`${server.url}/api/tasks/t-prep`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ progressLabel: '直接更新' })
      });
      expect(direct.status).toBe(200);
    } finally {
      await server.close();
      await closeFixture(fixture);
    }
  });
});

describe('v0.7 W07 graceful dispose persists interrupted sessions', () => {
  it('dispose() persists an explicit interrupted state and refuses new work', async () => {
    const fixture = setupFixture('w07-dispose', {
      disposeDrainTimeoutMs: 250,
      transcribe: async () => {
        await new Promise((resolve) => setTimeout(resolve, 600));
        return {
          ok: true,
          segments: [{ time: 0, text: '来不及落盘' }],
          engine: 'whisper-cli',
          detail: 'whisper-cli · ggml-test.bin'
        };
      }
    });
    const url = 'http://127.0.0.1:9/w07.html';
    const seq = captureFrameSequence([{ png: makePng(5, 5, 5), anchorSeconds: 0, url }]);
    const started = await fixture.service.startWebDistill(
      {
        mode: 'auto_capture',
        url,
        title: 'w07',
        course: 'w07 课程',
        detectionMode: 'scene',
        captureAudio: true
      },
      seq.captureFrame
    );
    const taskId = started.task!.id;
    await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1);
    void fixture.service.ingestAudioChunk({
      taskId,
      wav: makeWav(1),
      durationSeconds: 1,
      windowEndSeconds: 1,
      sampleRate: 16_000
    });
    const startedAt = Date.now();
    await fixture.service.dispose();
    expect(Date.now() - startedAt).toBeLessThan(2000);
    const task = fixture.tasks.getTask(taskId);
    // Item 301: a quit must not turn web-auto work into a dead-end failure;
    // the same `preparing` enum + interrupted marker keeps it resumable.
    expect(task?.status).toBe('preparing');
    expect(task?.interruptedAt).toBeTruthy();
    expect(task?.progressLabel).toContain('已暂停');
    expect(task?.pendingAudioChunks).toBeGreaterThanOrEqual(1);
    expect(task?.coverageNote).toContain('应用退出中断');
    const after = await fixture.service.startWebDistill(
      { mode: 'auto_capture', url, title: 'after', captureAudio: false },
      seq.captureFrame
    );
    expect(after.ok).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 700));
    fixture.tasks.close();
    fixture.annotations.close();
    fixture.store.close();
  }, 30_000);
});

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
