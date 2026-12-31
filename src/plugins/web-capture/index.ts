import crypto from 'node:crypto';
import { buildPlaybackRateWatcher } from './playbackRate';
import fs from 'node:fs';
import type http from 'node:http';
import type { PluginKernelContext, StudyDeskPlugin } from '../../core/contracts';
import { dayKey } from '../../entities/card/time';
import { MAX_COURSE_TITLE_LENGTH } from '../../shared/layout';
import {
  EMPTY_BROWSER_NAV,
  type AnnotationColor,
  type BrowserNavState,
  type ChromeBridgeStatus,
  type CookieSyncItem,
  type CookieSyncPayload,
  type CookieSyncResult,
  type WebAnnotation,
  type WebAnnotationKind,
  type WebOpCommand,
  type WebOpResult
} from '../../shared/webOps';
import {
  buildShortcutReleaseScript,
  buildVideoShortcutsScript,
  parseShortcutMessage,
  stepShortcutRate,
  type ShortcutPageMessage
} from './shortcuts';
import {
  redactRouteSensitiveText,
  safeRouteErrorCode,
  sanitizeRouteResponse
} from '../httpRouteSafety';

export {
  BOOST_RATE,
  HOLD_THRESHOLD_MS,
  SHORTCUT_HUD_ID,
  SHORTCUT_RATE_MAX,
  SHORTCUT_RATE_MIN,
  SHORTCUT_RATE_STEP,
  SHORTCUT_SEEK_JUMP_SECONDS,
  SHORTCUT_SEEK_STEP_SECONDS,
  SHORTCUT_STATE_CONSOLE_PREFIX,
  buildShortcutReleaseScript,
  buildVideoShortcutsScript,
  clampSeekTarget,
  clampShortcutRate,
  createVideoShortcutController,
  formatBoostHudMessage,
  formatShortcutRate,
  formatSeekHud,
  normalizeShortcutRate,
  parseShortcutMessage,
  resolveShortcutCommand,
  stepShortcutRate
} from './shortcuts';
export type {
  ShortcutCommand,
  ShortcutFocusState,
  ShortcutHeldKey,
  ShortcutHostCommand,
  ShortcutKeyEventLike,
  ShortcutPageMessage,
  ShortcutVideoLike,
  VideoShortcutController,
  VideoShortcutControllerDeps,
  VideoShortcutReleaseOptions,
  VideoShortcutSnapshot,
  VideoShortcutsScriptOptions
} from './shortcuts';

/** Structural subset of Electron's WebContents used by this plugin. */
export interface WebContentsLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  isDestroyed(): boolean;
  getURL(): string;
  getTitle(): string;
  reload(): void;
  insertCSS(css: string): Promise<string>;
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
  navigationHistory?: {
    canGoBack(): boolean;
    canGoForward(): boolean;
    goBack(): void;
    goForward(): void;
  };
  canGoBack?(): boolean;
  canGoForward?(): boolean;
  goBack?(): void;
  goForward?(): void;
  getZoomFactor?(): number;
  setZoomFactor?(factor: number): void;
}

export interface CookieSetDetailsLike {
  url: string;
  name: string;
  value: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  expirationDate?: number;
  sameSite?: 'unspecified' | 'no_restriction' | 'lax' | 'strict';
}

export interface CookiesApiLike {
  get(filter: { url: string }): Promise<unknown[]>;
  set(details: CookieSetDetailsLike): Promise<void>;
}

/** Structural subset of Electron's `Session` (only cookies are touched). */
export interface CourseSessionLike {
  cookies: CookiesApiLike;
}

export interface WebCaptureHost {
  /** The course `WebContentsView`'s webContents, or null before window creation. */
  getWebContents(): WebContentsLike | null;
  /** The `persist:course` session, or null before window creation. */
  getSession(): CourseSessionLike | null;
  /** Folder containing the bundled Chrome MV3 extension. */
  getExtensionDir(): string;
  /** Lets the host rebroadcast AppState when nav / cookie / bridge state changes. */
  onStateChanged?: () => void;
  /** Real-time editable / IME composing state reported by the injected page watcher. */
  onInputStateChanged?: (state: CourseInputState) => void;
  /** Applies speaker-output mute while keeping background audio capture alive. */
  onSetOutputMuted?: (muted: boolean) => boolean;
  /** Current speaker-output mute state (kept in sync with the host). */
  getOutputMuted?: () => boolean;
  now?: () => number;
}

/** Live page focus / IME state (B05). `known: false` means the page has not reported yet. */
export interface CourseInputState {
  editable: boolean;
  composing: boolean;
  known: boolean;
}

export interface WebCapturePlugin extends StudyDeskPlugin {
  /** (Re)attaches navigation listeners; safe to call after a window is recreated. */
  attach(): void;
  detach(): void;
  getBrowserNavState(): BrowserNavState;
  getChromeBridge(): ChromeBridgeStatus;
  runWebOp(command: WebOpCommand): Promise<WebOpResult>;
  /**
   * W34: idempotent keyup safety net for hold-to-3x. Main calls this on the
   * release of an owned arrow key so a missed page keyup can never leave the
   * video stuck at 3x. Safe on pages where shortcuts were never installed.
   */
  releaseVideoShortcutHold(reason?: string, pressedAtUpperBound?: number): Promise<void>;
  /** Applies a zoom factor to the course webContents and syncs the nav state. */
  setZoomFactor(factor: number): number;
  importCookies(payload: unknown): Promise<CookieSyncResult>;
  addAnnotationFromExtension(payload: unknown): { annotation: WebAnnotation } | { error: string };
}

const CHROME_BRIDGE_TTL_MS = 30 * 60 * 1000;
const PAGE_SCRIPT_TIMEOUT_MS = 5000;
const COURSE_ZOOM_MIN = 0.5;
const COURSE_ZOOM_MAX = 2.5;
const COURSE_ZOOM_DEFAULT = 1;
const VALID_COLORS: readonly AnnotationColor[] = ['sage', 'amber', 'terracotta'];
const VALID_KINDS: readonly WebAnnotationKind[] = ['highlight', 'note', 'bookmark'];
const THEATER_STYLE_ID = 'studydesk-theater-style';
const THEATER_ATTR = 'data-studydesk-theater';
export const INPUT_STATE_CONSOLE_PREFIX = '__STUDYDESK_INPUT__';
export const THEATER_STATE_CONSOLE_PREFIX = '__STUDYDESK_THEATER__';
const THEATER_INACTIVE_MESSAGE = `${THEATER_STATE_CONSOLE_PREFIX}inactive`;

const MARK_CSS = `
mark.studydesk-mark {
  background: rgba(245, 214, 150, 0.62);
  color: inherit;
  border-radius: 2px;
  padding: 0 1px;
  box-shadow: inset 0 -0.32em 0 rgba(240, 199, 122, 0.42);
}
mark.studydesk-mark[data-studydesk-color='sage'] {
  background: rgba(188, 214, 190, 0.6);
  box-shadow: inset 0 -0.32em 0 rgba(150, 190, 156, 0.42);
}
mark.studydesk-mark[data-studydesk-color='terracotta'] {
  background: rgba(236, 186, 158, 0.55);
  box-shadow: inset 0 -0.32em 0 rgba(200, 124, 92, 0.38);
}
@media (prefers-color-scheme: dark) {
  mark.studydesk-mark {
    background: rgba(166, 126, 60, 0.55);
    box-shadow: inset 0 -0.32em 0 rgba(140, 101, 42, 0.5);
  }
  mark.studydesk-mark[data-studydesk-color='sage'] {
    background: rgba(84, 122, 92, 0.6);
    box-shadow: inset 0 -0.32em 0 rgba(70, 108, 80, 0.55);
  }
  mark.studydesk-mark[data-studydesk-color='terracotta'] {
    background: rgba(150, 88, 60, 0.6);
    box-shadow: inset 0 -0.32em 0 rgba(128, 70, 46, 0.55);
  }
}
`;

/**
 * Shared `<video>` picker used by the shell (`PLAYBACK_PROBE` /
 * `VIDEO_FRAME_PROBE`) and every web-capture op so both always agree (B01).
 *
 * - Recurses into open shadow roots and same-origin iframes (B02).
 * - Clips every candidate against the viewport and all ancestor overflow
 *   containers, rejecting hidden/opacity-zero/inert/preloaded siblings that
 *   share the same geometry in virtualized feeds.
 * - Scores visible intersection + playback + size + viewport centering +
 *   active-slide hints. Playing is `!paused && !ended && readyState >= 2`
 *   (not `currentTime > 0`, so a freshly started video still counts).
 * - Keeps `window.__studydeskActiveVideo` as an element reference for
 *   compatibility, but replaces the permanent lock with a short identity lock
 *   that yields to source/duration/ended changes and to a new active slide.
 */
