import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const noop = (): void => undefined;
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/studydesk-v07-mock',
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

import {
  WindowManager,
  type ModuleWindowHandle,
  type ViewLike,
  type WindowLike
} from '../../src/core/windowManager';
import {
  AUDIO_GRAB_TIMEOUT_MS,
  AudioGrabGate,
  LESSON_DRAIN_TIMEOUT_MS,
  PLAYBACK_PROBE,
  QUIT_DISPOSE_TIMEOUT_MS,
  VIDEO_FRAME_PROBE,
  applyAudioStateReport,
  isDistillExtensionCapture,
  isMainWindowSender,
  isSelectionSender,
  isSelectionSnapshotStale,
  mapAudioTimeToCourseSeconds,
  mapTranscriptToCourseTimeline,
  normalizeAudioSubmitSegments,
  normalizeCardDeleteRequest,
  parseSettingsTestRequest,
  planCardDelete,
  planLessonBrowseDay,
  planStudyDaySelection,
  pngPixelSize,
  resolveExtensionAudioWindow,
  runGracefulShutdown,
  shouldPassKeyToWebPage,
  shouldTranscribeExtensionAudio
} from '../../src/main/main';
import {
  buildMcpServerSnippet,
  isDemoReady,
  resolveDemoDir,
  resolveNodeBinary
} from '../../src/main/pathEnv';
import {
  INPUT_STATE_CONSOLE_PREFIX,
  THEATER_STATE_CONSOLE_PREFIX,
  VIDEO_PICKER_FN,
  buildInputWatcherScript,
  cookieSetDetails,
  createWebCapturePlugin,
  extractConsoleMessage,
  normalizeCookieItem,
  parseInputStateMessage,
  resolveAnnotationDay,
  theaterCleanupScript,
  validateCookieForImport,
  type CookieSetDetailsLike,
  type WebContentsLike
} from '../../src/plugins/web-capture';
import type { PluginKernelContext } from '../../src/core/contracts';
import type { AudioState } from '../../src/shared/ipc';
import type { WebAnnotation } from '../../src/shared/webOps';

let tmpRoot: string;

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-v07-shell-'));
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function makeView(): ViewLike {
  return {
    setBounds: () => undefined,
    setVisible: () => undefined,
    getBounds: () => ({ x: 0, y: 0, width: 0, height: 0 }),
    getVisible: () => false
  };
}

type SentMessage = [string, ...unknown[]];

function makeMessageTarget(options: { destroyed?: () => boolean; throwOnSend?: boolean } = {}): {
  sent: SentMessage[];
  webContents: {
    isDestroyed: () => boolean;
    send: (channel: string, ...args: unknown[]) => void;
  };
} {
  const sent: SentMessage[] = [];
  return {
    sent,
    webContents: {
      isDestroyed: () => options.destroyed?.() ?? false,
      send: (channel, ...args) => {
        if (options.throwOnSend) throw new Error('renderer gone');
        sent.push([channel, ...args]);
      }
    }
  };
}

describe('WindowManager.broadcast (W02)', () => {
  function makeManager(): {
    manager: WindowManager;
    main: ReturnType<typeof makeMessageTarget>;
    modules: Map<string, ReturnType<typeof makeMessageTarget>>;
    destroyed: Set<string>;
  } {
    const main = makeMessageTarget();
    const modules = new Map<string, ReturnType<typeof makeMessageTarget>>();
    const destroyed = new Set<string>();
    const manager = new WindowManager({
      window: {
        getContentBounds: () => ({ width: 1000, height: 700 }),
        isDestroyed: () => false,
        webContents: main.webContents
      } satisfies WindowLike,
      courseView: makeView(),
      selectorView: makeView(),
      createModuleWindow: (moduleId) => {
        const target = makeMessageTarget({ destroyed: () => destroyed.has(moduleId) });
        modules.set(moduleId, target);
        const handle: ModuleWindowHandle = {
          isDestroyed: () => destroyed.has(moduleId),
          focus: () => undefined,
          on: () => undefined,
          webContents: target.webContents
        };
        return handle;
      }
    });
    return { manager, main, modules, destroyed };
  }

  it('delivers read-only state to the main window and every live module window', () => {
    const { manager, main, modules, destroyed } = makeManager();
    expect(manager.openModuleWindow('notes').detached).toBe(true);
    expect(manager.openModuleWindow('tasks').detached).toBe(true);

    const payload = { day: '2026-12-25', cards: [1, 2] };
    expect(manager.broadcast('state', payload)).toBe(3);
    expect(main.sent).toEqual([['state', payload]]);
    expect(modules.get('notes')?.sent).toEqual([['state', payload]]);
    expect(modules.get('tasks')?.sent).toEqual([['state', payload]]);

    destroyed.add('tasks');
    expect(manager.broadcast('toast')).toBe(2);
    expect(main.sent[1]).toEqual(['toast']);
    expect(modules.get('tasks')?.sent).toHaveLength(1);
    expect(modules.get('notes')?.sent[1]).toEqual(['toast']);
    manager.dispose();
  });

  it('skips a destroyed or throwing target without blocking the rest', () => {
    const main = makeMessageTarget({ throwOnSend: true });
    let mainDestroyed = false;
    const moduleSent: SentMessage[] = [];
    const manager = new WindowManager({
      window: {
        getContentBounds: () => ({ width: 1000, height: 700 }),
        isDestroyed: () => mainDestroyed,
        webContents: main.webContents
      },
      courseView: makeView(),
      selectorView: makeView(),
      createModuleWindow: () => ({
        isDestroyed: () => false,
        focus: () => undefined,
        webContents: {
          isDestroyed: () => false,
          send: (channel, ...args) => moduleSent.push([channel, ...args])
        }
      })
    });
    manager.openModuleWindow('notes');
    expect(manager.broadcast('cards', { day: '2026-12-25' })).toBe(1);
    expect(moduleSent).toEqual([['cards', { day: '2026-12-25' }]]);

    mainDestroyed = true;
    expect(manager.broadcast('state', 1)).toBe(1);
    manager.dispose();
    expect(manager.broadcast('state', 1)).toBe(0);
  });
});

