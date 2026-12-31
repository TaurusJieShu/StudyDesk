import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM MCP server is exercised as an external stdio tool.
import { createNoteTools, handleRequest } from '../../scripts/notes-mcp-server.mjs';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM MCP guide module has no TypeScript declarations.
import * as mcpGuide from '../../scripts/mcp-guide.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MCP_SCRIPT = path.join(REPO_ROOT, 'scripts', 'mcp.mjs');
const FAKE_TOKEN = 'fake-secret-should-not-appear';
const { STUDYDESK_GUIDE_URI, TOOL_ANNOTATIONS, renderStudyDeskGuideMarkdown } = mcpGuide as {
  STUDYDESK_GUIDE_URI: string;
  TOOL_ANNOTATIONS: Record<string, Record<string, boolean>>;
  renderStudyDeskGuideMarkdown: () => string;
};
const NEW_TOOLS = [
  'get_task_coverage',
  'get_flashcards_summary',
  'list_due_flashcards',
  'export_anki_tsv',
  'get_app_status',
  'start_video_distill',
  'get_task',
  'retry_task',
  'cancel_task',
  'read_note',
  'control_video_distill'
];
const FRAME_FEEDBACK_TOOLS = ['mark_frame_feedback', 'get_frame_feedback'];
const EXPECTED_TOOL_NAMES = [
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
  'desk_list_projects',
  'desk_upsert_project',
  'desk_list_items',
  'desk_upsert_items',
  'desk_reorder_items',
  'desk_update_item'
];
const CORE_EXPECTED_TOOL_NAMES = EXPECTED_TOOL_NAMES.filter(
  (name) => !FRAME_FEEDBACK_TOOLS.includes(name)
);
const ANKI_TSV = [
  '#separator:Tab',
  '#html:false',
  '#notetype:Basic',
  '#deck:StudyDesk',
  '#tags column:3',
  '前序遍历是？\t根左右\tflashcards deck::数据结构::二叉树 kind::basic',
  '中序遍历是？\t左根右\tflashcards deck::数据结构::二叉树 kind::basic'
].join('\n');
const QUOTED_ANKI_TSV = [
  '#separator:Tab',
  '#html:false',
  '#notetype:Basic',
  '#deck:StudyDesk',
  '#tags column:3',
  '"第一行\n第二行"\t答案\tflashcards',
  '问题二\t答案二\tflashcards'
].join('\n');

interface RecordedRequest {
  method: string;
  url: string;
  token: string | undefined;
  body: Record<string, unknown> | null;
}

interface StubApi {
  url: string;
  requests: RecordedRequest[];
  setUnavailable: (value: boolean) => void;
}

interface McpToolResult {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
}

let server: http.Server | null = null;
let tmpRoot: string | null = null;

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = null;
  }
  if (tmpRoot) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    tmpRoot = null;
  }
});

function makeTempRoot(prefix = 'studydesk-v075-mcp-'): string {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return tmpRoot;
}