export const VIDEO_PICKER_FN = `
function __sdPickVideo() {
  var topWindow = typeof window !== 'undefined' ? window : null;
  var viewW = topWindow && Number(topWindow.innerWidth) ? Number(topWindow.innerWidth) : 0;
  var viewH = topWindow && Number(topWindow.innerHeight) ? Number(topWindow.innerHeight) : 0;
  var entries = [];
  var styleOf = function (el) {
    if (!el) return null;
    try {
      if (topWindow && typeof topWindow.getComputedStyle === 'function') {
        return topWindow.getComputedStyle(el);
      }
    } catch (err) {}
    try {
      if (typeof getComputedStyle === 'function') return getComputedStyle(el);
    } catch (err) {}
    return null;
  };
  var rectOf = function (el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return null;
    try {
      var rect = el.getBoundingClientRect();
      if (!rect) return null;
      return {
        left: Number(rect.left) || 0,
        top: Number(rect.top) || 0,
        width: Number(rect.width) || 0,
        height: Number(rect.height) || 0
      };
    } catch (err) {
      return null;
    }
  };
  var attrOf = function (el, name) {
    if (!el) return '';
    try {
      if (typeof el.getAttribute === 'function') {
        var value = el.getAttribute(name);
        return value == null ? '' : String(value);
      }
    } catch (err) {}
    try {
      var prop = el[name];
      return prop == null ? '' : String(prop);
    } catch (err) {}
    return '';
  };
  var classOf = function (el) {
    if (!el) return '';
    var raw = '';
    try {
      raw = typeof el.className === 'string' ? el.className : attrOf(el, 'class');
    } catch (err) {
      raw = '';
    }
    return String(raw || '');
  };
  var idOf = function (el) {
    return el ? String(el.id || attrOf(el, 'id') || '') : '';
  };
  var isDocRoot = function (el) {
    if (!el) return true;
    var tag = el.tagName ? String(el.tagName).toUpperCase() : '';
    return tag === 'HTML' || tag === 'BODY';
  };
  var hasHiddenAttribute = function (el) {
    if (!el) return false;
    try {
      if (typeof el.hasAttribute === 'function') {
        if (el.hasAttribute('hidden') || el.hasAttribute('inert')) return true;
        if (el.hasAttribute('aria-hidden') && attrOf(el, 'aria-hidden') === 'true') return true;
      }
    } catch (err) {}
    if (el.hidden === true || el.inert === true) return true;
    return attrOf(el, 'aria-hidden') === 'true';
  };
  var isHiddenElement = function (el) {
    if (!el) return true;
    if (hasHiddenAttribute(el)) return true;
    var style = styleOf(el);
    if (!style) return false;
    if (style.display === 'none') return true;
    if (style.visibility === 'hidden' || style.visibility === 'collapse') return true;
    if (style.contentVisibility === 'hidden') return true;
    var opacity = style.opacity === '' || style.opacity == null ? 1 : Number(style.opacity);
    if (Number.isFinite(opacity) && opacity < 0.05) return true;
    return false;
  };
  var clipsOverflow = function (style) {
    if (!style) return false;
    var values = [style.overflow, style.overflowX, style.overflowY];
    for (var i = 0; i < values.length; i += 1) {
      var value = String(values[i] || '').toLowerCase();
      if (value === 'hidden' || value === 'clip' || value === 'scroll' || value === 'auto') {
        return true;
      }
    }
    var contain = String(style.contain || '').toLowerCase();
    return contain.indexOf('paint') >= 0;
  };
  var hasActiveHint = function (video) {
    var el = video;
    var depth = 0;
    while (el && depth <= 8 && !isDocRoot(el)) {
      var e2e = attrOf(el, 'data-e2e');
      var activeAttr = attrOf(el, 'data-active');
      var current = attrOf(el, 'aria-current');
      var cls = classOf(el).toLowerCase();
      if (
        e2e === 'feed-active-video' ||
        activeAttr === 'true' ||
        current === 'true' ||
        current === 'page' ||
        cls.indexOf('swiper-slide-active') >= 0
      ) {
        return true;
      }
      if (
        cls.indexOf('active') >= 0 &&
        (cls.indexOf('slide') >= 0 ||
          cls.indexOf('swiper') >= 0 ||
          cls.indexOf('feed') >= 0 ||
          cls.indexOf('video') >= 0 ||
          cls.indexOf('item') >= 0 ||
          cls.indexOf('card') >= 0)
      ) {
        return true;
      }
      el = el.parentElement || null;
      depth += 1;
    }
    return false;
  };
  var containerRoot = function (video) {
    var el = video ? video.parentElement : null;
    var depth = 0;
    while (el && depth <= 10 && !isDocRoot(el)) {
      var marker = (
        classOf(el) +
        ' ' +
        idOf(el) +
        ' ' +
        attrOf(el, 'data-e2e')
      ).toLowerCase();
      if (/(swiper|feed|list|slides|carousel|reel|video-list|recommend)/.test(marker)) {
        return el;
      }
      try {
        if (
          typeof el.querySelectorAll === 'function' &&
          el.querySelectorAll('video').length > 1
        ) {
          return el;
        }
      } catch (err) {}
      el = el.parentElement || null;
      depth += 1;
    }
    return null;
  };
  var addEntry = function (video, offsetX, offsetY) {
    if (!video) return;
    for (var i = 0; i < entries.length; i += 1) {
      if (entries[i].video === video) return;
    }
    entries.push({ video: video, offsetX: offsetX, offsetY: offsetY, index: entries.length });
  };
  var walk = function (root, offsetX, offsetY, depth) {
    if (!root || depth > 6) return;
    var videos = [];
    try {
      videos = root.querySelectorAll
        ? Array.prototype.slice.call(root.querySelectorAll('video'))
        : [];
    } catch (err) {
      videos = [];
    }
    for (var i = 0; i < videos.length; i += 1) addEntry(videos[i], offsetX, offsetY);
    var all = [];
    try {
      all = root.querySelectorAll ? Array.prototype.slice.call(root.querySelectorAll('*')) : [];
    } catch (err) {
      all = [];
    }
    for (var j = 0; j < all.length; j += 1) {
      var el = all[j];
      if (el.shadowRoot) walk(el.shadowRoot, offsetX, offsetY, depth + 1);
      var tag = el.tagName ? String(el.tagName).toUpperCase() : '';
      if (tag === 'IFRAME') {
        var frameDoc = null;
        try {
          frameDoc = el.contentDocument || (el.contentWindow && el.contentWindow.document) || null;
        } catch (err) {
          frameDoc = null;
        }
        if (frameDoc) {
          var frameRect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
          var dx = frameRect && Number(frameRect.left) ? Number(frameRect.left) : 0;
          var dy = frameRect && Number(frameRect.top) ? Number(frameRect.top) : 0;
          walk(
            frameDoc,
            offsetX + dx + (Number(el.clientLeft) || 0),
            offsetY + dy + (Number(el.clientTop) || 0),
            depth + 1
          );
        }
      }
    }
  };
  walk(document, 0, 0, 0);
  if (!entries.length) return null;
  var measure = function (entry) {
    var video = entry.video;
    var rect = rectOf(video);
    var width = rect ? rect.width : 0;
    var height = rect ? rect.height : 0;
    var left = (rect ? rect.left : 0) + entry.offsetX;
    var top = (rect ? rect.top : 0) + entry.offsetY;
    var viewportW = viewW > 0 ? viewW : width;
    var viewportH = viewH > 0 ? viewH : height;
    var rawArea = width * height;
    var eligible = true;
    try {
      if (video.isConnected === false) eligible = false;
    } catch (err) {
      eligible = false;
    }
    if (!rect || width < 40 || height < 30 || rawArea <= 0) eligible = false;
    if (!eligible) {
      return {
        eligible: false,
        video: video,
        entry: entry,
        score: -9999,
        visibleFraction: 0,
        playing: false,
        ready: 0,
        ended: false,
        activeHint: false,
        container: null,
        visibleRect: null
      };
    }
    var clipLeft = 0;
    var clipTop = 0;
    var clipRight = viewportW;
    var clipBottom = viewportH;
    var el = video;
    var depth = 0;
    while (el && depth <= 40) {
      if (isHiddenElement(el)) {
        eligible = false;
        break;
      }
      if (el !== video) {
        var ancestorRect = rectOf(el);
        if (!ancestorRect) {
          eligible = false;
          break;
        }
        var ancestorStyle = styleOf(el);
        if (clipsOverflow(ancestorStyle)) {
          clipLeft = Math.max(clipLeft, ancestorRect.left + entry.offsetX);
          clipTop = Math.max(clipTop, ancestorRect.top + entry.offsetY);
          clipRight = Math.min(
            clipRight,
            ancestorRect.left + entry.offsetX + ancestorRect.width
          );
          clipBottom = Math.min(
            clipBottom,
            ancestorRect.top + entry.offsetY + ancestorRect.height
          );
        }
      }
      if (isDocRoot(el)) break;
      el = el.parentElement || null;
      depth += 1;
    }
    clipLeft = Math.max(clipLeft, left);
    clipTop = Math.max(clipTop, top);
    clipRight = Math.min(clipRight, left + width);
    clipBottom = Math.min(clipBottom, top + height);
    var visibleWidth = Math.max(0, clipRight - clipLeft);
    var visibleHeight = Math.max(0, clipBottom - clipTop);
    var visibleArea = visibleWidth * visibleHeight;
    var visibleFraction = rawArea > 0 ? visibleArea / rawArea : 0;
    if (
      !eligible ||
      visibleWidth < 32 ||
      visibleHeight < 24 ||
      visibleArea < 1200 ||
      visibleFraction < 0.12
    ) {
      return {
        eligible: false,
        video: video,
        entry: entry,
        score: -9999,
        visibleFraction: visibleFraction,
        playing: false,
        ready: 0,
        ended: false,
        activeHint: false,
        container: null,
        visibleRect: null
      };
    }
    var ended = false;
    var paused = true;
    var muted = false;
    try {
      ended = video.ended === true;
      paused = video.paused !== false;
      muted = video.muted === true;
    } catch (err) {
      ended = false;
      paused = true;
      muted = false;
    }
    var ready = 0;
    try {
      ready = Number(video.readyState) || 0;
    } catch (err) {
      ready = 0;
    }
    var playing = !paused && !ended && ready >= 2;
    var centerX = (clipLeft + visibleWidth / 2) / Math.max(1, viewportW);
    var centerY = (clipTop + visibleHeight / 2) / Math.max(1, viewportH);
    var dx = Math.max(-1, Math.min(1, centerX * 2 - 1));
    var dy = Math.max(-1, Math.min(1, centerY * 2 - 1));
    var centerDist = Math.min(1, Math.sqrt(dx * dx + dy * dy) / Math.SQRT2);
    var visibleScore = visibleFraction * 40;
    var sizeScore = Math.min(1, visibleArea / Math.max(1, viewportW * viewportH)) * 20;
    var centerScore = (1 - centerDist) * 20;
    var playingScore = playing ? 35 : 0;
    var activeHint = hasActiveHint(video);
    var activeScore = activeHint ? 45 : 0;
    var readyScore = ready >= 2 ? 3 : ready >= 1 ? 1 : 0;
    var endedPenalty = ended ? 25 : 0;
    var mutedPenalty = playing && muted ? 4 : 0;
    var score =
      visibleScore +
      sizeScore +
      centerScore +
      playingScore +
      activeScore +
      readyScore -
      endedPenalty -
      mutedPenalty;
    return {
      eligible: true,
      video: video,
      entry: entry,
      score: score,
      visibleScore: visibleScore,
      sizeScore: sizeScore,
      centerScore: centerScore,
      visibleFraction: visibleFraction,
      playing: playing,
      ready: ready,
      ended: ended,
      activeHint: activeHint,
      container: containerRoot(video),
      visibleRect: {
        left: clipLeft,
        top: clipTop,
        width: visibleWidth,
        height: visibleHeight
      },
      index: entry.index
    };
  };
  var better = function (a, b) {
    if (!a.eligible) return false;
    if (!b.eligible) return true;
    if (a.score !== b.score) return a.score > b.score;
    if (a.playing !== b.playing) return a.playing;
    if (a.visibleFraction !== b.visibleFraction) return a.visibleFraction > b.visibleFraction;
    if (a.ready !== b.ready) return a.ready > b.ready;
    return a.index < b.index;
  };
  var best = null;
  var bestScore = null;
  var bestEnded = null;
  var bestEndedScore = null;
  for (var m = 0; m < entries.length; m += 1) {
    var measured = measure(entries[m]);
    if (!measured.eligible) continue;
    if (measured.ended) {
      if (!bestEndedScore || better(measured, bestEndedScore)) {
        bestEnded = entries[m];
        bestEndedScore = measured;
      }
    } else if (!bestScore || better(measured, bestScore)) {
      best = entries[m];
      bestScore = measured;
    }
  }
  if (!best && bestEnded) {
    best = bestEnded;
    bestScore = bestEndedScore;
  }
  if (!best || !bestScore) {
    try {
      if (topWindow) {
        topWindow.__studydeskActiveVideo = null;
        topWindow.__studydeskActiveVideoLock = null;
      }
    } catch (err) {}
    return null;
  }

  var locked = null;
  try {
    locked = topWindow ? topWindow.__studydeskActiveVideo || null : null;
  } catch (err) {
    locked = null;
  }
  var selected = best;
  var selectedScore = bestScore;
  var lockRefreshRequired = false;
  if (locked) {
    var lockedEntry = null;
    for (var k = 0; k < entries.length; k += 1) {
      if (entries[k].video === locked) {
        lockedEntry = entries[k];
        break;
      }
    }
    if (lockedEntry) {
      var lockedScore = measure(lockedEntry);
      if (lockedScore.eligible) {
        var priorLock = null;
        try {
          priorLock = topWindow ? topWindow.__studydeskActiveVideoLock || null : null;
        } catch (err) {
          priorLock = null;
        }
        var nowMs = Date.now();
        var currentSrc = '';
        try {
          currentSrc =
            locked.currentSrc ||
            locked.src ||
            (typeof locked.getAttribute === 'function' ? locked.getAttribute('src') || '' : '');
        } catch (err) {
          currentSrc = '';
        }
        var currentDuration = null;
        var currentAnchor = 0;
        try {
          var rawDuration = Number(locked.duration);
          currentDuration = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : null;
          currentAnchor = Number(locked.currentTime) || 0;
        } catch (err) {
          currentDuration = null;
          currentAnchor = 0;
        }
        var forceRelease = lockedScore.ended;
        if (!forceRelease && priorLock && priorLock.video === locked) {
          if (priorLock.src !== null && priorLock.src !== currentSrc) forceRelease = true;
          if (
            priorLock.duration !== null &&
            currentDuration !== null &&
            Math.abs(currentDuration - priorLock.duration) > 2 &&
            (currentDuration < priorLock.duration ||
              currentAnchor < Number(priorLock.anchor || 0) - 1.5)
          ) {
            forceRelease = true;
          }
          if (
            priorLock.videoWidth > 0 &&
            Number(locked.videoWidth) === 0 &&
            Number(locked.readyState) < 1
          ) {
            forceRelease = true;
          }
        }
        if (locked === best.video) {
          if (forceRelease) {
            lockRefreshRequired = true;
            var alternative = null;
            var alternativeScore = null;
            for (var n = 0; n < entries.length; n += 1) {
              if (entries[n].video === locked) continue;
              var candidateScore = measure(entries[n]);
              if (!candidateScore.eligible) continue;
              if (!alternativeScore || better(candidateScore, alternativeScore)) {
                alternative = entries[n];
                alternativeScore = candidateScore;
              }
            }
            if (alternative && alternativeScore) {
              selected = alternative;
              selectedScore = alternativeScore;
            }
          } else if (!priorLock || priorLock.video !== locked) {
            lockRefreshRequired = true;
          }
        } else if (!forceRelease) {
          var sameContainer = Boolean(
            lockedScore.container &&
            bestScore.container &&
            lockedScore.container === bestScore.container
          );
          var ttlValid =
            !priorLock ||
            priorLock.video !== locked ||
            nowMs - Number(priorLock.since || 0) <= 2500;
          var preferLocked = true;
          if (sameContainer) {
            if (bestScore.activeHint && !lockedScore.activeHint) preferLocked = false;
            else if (bestScore.score >= lockedScore.score + 8) preferLocked = false;
            else if (bestScore.playing && !lockedScore.playing) preferLocked = false;
            else if (!ttlValid && bestScore.score >= lockedScore.score) preferLocked = false;
          } else if (lockedScore.playing) {
            // Different or unknown container: protect the actively playing
            // course video from a newly injected larger autoplaying ad.
            if (bestScore.activeHint && bestScore.score >= lockedScore.score + 8) {
              preferLocked = false;
            }
          } else {
            if (bestScore.playing) preferLocked = false;
            else if (bestScore.activeHint && bestScore.score >= lockedScore.score) {
              preferLocked = false;
            } else if (!ttlValid && bestScore.score >= lockedScore.score) {
              preferLocked = false;
            }
          }
          if (preferLocked) {
            selected = lockedEntry;
            selectedScore = lockedScore;
          }
        }
      }
    }
  }

  var offset = { x: selected.offsetX, y: selected.offsetY };
  try {
    selected.video.__studydeskViewportOffset = offset;
    selected.video.__studydeskVisibleRect = selectedScore.visibleRect;
    selected.video.__studydeskVisibleFraction = selectedScore.visibleFraction;
    if (topWindow) {
      var previousLock = topWindow.__studydeskActiveVideoLock || null;
      topWindow.__studydeskActiveVideo = selected.video;
      if (
        !previousLock ||
        previousLock.video !== selected.video ||
        selected.video !== locked ||
        lockRefreshRequired
      ) {
        var srcValue = '';
        var durationValue = null;
        var widthValue = 0;
        try {
          srcValue =
            selected.video.currentSrc ||
            selected.video.src ||
            (typeof selected.video.getAttribute === 'function'
              ? selected.video.getAttribute('src') || ''
              : '');
          var durationRaw = Number(selected.video.duration);
          durationValue = Number.isFinite(durationRaw) && durationRaw > 0 ? durationRaw : null;
          widthValue = Number(selected.video.videoWidth) || 0;
          var anchorValue = Number(selected.video.currentTime) || 0;
        } catch (err) {}
        topWindow.__studydeskActiveVideoLock = {
          video: selected.video,
          since: Date.now(),
          src: srcValue,
          duration: durationValue,
          videoWidth: widthValue,
          anchor: anchorValue,
          score: selectedScore.score,
          container: selectedScore.container || null
        };
      }
    }
  } catch (err) {}
  return selected.video;
}
`;

/**
 * In-page media identity probe. Builds a stable per-video key and readable
 * title/author without relying on the unchanged feed URL:
 * - URL video IDs (`modal_id`, `/video/<id>`, etc.)
 * - active-slide DOM IDs (`[data-e2e-vid]`, `/video/` links)
 * - `<video>` element generation + `currentSrc` hash + duration
 * - active-slide caption/author text (generic platform shell titles rejected)
 */