interface FakeRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface FakeVideo {
  paused: boolean;
  currentTime: number;
  readyState: number;
  isConnected: boolean;
  __studydeskViewportOffset?: { x: number; y: number };
  getBoundingClientRect(): FakeRect;
}

function makeVideo(init: {
  left?: number;
  top?: number;
  width?: number;
  height?: number;
  paused?: boolean;
  currentTime?: number;
  readyState?: number;
}): FakeVideo {
  return {
    paused: init.paused ?? true,
    currentTime: init.currentTime ?? 0,
    readyState: init.readyState ?? 4,
    isConnected: true,
    getBoundingClientRect: () => ({
      left: init.left ?? 0,
      top: init.top ?? 0,
      width: init.width ?? 640,
      height: init.height ?? 360
    })
  };
}

function makeDoc(videos: unknown[], elements: unknown[] = []): Record<string, unknown> {
  return {
    querySelectorAll: (selector: string): unknown[] => {
      if (selector === 'video') return videos;
      if (selector === '*') return elements;
      return [];
    }
  };
}

function makeWindowState(): Record<string, unknown> & {
  innerWidth: number;
  innerHeight: number;
} {
  return { innerWidth: 1280, innerHeight: 720 };
}

type PickerFactory = (doc: unknown, win: unknown) => () => FakeVideo | null;

function compilePicker(): PickerFactory {
  return new Function(
    'document',
    'window',
    `${VIDEO_PICKER_FN}; return __sdPickVideo;`
  ) as PickerFactory;
}

describe('unified video picker (B01/B02)', () => {
  it('prefers the playing visible lesson over a larger paused ad', () => {
    const ad = makeVideo({ width: 1000, height: 600, paused: true, currentTime: 0, readyState: 4 });
    const lesson = makeVideo({
      left: 100,
      top: 40,
      width: 640,
      height: 360,
      paused: false,
      currentTime: 42,
      readyState: 4
    });
    const win = makeWindowState();
    const pick = compilePicker()(makeDoc([ad, lesson]), win);
    expect(pick()).toBe(lesson);
    expect(win.__studydeskActiveVideo).toBe(lesson);
  });

  it('requires a positive viewport intersection and prefers visible over off-screen playing', () => {
    const offscreenPlaying = makeVideo({
      left: -4000,
      top: 0,
      width: 640,
      height: 360,
      paused: false,
      currentTime: 30
    });
    const visiblePaused = makeVideo({
      left: 0,
      top: 0,
      width: 320,
      height: 180,
      paused: true,
      currentTime: 10,
      readyState: 1
    });
    const pick = compilePicker()(makeDoc([offscreenPlaying, visiblePaused]), makeWindowState());
    expect(pick()).toBe(visiblePaused);
  });

  it('recurses into open shadow roots and same-origin iframes', () => {
    const shadowVideo = makeVideo({ paused: false, currentTime: 12 });
    const shadowHost = { tagName: 'DIV', shadowRoot: makeDoc([shadowVideo]) };
    const shadowPick = compilePicker()(makeDoc([], [shadowHost]), makeWindowState());
    expect(shadowPick()).toBe(shadowVideo);

    const iframeVideo = makeVideo({ paused: false, currentTime: 20 });
    const iframe = {
      tagName: 'IFRAME',
      clientLeft: 0,
      clientTop: 0,
      getBoundingClientRect: () => ({ left: 100, top: 50, width: 800, height: 450 }),
      contentDocument: makeDoc([iframeVideo])
    };
    const iframePick = compilePicker()(makeDoc([], [iframe]), makeWindowState());
    expect(iframePick()).toBe(iframeVideo);
    expect(iframeVideo.__studydeskViewportOffset).toEqual({ x: 100, y: 50 });
  });

  it('ignores cross-origin iframes without throwing and locks the active video', () => {
    const crossOrigin = {
      tagName: 'IFRAME',
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 450 }),
      get contentDocument(): Document {
        throw new Error('Blocked a frame with origin');
      }
    };
    const emptyPick = compilePicker()(makeDoc([], [crossOrigin]), makeWindowState());
    expect(emptyPick()).toBeNull();

    const lesson = makeVideo({ paused: false, currentTime: 15, width: 640, height: 360 });
    const win = makeWindowState();
    const pick = compilePicker()(makeDoc([lesson]), win);
    expect(pick()).toBe(lesson);

    // A larger autoplaying ad appears later: the locked lesson keeps control.
    const ad = makeVideo({ width: 1000, height: 600, paused: false, currentTime: 5 });
    win.__studydeskActiveVideo = lesson;
    const repick = compilePicker()(makeDoc([ad, lesson]), win);
    expect(repick()).toBe(lesson);

    // SPA replaces the player: the lock is re-evaluated from the live DOM.
    const replacedPick = compilePicker()(makeDoc([ad]), win);
    expect(replacedPick()).toBe(ad);
    expect(win.__studydeskActiveVideo).toBe(ad);

    // A locked paused preview must yield once a real lesson starts playing.
    const preview = makeVideo({ paused: true, currentTime: 0, width: 480, height: 270 });
    win.__studydeskActiveVideo = preview;
    const startingLesson = makeVideo({ paused: false, currentTime: 3, width: 640, height: 360 });
    expect(compilePicker()(makeDoc([preview, startingLesson]), win)()).toBe(startingLesson);
  });

  it('shares the picker with PLAYBACK_PROBE and VIDEO_FRAME_PROBE', () => {
    expect(PLAYBACK_PROBE).toContain('__sdPickVideo');
    expect(PLAYBACK_PROBE).toContain('__studydeskInputState');
    expect(PLAYBACK_PROBE).toContain('inputStateKnown');
    expect(VIDEO_FRAME_PROBE).toContain('__sdPickVideo');
    expect(VIDEO_FRAME_PROBE).toContain('__studydeskViewportOffset');
    expect(() => new Function(PLAYBACK_PROBE)).not.toThrow();
    expect(() => new Function(VIDEO_FRAME_PROBE)).not.toThrow();
  });
});

