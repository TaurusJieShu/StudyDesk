import { classifyBoundary, type SharedUserSeekTracker } from '../shared/captureBoundary';
import type { PlaybackState } from '../shared/ipc';
import type { DistillContentPresetId } from '../shared/distillPolicy';
import { detectMediaSwitch, type MediaIdentity } from '../shared/mediaIdentity';
import type { AsrProvider } from '../shared/settings';
import { sanitizeUserErrorSummary } from '../shared/sanitizeError';
import {
  computePreSampleTargetSeconds,
  isTaskAwaitingStrategy,
  type DistillTask,
  type DistillTaskActionResult,
  type PreSampleStrategy,
  type SceneSensitivity,
  type StartWebDistillInput,
  type UpdateDistillTaskInput,
  type WebDistillDetectionMode
} from '../shared/tasks';
import { isSameLessonUrl } from '../shared/url';
import { redactUrlsForLog, sanitizeSourceDisplayTitle } from '../shared/urlPrivacy';
import type { WebOpCommand, WebOpResult } from '../shared/webOps';

export interface ForegroundControlSnapshot {
  active: boolean;
  output_muted: boolean;
  playback_rate: number;
  paused: boolean;
  ended: boolean;
  auto_finalize_on_ended: boolean;
  auto_run_offline_asr: boolean;
}

export interface ForegroundDistillStartOptions {
  url: string;
  title?: string;
  course?: string;
  lesson?: string;
  contentProfile?: DistillContentPresetId;
  contentUseAdvanced?: boolean;
  detectionMode?: WebDistillDetectionMode;
  sensitivity?: SceneSensitivity;
  intervalSeconds?: number;
  captureAudio?: boolean;
  asrMode?: 'realtime' | 'offline';
  asrProvider?: AsrProvider;
  outputMuted?: boolean;
  playbackRate?: number;
  autoPlay?: boolean;
  autoFinalizeOnEnded?: boolean;
  autoRunOfflineAsr?: boolean;
  allowViewportFallback?: boolean;
  maxFrames?: number;
  resumeTaskId?: string;
  /** When true, sample only the opening preview window and pause in `awaiting_strategy`. */
  preSample?: boolean;
  /** Internal: continue an existing pre-sampled `auto_capture` task from 0s with new strategy. */
  continueFromPreSampleTaskId?: string;
}

export interface ForegroundDistillStartResult {
  ok: true;
  reused: boolean;
  task: DistillTask;
  foreground_control: ForegroundControlSnapshot;
}

export interface ForegroundControlActionInput {
  action: 'update' | 'play' | 'pause' | 'stop' | 'finish_preparation';
  taskId?: string;
  outputMuted?: boolean;
  playbackRate?: number;
  autoFinalizeOnEnded?: boolean;
  autoRunOfflineAsr?: boolean;
}

export interface ForegroundControlActionResult {
  ok: true;
  action: ForegroundControlActionInput['action'];
  task_id: string;
  stopped?: boolean;
  finalizing?: boolean;
  already_stopped?: boolean;
  phase?: string;
  allowed_actions?: string[];
  offline_asr_triggered?: boolean;
  tail_confirmed?: boolean;
  warnings?: string[];
  task?: DistillTask | null;
  foreground_control?: ForegroundControlSnapshot | null;
}

export interface ForegroundCaptureLifecycle {
  kind: 'none' | 'foreground' | 'background' | 'offline_asr' | 'split' | 'task';
  taskId: string | null;
  captureSessionId: string | null;
  generation: number;
  phase: string;
  acceptingFrames: boolean;
  acceptingAudio: boolean;
  stopReason: string | null;
  tailConfirmed: boolean | null;
  allowedActions: string[];
}

export interface ForegroundDistillServiceLike {
  getAutoCaptureState(): {
    active: boolean;
    taskId: string | null;
    sourceUrl?: string;
    pageUrl?: string | null;
    mediaKey?: string | null;
    captureAudio?: boolean;
    captureSessionId?: string;
    asrMode?: 'realtime' | 'offline';
    suspendedForLessonSwitch?: boolean;
    pendingAudioChunks?: number;
    failedAudioChunks?: number;
    preSample?: boolean;
    preSampleTargetSeconds?: number | null;
  };
  startWebDistill(
    input: StartWebDistillInput,
    captureFrame?: (options?: { allowViewportFallback?: boolean }) => Promise<unknown>
  ): Promise<DistillTaskActionResult>;
  stopWebDistill(options?: {
    expectedTaskId?: string;
    expectedCaptureSessionId?: string;
    tailUnconfirmedWarning?: string;
    stopReason?: string;
  }): Promise<{ ok: boolean; stoppedTaskId: string | null }>;
  finalizePreSampleSession?(options?: {
    expectedTaskId?: string;
    expectedCaptureSessionId?: string;
    stopReason?: string;
    capturedSeconds?: number | null;
  }): Promise<{
    ok: boolean;
    taskId: string | null;
    awaitingStrategy: boolean;
    transcriptReady: boolean;
    transcriptError: string | null;
    frameCount: number;
  }>;
  freezeSessionWrites?(
    taskId: string,
    captureSessionId?: string | null,
    options?: { cutoffAnchorSeconds?: number | null }
  ): boolean;
  getCaptureLifecycle?(taskId?: string): ForegroundCaptureLifecycle;
  cancelTask?(taskId: string): DistillTaskActionResult;
  runOfflineAsr?(taskId: string): Promise<DistillTaskActionResult>;
  finishInterruptedPreparation?(
    taskId: string,
    options?: { asyncOfflineAsr?: boolean }
  ): Promise<DistillTaskActionResult & { offlineAsrTriggered?: boolean }>;
}

export interface ForegroundDistillTaskStoreLike {
  getTask(id: string): DistillTask | null;
  listAudioChunks?(
    taskId: string,
    filter?: { statuses?: string[] }
  ): Array<{ status?: string; error?: string | null }>;
  updateTask?(input: UpdateDistillTaskInput): DistillTask | null;
}

export interface ForegroundDistillControllerDeps {
  getService(): ForegroundDistillServiceLike | null;
  getTaskStore(): ForegroundDistillTaskStoreLike | null;
  isQuitting?(): boolean;
  isCourseViewVisible(): boolean;
  ensureWorkbench(timeoutMs?: number): Promise<{ ok: boolean; reason?: string; error?: string }>;
  navigateCourse(url: string, options?: { timeoutMs?: number }): Promise<{ ok: boolean; error?: string }>;
  getCurrentCourseUrl(): string;
  claimStartSeq?(): number | null;
  isStartSeqCurrent?(seq: number): boolean;
  probePlayback(timeoutMs?: number): Promise<PlaybackState | null>;
  getPlaybackSnapshot?(): PlaybackState | null;
  runWebOp(command: WebOpCommand): Promise<WebOpResult>;
  /** Optional exact seek-to-0s hook (wired to Lane 2C exact seek during integration). */
  seekToStart?(options?: {
    expectedMediaKey?: string;
    timeoutMs?: number;
  }): Promise<{ ok: boolean; error?: string; code?: string; actualTime?: number; mediaKey?: string | null }>;
  /** Shared user-seek intent tracker across poll, controller, and frame capture (P2-01). */
  userSeekTracker?: SharedUserSeekTracker;
  setOutputMuted(muted: boolean): boolean;
  getOutputMuted(): boolean;
  getPlaybackRate?(): number;
  captureCourseFrame(options?: { allowViewportFallback?: boolean }): Promise<unknown>;
  requestAudioFlush(
    taskId: string,
    reason: 'stop',
    options?: { captureSessionId?: string }
  ): Promise<{ ok: boolean; timedOut?: boolean }>;
  waitForDrain(
    taskId: string,
    timeoutMs?: number
  ): Promise<{ drained: boolean; timedOut: boolean; pendingChunks: number }>;
  observeMediaProbe?(media: unknown, playback: PlaybackState, source: 'start' | 'poll'): Promise<void>;
  notifyManualStop?(payload: {
    url: string;
    mediaKey?: string | null;
    videoId?: string | null;
    stopped: boolean;
  }): void;
  notifyStateChanged?(): void;
  onTasksChanged?(taskId: string): void;
  toast?(tone: 'info' | 'success' | 'error', text: string): void;
  log?(type: string, data?: object): void;
  sameLessonUrl?(a: string, b: string): boolean;
  isGenericTitle?(title: string): boolean;
  normalizeTitle?(raw: unknown): string | null;
  sleep?(ms: number): Promise<void>;
  now?(): number;
  startDeadlineMs?: number;
  workbenchVisibleTimeoutMs?: number;
  videoReadyTimeoutMs?: number;
  pollIntervalMs?: number;
  drainTimeoutMs?: number;
}

export class ForegroundDistillError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: {
      hint?: string;
      task_id?: string;
      phase?: string;
      allowed_actions?: string[];
    } = {}
  ) {
    super(message);
    this.name = 'ForegroundDistillError';
  }
}

interface ManagedForegroundSession {
  generation: number;
  taskId: string;
  captureSessionId: string | null;
  sourceUrl: string;
  pageUrl: string;
  mediaKey: string | null;
  videoId: string | null;
  mediaSrc: string | null;
  durationSeconds: number | null;
  lastAnchorSeconds: number | null;
  maxObservedAnchor: number | null;
  endedArmed: boolean;
  acceptingMedia: boolean;
  asrMode: 'realtime' | 'offline';
  autoFinalizeOnEnded: boolean;
  autoRunOfflineAsr: boolean;
  outputMuted: boolean;
  playbackRate: number;
  allowViewportFallback: boolean;
  sawPlayingOrProgress: boolean;
  lastEnded: boolean;
  pendingUserSeek?: boolean;
  asrTriggered: boolean;
  startSeq: number | null;
  finalizePromise: Promise<{
    ok: boolean;
    stoppedTaskId: string | null;
    offlineAsrTriggered: boolean;
    tailConfirmed: boolean;
    warnings: string[];
  }> | null;
  finalizeDone: boolean;
  explicitRunOfflineAsr: boolean;
  explicitForceAsr: boolean;
  preSample?: boolean;
  preSampleTargetSeconds?: number | null;
  preSampleFinalizePromise?: Promise<{
    ok: boolean;
    stoppedTaskId: string | null;
    awaitingStrategy: boolean;
    transcriptReady: boolean;
    transcriptError: string | null;
    frameCount: number;
    tailConfirmed: boolean;
    warnings: string[];
  }> | null;
}

export const FOREGROUND_TAIL_CONFIRM_TIMEOUT_TEXT =
  '尾音确认超时，最后数秒音频可能仍在传输或尚未确认落盘，可在待蒸馏抽屉核对或补录';

interface StartMediaBinding {
  key: string | null;
  media: MediaIdentity | null;
}

const DEFAULT_START_DEADLINE_MS = 25_000;
const DEFAULT_WORKBENCH_TIMEOUT_MS = 5000;
const DEFAULT_VIDEO_READY_TIMEOUT_MS = 8000;
const DEFAULT_REPROBE_TIMEOUT_MS = 2000;
const DEFAULT_POLL_INTERVAL_MS = 200;
const DEFAULT_DRAIN_TIMEOUT_MS = 4000;

function extractMediaIdentityKey(playback: PlaybackState | null | undefined): string | null {
  if (!playback || playback.found !== true) return null;
  const key = (playback.mediaKey ?? playback.media?.mediaKey ?? '').trim();
  return key || null;
}

function isReliableMediaKey(playback: PlaybackState | null | undefined): boolean {
  const key = extractMediaIdentityKey(playback);
  if (!key) return false;
  const media = playback?.media;
  if (!media) return true;
  if (media.stable === true || Boolean((media.videoId ?? '').trim())) return true;
  if (Boolean((media.src ?? '').trim())) return true;
  if (
    typeof media.durationSeconds === 'number' &&
    Number.isFinite(media.durationSeconds) &&
    media.durationSeconds > 0
  ) {
    return true;
  }
  if (
    typeof playback?.duration === 'number' &&
    Number.isFinite(playback.duration) &&
    playback.duration > 0
  ) {
    return true;
  }
  return false;
}

export const PRE_SAMPLE_SEEK_TO_START_TOLERANCE_SECONDS = 0.15;

function isMediaIdentityMismatch(
  boundKey: string,
  boundMedia: MediaIdentity | null,
  probe: PlaybackState
): boolean {
  if (probe.media?.identityConflict === true) return true;
  const probeKey = extractMediaIdentityKey(probe);
  if (probe.media?.isFeedEntry === true && !probeKey) return true;
  if (!probeKey || probeKey === boundKey) return false;
  if (boundMedia && probe.media) {
    if (boundMedia.stable === true && probe.media.stable === true) return true;
    const sameSrcOrMissing =
      !boundMedia.src || !probe.media.src || boundMedia.src === probe.media.src;
    if (sameSrcOrMissing) {
      const decision = detectMediaSwitch(
        { ...boundMedia, mediaKey: boundKey },
        { ...probe.media, mediaKey: probeKey }
      );
      if (!decision.switch && (decision.reason === 'metadata' || decision.reason === 'live_growth')) {
        return false;
      }
    }
  }
  return true;
}
const GENERIC_TITLES = new Set([
  'bilibili',
  '哔哩哔哩',
  'douyin',
  '抖音',
  'youtube',
  'study',
  '课程',
  '视频',
  'web 自动蒸馏',
  '网页课程自动蒸馏'
]);

