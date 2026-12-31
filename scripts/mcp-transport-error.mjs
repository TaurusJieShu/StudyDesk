export const APP_UNREACHABLE_HINT =
  'StudyDesk 主程序未运行或本地服务端口不可用，请启动 StudyDesk 后重试。';
export const REQUEST_TIMEOUT_HINT =
  'StudyDesk 本地服务响应超时，请稍后重试或检查主程序状态。';

const TIMEOUT_CODE_RE = /^(?:UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|ETIMEDOUT)$/i;
const UNREACHABLE_CODE_RE =
  /^(?:ECONNREFUSED|ENOTFOUND|ECONNRESET|EADDRNOTAVAIL|EPIPE|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET)$/i;
const UNREACHABLE_MESSAGE_RE =
  /fetch failed|ECONNREFUSED|ENOTFOUND|ECONNRESET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|connection refused|socket hang up|\bterminated\b|other side closed/i;
const TIMEOUT_MESSAGE_RE =
  /timed?\s*out|timeout|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT/i;

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function buildPayload(kind, hint, context) {
  const isTimeout = kind === 'timeout';
  return {
    ok: false,
    error: isTimeout ? 'request_timeout' : 'app_unreachable',
    code: isTimeout ? 'REQUEST_TIMEOUT' : 'APP_UNREACHABLE',
    hint:
      typeof hint === 'string' && hint.trim()
        ? hint.trim()
        : isTimeout
          ? REQUEST_TIMEOUT_HINT
          : APP_UNREACHABLE_HINT,
    ...(context && typeof context.operation === 'string' && context.operation.trim()
      ? { operation: context.operation.trim() }
      : {})
  };
}

/**
 * Classifies fetch / socket transport failures into structured, actionable
 * MCP error payloads. Returns null for non-transport errors (e.g. HTTP 4xx/5xx
 * or local argument validation errors).
 */
export function classifyMcpTransportError(error, context = {}) {
  if (!error || typeof error !== 'object') {
    const text = String(error ?? '');
    if (UNREACHABLE_MESSAGE_RE.test(text) && !/timeout/i.test(text)) {
      return buildPayload('unreachable', undefined, context);
    }
    if (TIMEOUT_MESSAGE_RE.test(text)) {
      return buildPayload('timeout', undefined, context);
    }
    if (UNREACHABLE_MESSAGE_RE.test(text)) {
      return buildPayload('unreachable', undefined, context);
    }
    return null;
  }

  if (typeof error.status === 'number') return null;

  if (error.code === 'APP_UNREACHABLE' || error.code === 'app_unreachable') {
    return buildPayload('unreachable', error.hint, context);
  }
  if (error.code === 'REQUEST_TIMEOUT' || error.code === 'request_timeout') {
    return buildPayload('timeout', error.hint, context);
  }

  const name = typeof error.name === 'string' ? error.name : '';
  const message = error instanceof Error ? error.message : String(error.message ?? '');
  const directCode = typeof error.code === 'string' ? error.code : '';
  const cause = 'cause' in error && isRecord(error.cause) ? error.cause : null;
  const causeCode = cause && typeof cause.code === 'string' ? cause.code : '';
  const causeMessage = cause && typeof cause.message === 'string' ? cause.message : '';
  const causeName = cause && typeof cause.name === 'string' ? cause.name : '';

  if (
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    causeName === 'AbortError' ||
    causeName === 'TimeoutError' ||
    TIMEOUT_CODE_RE.test(directCode) ||
    TIMEOUT_CODE_RE.test(causeCode)
  ) {
    return buildPayload('timeout', undefined, context);
  }

  // Check connect-unreachable codes before timeout message patterns so
  // UND_ERR_CONNECT_TIMEOUT ("Connect Timeout Error") maps to APP_UNREACHABLE.
  if (UNREACHABLE_CODE_RE.test(directCode) || UNREACHABLE_CODE_RE.test(causeCode)) {
    return buildPayload('unreachable', undefined, context);
  }

  if (TIMEOUT_MESSAGE_RE.test(message) || TIMEOUT_MESSAGE_RE.test(causeMessage)) {
    return buildPayload('timeout', undefined, context);
  }

  if (UNREACHABLE_MESSAGE_RE.test(message) || UNREACHABLE_MESSAGE_RE.test(causeMessage)) {
    return buildPayload('unreachable', undefined, context);
  }

  return null;
}

export function toMcpTransportError(error, context = {}) {
  const classified = classifyMcpTransportError(error, context);
  if (!classified) return null;
  const wrapped = new Error(
    classified.error,
    error instanceof Error ? { cause: error } : undefined
  );
  wrapped.code = classified.code;
  wrapped.hint = classified.hint;
  wrapped.transportPayload = classified;
  return wrapped;
}
