// Pure, dependency-free helpers for smart frame dedup and thumbnail sizing.
// Works in Chrome MV3 service workers, offscreen documents, popup pages and
// Node unit tests (no DOM / chrome.* access in this module).

export const FRAME_SIGNATURE_COLS = 16;
export const FRAME_SIGNATURE_ROWS = 9;
export const FRAME_PREVIEW_MAX = 5;
export const FRAME_PREVIEW_WIDTH = 120;
export const FRAME_PREVIEW_HEIGHT = 68;
export const SEEK_JUMP_SECONDS = 4;
export const DEFAULT_SENSITIVITY = 'medium';
export const SENSITIVITY_LEVELS = Object.freeze(['low', 'medium', 'high']);

// Mean absolute luma difference (0..1) required to treat a frame as changed.
// "high" sensitivity reacts to smaller visual changes; "low" needs a bigger one.
export const SENSITIVITY_THRESHOLDS = Object.freeze({
  low: 0.16,
  medium: 0.08,
  high: 0.035
});

export function normalizeSensitivity(value) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return SENSITIVITY_LEVELS.includes(normalized) ? normalized : DEFAULT_SENSITIVITY;
}

function clampByte(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(255, Math.round(value)));
}

function dimensionsFor(source) {
  const cols = Number(source && source.cols);
  const rows = Number(source && source.rows);
  if (Number.isInteger(cols) && cols > 0 && Number.isInteger(rows) && rows > 0) {
    return { cols, rows };
  }
  return { cols: FRAME_SIGNATURE_COLS, rows: FRAME_SIGNATURE_ROWS };
}

function signatureFromRgba(data, width, height, cols, rows) {
  const safeWidth = Math.max(1, Math.floor(Number(width) || 0));
  const safeHeight = Math.max(1, Math.floor(Number(height) || 0));
  const luma = new Array(cols * rows).fill(0);
  const total = safeWidth * safeHeight;
  const source = data && typeof data.length === 'number' ? data : [];
  for (let row = 0; row < rows; row += 1) {
    const yStart = Math.floor((row * safeHeight) / rows);
    const yEnd = Math.max(yStart + 1, Math.floor(((row + 1) * safeHeight) / rows));
    for (let col = 0; col < cols; col += 1) {
      const xStart = Math.floor((col * safeWidth) / cols);
      const xEnd = Math.max(xStart + 1, Math.floor(((col + 1) * safeWidth) / cols));
      let sum = 0;
      let count = 0;
      for (let y = yStart; y < yEnd && y < safeHeight; y += 1) {
        for (let x = xStart; x < xEnd && x < safeWidth; x += 1) {
          const offset = (y * safeWidth + x) * 4;
          if (offset + 2 >= source.length) continue;
          const r = Number(source[offset]) || 0;
          const g = Number(source[offset + 1]) || 0;
          const b = Number(source[offset + 2]) || 0;
          sum += 0.299 * r + 0.587 * g + 0.114 * b;
          count += 1;
        }
      }
      luma[row * cols + col] = clampByte(count > 0 ? sum / count : 0);
    }
  }
  if (total === 0) return { cols, rows, luma: new Array(cols * rows).fill(0) };
  return { cols, rows, luma };
}

/**
 * Turn one of the supported pixel sources into a fixed 16x9 luma signature:
 *  - { width, height, data } RGBA pixel buffer (ImageData.data / Uint8ClampedArray)
 *  - { cols, rows, luma } already-computed signature
 *  - flat array / typed array of luma samples (length must match cols * rows)
 */
export function computeThumbSignature(source, options = {}) {
  if (!source) return null;
  if (typeof source === 'object' && source.data && typeof source.data.length === 'number') {
    const cols = Math.max(1, Math.floor(Number(options.cols) || FRAME_SIGNATURE_COLS));
    const rows = Math.max(1, Math.floor(Number(options.rows) || FRAME_SIGNATURE_ROWS));
    const width = Number(source.width) || 0;
    const height = Number(source.height) || 0;
    if (width <= 0 || height <= 0 || source.data.length < width * height * 4) {
      return null;
    }
    return signatureFromRgba(source.data, width, height, cols, rows);
  }
  if (typeof source === 'object' && Array.isArray(source.luma)) {
    const { cols, rows } = dimensionsFor(source);
    const expected = cols * rows;
    if (source.luma.length < expected) return null;
    return {
      cols,
      rows,
      luma: source.luma.slice(0, expected).map((value) => clampByte(Number(value)))
    };
  }
  if (typeof source.length === 'number' && source.length > 0) {
    const cols = Math.max(1, Math.floor(Number(options.cols) || FRAME_SIGNATURE_COLS));
    const rows = Math.max(1, Math.floor(Number(options.rows) || FRAME_SIGNATURE_ROWS));
    const expected = cols * rows;
    if (source.length < expected) return null;
    const luma = new Array(expected);
    for (let index = 0; index < expected; index += 1) {
      luma[index] = clampByte(Number(source[index]));
    }
    return { cols, rows, luma };
  }
  return null;
}

