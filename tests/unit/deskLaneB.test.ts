import { describe, it, expect, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StudyDeskHomeService } from '../../src/entities/desk/service';
import { scanVideoDirectory } from '../../src/entities/desk/directoryScanner';
import { TitleProbe } from '../../src/entities/desk/titleProbe';

const offline = vi.fn(async () => {
  throw new Error('offline');
}) as unknown as typeof fetch;
function fixture() {
  const db = new DatabaseSync(':memory:');
  const service = new StudyDeskHomeService({
    db,
    backfillOnInit: false,
    fetcher: offline,
    now: () => new Date('2026-01-01T00:00:00Z')
  });
  service.init();
  return { db, service };
}

describe('desk ordering and projects', () => {
  it('preserves 72 input rows with a fixed clock and appends subsequent rows', async () => {
    const { db, service } = fixture();
    const entries = Array.from({ length: 72 }, (_, i) => ({
      kind: 'todo' as const,
      text: `todo ${i}`
    }));
    expect((await service.addBatch({ entries })).added).toBe(72);
    await service.addBatch({ entries: [{ kind: 'todo', text: 'last' }] });
    expect(service.getSnapshot().items.map((item) => item.title)).toEqual([
      ...entries.map((e) => e.text),
      'last'
    ]);
    service.close();
    db.close();
  });
  it('groups only four newly visible videos and moves items atomically', async () => {
    const { db, service } = fixture();
    const urls = Array.from({ length: 7 }, (_, i) => `https://example.com/video/${i}`);
    const three = await service.addBatch({
      entries: urls.slice(0, 3).map((url) => ({ kind: 'web_video', url }))
    });
    expect(three.createdProjectId).toBeNull();
    const four = await service.addBatch({
      entries: urls.slice(3).map((url) => ({ kind: 'web_video', url }))
    });
    expect(four.createdProjectId).toBeTruthy();
    const ids = four.details.map((d) => d.itemId!);
    expect(
      service
        .getSnapshot()
        .items.filter((i) => ids.includes(i.id))
        .every((i) => i.projectId === four.createdProjectId)
    ).toBe(true);
    expect(service.moveItems({ itemIds: [ids[0]!, 'missing'], projectId: null })).toMatchObject({
      ok: false
    });
    expect(service.moveItems({ itemIds: ids, projectId: null })).toEqual({ ok: true, moved: 4 });
    service.close();
    db.close();
  });
});

describe('directory scanning', () => {
  it('sorts recursively, records relative directories, skips links and rejects more than 200', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'desk-scan-'));
    try {
      await fs.mkdir(path.join(root, 'nested'));
      await Promise.all(
        ['10.mp4', '2.mp4', 'ignore.txt'].map((name) => fs.writeFile(path.join(root, name), 'x'))
      );
      await fs.writeFile(path.join(root, 'nested', '1.mp4'), 'x');
      await fs.symlink(path.join(root, 'nested'), path.join(root, 'link'));
      const result = await scanVideoDirectory(root);
      expect(result.videos.map((v) => path.relative(root, v.path))).toEqual([
        '2.mp4',
        '10.mp4',
        'nested/1.mp4'
      ]);
      expect(result.videos.map((v) => v.relativeDir)).toEqual([null, null, 'nested']);
      await Promise.all(
        Array.from({ length: 197 }, (_, i) => fs.writeFile(path.join(root, `extra${i}.mp4`), 'x'))
      );
      expect((await scanVideoDirectory(root)).videos).toHaveLength(200);
      await fs.writeFile(path.join(root, 'overflow.mp4'), 'x');
      await expect(scanVideoDirectory(root)).rejects.toThrow('200');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('title probe', () => {
  it('coalesces Bilibili pages and extracts distinct part titles', async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            data: { title: 'Course', pages: [{ part: 'Course' }, { part: 'Part two' }] }
          })
        )
    ) as unknown as typeof fetch;
    const probe = new TitleProbe(fetcher);
    expect(
      await Promise.all([
        probe.probe('https://www.bilibili.com/video/BV1xx411c7mD'),
        probe.probe('https://www.bilibili.com/video/BV1xx411c7mD?p=2')
      ])
    ).toEqual(['Course', 'Course · Part two']);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('asynchronous title updates', () => {
  it('backfills old BV placeholders in bounded background batches', async () => {
    const fetched: string[] = [];
    const fetcher: typeof fetch = async (url) => {
      const bvid = new URL(String(url)).searchParams.get('bvid')!;
      fetched.push(bvid);
      return new Response(JSON.stringify({ data: { title: `课程 ${bvid}` } }));
    };
    const db = new DatabaseSync(':memory:');
    const changed = vi.fn();
    const service = new StudyDeskHomeService({ db, fetcher, onDeskChanged: changed });
    service.init();
    try {
      const titles = Array.from(
        { length: 14 },
        (_, index) => `BV1test${String(index).padStart(5, '0')}`
      );
      const seeded = await service.addBatch({
        entries: titles.map((bvid, index) => ({
          kind: 'web_video',
          url: `https://www.bilibili.com/video/${bvid}`,
          title: index === 13 ? '已编辑的标题' : bvid
        }))
      });
      expect(seeded.added).toBe(14);
      expect(fetched).toEqual([]);
      expect(service.getSnapshot().items[0]?.title).toBe(titles[0]);
      expect(service.getSnapshot().items[1]?.title).toBe(titles[1]);
      // At most two concurrent requests start immediately; remaining items drain via finally continuation.
      expect(fetched).toHaveLength(2);
      await vi.waitFor(() => expect(changed).toHaveBeenCalled());
      expect(fetched.length).toBeLessThanOrEqual(14);
      await vi.waitFor(() => expect(service.getSnapshot().items[13]?.title).toBe('已编辑的标题'));
      const next = service.getSnapshot();
      expect(next.items[0]?.title).toBe(`课程 ${titles[0]}`);
      expect(next.items[13]?.title).toBe('已编辑的标题');
      await vi.waitFor(() =>
        expect(service.getSnapshot().items[12]?.title).toBe(`课程 ${titles[12]}`)
      );
    } finally {
      service.close();
      db.close();
    }
  });

  it('returns before probing finishes and preserves a user rename', async () => {
    let resolveFetch!: (response: Response) => void;
    const fetcher = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        })
    ) as unknown as typeof fetch;
    const db = new DatabaseSync(':memory:');
    const service = new StudyDeskHomeService({ db, fetcher, backfillOnInit: false });
    service.init();
    const result = await service.addBatch({
      entries: [{ kind: 'web_video', url: 'https://www.bilibili.com/video/BV1xx411c7mD' }]
    });
    const id = result.details[0]!.itemId!;
    expect(service.updateItem({ id, title: 'My title' }).ok).toBe(true);
    resolveFetch(new Response(JSON.stringify({ data: { title: 'Remote title', pages: [] } })));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(service.getSnapshot().items[0]!.title).toBe('My title');
    service.close();
    db.close();
  });
});

