import { COURSE_RATIO, TOPBAR_HEIGHT } from '../shared/layout';
import { CORE_MODULES, type ModuleId, type ViewportBounds } from '../shared/modules';
import type { OpenModuleWindowResult } from '../shared/ipc';

export interface BoundsRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ViewLike {
  setBounds(bounds: BoundsRect): void;
  setVisible(visible: boolean): void;
  getBounds?(): BoundsRect;
  getVisible?(): boolean;
}

export interface MessageTargetLike {
  isDestroyed?(): boolean;
  send(channel: string, ...args: unknown[]): void;
}

export interface WindowLike {
  getContentBounds(): { width: number; height: number };
  isDestroyed?(): boolean;
  isMinimized?(): boolean;
  restore?(): void;
  focus?(): void;
  webContents?: MessageTargetLike;
}

export interface ModuleWindowHandle {
  isDestroyed(): boolean;
  focus(): void;
  isMinimized?(): boolean;
  restore?(): void;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  close?(): void;
  webContents?: MessageTargetLike;
}

export type ModuleWindowRegistry = Map<ModuleId, ModuleWindowHandle>;

/** Creates an app-lifetime detached-module registry (reused across main window rebuilds). */
export function createModuleWindowRegistry(): ModuleWindowRegistry {
  return new Map();
}

export interface WindowManagerOptions {
  window: WindowLike;
  courseView: ViewLike;
  selectorView: ViewLike;
  topbarHeight?: number;
  courseRatio?: number;
  /** Creates the detached `?module=<id>` BrowserWindow; injected by main. */
  createModuleWindow?: (moduleId: ModuleId) => ModuleWindowHandle | null;
  /** Optional user-visibility guard (e.g. settings `plugins.hiddenModules`). */
  isModuleVisible?: (moduleId: ModuleId) => boolean;
  /** App-lifetime registry shared by rebuilt WindowManagers. */
  moduleWindows?: ModuleWindowRegistry;
  /** Silent test mode: never call focus()/restore() on OS windows. */
  silent?: boolean;
}

const MIN_VISIBLE_SIDE = 8;

interface NativeViewCache {
  bounds: BoundsRect | null;
  visible: boolean | null;
}

