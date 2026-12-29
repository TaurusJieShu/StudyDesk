import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TaskStore } from '../../src/core/taskStore';
import { registerStudyDeskHomeIpc } from '../../src/entities/desk/ipcHandlers';
import type { StudyDeskHomeIpcInvoker } from '../../src/entities/desk/ipcHandlers';
import {
  backfillExistingDistillSources,
  ensureStudyDeskTables,
  initStudyDeskSchema,
  type BackfillDistillSourceResult
} from '../../src/entities/desk/schema';
import {
  StudyDeskHomeService,
  recordDistilledCredentialInDb
} from '../../src/entities/desk/service';
import type {
  DeskRecordDistilledCredentialResult,
  StudyDeskHomeServiceOptions
} from '../../src/entities/desk/service';
import {
  classifyBatchTextLine,
  isSafeVaultNoteRelPath,
  parseWebSource,
  resolveLocalVideoIdentities,
  resolveLocalVideoIdentity,
  revalidateLocalVideoIdentity,
  scanVaultDistillNotes,
  type WebSourceParseSuccess
} from '../../src/entities/desk/sourceIdentity';
import {
  DESK_ERROR_CODES,
  DESK_IPC_CHANNELS,
  DESK_IPC_CHANNEL_LIST,
  type DeskBatchAddResult,
  type DeskPickLocalResult,
  type DeskSaveProjectResult,
  type DeskVaultVideoListResult
} from '../../src/shared/studyDeskHomeContract';

let tmpRoot = '';
let fixtureSeq = 0;
const openFixtures: Fixture[] = [];

interface Fixture {
  root: string;
  dbPath: string;
  vaultRoot: string;
  taskStore: TaskStore;
  service: StudyDeskHomeService;
  now: () => Date;
  advance: (ms: number) => void;
  setNow: (iso: string) => void;
  close: () => void;
}

function createFixture(overrides: Partial<StudyDeskHomeServiceOptions> = {}): Fixture {
  fixtureSeq += 1;
  const root = path.join(tmpRoot, `fixture-${fixtureSeq}`);
  const dbPath = path.join(root, 'studydesk.db');
  const vaultRoot = path.join(root, 'vault');
  fs.mkdirSync(path.join(vaultRoot, 'notes'), { recursive: true });
  let clockMs = Date.parse('2026-12-28T04:00:00.000Z');
  const now = (): Date => new Date(clockMs);
  const taskStore = new TaskStore({ dbPath, now });
  taskStore.init();
  const service = new StudyDeskHomeService({
    dbPath,
    vaultRoot,
    now,
    backfillOnInit: false,
    pickTokenTtlMs: 60_000,
    ...overrides
  });
  service.init();
  let closed = false;
  const fixture: Fixture = {
    root,
    dbPath,
    vaultRoot,
    taskStore,
    service,
    now,
    advance: (ms) => {
      clockMs += ms;
    },
    setNow: (iso) => {
      clockMs = Date.parse(iso);
    },
    close: () => {
      if (closed) return;
      closed = true;
      service.close();
      taskStore.close();
    }
  };
  openFixtures.push(fixture);
  return fixture;
}

function sha256Hex(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function writeFile(absPath: string, bytes: Buffer): string {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, bytes);
  return fs.realpathSync(absPath);
}

function writeVideo(fixture: Fixture, relPath: string, bytes: Buffer): string {
  return writeFile(path.join(fixture.root, relPath), bytes);
}

function writeNote(
  fixture: Fixture,
  relPath: string,
  input: {
    studydesk?: string;
    taskId?: string | null;
    packId?: string | null;
    body?: string;
  } = {}
): string {
  const lines = [
    '---',
    `studydesk: ${JSON.stringify(input.studydesk ?? 'note')}`,
    `kind: "笔记"`,
    `subject: "测试"`,
    `course: "课程"`,
    `lesson: "讲次"`,
    ...(input.taskId ? [`distill_task_id: ${JSON.stringify(input.taskId)}`] : []),
    ...(input.packId !== undefined && input.packId !== null
      ? [`distill_pack_id: ${JSON.stringify(input.packId)}`]
      : []),
    '---',
    '',
    input.body ?? '# 成品笔记\n\n这是核验通过的正文内容。',
    ''
  ];
  const abs = path.join(fixture.vaultRoot, ...relPath.split('/'));
  writeFile(abs, Buffer.from(lines.join('\n'), 'utf8'));
  return relPath;
}

function createWebTask(
  fixture: Fixture,
  input: {
    id?: string;
    packId?: string | null;
    status?: 'queued' | 'preparing' | 'ready_for_agent' | 'distilled' | 'failed' | 'cancelled';
    sourceUrl: string;
    title?: string;
    contentProfile?:
      'slides' | 'talking_head' | 'short_action' | 'code_demo' | 'long_lecture' | 'audio_only';
  }
): string {
  return fixture.taskStore.createTask({
    ...(input.id ? { id: input.id } : {}),
    packId: input.packId ?? null,
    kind: 'web_distill',
    status: input.status ?? 'queued',
    title: input.title ?? '网络视频任务',
    sourceUrl: input.sourceUrl,
    day: '2026-12-28',
    ...(input.contentProfile ? { contentProfile: input.contentProfile } : {})
  }).id;
}

function createLocalTask(
  fixture: Fixture,
  input: {
    id?: string;
    packId?: string | null;
    status?: 'queued' | 'preparing' | 'ready_for_agent' | 'distilled' | 'failed' | 'cancelled';
    localPath: string;
    sourceUrl?: string;
    sha256?: string | null;
    bytes?: number | null;
    vaultRelPath?: string | null;
    title?: string;
  }
): string {
  return fixture.taskStore.createTask({
    ...(input.id ? { id: input.id } : {}),
    packId: input.packId ?? null,
    kind: 'local_video',
    status: input.status ?? 'queued',
    title: input.title ?? '本地视频任务',
    sourceUrl: input.sourceUrl ?? '',
    localPath: input.localPath,
    day: '2026-12-28',
    vaultVideoSha256: input.sha256 ?? null,
    vaultVideoBytes: input.bytes ?? null,
    vaultVideoRelPath: input.vaultRelPath ?? null
  }).id;
}

function expectWebOk(raw: string): WebSourceParseSuccess {
  const parsed = parseWebSource(raw);
  if (!parsed.ok) throw new Error(`expected valid URL, got ${parsed.reason}: ${parsed.message}`);
  return parsed;
}

function expectBatchOk(result: DeskBatchAddResult): DeskBatchAddResult {
  expect(result.ok).toBe(true);
  return result;
}

async function addText(
  fixture: Fixture,
  text: string,
  options: { projectId?: string | null; senderId?: string; dueDate?: string | null } = {}
): Promise<DeskBatchAddResult> {
  return fixture.service.addBatch(
    {
      text,
      ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
      ...(options.dueDate !== undefined ? { dueDate: options.dueDate } : {})
    },
    options.senderId ?? 'test-sender'
  );
}

async function addUrl(
  fixture: Fixture,
  url: string,
  options: { projectId?: string | null; title?: string } = {}
): Promise<DeskBatchAddResult> {
  return fixture.service.addBatch({
    entries: [
      {
        kind: 'web_video',
        url,
        ...(options.title ? { title: options.title } : {})
      }
    ],
    ...(options.projectId !== undefined ? { projectId: options.projectId } : {})
  });
}

function getAllItems(fixture: Fixture): Array<Record<string, unknown>> {
  const db = new DatabaseSync(fixture.dbPath, { readOnly: true });
  try {
    return db.prepare('SELECT * FROM study_desk_items ORDER BY created_at, id').all() as Array<
      Record<string, unknown>
    >;
  } finally {
    db.close();
  }
}

function createIpcMock(): {
  target: StudyDeskHomeIpcInvoker;
  handlers: Map<string, (event: unknown, ...args: unknown[]) => unknown>;
  removed: string[];
  invoke: (channel: string, event?: unknown, ...args: unknown[]) => Promise<unknown>;
} {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const removed: string[] = [];
  const target = {
    handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => {
      handlers.set(channel, listener);
    },
    removeHandler: (channel: string) => {
      removed.push(channel);
      handlers.delete(channel);
    }
  } as unknown as StudyDeskHomeIpcInvoker;
  return {
    target,
    handlers,
    removed,
    invoke: async (channel, event = {}, ...args) => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`missing handler for ${channel}`);
      return await handler(event, ...args);
    }
  };
}

beforeAll(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-home-backend-')));
});

