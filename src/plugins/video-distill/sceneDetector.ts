import {
  resolveEffectiveDistillParams,
  type DistillContentPresetId
} from '../../shared/distillPolicy';
import { PNG } from 'pngjs';
import type { SceneSensitivity, WebDistillDetectionMode } from '../../shared/tasks';
import { clampPlaybackRate } from './timelineAudio';

/**
 * Lightweight, dependency-free (pngjs only) video frame-jump detector.
 *
 * The detector extracts a compact visual signature from a PNG frame:
 *   - a 32×18 grayscale luma grid (576 bytes) for weighted pixel differences,
 *   - a 6×4 macroblock grid with luma means + variances,
 *   - a 64-bit horizontal-gradient dHash (9×8 thumbnail) that resists
 *     brightness drift and compression noise.
 *
 * The bottom-right lecturer picture-in-picture (PIP) corner is down-weighted
 * to 0.20 and the two bottom-right macroblocks are excluded from the
 * changed-block ratio, so a nodding/gesturing lecturer never triggers a false
 * scene jump while a slide flip / new formula / new bullet immediately does.
 */

export const LUMA_COLS = 32;
export const LUMA_ROWS = 18;
export const LUMA_CELLS = LUMA_COLS * LUMA_ROWS;
export const BLOCK_COLS = 6;
export const BLOCK_ROWS = 4;
export const BLOCK_COUNT = BLOCK_COLS * BLOCK_ROWS;
/** 6×4 macroblocks minus the two pure bottom-right PIP blocks → 22 main blocks. */
export const MAIN_BLOCK_COUNT = BLOCK_COUNT - 2;
export const BLOCK_MAD_THRESHOLD = 14;

export const PIP_X_RATIO = 0.72;
export const PIP_Y_RATIO = 0.65;
export const PIP_WEIGHT = 0.2;
export const SUBTITLE_BAND_RATIO = 0.18;
export const SUBTITLE_WEIGHT = 0.12;
export const CENTER_REGION_WEIGHT = 0.15;
export const LOW_MOTION_BACKOFF_FACTOR = 1.5;
export const MAX_LOW_MOTION_STREAK = 3;

export const SEEK_JUMP_SECONDS = 5.0;
/** A video delta below this is a rewind even when playback rate is unknown. */
export const SEEK_BACKWARD_TOLERANCE_SECONDS = 1.5;
/** Tolerance in video seconds for considering a rewound position a captured revisit. */
export const DEFAULT_REVISIT_WINDOW_SECONDS = 4.0;
export const MIN_PLAYBACK_PROGRESS_SECONDS = 0.35;
export const COOLDOWN_SECONDS = 2.5;
export const HEARTBEAT_MIN_BLOCK_RATIO = 0.04;
export const HEARTBEAT_MIN_MAD = 3.5;
export const DEFAULT_MAX_HEARTBEAT_SECONDS = 45;

const MAX_SAMPLE_COLS = 160;
const MAX_SAMPLE_ROWS = 90;
const DHASH_COLS = 9;
const DHASH_ROWS = 8;

export interface SceneThresholds {
  madThreshold: number;
  blockThreshold: number;
  dHashThreshold: number;
}

export const SENSITIVITY_PRESETS: Record<SceneSensitivity, SceneThresholds> = {
  low: { madThreshold: 17, blockThreshold: 0.32, dHashThreshold: 14 },
  medium: { madThreshold: 10.5, blockThreshold: 0.18, dHashThreshold: 10 },
  high: { madThreshold: 6.5, blockThreshold: 0.1, dHashThreshold: 7 }
};

export interface VisualSignature {
  width: number;
  height: number;
  /** 32×18 row-major grayscale luma grid (0..255), 576 entries. */
  luma: Uint8Array;
  /** 6×4 macroblock luma means (24 entries, row-major). */
  blockMeans: Float32Array;
  /** 6×4 macroblock luma variances (24 entries, row-major). */
  blockVariances: Float32Array;
  /** 64-bit horizontal gradient difference hash (8 rows × 8 comparisons). */
  dHash: bigint;
}

