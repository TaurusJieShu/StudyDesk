import {
  resolveEffectiveDistillParams,
  type DistillContentPresetId
} from '../../shared/distillPolicy';
import { PNG } from 'pngjs';
import type { SceneSensitivity, WebDistillDetectionMode } from '../../shared/tasks';
import { clampPlaybackRate } from './timelineAudio';
import { clampUnit, type FrameFeatures } from './framePool';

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
export const PORTRAIT_SUBTITLE_BAND_RATIO = 0.25;
export const SUBTITLE_WEIGHT = 0.12;
export const CENTER_REGION_WEIGHT = 0.15;
export const MIN_DHASH_VALID_BITS = 32;
export const STRUCTURAL_EDGE_FACTOR = 2;
export const STRUCTURAL_GAIN_SATURATION = 0.04;
/** Candidate edges below this fraction of the valid area are probe noise. */
export const STRUCTURAL_MIN_CANDIDATE_FRACTION = 0.0025;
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
const FULL_DHASH_MASK = (1n << 64n) - 1n;
const ROW_CHANGE_MEMORY = 3;
const ROW_CHANGE_MIN_MEAN = 2.5;

export interface SubtitleBandInput {
  width: number;
  height: number;
  videoWidth?: number | null;
  videoHeight?: number | null;
  /** Explicit viewport fallback cannot prove the embedded video bounds. */
  viewportFallback?: boolean;
  contentProfile?: DistillContentPresetId;
  subtitleMaskEnabled?: boolean;
}

/**
 * Choose the subtitle-band height from effective video geometry. Portrait
 * videos use the lower quarter; an explicit viewport fallback and code_demo
 * keep the conservative/no-mask behavior.
 */
export function resolveSubtitleBandRatio(input: SubtitleBandInput): number {
  if (input.contentProfile === 'code_demo' || input.subtitleMaskEnabled === false) return 0;
  const hasExplicitVideo =
    typeof input.videoWidth === 'number' &&
    Number.isFinite(input.videoWidth) &&
    input.videoWidth > 0 &&
    typeof input.videoHeight === 'number' &&
    Number.isFinite(input.videoHeight) &&
    input.videoHeight > 0;
  const effectiveWidth = hasExplicitVideo ? input.videoWidth! : input.width;
  const effectiveHeight = hasExplicitVideo ? input.videoHeight! : input.height;
  if (
    input.viewportFallback !== true &&
    Number.isFinite(effectiveWidth) &&
    Number.isFinite(effectiveHeight) &&
    effectiveHeight > effectiveWidth
  ) {
    return PORTRAIT_SUBTITLE_BAND_RATIO;
  }
  return SUBTITLE_BAND_RATIO;
}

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
  /** Effective video content geometry when it differs from the screenshot. */
  videoWidth?: number;
  videoHeight?: number;
  subtitleBandRatio?: number;
  /** 32×18 row-major grayscale luma grid (0..255), 576 entries. */
  luma: Uint8Array;
  /** 6×4 macroblock luma means (24 entries, row-major). */
  blockMeans: Float32Array;
  /** 6×4 macroblock luma variances (24 entries, row-major). */
  blockVariances: Float32Array;
  /** 64-bit horizontal gradient difference hash (8 rows × 8 comparisons). */
  dHash: bigint;
  /** Mask of usable dHash bits (unmasked signatures use all 64 bits). */
  dHashMask?: bigint;
  /** Per-row change summaries retained by the detector after this probe. */
  rowChangeSummary?: ReadonlyArray<number>;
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
  /** Bottom band height; defaults to 18% landscape / 25% portrait. */
  subtitleBandRatio?: number;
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
  /**
   * Recent 3-probe row-change summaries (one score per luma row). Supplied by
   * the capture loop after `updateRowChangeMemory`.
   */
  rowChangeSummary?: ReadonlyArray<number>;
  /** True when frame policy is `unlimited` (`maxFrames = 0`). */
  unlimitedFrames?: boolean;
  /** Allow significant non-subtitle structure jumps to bypass center face masking. */
  rescueSmallCard?: boolean;
}

