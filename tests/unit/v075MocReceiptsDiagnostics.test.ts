import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildBacklinkIndex,
  buildCourseMocMarkdown,
  extractWikilinks,
  writeCourseMoc,
  type CourseMocInput
} from '../../src/entities/notes/courseMoc';
import type { NoteSummary } from '../../src/entities/notes/notesVault';
import {
  DEFAULT_MAX_REVISIONS_PER_NOTE,
  OPERATION_ID_CONFLICT_ERROR,
  OperationReceiptStore,
  computeRequestHash,
  type OperationReceiptStoreOptions
} from '../../src/entities/store/operationReceipts';
import {
  createLightweightBackup,
  runHealthDiagnostics,
  validateLightweightBackup,
  type BackupManifest
} from '../../src/entities/store/diagnostics';

const COURSE = '数据结构（第 3 版）';
const SUBJECT = '数据结构';
const PREVIEW_REL = `notes/${SUBJECT}/${COURSE}/12.2 二叉树的中序遍历-预习.md`;
const REVIEW_REL = `notes/${SUBJECT}/${COURSE}/12.2 二叉树的中序遍历-复习.md`;
const NEXT_PREVIEW_REL = `notes/${SUBJECT}/${COURSE}/13.1 二叉树的遍历-预习.md`;
const LESSON_122 = '12.2 二叉树的中序遍历';
const LESSON_131 = '13.1 二叉树的遍历';
const NOTE_PREVIEW_CONTENT = '# 12.2 二叉树的中序遍历 · 预习\n\n二叉树的中序遍历。\n';
const NOTE_REVIEW_CONTENT = '# 12.2 二叉树的中序遍历 · 复习\n\n遍历顺序复习。\n';

let tmpRoot = '';

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-w42-'));
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function sha256(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function makeNote(
  overrides: Partial<NoteSummary> & { relPath: string; lesson: string }
): NoteSummary {
  const stem = path.posix.basename(overrides.relPath).replace(/\.md$/i, '');
  return {
    kind: 'preview',
    subject: SUBJECT,
    course: COURSE,
    title: stem,
    bytes: 256,
    updatedAt: '2026-12-24T10:00:00.000Z',
    ...overrides
  };
}

function mocInput(overrides: Partial<CourseMocInput> = {}): CourseMocInput {
  return {
    subject: SUBJECT,
    course: COURSE,
    notes: [
      makeNote({
        relPath: PREVIEW_REL,
        lesson: LESSON_122,
        kind: 'preview',
        title: '二叉树的中序遍历'
      }),
      makeNote({
        relPath: REVIEW_REL,
        lesson: LESSON_122,
        kind: 'review',
        title: '二叉树的中序遍历 · 复习'
      })
    ],
    generatedAt: '2026-12-25T09:30:00.000+08:00',
    ...overrides
  };
}

function createReceiptStore(options: OperationReceiptStoreOptions = {}): OperationReceiptStore {
  const store = new OperationReceiptStore(path.join(tmpRoot, 'studydesk.db'), options);
  store.init();
  return store;
}

function createStoreDatabase(name = 'store'): { storeRoot: string; dbPath: string } {
  const storeRoot = path.join(tmpRoot, name);
  fs.mkdirSync(path.join(storeRoot, 'assets'), { recursive: true });
  const dbPath = path.join(storeRoot, 'studydesk.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE cards (id TEXT PRIMARY KEY, day TEXT NOT NULL);
    CREATE TABLE distill_tasks (id TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE lesson_notes (lesson_key TEXT PRIMARY KEY);
    INSERT INTO cards (id, day) VALUES ('c1', '2026-12-25'), ('c2', '2026-12-25');
    INSERT INTO distill_tasks (id, status) VALUES ('t1', 'done');
    INSERT INTO lesson_notes (lesson_key) VALUES ('k1'), ('k2'), ('k3');
  `);
  db.close();
  return { storeRoot, dbPath };
}

function createVault(name: string, files: Record<string, string> = {}): string {
  const vaultRoot = path.join(tmpRoot, name);
  fs.mkdirSync(vaultRoot, { recursive: true });
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(vaultRoot, ...relPath.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return vaultRoot;
}

function setupBackupFixture(): {
  dbPath: string;
  storeRoot: string;
  vaultRoot: string;
  backupRoot: string;
} {
  const { storeRoot, dbPath } = createStoreDatabase();
  const vaultRoot = createVault('vault', {
    [PREVIEW_REL]: NOTE_PREVIEW_CONTENT,
    [REVIEW_REL]: NOTE_REVIEW_CONTENT
  });
  fs.writeFileSync(path.join(vaultRoot, 'config.json'), '{"token":"dummy-secret"}');
  fs.writeFileSync(path.join(vaultRoot, 'settings.json'), '{"apiKey":"dummy-secret"}');
  fs.writeFileSync(path.join(vaultRoot, '.env'), 'SECRET=dummy');
  fs.writeFileSync(path.join(vaultRoot, 'lecture.mp4'), 'raw-video-bytes');
  fs.writeFileSync(path.join(vaultRoot, 'notes', 'raw.wav'), 'raw-audio-bytes');
  const backupRoot = path.join(tmpRoot, 'backups');
  return { dbPath, storeRoot, vaultRoot, backupRoot };
}

function listFilesRecursive(root: string): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else files.push(path.relative(root, abs).split(path.sep).join('/'));
    }
  };
  walk(root);
  return files.sort();
}

describe('courseMoc · extractWikilinks', () => {
  it('extracts plain, aliased and heading wikilink targets, deduplicated in order', () => {
    const markdown =
      '先看 [[二叉树]]，再看 [[图遍历|遍历]]，然后 [[动态规划#状态转移|DP]]，重复 [[二叉树]] 与 [[图遍历#小节]]。';
    expect(extractWikilinks(markdown)).toEqual(['二叉树', '图遍历', '动态规划']);
  });

  it('skips fenced code blocks using backticks and tildes', () => {
    const markdown = [
      '正文 [[A]]。',
      '```ts',
      'const doc = "[[FencedBacktick]]";',
      '```',
      '~~~md',
      '[[FencedTilde]]',
      '~~~',
      '结尾 [[B]]'
    ].join('\n');
    expect(extractWikilinks(markdown)).toEqual(['A', 'B']);
  });

  it('skips inline code spans with single and multi-backtick delimiters', () => {
    const markdown =
      '正文 [[A]] 与 `[[InlineOne]]`，还有 ``[[InlineTwo]]``，以及 ```[[InlineThree]]```，然后 [[B]]。';
    expect(extractWikilinks(markdown)).toEqual(['A', 'B']);
  });

  it('normalizes escaped table pipes, headings, .md suffixes and whitespace', () => {
    const markdown = [
      '| 表 | [[笔记/子目录/目标.md\\|别名]] |',
      '[[ #只有标题 ]] 与 [[目标 # 小节 | 别名]]',
      '[[  带  空格  |alias]] 与 [[目标]]'
    ].join('\n');
    expect(extractWikilinks(markdown)).toEqual(['笔记/子目录/目标', '目标', '带 空格']);
  });

  it('treats an unclosed fence as code and keeps unmatched backticks literal', () => {
    expect(extractWikilinks('```\n[[Hidden]]\n[[AlsoHidden]]')).toEqual([]);
    expect(extractWikilinks('unmatched `tick still sees [[Visible]]')).toEqual(['Visible']);
  });
});

