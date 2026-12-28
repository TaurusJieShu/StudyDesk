import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const noop = (): void => undefined;
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/studydesk-v075-shortcuts-mock',
    setPath: noop,
    setName: noop,
    commandLine: { appendSwitch: noop },
    requestSingleInstanceLock: () => true,
    whenReady: () => new Promise(() => undefined),
    on: noop,
    quit: noop,
    exit: noop
  };
  class FakeBrowserWindow {}
  return {
    app,
    BrowserWindow: FakeBrowserWindow,
    Menu: { setApplicationMenu: noop, buildFromTemplate: () => ({}) },
    WebContentsView: class {},
    dialog: {},
    ipcMain: { handle: noop, on: noop },
    nativeTheme: {},
    session: { defaultSession: {}, fromPartition: () => ({}) },
    protocol: { registerSchemesAsPrivileged: noop, handle: noop },
    clipboard: {},
    shell: {}
  };
});

import { shouldPassKeyToWebPage, shouldTrackVideoShortcutHold } from '../../src/main/main';
import {
  VIDEO_PICKER_FN,
  createWebCapturePlugin,
  type CourseInputState,
  type WebContentsLike
} from '../../src/plugins/web-capture';
import {
  BOOST_RATE,
  HOLD_THRESHOLD_MS,
  SHORTCUT_HUD_ID,
  SHORTCUT_RATE_MAX,
  SHORTCUT_RATE_MIN,
  SHORTCUT_RATE_STEP,
  SHORTCUT_SEEK_JUMP_SECONDS,
  SHORTCUT_SEEK_STEP_SECONDS,
  SHORTCUT_STATE_CONSOLE_PREFIX,
  buildVideoShortcutsScript,
  clampSeekTarget,
  clampShortcutRate,
  createVideoShortcutController,
  formatBoostHudMessage,
  formatShortcutRate,
  parseShortcutMessage,
  stepShortcutRate,
  type ShortcutCommand,
  type ShortcutFocusState,
  type ShortcutKeyEventLike,
  type ShortcutVideoLike
} from '../../src/plugins/web-capture/shortcuts';

function press(key: string, init: Partial<ShortcutKeyEventLike> = {}): ShortcutKeyEventLike {
  return { key, ...init };
}

const ALL_SHORTCUT_KEYS = ['ArrowRight', 'ArrowLeft', 'j', 'l', 'k', ' ', '[', ']', '\\', 'm', 't'];

interface FakeVideo extends ShortcutVideoLike {
  playCalls: number;
  pauseCalls: number;
}

interface ControllerHarness {
  controller: ReturnType<typeof createVideoShortcutController>;
  video: FakeVideo;
  focus: ShortcutFocusState;
  huds: string[];
  boostHuds: number[];
  rateChanges: number[];
  commands: ShortcutCommand[];
  advance(ms: number): void;
  tick(ms: number): void;
  hideBoostCalls(): number;
  setSpaceOwned(value: boolean): void;
  setVideoPresent(value: boolean): void;
}

function makeControllerHarness(overrides: Partial<FakeVideo> = {}): ControllerHarness {
  let nowMs = 0;
  let timerSeq = 0;
  let videoPresent = true;
  let spaceOwned = false;
  let hideBoostCount = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const huds: string[] = [];
  const boostHuds: number[] = [];
  const rateChanges: number[] = [];
  const commands: ShortcutCommand[] = [];
  const focus: ShortcutFocusState = { editable: false, composing: false, known: true };
  const video: FakeVideo = {
    playbackRate: 1,
    currentTime: 0,
    duration: 100,
    paused: false,
    playCalls: 0,
    pauseCalls: 0,
    play() {
      this.playCalls += 1;
      this.paused = false;
      return Promise.resolve();
    },
    pause() {
      this.pauseCalls += 1;
      this.paused = true;
    },
    ...overrides
  };
  const controller = createVideoShortcutController({
    getVideo: () => (videoPresent ? video : null),
    getFocusState: () => focus,
    isSpaceOwnedByPage: () => spaceOwned,
    now: () => nowMs,
    schedule: (fn, ms) => {
      timerSeq += 1;
      timers.set(timerSeq, { at: nowMs + ms, fn });
      return timerSeq;
    },
    cancelSchedule: (handle) => {
      timers.delete(Number(handle));
    },
    showHud: (text) => huds.push(text),
    showBoost: (rate) => boostHuds.push(rate),
    hideBoost: () => {
      hideBoostCount += 1;
    },
    onRateChanged: (rate) => rateChanges.push(rate),
    onCommand: (command) => commands.push(command),
    holdThresholdMs: HOLD_THRESHOLD_MS,
    boostRate: BOOST_RATE,
    seekStepSeconds: SHORTCUT_SEEK_STEP_SECONDS
  });
  const runDueTimers = (): void => {
    for (;;) {
      let due: [number, { at: number; fn: () => void }] | null = null;
      for (const entry of timers) {
        if (entry[1].at <= nowMs && (!due || entry[1].at < due[1].at)) due = entry;
      }
      if (!due) return;
      timers.delete(due[0]);
      due[1].fn();
    }
  };
  return {
    controller,
    video,
    focus,
    huds,
    boostHuds,
    rateChanges,
    commands,
    advance: (ms) => {
      nowMs += ms;
      runDueTimers();
    },
    tick: (ms) => {
      nowMs += ms;
    },
    hideBoostCalls: () => hideBoostCount,
    setSpaceOwned: (value) => {
      spaceOwned = value;
    },
    setVideoPresent: (value) => {
      videoPresent = value;
    }
  };
}

describe('video shortcut constants and pure helpers', () => {
  it('pins the W34 contract constants', () => {
    expect(HOLD_THRESHOLD_MS).toBe(240);
    expect(BOOST_RATE).toBe(3);
    expect(SHORTCUT_RATE_MIN).toBe(0.5);
    expect(SHORTCUT_RATE_MAX).toBe(3);
    expect(SHORTCUT_RATE_STEP).toBe(0.25);
    expect(SHORTCUT_SEEK_STEP_SECONDS).toBe(5);
    expect(SHORTCUT_SEEK_JUMP_SECONDS).toBe(10);
    expect(SHORTCUT_HUD_ID).toBe('studydesk-video-shortcut-hud');
  });

  it('clamps seek targets, rates and formats HUD labels', () => {
    expect(clampSeekTarget(12, 100, 5)).toBe(17);
    expect(clampSeekTarget(98, 100, 5)).toBe(100);
    expect(clampSeekTarget(3, 100, -5)).toBe(0);
    expect(clampSeekTarget(50, Number.POSITIVE_INFINITY, 5)).toBe(55);
    expect(clampSeekTarget(Number.NaN, 100, 5)).toBe(5);
    expect(clampShortcutRate(10)).toBe(3);
    expect(clampShortcutRate(0.1)).toBe(0.5);
    expect(clampShortcutRate(Number.NaN)).toBe(1);
    expect(stepShortcutRate(2.9, 0.25)).toBe(3);
    expect(stepShortcutRate(0.6, -0.25)).toBe(0.5);
    expect(formatShortcutRate(3)).toBe('3.0x');
    expect(formatShortcutRate(1.25)).toBe('1.25x');
    expect(formatShortcutRate(0.5)).toBe('0.5x');
    expect(formatBoostHudMessage(1.5)).toBe('⏩ 3.0x 倍速快进（松开恢复 1.5x）');
  });
});

