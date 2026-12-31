import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error -- plain ESM MCP server has no TypeScript declarations.
import { createNoteTools, handleRequest } from '../../scripts/notes-mcp-server.mjs';
// @ts-expect-error -- plain ESM MCP guide has no TypeScript declarations.
import * as mcpGuide from '../../scripts/mcp-guide.mjs';
// @ts-expect-error -- plain ESM launcher has no TypeScript declarations.
import * as mcpLauncher from '../../scripts/mcp.mjs';
// @ts-expect-error -- plain ESM tool module has no TypeScript declarations.
import * as videoTools from '../../scripts/video-mcp-tools.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MCP_SCRIPT = path.join(REPO_ROOT, 'scripts', 'mcp.mjs');
const TOKEN = '{{SECRET_issue23_mock_token}}';
const tmpDirs: string[] = [];

const {
  STUDYDESK_CORE_TOOL_NAMES,
  STUDYDESK_GUIDE_URI,
  STUDYDESK_SERVER_VERSION,
  STUDYDESK_TOOL_NAMES,
  TOOL_ANNOTATIONS,
  buildCapabilitiesSnapshot,
  renderStudyDeskGuideMarkdown
} = mcpGuide as {
  STUDYDESK_CORE_TOOL_NAMES: string[];
  STUDYDESK_GUIDE_URI: string;
  STUDYDESK_SERVER_VERSION: string;
  STUDYDESK_TOOL_NAMES: string[];
  TOOL_ANNOTATIONS: Record<string, Record<string, boolean>>;
  buildCapabilitiesSnapshot: (options?: Record<string, unknown>) => {
    toolCount: number;
    availableTools: string[];
  };
  renderStudyDeskGuideMarkdown: (options?: Record<string, unknown>) => string;
};
const { EXPECTED_MCP_TOOLS, CORE_MCP_TOOLS, validateMcpToolCatalog } = mcpLauncher as {
  EXPECTED_MCP_TOOLS: string[];
  CORE_MCP_TOOLS: string[];
  validateMcpToolCatalog: (
    tools: Array<{ name: string; annotations?: Record<string, boolean> }>,
    options?: { frameFeedbackEnabled?: boolean }
  ) => { toolNames: string[] };
};
const { VIDEO_DISTILL_TOOL_NAMES, VIDEO_DISTILL_TOOL_ANNOTATIONS } = videoTools as {
  VIDEO_DISTILL_TOOL_NAMES: string[];
  VIDEO_DISTILL_TOOL_ANNOTATIONS: Record<string, Record<string, boolean>>;
};

interface McpToolResult {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content: Array<{ type: string; text?: string }>;
}

interface CallRecord {
  url: string;
  method: string;
  body: unknown;
  token: string | undefined;
}

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function callTool(
  tools: ReturnType<typeof createNoteTools>,
  name: string,
  args: Record<string, unknown> = {}
): Promise<McpToolResult> {
  const response = (await handleRequest(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    tools
  )) as { result: McpToolResult };
  return response.result;
}

