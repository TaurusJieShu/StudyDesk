export const SAFE_5XX_ERROR_CODES = new Set([
  'internal_error',
  'service_unavailable',
  'timeout',
  'update_failed',
  'artifact_corrupt'
]);

/**
 * Audit #07 P1-06: shared route/log sanitizer matching the receiver's rules.
 * Headers, token fields/query params, absolute paths and Bearer values are
 * redacted before a plugin can put them in a response or log record.
 */
export function redactRouteSensitiveText(value: unknown): string {
  let output = typeof value === 'string' ? value : String(value);
  output = output.replace(
    /\b(?:authorization|proxy-authorization|x-studydesk-token)\s*[:=]\s*(?:Bearer\s+)?[^\s,;}"']+/gi,
    '[redacted-header]'
  );
  output = output.replace(
    /("(?:token|access_token|api_key|apikey|secret|password|authorization)"\s*:\s*")[^"]*(")/gi,
    '$1[redacted]$2'
  );
  output = output.replace(
    /([?&](?:token|access_token|api_key|apikey|api-key|key|secret|password|passwd)=)[^&#\s]+/gi,
    '$1[redacted]'
  );
  output = output.replace(
    /(?:^|[^A-Za-z0-9_])([A-Za-z]:\\(?:[^\\\s"'<>|]+\\)*[^\\\s"'<>|]*)/g,
    (match, _path: string, offset: number) =>
      `${offset === 0 ? '' : match.slice(0, 1)}[redacted-path]`
  );
  output = output.replace(
    /(?:file:\/\/)?\/(?:Users|home|root|private|tmp|var|etc|opt|Applications|Volumes|Library|mnt|srv)\/[^\s"'`<>|]+/g,
    '[redacted-path]'
  );
  output = output.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]');
  output = output.replace(/\/\/[^/\s:@]+:[^/\s@]+@/g, '//[redacted]@');
  return output;
}

export function safeRouteErrorCode(error: unknown): string {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' && SAFE_5XX_ERROR_CODES.has(code) ? code : 'internal_error';
}

/** 5xx responses only ever expose stable text and a whitelisted error code. */
export function sanitizeRouteResponse(status: number, payload: unknown): unknown {
  if (status < 400 || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return payload;
  }
  const body = { ...(payload as Record<string, unknown>) };
  if (status >= 500) {
    const code =
      typeof body.code === 'string' && SAFE_5XX_ERROR_CODES.has(body.code)
        ? body.code
        : 'internal_error';
    return { ok: false, error: 'internal server error', code };
  }
  if (typeof body.error === 'string') body.error = redactRouteSensitiveText(body.error);
  return body;
}
