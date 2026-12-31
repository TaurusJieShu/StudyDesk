import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AnnotationStore } from '../../src/core/annotationStore';
import type { PluginKernelContext, TranscriberLike } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import { BoundedFramePool, defaultFrameScorer } from '../../src/plugins/video-distill/framePool';
import { DatabaseSync } from 'node:sqlite';
import {
  COARSE_MAX_CANDIDATES,
  buildCoverageNote,
  buildTimeoutSeekTimestamps,
  computeCoarseStepSeconds,
  computeCoarseTimeoutMs,
  dedupeAndSortExtractedFrames,
  extractFramesWithMeta,
  extractSmartFrames,
  formatFrameNote,
  frameModeLabel,
  probeVideo,
  runLocalVideoSplit,
  type FrameMode
} from '../../src/plugins/video-distill/localSplit';
import {
  buildRetryDownloadInput,
  localFormSubmissionOverrides,
  webFormDefaultsFor,
  webFormSubmissionOverrides
} from '../../src/renderer/src/modules/DistillQueueModule';
import {
  VideoDistillServiceImpl,
  resolveLocalVideoSplitParams
} from '../../src/plugins/video-distill/service';
import {
  buildLocalVideoSubmitInput,
  resolveEffectiveDistillParams,
  resolveEffectiveMaxFrames,
  type DistillContentPresetId
} from '../../src/shared/distillPolicy';
import type { SceneSensitivity } from '../../src/shared/tasks';

const DAY = '2026-12-31';

let tmpRoot = '';
let slidesPipVideo = '';
let tailFlipVideo = '';
let multiSceneVideo = '';
let audioOnlyFile = '';

function ffmpeg(args: string[]): void {
  const result = spawnSync(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args],
    { encoding: 'utf8', timeout: 30_000 }
  );
  if (result.error || result.status !== 0) {
    throw new Error(`ffmpeg failed: ${result.error?.message ?? result.stderr}`);
  }
}

function createHarness(name: string) {
  const root = path.join(tmpRoot, name);
  fs.mkdirSync(root, { recursive: true });
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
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
    safeRun: async (_plugin, _label, fn) => fn()
  } as unknown as PluginKernelContext;
  const service = new VideoDistillServiceImpl({
    getDefaultAsrProvider: () => 'local-whisper'
  });
  service.setContext(ctx);
  return {
    root,
    store,
    tasks,
    annotations,
    ctx,
    service,
    close: async () => {
      await service.dispose().catch(() => undefined);
      tasks.close();
      annotations.close();
      store.close();
    }
  };
}

function sampleMainSlideColor(pngPath: string): { r: number; g: number; b: number } {
  const img = PNG.sync.read(fs.readFileSync(pngPath));
  const x = Math.floor(img.width * 0.05);
  const y = Math.floor(img.height * 0.05);
  const offset = (y * img.width + x) * 4;
  return {
    r: img.data[offset] ?? 0,
    g: img.data[offset + 1] ?? 0,
    b: img.data[offset + 2] ?? 0
  };
}

function classifySlideColor(
  rgb: { r: number; g: number; b: number }
): 'red' | 'green' | 'blue' | 'yellow' | 'other' {
  if (rgb.r > 150 && rgb.g > 150 && rgb.b < 100) return 'yellow';
  if (rgb.r > 150 && rgb.g < 100 && rgb.b < 100) return 'red';
  if (rgb.g > 120 && rgb.r < 100 && rgb.b < 100) return 'green';
  if (rgb.b > 150 && rgb.r < 100 && rgb.g < 100) return 'blue';
  return 'other';
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-item323-'));
  // 30s, 3 distinct PPT slides (0-10s red, 10-20s green, 20-30s blue)
  // with a continuously swaying/flashing bottom-right lecturer PiP box
  // squarely inside the PIP mask corner (x >= 0.75*W, y >= 0.75*H).
  slidesPipVideo = path.join(tmpRoot, 'slides-pip-30s.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'color=c=0x1e40af:s=640x360:r=5:d=30',
    '-vf',
    [
      "drawbox=x=0:y=0:w=iw:h=ih:color=0xc82828:t=fill:enable='lt(t,10)'",
      "drawbox=x=0:y=0:w=iw:h=ih:color=0x28963c:t=fill:enable='between(t,10,20)'",
      "drawbox=x=0:y=0:w=iw:h=ih:color=0x2850c8:t=fill:enable='gte(t,20)'",
      // Distinct slide layout bars in main content area so dHash/edges also differ.
      "drawbox=x=48:y=56:w=360:h=24:color=white:t=fill:enable='lt(t,10)'",
      "drawbox=x=48:y=110:w=220:h=160:color=0xfde68a:t=fill:enable='between(t,10,20)'",
      "drawbox=x=260:y=90:w=300:h=36:color=white:t=fill:enable='gte(t,20)'",
      "drawbox=x=80:y=170:w=420:h=22:color=0xbae6fd:t=fill:enable='gte(t,20)'",
      // Constantly moving / alternating bottom-right PiP corner (x >= 480, y >= 270).
      "drawbox=x=486:y=276:w=148:h=78:color=black:t=fill:enable='lt(mod(t,1.2),0.6)'",
      "drawbox=x=486:y=276:w=148:h=78:color=white:t=fill:enable='gte(mod(t,1.2),0.6)'",
      "drawbox=x=500:y=286:w=40:h=40:color=yellow:t=fill:enable='lt(mod(t,0.8),0.4)'"
    ].join(','),
    '-c:v',
    'mpeg4',
    '-q:v',
    '5',
    '-pix_fmt',
    'yuv420p',
    slidesPipVideo
  ]);

  // 45s rapid multi-scene video with alternating high-contrast layouts every 2s
  // to test preset budgets, sensitivity overrides, and BoundedFramePool replacement.
  multiSceneVideo = path.join(tmpRoot, 'multi-scene-45s.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'color=c=black:s=640x360:r=5:d=45',
    '-vf',
    [
      "drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='lt(mod(t,4),2)'",
      "drawbox=x=40:y=40:w=560:h=240:color=0xef4444:t=12:enable='between(t,4,12)'",
      "drawbox=x=60:y=60:w=220:h=200:color=0x22c55e:t=fill:enable='between(t,12,24)'",
      "drawbox=x=320:y=80:w=240:h=180:color=0x3b82f6:t=fill:enable='between(t,24,36)'",
      "drawbox=x=80:y=100:w=480:h=40:color=0xf59e0b:t=fill:enable='gte(t,36)'",
      "drawbox=x=80:y=170:w=480:h=40:color=0xec4899:t=fill:enable='gte(t,36)'"
    ].join(','),
    '-c:v',
    'mpeg4',
    '-q:v',
    '5',
    '-pix_fmt',
    'yuv420p',
    multiSceneVideo
  ]);

  // 30s video whose 4th distinct slide flips at t=29.0s (strictly inside the last 1 second).
  tailFlipVideo = path.join(tmpRoot, 'tail-flip-30s.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'color=c=0x1e40af:s=640x360:r=5:d=30',
    '-vf',
    [
      "drawbox=x=0:y=0:w=iw:h=ih:color=0xc82828:t=fill:enable='lt(t,10)'",
      "drawbox=x=0:y=0:w=iw:h=ih:color=0x28963c:t=fill:enable='between(t,10,20)'",
      "drawbox=x=0:y=0:w=iw:h=ih:color=0x2850c8:t=fill:enable='between(t,20,29)'",
      "drawbox=x=0:y=0:w=iw:h=ih:color=0xe6c828:t=fill:enable='gte(t,29)'",
      "drawbox=x=40:y=40:w=300:h=30:color=white:t=fill:enable='lt(t,10)'",
      "drawbox=x=40:y=110:w=240:h=150:color=0xfde68a:t=fill:enable='between(t,10,20)'",
      "drawbox=x=240:y=90:w=320:h=36:color=white:t=fill:enable='between(t,20,29)'",
      "drawbox=x=60:y=160:w=480:h=120:color=black:t=fill:enable='gte(t,29)'"
    ].join(','),
    '-c:v',
    'mpeg4',
    '-q:v',
    '5',
    '-pix_fmt',
    'yuv420p',
    tailFlipVideo
  ]);

  audioOnlyFile = path.join(tmpRoot, 'audio-only.wav');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=16000:duration=4',
    '-c:a',
    'pcm_s16le',
    audioOnlyFile
  ]);
}, 60_000);

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

