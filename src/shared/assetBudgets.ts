/**
 * Audit #06 P2-04: one content-type aware read budget shared by production,
 * preview and migration paths. A PDF page cache can legitimately exceed the
 * generic image budget, and a long WAV lecture is far larger than a thumbnail.
 */
export const DEFAULT_ASSET_MAX_BYTES = 8 * 1024 * 1024;
export const IMAGE_ASSET_MAX_BYTES = 64 * 1024 * 1024;
export const AUDIO_ASSET_MAX_BYTES = 256 * 1024 * 1024;
export const NOTE_READ_MAX_BYTES = 10 * 1024 * 1024;
export const EXPORT_ASSETS_MAX_BYTES = 256 * 1024 * 1024;
export const EXPORT_ASSETS_MAX_COUNT = 200;

export function assetMaxBytesForContentType(contentType: string): number {
  const normalized = (contentType ?? '').toLowerCase();
  if (normalized.startsWith('image/')) return IMAGE_ASSET_MAX_BYTES;
  if (normalized.startsWith('audio/') || normalized.startsWith('video/')) {
    return AUDIO_ASSET_MAX_BYTES;
  }
  return DEFAULT_ASSET_MAX_BYTES;
}
