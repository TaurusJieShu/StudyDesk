import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  buildPracticeV3ImageUrl,
  PRACTICE_V3_DEFAULT_TAGS,
  PRACTICE_V3_HTTP_PATHS,
  PRACTICE_V3_HTTP_PREFIX,
  PRACTICE_V3_IPC,
  PRACTICE_V3_IPC_CHANNELS,
  PracticeV3ErrorCode,
  type PracticeV3PaperDetail,
  type PracticeV3Question,
  type PracticeV3QuestionInput,
  type PracticeV3SaveQuestionsResult
} from '../../src/shared/practiceV3Contract';
import { PracticeV3DomainError } from '../../src/plugins/practice/v3/domain';
import {
  initPracticeV3Schema,
  PRACTICE_V3_TABLE_NAMES
} from '../../src/plugins/practice/v3/schema';
import { PracticeV3Service } from '../../src/plugins/practice/v3/service';
import { createPracticeV3Routes } from '../../src/plugins/practice/v3/httpRouter';
import {
  registerPracticeV3Ipc,
  type PracticeV3IpcHandle
} from '../../src/plugins/practice/v3/ipcHandlers';
import {
  addStudyDays,
  computeReviewDueAt,
  computeReviewIntervalDays,
  studyDayKey,
  studyDayStartIso
} from '../../src/plugins/practice/v3/time';

let tmpRoot: string;
const openFixtures: Fixture[] = [];
const openServers: Array<() => Promise<void>> = [];

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-practice-v3-unit-'));
});

afterAll(() => {
  for (const close of openServers.splice(0)) void close();
  for (const fixture of openFixtures.splice(0)) fixture.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

afterEach(async () => {
  for (const close of openServers.splice(0)) await close();
  for (const fixture of openFixtures.splice(0)) fixture.close();
});

interface Fixture {
  root: string;
  userDataDir: string;
  dbPath: string;
  service: PracticeV3Service;
  clock: { value: Date };
  raw: DatabaseSync;
  setNow: (date: Date) => void;
  advanceDays: (days: number) => void;
  close: () => void;
  scalar: (sql: string, ...params: Array<string | number | null>) => number;
  rows: (sql: string, ...params: Array<string | number | null>) => Record<string, unknown>[];
}

let fixtureCounter = 0;

function makeFixture(initialNow = new Date(2026, 11, 28, 10, 0, 0)): Fixture {
  fixtureCounter += 1;
  const root = path.join(tmpRoot, `case-${fixtureCounter}`);
  const userDataDir = path.join(root, 'userdata');
  const dbPath = path.join(userDataDir, 'store', 'studydesk.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const clock = { value: new Date(initialNow.getTime()) };
  const service = new PracticeV3Service({
    dbPath,
    userDataDir,
    now: () => new Date(clock.value.getTime())
  });
  const raw = new DatabaseSync(dbPath);
  raw.exec('PRAGMA busy_timeout = 5000;');
  const close = (): void => {
    try {
      raw.close();
    } catch {
      // ignore
    }
    service.close();
  };
  const fixture: Fixture = {
    root,
    userDataDir,
    dbPath,
    service,
    clock,
    raw,
    setNow: (date) => {
      clock.value = new Date(date.getTime());
    },
    advanceDays: (days) => {
      clock.value = new Date(clock.value.getTime() + days * 86_400_000);
    },
    close,
    scalar: (sql, ...params) => {
      const row = raw.prepare(sql).get(...params) as Record<string, unknown> | undefined;
      return Number(row ? Object.values(row)[0] : 0);
    },
    rows: (sql, ...params) => raw.prepare(sql).all(...params) as Record<string, unknown>[]
  };
  openFixtures.push(fixture);
  return fixture;
}

function expectDomainError(fn: () => unknown, code: PracticeV3ErrorCode): PracticeV3DomainError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(PracticeV3DomainError);
    const domain = error as PracticeV3DomainError;
    expect(domain.code).toBe(code);
    return domain;
  }
  throw new Error(`expected PracticeV3DomainError ${code}`);
}

function createQuestion(
  fixture: Fixture,
  overrides: Partial<PracticeV3QuestionInput> = {}
): PracticeV3Question {
  const input: PracticeV3QuestionInput = {
    subject: overrides.subject ?? '数学',
    module: overrides.module ?? '高等数学',
    chapter: overrides.chapter ?? '第一章',
    topic: overrides.topic ?? '极限',
    type: overrides.type ?? 'single',
    stem: overrides.stem ?? `求极限 ${Math.random().toString(36).slice(2, 10)} 的值`,
    options: overrides.options ?? ['0', '1'],
    answer: overrides.answer ?? 'A',
    analysis: overrides.analysis ?? '直接代入计算。',
    ...overrides
  };
  const result = fixture.service.saveQuestions({ questions: [input] });
  const item = result.items[0];
  if (!item?.id) throw new Error('createQuestion failed');
  return fixture.service.getQuestion(item.id);
}

function createQuestions(
  fixture: Fixture,
  inputs: PracticeV3QuestionInput[]
): PracticeV3SaveQuestionsResult {
  return fixture.service.saveQuestions({ questions: inputs });
}

function createPaperFromIds(
  fixture: Fixture,
  questionIds: string[],
  title = '测试卷'
): PracticeV3PaperDetail {
  return fixture.service.createPaper({ source: 'custom', questionIds, title });
}

function collectKeys(value: unknown, output = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const entry of value) collectKeys(entry, output);
  } else if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      output.add(key);
      collectKeys(entry, output);
    }
  }
  return output;
}

function makePng(width = 2, height = 2, fill = 200): Buffer {
  const png = new PNG({ width, height });
  for (let index = 0; index < png.data.length; index += 4) {
    png.data[index] = fill;
    png.data[index + 1] = 120;
    png.data[index + 2] = 60;
    png.data[index + 3] = 255;
  }
  return PNG.sync.write(png);
}

function makeJpeg(width = 2, height = 2, fill = 180): Buffer {
  const data = Buffer.alloc(width * height * 4, fill);
  for (let index = 3; index < data.length; index += 4) data[index] = 255;
  const encoded = jpeg.encode({ data, width, height }, 80);
  return Buffer.from(encoded.data);
}

function makeWebp(width = 2, height = 2): Buffer {
  const bytes = Buffer.alloc(30);
  bytes.write('RIFF', 0, 'ascii');
  bytes.writeUInt32LE(22, 4);
  bytes.write('WEBP', 8, 'ascii');
  bytes.write('VP8X', 12, 'ascii');
  bytes.writeUInt32LE(10, 16);
  bytes[20] = 0;
  const w = width - 1;
  const h = height - 1;
  bytes[24] = w & 0xff;
  bytes[25] = (w >> 8) & 0xff;
  bytes[26] = (w >> 16) & 0xff;
  bytes[27] = h & 0xff;
  bytes[28] = (h >> 8) & 0xff;
  bytes[29] = (h >> 16) & 0xff;
  return bytes;
}

function writeManagedImage(fixture: Fixture, bytes: Buffer): string {
  const asset = fixture.service.uploadImage({ bytes: new Uint8Array(bytes) });
  return path.join(fixture.userDataDir, 'store', ...asset.relPath.split('/'));
}

describe('Practice V3 contract, schema and default tags', () => {
  it('freezes the HTTP/IPC namespaces and 24 IPC channels', () => {
    expect(PRACTICE_V3_HTTP_PREFIX).toBe('/api/practice/v3');
    expect(
      Object.values(PRACTICE_V3_HTTP_PATHS).every((value) => value.startsWith('/api/practice/v3'))
    ).toBe(true);
    expect(PRACTICE_V3_IPC_CHANNELS).toHaveLength(24);
    expect(new Set(PRACTICE_V3_IPC_CHANNELS).size).toBe(24);
    expect(PRACTICE_V3_IPC.getPreferences).toBe('practice-v3:get-preferences');
    expect(PRACTICE_V3_IPC.uploadAnswerImage).toBe('practice-v3:upload-answer-image');
    expect(buildPracticeV3ImageUrl('assets/practice-v3/img_abc.png')).toBe(
      'studydesk-asset://vault/assets/practice-v3/img_abc.png'
    );
    expect(PRACTICE_V3_DEFAULT_TAGS.map((tag) => tag.key)).toEqual([
      'review',
      'hesitant',
      'guessed',
      'no_idea',
      'confused'
    ]);
    expect(PRACTICE_V3_DEFAULT_TAGS.map((tag) => tag.label)).toEqual([
      '需要回顾',
      '犹豫',
      '蒙的',
      '没思路',
      '易混淆'
    ]);
  });

  it('creates every practice_v3 table, indexes and the five built-in tags idempotently', () => {
    const fixture = makeFixture();
    const tables = fixture
      .rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'practice_v3_%'")
      .map((row) => String(row.name))
      .sort();
    for (const table of PRACTICE_V3_TABLE_NAMES) expect(tables).toContain(table);
    const indexCount = fixture.scalar(
      "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_practice_v3_%'"
    );
    expect(indexCount).toBeGreaterThan(20);

    const tags = fixture.service.listTags();
    expect(tags.total).toBe(5);
    expect(tags.items.map((tag) => tag.key)).toEqual([
      'review',
      'hesitant',
      'guessed',
      'no_idea',
      'confused'
    ]);
    expect(tags.items.every((tag) => tag.builtin && !tag.archived)).toBe(true);
    expect(new Set(tags.items.map((tag) => tag.shortcut)).size).toBe(5);

    initPracticeV3Schema(fixture.raw, fixture.clock.value);
    initPracticeV3Schema(fixture.raw, fixture.clock.value);
    expect(fixture.service.listTags().total).toBe(5);
    expect(fixture.scalar('SELECT COUNT(*) FROM practice_v3_tags')).toBe(5);
  });
});

describe('Flexible tags', () => {
  it('creates, edits, archives and reopens custom tags while protecting built-in keys', () => {
    const fixture = makeFixture();
    const created = fixture.service.saveTag({
      key: 'exam_focus',
      label: '考前重点',
      color: '#123ABC',
      shortcut: 'x'
    });
    expect(created).toMatchObject({
      key: 'exam_focus',
      label: '考前重点',
      color: '#123abc',
      shortcut: 'x',
      builtin: false,
      archived: false
    });
    expectDomainError(
      () => fixture.service.saveTag({ key: 'exam_focus', label: '重复键' }),
      PracticeV3ErrorCode.CONFLICT
    );

    const edited = fixture.service.saveTag({
      id: created.id,
      label: '考前必看',
      color: '#fff',
      shortcut: 'f'
    });
    expect(edited).toMatchObject({ label: '考前必看', color: '#ffffff', shortcut: 'f' });
    const archived = fixture.service.saveTag({ id: created.id, archived: true });
    expect(archived.archived).toBe(true);
    expect(fixture.service.listTags().items.some((tag) => tag.id === created.id)).toBe(false);
    expect(
      fixture.service.listTags({ includeArchived: true }).items.some((tag) => tag.id === created.id)
    ).toBe(true);
    expect(fixture.service.saveTag({ id: created.id, archived: false }).archived).toBe(false);

    expectDomainError(
      () => fixture.service.saveTag({ id: 'tag_builtin_review', key: 'renamed' }),
      PracticeV3ErrorCode.INVALID_INPUT
    );
    const editedBuiltin = fixture.service.saveTag({
      id: 'tag_builtin_review',
      label: '待复盘',
      color: '#000000'
    });
    expect(editedBuiltin).toMatchObject({ key: 'review', label: '待复盘', color: '#000000' });
    expectDomainError(
      () => fixture.service.saveTag({ key: 'bad!key', label: 'bad' }),
      PracticeV3ErrorCode.INVALID_INPUT
    );
  });
});

