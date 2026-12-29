/**
 * Coalesces high-frequency updates into at most ONE callback per animation frame.
 * - Always consumes only the latest queued value.
 * - `flush(nextValue?)` cancels any pending frame and synchronously delivers the
 *   latest value (used on pointerup so the final drag point is never dropped).
 */
export function createRafLatestConsumer<T>(
  deliver: (value: T) => void,
  raf: (callback: () => void) => number = (callback) => window.requestAnimationFrame(callback),
  cancel: (id: number) => void = (id) => window.cancelAnimationFrame(id)
): {
  schedule: (value: T) => void;
  flush: (value?: T) => void;
  cancel: () => void;
  hasPending: () => boolean;
} {
  let rafId: number | null = null;
  let pendingValue: T | undefined;
  let hasValue = false;

  const deliverPending = (): void => {
    if (!hasValue) return;
    const value = pendingValue as T;
    pendingValue = undefined;
    hasValue = false;
    deliver(value);
  };

  return {
    schedule(value: T): void {
      pendingValue = value;
      hasValue = true;
      if (rafId !== null) return;
      rafId = raf(() => {
        rafId = null;
        deliverPending();
      });
    },
    flush(value?: T): void {
      if (value !== undefined) {
        pendingValue = value;
        hasValue = true;
      }
      if (rafId !== null) {
        cancel(rafId);
        rafId = null;
      }
      deliverPending();
    },
    cancel(): void {
      if (rafId !== null) {
        cancel(rafId);
        rafId = null;
      }
      pendingValue = undefined;
      hasValue = false;
    },
    hasPending(): boolean {
      return rafId !== null;
    }
  };
}
