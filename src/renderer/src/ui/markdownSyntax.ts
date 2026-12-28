import type { Root } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { mathFromMarkdown } from 'mdast-util-math';
import { gfm } from 'micromark-extension-gfm';
import { math } from 'micromark-extension-math';

const syntax = {
  extensions: [gfm(), math()],
  mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()]
};

export function parseNoteMarkdown(source: string): Root {
  return fromMarkdown(source, syntax);
}

export function isMarkdownRasterImage(source: string): boolean {
  return /^data:image\/(?:png|jpe?g|webp|gif);base64,[a-z0-9+/]+={0,2}$/i.test(source);
}

/** Only renderer-owned asset URLs and supported raster data URLs may reach an img. */
export function resolveSafeMarkdownImage(
  src: string,
  resolver?: (rawSrc: string) => string | null
): string | undefined {
  const safe = (value: string): boolean => {
    if (isMarkdownRasterImage(value)) return true;
    try {
      const url = new URL(value);
      return (
        url.protocol === 'studydesk-asset:' &&
        url.hostname === 'vault-file' &&
        !url.username &&
        !url.password &&
        !url.port &&
        url.pathname.startsWith('/')
      );
    } catch {
      return false;
    }
  };
  if (isMarkdownRasterImage(src)) return src;
  // Reject encoded separators and hidden path segments before the host resolver sees them.
  try {
    const path = src.split(/[?#]/, 1)[0] ?? '';
    if (
      path.split('/').some((raw) => {
        const segment = decodeURIComponent(raw);
        return (
          /[\\/]/.test(segment) ||
          Array.from(segment).some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127) ||
          (segment.startsWith('.') && segment !== '.' && segment !== '..')
        );
      })
    )
      return undefined;
  } catch {
    return undefined;
  }
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/)/i.test(src) || !resolver) return undefined;
  const resolved = resolver(src);
  return resolved && safe(resolved) ? resolved : undefined;
}