interface ListenerMap {
  [event: string]: Array<(...args: unknown[]) => void>;
}

function runInputWatcher(): {
  state: { editable: boolean; composing: boolean; known: boolean };
  logs: string[];
  fire: (event: string) => void;
  doc: { activeElement: unknown };
} {
  const listeners: ListenerMap = {};
  const logs: string[] = [];
  const doc = {
    activeElement: null as unknown,
    addEventListener: (event: string, listener: (...args: unknown[]) => void): void => {
      (listeners[event] ??= []).push(listener);
    },
    querySelectorAll: (): unknown[] => [],
    __studydeskInputHooked: false
  };
  const win: Record<string, unknown> = {};
  const consoleObj = { debug: (message: string) => logs.push(message) };
  const run = new Function(
    'window',
    'document',
    'console',
    `return ${buildInputWatcherScript()};`
  ) as (window: unknown, document: unknown, consoleObj: unknown) => boolean;
  expect(run(win, doc, consoleObj)).toBe(true);
  return {
    state: win.__studydeskInputState as { editable: boolean; composing: boolean; known: boolean },
    logs,
    fire: (event) => {
      for (const listener of listeners[event] ?? []) listener();
    },
    doc
  };
}

describe('input state watcher and IME gating (B05)', () => {
  it('installs focus/composition listeners and reports state through console immediately', () => {
    const script = buildInputWatcherScript();
    expect(script).toContain('focusin');
    expect(script).toContain('focusout');
    expect(script).toContain('compositionstart');
    expect(script).toContain('compositionend');
    expect(() => new Function(script)).not.toThrow();

    const watcher = runInputWatcher();
    expect(watcher.state).toEqual({ editable: false, composing: false, known: true });
    expect(watcher.logs.at(-1)?.startsWith(INPUT_STATE_CONSOLE_PREFIX)).toBe(true);
    expect(parseInputStateMessage(watcher.logs.at(-1) ?? '')).toEqual({
      editable: false,
      composing: false,
      known: true
    });

    watcher.doc.activeElement = { tagName: 'TEXTAREA' };
    watcher.fire('focusin');
    expect(watcher.state.editable).toBe(true);

    watcher.doc.activeElement = { tagName: 'DIV', isContentEditable: true };
    watcher.fire('focusin');
    expect(watcher.state.editable).toBe(true);

    watcher.doc.activeElement = { tagName: 'DIV' };
    watcher.fire('focusout');
    expect(watcher.state.editable).toBe(false);

    watcher.fire('compositionstart');
    expect(watcher.state).toMatchObject({ composing: true, editable: true });
    watcher.fire('compositionend');
    expect(watcher.state.composing).toBe(false);
  });

  it('parses both console-message signatures and ignores unrelated messages', () => {
    const payload = `${INPUT_STATE_CONSOLE_PREFIX}${JSON.stringify({
      editable: true,
      composing: false,
      known: true
    })}`;
    expect(extractConsoleMessage([{ message: payload }])).toBe(payload);
    expect(extractConsoleMessage([{}, 2, payload, 10, 'page.ts'])).toBe(payload);
    expect(extractConsoleMessage([{}, 2, 42])).toBeNull();
    expect(parseInputStateMessage('plain console log')).toBeNull();
    expect(parseInputStateMessage(`${INPUT_STATE_CONSOLE_PREFIX}{broken`)).toBeNull();
  });

  it('passes keys through while focus is unknown, editable, or composing', () => {
    const unknown = { editable: false, composing: false, known: false };
    const editable = { editable: true, composing: false, known: true };
    const composing = { editable: false, composing: true, known: true };
    const idle = { editable: false, composing: false, known: true };
    expect(shouldPassKeyToWebPage({}, unknown)).toBe(true);
    expect(shouldPassKeyToWebPage({}, editable)).toBe(true);
    expect(shouldPassKeyToWebPage({}, composing)).toBe(true);
    expect(shouldPassKeyToWebPage({ isComposing: true }, idle)).toBe(true);
    expect(shouldPassKeyToWebPage({ isComposing: false }, idle)).toBe(false);
  });
});

interface FakeWebContents extends WebContentsLike {
  emit: (event: string, ...args: unknown[]) => void;
  scripts: string[];
  setScriptResult: (value: unknown) => void;
}

function fakeWebContents(url = 'https://www.bilibili.com/video/BV1test'): FakeWebContents {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const scripts: string[] = [];
  let scriptResult: unknown = { ok: true };
  const wc: FakeWebContents = {
    on(event, listener) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return undefined;
    },
    isDestroyed: () => false,
    getURL: () => url,
    getTitle: () => '示例课程',
    reload: () => undefined,
    insertCSS: async () => 'css-key',
    executeJavaScript: async (code) => {
      scripts.push(code);
      return scriptResult;
    },
    emit: (event, ...args) => {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    },
    scripts: () => scripts,
    setScriptResult: (value) => {
      scriptResult = value;
    }
  };
  return wc;
}

function theaterCleanup(marked: { connected: boolean; rects: number } | null): {
  active: boolean;
  styleRemoved: boolean;
} {
  let styleRemoved = false;
  const style = {
    parentNode: {
      removeChild: () => {
        styleRemoved = true;
      }
    }
  };
  const markedNode = marked
    ? {
        isConnected: marked.connected,
        getClientRects: () => new Array<unknown>(marked.rects).fill({}),
        removeAttribute: () => undefined
      }
    : null;
  const doc = {
    getElementById: (id: string) => (id === 'studydesk-theater-style' ? style : null),
    querySelectorAll: () => (markedNode ? [markedNode] : [])
  };
  const run = new Function('document', `return ${theaterCleanupScript()};`) as (
    document: unknown
  ) => { active: boolean };
  const result = run(doc);
  return { active: result.active, styleRemoved };
}