async function startStubApi(): Promise<StubApi> {
  const requests: RecordedRequest[] = [];
  let unavailable = false;
  server = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString('utf8');
      const record: RecordedRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        token: req.headers['x-studydesk-token'] as string | undefined,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : null
      };
      requests.push(record);
      const url = new URL(record.url, 'http://127.0.0.1');
      const pathname = url.pathname;
      const coverageMatch = /^\/api\/tasks\/([^/]+)\/coverage$/.exec(pathname);
      const isNewRoute = Boolean(coverageMatch) || pathname.startsWith('/api/flashcards/');

      if (unavailable && isNewRoute) {
        res.statusCode = 404;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: false, error: 'not found' }));
        return;
      }

      if (pathname === '/api/notes/list' && record.method === 'GET') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, notes: [] }));
        return;
      }

      if (coverageMatch && record.method === 'GET') {
        const taskId = decodeURIComponent(coverageMatch[1] ?? '');
        res.setHeader('content-type', 'application/json');
        if (taskId === 'unknown-duration') {
          res.end(
            JSON.stringify({
              ok: true,
              taskId,
              durationSeconds: null,
              coverageRatio: null,
              audioCoveredRanges: [],
              missingGaps: [],
              coverageNote: '课程总时长未知，不猜测覆盖率'
            })
          );
          return;
        }
        res.end(
          JSON.stringify({
            ok: true,
            taskId,
            day: '2026-12-25',
            course: '数据结构',
            sourceUrl: 'https://example.test/course',
            durationSeconds: 60,
            coverageRatio: 0.7,
            audioCoveredRanges: [
              [0, 30],
              [42, 60]
            ],
            visualFrameTimes: [3, 12],
            missingGaps: [
              {
                id: 'gap-30000-42000',
                startSeconds: 30,
                endSeconds: 42,
                durationSeconds: 12,
                leadInSeconds: 28
              }
            ],
            canBackfill: true,
            minGapSeconds: 10,
            coverageNote: '已覆盖 0:00–0:30、0:42–1:00；缺口 0:30–0:42',
            backfillTarget: null,
            activeBackfill: null
          })
        );
        return;
      }

      if (pathname === '/api/flashcards/sync' && record.method === 'POST') {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            ok: true,
            vaultRoot: '/tmp/studydesk-vault',
            result: { scannedFiles: 2, added: 1, updated: 0, archived: 0, totalActive: 3 }
          })
        );
        return;
      }

      if (pathname === '/api/flashcards/summary' && record.method === 'GET') {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            ok: true,
            summary: {
              total: 3,
              dueToday: 2,
              newCards: 1,
              mastered: 1,
              learning: 0,
              review: 2,
              relearning: 0,
              archived: 0,
              decks: [
                {
                  deck: '数据结构/二叉树',
                  total: 3,
                  due: 2,
                  newCount: 1,
                  mastered: 1,
                  learning: 0,
                  review: 2,
                  relearning: 0
                }
              ]
            }
          })
        );
        return;
      }

      if (pathname === '/api/flashcards/due' && record.method === 'GET') {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            ok: true,
            cards: [
              {
                id: 'fc-0001',
                deck: '数据结构/二叉树',
                kind: 'basic',
                front: '前序遍历是？',
                back: '根左右',
                sourceRelPath: 'notes/数据结构/二叉树.md',
                sourceLine: 12,
                anchorSeconds: 26,
                state: 'review',
                stability: 4.2,
                difficulty: 5.1,
                dueAt: '2026-12-25T00:00:00.000Z'
              }
            ],
            total: 1
          })
        );
        return;
      }

      if (pathname === '/api/flashcards/export/anki' && record.method === 'GET') {
        res.setHeader('content-type', 'text/tab-separated-values; charset=utf-8');
        res.end(url.searchParams.get('deck') === 'quoted' ? QUOTED_ANKI_TSV : ANKI_TSV);
        return;
      }

      res.statusCode = 404;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({ ok: false, error: `unexpected route ${record.method} ${record.url}` })
      );
    })();
  });
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    setUnavailable: (value) => {
      unavailable = value;
    }
  };
}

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

function parseToolJson(result: McpToolResult): Record<string, unknown> {
  return JSON.parse(result.content[0]?.text ?? '{}') as Record<string, unknown>;
}

const JSON_SCHEMA_TYPES = new Set([
  'object',
  'string',
  'number',
  'integer',
  'boolean',
  'array',
  'null'
]);

function expectValidJsonSchema(schema: unknown, where: string): void {
  expect(schema, where).toBeTruthy();
  expect(typeof schema, where).toBe('object');
  const node = schema as Record<string, unknown>;
  if (typeof node.type === 'string') {
    expect(JSON_SCHEMA_TYPES.has(node.type), `${where}.type=${node.type}`).toBe(true);
  } else if (Array.isArray(node.type)) {
    expect(node.type.length, `${where}.type`).toBeGreaterThan(0);
    for (const name of node.type) {
      expect(JSON_SCHEMA_TYPES.has(String(name)), `${where}.type=${String(name)}`).toBe(true);
    }
  } else {
    expect(Boolean(node.anyOf || node.oneOf), `${where} 缺少 type/anyOf`).toBe(true);
  }
  if (node.enum !== undefined) {
    expect(Array.isArray(node.enum), `${where}.enum`).toBe(true);
    expect((node.enum as unknown[]).length).toBeGreaterThan(0);
  }
  for (const composition of ['anyOf', 'oneOf'] as const) {
    if (node[composition] !== undefined) {
      expect(Array.isArray(node[composition]), `${where}.${composition}`).toBe(true);
      (node[composition] as unknown[]).forEach((sub, index) =>
        expectValidJsonSchema(sub, `${where}.${composition}[${index}]`)
      );
    }
  }
  if (node.properties !== undefined) {
    expect(typeof node.properties, `${where}.properties`).toBe('object');
    const properties = node.properties as Record<string, unknown>;
    for (const [key, value] of Object.entries(properties)) {
      expectValidJsonSchema(value, `${where}.properties.${key}`);
    }
    if (node.required !== undefined) {
      expect(Array.isArray(node.required), `${where}.required`).toBe(true);
      for (const key of node.required as unknown[]) {
        expect(properties, `${where}.required ${String(key)}`).toHaveProperty(String(key));
      }
    }
  }
  if (node.type === 'array') {
    expectValidJsonSchema(node.items, `${where}.items`);
  }
  if (typeof node.minimum === 'number' && typeof node.maximum === 'number') {
    expect(node.minimum, `${where}.minimum<=maximum`).toBeLessThanOrEqual(node.maximum);
  }
}

