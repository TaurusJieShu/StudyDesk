import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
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
import type { CardWithMeta } from '../../src/entities/store/studyStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import { buildPacks, isVisualCard, packIdFor } from '../../src/entities/vpm/pack';
import {
  GapBackfillTracker,
  analyzeTaskCoverage,
  audioRangesForCard,
  buildTaskCoverageReport
} from '../../src/plugins/video-distill/coverageBackfill';
import { createVideoDistillRoutes } from '../../src/plugins/video-distill/routes';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import {
  DEFAULT_MIN_GAP_SECONDS,
  formatBackfillCompleteToast,
  normalizeGapRange
} from '../../src/shared/backfill';
import type { DistillAudioChunkPayload } from '../../src/shared/ipc';
import type { DistillTask } from '../../src/shared/tasks';

const DAY = '2026-12-25';
const COURSE = 'W24 覆盖缺口课程';
const LESSON_URL = 'https://example.test/course/w24-lesson-1';

let tmpRoot = '';

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-w24-backfill-'));
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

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

function makeWav(seconds: number, sampleRate = 8_000): Buffer {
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
  return buffer;
}

interface Fixture {
  root: string;
  store: StudyStore;
  tasks: TaskStore;
  annotations: AnnotationStore;
  events: EventBus;
  routes: PluginRouteRegistry;
  service: VideoDistillServiceImpl;
  ctx: PluginKernelContext;
  logs: Array<{ type: string; data: Record<string, unknown> }>;
  toasts: Array<{ tone: string; text: string }>;
  state: { transcribeDelayMs: number; transcribeCalls: number };
}

function setupFixture(name: string): Fixture {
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
  const logs: Array<{ type: string; data: Record<string, unknown> }> = [];
  const toasts: Array<{ tone: string; text: string }> = [];
  events.on('toast', (payload) => {
    toasts.push({ tone: payload.tone, text: payload.text });
  });
  const state = { transcribeDelayMs: 0, transcribeCalls: 0 };
  const transcriber: TranscriberLike = {
    name: 'whisper-cli',
    detail: 'whisper-cli · ggml-test.bin',
    transcribe: async () => {
      state.transcribeCalls += 1;
      if (state.transcribeDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, state.transcribeDelayMs));
      }
      return {
        ok: true,
        segments: [{ time: 0, text: '补录转写句子' }],
        engine: 'whisper-cli',
        detail: 'whisper-cli · ggml-test.bin'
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
  const service = new VideoDistillServiceImpl({ scenePollMs: 20, finalChunkGraceMs: 30 });
  service.setContext(ctx);
  return { root, store, tasks, annotations, events, routes, service, ctx, logs, toasts, state };
}

async function closeFixture(fixture: Fixture): Promise<void> {
  await fixture.service.dispose().catch(() => undefined);
  fixture.tasks.close();
  fixture.annotations.close();
  fixture.store.close();
}

let cardCounter = 0;

function addCard(
  fixture: Fixture,
  options: {
    anchorSeconds: number;
    audioWindowStart: number | null;
    audioDurationSeconds: number | null;
    durationSeconds?: number | null;
    audioOnly?: boolean;
    hasImage?: boolean;
    transcript?: Array<{ time: number; text: string }>;
    withAudio?: boolean;
    course?: string;
    courseUrl?: string;
    day?: string;
  }
): string {
  cardCounter += 1;
  const id = `w24-card-${String(cardCounter).padStart(4, '0')}`;
  const day = options.day ?? DAY;
  fixture.store.saveCard({
    id,
    day,
    created: new Date().toISOString(),
    source: 'webview',
    track: 'distill',
    course: options.course ?? COURSE,
    courseUrl: options.courseUrl ?? LESSON_URL,
    anchorSeconds: options.anchorSeconds,
    transcript: options.transcript ?? [{ time: 0, text: `片段 ${options.anchorSeconds}s` }],
    audio: options.withAudio === false ? null : `audio/${day}/${id}.wav`,
    note: 'w24 fixture',
    width: 32,
    height: 18,
    png: makePng(options.anchorSeconds % 255, (options.anchorSeconds * 3) % 255, 90),
    durationSeconds: options.durationSeconds === undefined ? 300 : options.durationSeconds,
    audioWindowStart: options.audioWindowStart,
    audioDurationSeconds: options.audioDurationSeconds,
    audioOnly: options.audioOnly,
    hasImage: options.hasImage
  });
  return id;
}

function createWebTask(
  fixture: Fixture,
  overrides: Partial<Parameters<TaskStore['createTask']>[0]> = {}
): DistillTask {
  return fixture.tasks.createTask({
    kind: 'web_distill',
    status: 'ready_for_agent',
    packId: packIdFor(DAY, COURSE, LESSON_URL),
    title: 'W24 第 1 讲',
    course: COURSE,
    lesson: '第 1 讲',
    sourceUrl: LESSON_URL,
    day: DAY,
    progress: 100,
    progressLabel: '等待 Agent 蒸馏',
    coverageNote: '初始覆盖说明',
    ...overrides
  });
}

/** 0–120s + 180–300s 已覆盖、缺口 [120, 180]、总时长 300s 的标准任务。 */
function seedCoveredCourse(fixture: Fixture): { taskId: string; cardIds: string[] } {
  const cardIds = [
    addCard(fixture, { anchorSeconds: 0, audioWindowStart: 0, audioDurationSeconds: 120 }),
    addCard(fixture, { anchorSeconds: 180, audioWindowStart: 180, audioDurationSeconds: 120 })
  ];
  const task = createWebTask(fixture, {
    frameCount: 2,
    segmentCount: 2,
    audioChunkCount: 2,
    durationSeconds: 300
  });
  return { taskId: task.id, cardIds };
}

interface ControllableCapture {
  captureFrame: () => Promise<CapturedCourseFrame>;
  setAnchor: (seconds: number) => void;
  calls: () => number;
}

function controllableCapture(initialAnchor: number): ControllableCapture {
  let anchor = initialAnchor;
  let calls = 0;
  const captureFrame = async (): Promise<CapturedCourseFrame> => {
    calls += 1;
    const rounded = Math.round(anchor);
    return {
      png: makePng(rounded % 256, (rounded * 5) % 256, 120),
      anchorSeconds: anchor,
      durationSeconds: 300,
      title: 'W24 第 1 讲',
      url: LESSON_URL,
      paused: false,
      captureSource: 'video-canvas',
      playbackRate: 1,
      seeking: false,
      readyState: 4
    };
  };
  return {
    captureFrame,
    setAnchor: (seconds: number) => {
      anchor = seconds;
    },
    calls: () => calls
  };
}

function chunkPayload(
  taskId: string,
  chunkSeq: number,
  startSeconds: number,
  endSeconds: number,
  final = false
): DistillAudioChunkPayload {
  return {
    taskId,
    wav: makeWav(1),
    durationSeconds: 1,
    windowEndSeconds: endSeconds,
    sampleRate: 8_000,
    videoStartSeconds: startSeconds,
    videoEndSeconds: endSeconds,
    chunkSeq,
    final
  };
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`condition not met in ${timeoutMs}ms: ${label}`);
}

