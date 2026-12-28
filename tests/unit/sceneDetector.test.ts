import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AnnotationStore } from '../../src/core/annotationStore';
import type { PluginKernelContext, TranscriberLike } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import { packIdFor } from '../../src/entities/vpm/pack';
import {
  VpmService,
  type ImageProcessor,
  type RenderedImage
} from '../../src/entities/vpm/vpmService';
import { VpmStore } from '../../src/entities/vpm/vpmStore';
import {
  BLOCK_MAD_THRESHOLD,
  compareVisualSignatures,
  evaluateFrameJump,
  extractVisualSignature,
  type FrameJumpContext
} from '../../src/plugins/video-distill/sceneDetector';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';

const DAY = '2026-12-24';
const SLIDE_WIDTH = 320;
const SLIDE_HEIGHT = 180;

let tmpRoot: string;

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-scene-detector-unit-'));
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

type Rgb = [number, number, number];

function fillRect(
  image: PNG,
  x: number,
  y: number,
  width: number,
  height: number,
  color: Rgb
): void {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(image.width, Math.ceil(x + width));
  const y1 = Math.min(image.height, Math.ceil(y + height));
  for (let py = y0; py < y1; py += 1) {
    for (let px = x0; px < x1; px += 1) {
      const offset = (py * image.width + px) * 4;
      image.data[offset] = color[0];
      image.data[offset + 1] = color[1];
      image.data[offset + 2] = color[2];
      image.data[offset + 3] = 255;
    }
  }
}

function blankSlide(background: Rgb): PNG {
  const image = new PNG({ width: SLIDE_WIDTH, height: SLIDE_HEIGHT });
  fillRect(image, 0, 0, SLIDE_WIDTH, SLIDE_HEIGHT, background);
  return image;
}

function baseSlideImage(): PNG {
  const image = blankSlide([246, 246, 242]);
  fillRect(image, 18, 14, 200, 18, [28, 34, 48]);
  fillRect(image, 18, 46, 284, 3, [130, 136, 148]);
  fillRect(image, 26, 62, 170, 9, [52, 58, 70]);
  fillRect(image, 26, 82, 214, 9, [52, 58, 70]);
  fillRect(image, 26, 102, 140, 9, [52, 58, 70]);
  return image;
}

function cloneImage(image: PNG): PNG {
  return PNG.sync.read(PNG.sync.write(image));
}

function encode(image: PNG): Buffer {
  return PNG.sync.write(image);
}

function baseSlide(): Buffer {
  return encode(baseSlideImage());
}

function noisySlide(): Buffer {
  const image = cloneImage(baseSlideImage());
  for (let index = 0; index < image.data.length; index += 4 * 7) {
    const delta = (index / 4) % 2 === 0 ? 2 : -2;
    image.data[index] = Math.max(0, Math.min(255, (image.data[index] ?? 0) + delta));
    image.data[index + 1] = Math.max(0, Math.min(255, (image.data[index + 1] ?? 0) + delta));
    image.data[index + 2] = Math.max(0, Math.min(255, (image.data[index + 2] ?? 0) + delta));
  }
  return encode(image);
}

/** Only the bottom-right lecturer PIP corner changes (x ≥ 80%, y ≥ 80%). */
function pipSlide(): Buffer {
  const image = cloneImage(baseSlideImage());
  fillRect(image, 256, 144, 64, 36, [30, 30, 34]);
  fillRect(image, 264, 150, 30, 22, [236, 72, 168]);
  fillRect(image, 298, 156, 16, 20, [70, 220, 190]);
  return encode(image);
}

/** Completely different full-page slide. */
function flippedSlide(): Buffer {
  const image = blankSlide([18, 24, 58]);
  fillRect(image, 20, 18, 280, 30, [244, 244, 244]);
  fillRect(image, 32, 66, 110, 92, [232, 178, 54]);
  fillRect(image, 164, 66, 130, 40, [82, 196, 236]);
  fillRect(image, 164, 118, 130, 40, [240, 92, 118]);
  return encode(image);
}