export interface FrameJumpMetrics {
  /** PIP-weighted mean absolute luma difference (0..255). */
  weightedMad: number;
  /** Number of main-content macroblocks whose local MAD ≥ 14. */
  changedBlocks: number;
  /** changedBlocks / 22 (0..1). */
  changedBlockRatio: number;
  /** 64-bit dHash Hamming distance (0..64). */
  dHashDistance: number;
}

export type FrameJumpReason =
  | 'audio_only_skip'
  | 'first_frame'
  | 'seek_jump'
  | 'seek_forward'
  | 'seek_backward'
  | 'seeking_settle_skip'
  | 'revisit_skip'
  | 'paused_skip'
  | 'cooldown_skip'
  | 'scene_jump'
  | 'heartbeat'
  | 'duplicate_skip';

export interface CapturedFrameReference {
  anchorSeconds: number;
  signature: VisualSignature;
}

export interface FrameJumpContext {
  contentProfile?: DistillContentPresetId;
  useAdvanced?: boolean;
  cooldownSeconds?: number;
  pipMaskEnabled?: boolean;
  /** Down-weight the bottom 15–20% subtitle band for scrolling captions. */
  subtitleMaskEnabled?: boolean;
  /** Down-weight the central 2×2 macroblocks for talking-head motion. */
  centerMaskEnabled?: boolean;
  subtitleRegionWeight?: number;
  centerRegionWeight?: number;
  blockMadThreshold?: number;
  /** Current playback position in seconds. */
  anchorSeconds: number;
  paused?: boolean;
  /** Playback position of the previous evaluation (captured or skipped). */
  prevCheckedAnchor: number | null;
  /** Playback position of the most recently captured card. */
  lastCaptureAnchor: number | null;
  /** Detection mode: only 'hybrid' enables the heartbeat fallback. */
  mode?: WebDistillDetectionMode;
  sensitivity?: SceneSensitivity;
  /** Heartbeat fallback threshold in playback seconds (default 45). */
  maxHeartbeatSeconds?: number;
  /** Effective playback rate (0.25–4.0); used when elapsedWallSeconds is supplied. */
  playbackRate?: number;
  /** Wall-clock seconds since the previous evaluation; enables rate-aware seek detection. */
  elapsedWallSeconds?: number;
  /** True while the player is scrubbing/seeking; wait for the frame to settle. */
  seeking?: boolean;
  /** HTMLMediaElement readyState; below 2 (HAVE_CURRENT_DATA) is buffering. */
  readyState?: number;
  /** Previously captured frames in this session for timeline revisit deduplication. */
  capturedFrames?: ReadonlyArray<CapturedFrameReference>;
  /** Tolerance in video seconds for considering a rewound position an already-captured revisit (default 4.0s). */
  revisitWindowSeconds?: number;
}

export interface FrameJumpDecision {
  action: 'capture' | 'skip';
  reason: FrameJumpReason;
  metrics: FrameJumpMetrics | null;
  thresholds: SceneThresholds;
}

const CELL_BLOCKS = (() => {
  const blocks = new Uint8Array(LUMA_CELLS);
  for (let gy = 0; gy < LUMA_ROWS; gy += 1) {
    const by = Math.min(BLOCK_ROWS - 1, Math.floor((gy * BLOCK_ROWS) / LUMA_ROWS));
    for (let gx = 0; gx < LUMA_COLS; gx += 1) {
      const bx = Math.min(BLOCK_COLS - 1, Math.floor((gx * BLOCK_COLS) / LUMA_COLS));
      blocks[gy * LUMA_COLS + gx] = by * BLOCK_COLS + bx;
    }
  }
  return blocks;
})();

const BLOCK_CELL_COUNTS = (() => {
  const counts = new Uint32Array(BLOCK_COUNT);
  for (let index = 0; index < LUMA_CELLS; index += 1) {
    const block = CELL_BLOCKS[index] ?? 0;
    counts[block] = (counts[block] ?? 0) + 1;
  }
  return counts;
})();