afterEach(() => {
  while (openFixtures.length > 0) {
    openFixtures.pop()?.close();
  }
  vi.restoreAllMocks();
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('contract, schema and migration backfill', () => {
  it('freezes all desk IPC channels and error codes', () => {
    expect(DESK_IPC_CHANNEL_LIST).toHaveLength(14);
    expect(new Set(DESK_IPC_CHANNEL_LIST)).toEqual(
      new Set([
        'desk:snapshot',
        'desk:list-project-summaries',
        'desk:pick-local',
        'desk:list-vault-videos',
        'desk:add-batch',
        'desk:update-item',
        'desk:hide-item',
        'desk:move-items',
        'desk:refresh-title',
        'desk:save-project',
        'desk:archive-project',
        'desk:start-distill',
        'desk:open-source',
        'desk:open-note'
      ])
    );
    expect(DESK_ERROR_CODES.INVALID_INPUT).toBe('INVALID_INPUT');
    expect(DESK_ERROR_CODES.ALREADY_DISTILLED).toBe('ALREADY_DISTILLED');
  });

  it('creates tables and partial unique indexes idempotently with SQLite checks', () => {
    const fixture = createFixture();
    const db = new DatabaseSync(fixture.dbPath);
    try {
      initStudyDeskSchema(db);
      initStudyDeskSchema(db);
      const tables = (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('study_projects', 'study_desk_items') ORDER BY name"
          )
          .all() as Array<{ name: string }>
      ).map((row) => row.name);
      expect(tables).toEqual(['study_desk_items', 'study_projects']);
      const indexes = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{
          name: string;
        }>
      ).map((row) => row.name);
      expect(indexes).toEqual(
        expect.arrayContaining([
          'idx_desk_items_source_key_unique',
          'idx_desk_items_task_id',
          'idx_desk_items_project'
        ])
      );

      expect(() =>
        db
          .prepare(
            "INSERT INTO study_projects (id, name, color, start_date, target_date, sort_order, created_at, updated_at) VALUES ('p1', '项目', 5, NULL, NULL, 0, 'now', 'now')"
          )
          .run()
      ).toThrow();
      expect(() =>
        db
          .prepare(
            "INSERT INTO study_projects (id, name, color, start_date, target_date, sort_order, created_at, updated_at) VALUES ('p2', '项目', 1, '2026-12-31', '2026-12-01', 0, 'now', 'now')"
          )
          .run()
      ).toThrow();
      const insertItem = db.prepare(
        `INSERT INTO study_desk_items
          (id, kind, title, source_key, source_url, sort_order, hidden, created_at, updated_at)
         VALUES (?, 'web_video', '视频', ?, ?, 0, 1, 'now', 'now')`
      );
      insertItem.run('i1', 'web:url:https://example.com/a', 'https://example.com/a');
      expect(() =>
        insertItem.run('i2', 'web:url:https://example.com/a', 'https://example.com/a')
      ).toThrow();
    } finally {
      db.close();
    }
  });

  it('backfills video tasks only, indexes notes, skips manual/audio, and is idempotent', async () => {
    const fixture = createFixture();
    // Existing visible row should be enriched rather than duplicated.
    const visibleTaskId = createWebTask(fixture, {
      id: 'task_visible_bf',
      packId: 'pack_visible_bf',
      status: 'queued',
      sourceUrl: 'https://example.com/visible?utm_source=x',
      title: '可见任务'
    });
    const added = await fixture.service.addBatch({
      entries: [{ kind: 'web_video', url: 'https://example.com/visible?utm_source=x' }]
    });
    expect(added.linkedExisting).toBe(1);
    fixture.taskStore.updateTask({ id: visibleTaskId, status: 'distilled' });

    const webDistilledId = createWebTask(fixture, {
      id: 'task_web_distilled',
      packId: 'pack_web_dist',
      status: 'distilled',
      sourceUrl: 'https://www.bilibili.com/video/BV1AbCdEfGhJ?p=2&spm_id_from=1',
      title: 'B 站任务'
    });
    const noteTaskId = createWebTask(fixture, {
      id: 'task_web_note',
      packId: 'pack_web_note',
      status: 'ready_for_agent',
      sourceUrl: 'https://example.com/note-first',
      title: '先有笔记的任务'
    });
    writeNote(fixture, 'notes/测试/课程/成品.md', {
      taskId: noteTaskId,
      packId: 'pack_web_note'
    });
    fixture.taskStore.createTask({
      id: 'task_manual',
      kind: 'manual_notes',
      status: 'distilled',
      title: '截图任务',
      sourceUrl: 'https://example.com/manual-only',
      day: '2026-12-28'
    });
    createWebTask(fixture, {
      id: 'task_audio_only',
      packId: 'pack_audio',
      status: 'distilled',
      sourceUrl: 'https://example.com/audio-only',
      title: '纯音频任务',
      contentProfile: 'audio_only'
    });

    const localBytes = Buffer.from('local-video-bytes-bf');
    const localPath = writeVideo(fixture, 'media-source/local.mp4', localBytes);
    const localSha = sha256Hex(localBytes);
    const localTaskId = createLocalTask(fixture, {
      id: 'task_local_digest',
      packId: 'pack_local',
      status: 'distilled',
      localPath,
      sha256: localSha,
      bytes: localBytes.length,
      title: '有摘要本地视频'
    });
    createLocalTask(fixture, {
      id: 'task_local_legacy',
      status: 'queued',
      localPath: writeVideo(fixture, 'media-source/legacy.mp4', Buffer.from('legacy-no-digest')),
      title: '无摘要历史本地视频'
    });

    const db = new DatabaseSync(fixture.dbPath);
    let first: BackfillDistillSourceResult;
    let second: BackfillDistillSourceResult;
    try {
      first = backfillExistingDistillSources(db, {
        now: fixture.now,
        vaultRoot: fixture.vaultRoot
      });
      second = backfillExistingDistillSources(db, {
        now: fixture.now,
        vaultRoot: fixture.vaultRoot
      });
      const rows = db.prepare('SELECT * FROM study_desk_items ORDER BY source_key').all() as Array<
        Record<string, unknown>
      >;
      const byTask = new Map(rows.map((row) => [String(row.task_id), row]));
      expect(byTask.has(webDistilledId)).toBe(true);
      expect(byTask.has(noteTaskId)).toBe(true);
      expect(byTask.has(localTaskId)).toBe(true);
      expect(byTask.has('task_manual')).toBe(false);
      expect(byTask.has('task_audio_only')).toBe(false);
      expect(byTask.has('task_local_legacy')).toBe(false);
      const webRow = byTask.get(webDistilledId)!;
      expect(webRow.hidden).toBe(1);
      expect(webRow.source_key).toBe('web:bvid:BV1AbCdEfGhJ:p=2');
      expect(webRow.distilled_at).toBeTruthy();
      const noteRow = byTask.get(noteTaskId)!;
      expect(noteRow.note_rel_path).toBe('notes/测试/课程/成品.md');
      expect(noteRow.distilled_at).toBeTruthy();
      const localRow = byTask.get(localTaskId)!;
      expect(localRow.source_key).toBe(`local:sha256:${localSha}`);
      expect(localRow.bytes).toBe(localBytes.length);
      const visibleRow = byTask.get(visibleTaskId)!;
      expect(visibleRow.hidden).toBe(0);
      expect(visibleRow.distilled_at).toBeTruthy();
      expect(rows).toHaveLength(4);
      expect(second.indexed).toBe(0);
    } finally {
      db.close();
    }
    expect(first!.skippedNonVideo).toBe(2);
    expect(first!.indexed).toBe(3);
    // W8: TaskStore already recorded the visible task's credential at
    // updateTask(status='distilled'), so backfill finds it current.
    expect(first!.updated).toBe(0);
    expect(first!.issues.some((issue) => issue.taskId === 'task_local_legacy')).toBe(true);
  });

  it('ensureStudyDeskTables creates tables without PRAGMA side effects', () => {
    const fixture = createFixture();
    const db = new DatabaseSync(fixture.dbPath);
    try {
      ensureStudyDeskTables(db);
      ensureStudyDeskTables(db);
      expect(
        db
          .prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE name = 'study_desk_items'")
          .get()
      ).toMatchObject({ count: 1 });
    } finally {
      db.close();
    }
  });
});

describe('web source identity and pasted-line classification', () => {
  it('rejects non-http, credentials, pseudo URLs, and short links', () => {
    const invalid = [
      ['javascript:alert(1)', 'unsupported_scheme'],
      ['ftp://example.com/video', 'unsupported_scheme'],
      ['file:///srv/media/video.mp4', 'unsupported_scheme'],
      ['https://user:pass@example.com/video', 'credentials_rejected'],
      ['https://user@example.com/video', 'credentials_rejected'],
      ['user:pass@example.com/video', 'credentials_rejected'],
      ['https://', 'invalid_url'],
      ['http://', 'invalid_url'],
      ['https:/example.com/video', 'pseudo_url'],
      ['https://localhost/video', 'pseudo_url'],
      ['not a url', 'invalid_url'],
      ['//example.com/video', 'pseudo_url'],
      ['https://b23.tv/abc', 'short_link'],
      ['b23.tv/abc', 'short_link'],
      ['https://t.cn/abc', 'short_link'],
      ['bit.ly/abc', 'short_link'],
      ['https://tinyurl.com/abc', 'short_link'],
      ['dwz.cn/abc', 'short_link']
    ] as const;
    for (const [raw, reason] of invalid) {
      const parsed = parseWebSource(raw);
      expect(parsed.ok, raw).toBe(false);
      if (!parsed.ok) {
        expect(parsed.status).toBe('invalid');
        expect(parsed.reason).toBe(reason);
      }
    }
    const short = parseWebSource('https://b23.tv/abc');
    expect(short.ok).toBe(false);
    if (!short.ok) expect(short.message).toContain('请粘贴完整视频链接');
  });

  it('strips tracking params, sorts remaining params, and preserves identity params and hash routes', () => {
    const parsed = expectWebOk(
      'https://example.com/course/lesson/?utm_source=x&vd_source=y&spm_id_from=z&t=42&b=2&a=1&v=abc&tid=7&cid=8&id=9#/learn/content?type=detail&id=9'
    );
    expect(parsed.canonicalUrl).toBe(
      'https://example.com/course/lesson?a=1&b=2&cid=8&id=9&tid=7&v=abc#/learn/content?type=detail&id=9'
    );
    expect(parsed.sourceKey).toBe(`web:url:${parsed.canonicalUrl}`);
    expect(parsed.sourceUrl).toContain('utm_source=x');
  });

  it('normalizes YouTube short links and keeps Bilibili BV case and parts', () => {
    const youtube = expectWebOk('https://youtu.be/dQw4w9WgXcQ?t=30&si=abc');
    expect(youtube.canonicalUrl).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');

    const mobile = expectWebOk(
      'http://m.bilibili.com/video/BV1AbCdEfGhJ/?p=2&vd_source=abc&spm_id_from=1&t=30'
    );
    const www = expectWebOk('https://www.bilibili.com/video/BV1AbCdEfGhJ?p=2');
    expect(mobile.sourceKey).toBe('web:bvid:BV1AbCdEfGhJ:p=2');
    expect(www.sourceKey).toBe(mobile.sourceKey);
    expect(mobile.canonicalUrl).toBe('https://www.bilibili.com/video/BV1AbCdEfGhJ?p=2');
    expect(mobile.bvid).toBe('BV1AbCdEfGhJ');
    expect(mobile.page).toBe(2);

    const bare = expectWebOk('https://www.bilibili.com/video/BV1AbCdEfGhJ/');
    const explicitOne = expectWebOk('https://www.bilibili.com/video/BV1AbCdEfGhJ?p=1');
    expect(bare.sourceKey).toBe('web:bvid:BV1AbCdEfGhJ:p=1');
    expect(explicitOne.sourceKey).toBe(bare.sourceKey);
    expect(bare.sourceKey).not.toBe(mobile.sourceKey);
    expect(bare.canonicalUrl).toBe('https://www.bilibili.com/video/BV1AbCdEfGhJ');

    const sameBvParam = expectWebOk(
      'https://www.bilibili.com/video/BV1AbCdEfGhJ?bvid=BV1AbCdEfGhJ&p=2'
    );
    expect(sameBvParam.sourceKey).toBe(mobile.sourceKey);

    const conflictingPart = parseWebSource('https://www.bilibili.com/video/BV1AbCdEfGhJ?p=2&p=3');
    expect(conflictingPart.ok).toBe(false);
    if (!conflictingPart.ok) expect(conflictingPart.reason).toBe('conflicting_part');

    const conflictingBv = parseWebSource(
      'https://www.bilibili.com/video/BV1AbCdEfGhJ?bvid=BV1XyZ012345'
    );
    expect(conflictingBv.ok).toBe(false);
    if (!conflictingBv.ok) expect(conflictingBv.reason).toBe('conflicting_bvid');

    const badPart = parseWebSource('https://www.bilibili.com/video/BV1AbCdEfGhJ?p=0');
    expect(badPart.ok).toBe(false);
    if (!badPart.ok) expect(badPart.reason).toBe('invalid_part');
  });

  it('classifies pasted lines without turning invalid links into Todos', () => {
    expect(classifyBatchTextLine('https://b23.tv/abc').kind).toBe('invalid');
    expect(classifyBatchTextLine('http://').kind).toBe('invalid');
    expect(classifyBatchTextLine('https//example.com/v').kind).toBe('invalid');
    expect(classifyBatchTextLine('javascript:alert(1)').kind).toBe('invalid');
    expect(classifyBatchTextLine('要看 https://example.com/v').kind).toBe('invalid');
    expect(classifyBatchTextLine('复习线性代数第 3 章')).toEqual({
      kind: 'todo',
      text: '复习线性代数第 3 章'
    });
    expect(classifyBatchTextLine('note: 记得复盘')).toEqual({
      kind: 'todo',
      text: 'note: 记得复盘'
    });
    expect(classifyBatchTextLine('example.com:8080/lesson').kind).toBe('web_video');
    expect(classifyBatchTextLine('www.example.com/watch?v=1').kind).toBe('web_video');
    expect(classifyBatchTextLine('   ').kind).toBe('empty');
  });
});

