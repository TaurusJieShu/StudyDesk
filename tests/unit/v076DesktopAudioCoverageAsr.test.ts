import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import jpeg from 'jpeg-js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const noop = (): void => undefined;
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/studydesk-w70-mock',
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
import { StudyStore } from '../../src/entities/store/studyStore';
import {
  formatTaskHumanSummary,
  inspectTaskMaterials,
  parseRecordedAudioSeconds
} from '../../src/entities/store/taskInspector';
import {
  MAX_IPC_IMAGE_BYTES,
  assetContentTypeForPath,
  handleCardGetById,
  handleCardInsertInlineImage,
  handleTasksAddFrame,
  imageDimensionsForBuffer,
  parseInlineImageDataUrl,
  resolveExtensionCaptureDurationSeconds,
  resolveExtensionCaptureFlags
} from '../../src/main/main';
import { OpenAiApiTranscriber, isLoopbackOrPrivateBaseUrl } from '../../src/main/transcriber';
import {
  analyzeTaskCoverage,
  buildTaskCoverageReport
} from '../../src/plugins/video-distill/coverageBackfill';
import { createVideoDistillRoutes } from '../../src/plugins/video-distill/routes';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import { readWavInfo } from '../../src/plugins/transcriber/audioConvert';
import { IPC } from '../../src/shared/ipc';
import { buildQuickTaskSummary } from '../../src/renderer/src/ui/taskHumanSummary';
import { canonicalizeLessonUrl } from '../../src/shared/url';

const DAY = '2026-12-25';
const NEXT_DAY = '2026-12-26';
const COURSE = 'W70 扩展音频课程';
const LESSON_URL = 'https://www.bilibili.com/video/BV1w70lesson';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const TINY_PNG = Buffer.from(TINY_PNG_BASE64, 'base64');
// Genuine libwebp-encoded 2x2 lossless WebP (decodes cleanly via libwebp/ffmpeg/Chromium).
const WEBP_BYTES = Buffer.from('UklGRhwAAABXRUJQVlA4TA8AAAAvAUAAAAcQ9Y/+ByKi/wEA', 'base64');
const JPEG_BYTES = Buffer.from(
  jpeg.encode({ width: 2, height: 2, data: Buffer.alloc(2 * 2 * 4, 255) }, 80).data
);

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const MAIN_SOURCE = path.join(REPO_ROOT, 'src/main/main.ts');
const PRELOAD_SOURCE = path.join(REPO_ROOT, 'src/preload/app.ts');

let tmpRoot = '';
let webmFixturePath = '';

function runFfmpeg(args: string[]): void {
  const result = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    encoding: 'utf8',
    timeout: 30_000
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `ffmpeg fixture failed: ${result.error?.message ?? String(result.stderr).slice(0, 300)}`
    );
  }
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-w70-asr-'));
  webmFixturePath = path.join(tmpRoot, 'fixture-recording.webm');
  runFfmpeg([
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=16000:duration=0.6',
    '-c:a',
    'libopus',
    '-b:a',
    '24k',
    webmFixturePath
  ]);
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function makeWav(seconds = 1, sampleRate = 16_000): Buffer {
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
  return buffer;
}

interface Fixture {
  root: string;
  store: StudyStore;
  tasks: TaskStore;
  annotations: AnnotationStore;
  events: EventBus;
  routes: PluginRouteRegistry;
  ctx: PluginKernelContext;
  service: VideoDistillServiceImpl;
  provider: { value: 'local-whisper' | 'macos-speech' | 'openai-api' };
  transcribeCalls: Array<{ wavPath: string; context?: unknown }>;
  setTranscribe: (
    fn: (
      wavPath: string,
      context?: unknown
    ) => Promise<
      | {
          ok: true;
          segments: Array<{ time: number; text: string }>;
          engine: string;
          detail: string;
        }
      | { ok: false; error: string }
    >
  ) => void;
}

function setupFixture(
  name: string,
  initialProvider: 'local-whisper' | 'openai-api' = 'local-whisper'
): Fixture {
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
  const provider = { value: initialProvider };
  const transcribeCalls: Array<{ wavPath: string; context?: unknown }> = [];
  let customTranscribe:
    | ((
        wavPath: string,
        context?: unknown
      ) => Promise<
        | {
            ok: true;
            segments: Array<{ time: number; text: string }>;
            engine: string;
            detail: string;
          }
        | { ok: false; error: string }
      >)
    | null = null;
  const transcriber: TranscriberLike = {
    name: 'whisper-cli',
    detail: 'whisper-cli · ggml-test.bin',
    transcribe: async (wavPath, context) => {
      transcribeCalls.push({ wavPath, context });
      if (customTranscribe) return customTranscribe(wavPath, context);
      const requested = (context as { provider?: string } | undefined)?.provider;
      const engine =
        requested === 'openai-api'
          ? 'openai-api'
          : requested === 'macos-speech'
            ? 'macos-speech'
            : 'whisper-cli';
      const detail =
        engine === 'openai-api'
          ? 'openai-api · whisper-1'
          : engine === 'macos-speech'
            ? 'macos-speech · zh-CN'
            : 'whisper-cli · ggml-test.bin';
      return {
        ok: true,
        segments: [{ time: 0, text: '转写出的老师原话' }],
        engine,
        detail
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
    transcribeCalls,
    setTranscribe: (fn) => {
      customTranscribe = fn;
    }
  };
}

async function closeFixture(fixture: Fixture): Promise<void> {
  await fixture.service.dispose().catch(() => undefined);
  fixture.tasks.close();
  fixture.annotations.close();
  fixture.store.close();
}

function saveCard(
  store: StudyStore,
  id: string,
  overrides: Partial<Parameters<StudyStore['saveCard']>[0]> = {}
): ReturnType<StudyStore['saveCard']> {
  return store.saveCard({
    id,
    day: DAY,
    created: `2026-12-25T09:00:${String(overrides.anchorSeconds ?? 0).padStart(2, '0')}.000+08:00`,
    source: 'extension',
    track: 'distill',
    course: COURSE,
    courseUrl: LESSON_URL,
    anchorSeconds: 0,
    width: 64,
    height: 36,
    png: TINY_PNG,
    ...overrides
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
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'not found' }));
        }
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: false,
              error: error instanceof Error ? error.message : String(error)
            })
          );
        }
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