describe('Question bank, revisions, dedupe and receipts', () => {
  it('saves single/multi/fill/essay questions and lists them with filters', () => {
    const fixture = makeFixture();
    const result = createQuestions(fixture, [
      {
        subject: '数学',
        module: '线代',
        chapter: '矩阵',
        topic: '特征值',
        type: 'single',
        stem: '矩阵 A 的特征值满足什么？',
        options: ['trace = sum', 'det = product'],
        answer: 'A',
        analysis: '迹等于特征值之和。'
      },
      {
        subject: '数学',
        module: '线代',
        chapter: '矩阵',
        topic: '行列式',
        type: 'multi',
        stem: '下列哪些性质对行列式成立？',
        options: ['转置不变', '数乘提出 n 次', '交换两行变号'],
        answer: 'A,C'
      },
      {
        subject: '英语',
        module: '阅读',
        chapter: '长难句',
        topic: '定语从句',
        type: 'fill',
        stem: 'The book ___ I bought is new.',
        options: [],
        answer: 'which'
      },
      {
        subject: '英语',
        module: '写作',
        chapter: '议论文',
        topic: '论证',
        type: 'essay',
        stem: 'Why is critical thinking important?'
      }
    ]);
    expect(result.summary.created).toBe(4);
    expect(result.items.every((item) => item.action === 'create' && item.revision === 1)).toBe(
      true
    );
    const ids = result.items.map((item) => item.id as string);
    const first = fixture.service.getQuestion(ids[0] as string);
    expect(first.answer).toBe('A');
    expect(first.status).toBe('reviewed');
    expect(first.contentRevision).toBe(1);
    expect(first.dedupeKey).toMatch(/^[0-9a-f]{64}$/);
    const essay = fixture.service.getQuestion(ids[3] as string);
    expect(essay.status).toBe('pending');

    expect(fixture.service.listQuestions().total).toBe(4);
    expect(fixture.service.listQuestions({ subject: '英语' }).total).toBe(2);
    expect(fixture.service.listQuestions({ type: 'essay' }).total).toBe(1);
    expect(fixture.service.listQuestions({ topic: '特征值' }).total).toBe(1);
    expect(fixture.service.listQuestions({ q: 'critical' }).total).toBe(1);
    expect(fixture.service.listQuestions({ page: 2, pageSize: 2 }).items).toHaveLength(2);
    const revisions = fixture.service.listQuestionRevisions(first.id);
    expect(revisions).toHaveLength(1);
    expect(revisions[0]).toMatchObject({
      revision: 1,
      changedFields: ['created'],
      reason: 'created'
    });
    expect(revisions[0]?.snapshot.stem).toBe(first.stem);
  });

  it('performs pure read-only dryRun duplicate checks, normalized duplicate skips and similarity hints', () => {
    const fixture = makeFixture();
    const existing = createQuestion(fixture, {
      stem: '二叉树中序遍历的访问顺序是什么？',
      options: ['左根右', '根左右'],
      answer: 'A'
    });
    const writesBefore = fixture.service.getWriteCount();
    const rowsBefore = fixture.scalar('SELECT COUNT(*) FROM practice_v3_questions');
    const dryRun = fixture.service.saveQuestions({
      dryRun: true,
      operationId: 'dry-run-op',
      questions: [
        {
          subject: '数学',
          type: 'single',
          stem: '  二叉树中序遍历的访问顺序是什么  ',
          options: ['左根右', '根左右'],
          answer: 'A'
        },
        {
          subject: '数学',
          type: 'single',
          stem: '二叉树中序遍历的访问顺序是什么呀',
          options: ['左根右', '根左右'],
          answer: 'A'
        },
        {
          subject: '数学',
          type: 'single',
          stem: '完全不同的新题目：求导数',
          options: ['x', '2x'],
          answer: 'B'
        }
      ]
    });
    expect(dryRun.valid).toBe(true);
    expect(dryRun.items[0]).toMatchObject({
      action: 'duplicate',
      duplicateOf: existing.id,
      revision: null
    });
    expect(dryRun.items[1]?.action).toBe('create');
    expect(dryRun.items[1]?.similar[0]?.id).toBe(existing.id);
    expect(dryRun.items[1]?.similar[0]?.score).toBeGreaterThan(0.72);
    expect(dryRun.items[2]?.action).toBe('create');
    expect(fixture.service.getWriteCount()).toBe(writesBefore);
    expect(fixture.scalar('SELECT COUNT(*) FROM practice_v3_questions')).toBe(rowsBefore);
    expect(fixture.scalar('SELECT COUNT(*) FROM practice_v3_op_receipts')).toBe(0);

    const saved = fixture.service.saveQuestions({
      questions: [
        {
          subject: '数学',
          type: 'single',
          stem: '二叉树中序遍历的访问顺序是什么？',
          options: ['左根右', '根左右'],
          answer: 'A'
        }
      ]
    });
    expect(saved.items[0]).toMatchObject({
      action: 'duplicate',
      duplicateOf: existing.id,
      id: existing.id
    });
    expect(saved.summary.duplicates).toBe(1);
    expect(fixture.scalar('SELECT COUNT(*) FROM practice_v3_questions')).toBe(rowsBefore);
  });

  it('updates with content_revision CAS, records revisions, and aborts the batch atomically on errors', () => {
    const fixture = makeFixture();
    const q1 = createQuestion(fixture, {
      stem: '原始题干一',
      options: ['A 项', 'B 项'],
      answer: 'A'
    });
    const q2 = createQuestion(fixture, {
      stem: '原始题干二',
      options: ['C 项', 'D 项'],
      answer: 'B'
    });
    const updated = fixture.service.saveQuestions({
      questions: [
        {
          id: q1.id,
          contentRevision: 1,
          stem: '修订后的题干一',
          answer: 'B',
          reason: 'fix typo'
        }
      ]
    });
    expect(updated.items[0]).toMatchObject({ action: 'update', revision: 2, id: q1.id });
    const fetched = fixture.service.getQuestion(q1.id);
    expect(fetched).toMatchObject({ stem: '修订后的题干一', answer: 'B', contentRevision: 2 });
    const revisions = fixture.service.listQuestionRevisions(q1.id);
    expect(revisions).toHaveLength(2);
    expect(revisions[1]).toMatchObject({
      revision: 2,
      changedFields: ['stem', 'answer'],
      reason: 'fix typo'
    });
    expect(revisions[1]?.snapshot).toMatchObject({ stem: '修订后的题干一', answer: 'B' });

    expectDomainError(
      () =>
        fixture.service.saveQuestions({
          questions: [{ id: q1.id, contentRevision: 1, analysis: 'stale write' }]
        }),
      PracticeV3ErrorCode.STALE_CONTENT
    );
    const countBefore = fixture.scalar('SELECT COUNT(*) FROM practice_v3_questions');
    expectDomainError(
      () =>
        fixture.service.saveQuestions({
          questions: [
            {
              subject: '数学',
              type: 'single',
              stem: '这一题不应被保存',
              options: ['1', '2'],
              answer: 'A'
            },
            { id: q1.id, contentRevision: 1, analysis: 'stale write' }
          ]
        }),
      PracticeV3ErrorCode.STALE_CONTENT
    );
    expect(fixture.scalar('SELECT COUNT(*) FROM practice_v3_questions')).toBe(countBefore);

    expectDomainError(
      () =>
        fixture.service.saveQuestions({
          questions: [
            { id: q2.id, contentRevision: 1, stem: '修订后的题干一', options: ['A 项', 'B 项'] }
          ]
        }),
      PracticeV3ErrorCode.CONFLICT
    );

    const noChange = fixture.service.saveQuestions({
      questions: [{ id: q2.id, contentRevision: 1 }]
    });
    expect(noChange.items[0]).toMatchObject({ action: 'unchanged', revision: 1 });
  });

  it('soft-archives questions and blocks physical DELETE at the SQLite layer', () => {
    const fixture = makeFixture();
    const question = createQuestion(fixture);
    const archived = fixture.service.archiveQuestion(question.id, {
      expectedRevision: 1,
      reason: 'retire'
    });
    expect(archived.status).toBe('archived');
    expect(archived.contentRevision).toBe(2);
    expect(fixture.service.listQuestions().items.some((item) => item.id === question.id)).toBe(
      false
    );
    expect(fixture.service.listQuestions({ status: 'archived' }).total).toBe(1);
    expect(fixture.service.listQuestions({ status: 'all' }).total).toBe(1);
    expect(() =>
      fixture.raw.prepare('DELETE FROM practice_v3_questions WHERE id = ?').run(question.id)
    ).toThrow(/soft-archived/);
    expect(() =>
      fixture.raw
        .prepare('DELETE FROM practice_v3_question_revisions WHERE question_id = ?')
        .run(question.id)
    ).toThrow(/append-only/);
  });

  it('enforces batch limits, invalid input handling and pure dryRun error reporting', () => {
    const fixture = makeFixture();
    expectDomainError(
      () => fixture.service.saveQuestions({ questions: [] }),
      PracticeV3ErrorCode.INVALID_INPUT
    );
    const tooMany = Array.from({ length: 201 }, (_, index) => ({
      subject: '数学',
      type: 'fill' as const,
      stem: `题目 ${index}`,
      answer: 'x'
    }));
    expectDomainError(
      () => fixture.service.saveQuestions({ questions: tooMany }),
      PracticeV3ErrorCode.LIMIT_EXCEEDED
    );
    const writesBefore = fixture.service.getWriteCount();
    const dryRun = fixture.service.saveQuestions({
      dryRun: true,
      questions: [
        { subject: '数学', type: 'single', stem: '缺少选项', options: ['唯一'], answer: 'A' },
        { subject: '数学', type: 'multi', stem: '答案越界', options: ['A', 'B'], answer: 'AC' }
      ]
    });
    expect(dryRun.valid).toBe(false);
    expect(dryRun.summary.errors).toBe(2);
    expect(dryRun.items.every((item) => item.action === 'error')).toBe(true);
    expect(fixture.service.getWriteCount()).toBe(writesBefore);
    expectDomainError(
      () =>
        fixture.service.saveQuestions({
          questions: [
            { subject: '数学', type: 'single', stem: '缺少选项', options: ['唯一'], answer: 'A' }
          ]
        }),
      PracticeV3ErrorCode.INVALID_INPUT
    );
  });

  it('stores lightweight idempotency receipts, rejects reused IDs with different payloads, and rolls old receipts', () => {
    const fixture = makeFixture();
    const input = {
      subject: '物理',
      type: 'fill' as const,
      stem: '牛顿第二定律公式为 F = ma 吗？',
      answer: '是'
    };
    const operationId = 'op-save-1';
    const first = fixture.service.saveQuestions({ operationId, questions: [input] });
    expect(first.replayed).toBe(false);
    expect(first.items[0]?.action).toBe('create');
    const createdId = first.items[0]?.id;
    const revisionCount = fixture.scalar('SELECT COUNT(*) FROM practice_v3_question_revisions');
    const replay = fixture.service.saveQuestions({ operationId, questions: [input] });
    expect(replay.replayed).toBe(true);
    expect(replay.items[0]?.id).toBe(createdId);
    expect(fixture.scalar('SELECT COUNT(*) FROM practice_v3_question_revisions')).toBe(
      revisionCount
    );
    expectDomainError(
      () =>
        fixture.service.saveQuestions({
          operationId,
          questions: [{ ...input, stem: '不同的 payload' }]
        }),
      PracticeV3ErrorCode.OPERATION_REUSED
    );
    const receiptRows = fixture.rows(
      'SELECT kind, operation_id, request_hash, summary_json FROM practice_v3_op_receipts'
    );
    expect(receiptRows).toHaveLength(1);
    expect(receiptRows[0]?.kind).toBe('save_questions');
    expect(String(receiptRows[0]?.request_hash)).toMatch(/^[0-9a-f]{64}$/);
    expect(String(receiptRows[0]?.summary_json)).not.toContain('牛顿第二定律');
    expect(String(receiptRows[0]?.summary_json).length).toBeLessThan(2048);

    fixture.advanceDays(31);
    fixture.service.saveQuestions({
      operationId: 'op-save-2',
      questions: [{ ...input, stem: '新的题目用于滚动清理' }]
    });
    expect(
      fixture.scalar(
        'SELECT COUNT(*) FROM practice_v3_op_receipts WHERE operation_id = ?',
        operationId
      )
    ).toBe(0);
    expect(
      fixture.scalar(
        "SELECT COUNT(*) FROM practice_v3_op_receipts WHERE operation_id = 'op-save-2'"
      )
    ).toBe(1);
  });

  it('accepts a full 200-question batch with an operationId inside the lightweight receipt budget', () => {
    const fixture = makeFixture();
    const questions = Array.from({ length: 200 }, (_, index) => ({
      subject: '数学',
      type: 'fill' as const,
      stem: `批量导入题目 ${index}`,
      options: [],
      answer: `答案 ${index}`
    }));
    const first = fixture.service.saveQuestions({ operationId: 'batch-200', questions });
    expect(first.summary.created).toBe(200);
    expect(first.items).toHaveLength(200);
    const receipt = fixture.rows(
      "SELECT summary_json FROM practice_v3_op_receipts WHERE operation_id = 'batch-200'"
    )[0];
    const summaryJson = String(receipt?.summary_json ?? '');
    expect(Buffer.byteLength(summaryJson, 'utf8')).toBeLessThan(16 * 1024);
    expect(summaryJson).not.toContain('批量导入题目');
    const replay = fixture.service.saveQuestions({ operationId: 'batch-200', questions });
    expect(replay.replayed).toBe(true);
    expect(replay.items).toHaveLength(200);
    expect(fixture.scalar('SELECT COUNT(*) FROM practice_v3_questions')).toBe(200);
  });
});

describe('Managed local image store', () => {
  it('stores PNG/JPEG/WEBP with magic validation, dimensions and SHA-256 dedupe', () => {
    const fixture = makeFixture();
    const png = makePng(3, 2, 150);
    const first = fixture.service.uploadImage({
      imageBase64: png.toString('base64'),
      mimeType: 'image/png'
    });
    expect(first).toMatchObject({
      mimeType: 'image/png',
      width: 3,
      height: 2,
      bytes: png.length,
      deduped: false
    });
    expect(first.relPath).toMatch(/^assets\/practice-v3\/img_[0-9a-f]{64}\.png$/);
    expect(first.assetId).toBe(`img_${first.sha256}`);
    const dataUrl = `data:image/png;base64,${png.toString('base64')}`;
    const deduped = fixture.service.uploadImage({ dataUrl });
    expect(deduped).toMatchObject({ relPath: first.relPath, deduped: true });
    const files = fs
      .readdirSync(path.join(fixture.userDataDir, 'store', 'assets', 'practice-v3'))
      .filter((name) => !name.startsWith('.'));
    expect(files).toHaveLength(1);

    const jpegAsset = fixture.service.uploadImage({
      bytes: new Uint8Array(makeJpeg(4, 3)),
      mimeType: 'image/jpeg'
    });
    expect(jpegAsset).toMatchObject({ mimeType: 'image/jpeg', width: 4, height: 3 });
    expect(jpegAsset.relPath.endsWith('.jpg')).toBe(true);
    const webpAsset = fixture.service.uploadImage({ bytes: new Uint8Array(makeWebp(5, 6)) });
    expect(webpAsset).toMatchObject({ mimeType: 'image/webp', width: 5, height: 6 });
    expect(webpAsset.relPath.endsWith('.webp')).toBe(true);

    expect(fixture.service.imageStore.inspectManagedImage(first.assetId)).toMatchObject({
      relPath: first.relPath,
      sha256: first.sha256
    });
    const read = fixture.service.readManagedImage(first.relPath);
    expect(read.bytes.equals(png)).toBe(true);
  });

  it('rejects unsupported magic, MIME mismatches, oversized files and traversal paths', () => {
    const fixture = makeFixture();
    expectDomainError(
      () =>
        fixture.service.uploadImage({
          bytes: new Uint8Array(Buffer.from('<svg></svg>')),
          mimeType: 'image/png'
        }),
      PracticeV3ErrorCode.UNSUPPORTED_IMAGE_TYPE
    );
    expectDomainError(
      () =>
        fixture.service.uploadImage({
          bytes: new Uint8Array(Buffer.from('not an image')),
          mimeType: 'image/png'
        }),
      PracticeV3ErrorCode.UNSUPPORTED_IMAGE_TYPE
    );
    expectDomainError(
      () =>
        fixture.service.uploadImage({
          bytes: new Uint8Array(makePng()),
          mimeType: 'image/jpeg'
        }),
      PracticeV3ErrorCode.UNSUPPORTED_IMAGE_TYPE
    );
    expectDomainError(
      () =>
        fixture.service.uploadImage({
          bytes: new Uint8Array(makePng()),
          mimeType: 'image/gif'
        }),
      PracticeV3ErrorCode.UNSUPPORTED_IMAGE_TYPE
    );
    const huge = Buffer.alloc(10 * 1024 * 1024 + 1, 1);
    expectDomainError(
      () => fixture.service.uploadImage({ bytes: new Uint8Array(huge), mimeType: 'image/png' }),
      PracticeV3ErrorCode.IMAGE_TOO_LARGE
    );
    expectDomainError(
      () => fixture.service.imageStore.inspectManagedImage('/etc/passwd'),
      PracticeV3ErrorCode.UNSAFE_IMAGE_PATH
    );
    expectDomainError(
      () => fixture.service.imageStore.inspectManagedImage('assets/practice-v3/../../secret.png'),
      PracticeV3ErrorCode.UNSAFE_IMAGE_PATH
    );
  });

  it('rejects symlinked managed assets and arbitrary answer-image paths during draft saves', () => {
    const fixture = makeFixture();
    const essay = createQuestion(fixture, {
      type: 'essay',
      stem: '请写出完整证明过程',
      options: [],
      answer: '略'
    });
    const png = makePng(2, 2, 99);
    const target = writeManagedImage(fixture, png);
    const outside = path.join(fixture.root, 'outside.png');
    fs.writeFileSync(outside, png);
    fs.rmSync(target);
    fs.symlinkSync(outside, target);
    const relPath = path
      .relative(path.join(fixture.userDataDir, 'store'), target)
      .split(path.sep)
      .join('/');
    expectDomainError(
      () => fixture.service.imageStore.inspectManagedImage(relPath),
      PracticeV3ErrorCode.UNSAFE_IMAGE_PATH
    );

    const normalTarget = writeManagedImage(fixture, makePng(2, 2, 42));
    const normalRel = path
      .relative(path.join(fixture.userDataDir, 'store'), normalTarget)
      .split(path.sep)
      .join('/');
    const paper = createPaperFromIds(fixture, [essay.id]);
    expectDomainError(
      () =>
        fixture.service.saveDraft(paper.paper.id, {
          expectedDraftVersion: 0,
          items: [{ questionId: essay.id, answerImages: ['/etc/passwd'] }]
        }),
      PracticeV3ErrorCode.UNSAFE_IMAGE_PATH
    );
    const draft = fixture.service.saveDraft(paper.paper.id, {
      expectedDraftVersion: 0,
      items: [
        {
          questionId: essay.id,
          answerImages: [normalRel],
          userAnswer: 'proof'
        }
      ]
    });
    expect(draft.items[0]?.answerImages).toEqual([normalRel]);
  });
});

describe('Paper composition, anti-leak projections and source ordering', () => {
  it('selects due/scheduled/fresh/mastered/all/custom sources with strict due_at ordering, budgets and no answer leaks', () => {
    const fixture = makeFixture();
    const q1 = createQuestion(fixture, { stem: '题目一' });
    const q2 = createQuestion(fixture, { stem: '题目二' });
    const q3 = createQuestion(fixture, { stem: '题目三' });
    const q7 = createQuestion(fixture, { stem: '题目七' });
    const q4 = createQuestion(fixture, { stem: '题目四' });
    const q5 = createQuestion(fixture, { stem: '题目五' });
    const q6 = createQuestion(fixture, { stem: '题目六' });

    const firstPaper = createPaperFromIds(fixture, [q1.id, q2.id, q3.id, q7.id], '初始卷');
    fixture.service.saveDraft(firstPaper.paper.id, {
      expectedDraftVersion: 0,
      items: [
        { questionId: q1.id, userAnswer: 'A' },
        { questionId: q2.id, userAnswer: 'B' },
        { questionId: q3.id, userAnswer: 'B' },
        { questionId: q7.id, userAnswer: 'B' }
      ]
    });
    const submitted = fixture.service.submitPaper(firstPaper.paper.id, {
      expectedDraftVersion: 1
    });
    expect(submitted.summary).toMatchObject({
      correct: 1,
      incorrect: 3,
      scheduled: 3,
      graduated: 1
    });
    fixture.service.manageReview({
      action: 'reschedule',
      questionIds: [q2.id, q7.id],
      dueAt: '2026-12-25'
    });
    fixture.service.manageReview({
      action: 'reschedule',
      questionId: q7.id,
      dueAt: '2026-12-27'
    });
    fixture.service.manageReview({
      action: 'reschedule',
      questionId: q2.id,
      dueAt: '2026-12-25'
    });

    const duePaper = fixture.service.createPaper({ source: 'due', shuffle: true });
    expect(duePaper.items.map((item) => item.questionId)).toEqual([q2.id, q7.id]);
    expect(duePaper.answersIncluded).toBe(false);
    const dueKeys = collectKeys(duePaper);
    expect(dueKeys.has('answer')).toBe(false);
    expect(dueKeys.has('analysis')).toBe(false);
    expect(JSON.stringify(duePaper)).not.toContain('"answer"');
    expect(JSON.stringify(duePaper)).not.toContain('"analysis"');
    expect(duePaper.paper.sourceFilter).toMatchObject({ source: 'due', shuffle: true });

    const scheduledPaper = fixture.service.createPaper({ source: 'scheduled' });
    expect(scheduledPaper.items.map((item) => item.questionId)).toEqual([q3.id]);

    const freshPaper = fixture.service.createPaper({ source: 'fresh' });
    expect(freshPaper.items.map((item) => item.questionId).sort()).toEqual(
      [q4.id, q5.id, q6.id].sort()
    );
    expect(freshPaper.items).toHaveLength(3);

    const masteredPaper = fixture.service.createPaper({ source: 'mastered' });
    expect(masteredPaper.items.map((item) => item.questionId)).toEqual([q1.id]);

    const allPaper = fixture.service.createPaper({ source: 'all' });
    expect(allPaper.items).toHaveLength(7);

    const customPaper = fixture.service.createPaper({
      source: 'custom',
      questionIds: [q4.id, q1.id]
    });
    expect(customPaper.items.map((item) => item.questionId)).toEqual([q4.id, q1.id]);
    expect(JSON.stringify(customPaper)).not.toContain('"answer"');
    expect(JSON.stringify(customPaper)).not.toContain('"analysis"');

    const budgetPaper = fixture.service.createPaper({ source: 'fresh', budgetSeconds: 100 });
    expect(budgetPaper.items).toHaveLength(2);
    const countedPaper = fixture.service.createPaper({ source: 'fresh', count: 1 });
    expect(countedPaper.items).toHaveLength(1);

    const fillQuestion = createQuestion(fixture, {
      subject: '语文',
      type: 'fill',
      stem: '请填写古诗名句',
      options: [],
      answer: '白日依山尽'
    });
    const typedPaper = fixture.service.createPaper({ source: 'fresh', types: ['fill'] });
    expect(typedPaper.items.map((item) => item.questionId)).toEqual([fillQuestion.id]);
    const subjectPaper = fixture.service.createPaper({ source: 'fresh', subject: '语文' });
    expect(subjectPaper.items.map((item) => item.questionId)).toEqual([fillQuestion.id]);

    const unjudgedPaper = fixture.service.createPaper({ source: 'custom', questionIds: [q4.id] });
    const readUnjudged = fixture.service.getPaper(unjudgedPaper.paper.id);
    expect(readUnjudged.answersIncluded).toBe(false);
    expect(JSON.stringify(readUnjudged)).not.toContain('"answer"');
    expect(JSON.stringify(readUnjudged)).not.toContain('"analysis"');
    const leakError = expectDomainError(
      () => fixture.service.getPaper(unjudgedPaper.paper.id, { includeAnswers: true }),
      PracticeV3ErrorCode.PAPER_NOT_JUDGED
    );
    expect(leakError.status).toBe(403);
    expectDomainError(
      () =>
        fixture.service.recordResults(unjudgedPaper.paper.id, {
          results: [{ questionId: q4.id, result: 'correct' }]
        }),
      PracticeV3ErrorCode.PAPER_NOT_JUDGED
    );
    expectDomainError(
      () =>
        fixture.service.correctAttempt(unjudgedPaper.paper.id, {
          questionId: q4.id,
          expectedResult: 'incorrect',
          correctedResult: 'correct',
          reason: 'not judged'
        }),
      PracticeV3ErrorCode.PAPER_NOT_JUDGED
    );
    expect(fixture.service.getGradingQueue().items).toHaveLength(0);

    const judgedRead = fixture.service.getPaper(firstPaper.paper.id);
    expect(judgedRead.answersIncluded).toBe(true);
    expect(judgedRead.items[0]?.snapshot.answer).toBe('A');
    const stripped = fixture.service.getPaper(firstPaper.paper.id, { includeAnswers: false });
    expect(stripped.answersIncluded).toBe(false);
    expect(JSON.stringify(stripped)).not.toContain('"answer"');
  });

  it('keeps the fresh zone disjoint from scheduled questions', () => {
    const fixture = makeFixture();
    const scheduledQuestion = createQuestion(fixture, { stem: '被手动排期的未做题' });
    const untouched = createQuestion(fixture, { stem: '真正的新题' });
    fixture.service.manageReview({
      action: 'reschedule',
      questionId: scheduledQuestion.id,
      dueAt: '2027-01-10'
    });
    const freshPaper = fixture.service.createPaper({ source: 'fresh' });
    expect(freshPaper.items.map((item) => item.questionId)).toEqual([untouched.id]);
    const scheduledPaper = fixture.service.createPaper({ source: 'scheduled' });
    expect(scheduledPaper.items.map((item) => item.questionId)).toEqual([scheduledQuestion.id]);
    expect(fixture.service.getOverview().questions).toMatchObject({
      active: 2,
      fresh: 1,
      scheduled: 1,
      due: 0,
      mastered: 0
    });
  });
});

