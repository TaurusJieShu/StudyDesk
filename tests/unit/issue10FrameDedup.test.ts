import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AnnotationStore } from '../../src/core/annotationStore';
import type { PluginKernelContext, TranscriberLike } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import { VpmStore } from '../../src/entities/vpm/vpmStore';
import {
  MAX_SAMPLE_FRAMES,
  runLocalVideoSplit,
  type FrameMode
} from '../../src/plugins/video-distill/localSplit';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';

const DAY = '2026-12-27';
let tmpRoot = '';
let staticVideo = '';
let dynamicVideo = '';
let highChangePeriodicVideo = '';

function ffmpeg(args: string[]): void {
  const result = spawnSync(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args],
    {
      encoding: 'utf8',
      timeout: 30_000
    }
  );
  if (result.status !== 0) {
    throw new Error(`ffmpeg failed: ${result.stderr}`);
  }
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-r2-frames-'));
  staticVideo = path.join(tmpRoot, 'static-22m.mp4');
  dynamicVideo = path.join(tmpRoot, 'dynamic-22m.mp4');
  highChangePeriodicVideo = path.join(tmpRoot, 'periodic-22m.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'color=c=black:s=320x180:r=1:d=1320',
    '-c:v',
    'mpeg4',
    '-q:v',
    '8',
    '-pix_fmt',
    'yuv420p',
    staticVideo
  ]);
  // Distinct multi-color slides with co-prime durations (3,5,7,11,13,17,19,23s):
  // high visual change across sampling times, yet some sampled slides repeat.
  const colors: Array<[string, number]> = [
    ['red', 3],
    ['blue', 5],
    ['lime', 7],
    ['yellow', 11],
    ['magenta', 13],
    ['cyan', 17],
    ['white', 19],
    ['orange', 23]
  ];
  const colorInputs: string[] = [];
  const filterParts: string[] = [];
  colors.forEach(([color, dur], index) => {
    colorInputs.push('-f', 'lavfi', '-i', `color=c=${color}:s=320x180:r=1:d=${dur}`);
    filterParts.push(`[${index}:v]`);
  });
  const shortSlide = path.join(tmpRoot, 'short-slides.mp4');
  ffmpeg([
    ...colorInputs,
    '-filter_complex',
    `${filterParts.join('')}concat=n=${colors.length}:v=1:a=0[v]`,
    '-map',
    '[v]',
    '-c:v',
    'mpeg4',
    '-q:v',
    '6',
    '-pix_fmt',
    'yuv420p',
    shortSlide
  ]);
  ffmpeg(['-stream_loop', '-1', '-i', shortSlide, '-t', '1320', '-c', 'copy', dynamicVideo]);
  // Round-1 periodic box stimulus: scene changes often, pixel payloads repeat.
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'color=c=black:s=320x180:r=1:d=1320',
    '-vf',
    "drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='lt(mod(t,4),2)'",
    '-c:v',
    'mpeg4',
    '-q:v',
    '8',
    '-pix_fmt',
    'yuv420p',
    highChangePeriodicVideo
  ]);
}, 60_000);

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function createSplitCtx(name: string) {
  const root = path.join(tmpRoot, name);
  fs.mkdirSync(root, { recursive: true });
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const vpmStore = new VpmStore(store.dbPath);
  vpmStore.init();
  const transcriber: TranscriberLike = {
    name: 'stub',
    detail: 'stub',
    transcribe: async () => ({ ok: true, segments: [], engine: 'stub', detail: 'stub' })
  };
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot: path.join(root, 'vault'),
    store,
    tasks,
    annotations,
    transcriber,
    events: new EventBus(),
    routes: new PluginRouteRegistry(),
    getDay: () => DAY,
    getReceiverUrl: () => 'http://127.0.0.1:47821',
    log: () => undefined,
    safeRun: async (_p, _l, fn) => fn()
  } as unknown as PluginKernelContext;
  const service = new VideoDistillServiceImpl({ getDefaultAsrProvider: () => 'local-whisper' });
  service.setContext(ctx);
  return {
    root,
    store,
    tasks,
    vpmStore,
    ctx,
    close: async () => {
      await service.dispose().catch(() => undefined);
      vpmStore.close();
      tasks.close();
      annotations.close();
      store.close();
    }
  };
}

