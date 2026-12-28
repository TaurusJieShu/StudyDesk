const UNIX_ROOTS = 'Users|home|private|var|tmp|opt|etc|Volumes|Applications|Library';

/**
 * Astra R3/R4 P2-2: shared redaction for user-facing error summaries, task
 * fields, coverage notes, and UI toasts. Strips:
 * - Bearer tokens, `sk-...` API keys, and query-string secrets
 * - Quoted Unix/Windows paths (including paths with spaces like `Application Support`)
 * - Key=value paths (`input=/Users/...`, `--file=/tmp/...`)
 * - Plain Unix/Windows/file:// absolute paths (including common spaced segments)
 */
export function sanitizeUserErrorSummary(raw: string, maxLen = 240): string {
  const cleaned = String(raw ?? '')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [已脱敏]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[密钥已脱敏]')
    .replace(/([?&](?:api_?key|token|secret|auth|password)=)[^&\s"'<>]+/gi, '$1[已脱敏]')
    // 1) Quoted file URLs & Unix/Windows paths (may contain spaces!)
    .replace(
      new RegExp(
        `(["'\`])(?:file:\\/\\/\\/|\\/(?:${UNIX_ROOTS})\\/|[A-Za-z]:\\\\)[^"'\`\\r\\n]+\\1`,
        'gi'
      ),
      '[本地路径]'
    )
    // 2) file:/// URLs
    .replace(/file:\/\/\/[^\s"'`<>|;,；，。()（）]+/gi, '[本地路径]')
    // 3) Unquoted Unix absolute paths with spaces ending at a file extension (e.g. Application Support/.../foo.wav)
    .replace(
      new RegExp(
        `(?:^|(?<=[\\s=:："'` +
          '`' +
          `（(]))\\/(?:${UNIX_ROOTS})(?:\\/[^"'` +
          '`' +
          `<>|;,；，。()（）\\r\\n]*?\\.[A-Za-z0-9]{1,8})(?=[\\s"'` +
          '`' +
          `<>|;,；，。()（）]|$)`,
        'g'
      ),
      '[本地路径]'
    )
    // 4) Unquoted Unix absolute paths (including after `=` like `input=/Users/...`)
    .replace(
      new RegExp(
        `(?:^|(?<=[\\s=:："'` +
          '`' +
          `（(]))\\/(?:${UNIX_ROOTS})(?:\\/[^\\s"'` +
          '`' +
          `<>|;,；，。()（）]+)+`,
        'g'
      ),
      '[本地路径]'
    )
    // 5) Unquoted Windows absolute paths (with or without spaces before extension)
    .replace(
      /[A-Za-z]:\\(?:[^"'`<>|;,；，。()（）\r\n]*?\.[A-Za-z0-9]{1,8})(?=[\s"'`<>|;,；，。()（）]|$)/g,
      '[本地路径]'
    )
    .replace(/[A-Za-z]:\\(?:[^\s"'`<>|;,；，。()（）]+\\?)+/g, '[本地路径]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, Math.max(1, maxLen - 1))}…` : cleaned;
}