describe('theater mode recovery (B04)', () => {
  it('keeps the style while the marked player is alive and removes it once detached', () => {
    expect(theaterCleanup({ connected: true, rects: 1 })).toEqual({
      active: true,
      styleRemoved: false
    });
    expect(theaterCleanup({ connected: true, rects: 0 })).toEqual({
      active: false,
      styleRemoved: true
    });
    expect(theaterCleanup({ connected: false, rects: 1 })).toEqual({
      active: false,
      styleRemoved: true
    });
    expect(theaterCleanup(null)).toEqual({ active: false, styleRemoved: true });
  });

  it('clears theaterActive on SPA navigation cleanup and on the page console signal', async () => {
    const wc = fakeWebContents();
    const plugin = createWebCapturePlugin({
      getWebContents: () => wc,
      getSession: () => null,
      getExtensionDir: () => path.join(tmpRoot, 'missing-extension')
    });
    plugin.attach();
    wc.setScriptResult({ ok: true });
    await plugin.runWebOp({ op: 'toggle-theater' });
    expect(plugin.getBrowserNavState().theaterActive).toBe(true);
    const enterScript = wc.scripts().at(-1) ?? '';
    expect(enterScript).toContain('MutationObserver');
    expect(enterScript).toContain('__studydeskTheaterObserver');

    wc.setScriptResult({ active: false });
    const scriptsBeforeNavigation = wc.scripts().length;
    wc.emit('did-navigate-in-page', {}, 'https://www.bilibili.com/video/BV1test?p=2');
    await new Promise((resolve) => setTimeout(resolve, 0));
    const navigationScripts = wc.scripts().slice(scriptsBeforeNavigation);
    expect(navigationScripts).toEqual(
      expect.arrayContaining([
        expect.stringContaining('studydesk-theater-style'),
        expect.stringContaining('__studydeskRateController')
      ])
    );
    expect(plugin.getBrowserNavState().theaterActive).toBe(false);

    // Re-enter, then let the detached-node watcher announce itself.
    wc.setScriptResult({ ok: true });
    await plugin.runWebOp({ op: 'toggle-theater' });
    expect(plugin.getBrowserNavState().theaterActive).toBe(true);
    wc.emit('console-message', { message: `${THEATER_STATE_CONSOLE_PREFIX}inactive` });
    expect(plugin.getBrowserNavState().theaterActive).toBe(false);
  });
});

describe('cookie import hardening (E09)', () => {
  it('preserves hostOnly, skips partitioned cookies, and validates prefixes / SameSite', () => {
    const hostOnly = normalizeCookieItem({
      name: '__Host-sid',
      value: 'v',
      domain: 'example.com',
      path: '/',
      secure: true,
      httpOnly: true,
      hostOnly: true,
      sameSite: 'no_restriction'
    });
    expect(hostOnly).toMatchObject({
      name: '__Host-sid',
      domain: 'example.com',
      hostOnly: true,
      secure: true,
      httpOnly: true
    });
    expect(hostOnly && validateCookieForImport(hostOnly)).toEqual({ ok: true });

    const partitioned = normalizeCookieItem({
      name: 'sid',
      value: 'v',
      domain: 'example.com',
      path: '/',
      secure: true,
      hostOnly: true,
      partitionKey: { topLevelSite: 'https://example.com' }
    });
    expect(partitioned?.partitionKey).toEqual({
      topLevelSite: 'https://example.com',
      hasCrossSiteAncestor: undefined
    });
    expect(partitioned && validateCookieForImport(partitioned)).toEqual({
      ok: false,
      reason: 'partitioned-cookie'
    });

    const base = {
      name: '__Host-bad',
      value: 'v',
      domain: 'example.com',
      path: '/sub',
      secure: true,
      hostOnly: true
    };
    expect(validateCookieForImport(base).ok).toBe(false);
    expect(validateCookieForImport({ ...base, path: '/' }).ok).toBe(true);
    expect(validateCookieForImport({ ...base, path: '/', secure: false }).ok).toBe(false);
    expect(
      validateCookieForImport({ ...base, name: '__Secure-x', path: '/', secure: false }).ok
    ).toBe(false);
    expect(
      validateCookieForImport({
        name: 'casual',
        value: 'v',
        domain: 'example.com',
        path: '/',
        secure: false,
        sameSite: 'no_restriction'
      }).ok
    ).toBe(false);
  });

  it('omits the domain attribute for host-only cookies and imports with exact skip counts', async () => {
    const pageUrl = new URL('https://example.com/course/1');
    const hostCookie = {
      name: 'sid',
      value: '1',
      domain: 'example.com',
      path: '/',
      secure: true,
      hostOnly: true,
      sameSite: 'no_restriction'
    };
    const hostDetails = cookieSetDetails(hostCookie, pageUrl);
    expect(hostDetails.url).toBe('https://example.com/');
    expect('domain' in hostDetails).toBe(false);
    expect(hostDetails.sameSite).toBe('no_restriction');

    const domainDetails = cookieSetDetails(
      {
        name: 'pref',
        value: '2',
        domain: '.example.com',
        path: '/',
        secure: true,
        hostOnly: false
      },
      pageUrl
    );
    expect(domainDetails.domain).toBe('.example.com');

    const setCalls: CookieSetDetailsLike[] = [];
    const plugin = createWebCapturePlugin({
      getWebContents: () => null,
      getSession: () => ({
        cookies: {
          get: async () => [],
          set: async (details) => {
            setCalls.push(details);
          }
        }
      }),
      getExtensionDir: () => path.join(tmpRoot, 'missing-extension')
    });
    const result = await plugin.importCookies({
      source: 'chrome-extension',
      origin: 'https://example.com',
      url: 'https://example.com/course/1',
      cookies: [
        hostCookie,
        {
          name: 'pref',
          value: '2',
          domain: '.example.com',
          path: '/',
          secure: true,
          hostOnly: false
        },
        {
          name: '__Host-bad',
          value: '3',
          domain: 'example.com',
          path: '/sub',
          secure: true,
          hostOnly: true
        },
        {
          name: 'partitioned',
          value: '4',
          domain: 'example.com',
          path: '/',
          secure: true,
          hostOnly: true,
          partitionKey: { topLevelSite: 'https://example.com' }
        }
      ]
    });
    expect(result).toMatchObject({ ok: true, imported: 2, skipped: 2, domain: 'example.com' });
    expect(setCalls).toHaveLength(2);
    expect('domain' in (setCalls[0] ?? {})).toBe(false);
    expect(setCalls[1]?.domain).toBe('.example.com');
  });
});