function toolJson(result: McpToolResult): Record<string, unknown> {
  return JSON.parse(result.content[0]?.text ?? '{}') as Record<string, unknown>;
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function mockTools(handler: (call: CallRecord) => Response | Promise<Response>) {
  const calls: CallRecord[] = [];
  const tools = createNoteTools({
    apiUrl: 'http://receiver.test',
    token: TOKEN,
    frameFeedbackEnabled: false,
    fetchImpl: async (url: string, init: RequestInit) => {
      const call: CallRecord = {
        url: String(url),
        method: String(init.method ?? 'GET'),
        body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
        token:
          init.headers && typeof init.headers === 'object'
            ? String((init.headers as Record<string, string>)['x-studydesk-token'] ?? '')
            : undefined
      };
      calls.push(call);
      return handler(call);
    }
  });
  return { tools, calls };
}

const STATUS_PAYLOAD = {
  ok: true,
  app_version: '0.7.99',
  platform: 'darwin',
  protocol: 'studydesk-receiver-v1',
  video_api: 1,
  plugins: { 'video-distill': { version: '0.4.0', state: 'active' } },
  capabilities: [
    'start_video_distill',
    'get_task',
    'retry_task',
    'cancel_task',
    'read_note',
    'control_video_distill',
    'get_task_coverage',
    'write_note',
    'mark_task_distilled',
    'vpm_pack'
  ],
  dependencies: {
    yt_dlp: { state: 'ready' },
    ffmpeg: { state: 'ready' },
    ffprobe: { state: 'ready' },
    asr: { state: 'configured', provider: 'openai-api' }
  },
  can_start: true,
  blockers: []
};

const TASK = {
  task_id: 'task-123_A',
  pack_id: '0123456789abcdef0123456789abcdef',
  kind: 'web_distill',
  status: 'ready_for_agent',
  stage: 'ready',
  progress: 100,
  progress_label: '素材已就绪',
  frame_count: 7,
  segment_count: 42,
  duration_seconds: 120,
  pending_audio_chunks: 1,
  failed_audio_chunks: 0,
  frame_limit_reached: false,
  asr_mode: 'offline',
  asr_provider: 'local-whisper',
  updated_at: '2026-12-30T00:00:00.000Z',
  retry_mode: 'asr',
  can_cancel: false,
  error: null
};

describe('Issue #23 MCP tool catalog and annotations', () => {
  it('exposes 56 core / 58 optional tools with ten frozen contracts and exact annotations', () => {
    expect(STUDYDESK_CORE_TOOL_NAMES).toHaveLength(56);
    expect(STUDYDESK_TOOL_NAMES).toHaveLength(58);
    expect(CORE_MCP_TOOLS).toHaveLength(56);
    expect(EXPECTED_MCP_TOOLS).toHaveLength(58);
    expect(VIDEO_DISTILL_TOOL_NAMES).toEqual([
      'get_app_status',
      'start_video_distill',
      'get_task',
      'retry_task',
      'cancel_task',
      'read_note',
      'control_video_distill',
      'control_study_player',
      'remove_task',
      'manage_vault'
    ]);
    expect(VIDEO_DISTILL_TOOL_ANNOTATIONS).toEqual({
      get_app_status: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false
      },
      start_video_distill: {
        readOnlyHint: false,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: true
      },
      get_task: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false
      },
      retry_task: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: true
      },
      cancel_task: {
        readOnlyHint: false,
        idempotentHint: true,
        destructiveHint: true,
        openWorldHint: false
      },
      read_note: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false
      },
      control_video_distill: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: true
      },
      control_study_player: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: true
      },
      remove_task: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: true,
        openWorldHint: false
      },
      manage_vault: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: false
      }
    });
    for (const name of VIDEO_DISTILL_TOOL_NAMES) {
      expect(TOOL_ANNOTATIONS[name]).toEqual(VIDEO_DISTILL_TOOL_ANNOTATIONS[name]);
    }
    const openWorld = Object.entries(TOOL_ANNOTATIONS)
      .filter(([, annotations]) => annotations.openWorldHint === true)
      .map(([name]) => name)
      .sort();
    expect(openWorld).toEqual([
      'control_study_player',
      'control_video_distill',
      'retry_task',
      'start_video_distill'
    ]);
  });

  it('keeps start schema strict: object, additionalProperties=false, url/desk_item_id optional', () => {
    const tools = createNoteTools({ apiUrl: 'http://127.0.0.1:1', token: TOKEN });
    const start = tools.tools.find(
      (tool: { name: string }) => tool.name === 'start_video_distill'
    ) as { inputSchema: Record<string, unknown> };
    expect(start.inputSchema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      properties: {
        url: { type: 'string' },
        desk_item_id: { type: 'string' },
        mode: { type: 'string', enum: ['download_url', 'auto_capture', 'local_video'] }
      }
    });
    expect(start.inputSchema).not.toHaveProperty('required');
    for (const name of ['get_task', 'retry_task', 'cancel_task', 'read_note', 'control_video_distill']) {
      const tool = tools.tools.find((entry: { name: string }) => entry.name === name) as {
        inputSchema: Record<string, unknown>;
      };
      expect(tool.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
    }
  });

  it('validates tools/list completeness, duplicates, extras and optional-tool toggling', () => {
    const base = (names: string[]) =>
      names.map((name) => ({ name, annotations: TOOL_ANNOTATIONS[name] }));
    expect(
      validateMcpToolCatalog(base(STUDYDESK_CORE_TOOL_NAMES), { frameFeedbackEnabled: false })
        .toolNames
    ).toEqual(STUDYDESK_CORE_TOOL_NAMES);
    expect(
      validateMcpToolCatalog(base(STUDYDESK_TOOL_NAMES), { frameFeedbackEnabled: true }).toolNames
    ).toEqual(STUDYDESK_TOOL_NAMES);
    expect(() =>
      validateMcpToolCatalog(base(STUDYDESK_CORE_TOOL_NAMES.slice(1)), {
        frameFeedbackEnabled: false
      })
    ).toThrow(/缺少/);
    expect(() =>
      validateMcpToolCatalog(base([...STUDYDESK_CORE_TOOL_NAMES, 'extra_tool']), {
        frameFeedbackEnabled: false
      })
    ).toThrow(/多出/);
    expect(() =>
      validateMcpToolCatalog(base([...STUDYDESK_CORE_TOOL_NAMES, STUDYDESK_CORE_TOOL_NAMES[0]]), {
        frameFeedbackEnabled: false
      })
    ).toThrow(/重名/);
    expect(() =>
      validateMcpToolCatalog(base(STUDYDESK_TOOL_NAMES), { frameFeedbackEnabled: false })
    ).toThrow(/契约不一致/);
    expect(() =>
      validateMcpToolCatalog(
        base(STUDYDESK_CORE_TOOL_NAMES).map((tool, index) =>
          index === 0 ? { ...tool, annotations: { readOnlyHint: true } } : tool
        ),
        { frameFeedbackEnabled: false }
      )
    ).toThrow(/annotations|ToolAnnotations/);
  });

  it('builds guide snapshots from the live tool snapshot and keeps 56/58 consistent', async () => {
    const defaultSnapshot = buildCapabilitiesSnapshot();
    expect(defaultSnapshot.toolCount).toBe(56);
    expect(defaultSnapshot.availableTools).toEqual(STUDYDESK_CORE_TOOL_NAMES);
    const enabledSnapshot = buildCapabilitiesSnapshot({ frameFeedbackEnabled: true });
    expect(enabledSnapshot.toolCount).toBe(58);
    const defaultGuide = renderStudyDeskGuideMarkdown();
    const enabledGuide = renderStudyDeskGuideMarkdown({ frameFeedbackEnabled: true });
    expect(defaultGuide).toContain('Tools currently exposed: 56');
    expect(enabledGuide).toContain('Tools currently exposed: 58');
    for (const guide of [defaultGuide, enabledGuide]) {
      expect(guide).toContain('get_app_status');
      expect(guide).toContain('start_video_distill');
      expect(guide).toContain('control_video_distill');
      expect(guide).toContain('retry_task');
      expect(guide).toContain('mode:"asr"');
      expect(guide).toContain('read_note');
      expect(guide).toContain('prepare_video');
    }

    const disabled = createNoteTools({
      apiUrl: 'http://127.0.0.1:1',
      token: TOKEN,
      frameFeedbackEnabled: false
    });
    const disabledRead = (await handleRequest(
      { jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: STUDYDESK_GUIDE_URI } },
      disabled
    )) as { result: { contents: Array<{ text: string }> } };
    expect(disabledRead.result.contents[0]?.text).toContain('Tools currently exposed: 56');
    expect(disabledRead.result.contents[0]?.text).not.toContain(
      '`mark_frame_feedback`\n- The seven single-video'
    );

    const enabled = createNoteTools({
      apiUrl: 'http://127.0.0.1:1',
      token: TOKEN,
      frameFeedbackEnabled: true
    });
    const enabledRead = (await handleRequest(
      { jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: STUDYDESK_GUIDE_URI } },
      enabled
    )) as { result: { contents: Array<{ text: string }> } };
    expect(enabledRead.result.contents[0]?.text).toContain('Tools currently exposed: 58');
  });
});

