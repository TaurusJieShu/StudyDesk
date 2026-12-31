import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ModuleId } from '../shared/modules';

/**
 * Audit #03 P1-02: page-lifecycle policy for the three local preload surfaces.
 *
 * The workbench (main window and every detached `?module=<id>` window) and the
 * selection overlay are local `file://` pages that hold the full IPC bridge.
 * They must never be navigated or redirected anywhere else — including via a
 * renderer-side `location.href`, a meta refresh, or a server redirect. Only the
 * exact entry file (plus an accepted module query) is a legitimate in-place
 * navigation. The course view uses a separate policy because it intentionally
 * travels to arbitrary HTTP(S) class sites while keeping its local start page.
 */
export type LocalShellSurface = 'workbench' | 'selector' | 'bg-recorder';

export interface LocalShellNavigationPolicy {
  surface: LocalShellSurface;
  /** Absolute path of the only local entry file allowed for this surface. */
  entryFile: string;
  /** Module ids permitted in `?module=` (workbench only). */
  allowedModules?: readonly ModuleId[];
  /** When true the URL must carry exactly one allowed `?module=` value. */
  requireModule?: boolean;
  /** Platform override for path comparison (defaults to process.platform). */
  platform?: NodeJS.Platform;
}

export type NavigationDecision =
  | { allow: true }
  | { allow: false; reason: 'non-file' | 'wrong-entry' | 'bad-module' | 'bad-query' };

function sameFileUrl(
  target: URL,
  entryFile: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (platform === 'win32') {
    // `pathToFileURL` follows the host platform, so build the expected
    // Windows file URL by hand; Chromium normalizes drive letters to lowercase
    // and forward slashes.
    const resolved = path.win32.resolve(entryFile).replace(/\\/g, '/');
    const expectedPath = `/${resolved}`.toLowerCase();
    try {
      return decodeURIComponent(target.pathname).replace(/\\/g, '/').toLowerCase() === expectedPath;
    } catch {
      return false;
    }
  }
  let expected: URL;
  try {
    expected = pathToFileURL(path.resolve(entryFile));
  } catch {
    return false;
  }
  // Compare only decoded pathname: query/fragment are validated separately.
  try {
    const actual = decodeURIComponent(target.pathname);
    const wanted = decodeURIComponent(expected.pathname);
    return actual === wanted;
  } catch {
    return false;
  }
}

function parseAllowedModuleQuery(
  target: URL,
  allowedModules: readonly ModuleId[],
  requireModule: boolean
): NavigationDecision {
  // Local shell routes never use fragments; a fragment could otherwise be
  // used as a second, unchecked module/role selector in renderer code.
  if (target.hash) return { allow: false, reason: 'bad-query' };
  // Reject any percent-encoded module spelling: the renderer only ever emits
  // plain ids, and accepting encoded forms would widen the trust surface.
  const rawQuery = target.search.replace(/^\?/, '');
  if (rawQuery && /(?:^|&)module=[^&]*%[0-9a-f]{2}/i.test(rawQuery)) {
    return { allow: false, reason: 'bad-module' };
  }
  const raw = target.searchParams.get('module');
  if (raw === null) {
    if (requireModule) return { allow: false, reason: 'bad-module' };
    // Audit #06 P1-02: an extra query key without a module is not the plain
    // entry either. Only the exact bare entry counts as the main window.
    return target.search ? { allow: false, reason: 'bad-query' } : { allow: true };
  }
  if (!allowedModules.includes(raw as ModuleId)) {
    return { allow: false, reason: 'bad-module' };
  }
  // Reject duplicated/unknown params instead of trusting the first occurrence.
  const keys = [...target.searchParams.keys()];
  if (keys.some((key) => key !== 'module')) return { allow: false, reason: 'bad-query' };
  if (keys.filter((key) => key === 'module').length !== 1) {
    return { allow: false, reason: 'bad-query' };
  }
  return { allow: true };
}

/**
 * Decides whether a `will-navigate` / `will-redirect` target may load in a
 * local shell surface. Anything that is not the exact configured entry file is
 * denied; on workbench the only tolerated variation is one accepted
 * `?module=<id>` value.
 */
