import * as jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { sanitizeOutwardUrl } from '../shared/url';
import type { CaptureSourceKind, WebOpCommand, WebOpResult } from '../shared/webOps';

export type StudyPlayerAction = 'open' | 'seek' | 'play' | 'pause' | 'update' | 'capture_frame';

export interface PlayerMediaIdentity {
  mediaKey?: string | null;
  title?: string | null;
  author?: string | null;
  singleVideoUrl?: string | null;
  pageUrl?: string | null;
  identityConflict?: boolean;
}

export interface PlayerPlaybackSnapshot {
  available: boolean;
  fresh?: boolean;
  pageUrl?: string | null;
  currentTime?: number | null;
  duration?: number | null;
  paused?: boolean | null;
  ended?: boolean | null;
  readyState?: number | null;
  playbackRate?: number | null;
  outputMuted?: boolean | null;
  mediaIdentity?: PlayerMediaIdentity | null;
}

export interface ActiveCaptureInfo {
  active: boolean;
  taskId?: string | null;
  mediaKey?: string | null;
  paused?: boolean;
}

export interface SideEffectFreeFrameCaptureResult {
  ok: true;
  buffer: Buffer;
  mimeType?: string;
  width?: number;
  height?: number;
  currentTime?: number | null;
  duration?: number | null;
  paused?: boolean;
  readyState?: number;
  sourceKind?: CaptureSourceKind;
  mediaIdentity?: PlayerMediaIdentity | null;
  pageUrl?: string | null;
}

export interface SideEffectFreeFrameCaptureFailure {
  ok: false;
  code?: string;
  error: string;
}

export interface AppendSupplementalFrameInput {
  taskId: string;
  jpeg: Buffer;
  anchorSeconds: number;
  mediaIdentity: PlayerMediaIdentity;
  width: number;
  height: number;
}

export interface AppendSupplementalFrameResult {
  card_id: string;
  task_id: string;
  pack_id?: string | null;
  frame_count?: number;
}

export interface StudyPlayerControllerDeps {
  openUrl(url: string): Promise<void>;
  execOp(command: WebOpCommand): Promise<WebOpResult>;
  captureVideoFrame(): Promise<SideEffectFreeFrameCaptureResult | SideEffectFreeFrameCaptureFailure>;
  readPlayback?(): Promise<PlayerPlaybackSnapshot>;
  getActiveCapture?(): ActiveCaptureInfo | null;
  appendSupplementalFrame?(
    input: AppendSupplementalFrameInput
  ): Promise<AppendSupplementalFrameResult>;
  validateUrl?(url: string): { ok: true } | { ok: false; error: string };
  seekToleranceSeconds?: number;
  jpegQuality?: number;
}

export interface StudyPlayerControlResponse {
  status: number;
  body: Record<string, unknown>;
}

const TASK_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const ALLOWED_KEYS = new Set([
  'action',
  'url',
  'time_s',
  'autoplay',
  'output_muted',
  'playback_rate',
  'append_to_task_id',
  'expected_media_key'
]);
const ALLOWED_ACTIONS = new Set<StudyPlayerAction>([
  'open',
  'seek',
  'play',
  'pause',
  'update',
  'capture_frame'
]);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEFAULT_SEEK_TOLERANCE_SECONDS = 0.15;
const DEFAULT_JPEG_QUALITY = 85;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127 || (code >= 128 && code <= 159)) return true;
  }
  return false;
}

function isValidHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 8192 || hasControlChar(trimmed)) return false;
  if (!/^https?:\/\//i.test(trimmed) || /\s/.test(trimmed) || trimmed.includes('\\')) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

function fail(
  status: number,
  code: string,
  error: string,
  extra: Record<string, unknown> = {}
): StudyPlayerControlResponse {
  return {
    status,
    body: {
      ok: false,
      code,
      error,
      ...extra
    }
  };
}

function normalizedKey(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function safeOutwardUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  return sanitizeOutwardUrl(raw) ?? null;
}

function isPngBuffer(buf: Buffer): boolean {
  return buf.length >= PNG_SIGNATURE.length && buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);
}

