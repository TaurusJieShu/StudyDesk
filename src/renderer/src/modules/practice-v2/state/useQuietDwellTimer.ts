import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export type QuietDwellPauseReason = 'blur' | 'visibilitychange' | 'overlay' | 'manual' | 'evidence';

export interface QuietDwellClockOptions {
  now?: () => number;
  initiallyVisible?: boolean;
  initiallyFocused?: boolean;
  initiallyRevealed?: boolean;
  enabled?: boolean;
  initialElapsedMs?: number;
}

/**
 * Monotonic foreground dwell clock.
 *
 * Only the intersection of visible, focused, unpaused and unrevealed
 * accumulates time. Pause reasons are independent: recovering focus removes
 * only `blur`, returning to the tab removes only `visibilitychange`, so a
 * manual `P` pause can never be cleared by an automatic focus event.
 */
export class QuietDwellClock {
  private readonly now: () => number;
  private visible: boolean;
  private focused: boolean;
  private revealed: boolean;
  private enabled: boolean;
  private readonly reasons = new Set<QuietDwellPauseReason>();
  private accumulatedMs: number;
  private segmentStartedAt: number | null = null;

  constructor(options: QuietDwellClockOptions = {}) {
    this.now = options.now ?? Date.now;
    this.visible = options.initiallyVisible ?? true;
    this.focused = options.initiallyFocused ?? true;
    this.revealed = options.initiallyRevealed ?? false;
    this.enabled = options.enabled ?? true;
    this.accumulatedMs = Math.max(0, options.initialElapsedMs ?? 0);
    this.reconcileSegment();
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.setReason('visibilitychange', !visible);
  }

  setFocused(focused: boolean): void {
    this.focused = focused;
    this.setReason('blur', !focused);
  }

  setRevealed(revealed: boolean): void {
    this.revealed = revealed;
    this.reconcileSegment();
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.reconcileSegment();
  }

  setManualPaused(paused: boolean): void {
    this.setReason('manual', paused);
  }

  toggleManualPaused(): boolean {
    const next = !this.reasons.has('manual');
    this.setManualPaused(next);
    return next;
  }

  setOverlayActive(active: boolean): void {
    this.setReason('overlay', active);
  }

  setEvidenceActive(active: boolean): void {
    this.setReason('evidence', active);
  }

  reset(initialElapsedMs = 0): void {
    this.accumulatedMs = Math.max(0, initialElapsedMs);
    this.segmentStartedAt = null;
    this.reconcileSegment();
  }

  elapsedMs(): number {
    const current = this.pendingSegmentMs();
    return Math.max(this.accumulatedMs, this.accumulatedMs + current);
  }

  isRunning(): boolean {
    return (
      this.enabled && this.visible && this.focused && !this.revealed && this.reasons.size === 0
    );
  }

  pauseReasons(): QuietDwellPauseReason[] {
    const order: QuietDwellPauseReason[] = [
      'blur',
      'visibilitychange',
      'overlay',
      'manual',
      'evidence'
    ];
    return order.filter((reason) => this.reasons.has(reason));
  }

  isManuallyPaused(): boolean {
    return this.reasons.has('manual');
  }

  thresholdReached(thresholdSeconds: number): boolean {
    if (!Number.isFinite(thresholdSeconds) || thresholdSeconds <= 0) return false;
    return this.elapsedMs() >= thresholdSeconds * 1000;
  }

  private setReason(reason: QuietDwellPauseReason, active: boolean): void {
    const before = this.reasons.has(reason);
    if (active) this.reasons.add(reason);
    else this.reasons.delete(reason);
    if (before !== active) this.reconcileSegment();
  }

  private reconcileSegment(): void {
    const running = this.isRunning();
    const now = this.now();
    if (running && this.segmentStartedAt === null) {
      this.segmentStartedAt = now;
      return;
    }
    if (!running && this.segmentStartedAt !== null) {
      this.accumulatedMs += Math.max(0, now - this.segmentStartedAt);
      this.segmentStartedAt = null;
    }
  }

  private pendingSegmentMs(): number {
    if (this.segmentStartedAt === null) return 0;
    return Math.max(0, this.now() - this.segmentStartedAt);
  }
}

