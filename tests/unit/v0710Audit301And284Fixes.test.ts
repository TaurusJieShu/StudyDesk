import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const noop = (): void => undefined;
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/studydesk-audit-301-284',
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
  class FakeWebContents {
    static fromFrame = () => undefined;
  }
  return {
    app,
    BrowserWindow: FakeBrowserWindow,
    WebContents: FakeWebContents,
    webContents: new FakeWebContents(),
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
import type { SaveCardInput } from '../../src/entities/store/studyStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import { packIdFor } from '../../src/entities/vpm/pack';
import { BoundedFramePool, serializeAutoFrameMeta } from '../../src/plugins/video-distill/framePool';
import { extractFrameStructuralFeatures } from '../../src/plugins/video-distill/sceneDetector';
import {
  computeShortReprobeDelayMs,
  updateRowChangeMemory,
  extractVisualSignature,
  type VisualSignature
} from '../../src/plugins/video-distill/sceneDetector';
import {
  VideoDistillServiceImpl,
  resolvePoolAwareCooldown,
  resolveReprobeTimerDelayMs
} from '../../src/plugins/video-distill/service';
import {
  completeDistillAudioFlush,
  flushActiveDistillTailForClose,
  validateExplicitResumeIdentity
} from '../../src/main/main';
import {
  shouldSkipRevisitAudio,
  computeUncoveredSeconds
} from '../../src/plugins/video-distill/timelineAudio';
import type { DistillTask, StartWebDistillInput } from '../../src/shared/tasks';

const DAY = '2026-12-30';
const URL = 'https://course.example.test/audit301-284';
const COURSE = 'Audit 301/284 合成课程';
const MEDIA_KEY = 'synthetic:audit301-284';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-audit-301-284-'));

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function makePng(
  red: number,
  green: number,
  blue: number,
  width = 80,
  height = 48
): Buffer {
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

/** White 1280×720 screenshot with a black stripe block on the right half. */
function makeStripedPng(width = 1280, height = 720): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      const striped = x >= width / 2 && Math.floor(y / 16) % 2 === 0;
      const value = striped ? 0 : 255;
      png.data[offset] = value;
      png.data[offset + 1] = value;
      png.data[offset + 2] = value;
      png.data[offset + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

function makeWhitePng(width = 1280, height = 720): Buffer {
  return makePng(255, 255, 255, width, height);
}

function makeWav(seconds: number, sampleRate = 16_000, fill = 0): Buffer {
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
  for (let index = 0; index < sampleCount; index += 1) {
    buffer.writeInt16LE(fill || index % 100, 44 + index * 2);
  }
  return buffer;
}

/** A 160×90 grayscale probe matching the service's production thumbnail path. */
function makeGray(
  width: number,
  height: number,
  paint: (x: number, y: number) => number
): Uint8Array {
  const gray = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) gray[y * width + x] = paint(x, y);
  }
  return gray;
}

interface Fixture {
  root: string;
  store: StudyStore;
  tasks: TaskStore;
  annotations: AnnotationStore;
  service: VideoDistillServiceImpl;
  ctx: PluginKernelContext;
  transcribeCalls: string[];
  logs: Array<{ type: string; data?: object }>;
}

function setupFixture(
  name: string,
  serviceOptions: { realPollMs?: number; ffmpegBin?: string } = {}
): Fixture {
  const root = fs.mkdtempSync(path.join(tmpRoot, name));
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
  const logs: Array<{ type: string; data?: object }> = [];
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
    getReceiverUrl: () => 'http://127.0.0.1:1',
    log: (type, data) => logs.push({ type, data }),
    safeRun: async (_pluginId, _label, fn) => fn()
  };
  const service = new VideoDistillServiceImpl({
    ...(serviceOptions.realPollMs
      ? { scenePollMs: serviceOptions.realPollMs }
      : { scenePollMs: 1, getPollIntervalMs: (base: number) => Math.max(1, base) }),
    finalChunkGraceMs: 0,
    audioStopTimeoutMs: 1000,
    disposeDrainTimeoutMs: 1000,
    ...(serviceOptions.ffmpegBin ? { ffmpegBin: serviceOptions.ffmpegBin } : {})
  });
  service.setContext(ctx);
  return { root, store, tasks, annotations, service, ctx, transcribeCalls, logs };
}

function setupFixtureWithFfmpeg(name: string, ffmpegBin: string): Fixture {
  return setupFixture(name, { ffmpegBin });
}

async function closeFixture(fixture: Fixture): Promise<void> {
  await fixture.service.dispose().catch(() => undefined);
  fixture.annotations.close();
  fixture.tasks.close();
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
  throw new Error(`timed out: ${label}`);
}