describe('ArrowRight hold-to-3x and short-press state machine', () => {
  it('short press under 240ms seeks +5s (clamped) and never engages 3x', () => {
    const h = makeControllerHarness();
    h.video.currentTime = 12;
    expect(h.controller.keyDown(press('ArrowRight'))).toBe(true);
    expect(h.controller.getState()).toMatchObject({
      pressedAt: 0,
      savedRate: 1,
      boostActive: false,
      heldKey: 'ArrowRight',
      timerPending: true
    });
    h.advance(239);
    expect(h.video.playbackRate).toBe(1);
    expect(h.video.currentTime).toBe(12);
    expect(h.controller.keyUp(press('ArrowRight'))).toBe(true);
    expect(h.video.currentTime).toBe(17);
    expect(h.video.playbackRate).toBe(1);
    expect(h.huds).toEqual(['+5s']);
    expect(h.boostHuds).toEqual([]);
    expect(h.rateChanges).toEqual([]);
    expect(h.controller.getState()).toMatchObject({
      pressedAt: null,
      heldKey: null,
      boostActive: false,
      timerPending: false
    });

    h.video.currentTime = 98;
    h.controller.keyDown(press('ArrowRight'));
    h.controller.keyUp(press('ArrowRight'));
    expect(h.video.currentTime).toBe(100);
  });

  it('long press from 1.25x boosts to 3.0x, ignores repeat keydown, restores 1.25x exactly', () => {
    const h = makeControllerHarness({ playbackRate: 1.25, currentTime: 30 });
    expect(h.controller.keyDown(press('ArrowRight'))).toBe(true);
    const firstPressedAt = h.controller.getState().pressedAt;
    h.advance(120);
    expect(h.controller.keyDown(press('ArrowRight', { repeat: true }))).toBe(true);
    expect(h.controller.getState().pressedAt).toBe(firstPressedAt);
    expect(h.controller.getState().savedRate).toBe(1.25);
    expect(h.controller.getState().timerPending).toBe(true);
    h.advance(120);
    expect(h.video.playbackRate).toBe(3);
    expect(h.controller.isBoostActive()).toBe(true);
    expect(h.boostHuds).toEqual([1.25]);
    expect(h.rateChanges).toEqual([3]);
    expect(h.controller.keyDown(press('ArrowRight', { repeat: true }))).toBe(true);
    expect(h.controller.getState().boostActive).toBe(true);
    expect(h.controller.keyUp(press('ArrowRight'))).toBe(true);
    expect(h.video.playbackRate).toBe(1.25);
    expect(h.controller.isBoostActive()).toBe(false);
    expect(h.boostHuds).toEqual([1.25]);
    expect(h.rateChanges).toEqual([3, 1.25]);
    expect(h.hideBoostCalls()).toBe(1);
    expect(h.huds).toEqual([]);
    expect(h.video.currentTime).toBe(30);
  });

  it('does not force play or change rate when holding on a paused video', () => {
    const h = makeControllerHarness({ paused: true, playbackRate: 1.5 });
    expect(h.controller.keyDown(press('ArrowRight'))).toBe(true);
    h.advance(HOLD_THRESHOLD_MS);
    expect(h.video.paused).toBe(true);
    expect(h.video.playCalls).toBe(0);
    expect(h.video.playbackRate).toBe(1.5);
    expect(h.controller.isBoostActive()).toBe(false);
    expect(h.boostHuds).toEqual([]);
    expect(h.rateChanges).toEqual([]);
    expect(h.controller.keyUp(press('ArrowRight'))).toBe(true);
    expect(h.video.currentTime).toBe(0);
    expect(h.huds).toEqual([]);
  });

  it('restores the saved rate on keyup even when the site changed the rate mid-hold', () => {
    const h = makeControllerHarness({ playbackRate: 1.25 });
    h.controller.keyDown(press('ArrowRight'));
    h.video.playbackRate = 2.5;
    h.advance(HOLD_THRESHOLD_MS);
    expect(h.video.playbackRate).toBe(3);
    h.controller.keyUp(press('ArrowRight'));
    expect(h.video.playbackRate).toBe(1.25);
  });

  it('boosts if the timer callback lagged and keyup arrives at/after the 240ms threshold', () => {
    const h = makeControllerHarness({ playbackRate: 1.5 });
    h.controller.keyDown(press('ArrowRight'));
    h.tick(HOLD_THRESHOLD_MS);
    expect(h.video.playbackRate).toBe(1.5);
    expect(h.controller.keyUp(press('ArrowRight'))).toBe(true);
    expect(h.rateChanges).toEqual([3, 1.5]);
    expect(h.boostHuds).toEqual([1.5]);
    expect(h.hideBoostCalls()).toBe(1);
    expect(h.video.playbackRate).toBe(1.5);
    expect(h.huds).toEqual([]);
  });

  it('blur forces 3x exit, restores saved rate and swallows the late keyup', () => {
    const h = makeControllerHarness({ playbackRate: 1.5, currentTime: 40 });
    h.controller.keyDown(press('ArrowRight'));
    h.advance(HOLD_THRESHOLD_MS);
    expect(h.video.playbackRate).toBe(3);
    expect(h.controller.release({ reason: 'blur' })).toBe(true);
    expect(h.video.playbackRate).toBe(1.5);
    expect(h.controller.isBoostActive()).toBe(false);
    expect(h.hideBoostCalls()).toBe(1);
    expect(h.rateChanges).toEqual([3, 1.5]);
    expect(h.controller.keyUp(press('ArrowRight'))).toBe(true);
    expect(h.video.currentTime).toBe(40);
    expect(h.huds).toEqual([]);
  });

  it('visibilitychange(hidden) style release exits boost and restores the original rate', () => {
    const h = makeControllerHarness({ playbackRate: 1.75 });
    h.controller.keyDown(press('ArrowRight'));
    h.advance(HOLD_THRESHOLD_MS + 10);
    expect(h.video.playbackRate).toBe(3);
    expect(h.controller.release({ reason: 'visibility' })).toBe(true);
    expect(h.video.playbackRate).toBe(1.75);
    expect(h.controller.isBoostActive()).toBe(false);
    expect(h.hideBoostCalls()).toBe(1);
  });

  it('pagehide exits boost and restores the original rate', () => {
    const h = makeControllerHarness({ playbackRate: 1.1 });
    h.controller.keyDown(press('ArrowRight'));
    h.advance(HOLD_THRESHOLD_MS);
    expect(h.video.playbackRate).toBe(3);
    expect(h.controller.release({ reason: 'pagehide' })).toBe(true);
    expect(h.video.playbackRate).toBe(1.1);
    expect(h.controller.isBoostActive()).toBe(false);
    expect(h.rateChanges).toEqual([3, 1.1]);
    expect(h.hideBoostCalls()).toBe(1);
  });

  it('blur before the threshold cancels the pending short press without seeking', () => {
    const h = makeControllerHarness({ currentTime: 20 });
    h.controller.keyDown(press('ArrowRight'));
    h.advance(100);
    expect(h.controller.release({ reason: 'blur' })).toBe(true);
    expect(h.video.currentTime).toBe(20);
    expect(h.controller.getState()).toMatchObject({ pressedAt: null, heldKey: null });
    expect(h.controller.keyUp(press('ArrowRight'))).toBe(true);
    expect(h.video.currentTime).toBe(20);
    expect(h.huds).toEqual([]);
    h.advance(500);
    expect(h.video.playbackRate).toBe(1);
    expect(h.boostHuds).toEqual([]);
  });

  it('onlyIfBoost releases never cancel a pending short press', () => {
    const h = makeControllerHarness({ currentTime: 20 });
    h.controller.keyDown(press('ArrowRight'));
    expect(h.controller.release({ onlyIfBoost: true, pressedAtUpperBound: 0 })).toBe(false);
    expect(h.controller.getState().heldKey).toBe('ArrowRight');
    expect(h.controller.keyUp(press('ArrowRight'))).toBe(true);
    expect(h.video.currentTime).toBe(25);
    expect(h.huds).toEqual(['+5s']);
  });

  it('ignores a stale keyup release notification for an older press', () => {
    const h = makeControllerHarness({ playbackRate: 1.25 });
    h.controller.keyDown(press('ArrowRight'));
    h.advance(HOLD_THRESHOLD_MS);
    expect(h.controller.release({ reason: 'blur' })).toBe(true);
    h.advance(100);
    expect(h.controller.keyDown(press('ArrowRight'))).toBe(true);
    h.advance(HOLD_THRESHOLD_MS);
    expect(h.video.playbackRate).toBe(3);
    expect(h.controller.release({ onlyIfBoost: true, pressedAtUpperBound: 0 })).toBe(false);
    expect(h.controller.isBoostActive()).toBe(true);
    expect(h.video.playbackRate).toBe(3);
    expect(h.controller.keyUp(press('ArrowRight'))).toBe(true);
    expect(h.video.playbackRate).toBe(1.25);
  });

  it('restores rate and hides the pill even when the video element vanished', () => {
    const h = makeControllerHarness({ playbackRate: 1.5 });
    h.controller.keyDown(press('ArrowRight'));
    h.advance(HOLD_THRESHOLD_MS);
    h.setVideoPresent(false);
    expect(h.controller.release({ reason: 'pagehide' })).toBe(true);
    expect(h.rateChanges).toEqual([3, 1.5]);
    expect(h.hideBoostCalls()).toBe(1);
    expect(h.controller.isBoostActive()).toBe(false);
  });
});

