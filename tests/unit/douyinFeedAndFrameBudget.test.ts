import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const noop = (): void => undefined;
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/studydesk-w9-mock',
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
import { packIdFor } from '../../src/entities/vpm/pack';
import { evaluateDistillAudioChunkLesson, PLAYBACK_PROBE } from '../../src/main/main';
import { MEDIA_IDENTITY_FN, VIDEO_PICKER_FN } from '../../src/plugins/web-capture';
import {
  compareVisualSignatures,
  evaluateFrameJump,
  extractVisualSignature,
  lowMotionCooldownMultiplier,
  nextLowMotionStreak,
  type FrameJumpMetrics,
  type VisualSignature
} from '../../src/plugins/video-distill/sceneDetector';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import {
  countFramesInSlidingWindow,
  resolveDynamicCooldown,
  resolveEffectiveMaxFrames,
  resolveFrameBudgetAllowance,
  resolveSlidingWindowFrameLimit
} from '../../src/shared/distillPolicy';
import { canonicalizeLessonUrl } from '../../src/shared/url';
import {
  buildMediaKey,
  detectDurationJump,
  detectMediaSwitch,
  isGenericPlatformTitle,
  normalizeMediaIdentity,
  normalizeMediaTitle,
  platformVideoIdFromUrl,
  resolveLessonDedupeKey
} from '../../src/shared/mediaIdentity';
import {
  deriveAudioGate,
  trimTailMillisecondsFromSamples
} from '../../src/renderer/src/features/audio/useCourseAudio';

const DAY = '2026-12-28';
const DOUYIN_FEED = 'https://www.douyin.com/jingxuan';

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

interface FakeElementOptions {
  className?: string;
  id?: string;
  attrs?: Record<string, string>;
  rect?: FakeRect;
  style?: FakeStyle;
  textContent?: string;
}

class FakeElement {
  tagName: string;
  className: string;
  id: string;
  attrs: Record<string, string>;
  rect: FakeRect;
  style: FakeStyle;
  textContent: string;
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  isConnected = true;
  shadowRoot?: FakeDocument;

  constructor(tagName: string, options: FakeElementOptions = {}) {
    this.tagName = tagName.toUpperCase();
    this.className = options.className ?? '';
    this.id = options.id ?? '';
    this.attrs = { ...(options.attrs ?? {}) };
    this.rect = options.rect ?? { left: 0, top: 0, width: 1280, height: 720 };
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
        if (matchesSelector(child, selector)) out.push(child);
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

class FakeDocument extends FakeElement {
  title: string;
  activeElement: FakeElement | null = null;
  documentElement: FakeElement;
  body: FakeElement;

  constructor(title = '') {
    super('#document', { rect: { left: 0, top: 0, width: 1280, height: 720 } });
    this.title = title;
    this.body = new FakeElement('BODY', {
      rect: { left: 0, top: 0, width: 1280, height: 720 }
    });
    this.documentElement = this.append(
      new FakeElement('HTML', { rect: { left: 0, top: 0, width: 1280, height: 720 } })
    );
    this.documentElement.append(this.body);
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
    src?: string;
    rect?: FakeRect;
    className?: string;
    attrs?: Record<string, string>;
  } = {}
): FakeVideo {
  const video = new FakeElement('VIDEO', {
    rect: options.rect ?? { left: 0, top: 0, width: 1280, height: 720 },
    className: options.className,
    attrs: options.attrs
  }) as FakeVideo;
  video.paused = options.paused ?? true;
  video.ended = options.ended ?? false;
  video.muted = options.muted ?? false;
  video.currentTime = options.currentTime ?? 0;
  video.duration = options.duration ?? 140;
  video.readyState = options.readyState ?? 4;
  video.videoWidth = options.videoWidth ?? 1280;
  video.videoHeight = options.videoHeight ?? 720;
  video.playbackRate = 1;
  video.seeking = false;
  video.currentSrc = options.src ?? '';
  video.src = options.src ?? '';
  return video;
}

function matchesSelector(element: FakeElement, rawSelector: string): boolean {
  const selector = rawSelector.trim();
  if (selector === '*') return true;
  const match = /^([a-zA-Z0-9*]+)?(.*)$/.exec(selector);
  if (!match) return false;
  const tag = match[1] ?? '';
  const attrs = match[2] ?? '';
  if (tag && tag !== '*' && element.tagName !== tag.toUpperCase()) return false;
  if (!attrs) return true;
  const attrExpression = /\[([^\]=*~^|]+)(?:(\*?=)"([^"]*)")?\]/g;
  let found = false;
  let attrMatch: RegExpExecArray | null;
  while ((attrMatch = attrExpression.exec(attrs))) {
    found = true;
    const name = attrMatch[1]!.trim();
    const operator = attrMatch[2];
    const expected = attrMatch[3];
    const actual = element.getAttribute(name);
    if (actual === null) return false;
    if (operator === '=' && actual !== expected) return false;
    if (operator === '*=' && !actual.includes(expected ?? '')) return false;
  }
  return found;
}

interface FakeWindow {
  innerWidth: number;
  innerHeight: number;
  location: { href: string };
  getComputedStyle: (element: FakeElement) => FakeStyle;
  __studydeskActiveVideo?: FakeVideo | null;
  __studydeskActiveVideoLock?: {
    video: FakeVideo;
    since: number;
    src: string;
    duration: number | null;
    videoWidth: number;
  } | null;
  __studydeskInputState?: { editable: boolean; composing: boolean; known: boolean };
}

function makeWindow(href = DOUYIN_FEED): FakeWindow {
  return {
    innerWidth: 1280,
    innerHeight: 720,
    location: { href },
    getComputedStyle: (element: FakeElement) => ({ ...element.style }),
    __studydeskInputState: { editable: false, composing: false, known: true }
  };
}

function compileProbes(
  document: FakeDocument,
  window: FakeWindow
): {
  pick: () => FakeVideo | null;
  identity: (video: FakeVideo | null) => ReturnType<typeof normalizeMediaIdentity>;
  playback: () => Record<string, unknown>;
} {
  const factory = new Function(
    'document',
    'window',
    `${VIDEO_PICKER_FN}
     ${MEDIA_IDENTITY_FN}
     return {
       pick: __sdPickVideo,
       identity: function (video) { return __sdMediaIdentity(video); },
       playback: function () { return ${PLAYBACK_PROBE}; }
     };`
  ) as (
    document: FakeDocument,
    window: FakeWindow
  ) => {
    pick: () => FakeVideo | null;
    identity: (video: FakeVideo | null) => ReturnType<typeof normalizeMediaIdentity>;
    playback: () => Record<string, unknown>;
  };
  return factory(document, window);
}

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

function fillRegion(
  png: PNG,
  x0: number,
  y0: number,
  width: number,
  height: number,
  red: number,
  green: number,
  blue: number
): void {
  for (let y = y0; y < Math.min(png.height, y0 + height); y += 1) {
    for (let x = x0; x < Math.min(png.width, x0 + width); x += 1) {
      const offset = (y * png.width + x) * 4;
      png.data[offset] = red;
      png.data[offset + 1] = green;
      png.data[offset + 2] = blue;
      png.data[offset + 3] = 255;
    }
  }
}

function makeSlidePng(): Buffer {
  const png = new PNG({ width: 320, height: 180 });
  fillRegion(png, 0, 0, 320, 180, 242, 242, 236);
  fillRegion(png, 20, 18, 180, 18, 35, 42, 60);
  fillRegion(png, 24, 58, 210, 10, 70, 78, 92);
  fillRegion(png, 24, 88, 150, 10, 70, 78, 92);
  return PNG.sync.write(png);
}

function signatureOf(png: Buffer): VisualSignature {
  const signature = extractVisualSignature(png);
  if (!signature) throw new Error('visual signature failed');
  return signature;
}

function makeWav(seconds: number, sampleRate = 16_000): Buffer {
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
    buffer.writeInt16LE(1000, 44 + index * 2);
  }
  return buffer;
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

function createServiceFixture(name: string, scenePollMs = 20): ServiceFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `studydesk-w9-${name}-`));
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
    scenePollMs,
    getPollIntervalMs: (base) => base,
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