export function formatQuietDwell(elapsedMs: number): string {
  const totalSeconds = Math.floor(Math.max(0, elapsedMs) / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export interface QuietDwellTimerOptions extends QuietDwellClockOptions {
  thresholdSeconds?: number;
  tickMs?: number;
}

export interface QuietDwellTimerState {
  elapsedMs: number;
  formatted: string;
  manualPaused: boolean;
  pauseReasons: QuietDwellPauseReason[];
  thresholdReached: boolean;
  revealed: boolean;
}

export interface QuietDwellTimerHandle extends QuietDwellTimerState {
  setVisible: (visible: boolean) => void;
  setFocused: (focused: boolean) => void;
  setRevealed: (revealed: boolean) => void;
  setEnabled: (enabled: boolean) => void;
  setManualPaused: (paused: boolean) => void;
  toggleManualPaused: () => boolean;
  setOverlayActive: (active: boolean) => void;
  setEvidenceActive: (active: boolean) => void;
  reset: (initialElapsedMs?: number) => void;
  snapshot: () => number;
}

export function useQuietDwellTimer(options: QuietDwellTimerOptions = {}): QuietDwellTimerHandle {
  const { thresholdSeconds = 0, tickMs = 200 } = options;
  const initialOptionsRef = useRef(options);
  const clock = useMemo(
    () =>
      new QuietDwellClock({
        now: initialOptionsRef.current.now,
        initiallyVisible: initialOptionsRef.current.initiallyVisible,
        initiallyFocused: initialOptionsRef.current.initiallyFocused,
        initiallyRevealed: initialOptionsRef.current.initiallyRevealed,
        enabled: initialOptionsRef.current.enabled,
        initialElapsedMs: initialOptionsRef.current.initialElapsedMs
      }),
    []
  );
  const thresholdRef = useRef(thresholdSeconds);
  thresholdRef.current = thresholdSeconds;
  const revealedRef = useRef(options.initiallyRevealed ?? false);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((value) => value + 1), []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (typeof document === 'undefined') return;
    const handleBlur = (): void => clock.setFocused(false);
    const handleFocus = (): void => clock.setFocused(true);
    const handleVisibility = (): void => clock.setVisible(document.visibilityState === 'visible');
    window.addEventListener('blur', handleBlur);
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibility);
    clock.setFocused(document.hasFocus());
    clock.setVisible(document.visibilityState === 'visible');
    refresh();
    return () => {
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [clock, refresh]);

  useEffect(() => {
    const interval = setInterval(refresh, Math.max(50, tickMs));
    return () => clearInterval(interval);
  }, [refresh, tickMs]);

  const result = useMemo(() => {
    void tick;
    const elapsedMs = clock.elapsedMs();
    return {
      elapsedMs,
      formatted: formatQuietDwell(elapsedMs),
      manualPaused: clock.isManuallyPaused(),
      pauseReasons: clock.pauseReasons(),
      thresholdReached: clock.thresholdReached(thresholdRef.current),
      revealed: revealedRef.current
    };
  }, [clock, tick, thresholdSeconds]);

  const setRevealed = useCallback(
    (revealed: boolean) => {
      revealedRef.current = revealed;
      clock.setRevealed(revealed);
      refresh();
    },
    [clock, refresh]
  );
  const setEnabled = useCallback(
    (enabled: boolean) => {
      clock.setEnabled(enabled);
      refresh();
    },
    [clock, refresh]
  );
  const setVisible = useCallback(
    (visible: boolean) => {
      clock.setVisible(visible);
      refresh();
    },
    [clock, refresh]
  );
  const setFocused = useCallback(
    (focused: boolean) => {
      clock.setFocused(focused);
      refresh();
    },
    [clock, refresh]
  );
  const setManualPaused = useCallback(
    (paused: boolean) => {
      clock.setManualPaused(paused);
      refresh();
    },
    [clock, refresh]
  );
  const toggleManualPaused = useCallback(() => {
    const paused = clock.toggleManualPaused();
    refresh();
    return paused;
  }, [clock, refresh]);
  const setOverlayActive = useCallback(
    (active: boolean) => {
      clock.setOverlayActive(active);
      refresh();
    },
    [clock, refresh]
  );
  const setEvidenceActive = useCallback(
    (active: boolean) => {
      clock.setEvidenceActive(active);
      refresh();
    },
    [clock, refresh]
  );
  const reset = useCallback(
    (initialElapsedMs?: number) => {
      clock.reset(initialElapsedMs);
      refresh();
    },
    [clock, refresh]
  );
  const snapshot = useCallback(() => clock.elapsedMs(), [clock]);

  return {
    ...result,
    setVisible,
    setFocused,
    setRevealed,
    setEnabled,
    setManualPaused,
    toggleManualPaused,
    setOverlayActive,
    setEvidenceActive,
    reset,
    snapshot
  };
}