describe('focus, IME, cross-origin iframe and modifier gating', () => {
  it('editable, composing and unknown focus states let every shortcut pass through', () => {
    for (const mode of ['editable', 'composing', 'unknown'] as const) {
      const h = makeControllerHarness({ playbackRate: 1.25, currentTime: 30 });
      if (mode === 'editable') h.focus.editable = true;
      if (mode === 'composing') h.focus.composing = true;
      if (mode === 'unknown') h.focus.known = false;
      for (const key of ALL_SHORTCUT_KEYS) {
        expect(h.controller.keyDown(press(key))).toBe(false);
        expect(h.controller.keyUp(press(key))).toBe(false);
      }
      expect(h.video.playbackRate).toBe(1.25);
      expect(h.video.currentTime).toBe(30);
      expect(h.huds).toEqual([]);
      expect(h.commands).toEqual([]);
      expect(h.controller.getState().pressedAt).toBeNull();
    }
  });

  it('passes keys through while the keyboard event reports IME composition', () => {
    const h = makeControllerHarness({ currentTime: 10 });
    for (const key of ['ArrowRight', 'ArrowLeft', 'k', '[', 'm', 't']) {
      expect(h.controller.keyDown(press(key, { isComposing: true }))).toBe(false);
    }
    expect(h.video.currentTime).toBe(10);
    expect(h.commands).toEqual([]);
    expect(h.huds).toEqual([]);
  });

  it('modifier chords (Cmd/Ctrl/Alt/Shift) never trigger shortcuts', () => {
    const h = makeControllerHarness({ playbackRate: 1.5, currentTime: 20 });
    expect(h.controller.keyDown(press('ArrowRight', { metaKey: true }))).toBe(false);
    expect(h.controller.keyDown(press('ArrowLeft', { ctrlKey: true }))).toBe(false);
    expect(h.controller.keyDown(press('m', { ctrlKey: true }))).toBe(false);
    expect(h.controller.keyDown(press('k', { altKey: true }))).toBe(false);
    expect(h.controller.keyDown(press(']', { shiftKey: true }))).toBe(false);
    expect(h.controller.keyDown(press('ArrowRight', { shiftKey: true }))).toBe(false);
    expect(h.controller.keyUp(press('ArrowRight'))).toBe(false);
    expect(h.controller.getState()).toMatchObject({
      pressedAt: null,
      savedRate: 1,
      boostActive: false
    });
    expect(h.video.playbackRate).toBe(1.5);
    expect(h.video.currentTime).toBe(20);
    expect(h.huds).toEqual([]);
  });
});