async function runSplit(
  filePath: string,
  frameMode: FrameMode,
  intervalSeconds: number,
  label: string
) {
  const h = createSplitCtx(label);
  try {
    const sourceUrl = pathToFileURL(filePath).href;
    const task = h.tasks.createTask({
      kind: 'local_video',
      status: 'preparing',
      title: label,
      subject: '测试',
      course: label,
      lesson: label,
      sourceUrl,
      localPath: filePath,
      day: DAY
    });
    const result = await runLocalVideoSplit({
      ctx: h.ctx,
      task,
      filePath,
      sourceUrl,
      day: DAY,
      title: label,
      subject: '测试',
      course: label,
      lesson: label,
      frameMode,
      intervalSeconds,
      runAsr: false,
      asrMode: 'offline',
      asrProvider: 'local-whisper',
      captureAudio: false
    });
    const cards = h.store
      .listDay(DAY)
      .slice()
      .sort((a, b) => a.anchorSeconds - b.anchorSeconds || a.id.localeCompare(b.id));
    const imageRels = new Set(cards.map((c) => c.image));
    const assetDir = path.join(h.store.root, 'assets', DAY);
    const diskPngs = fs.existsSync(assetDir)
      ? fs.readdirSync(assetDir).filter((name) => name.endsWith('.png')).length
      : 0;
    const shaToRels = new Map<string, Set<string>>();
    for (const rel of imageRels) {
      const p = path.join(h.store.root, rel);
      const sha = fs.existsSync(p)
        ? crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
        : 'missing';
      if (!shaToRels.has(sha)) shaToRels.set(sha, new Set());
      shaToRels.get(sha)!.add(rel);
    }
    const uniquePngBytes = shaToRels.size;
    for (const rels of shaToRels.values()) {
      // Every identical PNG byte payload must map to exactly ONE stored file.
      expect(rels.size).toBe(1);
    }
    expect(diskPngs).toBe(uniquePngBytes);
    expect(result?.frameCount).toBe(cards.length);
    return {
      result,
      cards,
      cardCount: cards.length,
      diskPngs,
      uniquePngBytes,
      store: h.store,
      vpmStore: h.vpmStore
    };
  } finally {
    await h.close();
  }
}

describe('Issue #10 round-2 image storage dedup with required time points preserved', () => {
  it('static 22-minute video: scene/hybrid dedup to first+tail; interval keeps required time points, all store 1 PNG file', async () => {
    const scene = await runSplit(staticVideo, 'scene', 12, 'static-scene');
    const hybrid = await runSplit(staticVideo, 'hybrid', 12, 'static-hybrid');
    const interval = await runSplit(staticVideo, 'interval', 12, 'static-interval');

    for (const entry of [scene, hybrid]) {
      expect(entry.cardCount).toBe(2);
      expect(entry.cards[0]!.anchorSeconds).toBeLessThan(1.5);
      expect(entry.cards[1]!.anchorSeconds).toBeGreaterThan(1315);
      expect(entry.diskPngs).toBe(1);
    }

    // Explicit interval mode keeps uniform ~12s time points while deduplicating image bytes on disk.
    expect(interval.cardCount).toBeGreaterThan(100);
    expect(interval.cards[0]!.anchorSeconds).toBeLessThan(1.5);
    expect(interval.cards[interval.cards.length - 1]!.anchorSeconds).toBeGreaterThan(1315);
    expect(interval.diskPngs).toBe(1);
    for (const card of interval.cards) {
      expect(fs.existsSync(path.join(path.dirname(interval.store.dbPath), card.image))).toBe(true);
    }
    // Interval keeps uniform ~12s spacing (first ~10 intervals).
    for (let i = 1; i < 10; i += 1) {
      expect(
        interval.cards[i]!.anchorSeconds - interval.cards[i - 1]!.anchorSeconds
      ).toBeGreaterThan(10);
      expect(interval.cards[i]!.anchorSeconds - interval.cards[i - 1]!.anchorSeconds).toBeLessThan(
        14
      );
    }
  }, 60_000);

  it('truly high-change 22-minute video (testsrc2): scene/hybrid/interval store abundant distinct images with no duplicate files', async () => {
    const scene = await runSplit(dynamicVideo, 'scene', 12, 'dynamic-scene');
    const hybrid = await runSplit(dynamicVideo, 'hybrid', 12, 'dynamic-hybrid');
    const interval = await runSplit(dynamicVideo, 'interval', 12, 'dynamic-interval');

    for (const entry of [scene, hybrid, interval]) {
      expect(entry.cardCount).toBeGreaterThan(40);
      expect(entry.cardCount).toBeLessThanOrEqual(MAX_SAMPLE_FRAMES);
      expect(entry.uniquePngBytes).toBeGreaterThan(3);
      expect(entry.uniquePngBytes).toBeLessThan(entry.cardCount);
      expect(entry.diskPngs).toBe(entry.uniquePngBytes);
      expect(entry.cards[0]!.anchorSeconds).toBeLessThan(1.5);
      expect(entry.cards[entry.cards.length - 1]!.anchorSeconds).toBeGreaterThan(1310);
    }
  }, 60_000);

  it('periodic high-change stimulus (round-1 fixture shape) keeps >40 time points while storing only unique image payloads', async () => {
    const scene = await runSplit(highChangePeriodicVideo, 'scene', 12, 'periodic-scene');
    const hybrid = await runSplit(highChangePeriodicVideo, 'hybrid', 12, 'periodic-hybrid');
    for (const entry of [scene, hybrid]) {
      expect(entry.cardCount).toBeGreaterThan(40);
      expect(entry.diskPngs).toBe(entry.uniquePngBytes);
      expect(entry.uniquePngBytes).toBeLessThan(entry.cardCount);
      expect(entry.uniquePngBytes).toBeLessThan(5);
      expect(entry.cards[0]!.anchorSeconds).toBeLessThan(1.5);
      expect(entry.cards[entry.cards.length - 1]!.anchorSeconds).toBeGreaterThan(1310);
    }
  }, 60_000);
});