describe('annotation study-day is computed server-side from createdAt (D02/D11)', () => {
  it('applies the 05:00 rollover to createdAt at 23:59, 00:01, 04:59 and 05:00', () => {
    expect(resolveAnnotationDay(new Date(2026, 11, 26, 23, 59), 'fallback')).toBe('2026-12-26');
    expect(resolveAnnotationDay(new Date(2026, 11, 27, 0, 1), 'fallback')).toBe('2026-12-26');
    expect(resolveAnnotationDay(new Date(2026, 11, 27, 4, 59), 'fallback')).toBe('2026-12-26');
    expect(resolveAnnotationDay(new Date(2026, 11, 27, 5, 0), 'fallback')).toBe('2026-12-27');
    expect(resolveAnnotationDay('not-a-date', 'fallback')).toBe('fallback');
    expect(resolveAnnotationDay(undefined, 'fallback')).toBe('fallback');
  });

  it('ignores a client natural-day value when createdAt crosses midnight', () => {
    let capturedDay = '';
    const plugin = createWebCapturePlugin({
      getWebContents: () => null,
      getSession: () => null,
      getExtensionDir: () => tmpRoot
    });
    const ctx = {
      annotations: {
        addAnnotation: (input: Record<string, unknown>): WebAnnotation => {
          capturedDay = String(input.day ?? '');
          return {
            id: String(input.id ?? 'mark_1'),
            day: capturedDay,
            url: String(input.url ?? ''),
            course: String(input.course ?? ''),
            kind: 'highlight',
            quote: String(input.quote ?? ''),
            comment: String(input.comment ?? ''),
            selector: String(input.selector ?? ''),
            color: 'amber',
            anchorSeconds: null,
            createdAt: String(input.createdAt ?? new Date().toISOString())
          };
        }
      },
      events: { emit: () => undefined },
      routes: { registerRoute: () => undefined },
      getDay: () => '2026-12-25',
      log: () => undefined
    } as unknown as PluginKernelContext;
    plugin.init(ctx);

    const createdAt = new Date(2026, 11, 27, 0, 1).toISOString();
    const outcome = plugin.addAnnotationFromExtension({
      url: 'https://example.com/lesson/1',
      quote: '跨午夜批注',
      day: '2026-12-27',
      createdAt
    });
    expect('annotation' in outcome).toBe(true);
    expect(capturedDay).toBe('2026-12-26');

    plugin.addAnnotationFromExtension({
      url: 'https://example.com/lesson/1',
      quote: '无时间戳走捕获日',
      day: '2020-01-01'
    });
    expect(capturedDay).toBe('2026-12-25');
  });
});

describe('manual A timeline mapping (A01)', () => {
  it('maps 30s at 3x onto a 90s continuous window in window-relative seconds (R4)', () => {
    const timeline = mapTranscriptToCourseTimeline(
      [
        { time: 0, text: '第一句' },
        { time: 10, text: '第二句' },
        { time: 29, text: '第三句' }
      ],
      [
        {
          videoStartSeconds: 90,
          videoEndSeconds: 180,
          playbackRate: 3,
          durationSeconds: 30,
          wavOffsetSeconds: 0
        }
      ],
      { playbackBeforeCurrentTime: 180, durationSeconds: 30 }
    );
    // R4/M14: continuous window stores seconds relative to audioWindowStart,
    // so exporters add the 90s anchor exactly once (90 + 30 = 120, etc.).
    expect(timeline.segments).toEqual([
      { time: 0, text: '第一句' },
      { time: 30, text: '第二句' },
      { time: 87, text: '第三句' }
    ]);
    expect(timeline.audioWindowStart).toBe(90);
    expect(timeline.audioDurationSeconds).toBe(90);
    expect(timeline.transcriptTimeBase).toBe('window_relative');
  });

  it('maps a seek/jump multi-segment recording onto absolute course seconds (R4)', () => {
    const segments = normalizeAudioSubmitSegments({
      durationSeconds: 30,
      segments: [
        {
          videoStartSeconds: 100,
          videoEndSeconds: 124,
          playbackRate: 2,
          durationSeconds: 12,
          wavOffsetSeconds: 0
        },
        {
          videoStartSeconds: 200,
          videoEndSeconds: 218,
          playbackRate: 1,
          durationSeconds: 18,
          wavOffsetSeconds: 12
        }
      ]
    });
    expect(segments).toHaveLength(2);
    const timeline = mapTranscriptToCourseTimeline(
      [
        { time: 0, text: 'a' },
        { time: 6, text: 'b' },
        { time: 12, text: 'c' },
        { time: 30, text: 'd' }
      ],
      segments,
      { playbackBeforeCurrentTime: 300, durationSeconds: 30 }
    );
    expect(timeline.segments.map((segment) => segment.time)).toEqual([100, 112, 200, 218]);
    // A jump cannot be described by one window anchor: store absolute seconds
    // and a null anchor so exporters never add an offset a second time.
    expect(timeline.audioWindowStart).toBeNull();
    expect(timeline.audioDurationSeconds).toBe(118);
    expect(timeline.transcriptTimeBase).toBe('course_absolute');

    expect(mapAudioTimeToCourseSeconds(6, segments)).toBe(112);
    expect(mapAudioTimeToCourseSeconds(999, segments)).toBe(218);
  });

  it('derives a single segment from top-level pacing fields and keeps the legacy fallback', () => {
    const segments = normalizeAudioSubmitSegments({
      videoStartSeconds: 60,
      playbackRate: 3,
      durationSeconds: 30
    });
    expect(segments).toEqual([
      {
        videoStartSeconds: 60,
        videoEndSeconds: 150,
        playbackRate: 3,
        durationSeconds: 30,
        wavOffsetSeconds: 0
      }
    ]);
    const legacy = mapTranscriptToCourseTimeline([{ time: 5, text: '旧路径' }], [], {
      playbackBeforeCurrentTime: 120,
      durationSeconds: 30
    });
    expect(legacy.segments).toEqual([{ time: 5, text: '旧路径' }]);
    expect(legacy.audioWindowStart).toBe(90);
    expect(legacy.audioDurationSeconds).toBe(30);
    expect(legacy.transcriptTimeBase).toBe('window_relative');
  });
});