async function waitForTask(
  fixture: Fixture,
  taskId: string,
  predicate: (task: DistillTask) => boolean,
  label = 'task predicate'
): Promise<DistillTask> {
  let last: DistillTask | null = null;
  await waitFor(
    () => {
      last = fixture.tasks.getTask(taskId);
      return Boolean(last && predicate(last));
    },
    `${label} (last=${last ? `${last.status}/${last.progressLabel}` : 'missing'})`
  );
  return last!;
}

async function waitForBackfillState(
  fixture: Fixture,
  taskId: string,
  state: string,
  timeoutMs = 10_000
): Promise<void> {
  await waitFor(
    () => fixture.service.getTaskCoverage(taskId)?.activeBackfill?.state === state,
    `backfill state=${state}`,
    timeoutMs
  );
}

async function advanceAnchor(capture: ControllableCapture, anchorSeconds: number): Promise<void> {
  const before = capture.calls();
  capture.setAnchor(anchorSeconds);
  await waitFor(() => capture.calls() >= before + 2, `anchor ${anchorSeconds} observed`);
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

describe('v0.7.5 coverage analysis (analyzeTaskCoverage)', () => {
  it('识别 0–120s + 180–300s 的精确缺口 [120, 180] 与 80% 覆盖率，并只统计真实视觉帧', async () => {
    const fixture = setupFixture('coverage-80');
    try {
      const cardIds = [
        addCard(fixture, { anchorSeconds: 0, audioWindowStart: 0, audioDurationSeconds: 120 }),
        addCard(fixture, { anchorSeconds: 180, audioWindowStart: 180, audioDurationSeconds: 120 }),
        // audio-only companion：不能进入 visualFrameTimes
        addCard(fixture, {
          anchorSeconds: 240,
          audioWindowStart: 240,
          audioDurationSeconds: 60,
          audioOnly: true,
          hasImage: false
        }),
        // 同一学习日+课程但不同讲次：不能混入本任务
        addCard(fixture, {
          anchorSeconds: 100,
          audioWindowStart: 0,
          audioDurationSeconds: 300,
          courseUrl: 'https://example.test/course/w24-lesson-2'
        })
      ];
      expect(cardIds.length).toBe(4);
      const task = createWebTask(fixture, { durationSeconds: 300 });

      const report = fixture.service.getTaskCoverage(task.id);
      expect(report).not.toBeNull();
      expect(report!.taskId).toBe(task.id);
      expect(report!.durationSeconds).toBe(300);
      expect(report!.audioCoveredRanges).toEqual([
        [0, 120],
        [180, 300]
      ]);
      expect(report!.missingGaps).toEqual([
        {
          id: 'gap-120000-180000',
          startSeconds: 120,
          endSeconds: 180,
          durationSeconds: 60,
          leadInSeconds: 118
        }
      ]);
      expect(report!.coverageRatio).toBe(0.8);
      expect(report!.canBackfill).toBe(true);
      expect(report!.minGapSeconds).toBe(DEFAULT_MIN_GAP_SECONDS);
      // audioOnly 伴随卡和不同讲次的卡都不应计入真实视觉帧
      expect(report!.visualFrameTimes).toEqual([0, 180]);
      // 纯函数入口与 service 入口一致
      expect(analyzeTaskCoverage(task.id, fixture.ctx)).toEqual(report);
      expect(analyzeTaskCoverage('missing-task', fixture.ctx)).toBeNull();
      expect(fixture.service.getTaskCoverage('missing-task')).toBeNull();
    } finally {
      await closeFixture(fixture);
    }
  });

  it('过滤 <10s 微小抖动缝隙，只保留 >=10s 的有意义缺口', async () => {
    const fixture = setupFixture('coverage-min-gap');
    try {
      addCard(fixture, { anchorSeconds: 0, audioWindowStart: 0, audioDurationSeconds: 100 });
      addCard(fixture, { anchorSeconds: 100, audioWindowStart: 105, audioDurationSeconds: 195 });
      const tinyGapTask = createWebTask(fixture, { durationSeconds: 300 });
      const tinyReport = fixture.service.getTaskCoverage(tinyGapTask.id)!;
      expect(tinyReport.missingGaps).toEqual([]);
      expect(tinyReport.coverageRatio).toBe(0.983);
      expect(tinyReport.canBackfill).toBe(false);

      const otherUrl = 'https://example.test/course/w24-lesson-min-gap';
      addCard(fixture, {
        anchorSeconds: 0,
        audioWindowStart: 0,
        audioDurationSeconds: 100,
        courseUrl: otherUrl
      });
      addCard(fixture, {
        anchorSeconds: 111,
        audioWindowStart: 111,
        audioDurationSeconds: 189,
        courseUrl: otherUrl
      });
      const realGapTask = createWebTask(fixture, {
        durationSeconds: 300,
        sourceUrl: otherUrl,
        packId: packIdFor(DAY, COURSE, otherUrl)
      });
      const realReport = fixture.service.getTaskCoverage(realGapTask.id)!;
      expect(realReport.missingGaps).toHaveLength(1);
      expect(realReport.missingGaps[0]).toMatchObject({
        startSeconds: 100,
        endSeconds: 111,
        durationSeconds: 11,
        leadInSeconds: 98
      });
      expect(realReport.coverageRatio).toBe(0.963);
      expect(realReport.canBackfill).toBe(true);
      // 自定义阈值可以放宽
      const relaxed = analyzeTaskCoverage(tinyGapTask.id, fixture.ctx, { minGapSeconds: 5 })!;
      expect(relaxed.missingGaps).toHaveLength(1);
      expect(relaxed.missingGaps[0]).toMatchObject({ startSeconds: 100, endSeconds: 105 });
    } finally {
      await closeFixture(fixture);
    }
  });

  it('未知时长视频诚实返回 coverageRatio: null，不虚构结尾缺口', async () => {
    const fixture = setupFixture('coverage-unknown-duration');
    try {
      addCard(fixture, {
        anchorSeconds: 0,
        audioWindowStart: 0,
        audioDurationSeconds: 120,
        durationSeconds: null
      });
      addCard(fixture, {
        anchorSeconds: 180,
        audioWindowStart: 180,
        audioDurationSeconds: 120,
        durationSeconds: null
      });
      const unknownTask = createWebTask(fixture, { durationSeconds: null });
      const report = fixture.service.getTaskCoverage(unknownTask.id)!;
      expect(report.durationSeconds).toBeNull();
      expect(report.coverageRatio).toBeNull();
      expect(report.audioCoveredRanges).toEqual([
        [0, 120],
        [180, 300]
      ]);
      // 只报告被真实观测到的内部缺口，不猜测 300s 之后还有什么
      expect(report.missingGaps).toEqual([
        {
          id: 'gap-120000-180000',
          startSeconds: 120,
          endSeconds: 180,
          durationSeconds: 60,
          leadInSeconds: 118
        }
      ]);
      expect(report.canBackfill).toBe(true);

      // 只有单段 [0,120] 且时长未知：结尾是否缺失未知，不报缺口
      const soloUrl = 'https://example.test/course/w24-lesson-solo';
      addCard(fixture, {
        anchorSeconds: 0,
        audioWindowStart: 0,
        audioDurationSeconds: 120,
        durationSeconds: null,
        courseUrl: soloUrl
      });
      const soloTask = createWebTask(fixture, {
        durationSeconds: null,
        sourceUrl: soloUrl,
        packId: packIdFor(DAY, COURSE, soloUrl)
      });
      const soloReport = fixture.service.getTaskCoverage(soloTask.id)!;
      expect(soloReport.coverageRatio).toBeNull();
      expect(soloReport.missingGaps).toEqual([]);
      expect(soloReport.canBackfill).toBe(false);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('canBackfill 仅在存在 http(s) sourceUrl 且确有缺口时为 true', async () => {
    const fixture = setupFixture('coverage-can-backfill');
    try {
      const fileUrl = 'file:///tmp/w24-local-video.mp4';
      addCard(fixture, {
        anchorSeconds: 0,
        audioWindowStart: 0,
        audioDurationSeconds: 120,
        courseUrl: fileUrl
      });
      addCard(fixture, {
        anchorSeconds: 180,
        audioWindowStart: 180,
        audioDurationSeconds: 120,
        courseUrl: fileUrl
      });
      const localTask = createWebTask(fixture, {
        kind: 'local_video',
        sourceUrl: fileUrl,
        packId: packIdFor(DAY, COURSE, fileUrl)
      });
      const localReport = fixture.service.getTaskCoverage(localTask.id)!;
      expect(localReport.missingGaps).toHaveLength(1);
      expect(localReport.canBackfill).toBe(false);

      const fullUrl = 'https://example.test/course/w24-lesson-full';
      addCard(fixture, {
        anchorSeconds: 0,
        audioWindowStart: 0,
        audioDurationSeconds: 300,
        courseUrl: fullUrl
      });
      const fullTask = createWebTask(fixture, {
        sourceUrl: fullUrl,
        packId: packIdFor(DAY, COURSE, fullUrl),
        durationSeconds: 300
      });
      const fullReport = fixture.service.getTaskCoverage(fullTask.id)!;
      expect(fullReport.missingGaps).toEqual([]);
      expect(fullReport.coverageRatio).toBe(1);
      expect(fullReport.canBackfill).toBe(false);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('audioRangesForCard 优先真实音频窗口，缺时长时使用有效分段范围', async () => {
    const fixture = setupFixture('coverage-card-ranges');
    try {
      const windowId = addCard(fixture, {
        anchorSeconds: 10,
        audioWindowStart: 10,
        audioDurationSeconds: 5
      });
      const segmentId = addCard(fixture, {
        anchorSeconds: 30,
        audioWindowStart: 30,
        audioDurationSeconds: null,
        transcript: [
          { time: 0, text: '第一句' },
          { time: 12, text: '最后一句' }
        ]
      });
      const noWindowId = addCard(fixture, {
        anchorSeconds: 50,
        audioWindowStart: null,
        audioDurationSeconds: 20
      });
      const byId = new Map(fixture.store.listAllWithMeta().map((card) => [card.id, card]));
      expect(audioRangesForCard(byId.get(windowId)!)).toEqual([[10, 15]]);
      expect(audioRangesForCard(byId.get(segmentId)!)).toEqual([[30, 42]]);
      expect(audioRangesForCard(byId.get(noWindowId)!)).toEqual([]);
      expect(isVisualCard(byId.get(windowId)!)).toBe(true);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('多缺口、贴边合并、全片缺口 0 覆盖率的精确计算', async () => {
    const fixture = setupFixture('coverage-multi-gap');
    try {
      // 没有任何卡片：已知 300s → 全片缺口 [0, 300]，覆盖率 0
      const emptyTask = createWebTask(fixture, { durationSeconds: 300 });
      const emptyReport = fixture.service.getTaskCoverage(emptyTask.id)!;
      expect(emptyReport.audioCoveredRanges).toEqual([]);
      expect(emptyReport.visualFrameTimes).toEqual([]);
      expect(emptyReport.missingGaps).toEqual([
        {
          id: 'gap-0-300000',
          startSeconds: 0,
          endSeconds: 300,
          durationSeconds: 300,
          leadInSeconds: 0
        }
      ]);
      expect(emptyReport.coverageRatio).toBe(0);
      expect(emptyReport.canBackfill).toBe(true);

      const url = 'https://example.test/course/w24-lesson-multi';
      // 0–100 与 100–150 贴合（合并）；200–240；260–300
      addCard(fixture, {
        anchorSeconds: 0,
        audioWindowStart: 0,
        audioDurationSeconds: 100,
        courseUrl: url
      });
      addCard(fixture, {
        anchorSeconds: 100,
        audioWindowStart: 100,
        audioDurationSeconds: 50,
        courseUrl: url
      });
      addCard(fixture, {
        anchorSeconds: 200,
        audioWindowStart: 200,
        audioDurationSeconds: 40,
        courseUrl: url
      });
      addCard(fixture, {
        anchorSeconds: 260,
        audioWindowStart: 260,
        audioDurationSeconds: 40,
        courseUrl: url
      });
      const task = createWebTask(fixture, {
        durationSeconds: 300,
        sourceUrl: url,
        packId: packIdFor(DAY, COURSE, url)
      });
      const report = fixture.service.getTaskCoverage(task.id)!;
      expect(report.audioCoveredRanges).toEqual([
        [0, 150],
        [200, 240],
        [260, 300]
      ]);
      expect(report.missingGaps.map((gap) => [gap.startSeconds, gap.endSeconds])).toEqual([
        [150, 200],
        [240, 260]
      ]);
      expect(report.missingGaps[0]!.leadInSeconds).toBe(148);
      expect(report.missingGaps[1]!.leadInSeconds).toBe(238);
      // 已覆盖 150 + 40 + 40 = 230s / 300s
      expect(report.coverageRatio).toBe(0.767);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('任务 durationSeconds 缺失时，从卡片真实 durationSeconds 推导总时长', async () => {
    const fixture = setupFixture('coverage-duration-fallback');
    try {
      addCard(fixture, {
        anchorSeconds: 0,
        audioWindowStart: 0,
        audioDurationSeconds: 120,
        durationSeconds: 300
      });
      addCard(fixture, {
        anchorSeconds: 180,
        audioWindowStart: 180,
        audioDurationSeconds: 120,
        durationSeconds: 300
      });
      const task = createWebTask(fixture, { durationSeconds: null });
      const report = fixture.service.getTaskCoverage(task.id)!;
      expect(report.durationSeconds).toBe(300);
      expect(report.coverageRatio).toBe(0.8);
      expect(report.missingGaps).toHaveLength(1);
      expect(report.missingGaps[0]).toMatchObject({ startSeconds: 120, endSeconds: 180 });
    } finally {
      await closeFixture(fixture);
    }
  });
});

describe('v0.7.5 GapBackfillTracker continuity', () => {
  it('从 lead-in 连续播放到 gapEnd + 2 才算完成，快进跳过缺口不算', () => {
    const tracker = new GapBackfillTracker({ gapStartSeconds: 120, gapEndSeconds: 180 });
    expect(tracker.target).toEqual({
      gapStartSeconds: 120,
      gapEndSeconds: 180,
      leadInSeconds: 118,
      autoStopAtSeconds: 182
    });
    for (const anchor of [118, 130, 142, 154, 166, 178]) {
      expect(tracker.observeAnchor(anchor)).toBe(false);
    }
    expect(tracker.observeAnchor(182)).toBe(true);
    expect(tracker.completed).toBe(true);
    expect(tracker.skipped).toBe(false);

    const skipper = new GapBackfillTracker({ gapStartSeconds: 120, gapEndSeconds: 180 });
    expect(skipper.observeAnchor(118)).toBe(false);
    expect(skipper.observeAnchor(200)).toBe(false);
    expect(skipper.completed).toBe(false);
    expect(skipper.skipped).toBe(true);

    // 直接落在缺口中间：没有覆盖缺口起点，不算连续补录
    const midGap = new GapBackfillTracker({ gapStartSeconds: 120, gapEndSeconds: 180 });
    expect(midGap.observeAnchor(150)).toBe(false);
    expect(midGap.observeAnchor(182)).toBe(false);
    expect(midGap.skipped).toBe(true);
  });

  it('回拖后直接跳到终点不会误判完成；seeking 帧被忽略；回拖后重播整段可完成', () => {
    const tracker = new GapBackfillTracker({ gapStartSeconds: 120, gapEndSeconds: 180 });
    expect(tracker.observeAnchor(118)).toBe(false);
    expect(tracker.observeAnchor(150)).toBe(false);
    // 回拖到缺口之前：旧连续轨迹失效
    expect(tracker.observeAnchor(100)).toBe(false);
    expect(tracker.observeAnchor(182)).toBe(false);
    expect(tracker.completed).toBe(false);
    expect(tracker.skipped).toBe(true);

    // 回拖后重新完整播放整个缺口仍可完成
    expect(tracker.observeAnchor(118)).toBe(false);
    expect(tracker.observeAnchor(140)).toBe(false);
    expect(tracker.observeAnchor(160)).toBe(false);
    expect(tracker.observeAnchor(182)).toBe(true);

    const seeking = new GapBackfillTracker({ gapStartSeconds: 120, gapEndSeconds: 180 });
    expect(seeking.observeAnchor(118)).toBe(false);
    expect(seeking.observeAnchor(130, { seeking: true })).toBe(false);
    expect(seeking.observeAnchor(130)).toBe(false);
    for (const anchor of [140, 152, 164, 176]) {
      expect(seeking.observeAnchor(anchor)).toBe(false);
    }
    expect(seeking.observeAnchor(182, { seeking: true })).toBe(false);
    expect(seeking.completed).toBe(false);
    expect(seeking.observeAnchor(182)).toBe(true);
  });

  it('音频窗口必须连续覆盖 [gapStart, gapEnd + 2]，中间断开就不能完成', () => {
    const tracker = new GapBackfillTracker({ gapStartSeconds: 120, gapEndSeconds: 180 });
    expect(tracker.observeAudioRange(118, 140)).toBe(false);
    // 中间断开 5s（大于 0.75s 容差）
    expect(tracker.observeAudioRange(145, 182)).toBe(false);
    expect(tracker.completed).toBe(false);
    // 补上断开的一段后连续覆盖达标
    expect(tracker.observeAudioRange(140, 145)).toBe(true);
    expect(tracker.completed).toBe(true);

    // 乱序到达也能合并
    const outOfOrder = new GapBackfillTracker({ gapStartSeconds: 120, gapEndSeconds: 180 });
    expect(outOfOrder.observeAudioRange(150, 182)).toBe(false);
    expect(outOfOrder.observeAudioRange(118, 150)).toBe(true);
    expect(outOfOrder.completed).toBe(true);
  });
});

describe('v0.7.5 targeted gap backfill (append to existing task)', () => {
  it('定向补录追加回原任务：任务总数不变、VPM 包合并后缺口消失、覆盖率升至 100%', async () => {
    const fixture = setupFixture('backfill-append');
    try {
      const { taskId, cardIds } = seedCoveredCourse(fixture);
      const before = fixture.tasks.getTask(taskId)!;
      const capture = controllableCapture(118);

      const started = await fixture.service.startGapBackfill({
        taskId,
        gapStartSeconds: 120,
        gapEndSeconds: 180,
        captureFrame: capture.captureFrame
      });
      expect(started.ok).toBe(true);
      expect(started.state).toBe('capturing');
      expect(started.plan).toEqual({
        taskId,
        gapStartSeconds: 120,
        gapEndSeconds: 180,
        leadInSeconds: 118,
        autoStopAtSeconds: 182,
        reuseTaskId: true,
        day: DAY,
        course: COURSE,
        sourceUrl: LESSON_URL
      });
      expect(started.target).toEqual({
        gapStartSeconds: 120,
        gapEndSeconds: 180,
        leadInSeconds: 118,
        autoStopAtSeconds: 182
      });
      expect(started.task?.status).toBe('preparing');
      expect(fixture.tasks.listTasks()).toHaveLength(1);
      expect(fixture.tasks.listTasks()[0]!.id).toBe(taskId);

      // 原任务被复用并临时置为 preparing，不新增分裂的重复任务
      const preparing = fixture.tasks.getTask(taskId)!;
      expect(preparing.status).toBe('preparing');
      expect(preparing.id).toBe(before.id);
      expect(preparing.coverageNote).toContain('定向缺口补录 2:00–3:00');

      const midReport = fixture.service.getTaskCoverage(taskId)!;
      expect(midReport.backfillTarget).toEqual(started.target);
      expect(midReport.activeBackfill?.state).toBe('capturing');
      expect(midReport.activeBackfill?.coverageRatioBefore).toBe(0.8);

      await waitFor(
        () => fixture.store.listAllWithMeta().length > cardIds.length,
        'backfill captured a new frame'
      );
      const newCards = fixture.store.listAllWithMeta().filter((card) => !cardIds.includes(card.id));
      expect(newCards.length).toBeGreaterThan(0);
      // 新帧沿用原任务的 day / course / url，自然汇入同一个 VPM 包
      for (const card of newCards) {
        expect(card.day).toBe(DAY);
        expect(card.course).toBe(COURSE);
        expect(card.courseUrl).toBe(LESSON_URL);
      }

      // 第一段音频：只覆盖到 150s，尚未连续到 gapEnd + 2
      const firstChunk = await fixture.service.ingestAudioChunk(chunkPayload(taskId, 1, 118, 150));
      expect(firstChunk.ok).toBe(true);
      expect(fixture.tasks.getTask(taskId)?.status).toBe('preparing');
      expect(fixture.toasts).toHaveLength(0);

      // 第二段音频接续到 182s（gapEnd + 2）→ 音频入块路径触发自动封口
      const secondChunk = await fixture.service.ingestAudioChunk(
        chunkPayload(taskId, 2, 150, 182, true)
      );
      expect(secondChunk.ok).toBe(true);
      await waitForBackfillState(fixture, taskId, 'completed');
      const done = await waitForTask(
        fixture,
        taskId,
        (task) => task.status === 'ready_for_agent' && task.progress === 100,
        'backfill completion'
      );

      // 任务总数仍然为 1，原 taskId / packId 保持不变
      expect(fixture.tasks.listTasks()).toHaveLength(1);
      expect(done.id).toBe(taskId);
      expect(done.packId).toBe(before.packId);
      expect(done.frameCount).toBeGreaterThanOrEqual(3);
      expect(done.audioChunkCount).toBeGreaterThanOrEqual(4);
      expect(done.segmentCount).toBeGreaterThanOrEqual(4);
      expect(done.coverageNote).toContain('缺口 2:00–3:00 补录完成');
      expect(done.coverageNote).toContain('覆盖率 80% → 100%');

      const report = fixture.service.getTaskCoverage(taskId)!;
      expect(report.missingGaps).toEqual([]);
      expect(report.coverageRatio).toBe(1);
      expect(report.audioCoveredRanges).toEqual([[0, 300]]);
      expect(report.canBackfill).toBe(false);
      expect(report.activeBackfill?.state).toBe('completed');
      expect(report.activeBackfill?.coverageRatioBefore).toBe(0.8);
      expect(report.activeBackfill?.coverageRatioAfter).toBe(1);
      expect(report.backfillTarget).toEqual(started.target);

      // 同一学习日 + 课程的 VPM 包合并后缺口消失
      const packs = buildPacks(fixture.store.listAllWithMeta());
      expect(packs).toHaveLength(1);
      expect(packs[0]!.manifest.pack).toBe(packIdFor(DAY, COURSE, LESSON_URL));
      expect(packs[0]!.manifest.coverage.transcript.full).toBe(true);
      expect(packs[0]!.manifest.coverage.transcript.missing_ranges).toEqual([]);

      expect(fixture.toasts).toHaveLength(1);
      expect(fixture.toasts[0]).toEqual({
        tone: 'success',
        text: '缺口 2:00–3:00 已补录完成，覆盖率提升至 100%'
      });
    } finally {
      await closeFixture(fixture);
    }
  });

  it('播放跨越 gapEndSeconds + 2 时自动停止并发送完成提示（轮询路径）', async () => {
    const fixture = setupFixture('backfill-auto-stop');
    try {
      const { taskId } = seedCoveredCourse(fixture);
      const capture = controllableCapture(118);
      const started = await fixture.service.startGapBackfill({
        taskId,
        gapStartSeconds: 120,
        gapEndSeconds: 180,
        captureFrame: capture.captureFrame
      });
      expect(started.ok).toBe(true);

      await waitFor(
        () => fixture.store.listAllWithMeta().length > 2,
        'first backfill frame captured'
      );

      // 音频只覆盖到 181.5s（差 0.5s 到 autoStop=182），不会提前用音频触发封口
      const chunk = await fixture.service.ingestAudioChunk(chunkPayload(taskId, 1, 118, 181.5));
      expect(chunk.ok).toBe(true);
      expect(fixture.tasks.getTask(taskId)?.status).toBe('preparing');
      expect(fixture.toasts).toHaveLength(0);

      // 轮询位置连续推进，但还没到 182
      for (const anchor of [130, 142, 154, 166, 178]) {
        await advanceAnchor(capture, anchor);
      }
      expect(fixture.tasks.getTask(taskId)?.status).toBe('preparing');
      expect(fixture.service.getTaskCoverage(taskId)?.activeBackfill?.state).toBe('capturing');

      // 跨越 gapEnd + 2 → 自动停止并安全封口
      capture.setAnchor(182);
      await waitForBackfillState(fixture, taskId, 'completed');
      const done = await waitForTask(
        fixture,
        taskId,
        (task) =>
          task.status === 'ready_for_agent' &&
          task.progressLabel === '缺口补录完成，等待 Agent 蒸馏',
        'auto-stop completion'
      );
      expect(done.id).toBe(taskId);
      expect(fixture.tasks.listTasks()).toHaveLength(1);
      expect(fixture.toasts).toHaveLength(1);
      expect(fixture.toasts[0]).toEqual({
        tone: 'success',
        text: formatBackfillCompleteToast(120, 180, 1)
      });
      expect(fixture.toasts[0]!.text).toBe('缺口 2:00–3:00 已补录完成，覆盖率提升至 100%');

      // 自动停止后不再轮询截屏
      const callsAtStop = capture.calls();
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(capture.calls()).toBe(callsAtStop);
      expect(fixture.logs.some((entry) => entry.type === 'video-distill-backfill-auto-stop')).toBe(
        true
      );
    } finally {
      await closeFixture(fixture);
    }
  });

  it('快进跳过缺口（118s → 200s）不会误触发自动封口，可手动停止收尾', async () => {
    const fixture = setupFixture('backfill-skip-gap');
    try {
      const { taskId } = seedCoveredCourse(fixture);
      const capture = controllableCapture(118);
      const started = await fixture.service.startGapBackfill({
        taskId,
        gapStartSeconds: 120,
        gapEndSeconds: 180,
        captureFrame: capture.captureFrame
      });
      expect(started.ok).toBe(true);
      await waitFor(
        () => fixture.store.listAllWithMeta().length > 2,
        'first backfill frame captured'
      );

      capture.setAnchor(200);
      await waitFor(
        () => fixture.service.getTaskCoverage(taskId)?.activeBackfill?.skipped === true,
        'gap skip detected'
      );
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(fixture.tasks.getTask(taskId)?.status).toBe('preparing');
      expect(fixture.service.getTaskCoverage(taskId)?.activeBackfill?.state).toBe('capturing');
      expect(fixture.toasts).toHaveLength(0);

      await fixture.service.stopWebDistill();
      await waitForTask(
        fixture,
        taskId,
        (task) => task.status === 'ready_for_agent',
        'manual stop after skip'
      );
      expect(fixture.service.getTaskCoverage(taskId)?.activeBackfill?.state).toBe('cancelled');
      expect(fixture.toasts).toHaveLength(0);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('提前手动停止照常无损排空，不丢已补录分片且任务不计为失败', async () => {
    const fixture = setupFixture('backfill-early-stop');
    try {
      const { taskId } = seedCoveredCourse(fixture);
      const capture = controllableCapture(125);
      const started = await fixture.service.startGapBackfill({
        taskId,
        gapStartSeconds: 120,
        gapEndSeconds: 180,
        captureFrame: capture.captureFrame
      });
      expect(started.ok).toBe(true);
      await waitFor(
        () => fixture.store.listAllWithMeta().length > 2,
        'first backfill frame captured'
      );

      // 在到达 182s 之前先写入一段补录音频；R2 下落盘立即 ACK，转写稍慢以验证 stop 的无损排空
      fixture.state.transcribeDelayMs = 40;
      const chunk = await fixture.service.ingestAudioChunk(chunkPayload(taskId, 1, 120, 140));
      expect(chunk.ok).toBe(true);
      expect(chunk.persisted).toBe(true);

      const stopped = await fixture.service.stopWebDistill();
      expect(stopped.stoppedTaskId).toBe(taskId);
      await fixture.service.waitForSessionAudioDrain(taskId);
      const task = await waitForTask(
        fixture,
        taskId,
        (live) => live.status === 'ready_for_agent',
        'early stop finalized'
      );

      // 不丢已补录分片：新帧 + 新音频 + 转写都在，任务计数不缩水
      const cards = fixture.store.listAllWithMeta();
      expect(cards.length).toBe(3);
      const audioCard = cards.find(
        (card) => card.audioWindowStart === 120 && card.audioDurationSeconds === 20
      );
      expect(audioCard).toBeTruthy();
      expect(audioCard!.transcript.length).toBe(1);
      expect(task.frameCount).toBeGreaterThanOrEqual(3);
      expect(task.audioChunkCount).toBeGreaterThanOrEqual(3);
      expect(task.segmentCount).toBeGreaterThanOrEqual(3);
      expect(task.error).toBeNull();
      expect(task.coverageNote).toContain('补录提前停止');
      expect(task.coverageNote).toContain('覆盖率 80% → 87%');

      // 已补录部分立即体现在覆盖率上：缺口 [140, 180]
      const report = fixture.service.getTaskCoverage(taskId)!;
      expect(report.audioCoveredRanges).toEqual([
        [0, 140],
        [180, 300]
      ]);
      expect(report.coverageRatio).toBe(0.867);
      expect(report.missingGaps).toHaveLength(1);
      expect(report.missingGaps[0]).toMatchObject({
        startSeconds: 140,
        endSeconds: 180,
        durationSeconds: 40,
        leadInSeconds: 138
      });
      expect(report.activeBackfill?.state).toBe('cancelled');
      expect(fixture.tasks.listTasks()).toHaveLength(1);
      expect(fixture.toasts).toHaveLength(0);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('切课触发 finalizeIfLessonSwitched 时仍按 v0.7 无损排空，补录分片不丢', async () => {
    const fixture = setupFixture('backfill-lesson-switch');
    try {
      const { taskId } = seedCoveredCourse(fixture);
      const capture = controllableCapture(130);
      const started = await fixture.service.startGapBackfill({
        taskId,
        gapStartSeconds: 120,
        gapEndSeconds: 180,
        captureFrame: capture.captureFrame
      });
      expect(started.ok).toBe(true);
      await waitFor(
        () => fixture.store.listAllWithMeta().length > 2,
        'first backfill frame captured'
      );

      fixture.state.transcribeDelayMs = 60;
      const pending = fixture.service.ingestAudioChunk(chunkPayload(taskId, 1, 125, 145));
      const switched = await fixture.service.finalizeIfLessonSwitched(
        'https://example.test/course/w24-lesson-2'
      );
      expect(switched.stopped).toBe(true);
      expect(switched.taskId).toBe(taskId);
      const result = await pending;
      expect(result.ok).toBe(true);
      expect(result.persisted).toBe(true);

      const task = await waitForTask(
        fixture,
        taskId,
        (live) => live.status === 'ready_for_agent',
        'lesson switch finalized'
      );
      expect(task.error).toBeNull();
      const cards = fixture.store.listAllWithMeta();
      const audioCard = cards.find(
        (card) => card.audioWindowStart === 125 && card.audioDurationSeconds === 20
      );
      expect(audioCard).toBeTruthy();
      expect(audioCard!.transcript.length).toBe(1);
      expect(fixture.service.getTaskCoverage(taskId)?.activeBackfill?.state).toBe('cancelled');
      expect(fixture.tasks.listTasks()).toHaveLength(1);
      expect(fixture.toasts).toHaveLength(0);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('startGapBackfill 校验区间/任务/链接；不带 captureFrame 时只返回规范化计划且不改任务', async () => {
    const fixture = setupFixture('backfill-validation');
    try {
      const { taskId } = seedCoveredCourse(fixture);
      const invalidStart = await fixture.service.startGapBackfill({
        taskId,
        gapStartSeconds: -1,
        gapEndSeconds: 10
      });
      expect(invalidStart.ok).toBe(false);
      expect(invalidStart.state).toBe('failed');
      expect(invalidStart.error).toContain('≥ 0');

      const equalBounds = await fixture.service.startGapBackfill({
        taskId,
        gapStartSeconds: 120,
        gapEndSeconds: 120
      });
      expect(equalBounds.ok).toBe(false);
      expect(equalBounds.error).toContain('大于');

      const reversed = await fixture.service.startGapBackfill({
        taskId,
        gapStartSeconds: 180,
        gapEndSeconds: 120
      });
      expect(reversed.ok).toBe(false);

      const missingTask = await fixture.service.startGapBackfill({
        taskId: 'nope',
        gapStartSeconds: 120,
        gapEndSeconds: 180
      });
      expect(missingTask.ok).toBe(false);
      expect(missingTask.error).toContain('任务不存在');

      const alreadyCovered = await fixture.service.startGapBackfill({
        taskId,
        gapStartSeconds: 0,
        gapEndSeconds: 60
      });
      expect(alreadyCovered.ok).toBe(false);
      expect(alreadyCovered.error).toContain('已完整覆盖');

      // 规划调用（HTTP 路由走这条路径）：返回规范化计划/状态，不改任务也不启动会话
      const planned = await fixture.service.startGapBackfill({
        taskId,
        gapStartSeconds: 120,
        gapEndSeconds: 180
      });
      expect(planned.ok).toBe(true);
      expect(planned.state).toBe('planned');
      expect(planned.plan).toMatchObject({
        taskId,
        gapStartSeconds: 120,
        gapEndSeconds: 180,
        leadInSeconds: 118,
        autoStopAtSeconds: 182,
        reuseTaskId: true
      });
      expect(planned.status?.state).toBe('planned');
      expect(planned.report?.coverageRatio).toBe(0.8);
      expect(fixture.tasks.getTask(taskId)?.status).toBe('ready_for_agent');
      expect(fixture.tasks.listTasks()).toHaveLength(1);

      // 非 http(s) 任务不能自动补录
      const localUrl = 'file:///tmp/w24-local.mp4';
      const localTask = createWebTask(fixture, {
        kind: 'local_video',
        sourceUrl: localUrl,
        packId: packIdFor(DAY, COURSE, localUrl)
      });
      const local = await fixture.service.startGapBackfill({
        taskId: localTask.id,
        gapStartSeconds: 120,
        gapEndSeconds: 180
      });
      expect(local.ok).toBe(false);
      expect(local.error).toContain('http(s)');
    } finally {
      await closeFixture(fixture);
    }
  });
});

describe('v0.7.5 HTTP routes (coverage + backfill)', () => {
  it('GET /api/tasks/:id/coverage 返回 TaskCoverageReport，404 未知任务', async () => {
    const fixture = setupFixture('routes-coverage');
    fixture.routes.registerRoute(
      'video-distill',
      createVideoDistillRoutes(fixture.service, fixture.ctx)
    );
    const server = await startRouteServer(fixture.routes);
    try {
      const { taskId } = seedCoveredCourse(fixture);
      const res = await fetch(`${server.url}/api/tasks/${taskId}/coverage`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown> & {
        missingGaps: Array<{ startSeconds: number; endSeconds: number; leadInSeconds: number }>;
      };
      expect(body.ok).toBe(true);
      expect(body.taskId).toBe(taskId);
      expect(body.durationSeconds).toBe(300);
      expect(body.coverageRatio).toBe(0.8);
      expect(body.canBackfill).toBe(true);
      expect(body.audioCoveredRanges).toEqual([
        [0, 120],
        [180, 300]
      ]);
      expect(body.visualFrameTimes).toEqual([0, 180]);
      expect(body.missingGaps).toHaveLength(1);
      expect(body.missingGaps[0]).toMatchObject({
        startSeconds: 120,
        endSeconds: 180,
        leadInSeconds: 118
      });

      const missing = await fetch(`${server.url}/api/tasks/no-such-task/coverage`);
      expect(missing.status).toBe(404);
      const missingBody = (await missing.json()) as { ok: boolean; error: string };
      expect(missingBody.ok).toBe(false);
      expect(missingBody.error).toContain('任务不存在');
    } finally {
      await server.close();
      await closeFixture(fixture);
    }
  });

  it('POST /api/tasks/:id/backfill 校验 0 <= start < end 并返回规范化补录计划/状态', async () => {
    const fixture = setupFixture('routes-backfill');
    fixture.routes.registerRoute(
      'video-distill',
      createVideoDistillRoutes(fixture.service, fixture.ctx)
    );
    const server = await startRouteServer(fixture.routes);
    try {
      const { taskId } = seedCoveredCourse(fixture);
      const post = (id: string, body: unknown): Promise<Response> =>
        fetch(`${server.url}/api/tasks/${id}/backfill`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body)
        });

      const okRes = await post(taskId, { gapStartSeconds: 120, gapEndSeconds: 180 });
      expect(okRes.status).toBe(200);
      const okBody = (await okRes.json()) as {
        ok: boolean;
        state: string;
        plan: { leadInSeconds: number; autoStopAtSeconds: number; reuseTaskId: boolean };
        status: { state: string; target: { leadInSeconds: number } };
        report: { coverageRatio: number; missingGaps: unknown[] };
      };
      expect(okBody.ok).toBe(true);
      expect(okBody.state).toBe('planned');
      expect(okBody.plan).toMatchObject({
        taskId,
        gapStartSeconds: 120,
        gapEndSeconds: 180,
        leadInSeconds: 118,
        autoStopAtSeconds: 182,
        reuseTaskId: true
      });
      expect(okBody.status.state).toBe('planned');
      expect(okBody.status.target.leadInSeconds).toBe(118);
      expect(okBody.report.coverageRatio).toBe(0.8);
      expect(okBody.report.missingGaps).toHaveLength(1);
      // 纯计划不改任务状态，也不新建任务
      expect(fixture.tasks.getTask(taskId)?.status).toBe('ready_for_agent');
      expect(fixture.tasks.listTasks()).toHaveLength(1);

      const negativeStart = await post(taskId, { gapStartSeconds: -1, gapEndSeconds: 10 });
      expect(negativeStart.status).toBe(400);
      const equal = await post(taskId, { gapStartSeconds: 120, gapEndSeconds: 120 });
      expect(equal.status).toBe(400);
      const reversed = await post(taskId, { gapStartSeconds: 180, gapEndSeconds: 120 });
      expect(reversed.status).toBe(400);
      const missingEnd = await post(taskId, { gapStartSeconds: 120 });
      expect(missingEnd.status).toBe(400);
      const nonNumeric = await post(taskId, { gapStartSeconds: '120', gapEndSeconds: 180 });
      expect(nonNumeric.status).toBe(400);
      const badJson = await fetch(`${server.url}/api/tasks/${taskId}/backfill`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{not-json'
      });
      expect(badJson.status).toBe(400);

      const unknown = await post('no-such-task', { gapStartSeconds: 120, gapEndSeconds: 180 });
      expect(unknown.status).toBe(404);

      const localUrl = 'file:///tmp/w24-routes-local.mp4';
      const localTask = createWebTask(fixture, {
        kind: 'local_video',
        sourceUrl: localUrl,
        packId: packIdFor(DAY, COURSE, localUrl)
      });
      const nonHttp = await post(localTask.id, { gapStartSeconds: 120, gapEndSeconds: 180 });
      expect(nonHttp.status).toBe(422);
      const nonHttpBody = (await nonHttp.json()) as { ok: boolean; error: string };
      expect(nonHttpBody.ok).toBe(false);
      expect(nonHttpBody.error).toContain('http(s)');
    } finally {
      await server.close();
      await closeFixture(fixture);
    }
  });
});

describe('v0.7.5 shared backfill contracts', () => {
  it('normalizeGapRange 校验 0 <= start < end 并规范化 lead-in / auto-stop', () => {
    expect(normalizeGapRange({ taskId: ' t1 ', gapStartSeconds: 120, gapEndSeconds: 180 })).toEqual(
      {
        ok: true,
        taskId: 't1',
        gapStartSeconds: 120,
        gapEndSeconds: 180,
        leadInSeconds: 118,
        autoStopAtSeconds: 182
      }
    );
    expect(normalizeGapRange({ taskId: 't1', gapStartSeconds: 1.25, gapEndSeconds: 10.5 })).toEqual(
      {
        ok: true,
        taskId: 't1',
        gapStartSeconds: 1.25,
        gapEndSeconds: 10.5,
        leadInSeconds: 0,
        autoStopAtSeconds: 12.5
      }
    );
    expect(normalizeGapRange({ taskId: '', gapStartSeconds: 0, gapEndSeconds: 10 }).ok).toBe(false);
    expect(normalizeGapRange({ taskId: 't', gapStartSeconds: -0.1, gapEndSeconds: 10 }).ok).toBe(
      false
    );
    expect(normalizeGapRange({ taskId: 't', gapStartSeconds: 10, gapEndSeconds: 10 }).ok).toBe(
      false
    );
    expect(normalizeGapRange({ taskId: 't', gapStartSeconds: 12, gapEndSeconds: 10 }).ok).toBe(
      false
    );
    expect(
      normalizeGapRange({ taskId: 't', gapStartSeconds: Number.NaN, gapEndSeconds: 10 }).ok
    ).toBe(false);
    expect(
      normalizeGapRange({
        taskId: 't',
        gapStartSeconds: 0,
        gapEndSeconds: Number.POSITIVE_INFINITY
      }).ok
    ).toBe(false);
  });

  it('完成提示文案严格为「缺口 mm:ss–mm:ss 已补录完成，覆盖率提升至 XX%」', () => {
    expect(formatBackfillCompleteToast(120, 180, 1)).toBe(
      '缺口 2:00–3:00 已补录完成，覆盖率提升至 100%'
    );
    expect(formatBackfillCompleteToast(65, 125, 0.834)).toBe(
      '缺口 1:05–2:05 已补录完成，覆盖率提升至 83%'
    );
    expect(formatBackfillCompleteToast(5, 25, null)).toBe(
      '缺口 0:05–0:25 已补录完成，覆盖率提升至 未知'
    );
  });

  it('buildTaskCoverageReport 按 packId 圈定卡片，区分真实视觉帧与音频伴随卡', () => {
    const cards: CardWithMeta[] = [
      makeMetaCard({
        id: 'a',
        anchorSeconds: 0,
        audioWindowStart: 0,
        audioDurationSeconds: 60,
        audioOnly: false,
        hasImage: true,
        courseUrl: LESSON_URL
      }),
      makeMetaCard({
        id: 'b',
        anchorSeconds: 60,
        audioWindowStart: 60,
        audioDurationSeconds: 30,
        audioOnly: true,
        hasImage: false,
        courseUrl: LESSON_URL
      }),
      makeMetaCard({
        id: 'other',
        anchorSeconds: 90,
        audioWindowStart: 90,
        audioDurationSeconds: 30,
        audioOnly: false,
        hasImage: true,
        courseUrl: 'https://example.test/course/w24-lesson-2'
      })
    ];
    const task = {
      id: 'task-1',
      packId: packIdFor(DAY, COURSE, LESSON_URL),
      kind: 'web_distill',
      status: 'ready_for_agent',
      title: 't',
      subject: '',
      course: COURSE,
      lesson: 'l',
      sourceUrl: LESSON_URL,
      localPath: null,
      day: DAY,
      progress: 100,
      progressLabel: '',
      frameCount: 1,
      segmentCount: 1,
      durationSeconds: 180,
      coverageNote: '',
      error: null,
      createdAt: '',
      updatedAt: ''
    } satisfies DistillTask;
    const report = buildTaskCoverageReport(task, cards);
    expect(report.audioCoveredRanges).toEqual([[0, 90]]);
    expect(report.visualFrameTimes).toEqual([0]);
    expect(report.missingGaps).toEqual([
      {
        id: 'gap-90000-180000',
        startSeconds: 90,
        endSeconds: 180,
        durationSeconds: 90,
        leadInSeconds: 88
      }
    ]);
    expect(report.coverageRatio).toBe(0.5);
    expect(report.canBackfill).toBe(true);
  });
});

function makeMetaCard(overrides: {
  id: string;
  anchorSeconds: number;
  audioWindowStart: number | null;
  audioDurationSeconds: number | null;
  audioOnly: boolean;
  hasImage: boolean;
  courseUrl: string;
}): CardWithMeta {
  return {
    id: overrides.id,
    day: DAY,
    created: '2026-12-25T10:00:00.000+08:00',
    source: 'webview',
    track: 'distill',
    course: COURSE,
    courseUrl: overrides.courseUrl,
    anchor: '0:00',
    anchorSeconds: overrides.anchorSeconds,
    image: `assets/${DAY}/${overrides.id}.png`,
    audio: `audio/${DAY}/${overrides.id}.wav`,
    captions: [],
    transcript: [{ time: 0, text: '片段' }],
    width: 32,
    height: 18,
    note: '',
    audioOnly: overrides.audioOnly,
    hasImage: overrides.hasImage,
    durationSeconds: 180,
    audioWindowStart: overrides.audioWindowStart,
    audioDurationSeconds: overrides.audioDurationSeconds,
    transcriptSource: 'whisper-cli'
  };
}