describe('Draft saving with CAS, exclusions, multi-tags, notes and answer images', () => {
  it('supports CAS versions, exclusions, multi-tags, notes and up to three answer images without leaking answers', () => {
    const fixture = makeFixture();
    const single = createQuestion(fixture, {
      type: 'single',
      stem: '单选题干',
      options: ['甲', '乙', '丙'],
      answer: 'A'
    });
    const multi = createQuestion(fixture, {
      type: 'multi',
      stem: '多选题干',
      options: ['甲', '乙', '丙'],
      answer: 'A,C'
    });
    const essay = createQuestion(fixture, {
      type: 'essay',
      stem: '解答题题干',
      options: [],
      answer: '参考答案'
    });
    const paper = createPaperFromIds(fixture, [single.id, multi.id, essay.id], '草稿卷');
    const image1 = fixture.service.uploadImage({ bytes: new Uint8Array(makePng(2, 2, 11)) });
    const image2 = fixture.service.uploadImage({ bytes: new Uint8Array(makePng(2, 2, 22)) });
    const image3 = fixture.service.uploadImage({ bytes: new Uint8Array(makePng(2, 2, 33)) });

    const draft = fixture.service.saveDraft(paper.paper.id, {
      expectedDraftVersion: 0,
      items: [
        {
          questionId: single.id,
          userAnswer: ['a'],
          excludedOptions: ['C', 1],
          tagIds: ['tag_builtin_hesitant'],
          activeSeconds: 12.3456,
          timingCoverage: 'partial'
        },
        {
          questionId: multi.id,
          userAnswer: 'C,A',
          tagIds: ['tag_builtin_hesitant', 'tag_builtin_no_idea']
        },
        {
          questionId: essay.id,
          userAnswer: 'proof draft',
          note: 'my note',
          summaryNote: 'summary text',
          notes: [
            {
              kind: 'selection',
              quoteText: '关键一步',
              body: 'why is this step true?',
              toIssue: true
            }
          ],
          answerImages: [image1.relPath, image2.relPath]
        }
      ]
    });
    expect(draft.draftVersion).toBe(1);
    expect(draft.answersIncluded).toBe(false);
    expect(JSON.stringify(draft)).not.toContain('"answer"');
    expect(JSON.stringify(draft)).not.toContain('"analysis"');

    const current = fixture.service.getPaper(paper.paper.id);
    const singleItem = current.items.find((item) => item.questionId === single.id);
    const multiItem = current.items.find((item) => item.questionId === multi.id);
    const essayItem = current.items.find((item) => item.questionId === essay.id);
    expect(singleItem).toMatchObject({
      userAnswer: 'A',
      excludedOptions: [1, 2],
      timingCoverage: 'partial',
      activeSeconds: 12.346
    });
    expect(singleItem?.tags.map((tag) => tag.key)).toEqual(['hesitant']);
    expect(multiItem?.userAnswer).toBe('AC');
    expect(multiItem?.tags.map((tag) => tag.key).sort()).toEqual(['hesitant', 'no_idea']);
    expect(essayItem?.answerImages).toEqual([image1.relPath, image2.relPath]);
    expect(essayItem?.notes.map((note) => note.kind).sort()).toEqual([
      'note',
      'selection',
      'summary'
    ]);
    const selectionNote = essayItem?.notes.find((note) => note.kind === 'selection');
    expect(selectionNote?.quoteText).toBe('关键一步');
    expect(selectionNote?.body).toBe('why is this step true?');
    expect(
      fixture.scalar(
        'SELECT to_issue FROM practice_v3_attempt_notes WHERE id = ?',
        selectionNote?.id ?? ''
      )
    ).toBe(1);

    const second = fixture.service.saveDraft(paper.paper.id, {
      expectedDraftVersion: 1,
      items: [
        {
          questionId: essay.id,
          summaryNote: 'summary text v2',
          notes: [{ id: selectionNote?.id, body: 'updated selection body' }],
          answerImages: [image1.relPath, image2.relPath, image3.relPath]
        }
      ]
    });
    expect(second.draftVersion).toBe(2);
    const afterSecond = fixture.service.getPaper(paper.paper.id);
    const essayAfter = afterSecond.items.find((item) => item.questionId === essay.id);
    expect(essayAfter?.answerImages).toEqual([image1.relPath, image2.relPath, image3.relPath]);
    expect(essayAfter?.notes).toHaveLength(3);
    expect(essayAfter?.notes.find((note) => note.kind === 'summary')?.body).toBe('summary text v2');
    expect(essayAfter?.notes.find((note) => note.kind === 'selection')?.body).toBe(
      'updated selection body'
    );

    expectDomainError(
      () =>
        fixture.service.saveDraft(paper.paper.id, {
          expectedDraftVersion: 1,
          items: [{ questionId: single.id, userAnswer: 'B' }]
        }),
      PracticeV3ErrorCode.DRAFT_VERSION_CONFLICT
    );
    expect(
      fixture.service.getPaper(paper.paper.id).items.find((item) => item.questionId === single.id)
        ?.userAnswer
    ).toBe('A');

    expectDomainError(
      () =>
        fixture.service.saveDraft(paper.paper.id, {
          expectedDraftVersion: 2,
          items: [
            { questionId: single.id, userAnswer: 'B' },
            {
              questionId: essay.id,
              answerImages: [image1.relPath, image2.relPath, image3.relPath, image1.assetId]
            }
          ]
        }),
      PracticeV3ErrorCode.LIMIT_EXCEEDED
    );
    expect(
      fixture.service.getPaper(paper.paper.id).items.find((item) => item.questionId === single.id)
        ?.userAnswer
    ).toBe('A');

    expectDomainError(
      () =>
        fixture.service.saveDraft(paper.paper.id, {
          expectedDraftVersion: 2,
          items: [{ questionId: single.id, answerImages: [image1.relPath] }]
        }),
      PracticeV3ErrorCode.INVALID_INPUT
    );
    expectDomainError(
      () =>
        fixture.service.saveDraft(paper.paper.id, {
          expectedDraftVersion: 2,
          items: [{ questionId: 'q3_missing', userAnswer: 'A' }]
        }),
      PracticeV3ErrorCode.NOT_FOUND
    );
    expectDomainError(
      () =>
        fixture.service.saveDraft(paper.paper.id, {
          expectedDraftVersion: 2,
          items: [{ questionId: single.id, excludedOptions: ['D'] }]
        }),
      PracticeV3ErrorCode.INVALID_INPUT
    );
  });
});

describe('Submit grading, review scheduling, sprint scaling and idempotency', () => {
  it('auto-grades objective answers, handles blank subjective no_idea/skipped/pending, creates issues and schedules reviews', () => {
    const fixture = makeFixture();
    const now = fixture.clock.value;
    const singleCorrect = createQuestion(fixture, {
      stem: '单选正确',
      options: ['甲', '乙', '丙'],
      answer: 'A'
    });
    const singleWrong = createQuestion(fixture, {
      stem: '单选错误',
      options: ['甲', '乙'],
      answer: 'A'
    });
    const multiExact = createQuestion(fixture, {
      type: 'multi',
      stem: '多选全对',
      options: ['甲', '乙', '丙'],
      answer: 'A,C'
    });
    const multiPartial = createQuestion(fixture, {
      type: 'multi',
      stem: '多选半对',
      options: ['甲', '乙', '丙'],
      answer: 'A,C'
    });
    const multiWrong = createQuestion(fixture, {
      type: 'multi',
      stem: '多选错误',
      options: ['甲', '乙', '丙'],
      answer: 'A,C'
    });
    const fillAnswered = createQuestion(fixture, {
      type: 'fill',
      stem: '填空已作答',
      options: [],
      answer: '42'
    });
    const fillBlankNoIdea = createQuestion(fixture, {
      type: 'fill',
      stem: '填空空白没思路',
      options: [],
      answer: '42'
    });
    const essayBlank = createQuestion(fixture, {
      type: 'essay',
      stem: '解答空白跳过',
      options: [],
      answer: '略'
    });
    const essayAnswered = createQuestion(fixture, {
      type: 'essay',
      stem: '解答已作答',
      options: [],
      answer: '参考答案'
    });
    const essayBlankNoIdea = createQuestion(fixture, {
      type: 'essay',
      stem: '解答空白没思路',
      options: [],
      answer: '参考答案'
    });
    const image = fixture.service.uploadImage({ bytes: new Uint8Array(makePng(2, 2, 77)) });
    const paper = createPaperFromIds(
      fixture,
      [
        singleCorrect.id,
        singleWrong.id,
        multiExact.id,
        multiPartial.id,
        multiWrong.id,
        fillAnswered.id,
        fillBlankNoIdea.id,
        essayBlank.id,
        essayAnswered.id,
        essayBlankNoIdea.id
      ],
      '综合卷'
    );
    fixture.service.saveDraft(paper.paper.id, {
      expectedDraftVersion: 0,
      items: [
        { questionId: singleCorrect.id, userAnswer: 'A' },
        { questionId: singleWrong.id, userAnswer: 'B' },
        { questionId: multiExact.id, userAnswer: 'C,A' },
        { questionId: multiPartial.id, userAnswer: 'A' },
        { questionId: multiWrong.id, userAnswer: 'B' },
        { questionId: fillAnswered.id, userAnswer: '42', tagIds: ['tag_builtin_hesitant'] },
        { questionId: fillBlankNoIdea.id, tagIds: ['tag_builtin_no_idea'] },
        { questionId: essayBlank.id, notes: [{ kind: 'note', body: '时间不够' }] },
        {
          questionId: essayAnswered.id,
          userAnswer: 'my proof',
          tagIds: ['tag_builtin_confused'],
          answerImages: [image.relPath],
          notes: [
            {
              kind: 'selection',
              quoteText: '这一步为什么成立',
              body: '没看懂',
              toIssue: true
            }
          ]
        },
        { questionId: essayBlankNoIdea.id, tagIds: ['tag_builtin_no_idea'] }
      ]
    });
    const submitted = fixture.service.submitPaper(paper.paper.id, {
      operationId: 'submit-1',
      expectedDraftVersion: 1
    });
    expect(submitted.answersIncluded).toBe(true);
    expect(submitted.summary).toMatchObject({
      total: 10,
      correct: 2,
      incorrect: 4,
      partial: 1,
      pending: 2,
      skipped: 1,
      score: 2,
      totalScore: 9,
      issuesCreated: 6,
      issuesReused: 0,
      scheduled: 5,
      graduated: 2
    });
    const detail = fixture.service.getPaper(paper.paper.id);
    const verdicts = new Map(detail.items.map((item) => [item.questionId, item.effectiveVerdict]));
    expect(verdicts.get(singleCorrect.id)).toBe('correct');
    expect(verdicts.get(singleWrong.id)).toBe('incorrect');
    expect(verdicts.get(multiExact.id)).toBe('correct');
    expect(verdicts.get(multiPartial.id)).toBe('partial');
    expect(verdicts.get(multiWrong.id)).toBe('incorrect');
    expect(verdicts.get(fillAnswered.id)).toBe('pending');
    expect(verdicts.get(fillBlankNoIdea.id)).toBe('incorrect');
    expect(verdicts.get(essayBlank.id)).toBe('skipped');
    expect(verdicts.get(essayAnswered.id)).toBe('pending');
    expect(verdicts.get(essayBlankNoIdea.id)).toBe('incorrect');
    expect(detail.items.every((item) => item.snapshot.answer !== undefined)).toBe(true);
    expect(detail.paper).toMatchObject({ judged: true, score: 2, totalScore: 9 });

    const expectedDue = computeReviewDueAt(now, 3);
    const scheduleRows = fixture
      .rows('SELECT question_id, due_at, wrong_count FROM practice_v3_review_schedule')
      .sort((left, right) => String(left.question_id).localeCompare(String(right.question_id)));
    expect(scheduleRows).toHaveLength(5);
    expect(
      scheduleRows.every((row) => row.due_at === expectedDue && Number(row.wrong_count) === 1)
    ).toBe(true);
    expect(scheduleRows.map((row) => row.question_id)).not.toContain(singleCorrect.id);
    expect(scheduleRows.map((row) => row.question_id)).not.toContain(fillAnswered.id);

    const issues = fixture.service.listIssues({ status: 'all', pageSize: 200 });
    expect(issues.total).toBe(6);
    const noteIssue = issues.items.find((issue) => issue.questionId === essayAnswered.id);
    expect(noteIssue?.sourceKind).toBe('user_note');
    expect(noteIssue?.quoteText).toBe('这一步为什么成立');
    expect(noteIssue?.studyContext.attempt?.userAnswer).toBe('my proof');
    const wrongIssue = issues.items.find((issue) => issue.questionId === singleWrong.id);
    expect(wrongIssue?.sourceKind).toBe('auto_wrong');
    expect(wrongIssue?.studyContext.attempt?.effectiveVerdict).toBe('incorrect');
    const essayNotes =
      detail.items.find((item) => item.questionId === essayAnswered.id)?.notes ?? [];
    expect(essayNotes.find((note) => note.kind === 'selection')?.issueId).toBe(noteIssue?.id);

    const replay = fixture.service.submitPaper(paper.paper.id, {
      operationId: 'submit-1',
      expectedDraftVersion: 1
    });
    expect(replay.replayed).toBe(true);
    expect(replay.summary).toEqual(submitted.summary);
    expect(fixture.scalar('SELECT COUNT(*) FROM practice_v3_issues')).toBe(6);
    expect(fixture.scalar('SELECT COUNT(*) FROM practice_v3_review_events')).toBe(7);
    expectDomainError(
      () =>
        fixture.service.submitPaper(paper.paper.id, {
          operationId: 'submit-1',
          expectedDraftVersion: 1,
          sprintMode: true
        }),
      PracticeV3ErrorCode.OPERATION_REUSED
    );
    expectDomainError(
      () => fixture.service.submitPaper(paper.paper.id, { expectedDraftVersion: 1 }),
      PracticeV3ErrorCode.PAPER_ALREADY_JUDGED
    );
    expectDomainError(
      () =>
        fixture.service.saveDraft(paper.paper.id, {
          expectedDraftVersion: 1,
          items: [{ questionId: singleWrong.id, userAnswer: 'A' }]
        }),
      PracticeV3ErrorCode.PAPER_ALREADY_JUDGED
    );
  });

  it('uses CAS draft_version on submit and rolls back on version conflict', () => {
    const fixture = makeFixture();
    const question = createQuestion(fixture);
    const paper = createPaperFromIds(fixture, [question.id]);
    fixture.service.saveDraft(paper.paper.id, {
      expectedDraftVersion: 0,
      items: [{ questionId: question.id, userAnswer: 'A' }]
    });
    expectDomainError(
      () => fixture.service.submitPaper(paper.paper.id, { expectedDraftVersion: 0 }),
      PracticeV3ErrorCode.DRAFT_VERSION_CONFLICT
    );
    expect(fixture.service.getPaper(paper.paper.id).paper.judged).toBe(false);
    const submitted = fixture.service.submitPaper(paper.paper.id, { expectedDraftVersion: 1 });
    expect(submitted.paper.judged).toBe(true);
  });

  it('freezes question snapshots so later edits do not change paper content or grading', () => {
    const fixture = makeFixture();
    const question = createQuestion(fixture, {
      stem: '冻结前的题干',
      options: ['甲', '乙'],
      answer: 'A'
    });
    const paper = createPaperFromIds(fixture, [question.id], '冻结卷');
    fixture.service.saveQuestions({
      questions: [
        {
          id: question.id,
          contentRevision: 1,
          stem: '冻结后的新题干',
          answer: 'B'
        }
      ]
    });
    const unjudged = fixture.service.getPaper(paper.paper.id);
    expect(unjudged.items[0]?.snapshot.stem).toBe('冻结前的题干');
    fixture.service.saveDraft(paper.paper.id, {
      expectedDraftVersion: 0,
      items: [{ questionId: question.id, userAnswer: 'A' }]
    });
    const submitted = fixture.service.submitPaper(paper.paper.id, { expectedDraftVersion: 1 });
    expect(submitted.items[0]?.snapshot).toMatchObject({
      stem: '冻结前的题干',
      answer: 'A'
    });
    expect(submitted.items[0]?.effectiveVerdict).toBe('correct');
    expect(fixture.service.getQuestion(question.id)).toMatchObject({
      stem: '冻结后的新题干',
      answer: 'B',
      contentRevision: 2
    });
  });

  it('revalidates managed answer images at submit time and rolls back on tampering', () => {
    const fixture = makeFixture();
    const essay = createQuestion(fixture, {
      type: 'essay',
      stem: '手写解答题',
      options: [],
      answer: '略'
    });
    const png = makePng(2, 2, 55);
    const target = writeManagedImage(fixture, png);
    const rel = path
      .relative(path.join(fixture.userDataDir, 'store'), target)
      .split(path.sep)
      .join('/');
    const paper = createPaperFromIds(fixture, [essay.id]);
    fixture.service.saveDraft(paper.paper.id, {
      expectedDraftVersion: 0,
      items: [{ questionId: essay.id, userAnswer: 'proof', answerImages: [rel] }]
    });
    const outside = path.join(fixture.root, 'outside-submit.png');
    fs.writeFileSync(outside, png);
    fs.rmSync(target);
    fs.symlinkSync(outside, target);
    expectDomainError(
      () => fixture.service.submitPaper(paper.paper.id, { expectedDraftVersion: 1 }),
      PracticeV3ErrorCode.UNSAFE_IMAGE_PATH
    );
    expect(fixture.service.getPaper(paper.paper.id).paper.judged).toBe(false);
    expect(fixture.scalar('SELECT COUNT(*) FROM practice_v3_issues')).toBe(0);
  });

  it('scales wrong-answer intervals in sprint mode by days-to-exam and falls back to three days outside it', () => {
    const fixture = makeFixture();
    const day0 = studyDayKey(fixture.clock.value);
    expect(
      computeReviewIntervalDays({
        now: fixture.clock.value,
        sprintMode: true,
        examDate: addStudyDays(day0, 40)
      })
    ).toBe(3);
    expect(
      computeReviewIntervalDays({
        now: fixture.clock.value,
        sprintMode: true,
        examDate: addStudyDays(day0, 20)
      })
    ).toBe(2);
    expect(
      computeReviewIntervalDays({
        now: fixture.clock.value,
        sprintMode: true,
        examDate: addStudyDays(day0, 1)
      })
    ).toBe(1);
    expect(
      computeReviewIntervalDays({
        now: fixture.clock.value,
        sprintMode: true,
        examDate: day0
      })
    ).toBe(1);
    expect(
      computeReviewIntervalDays({
        now: fixture.clock.value,
        sprintMode: true,
        examDate: addStudyDays(day0, 41)
      })
    ).toBe(3);
    expect(
      computeReviewIntervalDays({
        now: fixture.clock.value,
        sprintMode: false,
        examDate: day0
      })
    ).toBe(3);

    const question = createQuestion(fixture, { stem: '冲刺排期题' });
    const submitWrong = (
      paperTitle: string,
      options: { sprintMode?: boolean; examDate?: string | null }
    ) => {
      const paper = createPaperFromIds(fixture, [question.id], paperTitle);
      fixture.service.saveDraft(paper.paper.id, {
        expectedDraftVersion: 0,
        items: [{ questionId: question.id, userAnswer: 'B' }]
      });
      return fixture.service.submitPaper(paper.paper.id, {
        expectedDraftVersion: 1,
        ...options
      });
    };
    fixture.service.savePreferences({ sprintMode: true, examDate: addStudyDays(day0, 20) });
    const prefs = fixture.service.getPreferences();
    expect(prefs).toMatchObject({ sprintMode: true, examDate: addStudyDays(day0, 20) });

    submitWrong('偏好冲刺', {});
    expect(fixture.rows('SELECT due_at FROM practice_v3_review_schedule')[0]?.due_at).toBe(
      computeReviewDueAt(fixture.clock.value, 2)
    );
    submitWrong('显式关闭冲刺', { sprintMode: false });
    expect(fixture.rows('SELECT due_at FROM practice_v3_review_schedule')[0]?.due_at).toBe(
      computeReviewDueAt(fixture.clock.value, 3)
    );
    submitWrong('考试当天', { sprintMode: true, examDate: day0 });
    expect(fixture.rows('SELECT due_at FROM practice_v3_review_schedule')[0]?.due_at).toBe(
      computeReviewDueAt(fixture.clock.value, 1)
    );
  });
});