export const MEDIA_IDENTITY_FN = `
function __sdMediaIdentity(video) {
  var win = typeof window !== 'undefined' ? window : null;
  var doc = typeof document !== 'undefined' ? document : null;
  var pageUrl = '';
  try {
    pageUrl = win && win.location && win.location.href ? String(win.location.href) : '';
  } catch (err) {
    pageUrl = '';
  }
  if (!pageUrl) {
    try {
      var canonical = doc && doc.querySelector ? doc.querySelector('link[rel="canonical"]') : null;
      pageUrl = canonical && canonical.href ? String(canonical.href) : '';
    } catch (err) {}
  }
  var norm = function (value) {
    return String(value == null ? '' : value).replace(/\\s+/g, ' ').trim();
  };
  var attr = function (el, name) {
    if (!el) return '';
    try {
      if (typeof el.getAttribute === 'function') {
        var value = el.getAttribute(name);
        return value == null ? '' : String(value);
      }
    } catch (err) {}
    try {
      var prop = el[name];
      return prop == null ? '' : String(prop);
    } catch (err) {}
    return '';
  };
  var list = function (root, selector) {
    if (!root || typeof root.querySelectorAll !== 'function') return [];
    if (String(selector || '').indexOf(',') === -1) {
      try {
        return Array.prototype.slice.call(root.querySelectorAll(selector));
      } catch (err) {
        return [];
      }
    }
    var parts = String(selector).split(',');
    var out = [];
    for (var p = 0; p < parts.length; p += 1) {
      var part = norm(parts[p]);
      if (!part) continue;
      try {
        var found = Array.prototype.slice.call(root.querySelectorAll(part));
        for (var f = 0; f < found.length; f += 1) {
          if (out.indexOf(found[f]) === -1) out.push(found[f]);
        }
      } catch (err) {}
    }
    return out;
  };
  var textOf = function (el) {
    if (!el) return '';
    var candidates = [
      el.textContent,
      el.innerText,
      typeof el.getAttribute === 'function' ? el.getAttribute('aria-label') : '',
      typeof el.getAttribute === 'function' ? el.getAttribute('alt') : '',
      el.getAttribute ? el.getAttribute('content') : ''
    ];
    for (var i = 0; i < candidates.length; i += 1) {
      var value = norm(candidates[i]);
      if (value) return value;
    }
    return '';
  };
  var genericTitle = function (value) {
    var raw = norm(value);
    if (!raw) return true;
    if (/^(抖音|抖音精选|抖音电脑版|抖音精选电脑版|抖音短视频|记录美好生活|打开抖音|登录|首页|小红书|快手|tiktok|douyin|youtube|bilibili|哔哩哔哩)$/i.test(raw)) {
      return true;
    }
    if (/(抖音旗下优质视频平台|抖音精选电脑版|抖音电脑版|记录美好生活|打开抖音|抖音短视频)/i.test(raw)) {
      return true;
    }
    return false;
  };
  var cleanTitle = function (value) {
    var raw = norm(value)
      .replace(/\\s*[-–—|·]\\s*抖音(?:精选|短视频|电脑版)?.*$/i, '')
      .replace(/\\s*[-–—|·]\\s*(小红书|快手|TikTok|YouTube|哔哩哔哩).*$/i, '')
      .trim();
    if (!raw || raw.length < 2 || genericTitle(raw)) return null;
    if (/^(播放|暂停|全屏|退出全屏|更多|收藏|分享|评论|点赞|关注|已关注|静音|取消静音|画中画|下载|举报)$/.test(raw)) {
      return null;
    }
    return raw.slice(0, 90);
  };
  var cleanAuthor = function (value) {
    var raw = norm(value);
    if (!raw || raw.length < 2 || raw.length > 60 || genericTitle(raw)) return null;
    if (/^(播放|暂停|全屏|更多|收藏|分享|评论|点赞|关注|已关注|下载|举报)$/.test(raw)) {
      return null;
    }
    return raw;
  };
  var platformFromUrl = function (rawUrl) {
    var url = null;
    try {
      url = new URL(rawUrl);
    } catch (err) {
      url = null;
    }
    if (!url) return { platform: 'generic', host: '', path: '', search: '' };
    var host = String(url.hostname || '').toLowerCase().replace(/^(www|m|mobile)\\./, '');
    var platform = 'generic';
    if (host === 'douyin.com' || /\\.douyin\\.com$/.test(host)) platform = 'douyin';
    else if (host === 'xiaohongshu.com' || /\\.xiaohongshu\\.com$/.test(host) || host === 'xhslink.com') platform = 'xiaohongshu';
    else if (host === 'kuaishou.com' || /\\.kuaishou\\.com$/.test(host)) platform = 'kuaishou';
    else if (host === 'tiktok.com' || /\\.tiktok\\.com$/.test(host)) platform = 'tiktok';
    else if (host === 'youtube.com' || /\\.youtube\\.com$/.test(host) || host === 'youtu.be') platform = 'youtube';
    else if (host === 'bilibili.com' || /\\.bilibili\\.com$/.test(host) || host === 'b23.tv') platform = 'bilibili';
    return {
      platform: platform,
      host: host,
      path: String(url.pathname || '/'),
      search: String(url.search || '')
    };
  };
  var cleanId = function (value) {
    var raw = norm(value).replace(/^['"]|['"]$/g, '');
    if (!raw || raw.length > 80) return null;
    return /^[A-Za-z0-9_-]{3,80}$/.test(raw) ? raw : null;
  };
  var urlInfo = platformFromUrl(pageUrl);
  var platform = urlInfo.platform;
  var urlVideoId = null;
  var queryMatch = /[?&](?:modal_id|aweme_id|awemeId|vid|note_id|photoId)=([^&#]+)/i.exec(urlInfo.search);
  if (queryMatch) urlVideoId = cleanId(decodeURIComponent(queryMatch[1]));
  if (!urlVideoId) {
    var pathMatch = /\\/(?:video|note|explore|short-video|photo|shorts)\\/([^/?#]+)/i.exec(
      urlInfo.path
    );
    if (pathMatch) urlVideoId = cleanId(pathMatch[1]);
  }
  if (!urlVideoId && platform === 'youtube') {
    var vMatch = /[?&]v=([^&#]+)/i.exec(urlInfo.search);
    if (vMatch) urlVideoId = cleanId(vMatch[1]);
    if (!urlVideoId && urlInfo.host === 'youtu.be') {
      var shortMatch = /^\\/([^/?#]+)/i.exec(urlInfo.path);
      if (shortMatch) urlVideoId = cleanId(shortMatch[1]);
    }
  }
  if (urlVideoId && platform === 'bilibili') {
    var biliPageMatch = /[?&]p=(\\d+)/i.exec(urlInfo.search);
    var biliPageNum = biliPageMatch && biliPageMatch[1] ? parseInt(biliPageMatch[1], 10) : NaN;
    if (isFinite(biliPageNum) && biliPageNum > 1) {
      urlVideoId = urlVideoId + '#p' + String(biliPageNum);
    }
  }
  var isFeedEntry = false;
  if (!urlVideoId && platform === 'douyin') {
    isFeedEntry = /^\\/(jingxuan|discover|following|friends|recommend)?$/i.test(urlInfo.path || '/');
  } else if (!urlVideoId && platform === 'xiaohongshu') {
    isFeedEntry = /^\\/(explore|home)?$/i.test(urlInfo.path || '/');
  } else if (!urlVideoId && platform === 'kuaishou') {
    isFeedEntry = /^\\/(discover|following)?$/i.test(urlInfo.path || '/');
  } else if (!urlVideoId && platform === 'tiktok') {
    isFeedEntry = /^\\/(foryou|following)?$/i.test(urlInfo.path || '/');
  }

  var isDocRoot = function (el) {
    if (!el) return true;
    var tag = el.tagName ? String(el.tagName).toUpperCase() : '';
    return tag === 'HTML' || tag === 'BODY';
  };
  var hasItemHint = function (el) {
    if (!el) return false;
    var marker = (
      (typeof el.className === 'string' ? el.className : attr(el, 'class')) +
      ' ' +
      String(el.id || '') +
      ' ' +
      attr(el, 'data-e2e')
    ).toLowerCase();
    return /(slide|swiper|feed|video|item|card|note)/.test(marker);
  };
  var hasMediaFields = function (el) {
    if (!el) return false;
    var selectors = [
      '[data-e2e-vid]',
      '[data-aweme-id]',
      '[data-aweme_id]',
      '[data-video-id]',
      '[data-item-id]',
      '[data-modal-id]',
      '[data-e2e="video-desc"]',
      '[data-e2e="video-author-name"]'
    ];
    for (var i = 0; i < selectors.length; i += 1) {
      if (list(el, selectors[i]).length > 0) return true;
    }
    return false;
  };
  var rectOf = function (el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return null;
    try {
      var r = el.getBoundingClientRect();
      if (!r) return null;
      var left = Number(r.left) || 0;
      var top = Number(r.top) || 0;
      var width = Number(r.width) || 0;
      var height = Number(r.height) || 0;
      var right = Number.isFinite(Number(r.right)) ? Number(r.right) : left + width;
      var bottom = Number.isFinite(Number(r.bottom)) ? Number(r.bottom) : top + height;
      return { left: left, top: top, right: right, bottom: bottom, width: width, height: height };
    } catch (err) {
      return null;
    }
  };
  var hasGeometry = function (rect) {
    return Boolean(rect && rect.width > 0 && rect.height > 0);
  };
  var videoRect = rectOf(video);
  var recommendMarkerRe = /(recommend|related|suggest|sidebar|right-side|side-bar|aside)/i;
  var hasRecommendMarker = function (el) {
    if (!el) return false;
    var tag = el.tagName ? String(el.tagName).toUpperCase() : '';
    if (tag === 'ASIDE') return true;
    var marker = (
      (typeof el.className === 'string' ? el.className : attr(el, 'class')) +
      ' ' +
      String(el.id || '') +
      ' ' +
      attr(el, 'data-e2e')
    );
    return recommendMarkerRe.test(marker);
  };
  var extractIdFromElementOwn = function (el) {
    if (!el) return null;
    var idAttrs = [
      'data-e2e-vid',
      'data-aweme-id',
      'data-aweme_id',
      'data-video-id',
      'data-item-id',
      'data-modal-id'
    ];
    for (var i = 0; i < idAttrs.length; i += 1) {
      var found = cleanId(attr(el, idAttrs[i]));
      if (found) return found;
    }
    var href = attr(el, 'href');
    if (href) {
      var vm = /\\/video\\/([^/?#]+)/i.exec(href);
      if (vm) {
        var linkedId = cleanId(vm[1]);
        if (linkedId) return linkedId;
      }
      var mm = /[?&]modal_id=([^&#]+)/i.exec(href);
      if (mm) {
        var modalId = cleanId(decodeURIComponent(mm[1]));
        if (modalId) return modalId;
      }
    }
    return null;
  };
  var nearestVideoId = function (el) {
    var node = el;
    var steps = 0;
    while (node && steps <= 10 && !isDocRoot(node)) {
      var own = extractIdFromElementOwn(node);
      if (own) return own;
      var ownLinks = list(node, 'a[href*="/video/"], a[href*="modal_id="]');
      if (ownLinks.length === 1) {
        var onlyLinkId = extractIdFromElementOwn(ownLinks[0]);
        if (onlyLinkId) return onlyLinkId;
      } else if (ownLinks.length > 1) {
        var uniqueIds = {};
        var uniqueCount = 0;
        var lastId = null;
        for (var li = 0; li < ownLinks.length; li += 1) {
          var candId = extractIdFromElementOwn(ownLinks[li]);
          if (candId && !uniqueIds[candId]) {
            uniqueIds[candId] = true;
            uniqueCount += 1;
            lastId = candId;
            if (uniqueCount > 1) break;
          }
        }
        if (uniqueCount === 1 && lastId) return lastId;
        if (uniqueCount > 1) return null;
      }
      node = node.parentElement || null;
      steps += 1;
    }
    return null;
  };
  var collectDistinctSubtreeIds = function (root) {
    var ids = [];
    var seen = {};
    var add = function (id) {
      if (id && !seen[id]) {
        seen[id] = true;
        ids.push(id);
      }
    };
    add(extractIdFromElementOwn(root));
    var idNodes = list(
      root,
      '[data-e2e-vid], [data-aweme-id], [data-aweme_id], [data-video-id], [data-item-id], [data-modal-id], a[href*="/video/"], a[href*="modal_id="]'
    );
    for (var i = 0; i < idNodes.length; i += 1) {
      add(extractIdFromElementOwn(idNodes[i]));
      if (ids.length > 2) break;
    }
    return ids;
  };
  var isRecommendationRegion = function (el, vRect) {
    var node = el;
    var steps = 0;
    while (node && steps <= 12 && !isDocRoot(node)) {
      if (hasRecommendMarker(node)) return true;
      node = node.parentElement || null;
      steps += 1;
    }
    var elRect = rectOf(el);
    if (hasGeometry(vRect) && hasGeometry(elRect)) {
      if (elRect.left >= vRect.right - 4) return true;
      var overlapsVertically = elRect.bottom > vRect.top && elRect.top < vRect.bottom;
      if (overlapsVertically && elRect.left > vRect.left + vRect.width * 0.75) return true;
    }
    return false;
  };
  var isVisibleEl = function (el) {
    var r = rectOf(el);
    if (r && (r.width > 0 || r.height > 0)) return r.width > 0 && r.height > 0;
    return true;
  };
  var scoreNearMainVideo = function (elRect, vRect) {
    if (!hasGeometry(elRect) || !hasGeometry(vRect)) return 0;
    if (elRect.left >= vRect.right - 4) return -1000;
    var score = 0;
    var overlapLeft = Math.max(elRect.left, vRect.left);
    var overlapRight = Math.min(elRect.right, vRect.right);
    if (overlapRight > overlapLeft) {
      score += 40 * ((overlapRight - overlapLeft) / Math.max(1, elRect.width));
    }
    var dy = Math.abs(elRect.top - vRect.bottom);
    if (elRect.top >= vRect.top && elRect.top <= vRect.bottom + 260) {
      score += Math.max(0, 30 - dy / 12);
    }
    return score;
  };
  var hasConflictOrRecommendInside = function (el, expectedId) {
    if (!el) return true;
    if (hasRecommendMarker(el)) return true;
    if (list(el, 'video').length > 1) return true;
    if (list(el, '[data-e2e="video-desc"]').length > 1) return true;
    if (list(el, 'aside, [data-e2e*="recommend"], [class*="recommend"], [class*="related"], [class*="suggest"], [class*="sidebar"], [class*="right-side"], [class*="side-bar"]').length > 0) {
      return true;
    }
    if (expectedId) {
      var ids = collectDistinctSubtreeIds(el);
      for (var i = 0; i < ids.length; i += 1) {
        if (ids[i] !== expectedId) return true;
      }
    }
    return false;
  };
  var findTightMainVideoCard = function (videoEl, expectedId) {
    if (!videoEl) return null;
    var cursor = videoEl.parentElement || null;
    var depth = 0;
    var matchedCard = null;
    while (cursor && depth <= 9 && !isDocRoot(cursor)) {
      if (hasConflictOrRecommendInside(cursor, expectedId)) {
        break;
      }
      var hasOwnMatch = expectedId
        ? collectDistinctSubtreeIds(cursor).indexOf(expectedId) >= 0
        : false;
      var hasDescField =
        list(
          cursor,
          '[data-e2e="video-desc"], [data-e2e="feed-video-desc"], [data-e2e="video-title"], [data-e2e="feed-video-title"], h1'
        ).length > 0;
      if (hasDescField && (hasOwnMatch || !expectedId)) {
        return cursor;
      }
      if (hasOwnMatch) {
        matchedCard = cursor;
      } else if (!matchedCard && hasDescField) {
        matchedCard = cursor;
      } else if (!matchedCard && hasItemHint(cursor)) {
        matchedCard = cursor;
      }
      cursor = cursor.parentElement || null;
      depth += 1;
    }
    return matchedCard;
  };
  var findNearestUniqueOwningVideoId = function (videoEl) {
    if (!videoEl) return null;
    var cursor = videoEl.parentElement || null;
    var depth = 0;
    while (cursor && depth <= 9 && !isDocRoot(cursor)) {
      if (hasRecommendMarker(cursor)) return null;
      if (list(cursor, 'video').length > 1) return null;
      if (list(cursor, '[data-e2e="video-desc"]').length > 1) return null;
      if (
        list(
          cursor,
          'aside, [data-e2e*="recommend"], [class*="recommend"], [class*="related"], [class*="suggest"], [class*="sidebar"], [class*="right-side"], [class*="side-bar"]'
        ).length > 0
      ) {
        return null;
      }
      var ownCardId = extractIdFromElementOwn(cursor);
      if (ownCardId) return ownCardId;
      var candidateNodes = list(
        cursor,
        '[data-e2e-vid], [data-aweme-id], [data-aweme_id], [data-video-id], [data-item-id], [data-modal-id], a[href*="/video/"], a[href*="modal_id="]'
      );
      var uniqueId = null;
      var conflictCount = 0;
      for (var ci = 0; ci < candidateNodes.length; ci += 1) {
        if (isRecommendationRegion(candidateNodes[ci], videoRect)) continue;
        var candId = extractIdFromElementOwn(candidateNodes[ci]);
        if (!candId) continue;
        if (!uniqueId) {
          uniqueId = candId;
        } else if (uniqueId !== candId) {
          conflictCount += 1;
          break;
        }
      }
      if (conflictCount > 0) return null;
      if (uniqueId) return uniqueId;
      cursor = cursor.parentElement || null;
      depth += 1;
    }
    return null;
  };
  var isDouyinDetail = platform === 'douyin' && Boolean(urlVideoId);
  var slideRoot = null;
  if (isDouyinDetail) {
    slideRoot = findTightMainVideoCard(video, urlVideoId);
  } else if (video) {
    var cursor = video.parentElement || null;
    var depth = 0;
    while (cursor && depth <= 8 && !isDocRoot(cursor)) {
      if (hasMediaFields(cursor)) {
        slideRoot = cursor;
        break;
      }
      if (!slideRoot && hasItemHint(cursor)) slideRoot = cursor;
      cursor = cursor.parentElement || null;
      depth += 1;
    }
  }

  var domVideoId = null;
  var singleLink = null;
  var findDomId = function (scope) {
    if (!scope) return null;
    var attrNames = [
      'data-e2e-vid',
      'data-aweme-id',
      'data-aweme_id',
      'data-video-id',
      'data-item-id',
      'data-modal-id'
    ];
    for (var i = 0; i < attrNames.length; i += 1) {
      var own = cleanId(attr(scope, attrNames[i]));
      if (own) return own;
      if (video) {
        var videoOwn = cleanId(attr(video, attrNames[i]));
        if (videoOwn) return videoOwn;
      }
      var nodes = list(scope, '[' + attrNames[i] + ']');
      for (var j = 0; j < nodes.length; j += 1) {
        var found = cleanId(attr(nodes[j], attrNames[i]));
        if (found) return found;
      }
    }
    var links = list(scope, 'a[href*="/video/"]');
    for (var k = 0; k < links.length; k += 1) {
      var href = attr(links[k], 'href');
      var hrefMatch = /\\/video\\/([^/?#]+)/i.exec(href);
      var linkedId = hrefMatch ? cleanId(hrefMatch[1]) : null;
      if (linkedId) {
        singleLink = href;
        return linkedId;
      }
    }
    var modalLinks = list(scope, 'a[href*="modal_id="]');
    for (var n = 0; n < modalLinks.length; n += 1) {
      var modalHref = attr(modalLinks[n], 'href');
      var modalMatch = /[?&]modal_id=([^&#]+)/i.exec(modalHref);
      var modalId = modalMatch ? cleanId(decodeURIComponent(modalMatch[1])) : null;
      if (modalId) {
        singleLink = modalHref;
        return modalId;
      }
    }
    return null;
  };
  var observedDomVideoId = null;
  if (isDouyinDetail) {
    observedDomVideoId = extractIdFromElementOwn(video) || findDomId(slideRoot || video);
    if (!observedDomVideoId) {
      observedDomVideoId = findNearestUniqueOwningVideoId(video);
    }
  } else {
    domVideoId = findDomId(slideRoot || (!isFeedEntry ? doc : video));
    if (!domVideoId && video) domVideoId = findDomId(video);
    observedDomVideoId = domVideoId;
  }
  var identityConflict = Boolean(
    urlVideoId && observedDomVideoId && urlVideoId !== observedDomVideoId
  );
  var videoId = urlVideoId || observedDomVideoId;

  var scope = isDouyinDetail ? slideRoot : slideRoot || (isFeedEntry ? null : doc);
  var rawTitle = '';
  var rawAuthor = '';
  var titleSource = 'none';
  var titleOwnerId = null;
  var titleVerified = false;
  var selectors = [
    '[data-e2e="video-desc"]',
    '[data-e2e="feed-video-desc"]',
    '[data-e2e="video-title"]',
    '[data-e2e="feed-video-title"]',
    'h1',
    '[class*="desc"]',
    '[class*="title"]',
    '[class*="caption"]',
    'img[alt]',
    '[aria-label]'
  ];
  var authorSelectors = [
    '[data-e2e="video-author-name"]',
    '[data-e2e="feed-video-author"]',
    '[data-e2e="author-name"]',
    'a[href*="/user/"]',
    '[class*="author"]',
    '[class*="nickname"]',
    '[class*="username"]'
  ];
  var collectFrom = function (root, candidates, cleaner, guardOptions) {
    if (!root) return '';
    for (var i = 0; i < candidates.length; i += 1) {
      var nodes = list(root, candidates[i]);
      for (var j = 0; j < nodes.length; j += 1) {
        var el = nodes[j];
        if (guardOptions) {
          if (!isVisibleEl(el)) continue;
          if (isRecommendationRegion(el, videoRect)) continue;
          var cardId = nearestVideoId(el);
          if (guardOptions.expectedId && cardId && cardId !== guardOptions.expectedId) continue;
          if (guardOptions.requireExactId && (!guardOptions.expectedId || cardId !== guardOptions.expectedId)) {
            continue;
          }
        }
        var candidate = textOf(el);
        if (candidate && (!cleaner || cleaner(candidate))) return candidate;
      }
    }
    return '';
  };
  var douyinTitleSelectors = [
    '[data-e2e="video-desc"]',
    '[data-e2e="feed-video-desc"]',
    '[data-e2e="video-title"]',
    '[data-e2e="feed-video-title"]',
    'h1',
    '[class*="desc"]',
    '[class*="title"]',
    '[class*="caption"]'
  ];
  var title = null;
  if (isDouyinDetail) {
    if (slideRoot && !identityConflict) {
      var cardTitle = collectFrom(slideRoot, douyinTitleSelectors, cleanTitle, {
        expectedId: urlVideoId,
        requireExactId: false
      });
      if (cardTitle) {
        title = cleanTitle(cardTitle);
        if (title) {
          titleSource = 'main_card';
          titleOwnerId = urlVideoId;
          titleVerified = true;
        }
      }
    }
    if (!title && doc && !identityConflict) {
      var ownedCandidates = [];
      var mainSpecs = [
        { selector: '[data-e2e="video-desc"]', priority: 100 },
        { selector: '[data-e2e="feed-video-desc"]', priority: 95 },
        { selector: '[data-e2e="video-title"]', priority: 90 },
        { selector: '[data-e2e="feed-video-title"]', priority: 85 },
        { selector: 'h1', priority: 80 }
      ];
      for (var ms = 0; ms < mainSpecs.length; ms += 1) {
        var spec = mainSpecs[ms];
        var matchedNodes = list(doc, spec.selector);
        for (var mn = 0; mn < matchedNodes.length; mn += 1) {
          var candEl = matchedNodes[mn];
          if (!isVisibleEl(candEl)) continue;
          if (isRecommendationRegion(candEl, videoRect)) continue;
          var candOwner = nearestVideoId(candEl);
          if (!candOwner || candOwner !== urlVideoId) continue;
          var candText = cleanTitle(textOf(candEl));
          if (!candText) continue;
          ownedCandidates.push({
            text: candText,
            priority: spec.priority,
            score: scoreNearMainVideo(rectOf(candEl), videoRect)
          });
        }
      }
      if (ownedCandidates.length > 0) {
        ownedCandidates.sort(function (a, b) {
          return b.priority - a.priority || b.score - a.score;
        });
        title = ownedCandidates[0].text;
        titleSource = 'owned_dom';
        titleOwnerId = urlVideoId;
        titleVerified = true;
      }
    }
    if (!title && doc && !identityConflict) {
      var dyMetas = list(doc, 'meta[property="og:title"]');
      for (var dmd = 0; dmd < dyMetas.length; dmd += 1) {
        var ogCand = cleanTitle(textOf(dyMetas[dmd]));
        if (ogCand) {
          title = ogCand;
          titleSource = 'og:title';
          titleOwnerId = urlVideoId;
          titleVerified = true;
          break;
        }
      }
    }
    if (!title && doc && !identityConflict) {
      var dyDocTitle = '';
      try {
        dyDocTitle = doc.title || '';
      } catch (err) {}
      var docCand = cleanTitle(dyDocTitle);
      if (docCand) {
        title = docCand;
        titleSource = 'document.title';
        titleOwnerId = urlVideoId;
        titleVerified = true;
      }
    }
    if (!title) {
      title = '';
      titleSource = identityConflict ? 'conflict' : 'none';
      titleOwnerId = null;
      titleVerified = false;
    }
    if (slideRoot && !identityConflict) {
      rawAuthor = collectFrom(slideRoot, authorSelectors, cleanAuthor, {
        expectedId: urlVideoId,
        requireExactId: false
      });
    }
  } else {
    if (scope) {
      rawTitle = collectFrom(scope, selectors, cleanTitle);
      if (rawTitle) titleSource = slideRoot ? 'main_card' : 'document_dom';
    }
    if (!rawTitle && !isFeedEntry && doc) {
      rawTitle = collectFrom(doc, selectors, cleanTitle);
      if (rawTitle) titleSource = 'document_dom';
    }
    title = cleanTitle(rawTitle);
    if (!title && doc) {
      var metas = list(doc, 'meta[property="og:title"]');
      var descs = list(doc, 'meta[name="description"]');
      for (var md = 0; md < metas.length; md += 1) {
        title = cleanTitle(textOf(metas[md]));
        if (title) {
          titleSource = 'og:title';
          break;
        }
      }
      if (!title) {
        for (var dd = 0; dd < descs.length; dd += 1) {
          var desc = textOf(descs[dd]).split(/[。.!！?？]/)[0];
          title = cleanTitle(desc);
          if (title) {
            titleSource = 'meta:description';
            break;
          }
        }
      }
    }
    if (!title && !isFeedEntry && doc) {
      var docTitle = '';
      try {
        docTitle = doc.title || '';
      } catch (err) {}
      title = cleanTitle(docTitle);
      if (title) titleSource = 'document.title';
    }
    if (title) {
      titleOwnerId = videoId || null;
      titleVerified = !identityConflict;
    }
    if (scope) rawAuthor = collectFrom(scope, authorSelectors, cleanAuthor);
  }
  var author = cleanAuthor(rawAuthor);

  var src = '';
  var duration = null;
  var ended = false;
  var paused = true;
  var anchorSeconds = null;
  var visibleFraction = undefined;
  if (video) {
    try {
      src =
        video.currentSrc ||
        video.src ||
        attr(video, 'src') ||
        '';
      if (!src && typeof video.querySelector === 'function') {
        var sourceEl = video.querySelector('source[src]');
        if (sourceEl) src = attr(sourceEl, 'src');
      }
    } catch (err) {
      src = '';
    }
    try {
      var durationRaw = Number(video.duration);
      duration = Number.isFinite(durationRaw) && durationRaw > 0 ? durationRaw : null;
      ended = video.ended === true;
      paused = video.paused !== false;
      var anchorRaw = Number(video.currentTime);
      anchorSeconds = Number.isFinite(anchorRaw) ? anchorRaw : null;
      if (typeof video.__studydeskVisibleFraction === 'number') {
        visibleFraction = video.__studydeskVisibleFraction;
      }
    } catch (err) {}
  }
  var hashString = function (value) {
    var hash = 2166136261;
    var text = String(value || '');
    for (var i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    var hex = (hash >>> 0).toString(16);
    while (hex.length < 8) hex = '0' + hex;
    return hex.slice(0, 6);
  };
  var mediaState = null;
  try {
    if (win) {
      mediaState = win.__studydeskMediaState || null;
      if (!mediaState) {
        mediaState = {
          nextGen: 0,
          byElement: typeof WeakMap === 'function' ? new WeakMap() : null,
          fallbackKeys: [],
          fallbackValues: []
        };
        win.__studydeskMediaState = mediaState;
      }
    }
  } catch (err) {
    mediaState = null;
  }
  var stateFor = function (target) {
    if (!mediaState || !target) return null;
    try {
      if (mediaState.byElement) return mediaState.byElement.get(target) || null;
    } catch (err) {}
    var index = mediaState.fallbackKeys.indexOf(target);
    return index >= 0 ? mediaState.fallbackValues[index] : null;
  };
  var setStateFor = function (target, value) {
    if (!mediaState || !target) return;
    try {
      if (mediaState.byElement) {
        mediaState.byElement.set(target, value);
        return;
      }
    } catch (err) {}
    var index = mediaState.fallbackKeys.indexOf(target);
    if (index >= 0) mediaState.fallbackValues[index] = value;
    else {
      mediaState.fallbackKeys.push(target);
      mediaState.fallbackValues.push(value);
    }
  };
  var gen = 1;
  var previous = video ? stateFor(video) : null;
  if (previous) {
    gen = Math.max(1, Number(previous.gen) || 1);
    var srcChanged = String(previous.src || '') !== String(src || '');
    var durationChanged = Boolean(
      previous.duration != null &&
      duration != null &&
      Math.abs(Number(previous.duration) - Number(duration)) > 2
    );
    var idChanged = Boolean(
      previous.videoId && videoId && String(previous.videoId) !== String(videoId)
    );
    if (srcChanged || durationChanged || idChanged) {
      mediaState.nextGen = Math.max(Number(mediaState.nextGen) || 0, gen) + 1;
      gen = mediaState.nextGen;
    } else if (mediaState) {
      mediaState.nextGen = Math.max(Number(mediaState.nextGen) || 0, gen);
    }
  } else if (mediaState) {
    mediaState.nextGen = Math.max(Number(mediaState.nextGen) || 0, 0) + 1;
    gen = mediaState.nextGen;
  }
  if (video) {
    setStateFor(video, {
      gen: gen,
      src: src || '',
      duration: duration,
      videoId: videoId || ''
    });
  }
  var token =
    gen +
    ':' +
    hashString(src || '') +
    ':' +
    Math.round(duration || 0) +
    ':' +
    (videoId || 'x');
  var stable = Boolean(videoId);
  var mediaKey = stable ? platform + ':' + videoId : platform + ':' + token;
  var singleVideoUrl = null;
  if (videoId) {
    if (platform === 'douyin') singleVideoUrl = 'https://www.douyin.com/video/' + videoId;
    else if (platform === 'xiaohongshu') singleVideoUrl = 'https://www.xiaohongshu.com/explore/' + videoId;
    else if (platform === 'kuaishou') singleVideoUrl = 'https://www.kuaishou.com/short-video/' + videoId;
    else if (platform === 'tiktok') singleVideoUrl = 'https://www.tiktok.com/video/' + videoId;
    else if (platform === 'youtube') singleVideoUrl = 'https://www.youtube.com/watch?v=' + videoId;
    else if (platform === 'bilibili') {
      var parts = videoId.split('#p');
      singleVideoUrl = 'https://www.bilibili.com/video/' + parts[0] + (parts[1] ? '?p=' + parts[1] : '');
    }
  } else if (singleLink) {
    try {
      singleVideoUrl = new URL(singleLink, pageUrl).href;
    } catch (err) {
      singleVideoUrl = null;
    }
  }
  return {
    platform: platform,
    isFeedEntry: isFeedEntry,
    videoId: videoId || null,
    singleVideoUrl: singleVideoUrl,
    title: isDouyinDetail ? (title || '') : (title || null),
    author: author || null,
    titleSource: titleSource,
    titleOwnerId: titleOwnerId || undefined,
    titleVerified: titleVerified,
    observedDomVideoId: observedDomVideoId || undefined,
    identityConflict: identityConflict,
    elementGeneration: gen,
    src: src || null,
    durationSeconds: duration,
    ended: ended,
    mediaKey: mediaKey,
    stable: stable,
    videoToken: token,
    visibleFraction: visibleFraction,
    pageUrl: pageUrl || undefined,
    anchorSeconds: anchorSeconds,
    paused: paused
  };
}
`;