/** Bottom-right PIP corner: cell center satisfies x ≥ 72% && y ≥ 65%. */
export function isPipCell(gx: number, gy: number): boolean {
  return (gx + 0.5) / LUMA_COLS >= PIP_X_RATIO && (gy + 0.5) / LUMA_ROWS >= PIP_Y_RATIO;
}

/** Bottom subtitle band: lower 15–20% of the frame. */
export function isSubtitleCell(gy: number): boolean {
  return (gy + 0.5) / LUMA_ROWS >= 1 - SUBTITLE_BAND_RATIO;
}

function isPipBlock(block: number): boolean {
  const col = block % BLOCK_COLS;
  const row = Math.floor(block / BLOCK_COLS);
  return (col + 0.5) / BLOCK_COLS >= PIP_X_RATIO && (row + 0.5) / BLOCK_ROWS >= PIP_Y_RATIO;
}

/** Central 2×2 macroblocks (columns 2–3, rows 1–2) cover the lecturer's face/body. */
export function isCenterFaceBlock(block: number): boolean {
  const col = block % BLOCK_COLS;
  const row = Math.floor(block / BLOCK_COLS);
  return col >= 2 && col <= 3 && row >= 1 && row <= 2;
}

function popcount64(value: bigint): number {
  let count = 0;
  let remaining = value;
  while (remaining !== 0n) {
    remaining &= remaining - 1n;
    count += 1;
  }
  return count;
}

function lumaAt(data: Buffer, offset: number): number {
  return (
    0.299 * (data[offset] ?? 0) + 0.587 * (data[offset + 1] ?? 0) + 0.114 * (data[offset + 2] ?? 0)
  );
}

/**
 * Extract the compact visual signature. Sampling walks the decoded RGBA buffer
 * with a stride bounded to ~160×90 probes, so a 1080p frame never loops over
 * every pixel.
 */