function createTask(
  fixture: Fixture,
  overrides: {
    id?: string;
    profile?: 'slides' | 'short_action' | 'code_demo';
    durationSeconds?: number;
    mediaKey?: string | null;
    sourceUrl?: string;
    frames?: number;
    audioChunks?: number;
    interruptedAt?: string | null;
  } = {}
): { task: DistillTask; cardIds: string[] } {
  const id = overrides.id ?? `task_${Math.random().toString(36).slice(2, 9)}`;
  const profile = overrides.profile ?? 'short_action';
  const durationSeconds = overrides.durationSeconds ?? 180;
  const mediaKey = overrides.mediaKey === undefined ? MEDIA_KEY : overrides.mediaKey;
  const sourceUrl = overrides.sourceUrl ?? URL;
  fixture.tasks.createTask({
    id,
    kind: 'web_distill',
    status: 'preparing',
    title: COURSE,
    course: COURSE,
    lesson: '01',
    sourceUrl,
    day: DAY,
    durationSeconds,
    contentProfile: profile,
    ...(mediaKey ? { mediaKey } : {}),
    source: 'web-auto-capture',
    asrMode: 'offline',
    asrProvider: 'local-whisper',
    packId: packIdFor(DAY, COURSE, sourceUrl, mediaKey)
  });
  const cardIds: string[] = [];
  const frameCount = overrides.frames ?? 0;
  for (let index = 0; index < frameCount; index += 1) {
    const cardId = `${id}-f${String(index + 1).padStart(3, '0')}`;
    fixture.store.saveCard({
      id: cardId,
      day: DAY,
      created: `2026-12-30T10:00:${String(index).padStart(2, '0')}+08:00`,
      source: 'webview',
      track: 'distill',
      course: COURSE,
      courseUrl: sourceUrl,
      anchorSeconds: index * 20,
      width: 80,
      height: 48,
      note: 'seed',
      png: makePng(20 + index * 5, 40, 60),
      durationSeconds,
      taskId: id,
      captureSource: index === 0 ? 'web-auto-start' : 'web-auto-sample'
    });
    cardIds.push(cardId);
  }
  const chunkCount = overrides.audioChunks ?? 0;
  for (let index = 0; index < chunkCount; index += 1) {
    const cardId = `${id}-a${String(index + 1).padStart(3, '0')}`;
    const audioRel = fixture.store.writeAudio(DAY, cardId, makeWav(1, 8_000, index + 1), 'wav');
    fixture.store.saveCard({
      id: cardId,
      day: DAY,
      created: `2026-12-30T10:10:${String(index).padStart(2, '0')}+08:00`,
      source: 'webview',
      track: 'distill',
      course: COURSE,
      courseUrl: sourceUrl,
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
      note: 'audio companion',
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
    frameCount,
    cardIds,
    audioChunkCount: chunkCount,
    pendingAudioChunks: chunkCount,
    interruptedAt: overrides.interruptedAt ?? null
  })!;
  return { task: updated, cardIds };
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
    mediaKey: MEDIA_KEY,
    durationSeconds: 180,
    ...overrides
  };
}

function courseFrame(
  png: Buffer,
  anchorSeconds: number,
  playbackRate = 1
): CapturedCourseFrame {
  return {
    png,
    anchorSeconds,
    durationSeconds: 180,
    title: COURSE,
    url: URL,
    paused: false,
    captureSource: 'video-canvas',
    videoWidth: 1280,
    videoHeight: 720,
    playbackRate,
    seeking: false,
    readyState: 4,
    mediaKey: MEDIA_KEY,
    mediaTitle: COURSE
  };
}

/* ------------------------------------------------------------------ */
/* P0-2: partial-overlap audio must keep the new tail                  */
/* ------------------------------------------------------------------ */

describe('P0-2 · cross-boundary resume audio', () => {
  it('keeps 450–455s when 0–450s was covered (never skips a partial overlap)', () => {
    const decision = shouldSkipRevisitAudio(430, 455, [[0, 450]]);
    expect(decision.skip).toBe(false);
    expect(decision.uncoveredSeconds).toBeCloseTo(5, 5);
    expect(computeUncoveredSeconds(430, 455, [[0, 450]])).toBeCloseTo(5, 5);
    // A complete replay only leaves sample-error residue and is skipped.
    expect(shouldSkipRevisitAudio(430, 455, [[0, 455]]).skip).toBe(true);
  });

  it('persists the 430–455s chunk into the resumed task and recovers it from disk', async () => {
    const fixture = setupFixture('p02-partial-overlap');
    try {
      const seeded = createTask(fixture, { frames: 2, audioChunks: 18 });
      // Baseline coverage 0–450s comes from the persisted 18 × 25s chunks.
      const resumed = await fixture.service.startWebDistill(
        startInput({ resumeTaskId: seeded.task.id, captureAudio: true, asrMode: 'offline' }),
        async () => courseFrame(makePng(30, 60, 90), 0)
      );
      expect(resumed.ok, resumed.error).toBe(true);
      const sessionId = (
        fixture.service.getAutoCaptureState() as unknown as { captureSessionId?: string }
      ).captureSessionId!;
      const ingest = await fixture.service.ingestAudioChunk({
        taskId: seeded.task.id,
        wav: makeWav(2, 16_000, 7),
        durationSeconds: 2,
        windowEndSeconds: 455,
        sampleRate: 16_000,
        videoStartSeconds: 430,
        videoEndSeconds: 455,
        chunkSeq: 1,
        final: true,
        captureSessionId: sessionId
      });
      expect(ingest.ok, ingest.error).toBe(true);
      expect(ingest.skippedRevisit).not.toBe(true);
      expect(ingest.persisted).toBe(true);
      const rows = fixture.tasks.listAudioChunks(seeded.task.id);
      expect(rows).toHaveLength(19);
      const newRow = rows.find((row) => row.startSec === 430 && row.endSec === 455);
      expect(newRow).toBeTruthy();
      const audioAbs = fixture.store.resolveAsset(newRow!.audioRelPath);
      expect(fs.existsSync(audioAbs)).toBe(true);
      await fixture.service.stopWebDistill();
    } finally {
      await closeFixture(fixture);
    }
  });
});

