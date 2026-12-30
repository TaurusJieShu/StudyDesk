const TOKEN_HEADER = 'x-studydesk-token';
export const RECEIVER_SETUP_GUIDE = '启动 StudyDesk → 设置 → 外部连接';
export const RECEIVER_PROTOCOL = 'studydesk-receiver-v1';
export const RECEIVER_APP = 'studydesk';

export async function apiRequest(settings, path, options = {}) {
  const {
    method = 'GET',
    body,
    headers = {},
    timeoutMs = 15000,
    withToken = true,
    redirect = 'error'
  } = options;
  const controller = new globalThis.AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const requestHeaders = { ...headers };
  if (withToken !== false && settings && settings.token) {
    requestHeaders[TOKEN_HEADER] = settings.token;
  }
  try {
    const res = await fetch(`${settings.receiverUrl}${path}`, {
      method,
      headers: requestHeaders,
      body,
      signal: controller.signal,
      cache: 'no-store',
      credentials: 'omit',
      redirect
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
      error: null,
      timedOut: false
    };
  } catch (error) {
    const aborted = error && error.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      json: null,
      text: '',
      timedOut: aborted,
      error: aborted
        ? `请求超时（${timeoutMs}ms）`
        : `无法连接本机接收端（${(error && error.message) || String(error)}）`
    };
  } finally {
    clearTimeout(timer);
  }
}

export function describeApiError(result) {
  if (!result) return '未知错误';
  if (result.status === 401) {
    return `本地令牌不正确（HTTP 401）：请打开 StudyDesk → 设置 → 外部连接，复制当前令牌后保存并重试`;
  }
  if (result.status === 403) {
    return `来源被拒绝（HTTP 403）：请打开 StudyDesk → 设置 → 外部连接，重新配对接入后再试`;
  }
  if (result.status === 404) {
    const detail =
      result.json && typeof result.json.error === 'string' ? `：${result.json.error}` : '';
    return `接口不匹配（HTTP 404${detail}）：请打开 StudyDesk → 设置 → 外部连接，复制当前地址和令牌后保存并重试`;
  }
  if (result.timedOut === true || /AbortError|请求超时/.test(String(result.error || ''))) {
    return `连接未确认（超时）：请确认 StudyDesk 已启动，并在 StudyDesk → 设置 → 外部连接 核对当前地址后重试`;
  }
  if (result.status === 0) {
    return `无法连接本机接收端：请启动 StudyDesk → 设置 → 外部连接，复制当前地址和令牌后保存并重试`;
  }
  if (result.error) return `${result.error}：请确认 StudyDesk 已启动，并在 设置 → 外部连接 核对当前地址`;
  const detail =
    result.json && typeof result.json.error === 'string'
      ? result.json.error
      : result.json && typeof result.json.message === 'string'
        ? result.json.message
        : '';
  if (detail) return `${detail}（HTTP ${result.status}）：请在 StudyDesk → 设置 → 外部连接 核对地址后重试`;
  return `HTTP ${result.status}：请在 StudyDesk → 设置 → 外部连接 核对地址后重试`;
}

export async function checkHealth(settings, timeoutMs = 3000) {
  // P2-4: the public health probe never carries a token and never follows a
  // redirect. The receiver identity must match app + protocol exactly.
  const result = await apiRequest(settings, '/api/health', {
    timeoutMs,
    withToken: false,
    redirect: 'error'
  });
  if (!result.ok) {
    return {
      ok: false,
      timedOut: result.timedOut === true,
      error: describeApiError(result)
    };
  }
  const json = result.json || {};
  if (json.ok !== true) {
    return {
      ok: false,
      timedOut: false,
      error: '当前地址不是 StudyDesk 接收端（/api/health 返回异常）：请打开 StudyDesk → 设置 → 外部连接，复制当前地址后重试'
    };
  }
  const app = typeof json.app === 'string' ? json.app : '';
  const protocol = typeof json.protocol === 'string' ? json.protocol : '';
  if (app !== RECEIVER_APP || protocol !== RECEIVER_PROTOCOL) {
    return {
      ok: false,
      timedOut: false,
      protocolMismatch: true,
      error: `当前端口上的服务不是兼容的 StudyDesk 接收端（app=${app || '未知'}, protocol=${protocol || '未知'}）：请打开 StudyDesk → 设置 → 外部连接，复制当前地址后重试`
    };
  }
  return { ok: true, app, protocol };
}

export async function probeConnection(settings) {
  const health = await checkHealth(settings, 3000);
  if (!health.ok) {
    return {
      state: 'offline',
      detail: `${health.timedOut ? '未连接（探针超时）' : '未连接'}：${health.error}`
    };
  }
  if (!settings.token) {
    return {
      state: 'no-token',
      detail: `已连接 StudyDesk · 尚未填写本地令牌：请打开 StudyDesk → 设置 → 外部连接 复制令牌`
    };
  }
  const tasks = await apiRequest(settings, '/api/tasks', { timeoutMs: 3000 });
  if (tasks.status === 401) {
    return {
      state: 'unauthorized',
      detail: '已连接 · 本地令牌无效（401）：请打开 StudyDesk → 设置 → 外部连接，复制当前令牌后保存并重试'
    };
  }
  if (tasks.status === 403) {
    return {
      state: 'forbidden',
      detail: '已连接 · 来源被拒绝（403）：请打开 StudyDesk → 设置 → 外部连接，重新配对接入后再试'
    };
  }
  if (tasks.ok && tasks.json && tasks.json.ok === true) {
    return { state: 'ready', detail: `已连接 · 令牌有效 · ${health.protocol}` };
  }
  if (tasks.status === 404) {
    return {
      state: 'version_mismatch',
      detail: '已连接 · 接口不匹配（404）：请打开 StudyDesk → 设置 → 外部连接，确认地址指向当前 StudyDesk 后重试'
    };
  }
  if (tasks.timedOut === true || tasks.status === 0) {
    return {
      state: 'degraded',
      detail: `已连接 · 业务接口未确认（超时/不可达）：${tasks.error || '请求失败'}`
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
