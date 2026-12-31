#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readBuildInfo } from './build-info.mjs';
import { DESK_MCP_TOOL_NAMES } from './desk-mcp-tools.mjs';
import {
  STUDYDESK_CORE_TOOL_NAMES,
  STUDYDESK_GUIDE_URI,
  STUDYDESK_SERVER_VERSION,
  STUDYDESK_TOOL_NAMES,
  TOOL_ANNOTATIONS
} from './mcp-guide.mjs';
import { classifyMcpTransportError } from './mcp-transport-error.mjs';
import { readFrameFeedbackEnabled } from './notes-mcp-server.mjs';
import { FRAME_FEEDBACK_TOOL_NAMES } from './vpm-pack-tools.mjs';
import { VIDEO_DISTILL_TOOL_NAMES } from './video-mcp-tools.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const serverScript = path.join(repoRoot, 'scripts', 'notes-mcp-server.mjs');
const require = createRequire(import.meta.url);

const NPM_BUILD_ARGUMENTS = new Set(['run', 'build', 'build:main']);

/**
 * Pure command plan for the fixed main-process build. Windows Node 24 rejects
 * shell-less `.cmd` spawns with EINVAL, so reuse the current npm entry via
 * process.execPath when available; otherwise go through a fixed cmd.exe line.
 */
export function resolveMcpBuildInvocation(
  args,
  context = {
    platform: process.platform,
    npmExecPath: process.env.npm_execpath,
    exists: (candidate) => fs.existsSync(candidate)
  }
) {
  if (!Array.isArray(args) || !args.every((arg) => NPM_BUILD_ARGUMENTS.has(arg))) {
    throw new Error(`Refusing unexpected npm arguments: ${JSON.stringify(args)}`);
  }
  const npmExecPath = context.npmExecPath;
  if (npmExecPath && context.exists(npmExecPath)) {
    return { command: process.execPath, args: [npmExecPath, ...args] };
  }
  if (context.platform === 'win32') {
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', ['npm', ...args].join(' ')]
    };
  }
  return { command: 'npm', args };
}

export const EXPECTED_MCP_TOOLS = [
  'read_session_material',
  'write_note',
  'write_note_asset',
  'list_notes',
  'export_material_pack',
  'list_distill_tasks',
  'mark_task_distilled',
  'get_task_coverage',
  'get_flashcards_summary',
  'list_due_flashcards',
  'export_anki_tsv',
  'list_packs',
  'get_manifest',
  'list_scenes',
  'get_transcript',
  'get_frame_at',
  'get_frames',
  'get_frame_region',
  'ocr_frame',
  'record_evidence',
  'list_evidence',
  'report_issue',
  'list_issues',
  'update_issue',
  'export_review_bundle',
  'mark_frame_feedback',
  'get_frame_feedback',
  'search_knowledge_base',
  'get_app_status',
  'start_video_distill',
  'get_task',
  'retry_task',
  'cancel_task',
  'read_note',
  'control_video_distill',
  'control_study_player',
  'remove_task',
  'manage_vault',
  'practice_overview',
  'practice_upload_image',
  'practice_save_questions',
  'practice_find_questions',
  'practice_get_question_context',
  'practice_get_paper',
  'practice_get_grading_queue',
  'practice_record_results',
  'practice_correct_attempt',
  'practice_list_issues',
  'practice_manage_issue',
  'practice_get_blackboard',
  'practice_manage_blackboard',
  'practice_manage_organization',
  ...DESK_MCP_TOOL_NAMES
];

export class LaunchError extends Error {}

export const CORE_MCP_TOOLS = Object.freeze(
  EXPECTED_MCP_TOOLS.filter((name) => !FRAME_FEEDBACK_TOOL_NAMES.includes(name))
);

if (
  CORE_MCP_TOOLS.length !== STUDYDESK_CORE_TOOL_NAMES.length ||
  CORE_MCP_TOOLS.some((name) => !STUDYDESK_CORE_TOOL_NAMES.includes(name)) ||
  EXPECTED_MCP_TOOLS.length !== STUDYDESK_TOOL_NAMES.length ||
  EXPECTED_MCP_TOOLS.some((name) => !STUDYDESK_TOOL_NAMES.includes(name))
) {
  throw new Error('MCP launcher tool catalog drifted from scripts/mcp-guide.mjs');
}

export function defaultUserDataDir({
  platform = process.platform,
  home = os.homedir(),
  env = process.env
} = {}) {
  if (env.STUDYDESK_USER_DATA) return path.resolve(env.STUDYDESK_USER_DATA);
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'StudyDesk');
  if (platform === 'win32') {
    return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'StudyDesk');
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'StudyDesk');
}

export function isPackagedAppRoot(root = repoRoot) {
  const resolved = path.resolve(root);
  return (
    /\.app[/\\]contents[/\\]resources(?:[/\\]|$)/i.test(resolved) ||
    /(?:^|[/\\])resources[/\\]app(?:\.asar(?:\.unpacked)?)?(?:[/\\]|$)/i.test(resolved)
  );
}

export function resolveDemoDir(env = process.env, root = repoRoot) {
  if (env.STUDYDESK_DEMO_DIR) return path.resolve(env.STUDYDESK_DEMO_DIR);
  if (isPackagedAppRoot(root)) {
    // Never write inside the read-only .app bundle: use the user data dir.
    return path.join(defaultUserDataDir({ env }), 'demo', 'studydesk');
  }
  return path.join(root, '.demo', 'studydesk');
}

export const MCP_CLIENT_FORMATS = ['claude', 'codex', 'cursor', 'generic'];