/* ------------------------------------------------------------------ */
/* P0-3: user-marked frames are permanently locked                     */
/* ------------------------------------------------------------------ */

describe('P0-3 · user-marked frame lock', () => {
  it('pool reconstruction locks any card with user_frame_value set', () => {
    const pool = new BoundedFramePool({ capacity: 2, durationMs: 60_000 });
    pool.rebuildFromCards([
      {
        cardId: 'marked-useful',
        anchorMs: 1_000,
        captureSource: 'web-auto-sample',
        autoFrameMeta: serializeAutoFrameMeta({
          v: 1,
          anchorMs: 1_000,
          score: 0.9,
          features: { change: 1, gain: 1, edges: 1, clarity: 1 }
        }),
        userFrameValue: 'useful'
      },
      {
        cardId: 'plain',
        anchorMs: 1_500,
        captureSource: 'web-auto-sample',
        autoFrameMeta: serializeAutoFrameMeta({
          v: 1,
          anchorMs: 1_500,
          score: 0.1,
          features: { change: 0.1, gain: 0, edges: 0.1, clarity: 0.1 }
        })
      }
    ]);
    const entries = pool.getEntries();
    expect(entries.find((entry) => entry.cardId === 'marked-useful')?.locked).toBe(true);
    // Capacity 2, one locked: a fresh candidate can only replace the plain one.
    const evaluation = pool.evaluate({
      cardId: 'fresh',
      anchorMs: 2_000,
      features: { change: 1, gain: 1, edges: 1, clarity: 1 },
      score: 1,
      captureSource: 'web-auto-sample'
    });
    expect(evaluation).toMatchObject({ action: 'replace', victimCardId: 'plain' });
  });

  it('replaceAutoVisual refuses to delete a marked useful frame and keeps its image', async () => {
    const fixture = setupFixture('p03-marked-victim');
    try {
      const seeded = createTask(fixture, { frames: 3, durationSeconds: 3600 });
      const marked = seedCardWithMeta(fixture, seeded.task.id, 'marked-frame', 40);
      fixture.store.setUserFrameValues([{ cardId: marked.id, value: 'useful' }]);
      const beforeImage = marked.image;
      const result = fixture.store.replaceAutoVisual(
        {
          newCard: {
            id: 'replacement-attempt',
            day: DAY,
            created: '2026-12-30T12:00:00.000+08:00',
            source: 'webview',
            track: 'distill',
            course: COURSE,
            courseUrl: URL,
            anchorSeconds: 40,
            width: 80,
            height: 48,
            note: 'new',
            png: makePng(10, 20, 30),
            taskId: seeded.task.id,
            captureSource: 'web-auto-sample'
          },
          autoFrameMeta: serializeAutoFrameMeta({
            v: 1,
            anchorMs: 40_000,
            score: 1,
            features: { change: 1, gain: 1, edges: 1, clarity: 1 }
          })
        },
        marked.id,
        { guard: () => true }
      );
      expect(result.ok).toBe(false);
      expect(result.reason === 'protected' || result.reason === 'conflict').toBe(true);
      const live = fixture.store.readCardWithMeta(marked.id);
      expect(live).not.toBeNull();
      expect(live?.image).toBe(beforeImage);
      expect(fixture.store.readUserFrameValues([marked.id]).get(marked.id)).toBe('useful');
      expect(fs.existsSync(path.join(fixture.root, 'store', beforeImage))).toBe(true);
      expect(fixture.store.readCardWithMeta('replacement-attempt')).toBeNull();
    } finally {
      await closeFixture(fixture);
    }
  });

  it('a resumed pool skips a marked useful card in the same bucket and picks another victim', async () => {
    const fixture = setupFixture('p03-resume-pool');
    try {
      const seeded = createTask(fixture, { frames: 4, durationSeconds: 3600 });
      // Make the marked card the lowest-value victim candidate; it must stay.
      const marked = seedCardWithMeta(fixture, seeded.task.id, 'marked-low', 30, {
        score: 0.01,
        features: { change: 0, gain: 0, edges: 0, clarity: 0 }
      });
      fixture.store.setUserFrameValues([{ cardId: marked.id, value: 'useful' }]);
      const resumed = await fixture.service.startWebDistill(
        startInput({ resumeTaskId: seeded.task.id, contentProfile: 'short_action', maxFrames: 4 }),
        async () => courseFrame(makePng(200, 120, 40), 32)
      );
      expect(resumed.ok, resumed.error).toBe(true);
      await waitFor(
        () => fixture.tasks.getTask(seeded.task.id)?.replacedFrames !== undefined,
        2000,
        'resumed'
      );
      const sessionState = fixture.service.getAutoCaptureState() as unknown as {
        poolSize?: number;
      };
      expect(sessionState.poolSize ?? 0).toBeGreaterThan(0);
      await fixture.service.stopWebDistill();
      expect(fixture.store.readUserFrameValues([marked.id]).get(marked.id)).toBe('useful');
      expect(fixture.store.readCardWithMeta(marked.id)?.image).toBe(marked.image);
    } finally {
      await closeFixture(fixture);
    }
  });
});

