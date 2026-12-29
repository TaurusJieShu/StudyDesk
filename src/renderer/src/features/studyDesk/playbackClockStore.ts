import { useEffect, useState } from 'react';
import type { PlaybackState, PlaybackTickPayload } from '../../../../shared/ipc';

let latestTick: PlaybackTickPayload | null = null;
const listeners = new Set<() => void>();

/** Fed by `useStudyDesk`'s single `onPlaybackTick` bridge; never opens its own IPC listener. */
export function publishPlaybackTick(tick: PlaybackTickPayload): void {
  latestTick = tick;
  for (const listener of [...listeners]) listener();
}

export function getLatestPlaybackTick(): PlaybackTickPayload | null {
  return latestTick;
}

export function getCurrentPlaybackTimeSeconds(
  fallbackPlayback?: PlaybackState | null
): number {
  const tick = latestTick;
  if (tick && (!fallbackPlayback || tick.mediaKey === (fallbackPlayback.mediaKey ?? fallbackPlayback.media?.mediaKey ?? null))) {
    return Number.isFinite(tick.currentTime) ? tick.currentTime : 0;
  }
  return fallbackPlayback?.found ? fallbackPlayback.currentTime : 0;
}

export function syncPlaybackClockFromState(playback: PlaybackState | undefined | null): void {
  if (!playback) return;
  const next: PlaybackTickPayload = {
    currentTime: playback.currentTime,
    duration: playback.duration ?? null,
    paused: playback.paused === true,
    ended: playback.ended === true,
    seeking: playback.seeking === true,
    playbackRate: playback.playbackRate ?? 1,
    mediaKey: playback.mediaKey ?? playback.media?.mediaKey ?? null,
    url: playback.media?.pageUrl ?? ''
  };
  latestTick = next;
}

export function subscribePlaybackClock(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Subscribes a component to playback ticks ONLY while `enabled` is true.
 * When disabled (e.g. user is on Settings / Vault / Queue), there are zero
 * clock listeners and zero component re-renders from playback progression.
 */
export function usePlaybackClockTick(enabled: boolean): PlaybackTickPayload | null {
  const [tick, setTick] = useState<PlaybackTickPayload | null>(() =>
    enabled ? latestTick : null
  );
  useEffect(() => {
    if (!enabled) {
      setTick(null);
      return undefined;
    }
    setTick(latestTick);
    return subscribePlaybackClock(() => setTick(latestTick));
  }, [enabled]);
  return enabled ? tick : null;
}
