import crypto from 'node:crypto';
import type {
  CapturedCourseFrame
} from '../../core/contracts';
import type {
  BackgroundWebPrepareRunResult,
  BackgroundWebPrepareRunner
} from '../../plugins/video-distill/prepareQueue';
import type { DistillAudioChunkPayload, DistillAudioChunkResult, DistillAudioSplitReason } from '../../shared/ipc';
import type { StartWebDistillInput, DistillTask, DistillTaskActionResult } from '../../shared/tasks';
import type { PrepareBatchItemRecord } from '../../shared/types';
import {
  BG_CAPTURE_INTENT_TTL_MS,
  BG_DEFAULT_CHUNK_SECONDS,
  BG_DEFAULT_SETTLE_MS,
  BG_DEFAULT_TAIL_DRAIN_MS,
  BG_RECORDER_AUDIO_CONSTRAINTS,
  clampBgVideoRect,
  classifyBgPageAccessIssue,
  encodeChunksTo16kMonoWav,
  isAllowedBackgroundHttpUrl,
  resolveSafePlaybackRate,
  shouldMuteKeepDuringPlayback,
  type BgPageSignals,
  type BgRecorderAttachResult,
  type BgRecorderStopStats,
  type BgRect
} from './protocol';
import {
  BG_EXPLICIT_PAUSE_SCRIPT,
  BG_EXPLICIT_PLAY_SCRIPT,
  BG_IDENTITY_CHECK_SCRIPT,
  BG_PAGE_PROBE_SCRIPT,
  buildBgPauseAndPrepareScript
} from './probe';
import type { BackgroundCaptureIntent } from '../shellSecurityPolicy';
import type { WebContents } from 'electron';
import { classifyBoundary, detectRectCaptureMediaDrift } from '../../shared/captureBoundary';
import { computeVideoTimePollMs } from '../../plugins/video-distill/sceneDetector';
import { effectiveCaptureAudio } from '../../shared/distillPolicy';
import { canonicalizeLessonUrl, isSameLessonUrl } from '../../shared/url';
import { SHORT_LINK_HOSTS } from '../../entities/desk/sourceIdentity';
import { platformVideoIdFromUrl, stableMediaKeyFromUrl, normalizeMediaIdentity } from '../../shared/mediaIdentity';

export interface BgPageProbeResult extends BgPageSignals {
  found: boolean;
  readyState: number;
  videoWidth: number;
  videoHeight: number;
  currentTime: number;
  duration: number | null;
  paused: boolean;
  ended: boolean;
  playbackRate: number;
  preservesPitch: boolean | null;
  mozPreservesPitch: boolean | null;
  webkitPreservesPitch: boolean | null;
  muted?: boolean;
  volume?: number;
  mediaSrc?: string | null;
  mediaKey?: string | null;
  mediaStable?: boolean;
  videoId?: string | null;
  platform?: string;
  singleVideoUrl?: string | null;
  isFeedEntry?: boolean;
  rect: BgRect | null;
}

interface BgIdentityCheckResult {
  found?: boolean;
  url?: string;
  mediaSrc?: string | null;
  mediaKey?: string | null;
  mediaStable?: boolean;
  videoId?: string | null;
  platform?: string;
  singleVideoUrl?: string | null;
  isFeedEntry?: boolean;
  ended?: boolean;
  currentTime?: number;
  duration?: number | null;
  error?: string;
}

export interface BgFrameProbeResult {
  found: boolean;
  ok: boolean;
  reason?: string;
  dataUrl?: string;
  currentTime?: number;
  duration?: number | null;
  paused?: boolean;
  ended?: boolean;
  videoWidth?: number;
  videoHeight?: number;
  playbackRate?: number;
  seeking?: boolean;
  readyState?: number;
  contentRect?: BgRect | null;
  media?: Record<string, unknown> | null;
}

export interface BgHiddenWindowHandle {
  readonly webContentsId: number;
  setAudioMuted(muted: boolean): void;
  loadURL(url: string): Promise<void>;
  getURL(): string;
  getTitle(): string;
  getContentBounds(): { width: number; height: number };
  getZoomFactor(): number;
  getDocumentGeneration?(): number;
  getLastMainFrameHttpStatus?(): number | null;
  executeJavaScript<T = unknown>(script: string): Promise<T>;
  capturePageRect(rect: BgRect, options: { stayHidden: true }): Promise<Buffer | null>;
  isDestroyed(): boolean;
  destroy(): void;
  onDestroyed?(listener: () => void): void;
  onMainFrameNavigation?(
    listener: (info: { url: string; isSameDocument: boolean; generation: number }) => void
  ): () => void;
}

export interface BgRecorderBridge {
  getWebContentsId(): Promise<number>;
  start(
    sessionId: string,
    options?: { audioConstraints?: Record<string, boolean> }
  ): Promise<BgRecorderAttachResult>;
  stop(sessionId: string): Promise<BgRecorderStopStats | null>;
  setHandlers(handlers: {
    onChunk: (sessionId: string, sampleRate: number, chunk: Float32Array) => void;
    onEvent: (sessionId: string, event: string, detail: Record<string, unknown> | null) => void;
  }): void;
  dispose(): Promise<void>;
}

export interface BgSessionServiceAdapter {
  startBackgroundWebSession(
    input: StartWebDistillInput,
    captureFrame: () => Promise<CapturedCourseFrame | null>
  ): Promise<
    DistillTaskActionResult & {
      captureSessionId?: string;
      resumeSeekSeconds?: number | null;
      audioAlreadyComplete?: boolean;
      resumed?: boolean;
    }
  >;
  ingestBackgroundAudioChunk(
    payload: DistillAudioChunkPayload & { captureSessionId: string }
  ): Promise<DistillAudioChunkResult>;
  sealBackgroundWebSession(
    taskId: string,
    captureSessionId: string,
    options?: {
      reason?: 'ended' | 'pause' | 'yield' | 'cancel' | 'needs_action' | 'error';
      tailConfirmed?: boolean;
      note?: string;
      error?: string;
    }
  ): Promise<{ ok: boolean; task: DistillTask | null; needsOfflineAsr: boolean }>;
  registerBackgroundCancelHandle?(
    taskId: string,
    captureSessionId: string,
    cancel: () => void | Promise<void>
  ): () => void;
}

export interface BgCaptureIntentRegistry {
  setIntent(intent: BackgroundCaptureIntent | null): void;
  getIntent(): BackgroundCaptureIntent | null;
  getActiveTargetWebContents(): WebContents | null;
  setActiveTargetWebContents(wc: WebContents | null): void;
}

export interface BackgroundWebPrepareHostDeps {
  createWindow: () => Promise<BgHiddenWindowHandle>;
  recorder: BgRecorderBridge;
  service: BgSessionServiceAdapter;
  intentRegistry: BgCaptureIntentRegistry;
  videoFrameProbeScript: string;
  platform?: NodeJS.Platform;
  preferredPlaybackRate?: number;
  getAsrProvider?: () => StartWebDistillInput['asrProvider'];
  getContentProfile?: () => StartWebDistillInput['contentProfile'];
  getCaptureAudio?: () => boolean;
  videoReadyTimeoutMs?: number;
  loadTimeoutMs?: number;
  pollIntervalMs?: number;
  tailDrainMs?: number;
  settleMs?: number;
  chunkDurationSeconds?: number;
  maxEpisodeWallMs?: number;
  intentTtlMs?: number;
  scriptTimeoutMs?: number;
  cleanupScriptTimeoutMs?: number;
  stallTimeoutMs?: number;
  seekTimeoutMs?: number;
  recorderStopTimeoutMs?: number;
  isForegroundSamePlatform?: (platformKey: string) => boolean;
  log?: (type: string, data?: Record<string, unknown>) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_SCRIPT_TIMEOUT_MS = 5_000;
const DEFAULT_CLEANUP_SCRIPT_TIMEOUT_MS = 1_500;
const DEFAULT_STALL_TIMEOUT_MS = 45_000;
const DEFAULT_SEEK_TIMEOUT_MS = 3_000;
const DEFAULT_RECORDER_STOP_TIMEOUT_MS = 5_000;
const SEEK_TOLERANCE_SECONDS = 5;
const SILENT_AUDIO_REASON_TEXT = '录采音频全为静音，请检查播放器静音状态或在学习台打开';
const EMPTY_PCM_REASON_TEXT = '未采集到任何音频样本（0 PCM），请检查播放页音频轨道或静音状态';

function normalizeMediaSrcIdentity(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('blob:') || trimmed.startsWith('data:')) return trimmed;
  try {
    const parsed = new URL(trimmed);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return trimmed;
  }
}

function extractLessonMediaKey(rawUrl: string | null | undefined): string | null {
  return stableMediaKeyFromUrl(rawUrl);
}

function isKnownShortLinkHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, '');
  for (const shortHost of SHORT_LINK_HOSTS) {
    if (host === shortHost || host.endsWith(`.${shortHost}`)) return true;
  }
  return false;
}

function shortLinkExpectedPlatform(hostname: string): string | null {
  const host = hostname.toLowerCase().replace(/\.+$/, '');
  if (host === 'b23.tv' || host.endsWith('.b23.tv') || host === 'bili2233.cn' || host.endsWith('.bili2233.cn')) {
    return 'bilibili';
  }
  if (host === 'v.douyin.com' || host.endsWith('.v.douyin.com')) return 'douyin';
  if (host === 'xhslink.com' || host.endsWith('.xhslink.com')) return 'xiaohongshu';
  if (host === 'youtu.be' || host.endsWith('.youtu.be')) return 'youtube';
  return null;
}

/**
 * Verifies that an initial navigation landing URL/media identity still refers
 * to the requested lesson before creating or resuming a task.
 * Allows known equivalent redirects (`http -> https`, `www.` prefix, tracking
 * query stripping, Bilibili `?p=1` canonicalization, and known short links like
 * `b23.tv`), while rejecting redirects to a different lesson (e.g. `/a -> /ab`,
 * different videoId, or different Bilibili part).
 */