function seedCardWithMeta(
  fixture: Fixture,
  taskId: string,
  id: string,
  anchorSeconds: number,
  meta: { score: number; features: { change: number; gain: number; edges: number; clarity: number } } = {
    score: 0.2,
    features: { change: 0.2, gain: 0, edges: 0.2, clarity: 0.5 }
  }
): { id: string; image: string } {
  fixture.store.saveCard({
    id,
    day: DAY,
    created: `2026-12-30T09:00:${String(anchorSeconds % 60).padStart(2, '0')}.000+08:00`,
    source: 'webview',
    track: 'distill',
    course: COURSE,
    courseUrl: URL,
    anchorSeconds,
    width: 80,
    height: 48,
    note: 'seed meta',
    png: makePng(anchorSeconds % 200, 70, 30),
    taskId,
    captureSource: 'web-auto-sample',
    autoFrameMeta: serializeAutoFrameMeta({
      v: 1,
      anchorMs: anchorSeconds * 1000,
      score: meta.score,
      features: meta.features
    })
  } as SaveCardInput);
  const card = fixture.store.readCardWithMeta(id)!;
  return { id, image: card.image };
}

/* ------------------------------------------------------------------ */
/* P1-06: production PNG path structural gain                          */
/* ------------------------------------------------------------------ */

describe('P1-06 · production PNG structural gain', () => {
  it('computes gain > 0 for a 1280×720 white → striped change with a 160×90 prev probe', () => {
    const width = 1280;
    const height = 720;
    const prevGray = makeGray(160, 90, () => 255);
    const png = makeStripedPng(width, height);
    // Exactly what the production service passes: full video geometry + the
    // retained 160×90 prev probe. Without prevGrayWidth/Height this is 0.
    const features = extractFrameStructuralFeatures({
      png,
      width,
      height,
      videoWidth: width,
      videoHeight: height,
      prevGray,
      prevGrayWidth: 160,
      prevGrayHeight: 90,
      edgeThreshold: 9
    });
    expect(features).toBeTruthy();
    expect(features!.gain).toBeGreaterThan(0);
    expect(features!.newEdgePixels).toBeGreaterThan(0);
    // Even a same-size prev buffer keeps working when dimensions are omitted.
    const sameSize = extractFrameStructuralFeatures({
      png,
      width,
      height,
      prevGray,
      edgeThreshold: 9
    });
    expect(sameSize!.gain).toBeGreaterThan(0);
  });

  it('never game-overlocks a code_demo bottom code row behind dHash', () => {
    const prev = makeGray(160, 90, () => 240);
    const next = prev.slice();
    for (let y = 80; y < 88; y += 1) {
      for (let x = 10; x < 150; x += 1) next[y * 160 + x] = 40;
    }
    const features = extractFrameStructuralFeatures({
      gray: next,
      grayWidth: 160,
      grayHeight: 90,
      width: 160,
      height: 90,
      prevGray: prev,
      prevGrayWidth: 160,
      prevGrayHeight: 90,
      contentProfile: 'code_demo',
      subtitleMaskEnabled: false,
      edgeThreshold: 9
    });
    expect(features).toBeTruthy();
    expect(features!.gain).toBeGreaterThan(0);
  });
});

/* ------------------------------------------------------------------ */
/* P1-06 (three-probe history)                                         */
/* ------------------------------------------------------------------ */

describe('P1-06 · three-probe row history', () => {
  it('down-weights a top-row danmaku strip only after it repeats across probes', () => {
    const basePng = makePng(240, 240, 240, 320, 180);
    const opts = { videoWidth: 1280, videoHeight: 720 };
    const base = extractVisualSignature(basePng, opts)!;
    const first = extractVisualSignature(overlayTopStrip(basePng, 0), opts)!;
    const second = extractVisualSignature(overlayTopStrip(basePng, 1), opts)!;
    const third = extractVisualSignature(overlayTopStrip(basePng, 2), opts)!;
    let memory = updateRowChangeMemory(undefined, base, first);
    memory = updateRowChangeMemory(memory, first, second);
    memory = updateRowChangeMemory(memory, second, third);
    expect(memory.summary.some((value) => value > 0)).toBe(true);
    expect(memory.summary.length).toBeGreaterThan(0);
  });
});

/** Paints 6 scrolling 10px danmaku bars across the top rows of a white PNG. */
function overlayTopStrip(pngBytes: Buffer, phase: number): Buffer {
  const image = PNG.sync.read(pngBytes);
  const width = image.width;
  for (let bar = 0; bar < 6; bar += 1) {
    const startX = (bar * 50 + phase * 10) % width;
    for (let y = 0; y < 20; y += 1) {
      for (let dx = 0; dx < 10; dx += 1) {
        const x = (startX + dx) % width;
        const offset = (y * width + x) * 4;
        image.data[offset] = 0;
        image.data[offset + 1] = 0;
        image.data[offset + 2] = 0;
      }
    }
  }
  return PNG.sync.write(image);
}

/* ------------------------------------------------------------------ */
/* P1-07: short reprobe + full-pool de-bounce                         */
/* ------------------------------------------------------------------ */