export function evaluateLocalShellNavigation(
  rawUrl: unknown,
  policy: LocalShellNavigationPolicy
): NavigationDecision {
  if (typeof rawUrl !== 'string' || !rawUrl) return { allow: false, reason: 'non-file' };
  // Chromium normalizes `file://localhost/...` to an empty host, so the raw
  // authority has to be rejected before URL parsing normalizes it away.
  if (/^file:\/\/(?:localhost|[^/])/i.test(rawUrl)) {
    return { allow: false, reason: 'non-file' };
  }
  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    return { allow: false, reason: 'non-file' };
  }
  if (target.protocol !== 'file:') return { allow: false, reason: 'non-file' };
  if (target.username || target.password || target.host) {
    // `file://host/...` UNC-style URLs are not part of the packaged app.
    return { allow: false, reason: 'non-file' };
  }
  if (!sameFileUrl(target, policy.entryFile, policy.platform)) {
    return { allow: false, reason: 'wrong-entry' };
  }
  if (policy.surface === 'selector' || policy.surface === 'bg-recorder') {
    return target.search || target.hash ? { allow: false, reason: 'bad-query' } : { allow: true };
  }
  return parseAllowedModuleQuery(
    target,
    policy.allowedModules ?? [],
    policy.requireModule === true
  );
}

/**
 * Course view policy: its own local start page stays reachable for reload, and
 * the user may navigate to HTTP(S) class sites (including cross-site login
 * hops). Every other scheme — file:// elsewhere, javascript:, data:, custom
 * protocol handlers — is denied so a redirect cannot silently swap the course
 * surface into an arbitrary local or privileged page.
 */
export function evaluateCourseNavigation(
  rawUrl: unknown,
  startPageFile: string,
  platform: NodeJS.Platform = process.platform
): NavigationDecision {
  if (typeof rawUrl !== 'string' || !rawUrl) return { allow: false, reason: 'non-file' };
  if (/^file:\/\/(?:localhost|[^/])/i.test(rawUrl)) {
    return { allow: false, reason: 'non-file' };
  }
  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    return { allow: false, reason: 'non-file' };
  }
  if (target.protocol === 'https:' || target.protocol === 'http:') return { allow: true };
  if (target.protocol !== 'file:') return { allow: false, reason: 'non-file' };
  if (target.username || target.password || target.host) {
    return { allow: false, reason: 'non-file' };
  }
  if (!sameFileUrl(target, startPageFile, platform)) {
    return { allow: false, reason: 'wrong-entry' };
  }
  return target.search || target.hash ? { allow: false, reason: 'bad-query' } : { allow: true };
}

export type MediaPermission = string;

export interface PermissionPolicyInput {
  session: 'default' | 'course' | 'bg-recorder';
  permission: MediaPermission;
  requestingUrl: string | null;
  /** Whether the request came from the surface's main frame. */
  isMainFrame?: boolean;
  /** Local workbench entry (`index.html`) for default-session trust. */
  workbenchEntryFile?: string;
  /** Local selector overlay entry for default-session trust. */
  selectorEntryFile?: string;
  /** Local trusted background recorder entry for `bg-recorder` session trust. */
  bgRecorderEntryFile?: string;
  allowedModules?: readonly ModuleId[];
  platform?: NodeJS.Platform;
}

/**
 * Isolated background recorder permission policy (Item 310 A2):
 * ONLY `display-capture` from the exact trusted local `recorder.html` main
 * frame is allowed. Remote pages (`persist:course`) and subframes always fail.
 */
export function evaluateBgRecorderPermissionRequest(input: {
  permission: MediaPermission;
  requestingUrl: string | null;
  isMainFrame?: boolean;
  recorderEntryFile?: string;
  platform?: NodeJS.Platform;
}): boolean {
  if (input.permission !== 'display-capture') return false;
  if (input.isMainFrame === false) return false;
  if (!input.requestingUrl || !input.recorderEntryFile) return false;
  return evaluateLocalShellNavigation(input.requestingUrl, {
    surface: 'bg-recorder',
    entryFile: input.recorderEntryFile,
    platform: input.platform
  }).allow;
}

// `display-capture` may pass the generic permission check only for the trusted
// local shell; the actual stream is still gated by evaluateDisplayMediaRequest
// (workbench main frame + live intent + alive course source).
const WORKBENCH_LOCAL_PERMISSIONS = new Set([
  'fullscreen',
  'clipboard-sanitized-write',
  'display-capture'
]);
// Course pages get only playback-related grants; camera/microphone (`media`)
// requires a separate user-consent flow that this build does not provide, so
// it fails closed instead of inheriting the old blanket grant.
const COURSE_SITE_PERMISSIONS = new Set([
  'fullscreen',
  'mediaKeySystem',
  'clipboard-sanitized-write'
]);