function runMcpCli(
  args: string[],
  env: Record<string, string | undefined> = {}
): ReturnType<typeof spawnSync> & { stdout: string; stderr: string } {
  const merged: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    'STUDYDESK_TOKEN',
    'STUDYDESK_API_URL',
    'STUDYDESK_USER_DATA',
    'STUDYDESK_DEMO_DIR',
    'STUDYDESK_CONFIG_DIR',
    'STUDYDESK_CONFIG_PATH',
    'STUDYDESK_DEMO'
  ]) {
    delete merged[key];
  }
  merged.NO_PROXY = '127.0.0.1,localhost';
  merged.no_proxy = '127.0.0.1,localhost';
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete merged[key];
    else merged[key] = value;
  }
  return spawnSync(process.execPath, [MCP_SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: merged,
    timeout: 240_000
  }) as ReturnType<typeof spawnSync> & { stdout: string; stderr: string };
}

describe('StudyDesk v0.7.5 MCP tool surface', () => {
  it('initialize reports version 0.7.5 with v0.7.5 instructions', async () => {
    const tools = createNoteTools({ apiUrl: 'http://127.0.0.1:1', token: 'unused-token' });
    const init = (await handleRequest(
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
      tools
    )) as {
      result: {
        serverInfo: { name: string; version: string };
        capabilities: { tools: object; resources: object };
        instructions?: string;
      };
    };
    expect(init.result.serverInfo).toEqual({ name: 'studydesk-notes', version: '0.7.11' });
    expect(init.result.capabilities).toEqual({ tools: {}, resources: {} });
    const instructions = init.result.instructions ?? '';
    for (const name of NEW_TOOLS) expect(instructions).toContain(name);
    expect(instructions).toContain('FTS5');
    expect(instructions).toContain('PDF/PPT');
    expect(instructions).toContain('FSRS-4.5');
    expect(instructions).toContain('内容寻址');
    expect(instructions).not.toContain('<cardId>:<卡内序号>');
    expect(instructions).toContain(STUDYDESK_GUIDE_URI);
    expect(instructions).toContain('annotations');
  });

  it('tools/list exposes exactly 56 core tools by default with valid JSON schemas', async () => {
    const tools = createNoteTools({ apiUrl: 'http://127.0.0.1:1', token: 'unused-token' });
    const list = (await handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, tools)) as {
      result: { tools: Array<{ name: string; description: string; inputSchema: unknown }> };
    };
    const names = list.result.tools.map((tool) => tool.name);
    expect(names).toHaveLength(56);
    expect(new Set(names).size).toBe(56);
    expect([...names].sort()).toEqual([...CORE_EXPECTED_TOOL_NAMES].sort());
    for (const name of FRAME_FEEDBACK_TOOLS) expect(names).not.toContain(name);
    for (const name of NEW_TOOLS) expect(names).toContain(name);
    for (const unavailable of [
      'prepare_video',
      'prepare_videos',
      'get_job',
      'get_queue',
      'cancel_job',
      'list_jobs',
      'analyze_pages',
      'list_videos'
    ]) {
      expect(names).not.toContain(unavailable);
    }
    for (const tool of list.result.tools) {
      expect(tool.description.length, `${tool.name} description`).toBeGreaterThan(10);
      expectValidJsonSchema(tool.inputSchema, `${tool.name}.inputSchema`);
      const schema = tool.inputSchema as Record<string, unknown>;
      expect(schema.type, `${tool.name} inputSchema.type`).toBe('object');
      expect(schema.additionalProperties, `${tool.name} additionalProperties`).toBe(false);
    }

    const enabledTools = createNoteTools({
      apiUrl: 'http://127.0.0.1:1',
      token: 'unused-token',
      frameFeedbackEnabled: true
    });
    const enabledList = (await handleRequest(
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      enabledTools
    )) as { result: { tools: Array<{ name: string }> } };
    const enabledNames = enabledList.result.tools.map((tool) => tool.name);
    expect(enabledNames).toHaveLength(58);
    expect([...enabledNames].sort()).toEqual([...EXPECTED_TOOL_NAMES].sort());
    for (const name of FRAME_FEEDBACK_TOOLS) expect(enabledNames).toContain(name);
  });

  it('tools/list attaches matching ToolAnnotations to every default and optional tool', async () => {
    const tools = createNoteTools({ apiUrl: 'http://127.0.0.1:1', token: 'unused-token' });
    const list = (await handleRequest({ jsonrpc: '2.0', id: 21, method: 'tools/list' }, tools)) as {
      result: {
        tools: Array<{ name: string; annotations?: Record<string, boolean> }>;
      };
    };
    expect(list.result.tools).toHaveLength(56);
    const enabled = createNoteTools({
      apiUrl: 'http://127.0.0.1:1',
      token: 'unused-token',
      frameFeedbackEnabled: true
    });
    const enabledList = (await handleRequest(
      { jsonrpc: '2.0', id: 22, method: 'tools/list' },
      enabled
    )) as { result: { tools: Array<{ name: string; annotations?: Record<string, boolean> }> } };
    expect(enabledList.result.tools).toHaveLength(58);
    const allTools = [...list.result.tools, ...enabledList.result.tools];
    const seen = new Set<string>();
    for (const tool of allTools) {
      if (seen.has(tool.name)) continue;
      seen.add(tool.name);
      const annotations = tool.annotations;
      expect(annotations, `${tool.name} annotations`).toBeTruthy();
      expect(annotations, tool.name).toEqual(TOOL_ANNOTATIONS[tool.name]);
      expect(Object.keys(annotations ?? {}).sort(), tool.name).toEqual([
        'destructiveHint',
        'idempotentHint',
        'openWorldHint',
        'readOnlyHint'
      ]);
      for (const [field, value] of Object.entries(annotations ?? {})) {
        expect(typeof value, `${tool.name}.${field}`).toBe('boolean');
      }
      expect(annotations?.openWorldHint, tool.name).toBe(
        tool.name === 'start_video_distill' ||
          tool.name === 'retry_task' ||
          tool.name === 'control_video_distill' ||
          tool.name === 'control_study_player'
      );
    }
    expect(seen.size).toBe(58);
    const byName = new Map(list.result.tools.map((tool) => [tool.name, tool.annotations] as const));
    expect(byName.get('write_note')).toMatchObject({
      readOnlyHint: false,
      idempotentHint: true,
      destructiveHint: true
    });
    expect(byName.get('list_packs')).toMatchObject({
      readOnlyHint: true,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: false
    });
  });

  it('resources/list exposes studydesk://guide as a text/markdown resource', async () => {
    const tools = createNoteTools({ apiUrl: 'http://127.0.0.1:1', token: 'unused-token' });
    const response = (await handleRequest(
      { jsonrpc: '2.0', id: 31, method: 'resources/list', params: {} },
      tools
    )) as {
      result: {
        resources: Array<{
          uri: string;
          name: string;
          description: string;
          mimeType: string;
        }>;
      };
    };
    expect(response.result.resources.map(({ uri }) => uri)).toEqual([
      STUDYDESK_GUIDE_URI,
      'studydesk://skills/video-notes/SKILL.md',
      'studydesk://skills/video-notes/references/tools.md',
      'studydesk://skills/video-notes/references/note-formats.md'
    ]);
    expect(response.result.resources[0]).toMatchObject({
      uri: STUDYDESK_GUIDE_URI,
      name: 'StudyDesk Agent Workflow Guide',
      mimeType: 'text/markdown'
    });
    expect(String(response.result.resources[0]?.description ?? '').length).toBeGreaterThan(10);
    expect(response.result.resources[0]?.description).toContain('studydesk-captured-v1');
  });

  it('resources/read serves the rendered StudyDesk guide for studydesk://guide', async () => {
    const tools = createNoteTools({ apiUrl: 'http://127.0.0.1:1', token: 'unused-token' });
    const response = (await handleRequest(
      {
        jsonrpc: '2.0',
        id: 32,
        method: 'resources/read',
        params: { uri: STUDYDESK_GUIDE_URI }
      },
      tools
    )) as {
      result: { contents: Array<{ uri: string; mimeType: string; text: string }> };
    };
    expect(response.result.contents).toHaveLength(1);
    expect(response.result.contents[0]).toMatchObject({
      uri: STUDYDESK_GUIDE_URI,
      mimeType: 'text/markdown'
    });
    const text = response.result.contents[0]?.text ?? '';
    expect(text).toBe(renderStudyDeskGuideMarkdown());
    expect(text).toContain('# StudyDesk MCP Agent Guide');
    expect(text).toContain('Tools currently exposed: 56');
    expect(text).toContain(`\`${STUDYDESK_GUIDE_URI}\``);
  });

  it('resources/read rejects unknown or missing URIs with JSON-RPC -32602', async () => {
    const tools = createNoteTools({ apiUrl: 'http://127.0.0.1:1', token: 'unused-token' });
    const unknown = (await handleRequest(
      {
        jsonrpc: '2.0',
        id: 33,
        method: 'resources/read',
        params: { uri: 'studydesk://missing' }
      },
      tools
    )) as { error?: { code: number; message: string } };
    expect(unknown.error?.code).toBe(-32602);
    expect(unknown.error?.message).toContain('studydesk://missing');
    expect(unknown.error?.message).toContain(STUDYDESK_GUIDE_URI);

    const missingUri = (await handleRequest(
      { jsonrpc: '2.0', id: 34, method: 'resources/read', params: {} },
      tools
    )) as { error?: { code: number; message: string } };
    expect(missingUri.error?.code).toBe(-32602);
    expect(missingUri.error?.message).toContain('params.uri');

    const stillAlive = await handleRequest({ jsonrpc: '2.0', id: 35, method: 'tools/list' }, tools);
    expect(stillAlive).toMatchObject({ result: { tools: expect.any(Array) } });
  });

  it('get_task_coverage calls GET /api/tasks/:id/coverage and normalizes ranges, gaps and suggestions', async () => {
    const api = await startStubApi();
    const tools = createNoteTools({ apiUrl: api.url, token: FAKE_TOKEN });
    const result = await callTool(tools, 'get_task_coverage', { task_id: 'task-1' });
    expect(result.isError).toBeUndefined();
    expect(api.requests.at(-1)).toMatchObject({
      method: 'GET',
      url: '/api/tasks/task-1/coverage',
      token: FAKE_TOKEN
    });
    const data = parseToolJson(result);
    expect(data).toMatchObject({
      ok: true,
      taskId: 'task-1',
      coverageRatio: 0.7,
      coveragePercent: 70,
      coveredRanges: [
        [0, 30],
        [42, 60]
      ],
      gaps: [
        {
          id: 'gap-30000-42000',
          startSeconds: 30,
          endSeconds: 42,
          durationSeconds: 12,
          leadInSeconds: 28
        }
      ],
      suggestedRanges: [
        {
          gapId: 'gap-30000-42000',
          startSeconds: 28,
          endSeconds: 42,
          gapStartSeconds: 30,
          gapEndSeconds: 42,
          durationSeconds: 12
        }
      ]
    });
  });

  it('get_task_coverage preserves null coverage when total duration is unknown and validates task_id', async () => {
    const api = await startStubApi();
    const tools = createNoteTools({ apiUrl: api.url, token: FAKE_TOKEN });
    const unknown = await callTool(tools, 'get_task_coverage', { task_id: 'unknown-duration' });
    expect(unknown.isError).toBeUndefined();
    expect(parseToolJson(unknown)).toMatchObject({
      ok: true,
      coverageRatio: null,
      coveragePercent: null,
      coveredRanges: [],
      gaps: [],
      suggestedRanges: []
    });
    const before = api.requests.length;
    const missing = await callTool(tools, 'get_task_coverage', { task_id: '   ' });
    expect(missing.isError).toBe(true);
    expect(parseToolJson(missing).error).toContain('task_id');
    expect(api.requests.length).toBe(before);
  });

  it('get_task_coverage degrades to a structured 404 error when the route is not mounted', async () => {
    const api = await startStubApi();
    const tools = createNoteTools({ apiUrl: api.url, token: FAKE_TOKEN });
    api.setUnavailable(true);
    const failed = await callTool(tools, 'get_task_coverage', { task_id: 'task-1' });
    expect(failed.isError).toBe(true);
    const structured = failed.structuredContent;
    expect(structured).toMatchObject({
      ok: false,
      status: 404,
      code: 'FEATURE_ROUTE_UNAVAILABLE'
    });
    expect(String(structured?.error)).toContain('/api/tasks/task-1/coverage');
    expect(parseToolJson(failed)).toMatchObject({
      ok: false,
      status: 404,
      code: 'FEATURE_ROUTE_UNAVAILABLE'
    });
    // The MCP server must keep serving other tools after a graceful 404.
    api.setUnavailable(false);
    const recovered = await callTool(tools, 'get_task_coverage', { task_id: 'task-1' });
    expect(recovered.isError).toBeUndefined();
    expect(parseToolJson(recovered)).toMatchObject({ ok: true, coveragePercent: 70 });
  });

  it('get_flashcards_summary reads /api/flashcards/summary without syncing by default', async () => {
    const api = await startStubApi();
    const tools = createNoteTools({ apiUrl: api.url, token: FAKE_TOKEN });
    const result = await callTool(tools, 'get_flashcards_summary', {});
    expect(result.isError).toBeUndefined();
    expect(api.requests).toHaveLength(1);
    expect(api.requests[0]).toMatchObject({
      method: 'GET',
      url: '/api/flashcards/summary',
      token: FAKE_TOKEN
    });
    const data = parseToolJson(result);
    expect(data).toMatchObject({
      ok: true,
      synced: false,
      summary: {
        total: 3,
        dueToday: 2,
        newCards: 1,
        mastered: 1,
        decks: [{ deck: '数据结构/二叉树', total: 3, due: 2, newCount: 1 }]
      }
    });
    expect(data).not.toHaveProperty('sync');
  });

  it('get_flashcards_summary sync=true calls POST sync before GET summary', async () => {
    const api = await startStubApi();
    const tools = createNoteTools({ apiUrl: api.url, token: FAKE_TOKEN });
    const result = await callTool(tools, 'get_flashcards_summary', { sync: true });
    expect(result.isError).toBeUndefined();
    expect(api.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      'POST /api/flashcards/sync',
      'GET /api/flashcards/summary'
    ]);
    expect(api.requests[0]?.body).toEqual({});
    const data = parseToolJson(result);
    expect(data).toMatchObject({
      ok: true,
      synced: true,
      sync: { ok: true, vaultRoot: '/tmp/studydesk-vault' },
      summary: { total: 3, dueToday: 2 }
    });
  });

  it('list_due_flashcards forwards deck/limit/include_new query params and returns card source anchors', async () => {
    const api = await startStubApi();
    const tools = createNoteTools({ apiUrl: api.url, token: FAKE_TOKEN });
    const result = await callTool(tools, 'list_due_flashcards', {
      deck: '数据结构/二叉树',
      limit: 5,
      include_new: false
    });
    expect(result.isError).toBeUndefined();
    const request = api.requests.at(-1);
    expect(request?.method).toBe('GET');
    expect(request?.token).toBe(FAKE_TOKEN);
    const url = new URL(request?.url ?? '/', 'http://127.0.0.1');
    expect(url.pathname).toBe('/api/flashcards/due');
    expect(url.searchParams.get('deck')).toBe('数据结构/二叉树');
    expect(url.searchParams.get('limit')).toBe('5');
    expect(url.searchParams.get('includeNew')).toBe('false');
    const data = parseToolJson(result);
    expect(data).toMatchObject({
      ok: true,
      synced: false,
      total: 1,
      cards: [
        {
          id: 'fc-0001',
          deck: '数据结构/二叉树',
          front: '前序遍历是？',
          back: '根左右',
          sourceRelPath: 'notes/数据结构/二叉树.md',
          sourceLine: 12,
          anchorSeconds: 26
        }
      ]
    });
  });

  it('list_due_flashcards sync=true syncs first and defaults includeNew=true', async () => {
    const api = await startStubApi();
    const tools = createNoteTools({ apiUrl: api.url, token: FAKE_TOKEN });
    const result = await callTool(tools, 'list_due_flashcards', { sync: true, limit: 2 });
    expect(result.isError).toBeUndefined();
    expect(api.requests.map((request) => `${request.method} ${request.url.split('?')[0]}`)).toEqual(
      ['POST /api/flashcards/sync', 'GET /api/flashcards/due']
    );
    expect(api.requests[0]?.body).toEqual({});
    const dueUrl = new URL(api.requests[1]?.url ?? '/', 'http://127.0.0.1');
    expect(dueUrl.searchParams.get('includeNew')).toBe('true');
    expect(dueUrl.searchParams.get('limit')).toBe('2');
    expect(dueUrl.searchParams.get('deck')).toBeNull();
    expect(parseToolJson(result)).toMatchObject({ ok: true, synced: true, total: 1 });
  });

  it('list_due_flashcards and get_flashcards_summary return structured 404 errors in demo-like backends', async () => {
    const api = await startStubApi();
    const tools = createNoteTools({ apiUrl: api.url, token: FAKE_TOKEN });
    api.setUnavailable(true);
    const due = await callTool(tools, 'list_due_flashcards', {});
    expect(due.isError).toBe(true);
    expect(due.structuredContent).toMatchObject({
      ok: false,
      status: 404,
      code: 'FEATURE_ROUTE_UNAVAILABLE'
    });
    expect(String(due.structuredContent?.error)).toContain('/api/flashcards/due');
    const summary = await callTool(tools, 'get_flashcards_summary', { sync: true });
    expect(summary.isError).toBe(true);
    expect(summary.structuredContent).toMatchObject({
      ok: false,
      status: 404,
      code: 'FEATURE_ROUTE_UNAVAILABLE'
    });
    expect(String(summary.structuredContent?.error)).toContain('/api/flashcards/sync');
    api.setUnavailable(false);
    const ok = await callTool(tools, 'list_due_flashcards', {});
    expect(ok.isError).toBeUndefined();
  });

  it('export_anki_tsv returns raw Anki TSV plus cardCount and forwards query params', async () => {
    const api = await startStubApi();
    const tools = createNoteTools({ apiUrl: api.url, token: FAKE_TOKEN });
    const result = await callTool(tools, 'export_anki_tsv', {
      deck: '数据结构',
      include_source_anchor: false
    });
    expect(result.isError).toBeUndefined();
    const request = api.requests.at(-1);
    expect(request?.method).toBe('GET');
    const url = new URL(request?.url ?? '/', 'http://127.0.0.1');
    expect(url.pathname).toBe('/api/flashcards/export/anki');
    expect(url.searchParams.get('deck')).toBe('数据结构');
    expect(url.searchParams.get('includeSourceAnchor')).toBe('false');
    const data = parseToolJson(result);
    expect(data).toMatchObject({
      ok: true,
      deck: '数据结构',
      includeSourceAnchor: false,
      cardCount: 2
    });
    expect(String(data.tsv).startsWith('#separator:Tab\n')).toBe(true);
    expect(String(data.tsv)).toContain('前序遍历是？\t根左右');
  });

  it('export_anki_tsv defaults includeSourceAnchor=true and counts quoted multi-line cards correctly', async () => {
    const api = await startStubApi();
    const tools = createNoteTools({ apiUrl: api.url, token: FAKE_TOKEN });
    const result = await callTool(tools, 'export_anki_tsv', { deck: 'quoted' });
    expect(result.isError).toBeUndefined();
    const url = new URL(api.requests.at(-1)?.url ?? '/', 'http://127.0.0.1');
    expect(url.searchParams.get('includeSourceAnchor')).toBe('true');
    expect(parseToolJson(result)).toMatchObject({
      ok: true,
      deck: 'quoted',
      includeSourceAnchor: true,
      cardCount: 2
    });
  });

  it('export_anki_tsv degrades to a structured 404 error without crashing the server', async () => {
    const api = await startStubApi();
    const tools = createNoteTools({ apiUrl: api.url, token: FAKE_TOKEN });
    api.setUnavailable(true);
    const failed = await callTool(tools, 'export_anki_tsv', {});
    expect(failed.isError).toBe(true);
    expect(failed.structuredContent).toMatchObject({
      ok: false,
      status: 404,
      code: 'FEATURE_ROUTE_UNAVAILABLE'
    });
    expect(String(failed.structuredContent?.error)).toContain('/api/flashcards/export/anki');
    const list = await handleRequest({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, tools);
    expect(list).toMatchObject({ result: { tools: expect.any(Array) } });
  });

  it('updates tool descriptions for FTS5/CJK/PDF knowledge search and content-addressed segment_id', async () => {
    const tools = createNoteTools({ apiUrl: 'http://127.0.0.1:1', token: 'unused-token' });
    const list = (await handleRequest({ jsonrpc: '2.0', id: 4, method: 'tools/list' }, tools)) as {
      result: { tools: Array<{ name: string; description: string }> };
    };
    const byName = new Map(list.result.tools.map((tool) => [tool.name, tool.description]));
    const kb = byName.get('search_knowledge_base') ?? '';
    expect(kb).toContain('FTS5');
    expect(kb).toContain('bigram/trigram');
    expect(kb).toContain('PDF/PPT');
    expect(kb).toContain('docId');
    expect(kb).toContain('page');
    expect(kb).toContain('anchorSeconds');
    expect(kb).toContain('matchedTerms');
    const transcript = byName.get('get_transcript') ?? '';
    expect(transcript).toContain('内容寻址');
    expect(transcript).toContain('不可变稳定标识');
    expect(transcript).toContain('前插新句不会漂移');
    expect(transcript).not.toContain('卡内序号');
    const evidence = byName.get('record_evidence') ?? '';
    expect(evidence).toContain('segment_id');
    expect(evidence).toContain('内容寻址');
    expect(evidence).not.toContain('cardId+卡内序号');
  });
});

