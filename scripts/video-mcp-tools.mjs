const DEFAULT_API_URL = 'http://127.0.0.1:47821';
const TASK_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const CAPABILITY_NAMES = Object.freeze([
  'start_video_distill',
  'get_task',
  'retry_task',
  'cancel_task',
  'read_note',
  'get_task_coverage',
  'write_note',
  'mark_task_distilled',
  'vpm_pack'
]);
const VIDEO_API_VERSION = 1;
const REQUEST_TIMEOUT_MS = 30_000;

export const VIDEO_DISTILL_TOOL_NAMES = Object.freeze([
  'get_app_status',
  'start_video_distill',
  'get_task',
  'retry_task',
  'cancel_task',
  'read_note'
]);

export const VIDEO_DISTILL_TOOL_ANNOTATIONS = Object.freeze({
  get_app_status: Object.freeze({
    readOnlyHint: true,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: false
  }),
  start_video_distill: Object.freeze({
    readOnlyHint: false,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: true
  }),
  get_task: Object.freeze({
    readOnlyHint: true,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: false
  }),
  retry_task: Object.freeze({
    readOnlyHint: false,
    idempotentHint: false,
    destructiveHint: false,
    openWorldHint: true
  }),
  cancel_task: Object.freeze({
    readOnlyHint: false,
    idempotentHint: true,
    destructiveHint: true,
    openWorldHint: false
  }),
  read_note: Object.freeze({
    readOnlyHint: true,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: false
  })
});

export const VIDEO_DISTILL_GUIDE_SECTION = `### 单视频链接全自动蒸馏工作流（Issue #23）
1. 先调用 \`get_app_status\` 读取 App/插件/依赖能力；\`compatible=false\` 或缺少所需 capability 时先升级并重启桌面端，不要猜路由。
2. 用公开单视频链接调用 \`start_video_distill({url})\`，或对案头可见网页视频调用 \`start_video_distill({desk_item_id})\`。按 \`outcome\` 分流：\`started\` 新任务、\`existing\` 复用活动/就绪任务、\`already_distilled\` 已有成品可 \`read_note\`、\`needs_mark\` 只补标记；网络响应丢失可用同一输入重发，工具幂等。
3. 2 秒后开始用 \`get_task({task_id})\` 轮询，长任务退到 5–10 秒；运行中即使旧状态 ready 也先等待。达到 ready_for_agent 且有 \`pending_audio_chunks/failed_audio_chunks\` 时，只调用一次 \`retry_task({task_id,mode:"asr"})\` 批量补转并保持原引擎；失败持续时停下报告缺口，禁止无限收费重试。
4. 核对同一 task_id 与 pack_id：\`get_manifest\`、\`get_task_coverage\`，全量分页 \`get_transcript\`（offset=0, limit=200 直到 next_offset=null），并实际查看 \`list_scenes\` 后的 \`get_frames/get_frame_at\` 原图；公式或图表用 \`get_frame_region\`，按需 \`record_evidence\`，OCR 只辅助。
5. 用 \`write_note({taskId,packId,subject,course,lesson,body})\` 写回一篇成品，再用 \`read_note({rel_path})\` 分页复核实际落盘正文与 frontmatter；最后用同一组 ID 调用 \`mark_task_distilled\`。关闭场合才用 \`cancel_task({task_id})\`，它保留已落盘素材。
6. \`read_note\` 只读 Vault 托管成品路径 \`notes/.../*.md\`；\`rel_path\` 取 \`list_notes.notes[].relPath\` 或 \`write_note.path\`，防穿越且不接受任意 Vault 根 Markdown。\`retry_task\` 会重新下载或发送音频，\`cancel_task\` 会中断当前工作，调用前确认用户意图。
7. 明确不提供 VPM \`prepare_video\`、\`prepare_videos\`、批量任务或任意删除工具。\`start_video_distill\` 只对公开单视频链接或案头可见网页视频启动一条任务，不读 cookie、不自动截图、不建整片队列。`;

const stringParam = (description, extra = {}) => ({ type: 'string', description, ...extra });
const taskIdParam = stringParam(
  '1–128 位字母、数字、下划线或短横线；客户端与后端均校验，防止路径注入',
  { minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_-]{1,128}$' }
);

