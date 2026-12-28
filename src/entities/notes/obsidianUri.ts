import fs from 'node:fs';
import path from 'node:path';

export type ObsidianUriResult = { ok: true; uri: string } | { ok: false; error: string };
export type OpenInObsidianResult = { ok: true } | { ok: false; error: string };

// C0 controls (incl. NUL, LF, CR, TAB), DEL, and C1 controls must never enter a URI.
export function isControlCharCode(code: number): boolean {
  return code < 32 || (code >= 0x7f && code <= 0x9f);
}

export function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (isControlCharCode(value.charCodeAt(i))) return true;
  }
  return false;
}

function isInsideRoot(realRoot: string, candidate: string): boolean {
  const relative = path.relative(realRoot, candidate);
  return (
    relative !== '' &&
    !path.isAbsolute(relative) &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`)
  );
}

/**
 * Windows Obsidian paths must be fully qualified: a drive-qualified
 * `C:\...` path or a legal `\\server\share\...` UNC path. Bare root-relative
 * `\foo` paths and device namespaces (`\\?\`, `\\.\`) are rejected.
 */
export function isFullyQualifiedWindowsPath(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (/^\\\\[?.]\\/.test(value)) return false;
  if (/^[A-Za-z]:[\\/]/.test(value)) return value.length > 3;
  if (/^[A-Za-z]:/.test(value)) return false;
  if (/^\\[^\\]/.test(value)) return false;
  if (!value.startsWith('\\\\')) return false;
  const parts = value.slice(2).split(/[\\/]/);
  return parts.length >= 2 && Boolean(parts[0]) && Boolean(parts[1]);
}

function buildUri(
  absPath: string,
  platform: NodeJS.Platform = process.platform
): ObsidianUriResult {
  if (
    typeof absPath !== 'string' ||
    absPath.length === 0 ||
    !(platform === 'win32' ? isFullyQualifiedWindowsPath(absPath) : path.isAbsolute(absPath)) ||
    hasControlCharacters(absPath) ||
    (platform === 'win32' && absPath.split(/[\\/]/).includes('..'))
  ) {
    return { ok: false, error: 'Path must be an absolute path without control characters' };
  }
  try {
    return { ok: true, uri: `obsidian://open?path=${encodeURIComponent(absPath)}` };
  } catch {
    return { ok: false, error: 'Path contains invalid characters that cannot be URI-encoded' };
  }
}

export function buildObsidianOpenFileUri(
  absFilePath: string,
  platform: NodeJS.Platform = process.platform
): ObsidianUriResult {
  return buildUri(absFilePath, platform);
}

export function buildObsidianOpenVaultUri(absVaultPath: string): ObsidianUriResult {
  return buildUri(absVaultPath);
}

/**
 * Resolve an existing regular file inside `vaultRoot` without following symlinks
 * in any path segment. Returns the canonical-root-anchored absolute file path.
 */
export function resolveVaultRegularFile(
  vaultRoot: string,
  relPath: string
): { root: string; file: string } {
  if (
    typeof vaultRoot !== 'string' ||
    vaultRoot.length === 0 ||
    !path.isAbsolute(vaultRoot) ||
    hasControlCharacters(vaultRoot)
  ) {
    throw new Error('Vault root must be an absolute path without control characters');
  }
  if (
    typeof relPath !== 'string' ||
    relPath.length === 0 ||
    relPath.includes('\\') ||
    hasControlCharacters(relPath) ||
    path.posix.isAbsolute(relPath) ||
    path.isAbsolute(relPath)
  ) {
    throw new Error('Note path must be a vault-relative POSIX path');
  }
  const parts = relPath.split('/');
  if (parts.some((part) => part.length === 0 || part === '.' || part === '..')) {
    throw new Error('Note path contains invalid segments');
  }

  const root = fs.realpathSync(vaultRoot);
  const rootStat = fs.lstatSync(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('Vault root is not a directory');
  }

  let current = root;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    current = path.join(current, part);
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) {
      throw new Error(`Symbolic links are not allowed in vault paths: ${part}`);
    }
    if (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile()) {
      throw new Error(
        i < parts.length - 1
          ? `Expected a directory segment: ${part}`
          : `Expected a regular file: ${part}`
      );
    }
    const real = fs.realpathSync(current);
    if (!isInsideRoot(root, real)) {
      throw new Error('Resolved path escapes the vault root');
    }
  }
  return { root, file: current };
}

export async function openNoteInObsidian(params: {
  vaultRoot: string;
  noteRelPath: string;
  openExternal: (uri: string) => Promise<unknown> | unknown;
}): Promise<OpenInObsidianResult> {
  try {
    if (!params || typeof params.openExternal !== 'function') {
      return { ok: false, error: 'openExternal must be provided as a function' };
    }
    const { file } = resolveVaultRegularFile(params.vaultRoot, params.noteRelPath);
    const built = buildObsidianOpenFileUri(file);
    if (!built.ok) return built;
    await params.openExternal(built.uri);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
