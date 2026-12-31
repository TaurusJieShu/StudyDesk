import { sanitizeUrlCredentialsInText } from './url';

const UNIX_ROOTS = 'Users|home|private|var|tmp|opt|etc|Volumes|Applications|Library';

const WIN_PATH_STOP_CHARS = `"'` + '`' + `<>|;,；，。：:()（）\\r\\n`;
const WIN_PATH_TAIL_BODY = `(?:[^${WIN_PATH_STOP_CHARS}.]|\\.(?!\\s|$))+`;
const WIN_EXT_UNC_RE = new RegExp(`\\\\\\\\\\?\\\\UNC\\\\[^${WIN_PATH_STOP_CHARS}]+`, 'gi');
const WIN_EXT_DEVICE_RE = new RegExp(`\\\\\\\\\\?\\\\[^${WIN_PATH_STOP_CHARS}]+`, 'g');
const WIN_QUOTED_UNC_RE = /(["'`])\\\\[^"'`\r\n]+?\1/g;
const WIN_UNC_WITH_EXT_RE =
  /\\\\[^\\/\s"'`<>|，。；：:]+\\[^"'`\r\n<>]*?\.[A-Za-z0-9]{1,8}(?=$|[\s"'`<>|，。；：:])/g;
const WIN_UNC_GENERAL_RE = new RegExp(
  `\\\\\\\\[^\\\\/\\s${WIN_PATH_STOP_CHARS}]+\\\\${WIN_PATH_TAIL_BODY}`,
  'g'
);
const WIN_UNC_FALLBACK_RE = new RegExp(
  `\\\\\\\\[^\\\\/\\s${WIN_PATH_STOP_CHARS}]+\\\\(?:[^\\s${WIN_PATH_STOP_CHARS}\\\\]+\\\\)*[^\\s${WIN_PATH_STOP_CHARS}\\\\]*`,
  'g'
);
const WIN_QUOTED_DRIVE_RE = /(["'`])[A-Za-z]:\\[^"'`\r\n]*?\1/g;
const WIN_DRIVE_WITH_EXT_RE =
  /(?:^|(?<=[\s=:：'"`（(]))[A-Za-z]:\\[^"'`<>|;,；，。：:()（）\r\n]*?\.[A-Za-z0-9]{1,8}(?=$|[\s"'`<>|;,；，。：:()（）])/g;
const WIN_DRIVE_GENERAL_RE = new RegExp(
  `(?:^|(?<![A-Za-z0-9_]))[A-Za-z]:\\\\${WIN_PATH_TAIL_BODY}`,
  'g'
);

/**
 * Redacts extended-length/device UNC, quoted/unquoted UNC, and Windows drive
 * paths—including unquoted directory paths containing spaces and no extension,
 * consuming them up to explicit punctuation, newline, or end of line.
 */
export function redactWindowsPaths(raw: string, placeholder: string): string {
  return String(raw ?? '')
    .replace(WIN_EXT_UNC_RE, placeholder)
    .replace(WIN_EXT_DEVICE_RE, placeholder)
    .replace(WIN_QUOTED_UNC_RE, placeholder)
    .replace(WIN_UNC_WITH_EXT_RE, placeholder)
    .replace(WIN_UNC_GENERAL_RE, placeholder)
    .replace(WIN_UNC_FALLBACK_RE, placeholder)
    .replace(WIN_QUOTED_DRIVE_RE, placeholder)
    .replace(WIN_DRIVE_WITH_EXT_RE, placeholder)
    .replace(WIN_DRIVE_GENERAL_RE, placeholder);
}

const COMMON_KEY_RE =
  /\b(?:sk|rk|pk|ak)[-_][A-Za-z0-9][A-Za-z0-9_-]{6,}\b|\b(?:sk|rk|pk|ak)[A-Za-z0-9_-]{12,}\b/g;

/**
 * Shared, non-truncating redaction for diagnostics written to disk. Handles
 * authorization headers, URL credentials, common key shapes, and sensitive
 * key/value pairs. Never echoes a captured raw line.
 */
export function redactSecretsForDiagnostics(raw: string): string {
  let text = String(raw ?? '');
  text = text
    .replace(/\b(Authorization|Proxy-Authorization)\s*:\s*[^\r\n]+/gi, '$1: [redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
    .replace(COMMON_KEY_RE, '[redacted-key]');
  text = sanitizeUrlCredentialsInText(text);
  text = text
    .replace(
      /((?:api[_-]?key|access[_-]?key|access[_-]?token|id[_-]?token|idtoken|oauth[_-]?token|csrf[_-]?token|xsrf[_-]?token|jwt|refresh[_-]?token|authorization|auth|bearer|cookie|credential|password|passwd|secret|session|signature|sig|token|ticket)\s*[:=]\s*)(["']?)([^"'\s,;&#}]+)/gi,
      '$1$2[redacted]'
    )
    .replace(/\b(x-amz-(?:credential|security-token|signature))\s*=\s*[^&\s]+/gi, '$1=[redacted]');
  return text;
}

/**
 * Astra R3/R4 P2-2: shared redaction for user-facing error summaries, task
 * fields, coverage notes, and UI toasts. Strips:
 * - Bearer tokens, `sk-...` API keys, and query-string secrets
 * - Quoted Unix/Windows paths (including paths with spaces like `Application Support`)
 * - Key=value paths (`input=/Users/...`, `--file=/tmp/...`)
 * - Plain Unix/Windows/file:// absolute paths (including common spaced segments)
 */
export function sanitizeUserErrorSummary(raw: string, maxLen = 240): string {
  const withWindowsRedacted = redactWindowsPaths(
    String(raw ?? '')
      .replace(/\bBearer\s+\S+/gi, 'Bearer [已脱敏]')
      .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[密钥已脱敏]')
      .replace(/\/\/[^\s/@"'<>:]+:[^\s/@"'<>]+@/g, '//[已脱敏]@')
      .replace(
        /(?<![A-Za-z0-9_])[^\s/:@"'<>]+:[^\s/@"'<>]+@(?=[A-Za-z0-9.-]+\.[A-Za-z]{2,}|localhost|\[)/gi,
        '[已脱敏]@'
      )
      .replace(
        /([?&#](?:api[_-]?key|apikey|access[_-]?token|access[_-]?key|id[_-]?token|idtoken|oauth[_-]?token|csrf[_-]?token|xsrf[_-]?token|jwt|auth(?:[_-]?key|[_-]?token|orization)?|bearer|cookie|credentials?|key|passwd|password|secret|client_secret|refresh[_-]?token|session(?:_id)?|sig|sign|signature|ticket|token|x-amz-(?:signature|credential|security-token)|x-goog-(?:signature|credential|security-token))=)[^&#\s"'<>]+/gi,
        '$1[已脱敏]'
      ),
    '[本地路径]'
  );
  const cleaned = withWindowsRedacted
    // 1) Quoted file URLs & Unix paths (may contain spaces!)
    .replace(
      new RegExp(
        `(["'\`])(?:file:\\/\\/\\/|\\/(?:${UNIX_ROOTS})\\/)[^"'\`\\r\\n]+\\1`,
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
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, Math.max(1, maxLen - 1))}…` : cleaned;
}