const DEFINITIONS = [
  {
    name: 'get_app_status',
    title: 'Read StudyDesk app capability status',
    description:
      '只读诊断正在运行的本机 StudyDesk（GET /api/app/status）：返回 App 版本、平台、已挂载能力、插件状态、yt-dlp/ffmpeg/ffprobe/ASR 依赖与跨平台修复提示。MCP 会追加 mcp_version、version_match、compatible、missing_capabilities。零联网、不上传测试音频、不自动安装。旧版 App 无该路由时返回 FEATURE_ROUTE_UNAVAILABLE 并提示升级/重启桌面端；依赖缺失仍成功返回诊断，can_start=false。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: 'start_video_distill',
    title: 'Start a single-video distillation task',
    description:
      '启动或复用同源单视频蒸馏（POST /api/tasks/start-video）。url 与 desk_item_id 必须恰好提供一个：url 为公开 http/https 单视频链接；desk_item_id 为案头可见网页视频 ID，不接受 todo 或本地视频。返回 outcome=started|existing|already_distilled|needs_mark 以及 desk_item_id、task、note_rel_path、note_missing、warnings。启动/复用后自动绑定案头；preflight 缺依赖会返回 DEPENDENCY_MISSING 与 missing。相同输入重发只取回同源任务，不会重复下载或建垃圾任务。',
    inputSchema: {
      type: 'object',
      properties: {
        url: stringParam(
          '公开 http/https 单视频链接（最长 8192 字符；不接受本地路径、凭据、播放列表或信息流）'
        ),
        desk_item_id: stringParam('案头可见网页视频 ID')
      },
      additionalProperties: false
    }
  },
  {
    name: 'get_task',
    title: 'Read one distillation task',
    description:
      '按精确 task_id 直查单行任务状态（GET /api/tasks/{id}/status），返回白名单投影 task（task_id/pack_id/kind/status/stage/progress/progress_label/frame_count/segment_count/duration_seconds/pending_audio_chunks/failed_audio_chunks/frame_limit_reached/asr_mode/asr_provider/updated_at/retry_mode/can_cancel/error）。失败任务也作为成功查询返回；不存在返回 TASK_NOT_FOUND。不扫全库或 Vault。',
    inputSchema: {
      type: 'object',
      properties: { task_id: taskIdParam },
      required: ['task_id'],
      additionalProperties: false
    }
  },
  {
    name: 'retry_task',
    title: 'Retry one distillation task',
    description:
      '按精确 task_id 重试指定任务（POST /api/tasks/{id}/retry，body 仅 {mode}）。mode=download 只重试可确认为 URL 下载的空失败/取消任务，沿用原 task_id/pack_id；mode=asr 只对已有待转写/失败音频段的任务后台拉起离线转写，立即受理以免超过 MCP 30 秒预算。返回 202 outcome=accepted；同轮仍在跑返回 200 outcome=running。会再次消耗下载或 ASR 资源，幂等标记为 false；不可能改用其他任务。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: taskIdParam,
        mode: {
          type: 'string',
          enum: ['download', 'asr'],
          description: 'download=重试原 URL 下载；asr=只补原任务待转写/失败音频段'
        }
      },
      required: ['task_id', 'mode'],
      additionalProperties: false
    }
  },
  {
    name: 'cancel_task',
    title: 'Cancel one running distillation task',
    description:
      '按精确 task_id 取消运行中的下载或离线 ASR（POST /api/tasks/{id}/cancel，body 为 {}）。只做纯取消并保留已落盘素材；已取消任务重放返回 already_cancelled，不重复增加草稿代次。取消确认只表示应用接受停止请求，不保证已发往远端的音频被撤回。',
    inputSchema: {
      type: 'object',
      properties: { task_id: taskIdParam },
      required: ['task_id'],
      additionalProperties: false
    }
  },
  {
    name: 'read_note',
    title: 'Read a finished Vault note',
    description:
      '只读 Vault 托管成品笔记（POST /api/notes/read）。rel_path 必须来自 list_notes.notes[].relPath 或 write_note.path，限定 notes/<学科>/<课程>/…/*.md，拒绝绝对路径、盘符、UNC、反斜杠、穿越、隐藏项、资产与非 Markdown。offset 从 0 开始按 Unicode 码点分页，limit 默认 16384、范围 1–65536；返回 rel_path/markdown/bytes/sha256/offset/next_offset/truncated。完整正文（含 frontmatter）按用户授权返回，不写日志；服务端上限 2 MiB，超限用桌面打开。',
    inputSchema: {
      type: 'object',
      properties: {
        rel_path: stringParam('Vault 相对路径 notes/...md（最长 2048 字符）', { minLength: 1 }),
        offset: {
          type: 'integer',
          minimum: 0,
          description: '可选：Unicode 码点偏移，默认 0'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 65536,
          description: '可选：本页最多码点数，默认 16384'
        }
      },
      required: ['rel_path'],
      additionalProperties: false
    }
  }
];

