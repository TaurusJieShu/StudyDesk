/**
 * W34 — course-page video shortcuts.
 *
 * Hold `→` for a temporary 3.0x boost (release restores the previous rate),
 * short-press `→` / `←` for ±5s, plus the rest of the watch-course keys:
 * J/L ±10s, K / Space play-pause, [ / ] rate steps, `\` reset, M output mute,
 * T theater fit.
 *
 * The whole state machine is pure and dependency-injectable so it can be
 * exercised in Node without a DOM. `buildVideoShortcutsScript` embeds the very
 * same functions into the course page, so browser timing and unit tests can
 * never drift apart.
 */

export const HOLD_THRESHOLD_MS = 240;
export const BOOST_RATE = 3;
export const SHORTCUT_RATE_MIN = 0.5;
export const SHORTCUT_RATE_MAX = 3;
export const SHORTCUT_RATE_STEP = 0.25;
export const SHORTCUT_SEEK_STEP_SECONDS = 5;
export const SHORTCUT_SEEK_JUMP_SECONDS = 10;
export const SHORTCUT_STATE_CONSOLE_PREFIX = '__STUDYDESK_SHORTCUT__';
export const SHORTCUT_HUD_ID = 'studydesk-video-shortcut-hud';

export interface ShortcutFocusState {
  editable: boolean;
  composing: boolean;
  known: boolean;
}

export interface ShortcutVideoLike {
  playbackRate: number;
  currentTime: number;
  duration: number;
  paused: boolean;
  /** Present on real <video> elements; optional for unit-test doubles. */
  isConnected?: boolean;
  /** Current media resource URL on real <video> elements (P1-7 source check). */
  currentSrc?: string;
  play?: () => unknown;
  pause?: () => unknown;
}

export interface ShortcutKeyEventLike {
  key: string;
  repeat?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
}

export type ShortcutHeldKey = 'ArrowLeft' | 'ArrowRight';

export type ShortcutCommand =
  | { kind: 'seek'; deltaSeconds: number }
  | { kind: 'step-rate'; delta: number }
  | { kind: 'reset-rate' }
  | { kind: 'toggle-play' }
  | { kind: 'toggle-mute' }
  | { kind: 'toggle-theater' };

export type ShortcutHostCommand = 'toggle-mute' | 'toggle-theater';

export type ShortcutPageMessage =
  { type: 'rate'; rate: number } | { type: 'command'; command: ShortcutHostCommand };

export function normalizeShortcutRate(value: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 1;
  return Math.round(numeric * 100) / 100;
}

export function clampShortcutRate(value: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 1;
  return Math.round(Math.min(3, Math.max(0.5, numeric)) * 100) / 100;
}

export function stepShortcutRate(current: number, delta: number): number {
  const numeric = Number(current);
  const base = Number.isFinite(numeric) && numeric > 0 ? numeric : 1;
  const step = Number(delta);
  const safeStep = Number.isFinite(step) ? step : 0;
  return Math.round(Math.min(3, Math.max(0.5, base + safeStep)) * 100) / 100;
}

export function clampSeekTarget(
  currentTime: number,
  duration: number,
  deltaSeconds: number
): number {
  const numericTime = Number(currentTime);
  const current = Number.isFinite(numericTime) ? numericTime : 0;
  const numericDelta = Number(deltaSeconds);
  const delta = Number.isFinite(numericDelta) ? numericDelta : 0;
  const numericDuration = Number(duration);
  const limit =
    Number.isFinite(numericDuration) && numericDuration > 0
      ? numericDuration
      : Number.POSITIVE_INFINITY;
  const next = Math.min(limit, Math.max(0, current + delta));
  return Number.isFinite(next) ? next : Math.max(0, current);
}

export function formatShortcutRate(rate: number): string {
  const safe = normalizeShortcutRate(rate);
  const text = Math.abs(safe * 10 - Math.round(safe * 10)) < 1e-9 ? safe.toFixed(1) : String(safe);
  return `${text}x`;
}

export function formatSeekHud(deltaSeconds: number): string {
  const numeric = Number(deltaSeconds);
  const seconds = Math.round(Math.abs(Number.isFinite(numeric) ? numeric : 0));
  return `${numeric >= 0 ? '+' : '-'}${seconds}s`;
}

export function formatBoostHudMessage(savedRate: number): string {
  return `⏩ 3.0x 倍速快进（松开恢复 ${formatShortcutRate(savedRate)}）`;
}

/**
 * Maps a plain key to a one-shot shortcut command. `ArrowRight` / `ArrowLeft`
 * are handled by the press/release state machine, and `Space` is only ours
 * when the page does not own it (e.g. a focused button).
 */