/** Convenience wrapper used by background.js after drawing an OffscreenCanvas. */
export function computeSignatureFromRgba(rgba, width, height, cols, rows) {
  return computeThumbSignature(
    { width, height, data: rgba },
    {
      cols: cols || FRAME_SIGNATURE_COLS,
      rows: rows || FRAME_SIGNATURE_ROWS
    }
  );
}

function normalizeSignature(signature) {
  if (!signature) return null;
  if (Array.isArray(signature.luma)) {
    const { cols, rows } = dimensionsFor(signature);
    if (signature.luma.length < cols * rows) return null;
    return signature;
  }
  if (typeof signature.length === 'number' && signature.length > 0) {
    return computeThumbSignature(signature);
  }
  return null;
}

/** Mean absolute luma difference between two signatures, normalised to 0..1. */
export function frameDiffScore(prev, next) {
  const a = normalizeSignature(prev);
  const b = normalizeSignature(next);
  if (!a || !b) return 1;
  if (a.cols !== b.cols || a.rows !== b.rows) return 1;
  const length = a.cols * a.rows;
  let sum = 0;
  for (let index = 0; index < length; index += 1) {
    sum += Math.abs(Number(a.luma[index]) - Number(b.luma[index]));
  }
  const score = sum / (length * 255);
  return Math.round(score * 1_000_000) / 1_000_000;
}

export function isFrameChanged(prev, next, sensitivity = DEFAULT_SENSITIVITY) {
  const level = normalizeSensitivity(sensitivity);
  if (!prev || !next) return true;
  return frameDiffScore(prev, next) >= SENSITIVITY_THRESHOLDS[level];
}

/**
 * A backward jump of more than 1s (rewind) or a forward jump beyond the
 * expected playback advance always counts as a seek and bypasses dedup.
 */
export function seekJumped(prevSeconds, nextSeconds, expectedAdvanceSeconds = null) {
  if (!Number.isFinite(prevSeconds) || !Number.isFinite(nextSeconds)) return false;
  if (nextSeconds < prevSeconds - 1) return true;
  const expected = Number(expectedAdvanceSeconds);
  const threshold =
    Number.isFinite(expected) && expected > 0
      ? Math.max(SEEK_JUMP_SECONDS, expected * 1.5 + 2)
      : SEEK_JUMP_SECONDS;
  return nextSeconds - prevSeconds > threshold;
}

/**
 * Decide whether the freshly captured frame should be uploaded or skipped as
 * a static duplicate. Never skips the first frame, a frame without signatures,
 * or a frame captured after a video seek jump.
 */
export function shouldCaptureFrame(input = {}) {
  if (input.first === true) return { capture: true, reason: 'first', score: 0 };
  const prevSignature = normalizeSignature(input.prevSignature);
  const nextSignature = normalizeSignature(input.nextSignature);
  if (!prevSignature || !nextSignature) {
    return { capture: true, reason: 'no-signature', score: 0 };
  }
  const score = frameDiffScore(prevSignature, nextSignature);
  const jumped =
    typeof input.seekJump === 'boolean'
      ? input.seekJump
      : seekJumped(input.prevSeconds, input.nextSeconds, input.expectedAdvanceSeconds);
  if (jumped) return { capture: true, reason: 'seek', score };
  const level = normalizeSensitivity(input.sensitivity);
  const changed = score >= SENSITIVITY_THRESHOLDS[level];
  return { capture: changed, reason: changed ? 'changed' : 'static', score };
}

/** Fit an arbitrary screenshot into the 120x68 preview box keeping aspect ratio. */
export function thumbnailSizeFor(
  width,
  height,
  maxWidth = FRAME_PREVIEW_WIDTH,
  maxHeight = FRAME_PREVIEW_HEIGHT
) {
  const safeWidth = Number(width);
  const safeHeight = Number(height);
  if (
    !Number.isFinite(safeWidth) ||
    !Number.isFinite(safeHeight) ||
    safeWidth <= 0 ||
    safeHeight <= 0
  ) {
    return { width: maxWidth, height: maxHeight };
  }
  const scale = Math.min(maxWidth / safeWidth, maxHeight / safeHeight);
  return {
    width: Math.max(1, Math.round(safeWidth * scale)),
    height: Math.max(1, Math.round(safeHeight * scale))
  };
}
