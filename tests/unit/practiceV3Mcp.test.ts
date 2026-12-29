import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM practice MCP tools module has no TypeScript declarations.
import * as practiceMcp from '../../scripts/practice-mcp-tools.mjs';

interface PracticeTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, boolean>;
}

type RequestJson = (
  method: string,
  route: string,
  body?: Record<string, unknown>
) => Promise<Record<string, unknown>>;

interface McpToolResult {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content: Array<{ type: string; text?: string }>;
}

interface RecordedRequest {
  method: string;
  pathname: string;
  query: Record<string, string>;
  rawUrl: string;
  token: string | undefined;
  body: Record<string, unknown> | null;
}

interface StubResponse {
  status?: number;
  body: Record<string, unknown>;
}

interface StubApi {
  url: string;
  requests: RecordedRequest[];
  respond: (handler: (request: RecordedRequest) => StubResponse) => void;
}

const { PRACTICE_MCP_TOOLS, PRACTICE_MCP_GUIDE_SECTION, handlePracticeMcpTool, isPracticeMcpTool } =
  practiceMcp as unknown as {
    PRACTICE_MCP_TOOLS: PracticeTool[];
    PRACTICE_MCP_GUIDE_SECTION: string;
    handlePracticeMcpTool: (
      name: string,
      args: Record<string, unknown>,
      context: { requestJson?: RequestJson }
    ) => Promise<McpToolResult>;
    isPracticeMcpTool: (name: unknown) => boolean;
  };

const TEST_TOKEN = 'practice-v3-test-token';
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const TINY_PNG = Buffer.from(TINY_PNG_BASE64, 'base64');
const TINY_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01
]);
const TINY_WEBP = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x1a, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP', 'ascii'),
  Buffer.from('VP8 ', 'ascii')
]);

const EXPECTED_TOOL_NAMES = [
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
  'practice_manage_organization'
];

const EXPECTED_ANNOTATIONS: Record<string, Record<string, boolean>> = {
  practice_overview: {
    readOnlyHint: true,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: false
  },
  practice_upload_image: {
    readOnlyHint: false,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: false
  },
  practice_save_questions: {
    readOnlyHint: false,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: false
  },
  practice_find_questions: {
    readOnlyHint: true,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: false
  },
  practice_get_question_context: {
    readOnlyHint: true,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: false
  },
  practice_get_paper: {
    readOnlyHint: true,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: false
  },
  practice_get_grading_queue: {
    readOnlyHint: true,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: false
  },
  practice_record_results: {
    readOnlyHint: false,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: false
  },
  practice_correct_attempt: {
    readOnlyHint: false,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: false
  },
  practice_list_issues: {
    readOnlyHint: true,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: false
  },
  practice_manage_issue: {
    readOnlyHint: false,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: false
  },
  practice_get_blackboard: {
    readOnlyHint: true,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: false
  },
  practice_manage_blackboard: {
    readOnlyHint: false,
    idempotentHint: true,
    destructiveHint: true,
    openWorldHint: false
  },
  practice_manage_organization: {
    readOnlyHint: false,
    idempotentHint: true,
    destructiveHint: true,
    openWorldHint: false
  }
};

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

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function makeTempDir(prefix = 'studydesk-practice-v3-mcp-'): string {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return tmpRoot;
}

async function startStubApi(): Promise<StubApi> {
  const requests: RecordedRequest[] = [];
  let responder: ((request: RecordedRequest) => StubResponse) | null = null;
  const localServer = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const query: Record<string, string> = {};
      for (const [key, value] of url.searchParams) query[key] = value;
      const recorded: RecordedRequest = {
        method: req.method ?? 'GET',
        pathname: url.pathname,
        query,
        rawUrl: req.url ?? '/',
        token: req.headers['x-studydesk-token'] as string | undefined,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : null
      };
      requests.push(recorded);
      const response = responder
        ? responder(recorded)
        : { body: { ok: true, route: recorded.pathname, echo: recorded.body } };
      res.statusCode = response.status ?? 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(response.body));
    })();
  });
  server = localServer;
  await new Promise<void>((resolve) => localServer.listen(0, '127.0.0.1', () => resolve()));
  const port = (localServer.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    respond: (handler) => {
      responder = handler;
    }
  };
}

