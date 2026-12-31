import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM MCP server is exercised as an external stdio tool.
import { createNoteTools, handleRequest } from '../../scripts/notes-mcp-server.mjs';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

interface RecordedRequest {
  method: string;
  url: string;
  token: string | undefined;
  body: Record<string, unknown> | null;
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

async function startStubApi(): Promise<{
  url: string;
  requests: RecordedRequest[];
  setFailNext: (fail: boolean) => void;
}> {
  const requests: RecordedRequest[] = [];
  let failNext = false;
  server = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString('utf8');
      requests.push({
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        token: req.headers['x-studydesk-token'] as string | undefined,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : null
      });
      res.setHeader('content-type', 'application/json');
      if (failNext) {
        failNext = false;
        res.statusCode = 409;
        res.end(JSON.stringify({ ok: false, error: 'exists（已有完整笔记默认不覆盖）' }));
        return;
      }
      if (req.url?.startsWith('/api/vpm/rpc')) {
        const body = raw
          ? (JSON.parse(raw) as { method?: string; params?: Record<string, unknown> })
          : {};
        if (body.method === 'get_frame_at') {
          res.end(
            JSON.stringify({
              ok: true,
              result: {
                meta: {
                  pack: '0123456789abcdef0123456789abcdef',
                  t: 12,
                  width: 64,
                  height: 32,
                  artifact: { id: 'art_test', t: 12, kind: 'frame' }
                },
                image: {
                  mimeType: 'image/jpeg',
                  dataBase64: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64')
                }
              }
            })
          );
          return;
        }
        if (body.method === 'list_packs') {
          res.end(JSON.stringify({ ok: true, result: { packs: [] } }));
          return;
        }
        res.end(JSON.stringify({ ok: true, result: { ok: true, method: body.method ?? null } }));
        return;
      }
      if (req.url?.startsWith('/api/notes/session')) {
        res.end(
          JSON.stringify({ ok: true, material: { schema: 'studydesk-material-v1', cards: [] } })
        );
        return;
      }
      if (req.url?.startsWith('/api/notes/list')) {
        res.end(JSON.stringify({ ok: true, notes: [{ relPath: 'notes/a/b/c-预习.md' }] }));
        return;
      }
      if (req.url?.startsWith('/api/notes/export')) {
        res.end(
          JSON.stringify({ ok: true, dir: '/tmp/exports/day lesson', files: ['session.json'] })
        );
        return;
      }
      res.end(JSON.stringify({ ok: true, path: 'notes/a/b/c-预习.md' }));
    })();
  });
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    setFailNext: (value) => {
      failNext = value;
    }
  };
}

async function callTool(
  tools: ReturnType<typeof createNoteTools>,
  name: string,
  args: Record<string, unknown>
): Promise<{
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
}> {
  const response = (await handleRequest(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    tools
  )) as {
    result: {
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
      content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    };
  };
  return response.result;
}