export function extractVisualSignature(png: Buffer): VisualSignature | null {
  let image: PNG;
  try {
    image = PNG.sync.read(png);
  } catch {
    return null;
  }
  const width = image.width;
  const height = image.height;
  if (!(width > 0 && height > 0)) return null;
  const data = image.data;

  const colOf = new Uint8Array(width);
  for (let x = 0; x < width; x += 1) {
    colOf[x] = Math.min(LUMA_COLS - 1, Math.floor((x * LUMA_COLS) / width));
  }
  const rowOf = new Uint8Array(height);
  for (let y = 0; y < height; y += 1) {
    rowOf[y] = Math.min(LUMA_ROWS - 1, Math.floor((y * LUMA_ROWS) / height));
  }

  const sums = new Float64Array(LUMA_CELLS);
  const counts = new Uint32Array(LUMA_CELLS);
  const stepX = Math.max(1, Math.ceil(width / MAX_SAMPLE_COLS));
  const stepY = Math.max(1, Math.ceil(height / MAX_SAMPLE_ROWS));

  for (let y = 0; y < height; y += stepY) {
    const rowBase = (rowOf[y] ?? 0) * LUMA_COLS;
    for (let x = 0; x < width; x += stepX) {
      const cell = rowBase + (colOf[x] ?? 0);
      sums[cell] = (sums[cell] ?? 0) + lumaAt(data, (y * width + x) * 4);
      counts[cell] = (counts[cell] ?? 0) + 1;
    }
  }

  const luma = new Uint8Array(LUMA_CELLS);
  for (let gy = 0; gy < LUMA_ROWS; gy += 1) {
    for (let gx = 0; gx < LUMA_COLS; gx += 1) {
      const cell = gy * LUMA_COLS + gx;
      const count = counts[cell] ?? 0;
      let value: number;
      if (count > 0) {
        value = (sums[cell] ?? 0) / count;
      } else {
        const px = Math.min(width - 1, Math.floor(((gx + 0.5) * width) / LUMA_COLS));
        const py = Math.min(height - 1, Math.floor(((gy + 0.5) * height) / LUMA_ROWS));
        value = lumaAt(data, (py * width + px) * 4);
      }
      luma[cell] = Math.max(0, Math.min(255, Math.round(value)));
    }
  }

  const blockSums = new Float64Array(BLOCK_COUNT);
  const blockSquareSums = new Float64Array(BLOCK_COUNT);
  for (let index = 0; index < LUMA_CELLS; index += 1) {
    const block = CELL_BLOCKS[index] ?? 0;
    const value = luma[index] ?? 0;
    blockSums[block] = (blockSums[block] ?? 0) + value;
    blockSquareSums[block] = (blockSquareSums[block] ?? 0) + value * value;
  }
  const blockMeans = new Float32Array(BLOCK_COUNT);
  const blockVariances = new Float32Array(BLOCK_COUNT);
  for (let block = 0; block < BLOCK_COUNT; block += 1) {
    const count = BLOCK_CELL_COUNTS[block] || 1;
    const mean = (blockSums[block] ?? 0) / count;
    blockMeans[block] = mean;
    blockVariances[block] = Math.max(0, (blockSquareSums[block] ?? 0) / count - mean * mean);
  }

  const thumbSums = new Float64Array(DHASH_COLS * DHASH_ROWS);
  const thumbCounts = new Uint32Array(DHASH_COLS * DHASH_ROWS);
  for (let gy = 0; gy < LUMA_ROWS; gy += 1) {
    const ty = Math.min(DHASH_ROWS - 1, Math.floor((gy * DHASH_ROWS) / LUMA_ROWS));
    for (let gx = 0; gx < LUMA_COLS; gx += 1) {
      const tx = Math.min(DHASH_COLS - 1, Math.floor((gx * DHASH_COLS) / LUMA_COLS));
      const cell = ty * DHASH_COLS + tx;
      thumbSums[cell] = (thumbSums[cell] ?? 0) + (luma[gy * LUMA_COLS + gx] ?? 0);
      thumbCounts[cell] = (thumbCounts[cell] ?? 0) + 1;
    }
  }
  let dHash = 0n;
  let bit = 0n;
  for (let ty = 0; ty < DHASH_ROWS; ty += 1) {
    for (let tx = 0; tx < DHASH_COLS - 1; tx += 1) {
      const leftCell = ty * DHASH_COLS + tx;
      const rightCell = leftCell + 1;
      const left = (thumbSums[leftCell] ?? 0) / Math.max(1, thumbCounts[leftCell] ?? 0);
      const right = (thumbSums[rightCell] ?? 0) / Math.max(1, thumbCounts[rightCell] ?? 0);
      if (left > right) dHash |= 1n << bit;
      bit += 1n;
    }
  }

  return { width, height, luma, blockMeans, blockVariances, dHash };
}