/** Baseline slide plus one new full-width bullet line (local change). */
function bulletSlide(): Buffer {
  const image = cloneImage(baseSlideImage());
  fillRect(image, 24, 128, 208, 12, [176, 32, 32]);
  return encode(image);
}

/** A much smaller local change that only reaches the heartbeat threshold. */
function slightSlide(): Buffer {
  const image = cloneImage(baseSlideImage());
  fillRect(image, 24, 128, 72, 14, [176, 32, 32]);
  return encode(image);
}

const PNG_BASE = baseSlide();
const PNG_NOISE = noisySlide();
const PNG_PIP = pipSlide();
const PNG_FLIP = flippedSlide();
const PNG_BULLET = bulletSlide();
const PNG_SLIGHT = slightSlide();

function signatureOf(png: Buffer) {
  const signature = extractVisualSignature(png);
  if (!signature) throw new Error('failed to extract visual signature');
  return signature;
}

function decide(
  prevPng: Buffer | null,
  nextPng: Buffer,
  overrides: Partial<FrameJumpContext> = {}
) {
  const prev = prevPng ? signatureOf(prevPng) : null;
  return evaluateFrameJump(prev, signatureOf(nextPng), {
    anchorSeconds: 10,
    paused: false,
    prevCheckedAnchor: 6,
    lastCaptureAnchor: 2,
    mode: 'scene',
    sensitivity: 'medium',
    ...overrides
  });
}

function makeWav(seconds: number, sampleRate = 16000): Buffer {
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

const fakeImages: ImageProcessor = {
  size() {
    return { width: 1480, height: 784 };
  },
  renderFrame(_buffer, targetWidth): RenderedImage {
    const width = targetWidth;
    const height = Math.round((width * 784) / 1480);
    return {
      buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0, width & 0xff, height & 0xff, 0xff, 0xd9]),
      mimeType: 'image/jpeg',
      width,
      height
    };
  },
  renderRegion(_buffer, region, maxWidth) {
    const sourceSize = { width: 1480, height: 784 };
    const x = Math.floor(region.x * sourceSize.width);
    const y = Math.floor(region.y * sourceSize.height);
    const cropWidth = Math.max(1, Math.ceil(region.width * sourceSize.width));
    const cropHeight = Math.max(1, Math.ceil(region.height * sourceSize.height));
    const outputWidth = Math.min(cropWidth, maxWidth);
    const outputHeight = Math.max(1, Math.round((cropHeight * outputWidth) / cropWidth));
    return {
      buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, outputWidth & 0xff, outputHeight & 0xff]),
      mimeType: 'image/png',
      width: outputWidth,
      height: outputHeight,
      pixelBox: { x, y, width: cropWidth, height: cropHeight },
      sourceSize,
      outputSize: { width: outputWidth, height: outputHeight }
    };
  }
};

function fakeTranscriber(onTranscribe?: (wavPath: string) => void): TranscriberLike {
  let count = 0;
  return {
    name: 'unit-fake-asr',
    detail: 'unit-fake-whisper',
    transcribe: async (wavPath) => {
      onTranscribe?.(wavPath);
      count += 1;
      return {
        ok: true,
        segments: [
          { time: 0, text: `第 ${count} 段开头` },
          { time: 4, text: `第 ${count} 段结尾` }
        ],
        engine: 'fake',
        detail: 'fake-whisper'
      };
    }
  };
}

interface ServiceFixture {
  root: string;
  vaultRoot: string;
  store: StudyStore;
  tasks: TaskStore;
  annotations: AnnotationStore;
  vpmStore: VpmStore;
  vpmService: VpmService;
  events: EventBus;
  service: VideoDistillServiceImpl;
  ctx: PluginKernelContext;
}