function sameBounds(left: BoundsRect | null, right: BoundsRect): boolean {
  return (
    left !== null &&
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height
  );
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

function finiteOr(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * DOM-slot driven layout manager for the native `WebContentsView`s.
 *
 * The renderer reports the course slot's CSS rect via `ResizeObserver` +
 * `getBoundingClientRect()` (`course:set-bounds`). Until a visible DOM slot is
 * reported, the native view stays hidden instead of painting fallbackBounds
 * over modals or non-course pages.
 *
 * `visible: false` hides the native view entirely so DOM overlays, dialogs,
 * notes-focus / tasks-focus pages are never clipped by native content.
 */
export class WindowManager {
  private readonly window: WindowLike;
  private readonly courseView: ViewLike;
  private readonly selectorView: ViewLike;
  private readonly topbarHeight: number;
  private readonly courseRatio: number;
  private readonly createModuleWindow?: (moduleId: ModuleId) => ModuleWindowHandle | null;
  private readonly isModuleVisible?: (moduleId: ModuleId) => boolean;
  private readonly moduleWindows: ModuleWindowRegistry;
  private readonly silent: boolean;
  private domBounds: ViewportBounds | null = null;
  private effectiveBounds: BoundsRect;
  private selectionActive = false;
  private courseVisible = false;
  private uiZoomFactor = 1;
  private disposed = false;
  private readonly courseViewCache: NativeViewCache = { bounds: null, visible: null };
  private readonly selectorViewCache: NativeViewCache = { bounds: null, visible: null };

  constructor(options: WindowManagerOptions) {
    this.window = options.window;
    this.courseView = options.courseView;
    this.selectorView = options.selectorView;
    this.topbarHeight = options.topbarHeight ?? TOPBAR_HEIGHT;
    this.courseRatio = options.courseRatio ?? COURSE_RATIO;
    this.createModuleWindow = options.createModuleWindow;
    this.isModuleVisible = options.isModuleVisible;
    this.moduleWindows = options.moduleWindows ?? createModuleWindowRegistry();
    this.silent = options.silent === true;
    this.effectiveBounds = this.fallbackBounds();
    this.applyLayout();
  }

  /** Latest DOM slot rect -> native view position / visibility. */
  setCourseBounds(bounds: ViewportBounds): void {
    if (!bounds || typeof bounds !== 'object') return;
    const x = Number(bounds.x);
    const y = Number(bounds.y);
    const width = Number(bounds.width);
    const height = Number(bounds.height);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (!Number.isFinite(width) || !Number.isFinite(height)) return;
    this.domBounds = {
      x,
      y,
      width: Math.max(0, width),
      height: Math.max(0, height),
      visible: bounds.visible !== false
    };
    this.applyLayout();
  }

  /** Clears DOM slot knowledge (e.g. shell reload) and hides native views until re-reported. */
  resetDomBounds(): void {
    this.domBounds = null;
    this.effectiveBounds = this.fallbackBounds();
    this.applyLayout();
  }

  /** Re-applies layout (called on window resize; DOM bounds are re-clamped). */
  layout(): void {
    this.applyLayout();
  }

  setSelectionActive(active: boolean): void {
    const next = Boolean(active);
    if (next === this.selectionActive) return;
    this.selectionActive = next;
    this.applyLayout();
  }

  /**
   * Shell renderer zoom compensation. The renderer reports DOM slots in zoomed
   * CSS pixels (`getBoundingClientRect()`), while `WebContentsView.setBounds`
   * consumes unzoomed DIP coordinates, so every DOM rect is multiplied by this
   * factor before clamping to the window content bounds.
   */
  setUiZoomFactor(factor: number): void {
    const parsed = Number(factor);
    const next = Number.isFinite(parsed) ? clamp(parsed, 0.5, 3) : 1;
    if (next === this.uiZoomFactor) return;
    this.uiZoomFactor = next;
    this.applyLayout();
  }

  getUiZoomFactor(): number {
    return this.uiZoomFactor;
  }

  isSelectionActive(): boolean {
    return this.selectionActive;
  }

  hasDomBounds(): boolean {
    return this.domBounds !== null;
  }

  isCourseVisible(): boolean {
    return this.courseVisible;
  }

  getCourseBounds(): BoundsRect {
    return { ...this.effectiveBounds };
  }

  getDomBounds(): ViewportBounds | null {
    return this.domBounds ? { ...this.domBounds } : null;
  }

  listModuleWindows(): ModuleId[] {
    return [...this.moduleWindows.keys()].filter(
      (moduleId) => this.moduleWindows.get(moduleId)?.isDestroyed() !== true
    );
  }

  /**
   * Sends a read-only state payload (State / Cards / Toast) to the main window
   * and every live detached module window. Destroyed or mid-crash targets are
   * skipped so one bad window never blocks the rest (W02).
   *
   * Returns the number of windows that accepted the send.
   */
  broadcast(channel: string, payload?: unknown): number {
    if (this.disposed) return 0;
    let delivered = 0;
    const sendTo = (target: MessageTargetLike | null | undefined): void => {
      if (!target) return;
      try {
        if (target.isDestroyed?.() === true) return;
        if (payload === undefined) target.send(channel);
        else target.send(channel, payload);
        delivered += 1;
      } catch {
        // A destroyed or mid-crash window must not break other windows.
      }
    };
    sendTo(this.window.webContents);
    for (const handle of this.moduleWindows.values()) {
      try {
        if (handle.isDestroyed()) continue;
        sendTo(handle.webContents);
      } catch {
        // ignore
      }
    }
    return delivered;
  }

  /**
   * Opens a module in its own BrowserWindow (`index.html?module=<id>`), or
   * focuses the existing one. `video` stays in the main window because its
   * native `WebContentsView` cannot be held by two windows at once.
   */
  openModuleWindow(moduleId: ModuleId): OpenModuleWindowResult {
    const descriptor = CORE_MODULES.find((entry) => entry.id === moduleId);
    if (!descriptor) {
      return { ok: false, moduleId, detached: false, error: `未知模块：${String(moduleId)}` };
    }
    if (moduleId === 'video' || !descriptor.detachable) {
      this.focusMainWindow();
      return { ok: true, moduleId, detached: false };
    }
    if (!descriptor.available) {
      return {
        ok: false,
        moduleId,
        detached: false,
        error: `${descriptor.label} 插件位已预留，尚未开放`
      };
    }
    if (this.isModuleVisible && !this.isModuleVisible(moduleId)) {
      return {
        ok: false,
        moduleId,
        detached: false,
        error: `${descriptor.label} 已在设置中隐藏`
      };
    }
    const existing = this.moduleWindows.get(moduleId);
    if (existing && !existing.isDestroyed()) {
      this.focusModuleWindow(existing);
      return { ok: true, moduleId, detached: true };
    }
    if (!this.createModuleWindow) {
      return { ok: false, moduleId, detached: false, error: '独立窗口尚未就绪' };
    }
    try {
      const handle = this.createModuleWindow(moduleId);
      if (!handle) {
        return { ok: false, moduleId, detached: false, error: '独立窗口创建失败' };
      }
      this.moduleWindows.set(moduleId, handle);
      try {
        handle.on?.('closed', () => {
          if (this.moduleWindows.get(moduleId) === handle) this.moduleWindows.delete(moduleId);
        });
      } catch {
        // ignore
      }
      this.focusModuleWindow(handle);
      return { ok: true, moduleId, detached: true };
    } catch (error) {
      return {
        ok: false,
        moduleId,
        detached: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }

  closeModuleWindows(): void {
    for (const handle of this.moduleWindows.values()) {
      try {
        if (!handle.isDestroyed()) handle.close?.();
      } catch {
        // ignore
      }
    }
    this.moduleWindows.clear();
  }

  /** Closes one detached module window (e.g. after the module is hidden in Settings). */
  closeModuleWindow(moduleId: ModuleId): boolean {
    const handle = this.moduleWindows.get(moduleId);
    if (!handle) return false;
    this.moduleWindows.delete(moduleId);
    try {
      if (handle.isDestroyed()) return false;
      handle.close?.();
      return true;
    } catch {
      return false;
    }
  }

  dispose(options?: { keepModuleWindows?: boolean }): void {
    this.disposed = true;
    if (!options?.keepModuleWindows) this.closeModuleWindows();
  }

  private contentSize(): { width: number; height: number } {
    try {
      const bounds = this.window.getContentBounds();
      return {
        width: Math.max(1, finiteOr(bounds.width, 1)),
        height: Math.max(1, finiteOr(bounds.height, 1))
      };
    } catch {
      return { width: 1, height: 1 };
    }
  }

  private fallbackBounds(): BoundsRect {
    const { width, height } = this.contentSize();
    const leftWidth = Math.max(1, Math.round(width * this.courseRatio));
    return {
      x: 0,
      y: this.topbarHeight,
      width: leftWidth,
      height: Math.max(1, height - this.topbarHeight)
    };
  }

  private clampToContent(rect: ViewportBounds): BoundsRect {
    const { width, height } = this.contentSize();
    // Scale the four CSS edges first, then round once and derive width/height
    // from the rounded endpoints. Rounding x/y/width/height separately leaves
    // 1px seams at fractional zoom levels (1.25x/1.5x/1.6x).
    const rawLeft = rect.x;
    const rawTop = rect.y;
    const rawRight = rect.x + Math.max(0, rect.width);
    const rawBottom = rect.y + Math.max(0, rect.height);
    const left = clamp(Math.round(rawLeft), 0, width);
    const top = clamp(Math.round(rawTop), 0, height);
    const right = clamp(Math.round(rawRight), 0, width);
    const bottom = clamp(Math.round(rawBottom), 0, height);
    return {
      x: left,
      y: top,
      width: Math.max(0, right - left),
      height: Math.max(0, bottom - top)
    };
  }

  private scaleDomBounds(bounds: ViewportBounds): ViewportBounds {
    const zoom = this.uiZoomFactor;
    if (!Number.isFinite(zoom) || zoom === 1) return bounds;
    return {
      x: bounds.x * zoom,
      y: bounds.y * zoom,
      width: Math.max(0, bounds.width) * zoom,
      height: Math.max(0, bounds.height) * zoom,
      visible: bounds.visible
    };
  }

  /**
   * Applies bounds and visibility to one native view only when something
   * actually changed. Splitter drags and sidebar toggles report the same rect
   * through multiple paths (sync, rAF, ResizeObserver, window resize); this
   * keeps redundant native `setBounds` calls off the main thread (C07).
   * Visibility changes — especially hiding — are never skipped.
   */
  private applyNativeView(
    view: ViewLike,
    cache: NativeViewCache,
    rect: BoundsRect,
    visible: boolean
  ): void {
    const boundsChanged = !sameBounds(cache.bounds, rect);
    const visibilityChanged = cache.visible !== visible;
    if (!boundsChanged && !visibilityChanged) return;
    try {
      if (boundsChanged) {
        view.setBounds(rect);
        cache.bounds = { ...rect };
      }
      if (visibilityChanged) {
        view.setVisible(visible);
        cache.visible = visible;
      }
    } catch {
      // A destroyed view must not break layout for the rest of the app.
    }
  }

  private applyLayout(): void {
    if (this.disposed) return;
    try {
      if (this.window.isDestroyed?.() === true) return;
    } catch {
      return;
    }
    const rect = this.domBounds
      ? this.clampToContent(this.scaleDomBounds(this.domBounds))
      : { ...this.effectiveBounds };
    this.effectiveBounds = rect;
    const visible = this.domBounds
      ? this.domBounds.visible && rect.width >= MIN_VISIBLE_SIDE && rect.height >= MIN_VISIBLE_SIDE
      : false;
    this.courseVisible = visible;
    this.applyNativeView(this.courseView, this.courseViewCache, rect, visible);
    this.applyNativeView(
      this.selectorView,
      this.selectorViewCache,
      rect,
      visible && this.selectionActive
    );
  }

  private focusMainWindow(): void {
    if (this.silent) return;
    try {
      if (this.window.isDestroyed?.() === true) return;
      if (this.window.isMinimized?.() === true) this.window.restore?.();
      this.window.focus?.();
    } catch {
      // ignore
    }
  }

  private focusModuleWindow(handle: ModuleWindowHandle): void {
    if (this.silent) return;
    try {
      if (handle.isDestroyed()) return;
      if (handle.isMinimized?.() === true) handle.restore?.();
      handle.focus();
    } catch {
      // ignore
    }
  }
}
