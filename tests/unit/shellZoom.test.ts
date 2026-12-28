import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  WindowManager,
  type BoundsRect,
  type ViewLike,
  type WindowLike
} from '../../src/core/windowManager';
import { configPath, loadConfig, saveConfig } from '../../src/main/config';
import { createWebCapturePlugin, type WebContentsLike } from '../../src/plugins/web-capture';

let tmpRoot: string;

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-shell-zoom-unit-'));
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function makeView(): { view: ViewLike; bounds: () => BoundsRect | null } {
  let lastBounds: BoundsRect | null = null;
  return {
    view: {
      setBounds(next) {
        lastBounds = { ...next };
      },
      setVisible() {
        // visibility is not under test here
      },
      getBounds() {
        return lastBounds ? { ...lastBounds } : { x: 0, y: 0, width: 0, height: 0 };
      }
    },
    bounds: () => (lastBounds ? { ...lastBounds } : null)
  };
}

function makeWindow(width: number, height: number): WindowLike {
  return {
    getContentBounds: () => ({ width, height }),
    isDestroyed: () => false,
    isMinimized: () => false
  };
}

describe('WindowManager.setUiZoomFactor', () => {
  it('scales DOM rects from zoomed CSS pixels to DIP bounds at 1.25x and 0.8x', () => {
    const course = makeView();
    const manager = new WindowManager({
      window: makeWindow(1000, 700),
      courseView: course.view,
      selectorView: makeView().view,
      topbarHeight: 48,
      courseRatio: 0.58
    });

    manager.setCourseBounds({ x: 80, y: 60, width: 400, height: 300, visible: true });
    expect(course.bounds()).toEqual({ x: 80, y: 60, width: 400, height: 300 });

    manager.setUiZoomFactor(1.25);
    expect(manager.getUiZoomFactor()).toBe(1.25);
    expect(manager.getCourseBounds()).toEqual({ x: 100, y: 75, width: 500, height: 375 });
    expect(course.bounds()).toEqual({ x: 100, y: 75, width: 500, height: 375 });

    manager.setUiZoomFactor(0.8);
    expect(manager.getUiZoomFactor()).toBe(0.8);
    expect(manager.getCourseBounds()).toEqual({ x: 64, y: 48, width: 320, height: 240 });
    expect(course.bounds()).toEqual({ x: 64, y: 48, width: 320, height: 240 });

    manager.setUiZoomFactor(1);
    expect(manager.getCourseBounds()).toEqual({ x: 80, y: 60, width: 400, height: 300 });
  });

  it('clamps scaled DOM rects to the window content bounds', () => {
    const course = makeView();
    const manager = new WindowManager({
      window: makeWindow(1000, 700),
      courseView: course.view,
      selectorView: makeView().view
    });

    manager.setCourseBounds({ x: 700, y: 500, width: 400, height: 300, visible: true });
    manager.setUiZoomFactor(1.25);
    expect(course.bounds()).toEqual({ x: 875, y: 625, width: 125, height: 75 });

    manager.setCourseBounds({ x: 900, y: 600, width: 200, height: 200, visible: true });
    // Edges are rounded once after scaling, so a fully out-of-bounds rect
    // collapses to zero size at the content corner instead of a 1px sliver.
    expect(course.bounds()).toEqual({ x: 1000, y: 700, width: 0, height: 0 });

    manager.setCourseBounds({ x: 200, y: 100, width: 800, height: 600, visible: true });
    expect(course.bounds()).toEqual({ x: 250, y: 125, width: 750, height: 575 });
  });

  it.each([
    [0.75, { x: 8, y: 9, width: 83, height: 61 }],
    [1.25, { x: 13, y: 16, width: 138, height: 100 }],
    [1.5, { x: 16, y: 19, width: 165, height: 120 }],
    [1.6, { x: 17, y: 20, width: 176, height: 128 }]
  ])('rounds scaled edges once at %sx to avoid seam drift', (zoom, expected) => {
    const course = makeView();
    const manager = new WindowManager({
      window: makeWindow(1000, 700),
      courseView: course.view,
      selectorView: makeView().view
    });
    manager.setCourseBounds({ x: 10.4, y: 12.4, width: 110.4, height: 80.4, visible: true });
    manager.setUiZoomFactor(zoom);
    expect(course.bounds()).toEqual(expected);
  });

  it('clamps scaled edges at content boundaries including negative origins', () => {
    const course = makeView();
    const manager = new WindowManager({
      window: makeWindow(1000, 700),
      courseView: course.view,
      selectorView: makeView().view
    });
    manager.setUiZoomFactor(1.5);

    manager.setCourseBounds({ x: -10.4, y: -10.4, width: 30.4, height: 30.4, visible: true });
    expect(course.bounds()).toEqual({ x: 0, y: 0, width: 30, height: 30 });

    manager.setUiZoomFactor(1.25);
    manager.setCourseBounds({ x: 790, y: 550, width: 10, height: 10, visible: true });
    expect(course.bounds()).toEqual({ x: 988, y: 688, width: 12, height: 12 });

    manager.setCourseBounds({ x: 900, y: 600, width: 200, height: 200, visible: true });
    expect(manager.isCourseVisible()).toBe(false);
  });

  it('clamps the UI zoom factor to 0.5 - 3 and falls back to 1 for non-finite input', () => {
    const manager = new WindowManager({
      window: makeWindow(1000, 700),
      courseView: makeView().view,
      selectorView: makeView().view
    });

    manager.setUiZoomFactor(10);
    expect(manager.getUiZoomFactor()).toBe(3);
    manager.setUiZoomFactor(0.1);
    expect(manager.getUiZoomFactor()).toBe(0.5);
    manager.setUiZoomFactor(Number.NaN);
    expect(manager.getUiZoomFactor()).toBe(1);
  });
});