export function resolveShortcutCommand(key: string, spaceAllowed: boolean): ShortcutCommand | null {
  if (typeof key !== 'string' || key === '') return null;
  switch (key) {
    case 'j':
    case 'J':
      return { kind: 'seek', deltaSeconds: -10 };
    case 'l':
    case 'L':
      return { kind: 'seek', deltaSeconds: 10 };
    case 'k':
    case 'K':
      return { kind: 'toggle-play' };
    case ' ':
    case 'Space':
    case 'Spacebar':
      return spaceAllowed ? { kind: 'toggle-play' } : null;
    case '[':
      return { kind: 'step-rate', delta: -0.25 };
    case ']':
      return { kind: 'step-rate', delta: 0.25 };
    case '\\':
      return { kind: 'reset-rate' };
    case 'm':
    case 'M':
      return { kind: 'toggle-mute' };
    case 't':
    case 'T':
      return { kind: 'toggle-theater' };
    default:
      return null;
  }
}

export interface VideoShortcutControllerDeps {
  getVideo: () => ShortcutVideoLike | null;
  getFocusState: () => ShortcutFocusState | null;
  isSpaceOwnedByPage?: () => boolean;
  now?: () => number;
  schedule?: (callback: () => void, ms: number) => unknown;
  cancelSchedule?: (handle: unknown) => void;
  seek?: (video: ShortcutVideoLike, seconds: number) => void;
  showHud?: (text: string) => void;
  showBoost?: (savedRate: number) => void;
  hideBoost?: () => void;
  onRateChanged?: (rate: number) => void;
  onCommand?: (command: ShortcutCommand) => void;
  holdThresholdMs?: number;
  boostRate?: number;
  seekStepSeconds?: number;
}

export interface VideoShortcutSnapshot {
  pressedAt: number | null;
  savedRate: number;
  boostActive: boolean;
  heldKey: ShortcutHeldKey | null;
  longPressReached: boolean;
  timerPending: boolean;
}

export interface VideoShortcutReleaseOptions {
  reason?: string;
  /** Only release an already-active 3x boost (never cancel a pending short press). */
  onlyIfBoost?: boolean;
  /** Ignore the release when a newer press already started after this timestamp. */
  pressedAtUpperBound?: number;
  /**
   * P1-7: SPA navigation / video replacement release. Restores the original
   * rate only when the boosted element is still connected and still on the
   * same media source; a replaced video is never touched.
   */
  navigationSafe?: boolean;
}

export interface VideoShortcutController {
  keyDown(event: ShortcutKeyEventLike): boolean;
  keyUp(event: ShortcutKeyEventLike): boolean;
  release(options?: VideoShortcutReleaseOptions): boolean;
  isBoostActive(): boolean;
  getState(): VideoShortcutSnapshot;
  /** P1-7: exact element currently boosted (null when no boost is active). */
  getBoostedVideo(): ShortcutVideoLike | null;
  /** P1-7: true when the boosted element disconnected or changed its source. */
  isBoostedVideoStale(): boolean;
}

/**
 * Self-contained state machine also embedded verbatim into the page script.
 * Keep this function free of module-level references: `buildVideoShortcutsScript`
 * serializes it with `Function.prototype.toString()`.
 */