describe('project CRUD, snapshot hydration and progress', () => {
  it('validates projects, archives them, and computes progress from visible items', async () => {
    const fixture = createFixture();
    const create = fixture.service.saveProject({
      name: '线性代数',
      goal: '完成第一轮',
      color: 2,
      startDate: '2026-12-01',
      targetDate: '2026-12-31'
    }) as DeskSaveProjectResult;
    expect(create.ok).toBe(true);
    if (!create.ok) throw new Error(create.error);
    const project = create.project;
    expect(project.color).toBe(2);
    expect(project.startDate).toBe('2026-12-01');

    const badColor = fixture.service.saveProject({ name: '坏颜色', color: 5 as never });
    expect(badColor.ok).toBe(false);
    const badDate = fixture.service.saveProject({ name: '坏日期', startDate: '2026-02-30' });
    expect(badDate.ok).toBe(false);
    const reversed = fixture.service.saveProject({
      name: '倒序日期',
      startDate: '2026-12-31',
      targetDate: '2026-12-01'
    });
    expect(reversed.ok).toBe(false);
    const emptyName = fixture.service.saveProject({ name: '   ' });
    expect(emptyName.ok).toBe(false);

    const updated = fixture.service.saveProject({
      id: project.id,
      name: '线性代数（强化）',
      goal: '',
      color: 4,
      startDate: '2026-12-02',
      targetDate: null,
      sortOrder: 3
    });
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.project.name).toBe('线性代数（强化）');
      expect(updated.project.goal).toBeNull();
      expect(updated.project.targetDate).toBeNull();
      expect(updated.project.color).toBe(4);
      expect(updated.project.sortOrder).toBe(3);
    }

    const archive = fixture.service.saveProject({ name: '归档项目', color: 1 });
    expect(archive.ok).toBe(true);
    if (!archive.ok) throw new Error(archive.error);
    const archived = fixture.service.archiveProject(archive.project.id);
    expect(archived.ok).toBe(true);
    if (archived.ok) expect(archived.project.archivedAt).toBeTruthy();

    // P1: 4 visible rows -> 1 checked todo + 1 confirmed video = 2/4.
    const todoBatch = await fixture.service.addBatch(
      {
        entries: [
          { kind: 'todo', text: '看第一章' },
          { kind: 'todo', text: '做课后题' }
        ],
        projectId: project.id
      },
      's'
    );
    expect(todoBatch.added).toBe(2);
    const todoDoneUpdate = fixture.service.updateItem({
      id: todoBatch.details[0]!.itemId!,
      todoDone: true
    });
    expect(todoDoneUpdate.ok).toBe(true);

    const taskId = createWebTask(fixture, {
      packId: 'pack-progress',
      status: 'ready_for_agent',
      sourceUrl: 'https://example.com/progress-video'
    });
    const linked = await addUrl(fixture, 'https://example.com/progress-video', {
      projectId: project.id
    });
    expect(linked.linkedExisting).toBe(1);
    writeNote(fixture, 'notes/线代/课程/进度.md', {
      taskId,
      packId: 'pack-progress'
    });
    fixture.taskStore.updateTask({ id: taskId, status: 'distilled' });

    const waiting = await addUrl(fixture, 'https://example.com/waiting-video', {
      projectId: project.id
    });
    expect(waiting.added).toBe(1);
    const unprojected = await addText(fixture, '未归类待办');
    expect(unprojected.added).toBe(1);

    let snapshot = fixture.service.getSnapshot();
    let p = snapshot.projects.find((entry) => entry.id === project.id)!;
    expect(p.totalCount).toBe(4);
    expect(p.doneCount).toBe(2);
    expect(p.progress).toBe(0.5);
    expect(snapshot.counts.visibleItems).toBe(5);
    expect(snapshot.counts.openTodos).toBe(2);
    expect(snapshot.counts.confirmedVideos).toBe(1);
    expect(snapshot.counts.unprojected).toBe(1);
    expect(snapshot.projects.some((entry) => entry.id === archive.project?.id)).toBe(false);
    expect(snapshot.archivedProjects.some((entry) => entry.id === archive.project?.id)).toBe(true);
    const linkedItem = snapshot.items.find((item) => item.id === linked.details[0]!.itemId)!;
    expect(linkedItem.status).toBe('video_distilled');
    expect(linkedItem.completed).toBe(true);
    expect(linkedItem.noteRelPath).toBe('notes/线代/课程/进度.md');
    expect(linkedItem.noteMissing).toBe(false);
    expect(linkedItem.projectName).toBe('线性代数（强化）');

    // Hiding an unfinished item removes it from the denominator.
    const hideResult = fixture.service.hideItem(waiting.details[0]!.itemId!);
    expect(hideResult.ok).toBe(true);
    snapshot = fixture.service.getSnapshot();
    p = snapshot.projects.find((entry) => entry.id === project.id)!;
    expect(p.totalCount).toBe(3);
    expect(p.doneCount).toBe(2);
    expect(p.progress).toBeCloseTo(2 / 3, 10);
  });

  it('archives without deleting items and validates dates/SQL states', async () => {
    const fixture = createFixture();
    const project = fixture.service.saveProject({ name: '概率论', color: 0 });
    expect(project.ok).toBe(true);
    if (!project.ok) throw new Error(project.error);
    await addText(fixture, '复习贝叶斯', { projectId: project.project.id });
    const archived = fixture.service.archiveProject(project.project.id);
    expect(archived.ok).toBe(true);
    const snapshot = fixture.service.getSnapshot();
    expect(snapshot.projects).toEqual([]);
    expect(snapshot.archivedProjects).toHaveLength(1);
    expect(snapshot.items).toHaveLength(1);
    expect(snapshot.items[0]!.projectArchived).toBe(true);
    expect(snapshot.items[0]!.projectName).toBe('概率论');
  });

  it('relocates a verified finished note by frontmatter binding on every snapshot', async () => {
    const fixture = createFixture();
    const taskId = createWebTask(fixture, {
      id: 'task_snapshot_note',
      packId: 'pack-snapshot-note',
      status: 'ready_for_agent',
      sourceUrl: 'https://example.com/snapshot-note'
    });
    const added = await addUrl(fixture, 'https://example.com/snapshot-note');
    expect(added.linkedExisting).toBe(1);
    const itemId = added.details[0]!.itemId!;
    const oldRel = writeNote(fixture, 'notes/快照/课程/旧位置.md', {
      taskId,
      packId: 'pack-snapshot-note'
    });
    const before = fixture.service.getSnapshot().items.find((item) => item.id === itemId)!;
    expect(before.noteRelPath).toBe(oldRel);
    expect(before.status).toBe('video_distilled');
    expect(before.completed).toBe(true);

    const newRel = 'notes/快照/课程/新位置.md';
    fs.renameSync(
      path.join(fixture.vaultRoot, ...oldRel.split('/')),
      path.join(fixture.vaultRoot, ...newRel.split('/'))
    );
    const after = fixture.service.getSnapshot().items.find((item) => item.id === itemId)!;
    expect(after.noteRelPath).toBe(newRel);
    expect(after.status).toBe('video_distilled');
    expect(after.completed).toBe(true);
  });
});

