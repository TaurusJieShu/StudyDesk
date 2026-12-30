import path from 'node:path';
export interface VaultPathOptions {
  allowRoot?: boolean;
  allowHidden?: boolean;
  allowAssets?: boolean;
}
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}
export function normalizeVaultRelPath(input: string): string {
  return input.replace(/\\/g, '/');
}
export function validateVaultRelPath(relPath: string, options: VaultPathOptions = {}): boolean {
  if (relPath === '') return !!options.allowRoot;
  if (/^(?:\/|[A-Za-z]:)/.test(relPath) || relPath.includes('\\') || hasControlChar(relPath))
    return false;
  return relPath
    .split('/')
    .every(
      (s) =>
        !!s &&
        s !== '.' &&
        s !== '..' &&
        !/^\.(?:tmp-|studydesk-tmp-)/i.test(s) &&
        (options.allowHidden || !s.startsWith('.')) &&
        (options.allowAssets || s.toLowerCase() !== 'assets')
    );
}
export function isManagedNotesRelPath(relPath: string): boolean {
  return (
    validateVaultRelPath(relPath, { allowHidden: true, allowAssets: true }) &&
    (relPath === 'notes' || relPath.startsWith('notes/'))
  );
}
function splitSuffix(raw: string): string {
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '\\') {
      i++;
      continue;
    }
    if (raw[i] === '?' || raw[i] === '#') return raw.slice(0, i);
  }
  return raw;
}

/**
 * Encode one raw filesystem path segment for a Markdown link destination.
 * `encodeURIComponent` leaves parentheses unescaped, which breaks
 * `![alt](destination)` parsing, so they are escaped explicitly as well.
 */
export function encodeMarkdownLinkSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/[()]/g, (char) => (char === '(' ? '%28' : '%29'));
}

/** Encode a raw vault-relative path segment-by-segment (never double-encode). */
export function encodeMarkdownLinkPath(relPath: string): string {
  return relPath.split('/').map(encodeMarkdownLinkSegment).join('/');
}

/** Decode a Markdown link destination path segment-by-segment. */
export function decodeMarkdownLinkPath(rawPath: string): string | null {
  const parts: string[] = [];
  for (const raw of rawPath.split('/')) {
    try {
      parts.push(decodeURIComponent(raw));
    } catch {
      return null;
    }
  }
  return parts.join('/');
}

export function resolveMarkdownRelativeTarget(noteRelPath: string, rawDest: string): string | null {
  if (
    /^(?:[A-Za-z][A-Za-z0-9+.-]*:|\/\/|\/)/.test(rawDest) ||
    !validateVaultRelPath(noteRelPath, { allowHidden: true, allowAssets: true })
  )
    return null;
  const target = splitSuffix(rawDest);
  if (!target) return null;
  const stack = noteRelPath.split('/').slice(0, -1);
  for (const raw of target.split('/')) {
    let segment: string;
    try {
      segment = decodeURIComponent(raw.replace(/\\([\\!"#$%&'()*+,\-./:;<=>?@[\]^_`{|}~])/g, '$1'));
    } catch {
      return null;
    }
    if (!segment || segment.includes('\\') || segment.includes('/') || hasControlChar(segment))
      return null;
    if (segment === '.') continue;
    if (segment === '..') {
      if (!stack.length) return null;
      stack.pop();
      continue;
    }
    if (segment.startsWith('.') || /^[A-Za-z]:/.test(segment)) return null;
    stack.push(segment);
  }
  const result = stack.join('/');
  return validateVaultRelPath(result, { allowAssets: true }) ? result : null;
}
export function encodeVaultAssetUrl(relPath: string, assetVersion?: number): string {
  if (!validateVaultRelPath(relPath, { allowAssets: true })) throw new Error('Invalid vault path');
  return `studydesk-asset://vault-file/${relPath.split('/').map(encodeURIComponent).join('/')}${assetVersion === undefined ? '' : `?v=${encodeURIComponent(String(assetVersion))}`}`;
}
export function decodeVaultAssetPathname(pathname: string): string | null {
  const input = pathname.startsWith('/') ? pathname.slice(1) : pathname;
  if (!input || input.startsWith('/')) return null;
  try {
    const parts = input.split('/').map(decodeURIComponent);
    const result = parts.join('/');
    return parts.some((s) => /[\\/]/.test(s)) ||
      !validateVaultRelPath(result, { allowAssets: true }) ||
      path.posix.isAbsolute(result)
      ? null
      : result;
  } catch {
    return null;
  }
}
