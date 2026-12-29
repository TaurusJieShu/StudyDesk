import { describe, expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';
import { buildPlaybackRateWatcher } from '../../src/plugins/web-capture/playbackRate';

function harness(target: number | null = 3) {
  let now = 10000;
  let selected: FakeVideo | null = null;
  let tick = () => {};
  const messages: Array<{ rate: number; manual: boolean }> = [];
  const documentListeners: Record<string, () => void> = {};
  class FakeVideo {
    playbackRate = 1;
    defaultPlaybackRate = 1;
    listeners = new Map<string, () => void>();
    addEventListener(type: string, fn: () => void) {
      this.listeners.set(type, fn);
    }
    removeEventListener(type: string) {
      this.listeners.delete(type);
    }
    emit(type: string) {
      this.listeners.get(type)?.call(this, { type, target: this } as never);
    }
  }
  const page: Record<string, unknown> = {};
  const document = {
    addEventListener(type: string, fn: () => void) {
      documentListeners[type] = fn;
    }
  };
  const ctx = {
    window: page,
    document,
    pick: () => selected,
    Date: { now: () => now },
    console: {
      debug: (s: string) => messages.push(JSON.parse(s.slice('__STUDYDESK_RATE__'.length)))
    },
    setInterval: (fn: () => void) => {
      tick = fn;
    }
  };
  const script = (navigate = false) =>
    runInNewContext(
      buildPlaybackRateWatcher('function __sdPickVideo() { return pick(); }', target, navigate),
      ctx
    );
  return {
    FakeVideo,
    messages,
    page,
    script,
    select: (v: FakeVideo) => {
      selected = v;
      tick();
    },
    advance: (ms: number) => {
      now += ms;
    },
    interact: () => documentListeners.pointerdown?.()
  };
}

describe('page playback rate synchronization', () => {
  it('applies both rates to the elected video and preserves them on replacement and navigation', () => {
    const h = harness();
    const first = new h.FakeVideo();
    const second = new h.FakeVideo();
    h.script();
    h.select(first);
    expect([first.defaultPlaybackRate, first.playbackRate]).toEqual([3, 3]);
    h.select(second);
    expect([second.defaultPlaybackRate, second.playbackRate]).toEqual([3, 3]);
    second.playbackRate = 1;
    second.emit('loadedmetadata');
    expect(second.playbackRate).toBe(3);
    second.playbackRate = 1;
    second.emit('playing');
    expect(second.playbackRate).toBe(3);
    h.script(true);
    expect(second.playbackRate).toBe(3);
  });
  it('restores initialization resets while reporting stable manual changes', () => {
    const h = harness();
    const video = new h.FakeVideo();
    h.script();
    h.select(video);
    video.playbackRate = 1;
    video.emit('ratechange');
    expect(video.playbackRate).toBe(3);
    expect(h.messages.some((m) => m.rate === 1 && !m.manual)).toBe(true);
    h.advance(2500);
    video.playbackRate = 1.5;
    video.emit('ratechange');
    expect(h.messages.at(-1)).toEqual({ rate: 1.5, manual: true });
    const next = new h.FakeVideo();
    h.select(next);
    expect(next.playbackRate).toBe(1.5);
  });
  it('honours a user interaction during initialization', () => {
    const h = harness();
    const video = new h.FakeVideo();
    h.script();
    h.select(video);
    h.interact();
    video.playbackRate = 1;
    video.emit('ratechange');
    expect(video.playbackRate).toBe(1);
    expect(h.messages.at(-1)).toEqual({ rate: 1, manual: true });
  });
  it('does not overwrite the existing rate until a target is known', () => {
    const h = harness(null);
    const video = new h.FakeVideo();
    video.playbackRate = 1.75;
    h.script();
    h.select(video);
    expect(video.playbackRate).toBe(1.75);
  });
});