export function createVideoShortcutController(
  deps: VideoShortcutControllerDeps
): VideoShortcutController {
  const thresholdMs =
    typeof deps.holdThresholdMs === 'number' && deps.holdThresholdMs >= 0
      ? deps.holdThresholdMs
      : 240;
  const boostRate = typeof deps.boostRate === 'number' && deps.boostRate > 0 ? deps.boostRate : 3;
  const seekStepSeconds =
    typeof deps.seekStepSeconds === 'number' && deps.seekStepSeconds > 0 ? deps.seekStepSeconds : 5;
  const now =
    typeof deps.now === 'function'
      ? deps.now
      : function () {
          return Date.now();
        };
  const schedule =
    typeof deps.schedule === 'function'
      ? deps.schedule
      : function (callback: () => void, ms: number): unknown {
          return setTimeout(callback, ms);
        };
  const cancelSchedule =
    typeof deps.cancelSchedule === 'function'
      ? deps.cancelSchedule
      : function (handle: unknown): void {
          clearTimeout(handle as ReturnType<typeof setTimeout>);
        };

  let pressedAt: number | null = null;
  let heldKey: ShortcutHeldKey | null = null;
  let savedRate = 1;
  let boostActive = false;
  /** P1-7: the exact `<video>` element that was boosted (never re-queried on release). */
  let boostedVideoEl: ShortcutVideoLike | null = null;
  let boostedSavedRate = 1;
  let boostedVideoSrc = '';
  /** P1-7: the element + source present when the hold started (rate snapshot owner). */
  let pressedVideoEl: ShortcutVideoLike | null = null;
  let pressedVideoSrc = '';
  let longPressReached = false;
  let holdTimer: unknown = null;
  let swallowKeyUp: ShortcutHeldKey | null = null;

  function videoSourceOf(video: ShortcutVideoLike | null): string {
    return video && typeof video.currentSrc === 'string' ? video.currentSrc : '';
  }

  function setVideoRate(video: ShortcutVideoLike, rate: number): void {
    try {
      video.playbackRate = rate;
    } catch {
      // A detached / read-only video must never break the shortcut state.
    }
  }

  function seekVideoTo(video: ShortcutVideoLike, seconds: number): void {
    try {
      if (typeof deps.seek === 'function') deps.seek(video, seconds);
      else video.currentTime = seconds;
    } catch {
      // ignore
    }
  }

  function clearHoldTimer(): void {
    if (holdTimer === null) return;
    const handle = holdTimer;
    holdTimer = null;
    try {
      cancelSchedule(handle);
    } catch {
      // ignore
    }
  }

  /**
   * P1-7: restore the rate on the exact element that was boosted. If the site
   * swapped `<video>` A → B during the hold, B is never touched.
   */
  function restoreBoostedVideoElement(navigationSafe: boolean): boolean {
    const target = boostedVideoEl;
    const rate = boostedSavedRate;
    const src = boostedVideoSrc;
    boostedVideoEl = null;
    boostedSavedRate = 1;
    boostedVideoSrc = '';
    if (!target) return false;
    if (navigationSafe) {
      if (target.isConnected === false) return false;
      if (videoSourceOf(target) !== src) return false;
    }
    setVideoRate(target, rate);
    return true;
  }

  function handleHoldThreshold(): void {
    holdTimer = null;
    if (!heldKey) return;
    longPressReached = true;
    if (heldKey !== 'ArrowRight') return;
    const video = deps.getVideo();
    if (!video || video.paused) return;
    // P1-7: the boosted target is whatever `<video>` is current at threshold
    // time. If the page swapped in a different element (or a different source),
    // save THAT element's live playbackRate instead of the stale keydown one.
    const samePinnedVideo = video === pressedVideoEl && videoSourceOf(video) === pressedVideoSrc;
    const rateAtBoost = samePinnedVideo ? savedRate : normalizeShortcutRate(video.playbackRate);
    savedRate = rateAtBoost;
    boostActive = true;
    boostedVideoEl = video;
    boostedSavedRate = rateAtBoost;
    boostedVideoSrc = videoSourceOf(video);
    setVideoRate(video, boostRate);
    if (typeof deps.showBoost === 'function') deps.showBoost(rateAtBoost);
    if (typeof deps.onRateChanged === 'function') deps.onRateChanged(boostRate);
  }

  function applyCommand(video: ShortcutVideoLike, command: ShortcutCommand): boolean {
    if (command.kind === 'seek') {
      seekVideoTo(video, clampSeekTarget(video.currentTime, video.duration, command.deltaSeconds));
      if (typeof deps.showHud === 'function') deps.showHud(formatSeekHud(command.deltaSeconds));
      return true;
    }
    if (command.kind === 'step-rate' || command.kind === 'reset-rate') {
      const next =
        command.kind === 'reset-rate' ? 1 : stepShortcutRate(video.playbackRate, command.delta);
      setVideoRate(video, next);
      if (typeof deps.showHud === 'function') deps.showHud(formatShortcutRate(next));
      if (typeof deps.onRateChanged === 'function') deps.onRateChanged(next);
      return true;
    }
    if (command.kind === 'toggle-play') {
      try {
        if (video.paused) {
          const result = typeof video.play === 'function' ? video.play() : null;
          const pending = result as {
            then?: (onFulfilled?: unknown, onRejected?: unknown) => unknown;
          } | null;
          if (pending && typeof pending.then === 'function')
            pending.then(undefined, function () {});
        } else if (typeof video.pause === 'function') {
          video.pause();
        }
      } catch {
        // Autoplay rejections / detached videos are handled by the page.
      }
      return true;
    }
    if (typeof deps.onCommand === 'function') deps.onCommand(command);
    return true;
  }

  function keyDown(event: ShortcutKeyEventLike): boolean {
    if (!event || typeof event.key !== 'string') return false;
    if (event.isComposing === true) return false;
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
    const focus = deps.getFocusState();
    if (!focus || focus.known !== true || focus.editable === true || focus.composing === true) {
      return false;
    }
    const key = event.key;
    if (key === 'ArrowRight' || key === 'ArrowLeft') {
      if (event.repeat === true) return heldKey === key;
      if (heldKey !== null) return heldKey === key;
      const video = deps.getVideo();
      if (!video) return false;
      swallowKeyUp = null;
      pressedAt = now();
      heldKey = key;
      pressedVideoEl = video;
      pressedVideoSrc = videoSourceOf(video);
      savedRate = normalizeShortcutRate(video.playbackRate);
      boostActive = false;
      longPressReached = false;
      clearHoldTimer();
      holdTimer = schedule(handleHoldThreshold, thresholdMs);
      return true;
    }
    if (heldKey !== null) return false;
    const spaceAllowed = !(
      typeof deps.isSpaceOwnedByPage === 'function' && deps.isSpaceOwnedByPage()
    );
    const command = resolveShortcutCommand(key, spaceAllowed);
    if (!command) return false;
    const video = deps.getVideo();
    if (!video) return false;
    return applyCommand(video, command);
  }

  function keyUp(event: ShortcutKeyEventLike): boolean {
    if (!event || typeof event.key !== 'string') return false;
    const key = event.key;
    if (key !== 'ArrowRight' && key !== 'ArrowLeft') return false;
    if (heldKey !== key) {
      if (swallowKeyUp === key) {
        swallowKeyUp = null;
        return true;
      }
      return false;
    }
    if (!longPressReached && pressedAt !== null && now() - pressedAt >= thresholdMs) {
      handleHoldThreshold();
    }
    clearHoldTimer();
    const wasBoost = boostActive;
    const wasLong = longPressReached;
    const original = wasBoost ? boostedSavedRate : savedRate;
    heldKey = null;
    pressedAt = null;
    pressedVideoEl = null;
    pressedVideoSrc = '';
    boostActive = false;
    longPressReached = false;
    if (wasBoost) {
      restoreBoostedVideoElement(false);
      if (typeof deps.hideBoost === 'function') deps.hideBoost();
      if (typeof deps.onRateChanged === 'function') deps.onRateChanged(original);
      return true;
    }
    if (!wasLong) {
      const video = deps.getVideo();
      if (video) {
        const delta = key === 'ArrowRight' ? seekStepSeconds : -seekStepSeconds;
        seekVideoTo(video, clampSeekTarget(video.currentTime, video.duration, delta));
        if (typeof deps.showHud === 'function') deps.showHud(formatSeekHud(delta));
      }
    }
    return true;
  }

  function release(options?: VideoShortcutReleaseOptions): boolean {
    const opts = options || {};
    if (opts.onlyIfBoost === true && !boostActive) return false;
    if (
      typeof opts.pressedAtUpperBound === 'number' &&
      Number.isFinite(opts.pressedAtUpperBound) &&
      pressedAt !== null &&
      pressedAt > opts.pressedAtUpperBound + 80
    ) {
      return false;
    }
    clearHoldTimer();
    const wasBoost = boostActive;
    const wasHeld = heldKey;
    const original = wasBoost ? boostedSavedRate : savedRate;
    const navigationSafe = opts.navigationSafe === true;
    boostActive = false;
    longPressReached = false;
    heldKey = null;
    pressedAt = null;
    pressedVideoEl = null;
    pressedVideoSrc = '';
    if (wasHeld) swallowKeyUp = wasHeld;
    if (wasBoost) {
      const restored = restoreBoostedVideoElement(navigationSafe);
      if (typeof deps.hideBoost === 'function') deps.hideBoost();
      if ((restored || !navigationSafe) && typeof deps.onRateChanged === 'function') {
        deps.onRateChanged(original);
      }
    } else if (opts.onlyIfBoost !== true && typeof deps.hideBoost === 'function') {
      deps.hideBoost();
    }
    return wasBoost || wasHeld !== null;
  }

  return {
    keyDown,
    keyUp,
    release,
    isBoostActive: function (): boolean {
      return boostActive;
    },
    getState: function (): VideoShortcutSnapshot {
      return {
        pressedAt,
        savedRate,
        boostActive,
        heldKey,
        longPressReached,
        timerPending: holdTimer !== null
      };
    },
    getBoostedVideo: function (): ShortcutVideoLike | null {
      return boostActive ? boostedVideoEl : null;
    },
    isBoostedVideoStale: function (): boolean {
      if (!boostActive || !boostedVideoEl) return false;
      if (boostedVideoEl.isConnected === false) return true;
      return videoSourceOf(boostedVideoEl) !== boostedVideoSrc;
    }
  };
}