export interface FrameJumpDecision {
  action: 'capture' | 'skip';
  reason: FrameJumpReason;
  metrics: FrameJumpMetrics | null;
  thresholds: SceneThresholds;
  /** Row history computed for this probe, even when the decision is a skip. */
  rowChangeSummary?: number[];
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

/** Geometry-aware subtitle cell test, preserving the 18% default when omitted. */
export function isSubtitleCellAtRatio(gy: number, ratio = SUBTITLE_BAND_RATIO): boolean {
  if (!(ratio > 0)) return false;
  return (gy + 0.5) / LUMA_ROWS >= 1 - Math.min(0.5, ratio);
}

/** Subtitle row inclusion under an effective crop, mapped to the 32×18 grid. */
function isSubtitleCellForSignature(
  gy: number,
  signature: VisualSignature,
  bandRatioOverride?: number
): boolean {
  const ratio =
    typeof signature.subtitleBandRatio === 'number'
      ? signature.subtitleBandRatio
      : (bandRatioOverride ?? SUBTITLE_BAND_RATIO);
  if (!(ratio > 0)) return false;
  const videoHeight =
    typeof signature.videoHeight === 'number' && signature.videoHeight > 0
      ? signature.videoHeight
      : signature.height;
  const videoWidth =
    typeof signature.videoWidth === 'number' && signature.videoWidth > 0
      ? signature.videoWidth
      : signature.width;
  if (!(signature.height > 0) || !(signature.width > 0)) return false;
  // The screenshot can contain letterboxing. Compute the subtitle boundary in
  // normalized image rows using the effective video aspect only when it fits.
  const videoAspect = videoWidth / videoHeight;
  const imageAspect = signature.width / signature.height;
  let top = 0;
  let bottom = 1;
  const representsEffectiveVideo =
    Math.abs(videoAspect - imageAspect) <= 0.02 ||
    signature.width <= LUMA_COLS ||
    signature.height <= LUMA_ROWS;
  if (!representsEffectiveVideo) {
    if (videoAspect < imageAspect) {
      const rendered = imageAspect / videoAspect;
      top = (1 - 1 / rendered) / 2;
      bottom = 1 - top;
    } else {
      const rendered = videoAspect / imageAspect;
      top = (1 - rendered) / 2;
      bottom = 1 + top;
    }
  }
  const y = (gy + 0.5) / LUMA_ROWS;
  if (y < top || y > bottom) return false;
  const local = (y - top) / Math.max(1e-9, bottom - top);
  return local >= 1 - Math.min(0.5, ratio);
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
export interface ExtractVisualSignatureOptions {
  videoWidth?: number | null;
  videoHeight?: number | null;
  viewportFallback?: boolean;
  contentProfile?: DistillContentPresetId;
  subtitleMaskEnabled?: boolean;
  subtitleBandRatio?: number;
}

export function extractVisualSignature(
  png: Buffer,
  options: ExtractVisualSignatureOptions = {}
): VisualSignature | null {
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

  const bandRatio =
    typeof options.subtitleBandRatio === 'number' && Number.isFinite(options.subtitleBandRatio)
      ? Math.max(0, Math.min(0.5, options.subtitleBandRatio))
      : resolveSubtitleBandRatio({
          width,
          height,
          videoWidth: options.videoWidth ?? null,
          videoHeight: options.videoHeight ?? null,
          viewportFallback: options.viewportFallback,
          contentProfile: options.contentProfile,
          subtitleMaskEnabled: options.subtitleMaskEnabled
        });
  const result: VisualSignature = {
    width,
    height,
    ...(typeof options.videoWidth === 'number' && options.videoWidth > 0
      ? { videoWidth: options.videoWidth }
      : {}),
    ...(typeof options.videoHeight === 'number' && options.videoHeight > 0
      ? { videoHeight: options.videoHeight }
      : {}),
    subtitleBandRatio: bandRatio,
    luma,
    blockMeans,
    blockVariances,
    dHash: 0n,
    dHashMask: FULL_DHASH_MASK
  };

  const thumbSums = new Float64Array(DHASH_COLS * DHASH_ROWS);
  const thumbCounts = new Uint32Array(DHASH_COLS * DHASH_ROWS);
  for (let gy = 0; gy < LUMA_ROWS; gy += 1) {
    if (isSubtitleCellForSignature(gy, result, bandRatio)) continue;
    const ty = Math.min(DHASH_ROWS - 1, Math.floor((gy * DHASH_ROWS) / LUMA_ROWS));
    for (let gx = 0; gx < LUMA_COLS; gx += 1) {
      const tx = Math.min(DHASH_COLS - 1, Math.floor((gx * DHASH_COLS) / LUMA_COLS));
      const cell = ty * DHASH_COLS + tx;
      thumbSums[cell] = (thumbSums[cell] ?? 0) + (luma[gy * LUMA_COLS + gx] ?? 0);
      thumbCounts[cell] = (thumbCounts[cell] ?? 0) + 1;
    }
  }
  let dHash = 0n;
  const rowBitMasks = new Array<bigint>(DHASH_ROWS).fill(0n);
  let bit = 0n;
  for (let ty = 0; ty < DHASH_ROWS; ty += 1) {
    for (let tx = 0; tx < DHASH_COLS - 1; tx += 1) {
      const leftCell = ty * DHASH_COLS + tx;
      const rightCell = leftCell + 1;
      if ((thumbCounts[leftCell] ?? 0) === 0 || (thumbCounts[rightCell] ?? 0) === 0) {
        bit += 1n;
        continue;
      }
      rowBitMasks[ty] = (rowBitMasks[ty] ?? 0n) | (1n << bit);
      const left = (thumbSums[leftCell] ?? 0) / Math.max(1, thumbCounts[leftCell] ?? 0);
      const right = (thumbSums[rightCell] ?? 0) / Math.max(1, thumbCounts[rightCell] ?? 0);
      if (left > right) dHash |= 1n << bit;
      bit += 1n;
    }
  }

  let dHashMask = 0n;
  for (const rowMask of rowBitMasks) dHashMask |= rowMask;
  result.dHash = dHash;
  result.dHashMask = dHashMask;
  return result;
}

export function maskedDHashDistance(left: VisualSignature, right: VisualSignature): number {
  const mask = (left.dHashMask ?? FULL_DHASH_MASK) & (right.dHashMask ?? FULL_DHASH_MASK);
  if (mask === 0n) return 0;
  let validBits = 0;
  let remainingMask = mask;
  while (remainingMask !== 0n) {
    remainingMask &= remainingMask - 1n;
    validBits += 1;
  }
  if (validBits < MIN_DHASH_VALID_BITS) return 0;
  const xor = (left.dHash ^ right.dHash) & mask;
  const distance = (64 * popcount64(xor)) / validBits;
  return Math.max(0, Math.min(64, distance));
}

function rowChangeDispersion(
  prev: VisualSignature,
  next: VisualSignature,
  gy: number
): { mean: number; dispersion: number; changedColumns: number } | null {
  let sum = 0;
  let cells = 0;
  const perBlock = new Float64Array(BLOCK_COLS);
  const perBlockCells = new Uint32Array(BLOCK_COLS);
  for (let gx = 0; gx < LUMA_COLS; gx += 1) {
    const index = gy * LUMA_COLS + gx;
    const diff = Math.abs((prev.luma[index] ?? 0) - (next.luma[index] ?? 0));
    if (!Number.isFinite(diff)) return null;
    sum += diff;
    cells += 1;
    const blockCol = Math.min(BLOCK_COLS - 1, Math.floor((gx * BLOCK_COLS) / LUMA_COLS));
    perBlock[blockCol] = (perBlock[blockCol] ?? 0) + diff;
    perBlockCells[blockCol] = (perBlockCells[blockCol] ?? 0) + 1;
  }
  if (cells === 0) return null;
  let changedColumns = 0;
  for (let col = 0; col < BLOCK_COLS; col += 1) {
    const columnMean = (perBlock[col] ?? 0) / Math.max(1, perBlockCells[col] ?? 0);
    if (columnMean >= ROW_CHANGE_MIN_MEAN) changedColumns += 1;
  }
  const mean = sum / cells;
  let variance = 0;
  for (let gx = 0; gx < LUMA_COLS; gx += 1) {
    const index = gy * LUMA_COLS + gx;
    const diff = Math.abs((prev.luma[index] ?? 0) - (next.luma[index] ?? 0));
    variance += (diff - mean) * (diff - mean);
  }
  variance /= cells;
  return { mean: sum / cells, dispersion: Math.sqrt(variance), changedColumns };
}

/**
 * Recent valid probe summaries plus the derived per-row down-weight scores.
 * Keeping the two shapes separate prevents a single 18-row summary from being
 * mistaken for three independent probes.
 */
export interface RowChangeMemory {
  probes: ReadonlyArray<ReadonlyArray<number>>;
  summary: ReadonlyArray<number>;
}

export const EMPTY_ROW_CHANGE_MEMORY: RowChangeMemory = { probes: [], summary: [] };

/**
 * Update the three-probe row history. A top/subtitle-like row is down-weighted
 * only when the same row moves across ≥3 macroblock columns for at least two
 * of three probes and the change is concentrated in the strip.
 */
export function updateRowChangeMemory(
  memory: RowChangeMemory | undefined,
  prev: VisualSignature,
  next: VisualSignature,
  options: {
    subtitleBandRatio?: number;
    outsideCalmThreshold?: number;
    topRowLimit?: number;
  } = {}
): RowChangeMemory {
  const subtitleRatio =
    options.subtitleBandRatio ??
    next.subtitleBandRatio ??
    prev.subtitleBandRatio ??
    SUBTITLE_BAND_RATIO;
  const outsideCalmThreshold = options.outsideCalmThreshold ?? 6;
  const topRowLimit = options.topRowLimit ?? Math.min(4, LUMA_ROWS);
  const prior = (memory?.probes ?? []).slice(-ROW_CHANGE_MEMORY).map((probe) => probe.slice());
  const rowScores: number[] = [];
  let outsideSum = 0;
  let outsideCells = 0;
  for (let gy = 0; gy < LUMA_ROWS; gy += 1) {
    if (isSubtitleCellForSignature(gy, next, subtitleRatio)) continue;
    for (let gx = 0; gx < LUMA_COLS; gx += 1) {
      const index = gy * LUMA_COLS + gx;
      outsideSum += Math.abs((prev.luma[index] ?? 0) - (next.luma[index] ?? 0));
      outsideCells += 1;
    }
  }
  const outsideMean = outsideCells > 0 ? outsideSum / outsideCells : 0;
  for (let gy = 0; gy < LUMA_ROWS; gy += 1) {
    const summary = rowChangeDispersion(prev, next, gy);
    if (!summary) {
      rowScores.push(0);
      continue;
    }
    const inSubtitleBand = isSubtitleCellForSignature(gy, next, subtitleRatio);
    const inTopStrip = gy < topRowLimit;
    const suspicious =
      (inSubtitleBand || inTopStrip) &&
      summary.mean >= ROW_CHANGE_MIN_MEAN &&
      summary.changedColumns >= 3 &&
      (outsideCells === 0 || outsideMean <= Math.max(outsideCalmThreshold * 2.5, 5));
    rowScores.push(suspicious ? Math.min(1, summary.dispersion / 2.5) : 0);
  }
  prior.push(rowScores);
  while (prior.length > ROW_CHANGE_MEMORY) prior.shift();
  const combined = new Array<number>(LUMA_ROWS).fill(0);
  for (let gy = 0; gy < LUMA_ROWS; gy += 1) {
    let hits = 0;
    let score = 0;
    for (const rows of prior) {
      const value = Math.max(0, Math.min(1, rows[gy] ?? 0));
      if (value > 0) hits += 1;
      score = Math.max(score, value);
    }
    combined[gy] = hits >= 2 ? Math.max(0, Math.min(1, score)) : 0;
  }
  return { probes: prior, summary: combined };
}

/** One-line, zero-OCR structural feature extraction for 160×90-ish gray images. */
export interface ExtractFrameStructuralFeaturesInput {
  /** Optional PNG; decoded exactly once here if no gray image is supplied. */
  png?: Buffer | null;
  /** Optional gray image (row-major, 0..255), preferably around 160×90. */
  gray?: Uint8Array | null;
  grayWidth?: number;
  grayHeight?: number;
  /** Effective subtitle/video geometry for masking. */
  width?: number;
  height?: number;
  videoWidth?: number | null;
  videoHeight?: number | null;
  /** Explicit viewport fallback cannot prove the embedded video bounds. */
  viewportFallback?: boolean;
  subtitleBandRatio?: number;
  contentProfile?: DistillContentPresetId;
  subtitleMaskEnabled?: boolean;
  /** Structural edge threshold; presets normally pass blockMadThreshold. */
  edgeThreshold?: number;
  prevGray?: Uint8Array | null;
  /**
   * Dimensions of `prevGray`. Production decodes a 1280×720 PNG while the
   * retained probe is at most 160×90; treating the previous buffer as the
   * screenshot size makes the length check fail and silently disables gain.
   */
  prevGrayWidth?: number;
  prevGrayHeight?: number;
  prevFeatures?: FrameFeatures | null;
  /** Threshold normalizers for `change`, normally the active preset values. */
  madThreshold?: number;
  blockThreshold?: number;
  dHashThreshold?: number;
}

export interface FrameStructuralFeatures extends FrameFeatures {
  /** Number of flagged edge pixels in the non-subtitle area. */
  edgePixels: number;
  /** Non-subtitle valid pixel count. */
  validPixels: number;
  /** Flagged new edge pixels relative to `prevGray`. */
  newEdgePixels: number;
  /** New-edge bitmap from this probe; useful for optional reprobe confirmation. */
  persistentEdgeCandidateMask: Uint8Array;
  /** Probed image dimensions. */
  width: number;
  height: number;
  subtitleBandRatio: number;
  /** Downscaled gray probe (row-major) reused by the next comparison. */
  gray: Uint8Array;
  grayWidth: number;
  grayHeight: number;
}

interface GrayFrame {
  width: number;
  height: number;
  data: Uint8Array;
}

function grayFromPng(png: Buffer): GrayFrame | null {
  let image: PNG;
  try {
    image = PNG.sync.read(png);
  } catch {
    return null;
  }
  if (!(image.width > 0 && image.height > 0)) return null;
  const gray = new Uint8Array(image.width * image.height);
  for (let index = 0; index < gray.length; index += 1) {
    const offset = index * 4;
    const alpha = (image.data[offset + 3] ?? 255) / 255;
    const luma =
      0.299 * (image.data[offset] ?? 0) +
      0.587 * (image.data[offset + 1] ?? 0) +
      0.114 * (image.data[offset + 2] ?? 0);
    gray[index] = Math.max(0, Math.min(255, Math.round(luma * alpha + 255 * (1 - alpha))));
  }
  return { width: image.width, height: image.height, data: gray };
}

function resizeGray(
  source: Uint8Array,
  sourceWidth: number,
  sourceHeight: number,
  targetWidth: number,
  targetHeight: number
): Uint8Array | null {
  if (!(sourceWidth > 0 && sourceHeight > 0 && targetWidth > 0 && targetHeight > 0)) return null;
  if (source.length < sourceWidth * sourceHeight) return null;
  if (sourceWidth === targetWidth && sourceHeight === targetHeight) {
    return source.slice(0, targetWidth * targetHeight);
  }
  const output = new Uint8Array(targetWidth * targetHeight);
  for (let y = 0; y < targetHeight; y += 1) {
    const sourceY = Math.min(
      sourceHeight - 1,
      Math.floor(((y + 0.5) * sourceHeight) / targetHeight)
    );
    for (let x = 0; x < targetWidth; x += 1) {
      const sourceX = Math.min(
        sourceWidth - 1,
        Math.floor(((x + 0.5) * sourceWidth) / targetWidth)
      );
      output[y * targetWidth + x] = source[sourceY * sourceWidth + sourceX] ?? 0;
    }
  }
  return output;
}

interface StructuralGrid {
  width: number;
  height: number;
  gray: Uint8Array;
  gradient: Float32Array;
  valid: Uint8Array;
  bandRatio: number;
  top: number;
  bottom: number;
}

function structuralGrid(input: ExtractFrameStructuralFeaturesInput): StructuralGrid | null {
  let gray: Uint8Array;
  let width: number;
  let height: number;
  if (input.gray) {
    width = Math.max(0, Math.floor(input.grayWidth ?? input.width ?? input.videoWidth ?? 0));
    height = Math.max(0, Math.floor(input.grayHeight ?? input.height ?? input.videoHeight ?? 0));
    if (!(width > 0 && height > 0) || input.gray.length < width * height) return null;
    gray = input.gray;
  } else if (input.png) {
    const decoded = grayFromPng(input.png);
    if (!decoded) return null;
    width = decoded.width;
    height = decoded.height;
    gray = decoded.data;
  } else {
    return null;
  }
  const targetWidth = Math.max(
    1,
    Math.min(MAX_SAMPLE_COLS, Math.round(width * (90 / Math.max(1, height))))
  );
  const targetHeight = Math.max(
    1,
    Math.min(MAX_SAMPLE_ROWS, Math.round(height * (160 / Math.max(1, width))))
  );
  return makeStructuralGrid(gray, width, height, targetWidth, targetHeight, input);
}

function makeStructuralGrid(
  gray: Uint8Array,
  width: number,
  height: number,
  targetWidth: number,
  targetHeight: number,
  input: ExtractFrameStructuralFeaturesInput
): StructuralGrid | null {
  const resized = resizeGray(gray, width, height, targetWidth, targetHeight);
  if (!resized) return null;
  const screenshotWidth = input.width ?? width;
  const screenshotHeight = input.height ?? height;
  const videoWidth = input.videoWidth ?? null;
  const videoHeight = input.videoHeight ?? null;
  const bandRatio =
    typeof input.subtitleBandRatio === 'number' && Number.isFinite(input.subtitleBandRatio)
      ? Math.max(0, Math.min(0.5, input.subtitleBandRatio))
      : resolveSubtitleBandRatio({
          width: screenshotWidth,
          height: screenshotHeight,
          videoWidth,
          videoHeight,
          viewportFallback: input.viewportFallback,
          contentProfile: input.contentProfile,
          subtitleMaskEnabled: input.subtitleMaskEnabled
        });
  const imageAspect = width / Math.max(1, height);
  const effectiveWidth = videoWidth && videoWidth > 0 ? videoWidth : screenshotWidth;
  const effectiveHeight = videoHeight && videoHeight > 0 ? videoHeight : screenshotHeight;
  const videoAspect = effectiveWidth / Math.max(1, effectiveHeight);
  let top = 0;
  let bottom = 1;
  if (Math.abs(videoAspect - imageAspect) > 0.02) {
    if (videoAspect < imageAspect) {
      const rendered = imageAspect / videoAspect;
      top = (1 - 1 / rendered) / 2;
      bottom = 1 - top;
    } else {
      const rendered = videoAspect / imageAspect;
      top = (1 - rendered) / 2;
      bottom = 1 + top;
    }
  }
  const valid = new Uint8Array(targetWidth * targetHeight);
  const gradient = new Float32Array(targetWidth * targetHeight);
  for (let y = 0; y < targetHeight; y += 1) {
    const normalizedY = (y + 0.5) / targetHeight;
    for (let x = 0; x < targetWidth; x += 1) {
      const index = y * targetWidth + x;
      const inVideo = normalizedY >= top && normalizedY <= bottom;
      const localY = Math.max(0, Math.min(1, (normalizedY - top) / Math.max(1e-9, bottom - top)));
      const inSubtitle = bandRatio > 0 && localY >= 1 - Math.min(0.5, bandRatio);
      if (inVideo && !inSubtitle) valid[index] = 1;
      if (x === 0 || y === 0) continue;
      const left = resized[index - 1] ?? 0;
      const up = resized[index - targetWidth] ?? 0;
      const center = resized[index] ?? 0;
      gradient[index] = Math.max(Math.abs(center - left), Math.abs(center - up));
    }
  }
  return {
    width: targetWidth,
    height: targetHeight,
    gray: resized,
    gradient,
    valid,
    bandRatio,
    top,
    bottom
  };
}

function buildEdgeMask(grid: StructuralGrid, threshold: number): Uint8Array {
  const mask = new Uint8Array(grid.width * grid.height);
  for (let index = 0; index < mask.length; index += 1) {
    if (!grid.valid[index] || (grid.gradient[index] ?? 0) < threshold) continue;
    mask[index] = 1;
  }
  return mask;
}

/** Scale structural thresholds to the normalized 160×90 probe grid. */
function scaledThreshold(grid: StructuralGrid, baseThreshold: number): number {
  const baseArea = MAX_SAMPLE_COLS * MAX_SAMPLE_ROWS;
  return (
    baseThreshold *
    STRUCTURAL_EDGE_FACTOR *
    Math.sqrt(baseArea / Math.max(1, grid.width * grid.height))
  );
}

function edgeInNeighborhood(
  width: number,
  height: number,
  gradient: Float32Array,
  x: number,
  y: number,
  threshold: number
): boolean {
  for (let dy = -1; dy <= 1; dy += 1) {
    const ny = y + dy;
    if (ny < 0 || ny >= height) continue;
    for (let dx = -1; dx <= 1; dx += 1) {
      const nx = x + dx;
      if (nx < 0 || nx >= width) continue;
      if ((gradient[ny * width + nx] ?? 0) >= threshold) return true;
    }
  }
  return false;
}

function computeChangeNormalizers(
  prev: StructuralGrid,
  next: StructuralGrid
): { medianMad: number; blockRate: number } {
  const pad = prev.width / BLOCK_COLS;
  const rowPad = prev.height / BLOCK_ROWS;
  const madList: number[] = [];
  let movedBlocks = 0;
  let validBlocks = 0;
  for (let block = 0; block < BLOCK_COUNT; block += 1) {
    const x0 = Math.floor((block % BLOCK_COLS) * pad);
    const x1 = Math.floor(((block % BLOCK_COLS) + 1) * pad);
    const y0 = Math.floor(Math.floor(block / BLOCK_COLS) * rowPad);
    const y1 = Math.floor((Math.floor(block / BLOCK_COLS) + 1) * rowPad);
    let total = 0;
    let count = 0;
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const index = y * next.width + x;
        if (!next.valid[index] || !prev.valid[index]) continue;
        total += Math.abs((next.gray[index] ?? 0) - (prev.gray[index] ?? 0));
        count += 1;
      }
    }
    if (count === 0) continue;
    const mad = total / count;
    madList.push(mad);
    validBlocks += 1;
    if (mad >= BLOCK_MAD_THRESHOLD) movedBlocks += 1;
  }
  madList.sort((left, right) => left - right);
  const median =
    madList.length === 0
      ? 0
      : madList.length % 2 === 1
        ? (madList[Math.floor(madList.length / 2)] ?? 0)
        : ((madList[madList.length / 2 - 1] ?? 0) + (madList[madList.length / 2] ?? 0)) / 2;
  return { medianMad: median, blockRate: validBlocks > 0 ? movedBlocks / validBlocks : 0 };
}

