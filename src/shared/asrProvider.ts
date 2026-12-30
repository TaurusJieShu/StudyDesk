import type { AsrProvider } from './settings';

export type AsrProviderPreference = AsrProvider | 'auto';

export function parseAsrProviderValue(value: unknown): AsrProvider | null {
  return value === 'local-whisper' || value === 'macos-speech' || value === 'openai-api'
    ? value
    : null;
}

export function parseAsrProviderPreference(value: unknown): AsrProviderPreference | null {
  const direct = parseAsrProviderValue(value);
  if (direct) return direct;
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (normalized === 'whisper') return 'local-whisper';
  if (normalized === 'speech') return 'macos-speech';
  if (normalized === 'auto') return 'auto';
  return null;
}

/**
 * Single source of truth for "which engine will a new run execute with".
 * Precedence:
 *   explicit input override > settings.asr.provider > env/config transcriber > fallback.
 * A task retry never calls this for dispatch: retries stay on their task lock
 * (see resolveTaskLockedAsrProvider), and preflight probes that exact provider.
 */
export function resolveDispatchAsrProvider(input: {
  explicit?: unknown;
  settingsProvider?: unknown;
  envPreference?: unknown;
  fallback?: AsrProvider;
}): AsrProvider {
  const explicit = parseAsrProviderValue(input.explicit);
  if (explicit) return explicit;
  const settings = parseAsrProviderValue(input.settingsProvider);
  if (settings) return settings;
  const env = parseAsrProviderPreference(input.envPreference);
  if (env && env !== 'auto') return env;
  return input.fallback ?? 'local-whisper';
}

/** Matches runOfflineAsrExclusive: task lock first, fail-safe local Whisper. */
export function resolveTaskLockedAsrProvider(task: {
  asrProvider?: unknown;
}): AsrProvider {
  return parseAsrProviderValue(task.asrProvider) ?? 'local-whisper';
}
