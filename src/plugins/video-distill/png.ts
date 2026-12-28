import crypto from 'node:crypto';
import { PNG } from 'pngjs';

export interface PngSize {
  width: number;
  height: number;
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47];
const GRID_SIZE = 12;

export function readPngSize(buffer: Buffer): PngSize | null {
  if (buffer.length < 24) return null;
  for (let index = 0; index < PNG_MAGIC.length; index += 1) {
    if (buffer[index] !== PNG_MAGIC[index]) return null;
  }
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

export interface FrameSignature {
  sha256: string;
  width: number;
  height: number;
  grid: number[];
}

/**
 * Cheap perceptual signature: a 12×12 grid of average RGB values. Used only to
 * skip consecutive captures that are byte-identical or visually near-identical.
 */
export function frameSignature(png: Buffer): FrameSignature | null {
  const sha256 = crypto.createHash('sha256').update(png).digest('hex');
  try {
    const image = PNG.sync.read(png);
    const sums = new Float64Array(GRID_SIZE * GRID_SIZE * 3);
    const counts = new Uint32Array(GRID_SIZE * GRID_SIZE);
    const stride = Math.max(1, Math.floor(Math.min(image.width, image.height) / 180));
    for (let y = 0; y < image.height; y += stride) {
      const gy = Math.min(GRID_SIZE - 1, Math.floor((y * GRID_SIZE) / image.height));
      for (let x = 0; x < image.width; x += stride) {
        const gx = Math.min(GRID_SIZE - 1, Math.floor((x * GRID_SIZE) / image.width));
        const cell = gy * GRID_SIZE + gx;
        const offset = (y * image.width + x) * 4;
        sums[cell * 3] = (sums[cell * 3] ?? 0) + (image.data[offset] ?? 0);
        sums[cell * 3 + 1] = (sums[cell * 3 + 1] ?? 0) + (image.data[offset + 1] ?? 0);
        sums[cell * 3 + 2] = (sums[cell * 3 + 2] ?? 0) + (image.data[offset + 2] ?? 0);
        counts[cell] = (counts[cell] ?? 0) + 1;
      }
    }
    const grid: number[] = [];
    for (let cell = 0; cell < GRID_SIZE * GRID_SIZE; cell += 1) {
      const count = counts[cell] ?? 0;
      for (let channel = 0; channel < 3; channel += 1) {
        grid.push(count > 0 ? (sums[cell * 3 + channel] ?? 0) / count : 0);
      }
    }
    return { sha256, width: image.width, height: image.height, grid };
  } catch {
    return { sha256, width: 0, height: 0, grid: [] };
  }
}

export function meanAbsDiff(left: number[], right: number[]): number {
  if (left.length === 0 || left.length !== right.length) return Number.POSITIVE_INFINITY;
  let total = 0;
  for (let index = 0; index < left.length; index += 1) {
    total += Math.abs((left[index] ?? 0) - (right[index] ?? 0));
  }
  return total / left.length;
}

export function maxAbsDiff(left: number[], right: number[]): number {
  if (left.length === 0 || left.length !== right.length) return Number.POSITIVE_INFINITY;
  let worst = 0;
  for (let index = 0; index < left.length; index += 1) {
    worst = Math.max(worst, Math.abs((left[index] ?? 0) - (right[index] ?? 0)));
  }
  return worst;
}
