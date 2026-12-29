import { PNG } from 'pngjs';
import * as jpeg from 'jpeg-js';
import type {
  ImageProcessor,
  NormalizedRegion,
  RegionRenderResult,
  RenderedImage
} from './vpmService';

interface RgbaImage {
  width: number;
  height: number;
  data: Buffer;
}

function isPng(buffer: Buffer): boolean {
  return (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  );
}

function decode(buffer: Buffer): RgbaImage {
  if (isPng(buffer)) {
    const png = PNG.sync.read(buffer);
    return { width: png.width, height: png.height, data: Buffer.from(png.data) };
  }
  const decoded = jpeg.decode(buffer, { useTArray: true, formatAsRGBA: true });
  return {
    width: decoded.width,
    height: decoded.height,
    data: Buffer.from(decoded.data)
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function resizeRgba(
  source: Buffer,
  sourceWidth: number,
  sourceHeight: number,
  width: number,
  height: number
): Buffer {
  if (width === sourceWidth && height === sourceHeight) return Buffer.from(source);
  const output = Buffer.alloc(width * height * 4);
  const downscale = width < sourceWidth && height < sourceHeight;
  for (let y = 0; y < height; y += 1) {
    if (downscale) {
      const sy0 = Math.floor((y * sourceHeight) / height);
      const sy1 = Math.max(sy0 + 1, Math.ceil(((y + 1) * sourceHeight) / height));
      const yEnd = Math.min(sourceHeight, sy1);
      for (let x = 0; x < width; x += 1) {
        const sx0 = Math.floor((x * sourceWidth) / width);
        const sx1 = Math.max(sx0 + 1, Math.ceil(((x + 1) * sourceWidth) / width));
        const xEnd = Math.min(sourceWidth, sx1);
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        let count = 0;
        for (let sy = sy0; sy < yEnd; sy += 1) {
          for (let sx = sx0; sx < xEnd; sx += 1) {
            const index = (sy * sourceWidth + sx) * 4;
            r += source[index] ?? 0;
            g += source[index + 1] ?? 0;
            b += source[index + 2] ?? 0;
            a += source[index + 3] ?? 0;
            count += 1;
          }
        }
        const target = (y * width + x) * 4;
        const divisor = count || 1;
        output[target] = Math.round(r / divisor);
        output[target + 1] = Math.round(g / divisor);
        output[target + 2] = Math.round(b / divisor);
        output[target + 3] = Math.round(a / divisor);
      }
      continue;
    }
    const gy = ((y + 0.5) * sourceHeight) / height - 0.5;
    const y0 = clamp(Math.floor(gy), 0, sourceHeight - 1);
    const y1 = clamp(y0 + 1, 0, sourceHeight - 1);
    const fy = clamp(gy - y0, 0, 1);
    for (let x = 0; x < width; x += 1) {
      const gx = ((x + 0.5) * sourceWidth) / width - 0.5;
      const x0 = clamp(Math.floor(gx), 0, sourceWidth - 1);
      const x1 = clamp(x0 + 1, 0, sourceWidth - 1);
      const fx = clamp(gx - x0, 0, 1);
      const target = (y * width + x) * 4;
      for (let channel = 0; channel < 4; channel += 1) {
        const topLeft = source[(y0 * sourceWidth + x0) * 4 + channel] ?? 0;
        const topRight = source[(y0 * sourceWidth + x1) * 4 + channel] ?? 0;
        const bottomLeft = source[(y1 * sourceWidth + x0) * 4 + channel] ?? 0;
        const bottomRight = source[(y1 * sourceWidth + x1) * 4 + channel] ?? 0;
        const top = topLeft + (topRight - topLeft) * fx;
        const bottom = bottomLeft + (bottomRight - bottomLeft) * fx;
        output[target + channel] = Math.round(top + (bottom - top) * fy);
      }
    }
  }
  return output;
}

function encodeJpeg(image: RgbaImage, quality = 88): Buffer {
  const encoded = jpeg.encode({ data: image.data, width: image.width, height: image.height }, quality);
  return Buffer.from(encoded.data);
}

export function renderFeedbackJpeg(buffer: Buffer) {
  const image = decode(buffer);
  for (let offset = 0; offset < image.data.length; offset += 4) {
    const alpha = image.data[offset + 3]! / 255;
    if (alpha === 1) continue;
    for (let channel = 0; channel < 3; channel += 1) {
      image.data[offset + channel] = Math.round(image.data[offset + channel]! * alpha + 255 * (1 - alpha));
    }
    image.data[offset + 3] = 255;
  }
  const scale = Math.min(1, 640 / Math.max(image.width, image.height));
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  const data = resizeRgba(image.data, image.width, image.height, width, height);
  return {
    jpeg: encodeJpeg({ width, height, data }, 80),
    orig_width: image.width,
    orig_height: image.height,
    saved_width: width,
    saved_height: height
  };
}

function encodePng(image: RgbaImage): Buffer {
  const png = new PNG({ width: image.width, height: image.height });
  png.data = Buffer.from(image.data);
  return PNG.sync.write(png);
}

/**
 * Pure-JS image processor for the standalone demo server (`npm run demo:pack`
 * / `node scripts/mcp.mjs --demo`), where Electron's nativeImage is not
 * available. The Electron app keeps using nativeImage.
 */
export const nodeImageProcessor: ImageProcessor = {
  size(buffer) {
    const image = decode(buffer);
    return { width: image.width, height: image.height };
  },
  renderFrame(buffer, targetWidth): RenderedImage {
    const image = decode(buffer);
    const width = Math.max(1, Math.round(targetWidth));
    const height = Math.max(1, Math.round((image.height * width) / image.width));
    const resized = resizeRgba(image.data, image.width, image.height, width, height);
    return {
      buffer: encodeJpeg({ width, height, data: resized }),
      mimeType: 'image/jpeg',
      width,
      height
    };
  },
  renderRegion(buffer, region: NormalizedRegion, maxWidth: number): RegionRenderResult {
    const image = decode(buffer);
    const x = clamp(Math.floor(region.x * image.width), 0, image.width - 1);
    const y = clamp(Math.floor(region.y * image.height), 0, image.height - 1);
    const right = clamp(Math.ceil((region.x + region.width) * image.width), x + 1, image.width);
    const bottom = clamp(Math.ceil((region.y + region.height) * image.height), y + 1, image.height);
    const cropWidth = right - x;
    const cropHeight = bottom - y;
    const cropped = Buffer.alloc(cropWidth * cropHeight * 4);
    for (let row = 0; row < cropHeight; row += 1) {
      const sourceStart = ((y + row) * image.width + x) * 4;
      image.data.copy(cropped, row * cropWidth * 4, sourceStart, sourceStart + cropWidth * 4);
    }
    const outputWidth = Math.max(1, Math.min(cropWidth, Math.round(maxWidth)));
    const outputHeight = Math.max(1, Math.round((cropHeight * outputWidth) / cropWidth));
    const resized = resizeRgba(cropped, cropWidth, cropHeight, outputWidth, outputHeight);
    return {
      buffer: encodePng({ width: outputWidth, height: outputHeight, data: resized }),
      mimeType: 'image/png',
      width: outputWidth,
      height: outputHeight,
      pixelBox: { x, y, width: cropWidth, height: cropHeight },
      sourceSize: { width: image.width, height: image.height },
      outputSize: { width: outputWidth, height: outputHeight }
    };
  }
};