const CLIENT_ALIASES = new Map([
  ['claude', 'claude'],
  ['claude-desktop', 'claude'],
  ['claude-desktop-app', 'claude'],
  ['claude-code', 'claude'],
  ['codex', 'codex'],
  ['cursor', 'cursor'],
  ['generic', 'generic'],
  ['json', 'generic'],
  ['mcp', 'generic'],
  ['default', 'generic']
]);

const TOOL_ANNOTATION_HINT_KEYS = [
  'readOnlyHint',
  'idempotentHint',
  'destructiveHint',
  'openWorldHint'
];

function toolAnnotationProblem(tool) {
  const annotations = tool?.annotations;
  if (!annotations || typeof annotations !== 'object' || Array.isArray(annotations)) {
    return '缺少 annotations';
  }
  const expected = TOOL_ANNOTATIONS[tool.name];
  if (!expected) return `TOOL_ANNOTATIONS 未登记 ${String(tool.name)}`;
  for (const key of TOOL_ANNOTATION_HINT_KEYS) {
    if (typeof annotations[key] !== 'boolean') return `${key} 不是 boolean`;
    if (annotations[key] !== expected[key]) {
      return `${key}=${String(annotations[key])} 与 guide 导出值 ${String(expected[key])} 不一致`;
    }
  }
  return '';
}

/**
 * Validates the live tools/list against the frozen core set plus exactly the
 * optional frame-feedback tools allowed by the current setting snapshot.
 */
export function validateMcpToolCatalog(tools, { frameFeedbackEnabled = false } = {}) {
  if (!Array.isArray(tools)) throw new Error('MCP tools/list 未返回数组');
  const names = tools.map((tool) => (typeof tool?.name === 'string' ? tool.name : ''));
  if (names.some((name) => !name)) throw new Error('MCP tools/list 包含缺少 name 的工具');
  if (new Set(names).size !== names.length) throw new Error('MCP tools/list 包含重名工具');
  const expected = frameFeedbackEnabled ? EXPECTED_MCP_TOOLS : CORE_MCP_TOOLS;
  const expectedSet = new Set(expected);
  const missing = expected.filter((name) => !names.includes(name));
  const extra = names.filter((name) => !expectedSet.has(name));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      `MCP 工具集与契约不一致（默认 ${CORE_MCP_TOOLS.length} 个核心工具；开启本机样本库后 ${EXPECTED_MCP_TOOLS.length} 个）：` +
        `缺少 ${missing.length} 个（${missing.join(', ') || '无'}）；多出 ${extra.length} 个（${extra.join(', ') || '无'}）`
    );
  }
  for (const name of FRAME_FEEDBACK_TOOL_NAMES) {
    const present = names.includes(name);
    if (present !== frameFeedbackEnabled) {
      throw new Error(
        `模块级可选工具 ${name} 与 frameFeedbackEnabled=${String(frameFeedbackEnabled)} 不一致`
      );
    }
  }
  const annotationProblems = tools
    .map((tool) => {
      const problem = toolAnnotationProblem(tool);
      return problem ? `${tool.name}: ${problem}` : '';
    })
    .filter(Boolean);
  if (annotationProblems.length > 0) {
    throw new Error(`MCP 工具缺少有效 ToolAnnotations：${annotationProblems.join('；')}`);
  }
  return { toolNames: names, expectedTools: [...expected], frameFeedbackEnabled };
}

export function normalizeMcpClient(raw) {
  const key = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (!key) return 'generic';
  const client = CLIENT_ALIASES.get(key);
  if (!client) {
    throw new LaunchError(
      `未知的客户端类型：${String(raw)}（可选：${MCP_CLIENT_FORMATS.join(' | ')}）`
    );
  }
  return client;
}

export function buildMcpServerEntry(mode = 'app', options = {}) {
  const nodePath =
    typeof options.nodePath === 'string' && options.nodePath
      ? options.nodePath
      : process.execPath || 'node';
  const args = [path.join(repoRoot, 'scripts', 'mcp.mjs')];
  if (mode === 'demo') args.push('--demo');
  const env = {};
  if (typeof options.userDataDir === 'string' && options.userDataDir) {
    env.STUDYDESK_USER_DATA = options.userDataDir;
  }
  if (typeof options.demoDir === 'string' && options.demoDir) {
    env.STUDYDESK_DEMO_DIR = options.demoDir;
  }
  if (
    options.electronRunAsNode === true ||
    options.env?.ELECTRON_RUN_AS_NODE === '1' ||
    options.env?.ELECTRON_RUN_AS_NODE === 1
  ) {
    env.ELECTRON_RUN_AS_NODE = '1';
  }
  return {
    command: nodePath,
    args,
    ...(Object.keys(env).length > 0 ? { env } : {})
  };
}

export function buildMcpConfigSnippet(mode = 'app', options = {}) {
  const entry = buildMcpServerEntry(mode, options);
  return `${JSON.stringify({ mcpServers: { studiedesk: entry } }, null, 2)}\n`;
}

function tomlString(value) {
  return JSON.stringify(String(value));
}

export function buildCodexConfigSnippet(mode = 'app', options = {}) {
  const entry = buildMcpServerEntry(mode, options);
  const lines = [
    '[mcp_servers.studydesk]',
    `command = ${tomlString(entry.command)}`,
    `args = [${entry.args.map(tomlString).join(', ')}]`
  ];
  if (entry.env) {
    const pairs = Object.entries(entry.env).map(([key, value]) => `${key} = ${tomlString(value)}`);
    lines.push(`env = { ${pairs.join(', ')} }`);
  }
  return `${lines.join('\n')}\n`;
}

