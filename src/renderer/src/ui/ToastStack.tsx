import '../styles/overlays-polish.css';
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from 'react';
import type { ToastSafePlacement } from '../features/studyDesk/nativeViewSafeArea';

export interface ToastItem {
  id: number;
  tone: 'info' | 'success' | 'error';
  text: string;
}

export const COMPACT_TOAST_VISIBLE_MS = 4500;
const COMPACT_TOAST_MAX_QUEUE = 6;

function toastPriority(tone: ToastItem['tone']): number {
  return tone === 'error' ? 0 : 1;
}

export function selectCompactToast(toasts: readonly ToastItem[]): ToastItem | null {
  if (toasts.length === 0) return null;
  let best = toasts[0]!;
  let bestPriority = toastPriority(best.tone);
  for (let i = 1; i < toasts.length; i += 1) {
    const candidate = toasts[i]!;
    const priority = toastPriority(candidate.tone);
    if (priority < bestPriority) {
      best = candidate;
      bestPriority = priority;
    }
  }
  return best;
}

function sortCompactQueue(items: readonly ToastItem[]): ToastItem[] {
  return [...items].sort((a, b) => toastPriority(a.tone) - toastPriority(b.tone));
}

function trimCompactQueue(items: ToastItem[]): ToastItem[] {
  while (items.length > COMPACT_TOAST_MAX_QUEUE) {
    const nonErrorIndex = items.findIndex((item) => item.tone !== 'error');
    if (nonErrorIndex >= 0) items.splice(nonErrorIndex, 1);
    else items.shift();
  }
  return items;
}

export function ToastStack({
  toasts,
  safePlacement
}: {
  toasts: ToastItem[];
  safePlacement?: ToastSafePlacement;
}): ReactElement {
  const anchor = safePlacement?.anchor ?? 'default';
  const isCompact = Boolean(safePlacement?.compact);
  const [compactActive, setCompactActive] = useState<ToastItem | null>(null);
  const [retiredIds, setRetiredIds] = useState<ReadonlySet<number>>(() => new Set());
  const activeRef = useRef<ToastItem | null>(null);
  const queueRef = useRef<ToastItem[]>([]);
  const seenIdsRef = useRef<Set<number>>(new Set());
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!isCompact) {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      activeRef.current = null;
      queueRef.current = [];
      seenIdsRef.current.clear();
      setCompactActive((prev) => (prev === null ? prev : null));
      setRetiredIds((prev) => (prev.size === 0 ? prev : new Set()));
      return;
    }

    const scheduleAdvance = (): void => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (!activeRef.current) return;
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        const finishedId = activeRef.current?.id;
        if (finishedId !== undefined) {
          setRetiredIds((prev) => {
            const next = new Set(prev);
            next.add(finishedId);
            if (next.size > 200) {
              const keep = new Set<number>(toasts.map((t) => t.id));
              for (const item of queueRef.current) keep.add(item.id);
              for (const id of next) {
                if (!keep.has(id) && next.size > 200) next.delete(id);
              }
            }
            return next;
          });
        }
        const next = queueRef.current.shift() ?? null;
        activeRef.current = next;
        setCompactActive(next);
        if (next) {
          scheduleAdvance();
        }
      }, COMPACT_TOAST_VISIBLE_MS);
    };

    const incoming: ToastItem[] = [];
    for (const toast of toasts) {
      if (seenIdsRef.current.has(toast.id)) continue;
      seenIdsRef.current.add(toast.id);
      incoming.push(toast);
    }
    if (seenIdsRef.current.size > 200) {
      const keep = new Set<number>(toasts.map((t) => t.id));
      if (activeRef.current) keep.add(activeRef.current.id);
      for (const item of queueRef.current) keep.add(item.id);
      seenIdsRef.current = keep;
    }
    if (incoming.length > 0) {
      const merged = trimCompactQueue(sortCompactQueue([...queueRef.current, ...incoming]));
      if (!activeRef.current) {
        const next = merged.shift() ?? null;
        queueRef.current = merged;
        activeRef.current = next;
        setCompactActive(next);
        scheduleAdvance();
      } else {
        queueRef.current = merged;
      }
    }
  }, [isCompact, toasts]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const visibleToasts = useMemo(() => {
    if (!isCompact) return toasts;
    const chosen =
      compactActive ?? selectCompactToast(toasts.filter((toast) => !retiredIds.has(toast.id)));
    return chosen ? [chosen] : [];
  }, [compactActive, isCompact, retiredIds, toasts]);

  const style: CSSProperties | undefined =
    safePlacement && anchor !== 'default'
      ? {
          top: safePlacement.top !== undefined ? `${safePlacement.top}px` : 'auto',
          right: safePlacement.right !== undefined ? `${safePlacement.right}px` : 'auto',
          bottom: safePlacement.bottom !== undefined ? `${safePlacement.bottom}px` : 'auto',
          left: safePlacement.left !== undefined ? `${safePlacement.left}px` : 'auto',
          maxWidth: `${safePlacement.maxWidth}px`,
          ...(safePlacement.maxHeight !== undefined
            ? { maxHeight: `${safePlacement.maxHeight}px` }
            : {}),
          ...(safePlacement.translateXCenter ? { transform: 'translateX(-50%)' } : {})
        }
      : undefined;

  return (
    <div
      className={`toast-stack${isCompact ? ' is-compact' : ''}`}
      role="status"
      aria-live="polite"
      data-safe-anchor={anchor}
      style={style}
    >
      {visibleToasts.map((toast) => (
        <div key={toast.id} className="toast" data-tone={toast.tone} data-testid="toast">
          <svg
            className="toast-icon"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="8" cy="8" r="6.5" />
            {toast.tone === 'success' ? (
              <path d="m5 8 2 2 4-4" />
            ) : toast.tone === 'error' ? (
              <path d="M8 4.5v4M8 11.5h.01" />
            ) : (
              <path d="M8 7v4M8 4.5h.01" />
            )}
          </svg>
          <span>{toast.text}</span>
        </div>
      ))}
    </div>
  );
}
