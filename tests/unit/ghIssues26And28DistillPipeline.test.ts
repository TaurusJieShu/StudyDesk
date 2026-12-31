import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const noop = (): void => undefined;
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/studydesk-gh-26-28',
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
import { StudyStore } from '../../src/entities/store/studyStore';
import { buildPack } from '../../src/entities/vpm/pack';
import {
  buildCoverageNote,
  localVideoAsrMaxSeconds,
  runLocalVideoSplit,
  writeLocalVideoCoverageSidecar
} from '../../src/plugins/video-distill/localSplit';
import * as commandsMod from '../../src/plugins/video-distill/commands';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import {
  planAudioChunks,
  planFrameAlignedAudioChunks
} from '../../src/plugins/video-distill/timelineAudio';
import type { StartWebDistillInput } from '../../src/shared/tasks';

const DAY = '2026-12-31';
const URL = 'https://course.example.test/gh-26-28';
const COURSE = 'GH-26/28 合成测试课程';
const MEDIA_KEY = 'synthetic:gh-26-28';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-gh-26-28-'));
let slideVideoPath = '';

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

function makeWav(seconds: number, sampleRate = 16_000, freq = 440): Buffer {
  const samples = Math.max(1, Math.round(seconds * sampleRate));
  const dataBytes = samples * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples; i += 1) {
    const val = Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * 12_000);
    buffer.writeInt16LE(val, 44 + i * 2);
  }
  return buffer;
}

function wavDurationSecondsOf(buffer: Buffer): number {
  const sampleRate = buffer.readUInt32LE(24);
  const channels = buffer.readUInt16LE(22);
  const bitsPerSample = buffer.readUInt16LE(34);
  const bytesPerSecond = sampleRate * channels * (bitsPerSample / 8);
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    if (id === 'data') {
      const dataBytes = Math.min(size, Math.max(0, buffer.length - (offset + 8)));
      return bytesPerSecond > 0 ? dataBytes / bytesPerSecond : 0;
    }
    offset += 8 + size + (size % 2);
  }
  return 0;
}

function courseFrame(png: Buffer, anchorSeconds: number): CapturedCourseFrame {
  return {
    png,
    anchorSeconds,
    title: '合成课',
    courseUrl: URL,
    width: 80,
    height: 48,
    durationSeconds: 600,
    mediaKey: MEDIA_KEY,
    mediaTitle: '合成课',
    mediaAuthor: '讲师',
    mediaDurationSeconds: 600
  };
}