describe('Grading queue, agent recordResults and append-only corrections', () => {
  it('returns pending judged items with safe absolute image paths and honors recordResults idempotency and no-overwrite rules', () => {
    const fixture = makeFixture();
    const fill1 = createQuestion(fixture, {
      type: 'fill',
      stem: '填空一',
      options: [],
      answer: '答案一'
    });
    const fill2 = createQuestion(fixture, {
      type: 'fill',
      stem: '填空二',
      options: [],
      answer: '答案二'
    });
    const essay = createQuestion(fixture, {
      type: 'essay',
      stem: '解答一',
      options: [],
      answer: '参考解答'
    });
    const single = createQuestion(fixture, {
      type: 'single',
      stem: '单选自动判分',
      options: ['甲', '乙'],
      answer: 'A'
    });
    const image = fixture.service.uploadImage({ bytes: new Uint8Array(makeJpeg(3, 2)) });
    const paper = createPaperFromIds(fixture, [fill1.id, fill2.id, essay.id, single.id]);
    fixture.service.saveDraft(paper.paper.id, {
      expectedDraftVersion: 0,
      items: [
        { questionId: fill1.id, userAnswer: '我的答案一' },
        { questionId: fill2.id, userAnswer: '我的答案二' },
        { questionId: essay.id, userAnswer: '解答过程', answerImages: [image.relPath] },
        { questionId: single.id, userAnswer: 'B' }
      ]
    });
    expect(fixture.service.getGradingQueue().items).toHaveLength(0);
    const submitted = fixture.service.submitPaper(paper.paper.id, { expectedDraftVersion: 1 });
    expect(submitted.summary).toMatchObject({ pending: 3, incorrect: 1 });

    const queue = fixture.service.getGradingQueue();
    expect(queue.total).toBe(3);
    expect(queue.items).toHaveLength(3);
    const essayQueue = queue.items.find((item) => item.questionId === essay.id);
    expect(essayQueue?.snapshot.answer).toBe('参考解答');
    expect(essayQueue?.snapshot.analysis).toBe('直接代入计算。');
    expect(essayQueue?.answerImages).toHaveLength(1);
    const resolvedImage = essayQueue?.answerImages[0];
    expect(resolvedImage?.relPath).toBe(image.relPath);
    const expectedAssetPath = fs.realpathSync(
      path.join(fixture.userDataDir, 'store', ...image.relPath.split('/'))
    );
    expect(resolvedImage?.absPath).toBe(expectedAssetPath);
    expect(
      resolvedImage?.absPath.startsWith(
        fs.realpathSync(path.join(fixture.userDataDir, 'store', 'assets', 'practice-v3'))
      )
    ).toBe(true);
    expect(fs.existsSync(resolvedImage?.absPath ?? '')).toBe(true);
    expect(essayQueue?.missingImages).toEqual([]);

    const recorded = fixture.service.recordResults(paper.paper.id, {
      operationId: 'rr-1',
      results: [
        { questionId: fill1.id, result: 'correct', comment: '很好' },
        { questionId: fill2.id, result: 'incorrect', comment: '再练' },
        { questionId: essay.id, result: 'partial' },
        { questionId: single.id, result: 'correct' }
      ]
    });
    expect(recorded.updated).toHaveLength(3);
    expect(recorded.unchanged).toHaveLength(0);
    expect(recorded.skipped).toHaveLength(1);
    expect(recorded.skipped[0]).toMatchObject({
      questionId: single.id,
      reason: 'already_graded',
      current: 'incorrect',
      requested: 'correct'
    });
    expect(recorded.errors).toEqual([]);
    const after = fixture.service.getPaper(paper.paper.id);
    const fill1Item = after.items.find((item) => item.questionId === fill1.id);
    const fill2Item = after.items.find((item) => item.questionId === fill2.id);
    const essayItem = after.items.find((item) => item.questionId === essay.id);
    const singleItem = after.items.find((item) => item.questionId === single.id);
    expect(fill1Item).toMatchObject({
      userAnswer: '我的答案一',
      effectiveVerdict: 'correct',
      gradingComment: '很好'
    });
    expect(fill2Item).toMatchObject({
      userAnswer: '我的答案二',
      effectiveVerdict: 'incorrect',
      gradingComment: '再练'
    });
    expect(essayItem?.effectiveVerdict).toBe('partial');
    expect(singleItem?.effectiveVerdict).toBe('incorrect');
    expect(after.paper).toMatchObject({ score: 1, totalScore: 4 });
    expect(fixture.service.getGradingQueue().items).toHaveLength(0);
    expect(
      fixture
        .rows('SELECT question_id FROM practice_v3_review_schedule')
        .map((row) => row.question_id)
        .sort()
    ).toEqual([fill2.id, essay.id, single.id].sort());
    expect(
      fixture.scalar(
        "SELECT COUNT(*) FROM practice_v3_issues WHERE paper_id = ? AND source_kind = 'agent'",
        paper.paper.id
      )
    ).toBe(2);
    const eventsBeforeReplay = fixture.scalar('SELECT COUNT(*) FROM practice_v3_review_events');
    const replay = fixture.service.recordResults(paper.paper.id, {
      operationId: 'rr-1',
      results: [
        { questionId: fill1.id, result: 'correct', comment: '很好' },
        { questionId: fill2.id, result: 'incorrect', comment: '再练' },
        { questionId: essay.id, result: 'partial' },
        { questionId: single.id, result: 'correct' }
      ]
    });
    expect(replay.replayed).toBe(true);
    expect(fixture.scalar('SELECT COUNT(*) FROM practice_v3_review_events')).toBe(
      eventsBeforeReplay
    );
    expectDomainError(
      () =>
        fixture.service.recordResults(paper.paper.id, {
          operationId: 'rr-1',
          results: [{ questionId: fill1.id, result: 'incorrect' }]
        }),
      PracticeV3ErrorCode.OPERATION_REUSED
    );
    const secondPass = fixture.service.recordResults(paper.paper.id, {
      results: [
        { questionId: fill1.id, result: 'correct' },
        { questionId: fill2.id, result: 'incorrect' },
        { questionId: essay.id, result: 'partial' },
        { questionId: single.id, result: 'correct' }
      ]
    });
    expect(secondPass.updated).toHaveLength(0);
    expect(secondPass.unchanged).toHaveLength(3);
    expect(secondPass.skipped).toHaveLength(1);
  });

  it('appends corrections, syncs schedules in-transaction and never lets an older paper overwrite a newer attempt schedule', () => {
    const fixture = makeFixture();
    const question = createQuestion(fixture, {
      stem: '可改判题',
      options: ['甲', '乙'],
      answer: 'A'
    });
    const paper = createPaperFromIds(fixture, [question.id], '改判卷');
    fixture.service.saveDraft(paper.paper.id, {
      expectedDraftVersion: 0,
      items: [{ questionId: question.id, userAnswer: 'B' }]
    });
    fixture.service.submitPaper(paper.paper.id, { expectedDraftVersion: 1 });

    const firstCorrection = fixture.service.correctAttempt(paper.paper.id, {
      operationId: 'corr-1',
      questionId: question.id,
      expectedResult: 'incorrect',
      correctedResult: 'correct',
      reason: '答案键写错了'
    });
    expect(firstCorrection).toMatchObject({
      scheduleUpdated: true,
      review: null
    });
    expect(firstCorrection.correction).toMatchObject({
      revision: 1,
      expectedResult: 'incorrect',
      correctedResult: 'correct'
    });
    expect(firstCorrection.item.effectiveVerdict).toBe('correct');
    expect(firstCorrection.paper).toMatchObject({ score: 1, totalScore: 1 });
    expect(
      fixture.scalar(
        'SELECT COUNT(*) FROM practice_v3_review_schedule WHERE question_id = ?',
        question.id
      )
    ).toBe(0);
    expect(() =>
      fixture.raw
        .prepare('UPDATE practice_v3_corrections SET reason = ? WHERE id = ?')
        .run('tamper', firstCorrection.correction.id)
    ).toThrow(/append-only/);
    expect(() =>
      fixture.raw
        .prepare('DELETE FROM practice_v3_corrections WHERE id = ?')
        .run(firstCorrection.correction.id)
    ).toThrow(/append-only/);

    const replay = fixture.service.correctAttempt(paper.paper.id, {
      operationId: 'corr-1',
      questionId: question.id,
      expectedResult: 'incorrect',
      correctedResult: 'correct',
      reason: '答案键写错了'
    });
    expect(replay.replayed).toBe(true);
    expect(fixture.scalar('SELECT COUNT(*) FROM practice_v3_corrections')).toBe(1);
    expectDomainError(
      () =>
        fixture.service.correctAttempt(paper.paper.id, {
          operationId: 'corr-1',
          questionId: question.id,
          expectedResult: 'correct',
          correctedResult: 'incorrect',
          reason: 'different payload'
        }),
      PracticeV3ErrorCode.OPERATION_REUSED
    );
    expectDomainError(
      () =>
        fixture.service.correctAttempt(paper.paper.id, {
          questionId: question.id,
          expectedResult: 'incorrect',
          correctedResult: 'partial',
          reason: 'wrong expected'
        }),
      PracticeV3ErrorCode.CORRECTION_CONFLICT
    );
    expectDomainError(
      () =>
        fixture.service.correctAttempt(paper.paper.id, {
          questionId: question.id,
          expectedResult: 'correct',
          correctedResult: 'correct',
          reason: 'no change'
        }),
      PracticeV3ErrorCode.INVALID_INPUT
    );
    const secondCorrection = fixture.service.correctAttempt(paper.paper.id, {
      questionId: question.id,
      expectedResult: 'correct',
      correctedResult: 'partial',
      reason: 'only half right'
    });
    expect(secondCorrection.correction.revision).toBe(2);
    expect(secondCorrection.scheduleUpdated).toBe(true);
    expect(secondCorrection.review?.dueAt).toBe(computeReviewDueAt(fixture.clock.value, 3));

    fixture.advanceDays(1);
    const paperB = createPaperFromIds(fixture, [question.id], '新卷B');
    fixture.service.saveDraft(paperB.paper.id, {
      expectedDraftVersion: 0,
      items: [{ questionId: question.id, userAnswer: 'A' }]
    });
    fixture.service.submitPaper(paperB.paper.id, { expectedDraftVersion: 1 });
    expect(
      fixture.scalar(
        'SELECT COUNT(*) FROM practice_v3_review_schedule WHERE question_id = ?',
        question.id
      )
    ).toBe(0);

    fixture.advanceDays(1);
    const paperC = createPaperFromIds(fixture, [question.id], '新卷C');
    fixture.service.saveDraft(paperC.paper.id, {
      expectedDraftVersion: 0,
      items: [{ questionId: question.id, userAnswer: 'B' }]
    });
    fixture.service.submitPaper(paperC.paper.id, { expectedDraftVersion: 1 });
    const scheduleAfterC = fixture.rows(
      'SELECT due_at FROM practice_v3_review_schedule WHERE question_id = ?',
      question.id
    )[0]?.due_at;
    expect(scheduleAfterC).toBe(computeReviewDueAt(fixture.clock.value, 3));
    const eventsBefore = fixture.scalar('SELECT COUNT(*) FROM practice_v3_review_events');
    const oldCorrection = fixture.service.correctAttempt(paper.paper.id, {
      questionId: question.id,
      expectedResult: 'partial',
      correctedResult: 'correct',
      reason: 'correct old paper only'
    });
    expect(oldCorrection.scheduleUpdated).toBe(false);
    expect(oldCorrection.item.effectiveVerdict).toBe('correct');
    expect(oldCorrection.review?.dueAt).toBe(scheduleAfterC);
    expect(
      fixture.rows(
        'SELECT due_at FROM practice_v3_review_schedule WHERE question_id = ?',
        question.id
      )[0]?.due_at
    ).toBe(scheduleAfterC);
    expect(fixture.scalar('SELECT COUNT(*) FROM practice_v3_review_events')).toBe(eventsBefore);
  });
});

