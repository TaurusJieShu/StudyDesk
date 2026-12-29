import path from 'node:path';
import fs from 'node:fs';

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

export function resolveEffectiveVaultDir({
  envVault,
  configuredVaultDir,
  homeDir
}: {
  envVault?: string | null;
  configuredVaultDir?: string | null;
  homeDir: string;
}): string {
  for (const candidate of [envVault, configuredVaultDir]) {
    const value = candidate?.trim();
    if (value)
      return path.resolve(
        value === '~'
          ? homeDir
          : value.startsWith('~/')
            ? path.join(homeDir, value.slice(2))
            : value
      );
  }
  const legacy = path.join(homeDir, 'StudyDeskVault');
  try {
    if (fs.statSync(legacy).isDirectory()) return legacy;
  } catch {
    /* No legacy directory. */
  }
  return path.join(homeDir, 'StudyDeskNotes');
}

export function resolveVaultPath(sources: VaultPathSources): string {
  return resolveEffectiveVaultDir({
    envVault: sources.explicit || sources.env?.STUDYDESK_VAULT,
    configuredVaultDir: sources.config?.vaultPath,
    homeDir: sources.homeDir
  });
}