describe('Issue #23 get_app_status', () => {
  it('decorates status with mcp_version/version match/compatibility and missing capabilities', async () => {
    const { tools } = mockTools(() => jsonResponse(STATUS_PAYLOAD));
    const result = await callTool(tools, 'get_app_status');
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      ok: true,
      app_version: '0.7.99',
      platform: 'darwin',
      mcp_version: STUDYDESK_SERVER_VERSION,
      version_match: false,
      compatible: true,
      missing_capabilities: []
    });
    expect(toolJson(result)).toEqual(result.structuredContent);

    const partial = await callTool(
      mockTools(() =>
        jsonResponse({
          ...STATUS_PAYLOAD,
          capabilities: ['get_task'],
          protocol: 'studydesk-receiver-v0',
          video_api: 2
        })
      ).tools,
      'get_app_status'
    );
    expect(partial.structuredContent).toMatchObject({
      compatible: false,
      missing_capabilities: expect.arrayContaining([
        'start_video_distill',
        'retry_task',
        'cancel_task',
        'read_note',
        'vpm_pack'
      ])
    });
  });

  it('returns diagnostics with ok=true even when dependencies are missing', async () => {
    const { tools } = mockTools(() =>
      jsonResponse({
        ...STATUS_PAYLOAD,
        app_version: STUDYDESK_SERVER_VERSION,
        dependencies: {
          yt_dlp: { state: 'missing' },
          ffmpeg: { state: 'ready' },
          ffprobe: { state: 'error' },
          asr: { state: 'unavailable' }
        },
        can_start: false,
        blockers: [
          { code: 'YTDLP_MISSING', component: 'yt_dlp', hint: 'brew install yt-dlp' },
          { code: 'FFPROBE_MISSING', component: 'ffprobe', hint: 'brew install ffmpeg' }
        ]
      })
    );
    const result = await callTool(tools, 'get_app_status');
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      ok: true,
      can_start: false,
      version_match: true,
      compatible: true,
      blockers: expect.arrayContaining([
        expect.objectContaining({ code: 'YTDLP_MISSING', component: 'yt_dlp' })
      ])
    });
  });

  it('maps plain 404 (no business code) to FEATURE_ROUTE_UNAVAILABLE with upgrade hint', async () => {
    const { tools } = mockTools(() => jsonResponse({ error: 'not found' }, 404));
    const result = await callTool(tools, 'get_app_status');
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      ok: false,
      status: 404,
      code: 'FEATURE_ROUTE_UNAVAILABLE'
    });
    expect(String(result.structuredContent?.hint)).toMatch(/升级|重启|旧版/);
    expect(toolJson(result)).toEqual(result.structuredContent);
  });

  it('preserves a business-coded resource 404 instead of route-unavailable', async () => {
    const { tools } = mockTools(() =>
      jsonResponse({ ok: false, code: 'ITEM_NOT_FOUND', error: '缺少来源条目' }, 404)
    );
    const result = await callTool(tools, 'get_app_status');
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      status: 404,
      code: 'ITEM_NOT_FOUND',
      error: '缺少来源条目'
    });
  });

  it('maps 401 to UNAUTHORIZED, refusal to APP_UNREACHABLE and timeout to REQUEST_TIMEOUT', async () => {
    const unauthorized = await callTool(
      mockTools(() => jsonResponse({ ok: false, error: 'token rejected' }, 401)).tools,
      'get_app_status'
    );
    expect(unauthorized.structuredContent).toMatchObject({ code: 'UNAUTHORIZED', status: 401 });
    expect(String(unauthorized.structuredContent?.hint)).toMatch(/配对|重启/);

    const unreachable = await callTool(
      mockTools(() => {
        throw Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
        });
      }).tools,
      'get_app_status'
    );
    expect(unreachable.structuredContent).toMatchObject({ ok: false, code: 'APP_UNREACHABLE' });

    const timeout = await callTool(
      mockTools(() => {
        throw Object.assign(new Error('The operation was aborted due to timeout'), {
          name: 'TimeoutError'
        });
      }).tools,
      'get_app_status'
    );
    expect(timeout.structuredContent).toMatchObject({ ok: false, code: 'REQUEST_TIMEOUT' });
  });
});

