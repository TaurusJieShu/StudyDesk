export type AsrErrorKind =
  | 'unavailable'
  | 'invalid-config'
  | 'input-error'
  | 'timeout'
  | 'cancelled'
  | 'spawn-failed'
  | 'process-exit'
  | 'invalid-output'
  | 'no-speech'
  | 'http-error'
  | 'http-4xx'
  | 'http-5xx'
  | 'request-failed'
  | 'unexpected';

export interface AsrAttemptDiagnostic {
  format: string;
  status?: number;
  elapsedMs: number;
  kind:
    | 'ok'
    | 'http-error'
    | 'redirect'
    | 'timeout'
    | 'cancelled'
    | 'invalid-output'
    | 'request-failed';
}

export interface AsrFailure {
  ok: false;
  error: string;
  engine?: string;
  detail?: string;
  timedOut?: boolean;
  errorKind?: AsrErrorKind;
  attempts?: AsrAttemptDiagnostic[];
  chunkDurationSeconds?: number;
  exitCode?: number;
  signal?: NodeJS.Signals;
  /** Redacted and bounded diagnostic text from a local child process. */
  stderr?: string;
}

export function sanitizeAsrDiagnostic(text: string, sensitive: readonly string[] = []): string {
  let safe = text;
  for (const value of sensitive) {
    if (value) safe = safe.split(value).join('[redacted]');
  }
  return safe
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:cookie|set-cookie|authorization)\s*[:=][^\r\n]*/gi, '[redacted]')
    .replace(
      /["']?\b(?:api[-_ ]?key|token|password)\b["']?\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '[redacted]'
    )
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[url]')
    .trim()
    .slice(-1500);
}
