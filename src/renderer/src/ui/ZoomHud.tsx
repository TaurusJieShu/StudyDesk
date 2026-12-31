import { useEffect, useRef, useState, type CSSProperties, type ReactElement } from 'react';
import { desktopShortcutLabels } from '../../../shared/shortcutLabels';
import type { ZoomHudSafePlacement } from '../features/studyDesk/nativeViewSafeArea';

export type ZoomHudPhase = 'hidden' | 'visible' | 'leaving';

export interface ZoomHudSnapshot {
  phase: ZoomHudPhase;
  factor: number;
}

export interface ZoomHudControllerOptions {
  initialFactor?: number;
  onReset: () => void;
  holdMs?: number;
  fadeMs?: number;
}

export const ZOOM_HUD_HOLD_MS = 1500;
export const ZOOM_HUD_FADE_MS = 180;

/**
 * Framework-free state machine behind ZoomHud. Keeping timing/hover/reset logic
 * here makes the transient HUD deterministic and unit-testable without a DOM.
 */
export class ZoomHudController {
  private phase: ZoomHudPhase = 'hidden';
  private factor: number;
  private initialized = false;
  private hovered = false;
  private remainingMs: number;
  private hideStartedAt = 0;
  private hideTimer: ReturnType<typeof setTimeout> | null = null;
  private fadeTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly listeners = new Set<(snapshot: ZoomHudSnapshot) => void>();
  private readonly holdMs: number;
  private readonly fadeMs: number;
  private onReset: () => void;

  constructor(options: ZoomHudControllerOptions) {
    this.factor = options.initialFactor ?? 1;
    this.holdMs = options.holdMs ?? ZOOM_HUD_HOLD_MS;
    this.fadeMs = options.fadeMs ?? ZOOM_HUD_FADE_MS;
    this.onReset = options.onReset;
    this.remainingMs = this.holdMs;
  }

  getSnapshot(): ZoomHudSnapshot {
    return { phase: this.phase, factor: this.factor };
  }