describe('W9 video picker election and pause gate', () => {
  it('picks the visible current slide instead of clipped/opacity-zero playing siblings', () => {
    const document = new FakeDocument();
    const feed = document.body.append(
      new FakeElement('DIV', {
        className: 'feed-list',
        rect: { left: 0, top: 0, width: 1280, height: 720 },
        style: { overflow: 'hidden' }
      })
    );
    const previousSlide = feed.append(
      new FakeElement('DIV', {
        className: 'swiper-slide',
        rect: { left: 0, top: -720, width: 1280, height: 720 },
        style: { overflow: 'hidden' }
      })
    );
    const previousVideo = previousSlide.append(
      makeVideo({
        rect: { left: 0, top: 0, width: 1280, height: 720 },
        paused: false,
        currentTime: 139
      })
    );
    const currentSlide = feed.append(
      new FakeElement('DIV', {
        className: 'swiper-slide swiper-slide-active',
        rect: { left: 0, top: 0, width: 1280, height: 720 },
        style: { overflow: 'hidden' }
      })
    );
    const currentVideo = currentSlide.append(makeVideo({ paused: true, currentTime: 30 }));
    const nextSlide = feed.append(
      new FakeElement('DIV', {
        className: 'swiper-slide',
        rect: { left: 0, top: 720, width: 1280, height: 720 },
        style: { opacity: '0' }
      })
    );
    nextSlide.append(
      makeVideo({
        paused: false,
        currentTime: 1,
        rect: { left: 0, top: 0, width: 1280, height: 720 }
      })
    );
    const window = makeWindow();
    const probes = compileProbes(document, window);
    expect(probes.pick()).toBe(currentVideo);
    expect(probes.pick()).not.toBe(previousVideo);
    expect(window.__studydeskActiveVideo).toBe(currentVideo);
    expect(probes.playback()).toMatchObject({
      found: true,
      paused: true,
      currentTime: 30
    });
  });

  it('clips against ancestor overflow and rejects hidden CSS candidates', () => {
    const document = new FakeDocument();
    const clippedParent = document.body.append(
      new FakeElement('DIV', {
        rect: { left: 2000, top: 0, width: 640, height: 360 },
        style: { overflow: 'hidden' }
      })
    );
    const clipped = clippedParent.append(
      makeVideo({ rect: { left: 2000, top: 0, width: 640, height: 360 }, paused: false })
    );
    const visible = document.body.append(
      makeVideo({ rect: { left: 100, top: 100, width: 640, height: 360 }, paused: true })
    );
    const window = makeWindow();
    const probes = compileProbes(document, window);
    expect(probes.pick()).toBe(visible);
    expect(probes.pick()).not.toBe(clipped);

    const hiddenCases: Array<[string, Partial<FakeStyle> & { attrs?: Record<string, string> }]> = [
      ['visibility', { visibility: 'hidden' }],
      ['display', { display: 'none' }],
      ['opacity', { opacity: '0' }],
      ['inert', { attrs: { inert: '' } }],
      ['aria-hidden', { attrs: { 'aria-hidden': 'true' } }]
    ];
    for (const [label, style] of hiddenCases) {
      const hiddenDocument = new FakeDocument();
      const hiddenVideo = makeVideo({ paused: false });
      hiddenVideo.style = { ...style };
      if (style.attrs) hiddenVideo.attrs = { ...style.attrs };
      hiddenDocument.body.append(hiddenVideo);
      expect(compileProbes(hiddenDocument, makeWindow()).pick(), label).toBeNull();
    }
  });

  it('uses ended/readyState/muted semantics and does not require currentTime > 0', () => {
    const document = new FakeDocument();
    const ended = document.body.append(
      makeVideo({ paused: false, ended: true, readyState: 4, currentTime: 50 })
    );
    const paused = document.body.append(
      makeVideo({ paused: true, readyState: 4, currentTime: 50 })
    );
    expect(compileProbes(document, makeWindow()).pick()).toBe(paused);
    expect(compileProbes(document, makeWindow()).pick()).not.toBe(ended);

    const freshDocument = new FakeDocument();
    const fresh = freshDocument.body.append(
      makeVideo({
        paused: false,
        currentTime: 0,
        readyState: 4,
        rect: { left: 0, top: 0, width: 640, height: 360 }
      })
    );
    freshDocument.body.append(
      makeVideo({
        paused: true,
        currentTime: 20,
        readyState: 1,
        rect: { left: 0, top: 0, width: 640, height: 360 }
      })
    );
    expect(compileProbes(freshDocument, makeWindow()).pick()).toBe(fresh);

    const zeroReadyDocument = new FakeDocument();
    const zeroReady = zeroReadyDocument.body.append(
      makeVideo({ paused: false, readyState: 0, currentTime: 0 })
    );
    const readyPaused = zeroReadyDocument.body.append(
      makeVideo({ paused: true, readyState: 4, currentTime: 10 })
    );
    expect(compileProbes(zeroReadyDocument, makeWindow()).pick()).toBe(readyPaused);
    expect(compileProbes(zeroReadyDocument, makeWindow()).pick()).not.toBe(zeroReady);

    const mutedDocument = new FakeDocument();
    const mutedPlaying = mutedDocument.body.append(
      makeVideo({ paused: false, muted: true, readyState: 4, currentTime: 0 })
    );
    expect(compileProbes(mutedDocument, makeWindow()).pick()).toBe(mutedPlaying);

    const endedSiblingDocument = new FakeDocument();
    const endedLarge = endedSiblingDocument.body.append(
      makeVideo({
        paused: false,
        ended: true,
        className: 'active',
        attrs: { 'data-active': 'true' },
        rect: { left: 0, top: 0, width: 1280, height: 720 }
      })
    );
    const liveSmall = endedSiblingDocument.body.append(
      makeVideo({
        paused: true,
        rect: { left: 100, top: 100, width: 320, height: 180 }
      })
    );
    expect(compileProbes(endedSiblingDocument, makeWindow()).pick()).toBe(liveSmall);
    expect(compileProbes(endedSiblingDocument, makeWindow()).pick()).not.toBe(endedLarge);
  });

  it('weights centered/large visible video over an edge-playing sliver', () => {
    const document = new FakeDocument();
    const centerPaused = document.body.append(
      makeVideo({
        paused: true,
        rect: { left: 64, top: 36, width: 1152, height: 648 }
      })
    );
    document.body.append(
      makeVideo({
        paused: false,
        rect: { left: 1184, top: 180, width: 640, height: 360 }
      })
    );
    expect(compileProbes(document, makeWindow()).pick()).toBe(centerPaused);
  });

  it('releases the lock on same-carousel switch, src change, ended state and TTL expiry', () => {
    const makeCarousel = (): { feed: FakeElement; dom: FakeDocument; win: FakeWindow } => {
      const dom = new FakeDocument();
      const feed = dom.body.append(
        new FakeElement('DIV', {
          className: 'feed-list',
          rect: { left: 0, top: 0, width: 1280, height: 720 }
        })
      );
      return { feed, dom, win: makeWindow() };
    };

    {
      const { feed, dom, win } = makeCarousel();
      const a = feed.append(makeVideo({ paused: false, currentTime: 42, src: 'a.mp4' }));
      const probes = compileProbes(dom, win);
      expect(probes.pick()).toBe(a);
      const b = feed.append(
        makeVideo({
          paused: true,
          currentTime: 0,
          className: 'active',
          attrs: { 'data-active': 'true' }
        })
      );
      expect(compileProbes(dom, win).pick()).toBe(b);
    }

    {
      const { feed, dom, win } = makeCarousel();
      const a = feed.append(makeVideo({ paused: false, currentTime: 10, src: 'a.mp4' }));
      compileProbes(dom, win).pick();
      a.currentSrc = 'b.mp4';
      a.src = 'b.mp4';
      const b = feed.append(makeVideo({ paused: true, currentTime: 0 }));
      expect(compileProbes(dom, win).pick()).toBe(b);
    }

    {
      const { feed, dom, win } = makeCarousel();
      const a = feed.append(makeVideo({ paused: false, currentTime: 10 }));
      compileProbes(dom, win).pick();
      a.ended = true;
      const b = feed.append(makeVideo({ paused: true, currentTime: 0 }));
      expect(compileProbes(dom, win).pick()).toBe(b);
    }

    {
      const { feed, dom, win } = makeCarousel();
      const a = feed.append(
        makeVideo({
          paused: true,
          rect: { left: 50, top: 28, width: 1180, height: 664 }
        })
      );
      compileProbes(dom, win).pick();
      const b = feed.append(
        makeVideo({
          paused: true,
          rect: { left: 0, top: 0, width: 1280, height: 720 }
        })
      );
      expect(compileProbes(dom, win).pick()).toBe(a);
      if (win.__studydeskActiveVideoLock) {
        win.__studydeskActiveVideoLock.since = Date.now() - 4000;
      }
      expect(compileProbes(dom, win).pick()).toBe(b);
    }
  });

  it('bumps element generation and mediaKey when one <video> swaps source/duration', () => {
    const document = new FakeDocument('课程页面');
    const video = document.body.append(
      makeVideo({ paused: false, duration: 140, src: 'https://cdn.example/one.mp4' })
    );
    const window = makeWindow('https://example.com/watch');
    const probes = compileProbes(document, window);
    const first = probes.identity(video)!;
    expect(first.elementGeneration).toBeGreaterThan(0);
    video.currentSrc = 'https://cdn.example/two.mp4';
    video.src = 'https://cdn.example/two.mp4';
    video.duration = 354;
    const second = probes.identity(video)!;
    expect(second.elementGeneration).toBeGreaterThan(first.elementGeneration);
    expect(second.videoToken).not.toBe(first.videoToken);
    expect(second.mediaKey).not.toBe(first.mediaKey);
  });
});