describe('Item 248: extension promote splits into web_distill with unified audio stats', () => {
  it('merges 299 visual frames + 1 extension audio card into one idempotent web_distill task', async () => {
    const fixture = setupFixture('promote-299-plus-audio');
    try {
      const frameIds: string[] = [];
      for (let index = 0; index < 299; index += 1) {
        const id = `frame_${String(index).padStart(3, '0')}`;
        frameIds.push(id);
        if (index === 0 || index === 298) {
          // Only edge frames need real files on disk; saveCard does not decode PNG bytes.
          saveCard(fixture.store, id, {
            anchorSeconds: index,
            track: 'distill',
            courseUrl: `${LESSON_URL}?vd_source=abc`
          });
        } else {
          // Fast-path insert for the remaining 297 frames using the same store API.
          saveCard(fixture.store, id, { anchorSeconds: index, courseUrl: LESSON_URL });
        }
      }
      const audioRel = fixture.store.writeAudio(DAY, 'audio_ext_1', makeWav(1), 'wav');
      saveCard(fixture.store, 'audio_ext_1', {
        anchorSeconds: 3,
        track: 'distill',
        audio: audioRel,
        audioOnly: true,
        hasImage: false,
        audioWindowStart: 0,
        audioDurationSeconds: null,
        transcript: []
      });

      const promoteInput = {
        source: 'extension',
        kind: 'web_distill',
        sessionId: 42,
        day: DAY,
        course: COURSE,
        courseUrl: `${LESSON_URL}?spm_id_from=333.1007&t=42`,
        title: `${COURSE} · Web 自动截图蒸馏`,
        cardIds: frameIds,
        audioCardIds: ['audio_ext_1', 'audio_ext_1'],
        audioCardId: 'audio_ext_1',
        durationSeconds: 947.5,
        autoCapture: { audioDurationMs: 311_000 }
      } as Parameters<VideoDistillServiceImpl['promoteManualSession']>[0];
      const promoted = fixture.service.promoteManualSession(promoteInput);
      expect(promoted.ok).toBe(true);
      const task = promoted.task!;
      expect(task.kind).toBe('web_distill');
      expect(task.source).toBe('extension');
      expect(task.sessionId).toBe('42');
      expect(task.sourceUrl).toBe(canonicalizeLessonUrl(LESSON_URL));
      expect(task.frameCount).toBe(299);
      expect(task.audioChunkCount).toBe(1);
      expect(task.pendingAudioChunks).toBe(1);
      expect(task.failedAudioChunks).toBe(0);
      expect(task.segmentCount).toBe(0);
      expect(task.durationSeconds).toBe(947.5);
      expect(task.audioRecordedSeconds).toBe(311);
      expect(task.hasAudio).toBe(true);
      expect(task.audioCardIds).toEqual(['audio_ext_1']);
      expect(task.cardIds).toHaveLength(300);
      expect(fixture.store.readCard(DAY, frameIds[0]!)?.taskId).toBe(task.id);
      expect(fixture.store.readCard(DAY, 'audio_ext_1')?.taskId).toBe(task.id);
      const rows = fixture.tasks.listAudioChunks(task.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        cardId: 'audio_ext_1',
        source: 'extension-audio',
        status: 'pending',
        audioRelPath: audioRel,
        asrProvider: 'local-whisper'
      });

      // Re-promote is idempotent even when counts do not grow.
      const again = fixture.service.promoteManualSession(promoteInput);
      expect(again.ok).toBe(true);
      expect(again.task?.id).toBe(task.id);
      expect(fixture.tasks.listTasks({ kind: 'web_distill' })).toHaveLength(1);
      expect(fixture.tasks.listAudioChunks(task.id)).toHaveLength(1);

      // "先转写后 promote": an existing valid transcript is preserved and reconciled.
      fixture.store.setTranscript(
        DAY,
        'audio_ext_1',
        [{ time: 0, text: '老师原话已存在' }],
        audioRel,
        {
          audioWindowStart: 0,
          audioDurationSeconds: 311,
          transcriptSource: 'test'
        }
      );
      fixture.store.setTranscriptStatus(DAY, 'audio_ext_1', 'ok', null);
      const afterTranscribed = fixture.service.promoteManualSession(promoteInput);
      expect(afterTranscribed.ok).toBe(true);
      expect(afterTranscribed.task?.id).toBe(task.id);
      expect(afterTranscribed.task?.audioChunkCount).toBe(1);
      expect(afterTranscribed.task?.pendingAudioChunks).toBe(0);
      expect(afterTranscribed.task?.segmentCount).toBe(1);
      expect(afterTranscribed.task?.audioRecordedSeconds).toBe(311);
      const reconciledRows = fixture.tasks.listAudioChunks(task.id);
      expect(reconciledRows).toHaveLength(1);
      expect(reconciledRows[0]?.status).toBe('ok');
      expect(reconciledRows[0]?.segments).toEqual([{ time: 0, text: '老师原话已存在' }]);
      expect(fixture.store.readCard(DAY, 'audio_ext_1')?.transcript).toEqual([
        { time: 0, text: '老师原话已存在' }
      ]);
      fixture.provider.value = 'openai-api';
      const nextAudio = fixture.store.writeAudio(DAY, 'audio_ext_2', makeWav(1), 'wav');
      saveCard(fixture.store, 'audio_ext_2', {
        anchorSeconds: 4,
        track: 'distill',
        audio: nextAudio,
        audioOnly: true,
        hasImage: false,
        audioWindowStart: 4,
        transcript: []
      });
      const appended = fixture.service.promoteManualSession({
        ...promoteInput,
        audioCardIds: ['audio_ext_1', 'audio_ext_2']
      });
      expect(appended.ok).toBe(true);
      expect(appended.task?.id).toBe(task.id);
      expect(appended.task?.asrProvider).toBe('local-whisper');
      expect(
        fixture.tasks.listAudioChunks(task.id).find((row) => row.cardId === 'audio_ext_2')
          ?.asrProvider
      ).toBe('local-whisper');
    } finally {
      await closeFixture(fixture);
    }
  }, 30_000);

  it('"先 promote 后转写": runOfflineAsr reconciles a pending chunk from an existing card transcript without re-running ASR', async () => {
    const fixture = setupFixture('promote-then-transcribe');
    try {
      const audioRel = fixture.store.writeAudio(DAY, 'audio_late', makeWav(1), 'wav');
      saveCard(fixture.store, 'audio_late', {
        audio: audioRel,
        audioOnly: true,
        hasImage: false,
        transcript: []
      });
      const promoted = fixture.service.promoteManualSession({
        source: 'extension',
        kind: 'web_distill',
        sessionId: 'late-transcribe',
        day: DAY,
        course: COURSE,
        courseUrl: LESSON_URL,
        cardIds: ['audio_late'],
        audioCardIds: ['audio_late'],
        durationSeconds: 60
      } as Parameters<VideoDistillServiceImpl['promoteManualSession']>[0]);
      expect(promoted.ok).toBe(true);
      const taskId = promoted.task!.id;
      expect(fixture.tasks.listAudioChunks(taskId)[0]?.status).toBe('pending');

      fixture.store.setTranscript(
        DAY,
        'audio_late',
        [{ time: 0, text: '后台已完成转写' }],
        audioRel,
        {
          audioWindowStart: 0,
          audioDurationSeconds: 60
        }
      );
      fixture.store.setTranscriptStatus(DAY, 'audio_late', 'ok', null);
      const run = await fixture.service.runOfflineAsr(taskId);
      expect(run.ok).toBe(true);
      expect(run.processedChunks).toBe(1);
      expect(run.succeededChunks).toBe(1);
      expect(run.failedChunks).toBe(0);
      expect(run.newSegments).toBe(0);
      expect(fixture.transcribeCalls).toHaveLength(0);
      const task = fixture.tasks.getTask(taskId)!;
      expect(task.pendingAudioChunks).toBe(0);
      expect(task.failedAudioChunks).toBe(0);
      expect(task.segmentCount).toBe(1);
      expect(fixture.tasks.listAudioChunks(taskId)[0]?.status).toBe('ok');
      expect(fixture.store.readCard(DAY, 'audio_late')?.transcript).toEqual([
        { time: 0, text: '后台已完成转写' }
      ]);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('never steals cards owned by another task while persisting safe ownership', async () => {
    const fixture = setupFixture('promote-ownership');
    try {
      const foreignTask = fixture.tasks.createTask({
        kind: 'web_distill',
        status: 'ready_for_agent',
        title: 'foreign',
        day: DAY
      });
      saveCard(fixture.store, 'foreign_card', { taskId: foreignTask.id, anchorSeconds: 1 });
      saveCard(fixture.store, 'own_card', { anchorSeconds: 2 });
      const promoted = fixture.service.promoteManualSession({
        source: 'extension',
        kind: 'web_distill',
        sessionId: 'ownership-session',
        day: DAY,
        course: COURSE,
        courseUrl: LESSON_URL,
        cardIds: ['foreign_card', 'own_card']
      } as Parameters<VideoDistillServiceImpl['promoteManualSession']>[0]);
      expect(promoted.ok).toBe(true);
      expect(promoted.rejectedCardIds).toContain('foreign_card');
      expect(fixture.store.readCard(DAY, 'foreign_card')?.taskId).toBe(foreignTask.id);
      expect(fixture.store.readCard(DAY, 'own_card')?.taskId).toBe(promoted.task!.id);

      saveCard(fixture.store, 'claim_target', { taskId: null });
      expect(fixture.store.claimCardTaskId('claim_target', 'task-alpha')).toBe(true);
      expect(fixture.store.claimCardTaskId('claim_target', 'task-beta')).toBe(false);
      expect(fixture.store.claimCardTaskId('claim_target', 'task-alpha')).toBe(true);
      expect(fixture.store.readCard(DAY, 'claim_target')?.taskId).toBe('task-alpha');
      expect(fixture.store.claimCardTaskId('missing-card', 'task-alpha')).toBe(false);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('POST /api/tasks/promote validates audioCardIds and routes extension payloads to web_distill', async () => {
    const fixture = setupFixture('promote-route');
    fixture.routes.registerRoute(
      'video-distill',
      createVideoDistillRoutes(fixture.service, fixture.ctx)
    );
    const server = await startRouteServer(fixture.routes);
    try {
      saveCard(fixture.store, 'route_frame', { anchorSeconds: 1 });
      saveCard(fixture.store, 'route_audio', {
        audio: fixture.store.writeAudio(DAY, 'route_audio', makeWav(1), 'wav'),
        audioOnly: true,
        hasImage: false,
        transcript: []
      });
      const bad = await fetch(`${server.url}/api/tasks/promote`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ audioCardIds: 'not-an-array' })
      });
      expect(bad.status).toBe(400);

      const res = await fetch(`${server.url}/api/tasks/promote`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          source: 'extension',
          kind: 'web_distill',
          sessionId: 9,
          day: DAY,
          course: COURSE,
          courseUrl: `${LESSON_URL}?spm_id_from=1`,
          cardIds: ['route_frame'],
          audioCardIds: ['route_audio'],
          durationSeconds: 120
        })
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        ok: boolean;
        task: { id: string; kind: string; frameCount: number; audioChunkCount: number };
      };
      expect(body.ok).toBe(true);
      expect(body.task.kind).toBe('web_distill');
      expect(body.task.frameCount).toBe(1);
      expect(body.task.audioChunkCount).toBe(1);
    } finally {
      await server.close();
      await closeFixture(fixture);
    }
  });
});