function isHttpCoursePage(rawUrl: string | null): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Audit #03 P1-03: the default (workbench) session and the persistent course
 * session now have separate permission policies.
 *
 * - Workbench pages never get raw microphone/camera/display-capture grants;
 *   course audio comes exclusively through the display-media handler below.
 * - Course web pages may request ordinary media for their own site features,
 *   but may never receive `display-capture`: else a class page could capture
 *   the desktop or StudyDesk surfaces on its own.
 */
export function evaluatePermissionRequest(input: PermissionPolicyInput): boolean {
  if (input.session === 'bg-recorder') {
    return evaluateBgRecorderPermissionRequest({
      permission: input.permission,
      requestingUrl: input.requestingUrl,
      isMainFrame: input.isMainFrame,
      recorderEntryFile: input.bgRecorderEntryFile,
      platform: input.platform
    });
  }
  if (input.session === 'default') {
    if (!WORKBENCH_LOCAL_PERMISSIONS.has(input.permission)) return false;
    if (input.isMainFrame === false) return false;
    const url = input.requestingUrl;
    if (!url) return false;
    if (input.workbenchEntryFile) {
      const decision = evaluateLocalShellNavigation(url, {
        surface: 'workbench',
        entryFile: input.workbenchEntryFile,
        allowedModules: input.allowedModules ?? []
      });
      if (decision.allow) return true;
    }
    if (input.selectorEntryFile) {
      const decision = evaluateLocalShellNavigation(url, {
        surface: 'selector',
        entryFile: input.selectorEntryFile
      });
      if (decision.allow) return true;
    }
    return false;
  }
  if (!isHttpCoursePage(input.requestingUrl)) return false;
  return COURSE_SITE_PERMISSIONS.has(input.permission);
}

export interface DisplayMediaIntent {
  /** Renderer-generated identity for this mounted audio-capture hook. */
  intentId: string;
  /** webContents id of the main workbench that reported this intent. */
  ownerWebContentsId?: number | null;
  /** True while the workbench renderer still wants course audio. */
  active: boolean;
  /**
   * `auto-distill` binds to a running background distill task; `manual-ring`
   * is the always-on 30s ring buffer used by the manual `A` grab.
   */
  mode: 'manual-ring' | 'auto-distill';
  taskId: string | null;
  captureSessionId?: string | null;
  /** Whether the running capture intends to record course audio. */
  captureAudio: boolean;
  /** When the workbench last reported this intent (ms since epoch). */
  reportedAtMs?: number;
  /**
   * Main-process document generation captured when the intent was reported.
   * A reload/crash starts a new document, so an unreported old intent cannot
   * authorize media for it.
   */
  documentGeneration?: number;
}

/**
 * An intent older than this is treated as dead even if no further report
 * arrives (e.g. a hung renderer that can no longer clear its own intent).
 */
export const DISPLAY_MEDIA_INTENT_MAX_AGE_MS = 30_000;

/** The main-process video-distill service's currently running session. */
export interface AutoCaptureSessionState {
  active: boolean;
  taskId: string | null;
  captureSessionId: string | null;
  /** Whether the live session is actually consuming audio. */
  captureAudio: boolean;
}

export interface DisplayMediaSource {
  /** Trusted course view identity still matches the live runtime. */
  courseWebContentsMatches: boolean;
  courseViewDestroyed: boolean;
  mainFrameDestroyed: boolean;
  /** Whether main is willing to expose the live course media surface. */
  courseMediaAlive: boolean;
}

export interface DisplayMediaRequestShape {
  audioRequested: boolean;
  videoRequested: boolean;
  requestingWebContentsDestroyed: boolean;
  /** webContents id of the current requester (for window-rebuild checks). */
  requestingWebContentsId?: number | null;
  /**
   * The requesting webContents must be the main workbench renderer (main
   * frame), not a detached module window or a sub-frame inside it.
   */
  isTrustedWorkbenchMainFrame: boolean;
  /** Current main-process document generation at request time. */
  documentGeneration?: number;
}

export type DisplayMediaDecision =
  | { allow: true }
  | {
      allow: false;
      reason:
        | 'untrusted-requester'
        | 'no-active-intent'
        | 'stale-intent'
        | 'audio-not-intended'
        | 'source-destroyed'
        | 'request-shape-unsupported';
    };

/**
 * Audit #03 P1-03: decide whether a `getDisplayMedia` request may be satisfied
 * with the live course stream. All conditions must hold:
 *
 * 1. the request came from the trusted workbench renderer (and it still exists);
 * 2. the workbench renderer reports a live intent with an identity; a rebuilt
 *    main window that has not yet re-reported its intent, or a stopped /
 *    replaced session, yields nothing;
 * 3. that session actually intends to capture audio, so a video-only request
 *    (or an audio request after the setting was turned off) is refused;
 * 4. the course view and its main frame are still alive.
 *
 * Auto-distill intents must additionally name the exact running task/session;
 * the manual ring is only valid while no auto session owns the window.
 *
 * Video-only requests are allowed when audio capture is enabled because the
 * renderer immediately stops the video track; it still needs it to obtain the
 * co-produced audio on Electron.
 */