describe('W9 media identity, dedupe and title extraction', () => {
  it('extracts stable IDs across platforms while keeping legacy URLs compatible', () => {
    const modal = platformVideoIdFromUrl(
      'https://www.douyin.com/jingxuan?modal_id=7412345678901234567'
    );
    const direct = platformVideoIdFromUrl('https://www.douyin.com/video/7412345678901234567');
    expect(modal).toMatchObject({
      platform: 'douyin',
      videoId: '7412345678901234567',
      singleVideoUrl: 'https://www.douyin.com/video/7412345678901234567',
      isFeedEntry: false
    });
    expect(direct.videoId).toBe(modal.videoId);
    expect(buildMediaKey('douyin', modal.videoId, 'x')).toEqual({
      mediaKey: 'douyin:7412345678901234567',
      stable: true
    });
    expect(
      resolveLessonDedupeKey('https://www.douyin.com/jingxuan?modal_id=7412345678901234567', {
        platform: 'douyin',
        videoId: '7412345678901234567'
      })
    ).toBe('video:douyin:7412345678901234567');

    expect(platformVideoIdFromUrl('https://www.xiaohongshu.com/explore/abc12345').videoId).toBe(
      'abc12345'
    );
    expect(platformVideoIdFromUrl('https://www.kuaishou.com/short-video/ks12345').videoId).toBe(
      'ks12345'
    );
    expect(platformVideoIdFromUrl('https://www.tiktok.com/video/tt12345').videoId).toBe('tt12345');
    expect(platformVideoIdFromUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ').videoId).toBe(
      'dQw4w9WgXcQ'
    );
    expect(platformVideoIdFromUrl('https://www.bilibili.com/video/BV1xx411c7mD?p=2').videoId).toBe(
      'BV1xx411c7mD#p2'
    );
    expect(resolveLessonDedupeKey('https://course.example.test/lesson/1', null)).toBe(
      canonicalizeLessonUrl('https://course.example.test/lesson/1')
    );
  });

  it('keeps feed entry URLs unkeyed until a real media key arrives', () => {
    expect(platformVideoIdFromUrl(DOUYIN_FEED).isFeedEntry).toBe(true);
    expect(resolveLessonDedupeKey(DOUYIN_FEED, null)).toBeNull();
    expect(
      resolveLessonDedupeKey(DOUYIN_FEED, {
        platform: 'douyin',
        isFeedEntry: true,
        mediaKey: 'douyin:1',
        stable: false
      })
    ).toBe(`feed:${canonicalizeLessonUrl(DOUYIN_FEED)}|douyin:1`);
    expect(
      resolveLessonDedupeKey(DOUYIN_FEED, {
        platform: 'douyin',
        isFeedEntry: true,
        mediaKey: 'douyin:2',
        stable: false
      })
    ).not.toBe(
      resolveLessonDedupeKey(DOUYIN_FEED, {
        platform: 'douyin',
        isFeedEntry: true,
        mediaKey: 'douyin:1',
        stable: false
      })
    );
  });

  it('rejects generic platform shell titles', () => {
    for (const generic of [
      '抖音精选电脑版 - 抖音旗下优质视频平台',
      '抖音精选',
      '抖音电脑版',
      '记录美好生活',
      '登录',
      '抖音短视频'
    ]) {
      expect(isGenericPlatformTitle(generic)).toBe(true);
      expect(normalizeMediaTitle(generic)).toBeNull();
    }
    expect(normalizeMediaTitle('番茄炒蛋的正确做法')).toBe('番茄炒蛋的正确做法');
  });

  it('reads only the active slide ID/title/author and never global navigation', () => {
    const document = new FakeDocument('抖音精选电脑版 - 抖音旗下优质视频平台');
    document.body.append(new FakeElement('H1', { textContent: '抖音精选' }));
    const feed = document.body.append(new FakeElement('DIV', { className: 'feed-list' }));
    const sibling = feed.append(new FakeElement('DIV', { className: 'feed-item' }));
    sibling.attrs['data-e2e-vid'] = '9999999999999999999';
    sibling.append(
      new FakeElement('DIV', {
        attrs: { 'data-e2e': 'video-desc' },
        textContent: '相邻视频不应该被选中'
      })
    );
    sibling.append(
      new FakeElement('DIV', {
        attrs: { 'data-e2e': 'video-author-name' },
        textContent: '别人'
      })
    );
    sibling.append(makeVideo({ paused: false }));

    const active = feed.append(new FakeElement('DIV', { className: 'feed-item active' }));
    active.attrs['data-e2e-vid'] = '7412345678901234567';
    active.append(
      new FakeElement('DIV', {
        attrs: { 'data-e2e': 'video-desc' },
        textContent: '番茄炒蛋的正确做法'
      })
    );
    active.append(
      new FakeElement('DIV', {
        attrs: { 'data-e2e': 'video-author-name' },
        textContent: '小厨'
      })
    );
    const activeVideo = active.append(makeVideo({ paused: true, duration: 354 }));

    const window = makeWindow(DOUYIN_FEED);
    const probes = compileProbes(document, window);
    probes.pick();
    const identity = normalizeMediaIdentity(probes.identity(activeVideo));
    expect(identity).toMatchObject({
      platform: 'douyin',
      videoId: '7412345678901234567',
      singleVideoUrl: 'https://www.douyin.com/video/7412345678901234567',
      title: '番茄炒蛋的正确做法',
      author: '小厨',
      mediaKey: 'douyin:7412345678901234567',
      stable: true,
      durationSeconds: 354
    });

    const bareDocument = new FakeDocument('抖音精选电脑版 - 抖音旗下优质视频平台');
    const bareSlide = bareDocument.body.append(
      new FakeElement('DIV', { className: 'feed-item active' })
    );
    const bareVideo = bareSlide.append(makeVideo({ paused: false }));
    const bare = normalizeMediaIdentity(
      compileProbes(bareDocument, makeWindow(DOUYIN_FEED)).identity(bareVideo)
    );
    expect(bare?.title).toBeNull();
    expect(bare?.author).toBeNull();
  });

  it('excludes recommendation cards on Douyin /video/<id> detail pages', () => {
    const detailUrl = 'https://www.douyin.com/video/7723875293237204451';
    const doc = new FakeDocument('抖音精选电脑版 - 抖音旗下优质视频平台');
    const recAside = doc.body.append(new FakeElement('ASIDE', { className: 'recommend-list' }));
    const recCard = recAside.append(
      new FakeElement('DIV', {
        className: 'rec-item',
        attrs: { 'data-e2e-vid': '8888888888888888888' }
      })
    );
    recCard.append(
      new FakeElement('DIV', {
        attrs: { 'data-e2e': 'video-desc' },
        textContent: '推荐栏错误标题不应污染主视频'
      })
    );
    const mainCard = doc.body.append(
      new FakeElement('DIV', {
        className: 'main-player',
        attrs: { 'data-e2e-vid': '7723875293237204451' }
      })
    );
    const mainVideo = mainCard.append(
      makeVideo({ paused: false, duration: 240, rect: { left: 40, top: 80, width: 840, height: 480 } })
    );
    mainCard.append(
      new FakeElement('DIV', {
        attrs: { 'data-e2e': 'video-desc' },
        textContent: '如何管理项目记忆：真实主标题',
        rect: { left: 40, top: 580, width: 700, height: 40 }
      })
    );
    const identity = normalizeMediaIdentity(
      compileProbes(doc, makeWindow(detailUrl)).identity(mainVideo)
    );
    expect(identity).toMatchObject({
      platform: 'douyin',
      videoId: '7723875293237204451',
      title: '如何管理项目记忆：真实主标题',
      titleVerified: true,
      titleOwnerId: '7723875293237204451',
      titleSource: 'main_card',
      identityConflict: false
    });
  });

  it('detects 140→354 duration switches, live growth, ended restarts and same-video loops', () => {
    expect(detectDurationJump(140, 354, 141, 0)).toBe('switch');
    expect(detectDurationJump(354, 140, 10, 0)).toBe('switch');
    expect(detectDurationJump(140, 354, 140, 141)).toBe('live_growth');
    expect(detectDurationJump(140, 354, null, null)).toBe('metadata');
    expect(detectDurationJump(140, 141.5, 10, 10)).toBe('none');
    expect(detectDurationJump(null, 354, 0, 0)).toBe('none');
    expect(detectDurationJump(140, Number.POSITIVE_INFINITY, 0, 0)).toBe('none');
    expect(detectDurationJump(Number.NaN, 354, 0, 0)).toBe('none');

    const base = {
      platform: 'douyin' as const,
      isFeedEntry: true,
      videoId: null,
      singleVideoUrl: null,
      title: null,
      author: null,
      elementGeneration: 1,
      src: 'one.mp4',
      durationSeconds: 140,
      ended: false,
      anchorSeconds: 10,
      mediaKey: 'douyin:1:abc:140:x',
      stable: false,
      videoToken: '1:abc:140:x'
    };
    expect(
      detectMediaSwitch(base, {
        ...base,
        elementGeneration: 2,
        src: 'two.mp4',
        durationSeconds: 354,
        mediaKey: 'douyin:2:def:354:x',
        videoToken: '2:def:354:x',
        anchorSeconds: 0
      })
    ).toMatchObject({ switch: true, reason: 'duration_jump' });
    expect(
      detectMediaSwitch(
        { ...base, ended: true, durationSeconds: 140 },
        {
          ...base,
          ended: false,
          elementGeneration: 1,
          durationSeconds: 140.5,
          anchorSeconds: 0.3
        }
      )
    ).toMatchObject({ switch: false, reason: 'loop' });
    expect(
      detectMediaSwitch(
        { ...base, ended: true, videoId: '1', mediaKey: 'douyin:1', stable: true },
        {
          ...base,
          ended: false,
          videoId: '2',
          mediaKey: 'douyin:2',
          stable: true,
          anchorSeconds: 0.3
        }
      )
    ).toMatchObject({ switch: true, reason: 'video_id' });
    expect(
      detectMediaSwitch(
        { ...base, videoId: '1', mediaKey: 'douyin:1', stable: true },
        { ...base, videoId: '2', mediaKey: 'douyin:2', stable: true, title: 'same title' }
      )
    ).toMatchObject({ switch: true });
    expect(
      detectMediaSwitch(
        {
          ...base,
          videoId: null,
          mediaKey: 'douyin:1:abc:140:x',
          stable: false,
          src: 'same.mp4'
        },
        {
          ...base,
          videoId: '777',
          mediaKey: 'douyin:777',
          stable: true,
          src: 'same.mp4'
        }
      )
    ).toMatchObject({ switch: false, reason: 'metadata' });
  });
});