function isJpegBuffer(buf: Buffer): boolean {
  return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

function transcodeToVerifiedJpeg(
  raw: Buffer,
  quality: number
): { ok: true; jpeg: Buffer; width: number; height: number } | { ok: false; error: string } {
  if (!Buffer.isBuffer(raw) || raw.length === 0) {
    return { ok: false, error: '视频截图为空' };
  }
  if (isPngBuffer(raw)) {
    try {
      const png = PNG.sync.read(raw);
      if (png.width <= 0 || png.height <= 0 || png.data.length === 0) {
        return { ok: false, error: 'PNG 截图尺寸无效' };
      }
      const rgba = Buffer.from(png.data);
      // Composite transparent pixels onto white so JPEG output matches the browser canvas.
      for (let offset = 0; offset < rgba.length; offset += 4) {
        const alpha = (rgba[offset + 3] ?? 255) / 255;
        if (alpha === 1) continue;
        for (let channel = 0; channel < 3; channel += 1) {
          rgba[offset + channel] = Math.round(
            (rgba[offset + channel] ?? 0) * alpha + 255 * (1 - alpha)
          );
        }
        rgba[offset + 3] = 255;
      }
      const encoded = jpeg.encode({ data: rgba, width: png.width, height: png.height }, quality);
      const out = Buffer.from(encoded.data);
      if (out.length === 0 || !isJpegBuffer(out)) {
        return { ok: false, error: 'PNG 转码 JPEG 失败' };
      }
      return { ok: true, jpeg: out, width: png.width, height: png.height };
    } catch (error) {
      return {
        ok: false,
        error: `PNG 解码或 JPEG 编码失败：${error instanceof Error ? error.message : String(error)}`
      };
    }
  }
  if (isJpegBuffer(raw)) {
    try {
      const decoded = jpeg.decode(raw, { useTArray: true, maxMemoryUsageInMB: 128 });
      if (decoded.width <= 0 || decoded.height <= 0 || decoded.data.length === 0) {
        return { ok: false, error: 'JPEG 截图尺寸无效' };
      }
      return { ok: true, jpeg: raw, width: decoded.width, height: decoded.height };
    } catch (error) {
      return {
        ok: false,
        error: `JPEG 校验失败：${error instanceof Error ? error.message : String(error)}`
      };
    }
  }
  return { ok: false, error: '视频截图格式不支持（仅接受真实 PNG 或 JPEG 字节）' };
}

function statusForOpFailure(code: string | undefined): number {
  if (code === 'INVALID_ARGUMENT' || code === 'OUT_OF_RANGE') return 400;
  if (code === 'MEDIA_MISMATCH' || code === 'TASK_BUSY') return 409;
  if (code === 'NO_VIDEO' || code === 'NOT_SEEKABLE' || code === 'MEDIA_NOT_READY') return 422;
  if (code === 'SEEK_TIMEOUT') return 504;
  return 422;
}

function projectPlayback(snapshot: PlayerPlaybackSnapshot | null): Record<string, unknown> | null {
  if (!snapshot) return null;
  const mediaKey = normalizedKey(snapshot.mediaIdentity?.mediaKey);
  const title =
    typeof snapshot.mediaIdentity?.title === 'string' && snapshot.mediaIdentity.title.trim()
      ? snapshot.mediaIdentity.title.trim()
      : null;
  const pageUrl = safeOutwardUrl(snapshot.pageUrl ?? snapshot.mediaIdentity?.pageUrl);
  return {
    available: snapshot.available === true,
    fresh: snapshot.fresh !== false,
    ...(pageUrl ? { page_url: pageUrl } : {}),
    current_time_s:
      typeof snapshot.currentTime === 'number' && Number.isFinite(snapshot.currentTime)
        ? snapshot.currentTime
        : null,
    duration_s:
      typeof snapshot.duration === 'number' && Number.isFinite(snapshot.duration)
        ? snapshot.duration
        : null,
    paused: typeof snapshot.paused === 'boolean' ? snapshot.paused : null,
    ended: typeof snapshot.ended === 'boolean' ? snapshot.ended : null,
    playback_rate:
      typeof snapshot.playbackRate === 'number' && Number.isFinite(snapshot.playbackRate)
        ? snapshot.playbackRate
        : null,
    output_muted: typeof snapshot.outputMuted === 'boolean' ? snapshot.outputMuted : null,
    media_key: mediaKey || null,
    media_title: title
  };
}

function identityMatches(
  beforeKey: string,
  afterKey: string,
  expectedKey: string
): boolean {
  if (expectedKey && (!afterKey || afterKey !== expectedKey)) return false;
  if (beforeKey && afterKey && beforeKey !== afterKey) return false;
  if (beforeKey && !afterKey) return false;
  return true;
}

export function createStudyPlayerController(deps: StudyPlayerControllerDeps) {
  const toleranceSeconds =
    typeof deps.seekToleranceSeconds === 'number' &&
    Number.isFinite(deps.seekToleranceSeconds) &&
    deps.seekToleranceSeconds > 0 &&
    deps.seekToleranceSeconds <= 5
      ? deps.seekToleranceSeconds
      : DEFAULT_SEEK_TOLERANCE_SECONDS;
  const jpegQuality =
    typeof deps.jpegQuality === 'number' &&
    Number.isFinite(deps.jpegQuality) &&
    deps.jpegQuality >= 40 &&
    deps.jpegQuality <= 100
      ? Math.round(deps.jpegQuality)
      : DEFAULT_JPEG_QUALITY;

  const readPlaybackSafe = async (): Promise<PlayerPlaybackSnapshot | null> => {
    if (!deps.readPlayback) return null;
    try {
      return await deps.readPlayback();
    } catch {
      return null;
    }
  };

  async function control(rawInput: unknown): Promise<StudyPlayerControlResponse> {
    if (!isRecord(rawInput)) {
      return fail(400, 'INVALID_ARGUMENT', 'control_study_player 参数必须是对象');
    }
    const unknown = Object.keys(rawInput).filter((key) => !ALLOWED_KEYS.has(key));
    if (unknown.length > 0) {
      return fail(400, 'INVALID_ARGUMENT', `control_study_player 包含未知参数：${unknown.join(', ')}`);
    }
    const actionRaw = rawInput.action;
    if (typeof actionRaw !== 'string' || !ALLOWED_ACTIONS.has(actionRaw as StudyPlayerAction)) {
      return fail(
        400,
        'INVALID_ARGUMENT',
        'action 必须是 open / seek / play / pause / update / capture_frame 之一'
      );
    }
    const action = actionRaw as StudyPlayerAction;
    const expectedMediaKey =
      rawInput.expected_media_key === undefined
        ? ''
        : typeof rawInput.expected_media_key === 'string'
          ? rawInput.expected_media_key.trim()
          : '';
    if (
      rawInput.expected_media_key !== undefined &&
      (typeof rawInput.expected_media_key !== 'string' || !expectedMediaKey)
    ) {
      return fail(400, 'INVALID_ARGUMENT', 'expected_media_key 必须是非空字符串');
    }

    const activeCapture = deps.getActiveCapture?.() ?? null;

    if (action === 'open') {
      if (Object.hasOwn(rawInput, 'append_to_task_id')) {
        return fail(400, 'INVALID_ARGUMENT', 'action="open" 不接受 append_to_task_id');
      }
      if (Object.hasOwn(rawInput, 'expected_media_key')) {
        return fail(400, 'INVALID_ARGUMENT', 'action="open" 不接受 expected_media_key');
      }
      if (typeof rawInput.url !== 'string' || !isValidHttpUrl(rawInput.url)) {
        return fail(400, 'INVALID_ARGUMENT', 'open 的 url 必须是合法的 http/https 地址（不含凭据）');
      }
      const url = rawInput.url.trim();
      if (deps.validateUrl) {
        const verdict = deps.validateUrl(url);
        if (!verdict.ok) {
          return fail(400, 'INVALID_ARGUMENT', verdict.error);
        }
      }
      let timeS: number | undefined;
      if (rawInput.time_s !== undefined) {
        if (typeof rawInput.time_s !== 'number' || !Number.isFinite(rawInput.time_s) || rawInput.time_s < 0) {
          return fail(400, 'INVALID_ARGUMENT', 'time_s 必须是非负有限数字');
        }
        timeS = rawInput.time_s;
      }
      if (rawInput.autoplay !== undefined && typeof rawInput.autoplay !== 'boolean') {
        return fail(400, 'INVALID_ARGUMENT', 'autoplay 必须是 boolean');
      }
      if (rawInput.output_muted !== undefined && typeof rawInput.output_muted !== 'boolean') {
        return fail(400, 'INVALID_ARGUMENT', 'output_muted 必须是 boolean');
      }
      let playbackRate: number | undefined;
      if (rawInput.playback_rate !== undefined) {
        if (
          typeof rawInput.playback_rate !== 'number' ||
          !Number.isFinite(rawInput.playback_rate) ||
          rawInput.playback_rate < 0.25 ||
          rawInput.playback_rate > 4
        ) {
          return fail(400, 'INVALID_ARGUMENT', 'playback_rate 必须是 0.25–4 之间的数字');
        }
        playbackRate = rawInput.playback_rate;
      }
      if (activeCapture?.active) {
        return fail(409, 'TASK_BUSY', '当前已有活跃采集任务正在录制，已拒绝切换课程源', {
          ...(activeCapture.taskId ? { task_id: activeCapture.taskId } : {})
        });
      }
      const autoplay = rawInput.autoplay === true;
      const outputMuted = rawInput.output_muted !== false;

      const muteResult = await deps.execOp({ op: 'set-output-muted', muted: outputMuted });
      if (!muteResult.ok) {
        return fail(
          statusForOpFailure(muteResult.code),
          muteResult.code ?? 'MUTE_FAILED',
          muteResult.error ?? '设置静音状态失败'
        );
      }
      try {
        await deps.openUrl(url);
      } catch (error) {
        return fail(
          502,
          'OPEN_FAILED',
          `打开课程页面失败：${error instanceof Error ? error.message : String(error)}`
        );
      }
      if (playbackRate !== undefined) {
        const rateResult = await deps.execOp({ op: 'set-rate', rate: playbackRate });
        if (!rateResult.ok) {
          return fail(
            statusForOpFailure(rateResult.code),
            rateResult.code ?? 'SET_RATE_FAILED',
            rateResult.error ?? '设置播放倍速失败'
          );
        }
      }
      let seekResult: WebOpResult | null = null;
      if (timeS !== undefined) {
        seekResult = await deps.execOp({
          op: 'seek-absolute',
          seconds: timeS,
          pauseFirst: true,
          toleranceSeconds
        });
        if (!seekResult.ok) {
          return fail(
            statusForOpFailure(seekResult.code),
            seekResult.code ?? 'SEEK_FAILED',
            seekResult.error ?? '打开页面后精确定位失败',
            {
              ...(seekResult.actualTime !== undefined ? { actual_time_s: seekResult.actualTime } : {}),
              ...(seekResult.duration !== undefined ? { duration_s: seekResult.duration } : {})
            }
          );
        }
      }
      const playPauseResult = await deps.execOp({
        op: autoplay ? 'ensure-playing' : 'ensure-paused'
      });
      if (!playPauseResult.ok) {
        return fail(
          statusForOpFailure(playPauseResult.code),
          playPauseResult.code ?? (autoplay ? 'PLAY_FAILED' : 'PAUSE_FAILED'),
          playPauseResult.error ?? (autoplay ? '起播失败' : '暂停失败')
        );
      }
      const snapshot = await readPlaybackSafe();
      const player = projectPlayback(snapshot);
      return {
        status: 200,
        body: {
          ok: true,
          action: 'open',
          url: safeOutwardUrl(url),
          autoplay,
          output_muted: outputMuted,
          ...(playbackRate !== undefined ? { playback_rate: playbackRate } : {}),
          ...(seekResult?.actualTime !== undefined ? { actual_time_s: seekResult.actualTime } : {}),
          ...(seekResult?.duration !== undefined ? { duration_s: seekResult.duration } : {}),
          paused: playPauseResult.paused ?? !autoplay,
          ...(player ? { player } : {})
        }
      };
    }

    if (action === 'seek') {
      const disallowed = ['url', 'autoplay', 'output_muted', 'playback_rate', 'append_to_task_id'].filter(
        (key) => Object.hasOwn(rawInput, key)
      );
      if (disallowed.length > 0) {
        return fail(400, 'INVALID_ARGUMENT', `action="seek" 不接受参数：${disallowed.join(', ')}`);
      }
      if (
        typeof rawInput.time_s !== 'number' ||
        !Number.isFinite(rawInput.time_s) ||
        rawInput.time_s < 0
      ) {
        return fail(400, 'INVALID_ARGUMENT', 'seek 的 time_s 必须是非负有限数字');
      }
      const result = await deps.execOp({
        op: 'seek-absolute',
        seconds: rawInput.time_s,
        pauseFirst: true,
        toleranceSeconds,
        ...(expectedMediaKey ? { expectedMediaKey } : {})
      });
      if (!result.ok) {
        return fail(
          statusForOpFailure(result.code),
          result.code ?? 'SEEK_FAILED',
          result.error ?? '精确定位失败',
          {
            ...(result.actualTime !== undefined ? { actual_time_s: result.actualTime } : {}),
            ...(result.duration !== undefined ? { duration_s: result.duration } : {}),
            ...(result.mediaKey !== undefined ? { media_key: result.mediaKey } : {})
          }
        );
      }
      return {
        status: 200,
        body: {
          ok: true,
          action: 'seek',
          actual_time_s: result.actualTime ?? rawInput.time_s,
          duration_s: result.duration ?? null,
          paused: result.paused ?? true,
          media_key: result.mediaKey ?? null
        }
      };
    }

    if (action === 'play' || action === 'pause') {
      const disallowed = [
        'url',
        'time_s',
        'autoplay',
        'output_muted',
        'playback_rate',
        'append_to_task_id'
      ].filter((key) => Object.hasOwn(rawInput, key));
      if (disallowed.length > 0) {
        return fail(400, 'INVALID_ARGUMENT', `action="${action}" 不接受参数：${disallowed.join(', ')}`);
      }
      const result = await deps.execOp({
        op: action === 'play' ? 'ensure-playing' : 'ensure-paused',
        ...(expectedMediaKey ? { expectedMediaKey } : {})
      });
      if (!result.ok) {
        return fail(
          statusForOpFailure(result.code),
          result.code ?? (action === 'play' ? 'PLAY_FAILED' : 'PAUSE_FAILED'),
          result.error ?? (action === 'play' ? '起播失败' : '暂停失败')
        );
      }
      const snapshot = await readPlaybackSafe();
      const player = projectPlayback(snapshot);
      return {
        status: 200,
        body: {
          ok: true,
          action,
          paused: result.paused ?? action === 'pause',
          ...(player ? { player } : {})
        }
      };
    }

    if (action === 'update') {
      const disallowed = ['url', 'time_s', 'autoplay', 'append_to_task_id'].filter((key) =>
        Object.hasOwn(rawInput, key)
      );
      if (disallowed.length > 0) {
        return fail(400, 'INVALID_ARGUMENT', `action="update" 不接受参数：${disallowed.join(', ')}`);
      }
      const hasMuted = Object.hasOwn(rawInput, 'output_muted');
      const hasRate = Object.hasOwn(rawInput, 'playback_rate');
      if (!hasMuted && !hasRate) {
        return fail(400, 'INVALID_ARGUMENT', 'action="update" 至少需要 output_muted 或 playback_rate');
      }
      if (hasMuted && typeof rawInput.output_muted !== 'boolean') {
        return fail(400, 'INVALID_ARGUMENT', 'output_muted 必须是 boolean');
      }
      if (
        hasRate &&
        (typeof rawInput.playback_rate !== 'number' ||
          !Number.isFinite(rawInput.playback_rate) ||
          rawInput.playback_rate < 0.25 ||
          rawInput.playback_rate > 4)
      ) {
        return fail(400, 'INVALID_ARGUMENT', 'playback_rate 必须是 0.25–4 之间的数字');
      }
      if (hasMuted) {
        const res = await deps.execOp({ op: 'set-output-muted', muted: rawInput.output_muted as boolean });
        if (!res.ok) {
          return fail(statusForOpFailure(res.code), res.code ?? 'MUTE_FAILED', res.error ?? '设置静音失败');
        }
      }
      if (hasRate) {
        const res = await deps.execOp({
          op: 'set-rate',
          rate: rawInput.playback_rate as number,
          ...(expectedMediaKey ? { expectedMediaKey } : {})
        });
        if (!res.ok) {
          return fail(statusForOpFailure(res.code), res.code ?? 'SET_RATE_FAILED', res.error ?? '设置倍速失败');
        }
      }
      const snapshot = await readPlaybackSafe();
      const player = projectPlayback(snapshot);
      return {
        status: 200,
        body: {
          ok: true,
          action: 'update',
          ...(hasMuted ? { output_muted: rawInput.output_muted } : {}),
          ...(hasRate ? { playback_rate: rawInput.playback_rate } : {}),
          ...(player ? { player } : {})
        }
      };
    }

    // action === 'capture_frame'
    const disallowed = ['url', 'autoplay', 'output_muted', 'playback_rate'].filter((key) =>
      Object.hasOwn(rawInput, key)
    );
    if (disallowed.length > 0) {
      return fail(
        400,
        'INVALID_ARGUMENT',
        `action="capture_frame" 不接受参数：${disallowed.join(', ')}`
      );
    }
    let requestedTime: number | undefined;
    if (rawInput.time_s !== undefined) {
      if (typeof rawInput.time_s !== 'number' || !Number.isFinite(rawInput.time_s) || rawInput.time_s < 0) {
        return fail(400, 'INVALID_ARGUMENT', 'time_s 必须是非负有限数字');
      }
      requestedTime = rawInput.time_s;
    }
    let appendToTaskId: string | undefined;
    if (rawInput.append_to_task_id !== undefined) {
      if (
        typeof rawInput.append_to_task_id !== 'string' ||
        !TASK_ID_PATTERN.test(rawInput.append_to_task_id)
      ) {
        return fail(
          400,
          'INVALID_ARGUMENT',
          'append_to_task_id 必须是 1–128 位字母、数字、下划线或短横线'
        );
      }
      appendToTaskId = rawInput.append_to_task_id;
    }
    if (appendToTaskId && !deps.appendSupplementalFrame) {
      return fail(503, 'FEATURE_UNAVAILABLE', '当前宿主不支持追加补帧落卡');
    }
    if (requestedTime !== undefined && activeCapture?.active) {
      return fail(
        409,
        'TASK_BUSY',
        '当前已有活跃采集任务正在录制，带 time_s 补帧会中断录制；请先暂停/停止采集或省略 time_s 仅截取当前画面',
        { ...(activeCapture.taskId ? { task_id: activeCapture.taskId } : {}) }
      );
    }

    const beforeSnapshot = await readPlaybackSafe();
    if (beforeSnapshot?.mediaIdentity?.identityConflict === true) {
      return fail(
        409,
        'MEDIA_MISMATCH',
        '当前视频页面存在媒体身份冲突（URL 与 DOM 视频不一致），已取消截图'
      );
    }
    let beforeKey = normalizedKey(beforeSnapshot?.mediaIdentity?.mediaKey);
    if (expectedMediaKey && beforeKey && beforeKey !== expectedMediaKey) {
      return fail(409, 'MEDIA_MISMATCH', '当前视频媒体身份与预期不一致，已取消截图', {
        media_key: beforeKey
      });
    }

    let seekedActualTime: number | undefined;
    let seekedDuration: number | null | undefined;
    let seekedPaused: boolean | undefined;
    if (requestedTime !== undefined) {
      const seekRes = await deps.execOp({
        op: 'seek-absolute',
        seconds: requestedTime,
        pauseFirst: true,
        toleranceSeconds,
        ...(expectedMediaKey || beforeKey ? { expectedMediaKey: expectedMediaKey || beforeKey } : {})
      });
      if (!seekRes.ok) {
        return fail(
          statusForOpFailure(seekRes.code),
          seekRes.code ?? 'SEEK_FAILED',
          seekRes.error ?? '补帧前精确定位失败',
          {
            ...(seekRes.actualTime !== undefined ? { actual_time_s: seekRes.actualTime } : {}),
            ...(seekRes.duration !== undefined ? { duration_s: seekRes.duration } : {}),
            ...(seekRes.mediaKey !== undefined ? { media_key: seekRes.mediaKey } : {})
          }
        );
      }
      seekedActualTime = seekRes.actualTime;
      seekedDuration = seekRes.duration;
      seekedPaused = seekRes.paused ?? true;
      const seekKey = normalizedKey(seekRes.mediaKey);
      if (seekKey) {
        if (beforeKey && beforeKey !== seekKey) {
          return fail(409, 'MEDIA_MISMATCH', '定位过程中视频已切换，已取消截图', {
            media_key: seekKey
          });
        }
        beforeKey = seekKey;
      }
    }

    const captured = await deps.captureVideoFrame();
    if (!captured.ok) {
      return fail(
        statusForOpFailure(captured.code),
        captured.code ?? 'CAPTURE_FAILED',
        captured.error || '视频截图失败'
      );
    }
    if (captured.sourceKind === 'viewport') {
      return fail(
        422,
        'VIEWPORT_FALLBACK_FORBIDDEN',
        '已禁止整页回退截图；当前未能捕获纯视频帧'
      );
    }
    const transcoded = transcodeToVerifiedJpeg(captured.buffer, jpegQuality);
    if (!transcoded.ok) {
      return fail(422, 'INVALID_IMAGE', transcoded.error);
    }

    const afterSnapshot = await readPlaybackSafe();
    if (
      captured.mediaIdentity?.identityConflict === true ||
      afterSnapshot?.mediaIdentity?.identityConflict === true
    ) {
      return fail(
        409,
        'MEDIA_MISMATCH',
        '截图前后检测到视频媒体身份冲突（URL 与 DOM 视频不一致），已丢弃截图'
      );
    }
    const capturedIdentity: PlayerMediaIdentity =
      captured.mediaIdentity ?? afterSnapshot?.mediaIdentity ?? beforeSnapshot?.mediaIdentity ?? {};
    const capturedKey = normalizedKey(
      captured.mediaIdentity?.mediaKey ?? afterSnapshot?.mediaIdentity?.mediaKey
    );
    if (appendToTaskId && !capturedKey) {
      return fail(422, 'MEDIA_IDENTITY_MISSING', '缺少视频媒体身份信息，无法安全追加补帧到任务');
    }
    if (!identityMatches(beforeKey, capturedKey, expectedMediaKey)) {
      return fail(409, 'MEDIA_MISMATCH', '截图前后视频媒体身份发生变化，已丢弃截图', {
        media_key: capturedKey || null
      });
    }

    const actualTime =
      typeof captured.currentTime === 'number' && Number.isFinite(captured.currentTime)
        ? captured.currentTime
        : typeof seekedActualTime === 'number' && Number.isFinite(seekedActualTime)
          ? seekedActualTime
          : typeof afterSnapshot?.currentTime === 'number' && Number.isFinite(afterSnapshot.currentTime)
            ? afterSnapshot.currentTime
            : typeof beforeSnapshot?.currentTime === 'number' && Number.isFinite(beforeSnapshot.currentTime)
              ? beforeSnapshot.currentTime
              : null;

    if (
      requestedTime !== undefined &&
      (actualTime === null || Math.abs(actualTime - requestedTime) > toleranceSeconds)
    ) {
      return fail(409, 'SEEK_INACCURATE', '截图时刻偏离目标时间容差，已丢弃截图', {
        requested_time_s: requestedTime,
        actual_time_s: actualTime
      });
    }

    const duration =
      typeof captured.duration === 'number' && Number.isFinite(captured.duration)
        ? captured.duration
        : seekedDuration !== undefined
          ? seekedDuration
          : typeof afterSnapshot?.duration === 'number' && Number.isFinite(afterSnapshot.duration)
            ? afterSnapshot.duration
            : null;
    const paused =
      typeof captured.paused === 'boolean'
        ? captured.paused
        : seekedPaused !== undefined
          ? seekedPaused
          : typeof afterSnapshot?.paused === 'boolean'
            ? afterSnapshot.paused
            : null;
    const pageUrl = safeOutwardUrl(
      captured.pageUrl ?? capturedIdentity.pageUrl ?? afterSnapshot?.pageUrl ?? beforeSnapshot?.pageUrl
    );

    let appended: AppendSupplementalFrameResult | null = null;
    if (appendToTaskId) {
      if (actualTime === null) {
        return fail(422, 'MISSING_TIMESTAMP', '无法获取当前视频播放秒数，已取消追加补帧落卡');
      }
      try {
        appended = await deps.appendSupplementalFrame!({
          taskId: appendToTaskId,
          jpeg: transcoded.jpeg,
          anchorSeconds: actualTime,
          mediaIdentity: {
            ...capturedIdentity,
            mediaKey: capturedKey || null,
            identityConflict: false,
            ...(pageUrl ? { pageUrl } : {})
          },
          width: transcoded.width,
          height: transcoded.height
        });
      } catch (error) {
        const errCode =
          error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
            ? error.code
            : 'APPEND_FAILED';
        const errStatus =
          error &&
          typeof error === 'object' &&
          'status' in error &&
          typeof error.status === 'number'
            ? error.status
            : statusForOpFailure(errCode);
        return fail(
          errStatus,
          errCode,
          error instanceof Error ? error.message : String(error)
        );
      }
    }

    return {
      status: 200,
      body: {
        ok: true,
        action: 'capture_frame',
        mime_type: 'image/jpeg',
        data_base64: transcoded.jpeg.toString('base64'),
        width: transcoded.width,
        height: transcoded.height,
        actual_time_s: actualTime,
        duration_s: duration,
        paused,
        source_kind: captured.sourceKind ?? 'video-canvas',
        media_key: capturedKey || null,
        media_title:
          typeof capturedIdentity.title === 'string' && capturedIdentity.title.trim()
            ? capturedIdentity.title.trim()
            : null,
        ...(pageUrl ? { page_url: pageUrl } : {}),
        ...(appended
          ? {
              appended: {
                card_id: appended.card_id,
                task_id: appended.task_id,
                ...(appended.pack_id !== undefined ? { pack_id: appended.pack_id } : {}),
                ...(appended.frame_count !== undefined ? { frame_count: appended.frame_count } : {})
              }
            }
          : {})
      }
    };
  }

  return { control };
}