export function isEquivalentInitialLessonLanding(
  requestedUrl: string,
  landedUrl: string,
  options: { landedMediaKey?: string | null; expectedMediaKey?: string | null } = {}
): boolean {
  if (!isAllowedBackgroundHttpUrl(requestedUrl) || !isAllowedBackgroundHttpUrl(landedUrl)) {
    return false;
  }
  const expectedKey = options.expectedMediaKey?.trim() || null;
  const landedKey = options.landedMediaKey?.trim() || null;
  if (expectedKey && landedKey && expectedKey !== landedKey) {
    return false;
  }
  const reqInfo = platformVideoIdFromUrl(requestedUrl);
  const landInfo = platformVideoIdFromUrl(landedUrl);
  if (reqInfo.platform !== 'generic' && reqInfo.videoId) {
    if (landInfo.platform !== reqInfo.platform || landInfo.videoId !== reqInfo.videoId) {
      return false;
    }
    if (landedKey && landedKey !== `${reqInfo.platform}:${reqInfo.videoId}`) {
      return false;
    }
    return true;
  }
  let reqParsed: URL;
  let landParsed: URL;
  try {
    reqParsed = new URL(canonicalizeLessonUrl(requestedUrl) || requestedUrl);
    landParsed = new URL(canonicalizeLessonUrl(landedUrl) || landedUrl);
  } catch {
    return false;
  }
  const reqHostRaw = reqParsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (isKnownShortLinkHost(reqHostRaw)) {
    const shortPlatform = shortLinkExpectedPlatform(reqHostRaw);
    if (shortPlatform) {
      return landInfo.platform === shortPlatform;
    }
    return true;
  }
  const protocolOk =
    reqParsed.protocol === landParsed.protocol ||
    (reqParsed.protocol === 'http:' && landParsed.protocol === 'https:');
  if (!protocolOk) return false;
  const stripWww = (h: string): string => h.toLowerCase().replace(/\.+$/, '').replace(/^www\./, '');
  if (stripWww(reqParsed.hostname) !== stripWww(landParsed.hostname)) return false;
  if (reqParsed.port !== landParsed.port) return false;
  if (reqParsed.pathname !== landParsed.pathname) return false;
  if (reqParsed.search !== landParsed.search) return false;
  if (reqParsed.hash !== landParsed.hash) return false;
  return true;
}

function chunkHasSignal(chunk: Float32Array): boolean {
  for (let i = 0; i < chunk.length; i += 1) {
    if (Math.abs(chunk[i] ?? 0) > 1e-6) return true;
  }
  return false;
}

function runWithTimeoutAndAbort<T>(
  work: () => Promise<T>,
  timeoutMs: number,
  label: string,
  abortSignal?: AbortSignal
): Promise<T> {
  if (abortSignal?.aborted) {
    return Promise.reject(new Error(`${label} aborted`));
  }
  const safeTimeout = Math.max(50, timeoutMs);
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (ok: boolean, value: T | Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      abortSignal?.removeEventListener('abort', onAbort);
      if (ok) resolve(value as T);
      else reject(value as Error);
    };
    const onAbort = (): void => {
      finish(false, new Error(`${label} aborted`));
    };
    const timer = setTimeout(() => {
      finish(false, new Error(`${label} timeout after ${safeTimeout}ms`));
    }, safeTimeout);
    abortSignal?.addEventListener('abort', onAbort, { once: true });
    let promise: Promise<T>;
    try {
      promise = Promise.resolve(work());
    } catch (err) {
      finish(false, err instanceof Error ? err : new Error(String(err)));
      return;
    }
    promise.then(
      (value) => finish(true, value),
      (err) => finish(false, err instanceof Error ? err : new Error(String(err)))
    );
  });
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function dataUrlToPngBuffer(dataUrl: string): Buffer | null {
  const marker = 'base64,';
  const idx = dataUrl.indexOf(marker);
  if (idx < 0) return null;
  const buf = Buffer.from(dataUrl.slice(idx + marker.length), 'base64');
  return buf.length > 0 ? buf : null;
}

/**
 * Hidden background browser prepare runner (Item 310 A2).
 *
 * Enforces all A0 verified invariants:
 * 1. Variant A direct hidden 1280×720 BrowserWindow per episode (never reused
 *    across episodes because WebFrameMain loopback survives loadURL).
 * 2. Strict mute state machine: mute on creation → probe & pause → attach
 *    `enableLocalEcho: false` capture & verify worklet ready → keep muted on
 *    macOS (unmute non-macOS only while active) → explicit `video.play()`.
 * 3. Immediate teardown on `track-ended` (never record trailing silence).
 * 4. `<canvas>` first, tainted/blank falls back to `capturePage(rect, { stayHidden: true })`
 *    with whole-page viewport fallback strictly disabled.
 * 5. `preservesPitch` guard before allowing >1x playback rate.
 * 6. Full isolation from foreground `this.session` and graceful yield when the
 *    foreground workbench opens the same `platformKey`.
 */
export class BackgroundWebPrepareHost implements BackgroundWebPrepareRunner {
  private readonly deps: BackgroundWebPrepareHostDeps;
  private readonly platform: NodeJS.Platform;
  private readonly preferredPlaybackRate: number;
  private readonly videoReadyTimeoutMs: number;
  private readonly loadTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly explicitPollIntervalMs: boolean;
  private readonly tailDrainMs: number;
  private readonly settleMs: number;
  private readonly chunkDurationSeconds: number;
  private readonly maxEpisodeWallMs: number;
  private readonly intentTtlMs: number;
  private readonly scriptTimeoutMs: number;
  private readonly cleanupScriptTimeoutMs: number;
  private readonly stallTimeoutMs: number;
  private readonly seekTimeoutMs: number;
  private readonly recorderStopTimeoutMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  private available = true;
  private disposed = false;
  private generationCounter = 0;
  private activeEpisodeAbort: AbortController | null = null;
  private activeEpisodePlatform: string | null = null;

  constructor(deps: BackgroundWebPrepareHostDeps) {
    this.deps = deps;
    this.platform = deps.platform ?? process.platform;
    this.preferredPlaybackRate = deps.preferredPlaybackRate ?? 1;
    this.videoReadyTimeoutMs = deps.videoReadyTimeoutMs ?? 12_000;
    this.loadTimeoutMs = deps.loadTimeoutMs ?? 30_000;
    this.pollIntervalMs = deps.pollIntervalMs ?? 500;
    this.explicitPollIntervalMs = deps.pollIntervalMs !== undefined;
    this.tailDrainMs = deps.tailDrainMs ?? BG_DEFAULT_TAIL_DRAIN_MS;
    this.settleMs = deps.settleMs ?? BG_DEFAULT_SETTLE_MS;
    this.chunkDurationSeconds = Math.max(1, deps.chunkDurationSeconds ?? BG_DEFAULT_CHUNK_SECONDS);
    this.maxEpisodeWallMs = deps.maxEpisodeWallMs ?? 4 * 60 * 60 * 1000;
    this.intentTtlMs = deps.intentTtlMs ?? BG_CAPTURE_INTENT_TTL_MS;
    this.scriptTimeoutMs = deps.scriptTimeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS;
    this.cleanupScriptTimeoutMs = deps.cleanupScriptTimeoutMs ?? DEFAULT_CLEANUP_SCRIPT_TIMEOUT_MS;
    this.stallTimeoutMs = deps.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
    this.seekTimeoutMs = deps.seekTimeoutMs ?? DEFAULT_SEEK_TIMEOUT_MS;
    this.recorderStopTimeoutMs = deps.recorderStopTimeoutMs ?? DEFAULT_RECORDER_STOP_TIMEOUT_MS;
    this.now = deps.now ?? (() => Date.now());
    this.sleep = deps.sleep ?? defaultSleep;
  }

  private async sleepOrAbort(ms: number, abortSignal?: AbortSignal): Promise<void> {
    if (ms <= 0 || abortSignal?.aborted) return;
    if (!abortSignal) {
      await this.sleep(ms);
      return;
    }
    let onAbort: (() => void) | null = null;
    try {
      await Promise.race([
        this.sleep(ms),
        new Promise<void>((resolve) => {
          onAbort = () => resolve();
          if (abortSignal.aborted) resolve();
          else abortSignal.addEventListener('abort', onAbort, { once: true });
        })
      ]);
    } finally {
      if (onAbort) abortSignal.removeEventListener('abort', onAbort);
    }
  }

  isAvailable(): boolean {
    return this.available && !this.disposed;
  }

  setAvailable(next: boolean): void {
    this.available = next;
  }

  shouldDeferPlatform(platformKey: string): { defer: boolean; reasonText?: string } | null {
    if (this.deps.isForegroundSamePlatform?.(platformKey)) {
      return { defer: true, reasonText: '前台正在看同站课程，已让行' };
    }
    return null;
  }

  getActivePlatformKey(): string | null {
    return this.activeEpisodePlatform;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.available = false;
    this.activeEpisodeAbort?.abort();
    this.deps.intentRegistry.setIntent(null);
    this.deps.intentRegistry.setActiveTargetWebContents(null);
    await this.deps.recorder.dispose();
  }

