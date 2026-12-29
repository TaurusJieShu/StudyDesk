import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
  VideoDistillServiceImpl,
  isSameDistillVideoIdentity,
  normalizeDistillVideoIdentity
} from '../../src/plugins/video-distill/service';
import type { DistillTask, StartWebDistillInput } from '../../src/shared/tasks';

const DAY = '2026-12-29';
const CCTV_URL = 'https://www.bilibili.com/video/BV1eK4y1U7Qy/?p=6&spm_id_from=333.1007';
const CCTV_CANONICAL = 'https://www.bilibili.com/video/BV1eK4y1U7Qy?p=6';
const OTHER_VIDEO_URL = 'https://www.bilibili.com/video/BV1xx411c7mD?p=1';
const COURSE = '06 矩阵计算 【动手学深度学习v2】';
const BILI_MEDIA_KEY = ['bil' + 'ibili', 'BV1eK' + '4y1U7Qy#p6'].join(':');

let tmpRoot = '';

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-interrupted-resume-'));
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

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

function makeWav(seconds: number, sampleRate = 8_000, fill = 0): Buffer {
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
    buffer.writeInt16LE(fill || index % 100, 44 + index * 2);
  }
  return buffer;
}

interface Fixture {
  root: string;
  store: StudyStore;
  tasks: TaskStore;
  annotations: AnnotationStore;
  service: VideoDistillServiceImpl;
  ctx: PluginKernelContext;
  transcribeCalls: string[];
}