function maskedHashDistanceFromGray(prev: StructuralGrid, next: StructuralGrid): number {
  let validBits = 0;
  let differing = 0;
  for (let row = 0; row < DHASH_ROWS; row += 1) {
    for (let column = 0; column < DHASH_COLS - 1; column += 1) {
      let leftValid = false;
      let rightValid = false;
      let leftLuma = 0;
      let rightLuma = 0;
      let leftCount = 0;
      let rightCount = 0;
      for (let y = 0; y < next.height; y += 1) {
        if (Math.min(DHASH_ROWS - 1, Math.floor((y * DHASH_ROWS) / next.height)) !== row) continue;
        for (let x = 0; x < next.width; x += 1) {
          const cellX = Math.min(DHASH_COLS - 1, Math.floor((x * DHASH_COLS) / next.width));
          if (cellX !== column && cellX !== column + 1) continue;
          const index = y * next.width + x;
          if (!next.valid[index] || !prev.valid[index]) continue;
          if (cellX === column) {
            leftLuma += next.gray[index] ?? 0;
            leftCount += 1;
            leftValid = true;
          } else {
            rightLuma += next.gray[index] ?? 0;
            rightCount += 1;
            rightValid = true;
          }
        }
      }
      if (!leftValid || !rightValid || leftCount === 0 || rightCount === 0) continue;
      validBits += 1;
      let prevLeft = 0;
      let prevRight = 0;
      let prevLeftCount = 0;
      let prevRightCount = 0;
      for (let y = 0; y < prev.height; y += 1) {
        if (Math.min(DHASH_ROWS - 1, Math.floor((y * DHASH_ROWS) / prev.height)) !== row) continue;
        for (let x = 0; x < prev.width; x += 1) {
          const cellX = Math.min(DHASH_COLS - 1, Math.floor((x * DHASH_COLS) / prev.width));
          if (cellX !== column && cellX !== column + 1) continue;
          const index = y * prev.width + x;
          if (!prev.valid[index] || !next.valid[index]) continue;
          if (cellX === column) {
            prevLeft += prev.gray[index] ?? 0;
            prevLeftCount += 1;
          } else {
            prevRight += prev.gray[index] ?? 0;
            prevRightCount += 1;
          }
        }
      }
      if (prevLeftCount === 0 || prevRightCount === 0) continue;
      const nextBit = leftLuma / leftCount > rightLuma / rightCount;
      const prevBit = prevLeft / prevLeftCount > prevRight / prevRightCount;
      if (nextBit !== prevBit) differing += 1;
    }
  }
  return validBits >= MIN_DHASH_VALID_BITS ? (64 * differing) / validBits : 0;
}