describe('batch add, duplicate layers, restore, and whitelist updates', () => {
  it('adds mixed paste, marks invalid links, and rejects duplicates within one batch', async () => {
    const fixture = createFixture();
    const mixed = expectBatchOk(
      await addText(
        fixture,
        [
          'https://www.bilibili.com/video/BV1AbCdEfGhJ?p=2&vd_source=abc&t=9',
          'https://b23.tv/abc',
          '复习第二章并整理错题',
          'http://',
          ''
        ].join('\n')
      )
    );
    expect(mixed.added).toBe(2);
    expect(mixed.invalid).toBe(2);
    expect(mixed.skippedDistilled + mixed.skippedDuplicate + mixed.linkedExisting).toBe(0);
    expect(mixed.needsVerification).toBe(0);
    expect(mixed.details).toHaveLength(4);
    expect(mixed.details.map((detail) => detail.outcome)).toEqual([
      'added',
      'invalid',
      'added',
      'invalid'
    ]);
    expect(mixed.details[0]!.label).not.toContain('vd_source');
    expect(mixed.details[1]!.message).toContain('请粘贴完整视频链接');
    expect(mixed.details[2]!.kind).toBe('todo');

    const items = getAllItems(fixture);
    expect(items).toHaveLength(2);
    expect(items.filter((item) => item.kind === 'todo')).toHaveLength(1);
    expect(
      items.some((item) => item.kind === 'todo' && String(item.title).includes('b23.tv'))
    ).toBe(false);

    const duplicateBatch = expectBatchOk(
      await addText(fixture, 'https://example.com/a?utm_source=1\nhttps://example.com/a')
    );
    expect(duplicateBatch.added).toBe(1);
    expect(duplicateBatch.skippedDuplicate).toBe(1);
    expect(duplicateBatch.details[1]!.reason).toBe('duplicate_item');
    expect(duplicateBatch.details[1]!.itemId).toBe(duplicateBatch.details[0]!.itemId);
  });

  it('restores a hidden unfinished row instead of creating a duplicate', async () => {
    const fixture = createFixture();
    const p1 = fixture.service.saveProject({ name: '项目一' });
    const p2 = fixture.service.saveProject({ name: '项目二' });
    if (!p1.ok || !p2.ok) throw new Error('project setup failed');
    const first = expectBatchOk(
      await fixture.service.addBatch({
        entries: [{ kind: 'web_video', url: 'https://example.com/restore', title: '旧标题' }],
        projectId: p1.project.id
      })
    );
    const itemId = first.details[0]!.itemId!;
    expect(fixture.service.hideItem(itemId).ok).toBe(true);
    expect(getAllItems(fixture).find((row) => row.id === itemId)?.hidden).toBe(1);

    const restored = expectBatchOk(
      await fixture.service.addBatch({
        entries: [{ kind: 'web_video', url: 'https://example.com/restore', title: '新标题' }],
        projectId: p2.project.id,
        dueDate: '2026-12-30'
      })
    );
    expect(restored.skippedDuplicate).toBe(1);
    expect(restored.added).toBe(0);
    expect(restored.details[0]!.outcome).toBe('skippedDuplicate');
    expect(restored.details[0]!.reason).toBe('restored_hidden_item');
    expect(restored.details[0]!.itemId).toBe(itemId);
    const rows = getAllItems(fixture);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.hidden).toBe(0);
    expect(rows[0]!.project_id).toBe(p2.project.id);
    expect(rows[0]!.title).toBe('新标题');
    expect(rows[0]!.due_date).toBe('2026-12-30');
  });

  it('links active tasks without creating new ones, and exposes candidate tasks', async () => {
    const fixture = createFixture();
    const activeId = createWebTask(fixture, {
      id: 'task_active_1',
      packId: 'pack-a',
      status: 'preparing',
      sourceUrl: 'https://www.bilibili.com/video/BV1QwErTyUiO?p=2&vd_source=x'
    });
    const beforeCount = fixture.taskStore.listTasks().length;
    const linked = expectBatchOk(
      await addUrl(fixture, 'https://m.bilibili.com/video/BV1QwErTyUiO?p=2&t=5')
    );
    expect(linked.linkedExisting).toBe(1);
    expect(linked.added).toBe(0);
    expect(linked.details[0]!.taskId).toBe(activeId);
    expect(linked.details[0]!.reason).toBe('linked_active_task');
    expect(fixture.taskStore.listTasks().length).toBe(beforeCount);
    expect(getAllItems(fixture)[0]!.task_id).toBe(activeId);

    const multi1 = createWebTask(fixture, {
      id: 'task_multi_1',
      status: 'queued',
      sourceUrl: 'https://example.com/multi'
    });
    const multi2 = createWebTask(fixture, {
      id: 'task_multi_2',
      status: 'ready_for_agent',
      sourceUrl: 'https://example.com/multi?utm_source=z'
    });
    const multi = expectBatchOk(await addUrl(fixture, 'https://example.com/multi'));
    expect(multi.details[0]!.outcome).toBe('linkedExisting');
    expect(multi.details[0]!.reason).toBe('multiple_active_tasks');
    expect(multi.details[0]!.candidateTaskIds).toEqual(expect.arrayContaining([multi1, multi2]));
    expect(multi.details[0]!.taskId).toMatch(/task_multi_/);

    const failedId = createWebTask(fixture, {
      id: 'task_failed',
      status: 'failed',
      sourceUrl: 'https://example.com/retry'
    });
    const retried = expectBatchOk(await addUrl(fixture, 'https://example.com/retry'));
    expect(retried.details[0]!.outcome).toBe('linkedExisting');
    expect(retried.details[0]!.taskId).toBe(failedId);
    expect(retried.details[0]!.retryable).toBe(true);
    expect(retried.details[0]!.reason).toBe('linked_retryable_task');

    const cancelledId = createWebTask(fixture, {
      id: 'task_cancelled',
      status: 'cancelled',
      sourceUrl: 'https://example.com/cancelled'
    });
    const cancelled = expectBatchOk(await addUrl(fixture, 'https://example.com/cancelled'));
    expect(cancelled.details[0]!.taskId).toBe(cancelledId);
    expect(cancelled.details[0]!.retryable).toBe(true);

    // A later-created active task is linked when the visible duplicate is re-added.
    const lateAdded = expectBatchOk(await addUrl(fixture, 'https://example.com/late-task'));
    const lateItemId = lateAdded.details[0]!.itemId!;
    expect(lateAdded.added).toBe(1);
    const lateTaskId = createWebTask(fixture, {
      id: 'task_late_link',
      status: 'queued',
      sourceUrl: 'https://example.com/late-task'
    });
    const lateDuplicate = expectBatchOk(await addUrl(fixture, 'https://example.com/late-task'));
    expect(lateDuplicate.skippedDuplicate).toBe(1);
    expect(lateDuplicate.details[0]!.taskId).toBe(lateTaskId);
    expect(getAllItems(fixture).find((row) => row.id === lateItemId)?.task_id).toBe(lateTaskId);
  });

  it('enforces update whitelist, todo completion, project/date validation, and hide semantics', async () => {
    const fixture = createFixture();
    const p1 = fixture.service.saveProject({ name: 'P1' });
    const p2 = fixture.service.saveProject({ name: 'P2' });
    const archived = fixture.service.saveProject({ name: 'P3' });
    if (!p1.ok || !p2.ok || !archived.ok) throw new Error('project setup failed');
    fixture.service.archiveProject(archived.project.id);

    const batch = expectBatchOk(
      await addText(fixture, '买笔记本\nhttps://example.com/video-update')
    );
    const todoId = batch.details[0]!.itemId!;
    const videoId = batch.details[1]!.itemId!;

    const forbidden = fixture.service.updateItem({ id: todoId, claimId: 'forged' });
    expect(forbidden).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    const updateTodo = fixture.service.updateItem({
      id: todoId,
      title: '买两本笔记本',
      projectId: p2.project.id,
      dueDate: '2026-12-31',
      sortOrder: 7,
      todoDone: true
    });
    expect(updateTodo.ok).toBe(true);
    if (updateTodo.ok) {
      expect(updateTodo.item.title).toBe('买两本笔记本');
      expect(updateTodo.item.projectId).toBe(p2.project.id);
      expect(updateTodo.item.dueDate).toBe('2026-12-31');
      expect(updateTodo.item.sortOrder).toBe(7);
      expect(updateTodo.item.status).toBe('todo_done');
      expect(updateTodo.item.todoDoneAt).toBeTruthy();
    }

    const videoTodoDone = fixture.service.updateItem({ id: videoId, todoDone: true });
    expect(videoTodoDone).toMatchObject({ ok: false, code: 'VALIDATION_FAILED' });
    const badDate = fixture.service.updateItem({ id: todoId, dueDate: '2026-13-40' });
    expect(badDate).toMatchObject({ ok: false, code: 'VALIDATION_FAILED' });
    const missingProject = fixture.service.updateItem({ id: todoId, projectId: 'proj_missing' });
    expect(missingProject).toMatchObject({ ok: false, code: 'PROJECT_NOT_FOUND' });
    const archivedProject = fixture.service.updateItem({
      id: todoId,
      projectId: archived.project.id
    });
    expect(archivedProject).toMatchObject({ ok: false, code: 'PROJECT_ARCHIVED' });

    const beforeHide = getAllItems(fixture).find((row) => row.id === todoId)!;
    const hidden = fixture.service.hideItem(todoId);
    expect(hidden).toEqual({ ok: true, itemId: todoId });
    const afterHide = getAllItems(fixture).find((row) => row.id === todoId)!;
    expect(afterHide.hidden).toBe(1);
    expect(afterHide.todo_done_at).toBe(beforeHide.todo_done_at);
    expect(afterHide.id).toBe(beforeHide.id);
    expect(fixture.service.hideItem('desk_missing')).toMatchObject({
      ok: false,
      code: 'ITEM_NOT_FOUND'
    });
    expect(fixture.service.getSnapshot().items.some((item) => item.id === todoId)).toBe(false);
  });
});