export function evaluateDisplayMediaRequest(
  request: DisplayMediaRequestShape,
  intent: DisplayMediaIntent | null,
  autoSession: AutoCaptureSessionState,
  source: DisplayMediaSource,
  nowMs: number = Date.now()
): DisplayMediaDecision {
  if (!request.isTrustedWorkbenchMainFrame || request.requestingWebContentsDestroyed) {
    return { allow: false, reason: 'untrusted-requester' };
  }
  // The display-media callback always supplies the course video *and* audio
  // tracks. A request that does not ask for audio is not the shape this
  // handler can honestly satisfy; video-only and empty requests fail closed.
  if (!request.audioRequested) {
    return { allow: false, reason: 'request-shape-unsupported' };
  }
  if (!intent || !intent.active || !intent.intentId.trim()) {
    return { allow: false, reason: 'no-active-intent' };
  }
  if (
    typeof intent.reportedAtMs === 'number' &&
    (!Number.isFinite(intent.reportedAtMs) ||
      !Number.isFinite(nowMs) ||
      nowMs - intent.reportedAtMs > DISPLAY_MEDIA_INTENT_MAX_AGE_MS ||
      intent.reportedAtMs - nowMs > DISPLAY_MEDIA_INTENT_MAX_AGE_MS)
  ) {
    return { allow: false, reason: 'stale-intent' };
  }
  // A rebuilt main window gets a new webContents id; an intent reported by the
  // previous window must never gate media for the new one.
  if (
    intent.ownerWebContentsId !== undefined &&
    intent.ownerWebContentsId !== null &&
    request.requestingWebContentsId !== undefined &&
    request.requestingWebContentsId !== null &&
    intent.ownerWebContentsId !== request.requestingWebContentsId
  ) {
    return { allow: false, reason: 'stale-intent' };
  }
  // Audit #06 P1-04: the same WebContents id survives reload/crash. Bind the
  // authorization to the document generation that reported the intent so a
  // stale intent cannot authorize the replacement document.
  if (
    intent.documentGeneration !== undefined &&
    request.documentGeneration !== undefined &&
    intent.documentGeneration !== request.documentGeneration
  ) {
    return { allow: false, reason: 'stale-intent' };
  }
  if (!intent.captureAudio) return { allow: false, reason: 'audio-not-intended' };
  // Intent must match the live background session: a stale/auto intent for a
  // session that already ended, a new window that has not re-reported the
  // running session yet, or a session-id mismatch all fail closed. A plain
  // manual ring is only accepted while no background session claims the window.
  if (intent.mode === 'auto-distill') {
    if (
      !autoSession.active ||
      !autoSession.captureAudio ||
      !intent.taskId ||
      intent.taskId !== autoSession.taskId ||
      !intent.captureSessionId ||
      intent.captureSessionId !== autoSession.captureSessionId
    ) {
      return { allow: false, reason: 'stale-intent' };
    }
  } else if (autoSession.active && autoSession.captureAudio) {
    return { allow: false, reason: 'stale-intent' };
  }
  if (
    !source.courseWebContentsMatches ||
    source.courseViewDestroyed ||
    source.mainFrameDestroyed ||
    !source.courseMediaAlive
  ) {
    return { allow: false, reason: 'source-destroyed' };
  }
  return { allow: true };
}

/**
 * Time-bounded, generation-pinned display-media intent for the isolated
 * background recorder window (Item 310 A2).
 */
export interface BackgroundCaptureIntent {
  intentId: string;
  recorderWebContentsId: number;
  targetWebContentsId: number;
  targetDocumentGeneration?: number;
  taskId: string;
  captureSessionId: string;
  generation: number;
  active: boolean;
  issuedAtMs: number;
  expiresAtMs: number;
}

export interface BackgroundDisplayMediaRequestShape {
  audioRequested: boolean;
  videoRequested: boolean;
  requestingWebContentsDestroyed: boolean;
  requestingWebContentsId: number | null;
  isTrustedBgRecorderMainFrame: boolean;
  activeTargetWebContentsId: number | null;
  targetDocumentGeneration?: number;
  targetDestroyed: boolean;
  targetMainFrameDestroyed: boolean;
}