describe('Issue flow (疑问心流) with live studyContext', () => {
  function setupIssueFixture(): {
    fixture: Fixture;
    question: PracticeV3Question;
    paperId: string;
    autoIssueId: string;
  } {
    const fixture = makeFixture();
    const question = createQuestion(fixture, {
      stem: '条件概率与联合概率的区别是什么？',
      options: ['甲', '乙', '丙'],
      answer: 'B',
      analysis: '条件概率是联合概率除以条件事件概率。'
    });
    const paper = createPaperFromIds(fixture, [question.id], '疑问卷');
    fixture.service.saveDraft(paper.paper.id, {
      expectedDraftVersion: 0,
      items: [
        {
          questionId: question.id,
          userAnswer: 'A',
          excludedOptions: ['C'],
          tagIds: ['tag_builtin_confused'],
          notes: [
            {
              kind: 'selection',
              quoteText: '条件事件',
              body: '为什么分母不同？'
            }
          ]
        }
      ]
    });
    fixture.service.submitPaper(paper.paper.id, { expectedDraftVersion: 1 });
    const issues = fixture.service.listIssues({ paperId: paper.paper.id });
    const autoIssueId = issues.items[0]?.id ?? '';
    return { fixture, question, paperId: paper.paper.id, autoIssueId };
  }

  it('assembles live context without writing audit snapshots and supports create/reply/status CAS', () => {
    const { fixture, question, paperId, autoIssueId } = setupIssueFixture();
    const writesBefore = fixture.service.getWriteCount();
    const listed = fixture.service.listIssues({ status: 'pending' });
    expect(listed.total).toBe(1);
    const autoIssue = listed.items[0];
    expect(autoIssue?.id).toBe(autoIssueId);
    expect(autoIssue).toMatchObject({
      questionId: question.id,
      paperId,
      sourceKind: 'auto_wrong',
      status: 'pending',
      version: 1
    });
    expect(autoIssue?.studyContext.question).toMatchObject({
      id: question.id,
      answer: 'B',
      analysis: '条件概率是联合概率除以条件事件概率。'
    });
    expect(autoIssue?.studyContext.paper?.id).toBe(paperId);
    expect(autoIssue?.studyContext.attempt).toMatchObject({
      userAnswer: 'A',
      excludedOptions: [2],
      effectiveVerdict: 'incorrect'
    });
    expect(autoIssue?.studyContext.attempt?.tags.map((tag) => tag.key)).toEqual(['confused']);
    expect(autoIssue?.studyContext.attempt?.notes[0]?.body).toBe('为什么分母不同？');
    expect(autoIssue?.studyContext.replies).toEqual([]);

    fixture.service.getQuestionContext({ questionIds: [question.id], attemptLimit: 5 });
    fixture.service.listIssues({ hasNote: true, subject: '数学', tag: 'confused' });
    expect(fixture.service.getWriteCount()).toBe(writesBefore);
    expect(fixture.scalar("SELECT COUNT(*) FROM sqlite_master WHERE name LIKE '%audit%'")).toBe(0);

    const manual = fixture.service.createIssue({
      operationId: 'issue-create-1',
      questionId: question.id,
      quoteText: '手动标记的疑问',
      sourceKind: 'manual'
    });
    expect(manual).toMatchObject({
      questionId: question.id,
      paperId: null,
      quoteText: '手动标记的疑问',
      sourceKind: 'manual',
      status: 'pending',
      version: 1
    });
    expect(manual.studyContext.question?.answer).toBe('B');
    expect(manual.studyContext.attempt).toBeNull();
    const issueCount = fixture.scalar('SELECT COUNT(*) FROM practice_v3_issues');
    const manualReplay = fixture.service.createIssue({
      operationId: 'issue-create-1',
      questionId: question.id,
      quoteText: '手动标记的疑问',
      sourceKind: 'manual'
    });
    expect(manualReplay.id).toBe(manual.id);
    expect(fixture.scalar('SELECT COUNT(*) FROM practice_v3_issues')).toBe(issueCount);
    expectDomainError(
      () =>
        fixture.service.createIssue({
          operationId: 'issue-create-1',
          questionId: question.id,
          quoteText: '不同 payload'
        }),
      PracticeV3ErrorCode.OPERATION_REUSED
    );

    const answered = fixture.service.updateIssue(manual.id, {
      operationId: 'issue-update-1',
      expectedVersion: 1,
      reply: { body: '条件概率有三个要素：样本空间、条件事件、联合事件。', actor: 'agent' }
    });
    expect(answered.status).toBe('answered');
    expect(answered.version).toBe(2);
    expect(answered.studyContext.replies).toHaveLength(1);
    expect(answered.studyContext.replies[0]).toMatchObject({
      body: '条件概率有三个要素：样本空间、条件事件、联合事件。',
      actor: 'agent'
    });
    const updateReplay = fixture.service.updateIssue(manual.id, {
      operationId: 'issue-update-1',
      expectedVersion: 1,
      reply: { body: '条件概率有三个要素：样本空间、条件事件、联合事件。', actor: 'agent' }
    });
    expect(updateReplay.version).toBe(2);
    expect(fixture.scalar('SELECT COUNT(*) FROM practice_v3_issue_replies')).toBe(1);
    expectDomainError(
      () =>
        fixture.service.updateIssue(manual.id, {
          operationId: 'issue-update-1',
          expectedVersion: 1,
          status: 'resolved'
        }),
      PracticeV3ErrorCode.OPERATION_REUSED
    );
    expectDomainError(
      () => fixture.service.updateIssue(manual.id, { expectedVersion: 1, status: 'resolved' }),
      PracticeV3ErrorCode.VERSION_CONFLICT
    );

    const resolved = fixture.service.updateIssue(manual.id, {
      expectedVersion: 2,
      status: 'resolved'
    });
    expect(resolved).toMatchObject({ status: 'resolved', version: 3 });
    const followup = fixture.service.updateIssue(manual.id, {
      expectedVersion: 3,
      status: 'answered',
      reply: '追问：如果条件事件概率为 0 呢？',
      actor: 'user'
    });
    expect(followup).toMatchObject({ status: 'answered', version: 4 });
    expect(followup.studyContext.replies).toHaveLength(2);
    expect(followup.studyContext.replies[1]?.actor).toBe('user');
    expectDomainError(
      () => fixture.service.updateIssue(manual.id, { expectedVersion: 4 }),
      PracticeV3ErrorCode.INVALID_INPUT
    );
    expectDomainError(
      () =>
        fixture.service.updateIssue(manual.id, { expectedVersion: 4, status: 'bogus' as never }),
      PracticeV3ErrorCode.INVALID_INPUT
    );
    expectDomainError(
      () => fixture.service.updateIssue(manual.id, { expectedVersion: 4, reply: '   ' }),
      PracticeV3ErrorCode.INVALID_INPUT
    );
    expect(() =>
      fixture.raw
        .prepare('UPDATE practice_v3_issue_replies SET body = ? WHERE issue_id = ?')
        .run('tamper', manual.id)
    ).toThrow(/append-only/);

    const all = fixture.service.listIssues({ status: 'all', page: 1, pageSize: 1 });
    expect(all.total).toBe(2);
    expect(all.items).toHaveLength(1);
    expect(all.pageSize).toBe(1);
    expect(fixture.service.listIssues({ questionId: question.id }).total).toBe(2);
    expect(fixture.service.listIssues({ status: 'resolved' }).total).toBe(0);
    expect(fixture.service.listIssues({ status: 'answered' }).total).toBe(1);

    const context = fixture.service.getQuestionContext({
      questionIds: [question.id],
      attemptLimit: 10
    });
    expect(context.items).toHaveLength(1);
    expect(context.items[0]?.attempts).toHaveLength(1);
    expect(context.items[0]?.attempts[0]?.userAnswer).toBe('A');
    expect(context.items[0]?.attempts[0]?.notes[0]?.body).toBe('为什么分母不同？');
    expect(context.items[0]?.issues).toHaveLength(2);
    expectDomainError(
      () => fixture.service.getQuestionContext({ questionIds: ['missing-question'] }),
      PracticeV3ErrorCode.NOT_FOUND
    );
    expectDomainError(
      () =>
        fixture.service.getQuestionContext({
          questionIds: Array.from({ length: 21 }, (_, index) => `q-${index}`)
        }),
      PracticeV3ErrorCode.LIMIT_EXCEEDED
    );
    expectDomainError(
      () =>
        fixture.service.createIssue({
          questionId: question.id,
          paperId: paperId,
          noteId: 'missing-note'
        }),
      PracticeV3ErrorCode.NOT_FOUND
    );
  });
});

describe('Blackboard batches, pinning, reordering, resolution and one-click papers', () => {
  function setupBlackboardFixture(): {
    fixture: Fixture;
    q1: PracticeV3Question;
    q2: PracticeV3Question;
    q3: PracticeV3Question;
    issue1: string;
    issue2: string;
  } {
    const fixture = makeFixture();
    const q1 = createQuestion(fixture, { stem: '黑板书一', options: ['甲', '乙'], answer: 'A' });
    const q2 = createQuestion(fixture, { stem: '黑板书二', options: ['甲', '乙'], answer: 'B' });
    const q3 = createQuestion(fixture, { stem: '黑板书三', options: ['甲', '乙'], answer: 'A' });
    const paper = createPaperFromIds(fixture, [q1.id, q2.id], '黑板来源卷');
    fixture.service.saveDraft(paper.paper.id, {
      expectedDraftVersion: 0,
      items: [
        { questionId: q1.id, userAnswer: 'B' },
        { questionId: q2.id, userAnswer: 'A' }
      ]
    });
    fixture.service.submitPaper(paper.paper.id, { expectedDraftVersion: 1 });
    const issues = fixture.service.listIssues({ paperId: paper.paper.id, status: 'all' });
    const issue1 = issues.items.find((issue) => issue.questionId === q1.id)?.id ?? '';
    const issue2 = issues.items.find((issue) => issue.questionId === q2.id)?.id ?? '';
    return { fixture, q1, q2, q3, issue1, issue2 };
  }

  it('creates batches, pins by issue or question, reorders, resolves, clears and archives', () => {
    const { fixture, q1, q2, q3, issue1, issue2 } = setupBlackboardFixture();
    const emptyWrites = fixture.service.getWriteCount();
    const empty = fixture.service.getBlackboard();
    expect(empty).toEqual({ batches: [], currentBatchId: null, cards: [] });
    expect(fixture.service.getWriteCount()).toBe(emptyWrites);

    const first = fixture.service.manageBlackboard({
      action: 'create_batch',
      title: '易混概念对照',
      summary: '条件概率 vs 联合概率',
      category: '概率',
      sortOrder: 2,
      createdBy: 'agent'
    });
    expect(first.batch).toMatchObject({
      title: '易混概念对照',
      summary: '条件概率 vs 联合概率',
      category: '概率',
      sortOrder: 2,
      status: 'active',
      createdBy: 'agent',
      version: 1
    });
    expect(first.affected).toBe(1);
    const second = fixture.service.manageBlackboard({
      action: 'create_batch',
      title: '第二组',
      sortOrder: 3
    });
    const board = fixture.service.getBlackboard();
    expect(board.batches.map((batch) => batch.id)).toEqual([first.batch.id, second.batch.id]);
    expect(board.currentBatchId).toBe(first.batch.id);
    expect(board.cards).toEqual([]);

    const pinned = fixture.service.manageBlackboard({
      action: 'pin',
      batchId: first.batch.id,
      expectedVersion: 1,
      summary: '本批对比要点',
      items: [
        { issueId: issue1, compareNote: '条件概率分母是 P(B)' },
        { questionId: q3.id, summary: '直接绑题对照' },
        { issueId: issue2, compareNote: '联合概率同时发生' }
      ]
    });
    expect(pinned.affected).toBe(3);
    expect(pinned.batch).toMatchObject({ summary: '本批对比要点', version: 2 });
    expect(pinned.view.cards).toHaveLength(3);
    expect(pinned.view.cards[0]).toMatchObject({
      issueId: issue1,
      questionId: q1.id,
      compareNote: '条件概率分母是 P(B)',
      resolvedAt: null
    });
    expect(pinned.view.cards[1]).toMatchObject({
      questionId: q3.id,
      issueId: null,
      compareNote: '直接绑题对照'
    });
    expect(pinned.view.cards[0]?.question?.answer).toBe('A');
    expect(pinned.view.cards[0]?.question?.analysis).toBe('直接代入计算。');
    expect(pinned.view.cards[0]?.attempt?.userAnswer).toBe('B');
    expect(pinned.view.cards[0]?.attempt?.effectiveVerdict).toBe('incorrect');

    const writesBeforeRead = fixture.service.getWriteCount();
    const readBoard = fixture.service.getBlackboard({ batchId: first.batch.id });
    expect(readBoard.cards).toHaveLength(3);
    expect(fixture.service.getWriteCount()).toBe(writesBeforeRead);

    fixture.service.updateIssue(issue1, {
      expectedVersion: 1,
      reply: { body: '因为样本空间被条件事件缩小了。', actor: 'agent' }
    });
    const afterReply = fixture.service.getBlackboard({ batchId: first.batch.id });
    const firstCard = afterReply.cards.find((card) => card.questionId === q1.id);
    expect(firstCard?.latestReply?.body).toBe('因为样本空间被条件事件缩小了。');
    expect(firstCard?.replyCount).toBe(1);

    const beforeDedupe = fixture.service.getBlackboard({ batchId: first.batch.id }).cards.length;
    const deduped = fixture.service.manageBlackboard({
      action: 'pin',
      batchId: first.batch.id,
      items: [{ issueId: issue1, compareNote: '更新后的对比' }]
    });
    expect(deduped.view.cards).toHaveLength(beforeDedupe);
    expect(deduped.view.cards.find((card) => card.questionId === q1.id)?.compareNote).toBe(
      '更新后的对比'
    );

    const cards = deduped.view.cards;
    const cardQ1 = cards.find((card) => card.questionId === q1.id);
    const cardQ2 = cards.find((card) => card.questionId === q2.id);
    const cardQ3 = cards.find((card) => card.questionId === q3.id);
    const reordered = fixture.service.manageBlackboard({
      action: 'reorder',
      batchId: first.batch.id,
      orders: [
        { cardId: cardQ3?.id ?? '', position: 0 },
        { cardId: cardQ1?.id ?? '', position: 1 },
        { cardId: cardQ2?.id ?? '', position: 2 }
      ]
    });
    expect(reordered.view.cards.map((card) => card.questionId)).toEqual([q3.id, q1.id, q2.id]);

    const resolved = fixture.service.manageBlackboard({
      action: 'resolve_cards',
      batchId: first.batch.id,
      questionIds: [q1.id, q3.id]
    });
    expect(resolved.affected).toBe(2);
    expect(
      resolved.view.cards.find((card) => card.questionId === q1.id)?.resolvedAt
    ).not.toBeNull();
    expect(fixture.service.listIssues({ questionId: q1.id }).items[0]?.status).toBe('resolved');

    const cleared = fixture.service.manageBlackboard({
      action: 'clear_resolved',
      batchId: first.batch.id
    });
    expect(cleared.affected).toBe(2);
    expect(cleared.view.cards.map((card) => card.questionId)).toEqual([q2.id]);

    const repinned = fixture.service.manageBlackboard({
      action: 'pin',
      batchId: first.batch.id,
      items: [{ issueId: issue1, compareNote: '重新打开' }]
    });
    expect(repinned.view.cards.find((card) => card.questionId === q1.id)?.resolvedAt).toBeNull();
    const unpinned = fixture.service.manageBlackboard({
      action: 'unpin',
      batchId: first.batch.id,
      questionIds: [q2.id]
    });
    expect(unpinned.affected).toBe(1);
    expect(unpinned.view.cards.every((card) => card.questionId !== q2.id)).toBe(true);

    const batchPaper = fixture.service.createPaper({
      source: 'blackboard_batch',
      blackboardBatchId: first.batch.id,
      title: '心流黑板共刷'
    });
    expect(batchPaper.paper).toMatchObject({
      mode: 'blackboard_batch',
      blackboardBatchId: first.batch.id,
      judged: false
    });
    expect(batchPaper.items.map((item) => item.questionId)).toEqual([q1.id]);
    expect(JSON.stringify(batchPaper)).not.toContain('"answer"');
    expect(JSON.stringify(batchPaper)).not.toContain('"analysis"');

    expectDomainError(
      () =>
        fixture.service.manageBlackboard({
          action: 'update_batch',
          batchId: first.batch.id,
          expectedVersion: 1,
          title: 'stale'
        }),
      PracticeV3ErrorCode.VERSION_CONFLICT
    );
    const updated = fixture.service.manageBlackboard({
      action: 'update_batch',
      batchId: first.batch.id,
      expectedVersion: unpinned.batch.version,
      title: '更新后的批次',
      category: '概率论'
    });
    expect(updated.batch).toMatchObject({ title: '更新后的批次', category: '概率论' });
    const archived = fixture.service.manageBlackboard({
      action: 'archive_batch',
      batchId: first.batch.id
    });
    expect(archived.batch.status).toBe('archived');
    expect(
      fixture.service.getBlackboard().batches.some((batch) => batch.id === first.batch.id)
    ).toBe(false);
    expect(
      fixture.service
        .getBlackboard({ includeArchived: true })
        .batches.some((batch) => batch.id === first.batch.id)
    ).toBe(true);
    expectDomainError(
      () =>
        fixture.service.manageBlackboard({
          action: 'pin',
          batchId: first.batch.id,
          items: [{ questionId: q3.id }]
        }),
      PracticeV3ErrorCode.CONFLICT
    );
    expectDomainError(
      () =>
        fixture.service.manageBlackboard({
          action: 'unpin',
          batchId: second.batch.id
        }),
      PracticeV3ErrorCode.INVALID_INPUT
    );
    expectDomainError(
      () =>
        fixture.service.manageBlackboard({
          action: 'reorder',
          batchId: second.batch.id
        }),
      PracticeV3ErrorCode.INVALID_INPUT
    );
    expectDomainError(
      () =>
        fixture.service.manageBlackboard({
          action: 'pin',
          batchId: second.batch.id,
          items: [{ compareNote: 'no target' }]
        }),
      PracticeV3ErrorCode.INVALID_INPUT
    );
  });

  it('stores lightweight receipts for blackboard manage actions', () => {
    const { fixture, q3 } = setupBlackboardFixture();
    const batch = fixture.service.manageBlackboard({
      action: 'create_batch',
      title: '回执批次'
    });
    const input = {
      action: 'pin' as const,
      operationId: 'bb-op-1',
      batchId: batch.batch.id,
      items: [{ questionId: q3.id, compareNote: '回执对照' }]
    };
    const first = fixture.service.manageBlackboard(input);
    expect(first.replayed).toBe(false);
    expect(first.affected).toBe(1);
    const replay = fixture.service.manageBlackboard(input);
    expect(replay.replayed).toBe(true);
    expect(replay.affected).toBe(1);
    expect(replay.view.cards).toHaveLength(1);
    expectDomainError(
      () =>
        fixture.service.manageBlackboard({
          ...input,
          items: [{ questionId: q3.id, compareNote: '不同 payload' }]
        }),
      PracticeV3ErrorCode.OPERATION_REUSED
    );
  });
});