describe('W9 pause gate and tail trimming', () => {
  it('treats found:false/paused/ended/seeking as blocked for auto audio and detects justPaused', () => {
    expect(deriveAudioGate({ found: false, paused: false, autoActive: true }).allowAuto).toBe(
      false
    );
    expect(deriveAudioGate({ found: true, paused: true, autoActive: true }).allowAuto).toBe(false);
    expect(
      deriveAudioGate({ found: true, paused: false, ended: true, autoActive: true }).allowAuto
    ).toBe(false);
    expect(
      deriveAudioGate({ found: true, paused: false, seeking: true, autoActive: true }).allowAuto
    ).toBe(false);
    expect(deriveAudioGate({ found: true, paused: false, autoActive: true }).allowAuto).toBe(true);
    expect(
      deriveAudioGate({
        found: true,
        paused: true,
        prevPlaying: true,
        autoActive: true
      }).justPaused
    ).toBe(true);
    expect(
      deriveAudioGate({
        found: true,
        paused: false,
        prevPlaying: true,
        autoActive: true
      }).justPaused
    ).toBe(false);
  });

  it('trims only the bounded switch-detection tail from a segment', () => {
    expect(trimTailMillisecondsFromSamples(48_000, 48_000, 750)).toBe(12_000);
    expect(trimTailMillisecondsFromSamples(48_000, 48_000, undefined)).toBe(48_000);
    expect(trimTailMillisecondsFromSamples(100, 48_000, 750)).toBe(0);
  });
});

