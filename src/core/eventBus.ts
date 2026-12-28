import type { EventBusLike, KernelEvents } from './contracts';

type UnknownListener = (payload: unknown) => void;

export type EventBusErrorHandler = (event: string, error: unknown) => void;

/**
 * Minimal synchronous event bus with strict subscriber isolation.
 *
 * A listener that throws never blocks the emitter and never prevents the
 * remaining subscribers from receiving the event. Optional `onListenerError`
 * lets the host log the failure (without letting the logger throw back in).
 */
export class EventBus implements EventBusLike {
  private readonly listeners = new Map<keyof KernelEvents, Set<UnknownListener>>();

  constructor(private readonly onListenerError?: EventBusErrorHandler) {}

  emit<K extends keyof KernelEvents>(event: K, payload: KernelEvents[K]): void {
    const set = this.listeners.get(event);
    if (!set || set.size === 0) return;
    for (const listener of [...set]) {
      try {
        (listener as (value: KernelEvents[K]) => void)(payload);
      } catch (error) {
        try {
          this.onListenerError?.(String(event), error);
        } catch {
          // Diagnostics must never escape the bus.
        }
      }
    }
  }

  on<K extends keyof KernelEvents>(
    event: K,
    listener: (payload: KernelEvents[K]) => void
  ): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set<UnknownListener>();
      this.listeners.set(event, set);
    }
    const wrapped = listener as UnknownListener;
    set.add(wrapped);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      set.delete(wrapped);
    };
  }

  listenerCount(event?: keyof KernelEvents): number {
    if (event !== undefined) return this.listeners.get(event)?.size ?? 0;
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }

  clear(): void {
    this.listeners.clear();
  }
}