describe('courseMoc · buildBacklinkIndex', () => {
  it('maps target stem/title/relPath to deduplicated, sorted referencing notes', () => {
    const index = buildBacklinkIndex([
      {
        relPath: PREVIEW_REL,
        title: '二叉树的中序遍历',
        body: '先看 [[13.1 二叉树的遍历-预习|遍历]]，再看 [[二叉树的遍历]]，重复 [[13.1 二叉树的遍历-预习]]。'
      },
      {
        relPath: NEXT_PREVIEW_REL,
        title: '二叉树的遍历',
        body: `前置 [[二叉树的中序遍历]]，自引用 [[13.1 二叉树的遍历-预习]]，代码 \`[[${PREVIEW_REL}]]\``
      },
      {
        relPath: REVIEW_REL,
        title: '二叉树的中序遍历 · 复习',
        body: `参见 [[${NEXT_PREVIEW_REL}]]。`
      }
    ]);

    const expectedForNext = [
      { fromRelPath: REVIEW_REL, fromTitle: '二叉树的中序遍历 · 复习' },
      { fromRelPath: PREVIEW_REL, fromTitle: '二叉树的中序遍历' }
    ];
    expect(index['13.1 二叉树的遍历-预习']).toEqual(expectedForNext);
    expect(index['二叉树的遍历']).toEqual(expectedForNext);
    expect(index[NEXT_PREVIEW_REL]).toEqual(expectedForNext);
    expect(index['二叉树的中序遍历']).toEqual([
      { fromRelPath: NEXT_PREVIEW_REL, fromTitle: '二叉树的遍历' }
    ]);
    expect(
      index['13.1 二叉树的遍历-预习']?.some((entry) => entry.fromRelPath === NEXT_PREVIEW_REL)
    ).toBe(false);
  });

  it('ignores self links, code fences/spans and unresolved targets', () => {
    const index = buildBacklinkIndex([
      {
        relPath: PREVIEW_REL,
        title: '二叉树的中序遍历',
        body: [
          '自引用 [[二叉树的中序遍历]]。',
          '`[[13.1 二叉树的遍历-预习]]` 是行内代码。',
          '```',
          '[[13.1 二叉树的遍历-预习]]',
          '```',
          '未知 [[完全不存在]]。'
        ].join('\n')
      },
      { relPath: NEXT_PREVIEW_REL, title: '二叉树的遍历', body: '没有任何链接。' }
    ]);
    expect(index['二叉树的中序遍历']).toEqual([]);
    expect(index['二叉树的遍历']).toEqual([]);
    expect(index['完全不存在']).toBeUndefined();
  });

  it('is deterministic regardless of input note order and duplicate relPaths', () => {
    const notes = [
      { relPath: PREVIEW_REL, title: '二叉树的中序遍历', body: '[[二叉树的遍历]]' },
      { relPath: NEXT_PREVIEW_REL, title: '二叉树的遍历', body: '[[二叉树的中序遍历]]' },
      { relPath: PREVIEW_REL, title: '重复条目应被忽略', body: '[[二叉树的遍历]]' }
    ];
    const forward = buildBacklinkIndex(notes);
    const reversed = buildBacklinkIndex([...notes].reverse());
    expect(reversed).toEqual(forward);
    expect(forward['二叉树的遍历']).toEqual([
      { fromRelPath: PREVIEW_REL, fromTitle: '二叉树的中序遍历' }
    ]);
  });
});