function makeRequestJson(apiUrl: string): RequestJson {
  return async (method, route, body) => {
    const response = await fetch(`${apiUrl}${route}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        'x-studydesk-token': TEST_TOKEN
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await response.text();
    let data: Record<string, unknown>;
    try {
      data = asRecord(JSON.parse(text));
    } catch {
      data = { raw: text };
    }
    if (!response.ok || data.ok === false) {
      const error = new Error(
        typeof data.error === 'string' ? data.error : `StudyDesk 返回 HTTP ${response.status}`
      ) as Error & { status?: number; code?: string; payload?: Record<string, unknown> };
      error.status = response.status;
      error.payload = data;
      if (typeof data.code === 'string') error.code = data.code;
      throw error;
    }
    return data;
  };
}

async function callTool(
  api: StubApi,
  name: string,
  args: Record<string, unknown> = {}
): Promise<McpToolResult> {
  return handlePracticeMcpTool(name, args, { requestJson: makeRequestJson(api.url) });
}

function parseResultText(result: McpToolResult): Record<string, unknown> {
  const text = result.content.find((item) => item.type === 'text')?.text ?? '{}';
  return asRecord(JSON.parse(text));
}

function expectToolError(result: McpToolResult, ...contains: string[]): Record<string, unknown> {
  expect(result.isError).toBe(true);
  const data = result.structuredContent ?? parseResultText(result);
  expect(data.ok).toBe(false);
  const message = String(data.error ?? '');
  for (const part of contains) expect(message).toContain(part);
  expect(parseResultText(result)).toEqual(data);
  return data;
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
    for (const entry of node.type) {
      expect(JSON_SCHEMA_TYPES.has(String(entry)), `${where}.type=${String(entry)}`).toBe(true);
    }
  } else if (node.properties === undefined && node.required === undefined) {
    expect(Boolean(node.anyOf || node.oneOf), `${where} 缺少 type/anyOf/oneOf`).toBe(true);
  }
  if (node.enum !== undefined) {
    expect(Array.isArray(node.enum), `${where}.enum`).toBe(true);
    expect((node.enum as unknown[]).length, `${where}.enum`).toBeGreaterThan(0);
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

function schemaOf(name: string): Record<string, unknown> {
  const tool = PRACTICE_MCP_TOOLS.find((entry) => entry.name === name);
  if (!tool) throw new Error(`missing tool ${name}`);
  return tool.inputSchema;
}

function propsOf(name: string): Record<string, unknown> {
  return asRecord(schemaOf(name).properties);
}

describe('practice V3 MCP catalog and guide', () => {
  it('exports exactly the 14 contract tools with valid bilingual schemas', () => {
    expect(PRACTICE_MCP_TOOLS).toHaveLength(14);
    expect(PRACTICE_MCP_TOOLS.map((tool) => tool.name)).toEqual(EXPECTED_TOOL_NAMES);
    expect(new Set(PRACTICE_MCP_TOOLS.map((tool) => tool.name)).size).toBe(14);
    for (const tool of PRACTICE_MCP_TOOLS) {
      expect(tool.description.length, `${tool.name} description`).toBeGreaterThan(40);
      expect(tool.description, `${tool.name} 中文描述`).toMatch(/[\u4e00-\u9fff]/);
      expect(tool.description, `${tool.name} 英文描述`).toContain('English:');
      expectValidJsonSchema(tool.inputSchema, `${tool.name}.inputSchema`);
      expect(tool.inputSchema.type, `${tool.name}.type`).toBe('object');
      expect(tool.inputSchema.additionalProperties, `${tool.name}.additionalProperties`).toBe(
        false
      );
      const properties = asRecord(tool.inputSchema.properties);
      for (const [key, value] of Object.entries(properties)) {
        const property = asRecord(value);
        expect(typeof property.description, `${tool.name}.${key} description`).toBe('string');
        expect(
          String(property.description).length,
          `${tool.name}.${key} description`
        ).toBeGreaterThan(0);
      }
      const required = schemaOf(tool.name).required;
      if (required !== undefined) {
        expect(Array.isArray(required), `${tool.name}.required`).toBe(true);
        for (const key of required as unknown[]) {
          expect(properties, `${tool.name}.required ${String(key)}`).toHaveProperty(String(key));
        }
      }
    }
    for (const name of EXPECTED_TOOL_NAMES) expect(isPracticeMcpTool(name)).toBe(true);
    for (const name of ['practice_analytics', 'practice', '', null, 42, 'list_notes']) {
      expect(isPracticeMcpTool(name)).toBe(false);
    }
  });

  it('declares the exact ToolAnnotations matrix for all 14 tools', () => {
    for (const tool of PRACTICE_MCP_TOOLS) {
      expect(tool.annotations, tool.name).toEqual(EXPECTED_ANNOTATIONS[tool.name]);
      expect(Object.keys(tool.annotations).sort(), tool.name).toEqual([
        'destructiveHint',
        'idempotentHint',
        'openWorldHint',
        'readOnlyHint'
      ]);
      for (const value of Object.values(tool.annotations)) {
        expect(typeof value, tool.name).toBe('boolean');
      }
      expect(tool.annotations.openWorldHint, tool.name).toBe(false);
      expect(tool.annotations.idempotentHint, tool.name).toBe(true);
    }
  });

  it('encodes contract limits, enums, and conditional fields in schemas', () => {
    const overviewProps = propsOf('practice_overview');
    expect(asRecord(overviewProps.include_analytics).type).toBe('boolean');
    expect(asRecord(overviewProps.days)).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 365
    });

    const uploadSchema = schemaOf('practice_upload_image');
    expect(asRecord(uploadSchema.oneOf)).toBeTruthy();
    expect(Array.isArray(uploadSchema.oneOf)).toBe(true);
    expect(asRecord(propsOf('practice_upload_image').mime_type).enum).toEqual([
      'image/png',
      'image/jpeg',
      'image/webp'
    ]);

    const saveProps = propsOf('practice_save_questions');
    expect(saveProps).toHaveProperty('dry_run');
    expect(saveProps).toHaveProperty('operation_id');
    expect(asRecord(saveProps.questions)).toMatchObject({ minItems: 1, maxItems: 200 });

    expect(propsOf('practice_find_questions')).toMatchObject({
      subject: expect.anything(),
      module: expect.anything(),
      chapter: expect.anything(),
      topic: expect.anything(),
      type: expect.anything(),
      status: expect.anything(),
      tag: expect.anything(),
      mistakes: expect.anything(),
      study_set_id: expect.anything(),
      q: expect.anything(),
      page: expect.anything(),
      page_size: expect.anything()
    });
    expect(asRecord(propsOf('practice_get_question_context').question_ids).maxItems).toBe(20);
    expect(asRecord(propsOf('practice_get_paper').include_answers)).toMatchObject({
      type: 'boolean',
      default: false
    });
    expect(asRecord(propsOf('practice_record_results').results).maxItems).toBe(200);
    expect(schemaOf('practice_correct_attempt').required).toEqual([
      'paper_id',
      'question_id',
      'expected_result',
      'corrected_result',
      'reason'
    ]);
    expect(asRecord(propsOf('practice_list_issues').status).enum).toEqual([
      'pending',
      'answered',
      'resolved'
    ]);
    expect(asRecord(propsOf('practice_manage_issue').status).enum).toEqual([
      'pending',
      'answered',
      'resolved'
    ]);
    expect(asRecord(propsOf('practice_manage_blackboard').action).enum).toEqual([
      'create_batch',
      'update_batch',
      'archive_batch',
      'pin',
      'unpin',
      'resolve_cards',
      'clear_resolved',
      'reorder'
    ]);
    expect(asRecord(propsOf('practice_manage_organization').action).enum).toEqual([
      'list_tags',
      'save_tag',
      'list_study_sets',
      'save_study_set',
      'manage_review'
    ]);
  });

  it('PRACTICE_MCP_GUIDE_SECTION covers the full PDF/image -> issues -> blackboard workflow', () => {
    expect(PRACTICE_MCP_GUIDE_SECTION.length).toBeGreaterThan(500);
    for (const text of [
      'PDF',
      '图片',
      '批量',
      'dry_run: true',
      '反选',
      '批注',
      '灵活标签',
      '分类',
      '排序',
      '分批',
      '黑板',
      '易混对照',
      'PAPER_NOT_JUDGED',
      'expected_version',
      'operation_id',
      'practice_upload_image',
      'practice_save_questions',
      'practice_list_issues',
      'practice_manage_issue',
      'practice_manage_blackboard',
      'practice_manage_organization'
    ]) {
      expect(PRACTICE_MCP_GUIDE_SECTION).toContain(text);
    }
  });
});

describe('practice V3 read tools', () => {
  it('practice_overview reads overview and optionally merges sample-protected analytics with days', async () => {
    const api = await startStubApi();
    const analyticsPayload = {
      ok: true,
      sampleProtection: { minAttempts: 5, minQuestions: 3 },
      weaknesses: [{ tag: 'confused', attempts: 6, questions: 3 }],
      tags: [{ tag: 'confused', count: 4 }],
      subjects: [{ subject: '数学', count: 12 }]
    };
    api.respond((request) => {
      if (request.pathname === '/api/practice/v3/overview') {
        return { body: { ok: true, buckets: { due: 3, upcoming: 5 }, pendingGrading: 2 } };
      }
      if (request.pathname === '/api/practice/v3/analytics') {
        return { body: analyticsPayload };
      }
      return { status: 404, body: { ok: false, error: 'unexpected route' } };
    });

    const plain = await callTool(api, 'practice_overview');
    expect(plain.isError).toBeUndefined();
    expect(parseResultText(plain)).toEqual({
      ok: true,
      buckets: { due: 3, upcoming: 5 },
      pendingGrading: 2
    });
    expect(api.requests).toHaveLength(1);
    expect(api.requests[0]).toMatchObject({
      method: 'GET',
      pathname: '/api/practice/v3/overview',
      rawUrl: '/api/practice/v3/overview',
      token: TEST_TOKEN
    });

    api.requests.length = 0;
    const merged = await callTool(api, 'practice_overview', {
      include_analytics: true,
      days: 14
    });
    expect(merged.isError).toBeUndefined();
    const mergedData = parseResultText(merged);
    expect(mergedData.buckets).toEqual({ due: 3, upcoming: 5 });
    expect(mergedData.analytics).toEqual(analyticsPayload);
    expect(api.requests).toHaveLength(2);
    expect(api.requests[0]).toMatchObject({
      method: 'GET',
      rawUrl: '/api/practice/v3/overview'
    });
    expect(api.requests[1]).toMatchObject({
      method: 'GET',
      pathname: '/api/practice/v3/analytics'
    });
    const since = api.requests[1]?.query.since;
    expect(since).toBeTruthy();
    expect(Math.abs(Date.now() - 14 * 86_400_000 - Date.parse(since ?? ''))).toBeLessThan(10_000);
    expect(api.requests[1]?.query.days).toBeUndefined();

    api.requests.length = 0;
    const invalidDays = await callTool(api, 'practice_overview', { days: 366 });
    expectToolError(invalidDays, 'days');
    const invalidFlag = await callTool(api, 'practice_overview', { include_analytics: 'yes' });
    expectToolError(invalidFlag, 'include_analytics');
    expect(api.requests).toHaveLength(0);
  });

  it('practice_find_questions maps every query filter and pagination field', async () => {
    const api = await startStubApi();
    api.respond(() => ({
      body: {
        ok: true,
        questions: [{ id: 1, stem: '贝叶斯公式' }],
        total: 1,
        page: 2,
        pageSize: 50
      }
    }));

    const result = await callTool(api, 'practice_find_questions', {
      subject: '概率论',
      module: '随机变量',
      chapter: '条件概率',
      topic: '贝叶斯',
      type: 'single',
      status: 'reviewed',
      tag: 'confused',
      mistakes: true,
      study_set_id: 7,
      q: '条件',
      page: 2,
      page_size: 50
    });
    expect(result.isError).toBeUndefined();
    expect(parseResultText(result)).toMatchObject({
      ok: true,
      total: 1,
      page: 2,
      pageSize: 50
    });
    expect(api.requests[0]).toMatchObject({
      method: 'GET',
      pathname: '/api/practice/v3/questions',
      token: TEST_TOKEN
    });
    expect(api.requests[0]?.query).toEqual({
      subject: '概率论',
      module: '随机变量',
      chapter: '条件概率',
      topic: '贝叶斯',
      type: 'single',
      status: 'reviewed',
      tag: 'confused',
      mistakes: '1',
      studySetId: '7',
      q: '条件',
      page: '2',
      pageSize: '50'
    });

    api.requests.length = 0;
    await callTool(api, 'practice_find_questions', { mistakes: false, page: 1 });
    expect(api.requests[0]?.query).toEqual({ page: '1' });

    api.requests.length = 0;
    expectToolError(
      await callTool(api, 'practice_find_questions', { page_size: 201 }),
      'page_size'
    );
    expectToolError(await callTool(api, 'practice_find_questions', { status: 'draft' }), 'status');
    expectToolError(await callTool(api, 'practice_find_questions', { type: 'judge' }), 'type');
    expect(api.requests).toHaveLength(0);
  });

  it('practice_get_question_context accepts single or batch ids and enforces the 20-question cap', async () => {
    const api = await startStubApi();
    api.respond((request) => ({
      body: { ok: true, contexts: [], echo: request.body }
    }));

    const single = await callTool(api, 'practice_get_question_context', { question_id: 5 });
    expect(single.isError).toBeUndefined();
    expect(api.requests[0]).toMatchObject({
      method: 'POST',
      pathname: '/api/practice/v3/questions/context',
      body: { questionIds: ['5'] }
    });

    api.requests.length = 0;
    const batch = await callTool(api, 'practice_get_question_context', {
      question_ids: [1, 2, 2, 3],
      attempt_limit: 5
    });
    expect(batch.isError).toBeUndefined();
    expect(api.requests[0]?.body).toEqual({ questionIds: ['1', '2', '3'], attemptLimit: 5 });

    api.requests.length = 0;
    const combined = await callTool(api, 'practice_get_question_context', {
      question_id: 1,
      question_ids: [1, 2]
    });
    expect(combined.isError).toBeUndefined();
    expect(api.requests[0]?.body).toEqual({ questionIds: ['1', '2'] });

    api.requests.length = 0;
    const tooMany = Array.from({ length: 21 }, (_, index) => index + 1);
    expectToolError(
      await callTool(api, 'practice_get_question_context', { question_ids: tooMany }),
      '最多 20'
    );
    expectToolError(await callTool(api, 'practice_get_question_context', {}), 'question_id');
    expect(api.requests).toHaveLength(0);
  });

  it('practice_get_paper defaults to includeAnswers=0 and forwards includeAnswers=1 on request', async () => {
    const api = await startStubApi();
    api.respond(() => ({ body: { ok: true, paper: { id: 12, judged: true } } }));

    const plain = await callTool(api, 'practice_get_paper', { paper_id: 12 });
    expect(plain.isError).toBeUndefined();
    expect(api.requests[0]).toMatchObject({
      method: 'GET',
      pathname: '/api/practice/v3/papers/12',
      query: {}
    });

    api.requests.length = 0;
    const withAnswers = await callTool(api, 'practice_get_paper', {
      paper_id: 'paper-9',
      include_answers: true
    });
    expect(withAnswers.isError).toBeUndefined();
    expect(api.requests[0]).toMatchObject({
      method: 'GET',
      pathname: '/api/practice/v3/papers/paper-9',
      query: { includeAnswers: '1' }
    });

    api.requests.length = 0;
    await callTool(api, 'practice_get_paper', { paper_id: 12, include_answers: false });
    expect(api.requests[0]?.query).toEqual({ includeAnswers: '0' });
    api.requests.length = 0;
    expectToolError(await callTool(api, 'practice_get_paper', {}), 'paper_id');
    expect(api.requests).toHaveLength(0);
  });

  it('practice_get_grading_queue and practice_get_blackboard issue read-only GET requests', async () => {
    const api = await startStubApi();
    api.respond((request) => ({
      body: { ok: true, route: request.pathname, items: [] }
    }));

    const queue = await callTool(api, 'practice_get_grading_queue');
    expect(queue.isError).toBeUndefined();
    expect(parseResultText(queue)).toMatchObject({
      ok: true,
      route: '/api/practice/v3/grading-queue'
    });
    expect(api.requests[0]).toMatchObject({
      method: 'GET',
      pathname: '/api/practice/v3/grading-queue',
      body: null
    });

    api.requests.length = 0;
    const board = await callTool(api, 'practice_get_blackboard', { batch_id: 'batch-2' });
    expect(board.isError).toBeUndefined();
    expect(parseResultText(board)).toMatchObject({
      ok: true,
      route: '/api/practice/v3/blackboard'
    });
    expect(api.requests[0]).toMatchObject({
      method: 'GET',
      pathname: '/api/practice/v3/blackboard',
      query: { batchId: 'batch-2' },
      body: null
    });
  });

  it('practice_list_issues maps filters and pagination', async () => {
    const api = await startStubApi();
    api.respond(() => ({
      body: { ok: true, issues: [{ id: 21, status: 'pending', studyContext: {} }], total: 1 }
    }));

    const result = await callTool(api, 'practice_list_issues', {
      status: 'pending',
      subject: '数学',
      tag: 'no_idea',
      paper_id: 8,
      question_id: 9,
      has_note: false,
      page: 1,
      page_size: 30
    });
    expect(result.isError).toBeUndefined();
    expect(api.requests[0]).toMatchObject({
      method: 'GET',
      pathname: '/api/practice/v3/issues'
    });
    expect(api.requests[0]?.query).toEqual({
      status: 'pending',
      subject: '数学',
      tag: 'no_idea',
      paperId: '8',
      questionId: '9',
      hasNote: '0',
      page: '1',
      pageSize: '30'
    });

    api.requests.length = 0;
    expectToolError(await callTool(api, 'practice_list_issues', { status: 'closed' }), 'status');
    expect(api.requests).toHaveLength(0);
  });
});

describe('practice V3 paper grading and corrections', () => {
  it('practice_get_paper fully passes through a 403 PAPER_NOT_JUDGED payload', async () => {
    const api = await startStubApi();
    api.respond((request) => {
      if (request.pathname === '/api/practice/v3/papers/9') {
        return {
          status: 403,
          body: {
            ok: false,
            code: 'PAPER_NOT_JUDGED',
            error: '试卷尚未交卷，禁止返回答案与解析',
            judged: false,
            paperId: 9,
            detail: { includeAnswers: 1 }
          }
        };
      }
      return { status: 404, body: { ok: false, error: 'unexpected route' } };
    });

    const result = await callTool(api, 'practice_get_paper', {
      paper_id: 9,
      include_answers: true
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      ok: false,
      code: 'PAPER_NOT_JUDGED',
      status: 403,
      error: '试卷尚未交卷，禁止返回答案与解析',
      judged: false,
      paperId: 9,
      detail: { includeAnswers: 1 }
    });
    expect(parseResultText(result)).toEqual(result.structuredContent);
    expect(api.requests[0]).toMatchObject({
      method: 'GET',
      pathname: '/api/practice/v3/papers/9',
      query: { includeAnswers: '1' }
    });
  });

  it('practice_record_results maps batch verdicts and rejects attempts to overwrite answers', async () => {
    const api = await startStubApi();
    api.respond((request) => ({
      body: { ok: true, paperId: 4, recorded: 2, echo: request.body }
    }));

    const result = await callTool(api, 'practice_record_results', {
      paper_id: 4,
      operation_id: 'op-res-1',
      results: [
        { question_id: 1, effective_verdict: 'correct', grading_comment: '步骤完整' },
        { question_id: 2, effective_verdict: 'partial' }
      ]
    });
    expect(result.isError).toBeUndefined();
    expect(api.requests[0]).toMatchObject({
      method: 'POST',
      pathname: '/api/practice/v3/papers/4/results',
      body: {
        operationId: 'op-res-1',
        results: [
          { questionId: '1', result: 'correct', comment: '步骤完整' },
          { questionId: '2', result: 'partial' }
        ]
      }
    });

    api.requests.length = 0;
    expectToolError(
      await callTool(api, 'practice_record_results', {
        paper_id: 4,
        results: [
          {
            question_id: 1,
            effective_verdict: 'correct',
            user_answer: 'A',
            auto_verdict: 'incorrect'
          }
        ]
      }),
      '不支持字段 user_answer'
    );
    expectToolError(
      await callTool(api, 'practice_record_results', {
        paper_id: 4,
        results: [
          { question_id: 1, effective_verdict: 'correct' },
          { question_id: 1, effective_verdict: 'incorrect' }
        ]
      }),
      '重复'
    );
    expectToolError(
      await callTool(api, 'practice_record_results', {
        paper_id: 4,
        results: Array.from({ length: 201 }, (_, index) => ({
          question_id: index + 1,
          effective_verdict: 'correct'
        }))
      }),
      '最多 200'
    );
    expectToolError(
      await callTool(api, 'practice_record_results', {
        paper_id: 4,
        results: [{ question_id: 1, effective_verdict: 'pending' }]
      }),
      'effective_verdict'
    );
    expectToolError(
      await callTool(api, 'practice_record_results', {
        paper_id: 4,
        results: [{ question_id: 1, effective_verdict: 'skipped' }]
      }),
      'effective_verdict'
    );
    expect(api.requests).toHaveLength(0);
  });

  it('practice_correct_attempt posts append-only corrections with operator metadata', async () => {
    const api = await startStubApi();
    api.respond((request) => ({
      body: { ok: true, paperId: 5, correction: { questionId: 7 }, echo: request.body }
    }));

    const result = await callTool(api, 'practice_correct_attempt', {
      paper_id: 5,
      question_id: 7,
      expected_result: 'partial',
      corrected_result: 'correct',
      reason: '第 2 步推导也正确',
      operation_id: 'op-corr-1'
    });
    expect(result.isError).toBeUndefined();
    expect(api.requests[0]).toMatchObject({
      method: 'POST',
      pathname: '/api/practice/v3/papers/5/corrections',
      body: {
        questionId: '7',
        expectedResult: 'partial',
        correctedResult: 'correct',
        reason: '第 2 步推导也正确',
        operator: 'agent',
        operationId: 'op-corr-1'
      }
    });

    api.requests.length = 0;
    const withoutRevision = await callTool(api, 'practice_correct_attempt', {
      paper_id: 5,
      question_id: 8,
      expected_result: 'incorrect',
      corrected_result: 'correct',
      reason: '评分口径调整',
      operator: 'user'
    });
    expect(withoutRevision.isError).toBeUndefined();
    expect(api.requests[0]?.body).toEqual({
      questionId: '8',
      expectedResult: 'incorrect',
      correctedResult: 'correct',
      reason: '评分口径调整',
      operator: 'user'
    });

    api.requests.length = 0;
    expectToolError(
      await callTool(api, 'practice_correct_attempt', {
        paper_id: 5,
        question_id: 7,
        expected_result: 'partial',
        corrected_result: 'correct',
        reason: '   '
      }),
      'reason'
    );
    expectToolError(
      await callTool(api, 'practice_correct_attempt', {
        paper_id: 5,
        question_id: 7,
        expected_result: 'maybe',
        corrected_result: 'correct',
        reason: 'x'
      }),
      'expected_result'
    );
    expectToolError(
      await callTool(api, 'practice_correct_attempt', {
        paper_id: 5,
        question_id: 7,
        expected_result: 'partial',
        corrected_result: 'correct',
        reason: 'x',
        operator: 'system'
      }),
      'operator'
    );
    expect(api.requests).toHaveLength(0);
  });
});

describe('practice V3 issues and blackboard collaboration', () => {
  it('practice_manage_issue creates and updates with CAS plus idempotency', async () => {
    const api = await startStubApi();
    api.respond((request) => ({
      body: { ok: true, route: request.pathname, echo: request.body }
    }));

    const created = await callTool(api, 'practice_manage_issue', {
      question_id: 8,
      paper_id: 3,
      question_text: '求极限',
      quote_text: '洛必达法则用错',
      source_kind: 'agent',
      operation_id: 'op-issue-1'
    });
    expect(created.isError).toBeUndefined();
    expect(api.requests[0]).toMatchObject({
      method: 'POST',
      pathname: '/api/practice/v3/issues',
      body: {
        questionId: '8',
        paperId: '3',
        questionText: '求极限',
        quoteText: '洛必达法则用错',
        sourceKind: 'agent',
        operationId: 'op-issue-1'
      }
    });

    api.requests.length = 0;
    expectToolError(
      await callTool(api, 'practice_manage_issue', {
        question_id: 8,
        body: '题目中不是 0/0 型，需要先变形。'
      }),
      'body'
    );

    api.requests.length = 0;
    const minimalCreate = await callTool(api, 'practice_manage_issue', { question_id: 9 });
    expect(minimalCreate.isError).toBeUndefined();
    expect(api.requests[0]?.body).toEqual({ questionId: '9', sourceKind: 'agent' });

    api.requests.length = 0;
    const updated = await callTool(api, 'practice_manage_issue', {
      issue_id: 21,
      expected_version: 4,
      status: 'answered',
      body: 'Agent 解答：先确认极限类型，再选择等价无穷小。',
      operation_id: 'op-issue-2'
    });
    expect(updated.isError).toBeUndefined();
    expect(api.requests[0]).toMatchObject({
      method: 'POST',
      pathname: '/api/practice/v3/issues/21',
      body: {
        body: 'Agent 解答：先确认极限类型，再选择等价无穷小。',
        actor: 'agent',
        status: 'answered',
        expectedVersion: 4,
        operationId: 'op-issue-2'
      }
    });

    api.requests.length = 0;
    expectToolError(
      await callTool(api, 'practice_manage_issue', { issue_id: 21, status: 'resolved' }),
      'expected_version'
    );
    expectToolError(
      await callTool(api, 'practice_manage_issue', {
        issue_id: 21,
        expected_version: 4
      }),
      'body'
    );
    expectToolError(await callTool(api, 'practice_manage_issue', {}), 'question_id');
    expectToolError(
      await callTool(api, 'practice_manage_issue', { question_id: 8, status: 'resolved' }),
      'status'
    );
    expectToolError(
      await callTool(api, 'practice_manage_issue', {
        issue_id: 21,
        expected_version: 4,
        status: 'answered',
        question_id: 8
      }),
      'question_id'
    );
    expectToolError(
      await callTool(api, 'practice_manage_issue', {
        issue_id: 21,
        expected_version: 4,
        status: 'closed'
      }),
      'status'
    );
    expect(api.requests).toHaveLength(0);
  });

  it('practice_manage_blackboard creates a categorized batch and pins ordered cards with compare notes', async () => {
    const api = await startStubApi();
    api.respond((request) => {
      const body = asRecord(request.body);
      if (body.action === 'create_batch' && body.title === '函数极限易混组') {
        return {
          body: {
            ok: true,
            action: 'create_batch',
            batch: { id: 'batch-9' },
            echo: request.body
          }
        };
      }
      return { body: { ok: true, action: body.action, echo: request.body } };
    });

    const created = await callTool(api, 'practice_manage_blackboard', {
      action: 'create_batch',
      title: '函数极限易混组',
      summary: '先分清无穷小与无穷大，再判断左右极限是否一致。',
      category: '高数·极限',
      sort_order: 2,
      cards: [
        { issue_id: 31, compare_note: '无穷小 ≠ 无穷大' },
        { question_id: 42, position: 4, compare_note: '左右极限必须相等' }
      ],
      operation_id: 'op-bb-1'
    });
    expect(created.isError).toBeUndefined();
    expect(api.requests).toHaveLength(1);
    expect(api.requests[0]).toMatchObject({
      method: 'POST',
      pathname: '/api/practice/v3/blackboard/manage'
    });
    expect(api.requests[0]?.body).toEqual({
      action: 'create_batch',
      title: '函数极限易混组',
      summary: '先分清无穷小与无穷大，再判断左右极限是否一致。',
      category: '高数·极限',
      sortOrder: 2,
      createdBy: 'agent',
      operationId: 'op-bb-1',
      items: [
        { issueId: '31', compareNote: '无穷小 ≠ 无穷大', pinnedBy: 'agent' },
        { questionId: '42', position: 4, compareNote: '左右极限必须相等', pinnedBy: 'agent' }
      ]
    });

    api.requests.length = 0;
    const pinned = await callTool(api, 'practice_manage_blackboard', {
      action: 'pin',
      batch_id: 7,
      cards: [
        { issue_id: 21, compare_note: '等价无穷小替换条件' },
        { issue_id: 22, question_id: 43, compare_note: '洛必达使用前先验型' }
      ]
    });
    expect(pinned.isError).toBeUndefined();
    expect(api.requests[0]?.body).toEqual({
      action: 'pin',
      batchId: '7',
      items: [
        {
          issueId: '21',
          compareNote: '等价无穷小替换条件',
          pinnedBy: 'agent'
        },
        {
          issueId: '22',
          questionId: '43',
          compareNote: '洛必达使用前先验型',
          pinnedBy: 'agent'
        }
      ]
    });
  });

  it('practice_manage_blackboard maps update, archive, unpin, resolve, clear, and reorder actions', async () => {
    const api = await startStubApi();
    api.respond((request) => ({
      body: { ok: true, action: asRecord(request.body).action, echo: request.body }
    }));

    const cases: Array<{ args: Record<string, unknown>; expectedBody: Record<string, unknown> }> = [
      {
        args: {
          action: 'update_batch',
          batch_id: 7,
          summary: '更新后的易混对照要点',
          category: '极限',
          sort_order: 3,
          expected_version: 2
        },
        expectedBody: {
          action: 'update_batch',
          batchId: '7',
          summary: '更新后的易混对照要点',
          category: '极限',
          sortOrder: 3,
          expectedVersion: 2
        }
      },
      {
        args: {
          action: 'archive_batch',
          batch_id: 7,
          expected_version: 3,
          operation_id: 'op-arch'
        },
        expectedBody: {
          action: 'archive_batch',
          batchId: '7',
          expectedVersion: 3,
          operationId: 'op-arch'
        }
      },
      {
        args: { action: 'unpin', batch_id: 7, question_ids: [42, '43'] },
        expectedBody: { action: 'unpin', batchId: '7', questionIds: ['42', '43'] }
      },
      {
        args: { action: 'resolve_cards', batch_id: 7, card_ids: [101, 102] },
        expectedBody: { action: 'resolve_cards', batchId: '7', cardIds: ['101', '102'] }
      },
      {
        args: { action: 'clear_resolved', batch_id: 7, operation_id: 'op-clear' },
        expectedBody: { action: 'clear_resolved', batchId: '7', operationId: 'op-clear' }
      },
      {
        args: { action: 'reorder', batch_id: 7, card_ids: [103, 101, 102] },
        expectedBody: { action: 'reorder', batchId: '7', cardIds: ['103', '101', '102'] }
      }
    ];

    for (const entry of cases) {
      api.requests.length = 0;
      const result = await callTool(api, 'practice_manage_blackboard', entry.args);
      expect(result.isError).toBeUndefined();
      expect(api.requests[0]).toMatchObject({
        method: 'POST',
        pathname: '/api/practice/v3/blackboard/manage',
        body: entry.expectedBody
      });
    }
  });

  it('practice_manage_blackboard rejects malformed batches and cards before calling the receiver', async () => {
    const api = await startStubApi();
    const invalidCases: Array<{ args: Record<string, unknown>; message: string }> = [
      { args: { action: 'create_batch' }, message: 'title' },
      { args: { action: 'create_batch', title: 'x', batch_id: 2 }, message: 'batch_id' },
      { args: { action: 'pin', batch_id: 7 }, message: 'cards' },
      { args: { action: 'pin', batch_id: 7, cards: [{}] }, message: 'issue_id' },
      {
        args: { action: 'pin', batch_id: 7, cards: [{ question_id: 3 }, { question_id: 3 }] },
        message: '重复'
      },
      {
        args: {
          action: 'pin',
          batch_id: 7,
          cards: [{ issue_id: 1, compare_note: 123 }]
        },
        message: 'compare_note'
      },
      { args: { action: 'unpin', batch_id: 7 }, message: 'card_ids' },
      { args: { action: 'reorder', batch_id: 7, card_ids: [1, 1] }, message: '不可重复' },
      { args: { action: 'update_batch', batch_id: 7 }, message: 'update_batch' },
      { args: { action: 'archive_batch' }, message: 'batch_id' },
      { args: { action: 'explode' }, message: 'action' }
    ];
    for (const entry of invalidCases) {
      const result = await callTool(api, 'practice_manage_blackboard', entry.args);
      expectToolError(result, entry.message);
    }
    expect(api.requests).toHaveLength(0);
  });
});

describe('practice V3 image upload', () => {
  it('practice_upload_image accepts base64 data with canonical MIME types and data URLs', async () => {
    const api = await startStubApi();
    api.respond(() => ({
      body: {
        ok: true,
        relPath: 'practice-v3/images/abc123.png',
        sha256: 'a'.repeat(64),
        deduped: false
      }
    }));

    const result = await callTool(api, 'practice_upload_image', {
      base64_data: TINY_PNG_BASE64,
      mime_type: 'image/png'
    });
    expect(result.isError).toBeUndefined();
    expect(parseResultText(result)).toMatchObject({
      ok: true,
      relPath: 'practice-v3/images/abc123.png'
    });
    expect(api.requests[0]).toMatchObject({
      method: 'POST',
      pathname: '/api/practice/v3/images',
      token: TEST_TOKEN
    });
    expect(api.requests[0]?.body).toEqual({
      mimeType: 'image/png',
      imageBase64: TINY_PNG_BASE64
    });

    api.requests.length = 0;
    const dataUrl = await callTool(api, 'practice_upload_image', {
      base64_data: `data:image/png;base64,${TINY_PNG_BASE64}`,
      mime_type: 'image/png'
    });
    expect(dataUrl.isError).toBeUndefined();
    expect(api.requests[0]?.body).toEqual({
      mimeType: 'image/png',
      imageBase64: TINY_PNG_BASE64
    });

    api.requests.length = 0;
    const jpeg = await callTool(api, 'practice_upload_image', {
      base64_data: TINY_JPEG.toString('base64'),
      mime_type: 'image/jpg'
    });
    expect(jpeg.isError).toBeUndefined();
    expect(api.requests[0]?.body).toEqual({
      mimeType: 'image/jpeg',
      imageBase64: TINY_JPEG.toString('base64')
    });

    api.requests.length = 0;
    const webp = await callTool(api, 'practice_upload_image', {
      base64_data: TINY_WEBP.toString('base64'),
      mime_type: 'image/webp'
    });
    expect(webp.isError).toBeUndefined();
    expect(api.requests[0]?.body).toEqual({
      mimeType: 'image/webp',
      imageBase64: TINY_WEBP.toString('base64')
    });
  });

  it('practice_upload_image validates local regular files, sniffs real format, and uploads bytes', async () => {
    const api = await startStubApi();
    api.respond(() => ({
      body: { ok: true, relPath: 'practice-v3/images/local.png', sha256: 'b'.repeat(64) }
    }));
    const dir = makeTempDir();
    const fixtures = [
      { name: 'question.png', bytes: TINY_PNG, mime: 'image/png' },
      { name: 'question.jpg', bytes: TINY_JPEG, mime: 'image/jpeg' },
      { name: 'question.webp', bytes: TINY_WEBP, mime: 'image/webp' }
    ];
    for (const fixture of fixtures) {
      const filePath = path.join(dir, fixture.name);
      fs.writeFileSync(filePath, fixture.bytes);
      api.requests.length = 0;
      const result = await callTool(api, 'practice_upload_image', { file_path: filePath });
      expect(result.isError).toBeUndefined();
      expect(api.requests[0]?.body).toEqual({
        mimeType: fixture.mime,
        imageBase64: fixture.bytes.toString('base64')
      });
    }

    api.requests.length = 0;
    const matchingMime = await callTool(api, 'practice_upload_image', {
      file_path: path.join(dir, 'question.png'),
      mime_type: 'image/png'
    });
    expect(matchingMime.isError).toBeUndefined();
    expect(api.requests).toHaveLength(1);

    api.requests.length = 0;
    expectToolError(
      await callTool(api, 'practice_upload_image', {
        file_path: path.join(dir, 'question.png'),
        mime_type: 'image/jpeg'
      }),
      '不一致'
    );
    const fakePng = path.join(dir, 'fake.png');
    fs.writeFileSync(fakePng, Buffer.from('not an image'));
    expectToolError(
      await callTool(api, 'practice_upload_image', { file_path: fakePng }),
      '不支持的图片格式'
    );
    const emptyFile = path.join(dir, 'empty.png');
    fs.writeFileSync(emptyFile, Buffer.alloc(0));
    expectToolError(await callTool(api, 'practice_upload_image', { file_path: emptyFile }), '为空');
    expectToolError(await callTool(api, 'practice_upload_image', { file_path: dir }), '常规文件');
    expectToolError(
      await callTool(api, 'practice_upload_image', { file_path: path.join(dir, 'missing.png') }),
      '无法读取'
    );
    const oversizedFile = path.join(dir, 'too-big.png');
    fs.writeFileSync(oversizedFile, Buffer.alloc(10 * 1024 * 1024 + 1, 0));
    expectToolError(
      await callTool(api, 'practice_upload_image', { file_path: oversizedFile }),
      '10 MiB'
    );
    expect(api.requests).toHaveLength(0);
  });

  it.skipIf(process.platform === 'win32')(
    'practice_upload_image rejects FIFO and device paths without blocking or uploading',
    async () => {
      const api = await startStubApi();
      const dir = makeTempDir();
      const fifoPath = path.join(dir, 'pipe.png');
      const mkfifo = spawnSync('mkfifo', [fifoPath]);
      expect(mkfifo.status).toBe(0);
      expectToolError(
        await callTool(api, 'practice_upload_image', { file_path: fifoPath }),
        '常规文件'
      );
      expectToolError(
        await callTool(api, 'practice_upload_image', { file_path: '/dev/null' }),
        '常规文件'
      );
      expect(api.requests).toHaveLength(0);
    }
  );

  it('practice_upload_image rejects malformed base64, mismatched MIME, and >10 MiB payloads', async () => {
    const api = await startStubApi();
    expectToolError(
      await callTool(api, 'practice_upload_image', {
        file_path: path.join(os.tmpdir(), 'a.png'),
        base64_data: TINY_PNG_BASE64,
        mime_type: 'image/png'
      }),
      '二选一'
    );
    expectToolError(await callTool(api, 'practice_upload_image', {}), '必须提供');
    expectToolError(
      await callTool(api, 'practice_upload_image', { base64_data: TINY_PNG_BASE64 }),
      'mime_type'
    );
    expectToolError(
      await callTool(api, 'practice_upload_image', {
        base64_data: '@@@not-base64@@@',
        mime_type: 'image/png'
      }),
      'Base64'
    );
    expectToolError(
      await callTool(api, 'practice_upload_image', {
        base64_data: TINY_JPEG.toString('base64'),
        mime_type: 'image/png'
      }),
      '不一致'
    );
    expectToolError(
      await callTool(api, 'practice_upload_image', {
        base64_data: TINY_PNG_BASE64,
        mime_type: 'image/gif'
      }),
      'mime_type'
    );
    const tooLarge = 'A'.repeat(Math.ceil((10 * 1024 * 1024) / 3) * 4 + 8);
    expectToolError(
      await callTool(api, 'practice_upload_image', {
        base64_data: tooLarge,
        mime_type: 'image/png'
      }),
      '10 MiB'
    );
    expect(api.requests).toHaveLength(0);
  });
});

describe('practice V3 batch question save', () => {
  it('practice_save_questions maps dry-run, operation_id, and question fields to the receiver', async () => {
    const api = await startStubApi();
    api.respond((request) => ({
      body: { ok: true, dryRun: true, echo: request.body }
    }));
    const questions = [
      {
        subject: '数学',
        type: 'single',
        stem: '1 + 1 = ?',
        options: ['1', '2'],
        answer: 'B',
        analysis: '基础加法',
        module: '算术',
        chapter: '加法',
        topic: '整数',
        source: 'PDF p.1',
        source_anchor: { kind: 'pdf_excerpt', page: 1 },
        images: ['practice-v3/images/abc123.png'],
        difficulty: 2,
        status: 'pending',
        content_revision: 1,
        reason: '批量补录'
      },
      {
        id: 9,
        type: 'fill',
        stem: '2 + 2 = ?',
        answer: '4',
        status: 'archived',
        reason: '重复题软归档'
      }
    ];

    const result = await callTool(api, 'practice_save_questions', {
      questions,
      dry_run: true,
      operation_id: 'op-save-1'
    });
    expect(result.isError).toBeUndefined();
    expect(api.requests[0]).toMatchObject({
      method: 'POST',
      pathname: '/api/practice/v3/questions/save',
      token: TEST_TOKEN
    });
    expect(api.requests[0]?.body).toEqual({
      dryRun: true,
      operationId: 'op-save-1',
      questions: [
        {
          subject: '数学',
          type: 'single',
          stem: '1 + 1 = ?',
          options: ['1', '2'],
          answer: 'B',
          analysis: '基础加法',
          module: '算术',
          chapter: '加法',
          topic: '整数',
          source: 'PDF p.1',
          sourceAnchor: { kind: 'pdf_excerpt', page: 1 },
          images: ['practice-v3/images/abc123.png'],
          difficulty: 2,
          status: 'pending',
          contentRevision: 1,
          reason: '批量补录'
        },
        {
          id: '9',
          type: 'fill',
          stem: '2 + 2 = ?',
          answer: '4',
          status: 'archived',
          reason: '重复题软归档'
        }
      ]
    });

    api.requests.length = 0;
    const normalSave = await callTool(api, 'practice_save_questions', {
      questions: [{ subject: '数学', type: 'fill', stem: '3 + 3 = ?', answer: '6' }]
    });
    expect(normalSave.isError).toBeUndefined();
    expect(asRecord(api.requests[0]?.body)).not.toHaveProperty('dryRun');
    expect(asRecord(api.requests[0]?.body)).not.toHaveProperty('operationId');
  });

  it('practice_save_questions enforces the 200-question cap and rejects malformed items', async () => {
    const api = await startStubApi();
    expectToolError(await callTool(api, 'practice_save_questions', { questions: [] }), '不能为空');
    expectToolError(
      await callTool(api, 'practice_save_questions', {
        questions: Array.from({ length: 201 }, (_, index) => ({
          stem: `题 ${index + 1}`,
          answer: 'A'
        }))
      }),
      '最多 200'
    );
    expectToolError(
      await callTool(api, 'practice_save_questions', { questions: ['not-an-object'] }),
      '必须是对象'
    );
    expectToolError(
      await callTool(api, 'practice_save_questions', {
        questions: [{ stem: 'x', answer: 'A', unknown_field: true }]
      }),
      '不支持字段 unknown_field'
    );
    expectToolError(
      await callTool(api, 'practice_save_questions', {
        questions: [{ type: 'true_false', stem: 'x', answer: 'A' }]
      }),
      'type'
    );
    expectToolError(
      await callTool(api, 'practice_save_questions', {
        questions: [{ stem: 'x', answer: 'A', options: 'A,B' }]
      }),
      'options'
    );
    expectToolError(
      await callTool(api, 'practice_save_questions', {
        questions: [{ subject: '数学', type: 'single', stem: 'x', answer: 'A', difficulty: 'hard' }]
      }),
      'difficulty'
    );
    expectToolError(
      await callTool(api, 'practice_save_questions', {
        questions: [
          { subject: '数学', type: 'single', stem: 'x', answer: 'A', images: [{ relPath: 'x' }] }
        ]
      }),
      'images'
    );
    expectToolError(
      await callTool(api, 'practice_save_questions', {
        questions: [{ stem: 'x', answer: 'A' }],
        dry_run: 'true'
      }),
      'dry_run'
    );
    expectToolError(
      await callTool(api, 'practice_save_questions', {
        questions: [{ stem: 'x', answer: 'A' }],
        operation_id: '   '
      }),
      'operation_id'
    );
    expect(api.requests).toHaveLength(0);
  });
});

describe('practice V3 organization management', () => {
  it('practice_manage_organization routes tags, study sets, and manual review actions', async () => {
    const api = await startStubApi();
    api.respond((request) => ({
      body: { ok: true, method: request.method, route: request.pathname, echo: request.body }
    }));

    const listedTags = await callTool(api, 'practice_manage_organization', {
      action: 'list_tags'
    });
    expect(listedTags.isError).toBeUndefined();
    expect(api.requests[0]).toMatchObject({ method: 'GET', pathname: '/api/practice/v3/tags' });

    api.requests.length = 0;
    const createdTag = await callTool(api, 'practice_manage_organization', {
      action: 'save_tag',
      key: 'tricky',
      label: '易混',
      color: '#f59e0b',
      shortcut: 'c',
      operation_id: 'op-tag-1'
    });
    expect(createdTag.isError).toBeUndefined();
    expect(api.requests[0]).toMatchObject({
      method: 'POST',
      pathname: '/api/practice/v3/tags',
      body: {
        key: 'tricky',
        label: '易混',
        color: '#f59e0b',
        shortcut: 'c',
        operationId: 'op-tag-1'
      }
    });

    api.requests.length = 0;
    await callTool(api, 'practice_manage_organization', {
      action: 'save_tag',
      tag_id: 5,
      archived: true
    });
    expect(api.requests[0]?.body).toEqual({ id: '5', archived: true });

    api.requests.length = 0;
    const listedSets = await callTool(api, 'practice_manage_organization', {
      action: 'list_study_sets'
    });
    expect(listedSets.isError).toBeUndefined();
    expect(api.requests[0]).toMatchObject({
      method: 'GET',
      pathname: '/api/practice/v3/study-sets'
    });

    api.requests.length = 0;
    const createdSet = await callTool(api, 'practice_manage_organization', {
      action: 'save_study_set',
      title: '函数专题',
      slug: 'functions',
      description: '函数与极限错题',
      members: [
        { question_id: 11, reason: '求定义域' },
        { question_id: 12, position: 9 }
      ]
    });
    expect(createdSet.isError).toBeUndefined();
    expect(api.requests[0]).toMatchObject({
      method: 'POST',
      pathname: '/api/practice/v3/study-sets',
      body: {
        title: '函数专题',
        slug: 'functions',
        description: '函数与极限错题',
        members: [{ questionId: '11', reason: '求定义域' }, { questionId: '12' }]
      }
    });

    api.requests.length = 0;
    await callTool(api, 'practice_manage_organization', {
      action: 'save_study_set',
      study_set_id: 3,
      version: 2,
      archived: true
    });
    expect(api.requests[0]?.body).toEqual({ id: '3', archived: true, expectedVersion: 2 });

    api.requests.length = 0;
    const rescheduled = await callTool(api, 'practice_manage_organization', {
      action: 'manage_review',
      review_action: 'reschedule',
      question_id: 7,
      due_at: '2026-12-31T00:00:00.000Z',
      reason: '考期临近',
      operation_id: 'op-review-1'
    });
    expect(rescheduled.isError).toBeUndefined();
    expect(api.requests[0]).toMatchObject({
      method: 'POST',
      pathname: '/api/practice/v3/reviews/manage',
      body: {
        questionId: '7',
        action: 'reschedule',
        dueAt: '2026-12-31T00:00:00.000Z',
        reason: '考期临近',
        operationId: 'op-review-1'
      }
    });

    api.requests.length = 0;
    await callTool(api, 'practice_manage_organization', {
      action: 'manage_review',
      review_action: 'reset',
      question_id: 8
    });
    expect(api.requests[0]?.body).toEqual({
      questionId: '8',
      action: 'reset'
    });

    api.requests.length = 0;
    await callTool(api, 'practice_manage_organization', {
      action: 'manage_review',
      review_action: 'remove',
      question_id: 9
    });
    expect(api.requests[0]?.body).toEqual({
      questionId: '9',
      action: 'remove'
    });
  });

  it('practice_manage_organization rejects malformed tags, sets, and review requests locally', async () => {
    const api = await startStubApi();
    const invalidCases: Array<{ args: Record<string, unknown>; message: string }> = [
      { args: { action: 'unknown' }, message: 'action' },
      { args: { action: 'save_tag' }, message: 'label' },
      { args: { action: 'save_tag', tag_id: 4 }, message: 'save_tag' },
      { args: { action: 'save_tag', label: '' }, message: 'label' },
      { args: { action: 'save_study_set' }, message: 'title' },
      {
        args: { action: 'save_study_set', study_set_id: 3, version: 2 },
        message: 'save_study_set'
      },
      {
        args: {
          action: 'save_study_set',
          title: '专题',
          members: [{ question_id: 1 }, { question_id: 1 }]
        },
        message: '重复'
      },
      {
        args: { action: 'manage_review', review_action: 'reschedule', question_id: 5 },
        message: 'due_at'
      },
      {
        args: {
          action: 'manage_review',
          review_action: 'remove',
          question_id: 5,
          due_at: '2026-12-31'
        },
        message: 'reschedule'
      },
      {
        args: { action: 'manage_review', review_action: 'reset' },
        message: 'question_id'
      },
      {
        args: {
          action: 'manage_review',
          review_action: 'reschedule',
          question_id: 5,
          due_at: 123
        },
        message: 'due_at'
      }
    ];
    for (const entry of invalidCases) {
      const result = await callTool(api, 'practice_manage_organization', entry.args);
      expectToolError(result, entry.message);
    }
    expect(api.requests).toHaveLength(0);
  });
});

describe('practice V3 MCP error handling', () => {
  it('passes through upstream status/code/extra payload fields on errors', async () => {
    const api = await startStubApi();
    api.respond(() => ({
      status: 409,
      body: {
        ok: false,
        code: 'VERSION_CONFLICT',
        error: '疑问版本已变化',
        expectedVersion: 3,
        actualVersion: 4
      }
    }));

    const result = await callTool(api, 'practice_manage_issue', {
      issue_id: 10,
      expected_version: 3,
      status: 'answered'
    });
    const data = expectToolError(result, '疑问版本已变化');
    expect(data).toMatchObject({
      ok: false,
      status: 409,
      code: 'VERSION_CONFLICT',
      expectedVersion: 3,
      actualVersion: 4
    });
  });

  it('treats ok:false responses from an injected requestJson as tool errors', async () => {
    const result = await handlePracticeMcpTool(
      'practice_get_blackboard',
      {},
      {
        requestJson: async () => ({
          ok: false,
          status: 500,
          code: 'INTERNAL',
          error: 'receiver failed'
        })
      }
    );
    const data = expectToolError(result, 'receiver failed');
    expect(data).toMatchObject({ ok: false, status: 500, code: 'INTERNAL' });
  });

  it('returns structured errors for unknown tools and missing requestJson', async () => {
    const unknown = await handlePracticeMcpTool(
      'practice_unknown',
      {},
      {
        requestJson: async () => ({ ok: true })
      }
    );
    expectToolError(unknown, '未知错题工具');
    const missing = await handlePracticeMcpTool('practice_get_blackboard', {}, {});
    expectToolError(missing, 'requestJson');
    const nullArgs = await handlePracticeMcpTool(
      'practice_get_blackboard',
      null as unknown as Record<string, unknown>,
      { requestJson: async () => ({ ok: true, batches: [] }) }
    );
    expect(nullArgs.isError).toBeUndefined();
  });
});