describe('Study sets', () => {
  it('creates, updates with CAS, lists and composes study_set papers in member order', () => {
    const fixture = makeFixture();
    const q1 = createQuestion(fixture, { stem: '专题题一' });
    const q2 = createQuestion(fixture, { stem: '专题题二' });
    const q3 = createQuestion(fixture, { stem: '专题题三' });
    const created = fixture.service.saveStudySet({
      operationId: 'set-op-1',
      title: '概率专题',
      description: '期末必刷',
      members: [
        { questionId: q1.id, reason: '基础' },
        { questionId: q2.id, reason: '进阶' }
      ]
    });
    expect(created).toMatchObject({
      title: '概率专题',
      description: '期末必刷',
      archived: false,
      version: 1,
      memberCount: 2
    });
    expect(created.members.map((member) => member.questionId)).toEqual([q1.id, q2.id]);
    expect(created.members.map((member) => member.position)).toEqual([0, 1]);
    const replay = fixture.service.saveStudySet({
      operationId: 'set-op-1',
      title: '概率专题',
      description: '期末必刷',
      members: [
        { questionId: q1.id, reason: '基础' },
        { questionId: q2.id, reason: '进阶' }
      ]
    });
    expect(replay.id).toBe(created.id);
    expect(fixture.scalar('SELECT COUNT(*) FROM practice_v3_study_sets')).toBe(1);
    expectDomainError(
      () =>
        fixture.service.saveStudySet({
          operationId: 'set-op-1',
          title: '不同标题'
        }),
      PracticeV3ErrorCode.OPERATION_REUSED
    );

    const list = fixture.service.listStudySets();
    expect(list.total).toBe(1);
    expect(list.items[0]?.memberCount).toBe(2);
    expect(fixture.service.listQuestions({ studySetId: created.id }).total).toBe(2);

    const paper = fixture.service.createPaper({
      source: 'study_set',
      studySetId: created.id,
      title: '专题卷'
    });
    expect(paper.paper.mode).toBe('study_set');
    expect(paper.items.map((item) => item.questionId)).toEqual([q1.id, q2.id]);
    expect(JSON.stringify(paper)).not.toContain('"answer"');
    expect(JSON.stringify(paper)).not.toContain('"analysis"');

    const updatedSet = fixture.service.saveStudySet({
      id: created.id,
      expectedVersion: 1,
      title: '概率专题 v2',
      members: [
        { questionId: q1.id, reason: '基础+' },
        { questionId: q2.id, reason: '进阶' },
        { questionId: q3.id, reason: '拔高' }
      ]
    });
    expect(updatedSet).toMatchObject({
      title: '概率专题 v2',
      version: 2,
      memberCount: 3
    });
    expect(updatedSet.members.map((member) => member.questionId)).toEqual([q1.id, q2.id, q3.id]);
    expect(fixture.service.listQuestions({ studySetId: created.id }).total).toBe(3);
    const updatedPaper = fixture.service.createPaper({
      source: 'study_set',
      studySetId: created.id
    });
    expect(updatedPaper.items.map((item) => item.questionId)).toEqual([q1.id, q2.id, q3.id]);
    expectDomainError(
      () =>
        fixture.service.saveStudySet({
          id: created.id,
          expectedVersion: 1,
          title: 'stale'
        }),
      PracticeV3ErrorCode.VERSION_CONFLICT
    );
  });

  it('validates version conflicts, slugs and missing member questions', () => {
    const fixture = makeFixture();
    const q1 = createQuestion(fixture);
    const created = fixture.service.saveStudySet({
      slug: 'final-review',
      title: '期末冲刺',
      questionIds: [q1.id]
    });
    expect(created.slug).toBe('final-review');
    expectDomainError(
      () => fixture.service.saveStudySet({ slug: 'final-review', title: '撞 slug' }),
      PracticeV3ErrorCode.CONFLICT
    );
    expectDomainError(
      () =>
        fixture.service.saveStudySet({
          id: created.id,
          expectedVersion: 99,
          title: '更新'
        }),
      PracticeV3ErrorCode.VERSION_CONFLICT
    );
    expectDomainError(
      () =>
        fixture.service.saveStudySet({
          title: '缺题',
          questionIds: ['missing-question']
        }),
      PracticeV3ErrorCode.NOT_FOUND
    );
    const archived = fixture.service.saveStudySet({
      id: created.id,
      expectedVersion: 1,
      archived: true
    });
    expect(archived.archived).toBe(true);
    expect(fixture.service.listStudySets().total).toBe(0);
    expect(fixture.service.listStudySets({ includeArchived: true }).total).toBe(1);
  });
});

describe('Manual review management', () => {
  it('reschedules, resets and removes review rows with audit events and receipts', () => {
    const fixture = makeFixture();
    const q1 = createQuestion(fixture, { stem: '手排题一' });
    const q2 = createQuestion(fixture, { stem: '手排题二' });
    const rescheduled = fixture.service.manageReview({
      action: 'reschedule',
      questionId: q1.id,
      dueAt: '2027-01-15',
      reason: '晚点复习'
    });
    expect(rescheduled.affected).toBe(1);
    expect(rescheduled.items[0]).toMatchObject({
      questionId: q1.id,
      dueAt: studyDayStartIso('2027-01-15'),
      event: 'created'
    });
    expect(rescheduled.items[0]?.review).toMatchObject({
      dueAt: studyDayStartIso('2027-01-15'),
      wrongCount: 0
    });
    const isoDue = new Date(2027, 0, 20, 9, 30, 0).toISOString();
    const second = fixture.service.manageReview({
      action: 'reschedule',
      questionIds: [q1.id, q2.id],
      dueAt: isoDue,
      reason: '再次改期'
    });
    expect(second.affected).toBe(2);
    expect(second.items[0]?.event).toBe('rescheduled');
    expect(second.items[1]?.event).toBe('created');
    expect(second.items[0]?.dueAt).toBe(isoDue);

    const day0 = studyDayKey(fixture.clock.value);
    const reset = fixture.service.manageReview({
      action: 'reset',
      questionId: q1.id,
      sprintMode: true,
      examDate: addStudyDays(day0, 20),
      reason: '重置'
    });
    expect(reset.items[0]).toMatchObject({
      dueAt: computeReviewDueAt(fixture.clock.value, 2),
      event: 'reset'
    });
    expect(reset.items[0]?.review?.wrongCount).toBe(0);
    expect(reset.items[0]?.review?.lastResult).toBeNull();

    const receiptOp = {
      action: 'remove' as const,
      operationId: 'review-op-1',
      questionId: q1.id
    };
    const removed = fixture.service.manageReview(receiptOp);
    expect(removed.affected).toBe(1);
    expect(removed.items[0]).toMatchObject({ dueAt: null, event: 'removed', review: null });
    expect(
      fixture.scalar(
        'SELECT COUNT(*) FROM practice_v3_review_schedule WHERE question_id = ?',
        q1.id
      )
    ).toBe(0);
    const replay = fixture.service.manageReview(receiptOp);
    expect(replay.replayed).toBe(true);
    expect(replay.affected).toBe(1);
    const again = fixture.service.manageReview({ action: 'remove', questionId: q1.id });
    expect(again.affected).toBe(0);
    expect(again.items[0]?.event).toBeNull();
    expectDomainError(
      () =>
        fixture.service.manageReview({
          action: 'reschedule',
          questionId: q1.id
        }),
      PracticeV3ErrorCode.INVALID_INPUT
    );
    expectDomainError(
      () => fixture.service.manageReview({ action: 'remove', questionId: 'missing' }),
      PracticeV3ErrorCode.NOT_FOUND
    );
    expectDomainError(
      () =>
        fixture.service.manageReview({
          action: 'bogus' as never,
          questionId: q1.id
        }),
      PracticeV3ErrorCode.INVALID_INPUT
    );
  });
});

describe('Analytics with sample-size protection', () => {
  it('marks weak groups only with >=5 judged attempts and >=3 distinct questions and aggregates by tag/subject/topic', () => {
    const fixture = makeFixture();
    const weakTag = fixture.service.saveTag({ key: 'weak_spot', label: '重点薄弱' });
    const make = (stem: string, subject: string, topic: string) =>
      createQuestion(fixture, {
        stem,
        subject,
        module: '模块',
        chapter: '章节',
        topic,
        options: ['甲', '乙'],
        answer: 'A'
      });
    const q1 = make('贝叶斯一', '概率论', '贝叶斯');
    const q2 = make('贝叶斯二', '概率论', '贝叶斯');
    const q3 = make('贝叶斯三', '概率论', '贝叶斯');
    const q4 = make('极限一', '数学分析', '极限');
    const q5 = make('极限二', '数学分析', '极限');
    const q6 = make('矩阵一', '数学', '矩阵');
    const q7 = make('矩阵二', '数学', '矩阵');
    const q8 = make('矩阵三', '数学', '矩阵');

    const runPaper = (ids: string[], answers: Record<string, string>, tagIds?: string[]) => {
      const paper = createPaperFromIds(fixture, ids);
      fixture.service.saveDraft(paper.paper.id, {
        expectedDraftVersion: 0,
        items: ids.map((questionId) => ({
          questionId,
          userAnswer: answers[questionId] ?? 'B',
          ...(tagIds ? { tagIds } : {})
        }))
      });
      fixture.service.submitPaper(paper.paper.id, { expectedDraftVersion: 1 });
    };

    runPaper([q1.id, q2.id, q3.id], { [q1.id]: 'B', [q2.id]: 'B', [q3.id]: 'B' }, [weakTag.id]);
    runPaper([q1.id, q2.id, q3.id], { [q1.id]: 'A', [q2.id]: 'B', [q3.id]: 'B' }, [weakTag.id]);
    runPaper([q4.id, q5.id], { [q4.id]: 'B', [q5.id]: 'B' });
    runPaper([q4.id, q5.id], { [q4.id]: 'B', [q5.id]: 'B' });
    runPaper([q6.id, q7.id, q8.id], { [q6.id]: 'A', [q7.id]: 'A', [q8.id]: 'A' });
    runPaper([q6.id, q7.id, q8.id], { [q6.id]: 'A', [q7.id]: 'A', [q8.id]: 'A' });

    const writesBefore = fixture.service.getWriteCount();
    const analytics = fixture.service.getAnalytics();
    expect(fixture.service.getWriteCount()).toBe(writesBefore);
    expect(analytics.overall).toMatchObject({
      totalQuestions: 8,
      activeQuestions: 8,
      archivedQuestions: 0,
      judgedAttempts: 16,
      correct: 7,
      incorrect: 9,
      partial: 0,
      failed: 9,
      failureRate: 0.5625,
      pending: 0,
      skipped: 0
    });
    expect(analytics.sampleThresholds).toEqual({
      minJudgedAttempts: 5,
      minDistinctQuestions: 3,
      weakFailureRate: 0.6
    });
    const subjectProb = analytics.bySubject.find((group) => group.key === '概率论');
    expect(subjectProb).toMatchObject({
      dimension: 'subject',
      judgedAttempts: 6,
      distinctQuestions: 3,
      failed: 5,
      failureRate: 0.8333,
      sampleSufficient: true,
      weakness: 'weak'
    });
    const subjectInsufficient = analytics.bySubject.find((group) => group.key === '数学分析');
    expect(subjectInsufficient).toMatchObject({
      judgedAttempts: 4,
      distinctQuestions: 2,
      failureRate: 1,
      sampleSufficient: false,
      weakness: 'insufficient_sample'
    });
    const subjectStable = analytics.bySubject.find((group) => group.key === '数学');
    expect(subjectStable).toMatchObject({
      judgedAttempts: 6,
      distinctQuestions: 3,
      failureRate: 0,
      sampleSufficient: true,
      weakness: 'stable'
    });
    expect(analytics.byTopic.find((group) => group.key === '贝叶斯')?.weakness).toBe('weak');
    expect(analytics.byTopic.find((group) => group.key === '极限')?.weakness).toBe(
      'insufficient_sample'
    );
    expect(analytics.byTopic.find((group) => group.key === '矩阵')?.weakness).toBe('stable');
    const tagGroup = analytics.byTag.find((group) => group.key === 'weak_spot');
    expect(tagGroup).toMatchObject({
      dimension: 'tag',
      id: weakTag.id,
      label: '重点薄弱',
      judgedAttempts: 6,
      distinctQuestions: 3,
      failed: 5,
      weakness: 'weak'
    });
    expect(
      analytics.weakDiagnostics.map((group) => `${group.dimension}:${group.key}`).sort()
    ).toEqual(['subject:概率论', 'tag:weak_spot', 'topic:贝叶斯']);

    const filtered = fixture.service.getAnalytics({ subject: '概率论' });
    expect(filtered.overall.judgedAttempts).toBe(6);
    expect(filtered.bySubject.map((group) => group.key)).toEqual(['概率论']);
    expect(filtered.byTopic.map((group) => group.key)).toEqual(['贝叶斯']);
    expect(filtered.byTag.find((group) => group.key === 'weak_spot')?.weakness).toBe('weak');
    const future = fixture.service.getAnalytics({ since: '2030-01-01' });
    expect(future.overall.judgedAttempts).toBe(0);
    expect(future.weakDiagnostics).toEqual([]);
  });
});

describe('Preferences and read-only guarantees', () => {
  it('reads defaults without writing and validates/saves partial preference updates', () => {
    const fixture = makeFixture();
    const writesBefore = fixture.service.getWriteCount();
    const defaults = fixture.service.getPreferences();
    expect(defaults).toEqual({
      sprintMode: false,
      examDate: null,
      autoAdvance: true,
      autoAdvanceDelayMs: 350,
      defaultPaperCount: 20,
      defaultBudgetSeconds: null,
      defaultSource: 'due',
      updatedAt: null
    });
    expect(fixture.service.getWriteCount()).toBe(writesBefore);
    expect(fixture.scalar('SELECT COUNT(*) FROM practice_v3_preferences')).toBe(0);

    const saved = fixture.service.savePreferences({
      sprintMode: true,
      examDate: '2027-06-01',
      autoAdvance: false,
      autoAdvanceDelayMs: 900,
      defaultPaperCount: 15,
      defaultBudgetSeconds: 600,
      defaultSource: 'fresh'
    });
    expect(saved).toMatchObject({
      sprintMode: true,
      examDate: '2027-06-01',
      autoAdvance: false,
      autoAdvanceDelayMs: 900,
      defaultPaperCount: 15,
      defaultBudgetSeconds: 600,
      defaultSource: 'fresh'
    });
    expect(saved.updatedAt).not.toBeNull();
    expect(fixture.service.getPreferences()).toEqual(saved);

    const cleared = fixture.service.savePreferences({
      examDate: null,
      defaultPaperCount: null,
      defaultBudgetSeconds: null
    });
    expect(cleared).toMatchObject({
      examDate: null,
      defaultPaperCount: null,
      defaultBudgetSeconds: null,
      sprintMode: true
    });
    expect(fixture.service.getPreferences()).toMatchObject({
      examDate: null,
      defaultPaperCount: null,
      defaultBudgetSeconds: null,
      sprintMode: true
    });
    expectDomainError(
      () => fixture.service.savePreferences({ examDate: '2027-13-40' }),
      PracticeV3ErrorCode.INVALID_INPUT
    );
    expectDomainError(
      () => fixture.service.savePreferences({ autoAdvanceDelayMs: 9000 }),
      PracticeV3ErrorCode.LIMIT_EXCEEDED
    );
    expectDomainError(
      () => fixture.service.savePreferences({ defaultSource: 'bogus' as never }),
      PracticeV3ErrorCode.INVALID_INPUT
    );
    expectDomainError(
      () => fixture.service.savePreferences({ defaultPaperCount: 0 }),
      PracticeV3ErrorCode.INVALID_INPUT
    );
  });

  it('never writes to SQLite from any public read method', () => {
    const fixture = makeFixture();
    const q1 = createQuestion(fixture, { stem: '只读检查一' });
    const q2 = createQuestion(fixture, { stem: '只读检查二' });
    const paper = createPaperFromIds(fixture, [q1.id, q2.id]);
    fixture.service.saveDraft(paper.paper.id, {
      expectedDraftVersion: 0,
      items: [
        { questionId: q1.id, userAnswer: 'A' },
        { questionId: q2.id, userAnswer: 'B' }
      ]
    });
    fixture.service.submitPaper(paper.paper.id, { expectedDraftVersion: 1 });
    fixture.service.createIssue({ questionId: q1.id, paperId: paper.paper.id });
    const batch = fixture.service.manageBlackboard({
      action: 'create_batch',
      title: '只读批次'
    });
    fixture.service.manageBlackboard({
      action: 'pin',
      batchId: batch.batch.id,
      items: [{ questionId: q1.id }]
    });
    fixture.service.saveStudySet({ title: '只读专题', questionIds: [q1.id] });
    const unjudged = createPaperFromIds(fixture, [q1.id]);

    const before = fixture.service.getWriteCount();
    fixture.service.getOverview();
    fixture.service.listQuestions();
    fixture.service.getQuestion(q1.id);
    fixture.service.listQuestionRevisions(q1.id);
    fixture.service.getQuestionContext({ questionIds: [q1.id] });
    fixture.service.getPaper(paper.paper.id);
    fixture.service.getPaper(unjudged.paper.id);
    fixture.service.getGradingQueue();
    fixture.service.listIssues();
    fixture.service.getBlackboard();
    fixture.service.getBlackboard({ batchId: batch.batch.id });
    fixture.service.listTags();
    fixture.service.listStudySets();
    fixture.service.getAnalytics();
    fixture.service.getPreferences();
    expect(fixture.service.getWriteCount()).toBe(before);
  });
});