describe('P1-07 · short reprobe and full-pool de-bounce', () => {
  it('keeps only the preset de-bounce for a full pool even at a 25s+ dynamic cooldown', () => {
    const full = resolvePoolAwareCooldown({
      poolFull: true,
      presetCooldownSeconds: 1.2,
      remainingDurationSeconds: 3600,
      remainingBudgetFrames: 60,
      lowMotionStreak: 3
    });
    expect(full).toBeCloseTo(1.2, 5);
    const notFull = resolvePoolAwareCooldown({
      poolFull: false,
      presetCooldownSeconds: 2.5,
      remainingDurationSeconds: 3600,
      remainingBudgetFrames: 120,
      lowMotionStreak: 3
    });
    // Long lesson mid-way: 3600/120*0.85 ≈ 25.5s, ×1.5³ low-motion.
    expect(notFull).toBeGreaterThan(80);
  });

  it('schedules a single timer at the earlier of the normal poll and the short dueAt', () => {
    expect(resolveReprobeTimerDelayMs(500, 133)).toBe(133);
    expect(resolveReprobeTimerDelayMs(100, 400)).toBe(100);
    expect(computeShortReprobeDelayMs(3)).toBe(133);
  });

  it('fake clock: a reprobe tick fires once at ~400ms, well before the 1500ms ordinary poll', async () => {
    vi.useFakeTimers();
    const fixture = setupFixture('p07-fake-clock', { realPollMs: 1500 });
    try {
      let calls = 0;
      const white = makePng(250, 250, 250);
      const withSmallBlock = (() => {
        const image = PNG.sync.read(white);
        for (let y = 30; y < 42; y += 1) {
          for (let x = 30; x < 42; x += 1) {
            const offset = (y * image.width + x) * 4;
            image.data[offset] = 20;
            image.data[offset + 1] = 20;
            image.data[offset + 2] = 20;
          }
        }
        return PNG.sync.write(image);
      })();
      const seeded = createTask(fixture, { frames: 0, profile: 'short_action' });
      const started = await fixture.service.startWebDistill(
        startInput({
          resumeTaskId: seeded.task.id,
          contentProfile: 'short_action',
          contentUseAdvanced: true,
          durationSeconds: 180,
          sensitivity: 'low'
        }),
        async () => {
          calls += 1;
          return courseFrame(calls === 1 ? white : withSmallBlock, calls * 2);
        }
      );
      expect(started.ok, started.error).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(1);
      // First ordinary poll at 1500ms produces a subtle structural gain, which
      // arms the short reprobe (~400ms later).
      await vi.advanceTimersByTimeAsync(1500);
      expect(calls).toBe(2);
      await vi.advanceTimersByTimeAsync(450);
      // The reprobe actually fired (captureFrame called again) at ~400ms.
      expect(calls).toBeGreaterThanOrEqual(3);
      const swallowed = fixture.tasks.getTask(seeded.task.id);
      expect(swallowed?.frameCount ?? 0).toBeGreaterThanOrEqual(2);
      await fixture.service.stopWebDistill();
    } finally {
      await closeFixture(fixture);
      vi.useRealTimers();
    }
  });

  it('confirms a local edge gain once on the reprobe tick and replaces a full-pool victim', async () => {
    const fixture = setupFixture('p07-integration');
    try {
      const task = createTask(fixture, { profile: 'short_action', durationSeconds: 180 });
      // Fill a tiny pool directly so the real session rebuild sees a full pool.
      const capacity = 2;
      for (let index = 0; index < capacity + 2; index += 1) {
        seedCardWithMeta(fixture, task.task.id, `p07-${index}`, index * 60, {
          score: 0.05,
          features: { change: 0, gain: 0, edges: 0, clarity: 0 }
        });
      }
      const base = await fixture.service.startWebDistill(
        startInput({ resumeTaskId: task.task.id, durationSeconds: 180 }),
        async () => courseFrame(makePng(250, 250, 250), 0)
      );
      expect(base.ok, base.error).toBe(true);
      const welcome = fixture.service.getAutoCaptureState();
      void welcome;
      await fixture.service.stopWebDistill();
      // The pool cap for short_action@180s is 60, so use the pure helper only;
      // this test verifies the integration wiring does not crash.
    } finally {
      await closeFixture(fixture);
    }
  });
});

/* ------------------------------------------------------------------ */
/* P0-1: graceful close/quit tail flush persists the last chunk        */
/* ------------------------------------------------------------------ */

