import { describe, it, expect, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { StudyDeskHomeService } from '../../src/entities/desk/service';
import { createReceiverDeskAdapter } from '../../src/entities/desk/receiverDeskAdapter';

function fixture() {
  const db = new DatabaseSync(':memory:');
  const fetcher = vi.fn(async () => {
    throw new Error('offline');
  }) as unknown as typeof fetch;
  const service = new StudyDeskHomeService({
    db,
    fetcher,
    backfillOnInit: false,
    now: () => new Date('2026-12-29T00:00:00Z')
  });
  service.init();
  const changed = vi.fn();
  const api = createReceiverDeskAdapter(service, changed);
  return {
    db,
    service,
    api,
    changed,
    close: () => {
      service.close();
      db.close();
    }
  };
}

describe('receiver desk adapter and service', () => {
  it('projects, creates, updates and lists projects with archived filter', () => {
    const f = fixture();
    const created = f.api.upsertProject({ name: 'Course', start_date: '2026-01-01', color: '2' });
    expect(created).toMatchObject({
      ok: true,
      project: { name: 'Course', start_date: '2026-01-01', color: 2 }
    });
    const id = (created.project as Record<string, unknown>).id as string;
    expect(f.api.upsertProject({ id, name: 'Revised' })).toMatchObject({
      project: { name: 'Revised', start_date: '2026-01-01' }
    });
    expect(f.api.listProjects({ include_archived: false })).toMatchObject({ projects: [{ id }] });
    expect(f.service.archiveProject(id).ok).toBe(true);
    expect(f.api.listProjects({}).projects).toEqual([]);
    expect(f.api.listProjects({ includeArchived: true }).projects as unknown[]).toHaveLength(1);
    expect(f.changed).toHaveBeenCalledTimes(2);
    f.close();
  });
  it('upserts by source identity, handles duplicates, groups only four eligible videos, and projects safe fields', async () => {
    const f = fixture();
    const sentinel = ['example', 'credential', 'value'].join('-');
    const queryName = ['to', 'ken'].join('');
    const entries = Array.from({ length: 4 }, (_, i) => ({
      kind: 'web_video',
      source_url: `https://example.com/v${i}?${queryName}=${sentinel}`
    }));
    const result = await f.api.upsertItems({
      items: [...entries, entries[0], { kind: 'todo', title: 'Task' }, { kind: 'todo' }]
    });
    const results = result.results as Array<Record<string, unknown>>;
    expect(results.map((r) => r.outcome)).toEqual([
      'added',
      'added',
      'added',
      'added',
      'skippedDuplicate',
      'added',
      'invalid'
    ]);
    expect(result.created_project_id).toEqual(expect.any(String));
    expect(f.changed).toHaveBeenCalledTimes(1);
    const listed = f.api.listItems({ project_id: result.created_project_id });
    expect(listed.items as unknown[]).toHaveLength(4);
    const text = JSON.stringify(listed);
    expect(text).not.toContain(sentinel);
    expect(JSON.stringify(f.service.listItems({ hidden: null }))).not.toContain(sentinel);
    expect(text).not.toContain('source_key');
    expect(text).not.toContain('local_path');
    const id = results[0]!.id;
    const updated = await f.api.upsertItems({ items: [{ ...entries[0], title: 'Renamed' }] });
    expect(updated.results).toMatchObject([{ id, outcome: 'updated' }]);
    expect(f.api.listItems({}).items).toContainEqual(
      expect.objectContaining({ id, title: 'Renamed' })
    );
    expect(f.changed).toHaveBeenCalledTimes(2);
    expect(
      (
        await f.api.upsertItems({
          items: Array.from({ length: 201 }, () => ({ kind: 'todo', title: 'x' }))
        })
      ).ok
    ).toBe(false);
    expect(f.changed).toHaveBeenCalledTimes(2);
    f.close();
  });
  it('supports exact completion timestamps, hiding, filters and slot reorder', async () => {
    const f = fixture();
    const added = await f.api.upsertItems({
      items: ['A', 'B', 'C', 'D'].map((title) => ({ kind: 'todo', title }))
    });
    const ids = (added.results as Array<{ id: string }>).map((r) => r.id);
    const doneAt = '2025-04-03T02:01:00.123Z';
    expect(f.api.updateItem({ id: ids[1], todo_done_at: doneAt })).toMatchObject({
      ok: true,
      item: { todo_done_at: doneAt, completed: true }
    });
    expect(f.api.reorderItems({ item_ids: [ids[3], ids[1]] })).toMatchObject({
      ok: true,
      item_ids: [ids[3], ids[1]]
    });
    expect((f.api.listItems({}).items as Array<{ id: string }>).map((i) => i.id)).toEqual([
      ids[0],
      ids[3],
      ids[2],
      ids[1]
    ]);
    expect(f.api.updateItem({ id: ids[0], sort_order: 2 })).toMatchObject({
      ok: true,
      item: { sort_order: 2 }
    });
    expect((f.api.listItems({}).items as Array<{ id: string }>).map((i) => i.id)).toEqual([
      ids[3],
      ids[2],
      ids[0],
      ids[1]
    ]);
    expect(f.api.updateItem({ id: ids[2], hidden: true })).toMatchObject({
      ok: true,
      item: { hidden: true }
    });
    expect(f.api.listItems({ hidden: true }).items as unknown[]).toHaveLength(1);
    expect(f.api.listItems({ completed: true }).items as unknown[]).toHaveLength(1);
    expect(f.api.updateItem({ id: ids[1], todo_done_at: null })).toMatchObject({
      ok: true,
      item: { todo_done_at: null }
    });
    expect(f.api.updateItem({ id: ids[1], todo_done_at: '2025-02-30T00:00:00Z' })).toMatchObject({
      ok: false
    });
    expect(f.api.reorderItems({ item_ids: [ids[0], ids[0]] })).toMatchObject({ ok: false });
    expect(f.changed).toHaveBeenCalledTimes(6);
    f.close();
  });
  it('does not permit hidden distilled credentials to be restored or completed', async () => {
    const f = fixture();
    const added = await f.api.upsertItems({
      items: [{ kind: 'web_video', source_url: 'https://example.com/secret' }]
    });
    const id = (added.results as Array<{ id: string }>)[0]!.id;
    f.db
      .prepare(
        "UPDATE study_desk_items SET hidden = 1, distilled_at = '2026-01-01', claim_id = 'credential' WHERE id = ?"
      )
      .run(id);
    expect(f.api.updateItem({ id, hidden: false })).toMatchObject({
      ok: false,
      code: 'ALREADY_DISTILLED'
    });
    expect(f.api.updateItem({ id, todo_done_at: '2026-01-01T00:00:00Z' })).toMatchObject({
      ok: false
    });
    const repeated = await f.api.upsertItems({
      items: [{ kind: 'web_video', source_url: 'https://example.com/secret', title: 'forged' }]
    });
    expect(repeated.results).toMatchObject([{ outcome: 'skippedDistilled' }]);
    expect((repeated.results as Array<Record<string, unknown>>)[0]).not.toHaveProperty('id');
    expect(f.db.prepare('SELECT hidden FROM study_desk_items WHERE id = ?').get(id)).toMatchObject({
      hidden: 1
    });
    f.close();
  });
});

describe('MCP batching boundaries', () => {
  it('excludes duplicates, explicit project assignments and invalid rows from the three-versus-four grouping threshold', async () => {
    const f = fixture();
    const project = f.api.upsertProject({ name: 'Chosen' }).project as { id: string };
    const first = await f.api.upsertItems({
      items: [
        { kind: 'web_video', source_url: 'https://example.com/a' },
        { kind: 'web_video', source_url: 'https://example.com/b' },
        { kind: 'web_video', source_url: 'https://example.com/c' },
        { kind: 'web_video', source_url: 'https://example.com/a' },
        { kind: 'web_video', source_url: 'https://example.com/assigned', project_id: project.id },
        { kind: 'web_video', source_url: 'not a URL' },
        { kind: 'todo', title: 'Todo' }
      ]
    });
    expect(first.created_project_id).toBeNull();
    const second = await f.api.upsertItems({
      items: ['d', 'e', 'f', 'g'].map((suffix) => ({
        kind: 'web_video',
        source_url: `https://example.com/${suffix}`
      }))
    });
    expect(second.created_project_id).toEqual(expect.any(String));
    expect(
      f.api.listItems({ project_id: second.created_project_id }).items as unknown[]
    ).toHaveLength(4);
    const id = (first.results as Array<{ id?: string }>)[0]!.id;
    const bad = await f.api.upsertItems({
      items: [{ id, kind: 'web_video', source_url: 'https://example.com/mismatch' }]
    });
    expect(bad.results).toMatchObject([{ outcome: 'invalid' }]);
    expect(f.api.listItems({ project_id: project.id }).items).toHaveLength(1);
    f.close();
  });
  it('retains timezone offsets in exact ISO completion values', async () => {
    const f = fixture();
    const created = await f.api.upsertItems({ items: [{ kind: 'todo', title: 'Time' }] });
    const id = (created.results as Array<{ id: string }>)[0]!.id;
    expect(f.api.updateItem({ id, todo_done_at: '2026-03-01T10:12:13+08:00' })).toMatchObject({
      ok: true,
      item: { todo_done_at: '2026-03-01T10:12:13+08:00' }
    });
    f.close();
  });
});

it('omits local paths, digests and credential fields from service and adapter projections', () => {
  const f = fixture();
  f.db
    .prepare(
      `INSERT INTO study_desk_items
    (id, kind, title, local_path, sha256, claim_id, hidden, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`
    )
    .run(
      'local1',
      'local_video',
      '/Users/example/private/movie.mp4',
      '/Users/example/private/movie.mp4',
      'a'.repeat(64),
      'private-claim',
      '2026-01-01',
      '2026-01-01'
    );
  const serviceOutput = f.service.listItems({});
  const adapterOutput = f.api.listItems({});
  for (const output of [serviceOutput, adapterOutput]) {
    const json = JSON.stringify(output);
    expect(json).not.toContain('/Users/');
    expect(json).not.toContain('private-claim');
    expect(json).not.toContain('a'.repeat(64));
    expect(json).toContain('movie.mp4');
  }
  f.close();
});

it('accepts the maximum of 200 MCP entries and rejects 201', async () => {
  const f = fixture();
  const items = Array.from({ length: 200 }, (_, i) => ({ kind: 'todo', title: `Item ${i}` }));
  const accepted = await f.api.upsertItems({ items });
  expect(accepted.ok).toBe(true);
  expect(accepted.results).toHaveLength(200);
  expect((await f.api.upsertItems({ items: [...items, items[0]] })).ok).toBe(false);
  expect(f.changed).toHaveBeenCalledTimes(1);
  f.close();
});
