import fs from 'node:fs';
import path from 'node:path';
import type { NotesVault } from './notesVault';

export function resolveCourseDirRel(
  vault: NotesVault,
  subject: string,
  course: string
): string | null {
  try {
    return path.posix.dirname(vault.noteRelPath(subject, course, '_', 'other'));
  } catch {
    return null;
  }
}

const MAX_ASSET_SCAN_ENTRIES = 5000;
const MAX_ASSET_SCAN_DEPTH = 8;

function isInsideRealRoot(realRoot: string, candidate: string): boolean {
  const relative = path.relative(realRoot, candidate);
  return (
    relative === '' ||
    (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
  );
}

function resolveSafeAssetsDir(vaultRealRoot: string, segments: string[]): string | null {
  let cursor = vaultRealRoot;
  for (const segment of segments) {
    if (
      !segment ||
      segment === '.' ||
      segment === '..' ||
      segment.includes('/') ||
      segment.includes('\\')
    ) {
      return null;
    }
    cursor = path.join(cursor, segment);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(cursor);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    try {
      const realCursor = fs.realpathSync(cursor);
      if (!isInsideRealRoot(vaultRealRoot, realCursor)) return null;
    } catch {
      return null;
    }
  }
  return cursor;
}

function inspectAssetEntry(vaultRealRoot: string, absPath: string): fs.Stats | null {
  try {
    const stat = fs.lstatSync(absPath);
    if (stat.isSymbolicLink()) return null;
    const realPath = fs.realpathSync(absPath);
    if (!isInsideRealRoot(vaultRealRoot, realPath)) return null;
    return stat;
  } catch {
    return null;
  }
}

/** Discovers real Vault files under `notes/<subject>/<course>/assets/**` as note-relative paths. */
export function discoverCourseAssets(vault: NotesVault, subject: string, course: string): string[] {
  const courseDirRel = resolveCourseDirRel(vault, subject, course);
  return courseDirRel ? discoverNoteAssets(vault, courseDirRel) : [];
}

export function discoverNoteAssets(vault: NotesVault, courseDirRel: string): string[] {
  let vaultRealRoot: string;
  try {
    vaultRealRoot = fs.realpathSync(vault.root);
  } catch {
    return [];
  }
  const assetsDir = resolveSafeAssetsDir(vaultRealRoot, [...courseDirRel.split('/'), 'assets']);
  if (!assetsDir) return [];
  const discovered: string[] = [];
  let scannedEntries = 0;
  const walk = (dir: string, relPrefix: string, depth: number): void => {
    if (depth > MAX_ASSET_SCAN_DEPTH || scannedEntries >= MAX_ASSET_SCAN_ENTRIES) return;
    const dirCheck = inspectAssetEntry(vaultRealRoot, dir);
    if (!dirCheck || !dirCheck.isDirectory()) return;
    let handle: fs.Dir | null = null;
    try {
      handle = fs.opendirSync(dir);
      while (scannedEntries < MAX_ASSET_SCAN_ENTRIES) {
        const entry = handle.readSync();
        if (!entry) break;
        scannedEntries += 1;
        if (entry.name.startsWith('.')) continue;
        const abs = path.join(dir, entry.name);
        const checked = inspectAssetEntry(vaultRealRoot, abs);
        if (!checked) continue;
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (checked.isDirectory()) {
          if (depth < MAX_ASSET_SCAN_DEPTH) walk(abs, rel, depth + 1);
          continue;
        }
        if (checked.isFile()) discovered.push(`assets/${rel}`);
      }
    } catch {
      return;
    } finally {
      try {
        handle?.closeSync();
      } catch {
        // best effort close
      }
    }
  };
  walk(assetsDir, '', 0);
  return discovered.sort();
}