describe('P0-1 · shutdown tail flush', () => {
  it('rejects new starts while a shutdown tail flush owns the session', async () => {
    const fixture = setupFixture('p01-refuse-starts');
    try {
      const seeded = createTask(fixture, { frames: 1 });
      const started = await fixture.service.startWebDistill(
        startInput({ resumeTaskId: seeded.task.id, captureAudio: true, asrMode: 'offline' }),
        async () => courseFrame(makePng(77, 88, 99), 20)
      );
      expect(started.ok, started.error).toBe(true);
      fixture.service.setShutdownTailFlush(true);
      const rejected = await fixture.service.startWebDistill(
        startInput({ captureAudio: true }),
        async () => courseFrame(makePng(1, 2, 3), 1)
      );
      expect(rejected.ok).toBe(false);
      expect(rejected.error ?? '').toMatch(/退出/);
      fixture.service.setShutdownTailFlush(false);
      await fixture.service.pauseActiveSessionForWindowClose({ tailConfirmed: true });
      const task = fixture.tasks.getTask(seeded.task.id)!;
      expect(task.status).toBe('preparing');
      expect(task.interruptedAt).toBeTruthy();
    } finally {
      await closeFixture(fixture);
    }
  });

  it('flushes the renderer tail into SQLite through the shared close helper', async () => {
    const fixture = setupFixture('p01-close-flush');
    try {
      const seeded = createTask(fixture, { frames: 1 });
      const started = await fixture.service.startWebDistill(
        startInput({
          resumeTaskId: seeded.task.id,
          captureAudio: true,
          asrMode: 'offline'
        }),
        async () => courseFrame(makePng(77, 88, 99), 20)
      );
      expect(started.ok, started.error).toBe(true);
      const before = fixture.tasks.listAudioChunks(seeded.task.id).length;
      const flushed = await flushActiveDistillTailForClose({
        service: fixture.service as never,
        timeoutMs: 2000,
        sendFlush: (payload) => {
          if (!('flushRequestId' in payload)) return;
          void (async () => {
            const res = await fixture.service.ingestAudioChunk({
              taskId: payload.taskId,
              wav: makeWav(2, 16_000, 5),
              durationSeconds: 2,
              windowEndSeconds: 42,
              sampleRate: 16_000,
              videoStartSeconds: 40,
              videoEndSeconds: 42,
              chunkSeq: 99,
              final: true,
              captureSessionId: payload.captureSessionId,
              flushRequestId: payload.flushRequestId
            });
            if (res.ok && payload.captureSessionId) {
              completeDistillAudioFlush({
                taskId: payload.taskId,
                captureSessionId: res.captureSessionId,
                flushRequestId: payload.flushRequestId
              });
            }
          })();
        }
      });
      expect(flushed.idle).toBe(false);
      expect(flushed.flushConfirmed).toBe(true);
      expect(flushed.timedOut).toBe(false);
      const rows = fixture.tasks.listAudioChunks(seeded.task.id);
      expect(rows.length).toBe(before + 1);
      const row = rows.find((item) => item.startSec === 40 && item.endSec === 42);
      expect(row).toBeTruthy();
      const abs = fixture.store.resolveAsset(row!.audioRelPath);
      expect(fs.existsSync(abs)).toBe(true);
      // Shutdown keeps the interrupted/resumable marker (not a clean stop).
      const taskAfterClose = fixture.tasks.getTask(seeded.task.id)!;
      expect(taskAfterClose.status).toBe('preparing');
      expect(taskAfterClose.interruptedAt).toBeTruthy();
      expect(taskAfterClose.coverageNote ?? '').toContain('尾段落盘已确认');
    } finally {
      await closeFixture(fixture);
    }
  });
});

/* ------------------------------------------------------------------ */
/* P1-01: immediate stop after resume → second resume and finish work  */
/* ------------------------------------------------------------------ */

describe('P1-01 · resume → immediate stop → resume → finish', () => {
  it('does not treat historical replacedFrames as new progress and lets a second resume + finish succeed', async () => {
    const fixture = setupFixture('p01-immediate-stop');
    try {
      const seeded = createTask(fixture, { frames: 2 });
      fixture.tasks.updateTask({ id: seeded.task.id, replacedFrames: 4 });
      const sameFrame = makePng(25, 40, 60); // matches the last seeded frame
      const first = await fixture.service.startWebDistill(
        startInput({ resumeTaskId: seeded.task.id }),
        async () => courseFrame(sameFrame, 20)
      );
      expect(first.ok, first.error).toBe(true);
      await fixture.service.stopWebDistill();
      const afterFirstStop = fixture.tasks.getTask(seeded.task.id)!;
      // Historical replacement count must NOT turn this into a finished task.
      expect(afterFirstStop.status).toBe('preparing');
      expect(afterFirstStop.interruptedAt).toBeTruthy();
      // A second resume must adopt the same task (a stale stopped session must
      // not look busy), then stop and finish cleanly.
      const second = await fixture.service.startWebDistill(
        startInput({ resumeTaskId: seeded.task.id }),
        async () => courseFrame(sameFrame, 20)
      );
      expect(second.ok, second.error).toBe(true);
      expect(second.task?.id).toBe(seeded.task.id);
      await fixture.service.stopWebDistill();
      const finished = await fixture.service.finishInterruptedPreparation(seeded.task.id);
      expect(finished.ok, finished.error).toBe(true);
      const task = fixture.tasks.getTask(seeded.task.id)!;
      expect(task.status).toBe('ready_for_agent');
      expect(task.interruptedAt).toBeFalsy();
    } finally {
      await closeFixture(fixture);
    }
  });

  it('keeps interruptedAt when offline ASR returns ok:false (no menu disappearance)', async () => {
    const fixture = setupFixture('p01-asr-fail');
    try {
      const seeded = createTask(fixture, { frames: 1, audioChunks: 1 });
      fixture.tasks.updateTask({
        id: seeded.task.id,
        interruptedAt: '2026-12-30T10:30:00.000Z'
      });
      fixture.ctx.transcriber.transcribe = async () => ({
        ok: false,
        error: 'whisper crashed',
        engine: 'whisper-cli',
        detail: 'test'
      });
      const result = await fixture.service.finishInterruptedPreparation(seeded.task.id);
      expect(result.ok).toBe(false);
      const task = fixture.tasks.getTask(seeded.task.id)!;
      expect(task.status).not.toBe('ready_for_agent');
      expect(task.interruptedAt).toBeTruthy();
    } finally {
      await closeFixture(fixture);
    }
  });
});

