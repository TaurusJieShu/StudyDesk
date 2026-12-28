import { nativeImage, type NativeImage } from 'electron';
import type {
  ImageProcessor,
  NormalizedRegion,
  RegionRenderResult,
  RenderedImage
} from '../entities/vpm/vpmService';

function load(buffer: Buffer): { image: NativeImage; size: { width: number; height: number } } {
  const image = nativeImage.createFromBuffer(buffer);
  if (image.isEmpty()) throw new Error('图片解码失败');
  return { image, size: image.getSize() };
}

/**
 * Real image rendering for the VPM pack provider, using Electron's
 * nativeImage (no extra native dependency, works cross-platform).
 */
export const electronImageProcessor: ImageProcessor = {
  size(buffer) {
    return load(buffer).size;
  },
  renderFrame(buffer: Buffer, targetWidth: number): RenderedImage {
    const { image, size } = load(buffer);
    const width = Math.max(1, Math.round(targetWidth));
    const resized = width === size.width ? image : image.resize({ width, quality: 'best' });
    const outSize = resized.getSize();
    return {
      buffer: resized.toJPEG(88),
      mimeType: 'image/jpeg',
      width: outSize.width,
      height: outSize.height
    };
  },
  renderRegion(buffer: Buffer, region: NormalizedRegion, maxWidth: number): RegionRenderResult {
    const { image, size } = load(buffer);
    const x = Math.max(0, Math.min(size.width - 1, Math.floor(region.x * size.width)));
    const y = Math.max(0, Math.min(size.height - 1, Math.floor(region.y * size.height)));
    const right = Math.max(
      x + 1,
      Math.min(size.width, Math.ceil((region.x + region.width) * size.width))
    );
    const bottom = Math.max(
      y + 1,
      Math.min(size.height, Math.ceil((region.y + region.height) * size.height))
    );
    const cropWidth = right - x;
    const cropHeight = bottom - y;
    const cropped = image.crop({ x, y, width: cropWidth, height: cropHeight });
    const outputWidth = Math.max(1, Math.min(cropWidth, Math.round(maxWidth)));
    const resized =
      outputWidth < cropWidth ? cropped.resize({ width: outputWidth, quality: 'best' }) : cropped;
    const outSize = resized.getSize();
    return {
      buffer: resized.toPNG(),
      mimeType: 'image/png',
      width: outSize.width,
      height: outSize.height,
      pixelBox: { x, y, width: cropWidth, height: cropHeight },
      sourceSize: { width: size.width, height: size.height },
      outputSize: { width: outSize.width, height: outSize.height }
    };
  }
};