describe('extension capture wiring helpers (E01/E03/E07/A12)', () => {
  it('weights extension audio windows from startedAtSeconds (E03)', () => {
    expect(
      resolveExtensionAudioWindow({
        anchorSeconds: 150,
        durationSeconds: null,
        startedAtSeconds: 120,
        endedAtSeconds: 150
      })
    ).toEqual({ audioWindowStart: 120, audioDurationSeconds: 30, videoSpanSeconds: 30 });
    expect(resolveExtensionAudioWindow({ anchorSeconds: 150, durationSeconds: 30 })).toEqual({
      audioWindowStart: 120,
      audioDurationSeconds: 30,
      videoSpanSeconds: null
    });
    expect(
      resolveExtensionAudioWindow({
        anchorSeconds: 150,
        durationSeconds: 30,
        startedAtSeconds: 120
      })
    ).toEqual({ audioWindowStart: 120, audioDurationSeconds: 30, videoSpanSeconds: null });
  });

  it('does not let partial captions block audio ASR (E07)', () => {
    expect(shouldTranscribeExtensionAudio({ hasCaptions: false })).toBe(true);
    expect(
      shouldTranscribeExtensionAudio({
        hasCaptions: true,
        captionsTruncated: true,
        captionCoverageSeconds: 115,
        audioDurationSeconds: 120
      })
    ).toBe(true);
    expect(
      shouldTranscribeExtensionAudio({
        hasCaptions: true,
        captionCoverageSeconds: 3,
        audioDurationSeconds: 120
      })
    ).toBe(true);
    expect(
      shouldTranscribeExtensionAudio({
        hasCaptions: true,
        captionCoverageSeconds: 115,
        audioDurationSeconds: 120
      })
    ).toBe(false);
    expect(
      shouldTranscribeExtensionAudio({
        hasCaptions: true,
        captionCoverageSeconds: 0,
        audioDurationSeconds: 120
      })
    ).toBe(true);
    expect(
      shouldTranscribeExtensionAudio({
        hasCaptions: true,
        captionCoverageSeconds: 100,
        audioDurationSeconds: null
      })
    ).toBe(true);
  });

  it('separates distill extension captures from manual ones (E01)', () => {
    expect(isDistillExtensionCapture({ track: 'distill' })).toBe(true);
    expect(isDistillExtensionCapture({ autoDistill: true })).toBe(true);
    expect(isDistillExtensionCapture({ track: 'manual' })).toBe(false);
    expect(isDistillExtensionCapture({})).toBe(false);
  });

  it('rejects detached audio reports and flips listening off while stalled (W01/A12)', () => {
    const previous: AudioState = {
      listening: true,
      grabbing: false,
      grabbingCardId: null,
      lastError: null,
      ringSeconds: 30,
      transcriber: 'whisper',
      transcriberDetail: 'detail'
    };
    const detached = applyAudioStateReport(previous, {
      listening: false,
      ringSeconds: 0,
      ownerWindow: 'detached',
      lastError: 'detached window'
    });
    expect(detached.accepted).toBe(false);
    expect(detached.state).toBe(previous);

    const stalled = applyAudioStateReport(previous, {
      listening: true,
      ringSeconds: 12,
      stalled: true
    });
    expect(stalled.accepted).toBe(true);
    expect(stalled.stalled).toBe(true);
    expect(stalled.state.listening).toBe(false);
    expect(stalled.state.lastError).toContain('音频采集已暂停');

    const healthy = applyAudioStateReport(stalled.state, { listening: true, ringSeconds: 20 });
    expect(healthy.state.listening).toBe(true);
    expect(healthy.state.ringSeconds).toBe(20);
    expect(healthy.state.lastError).toBeNull();
  });

  it('only trusts the main workbench and selector senders', () => {
    const main = { id: 'main' };
    const selector = { id: 'selector' };
    const detached = { id: 'detached' };
    expect(isMainWindowSender(main, main)).toBe(true);
    expect(isMainWindowSender(detached, main)).toBe(false);
    expect(isMainWindowSender(main, undefined)).toBe(false);
    expect(isSelectionSender(selector, main, selector)).toBe(true);
    expect(isSelectionSender(main, main, selector)).toBe(true);
    expect(isSelectionSender(detached, main, selector)).toBe(false);
  });
});