/** Extracts the message text from either Electron console-message signature. */
export function extractConsoleMessage(args: readonly unknown[]): string | null {
  const first = args[0];
  if (
    first &&
    typeof first === 'object' &&
    typeof (first as { message?: unknown }).message === 'string'
  ) {
    return (first as { message: string }).message;
  }
  for (const candidate of args.slice(1)) {
    if (typeof candidate === 'string') return candidate;
  }
  return null;
}

export function parseInputStateMessage(text: string): CourseInputState | null {
  if (typeof text !== 'string' || !text.startsWith(INPUT_STATE_CONSOLE_PREFIX)) return null;
  const raw = text.slice(INPUT_STATE_CONSOLE_PREFIX.length).trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as {
      editable?: unknown;
      composing?: unknown;
      known?: unknown;
    };
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      editable: parsed.editable === true,
      composing: parsed.composing === true,
      known: parsed.known !== false
    };
  } catch {
    return null;
  }
}

/**
 * Lightweight focus / IME watcher injected into the course page (B05). It
 * keeps `window.__studydeskInputState` fresh synchronously on focusin/out and
 * composition events, then reports through `console.debug` so the main
 * process sees state changes immediately (not on the 500ms poll).
 */
export function buildInputWatcherScript(): string {
  const prefix = JSON.stringify(INPUT_STATE_CONSOLE_PREFIX);
  return `(() => {
  var PREFIX = ${prefix};
  var win = typeof window !== 'undefined' ? window : null;
  var doc = typeof document !== 'undefined' ? document : null;
  if (!doc) return false;
  var state = (win && win.__studydeskInputState) || {
    editable: false,
    composing: false,
    known: false
  };
  if (win) win.__studydeskInputState = state;
  var composing = false;
  var editableOf = function (el) {
    if (!el) return false;
    var tag = el.tagName ? String(el.tagName).toUpperCase() : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (el.isContentEditable === true) return true;
    if (el.getAttribute && el.getAttribute('role') === 'textbox') return true;
    return false;
  };
  var FRAME_TAGS = { IFRAME: 1, WEBVIEW: 1, OBJECT: 1, EMBED: 1 };
  var activeElement = function (root) {
    var el = root && root.activeElement ? root.activeElement : null;
    var guard = 0;
    while (el && el.shadowRoot && el.shadowRoot.activeElement && guard < 8) {
      el = el.shadowRoot.activeElement;
      guard += 1;
    }
    return el;
  };
  var inspectElement = function (el, depth) {
    if (depth > 8) return { editable: false, known: false };
    if (!el) return { editable: false, known: true };
    var tag = el.tagName ? String(el.tagName).toUpperCase() : '';
    if (FRAME_TAGS[tag] === 1) {
      var frameDoc = null;
      try {
        frameDoc = el.contentDocument || (el.contentWindow && el.contentWindow.document) || null;
      } catch (err) {
        frameDoc = null;
      }
      if (!frameDoc) return { editable: false, known: false };
      var inner = null;
      try {
        inner = frameDoc.activeElement || null;
      } catch (err) {
        return { editable: false, known: false };
      }
      return inspectElement(inner, depth + 1);
    }
    if (el.shadowRoot && el.shadowRoot.activeElement) {
      return inspectElement(el.shadowRoot.activeElement, depth + 1);
    }
    return { editable: editableOf(el), known: true };
  };
  var report = function () {
    var info = { editable: false, known: false };
    try {
      info = inspectElement(activeElement(doc), 0);
    } catch (err) {
      info = { editable: false, known: false };
    }
    var known = info.known !== false;
    state.editable = composing || (known && info.editable === true);
    state.composing = composing;
    state.known = known;
    try {
      console.debug(
        PREFIX + JSON.stringify({ editable: state.editable, composing: state.composing, known: state.known })
      );
    } catch (err) {}
  };
  var hookDoc = function (targetDoc, isTop) {
    if (!targetDoc || !targetDoc.addEventListener) return;
    if (targetDoc.__studydeskInputHooked) return;
    targetDoc.__studydeskInputHooked = true;
    targetDoc.addEventListener('focusin', report, true);
    targetDoc.addEventListener('focusout', report, true);
    targetDoc.addEventListener(
      'compositionstart',
      function () {
        composing = true;
        report();
      },
      true
    );
    targetDoc.addEventListener(
      'compositionend',
      function () {
        composing = false;
        report();
      },
      true
    );
    if (isTop) targetDoc.addEventListener('selectionchange', report, true);
  };
  var hookFrames = function () {
    hookDoc(doc, true);
    var frames = [];
    try {
      frames = Array.prototype.slice.call(doc.querySelectorAll('iframe'));
    } catch (err) {
      frames = [];
    }
    for (var i = 0; i < frames.length; i += 1) {
      try {
        var frameDoc =
          frames[i].contentDocument ||
          (frames[i].contentWindow && frames[i].contentWindow.document) ||
          null;
        if (frameDoc) hookDoc(frameDoc, false);
      } catch (err) {}
    }
  };
  hookFrames();
  try {
    if (typeof MutationObserver === 'function' && doc.documentElement) {
      var observer = new MutationObserver(function () {
        hookFrames();
      });
      observer.observe(doc.documentElement, { childList: true, subtree: true });
    }
  } catch (err) {}
  report();
  return true;
})()`;
}

function togglePlayScript(): string {
  return `(async () => {
    ${VIDEO_PICKER_FN}
    const v = __sdPickVideo();
    if (!v) return { ok: false, error: '没有找到视频播放器' };
    try {
      if (v.paused) await v.play();
      else v.pause();
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
    return { ok: true, paused: !!v.paused };
  })()`;
}

function normalizeExpectedMediaKey(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed : undefined;
}

function expectedMediaGuardSnippet(expectedMediaKey?: string): string {
  const key = normalizeExpectedMediaKey(expectedMediaKey);
  if (!key) return '';
  return `
    const __sdMedia = __sdMediaIdentity(v);
    if (__sdMedia && __sdMedia.identityConflict === true) {
      return { ok: false, code: 'MEDIA_MISMATCH', error: '当前视频媒体身份存在冲突（URL 与 DOM 视频不一致），已拒绝操作' };
    }
    const __sdActualKey = __sdMedia && typeof __sdMedia.mediaKey === 'string' ? __sdMedia.mediaKey.trim() : '';
    if (!__sdActualKey || __sdActualKey !== ${JSON.stringify(key)}) {
      return { ok: false, code: 'MEDIA_MISMATCH', error: '当前视频媒体身份与目标任务不一致，已拒绝操作' };
    }`;
}

export function ensurePlayingScript(expectedMediaKey?: string): string {
  const key = normalizeExpectedMediaKey(expectedMediaKey);
  return `(async () => {
    ${VIDEO_PICKER_FN}
    ${key ? MEDIA_IDENTITY_FN : ''}
    const v = __sdPickVideo();
    if (!v) return { ok: false, error: '没有找到视频播放器' };${expectedMediaGuardSnippet(key)}
    try {
      if (v.paused || v.ended) await v.play();
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
    return { ok: true, paused: !!v.paused, ended: !!v.ended };
  })()`;
}

export function ensurePausedScript(expectedMediaKey?: string): string {
  const key = normalizeExpectedMediaKey(expectedMediaKey);
  return `(() => {
    ${VIDEO_PICKER_FN}
    ${key ? MEDIA_IDENTITY_FN : ''}
    const v = __sdPickVideo();
    if (!v) return { ok: false, error: '没有找到视频播放器' };${expectedMediaGuardSnippet(key)}
    try {
      if (!v.paused) v.pause();
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
    return { ok: true, paused: !!v.paused, ended: !!v.ended };
  })()`;
}

export function setRateScript(rate: number, expectedMediaKey?: string): string {
  const key = normalizeExpectedMediaKey(expectedMediaKey);
  return `(() => {
    ${VIDEO_PICKER_FN}
    ${key ? MEDIA_IDENTITY_FN : ''}
    const v = __sdPickVideo();
    if (!v) return { ok: false, error: '没有找到视频播放器' };${expectedMediaGuardSnippet(key)}
    try {
      if (window.__studydeskRateController) window.__studydeskRateController.set(${JSON.stringify(rate)});
      else { v.defaultPlaybackRate = ${JSON.stringify(rate)}; v.playbackRate = ${JSON.stringify(rate)}; }
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
    return { ok: true, rate: Number(v.playbackRate) };
  })()`;
}

function seekDeltaScript(delta: number): string {
  return `(() => {
    ${VIDEO_PICKER_FN}
    const v = __sdPickVideo();
    if (!v) return { ok: false, error: '没有找到视频播放器' };
    try {
      const current = Number(v.currentTime) || 0;
      const duration = Number.isFinite(v.duration) ? Number(v.duration) : null;
      const raw = current + (${JSON.stringify(delta)});
      const next = Math.max(0, duration !== null ? Math.min(duration, raw) : raw);
      v.currentTime = next;
      return { ok: true, currentTime: next };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  })()`;
}

export interface SeekAbsoluteScriptOptions {
  seconds: number;
  expectedMediaKey?: string;
  pauseFirst?: boolean;
  toleranceSeconds?: number;
  timeoutMs?: number;
  rvfcTimeoutMs?: number;
}