export function parseShortcutMessage(text: string): ShortcutPageMessage | null {
  if (typeof text !== 'string' || !text.startsWith(SHORTCUT_STATE_CONSOLE_PREFIX)) return null;
  const raw = text.slice(SHORTCUT_STATE_CONSOLE_PREFIX.length).trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { type?: unknown; rate?: unknown; command?: unknown };
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.type === 'rate') {
      const rate = Number(parsed.rate);
      if (!Number.isFinite(rate) || rate <= 0 || rate > 16) return null;
      return { type: 'rate', rate: Math.round(rate * 100) / 100 };
    }
    if (parsed.type === 'command') {
      if (parsed.command === 'toggle-mute' || parsed.command === 'toggle-theater') {
        return { type: 'command', command: parsed.command };
      }
      return null;
    }
    return null;
  } catch {
    return null;
  }
}

/** Main-process keyup safety net: idempotent, safe on pages without shortcuts. */
export function buildShortcutReleaseScript(reason = 'keyup', pressedAtUpperBound?: number): string {
  const bound =
    typeof pressedAtUpperBound === 'number' && Number.isFinite(pressedAtUpperBound)
      ? JSON.stringify(pressedAtUpperBound)
      : 'null';
  return `(() => {
  try {
    const api = typeof window !== 'undefined' ? window.__studydeskVideoShortcuts : null;
    if (!api || typeof api.release !== 'function') return { released: false };
    return { released: api.release(${JSON.stringify(reason)}, ${bound}) === true };
  } catch (err) {
    return { released: false };
  }
})()`;
}

export interface VideoShortcutsScriptOptions {
  /** Shared `<video>` picker source (`VIDEO_PICKER_FN`) prepended to the script. */
  videoPickerSource?: string;
}