describe('Issue #23 start_video_distill / task operations', () => {
  it('sends exactly one of url or desk_item_id and preserves start error payload fields', async () => {
    const success = mockTools(() =>
      jsonResponse(
        {
          ok: true,
          outcome: 'started',
          desk_item_id: 'desk-1',
          task: TASK,
          note_rel_path: null,
          note_missing: false,
          warnings: []
        },
        202
      )
    );
    const started = await callTool(success.tools, 'start_video_distill', {
      url: 'https://example.test/watch?v=1'
    });
    expect(started.isError).toBeUndefined();
    expect(started.structuredContent).toMatchObject({ outcome: 'started', desk_item_id: 'desk-1' });
    expect(success.calls[0]).toEqual({
      url: 'http://receiver.test/api/tasks/start-video',
      method: 'POST',
      body: { url: 'https://example.test/watch?v=1' },
      token: TOKEN
    });

    const desk = mockTools(() => jsonResponse({ ok: true, outcome: 'existing', task: TASK }));
    const reused = await callTool(desk.tools, 'start_video_distill', { desk_item_id: 'desk-1' });
    expect(reused.structuredContent).toMatchObject({ outcome: 'existing' });
    expect(desk.calls[0]?.body).toEqual({ desk_item_id: 'desk-1' });

    const none = await callTool(success.tools, 'start_video_distill', {});
    expect(none.isError).toBe(true);
    expect(none.structuredContent).toMatchObject({ code: 'INVALID_ARGUMENT' });
    const both = await callTool(success.tools, 'start_video_distill', {
      url: 'https://example.test/v',
      desk_item_id: 'desk-1'
    });
    expect(both.isError).toBe(true);
    expect(both.structuredContent).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(success.calls).toHaveLength(1);

    const dependency = await callTool(
      mockTools(() =>
        jsonResponse(
          {
            ok: false,
            code: 'DEPENDENCY_MISSING',
            error: '缺少 yt-dlp',
            hint: '安装后重启桌面端',
            missing: ['yt_dlp', 'ffprobe'],
            task_id: 'task-keep',
            candidate_task_ids: ['task-a', 'task-b']
          },
          422
        )
      ).tools,
      'start_video_distill',
      { url: 'https://example.test/v' }
    );
    expect(dependency.isError).toBe(true);
    expect(dependency.structuredContent).toMatchObject({
      ok: false,
      code: 'DEPENDENCY_MISSING',
      error: '缺少 yt-dlp',
      hint: '安装后重启桌面端',
      missing: ['yt_dlp', 'ffprobe'],
      task_id: 'task-keep',
      candidate_task_ids: ['task-a', 'task-b']
    });
    expect(toolJson(dependency)).toEqual(dependency.structuredContent);
  });

  it('gets one task by exact encoded id, rejects illegal ids before fetch, and keeps TASK_NOT_FOUND', async () => {
    const success = mockTools(() => jsonResponse({ ok: true, task: TASK }));
    const result = await callTool(success.tools, 'get_task', { task_id: 'task-123_A' });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ ok: true, task: TASK });
    expect(success.calls[0]).toEqual({
      url: 'http://receiver.test/api/tasks/task-123_A/status',
      method: 'GET',
      body: null,
      token: TOKEN
    });

    for (const bad of ['../x', 'a/b', 'a%2Fb', '', 'x'.repeat(129), 'a.b', '任务']) {
      const calls = mockTools(() => jsonResponse({ ok: true, task: TASK }));
      const rejected = await callTool(calls.tools, 'get_task', { task_id: bad });
      expect(rejected.isError, bad).toBe(true);
      expect(rejected.structuredContent, bad).toMatchObject({ code: 'INVALID_ARGUMENT' });
      expect(calls.calls, bad).toHaveLength(0);
    }

    const missing = await callTool(
      mockTools(() => jsonResponse({ ok: false, code: 'TASK_NOT_FOUND', error: '任务不存在' }, 404))
        .tools,
      'get_task',
      { task_id: 'task-missing' }
    );
    expect(missing.structuredContent).toMatchObject({
      status: 404,
      code: 'TASK_NOT_FOUND'
    });
  });

  it('retries with only {mode}, distinguishes asr and download, and surfaces full failure codes', async () => {
    expect(
      await callTool(mockTools(() => jsonResponse({})).tools, 'retry_task', { task_id: 'x' })
    ).toMatchObject({
      isError: true,
      structuredContent: { code: 'INVALID_ARGUMENT' }
    });
    const malformed = mockTools(() => jsonResponse({ ok: true }));
    await callTool(malformed.tools, 'retry_task', { task_id: 'a/b', mode: 'asr' });
    expect(malformed.calls).toHaveLength(0);

    for (const [mode, outcome] of [
      ['download', 'accepted'],
      ['asr', 'accepted']
    ] as const) {
      const mock = mockTools(() => jsonResponse({ ok: true, outcome, mode, task: TASK }, 202));
      const result = await callTool(mock.tools, 'retry_task', { task_id: 'task-1', mode });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({ outcome, mode });
      expect(mock.calls[0]).toEqual({
        url: 'http://receiver.test/api/tasks/task-1/retry',
        method: 'POST',
        body: { mode },
        token: TOKEN
      });
    }

    const invalidState = await callTool(
      mockTools(() =>
        jsonResponse(
          {
            ok: false,
            code: 'INVALID_STATE',
            error: '任务已在运行',
            hint: '先 get_task 轮询',
            task_id: 't',
            missing: ['audio'],
            candidate_task_ids: ['t']
          },
          409
        )
      ).tools,
      'retry_task',
      { task_id: 't', mode: 'asr' }
    );
    expect(invalidState.structuredContent).toMatchObject({
      code: 'INVALID_STATE',
      error: '任务已在运行',
      hint: '先 get_task 轮询',
      task_id: 't',
      missing: ['audio'],
      candidate_task_ids: ['t']
    });
  });

  it('cancels with empty body and treats repeat cancel idempotently at the contract level', async () => {
    const mock = mockTools(() =>
      jsonResponse({
        ok: true,
        outcome: 'already_cancelled',
        task: { ...TASK, status: 'cancelled' }
      })
    );
    const result = await callTool(mock.tools, 'cancel_task', { task_id: 'task-9' });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ outcome: 'already_cancelled' });
    expect(mock.calls[0]).toEqual({
      url: 'http://receiver.test/api/tasks/task-9/cancel',
      method: 'POST',
      body: {},
      token: TOKEN
    });

    const conflict = await callTool(
      mockTools(() => jsonResponse({ ok: false, code: 'TASK_BUSY', error: '无运行租约' }, 409))
        .tools,
      'cancel_task',
      { task_id: 'task-9' }
    );
    expect(conflict.structuredContent).toMatchObject({ code: 'TASK_BUSY', status: 409 });
  });
});