function createFixture(label: string, ffmpegBin?: string) {
  const dir = fs.mkdtempSync(path.join(tmpRoot, `${label}-`));
  const storeRoot = path.join(dir, 'store');
  const vaultRoot = path.join(dir, 'vault');
  fs.mkdirSync(storeRoot, { recursive: true });
  fs.mkdirSync(vaultRoot, { recursive: true });
  const store = new StudyStore(storeRoot);
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const events = new EventBus();
  const routes = new PluginRouteRegistry();
  const logs: Array<{ type: string; data?: Record<string, unknown> }> = [];
  const transcriber: TranscriberLike = {
    name: 'whisper-cli',
    detail: 'whisper-cli · test',
    transcribe: async () => ({
      ok: true,
      segments: [{ time: 0.5, text: '默认转写句' }],
      engine: 'whisper-cli',
      detail: 'whisper-cli · test'
    })
  };
  const service = new VideoDistillServiceImpl({
    getVaultRoot: () => vaultRoot,
    ...(ffmpegBin ? { ffmpegBin } : {})
  });
  const ctx: PluginKernelContext = {
    userDataDir: dir,
    vaultRoot,
    store,
    tasks,
    annotations,
    transcriber,
    events,
    routes,
    getDay: () => DAY,
    getReceiverUrl: () => 'http://127.0.0.1:0',
    log: (type, data) => {
      logs.push({ type, data });
    },
    safeRun: async (_plugin, _label, fn) => fn()
  };
  service.setContext(ctx);
  return {
    dir,
    store,
    tasks,
    ctx,
    logs,
    service,
    close: async () => {
      await service.dispose().catch(() => undefined);
      annotations.close();
      tasks.close();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

function startInput(overrides: Partial<StartWebDistillInput> = {}): StartWebDistillInput {
  return {
    mode: 'auto_capture',
    url: URL,
    title: '倍速测试课',
    subject: '数学',
    course: COURSE,
    lesson: '第 1 讲',
    contentProfile: 'slides',
    detectionMode: 'hybrid',
    sensitivity: 'medium',
    intervalSeconds: 10,
    captureAudio: true,
    asrMode: 'offline',
    asrProvider: 'local-whisper',
    ...overrides
  };
}

beforeAll(() => {
  // 75s synthetic 3-slide video (red 0-25s, blue 25-50s, green 50-75s) with sine audio.
  // Low-res 1fps so FFmpeg generates it in ~1s while producing clear 284 visual flips.
  slideVideoPath = path.join(tmpRoot, 'slides-75s.mp4');
  const filter = [
    "color=c=0xdd3333:s=320x180:r=1:d=25[v0]",
    "color=c=0x2255cc:s=320x180:r=1:d=25[v1]",
    "color=c=0x22aa44:s=320x180:r=1:d=25[v2]",
    '[v0][v1][v2]concat=n=3:v=1:a=0[vout]'
  ].join(';');
  const res = spawnSync(
    'ffmpeg',
    [
      '-y',
      '-v',
      'error',
      '-filter_complex',
      filter,
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=16000:duration=75',
      '-map',
      '[vout]',
      '-map',
      '0:a',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ar',
      '16000',
      '-ac',
      '1',
      '-shortest',
      slideVideoPath
    ],
    { encoding: 'utf8', timeout: 30_000 }
  );
  if (res.status !== 0) {
    throw new Error(`ffmpeg failed to build synthetic video: ${res.stderr}`);
  }
}, 40_000);

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('Issue #26 · planFrameAlignedAudioChunks pure planner', () => {
  it('aligns 700s + 34 slide flips into contiguous 20–60s chunks strictly bounded by openai-api max=60s', () => {
    // 34 flips spaced ~20.5s apart inside [0, 700)
    const frameTimes = Array.from({ length: 34 }, (_, idx) => Math.round(idx * 20.5 * 10) / 10);
    const maxSeconds = localVideoAsrMaxSeconds('openai-api');
    expect(maxSeconds).toBe(60);

    const plan = planFrameAlignedAudioChunks(700, frameTimes, {
      maxSeconds,
      targetMaxSeconds: 60,
      minSeconds: 20
    });

    expect(plan.length).toBeGreaterThanOrEqual(12);
    expect(plan[0]!.startSec).toBe(0);
    expect(plan[plan.length - 1]!.endSec).toBe(700);
    const frameSet = new Set(frameTimes);
    for (let i = 0; i < plan.length; i += 1) {
      const chunk = plan[i]!;
      expect(chunk.index).toBe(i);
      expect(chunk.durationSec).toBeCloseTo(chunk.endSec - chunk.startSec, 3);
      expect(chunk.durationSec).toBeGreaterThanOrEqual(20);
      expect(chunk.durationSec).toBeLessThanOrEqual(60);
      // Non-tail chunks stay strictly <= targetMaxSeconds (60s) and land on a keyframe boundary.
      if (i < plan.length - 1) {
        expect(chunk.durationSec).toBeLessThanOrEqual(60);
        expect(frameSet.has(chunk.endSec)).toBe(true);
      }
      if (i > 0) {
        expect(chunk.startSec).toBe(plan[i - 1]!.endSec);
      }
      expect(chunk.ownerFrameIndex).toBeGreaterThanOrEqual(0);
      expect(chunk.ownerFrameIndex).toBeLessThan(frameTimes.length);
      expect(frameTimes[chunk.ownerFrameIndex]!).toBeLessThanOrEqual(chunk.startSec + 0.001);
    }
    const totalCovered = plan.reduce((sum, chunk) => sum + chunk.durationSec, 0);
    expect(totalCovered).toBeCloseTo(700, 3);
  });

  it('falls back to fixed planAudioChunks for empty or single-frame inputs', () => {
    const fixed = planAudioChunks(250, { maxSeconds: 120 }).map((chunk) => ({
      index: chunk.index,
      startSec: chunk.startSeconds,
      endSec: chunk.endSeconds,
      durationSec: Math.round((chunk.endSeconds - chunk.startSeconds) * 1000) / 1000,
      ownerFrameIndex: 0
    }));
    expect(planFrameAlignedAudioChunks(250, [], { maxSeconds: 120 })).toEqual(fixed);
    expect(planFrameAlignedAudioChunks(250, [0], { maxSeconds: 120 })).toEqual(fixed);
  });

  it('cuts long static slides at targetMaxSeconds and merges short tails only when <= maxSeconds', () => {
    // Long static slide [0, 150] -> cuts at 60, 120; remaining 30s at 120..150; all owned by frame 0.
    const longStatic = planFrameAlignedAudioChunks(150, [0, 15], {
      maxSeconds: 120,
      targetMaxSeconds: 60,
      minSeconds: 20
    });
    expect(longStatic.map((c) => [c.startSec, c.endSec, c.ownerFrameIndex])).toEqual([
      [0, 60, 0],
      [60, 120, 1],
      [120, 150, 1]
    ]);

    // Short tail: cut at 55s leaves a 10s tail [55, 65]. With maxSeconds=120 it merges into [0, 65].
    const mergedTail = planFrameAlignedAudioChunks(65, [0, 55], {
      maxSeconds: 120,
      targetMaxSeconds: 60,
      minSeconds: 20
    });
    expect(mergedTail).toEqual([
      { index: 0, startSec: 0, endSec: 65, durationSec: 65, ownerFrameIndex: 0 }
    ]);

    // Same short tail with maxSeconds=60 MUST NOT exceed maxSeconds.
    const cappedTail = planFrameAlignedAudioChunks(65, [0, 55], {
      maxSeconds: 60,
      targetMaxSeconds: 60,
      minSeconds: 20
    });
    expect(cappedTail.map((c) => [c.startSec, c.endSec])).toEqual([
      [0, 55],
      [55, 65]
    ]);
  });

  it('uses integer milliseconds so total=60.001 with maxSeconds=60 never overruns or drops 1ms (P2-3)', () => {
    const multi = planFrameAlignedAudioChunks(60.001, [0, 5], {
      maxSeconds: 60,
      targetMaxSeconds: 60,
      minSeconds: 20
    });
    expect(multi.length).toBeGreaterThanOrEqual(2);
    expect(multi[0]!.startSec).toBe(0);
    expect(multi[multi.length - 1]!.endSec).toBe(60.001);
    let cursor = 0;
    for (const chunk of multi) {
      expect(chunk.startSec).toBe(cursor);
      expect(chunk.durationSec).toBeLessThanOrEqual(60);
      expect(chunk.durationSec).toBeGreaterThanOrEqual(1);
      expect(chunk.durationSec).toBeCloseTo(chunk.endSec - chunk.startSec, 3);
      cursor = chunk.endSec;
    }
    expect(cursor).toBe(60.001);

    // Zero- and single-frame fallback rebalance tiny (<1s) tails so no 1ms sliver is emitted.
    for (const frames of [[], [0]] as const) {
      const plan = planFrameAlignedAudioChunks(60.001, frames, {
        maxSeconds: 60,
        targetMaxSeconds: 60,
        minSeconds: 20
      });
      expect(plan.map((c) => [c.startSec, c.endSec])).toEqual([
        [0, 30.001],
        [30.001, 60.001]
      ]);
      for (const chunk of plan) {
        expect(chunk.durationSec).toBeLessThanOrEqual(60);
        expect(chunk.durationSec).toBeGreaterThanOrEqual(1);
      }
    }
    const fixed = planAudioChunks(60.001, { maxSeconds: 60 });
    expect(fixed.map((c) => [c.startSeconds, c.endSeconds])).toEqual([
      [0, 30.001],
      [30.001, 60.001]
    ]);
  });
});

describe('Issue #26 · multi-card binding, offline ASR writeback, and coverage_note counts', () => {
  it('binds chunks and offline transcripts to owning slide cards and emits download_url smart-284 counts', async () => {
    const h = createFixture('issue26-multicard');
    try {
      const sourceUrl = 'https://example.test/lecture-75s';
      const task = h.tasks.createTask({
        kind: 'web_distill',
        source: 'download_url',
        status: 'preparing',
        title: '75s 幻灯片 URL 蒸馏',
        subject: '物理',
        course: COURSE,
        lesson: '第 1 讲',
        sourceUrl,
        localPath: slideVideoPath,
        day: DAY,
        asrMode: 'offline',
        asrProvider: 'openai-api'
      });

      const split = await runLocalVideoSplit({
        ctx: h.ctx,
        task,
        filePath: slideVideoPath,
        sourceUrl,
        day: DAY,
        title: task.title,
        subject: '物理',
        course: COURSE,
        lesson: '第 1 讲',
        contentProfile: 'slides',
        contentUseAdvanced: false,
        frameMode: 'hybrid',
        intervalSeconds: 10,
        runAsr: false,
        asrMode: 'offline',
        asrProvider: 'openai-api',
        captureAudio: true,
        origin: 'download_url'
      });

      expect(split).not.toBeNull();
      expect(split!.coverageNote).toMatch(/^URL 下载蒸馏：/);
      expect(split!.coverageNote).toContain('视觉去重跳过');
      expect(split!.coverageNote).toContain('画面跳变');

      const rows = h.tasks.listAudioChunks(task.id);
      expect(rows.length).toBeGreaterThanOrEqual(2);
      const ownerCardIds = new Set(rows.map((row) => row.cardId));
      expect(ownerCardIds.size).toBeGreaterThanOrEqual(2);

      // Every owning card carries its own audio window, course_absolute base, and coverage sidecar.
      for (const cardId of ownerCardIds) {
        const card = h.store.readCardWithMeta(cardId)!;
        expect(card.audio).toBeTruthy();
        expect(card.transcriptTimeBase).toBe('course_absolute');
        expect(card.audioWindowStart).not.toBeNull();
        expect(card.audioDurationSeconds ?? 0).toBeGreaterThan(0);
        const sidecarPath = `${h.store.resolveAsset(card.audio!)}.meta.json`;
        const sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8')) as {
          playbackRate: number;
          normalized: boolean;
          videoStartSeconds: number;
          videoEndSeconds: number;
          transcriptCoverageRanges: Array<[number, number]>;
        };
        expect(sidecar.playbackRate).toBe(1);
        expect(sidecar.normalized).toBe(true);
        expect(sidecar.videoStartSeconds).toBeCloseTo(card.audioWindowStart!, 2);
        expect(sidecar.videoEndSeconds).toBeCloseTo(
          card.audioWindowStart! + card.audioDurationSeconds!,
          2
        );
        expect(sidecar.transcriptCoverageRanges).toEqual([]);
      }

      // Simulate offline ASR returning distinct text per chunk.
      h.ctx.transcriber.transcribe = async (wavPath) => {
        const match = /asr-(?:chunk-)?(\d{3})\.wav$/.exec(wavPath);
        const idx = Number(match?.[1] ?? 0);
        return {
          ok: true,
          segments: [{ time: 1, text: `第${idx}块专属转录` }],
          engine: 'openai-api',
          detail: 'openai-api · stub'
        };
      };

      const offline = await h.service.runOfflineAsr(task.id);
      expect(offline.ok, offline.error).toBe(true);

      // Each owning card holds ONLY its own chunk transcripts (no piling onto first card).
      for (const cardId of ownerCardIds) {
        const cardRows = rows.filter((row) => row.cardId === cardId);
        const expectedTexts = cardRows.map((row) => `第${row.chunkIndex}块专属转录`);
        const card = h.store.readCardWithMeta(cardId)!;
        expect(card.transcript.map((seg) => seg.text)).toEqual(expectedTexts);
        expect(card.transcriptStatus).toBe('ok');
        const sidecarPath = `${h.store.resolveAsset(card.audio!)}.meta.json`;
        const sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8')) as {
          transcriptCoverageRanges: Array<[number, number]>;
          failedTranscriptChunks: number;
          pendingTranscriptChunks: number;
        };
        expect(sidecar.failedTranscriptChunks).toBe(0);
        expect(sidecar.pendingTranscriptChunks).toBe(0);
        expect(sidecar.transcriptCoverageRanges.length).toBeGreaterThanOrEqual(1);
        expect(sidecar.transcriptCoverageRanges[0]![0]).toBeCloseTo(card.audioWindowStart!, 2);
      }

      // Ensure non-owner cards remain clean (no audio, no transcript).
      const allCards = h.store.listCardsByTaskId(task.id);
      for (const card of allCards) {
        if (!ownerCardIds.has(card.id)) {
          expect(card.audio).toBeNull();
          expect(card.transcript).toEqual([]);
        }
      }
    } finally {
      await h.close();
    }
  }, 60_000);

  it('keeps local prefix and omits smart gating counts on timeout_seek and legacy_fallback', () => {
    const baseProbe = {
      durationSeconds: 120,
      width: 1280,
      height: 720,
      hasAudio: false,
      audioDurationSeconds: null
    };
    const timeoutNote = buildCoverageNote({
      filePath: pathToFileURL(slideVideoPath).pathname,
      frameMode: 'hybrid',
      intervalSeconds: 10,
      effectiveInterval: 10,
      frameCount: 4,
      probe: baseProbe,
      wavBuffer: null,
      audioSeconds: null,
      captureAudio: false,
      asrMode: 'offline',
      runAsr: false,
      segmentCount: 0,
      transcriptSource: null,
      chunkCount: 0,
      failedChunks: 0,
      transcriptErrors: [],
      estimatedTimestamps: false,
      pipelineKind: 'timeout_seek',
      sceneJumpCount: 0,
      dedupSkipCount: 0
    });
    expect(timeoutNote).toMatch(/^本地视频拆分：/);
    expect(timeoutNote).toContain('粗采超时');
    expect(timeoutNote).not.toContain('视觉去重跳过');
    expect(timeoutNote).not.toContain('画面跳变');

    const fallbackNote = buildCoverageNote({
      filePath: slideVideoPath,
      frameMode: 'scene',
      intervalSeconds: 10,
      effectiveInterval: 10,
      frameCount: 4,
      probe: baseProbe,
      wavBuffer: null,
      audioSeconds: null,
      captureAudio: false,
      asrMode: 'offline',
      runAsr: false,
      segmentCount: 0,
      transcriptSource: null,
      chunkCount: 0,
      failedChunks: 0,
      transcriptErrors: [],
      estimatedTimestamps: false,
      pipelineKind: 'legacy_fallback',
      sourceKind: 'download_url'
    });
    expect(fallbackNote).toMatch(/^URL 下载蒸馏：/);
    expect(fallbackNote).toContain('降级回退旧 FFmpeg 抽帧');
    expect(fallbackNote).not.toContain('视觉去重跳过');
    expect(fallbackNote).not.toContain('画面跳变');
  });

  it('re-cuts failed child chunk from full-source WAV instead of passing 180s WAV to ASR, and fails closed when re-cut fails (P1-1)', async () => {
    const h = createFixture('issue26-recut-full-source');
    try {
      const task = h.tasks.createTask({
        kind: 'local_video',
        source: 'local_video',
        status: 'ready_for_agent',
        title: '180s 重切测试课',
        subject: '数学',
        course: COURSE,
        lesson: '第 1 讲',
        sourceUrl: 'file:///tmp/lecture-180s.mp4',
        day: DAY,
        durationSeconds: 180,
        asrMode: 'offline',
        asrProvider: 'local-whisper'
      });
      const cardId = '20261231-110000-lv-c0';
      const chunk0Rel = h.store.writeAudio(DAY, `${task.id}-asr-000`, makeWav(60, 8_000, 330), 'wav');
      const fullRel = h.store.writeAudio(DAY, `${task.id}-asr-full`, makeWav(180, 8_000, 440), 'wav');
      fs.writeFileSync(
        `${h.store.resolveAsset(fullRel)}.meta.json`,
        JSON.stringify({
          version: 1,
          taskId: task.id,
          cardId: '',
          playbackRate: 1,
          rawDurationSeconds: 180,
          videoStartSeconds: 0,
          videoEndSeconds: 180,
          normalized: true,
          fullSource: true
        }),
        'utf8'
      );
      h.store.saveCard({
        id: cardId,
        day: DAY,
        created: '2026-12-31T11:00:00.000Z',
        source: 'webview',
        track: 'distill',
        course: COURSE,
        courseUrl: 'file:///tmp/lecture-180s.mp4',
        anchorSeconds: 0,
        audio: chunk0Rel,
        audioWindowStart: 0,
        audioDurationSeconds: 120,
        durationSeconds: 180,
        captions: [],
        transcript: [{ time: 5, text: '第一块已转写' }],
        transcriptSource: 'local-whisper',
        transcriptTimeBase: 'course_absolute',
        transcriptStatus: 'failed',
        note: '',
        width: 80,
        height: 48,
        png: makePng(20, 40, 80),
        taskId: task.id
      });
      h.tasks.recordAudioChunk({
        taskId: task.id,
        cardId,
        chunkIndex: 0,
        audioRelPath: chunk0Rel,
        startSec: 0,
        endSec: 60,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'ok',
        segments: [{ time: 5, text: '第一块已转写' }],
        source: 'local-video-split'
      });
      const failedRow = h.tasks.recordAudioChunk({
        taskId: task.id,
        cardId,
        chunkIndex: 1,
        audioRelPath: fullRel,
        startSec: 60,
        endSec: 120,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'failed',
        segments: [],
        error: '切片失败',
        source: 'local-video-split'
      });

      const seenDurations: number[] = [];
      h.ctx.transcriber.transcribe = async (wavPath) => {
        seenDurations.push(wavDurationSecondsOf(fs.readFileSync(wavPath)));
        return {
          ok: true,
          segments: [{ time: 5, text: '第二块重切成功' }],
          engine: 'local-whisper',
          detail: 'local-whisper · stub'
        };
      };

      const okRes = await h.service.runOfflineAsr(task.id);
      expect(okRes.ok, okRes.error).toBe(true);
      expect(seenDurations).toHaveLength(1);
      expect(seenDurations[0]).toBeGreaterThan(59.5);
      expect(seenDurations[0]).toBeLessThan(60.5);
      const updatedCard = h.store.readCardWithMeta(cardId)!;
      expect(updatedCard.transcript.map((s) => [s.time, s.text])).toEqual([
        [5, '第一块已转写'],
        [65, '第二块重切成功']
      ]);
      const updatedRow = h.tasks.listAudioChunks(task.id).find((r) => r.id === failedRow.id)!;
      expect(updatedRow.status).toBe('ok');
      expect(updatedRow.audioRelPath).not.toBe(fullRel);

      // Fail-closed case: corrupt full-source payload with a 180s header cannot be re-cut
      // and MUST NOT be handed to ASR as a fallback.
      const badHeader = Buffer.alloc(44 + 320);
      badHeader.write('RIFF', 0);
      badHeader.writeUInt32LE(36 + 180 * 16_000 * 2, 4);
      badHeader.write('WAVE', 8);
      badHeader.write('fmt ', 12);
      badHeader.writeUInt32LE(16, 16);
      badHeader.writeUInt16LE(1, 20);
      badHeader.writeUInt16LE(1, 22);
      badHeader.writeUInt32LE(16_000, 24);
      badHeader.writeUInt32LE(32_000, 28);
      badHeader.writeUInt16LE(2, 32);
      badHeader.writeUInt16LE(16, 34);
      badHeader.write('data', 36);
      badHeader.writeUInt32LE(180 * 16_000 * 2, 40);
      const badFullRel = h.store.writeAudio(DAY, `${task.id}-bad-asr-full`, badHeader, 'wav');
      const chunk2 = h.tasks.recordAudioChunk({
        taskId: task.id,
        cardId,
        chunkIndex: 2,
        audioRelPath: badFullRel,
        startSec: 120,
        endSec: 180,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'failed',
        segments: [],
        error: '切片失败',
        source: 'local-video-split'
      });
      let badTranscribed = false;
      h.ctx.transcriber.transcribe = async () => {
        badTranscribed = true;
        return {
          ok: true,
          segments: [{ time: 5, text: '不应被转写' }],
          engine: 'local-whisper',
          detail: 'stub'
        };
      };
      const failRes = await h.service.runOfflineAsr(task.id);
      expect(failRes.ok).toBe(false);
      expect(badTranscribed).toBe(false);
      const stillFailed = h.tasks.listAudioChunks(task.id).find((r) => r.id === chunk2.id)!;
      expect(stillFailed.status).toBe('failed');
    } finally {
      await h.close();
    }
  }, 40_000);

  it('rejects <=10ms tail chunks on full-source paths and rejects truncated 70s source cuts for [60,120] (Astra R2 P1-1)', async () => {
    const h = createFixture('issue26-r2-p1-1');
    const truncatedVideo = path.join(tmpRoot, 'truncated-70s.mp4');
    const completeVideo = path.join(tmpRoot, 'complete-125s.mp4');
    const genTrunc = spawnSync(
      'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=0x444444:s=160x90:r=1:d=70',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=16000:duration=70',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-ar',
        '16000',
        '-ac',
        '1',
        '-shortest',
        truncatedVideo
      ],
      { encoding: 'utf8', timeout: 30_000 }
    );
    if (genTrunc.status !== 0) throw new Error(`ffmpeg 70s fixture failed: ${genTrunc.stderr}`);
    const genFull = spawnSync(
      'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=0x555555:s=160x90:r=1:d=125',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=520:sample_rate=16000:duration=125',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-ar',
        '16000',
        '-ac',
        '1',
        '-shortest',
        completeVideo
      ],
      { encoding: 'utf8', timeout: 30_000 }
    );
    if (genFull.status !== 0) throw new Error(`ffmpeg 125s fixture failed: ${genFull.stderr}`);
    try {
      // Case 1: [60, 60.001] tail chunk pointing at a 60.001s full-source WAV
      // (both named *-asr-full.wav and plain card WAV) must fail closed.
      const task1 = h.tasks.createTask({
        kind: 'local_video',
        source: 'local_video',
        status: 'ready_for_agent',
        title: '1ms 尾块拒绝测试',
        subject: '数学',
        course: COURSE,
        lesson: '第 1 讲',
        sourceUrl: 'file:///tmp/sliver-60001.mp4',
        day: DAY,
        durationSeconds: 60.001,
        asrMode: 'offline',
        asrProvider: 'local-whisper'
      });
      const card1 = '20261231-111000-lv-sliver';
      const full60Rel = h.store.writeAudio(
        DAY,
        `${task1.id}-asr-full`,
        makeWav(60.001, 8_000, 440),
        'wav'
      );
      const card60Rel = h.store.writeAudio(DAY, card1, makeWav(60.001, 8_000, 440), 'wav');
      fs.writeFileSync(
        `${h.store.resolveAsset(full60Rel)}.meta.json`,
        JSON.stringify({
          version: 1,
          taskId: task1.id,
          cardId: '',
          playbackRate: 1,
          rawDurationSeconds: 60.001,
          videoStartSeconds: 0,
          videoEndSeconds: 60.001,
          normalized: true,
          fullSource: true
        }),
        'utf8'
      );
      h.store.saveCard({
        id: card1,
        day: DAY,
        created: '2026-12-31T11:10:00.000Z',
        source: 'webview',
        track: 'distill',
        course: COURSE,
        courseUrl: 'file:///tmp/sliver-60001.mp4',
        anchorSeconds: 0,
        audio: card60Rel,
        audioWindowStart: 0,
        audioDurationSeconds: 60.001,
        durationSeconds: 60.001,
        captions: [],
        transcript: [],
        transcriptTimeBase: 'course_absolute',
        transcriptStatus: 'failed',
        note: '',
        width: 80,
        height: 48,
        png: makePng(20, 40, 80),
        taskId: task1.id
      });
      const sliverNamed = h.tasks.recordAudioChunk({
        taskId: task1.id,
        cardId: card1,
        chunkIndex: 1,
        audioRelPath: full60Rel,
        startSec: 60,
        endSec: 60.001,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'failed',
        segments: [],
        error: '切片失败',
        source: 'local-video-split'
      });
      const sliverCard = h.tasks.recordAudioChunk({
        taskId: task1.id,
        cardId: card1,
        chunkIndex: 2,
        audioRelPath: card60Rel,
        startSec: 60,
        endSec: 60.001,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'failed',
        segments: [],
        error: '切片失败',
        source: 'local-video-split'
      });
      let sliverTranscribed = false;
      h.ctx.transcriber.transcribe = async () => {
        sliverTranscribed = true;
        return { ok: true, segments: [{ time: 0, text: '不应转写整片' }], engine: 'local-whisper', detail: 'stub' };
      };
      const sliverRes = await h.service.runOfflineAsr(task1.id);
      expect(sliverRes.ok).toBe(false);
      expect(sliverTranscribed).toBe(false);
      const task1Rows = h.tasks.listAudioChunks(task1.id);
      expect(task1Rows.find((r) => r.id === sliverNamed.id)?.status).toBe('failed');
      expect(task1Rows.find((r) => r.id === sliverCard.id)?.status).toBe('failed');

      // Case 2: 70s truncated full-source WAV AND 70s truncated video retrying [60, 120]
      // only yields a 10s fragment -> must be rejected and remain failed.
      const task2 = h.tasks.createTask({
        kind: 'local_video',
        source: 'local_video',
        status: 'ready_for_agent',
        title: '70s 截断全源拒绝测试',
        subject: '物理',
        course: COURSE,
        lesson: '第 2 讲',
        sourceUrl: pathToFileURL(truncatedVideo).href,
        localPath: truncatedVideo,
        day: DAY,
        durationSeconds: 120,
        asrMode: 'offline',
        asrProvider: 'local-whisper'
      });
      const card2 = '20261231-111100-lv-trunc';
      const trunc70Rel = h.store.writeAudio(
        DAY,
        `${task2.id}-asr-full`,
        makeWav(70, 8_000, 330),
        'wav'
      );
      fs.writeFileSync(
        `${h.store.resolveAsset(trunc70Rel)}.meta.json`,
        JSON.stringify({
          version: 1,
          taskId: task2.id,
          cardId: '',
          playbackRate: 1,
          rawDurationSeconds: 70,
          videoStartSeconds: 0,
          videoEndSeconds: 70,
          normalized: true,
          fullSource: true
        }),
        'utf8'
      );
      h.store.saveCard({
        id: card2,
        day: DAY,
        created: '2026-12-31T11:11:00.000Z',
        source: 'webview',
        track: 'distill',
        course: COURSE,
        courseUrl: pathToFileURL(truncatedVideo).href,
        anchorSeconds: 0,
        audio: trunc70Rel,
        audioWindowStart: 0,
        audioDurationSeconds: 120,
        durationSeconds: 120,
        captions: [],
        transcript: [],
        transcriptTimeBase: 'course_absolute',
        transcriptStatus: 'failed',
        note: '',
        width: 80,
        height: 48,
        png: makePng(20, 40, 80),
        taskId: task2.id
      });
      const truncRow = h.tasks.recordAudioChunk({
        taskId: task2.id,
        cardId: card2,
        chunkIndex: 1,
        audioRelPath: trunc70Rel,
        startSec: 60,
        endSec: 120,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'failed',
        segments: [],
        error: '切片失败',
        source: 'local-video-split'
      });
      let truncTranscribed = false;
      h.ctx.transcriber.transcribe = async () => {
        truncTranscribed = true;
        return { ok: true, segments: [{ time: 1, text: '不应转写 10s 残片' }], engine: 'local-whisper', detail: 'stub' };
      };
      const truncRes = await h.service.runOfflineAsr(task2.id);
      expect(truncRes.ok).toBe(false);
      expect(truncTranscribed).toBe(false);
      expect(h.tasks.listAudioChunks(task2.id).find((r) => r.id === truncRow.id)?.status).toBe(
        'failed'
      );

      // Case 3: When a complete 125s video candidate exists next to the 70s truncated WAV,
      // reject the 70s candidate and cut the full 60s slice from the next candidate.
      h.tasks.updateTask({ id: task2.id, localPath: completeVideo });
      const fallbackDurations: number[] = [];
      h.ctx.transcriber.transcribe = async (wavPath) => {
        fallbackDurations.push(wavDurationSecondsOf(fs.readFileSync(wavPath)));
        return {
          ok: true,
          segments: [{ time: 2, text: '候选视频补切成功' }],
          engine: 'local-whisper',
          detail: 'stub'
        };
      };
      const fallbackRes = await h.service.runOfflineAsr(task2.id);
      expect(fallbackRes.ok, fallbackRes.error).toBe(true);
      expect(fallbackDurations).toHaveLength(1);
      expect(fallbackDurations[0]).toBeGreaterThan(59.5);
      expect(fallbackDurations[0]).toBeLessThan(60.5);
      expect(h.tasks.listAudioChunks(task2.id).find((r) => r.id === truncRow.id)?.status).toBe(
        'ok'
      );
    } finally {
      fs.rmSync(truncatedVideo, { force: true });
      fs.rmSync(completeVideo, { force: true });
      await h.close();
    }
  }, 60_000);

  it('rejects [0.030, 0.040] IEEE-754 10ms boundary on 150ms explicit full-source WAV (Astra R3)', async () => {
    const h = createFixture('issue26-r3-10ms-head');
    try {
      expect(0.04 - 0.03).toBeGreaterThan(0.01);
      expect(Math.round((0.04 - 0.03) * 1000)).toBe(10);
      const task = h.tasks.createTask({
        kind: 'local_video',
        source: 'local_video',
        status: 'ready_for_agent',
        title: '10ms 浮点边界 [0.030, 0.040] 拒绝测试',
        subject: '数学',
        course: COURSE,
        lesson: '第 1 讲',
        sourceUrl: 'file:///tmp/boundary-150ms.mp4',
        day: DAY,
        durationSeconds: 0.15,
        asrMode: 'offline',
        asrProvider: 'local-whisper'
      });
      const cardId = '20261231-111200-lv-r3head';
      const fullRel = h.store.writeAudio(
        DAY,
        `${task.id}-asr-full`,
        makeWav(0.15, 8_000, 440),
        'wav'
      );
      fs.writeFileSync(
        `${h.store.resolveAsset(fullRel)}.meta.json`,
        JSON.stringify({
          version: 1,
          taskId: task.id,
          cardId: '',
          playbackRate: 1,
          rawDurationSeconds: 0.15,
          videoStartSeconds: 0,
          videoEndSeconds: 0.15,
          normalized: true,
          fullSource: true
        }),
        'utf8'
      );
      h.store.saveCard({
        id: cardId,
        day: DAY,
        created: '2026-12-31T11:12:00.000Z',
        source: 'webview',
        track: 'distill',
        course: COURSE,
        courseUrl: 'file:///tmp/boundary-150ms.mp4',
        anchorSeconds: 0,
        audio: fullRel,
        audioWindowStart: 0,
        audioDurationSeconds: 0.15,
        durationSeconds: 0.15,
        captions: [],
        transcript: [],
        transcriptTimeBase: 'course_absolute',
        transcriptStatus: 'failed',
        note: '',
        width: 80,
        height: 48,
        png: makePng(20, 40, 80),
        taskId: task.id
      });
      const chunk = h.tasks.recordAudioChunk({
        taskId: task.id,
        cardId,
        chunkIndex: 1,
        audioRelPath: fullRel,
        startSec: 0.03,
        endSec: 0.04,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'failed',
        segments: [],
        error: '切片失败',
        source: 'local-video-split'
      });
      let transcribed = false;
      h.ctx.transcriber.transcribe = async () => {
        transcribed = true;
        return {
          ok: true,
          segments: [{ time: 0, text: '不应回传 150ms 全源 WAV' }],
          engine: 'local-whisper',
          detail: 'stub'
        };
      };
      const res = await h.service.runOfflineAsr(task.id);
      expect(res.ok).toBe(false);
      expect(transcribed).toBe(false);
      const updated = h.tasks.listAudioChunks(task.id).find((r) => r.id === chunk.id)!;
      expect(updated.status).toBe('failed');
      expect(updated.error).toContain('音频分块区间无效或过短');
    } finally {
      await h.close();
    }
  });

  it('rejects [120, 120.010] IEEE-754 10ms boundary on explicit full-source WAV (Astra R3)', async () => {
    const h = createFixture('issue26-r3-10ms-tail');
    try {
      expect(120.01 - 120).toBeGreaterThan(0.01);
      expect(Math.round((120.01 - 120) * 1000)).toBe(10);
      const task = h.tasks.createTask({
        kind: 'local_video',
        source: 'local_video',
        status: 'ready_for_agent',
        title: '10ms 浮点边界 [120, 120.010] 拒绝测试',
        subject: '物理',
        course: COURSE,
        lesson: '第 2 讲',
        sourceUrl: 'file:///tmp/boundary-125s.mp4',
        day: DAY,
        durationSeconds: 125,
        asrMode: 'offline',
        asrProvider: 'local-whisper'
      });
      const cardId = '20261231-111300-lv-r3tail';
      const fullRel = h.store.writeAudio(
        DAY,
        `${task.id}-asr-full`,
        makeWav(125, 8_000, 440),
        'wav'
      );
      fs.writeFileSync(
        `${h.store.resolveAsset(fullRel)}.meta.json`,
        JSON.stringify({
          version: 1,
          taskId: task.id,
          cardId: '',
          playbackRate: 1,
          rawDurationSeconds: 125,
          videoStartSeconds: 0,
          videoEndSeconds: 125,
          normalized: true,
          fullSource: true
        }),
        'utf8'
      );
      h.store.saveCard({
        id: cardId,
        day: DAY,
        created: '2026-12-31T11:13:00.000Z',
        source: 'webview',
        track: 'distill',
        course: COURSE,
        courseUrl: 'file:///tmp/boundary-125s.mp4',
        anchorSeconds: 0,
        audio: fullRel,
        audioWindowStart: 0,
        audioDurationSeconds: 125,
        durationSeconds: 125,
        captions: [],
        transcript: [],
        transcriptTimeBase: 'course_absolute',
        transcriptStatus: 'failed',
        note: '',
        width: 80,
        height: 48,
        png: makePng(20, 40, 80),
        taskId: task.id
      });
      const chunk = h.tasks.recordAudioChunk({
        taskId: task.id,
        cardId,
        chunkIndex: 1,
        audioRelPath: fullRel,
        startSec: 120,
        endSec: 120.01,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'failed',
        segments: [],
        error: '切片失败',
        source: 'local-video-split'
      });
      let transcribed = false;
      h.ctx.transcriber.transcribe = async () => {
        transcribed = true;
        return {
          ok: true,
          segments: [{ time: 0, text: '不应回传全源 WAV' }],
          engine: 'local-whisper',
          detail: 'stub'
        };
      };
      const res = await h.service.runOfflineAsr(task.id);
      expect(res.ok).toBe(false);
      expect(transcribed).toBe(false);
      const updated = h.tasks.listAudioChunks(task.id).find((r) => r.id === chunk.id)!;
      expect(updated.status).toBe('failed');
      expect(updated.error).toContain('音频分块区间无效或过短');
    } finally {
      await h.close();
    }
  });

  it('saves full card-owned span WAV for multi-chunk cards while keeping per-chunk files for retry (P2-1)', async () => {
    const h = createFixture('issue26-multichunk-card-audio');
    const longVideo = path.join(tmpRoot, 'two-slides-180s.mp4');
    const gen = spawnSync(
      'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        '-filter_complex',
        'color=c=0xdd3333:s=160x90:r=1:d=120[v0];color=c=0x2255cc:s=160x90:r=1:d=60[v1];[v0][v1]concat=n=2:v=1:a=0[vout]',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=16000:duration=180',
        '-map',
        '[vout]',
        '-map',
        '0:a',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-ar',
        '16000',
        '-ac',
        '1',
        '-shortest',
        longVideo
      ],
      { encoding: 'utf8', timeout: 30_000 }
    );
    if (gen.status !== 0) throw new Error(`ffmpeg 180s fixture failed: ${gen.stderr}`);
    try {
      const task = h.tasks.createTask({
        kind: 'local_video',
        source: 'local_video',
        status: 'preparing',
        title: '180s 同卡多块音频课',
        subject: '数学',
        course: COURSE,
        lesson: '第 1 讲',
        sourceUrl: pathToFileURL(longVideo).href,
        localPath: longVideo,
        day: DAY,
        asrMode: 'offline',
        asrProvider: 'openai-api'
      });
      const split = await runLocalVideoSplit({
        ctx: h.ctx,
        task,
        filePath: longVideo,
        sourceUrl: task.sourceUrl,
        day: DAY,
        title: task.title,
        subject: '数学',
        course: COURSE,
        lesson: '第 1 讲',
        contentProfile: 'slides',
        contentUseAdvanced: false,
        frameMode: 'hybrid',
        intervalSeconds: 10,
        runAsr: false,
        asrMode: 'offline',
        asrProvider: 'openai-api',
        captureAudio: true,
        origin: 'local_video'
      });
      expect(split).not.toBeNull();
      const rows = h.tasks.listAudioChunks(task.id).sort((a, b) => a.chunkIndex - b.chunkIndex);
      expect(rows.length).toBeGreaterThanOrEqual(3);
      const firstCardId = rows[0]!.cardId;
      const firstCardRows = rows.filter((r) => r.cardId === firstCardId);
      expect(firstCardRows.length).toBe(2);
      const firstCard = h.store.readCardWithMeta(firstCardId)!;
      expect(firstCard.audio).toBeTruthy();
      expect(firstCard.audioDurationSeconds).toBeCloseTo(120, 0);
      const cardAudioDur = wavDurationSecondsOf(
        fs.readFileSync(h.store.resolveAsset(firstCard.audio!))
      );
      expect(cardAudioDur).toBeGreaterThan(119);
      expect(cardAudioDur).toBeLessThan(121);
      for (const chunk of firstCardRows) {
        const chunkDur = wavDurationSecondsOf(
          fs.readFileSync(h.store.resolveAsset(chunk.audioRelPath))
        );
        expect(chunkDur).toBeGreaterThan(59);
        expect(chunkDur).toBeLessThan(61);
        expect(chunk.audioRelPath).not.toBe(firstCard.audio);
      }
    } finally {
      fs.rmSync(longVideo, { force: true });
      await h.close();
    }
  }, 60_000);

  it('concats child chunks when card-span cut is short, and leaves card audio unset when concat also fails (Astra R2 P2-1)', async () => {
    const hConcat = createFixture('issue26-multichunk-concat-fallback');
    const hUnavail = createFixture('issue26-multichunk-audio-unavailable');
    const longVideo = path.join(tmpRoot, 'two-slides-r2-p2-1-180s.mp4');
    const gen = spawnSync(
      'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        '-filter_complex',
        'color=c=0xdd3333:s=160x90:r=1:d=120[v0];color=c=0x2255cc:s=160x90:r=1:d=60[v1];[v0][v1]concat=n=2:v=1:a=0[vout]',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=16000:duration=180',
        '-map',
        '[vout]',
        '-map',
        '0:a',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-ar',
        '16000',
        '-ac',
        '1',
        '-shortest',
        longVideo
      ],
      { encoding: 'utf8', timeout: 30_000 }
    );
    if (gen.status !== 0) throw new Error(`ffmpeg 180s fixture failed: ${gen.stderr}`);
    const realRunCommand = commandsMod.runCommand;
    try {
      // Sub-case A: card-span-*.wav produces a truncated 60s WAV instead of 120s ->
      // reject the short cut, concat both 60s child chunks into a verified 120s WAV.
      let shortCutTriggered = false;
      const concatSpy = vi
        .spyOn(commandsMod, 'runCommand')
        .mockImplementation(async (command, args, options) => {
          const outArg = args[args.length - 1] ?? '';
          if (command === 'ffmpeg' && /card-span-\d+\.wav$/.test(outArg)) {
            shortCutTriggered = true;
            fs.writeFileSync(outArg, makeWav(60, 16_000, 440));
            return { stdout: '', stderr: '' };
          }
          return realRunCommand(command, args, options);
        });
      try {
        const taskA = hConcat.tasks.createTask({
          kind: 'local_video',
          source: 'local_video',
          status: 'preparing',
          title: '180s 卡级截短走 concat 回退',
          subject: '数学',
          course: COURSE,
          lesson: '第 1 讲',
          sourceUrl: pathToFileURL(longVideo).href,
          localPath: longVideo,
          day: DAY,
          asrMode: 'offline',
          asrProvider: 'openai-api'
        });
        await runLocalVideoSplit({
          ctx: hConcat.ctx,
          task: taskA,
          filePath: longVideo,
          sourceUrl: taskA.sourceUrl,
          day: DAY,
          title: taskA.title,
          subject: '数学',
          course: COURSE,
          lesson: '第 1 讲',
          contentProfile: 'slides',
          contentUseAdvanced: false,
          frameMode: 'hybrid',
          intervalSeconds: 10,
          runAsr: false,
          asrMode: 'offline',
          asrProvider: 'openai-api',
          captureAudio: true,
          origin: 'local_video'
        });
        expect(shortCutTriggered).toBe(true);
        const rowsA = hConcat.tasks.listAudioChunks(taskA.id).sort((a, b) => a.chunkIndex - b.chunkIndex);
        const firstCardRowsA = rowsA.filter((r) => r.cardId === rowsA[0]!.cardId);
        expect(firstCardRowsA.length).toBe(2);
        const cardA = hConcat.store.readCardWithMeta(rowsA[0]!.cardId)!;
        expect(cardA.audio).toBeTruthy();
        expect(cardA.audioDurationSeconds).toBeCloseTo(120, 0);
        const durA = wavDurationSecondsOf(fs.readFileSync(hConcat.store.resolveAsset(cardA.audio!)));
        expect(durA).toBeGreaterThan(119);
        expect(durA).toBeLessThan(121);
        for (const chunk of firstCardRowsA) {
          expect(chunk.audioRelPath).not.toBe(cardA.audio);
        }
        expect(
          hConcat.logs.some((entry) => entry.type === 'video-distill-split-card-audio-concat')
        ).toBe(true);
      } finally {
        concatSpy.mockRestore();
      }

      // Sub-case B: both card-span-*.wav cut AND card-concat-*.wav fail ->
      // card.audio MUST be null (never first 60s chunk, never full 180s WAV, never
      // claiming 120s audio), while child chunks remain usable for offline ASR.
      let cutFailed = false;
      let concatFailed = false;
      const failBothSpy = vi
        .spyOn(commandsMod, 'runCommand')
        .mockImplementation(async (command, args, options) => {
          const outArg = args[args.length - 1] ?? '';
          if (command === 'ffmpeg' && /card-span-\d+\.wav$/.test(outArg)) {
            cutFailed = true;
            throw new commandsMod.CommandError('ffmpeg', 'failed', 'synthetic card-span failure');
          }
          if (command === 'ffmpeg' && /card-concat-\d+\.wav$/.test(outArg)) {
            concatFailed = true;
            throw new commandsMod.CommandError('ffmpeg', 'failed', 'synthetic concat failure');
          }
          return realRunCommand(command, args, options);
        });
      try {
        const taskB = hUnavail.tasks.createTask({
          kind: 'local_video',
          source: 'local_video',
          status: 'preparing',
          title: '180s 卡级合成与拼接均失败',
          subject: '数学',
          course: COURSE,
          lesson: '第 2 讲',
          sourceUrl: pathToFileURL(longVideo).href,
          localPath: longVideo,
          day: DAY,
          asrMode: 'offline',
          asrProvider: 'openai-api'
        });
        await runLocalVideoSplit({
          ctx: hUnavail.ctx,
          task: taskB,
          filePath: longVideo,
          sourceUrl: taskB.sourceUrl,
          day: DAY,
          title: taskB.title,
          subject: '数学',
          course: COURSE,
          lesson: '第 2 讲',
          contentProfile: 'slides',
          contentUseAdvanced: false,
          frameMode: 'hybrid',
          intervalSeconds: 10,
          runAsr: false,
          asrMode: 'offline',
          asrProvider: 'openai-api',
          captureAudio: true,
          origin: 'local_video'
        });
        expect(cutFailed).toBe(true);
        expect(concatFailed).toBe(true);
        const rowsB = hUnavail.tasks.listAudioChunks(taskB.id).sort((a, b) => a.chunkIndex - b.chunkIndex);
        const firstCardIdB = rowsB[0]!.cardId;
        const firstCardRowsB = rowsB.filter((r) => r.cardId === firstCardIdB);
        expect(firstCardRowsB.length).toBe(2);
        const cardB = hUnavail.store.readCardWithMeta(firstCardIdB)!;
        expect(cardB.audio).toBeNull();
        expect(cardB.audioWindowStart).toBeNull();
        expect(cardB.audioDurationSeconds).toBeNull();
        expect(
          hUnavail.logs.some(
            (entry) => entry.type === 'video-distill-split-card-audio-unavailable'
          )
        ).toBe(true);
        for (const chunk of firstCardRowsB) {
          const chunkDur = wavDurationSecondsOf(
            fs.readFileSync(hUnavail.store.resolveAsset(chunk.audioRelPath))
          );
          expect(chunkDur).toBeGreaterThan(59);
          expect(chunkDur).toBeLessThan(61);
        }

        // Offline ASR still transcribes preserved child chunks for the audio-less card.
        hUnavail.ctx.transcriber.transcribe = async (wavPath) => {
          const match = /asr-(?:chunk-)?(\d{3})\.wav$/.exec(wavPath);
          const idx = Number(match?.[1] ?? 0);
          return {
            ok: true,
            segments: [{ time: 3, text: `无卡音频子块${idx}转录` }],
            engine: 'openai-api',
            detail: 'openai-api · stub'
          };
        };
        const asrRes = await hUnavail.service.runOfflineAsr(taskB.id);
        expect(asrRes.ok, asrRes.error).toBe(true);
        const afterCardB = hUnavail.store.readCardWithMeta(firstCardIdB)!;
        expect(afterCardB.audio).toBeNull();
        expect(afterCardB.audioDurationSeconds).toBeNull();
        expect(afterCardB.transcript.map((s) => s.text)).toEqual([
          '无卡音频子块0转录',
          '无卡音频子块1转录'
        ]);
        expect(afterCardB.transcriptStatus).toBe('ok');
        const pack = buildPack(hUnavail.store.listAllWithMeta(), {
          resolveTaskAudioChunks: (id) => hUnavail.tasks.listAudioChunks(id)
        });
        expect(pack.manifest.coverage.transcript.missing_ranges).toEqual([]);
      } finally {
        failBothSpy.mockRestore();
      }
    } finally {
      fs.rmSync(longVideo, { force: true });
      await hConcat.close();
      await hUnavail.close();
    }
  }, 90_000);

  it('refreshes card coverage sidecar immediately after chunk commit before subsequent card cancels (P2-2)', async () => {
    const h = createFixture('issue26-sidecar-incremental');
    try {
      const task = h.tasks.createTask({
        kind: 'local_video',
        source: 'local_video',
        status: 'ready_for_agent',
        title: '断点续跑 sidecar 测试',
        subject: '物理',
        course: COURSE,
        lesson: '第 1 讲',
        sourceUrl: 'file:///tmp/resume-120s.mp4',
        day: DAY,
        durationSeconds: 120,
        asrMode: 'offline',
        asrProvider: 'local-whisper'
      });
      const card0 = '20261231-120000-lv-0';
      const card1 = '20261231-120001-lv-1';
      const rel0 = h.store.writeAudio(DAY, `${task.id}-asr-000`, makeWav(60, 8_000, 300), 'wav');
      const rel1 = h.store.writeAudio(DAY, `${task.id}-asr-001`, makeWav(60, 8_000, 500), 'wav');
      for (const [id, rel, start] of [
        [card0, rel0, 0],
        [card1, rel1, 60]
      ] as const) {
        h.store.saveCard({
          id,
          day: DAY,
          created: '2026-12-31T12:00:00.000Z',
          source: 'webview',
          track: 'distill',
          course: COURSE,
          courseUrl: 'file:///tmp/resume-120s.mp4',
          anchorSeconds: start,
          audio: rel,
          audioWindowStart: start,
          audioDurationSeconds: 60,
          durationSeconds: 120,
          captions: [],
          transcript: [],
          transcriptTimeBase: 'course_absolute',
          transcriptStatus: 'pending',
          note: '',
          width: 80,
          height: 48,
          png: makePng(10, 80, 30),
          taskId: task.id
        });
        writeLocalVideoCoverageSidecar(h.store.resolveAsset(rel), {
          taskId: task.id,
          cardId: id,
          durationSeconds: 60,
          videoStartSeconds: start,
          videoEndSeconds: start + 60,
          coverageRanges: [],
          chunkCount: 1,
          failedChunks: 0,
          pendingChunks: 1
        });
        h.tasks.recordAudioChunk({
          taskId: task.id,
          cardId: id,
          chunkIndex: start === 0 ? 0 : 1,
          audioRelPath: rel,
          startSec: start,
          endSec: start + 60,
          playbackRate: 1,
          asrProvider: 'local-whisper',
          status: 'pending',
          segments: [],
          source: 'local-video-split'
        });
      }

      let callCount = 0;
      h.ctx.transcriber.transcribe = async () => {
        callCount += 1;
        if (callCount === 1) {
          return {
            ok: true,
            segments: [{ time: 2, text: '首卡已提交' }],
            engine: 'local-whisper',
            detail: 'stub'
          };
        }
        // Cancel while processing chunk 2 so the final reconciliation loop never runs.
        h.tasks.updateTask({ id: task.id, status: 'cancelled' });
        return { ok: false, segments: [], engine: 'local-whisper', detail: 'cancelled', error: 'cancelled' };
      };

      await h.service.runOfflineAsr(task.id);
      const sidecar0 = JSON.parse(
        fs.readFileSync(`${h.store.resolveAsset(rel0)}.meta.json`, 'utf8')
      ) as {
        transcriptCoverageRanges: Array<[number, number]>;
        pendingTranscriptChunks: number;
      };
      expect(sidecar0.transcriptCoverageRanges).toEqual([[0, 60]]);
      expect(sidecar0.pendingTranscriptChunks).toBe(0);
    } finally {
      await h.close();
    }
  }, 30_000);
});