interface HttpTestServer {
  baseUrl: string;
  close: () => Promise<void>;
}

async function startV3HttpServer(
  service: PracticeV3Service,
  log?: (type: string, data?: object) => void,
  onChanged?: (path: string) => void
): Promise<HttpTestServer> {
  const route = createPracticeV3Routes(service, log, onChanged);
  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const handled = await route(req, res, url);
        if (!handled && !res.headersSent) {
          res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'fallback not found' }));
        }
      } catch {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'server failure' }));
        } else if (!res.writableEnded) {
          res.end();
        }
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  const close = (): Promise<void> =>
    new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  openServers.push(close);
  return { baseUrl: `http://127.0.0.1:${address.port}`, close };
}

interface ApiResponse {
  status: number;
  json: {
    ok?: boolean;
    data?: Record<string, unknown>;
    error?: Record<string, unknown>;
    [key: string]: unknown;
  };
}

async function apiRequest(
  baseUrl: string,
  method: string,
  pathname: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<ApiResponse> {
  const isBinary = body instanceof Uint8Array;
  const finalHeaders: Record<string, string> = {
    ...(body !== undefined && !isBinary ? { 'content-type': 'application/json' } : {}),
    ...headers
  };
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: finalHeaders,
    body:
      body === undefined
        ? undefined
        : isBinary
          ? (body as Uint8Array)
          : typeof body === 'string'
            ? body
            : JSON.stringify(body)
  });
  if (response.status === 204) return { status: 204, json: {} };
  const json = (await response.json()) as ApiResponse['json'];
  return { status: response.status, json };
}

describe('Local HTTP router (/api/practice/v3/*)', () => {
  it('serves the complete V3 endpoint surface with normalized errors and anti-leak behavior', async () => {
    const fixture = makeFixture();
    const changes: string[] = [];
    const server = await startV3HttpServer(fixture.service, undefined, (path) => changes.push(path));
    const base = '/api/practice/v3';

    const overview0 = await apiRequest(server.baseUrl, 'GET', `${base}/overview`);
    expect(overview0.status).toBe(200);
    expect(overview0.json.ok).toBe(true);
    expect((overview0.json.data?.questions as { total: number }).total).toBe(0);

    const tags0 = await apiRequest(server.baseUrl, 'GET', `${base}/tags`);
    expect(tags0.status).toBe(200);
    expect(tags0.json.data?.total).toBe(5);

    const png = makePng(2, 2, 155);
    const imageJson = await apiRequest(server.baseUrl, 'POST', `${base}/images`, {
      imageBase64: png.toString('base64'),
      mimeType: 'image/png'
    });
    expect(imageJson.status).toBe(200);
    const imageAsset = imageJson.json.data as { relPath: string; mimeType: string };
    expect(imageAsset.relPath).toMatch(/^assets\/practice-v3\/img_[0-9a-f]{64}\.png$/);
    expect(imageAsset.mimeType).toBe('image/png');
    const jpegBytes = makeJpeg(3, 3);
    const imageBinary = await apiRequest(
      server.baseUrl,
      'POST',
      `${base}/images`,
      new Uint8Array(jpegBytes),
      { 'content-type': 'image/jpeg' }
    );
    expect(imageBinary.status).toBe(200);
    expect((imageBinary.json.data as { mimeType: string }).mimeType).toBe('image/jpeg');
    const badImage = await apiRequest(server.baseUrl, 'POST', `${base}/images`, 'not-an-image', {
      'content-type': 'text/plain'
    });
    expect(badImage.status).toBe(415);
    expect(badImage.json.error?.code).toBe(PracticeV3ErrorCode.UNSUPPORTED_IMAGE_TYPE);

    const singleInput = {
      subject: '数学',
      type: 'single',
      stem: 'HTTP 单选',
      options: ['甲', '乙'],
      answer: 'A'
    };
    const fillInput = {
      subject: '数学',
      type: 'fill',
      stem: 'HTTP 填空',
      options: [],
      answer: '42'
    };
    const saved = await apiRequest(server.baseUrl, 'POST', `${base}/questions/save`, {
      questions: [singleInput, fillInput]
    });
    expect(saved.status).toBe(200);
    const savedItems = saved.json.data?.items as Array<{ id: string; action: string }>;
    const qSingle = savedItems[0]?.id as string;
    const qFill = savedItems[1]?.id as string;
    expect(savedItems.map((item) => item.action)).toEqual(['create', 'create']);

    const dryRun = await apiRequest(server.baseUrl, 'POST', `${base}/questions/save`, {
      dryRun: true,
      questions: [singleInput]
    });
    expect(dryRun.status).toBe(200);
    expect(dryRun.json.data?.valid).toBe(true);
    expect((dryRun.json.data?.items as Array<{ action: string }>)[0]?.action).toBe('duplicate');

    const questionList = await apiRequest(
      server.baseUrl,
      'GET',
      `${base}/questions?subject=${encodeURIComponent('数学')}&type=single`
    );
    expect(questionList.status).toBe(200);
    expect(questionList.json.data?.total).toBe(1);
    expect((questionList.json.data?.items as Array<{ id: string }>)[0]?.id).toBe(qSingle);

    const context = await apiRequest(server.baseUrl, 'POST', `${base}/questions/context`, {
      questionIds: [qSingle]
    });
    expect(context.status).toBe(200);
    expect((context.json.data?.items as unknown[]).length).toBe(1);

    const createdPaper = await apiRequest(server.baseUrl, 'POST', `${base}/papers`, {
      source: 'custom',
      questionIds: [qSingle, qFill],
      title: 'HTTP 卷'
    });
    expect(createdPaper.status).toBe(200);
    const paperId = (createdPaper.json.data?.paper as { id: string }).id;
    expect(createdPaper.json.data?.answersIncluded).toBe(false);
    expect(JSON.stringify(createdPaper.json)).not.toContain('"answer"');
    expect(JSON.stringify(createdPaper.json)).not.toContain('"analysis"');

    const unjudgedPaper = await apiRequest(
      server.baseUrl,
      'GET',
      `${base}/papers/${encodeURIComponent(paperId)}`
    );
    expect(unjudgedPaper.status).toBe(200);
    expect(JSON.stringify(unjudgedPaper.json)).not.toContain('"answer"');
    const forbiddenAnswers = await apiRequest(
      server.baseUrl,
      'GET',
      `${base}/papers/${encodeURIComponent(paperId)}?includeAnswers=1`
    );
    expect(forbiddenAnswers.status).toBe(403);
    expect(forbiddenAnswers.json.error?.code).toBe(PracticeV3ErrorCode.PAPER_NOT_JUDGED);
    expect(forbiddenAnswers.json.error?.retryable).toBe(false);

    const draft = await apiRequest(
      server.baseUrl,
      'PUT',
      `${base}/papers/${encodeURIComponent(paperId)}/draft`,
      {
        expectedDraftVersion: 0,
        items: [
          { questionId: qSingle, userAnswer: 'A' },
          { questionId: qFill, userAnswer: 'my answer' }
        ]
      }
    );
    expect(draft.status).toBe(200);
    expect(draft.json.data?.draftVersion).toBe(1);
    expect(JSON.stringify(draft.json)).not.toContain('"answer"');
    // Reopening and refreshing the draft must retrieve the saved version and answers.
    const reopened = await apiRequest(server.baseUrl, 'GET', `${base}/papers/${encodeURIComponent(paperId)}`);
    expect(reopened.status).toBe(200);
    expect(reopened.json.data?.paper).toMatchObject({ draftVersion: 1 });
    expect(reopened.json.data?.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ questionId: qSingle, userAnswer: 'A' }),
      expect.objectContaining({ questionId: qFill, userAnswer: 'my answer' })
    ]));
    const refreshed = await apiRequest(server.baseUrl, 'GET', `${base}/papers/${encodeURIComponent(paperId)}`);
    expect(refreshed.json.data).toEqual(reopened.json.data);
    const staleDraft = await apiRequest(
      server.baseUrl,
      'PUT',
      `${base}/papers/${encodeURIComponent(paperId)}/draft`,
      { expectedDraftVersion: 0, items: [] }
    );
    expect(staleDraft.status).toBe(409);
    expect(staleDraft.json.error?.code).toBe(PracticeV3ErrorCode.DRAFT_VERSION_CONFLICT);
    expect(staleDraft.json.error?.retryable).toBe(true);

    const submitted = await apiRequest(
      server.baseUrl,
      'POST',
      `${base}/papers/${encodeURIComponent(paperId)}/submit`,
      { expectedDraftVersion: 1 }
    );
    expect(submitted.status).toBe(200);
    expect((submitted.json.data?.paper as { judged: boolean }).judged).toBe(true);
    expect(submitted.json.data?.answersIncluded).toBe(true);
    expect((submitted.json.data?.summary as { pending: number }).pending).toBe(1);

    const judgedPaper = await apiRequest(
      server.baseUrl,
      'GET',
      `${base}/papers/${encodeURIComponent(paperId)}?includeAnswers=1`
    );
    expect(judgedPaper.status).toBe(200);
    const judgedItems = judgedPaper.json.data?.items as Array<{
      questionId: string;
      snapshot: { answer?: string; analysis?: string };
    }>;
    expect(judgedItems.find((item) => item.questionId === qSingle)?.snapshot.answer).toBe('A');

    const queue = await apiRequest(server.baseUrl, 'GET', `${base}/grading-queue`);
    expect(queue.status).toBe(200);
    expect(queue.json.data?.total).toBe(1);
    expect((queue.json.data?.items as Array<{ questionId: string }>)[0]?.questionId).toBe(qFill);

    const results = await apiRequest(
      server.baseUrl,
      'POST',
      `${base}/papers/${encodeURIComponent(paperId)}/results`,
      {
        results: [{ questionId: qFill, result: 'correct', comment: 'HTTP 批改' }]
      }
    );
    expect(results.status).toBe(200);
    expect((results.json.data?.updated as unknown[]).length).toBe(1);
    const emptyQueue = await apiRequest(server.baseUrl, 'GET', `${base}/grading-queue`);
    expect(emptyQueue.json.data?.total).toBe(0);

    const correction = await apiRequest(
      server.baseUrl,
      'POST',
      `${base}/papers/${encodeURIComponent(paperId)}/corrections`,
      {
        questionId: qSingle,
        expectedResult: 'correct',
        correctedResult: 'incorrect',
        reason: 'HTTP 改判'
      }
    );
    expect(correction.status).toBe(200);
    expect((correction.json.data?.correction as { revision: number }).revision).toBe(1);
    expect(correction.json.data?.scheduleUpdated).toBe(true);

    const createdIssue = await apiRequest(server.baseUrl, 'POST', `${base}/issues`, {
      questionId: qSingle,
      paperId,
      quoteText: 'HTTP 疑问'
    });
    expect(createdIssue.status).toBe(200);
    const issueId = createdIssue.json.data?.id as string;
    const issues = await apiRequest(server.baseUrl, 'GET', `${base}/issues?status=pending`);
    expect(issues.status).toBe(200);
    expect(issues.json.data?.total).toBe(2);
    const updatedIssue = await apiRequest(
      server.baseUrl,
      'POST',
      `${base}/issues/${encodeURIComponent(issueId)}`,
      { expectedVersion: 1, reply: { body: 'HTTP 回复', actor: 'agent' } }
    );
    expect(updatedIssue.status).toBe(200);
    expect(updatedIssue.json.data?.status).toBe('answered');
    expect(changes).toContain(`/issues/${encodeURIComponent(issueId)}`);

    const board0 = await apiRequest(server.baseUrl, 'GET', `${base}/blackboard`);
    expect(board0.status).toBe(200);
    expect(board0.json.data?.currentBatchId).toBeNull();
    const batchCreated = await apiRequest(server.baseUrl, 'POST', `${base}/blackboard/manage`, {
      action: 'create_batch',
      title: 'HTTP 黑板',
      category: '测试'
    });
    const batchId = (batchCreated.json.data?.batch as { id: string }).id;
    const pinned = await apiRequest(server.baseUrl, 'POST', `${base}/blackboard/manage`, {
      action: 'pin',
      batchId,
      items: [{ issueId, compareNote: 'HTTP 对比' }]
    });
    expect(pinned.status).toBe(200);
    expect(pinned.json.data?.affected).toBe(1);
    expect(changes.filter((path) => path === '/blackboard/manage')).toHaveLength(2);
    const board = await apiRequest(
      server.baseUrl,
      'GET',
      `${base}/blackboard?batchId=${encodeURIComponent(batchId)}`
    );
    expect(board.status).toBe(200);
    const boardCards = board.json.data?.cards as Array<{ latestReply: { body: string } | null }>;
    expect(boardCards).toHaveLength(1);
    expect(boardCards[0]?.latestReply?.body).toBe('HTTP 回复');
    const resolvedCards = await apiRequest(server.baseUrl, 'POST', `${base}/blackboard/manage`, {
      action: 'resolve_cards',
      batchId
    });
    expect(resolvedCards.json.data?.affected).toBe(1);

    const tagCreated = await apiRequest(server.baseUrl, 'POST', `${base}/tags`, {
      key: 'http_tag',
      label: 'HTTP 标签',
      color: '#336699'
    });
    expect(tagCreated.status).toBe(200);
    expect(tagCreated.json.data?.key).toBe('http_tag');

    const setCreated = await apiRequest(server.baseUrl, 'POST', `${base}/study-sets`, {
      title: 'HTTP 专题',
      questionIds: [qSingle, qFill]
    });
    expect(setCreated.status).toBe(200);
    const sets = await apiRequest(server.baseUrl, 'GET', `${base}/study-sets`);
    expect(sets.json.data?.total).toBe(1);

    const review = await apiRequest(server.baseUrl, 'POST', `${base}/reviews/manage`, {
      action: 'reschedule',
      questionId: qSingle,
      dueAt: '2027-02-01'
    });
    expect(review.status).toBe(200);
    expect(review.json.data?.affected).toBe(1);

    const analytics = await apiRequest(server.baseUrl, 'GET', `${base}/analytics`);
    expect(analytics.status).toBe(200);
    expect((analytics.json.data?.overall as { judgedAttempts: number }).judgedAttempts).toBe(2);

    const prefs0 = await apiRequest(server.baseUrl, 'GET', `${base}/preferences`);
    expect(prefs0.status).toBe(200);
    expect(prefs0.json.data?.autoAdvance).toBe(true);
    const prefs1 = await apiRequest(server.baseUrl, 'POST', `${base}/preferences`, {
      autoAdvance: false
    });
    expect(prefs1.status).toBe(200);
    expect(prefs1.json.data?.autoAdvance).toBe(false);

    const unknown = await apiRequest(server.baseUrl, 'GET', `${base}/does-not-exist`);
    expect(unknown.status).toBe(404);
    expect(unknown.json.error?.code).toBe(PracticeV3ErrorCode.NOT_FOUND);
    const outsidePrefix = await apiRequest(server.baseUrl, 'GET', '/api/practice/v3evil');
    expect(outsidePrefix.status).toBe(404);
    expect(outsidePrefix.json.error).toBe('fallback not found');

    const malformed = await apiRequest(server.baseUrl, 'POST', `${base}/questions/save`, '{', {
      'content-type': 'application/json'
    });
    expect(malformed.status).toBe(400);
    expect(malformed.json.error?.code).toBe(PracticeV3ErrorCode.INVALID_INPUT);
    const nonObject = await apiRequest(server.baseUrl, 'POST', `${base}/questions/save`, []);
    expect(nonObject.status).toBe(400);
    expect(nonObject.json.error?.code).toBe(PracticeV3ErrorCode.INVALID_INPUT);
    const options = await apiRequest(server.baseUrl, 'OPTIONS', `${base}/overview`);
    expect(options.status).toBe(204);
  });

  it('sanitizes unexpected 5xx errors and redacts sensitive paths from logs', async () => {
    const logs: Array<{ type: string; data?: object }> = [];
    const secretPath = ['', 'Users', 'demo-user', 'private', 'studydesk.db'].join('/');
    const stub = {
      getOverview(): never {
        throw new Error(`boom at ${secretPath} with stack details`);
      }
    } as unknown as PracticeV3Service;
    const server = await startV3HttpServer(stub, (type, data) => logs.push({ type, data }));
    const response = await apiRequest(server.baseUrl, 'GET', '/api/practice/v3/overview');
    expect(response.status).toBe(500);
    expect(response.json).toMatchObject({
      ok: false,
      error: {
        code: PracticeV3ErrorCode.INTERNAL_ERROR,
        message: 'internal server error',
        status: 500,
        retryable: false
      }
    });
    const body = JSON.stringify(response.json);
    expect(body).not.toContain('/Users');
    expect(body).not.toContain('stack details');
    expect(logs).toHaveLength(1);
    expect(logs[0]?.type).toBe('practice-v3-route-error');
    const logged = JSON.stringify(logs[0]);
    expect(logged).not.toContain(['', 'Users', 'demo-user'].join('/'));
    expect(logged).toContain('[redacted-path]');
  });
});

interface FakeIpcRegistrar extends PracticeV3IpcHandle {
  handlers: Map<string, (event: unknown, ...args: unknown[]) => unknown>;
  removed: string[];
}

function makeFakeRegistrar(): FakeIpcRegistrar {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const removed: string[] = [];
  return {
    handlers,
    removed,
    handle(channel, listener) {
      handlers.set(channel, listener);
    },
    removeHandler(channel) {
      removed.push(channel);
      handlers.delete(channel);
    }
  };
}