describe('watch-course shortcut commands', () => {
  it('ArrowLeft short press seeks -5s and clamps at zero; holding it does not repeat-seek', () => {
    const h = makeControllerHarness({ currentTime: 3 });
    expect(h.controller.keyDown(press('ArrowLeft'))).toBe(true);
    h.advance(50);
    expect(h.controller.keyUp(press('ArrowLeft'))).toBe(true);
    expect(h.video.currentTime).toBe(0);
    expect(h.huds).toEqual(['-5s']);

    h.video.currentTime = 30;
    h.controller.keyDown(press('ArrowLeft'));
    h.controller.keyUp(press('ArrowLeft'));
    expect(h.video.currentTime).toBe(25);

    h.controller.keyDown(press('ArrowLeft'));
    h.advance(HOLD_THRESHOLD_MS);
    h.controller.keyUp(press('ArrowLeft'));
    expect(h.video.currentTime).toBe(25);
    expect(h.huds).toEqual(['-5s', '-5s']);
  });

  it('J / L seek -10s / +10s with HUD and duration clamps', () => {
    const h = makeControllerHarness({ currentTime: 50, duration: 100 });
    expect(h.controller.keyDown(press('l'))).toBe(true);
    expect(h.video.currentTime).toBe(60);
    expect(h.controller.keyDown(press('J'))).toBe(true);
    expect(h.video.currentTime).toBe(50);
    h.video.currentTime = 96;
    h.controller.keyDown(press('L'));
    expect(h.video.currentTime).toBe(100);
    h.video.currentTime = 4;
    h.controller.keyDown(press('j'));
    expect(h.video.currentTime).toBe(0);
    expect(h.huds).toEqual(['+10s', '-10s', '+10s', '-10s']);
  });

  it('[ / ] step rate by 0.25x and clamp to 0.5x - 3.0x with HUD and state callbacks', () => {
    const h = makeControllerHarness({ playbackRate: 1 });
    expect(h.controller.keyDown(press(']'))).toBe(true);
    expect(h.video.playbackRate).toBe(1.25);
    expect(h.huds.at(-1)).toBe('1.25x');
    expect(h.rateChanges).toEqual([1.25]);
    h.video.playbackRate = 2.9;
    h.controller.keyDown(press(']'));
    expect(h.video.playbackRate).toBe(3);
    h.controller.keyDown(press(']'));
    expect(h.video.playbackRate).toBe(3);
    expect(h.huds.at(-1)).toBe('3.0x');
    h.video.playbackRate = 0.6;
    h.controller.keyDown(press('['));
    expect(h.video.playbackRate).toBe(0.5);
    h.controller.keyDown(press('['));
    expect(h.video.playbackRate).toBe(0.5);
    expect(h.huds.at(-1)).toBe('0.5x');
    expect(h.rateChanges).toEqual([1.25, 3, 3, 0.5, 0.5]);
  });

  it('backslash resets playbackRate to 1.0x with HUD and state callback', () => {
    const h = makeControllerHarness({ playbackRate: 1.75 });
    expect(h.controller.keyDown(press('\\'))).toBe(true);
    expect(h.video.playbackRate).toBe(1);
    expect(h.huds).toEqual(['1.0x']);
    expect(h.rateChanges).toEqual([1]);
  });

  it('K toggles play and pause', () => {
    const h = makeControllerHarness({ paused: true });
    expect(h.controller.keyDown(press('k'))).toBe(true);
    expect(h.video.paused).toBe(false);
    expect(h.video.playCalls).toBe(1);
    expect(h.controller.keyDown(press('K'))).toBe(true);
    expect(h.video.paused).toBe(true);
    expect(h.video.pauseCalls).toBe(1);
  });

  it('Space toggles play only when the page does not own it; K is always ours', () => {
    const h = makeControllerHarness({ paused: true });
    h.setSpaceOwned(true);
    expect(h.controller.keyDown(press(' '))).toBe(false);
    expect(h.controller.keyDown(press('Space'))).toBe(false);
    expect(h.video.playCalls).toBe(0);
    h.setSpaceOwned(false);
    expect(h.controller.keyDown(press(' '))).toBe(true);
    expect(h.video.playCalls).toBe(1);
    h.setSpaceOwned(true);
    expect(h.controller.keyDown(press('k'))).toBe(true);
    expect(h.video.pauseCalls).toBe(1);
  });

  it('M and T dispatch exact host commands for mute and theater', () => {
    const h = makeControllerHarness();
    expect(h.controller.keyDown(press('m'))).toBe(true);
    expect(h.controller.keyDown(press('T'))).toBe(true);
    expect(h.commands).toEqual([{ kind: 'toggle-mute' }, { kind: 'toggle-theater' }]);
    expect(h.huds).toEqual([]);
    expect(h.rateChanges).toEqual([]);
  });

  it('shortcuts pass through untouched when no video is present', () => {
    const h = makeControllerHarness();
    h.setVideoPresent(false);
    for (const key of ALL_SHORTCUT_KEYS) {
      expect(h.controller.keyDown(press(key))).toBe(false);
    }
    expect(h.commands).toEqual([]);
    expect(h.huds).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Injected page script harness (minimal DOM, no jsdom)
// ---------------------------------------------------------------------------

type FakeListener = (event: unknown) => void;

interface FakeKeyboardEvent {
  key: string;
  repeat?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  defaultPrevented: boolean;
  propagationStopped: boolean;
  preventDefault(): void;
  stopImmediatePropagation(): void;
  stopPropagation(): void;
}

function makeKeyEvent(key: string, init: Partial<FakeKeyboardEvent> = {}): FakeKeyboardEvent {
  const event: FakeKeyboardEvent = {
    key,
    repeat: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      event.defaultPrevented = true;
    },
    stopImmediatePropagation() {
      event.propagationStopped = true;
    },
    stopPropagation() {
      event.propagationStopped = true;
    },
    ...init
  };
  return event;
}

interface FakeShadowRoot {
  children: FakeElement[];
  activeElement: FakeElement | null;
  appendChild(child: FakeElement): FakeElement;
  querySelector(selector: string): FakeElement | null;
  querySelectorAll(selector: string): FakeElement[];
}

interface FakeElement {
  tagName: string;
  id: string;
  className: string;
  textContent: string;
  style: { cssText: string };
  attrs: Map<string, string>;
  children: FakeElement[];
  parentNode: FakeElement | null;
  shadowRoot: FakeShadowRoot | null;
  contentDocument: FakeDocument | null;
  contentWindow: FakeWindow | null;
  isContentEditable: boolean;
  paused: boolean;
  playbackRate: number;
  currentTime: number;
  duration: number;
  readyState: number;
  playCalls: number;
  pauseCalls: number;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
  appendChild(child: FakeElement): FakeElement;
  attachShadow(init: { mode: string }): FakeShadowRoot;
  querySelectorAll(selector: string): FakeElement[];
  querySelector(selector: string): FakeElement | null;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
  play(): Promise<void>;
  pause(): void;
}

interface ShortcutPageApi {
  installed: boolean;
  state(): {
    pressedAt: number | null;
    savedRate: number;
    boostActive: boolean;
    heldKey: string | null;
  };
  release(reason?: string, pressedAtUpperBound?: number): boolean;
  releaseAll(reason?: string): boolean;
}

interface FakeWindow {
  innerWidth: number;
  innerHeight: number;
  document: FakeDocument;
  __studydeskInputState?: { editable: boolean; composing: boolean; known: boolean };
  __studydeskActiveVideo?: FakeElement;
  __studydeskVideoShortcuts?: ShortcutPageApi;
  addEventListener(type: string, listener: FakeListener, capture?: boolean): void;
  dispatch(type: string, event: unknown): void;
  listenerCount(type: string): number;
  [key: string]: unknown;
}

interface FakeDocument {
  documentElement: FakeElement;
  head: FakeElement;
  body: FakeElement;
  activeElement: FakeElement | null;
  hidden: boolean;
  visibilityState: string;
  fullscreenElement: FakeElement | null;
  all: FakeElement[];
  createElement(tagName: string): FakeElement;
  getElementById(id: string): FakeElement | null;
  querySelectorAll(selector: string): FakeElement[];
  querySelector(selector: string): FakeElement | null;
  addEventListener(type: string, listener: FakeListener, capture?: boolean): void;
  dispatch(type: string, event: unknown): void;
  listenerCount(type: string): number;
}

function matchesSelector(element: FakeElement, selector: string): boolean {
  if (selector === '*') return true;
  if (selector.startsWith('.')) {
    return String(element.className).split(/\s+/).includes(selector.slice(1));
  }
  return element.tagName === selector.toUpperCase();
}

function makeListenerHub(): {
  add(type: string, listener: FakeListener): void;
  dispatch(type: string, event: unknown): void;
  count(type: string): number;
} {
  const listeners = new Map<string, FakeListener[]>();
  return {
    add: (type, listener) => {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
    dispatch: (type, event) => {
      for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
    },
    count: (type) => (listeners.get(type) ?? []).length
  };
}

function makeFakeDocument(): FakeDocument {
  const hub = makeListenerHub();
  const all: FakeElement[] = [];
  const doc: FakeDocument = {
    documentElement: null as unknown as FakeElement,
    head: null as unknown as FakeElement,
    body: null as unknown as FakeElement,
    activeElement: null,
    hidden: false,
    visibilityState: 'visible',
    fullscreenElement: null,
    all,
    createElement: (tagName) => makeFakeElement(tagName, all),
    getElementById: (id) => all.find((element) => element.id === id) ?? null,
    querySelectorAll: (selector) => all.filter((element) => matchesSelector(element, selector)),
    querySelector: (selector) => all.find((element) => matchesSelector(element, selector)) ?? null,
    addEventListener: (type, listener) => hub.add(type, listener),
    dispatch: (type, event) => hub.dispatch(type, event),
    listenerCount: (type) => hub.count(type)
  };
  doc.documentElement = doc.createElement('html');
  doc.head = doc.createElement('head');
  doc.body = doc.createElement('body');
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);
  doc.activeElement = doc.body;
  return doc;
}

function makeFakeElement(tagName: string, registry: FakeElement[]): FakeElement {
  const element: FakeElement = {
    tagName: tagName.toUpperCase(),
    id: '',
    className: '',
    textContent: '',
    style: { cssText: '' },
    attrs: new Map<string, string>(),
    children: [],
    parentNode: null,
    shadowRoot: null,
    contentDocument: null,
    contentWindow: null,
    isContentEditable: false,
    paused: false,
    playbackRate: 1,
    currentTime: 0,
    duration: 100,
    readyState: 4,
    playCalls: 0,
    pauseCalls: 0,
    setAttribute(name, value) {
      element.attrs.set(name, String(value));
    },
    getAttribute(name) {
      return element.attrs.has(name) ? (element.attrs.get(name) as string) : null;
    },
    removeAttribute(name) {
      element.attrs.delete(name);
    },
    appendChild(child) {
      child.parentNode = element;
      element.children.push(child);
      return child;
    },
    attachShadow() {
      const shadow: FakeShadowRoot = {
        children: [],
        activeElement: null,
        appendChild(child) {
          shadow.children.push(child);
          return child;
        },
        querySelector(selector) {
          return shadow.children.find((child) => matchesSelector(child, selector)) ?? null;
        },
        querySelectorAll(selector) {
          return shadow.children.filter((child) => matchesSelector(child, selector));
        }
      };
      element.shadowRoot = shadow;
      return shadow;
    },
    querySelectorAll(selector) {
      const found: FakeElement[] = [];
      const walk = (node: FakeElement): void => {
        for (const child of node.children) {
          if (matchesSelector(child, selector)) found.push(child);
          walk(child);
          if (child.shadowRoot) {
            for (const shadowChild of child.shadowRoot.children) {
              if (matchesSelector(shadowChild, selector)) found.push(shadowChild);
            }
          }
        }
      };
      walk(element);
      return found;
    },
    querySelector(selector) {
      return element.querySelectorAll(selector)[0] ?? null;
    },
    getBoundingClientRect() {
      if (element.tagName === 'VIDEO') {
        return { left: 0, top: 0, width: 640, height: 360 };
      }
      return { left: 0, top: 0, width: 100, height: 100 };
    },
    play() {
      element.playCalls += 1;
      element.paused = false;
      return Promise.resolve();
    },
    pause() {
      element.pauseCalls += 1;
      element.paused = true;
    }
  };
  registry.push(element);
  return element;
}

function makeFakeWindow(doc: FakeDocument): FakeWindow {
  const hub = makeListenerHub();
  const win: FakeWindow = {
    innerWidth: 1280,
    innerHeight: 720,
    document: doc,
    addEventListener: (type, listener) => hub.add(type, listener),
    dispatch: (type, event) => hub.dispatch(type, event),
    listenerCount: (type) => hub.count(type)
  };
  return win;
}

class ManualScheduler {
  private now = 0;
  private seq = 0;
  private readonly tasks = new Map<number, { at: number; fn: () => void }>();

  setTimeout = (fn: () => void, ms?: number): number => {
    this.seq += 1;
    this.tasks.set(this.seq, { at: this.now + (Number(ms) || 0), fn });
    return this.seq;
  };

  clearTimeout = (id: number): void => {
    this.tasks.delete(Number(id));
  };

  advance(ms: number): void {
    this.now += ms;
    for (;;) {
      let due: [number, { at: number; fn: () => void }] | null = null;
      for (const entry of this.tasks) {
        if (entry[1].at <= this.now && (!due || entry[1].at < due[1].at)) due = entry;
      }
      if (!due) return;
      this.tasks.delete(due[0]);
      due[1].fn();
    }
  }
}

interface ShortcutsPage {
  win: FakeWindow;
  doc: FakeDocument;
  video: FakeElement;
  logs: string[];
  scheduler: ManualScheduler;
  installed: boolean;
  dispatchKey(
    type: 'keydown' | 'keyup',
    key: string,
    init?: Partial<FakeKeyboardEvent>
  ): FakeKeyboardEvent;
  hud(): FakeElement | null;
  hudPill(): FakeElement | null;
}

function runShortcutsScript(): boolean {
  const run = new Function(
    'window',
    'document',
    `return ${buildVideoShortcutsScript({ videoPickerSource: VIDEO_PICKER_FN })};`
  ) as (win: FakeWindow, doc: FakeDocument) => boolean;
  return run(makeFakeWindow(makeFakeDocument()), makeFakeDocument());
}

function makeShortcutsPage(options: { video?: Partial<FakeElement> } = {}): ShortcutsPage {
  const doc = makeFakeDocument();
  const win = makeFakeWindow(doc);
  const logs: string[] = [];
  const scheduler = new ManualScheduler();
  const video = doc.createElement('video');
  Object.assign(video, options.video ?? {});
  doc.body.appendChild(video);
  const run = new Function(
    'window',
    'document',
    'console',
    'setTimeout',
    'clearTimeout',
    'MutationObserver',
    `return ${buildVideoShortcutsScript({ videoPickerSource: VIDEO_PICKER_FN })};`
  ) as (
    win: FakeWindow,
    doc: FakeDocument,
    consoleObj: { debug: (message: string) => void },
    setTimeoutFn: (fn: () => void, ms?: number) => number,
    clearTimeoutFn: (id: number) => void,
    mutationObserver: undefined
  ) => boolean;
  const installed = run(
    win,
    doc,
    { debug: (message) => logs.push(message) },
    scheduler.setTimeout,
    scheduler.clearTimeout,
    undefined
  );
  return {
    win,
    doc,
    video,
    logs,
    scheduler,
    installed,
    dispatchKey: (type, key, init) => {
      const event = makeKeyEvent(key, init);
      win.dispatch(type, event);
      return event;
    },
    hud: () => doc.getElementById(SHORTCUT_HUD_ID),
    hudPill: () => {
      const host = doc.getElementById(SHORTCUT_HUD_ID);
      if (!host || !host.shadowRoot) return null;
      return host.shadowRoot.querySelector('.studydesk-shortcut-pill');
    }
  };
}

describe('injected course-page shortcuts script', () => {
  it('is valid JavaScript and carries the hold threshold, paper HUD and stuck-guards', () => {
    const script = buildVideoShortcutsScript({ videoPickerSource: VIDEO_PICKER_FN });
    expect(() => new Function(script)).not.toThrow();
    expect(runShortcutsScript()).toBe(true);
    expect(script).toContain('240');
    expect(script).toContain('__sdPickVideo');
    expect(script).toContain('studydesk-video-shortcut-hud');
    expect(script).toContain('pointer-events: none');
    expect(script).toContain('data-visible');
    expect(script).toContain('keydown');
    expect(script).toContain('keyup');
    expect(script).toContain('blur');
    expect(script).toContain('visibilitychange');
    expect(script).toContain('pagehide');
    expect(script).toContain('stopImmediatePropagation');
    expect(script).toContain('preventDefault');
    expect(script).toContain('3.0x 倍速快进');
    expect(script).toContain('__studydeskVideoShortcuts');
  });

  it('installs once and validates every embedded helper function', () => {
    const page = makeShortcutsPage();
    expect(page.installed).toBe(true);
    expect(page.win.__studydeskVideoShortcuts?.installed).toBe(true);
    expect(page.win.listenerCount('keydown')).toBe(1);
    expect(page.win.listenerCount('keyup')).toBe(1);
    expect(page.win.listenerCount('blur')).toBe(1);
    expect(page.win.listenerCount('pagehide')).toBe(1);
    expect(page.doc.listenerCount('visibilitychange')).toBe(1);

    // Second injection (e.g. SPA re-install) must be a no-op.
    const again = new Function(
      'window',
      'document',
      'console',
      'setTimeout',
      'clearTimeout',
      `return ${buildVideoShortcutsScript({ videoPickerSource: VIDEO_PICKER_FN })};`
    ) as (
      win: FakeWindow,
      doc: FakeDocument,
      consoleObj: { debug: (message: string) => void },
      setTimeoutFn: (fn: () => void, ms?: number) => number,
      clearTimeoutFn: (id: number) => void
    ) => boolean;
    expect(
      again(
        page.win,
        page.doc,
        { debug: () => undefined },
        page.scheduler.setTimeout,
        page.scheduler.clearTimeout
      )
    ).toBe(true);
    expect(page.win.listenerCount('keydown')).toBe(1);
  });

  it('intercepts short-press ArrowRight: prevents default, seeks +5s and shows the +5s HUD', () => {
    const page = makeShortcutsPage({ video: { currentTime: 10, playbackRate: 1.25 } });
    const down = page.dispatchKey('keydown', 'ArrowRight');
    expect(down.defaultPrevented).toBe(true);
    expect(down.propagationStopped).toBe(true);
    page.scheduler.advance(100);
    const up = page.dispatchKey('keyup', 'ArrowRight');
    expect(up.defaultPrevented).toBe(true);
    expect(up.propagationStopped).toBe(true);
    expect(page.video.currentTime).toBe(15);
    expect(page.video.playbackRate).toBe(1.25);
    expect(page.hud()?.getAttribute('data-visible')).toBe('1');
    expect(page.hudPill()?.textContent).toBe('+5s');
    expect(page.logs).toEqual([]);
  });

  it('holds ArrowRight into 3.0x with the paper pill, emits rate sync and restores on keyup', () => {
    const page = makeShortcutsPage({ video: { playbackRate: 1.5, currentTime: 30 } });
    page.dispatchKey('keydown', 'ArrowRight');
    page.scheduler.advance(120);
    const repeat = page.dispatchKey('keydown', 'ArrowRight', { repeat: true });
    expect(repeat.defaultPrevented).toBe(true);
    page.scheduler.advance(120);
    expect(page.video.playbackRate).toBe(3);
    expect(page.win.__studydeskVideoShortcuts?.state()).toMatchObject({
      savedRate: 1.5,
      boostActive: true
    });
    expect(page.hud()?.getAttribute('data-visible')).toBe('1');
    expect(page.hud()?.getAttribute('data-boost')).toBe('1');
    expect(page.hudPill()?.textContent).toBe('⏩ 3.0x 倍速快进（松开恢复 1.5x）');
    expect(page.logs.at(-1)).toBe(
      `${SHORTCUT_STATE_CONSOLE_PREFIX}${JSON.stringify({ type: 'rate', rate: 3 })}`
    );
    const up = page.dispatchKey('keyup', 'ArrowRight');
    expect(up.defaultPrevented).toBe(true);
    expect(page.video.playbackRate).toBe(1.5);
    expect(page.win.__studydeskVideoShortcuts?.state().boostActive).toBe(false);
    expect(page.hud()?.getAttribute('data-visible')).toBeNull();
    expect(page.hud()?.getAttribute('data-boost')).toBeNull();
    expect(page.logs.at(-1)).toBe(
      `${SHORTCUT_STATE_CONSOLE_PREFIX}${JSON.stringify({ type: 'rate', rate: 1.5 })}`
    );
    expect(page.video.currentTime).toBe(30);
  });

  it('passes keys through for input/textarea/select/contentEditable and cross-origin iframes', () => {
    for (const tagName of ['input', 'textarea', 'select']) {
      const page = makeShortcutsPage({ video: { currentTime: 20 } });
      page.doc.activeElement = page.doc.createElement(tagName);
      const event = page.dispatchKey('keydown', 'ArrowRight');
      expect(event.defaultPrevented).toBe(false);
      expect(event.propagationStopped).toBe(false);
      page.dispatchKey('keyup', 'ArrowRight');
      expect(page.video.currentTime).toBe(20);
      expect(page.doc.getElementById(SHORTCUT_HUD_ID)).toBeNull();
    }
    {
      const page = makeShortcutsPage({ video: { currentTime: 20 } });
      const editable = page.doc.createElement('div');
      editable.isContentEditable = true;
      page.doc.activeElement = editable;
      expect(page.dispatchKey('keydown', 'k').defaultPrevented).toBe(false);
      expect(page.dispatchKey('keydown', 'm').defaultPrevented).toBe(false);
    }
    {
      const page = makeShortcutsPage({ video: { currentTime: 20 } });
      const frame = page.doc.createElement('iframe');
      page.doc.activeElement = frame;
      expect(page.dispatchKey('keydown', 'ArrowRight').defaultPrevented).toBe(false);
      expect(page.dispatchKey('keydown', 'j').defaultPrevented).toBe(false);
      expect(page.dispatchKey('keydown', 't').defaultPrevented).toBe(false);
    }
    {
      const page = makeShortcutsPage({ video: { currentTime: 20 } });
      page.win.__studydeskInputState = { editable: false, composing: true, known: true };
      expect(page.dispatchKey('keydown', 'ArrowRight').defaultPrevented).toBe(false);
      expect(page.dispatchKey('keydown', 'm').defaultPrevented).toBe(false);
      page.win.__studydeskInputState = { editable: false, composing: false, known: false };
      expect(page.dispatchKey('keydown', 'ArrowRight').defaultPrevented).toBe(false);
    }
  });

  it('keeps Space for a focused button but still lets K toggle playback', () => {
    const page = makeShortcutsPage({ video: { paused: true } });
    const button = page.doc.createElement('button');
    page.doc.body.appendChild(button);
    page.doc.activeElement = button;
    expect(page.dispatchKey('keydown', ' ').defaultPrevented).toBe(false);
    expect(page.video.playCalls).toBe(0);
    expect(page.dispatchKey('keydown', 'k').defaultPrevented).toBe(true);
    expect(page.video.playCalls).toBe(1);
    page.doc.activeElement = page.doc.body;
    expect(page.dispatchKey('keydown', ' ').defaultPrevented).toBe(true);
    expect(page.video.pauseCalls).toBe(1);
  });

  it('ignores modifier chords and IME composition at the event level', () => {
    const page = makeShortcutsPage({ video: { playbackRate: 1.25, currentTime: 20 } });
    for (const init of [
      { metaKey: true },
      { ctrlKey: true },
      { altKey: true },
      { shiftKey: true },
      { isComposing: true }
    ]) {
      const event = page.dispatchKey('keydown', 'ArrowRight', init);
      expect(event.defaultPrevented).toBe(false);
      page.dispatchKey('keyup', 'ArrowRight', init);
    }
    const ctrlM = page.dispatchKey('keydown', 'm', { ctrlKey: true });
    expect(ctrlM.defaultPrevented).toBe(false);
    expect(page.video.playbackRate).toBe(1.25);
    expect(page.video.currentTime).toBe(20);
  });

  it('window blur forces 3x exit and restores the original rate', () => {
    const page = makeShortcutsPage({ video: { playbackRate: 1.5, currentTime: 40 } });
    page.dispatchKey('keydown', 'ArrowRight');
    page.scheduler.advance(HOLD_THRESHOLD_MS);
    expect(page.video.playbackRate).toBe(3);
    page.win.dispatch('blur', {});
    expect(page.video.playbackRate).toBe(1.5);
    expect(page.win.__studydeskVideoShortcuts?.state().boostActive).toBe(false);
    expect(page.hud()?.getAttribute('data-visible')).toBeNull();
    expect(page.logs.at(-1)).toBe(
      `${SHORTCUT_STATE_CONSOLE_PREFIX}${JSON.stringify({ type: 'rate', rate: 1.5 })}`
    );
  });

  it('visibilitychange(hidden) forces 3x exit; becoming visible again does nothing', () => {
    const page = makeShortcutsPage({ video: { playbackRate: 1.75 } });
    page.dispatchKey('keydown', 'ArrowRight');
    page.scheduler.advance(HOLD_THRESHOLD_MS);
    expect(page.video.playbackRate).toBe(3);
    page.doc.hidden = true;
    page.doc.visibilityState = 'hidden';
    page.doc.dispatch('visibilitychange', {});
    expect(page.video.playbackRate).toBe(1.75);
    expect(page.win.__studydeskVideoShortcuts?.state().boostActive).toBe(false);
    page.doc.hidden = false;
    page.doc.visibilityState = 'visible';
    page.doc.dispatch('visibilitychange', {});
    expect(page.video.playbackRate).toBe(1.75);
  });

  it('pagehide forces 3x exit and hides the boost pill', () => {
    const page = makeShortcutsPage({ video: { playbackRate: 1.5 } });
    page.dispatchKey('keydown', 'ArrowRight');
    page.scheduler.advance(HOLD_THRESHOLD_MS);
    expect(page.video.playbackRate).toBe(3);
    page.win.dispatch('pagehide', {});
    expect(page.video.playbackRate).toBe(1.5);
    expect(page.hud()?.getAttribute('data-visible')).toBeNull();
    expect(page.win.__studydeskVideoShortcuts?.state().boostActive).toBe(false);
  });

  it('exposes a keyup release API that only releases boosts and respects stale bounds', () => {
    const page = makeShortcutsPage({ video: { playbackRate: 1.5, currentTime: 10 } });
    // Pending short press: main keyup safety net must not cancel it.
    page.dispatchKey('keydown', 'ArrowRight');
    expect(page.win.__studydeskVideoShortcuts?.release('keyup', Date.now())).toBe(false);
    page.dispatchKey('keyup', 'ArrowRight');
    expect(page.video.currentTime).toBe(15);

    // Active boost: release restores the saved rate.
    page.dispatchKey('keydown', 'ArrowRight');
    page.scheduler.advance(HOLD_THRESHOLD_MS);
    expect(page.video.playbackRate).toBe(3);
    // A stale upper bound from an older press must not cancel the newer boost.
    expect(page.win.__studydeskVideoShortcuts?.release('keyup', 0)).toBe(false);
    expect(page.video.playbackRate).toBe(3);
    expect(page.win.__studydeskVideoShortcuts?.release('keyup', Date.now())).toBe(true);
    expect(page.video.playbackRate).toBe(1.5);
    expect(page.hud()?.getAttribute('data-visible')).toBeNull();
    // The late page keyup is swallowed and must not seek.
    page.dispatchKey('keyup', 'ArrowRight');
    expect(page.video.currentTime).toBe(15);
  });

  it('runs J/L, [/], backslash, M and T through the injected page script', () => {
    const page = makeShortcutsPage({ video: { currentTime: 50, playbackRate: 1 } });
    page.dispatchKey('keydown', 'l');
    expect(page.video.currentTime).toBe(60);
    page.dispatchKey('keydown', 'j');
    expect(page.video.currentTime).toBe(50);
    page.dispatchKey('keydown', ']');
    expect(page.video.playbackRate).toBe(1.25);
    page.dispatchKey('keydown', '[');
    expect(page.video.playbackRate).toBe(1);
    page.dispatchKey('keydown', ']');
    page.dispatchKey('keydown', '\\');
    expect(page.video.playbackRate).toBe(1);
    page.dispatchKey('keydown', 'm');
    expect(page.logs.at(-1)).toBe(
      `${SHORTCUT_STATE_CONSOLE_PREFIX}${JSON.stringify({
        type: 'command',
        command: 'toggle-mute'
      })}`
    );
    page.dispatchKey('keydown', 't');
    expect(page.logs.at(-1)).toBe(
      `${SHORTCUT_STATE_CONSOLE_PREFIX}${JSON.stringify({
        type: 'command',
        command: 'toggle-theater'
      })}`
    );
  });
});

// ---------------------------------------------------------------------------
// Plugin + main integration
// ---------------------------------------------------------------------------

interface PluginFakeContents extends WebContentsLike {
  emit(event: string, ...args: unknown[]): void;
  scripts(): string[];
  setScriptResult(value: unknown): void;
}

function makePluginFake(url = 'https://www.bilibili.com/video/BV1test'): PluginFakeContents {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const scripts: string[] = [];
  let scriptResult: unknown = { ok: true };
  const wc: PluginFakeContents = {
    on(event, listener) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return undefined;
    },
    isDestroyed: () => false,
    getURL: () => url,
    getTitle: () => '示例课程',
    reload: () => undefined,
    insertCSS: async () => 'css-key',
    executeJavaScript: async (code) => {
      scripts.push(code);
      return scriptResult;
    },
    emit(event, ...args) {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    },
    scripts: () => scripts,
    setScriptResult: (value) => {
      scriptResult = value;
    }
  };
  return wc;
}

describe('web-capture plugin shortcut wiring', () => {
  it('injects the page script on load and mirrors rate, mute and theater state from console', async () => {
    const wc = makePluginFake();
    let muted = false;
    let stateChanges = 0;
    const plugin = createWebCapturePlugin({
      getWebContents: () => wc,
      getSession: () => null,
      getExtensionDir: () => '',
      onStateChanged: () => {
        stateChanges += 1;
      },
      onSetOutputMuted: (value) => {
        muted = value;
        return muted;
      },
      getOutputMuted: () => muted
    });
    plugin.attach();
    wc.setScriptResult(true);
    wc.emit('did-finish-load', {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    const injected = wc.scripts().find((code) => code.includes('__studydeskVideoShortcuts'));
    expect(injected).toBeDefined();
    expect(injected).toContain('__sdPickVideo');
    expect(injected).toContain('studydesk-video-shortcut-hud');

    wc.emit('console-message', {
      message: `${SHORTCUT_STATE_CONSOLE_PREFIX}${JSON.stringify({ type: 'rate', rate: 3 })}`
    });
    expect(plugin.getBrowserNavState().playbackRate).toBe(3);
    wc.emit(
      'console-message',
      {},
      1,
      `${SHORTCUT_STATE_CONSOLE_PREFIX}${JSON.stringify({ type: 'rate', rate: 1.25 })}`,
      0,
      ''
    );
    expect(plugin.getBrowserNavState().playbackRate).toBe(1.25);
    expect(stateChanges).toBeGreaterThan(0);

    wc.emit('console-message', {
      message: `${SHORTCUT_STATE_CONSOLE_PREFIX}${JSON.stringify({
        type: 'command',
        command: 'toggle-mute'
      })}`
    });
    expect(muted).toBe(true);
    expect(plugin.getBrowserNavState().outputMuted).toBe(true);

    wc.setScriptResult({ ok: true });
    wc.emit('console-message', {
      message: `${SHORTCUT_STATE_CONSOLE_PREFIX}${JSON.stringify({
        type: 'command',
        command: 'toggle-theater'
      })}`
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(plugin.getBrowserNavState().theaterActive).toBe(true);
  });

  it('releaseVideoShortcutHold runs the idempotent page release script', async () => {
    const wc = makePluginFake();
    const plugin = createWebCapturePlugin({
      getWebContents: () => wc,
      getSession: () => null,
      getExtensionDir: () => ''
    });
    plugin.attach();
    await plugin.releaseVideoShortcutHold('keyup', 12345);
    const script = wc.scripts().at(-1) ?? '';
    expect(script).toContain('__studydeskVideoShortcuts');
    expect(script).toContain('api.release("keyup", 12345)');
    expect(script).toContain('released');
  });

  it('does not inject shortcuts on unsupported URLs such as about:blank', async () => {
    const wc = makePluginFake('about:blank');
    const plugin = createWebCapturePlugin({
      getWebContents: () => wc,
      getSession: () => null,
      getExtensionDir: () => ''
    });
    plugin.attach();
    wc.emit('did-finish-load', {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(wc.scripts().some((code) => code.includes('__studydeskVideoShortcuts'))).toBe(false);
  });
});

describe('shortcut console message parsing', () => {
  it('round-trips rate/command payloads and rejects malformed messages', () => {
    expect(
      parseShortcutMessage(
        `${SHORTCUT_STATE_CONSOLE_PREFIX}${JSON.stringify({ type: 'rate', rate: 1.5 })}`
      )
    ).toEqual({ type: 'rate', rate: 1.5 });
    expect(
      parseShortcutMessage(
        `${SHORTCUT_STATE_CONSOLE_PREFIX}${JSON.stringify({
          type: 'command',
          command: 'toggle-theater'
        })}`
      )
    ).toEqual({ type: 'command', command: 'toggle-theater' });
    expect(
      parseShortcutMessage(
        `${SHORTCUT_STATE_CONSOLE_PREFIX}${JSON.stringify({
          type: 'command',
          command: 'toggle-nothing'
        })}`
      )
    ).toBeNull();
    expect(
      parseShortcutMessage(
        `${SHORTCUT_STATE_CONSOLE_PREFIX}${JSON.stringify({ type: 'rate', rate: -1 })}`
      )
    ).toBeNull();
    expect(parseShortcutMessage(`${SHORTCUT_STATE_CONSOLE_PREFIX}{broken`)).toBeNull();
    expect(parseShortcutMessage('plain console log')).toBeNull();
  });
});

describe('main before-input-event hold tracking (W34)', () => {
  const idle: CourseInputState = { editable: false, composing: false, known: true };

  it('tracks only plain, non-repeat ArrowRight/ArrowLeft keydowns in known idle focus', () => {
    expect(shouldTrackVideoShortcutHold({ type: 'keyDown', key: 'ArrowRight' }, idle)).toBe(true);
    expect(shouldTrackVideoShortcutHold({ type: 'keyDown', key: 'ArrowLeft' }, idle)).toBe(true);
    expect(
      shouldTrackVideoShortcutHold({ type: 'keyDown', key: 'ArrowRight', isAutoRepeat: true }, idle)
    ).toBe(false);
    expect(
      shouldTrackVideoShortcutHold({ type: 'keyDown', key: 'ArrowRight', meta: true }, idle)
    ).toBe(false);
    expect(
      shouldTrackVideoShortcutHold({ type: 'keyDown', key: 'ArrowRight', control: true }, idle)
    ).toBe(false);
    expect(
      shouldTrackVideoShortcutHold({ type: 'keyDown', key: 'ArrowRight', alt: true }, idle)
    ).toBe(false);
    expect(
      shouldTrackVideoShortcutHold({ type: 'keyDown', key: 'ArrowRight', shift: true }, idle)
    ).toBe(false);
    expect(
      shouldTrackVideoShortcutHold({ type: 'keyDown', key: 'ArrowRight', isComposing: true }, idle)
    ).toBe(false);
    expect(shouldTrackVideoShortcutHold({ type: 'keyUp', key: 'ArrowRight' }, idle)).toBe(false);
    expect(shouldTrackVideoShortcutHold({ type: 'keyDown', key: 'k' }, idle)).toBe(false);
    expect(
      shouldTrackVideoShortcutHold(
        { type: 'keyDown', key: 'ArrowRight' },
        { editable: true, composing: false, known: true }
      )
    ).toBe(false);
    expect(
      shouldTrackVideoShortcutHold(
        { type: 'keyDown', key: 'ArrowRight' },
        { editable: false, composing: true, known: true }
      )
    ).toBe(false);
    expect(
      shouldTrackVideoShortcutHold(
        { type: 'keyDown', key: 'ArrowRight' },
        { editable: false, composing: false, known: false }
      )
    ).toBe(false);
  });

  it('stays consistent with B05 pass-through for editable, composing and unknown focus', () => {
    const states: CourseInputState[] = [
      { editable: false, composing: false, known: true },
      { editable: true, composing: false, known: true },
      { editable: false, composing: true, known: true },
      { editable: false, composing: false, known: false }
    ];
    for (const state of states) {
      const input = { type: 'keyDown', key: 'ArrowRight', isComposing: false };
      expect(input.isComposing).toBe(false);
      // Whenever B05 says the key belongs to the page (true), main must not track it.
      if (shouldPassKeyToWebPage(input, state)) {
        expect(shouldTrackVideoShortcutHold(input, state)).toBe(false);
      } else {
        expect(shouldTrackVideoShortcutHold(input, state)).toBe(true);
      }
    }
    expect(shouldPassKeyToWebPage({ isComposing: true }, idle)).toBe(true);
    expect(
      shouldTrackVideoShortcutHold({ type: 'keyDown', key: 'ArrowRight', isComposing: true }, idle)
    ).toBe(false);
  });
});
