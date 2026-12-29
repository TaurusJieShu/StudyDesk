import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent
} from 'react';
import { createRafLatestConsumer } from '../features/studyDesk/rafThrottler';

export const PANE_RESIZE_STEP_PX = 12;

export interface ResizablePaneOptions {
  storageKey: string;
  defaultWidth: number;
  minWidth: number;
  maxWidth: number;
  step?: number;
  label: string;
  cssVariable?: string;
  targetRef?: { readonly current: HTMLElement | null };
}

export interface ResizablePaneHandleProps {
  role: 'separator';
  'aria-orientation': 'vertical';
  'aria-label': string;
  'aria-valuemin': number;
  'aria-valuemax': number;
  'aria-valuenow': number;
  'aria-valuetext': string;
  tabIndex: 0;
  'data-dragging'?: 'true';
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onDoubleClick: (event: ReactMouseEvent<HTMLDivElement>) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}

export interface ResizablePaneResult {
  width: number;
  isDragging: boolean;
  minWidth: number;
  maxWidth: number;
  defaultWidth: number;
  handleProps: ResizablePaneHandleProps;
  resetToDefault: () => void;
}

function normalizeBounds(minWidth: number, maxWidth: number): { min: number; max: number } {
  const min = Number.isFinite(minWidth) ? minWidth : 0;
  const max = Number.isFinite(maxWidth) ? maxWidth : min;
  return min <= max ? { min, max } : { min: max, max: min };
}

export function clampPaneWidth(width: number, minWidth: number, maxWidth: number): number {
  const { min, max } = normalizeBounds(minWidth, maxWidth);
  if (!Number.isFinite(width)) return Math.round(min);
  return Math.round(Math.min(max, Math.max(min, width)));
}

export function computeDraggedPaneWidth(
  startWidth: number,
  deltaX: number,
  minWidth: number,
  maxWidth: number
): number {
  return clampPaneWidth(startWidth + deltaX, minWidth, maxWidth);
}

export interface KeyboardResizeOptions {
  minWidth: number;
  maxWidth: number;
  step?: number;
  shiftKey?: boolean;
}

export function computeKeyboardResizeWidth(
  currentWidth: number,
  key: string,
  options: KeyboardResizeOptions
): number | null {
  const baseStep = Math.max(1, Math.round(options.step ?? PANE_RESIZE_STEP_PX));
  const step = options.shiftKey ? baseStep * 3 : baseStep;
  switch (key) {
    case 'ArrowLeft':
      return clampPaneWidth(currentWidth - step, options.minWidth, options.maxWidth);
    case 'ArrowRight':
      return clampPaneWidth(currentWidth + step, options.minWidth, options.maxWidth);
    case 'Home':
      return clampPaneWidth(options.minWidth, options.minWidth, options.maxWidth);
    case 'End':
      return clampPaneWidth(options.maxWidth, options.minWidth, options.maxWidth);
    default:
      return null;
  }
}

export function resolvePaneResetWidth(
  defaultWidth: number,
  minWidth: number,
  maxWidth: number
): number {
  return clampPaneWidth(defaultWidth, minWidth, maxWidth);
}

export function parseStoredPaneWidth(
  raw: string | null | undefined,
  minWidth: number,
  maxWidth: number
): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return null;
  const { min, max } = normalizeBounds(minWidth, maxWidth);
  const rounded = Math.round(parsed);
  if (rounded < min || rounded > max) return null;
  return rounded;
}

function getLocalStorage(): Storage | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readStoredPaneWidth(
  storageKey: string,
  minWidth: number,
  maxWidth: number
): number | null {
  const storage = getLocalStorage();
  if (!storage) return null;
  try {
    return parseStoredPaneWidth(storage.getItem(storageKey), minWidth, maxWidth);
  } catch {
    return null;
  }
}

export function persistPaneWidth(storageKey: string, width: number): boolean {
  const storage = getLocalStorage();
  if (!storage) return false;
  try {
    storage.setItem(storageKey, String(Math.round(width)));
    return true;
  } catch {
    return false;
  }
}

