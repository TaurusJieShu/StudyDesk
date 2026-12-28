import fs from 'node:fs';
import path from 'node:path';

const MAX_NOTE_BYTES = 10 * 1024 * 1024;

export interface VaultNavigationProbe {
  relPath: string;
  absPath: string;
  size: number;
}

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function insideRoot(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/**
 * Read-only Vault navigation probe for Practice V2 evidence links.
 *
 * This never returns note bodies. It validates the user-supplied path one
 * segment at a time, rejects symlinks, special files, spelling mismatches and
 * oversized notes, and returns only the absolute path that the workspace reader
 * may open.
 */
export function probeVaultNoteForNavigation(
  rawRelPath: unknown,
  vaultRoot: string
): { ok: true; probe: VaultNavigationProbe } | { ok: false; reason: string } {
  if (typeof rawRelPath !== 'string') return { ok: false, reason: 'not-a-string' };
  const relPath = rawRelPath.trim();
  if (!relPath || relPath.length > 512) return { ok: false, reason: 'invalid-path-length' };
  if (hasControlChars(relPath) || relPath.includes('\\')) {
    return { ok: false, reason: 'unsafe-chars' };
  }
  if (relPath.startsWith('/') || relPath.startsWith('~')) {
    return { ok: false, reason: 'absolute-path' };
  }
  if (/^[A-Za-z]:/.test(relPath)) return { ok: false, reason: 'drive-path' };
  if (relPath.includes('?') || relPath.includes('#')) {
    return { ok: false, reason: 'query-or-fragment' };
  }
  if (!relPath.toLowerCase().endsWith('.md')) return { ok: false, reason: 'not-markdown' };
  const segments = relPath.split('/');
  if (segments.some((segment) => segment.length === 0)) {
    return { ok: false, reason: 'empty-segment' };
  }
  for (const segment of segments) {
    if (segment === '.' || segment === '..') return { ok: false, reason: 'dot-segment' };
    if (segment.startsWith('.')) return { ok: false, reason: 'hidden-segment' };
    if (segment.toLowerCase() === 'assets') return { ok: false, reason: 'reserved-assets-segment' };
  }
  let root: string;
  try {
    root = fs.realpathSync(vaultRoot);
  } catch {
    return { ok: false, reason: 'vault-missing' };
  }
  let current = root;
  try {
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index]!;
      const entries = fs.readdirSync(current);
      if (!entries.includes(segment)) {
        const wanted = segment.normalize('NFC').toLowerCase();
        if (entries.some((entry) => entry.normalize('NFC').toLowerCase() === wanted)) {
          return { ok: false, reason: 'case-mismatch' };
        }
        return { ok: false, reason: 'missing' };
      }
      current = path.join(current, segment);
      const stat = fs.lstatSync(current);
      const last = index === segments.length - 1;
      if (stat.isSymbolicLink()) return { ok: false, reason: 'symlink' };
      if (last ? !stat.isFile() : !stat.isDirectory()) {
        return { ok: false, reason: 'special-or-wrong-type' };
      }
      const real = fs.realpathSync(current);
      if (real !== current && !insideRoot(root, real)) return { ok: false, reason: 'outside-root' };
      if (real !== current) return { ok: false, reason: 'symlink' };
      if (last) {
        if (stat.size > MAX_NOTE_BYTES) return { ok: false, reason: 'too-large' };
        const fd = fs.openSync(current, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        try {
          const fdStat = fs.fstatSync(fd);
          if (!fdStat.isFile() || fdStat.size > MAX_NOTE_BYTES) {
            return { ok: false, reason: 'too-large' };
          }
          if (fdStat.dev !== stat.dev || fdStat.ino !== stat.ino) {
            return { ok: false, reason: 'changed-during-probe' };
          }
        } finally {
          fs.closeSync(fd);
        }
      }
    }
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  return {
    ok: true,
    probe: { relPath, absPath: current, size: fs.lstatSync(current).size }
  };
}