export const VIDEO_DISTILL_TOOLS = Object.freeze(
  DEFINITIONS.map((tool) =>
    Object.freeze({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: VIDEO_DISTILL_TOOL_ANNOTATIONS[tool.name]
    })
  )
);

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function codedError(message, code, extra = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, extra);
  return error;
}

function invalidArgument(message) {
  return codedError(message, 'INVALID_ARGUMENT');
}

function hasControlChar(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 32 || code === 127 || (code >= 128 && code <= 159)) return true;
  }
  return false;
}

function isPrivateOrLocalHost(hostname) {
  const host = hostname
    .toLowerCase()
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .replace(/\.+$/, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::1'
  ) {
    return true;
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b] = host.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (host.includes(':')) {
    if (host.startsWith('fe80:') || /^f[cd]/.test(host)) return true;
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
    if (mapped) {
      const hi = parseInt(mapped[1], 16);
      const lo = parseInt(mapped[2], 16);
      const v4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
      return isPrivateOrLocalHost(v4);
    }
  }
  return false;
}

function isPublicSingleVideoUrl(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 8192 || hasControlChar(trimmed)) return false;
  if (!/^https?:\/\//i.test(trimmed) || /\s/.test(trimmed) || trimmed.includes('\\')) return false;
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  if (isPrivateOrLocalHost(url.hostname)) return false;
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  if (host === 'space.bilibili.com') return false;
  if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be') {
    if (pathname === '/playlist' && !url.searchParams.get('v')) return false;
    if (pathname === '/watch' && !url.searchParams.get('v')) return false;
    if (/^\/(?:channel\/[^/]+|@[^/]+|c\/[^/]+|user\/[^/]+|feed\/[^/]+|results)(?:\/|$)/i.test(pathname))
      return false;
    if (pathname === '/' && !url.searchParams.get('v')) return false;
  }
  if (host === 'bilibili.com' || host.endsWith('.bilibili.com')) {
    if (pathname === '/video') return false;
    if (/^\/(?:space|favlist|medialist|list|channel|account)(?:\/|$)/i.test(pathname)) return false;
    if (pathname === '/' && !url.searchParams.size) return false;
  }
  return true;
}

export function validateStartVideoMcpArgs(args) {
  if (!isRecord(args)) {
    throw invalidArgument('start_video_distill 参数必须是对象');
  }
  const unknown = Object.keys(args).filter((key) => key !== 'url' && key !== 'desk_item_id');
  if (unknown.length > 0) {
    throw invalidArgument('start_video_distill 包含未知参数');
  }
  const hasUrl = Object.hasOwn(args, 'url');
  const hasDeskItem = Object.hasOwn(args, 'desk_item_id');
  if (hasUrl === hasDeskItem) {
    throw invalidArgument('start_video_distill 必须且只能提供 url 或 desk_item_id 之一');
  }
  if (hasUrl) {
    if (!isPublicSingleVideoUrl(args.url)) {
      throw invalidArgument(
        'url 必须是公开 http(s) 单视频链接（不接受本机/私网地址、鉴权查询参数、播放列表或频道页）'
      );
    }
    return { url: args.url.trim() };
  }
  if (
    typeof args.desk_item_id !== 'string' ||
    !args.desk_item_id.trim() ||
    args.desk_item_id.length > 200 ||
    hasControlChar(args.desk_item_id)
  ) {
    throw invalidArgument('desk_item_id 必须是非空字符串（最长 200 字符）');
  }
  return { desk_item_id: args.desk_item_id.trim() };
}

export function isVideoDistillMcpTool(name) {
  return VIDEO_DISTILL_TOOL_NAMES.includes(name);
}

export function validateTaskId(value, label = 'task_id') {
  if (typeof value !== 'string' || !TASK_ID_PATTERN.test(value)) {
    throw invalidArgument(`${label} 必须是 1–128 位字母、数字、下划线或短横线`);
  }
  return value;
}

function boundedOffset(value) {
  if (value === undefined) return 0;
  if (!Number.isInteger(value) || value < 0) throw invalidArgument('offset 必须是非负整数');
  return value;
}

function boundedLimit(value) {
  if (value === undefined) return 16384;
  if (!Number.isInteger(value) || value < 1 || value > 65536) {
    throw invalidArgument('limit 必须是 1–65536 的整数');
  }
  return value;
}

