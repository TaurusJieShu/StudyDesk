import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createReceiver, type ReceiverHandle } from '../../src/main/receiver';
import { handleDeskReceiverRoute, type ReceiverDeskApi } from '../../src/main/deskReceiverRoutes';
// @ts-ignore -- MCP server is plain ESM
import { createNoteTools } from '../../scripts/notes-mcp-server.mjs';
// @ts-ignore -- MCP tools are plain ESM
import { DESK_MCP_TOOLS } from '../../scripts/desk-mcp-tools.mjs';

const cases = [
  ['desk_list_projects', 'projects/list', {}, { projects: [] }],
  ['desk_upsert_project', 'projects/upsert', { name: 'Study' }, { project: { id: 'p' } }],
  ['desk_list_items', 'items/list', { project_id: null, hidden: null }, { items: [] }],
  [
    'desk_upsert_items',
    'items/upsert',
    { items: [{ kind: 'todo', title: 'Read' }] },
    { results: [] }
  ],
  ['desk_reorder_items', 'items/reorder', { item_ids: ['a', 'b'] }, { itemIds: ['a', 'b'] }],
  ['desk_update_item', 'items/update', { id: 'a', todo_done_at: null }, { item: { id: 'a' } }]
] as const;
let receiver: ReceiverHandle | undefined;
afterEach(async () => {
  await receiver?.close();
  receiver = undefined;
});

describe('desk MCP and authenticated receiver', () => {
  it('registers six schemas and annotations and dispatches each request', async () => {
    const requests: Array<{ url: string; method: string; body: unknown; token: string }> = [];
    const tools = createNoteTools({
      apiUrl: 'http://localhost',
      token: 'secret',
      fetchImpl: async (url: string, init: RequestInit) => {
        requests.push({
          url,
          method: String(init.method),
          body: JSON.parse(String(init.body)),
          token: (init.headers as Record<string, string>)['x-studydesk-token']
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
    });
    expect(tools.tools).toHaveLength(52);
    for (const [name, route, args] of cases) {
      const tool = DESK_MCP_TOOLS.find((entry: { name: string }) => entry.name === name);
      expect(tool.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
      expect(tool.annotations).toEqual({
        readOnlyHint: name.includes('list'),
        idempotentHint: !name.includes('upsert'),
        destructiveHint: false,
        openWorldHint: false
      });
      expect((await tools.callTool(name, args)).structuredContent).toEqual({ ok: true });
      expect(requests.at(-1)).toEqual({
        url: `http://localhost/api/desk/${route}`,
        method: 'POST',
        body: args,
        token: 'secret'
      });
    }
  });
  it('enforces token and origin for every route and falls back to 503', async () => {
    receiver = await createReceiver({
      token: 'secret',
      port: 0,
      onCapture: () => ({ cardId: 'x', anchor: '0' })
    });
    for (const [, route] of cases) {
      const send = (headers: Record<string, string>) =>
        fetch(`${receiver!.url}/api/desk/${route}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: '{}'
        });
      expect((await send({})).status).toBe(401);
      expect((await send({ 'x-studydesk-token': 'wrong' })).status).toBe(401);
      expect(
        (await send({ 'x-studydesk-token': 'secret', origin: 'https://evil.example' })).status
      ).toBe(403);
      const response = await send({ 'x-studydesk-token': 'secret' });
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ ok: false, code: 'DESK_UNAVAILABLE' });
    }
  });
  it('includes the new module in both packaging payloads and checks', () => {
    const mac = fs.readFileSync('scripts/package-mac.mjs', 'utf8');
    const win = fs.readFileSync('scripts/package-win.mjs', 'utf8');
    expect(mac).toContain("'desk-mcp-tools.mjs'");
    expect(mac).toContain("'video-mcp-tools.mjs'");
    expect(win.match(/desk-mcp-tools\.mjs/g)).toHaveLength(3);
    expect(win.match(/video-mcp-tools\.mjs/g)).toHaveLength(3);
  });
  it('validates and converts parameters, filters output, and rejects invalid input', async () => {
    const mocks = cases.map(([, , , result]) => vi.fn().mockResolvedValue({ ok: true, ...result }));
    const api: ReceiverDeskApi = {
      listProjects: mocks[0],
      upsertProject: mocks[1],
      listItems: mocks[2],
      upsertItems: mocks[3],
      reorderItems: mocks[4],
      updateItem: mocks[5]
    };
    for (const [index, [, route, args]] of cases.entries()) {
      const response = await handleDeskReceiverRoute(`/api/desk/${route}`, args, api);
      expect(response?.status).toBe(200);
      expect(mocks[index]).toHaveBeenCalledOnce();
    }
    expect(mocks[2]).toHaveBeenCalledWith({ projectId: null, hidden: null });
    expect(mocks[4]).toHaveBeenCalledWith({ itemIds: ['a', 'b'] });
    expect(
      (
        await handleDeskReceiverRoute(
          '/api/desk/items/upsert',
          { items: Array(201).fill({ kind: 'todo', title: 'x' }) },
          api
        )
      )?.status
    ).toBe(400);
    expect(
      (await handleDeskReceiverRoute('/api/desk/items/reorder', { item_ids: ['x', 'x'] }, api))
        ?.status
    ).toBe(400);
    expect(
      (await handleDeskReceiverRoute('/api/desk/items/list', { secret: 'x' }, api))?.status
    ).toBe(400);
    mocks[2].mockResolvedValueOnce({
      ok: true,
      items: [
        {
          id: 'x',
          localPath: '/private/a',
          sourceUrl: 'https://example.com/watch?token=secret',
          claimId: 'secret'
        }
      ]
    });
    const result = await handleDeskReceiverRoute('/api/desk/items/list', {}, api);
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(JSON.stringify(result)).not.toContain('/private');
  });
});