export function seekAbsoluteScript(options: SeekAbsoluteScriptOptions): string {
  const target = Number(options.seconds);
  const expectedMediaKey = normalizeExpectedMediaKey(options.expectedMediaKey) ?? '';
  const pauseFirst = options.pauseFirst !== false;
  const tolerance =
    typeof options.toleranceSeconds === 'number' &&
    Number.isFinite(options.toleranceSeconds) &&
    options.toleranceSeconds > 0
      ? options.toleranceSeconds
      : 0.15;
  const timeoutMs =
    typeof options.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs >= 50
      ? Math.trunc(options.timeoutMs)
      : 4500;
  const rvfcTimeoutMs =
    typeof options.rvfcTimeoutMs === 'number' &&
    Number.isFinite(options.rvfcTimeoutMs) &&
    options.rvfcTimeoutMs >= 20
      ? Math.trunc(options.rvfcTimeoutMs)
      : 350;

  return `(async () => {
    ${VIDEO_PICKER_FN}
    ${MEDIA_IDENTITY_FN}
    const __sdTarget = ${JSON.stringify(target)};
    const __sdExpectedKey = ${JSON.stringify(expectedMediaKey)};
    const __sdPauseFirst = ${JSON.stringify(pauseFirst)};
    const __sdTolerance = ${JSON.stringify(tolerance)};
    const __sdTimeoutMs = ${JSON.stringify(timeoutMs)};
    const __sdRvfcTimeoutMs = ${JSON.stringify(rvfcTimeoutMs)};
    if (!Number.isFinite(__sdTarget) || __sdTarget < 0) {
      return { ok: false, code: 'INVALID_ARGUMENT', error: '目标时间必须是非负有限数字' };
    }
    const v = __sdPickVideo();
    if (!v) return { ok: false, code: 'NO_VIDEO', error: '没有找到视频播放器' };
    const __sdReadIdentity = (el) => {
      try {
        return __sdMediaIdentity(el) || null;
      } catch (err) {
        return null;
      }
    };
    const __sdReadKey = (el) => {
      const info = __sdReadIdentity(el);
      return info && typeof info.mediaKey === 'string' ? info.mediaKey.trim() : '';
    };
    const __sdDurationOf = (el) => {
      const d = Number(el && el.duration);
      return Number.isFinite(d) && d > 0 ? d : null;
    };
    const __sdInitialIdentity = __sdReadIdentity(v);
    const __sdInitialKey =
      __sdInitialIdentity && typeof __sdInitialIdentity.mediaKey === 'string'
        ? __sdInitialIdentity.mediaKey.trim()
        : '';
    if (__sdInitialIdentity && __sdInitialIdentity.identityConflict === true) {
      return {
        ok: false,
        code: 'MEDIA_MISMATCH',
        error: '当前视频媒体身份存在冲突（URL 与 DOM 视频不一致），已拒绝定位',
        duration: __sdDurationOf(v),
        paused: !!v.paused,
        mediaKey: __sdInitialKey || null
      };
    }
    if (__sdExpectedKey && (!__sdInitialKey || __sdInitialKey !== __sdExpectedKey)) {
      return {
        ok: false,
        code: 'MEDIA_MISMATCH',
        error: '当前视频媒体身份与目标任务不一致，已拒绝定位',
        duration: __sdDurationOf(v),
        paused: !!v.paused,
        mediaKey: __sdInitialKey || null
      };
    }
    const __sdEnsureSameVideo = () => {
      const current = __sdPickVideo();
      if (!current || current !== v) {
        return { ok: false, key: '' };
      }
      const info = __sdReadIdentity(v);
      const key = info && typeof info.mediaKey === 'string' ? info.mediaKey.trim() : '';
      if (info && info.identityConflict === true) {
        return { ok: false, key };
      }
      if (__sdExpectedKey && (!key || key !== __sdExpectedKey)) {
        return { ok: false, key };
      }
      if (__sdInitialKey && key && key !== __sdInitialKey) {
        return { ok: false, key };
      }
      return { ok: true, key };
    };
    const __sdDuration = __sdDurationOf(v);
    const __sdSeekableRanges = [];
    try {
      const sk = v.seekable;
      const len = sk && Number.isFinite(sk.length) ? Math.max(0, Math.floor(sk.length)) : 0;
      for (let i = 0; i < len; i += 1) {
        const start = Number(sk.start(i));
        const end = Number(sk.end(i));
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
          __sdSeekableRanges.push({ start, end });
        }
      }
    } catch (err) {}
    const __sdReady = Number(v.readyState) || 0;
    if (__sdDuration === null && __sdSeekableRanges.length === 0) {
      return {
        ok: false,
        code: __sdReady < 1 ? 'MEDIA_NOT_READY' : 'NOT_SEEKABLE',
        error:
          __sdReady < 1
            ? '视频元数据尚未加载完成，暂时无法精确定位'
            : '当前视频不支持精确定位（可能是直播流或不可拖动源）',
        duration: null,
        paused: !!v.paused,
        mediaKey: __sdInitialKey || null
      };
    }
    if (__sdDuration !== null && __sdTarget > __sdDuration) {
      return {
        ok: false,
        code: 'OUT_OF_RANGE',
        error: '目标时间超出视频时长范围（0–' + __sdDuration.toFixed(2) + 's）',
        duration: __sdDuration,
        paused: !!v.paused,
        mediaKey: __sdInitialKey || null
      };
    }
    if (__sdSeekableRanges.length > 0) {
      const inRange = __sdSeekableRanges.some(
        (r) => __sdTarget >= r.start - __sdTolerance && __sdTarget <= r.end + __sdTolerance
      );
      if (!inRange) {
        const minStart = __sdSeekableRanges[0].start;
        const maxEnd = __sdSeekableRanges[__sdSeekableRanges.length - 1].end;
        return {
          ok: false,
          code: 'OUT_OF_RANGE',
          error:
            '目标时间超出当前可拖动范围（' +
            minStart.toFixed(2) +
            '–' +
            maxEnd.toFixed(2) +
            's）',
          duration: __sdDuration,
          paused: !!v.paused,
          mediaKey: __sdInitialKey || null
        };
      }
    }
    if (__sdPauseFirst) {
      try {
        if (!v.paused) v.pause();
      } catch (err) {
        return {
          ok: false,
          code: 'PAUSE_FAILED',
          error: '定位前暂停视频失败：' + String((err && err.message) || err),
          duration: __sdDurationOf(v),
          paused: !!v.paused,
          mediaKey: __sdInitialKey || null
        };
      }
    }
    const __sdMatchesTarget = () => {
      const cur = Number(v.currentTime);
      return (
        Number.isFinite(cur) &&
        !v.seeking &&
        (Number(v.readyState) || 0) >= 2 &&
        Math.abs(cur - __sdTarget) <= __sdTolerance
      );
    };
    const __sdWaitSeeked = () =>
      new Promise((resolve) => {
        let done = false;
        let timer = null;
        let poll = null;
        let sawSeeked = false;
        const finish = (outcome) => {
          if (done) return;
          done = true;
          if (timer !== null) clearTimeout(timer);
          if (poll !== null) clearInterval(poll);
          try {
            if (typeof v.removeEventListener === 'function') {
              v.removeEventListener('seeked', onSeeked);
            }
          } catch (err) {}
          resolve(outcome);
        };
        const checkState = () => {
          const id = __sdEnsureSameVideo();
          if (!id.ok) {
            finish({ ok: false, code: 'MEDIA_MISMATCH', mediaKey: id.key });
            return;
          }
          if (__sdMatchesTarget() && (sawSeeked || !needsSeekEvent)) {
            finish({ ok: true, mediaKey: id.key });
          }
        };
        const onSeeked = () => {
          sawSeeked = true;
          checkState();
        };
        const curBefore = Number(v.currentTime);
        const needsSeekEvent =
          !Number.isFinite(curBefore) ||
          Math.abs(curBefore - __sdTarget) > 0.001 ||
          !!v.seeking ||
          (Number(v.readyState) || 0) < 2;
        try {
          if (typeof v.addEventListener === 'function') {
            v.addEventListener('seeked', onSeeked);
          }
        } catch (err) {}
        try {
          if (
            !Number.isFinite(curBefore) ||
            Math.abs(curBefore - __sdTarget) > 0.001
          ) {
            v.currentTime = __sdTarget;
          }
        } catch (err) {
          finish({
            ok: false,
            code: 'SEEK_FAILED',
            error: String((err && err.message) || err)
          });
          return;
        }
        if (!needsSeekEvent && __sdMatchesTarget()) {
          checkState();
          return;
        }
        poll = setInterval(checkState, 50);
        timer = setTimeout(() => {
          const id = __sdEnsureSameVideo();
          if (!id.ok) {
            finish({ ok: false, code: 'MEDIA_MISMATCH', mediaKey: id.key });
            return;
          }
          if (__sdMatchesTarget()) {
            finish({ ok: true, mediaKey: id.key });
            return;
          }
          finish({
            ok: false,
            code: (Number(v.readyState) || 0) < 2 ? 'MEDIA_NOT_READY' : 'SEEK_TIMEOUT',
            mediaKey: id.key
          });
        }, __sdTimeoutMs);
      });
    const seekOutcome = await __sdWaitSeeked();
    if (!seekOutcome.ok) {
      const actual = Number(v.currentTime);
      const code = seekOutcome.code || 'SEEK_FAILED';
      const fallbackError =
        code === 'MEDIA_MISMATCH'
          ? '定位过程中视频已切换，已取消操作'
          : code === 'MEDIA_NOT_READY'
            ? '目标帧尚未解码就绪，无法确认画面'
            : '精确定位超时，未能确认目标帧';
      return {
        ok: false,
        code,
        error: seekOutcome.error || fallbackError,
        actualTime: Number.isFinite(actual) ? actual : undefined,
        duration: __sdDurationOf(v),
        paused: !!v.paused,
        mediaKey: seekOutcome.mediaKey || __sdInitialKey || null
      };
    }
    const __sdWaitDoubleRaf = () =>
      new Promise((resolve) => {
        const raf =
          typeof requestAnimationFrame === 'function'
            ? requestAnimationFrame
            : (cb) => setTimeout(() => cb(Date.now()), 16);
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(guard);
          resolve();
        };
        const guard = setTimeout(done, 200);
        try {
          raf(() => {
            try {
              raf(() => done());
            } catch (err) {
              done();
            }
          });
        } catch (err) {
          done();
        }
      });
    const __sdWaitPresented = async () => {
      if (typeof v.requestVideoFrameCallback === 'function') {
        const gotFrame = await new Promise((resolve) => {
          let settled = false;
          let handle = null;
          const finish = (ok) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (!ok && handle !== null && typeof v.cancelVideoFrameCallback === 'function') {
              try {
                v.cancelVideoFrameCallback(handle);
              } catch (err) {}
            }
            resolve(ok);
          };
          const timer = setTimeout(() => finish(false), __sdRvfcTimeoutMs);
          try {
            handle = v.requestVideoFrameCallback(() => finish(true));
          } catch (err) {
            finish(false);
          }
        });
        if (gotFrame) return;
      }
      await __sdWaitDoubleRaf();
    };
    await __sdWaitPresented();
    const afterId = __sdEnsureSameVideo();
    const actualTime = Number(v.currentTime);
    const durationAfter = __sdDurationOf(v);
    if (!afterId.ok) {
      return {
        ok: false,
        code: 'MEDIA_MISMATCH',
        error: '目标帧确认期间视频已切换，已取消操作',
        actualTime: Number.isFinite(actualTime) ? actualTime : undefined,
        duration: durationAfter,
        paused: !!v.paused,
        mediaKey: afterId.key || null
      };
    }
    if (
      !Number.isFinite(actualTime) ||
      v.seeking ||
      (Number(v.readyState) || 0) < 2 ||
      Math.abs(actualTime - __sdTarget) > __sdTolerance
    ) {
      return {
        ok: false,
        code: (Number(v.readyState) || 0) < 2 ? 'MEDIA_NOT_READY' : 'SEEK_INACCURATE',
        error:
          (Number(v.readyState) || 0) < 2
            ? '目标帧解码状态丢失，无法确认画面'
            : '定位后播放位置偏离目标容差（±' + __sdTolerance.toFixed(2) + 's）',
        actualTime: Number.isFinite(actualTime) ? actualTime : undefined,
        duration: durationAfter,
        paused: !!v.paused,
        mediaKey: afterId.key || __sdInitialKey || null
      };
    }
    return {
      ok: true,
      actualTime,
      duration: durationAfter,
      paused: !!v.paused,
      mediaKey: afterId.key || __sdInitialKey || null
    };
  })()`;
}

function extractSelectionScript(): string {
  return `(() => {
    const selection = window.getSelection();
    const text = selection ? String(selection.toString() || '').replace(/\\s+/g, ' ').trim() : '';
    if (!text) return { ok: false, error: '没有选中网页文字，先在页面里拖选一段文字' };
    return { ok: true, text };
  })()`;
}

function wrapSelectionScript(id: string, color: AnnotationColor): string {
  return `(() => {
    ${VIDEO_PICKER_FN}
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      return { ok: false, error: '没有选中网页文字，先在页面里拖选一段文字' };
    }
    const range = selection.getRangeAt(0);
    const text = String(selection.toString() || '').replace(/\\s+/g, ' ').trim();
    if (!text) return { ok: false, error: '没有选中网页文字，先在页面里拖选一段文字' };
    if (!document.body) return { ok: false, error: '页面尚未准备好' };
    const id = ${JSON.stringify(id)};
    const color = ${JSON.stringify(color)};
    const mark = document.createElement('mark');
    mark.setAttribute('data-studydesk-mark', id);
    mark.setAttribute('data-studydesk-color', color);
    mark.className = 'studydesk-mark studydesk-mark-' + color;
    try {
      range.surroundContents(mark);
    } catch (err) {
      try {
        const contents = range.extractContents();
        mark.appendChild(contents);
        range.insertNode(mark);
      } catch (err2) {
        return { ok: false, error: '这段选区跨越多层元素，暂时无法高亮' };
      }
    }
    const selectorOf = (node) => {
      const parts = [];
      let current = node;
      let depth = 0;
      while (current && current.nodeType === 1 && current !== document.body && depth < 6) {
        let part = current.tagName.toLowerCase();
        if (current.id) {
          part += '#' + current.id;
          parts.unshift(part);
          break;
        }
        const parent = current.parentElement;
        if (parent) {
          const sameTag = Array.from(parent.children).filter(
            (child) => child.tagName === current.tagName
          );
          if (sameTag.length > 1) part += ':nth-of-type(' + (sameTag.indexOf(current) + 1) + ')';
        }
        parts.unshift(part);
        current = parent;
        depth += 1;
      }
      return parts.join(' > ');
    };
    const selector = selectorOf(mark.parentElement || mark);
    const video = __sdPickVideo();
    const anchorSeconds =
      video && Number.isFinite(video.currentTime)
        ? Math.round(Number(video.currentTime) * 100) / 100
        : null;
    try {
      selection.removeAllRanges();
    } catch (err) {}
    return { ok: true, text: text, selector: selector, anchorSeconds: anchorSeconds };
  })()`;
}

function restoreMarksScript(
  items: Array<{ id: string; quote: string; color: string; comment: string }>
): string {
  return `(() => {
    const items = ${JSON.stringify(items)};
    const marks = [];
    const skipTags = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEXTAREA: 1 };
    for (const item of items) {
      try {
        if (!item || !item.id || !item.quote) continue;
        const existing = document.querySelector(
          'mark[data-studydesk-mark="' + String(item.id).replace(/"/g, '') + '"]'
        );
        if (existing) continue;
        const rawQuote = String(item.quote);
        const normalized = rawQuote.replace(/\\s+/g, ' ').trim();
        if (!normalized) continue;
        const root = document.body || document.documentElement;
        if (!root) continue;
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
          acceptNode(node) {
            const parent = node.parentElement;
            if (!parent || skipTags[parent.tagName]) return NodeFilter.FILTER_REJECT;
            if (parent.closest && parent.closest('mark[data-studydesk-mark]')) {
              return NodeFilter.FILTER_REJECT;
            }
            return NodeFilter.FILTER_ACCEPT;
          }
        });
        let node = walker.nextNode();
        while (node) {
          const value = String(node.nodeValue || '');
          let start = value.indexOf(rawQuote);
          let length = rawQuote.length;
          if (start < 0) {
            const compact = value.replace(/\\s+/g, ' ');
            if (compact.length === value.length) {
              const idx = compact.indexOf(normalized);
              if (idx >= 0) {
                start = idx;
                length = normalized.length;
              }
            }
          }
          if (start >= 0) {
            try {
              const range = document.createRange();
              range.setStart(node, start);
              range.setEnd(node, start + length);
              const mark = document.createElement('mark');
              mark.setAttribute('data-studydesk-mark', item.id);
              mark.setAttribute('data-studydesk-color', item.color || 'amber');
              mark.className = 'studydesk-mark studydesk-mark-' + (item.color || 'amber');
              if (item.comment) mark.title = String(item.comment);
              range.surroundContents(mark);
              marks.push(item.id);
              break;
            } catch (err) {}
          }
          node = walker.nextNode();
        }
      } catch (err) {}
    }
    return { restored: marks.length };
  })()`;
}

const CLEAR_MARKS_SCRIPT = `(() => {
  const marks = Array.from(document.querySelectorAll('mark[data-studydesk-mark]'));
  let cleared = 0;
  for (const mark of marks) {
    try {
      const parent = mark.parentNode;
      if (!parent) continue;
      while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
      parent.removeChild(mark);
      if (parent.normalize) parent.normalize();
      cleared += 1;
    } catch (err) {}
  }
  return { cleared: cleared };
})()`;

function playbackRateProbeScript(): string {
  return `(() => {
    ${VIDEO_PICKER_FN}
    const v = __sdPickVideo();
    if (!v) return null;
    const rate = Number(v.playbackRate);
    return Number.isFinite(rate) && rate > 0 ? rate : null;
  })()`;
}

function clampCourseZoom(value: number): number {
  const parsed = Number(value);
  const safe = Number.isFinite(parsed) ? parsed : COURSE_ZOOM_DEFAULT;
  return Math.round(Math.min(COURSE_ZOOM_MAX, Math.max(COURSE_ZOOM_MIN, safe)) * 100) / 100;
}