function clampRate(rate: number): number {
  return Math.round(Math.min(4, Math.max(0.25, rate)) * 100) / 100;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizeMessage(raw: unknown, fallback: string, max = 240): string {
  const text = raw instanceof Error ? raw.message : String(raw ?? '');
  return sanitizeUserErrorSummary(redactUrlsForLog(text), max) || fallback;
}

function readAutoCaptureStrict(service: ForegroundDistillServiceLike): ReturnType<
  ForegroundDistillServiceLike['getAutoCaptureState']
> {
  try {
    return service.getAutoCaptureState();
  } catch (error) {
    const detail = sanitizeMessage(error, '采集会话状态暂不可读');
    throw new ForegroundDistillError(
      503,
      'SESSION_STATE_UNAVAILABLE',
      `无法读取当前采集会话状态：${detail}`,
      { hint: '请稍后重试或调用 get_task 查看持久化任务状态' }
    );
  }
}

function safeLifecycle(
  service: ForegroundDistillServiceLike,
  taskId?: string
): ForegroundCaptureLifecycle | null {
  try {
    return service.getCaptureLifecycle?.(taskId) ?? null;
  } catch {
    return null;
  }
}

export class ForegroundDistillController {
  private managed: ManagedForegroundSession | null = null;
  private lastFinalizedTask: { taskId: string; captureSessionId: string | null } | null = null;
  private generation = 0;
  private startInFlight = false;
  private readonly sameLessonUrl: (a: string, b: string) => boolean;
  private readonly isGenericTitle: (title: string) => boolean;
  private readonly normalizeTitle: (raw: unknown) => string | null;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly startDeadlineMs: number;
  private readonly workbenchVisibleTimeoutMs: number;
  private readonly videoReadyTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly drainTimeoutMs: number;

  constructor(private readonly deps: ForegroundDistillControllerDeps) {
    this.sameLessonUrl = deps.sameLessonUrl ?? isSameLessonUrl;
    this.isGenericTitle =
      deps.isGenericTitle ?? ((title) => GENERIC_TITLES.has(title.trim().toLowerCase()));
    this.normalizeTitle =
      deps.normalizeTitle ??
      ((raw) => {
        if (typeof raw !== 'string') return null;
        const trimmed = raw.trim();
        return trimmed ? sanitizeSourceDisplayTitle(trimmed) : null;
      });
    this.sleep = deps.sleep ?? defaultSleep;
    this.now = deps.now ?? (() => Date.now());
    this.startDeadlineMs = deps.startDeadlineMs ?? DEFAULT_START_DEADLINE_MS;
    this.workbenchVisibleTimeoutMs =
      deps.workbenchVisibleTimeoutMs ?? DEFAULT_WORKBENCH_TIMEOUT_MS;
    this.videoReadyTimeoutMs = deps.videoReadyTimeoutMs ?? DEFAULT_VIDEO_READY_TIMEOUT_MS;
    this.pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.drainTimeoutMs = deps.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
  }

  private requireService(): ForegroundDistillServiceLike {
    const service = this.deps.getService();
    if (!service) {
      throw new ForegroundDistillError(503, 'FEATURE_UNAVAILABLE', 'video-distill 插件尚未就绪');
    }
    return service;
  }

  private activeSessionFor(service: ForegroundDistillServiceLike): {
    active: boolean;
    taskId: string | null;
    sourceUrl?: string;
    pageUrl?: string | null;
    mediaKey?: string | null;
    captureAudio?: boolean;
    captureSessionId?: string;
    asrMode?: 'realtime' | 'offline';
    suspendedForLessonSwitch?: boolean;
    pendingAudioChunks?: number;
    failedAudioChunks?: number;
    preSample?: boolean;
    preSampleTargetSeconds?: number | null;
  } {
    return readAutoCaptureStrict(service);
  }

  private matchesSessionIdentity(
    managed: ManagedForegroundSession,
    active: ReturnType<ForegroundDistillServiceLike['getAutoCaptureState']>
  ): boolean {
    if (managed.taskId !== active.taskId) return false;
    const activeSessionId = active.captureSessionId?.trim() || null;
    if (managed.captureSessionId !== activeSessionId) return false;
    return true;
  }

  private isSessionBoundToCurrentPage(
    session: ManagedForegroundSession,
    active: ReturnType<ForegroundDistillServiceLike['getAutoCaptureState']>,
    playback: PlaybackState | null,
    strictCurrentUrl: boolean
  ): boolean {
    if (active.suspendedForLessonSwitch === true) return false;
    const boundUrl =
      (active.pageUrl ?? '').trim() ||
      (active.sourceUrl ?? '').trim() ||
      session.pageUrl ||
      session.sourceUrl;
    const currentUrl = (this.deps.getCurrentCourseUrl() ?? '').trim();
    const sampleUrl = (playback?.media?.pageUrl ?? '').trim();
    if (boundUrl) {
      if (sampleUrl && !this.sameLessonUrl(sampleUrl, boundUrl)) return false;
      if (currentUrl && (strictCurrentUrl || sampleUrl) && !this.sameLessonUrl(currentUrl, boundUrl)) {
        return false;
      }
      if (!sampleUrl && currentUrl && !this.sameLessonUrl(currentUrl, boundUrl)) return false;
    }
    const boundMediaKey = (active.mediaKey ?? session.mediaKey ?? '').trim();
    const sampleMediaKey = (playback?.mediaKey ?? playback?.media?.mediaKey ?? '').trim();
    if (boundMediaKey && sampleMediaKey && boundMediaKey !== sampleMediaKey) return false;
    if (playback?.media?.identityConflict === true) return false;
    if (playback?.media?.isFeedEntry === true && boundMediaKey && !sampleMediaKey) return false;
    return true;
  }

  private ensureManagedSession(
    taskId: string,
    active: ReturnType<ForegroundDistillServiceLike['getAutoCaptureState']>
  ): ManagedForegroundSession {
    if (
      this.managed &&
      !this.managed.finalizeDone &&
      this.matchesSessionIdentity(this.managed, active)
    ) {
      return this.managed;
    }
    const task = this.deps.getTaskStore()?.getTask(taskId) ?? null;
    const rawPlayback = this.deps.getPlaybackSnapshot?.() ?? null;
    const boundUrl = (active.pageUrl ?? active.sourceUrl ?? task?.sourceUrl ?? '').trim();
    const boundMediaKey = (active.mediaKey ?? task?.mediaKey ?? '').trim() || null;
    const sampleUrl = (rawPlayback?.media?.pageUrl ?? this.deps.getCurrentCourseUrl() ?? '').trim();
    const sampleMediaKey = (rawPlayback?.mediaKey ?? rawPlayback?.media?.mediaKey ?? '').trim();
    const playbackMatches =
      active.suspendedForLessonSwitch !== true &&
      (!boundUrl || !sampleUrl || this.sameLessonUrl(sampleUrl, boundUrl)) &&
      (!boundMediaKey || !sampleMediaKey || boundMediaKey === sampleMediaKey);
    const playback = playbackMatches ? rawPlayback : null;
    const asrMode: 'realtime' | 'offline' =
      task?.asrMode === 'offline' || task?.asrMode === 'realtime'
        ? task.asrMode
        : active.asrMode === 'offline' || active.asrMode === 'realtime'
          ? active.asrMode
          : 'realtime';
    const captureSessionId = active.captureSessionId?.trim() || null;
    const session: ManagedForegroundSession = {
      generation: ++this.generation,
      taskId,
      captureSessionId,
      sourceUrl: active.sourceUrl ?? task?.sourceUrl ?? '',
      pageUrl: active.pageUrl ?? active.sourceUrl ?? task?.sourceUrl ?? '',
      mediaKey: boundMediaKey,
      videoId: playback?.videoId ?? playback?.media?.videoId ?? null,
      mediaSrc: playback?.media?.src ?? null,
      durationSeconds:
        typeof playback?.duration === 'number' && Number.isFinite(playback.duration) && playback.duration > 0
          ? playback.duration
          : task?.durationSeconds ?? null,
      lastAnchorSeconds:
        typeof playback?.currentTime === 'number' && Number.isFinite(playback.currentTime)
          ? Math.max(0, playback.currentTime)
          : null,
      maxObservedAnchor:
        typeof playback?.currentTime === 'number' && Number.isFinite(playback.currentTime)
          ? Math.max(0, playback.currentTime)
          : null,
      endedArmed: false,
      acceptingMedia: true,
      asrMode,
      autoFinalizeOnEnded: false,
      autoRunOfflineAsr: false,
      outputMuted: this.deps.getOutputMuted(),
      playbackRate: playback?.playbackRate ?? this.deps.getPlaybackRate?.() ?? 1,
      allowViewportFallback: false,
      sawPlayingOrProgress: Boolean(playback?.found && (!playback.paused || playback.currentTime > 0)),
      lastEnded: Boolean(playback?.found && playback.ended === true),
      pendingUserSeek: Boolean(playback?.found && playback.seeking === true),
      asrTriggered: false,
      startSeq: null,
      finalizePromise: null,
      finalizeDone: false,
      explicitRunOfflineAsr: false,
      explicitForceAsr: false,
      preSample: active.preSample === true || task?.preview?.phase === 'sampling',
      preSampleTargetSeconds:
        active.preSampleTargetSeconds ??
        task?.preview?.targetSeconds ??
        (active.preSample === true
          ? computePreSampleTargetSeconds(task?.durationSeconds ?? playback?.duration ?? null)
          : null),
      preSampleFinalizePromise: null
    };
    this.managed = session;
    return session;
  }

  private buildSnapshot(
    taskId: string,
    playbackOverride?: PlaybackState | null
  ): ForegroundControlSnapshot | null {
    const service = this.deps.getService();
    if (!service) return null;
    const active = this.activeSessionFor(service);
    if (!active.active || active.taskId !== taskId) return null;
    const managed =
      this.managed &&
      !this.managed.finalizeDone &&
      this.matchesSessionIdentity(this.managed, active)
        ? this.managed
        : null;
    const candidatePlayback = playbackOverride ?? this.deps.getPlaybackSnapshot?.() ?? null;
    const playbackMatches =
      candidatePlayback && managed
        ? this.isSessionBoundToCurrentPage(managed, active, candidatePlayback, true)
        : active.suspendedForLessonSwitch !== true;
    const playback = playbackMatches ? candidatePlayback : null;
    const playbackRate =
      playback && typeof playback.playbackRate === 'number' && Number.isFinite(playback.playbackRate) && playback.playbackRate > 0
        ? playback.playbackRate
        : managed?.playbackRate ?? this.deps.getPlaybackRate?.() ?? 1;
    return {
      active: true,
      output_muted: this.deps.getOutputMuted(),
      playback_rate: playbackRate,
      paused: playback ? playback.paused !== false : true,
      ended: playback ? playback.ended === true : false,
      auto_finalize_on_ended: managed?.autoFinalizeOnEnded ?? false,
      auto_run_offline_asr: managed?.autoRunOfflineAsr ?? false
    };
  }

  getSnapshot(taskId: string): ForegroundControlSnapshot | null {
    return this.buildSnapshot(taskId);
  }

  clearIfTask(taskId: string | null | undefined, captureSessionId?: string | null): void {
    if (!taskId || !this.managed) return;
    if (this.managed.taskId !== taskId || this.managed.finalizePromise) return;
    const expectedSessionId = captureSessionId?.trim() || null;
    if (expectedSessionId && this.managed.captureSessionId && this.managed.captureSessionId !== expectedSessionId) {
      return;
    }
    this.managed = null;
  }

  private assertWithinDeadline(deadlineAt: number, stage: string): void {
    if (this.now() >= deadlineAt) {
      throw new ForegroundDistillError(
        504,
        'START_TIMEOUT',
        `启动前台蒸馏超时（${stage}），已中止且未起播或创建采集会话`,
        { hint: '请确认页面可在内置浏览器正常打开后重试' }
      );
    }
  }

  private async raceWithDeadline<T>(
    promise: Promise<T>,
    deadlineAt: number,
    stage: string
  ): Promise<T> {
    const remaining = deadlineAt - this.now();
    if (remaining <= 0) {
      void promise.catch(() => undefined);
      throw new ForegroundDistillError(
        504,
        'START_TIMEOUT',
        `启动前台蒸馏超时（${stage}），已中止且未起播或创建采集会话`,
        { hint: '请确认页面可在内置浏览器正常打开后重试' }
      );
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    void promise.catch(() => undefined);
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(
              new ForegroundDistillError(
                504,
                'START_TIMEOUT',
                `启动前台蒸馏超时（${stage}），已中止且未起播或创建采集会话`,
                { hint: '请确认页面可在内置浏览器正常打开后重试' }
              )
            );
          }, remaining);
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private assertStartStillBound(
    expectedSeq: number | null,
    targetUrl: string,
    service: ForegroundDistillServiceLike,
    deadlineAt: number,
    stage: string,
    options: { checkUrl?: boolean } = {}
  ): void {
    this.assertWithinDeadline(deadlineAt, stage);
    const activeNow = this.activeSessionFor(service);
    if (activeNow.active && activeNow.taskId) {
      throw new ForegroundDistillError(
        409,
        'TASK_BUSY',
        '前台内置浏览器正在采集另一节课程，请先停止当前会话后再启动新课',
        { task_id: activeNow.taskId }
      );
    }
    if (expectedSeq !== null && this.deps.isStartSeqCurrent && !this.deps.isStartSeqCurrent(expectedSeq)) {
      throw new ForegroundDistillError(
        409,
        'NAVIGATION_CHANGED',
        '启动等待期间页面已切换或被更新的启动请求取代，已中止且未起播或挂接媒体'
      );
    }
    if (options.checkUrl) {
      const currentUrl = (this.deps.getCurrentCourseUrl() ?? '').trim();
      if (currentUrl && !this.sameLessonUrl(currentUrl, targetUrl)) {
        throw new ForegroundDistillError(
          409,
          'NAVIGATION_CHANGED',
          '启动等待期间课程页面已切换到其他链接，已中止且未挂接异课媒体'
        );
      }
    }
  }

  private async waitForCourseViewVisible(deadlineAt: number): Promise<boolean> {
    if (this.deps.isCourseViewVisible()) return true;
    const budget = Math.max(0, Math.min(this.workbenchVisibleTimeoutMs, deadlineAt - this.now()));
    const deadline = this.now() + budget;
    while (this.now() < deadline) {
      await this.sleep(Math.min(this.pollIntervalMs, Math.max(10, deadline - this.now())));
      if (this.deps.isCourseViewVisible()) return true;
    }
    return this.deps.isCourseViewVisible();
  }

  private bindOrAssertStartMedia(
    binding: StartMediaBinding,
    probe: PlaybackState | null | undefined,
    targetUrl: string,
    stage: string
  ): void {
    if (!probe?.found) return;
    if (probe.media?.identityConflict === true) {
      throw new ForegroundDistillError(
        409,
        'NAVIGATION_CHANGED',
        `当前视频媒体身份存在冲突（URL 与 DOM 视频不一致，${stage}），已中止启动`
      );
    }
    const probeUrl = (probe.media?.pageUrl ?? '').trim();
    if (probeUrl && !this.sameLessonUrl(probeUrl, targetUrl)) {
      throw new ForegroundDistillError(
        409,
        'NAVIGATION_CHANGED',
        `探测到的视频页面与目标课程不一致（${stage}），已中止启动`
      );
    }
    const probeKey = extractMediaIdentityKey(probe);
    if (!binding.key) {
      if (isReliableMediaKey(probe) && probeKey) {
        binding.key = probeKey;
        binding.media = probe.media ? { ...probe.media } : null;
      }
      return;
    }
    if (isMediaIdentityMismatch(binding.key, binding.media, probe)) {
      throw new ForegroundDistillError(
        409,
        'NAVIGATION_CHANGED',
        `启动等待期间当前视频已切换为其他媒体（${stage}），已中止启动`
      );
    }
    if (probeKey && probeKey !== binding.key && probe.media && binding.media) {
      binding.key = probeKey;
      binding.media = { ...probe.media };
    }
  }

  private async assertSessionControlsCurrentPlayer(
    session: ManagedForegroundSession,
    active: ReturnType<ForegroundDistillServiceLike['getAutoCaptureState']>,
    actionLabel: string
  ): Promise<{
    expectedMediaKey: string | undefined;
    freshProbe: PlaybackState | null;
  }> {
    const service = this.requireService();
    const cachedPlayback = this.deps.getPlaybackSnapshot?.() ?? null;
    if (!this.isSessionBoundToCurrentPage(session, active, cachedPlayback, true)) {
      throw new ForegroundDistillError(
        409,
        'TASK_MISMATCH',
        `目标任务已被切课挂起或当前页面非目标课程，拒绝${actionLabel}`,
        { task_id: session.taskId }
      );
    }
    const freshProbe = await this.deps.probePlayback(700).catch(() => null);
    const activeAfter = this.activeSessionFor(service);
    if (!activeAfter.active || !activeAfter.taskId) {
      throw new ForegroundDistillError(
        409,
        'NO_ACTIVE_SESSION',
        '当前没有活跃的前台内置浏览器蒸馏会话'
      );
    }
    if (!this.matchesSessionIdentity(session, activeAfter)) {
      throw new ForegroundDistillError(
        409,
        'TASK_MISMATCH',
        `目标任务已被其他会话取代，拒绝${actionLabel}`,
        { task_id: activeAfter.taskId }
      );
    }
    const boundMediaKey = (activeAfter.mediaKey ?? session.mediaKey ?? '').trim();
    if (!this.isSessionBoundToCurrentPage(session, activeAfter, freshProbe, true)) {
      throw new ForegroundDistillError(
        409,
        'TASK_MISMATCH',
        `目标任务已被切课挂起或当前页面已切换为其他视频，拒绝${actionLabel}`,
        { task_id: session.taskId }
      );
    }
    if (boundMediaKey) {
      if (freshProbe?.found) {
        const freshKey = extractMediaIdentityKey(freshProbe);
        if (!freshKey || isMediaIdentityMismatch(boundMediaKey, null, freshProbe)) {
          throw new ForegroundDistillError(
            409,
            'TASK_MISMATCH',
            `当前页面视频媒体身份与目标任务不一致，拒绝${actionLabel}`,
            { task_id: session.taskId }
          );
        }
      } else if (!freshProbe) {
        throw new ForegroundDistillError(
          409,
          'TASK_MISMATCH',
          `无法确认当前页面视频媒体身份，拒绝${actionLabel}`,
          { task_id: session.taskId }
        );
      }
    }
    return {
      expectedMediaKey: boundMediaKey || undefined,
      freshProbe
    };
  }

  private async waitForVideoReady(
    deadlineAt: number,
    expectedSeq: number | null,
    targetUrl: string,
    service: ForegroundDistillServiceLike,
    binding: StartMediaBinding
  ): Promise<PlaybackState | null> {
    const budget = Math.max(0, Math.min(this.videoReadyTimeoutMs, deadlineAt - this.now()));
    const deadline = this.now() + budget;
    let fallbackReady1: PlaybackState | null = null;
    while (true) {
      this.assertStartStillBound(expectedSeq, targetUrl, service, deadlineAt, '等待视频就绪', {
        checkUrl: true
      });
      const probeTimeout = Math.max(1, Math.min(1000, deadlineAt - this.now()));
      let probe: PlaybackState | null = null;
      try {
        probe = await this.raceWithDeadline(
          this.deps.probePlayback(probeTimeout),
          deadlineAt,
          '探测视频状态'
        );
      } catch (error) {
        if (error instanceof ForegroundDistillError) throw error;
        probe = null;
      }
      this.assertStartStillBound(expectedSeq, targetUrl, service, deadlineAt, '探测视频后', {
        checkUrl: true
      });
      if (probe?.found) {
        this.bindOrAssertStartMedia(binding, probe, targetUrl, '等待视频就绪');
        const readyState = Number(probe.readyState) || 0;
        if (readyState >= 2) return probe;
        if (readyState >= 1) fallbackReady1 = probe;
      }
      const remaining = deadline - this.now();
      if (remaining <= 0) break;
      await this.sleep(Math.min(this.pollIntervalMs, remaining));
    }
    return fallbackReady1;
  }

  private async requireFreshMatchingProbe(
    deadlineAt: number,
    expectedSeq: number | null,
    targetUrl: string,
    service: ForegroundDistillServiceLike,
    binding: StartMediaBinding,
    stage: string
  ): Promise<PlaybackState> {
    const reprobeBudget = Math.max(
      0,
      Math.min(DEFAULT_REPROBE_TIMEOUT_MS, this.videoReadyTimeoutMs, deadlineAt - this.now())
    );
    const reprobeDeadline = this.now() + reprobeBudget;
    while (true) {
      this.assertStartStillBound(expectedSeq, targetUrl, service, deadlineAt, stage, {
        checkUrl: true
      });
      const probeTimeout = Math.max(1, Math.min(700, deadlineAt - this.now()));
      const probe = await this.raceWithDeadline(
        this.deps.probePlayback(probeTimeout),
        deadlineAt,
        stage
      ).catch((error: unknown) => {
        if (error instanceof ForegroundDistillError) throw error;
        return null;
      });
      this.assertStartStillBound(expectedSeq, targetUrl, service, deadlineAt, stage, {
        checkUrl: true
      });
      if (probe?.found) {
        const probeKey = extractMediaIdentityKey(probe);
        if (binding.key && !probeKey) {
          // Bound media identity cannot be verified by an unidentified probe.
        } else {
          this.bindOrAssertStartMedia(binding, probe, targetUrl, stage);
          return probe;
        }
      }
      const remaining = Math.min(reprobeDeadline, deadlineAt) - this.now();
      if (remaining <= 0) break;
      await this.sleep(Math.min(this.pollIntervalMs, remaining));
    }
    if (this.now() >= deadlineAt) {
      throw new ForegroundDistillError(
        504,
        'START_TIMEOUT',
        `启动前台蒸馏超时（${stage}），无法确认视频媒体身份，已中止且未创建采集会话`,
        { hint: '请确认页面可在内置浏览器正常打开后重试' }
      );
    }
    throw new ForegroundDistillError(
      422,
      'VIDEO_NOT_READY',
      `${stage}失败，无法确认当前视频与初始绑定媒体一致，已中止且未创建采集会话`,
      { hint: '请确认视频仍停留在目标课程页面后重试' }
    );
  }

  async start(options: ForegroundDistillStartOptions): Promise<ForegroundDistillStartResult> {
    if (this.deps.isQuitting?.()) {
      throw new ForegroundDistillError(503, 'FEATURE_UNAVAILABLE', '应用正在退出，暂不接受新任务');
    }
    const service = this.requireService();
    if (this.startInFlight) {
      throw new ForegroundDistillError(409, 'TASK_BUSY', '正在启动另一个前台蒸馏会话，请稍候');
    }
    this.startInFlight = true;
    try {
      const continueTaskId = options.continueFromPreSampleTaskId?.trim() || null;
      const requiresVerifiedSeekToStart = Boolean(continueTaskId || options.preSample === true);
      if (options.preSample === true && options.allowViewportFallback === true) {
        throw new ForegroundDistillError(
          400,
          'INVALID_ARGUMENT',
          'pre_sample=true 必须绑定可定位的视频播放器并确认回零，禁止与 allow_viewport_fallback=true 同时使用'
        );
      }
      if (continueTaskId && options.allowViewportFallback === true) {
        throw new ForegroundDistillError(
          400,
          'INVALID_ARGUMENT',
          '续采必须绑定可定位的视频播放器并确认回零，禁止与 allow_viewport_fallback=true 同时使用',
          { task_id: continueTaskId }
        );
      }
      let expectedContinueMediaKey: string | null = null;
      if (continueTaskId) {
        const continueTask = this.deps.getTaskStore()?.getTask(continueTaskId);
        if (!continueTask) {
          throw new ForegroundDistillError(404, 'TASK_NOT_FOUND', `预采样任务不存在：${continueTaskId}`, {
            task_id: continueTaskId
          });
        }
        if (continueTask.preview?.sourceMode !== 'auto_capture') {
          throw new ForegroundDistillError(409, 'INVALID_STATE', '该预采样任务不是前台 auto_capture 模式', {
            task_id: continueTaskId
          });
        }
        if (
          continueTask.preview.phase !== 'awaiting_strategy' &&
          continueTask.preview.phase !== 'continuing'
        ) {
          throw new ForegroundDistillError(
            409,
            'INVALID_STATE',
            `预采样任务当前阶段为 ${continueTask.preview.phase}，无法继续正式采集`,
            { task_id: continueTaskId }
          );
        }
        if (!this.sameLessonUrl(continueTask.sourceUrl, options.url)) {
          throw new ForegroundDistillError(
            409,
            'MEDIA_MISMATCH',
            '续采目标 URL 与原预采样任务不一致，已拒绝覆写原任务',
            { task_id: continueTaskId }
          );
        }
        expectedContinueMediaKey = continueTask.mediaKey?.trim() || null;
      }

      const active = this.activeSessionFor(service);
      if (active.active && active.taskId) {
        // Astra Final P1-3: continue_capture MUST lock onto its own pre-sample task
        // and NEVER reuse another active task U (even on the same URL).
        if (continueTaskId && active.taskId !== continueTaskId) {
          throw new ForegroundDistillError(
            409,
            'TASK_BUSY',
            '前台内置浏览器正在采集另一个活跃任务，拒绝复用其他任务以继续当前预采样任务',
            { task_id: active.taskId }
          );
        }
        const sameUrl = Boolean(active.sourceUrl && this.sameLessonUrl(active.sourceUrl, options.url));
        if (!sameUrl) {
          throw new ForegroundDistillError(
            409,
            'TASK_BUSY',
            '前台内置浏览器正在采集另一节课程，请先停止当前会话后再启动新课',
            { task_id: active.taskId }
          );
        }
        const session = this.ensureManagedSession(active.taskId, active);
        const wantsPlayerControl =
          options.outputMuted !== undefined ||
          options.playbackRate !== undefined ||
          options.autoPlay === true;
        let expectedMediaKey: string | undefined;
        let freshReuseProbe: PlaybackState | null = null;
        if (wantsPlayerControl) {
          const guard = await this.assertSessionControlsCurrentPlayer(
            session,
            active,
            '操作当前播放器或外放静音'
          );
          expectedMediaKey = guard.expectedMediaKey;
          freshReuseProbe = guard.freshProbe;
        }
        if (options.playbackRate !== undefined) {
          const rate = clampRate(options.playbackRate);
          const rateRes = await this.deps.runWebOp({
            op: 'set-rate',
            rate,
            ...(expectedMediaKey ? { expectedMediaKey } : {})
          });
          if (rateRes.code === 'MEDIA_MISMATCH') {
            throw new ForegroundDistillError(
              409,
              'TASK_MISMATCH',
              '当前视频媒体身份与活跃会话不一致，拒绝调整倍速',
              { task_id: active.taskId }
            );
          }
          if (rateRes.ok) session.playbackRate = rate;
        }
        if (options.outputMuted !== undefined) {
          session.outputMuted = this.deps.setOutputMuted(Boolean(options.outputMuted));
        }
        if (options.autoFinalizeOnEnded !== undefined) {
          session.autoFinalizeOnEnded = Boolean(options.autoFinalizeOnEnded);
        }
        if (options.autoRunOfflineAsr !== undefined) {
          session.autoRunOfflineAsr = Boolean(options.autoRunOfflineAsr);
        }
        if (options.autoPlay === true) {
          const playRes = await this.deps
            .runWebOp({
              op: 'ensure-playing',
              ...(expectedMediaKey ? { expectedMediaKey } : {})
            })
            .catch(() => null);
          if (playRes?.code === 'MEDIA_MISMATCH') {
            throw new ForegroundDistillError(
              409,
              'TASK_MISMATCH',
              '当前视频媒体身份与活跃会话不一致，拒绝起播',
              { task_id: active.taskId }
            );
          }
        }
        this.deps.notifyManualStop?.({
          url: options.url,
          mediaKey: session.mediaKey,
          videoId: session.videoId,
          stopped: false
        });
        const existingTask = this.deps.getTaskStore()?.getTask(active.taskId);
        if (!existingTask) {
          throw new ForegroundDistillError(404, 'TASK_NOT_FOUND', '活跃任务记录不存在', {
            task_id: active.taskId
          });
        }
        const latestProbe =
          (await this.deps.probePlayback(700).catch(() => null)) ?? freshReuseProbe;
        this.deps.notifyStateChanged?.();
        return {
          ok: true,
          reused: true,
          task: existingTask,
          foreground_control: this.buildSnapshot(active.taskId, latestProbe) ?? {
            active: true,
            output_muted: this.deps.getOutputMuted(),
            playback_rate: session.playbackRate,
            paused: latestProbe ? latestProbe.paused !== false : true,
            ended: latestProbe ? latestProbe.ended === true : false,
            auto_finalize_on_ended: session.autoFinalizeOnEnded,
            auto_run_offline_asr: session.autoRunOfflineAsr
          }
        };
      }

      const deadlineAt = this.now() + Math.max(0, this.startDeadlineMs);
      const expectedSeq = this.deps.claimStartSeq ? this.deps.claimStartSeq() : null;
      if (this.deps.claimStartSeq && expectedSeq === null) {
        throw new ForegroundDistillError(409, 'TASK_BUSY', '正在续接指定任务，请稍候');
      }

      // 1. Switch safely to workbench, respecting Vault & Practice V3 unsaved draft flushes.
      const switchBudget = Math.max(1, deadlineAt - this.now());
      const switchResult = await this.raceWithDeadline(
        this.deps.ensureWorkbench(switchBudget),
        deadlineAt,
        '切换到学习台'
      );
      if (!switchResult.ok) {
        throw new ForegroundDistillError(
          409,
          'WORKBENCH_SWITCH_BLOCKED',
          sanitizeMessage(
            switchResult.error,
            '当前模块有未保存草稿或保存冲突，已阻止切换到学习台'
          ),
          { hint: '请先在当前模块保存草稿或解决保存冲突后重试' }
        );
      }
      this.assertStartStillBound(expectedSeq, options.url, service, deadlineAt, '切换学习台后');
      const courseVisible = await this.waitForCourseViewVisible(deadlineAt);
      this.assertStartStillBound(expectedSeq, options.url, service, deadlineAt, '等待课程视图可见');
      if (!courseVisible) {
        throw new ForegroundDistillError(
          409,
          'WORKBENCH_SWITCH_BLOCKED',
          '切换学习台后课程视图未在规定时间内变为可见',
          { hint: '请确认主窗口未被最小化或弹窗遮挡后重试' }
        );
      }

      // 2. Navigate to the exact URL (keeping ?episode= and #/learn/).
      const currentUrl = this.deps.getCurrentCourseUrl();
      if (currentUrl !== options.url) {
        const navBudget = Math.max(1, deadlineAt - this.now());
        const nav = await this.raceWithDeadline(
          this.deps.navigateCourse(options.url, { timeoutMs: navBudget }),
          deadlineAt,
          '打开课程页'
        );
        if (!nav.ok) {
          throw new ForegroundDistillError(
            422,
            'START_FAILED',
            sanitizeMessage(nav.error, '内置浏览器打开课程页失败')
          );
        }
      }
      this.assertStartStillBound(expectedSeq, options.url, service, deadlineAt, '课程页加载后', {
        checkUrl: true
      });

      // 3. Wait for playable <video>.
      // Astra Final P1-3: when continuing a pre-sample task, pin its original
      // mediaKey BEFORE probing so a same-URL feed switch to video B is blocked
      // before touching rate, seek, play, or task state.
      const startMediaBinding: StartMediaBinding = {
        key: expectedContinueMediaKey,
        media: null
      };
      const readyProbe = await this.waitForVideoReady(
        deadlineAt,
        expectedSeq,
        options.url,
        service,
        startMediaBinding
      );
      this.assertStartStillBound(expectedSeq, options.url, service, deadlineAt, '视频就绪后', {
        checkUrl: true
      });
      const allowViewportFallback = !requiresVerifiedSeekToStart && options.allowViewportFallback === true;
      if (!readyProbe && requiresVerifiedSeekToStart) {
        throw new ForegroundDistillError(
          422,
          'SEEK_TO_START_FAILED',
          '未能检测到可播放视频以确认回到开头 0s，已中止启动并保留原状态',
          {
            ...(continueTaskId ? { task_id: continueTaskId } : {}),
            hint: '请确认视频已加载完成并支持回到 0 秒后重试'
          }
        );
      }
      if (!readyProbe && !allowViewportFallback) {
        throw new ForegroundDistillError(
          422,
          'VIDEO_NOT_READY',
          '页面未检测到可播放视频，请确认已在内置浏览器完成登录',
          { hint: '可在 StudyDesk 内置浏览器确认已登录并能播放视频后重试，或显式传 allow_viewport_fallback=true' }
        );
      }

      // 4. Control ordering: mute FIRST (before audio listener starts) -> rate -> idempotent play -> fresh probe.
      this.assertStartStillBound(expectedSeq, options.url, service, deadlineAt, '播放器控制前', {
        checkUrl: true
      });
      if (options.outputMuted !== undefined) {
        this.deps.setOutputMuted(Boolean(options.outputMuted));
      }
      let effectiveRate = readyProbe?.playbackRate ?? this.deps.getPlaybackRate?.() ?? 1;
      if (options.playbackRate !== undefined && readyProbe) {
        const targetRate = clampRate(options.playbackRate);
        const rateRes = await this.raceWithDeadline(
          this.deps.runWebOp({
            op: 'set-rate',
            rate: targetRate,
            ...(startMediaBinding.key ? { expectedMediaKey: startMediaBinding.key } : {})
          }),
          deadlineAt,
          '设置倍速'
        );
        if (rateRes.code === 'MEDIA_MISMATCH') {
          throw new ForegroundDistillError(
            409,
            'NAVIGATION_CHANGED',
            '设置倍速时当前视频已切换为其他媒体，已中止启动且未修改新视频倍速'
          );
        }
        if (rateRes.ok) {
          effectiveRate = targetRate;
        } else {
          this.deps.log?.('foreground-distill-set-rate-warning', {
            error: sanitizeMessage(rateRes.error, 'set-rate failed')
          });
        }
        if (options.autoPlay !== false && startMediaBinding.key) {
          // Verify the same media is still active after set-rate resolves before issuing ensure-playing.
          await this.requireFreshMatchingProbe(
            deadlineAt,
            expectedSeq,
            options.url,
            service,
            startMediaBinding,
            '起播前复探'
          );
        }
      }
      this.assertStartStillBound(expectedSeq, options.url, service, deadlineAt, '起播前', {
        checkUrl: true
      });
      // Astra Final P1-2: both foreground pre-sample and continue_capture MUST
      // confirm the same video sought back to 0 ± 0.15s before starting playback
      // or opening a capture session; any failure aborts cleanly without ensure-playing.
      const mustSeekToStart = requiresVerifiedSeekToStart;
      if (mustSeekToStart) {
        if (!readyProbe) {
          throw new ForegroundDistillError(
            422,
            'SEEK_TO_START_FAILED',
            '未检测到可播放视频以确认回到开头 0s，已中止启动并保留原状态',
            continueTaskId ? { task_id: continueTaskId } : {}
          );
        }
        this.assertStartStillBound(expectedSeq, options.url, service, deadlineAt, '回到开头前', {
          checkUrl: true
        });
        const seekRes = this.deps.seekToStart
          ? await this.raceWithDeadline(
              this.deps.seekToStart({
                ...(startMediaBinding.key ? { expectedMediaKey: startMediaBinding.key } : {}),
                timeoutMs: Math.max(1000, Math.min(5000, deadlineAt - this.now()))
              }),
              deadlineAt,
              '回到视频开头'
            )
          : await this.raceWithDeadline(
              this.deps.runWebOp({
                op: 'seek-absolute',
                seconds: 0,
                pauseFirst: true,
                toleranceSeconds: PRE_SAMPLE_SEEK_TO_START_TOLERANCE_SECONDS,
                ...(startMediaBinding.key ? { expectedMediaKey: startMediaBinding.key } : {})
              }),
              deadlineAt,
              '回到视频开头'
            );
        if (seekRes.code === 'MEDIA_MISMATCH') {
          throw new ForegroundDistillError(
            409,
            'NAVIGATION_CHANGED',
            '回到视频开头时当前视频已切换为其他媒体或身份冲突，已中止启动并保留原状态',
            continueTaskId ? { task_id: continueTaskId } : {}
          );
        }
        if (
          startMediaBinding.key &&
          typeof seekRes.mediaKey === 'string' &&
          seekRes.mediaKey.trim() &&
          seekRes.mediaKey.trim() !== startMediaBinding.key
        ) {
          throw new ForegroundDistillError(
            409,
            'NAVIGATION_CHANGED',
            '回到视频开头时返回的视频身份与初始绑定不一致，已中止启动并保留原状态',
            continueTaskId ? { task_id: continueTaskId } : {}
          );
        }
        if (!seekRes.ok) {
          throw new ForegroundDistillError(
            422,
            'SEEK_TO_START_FAILED',
            sanitizeMessage(seekRes.error, '未能将视频回到开头 0s，已中止启动以避免漏掉片头'),
            {
              ...(continueTaskId ? { task_id: continueTaskId } : {}),
              hint: '请确认播放器支持跳转回 0 秒后重试'
            }
          );
        }
        if (
          typeof seekRes.actualTime === 'number' &&
          (!Number.isFinite(seekRes.actualTime) ||
            seekRes.actualTime < 0 ||
            Math.abs(seekRes.actualTime) > PRE_SAMPLE_SEEK_TO_START_TOLERANCE_SECONDS)
        ) {
          throw new ForegroundDistillError(
            422,
            'SEEK_TO_START_FAILED',
            `回到视频开头校验未通过（当前位于 ${Number.isFinite(seekRes.actualTime) ? seekRes.actualTime.toFixed(2) : String(seekRes.actualTime)}s，容差 ±${PRE_SAMPLE_SEEK_TO_START_TOLERANCE_SECONDS}s），已中止启动以避免漏掉片头`,
            {
              ...(continueTaskId ? { task_id: continueTaskId } : {}),
              hint: '请手动将进度条拖回开头后重试'
            }
          );
        }
        const postSeekProbe = await this.requireFreshMatchingProbe(
          deadlineAt,
          expectedSeq,
          options.url,
          service,
          startMediaBinding,
          '回到开头后复探'
        );
        if (
          !Number.isFinite(postSeekProbe.currentTime) ||
          postSeekProbe.currentTime < 0 ||
          Math.abs(postSeekProbe.currentTime) > PRE_SAMPLE_SEEK_TO_START_TOLERANCE_SECONDS
        ) {
          throw new ForegroundDistillError(
            422,
            'SEEK_TO_START_FAILED',
            `回到视频开头后播放位置仍为 ${Number.isFinite(postSeekProbe.currentTime) ? postSeekProbe.currentTime.toFixed(2) : String(postSeekProbe.currentTime)}s（容差 ±${PRE_SAMPLE_SEEK_TO_START_TOLERANCE_SECONDS}s），已中止启动以避免漏掉片头`,
            {
              ...(continueTaskId ? { task_id: continueTaskId } : {}),
              hint: '请确认视频未锁定进度后重试'
            }
          );
        }
      }
      if (options.autoPlay !== false && readyProbe) {
        const playRes = await this.raceWithDeadline(
          this.deps.runWebOp({
            op: 'ensure-playing',
            ...(startMediaBinding.key ? { expectedMediaKey: startMediaBinding.key } : {})
          }),
          deadlineAt,
          '起播视频'
        );
        if (playRes.code === 'MEDIA_MISMATCH') {
          throw new ForegroundDistillError(
            409,
            'NAVIGATION_CHANGED',
            '起播时当前视频已切换为其他媒体，已中止启动且未起播新视频'
          );
        }
        if (!playRes.ok) {
          this.deps.log?.('foreground-distill-autoplay-warning', {
            error: sanitizeMessage(playRes.error, 'ensure-playing failed')
          });
        }
      }

      this.assertStartStillBound(expectedSeq, options.url, service, deadlineAt, '起播后探测前', {
        checkUrl: true
      });
      let freshProbe: PlaybackState | null = null;
      if (readyProbe || startMediaBinding.key) {
        freshProbe = await this.requireFreshMatchingProbe(
          deadlineAt,
          expectedSeq,
          options.url,
          service,
          startMediaBinding,
          '起播后复探'
        );
      } else {
        const probeBudget = Math.max(1, Math.min(700, deadlineAt - this.now()));
        freshProbe = await this.raceWithDeadline(
          this.deps.probePlayback(probeBudget),
          deadlineAt,
          '起播后探测'
        ).catch((error: unknown) => {
          if (error instanceof ForegroundDistillError) throw error;
          return null;
        });
        if (freshProbe?.found) {
          this.bindOrAssertStartMedia(startMediaBinding, freshProbe, options.url, '起播后探测');
        }
      }
      if (freshProbe && this.deps.observeMediaProbe) {
        await this.raceWithDeadline(
          this.deps.observeMediaProbe(freshProbe.media, freshProbe, 'start'),
          deadlineAt,
          '绑定媒体身份'
        );
      }
      this.assertStartStillBound(expectedSeq, options.url, service, deadlineAt, '创建采集会话前', {
        checkUrl: true
      });

      const latestMedia = freshProbe?.media ?? null;
      if (latestMedia?.identityConflict === true) {
        throw new ForegroundDistillError(
          409,
          'NAVIGATION_CHANGED',
          '创建采集会话前检测到媒体身份冲突（URL 与 DOM 视频不一致），已中止启动',
          continueTaskId ? { task_id: continueTaskId } : {}
        );
      }
      const mediaTitle =
        this.normalizeTitle(latestMedia?.title) ??
        this.normalizeTitle(freshProbe?.mediaTitle);
      const rawTitle = sanitizeSourceDisplayTitle(options.title ?? '', options.url);
      const resolvedTitle =
        rawTitle && !this.isGenericTitle(rawTitle) ? rawTitle : mediaTitle || rawTitle;
      const rawCourse = sanitizeSourceDisplayTitle(options.course ?? '', options.url);
      const resolvedCourse =
        rawCourse && !this.isGenericTitle(rawCourse)
          ? rawCourse
          : mediaTitle || resolvedTitle;
      const rawLesson = sanitizeSourceDisplayTitle(options.lesson ?? '', options.url);
      const resolvedLesson =
        rawLesson && !this.isGenericTitle(rawLesson)
          ? rawLesson
          : mediaTitle || resolvedTitle;

      const startInput: StartWebDistillInput = {
        mode: 'auto_capture',
        url: options.url,
        pageUrl: options.url,
        allowViewportFallback,
        disallowReplaceActiveSession: true,
        ...(resolvedTitle ? { title: resolvedTitle } : {}),
        ...(resolvedCourse ? { course: resolvedCourse } : {}),
        ...(resolvedLesson ? { lesson: resolvedLesson } : {}),
        ...(options.contentProfile ? { contentProfile: options.contentProfile } : {}),
        ...(options.contentUseAdvanced !== undefined
          ? { contentUseAdvanced: options.contentUseAdvanced }
          : {}),
        ...(options.detectionMode ? { detectionMode: options.detectionMode } : {}),
        ...(options.sensitivity ? { sensitivity: options.sensitivity } : {}),
        ...(options.intervalSeconds !== undefined
          ? { intervalSeconds: options.intervalSeconds }
          : {}),
        ...(options.captureAudio !== undefined ? { captureAudio: options.captureAudio } : {}),
        ...(options.maxFrames !== undefined ? { maxFrames: options.maxFrames } : {}),
        ...(options.asrMode ? { asrMode: options.asrMode } : {}),
        ...(options.asrProvider ? { asrProvider: options.asrProvider } : {}),
        ...(options.resumeTaskId ? { resumeTaskId: options.resumeTaskId } : {}),
        ...(options.preSample && !options.continueFromPreSampleTaskId ? { preSample: true } : {}),
        ...(options.continueFromPreSampleTaskId
          ? { continueFromPreSampleTaskId: options.continueFromPreSampleTaskId }
          : {}),
        ...(latestMedia?.mediaKey ? { mediaKey: latestMedia.mediaKey } : {}),
        ...(latestMedia?.videoId ? { videoId: latestMedia.videoId } : {}),
        ...(latestMedia?.src ? { mediaSrc: latestMedia.src } : {}),
        ...(mediaTitle ? { mediaTitle } : {}),
        ...(latestMedia?.author ? { mediaAuthor: sanitizeSourceDisplayTitle(latestMedia.author) } : {}),
        ...(latestMedia?.singleVideoUrl ? { singleVideoUrl: latestMedia.singleVideoUrl } : {}),
        ...(freshProbe?.duration ?? latestMedia?.durationSeconds
          ? { durationSeconds: freshProbe?.duration ?? latestMedia?.durationSeconds ?? undefined }
          : {}),
        ...(Number.isFinite(effectiveRate) && effectiveRate > 0
          ? { playbackRate: effectiveRate }
          : {})
      };

      const result = await service.startWebDistill(
        startInput,
        (captureOptions?: { allowViewportFallback?: boolean }) =>
          this.deps.captureCourseFrame({
            allowViewportFallback:
              allowViewportFallback || captureOptions?.allowViewportFallback === true
          })
      );
      if (!result.ok || !result.task) {
        const activeAfter = this.activeSessionFor(service);
        if (activeAfter.active && activeAfter.taskId) {
          throw new ForegroundDistillError(
            409,
            'TASK_BUSY',
            '前台内置浏览器正在采集另一节课程，拒绝覆盖现有会话',
            { task_id: activeAfter.taskId }
          );
        }
        throw new ForegroundDistillError(
          422,
          'START_FAILED',
          sanitizeMessage(result.error, '启动前台内置浏览器蒸馏失败')
        );
      }
      if (continueTaskId && result.task.id !== continueTaskId) {
        throw new ForegroundDistillError(
          409,
          'TASK_BUSY',
          `前台返回的采集任务（${result.task.id}）与目标预采样任务（${continueTaskId}）不一致，已拒绝误报成功`,
          { task_id: continueTaskId }
        );
      }

      const resolvedAsrMode: 'realtime' | 'offline' =
        result.task.asrMode === 'offline' || result.task.asrMode === 'realtime'
          ? result.task.asrMode
          : options.asrMode ?? 'realtime';
      const startedState = this.activeSessionFor(service);
      const startedCaptureSessionId =
        startedState.active && startedState.taskId === result.task.id
          ? startedState.captureSessionId?.trim() || null
          : null;

      const isPreSampleSession =
        startedState.preSample === true ||
        (Boolean(options.preSample && !options.continueFromPreSampleTaskId) &&
          result.task.preview?.phase === 'sampling');
      const preSampleTargetSeconds = isPreSampleSession
        ? startedState.preSampleTargetSeconds ??
          result.task.preview?.targetSeconds ??
          computePreSampleTargetSeconds(
            freshProbe?.duration ?? latestMedia?.durationSeconds ?? result.task.durationSeconds ?? null
          )
        : null;
      const session: ManagedForegroundSession = {
        generation: ++this.generation,
        taskId: result.task.id,
        captureSessionId: startedCaptureSessionId,
        sourceUrl: options.url,
        pageUrl: options.url,
        mediaKey: result.task.mediaKey ?? latestMedia?.mediaKey ?? null,
        videoId: latestMedia?.videoId ?? null,
        mediaSrc: latestMedia?.src ?? null,
        durationSeconds:
          typeof freshProbe?.duration === 'number' && Number.isFinite(freshProbe.duration) && freshProbe.duration > 0
            ? freshProbe.duration
            : latestMedia?.durationSeconds ?? result.task.durationSeconds ?? null,
        lastAnchorSeconds:
          typeof freshProbe?.currentTime === 'number' && Number.isFinite(freshProbe.currentTime)
            ? Math.max(0, freshProbe.currentTime)
            : null,
        maxObservedAnchor:
          typeof freshProbe?.currentTime === 'number' && Number.isFinite(freshProbe.currentTime)
            ? Math.max(0, freshProbe.currentTime)
            : null,
        endedArmed: false,
        acceptingMedia: true,
        asrMode: resolvedAsrMode,
        autoFinalizeOnEnded: isPreSampleSession ? false : options.autoFinalizeOnEnded !== false,
        autoRunOfflineAsr: isPreSampleSession ? false : options.autoRunOfflineAsr !== false,
        outputMuted: this.deps.getOutputMuted(),
        playbackRate: freshProbe?.playbackRate ?? effectiveRate,
        allowViewportFallback,
        sawPlayingOrProgress: Boolean(
          freshProbe?.found && (!freshProbe.paused || freshProbe.currentTime > 0)
        ),
        lastEnded: Boolean(freshProbe?.found && freshProbe.ended === true),
        pendingUserSeek: Boolean(freshProbe?.found && freshProbe.seeking === true),
        asrTriggered: false,
        startSeq: expectedSeq,
        finalizePromise: null,
        finalizeDone: false,
        explicitRunOfflineAsr: false,
        explicitForceAsr: false,
        preSample: isPreSampleSession,
        preSampleTargetSeconds,
        preSampleFinalizePromise: null
      };
      this.managed = session;
      this.deps.notifyManualStop?.({
        url: options.url,
        mediaKey: session.mediaKey,
        videoId: session.videoId,
        stopped: false
      });
      this.deps.notifyStateChanged?.();
      this.deps.log?.('foreground-distill-started', {
        taskId: result.task.id,
        url: redactUrlsForLog(options.url),
        outputMuted: session.outputMuted,
        playbackRate: session.playbackRate,
        autoFinalizeOnEnded: session.autoFinalizeOnEnded,
        autoRunOfflineAsr: session.autoRunOfflineAsr
      });
      return {
        ok: true,
        reused: false,
        task: result.task,
        foreground_control: this.buildSnapshot(result.task.id, freshProbe) ?? {
          active: true,
          output_muted: session.outputMuted,
          playback_rate: session.playbackRate,
          paused: freshProbe ? freshProbe.paused !== false : true,
          ended: freshProbe ? freshProbe.ended === true : false,
          auto_finalize_on_ended: session.autoFinalizeOnEnded,
          auto_run_offline_asr: session.autoRunOfflineAsr
        }
      };
    } finally {
      this.startInFlight = false;
    }
  }

  /**
   * Registers a foreground auto-capture session started outside the MCP
   * controller (e.g. from the workbench UI, including audio_only mode) so
   * natural `ended` / EOF boundaries seal cleanly through the unified finalize path.
   */
  registerExternalSession(
    taskId: string,
    options?: {
      autoFinalizeOnEnded?: boolean;
      autoRunOfflineAsr?: boolean;
      startSeq?: number | null;
    }
  ): boolean {
    const service = this.deps.getService();
    if (!service || !taskId) return false;
    let active: ReturnType<ForegroundDistillServiceLike['getAutoCaptureState']>;
    try {
      active = this.activeSessionFor(service);
    } catch {
      return false;
    }
    if (!active.active || active.taskId !== taskId) return false;
    const session = this.ensureManagedSession(taskId, active);
    session.autoFinalizeOnEnded = options?.autoFinalizeOnEnded !== false;
    if (options?.autoRunOfflineAsr !== undefined) {
      session.autoRunOfflineAsr = options.autoRunOfflineAsr;
    }
    if (options?.startSeq !== undefined) {
      session.startSeq = options.startSeq;
    }
    return true;
  }

  /** Returns true when this controller is already finalizing the exact `(taskId, captureSessionId)`. */
  isFinalizingSession(taskId: string, captureSessionId?: string | null): boolean {
    const session = this.managed;
    if (!session || !session.finalizePromise || session.taskId !== taskId) return false;
    if (captureSessionId && session.captureSessionId && session.captureSessionId !== captureSessionId) {
      return false;
    }
    return true;
  }

  /** Continues an `awaiting_strategy` foreground pre-sample task from 0s with new strategy. */
  async continuePreSample(input: {
    taskId: string;
    task: DistillTask;
    strategy: PreSampleStrategy;
  }): Promise<ForegroundDistillStartResult> {
    const { taskId, task, strategy } = input;
    return this.start({
      url: task.sourceUrl,
      title: task.title || undefined,
      course: task.course || undefined,
      lesson: task.lesson || undefined,
      contentProfile: strategy.contentProfile ?? task.contentProfile,
      contentUseAdvanced: strategy.contentUseAdvanced,
      detectionMode: strategy.detectionMode ?? task.detectionMode,
      sensitivity: strategy.sensitivity ?? task.sensitivity,
      intervalSeconds: strategy.intervalSeconds ?? task.intervalSeconds,
      captureAudio: strategy.captureAudio ?? task.captureAudio,
      asrMode: strategy.asrMode ?? task.asrMode,
      asrProvider: strategy.asrProvider ?? (task.asrProvider as AsrProvider | undefined),
      maxFrames: strategy.maxFrames,
      autoPlay: true,
      autoFinalizeOnEnded: true,
      autoRunOfflineAsr: true,
      preSample: false,
      continueFromPreSampleTaskId: taskId
    });
  }

  /** Accepts a pre-sample boundary discovered by the service capture tick. */
  handlePreSampleBoundary(event: {
    taskId: string;
    captureSessionId: string;
    reason: string;
    capturedSeconds?: number | null;
  }): void {
    const service = this.deps.getService();
    if (!service || !event.taskId) return;
    let active: ReturnType<ForegroundDistillServiceLike['getAutoCaptureState']>;
    try {
      active = this.activeSessionFor(service);
    } catch {
      return;
    }
    if (!active.active || active.taskId !== event.taskId) return;
    const liveSid = active.captureSessionId?.trim() || null;
    if (event.captureSessionId && liveSid && liveSid !== event.captureSessionId) return;
    const session =
      this.managed && this.matchesSessionIdentity(this.managed, active)
        ? this.managed
        : this.ensureManagedSession(event.taskId, active);
    session.preSample = true;
    if (session.preSampleFinalizePromise || session.finalizeDone) return;
    void this.finalizePreSampleManagedSession(session, {
      stopReason: event.reason,
      capturedSeconds: event.capturedSeconds ?? session.lastAnchorSeconds
    });
  }

  /** Accepts a confirmed boundary discovered by the service screenshot/capture tick. */
  handleConfirmedServiceBoundary(event: {
    taskId: string;
    captureSessionId: string;
    reason: string;
    cutoffAnchorSeconds?: number | null;
  }): void {
    const service = this.deps.getService();
    if (!service || !event.taskId) return;
    let active: ReturnType<ForegroundDistillServiceLike['getAutoCaptureState']>;
    try {
      active = this.activeSessionFor(service);
    } catch {
      return;
    }
    if (!active.active || active.taskId !== event.taskId) return;
    const liveSid = active.captureSessionId?.trim() || null;
    if (event.captureSessionId && liveSid && liveSid !== event.captureSessionId) return;
    const session =
      this.managed && this.matchesSessionIdentity(this.managed, active)
        ? this.managed
        : this.ensureManagedSession(event.taskId, active);
    if (session.finalizePromise || session.finalizeDone) return;
    const reason: 'ended' | 'boundary' | 'boundary_hold' = !session.autoFinalizeOnEnded
      ? 'boundary_hold'
      : event.reason === 'ended' || event.reason === 'near_eof'
        ? 'ended'
        : 'boundary';
    void this.finalizeManagedSession(session, {
      reason,
      stopReason: event.reason,
      runOfflineAsr: session.autoFinalizeOnEnded && session.autoRunOfflineAsr,
      explicitForceAsr: false,
      allowUnboundAutoNextPause:
        event.reason === 'tail_rewind' ||
        ((event.reason === 'media_key_changed' || event.reason === 'video_id_changed') &&
          Boolean(session.endedArmed || session.lastEnded))
    });
  }

  observePlayback(playback: PlaybackState): void {
    const session = this.managed;
    if (!session || session.finalizeDone || session.finalizePromise || session.preSampleFinalizePromise) return;
    const service = this.deps.getService();
    if (!service) return;
    let active: ReturnType<ForegroundDistillServiceLike['getAutoCaptureState']>;
    try {
      active = this.activeSessionFor(service);
    } catch {
      return;
    }
    if (!active.active || !this.matchesSessionIdentity(session, active)) {
      if (!session.finalizePromise) this.managed = null;
      return;
    }
    if (active.suspendedForLessonSwitch === true) return;

    const currentUrl = (playback?.media?.pageUrl ?? this.deps.getCurrentCourseUrl() ?? '').trim();
    const effectiveRate = Math.max(
      1,
      typeof playback?.playbackRate === 'number' && Number.isFinite(playback.playbackRate)
        ? playback.playbackRate
        : session.playbackRate || 1
    );
    const isSeeking = playback.found === true && playback.seeking === true;
    if (isSeeking) {
      session.pendingUserSeek = true;
      this.deps.userSeekTracker?.markSeeking(playback.currentTime);
    }
    const sharedSeekIntent =
      playback.found === true && !isSeeking
        ? (this.deps.userSeekTracker?.intentFor('controller') ?? { kind: 'none' as const })
        : { kind: 'none' as const };
    const isUserSeekSettle =
      playback.found === true &&
      !isSeeking &&
      (sharedSeekIntent.kind === 'user_seek' || session.pendingUserSeek === true);
    const verdict = classifyBoundary(
      {
        mediaKey: active.mediaKey ?? session.mediaKey,
        videoId: session.videoId,
        canonicalUrl: active.pageUrl ?? active.sourceUrl ?? session.pageUrl ?? session.sourceUrl,
        mediaSrc: session.mediaSrc,
        durationSeconds: session.durationSeconds,
        lastAnchorSeconds: session.lastAnchorSeconds,
        maxObservedAnchor: session.maxObservedAnchor,
        sawPlayingOrProgress: session.sawPlayingOrProgress,
        endedArmed: session.endedArmed,
        effectiveStepSec: 0.5 * effectiveRate
      },
      {
        found: playback.found === true,
        currentTime: Number(playback.currentTime) || 0,
        durationSeconds: playback.duration,
        paused: playback.paused === true,
        ended: playback.ended === true,
        seeking: isSeeking,
        playbackRate: playback.playbackRate,
        mediaKey: playback.mediaKey ?? playback.media?.mediaKey ?? null,
        videoId: playback.videoId ?? playback.media?.videoId ?? null,
        canonicalUrl: currentUrl || null,
        mediaSrc: playback.media?.src ?? null,
        identityConflict: playback.media?.identityConflict === true
      },
      isUserSeekSettle
        ? {
            kind: 'user_seek',
            targetSeconds: Number(playback.currentTime) || 0,
            ...(sharedSeekIntent.kind === 'user_seek' ? { seq: sharedSeekIntent.seq } : {})
          }
        : { kind: 'none' }
    );
    if (isUserSeekSettle) {
      session.pendingUserSeek = false;
      if (sharedSeekIntent.kind === 'user_seek') {
        this.deps.userSeekTracker?.consume('controller', sharedSeekIntent.seq);
      }
    }

    if (verdict.kind === 'pending') {
      // Quarantine ambiguous/conflicting samples without mutating session anchor/title/meta.
      return;
    }

    session.sawPlayingOrProgress = verdict.sawPlayingOrProgress;
    session.endedArmed = verdict.armedTailGuard;
    session.maxObservedAnchor = verdict.nextMaxObservedAnchor;
    if (playback.found && !verdict.boundary) {
      if (Number.isFinite(playback.currentTime)) {
        session.lastAnchorSeconds = Math.max(0, playback.currentTime);
      }
      if (
        typeof playback.duration === 'number' &&
        Number.isFinite(playback.duration) &&
        playback.duration > 0
      ) {
        session.durationSeconds = playback.duration;
      }
      if (!session.mediaSrc && playback.media?.src) session.mediaSrc = playback.media.src;
      if (!session.videoId && (playback.videoId ?? playback.media?.videoId)) {
        session.videoId = playback.videoId ?? playback.media?.videoId ?? null;
      }
      if (Number.isFinite(effectiveRate)) session.playbackRate = effectiveRate;
    }

    const endedNow = playback.found && playback.ended === true;
    session.lastEnded = endedNow;

    if (session.preSample) {
      if (
        playback.found &&
        typeof playback.duration === 'number' &&
        Number.isFinite(playback.duration) &&
        playback.duration > 0
      ) {
        session.preSampleTargetSeconds = computePreSampleTargetSeconds(playback.duration);
      }
      const targetSec =
        session.preSampleTargetSeconds ??
        computePreSampleTargetSeconds(session.durationSeconds);
      const currentSec =
        playback.found && Number.isFinite(playback.currentTime)
          ? Math.max(0, playback.currentTime)
          : 0;
      const reachedTarget = playback.found && currentSec >= targetSec;
      const boundaryHit = verdict.boundary && verdict.kind === 'confirmed';
      if (!reachedTarget && !boundaryHit) return;
      if (
        !this.isSessionBoundToCurrentPage(session, active, playback, false) &&
        (endedNow || verdict.reason === 'ended')
      ) {
        return;
      }
      const stopReason = boundaryHit ? verdict.reason : 'pre_sample_target';
      this.deps.log?.('foreground-distill-presample-boundary', {
        taskId: session.taskId,
        generation: session.generation,
        stopReason,
        currentSeconds: currentSec,
        targetSeconds: targetSec
      });
      void this.finalizePreSampleManagedSession(session, {
        stopReason,
        capturedSeconds: currentSec
      });
      return;
    }

    if (!verdict.boundary || verdict.kind !== 'confirmed') return;
    if (!this.isSessionBoundToCurrentPage(session, active, playback, false) && verdict.reason === 'ended') {
      return;
    }

    // Iron law: even when autoFinalizeOnEnded === false, stop at the boundary,
    // shut the write gate, and pause so the next video can NEVER bleed in!
    const reason: 'ended' | 'boundary' | 'boundary_hold' = !session.autoFinalizeOnEnded
      ? 'boundary_hold'
      : verdict.reason === 'ended' || verdict.reason === 'near_eof'
        ? 'ended'
        : 'boundary';
    // Only treat identity changes as auto-next eligible for unbound pause when
    // playback had actually reached the tail/end (or rewound from tail). Mid-video
    // switches may be manual navigation and must not blindly pause a new source.
    const isAutoNextSwitch =
      verdict.reason === 'tail_rewind' ||
      ((verdict.reason === 'media_key_changed' || verdict.reason === 'video_id_changed') &&
        Boolean(session.endedArmed || session.lastEnded));
    this.deps.log?.('foreground-distill-ended-detected', {
      taskId: session.taskId,
      generation: session.generation,
      boundaryReason: verdict.reason,
      autoFinalizeOnEnded: session.autoFinalizeOnEnded,
      autoRunOfflineAsr: session.autoRunOfflineAsr
    });
    void this.finalizeManagedSession(session, {
      reason,
      stopReason: verdict.reason,
      runOfflineAsr: session.autoFinalizeOnEnded && session.autoRunOfflineAsr,
      explicitForceAsr: false,
      allowUnboundAutoNextPause: isAutoNextSwitch
    });
  }

  private countOutstandingAudioChunks(
    taskId: string,
    includeFailed: boolean
  ): number {
    const store = this.deps.getTaskStore();
    if (store && typeof store.listAudioChunks === 'function') {
      try {
        const rows = store.listAudioChunks(taskId);
        if (Array.isArray(rows) && rows.length > 0) {
          let count = 0;
          for (const row of rows) {
            if (row?.status === 'pending') count += 1;
            else if (includeFailed && row?.status === 'failed') count += 1;
          }
          return count;
        }
      } catch {
        // Fall through to task row counters.
      }
    }
    const task = store?.getTask(taskId) ?? null;
    const pending = Math.max(0, Math.floor(Number(task?.pendingAudioChunks) || 0));
    const failed = includeFailed
      ? Math.max(0, Math.floor(Number(task?.failedAudioChunks) || 0))
      : 0;
    return pending + failed;
  }

  private persistTailWarning(taskId: string, warning: string): void {
    const store = this.deps.getTaskStore();
    const live = store?.getTask(taskId) ?? null;
    if (!live || live.status === 'cancelled') return;
    const existing = (live.coverageNote ?? '').trim();
    if (existing.includes(warning)) return;
    const nextNote = existing ? `${existing}；${warning}` : warning;
    try {
      store?.updateTask?.({
        id: taskId,
        coverageNote: nextNote
      });
    } catch {
      // Best effort only.
    }
  }

  private finalizePreSampleManagedSession(
    session: ManagedForegroundSession,
    options: { stopReason?: string; capturedSeconds?: number | null }
  ): Promise<{
    ok: boolean;
    stoppedTaskId: string | null;
    awaitingStrategy: boolean;
    transcriptReady: boolean;
    transcriptError: string | null;
    frameCount: number;
    tailConfirmed: boolean;
    warnings: string[];
  }> {
    if (session.preSampleFinalizePromise) return session.preSampleFinalizePromise;
    if (session.finalizeDone) {
      return Promise.resolve({
        ok: true,
        stoppedTaskId: session.taskId,
        awaitingStrategy: true,
        transcriptReady: false,
        transcriptError: null,
        frameCount: 0,
        tailConfirmed: true,
        warnings: []
      });
    }
    session.acceptingMedia = false;
    const service = this.requireService();
    const taskId = session.taskId;
    const expectedCaptureSessionId = session.captureSessionId;
    try {
      service.freezeSessionWrites?.(taskId, expectedCaptureSessionId, {
        cutoffAnchorSeconds: session.maxObservedAnchor ?? session.lastAnchorSeconds ?? null
      });
    } catch {
      // Best effort.
    }
    const run = async () => {
      try {
        let tailConfirmed = true;
        const warnings: string[] = [];
        const active = this.activeSessionFor(service);
        const boundMediaKey = (active.mediaKey ?? session.mediaKey ?? '').trim();
        const isSameNavGen =
          session.startSeq === null ||
          !this.deps.isStartSeqCurrent ||
          this.deps.isStartSeqCurrent(session.startSeq);
        if (isSameNavGen) {
          const pauseRes = await this.deps
            .runWebOp({
              op: 'ensure-paused',
              ...(boundMediaKey ? { expectedMediaKey: boundMediaKey } : {})
            })
            .catch(() => null);
          if (pauseRes && !pauseRes.ok) {
            warnings.push('pause_unconfirmed：预采样结束时未能确认暂停播放器');
          }
        }
        const activeBeforeFlush = this.activeSessionFor(service);
        const matchesExpected =
          activeBeforeFlush.active &&
          activeBeforeFlush.taskId === taskId &&
          (!expectedCaptureSessionId ||
            (activeBeforeFlush.captureSessionId?.trim() || null) === expectedCaptureSessionId);
        if (matchesExpected && activeBeforeFlush.captureAudio !== false) {
          const flushOutcome = await this.deps.requestAudioFlush(taskId, 'stop', {
            ...(expectedCaptureSessionId ? { captureSessionId: expectedCaptureSessionId } : {})
          });
          const drain = await this.deps.waitForDrain(taskId, this.drainTimeoutMs);
          if (!flushOutcome.ok || !drain.drained) {
            tailConfirmed = false;
            warnings.push(FOREGROUND_TAIL_CONFIRM_TIMEOUT_TEXT);
          }
        }
        this.deps.notifyManualStop?.({
          url: session.sourceUrl,
          mediaKey: session.mediaKey,
          videoId: session.videoId,
          stopped: true
        });
        let result: {
          ok: boolean;
          taskId: string | null;
          awaitingStrategy: boolean;
          transcriptReady: boolean;
          transcriptError: string | null;
          frameCount: number;
        };
        if (typeof service.finalizePreSampleSession === 'function') {
          result = await service.finalizePreSampleSession({
            expectedTaskId: taskId,
            ...(expectedCaptureSessionId ? { expectedCaptureSessionId } : {}),
            stopReason: options.stopReason ?? 'pre_sample_target',
            capturedSeconds: options.capturedSeconds ?? session.lastAnchorSeconds
          });
        } else {
          // Never fall back to finalizeStoppedSession (would falsely mark ready_for_agent).
          warnings.push('当前后端缺少 finalizePreSampleSession，未将任务标为就绪');
          result = {
            ok: false,
            taskId,
            awaitingStrategy: false,
            transcriptReady: false,
            transcriptError: '后端缺少预采样收口接口',
            frameCount: 0
          };
        }
        session.finalizeDone = true;
        if (this.managed?.generation === session.generation) {
          this.managed = null;
        }
        this.deps.notifyStateChanged?.();
        this.deps.onTasksChanged?.(taskId);
        return {
          ok: result.ok,
          stoppedTaskId: result.taskId ?? taskId,
          awaitingStrategy: result.awaitingStrategy,
          transcriptReady: result.transcriptReady,
          transcriptError: result.transcriptError,
          frameCount: result.frameCount,
          tailConfirmed,
          warnings
        };
      } finally {
        if (this.managed?.generation === session.generation && session.finalizeDone) {
          this.managed = null;
        }
      }
    };
    session.preSampleFinalizePromise = run();
    return session.preSampleFinalizePromise;
  }

  private finalizeManagedSession(
    session: ManagedForegroundSession,
    options: {
      reason: 'ended' | 'boundary' | 'boundary_hold' | 'stop' | 'finish_preparation';
      stopReason?: string;
      runOfflineAsr: boolean;
      explicitForceAsr: boolean;
      allowUnboundAutoNextPause?: boolean;
    }
  ): Promise<{
    ok: boolean;
    stoppedTaskId: string | null;
    offlineAsrTriggered: boolean;
    tailConfirmed: boolean;
    warnings: string[];
  }> {
    if (options.runOfflineAsr) session.explicitRunOfflineAsr = true;
    if (options.explicitForceAsr) session.explicitForceAsr = true;
    if (session.finalizePromise) return session.finalizePromise;
    if (session.finalizeDone) {
      return Promise.resolve({
        ok: true,
        stoppedTaskId: session.taskId,
        offlineAsrTriggered: false,
        tailConfirmed: true,
        warnings: []
      });
    }
    // Iron law #1: synchronously close write gate on BOTH controller and service before any await.
    session.acceptingMedia = false;
    const service = this.requireService();
    const taskId = session.taskId;
    const expectedCaptureSessionId = session.captureSessionId;
    try {
      service.freezeSessionWrites?.(taskId, expectedCaptureSessionId, {
        cutoffAnchorSeconds: session.maxObservedAnchor ?? session.lastAnchorSeconds ?? null
      });
    } catch {
      // Best effort; subsequent identity checks still guard every side effect.
    }
    const isSameNavGen = (): boolean =>
      session.startSeq === null ||
      !this.deps.isStartSeqCurrent ||
      this.deps.isStartSeqCurrent(session.startSeq);
    const isExpectedActive = (
      state: ReturnType<ForegroundDistillServiceLike['getAutoCaptureState']>
    ): boolean => {
      if (!state.active || state.taskId !== taskId) return false;
      const liveSessionId = state.captureSessionId?.trim() || null;
      if (expectedCaptureSessionId && liveSessionId !== expectedCaptureSessionId) return false;
      if (!expectedCaptureSessionId && liveSessionId) return false;
      return true;
    };
    const triggerOfflineAsrIfEligible = (reasonLabel: string): boolean => {
      if (session.asrTriggered || !session.explicitRunOfflineAsr) return false;
      if (typeof service.runOfflineAsr !== 'function') return false;
      const task = this.deps.getTaskStore()?.getTask(taskId) ?? null;
      const effectiveAsrMode =
        task?.asrMode === 'offline' || task?.asrMode === 'realtime'
          ? task.asrMode
          : session.asrMode;
      const pendingCount = this.countOutstandingAudioChunks(taskId, session.explicitForceAsr);
      if (
        (effectiveAsrMode !== 'offline' && !session.explicitForceAsr) ||
        pendingCount <= 0 ||
        task?.status === 'cancelled'
      ) {
        return false;
      }
      session.asrTriggered = true;
      this.deps.log?.('foreground-distill-offline-asr-triggered', {
        taskId,
        reason: reasonLabel,
        pendingCount
      });
      void Promise.resolve()
        .then(() => service.runOfflineAsr!(taskId))
        .then(() => {
          this.deps.onTasksChanged?.(taskId);
          this.deps.notifyStateChanged?.();
        })
        .catch((error: unknown) => {
          const message = sanitizeMessage(error, '离线转写失败');
          this.deps.log?.('foreground-distill-offline-asr-error', {
            taskId,
            message
          });
          const store = this.deps.getTaskStore();
          const live = store?.getTask(taskId) ?? null;
          if (live && live.status !== 'cancelled' && live.status !== 'failed') {
            try {
              store?.updateTask?.({
                id: taskId,
                status: 'failed',
                error: `离线转写异常：${message}`
              });
            } catch {
              // Best effort only.
            }
          }
          this.deps.onTasksChanged?.(taskId);
          this.deps.notifyStateChanged?.();
        });
      return true;
    };
    const run = async (): Promise<{
      ok: boolean;
      stoppedTaskId: string | null;
      offlineAsrTriggered: boolean;
      tailConfirmed: boolean;
      warnings: string[];
    }> => {
      try {
        let tailConfirmed = true;
        const warnings: string[] = [];
        const active = this.activeSessionFor(service);

        // Iron law #2: proactively pause the controlled player (and auto-next
        // player ONLY when confirmed to be the same nav generation and same task/session/page).
        const boundMediaKey = (active.mediaKey ?? session.mediaKey ?? '').trim();
        const canOmitExpectedKeyOnFirstPause =
          Boolean(options.allowUnboundAutoNextPause) &&
          isSameNavGen() &&
          isExpectedActive(active) &&
          this.managed?.generation === session.generation;
        if (
          options.reason === 'ended' ||
          options.reason === 'boundary' ||
          options.reason === 'boundary_hold'
        ) {
          if (isSameNavGen()) {
            const firstPause = await this.deps
              .runWebOp({
                op: 'ensure-paused',
                ...(boundMediaKey && !canOmitExpectedKeyOnFirstPause
                  ? { expectedMediaKey: boundMediaKey }
                  : {})
              })
              .catch(() => null);
            if (firstPause?.code === 'MEDIA_MISMATCH' && !canOmitExpectedKeyOnFirstPause) {
              // P1-06: bare retry without expectedMediaKey is permitted ONLY when
              // this controller STILL owns the active session (never inactive/lost!),
              // on the same nav generation and lesson page, with confirmed auto-next.
              const activeAfterPause = this.activeSessionFor(service);
              const navStillSame = isSameNavGen();
              const sessionStillOwned =
                activeAfterPause.active &&
                isExpectedActive(activeAfterPause) &&
                this.managed?.generation === session.generation;
              const currentUrlAfterPause = (this.deps.getCurrentCourseUrl() ?? '').trim();
              const boundUrl = (session.pageUrl || session.sourceUrl || '').trim();
              const sameLessonPage =
                !boundUrl ||
                !currentUrlAfterPause ||
                this.sameLessonUrl(currentUrlAfterPause, boundUrl);
              const confirmedAutoNext =
                options.stopReason === 'tail_rewind' ||
                session.endedArmed === true ||
                session.lastEnded === true;
              if (navStillSame && sessionStillOwned && sameLessonPage && confirmedAutoNext) {
                const retryPause = await this.deps
                  .runWebOp({ op: 'ensure-paused' })
                  .catch(() => null);
                if (!retryPause?.ok) {
                  warnings.push(
                    'pause_unconfirmed：自动连播播放器未能确认暂停，请调用 control_study_player(pause)'
                  );
                }
              } else {
                warnings.push('pause_unconfirmed：检测到会话或页面已变更，未误停当前播放器');
              }
            } else if (firstPause && !firstPause.ok) {
              warnings.push('pause_unconfirmed：目标播放器未能确认暂停');
            }
          } else {
            warnings.push('pause_unconfirmed：页面已由外部切换，未误停当前播放器');
          }
        }

        // Re-check live session identity and nav generation AFTER pause await
        // before sending audio flush (never trust the pre-await `active` snapshot).
        const activeBeforeFlush = this.activeSessionFor(service);
        if (activeBeforeFlush.active && !isExpectedActive(activeBeforeFlush)) {
          const supersededWarning = '会话已变更或被新采集代次取代，未停止当前活跃会话';
          if (!warnings.includes(supersededWarning)) warnings.push(supersededWarning);
          session.finalizeDone = true;
          if (this.managed?.generation === session.generation) {
            this.managed = null;
          }
          this.deps.log?.('foreground-distill-finalize-superseded', {
            expectedTaskId: taskId,
            expectedCaptureSessionId,
            liveTaskId: activeBeforeFlush.taskId,
            liveCaptureSessionId: activeBeforeFlush.captureSessionId ?? null,
            reason: options.reason
          });
          return {
            ok: false,
            stoppedTaskId: null,
            offlineAsrTriggered: false,
            tailConfirmed,
            warnings
          };
        }

        if (isExpectedActive(activeBeforeFlush) && activeBeforeFlush.captureAudio !== false) {
          const flushOutcome = await this.deps.requestAudioFlush(taskId, 'stop', {
            ...(expectedCaptureSessionId ? { captureSessionId: expectedCaptureSessionId } : {})
          });
          const drain = await this.deps.waitForDrain(taskId, this.drainTimeoutMs);
          if (!flushOutcome.ok || !drain.drained) {
            tailConfirmed = false;
            warnings.push(FOREGROUND_TAIL_CONFIRM_TIMEOUT_TEXT);
            this.deps.log?.('foreground-distill-tail-incomplete', {
              taskId,
              captureSessionId: expectedCaptureSessionId,
              reason: options.reason,
              flushTimedOut: !flushOutcome.ok,
              drained: drain.drained,
              timedOut: drain.timedOut,
              pendingChunks: drain.pendingChunks,
              warning: FOREGROUND_TAIL_CONFIRM_TIMEOUT_TEXT
            });
            this.persistTailWarning(taskId, FOREGROUND_TAIL_CONFIRM_TIMEOUT_TEXT);
          }
        }
        const activeAfterFlush = this.activeSessionFor(service);
        if (activeAfterFlush.active && !isExpectedActive(activeAfterFlush)) {
          const supersededWarning = '会话已变更或被新采集代次取代，未停止当前活跃会话';
          if (!warnings.includes(supersededWarning)) warnings.push(supersededWarning);
          session.finalizeDone = true;
          if (this.managed?.generation === session.generation) {
            this.managed = null;
          }
          this.deps.log?.('foreground-distill-finalize-superseded', {
            expectedTaskId: taskId,
            expectedCaptureSessionId,
            liveTaskId: activeAfterFlush.taskId,
            liveCaptureSessionId: activeAfterFlush.captureSessionId ?? null,
            reason: options.reason
          });
          return {
            ok: false,
            stoppedTaskId: null,
            offlineAsrTriggered: false,
            tailConfirmed,
            warnings
          };
        }
        // Send manual-stop marker right before stopWebDistill/broadcast (after
        // verifying no newer task or captureSessionId replaced this session) so
        // autoStartOnPlay never races ahead to reopen recording.
        if (
          (options.reason === 'stop' ||
            options.reason === 'finish_preparation' ||
            options.reason === 'ended' ||
            options.reason === 'boundary' ||
            options.reason === 'boundary_hold') &&
          (!activeAfterFlush.active || isExpectedActive(activeAfterFlush))
        ) {
          this.deps.notifyManualStop?.({
            url: session.sourceUrl,
            mediaKey: session.mediaKey,
            videoId: session.videoId,
            stopped: true
          });
        }
        const stopResult = await service.stopWebDistill({
          expectedTaskId: taskId,
          ...(expectedCaptureSessionId ? { expectedCaptureSessionId } : {}),
          stopReason: options.stopReason ?? options.reason,
          ...(!tailConfirmed ? { tailUnconfirmedWarning: FOREGROUND_TAIL_CONFIRM_TIMEOUT_TEXT } : {})
        });
        session.finalizeDone = true;
        this.lastFinalizedTask = {
          taskId,
          captureSessionId: expectedCaptureSessionId
        };
        if (this.managed?.generation === session.generation) {
          this.managed = null;
        }
        if (!stopResult.ok && stopResult.stoppedTaskId === null) {
          const supersededWarning = '会话已变更或被新采集代次取代，未停止当前活跃会话';
          if (!warnings.includes(supersededWarning)) warnings.push(supersededWarning);
          this.deps.notifyStateChanged?.();
          return {
            ok: false,
            stoppedTaskId: null,
            offlineAsrTriggered: false,
            tailConfirmed,
            warnings
          };
        }
        this.deps.notifyStateChanged?.();
        this.deps.onTasksChanged?.(taskId);

        const offlineAsrTriggered = triggerOfflineAsrIfEligible(options.reason);
        if (!tailConfirmed) {
          this.deps.toast?.('info', FOREGROUND_TAIL_CONFIRM_TIMEOUT_TEXT);
        } else if (
          (options.reason === 'ended' || options.reason === 'boundary' || options.reason === 'boundary_hold') &&
          stopResult.stoppedTaskId
        ) {
          this.deps.toast?.(
            'info',
            offlineAsrTriggered
              ? '视频已播完，已自动暂停封口并提交离线转写'
              : '视频已到达边界，已自动暂停并封口'
          );
        }
        return {
          ok: stopResult.ok,
          stoppedTaskId: stopResult.stoppedTaskId ?? taskId,
          offlineAsrTriggered,
          tailConfirmed,
          warnings
        };
      } finally {
        if (this.managed?.generation === session.generation && session.finalizeDone) {
          this.managed = null;
        }
      }
    };
    session.finalizePromise = run();
    return session.finalizePromise;
  }

  private requireActiveMatchingTask(
    service: ForegroundDistillServiceLike,
    requestedTaskId?: string
  ): {
    taskId: string;
    active: ReturnType<ForegroundDistillServiceLike['getAutoCaptureState']>;
  } {
    const active = this.activeSessionFor(service);
    if (!active.active || !active.taskId) {
      const lifecycle = safeLifecycle(service, requestedTaskId);
      throw new ForegroundDistillError(
        409,
        'NO_ACTIVE_SESSION',
        '当前没有活跃的前台内置浏览器蒸馏会话',
        {
          ...(lifecycle ? { phase: lifecycle.phase, allowed_actions: lifecycle.allowedActions } : {}),
          ...(requestedTaskId ? { task_id: requestedTaskId } : {})
        }
      );
    }
    if (requestedTaskId && requestedTaskId !== active.taskId) {
      const lifecycle = safeLifecycle(service, requestedTaskId);
      throw new ForegroundDistillError(
        409,
        'TASK_MISMATCH',
        '指定的 task_id 与当前活跃前台蒸馏会话不匹配',
        {
          task_id: active.taskId,
          ...(lifecycle ? { phase: lifecycle.phase, allowed_actions: lifecycle.allowedActions } : {})
        }
      );
    }
    return { taskId: active.taskId, active };
  }

  async control(input: ForegroundControlActionInput): Promise<ForegroundControlActionResult> {
    if (this.deps.isQuitting?.()) {
      throw new ForegroundDistillError(503, 'FEATURE_UNAVAILABLE', '应用正在退出，暂不接受控制请求');
    }
    const service = this.requireService();

    if (
      (input.action === 'stop' || input.action === 'pause' || input.action === 'finish_preparation') &&
      this.managed?.preSampleFinalizePromise &&
      (!input.taskId || this.managed.taskId === input.taskId)
    ) {
      const joining = this.managed;
      if (input.action === 'finish_preparation') {
        throw new ForegroundDistillError(
          409,
          'AWAITING_STRATEGY',
          '预采样任务不能直接结束备料，请等待进入 awaiting_strategy 后调用 continue_capture',
          { task_id: joining.taskId, phase: 'draining_preview', allowed_actions: ['get_task'] }
        );
      }
      if (input.action === 'pause') {
        return {
          ok: true,
          action: 'pause',
          task_id: joining.taskId,
          finalizing: true,
          already_stopped: true,
          phase: 'draining_preview',
          allowed_actions: ['get_task'],
          task: this.deps.getTaskStore()?.getTask(joining.taskId) ?? null
        };
      }
      const joined = await joining.preSampleFinalizePromise!;
      return {
        ok: true,
        action: 'stop',
        task_id: joining.taskId,
        stopped: joined.ok,
        already_stopped: joining.finalizeDone,
        phase: joined.awaitingStrategy ? 'awaiting_strategy' : 'draining_preview',
        allowed_actions: joined.awaitingStrategy
          ? ['continue_capture', 'cancel', 'get_task']
          : ['get_task'],
        tail_confirmed: joined.tailConfirmed,
        ...(joined.warnings.length > 0 ? { warnings: joined.warnings } : {}),
        task: this.deps.getTaskStore()?.getTask(joining.taskId) ?? null
      };
    }

    if (
      (input.action === 'stop' || input.action === 'pause' || input.action === 'finish_preparation') &&
      this.managed?.finalizePromise &&
      (!input.taskId || this.managed.taskId === input.taskId)
    ) {
      const joining = this.managed;
      if (input.action === 'pause') {
        return {
          ok: true,
          action: 'pause',
          task_id: joining.taskId,
          finalizing: true,
          already_stopped: true,
          phase: 'draining',
          allowed_actions: ['stop', 'cancel', 'get_task'],
          task: this.deps.getTaskStore()?.getTask(joining.taskId) ?? null
        };
      }
      // Merge explicit offline-ASR intent BEFORE awaiting the existing finalizePromise.
      const wantsOfflineAsr =
        input.action === 'finish_preparation' || input.autoRunOfflineAsr === true;
      if (wantsOfflineAsr) {
        joining.explicitRunOfflineAsr = true;
        joining.explicitForceAsr = true;
      }
      const joined = await joining.finalizePromise!;
      let offlineAsrTriggered = joined.offlineAsrTriggered;
      if (
        wantsOfflineAsr &&
        !joining.asrTriggered &&
        joining.finalizeDone &&
        joined.stoppedTaskId !== null &&
        typeof service.runOfflineAsr === 'function'
      ) {
        const liveTask = this.deps.getTaskStore()?.getTask(joining.taskId) ?? null;
        const pendingCount = this.countOutstandingAudioChunks(joining.taskId, true);
        if (pendingCount > 0 && liveTask?.status !== 'cancelled') {
          joining.asrTriggered = true;
          offlineAsrTriggered = true;
          this.deps.log?.('foreground-distill-offline-asr-triggered', {
            taskId: joining.taskId,
            reason: `${input.action}-joined`,
            pendingCount
          });
          void Promise.resolve()
            .then(() => service.runOfflineAsr!(joining.taskId))
            .then(() => {
              this.deps.onTasksChanged?.(joining.taskId);
              this.deps.notifyStateChanged?.();
            })
            .catch((error: unknown) => {
              const message = sanitizeMessage(error, '离线转写失败');
              this.deps.log?.('foreground-distill-offline-asr-error', {
                taskId: joining.taskId,
                message
              });
              const store = this.deps.getTaskStore();
              const live = store?.getTask(joining.taskId) ?? null;
              if (live && live.status !== 'cancelled' && live.status !== 'failed') {
                try {
                  store?.updateTask?.({
                    id: joining.taskId,
                    status: 'failed',
                    error: `离线转写异常：${message}`
                  });
                } catch {
                  // Best effort only.
                }
              }
              this.deps.onTasksChanged?.(joining.taskId);
              this.deps.notifyStateChanged?.();
            });
        }
      }
      const liveLifecycle = safeLifecycle(service, joining.taskId);
      const stillDraining = liveLifecycle?.phase === 'draining';
      const resolvedPhase = liveLifecycle?.phase ?? (joining.finalizeDone ? 'sealed' : 'draining');
      const allowedActions = liveLifecycle?.allowedActions ?? ['get_task'];
      return {
        ok: true,
        action: input.action,
        task_id: joining.taskId,
        stopped: joined.ok,
        ...(stillDraining ? { finalizing: true } : { already_stopped: joining.finalizeDone }),
        phase: resolvedPhase,
        allowed_actions: allowedActions,
        offline_asr_triggered: offlineAsrTriggered,
        tail_confirmed: joined.tailConfirmed,
        ...(joined.warnings.length > 0 ? { warnings: joined.warnings } : {}),
        task: this.deps.getTaskStore()?.getTask(joining.taskId) ?? null
      };
    }

    if (input.action === 'stop' || input.action === 'pause') {
      const activeProbe = this.activeSessionFor(service);
      if (!activeProbe.active || (input.taskId && activeProbe.taskId !== input.taskId)) {
        const lifecycle = safeLifecycle(service, input.taskId);
        if (lifecycle && lifecycle.taskId && lifecycle.phase === 'draining') {
          return {
            ok: true,
            action: input.action,
            task_id: lifecycle.taskId,
            stopped: input.action === 'stop',
            finalizing: true,
            phase: 'draining',
            allowed_actions: lifecycle.allowedActions,
            task: this.deps.getTaskStore()?.getTask(lifecycle.taskId) ?? null
          };
        }
        if (
          input.action === 'stop' &&
          input.taskId &&
          lifecycle &&
          (lifecycle.phase === 'sealed' ||
            lifecycle.phase === 'asr' ||
            lifecycle.phase === 'ready' ||
            lifecycle.phase === 'cancelled' ||
            lifecycle.phase === 'failed')
        ) {
          return {
            ok: true,
            action: 'stop',
            task_id: input.taskId,
            stopped: false,
            already_stopped: true,
            phase: lifecycle.phase,
            allowed_actions: lifecycle.allowedActions,
            task: this.deps.getTaskStore()?.getTask(input.taskId) ?? null
          };
        }
        if (input.action === 'stop' && input.taskId && !lifecycle) {
          const existing = this.deps.getTaskStore()?.getTask(input.taskId) ?? null;
          if (
            existing &&
            (existing.status === 'ready_for_agent' ||
              existing.status === 'distilled' ||
              existing.status === 'cancelled' ||
              existing.status === 'failed')
          ) {
            return {
              ok: true,
              action: 'stop',
              task_id: input.taskId,
              stopped: false,
              already_stopped: true,
              phase:
                existing.status === 'ready_for_agent' || existing.status === 'distilled'
                  ? 'ready'
                  : existing.status,
              allowed_actions: [],
              task: existing
            };
          }
          if (this.lastFinalizedTask?.taskId === input.taskId) {
            return {
              ok: true,
              action: 'stop',
              task_id: input.taskId,
              stopped: false,
              already_stopped: true,
              phase: 'sealed',
              allowed_actions: [],
              task: existing
            };
          }
        }
      }
    }

    if (input.action === 'finish_preparation') {
      const active = this.activeSessionFor(service);
      if (active.active && active.taskId && (!input.taskId || active.taskId === input.taskId)) {
        const session = this.ensureManagedSession(active.taskId, active);
        if (session.preSample) {
          throw new ForegroundDistillError(
            409,
            'AWAITING_STRATEGY',
            '预采样任务不能直接结束备料，请等待进入 awaiting_strategy 后调用 continue_capture',
            { task_id: active.taskId, phase: 'awaiting_strategy', allowed_actions: ['continue_capture', 'cancel', 'get_task'] }
          );
        }
        const stopped = await this.finalizeManagedSession(session, {
          reason: 'finish_preparation',
          runOfflineAsr: true,
          explicitForceAsr: true
        });
        const task = this.deps.getTaskStore()?.getTask(active.taskId) ?? null;
        return {
          ok: true,
          action: 'finish_preparation',
          task_id: active.taskId,
          stopped: stopped.ok,
          offline_asr_triggered: stopped.offlineAsrTriggered,
          tail_confirmed: stopped.tailConfirmed,
          ...(stopped.warnings.length > 0 ? { warnings: stopped.warnings } : {}),
          task
        };
      }
      if (!input.taskId) {
        const lifecycle = safeLifecycle(service);
        throw new ForegroundDistillError(
          409,
          'NO_ACTIVE_SESSION',
          '当前没有活跃前台蒸馏会话；若要结束已中断任务，请传入 task_id',
          lifecycle ? { phase: lifecycle.phase, allowed_actions: lifecycle.allowedActions } : {}
        );
      }
      const existing = this.deps.getTaskStore()?.getTask(input.taskId) ?? null;
      if (!existing) {
        throw new ForegroundDistillError(404, 'TASK_NOT_FOUND', '任务不存在', {
          task_id: input.taskId
        });
      }
      if (isTaskAwaitingStrategy(existing)) {
        throw new ForegroundDistillError(
          409,
          'AWAITING_STRATEGY',
          '该任务正在等待预采样策略确认，请调用 continue_capture 继续采集或移除任务',
          {
            task_id: input.taskId,
            phase: 'awaiting_strategy',
            allowed_actions: ['continue_capture', 'cancel', 'get_task']
          }
        );
      }
      const lifecycle = safeLifecycle(service, input.taskId);
      if (lifecycle?.phase === 'draining') {
        return {
          ok: true,
          action: 'finish_preparation',
          task_id: input.taskId,
          finalizing: true,
          phase: 'draining',
          allowed_actions: lifecycle.allowedActions,
          task: existing
        };
      }
      if (typeof service.finishInterruptedPreparation !== 'function') {
        throw new ForegroundDistillError(
          503,
          'FEATURE_UNAVAILABLE',
          '当前后端不支持结束已中断备料任务'
        );
      }
      const result = await service.finishInterruptedPreparation(input.taskId, {
        asyncOfflineAsr: true
      });
      if (!result.ok) {
        throw new ForegroundDistillError(
          409,
          'INVALID_STATE',
          sanitizeMessage(result.error, '结束备料失败'),
          { task_id: input.taskId }
        );
      }
      this.deps.notifyStateChanged?.();
      this.deps.onTasksChanged?.(input.taskId);
      return {
        ok: true,
        action: 'finish_preparation',
        task_id: input.taskId,
        stopped: false,
        offline_asr_triggered: result.offlineAsrTriggered === true,
        task: result.task ?? this.deps.getTaskStore()?.getTask(input.taskId) ?? null
      };
    }

    const { taskId, active } = this.requireActiveMatchingTask(service, input.taskId);
    const session = this.ensureManagedSession(taskId, active);

    if (input.action === 'stop') {
      if (session.preSample) {
        const stopped = await this.finalizePreSampleManagedSession(session, {
          stopReason: 'stop',
          capturedSeconds: session.lastAnchorSeconds
        });
        const task = this.deps.getTaskStore()?.getTask(taskId) ?? null;
        return {
          ok: true,
          action: 'stop',
          task_id: taskId,
          stopped: stopped.ok,
          phase: stopped.awaitingStrategy ? 'awaiting_strategy' : 'draining_preview',
          allowed_actions: stopped.awaitingStrategy
            ? ['continue_capture', 'cancel', 'get_task']
            : ['get_task'],
          tail_confirmed: stopped.tailConfirmed,
          ...(stopped.warnings.length > 0 ? { warnings: stopped.warnings } : {}),
          task
        };
      }
      const shouldRunAsr =
        input.autoRunOfflineAsr !== undefined
          ? input.autoRunOfflineAsr
          : session.autoRunOfflineAsr;
      const stopped = await this.finalizeManagedSession(session, {
        reason: 'stop',
        runOfflineAsr: shouldRunAsr,
        explicitForceAsr: input.autoRunOfflineAsr === true
      });
      const task = this.deps.getTaskStore()?.getTask(taskId) ?? null;
      return {
        ok: true,
        action: 'stop',
        task_id: taskId,
        stopped: stopped.ok,
        offline_asr_triggered: stopped.offlineAsrTriggered,
        tail_confirmed: stopped.tailConfirmed,
        ...(stopped.warnings.length > 0 ? { warnings: stopped.warnings } : {}),
        task
      };
    }

    if (input.action === 'update') {
      const hasAny =
        input.outputMuted !== undefined ||
        input.playbackRate !== undefined ||
        input.autoFinalizeOnEnded !== undefined ||
        input.autoRunOfflineAsr !== undefined;
      if (!hasAny) {
        throw new ForegroundDistillError(
          400,
          'INVALID_ARGUMENT',
          'update 操作至少需要提供一个修改项'
        );
      }
      if (input.playbackRate !== undefined) {
        if (
          typeof input.playbackRate !== 'number' ||
          !Number.isFinite(input.playbackRate) ||
          input.playbackRate < 0.25 ||
          input.playbackRate > 4
        ) {
          throw new ForegroundDistillError(
            400,
            'INVALID_ARGUMENT',
            'playback_rate 必须是 0.25–4.0 之间的数字'
          );
        }
      }
      const wantsPlayerControl =
        input.outputMuted !== undefined || input.playbackRate !== undefined;
      let expectedMediaKey: string | undefined;
      let freshGuardProbe: PlaybackState | null = null;
      if (wantsPlayerControl) {
        const guard = await this.assertSessionControlsCurrentPlayer(
          session,
          active,
          input.playbackRate !== undefined ? '调整当前播放器倍速或外放静音' : '修改当前页面外放静音'
        );
        expectedMediaKey = guard.expectedMediaKey;
        freshGuardProbe = guard.freshProbe;
      }
      if (input.playbackRate !== undefined) {
        const rate = clampRate(input.playbackRate);
        const rateRes = await this.deps.runWebOp({
          op: 'set-rate',
          rate,
          ...(expectedMediaKey ? { expectedMediaKey } : {})
        });
        if (rateRes.code === 'MEDIA_MISMATCH') {
          throw new ForegroundDistillError(
            409,
            'TASK_MISMATCH',
            '当前视频媒体身份与目标任务不一致，拒绝调整当前播放器倍速',
            { task_id: taskId }
          );
        }
        if (!rateRes.ok) {
          throw new ForegroundDistillError(
            422,
            'VIDEO_NOT_READY',
            sanitizeMessage(rateRes.error, '调节倍速失败'),
            { task_id: taskId }
          );
        }
        session.playbackRate = rate;
      }
      if (input.outputMuted !== undefined) {
        session.outputMuted = this.deps.setOutputMuted(Boolean(input.outputMuted));
      }
      if (input.autoFinalizeOnEnded !== undefined) {
        session.autoFinalizeOnEnded = Boolean(input.autoFinalizeOnEnded);
      }
      if (input.autoRunOfflineAsr !== undefined) {
        session.autoRunOfflineAsr = Boolean(input.autoRunOfflineAsr);
      }
      const probe = (await this.deps.probePlayback(700).catch(() => null)) ?? freshGuardProbe;
      this.deps.notifyStateChanged?.();
      return {
        ok: true,
        action: 'update',
        task_id: taskId,
        foreground_control: this.buildSnapshot(taskId, probe)
      };
    }

    if (input.action === 'play') {
      const guard = await this.assertSessionControlsCurrentPlayer(
        session,
        active,
        '起播当前播放器'
      );
      const res = await this.deps.runWebOp({
        op: 'ensure-playing',
        ...(guard.expectedMediaKey ? { expectedMediaKey: guard.expectedMediaKey } : {})
      });
      if (res.code === 'MEDIA_MISMATCH') {
        throw new ForegroundDistillError(
          409,
          'TASK_MISMATCH',
          '当前视频媒体身份与目标任务不一致，拒绝起播当前播放器',
          { task_id: taskId }
        );
      }
      if (!res.ok) {
        throw new ForegroundDistillError(
          422,
          'VIDEO_NOT_READY',
          sanitizeMessage(res.error, '起播视频失败'),
          { task_id: taskId }
        );
      }
      const probe = (await this.deps.probePlayback(700).catch(() => null)) ?? guard.freshProbe;
      this.deps.notifyStateChanged?.();
      return {
        ok: true,
        action: 'play',
        task_id: taskId,
        foreground_control: this.buildSnapshot(taskId, probe)
      };
    }

    if (input.action === 'pause') {
      const guard = await this.assertSessionControlsCurrentPlayer(
        session,
        active,
        '暂停当前播放器'
      );
      const res = await this.deps.runWebOp({
        op: 'ensure-paused',
        ...(guard.expectedMediaKey ? { expectedMediaKey: guard.expectedMediaKey } : {})
      });
      if (res.code === 'MEDIA_MISMATCH') {
        throw new ForegroundDistillError(
          409,
          'TASK_MISMATCH',
          '当前视频媒体身份与目标任务不一致，拒绝暂停当前播放器',
          { task_id: taskId }
        );
      }
      if (!res.ok) {
        throw new ForegroundDistillError(
          422,
          'VIDEO_NOT_READY',
          sanitizeMessage(res.error, '暂停视频失败'),
          { task_id: taskId }
        );
      }
      const probe = (await this.deps.probePlayback(700).catch(() => null)) ?? guard.freshProbe;
      this.deps.notifyStateChanged?.();
      return {
        ok: true,
        action: 'pause',
        task_id: taskId,
        foreground_control: this.buildSnapshot(taskId, probe)
      };
    }

    throw new ForegroundDistillError(400, 'INVALID_ARGUMENT', '未知的控制动作');
  }
}