function structuralMasks(
  current: StructuralGrid,
  previous: StructuralGrid | null,
  threshold: number
): { edgeMask: Uint8Array; newMask: Uint8Array; edgePixels: number; newEdgePixels: number } {
  const edgeMask = buildEdgeMask(current, threshold);
  const newMask = new Uint8Array(edgeMask.length);
  let edgePixels = 0;
  let newEdgePixels = 0;
  for (let y = 0; y < current.height; y += 1) {
    for (let x = 0; x < current.width; x += 1) {
      const index = y * current.width + x;
      if (!edgeMask[index]) continue;
      edgePixels += 1;
      if (!previous) continue;
      const had =
        previous.gradient[index] !== undefined &&
        edgeInNeighborhood(
          previous.width,
          previous.height,
          previous.gradient,
          x,
          y,
          threshold * 0.5
        );
      if (!had) {
        newMask[index] = 1;
        newEdgePixels += 1;
      }
    }
  }
  return { edgeMask, newMask, edgePixels, newEdgePixels };
}

export function extractFrameStructuralFeatures(
  input: ExtractFrameStructuralFeaturesInput
): FrameStructuralFeatures | null {
  const current = structuralGrid(input);
  if (!current) return null;
  const baseThreshold = Math.max(
    1,
    Number.isFinite(input.edgeThreshold) ? input.edgeThreshold! : 14
  );
  const edgeThreshold = scaledThreshold(current, baseThreshold);
  let previous: StructuralGrid | null = null;
  if (input.prevGray) {
    const explicitPrevWidth = input.prevGrayWidth ?? input.grayWidth;
    const explicitPrevHeight = input.prevGrayHeight ?? input.grayHeight;
    const prevMatchesCurrentGrid =
      explicitPrevWidth === undefined &&
      explicitPrevHeight === undefined &&
      input.prevGray.length === current.width * current.height;
    previous = makeStructuralGrid(
      input.prevGray,
      explicitPrevWidth ??
        (prevMatchesCurrentGrid ? current.width : (input.width ?? input.videoWidth ?? current.width)),
      explicitPrevHeight ??
        (prevMatchesCurrentGrid
          ? current.height
          : (input.height ?? input.videoHeight ?? current.height)),
      current.width,
      current.height,
      input
    );
    if (previous) {
      previous.valid.set(current.valid);
      previous.bandRatio = current.bandRatio;
      previous.top = current.top;
      previous.bottom = current.bottom;
    }
  }
  const masks = structuralMasks(current, previous, edgeThreshold);
  let validPixels = 0;
  let gradientSquareSum = 0;
  let edgeGradientSquareSum = 0;
  for (let index = 0; index < current.valid.length; index += 1) {
    if (!current.valid[index]) continue;
    validPixels += 1;
    const gradient = current.gradient[index] ?? 0;
    gradientSquareSum += gradient * gradient;
    if (masks.edgeMask[index]) edgeGradientSquareSum += gradient * gradient;
  }
  if (validPixels === 0) return null;
  const edges = clampUnit((4 * masks.edgePixels) / validPixels);
  const clarity = clampUnit(
    Math.sqrt(edgeGradientSquareSum / Math.max(1, masks.edgePixels)) / (4 * baseThreshold)
  );
  const medianData = computeChangeNormalizers(
    previous ??
      makeStructuralGrid(
        input.gray ?? current.gray,
        current.width,
        current.height,
        current.width,
        current.height,
        input
      )!,
    current
  );
  const hashDistance = previous ? maskedHashDistanceFromGray(previous, current) : 0;
  const madNeeds = Math.max(1, input.madThreshold ?? 10.5);
  const blockRatioNeeds = Math.max(1e-6, input.blockThreshold ?? 0.18);
  const hashNeeds = Math.max(1, input.dHashThreshold ?? 10);
  let change: number;
  if (previous) {
    const normalized = [
      Math.max(0, medianData.medianMad / madNeeds),
      Math.max(0, medianData.blockRate / blockRatioNeeds),
      Math.max(0, hashDistance / hashNeeds)
    ].sort((left, right) => left - right);
    change = clampUnit(normalized[1] ?? 0);
  } else if (input.prevFeatures) {
    change = clampUnit(input.prevFeatures.change);
  } else {
    change = clampUnit(Math.max(0.15, edges * 0.5, clarity * 0.5));
  }
  void gradientSquareSum;
  const persistentNewEdgePixels = masks.newEdgePixels;
  const gain =
    previous &&
    validPixels > 0 &&
    persistentNewEdgePixels >= validPixels * STRUCTURAL_MIN_CANDIDATE_FRACTION
      ? clampUnit(persistentNewEdgePixels / validPixels / STRUCTURAL_GAIN_SATURATION)
      : 0;
  return {
    change,
    gain,
    edges,
    clarity,
    edgePixels: masks.edgePixels,
    validPixels,
    newEdgePixels: persistentNewEdgePixels,
    persistentEdgeCandidateMask: masks.newMask,
    width: current.width,
    height: current.height,
    subtitleBandRatio: current.bandRatio,
    gray: current.gray.slice(),
    grayWidth: current.width,
    grayHeight: current.height
  };
}