function zoomResultMessage(factor: number): string {
  return `网页缩放 ${Math.round(factor * 100)}%`;
}

function theaterEnterScript(): string {
  return `(() => {
    ${VIDEO_PICKER_FN}
    const STYLE_ID = ${JSON.stringify(THEATER_STYLE_ID)};
    const ATTR = ${JSON.stringify(THEATER_ATTR)};
    const STYLE_TEXT = [
      'html, body { overflow: hidden !important; background: #14120f !important; }',
      '[' + ATTR + '="1"] { position: fixed !important; inset: 0 !important; width: 100vw !important; height: 100vh !important; max-width: none !important; max-height: none !important; z-index: 2147483640 !important; background: #14120f !important; }',
      '[' + ATTR + '="1"] video, video[' + ATTR + '="1"] { width: 100% !important; height: 100% !important; max-width: none !important; max-height: none !important; object-fit: contain !important; }'
    ].join('\\n');
    const v = __sdPickVideo();
    if (!v) return { ok: false, error: '当前页面未检测到视频播放器' };
    const root = document.head || document.documentElement;
    if (!root) return { ok: false, error: '页面尚未准备好' };
    const previous = document.getElementById(STYLE_ID);
    if (previous && previous.parentNode) previous.parentNode.removeChild(previous);
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = STYLE_TEXT;
    root.appendChild(style);
    const marked = document.querySelectorAll('[' + ATTR + ']');
    for (let i = 0; i < marked.length; i += 1) marked[i].removeAttribute(ATTR);
    const isInside = (el) => !!el && el !== document.body && el !== document.documentElement;
    const classOf = (el) => {
      const raw = el ? el.className : '';
      if (typeof raw === 'string') return raw;
      if (raw && typeof raw.baseVal === 'string') return raw.baseVal;
      return '';
    };
    let target = null;
    const knownPlayers = ['.bpx-player-container', '.bilibili-player', '.ux-video-player'];
    for (let i = 0; i < knownPlayers.length && !target; i += 1) {
      const candidate = typeof v.closest === 'function' ? v.closest(knownPlayers[i]) : null;
      if (isInside(candidate)) target = candidate;
    }
    if (!target) {
      let node = v.parentElement;
      while (isInside(node)) {
        if (classOf(node).toLowerCase().indexOf('player') >= 0) {
          target = node;
          break;
        }
        node = node.parentElement;
      }
    }
    if (!target) target = v;
    target.setAttribute(ATTR, '1');
    try {
      if (typeof window !== 'undefined') window.__studydeskTheaterActive = true;
      if (
        typeof window !== 'undefined' &&
        typeof MutationObserver === 'function' &&
        document.documentElement
      ) {
        if (window.__studydeskTheaterObserver && window.__studydeskTheaterObserver.disconnect) {
          window.__studydeskTheaterObserver.disconnect();
        }
        var observer = new MutationObserver(function () {
          if (target && target.isConnected !== false) return;
          var styleNode = document.getElementById(STYLE_ID);
          if (styleNode && styleNode.parentNode) styleNode.parentNode.removeChild(styleNode);
          try {
            observer.disconnect();
          } catch (err) {}
          if (typeof window !== 'undefined') {
            window.__studydeskTheaterObserver = null;
            window.__studydeskTheaterActive = false;
          }
          try {
            console.debug(${JSON.stringify(THEATER_INACTIVE_MESSAGE)});
          } catch (err) {}
        });
        observer.observe(document.documentElement, { childList: true, subtree: true });
        window.__studydeskTheaterObserver = observer;
      }
    } catch (err) {}
    return { ok: true };
  })()`;
}

function theaterExitScript(): string {
  return `(() => {
    const STYLE_ID = ${JSON.stringify(THEATER_STYLE_ID)};
    const ATTR = ${JSON.stringify(THEATER_ATTR)};
    const style = document.getElementById(STYLE_ID);
    if (style && style.parentNode) style.parentNode.removeChild(style);
    const marked = document.querySelectorAll('[' + ATTR + ']');
    for (let i = 0; i < marked.length; i += 1) marked[i].removeAttribute(ATTR);
    try {
      if (typeof window !== 'undefined') {
        if (window.__studydeskTheaterObserver && window.__studydeskTheaterObserver.disconnect) {
          window.__studydeskTheaterObserver.disconnect();
        }
        window.__studydeskTheaterObserver = null;
        window.__studydeskTheaterActive = false;
      }
    } catch (err) {}
    return { ok: true };
  })()`;
}

/**
 * B04: if the SPA replaced the marked player node, drop the injected
 * `overflow: hidden` lock so the page can scroll again.
 */
export function theaterCleanupScript(): string {
  return `(() => {
    const ATTR = ${JSON.stringify(THEATER_ATTR)};
    const STYLE_ID = ${JSON.stringify(THEATER_STYLE_ID)};
    const markedList = document.querySelectorAll('[' + ATTR + '="1"]');
    let marked = null;
    for (let i = 0; i < markedList.length; i += 1) {
      const candidate = markedList[i];
      if (candidate && candidate.isConnected !== false) {
        marked = candidate;
        break;
      }
    }
    let alive = false;
    if (marked) {
      try {
        alive = !marked.getClientRects || marked.getClientRects().length > 0;
      } catch (err) {
        alive = true;
      }
    }
    if (alive) return { active: true };
    const style = document.getElementById(STYLE_ID);
    if (style && style.parentNode) style.parentNode.removeChild(style);
    const leftovers = document.querySelectorAll('[' + ATTR + ']');
    for (let i = 0; i < leftovers.length; i += 1) leftovers[i].removeAttribute(ATTR);
    return { active: false };
  })()`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

function stringField(record: Record<string, unknown> | null, key: string): string | null {
  const value = record?.[key];
  return typeof value === 'string' ? value : null;
}

function normalizeColor(value: unknown): AnnotationColor | null {
  return VALID_COLORS.includes(value as AnnotationColor) ? (value as AnnotationColor) : null;
}

function normalizeKind(value: unknown): WebAnnotationKind | null {
  return VALID_KINDS.includes(value as WebAnnotationKind) ? (value as WebAnnotationKind) : null;
}

function cleanTitle(raw: string): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  return cleaned.slice(0, MAX_COURSE_TITLE_LENGTH);
}

function hostOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function samePageUrl(a: string, b: string): boolean {
  try {
    const left = new URL(a);
    const right = new URL(b);
    left.hash = '';
    right.hash = '';
    return left.toString() === right.toString();
  } catch {
    return a === b;
  }
}

function domainMatchesHost(domain: string, host: string): boolean {
  const bare = domain.trim().toLowerCase().replace(/^\.+/, '');
  if (!bare || !host) return false;
  return host === bare || host.endsWith(`.${bare}`) || bare.endsWith(`.${host}`);
}

function normalizeSameSite(value: unknown): CookieSetDetailsLike['sameSite'] | null {
  const raw = String(value ?? '')
    .trim()
    .toLowerCase();
  if (raw === 'no_restriction' || raw === 'none') return 'no_restriction';
  if (raw === 'lax' || raw === 'strict' || raw === 'unspecified') return raw;
  return null;
}

export function normalizeCookieItem(raw: unknown): CookieSyncItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const name = typeof record.name === 'string' ? record.name.trim() : '';
  const value = typeof record.value === 'string' ? record.value : null;
  const domain = typeof record.domain === 'string' ? record.domain.trim().toLowerCase() : '';
  if (!name || /[\s;=]/.test(name) || value === null || !domain) return null;
  const pathValue =
    typeof record.path === 'string' && record.path.startsWith('/') ? record.path : '/';
  const item: CookieSyncItem = {
    name,
    value,
    domain,
    path: pathValue,
    secure: record.secure === true,
    httpOnly: record.httpOnly === true
  };
  if (typeof record.hostOnly === 'boolean') item.hostOnly = record.hostOnly;
  if (record.partitionKey && typeof record.partitionKey === 'object') {
    const rawKey = record.partitionKey as Record<string, unknown>;
    item.partitionKey = {
      topLevelSite: typeof rawKey.topLevelSite === 'string' ? rawKey.topLevelSite : undefined,
      hasCrossSiteAncestor:
        typeof rawKey.hasCrossSiteAncestor === 'boolean' ? rawKey.hasCrossSiteAncestor : undefined
    };
  } else if (record.partitionKey === null) {
    item.partitionKey = null;
  }
  if (
    typeof record.expirationDate === 'number' &&
    Number.isFinite(record.expirationDate) &&
    record.expirationDate > 0
  ) {
    item.expirationDate = record.expirationDate;
  }
  if (typeof record.sameSite === 'string') item.sameSite = record.sameSite;
  return item;
}

export type CookieImportValidation = { ok: true } | { ok: false; reason: string };

/**
 * E09: rejects cookies Chromium would refuse or silently widen.
 * - Partitioned cookies are unsupported by Electron's `cookies.set` → skip.
 * - `__Host-` must be Secure + host-only + path `/`.
 * - `__Secure-` must be Secure.
 * - `SameSite=None` requires Secure.
 */
export function validateCookieForImport(cookie: CookieSyncItem): CookieImportValidation {
  if (cookie.partitionKey && typeof cookie.partitionKey === 'object') {
    return { ok: false, reason: 'partitioned-cookie' };
  }
  const secure = cookie.secure === true;
  const domainRaw = cookie.domain.trim();
  const hostOnly =
    cookie.hostOnly === true || (cookie.hostOnly === undefined && !domainRaw.startsWith('.'));
  const pathValue = cookie.path && cookie.path.startsWith('/') ? cookie.path : '/';
  if (cookie.name.startsWith('__Secure-') && !secure) {
    return { ok: false, reason: '__Secure- cookie requires Secure' };
  }
  if (cookie.name.startsWith('__Host-')) {
    if (!secure || !hostOnly || pathValue !== '/') {
      return { ok: false, reason: '__Host- cookie requires Secure + host-only + path=/' };
    }
  }
  const sameSite = normalizeSameSite(cookie.sameSite);
  if (sameSite === 'no_restriction' && !secure) {
    return { ok: false, reason: 'SameSite=None cookie requires Secure' };
  }
  return { ok: true };
}

export function cookieSetDetails(cookie: CookieSyncItem, pageUrl: URL): CookieSetDetailsLike {
  const domainRaw = cookie.domain.trim().toLowerCase();
  const bareDomain = domainRaw.replace(/^\.+/, '');
  const hostOnly =
    cookie.hostOnly === true || (cookie.hostOnly === undefined && !domainRaw.startsWith('.'));
  const pathValue = cookie.path && cookie.path.startsWith('/') ? cookie.path : '/';
  const scheme = cookie.secure ? 'https' : pageUrl.protocol === 'http:' ? 'http' : 'https';
  const details: CookieSetDetailsLike = {
    url: `${scheme}://${bareDomain}${pathValue}`,
    name: cookie.name,
    value: cookie.value,
    path: pathValue,
    secure: Boolean(cookie.secure),
    httpOnly: Boolean(cookie.httpOnly)
  };
  if (!hostOnly) details.domain = domainRaw;
  if (typeof cookie.expirationDate === 'number' && cookie.expirationDate > 0) {
    details.expirationDate = cookie.expirationDate;
  }
  const sameSite = normalizeSameSite(cookie.sameSite);
  if (sameSite) details.sameSite = sameSite;
  return details;
}

/**
 * D02/D11: the server owns the 05:00 study-day boundary. Extension annotations
 * carry `createdAt`; derive the study day from it instead of trusting a
 * browser-local calendar date.
 */
export function resolveAnnotationDay(createdAt: unknown, fallbackDay: string): string {
  const parsed =
    createdAt instanceof Date
      ? createdAt
      : typeof createdAt === 'number' && Number.isFinite(createdAt)
        ? new Date(createdAt)
        : typeof createdAt === 'string' && createdAt.trim()
          ? new Date(createdAt)
          : null;
  if (!parsed || Number.isNaN(parsed.getTime())) return fallbackDay;
  return dayKey(parsed);
}

export const CAPTURE_TIMESTAMP_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const CAPTURE_TIMESTAMP_MAX_FUTURE_MS = 5 * 60 * 1000;

/**
 * D11: validates an extension-reported capture time (valid ISO, not older
 * than 30 days, not more than 5 minutes in the future) and derives its study
 * day with the 05:00 rollover. Invalid / legacy values return null so callers
 * fall back to the receive day.
 */
export function parseCapturedAtStudyDay(
  raw: unknown,
  nowMs: number = Date.now()
): { capturedAt: string; day: string } | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  if (nowMs - ms > CAPTURE_TIMESTAMP_MAX_AGE_MS) return null;
  if (ms - nowMs > CAPTURE_TIMESTAMP_MAX_FUTURE_MS) return null;
  const parsed = new Date(ms);
  return { capturedAt: parsed.toISOString(), day: dayKey(parsed) };
}

function readJsonBody(
  req: http.IncomingMessage,
  limit: number
): Promise<{ ok: true; body: unknown } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (result: { ok: true; body: unknown } | { ok: false; error: string }): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > limit) {
        finish({ ok: false, error: '请求体过大' });
        req.destroy();
        return;
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks, total).toString('utf8').trim();
      if (!text) {
        finish({ ok: true, body: {} });
        return;
      }
      try {
        finish({ ok: true, body: JSON.parse(text) as unknown });
      } catch {
        finish({ ok: false, error: 'invalid json' });
      }
    });
    req.on('error', (error) => {
      finish({ ok: false, error: error instanceof Error ? error.message : String(error) });
    });
  });
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`页面操作超时（${timeoutMs}ms）`)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    );
  });
}

class WebCapturePluginImpl implements WebCapturePlugin {
  readonly manifest = {
    id: 'web-capture' as const,
    name: 'Web 学习与内容操作',
    version: '0.4.0',
    description:
      '课程网页导航/Cookie 状态追踪、网页选区高亮批注与摘录、播控，以及 Chrome 扩展 Cookie/批注免钥匙串桥接',
    optional: false,
    capabilities: [
      'web-navigation',
      'web-content-ops',
      'page-highlights',
      'cookie-sync',
      'chrome-bridge'
    ]
  };

  private ctx: PluginKernelContext | null = null;
  private attachedWc: WebContentsLike | null = null;
  private attachedListeners: Array<[string, (...args: unknown[]) => void]> = [];
  private nav: BrowserNavState = { ...EMPTY_BROWSER_NAV };
  private targetPlaybackRate: number | null = null;
  private rateNavigationGuardUntil = 0;
  private zoomFactor = COURSE_ZOOM_DEFAULT;
  private theaterActive = false;
  private lastSeenAt: string | null = null;
  private readonly syncedDomains = new Set<string>();
  private cookieRefreshSeq = 0;
  private markCssInjectedFor: { wc: WebContentsLike; url: string } | null = null;
  private routeRegistered = false;

  constructor(private readonly host: WebCaptureHost) {}

  init(ctx: PluginKernelContext): void {
    this.ctx = ctx;
    ctx.log('plugin-init', { id: 'web-capture' });
    if (!this.routeRegistered) {
      this.routeRegistered = true;
      ctx.routes.registerRoute('web-capture', (req, res, url) => this.handleRoute(req, res, url));
    }
  }

  start(): void {
    this.attach();
  }

  dispose(): void {
    this.detach();
    this.ctx = null;
  }

  detach(): void {
    const wc = this.attachedWc;
    this.attachedWc = null;
    for (const [event, listener] of this.attachedListeners.splice(0)) {
      try { wc?.removeListener?.(event, listener); } catch { /* Already destroyed. */ }
    }
    this.markCssInjectedFor = null;
  }

  attach(): void {
    const wc = this.currentWebContents();
    if (!wc || wc === this.attachedWc) return;
    this.detach();
    this.attachedWc = wc;
    const on = (event: string, listener: (...args: unknown[]) => void): void => {
      wc.on(event, listener);
      this.attachedListeners.push([event, listener]);
    };
    try {
      on('did-start-loading', () => {
        this.rateNavigationGuardUntil = Date.now() + 2000;
        this.nav = { ...this.nav, loading: true };
        this.emitInputState({ editable: false, composing: false, known: false });
        this.notify();
      });
      on('did-stop-loading', () => {
        this.refreshNavState({ loading: false });
      });
      on('did-finish-load', () => {
        this.refreshNavState({ loading: false });
        void this.afterPageLoad();
      });
      on('did-fail-load', (...args: unknown[]) => {
        if (args[4] === false) return;
        this.refreshNavState({ loading: false });
      });
      on('did-navigate', () => {
        this.theaterActive = false;
        this.emitInputState({ editable: false, composing: false, known: false });
        this.refreshNavState();
      });
      on('did-navigate-in-page', () => {
        this.rateNavigationGuardUntil = Date.now() + 2000;
        this.refreshNavState();
        void this.syncTheaterState();
        void this.installPlaybackRateWatcher(true);
      });
      on('page-title-updated', () => {
        this.refreshNavState();
      });
      on('console-message', (...args: unknown[]) => {
        this.handleConsoleMessage(args);
      });
    } catch {
      // A WebContents that refuses listeners is already gone; state stays empty.
    }
    this.refreshNavState();
  }

  getBrowserNavState(): BrowserNavState {
    return {
      ...this.nav,
      zoomFactor: this.zoomFactor,
      theaterActive: this.theaterActive,
      outputMuted: this.host.getOutputMuted ? this.host.getOutputMuted() : this.nav.outputMuted
    };
  }

  setZoomFactor(factor: number): number {
    const wc = this.currentWebContents();
    const next = this.applyZoomFactor(wc, factor);
    this.notify();
    return next;
  }