describe('Issue #28 · offline atempo sidecar writeback and playback-rate coverage_note', () => {
  it('writes asrNormalizedTo1x:true while keeping normalized:false, still runs atempo on retry, and reports recorded vs video seconds', async () => {
    const h = createFixture('issue28-atempo-retry');
    try {
      const started = await h.service.startWebDistill(
        startInput({ title: '3x 离线重试课', captureAudio: true, asrMode: 'offline' }),
        async () => courseFrame(makePng(10, 20, 30), 0)
      );
      expect(started.ok, started.error).toBe(true);
      const task = started.task!;
      const sessionId = (h.service.getAutoCaptureState() as unknown as { captureSessionId?: string })
        .captureSessionId!;

      // Chunk 1: 1s wall audio at 3× -> 3s video coverage [0, 3]
      await h.service.ingestAudioChunk({
        taskId: task.id,
        wav: makeWav(1, 16_000, 330),
        durationSeconds: 1,
        windowEndSeconds: 3,
        sampleRate: 16_000,
        videoStartSeconds: 0,
        videoEndSeconds: 3,
        playbackRate: 3,
        chunkSeq: 1,
        captureSessionId: sessionId
      });
      // Chunk 2: 2s wall audio at 1× -> 2s video coverage [3, 5]
      await h.service.ingestAudioChunk({
        taskId: task.id,
        wav: makeWav(2, 16_000, 520),
        durationSeconds: 2,
        windowEndSeconds: 5,
        sampleRate: 16_000,
        videoStartSeconds: 3,
        videoEndSeconds: 5,
        playbackRate: 1,
        chunkSeq: 2,
        final: true,
        captureSessionId: sessionId
      });
      await h.service.stopWebDistill();

      const stoppedTask = h.tasks.getTask(task.id)!;
      expect(stoppedTask.coverageNote).toContain('3.0s WAV');
      expect(stoppedTask.coverageNote).toContain('其中 1/2 段为 3× 倍速播放捕获');
      expect(stoppedTask.coverageNote).toContain('对应视频覆盖约 5s');

      const rows = h.tasks.listAudioChunks(task.id);
      const row3x = rows.find((row) => row.playbackRate === 3)!;
      expect(row3x).toBeTruthy();
      const wavAbs3x = h.store.resolveAsset(row3x.audioRelPath);
      const metaPath3x = `${wavAbs3x}.meta.json`;
      const beforeMeta = JSON.parse(fs.readFileSync(metaPath3x, 'utf8')) as {
        normalized: boolean;
        asrNormalizedTo1x?: boolean;
      };
      expect(beforeMeta.normalized).toBe(false);
      expect(beforeMeta.asrNormalizedTo1x).toBeUndefined();

      const seenDurationsFirst: number[] = [];
      h.ctx.transcriber.transcribe = async (wavPath) => {
        const dur = wavDurationSecondsOf(fs.readFileSync(wavPath));
        seenDurationsFirst.push(dur);
        return {
          ok: true,
          segments: [{ time: 1.5, text: '三倍速还原句' }],
          engine: 'whisper-cli',
          detail: 'whisper-cli · test'
        };
      };

      const firstRun = await h.service.runOfflineAsr(task.id);
      expect(firstRun.ok, firstRun.error).toBe(true);

      // Sidecar marks asrNormalizedTo1x:true while keeping normalized:false and original WAV untouched (1s).
      const afterMeta = JSON.parse(fs.readFileSync(metaPath3x, 'utf8')) as {
        normalized: boolean;
        asrNormalizedTo1x?: boolean;
      };
      expect(afterMeta.normalized).toBe(false);
      expect(afterMeta.asrNormalizedTo1x).toBe(true);
      expect(wavDurationSecondsOf(fs.readFileSync(wavAbs3x))).toBeCloseTo(1, 1);
      expect(
        seenDurationsFirst.some((dur) => dur > 2.7 && dur < 3.4),
        `seenDurationsFirst=${JSON.stringify(seenDurationsFirst)}`
      ).toBe(true);

      const firstCard3x = h.store.readCardWithMeta(row3x.cardId)!;
      expect(firstCard3x.transcript[0]?.time).toBeCloseTo(1.5, 2);

      // Cross-lane check: the real sidecar written by offline atempo round-trips
      // through StudyStore + buildPack() into VPM windows[] speedup metadata.
      const builtPack = buildPack(h.store.listAllWithMeta());
      const window3x = builtPack.manifest.coverage.transcript.windows.find(
        (win) => win.card_id === row3x.cardId
      );
      expect(window3x).toMatchObject({
        card_id: row3x.cardId,
        playback_rate: 3,
        normalized: false,
        asr_normalized_to_1x: true
      });
      expect(window3x?.audio_duration_s).toBeCloseTo(1, 1);
      expect(window3x?.video_span_s).toBeCloseTo(3, 1);

      // Final offline ASR coverageNote distinguishes recorded seconds (3s) vs video coverage (5s).
      const afterTask = h.tasks.getTask(task.id)!;
      expect(afterTask.coverageNote).toContain('已录制 3s');
      expect(afterTask.coverageNote).toContain('其中 1/2 段为 3× 倍速播放捕获');
      expect(afterTask.coverageNote).toContain('对应视频覆盖约 5s');

      // Mark the 3× chunk and card failed again and retry offline ASR: MUST NOT skip atempo!
      h.tasks.updateAudioChunk(row3x.id, { status: 'failed', error: 'simulated retry' });
      h.store.setTranscriptStatus(DAY, row3x.cardId, 'failed', 'simulated retry');
      const seenDurationsRetry: number[] = [];
      h.ctx.transcriber.transcribe = async (wavPath) => {
        seenDurationsRetry.push(wavDurationSecondsOf(fs.readFileSync(wavPath)));
        return {
          ok: true,
          segments: [{ time: 1.5, text: '二次重试还原句' }],
          engine: 'whisper-cli',
          detail: 'whisper-cli · test'
        };
      };

      const secondRun = await h.service.runOfflineAsr(task.id);
      expect(secondRun.ok, secondRun.error).toBe(true);
      expect(seenDurationsRetry).toHaveLength(1);
      expect(seenDurationsRetry[0]).toBeGreaterThan(2.7);
      expect(seenDurationsRetry[0]).toBeLessThan(3.4);
      const retryCard3x = h.store.readCardWithMeta(row3x.cardId)!;
      expect(retryCard3x.transcript[0]?.time).toBeCloseTo(1.5, 2);
      const metaAfterRetry = JSON.parse(fs.readFileSync(metaPath3x, 'utf8')) as {
        normalized: boolean;
        asrNormalizedTo1x?: boolean;
      };
      expect(metaAfterRetry.normalized).toBe(false);
      expect(metaAfterRetry.asrNormalizedTo1x).toBe(true);
    } finally {
      await h.close();
    }
  }, 40_000);

  it('still scales timestamps when ffmpeg fails on a retry after asrNormalizedTo1x:true and lists mixed rates', async () => {
    const h = createFixture('issue28-mixed-rates-fallback', '/definitely/missing/ffmpeg');
    try {
      const task = h.tasks.createTask({
        kind: 'web_distill',
        status: 'ready_for_agent',
        title: '混合倍速回退课',
        subject: '物理',
        course: COURSE,
        lesson: '第 2 讲',
        sourceUrl: URL,
        day: DAY,
        asrMode: 'offline',
        asrProvider: 'local-whisper'
      });

      const cardA = '20261231-100000-r2x';
      const cardB = '20261231-100001-r3x';
      const relA = h.store.writeAudio(DAY, cardA, makeWav(1, 16_000, 300), 'wav');
      const relB = h.store.writeAudio(DAY, cardB, makeWav(1, 16_000, 500), 'wav');
      for (const [cardId, rel, rate, vStart, vEnd] of [
        [cardA, relA, 2, 0, 2],
        [cardB, relB, 3, 2, 5]
      ] as const) {
        h.store.saveCard({
          id: cardId,
          day: DAY,
          created: '2026-12-31T10:00:00.000Z',
          source: 'webview',
          track: 'distill',
          course: COURSE,
          courseUrl: URL,
          anchorSeconds: vStart,
          audio: rel,
          captions: [],
          transcript: [],
          note: '',
          width: 80,
          height: 48,
          png: makePng(50, 60, 70),
          audioWindowStart: vStart,
          audioDurationSeconds: vEnd - vStart,
          taskId: task.id,
          transcriptStatus: 'failed'
        });
        fs.writeFileSync(
          `${h.store.resolveAsset(rel)}.meta.json`,
          JSON.stringify({
            version: 1,
            taskId: task.id,
            cardId,
            playbackRate: rate,
            rawDurationSeconds: 1,
            videoStartSeconds: vStart,
            videoEndSeconds: vEnd,
            normalized: false,
            asrNormalizedTo1x: true
          }),
          'utf8'
        );
        h.tasks.recordAudioChunk({
          taskId: task.id,
          cardId,
          chunkIndex: vStart === 0 ? 0 : 1,
          audioRelPath: rel,
          startSec: vStart,
          endSec: vEnd,
          playbackRate: rate,
          asrProvider: 'local-whisper',
          status: 'failed',
          segments: [],
          source: 'web-auto-capture'
        });
      }

      h.ctx.transcriber.transcribe = async () => ({
        ok: true,
        segments: [{ time: 0.5, text: '未还原按倍速映射' }],
        engine: 'whisper-cli',
        detail: 'whisper-cli · test'
      });

      const res = await h.service.runOfflineAsr(task.id);
      expect(res.ok, res.error).toBe(true);
      // Must NOT trust asrNormalizedTo1x:true when ffmpeg failed on this attempt!
      expect(h.store.readCardWithMeta(cardA)!.transcript[0]?.time).toBeCloseTo(1.0, 2);
      expect(h.store.readCardWithMeta(cardB)!.transcript[0]?.time).toBeCloseTo(1.5, 2);
      const after = h.tasks.getTask(task.id)!;
      expect(after.coverageNote).toContain('已录制 2s');
      expect(after.coverageNote).toContain('其中 2/2 段为 2×/3× 倍速播放捕获');
      expect(after.coverageNote).toContain('对应视频覆盖约 5s');
    } finally {
      await h.close();
    }
  }, 30_000);

  it('preserves full 3x sidecar video span [0,30] for extension-audio in VPM while keeping wall-clock audio_duration_s=10 (P1-2)', async () => {
    const h = createFixture('issue28-ext-audio-vpm-span', '/definitely/missing/ffmpeg');
    try {
      const task = h.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        status: 'ready_for_agent',
        title: '扩展 3x 跨层时间轴测试',
        subject: '英语',
        course: COURSE,
        lesson: '第 3 讲',
        sourceUrl: URL,
        day: DAY,
        durationSeconds: 30,
        asrMode: 'offline',
        asrProvider: 'local-whisper'
      });
      const cardId = '20261231-130000-ext-3x';
      const rel = h.store.writeAudio(DAY, cardId, makeWav(10, 8_000, 440), 'wav');
      fs.writeFileSync(
        `${h.store.resolveAsset(rel)}.meta.json`,
        JSON.stringify({
          version: 1,
          taskId: task.id,
          cardId,
          playbackRate: 3,
          rawDurationSeconds: 10,
          videoStartSeconds: 0,
          videoEndSeconds: 30,
          normalized: false
        }),
        'utf8'
      );
      h.store.saveCard({
        id: cardId,
        day: DAY,
        created: '2026-12-31T13:00:00.000Z',
        source: 'extension',
        track: 'distill',
        course: COURSE,
        courseUrl: URL,
        anchorSeconds: 0,
        audio: rel,
        audioWindowStart: 0,
        audioDurationSeconds: 10,
        durationSeconds: 30,
        captions: [],
        transcript: [],
        transcriptStatus: 'failed',
        note: '',
        width: 80,
        height: 48,
        png: makePng(30, 60, 90),
        taskId: task.id
      });
      h.tasks.recordAudioChunk({
        taskId: task.id,
        cardId,
        chunkIndex: 0,
        audioRelPath: rel,
        startSec: 0,
        endSec: 30,
        playbackRate: 3,
        asrProvider: 'local-whisper',
        status: 'failed',
        segments: [],
        source: 'extension-audio'
      });

      // With ffmpeg unavailable, 7.333s raw maps to ~22s on the 3x video timeline.
      h.ctx.transcriber.transcribe = async () => ({
        ok: true,
        segments: [{ time: 7.333, text: '二十二秒的关键句' }],
        engine: 'whisper-cli',
        detail: 'stub'
      });
      const res = await h.service.runOfflineAsr(task.id);
      expect(res.ok, res.error).toBe(true);
      const card = h.store.readCardWithMeta(cardId)!;
      expect(card.audioDurationSeconds).toBe(10);
      expect(card.transcript[0]?.time).toBeCloseTo(22, 1);

      const built = buildPack(h.store.listAllWithMeta());
      expect(built.segments).toHaveLength(1);
      expect(built.segments[0]!.start).toBeCloseTo(22, 1);
      expect(built.segments[0]!.end).toBe(30);
      expect(built.manifest.coverage.transcript.windows).toHaveLength(1);
      expect(built.manifest.coverage.transcript.windows[0]).toMatchObject({
        card_id: cardId,
        start: 0,
        end: 30,
        video_span_s: 30,
        audio_duration_s: 10
      });
      expect(built.manifest.coverage.transcript.missing_ranges).toEqual([]);
      expect(built.manifest.coverage.transcript.full).toBe(true);
    } finally {
      await h.close();
    }
  }, 30_000);

  it('uses actual atempo outcome when sidecar is missing instead of hardcoding by source (P1-3)', async () => {
    // Case 1: extension-audio, meta=null, playbackRate=3, atempo succeeds -> 1.5s stays 1.5s.
    const okFix = createFixture('issue28-nosidecar-ext-ok');
    // Case 2: web-auto-capture, meta=null, playbackRate=3, atempo fails -> 0.5s maps to 1.5s.
    const failFix = createFixture('issue28-nosidecar-web-fail', '/definitely/missing/ffmpeg');
    try {
      const setupCard = (
        h: ReturnType<typeof createFixture>,
        id: string,
        source: 'extension-audio' | 'web-auto-capture'
      ) => {
        const task = h.tasks.createTask({
          kind: 'web_distill',
          status: 'ready_for_agent',
          title: `无 sidecar ${source}`,
          subject: '数学',
          course: COURSE,
          lesson: '第 4 讲',
          sourceUrl: URL,
          day: DAY,
          asrMode: 'offline',
          asrProvider: 'local-whisper'
        });
        const rel = h.store.writeAudio(DAY, id, makeWav(1, 16_000, 440), 'wav');
        h.store.saveCard({
          id,
          day: DAY,
          created: '2026-12-31T13:10:00.000Z',
          source: source === 'extension-audio' ? 'extension' : 'webview',
          track: 'distill',
          course: COURSE,
          courseUrl: URL,
          anchorSeconds: 0,
          audio: rel,
          audioWindowStart: 0,
          audioDurationSeconds: 1,
          durationSeconds: 3,
          captions: [],
          transcript: [],
          transcriptStatus: 'failed',
          note: '',
          width: 80,
          height: 48,
          png: makePng(20, 70, 40),
          taskId: task.id
        });
        h.tasks.recordAudioChunk({
          taskId: task.id,
          cardId: id,
          chunkIndex: 0,
          audioRelPath: rel,
          startSec: 0,
          endSec: 3,
          playbackRate: 3,
          asrProvider: 'local-whisper',
          status: 'failed',
          segments: [],
          source
        });
        return task;
      };

      const extTask = setupCard(okFix, '20261231-131001-ext', 'extension-audio');
      okFix.ctx.transcriber.transcribe = async () => ({
        ok: true,
        segments: [{ time: 1.5, text: '还原后不二次乘' }],
        engine: 'whisper-cli',
        detail: 'stub'
      });
      const extRes = await okFix.service.runOfflineAsr(extTask.id);
      expect(extRes.ok, extRes.error).toBe(true);
      expect(okFix.store.readCardWithMeta('20261231-131001-ext')!.transcript[0]?.time).toBeCloseTo(
        1.5,
        2
      );

      const webTask = setupCard(failFix, '20261231-131002-web', 'web-auto-capture');
      failFix.ctx.transcriber.transcribe = async () => ({
        ok: true,
        segments: [{ time: 0.5, text: '未还原须乘倍速' }],
        engine: 'whisper-cli',
        detail: 'stub'
      });
      const webRes = await failFix.service.runOfflineAsr(webTask.id);
      expect(webRes.ok, webRes.error).toBe(true);
      expect(
        failFix.store.readCardWithMeta('20261231-131002-web')!.transcript[0]?.time
      ).toBeCloseTo(1.5, 2);
    } finally {
      await okFix.close();
      await failFix.close();
    }
  }, 40_000);

  it('clears stale asrNormalizedTo1x:true to false when retry falls back to raw speed and succeeds, while keeping it on ASR failure (P2-7)', async () => {
    const okFix = createFixture('issue28-clear-asr-norm-ok');
    const dir = okFix.dir;
    const storeRoot = path.join(dir, 'store');
    const vaultRoot = path.join(dir, 'vault');
    const failService = new VideoDistillServiceImpl({
      getVaultRoot: () => vaultRoot,
      ffmpegBin: '/definitely/missing/ffmpeg'
    });
    const failCtx: PluginKernelContext = { ...okFix.ctx };
    failService.setContext(failCtx);
    try {
      const task = okFix.tasks.createTask({
        kind: 'web_distill',
        status: 'ready_for_agent',
        title: '回退清除 asrNormalizedTo1x 测试',
        subject: '化学',
        course: COURSE,
        lesson: '第 5 讲',
        sourceUrl: URL,
        day: DAY,
        durationSeconds: 3,
        asrMode: 'offline',
        asrProvider: 'local-whisper'
      });
      const cardId = '20261231-132000-r3x';
      const rel = okFix.store.writeAudio(DAY, cardId, makeWav(1, 16_000, 440), 'wav');
      const metaPath = `${okFix.store.resolveAsset(rel)}.meta.json`;
      fs.writeFileSync(
        metaPath,
        JSON.stringify({
          version: 1,
          taskId: task.id,
          cardId,
          playbackRate: 3,
          rawDurationSeconds: 1,
          videoStartSeconds: 0,
          videoEndSeconds: 3,
          normalized: false
        }),
        'utf8'
      );
      okFix.store.saveCard({
        id: cardId,
        day: DAY,
        created: '2026-12-31T13:20:00.000Z',
        source: 'webview',
        track: 'distill',
        course: COURSE,
        courseUrl: URL,
        anchorSeconds: 0,
        audio: rel,
        audioWindowStart: 0,
        audioDurationSeconds: 1,
        durationSeconds: 3,
        captions: [],
        transcript: [],
        transcriptStatus: 'failed',
        note: '',
        width: 80,
        height: 48,
        png: makePng(90, 40, 20),
        taskId: task.id
      });
      const chunkRow = okFix.tasks.recordAudioChunk({
        taskId: task.id,
        cardId,
        chunkIndex: 0,
        audioRelPath: rel,
        startSec: 0,
        endSec: 3,
        playbackRate: 3,
        asrProvider: 'local-whisper',
        status: 'failed',
        segments: [],
        source: 'web-auto-capture'
      });

      // Step 1: initial run restores 1x successfully -> asrNormalizedTo1x: true.
      okFix.ctx.transcriber.transcribe = async () => ({
        ok: true,
        segments: [{ time: 1.5, text: '首次还原成功' }],
        engine: 'whisper-cli',
        detail: 'stub'
      });
      expect((await okFix.service.runOfflineAsr(task.id)).ok).toBe(true);
      expect(JSON.parse(fs.readFileSync(metaPath, 'utf8'))).toMatchObject({
        normalized: false,
        asrNormalizedTo1x: true
      });

      // Step 2: retry with failing ffmpeg AND failing ASR -> keeps previous true.
      okFix.tasks.updateAudioChunk(chunkRow.id, { status: 'failed', error: 'retry fail' });
      okFix.store.setTranscriptStatus(DAY, cardId, 'failed', 'retry fail');
      failCtx.transcriber.transcribe = async () => ({
        ok: false,
        segments: [],
        engine: 'whisper-cli',
        detail: 'stub',
        error: 'asr boom'
      });
      expect((await failService.runOfflineAsr(task.id)).ok).toBe(false);
      expect(JSON.parse(fs.readFileSync(metaPath, 'utf8'))).toMatchObject({
        normalized: false,
        asrNormalizedTo1x: true
      });

      // Step 3: retry with failing ffmpeg AND succeeding ASR -> updates to false!
      failCtx.transcriber.transcribe = async () => ({
        ok: true,
        segments: [{ time: 0.5, text: '二次回退原音成功' }],
        engine: 'whisper-cli',
        detail: 'stub'
      });
      expect((await failService.runOfflineAsr(task.id)).ok).toBe(true);
      expect(JSON.parse(fs.readFileSync(metaPath, 'utf8'))).toMatchObject({
        normalized: false,
        asrNormalizedTo1x: false
      });
      expect(okFix.store.readCardWithMeta(cardId)!.transcript[0]?.time).toBeCloseTo(1.5, 2);
      const built = buildPack(okFix.store.listAllWithMeta());
      expect(built.manifest.coverage.transcript.windows[0]).toMatchObject({
        normalized: false,
        asr_normalized_to_1x: false
      });
      expect(fs.existsSync(storeRoot)).toBe(true);
    } finally {
      await failService.dispose().catch(() => undefined);
      await okFix.close();
    }
  }, 40_000);
});
