import type { PrepareBatchReasonCode } from '../../shared/types';

export const BG_RECORDER_PARTITION = 'sd-bg-recorder';
export const COURSE_PARTITION = 'persist:course';

export const BG_RECORDER_IPC = {
  command: 'sd-bg-recorder:cmd',
  reply: 'sd-bg-recorder:reply',
  chunk: 'sd-bg-recorder:chunk',
  event: 'sd-bg-recorder:event'
} as const;

/** A0 verified: explicitly disable WebRTC APM so steady lecture audio stays flat. */
export const BG_RECORDER_AUDIO_CONSTRAINTS = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false
} as const;

export const BG_TARGET_AUDIO_SAMPLE_RATE = 16_000;
export const BG_DEFAULT_WINDOW_WIDTH = 1280;
export const BG_DEFAULT_WINDOW_HEIGHT = 720;
export const BG_DEFAULT_TAIL_DRAIN_MS = 250;
export const BG_DEFAULT_SETTLE_MS = 80;
export const BG_DEFAULT_CHUNK_SECONDS = 30;
export const BG_CAPTURE_INTENT_TTL_MS = 15_000;

export interface BgRecorderAttachResult {
  sessionId: string;
  sampleRate: number;
  contextState: string;
  trackReadyState: string;
  trackSettings?: Record<string, unknown> | null;
  audioTrackCount: number;
  videoTrackCount: number;
  captureMode: string;
  workletReady: boolean;
  attachLatencyMs?: number;
}

export interface BgRecorderStopStats {
  sessionId: string;
  sampleRate: number;
  samplesSent: number;
  durationSec: number;
  callbacks: number;
  captureMode?: string;
  trackReadyStateBeforeStop?: string;
  trackEndedBeforeStop?: boolean;
  trackReadyStateAfterStop?: string;
  contextStateAfterStop?: string;
}

export interface BgRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function isAllowedBackgroundHttpUrl(rawUrl: string | null | undefined): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function clampBgVideoRect(
  rect: BgRect,
  bounds: { width: number; height: number },
  zoom = 1
): BgRect | null {
  if (
    !rect ||
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.width < 40 ||
    rect.height < 40
  ) {
    return null;
  }
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const maxW = Math.max(0, Math.floor(bounds.width));
  const maxH = Math.max(0, Math.floor(bounds.height));
  if (maxW <= 0 || maxH <= 0) return null;
  const x = Math.max(0, Math.min(maxW - 1, Math.round(rect.x * safeZoom)));
  const y = Math.max(0, Math.min(maxH - 1, Math.round(rect.y * safeZoom)));
  const width = Math.max(0, Math.min(Math.round(rect.width * safeZoom), maxW - x));
  const height = Math.max(0, Math.min(Math.round(rect.height * safeZoom), maxH - y));
  if (width < 40 || height < 40) return null;
  return { x, y, width, height };
}

/**
 * A0 Iron Law #6: default 1x; only allow >1x (e.g. 2x) when the video element
 * explicitly preserves pitch (`preservesPitch !== false`).
 */
export function resolveSafePlaybackRate(input: {
  preferredRate?: number;
  preservesPitch?: boolean | null;
  mozPreservesPitch?: boolean | null;
  webkitPreservesPitch?: boolean | null;
}): number {
  const preferred =
    typeof input.preferredRate === 'number' &&
    Number.isFinite(input.preferredRate) &&
    input.preferredRate > 1
      ? Math.min(2, input.preferredRate)
      : 1;
  if (preferred <= 1) return 1;
  const pitchPreserved =
    input.preservesPitch !== false &&
    input.mozPreservesPitch !== false &&
    input.webkitPreservesPitch !== false;
  return pitchPreserved ? preferred : 1;
}

/**
 * Pure 16 kHz mono 16-bit PCM WAV encoder with box-filter anti-aliasing when
 * downsampling from native Chromium sample rates (44.1 kHz / 48 kHz).
 */
export function resampleFloat32ToMono(
  input: Float32Array,
  sourceSampleRate: number,
  targetSampleRate = BG_TARGET_AUDIO_SAMPLE_RATE
): Float32Array {
  if (!input || input.length === 0) return new Float32Array(0);
  const srcRate =
    Number.isFinite(sourceSampleRate) && sourceSampleRate > 0 ? sourceSampleRate : targetSampleRate;
  const dstRate =
    Number.isFinite(targetSampleRate) && targetSampleRate > 0
      ? targetSampleRate
      : BG_TARGET_AUDIO_SAMPLE_RATE;
  if (Math.abs(srcRate - dstRate) < 1) {
    return new Float32Array(input);
  }
  const ratio = srcRate / dstRate;
  const outLength = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(outLength);
  if (ratio > 1) {
    // Windowed box averaging prevents high-frequency aliasing during downsampling.
    for (let i = 0; i < outLength; i += 1) {
      const start = i * ratio;
      const end = Math.min(input.length, (i + 1) * ratio);
      const startIdx = Math.floor(start);
      const endIdx = Math.min(input.length, Math.ceil(end));
      let sum = 0;
      let weightSum = 0;
      for (let j = startIdx; j < endIdx; j += 1) {
        const w = Math.min(end, j + 1) - Math.max(start, j);
        if (w <= 0) continue;
        const sample = input[j] ?? 0;
        sum += sample * w;
        weightSum += w;
      }
      out[i] = weightSum > 0 ? sum / weightSum : 0;
    }
    return out;
  }
  // Linear interpolation for upsampling rare low-rate sources.
  for (let i = 0; i < outLength; i += 1) {
    const pos = i * ratio;
    const lo = Math.floor(pos);
    const hi = Math.min(input.length - 1, lo + 1);
    const frac = pos - lo;
    const a = input[lo] ?? 0;
    const b = input[hi] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

export function encodePcm16MonoWav(
  samples: Float32Array,
  sampleRate = BG_TARGET_AUDIO_SAMPLE_RATE
): Buffer {
  const numSamples = samples.length;
  const dataSize = numSamples * 2;
  const buf = Buffer.allocUnsafe(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byteRate
  buf.writeUInt16LE(2, 32); // blockAlign
  buf.writeUInt16LE(16, 34); // bitsPerSample
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0));
    const v = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
    buf.writeInt16LE(v, 44 + i * 2);
  }
  return buf;
}