export function compareVisualSignatures(
  prev: VisualSignature,
  next: VisualSignature,
  options: {
    pipMaskEnabled?: boolean;
    subtitleMaskEnabled?: boolean;
    centerMaskEnabled?: boolean;
    subtitleRegionWeight?: number;
    centerRegionWeight?: number;
    blockMadThreshold?: number;
  } = {}
): FrameJumpMetrics {
  const pipMaskEnabled = options.pipMaskEnabled !== false;
  const subtitleMaskEnabled = options.subtitleMaskEnabled === true;
  const centerMaskEnabled = options.centerMaskEnabled === true;
  const subtitleWeight = Math.max(0, Math.min(1, options.subtitleRegionWeight ?? SUBTITLE_WEIGHT));
  const centerWeight = Math.max(0, Math.min(1, options.centerRegionWeight ?? CENTER_REGION_WEIGHT));
  let subtitleDiff = 0;
  let subtitleCells = 0;
  let mainDiff = 0;
  let mainCells = 0;
  let centerDiff = 0;
  let centerCells = 0;
  let outerDiff = 0;
  let outerCells = 0;
  for (let index = 0; index < LUMA_CELLS; index += 1) {
    const diff = Math.abs((prev.luma[index] ?? 0) - (next.luma[index] ?? 0));
    const gy = Math.floor(index / LUMA_COLS);
    if (isSubtitleCell(gy)) {
      subtitleDiff += diff;
      subtitleCells += 1;
    } else {
      mainDiff += diff;
      mainCells += 1;
    }
    const block = CELL_BLOCKS[index] ?? 0;
    if (isCenterFaceBlock(block)) {
      centerDiff += diff;
      centerCells += 1;
    } else {
      outerDiff += diff;
      outerCells += 1;
    }
  }
  const subtitleMean = subtitleCells > 0 ? subtitleDiff / subtitleCells : 0;
  const mainMean = mainCells > 0 ? mainDiff / mainCells : 0;
  const centerMean = centerCells > 0 ? centerDiff / centerCells : 0;
  const outerMean = outerCells > 0 ? outerDiff / outerCells : 0;
  const applySubtitleMask = subtitleMaskEnabled && subtitleMean > Math.max(2, mainMean * 1.6);
  const applyCenterMask = centerMaskEnabled && centerMean > Math.max(2, outerMean * 1.4);
  const blockDiffSums = new Float64Array(BLOCK_COUNT);
  let weightedSum = 0;
  let weightTotal = 0;
  for (let index = 0; index < LUMA_CELLS; index += 1) {
    const diff = Math.abs((prev.luma[index] ?? 0) - (next.luma[index] ?? 0));
    const block = CELL_BLOCKS[index] ?? 0;
    const gy = Math.floor(index / LUMA_COLS);
    const gx = index % LUMA_COLS;
    let weight = 1;
    if (pipMaskEnabled && isPipCell(gx, gy)) weight = Math.min(weight, PIP_WEIGHT);
    if (applySubtitleMask && isSubtitleCell(gy)) weight = Math.min(weight, subtitleWeight);
    if (applyCenterMask && isCenterFaceBlock(block)) weight = Math.min(weight, centerWeight);
    weightedSum += diff * weight;
    weightTotal += weight;
    blockDiffSums[block] = (blockDiffSums[block] ?? 0) + diff;
  }
  const weightedMad = weightTotal > 0 ? weightedSum / weightTotal : 0;

  let changedBlocks = 0;
  let countBlocks = 0;
  for (let block = 0; block < BLOCK_COUNT; block += 1) {
    if (pipMaskEnabled && isPipBlock(block)) continue;
    if (applySubtitleMask) {
      const row = Math.floor(block / BLOCK_COLS);
      if ((row + 0.5) / BLOCK_ROWS >= 1 - SUBTITLE_BAND_RATIO) continue;
    }
    if (applyCenterMask && isCenterFaceBlock(block)) continue;
    countBlocks += 1;
    const count = BLOCK_CELL_COUNTS[block] || 1;
    const blockMad = (blockDiffSums[block] ?? 0) / count;
    if (blockMad >= (options.blockMadThreshold ?? BLOCK_MAD_THRESHOLD)) changedBlocks += 1;
  }
  return {
    weightedMad,
    changedBlocks,
    changedBlockRatio: countBlocks > 0 ? changedBlocks / countBlocks : 0,
    dHashDistance: popcount64(prev.dHash ^ next.dHash)
  };
}

function isSceneJump(metrics: FrameJumpMetrics, thresholds: SceneThresholds): boolean {
  return (
    metrics.weightedMad >= thresholds.madThreshold ||
    metrics.changedBlockRatio >= thresholds.blockThreshold ||
    (metrics.dHashDistance >= thresholds.dHashThreshold &&
      metrics.weightedMad >= thresholds.madThreshold * 0.55)
  );
}

/**
 * True when `next` shows the same slide as any previously captured frame whose
 * anchor lies within `revisitWindowSeconds` of `anchor`. Rewinding to a
 * previously skipped gap (no captured frame nearby) or to a timestamp where
 * the slide genuinely changed returns false so the new frame is captured.
 */
export function isRevisitDuplicate(
  anchor: number,
  next: VisualSignature,
  capturedFrames: ReadonlyArray<CapturedFrameReference>,
  thresholds: SceneThresholds,
  revisitWindowSeconds = DEFAULT_REVISIT_WINDOW_SECONDS,
  options: {
    pipMaskEnabled?: boolean;
    subtitleMaskEnabled?: boolean;
    centerMaskEnabled?: boolean;
    subtitleRegionWeight?: number;
    centerRegionWeight?: number;
    blockMadThreshold?: number;
  } = {}
): boolean {
  return capturedFrames.some((frame) => {
    if (Math.abs(anchor - frame.anchorSeconds) > revisitWindowSeconds) return false;
    const metrics = compareVisualSignatures(frame.signature, next, options);
    return !isSceneJump(metrics, thresholds);
  });
}