  getChromeBridge(): ChromeBridgeStatus {
    const extensionDir = this.host.getExtensionDir();
    let extensionAvailable = false;
    try {
      extensionAvailable = Boolean(extensionDir) && fs.existsSync(extensionDir);
    } catch {
      extensionAvailable = false;
    }
    const nowMs = this.now();
    let connected = false;
    if (this.lastSeenAt) {
      const seenMs = Date.parse(this.lastSeenAt);
      connected = Number.isFinite(seenMs) && nowMs - seenMs < CHROME_BRIDGE_TTL_MS;
    }
    return {
      connected,
      lastSeenAt: this.lastSeenAt,
      syncedDomains: [...this.syncedDomains],
      extensionDir,
      extensionAvailable
    };
  }

  async importCookies(raw: unknown): Promise<CookieSyncResult> {
    const invalid = (error: string): CookieSyncResult => ({
      ok: false,
      imported: 0,
      skipped: 0,
      domain: '',
      error
    });
    if (!raw || typeof raw !== 'object') return invalid('无效的 Cookie 同步数据');
    const payload = raw as Partial<CookieSyncPayload> & Record<string, unknown>;
    if (payload.source !== undefined && payload.source !== 'chrome-extension') {
      return invalid('source 必须是 chrome-extension');
    }
    const urlText = typeof payload.url === 'string' ? payload.url.trim() : '';
    let pageUrl: URL;
    try {
      pageUrl = new URL(urlText);
    } catch {
      return invalid('url 必须是有效的 http(s) 地址');
    }
    if (pageUrl.protocol !== 'http:' && pageUrl.protocol !== 'https:') {
      return invalid('url 必须是有效的 http(s) 地址');
    }
    const host = pageUrl.hostname.toLowerCase();
    if (host === '') return invalid('url 缺少主机名');
    if (typeof payload.origin === 'string' && payload.origin) {
      let originUrl: URL | null = null;
      try {
        originUrl = new URL(payload.origin);
      } catch {
        originUrl = null;
      }
      if (!originUrl || originUrl.hostname.toLowerCase() !== host) {
        return invalid('origin 与 url 不匹配');
      }
    }
    if (!Array.isArray(payload.cookies)) return invalid('cookies 必须是数组');
    const session = this.host.getSession();
    if (!session) return invalid('课程会话尚未就绪');

    let imported = 0;
    let skipped = 0;
    let partitionedSkipped = 0;
    for (const item of payload.cookies as unknown[]) {
      const cookie = normalizeCookieItem(item);
      if (!cookie) {
        skipped += 1;
        continue;
      }
      const validation = validateCookieForImport(cookie);
      if (!validation.ok) {
        skipped += 1;
        if (validation.reason === 'partitioned-cookie') partitionedSkipped += 1;
        continue;
      }
      if (!domainMatchesHost(cookie.domain, host)) {
        skipped += 1;
        continue;
      }
      try {
        await session.cookies.set(cookieSetDetails(cookie, pageUrl));
        imported += 1;
      } catch {
        skipped += 1;
      }
    }

    if (imported > 0) {
      this.syncedDomains.add(host);
      this.markSeen(host);
      this.nav = { ...this.nav, cookieSource: this.cookieSourceFor(host) };
      await this.refreshCookies(this.nav.url || urlText, true);
    }
    // Never log cookie names or values — only aggregate counts.
    this.log('chrome-cookie-sync', { domain: host, imported, skipped, partitionedSkipped });
    return { ok: true, imported, skipped, domain: host };
  }