function normalizeCapabilities(value) {
  if (!Array.isArray(value)) return [];
  const names = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

export function decorateAppStatus(payload, mcpVersion) {
  if (!isRecord(payload)) return payload;
  const capabilities = normalizeCapabilities(payload.capabilities);
  const available = new Set(capabilities);
  const missingCapabilities = CAPABILITY_NAMES.filter((name) => !available.has(name));
  const protocol = payload.protocol === 'studydesk-receiver-v1';
  const videoApi = payload.video_api;
  const videoApiCompatible =
    typeof payload.video_api === 'undefined' || videoApi === VIDEO_API_VERSION;
  const appVersion = typeof payload.app_version === 'string' ? payload.app_version : null;
  const versionMatch = appVersion === mcpVersion;
  return {
    ...payload,
    capabilities,
    mcp_version: mcpVersion,
    version_match: versionMatch,
    compatible: protocol && videoApiCompatible && missingCapabilities.length === 0,
    missing_capabilities: missingCapabilities
  };
}

function errorCodeForStatus(response, data) {
  if (typeof data?.code === 'string' && data.code.trim()) return data.code.trim();
  if (response.status === 401) return 'UNAUTHORIZED';
  if (response.status === 403) return 'ORIGIN_NOT_ALLOWED';
  if (response.status === 404) {
    return 'FEATURE_ROUTE_UNAVAILABLE';
  }
  if (response.status === 413) return 'NOTE_TOO_LARGE';
  if (response.status === 422) return 'UNPROCESSABLE';
  if (response.status === 503) return 'FEATURE_UNAVAILABLE';
  if (response.status >= 500) return 'INTERNAL_ERROR';
  return 'REQUEST_FAILED';
}

function transportErrorFor(error, timeoutCode = 'REQUEST_TIMEOUT') {
  const name = error && typeof error === 'object' ? String(error.name ?? '') : '';
  const message = error instanceof Error ? error.message : String(error);
  if (name === 'TimeoutError' || name === 'AbortError' || /timed?\s*out|timeout/i.test(message)) {
    return codedError('请求 StudyDesk 超时；请确认桌面端仍在运行后重试', timeoutCode);
  }
  const cause =
    error && typeof error === 'object' && 'cause' in error && isRecord(error.cause)
      ? error.cause
      : null;
  const code = cause && typeof cause.code === 'string' ? cause.code : '';
  if (
    /ECONNREFUSED|ENOTFOUND|EADDRNOTAVAIL|ECONNRESET|EPIPE/i.test(code) ||
    /fetch failed|connection|refused/i.test(message)
  ) {
    return codedError(
      'StudyDesk 接收端不可达：请先打开 StudyDesk.app，确认本机配对后重试',
      'APP_UNREACHABLE'
    );
  }
  return codedError(`请求 StudyDesk 失败：${message}`, 'REQUEST_FAILED');
}

export function createVideoDistillMcpTools({
  apiUrl,
  token,
  fetchImpl = fetch,
  serverVersion,
  timeoutMs = REQUEST_TIMEOUT_MS
}) {
  const baseUrl = (apiUrl || DEFAULT_API_URL).replace(/\/+$/, '');
  const mcpVersion =
    typeof serverVersion === 'string' && serverVersion.trim() ? serverVersion.trim() : '0.0.0';
  const requestTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : REQUEST_TIMEOUT_MS;

  async function requestJson({ method, route, body }) {
    if (!token) {
      throw codedError(
        '缺少 STUDYDESK_TOKEN：请把 StudyDesk config.json 里的 receiverToken 配到 MCP 服务的 env 中',
        'UNAUTHORIZED'
      );
    }
    let response;
    try {
      response = await fetchImpl(`${baseUrl}${route}`, {
        method,
        headers: {
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          'x-studydesk-token': token
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(requestTimeoutMs)
      });
    } catch (error) {
      throw transportErrorFor(error);
    }
    let text;
    try {
      text = await response.text();
    } catch (error) {
      throw transportErrorFor(error);
    }
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { ok: false, error: text.slice(0, 500) };
    }
    if (!response.ok || data?.ok === false) {
      const payload = isRecord(data) ? data : { error: String(data ?? '') };
      const error = codedError(
        typeof payload.error === 'string' && payload.error.trim()
          ? payload.error.trim()
          : `StudyDesk 返回 HTTP ${response.status}`,
        errorCodeForStatus(response, payload),
        {
          status: response.status,
          payload,
          hint:
            typeof payload.hint === 'string'
              ? payload.hint
              : response.status === 401
                ? '配对令牌失效：请重启 StudyDesk 后重新连接 MCP'
                : response.status === 404 && !(typeof payload.code === 'string' && payload.code)
                  ? '后端可能是旧版 StudyDesk 或精简 demo：请更新桌面端并重启后重新连接'
                  : undefined
        }
      );
      if (response.status === 404 && error.code === 'FEATURE_ROUTE_UNAVAILABLE') {
        error.code =
          typeof payload.code === 'string' && payload.code.trim()
            ? payload.code.trim()
            : 'FEATURE_ROUTE_UNAVAILABLE';
        error.hint =
          typeof payload.hint === 'string'
            ? payload.hint
            : route === '/api/app/status'
              ? '旧版 App 或 --demo 精简服务器没有 /api/app/status：请升级桌面端、重启应用并重新连接 MCP；若使用 --demo，请切回真实 App'
              : '该能力对应的路由不存在：可能是旧版 App、旧脚本或 --demo 精简服务器；请升级桌面端/MCP 脚本并重启，再重新连接';
      }
      throw error;
    }
    return isRecord(data) ? data : {};
  }

  async function dispatch(name, rawArgs) {
    const args = isRecord(rawArgs) ? rawArgs : {};
    if (name === 'get_app_status') {
      const payload = await requestJson({ method: 'GET', route: '/api/app/status' });
      return decorateAppStatus(payload, mcpVersion);
    }
    if (name === 'start_video_distill') {
      const body = validateStartVideoMcpArgs(rawArgs);
      return requestJson({ method: 'POST', route: '/api/tasks/start-video', body });
    }
    if (name === 'get_task') {
      const taskId = validateTaskId(args.task_id);
      return requestJson({
        method: 'GET',
        route: `/api/tasks/${encodeURIComponent(taskId)}/status`
      });
    }
    if (name === 'retry_task') {
      if (!isRecord(rawArgs)) {
        throw invalidArgument('retry_task 参数必须是对象');
      }
      const unknown = Object.keys(rawArgs).filter((key) => key !== 'task_id' && key !== 'mode');
      if (unknown.length > 0) {
        throw invalidArgument('retry_task 包含未知参数');
      }
      const taskId = validateTaskId(args.task_id);
      if (args.mode !== 'download' && args.mode !== 'asr') {
        throw invalidArgument('mode 必须是 download 或 asr');
      }
      return requestJson({
        method: 'POST',
        route: `/api/tasks/${encodeURIComponent(taskId)}/retry`,
        body: { mode: args.mode }
      });
    }
    if (name === 'cancel_task') {
      const taskId = validateTaskId(args.task_id);
      return requestJson({
        method: 'POST',
        route: `/api/tasks/${encodeURIComponent(taskId)}/cancel`,
        body: {}
      });
    }
    if (name === 'read_note') {
      if (typeof args.rel_path !== 'string' || !args.rel_path.trim()) {
        throw invalidArgument('read_note 需要非空的 rel_path');
      }
      if (args.rel_path.length > 2048) throw invalidArgument('rel_path 最长 2048 字符');
      const body = { rel_path: args.rel_path };
      if (args.offset !== undefined) body.offset = boundedOffset(args.offset);
      if (args.limit !== undefined) body.limit = boundedLimit(args.limit);
      return requestJson({ method: 'POST', route: '/api/notes/read', body });
    }
    throw invalidArgument(`未知工具：${name}`);
  }

  function errorResult(error) {
    const payload =
      error && typeof error === 'object' && isRecord(error.payload) ? error.payload : {};
    const structured = {
      ok: false,
      code:
        error && typeof error === 'object' && typeof error.code === 'string'
          ? error.code
          : 'REQUEST_FAILED',
      error: error instanceof Error ? error.message : String(error),
      ...(error && typeof error === 'object' && typeof error.status === 'number'
        ? { status: error.status }
        : {}),
      ...(error && typeof error === 'object' && typeof error.hint === 'string'
        ? { hint: error.hint }
        : {}),
      ...(typeof payload.task_id === 'string' ? { task_id: payload.task_id } : {}),
      ...(Array.isArray(payload.missing) ? { missing: payload.missing } : {}),
      ...(Array.isArray(payload.candidate_task_ids)
        ? { candidate_task_ids: payload.candidate_task_ids }
        : {}),
      ...(typeof payload.hint === 'string' && !(error && typeof error.hint === 'string')
        ? { hint: payload.hint }
        : {})
    };
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify(structured, null, 2) }],
      structuredContent: structured
    };
  }

  async function callTool(name, rawArgs) {
    try {
      const data = await dispatch(name, rawArgs);
      return {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
        structuredContent: data
      };
    } catch (error) {
      return errorResult(error);
    }
  }

  return {
    tools: VIDEO_DISTILL_TOOLS,
    callTool,
    decorateAppStatus: (payload) => decorateAppStatus(payload, mcpVersion)
  };
}