async function runCase(
  label: string,
  options: {
    filePath: string;
    contentProfile?: DistillContentPresetId;
    contentUseAdvanced?: boolean;
    frameMode: FrameMode;
    detectionMode?: FrameMode;
    sensitivity?: SceneSensitivity;
    intervalSeconds: number;
    captureAudio?: boolean;
  }
) {
  const h = createHarness(label);
  try {
    const sourceUrl = pathToFileURL(options.filePath).href;
    const task = h.tasks.createTask({
      kind: 'local_video',
      ...(options.contentProfile ? { contentProfile: options.contentProfile } : {}),
      status: 'preparing',
      title: label,
      subject: '测试',
      course: label,
      lesson: label,
      sourceUrl,
      localPath: options.filePath,
      day: DAY
    });
    const result = await runLocalVideoSplit({
      ctx: h.ctx,
      task,
      filePath: options.filePath,
      sourceUrl,
      day: DAY,
      title: label,
      subject: '测试',
      course: label,
      lesson: label,
      contentProfile: options.contentProfile,
      contentUseAdvanced: options.contentUseAdvanced,
      frameMode: options.frameMode,
      detectionMode: options.detectionMode,
      sensitivity: options.sensitivity,
      intervalSeconds: options.intervalSeconds,
      runAsr: false,
      asrMode: 'offline',
      asrProvider: 'local-whisper',
      captureAudio: options.captureAudio ?? false
    });
    const cards = h.store
      .listAllWithMeta()
      .filter((card) => card.taskId === task.id)
      .sort((a, b) => a.anchorSeconds - b.anchorSeconds || a.id.localeCompare(b.id));
    const slideColors = cards.map((card) =>
      classifySlideColor(sampleMainSlideColor(h.store.resolveAsset(card.image)))
    );
    const tmpDir = path.join(h.store.root, 'tmp');
    const leftoverTmp = fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir) : [];
    return { result, cards, slideColors, leftoverTmp };
  } finally {
    await h.close();
  }
}