describe('three-layer distilled red line and persistent credentials', () => {
  it('blocks distilled tasks, survives physical deletion, and reports missing notes', async () => {
    const fixture = createFixture();
    const taskId = createWebTask(fixture, {
      id: 'task_distilled',
      packId: 'pack-distilled',
      status: 'distilled',
      sourceUrl: 'https://example.com/distilled'
    });
    const first = expectBatchOk(await addUrl(fixture, 'https://example.com/distilled'));
    expect(first.skippedDistilled).toBe(1);
    expect(first.details[0]!.outcome).toBe('skippedDistilled');
    expect(first.details[0]!.noteMissing).toBe(true);
    expect(first.details[0]!.message).toContain('已蒸馏 · 笔记待找回');
    expect(first.details[0]!.noteRelPath).toBeUndefined();
    const credentialRows = getAllItems(fixture);
    expect(credentialRows).toHaveLength(1);
    expect(credentialRows[0]!.hidden).toBe(1);
    expect(credentialRows[0]!.distilled_at).toBeTruthy();
    expect(credentialRows[0]!.source_key).toBe('web:url:https://example.com/distilled');

    expect(fixture.taskStore.deleteTask(taskId)).toBe(true);
    const afterDelete = expectBatchOk(await addUrl(fixture, 'https://example.com/distilled'));
    expect(afterDelete.skippedDistilled).toBe(1);
    expect(afterDelete.details[0]!.noteMissing).toBe(true);
    expect(afterDelete.details[0]!.message).toContain('已蒸馏 · 笔记待找回');
  });

  it('treats a verified finished note as distilled before the task is marked complete and relocates by binding', async () => {
    const fixture = createFixture();
    const taskId = createWebTask(fixture, {
      id: 'task_note_first',
      packId: 'pack-nf',
      status: 'ready_for_agent',
      sourceUrl: 'https://example.com/note-first'
    });
    writeNote(fixture, 'notes/数学/分析/旧名.md', {
      taskId,
      packId: 'pack-nf'
    });
    const first = expectBatchOk(await addUrl(fixture, 'https://example.com/note-first'));
    expect(first.skippedDistilled).toBe(1);
    expect(first.details[0]!.noteMissing).toBe(false);
    expect(first.details[0]!.noteRelPath).toBe('notes/数学/分析/旧名.md');

    // Rename the note inside the Vault; resolution must use frontmatter binding, not the old path.
    const oldAbs = path.join(fixture.vaultRoot, ...'notes/数学/分析/旧名.md'.split('/'));
    const newRel = 'notes/数学/分析/新名.md';
    const newAbs = path.join(fixture.vaultRoot, ...newRel.split('/'));
    fs.renameSync(oldAbs, newAbs);
    const renamed = expectBatchOk(await addUrl(fixture, 'https://example.com/note-first'));
    expect(renamed.skippedDistilled).toBe(1);
    expect(renamed.details[0]!.noteRelPath).toBe(newRel);
    expect(renamed.details[0]!.noteMissing).toBe(false);

    // If the note disappears, the persisted credential still blocks and reports note missing.
    fs.rmSync(newAbs);
    const lost = expectBatchOk(await addUrl(fixture, 'https://example.com/note-first'));
    expect(lost.skippedDistilled).toBe(1);
    expect(lost.details[0]!.noteMissing).toBe(true);
    expect(lost.details[0]!.message).toContain('已蒸馏 · 笔记待找回');
    const row = getAllItems(fixture).find((entry) => entry.task_id === taskId)!;
    expect(row.distilled_at).toBeTruthy();
  });

  it('verifies frontmatter, non-empty body, no symlinks, and detects duplicate/mismatched bindings', async () => {
    const fixture = createFixture();
    const wrongTypeTask = createWebTask(fixture, {
      id: 'task_wrong_type',
      packId: 'pack-wt',
      status: 'ready_for_agent',
      sourceUrl: 'https://example.com/wrong-type'
    });
    writeNote(fixture, 'notes/测试/课程/错类型.md', {
      studydesk: 'other',
      taskId: wrongTypeTask,
      packId: 'pack-wt'
    });
    const wrongType = expectBatchOk(await addUrl(fixture, 'https://example.com/wrong-type'));
    expect(wrongType.skippedDistilled).toBe(0);
    expect(wrongType.linkedExisting).toBe(1);

    const emptyTask = createWebTask(fixture, {
      id: 'task_empty_note',
      packId: 'pack-empty',
      status: 'ready_for_agent',
      sourceUrl: 'https://example.com/empty-note'
    });
    writeNote(fixture, 'notes/测试/课程/空正文.md', {
      taskId: emptyTask,
      packId: 'pack-empty',
      body: '   \n<!-- only comment -->\n'
    });
    const emptyNote = expectBatchOk(await addUrl(fixture, 'https://example.com/empty-note'));
    expect(emptyNote.skippedDistilled).toBe(0);
    expect(emptyNote.linkedExisting).toBe(1);

    const symlinkTask = createWebTask(fixture, {
      id: 'task_symlink_note',
      packId: 'pack-sym',
      status: 'ready_for_agent',
      sourceUrl: 'https://example.com/symlink-note'
    });
    const realNotePath = writeNote(fixture, 'notes/测试/课程/真实.md', {
      taskId: symlinkTask,
      packId: 'pack-sym'
    });
    const symlinkAbs = path.join(fixture.vaultRoot, 'notes', '测试', '课程', '符号.md');
    fs.symlinkSync(path.join(fixture.vaultRoot, ...realNotePath.split('/')), symlinkAbs);
    const symlinkScan = scanVaultDistillNotes(fixture.vaultRoot);
    expect(symlinkScan.byTaskId.get(symlinkTask)).toHaveLength(1);
    expect(symlinkScan.notes.some((note) => note.relPath.endsWith('符号.md'))).toBe(false);
    // Real note also exists, so this source is legitimately blocked.
    const symlinkBlocked = expectBatchOk(await addUrl(fixture, 'https://example.com/symlink-note'));
    expect(symlinkBlocked.skippedDistilled).toBe(1);

    const duplicateTask = createWebTask(fixture, {
      id: 'task_duplicate_notes',
      packId: 'pack-dup',
      status: 'ready_for_agent',
      sourceUrl: 'https://example.com/duplicate-notes'
    });
    writeNote(fixture, 'notes/测试/课程/重复一.md', {
      taskId: duplicateTask,
      packId: 'pack-dup'
    });
    writeNote(fixture, 'notes/测试/课程/重复二.md', {
      taskId: duplicateTask,
      packId: 'pack-dup'
    });
    const duplicateBlocked = expectBatchOk(
      await addUrl(fixture, 'https://example.com/duplicate-notes')
    );
    expect(duplicateBlocked.skippedDistilled).toBe(1);
    expect(duplicateBlocked.details[0]!.noteConflict).toBe(true);
    expect(duplicateBlocked.details[0]!.noteRelPath).toBeUndefined();
    expect(duplicateBlocked.details[0]!.message).toContain('冲突');

    const mismatchTask = createWebTask(fixture, {
      id: 'task_pack_mismatch',
      packId: 'pack-current',
      status: 'ready_for_agent',
      sourceUrl: 'https://example.com/pack-mismatch'
    });
    writeNote(fixture, 'notes/测试/课程/错包.md', {
      taskId: mismatchTask,
      packId: 'pack-old'
    });
    const mismatch = expectBatchOk(await addUrl(fixture, 'https://example.com/pack-mismatch'));
    expect(mismatch.skippedDistilled).toBe(1);
    expect(mismatch.details[0]!.noteConflict).toBe(true);
  });

  it('does not let manual_notes or audio_only tasks seal a lesson', async () => {
    const fixture = createFixture();
    fixture.taskStore.createTask({
      id: 'task_manual_kind',
      kind: 'manual_notes',
      status: 'distilled',
      title: '手动截图',
      sourceUrl: 'https://example.com/manual-kind',
      day: '2026-12-28'
    });
    const manual = expectBatchOk(await addUrl(fixture, 'https://example.com/manual-kind'));
    expect(manual.added).toBe(1);
    expect(manual.skippedDistilled).toBe(0);

    createWebTask(fixture, {
      id: 'task_audio_profile',
      packId: 'pack-audio-profile',
      status: 'distilled',
      sourceUrl: 'https://example.com/audio-profile',
      contentProfile: 'audio_only'
    });
    const audio = expectBatchOk(await addUrl(fixture, 'https://example.com/audio-profile'));
    expect(audio.added).toBe(1);
    expect(audio.skippedDistilled).toBe(0);
  });

  it('prioritizes skippedDistilled over duplicate and keeps credentials when a completed item is hidden', async () => {
    const fixture = createFixture();
    const taskId = createWebTask(fixture, {
      id: 'task_priority',
      packId: 'pack-priority',
      status: 'ready_for_agent',
      sourceUrl: 'https://example.com/priority'
    });
    const first = expectBatchOk(await addUrl(fixture, 'https://example.com/priority'));
    expect(first.linkedExisting).toBe(1);
    const itemId = first.details[0]!.itemId!;
    const noteRel = writeNote(fixture, 'notes/优先级/课程/成品.md', {
      taskId,
      packId: 'pack-priority'
    });
    const second = expectBatchOk(await addUrl(fixture, 'https://example.com/priority'));
    expect(second.skippedDistilled).toBe(1);
    expect(second.skippedDuplicate).toBe(0);
    expect(second.details[0]!.itemId).toBe(itemId);
    expect(second.details[0]!.noteRelPath).toBe(noteRel);
    expect(second.details[0]!.noteMissing).toBe(false);
    const live = fixture.service.getSnapshot().items.find((item) => item.id === itemId)!;
    expect(live.status).toBe('video_distilled');
    expect(live.completed).toBe(true);

    expect(fixture.service.hideItem(itemId).ok).toBe(true);
    const rowBefore = getAllItems(fixture).find((row) => row.id === itemId)!;
    const third = expectBatchOk(await addUrl(fixture, 'https://example.com/priority'));
    expect(third.skippedDistilled).toBe(1);
    const rowAfter = getAllItems(fixture).find((row) => row.id === itemId)!;
    expect(rowAfter.hidden).toBe(1);
    expect(rowAfter.distilled_at).toBe(rowBefore.distilled_at);
    expect(rowAfter.source_key).toBe(rowBefore.source_key);
    expect(rowAfter.note_rel_path).toBe(noteRel);
  });

  it('records credentials inside the same connection transaction before task deletion', async () => {
    const fixture = createFixture();
    const taskId = createWebTask(fixture, {
      id: 'task_delete_credential',
      packId: 'pack-delete',
      status: 'queued',
      sourceUrl: 'https://www.bilibili.com/video/BV1DeLeTeCrE?p=2&vd_source=x',
      title: '将被删除的任务'
    });
    const noteRel = 'notes/数学/分析/待找回.md';
    const conn = new DatabaseSync(fixture.dbPath);
    let hookResult: DeskRecordDistilledCredentialResult;
    try {
      conn.exec('BEGIN IMMEDIATE');
      hookResult = recordDistilledCredentialInDb(conn, {
        taskId,
        packId: 'pack-delete',
        noteRelPath: noteRel,
        distilledAt: '2026-12-28T06:00:00.000Z'
      });
      conn.prepare('DELETE FROM distill_tasks WHERE id = ?').run(taskId);
      conn.exec('COMMIT');
    } finally {
      conn.close();
    }
    expect(hookResult!.ok).toBe(true);
    if (hookResult!.ok) {
      expect(hookResult!.created).toBe(true);
      expect(hookResult!.sourceKey).toBe('web:bvid:BV1DeLeTeCrE:p=2');
    }
    expect(fixture.taskStore.getTask(taskId)).toBeNull();
    const rows = getAllItems(fixture);
    expect(rows).toHaveLength(1);
    expect(rows[0]!).toMatchObject({
      hidden: 1,
      source_key: 'web:bvid:BV1DeLeTeCrE:p=2',
      task_id: taskId,
      pack_id: 'pack-delete',
      note_rel_path: noteRel,
      distilled_at: '2026-12-28T06:00:00.000Z'
    });
    const blocked = expectBatchOk(
      await addUrl(fixture, 'https://m.bilibili.com/video/BV1DeLeTeCrE?p=2&t=99')
    );
    expect(blocked.skippedDistilled).toBe(1);
    expect(blocked.details[0]!.noteMissing).toBe(true);
    expect(blocked.details[0]!.message).toContain('已蒸馏 · 笔记待找回');
  });

  it('records publish-before-complete credentials and skips non-video hooks', async () => {
    const fixture = createFixture();
    const taskId = createWebTask(fixture, {
      id: 'task_publish_early',
      packId: 'pack-pub',
      status: 'ready_for_agent',
      sourceUrl: 'https://example.com/publish-early',
      title: '先发布后完成'
    });
    const linked = expectBatchOk(await addUrl(fixture, 'https://example.com/publish-early'));
    const itemId = linked.details[0]!.itemId!;
    writeNote(fixture, 'notes/测试/课程/先发布.md', {
      taskId,
      packId: 'pack-pub'
    });
    const recorded = fixture.service.recordDistilledCredential({
      taskId,
      packId: 'pack-pub',
      noteRelPath: 'notes/测试/课程/先发布.md'
    });
    expect(recorded.ok).toBe(true);
    const row = getAllItems(fixture).find((entry) => entry.id === itemId)!;
    expect(row.distilled_at).toBeTruthy();
    expect(row.note_rel_path).toBe('notes/测试/课程/先发布.md');
    const snapshot = fixture.service.getSnapshot();
    expect(snapshot.items.find((item) => item.id === itemId)?.status).toBe('video_distilled');

    // Note removed: the item remains distilled with a missing-note warning.
    fs.rmSync(path.join(fixture.vaultRoot, ...'notes/测试/课程/先发布.md'.split('/')));
    const missingSnapshot = fixture.service.getSnapshot();
    const item = missingSnapshot.items.find((entry) => entry.id === itemId)!;
    expect(item.status).toBe('video_distilled_note_missing');
    expect(item.noteMissing).toBe(true);
    expect(item.completed).toBe(false);
    expect(missingSnapshot.counts.missingNotes).toBe(1);
    const start = await fixture.service.resolveStartDistill(itemId);
    expect(start.ok).toBe(false);
    if (!start.ok) {
      expect(start.code).toBe('ALREADY_DISTILLED');
      expect(start.error).toContain('已蒸馏 · 笔记待找回');
    }

    fixture.taskStore.createTask({
      id: 'task_manual_hook',
      kind: 'manual_notes',
      status: 'distilled',
      title: '手动任务',
      sourceUrl: 'https://example.com/manual-hook',
      day: '2026-12-28'
    });
    const skipped = fixture.service.recordDistilledCredential({ taskId: 'task_manual_hook' });
    expect(skipped).toMatchObject({ ok: true, skipped: true, reason: 'non_video_task' });
    expect(getAllItems(fixture).some((entry) => entry.task_id === 'task_manual_hook')).toBe(false);
  });
});

