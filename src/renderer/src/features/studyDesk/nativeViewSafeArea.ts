export interface SafeAreaRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface NativeViewSafeAreaInput {
  nativeViewVisible: boolean;
  activeModule: string;
  splitMode: 'horizontal' | 'vertical';
  courseRect: SafeAreaRect | null;
  notesPaneRect: SafeAreaRect | null;
  sidebarRect: SafeAreaRect | null;
  viewport: { width: number; height: number };
  topbarHeight?: number;
}

export type ToastSafeAnchor = 'default' | 'notes-right' | 'notes-bottom' | 'sidebar' | 'topbar';
export type ZoomHudSafeAnchor = 'default' | 'notes-top' | 'topbar';

export interface ToastSafePlacement {
  anchor: ToastSafeAnchor;
  maxWidth: number;
  top?: number;
  right?: number;
  bottom?: number;
  left?: number;
  maxHeight?: number;
  compact: boolean;
  translateXCenter?: boolean;
}

export interface ZoomHudSafePlacement {
  anchor: ZoomHudSafeAnchor;
  top: number;
  right: number;
  maxWidth: number;
  compact: boolean;
}

export interface SafeAreaCssVars {
  '--native-view-left': string;
  '--native-view-top': string;
  '--native-view-right': string;
  '--native-view-bottom': string;
  '--notes-pane-left': string;
  '--notes-pane-width': string;
  '--notes-pane-height': string;
  '--safe-sidebar-width': string;
  '--safe-sidebar-right': string;
  '--toast-max-width': string;
}

export interface NativeViewSafeAreaLayout {
  active: boolean;
  toast: ToastSafePlacement;
  zoomHud: ZoomHudSafePlacement;
  cssVars: SafeAreaCssVars;
}

const DEFAULT_TOPBAR_HEIGHT = 44;
const TOAST_DEFAULT_MAX_WIDTH = 360;
const TOAST_DEFAULT_INSET = 18;
const SAFE_EDGE_PAD = 12;

export function toSafeAreaRect(rect: {
  left: number;
  top: number;
  width: number;
  height: number;
  right?: number;
  bottom?: number;
}): SafeAreaRect | null {
  const left = Math.round(Number(rect.left) || 0);
  const top = Math.round(Number(rect.top) || 0);
  const width = Math.max(0, Math.round(Number(rect.width) || 0));
  const height = Math.max(0, Math.round(Number(rect.height) || 0));
  if (width <= 0 || height <= 0) return null;
  const right = Number.isFinite(rect.right) ? Math.round(Number(rect.right)) : left + width;
  const bottom = Number.isFinite(rect.bottom) ? Math.round(Number(rect.bottom)) : top + height;
  return { left, top, right, bottom, width, height };
}

export function sameSafeAreaRect(a: SafeAreaRect | null, b: SafeAreaRect | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height;
}