export function buildClientConfigSnippet(client = 'generic', mode = 'app', options = {}) {
  const normalized = normalizeMcpClient(client);
  if (normalized === 'codex') return buildCodexConfigSnippet(mode, options);
  // Claude Desktop/Code and Cursor both consume the standard mcpServers JSON shape.
  return buildMcpConfigSnippet(mode, options);
}

export function readAppTarget({
  env = process.env,
  userDataDir,
  platform = process.platform,
  home = os.homedir()
} = {}) {
  const dir = userDataDir ? path.resolve(userDataDir) : defaultUserDataDir({ platform, home, env });
  const cfgPath = path.join(dir, 'config.json');
  let config = null;
  try {
    config = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch {
    config = null;
  }
  if (!config || typeof config !== 'object') {
    const error = new LaunchError(
      `找不到 StudyDesk 配置：${cfgPath}\n` +
        `请先在另一个终端运行：npm start\n` +
        `应用启动后会自动生成 receiverToken 与 receiverUrl 并写入该配置文件。\n` +
        `如果应用使用自定义数据目录，请设置 STUDYDESK_USER_DATA=<你的 userData 目录> 后重试。\n` +
        `打包版可复用应用内置运行时（ELECTRON_RUN_AS_NODE=1，当前启动器：${process.execPath || 'node'}，${process.version}）；源码运行时需要 Node.js 或设置 STUDYDESK_NODE_PATH。`
    );
    error.code = 'CONFIG_MISSING';
    throw error;
  }
  const configToken =
    typeof config.receiverToken === 'string' && config.receiverToken.trim()
      ? config.receiverToken.trim()
      : '';
  const token =
    typeof env.STUDYDESK_TOKEN === 'string' && env.STUDYDESK_TOKEN
      ? env.STUDYDESK_TOKEN
      : configToken;
  if (!token) {
    const error = new LaunchError(
      `StudyDesk 配置里没有 receiverToken：${cfgPath}\n` +
        `请先运行 npm start（首次启动会自动生成），或确认 STUDYDESK_USER_DATA 指向正确的数据目录。`
    );
    error.code = 'TOKEN_MISSING';
    throw error;
  }
  const configUrl =
    typeof config.receiverUrl === 'string' && config.receiverUrl.trim()
      ? config.receiverUrl.trim()
      : 'http://127.0.0.1:47821';
  const url = (env.STUDYDESK_API_URL || configUrl).replace(/\/+$/, '');
  return {
    userDataDir: dir,
    configPath: cfgPath,
    url,
    token,
    receiverUrlPersisted: Boolean(config.receiverUrl)
  };
}

async function probeHealth(url, fetchImpl = fetch) {
  try {
    const response = await fetchImpl(`${url}/api/health`, {
      signal: AbortSignal.timeout(2500)
    });
    if (!response.ok) {
      return { ok: false, reason: `HTTP ${response.status}` };
    }
    const data = await response.json();
    if (!data || data.ok !== true) return { ok: false, reason: 'health 返回 ok!=true' };
    return {
      ok: true,
      app: typeof data.app === 'string' ? data.app : 'studydesk',
      demo: data.demo === true
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const cause = error && typeof error === 'object' && 'cause' in error ? error.cause : null;
    const code = cause && typeof cause === 'object' && 'code' in cause ? String(cause.code) : '';
    return { ok: false, reason: code ? `${code} ${message}` : message };
  }
}

async function probeAuth(url, token, fetchImpl = fetch) {
  try {
    const response = await fetchImpl(`${url}/api/vpm/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-studydesk-token': token },
      body: JSON.stringify({ method: 'list_packs', params: {} }),
      signal: AbortSignal.timeout(2500)
    });
    if (response.status === 401 || response.status === 403) {
      return { ok: false, reason: `HTTP ${response.status}` };
    }
    if (!response.ok) return { ok: false, reason: `HTTP ${response.status}` };
    const data = await response.json();
    if (data?.ok !== true) return { ok: false, reason: data?.error || 'list_packs 失败' };
    return {
      ok: true,
      packCount: Array.isArray(data.result?.packs) ? data.result.packs.length : 0
    };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function readLocalArtifact(id, expectedSha256) {
  if (!/^art_[0-9a-f]{24}$/.test(id) || !/^[0-9a-f]{64}$/.test(expectedSha256)) {
    throw new LaunchError('--read-artifact 需要 frame artifact.id 和 artifact.sha256');
  }
  const target = readAppTarget();
  const base = new URL(target.url);
  if (
    base.protocol !== 'http:' ||
    !['127.0.0.1', '[::1]'].includes(base.hostname) ||
    base.username ||
    base.password
  ) {
    throw new LaunchError('--read-artifact 仅连接本机回环地址上的 StudyDesk 接收端');
  }
  let response;
  try {
    response = await fetch(new URL(`/api/artifacts/${id}`, base.origin), {
      headers: { 'x-studydesk-token': target.token },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000)
    });
  } catch (error) {
    const transport = classifyMcpTransportError(error);
    if (transport) {
      throw new LaunchError(`${transport.error}（${transport.code}）：${transport.hint}`);
    }
    throw new LaunchError(`取图失败：${error instanceof Error ? error.message : String(error)}`);
  }
  const mime = response.headers.get('content-type');
  if (!response.ok || !response.body || !['image/jpeg', 'image/png'].includes(mime)) {
    await response.body?.cancel();
    throw new LaunchError(`取图失败（HTTP ${response.status}）。请核对本机连接和 artifact ID。`);
  }

  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 64 * 1024 * 1024) throw new LaunchError('图片超过 64 MiB，请缩小请求尺寸或裁切');
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof LaunchError) throw error;
    const transport = classifyMcpTransportError(error);
    if (transport) {
      throw new LaunchError(`${transport.error}（${transport.code}）：${transport.hint}`);
    }
    throw new LaunchError(`读取图片失败：${error instanceof Error ? error.message : String(error)}`);
  }
  const buffer = Buffer.concat(chunks, size);
  if (!buffer.length || sha256Hex(buffer) !== expectedSha256) {
    throw new LaunchError('图片 SHA-256 与 artifact 元数据不一致，请重新取图');
  }
  return buffer;
}

class MiniMcpClient {
  constructor(env) {
    this.child = spawn(process.execPath, [serverScript], {
      env: childEnv(env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    this.pending = new Map();
    this.nextId = 1;
    this.stderr = '';
    this.exited = null;
    this.child.stderr.on('data', (chunk) => {
      this.stderr += chunk.toString('utf8');
    });
    this.child.on('exit', (code) => {
      this.exited = new Error(
        `MCP 子进程提前退出（code=${code}）${this.stderr ? `：${this.stderr.slice(-400)}` : ''}`
      );
      for (const pending of this.pending.values()) pending.reject(this.exited);
      this.pending.clear();
    });
    const lines = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    lines.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let message;
      try {
        message = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (typeof message.id === 'number') {
        const waiter = this.pending.get(message.id);
        if (waiter) {
          this.pending.delete(message.id);
          waiter.resolve(message);
        }
      }
    });
  }

  async rawRequest(method, params, timeoutMs = 20_000) {
    if (this.exited) throw this.exited;
    const id = this.nextId;
    this.nextId += 1;
    const request = { jsonrpc: '2.0', id, method, params };
    const response = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP 请求超时：${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        }
      });
      this.child.stdin.write(`${JSON.stringify(request)}\n`);
    });
    if (response.error) {
      throw new Error(`MCP 错误 ${response.error.code}: ${response.error.message}`);
    }
    return response.result;
  }

  async callTool(name, args = {}) {
    return this.rawRequest('tools/call', { name, arguments: args });
  }

  close() {
    try {
      this.child.stdin.end();
      this.child.kill();
    } catch {
      // ignore
    }
  }
}

export async function collectTranscriptPages({
  callPage,
  pack,
  limit = 5,
  maxPages = 2000,
  maxStaleRestarts = 2
}) {
  let cursor = null;
  let pageCount = 0;
  let total = 0;
  let status = '';
  let staleRestarts = 0;
  const refIndices = [];
  for (let guard = 0; guard < maxPages + maxStaleRestarts * 2 + 4; guard += 1) {
    const params = cursor ? { pack, cursor, limit } : { pack, offset: 0, limit };
    const page = await callPage(params);
    if (page?.stale_cursor === true) {
      if (staleRestarts >= maxStaleRestarts) {
        throw new Error(
          `get_transcript stale_cursor=true 重起已达上限（${maxStaleRestarts} 次），转录持续变动，请稍后重试`
        );
      }
      staleRestarts += 1;
      cursor = null;
      pageCount = 0;
      refIndices.length = 0;
      continue;
    }
    const currentOffset = cursor ? Number(cursor.slice(cursor.lastIndexOf(':') + 1)) : 0;
    const cursorOffset =
      cursor && Number.isInteger(currentOffset) && currentOffset >= 0 ? currentOffset : null;
    const offset =
      cursorOffset !== null ? cursorOffset : Number.isInteger(page?.offset) ? page.offset : 0;
    pageCount += 1;
    total = page.total;
    status = page.transcript_status;
    for (const ref of page.segment_refs || []) refIndices.push(ref.index);
    if (page.next_offset === null) break;
    if (
      typeof page.next_offset !== 'number' ||
      page.next_offset <= offset ||
      page.next_offset <= currentOffset
    ) {
      throw new Error(`get_transcript 分页没有前进：${String(page.next_offset)}`);
    }
    if (pageCount >= maxPages) {
      throw new Error(
        `get_transcript 分页达到页数上限（${maxPages} 页）仍未读到 next_offset=null（已读 ${refIndices.length}/${total} 段）`
      );
    }
    if (typeof page.cursor === 'string' && page.cursor.length > 0) {
      cursor = page.cursor;
    } else {
      throw new Error(
        `get_transcript 返回了 next_offset=${page.next_offset} 但缺少 cursor，无法安全续页`
      );
    }
  }
  if (refIndices.length === 0 && total > 0) {
    throw new Error(`get_transcript 未读到任何分段但 total=${total}`);
  }
  return {
    total,
    pages: pageCount,
    status,
    nextOffset: null,
    indices: refIndices,
    staleRestarts
  };
}

function toolResultData(result) {
  if (result?.isError) {
    const text = result.content?.find?.((item) => item.type === 'text')?.text;
    throw new Error(text || '工具返回 isError');
  }
  if (result?.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent;
  }
  const text = result?.content?.find?.((item) => item.type === 'text')?.text;
  if (!text) throw new Error('工具返回没有 content');
  return JSON.parse(text);
}

async function runMcpCheck({ apiUrl, token, demoNotice = '', demo = false }) {
  const client = new MiniMcpClient({
    STUDYDESK_API_URL: apiUrl,
    STUDYDESK_TOKEN: token,
    ...(demo ? { STUDYDESK_DEMO: '1' } : {})
  });
  try {
    const init = await client.rawRequest('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'studydesk-mcp-check', version: STUDYDESK_SERVER_VERSION }
    });
    if (!init?.serverInfo?.name) throw new Error('MCP initialize 返回缺少 serverInfo');
    if (!init?.capabilities?.tools || !init?.capabilities?.resources) {
      throw new Error('MCP initialize 未同时声明 tools 与 resources 能力');
    }
    const toolList = await client.rawRequest('tools/list', {});
    const toolEntries = Array.isArray(toolList.tools) ? toolList.tools : [];
    const feedbackEnabled = demo ? false : readFrameFeedbackEnabled();
    const { toolNames } = validateMcpToolCatalog(toolEntries, {
      frameFeedbackEnabled: feedbackEnabled
    });
    const resourcesList = await client.rawRequest('resources/list', {});
    const resources = Array.isArray(resourcesList?.resources) ? resourcesList.resources : [];
    const guideResource = resources.find((resource) => resource?.uri === STUDYDESK_GUIDE_URI);
    if (!guideResource) {
      throw new Error(
        `MCP resources/list 未返回 ${STUDYDESK_GUIDE_URI}（实际：${resources.map((resource) => resource?.uri).join(', ') || '无'}）`
      );
    }
    if (guideResource.mimeType !== 'text/markdown') {
      throw new Error(
        `${STUDYDESK_GUIDE_URI} 的 mimeType 应为 text/markdown，实际 ${String(guideResource.mimeType)}`
      );
    }
    const guideRead = await client.rawRequest('resources/read', { uri: STUDYDESK_GUIDE_URI });
    const guideContents = Array.isArray(guideRead?.contents) ? guideRead.contents : [];
    const guideContent = guideContents.find(
      (item) => item?.uri === STUDYDESK_GUIDE_URI && item?.mimeType === 'text/markdown'
    );
    const guideText = typeof guideContent?.text === 'string' ? guideContent.text : '';
    if (!guideText.includes('# StudyDesk MCP Agent Guide')) {
      throw new Error(`MCP resources/read 未返回 ${STUDYDESK_GUIDE_URI} 的 Markdown 指南正文`);
    }
    if (!guideText.includes(`Tools currently exposed: ${toolNames.length}`)) {
      throw new Error(`${STUDYDESK_GUIDE_URI} 暴露工具数 ${toolNames.length} 与 tools/list 不一致`);
    }
    for (const name of VIDEO_DISTILL_TOOL_NAMES) {
      if (!guideText.includes(name)) {
        throw new Error(`${STUDYDESK_GUIDE_URI} 缺少单视频工具说明：${name}`);
      }
    }
    const packsResult = toolResultData(await client.callTool('list_packs', {}));
    const packs = Array.isArray(packsResult.packs) ? packsResult.packs : [];
    const localBuildInfo = readBuildInfo(repoRoot);
    const lines = [];
    lines.push('StudyDesk MCP 自检');
    if (localBuildInfo) {
      lines.push(`构建版本：${localBuildInfo.displayVersion}（${localBuildInfo.buildId}）`);
    }
    lines.push(
      demo
        ? `模式：离线演示模式（独立 demo store；${demoNotice || '2 帧 / 6 秒音频 / 时长 10 秒，覆盖不完整'}）`
        : '模式：本机 StudyDesk 应用（配置自动读取，不显示 token）'
    );
    if (demo) {
      lines.push(`说明：离线演示模式仅验证工具注册（${toolNames.length} 工具），未连接桌面端`);
    }
    lines.push(`接收端：${apiUrl} ✓`);
    lines.push('本地令牌：已配置（不显示）');
    lines.push(
      `MCP 工具：${toolNames.length} 个（全部带 annotations）✓（${toolNames.join(', ')}）`
    );
    if (demo) {
      lines.push(
        `单视频工具：${VIDEO_DISTILL_TOOL_NAMES.join(', ')}（${VIDEO_DISTILL_TOOL_NAMES.length} 个单视频/控播/管理工具已注册；离线演示模式未连接桌面端，未验证后端闭环）`
      );
    } else {
      const appStatus = toolResultData(await client.callTool('get_app_status', {}));
      const capabilities = Array.isArray(appStatus.capabilities) ? appStatus.capabilities : [];
      const missing = Array.isArray(appStatus.missing_capabilities)
        ? appStatus.missing_capabilities
        : [];
      const compatible = appStatus.compatible === true;
      const buildMatchLabel =
        appStatus.build_match === true
          ? 'true'
          : appStatus.build_match === false
            ? 'false'
            : 'null';
      lines.push(
        `单视频后端：compatible=${String(compatible)} · video_api=${String(appStatus.video_api)} · build_match=${buildMatchLabel} · capabilities=${capabilities.length} 个 · missing=${missing.length > 0 ? missing.join(', ') : '无'}`
      );
      if (!compatible) {
        throw new Error(
          `单视频后端不兼容：missing_capabilities=${missing.join(', ') || '无'}。请升级并重启桌面端后重试。`
        );
      }
      lines.push(
        `单视频闭环工具：${VIDEO_DISTILL_TOOL_NAMES.join(', ')} ✓（${VIDEO_DISTILL_TOOL_NAMES.length} 个单视频/控播/管理工具契约齐备）`
      );
    }
    lines.push(
      `MCP 资源：${STUDYDESK_GUIDE_URI}（resources/list + resources/read，${guideText.length} 字符）✓`
    );
    lines.push(`Packs：${packs.length} 个`);
    const notesResult = toolResultData(await client.callTool('list_notes', {}));
    if (!notesResult || notesResult.ok !== true) {
      throw new Error('list_notes 失败：/api/notes/list 未返回 ok:true');
    }
    const noteCount = Array.isArray(notesResult.notes) ? notesResult.notes.length : 0;
    lines.push(`list_notes：${noteCount} 篇成品笔记（vault 写回链路可用）✓`);
    const tasksResult = toolResultData(await client.callTool('list_distill_tasks', {}));
    const taskList = Array.isArray(tasksResult.tasks) ? tasksResult.tasks : [];
    lines.push(
      `list_distill_tasks：${taskList.length} 条待蒸馏任务${
        taskList[0]?.packId ? `（首个 packId ${String(taskList[0].packId).slice(0, 12)}…）` : ''
      } ✓`
    );
    const kbResult = toolResultData(
      await client.callTool('search_knowledge_base', { query: '课程', limit: 3 })
    );
    const kbHits = Array.isArray(kbResult.hits) ? kbResult.hits : [];
    lines.push(`search_knowledge_base：${kbResult.mode ?? 'keyword'} · ${kbHits.length} 条命中 ✓`);
    let packSummary = null;
    if (packs.length === 0) {
      lines.push(
        '  （当前没有捕获 pack：按 S 记一张，或运行 npm run demo:pack 后使用 --demo 配置）'
      );
      lines.push('结论：MCP 可连接；尚无 pack 可自检。');
      return {
        ok: true,
        lines,
        summary: {
          toolCount: toolNames.length,
          toolNames,
          guideUri: STUDYDESK_GUIDE_URI,
          packs: []
        }
      };
    }
    const manifest = packs[0];
    const pack = manifest.pack;
    packSummary = {
      pack,
      state: manifest.state,
      scenes: manifest.counts?.scenes,
      segments: manifest.counts?.segments,
      duration_s: manifest.duration_s,
      demo: manifest.demo === true
    };
    lines.push(
      `  - ${pack} · ${manifest.capture?.course || manifest.video} · state=${manifest.state} · scenes=${manifest.counts?.scenes} · segments=${manifest.counts?.segments} · duration=${manifest.duration_s ?? 'unknown'}`
    );
    lines.push(
      `get_manifest：state=${manifest.state} · asr=${manifest.asr?.source}(${manifest.asr?.ok ? 'ok' : 'not-ok'}) · frames=${manifest.coverage?.frames?.count} · covered=${JSON.stringify(manifest.coverage?.transcript?.covered_ranges)} · missing=${JSON.stringify(manifest.coverage?.transcript?.missing_ranges)}`
    );
    if (manifest.demo === true || demo) {
      lines.push(
        `演示素材标记：${manifest.demo === true ? 'demo=true（覆盖不完整，不可当作完整课程）' : 'demo mode'}`
      );
    }
    const scenes = toolResultData(await client.callTool('list_scenes', { pack }));
    const sceneList = Array.isArray(scenes.scenes) ? scenes.scenes : [];
    const t = typeof sceneList[0]?.sampled_at === 'number' ? sceneList[0].sampled_at : 0;

    const paged = await collectTranscriptPages({
      pack,
      limit: 5,
      maxPages: 2000,
      maxStaleRestarts: 2,
      callPage: async (params) => toolResultData(await client.callTool('get_transcript', params))
    });
    const { pages: pageCount, total, status, indices: refIndices } = paged;
    lines.push(
      `get_transcript：${pageCount} 页（limit=5，cursor 续页${paged.staleRestarts > 0 ? `，过期重起 ${paged.staleRestarts} 次` : ''}）→ next_offset=null，共 ${total} 段（${status}；全局 index ${refIndices[0] ?? '-'}–${refIndices[refIndices.length - 1] ?? '-'}）✓`
    );

    const frameResult = await client.callTool('get_frame_at', {
      pack,
      t,
      resolution: 'mid'
    });
    const frameMeta = toolResultData(frameResult);
    const image = (frameResult.content || []).find((item) => item.type === 'image');
    if (!image?.data) throw new Error('get_frame_at 没有返回原生图片内容');
    const imageBuffer = Buffer.from(image.data, 'base64');
    const actualSha = sha256Hex(imageBuffer);
    const expectedSha = frameMeta.artifact?.sha256;
    if (!imageBuffer.length) throw new Error('get_frame_at 返回了空图片');
    if (expectedSha && actualSha !== expectedSha) throw new Error('图片 sha256 与 artifact 不一致');
    lines.push(
      `get_frame_at：t=${t} mid → ${image.mimeType} ${frameMeta.width}×${frameMeta.height}，${imageBuffer.length} B，sha256 ${actualSha.slice(0, 12)}… ✓ 原生图片（base64 内容在返回里）`
    );
    lines.push('结论：可连接 ✓');
    return {
      ok: true,
      lines,
      summary: {
        toolCount: toolNames.length,
        toolNames,
        guideUri: STUDYDESK_GUIDE_URI,
        packs,
        packSummary,
        transcript: { pages: pageCount, total, status, nextOffset: null, indices: refIndices },
        frame: {
          t,
          mimeType: image.mimeType,
          width: frameMeta.width,
          height: frameMeta.height,
          bytes: imageBuffer.length,
          sha256: actualSha
        }
      }
    };
  } finally {
    client.close();
  }
}

function ensureMainBuilt() {
  const demoServerPath = path.join(repoRoot, 'dist', 'main', 'vpmDemoServer.js');
  if (fs.existsSync(demoServerPath)) return;
  const invocation = resolveMcpBuildInvocation(['run', 'build:main']);
  const result = spawnSync(invocation.command, invocation.args, {
    cwd: repoRoot,
    stdio: ['ignore', 'ignore', 'inherit'],
    timeout: 45_000,
    windowsHide: true
  });
  if (result.status !== 0 || !fs.existsSync(demoServerPath)) {
    throw new LaunchError('需要先构建主进程：请运行 npm run build:main（或 npm run demo:pack）');
  }
}

async function startDemoTarget(env) {
  const demoDir = resolveDemoDir(env);
  const storeRoot = path.join(demoDir, 'store');
  if (!fs.existsSync(path.join(storeRoot, 'studydesk.db'))) {
    // M06: first run copies the embedded read-only synthetic sample into a
    // user-writable demo store; no source tree, docs fixtures or npm required.
    ensureMainBuilt();
    const demoPackPath = path.join(repoRoot, 'dist', 'entities', 'vpm', 'demoPack.js');
    if (!fs.existsSync(demoPackPath)) {
      throw new LaunchError(
        `演示样本模块缺失：${demoPackPath}\n` +
          `源码运行时请先执行 npm run build:main；打包版应自带 dist/entities/vpm/demoPack.js。`
      );
    }
    try {
      const demoPack = require(demoPackPath);
      const result = demoPack.seedDemoPack({ storeRoot });
      fs.mkdirSync(demoDir, { recursive: true });
      fs.writeFileSync(
        path.join(demoDir, 'demo-meta.json'),
        `${JSON.stringify(
          {
            pack: result.packId,
            cards: result.cards,
            store: result.storeRoot,
            demo: true,
            synthetic: true,
            notice: result.notice,
            createdAt: new Date().toISOString()
          },
          null,
          2
        )}\n`,
        'utf8'
      );
    } catch (error) {
      throw new LaunchError(
        `首次生成演示样本失败（目标目录：${demoDir}）：${
          error instanceof Error ? error.message : String(error)
        }\n` + `请确认该目录可写，或设置 STUDYDESK_DEMO_DIR 指向可写目录后重试。`
      );
    }
  }
  ensureMainBuilt();
  const { startVpmDemoServer } = require(path.join(repoRoot, 'dist', 'main', 'vpmDemoServer.js'));
  const metaPath = path.join(demoDir, 'demo-meta.json');
  let notice = '';
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (typeof meta.notice === 'string' && meta.notice) notice = meta.notice;
  } catch {
    notice = '';
  }
  const handle = await startVpmDemoServer({
    storeRoot,
    ...(notice ? { demoNotice: notice } : {})
  });
  return {
    mode: 'demo',
    storeRoot,
    demoDir,
    url: handle.url,
    token: handle.token,
    demoNotice: notice,
    close: handle.close
  };
}

export async function resolveAppTarget(env = process.env) {
  let target = readAppTarget({ env });
  let health = await probeHealth(target.url);
  let auth = health.ok ? await probeAuth(target.url, target.token) : { ok: false, reason: '' };
  if ((!health.ok || !auth.ok) && !env.STUDYDESK_API_URL) {
    // M05: the app may have restarted on a new port (or rotated its token)
    // after this launcher read config.json. Re-read and retry once.
    try {
      const fresh = readAppTarget({ env });
      if (fresh.url !== target.url || fresh.token !== target.token) {
        const freshHealth = await probeHealth(fresh.url);
        if (freshHealth.ok) {
          const freshAuth = await probeAuth(fresh.url, fresh.token);
          if (freshAuth.ok) {
            target = fresh;
            health = freshHealth;
            auth = freshAuth;
          } else {
            health = freshHealth;
            auth = freshAuth;
          }
        }
      }
    } catch {
      // keep original diagnostics
    }
  }
  if (!health.ok) {
    const error = new LaunchError(
      `StudyDesk 接收端不可达：${target.url}（${health.reason}）\n` +
        `这通常表示 StudyDesk 应用还没启动。请先打开 StudyDesk.app，或在源码目录运行：npm start\n` +
        `确认应用窗口已打开；应用每次启动会把实际 receiverUrl 写入：${target.configPath}（启动器已重新读取并重试一次）\n` +
        `打包版请用应用内置运行时（ELECTRON_RUN_AS_NODE=1，命令为 StudyDesk 可执行文件）；源码运行需要 Node.js（当前：${process.execPath || 'node'} · ${process.version}）。` +
        `若客户端找不到 node，请用 node scripts/mcp.mjs --print-config 生成带绝对路径的配置。\n` +
        `如果你使用的是演示素材，请改用 --demo（首次运行会自动把内置合成样本复制到用户可写目录）。`
    );
    error.code = /ECONNREFUSED|ENOTFOUND|EADDRNOTAVAIL/i.test(health.reason || '')
      ? 'APP_NOT_RUNNING'
      : 'APP_UNREACHABLE';
    throw error;
  }
  if (!auth.ok) {
    const error = new LaunchError(
      `StudyDesk 拒绝当前 receiverToken（${auth.reason}）。接收端可能重启并换了配置：\n` +
        `启动器已重新读取 config.json 并重试；请重启 StudyDesk（npm start 或重新打开 StudyDesk.app）后重试；配置文件：${target.configPath}`
    );
    error.code = 'TOKEN_REJECTED';
    throw error;
  }
  return { mode: 'app', ...target, close: async () => undefined };
}

function childEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  if (process.versions.electron || env.ELECTRON_RUN_AS_NODE === '1') {
    env.ELECTRON_RUN_AS_NODE = '1';
  }
  return env;
}

function spawnServer(target) {
  const child = spawn(process.execPath, [serverScript], {
    env: childEnv({
      STUDYDESK_API_URL: target.url,
      STUDYDESK_TOKEN: target.token,
      ...(target.mode === 'demo' ? { STUDYDESK_DEMO: '1' } : {})
    }),
    stdio: 'inherit',
    windowsHide: true
  });
  const forward = (signal) => {
    if (!child.killed) child.kill(signal);
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => forward(signal));
  child.on('exit', (code, signal) => {
    void Promise.resolve(target.close())
      .catch(() => undefined)
      .finally(() => {
        process.exit(code ?? (signal ? 1 : 0));
      });
  });
}

function usage() {
  return `StudyDesk MCP 启动器

用法：
  node scripts/mcp.mjs                 连接正在运行的 StudyDesk（自动读取本机 config.json 的 receiverUrl / receiverToken）
  node scripts/mcp.mjs --check         自检：校验 56 个核心工具（开启样本收集后 58 个）全集、无缺失/多余/重名且全部带 ToolAnnotations、读 studydesk://guide、取 pack、全量分页读转录、get_frame_at 拿真图（不打印 token）
  node scripts/mcp.mjs --demo          使用独立演示 store（首次运行自动把内置合成样本复制到用户可写目录），不需要启动 StudyDesk 应用
  node scripts/mcp.mjs --demo --check  演示模式自检
  node scripts/mcp.mjs --read-artifact <artifact.id> <artifact.sha256>
                                       从本机应用读取校验通过的图片，stdout 为原始 JPEG 或 PNG
  node scripts/mcp.mjs --print-config [claude|codex|cursor|generic]
                                       打印对应客户端的即用配置片段（含绝对 Node/Electron 路径与数据目录，不含 token；默认 generic）
  node scripts/mcp.mjs --help          显示本帮助

环境变量：
  STUDYDESK_USER_DATA   应用数据目录（默认 macOS: ~/Library/Application Support/StudyDesk）
  STUDYDESK_DEMO_DIR    演示 store 目录（源码默认 <repo>/.demo/studydesk；打包 .app 默认写入用户数据目录）
  STUDYDESK_API_URL     可选：覆盖 receiver URL（高级用法）
  STUDYDESK_TOKEN       可选：覆盖 receiverToken（高级用法；正常不需要，自动读取 config.json）
  ELECTRON_RUN_AS_NODE  打包版置 1 时复用应用内置 Electron 运行时，无需宿主 Node.js
`;
}

function parsePrintConfigArg(args) {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--print-config') {
      const next = args[index + 1];
      return next && !next.startsWith('-') ? next : '';
    }
    if (arg.startsWith('--print-config=')) return arg.slice('--print-config='.length);
  }
  return null;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(usage());
    return;
  }
  if (args[0] === '--read-artifact') {
    if (args.length !== 3) {
      throw new LaunchError('用法：--read-artifact <artifact.id> <artifact.sha256>');
    }
    process.stdout.write(await readLocalArtifact(args[1], args[2]));
    return;
  }
  const printConfigArg = parsePrintConfigArg(args);
  if (printConfigArg !== null) {
    try {
      const client = normalizeMcpClient(printConfigArg);
      const demoMode = args.includes('--demo');
      const userDataDir = process.env.STUDYDESK_USER_DATA
        ? path.resolve(process.env.STUDYDESK_USER_DATA)
        : defaultUserDataDir();
      process.stdout.write(
        buildClientConfigSnippet(client, demoMode ? 'demo' : 'app', {
          userDataDir,
          electronRunAsNode: Boolean(process.versions.electron),
          ...(demoMode ? { demoDir: resolveDemoDir(process.env) } : {})
        })
      );
    } catch (error) {
      process.stderr.write(
        `[studydesk-mcp] ${error instanceof Error ? error.message : String(error)}\n`
      );
      process.exitCode = 1;
    }
    return;
  }
  const demo = args.includes('--demo');
  const check = args.includes('--check');
  let target;
  try {
    target = demo ? await startDemoTarget(process.env) : await resolveAppTarget(process.env);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code =
      error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
        ? error.code
        : '';
    if (check && !demo && (code === 'APP_NOT_RUNNING' || code === 'CONFIG_MISSING')) {
      process.stderr.write(
        '[studydesk-mcp] 未检测到 StudyDesk 桌面应用在运行，请先打开 StudyDesk.app，或加 --demo 启动演示模式自检\n'
      );
      process.exitCode = 1;
      return;
    }
    process.stderr.write(`[studydesk-mcp] ${message}\n`);
    process.exitCode = 1;
    return;
  }
  if (check) {
    try {
      const result = await runMcpCheck({
        apiUrl: target.url,
        token: target.token,
        demoNotice: target.demoNotice || '',
        demo: target.mode === 'demo'
      });
      process.stdout.write(`${result.lines.join('\n')}\n`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[studydesk-mcp] 自检失败：${message}\n`);
      process.exitCode = 1;
    } finally {
      await Promise.resolve(target.close()).catch(() => undefined);
    }
    return;
  }
  process.stderr.write(
    target.mode === 'demo'
      ? `[studydesk-mcp] 演示模式：store=${target.storeRoot}（演示素材仅 2 帧 / 6 秒音频 / 时长 10 秒，覆盖不完整）\n`
      : `[studydesk-mcp] 已连接 StudyDesk 接收端 ${target.url}（本地令牌已自动读取，不显示）\n`
  );
  spawnServer(target);
}

export function isMainModule(argv1, moduleUrl, platform = process.platform) {
  if (!argv1) return false;
  try {
    if (!fs.existsSync(argv1)) return false;
    const invoked = fs.realpathSync(argv1);
    const self = fs.existsSync(fileURLToPath(moduleUrl))
      ? fs.realpathSync(fileURLToPath(moduleUrl))
      : fileURLToPath(moduleUrl);
    if (platform === 'win32') return invoked.toLowerCase() === self.toLowerCase();
    return invoked === self;
  } catch {
    return false;
  }
}

const isMain = isMainModule(process.argv[1], import.meta.url);
if (isMain) {
  main().catch((error) => {
    process.stderr.write(
      `[studydesk-mcp] ${error instanceof Error ? error.message : String(error)}\n`
    );
    process.exit(1);
  });
}