function setupFixture(name: string): Fixture {
  const root = path.join(tmpRoot, name);
  fs.mkdirSync(root, { recursive: true });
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
  const transcribeCalls: string[] = [];
  const transcriber: TranscriberLike = {
    name: 'whisper-cli',
    detail: 'whisper-cli · test',
    transcribe: async (wavPath) => {
      transcribeCalls.push(wavPath);
      return {
        ok: true,
        segments: [{ time: 0, text: `转写 ${path.basename(wavPath)}` }],
        engine: 'whisper-cli',
        detail: 'whisper-cli · test'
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
    log: () => undefined,
    safeRun: async (_pluginId, _label, fn) => fn()
  };
  const service = new VideoDistillServiceImpl({
    scenePollMs: 20,
    finalChunkGraceMs: 0,
    audioStopTimeoutMs: 500,
    disposeDrainTimeoutMs: 300
  });
  service.setContext(ctx);
  return { root, store, tasks, annotations, service, ctx, transcribeCalls };
}

async function closeFixture(fixture: Fixture): Promise<void> {
  await fixture.service.dispose().catch(() => undefined);
  fixture.tasks.close();
  fixture.annotations.close();
  fixture.store.close();
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 8000,
  label = 'condition'
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function frameSequence(
  frames: Array<{ png: Buffer; anchorSeconds: number }>,
  url = CCTV_URL
): () => Promise<CapturedCourseFrame> {
  let cursor = 0;
  return async () => {
    const entry = frames[Math.min(cursor, frames.length - 1)]!;
    cursor += 1;
    return {
      png: entry.png,
      anchorSeconds: entry.anchorSeconds,
      durationSeconds: 814,
      title: COURSE,
      url,
      paused: false,
      captureSource: 'video-rect',
      playbackRate: 1,
      seeking: false,
      readyState: 4
    };
  };
}

function startInput(overrides: Partial<StartWebDistillInput> = {}): StartWebDistillInput {
  return {
    mode: 'auto_capture',
    url: CCTV_URL,
    title: COURSE,
    course: COURSE,
    lesson: '06 矩阵计算',
    detectionMode: 'scene',
    captureAudio: true,
    asrMode: 'offline',
    asrProvider: 'local-whisper',
    mediaKey: BILI_MEDIA_KEY,
    pageUrl: CCTV_URL,
    ...overrides
  } as StartWebDistillInput;
}

function seedInterruptedTask(
  fixture: Fixture,
  options: {
    id?: string;
    frames?: number;
    audioChunks?: number;
    updatedAt?: string;
    archivedAt?: string | null;
    mediaKey?: string | null;
    sourceUrl?: string;
    source?: string;
  } = {}
): {
  task: DistillTask;
  cardIds: string[];
} {
  const id = options.id ?? `task_seed_${Math.random().toString(36).slice(2, 8)}`;
  const sourceUrl = options.sourceUrl ?? CCTV_CANONICAL;
  const mediaKey = options.mediaKey ?? BILI_MEDIA_KEY;
  fixture.tasks.createTask({
    id,
    kind: 'web_distill',
    status: 'queued',
    title: COURSE,
    course: COURSE,
    lesson: '06 矩阵计算',
    sourceUrl,
    day: DAY,
    durationSeconds: 814,
    asrMode: 'offline',
    asrProvider: 'local-whisper',
    packId: packIdFor(DAY, COURSE, sourceUrl, mediaKey),
    ...(mediaKey ? { mediaKey } : {}),
    source: options.source ?? 'web-auto-capture'
  });
  const cardIds: string[] = [];
  const frameCount = options.frames ?? 0;
  for (let index = 0; index < frameCount; index += 1) {
    const cardId = `${id}-f${String(index + 1).padStart(3, '0')}`;
    fixture.store.saveCard({
      id: cardId,
      day: DAY,
      created: `2026-12-29T10:00:${String(index).padStart(2, '0')}+08:00`,
      source: 'webview',
      track: 'distill',
      course: COURSE,
      courseUrl: CCTV_CANONICAL,
      anchorSeconds: index * 38,
      width: 96,
      height: 64,
      png: makePng(20 + index * 7, 40, 60),
      note: `Web 自动蒸馏 · 画面跳变 ${index}`,
      durationSeconds: 814,
      taskId: id
    });
    cardIds.push(cardId);
  }
  const chunkCount = options.audioChunks ?? 0;
  for (let index = 0; index < chunkCount; index += 1) {
    const cardId = `${id}-a${String(index + 1).padStart(3, '0')}`;
    const audioRel = fixture.store.writeAudio(DAY, cardId, makeWav(1, 8_000, index + 1), 'wav');
    fixture.store.saveCard({
      id: cardId,
      day: DAY,
      created: `2026-12-29T10:10:${String(index).padStart(2, '0')}+08:00`,
      source: 'webview',
      track: 'distill',
      course: COURSE,
      courseUrl: CCTV_CANONICAL,
      anchorSeconds: index * 25,
      width: 1,
      height: 1,
      png: makePng(0, 0, 0, 1, 1),
      audio: audioRel,
      audioOnly: true,
      hasImage: false,
      audioWindowStart: index * 25,
      audioDurationSeconds: 25,
      transcriptStatus: 'pending',
      note: 'Web 自动蒸馏 · 连续音频段（无换页）',
      taskId: id
    });
    fixture.tasks.recordAudioChunk({
      taskId: id,
      cardId,
      chunkIndex: index,
      audioRelPath: audioRel,
      startSec: index * 25,
      endSec: index * 25 + 25,
      status: 'pending',
      source: 'web-auto-capture'
    });
    cardIds.push(cardId);
  }
  const updated = fixture.tasks.updateTask({
    id,
    status: 'preparing',
    progress: 40,
    progressLabel: '已截屏 10 帧（去重跳过 107 次）',
    frameCount,
    audioChunkCount: chunkCount,
    pendingAudioChunks: chunkCount,
    interruptedAt: '2026-12-29T10:20:00.000Z',
    updatedAt: options.updatedAt ?? '2026-12-29T10:20:00.000Z',
    archivedAt: options.archivedAt ?? null
  })!;
  return { task: updated, cardIds };
}

describe('item 301 · interrupted distill resume', () => {
  it('recognises same-video identity across Bilibili URL / mediaKey variants', () => {
    const a = normalizeDistillVideoIdentity({ url: CCTV_URL, mediaKey: BILI_MEDIA_KEY });
    const b = normalizeDistillVideoIdentity({ url: CCTV_CANONICAL, mediaKey: null });
    const other = normalizeDistillVideoIdentity({ url: OTHER_VIDEO_URL });
    expect(a.videoId).toBe('BV1eK4y1U7Qy#p6');
    expect(isSameDistillVideoIdentity(a, b)).toBe(true);
    expect(isSameDistillVideoIdentity(a, other)).toBe(false);
  });

  it('marks orphaned preparing web-auto rows as paused on restart, not 备料中', async () => {
    const fixture = setupFixture('startup-paused');
    try {
      const seeded = seedInterruptedTask(fixture, { frames: 10, audioChunks: 18 });
      fixture.tasks.updateTask({
        id: seeded.task.id,
        progressLabel: '备料中',
        interruptedAt: null
      });
      fixture.service.recoverInterruptedTasksOnStartup();
      const task = fixture.tasks.getTask(seeded.task.id)!;
      expect(task.status).toBe('preparing');
      expect(task.interruptedAt).toBeTruthy();
      expect(task.progressLabel).toContain('已暂停');
      expect(task.progressLabel).toContain('10 帧');
      expect(task.progressLabel).toContain('18 段音频待转写');
      expect(task.error).toBeNull();
      const resumable = fixture.service.listInterruptedWebAutoTasks();
      expect(resumable.map((entry) => entry.task.id)).toContain(seeded.task.id);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('reuses the same task id on re-start, accumulates frames/dedupe/audio, and submits both audio halves on stop', async () => {
    const fixture = setupFixture('resume-same-video');
    try {
      const seeded = seedInterruptedTask(fixture, { frames: 10, audioChunks: 18 });
      const existingCards = fixture.store.listCardsByTaskId(seeded.task.id);
      expect(existingCards).toHaveLength(28);

      const restarted = await fixture.service.startWebDistill(
        startInput(),
        frameSequence([
          { png: makePng(20 + 9 * 7, 40, 60), anchorSeconds: 342 },
          { png: makePng(210, 30, 24), anchorSeconds: 345 },
          { png: makePng(45, 160, 90), anchorSeconds: 348 }
        ])
      );
      expect(restarted.ok, restarted.error).toBe(true);
      expect(restarted.task?.id).toBe(seeded.task.id);
      expect(fixture.tasks.listTasks({ kind: 'web_distill' })).toHaveLength(1);
      expect(restarted.task?.frameCount).toBe(10);

      const sessionId = (
        fixture.service.getAutoCaptureState() as unknown as { captureSessionId?: string }
      ).captureSessionId;
      expect(sessionId).toBeTruthy();
      await waitFor(
        () => (fixture.tasks.getTask(seeded.task.id)?.frameCount ?? 0) >= 11,
        6000,
        'resumed frame appended'
      );
      await waitFor(
        () => (fixture.tasks.getTask(seeded.task.id)?.frameCount ?? 0) >= 12,
        15_000,
        'second resumed frame appended'
      );
      const captureState = fixture.service.getAutoCaptureState();
      const captureContext = captureState as unknown as {
        skippedDuplicates?: number;
        lastCaptureAt?: string | null;
      };
      expect(captureContext.skippedDuplicates ?? 0).toBeGreaterThanOrEqual(1);
      const firstNewAudio = await fixture.service.ingestAudioChunk({
        taskId: seeded.task.id,
        wav: makeWav(2, 16_000, 91),
        durationSeconds: 2,
        windowEndSeconds: 930,
        sampleRate: 16_000,
        videoStartSeconds: 920,
        videoEndSeconds: 930,
        chunkSeq: 1,
        captureSessionId: sessionId
      });
      expect(firstNewAudio.ok).toBe(true);
      const secondNewAudio = await fixture.service.ingestAudioChunk({
        taskId: seeded.task.id,
        wav: makeWav(2, 16_000, 92),
        durationSeconds: 2,
        windowEndSeconds: 960,
        sampleRate: 16_000,
        videoStartSeconds: 950,
        videoEndSeconds: 960,
        chunkSeq: 2,
        final: true,
        captureSessionId: sessionId
      });
      expect(secondNewAudio.ok).toBe(true);
      const midTask = fixture.tasks.getTask(seeded.task.id)!;
      expect(midTask.pendingAudioChunks).toBe(20);
      expect(midTask.audioChunkCount).toBe(20);
      expect(midTask.frameCount).toBeGreaterThanOrEqual(12);

      await fixture.service.stopWebDistill();
      await waitFor(
        () => fixture.tasks.getTask(seeded.task.id)?.status === 'ready_for_agent',
        8000,
        'offline task converges to ready'
      );
      const finished = fixture.tasks.getTask(seeded.task.id)!;
      expect(finished.status).toBe('ready_for_agent');
      expect(finished.frameCount).toBeGreaterThanOrEqual(12);
      expect(finished.pendingAudioChunks).toBe(20);
      expect(finished.audioChunkCount).toBe(20);
      expect(finished.interruptedAt).toBeFalsy();
      expect(fixture.tasks.listAudioChunks(seeded.task.id)).toHaveLength(20);

      const offline = await fixture.service.runOfflineAsr(seeded.task.id);
      expect(offline.ok, offline.error).toBe(true);
      expect(fixture.transcribeCalls).toHaveLength(20);
      const allRows = fixture.tasks.listAudioChunks(seeded.task.id);
      expect(allRows.every((row) => row.status === 'ok')).toBe(true);
      const afterAsr = fixture.tasks.getTask(seeded.task.id)!;
      expect(afterAsr.status).toBe('ready_for_agent');
      expect(afterAsr.pendingAudioChunks).toBe(0);
      expect(afterAsr.failedAudioChunks).toBe(0);
    } finally {
      await closeFixture(fixture);
    }
  }, 60_000);

  it('honours an explicit resumeTaskId even when duplicate same-video tasks exist', async () => {
    const fixture = setupFixture('resume-explicit');
    try {
      const larger = seedInterruptedTask(fixture, {
        id: 'task_larger',
        frames: 10,
        audioChunks: 18,
        updatedAt: '2026-12-29T10:30:00.000Z'
      });
      const smaller = seedInterruptedTask(fixture, {
        id: 'task_smaller',
        frames: 2,
        audioChunks: 0,
        updatedAt: '2026-12-29T10:40:00.000Z'
      });
      const resumed = await fixture.service.startWebDistill(
        startInput({ resumeTaskId: smaller.task.id }),
        frameSequence([{ png: makePng(66, 22, 33), anchorSeconds: 345 }])
      );
      expect(resumed.ok, resumed.error).toBe(true);
      expect(resumed.task?.id).toBe(smaller.task.id);
      await waitFor(
        () => (fixture.tasks.getTask(smaller.task.id)?.frameCount ?? 0) >= 3,
        6000,
        'explicit resume appended'
      );
      expect(fixture.tasks.getTask(larger.task.id)?.frameCount).toBe(10);
      await fixture.service.stopWebDistill();
    } finally {
      await closeFixture(fixture);
    }
  });

  it('finishes an interrupted preparation by submitting saved audio and converging to ready', async () => {
    const fixture = setupFixture('finish-preparation');
    try {
      const seeded = seedInterruptedTask(fixture, { frames: 4, audioChunks: 3 });
      const result = await fixture.service.finishInterruptedPreparation(seeded.task.id);
      expect(result.ok, result.error).toBe(true);
      expect(fixture.transcribeCalls).toHaveLength(3);
      const task = fixture.tasks.getTask(seeded.task.id)!;
      expect(task.status).toBe('ready_for_agent');
      expect(task.pendingAudioChunks).toBe(0);
      expect(task.failedAudioChunks).toBe(0);
      expect(task.interruptedAt).toBeFalsy();
      expect(
        fixture.tasks.listAudioChunks(seeded.task.id).every((row) => row.status === 'ok')
      ).toBe(true);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('never resumes completed/archived tasks and still creates a fresh task for them', async () => {
    const fixture = setupFixture('terminal-no-resume');
    try {
      const ready = seedInterruptedTask(fixture, { id: 'task_ready', frames: 3, audioChunks: 1 });
      fixture.tasks.updateTask({ id: ready.task.id, status: 'ready_for_agent' });
      const archived = seedInterruptedTask(fixture, {
        id: 'task_archived',
        frames: 2,
        audioChunks: 0,
        archivedAt: '2026-12-29T11:00:00.000Z'
      });
      expect(fixture.tasks.getTask(archived.task.id)?.archivedAt).toBeTruthy();
      const fresh = await fixture.service.startWebDistill(
        startInput(),
        frameSequence([{ png: makePng(5, 6, 7), anchorSeconds: 12 }])
      );
      expect(fresh.ok, fresh.error).toBe(true);
      expect(fresh.task?.id).not.toBe(ready.task.id);
      expect(fresh.task?.id).not.toBe(archived.task.id);
      await fixture.service.stopWebDistill();
    } finally {
      await closeFixture(fixture);
    }
  });

  it('does not hard-code platform paths when normalising URLs', () => {
    const windowsLike = normalizeDistillVideoIdentity({
      url: 'HTTPS://WWW.BILIBILI.COM/video/BV1eK4y1U7Qy/?p=6&C:\\temp\\lecture.mp4=1'
    });
    expect(windowsLike.url).toBe(
      'https://www.bilibili.com/video/BV1eK4y1U7Qy?C%3A%5Ctemp%5Clecture.mp4=1&p=6'
    );
    expect(windowsLike.videoId).toBe('BV1eK4y1U7Qy#p6');
    expect(windowsLike.url.includes('\\')).toBe(false);
  });
});
