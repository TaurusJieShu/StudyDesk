import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const noop = (): void => undefined;
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/studydesk-bili-mock',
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
import type {
  CapturedCourseFrame,
  PluginKernelContext,
  TranscriberLike
} from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import { VIDEO_FRAME_PROBE } from '../../src/main/main';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';

const DAY = '2026-12-29';
const BILIBILI_URL = 'https://www.bilibili.com/video/BV1eK4y1U7Qy/';
const BILIBILI_TITLE = '05 线性代数 【动手学深度学习v2】';
const BILI_MEDIA_KEY = ['bilibili', 'BV1eK4y1U7Qy'].join(':');

interface FakeRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface FakeStyle {
  display?: string;
  visibility?: string;
  opacity?: string | number;
  overflow?: string;
  overflowX?: string;
  overflowY?: string;
  contain?: string;
  contentVisibility?: string;
}

class FakeElement {
  tagName: string;
  className = '';
  id = '';
  attrs: Record<string, string> = {};
  rect: FakeRect;
  style: FakeStyle = {};
  textContent = '';
  innerText = '';
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  isConnected = true;

  constructor(
    tagName: string,
    options: {
      className?: string;
      id?: string;
      attrs?: Record<string, string>;
      rect?: FakeRect;
      style?: FakeStyle;
      textContent?: string;
    } = {}
  ) {
    this.tagName = tagName.toUpperCase();
    this.className = options.className ?? '';
    this.id = options.id ?? '';
    this.attrs = { ...(options.attrs ?? {}) };
    this.rect = options.rect ?? { left: 0, top: 0, width: 1600, height: 900 };
    this.style = { ...(options.style ?? {}) };
    this.textContent = options.textContent ?? '';
  }

  append(child: FakeElement): FakeElement {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  getAttribute(name: string): string | null {
    if (name === 'class') return this.className || null;
    if (name === 'id') return this.id || null;
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name]! : null;
  }

  hasAttribute(name: string): boolean {
    if (name === 'class') return this.className !== '';
    if (name === 'id') return this.id !== '';
    return Object.prototype.hasOwnProperty.call(this.attrs, name);
  }