describe('config zoom persistence', () => {
  it('round-trips uiZoomFactor and courseZoomFactor to config.json', () => {
    const dir = path.join(tmpRoot, 'roundtrip');
    fs.mkdirSync(dir, { recursive: true });

    const saved = saveConfig(dir, { uiZoomFactor: 1.25, courseZoomFactor: 1.5 });
    expect(saved.uiZoomFactor).toBe(1.25);
    expect(saved.courseZoomFactor).toBe(1.5);

    const loaded = loadConfig(dir);
    expect(loaded.uiZoomFactor).toBe(1.25);
    expect(loaded.courseZoomFactor).toBe(1.5);
    expect(JSON.parse(fs.readFileSync(configPath(dir), 'utf8'))).toMatchObject({
      uiZoomFactor: 1.25,
      courseZoomFactor: 1.5
    });
  });

  it('clamps out-of-range zoom values and ignores non-numeric values', () => {
    const dir = path.join(tmpRoot, 'range');
    fs.mkdirSync(dir, { recursive: true });

    const saved = saveConfig(dir, { uiZoomFactor: 9, courseZoomFactor: 0.01 });
    expect(saved.uiZoomFactor).toBe(1.6);
    expect(saved.courseZoomFactor).toBe(0.5);
    expect(loadConfig(dir)).toMatchObject({ uiZoomFactor: 1.6, courseZoomFactor: 0.5 });

    fs.writeFileSync(
      configPath(dir),
      JSON.stringify({ uiZoomFactor: 0.1, courseZoomFactor: 99 }),
      'utf8'
    );
    expect(loadConfig(dir)).toEqual({ uiZoomFactor: 0.75, courseZoomFactor: 2.5 });

    fs.writeFileSync(
      configPath(dir),
      JSON.stringify({ uiZoomFactor: '1.2', courseZoomFactor: null }),
      'utf8'
    );
    expect(loadConfig(dir)).toEqual({});
  });

  it('keeps two-decimal precision for zoom factors', () => {
    const dir = path.join(tmpRoot, 'decimals');
    fs.mkdirSync(dir, { recursive: true });
    saveConfig(dir, { uiZoomFactor: 1.23456, courseZoomFactor: 1.98765 });
    expect(loadConfig(dir)).toEqual({ uiZoomFactor: 1.23, courseZoomFactor: 1.99 });
  });
});