  subscribe(listener: (snapshot: ZoomHudSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  setOnReset(onReset: () => void): void {
    this.onReset = onReset;
  }

  /** Initial mount never shows; only a post-mount zoom change reveals the HUD. */
  syncFactor(factor: number): void {
    const next = Number.isFinite(factor) ? factor : 1;
    const previous = this.factor;
    this.factor = next;
    if (!this.initialized) {
      this.initialized = true;
      return;
    }
    if (Math.abs(next - previous) < 0.001) return;
    if (Math.abs(next - 1) <= 0.01) {
      this.clearTimers();
      this.phase = 'hidden';
      this.emit();
      return;
    }
    this.clearTimers();
    this.remainingMs = this.holdMs;
    this.phase = 'visible';
    this.emit();
    if (!this.hovered) this.scheduleHide(this.holdMs);
  }

  hoverStart(): void {
    if (this.phase === 'hidden') return;
    this.hovered = true;
    if (this.phase === 'leaving') {
      this.clearTimers();
      this.phase = 'visible';
      this.remainingMs = this.holdMs;
      this.emit();
      return;
    }
    this.pauseHide();
  }

  hoverEnd(): void {
    if (!this.hovered) return;
    this.hovered = false;
    if (this.phase === 'visible') {
      this.scheduleHide(this.remainingMs > 0 ? this.remainingMs : this.holdMs);
    }
  }

  reset(): void {
    this.clearTimers();
    this.hovered = false;
    this.phase = 'hidden';
    this.emit();
    this.onReset();
  }

  dispose(): void {
    this.clearTimers();
    this.listeners.clear();
  }

  private emit(): void {
    const snapshot = this.getSnapshot();
    for (const listener of this.listeners) listener(snapshot);
  }

  private scheduleHide(delayMs: number): void {
    this.clearHideTimer();
    const wait = Math.max(0, delayMs);
    this.remainingMs = wait;
    this.hideStartedAt = Date.now();
    this.hideTimer = setTimeout(() => {
      this.hideTimer = null;
      this.remainingMs = 0;
      this.beginFade();
    }, wait);
  }

  private pauseHide(): void {
    if (!this.hideTimer) return;
    const elapsed = Math.max(0, Date.now() - this.hideStartedAt);
    this.remainingMs = Math.max(0, this.remainingMs - elapsed);
    this.clearHideTimer();
  }

  private beginFade(): void {
    if (this.phase === 'hidden') return;
    this.phase = 'leaving';
    this.emit();
    this.fadeTimer = setTimeout(() => {
      this.fadeTimer = null;
      this.phase = 'hidden';
      this.emit();
    }, this.fadeMs);
  }

  private clearHideTimer(): void {
    if (!this.hideTimer) return;
    clearTimeout(this.hideTimer);
    this.hideTimer = null;
  }

  private clearTimers(): void {
    this.clearHideTimer();
    if (this.fadeTimer) {
      clearTimeout(this.fadeTimer);
      this.fadeTimer = null;
    }
  }
}

export interface ZoomHudViewProps {
  phase: ZoomHudPhase;
  factor: number;
  safePlacement?: ZoomHudSafePlacement;
  onReset: () => void;
  onHoverStart?: () => void;
  onHoverEnd?: () => void;
}

export function ZoomHudView({
  phase,
  factor,
  safePlacement,
  onReset,
  onHoverStart,
  onHoverEnd
}: ZoomHudViewProps): ReactElement | null {
  if (phase === 'hidden') return null;
  const shortcuts = desktopShortcutLabels();
  const percent = Math.round(factor * 100);
  const anchor = safePlacement?.anchor ?? 'default';
  const style: CSSProperties | undefined =
    safePlacement && anchor !== 'default'
      ? {
          top: `${safePlacement.top}px`,
          right: `${safePlacement.right}px`,
          maxWidth: `${safePlacement.maxWidth}px`
        }
      : undefined;
  return (
    <button
      type="button"
      className={`zoom-hud${phase === 'visible' ? ' is-visible' : ''}${safePlacement?.compact ? ' is-compact' : ''}`}
      data-safe-anchor={anchor}
      style={style}
      onClick={onReset}
      onMouseEnter={onHoverStart}
      onMouseLeave={onHoverEnd}
      data-testid="zoom-hud"
      data-state={phase}
      aria-label={`当前缩放 ${percent}%，点击恢复 100%（${shortcuts.resetZoom}）`}
    >
      <span>缩放 {percent}%</span> <span aria-hidden="true">·</span>{' '}
      <span>{shortcuts.resetZoom} 恢复</span>
    </button>
  );
}

export function ZoomHud({
  factor,
  safePlacement,
  onReset
}: {
  factor: number;
  safePlacement?: ZoomHudSafePlacement;
  onReset: () => void;
}): ReactElement | null {
  const onResetRef = useRef(onReset);
  onResetRef.current = onReset;
  const controllerRef = useRef<ZoomHudController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new ZoomHudController({
      initialFactor: factor,
      onReset: () => onResetRef.current()
    });
  }
  const controller = controllerRef.current;
  const [snapshot, setSnapshot] = useState<ZoomHudSnapshot>(() => controller.getSnapshot());

  useEffect(() => controller.subscribe(setSnapshot), [controller]);

  useEffect(() => {
    controller.setOnReset(() => onResetRef.current());
    controller.syncFactor(factor);
  }, [controller, factor]);

  useEffect(() => () => controller.dispose(), [controller]);

  return (
    <ZoomHudView
      phase={snapshot.phase}
      factor={snapshot.factor}
      safePlacement={safePlacement}
      onReset={() => controller.reset()}
      onHoverStart={() => controller.hoverStart()}
      onHoverEnd={() => controller.hoverEnd()}
    />
  );
}