export type BackgroundDisplayMediaDecision =
  | { allow: true; enableLocalEcho: false; targetWebContentsId: number }
  | {
      allow: false;
      reason:
        | 'untrusted-requester'
        | 'no-active-intent'
        | 'expired-intent'
        | 'target-mismatch'
        | 'source-destroyed'
        | 'request-shape-unsupported';
    };

export function evaluateBackgroundDisplayMediaRequest(
  request: BackgroundDisplayMediaRequestShape,
  intent: BackgroundCaptureIntent | null,
  nowMs: number = Date.now()
): BackgroundDisplayMediaDecision {
  if (!request.isTrustedBgRecorderMainFrame || request.requestingWebContentsDestroyed) {
    return { allow: false, reason: 'untrusted-requester' };
  }
  if (!request.audioRequested) {
    return { allow: false, reason: 'request-shape-unsupported' };
  }
  if (
    !intent ||
    !intent.active ||
    !intent.intentId.trim() ||
    !intent.taskId.trim() ||
    !intent.captureSessionId.trim()
  ) {
    return { allow: false, reason: 'no-active-intent' };
  }
  if (
    !Number.isFinite(nowMs) ||
    !Number.isFinite(intent.issuedAtMs) ||
    !Number.isFinite(intent.expiresAtMs) ||
    nowMs < intent.issuedAtMs ||
    nowMs > intent.expiresAtMs
  ) {
    return { allow: false, reason: 'expired-intent' };
  }
  if (
    request.requestingWebContentsId === null ||
    request.requestingWebContentsId !== intent.recorderWebContentsId
  ) {
    return { allow: false, reason: 'untrusted-requester' };
  }
  if (
    request.activeTargetWebContentsId === null ||
    request.activeTargetWebContentsId !== intent.targetWebContentsId
  ) {
    return { allow: false, reason: 'target-mismatch' };
  }
  if (
    typeof intent.targetDocumentGeneration === 'number' &&
    request.targetDocumentGeneration !== intent.targetDocumentGeneration
  ) {
    return { allow: false, reason: 'target-mismatch' };
  }
  if (request.targetDestroyed || request.targetMainFrameDestroyed) {
    return { allow: false, reason: 'source-destroyed' };
  }
  return {
    allow: true,
    enableLocalEcho: false,
    targetWebContentsId: intent.targetWebContentsId
  };
}

export type RoutedDisplayMediaDecision =
  | { route: 'foreground'; allow: true; enableLocalEcho: boolean }
  | {
      route: 'background';
      allow: true;
      enableLocalEcho: false;
      targetWebContentsId: number;
    }
  | {
      route: 'foreground' | 'background' | 'denied';
      allow: false;
      reason: string;
    };

/**
 * Centralized display-media router (A0/A2 Iron Law #3):
 * Routes foreground workbench requests exclusively to the foreground courseView
 * and trusted local background recorder requests exclusively to the registered
 * hidden bgWin target with forced `enableLocalEcho: false`. Never overwrites or
 * cross-wires the two routes; remote course pages are always denied.
 */
export function routeDisplayMediaRequest(input: {
  foregroundRequest: DisplayMediaRequestShape;
  foregroundIntent: DisplayMediaIntent | null;
  foregroundAutoSession: AutoCaptureSessionState;
  foregroundSource: DisplayMediaSource;
  foregroundEnableLocalEcho: boolean;
  backgroundRequest: BackgroundDisplayMediaRequestShape;
  backgroundIntent: BackgroundCaptureIntent | null;
  nowMs?: number;
}): RoutedDisplayMediaDecision {
  const nowMs = input.nowMs ?? Date.now();
  if (input.backgroundRequest.isTrustedBgRecorderMainFrame) {
    const decision = evaluateBackgroundDisplayMediaRequest(
      input.backgroundRequest,
      input.backgroundIntent,
      nowMs
    );
    if (!decision.allow) {
      return { route: 'background', allow: false, reason: decision.reason };
    }
    return {
      route: 'background',
      allow: true,
      enableLocalEcho: false,
      targetWebContentsId: decision.targetWebContentsId
    };
  }
  const decision = evaluateDisplayMediaRequest(
    input.foregroundRequest,
    input.foregroundIntent,
    input.foregroundAutoSession,
    input.foregroundSource,
    nowMs
  );
  if (!decision.allow) {
    return {
      route: input.foregroundRequest.isTrustedWorkbenchMainFrame ? 'foreground' : 'denied',
      allow: false,
      reason: decision.reason
    };
  }
  return {
    route: 'foreground',
    allow: true,
    enableLocalEcho: input.foregroundEnableLocalEcho
  };
}