/**
 * Builds the capture-phase page script. Key events are intercepted only when a
 * real `<video>` exists and focus is known to be in a non-editing, non-IME
 * region; anything unknown (e.g. cross-origin iframe) belongs to the page.
 */
export function buildVideoShortcutsScript(options: VideoShortcutsScriptOptions = {}): string {
  const picker = options.videoPickerSource ? `${options.videoPickerSource}\n` : '';
  const embedded = [
    normalizeShortcutRate,
    clampShortcutRate,
    stepShortcutRate,
    clampSeekTarget,
    formatShortcutRate,
    formatSeekHud,
    formatBoostHudMessage,
    resolveShortcutCommand,
    createVideoShortcutController
  ]
    .map((fn) => fn.toString())
    .join('\n\n');
  const hudStyle = JSON.stringify(
    [
      ':host { all: initial; position: fixed; top: 14px; left: 50%; transform: translateX(-50%); z-index: 2147483646; pointer-events: none; display: block; }',
      '.studydesk-shortcut-pill { pointer-events: none !important; user-select: none; -webkit-user-select: none; font: 600 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif; color: #3e3527; background: rgba(250, 245, 236, 0.94); border: 1px solid rgba(122, 103, 74, 0.2); border-radius: 999px; padding: 7px 15px; box-shadow: 0 8px 22px rgba(74, 58, 32, 0.14), 0 1px 2px rgba(74, 58, 32, 0.08); -webkit-backdrop-filter: blur(10px); backdrop-filter: blur(10px); white-space: nowrap; opacity: 0; transition: opacity 150ms ease; letter-spacing: 0.01em; }',
      ':host([data-visible="1"]) .studydesk-shortcut-pill { opacity: 1; }',
      ':host([data-boost="1"]) .studydesk-shortcut-pill { color: #5a431d; background: linear-gradient(180deg, rgba(255, 249, 236, 0.96), rgba(247, 234, 209, 0.95)); border-color: rgba(176, 136, 68, 0.35); }',
      '@media (prefers-color-scheme: dark) { .studydesk-shortcut-pill { color: #f2e8d5; background: rgba(44, 38, 30, 0.92); border-color: rgba(214, 190, 150, 0.22); } :host([data-boost="1"]) .studydesk-shortcut-pill { color: #ffe6b8; background: rgba(62, 48, 26, 0.94); } }'
    ].join('\n')
  );
  return `(() => {
  var win = typeof window !== 'undefined' ? window : null;
  var doc = typeof document !== 'undefined' ? document : null;
  if (!win || !doc) return false;
  if (win.__studydeskVideoShortcuts && win.__studydeskVideoShortcuts.installed === true) return true;
${picker}${embedded}
  var PREFIX = ${JSON.stringify(SHORTCUT_STATE_CONSOLE_PREFIX)};
  var HUD_ID = ${JSON.stringify(SHORTCUT_HUD_ID)};
  var HUD_STYLE_TEXT = ${hudStyle};
  var HUD_VISIBLE_MS = 950;
  var BOOST_RATE = ${BOOST_RATE};
  var SEEK_STEP = ${SHORTCUT_SEEK_STEP_SECONDS};
  var FRAME_TAGS = { IFRAME: 1, WEBVIEW: 1, OBJECT: 1, EMBED: 1 };
  var hudHost = null;
  var hudPill = null;
  var hudHideTimer = null;
  var frameHookPending = false;

  var report = function (payload) {
    try {
      console.debug(PREFIX + JSON.stringify(payload));
    } catch (err) {}
  };

  var editableOf = function (el) {
    if (!el) return false;
    var tag = el.tagName ? String(el.tagName).toUpperCase() : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (el.isContentEditable === true) return true;
    var role = '';
    try {
      role = el.getAttribute ? String(el.getAttribute('role') || '') : '';
    } catch (err) {
      role = '';
    }
    return role.toLowerCase() === 'textbox';
  };

  var inspectElement = function (el, depth) {
    if (depth > 8) return { editable: false, composing: false, known: false };
    if (!el) return { editable: false, composing: false, known: true };
    var tag = el.tagName ? String(el.tagName).toUpperCase() : '';
    if (FRAME_TAGS[tag] === 1) {
      var frameDoc = null;
      try {
        frameDoc = el.contentDocument || (el.contentWindow && el.contentWindow.document) || null;
      } catch (err) {
        frameDoc = null;
      }
      if (!frameDoc) return { editable: false, composing: false, known: false };
      var inner = null;
      try {
        inner = frameDoc.activeElement || null;
      } catch (err) {
        return { editable: false, composing: false, known: false };
      }
      return inspectElement(inner, depth + 1);
    }
    if (el.shadowRoot && el.shadowRoot.activeElement) {
      return inspectElement(el.shadowRoot.activeElement, depth + 1);
    }
    return { editable: editableOf(el), composing: false, known: true };
  };

  var inspectFocus = function () {
    var live = null;
    try {
      live = win.__studydeskInputState || null;
    } catch (err) {
      live = null;
    }
    var dom = inspectElement(doc.activeElement || null, 0);
    if (live && typeof live === 'object' && typeof live.known === 'boolean') {
      return {
        editable: live.editable === true || dom.editable === true,
        composing: live.composing === true,
        known: live.known === true && dom.known !== false
      };
    }
    return dom;
  };

  var deepActiveElement = function () {
    var el = doc.activeElement || null;
    var guard = 0;
    while (el && guard < 16) {
      guard += 1;
      if (el.shadowRoot && el.shadowRoot.activeElement) {
        el = el.shadowRoot.activeElement;
        continue;
      }
      var tag = el.tagName ? String(el.tagName).toUpperCase() : '';
      if (FRAME_TAGS[tag] === 1) {
        var frameDoc = null;
        try {
          frameDoc = el.contentDocument || (el.contentWindow && el.contentWindow.document) || null;
        } catch (err) {
          frameDoc = null;
        }
        if (frameDoc && frameDoc.activeElement) {
          el = frameDoc.activeElement;
          continue;
        }
      }
      break;
    }
    return el;
  };

  var isSpaceOwnedByPage = function () {
    var el = deepActiveElement();
    if (!el) return false;
    var tag = el.tagName ? String(el.tagName).toUpperCase() : '';
    if (tag === 'BUTTON' || tag === 'SUMMARY' || tag === 'INPUT') return true;
    var role = '';
    try {
      role = el.getAttribute ? String(el.getAttribute('role') || '') : '';
    } catch (err) {
      role = '';
    }
    role = role.toLowerCase();
    return (
      role === 'button' ||
      role === 'switch' ||
      role === 'checkbox' ||
      role === 'menuitem' ||
      role === 'tab' ||
      role === 'option'
    );
  };

  var ensureHud = function () {
    if (hudHost && hudPill) {
      if (hudHost.isConnected === false) {
        try {
          (doc.fullscreenElement || doc.documentElement || doc.body).appendChild(hudHost);
        } catch (err) {}
      }
      return true;
    }
    var root = doc.documentElement || doc.body;
    if (!root || typeof doc.createElement !== 'function') return false;
    var host = null;
    try {
      host = doc.getElementById ? doc.getElementById(HUD_ID) : null;
    } catch (err) {
      host = null;
    }
    if (!host) {
      host = doc.createElement('div');
      host.id = HUD_ID;
      host.setAttribute('data-studydesk-shortcut-hud', '1');
    }
    var mount = host;
    var shadow = null;
    try {
      if (typeof host.attachShadow === 'function') {
        shadow = host.__studydeskShortcutShadow || host.attachShadow({ mode: 'open' });
        host.__studydeskShortcutShadow = shadow;
      }
    } catch (err) {
      shadow = null;
    }
    var pill = null;
    if (shadow) {
      mount = shadow;
      try {
        pill = mount.querySelector ? mount.querySelector('.studydesk-shortcut-pill') : null;
      } catch (err) {
        pill = null;
      }
    }
    if (!pill) {
      pill = doc.createElement('div');
      pill.className = 'studydesk-shortcut-pill';
      pill.setAttribute('data-studydesk-shortcut-pill', '1');
      if (shadow) {
        var sheet = doc.createElement('style');
        sheet.textContent = HUD_STYLE_TEXT;
        try {
          mount.appendChild(sheet);
        } catch (err) {}
      } else {
        var inline =
          'pointer-events:none;position:fixed;top:14px;left:50%;transform:translateX(-50%);z-index:2147483646;' +
          'font:600 13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;' +
          'color:#3e3527;background:rgba(250,245,236,0.94);border:1px solid rgba(122,103,74,0.2);border-radius:999px;padding:7px 15px;' +
          'box-shadow:0 8px 22px rgba(74,58,32,0.14),0 1px 2px rgba(74,58,32,0.08);white-space:nowrap;opacity:0;transition:opacity 150ms ease;';
        try {
          pill.style.cssText = inline;
        } catch (err) {}
        var styleId = HUD_ID + '-style';
        var existingStyle = null;
        try {
          existingStyle = doc.getElementById ? doc.getElementById(styleId) : null;
        } catch (err) {
          existingStyle = null;
        }
        if (!existingStyle) {
          var styleNode = doc.createElement('style');
          styleNode.id = styleId;
          styleNode.textContent = HUD_STYLE_TEXT
            .replace(/:host\\(\\[data-visible="1"\\]\\)/g, '#' + HUD_ID + '[data-visible="1"]')
            .replace(/:host\\(\\[data-boost="1"\\]\\)/g, '#' + HUD_ID + '[data-boost="1"]')
            .replace(/:host/g, '#' + HUD_ID);
          var head = doc.head || root;
          try {
            head.appendChild(styleNode);
          } catch (err) {}
        }
      }
      try {
        mount.appendChild(pill);
      } catch (err) {}
    }
    try {
      var fullscreen = doc.fullscreenElement || null;
      var hudParent = fullscreen && fullscreen.appendChild ? fullscreen : root;
      if (host.parentNode !== hudParent && hudParent.appendChild) hudParent.appendChild(host);
    } catch (err) {}
    hudHost = host;
    hudPill = pill;
    return true;
  };

  var setHudState = function (visible, boost) {
    if (!hudHost) return;
    try {
      if (visible) hudHost.setAttribute('data-visible', '1');
      else hudHost.removeAttribute('data-visible');
      if (boost) hudHost.setAttribute('data-boost', '1');
      else hudHost.removeAttribute('data-boost');
    } catch (err) {}
  };

  var showHud = function (text) {
    if (!ensureHud()) return;
    if (hudHideTimer !== null) {
      try {
        clearTimeout(hudHideTimer);
      } catch (err) {}
      hudHideTimer = null;
    }
    try {
      hudPill.textContent = String(text);
    } catch (err) {}
    setHudState(true, false);
    hudHideTimer = setTimeout(function () {
      hudHideTimer = null;
      setHudState(false, false);
    }, HUD_VISIBLE_MS);
  };

  var showBoost = function (savedRate) {
    if (!ensureHud()) return;
    if (hudHideTimer !== null) {
      try {
        clearTimeout(hudHideTimer);
      } catch (err) {}
      hudHideTimer = null;
    }
    try {
      hudPill.textContent = formatBoostHudMessage(savedRate);
    } catch (err) {}
    setHudState(true, true);
  };

  var hideBoost = function () {
    if (!hudHost) return;
    var boosted = false;
    try {
      boosted = hudHost.getAttribute && hudHost.getAttribute('data-boost') === '1';
    } catch (err) {
      boosted = false;
    }
    if (!boosted) return;
    setHudState(false, false);
  };

  var getVideo = function () {
    if (typeof __sdPickVideo === 'function') {
      try {
        return __sdPickVideo();
      } catch (err) {}
    }
    try {
      return doc.querySelector ? doc.querySelector('video') : null;
    } catch (err) {
      return null;
    }
  };

  var controller = createVideoShortcutController({
    getVideo: getVideo,
    getFocusState: inspectFocus,
    isSpaceOwnedByPage: isSpaceOwnedByPage,
    now: function () {
      return Date.now();
    },
    schedule: function (fn, ms) {
      return setTimeout(fn, ms);
    },
    cancelSchedule: function (handle) {
      clearTimeout(handle);
    },
    seek: function (video, seconds) {
      try {
        video.currentTime = seconds;
      } catch (err) {}
    },
    showHud: showHud,
    showBoost: showBoost,
    hideBoost: hideBoost,
    onRateChanged: function (rate) {
      report({ type: 'rate', rate: rate });
    },
    onCommand: function (command) {
      report({
        type: 'command',
        command: command.kind === 'toggle-mute' ? 'toggle-mute' : 'toggle-theater'
      });
    },
    holdThresholdMs: ${HOLD_THRESHOLD_MS},
    boostRate: BOOST_RATE,
    seekStepSeconds: SEEK_STEP
  });

  var windowUrlOf = function (targetWin) {
    try {
      return targetWin && targetWin.location && typeof targetWin.location.href === 'string'
        ? targetWin.location.href
        : '';
    } catch (err) {
      return '';
    }
  };

  var noteWindowUrl = function (targetWin) {
    var url = windowUrlOf(targetWin);
    if (!targetWin || !url) return;
    try {
      targetWin.__studydeskShortcutLastUrl = url;
    } catch (err) {}
  };

  var windowUrlChanged = function (targetWin) {
    var url = windowUrlOf(targetWin);
    if (!targetWin || !url) return false;
    var prev = '';
    try {
      prev =
        typeof targetWin.__studydeskShortcutLastUrl === 'string'
          ? targetWin.__studydeskShortcutLastUrl
          : '';
    } catch (err) {
      prev = '';
    }
    try {
      targetWin.__studydeskShortcutLastUrl = url;
    } catch (err) {}
    return prev !== '' && prev !== url;
  };

  var releaseForNavigation = function (reason) {
    try {
      var state = controller.getState();
      if (state.heldKey === null && state.boostActive !== true) return false;
      return (
        controller.release({ reason: reason || 'navigation', navigationSafe: true }) === true
      );
    } catch (err) {
      return false;
    }
  };

  var onNavigationSignal = function (reason, sourceWin) {
    try {
      var targetWin = sourceWin || win;
      var urlChanged = windowUrlChanged(targetWin);
      var stale = false;
      try {
        stale = controller.isBoostedVideoStale();
      } catch (err) {
        stale = false;
      }
      if (urlChanged || stale) {
        return releaseForNavigation(reason || (urlChanged ? 'navigation' : 'video-replaced'));
      }
    } catch (err) {}
    return false;
  };

  var hookHistoryFor = function (targetWin) {
    if (!targetWin || targetWin.__studydeskShortcutHistoryHooked === true) return;
    var hist = null;
    try {
      hist = targetWin.history || null;
    } catch (err) {
      hist = null;
    }
    if (!hist) return;
    try {
      targetWin.__studydeskShortcutHistoryHooked = true;
    } catch (err) {}
    var wrapHistory = function (name) {
      try {
        var original = hist[name];
        if (typeof original !== 'function') return;
        hist[name] = function () {
          var result = original.apply(this, arguments);
          try {
            onNavigationSignal('history', targetWin);
          } catch (err) {}
          return result;
        };
      } catch (err) {}
    };
    wrapHistory('pushState');
    wrapHistory('replaceState');
  };

  var onMediaReset = function (event) {
    try {
      if (controller.isBoostActive() !== true) return;
      var boosted = null;
      try {
        boosted = controller.getBoostedVideo();
      } catch (err) {
        boosted = null;
      }
      var target = event && event.target ? event.target : null;
      if (boosted && target && boosted !== target) return;
      releaseForNavigation(event && event.type === 'emptied' ? 'video-emptied' : 'video-reset');
    } catch (err) {}
  };

  var consumeEvent = function (event) {
    try {
      if (event.preventDefault) event.preventDefault();
      if (event.stopImmediatePropagation) event.stopImmediatePropagation();
      else if (event.stopPropagation) event.stopPropagation();
    } catch (err) {}
  };

  var keyDownHandler = function (event) {
    try {
      if (controller.keyDown(event)) consumeEvent(event);
    } catch (err) {}
  };

  var keyUpHandler = function (event) {
    try {
      if (controller.keyUp(event)) consumeEvent(event);
    } catch (err) {}
  };

  var releaseNow = function (options) {
    try {
      return controller.release(options || {});
    } catch (err) {
      return false;
    }
  };

  var onBlur = function () {
    releaseNow({ reason: 'blur' });
  };

  var onVisibility = function () {
    try {
      if (doc.hidden === true || doc.visibilityState === 'hidden') {
        releaseNow({ reason: 'visibility' });
      }
    } catch (err) {}
  };

  var onPageHide = function () {
    releaseNow({ reason: 'pagehide' });
  };

  var bindWindow = function (targetWin, targetDoc) {
    if (!targetWin || typeof targetWin.addEventListener !== 'function') return;
    if (targetWin.__studydeskShortcutBound === true) return;
    targetWin.__studydeskShortcutBound = true;
    targetWin.addEventListener('keydown', keyDownHandler, true);
    targetWin.addEventListener('keyup', keyUpHandler, true);
    targetWin.addEventListener('blur', onBlur, false);
    targetWin.addEventListener('pagehide', onPageHide, false);
    targetWin.addEventListener(
      'popstate',
      function () {
        onNavigationSignal('popstate', targetWin);
      },
      false
    );
    targetWin.addEventListener(
      'hashchange',
      function () {
        onNavigationSignal('hashchange', targetWin);
      },
      false
    );
    if (targetDoc && typeof targetDoc.addEventListener === 'function') {
      targetDoc.addEventListener('visibilitychange', onVisibility, true);
      targetDoc.addEventListener('emptied', onMediaReset, true);
      targetDoc.addEventListener('loadstart', onMediaReset, true);
    }
    noteWindowUrl(targetWin);
    hookHistoryFor(targetWin);
  };

  var hookFramesIn = function (rootDoc, depth) {
    if (!rootDoc || depth > 4) return;
    var frames = [];
    try {
      frames = rootDoc.querySelectorAll
        ? Array.prototype.slice.call(rootDoc.querySelectorAll('iframe'))
        : [];
    } catch (err) {
      frames = [];
    }
    for (var i = 0; i < frames.length; i += 1) {
      try {
        var frame = frames[i];
        var frameDoc =
          frame.contentDocument || (frame.contentWindow && frame.contentWindow.document) || null;
        if (frameDoc && frame.contentWindow) {
          bindWindow(frame.contentWindow, frameDoc);
          hookFramesIn(frameDoc, depth + 1);
        }
      } catch (err) {}
    }
  };

  var hookFrames = function () {
    hookFramesIn(doc, 0);
  };

  var scheduleFrameHook = function () {
    if (frameHookPending) return;
    frameHookPending = true;
    setTimeout(function () {
      frameHookPending = false;
      hookFrames();
    }, 300);
  };

  bindWindow(win, doc);
  hookFrames();
  try {
    if (typeof MutationObserver === 'function' && doc.documentElement) {
      if (win.__studydeskShortcutObserver && win.__studydeskShortcutObserver.disconnect) {
        win.__studydeskShortcutObserver.disconnect();
      }
      var observer = new MutationObserver(function () {
        try {
          onNavigationSignal('dom', win);
        } catch (err) {}
        scheduleFrameHook();
      });
      observer.observe(doc.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['src']
      });
      win.__studydeskShortcutObserver = observer;
    }
  } catch (err) {}

  try {
    win.__studydeskVideoShortcuts = {
      installed: true,
      version: 1,
      state: function () {
        return controller.getState();
      },
      release: function (reason, pressedAtUpperBound) {
        return releaseNow({
          reason: reason || 'keyup',
          onlyIfBoost: true,
          pressedAtUpperBound:
            typeof pressedAtUpperBound === 'number' ? pressedAtUpperBound : undefined
        });
      },
      releaseAll: function (reason) {
        return releaseNow({ reason: reason || 'release' });
      }
    };
  } catch (err) {}
  return true;
})()`;
}
