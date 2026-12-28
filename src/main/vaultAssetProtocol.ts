import fs from 'node:fs';
import path from 'node:path';
import { readSafeRegularFile } from '../entities/notes/safeFileRead';
import { isPathInsideRootCaseExact } from '../shared/winPathCompat';

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

export type VaultAssetProtocolResult<T = unknown> =
  { status: 200; data: Buffer; headers: Record<string, string> } | { status: 403 } | T;

export function resolveVaultAssetProtocolRequest<T>(
  urlString: string,
  deps: {
    getVaultRoot(): string;
    getStoreRoot(): string;
    resolveLegacyStoreTarget(urlString: string, storeRoot: string): T;
  }
): VaultAssetProtocolResult<T> {
  try {
    if (typeof urlString !== 'string') return { status: 403 };
    const url = new URL(urlString);
    if (url.protocol !== 'studydesk-asset:' || url.username || url.password || url.port)
      return { status: 403 };
    const schemeMatch = /^studydesk-asset:\/\//i.exec(urlString);
    if (!schemeMatch) return { status: 403 };
    const afterScheme = urlString.slice(schemeMatch[0].length);
    const authEnd = afterScheme.search(/[/?#]/);
    const rawAuthority = authEnd === -1 ? afterScheme : afterScheme.slice(0, authEnd);
    const afterAuthority = authEnd === -1 ? '' : afterScheme.slice(authEnd);
    if (rawAuthority !== 'vault' && rawAuthority !== 'vault-file') return { status: 403 };
    if (url.hostname !== rawAuthority || url.host !== rawAuthority) return { status: 403 };
    if (rawAuthority === 'vault') {
      return deps.resolveLegacyStoreTarget(urlString, deps.getStoreRoot());
    }
    const rest = afterAuthority;
    const cut = rest.search(/[?#]/);
    const rawPath = cut === -1 ? rest : rest.slice(0, cut);
    // URL normalizes dot segments, so inspect the original path before parsing segments.
    if (!rawPath.startsWith('/') || rawPath.startsWith('//')) return { status: 403 };
    const segments: string[] = [];
    for (const rawSegment of rawPath.slice(1).split('/')) {
      const part = decodeURIComponent(rawSegment);
      if (
        !part ||
        part.startsWith('.') ||
        /[\\/]/.test(part) ||
        hasControlChars(part) ||
        /^[a-z]:/i.test(part)
      )
        return { status: 403 };
      segments.push(part);
    }
    const root = fs.realpathSync(deps.getVaultRoot());
    let current = root;
    for (let i = 0; i < segments.length; i++) {
      current = path.join(current, segments[i]!);
      const st = fs.lstatSync(current);
      if (st.isSymbolicLink() || (i < segments.length - 1 ? !st.isDirectory() : !st.isFile()))
        return { status: 403 };
      const real = fs.realpathSync(current);
      if (
        process.platform === 'win32'
          ? !isPathInsideRootCaseExact(root, real, 'win32')
          : !real.startsWith(root + path.sep)
      ) {
        return { status: 403 };
      }
    }
    // Astra #06 P1-05: carry the canonical root all the way through the shared
    // bounded reader and re-prove containment after open; never skip it.
    const read = readSafeRegularFile(current, {
      maxBytes: 8 * 1024 * 1024,
      root,
      canonicalRoot: root
    });
    if (!read.ok || fs.realpathSync(root) !== root) return { status: 403 };
    const data = read.data;
    const ext = path.extname(current).toLowerCase();
    const mime =
      ext === '.png' && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        ? 'image/png'
        : (ext === '.jpg' || ext === '.jpeg') &&
            data.length >= 3 &&
            data[0] === 255 &&
            data[1] === 216 &&
            data[2] === 255
          ? 'image/jpeg'
          : ext === '.gif' &&
              (data.subarray(0, 6).toString('ascii') === 'GIF87a' ||
                data.subarray(0, 6).toString('ascii') === 'GIF89a')
            ? 'image/gif'
            : ext === '.webp' &&
                data.length >= 12 &&
                data.subarray(0, 4).toString('ascii') === 'RIFF' &&
                data.subarray(8, 12).toString('ascii') === 'WEBP'
              ? 'image/webp'
              : null;
    return mime
      ? {
          status: 200,
          data,
          headers: {
            'Content-Type': mime,
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'no-store'
          }
        }
      : { status: 403 };
  } catch {
    return { status: 403 };
  }
}