  getBoundingClientRect(): FakeRect {
    return { ...this.rect };
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (node: FakeElement): void => {
      for (const child of node.children) {
        if (selector === '*' || (selector === 'video' && child.tagName === 'VIDEO')) {
          out.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

interface FakeVideo extends FakeElement {
  paused: boolean;
  ended: boolean;
  muted: boolean;
  currentTime: number;
  duration: number;
  readyState: number;
  videoWidth: number;
  videoHeight: number;
  playbackRate: number;
  seeking: boolean;
  currentSrc: string;
  src: string;
}

function makeVideo(
  options: {
    paused?: boolean;
    ended?: boolean;
    muted?: boolean;
    currentTime?: number;
    duration?: number;
    readyState?: number;
    videoWidth?: number;
    videoHeight?: number;
    playbackRate?: number;
    src?: string;
    rect?: FakeRect;
    className?: string;
    style?: FakeStyle;
  } = {}
): FakeVideo {
  const video = new FakeElement('VIDEO', {
    rect: options.rect ?? { left: 0, top: 0, width: 1280, height: 720 },
    className: options.className,
    style: options.style
  }) as FakeVideo;
  video.paused = options.paused ?? true;
  video.ended = options.ended ?? false;
  video.muted = options.muted ?? false;
  video.currentTime = options.currentTime ?? 0;
  video.duration = options.duration ?? 544;
  video.readyState = options.readyState ?? 4;
  video.videoWidth = options.videoWidth ?? 1920;
  video.videoHeight = options.videoHeight ?? 1080;
  video.playbackRate = options.playbackRate ?? 1;
  video.seeking = false;
  video.currentSrc = options.src ?? '';
  video.src = options.src ?? '';
  return video;
}

class FakeCanvas {
  width = 0;
  height = 0;

  constructor(private readonly getPng: () => Buffer) {}

  getContext(kind: string): {
    drawImage: (...args: unknown[]) => void;
    getImageData: (
      x: number,
      y: number,
      width: number,
      height: number
    ) => { data: Uint8ClampedArray };
  } | null {
    if (kind !== '2d') return null;
    return {
      drawImage: () => undefined,
      getImageData: (_x: number, _y: number, width: number, height: number) => {
        const data = new Uint8ClampedArray(Math.max(0, width * height * 4));
        for (let index = 0; index < width * height; index += 1) {
          data[index * 4] = 96;
          data[index * 4 + 1] = 112;
          data[index * 4 + 2] = 128;
          data[index * 4 + 3] = 255;
        }
        return { data };
      }
    };
  }

  toDataURL(mime = 'image/png'): string {
    return `data:${mime};base64,${this.getPng().toString('base64')}`;
  }
}

class FakeDocument extends FakeElement {
  title = BILIBILI_TITLE;
  visibilityState: 'visible' | 'hidden' = 'hidden';
  documentElement: FakeElement;
  body: FakeElement;

  constructor(private readonly getPng: () => Buffer) {
    super('#document', { rect: { left: 0, top: 0, width: 1600, height: 900 } });
    this.documentElement = this.append(
      new FakeElement('HTML', { rect: { left: 0, top: 0, width: 1600, height: 900 } })
    );
    this.body = this.documentElement.append(
      new FakeElement('BODY', { rect: { left: 0, top: 0, width: 1600, height: 900 } })
    );
  }

  createElement(tag: string): FakeElement | FakeCanvas {
    return tag.toLowerCase() === 'canvas' ? new FakeCanvas(this.getPng) : new FakeElement(tag);
  }
}

interface FakeWindow {
  innerWidth: number;
  innerHeight: number;
  location: { href: string };
  getComputedStyle: (element: FakeElement) => FakeStyle;
  __studydeskActiveVideo?: FakeVideo | null;
  __studydeskActiveVideoLock?: unknown;
  [key: string]: unknown;
}

interface ProbeOutput {
  found: boolean;
  ok: boolean;
  reason: string;
  dataUrl?: string;
  currentTime: number;
  duration: number | null;
  paused: boolean;
  ended?: boolean;
  videoWidth: number;
  videoHeight: number;
  contentRect: { x: number; y: number; width: number; height: number } | null;
  playbackRate?: number;
  seeking?: boolean;
  readyState?: number;
  visibleFraction?: number;
  media?: { mediaKey?: string; platform?: string; videoId?: string | null } | null;
  error?: string;
}

interface BilibiliPage {
  document: FakeDocument;
  window: FakeWindow;
  mainVideo: FakeVideo;
  setPng: (png: Buffer) => void;
}

function createBilibiliPage(initialPng: Buffer): BilibiliPage {
  let currentPng = initialPng;
  const document = new FakeDocument(() => currentPng);
  const window: FakeWindow = {
    innerWidth: 1600,
    innerHeight: 900,
    location: { href: BILIBILI_URL },
    getComputedStyle: (element: FakeElement) => ({ ...element.style })
  };

  document.body.append(
    makeVideo({
      paused: false,
      currentTime: 1,
      readyState: 4,
      videoWidth: 640,
      videoHeight: 360,
      src: 'https://ad.example.test/preload.mp4',
      rect: { left: 0, top: 0, width: 160, height: 90 },
      style: { display: 'none' }
    })
  );
  document.body.append(
    makeVideo({
      paused: false,
      currentTime: 8,
      readyState: 4,
      videoWidth: 640,
      videoHeight: 360,
      src: 'https://ad.example.test/banner.mp4',
      rect: { left: 24, top: 24, width: 320, height: 180 }
    })
  );
  const player = document.body.append(
    new FakeElement('DIV', {
      className: 'bpx-player-video-wrap',
      rect: { left: 160, top: 90, width: 1280, height: 720 }
    })
  );
  const mainVideo = player.append(
    makeVideo({
      paused: false,
      ended: false,
      muted: false,
      currentTime: 75,
      duration: 544,
      readyState: 4,
      videoWidth: 1920,
      videoHeight: 1080,
      playbackRate: 3,
      src: 'blob:https://www.bilibili.com/2f6c8f13-2c5d-4a4e-9f4b-1a5d7c8e9f10',
      rect: { left: 160, top: 90, width: 1280, height: 720 }
    })
  );

  return {
    document,
    window,
    mainVideo,
    setPng: (png: Buffer) => {
      currentPng = png;
    }
  };
}

function runVideoFrameProbe(page: BilibiliPage): ProbeOutput {
  const factory = new Function('window', 'document', `return ${VIDEO_FRAME_PROBE};`) as (
    window: FakeWindow,
    document: FakeDocument
  ) => ProbeOutput;
  return factory(page.window, page.document);
}

function slidePng(background: [number, number, number], accent: [number, number, number]): Buffer {
  const png = new PNG({ width: 320, height: 180 });
  for (let y = 0; y < 180; y += 1) {
    for (let x = 0; x < 320; x += 1) {
      const offset = (y * 320 + x) * 4;
      const inBar = y >= 16 && y < 34 && x >= 18 && x < 220;
      const inBody = y >= 60 && y < 130 && x >= 24 && x < 288 && (x + y) % 40 < 24;
      const color = inBar || inBody ? accent : background;
      png.data[offset] = color[0];
      png.data[offset + 1] = color[1];
      png.data[offset + 2] = color[2];
      png.data[offset + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

interface ServiceFixture {
  root: string;
  store: StudyStore;
  tasks: TaskStore;
  service: VideoDistillServiceImpl;
  ctx: PluginKernelContext;
}

const fixtureRoots: string[] = [];
afterEach(() => {
  for (const root of fixtureRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function createServiceFixture(name: string): ServiceFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `studydesk-bili-${name}-`));
  fixtureRoots.push(root);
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
  const transcriber: TranscriberLike = {
    name: 'whisper-cli',
    detail: 'whisper-cli · test',
    transcribe: async () => ({
      ok: true,
      segments: [{ time: 0, text: '转写句子' }],
      engine: 'whisper-cli',
      detail: 'whisper-cli · test'
    })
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
    scenePollMs: 30,
    finalChunkGraceMs: 0,
    audioStopTimeoutMs: 500,
    disposeDrainTimeoutMs: 500
  });
  service.setContext(ctx);
  return { root, store, tasks, service, ctx };
}

async function closeServiceFixture(fixture: ServiceFixture): Promise<void> {
  await fixture.service.dispose().catch(() => undefined);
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
  throw new Error(`timed out waiting for ${label}`);
}

describe('Bilibili 3x background distillation frame capture', () => {
  it('runs VIDEO_FRAME_PROBE inside the page at 3x speed without host-side references', () => {
    const page = createBilibiliPage(slidePng([242, 242, 236], [35, 42, 60]));
    const probe = runVideoFrameProbe(page);
    expect(probe).toMatchObject({
      found: true,
      ok: true,
      reason: 'ok',
      paused: false,
      playbackRate: 3,
      videoWidth: 1920,
      videoHeight: 1080,
      currentTime: 75,
      duration: 544
    });
    expect(probe.dataUrl?.startsWith('data:image/png;base64,')).toBe(true);
    expect(probe.contentRect).toEqual({ x: 160, y: 90, width: 1280, height: 720 });
    expect(probe.media).toMatchObject({
      mediaKey: BILI_MEDIA_KEY,
      platform: 'bilibili',
      videoId: 'BV1eK4y1U7Qy'
    });
    expect(VIDEO_FRAME_PROBE).not.toMatch(/\bdeps\b/);
  });

  it('turns a page-side probe exception into a diagnosable probe-error result', () => {
    const page = createBilibiliPage(slidePng([242, 242, 236], [35, 42, 60]));
    Object.defineProperty(page.window, 'innerWidth', {
      configurable: true,
      get: () => {
        throw new Error('layout unavailable');
      }
    });
    let probe: ProbeOutput | null = null;
    expect(() => {
      probe = runVideoFrameProbe(page);
    }).not.toThrow();
    expect(probe).toMatchObject({
      found: false,
      ok: false,
      reason: 'probe-error',
      error: 'layout unavailable'
    });
  });

  it('captures the starting frame and later frames while the course view is hidden in the queue', async () => {
    const fixture = createServiceFixture('bilibili-3x');
    try {
      const firstPng = slidePng([242, 242, 236], [35, 42, 60]);
      const secondPng = slidePng([28, 52, 120], [245, 245, 240]);
      const page = createBilibiliPage(firstPng);
      let captureCalls = 0;
      let lastProbe: ProbeOutput | null = null;
      const captureFrame = async (): Promise<CapturedCourseFrame> => {
        page.setPng(captureCalls === 0 ? firstPng : secondPng);
        const probe = runVideoFrameProbe(page);
        lastProbe = probe;
        if (!probe.ok || !probe.dataUrl) {
          throw new Error(`Bilibili probe failed: ${probe.reason}`);
        }
        captureCalls += 1;
        const marker = 'base64,';
        const png = Buffer.from(
          probe.dataUrl.slice(probe.dataUrl.indexOf(marker) + marker.length),
          'base64'
        );
        const frame: CapturedCourseFrame = {
          png,
          anchorSeconds: probe.currentTime,
          durationSeconds: probe.duration,
          title: BILIBILI_TITLE,
          url: BILIBILI_URL,
          paused: probe.paused,
          ended: probe.ended === true,
          captureSource: 'video-canvas',
          videoWidth: probe.videoWidth,
          videoHeight: probe.videoHeight,
          playbackRate: probe.playbackRate,
          seeking: probe.seeking,
          readyState: probe.readyState,
          mediaKey: probe.media?.mediaKey ?? null,
          videoId: probe.media?.videoId ?? null,
          visibleFraction: probe.visibleFraction,
          pageUrl: BILIBILI_URL
        };
        // Simulate 1.5s of wall time at 3.0x playback between background polls.
        page.mainVideo.currentTime += 4.5;
        return frame;
      };

      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: BILIBILI_URL,
          title: BILIBILI_TITLE,
          course: BILIBILI_TITLE,
          lesson: BILIBILI_TITLE,
          mediaKey: BILI_MEDIA_KEY,
          videoId: 'BV1eK4y1U7Qy',
          mediaTitle: BILIBILI_TITLE,
          durationSeconds: 544,
          contentProfile: 'slides',
          contentUseAdvanced: false,
          captureAudio: true,
          asrMode: 'offline',
          maxFrames: 69
        },
        captureFrame
      );
      expect(started.ok).toBe(true);
      const taskId = started.task?.id;
      if (!taskId) throw new Error('startWebDistill did not return a task');

      await waitFor(
        () => (fixture.tasks.getTask(taskId)?.frameCount ?? 0) >= 1,
        1200,
        'immediate first frame'
      );
      const afterFirst = fixture.tasks.getTask(taskId);
      expect(afterFirst?.frameCount).toBe(1);
      expect(afterFirst?.progressLabel).toContain('已截屏 1 帧');
      const firstCard = fixture.store
        .listDay(DAY)
        .find((card) => card.taskId === taskId && card.note.includes('起始帧'));
      expect(firstCard).toBeTruthy();
      expect(fixture.service.getAutoCaptureState().lastCaptureSource).toBe('video-canvas');

      await waitFor(
        () => fixture.store.listDay(DAY).filter((card) => card.taskId === taskId).length >= 2,
        8000,
        'subsequent frame'
      );
      const state = fixture.service.getAutoCaptureState();
      expect(state.capturedFrames).toBeGreaterThanOrEqual(2);
      expect(state.effectiveMaxFrames).toBe(69);
      expect(state.skippedDuplicates).toBe(0);
      expect(state.nullFrames).toBe(0);
      expect(lastProbe?.playbackRate).toBe(3);
      const task = fixture.tasks.getTask(taskId);
      expect(task?.frameCount).toBeGreaterThanOrEqual(2);
      expect(task?.coverageNote).toContain('共落卡');
      expect(task?.coverageNote).not.toContain('共落卡 0 帧');
      expect(fixture.tasks.getTask(taskId)?.durationSeconds).toBe(544);

      await fixture.service.stopWebDistill();
      expect(fixture.tasks.getTask(taskId)?.status).toBe('ready_for_agent');
      expect(fixture.tasks.getTask(taskId)?.frameCount).toBeGreaterThanOrEqual(2);
    } finally {
      await closeServiceFixture(fixture);
    }
  }, 20_000);

  it('surfaces empty-frame failures in the task progress label instead of silent 0/0', async () => {
    const fixture = createServiceFixture('bilibili-empty-diagnostics');
    try {
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: BILIBILI_URL,
          title: BILIBILI_TITLE,
          course: BILIBILI_TITLE,
          lesson: BILIBILI_TITLE,
          durationSeconds: 544,
          contentProfile: 'slides',
          contentUseAdvanced: false,
          captureAudio: false
        },
        async () => null
      );
      expect(started.ok).toBe(true);
      const taskId = started.task?.id;
      if (!taskId) throw new Error('startWebDistill did not return a task');
      await waitFor(
        () => (fixture.tasks.getTask(taskId)?.progressLabel ?? '').includes('取帧失败'),
        1200,
        'empty-frame progress label'
      );
      const task = fixture.tasks.getTask(taskId);
      expect(task?.frameCount).toBe(0);
      expect(task?.progressLabel).toContain('已截屏 0 帧');
      expect(task?.progressLabel).toContain('取帧失败 1 次');
      expect(task?.coverageNote).toContain('取帧失败缺口 1 次');
      expect(fixture.service.getAutoCaptureState().nullFrames).toBeGreaterThanOrEqual(1);
      await fixture.service.stopWebDistill();
    } finally {
      await closeServiceFixture(fixture);
    }
  }, 15_000);

  it('does not dereference a destroyed main-window webContents id on exit', () => {
    const mainSource = fs.readFileSync(
      path.resolve(__dirname, '..', '..', 'src', 'main', 'main.ts'),
      'utf8'
    );
    expect(mainSource).toContain("win.webContents.once('destroyed', () => {");
    expect(mainSource).toContain('const winWebContentsId = win.webContents.id;');
    expect(mainSource).toContain("shortcutCaptureController.end(winWebContentsId, 'destroyed');");
    expect(mainSource).not.toMatch(
      /win\.webContents\.once\('destroyed',\s*\(\)\s*=>\s*\{\s*shortcutCaptureController\.end\(win\.webContents\.id/
    );
  });
});