export function useResizablePane(options: ResizablePaneOptions): ResizablePaneResult {
  const {
    storageKey,
    defaultWidth,
    minWidth,
    maxWidth,
    step = PANE_RESIZE_STEP_PX,
    label,
    cssVariable,
    targetRef
  } = options;

  const safeDefault = resolvePaneResetWidth(defaultWidth, minWidth, maxWidth);
  const [width, setWidth] = useState<number>(() => {
    return readStoredPaneWidth(storageKey, minWidth, maxWidth) ?? safeDefault;
  });
  const [isDragging, setIsDragging] = useState(false);
  const widthRef = useRef(width);
  widthRef.current = width;
  const activeCleanupRef = useRef<(() => void) | null>(null);

  const applyWidth = (
    nextWidth: number,
    applyOptions: { commitState?: boolean; persist?: boolean } = {}
  ): number => {
    const clamped = clampPaneWidth(nextWidth, minWidth, maxWidth);
    widthRef.current = clamped;
    const imperativeTarget = cssVariable ? (targetRef?.current ?? null) : null;
    if (imperativeTarget && cssVariable) {
      imperativeTarget.style.setProperty(cssVariable, `${clamped}px`);
    }
    if (applyOptions.commitState !== false || !imperativeTarget) {
      setWidth(clamped);
    }
    if (applyOptions.persist) persistPaneWidth(storageKey, clamped);
    return clamped;
  };

  const resetToDefault = (): void => {
    applyWidth(resolvePaneResetWidth(defaultWidth, minWidth, maxWidth), { persist: true });
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    activeCleanupRef.current?.();

    const handleEl = event.currentTarget;
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startWidth = widthRef.current;
    try {
      handleEl.focus({ preventScroll: true });
    } catch {
      // ignore focus failures
    }
    try {
      handleEl.setPointerCapture(pointerId);
    } catch {
      // ignore if pointer capture is unsupported
    }

    const root = document.documentElement;
    root.classList.add('is-resizing-pane');
    setIsDragging(true);

    const consumer = createRafLatestConsumer<number>((clientX) => {
      applyWidth(computeDraggedPaneWidth(startWidth, clientX - startX, minWidth, maxWidth), {
        commitState: false
      });
    });

    const onMove = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== pointerId) return;
      moveEvent.preventDefault();
      consumer.schedule(moveEvent.clientX);
    };

    const cleanup = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onFinish);
      window.removeEventListener('pointercancel', onFinish);
      window.removeEventListener('blur', onBlur);
      try {
        if (handleEl.hasPointerCapture(pointerId)) handleEl.releasePointerCapture(pointerId);
      } catch {
        // ignore
      }
      root.classList.remove('is-resizing-pane');
      setIsDragging(false);
      if (activeCleanupRef.current === cleanup) activeCleanupRef.current = null;
    };

    const finishWith = (clientX: number | null): void => {
      if (clientX !== null) consumer.flush(clientX);
      else consumer.flush();
      applyWidth(widthRef.current, { commitState: true, persist: true });
      cleanup();
    };

    function onFinish(finishEvent: Event): void {
      if ('pointerId' in finishEvent) {
        const finishPointerId = (finishEvent as PointerEvent).pointerId;
        if (typeof finishPointerId === 'number' && finishPointerId !== pointerId) return;
      }
      if (finishEvent.type === 'pointerup' && 'clientX' in finishEvent) {
        finishWith((finishEvent as PointerEvent).clientX);
      } else {
        finishWith(null);
      }
    }

    function onBlur(): void {
      finishWith(null);
    }

    activeCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onFinish);
    window.addEventListener('pointercancel', onFinish);
    window.addEventListener('blur', onBlur);
  };

  const handleDoubleClick = (event: ReactMouseEvent<HTMLDivElement>): void => {
    event.preventDefault();
    resetToDefault();
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const next = computeKeyboardResizeWidth(widthRef.current, event.key, {
      minWidth,
      maxWidth,
      step,
      shiftKey: event.shiftKey
    });
    if (next === null) return;
    event.preventDefault();
    applyWidth(next, { persist: true });
  };

  useEffect(() => {
    return () => {
      activeCleanupRef.current?.();
    };
  }, []);

  const handleProps: ResizablePaneHandleProps = {
    role: 'separator',
    'aria-orientation': 'vertical',
    'aria-label': label,
    'aria-valuemin': minWidth,
    'aria-valuemax': maxWidth,
    'aria-valuenow': width,
    'aria-valuetext': `${width} 像素`,
    tabIndex: 0,
    ...(isDragging ? { 'data-dragging': 'true' as const } : {}),
    onPointerDown: handlePointerDown,
    onDoubleClick: handleDoubleClick,
    onKeyDown: handleKeyDown
  };

  return {
    width,
    isDragging,
    minWidth,
    maxWidth,
    defaultWidth: safeDefault,
    handleProps,
    resetToDefault
  };
}