export function isLowInformationMotion(
  metrics: FrameJumpMetrics | null,
  thresholds: SceneThresholds
): boolean {
  if (!metrics) return false;
  const upper = Math.max(thresholds.madThreshold * 2, 22);
  return (
    metrics.weightedMad >= thresholds.madThreshold * 0.9 &&
    metrics.weightedMad <= upper &&
    metrics.changedBlockRatio < 0.35 &&
    metrics.dHashDistance <= thresholds.dHashThreshold * 1.5
  );
}

export function nextLowMotionStreak(
  current: number,
  metrics: FrameJumpMetrics | null,
  thresholds: SceneThresholds
): number {
  if (!metrics) return 0;
  const strong =
    metrics.weightedMad > Math.max(thresholds.madThreshold * 2, 22) ||
    metrics.dHashDistance > thresholds.dHashThreshold * 1.5;
  if (strong) return 0;
  if (isLowInformationMotion(metrics, thresholds)) {
    return Math.min(MAX_LOW_MOTION_STREAK, Math.max(0, Math.floor(current || 0)) + 1);
  }
  return 0;
}

export function lowMotionCooldownMultiplier(streak: number): number {
  const capped = Math.min(MAX_LOW_MOTION_STREAK, Math.max(0, Math.floor(streak || 0)));
  return Math.pow(LOW_MOTION_BACKOFF_FACTOR, capped);
}