function setupService(
  name: string,
  options: {
    transcriber?: TranscriberLike;
    scenePollMs?: number;
    maxHeartbeatSeconds?: number;
    audioStopTimeoutMs?: number;
  } = {}
): ServiceFixture {
  const root = path.join(tmpRoot, name);
  const vaultRoot = path.join(root, 'vault');
  fs.mkdirSync(vaultRoot, { recursive: true });
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const vpmStore = new VpmStore(store.dbPath);
  vpmStore.init();
  const events = new EventBus();
  const routes = new PluginRouteRegistry();
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot,
    store,
    tasks,
    annotations,
    transcriber: options.transcriber ?? fakeTranscriber(),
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
    scenePollMs: options.scenePollMs ?? 20,
    maxHeartbeatSeconds: options.maxHeartbeatSeconds,
    audioStopTimeoutMs: options.audioStopTimeoutMs
  });
  service.setContext(ctx);
  const vpmService = new VpmService({
    store,
    vpmStore,
    imageProcessor: fakeImages,
    baseUrl: () => 'http://127.0.0.1:47821',
    exportRoot: path.join(root, 'exports')
  });
  return { root, vaultRoot, store, tasks, annotations, vpmStore, vpmService, events, service, ctx };
}

function closeFixture(fixture: ServiceFixture): void {
  fixture.service.dispose();
  fixture.vpmStore.close();
  fixture.tasks.close();
  fixture.annotations.close();
  fixture.store.close();
}