export const DEFAULT_VIDEO_TIME_STEP_MS = 500;
export const MIN_VIDEO_TIME_POLL_MS = 120;
export const MAX_VIDEO_TIME_POLL_MS = 500;

export function computeRateAwarePollMs(basePollMs: number, playbackRate: number): number {
  const base =
    typeof basePollMs === 'number' && Number.isFinite(basePollMs) && basePollMs > 0
      ? basePollMs
      : 1500;
  const rate = typeof playbackRate === 'number' && Number.isFinite(playbackRate) ? playbackRate : 1;
  return Math.max(350, Math.round(base / Math.max(1, rate)));
}

/**
 * Video-time polling interval for scene/hybrid sampling:
 * `clamp(120, 500, Math.round(videoStepMs / Math.max(1, actualRate)))`.
 * At 1× → 500ms, 2× → 250ms, 3× → 167ms, 4× → 125ms.
 */
export function computeVideoTimePollMs(
  playbackRate: number,
  videoStepMs = DEFAULT_VIDEO_TIME_STEP_MS
): number {
  const step =
    typeof videoStepMs === 'number' && Number.isFinite(videoStepMs) && videoStepMs > 0
      ? videoStepMs
      : DEFAULT_VIDEO_TIME_STEP_MS;
  const rate = typeof playbackRate === 'number' && Number.isFinite(playbackRate) ? playbackRate : 1;
  return Math.max(
    MIN_VIDEO_TIME_POLL_MS,
    Math.min(MAX_VIDEO_TIME_POLL_MS, Math.round(step / Math.max(1, rate)))
  );
}