describe('scripts/mcp.mjs v0.7.5 CLI', () => {
  it('--print-config codex prints TOML with absolute node path and never leaks tokens', () => {
    const root = makeTempRoot();
    const userData = path.join(root, 'userdata');
    const result = runMcpCli(['--print-config', 'codex'], {
      STUDYDESK_USER_DATA: userData,
      STUDYDESK_TOKEN: FAKE_TOKEN,
      STUDYDESK_DEMO_DIR: path.join(root, 'demo')
    });
    expect(result.status, String(result.stderr)).toBe(0);
    expect(result.stdout).toContain('[mcp_servers.studydesk]');
    expect(result.stdout).toContain(`command = ${JSON.stringify(process.execPath)}`);
    expect(result.stdout).toContain('args = [');
    expect(result.stdout).toContain('STUDYDESK_USER_DATA');
    expect(result.stdout).toContain(userData);
    expect(result.stdout).not.toContain(FAKE_TOKEN);
    expect(`${result.stdout}${result.stderr}`).not.toMatch(/STUDYDESK_TOKEN|receiverToken/i);
  });

  it('--print-config claude prints mcpServers JSON without tokens', () => {
    const root = makeTempRoot();
    const userData = path.join(root, 'userdata');
    const result = runMcpCli(['--print-config', 'claude'], {
      STUDYDESK_USER_DATA: userData,
      STUDYDESK_TOKEN: FAKE_TOKEN
    });
    expect(result.status, String(result.stderr)).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      mcpServers: {
        studiedesk: { command: string; args: string[]; env?: Record<string, string> };
      };
    };
    expect(parsed.mcpServers.studiedesk.command).toBe(process.execPath);
    expect(parsed.mcpServers.studiedesk.args[0]).toMatch(/scripts[/\\]mcp\.mjs$/);
    expect(parsed.mcpServers.studiedesk.env).toEqual({ STUDYDESK_USER_DATA: userData });
    expect(result.stdout).not.toContain(FAKE_TOKEN);
    expect(result.stdout).not.toMatch(/STUDYDESK_TOKEN|receiverToken/i);
  });

  it('--print-config cursor supports --demo and stays token-free', () => {
    const root = makeTempRoot();
    const userData = path.join(root, 'userdata');
    const demoDir = path.join(root, 'demo');
    const result = runMcpCli(['--print-config', 'cursor', '--demo'], {
      STUDYDESK_USER_DATA: userData,
      STUDYDESK_TOKEN: FAKE_TOKEN,
      STUDYDESK_DEMO_DIR: demoDir
    });
    expect(result.status, String(result.stderr)).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      mcpServers: {
        studiedesk: { command: string; args: string[]; env?: Record<string, string> };
      };
    };
    expect(parsed.mcpServers.studiedesk.args).toContain('--demo');
    expect(parsed.mcpServers.studiedesk.env).toEqual({
      STUDYDESK_USER_DATA: userData,
      STUDYDESK_DEMO_DIR: demoDir
    });
    expect(result.stdout).not.toContain(FAKE_TOKEN);
    expect(result.stdout).not.toMatch(/STUDYDESK_TOKEN|receiverToken/i);
  });

  it('--print-config defaults to generic mcpServers JSON and rejects unknown clients', () => {
    const root = makeTempRoot();
    const generic = runMcpCli(['--print-config'], {
      STUDYDESK_USER_DATA: path.join(root, 'userdata')
    });
    expect(generic.status, String(generic.stderr)).toBe(0);
    expect(JSON.parse(generic.stdout)).toHaveProperty('mcpServers.studiedesk');
    const unknown = runMcpCli(['--print-config', 'vim'], {
      STUDYDESK_USER_DATA: path.join(root, 'userdata')
    });
    expect(unknown.status).not.toBe(0);
    expect(`${unknown.stdout}${unknown.stderr}`).toContain('未知的客户端类型');
  });

  it('--check prints a one-line human hint and exits non-zero when StudyDesk is not listening', async () => {
    const root = makeTempRoot();
    const userData = path.join(root, 'userdata');
    fs.mkdirSync(userData, { recursive: true });
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()));
    const deadPort = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    fs.writeFileSync(
      path.join(userData, 'config.json'),
      JSON.stringify({
        receiverToken: FAKE_TOKEN,
        receiverUrl: `http://127.0.0.1:${deadPort}`
      }),
      'utf8'
    );
    const result = runMcpCli(['--check'], { STUDYDESK_USER_DATA: userData });
    expect(result.status).not.toBe(0);
    const output = `${result.stdout}${result.stderr}`;
    expect(output).toContain(
      '未检测到 StudyDesk 桌面应用在运行，请先打开 StudyDesk.app，或加 --demo 启动演示模式自检'
    );
    expect(output).not.toContain(FAKE_TOKEN);
  });

  it('--demo --check exits 0 and detects all 53 core tools with isolated demo storage', () => {
    const root = makeTempRoot('studydesk-v075-mcp-demo-');
    const userData = path.join(root, 'userdata');
    const demoDir = path.join(root, 'demo');
    const result = runMcpCli(['--demo', '--check'], {
      STUDYDESK_USER_DATA: userData,
      STUDYDESK_DEMO_DIR: demoDir
    });
    const output = `${result.stdout}${result.stderr}`;
    expect(result.status, output.slice(-2000)).toBe(0);
    expect(output).toContain('MCP 工具：56 个');
    expect(output).toContain('MCP 工具：56 个（全部带 annotations）');
    expect(output).toContain('MCP 资源：studydesk://guide');
    for (const name of NEW_TOOLS) expect(output).toContain(name);
    expect(output).toContain('结论：可连接');
    expect(fs.existsSync(path.join(demoDir, 'store', 'studydesk.db'))).toBe(true);
  }, 240_000);
});