export function rectsIntersect(a: SafeAreaRect, b: SafeAreaRect): boolean {
  if (a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return false;
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

/**
 * Computes safe anchors and max widths for non-fullscreen DOM overlays so they
 * never overlap the native Electron `WebContentsView` (which paints above DOM z-index)
 * and never force hiding the video stream.
 */
export function computeNativeViewSafeArea(
  input: NativeViewSafeAreaInput
): NativeViewSafeAreaLayout {
  const vw = Math.max(1, Math.round(input.viewport.width || 1));
  const vh = Math.max(1, Math.round(input.viewport.height || 1));
  const topbarHeight = Math.max(32, Math.round(input.topbarHeight ?? DEFAULT_TOPBAR_HEIGHT));
  const course = input.nativeViewVisible ? input.courseRect : null;
  const notes = input.notesPaneRect;
  const sidebar = input.sidebarRect;

  const isCourseSurface =
    input.nativeViewVisible &&
    (input.activeModule === 'workbench' || input.activeModule === 'video');

  let toast: ToastSafePlacement = {
    anchor: 'default',
    right: TOAST_DEFAULT_INSET,
    bottom: TOAST_DEFAULT_INSET,
    maxWidth: TOAST_DEFAULT_MAX_WIDTH,
    compact: false
  };
  let zoomHud: ZoomHudSafePlacement = {
    anchor: 'default',
    top: topbarHeight + 14,
    right: TOAST_DEFAULT_INSET,
    maxWidth: 260,
    compact: false
  };

  if (isCourseSurface) {
    if (
      input.activeModule === 'workbench' &&
      input.splitMode === 'horizontal' &&
      notes &&
      notes.width >= 140
    ) {
      const rightGap = Math.max(8, vw - notes.right + SAFE_EDGE_PAD);
      const bottomGap = Math.max(10, vh - notes.bottom + SAFE_EDGE_PAD);
      const maxWidth = Math.max(116, Math.min(TOAST_DEFAULT_MAX_WIDTH, Math.floor(notes.width - 28)));
      toast = {
        anchor: 'notes-right',
        right: rightGap,
        bottom: bottomGap,
        maxWidth,
        compact: false
      };
      // Position ZoomHud cleanly below the notes toolbar inside the right pane.
      zoomHud = {
        anchor: 'notes-top',
        top: Math.max(topbarHeight + 8, Math.min(vh - 44, notes.top + 48)),
        right: rightGap,
        maxWidth: Math.max(116, Math.min(240, Math.floor(notes.width - 24))),
        compact: false
      };
    } else if (
      input.activeModule === 'workbench' &&
      input.splitMode === 'vertical' &&
      notes &&
      notes.height >= 90
    ) {
      const rightGap = Math.max(10, vw - notes.right + 14);
      const bottomGap = Math.max(10, vh - notes.bottom + 12);
      const maxWidth = Math.max(160, Math.min(TOAST_DEFAULT_MAX_WIDTH, Math.floor(notes.width - 28)));
      toast = {
        anchor: 'notes-bottom',
        right: rightGap,
        bottom: bottomGap,
        maxWidth,
        maxHeight: Math.max(44, notes.height - 20),
        compact: false
      };
      // In vertical split the video occupies the top full width; place ZoomHud inside the topbar band.
      zoomHud = {
        anchor: 'topbar',
        top: Math.max(6, Math.round((topbarHeight - 26) / 2)),
        right: Math.min(Math.max(160, Math.round(vw * 0.22)), 200),
        maxWidth: Math.max(120, Math.min(220, Math.floor(vw - 340))),
        compact: true
      };
    } else if (sidebar && sidebar.width >= 120) {
      const maxWidth = Math.max(
        96,
        Math.min(TOAST_DEFAULT_MAX_WIDTH, Math.floor(sidebar.width - 24))
      );
      toast = {
        anchor: 'sidebar',
        left: Math.max(6, sidebar.left + 12),
        // Stay above the footer settings button so it remains unobstructed.
        bottom: Math.max(14, vh - sidebar.bottom + 54),
        maxWidth,
        maxHeight: Math.max(48, sidebar.height - 160),
        compact: false
      };
      zoomHud = {
        anchor: 'topbar',
        top: Math.max(6, Math.round((topbarHeight - 26) / 2)),
        right: 132,
        maxWidth: Math.max(120, Math.min(220, Math.floor(vw - 320))),
        compact: true
      };
    } else {
      // Media focus with collapsed sidebar: fall back to a compact topbar band above the native view.
      const maxWidth = Math.max(140, Math.min(TOAST_DEFAULT_MAX_WIDTH, Math.floor(vw - 290)));
      toast = {
        anchor: 'topbar',
        top: Math.max(2, Math.round((topbarHeight - 28) / 2)),
        left: Math.round(vw / 2),
        maxWidth,
        maxHeight: Math.min(topbarHeight - 4, Math.max(28, topbarHeight - 10)),
        compact: true,
        translateXCenter: true
      };
      zoomHud = {
        anchor: 'topbar',
        top: Math.max(6, Math.round((topbarHeight - 26) / 2)),
        right: 128,
        maxWidth: Math.max(110, Math.min(180, Math.floor(vw - 360))),
        compact: true
      };
    }
  }

  const cssVars: SafeAreaCssVars = {
    '--native-view-left': `${course?.left ?? 0}px`,
    '--native-view-top': `${course?.top ?? 0}px`,
    '--native-view-right': `${course?.right ?? 0}px`,
    '--native-view-bottom': `${course?.bottom ?? 0}px`,
    '--notes-pane-left': `${notes?.left ?? 0}px`,
    '--notes-pane-width': `${notes?.width ?? 0}px`,
    '--notes-pane-height': `${notes?.height ?? 0}px`,
    '--safe-sidebar-width': `${sidebar?.width ?? 0}px`,
    '--safe-sidebar-right': `${sidebar?.right ?? 0}px`,
    '--toast-max-width': `${toast.maxWidth}px`
  };

  return { active: isCourseSurface, toast, zoomHud, cssVars };
}

/**
 * Clamps a fixed popover/menu inside its owning pane (`safeRect`) so it never
 * spills horizontally across a splitter into the native `WebContentsView`.
 */
export function clampMenuToSafeRect(params: {
  anchorX: number;
  anchorY: number;
  menuWidth: number;
  menuHeight: number;
  safeRect: SafeAreaRect;
  padding?: number;
}): { left: number; top: number; maxWidth: number; maxHeight: number } {
  const pad = Math.max(0, Math.round(params.padding ?? 6));
  const maxWidth = Math.max(80, Math.floor(params.safeRect.width - pad * 2));
  const maxHeight = Math.max(60, Math.floor(params.safeRect.height - pad * 2));
  const effectiveWidth = Math.min(Math.max(1, Math.round(params.menuWidth)), maxWidth);
  const effectiveHeight = Math.min(Math.max(1, Math.round(params.menuHeight)), maxHeight);
  const minLeft = Math.round(params.safeRect.left + pad);
  const maxLeft = Math.max(minLeft, Math.round(params.safeRect.right - pad - effectiveWidth));
  const minTop = Math.round(params.safeRect.top + pad);
  const maxTop = Math.max(minTop, Math.round(params.safeRect.bottom - pad - effectiveHeight));
  const left = Math.min(maxLeft, Math.max(minLeft, Math.round(params.anchorX)));
  const top = Math.min(maxTop, Math.max(minTop, Math.round(params.anchorY)));
  return { left, top, maxWidth, maxHeight };
}