function vaultEntries(vaultRoot: string): string[] {
  if (!fs.existsSync(vaultRoot)) return [];
  return fs.readdirSync(vaultRoot).sort();
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function frameOf(png: Buffer, anchorSeconds: number, paused = false) {
  return {
    png,
    anchorSeconds,
    durationSeconds: 60,
    title: '场景检测测试',
    url: 'http://127.0.0.1:9/scene.html',
    paused,
    captureSource: 'video-canvas' as const,
    videoWidth: SLIDE_WIDTH,
    videoHeight: SLIDE_HEIGHT
  };
}

describe('sceneDetector visual signature', () => {
  it('extracts a 32×18 luma grid, 6×4 block stats and a 64-bit dHash', () => {
    const signature = signatureOf(PNG_BASE);
    expect(signature.width).toBe(SLIDE_WIDTH);
    expect(signature.height).toBe(SLIDE_HEIGHT);
    expect(signature.luma).toHaveLength(32 * 18);
    expect(signature.blockMeans).toHaveLength(24);
    expect(signature.blockVariances).toHaveLength(24);
    expect(typeof signature.dHash).toBe('bigint');
    expect(signature.dHash).toBeGreaterThanOrEqual(0n);
    expect(signature.dHash).toBeLessThan(1n << 64n);
    expect(Math.max(...signature.luma)).toBeGreaterThan(200);
    expect(signature.blockVariances.some((value) => value > 0)).toBe(true);
  });

  it('returns null for bytes that are not a PNG', () => {
    expect(extractVisualSignature(Buffer.from('not a png'))).toBeNull();
  });

  it('keeps the weighted comparison far below the medium threshold for identical + tiny-noise frames', () => {
    const metrics = compareVisualSignatures(signatureOf(PNG_BASE), signatureOf(PNG_NOISE));
    expect(metrics.weightedMad).toBeLessThan(1);
    expect(metrics.changedBlockRatio).toBe(0);
    expect(metrics.dHashDistance).toBeLessThan(4);
  });

  it('keeps pip-only changes out of the 22 main blocks', () => {
    const metrics = compareVisualSignatures(signatureOf(PNG_BASE), signatureOf(PNG_PIP));
    expect(metrics.changedBlocks).toBe(0);
    expect(metrics.changedBlockRatio).toBe(0);
    expect(metrics.weightedMad).toBeLessThan(4);
  });
});

describe('sceneDetector evaluateFrameJump', () => {
  it('captures the first frame unconditionally', () => {
    const decision = decide(null, PNG_BASE, { prevCheckedAnchor: null, lastCaptureAnchor: null });
    expect(decision).toMatchObject({ action: 'capture', reason: 'first_frame', metrics: null });
  });

  it('skips identical frames and tiny noise as duplicate_skip', () => {
    const identical = decide(PNG_BASE, PNG_BASE);
    expect(identical.action).toBe('skip');
    expect(identical.reason).toBe('duplicate_skip');
    expect(identical.metrics?.weightedMad).toBe(0);

    const noisy = decide(PNG_BASE, PNG_NOISE, { anchorSeconds: 12, prevCheckedAnchor: 10 });
    expect(noisy.action).toBe('skip');
    expect(noisy.reason).toBe('duplicate_skip');
  });

  it('never false-triggers when only the bottom-right lecturer PIP corner changes', () => {
    const medium = decide(PNG_BASE, PNG_PIP);
    expect(medium.action).toBe('skip');
    expect(medium.reason).toBe('duplicate_skip');
    expect(medium.metrics?.changedBlocks).toBe(0);

    const high = decide(PNG_BASE, PNG_PIP, { sensitivity: 'high' });
    expect(high.action).toBe('skip');
    expect(high.reason).toBe('duplicate_skip');
  });

  it('triggers scene_jump for a full slide switch', () => {
    const decision = decide(PNG_BASE, PNG_FLIP);
    expect(decision.action).toBe('capture');
    expect(decision.reason).toBe('scene_jump');
    expect(decision.metrics?.weightedMad ?? 0).toBeGreaterThan(50);
  });

  it('triggers scene_jump for a new local bullet at standard and high sensitivity', () => {
    const medium = decide(PNG_BASE, PNG_BULLET, { sensitivity: 'medium' });
    expect(medium.action).toBe('capture');
    expect(medium.reason).toBe('scene_jump');
    expect(medium.metrics?.changedBlockRatio ?? 0).toBeGreaterThanOrEqual(
      medium.thresholds.blockThreshold
    );

    const high = decide(PNG_BASE, PNG_BULLET, { sensitivity: 'high' });
    expect(high.action).toBe('capture');
    expect(high.reason).toBe('scene_jump');

    const low = decide(PNG_BASE, PNG_BULLET, { sensitivity: 'low' });
    expect(low.action).toBe('skip');
    expect(low.reason).toBe('duplicate_skip');
  });

  it('treats a ≥5s playback seek as seek_jump even during the cooldown window', () => {
    const decision = decide(PNG_BASE, PNG_BASE, {
      anchorSeconds: 30,
      prevCheckedAnchor: 10,
      lastCaptureAnchor: 29.5
    });
    expect(decision.action).toBe('capture');
    expect(decision.reason).toBe('seek_jump');
    expect(decision.metrics).not.toBeNull();
  });

  it('skips paused playback and stalled anchors as paused_skip', () => {
    const paused = decide(PNG_BASE, PNG_FLIP, {
      anchorSeconds: 12,
      prevCheckedAnchor: 12,
      lastCaptureAnchor: 0,
      paused: true
    });
    expect(paused.action).toBe('skip');
    expect(paused.reason).toBe('paused_skip');

    const stalled = decide(PNG_BASE, PNG_FLIP, {
      anchorSeconds: 5.1,
      prevCheckedAnchor: 5,
      lastCaptureAnchor: 0,
      paused: false
    });
    expect(stalled.action).toBe('skip');
    expect(stalled.reason).toBe('paused_skip');
  });

  it('skips scene changes inside the 2.5s cooldown as cooldown_skip', () => {
    const decision = decide(PNG_BASE, PNG_FLIP, {
      anchorSeconds: 2.5,
      prevCheckedAnchor: 1,
      lastCaptureAnchor: 0.5
    });
    expect(decision.action).toBe('skip');
    expect(decision.reason).toBe('cooldown_skip');
  });

  it('emits a heartbeat only in hybrid mode after maxHeartbeatSeconds of slight change', () => {
    const context: Partial<FrameJumpContext> = {
      anchorSeconds: 50,
      prevCheckedAnchor: 48,
      lastCaptureAnchor: 0,
      maxHeartbeatSeconds: 45
    };
    const scene = decide(PNG_BASE, PNG_SLIGHT, { ...context, mode: 'scene' });
    expect(scene.action).toBe('skip');
    expect(scene.reason).toBe('duplicate_skip');

    const hybrid = decide(PNG_BASE, PNG_SLIGHT, { ...context, mode: 'hybrid' });
    expect(hybrid.action).toBe('capture');
    expect(hybrid.reason).toBe('heartbeat');

    const tooEarly = decide(PNG_BASE, PNG_SLIGHT, {
      ...context,
      mode: 'hybrid',
      anchorSeconds: 20,
      prevCheckedAnchor: 18
    });
    expect(tooEarly.action).toBe('skip');
    expect(tooEarly.reason).toBe('duplicate_skip');
  });

  it('keeps per-frame evaluation fast (well under 3ms on the synthetic 320×180 signature)', () => {
    const prev = signatureOf(PNG_BASE);
    const next = signatureOf(PNG_FLIP);
    const startedAt = performance.now();
    const rounds = 200;
    for (let index = 0; index < rounds; index += 1) {
      compareVisualSignatures(prev, next);
    }
    const elapsed = performance.now() - startedAt;
    expect(elapsed / rounds).toBeLessThan(3);
  });

  it('uses a 14 luma block-MAD threshold', () => {
    expect(BLOCK_MAD_THRESHOLD).toBe(14);
  });
});

describe('video-distill scene-jump auto capture', () => {
  it('captures scene jumps, seek jumps and skips duplicates/paused/cooldown frames', async () => {
    const fixture = setupService('scene-flow');
    try {
      const frames = [
        frameOf(PNG_BASE, 0),
        frameOf(PNG_NOISE, 3),
        frameOf(PNG_PIP, 5),
        frameOf(PNG_FLIP, 8),
        frameOf(PNG_FLIP, 10, true),
        frameOf(PNG_FLIP, 20),
        frameOf(PNG_BULLET, 22),
        frameOf(PNG_BULLET, 23),
        frameOf(PNG_BULLET, 26)
      ];
      let cursor = 0;
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: 'http://127.0.0.1:9/scene.html',
          title: '场景跳变测试',
          course: '场景跳变课程',
          lesson: '第 1 讲',
          detectionMode: 'scene',
          sensitivity: 'medium',
          captureAudio: true
        },
        async () => {
          const frame = frames[Math.min(cursor, frames.length - 1)]!;
          cursor += 1;
          return frame;
        }
      );
      expect(started.ok).toBe(true);
      const taskId = started.task?.id;
      if (!taskId) throw new Error('startWebDistill did not return a task');

      await waitFor(
        () => {
          const state = fixture.service.getAutoCaptureState();
          return state.capturedFrames >= 4 && (state.skippedDuplicates ?? 0) >= 3;
        },
        8000,
        'scene capture curve'
      );
      const state = fixture.service.getAutoCaptureState();
      expect(state).toMatchObject({
        active: true,
        taskId,
        mode: 'scene',
        sensitivity: 'medium',
        captureAudio: true,
        capturedFrames: 4,
        skippedDuplicates: 3,
        lastCaptureSource: 'video-canvas'
      });

      const stopped = await fixture.service.stopWebDistill();
      expect(stopped).toEqual({ ok: true, stoppedTaskId: taskId });
      const task = fixture.tasks.getTask(taskId);
      expect(task).toMatchObject({
        kind: 'web_distill',
        status: 'ready_for_agent',
        frameCount: 4,
        segmentCount: 0
      });
      expect(task?.coverageNote).toContain('去重跳过 3 次');
      expect(task?.coverageNote).toContain('画面跳变 2 次');
      expect(task?.coverageNote).toContain('进度跳转 1 次');
      expect(task?.coverageNote).toContain('sensitivity=medium');
      expect(task?.coverageNote).not.toContain('不采集音频');
      expect(task?.coverageNote).not.toContain('仅画面');

      const cards = fixture.store.listDay(DAY);
      expect(cards.map((card) => card.anchorSeconds)).toEqual([0, 8, 20, 23]);
      expect(cards.map((card) => card.note)).toEqual([
        'Web 自动蒸馏 · 起始帧（纯净视频帧）',
        expect.stringMatching(/^Web 自动蒸馏 · 画面跳变（纯净视频帧，Δ=\d+%）$/),
        'Web 自动蒸馏 · 进度跳转（纯净视频帧）',
        expect.stringMatching(/^Web 自动蒸馏 · 画面跳变（纯净视频帧，Δ=\d+%）$/)
      ]);
      expect(cards[0]?.image).toBeTruthy();
      expect(vaultEntries(fixture.vaultRoot)).toEqual([]);
    } finally {
      closeFixture(fixture);
    }
  }, 20_000);

  it('emits a hybrid heartbeat card after maxHeartbeatSeconds of slight change', async () => {
    const fixture = setupService('hybrid-heartbeat', { maxHeartbeatSeconds: 10 });
    try {
      const frames = [
        frameOf(PNG_BASE, 0),
        frameOf(PNG_SLIGHT, 3),
        frameOf(PNG_SLIGHT, 6),
        frameOf(PNG_SLIGHT, 9),
        frameOf(PNG_SLIGHT, 12)
      ];
      let cursor = 0;
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: 'http://127.0.0.1:9/scene.html',
          title: '心跳保底测试',
          course: '心跳保底课程',
          detectionMode: 'hybrid',
          sensitivity: 'medium',
          captureAudio: false
        },
        async () => {
          const frame = frames[Math.min(cursor, frames.length - 1)]!;
          cursor += 1;
          return frame;
        }
      );
      expect(started.ok).toBe(true);
      const taskId = started.task?.id;
      if (!taskId) throw new Error('startWebDistill did not return a task');

      await waitFor(
        () => fixture.service.getAutoCaptureState().capturedFrames >= 2,
        5000,
        'hybrid heartbeat frame'
      );
      const state = fixture.service.getAutoCaptureState();
      expect(state.mode).toBe('hybrid');
      expect(state.captureAudio).toBe(false);
      const stopped = await fixture.service.stopWebDistill();
      expect(stopped.ok).toBe(true);
      const cards = fixture.store.listDay(DAY);
      expect(cards).toHaveLength(2);
      expect(cards[1]?.note).toContain('Web 自动蒸馏 · 心跳保底（纯净视频帧，Δ=');
      const task = fixture.tasks.getTask(taskId);
      expect(task?.coverageNote).toContain('心跳保底 1 次');
      expect(task?.coverageNote).toContain('未开启同步音频');
      expect(vaultEntries(fixture.vaultRoot)).toEqual([]);
    } finally {
      closeFixture(fixture);
    }
  }, 20_000);
});