describe('task error projection and migration', () => {
  it('adds the relative directory column once to an existing database', async () => {
    const { db, service } = fixture();
    service.close();
    db.exec('ALTER TABLE study_desk_items DROP COLUMN relative_dir');
    const { ensureStudyDeskTables } = await import('../../src/entities/desk/schema');
    ensureStudyDeskTables(db);
    ensureStudyDeskTables(db);
    const columns = db.prepare('PRAGMA table_info(study_desk_items)').all() as Array<{
      name: string;
    }>;
    expect(columns.filter((c) => c.name === 'relative_dir')).toHaveLength(1);
    db.close();
  });
  it('projects task error only when linked task has failed', async () => {
    const { db, service } = fixture();
    db.exec(
      'CREATE TABLE distill_tasks (id TEXT PRIMARY KEY, kind TEXT, status TEXT, error TEXT, source_url TEXT)'
    );
    db.prepare('INSERT INTO distill_tasks VALUES (?, ?, ?, ?, ?)').run(
      't1',
      'web_distill',
      'failed',
      'download failed',
      'https://example.com/video'
    );
    const result = await service.addBatch({
      entries: [{ kind: 'web_video', url: 'https://example.com/video' }]
    });
    expect(result.linkedExisting).toBe(1);
    expect(service.getSnapshot().items[0]?.linkedTaskError).toBe('download failed');
    db.prepare('UPDATE distill_tasks SET status = ? WHERE id = ?').run('preparing', 't1');
    expect(service.getSnapshot().items[0]?.linkedTaskError).toBeNull();
    service.close();
    db.close();
  });
});

describe('title probing timeout', () => {
  it('returns from intake while offline or a fetch hangs, and times out each request', async () => {
    vi.useFakeTimers();
    try {
      const fetcher = vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch;
      const db = new DatabaseSync(':memory:');
      const service = new StudyDeskHomeService({ db, fetcher, backfillOnInit: false });
      service.init();
      const result = await service.addBatch({
        entries: [{ kind: 'web_video', url: 'https://example.com/video' }]
      });
      expect(result.added).toBe(1);
      expect(fetcher).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(4001);
      expect(service.getSnapshot().items[0]!.status).toBe('video_waiting');
      service.close();
      db.close();
    } finally {
      vi.useRealTimers();
    }
  });
  it('fills the title after commit and sends one notification', async () => {
    const changed = vi.fn();
    const fetcher = vi.fn(
      async () => new Response('<html><title>Real title</title></html>')
    ) as unknown as typeof fetch;
    const db = new DatabaseSync(':memory:');
    const service = new StudyDeskHomeService({
      db,
      fetcher,
      onDeskChanged: changed,
      backfillOnInit: false
    });
    service.init();
    const result = await service.addBatch({
      entries: [{ kind: 'web_video', url: 'https://example.com/video' }]
    });
    expect(result.added).toBe(1);
    await vi.waitFor(() => expect(service.getSnapshot().items[0]!.title).toBe('Real title'));
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    service.close();
    db.close();
  });
});

it('limits title fetches to two concurrent requests', async () => {
  const pending: Array<(response: Response) => void> = [];
  const fetcher = vi.fn(
    () => new Promise<Response>((resolve) => pending.push(resolve))
  ) as unknown as typeof fetch;
  const probe = new TitleProbe(fetcher);
  const jobs = ['a', 'b', 'c'].map((id) => probe.probe(`https://example.com/${id}`));
  expect(fetcher).toHaveBeenCalledTimes(2);
  pending[0]!(new Response('<title>One</title>'));
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
  pending[1]!(new Response('<title>Two</title>'));
  pending[2]!(new Response('<title>Three</title>'));
  expect(await Promise.all(jobs)).toEqual(['One', 'Two', 'Three']);
});
