const TOKEN_HEADER = 'x-studydesk-token';

export async function apiRequest(settings, path, options = {}) {
  const { method = 'GET', body, headers = {}, timeoutMs = 15000 } = options;
  const controller = new globalThis.AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const requestHeaders = { ...headers };
  if (settings && settings.token) requestHeaders[TOKEN_HEADER] = settings.token;
  try {
    const res = await fetch(`${settings.receiverUrl}${path}`, {
      method,
      headers: requestHeaders,
      body,
      signal: controller.signal,
      cache: 'no-store',
      credentials: 'omit'
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return {
      ok: res.ok,
      status: res.status,
      json,
      text: res.ok ? '' : text.slice(0, 500),
      error: null
    };
  } catch (error) {
    const aborted = error && error.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      json: null,
      text: '',
      error: aborted
        ? `请求超时（${timeoutMs}ms）`
        : `无法连接本机接收端：${(error && error.message) || String(error)}`
    };
  } finally {
    clearTimeout(timer);
  }
}

export function describeApiError(result) {
  if (!result) return '未知错误';
  if (result.error) return result.error;
  const detail =
    result.json && typeof result.json.error === 'string'
      ? result.json.error
      : result.json && typeof result.json.message === 'string'
        ? result.json.message
        : '';
  if (result.status === 401 || result.status === 403) {
    return `鉴权失败（HTTP ${result.status}）：请检查本地令牌是否与 StudyDesk config.json 的 receiverToken 一致`;
  }
  if (result.status === 404) {
    return `接收端不支持该接口（HTTP 404）${detail ? `：${detail}` : ''}`;
  }
  if (detail) return `${detail}（HTTP ${result.status}）`;
  return `HTTP ${result.status}`;
}

export async function checkHealth(settings, timeoutMs = 3000) {
  const result = await apiRequest(settings, '/api/health', { timeoutMs });
  if (!result.ok) return { ok: false, error: describeApiError(result) };
  const json = result.json || {};
  if (json.ok !== true) return { ok: false, error: '接收端 /api/health 返回异常' };
  return { ok: true, app: json.app || '', protocol: json.protocol || '' };
}

export async function probeConnection(settings) {
  const health = await checkHealth(settings, 3000);
  if (!health.ok) return { state: 'offline', detail: `未连接：${health.error}` };
  if (!settings.token) return { state: 'no-token', detail: '已连接 · 尚未填写本地令牌' };
  const tasks = await apiRequest(settings, '/api/tasks', { timeoutMs: 3000 });
  if (tasks.status === 401 || tasks.status === 403) {
    return { state: 'unauthorized', detail: '已连接 · 本地令牌无效（401）' };
  }
  if (tasks.ok && tasks.json && tasks.json.ok === true) {
    return { state: 'ready', detail: `已连接 · 令牌有效 · ${health.protocol || 'studydesk'}` };
  }
  if (tasks.status === 404) {
    return {
      state: 'version_mismatch',
      detail: '已连接 · 鉴权通过，但 /api/tasks 返回 404：接收端版本过旧或任务接口协议不匹配'
    };
  }
  if (tasks.status === 0) {
    return {
      state: 'degraded',
      detail: `已连接 · 鉴权通过，但任务接口超时或不可达：${tasks.error || '请求失败'}`
    };
  }
  if (tasks.ok) {
    return {
      state: 'degraded',
      detail: '已连接 · 鉴权通过，但 /api/tasks 响应不是有效 JSON（业务接口未就绪）'
    };
  }
  return {
    state: 'degraded',
    detail: `已连接 · 鉴权通过，但任务接口异常（HTTP ${tasks.status}）：${tasks.error || tasks.text || '业务接口未就绪'}`
  };
}
