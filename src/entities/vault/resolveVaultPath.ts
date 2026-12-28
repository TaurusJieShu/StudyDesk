import path from 'node:path';

export interface VaultPathSources {
  explicit?: string | null;
  env?: Record<string, string | undefined>;
  config?: { vaultPath?: string } | null;
  homeDir: string;
}

export function parseVaultArg(argv: string[]): string | null {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg.startsWith('--vault=')) {
      const value = arg.slice('--vault='.length).trim();
      return value || null;
    }
    if (arg === '--vault') {
      const next = argv[i + 1];
      return next && !next.startsWith('--') ? next.trim() : null;
    }
  }
  return null;
}

export function parseCourseArg(argv: string[]): string | null {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg.startsWith('--course=')) {
      const value = arg.slice('--course='.length).trim();
      return value || null;
    }
    if (arg === '--course') {
      const next = argv[i + 1];
      return next && !next.startsWith('--') ? next.trim() : null;
    }
  }
  return null;
}

export function resolveVaultPath(sources: VaultPathSources): string {
  const rawCandidates = [sources.explicit, sources.env?.STUDYDESK_VAULT, sources.config?.vaultPath];
  for (const candidate of rawCandidates) {
    const trimmed = (candidate ?? '').trim();
    if (!trimmed) continue;
    const expanded = trimmed.startsWith('~/')
      ? path.join(sources.homeDir, trimmed.slice(2))
      : trimmed;
    return path.resolve(expanded);
  }
  return path.join(sources.homeDir, 'StudyDeskNotes');
}
