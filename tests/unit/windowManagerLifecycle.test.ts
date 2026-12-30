import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  WindowManager,
  createModuleWindowRegistry,
  type BoundsRect,
  type ModuleWindowHandle,
  type ViewLike,
  type WindowLike
} from '../../src/core/windowManager';

function makeView(): ViewLike {
  let bounds: BoundsRect = { x: 0, y: 0, width: 0, height: 0 };
  return {
    setBounds: (next) => {
      bounds = { ...next };
    },
    setVisible: () => undefined,
    getBounds: () => bounds
  };
}

function makeMainWindow(options?: {
  minimized?: boolean;
  onFocus?: () => void;
  onRestore?: () => void;
  onSend?: (channel: string, ...args: unknown[]) => void;
}): WindowLike {
  return {
    getContentBounds: () => ({ width: 1000, height: 700 }),
    isDestroyed: () => false,
    isMinimized: () => options?.minimized === true,
    focus: () => options?.onFocus?.(),
    restore: () => options?.onRestore?.(),
    webContents: {
      isDestroyed: () => false,
      send: (channel, ...args) => options?.onSend?.(channel, ...args)
    }
  };
}

function makeModuleHandle(options?: {
  minimized?: boolean;
  onFocus?: () => void;
  onRestore?: () => void;
  onSend?: (channel: string, ...args: unknown[]) => void;
  onClose?: () => void;
}): ModuleWindowHandle & { emit: (event: string) => void; closed: () => boolean } {
  let destroyed = false;
  const listeners = new Map<string, Array<() => void>>();
  return {
    isDestroyed: () => destroyed,
    isMinimized: () => options?.minimized === true,
    focus: () => options?.onFocus?.(),
    restore: () => options?.onRestore?.(),
    on: (event, listener) => {
      const list = listeners.get(event) ?? [];
      list.push(listener as () => void);
      listeners.set(event, list);
    },
    close: () => {
      if (destroyed) return;
      destroyed = true;
      options?.onClose?.();
    },
    emit: (event) => {
      for (const listener of listeners.get(event) ?? []) listener();
    },
    closed: () => destroyed,
    webContents: {
      isDestroyed: () => destroyed,
      send: (channel, ...args) => options?.onSend?.(channel, ...args)
    }
  };
}

describe('WindowManager app-lifetime module registry (P1-05)', () => {
  it('keeps detached modules across main-window rebuilds and broadcasts exactly once', () => {
    const registry = createModuleWindowRegistry();
    const main1Messages: unknown[][] = [];
    const main2Messages: unknown[][] = [];
    const moduleMessages: unknown[][] = [];
    const focusCount = vi.fn();
    const createModuleWindow = vi.fn(() =>
      makeModuleHandle({
        onFocus: focusCount,
        onSend: (channel, ...args) => moduleMessages.push([channel, ...args])
      })
    );

    const manager1 = new WindowManager({
      window: makeMainWindow({
        onSend: (channel, ...args) => main1Messages.push([channel, ...args])
      }),
      courseView: makeView(),
      selectorView: makeView(),
      moduleWindows: registry,
      createModuleWindow
    });
    expect(manager1.openModuleWindow('pdf')).toEqual({
      ok: true,
      moduleId: 'pdf',
      detached: true
    });
    expect(createModuleWindow).toHaveBeenCalledTimes(1);

    // Main window closes while detached module windows remain available.
    manager1.dispose({ keepModuleWindows: true });
    expect(createModuleWindow.mock.results[0]?.value.closed()).toBe(false);
    // The shell is rebuilt
    // with a fresh manager over the SAME app-lifetime registry.
    const manager2 = new WindowManager({
      window: makeMainWindow({
        onSend: (channel, ...args) => main2Messages.push([channel, ...args])
      }),
      courseView: makeView(),
      selectorView: makeView(),
      moduleWindows: registry,
      createModuleWindow
    });
    expect(manager2.listModuleWindows()).toEqual(['pdf']);

    // Opening the same module reuses the live detached window.
    expect(manager2.openModuleWindow('pdf')).toEqual({
      ok: true,
      moduleId: 'pdf',
      detached: true
    });
    expect(createModuleWindow).toHaveBeenCalledTimes(1);
    expect(registry.size).toBe(1);
    expect(focusCount).toHaveBeenCalledTimes(2);

    expect(manager2.broadcast('state', { day: '2026-12-28' })).toBe(2);
    expect(main2Messages).toEqual([['state', { day: '2026-12-28' }]]);
    expect(main1Messages).toEqual([]);
    expect(moduleMessages).toEqual([['state', { day: '2026-12-28' }]]);

    // Closing the detached window cleans the shared registry (no ghost reuse).
    const handle = registry.get('pdf')!;
    handle.close?.();
    (handle as ModuleWindowHandle & { emit: (event: string) => void }).emit('closed');
    expect(manager2.listModuleWindows()).toEqual([]);
    expect(registry.size).toBe(0);

    manager2.dispose();
  });

  it('disposes every detached window through the app-lifetime registry', () => {
    const registry = createModuleWindowRegistry();
    const handles: Array<ReturnType<typeof makeModuleHandle>> = [];
    const manager = new WindowManager({
      window: makeMainWindow(),
      courseView: makeView(),
      selectorView: makeView(),
      moduleWindows: registry,
      createModuleWindow: () => {
        const handle = makeModuleHandle();
        handles.push(handle);
        return handle;
      }
    });
    manager.openModuleWindow('notes');
    manager.openModuleWindow('tasks');
    expect(handles).toHaveLength(2);
    manager.dispose();
    expect(handles.every((handle) => handle.closed())).toBe(true);
    expect(registry.size).toBe(0);
  });
});