  addAnnotationFromExtension(raw: unknown): { annotation: WebAnnotation } | { error: string } {
    if (!this.ctx) return { error: 'web-capture 插件尚未初始化' };
    if (!raw || typeof raw !== 'object') return { error: '无效的网页标注数据' };
    const outer = raw as Record<string, unknown>;
    const record =
      outer.annotation && typeof outer.annotation === 'object'
        ? (outer.annotation as Record<string, unknown>)
        : outer;
    const url = typeof record.url === 'string' ? record.url.trim() : '';
    if (!/^https?:\/\//i.test(url)) return { error: 'url 必须是有效的 http(s) 地址' };
    const quote = typeof record.quote === 'string' ? record.quote.replace(/\s+/g, ' ').trim() : '';
    const comment = typeof record.comment === 'string' ? record.comment.trim() : '';
    if (!quote && !comment) return { error: '高亮或批注至少需要 quote 或 comment' };
    const kind = normalizeKind(record.kind) ?? (comment ? 'note' : 'highlight');
    const color = normalizeColor(record.color) ?? 'amber';
    const anchorSeconds =
      typeof record.anchorSeconds === 'number' &&
      Number.isFinite(record.anchorSeconds) &&
      record.anchorSeconds >= 0
        ? Math.round(record.anchorSeconds * 100) / 100
        : null;
    const host = hostOf(url);
    const course =
      typeof record.course === 'string' && record.course.trim()
        ? record.course.trim().slice(0, MAX_COURSE_TITLE_LENGTH)
        : host || '网页课程';
    const selector = typeof record.selector === 'string' ? record.selector.slice(0, 500) : '';
    const id =
      typeof record.id === 'string' && record.id.trim()
        ? record.id.trim().slice(0, 120)
        : undefined;
    const createdAt =
      typeof record.createdAt === 'string' && record.createdAt.trim()
        ? record.createdAt
        : undefined;
    const day = resolveAnnotationDay(createdAt, this.ctx.getDay());
    try {
      const annotation = this.ctx.annotations.addAnnotation({
        id,
        createdAt,
        day,
        url,
        course,
        kind,
        quote: quote.slice(0, 4000),
        comment: comment.slice(0, 4000),
        selector,
        color,
        anchorSeconds
      });
      this.markSeen(host);
      try {
        this.ctx.events.emit('annotations:changed', { url: annotation.url });
      } catch {
        // ignore
      }
      this.log('chrome-annotation', { url: annotation.url, kind: annotation.kind });
      return { annotation };
    } catch (error) {
      return {
        error: `保存网页标注失败：${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  async runWebOp(command: WebOpCommand): Promise<WebOpResult> {
    if (!command || typeof command !== 'object' || typeof command.op !== 'string') {
      return { ok: false, error: '无效的网页操作' };
    }
    const wc = this.currentWebContents();
    if (!wc) return { ok: false, error: '课程页尚未就绪' };
    try {
      switch (command.op) {
        case 'back': {
          if (!this.canGoBack(wc)) return { ok: false, error: '没有可后退的页面' };
          this.goBack(wc);
          return { ok: true };
        }
        case 'forward': {
          if (!this.canGoForward(wc)) return { ok: false, error: '没有可前进的页面' };
          this.goForward(wc);
          return { ok: true };
        }
        case 'reload': {
          wc.reload();
          return { ok: true };
        }
        case 'toggle-play': {
          const result = asRecord(await this.execScript(wc, togglePlayScript(), true));
          if (!result || result.ok !== true) {
            return { ok: false, error: stringField(result, 'error') ?? '没有找到视频播放器' };
          }
          return { ok: true, message: result.paused === true ? '已暂停' : '继续播放' };
        }
        case 'ensure-playing': {
          const expectedMediaKey = normalizeExpectedMediaKey(command.expectedMediaKey);
          const result = asRecord(
            await this.execScript(wc, ensurePlayingScript(expectedMediaKey), true)
          );
          if (!result || result.ok !== true) {
            const code = stringField(result, 'code');
            return {
              ok: false,
              ...(code ? { code } : {}),
              error: stringField(result, 'error') ?? '没有找到视频播放器'
            };
          }
          return { ok: true, message: result.paused === true ? '视频仍处于暂停状态' : '正在播放' };
        }
        case 'ensure-paused': {
          const expectedMediaKey = normalizeExpectedMediaKey(command.expectedMediaKey);
          const result = asRecord(
            await this.execScript(wc, ensurePausedScript(expectedMediaKey), true)
          );
          if (!result || result.ok !== true) {
            const code = stringField(result, 'code');
            return {
              ok: false,
              ...(code ? { code } : {}),
              error: stringField(result, 'error') ?? '没有找到视频播放器'
            };
          }
          return { ok: true, message: '已暂停' };
        }
        case 'set-rate': {
          const requested = Number(command.rate);
          if (!Number.isFinite(requested) || requested <= 0) {
            return { ok: false, error: '倍速无效' };
          }
          const rate = Math.round(Math.min(4, Math.max(0.25, requested)) * 100) / 100;
          const expectedMediaKey = normalizeExpectedMediaKey(command.expectedMediaKey);
          const result = asRecord(
            await this.execScript(wc, setRateScript(rate, expectedMediaKey), true)
          );
          if (!result || result.ok !== true) {
            const code = stringField(result, 'code');
            return {
              ok: false,
              ...(code ? { code } : {}),
              error: stringField(result, 'error') ?? '没有找到视频播放器'
            };
          }
          this.targetPlaybackRate = rate;
          const actual = Number(result.rate);
          if (Number.isFinite(actual) && actual > 0)
            this.nav = { ...this.nav, playbackRate: actual };
          this.notify();
          return { ok: true, message: `${this.nav.playbackRate}x` };
        }
        case 'step-rate': {
          const delta = Number(command.delta);
          if (!Number.isFinite(delta) || delta === 0) {
            return { ok: false, error: '倍速步进无效' };
          }
          const current = Number(this.nav.playbackRate);
          const next = stepShortcutRate(current, delta);
          const result = asRecord(await this.execScript(wc, setRateScript(next), true));
          if (!result || result.ok !== true) {
            return { ok: false, error: stringField(result, 'error') ?? '没有找到视频播放器' };
          }
          this.targetPlaybackRate = next;
          const actual = Number(result.rate);
          if (Number.isFinite(actual) && actual > 0)
            this.nav = { ...this.nav, playbackRate: actual };
          this.notify();
          return { ok: true, message: `播放倍速 ${this.nav.playbackRate}x` };
        }
        case 'set-output-muted':
        case 'toggle-output-mute': {
          const currentMuted = this.host.getOutputMuted
            ? this.host.getOutputMuted()
            : this.nav.outputMuted;
          const requested =
            command.op === 'set-output-muted'
              ? Boolean((command as Extract<WebOpCommand, { op: 'set-output-muted' }>).muted)
              : !currentMuted;
          return this.applyOutputMute(requested);
        }
        case 'seek-delta': {
          const delta = Number(command.deltaSeconds);
          if (!Number.isFinite(delta) || delta === 0) {
            return { ok: false, error: '跳转秒数无效' };
          }
          const result = asRecord(await this.execScript(wc, seekDeltaScript(delta), true));
          if (!result || result.ok !== true) {
            return { ok: false, error: stringField(result, 'error') ?? '没有找到视频播放器' };
          }
          return {
            ok: true,
            message: delta > 0 ? `快进 ${Math.abs(delta)}s` : `后退 ${Math.abs(delta)}s`
          };
        }
        case 'seek-absolute': {
          const seconds = Number(command.seconds);
          if (!Number.isFinite(seconds) || seconds < 0) {
            return { ok: false, code: 'INVALID_ARGUMENT', error: '目标秒数必须是非负有限数字' };
          }
          const rawTolerance = command.toleranceSeconds;
          if (
            rawTolerance !== undefined &&
            (typeof rawTolerance !== 'number' ||
              !Number.isFinite(rawTolerance) ||
              rawTolerance <= 0 ||
              rawTolerance > 5)
          ) {
            return { ok: false, code: 'INVALID_ARGUMENT', error: '容差必须在 0–5 秒之间' };
          }
          const expectedMediaKey = normalizeExpectedMediaKey(command.expectedMediaKey);
          const result = asRecord(
            await this.execScript(
              wc,
              seekAbsoluteScript({
                seconds,
                expectedMediaKey,
                pauseFirst: command.pauseFirst,
                toleranceSeconds: rawTolerance
              }),
              true
            )
          );
          const actualTime =
            typeof result?.actualTime === 'number' && Number.isFinite(result.actualTime)
              ? result.actualTime
              : undefined;
          const duration =
            result?.duration === null
              ? null
              : typeof result?.duration === 'number' && Number.isFinite(result.duration)
                ? result.duration
                : undefined;
          const paused = typeof result?.paused === 'boolean' ? result.paused : undefined;
          const mediaKey =
            result?.mediaKey === null
              ? null
              : typeof result?.mediaKey === 'string'
                ? result.mediaKey
                : undefined;
          if (!result || result.ok !== true) {
            const code = stringField(result, 'code');
            return {
              ok: false,
              ...(code ? { code } : {}),
              error: stringField(result, 'error') ?? '精确定位失败',
              ...(actualTime !== undefined ? { actualTime } : {}),
              ...(duration !== undefined ? { duration } : {}),
              ...(paused !== undefined ? { paused } : {}),
              ...(mediaKey !== undefined ? { mediaKey } : {})
            };
          }
          return {
            ok: true,
            message:
              actualTime !== undefined
                ? `已定位至 ${actualTime.toFixed(2)}s`
                : `已定位至 ${seconds.toFixed(2)}s`,
            ...(actualTime !== undefined ? { actualTime } : {}),
            ...(duration !== undefined ? { duration } : {}),
            ...(paused !== undefined ? { paused } : {}),
            ...(mediaKey !== undefined ? { mediaKey } : {})
          };
        }
        case 'highlight-selection':
        case 'annotate-selection':
          return await this.createSelectionAnnotation(wc, command);
        case 'extract-selection': {
          const result = asRecord(await this.execScript(wc, extractSelectionScript(), true));
          const text = stringField(result, 'text')?.trim() ?? '';
          if (!text) {
            return { ok: false, error: stringField(result, 'error') ?? '没有选中网页文字' };
          }
          return { ok: true, text };
        }
        case 'clear-highlights':
          return await this.clearHighlights(wc);
        case 'set-zoom': {
          const requested = Number(command.factor);
          if (!Number.isFinite(requested) || requested <= 0) {
            return { ok: false, error: '缩放比例无效' };
          }
          const factor = this.applyZoomFactor(wc, requested);
          this.notify();
          return { ok: true, message: zoomResultMessage(factor) };
        }
        case 'zoom-step': {
          const delta = Number(command.delta);
          if (!Number.isFinite(delta) || delta === 0) {
            return { ok: false, error: '缩放步进无效' };
          }
          const factor = this.applyZoomFactor(wc, this.readZoomFactor(wc) + delta);
          this.notify();
          return { ok: true, message: zoomResultMessage(factor) };
        }
        case 'zoom-reset': {
          const factor = this.applyZoomFactor(wc, COURSE_ZOOM_DEFAULT);
          this.notify();
          return { ok: true, message: zoomResultMessage(factor) };
        }
        case 'toggle-theater':
          return await this.toggleTheater(wc);
        default:
          return {
            ok: false,
            error: `不支持的网页操作：${String((command as { op: string }).op)}`
          };
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private async createSelectionAnnotation(
    wc: WebContentsLike,
    command: Extract<WebOpCommand, { op: 'highlight-selection' | 'annotate-selection' }>
  ): Promise<WebOpResult> {
    const ctx = this.ctx;
    if (!ctx) return { ok: false, error: 'web-capture 插件尚未初始化' };
    const url = this.safeUrl(wc);
    if (!/^https?:\/\//i.test(url)) {
      return { ok: false, error: '当前页面不是可标注的课程网页' };
    }
    const color = normalizeColor(command.color) ?? 'amber';
    const comment = command.op === 'annotate-selection' ? String(command.comment ?? '').trim() : '';
    if (command.op === 'annotate-selection' && !comment) {
      return { ok: false, error: '批注内容不能为空' };
    }
    const id = `mark_${crypto.randomBytes(6).toString('hex')}`;
    await this.ensureMarkCss(wc);
    const result = asRecord(await this.execScript(wc, wrapSelectionScript(id, color), true));
    if (!result || result.ok !== true) {
      return { ok: false, error: stringField(result, 'error') ?? '没有选中网页文字' };
    }
    const quote = (stringField(result, 'text') ?? '').replace(/\s+/g, ' ').trim().slice(0, 4000);
    if (!quote) return { ok: false, error: '没有选中网页文字' };
    const anchorSeconds =
      typeof result.anchorSeconds === 'number' && Number.isFinite(result.anchorSeconds)
        ? Math.round(result.anchorSeconds * 100) / 100
        : null;
    const selector = stringField(result, 'selector') ?? '';
    try {
      const annotation = ctx.annotations.addAnnotation({
        id,
        day: ctx.getDay(),
        url,
        course: this.courseLabel(wc, url),
        kind: command.op === 'annotate-selection' ? 'note' : 'highlight',
        quote,
        comment,
        selector,
        color,
        anchorSeconds
      });
      try {
        ctx.events.emit('annotations:changed', { url });
      } catch {
        // ignore
      }
      return {
        ok: true,
        message: comment ? '已添加网页批注' : '已高亮选中文字',
        annotation
      };
    } catch (error) {
      return {
        ok: false,
        error: `保存网页标注失败：${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  private async clearHighlights(wc: WebContentsLike): Promise<WebOpResult> {
    const ctx = this.ctx;
    const url = this.safeUrl(wc);
    const result = asRecord(await this.execScript(wc, CLEAR_MARKS_SCRIPT, false));
    const removedMarks = typeof result?.cleared === 'number' ? result.cleared : 0;
    let clearedRecords = 0;
    if (ctx && /^https?:\/\//i.test(url)) {
      try {
        clearedRecords = ctx.annotations.clearByUrl(url);
      } catch {
        clearedRecords = 0;
      }
      if (clearedRecords > 0) {
        try {
          ctx.events.emit('annotations:changed', { url });
        } catch {
          // ignore
        }
      }
    }
    return { ok: true, message: `已清除 ${Math.max(removedMarks, clearedRecords)} 条高亮` };
  }

  private readZoomFactor(wc: WebContentsLike | null): number {
    if (wc?.getZoomFactor) {
      try {
        const current = Number(wc.getZoomFactor());
        if (Number.isFinite(current) && current > 0) return clampCourseZoom(current);
      } catch {
        // Fall back to the last zoom we applied.
      }
    }
    return this.zoomFactor;
  }

  private applyZoomFactor(wc: WebContentsLike | null, value: number): number {
    const factor = clampCourseZoom(value);
    if (wc?.setZoomFactor) {
      try {
        wc.setZoomFactor(factor);
      } catch {
        // A destroyed page must not break zoom state.
      }
    }
    this.zoomFactor = factor;
    this.nav = { ...this.nav, zoomFactor: factor };
    return factor;
  }

  private async toggleTheater(wc: WebContentsLike): Promise<WebOpResult> {
    if (this.theaterActive) {
      const exitResult = asRecord(await this.execScript(wc, theaterExitScript(), false));
      if (exitResult && exitResult.ok === false) {
        return { ok: false, error: stringField(exitResult, 'error') ?? '退出影院模式失败' };
      }
      this.theaterActive = false;
      this.nav = { ...this.nav, theaterActive: false };
      this.notify();
      return { ok: true, message: '已退出影院模式' };
    }
    const enterResult = asRecord(await this.execScript(wc, theaterEnterScript(), true));
    if (!enterResult || enterResult.ok !== true) {
      return {
        ok: false,
        error: stringField(enterResult, 'error') ?? '当前页面未检测到视频播放器'
      };
    }
    this.theaterActive = true;
    this.nav = { ...this.nav, theaterActive: true };
    this.notify();
    return { ok: true, message: '已开启影院模式，视频已铺满视口' };
  }

  private applyOutputMute(requested: boolean): WebOpResult {
    const apply = this.host.onSetOutputMuted;
    if (!apply) return { ok: false, error: '当前宿主不支持扬声器静音' };
    let muted: boolean;
    try {
      muted = Boolean(apply(requested));
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
    this.nav = { ...this.nav, outputMuted: muted };
    this.notify();
    return { ok: true, message: muted ? '课程声音已静音' : '课程声音已恢复' };
  }

  private toggleOutputMuteViaShortcut(): void {
    const currentMuted = this.host.getOutputMuted
      ? this.host.getOutputMuted()
      : this.nav.outputMuted;
    this.applyOutputMute(!currentMuted);
  }

  private async toggleTheaterViaShortcut(): Promise<void> {
    const wc = this.currentWebContents();
    if (!wc) return;
    try {
      await this.toggleTheater(wc);
    } catch {
      // Shortcut toggles are best-effort; the toolbar can always retry.
    }
  }

  private async afterPageLoad(): Promise<void> {
    await this.installPlaybackRateWatcher();
    await this.installInputWatcher();
    await this.installVideoShortcuts();
    await this.syncTheaterState();
    await this.restoreHighlights();
    await this.probePlaybackRate();
  }

  private emitInputState(state: CourseInputState): void {
    try {
      this.host.onInputStateChanged?.(state);
    } catch {
      // Host bookkeeping is best-effort; key gating fails safe to the page.
    }
  }

  private handleConsoleMessage(args: readonly unknown[]): void {
    const message = extractConsoleMessage(args);
    if (!message) return;
    if (message.startsWith('__STUDYDESK_RATE__')) {
      try {
        const data = JSON.parse(message.slice('__STUDYDESK_RATE__'.length));
        const rate = Number(data.rate);
        if (Number.isFinite(rate) && rate > 0) {
          // During navigation/lesson loading, a site-triggered rate reset can still arrive
          // tagged manual; never let it overwrite the cross-lesson desired target rate.
          // Once loading has settled (or the short guard window passes), genuine user
          // changes in the native player — including back to 1x — persist normally.
          const inNavigationLoadingGuard =
            this.nav.loading && Date.now() < this.rateNavigationGuardUntil;
          if (data.manual === true && !inNavigationLoadingGuard) this.targetPlaybackRate = rate;
          if (rate !== this.nav.playbackRate) {
            this.nav = { ...this.nav, playbackRate: rate };
            this.notify();
          }
        }
      } catch {
        /* Ignore malformed page messages. */
      }
      return;
    }
    const inputState = parseInputStateMessage(message);
    if (inputState) {
      this.emitInputState(inputState);
      return;
    }
    const shortcut = parseShortcutMessage(message);
    if (shortcut) {
      this.handleShortcutMessage(shortcut);
      return;
    }
    if (message === THEATER_INACTIVE_MESSAGE && this.theaterActive) {
      this.theaterActive = false;
      this.nav = { ...this.nav, theaterActive: false };
      this.notify();
    }
  }

  private handleShortcutMessage(message: ShortcutPageMessage): void {
    if (message.type === 'rate') {
      this.targetPlaybackRate = message.rate;
      if (message.rate !== this.nav.playbackRate) {
        this.nav = { ...this.nav, playbackRate: message.rate };
        this.notify();
      }
      return;
    }
    if (message.command === 'toggle-mute') {
      this.toggleOutputMuteViaShortcut();
      return;
    }
    if (message.command === 'toggle-theater') {
      void this.toggleTheaterViaShortcut();
    }
  }

  private async installPlaybackRateWatcher(navigate = false): Promise<void> {
    try {
      const wc = this.currentWebContents();
      if (!wc || !/^(https?:|file:)/i.test(this.safeUrl(wc))) return;
      await withTimeout(
        wc.executeJavaScript(
          buildPlaybackRateWatcher(VIDEO_PICKER_FN, this.targetPlaybackRate, navigate),
          false
        ),
        3000
      );
    } catch {
      /* Navigation may replace the document while the script is installing. */
    }
  }

  private async installInputWatcher(): Promise<void> {
    try {
      const wc = this.currentWebContents();
      if (!wc) return;
      if (!/^https?:\/\//i.test(this.safeUrl(wc))) return;
      await withTimeout(wc.executeJavaScript(buildInputWatcherScript(), false), 3000);
    } catch {
      // Best-effort: while the page has not reported, main passes keys through.
    }
  }

  private async installVideoShortcuts(): Promise<void> {
    try {
      const wc = this.currentWebContents();
      if (!wc) return;
      const url = this.safeUrl(wc);
      if (!/^(https?:|file:)/i.test(url)) return;
      await withTimeout(
        wc.executeJavaScript(
          buildVideoShortcutsScript({ videoPickerSource: VIDEO_PICKER_FN }),
          false
        ),
        3000
      );
    } catch {
      // Best-effort: a failed shortcut injection must never break page loading.
    }
  }

  async releaseVideoShortcutHold(reason = 'keyup', pressedAtUpperBound?: number): Promise<void> {
    const wc = this.currentWebContents();
    if (!wc) return;
    try {
      await withTimeout(
        wc.executeJavaScript(buildShortcutReleaseScript(reason, pressedAtUpperBound), false),
        1500
      );
    } catch {
      // The page's own keyup/blur/visibilitychange handlers remain primary guards.
    }
  }

  private async syncTheaterState(): Promise<void> {
    if (!this.theaterActive) return;
    const wc = this.currentWebContents();
    if (!wc) return;
    try {
      const result = asRecord(await this.execScript(wc, theaterCleanupScript(), false));
      if (result && result.active === false) {
        this.theaterActive = false;
        this.nav = { ...this.nav, theaterActive: false };
        this.notify();
      }
    } catch {
      // A navigation in flight may reject the script; did-finish-load retries.
    }
  }

  private async restoreHighlights(): Promise<void> {
    const ctx = this.ctx;
    if (!ctx) return;
    try {
      const wc = this.currentWebContents();
      if (!wc) return;
      const url = this.safeUrl(wc);
      if (!/^https?:\/\//i.test(url)) return;
      let annotations: WebAnnotation[] = [];
      try {
        annotations = ctx.annotations.listAnnotations({ url });
      } catch {
        annotations = [];
      }
      if (annotations.length === 0) {
        try {
          annotations = ctx.annotations
            .listAnnotations()
            .filter((item) => samePageUrl(item.url, url));
        } catch {
          annotations = [];
        }
      }
      const marks = annotations
        .filter(
          (item) =>
            (item.kind === 'highlight' || item.kind === 'note') && item.quote.trim().length > 0
        )
        .slice(0, 200)
        .map((item) => ({
          id: item.id,
          quote: item.quote,
          color: item.color,
          comment: item.comment
        }));
      if (marks.length === 0) return;
      await this.ensureMarkCss(wc);
      await withTimeout(wc.executeJavaScript(restoreMarksScript(marks), false), 4000);
    } catch {
      // Best-effort restore: a failed highlight must never surface an error.
    }
  }

  private async probePlaybackRate(): Promise<void> {
    try {
      const wc = this.currentWebContents();
      if (!wc) return;
      if (!/^https?:\/\//i.test(this.safeUrl(wc))) return;
      const value = await withTimeout(wc.executeJavaScript(playbackRateProbeScript(), false), 2500);
      const rate =
        typeof value === 'number' && Number.isFinite(value) && value > 0
          ? Math.round(value * 100) / 100
          : null;
      if (rate !== null && rate !== this.nav.playbackRate) {
        this.nav = { ...this.nav, playbackRate: rate };
        this.notify();
      }
    } catch {
      // ignore
    }
  }

  private async ensureMarkCss(wc: WebContentsLike): Promise<void> {
    const url = this.safeUrl(wc);
    if (this.markCssInjectedFor?.wc === wc && this.markCssInjectedFor.url === url) return;
    try {
      await withTimeout(wc.insertCSS(MARK_CSS), 3000);
      this.markCssInjectedFor = { wc, url };
    } catch {
      // Highlighting still works via the mark element; CSS is best-effort.
    }
  }

  private async execScript(
    wc: WebContentsLike,
    script: string,
    userGesture: boolean
  ): Promise<unknown> {
    return await withTimeout(wc.executeJavaScript(script, userGesture), PAGE_SCRIPT_TIMEOUT_MS);
  }

  private refreshNavState(overrides: Partial<BrowserNavState> = {}): void {
    const wc = this.currentWebContents();
    let url = '';
    let title = '';
    let canGoBack = false;
    let canGoForward = false;
    if (wc) {
      url = this.safeUrl(wc);
      if (!/^https?:\/\//i.test(url)) {
        url = '';
      } else {
        try {
          title = cleanTitle(wc.getTitle() || '');
        } catch {
          title = '';
        }
      }
      try {
        if (wc.navigationHistory) {
          canGoBack = Boolean(wc.navigationHistory.canGoBack());
          canGoForward = Boolean(wc.navigationHistory.canGoForward());
        } else {
          canGoBack = Boolean(wc.canGoBack?.());
          canGoForward = Boolean(wc.canGoForward?.());
        }
      } catch {
        canGoBack = false;
        canGoForward = false;
      }
      this.zoomFactor = this.readZoomFactor(wc);
    }
    const next: BrowserNavState = {
      ...this.nav,
      url,
      title,
      canGoBack,
      canGoForward,
      zoomFactor: this.zoomFactor,
      theaterActive: this.theaterActive,
      ...overrides
    };
    const changed =
      next.url !== this.nav.url ||
      next.title !== this.nav.title ||
      next.loading !== this.nav.loading ||
      next.canGoBack !== this.nav.canGoBack ||
      next.canGoForward !== this.nav.canGoForward ||
      next.playbackRate !== this.nav.playbackRate ||
      next.cookieCount !== this.nav.cookieCount ||
      next.cookieSource !== this.nav.cookieSource ||
      next.zoomFactor !== this.nav.zoomFactor ||
      next.theaterActive !== this.nav.theaterActive ||
      next.outputMuted !== this.nav.outputMuted;
    this.nav = next;
    void this.refreshCookies(url);
    if (changed) this.notify();
  }

  private async refreshCookies(url: string, forceSourceUpdate = false): Promise<void> {
    const seq = ++this.cookieRefreshSeq;
    const session = this.host.getSession();
    if (!session || !/^https?:\/\//i.test(url)) {
      if (this.nav.cookieCount !== 0 || this.nav.cookieSource !== 'persist') {
        this.nav = { ...this.nav, cookieCount: 0, cookieSource: 'persist' };
        this.notify();
      }
      return;
    }
    try {
      const cookies = await session.cookies.get({ url });
      if (seq !== this.cookieRefreshSeq) return;
      const count = Array.isArray(cookies) ? cookies.length : 0;
      const host = hostOf(url);
      const source: BrowserNavState['cookieSource'] = this.isSyncedHost(host)
        ? 'chrome-synced'
        : 'persist';
      if (forceSourceUpdate || count !== this.nav.cookieCount || source !== this.nav.cookieSource) {
        this.nav = { ...this.nav, cookieCount: count, cookieSource: source };
        this.notify();
      }
    } catch {
      // Cookie count is best-effort diagnostics; never log cookie data.
    }
  }

  private cookieSourceFor(host: string): BrowserNavState['cookieSource'] {
    return this.isSyncedHost(host) ? 'chrome-synced' : 'persist';
  }

  private isSyncedHost(host: string): boolean {
    if (!host) return false;
    for (const domain of this.syncedDomains) {
      if (domainMatchesHost(domain, host)) return true;
    }
    return false;
  }

  private async handleRoute(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL
  ): Promise<boolean> {
    if (url.pathname === '/api/browser/cookies') {
      if (req.method !== 'POST') {
        this.respondJson(res, 405, { ok: false, error: 'method not allowed' });
        return true;
      }
      const parsed = await readJsonBody(req, 2 * 1024 * 1024);
      if (!parsed.ok) {
        this.respondJson(res, 400, {
          ok: false,
          imported: 0,
          skipped: 0,
          domain: '',
          error: parsed.error
        });
        return true;
      }
      try {
        const result = await this.importCookies(parsed.body);
        this.respondJson(res, result.ok ? 200 : 400, result);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = safeRouteErrorCode(error);
        this.log('chrome-cookie-sync-error', {
          pathname: redactRouteSensitiveText(url.pathname),
          message: redactRouteSensitiveText(message),
          code
        });
        this.respondJson(res, 500, {
          ok: false,
          imported: 0,
          skipped: 0,
          domain: '',
          error: 'internal server error',
          code
        });
      }
      return true;
    }
    if (url.pathname === '/api/browser/annotation') {
      if (req.method !== 'POST') {
        this.respondJson(res, 405, { ok: false, error: 'method not allowed' });
        return true;
      }
      const parsed = await readJsonBody(req, 2 * 1024 * 1024);
      if (!parsed.ok) {
        this.respondJson(res, 400, { ok: false, error: parsed.error });
        return true;
      }
      try {
        const outcome = this.addAnnotationFromExtension(parsed.body);
        if ('error' in outcome) {
          this.respondJson(res, 400, { ok: false, error: outcome.error });
        } else {
          this.respondJson(res, 200, { ok: true, annotation: outcome.annotation });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = safeRouteErrorCode(error);
        this.log('chrome-annotation-error', {
          pathname: redactRouteSensitiveText(url.pathname),
          message: redactRouteSensitiveText(message),
          code
        });
        this.respondJson(res, 500, {
          ok: false,
          error: 'internal server error',
          code
        });
      }
      return true;
    }
    return false;
  }

  private respondJson(res: http.ServerResponse, status: number, body: object): void {
    const text = JSON.stringify(sanitizeRouteResponse(status, body));
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(text),
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*'
    });
    res.end(text);
  }

  private currentWebContents(): WebContentsLike | null {
    const wc = this.host.getWebContents();
    if (!wc) return null;
    try {
      return wc.isDestroyed() ? null : wc;
    } catch {
      return null;
    }
  }

  private safeUrl(wc: WebContentsLike): string {
    try {
      return wc.getURL() || '';
    } catch {
      return '';
    }
  }

  private canGoBack(wc: WebContentsLike): boolean {
    try {
      if (wc.navigationHistory) return Boolean(wc.navigationHistory.canGoBack());
      return Boolean(wc.canGoBack?.());
    } catch {
      return false;
    }
  }

  private canGoForward(wc: WebContentsLike): boolean {
    try {
      if (wc.navigationHistory) return Boolean(wc.navigationHistory.canGoForward());
      return Boolean(wc.canGoForward?.());
    } catch {
      return false;
    }
  }

  private goBack(wc: WebContentsLike): void {
    try {
      if (wc.navigationHistory) wc.navigationHistory.goBack();
      else wc.goBack?.();
    } catch {
      // ignore
    }
  }

  private goForward(wc: WebContentsLike): void {
    try {
      if (wc.navigationHistory) wc.navigationHistory.goForward();
      else wc.goForward?.();
    } catch {
      // ignore
    }
  }

  private courseLabel(wc: WebContentsLike, url: string): string {
    let title = '';
    try {
      title = cleanTitle(wc.getTitle() || '');
    } catch {
      title = '';
    }
    if (title) return title;
    return hostOf(url) || '网页课程';
  }

  private markSeen(domain?: string): void {
    this.lastSeenAt = new Date(this.now()).toISOString();
    try {
      this.ctx?.events.emit('chrome:seen', domain ? { domain } : {});
    } catch {
      // ignore
    }
    this.notify();
  }

  private now(): number {
    return this.host.now ? this.host.now() : Date.now();
  }

  private notify(): void {
    try {
      this.host.onStateChanged?.();
    } catch {
      // Host state refresh is best-effort.
    }
  }

  private log(type: string, data?: object): void {
    try {
      this.ctx?.log(type, data);
    } catch {
      // ignore
    }
  }
}

export function createWebCapturePlugin(host: WebCaptureHost): WebCapturePlugin {
  return new WebCapturePluginImpl(host);
}