describe('local video identity, picker tokens, vault listing and managed videos', () => {
  it('resolves streaming SHA-256 identity, rejects unsafe files, and keeps vault paths relative', async () => {
    const fixture = createFixture();
    const bytesA = Buffer.from('video-content-alpha');
    const pathA = writeVideo(fixture, 'media-src/clip.mp4', bytesA);
    const pathB = writeVideo(fixture, 'media-src/duplicate-name.mkv', bytesA);
    const pathC = writeVideo(fixture, 'media-src/other.mov', Buffer.from('video-content-gamma'));
    const empty = writeVideo(fixture, 'media-src/empty.mp4', Buffer.alloc(0));
    const audio = writeVideo(fixture, 'media-src/audio.mp3', Buffer.from('audio'));
    const symlink = path.join(fixture.root, 'media-src', 'link.mp4');
    fs.symlinkSync(pathA, symlink);

    const idA = await resolveLocalVideoIdentity(pathA, { vaultRoot: fixture.vaultRoot });
    expect(idA.ok).toBe(true);
    if (!idA.ok) throw new Error(idA.error);
    expect(idA.sourceKey).toBe(`local:sha256:${sha256Hex(bytesA)}`);
    expect(idA.sha256).toBe(sha256Hex(bytesA));
    expect(idA.bytes).toBe(bytesA.length);
    expect(idA.localPath).toBe(pathA);
    expect(idA.vaultRelPath).toBeNull();

    const idB = await resolveLocalVideoIdentity(pathB, { vaultRoot: fixture.vaultRoot });
    expect(idB.ok).toBe(true);
    if (idB.ok) expect(idB.sourceKey).toBe(idA.sourceKey);

    const vaultVideoBytes = Buffer.from('vault-hosted-video');
    const vaultVideoAbs = writeVideo(fixture, 'vault/media/videos/lecture.mp4', vaultVideoBytes);
    const vaultIdentity = await resolveLocalVideoIdentity(vaultVideoAbs, {
      vaultRoot: fixture.vaultRoot
    });
    expect(vaultIdentity.ok).toBe(true);
    if (vaultIdentity.ok) {
      expect(vaultIdentity.vaultRelPath).toBe('media/videos/lecture.mp4');
      expect(vaultIdentity.localPath).toBe(vaultVideoAbs);
    }

    const symlinkResult = await resolveLocalVideoIdentity(symlink, {
      vaultRoot: fixture.vaultRoot
    });
    expect(symlinkResult).toMatchObject({ ok: false, code: 'symlink_rejected' });
    const emptyResult = await resolveLocalVideoIdentity(empty, { vaultRoot: fixture.vaultRoot });
    expect(emptyResult).toMatchObject({ ok: false, code: 'empty_file' });
    const audioResult = await resolveLocalVideoIdentity(audio, { vaultRoot: fixture.vaultRoot });
    expect(audioResult).toMatchObject({ ok: false, code: 'unsupported_format' });
    const dirResult = await resolveLocalVideoIdentity(path.dirname(pathA), {
      vaultRoot: fixture.vaultRoot
    });
    expect(dirResult).toMatchObject({ ok: false, code: 'not_regular_file' });
    const traversal = await resolveLocalVideoIdentity(
      `${fixture.root}/media-src/../media-src/clip.mp4`,
      { vaultRoot: fixture.vaultRoot }
    );
    expect(traversal).toMatchObject({ ok: false, code: 'invalid_path' });
    const missing = await resolveLocalVideoIdentity(path.join(fixture.root, 'missing.mp4'));
    expect(missing).toMatchObject({ ok: false, code: 'source_unavailable' });

    const many = await resolveLocalVideoIdentities([pathA, pathB, pathC], {
      vaultRoot: fixture.vaultRoot,
      concurrency: 2
    });
    expect(many.map((entry) => entry.ok)).toEqual([true, true, true]);
    if (many[0]?.ok && many[1]?.ok && many[2]?.ok) {
      expect(many[0].sourceKey).toBe(many[1].sourceKey);
      expect(many[2].sourceKey).not.toBe(many[0].sourceKey);
    }

    const recheck = revalidateLocalVideoIdentity(idA, { vaultRoot: fixture.vaultRoot });
    expect(recheck.ok).toBe(true);
    const changedPath = writeVideo(fixture, 'media-src/changed.mp4', Buffer.from('before-change'));
    const changedId = await resolveLocalVideoIdentity(changedPath, {
      vaultRoot: fixture.vaultRoot
    });
    if (!changedId.ok) throw new Error(changedId.error);
    fs.writeFileSync(changedPath, Buffer.from('after-change-longer'));
    const stale = revalidateLocalVideoIdentity(changedId, { vaultRoot: fixture.vaultRoot });
    expect(stale.ok).toBe(false);
  });

  it('authorizes local videos only through sender-bound one-time tokens and never moves files', async () => {
    const fixture = createFixture();
    const bytesA = Buffer.from('local-token-video-a');
    const bytesC = Buffer.from('local-token-video-c');
    const pathA = writeVideo(fixture, 'sources/a.mp4', bytesA);
    const pathB = writeVideo(fixture, 'sources/b-copy.mp4', bytesA);
    const pathC = writeVideo(fixture, 'sources/c.mp4', bytesC);
    const mediaDir = path.join(fixture.vaultRoot, 'media', 'videos');
    fs.mkdirSync(mediaDir, { recursive: true });

    const token = fixture.service.issueLocalPickToken('sender-1', [pathA, pathC]);
    expect(token).toBeTruthy();
    expect(fixture.service.issueLocalPickToken('sender-1', [])).toBeNull();
    expect(
      fixture.service.issueLocalPickToken('sender-1', [path.join(fixture.root, 'x.mp4')])
    ).toBeNull();
    const shortcuts = path.join(fixture.root, 'sources', 'link.mp4');
    fs.symlinkSync(pathA, shortcuts);
    expect(fixture.service.issueLocalPickToken('sender-1', [shortcuts])).toBeNull();

    const sender2 = await fixture.service.addBatch({ localPickToken: token! }, 'sender-2');
    expect(sender2.invalid).toBe(1);
    expect(sender2.details[0]!.reason).toBe('invalid_pick_token');
    const added = expectBatchOk(
      await fixture.service.addBatch({ localPickToken: token! }, 'sender-1')
    );
    expect(added.added).toBe(2);
    expect(added.details.map((detail) => detail.kind)).toEqual(['local_video', 'local_video']);
    expect(fs.existsSync(pathA)).toBe(true);
    expect(fs.existsSync(pathC)).toBe(true);
    expect(fs.readdirSync(mediaDir)).toEqual([]);

    const rows = getAllItems(fixture);
    expect(rows).toHaveLength(2);
    const rowA = rows.find((row) => row.sha256 === sha256Hex(bytesA))!;
    expect(rowA.local_path).toBe(pathA);
    expect(rowA.vault_rel_path).toBeNull();
    expect(rowA.bytes).toBe(bytesA.length);

    const reused = await fixture.service.addBatch({ localPickToken: token! }, 'sender-1');
    expect(reused.invalid).toBe(1);
    expect(reused.details[0]!.reason).toBe('invalid_pick_token');

    const tokenB = fixture.service.issueLocalPickToken('sender-1', [pathB])!;
    const duplicateHash = expectBatchOk(
      await fixture.service.addBatch({ localPickToken: tokenB }, 'sender-1')
    );
    expect(duplicateHash.skippedDuplicate).toBe(1);
    expect(duplicateHash.details[0]!.itemId).toBe(rowA.id);
    expect(getAllItems(fixture)).toHaveLength(2);

    // Same path with changed content is treated as a new identity, not overwriting the old record.
    fs.writeFileSync(pathC, Buffer.from('local-token-video-c-replaced'));
    const tokenC2 = fixture.service.issueLocalPickToken('sender-1', [pathC])!;
    const replaced = expectBatchOk(
      await fixture.service.addBatch({ localPickToken: tokenC2 }, 'sender-1')
    );
    expect(replaced.added).toBe(1);
    const rowsAfterReplace = getAllItems(fixture);
    expect(rowsAfterReplace).toHaveLength(3);
    const oldC = rowsAfterReplace.find((row) => row.sha256 === sha256Hex(bytesC))!;
    expect(oldC.bytes).toBe(bytesC.length);

    // Hidden local row reuse.
    const latestCId = replaced.details[0]!.itemId!;
    fixture.service.hideItem(latestCId);
    const tokenCRestore = fixture.service.issueLocalPickToken('sender-1', [pathC])!;
    const restoredC = expectBatchOk(
      await fixture.service.addBatch({ localPickToken: tokenCRestore }, 'sender-1')
    );
    expect(restoredC.skippedDuplicate).toBe(1);
    expect(restoredC.details[0]!.itemId).toBe(latestCId);
    expect(restoredC.details[0]!.reason).toBe('restored_hidden_item');
  });

  it('expires and consumes tokens exactly once with clock injection', async () => {
    const fixture = createFixture({ pickTokenTtlMs: 1000 });
    const video = writeVideo(fixture, 'expire/a.mp4', Buffer.from('expiring-video'));
    const token = fixture.service.issueLocalPickToken('s', [video])!;
    fixture.advance(1001);
    const expired = fixture.service.consumeLocalPickToken('s', token);
    expect(expired).toMatchObject({ ok: false, code: 'PICK_TOKEN_EXPIRED' });
    expect(fixture.service.consumeLocalPickToken('s', token)).toMatchObject({
      ok: false,
      code: 'INVALID_PICK_TOKEN'
    });
  });

  it('lists only managed regular vault videos and resolves opaque IDs back into verified items', async () => {
    const fixture = createFixture();
    const mediaDir = path.join(fixture.vaultRoot, 'media', 'videos');
    const lectureBytes = Buffer.from('vault-lecture-bytes');
    writeVideo(fixture, 'vault/media/videos/lecture.mp4', lectureBytes);
    writeVideo(fixture, 'vault/media/videos/extra.mkv', Buffer.from('vault-extra-bytes'));
    writeVideo(fixture, 'vault/media/videos/notes.txt', Buffer.from('not-video'));
    writeVideo(fixture, 'vault/media/videos/empty.mp4', Buffer.alloc(0));
    const outside = writeVideo(fixture, 'outside/evil.mp4', Buffer.from('outside-video'));
    fs.symlinkSync(outside, path.join(mediaDir, 'link.mp4'));
    fs.symlinkSync(path.dirname(outside), path.join(mediaDir, 'linked-dir'));

    const listed = fixture.service.listVaultVideos() as DeskVaultVideoListResult;
    expect(listed.ok).toBe(true);
    if (!listed.ok) throw new Error(listed.error);
    expect(listed.videos.map((video) => video.displayName)).toEqual(['extra.mkv', 'lecture.mp4']);
    for (const video of listed.videos) {
      expect(Object.keys(video).sort()).toEqual(['displayName', 'id']);
      expect(video.displayName).not.toContain(fixture.root);
      expect(video.id).toMatch(/^vaultvid_[0-9a-f]{32}$/);
    }
    const lecture = listed.videos.find((video) => video.displayName === 'lecture.mp4')!;
    const addedVault = expectBatchOk(
      await fixture.service.addBatch({ vaultVideoId: lecture.id }, 's')
    );
    expect(addedVault.added).toBe(1);
    const row = getAllItems(fixture)[0]!;
    expect(row.source_key).toBe(`local:sha256:${sha256Hex(lectureBytes)}`);
    expect(row.vault_rel_path).toBe('media/videos/lecture.mp4');
    expect(row.local_path).toBe(path.join(mediaDir, 'lecture.mp4'));
    expect(row.sha256).toBe(sha256Hex(lectureBytes));
    expect(row.bytes).toBe(lectureBytes.length);

    const forged = expectBatchOk(
      await fixture.service.addBatch({ vaultVideoId: 'vaultvid_00000000000000000000000000000000' })
    );
    expect(forged.invalid).toBe(1);
    expect(forged.details[0]!.reason).toBe('invalid_vault_video');
    const rawPathAttempt = expectBatchOk(
      await fixture.service.addBatch({ vaultVideoId: 'media/videos/extra.mkv' })
    );
    expect(rawPathAttempt.invalid).toBe(1);

    const forbidden = await fixture.service.addBatch({
      localPath: '/tmp/evil.mp4'
    } as never);
    expect(forbidden).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
  });

  it('reconciles legacy local tasks without digests in memory and links them', async () => {
    const fixture = createFixture();
    const bytes = Buffer.from('legacy-local-task-video');
    const localPath = writeVideo(fixture, 'legacy/task.mp4', bytes);
    const taskId = createLocalTask(fixture, {
      id: 'task_legacy_link',
      status: 'ready_for_agent',
      localPath
    });
    const token = fixture.service.issueLocalPickToken('legacy-sender', [localPath])!;
    const result = expectBatchOk(
      await fixture.service.addBatch({ localPickToken: token }, 'legacy-sender')
    );
    expect(result.linkedExisting).toBe(1);
    expect(result.details[0]!.taskId).toBe(taskId);
    const row = getAllItems(fixture)[0]!;
    expect(row.task_id).toBe(taskId);
    expect(row.sha256).toBe(sha256Hex(bytes));
  });

  it('blocks a distilled local video by hash but allows a changed file identity at the same path', async () => {
    const fixture = createFixture();
    const originalBytes = Buffer.from('local-distilled-before');
    const localPath = writeVideo(fixture, 'local-distilled/clip.mp4', originalBytes);
    createLocalTask(fixture, {
      id: 'task_local_block',
      packId: 'pack-local-block',
      status: 'distilled',
      localPath,
      sha256: sha256Hex(originalBytes),
      bytes: originalBytes.length
    });
    const firstToken = fixture.service.issueLocalPickToken('local-sender', [localPath])!;
    const blocked = expectBatchOk(
      await fixture.service.addBatch({ localPickToken: firstToken }, 'local-sender')
    );
    expect(blocked.skippedDistilled).toBe(1);
    expect(blocked.details[0]!.message).toContain('已蒸馏 · 笔记待找回');

    const replacement = Buffer.from('local-replaced-after');
    fs.writeFileSync(localPath, replacement);
    const secondToken = fixture.service.issueLocalPickToken('local-sender', [localPath])!;
    const added = expectBatchOk(
      await fixture.service.addBatch({ localPickToken: secondToken }, 'local-sender')
    );
    expect(added.added).toBe(1);
    expect(added.details[0]!.sourceKey).toBe(`local:sha256:${sha256Hex(replacement)}`);
    const rows = getAllItems(fixture);
    expect(rows).toHaveLength(2);
    const oldCredential = rows.find(
      (row) => row.source_key === `local:sha256:${sha256Hex(originalBytes)}`
    )!;
    expect(oldCredential.hidden).toBe(1);
    expect(oldCredential.distilled_at).toBeTruthy();
    const replacementRow = rows.find(
      (row) => row.source_key === `local:sha256:${sha256Hex(replacement)}`
    )!;
    expect(replacementRow.hidden).toBe(0);
    expect(replacementRow.sha256).toBe(sha256Hex(replacement));
  });

  it('keeps note path helpers strict', () => {
    expect(isSafeVaultNoteRelPath('notes/a/b/c.md')).toBe(true);
    expect(isSafeVaultNoteRelPath('../notes/a.md')).toBe(false);
    expect(isSafeVaultNoteRelPath('/notes/a.md')).toBe(false);
    expect(isSafeVaultNoteRelPath('notes/a/b.txt')).toBe(false);
    expect(isSafeVaultNoteRelPath('notes/a/../b.md')).toBe(false);
  });
});