export function evaluateFrameJump(
  prev: VisualSignature | null,
  next: VisualSignature,
  context: FrameJumpContext
): FrameJumpDecision {
  const preset = context.contentProfile
    ? resolveEffectiveDistillParams(
        context.contentProfile,
        { useAdvanced: context.useAdvanced },
        {
          detectionMode: context.mode,
          sensitivity: context.sensitivity
        }
      )
    : null;
  const thresholds = preset
    ? {
        madThreshold: preset.madThreshold,
        blockThreshold: preset.blockThreshold,
        dHashThreshold: preset.dHashThreshold
      }
    : SENSITIVITY_PRESETS[context.sensitivity ?? 'medium'];
  if (context.contentProfile === 'audio_only')
    return { action: 'skip', reason: 'audio_only_skip', metrics: null, thresholds };
  const pipMaskEnabled = context.pipMaskEnabled ?? preset?.pipMaskEnabled;
  const subtitleMaskEnabled = context.subtitleMaskEnabled ?? preset?.subtitleMaskEnabled ?? true;
  const centerMaskEnabled =
    context.centerMaskEnabled ??
    preset?.centerMaskEnabled ??
    context.contentProfile === 'talking_head';
  const settleBlocked =
    context.seeking === true || (typeof context.readyState === 'number' && context.readyState < 2);
  if (context.paused === true) {
    return { action: 'skip', reason: 'paused_skip', metrics: null, thresholds };
  }
  if (!prev) {
    if (settleBlocked) {
      return { action: 'skip', reason: 'seeking_settle_skip', metrics: null, thresholds };
    }
    return { action: 'capture', reason: 'first_frame', metrics: null, thresholds };
  }
  const metrics = compareVisualSignatures(prev, next, {
    pipMaskEnabled,
    subtitleMaskEnabled,
    centerMaskEnabled,
    subtitleRegionWeight: context.subtitleRegionWeight,
    centerRegionWeight: context.centerRegionWeight,
    blockMadThreshold: context.blockMadThreshold ?? preset?.blockMadThreshold
  });
  if (settleBlocked) {
    return { action: 'skip', reason: 'seeking_settle_skip', metrics, thresholds };
  }
  const anchor = Number.isFinite(context.anchorSeconds) ? Math.max(0, context.anchorSeconds) : 0;
  const prevChecked =
    context.prevCheckedAnchor !== null && Number.isFinite(context.prevCheckedAnchor)
      ? context.prevCheckedAnchor
      : null;
  const lastCapture =
    context.lastCaptureAnchor !== null && Number.isFinite(context.lastCaptureAnchor)
      ? context.lastCaptureAnchor
      : null;

  if (prevChecked !== null && Math.abs(anchor - prevChecked) < MIN_PLAYBACK_PROGRESS_SECONDS) {
    return { action: 'skip', reason: 'paused_skip', metrics, thresholds };
  }

  if (
    prevChecked !== null &&
    (anchor < prevChecked - SEEK_BACKWARD_TOLERANCE_SECONDS ||
      Math.abs(anchor - prevChecked) >= SEEK_JUMP_SECONDS) &&
    context.capturedFrames !== undefined &&
    isRevisitDuplicate(
      anchor,
      next,
      context.capturedFrames,
      thresholds,
      context.revisitWindowSeconds ?? DEFAULT_REVISIT_WINDOW_SECONDS,
      {
        pipMaskEnabled,
        subtitleMaskEnabled,
        centerMaskEnabled,
        subtitleRegionWeight: context.subtitleRegionWeight,
        centerRegionWeight: context.centerRegionWeight,
        blockMadThreshold: context.blockMadThreshold ?? preset?.blockMadThreshold
      }
    )
  ) {
    return { action: 'skip', reason: 'revisit_skip', metrics, thresholds };
  }

  if (prevChecked !== null) {
    const elapsedWallSeconds = context.elapsedWallSeconds;
    if (typeof elapsedWallSeconds === 'number' && Number.isFinite(elapsedWallSeconds)) {
      // Rate-aware mode: normal 3x playback advances 4.5s of video per 1.5s poll,
      // which must never be mistaken for a 5s seek jump.
      const rate = clampPlaybackRate(context.playbackRate ?? 1);
      const videoDelta = anchor - prevChecked;
      const expectedForward = context.paused ? 0 : Math.max(0, elapsedWallSeconds) * rate;
      if (videoDelta < -SEEK_BACKWARD_TOLERANCE_SECONDS) {
        return { action: 'capture', reason: 'seek_backward', metrics, thresholds };
      }
      if (videoDelta > Math.max(SEEK_JUMP_SECONDS, expectedForward + 3.0)) {
        return { action: 'capture', reason: 'seek_forward', metrics, thresholds };
      }
    } else if (Math.abs(anchor - prevChecked) >= SEEK_JUMP_SECONDS) {
      return { action: 'capture', reason: 'seek_jump', metrics, thresholds };
    }
  }
  if (
    lastCapture !== null &&
    Math.abs(anchor - lastCapture) <
      (context.cooldownSeconds ?? preset?.cooldownSeconds ?? COOLDOWN_SECONDS)
  ) {
    return { action: 'skip', reason: 'cooldown_skip', metrics, thresholds };
  }

  if (isSceneJump(metrics, thresholds)) {
    return { action: 'capture', reason: 'scene_jump', metrics, thresholds };
  }

  const heartbeatEligible =
    (preset?.detectionMode ?? context.mode) === 'hybrid' ||
    context.contentProfile === 'talking_head';
  const talkingHeadHeartbeat = context.contentProfile === 'talking_head';
  if (heartbeatEligible && lastCapture !== null) {
    const sinceLastCapture = anchor - lastCapture;
    const maxHeartbeatSeconds =
      context.maxHeartbeatSeconds ?? preset?.maxHeartbeatSeconds ?? DEFAULT_MAX_HEARTBEAT_SECONDS;
    if (
      sinceLastCapture >= maxHeartbeatSeconds &&
      (talkingHeadHeartbeat ||
        metrics.changedBlockRatio >= HEARTBEAT_MIN_BLOCK_RATIO ||
        metrics.weightedMad >= HEARTBEAT_MIN_MAD)
    ) {
      return { action: 'capture', reason: 'heartbeat', metrics, thresholds };
    }
  }
  return { action: 'skip', reason: 'duplicate_skip', metrics, thresholds };
}