function invokeIpc(
  registrar: FakeIpcRegistrar,
  channel: string,
  ...args: unknown[]
): { ok: true; data: Record<string, unknown> } | { ok: false; error: Record<string, unknown> } {
  const handler = registrar.handlers.get(channel);
  if (!handler) throw new Error(`IPC handler not registered: ${channel}`);
  return handler({ senderId: 1 }, ...args) as
    { ok: true; data: Record<string, unknown> } | { ok: false; error: Record<string, unknown> };
}

describe('practice-v3:* IPC handler factory', () => {
  it('registers all frozen channels, returns envelopes, enforces domain errors and supports disposal', () => {
    const fixture = makeFixture();
    const registrar = makeFakeRegistrar();
    const logs: Array<{ type: string; data?: object }> = [];
    const dispose = registerPracticeV3Ipc(registrar, fixture.service, {
      log: (type, data) => logs.push({ type, data })
    });
    expect(registrar.handlers.size).toBe(24);
    expect([...registrar.handlers.keys()].sort()).toEqual([...PRACTICE_V3_IPC_CHANNELS].sort());

    const overview = invokeIpc(registrar, PRACTICE_V3_IPC.overview);
    expect(overview.ok).toBe(true);
    if (overview.ok) {
      expect((overview.data.questions as { total: number }).total).toBe(0);
    }

    const saved = invokeIpc(registrar, PRACTICE_V3_IPC.saveQuestions, {
      questions: [
        {
          subject: '数学',
          type: 'single',
          stem: 'IPC 单选',
          options: ['甲', '乙'],
          answer: 'A'
        },
        {
          subject: '数学',
          type: 'fill',
          stem: 'IPC 填空',
          options: [],
          answer: '42'
        }
      ]
    });
    expect(saved.ok).toBe(true);
    const savedItems = (saved.ok ? saved.data.items : []) as Array<{ id: string }>;
    const qSingle = savedItems[0]?.id as string;
    const qFill = savedItems[1]?.id as string;

    const listed = invokeIpc(registrar, PRACTICE_V3_IPC.listQuestions, { subject: '数学' });
    expect(listed.ok).toBe(true);
    if (listed.ok) expect(listed.data.total).toBe(2);
    const context = invokeIpc(registrar, PRACTICE_V3_IPC.getQuestionContext, {
      questionIds: [qSingle]
    });
    expect(context.ok).toBe(true);

    const createdPaper = invokeIpc(registrar, PRACTICE_V3_IPC.createPaper, {
      source: 'custom',
      questionIds: [qSingle, qFill]
    });
    expect(createdPaper.ok).toBe(true);
    const paperId = createdPaper.ok ? (createdPaper.data.paper as { id: string }).id : '';
    const unjudged = invokeIpc(registrar, PRACTICE_V3_IPC.getPaper, paperId);
    expect(unjudged.ok).toBe(true);
    if (unjudged.ok) expect(unjudged.data.answersIncluded).toBe(false);
    const forbidden = invokeIpc(registrar, PRACTICE_V3_IPC.getPaper, {
      paperId,
      includeAnswers: true
    });
    expect(forbidden.ok).toBe(false);
    if (!forbidden.ok) {
      expect(forbidden.error).toMatchObject({
        code: PracticeV3ErrorCode.PAPER_NOT_JUDGED,
        status: 403,
        retryable: false
      });
      expect(JSON.stringify(forbidden.error)).not.toContain('stack');
    }

    const uploaded = invokeIpc(registrar, PRACTICE_V3_IPC.uploadAnswerImage, {
      bytes: new Uint8Array(makePng(2, 2, 88))
    });
    expect(uploaded.ok).toBe(true);
    const imageRel = uploaded.ok ? (uploaded.data.relPath as string) : '';
    const draft = invokeIpc(registrar, PRACTICE_V3_IPC.saveDraft, paperId, {
      expectedDraftVersion: 0,
      items: [
        { questionId: qSingle, userAnswer: 'A' },
        { questionId: qFill, userAnswer: 'my answer' }
      ]
    });
    expect(draft.ok).toBe(true);
    if (draft.ok) {
      expect(draft.data.draftVersion).toBe(1);
      expect(draft.data.answersIncluded).toBe(false);
    }
    const submitted = invokeIpc(registrar, PRACTICE_V3_IPC.submitPaper, paperId, {
      expectedDraftVersion: 1
    });
    expect(submitted.ok).toBe(true);
    if (submitted.ok) {
      expect((submitted.data.paper as { judged: boolean }).judged).toBe(true);
    }
    const judgedPaper = invokeIpc(registrar, PRACTICE_V3_IPC.getPaper, {
      paperId,
      options: { includeAnswers: true }
    });
    expect(judgedPaper.ok).toBe(true);
    if (judgedPaper.ok) expect(judgedPaper.data.answersIncluded).toBe(true);

    const tags = invokeIpc(registrar, PRACTICE_V3_IPC.listTags);
    expect(tags.ok).toBe(true);
    const savedTag = invokeIpc(registrar, PRACTICE_V3_IPC.saveTag, {
      key: 'ipc_tag',
      label: 'IPC 标签',
      color: '#112233'
    });
    expect(savedTag.ok).toBe(true);
    const savedSet = invokeIpc(registrar, PRACTICE_V3_IPC.saveStudySet, {
      title: 'IPC 专题',
      questionIds: [qSingle, qFill]
    });
    expect(savedSet.ok).toBe(true);
    const sets = invokeIpc(registrar, PRACTICE_V3_IPC.listStudySets);
    expect(sets.ok).toBe(true);
    if (sets.ok) expect(sets.data.total).toBe(1);
    const review = invokeIpc(registrar, PRACTICE_V3_IPC.manageReview, {
      action: 'reschedule',
      questionId: qSingle,
      dueAt: '2027-03-01'
    });
    expect(review.ok).toBe(true);
    const results = invokeIpc(registrar, PRACTICE_V3_IPC.recordResults, paperId, {
      results: [{ questionId: qFill, result: 'correct' }]
    });
    expect(results.ok).toBe(true);
    const correction = invokeIpc(registrar, PRACTICE_V3_IPC.correctAttempt, paperId, {
      questionId: qSingle,
      expectedResult: 'correct',
      correctedResult: 'incorrect',
      reason: 'IPC 改判'
    });
    expect(correction.ok).toBe(true);

    const createdIssue = invokeIpc(registrar, PRACTICE_V3_IPC.createIssue, {
      questionId: qSingle,
      paperId,
      quoteText: 'IPC 疑问'
    });
    expect(createdIssue.ok).toBe(true);
    const issueId = createdIssue.ok ? (createdIssue.data.id as string) : '';
    const issues = invokeIpc(registrar, PRACTICE_V3_IPC.listIssues, { status: 'pending' });
    expect(issues.ok).toBe(true);
    const updatedIssue = invokeIpc(registrar, PRACTICE_V3_IPC.updateIssue, issueId, {
      expectedVersion: 1,
      reply: { body: 'IPC 回复', actor: 'agent' }
    });
    expect(updatedIssue.ok).toBe(true);
    if (updatedIssue.ok) {
      expect(updatedIssue.data.status).toBe('answered');
      expect(updatedIssue.data.version).toBe(2);
    }

    const batch = invokeIpc(registrar, PRACTICE_V3_IPC.manageBlackboard, {
      action: 'create_batch',
      title: 'IPC 黑板'
    });
    expect(batch.ok).toBe(true);
    const batchId = batch.ok ? (batch.data.batch as { id: string }).id : '';
    const pinned = invokeIpc(registrar, PRACTICE_V3_IPC.manageBlackboard, {
      action: 'pin',
      batchId,
      items: [{ issueId, compareNote: 'IPC 对比' }]
    });
    expect(pinned.ok).toBe(true);
    const board = invokeIpc(registrar, PRACTICE_V3_IPC.getBlackboard, { batchId });
    expect(board.ok).toBe(true);
    if (board.ok) expect((board.data.cards as unknown[]).length).toBe(1);

    const analytics = invokeIpc(registrar, PRACTICE_V3_IPC.analytics);
    expect(analytics.ok).toBe(true);
    const prefs0 = invokeIpc(registrar, PRACTICE_V3_IPC.getPreferences);
    expect(prefs0.ok).toBe(true);
    const prefs1 = invokeIpc(registrar, PRACTICE_V3_IPC.savePreferences, {
      autoAdvance: false,
      autoAdvanceDelayMs: 600
    });
    expect(prefs1.ok).toBe(true);
    if (prefs1.ok) {
      expect(prefs1.data.autoAdvance).toBe(false);
      expect(prefs1.data.autoAdvanceDelayMs).toBe(600);
    }
    expect(imageRel).toMatch(/^assets\/practice-v3\/img_/);

    dispose();
    expect(registrar.handlers.size).toBe(0);
    expect(new Set(registrar.removed)).toEqual(new Set(PRACTICE_V3_IPC_CHANNELS));
    const secondDispose = registerPracticeV3Ipc(makeFakeRegistrar(), fixture.service);
    secondDispose();
  });

  it('sanitizes unexpected IPC exceptions and redacts log messages', () => {
    const registrar = makeFakeRegistrar();
    const logs: Array<{ type: string; data?: object }> = [];
    const secretPath = ['', 'Users', 'demo-user', 'private', 'ipc.db'].join('/');
    const stub = {
      getOverview(): never {
        throw new Error(`ipc boom at ${secretPath}`);
      }
    } as unknown as PracticeV3Service;
    registerPracticeV3Ipc(registrar, stub, { log: (type, data) => logs.push({ type, data }) });
    const result = invokeIpc(registrar, PRACTICE_V3_IPC.overview);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toEqual({
        code: PracticeV3ErrorCode.INTERNAL_ERROR,
        message: 'internal error',
        retryable: false,
        status: 500
      });
      expect(JSON.stringify(result.error)).not.toContain('/Users');
      expect(JSON.stringify(result.error)).not.toContain('ipc boom');
    }
    expect(logs).toHaveLength(1);
    expect(logs[0]?.type).toBe('practice-v3-ipc-error');
    const logged = JSON.stringify(logs[0]);
    expect(logged).not.toContain(['', 'Users', 'demo-user'].join('/'));
    expect(logged).toContain('[redacted-path]');
  });
});

describe('issue flag persistence', () => {
  it('retains a flag without a note and creates one issue for a correct answer', () => {
    const fixture = makeFixture();
    const question = createQuestion(fixture, { options: ['甲', '乙'], answer: 'A' });
    const paper = createPaperFromIds(fixture, [question.id]);
    fixture.service.saveDraft(paper.paper.id, {
      expectedDraftVersion: 0,
      items: [{ questionId: question.id, userAnswer: 'A', flaggedForIssue: true }]
    });
    expect(fixture.service.getPaper(paper.paper.id).items[0]?.flaggedForIssue).toBe(true);
    fixture.service.submitPaper(paper.paper.id, { expectedDraftVersion: 1 });
    expect(
      fixture.service
        .listIssues({ status: 'all' })
        .items.filter((issue) => issue.questionId === question.id)
    ).toHaveLength(1);
  });
});

describe('atomic blackboard creation', () => {
  it('rolls back a new batch when a supplied card is invalid', () => {
    const fixture = makeFixture();
    expect(() =>
      fixture.service.manageBlackboard({
        action: 'create_batch',
        title: '批次',
        items: [{ issueId: 'missing' }]
      })
    ).toThrow();
    expect(fixture.scalar('SELECT COUNT(*) FROM practice_v3_blackboard_batches')).toBe(0);
    const question = createQuestion(fixture);
    const result = fixture.service.manageBlackboard({
      action: 'create_batch',
      title: '批次',
      items: [{ questionId: question.id }]
    });
    expect(result.view.cards).toHaveLength(1);
  });
});

describe('late grading order', () => {
  it('keeps the newer paper schedule when an older paper is graded later', () => {
    const fixture = makeFixture();
    const question = createQuestion(fixture, { type: 'essay', options: [], answer: '参考答案' });
    const oldPaper = createPaperFromIds(fixture, [question.id]);
    fixture.service.saveDraft(oldPaper.paper.id, {
      expectedDraftVersion: 0,
      items: [{ questionId: question.id, userAnswer: '旧答案' }]
    });
    fixture.service.submitPaper(oldPaper.paper.id, { expectedDraftVersion: 1 });
    fixture.advanceDays(1);
    const newPaper = createPaperFromIds(fixture, [question.id]);
    fixture.service.saveDraft(newPaper.paper.id, {
      expectedDraftVersion: 0,
      items: [{ questionId: question.id, userAnswer: '新答案' }]
    });
    fixture.service.submitPaper(newPaper.paper.id, { expectedDraftVersion: 1 });
    fixture.service.recordResults(newPaper.paper.id, {
      results: [{ questionId: question.id, result: 'correct' }]
    });
    fixture.service.recordResults(oldPaper.paper.id, {
      results: [{ questionId: question.id, result: 'incorrect' }]
    });
    expect(
      fixture.scalar(
        'SELECT COUNT(*) FROM practice_v3_review_schedule WHERE question_id = ?',
        question.id
      )
    ).toBe(0);
    expect(fixture.service.listIssues({ paperId: oldPaper.paper.id }).items).toHaveLength(1);
  });
});

describe('practice change notifications and historical images', () => {
  it('notifies only successful writes and never on reads or failed writes', async () => {
    const fixture = makeFixture();
    const changes: string[] = [];
    const server = await startV3HttpServer(fixture.service, undefined, (path) =>
      changes.push(path)
    );
    await apiRequest(server.baseUrl, 'GET', `${PRACTICE_V3_HTTP_PREFIX}/overview`);
    await apiRequest(server.baseUrl, 'POST', `${PRACTICE_V3_HTTP_PREFIX}/tags`, {});
    expect(changes).toEqual([]);
    await apiRequest(server.baseUrl, 'POST', `${PRACTICE_V3_HTTP_PREFIX}/tags`, {
      key: 'custom-test',
      label: '测试'
    });
    expect(changes).toEqual(['/tags']);
  });
  it('retains a missing existing image while saving and submitting, while allowing its removal', () => {
    const fixture = makeFixture();
    const question = createQuestion(fixture, { type: 'essay', options: [], answer: '参考' });
    const asset = fixture.service.uploadImage({ bytes: new Uint8Array(makePng()) });
    const paper = createPaperFromIds(fixture, [question.id]);
    fixture.service.saveDraft(paper.paper.id, {
      expectedDraftVersion: 0,
      items: [{ questionId: question.id, answerImages: [asset.relPath] }]
    });
    fs.rmSync(path.join(fixture.userDataDir, 'store', ...asset.relPath.split('/')));
    fixture.service.saveDraft(paper.paper.id, {
      expectedDraftVersion: 1,
      items: [{ questionId: question.id, answerImages: [asset.relPath], userAnswer: '解答' }]
    });
    expect(
      fixture.service.submitPaper(paper.paper.id, { expectedDraftVersion: 2 }).items[0]
        ?.answerImages
    ).toEqual([asset.relPath]);
  });
  it('uses the issue paper snapshot and answer after a question revision and a later paper', () => {
    const fixture = makeFixture();
    const question = createQuestion(fixture, {
      stem: '旧题面',
      options: ['甲', '乙'],
      answer: 'A'
    });
    const oldPaper = createPaperFromIds(fixture, [question.id]);
    fixture.service.saveDraft(oldPaper.paper.id, {
      expectedDraftVersion: 0,
      items: [{ questionId: question.id, userAnswer: 'B' }]
    });
    fixture.service.submitPaper(oldPaper.paper.id, { expectedDraftVersion: 1 });
    const issue = fixture.service.listIssues({ paperId: oldPaper.paper.id }).items[0]!;
    fixture.service.saveQuestions({
      questions: [
        { id: question.id, contentRevision: 1, stem: '新题面', answer: 'B', reason: '修订' }
      ]
    });
    fixture.advanceDays(1);
    const next = createPaperFromIds(fixture, [question.id]);
    fixture.service.saveDraft(next.paper.id, {
      expectedDraftVersion: 0,
      items: [{ questionId: question.id, userAnswer: 'A' }]
    });
    fixture.service.submitPaper(next.paper.id, { expectedDraftVersion: 1 });
    const board = fixture.service.manageBlackboard({
      action: 'create_batch',
      title: '历史',
      items: [{ issueId: issue.id }]
    });
    expect(board.view.cards[0]).toMatchObject({
      question: { stem: '旧题面' },
      attempt: { paperId: oldPaper.paper.id, userAnswer: 'B', snapshot: { stem: '旧题面' } }
    });
  });
});

describe('archived tag draft and history', () => {
  it('drops archived tags from an open draft while retaining submitted history', () => {
    const fixture = makeFixture();
    const question = createQuestion(fixture);
    const tag = fixture.service.saveTag({ key: 'custom-archive-test', label: '测试标签' });
    const history = createPaperFromIds(fixture, [question.id]);
    fixture.service.saveDraft(history.paper.id, {
      expectedDraftVersion: 0,
      items: [{ questionId: question.id, tagIds: [tag.id] }]
    });
    fixture.service.submitPaper(history.paper.id, { expectedDraftVersion: 1 });
    const draft = createPaperFromIds(fixture, [question.id]);
    fixture.service.saveDraft(draft.paper.id, {
      expectedDraftVersion: 0,
      items: [{ questionId: question.id, tagIds: [tag.id] }]
    });
    fixture.service.saveTag({ id: tag.id, archived: true });
    fixture.service.saveDraft(draft.paper.id, {
      expectedDraftVersion: 1,
      items: [{ questionId: question.id, tagIds: [tag.id] }]
    });
    expect(fixture.service.getPaper(draft.paper.id).items[0]?.tags).toHaveLength(0);
    expect(
      fixture.service.getPaper(history.paper.id).items[0]?.tags.map((entry) => entry.id)
    ).toContain(tag.id);
    expect(() =>
      fixture.service.submitPaper(draft.paper.id, { expectedDraftVersion: 2 })
    ).not.toThrow();
  });
});