  async runItem(
    item: PrepareBatchItemRecord & { rawSourceUrl: string | null },
    signal: AbortSignal,
    hooks?: {
      onTaskBound?: (taskId: string, captureSessionId: string) => void;
      onCancelled?: () => void;
    }
  ): Promise<BackgroundWebPrepareRunResult> {
    if (this.disposed || !this.available) {
      return {
        ok: false,
        needsAction: true,
        reasonCode: 'web_runner_unavailable',
        reasonText: '后台网页执行器不可用 · 在学习台打开'
      };
    }

    const url = (item.rawSourceUrl ?? '').trim();
    if (!isAllowedBackgroundHttpUrl(url)) {
      return {
        ok: false,
        needsAction: true,
        reasonCode: 'source_invalid',
        reasonText: '链接不是有效的 http/https 地址'
      };
    }

    if (signal.aborted) {
      return {
        ok: false,
        paused: true,
        taskId: item.taskId,
        reasonCode: 'paused_by_user',
        reasonText: '已暂停，点继续恢复'
      };
    }

    if (this.deps.isForegroundSamePlatform?.(item.platformKey)) {
      return {
        ok: false,
        paused: true,
        yielded: true,
        taskId: item.taskId,
        reasonCode: 'foreground_same_site_yield',
        reasonText: '前台正在看同站课程，已让行'
      };
    }

    const generation = ++this.generationCounter;
    const episodeAbort = new AbortController();
    this.activeEpisodeAbort = episodeAbort;
    this.activeEpisodePlatform = item.platformKey;

    const contentProfile = this.deps.getContentProfile?.();
    const effectiveAudio = effectiveCaptureAudio(
      contentProfile,
      this.deps.getCaptureAudio ? this.deps.getCaptureAudio() : true
    );

    let bgWin: BgHiddenWindowHandle | null = null;
    let detachNavListener: (() => void) | null = null;
    let taskId: string | null = item.taskId ?? null;
    let captureSessionId: string | null = null;
    let recorderStarted = false;
    let recorderAttachRequested = false;
    let trackEnded = false;
    let trackLive = false;
    let windowDestroyed = false;
    let identityLocked = false;
    let identityLost = false;
    let identitySwitchReason: 'lesson_switch' | 'media_switch' = 'lesson_switch';
    let identitySwitchDetail: string | null = null;
    const readIdentitySwitch = (): {
      reason: 'lesson_switch' | 'media_switch';
      detail: string | null;
    } => ({ reason: identitySwitchReason, detail: identitySwitchDetail });
    let lockedLessonUrl: string | null = null;
    let lockedDocGeneration: number | null = null;
    let lockedMediaIdentity: string | null = null;
    let lockedMediaKey: string | null = null;
    let lockedProbeMediaKey: string | null = null;
    let lockedVideoId: string | null = null;
    let unregisterCancelHandle: (() => void) | null = null;
    let externalCancelled = false;
    let resolveRunDone!: () => void;
    const runDonePromise = new Promise<void>((resolve) => {
      resolveRunDone = resolve;
    });
    let readyProbeDuration: number | null = null;
    let resumeSeek = 0;
    let audioAlreadyComplete = false;
    let isResumedTask = Boolean(item.taskId);
    let currentObservedUrl = url;
    let sampleRate = 48_000;
    let chunkSeq = 0;
    let activeRate = 1;
    let chunkVideoStartSec = 0;
    let lastVideoTimeSec = 0;
    let totalPcmSamples = 0;
    let hasNonZeroPcm = false;
    let pendingSamples: Float32Array[] = [];
    let pendingSampleCount = 0;
    let chunkFlushChain: Promise<void> = Promise.resolve();
    let chunkWriteFailed = false;
    let chunkWriteError: string | null = null;
    let sealingStarted = false;
    let audioReceptionClosed = false;

    const muteSafely = (): void => {
      try {
        if (bgWin && !bgWin.isDestroyed()) {
          bgWin.setAudioMuted(true);
        }
      } catch {
        // ignore
      }
    };

    const isIdentityChanged = (next: {
      url?: string | null;
      mediaSrc?: string | null;
      mediaKey?: string | null;
      videoId?: string | null;
      mediaStable?: boolean;
      docGeneration?: number | null;
    }): 'lesson_switch' | 'media_switch' | null => {
      if (!identityLocked) return null;
      if (
        lockedDocGeneration !== null &&
        typeof next.docGeneration === 'number' &&
        next.docGeneration !== lockedDocGeneration
      ) {
        return 'lesson_switch';
      }
      if (next.url && lockedLessonUrl) {
        const nextCanonical = canonicalizeLessonUrl(next.url) || next.url;
        if (nextCanonical && !isSameLessonUrl(nextCanonical, lockedLessonUrl)) {
          return 'lesson_switch';
        }
      }
      if (lockedVideoId && next.videoId && next.videoId !== lockedVideoId) {
        return 'media_switch';
      }
      const nextStableMediaKey =
        next.mediaStable === false
          ? extractLessonMediaKey(next.url ?? null)
          : (next.mediaKey ?? extractLessonMediaKey(next.url ?? null));
      if (lockedMediaKey && nextStableMediaKey && nextStableMediaKey !== lockedMediaKey) {
        return 'media_switch';
      }
      if (lockedProbeMediaKey && next.mediaKey && next.mediaKey !== lockedProbeMediaKey) {
        return 'media_switch';
      }
      const nextMediaIdentity = normalizeMediaSrcIdentity(next.mediaSrc);
      if (lockedMediaIdentity && nextMediaIdentity && nextMediaIdentity !== lockedMediaIdentity) {
        return 'media_switch';
      }
      return null;
    };

    const hasMissingLockedIdentity = (next: {
      url?: string | null;
      mediaSrc?: string | null;
      mediaKey?: string | null;
      mediaStable?: boolean;
      docGeneration?: number | null;
    }): boolean => {
      if (!identityLocked) return false;
      const nextUrl = next.url ?? null;
      if (lockedLessonUrl !== null && !nextUrl) return true;
      if (lockedDocGeneration !== null && typeof next.docGeneration !== 'number') return true;
      const nextStableMediaKey =
        next.mediaStable === false
          ? extractLessonMediaKey(nextUrl)
          : (next.mediaKey ?? extractLessonMediaKey(nextUrl));
      if (lockedMediaKey !== null && !nextStableMediaKey) return true;
      if (lockedProbeMediaKey !== null && !next.mediaKey) return true;
      const nextMediaIdentity = normalizeMediaSrcIdentity(next.mediaSrc);
      if (lockedMediaIdentity !== null && !nextMediaIdentity) return true;
      return false;
    };

    const triggerIdentitySwitch = (
      reason: 'lesson_switch' | 'media_switch',
      detail: string
    ): void => {
      if (identityLost) return;
      identityLost = true;
      identitySwitchReason = reason;
      identitySwitchDetail = detail;
      audioReceptionClosed = true;
      // Drop ambiguous un-flushed cross-boundary audio so Lesson B never lands inside Lesson A.
      pendingSamples = [];
      pendingSampleCount = 0;
      muteSafely();
      this.deps.intentRegistry.setIntent(null);
      this.deps.log?.('bg-prepare-identity-switch', {
        taskId,
        captureSessionId,
        reason,
        detail
      });
      episodeAbort.abort();
    };

    const flushAudioChunk = async (
      final: boolean,
      splitReason: DistillAudioSplitReason,
      overrides?: { forceEmptyClosure?: boolean; courseUrl?: string }
    ): Promise<{ ok: boolean; error?: string; droppedUnverified?: boolean }> => {
      if (!taskId || !captureSessionId) return { ok: false, error: 'missing-session' };
      if (!effectiveAudio) return { ok: true };
      const forceEmpty = overrides?.forceEmptyClosure === true;
      const samplesToSend = forceEmpty ? [] : pendingSamples;
      const startSec = chunkVideoStartSec;
      const endSec = Math.max(startSec, lastVideoTimeSec);
      const rate = activeRate;
      const chunkCourseUrl = overrides?.courseUrl ?? currentObservedUrl;
      if (!forceEmpty) {
        pendingSamples = [];
        pendingSampleCount = 0;
        chunkVideoStartSec = endSec;
      }

      if (samplesToSend.length === 0 && !final) return { ok: true };

      // #01: Verify current page URL and stable/element media identity at the
      // moment this buffered chunk is about to be submitted (including during
      // sealing). Missing video, probe error, or unverified identity drops the
      // ambiguous buffer before the service ever sees it.
      if (!forceEmpty && samplesToSend.length > 0 && identityLocked) {
        if (identityLost || windowDestroyed || !bgWin || bgWin.isDestroyed()) {
          return { ok: false, error: 'identity-lost', droppedUnverified: true };
        }
        const syncChange = isIdentityChanged({
          url: bgWin.getURL() || null,
          docGeneration: bgWin.getDocumentGeneration?.() ?? null
        });
        if (syncChange) {
          triggerIdentitySwitch(syncChange, 'pre-chunk-submit-sync');
          return { ok: false, error: 'identity-switch', droppedUnverified: true };
        }
        let check: BgIdentityCheckResult | null = null;
        try {
          check = await runWithTimeoutAndAbort(
            () => bgWin!.executeJavaScript<BgIdentityCheckResult>(BG_IDENTITY_CHECK_SCRIPT),
            this.scriptTimeoutMs,
            'bg-chunk-identity-probe',
            sealingStarted ? undefined : episodeAbort.signal
          );
        } catch (err) {
          if (identityLost) {
            return { ok: false, error: 'identity-switch', droppedUnverified: true };
          }
          const msg = err instanceof Error ? err.message : String(err);
          chunkWriteFailed = true;
          chunkWriteError = chunkWriteError ?? `分片提交前身份核验失败：${msg}`;
          muteSafely();
          this.deps.intentRegistry.setIntent(null);
          episodeAbort.abort();
          return { ok: false, error: chunkWriteError, droppedUnverified: true };
        }
        if (identityLost) {
          return { ok: false, error: 'identity-switch', droppedUnverified: true };
        }
        if (check?.error) {
          chunkWriteFailed = true;
          chunkWriteError = chunkWriteError ?? `分片提交前身份核验失败：${check.error}`;
          muteSafely();
          this.deps.intentRegistry.setIntent(null);
          episodeAbort.abort();
          return { ok: false, error: chunkWriteError, droppedUnverified: true };
        }
        if (!check || check.found !== true) {
          triggerIdentitySwitch(
            'lesson_switch',
            sealingStarted ? 'pre-seal-video-missing' : 'pre-chunk-submit-video-missing'
          );
          return { ok: false, error: 'identity-switch', droppedUnverified: true };
        }
        const probeState = {
          url: check.url || bgWin.getURL() || null,
          mediaSrc: check.mediaSrc ?? null,
          mediaKey: check.mediaKey ?? null,
          mediaStable: check.mediaStable,
          docGeneration: bgWin.getDocumentGeneration?.() ?? null
        };
        const probeChange = isIdentityChanged(probeState);
        if (probeChange) {
          triggerIdentitySwitch(probeChange, 'pre-chunk-submit-probe');
          return { ok: false, error: 'identity-switch', droppedUnverified: true };
        }
        if (hasMissingLockedIdentity(probeState)) {
          triggerIdentitySwitch('media_switch', 'pre-chunk-submit-identity-missing');
          return { ok: false, error: 'identity-switch', droppedUnverified: true };
        }
      }

      const encoded =
        samplesToSend.length > 0
          ? encodeChunksTo16kMonoWav(samplesToSend, sampleRate)
          : { wav: Buffer.alloc(0), durationSeconds: 0, sampleCount: 0 };

      const durationSeconds = encoded.durationSeconds;
      if (!final && durationSeconds < 0.5) return { ok: true };
      if (!forceEmpty && identityLost) {
        return { ok: false, error: 'identity-switch', droppedUnverified: true };
      }
      const videoEndSeconds =
        endSec > startSec + 0.05 ? endSec : startSec + durationSeconds * rate;

      chunkSeq += 1;
      const payload: DistillAudioChunkPayload & { captureSessionId: string } = {
        taskId,
        captureSessionId,
        wav: new Uint8Array(encoded.wav),
        durationSeconds,
        windowEndSeconds: videoEndSeconds,
        videoStartSeconds: startSec,
        videoEndSeconds,
        playbackRate: rate,
        sampleRate: 16_000,
        chunkSeq,
        courseUrl: chunkCourseUrl,
        ...(lockedMediaKey ? { mediaKey: lockedMediaKey } : {}),
        splitReason,
        final
      };
      try {
        const res = await this.deps.service.ingestBackgroundAudioChunk(payload);
        if (!res.ok) {
          const msg = res.error ?? '音频分片落盘失败';
          chunkWriteFailed = true;
          chunkWriteError = chunkWriteError ?? msg;
          this.deps.log?.('bg-prepare-audio-chunk-rejected', {
            taskId,
            captureSessionId,
            message: msg
          });
          muteSafely();
          episodeAbort.abort();
          return { ok: false, error: msg };
        }
        return { ok: true };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        chunkWriteFailed = true;
        chunkWriteError = chunkWriteError ?? msg;
        this.deps.log?.('bg-prepare-audio-chunk-error', {
          taskId,
          captureSessionId,
          message: msg
        });
        muteSafely();
        episodeAbort.abort();
        return { ok: false, error: msg };
      }
    };

    const onExternalAbort = (): void => {
      muteSafely();
      this.deps.intentRegistry.setIntent(null);
      episodeAbort.abort();
    };
    signal.addEventListener('abort', onExternalAbort, { once: true });

    const queueChunkFlush = (splitReason: DistillAudioSplitReason): void => {
      chunkFlushChain = chunkFlushChain.then(async () => {
        if (identityLost || chunkWriteFailed) return;
        await flushAudioChunk(false, splitReason);
      });
    };

    this.deps.recorder.setHandlers({
      onChunk: (sid, sr, chunk) => {
        if (!effectiveAudio || !captureSessionId || sid !== captureSessionId) return;
        // Close reception immediately on track-ended / identity-switch / post-drain;
        // keep open during normal sealing tail drain & worklet flush (#11).
        if (trackEnded || identityLost || audioReceptionClosed || windowDestroyed || !recorderStarted) {
          return;
        }
        if (sr > 0) sampleRate = sr;
        const copy = new Float32Array(chunk.length);
        copy.set(chunk);
        totalPcmSamples += copy.length;
        if (!hasNonZeroPcm && chunkHasSignal(copy)) {
          hasNonZeroPcm = true;
        }
        pendingSamples.push(copy);
        pendingSampleCount += copy.length;
        if (pendingSampleCount >= sampleRate * this.chunkDurationSeconds) {
          queueChunkFlush('interval');
        }
      },
      onEvent: (sid, event) => {
        if (!captureSessionId || sid !== captureSessionId) return;
        if (event === 'track-ended') {
          trackEnded = true;
          trackLive = false;
          audioReceptionClosed = true;
          muteSafely();
          this.deps.intentRegistry.setIntent(null);
          episodeAbort.abort();
        } else if (event === 'stopped') {
          trackLive = false;
        }
      }
    });

    const teardownAndSeal = async (
      reason: 'ended' | 'pause' | 'yield' | 'cancel' | 'needs_action' | 'error',
      options: { note?: string; error?: string; splitReason?: DistillAudioSplitReason } = {}
    ): Promise<{
      ok: boolean;
      task: DistillTask | null;
      needsOfflineAsr: boolean;
      tailConfirmed: boolean;
      blockedReason?: 'audio_silent' | 'identity_switch';
      blockedText?: string;
    }> => {
      if (sealingStarted) {
        return { ok: false, task: null, needsOfflineAsr: false, tailConfirmed: false };
      }
      sealingStarted = true;
      // 1. Mute speakers synchronously FIRST (#05), then pause video with short hard timeout (#06).
      muteSafely();
      this.deps.intentRegistry.setIntent(null);
      if (trackEnded || identityLost || !effectiveAudio) {
        audioReceptionClosed = true;
      }
      if (bgWin && !bgWin.isDestroyed()) {
        try {
          await runWithTimeoutAndAbort(
            () => bgWin!.executeJavaScript(BG_EXPLICIT_PAUSE_SCRIPT),
            this.cleanupScriptTimeoutMs,
            'bg-pause-cleanup'
          );
        } catch {
          // Short timeout or teardown error: proceed immediately to destroy hidden window.
        }
      }
      // 2. Bounded tail drain while audioReceptionClosed stays false (#11) so trailing 250ms PCM lands.
      if (effectiveAudio && recorderStarted && !trackEnded && !identityLost && this.tailDrainMs > 0) {
        await this.sleep(this.tailDrainMs);
      }
      // 3. Stop recorder (flushes remaining <2048 worklet samples while reception stays open,
      //    and guarantees cleanup + window destruction whenever attach was requested, #15).
      if ((recorderStarted || recorderAttachRequested) && captureSessionId) {
        const sidToStop = captureSessionId;
        try {
          await runWithTimeoutAndAbort(
            () => this.deps.recorder.stop(sidToStop),
            this.recorderStopTimeoutMs,
            'bg-recorder-stop'
          );
        } catch (err) {
          this.deps.log?.('bg-prepare-recorder-stop-error', {
            taskId,
            captureSessionId: sidToStop,
            message: err instanceof Error ? err.message : String(err)
          });
        } finally {
          recorderStarted = false;
          recorderAttachRequested = false;
          trackLive = false;
        }
      }
      // 4. Close audio reception AFTER drain + worklet flush have completed.
      audioReceptionClosed = true;
      await chunkFlushChain;

      let tailConfirmed = false;
      if (!effectiveAudio) {
        tailConfirmed = true;
      } else if (taskId && captureSessionId) {
        if (identityLost) {
          await flushAudioChunk(true, identitySwitchReason, {
            forceEmptyClosure: true,
            courseUrl: lockedLessonUrl ?? currentObservedUrl
          });
          tailConfirmed = false;
        } else {
          const tailRes = await flushAudioChunk(
            true,
            options.splitReason ?? (reason === 'ended' ? 'stop' : 'pause')
          );
          if (identityLost) {
            await flushAudioChunk(true, identitySwitchReason, {
              forceEmptyClosure: true,
              courseUrl: lockedLessonUrl ?? currentObservedUrl
            });
            tailConfirmed = false;
          } else if (tailRes.droppedUnverified) {
            await flushAudioChunk(true, 'pause', {
              forceEmptyClosure: true,
              courseUrl: lockedLessonUrl ?? currentObservedUrl
            });
            tailConfirmed = false;
          } else {
            tailConfirmed = tailRes.ok && !chunkWriteFailed;
          }
        }
      }

      // #10: After drain + worklet flush, refuse natural `ended` if audio capture
      // expected new audio yet received 0 samples or all-zero silence.
      const alreadyFullyCovered =
        audioAlreadyComplete ||
        (isResumedTask &&
          readyProbeDuration !== null &&
          Number.isFinite(readyProbeDuration) &&
          readyProbeDuration > 0 &&
          resumeSeek >= Math.max(0, readyProbeDuration - 1.5));
      const missingOrSilentAudio =
        reason === 'ended' &&
        effectiveAudio &&
        !alreadyFullyCovered &&
        !identityLost &&
        !chunkWriteFailed &&
        (totalPcmSamples === 0 || !hasNonZeroPcm);
      const blockedText = missingOrSilentAudio
        ? totalPcmSamples === 0
          ? EMPTY_PCM_REASON_TEXT
          : SILENT_AUDIO_REASON_TEXT
        : undefined;
      const blockedReason: 'audio_silent' | 'identity_switch' | undefined =
        reason === 'ended' && identityLost
          ? 'identity_switch'
          : missingOrSilentAudio
            ? 'audio_silent'
            : undefined;
      if (missingOrSilentAudio) {
        tailConfirmed = false;
      }

      // 5. Downgrade natural `ended` to `pause` / `needs_action` / `error` when identity switched,
      //    expected PCM was empty/silent, or any audio chunk/tail write failed (#07, #10).
      const effectiveReason =
        reason === 'ended' && identityLost
          ? 'pause'
          : missingOrSilentAudio
            ? 'needs_action'
            : reason === 'ended' && effectiveAudio && (chunkWriteFailed || !tailConfirmed)
              ? 'error'
              : reason;
      const effectiveNote =
        reason === 'ended' && identityLost
          ? '检测到切课或媒体变化，已立即停止并保护原任务素材'
          : missingOrSilentAudio
            ? blockedText
            : options.note;
      const effectiveError =
        blockedText ??
        options.error ??
        (chunkWriteFailed ? (chunkWriteError ?? '音频分片落盘失败，已保留已存素材可续录') : undefined);

      // Default ok: false — accept ONLY explicit service ok === true (#07).
      let sealRes: { ok: boolean; task: DistillTask | null; needsOfflineAsr: boolean } = {
        ok: false,
        task: null,
        needsOfflineAsr: false
      };
      if (taskId && captureSessionId) {
        try {
          const res = await this.deps.service.sealBackgroundWebSession(taskId, captureSessionId, {
            reason: effectiveReason,
            tailConfirmed,
            note: effectiveNote,
            error: effectiveError
          });
          sealRes = {
            ok: res?.ok === true,
            task: res?.task ?? null,
            needsOfflineAsr: res?.needsOfflineAsr === true
          };
        } catch (err) {
          this.deps.log?.('bg-prepare-seal-error', {
            taskId,
            captureSessionId,
            message: err instanceof Error ? err.message : String(err)
          });
          sealRes = { ok: false, task: null, needsOfflineAsr: false };
        }
      }
      // 6. Destroy hidden BrowserWindow completely (A0 pitfall #1).
      detachNavListener?.();
      detachNavListener = null;
      if (bgWin) {
        const winToDestroy = bgWin;
        bgWin = null;
        try {
          winToDestroy.destroy();
        } catch {
          // ignore
        }
      }
      return {
        ...sealRes,
        tailConfirmed,
        ...(blockedReason ? { blockedReason } : {}),
        ...(blockedText ? { blockedText } : {})
      };
    };

    try {
      bgWin = await this.deps.createWindow();
      bgWin.onDestroyed?.(() => {
        windowDestroyed = true;
        audioReceptionClosed = true;
        this.deps.intentRegistry.setIntent(null);
        episodeAbort.abort();
      });
      detachNavListener = bgWin.onMainFrameNavigation?.((info) => {
        if (!identityLocked) return;
        const switchKind = isIdentityChanged({
          url: info.url || null,
          docGeneration: info.generation
        });
        if (switchKind || !info.isSameDocument) {
          triggerIdentitySwitch(
            switchKind ?? 'lesson_switch',
            info.isSameDocument ? 'spa-lesson-switch' : 'cross-document-navigation'
          );
        }
      }) ?? null;
      // Strict Iron Law #4: mute immediately BEFORE loadURL.
      bgWin.setAudioMuted(true);

      await runWithTimeoutAndAbort(
        () => bgWin!.loadURL(url),
        this.loadTimeoutMs,
        'bg-load-url',
        episodeAbort.signal
      );

      if (signal.aborted || windowDestroyed) {
        const yielded = Boolean(this.deps.isForegroundSamePlatform?.(item.platformKey));
        await teardownAndSeal(yielded ? 'yield' : 'pause', {
          note: yielded ? '前台正在看同站课程，已让行' : undefined
        });
        return {
          ok: false,
          paused: true,
          yielded,
          taskId,
          reasonCode: yielded ? 'foreground_same_site_yield' : 'paused_by_user',
          reasonText: yielded ? '前台正在看同站课程，已让行' : '已暂停，点继续恢复'
        };
      }

      // Check immediate login/captcha/HTTP 412/429 redirect before probing video.
      const landedUrl = bgWin.getURL() || url;
      const landedHttpStatus = bgWin.getLastMainFrameHttpStatus?.() ?? null;
      if (!isAllowedBackgroundHttpUrl(landedUrl)) {
        await teardownAndSeal('needs_action', { error: '页面跳转至非 HTTP 地址' });
        return {
          ok: false,
          needsAction: true,
          taskId,
          reasonCode: 'needs_login',
          reasonText: '页面跳转异常 · 在学习台打开'
        };
      }
      const redirectIssue = classifyBgPageAccessIssue({
        url: landedUrl,
        hasPlayableVideo: false,
        httpStatus: landedHttpStatus
      });
      if (redirectIssue?.rateLimited === true || redirectIssue?.reasonCode === 'needs_login') {
        await teardownAndSeal('needs_action', { error: redirectIssue.reasonText });
        return {
          ok: false,
          needsAction: true,
          taskId,
          rateLimited: redirectIssue.rateLimited === true,
          reasonCode: redirectIssue.reasonCode,
          reasonText: redirectIssue.reasonText
        };
      }
      if (!isEquivalentInitialLessonLanding(url, landedUrl)) {
        const mismatchText = '跳转后课程地址与请求链接不一致，已拒绝创建任务';
        await teardownAndSeal('needs_action', { error: mismatchText });
        return {
          ok: false,
          needsAction: true,
          taskId,
          reasonCode: 'source_invalid',
          reasonText: mismatchText
        };
      }

      // Probe for a playable <video>, detecting login/captcha/DRM/412/429 cleanly.
      const probeDeadline = this.now() + this.videoReadyTimeoutMs;
      let readyProbe: BgPageProbeResult | null = null;
      let lastIssue = redirectIssue;
      while (this.now() < probeDeadline) {
        if (signal.aborted || windowDestroyed || bgWin.isDestroyed()) break;
        const currentHttpStatus = bgWin.getLastMainFrameHttpStatus?.() ?? landedHttpStatus;
        let probe: BgPageProbeResult | null = null;
        try {
          probe = await runWithTimeoutAndAbort(
            () => bgWin!.executeJavaScript<BgPageProbeResult>(BG_PAGE_PROBE_SCRIPT),
            this.scriptTimeoutMs,
            'bg-ready-probe',
            episodeAbort.signal
          );
        } catch (err) {
          if (signal.aborted || windowDestroyed || episodeAbort.signal.aborted) break;
          await teardownAndSeal('error', {
            error: err instanceof Error ? err.message : '页面探针超时'
          });
          return {
            ok: false,
            taskId,
            reasonCode: 'web_runner_failed',
            reasonText: '页面探针超时，已释放后台网页槽'
          };
        }
        if (probe) {
          const issue = classifyBgPageAccessIssue({ ...probe, httpStatus: currentHttpStatus });
          if (issue) {
            lastIssue = issue;
            await teardownAndSeal('needs_action', { error: issue.reasonText });
            return {
              ok: false,
              needsAction: true,
              taskId,
              rateLimited: issue.rateLimited === true,
              reasonCode: issue.reasonCode,
              reasonText: issue.reasonText
            };
          }
          if (probe.hasPlayableVideo && probe.rect && probe.rect.width >= 40 && probe.rect.height >= 40) {
            readyProbe = probe;
            break;
          }
          lastIssue = null;
        }
        await this.sleepOrAbort(150, episodeAbort.signal);
      }

      if (signal.aborted || windowDestroyed) {
        const yielded = Boolean(this.deps.isForegroundSamePlatform?.(item.platformKey));
        await teardownAndSeal(yielded ? 'yield' : 'pause', {
          note: yielded ? '前台正在看同站课程，已让行' : undefined
        });
        return {
          ok: false,
          paused: true,
          yielded,
          taskId,
          reasonCode: yielded ? 'foreground_same_site_yield' : 'paused_by_user',
          reasonText: yielded ? '前台正在看同站课程，已让行' : '已暂停，点继续恢复'
        };
      }

      if (!readyProbe) {
        const fallbackCode = lastIssue?.reasonCode ?? 'no_video_detected';
        const fallbackText = lastIssue?.reasonText ?? '未检测到可播放视频 · 在学习台打开';
        await teardownAndSeal('needs_action', { error: fallbackText });
        return {
          ok: false,
          needsAction: true,
          taskId,
          rateLimited: lastIssue?.rateLimited === true,
          reasonCode: fallbackCode,
          reasonText: fallbackText
        };
      }

      // Lock verified course/media identity & document generation (#01, #03).
      currentObservedUrl = readyProbe.url || landedUrl;
      const expectedInitialMediaKey = extractLessonMediaKey(url);
      const candidateMediaKey =
        readyProbe.mediaKey && readyProbe.mediaStable !== false
          ? readyProbe.mediaKey
          : extractLessonMediaKey(currentObservedUrl);
      if (
        !isEquivalentInitialLessonLanding(url, currentObservedUrl, {
          expectedMediaKey: expectedInitialMediaKey,
          landedMediaKey: candidateMediaKey
        })
      ) {
        const mismatchText = '落地页课程身份与请求链接不一致，已拒绝创建任务';
        await teardownAndSeal('needs_action', { error: mismatchText });
        return {
          ok: false,
          needsAction: true,
          taskId,
          reasonCode: 'source_invalid',
          reasonText: mismatchText
        };
      }
      lockedLessonUrl = canonicalizeLessonUrl(currentObservedUrl) || currentObservedUrl;
      lockedMediaKey = candidateMediaKey;
      lockedProbeMediaKey = readyProbe.mediaKey ?? null;
      lockedVideoId = readyProbe.videoId ?? null;
      lockedMediaIdentity = normalizeMediaSrcIdentity(readyProbe.mediaSrc);
      lockedDocGeneration = bgWin.getDocumentGeneration?.() ?? null;
      readyProbeDuration =
        typeof readyProbe.duration === 'number' && Number.isFinite(readyProbe.duration) && readyProbe.duration > 0
          ? readyProbe.duration
          : null;
      identityLocked = true;

      // A0 Iron Law #6: check preservesPitch before enabling >1x rate.
      activeRate = resolveSafePlaybackRate({
        preferredRate: this.preferredPlaybackRate,
        preservesPitch: readyProbe.preservesPitch,
        mozPreservesPitch: readyProbe.mozPreservesPitch,
        webkitPreservesPitch: readyProbe.webkitPreservesPitch
      });

      // Pause video before starting session (and ensure element unmuted when audio enabled).
      await runWithTimeoutAndAbort(
        () =>
          bgWin!.executeJavaScript(
            buildBgPauseAndPrepareScript({
              playbackRate: activeRate,
              ensureUnmuted: effectiveAudio,
              seekTimeoutMs: this.seekTimeoutMs
            })
          ),
        this.scriptTimeoutMs,
        'bg-prepare-pause',
        episodeAbort.signal
      );

      // Start isolated backend session (never touches foreground this.session!).
      const winRef = bgWin;
      const captureBgFrame = async (): Promise<CapturedCourseFrame | null> => {
        if (!winRef || winRef.isDestroyed() || windowDestroyed || sealingStarted || identityLost) {
          return null;
        }
        const pageUrl = winRef.getURL() || currentObservedUrl;
        const navChange = isIdentityChanged({
          url: pageUrl,
          docGeneration: winRef.getDocumentGeneration?.() ?? null
        });
        if (navChange) {
          triggerIdentitySwitch(navChange, 'frame-url-or-doc-changed');
          return null;
        }
        let probe: BgFrameProbeResult | null = null;
        try {
          probe = await runWithTimeoutAndAbort(
            () => winRef.executeJavaScript<BgFrameProbeResult>(this.deps.videoFrameProbeScript),
            this.scriptTimeoutMs,
            'bg-frame-probe',
            episodeAbort.signal
          );
        } catch {
          return null;
        }
        if (!probe || !probe.found || winRef.isDestroyed() || sealingStarted || identityLost) {
          return null;
        }
        const postProbeUrl = winRef.getURL() || pageUrl;
        const postProbeDocGen = winRef.getDocumentGeneration?.() ?? null;
        const normalizedMedia = normalizeMediaIdentity(probe.media, postProbeUrl);
        const postProbeChange = isIdentityChanged({
          url: normalizedMedia?.pageUrl || postProbeUrl,
          mediaSrc: normalizedMedia?.src ?? null,
          mediaKey: normalizedMedia?.mediaKey ?? null,
          videoId: normalizedMedia?.videoId ?? null,
          mediaStable: normalizedMedia?.stable,
          docGeneration: postProbeDocGen
        });
        if (postProbeChange) {
          triggerIdentitySwitch(postProbeChange, 'frame-probe-identity-changed');
          return null;
        }
        if (normalizedMedia?.identityConflict === true) {
          triggerIdentitySwitch('media_switch', 'frame-probe-identity-conflict');
          return null;
        }
        const resolvedFrameUrl = normalizedMedia?.pageUrl || postProbeUrl;
        const resolvedFrameMediaKey = normalizedMedia
          ? normalizedMedia.mediaKey
          : (lockedMediaKey ?? undefined);
        const baseMeta = {
          anchorSeconds: Number(probe.currentTime) || 0,
          durationSeconds:
            typeof probe.duration === 'number' && Number.isFinite(probe.duration)
              ? probe.duration
              : null,
          title: winRef.getTitle() || item.title,
          url: resolvedFrameUrl,
          ...(resolvedFrameMediaKey ? { mediaKey: resolvedFrameMediaKey } : {}),
          ...(normalizedMedia?.videoId ? { videoId: normalizedMedia.videoId } : {}),
          ...(normalizedMedia?.src ? { mediaSrc: normalizedMedia.src } : {}),
          ...(normalizedMedia?.identityConflict !== undefined
            ? { identityConflict: normalizedMedia.identityConflict }
            : {}),
          ...(normalizedMedia?.titleVerified !== undefined
            ? { mediaTitleVerified: normalizedMedia.titleVerified }
            : {}),
          ...(normalizedMedia?.titleOwnerId ? { mediaTitleOwnerId: normalizedMedia.titleOwnerId } : {}),
          paused: probe.paused === true,
          ended: probe.ended === true,
          videoWidth: Number(probe.videoWidth) || 0,
          videoHeight: Number(probe.videoHeight) || 0,
          playbackRate: Number(probe.playbackRate) || activeRate,
          seeking: Boolean(probe.seeking),
          readyState: Number(probe.readyState) || 0
        };
        if (probe.ok && typeof probe.dataUrl === 'string') {
          const png = dataUrlToPngBuffer(probe.dataUrl);
          if (png) {
            return { png, captureSource: 'video-canvas', ...baseMeta };
          }
        }
        // Cross-origin tainted or blank frame: Tier-2 video-rect capture ONLY (never whole page!).
        if ((probe.reason === 'tainted' || probe.reason === 'blank') && probe.contentRect) {
          const clamped = clampBgVideoRect(
            probe.contentRect,
            winRef.getContentBounds(),
            winRef.getZoomFactor()
          );
          if (clamped) {
            try {
              const png = await winRef.capturePageRect(clamped, { stayHidden: true });
              if (!winRef.isDestroyed() && !sealingStarted && !identityLost) {
                const postRectUrl = winRef.getURL() || resolvedFrameUrl;
                const postRectDocGen = winRef.getDocumentGeneration?.() ?? null;
                const postRectChange = isIdentityChanged({
                  url: postRectUrl,
                  docGeneration: postRectDocGen
                });
                if (postRectChange) {
                  triggerIdentitySwitch(postRectChange, 'frame-rect-identity-changed');
                  return null;
                }
                // P1-03: re-probe actual DOM media identity after async rect capture.
                // Fail-closed: drop the frame if media identity changed, conflicted, or vanished.
                let postIdentityProbe: BgIdentityCheckResult | null = null;
                try {
                  postIdentityProbe = await runWithTimeoutAndAbort(
                    () => winRef.executeJavaScript<BgIdentityCheckResult>(BG_IDENTITY_CHECK_SCRIPT),
                    this.scriptTimeoutMs,
                    'bg-rect-identity-reprobe',
                    episodeAbort.signal
                  );
                } catch {
                  return null;
                }
                if (winRef.isDestroyed() || sealingStarted || identityLost) return null;
                const postCheckUrl = postIdentityProbe?.url || winRef.getURL() || postRectUrl;
                const postCheckDocGen = winRef.getDocumentGeneration?.() ?? postRectDocGen;
                const postCheckMedia = normalizeMediaIdentity(postIdentityProbe, postCheckUrl);
                const driftReason = detectRectCaptureMediaDrift(
                  {
                    found: true,
                    url: resolvedFrameUrl,
                    mediaKey: normalizedMedia?.mediaKey ?? lockedMediaKey ?? null,
                    videoId: normalizedMedia?.videoId ?? lockedVideoId ?? null,
                    mediaSrc: normalizedMedia?.src ?? lockedMediaIdentity ?? null,
                    mediaStable: normalizedMedia?.stable,
                    generation: postProbeDocGen
                  },
                  {
                    found: postIdentityProbe?.found === true,
                    url: postCheckMedia?.pageUrl || postCheckUrl,
                    mediaKey: postCheckMedia?.mediaKey ?? postIdentityProbe?.mediaKey ?? null,
                    videoId: postCheckMedia?.videoId ?? postIdentityProbe?.videoId ?? null,
                    mediaSrc: postCheckMedia?.src ?? postIdentityProbe?.mediaSrc ?? null,
                    mediaStable: postCheckMedia?.stable ?? postIdentityProbe?.mediaStable,
                    identityConflict:
                      postCheckMedia?.identityConflict === true ||
                      (postIdentityProbe as { identityConflict?: unknown } | null)?.identityConflict === true,
                    generation: postCheckDocGen
                  }
                );
                if (driftReason) {
                  const lockedChange = isIdentityChanged({
                    url: postCheckMedia?.pageUrl || postCheckUrl,
                    mediaSrc: postCheckMedia?.src ?? postIdentityProbe?.mediaSrc ?? null,
                    mediaKey: postCheckMedia?.mediaKey ?? postIdentityProbe?.mediaKey ?? null,
                    videoId: postCheckMedia?.videoId ?? postIdentityProbe?.videoId ?? null,
                    mediaStable: postCheckMedia?.stable ?? postIdentityProbe?.mediaStable,
                    docGeneration: postCheckDocGen
                  });
                  if (lockedChange) {
                    triggerIdentitySwitch(lockedChange, `frame-rect-${driftReason}`);
                  } else if (driftReason === 'post_identity_conflict') {
                    triggerIdentitySwitch('media_switch', 'frame-rect-identity-conflict');
                  } else {
                    this.deps.log?.('bg-prepare-rect-frame-dropped', {
                      taskId,
                      reason: driftReason
                    });
                  }
                  return null;
                }
                const postLockedChange = isIdentityChanged({
                  url: postCheckMedia?.pageUrl || postCheckUrl,
                  mediaSrc: postCheckMedia?.src ?? postIdentityProbe?.mediaSrc ?? null,
                  mediaKey: postCheckMedia?.mediaKey ?? postIdentityProbe?.mediaKey ?? null,
                  videoId: postCheckMedia?.videoId ?? postIdentityProbe?.videoId ?? null,
                  mediaStable: postCheckMedia?.stable ?? postIdentityProbe?.mediaStable,
                  docGeneration: postCheckDocGen
                });
                if (postLockedChange) {
                  triggerIdentitySwitch(postLockedChange, 'frame-rect-locked-identity-changed');
                  return null;
                }
                if (
                  hasMissingLockedIdentity({
                    url: postCheckMedia?.pageUrl || postCheckUrl,
                    mediaSrc: postCheckMedia?.src ?? postIdentityProbe?.mediaSrc ?? null,
                    mediaKey: postCheckMedia?.mediaKey ?? postIdentityProbe?.mediaKey ?? null,
                    mediaStable: postCheckMedia?.stable ?? postIdentityProbe?.mediaStable,
                    docGeneration: postCheckDocGen
                  })
                ) {
                  this.deps.log?.('bg-prepare-rect-frame-dropped', {
                    taskId,
                    reason: 'post_locked_identity_missing'
                  });
                  return null;
                }
                if (png && png.length > 0) {
                  return { png, captureSource: 'video-rect', ...baseMeta };
                }
              }
            } catch (err) {
              this.deps.log?.('bg-prepare-rect-capture-error', {
                taskId,
                message: err instanceof Error ? err.message : String(err)
              });
            }
          }
        }
        // Whole-page viewport fallback strictly disabled for background prepare.
        return null;
      };

      const startInput: StartWebDistillInput = {
        mode: 'auto_capture',
        url: currentObservedUrl,
        title: item.title,
        contentProfile,
        asrMode: 'offline',
        asrProvider: this.deps.getAsrProvider?.(),
        captureAudio: effectiveAudio,
        allowViewportFallback: false,
        durationSeconds: readyProbe.duration ?? undefined,
        ...(lockedMediaKey ? { mediaKey: lockedMediaKey } : {}),
        ...(item.taskId ? { resumeTaskId: item.taskId } : {})
      };
      const started = await this.deps.service.startBackgroundWebSession(startInput, captureBgFrame);
      if (!started.ok || !started.task || !started.captureSessionId) {
        await teardownAndSeal('error', { error: started.error ?? '无法启动后台录制会话' });
        return {
          ok: false,
          taskId,
          reasonCode: 'web_runner_failed',
          reasonText: started.error ?? '无法启动后台录制会话'
        };
      }
      taskId = started.task.id;
      captureSessionId = started.captureSessionId;
      isResumedTask = started.resumed === true || Boolean(item.taskId);
      audioAlreadyComplete = started.audioAlreadyComplete === true;
      hooks?.onTaskBound?.(taskId, captureSessionId);
      unregisterCancelHandle =
        this.deps.service.registerBackgroundCancelHandle?.(
          taskId,
          captureSessionId,
          () => {
            externalCancelled = true;
            muteSafely();
            this.deps.intentRegistry.setIntent(null);
            episodeAbort.abort();
            hooks?.onCancelled?.();
            return runDonePromise;
          }
        ) ?? null;

      // #10: explicitly seek to 0 for brand-new tasks (defeating site auto-resume memory)
      // or to verified continuous audio coverage boundary for resumed tasks, awaiting `seeked`;
      // also verify seeked !== false and measured currentTime stays within tolerance (<= 5s).
      resumeSeek =
        typeof started.resumeSeekSeconds === 'number' &&
        Number.isFinite(started.resumeSeekSeconds) &&
        started.resumeSeekSeconds > 0
          ? started.resumeSeekSeconds
          : 0;
      const prepared = await runWithTimeoutAndAbort(
        () =>
          bgWin!.executeJavaScript<{
            ok?: boolean;
            currentTime?: number;
            seeked?: boolean;
            duration?: number | null;
          }>(
            buildBgPauseAndPrepareScript({
              playbackRate: activeRate,
              seekSeconds: resumeSeek,
              ensureUnmuted: effectiveAudio,
              seekTimeoutMs: this.seekTimeoutMs
            })
          ),
        Math.max(this.scriptTimeoutMs, this.seekTimeoutMs + 1000),
        'bg-seek-and-prepare',
        episodeAbort.signal
      );
      const effectiveSeekDuration =
        typeof prepared?.duration === 'number' &&
        Number.isFinite(prepared.duration) &&
        prepared.duration > 1
          ? prepared.duration
          : readyProbeDuration !== null && readyProbeDuration > 1
            ? readyProbeDuration
            : null;
      const expectedSeek =
        effectiveSeekDuration !== null
          ? Math.max(0, Math.min(effectiveSeekDuration - 0.5, resumeSeek))
          : Math.max(0, resumeSeek);
      const hasValidPreparedTime =
        typeof prepared?.currentTime === 'number' &&
        Number.isFinite(prepared.currentTime) &&
        prepared.currentTime >= 0;
      if (
        prepared?.ok === false ||
        prepared?.seeked === false ||
        !hasValidPreparedTime ||
        Math.abs(prepared.currentTime! - expectedSeek) > SEEK_TOLERANCE_SECONDS
      ) {
        muteSafely();
        const actualText = hasValidPreparedTime ? `${Math.round(prepared.currentTime!)}s` : '未知';
        const seekErrorText = `定位播放起点失败（期望 ${Math.round(expectedSeek)}s，实测 ${actualText}），已暂停防止漏录`;
        await teardownAndSeal('needs_action', {
          note: seekErrorText,
          error: seekErrorText
        });
        return {
          ok: false,
          needsAction: true,
          taskId,
          reasonCode: 'web_runner_failed',
          reasonText: seekErrorText
        };
      }
      const measuredStartSec = prepared.currentTime!;
      chunkVideoStartSec = measuredStartSec;
      lastVideoTimeSec = measuredStartSec;

      if (effectiveAudio) {
        // Register time-bounded, generation-pinned CaptureIntent bound strictly to
        // (recorder, bgWin, targetDocumentGeneration, taskId, sessionId, generation).
        recorderAttachRequested = true;
        const recorderWebContentsId = await this.deps.recorder.getWebContentsId();
        const nowMs = this.now();
        this.deps.intentRegistry.setIntent({
          intentId: `bg-${crypto.randomBytes(8).toString('hex')}`,
          recorderWebContentsId,
          targetWebContentsId: bgWin.webContentsId,
          ...(lockedDocGeneration !== null ? { targetDocumentGeneration: lockedDocGeneration } : {}),
          taskId,
          captureSessionId,
          generation,
          active: true,
          issuedAtMs: nowMs,
          expiresAtMs: nowMs + this.intentTtlMs
        });

        const attach = await this.deps.recorder.start(captureSessionId, {
          audioConstraints: { ...BG_RECORDER_AUDIO_CONSTRAINTS }
        });
        if (!attach.workletReady || attach.trackReadyState !== 'live') {
          await teardownAndSeal('error', { error: '后台音频采集未就绪' });
          return {
            ok: false,
            taskId,
            reasonCode: 'web_runner_failed',
            reasonText: '后台音频采集未就绪'
          };
        }
        recorderStarted = true;
        trackLive = !trackEnded && attach.trackReadyState === 'live';
        if (attach.sampleRate > 0) sampleRate = attach.sampleRate;
        if (this.settleMs > 0) await this.sleepOrAbort(this.settleMs, episodeAbort.signal);

        // #05: Re-check track live + non-aborted + identity intact BEFORE unmuting!
        if (
          trackEnded ||
          !trackLive ||
          identityLost ||
          episodeAbort.signal.aborted ||
          signal.aborted ||
          windowDestroyed ||
          bgWin.isDestroyed()
        ) {
          muteSafely();
          const yielded = Boolean(this.deps.isForegroundSamePlatform?.(item.platformKey));
          await teardownAndSeal(
            identityLost ? 'pause' : yielded ? 'yield' : 'pause',
            {
              note: identityLost
                ? '检测到切课或媒体切换，已封口保留原任务素材'
                : trackEnded
                  ? '采集流中断，已封口保留素材'
                  : yielded
                    ? '前台正在看同站课程，已让行'
                    : undefined,
              splitReason: identityLost ? identitySwitchReason : 'pause'
            }
          );
          return {
            ok: false,
            paused: !trackEnded,
            yielded: !identityLost && !trackEnded && yielded,
            taskId,
            reasonCode: identityLost
              ? 'web_runner_failed'
              : yielded
                ? 'foreground_same_site_yield'
                : trackEnded
                  ? 'web_runner_failed'
                  : 'paused_by_user',
            reasonText: identityLost
              ? '检测到切课或媒体变化，已停止并保护原任务'
              : trackEnded
                ? '后台采集流意外中断'
                : yielded
                  ? '前台正在看同站课程，已让行'
                  : '已暂停，点继续恢复'
          };
        }

        // A0 Iron Law #4: macOS keeps setAudioMuted(true) as double safety belt;
        // non-macOS unmutes ONLY while enableLocalEcho: false capture is active and track is live.
        if (!shouldMuteKeepDuringPlayback(this.platform)) {
          bgWin.setAudioMuted(false);
        }
      } else {
        // #08: captureAudio === false -> stay permanently muted, no displayMedia intent, no recorder.
        muteSafely();
      }

      // #05: Final guard immediately before calling play().
      if (
        (effectiveAudio && (trackEnded || !trackLive)) ||
        identityLost ||
        episodeAbort.signal.aborted ||
        signal.aborted ||
        windowDestroyed ||
        bgWin.isDestroyed()
      ) {
        muteSafely();
        await teardownAndSeal('pause', {
          note: identityLost ? '检测到切课或媒体切换，已封口保留原任务素材' : undefined,
          splitReason: identityLost ? identitySwitchReason : 'pause'
        });
        return {
          ok: false,
          paused: !trackEnded,
          taskId,
          reasonCode: identityLost || trackEnded ? 'web_runner_failed' : 'paused_by_user',
          reasonText: identityLost
            ? '检测到切课或媒体变化，已停止并保护原任务'
            : trackEnded
              ? '后台采集流意外中断'
              : '已暂停，点继续恢复'
        };
      }

      // Explicit video.play() (never toggle!), bounded by hard timeout & abort signal (#06).
      let playRes: { ok: boolean; errorName?: string; errorMessage?: string } | null = null;
      try {
        playRes = await runWithTimeoutAndAbort(
          () =>
            bgWin!.executeJavaScript<{
              ok: boolean;
              errorName?: string;
              errorMessage?: string;
            }>(BG_EXPLICIT_PLAY_SCRIPT),
          this.scriptTimeoutMs,
          'bg-explicit-play',
          episodeAbort.signal
        );
      } catch (err) {
        muteSafely();
        if (trackEnded || identityLost || signal.aborted || windowDestroyed) {
          await teardownAndSeal('pause', {
            note: identityLost ? '检测到切课或媒体切换，已封口保留原任务素材' : undefined,
            splitReason: identityLost ? identitySwitchReason : 'pause'
          });
          return {
            ok: false,
            paused: !trackEnded,
            taskId,
            reasonCode: identityLost || trackEnded ? 'web_runner_failed' : 'paused_by_user',
            reasonText: identityLost
              ? '检测到切课或媒体变化，已停止并保护原任务'
              : trackEnded
                ? '后台采集流意外中断'
                : '已暂停，点继续恢复'
          };
        }
        await teardownAndSeal('error', {
          error: err instanceof Error ? err.message : '视频 play() 超时'
        });
        return {
          ok: false,
          taskId,
          reasonCode: 'web_runner_failed',
          reasonText: '视频 play() 响应超时，已释放后台网页槽'
        };
      }
      if (!playRes?.ok) {
        const isBlocked = playRes?.errorName === 'NotAllowedError';
        await teardownAndSeal('needs_action', {
          error: isBlocked ? '自动播放被拦截 · 在学习台打开' : (playRes?.errorMessage ?? '无法开始播放')
        });
        return {
          ok: false,
          needsAction: true,
          taskId,
          reasonCode: isBlocked ? 'autoplay_blocked' : 'no_video_detected',
          reasonText: isBlocked ? '自动播放被拦截 · 在学习台打开' : '视频无法播放 · 在学习台打开'
        };
      }

      // Monitor playback until ended, abort/yield, track-ended, identity switch, stall, error, or wall-time guard.
      const startedWallMs = this.now();
      let lastProgressWallMs = startedWallMs;
      let lastProgressVideoTime = lastVideoTimeSec;
      let bgSawPlayingOrProgress = false;
      let bgMaxObservedAnchor: number | null = lastVideoTimeSec;
      let bgEndedArmed = false;
      let naturalEnded = false;
      let stalled = false;
      let probeTimedOut = false;
      while (this.now() - startedWallMs < this.maxEpisodeWallMs) {
        if (
          episodeAbort.signal.aborted ||
          signal.aborted ||
          windowDestroyed ||
          bgWin.isDestroyed() ||
          identityLost ||
          chunkWriteFailed
        ) {
          break;
        }
        if (this.deps.isForegroundSamePlatform?.(item.platformKey)) {
          await teardownAndSeal('yield', {
            note: '前台正在看同站课程，已让行',
            splitReason: 'pause'
          });
          return {
            ok: false,
            paused: true,
            yielded: true,
            taskId,
            reasonCode: 'foreground_same_site_yield',
            reasonText: '前台正在看同站课程，已让行'
          };
        }
        let state: BgPageProbeResult | null = null;
        try {
          state = await runWithTimeoutAndAbort(
            () => bgWin!.executeJavaScript<BgPageProbeResult>(BG_PAGE_PROBE_SCRIPT),
            this.scriptTimeoutMs,
            'bg-loop-probe',
            episodeAbort.signal
          );
        } catch {
          if (!episodeAbort.signal.aborted && !signal.aborted && !windowDestroyed && !identityLost) {
            probeTimedOut = true;
          }
          break;
        }
        if (!state) break;

        // #01: Detect cross-document nav / SPA lesson switch / media identity swap mid-playback.
        const midSwitch = isIdentityChanged({
          url: state.url || bgWin.getURL() || null,
          mediaSrc: state.mediaSrc ?? null,
          mediaKey: state.mediaKey ?? null,
          videoId: state.videoId ?? null,
          mediaStable: state.mediaStable,
          docGeneration: bgWin.getDocumentGeneration?.() ?? null
        });
        if (midSwitch) {
          triggerIdentitySwitch(midSwitch, 'monitor-loop-identity-changed');
          break;
        }
        const observedRate =
          typeof state.playbackRate === 'number' && Number.isFinite(state.playbackRate) && state.playbackRate > 0
            ? state.playbackRate
            : activeRate;
        const stepPollMs = this.explicitPollIntervalMs
          ? this.pollIntervalMs
          : computeVideoTimePollMs(observedRate, 500);
        // Evaluate shared single-video boundary BEFORE updating currentObservedUrl or video time.
        const boundary = classifyBoundary(
          {
            mediaKey: lockedMediaKey,
            videoId: readyProbe.videoId ?? null,
            canonicalUrl: lockedLessonUrl,
            mediaSrc: lockedMediaIdentity,
            durationSeconds: readyProbeDuration,
            lastAnchorSeconds: lastVideoTimeSec,
            maxObservedAnchor: bgMaxObservedAnchor,
            sawPlayingOrProgress: bgSawPlayingOrProgress,
            endedArmed: bgEndedArmed,
            effectiveStepSec: (stepPollMs * Math.max(1, observedRate)) / 1000
          },
          {
            found: state.found,
            currentTime: Number.isFinite(state.currentTime) ? state.currentTime : 0,
            durationSeconds: state.duration,
            paused: state.paused === true,
            ended: state.ended === true,
            playbackRate: observedRate,
            mediaKey: state.mediaKey ?? null,
            videoId: state.videoId ?? null,
            canonicalUrl: state.url ? (canonicalizeLessonUrl(state.url) || state.url) : null,
            mediaSrc: normalizeMediaSrcIdentity(state.mediaSrc)
          }
        );
        bgSawPlayingOrProgress = boundary.sawPlayingOrProgress;
        bgEndedArmed = boundary.armedTailGuard;
        bgMaxObservedAnchor = boundary.nextMaxObservedAnchor;
        if (boundary.boundary && boundary.kind === 'confirmed') {
          if (boundary.reason === 'ended' || boundary.reason === 'near_eof') {
            if (boundary.cutoffAnchorSeconds !== null && boundary.cutoffAnchorSeconds > lastVideoTimeSec) {
              lastVideoTimeSec = boundary.cutoffAnchorSeconds;
            }
            naturalEnded = true;
            break;
          }
          triggerIdentitySwitch(
            boundary.reason === 'url_changed' ? 'lesson_switch' : 'media_switch',
            boundary.reason
          );
          break;
        }
        if (state.url) {
          currentObservedUrl = state.url;
        }

        if (Number.isFinite(state.currentTime)) {
          if (state.currentTime > lastVideoTimeSec) {
            lastVideoTimeSec = state.currentTime;
          }
          if (state.currentTime > lastProgressVideoTime + 0.01) {
            lastProgressVideoTime = state.currentTime;
            lastProgressWallMs = this.now();
          }
        }
        const currentHttpStatus = bgWin.getLastMainFrameHttpStatus?.() ?? landedHttpStatus;
        const midIssue = classifyBgPageAccessIssue({ ...state, httpStatus: currentHttpStatus });
        if (midIssue) {
          await teardownAndSeal('needs_action', { error: midIssue.reasonText });
          return {
            ok: false,
            needsAction: true,
            taskId,
            rateLimited: midIssue.rateLimited === true,
            reasonCode: midIssue.reasonCode,
            reasonText: midIssue.reasonText
          };
        }
        if (state.ended) {
          if (typeof state.duration === 'number' && Number.isFinite(state.duration) && state.duration > lastVideoTimeSec) {
            lastVideoTimeSec = state.duration;
          }
          naturalEnded = true;
          break;
        }
        if (!state.found) {
          await teardownAndSeal('needs_action', { error: '播放中视频元素消失 · 在学习台打开' });
          return {
            ok: false,
            needsAction: true,
            taskId,
            reasonCode: 'no_video_detected',
            reasonText: '未检测到可播放视频 · 在学习台打开'
          };
        }
        // #06: Detect stalled playback (currentTime stuck without ending) instead of recording 4h silence.
        if (this.now() - lastProgressWallMs >= this.stallTimeoutMs) {
          stalled = true;
          break;
        }
        await this.sleepOrAbort(stepPollMs, episodeAbort.signal);
      }

      if (naturalEnded) {
        const sealRes = await teardownAndSeal('ended', { splitReason: 'stop' });
        if (sealRes.blockedReason === 'audio_silent') {
          return {
            ok: false,
            needsAction: true,
            taskId: sealRes.task?.id ?? taskId,
            reasonCode: 'audio_silent',
            reasonText: sealRes.blockedText ?? SILENT_AUDIO_REASON_TEXT
          };
        }
        if (sealRes.blockedReason === 'identity_switch' || identityLost) {
          const sw = readIdentitySwitch();
          return {
            ok: false,
            paused: true,
            taskId: sealRes.task?.id ?? taskId,
            reasonCode: 'web_runner_failed',
            reasonText: `检测到${sw.reason === 'media_switch' ? '媒体切换' : '页面切课'}（${sw.detail ?? 'identity'}），已停止并保护原任务`
          };
        }
        if (chunkWriteFailed || (effectiveAudio && !sealRes.tailConfirmed)) {
          return {
            ok: false,
            paused: Boolean(sealRes.task?.interruptedAt),
            taskId: sealRes.task?.id ?? taskId,
            reasonCode: 'web_runner_failed',
            reasonText: chunkWriteError ?? '音频分片落盘失败，已保留已存素材可续录'
          };
        }
        if (!sealRes.ok) {
          return {
            ok: false,
            taskId: sealRes.task?.id ?? taskId,
            reasonCode: 'web_runner_failed',
            reasonText: '本集录制未捕获到有效素材'
          };
        }
        return {
          ok: true,
          taskId: sealRes.task?.id ?? taskId,
          needsOfflineAsr: effectiveAudio && sealRes.needsOfflineAsr
        };
      }

      if (identityLost) {
        const sw = readIdentitySwitch();
        await teardownAndSeal('pause', {
          note: '检测到切课或媒体变化，已立即停止并保护原任务素材',
          splitReason: sw.reason
        });
        return {
          ok: false,
          paused: true,
          taskId,
          reasonCode: 'web_runner_failed',
          reasonText: `检测到${sw.reason === 'media_switch' ? '媒体切换' : '页面切课'}（${sw.detail ?? 'identity'}），已停止并保护原任务`
        };
      }

      if (chunkWriteFailed) {
        await teardownAndSeal('error', {
          error: chunkWriteError ?? '音频分片落盘失败，已保留已存素材可续录',
          splitReason: 'pause'
        });
        return {
          ok: false,
          taskId,
          reasonCode: 'web_runner_failed',
          reasonText: chunkWriteError ?? '音频分片落盘失败，已保留已存素材可续录'
        };
      }

      if (externalCancelled || signal.aborted) {
        const yielded =
          !externalCancelled && Boolean(this.deps.isForegroundSamePlatform?.(item.platformKey));
        await teardownAndSeal(
          externalCancelled ? 'cancel' : yielded ? 'yield' : 'pause',
          {
            note: yielded ? '前台正在看同站课程，已让行' : undefined,
            splitReason: externalCancelled ? 'stop' : 'pause'
          }
        );
        return {
          ok: false,
          paused: !externalCancelled,
          yielded,
          taskId,
          reasonCode: externalCancelled
            ? 'canceled_by_user'
            : yielded
              ? 'foreground_same_site_yield'
              : 'paused_by_user',
          reasonText: externalCancelled
            ? '已取消'
            : yielded
              ? '前台正在看同站课程，已让行'
              : '已暂停，点继续恢复'
        };
      }

      // track-ended, stall, probe timeout, window destroyed, or episode wall-time exceeded.
      await teardownAndSeal('pause', {
        note: trackEnded
          ? '采集流中断，已封口保留素材'
          : stalled
            ? '视频播放卡住超过阈值，已封口保留素材'
            : probeTimedOut
              ? '页面探针超时，已封口保留素材'
              : '后台录制中断，已封口保留素材',
        splitReason: 'stop'
      });
      return {
        ok: false,
        paused: !trackEnded,
        taskId,
        reasonCode: 'web_runner_failed',
        reasonText: trackEnded
          ? '后台采集流意外中断'
          : stalled
            ? '视频播放长时间未前进，已自动停止并保留素材'
            : probeTimedOut
              ? '页面探针响应超时，已释放后台网页槽'
              : '后台录制超时中断'
      };
    } catch (err) {
      if (identityLost) {
        const sw = readIdentitySwitch();
        await teardownAndSeal('pause', {
          note: '检测到切课或媒体变化，已立即停止并保护原任务素材',
          splitReason: sw.reason
        });
        return {
          ok: false,
          paused: true,
          taskId,
          reasonCode: 'web_runner_failed',
          reasonText: `检测到${sw.reason === 'media_switch' ? '媒体切换' : '页面切课'}（${sw.detail ?? 'identity'}），已停止并保护原任务`
        };
      }
      await teardownAndSeal('error', {
        error: err instanceof Error ? err.message : String(err)
      });
      return {
        ok: false,
        taskId,
        reasonCode: 'web_runner_failed',
        reasonText: err instanceof Error ? err.message : String(err)
      };
    } finally {
      signal.removeEventListener('abort', onExternalAbort);
      detachNavListener?.();
      detachNavListener = null;
      if (this.activeEpisodeAbort === episodeAbort) {
        this.activeEpisodeAbort = null;
        this.activeEpisodePlatform = null;
      }
      this.deps.intentRegistry.setIntent(null);
      unregisterCancelHandle?.();
      unregisterCancelHandle = null;
      resolveRunDone();
      if (bgWin) {
        try {
          bgWin.destroy();
        } catch {
          // ignore
        }
      }
    }
  }
}