describe('Item 248: capture metadata, webp MIME, unified inspector and quick summary stats', () => {
  it('resolves duration/audio flags from extension payloads and persists webp metadata', () => {
    expect(
      resolveExtensionCaptureDurationSeconds({
        videoDurationSeconds: 813.876,
        durationSeconds: 100
      })
    ).toBe(813.88);
    expect(resolveExtensionCaptureDurationSeconds({ durationSeconds: 120 })).toBe(120);
    expect(resolveExtensionCaptureDurationSeconds({})).toBeNull();
    expect(resolveExtensionCaptureFlags({ audioOnly: true }, { hasAudio: true })).toEqual({
      audioOnly: true,
      hasImage: false
    });
    expect(resolveExtensionCaptureFlags({ hasImage: false }, { hasAudio: true })).toEqual({
      audioOnly: true,
      hasImage: false
    });
    expect(resolveExtensionCaptureFlags({ label: 'distill-audio-1' }, { hasAudio: true })).toEqual({
      audioOnly: true,
      hasImage: false
    });
    expect(
      resolveExtensionCaptureFlags({ audioOnly: false, hasImage: true }, { hasAudio: true })
    ).toEqual({ audioOnly: false, hasImage: true });
    expect(assetContentTypeForPath('/tmp/card.webp')).toBe('image/webp');

    const fixture = setupFixture('webp-persist');
    try {
      const saved = fixture.store.saveCard({
        id: 'webp_card',
        day: DAY,
        created: new Date().toISOString(),
        source: 'extension',
        track: 'distill',
        course: COURSE,
        courseUrl: LESSON_URL,
        anchorSeconds: 10,
        imageExtension: 'webp',
        audio: null,
        audioOnly: true,
        hasImage: false,
        durationSeconds: 813.88,
        audioDurationSeconds: null,
        width: 32,
        height: 18,
        png: WEBP_BYTES
      });
      expect(saved.card.image).toMatch(/\.webp$/);
      expect(saved.card.audioOnly).toBe(true);
      expect(saved.card.hasImage).toBe(false);
      const meta = fixture.store.readCardWithMeta('webp_card');
      expect(meta?.durationSeconds).toBe(813.88);
      expect(meta?.audioDurationSeconds).toBeNull();
      expect(fixture.store.getCardById('webp_card')?.id).toBe('webp_card');
    } finally {
      fixture.tasks.close();
      fixture.annotations.close();
      fixture.store.close();
    }
  });

  it('shows 有录音 · 时长未知 (never 无录音) when audio exists but duration is unknown', () => {
    const quick = buildQuickTaskSummary({
      id: 't',
      packId: null,
      kind: 'web_distill',
      status: 'ready_for_agent',
      title: '扩展录音',
      subject: '',
      course: COURSE,
      lesson: '',
      sourceUrl: LESSON_URL,
      localPath: null,
      day: DAY,
      progress: 100,
      progressLabel: '',
      frameCount: 5,
      segmentCount: 0,
      durationSeconds: 300,
      coverageNote: '尚未记录秒数',
      audioChunkCount: 1,
      hasAudio: true,
      error: null,
      createdAt: '',
      updatedAt: ''
    });
    expect(quick.hasAudio).toBe(true);
    expect(quick.audioRecordedSeconds).toBe(0);
    expect(quick.pills).toContainEqual({ label: '有录音 · 时长未知', tone: 'warning' });
    expect(quick.pills.some((pill) => pill.label === '无录音')).toBe(false);
    expect(quick.needsAsrAction).toBe(true);
    expect(quick.headline).toContain('时长未知');

    const parsed = buildQuickTaskSummary({
      id: 't2',
      packId: null,
      kind: 'web_distill',
      status: 'ready_for_agent',
      title: '离线批处理',
      subject: '',
      course: COURSE,
      lesson: '',
      sourceUrl: LESSON_URL,
      localPath: null,
      day: DAY,
      progress: 100,
      progressLabel: '',
      frameCount: 5,
      segmentCount: 0,
      durationSeconds: 813.876,
      coverageNote:
        'Web 自动蒸馏（interval）：离线 ASR：已录制 2 段音频（400.0s WAV）待离线提交 ASR；duration_s=813.876。',
      error: null,
      createdAt: '',
      updatedAt: ''
    });
    expect(parsed.audioRecordedSeconds).toBe(400);
    expect(parsed.hasAudio).toBe(true);
    expect(parsed.pills.some((pill) => pill.label.includes('无录音'))).toBe(false);
  });

  it('counts card-level failed/empty audio in the inspector summary', async () => {
    const fixture = setupFixture('inspector-card-audio');
    try {
      const task = fixture.tasks.createTask({
        kind: 'web_distill',
        status: 'ready_for_agent',
        title: 'inspector',
        course: COURSE,
        sourceUrl: LESSON_URL,
        day: DAY,
        durationSeconds: 120
      });
      const failedRel = fixture.store.writeAudio(DAY, 'failed_card', makeWav(1), 'wav');
      saveCard(fixture.store, 'failed_card', {
        taskId: task.id,
        anchorSeconds: 10,
        audio: failedRel,
        audioOnly: true,
        hasImage: false,
        transcript: [],
        transcriptStatus: 'failed'
      });
      const pendingRel = fixture.store.writeAudio(DAY, 'pending_card', makeWav(1), 'wav');
      saveCard(fixture.store, 'pending_card', {
        taskId: task.id,
        anchorSeconds: 20,
        audio: pendingRel,
        audioOnly: true,
        hasImage: false,
        transcript: []
      });
      const snapshot = inspectTaskMaterials(
        {
          store: fixture.store,
          tasks: fixture.tasks,
          resolveAssetUrl: (rel) => `studydesk-asset://vault/${rel}`
        },
        task.id
      );
      expect(snapshot.hasAudio).toBe(true);
      expect(snapshot.failedAudioChunks).toBe(1);
      expect(snapshot.pendingAudioChunks).toBe(1);
      expect(snapshot.summary.hasAudio).toBe(true);
      expect(snapshot.summary.headline).not.toContain('无录音');
      expect(snapshot.summary.pills.some((pill) => pill.label === '有录音 · 时长未知')).toBe(true);
      expect(snapshot.summary.pills.some((pill) => pill.label === '无录音')).toBe(false);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('parses structured fields before notes and exposes all audio note patterns', () => {
    const base = {
      id: 'parse',
      packId: null,
      kind: 'web_distill' as const,
      status: 'ready_for_agent' as const,
      title: 't',
      subject: '',
      course: COURSE,
      lesson: '',
      sourceUrl: LESSON_URL,
      localPath: null,
      day: DAY,
      progress: 100,
      progressLabel: '',
      frameCount: 0,
      segmentCount: 0,
      durationSeconds: 500,
      coverageNote: '已录制 2 段音频（400.0s WAV）',
      error: null,
      createdAt: '',
      updatedAt: ''
    };
    expect(parseRecordedAudioSeconds(base, 0, [])).toBe(400);
    expect(parseRecordedAudioSeconds({ ...base, audioRecordedSeconds: 311.5 }, 0, [])).toBe(311.5);
    const summary = formatTaskHumanSummary(
      { ...base, audioRecordedSeconds: 311.5, hasAudio: true },
      {
        frameCount: 2,
        transcriptCount: 0,
        audioRecordedSeconds: 311.5,
        pendingAudioChunks: 0,
        failedAudioChunks: 0,
        hasForegroundNote: false,
        hasAudio: true
      }
    );
    expect(summary.audioRecordedSeconds).toBe(311.5);
    expect(summary.headline).toContain('5:12');
  });
});

describe('Item 250: coverage engine for extension-imported tasks', () => {
  it('computes duration, ranges, gaps, ratio and frameAnchorsSeconds with canonical sourceUrl', async () => {
    const fixture = setupFixture('coverage-extension');
    try {
      const rawLessonUrl = `${LESSON_URL}?spm_id_from=333.999&t=15`;
      saveCard(fixture.store, 'cov_f1', { anchorSeconds: 0, courseUrl: rawLessonUrl });
      saveCard(fixture.store, 'cov_f2', { anchorSeconds: 50, courseUrl: rawLessonUrl });
      saveCard(fixture.store, 'cov_f3', { anchorSeconds: 100, courseUrl: rawLessonUrl });
      const audioRel1 = fixture.store.writeAudio(DAY, 'cov_a1', makeWav(1), 'wav');
      const audioRel2 = fixture.store.writeAudio(DAY, 'cov_a2', makeWav(1), 'wav');
      saveCard(fixture.store, 'cov_a1', {
        anchorSeconds: 0,
        courseUrl: rawLessonUrl,
        audio: audioRel1,
        audioOnly: true,
        hasImage: false,
        audioWindowStart: 0,
        audioDurationSeconds: 60,
        transcript: []
      });
      saveCard(fixture.store, 'cov_a2', {
        anchorSeconds: 80,
        courseUrl: rawLessonUrl,
        audio: audioRel2,
        audioOnly: true,
        hasImage: false,
        audioWindowStart: 80,
        audioDurationSeconds: 40,
        transcript: []
      });
      const promoted = fixture.service.promoteManualSession({
        source: 'extension',
        kind: 'web_distill',
        sessionId: 'coverage-session',
        day: DAY,
        course: COURSE,
        courseUrl: rawLessonUrl,
        cardIds: ['cov_f1', 'cov_f2', 'cov_f3'],
        audioCardIds: ['cov_a1', 'cov_a2'],
        durationSeconds: 120
      } as Parameters<VideoDistillServiceImpl['promoteManualSession']>[0]);
      expect(promoted.ok).toBe(true);
      const task = promoted.task!;
      expect(task.sourceUrl).toBe(canonicalizeLessonUrl(LESSON_URL));
      const report = fixture.service.getTaskCoverage(task.id)!;
      expect(report.durationSeconds).toBe(120);
      expect(report.audioCoveredRanges).toEqual([
        [0, 60],
        [80, 120]
      ]);
      expect(report.missingGaps).toEqual([
        {
          id: 'gap-60000-80000',
          startSeconds: 60,
          endSeconds: 80,
          durationSeconds: 20,
          leadInSeconds: 58
        }
      ]);
      expect(report.coverageRatio).toBe(0.833);
      expect(report.visualFrameTimes).toEqual([0, 50, 100]);
      expect(report.frameAnchorsSeconds).toEqual([0, 50, 100]);

      // Foreground lesson note written under the raw URL still aligns.
      fixture.store.saveLessonNote({
        courseUrl: rawLessonUrl,
        courseTitle: COURSE,
        markdown: '# 随堂笔记\n\n与扩展任务对齐。',
        day: DAY
      });
      const snapshot = inspectTaskMaterials(
        {
          store: fixture.store,
          tasks: fixture.tasks,
          resolveAssetUrl: (rel) => `studydesk-asset://vault/${rel}`
        },
        task.id
      );
      expect(snapshot.foregroundNote?.markdown).toContain('与扩展任务对齐');
    } finally {
      await closeFixture(fixture);
    }
  });

  it('supplements coverage with task_audio_chunks ranges when card windows are missing', () => {
    const task = {
      id: 't-extra',
      packId: null,
      kind: 'web_distill' as const,
      status: 'ready_for_agent' as const,
      title: 't',
      subject: '',
      course: COURSE,
      lesson: '',
      sourceUrl: LESSON_URL,
      localPath: null,
      day: DAY,
      progress: 100,
      progressLabel: '',
      frameCount: 1,
      segmentCount: 0,
      durationSeconds: 120,
      coverageNote: '',
      error: null,
      createdAt: '',
      updatedAt: ''
    };
    const report = buildTaskCoverageReport(task, [], { extraAudioRanges: [[30, 90]] });
    expect(report.audioCoveredRanges).toEqual([[30, 90]]);
    expect(report.coverageRatio).toBe(0.5);
    expect(report.frameAnchorsSeconds).toEqual([]);
    const analyzed = analyzeTaskCoverage('t-extra', {
      tasks: {
        getTask: (id) => (id === 't-extra' ? task : null),
        listAudioChunks: () => [{ startSec: 0, endSec: 60 }]
      },
      store: { listAllWithMeta: () => [] }
    })!;
    expect(analyzed.audioCoveredRanges).toEqual([[0, 60]]);
    expect(analyzed.coverageRatio).toBe(0.5);
  });
});

describe('Item 251 + 246: offline ASR honesty, WebM transcode and current settings provider', () => {
  it('returns ok:false with the exact error when there is nothing to transcribe and never wipes coverageNote', async () => {
    const fixture = setupFixture('offline-zero');
    try {
      const task = fixture.tasks.createTask({
        kind: 'manual_notes',
        status: 'ready_for_agent',
        title: '无候选',
        course: COURSE,
        sourceUrl: LESSON_URL,
        day: DAY,
        audioRecordedSeconds: 311,
        audioChunkCount: 1,
        pendingAudioChunks: 0,
        failedAudioChunks: 0,
        coverageNote: '同步音频：已录制 311.0s（1 段 WAV）；duration_s=947。'
      });
      const result = await fixture.service.runOfflineAsr(task.id);
      expect(result.ok).toBe(false);
      expect(result.processedChunks).toBe(0);
      expect(result.succeededChunks).toBe(0);
      expect(result.failedChunks).toBe(0);
      expect(result.newSegments).toBe(0);
      expect(result.usedProvider).toBe('local-whisper');
      expect(result.usedProviderLabel).toBe('本机 Whisper 转写');
      expect(result.error).toBe('未找到可转写的录音文件（请确认本讲已录制课程声音且音频文件存在）');
      const after = fixture.tasks.getTask(task.id)!;
      expect(after.coverageNote).toBe(task.coverageNote);
      expect(after.audioRecordedSeconds).toBe(311);
      expect(after.status).toBe('ready_for_agent');
      expect(fixture.transcribeCalls).toHaveLength(0);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('transcodes WebM to 16k mono WAV, uses the live settings engine, refreshes provider and keeps the original', async () => {
    const fixture = setupFixture('offline-webm-engine', 'openai-api');
    try {
      const task = fixture.tasks.createTask({
        kind: 'web_distill',
        status: 'ready_for_agent',
        title: '旧任务切引擎',
        course: COURSE,
        sourceUrl: canonicalizeLessonUrl(LESSON_URL),
        day: DAY,
        asrProvider: 'local-whisper',
        pendingAudioChunks: 1,
        audioChunkCount: 1,
        audioRecordedSeconds: 2,
        hasAudio: true,
        coverageNote: '同步音频：已录制 2.0s（1 段音频）；duration_s=120。'
      });
      const webmBytes = fs.readFileSync(webmFixturePath);
      const webmRel = fixture.store.writeAudio(DAY, 'webm_card', webmBytes, 'webm');
      saveCard(fixture.store, 'webm_card', {
        taskId: task.id,
        anchorSeconds: 10,
        audio: webmRel,
        audioOnly: true,
        hasImage: false,
        audioWindowStart: 10,
        audioDurationSeconds: 2,
        transcriptStatus: 'pending',
        transcript: []
      });
      fixture.tasks.recordAudioChunk({
        taskId: task.id,
        cardId: 'webm_card',
        chunkIndex: 0,
        chunkSeq: null,
        captureSessionId: 'webm-session',
        audioRelPath: webmRel,
        startSec: 10,
        endSec: 12,
        asrProvider: 'local-whisper',
        status: 'pending',
        segments: [],
        source: 'extension-audio'
      });

      let observedWavInfo: ReturnType<typeof readWavInfo> = null;
      let observedWavPath = '';
      fixture.setTranscribe(async (wavPath, context) => {
        observedWavPath = wavPath;
        observedWavInfo = readWavInfo(wavPath);
        const requested = (context as { provider?: string } | undefined)?.provider;
        return {
          ok: true,
          segments: [{ time: 0, text: '转写出的老师原话' }],
          engine: requested === 'openai-api' ? 'openai-api' : 'whisper-cli',
          detail:
            requested === 'openai-api' ? 'openai-api · whisper-1' : 'whisper-cli · ggml-test.bin'
        };
      });

      const result = await fixture.service.runOfflineAsr(task.id, {
        overrideProvider: 'openai-api',
        allowRemoteOverride: true
      });
      expect(result.ok).toBe(true);
      expect(result.processedChunks).toBe(1);
      expect(result.succeededChunks).toBe(1);
      expect(result.failedChunks).toBe(0);
      expect(result.newSegments).toBe(1);
      expect(result.usedProvider).toBe('openai-api');
      expect(result.usedProviderLabel).toBe('自配 API 端点转写');
      expect(result.message).toContain('自配 API 端点转写');
      expect(result.message).toContain('1 段');
      expect(result.message).toContain('1 句');
      expect(fixture.transcribeCalls).toHaveLength(1);
      const call = fixture.transcribeCalls[0]!;
      expect((call.context as { provider?: string })?.provider).toBe('openai-api');
      expect(observedWavPath.endsWith('.wav')).toBe(true);
      expect(observedWavInfo?.sampleRate).toBe(16_000);
      expect(observedWavInfo?.channels).toBe(1);
      // Astra R1 P0-2 / P1-12: temporary transcoded WAV must be cleaned up after runOfflineAsr finishes.
      expect(fs.existsSync(observedWavPath)).toBe(false);
      expect(fs.existsSync(fixture.store.resolveAsset(webmRel))).toBe(true);
      const updatedCard = fixture.store.readCardWithMeta('webm_card');
      expect(updatedCard?.transcript).toEqual([{ time: 0, text: '转写出的老师原话' }]);
      expect(updatedCard?.transcriptStatus).toBe('ok');
      const updatedRow = fixture.tasks.listAudioChunks(task.id)[0]!;
      expect(updatedRow.status).toBe('ok');
      expect(updatedRow.asrProvider).toBe('openai-api');
      expect(updatedRow.segments).toHaveLength(1);
      const updatedTask = fixture.tasks.getTask(task.id)!;
      expect(updatedTask.asrProvider).toBe('openai-api');
      expect(updatedTask.pendingAudioChunks).toBe(0);
      expect(updatedTask.failedAudioChunks).toBe(0);
      expect(updatedTask.segmentCount).toBe(1);
      expect(updatedTask.audioRecordedSeconds).toBe(2);
      expect(updatedTask.hasAudio).toBe(true);
      expect(updatedTask.coverageNote).toContain('已录制 2s');
      expect(updatedTask.coverageNote).toContain('离线 ASR 完成');

      // Switching settings again redirects a new pending recording to the new engine.
      const secondWebmRel = fixture.store.writeAudio(DAY, 'webm_card_2', webmBytes, 'webm');
      saveCard(fixture.store, 'webm_card_2', {
        taskId: task.id,
        anchorSeconds: 20,
        audio: secondWebmRel,
        audioOnly: true,
        hasImage: false,
        audioWindowStart: 20,
        audioDurationSeconds: 2,
        transcriptStatus: 'pending',
        transcript: []
      });
      fixture.tasks.recordAudioChunk({
        taskId: task.id,
        cardId: 'webm_card_2',
        chunkIndex: 1,
        chunkSeq: null,
        captureSessionId: 'webm-session',
        audioRelPath: secondWebmRel,
        startSec: 20,
        endSec: 22,
        asrProvider: 'openai-api',
        status: 'pending',
        segments: [],
        source: 'extension-audio'
      });
      fixture.provider.value = 'local-whisper';
      const second = await fixture.service.runOfflineAsr(task.id, {
        overrideProvider: 'local-whisper'
      });
      expect(second.ok).toBe(true);
      expect(second.usedProvider).toBe('local-whisper');
      expect(fixture.transcribeCalls).toHaveLength(2);
      expect((fixture.transcribeCalls[1]?.context as { provider?: string })?.provider).toBe(
        'local-whisper'
      );
      expect(fixture.tasks.getTask(task.id)?.asrProvider).toBe('local-whisper');
      expect(
        fixture.tasks.listAudioChunks(task.id).find((row) => row.cardId === 'webm_card_2')
          ?.asrProvider
      ).toBe('local-whisper');
    } finally {
      await closeFixture(fixture);
    }
  }, 60_000);

  it('returns ok:false with the real error when all chunks fail and preserves recording duration', async () => {
    const fixture = setupFixture('offline-all-fail');
    try {
      fixture.setTranscribe(async () => ({ ok: false, error: 'ASR 服务不可用' }));
      const task = fixture.tasks.createTask({
        kind: 'web_distill',
        status: 'ready_for_agent',
        title: '全失败',
        course: COURSE,
        sourceUrl: LESSON_URL,
        day: DAY,
        pendingAudioChunks: 1,
        audioChunkCount: 1,
        audioRecordedSeconds: 5,
        hasAudio: true,
        coverageNote: '同步音频：已录制 5.0s（1 段 WAV）；duration_s=60。'
      });
      const rel = fixture.store.writeAudio(DAY, 'fail_card', makeWav(1), 'wav');
      saveCard(fixture.store, 'fail_card', {
        taskId: task.id,
        audio: rel,
        audioOnly: true,
        hasImage: false,
        audioWindowStart: 0,
        audioDurationSeconds: 5,
        transcript: []
      });
      fixture.tasks.recordAudioChunk({
        taskId: task.id,
        cardId: 'fail_card',
        chunkIndex: 0,
        chunkSeq: null,
        audioRelPath: rel,
        startSec: 0,
        endSec: 5,
        status: 'pending',
        source: 'extension-audio'
      });
      const result = await fixture.service.runOfflineAsr(task.id);
      expect(result.ok).toBe(false);
      expect(result.processedChunks).toBe(1);
      expect(result.succeededChunks).toBe(0);
      expect(result.failedChunks).toBe(1);
      expect(result.newSegments).toBe(0);
      expect(result.error).toContain('ASR 服务不可用');
      const after = fixture.tasks.getTask(task.id)!;
      expect(after.status).toBe('failed');
      expect(after.failedAudioChunks).toBe(1);
      expect(after.audioRecordedSeconds).toBe(5);
      expect(after.coverageNote).toContain('已录制 5.0s');
      expect(after.coverageNote).toContain('离线 ASR 失败');
    } finally {
      await closeFixture(fixture);
    }
  });

  it('returns ok:true for partial success and reports engine, processed and new segment counts', async () => {
    const fixture = setupFixture('offline-partial');
    try {
      fixture.setTranscribe(async (wavPath) =>
        wavPath.includes('second_card')
          ? { ok: false, error: '第二段失败' }
          : {
              ok: true,
              segments: [{ time: 0, text: '第一段成功' }],
              engine: 'whisper-cli',
              detail: 'whisper-cli · ggml-test.bin'
            }
      );
      const task = fixture.tasks.createTask({
        kind: 'web_distill',
        status: 'ready_for_agent',
        title: '部分成功',
        course: COURSE,
        sourceUrl: LESSON_URL,
        day: DAY,
        pendingAudioChunks: 2,
        audioChunkCount: 2,
        audioRecordedSeconds: 4,
        hasAudio: true,
        coverageNote: '同步音频：已录制 4.0s（2 段 WAV）；duration_s=60。'
      });
      for (const [index, cardId] of ['first_card', 'second_card'].entries()) {
        const rel = fixture.store.writeAudio(DAY, cardId, makeWav(1), 'wav');
        saveCard(fixture.store, cardId, {
          taskId: task.id,
          audio: rel,
          audioOnly: true,
          hasImage: false,
          audioWindowStart: index * 2,
          audioDurationSeconds: 2,
          transcript: []
        });
        fixture.tasks.recordAudioChunk({
          taskId: task.id,
          cardId,
          chunkIndex: index,
          chunkSeq: null,
          audioRelPath: rel,
          startSec: index * 2,
          endSec: index * 2 + 2,
          status: 'pending',
          source: 'extension-audio'
        });
      }
      const result = await fixture.service.runOfflineAsr(task.id);
      expect(result.ok).toBe(true);
      expect(result.processedChunks).toBe(2);
      expect(result.succeededChunks).toBe(1);
      expect(result.failedChunks).toBe(1);
      expect(result.newSegments).toBe(1);
      expect(result.message).toContain('本机 Whisper 转写');
      expect(result.message).toContain('2 段');
      expect(result.message).toContain('1 句');
      const after = fixture.tasks.getTask(task.id)!;
      expect(after.pendingAudioChunks).toBe(0);
      expect(after.failedAudioChunks).toBe(1);
      expect(after.status).toBe('ready_for_agent');
      expect(after.coverageNote).toContain('部分完成');
      expect(after.coverageNote).toContain('仍有 1 段未完成');
      expect(after.coverageNote).toContain('已录制 4s');
    } finally {
      await closeFixture(fixture);
    }
  });

  it('re-runs ok rows with zero segments when the card still has no transcript and the file exists', async () => {
    const fixture = setupFixture('offline-rerun-empty-ok');
    try {
      const task = fixture.tasks.createTask({
        kind: 'web_distill',
        status: 'ready_for_agent',
        title: '空结果重跑',
        course: COURSE,
        sourceUrl: LESSON_URL,
        day: DAY
      });
      const rel = fixture.store.writeAudio(DAY, 'empty_ok', makeWav(1), 'wav');
      saveCard(fixture.store, 'empty_ok', {
        taskId: task.id,
        audio: rel,
        audioOnly: true,
        hasImage: false,
        audioWindowStart: 0,
        audioDurationSeconds: 1,
        transcript: []
      });
      fixture.tasks.recordAudioChunk({
        taskId: task.id,
        cardId: 'empty_ok',
        chunkIndex: 0,
        chunkSeq: null,
        audioRelPath: rel,
        startSec: 0,
        endSec: 1,
        status: 'ok',
        segments: [],
        source: 'extension-audio'
      });
      const result = await fixture.service.runOfflineAsr(task.id);
      expect(result.ok).toBe(true);
      expect(result.processedChunks).toBe(1);
      expect(result.succeededChunks).toBe(1);
      expect(result.newSegments).toBe(1);
      expect(fixture.transcribeCalls).toHaveLength(1);
      expect(fixture.tasks.listAudioChunks(task.id)[0]?.status).toBe('ok');
      expect(fixture.store.readCard(DAY, 'empty_ok')?.transcript).toHaveLength(1);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('recovers historical unowned extension audio and safely binds task_id without stealing other tasks', async () => {
    const fixture = setupFixture('offline-historical');
    try {
      const task = fixture.tasks.createTask({
        kind: 'manual_notes',
        status: 'ready_for_agent',
        title: '历史任务',
        course: COURSE,
        sourceUrl: canonicalizeLessonUrl(LESSON_URL),
        day: DAY,
        durationSeconds: 60
      });
      const foreignTask = fixture.tasks.createTask({
        kind: 'web_distill',
        status: 'ready_for_agent',
        title: '外国任务',
        course: '其他课程',
        sourceUrl: 'https://www.bilibili.com/video/BV1foreign',
        day: DAY
      });
      const rel = fixture.store.writeAudio(DAY, 'hist_audio', makeWav(1), 'wav');
      saveCard(fixture.store, 'hist_audio', {
        anchorSeconds: 5,
        courseUrl: `${LESSON_URL}?spm_id_from=333.788&t=5`,
        audio: rel,
        audioOnly: true,
        hasImage: false,
        audioWindowStart: 0,
        audioDurationSeconds: 1,
        transcript: [],
        taskId: null
      });
      const foreignRel = fixture.store.writeAudio(DAY, 'foreign_audio', makeWav(1), 'wav');
      saveCard(fixture.store, 'foreign_audio', {
        anchorSeconds: 6,
        audio: foreignRel,
        audioOnly: true,
        hasImage: false,
        transcript: [],
        taskId: foreignTask.id
      });
      const otherUrlRel = fixture.store.writeAudio(DAY, 'other_url_audio', makeWav(1), 'wav');
      saveCard(fixture.store, 'other_url_audio', {
        anchorSeconds: 7,
        courseUrl: 'https://www.bilibili.com/video/BV1different',
        audio: otherUrlRel,
        audioOnly: true,
        hasImage: false,
        transcript: [],
        taskId: null
      });
      const before = fixture.store.readCard(DAY, 'hist_audio');
      expect(before?.taskId).toBeNull();
      const result = await fixture.service.runOfflineAsr(task.id);
      expect(result.ok).toBe(true);
      expect(result.newSegments).toBe(1);
      expect(fixture.transcribeCalls).toHaveLength(1);
      expect(fixture.store.readCard(DAY, 'hist_audio')?.taskId).toBe(task.id);
      expect(fixture.store.readCard(DAY, 'foreign_audio')?.taskId).toBe(foreignTask.id);
      expect(fixture.store.readCard(DAY, 'other_url_audio')?.taskId).toBeNull();
      expect(fixture.tasks.listAudioChunks(task.id)).toHaveLength(1);
      expect(fixture.tasks.listAudioChunks(task.id)[0]).toMatchObject({
        cardId: 'hist_audio',
        source: 'extension-audio',
        status: 'ok'
      });
      const updated = fixture.tasks.getTask(task.id)!;
      expect(updated.audioChunkCount).toBe(1);
      expect(updated.pendingAudioChunks).toBe(0);
      expect(updated.failedAudioChunks).toBe(0);
      expect(updated.segmentCount).toBe(1);
      expect(updated.hasAudio).toBe(true);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('recoverHistoricalExtensionAudio is safe and idempotent for legacy tasks without chunks (transcribed audio included)', async () => {
    const fixture = setupFixture('offline-historical-idempotent');
    try {
      const task = fixture.tasks.createTask({
        kind: 'manual_notes',
        status: 'ready_for_agent',
        title: '历史任务 2',
        course: COURSE,
        sourceUrl: canonicalizeLessonUrl(LESSON_URL),
        day: DAY,
        durationSeconds: 120,
        coverageNote: '原始覆盖说明不应被抹掉'
      });
      const rel = fixture.store.writeAudio(DAY, 'hist_transcribed', makeWav(1), 'wav');
      saveCard(fixture.store, 'hist_transcribed', {
        anchorSeconds: 15,
        courseUrl: `${LESSON_URL}?spm_id_from=1`,
        audio: rel,
        audioOnly: true,
        hasImage: false,
        audioWindowStart: 0,
        audioDurationSeconds: 1,
        transcript: [{ time: 0, text: '历史转写' }],
        transcriptStatus: 'ok',
        taskId: null
      });
      const first = fixture.service.recoverHistoricalExtensionAudio(task.id);
      expect(first).toBe(1);
      const second = fixture.service.recoverHistoricalExtensionAudio(task.id);
      expect(second).toBe(0);
      const rows = fixture.tasks.listAudioChunks(task.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        cardId: 'hist_transcribed',
        status: 'ok',
        source: 'extension-audio'
      });
      expect(fixture.store.readCard(DAY, 'hist_transcribed')?.taskId).toBe(task.id);
      const updated = fixture.tasks.getTask(task.id)!;
      expect(updated.audioChunkCount).toBe(1);
      expect(updated.pendingAudioChunks).toBe(0);
      expect(updated.failedAudioChunks).toBe(0);
      expect(updated.segmentCount).toBe(1);
      expect(updated.audioRecordedSeconds).toBe(1);
      expect(updated.hasAudio).toBe(true);
      expect(updated.coverageNote).toBe('原始覆盖说明不应被抹掉');

      // Canceled tasks are never touched.
      const cancelled = fixture.tasks.createTask({
        kind: 'web_distill',
        status: 'cancelled',
        title: 'cancelled',
        course: COURSE,
        sourceUrl: canonicalizeLessonUrl(LESSON_URL),
        day: DAY
      });
      const otherRel = fixture.store.writeAudio(DAY, 'hist_cancelled', makeWav(1), 'wav');
      saveCard(fixture.store, 'hist_cancelled', {
        audio: otherRel,
        audioOnly: true,
        hasImage: false,
        transcript: [],
        taskId: null
      });
      expect(fixture.service.recoverHistoricalExtensionAudio(cancelled.id)).toBe(0);
      expect(fixture.store.readCard(DAY, 'hist_cancelled')?.taskId).toBeNull();
    } finally {
      await closeFixture(fixture);
    }
  });
});

describe('Item 246: OpenAI-compatible ASR allows keyless loopback / LAN endpoints only', () => {
  it('classifies loopback, RFC1918 and CGNAT hosts as keyless-allowed and public hosts as denied', () => {
    const privateUrl = (...octets: number[]) => `http://${octets.join('.')}:8000/v1`;
    for (const url of [
      'http://localhost:11434/v1',
      'http://127.0.0.1:8080/v1',
      'http://[::1]:8080/v1',
      privateUrl(10, 2, 3, 4),
      `http://${[172, 16, 0, 1].join('.')}/v1`,
      `http://${[172, 31, 255, 254].join('.')}/v1`,
      privateUrl(192, 168, 1, 20),
      privateUrl(100, 64, 0, 1),
      privateUrl(100, 127, 255, 254)
    ]) {
      expect(isLoopbackOrPrivateBaseUrl(url), url).toBe(true);
    }
    for (const url of [
      'https://api.example.com/v1',
      'http://8.8.8.8/v1',
      'http://172.32.0.1/v1',
      'http://192.169.0.1/v1',
      'http://100.128.0.1/v1',
      `http://${[192, 168, 1, 1].join('.')}.evil.test/v1`
    ]) {
      expect(isLoopbackOrPrivateBaseUrl(url), url).toBe(false);
    }
  });

  it('omits Authorization for keyless localhost and rejects empty keys for public hosts', async () => {
    const requests: string[] = [];
    const server = http.createServer((req, res) => {
      void (async () => {
        await new Promise<void>((resolve) => {
          req.on('data', () => undefined);
          req.on('end', () => resolve());
          req.resume();
        });
        requests.push(String(req.headers.authorization ?? ''));
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({ text: '局域网识别', segments: [{ start: 0, text: '局域网识别' }] })
        );
      })();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const wavPath = path.join(tmpRoot, 'keyless.wav');
    fs.writeFileSync(wavPath, makeWav(0.2));
    try {
      const keyless = new OpenAiApiTranscriber(() => ({
        enabled: true,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: '',
        model: 'whisper-1'
      }));
      const localResult = await keyless.transcribe(wavPath);
      expect(localResult.ok).toBe(true);
      expect(requests).toEqual(['']);

      const withKey = new OpenAiApiTranscriber(() => ({
        enabled: true,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'local-key',
        model: 'whisper-1'
      }));
      const keyedResult = await withKey.transcribe(wavPath);
      expect(keyedResult.ok).toBe(true);
      expect(requests[1]).toBe('Bearer local-key');

      const publicEmpty = new OpenAiApiTranscriber(() => ({
        enabled: true,
        baseUrl: 'https://api.example.test/v1',
        apiKey: '',
        model: 'whisper-1'
      }));
      const publicResult = await publicEmpty.transcribe(wavPath);
      expect(publicResult).toEqual({
        ok: false,
        error: '未配置 OpenAI 兼容 ASR API 地址或 Key，请在「设置 → ASR 与转写」配置'
      });
    } finally {
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
      fs.rmSync(wavPath, { force: true });
    }
  });
});

describe('3 new backend IPC helpers: TasksAddFrame, CardGetById, CardInsertInlineImage', () => {
  let fixture: Fixture;
  beforeEach(() => {
    fixture = setupFixture('ipc-helpers');
  });
  afterEach(async () => {
    await closeFixture(fixture);
  });

  it('parses only png/jpeg/webp data URLs within 10 MiB', () => {
    const png = parseInlineImageDataUrl(`data:image/png;base64,${TINY_PNG_BASE64}`);
    expect(png.ok).toBe(true);
    if (png.ok) expect(png.extension).toBe('png');
    const jpeg = parseInlineImageDataUrl(`data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}`);
    expect(jpeg.ok).toBe(true);
    if (jpeg.ok) expect(jpeg.extension).toBe('jpg');
    const webp = parseInlineImageDataUrl(`data:image/webp;base64,${WEBP_BYTES.toString('base64')}`);
    expect(webp.ok).toBe(true);
    if (webp.ok) expect(webp.extension).toBe('webp');
    expect(parseInlineImageDataUrl('data:image/gif;base64,R0lGODlh').ok).toBe(false);
    expect(parseInlineImageDataUrl('data:image/svg+xml;base64,PHN2Zz4=').ok).toBe(false);
    expect(parseInlineImageDataUrl('not-a-data-url').ok).toBe(false);
    expect(parseInlineImageDataUrl('data:image/png;base64,@@@').ok).toBe(false);
    const tooBig = Buffer.alloc(MAX_IPC_IMAGE_BYTES + 1, 1).toString('base64');
    expect(parseInlineImageDataUrl(`data:image/png;base64,${tooBig}`).ok).toBe(false);
    expect(imageDimensionsForBuffer(TINY_PNG, 'png')).toEqual({ width: 1, height: 1 });
  });

  it('TasksAddFrame validates task state/mime/limit, binds taskId, bumps frameCount and emits both events', () => {
    const task = fixture.tasks.createTask({
      kind: 'manual_notes',
      status: 'ready_for_agent',
      title: '补帧',
      course: COURSE,
      sourceUrl: LESSON_URL,
      day: DAY,
      frameCount: 2
    });
    saveCard(fixture.store, 'existing_1', {
      taskId: task.id,
      track: 'manual',
      anchorSeconds: 1,
      day: DAY
    });
    saveCard(fixture.store, 'existing_2', {
      taskId: task.id,
      track: 'manual',
      anchorSeconds: 2,
      day: DAY
    });
    const emitted: Array<{ event: string; payload: { day?: string; taskId?: string } }> = [];
    const deps = {
      store: fixture.store,
      tasks: fixture.tasks,
      emit: (
        event: 'cards:changed' | 'tasks:changed',
        payload: { day?: string; taskId?: string }
      ) => {
        emitted.push({ event, payload });
      },
      now: () => new Date('2026-12-25T10:00:00.000+08:00')
    };
    const result = handleTasksAddFrame(deps, {
      taskId: task.id,
      dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}`,
      anchorSeconds: 75,
      note: '补充画面'
    });
    expect(result.ok).toBe(true);
    expect(result.cardId).toBeTruthy();
    expect(result.totalFrames).toBe(3);
    const card = fixture.store.readCard(DAY, result.cardId!);
    expect(card?.taskId).toBe(task.id);
    expect(card?.track).toBe('manual');
    expect(card?.anchorSeconds).toBe(75);
    expect(card?.note).toBe('补充画面');
    expect(card?.hasImage).toBe(true);
    expect(fs.existsSync(fixture.store.resolveAsset(card!.image))).toBe(true);
    expect(fixture.tasks.getTask(task.id)?.frameCount).toBe(3);
    expect(emitted).toEqual([
      { event: 'cards:changed', payload: { day: DAY } },
      { event: 'tasks:changed', payload: { taskId: task.id } }
    ]);

    // Security boundaries: unknown task, cancelled task, wrong MIME, oversized.
    expect(
      handleTasksAddFrame(deps, {
        taskId: 'missing',
        dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}`
      }).ok
    ).toBe(false);
    const cancelled = fixture.tasks.createTask({
      kind: 'web_distill',
      status: 'cancelled',
      title: '已取消',
      day: DAY
    });
    expect(
      handleTasksAddFrame(deps, {
        taskId: cancelled.id,
        dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}`
      }).ok
    ).toBe(false);
    expect(
      handleTasksAddFrame(deps, { taskId: task.id, dataUrl: 'data:image/gif;base64,R0lGODlh' }).ok
    ).toBe(false);
    expect(
      handleTasksAddFrame(deps, {
        taskId: task.id,
        dataUrl: `data:image/png;base64,${makeTooBig()}`
      }).ok
    ).toBe(false);
  });

  it('CardGetById finds a card across days with usable imageUrl/courseUrl/anchor fields', () => {
    const saved = saveCard(fixture.store, 'cross_day_card', {
      day: NEXT_DAY,
      courseUrl: `${LESSON_URL}?p=2`,
      anchorSeconds: 3661,
      imageExtension: 'webp',
      png: WEBP_BYTES
    });
    const dto = handleCardGetById({ store: fixture.store }, 'cross_day_card');
    expect(dto).not.toBeNull();
    expect(dto?.id).toBe('cross_day_card');
    expect(dto?.day).toBe(NEXT_DAY);
    expect(dto?.imageUrl).toBe(`studydesk-asset://vault/${saved.card.image}`);
    expect(dto?.courseUrl).toBe(`${LESSON_URL}?p=2`);
    expect(dto?.anchorSeconds).toBe(3661);
    expect(dto?.anchor).toBe('1:01:01');
    expect(handleCardGetById({ store: fixture.store }, 'missing')).toBeNull();
    expect(handleCardGetById({ store: fixture.store }, '')).toBeNull();
  });

  it('CardInsertInlineImage creates a current-day manual card, supports webp, and rejects unsafe input', () => {
    const emitted: Array<{ event: string; payload: { day?: string } }> = [];
    const deps = {
      store: fixture.store,
      getDefaultDay: () => DAY,
      getCourseState: () => ({ url: LESSON_URL, title: COURSE }),
      getPlayback: () => ({ found: true, currentTime: 88, duration: 600 }),
      emit: (
        event: 'cards:changed' | 'tasks:changed',
        payload: { day?: string; taskId?: string }
      ) => {
        emitted.push({ event, payload });
      },
      now: () => new Date('2026-12-25T10:10:00.000+08:00')
    };
    const result = handleCardInsertInlineImage(deps, {
      dataUrl: `data:image/webp;base64,${WEBP_BYTES.toString('base64')}`,
      note: '内嵌图'
    });
    expect(result.ok).toBe(true);
    expect(result.card?.day).toBe(DAY);
    expect(result.card?.track).toBe('manual');
    expect(result.card?.source).toBe('webview');
    expect(result.card?.anchorSeconds).toBe(88);
    expect(result.card?.note).toBe('内嵌图');
    expect(result.card?.courseUrl).toBe(LESSON_URL);
    expect(result.card?.image.endsWith('.webp')).toBe(true);
    expect(result.card?.imageUrl).toContain('studydesk-asset://vault/');
    expect(fs.existsSync(fixture.store.resolveAsset(result.card!.image))).toBe(true);
    expect(assetContentTypeForPath(fixture.store.resolveAsset(result.card!.image))).toBe(
      'image/webp'
    );
    expect(emitted).toEqual([{ event: 'cards:changed', payload: { day: DAY } }]);

    const withOverrides = handleCardInsertInlineImage(deps, {
      dataUrl: `data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}`,
      courseUrl: 'https://example.test/other',
      courseTitle: '另一讲',
      anchorSeconds: 12,
      note: '覆盖'
    });
    expect(withOverrides.ok).toBe(true);
    expect(withOverrides.card?.courseUrl).toBe('https://example.test/other');
    expect(withOverrides.card?.anchorSeconds).toBe(12);
    expect(withOverrides.card?.image.endsWith('.jpg')).toBe(true);
    expect(
      handleCardInsertInlineImage(deps, { dataUrl: 'data:image/gif;base64,R0lGODlh' }).ok
    ).toBe(false);
    expect(
      handleCardInsertInlineImage(deps, {
        dataUrl: `data:image/png;base64,${Buffer.alloc(MAX_IPC_IMAGE_BYTES + 1, 1).toString('base64')}`
      }).ok
    ).toBe(false);
  });

  it('wires all three IPC channels through shared constants, main.ts and preload', () => {
    expect(IPC.TasksAddFrame).toBe('tasks:add-frame');
    expect(IPC.CardGetById).toBe('card:get-by-id');
    expect(IPC.CardInsertInlineImage).toBe('card:insert-inline-image');
    const preload = fs.readFileSync(PRELOAD_SOURCE, 'utf8');
    for (const needle of [
      'IPC.TasksAddFrame',
      'IPC.CardGetById',
      'IPC.CardInsertInlineImage',
      'addFrame:',
      'getCardById:',
      'insertInlineImageCard:'
    ]) {
      expect(preload, `preload missing ${needle}`).toContain(needle);
    }
    const main = fs.readFileSync(MAIN_SOURCE, 'utf8');
    for (const needle of [
      'trustedIpc.handle(IPC.CardGetById',
      'trustedIpc.handle(\n    IPC.CardInsertInlineImage',
      'trustedIpc.handle(IPC.TasksAddFrame',
      'audioOnly: captureFlags.audioOnly',
      'hasImage: captureFlags.hasImage',
      'audioDurationSeconds: wallClockAudioSeconds',
      'durationSeconds: videoDurationSeconds',
      "if (lower.endsWith('.webp')) return 'image/webp'"
    ]) {
      expect(main, `main missing ${needle}`).toContain(needle);
    }
  });
});

function makeTooBig(): string {
  return Buffer.alloc(MAX_IPC_IMAGE_BYTES + 1, 1).toString('base64');
}