describe('Item 323 localSplit + download_url unified strategy and Item 284 frame pool', () => {
  it('30s 3-slide PPT with swaying bottom-right PiP: slides hybrid ignores PiP noise and captures all 3 distinct slides', async () => {
    const uniform = await runCase('pip-interval-baseline', {
      filePath: slidesPipVideo,
      contentProfile: 'slides',
      contentUseAdvanced: true,
      frameMode: 'interval',
      detectionMode: 'interval',
      intervalSeconds: 1.5
    });
    const smart = await runCase('pip-slides-hybrid', {
      filePath: slidesPipVideo,
      contentProfile: 'slides',
      contentUseAdvanced: false,
      // Intentionally pass misleading interval override — must NOT override preset when useAdvanced=false.
      frameMode: 'interval',
      detectionMode: 'interval',
      sensitivity: 'high',
      intervalSeconds: 30
    });

    expect(uniform.cards.length).toBeGreaterThanOrEqual(15);
    expect(smart.result?.status).toBe('ready_for_agent');
    expect(smart.cards.length).toBeLessThanOrEqual(6);
    expect(smart.cards.length).toBeLessThan(uniform.cards.length / 2);
    expect(new Set(smart.slideColors)).toEqual(new Set(['red', 'green', 'blue']));
    expect(smart.result?.coverageNote).toContain('智能策略 · 幻灯片/PPT');
    expect(smart.result?.coverageNote).not.toContain('阈值 0.3');
    for (const card of smart.cards) {
      expect(card.note).toContain('智能策略 · 幻灯片/PPT');
      expect(card.note).not.toContain('阈值 0.3');
    }
    expect(smart.leftoverTmp).toEqual([]);
  }, 60_000);

  it('uses preset effectiveMaxFrames budgets, enforces sensitivity overrides only with contentUseAdvanced=true, and unlocks local-auto-sample in BoundedFramePool', async () => {
    expect(resolveEffectiveMaxFrames('slides', 700)).toBe(89);
    expect(resolveEffectiveMaxFrames('talking_head', 720)).toBe(17);
    expect(resolveEffectiveMaxFrames('long_lecture', 700)).toBe(20);
    expect(computeCoarseStepSeconds(7200, 1.5)).toBe(12);
    expect(computeCoarseStepSeconds(700, 1.5)).toBe(1.5);

    const talking = await runCase('preset-talking-head', {
      filePath: multiSceneVideo,
      contentProfile: 'talking_head',
      frameMode: 'hybrid',
      intervalSeconds: 1
    });
    const shortAction = await runCase('preset-short-action', {
      filePath: multiSceneVideo,
      contentProfile: 'short_action',
      frameMode: 'hybrid',
      intervalSeconds: 1
    });
    const slidesAdvancedHigh = await runCase('slides-advanced-high', {
      filePath: multiSceneVideo,
      contentProfile: 'slides',
      contentUseAdvanced: true,
      frameMode: 'scene',
      detectionMode: 'scene',
      sensitivity: 'high',
      intervalSeconds: 1.5
    });

    expect(talking.cards.length).toBeLessThanOrEqual(8);
    expect(shortAction.cards.length).toBeLessThanOrEqual(15);
    expect(talking.cards.length).toBeLessThan(shortAction.cards.length);
    expect(talking.result?.coverageNote).toContain('智能策略 · 口播/讲师');
    expect(shortAction.result?.coverageNote).toContain('智能策略 · 快节奏演示');
    expect(slidesAdvancedHigh.result?.coverageNote).toContain('仅场景');
    expect(slidesAdvancedHigh.result?.coverageNote).toContain('MAD≥6.5/块≥10%/dHash≥7');
    expect(slidesAdvancedHigh.result?.coverageNote).not.toContain('阈值 0.3');

    // Verify local-auto-sample entries are replaceable inside BoundedFramePool while isStart stays locked.
    const pool = new BoundedFramePool({
      capacity: 4,
      durationMs: 60_000,
      targetGapSeconds: 15,
      scorer: defaultFrameScorer
    });
    expect(
      pool.commitAdd({
        cardId: 'lv-start',
        anchorMs: 0,
        features: { change: 0.2, gain: 0.1, edges: 0.1, clarity: 0.2 },
        captureSource: 'local-auto-sample',
        hasImage: true,
        isStart: true,
        locked: true
      })
    ).toBe(true);
    expect(
      pool.commitAdd({
        cardId: 'lv-weak',
        anchorMs: 2000,
        features: { change: 0.1, gain: 0.1, edges: 0.1, clarity: 0.1 },
        captureSource: 'local-auto-sample',
        hasImage: true
      })
    ).toBe(true);
    expect(
      pool.commitAdd({
        cardId: 'lv-late',
        anchorMs: 50_000,
        features: { change: 0.5, gain: 0.5, edges: 0.5, clarity: 0.5 },
        captureSource: 'local-auto-sample',
        hasImage: true
      })
    ).toBe(true);
    expect(
      pool.commitAdd({
        cardId: 'lv-late-2',
        anchorMs: 52_000,
        features: { change: 0.6, gain: 0.6, edges: 0.6, clarity: 0.6 },
        captureSource: 'local-auto-sample',
        hasImage: true
      })
    ).toBe(true);
    const ev = pool.evaluate({
      cardId: 'lv-strong',
      anchorMs: 4000,
      features: { change: 1, gain: 1, edges: 0.9, clarity: 0.9 },
      captureSource: 'local-auto-sample',
      hasImage: true
    });
    expect(ev).toMatchObject({ action: 'replace', victimCardId: 'lv-weak' });

    // Confirm extractSmartFrames cleans coarse dir and respects compact budget cap on real FFmpeg video.
    const probe = await probeVideo(multiSceneVideo);
    const smartWorkDir = fs.mkdtempSync(path.join(tmpRoot, 'smart-direct-'));
    try {
      const smartOut = await extractSmartFrames(multiSceneVideo, {
        probe,
        workDir: smartWorkDir,
        frameMode: 'hybrid',
        intervalSeconds: 1,
        budget: 6,
        contentProfile: 'short_action',
        preset: resolveEffectiveDistillParams('short_action', {
          durationSeconds: probe.durationSeconds
        })
      });
      expect(smartOut).not.toBeNull();
      expect(smartOut!.frames.length).toBeLessThanOrEqual(6);
      expect(smartOut!.poolSize).toBeLessThanOrEqual(6);
      const leftoverCoarse = fs
        .readdirSync(smartWorkDir)
        .filter((name) => name.startsWith('coarse-'));
      expect(leftoverCoarse).toEqual([]);
      fs.rmSync(smartOut!.hiResDir, { recursive: true, force: true });
    } finally {
      fs.rmSync(smartWorkDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('preserves audio_only cover branch, explicit interval mode, and clean frameModeLabel text', async () => {
    const audioRun = await runCase('audio-only-check', {
      filePath: audioOnlyFile,
      contentProfile: 'audio_only',
      frameMode: 'hybrid',
      intervalSeconds: 10,
      captureAudio: true
    });
    expect(audioRun.result).toMatchObject({
      status: 'ready_for_agent',
      contentProfile: 'audio_only',
      frameCount: 0
    });
    expect(audioRun.cards).toHaveLength(1);
    expect(audioRun.cards[0]).toMatchObject({ audioOnly: true, hasImage: false });

    const intervalRun = await runCase('explicit-interval-check', {
      filePath: slidesPipVideo,
      contentProfile: 'slides',
      contentUseAdvanced: true,
      frameMode: 'interval',
      detectionMode: 'interval',
      intervalSeconds: 5
    });
    expect(intervalRun.cards.length).toBeGreaterThanOrEqual(6);
    expect(intervalRun.result?.coverageNote).toContain('每 5s 采样');
    expect(frameModeLabel('hybrid', 4.7)).not.toContain('阈值 0.3');
    expect(frameModeLabel('scene', 3)).not.toContain('阈值 0.3');
    expect(frameModeLabel('interval', 5)).toBe('每 5s 采样');
  }, 60_000);

  it('startWebDistill(download_url) and submitLocalVideo never let default frameMode overwrite preset when contentUseAdvanced=false', async () => {
    expect(
      resolveLocalVideoSplitParams({
        contentProfile: 'slides',
        contentUseAdvanced: false,
        frameMode: 'interval',
        detectionMode: 'interval',
        sensitivity: 'high',
        intervalSeconds: 30
      })
    ).toMatchObject({
      contentProfile: 'slides',
      contentUseAdvanced: false,
      frameMode: 'hybrid',
      detectionMode: 'hybrid',
      sensitivity: 'medium',
      intervalSeconds: 1.5,
      presetApplied: true
    });

    const h = createHarness('download-url-pip');
    const binDir = path.join(h.root, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const fakeYtDlp = path.join(binDir, 'yt-dlp');
    fs.writeFileSync(
      fakeYtDlp,
      `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') process.exit(0);
const out = args[args.indexOf('-o') + 1];
const dir = path.dirname(out);
fs.mkdirSync(dir, { recursive: true });
fs.copyFileSync(process.env.SD_ITEM323_VIDEO, path.join(dir, 'video.mp4'));
fs.writeFileSync(path.join(dir, 'video.info.json'), JSON.stringify({ title: 'PiP 课程回归' }));
process.stdout.write('downloaded\\n');
`
    );
    fs.chmodSync(fakeYtDlp, 0o755);
    const savedPath = process.env.PATH;
    const savedVideo = process.env.SD_ITEM323_VIDEO;
    process.env.PATH = `${binDir}${path.delimiter}${savedPath ?? ''}`;
    process.env.SD_ITEM323_VIDEO = slidesPipVideo;
    try {
      const started = await h.service.startWebDistill({
        mode: 'download_url',
        url: 'https://example.test/slides-pip',
        contentProfile: 'slides',
        contentUseAdvanced: false,
        frameMode: 'interval',
        detectionMode: 'interval',
        sensitivity: 'high',
        intervalSeconds: 30,
        captureAudio: false,
        asrMode: 'offline'
      });
      expect(started.ok).toBe(true);
      await vi.waitFor(
        () => expect(h.tasks.getTask(started.task!.id)?.status).toBe('ready_for_agent'),
        { timeout: 30_000 }
      );
      const done = h.tasks.getTask(started.task!.id)!;
      expect(done.contentProfile).toBe('slides');
      expect(done.frameCount).toBeLessThanOrEqual(6);
      expect(done.coverageNote).toContain('智能策略 · 幻灯片/PPT');
      expect(done.coverageNote).not.toContain('阈值 0.3');
      const cards = h.store.listAllWithMeta().filter((card) => card.taskId === done.id);
      const colors = new Set(
        cards.map((card) => classifySlideColor(sampleMainSlideColor(h.store.resolveAsset(card.image))))
      );
      expect(colors).toEqual(new Set(['red', 'green', 'blue']));

      // Also verify submitLocalVideo rejects invalid sensitivity/detectionMode and forwards preset protection.
      const badSensitivity = await h.service.submitLocalVideo({
        filePath: slidesPipVideo,
        contentProfile: 'slides',
        sensitivity: 'ultra' as SceneSensitivity
      });
      expect(badSensitivity.ok).toBe(false);
      const submittedLocal = await h.service.submitLocalVideo({
        filePath: slidesPipVideo,
        contentProfile: 'slides',
        contentUseAdvanced: false,
        frameMode: 'interval',
        detectionMode: 'interval',
        sensitivity: 'high',
        intervalSeconds: 30,
        runAsr: false,
        asrMode: 'offline'
      });
      expect(submittedLocal.ok).toBe(true);
      await vi.waitFor(
        () => expect(h.tasks.getTask(submittedLocal.task!.id)?.status).toBe('ready_for_agent'),
        { timeout: 30_000 }
      );
      const localDone = h.tasks.getTask(submittedLocal.task!.id)!;
      expect(localDone.frameCount).toBeLessThanOrEqual(6);
      expect(localDone.coverageNote).toContain('智能策略 · 幻灯片/PPT');
      expect(localDone.coverageNote).not.toContain('阈值 0.3');
    } finally {
      process.env.PATH = savedPath;
      if (savedVideo === undefined) delete process.env.SD_ITEM323_VIDEO;
      else process.env.SD_ITEM323_VIDEO = savedVideo;
      await h.close();
    }
  }, 60_000);

  it('P1: local and web forms distinguish manual tweaks from preset defaults so interval/mode tweaks reach the service', async () => {
    // Local form: untouched keeps preset (slides -> hybrid 1.5s)
    const localUntouched = localFormSubmissionOverrides({
      profile: 'slides',
      settingsUseAdvanced: false,
      defaultDetectionMode: 'scene',
      defaultSensitivity: 'low',
      defaultIntervalSeconds: 20,
      frameModeTouched: false,
      intervalTouched: false,
      frameMode: 'hybrid',
      intervalSeconds: 1.5
    });
    expect(localUntouched).toEqual({ contentUseAdvanced: false });
    expect(
      resolveLocalVideoSplitParams({ contentProfile: 'slides', ...localUntouched })
    ).toMatchObject({
      contentUseAdvanced: false,
      frameMode: 'hybrid',
      detectionMode: 'hybrid',
      sensitivity: 'medium',
      intervalSeconds: 1.5
    });

    // Local form: touching only interval keeps preset mode while overriding interval
    const localIntervalOnly = localFormSubmissionOverrides({
      profile: 'slides',
      settingsUseAdvanced: false,
      defaultDetectionMode: 'scene',
      defaultSensitivity: 'low',
      defaultIntervalSeconds: 20,
      frameModeTouched: false,
      intervalTouched: true,
      frameMode: 'hybrid',
      intervalSeconds: 5
    });
    expect(localIntervalOnly).toEqual({ contentUseAdvanced: true, intervalSeconds: 5 });
    expect(
      resolveLocalVideoSplitParams({ contentProfile: 'slides', ...localIntervalOnly })
    ).toMatchObject({
      contentUseAdvanced: true,
      frameMode: 'hybrid',
      detectionMode: 'hybrid',
      sensitivity: 'medium',
      intervalSeconds: 5
    });

    // Local form: switching to interval 5s sends contentUseAdvanced: true and is NOT overwritten back to hybrid
    const localFixed = localFormSubmissionOverrides({
      profile: 'slides',
      settingsUseAdvanced: false,
      defaultDetectionMode: 'scene',
      defaultSensitivity: 'low',
      defaultIntervalSeconds: 20,
      frameModeTouched: true,
      intervalTouched: true,
      frameMode: 'interval',
      intervalSeconds: 5
    });
    expect(localFixed).toEqual({
      contentUseAdvanced: true,
      frameMode: 'interval',
      detectionMode: 'interval',
      intervalSeconds: 5
    });
    expect(
      resolveLocalVideoSplitParams({ contentProfile: 'slides', ...localFixed })
    ).toMatchObject({
      contentUseAdvanced: true,
      frameMode: 'interval',
      detectionMode: 'interval',
      intervalSeconds: 5
    });

    // Local form: when global advanced is already enabled, untouched fields inherit global advanced settings
    const localGlobalAdv = localFormSubmissionOverrides({
      profile: 'slides',
      settingsUseAdvanced: true,
      defaultDetectionMode: 'scene',
      defaultSensitivity: 'high',
      defaultIntervalSeconds: 15,
      frameModeTouched: false,
      intervalTouched: true,
      frameMode: 'hybrid',
      intervalSeconds: 5
    });
    expect(localGlobalAdv).toEqual({
      contentUseAdvanced: true,
      frameMode: 'scene',
      detectionMode: 'scene',
      sensitivity: 'high',
      intervalSeconds: 5
    });

    // Web URL form defaults respect preset when global advanced is disabled
    expect(
      webFormDefaultsFor({
        profile: 'slides',
        settingsUseAdvanced: false,
        defaultDetectionMode: 'scene',
        defaultSensitivity: 'low',
        defaultIntervalSeconds: 20
      })
    ).toEqual({
      detectionMode: 'hybrid',
      sensitivity: 'medium',
      intervalSeconds: 1.5
    });

    // Web URL form: untouched keeps preset
    const webUntouched = webFormSubmissionOverrides({
      profile: 'slides',
      settingsUseAdvanced: false,
      defaultDetectionMode: 'scene',
      defaultSensitivity: 'low',
      defaultIntervalSeconds: 20,
      detectionModeTouched: false,
      sensitivityTouched: false,
      intervalTouched: false,
      detectionMode: 'hybrid',
      sensitivity: 'medium',
      intervalSeconds: 1.5
    });
    expect(webUntouched).toEqual({ contentUseAdvanced: false });
    expect(
      resolveLocalVideoSplitParams({ contentProfile: 'slides', ...webUntouched })
    ).toMatchObject({
      contentUseAdvanced: false,
      frameMode: 'hybrid',
      intervalSeconds: 1.5
    });

    // Web URL form: only interval tweaked
    const webIntervalOnly = webFormSubmissionOverrides({
      profile: 'slides',
      settingsUseAdvanced: false,
      defaultDetectionMode: 'scene',
      defaultSensitivity: 'low',
      defaultIntervalSeconds: 20,
      detectionModeTouched: false,
      sensitivityTouched: false,
      intervalTouched: true,
      detectionMode: 'hybrid',
      sensitivity: 'medium',
      intervalSeconds: 5
    });
    expect(webIntervalOnly).toEqual({ contentUseAdvanced: true, intervalSeconds: 5 });
    expect(
      resolveLocalVideoSplitParams({ contentProfile: 'slides', ...webIntervalOnly })
    ).toMatchObject({
      contentUseAdvanced: true,
      frameMode: 'hybrid',
      intervalSeconds: 5
    });

    // Web URL form: fixed interval 5s overrides slides preset
    const webFixed = webFormSubmissionOverrides({
      profile: 'slides',
      settingsUseAdvanced: false,
      detectionModeTouched: true,
      sensitivityTouched: false,
      intervalTouched: true,
      detectionMode: 'interval',
      sensitivity: 'medium',
      intervalSeconds: 5
    });
    expect(webFixed).toEqual({
      contentUseAdvanced: true,
      frameMode: 'interval',
      detectionMode: 'interval',
      intervalSeconds: 5
    });
    expect(
      resolveLocalVideoSplitParams({ contentProfile: 'slides', ...webFixed })
    ).toMatchObject({
      contentUseAdvanced: true,
      frameMode: 'interval',
      detectionMode: 'interval',
      intervalSeconds: 5
    });

    // End-to-end local submit with user-tweaked interval 5s on slides preset
    const h = createHarness('p1-local-fixed-interval');
    try {
      const submitted = await h.service.submitLocalVideo({
        filePath: slidesPipVideo,
        contentProfile: 'slides',
        ...localFixed,
        runAsr: false,
        asrMode: 'offline'
      });
      expect(submitted.ok).toBe(true);
      await vi.waitFor(
        () => expect(h.tasks.getTask(submitted.task!.id)?.status).toBe('ready_for_agent'),
        { timeout: 30_000 }
      );
      const done = h.tasks.getTask(submitted.task!.id)!;
      expect(done.contentUseAdvanced).toBe(true);
      expect(done.detectionMode).toBe('interval');
      expect(done.intervalSeconds).toBe(5);
      expect(done.frameCount).toBeGreaterThanOrEqual(6);
      expect(done.coverageNote).toContain('每 5s 采样');
    } finally {
      await h.close();
    }
  }, 60_000);

  it('P2 #1/#2: forwards global advanced strategy for desk/queue local submits, persists snapshot, migrates legacy DB, and syncs contentProfile on retry/reuse', async () => {
    const built = buildLocalVideoSubmitInput({
      filePath: '/tmp/sample.mp4',
      title: '测试课',
      hostingMode: 'copy',
      asrMode: 'offline',
      asrProvider: 'macos-speech',
      distill: {
        contentProfile: 'slides',
        contentUseAdvanced: true,
        defaultDetectionMode: 'interval',
        defaultSensitivity: 'high',
        defaultIntervalSeconds: 7,
        captureAudio: true
      }
    });
    expect(built).toEqual({
      filePath: '/tmp/sample.mp4',
      title: '测试课',
      contentProfile: 'slides',
      contentUseAdvanced: true,
      frameMode: 'interval',
      detectionMode: 'interval',
      sensitivity: 'high',
      intervalSeconds: 7,
      hostingMode: 'copy',
      asrMode: 'offline',
      asrProvider: 'macos-speech'
    });
    const mainSource = fs.readFileSync(
      path.join(process.cwd(), 'src/main/main.ts'),
      'utf8'
    );
    expect(mainSource.match(/buildLocalVideoSubmitInput\(/g)?.length ?? 0).toBeGreaterThanOrEqual(2);

    // Retry payload restores snapshot even if global settings changed; legacy tasks fall back to settings
    expect(
      buildRetryDownloadInput(
        {
          sourceUrl: 'https://example.test/v',
          title: '快照任务',
          contentProfile: 'slides',
          contentUseAdvanced: true,
          detectionMode: 'interval',
          sensitivity: 'high',
          intervalSeconds: 5,
          asrMode: 'offline'
        },
        {
          contentProfile: 'talking_head',
          contentUseAdvanced: false,
          defaultDetectionMode: 'scene',
          defaultSensitivity: 'low',
          defaultIntervalSeconds: 30
        }
      )
    ).toMatchObject({
      contentProfile: 'slides',
      contentUseAdvanced: true,
      frameMode: 'interval',
      detectionMode: 'interval',
      sensitivity: 'high',
      intervalSeconds: 5
    });
    expect(
      buildRetryDownloadInput(
        {
          sourceUrl: 'https://example.test/legacy',
          title: '老任务',
          contentProfile: undefined,
          asrMode: 'offline'
        },
        {
          contentProfile: 'code_demo',
          contentUseAdvanced: true,
          defaultDetectionMode: 'interval',
          defaultSensitivity: 'high',
          defaultIntervalSeconds: 9
        }
      )
    ).toMatchObject({
      contentProfile: 'code_demo',
      contentUseAdvanced: true,
      frameMode: 'interval',
      detectionMode: 'interval',
      sensitivity: 'high',
      intervalSeconds: 9
    });

    // Legacy DB without new columns migrates cleanly with undefined snapshot fields
    const legacyDbPath = path.join(tmpRoot, 'legacy-tasks.db');
    const legacyDb = new DatabaseSync(legacyDbPath);
    legacyDb.exec(`
      CREATE TABLE distill_tasks (
        id TEXT PRIMARY KEY,
        pack_id TEXT,
        kind TEXT NOT NULL DEFAULT 'web_distill',
        status TEXT NOT NULL DEFAULT 'failed',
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
      INSERT INTO distill_tasks (id, title, source_url, day, created_at, updated_at)
      VALUES ('legacy-1', '旧任务', 'https://example.test/legacy', '${DAY}', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
    `);
    legacyDb.close();
    const migratedStore = new TaskStore(legacyDbPath);
    migratedStore.init();
    const legacyTask = migratedStore.getTask('legacy-1');
    expect(legacyTask).not.toBeNull();
    expect(legacyTask?.contentUseAdvanced).toBeUndefined();
    expect(legacyTask?.detectionMode).toBeUndefined();
    migratedStore.close();

    // Service retry restores snapshot, and preset switch on same URL / retryTaskId updates persisted contentProfile
    const h = createHarness('p2-2-retry-snapshot');
    const binDir = path.join(h.root, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const fakeYtDlp = path.join(binDir, 'yt-dlp');
    fs.writeFileSync(
      fakeYtDlp,
      `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') process.exit(0);
const out = args[args.indexOf('-o') + 1];
const dir = path.dirname(out);
fs.mkdirSync(dir, { recursive: true });
fs.copyFileSync(process.env.SD_ITEM323_VIDEO, path.join(dir, 'video.mp4'));
fs.writeFileSync(path.join(dir, 'video.info.json'), JSON.stringify({ title: '重试快照课' }));
process.stdout.write('downloaded\\n');
`
    );
    fs.chmodSync(fakeYtDlp, 0o755);
    const savedPath = process.env.PATH;
    const savedVideo = process.env.SD_ITEM323_VIDEO;
    process.env.PATH = `${binDir}${path.delimiter}${savedPath ?? ''}`;
    process.env.SD_ITEM323_VIDEO = slidesPipVideo;
    try {
      const failedUrlTask = h.tasks.createTask({
        kind: 'web_distill',
        contentProfile: 'slides',
        contentUseAdvanced: true,
        detectionMode: 'interval',
        sensitivity: 'high',
        intervalSeconds: 5,
        status: 'failed',
        title: '失败下载',
        course: '失败下载',
        lesson: '失败下载',
        sourceUrl: 'https://example.test/retry-snapshot',
        localPath: null,
        day: DAY,
        source: 'download_url',
        captureAudio: false,
        asrMode: 'offline',
        error: '临时网络错误'
      });
      const resumed = await h.service.resumeDownloadTask(failedUrlTask.id);
      expect(resumed.ok).toBe(true);
      await vi.waitFor(
        () => expect(h.tasks.getTask(failedUrlTask.id)?.status).toBe('ready_for_agent'),
        { timeout: 30_000 }
      );
      const resumedDone = h.tasks.getTask(failedUrlTask.id)!;
      expect(resumedDone.contentProfile).toBe('slides');
      expect(resumedDone.contentUseAdvanced).toBe(true);
      expect(resumedDone.detectionMode).toBe('interval');
      expect(resumedDone.intervalSeconds).toBe(5);
      expect(resumedDone.coverageNote).toContain('每 5s 采样');

      // Item 323 #2: implicit same-source empty failed task reuse (no resumeTaskId, no caller strategy overrides)
      const implicitFailedTask = h.tasks.createTask({
        kind: 'web_distill',
        contentProfile: 'slides',
        contentUseAdvanced: true,
        detectionMode: 'interval',
        sensitivity: 'high',
        intervalSeconds: 5,
        status: 'failed',
        title: '隐式复用失败下载',
        course: '隐式复用失败下载',
        lesson: '隐式复用失败下载',
        sourceUrl: 'https://example.test/implicit-retry-snapshot',
        localPath: null,
        day: DAY,
        source: 'download_url',
        captureAudio: false,
        asrMode: 'offline',
        error: '临时网络错误'
      });
      const implicitRetried = await h.service.startWebDistill({
        mode: 'download_url',
        url: 'https://example.test/implicit-retry-snapshot',
        asrMode: 'offline'
      });
      expect(implicitRetried.ok).toBe(true);
      expect(implicitRetried.task?.id).toBe(implicitFailedTask.id);
      await vi.waitFor(
        () => expect(h.tasks.getTask(implicitFailedTask.id)?.status).toBe('ready_for_agent'),
        { timeout: 30_000 }
      );
      const implicitDone = h.tasks.getTask(implicitFailedTask.id)!;
      expect(implicitDone.contentProfile).toBe('slides');
      expect(implicitDone.contentUseAdvanced).toBe(true);
      expect(implicitDone.detectionMode).toBe('interval');
      expect(implicitDone.sensitivity).toBe('high');
      expect(implicitDone.intervalSeconds).toBe(5);
      expect(implicitDone.captureAudio).toBe(false);
      expect(implicitDone.coverageNote).toContain('每 5s 采样');
      expect(implicitDone.coverageNote).not.toMatch(/视觉去重|场景\+心跳|仅场景/);

      // Item 323 P2: implicit reuse with prior captureAudio=true honors explicit captureAudio=false
      const priorAudioTrueOverride = h.tasks.createTask({
        kind: 'web_distill',
        contentProfile: 'slides',
        contentUseAdvanced: false,
        detectionMode: 'hybrid',
        sensitivity: 'medium',
        intervalSeconds: 1.5,
        status: 'failed',
        title: '隐式复用显式关音频',
        course: '隐式复用显式关音频',
        lesson: '隐式复用显式关音频',
        sourceUrl: 'https://example.test/implicit-audio-override',
        localPath: null,
        day: DAY,
        source: 'download_url',
        captureAudio: true,
        asrMode: 'offline',
        error: '临时网络错误'
      });
      const overriddenAudio = await h.service.startWebDistill({
        mode: 'download_url',
        url: 'https://example.test/implicit-audio-override',
        captureAudio: false,
        asrMode: 'offline'
      });
      expect(overriddenAudio.ok).toBe(true);
      expect(overriddenAudio.task?.id).toBe(priorAudioTrueOverride.id);
      await vi.waitFor(
        () => expect(h.tasks.getTask(priorAudioTrueOverride.id)?.status).toBe('ready_for_agent'),
        { timeout: 30_000 }
      );
      expect(h.tasks.getTask(priorAudioTrueOverride.id)?.captureAudio).toBe(false);

      // Item 323 P2: implicit reuse with prior captureAudio=true inherits true when omitted
      const priorAudioTrueInherit = h.tasks.createTask({
        kind: 'web_distill',
        contentProfile: 'slides',
        contentUseAdvanced: false,
        detectionMode: 'hybrid',
        sensitivity: 'medium',
        intervalSeconds: 1.5,
        status: 'failed',
        title: '隐式复用继承开音频',
        course: '隐式复用继承开音频',
        lesson: '隐式复用继承开音频',
        sourceUrl: 'https://example.test/implicit-audio-inherit',
        localPath: null,
        day: DAY,
        source: 'download_url',
        captureAudio: true,
        asrMode: 'offline',
        error: '临时网络错误'
      });
      const inheritedAudio = await h.service.startWebDistill({
        mode: 'download_url',
        url: 'https://example.test/implicit-audio-inherit',
        asrMode: 'offline'
      });
      expect(inheritedAudio.ok).toBe(true);
      expect(inheritedAudio.task?.id).toBe(priorAudioTrueInherit.id);
      await vi.waitFor(
        () => expect(h.tasks.getTask(priorAudioTrueInherit.id)?.status).toBe('ready_for_agent'),
        { timeout: 30_000 }
      );
      expect(h.tasks.getTask(priorAudioTrueInherit.id)?.captureAudio).toBe(true);

      // Resubmit same URL with a new preset: persisted contentProfile + snapshot must update
      const failedSwitchUrl = h.tasks.createTask({
        kind: 'web_distill',
        contentProfile: 'slides',
        contentUseAdvanced: true,
        detectionMode: 'interval',
        intervalSeconds: 5,
        status: 'failed',
        title: '换预设下载',
        course: '换预设下载',
        lesson: '换预设下载',
        sourceUrl: 'https://example.test/switch-preset',
        localPath: null,
        day: DAY,
        source: 'download_url',
        captureAudio: false,
        asrMode: 'offline'
      });
      const switched = await h.service.startWebDistill({
        mode: 'download_url',
        url: 'https://example.test/switch-preset',
        contentProfile: 'talking_head',
        contentUseAdvanced: false,
        captureAudio: false,
        asrMode: 'offline'
      });
      expect(switched.ok).toBe(true);
      expect(switched.task?.id).toBe(failedSwitchUrl.id);
      await vi.waitFor(
        () => expect(h.tasks.getTask(failedSwitchUrl.id)?.status).toBe('ready_for_agent'),
        { timeout: 30_000 }
      );
      const switchedDone = h.tasks.getTask(failedSwitchUrl.id)!;
      expect(switchedDone.contentProfile).toBe('talking_head');
      expect(switchedDone.contentUseAdvanced).toBe(false);
      expect(switchedDone.detectionMode).toBe('scene');
      expect(switchedDone.sensitivity).toBe('low');
      expect(switchedDone.intervalSeconds).toBe(3);

      // Local retryTaskId with a new preset updates persisted contentProfile + snapshot
      const failedLocal = h.tasks.createTask({
        kind: 'local_video',
        contentProfile: 'slides',
        contentUseAdvanced: true,
        detectionMode: 'interval',
        intervalSeconds: 5,
        status: 'failed',
        title: '本地换预设',
        course: '本地换预设',
        lesson: '本地换预设',
        sourceUrl: pathToFileURL(slidesPipVideo).href,
        localPath: slidesPipVideo,
        day: DAY,
        asrMode: 'offline'
      });
      const submitTrusted = h.service.submitLocalVideo as (
        input: Parameters<typeof h.service.submitLocalVideo>[0],
        trusted: { retryTaskId?: string | null }
      ) => ReturnType<typeof h.service.submitLocalVideo>;
      const retriedLocal = await submitTrusted.call(
        h.service,
        {
          filePath: slidesPipVideo,
          contentProfile: 'talking_head',
          contentUseAdvanced: false,
          runAsr: false,
          asrMode: 'offline'
        },
        { retryTaskId: failedLocal.id }
      );
      expect(retriedLocal.ok).toBe(true);
      expect(retriedLocal.task?.id).toBe(failedLocal.id);
      await vi.waitFor(
        () => expect(h.tasks.getTask(failedLocal.id)?.status).toBe('ready_for_agent'),
        { timeout: 30_000 }
      );
      const localDone = h.tasks.getTask(failedLocal.id)!;
      expect(localDone.contentProfile).toBe('talking_head');
      expect(localDone.contentUseAdvanced).toBe(false);
      expect(localDone.detectionMode).toBe('scene');
      expect(localDone.sensitivity).toBe('low');
      expect(localDone.intervalSeconds).toBe(3);
    } finally {
      process.env.PATH = savedPath;
      if (savedVideo === undefined) delete process.env.SD_ITEM323_VIDEO;
      else process.env.SD_ITEM323_VIDEO = savedVideo;
      await h.close();
    }
  }, 60_000);

  it('P2 #3: scales coarse timeout by duration and falls back to bounded -ss seeks without rescanning', async () => {
    expect(computeCoarseTimeoutMs(30)).toBe(60_000);
    expect(computeCoarseTimeoutMs(600)).toBe(75_000);
    expect(computeCoarseTimeoutMs(1800)).toBe(135_000);
    expect(computeCoarseTimeoutMs(7200)).toBe(240_000);
    expect(computeCoarseTimeoutMs(null)).toBe(90_000);

    const seekTimes = buildTimeoutSeekTimestamps(120, 50);
    expect(seekTimes.length).toBe(24);
    expect(seekTimes[0]).toBe(0);
    expect(seekTimes[seekTimes.length - 1]).toBeLessThanOrEqual(120);
    expect(buildTimeoutSeekTimestamps(null, 10)).toEqual([0]);

    const realFfmpeg = spawnSync('which', ['ffmpeg'], { encoding: 'utf8' }).stdout.trim();
    const fakeDir = fs.mkdtempSync(path.join(tmpRoot, 'fake-timeout-ff-'));
    const callLog = path.join(fakeDir, 'calls.log');
    const fakeFfmpeg = path.join(fakeDir, 'ffmpeg');
    // Use a fast POSIX shell wrapper so 250ms timeout fires reliably after logging even under heavy worker load.
    fs.writeFileSync(
      fakeFfmpeg,
      `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(callLog)}
case "$*" in
  *select=*)
    sleep 10
    exit 1
    ;;
  *)
    exec ${JSON.stringify(realFfmpeg)} "$@"
    ;;
esac
`
    );
    fs.chmodSync(fakeFfmpeg, 0o755);
    const savedPath = process.env.PATH;
    const savedBin = process.env.STUDYDESK_FFMPEG_BIN;
    process.env.PATH = `${fakeDir}${path.delimiter}${savedPath ?? ''}`;
    process.env.STUDYDESK_FFMPEG_BIN = fakeFfmpeg;
    const workDir = fs.mkdtempSync(path.join(tmpRoot, 'timeout-work-'));
    try {
      const probe = await probeVideo(slidesPipVideo);
      const out = await extractSmartFrames(slidesPipVideo, {
        probe,
        workDir,
        frameMode: 'hybrid',
        intervalSeconds: 1.5,
        budget: 4,
        contentProfile: 'slides',
        coarseTimeoutMs: 1200
      });
      expect(out).not.toBeNull();
      expect(out!.pipelineKind).toBe('timeout_seek');
      expect(out!.coarseTimedOut).toBe(true);
      expect(out!.frames.length).toBeGreaterThanOrEqual(1);
      expect(out!.frames.length).toBeLessThanOrEqual(4);
      const loggedLines = fs
        .readFileSync(callLog, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean);
      const fullScanCalls = loggedLines.filter((line) => line.includes('select='));
      expect(fullScanCalls).toHaveLength(1);
      const seekCalls = loggedLines.filter((line) => line.includes('-ss '));
      expect(seekCalls.length).toBeGreaterThanOrEqual(1);
      expect(
        frameModeLabel('hybrid', 1.5, { pipelineKind: 'timeout_seek', frameCount: out!.frames.length })
      ).toContain('超时降级采样');
      expect(
        frameModeLabel('hybrid', 1.5, { pipelineKind: 'timeout_seek', frameCount: out!.frames.length })
      ).not.toMatch(/MAD|dHash|块≥/);
      fs.rmSync(out!.hiResDir, { recursive: true, force: true });
    } finally {
      process.env.PATH = savedPath;
      if (savedBin === undefined) delete process.env.STUDYDESK_FFMPEG_BIN;
      else process.env.STUDYDESK_FFMPEG_BIN = savedBin;
      fs.rmSync(fakeDir, { recursive: true, force: true });
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('P2 #4: captures a slide flip inside the final 1 second and explicitly flags unknown-duration 600-frame truncation', async () => {
    // With coarse step 3.0s (sampling 0,3,...,27s), the flip at t=29.0s is only visible via the EOF tail frame probe.
    const tailRun = await runCase('tail-last-second-flip', {
      filePath: tailFlipVideo,
      contentProfile: 'slides',
      contentUseAdvanced: true,
      frameMode: 'hybrid',
      intervalSeconds: 3
    });
    expect(tailRun.result?.status).toBe('ready_for_agent');
    expect(new Set(tailRun.slideColors)).toEqual(new Set(['red', 'green', 'blue', 'yellow']));

    // Even under a tight budget where the pool fills before the end, the distinct final frame is admitted.
    const probe = await probeVideo(tailFlipVideo);
    const tightDir = fs.mkdtempSync(path.join(tmpRoot, 'tail-tight-'));
    try {
      const tightOut = await extractSmartFrames(tailFlipVideo, {
        probe,
        workDir: tightDir,
        frameMode: 'hybrid',
        intervalSeconds: 3,
        budget: 4,
        contentProfile: 'slides',
        preset: resolveEffectiveDistillParams('slides', {
          durationSeconds: probe.durationSeconds,
          effectiveMaxFrames: 4
        })
      });
      expect(tightOut).not.toBeNull();
      expect(tightOut!.frames.length).toBeLessThanOrEqual(4);
      const colors = new Set(
        tightOut!.frames.map((frame) => classifySlideColor(sampleMainSlideColor(frame.filePath)))
      );
      expect(colors.has('yellow')).toBe(true);
      fs.rmSync(tightOut!.hiResDir, { recursive: true, force: true });
    } finally {
      fs.rmSync(tightDir, { recursive: true, force: true });
    }

    // Unknown duration hitting the 600-frame coarse cap sets unknownDurationCapReached and surfaces limitations
    const fakeDir = fs.mkdtempSync(path.join(tmpRoot, 'fake-cap-ff-'));
    const fakeFfmpeg = path.join(fakeDir, 'ffmpeg');
    const validPng = PNG.sync.write(new PNG({ width: 32, height: 18 }));
    const validPngPath = path.join(fakeDir, 'seed.png');
    fs.writeFileSync(validPngPath, validPng);
    fs.writeFileSync(
      fakeFfmpeg,
      `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const pattern = args[args.length - 1];
const dir = path.dirname(pattern);
fs.mkdirSync(dir, { recursive: true });
const seed = fs.readFileSync(${JSON.stringify(validPngPath)});
if (path.basename(pattern).startsWith('coarse-')) {
  let stderr = '';
  for (let i = 0; i < ${COARSE_MAX_CANDIDATES}; i += 1) {
    fs.writeFileSync(path.join(dir, 'coarse-' + String(i).padStart(4, '0') + '.png'), seed);
    stderr += 'n:' + i + ' pts_time:' + i + '\\n';
  }
  process.stderr.write(stderr);
  process.exit(0);
}
fs.writeFileSync(pattern, seed);
process.exit(0);
`
    );
    fs.chmodSync(fakeFfmpeg, 0o755);
    const savedPath = process.env.PATH;
    const savedBin = process.env.STUDYDESK_FFMPEG_BIN;
    process.env.PATH = `${fakeDir}${path.delimiter}${savedPath ?? ''}`;
    process.env.STUDYDESK_FFMPEG_BIN = fakeFfmpeg;
    const capWorkDir = fs.mkdtempSync(path.join(tmpRoot, 'cap-work-'));
    try {
      const capOut = await extractSmartFrames(slidesPipVideo, {
        probe: { durationSeconds: null, width: 32, height: 18, hasAudio: false, audioDurationSeconds: null },
        workDir: capWorkDir,
        frameMode: 'hybrid',
        intervalSeconds: 1,
        budget: 4,
        contentProfile: 'slides'
      });
      expect(capOut).not.toBeNull();
      expect(capOut!.unknownDurationCapReached).toBe(true);
      const note = buildCoverageNote({
        filePath: slidesPipVideo,
        frameMode: 'hybrid',
        intervalSeconds: 1,
        effectiveInterval: 1,
        frameCount: capOut!.frames.length,
        probe: { durationSeconds: null, width: 32, height: 18, hasAudio: false, audioDurationSeconds: null },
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
        frameBudget: 4,
        frameLimitReached: true,
        pipelineKind: 'smart_284',
        unknownDurationCapReached: true
      });
      expect(note).toContain('limitations');
      expect(note).toContain('未知时长 600 帧采样上限');
      fs.rmSync(capOut!.hiResDir, { recursive: true, force: true });
    } finally {
      process.env.PATH = savedPath;
      if (savedBin === undefined) delete process.env.STUDYDESK_FFMPEG_BIN;
      else process.env.STUDYDESK_FFMPEG_BIN = savedBin;
      fs.rmSync(fakeDir, { recursive: true, force: true });
      fs.rmSync(capWorkDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('P2 #5/#6: records actual seek timestamp and estimated=true on hi-res retry, sorts/dedupes frames, and keeps card notes truthful per branch', async () => {
    const dedupeDir = fs.mkdtempSync(path.join(tmpRoot, 'dedupe-'));
    const f1 = path.join(dedupeDir, 'a.png');
    const f2 = path.join(dedupeDir, 'b.png');
    const f3 = path.join(dedupeDir, 'c.png');
    fs.writeFileSync(f1, '1');
    fs.writeFileSync(f2, '2');
    fs.writeFileSync(f3, '3');
    const deduped = dedupeAndSortExtractedFrames([
      { filePath: f1, t: 10, estimated: false },
      { filePath: f2, t: 4.5, estimated: true },
      { filePath: f3, t: 4.5, estimated: false }
    ]);
    expect(deduped.map((item) => ({ file: path.basename(item.filePath), t: item.t, estimated: item.estimated }))).toEqual([
      { file: 'c.png', t: 4.5, estimated: false },
      { file: 'a.png', t: 10, estimated: false }
    ]);
    expect(fs.existsSync(f2)).toBe(false);
    fs.rmSync(dedupeDir, { recursive: true, force: true });

    // Real extractSmartFrames retry: fail -ss at >= 10s, succeed on t - 0.5s -> t must equal seekT and estimated=true
    const fakeDir = fs.mkdtempSync(path.join(tmpRoot, 'fake-retry-ff-'));
    const fakeFfmpeg = path.join(fakeDir, 'ffmpeg');
    const redPng = new PNG({ width: 32, height: 18 });
    const bluePng = new PNG({ width: 32, height: 18 });
    for (let i = 0; i < 32 * 18 * 4; i += 4) {
      redPng.data[i] = 220;
      redPng.data[i + 1] = 20;
      redPng.data[i + 2] = 20;
      redPng.data[i + 3] = 255;
      bluePng.data[i] = 20;
      bluePng.data[i + 1] = 40;
      bluePng.data[i + 2] = 220;
      bluePng.data[i + 3] = 255;
    }
    const redPath = path.join(fakeDir, 'red.png');
    const bluePath = path.join(fakeDir, 'blue.png');
    fs.writeFileSync(redPath, PNG.sync.write(redPng));
    fs.writeFileSync(bluePath, PNG.sync.write(bluePng));
    fs.writeFileSync(
      fakeFfmpeg,
      `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const out = args[args.length - 1];
const dir = path.dirname(out);
fs.mkdirSync(dir, { recursive: true });
if (path.basename(out).startsWith('coarse-')) {
  fs.copyFileSync(${JSON.stringify(redPath)}, path.join(dir, 'coarse-0000.png'));
  fs.copyFileSync(${JSON.stringify(bluePath)}, path.join(dir, 'coarse-0001.png'));
  process.stderr.write('n:0 pts_time:0\\nn:1 pts_time:10\\n');
  process.exit(0);
}
if (path.basename(out).startsWith('tail-')) {
  fs.copyFileSync(${JSON.stringify(bluePath)}, path.join(dir, 'tail-0000.png'));
  process.stderr.write('n:0 pts_time:10\\n');
  process.exit(0);
}
const ssIdx = args.indexOf('-ss');
const ssVal = ssIdx >= 0 ? Number(args[ssIdx + 1]) : 0;
if (ssVal === 10) {
  process.exit(1);
}
fs.copyFileSync(ssVal > 0 ? ${JSON.stringify(bluePath)} : ${JSON.stringify(redPath)}, out);
process.exit(0);
`
    );
    fs.chmodSync(fakeFfmpeg, 0o755);
    const savedPath = process.env.PATH;
    const savedBin = process.env.STUDYDESK_FFMPEG_BIN;
    process.env.PATH = `${fakeDir}${path.delimiter}${savedPath ?? ''}`;
    process.env.STUDYDESK_FFMPEG_BIN = fakeFfmpeg;
    const retryWorkDir = fs.mkdtempSync(path.join(tmpRoot, 'retry-work-'));
    try {
      const retryOut = await extractSmartFrames(slidesPipVideo, {
        probe: { durationSeconds: 12, width: 32, height: 18, hasAudio: false, audioDurationSeconds: null },
        workDir: retryWorkDir,
        frameMode: 'hybrid',
        intervalSeconds: 1.5,
        budget: 4,
        contentProfile: 'slides'
      });
      expect(retryOut).not.toBeNull();
      expect(retryOut!.frames.map((f) => ({ t: f.t, estimated: f.estimated }))).toEqual([
        { t: 0, estimated: false },
        { t: 9.5, estimated: true }
      ]);
      fs.rmSync(retryOut!.hiResDir, { recursive: true, force: true });
    } finally {
      process.env.PATH = savedPath;
      if (savedBin === undefined) delete process.env.STUDYDESK_FFMPEG_BIN;
      else process.env.STUDYDESK_FFMPEG_BIN = savedBin;
      fs.rmSync(fakeDir, { recursive: true, force: true });
      fs.rmSync(retryWorkDir, { recursive: true, force: true });
    }

    // P2 #6: truthful branch notes across audio_only, legacy_fallback, timeout_seek, and smart_284
    const audioRun = await runCase('p2-6-audio-note', {
      filePath: audioOnlyFile,
      contentProfile: 'audio_only',
      frameMode: 'hybrid',
      intervalSeconds: 10,
      captureAudio: true
    });
    expect(audioRun.cards[0]?.note).toContain('纯音频任务封面');
    expect(audioRun.cards[0]?.note).not.toMatch(/视觉去重|间隔采样|MAD|dHash|块≥/);

    const fallbackNote = formatFrameNote({
      index: 0,
      total: 3,
      t: 2,
      frameMode: 'hybrid',
      intervalSeconds: 1.5,
      strategy: { contentProfile: 'slides', pipelineKind: 'legacy_fallback', sceneThreshold: 0.28 }
    });
    expect(fallbackNote).toContain('降级采样');
    expect(fallbackNote).toContain('旧 FFmpeg 抽帧');
    expect(fallbackNote).not.toMatch(/视觉去重|MAD|dHash|块≥/);

    const timeoutNote = formatFrameNote({
      index: 0,
      total: 3,
      t: 2,
      frameMode: 'hybrid',
      intervalSeconds: 1.5,
      strategy: { contentProfile: 'slides', pipelineKind: 'timeout_seek' }
    });
    expect(timeoutNote).toContain('超时降级采样');
    expect(timeoutNote).not.toMatch(/视觉去重|MAD|dHash|块≥/);

    const smartNote = formatFrameNote({
      index: 0,
      total: 3,
      t: 2,
      frameMode: 'hybrid',
      intervalSeconds: 1.5,
      strategy: {
        contentProfile: 'slides',
        pipelineKind: 'smart_284',
        sensitivity: 'medium',
        madThreshold: 10.5,
        blockThreshold: 0.18,
        dHashThreshold: 10
      }
    });
    expect(smartNote).toContain('智能策略 · 幻灯片/PPT');
    expect(smartNote).toContain('视觉去重');
    expect(smartNote).toContain('MAD≥10.5/块≥18%/dHash≥10');

    // Item 323 #6: smart coarse 0 frames -> legacy scene filter fails -> legacy interval filter succeeds
    const fallbackBinDir = fs.mkdtempSync(path.join(tmpRoot, 'fake-legacy-fallback-'));
    const fallbackFfmpeg = path.join(fallbackBinDir, 'ffmpeg');
    const fbPng = new PNG({ width: 32, height: 18 });
    for (let i = 0; i < 32 * 18 * 4; i += 4) {
      fbPng.data[i] = 40;
      fbPng.data[i + 1] = 160;
      fbPng.data[i + 2] = 90;
      fbPng.data[i + 3] = 255;
    }
    const fbPngPath = path.join(fallbackBinDir, 'fb.png');
    fs.writeFileSync(fbPngPath, PNG.sync.write(fbPng));
    fs.writeFileSync(
      fallbackFfmpeg,
      `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const out = args[args.length - 1];
const dir = path.dirname(out);
fs.mkdirSync(dir, { recursive: true });
const base = path.basename(out);
if (base.startsWith('coarse-')) {
  // Simulate damaged/extreme container where smart coarse sampling emits 0 frames.
  process.exit(0);
}
const vfIdx = args.indexOf('-vf');
const vf = vfIdx >= 0 ? String(args[vfIdx + 1] || '') : '';
if (vf.includes('gt(scene')) {
  process.stderr.write('scene filter failed\\n');
  process.exit(1);
}
fs.copyFileSync(${JSON.stringify(fbPngPath)}, path.join(dir, 'frame-0000.png'));
fs.copyFileSync(${JSON.stringify(fbPngPath)}, path.join(dir, 'frame-0001.png'));
process.stderr.write('n:0 pts_time:0\\nn:1 pts_time:5\\n');
process.exit(0);
`
    );
    fs.chmodSync(fallbackFfmpeg, 0o755);
    const savedPath2 = process.env.PATH;
    const savedBin2 = process.env.STUDYDESK_FFMPEG_BIN;
    process.env.PATH = `${fallbackBinDir}${path.delimiter}${savedPath2 ?? ''}`;
    process.env.STUDYDESK_FFMPEG_BIN = fallbackFfmpeg;
    const directWorkDir = fs.mkdtempSync(path.join(tmpRoot, 'direct-meta-'));
    try {
      const directMeta = await extractFramesWithMeta(slidesPipVideo, {
        frameMode: 'scene',
        intervalSeconds: 5,
        durationSeconds: 12,
        workDir: directWorkDir
      });
      expect(directMeta.actualMode).toBe('interval');
      expect(directMeta.frames.length).toBe(2);

      const fallbackRun = await runCase('p2-6-scene-to-interval-fallback', {
        filePath: slidesPipVideo,
        contentProfile: 'talking_head',
        contentUseAdvanced: true,
        frameMode: 'scene',
        detectionMode: 'scene',
        intervalSeconds: 5,
        captureAudio: false
      });
      expect(fallbackRun.cards.length).toBe(2);
      for (const card of fallbackRun.cards) {
        expect(card.note).toContain('降级采样');
        expect(card.note).toContain('旧 FFmpeg 抽帧');
        expect(card.note).toContain('固定间隔');
        expect(card.note).not.toMatch(/仅场景|场景\+心跳|视觉去重/);
      }
      expect(fallbackRun.result?.coverageNote).toContain('抽帧模式=interval');
      expect(fallbackRun.result?.coverageNote).toContain('降级采样');
      expect(fallbackRun.result?.coverageNote).toContain('固定间隔');
      expect(fallbackRun.result?.coverageNote).toContain('智能粗采未出帧，已降级回退旧 FFmpeg 抽帧');
      expect(fallbackRun.result?.coverageNote).not.toMatch(/仅场景|场景\+心跳|视觉去重/);
    } finally {
      process.env.PATH = savedPath2;
      if (savedBin2 === undefined) delete process.env.STUDYDESK_FFMPEG_BIN;
      else process.env.STUDYDESK_FFMPEG_BIN = savedBin2;
      fs.rmSync(fallbackBinDir, { recursive: true, force: true });
      fs.rmSync(directWorkDir, { recursive: true, force: true });
    }
  }, 60_000);
});