interface FakeContents {
  wc: WebContentsLike;
  zoom: () => number;
  emit: (event: string, ...args: unknown[]) => void;
  scripts: () => string[];
  setScriptResult: (value: unknown) => void;
}

function fakeWebContents(initialUrl = 'https://example.test/course/1'): FakeContents {
  let zoomFactor = 1;
  let scriptResult: unknown = { ok: true };
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const scripts: string[] = [];
  const wc: WebContentsLike = {
    on(event, listener) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return undefined;
    },
    isDestroyed: () => false,
    getURL: () => initialUrl,
    getTitle: () => '示例课程',
    reload: () => undefined,
    insertCSS: async () => 'css-key',
    executeJavaScript: async (code) => {
      scripts.push(code);
      return scriptResult;
    },
    getZoomFactor: () => zoomFactor,
    setZoomFactor: (factor) => {
      zoomFactor = factor;
    }
  };
  return {
    wc,
    zoom: () => zoomFactor,
    emit: (event, ...args) => {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    },
    scripts: () => scripts,
    setScriptResult: (value) => {
      scriptResult = value;
    }
  };
}

function makePlugin(fake: FakeContents): ReturnType<typeof createWebCapturePlugin> {
  const plugin = createWebCapturePlugin({
    getWebContents: () => fake.wc,
    getSession: () => null,
    getExtensionDir: () => path.join(tmpRoot, 'missing-extension')
  });
  plugin.attach();
  return plugin;
}