describe('notes MCP server (stdio tools)', () => {
  it('exposes initialize / tools/list and proxies tools to the StudyDesk notes API', async () => {
    const api = await startStubApi();
    const tools = createNoteTools({ apiUrl: api.url, token: 'test-token' });

    const init = (await handleRequest(
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
      tools
    )) as {
      result: {
        serverInfo: { name: string };
        capabilities: { tools: object };
        instructions?: string;
      };
    };
    expect(init.result.serverInfo.name).toBe('studydesk-notes');
    expect(init.result.capabilities.tools).toEqual({});
    expect(init.result.instructions).toContain('list_packs');
    expect(init.result.instructions).toContain('不提供');
    expect(init.result.instructions).toContain('prepare_video');
    expect(init.result.instructions).toContain('错题系统 V1');

    const list = (await handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, tools)) as {
      result: { tools: Array<{ name: string }> };
    };
    const toolNames = list.result.tools.map((tool) => tool.name);
    expect(toolNames).toHaveLength(56);
    expect(toolNames).not.toContain('mark_frame_feedback');
    expect(toolNames).not.toContain('get_frame_feedback');
    expect(toolNames.slice(0, 5)).toEqual([
      'read_session_material',
      'write_note',
      'write_note_asset',
      'list_notes',
      'export_material_pack'
    ]);
    for (const name of [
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
      'search_knowledge_base',
      'get_app_status',
      'start_video_distill',
      'get_task',
      'retry_task',
      'cancel_task',
      'read_note',
      'control_video_distill',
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
    ]) {
      expect(toolNames).toContain(name);
    }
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
      expect(toolNames).not.toContain(unavailable);
    }

    const session = await callTool(tools, 'read_session_material', { day: '2026-12-24' });
    expect(session.isError).toBeUndefined();
    expect(JSON.parse(session.content[0]!.text ?? '{}')).toMatchObject({ ok: true });
    expect(api.requests.at(-1)).toMatchObject({
      method: 'GET',
      url: '/api/notes/session?day=2026-12-24',
      token: 'test-token'
    });

    const note = await callTool(tools, 'write_note', {
      subject: '数据结构',
      course: '数据结构（第 3 版）',
      lesson: '12.2 二叉树的中序遍历',
      kind: 'preview',
      body: '# 预习',
      organizedBy: 'agent'
    });
    expect(note.isError).toBeUndefined();
    expect(api.requests.at(-1)).toMatchObject({
      method: 'POST',
      url: '/api/notes/write',
      token: 'test-token',
      body: {
        subject: '数据结构',
        course: '数据结构（第 3 版）',
        lesson: '12.2 二叉树的中序遍历',
        kind: 'preview',
        body: '# 预习',
        organizedBy: 'agent',
        overwrite: false
      }
    });

    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-mcp-'));
    const imagePath = path.join(tmpRoot, 'tree.png');
    fs.writeFileSync(imagePath, TINY_PNG);
    const asset = await callTool(tools, 'write_note_asset', {
      subject: '数据结构',
      course: '数据结构（第 3 版）',
      assetPath: '12.2 二叉树的中序遍历/遍历示例.png',
      sourcePath: imagePath
    });
    expect(asset.isError).toBeUndefined();
    expect(api.requests.at(-1)?.body).toMatchObject({
      subject: '数据结构',
      course: '数据结构（第 3 版）',
      assetPath: '12.2 二叉树的中序遍历/遍历示例.png',
      base64: TINY_PNG.toString('base64'),
      overwrite: false
    });

    const notes = await callTool(tools, 'list_notes', {});
    expect(JSON.parse(notes.content[0]!.text ?? '{}')).toMatchObject({ ok: true, notes: [{}] });

    const exported = await callTool(tools, 'export_material_pack', {
      subject: '数据结构',
      course: '数据结构（第 3 版）',
      lesson: '12.2 二叉树的中序遍历',
      day: '2026-12-24'
    });
    expect(JSON.parse(exported.content[0]!.text ?? '{}')).toMatchObject({ ok: true });
    expect(api.requests.at(-1)).toMatchObject({
      method: 'POST',
      url: '/api/notes/export',
      body: {
        subject: '数据结构',
        course: '数据结构（第 3 版）',
        lesson: '12.2 二叉树的中序遍历',
        day: '2026-12-24'
      }
    });
  });

  it('surfaces API errors and missing token as tool results instead of crashing', async () => {
    const api = await startStubApi();
    const tools = createNoteTools({ apiUrl: api.url, token: 'test-token' });
    api.setFailNext(true);
    const failed = await callTool(tools, 'write_note', {
      subject: '数据结构',
      course: '课程',
      lesson: '讲次',
      kind: 'review',
      body: '# 复习'
    });
    expect(failed.isError).toBe(true);
    expect(failed.content[0]?.text).toContain('exists');

    const noToken = createNoteTools({ apiUrl: api.url, token: '' });
    const missing = await callTool(noToken, 'list_notes', {});
    expect(missing.isError).toBe(true);
    expect(missing.content[0]?.text).toContain('STUDYDESK_TOKEN');

    const unknown = await handleRequest({ jsonrpc: '2.0', id: 9, method: 'nope' }, tools);
    expect(unknown).toMatchObject({ error: { code: -32601 } });

    const notifications = await handleRequest(
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      tools
    );
    expect(notifications).toBeNull();
  });

  it('returns native image content for get_frame_at and rejects VPM prep-plane tools', async () => {
    const api = await startStubApi();
    const tools = createNoteTools({ apiUrl: api.url, token: 'test-token' });

    const frame = await callTool(tools, 'get_frame_at', { t: 12, resolution: 'low' });
    expect(frame.isError).toBeUndefined();
    expect(frame.content).toHaveLength(2);
    expect(frame.content[0]?.type).toBe('text');
    expect(JSON.parse(frame.content[0]?.text ?? '{}')).toMatchObject({
      pack: '0123456789abcdef0123456789abcdef',
      t: 12,
      artifact: { id: 'art_test' }
    });
    expect(frame.content[1]).toMatchObject({ type: 'image', mimeType: 'image/jpeg' });
    expect(
      Buffer.from(frame.content[1]?.data ?? '', 'base64').equals(
        Buffer.from([0xff, 0xd8, 0xff, 0xd9])
      )
    ).toBe(true);
    expect(frame.structuredContent).toMatchObject({ t: 12 });
    expect(api.requests.at(-1)).toMatchObject({
      method: 'POST',
      url: '/api/vpm/rpc',
      body: { method: 'get_frame_at', params: { t: 12, resolution: 'low' } }
    });

    const unavailable = await callTool(tools, 'prepare_video', { video: 'a.mp4' });
    expect(unavailable.isError).toBe(true);
    expect(unavailable.content[0]?.text).toContain('不提供');
    expect(unavailable.content[0]?.text).toContain('prepare_video');
  });

  it('proxies search_knowledge_base to the authenticated KB search route', async () => {
    const api = await startStubApi();
    const tools = createNoteTools({ apiUrl: api.url, token: 'test-token' });
    const search = await callTool(tools, 'search_knowledge_base', {
      query: '二叉树',
      limit: 3
    });
    expect(search.isError).toBeUndefined();
    expect(api.requests.at(-1)).toMatchObject({
      method: 'POST',
      url: '/api/kb/search',
      token: 'test-token',
      body: { query: '二叉树', limit: 3 }
    });
  });
});