describe('courseMoc · buildCourseMocMarkdown', () => {
  it('renders YAML frontmatter, lecture index, concept links and issue sections', () => {
    const markdown = buildCourseMocMarkdown(
      mocInput({
        openIssues: [
          {
            id: 'iss_abc123',
            title: '遍历顺序待确认',
            summary: '字幕与截图对后序遍历描述不一致',
            severity: 'high',
            lesson: LESSON_122
          },
          { id: 'iss_def456', summary: '尚未核对时间复杂度结论' }
        ]
      })
    );

    expect(markdown.startsWith('---\n')).toBe(true);
    expect(markdown).toContain('type: course_moc');
    expect(markdown).toContain(`subject: "${SUBJECT}"`);
    expect(markdown).toContain(`course: "${COURSE}"`);
    expect(markdown).toContain('generated_by: studydesk');
    expect(markdown).toContain('updated_at: 2026-12-25');
    expect(markdown).not.toContain('T09:30:00');
    expect(markdown).toContain('## 讲次索引');
    expect(markdown).toContain('## 跨讲概念链接');
    expect(markdown).toContain('## 待证与未决问题');
    expect(markdown).toContain('**iss_abc123**');
    expect(markdown).toContain('**iss_def456**');
    expect(markdown).toContain('遍历顺序待确认');
    expect(markdown).toContain('严重程度：high');
    expect(markdown.endsWith('\n')).toBe(true);
  });

  it('groups 预习 and 复习 wikilinks in the lecture table with table-safe aliases', () => {
    const markdown = buildCourseMocMarkdown(mocInput());
    const tableLines = markdown.split('\n').filter((line) => line.startsWith('|'));
    expect(tableLines[0]).toBe('| 讲次 | 预习 | 复习 |');
    expect(tableLines[1]).toBe('| --- | --- | --- |');
    expect(tableLines[2]).toContain('12.2 二叉树的中序遍历');
    expect(tableLines[2]).toContain('[[12.2 二叉树的中序遍历-预习\\|二叉树的中序遍历]]');
    expect(tableLines[2]).toContain('[[12.2 二叉树的中序遍历-复习\\|二叉树的中序遍历 · 复习]]');
    expect(tableLines[2]?.split(/(?<!\\)\|/).length).toBe(5);
  });

  it('adds a 笔记 column when present and filters out _MOC.md itself', () => {
    const withOther = buildCourseMocMarkdown(
      mocInput({
        notes: [
          ...mocInput().notes,
          makeNote({
            relPath: `notes/${SUBJECT}/${COURSE}/12.2 补充-其他.md`,
            lesson: LESSON_122,
            kind: 'other',
            title: '补充材料'
          }),
          makeNote({
            relPath: `notes/${SUBJECT}/${COURSE}/_MOC.md`,
            lesson: '_MOC',
            kind: 'other',
            title: '课程地图'
          })
        ]
      })
    );
    expect(withOther).toContain('| 讲次 | 笔记 | 预习 | 复习 |');
    expect(withOther).toContain('补充材料');
    expect(withOther).not.toContain('[[_MOC]]');
    expect(withOther).toContain('共 3 篇笔记');
  });

  it('renders cross-lecture concept links and drops intra-lecture-only backlinks', () => {
    const preview = makeNote({
      relPath: PREVIEW_REL,
      lesson: LESSON_122,
      kind: 'preview',
      title: '二叉树的中序遍历'
    });
    const review = makeNote({
      relPath: REVIEW_REL,
      lesson: LESSON_122,
      kind: 'review',
      title: '二叉树的中序遍历 · 复习'
    });
    const next = makeNote({
      relPath: NEXT_PREVIEW_REL,
      lesson: LESSON_131,
      kind: 'preview',
      title: '二叉树的遍历'
    });
    const markdown = buildCourseMocMarkdown(
      mocInput({
        notes: [preview, review, next],
        backlinks: {
          [PREVIEW_REL]: [{ fromRelPath: NEXT_PREVIEW_REL, fromTitle: '13.1 二叉树的遍历' }],
          [REVIEW_REL]: [{ fromRelPath: PREVIEW_REL, fromTitle: '12.2 二叉树的中序遍历' }]
        }
      })
    );
    const conceptSection =
      markdown.split('## 跨讲概念链接')[1]?.split('## 待证与未决问题')[0] ?? '';
    expect(conceptSection).toContain('12.2 二叉树的中序遍历-预习');
    expect(conceptSection).toContain('13.1 二叉树的遍历-预习');
    expect(conceptSection).toContain('[[13.1 二叉树的遍历-预习|13.1 二叉树的遍历]]');
    expect(conceptSection).not.toContain('12.2 二叉树的中序遍历-复习');

    const links = extractWikilinks(markdown);
    expect(links).toContain('12.2 二叉树的中序遍历-预习');
    expect(links).toContain('12.2 二叉树的中序遍历-复习');
    expect(links).toContain('13.1 二叉树的遍历-预习');
    expect(links).not.toContain('二叉树的中序遍历');
  });

  it('preserves unique open issue IDs and collapses multi-line text', () => {
    const markdown = buildCourseMocMarkdown(
      mocInput({
        openIssues: [
          { id: 'ISS-42/alpha', summary: '第一行\n第二行', severity: 'medium' },
          { id: 'ISS-42/alpha', summary: '重复 ID 不应重复出现' }
        ]
      })
    );
    expect(markdown).toContain('**ISS-42/alpha**');
    expect(markdown).toContain('第一行 第二行');
    expect(markdown).not.toContain('重复 ID 不应重复出现');
    expect(markdown.match(/ISS-42\/alpha/g)?.length).toBe(1);
  });

  it('handles empty notes and issues gracefully without developer artifacts', () => {
    const markdown = buildCourseMocMarkdown({
      subject: SUBJECT,
      course: COURSE,
      notes: [],
      generatedAt: '2026-01-02T00:00:00Z'
    });
    expect(markdown).toContain('updated_at: 2026-01-02');
    expect(markdown).toContain('目前还没有跨讲概念链接。');
    expect(markdown).toContain('目前没有待证与未决问题。');
    expect(markdown).not.toContain('undefined');
    expect(markdown).not.toContain('[object Object]');
    expect(markdown.endsWith('\n')).toBe(true);
  });

  it('derives the same date-only updated_at from date-only and timestamp inputs', () => {
    const dateOnly = buildCourseMocMarkdown(mocInput({ generatedAt: '2026-12-25' }));
    const timestamp = buildCourseMocMarkdown(mocInput({ generatedAt: '2026-12-25T23:59:59.000Z' }));
    expect(dateOnly).toBe(timestamp);
    expect(dateOnly).toContain('updated_at: 2026-12-25');
    expect(dateOnly).not.toMatch(/updated_at:.*T\d{2}:/);
  });

  it('produces deterministic output and avoids raw ISO timestamps in the body', () => {
    const first = buildCourseMocMarkdown(mocInput());
    const second = buildCourseMocMarkdown(mocInput());
    expect(first).toBe(second);
    const body = first.split('---\n')[2] ?? '';
    expect(body).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
  });
});