describe('web-capture zoom and theater ops', () => {
  it('applies set-zoom / zoom-step / zoom-reset and reports state', async () => {
    const fake = fakeWebContents();
    const plugin = makePlugin(fake);

    expect(plugin.getBrowserNavState().zoomFactor).toBe(1);
    expect(plugin.getBrowserNavState().theaterActive).toBe(false);

    const setZoom = await plugin.runWebOp({ op: 'set-zoom', factor: 1.25 });
    expect(setZoom).toEqual({ ok: true, message: '网页缩放 125%' });
    expect(fake.zoom()).toBe(1.25);
    expect(plugin.getBrowserNavState().zoomFactor).toBe(1.25);

    const stepIn = await plugin.runWebOp({ op: 'zoom-step', delta: 0.1 });
    expect(stepIn).toEqual({ ok: true, message: '网页缩放 135%' });
    expect(fake.zoom()).toBe(1.35);
    expect(plugin.getBrowserNavState().zoomFactor).toBe(1.35);

    const stepOut = await plugin.runWebOp({ op: 'zoom-step', delta: -0.2 });
    expect(stepOut).toEqual({ ok: true, message: '网页缩放 115%' });
    expect(plugin.getBrowserNavState().zoomFactor).toBe(1.15);

    const reset = await plugin.runWebOp({ op: 'zoom-reset' });
    expect(reset).toEqual({ ok: true, message: '网页缩放 100%' });
    expect(fake.zoom()).toBe(1);
    expect(plugin.getBrowserNavState().zoomFactor).toBe(1);
  });

  it('clamps zoom factors to 0.5 - 2.5 and rejects invalid values', async () => {
    const fake = fakeWebContents();
    const plugin = makePlugin(fake);

    const tooSmall = await plugin.runWebOp({ op: 'set-zoom', factor: 0.1 });
    expect(tooSmall).toEqual({ ok: true, message: '网页缩放 50%' });
    expect(plugin.getBrowserNavState().zoomFactor).toBe(0.5);

    const tooBig = await plugin.runWebOp({ op: 'set-zoom', factor: 9 });
    expect(tooBig).toEqual({ ok: true, message: '网页缩放 250%' });
    expect(plugin.getBrowserNavState().zoomFactor).toBe(2.5);

    const invalidSet = await plugin.runWebOp({ op: 'set-zoom', factor: Number.NaN });
    expect(invalidSet.ok).toBe(false);
    const invalidStep = await plugin.runWebOp({ op: 'zoom-step', delta: 0 });
    expect(invalidStep.ok).toBe(false);
    expect(plugin.getBrowserNavState().zoomFactor).toBe(2.5);
  });

  it('enters and exits reversible theater mode, injecting and removing the style', async () => {
    const fake = fakeWebContents('https://www.bilibili.com/video/BV1test');
    const plugin = makePlugin(fake);

    const entered = await plugin.runWebOp({ op: 'toggle-theater' });
    expect(entered.ok).toBe(true);
    expect(plugin.getBrowserNavState().theaterActive).toBe(true);
    const enterScript = fake.scripts().at(-1) ?? '';
    expect(enterScript).toContain('__sdPickVideo');
    expect(enterScript).toContain('studydesk-theater-style');
    expect(enterScript).toContain('data-studydesk-theater');
    expect(enterScript).toContain('.bpx-player-container');
    expect(enterScript).toContain('.bilibili-player');
    expect(enterScript).toContain('.ux-video-player');
    expect(enterScript).toContain('object-fit: contain');
    expect(enterScript).toContain('100vw');
    expect(enterScript).toContain('100vh');
    expect(enterScript).toContain('2147483640');

    const exited = await plugin.runWebOp({ op: 'toggle-theater' });
    expect(exited.ok).toBe(true);
    expect(plugin.getBrowserNavState().theaterActive).toBe(false);
    const exitScript = fake.scripts().at(-1) ?? '';
    expect(exitScript).toContain('studydesk-theater-style');
    expect(exitScript).toContain('removeAttribute');
  });

  it('resets theaterActive on did-navigate and errors when no video exists', async () => {
    const fake = fakeWebContents('https://example.test/lesson/1');
    const plugin = makePlugin(fake);

    fake.setScriptResult({ ok: false, error: '当前页面未检测到视频播放器' });
    const missing = await plugin.runWebOp({ op: 'toggle-theater' });
    expect(missing).toEqual({ ok: false, error: '当前页面未检测到视频播放器' });
    expect(plugin.getBrowserNavState().theaterActive).toBe(false);

    fake.setScriptResult({ ok: true });
    expect((await plugin.runWebOp({ op: 'toggle-theater' })).ok).toBe(true);
    expect(plugin.getBrowserNavState().theaterActive).toBe(true);

    fake.emit('did-navigate', {}, 'https://example.test/lesson/2');
    expect(plugin.getBrowserNavState().theaterActive).toBe(false);
  });

  it('keeps the plugin zoom state in sync through setZoomFactor', () => {
    const fake = fakeWebContents();
    const plugin = makePlugin(fake);

    expect(plugin.setZoomFactor(1.4)).toBe(1.4);
    expect(fake.zoom()).toBe(1.4);
    expect(plugin.getBrowserNavState().zoomFactor).toBe(1.4);
    expect(plugin.setZoomFactor(9)).toBe(2.5);
    expect(plugin.getBrowserNavState().zoomFactor).toBe(2.5);
  });
});

class FakeNode {
  readonly attrs = new Map<string, string>();
  readonly children: FakeNode[] = [];
  readonly rect = { width: 0, height: 0 };
  tagName: string;
  className = '';
  id = '';
  textContent = '';
  readyState = 4;
  parentNode: FakeNode | null = null;
  parentElement: FakeNode | null = null;

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  appendChild(child: FakeNode): FakeNode {
    child.parentNode = this;
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeNode): FakeNode {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parentNode = null;
    child.parentElement = null;
    return child;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? (this.attrs.get(name) as string) : null;
  }

  getBoundingClientRect(): { width: number; height: number } {
    return this.rect;
  }

  contains(other: FakeNode | null): boolean {
    let node: FakeNode | null = other;
    while (node) {
      if (node === this) return true;
      node = node.parentNode;
    }
    return false;
  }

  matches(selector: string): boolean {
    if (selector.startsWith('.')) {
      return this.className.split(/\s+/).includes(selector.slice(1));
    }
    const attr = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(selector);
    if (!attr?.[1]) return false;
    if (!this.attrs.has(attr[1])) return false;
    return attr[2] === undefined ? true : this.attrs.get(attr[1]) === attr[2];
  }