describe('W9 same-URL media switch, title binding and audio ownership', () => {
  it('blocks a 140s→354s switch frame, keeps the old duration, seals and starts a separate pack', async () => {
    const fixture = createServiceFixture('feed-switch');
    try {
      const url = DOUYIN_FEED;
      const frames = [
        {
          png: makePng(200, 30, 30),
          anchorSeconds: 1,
          durationSeconds: 140,
          mediaKey: 'douyin:1',
          mediaTitle: '旧视频',
          mediaAuthor: '作者甲'
        },
        {
          png: makePng(30, 200, 30),
          anchorSeconds: 0.2,
          durationSeconds: 354,
          mediaKey: 'douyin:2',
          mediaTitle: '新视频',
          mediaAuthor: '作者乙'
        }
      ];
      let cursor = 0;
      const captureFrame = async () => {
        const frame = frames[Math.min(cursor, frames.length - 1)]!;
        cursor += 1;
        return {
          png: frame.png,
          anchorSeconds: frame.anchorSeconds,
          durationSeconds: frame.durationSeconds,
          title: '抖音精选电脑版 - 抖音旗下优质视频平台',
          url,
          paused: false,
          captureSource: 'video-canvas' as const,
          playbackRate: 1,
          seeking: false,
          readyState: 4,
          mediaKey: frame.mediaKey,
          mediaTitle: frame.mediaTitle,
          mediaAuthor: frame.mediaAuthor,
          singleVideoUrl: `https://www.douyin.com/video/${frame.mediaKey.split(':')[1]}`
        };
      };
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: '抖音精选电脑版 - 抖音旗下优质视频平台',
          course: '抖音精选电脑版 - 抖音旗下优质视频平台',
          contentProfile: 'long_lecture',
          captureAudio: true,
          mediaKey: 'douyin:1',
          mediaTitle: '旧视频',
          durationSeconds: 140
        },
        captureFrame
      );
      expect(started.ok).toBe(true);
      const task1Id = started.task!.id;
      await waitFor(
        () => fixture.service.getAutoCaptureState().capturedFrames >= 1,
        5000,
        'first video frame'
      );
      await waitFor(
        () => fixture.service.getAutoCaptureState().awaitingMediaOwner === true,
        5000,
        'media switch hold'
      );
      const state = fixture.service.getAutoCaptureState();
      expect(state).toMatchObject({
        capturedFrames: 1,
        awaitingMediaOwner: true,
        pendingMediaSwitchKey: 'douyin:2',
        mediaKey: 'douyin:1'
      });
      const oldTask = fixture.tasks.getTask(task1Id);
      expect(oldTask?.durationSeconds).toBe(140);
      const firstCard = fixture.store.listAllWithMeta().find((card) => card.taskId === task1Id);
      expect(firstCard?.course).toBe('旧视频');

      const taskPack1 = oldTask?.packId;
      expect(taskPack1).toBeTruthy();
      const sealed = await fixture.service.finalizeIfLessonSwitched(url, 'douyin:2');
      expect(sealed.stopped).toBe(true);
      const readyOld = fixture.tasks.getTask(task1Id);
      expect(readyOld?.status).toBe('ready_for_agent');
      expect(readyOld?.durationSeconds).toBe(140);

      const newCapture = async () => ({
        png: makePng(20, 20, 200),
        anchorSeconds: 2,
        durationSeconds: 354,
        title: '新视频',
        url,
        paused: false,
        captureSource: 'video-canvas' as const,
        playbackRate: 1,
        seeking: false,
        readyState: 4,
        mediaKey: 'douyin:2',
        mediaTitle: '新视频',
        mediaAuthor: '作者乙',
        singleVideoUrl: 'https://www.douyin.com/video/2'
      });
      const started2 = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: '抖音精选电脑版 - 抖音旗下优质视频平台',
          course: '抖音精选电脑版 - 抖音旗下优质视频平台',
          contentProfile: 'long_lecture',
          captureAudio: false,
          mediaKey: 'douyin:2',
          mediaTitle: '新视频',
          durationSeconds: 354
        },
        newCapture
      );
      expect(started2.ok).toBe(true);
      expect(started2.task!.id).not.toBe(task1Id);
      expect(started2.task!.packId).not.toBe(taskPack1);

      const reused = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: '新视频',
          course: '新视频',
          captureAudio: false,
          mediaKey: 'douyin:2'
        },
        newCapture
      );
      expect(reused.ok).toBe(true);
      expect(reused.task!.id).toBe(started2.task!.id);
      await fixture.service.stopWebDistill();
    } finally {
      await closeServiceFixture(fixture);
    }
  });

  it('accepts late real titles for the same media key without sealing the session', async () => {
    const fixture = createServiceFixture('feed-title');
    try {
      const url = DOUYIN_FEED;
      let calls = 0;
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: '抖音精选电脑版 - 抖音旗下优质视频平台',
          course: '抖音精选电脑版 - 抖音旗下优质视频平台',
          captureAudio: false,
          mediaKey: 'douyin:title-1'
        },
        async () => {
          calls += 1;
          return {
            png: makePng((90 * calls) % 255, 80, 120),
            anchorSeconds: calls * 4,
            durationSeconds: 200,
            title: '抖音精选电脑版',
            url,
            paused: false,
            captureSource: 'video-canvas' as const,
            playbackRate: 1,
            seeking: false,
            readyState: 4,
            mediaKey: 'douyin:title-1',
            mediaTitle: calls === 1 ? null : '番茄炒蛋的正确做法',
            mediaAuthor: '小厨'
          };
        }
      );
      const taskId = started.task!.id;
      await waitFor(
        () => fixture.service.getAutoCaptureState().capturedFrames >= 1,
        5000,
        'first title frame'
      );
      await waitFor(
        () => fixture.service.getAutoCaptureState().mediaTitle === '番茄炒蛋的正确做法',
        5000,
        'late title'
      );
      const state = fixture.service.getAutoCaptureState();
      expect(state.awaitingMediaOwner).toBe(false);
      expect(state.capturedFrames).toBeGreaterThanOrEqual(2);
      const task = fixture.tasks.getTask(taskId);
      expect(task?.title).toBe('番茄炒蛋的正确做法');
      expect(task?.course).toBe('番茄炒蛋的正确做法');
      const cards = fixture.store.listAllWithMeta().filter((card) => card.taskId === taskId);
      expect(cards.some((card) => card.course === '番茄炒蛋的正确做法')).toBe(true);
      await fixture.service.stopWebDistill();
    } finally {
      await closeServiceFixture(fixture);
    }
  });

  it('starts a fresh task for the same URL with a different mediaKey and reuses the same key', async () => {
    const fixture = createServiceFixture('feed-start-dedupe');
    try {
      const makeFrame = (mediaKey: string, color: number) => async () => ({
        png: makePng(color, 60, 90),
        anchorSeconds: 1,
        durationSeconds: 200,
        title: mediaKey,
        url: DOUYIN_FEED,
        paused: false,
        captureSource: 'video-canvas' as const,
        playbackRate: 1,
        seeking: false,
        readyState: 4,
        mediaKey
      });
      const first = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: DOUYIN_FEED,
          title: '视频一',
          course: '视频一',
          captureAudio: false,
          mediaKey: 'douyin:dedupe-a'
        },
        makeFrame('douyin:dedupe-a', 80)
      );
      const firstId = first.task!.id;
      await waitFor(
        () => fixture.service.getAutoCaptureState().capturedFrames >= 1,
        5000,
        'first dedupe frame'
      );
      const second = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: DOUYIN_FEED,
          title: '视频二',
          course: '视频二',
          captureAudio: false,
          mediaKey: 'douyin:dedupe-b'
        },
        makeFrame('douyin:dedupe-b', 180)
      );
      expect(second.ok).toBe(true);
      expect(second.task!.id).not.toBe(firstId);
      expect(second.task!.mediaKey).toBe('douyin:dedupe-b');
      await waitFor(
        () => fixture.tasks.getTask(firstId)?.status === 'ready_for_agent',
        5000,
        'old media task sealed'
      );
      const reused = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: DOUYIN_FEED,
          title: '视频二',
          course: '视频二',
          captureAudio: false,
          mediaKey: 'douyin:dedupe-b'
        },
        makeFrame('douyin:dedupe-b', 180)
      );
      expect(reused.task!.id).toBe(second.task!.id);
      await fixture.service.stopWebDistill();
    } finally {
      await closeServiceFixture(fixture);
    }
  });

  it('rejects cross-video audio before revisit dedupe and accepts the old-media tail', async () => {
    const fixture = createServiceFixture('feed-audio');
    try {
      const url = DOUYIN_FEED;
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: '视频一',
          course: '视频一',
          captureAudio: true,
          mediaKey: 'douyin:1'
        },
        async () => ({
          png: makePng(80, 80, 80),
          anchorSeconds: 0,
          durationSeconds: 140,
          title: '视频一',
          url,
          paused: false,
          captureSource: 'video-canvas' as const,
          playbackRate: 1,
          seeking: false,
          readyState: 4,
          mediaKey: 'douyin:1'
        })
      );
      const taskId = started.task!.id;
      await waitFor(
        () => fixture.service.getAutoCaptureState().capturedFrames >= 1,
        5000,
        'frame before audio'
      );
      const first = await fixture.service.ingestAudioChunk({
        taskId,
        wav: makeWav(1),
        durationSeconds: 1,
        windowEndSeconds: 10,
        videoStartSeconds: 0,
        videoEndSeconds: 10,
        sampleRate: 16_000,
        chunkSeq: 1,
        courseUrl: url,
        mediaKey: 'douyin:1'
      });
      expect(first.ok).toBe(true);

      const crossVideo = await fixture.service.ingestAudioChunk({
        taskId,
        wav: makeWav(1),
        durationSeconds: 1,
        windowEndSeconds: 10,
        videoStartSeconds: 0,
        videoEndSeconds: 10,
        sampleRate: 16_000,
        chunkSeq: 2,
        courseUrl: url,
        mediaKey: 'douyin:2'
      });
      expect(crossVideo).toMatchObject({ ok: false, persisted: false });
      expect(crossVideo.skippedRevisit).toBeUndefined();

      const oldTail = await fixture.service.ingestAudioChunk({
        taskId,
        wav: makeWav(1),
        durationSeconds: 1,
        windowEndSeconds: 140,
        videoStartSeconds: 139,
        videoEndSeconds: 140,
        sampleRate: 16_000,
        chunkSeq: 3,
        courseUrl: url,
        mediaKey: 'douyin:1',
        splitReason: 'media_switch',
        final: true
      });
      expect(oldTail.ok).toBe(true);
      expect(fixture.tasks.listAudioChunks(taskId)).toHaveLength(2);
      await fixture.service.stopWebDistill();
    } finally {
      await closeServiceFixture(fixture);
    }
  });

  it('honours main-process mediaKey ownership checks, including during drain', () => {
    const base = {
      chunkCourseUrl: DOUYIN_FEED,
      taskCourseUrl: DOUYIN_FEED,
      currentCourseUrl: DOUYIN_FEED
    };
    expect(
      evaluateDistillAudioChunkLesson({
        ...base,
        chunkMediaKey: 'douyin:2',
        taskMediaKey: 'douyin:1',
        currentMediaKey: 'douyin:2'
      }).ok
    ).toBe(false);
    expect(
      evaluateDistillAudioChunkLesson({
        ...base,
        chunkMediaKey: 'douyin:1',
        taskMediaKey: 'douyin:1',
        currentMediaKey: 'douyin:1'
      }).ok
    ).toBe(true);
    expect(
      evaluateDistillAudioChunkLesson({
        ...base,
        chunkMediaKey: 'douyin:2',
        taskMediaKey: 'douyin:1',
        currentMediaKey: 'douyin:2',
        drainingAfterFinalize: true
      }).ok
    ).toBe(false);
    expect(
      evaluateDistillAudioChunkLesson({
        ...base,
        chunkMediaKey: 'douyin:1',
        taskMediaKey: 'douyin:1',
        currentMediaKey: 'douyin:2',
        blockedForLessonSwitch: true
      })
    ).toEqual({ ok: true });
    expect(
      evaluateDistillAudioChunkLesson({
        taskCourseUrl: DOUYIN_FEED,
        currentCourseUrl: DOUYIN_FEED,
        taskMediaKey: 'douyin:1',
        currentMediaKey: 'douyin:1',
        blockedForLessonSwitch: true
      })
    ).toEqual({ ok: true, clearBlock: true });
  });

  it('packs same-URL videos separately while preserving legacy hashes', () => {
    const legacy = packIdFor(DAY, '课程', DOUYIN_FEED);
    expect(packIdFor(DAY, '课程', DOUYIN_FEED, null)).toBe(legacy);
    expect(packIdFor(DAY, '课程', DOUYIN_FEED, '')).toBe(legacy);
    const one = packIdFor(DAY, '课程', DOUYIN_FEED, 'douyin:1');
    const two = packIdFor(DAY, '课程', DOUYIN_FEED, 'douyin:2');
    expect(one).not.toBe(legacy);
    expect(one).not.toBe(two);
    expect(packIdFor(DAY, '课程', DOUYIN_FEED, 'douyin:1')).toBe(one);
  });

  it('does not seal on same-media pause or live duration growth', async () => {
    const fixture = createServiceFixture('feed-paused-live');
    try {
      const url = DOUYIN_FEED;
      let calls = 0;
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: '直播课',
          course: '直播课',
          captureAudio: false,
          mediaKey: 'douyin:live'
        },
        async () => {
          calls += 1;
          return {
            png: makePng(40, calls * 20, 100),
            anchorSeconds: calls * 2,
            durationSeconds: calls <= 2 ? 100 : 101,
            title: '直播课',
            url,
            paused: calls === 3,
            captureSource: 'video-canvas' as const,
            playbackRate: 1,
            seeking: false,
            readyState: 4,
            mediaKey: 'douyin:live'
          };
        }
      );
      const taskId = started.task!.id;
      await waitFor(
        () => fixture.service.getAutoCaptureState().capturedFrames >= 1,
        5000,
        'live frame'
      );
      await waitFor(() => calls >= 4, 5000, 'paused and resumed ticks');
      const state = fixture.service.getAutoCaptureState();
      expect(state.awaitingMediaOwner).toBe(false);
      expect(state.observedDurationSeconds).toBe(101);
      const beforePause = fixture.store
        .listAllWithMeta()
        .filter((card) => card.taskId === taskId).length;
      expect(beforePause).toBeGreaterThanOrEqual(1);
      expect(beforePause).toBeLessThanOrEqual(3);
      await fixture.service.stopWebDistill();
    } finally {
      await closeServiceFixture(fixture);
    }
  });
});