export function computeShortReprobeDelayMs(playbackRate: number): number {
  const rate = typeof playbackRate === 'number' && Number.isFinite(playbackRate) ? playbackRate : 1;
  return Math.max(100, Math.min(400, Math.round(400 / Math.max(1, rate))));
}

/**
 * Animated text-card settle reprobe delay in wall milliseconds, targeting
 * roughly +0.30 to +0.60s of video time (default +0.45s).
 */
export function computeSettleReprobeDelayMs(
  playbackRate: number,
  targetVideoSeconds = 0.45
): number {
  const rate = typeof playbackRate === 'number' && Number.isFinite(playbackRate) ? playbackRate : 1;
  const clampedTarget = Math.max(0.3, Math.min(0.6, Number.isFinite(targetVideoSeconds) ? targetVideoSeconds : 0.45));
  return Math.max(100, Math.min(600, Math.round((clampedTarget * 1000) / Math.max(1, rate))));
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
    subtitleBandRatio?: number;
    rowChangeSummary?: ReadonlyArray<number>;
  } = {}
): FrameJumpMetrics {
  const pipMaskEnabled = options.pipMaskEnabled !== false;
  const subtitleMaskEnabled = options.subtitleMaskEnabled === true;
  const centerMaskEnabled = options.centerMaskEnabled === true;
  const subtitleWeight = Math.max(0, Math.min(1, options.subtitleRegionWeight ?? SUBTITLE_WEIGHT));
  const centerWeight = Math.max(0, Math.min(1, options.centerRegionWeight ?? CENTER_REGION_WEIGHT));
  const subtitleRatio =
    options.subtitleBandRatio ?? next.subtitleBandRatio ?? prev.subtitleBandRatio;
  const rowChangeSummary =
    options.rowChangeSummary ?? next.rowChangeSummary ?? prev.rowChangeSummary;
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
    if (isSubtitleCellForSignature(gy, next, subtitleRatio)) {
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
  const applySubtitleMask =
    subtitleMaskEnabled &&
    subtitleRatio !== 0 &&
    (subtitleMean > Math.max(2, mainMean * 1.6) ||
      (rowChangeSummary?.some((value) => value >= 0.35) === true && subtitleMean >= 2));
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
    if (applySubtitleMask && isSubtitleCellForSignature(gy, next, subtitleRatio)) {
      weight = Math.min(weight, subtitleWeight);
    }
    if (applySubtitleMask && rowChangeSummary && (rowChangeSummary[gy] ?? 0) >= 0.35) {
      weight = Math.min(weight, Math.max(0.2, 1 - (rowChangeSummary[gy] ?? 0) * 0.8));
    }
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
      if (
        isSubtitleCellForSignature(
          Math.min(LUMA_ROWS - 1, Math.floor(((row + 0.5) / BLOCK_ROWS) * LUMA_ROWS)),
          next,
          subtitleRatio
        )
      ) {
        continue;
      }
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
    dHashDistance: maskedDHashDistance(prev, next)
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
    subtitleBandRatio?: number;
    rowChangeSummary?: ReadonlyArray<number>;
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
  const subtitleBandRatio =
    context.subtitleBandRatio ?? next.subtitleBandRatio ?? prev.subtitleBandRatio;
  const rowChangeSummary =
    context.rowChangeSummary ?? next.rowChangeSummary ?? prev.rowChangeSummary;
  const metrics = compareVisualSignatures(prev, next, {
    pipMaskEnabled,
    subtitleMaskEnabled,
    centerMaskEnabled,
    subtitleRegionWeight: context.subtitleRegionWeight,
    centerRegionWeight: context.centerRegionWeight,
    blockMadThreshold: context.blockMadThreshold ?? preset?.blockMadThreshold,
    subtitleBandRatio,
    rowChangeSummary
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
        blockMadThreshold: context.blockMadThreshold ?? preset?.blockMadThreshold,
        subtitleBandRatio,
        rowChangeSummary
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

  // Unlimited mode rescue: prevent center face masking from swallowing a sudden
  // overlay/data card or chart that overlaps the lecturer region.
  if ((context.unlimitedFrames === true || context.rescueSmallCard === true) && centerMaskEnabled) {
    const unmasked = compareVisualSignatures(prev, next, {
      pipMaskEnabled,
      subtitleMaskEnabled,
      centerMaskEnabled: false,
      subtitleRegionWeight: context.subtitleRegionWeight,
      blockMadThreshold: context.blockMadThreshold ?? preset?.blockMadThreshold,
      subtitleBandRatio,
      rowChangeSummary
    });
    if (
      unmasked.changedBlocks >= 2 &&
      (unmasked.dHashDistance >= Math.max(5, thresholds.dHashThreshold * 0.75) ||
        unmasked.weightedMad >= Math.max(8, thresholds.madThreshold * 0.7))
    ) {
      return { action: 'capture', reason: 'scene_jump', metrics: unmasked, thresholds };
    }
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