describe('iPhone-style IPC registration and strict argument boundaries', () => {
  function setupIpc(
    fixture: Fixture,
    options: Parameters<typeof registerStudyDeskHomeIpc>[2] = {}
  ) {
    const mock = createIpcMock();
    const dispose = registerStudyDeskHomeIpc(mock.target, fixture.service, options);
    return { ...mock, dispose };
  }

  it('registers all desk channels and removes them on dispose', () => {
    const fixture = createFixture();
    const ipc = setupIpc(fixture);
    expect(Array.from(ipc.handlers.keys()).sort()).toEqual([...DESK_IPC_CHANNEL_LIST].sort());
    ipc.dispose();
    expect(ipc.handlers.size).toBe(0);
    expect(new Set(ipc.removed)).toEqual(new Set(DESK_IPC_CHANNEL_LIST));
  });

  it('enforces optional trusted sender guard and snapshot shape', async () => {
    const fixture = createFixture();
    let trusted = true;
    const ipc = setupIpc(fixture, { isTrustedSender: () => trusted });
    const snapshot = (await ipc.invoke(DESK_IPC_CHANNELS.snapshot, {})) as {
      projects: unknown[];
      items: unknown[];
    };
    expect(Array.isArray(snapshot.projects)).toBe(true);
    expect(Array.isArray(snapshot.items)).toBe(true);
    trusted = false;
    const denied = (await ipc.invoke(DESK_IPC_CHANNELS.snapshot, {})) as {
      ok: boolean;
      code: string;
    };
    expect(denied).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
  });

  it('exposes only id, name and archivedAt from the read-only project summaries channel', async () => {
    const fixture = createFixture();
    const active = fixture.service.saveProject({ name: '只读活跃项目' });
    const archived = fixture.service.saveProject({ name: '只读归档项目' });
    expect(active.ok && archived.ok).toBe(true);
    if (!active.ok || !archived.ok) return;
    expect(fixture.service.archiveProject(archived.project.id).ok).toBe(true);
    const ipc = setupIpc(fixture);
    const summaries = (await ipc.invoke(DESK_IPC_CHANNELS.listProjectSummaries, {})) as Array<
      Record<string, unknown>
    >;
    expect(summaries).toHaveLength(2);
    for (const summary of summaries) {
      expect(Object.keys(summary).sort()).toEqual(['archivedAt', 'id', 'name']);
    }
    expect(summaries.find((summary) => summary.id === active.project.id)).toMatchObject({
      name: '只读活跃项目',
      archivedAt: null
    });
    expect(summaries.find((summary) => summary.id === archived.project.id)).toMatchObject({
      name: '只读归档项目',
      archivedAt: expect.any(String)
    });
  });

  it('issues picker tokens from the main picker and binds them to the sender', async () => {
    const fixture = createFixture();
    const video = writeVideo(fixture, 'ipc/pick.mp4', Buffer.from('ipc-pick-video'));
    const pick = vi.fn(async () => ({ canceled: false, filePaths: [video] }));
    const ipc = setupIpc(fixture, { pickLocalVideos: pick });
    const event = { sender: { id: 101 } };
    const picked = (await ipc.invoke(DESK_IPC_CHANNELS.pickLocal, event)) as DeskPickLocalResult;
    expect(picked.ok).toBe(true);
    expect(picked.token).toBeTruthy();
    expect(picked.fileCount).toBe(1);
    expect(picked.expiresAt).toBeTruthy();
    expect(pick).toHaveBeenCalledTimes(1);

    const wrongSender = (await ipc.invoke(
      DESK_IPC_CHANNELS.addBatch,
      { sender: { id: 102 } },
      { localPickToken: picked.token! }
    )) as DeskBatchAddResult;
    expect(wrongSender.invalid).toBe(1);
    const added = (await ipc.invoke(DESK_IPC_CHANNELS.addBatch, event, {
      localPickToken: picked.token!
    })) as DeskBatchAddResult;
    expect(added.added).toBe(1);

    const rejectedRaw = (await ipc.invoke(DESK_IPC_CHANNELS.addBatch, event, {
      localPickToken: picked.token!,
      localPath: video
    })) as DeskBatchAddResult;
    expect(rejectedRaw).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    expect(rejectedRaw.added).toBe(0);

    const canceledIpc = setupIpc(fixture, {
      pickLocalVideos: async () => ({ canceled: true, filePaths: [] })
    });
    const canceled = (await canceledIpc.invoke(
      DESK_IPC_CHANNELS.pickLocal,
      event
    )) as DeskPickLocalResult;
    expect(canceled).toMatchObject({ ok: false, canceled: true });

    const badPicker = setupIpc(fixture, {
      pickLocalVideos: async () => ({ canceled: false, filePaths: [video, '/missing/x.mp4'] })
    });
    const invalidPick = (await badPicker.invoke(
      DESK_IPC_CHANNELS.pickLocal,
      event
    )) as DeskPickLocalResult;
    expect(invalidPick).toMatchObject({ ok: false, code: 'INVALID_LOCAL_VIDEO' });
    const notReady = setupIpc(fixture);
    expect(await notReady.invoke(DESK_IPC_CHANNELS.pickLocal, event)).toMatchObject({
      ok: false,
      code: 'NOT_READY'
    });
  });

  it('strictly validates update, hide, project, vault list and batch payloads', async () => {
    const fixture = createFixture();
    const ipc = setupIpc(fixture);
    const added = (await ipc.invoke(
      DESK_IPC_CHANNELS.addBatch,
      {},
      { text: '待办一' }
    )) as DeskBatchAddResult;
    const itemId = added.details[0]!.itemId!;

    const badUpdate = (await ipc.invoke(
      DESK_IPC_CHANNELS.updateItem,
      {},
      {
        id: itemId,
        hidden: 0
      }
    )) as { ok: boolean; code: string };
    expect(badUpdate).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    const okUpdate = (await ipc.invoke(
      DESK_IPC_CHANNELS.updateItem,
      {},
      {
        id: itemId,
        title: '更新后的待办',
        todoDone: true
      }
    )) as { ok: boolean };
    expect(okUpdate.ok).toBe(true);

    const hiddenByString = (await ipc.invoke(DESK_IPC_CHANNELS.hideItem, {}, itemId)) as {
      ok: boolean;
    };
    expect(hiddenByString.ok).toBe(true);

    const badProject = (await ipc.invoke(
      DESK_IPC_CHANNELS.saveProject,
      {},
      {
        name: '项目',
        archivedAt: 'now'
      }
    )) as { ok: boolean; code: string };
    expect(badProject).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    const saved = (await ipc.invoke(
      DESK_IPC_CHANNELS.saveProject,
      {},
      {
        name: 'IPC 项目',
        color: 3,
        startDate: '2026-12-01',
        targetDate: '2026-12-20'
      }
    )) as DeskSaveProjectResult;
    expect(saved.ok).toBe(true);
    if (!saved.ok) throw new Error(saved.error);
    const archived = (await ipc.invoke(
      DESK_IPC_CHANNELS.archiveProject,
      {},
      { projectId: saved.project.id }
    )) as { ok: boolean };
    expect(archived.ok).toBe(true);

    const badVaultListArgs = (await ipc.invoke(
      DESK_IPC_CHANNELS.listVaultVideos,
      {},
      fixture.vaultRoot
    )) as { ok: boolean; code: string };
    expect(badVaultListArgs).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    const vaultList = (await ipc.invoke(
      DESK_IPC_CHANNELS.listVaultVideos,
      {}
    )) as DeskVaultVideoListResult;
    expect(vaultList.ok).toBe(true);
  });

  it('accepts itemId only for open/start channels and resolves stored sources safely', async () => {
    const fixture = createFixture();
    const openSource = vi.fn(async () => ({ ok: true as const }));
    const openNote = vi.fn(async () => ({ ok: true as const }));
    const startDistill = vi.fn(async () => ({ ok: true as const }));
    const ipc = setupIpc(fixture, { openSource, openNote, startDistill });

    const added = (await ipc.invoke(
      DESK_IPC_CHANNELS.addBatch,
      {},
      {
        entries: [
          { kind: 'web_video', url: 'https://m.bilibili.com/video/BV1StArTiPsT?p=2&t=30' },
          { kind: 'todo', text: '纯待办' }
        ]
      }
    )) as DeskBatchAddResult;
    const webId = added.details[0]!.itemId!;
    const todoId = added.details[1]!.itemId!;

    expect(await ipc.invoke(DESK_IPC_CHANNELS.openSource, {}, webId)).toMatchObject({ ok: true });
    expect(openSource).toHaveBeenCalledTimes(1);
    const target = openSource.mock.calls[0]![0] as {
      itemId: string;
      sourceUrl: string;
      localPath: string | null;
    };
    expect(target.itemId).toBe(webId);
    // Original opening URL is preserved (the tracking param was kept for opening).
    expect(target.sourceUrl).toBe('https://m.bilibili.com/video/BV1StArTiPsT?p=2&t=30');
    expect(target.localPath).toBeNull();

    // Object with only itemId is tolerated, but any extra field/path is rejected.
    expect(await ipc.invoke(DESK_IPC_CHANNELS.openSource, {}, { itemId: webId })).toMatchObject({
      ok: true
    });
    expect(openSource).toHaveBeenCalledTimes(2);
    const rejectedPath = (await ipc.invoke(
      DESK_IPC_CHANNELS.openSource,
      {},
      {
        itemId: webId,
        localPath: '/tmp/evil.mp4'
      }
    )) as { ok: boolean; code: string };
    expect(rejectedPath).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    expect(openSource).toHaveBeenCalledTimes(2);

    const todoOpen = (await ipc.invoke(DESK_IPC_CHANNELS.openSource, {}, todoId)) as {
      ok: boolean;
      code: string;
    };
    expect(todoOpen.ok).toBe(false);

    const badStart = (await ipc.invoke(
      DESK_IPC_CHANNELS.startDistill,
      {},
      {
        itemId: webId,
        sourceUrl: 'https://evil.example/'
      }
    )) as { ok: boolean; code: string };
    expect(badStart).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    expect(startDistill).not.toHaveBeenCalled();
  });

  it('resolves local and vault video sources from stored item data, not renderer paths', async () => {
    const fixture = createFixture();
    const openSource = vi.fn(async () => ({ ok: true as const }));
    const ipc = setupIpc(fixture, { openSource });
    const vaultBytes = Buffer.from('ipc-vault-video');
    const vaultAbs = writeVideo(fixture, 'vault/media/videos/ipc.mp4', vaultBytes);
    const listed = (await ipc.invoke(
      DESK_IPC_CHANNELS.listVaultVideos,
      {}
    )) as DeskVaultVideoListResult;
    expect(listed.ok).toBe(true);
    if (!listed.ok) throw new Error(listed.error);
    expect(listed.videos).toHaveLength(1);
    expect(listed.videos[0]!.displayName).toBe('ipc.mp4');
    expect(listed.videos[0]!.id).toMatch(/^vaultvid_[0-9a-f]{32}$/);
    const added = (await ipc.invoke(
      DESK_IPC_CHANNELS.addBatch,
      {},
      { vaultVideoId: listed.videos[0]!.id }
    )) as DeskBatchAddResult;
    expect(added.added).toBe(1);
    const itemId = added.details[0]!.itemId!;
    expect(await ipc.invoke(DESK_IPC_CHANNELS.openSource, {}, itemId)).toMatchObject({ ok: true });
    expect(openSource.mock.calls[0]![0]).toMatchObject({
      itemId,
      kind: 'local_video',
      localPath: vaultAbs,
      vaultRelPath: 'media/videos/ipc.mp4'
    });
    expect(getAllItems(fixture)[0]!.bytes).toBe(vaultBytes.length);

    fs.rmSync(vaultAbs);
    const missing = (await ipc.invoke(DESK_IPC_CHANNELS.openSource, {}, itemId)) as {
      ok: boolean;
      code: string;
    };
    expect(missing).toMatchObject({ ok: false, code: 'INVALID_LOCAL_VIDEO' });
    expect(openSource).toHaveBeenCalledTimes(1);
  });

  it('start-distill reuses active tasks, rechecks distilled status, and attaches a returned task', async () => {
    const fixture = createFixture();
    let hookTaskId = '';
    const startDistill = vi.fn(async (target: { sourceUrl: string | null; itemId: string }) => {
      if (target.sourceUrl?.includes('/start-hook')) {
        hookTaskId = fixture.taskStore.createTask({
          id: 'task_start_hook',
          packId: 'pack-start',
          kind: 'web_distill',
          status: 'queued',
          title: '启动的任务',
          sourceUrl: target.sourceUrl,
          day: '2026-12-28'
        }).id;
        return { ok: true as const, taskId: hookTaskId, packId: 'pack-start' };
      }
      return { ok: true as const };
    });
    const ipc = setupIpc(fixture, { startDistill });
    const added = (await ipc.invoke(
      DESK_IPC_CHANNELS.addBatch,
      {},
      {
        entries: [{ kind: 'web_video', url: 'https://example.com/start-hook' }]
      }
    )) as DeskBatchAddResult;
    const itemId = added.details[0]!.itemId!;
    const started = (await ipc.invoke(DESK_IPC_CHANNELS.startDistill, {}, itemId)) as {
      ok: boolean;
      taskId: string;
    };
    expect(started).toMatchObject({ ok: true, taskId: 'task_start_hook' });
    expect(startDistill).toHaveBeenCalledTimes(1);
    expect(getAllItems(fixture).find((row) => row.id === itemId)?.task_id).toBe('task_start_hook');

    // Active linked task is reused without invoking the hook again.
    const reused = (await ipc.invoke(DESK_IPC_CHANNELS.startDistill, {}, itemId)) as {
      ok: boolean;
      reused?: boolean;
      taskId?: string;
    };
    expect(reused).toMatchObject({ ok: true, reused: true, taskId: 'task_start_hook' });
    expect(startDistill).toHaveBeenCalledTimes(1);

    // Distilled source is rejected before any hook.
    fixture.taskStore.updateTask({ id: 'task_start_hook', status: 'distilled' });
    const blocked = (await ipc.invoke(DESK_IPC_CHANNELS.startDistill, {}, itemId)) as {
      ok: boolean;
      code: string;
    };
    expect(blocked).toMatchObject({ ok: false, code: 'ALREADY_DISTILLED' });
    expect(startDistill).toHaveBeenCalledTimes(1);

    // When no hook is configured, a fresh item returns NOT_READY.
    const noHookIpc = setupIpc(fixture);
    const fresh = (await noHookIpc.invoke(
      DESK_IPC_CHANNELS.addBatch,
      {},
      {
        entries: [{ kind: 'web_video', url: 'https://example.com/no-hook' }]
      }
    )) as DeskBatchAddResult;
    expect(
      await noHookIpc.invoke(DESK_IPC_CHANNELS.startDistill, {}, fresh.details[0]!.itemId)
    ).toMatchObject({ ok: false, code: 'NOT_READY' });
  });

  it('opens only scan-verified notes and reports missing notes without invoking hooks', async () => {
    const fixture = createFixture();
    const openNote = vi.fn(async () => ({ ok: true as const }));
    const ipc = setupIpc(fixture, { openNote });
    const taskId = createWebTask(fixture, {
      id: 'task_ipc_note',
      packId: 'pack-ipc-note',
      status: 'ready_for_agent',
      sourceUrl: 'https://example.com/ipc-note'
    });
    const added = (await ipc.invoke(
      DESK_IPC_CHANNELS.addBatch,
      {},
      {
        entries: [{ kind: 'web_video', url: 'https://example.com/ipc-note' }]
      }
    )) as DeskBatchAddResult;
    const itemId = added.details[0]!.itemId!;
    expect(added.linkedExisting).toBe(1);
    const noteRel = writeNote(fixture, 'notes/IPC/课程/成品.md', {
      taskId,
      packId: 'pack-ipc-note'
    });
    fixture.taskStore.updateTask({ id: taskId, status: 'distilled' });
    const opened = (await ipc.invoke(DESK_IPC_CHANNELS.openNote, {}, itemId)) as { ok: boolean };
    expect(opened.ok).toBe(true);
    expect(openNote).toHaveBeenCalledTimes(1);
    expect(openNote.mock.calls[0]![0]).toMatchObject({
      itemId,
      taskId,
      packId: 'pack-ipc-note',
      relPath: noteRel,
      vaultRoot: fixture.vaultRoot
    });

    fs.rmSync(path.join(fixture.vaultRoot, ...noteRel.split('/')));
    const missing = (await ipc.invoke(DESK_IPC_CHANNELS.openNote, {}, itemId)) as {
      ok: boolean;
      code: string;
      error: string;
    };
    expect(missing).toMatchObject({ ok: false, code: 'NOTE_MISSING' });
    expect(missing.error).toContain('已蒸馏 · 笔记待找回');
    expect(openNote).toHaveBeenCalledTimes(1);

    const rawNoteArg = (await ipc.invoke(
      DESK_IPC_CHANNELS.openNote,
      {},
      {
        relPath: noteRel
      }
    )) as { ok: boolean; code: string };
    expect(rawNoteArg).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    expect(openNote).toHaveBeenCalledTimes(1);
  });
});