export function mergeFloat32Chunks(chunks: readonly Float32Array[]): Float32Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  if (total === 0) return new Float32Array(0);
  const merged = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }
  return merged;
}

export function encodeChunksTo16kMonoWav(
  chunks: readonly Float32Array[],
  sourceSampleRate: number
): { wav: Buffer; durationSeconds: number; sampleCount: number } {
  const merged = mergeFloat32Chunks(chunks);
  const resampled = resampleFloat32ToMono(merged, sourceSampleRate, BG_TARGET_AUDIO_SAMPLE_RATE);
  const durationSeconds =
    resampled.length > 0 ? Math.round((resampled.length / BG_TARGET_AUDIO_SAMPLE_RATE) * 1000) / 1000 : 0;
  return {
    wav: encodePcm16MonoWav(resampled, BG_TARGET_AUDIO_SAMPLE_RATE),
    durationSeconds,
    sampleCount: resampled.length
  };
}

export interface BgPageSignals {
  url: string;
  title?: string;
  bodyTextSnippet?: string;
  hasPasswordInput?: boolean;
  hasPlayableVideo?: boolean;
  hasCaptchaFrame?: boolean;
  drmDetected?: boolean;
  videoErrorCode?: number | null;
  videoErrorMessage?: string | null;
  httpStatus?: number | null;
}

export interface BgPageAccessIssue {
  reasonCode: PrepareBatchReasonCode;
  reasonText: string;
  rateLimited?: boolean;
}

const LOGIN_HOST_RE = /(?:^|\.)(?:passport|login|signin|auth|accounts|sso)\./i;
const LOGIN_PATH_RE = /\/(?:login|signin|sign-in|passport|account\/login|auth\/login|oauth)(?:\/|$|\?)/i;
const CAPTCHA_RE =
  /(?:验证码|人机验证|安全验证|verify you are human|are you a robot|recaptcha|hcaptcha|turnstile|captcha|cf-challenge)/i;
const LOGIN_TEXT_RE =
  /(?:请先登录|登录后观看|登录后继续|立即登录|账号登录|扫码登录|sign in to continue|log in to watch|please sign in|please log in)/i;
const DRM_RE = /(?:widevine|playready|fairplay|drm|encrypted media|protected content|版权保护)/i;

/**
 * Classifies login walls, captcha gates, and DRM blocks without false-positiving
 * on normal course pages that merely have a header "Login" button next to a
 * live playable `<video>`.
 */
export function classifyBgPageAccessIssue(signals: BgPageSignals): BgPageAccessIssue | null {
  const url = (signals.url ?? '').trim();
  const title = signals.title ?? '';
  const body = signals.bodyTextSnippet ?? '';
  const combined = `${title}\n${body}`;

  if (signals.httpStatus === 429) {
    return {
      reasonCode: 'rate_limited',
      reasonText: '平台限流 (429) · 已暂停同平台',
      rateLimited: true
    };
  }
  if (signals.httpStatus === 412) {
    return {
      reasonCode: 'rate_limited',
      reasonText: '风控拦截 (412) · 已暂停同平台',
      rateLimited: true
    };
  }

  if (signals.drmDetected || (signals.videoErrorMessage && DRM_RE.test(signals.videoErrorMessage))) {
    return {
      reasonCode: 'drm_protected',
      reasonText: '受 DRM 保护无法后台录采 · 在学习台打开'
    };
  }

  let host = '';
  let pathname = '';
  if (url) {
    try {
      const parsed = new URL(url);
      host = parsed.hostname.toLowerCase();
      pathname = parsed.pathname.toLowerCase();
    } catch {
      // ignore unparseable url
    }
  }

  if (LOGIN_HOST_RE.test(host) || LOGIN_PATH_RE.test(pathname)) {
    return {
      reasonCode: 'needs_login',
      reasonText: '需登录 · 在学习台打开'
    };
  }

  if (signals.hasCaptchaFrame || (!signals.hasPlayableVideo && CAPTCHA_RE.test(combined))) {
    return {
      reasonCode: 'captcha_required',
      reasonText: '需验证码 · 在学习台打开',
      rateLimited: true
    };
  }

  if (!signals.hasPlayableVideo && (signals.hasPasswordInput || LOGIN_TEXT_RE.test(combined))) {
    return {
      reasonCode: 'needs_login',
      reasonText: '需登录 · 在学习台打开'
    };
  }

  return null;
}

export function shouldMuteKeepDuringPlayback(platform: NodeJS.Platform): boolean {
  // A0 verified on macOS Electron 45.8.2: setAudioMuted(true) silences speakers
  // while AudioLoopbackStream keeps capturing full PCM (double safety belt).
  // Non-macOS unmutes ONLY while enableLocalEcho: false capture is active until
  // Windows hardware verifies the same behavior.
  return platform === 'darwin';
}