describe('Issue #23 read_note', () => {
  it('posts Unicode rel_path with bounded pagination and returns page metadata', async () => {
    const page = {
      ok: true,
      rel_path: 'notes/数据结构/二叉树/第 1 讲.md',
      markdown: '---\ntitle: 树\n---\n# 树',
      bytes: 40,
      sha256: 'a'.repeat(64),
      offset: 0,
      next_offset: null,
      truncated: false
    };
    const mock = mockTools(() => jsonResponse(page));
    const result = await callTool(mock.tools, 'read_note', {
      rel_path: 'notes/数据结构/二叉树/第 1 讲.md',
      offset: 0,
      limit: 65536
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject(page);
    expect(mock.calls[0]).toEqual({
      url: 'http://receiver.test/api/notes/read',
      method: 'POST',
      body: { rel_path: 'notes/数据结构/二叉树/第 1 讲.md', offset: 0, limit: 65536 },
      token: TOKEN
    });
    const defaults = mockTools(() => jsonResponse(page));
    await callTool(defaults.tools, 'read_note', { rel_path: 'notes/a/b.md' });
    expect(defaults.calls[0]?.body).toEqual({ rel_path: 'notes/a/b.md' });
  });

  it('rejects empty paths and out-of-range pagination before fetch', async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{}, 'rel_path'],
      [{ rel_path: '' }, 'rel_path'],
      [{ rel_path: 'notes/a/b.md', offset: -1 }, 'offset'],
      [{ rel_path: 'notes/a/b.md', offset: 1.5 }, 'offset'],
      [{ rel_path: 'notes/a/b.md', limit: 0 }, 'limit'],
      [{ rel_path: 'notes/a/b.md', limit: 65537 }, 'limit']
    ];
    for (const [args, message] of cases) {
      const mock = mockTools(() => jsonResponse({ ok: true }));
      const result = await callTool(mock.tools, 'read_note', args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(result.structuredContent?.code).toBe('INVALID_ARGUMENT');
      expect(String(result.structuredContent?.error)).toContain(message);
      expect(mock.calls, JSON.stringify(args)).toHaveLength(0);
    }
  });

  it('passes through note-specific errors (NOTE_TOO_LARGE / NOTE_CHANGED / path)', async () => {
    for (const [status, code, error] of [
      [413, 'NOTE_TOO_LARGE', '笔记超过 2 MiB'],
      [409, 'NOTE_CHANGED', '笔记已变化'],
      [400, 'INVALID_NOTE_PATH', '路径穿越被拒绝']
    ] as const) {
      const result = await callTool(
        mockTools(() => jsonResponse({ ok: false, code, error }, status)).tools,
        'read_note',
        { rel_path: 'notes/a/b.md' }
      );
      expect(result.isError, code).toBe(true);
      expect(result.structuredContent).toMatchObject({ status, code, error });
    }
  });
});

describe('Issue #23 offline demo check', () => {
  it('node scripts/mcp.mjs --demo --check passes with 53 tools and marks registration-only mode', () => {
    const root = makeTmpDir('studydesk-issue23-demo-');
    const result = spawnSync(process.execPath, [MCP_SCRIPT, '--demo', '--check'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 240_000,
      env: {
        ...process.env,
        STUDYDESK_USER_DATA: path.join(root, 'userdata'),
        STUDYDESK_DEMO_DIR: path.join(root, 'demo'),
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost'
      }
    });
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    expect(result.status, output.slice(-3000)).toBe(0);
    expect(output).toContain('MCP 工具：56 个（全部带 annotations）');
    expect(output).toContain('离线演示模式仅验证工具注册（56 工具），未连接桌面端');
    expect(output).toContain('离线演示模式未连接桌面端，未验证后端闭环');
    const workflowLine = output.split('\n').find((line) => line.startsWith('单视频工具：')) ?? '';
    expect(workflowLine).toContain('cancel_task');
    expect(workflowLine).not.toContain('mark_task_distilled');
    for (const name of VIDEO_DISTILL_TOOL_NAMES) expect(output).toContain(name);
    expect(output).toContain('结论：可连接');
  }, 240_000);
});