describe('W9 adaptive frame budget and scene masks', () => {
  it('computes adaptive caps, dynamic cooldown and tail allowance', () => {
    expect(resolveEffectiveMaxFrames('short_action', 1073)).toBe(91);
    expect(resolveEffectiveMaxFrames('long_lecture', 3600)).toBeGreaterThanOrEqual(40);
    expect(resolveEffectiveMaxFrames('long_lecture', 3600)).toBeLessThanOrEqual(120);
    expect(resolveEffectiveMaxFrames('audio_only', 3600)).toBe(0);
    expect(resolveEffectiveMaxFrames('short_action', 0)).toBeGreaterThan(0);
    expect(resolveEffectiveMaxFrames('short_action', Number.NaN)).toBeGreaterThan(0);

    const cooldown = resolveDynamicCooldown({
      presetCooldownSeconds: 1.2,
      remainingDurationSeconds: 1072,
      remainingBudgetFrames: 90
    });
    expect(cooldown).toBeGreaterThan(10);
    expect(cooldown).toBeLessThan(10.2);

    const allowance = resolveFrameBudgetAllowance({
      effectiveMaxFrames: 91,
      capturedFrames: 77,
      durationSeconds: 1073,
      anchorSeconds: 500
    });
    expect(allowance.inTail).toBe(false);
    expect(allowance.reserveTailFrames).toBe(14);
    expect(allowance.exhausted).toBe(true);
    expect(
      resolveFrameBudgetAllowance({
        effectiveMaxFrames: 91,
        capturedFrames: 76,
        durationSeconds: 1073,
        anchorSeconds: 900
      }).inTail
    ).toBe(true);
  });

  it('covers a 17:53 talking/short-action video evenly without burning 60 frames in 120s', () => {
    const duration = 1073;
    const cap = resolveEffectiveMaxFrames('short_action', duration);
    const limit = resolveSlidingWindowFrameLimit(cap, duration);
    const reserve = Math.max(1, Math.ceil(cap * 0.15));
    const anchors: number[] = [];
    let lastCapture = Number.NEGATIVE_INFINITY;
    for (let anchor = 0; anchor <= duration; anchor += 1) {
      const allowance = resolveFrameBudgetAllowance({
        effectiveMaxFrames: cap,
        capturedFrames: anchors.length,
        durationSeconds: duration,
        anchorSeconds: anchor
      });
      if (allowance.exhausted && !allowance.inTail) continue;
      const cooldown = resolveDynamicCooldown({
        presetCooldownSeconds: 1.2,
        remainingDurationSeconds: Math.max(0, duration - anchor),
        remainingBudgetFrames: Math.max(1, allowance.remainingBudgetFrames)
      });
      if (anchor - lastCapture < cooldown) continue;
      if (countFramesInSlidingWindow(anchors, anchor, 120) >= limit) {
        continue;
      }
      anchors.push(anchor);
      lastCapture = anchor;
    }
    expect(cap).toBe(91);
    expect(anchors.length).toBeGreaterThan(60);
    expect(anchors.length).toBeLessThanOrEqual(cap);
    expect(anchors.at(-1)).toBeGreaterThanOrEqual(1000);
    expect(anchors.filter((anchor) => anchor <= 120).length).toBeLessThan(60);
    expect(anchors.filter((anchor) => anchor <= 120).length).toBeLessThanOrEqual(limit);
    expect(cap - anchors.length).toBeGreaterThanOrEqual(0);
    expect(reserve).toBe(14);
    const maxWindow = Math.max(
      ...anchors.map((anchor) => countFramesInSlidingWindow(anchors, anchor, 120))
    );
    expect(maxWindow).toBeLessThanOrEqual(limit);
  });

  it('runs an 18-minute short_action capture to the tail, keeps probing each second and reports the priority pool', async () => {
    const fixture = createServiceFixture('budget-long', 1);
    try {
      const url = 'https://course.example.test/long-lecture';
      let tick = 0;
      let stateBeforeEof: ReturnType<typeof fixture.service.getAutoCaptureState> | null = null;
      const images = [makePng(20, 30, 40), makePng(220, 180, 60)];
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: '17:53 口播',
          course: '17:53 口播',
          contentProfile: 'short_action',
          contentUseAdvanced: true,
          detectionMode: 'scene',
          sensitivity: 'high',
          captureAudio: false,
          mediaKey: 'generic:long-lecture',
          durationSeconds: 1073,
          maxFrames: 91
        },
        async () => {
          const anchor = tick;
          if (anchor === 1072) {
            stateBeforeEof = fixture.service.getAutoCaptureState();
          }
          tick += 1;
          return {
            png: images[tick % 2]!,
            anchorSeconds: anchor,
            durationSeconds: 1073,
            title: '17:53 口播',
            url,
            paused: false,
            captureSource: 'video-canvas' as const,
            playbackRate: 1,
            seeking: false,
            readyState: 4,
            mediaKey: 'generic:long-lecture'
          };
        }
      );
      const taskId = started.task!.id;
      await waitFor(() => tick >= 1074, 20_000, '1074 capture ticks');
      const state = stateBeforeEof ?? fixture.service.getAutoCaptureState();
      expect(state.effectiveMaxFrames).toBe(91);
      expect(state.capturedFrames).toBeGreaterThan(0);
      expect(state.capturedFrames).toBeLessThanOrEqual(91);
      expect(state.frameLimitReached).not.toBe(true);
      await fixture.service.stopWebDistill();
      const cards = fixture.store
        .listAllWithMeta()
        .filter((card) => card.taskId === taskId)
        .sort((a, b) => a.anchorSeconds - b.anchorSeconds);
      expect(cards.at(-1)!.anchorSeconds).toBeGreaterThanOrEqual(1000);
      expect(cards.filter((card) => card.anchorSeconds <= 120).length).toBeLessThan(60);
      const task = fixture.tasks.getTask(taskId);
      expect(task?.coverageNote).toContain('优先池');
    } finally {
      await closeServiceFixture(fixture);
    }
  }, 30_000);

  it('keeps the real adaptive cap visible after the pool fills without pretending capture stopped', async () => {
    const fixture = createServiceFixture('budget-cap', 1);
    try {
      const url = 'https://course.example.test/cap';
      let tick = 0;
      const images = [makePng(150, 30, 30), makePng(30, 150, 30)];
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: '短课',
          course: '短课',
          contentProfile: 'short_action',
          contentUseAdvanced: true,
          detectionMode: 'scene',
          sensitivity: 'high',
          captureAudio: false,
          durationSeconds: 60,
          maxFrames: 15
        },
        async () => {
          const anchor = Math.min(58, tick);
          tick += 1;
          return {
            png: images[tick % 2]!,
            anchorSeconds: anchor,
            durationSeconds: 60,
            title: '短课',
            url,
            paused: false,
            captureSource: 'video-canvas' as const,
            playbackRate: 1,
            seeking: false,
            readyState: 4
          };
        }
      );
      const taskId = started.task!.id;
      await waitFor(() => tick >= 70, 8000, 'pool fill plus continued probes');
      const state = fixture.service.getAutoCaptureState();
      expect(state.effectiveMaxFrames).toBe(15);
      expect(state.capturedFrames).toBeLessThanOrEqual(15);
      expect(state.frameLimitReached).not.toBe(true);
      const callsAtPool = tick;
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(tick).toBeGreaterThan(callsAtPool);
      const task = fixture.tasks.getTask(taskId);
      expect(task?.coverageNote).toContain('画面优先池');
      expect(task?.coverageNote).toContain('/15 帧');
      expect(task?.coverageNote).not.toContain('后续');
      expect(task?.progressLabel).toContain('优先池 15/15');
      await fixture.service.stopWebDistill();
    } finally {
      await closeServiceFixture(fixture);
    }
  }, 20_000);

  it('gives gap backfill an independent budget even when the old task already hit 60 frames', async () => {
    const fixture = createServiceFixture('backfill-budget', 1);
    try {
      const url = 'https://course.example.test/backfill';
      const packId = packIdFor(DAY, '补录课程', url);
      const created = fixture.tasks.createTask({
        kind: 'web_distill',
        status: 'ready_for_agent',
        title: '补录课程',
        course: '补录课程',
        lesson: '第 1 讲',
        sourceUrl: url,
        day: DAY,
        contentProfile: 'short_action',
        durationSeconds: 180,
        frameCount: 60,
        frameLimitReached: true,
        packId
      });
      for (let index = 0; index < 60; index += 1) {
        fixture.store.saveCard({
          id: `backfill-seed-${String(index).padStart(2, '0')}`,
          day: DAY,
          created: `2026-12-28T10:${String(Math.floor(index / 60)).padStart(2, '0')}:${String(
            index % 60
          ).padStart(2, '0')}+08:00`,
          source: 'webview',
          track: 'distill',
          course: '补录课程',
          courseUrl: url,
          anchorSeconds: index,
          note: 'seed',
          width: 32,
          height: 18,
          png: makePng(index % 255, 20, 30),
          taskId: created.id,
          captureSource: 'video-canvas'
        });
      }
      let captureIndex = 0;
      const started = await fixture.service.startGapBackfill({
        taskId: created.id,
        gapStartSeconds: 60,
        gapEndSeconds: 90,
        captureFrame: async () => {
          const anchor = 60 + captureIndex * 5;
          captureIndex += 1;
          return {
            png: makePng(20 + captureIndex * 20, 100, 60),
            anchorSeconds: anchor,
            durationSeconds: 180,
            title: '补录课程',
            url,
            paused: false,
            captureSource: 'video-canvas' as const,
            playbackRate: 1,
            seeking: false,
            readyState: 4
          };
        }
      });
      expect(started.ok).toBe(true);
      await waitFor(
        () =>
          fixture.store.listAllWithMeta().filter((card) => card.taskId === created.id).length >
            60 && (fixture.tasks.getTask(created.id)?.frameCount ?? 0) > 60,
        8000,
        'new backfill frame'
      );
      const state = fixture.service.getAutoCaptureState();
      expect(state.capturedFrames).toBeGreaterThan(60);
      const taskDuring = fixture.tasks.getTask(created.id);
      expect(taskDuring?.frameCount).toBeGreaterThan(60);
      await fixture.service.stopWebDistill();
    } finally {
      await closeServiceFixture(fixture);
    }
  });

  it('masks scrolling subtitle bands and talking-head center motion, with low-motion cooldown backoff', () => {
    const basePng = PNG.sync.read(makeSlidePng());
    const subtitlePng = PNG.sync.read(makeSlidePng());
    fillRegion(subtitlePng, 0, 150, 320, 30, 20, 20, 20);
    const subtitleImage = PNG.sync.write(subtitlePng);
    const maskedSubtitle = evaluateFrameJump(
      signatureOf(makeSlidePng()),
      signatureOf(subtitleImage),
      {
        anchorSeconds: 20,
        prevCheckedAnchor: 19,
        lastCaptureAnchor: 0,
        contentProfile: 'slides',
        mode: 'scene'
      }
    );
    expect(maskedSubtitle.action).toBe('skip');
    const unmaskedSubtitle = evaluateFrameJump(
      signatureOf(makeSlidePng()),
      signatureOf(subtitleImage),
      {
        anchorSeconds: 20,
        prevCheckedAnchor: 19,
        lastCaptureAnchor: 0,
        contentProfile: 'slides',
        mode: 'scene',
        subtitleMaskEnabled: false
      }
    );
    expect(unmaskedSubtitle.action).toBe('capture');

    const facePng = PNG.sync.read(makeSlidePng());
    fillRegion(facePng, 108, 46, 104, 88, 30, 30, 30);
    const faceImage = PNG.sync.write(facePng);
    const maskedFace = evaluateFrameJump(signatureOf(makeSlidePng()), signatureOf(faceImage), {
      anchorSeconds: 20,
      prevCheckedAnchor: 19,
      lastCaptureAnchor: 0,
      contentProfile: 'talking_head',
      mode: 'scene'
    });
    expect(maskedFace.action).toBe('skip');
    const unmaskedFace = evaluateFrameJump(signatureOf(makeSlidePng()), signatureOf(faceImage), {
      anchorSeconds: 20,
      prevCheckedAnchor: 19,
      lastCaptureAnchor: 0,
      contentProfile: 'talking_head',
      mode: 'scene',
      centerMaskEnabled: false
    });
    expect(unmaskedFace.action).toBe('capture');

    // A face-motion-heavy frame is down-weighted only when the center changes
    // much more than the periphery, while a full slide change still triggers.
    const faceMetrics = compareVisualSignatures(
      signatureOf(makeSlidePng()),
      signatureOf(faceImage),
      {
        centerMaskEnabled: true
      }
    );
    expect(faceMetrics.weightedMad).toBeLessThan(
      compareVisualSignatures(signatureOf(makeSlidePng()), signatureOf(faceImage), {
        centerMaskEnabled: false
      }).weightedMad
    );
    const flipped = PNG.sync.read(makeSlidePng());
    fillRegion(flipped, 0, 0, 320, 180, 18, 24, 58);
    fillRegion(flipped, 20, 18, 280, 30, 244, 244, 244);
    const fullFlip = evaluateFrameJump(
      signatureOf(makeSlidePng()),
      signatureOf(PNG.sync.write(flipped)),
      {
        anchorSeconds: 20,
        prevCheckedAnchor: 19,
        lastCaptureAnchor: 0,
        contentProfile: 'talking_head',
        mode: 'scene'
      }
    );
    expect(fullFlip.action).toBe('capture');
    expect(basePng.width).toBe(320);
    expect(
      evaluateFrameJump(signatureOf(makeSlidePng()), signatureOf(makeSlidePng()), {
        anchorSeconds: 50,
        prevCheckedAnchor: 49,
        lastCaptureAnchor: 0,
        contentProfile: 'talking_head',
        mode: 'scene'
      })
    ).toMatchObject({ action: 'capture', reason: 'heartbeat' });

    const thresholds = { madThreshold: 7.5, blockThreshold: 0.12, dHashThreshold: 8 };
    const lowMetrics: FrameJumpMetrics = {
      weightedMad: 14,
      changedBlocks: 4,
      changedBlockRatio: 0.22,
      dHashDistance: 9
    };
    const strongMetrics: FrameJumpMetrics = {
      weightedMad: 95,
      changedBlocks: 18,
      changedBlockRatio: 0.8,
      dHashDistance: 30
    };
    let streak = 0;
    expect(lowMotionCooldownMultiplier(streak) * 1.2).toBeCloseTo(1.2);
    streak = nextLowMotionStreak(streak, lowMetrics, thresholds);
    expect(lowMotionCooldownMultiplier(streak) * 1.2).toBeCloseTo(1.8);
    streak = nextLowMotionStreak(streak, lowMetrics, thresholds);
    expect(lowMotionCooldownMultiplier(streak) * 1.2).toBeCloseTo(2.7);
    streak = nextLowMotionStreak(streak, strongMetrics, thresholds);
    expect(streak).toBe(0);
    expect(lowMotionCooldownMultiplier(streak) * 1.2).toBeCloseTo(1.2);
  });

  it('returns paused_skip before seek_backward during a paused rewind', () => {
    const base = signatureOf(makeSlidePng());
    const flipped = PNG.sync.read(makeSlidePng());
    fillRegion(flipped, 0, 0, 320, 180, 10, 20, 30);
    const decision = evaluateFrameJump(base, signatureOf(PNG.sync.write(flipped)), {
      anchorSeconds: 0,
      prevCheckedAnchor: 140,
      lastCaptureAnchor: 130,
      paused: true,
      mode: 'scene',
      sensitivity: 'medium'
    });
    expect(decision).toMatchObject({ action: 'skip', reason: 'paused_skip' });
  });
});