describe('audio grab request gate (W06)', () => {
  const playback = {
    found: true,
    currentTime: 42,
    duration: 600,
    paused: false,
    error: null
  };

  it('auto-unlocks after 15s and reports the timed-out request', () => {
    vi.useFakeTimers();
    try {
      const timedOut: string[] = [];
      const gate = new AudioGrabGate({
        now: () => 1000,
        onTimeout: (context) => timedOut.push(context.requestId)
      });
      expect(AUDIO_GRAB_TIMEOUT_MS).toBe(15000);
      const context = gate.start('card-1', 'req-1', playback);
      expect(context.startedAt).toBe(1000);
      expect(gate.isGrabbing()).toBe(true);
      vi.advanceTimersByTime(14999);
      expect(gate.isGrabbing()).toBe(true);
      vi.advanceTimersByTime(1);
      expect(gate.isGrabbing()).toBe(false);
      expect(timedOut).toEqual(['req-1']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never lets a late submit unlock a newer request', () => {
    const gate = new AudioGrabGate({ timeoutMs: 60_000 });
    const first = gate.start('card-1', 'req-1', playback);
    expect(gate.accepts('req-1', 'card-1')).toBe(true);
    expect(gate.accepts('req-2', 'card-1')).toBe(false);
    expect(gate.accepts(undefined, 'card-1')).toBe(true);
    expect(gate.accepts('req-1', 'card-2')).toBe(false);

    const second = gate.start('card-1', 'req-2', playback);
    expect(gate.current).toBe(second);
    expect(gate.finish(first)).toBe(false);
    expect(gate.current).toBe(second);
    expect(gate.accepts('req-1', 'card-1')).toBe(false);
    expect(gate.accepts('req-2', 'card-1')).toBe(true);

    expect(gate.finish(second)).toBe(true);
    expect(gate.current).toBeNull();
    expect(gate.accepts('req-2', 'card-1')).toBe(false);

    const third = gate.start('card-1', 'req-3', playback);
    expect(gate.cancel()).toBe(third);
    expect(gate.cancel()).toBeNull();
    gate.dispose();
  });
});

describe('graceful shutdown (W07)', () => {
  it('stops intake, waits for dispose, closes stores, then exits once', async () => {
    const order: string[] = [];
    let exits = 0;
    const result = await runGracefulShutdown({
      stopAccepting: () => order.push('stop'),
      dispose: async () => {
        order.push('dispose-start');
        await Promise.resolve();
        order.push('dispose-end');
      },
      closeStores: () => order.push('close'),
      exit: () => {
        exits += 1;
        order.push('exit');
      },
      timeoutMs: 500
    });
    expect(result.timedOut).toBe(false);
    expect(order).toEqual(['stop', 'dispose-start', 'dispose-end', 'close', 'exit']);
    expect(exits).toBe(1);
    expect(QUIT_DISPOSE_TIMEOUT_MS).toBe(6000);
  });

  it('bounded wait: a hung dispose still closes stores and exits after the timeout', async () => {
    const order: string[] = [];
    const started = Date.now();
    const result = await runGracefulShutdown({
      stopAccepting: () => order.push('stop'),
      dispose: () => new Promise<void>(() => undefined),
      closeStores: () => order.push('close'),
      exit: () => order.push('exit'),
      timeoutMs: 20
    });
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(15);
    expect(order).toEqual(['stop', 'close', 'exit']);
  });

  it('still closes stores and exits when dispose rejects or store closing throws', async () => {
    const logs: string[] = [];
    const order: string[] = [];
    const result = await runGracefulShutdown({
      stopAccepting: () => undefined,
      dispose: async () => {
        throw new Error('dispose exploded');
      },
      closeStores: () => {
        order.push('close');
        throw new Error('store busy');
      },
      exit: () => order.push('exit'),
      timeoutMs: 200,
      log: (type) => logs.push(type)
    });
    expect(result.timedOut).toBe(false);
    expect(order).toEqual(['close', 'exit']);
    expect(logs).toContain('shutdown-dispose-error');
    expect(logs).toContain('shutdown-close-stores-error');
  });
});

describe('day separation, delete flow, settings test request (D01/D13/P13)', () => {
  it('moves only the browse filter when viewing a historical day (D01)', () => {
    expect(planStudyDaySelection('2026-12-24', '2026-12-25')).toEqual({
      selectedDay: '2026-12-24',
      followingToday: false
    });
    expect(planStudyDaySelection('bogus', '2026-12-25')).toEqual({
      selectedDay: '2026-12-25',
      followingToday: true
    });
    expect(planLessonBrowseDay('2026-12-24', '2026-12-25')).toEqual({
      selectedDay: '2026-12-24',
      followingToday: false
    });
    expect(planLessonBrowseDay('2026-12-25', '2026-12-25')).toEqual({
      selectedDay: '2026-12-25',
      followingToday: true
    });
  });

  it('normalizes delete payloads and protects referenced cards (D13)', () => {
    expect(normalizeCardDeleteRequest('card-1')).toEqual({ cardId: 'card-1', options: {} });
    expect(normalizeCardDeleteRequest({ cardId: 'card-1', force: true, archive: false })).toEqual({
      cardId: 'card-1',
      options: { force: true }
    });
    expect(normalizeCardDeleteRequest({ cardId: 'card-1', archive: true })).toEqual({
      cardId: 'card-1',
      options: { archive: true }
    });
    expect(normalizeCardDeleteRequest(null)).toEqual({ cardId: '', options: {} });

    expect(planCardDelete({ references: [], options: {}, archiveAvailable: true })).toEqual({
      action: 'delete'
    });
    expect(
      planCardDelete({ references: ['notes/a.md'], options: {}, archiveAvailable: true })
    ).toEqual({ action: 'confirm', referencedByNotes: ['notes/a.md'] });
    expect(
      planCardDelete({
        references: ['notes/a.md'],
        options: { force: true },
        archiveAvailable: true
      })
    ).toEqual({ action: 'delete' });
    expect(
      planCardDelete({
        references: ['notes/a.md'],
        options: { archive: true },
        archiveAvailable: true
      })
    ).toEqual({ action: 'archive' });
    expect(
      planCardDelete({ references: [], options: { archive: true }, archiveAvailable: false })
    ).toEqual({ action: 'archiveUnavailable' });
  });

  it('accepts both endpoint-test request shapes and forwards the draft (P13)', () => {
    expect(parseSettingsTestRequest('asr')).toEqual({ kind: 'asr' });
    expect(parseSettingsTestRequest({ kind: 'llm', draft: { baseUrl: 'https://x.test' } })).toEqual(
      {
        kind: 'llm',
        draft: { baseUrl: 'https://x.test' }
      }
    );
    expect(parseSettingsTestRequest({ kind: 'embedding', draft: 'invalid' })).toEqual({
      kind: 'embedding'
    });
    expect(parseSettingsTestRequest({ kind: 'nope' })).toBeNull();
    expect(parseSettingsTestRequest(undefined)).toBeNull();
  });
});

describe('selection snapshot invalidation (W03)', () => {
  it('invalidates the frozen snapshot on navigation or view generation change', () => {
    const meta = { courseUrl: 'https://example.com/lesson/1', viewGeneration: 3 };
    expect(isSelectionSnapshotStale(meta, { url: meta.courseUrl, viewGeneration: 3 })).toBe(false);
    expect(isSelectionSnapshotStale(meta, { url: meta.courseUrl, viewGeneration: 4 })).toBe(true);
    expect(
      isSelectionSnapshotStale(meta, { url: 'https://example.com/lesson/2', viewGeneration: 3 })
    ).toBe(true);
    expect(
      isSelectionSnapshotStale(
        { courseUrl: '', viewGeneration: 3 },
        {
          url: 'file:///start',
          viewGeneration: 3
        }
      )
    ).toBe(false);
    expect(isSelectionSnapshotStale(null, { url: '', viewGeneration: 0 })).toBe(true);
  });
});

describe('PNG pixel-size diagnostics (W03)', () => {
  it('reads device-pixel dimensions from the PNG IHDR header', () => {
    const header = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
    header.writeUInt32BE(1280, 16);
    header.writeUInt32BE(720, 20);
    expect(pngPixelSize(header)).toEqual({ width: 1280, height: 720 });
    expect(pngPixelSize(Buffer.from('not a png'))).toBeNull();
  });
});

describe('pathEnv node binary + demo readiness (M05/M06)', () => {
  it('resolves the real node binary with explicit env, npm, nvm and PATH precedence', () => {
    const explicit = path.join(tmpRoot, 'explicit', 'node');
    const npm = path.join(tmpRoot, 'npm', 'node');
    const fromPath = path.join(tmpRoot, 'pathbin', 'node');
    const existsSet = new Set([explicit, npm, fromPath]);
    const exists = (candidate: string): boolean => existsSet.has(candidate);

    expect(
      resolveNodeBinary({
        env: {
          STUDYDESK_NODE_PATH: explicit,
          npm_node_execpath: npm,
          PATH: path.dirname(fromPath)
        },
        platform: 'darwin',
        homeDir: tmpRoot,
        exists
      })
    ).toBe(explicit);
    expect(
      resolveNodeBinary({
        env: { npm_node_execpath: npm, PATH: path.dirname(fromPath) },
        platform: 'darwin',
        homeDir: tmpRoot,
        exists
      })
    ).toBe(npm);
    expect(
      resolveNodeBinary({
        env: { PATH: path.dirname(fromPath) },
        platform: 'darwin',
        homeDir: tmpRoot,
        exists
      })
    ).toBe(fromPath);
    expect(
      resolveNodeBinary({
        env: { PATH: '/nope' },
        platform: 'darwin',
        homeDir: tmpRoot,
        exists: () => false
      })
    ).toBeNull();
  });

  it('prefers the newest nvm node directory when PATH has no node', () => {
    const nvmDir = path.join(tmpRoot, 'nvm');
    const oldBin = path.join(nvmDir, 'versions', 'node', 'v20.0.0', 'bin');
    const newBin = path.join(nvmDir, 'versions', 'node', 'v22.10.0', 'bin');
    fs.mkdirSync(oldBin, { recursive: true });
    fs.mkdirSync(newBin, { recursive: true });
    const resolved = resolveNodeBinary({
      env: { NVM_DIR: nvmDir, PATH: '' },
      platform: 'darwin',
      homeDir: tmpRoot,
      exists: (candidate) =>
        candidate === path.join(newBin, 'node') || candidate === path.join(oldBin, 'node')
    });
    expect(resolved).toBe(path.join(newBin, 'node'));
  });

  it('reports demo readiness and builds MCP snippets with the resolved binary', () => {
    const appRoot = path.join(tmpRoot, 'app');
    fs.mkdirSync(path.join(appRoot, '.demo', 'studydesk', 'store'), { recursive: true });
    expect(resolveDemoDir(appRoot, {})).toBe(path.join(appRoot, '.demo', 'studydesk'));
    expect(isDemoReady({ appRoot, env: {} })).toBe(false);
    fs.writeFileSync(path.join(appRoot, '.demo', 'studydesk', 'store', 'studydesk.db'), 'demo');
    expect(isDemoReady({ appRoot, env: {} })).toBe(true);

    const packagedRoot = path.join(tmpRoot, 'packaged-app');
    fs.mkdirSync(packagedRoot, { recursive: true });
    expect(isDemoReady({ appRoot: packagedRoot, env: {} })).toBe(false);
    fs.mkdirSync(path.join(packagedRoot, 'tests', 'fixtures', 'vault-sample'), { recursive: true });
    expect(isDemoReady({ appRoot: packagedRoot, env: {} })).toBe(false);
    const demoModuleDir = path.join(packagedRoot, 'dist', 'entities', 'vpm');
    fs.mkdirSync(demoModuleDir, { recursive: true });
    fs.writeFileSync(path.join(demoModuleDir, 'demoPack.js'), 'exports.seedDemoPack = () => {};\n');
    expect(isDemoReady({ appRoot: packagedRoot, env: {} })).toBe(true);

    const snippet = buildMcpServerSnippet({
      command: '/opt/homebrew/bin/node',
      scriptPath: '/app/scripts/mcp.mjs',
      extraArgs: ['--demo']
    });
    expect(JSON.parse(snippet)).toEqual({
      mcpServers: {
        studiedesk: {
          command: '/opt/homebrew/bin/node',
          args: ['/app/scripts/mcp.mjs', '--demo']
        }
      }
    });
  });
});

describe('drain timeout constants (Round 1 P0-2)', () => {
  it('uses bounded 1800ms waits for lesson switch / stop audio drain', () => {
    expect(LESSON_DRAIN_TIMEOUT_MS).toBe(1800);
  });
});