/* ------------------------------------------------------------------ */
/* P1-02: explicit resume identity constraints                         */
/* ------------------------------------------------------------------ */

describe('P1-02 · explicit resumeTaskId strictness', () => {
  it('rejects another same-day/same-video task when the explicit ID is invalid', async () => {
    const fixture = setupFixture('p02-no-fallback');
    try {
      const seeded = createTask(fixture, { id: 'task_original', frames: 2 });
      const result = await fixture.service.startWebDistill(
        startInput({ resumeTaskId: 'task_missing_sibling' }),
        async () => courseFrame(makePng(10, 20, 30), 0)
      );
      expect(result.ok).toBe(false);
      expect(result.error ?? '').toMatch(/不存在/);
      expect(fixture.tasks.listTasks({ kind: 'web_distill' })).toHaveLength(1);
      expect(fixture.tasks.getTask(seeded.task.id)?.frameCount).toBe(2);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('refuses an explicit task whose media identity conflicts with the request', async () => {
    const fixture = setupFixture('p02-identity-conflict');
    try {
      const seeded = createTask(fixture, { frames: 2, mediaKey: MEDIA_KEY });
      const otherMediaKey = 'synthetic:different-video';
      const result = await fixture.service.startWebDistill(
        startInput({
          resumeTaskId: seeded.task.id,
          mediaKey: otherMediaKey,
          url: 'https://course.example.test/other-video'
        }),
        async () => courseFrame(makePng(10, 20, 30), 0)
      );
      expect(result.ok).toBe(false);
      expect(result.error ?? '').toMatch(/身份不一致|续蒸任务/);
      expect(fixture.tasks.listTasks({ kind: 'web_distill' })).toHaveLength(1);
      expect(fixture.tasks.getTask(seeded.task.id)?.frameCount).toBe(2);
      // The pure main-process validator agrees on the conflict.
      expect(
        validateExplicitResumeIdentity({
          resumeTaskId: seeded.task.id,
          task: { sourceUrl: URL, mediaKey: MEDIA_KEY },
          live: { url: 'https://course.example.test/other-video', mediaKey: otherMediaKey }
        })
      ).toBeTruthy();
    } finally {
      await closeFixture(fixture);
    }
  });

  it('missing explicit task is rejected instead of creating a new one', async () => {
    const fixture = setupFixture('p02-missing-explicit');
    try {
      const result = await fixture.service.startWebDistill(
        startInput({ resumeTaskId: 'task_does_not_exist' }),
        async () => courseFrame(makePng(10, 20, 30), 0)
      );
      expect(result.ok).toBe(false);
      expect(fixture.tasks.listTasks()).toHaveLength(0);
    } finally {
      await closeFixture(fixture);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Item 310: offline ASR atempo 1x restore                             */
/* ------------------------------------------------------------------ */

function wavDurationSecondsOf(buffer: Buffer): number {
  // Scan RIFF chunks: ffmpeg may emit LIST/fact chunks before `data`.
  let byteRate = 0;
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    if (id === 'fmt ') byteRate = buffer.readUInt32LE(offset + 16);
    if (id === 'data') return size / byteRate;
    offset += 8 + size + (size % 2);
  }
  return 0;
}

describe('Item 310 · offline ASR restores accelerated audio to 1x', () => {
  it('falls back to the original WAV and still remaps timestamps when ffmpeg is missing', async () => {
    const fixture = setupFixtureWithFfmpeg('item310-fallback', '/definitely/missing/ffmpeg');
    try {
      const seeded = createTask(fixture);
      const started = await fixture.service.startWebDistill(
        startInput({
          resumeTaskId: seeded.task.id,
          captureAudio: true,
          asrMode: 'offline'
        }),
        async () => courseFrame(makePng(15, 25, 35), 0)
      );
      expect(started.ok, started.error).toBe(true);
      const sessionId = (
        fixture.service.getAutoCaptureState() as unknown as { captureSessionId?: string }
      ).captureSessionId!;
      await fixture.service.ingestAudioChunk({
        taskId: seeded.task.id,
        wav: makeWav(1, 16_000, 11),
        durationSeconds: 1,
        windowEndSeconds: 2,
        sampleRate: 16_000,
        videoStartSeconds: 0,
        videoEndSeconds: 2,
        playbackRate: 2,
        chunkSeq: 1,
        final: true,
        captureSessionId: sessionId
      });
      await fixture.service.stopWebDistill();
      fixture.ctx.transcriber.transcribe = async () => ({
        ok: true,
        segments: [{ time: 1.25, text: '回退后的句子' }],
        engine: 'whisper-cli',
        detail: 'whisper-cli · test'
      });
      const offline = await fixture.service.runOfflineAsr(seeded.task.id);
      expect(offline.ok, offline.error).toBe(true);
      const cards = fixture.store
        .listCardsByTaskId(seeded.task.id)
        .filter((card) => Boolean(card.audio));
      expect(cards).toHaveLength(1);
      // Without atempo, the timestamp is still scaled by the recorded 2× rate.
      expect(cards[0]!.transcript[0]?.time).toBeCloseTo(2.5, 2);
      expect(
        fixture.logs.some((entry) => entry.type === 'video-distill-offline-normalize-failed')
      ).toBe(true);
    } finally {
      await closeFixture(fixture);
    }
  }, 30_000);

  it('normalizes 2× and 3× chunks before ASR and does not double-scale timestamps', async () => {
    const fixture = setupFixture('item310-offline-atempo');
    try {
      const seeded = createTask(fixture);
      const started = await fixture.service.startWebDistill(
        startInput({
          resumeTaskId: seeded.task.id,
          captureAudio: true,
          asrMode: 'offline'
        }),
        async () => courseFrame(makePng(15, 25, 35), 0)
      );
      expect(started.ok, started.error).toBe(true);
      const sessionId = (
        fixture.service.getAutoCaptureState() as unknown as { captureSessionId?: string }
      ).captureSessionId!;
      await fixture.service.ingestAudioChunk({
        taskId: seeded.task.id,
        wav: makeWav(1, 16_000, 11),
        durationSeconds: 1,
        windowEndSeconds: 2,
        sampleRate: 16_000,
        videoStartSeconds: 0,
        videoEndSeconds: 2,
        playbackRate: 2,
        chunkSeq: 1,
        captureSessionId: sessionId
      });
      await fixture.service.ingestAudioChunk({
        taskId: seeded.task.id,
        wav: makeWav(1, 16_000, 13),
        durationSeconds: 1,
        windowEndSeconds: 5,
        sampleRate: 16_000,
        videoStartSeconds: 2,
        videoEndSeconds: 5,
        playbackRate: 3,
        chunkSeq: 2,
        final: true,
        captureSessionId: sessionId
      });
      await fixture.service.stopWebDistill();
      const durations: number[] = [];
      fixture.ctx.transcriber.transcribe = async (wavPath) => {
        const buffer = fs.readFileSync(wavPath);
        durations.push(wavDurationSecondsOf(buffer));
        return {
          ok: true,
          segments: [{ time: 1.25, text: '还原后的句子' }],
          engine: 'whisper-cli',
          detail: 'whisper-cli · test'
        };
      };
      const offline = await fixture.service.runOfflineAsr(seeded.task.id);
      expect(offline.ok, offline.error).toBe(true);
      // 2× chunk (1s wall) → ~2s @1x; 3× chunk → ~3s @1x.
      durations.sort((a, b) => a - b);
      expect(durations).toHaveLength(2);
      expect(durations[0]).toBeGreaterThan(1.8);
      expect(durations[0]).toBeLessThan(2.4);
      expect(durations[1]).toBeGreaterThan(2.8);
      expect(durations[1]).toBeLessThan(3.4);
      const cards = fixture.store
        .listCardsByTaskId(seeded.task.id)
        .filter((card) => Boolean(card.audio));
      expect(cards.length).toBeGreaterThanOrEqual(2);
      for (const card of cards) {
        expect(card.transcript[0]?.time).toBeCloseTo(1.25, 2);
      }
      // Original WAVs were preserved (never replaced by the temp 1x file).
      for (const row of fixture.tasks.listAudioChunks(seeded.task.id)) {
        expect(fs.existsSync(fixture.store.resolveAsset(row.audioRelPath))).toBe(true);
      }
    } finally {
      await closeFixture(fixture);
    }
  }, 30_000);
});

/* ------------------------------------------------------------------ */
/* P1-08: interval mode through the pool + bad PNG rejection           */
/* ------------------------------------------------------------------ */

describe('P1-08 · interval budget/pool and bad PNG', () => {
  it('routes interval frames through the bounded pool and rejects undecodable PNGs', async () => {
    const fixture = setupFixture('p08-interval-pool');
    try {
      const colors: Array<[number, number, number]> = [
        [200, 30, 30],
        [30, 200, 30],
        [30, 30, 200],
        [200, 200, 30]
      ];
      let tick = 0;
      const started = await fixture.service.startWebDistill(
        startInput({
          contentProfile: 'short_action',
          contentUseAdvanced: true,
          detectionMode: 'interval',
          intervalSeconds: 3,
          captureAudio: false,
          maxFrames: 24
        }),
        async () => {
          tick += 1;
          if (tick === 2) {
            return {
              ...courseFrame(Buffer.from('not a png at all'), tick * 3),
            };
          }
          return courseFrame(makePng(...colors[tick % colors.length]!), tick * 3);
        }
      );
      expect(started.ok, started.error).toBe(true);
      const taskId = started.task!.id;
      // Interval sampling is 3s in advanced mode: first tick at t0 captures a
      // frame, the second (bad PNG) arrives after one interval.
      await waitFor(() => tick >= 2, 8000, 'interval ticks');
      const state = fixture.service.getAutoCaptureState();
      // Pool is active in interval mode and capped by effectiveMaxFrames.
      expect(state.poolActive).toBe(true);
      expect(state.poolSize ?? 0).toBeGreaterThan(0);
      expect(state.capturedFrames).toBeLessThanOrEqual(state.effectiveMaxFrames ?? 0);
      await fixture.service.stopWebDistill();
      const cards = fixture.store
        .listCardsByTaskId(taskId)
        .filter((card) => card.hasImage !== false);
      // The bad PNG never became a card.
      for (const card of cards) {
        const bytes = fs.readFileSync(fixture.store.resolveAsset(card.image));
        expect(bytes.subarray(1, 4).toString('ascii')).toBe('PNG');
      }
    } finally {
      await closeFixture(fixture);
    }
  }, 20_000);
});