describe('WindowManager silent focus guard (P2-01)', () => {
  it('never focuses or restores OS windows in silent mode', () => {
    const mainFocus = vi.fn();
    const mainRestore = vi.fn();
    const moduleFocus = vi.fn();
    const moduleRestore = vi.fn();
    const manager = new WindowManager({
      window: makeMainWindow({
        minimized: true,
        onFocus: mainFocus,
        onRestore: mainRestore
      }),
      courseView: makeView(),
      selectorView: makeView(),
      silent: true,
      createModuleWindow: () =>
        makeModuleHandle({
          minimized: true,
          onFocus: moduleFocus,
          onRestore: moduleRestore
        })
    });

    expect(manager.openModuleWindow('pdf')).toMatchObject({ ok: true, detached: true });
    expect(manager.openModuleWindow('pdf')).toMatchObject({ ok: true, detached: true });
    expect(manager.openModuleWindow('video')).toEqual({
      ok: true,
      moduleId: 'video',
      detached: false
    });
    expect(mainFocus).not.toHaveBeenCalled();
    expect(mainRestore).not.toHaveBeenCalled();
    expect(moduleFocus).not.toHaveBeenCalled();
    expect(moduleRestore).not.toHaveBeenCalled();
    manager.dispose();
  });

  it('keeps normal focus/restore behavior when silent mode is off', () => {
    const mainFocus = vi.fn();
    const mainRestore = vi.fn();
    const moduleFocus = vi.fn();
    const moduleRestore = vi.fn();
    const manager = new WindowManager({
      window: makeMainWindow({
        minimized: true,
        onFocus: mainFocus,
        onRestore: mainRestore
      }),
      courseView: makeView(),
      selectorView: makeView(),
      createModuleWindow: () =>
        makeModuleHandle({
          minimized: true,
          onFocus: moduleFocus,
          onRestore: moduleRestore
        })
    });
    manager.openModuleWindow('pdf');
    manager.openModuleWindow('video');
    expect(mainRestore).toHaveBeenCalledTimes(1);
    expect(mainFocus).toHaveBeenCalledTimes(1);
    expect(moduleRestore).toHaveBeenCalledTimes(1);
    expect(moduleFocus).toHaveBeenCalledTimes(1);
    manager.dispose();
  });
});

describe('pre-merge main process wiring', () => {
  const mainSource = fs.readFileSync('src/main/main.ts', 'utf8');
  const courseSource = fs.readFileSync('src/renderer/src/modules/VideoCourseModule.tsx', 'utf8');

  it('uses an app-lifetime module registry, silent guard and fallback broadcast in main', () => {
    expect(mainSource).toContain(
      'const moduleWindowRegistry: ModuleWindowRegistry = createModuleWindowRegistry();'
    );
    expect(mainSource).toContain('moduleWindows: moduleWindowRegistry');
    expect(mainSource).toContain('silent: SILENT_E2E');
    expect(mainSource).toContain('function broadcastFallback(');
    expect(mainSource).toContain('moduleWindowRegistry.values()');
  });

  it('keeps floating CSS viewport coordinates until the main process rounds edges', () => {
    expect(courseSource).toContain('x: rect.left');
    expect(courseSource).toContain('y: rect.top');
    expect(courseSource).not.toContain('Math.round(rect.left)');
    const boundsParser = mainSource.slice(
      mainSource.indexOf('function parseViewportBounds('),
      mainSource.indexOf('function ', mainSource.indexOf('function parseViewportBounds(') + 1)
    );
    expect(boundsParser).not.toContain('Math.round(x)');
    expect(boundsParser).not.toContain('Math.round(width)');
  });
});