  closest(selector: string): FakeNode | null {
    if (this.matches(selector)) return this;
    return this.parentElement ? this.parentElement.closest(selector) : null;
  }
}

function createFakeTheaterDom(withVideo: boolean): {
  document: Record<string, unknown>;
  video: FakeNode | null;
  container: FakeNode | null;
} {
  const html = new FakeNode('html');
  const head = new FakeNode('head');
  const body = new FakeNode('body');
  html.appendChild(head);
  html.appendChild(body);
  let video: FakeNode | null = null;
  let container: FakeNode | null = null;
  if (withVideo) {
    container = new FakeNode('div');
    container.className = 'bpx-player-container';
    video = new FakeNode('video');
    video.rect.width = 640;
    video.rect.height = 360;
    container.appendChild(video);
    body.appendChild(container);
  }
  const flatten = (node: FakeNode, out: FakeNode[]): void => {
    for (const child of node.children) {
      out.push(child);
      flatten(child, out);
    }
  };
  const allNodes = (): FakeNode[] => {
    const out: FakeNode[] = [html];
    flatten(html, out);
    return out;
  };
  const document = {
    head,
    body,
    documentElement: html,
    createElement: (tag: string) => new FakeNode(tag),
    getElementById: (id: string) => allNodes().find((node) => node.id === id) ?? null,
    querySelectorAll: (selector: string) =>
      selector === 'video'
        ? allNodes().filter((node) => node.tagName === 'VIDEO')
        : allNodes().filter((node) => node.matches(selector))
  };
  return { document, video, container };
}

type TheaterScriptFn = (doc: unknown) => { ok: boolean; error?: string };

function runTheaterScript(script: string): TheaterScriptFn {
  return new Function('document', `return ${script};`) as TheaterScriptFn;
}

describe('web-capture theater DOM script', () => {
  it('validates as JavaScript and flattens the player container reversibly', async () => {
    const fake = fakeWebContents('https://www.bilibili.com/video/BV1test');
    const plugin = makePlugin(fake);
    await plugin.runWebOp({ op: 'toggle-theater' });
    const enterScript = fake.scripts().at(-1) ?? '';
    await plugin.runWebOp({ op: 'toggle-theater' });
    const exitScript = fake.scripts().at(-1) ?? '';
    expect(() => new Function(enterScript)).not.toThrow();
    expect(() => new Function(exitScript)).not.toThrow();

    const dom = createFakeTheaterDom(true);
    const entered = runTheaterScript(enterScript)(dom.document);
    expect(entered).toEqual({ ok: true });
    const style = dom.document.getElementById as (id: string) => FakeNode | null;
    const injected = style('studydesk-theater-style');
    expect(injected?.tagName).toBe('STYLE');
    expect(injected?.textContent).toContain('overflow: hidden !important');
    expect(injected?.textContent).toContain('position: fixed !important');
    expect(injected?.textContent).toContain('object-fit: contain !important');
    expect(dom.container?.getAttribute('data-studydesk-theater')).toBe('1');
    expect(dom.video?.getAttribute('data-studydesk-theater')).toBeNull();

    const exited = runTheaterScript(exitScript)(dom.document);
    expect(exited).toEqual({ ok: true });
    expect(style('studydesk-theater-style')).toBeNull();
    expect(dom.container?.getAttribute('data-studydesk-theater')).toBeNull();
  });

  it('falls back to the video element and reports a missing player', async () => {
    const fake = fakeWebContents();
    const plugin = makePlugin(fake);
    await plugin.runWebOp({ op: 'toggle-theater' });
    const enterScript = fake.scripts().at(-1) ?? '';

    const dom = createFakeTheaterDom(true);
    if (dom.container) dom.container.className = 'video-box';
    const entered = runTheaterScript(enterScript)(dom.document);
    expect(entered).toEqual({ ok: true });
    expect(dom.video?.getAttribute('data-studydesk-theater')).toBe('1');

    const empty = createFakeTheaterDom(false);
    const missing = runTheaterScript(enterScript)(empty.document);
    expect(missing).toEqual({ ok: false, error: '当前页面未检测到视频播放器' });
  });
});
