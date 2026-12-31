import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PNG } from 'pngjs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AnnotationStore } from '../../src/core/annotationStore';
import type {
  CapturedCourseFrame,
  PluginKernelContext,
  TranscriberLike
} from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { FrameFeedbackStore } from '../../src/entities/feedback/frameFeedbackStore';
import { StudyStore, type SaveCardInput } from '../../src/entities/store/studyStore';
import { deleteTaskFrame } from '../../src/entities/store/taskInspector';
import { packIdFor } from '../../src/entities/vpm/pack';
import {
  serializeAutoFrameMeta,
  type FrameFeatures
} from '../../src/plugins/video-distill/framePool';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import type { StartWebDistillInput } from '../../src/shared/tasks';

const DAY = '2026-12-30';
const URL = 'https://course.example.test/item284';
const COURSE = 'Item284 合成课程';
let root = '';
let fixture: Fixture;

interface Fixture {
  root: string;
  store: StudyStore;
  tasks: TaskStore;
  annotations: AnnotationStore;
  feedback: FrameFeedbackStore;
  service: VideoDistillServiceImpl;
  ctx: PluginKernelContext;
}

function makePng(red: number, green: number, blue: number, width = 80, height = 48): Buffer {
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
  const bytes = Math.round(seconds * sampleRate) * 2;
  const wav = Buffer.alloc(44 + bytes);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + bytes, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(bytes, 40);
  return wav;
}

function setup(): Fixture {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-item284-'));
  const vault = path.join(root, 'vault');
  fs.mkdirSync(vault, { recursive: true });
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const feedback = new FrameFeedbackStore(path.join(root, 'feedback-user'));
  feedback.configure(true, 256);
  const events = new EventBus();
  const routes = new PluginRouteRegistry();
  const transcriber: TranscriberLike = {
    name: 'stub',
    detail: 'stub',
    transcribe: async () => ({
      ok: true,
      segments: [{ time: 0, text: '合成转写' }],
      engine: 'stub',
      detail: 'stub'
    })
  };
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot: vault,
    store,
    tasks,
    annotations,
    transcriber,
    events,
    routes,
    getDay: () => DAY,
    getReceiverUrl: () => 'http://127.0.0.1:1',
    log: () => undefined,
    safeRun: async (_pluginId, _label, fn) => fn()
  };
  const service = new VideoDistillServiceImpl({
    scenePollMs: 1,
    getPollIntervalMs: (base) => Math.max(1, base),
    finalChunkGraceMs: 0,
    audioStopTimeoutMs: 1000,
    disposeDrainTimeoutMs: 1000
  });
  service.setContext(ctx);
  return { root, store, tasks, annotations, feedback, service, ctx };
}

async function close(): Promise<void> {
  await fixture.service.dispose().catch(() => undefined);
  fixture.feedback.close();
  fixture.annotations.close();
  fixture.tasks.close();
  fixture.store.close();
}