describe('courseMoc · writeCourseMoc', () => {
  it('writes notes/<subject>/<course>/_MOC.md atomically with matching bytes and hash', () => {
    const vaultRoot = path.join(tmpRoot, 'vault');
    const input = mocInput();
    const result = writeCourseMoc(vaultRoot, input);
    expect(result.ok).toBe(true);
    expect(result.relPath).toBe(`notes/${SUBJECT}/${COURSE}/_MOC.md`);
    expect(result.absPath).toBe(path.join(vaultRoot, ...result.relPath.split('/')));
    const content = fs.readFileSync(result.absPath, 'utf8');
    expect(content).toBe(buildCourseMocMarkdown(input));
    expect(result.bytes).toBe(Buffer.byteLength(content, 'utf8'));
    expect(result.hash).toBe(sha256(content));
    expect(fs.readdirSync(path.dirname(result.absPath))).toEqual(['_MOC.md']);
  });

  it('overwrites an existing MOC without leaving temp files or touching lecture notes', () => {
    const vaultRoot = createVault('vault', { [PREVIEW_REL]: NOTE_PREVIEW_CONTENT });
    const first = writeCourseMoc(vaultRoot, mocInput());
    expect(first.ok).toBe(true);
    const lecturePath = path.join(vaultRoot, ...PREVIEW_REL.split('/'));
    const lectureBefore = fs.readFileSync(lecturePath, 'utf8');
    const second = writeCourseMoc(
      vaultRoot,
      mocInput({ openIssues: [{ id: 'iss_new', summary: '新的未决问题' }] })
    );
    expect(second.ok).toBe(true);
    expect(second.hash).not.toBe(first.hash);
    expect(fs.readFileSync(first.absPath, 'utf8')).toContain('iss_new');
    expect(fs.readFileSync(lecturePath, 'utf8')).toBe(lectureBefore);
    const entries = fs.readdirSync(path.dirname(first.absPath));
    expect(entries).toContain('_MOC.md');
    expect(entries.some((name) => name.startsWith('.tmp-'))).toBe(false);
  });

  it('rejects path traversal for subject and course without writing anything', () => {
    const vaultRoot = path.join(tmpRoot, 'vault');
    fs.mkdirSync(vaultRoot, { recursive: true });
    const attempts = [
      { subject: '../evil', course: '课程' },
      { subject: '学科', course: '../../evil' },
      { subject: '..', course: '课程' },
      { subject: '学科', course: '..\\..\\evil' },
      { subject: '/absolute', course: '课程' }
    ];
    for (const attempt of attempts) {
      const result = writeCourseMoc(
        vaultRoot,
        mocInput({ subject: attempt.subject, course: attempt.course })
      );
      expect(result.ok).toBe(false);
      expect(result.error).toBeTruthy();
    }
    expect(fs.existsSync(path.join(tmpRoot, 'evil'))).toBe(false);
    expect(fs.existsSync(path.join(vaultRoot, 'notes'))).toBe(false);
  });

  it('sanitizes unsafe filename characters while staying inside the vault', () => {
    const vaultRoot = path.join(tmpRoot, 'vault');
    const result = writeCourseMoc(
      vaultRoot,
      mocInput({ subject: '数据结构:树', course: '第3版*课程?' })
    );
    expect(result.ok).toBe(true);
    expect(result.relPath.startsWith('notes/')).toBe(true);
    expect(result.relPath).not.toMatch(/[:*?"<>|]/);
    expect(path.relative(vaultRoot, result.absPath).startsWith('..')).toBe(false);
    expect(fs.existsSync(result.absPath)).toBe(true);
  });

  it('rejects empty subject or course', () => {
    const vaultRoot = path.join(tmpRoot, 'vault');
    expect(writeCourseMoc(vaultRoot, mocInput({ subject: '   ' })).ok).toBe(false);
    expect(writeCourseMoc(vaultRoot, mocInput({ course: '' })).ok).toBe(false);
    expect(writeCourseMoc('', mocInput()).ok).toBe(false);
  });
});

describe('operationReceipts · computeRequestHash', () => {
  it('is a deterministic canonical SHA-256 independent of object key order', () => {
    const first = computeRequestHash({ b: 1, a: [2, { y: true, x: null }] });
    const reordered = computeRequestHash({ a: [2, { x: null, y: true }], b: 1 });
    expect(first).toBe(reordered);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(computeRequestHash({ a: [1, 2] })).not.toBe(computeRequestHash({ a: [2, 1] }));
    expect(computeRequestHash({ a: 1 })).not.toBe(computeRequestHash({ a: '1' }));
    expect(computeRequestHash({ at: new Date('2026-01-01T00:00:00.000Z') })).toBe(
      computeRequestHash({ at: '2026-01-01T00:00:00.000Z' })
    );
  });

  it('normalizes undefined like JSON does', () => {
    expect(computeRequestHash({ a: undefined, b: 1 })).toBe(computeRequestHash({ b: 1 }));
    expect(computeRequestHash(undefined)).toBe(computeRequestHash(null));
  });
});

describe('operationReceipts · executeIdempotent', () => {
  it('replays an identical request without re-running run()', async () => {
    const store = createReceiptStore();
    try {
      let runs = 0;
      const params = {
        kind: 'lesson.note.save',
        operationId: 'op-1',
        requestPayload: { relPath: PREVIEW_REL, body: '# v1' },
        run: async () => {
          runs += 1;
          return { ok: true, revision: 1 };
        }
      };
      const first = await store.executeIdempotent(params);
      expect(first).toEqual({ replayed: false, result: { ok: true, revision: 1 } });
      const replay = await store.executeIdempotent({
        ...params,
        requestPayload: { body: '# v1', relPath: PREVIEW_REL },
        run: () => {
          runs += 1;
          throw new Error('replay 不应重新执行 run()');
        }
      });
      expect(replay).toEqual({ replayed: true, result: { ok: true, revision: 1 } });
      expect(runs).toBe(1);
    } finally {
      store.close();
    }
  });

  it('rejects the same operationId with different payload as a conflict', async () => {
    const store = createReceiptStore();
    try {
      let runs = 0;
      await store.executeIdempotent({
        kind: 'k',
        operationId: 'op-x',
        requestPayload: { body: 'a' },
        run: () => {
          runs += 1;
          return { ok: true };
        }
      });
      const conflict = await store.executeIdempotent({
        kind: 'k',
        operationId: 'op-x',
        requestPayload: { body: 'b' },
        run: () => {
          runs += 1;
          return { ok: false };
        }
      });
      expect(conflict).toEqual({
        replayed: false,
        conflict: true,
        error: OPERATION_ID_CONFLICT_ERROR
      });
      expect(conflict.error).toBe('operation_id 已用于不同请求参数，拒绝覆盖回放（409）');
      expect(runs).toBe(1);
    } finally {
      store.close();
    }
  });

  it('scopes receipts by kind so the same operationId can run per kind', async () => {
    const store = createReceiptStore();
    try {
      let runs = 0;
      const a = await store.executeIdempotent({
        kind: 'kind.a',
        operationId: 'shared-op',
        requestPayload: { x: 1 },
        run: () => {
          runs += 1;
          return 'a';
        }
      });
      const b = await store.executeIdempotent({
        kind: 'kind.b',
        operationId: 'shared-op',
        requestPayload: { x: 1 },
        run: () => {
          runs += 1;
          return 'b';
        }
      });
      expect(a).toEqual({ replayed: false, result: 'a' });
      expect(b).toEqual({ replayed: false, result: 'b' });
      expect(runs).toBe(2);
    } finally {
      store.close();
    }
  });

  it('persists receipts across store reopen and survives restarts', async () => {
    const dbPath = path.join(tmpRoot, 'studydesk.db');
    const storeA = new OperationReceiptStore(dbPath);
    storeA.init();
    const first = await storeA.executeIdempotent({
      kind: 'k',
      operationId: 'op-persist',
      requestPayload: { n: 7 },
      run: () => ({ revision: 7 })
    });
    storeA.close();
    const storeB = new OperationReceiptStore(dbPath);
    storeB.init();
    try {
      let reran = false;
      const replay = await storeB.executeIdempotent({
        kind: 'k',
        operationId: 'op-persist',
        requestPayload: { n: 7 },
        run: () => {
          reran = true;
          return { revision: 0 };
        }
      });
      expect(first).toEqual({ replayed: false, result: { revision: 7 } });
      expect(replay).toEqual({ replayed: true, result: { revision: 7 } });
      expect(reran).toBe(false);
    } finally {
      storeB.close();
    }
  });

  it('coalesces concurrent identical calls and conflicts concurrent mismatches', async () => {
    const store = createReceiptStore();
    try {
      let runs = 0;
      let release: (value: { done: number }) => void = () => {};
      const gate = new Promise<{ done: number }>((resolve) => {
        release = resolve;
      });
      const base = { kind: 'note.write', operationId: 'op-race' };
      const first = store.executeIdempotent({
        ...base,
        requestPayload: { body: 'same' },
        run: () => {
          runs += 1;
          return gate;
        }
      });
      const second = store.executeIdempotent({
        ...base,
        requestPayload: { body: 'same' },
        run: () => {
          runs += 1;
          return { done: 999 };
        }
      });
      const conflict = store.executeIdempotent({
        ...base,
        requestPayload: { body: 'different' },
        run: () => {
          runs += 1;
          return { done: -1 };
        }
      });
      release({ done: 42 });
      const [firstResult, secondResult, conflictResult] = await Promise.all([
        first,
        second,
        conflict
      ]);
      expect(runs).toBe(1);
      expect(firstResult).toEqual({ replayed: false, result: { done: 42 } });
      expect(secondResult).toEqual({ replayed: true, result: { done: 42 } });
      expect(conflictResult).toEqual({
        replayed: false,
        conflict: true,
        error: OPERATION_ID_CONFLICT_ERROR
      });
    } finally {
      store.close();
    }
  });

  it('does not persist failed runs and lets a retry succeed', async () => {
    const store = createReceiptStore();
    try {
      await expect(
        store.executeIdempotent({
          kind: 'k',
          operationId: 'op-fail',
          requestPayload: { n: 1 },
          run: () => {
            throw new Error('boom');
          }
        })
      ).rejects.toThrow('boom');
      const retry = await store.executeIdempotent({
        kind: 'k',
        operationId: 'op-fail',
        requestPayload: { n: 1 },
        run: () => ({ ok: true })
      });
      expect(retry).toEqual({ replayed: false, result: { ok: true } });
      const replay = await store.executeIdempotent({
        kind: 'k',
        operationId: 'op-fail',
        requestPayload: { n: 1 },
        run: () => {
          throw new Error('不应重新执行');
        }
      });
      expect(replay).toEqual({ replayed: true, result: { ok: true } });
    } finally {
      store.close();
    }
  });
});

describe('operationReceipts · note revisions', () => {
  it('auto-creates the receipt and revision schema with the descending index', () => {
    const dbPath = path.join(tmpRoot, 'studydesk.db');
    const store = new OperationReceiptStore(dbPath);
    store.init();
    store.close();
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const receiptColumns = (
        db.prepare('PRAGMA table_info(operation_receipts)').all() as Array<Record<string, unknown>>
      ).map((row) => String(row.name));
      expect(receiptColumns).toEqual([
        'kind',
        'operation_id',
        'request_hash',
        'response_json',
        'created_at'
      ]);
      const revisionColumns = (
        db.prepare('PRAGMA table_info(note_revisions)').all() as Array<Record<string, unknown>>
      ).map((row) => String(row.name));
      expect(revisionColumns).toEqual([
        'id',
        'rel_path',
        'revision',
        'content_hash',
        'actor',
        'reason',
        'operation_id',
        'body',
        'created_at'
      ]);
      const indexes = db.prepare('PRAGMA index_list(note_revisions)').all() as Array<
        Record<string, unknown>
      >;
      expect(indexes.some((row) => String(row.name) === 'idx_note_revisions_path_revision')).toBe(
        true
      );
    } finally {
      db.close();
    }
  });

  it('increments revisions monotonically per relPath and stores hashes and metadata', () => {
    const clock = [
      '2026-12-25T01:00:00.000Z',
      '2026-12-25T01:05:00.000Z',
      '2026-12-25T01:10:00.000Z'
    ];
    let tick = 0;
    const store = createReceiptStore({
      now: () => new Date(clock[Math.min(tick++, clock.length - 1)] ?? clock[0] ?? '')
    });
    try {
      const first = store.recordNoteRevision({
        relPath: PREVIEW_REL,
        body: '# v1',
        actor: 'user',
        reason: '首次保存'
      });
      const second = store.recordNoteRevision({
        relPath: PREVIEW_REL,
        body: '# v2',
        actor: 'agent',
        reason: '整理补充',
        operationId: 'op-2'
      });
      const other = store.recordNoteRevision({
        relPath: REVIEW_REL,
        body: '# other',
        actor: 'ai-draft',
        reason: '草稿'
      });
      expect(first.revision).toBe(1);
      expect(second.revision).toBe(2);
      expect(other.revision).toBe(1);
      expect(first.id).not.toBe(second.id);
      expect(second.contentHash).toBe(sha256('# v2'));
      expect(second.actor).toBe('agent');
      expect(second.reason).toBe('整理补充');
      expect(second.operationId).toBe('op-2');
      expect(first.operationId).toBeNull();
      expect(first.createdAt).toBe('2026-12-25T01:00:00.000Z');
      expect(second.createdAt).toBe('2026-12-25T01:05:00.000Z');
    } finally {
      store.close();
    }
  });

  it('lists revisions newest-first, omits body, reports bytes and honors limit', () => {
    const store = createReceiptStore();
    try {
      for (let index = 1; index <= 4; index += 1) {
        store.recordNoteRevision({
          relPath: PREVIEW_REL,
          body: `body-${index}`,
          actor: 'user',
          reason: `r${index}`
        });
      }
      const all = store.listNoteRevisions(PREVIEW_REL);
      expect(all.map((entry) => entry.revision)).toEqual([4, 3, 2, 1]);
      expect(all[0]).not.toHaveProperty('body');
      expect(all[0]?.bytes).toBe(Buffer.byteLength('body-4', 'utf8'));
      const topTwo = store.listNoteRevisions(PREVIEW_REL, 2);
      expect(topTwo.map((entry) => entry.revision)).toEqual([4, 3]);
      expect(store.listNoteRevisions('notes/never.md')).toEqual([]);
    } finally {
      store.close();
    }
  });

  it('restores an old snapshot as a new revision with identical content hash', () => {
    const store = createReceiptStore();
    try {
      const original = store.recordNoteRevision({
        relPath: PREVIEW_REL,
        body: '# 原文',
        actor: 'user',
        reason: '保存原文'
      });
      store.recordNoteRevision({
        relPath: PREVIEW_REL,
        body: '# 修改',
        actor: 'agent',
        reason: '整理'
      });
      const snapshot = store.getNoteRevision(PREVIEW_REL, original.revision);
      expect(snapshot?.body).toBe('# 原文');
      expect(store.getNoteRevision(PREVIEW_REL, 999)).toBeNull();
      const restored = store.recordNoteRevision({
        relPath: PREVIEW_REL,
        body: snapshot?.body ?? '',
        actor: 'restore',
        reason: '回滚到修订 1'
      });
      expect(restored.revision).toBe(3);
      expect(restored.contentHash).toBe(original.contentHash);
      expect(restored.actor).toBe('restore');
      expect(store.getNoteRevision(PREVIEW_REL, 3)?.body).toBe('# 原文');
    } finally {
      store.close();
    }
  });

  it('trims old revisions beyond maxRevisionsPerNote and keeps numbering monotonic', () => {
    const store = createReceiptStore({ maxRevisionsPerNote: 3 });
    try {
      for (let index = 1; index <= 5; index += 1) {
        store.recordNoteRevision({
          relPath: PREVIEW_REL,
          body: `v${index}`,
          actor: 'user',
          reason: 'trim'
        });
      }
      expect(store.listNoteRevisions(PREVIEW_REL).map((entry) => entry.revision)).toEqual([
        5, 4, 3
      ]);
      expect(store.getNoteRevision(PREVIEW_REL, 2)).toBeNull();
      const next = store.recordNoteRevision({
        relPath: PREVIEW_REL,
        body: 'v6',
        actor: 'user',
        reason: 'trim'
      });
      expect(next.revision).toBe(6);
      expect(store.listNoteRevisions(PREVIEW_REL).map((entry) => entry.revision)).toEqual([
        6, 5, 4
      ]);
    } finally {
      store.close();
    }
  });

  it('defaults to keeping the latest 50 revisions per note', () => {
    expect(DEFAULT_MAX_REVISIONS_PER_NOTE).toBe(50);
    const store = createReceiptStore();
    try {
      for (let index = 1; index <= 52; index += 1) {
        store.recordNoteRevision({
          relPath: PREVIEW_REL,
          body: `b${index}`,
          actor: 'user',
          reason: 'default-cap'
        });
      }
      const listed = store.listNoteRevisions(PREVIEW_REL, 200);
      expect(listed).toHaveLength(50);
      expect(listed[0]?.revision).toBe(52);
      expect(store.getNoteRevision(PREVIEW_REL, 1)).toBeNull();
      expect(store.getNoteRevision(PREVIEW_REL, 52)?.body).toBe('b52');
    } finally {
      store.close();
    }
  });

  it('persists revisions across store reopen', () => {
    const dbPath = path.join(tmpRoot, 'studydesk.db');
    const storeA = new OperationReceiptStore(dbPath);
    storeA.init();
    storeA.recordNoteRevision({
      relPath: PREVIEW_REL,
      body: '# persisted',
      actor: 'user',
      reason: 'before close'
    });
    storeA.close();
    const storeB = new OperationReceiptStore(dbPath);
    storeB.init();
    try {
      const loaded = storeB.getNoteRevision(PREVIEW_REL, 1);
      expect(loaded?.body).toBe('# persisted');
      expect(loaded?.contentHash).toBe(sha256('# persisted'));
    } finally {
      storeB.close();
    }
  });
});

describe('diagnostics · runHealthDiagnostics', () => {
  it('reports a healthy database, writable vault, assets and tools', () => {
    const { storeRoot, dbPath } = createStoreDatabase();
    fs.writeFileSync(path.join(storeRoot, 'assets', 'a.png'), 'png-bytes');
    const vaultRoot = createVault('vault', { [PREVIEW_REL]: NOTE_PREVIEW_CONTENT });
    const report = runHealthDiagnostics({
      dbPath,
      storeRoot,
      vaultRoot,
      expectedAssets: ['assets/a.png'],
      probeCommands: [process.execPath]
    });
    expect(report.status).toBe('healthy');
    expect(report.dbExists).toBe(true);
    expect(report.quickCheckOk).toBe(true);
    expect(report.tableCounts).toEqual({ cards: 2, distill_tasks: 1, lesson_notes: 3 });
    expect(report.vaultExists).toBe(true);
    expect(report.vaultWritable).toBe(true);
    expect(report.missingAssets).toEqual([]);
    expect(report.invalidAssets).toEqual([]);
    expect(report.tools).toEqual({ [process.execPath]: true });
    expect(report.missingTools).toEqual([]);
    expect(report.issues).toEqual([]);
  });

  it('reports missing assets and rejects assets outside storeRoot', () => {
    const { storeRoot, dbPath } = createStoreDatabase();
    fs.writeFileSync(path.join(storeRoot, 'assets', 'a.png'), 'png-bytes');
    const vaultRoot = createVault('vault');
    const outside = path.join(tmpRoot, 'outside.png');
    fs.writeFileSync(outside, 'outside');
    const report = runHealthDiagnostics({
      dbPath,
      storeRoot,
      vaultRoot,
      expectedAssets: ['assets/a.png', 'assets/missing.png', '../outside.png', outside],
      probeCommands: []
    });
    expect(report.status).toBe('degraded');
    expect(report.missingAssets).toEqual(['assets/missing.png']);
    expect(report.invalidAssets).toEqual(['../outside.png', outside]);
    expect(report.issues.some((issue) => issue.includes('素材文件缺失'))).toBe(true);
    expect(report.issues.some((issue) => issue.includes('越界'))).toBe(true);
  });

  const isRootUser = typeof process.getuid === 'function' && process.getuid() === 0;
  it.skipIf(isRootUser)('marks a chmod-readonly vault as not writable', () => {
    const { storeRoot, dbPath } = createStoreDatabase();
    const vaultRoot = createVault('vault-readonly');
    fs.chmodSync(vaultRoot, 0o500);
    try {
      const report = runHealthDiagnostics({
        dbPath,
        storeRoot,
        vaultRoot,
        probeCommands: []
      });
      expect(report.vaultExists).toBe(true);
      expect(report.vaultWritable).toBe(false);
      expect(report.status).toBe('error');
      expect(report.vaultError).toBeTruthy();
      expect(report.issues.some((issue) => issue.includes('不可写'))).toBe(true);
    } finally {
      fs.chmodSync(vaultRoot, 0o700);
    }
  });

  it('reports a vault path that is a file as existing but not writable', () => {
    const { storeRoot, dbPath } = createStoreDatabase();
    const vaultFile = path.join(tmpRoot, 'vault.txt');
    fs.writeFileSync(vaultFile, 'not a directory');
    const report = runHealthDiagnostics({
      dbPath,
      storeRoot,
      vaultRoot: vaultFile,
      probeCommands: []
    });
    expect(report.vaultExists).toBe(true);
    expect(report.vaultWritable).toBe(false);
    expect(report.status).toBe('error');
    expect(report.vaultError).toContain('不是目录');
  });

  it('reports a missing vault directory as an error', () => {
    const { storeRoot, dbPath } = createStoreDatabase();
    const report = runHealthDiagnostics({
      dbPath,
      storeRoot,
      vaultRoot: path.join(tmpRoot, 'missing-vault'),
      probeCommands: []
    });
    expect(report.vaultExists).toBe(false);
    expect(report.vaultWritable).toBe(false);
    expect(report.status).toBe('error');
    expect(report.issues.some((issue) => issue.includes('Vault'))).toBe(true);
  });

  it('detects a corrupt database via quick_check', () => {
    const { storeRoot } = createStoreDatabase();
    const vaultRoot = createVault('vault');
    const corruptDb = path.join(tmpRoot, 'corrupt.db');
    fs.writeFileSync(corruptDb, 'this is not a sqlite database at all');
    const report = runHealthDiagnostics({
      dbPath: corruptDb,
      storeRoot,
      vaultRoot,
      probeCommands: []
    });
    expect(report.dbExists).toBe(true);
    expect(report.quickCheckOk).toBe(false);
    expect(report.dbError).toBeTruthy();
    expect(report.status).toBe('error');
    expect(report.tableCounts).toEqual({});
  });

  it('reports a missing database file as an error', () => {
    const { storeRoot } = createStoreDatabase();
    const vaultRoot = createVault('vault');
    const report = runHealthDiagnostics({
      dbPath: path.join(tmpRoot, 'missing.db'),
      storeRoot,
      vaultRoot,
      probeCommands: []
    });
    expect(report.dbExists).toBe(false);
    expect(report.quickCheckOk).toBe(false);
    expect(report.status).toBe('error');
    expect(report.tableCounts).toEqual({});
  });

  it('probes tool availability without spawning and degrades when a tool is missing', () => {
    const { storeRoot, dbPath } = createStoreDatabase();
    const vaultRoot = createVault('vault');
    const missingTool = 'studydesk-definitely-missing-tool-w42';
    const report = runHealthDiagnostics({
      dbPath,
      storeRoot,
      vaultRoot,
      probeCommands: [process.execPath, missingTool]
    });
    expect(report.tools[process.execPath]).toBe(true);
    expect(report.tools[missingTool]).toBe(false);
    expect(report.missingTools).toEqual([missingTool]);
    expect(report.status).toBe('degraded');
    expect(report.issues.some((issue) => issue.includes(missingTool))).toBe(true);

    const defaults = runHealthDiagnostics({ dbPath, storeRoot, vaultRoot });
    expect(Object.keys(defaults.tools)).toEqual(['ffmpeg', 'ffprobe', 'whisper-cli']);
  });

  it('counts only application tables that exist', () => {
    const { storeRoot } = createStoreDatabase();
    const vaultRoot = createVault('vault');
    const partialDb = path.join(tmpRoot, 'partial.db');
    const db = new DatabaseSync(partialDb);
    db.exec("CREATE TABLE cards (id TEXT PRIMARY KEY); INSERT INTO cards VALUES ('x');");
    db.close();
    const report = runHealthDiagnostics({
      dbPath: partialDb,
      storeRoot,
      vaultRoot,
      probeCommands: []
    });
    expect(report.status).toBe('healthy');
    expect(report.tableCounts).toEqual({ cards: 1 });
    expect(Object.keys(report.tableCounts)).not.toContain('distill_tasks');
  });
});

describe('diagnostics · lightweight backup and validation', () => {
  it('creates a consistent SQLite snapshot, note copies and a SHA-256 manifest', () => {
    const fixture = setupBackupFixture();
    const result = createLightweightBackup({
      dbPath: fixture.dbPath,
      vaultRoot: fixture.vaultRoot,
      backupRoot: fixture.backupRoot
    });
    expect(result.ok).toBe(true);
    expect(result.backupName.startsWith('studydesk-backup-')).toBe(true);
    expect(path.dirname(result.backupDir)).toBe(path.resolve(fixture.backupRoot));
    expect(fs.existsSync(result.dbFile)).toBe(true);
    expect(fs.existsSync(result.manifestFile)).toBe(true);
    expect(result.noteCount).toBe(2);

    const manifest = JSON.parse(fs.readFileSync(result.manifestFile, 'utf8')) as BackupManifest;
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.createdAt).toBe(result.createdAt);
    expect(manifest.noteCount).toBe(2);
    expect(manifest.notes.map((note) => note.relPath).sort()).toEqual(
      [PREVIEW_REL, REVIEW_REL].sort()
    );
    const previewEntry = manifest.notes.find((note) => note.relPath === PREVIEW_REL);
    expect(previewEntry?.bytes).toBe(Buffer.byteLength(NOTE_PREVIEW_CONTENT, 'utf8'));
    expect(previewEntry?.sha256).toBe(sha256(NOTE_PREVIEW_CONTENT));
    expect(manifest.dbSha256).toBe(sha256(fs.readFileSync(result.dbFile)));
    expect(result.dbSha256).toBe(manifest.dbSha256);

    const backedUpPreview = path.join(result.backupDir, ...PREVIEW_REL.split('/'));
    expect(fs.readFileSync(backedUpPreview, 'utf8')).toBe(NOTE_PREVIEW_CONTENT);
  });

  it('snapshots committed WAL rows through VACUUM INTO without closing the writer', () => {
    const fixture = setupBackupFixture();
    const writer = new DatabaseSync(fixture.dbPath);
    try {
      writer.exec("INSERT INTO cards (id, day) VALUES ('c_wal', '2026-12-25')");
      const result = createLightweightBackup({
        dbPath: fixture.dbPath,
        vaultRoot: fixture.vaultRoot,
        backupRoot: fixture.backupRoot
      });
      expect(result.ok).toBe(true);
      const snapshot = new DatabaseSync(result.dbFile, { readOnly: true });
      try {
        const row = snapshot.prepare('SELECT COUNT(*) AS n FROM cards').get() as {
          n: number;
        };
        expect(Number(row.n)).toBe(3);
        const check = snapshot.prepare('PRAGMA quick_check').all() as Array<
          Record<string, unknown>
        >;
        expect(String(Object.values(check[0] ?? {})[0])).toBe('ok');
      } finally {
        snapshot.close();
      }
    } finally {
      writer.close();
    }
  });

  it('excludes secrets, config/settings JSON and raw media from the backup', () => {
    const fixture = setupBackupFixture();
    const result = createLightweightBackup({
      dbPath: fixture.dbPath,
      vaultRoot: fixture.vaultRoot,
      backupRoot: fixture.backupRoot
    });
    expect(result.ok).toBe(true);
    const files = listFilesRecursive(result.backupDir);
    expect(files).toEqual(['manifest.json', PREVIEW_REL, REVIEW_REL, 'studydesk.db'].sort());
    expect(files.join('\n')).not.toMatch(/config\.json|settings\.json|\.env|\.mp4|\.wav/);
  });

  it('validates a fresh backup as ok with matching dbOk and noteCount', () => {
    const fixture = setupBackupFixture();
    const result = createLightweightBackup({
      dbPath: fixture.dbPath,
      vaultRoot: fixture.vaultRoot,
      backupRoot: fixture.backupRoot
    });
    expect(result.ok).toBe(true);
    const validation = validateLightweightBackup(result.backupDir);
    expect(validation).toEqual({ ok: true, dbOk: true, noteCount: 2, errors: [] });
  });

  it('detects a tampered backup database hash while quick_check still passes', () => {
    const fixture = setupBackupFixture();
    const result = createLightweightBackup({
      dbPath: fixture.dbPath,
      vaultRoot: fixture.vaultRoot,
      backupRoot: fixture.backupRoot
    });
    expect(result.ok).toBe(true);
    const tampered = new DatabaseSync(result.dbFile);
    try {
      tampered.exec("UPDATE cards SET day = '2026-12-26' WHERE id = 'c1'");
    } finally {
      tampered.close();
    }
    const validation = validateLightweightBackup(result.backupDir);
    expect(validation.ok).toBe(false);
    expect(validation.dbOk).toBe(false);
    expect(validation.noteCount).toBe(2);
    expect(validation.errors.some((error) => error.includes('SHA-256'))).toBe(true);
    expect(validation.errors.some((error) => error.includes('quick_check'))).toBe(false);
  });

  it('detects quick_check failure even when the manifest hash matches a corrupt DB', () => {
    const fixture = setupBackupFixture();
    const result = createLightweightBackup({
      dbPath: fixture.dbPath,
      vaultRoot: fixture.vaultRoot,
      backupRoot: fixture.backupRoot
    });
    expect(result.ok).toBe(true);
    const garbage = Buffer.from('this is definitely not a sqlite database anymore');
    fs.writeFileSync(result.dbFile, garbage);
    const manifest = JSON.parse(fs.readFileSync(result.manifestFile, 'utf8')) as BackupManifest;
    manifest.dbSha256 = sha256(garbage);
    fs.writeFileSync(result.manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
    const validation = validateLightweightBackup(result.backupDir);
    expect(validation.ok).toBe(false);
    expect(validation.dbOk).toBe(false);
    expect(validation.errors.some((error) => error.includes('quick_check'))).toBe(true);
    expect(validation.errors.some((error) => error.includes('SHA-256'))).toBe(false);
  });

  it('reports missing or unreadable manifest.json cleanly', () => {
    const emptyDir = path.join(tmpRoot, 'empty-backup');
    fs.mkdirSync(emptyDir);
    const validation = validateLightweightBackup(emptyDir);
    expect(validation.ok).toBe(false);
    expect(validation.dbOk).toBe(false);
    expect(validation.noteCount).toBe(0);
    expect(validation.errors.some((error) => error.includes('manifest'))).toBe(true);
    const missingDir = validateLightweightBackup(path.join(tmpRoot, 'no-such-backup'));
    expect(missingDir.ok).toBe(false);
    expect(missingDir.errors.length).toBeGreaterThan(0);
  });

  it('rejects manifest entries with path traversal', () => {
    const fixture = setupBackupFixture();
    const result = createLightweightBackup({
      dbPath: fixture.dbPath,
      vaultRoot: fixture.vaultRoot,
      backupRoot: fixture.backupRoot
    });
    expect(result.ok).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(result.manifestFile, 'utf8')) as BackupManifest;
    manifest.notes[0] = { ...manifest.notes[0]!, relPath: '../escape.md' };
    fs.writeFileSync(result.manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
    const validation = validateLightweightBackup(result.backupDir);
    expect(validation.ok).toBe(false);
    expect(validation.errors.some((error) => error.includes('不合法'))).toBe(true);
  });

  it('detects tampered backup note copies while the database stays ok', () => {
    const fixture = setupBackupFixture();
    const result = createLightweightBackup({
      dbPath: fixture.dbPath,
      vaultRoot: fixture.vaultRoot,
      backupRoot: fixture.backupRoot
    });
    expect(result.ok).toBe(true);
    const noteFile = path.join(result.backupDir, ...PREVIEW_REL.split('/'));
    fs.writeFileSync(noteFile, NOTE_PREVIEW_CONTENT.replace('二叉树', '平衡树'));
    const validation = validateLightweightBackup(result.backupDir);
    expect(validation.ok).toBe(false);
    expect(validation.dbOk).toBe(true);
    expect(validation.errors.some((error) => error.includes('SHA-256'))).toBe(true);
  });

  it('prunes oldest backups beyond maxBackups and keeps the newest ones valid', () => {
    const fixture = setupBackupFixture();
    const options = {
      dbPath: fixture.dbPath,
      vaultRoot: fixture.vaultRoot,
      backupRoot: fixture.backupRoot,
      maxBackups: 2
    };
    const first = createLightweightBackup(options);
    const second = createLightweightBackup(options);
    const third = createLightweightBackup(options);
    expect([first.ok, second.ok, third.ok]).toEqual([true, true, true]);
    expect(first.pruned).toEqual([]);
    expect(second.pruned).toEqual([]);
    expect(third.pruned).toHaveLength(1);
    expect(fs.existsSync(first.backupDir)).toBe(false);
    expect(fs.existsSync(second.backupDir)).toBe(true);
    expect(fs.existsSync(third.backupDir)).toBe(true);
    const backupDirs = fs
      .readdirSync(fixture.backupRoot)
      .filter((name) => name.startsWith('studydesk-backup-'));
    expect(backupDirs.sort()).toEqual([second.backupName, third.backupName].sort());
    expect(fs.readdirSync(fixture.backupRoot).some((name) => name.startsWith('.staging-'))).toBe(
      false
    );
    expect(validateLightweightBackup(third.backupDir).ok).toBe(true);
  });

  it('clamps maxBackups to at least one so a new backup is never pruned', () => {
    const fixture = setupBackupFixture();
    const options = {
      dbPath: fixture.dbPath,
      vaultRoot: fixture.vaultRoot,
      backupRoot: fixture.backupRoot,
      maxBackups: 0
    };
    const first = createLightweightBackup(options);
    const second = createLightweightBackup(options);
    expect(second.ok).toBe(true);
    expect(second.pruned).toHaveLength(1);
    expect(fs.existsSync(first.backupDir)).toBe(false);
    expect(fs.existsSync(second.backupDir)).toBe(true);
  });

  it('fails cleanly without creating staging directories when the database is missing', () => {
    const fixture = setupBackupFixture();
    const result = createLightweightBackup({
      dbPath: path.join(tmpRoot, 'no-such.db'),
      vaultRoot: fixture.vaultRoot,
      backupRoot: fixture.backupRoot
    });
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
    expect(result.backupDir).toBe('');
    expect(fs.existsSync(fixture.backupRoot)).toBe(false);
  });
});