describe('video-distill synchronized audio chunks', () => {
  it('keeps two 10s WAV chunks, accumulates segments and merges VPM covered_ranges to [[0, 20]]', async () => {
    const transcribedPaths: string[] = [];
    const fixture = setupService('audio-pack', {
      transcriber: fakeTranscriber((wavPath) => transcribedPaths.push(wavPath))
    });
    try {
      const url = 'http://127.0.0.1:9/audio.html';
      const course = '同步音频课程';
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: '同步音频测试',
          subject: '测试',
          course,
          lesson: '第 1 讲',
          detectionMode: 'scene',
          sensitivity: 'medium',
          captureAudio: true
        },
        async () => ({
          png: PNG_BASE,
          anchorSeconds: 0,
          durationSeconds: 20,
          title: '同步音频测试',
          url,
          paused: false,
          captureSource: 'video-canvas',
          videoWidth: SLIDE_WIDTH,
          videoHeight: SLIDE_HEIGHT
        })
      );
      expect(started.ok).toBe(true);
      const taskId = started.task?.id;
      if (!taskId) throw new Error('startWebDistill did not return a task');

      await waitFor(
        () => fixture.service.getAutoCaptureState().capturedFrames >= 1,
        5000,
        'first captured frame'
      );

      const wavOne = makeWav(10);
      const wavTwo = makeWav(10);
      const first = await fixture.service.ingestAudioChunk({
        taskId,
        wav: wavOne,
        durationSeconds: 10,
        windowEndSeconds: 10,
        sampleRate: 16000
      });
      expect(first.ok).toBe(true);
      expect(first.cardId).toBeTruthy();
      expect(first.segments).toBe(2);
      expect(first.audioSeconds).toBe(10);

      const second = await fixture.service.ingestAudioChunk({
        taskId,
        wav: wavTwo,
        durationSeconds: 10,
        windowEndSeconds: 20,
        sampleRate: 16000
      });
      expect(second.ok).toBe(true);
      expect(second.cardId).toBeTruthy();
      expect(second.cardId).not.toBe(first.cardId);
      expect(second.segments).toBe(2);
      expect(second.audioSeconds).toBe(20);

      const state = fixture.service.getAutoCaptureState();
      expect(state.audioSeconds).toBe(20);
      expect(state.audioChunks).toBe(2);
      expect(state.transcribedSegments).toBe(4);
      // A02: audio companion cards never inflate the visual frame counter.
      expect(state.capturedFrames).toBe(1);

      const cards = fixture.store.listDay(DAY);
      expect(cards).toHaveLength(2);
      expect(cards[0]?.audio).toBeTruthy();
      expect(cards[1]?.audio).toBeTruthy();
      expect(cards[0]?.audio).not.toBe(cards[1]?.audio);
      expect(cards[1]?.note).toBe('Web 自动蒸馏 · 连续音频段（无换页）');

      const firstWav = fs.readFileSync(fixture.store.resolveAsset(cards[0]?.audio ?? ''));
      const secondWav = fs.readFileSync(fixture.store.resolveAsset(cards[1]?.audio ?? ''));
      expect(firstWav.equals(wavOne)).toBe(true);
      expect(secondWav.equals(wavTwo)).toBe(true);
      expect(transcribedPaths).toHaveLength(2);
      expect(transcribedPaths[0]).not.toBe(transcribedPaths[1]);

      const firstMeta = fixture.store.readCardWithMeta(cards[0]?.id ?? '');
      const secondMeta = fixture.store.readCardWithMeta(cards[1]?.id ?? '');
      expect(firstMeta?.audioWindowStart).toBe(0);
      expect(firstMeta?.audioDurationSeconds).toBe(10);
      expect(firstMeta?.transcriptSource).toBe('fake-whisper');
      expect(secondMeta?.audioWindowStart).toBe(10);
      expect(secondMeta?.audioDurationSeconds).toBe(10);
      expect(firstMeta?.transcript).toHaveLength(2);
      expect(secondMeta?.transcript).toHaveLength(2);

      const task = fixture.tasks.getTask(taskId);
      expect(task?.segmentCount).toBe(4);
      expect(task?.frameCount).toBe(1);
      expect(task?.audioChunkCount).toBe(2);
      expect(task?.coverageNote).toContain('已录制 20.0s');
      expect(task?.coverageNote).toContain('2 段 WAV');
      expect(task?.coverageNote).toContain('本机 Whisper 转写 4 段');
      expect(task?.coverageNote).not.toContain('不采集音频');
      expect(task?.coverageNote).not.toContain('仅画面');

      const manifest = fixture.vpmService.getManifest(packIdFor(DAY, course, url));
      expect(manifest.coverage.transcript.covered_ranges).toEqual([[0, 20]]);
      expect(manifest.coverage.transcript.missing_ranges).toEqual([]);
      expect(manifest.coverage.transcript.full).toBe(true);

      const stopped = await fixture.service.stopWebDistill();
      expect(stopped).toEqual({ ok: true, stoppedTaskId: taskId });
      const finalTask = fixture.tasks.getTask(taskId);
      expect(finalTask).toMatchObject({
        status: 'ready_for_agent',
        frameCount: 1,
        segmentCount: 4
      });
      expect(vaultEntries(fixture.vaultRoot)).toEqual([]);
    } finally {
      closeFixture(fixture);
    }
  }, 20_000);

  it('rejects mismatched/short chunks and still preserves WAV when local ASR is unavailable', async () => {
    const unavailable: TranscriberLike = {
      name: 'unit-unavailable',
      detail: 'whisper-cli missing',
      transcribe: async () => ({ ok: false, error: 'whisper-cli not installed' })
    };
    const fixture = setupService('audio-asr-unavailable', { transcriber: unavailable });
    try {
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: 'http://127.0.0.1:9/asr-missing.html',
          title: '转写不可用测试',
          course: '转写不可用课程',
          detectionMode: 'scene',
          captureAudio: true
        },
        async () => ({
          png: PNG_BASE,
          anchorSeconds: 0,
          durationSeconds: 20,
          title: '转写不可用测试',
          url: 'http://127.0.0.1:9/asr-missing.html',
          paused: false,
          captureSource: 'video-canvas',
          videoWidth: SLIDE_WIDTH,
          videoHeight: SLIDE_HEIGHT
        })
      );
      const taskId = started.task?.id;
      if (!taskId) throw new Error('startWebDistill did not return a task');
      await waitFor(
        () => fixture.service.getAutoCaptureState().capturedFrames >= 1,
        5000,
        'first captured frame'
      );

      const wrongTask = await fixture.service.ingestAudioChunk({
        taskId: 'task_missing',
        wav: makeWav(2),
        durationSeconds: 2,
        windowEndSeconds: 2,
        sampleRate: 16000
      });
      expect(wrongTask.ok).toBe(false);

      const tooShort = await fixture.service.ingestAudioChunk({
        taskId,
        wav: new Uint8Array(64),
        durationSeconds: 2,
        windowEndSeconds: 2,
        sampleRate: 16000
      });
      expect(tooShort.ok).toBe(false);

      const tooBrief = await fixture.service.ingestAudioChunk({
        taskId,
        wav: makeWav(0.4),
        durationSeconds: 0.4,
        windowEndSeconds: 0.4,
        sampleRate: 16000
      });
      expect(tooBrief.ok).toBe(false);

      const wav = makeWav(10);
      const result = await fixture.service.ingestAudioChunk({
        taskId,
        wav,
        durationSeconds: 10,
        windowEndSeconds: 10,
        sampleRate: 16000
      });
      expect(result.ok).toBe(true);
      expect(result.segments).toBe(0);
      expect(result.audioSeconds).toBe(10);

      const card = fixture.store.listDay(DAY)[0];
      expect(card?.audio).toBeTruthy();
      const audioPath = fixture.store.resolveAsset(card?.audio ?? '');
      expect(fs.existsSync(audioPath)).toBe(true);
      expect(fs.readFileSync(audioPath).equals(wav)).toBe(true);
      const meta = fixture.store.readCardWithMeta(card?.id ?? '');
      expect(meta?.transcript).toEqual([]);
      expect(meta?.audioWindowStart).toBe(0);
      expect(meta?.audioDurationSeconds).toBe(10);
      expect(meta?.transcriptSource).toBeNull();

      const stopped = await fixture.service.stopWebDistill();
      expect(stopped.ok).toBe(true);
      const task = fixture.tasks.getTask(taskId);
      expect(task?.status).toBe('ready_for_agent');
      expect(task?.segmentCount).toBe(0);
      expect(task?.coverageNote).toContain('已录制 10.0s');
      expect(vaultEntries(fixture.vaultRoot)).toEqual([]);
    } finally {
      closeFixture(fixture);
    }
  }, 20_000);
});