async function waitFor(predicate: () => boolean, timeoutMs = 8000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out: ${label}`);
}

function frame(
  anchorSeconds: number,
  color: [number, number, number],
  playbackRate = 1
): CapturedCourseFrame {
  return {
    png: makePng(...color),
    anchorSeconds,
    durationSeconds: 180,
    title: COURSE,
    url: URL,
    paused: false,
    captureSource: 'video-canvas',
    videoWidth: 80,
    videoHeight: 48,
    playbackRate,
    seeking: false,
    readyState: 4,
    mediaKey: 'synthetic:item284',
    mediaTitle: COURSE
  };
}

function startInput(overrides: Partial<StartWebDistillInput> = {}): StartWebDistillInput {
  return {
    mode: 'auto_capture',
    url: URL,
    title: COURSE,
    course: COURSE,
    lesson: '01',
    contentProfile: 'short_action',
    contentUseAdvanced: true,
    detectionMode: 'scene',
    sensitivity: 'high',
    captureAudio: false,
    mediaKey: 'synthetic:item284',
    durationSeconds: 180,
    maxFrames: 24,
    ...overrides
  };
}

function seedCard(
  taskId: string,
  id: string,
  anchorSeconds: number,
  extra: Partial<SaveCardInput> = {},
  meta?: FrameFeatures
): string {
  fixture.store.saveCard({
    id,
    day: DAY,
    created: `2026-12-30T10:00:${String(anchorSeconds % 60).padStart(2, '0')}.000+08:00`,
    source: 'webview',
    track: 'distill',
    course: COURSE,
    courseUrl: URL,
    anchorSeconds,
    width: 80,
    height: 48,
    note: 'seed',
    png: makePng(anchorSeconds % 255, 40, 70),
    taskId,
    captureSource: 'web-auto-sample',
    ...(meta
      ? {
          autoFrameMeta: serializeAutoFrameMeta({
            v: 1,
            anchorMs: anchorSeconds * 1000,
            score: 0.5,
            features: meta
          })
        }
      : {}),
    ...extra
  });
  return id;
}

function taskRows(): DatabaseSync {
  return new DatabaseSync(fixture.store.dbPath);
}

function feedbackDeletedCount(): number {
  const file = path.join(fixture.feedback.directory, 'feedback.sqlite');
  if (!fs.existsSync(file)) return 0;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db
      .prepare("SELECT COUNT(*) AS n FROM samples WHERE label_kind = 'deleted_frame'")
      .get() as { n: number };
    return Number(row.n ?? 0);
  } finally {
    db.close();
  }
}

function createTask() {
  const task = fixture.tasks.createTask({
    id: 'task_item284',
    kind: 'web_distill',
    status: 'preparing',
    title: COURSE,
    course: COURSE,
    lesson: '01',
    sourceUrl: URL,
    day: DAY,
    durationSeconds: 180,
    contentProfile: 'short_action',
    mediaKey: 'synthetic:item284',
    source: 'web-auto-capture',
    packId: packIdFor(DAY, COURSE, URL, 'synthetic:item284')
  });
  return task;
}

describe('Item 284 Lane B service + SQLite integration', () => {
  beforeEach(() => {
    fixture = setup();
  });

  afterEach(async () => {
    await close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('keeps probing after the pool fills and reports replacements without claiming capture stopped', async () => {
    let tick = 0;
    const colors: Array<[number, number, number]> = [
      [200, 20, 20],
      [20, 200, 20],
      [20, 20, 200],
      [220, 200, 20],
      [200, 20, 200],
      [20, 200, 200]
    ];
    const started = await fixture.service.startWebDistill(startInput(), async () => {
      tick += 1;
      return frame(Math.min(180, tick * 2), colors[tick % colors.length]!, 3);
    });
    expect(started.ok).toBe(true);
    const taskId = started.task!.id;
    await waitFor(() => tick > 60, 12_000, 'continued probes');
    const state = fixture.service.getAutoCaptureState();
    expect(state.frameLimitReached).not.toBe(true);
    expect(state.poolSize).toBeLessThanOrEqual(state.effectiveMaxFrames ?? 0);
    expect(state.progressLabel ?? '').not.toContain('未再截屏');
    const task = fixture.tasks.getTask(taskId);
    expect(task?.coverageNote).toContain('已择优替换');
    await fixture.service.stopWebDistill();
  }, 20_000);

  it('enforces all four guards in replaceAutoVisual and leaves feedback samples untouched', async () => {
    const task = createTask();
    const base = {
      chunk: seedCard(task.id, 'guard-chunk', 1, { captureSource: 'web-auto-sample' }),
      start: seedCard(task.id, 'guard-start', 0, { captureSource: 'web-auto-start' }),
      backfill: seedCard(task.id, 'guard-backfill', 2, { captureSource: 'web-gap-backfill' }),
      audio: seedCard(task.id, 'guard-audio', 3, {
        captureSource: 'web-auto-sample',
        audio: 'audio/2026-12-30/guard-audio.wav'
      }),
      artifact: seedCard(task.id, 'guard-artifact', 4),
      note: seedCard(task.id, 'guard-note', 5),
      draft: seedCard(task.id, 'guard-draft', 6)
    };
    fixture.tasks.recordAudioChunk({
      taskId: task.id,
      cardId: base.chunk,
      chunkIndex: 0,
      audioRelPath: 'audio/x.wav',
      status: 'pending'
    });
    const db = taskRows();
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS vpm_artifacts (
        id TEXT PRIMARY KEY, pack TEXT NOT NULL, kind TEXT NOT NULL, card_id TEXT NOT NULL,
        t REAL NOT NULL, sampled_t REAL NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL,
        mime_type TEXT NOT NULL, sha256 TEXT NOT NULL, region TEXT, created INTEGER NOT NULL
      )`);
      db.prepare(
        'INSERT INTO vpm_artifacts (id, pack, kind, card_id, t, sampled_t, width, height, mime_type, sha256, region, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run('art1', task.packId, 'frame', base.artifact, 1, 1, 10, 10, 'image/png', 'x', '{}', 1);
    } finally {
      db.close();
    }
    fixture.store.saveLessonNote({
      courseUrl: URL,
      courseTitle: COURSE,
      day: DAY,
      markdown: `![x](studydesk-card:${base.note})`
    });
    const attempts: string[] = [];
    for (const [name, cardId] of Object.entries(base)) {
      const newId = `new-${name}`;
      const result = fixture.store.replaceAutoVisual(
        {
          newCard: {
            id: newId,
            day: DAY,
            created: '2026-12-30T11:00:00.000+08:00',
            source: 'webview',
            track: 'distill',
            course: COURSE,
            courseUrl: URL,
            anchorSeconds: 10,
            width: 80,
            height: 48,
            note: 'new',
            png: makePng(10, 10, 10),
            taskId: task.id,
            captureSource: 'web-auto-sample'
          },
          autoFrameMeta: serializeAutoFrameMeta({
            v: 1,
            anchorMs: 10000,
            score: 0.9,
            features: { change: 1, gain: 1, edges: 1, clarity: 1 }
          })
        },
        cardId,
        {
          guard: ({ victimCardId }) => victimCardId !== base.draft
        }
      );
      attempts.push(`${name}:${result.ok}`);
      expect(result.ok).toBe(false);
      expect(fixture.store.readCardWithMeta(newId)).toBeNull();
      expect(fs.existsSync(path.join(root, 'store', 'assets', DAY, `${newId}.png`))).toBe(false);
      expect(fixture.store.readCardWithMeta(cardId)).not.toBeNull();
    }
    expect(attempts).toEqual([
      'chunk:false',
      'start:false',
      'backfill:false',
      'audio:false',
      'artifact:false',
      'note:false',
      'draft:false'
    ]);
    expect(feedbackDeletedCount()).toBe(0);
  });

  it('keeps Phase 2 feedback.deleted_frame at zero for automatic replacements, then counts one real human delete', async () => {
    const task = createTask();
    const kept: string[] = [];
    for (let index = 0; index < 20; index += 1) {
      kept.push(
        seedCard(task.id, `fb-${index}`, index * 8, {
          captureSource: index === 0 ? 'web-auto-start' : 'web-auto-sample'
        })
      );
    }
    fixture.tasks.updateTask({
      id: task.id,
      status: 'ready_for_agent',
      frameCount: kept.length,
      cardIds: kept
    });
    for (let index = 0; index < 8; index += 1) {
      const victim = kept.at(-1)!;
      const newId = `auto-repl-${index}`;
      const result = fixture.store.replaceAutoVisual(
        {
          newCard: {
            id: newId,
            day: DAY,
            created: `2026-12-30T12:00:0${index}.000+08:00`,
            source: 'webview',
            track: 'distill',
            course: COURSE,
            courseUrl: URL,
            anchorSeconds: 100 + index,
            width: 80,
            height: 48,
            note: 'replacement',
            png: makePng(20 + index, 120, 80),
            taskId: task.id,
            captureSource: 'web-auto-sample'
          },
          autoFrameMeta: serializeAutoFrameMeta({
            v: 1,
            anchorMs: (100 + index) * 1000,
            score: 0.9,
            features: { change: 0.9, gain: 0.9, edges: 0.8, clarity: 0.9 }
          })
        },
        victim,
        { guard: () => true }
      );
      expect(result.ok).toBe(true);
      kept[kept.length - 1] = newId;
    }
    fixture.tasks.updateTask({ id: task.id, status: 'distilled' });
    expect(feedbackDeletedCount()).toBe(0);
    const deleted = deleteTaskFrame(
      {
        store: fixture.store,
        tasks: fixture.tasks,
        frameFeedback: fixture.feedback,
        resolveAssetUrl: (rel) => rel
      },
      task.id,
      kept.at(-1)!
    );
    expect(deleted.ok).toBe(true);
    expect(feedbackDeletedCount()).toBe(1);
  });

  it('routes realtime audio to the locked first frame or companion instead of locking auto samples', async () => {
    const task = createTask();
    seedCard(task.id, 'audio-start', 0, { captureSource: 'web-auto-start' });
    seedCard(task.id, 'audio-sample', 1, { captureSource: 'web-auto-sample' });
    fixture.tasks.updateTask({
      id: task.id,
      status: 'preparing',
      cardIds: ['audio-start', 'audio-sample']
    });
    const started = await fixture.service.startWebDistill(
      startInput({ captureAudio: true, asrMode: 'offline', resumeTaskId: task.id }),
      async () => frame(0, [20, 40, 60])
    );
    expect(started.ok).toBe(true);
    const audio = await fixture.service.ingestAudioChunk({
      taskId: task.id,
      wav: makeWav(1),
      durationSeconds: 1,
      windowEndSeconds: 1,
      sampleRate: 16_000,
      videoStartSeconds: 0,
      videoEndSeconds: 1
    });
    expect(audio.ok).toBe(true);
    const startAfter = fixture.store.readCardWithMeta('audio-start');
    expect(startAfter?.audio).toBeTruthy();
    expect(startAfter?.audioOnly).not.toBe(true);
    const sampleAfter = fixture.store.readCardWithMeta('audio-sample');
    expect(sampleAfter?.audio).toBeNull();
    expect(sampleAfter?.captureSource).toBe('web-auto-sample');
    await fixture.service.stopWebDistill();
  });

  it('rebuilds the pool on 301 resume and treats replacement-only progress as valid completion', async () => {
    const task = createTask();
    const seeded: string[] = [];
    for (let index = 0; index < 6; index += 1) {
      seeded.push(
        seedCard(
          task.id,
          `resume-${index}`,
          index * 20,
          {
            captureSource: index === 0 ? 'web-auto-start' : 'web-auto-sample'
          },
          { change: 0.2, gain: 0, edges: 0.2, clarity: 0.5 }
        )
      );
    }
    fixture.tasks.updateTask({
      id: task.id,
      status: 'preparing',
      interruptedAt: '2026-12-30T11:00:00.000Z',
      frameCount: seeded.length,
      cardIds: seeded
    });
    let tick = 0;
    const started = await fixture.service.startWebDistill(
      startInput({ resumeTaskId: task.id }),
      async () => {
        tick += 1;
        return frame(120 + tick, [250 - tick, 120, tick + 40]);
      }
    );
    expect(started.ok).toBe(true);
    await waitFor(() => tick > 3, 5000, 'resumed probes');
    await fixture.service.stopWebDistill();
    const finished = fixture.tasks.getTask(task.id);
    expect(finished?.status).not.toBe('failed');
    expect(finished?.status).toBe('ready_for_agent');
    expect(finished?.replacedFrames ?? 0).toBeGreaterThanOrEqual(0);
  });
});
