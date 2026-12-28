import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createCardRecord,
  type CardRecord,
  type NewCardInput
} from '../../src/entities/card/model';
import {
  CourseBatchStore,
  aggregateCourseOpenIssues,
  type BatchWriteProof,
  type IssueRow,
  type RegisterCourseBatchInput,
  type RegisterCourseBatchItemInput,
  type VerifyBatchItemWriteInput
} from '../../src/entities/store/courseBatches';
import {
  CONTACT_SHEET_ADVISORY,
  CONTACT_SHEET_INSPECTION_LEVEL,
  MAX_SPEECH_PREVIEW_CHARS,
  buildKeyframeFilmstrip,
  planContactSheet,
  type KeyframeTile
} from '../../src/entities/vpm/contactSheet';
import { VpmStore } from '../../src/entities/vpm/vpmStore';

const BATCH_KEY = 'ds-2026-20';
const MANIFEST_V1 = { version: 1, lectures: 20, course: '数据结构（第 3 版）' };
const NOTE_HASH_1 = 'a'.repeat(64);

let tmpRoot = '';
let dbPath = '';
let nowMs = 0;
let store: CourseBatchStore;
let cardSeq = 0;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-w46-'));
  dbPath = path.join(tmpRoot, 'store', 'studydesk.db');
  nowMs = Date.parse('2026-12-25T09:00:00.000Z');
  store = new CourseBatchStore(dbPath, { now: () => new Date(nowMs) });
  store.init();
  cardSeq = 0;
});

afterEach(() => {
  store.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function advance(ms = 1000): void {
  nowMs += ms;
}

function sha256(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function lectureItem(
  index: number,
  overrides: Partial<RegisterCourseBatchItemInput> = {}
): RegisterCourseBatchItemInput {
  const lecture = index + 1;
  return {
    itemKey: `L${String(lecture).padStart(2, '0')}`,
    title: `第 ${lecture} 讲 · 数据结构`,
    orderIndex: index,
    sourceUrl: `https://example.com/course/lecture-${lecture}`,
    sourceHash: sha256(`lecture-${lecture}-v1`),
    ...overrides
  };
}

function lectureItems(count = 20): RegisterCourseBatchItemInput[] {
  return Array.from({ length: count }, (_, index) => lectureItem(index));
}

function batchInput(overrides: Partial<RegisterCourseBatchInput> = {}): RegisterCourseBatchInput {
  return {
    batchKey: BATCH_KEY,
    subject: '数据结构',
    course: '数据结构（第 3 版）',
    sourceManifest: MANIFEST_V1,
    items: lectureItems(20),
    ...overrides
  };
}

function proofFor(
  index: number,
  overrides: Partial<VerifyBatchItemWriteInput> = {}
): VerifyBatchItemWriteInput {
  const lecture = index + 1;
  const itemKey = `L${String(lecture).padStart(2, '0')}`;
  return {
    batchKey: BATCH_KEY,
    itemKey,
    noteRelPath: `notes/数据结构/第-${lecture}讲-预习.md`,
    noteHash: sha256(`# 第 ${lecture} 讲\n`),
    writeOperationId: `op-write-${lecture}`,
    manifestHash: sha256('manifest-v1'),
    ...overrides
  };
}

function inspectDb<T>(run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbPath);
  try {
    return run(db);
  } finally {
    db.close();
  }
}

function card(overrides: Partial<NewCardInput> = {}): CardRecord {
  cardSeq += 1;
  const id = overrides.id ?? `card-${cardSeq}`;
  const created =
    overrides.created ?? `2026-12-25T09:00:${String(cardSeq % 60).padStart(2, '0')}.000Z`;
  const anchorSeconds = overrides.anchorSeconds ?? 0;
  return createCardRecord({
    id,
    day: '2026-12-25',
    created,
    source: 'webview',
    track: 'manual',
    course: '数据结构',
    courseUrl: 'https://example.com/course',
    anchorSeconds,
    image: `assets/2026-12-25/${id}.png`,
    width: 640,
    height: 360,
    ...overrides
  });
}

function fakeTile(cardId: string, anchorLabel = '0:00'): KeyframeTile {
  return {
    cardId,
    anchorSeconds: 0,
    anchorLabel,
    track: 'manual',
    emphasized: true,
    sourceLabel: '手动截图',
    imageRelPath: `assets/${cardId}.png`,
    nearbySpeechPreview: '',
    citationMarkdown: `![${anchorLabel} 截图](studydesk-card:${cardId})`
  };
}

function overlaps(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number }
): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

describe('courseBatches · schema & registration', () => {
  it('creates both tables with the required columns, WAL journaling, and idempotent re-init', () => {
    store.registerCourseBatch(batchInput());
    store.close();
    const reopened = new CourseBatchStore(dbPath, { now: () => new Date(nowMs) });
    reopened.init();
    reopened.init();
    store = reopened;

    const batchColumns = inspectDb((db) =>
      (db.prepare('PRAGMA table_info(course_batches)').all() as Array<Record<string, unknown>>).map(
        (row) => String(row.name)
      )
    );
    expect(batchColumns).toEqual([
      'batch_key',
      'subject',
      'course',
      'source_manifest_json',
      'created_at',
      'updated_at'
    ]);
    const itemColumns = inspectDb((db) =>
      (
        db.prepare('PRAGMA table_info(course_batch_items)').all() as Array<Record<string, unknown>>
      ).map((row) => String(row.name))
    );
    expect(itemColumns).toEqual([
      'batch_key',
      'item_key',
      'order_index',
      'title',
      'source_url',
      'local_path',
      'source_hash',
      'status',
      'pack_id',
      'note_rel_path',
      'note_hash',
      'write_operation_id',
      'manifest_hash',
      'source_changed',
      'updated_at'
    ]);
    const journal = inspectDb(
      (db) => (db.prepare('PRAGMA journal_mode').get() as Record<string, unknown>).journal_mode
    );
    expect(String(journal).toLowerCase()).toBe('wal');
    expect(reopened.getCourseBatchProgress(BATCH_KEY)?.expected).toBe(20);
  });

  it('registers a 20-lecture batch with ordered items and exact initial counts', () => {
    const progress = store.registerCourseBatch(batchInput());
    expect(progress.batchKey).toBe(BATCH_KEY);
    expect(progress.subject).toBe('数据结构');
    expect(progress.course).toBe('数据结构（第 3 版）');
    expect(progress.sourceManifest).toEqual(MANIFEST_V1);
    expect(JSON.parse(progress.sourceManifestJson)).toEqual(MANIFEST_V1);
    expect(progress.expected).toBe(20);
    expect(progress.captured).toBe(0);
    expect(progress.ready).toBe(0);
    expect(progress.distilled).toBe(0);
    expect(progress.verified).toBe(0);
    expect(progress.changed).toBe(0);
    expect(progress.failed).toBe(0);
    expect(progress.omitted).toBe(0);
    expect(progress.missing).toBe(20);
    expect(progress.verifiedRatio).toBe(0);
    expect(progress.counts.expected).toBe(20);
    expect(progress.items).toHaveLength(20);
    expect(progress.items.map((item) => item.itemKey)).toEqual(
      Array.from({ length: 20 }, (_, index) => `L${String(index + 1).padStart(2, '0')}`)
    );
    expect(progress.items.every((item) => item.status === 'pending')).toBe(true);
    expect(progress.items[0]?.sourceHash).toBe(sha256('lecture-1-v1'));
    const rowCount = inspectDb(
      (db) =>
        (
          db
            .prepare('SELECT COUNT(*) AS n FROM course_batch_items WHERE batch_key = ?')
            .get(BATCH_KEY) as Record<string, unknown>
        ).n
    );
    expect(Number(rowCount)).toBe(20);
  });

  it('is idempotent on re-register: no duplicate rows, verified progress preserved, created_at kept', () => {
    const first = store.registerCourseBatch(batchInput());
    const createdAt = first.createdAt;
    expect(store.verifyBatchItemWrite(proofFor(0)).ok).toBe(true);
    advance(5000);

    const second = store.registerCourseBatch(batchInput());
    expect(second.createdAt).toBe(createdAt);
    expect(second.updatedAt).toBe(new Date(nowMs).toISOString());
    expect(second.expected).toBe(20);
    expect(second.verified).toBe(1);
    expect(second.missing).toBe(19);
    expect(second.verifiedRatio).toBeCloseTo(0.05, 10);
    expect(second.items).toHaveLength(20);
    const lectureOne = second.items.find((item) => item.itemKey === 'L01');
    expect(lectureOne?.status).toBe('verified');
    expect(lectureOne?.noteRelPath).toBe(proofFor(0).noteRelPath);
    expect(lectureOne?.noteHash).toBe(proofFor(0).noteHash);
    expect(lectureOne?.writeOperationId).toBe(proofFor(0).writeOperationId);
    expect(lectureOne?.sourceChanged).toBe(false);
    const rowCount = inspectDb(
      (db) =>
        (
          db
            .prepare('SELECT COUNT(*) AS n FROM course_batch_items WHERE batch_key = ?')
            .get(BATCH_KEY) as Record<string, unknown>
        ).n
    );
    expect(Number(rowCount)).toBe(20);
  });

  it('updates expected titles, order and source URLs on re-register without touching evidence', () => {
    store.registerCourseBatch(batchInput());
    expect(store.verifyBatchItemWrite(proofFor(2)).ok).toBe(true);
    advance();
    const reordered = lectureItems(20)
      .reverse()
      .map((item, index) => ({
        ...item,
        orderIndex: index,
        ...(item.itemKey === 'L03'
          ? { title: '第 3 讲 · 线索二叉树（更新）', sourceUrl: null }
          : {})
      }));
    const progress = store.registerCourseBatch(batchInput({ items: reordered }));
    expect(progress.items[0]?.itemKey).toBe('L20');
    expect(progress.items[19]?.itemKey).toBe('L01');
    const lectureThree = progress.items.find((item) => item.itemKey === 'L03');
    expect(lectureThree?.title).toBe('第 3 讲 · 线索二叉树（更新）');
    expect(lectureThree?.sourceUrl).toBeNull();
    expect(lectureThree?.orderIndex).toBe(17);
    expect(lectureThree?.status).toBe('verified');
    expect(lectureThree?.noteRelPath).toBe(proofFor(2).noteRelPath);
    expect(lectureThree?.noteHash).toBe(proofFor(2).noteHash);
    expect(lectureThree?.writeOperationId).toBe(proofFor(2).writeOperationId);
  });

  it('flags changed sourceHash on a verified item, preserves its receipt, and clears the flag on re-verification', () => {
    store.registerCourseBatch(batchInput());
    expect(store.verifyBatchItemWrite(proofFor(0)).ok).toBe(true);
    const before = store
      .getCourseBatchProgress(BATCH_KEY)
      ?.items.find((item) => item.itemKey === 'L01');
    const nextHash = sha256('lecture-1-v2');
    advance();
    const changedItems = lectureItems(20).map((item) =>
      item.itemKey === 'L01' ? { ...item, sourceHash: nextHash } : item
    );
    const progress = store.registerCourseBatch(batchInput({ items: changedItems }));
    const changed = progress.items.find((item) => item.itemKey === 'L01');
    expect(changed?.status).toBe('verified');
    expect(changed?.sourceChanged).toBe(true);
    expect(changed?.sourceHash).toBe(nextHash);
    expect(changed?.noteRelPath).toBe(before?.noteRelPath);
    expect(changed?.noteHash).toBe(before?.noteHash);
    expect(changed?.writeOperationId).toBe(before?.writeOperationId);
    expect(progress.verified).toBe(1);
    expect(progress.changed).toBe(1);

    advance();
    const stable = store.registerCourseBatch(batchInput({ items: changedItems }));
    expect(stable.items.find((item) => item.itemKey === 'L01')?.sourceChanged).toBe(true);
    expect(stable.changed).toBe(1);

    advance();
    const verified = store.verifyBatchItemWrite(
      proofFor(0, {
        noteRelPath: 'notes/数据结构/第-1讲-预习-v2.md',
        noteHash: sha256('note-v2'),
        writeOperationId: 'op-write-1-v2',
        manifestHash: sha256('manifest-v2')
      })
    );
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.item.status).toBe('verified');
    expect(verified.item.sourceChanged).toBe(false);
    expect(verified.item.manifestHash).toBe(sha256('manifest-v2'));
    const after = store.getCourseBatchProgress(BATCH_KEY);
    expect(after?.changed).toBe(0);
    expect(after?.verified).toBe(1);
  });

  it('marks a previously verified item omitted on re-register and preserves its evidence receipt', () => {
    store.registerCourseBatch(batchInput());
    expect(store.verifyBatchItemWrite(proofFor(1)).ok).toBe(true);
    advance();
    const withoutLectureTwo = lectureItems(20).filter((item) => item.itemKey !== 'L02');
    const omittedProgress = store.registerCourseBatch(batchInput({ items: withoutLectureTwo }));
    const omitted = omittedProgress.items.find((item) => item.itemKey === 'L02');
    expect(omitted?.status).toBe('omitted');
    expect(omitted?.noteRelPath).toBe(proofFor(1).noteRelPath);
    expect(omitted?.noteHash).toBe(proofFor(1).noteHash);
    expect(omitted?.writeOperationId).toBe(proofFor(1).writeOperationId);
    expect(omittedProgress.expected).toBe(20);
    expect(omittedProgress.omitted).toBe(1);
    expect(omittedProgress.verified).toBe(0);
    expect(omittedProgress.missing).toBe(19);

    advance();
    const restoredProgress = store.registerCourseBatch(batchInput());
    const restored = restoredProgress.items.find((item) => item.itemKey === 'L02');
    expect(restored?.status).toBe('verified');
    expect(restored?.noteRelPath).toBe(proofFor(1).noteRelPath);
    expect(restored?.noteHash).toBe(proofFor(1).noteHash);
    expect(restored?.writeOperationId).toBe(proofFor(1).writeOperationId);
    expect(restoredProgress.omitted).toBe(0);
    expect(restoredProgress.verified).toBe(1);
    expect(restoredProgress.missing).toBe(19);
  });

  it('restores an omitted verified item as verified + changed when its sourceHash changed', () => {
    store.registerCourseBatch(batchInput());
    expect(store.verifyBatchItemWrite(proofFor(1)).ok).toBe(true);
    const withoutLectureTwo = lectureItems(20).filter((item) => item.itemKey !== 'L02');
    store.registerCourseBatch(batchInput({ items: withoutLectureTwo }));
    const changedHash = sha256('lecture-2-v2');
    const changedItems = lectureItems(20).map((item) =>
      item.itemKey === 'L02' ? { ...item, sourceHash: changedHash } : item
    );
    const restored = store.registerCourseBatch(batchInput({ items: changedItems }));
    const lectureTwo = restored.items.find((item) => item.itemKey === 'L02');
    expect(lectureTwo?.status).toBe('verified');
    expect(lectureTwo?.sourceChanged).toBe(true);
    expect(lectureTwo?.sourceHash).toBe(changedHash);
    expect(lectureTwo?.noteRelPath).toBe(proofFor(1).noteRelPath);
    expect(lectureTwo?.noteHash).toBe(proofFor(1).noteHash);
    expect(lectureTwo?.writeOperationId).toBe(proofFor(1).writeOperationId);
    expect(restored.verified).toBe(1);
    expect(restored.changed).toBe(1);
    expect(restored.omitted).toBe(0);
  });

  it('keeps omitted unverified entries listed and returns re-added ones to pending', () => {
    store.registerCourseBatch(batchInput());
    expect(
      store.markItemCaptured({
        batchKey: BATCH_KEY,
        itemKey: 'L05',
        packId: 'pack-05',
        localPath: 'assets/2026-12-25/l05.png'
      }).ok
    ).toBe(true);
    const withoutLectureFive = lectureItems(20).filter((item) => item.itemKey !== 'L05');
    const omitted = store.registerCourseBatch(batchInput({ items: withoutLectureFive }));
    const omittedItem = omitted.items.find((item) => item.itemKey === 'L05');
    expect(omittedItem?.status).toBe('omitted');
    expect(omittedItem?.packId).toBe('pack-05');
    expect(omittedItem?.localPath).toBe('assets/2026-12-25/l05.png');
    expect(omitted.omitted).toBe(1);
    expect(omitted.missing).toBe(19);
    const readded = store.registerCourseBatch(batchInput());
    const readdedItem = readded.items.find((item) => item.itemKey === 'L05');
    expect(readdedItem?.status).toBe('pending');
    expect(readdedItem?.packId).toBe('pack-05');
    expect(readded.omitted).toBe(0);
    expect(readded.missing).toBe(20);
  });

  it('deduplicates duplicate itemKeys in one registration and rejects invalid input', () => {
    const withDuplicate = [
      lectureItem(0, { title: 'first definition' }),
      lectureItem(1),
      lectureItem(0, { title: 'second definition', orderIndex: 5 })
    ];
    const progress = store.registerCourseBatch(batchInput({ items: withDuplicate }));
    expect(progress.expected).toBe(2);
    expect(progress.items).toHaveLength(2);
    expect(progress.items[0]?.itemKey).toBe('L02');
    expect(progress.items[1]?.itemKey).toBe('L01');
    expect(progress.items[1]?.title).toBe('second definition');
    expect(progress.items[1]?.orderIndex).toBe(5);

    const invalid: Array<() => unknown> = [
      () => store.registerCourseBatch(batchInput({ batchKey: '   ' })),
      () => store.registerCourseBatch(batchInput({ subject: '' })),
      () => store.registerCourseBatch(batchInput({ course: ' ' })),
      () => store.registerCourseBatch(batchInput({ sourceManifestJson: '{not json' })),
      () => store.registerCourseBatch(batchInput({ items: [lectureItem(0, { itemKey: ' ' })] })),
      () => store.registerCourseBatch(batchInput({ items: [lectureItem(0, { title: '' })] })),
      () =>
        store.registerCourseBatch(
          batchInput({ items: [lectureItem(0, { status: 'unknown' as never })] })
        ),
      () =>
        store.registerCourseBatch(batchInput({ items: [lectureItem(0, { status: 'verified' })] })),
      () => store.registerCourseBatch(batchInput({ items: 'nope' as never }))
    ];
    for (const attempt of invalid) expect(attempt).toThrow();
    expect(store.getCourseBatchProgress(BATCH_KEY)?.expected).toBe(2);
  });

  it('stores explicit sourceManifestJson verbatim and serializes object manifests', () => {
    const raw = '{"version":2,"lectures":[1,2,3]}';
    const explicit = store.registerCourseBatch(batchInput({ sourceManifestJson: raw }));
    expect(explicit.sourceManifestJson).toBe(raw);
    expect(explicit.sourceManifest).toEqual({ version: 2, lectures: [1, 2, 3] });

    const objectProgress = store.registerCourseBatch(
      batchInput({ sourceManifest: { version: 3, nested: { ok: true } } })
    );
    expect(JSON.parse(objectProgress.sourceManifestJson)).toEqual({
      version: 3,
      nested: { ok: true }
    });
  });
});

describe('courseBatches · item state transitions', () => {
  it('transitions captured → ready → failed cleanly with timestamps and count updates', () => {
    store.registerCourseBatch(batchInput());
    advance(2000);
    const captured = store.markItemCaptured({
      batchKey: BATCH_KEY,
      itemKey: 'L01',
      packId: 'pack-01',
      localPath: 'assets/2026-12-25/l01.png'
    });
    expect(captured.ok).toBe(true);
    if (!captured.ok) return;
    expect(captured.item.status).toBe('captured');
    expect(captured.item.packId).toBe('pack-01');
    expect(captured.item.localPath).toBe('assets/2026-12-25/l01.png');
    expect(captured.item.updatedAt).toBe(new Date(nowMs).toISOString());
    let progress = store.getCourseBatchProgress(BATCH_KEY);
    expect(progress?.captured).toBe(1);
    expect(progress?.missing).toBe(19);

    advance(2000);
    const ready = store.markItemReady({
      batchKey: BATCH_KEY,
      itemKey: 'L01',
      manifestHash: 'manifest-ready-hash'
    });
    expect(ready.ok).toBe(true);
    if (!ready.ok) return;
    expect(ready.item.status).toBe('ready');
    expect(ready.item.manifestHash).toBe('manifest-ready-hash');
    progress = store.getCourseBatchProgress(BATCH_KEY);
    expect(progress?.captured).toBe(0);
    expect(progress?.ready).toBe(1);
    expect(progress?.missing).toBe(19);

    advance(2000);
    const failed = store.markItemFailed({ batchKey: BATCH_KEY, itemKey: 'L02' });
    expect(failed.ok).toBe(true);
    if (!failed.ok) return;
    expect(failed.item.status).toBe('failed');
    progress = store.getCourseBatchProgress(BATCH_KEY);
    expect(progress?.failed).toBe(1);
    expect(progress?.ready).toBe(1);
    expect(progress?.missing).toBe(18);

    const missingItem = store.markItemReady({ batchKey: BATCH_KEY, itemKey: 'L99' });
    expect(missingItem).toEqual({
      ok: false,
      error: expect.stringContaining('批次条目不存在')
    });
    expect(store.markItemCaptured({ batchKey: '', itemKey: 'L01' }).ok).toBe(false);
  });

  it('never wipes verified receipt fields during later state transitions', () => {
    store.registerCourseBatch(batchInput());
    expect(store.verifyBatchItemWrite(proofFor(0)).ok).toBe(true);
    advance();
    const recaptured = store.markItemCaptured({
      batchKey: BATCH_KEY,
      itemKey: 'L01',
      localPath: 'assets/2026-12-25/l01-v2.png'
    });
    expect(recaptured.ok).toBe(true);
    if (!recaptured.ok) return;
    expect(recaptured.item.status).toBe('captured');
    expect(recaptured.item.localPath).toBe('assets/2026-12-25/l01-v2.png');
    expect(recaptured.item.noteRelPath).toBe(proofFor(0).noteRelPath);
    expect(recaptured.item.noteHash).toBe(proofFor(0).noteHash);
    expect(recaptured.item.writeOperationId).toBe(proofFor(0).writeOperationId);
    expect(store.getCourseBatchProgress(BATCH_KEY)?.verified).toBe(0);
  });

  it('lists course batches ordered by latest update with exact summary counts', () => {
    expect(store.listCourseBatches()).toEqual([]);
    store.registerCourseBatch(batchInput());
    advance(1000);
    store.registerCourseBatch(
      batchInput({
        batchKey: 'batch-algebra',
        subject: '数学',
        course: '线性代数',
        items: lectureItems(5)
      })
    );
    advance(1000);
    store.markItemCaptured({ batchKey: BATCH_KEY, itemKey: 'L01' });
    const list = store.listCourseBatches();
    expect(list.map((entry) => entry.batchKey)).toEqual([BATCH_KEY, 'batch-algebra']);
    expect('items' in (list[0] as object)).toBe(false);
    expect(list[0]?.expected).toBe(20);
    expect(list[0]?.captured).toBe(1);
    expect(list[0]?.missing).toBe(19);
    expect(list[0]?.counts.captured).toBe(1);
    expect(list[1]?.expected).toBe(5);
    expect(list[1]?.missing).toBe(5);
    expect(list[1]?.subject).toBe('数学');
  });
});

describe('courseBatches · verifyBatchItemWrite proof gate', () => {
  it('rejects missing noteRelPath, empty/non-SHA-256 noteHash and empty writeOperationId without mutating', () => {
    store.registerCourseBatch(batchInput());
    expect(store.markItemReady({ batchKey: BATCH_KEY, itemKey: 'L01' }).ok).toBe(true);
    const base = proofFor(0);
    const badProofs: Array<Partial<VerifyBatchItemWriteInput>> = [
      { noteRelPath: '' },
      { noteRelPath: '   ' },
      { writeOperationId: '' },
      { writeOperationId: '   ' },
      { noteHash: '' },
      { noteHash: 'abc123' },
      { noteHash: 'a'.repeat(63) },
      { noteHash: 'z'.repeat(64) }
    ];
    for (const patch of badProofs) {
      const result = store.verifyBatchItemWrite({ ...base, ...patch });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.length).toBeGreaterThan(0);
    }
    const item = store
      .getCourseBatchProgress(BATCH_KEY)
      ?.items.find((entry) => entry.itemKey === 'L01');
    expect(item?.status).toBe('ready');
    expect(item?.noteRelPath).toBeNull();
    expect(item?.noteHash).toBeNull();
    expect(item?.writeOperationId).toBeNull();
    expect(store.getCourseBatchProgress(BATCH_KEY)?.verified).toBe(0);
  });

  it('verifies with full proof, normalizes uppercase SHA-256, and updates verifiedRatio accurately', () => {
    store.registerCourseBatch(batchInput({ items: lectureItems(4) }));
    const firstProof = proofFor(0);
    const result = store.verifyBatchItemWrite({
      ...firstProof,
      noteHash: firstProof.noteHash.toUpperCase()
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.item.status).toBe('verified');
    expect(result.item.noteRelPath).toBe(firstProof.noteRelPath);
    expect(result.item.noteHash).toBe(firstProof.noteHash);
    expect(result.item.writeOperationId).toBe(firstProof.writeOperationId);
    expect(result.item.manifestHash).toBe(firstProof.manifestHash);
    let progress = store.getCourseBatchProgress(BATCH_KEY);
    expect(progress?.expected).toBe(4);
    expect(progress?.verified).toBe(1);
    expect(progress?.missing).toBe(3);
    expect(progress?.verifiedRatio).toBe(0.25);

    expect(store.verifyBatchItemWrite(proofFor(1)).ok).toBe(true);
    progress = store.getCourseBatchProgress(BATCH_KEY);
    expect(progress?.verified).toBe(2);
    expect(progress?.verifiedRatio).toBe(0.5);

    const withoutManifest = proofFor(2, { manifestHash: undefined });
    const third = store.verifyBatchItemWrite(withoutManifest);
    expect(third.ok).toBe(true);
    if (!third.ok) return;
    expect(third.item.manifestHash).toBeNull();
    progress = store.getCourseBatchProgress(BATCH_KEY);
    expect(progress?.verified).toBe(3);
    expect(progress?.verifiedRatio).toBeCloseTo(0.75, 10);
  });

  it('rejects unknown batches and items without partial writes', () => {
    store.registerCourseBatch(batchInput({ items: lectureItems(2) }));
    const unknownItem = store.verifyBatchItemWrite(proofFor(0, { itemKey: 'L99' }));
    expect(unknownItem.ok).toBe(false);
    if (!unknownItem.ok) expect(unknownItem.error).toContain('L99');
    const unknownBatch = store.verifyBatchItemWrite(proofFor(0, { batchKey: 'no-such-batch' }));
    expect(unknownBatch.ok).toBe(false);
    const progress = store.getCourseBatchProgress(BATCH_KEY);
    expect(progress?.verified).toBe(0);
    expect(progress?.missing).toBe(2);
  });

  it('runs an optional external proof verifier and refuses when the proof does not verify', () => {
    const guardedDb = path.join(tmpRoot, 'guarded.db');
    let allow = false;
    const seen: BatchWriteProof[] = [];
    const guarded = new CourseBatchStore(guardedDb, {
      now: () => new Date(nowMs),
      verifyWriteProof: (proof) => {
        seen.push(proof);
        return allow ? true : { ok: false, error: 'note 文件哈希不匹配' };
      }
    });
    try {
      guarded.init();
      guarded.registerCourseBatch(batchInput({ items: lectureItems(2) }));
      expect(guarded.markItemReady({ batchKey: BATCH_KEY, itemKey: 'L01' }).ok).toBe(true);
      const rejected = guarded.verifyBatchItemWrite(proofFor(0));
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) expect(rejected.error).toContain('note 文件哈希不匹配');
      expect(
        guarded.getCourseBatchProgress(BATCH_KEY)?.items.find((item) => item.itemKey === 'L01')
          ?.status
      ).toBe('ready');
      expect(seen).toHaveLength(1);
      expect(seen[0]?.noteHash).toBe(proofFor(0).noteHash);
      expect(seen[0]?.writeOperationId).toBe('op-write-1');

      allow = true;
      const accepted = guarded.verifyBatchItemWrite(proofFor(0));
      expect(accepted.ok).toBe(true);
      expect(guarded.getCourseBatchProgress(BATCH_KEY)?.verified).toBe(1);
      expect(seen).toHaveLength(2);
    } finally {
      guarded.close();
    }
  });

  it('keeps sourceChanged when re-verifying without manifestHash and clears it with manifestHash', () => {
    store.registerCourseBatch(batchInput());
    const manifestV1 = sha256('manifest-v1');
    expect(store.verifyBatchItemWrite(proofFor(0, { manifestHash: manifestV1 })).ok).toBe(true);
    const changedItems = lectureItems(20).map((item) =>
      item.itemKey === 'L01' ? { ...item, sourceHash: sha256('lecture-1-v2') } : item
    );
    store.registerCourseBatch(batchInput({ items: changedItems }));
    expect(
      store.getCourseBatchProgress(BATCH_KEY)?.items.find((item) => item.itemKey === 'L01')
        ?.sourceChanged
    ).toBe(true);

    const noManifest = store.verifyBatchItemWrite(proofFor(0, { manifestHash: undefined }));
    expect(noManifest.ok).toBe(true);
    if (!noManifest.ok) return;
    expect(noManifest.item.sourceChanged).toBe(true);
    expect(noManifest.item.manifestHash).toBe(manifestV1);

    const manifestV2 = sha256('manifest-v2');
    const refreshed = store.verifyBatchItemWrite(proofFor(0, { manifestHash: manifestV2 }));
    expect(refreshed.ok).toBe(true);
    if (!refreshed.ok) return;
    expect(refreshed.item.sourceChanged).toBe(false);
    expect(refreshed.item.manifestHash).toBe(manifestV2);
  });
});

describe('courseBatches · aggregateCourseOpenIssues', () => {
  it('keeps open and reviewing issues and excludes resolved, dismissed and unknown statuses', () => {
    const issues: IssueRow[] = [
      { id: 'iss-open', status: 'open', pack: 'pack-1' },
      { id: 'iss-review', status: 'reviewing', pack: 'pack-1' },
      { id: 'iss-resolved', status: 'resolved', pack: 'pack-1' },
      { id: 'iss-dismissed', status: 'dismissed', pack: 'pack-1' },
      { id: 'iss-other', status: 'closed', pack: 'pack-1' }
    ];
    const result = aggregateCourseOpenIssues([
      { packId: 'pack-1', lessonTitle: '第 1 讲', lessonOrder: 1, issues }
    ]);
    expect(result.map((issue) => issue.id)).toEqual(['iss-open', 'iss-review']);
    expect(result.map((issue) => issue.status)).toEqual(['open', 'reviewing']);
    expect(result.every((issue) => issue.packId === 'pack-1')).toBe(true);
    expect(result.every((issue) => issue.lessonTitle === '第 1 讲')).toBe(true);
  });

  it('aggregates all 20 lectures in lesson order then timestamp order without missing early issues', () => {
    const sources = Array.from({ length: 20 }, (_, index) => {
      const lecture = index + 1;
      const issues: IssueRow[] = [
        {
          id: `iss-${lecture}-late`,
          status: 'open',
          pack: `pack-${lecture}`,
          created: 1000 + lecture,
          data: { summary: `第 ${lecture} 讲较晚问题`, time: { start: 30 } }
        },
        {
          id: `iss-${lecture}-early`,
          status: lecture === 1 ? 'reviewing' : 'open',
          pack: `pack-${lecture}`,
          created: 500 + lecture,
          data: { summary: `第 ${lecture} 讲较早问题`, time: { start: 10 } }
        }
      ];
      return {
        packId: `pack-${lecture}`,
        lessonTitle: `第 ${lecture} 讲`,
        lessonOrder: lecture,
        issues
      };
    }).reverse();
    const result = aggregateCourseOpenIssues(sources);
    expect(result).toHaveLength(40);
    expect(result[0]?.lessonTitle).toBe('第 1 讲');
    expect(result[0]?.id).toBe('iss-1-early');
    expect(result[0]?.status).toBe('reviewing');
    expect(result[0]?.anchorSeconds).toBe(10);
    expect(result[1]?.id).toBe('iss-1-late');
    expect(result[1]?.anchorSeconds).toBe(30);
    expect(result[1]?.status).toBe('open');
    expect(result[38]?.lessonTitle).toBe('第 20 讲');
    expect(result[39]?.lessonTitle).toBe('第 20 讲');
    const lessons = new Set(result.map((issue) => issue.lessonTitle));
    expect(lessons.size).toBe(20);
    expect(lessons.has('第 1 讲')).toBe(true);
    for (let index = 1; index < result.length; index += 1) {
      const previous = result[index - 1]!;
      const current = result[index]!;
      expect(current.lessonOrder).toBeGreaterThanOrEqual(previous.lessonOrder);
      if (current.lessonOrder === previous.lessonOrder) {
        expect(current.anchorSeconds).toBeGreaterThanOrEqual(previous.anchorSeconds);
      }
    }
  });

  it('uses natural lesson-title ordering when explicit order is absent, independent of input order', () => {
    const makeSources = () =>
      ['第 10 讲', '第 2 讲', '第 1 讲'].map((lessonTitle, index) => ({
        packId: `pack-${index}`,
        lessonTitle,
        issues: [
          {
            id: `iss-${index}`,
            status: 'open',
            pack: `pack-${index}`,
            data: { summary: `${lessonTitle} 的待证项`, time: { start: 5 } }
          } satisfies IssueRow
        ]
      }));
    const forward = aggregateCourseOpenIssues(makeSources());
    const reversed = aggregateCourseOpenIssues(makeSources().reverse());
    expect(forward.map((issue) => issue.lessonTitle)).toEqual(['第 1 讲', '第 2 讲', '第 10 讲']);
    expect(reversed).toEqual(forward);
    expect(forward.map((issue) => issue.lessonOrder)).toEqual([1, 2, 3]);
  });

  it('reads VpmStore issue records (data.time/summary/category) and flattened rows', () => {
    const vpmDb = path.join(tmpRoot, 'vpm.db');
    const vpm = new VpmStore(vpmDb);
    vpm.init();
    try {
      vpm.insertRecord(
        'vpm_issues',
        {
          id: 'iss_vpm_open',
          kind: 'issue',
          pack: 'pack-vpm',
          status: 'open',
          created: 1766600000,
          updated: 1766600100,
          data: {
            time: { start: 45, end: 52 },
            summary: '分母为 0 的情形未解释',
            category: 'conflict',
            severity: 'high',
            details: '需要回看 0:45 画面',
            unresolved_reason: '缺少推导'
          },
          history: []
        },
        'content-hash-open',
        null
      );
      vpm.insertRecord(
        'vpm_issues',
        {
          id: 'iss_vpm_done',
          kind: 'issue',
          pack: 'pack-vpm',
          status: 'resolved',
          created: 1766600200,
          updated: 1766600200,
          data: { time: { start: 10 }, summary: '已解决' },
          history: []
        },
        'content-hash-done',
        null
      );
      const listed = vpm.listRecords('vpm_issues', {
        pack: 'pack-vpm',
        offset: 0,
        limit: 10
      });
      expect(listed.total).toBe(2);
      const result = aggregateCourseOpenIssues([
        {
          packId: 'pack-vpm',
          lessonTitle: '第 5 讲 · 递归',
          lessonOrder: 5,
          issues: listed.items
        },
        {
          packId: 'pack-flat',
          lessonTitle: '第 2 讲 · 数组',
          lessonOrder: 2,
          issues: [
            {
              id: 'iss_flat',
              status: 'reviewing',
              pack: 'pack-flat',
              summary: '扁平记录',
              anchorSeconds: 12,
              end: 20,
              created: 1766500000
            }
          ]
        }
      ]);
      expect(result.map((issue) => issue.id)).toEqual(['iss_flat', 'iss_vpm_open']);
      const vpmIssue = result[1]!;
      expect(vpmIssue.issueId).toBe('iss_vpm_open');
      expect(vpmIssue.packId).toBe('pack-vpm');
      expect(vpmIssue.lessonTitle).toBe('第 5 讲 · 递归');
      expect(vpmIssue.lessonOrder).toBe(5);
      expect(vpmIssue.status).toBe('open');
      expect(vpmIssue.summary).toBe('分母为 0 的情形未解释');
      expect(vpmIssue.category).toBe('conflict');
      expect(vpmIssue.severity).toBe('high');
      expect(vpmIssue.anchorSeconds).toBe(45);
      expect(vpmIssue.endSeconds).toBe(52);
      expect(vpmIssue.timestamp).toBe(45);
      expect(vpmIssue.createdAt).toBe(1766600000);
      expect(vpmIssue.updatedAt).toBe(1766600100);
      expect(vpmIssue.details).toBe('需要回看 0:45 画面');
      expect(vpmIssue.unresolvedReason).toBe('缺少推导');
      const flatIssue = result[0]!;
      expect(flatIssue.anchorSeconds).toBe(12);
      expect(flatIssue.endSeconds).toBe(20);
      expect(flatIssue.summary).toBe('扁平记录');
      expect(flatIssue.category).toBe('other');
      expect(flatIssue.severity).toBeNull();
    } finally {
      vpm.close();
    }
  });

  it('deduplicates repeated rows per pack, keeps distinct packs, and accepts the { packs } wrapper', () => {
    const sources = [
      {
        packId: 'pack-a',
        lessonTitle: '第 1 讲',
        lessonOrder: 1,
        issues: [
          { id: 'iss_1', status: 'open', pack: 'pack-a' },
          { id: 'iss_1', status: 'open', pack: 'pack-a' }
        ] as IssueRow[]
      },
      {
        packId: 'pack-b',
        lessonTitle: '第 2 讲',
        lessonOrder: 2,
        issues: [{ id: 'iss_1', status: 'reviewing', pack: 'pack-b' }] as IssueRow[]
      }
    ];
    const direct = aggregateCourseOpenIssues(sources);
    const wrapped = aggregateCourseOpenIssues({ packs: sources });
    expect(direct).toHaveLength(2);
    expect(direct.map((issue) => issue.packId)).toEqual(['pack-a', 'pack-b']);
    expect(wrapped).toEqual(direct);
  });

  it('handles empty input, missing anchors and invalid dates without mutating inputs', () => {
    expect(aggregateCourseOpenIssues([])).toEqual([]);
    expect(aggregateCourseOpenIssues({ packs: [] })).toEqual([]);
    const issues: IssueRow[] = [
      {
        id: 'iss_blank',
        status: 'open',
        pack: 'pack-x',
        created: 'not-a-date',
        data: { summary: '没有时间锚点', time: { start: 'n/a' } }
      },
      { id: 'iss_bad_time', status: 'open', pack: 'pack-x', data: { summary: '非法时间' } }
    ];
    const sources = [{ packId: 'pack-x', lessonTitle: '第 1 讲', issues }];
    const snapshot = JSON.stringify(sources);
    const result = aggregateCourseOpenIssues(sources);
    expect(JSON.stringify(sources)).toBe(snapshot);
    const blank = result.find((issue) => issue.id === 'iss_blank');
    expect(blank).toMatchObject({
      id: 'iss_blank',
      summary: '没有时间锚点',
      anchorSeconds: 0,
      endSeconds: null,
      timestamp: 0,
      createdAt: 0,
      updatedAt: 0,
      category: 'other',
      severity: null,
      details: '',
      unresolvedReason: ''
    });
    expect(result.find((issue) => issue.id === 'iss_bad_time')?.anchorSeconds).toBe(0);
  });

  it('breaks same-lesson same-timestamp ties deterministically by createdAt then id', () => {
    const issues: IssueRow[] = [
      { id: 'iss_b', status: 'open', pack: 'pack-1', created: 200, data: { time: { start: 20 } } },
      { id: 'iss_c', status: 'open', pack: 'pack-1', created: 100, data: { time: { start: 20 } } },
      { id: 'iss_a', status: 'open', pack: 'pack-1', created: 100, data: { time: { start: 20 } } }
    ];
    const first = aggregateCourseOpenIssues([
      { packId: 'pack-1', lessonTitle: '第 1 讲', lessonOrder: 1, issues }
    ]);
    const second = aggregateCourseOpenIssues([
      { packId: 'pack-1', lessonTitle: '第 1 讲', lessonOrder: 1, issues: [...issues].reverse() }
    ]);
    expect(first.map((issue) => issue.id)).toEqual(['iss_a', 'iss_c', 'iss_b']);
    expect(second).toEqual(first);
  });
});

describe('contactSheet · buildKeyframeFilmstrip', () => {
  it('returns chronologically sorted tiles with navigational fields and valid citations', () => {
    const late = card({ id: 'card-late', anchorSeconds: 125 });
    const early = card({ id: 'card-early', anchorSeconds: 4 });
    const middle = card({ id: 'card-middle', anchorSeconds: 62 });
    const tiles = buildKeyframeFilmstrip({ cards: [late, early, middle] });
    expect(tiles.map((tile) => tile.cardId)).toEqual(['card-early', 'card-middle', 'card-late']);
    expect(tiles.map((tile) => tile.anchorSeconds)).toEqual([4, 62, 125]);
    expect(tiles.map((tile) => tile.anchorLabel)).toEqual(['0:04', '1:02', '2:05']);
    expect(tiles[0]).toEqual({
      cardId: 'card-early',
      anchorSeconds: 4,
      anchorLabel: '0:04',
      track: 'manual',
      emphasized: true,
      sourceLabel: '手动截图',
      imageRelPath: 'assets/2026-12-25/card-early.png',
      nearbySpeechPreview: '',
      citationMarkdown: '![0:04 截图](studydesk-card:card-early)'
    });
    for (const tile of tiles) {
      expect(tile.citationMarkdown).toMatch(
        /^!\[(\d+:)?\d{1,2}:\d{2} 截图\]\(studydesk-card:[A-Za-z0-9_-]+\)$/
      );
      expect(tile.citationMarkdown).toContain(`studydesk-card:${tile.cardId}`);
    }
  });

  it('emphasizes manual captures and subtly tags auto-distill frames; can exclude auto-distill', () => {
    const manual = card({ id: 'manual-1', anchorSeconds: 10 });
    const manualCrop = card({
      id: 'manual-2',
      anchorSeconds: 20,
      track: 'manual',
      captureSource: 'manual-crop'
    });
    const distill = card({
      id: 'distill-1',
      anchorSeconds: 30,
      track: 'distill',
      captureSource: 'auto-scene'
    });
    const captureTagged = card({
      id: 'distill-2',
      anchorSeconds: 40,
      track: 'manual',
      captureSource: 'auto-distill'
    });
    const all = buildKeyframeFilmstrip({
      cards: [distill, manualCrop, captureTagged, manual]
    });
    expect(all.map((tile) => tile.cardId)).toEqual([
      'manual-1',
      'manual-2',
      'distill-1',
      'distill-2'
    ]);
    expect(all[0]).toMatchObject({
      track: 'manual',
      emphasized: true,
      sourceLabel: '手动截图'
    });
    expect(all[1]).toMatchObject({
      track: 'manual',
      emphasized: true,
      sourceLabel: '手动截图 · manual-crop'
    });
    expect(all[2]).toMatchObject({
      track: 'distill',
      emphasized: false,
      sourceLabel: '自动蒸馏 · auto-scene'
    });
    expect(all[3]).toMatchObject({
      track: 'distill',
      emphasized: false,
      sourceLabel: '自动蒸馏 · auto-distill'
    });
    expect(all.filter((tile) => tile.emphasized).map((tile) => tile.cardId)).toEqual([
      'manual-1',
      'manual-2'
    ]);

    const manualOnly = buildKeyframeFilmstrip({
      cards: [distill, manualCrop, captureTagged, manual],
      includeAutoDistill: false
    });
    expect(manualOnly.map((tile) => tile.cardId)).toEqual(['manual-1', 'manual-2']);
  });

  it('excludes audio-only, image-less and empty-image cards from the visual strip', () => {
    const visible = card({ id: 'visible', anchorSeconds: 5 });
    const audioOnly = card({
      id: 'audio-only',
      anchorSeconds: 1,
      audioOnly: true
    });
    const noImage = card({ id: 'no-image', anchorSeconds: 2, hasImage: false });
    const emptyImage = card({ id: 'empty-image', anchorSeconds: 3, image: '   ' });
    const tiles = buildKeyframeFilmstrip({
      cards: [visible, audioOnly, noImage, emptyImage]
    });
    expect(tiles.map((tile) => tile.cardId)).toEqual(['visible']);
  });

  it('attaches the nearest nearby transcript preview within the window and leaves distant tiles blank', () => {
    const cards = [
      card({ id: 'near-tie', anchorSeconds: 10 }),
      card({ id: 'far-away', anchorSeconds: 100 }),
      card({ id: 'after-anchor', anchorSeconds: 300 })
    ];
    const segments = [
      { time: 65, text: '第 65 秒的讲解' },
      { time: 307, text: '第 307 秒的讲解' },
      { time: 12, text: '第 12 秒的讲解' },
      { time: 8, text: '第 8 秒的讲解' }
    ];
    const tiles = buildKeyframeFilmstrip({ cards, segments });
    expect(tiles.map((tile) => tile.cardId)).toEqual(['near-tie', 'far-away', 'after-anchor']);
    expect(tiles[0]?.nearbySpeechPreview).toBe('第 8 秒的讲解');
    expect(tiles[1]?.nearbySpeechPreview).toBe('');
    expect(tiles[2]?.nearbySpeechPreview).toBe('第 307 秒的讲解');
  });

  it('collapses whitespace and truncates long nearby speech previews', () => {
    const cards = [
      card({ id: 'short', anchorSeconds: 20 }),
      card({ id: 'long', anchorSeconds: 50 })
    ];
    const segments = [
      { time: 20, text: '  这是   一句话\n带换行  ' },
      { time: 50, text: `  第一行\n第二行   ${'长'.repeat(200)}  ` }
    ];
    const tiles = buildKeyframeFilmstrip({ cards, segments });
    expect(tiles[0]?.nearbySpeechPreview).toBe('这是 一句话 带换行');
    const preview = tiles[1]?.nearbySpeechPreview ?? '';
    expect(preview.startsWith('第一行 第二行')).toBe(true);
    expect(preview.endsWith('…')).toBe(true);
    expect(preview.length).toBeLessThanOrEqual(MAX_SPEECH_PREVIEW_CHARS);
    expect(preview).not.toContain('\n');
  });

  it('is deterministic across input order, breaks anchor ties by created then id, and does not mutate input', () => {
    const later = card({
      id: 'tile-b',
      anchorSeconds: 15,
      created: '2026-12-25T09:00:02.000Z'
    });
    const earlierA = card({
      id: 'tile-a',
      anchorSeconds: 15,
      created: '2026-12-25T09:00:01.000Z'
    });
    const earlierC = card({
      id: 'tile-c',
      anchorSeconds: 15,
      created: '2026-12-25T09:00:01.000Z'
    });
    const forwardInput = { cards: [later, earlierA, earlierC] };
    const snapshot = JSON.stringify(forwardInput);
    const forward = buildKeyframeFilmstrip(forwardInput);
    const reversed = buildKeyframeFilmstrip({ cards: [earlierC, later, earlierA] });
    expect(forward.map((tile) => tile.cardId)).toEqual(['tile-a', 'tile-c', 'tile-b']);
    expect(reversed).toEqual(forward);
    expect(JSON.stringify(forwardInput)).toBe(snapshot);
    expect(buildKeyframeFilmstrip({ cards: [] })).toEqual([]);
    expect(buildKeyframeFilmstrip({ cards: [] }).length).toBe(0);
  });
});

describe('contactSheet · planContactSheet', () => {
  it('computes exact non-overlapping row-major grid coordinates inside sheet bounds', () => {
    const tiles = ['t1', 't2', 't3', 't4', 't5', 't6'].map((id) => fakeTile(id));
    const plan = planContactSheet(tiles, {
      columns: 3,
      maxTilesPerSheet: 6,
      tileWidth: 200,
      tileHeight: 120
    });
    expect(plan.sheets).toHaveLength(1);
    const sheet = plan.sheets[0]!;
    expect(sheet.sheetIndex).toBe(0);
    expect(sheet.cols).toBe(3);
    expect(sheet.rows).toBe(2);
    expect(sheet.width).toBe(600);
    expect(sheet.height).toBe(240);
    expect(sheet.tiles).toEqual([
      { cardId: 't1', x: 0, y: 0, width: 200, height: 120, anchorLabel: '0:00' },
      { cardId: 't2', x: 200, y: 0, width: 200, height: 120, anchorLabel: '0:00' },
      { cardId: 't3', x: 400, y: 0, width: 200, height: 120, anchorLabel: '0:00' },
      { cardId: 't4', x: 0, y: 120, width: 200, height: 120, anchorLabel: '0:00' },
      { cardId: 't5', x: 200, y: 120, width: 200, height: 120, anchorLabel: '0:00' },
      { cardId: 't6', x: 400, y: 120, width: 200, height: 120, anchorLabel: '0:00' }
    ]);
    for (const tile of sheet.tiles) {
      expect(tile.x).toBeGreaterThanOrEqual(0);
      expect(tile.y).toBeGreaterThanOrEqual(0);
      expect(tile.x + tile.width).toBeLessThanOrEqual(sheet.width);
      expect(tile.y + tile.height).toBeLessThanOrEqual(sheet.height);
    }
    for (let a = 0; a < sheet.tiles.length; a += 1) {
      for (let b = a + 1; b < sheet.tiles.length; b += 1) {
        expect(overlaps(sheet.tiles[a]!, sheet.tiles[b]!)).toBe(false);
      }
    }
  });

  it('paginates cleanly when tiles exceed maxTilesPerSheet and resets coordinates per sheet', () => {
    const seven = ['t1', 't2', 't3', 't4', 't5', 't6', 't7'].map((id) => fakeTile(id));
    const plan = planContactSheet(seven, {
      columns: 3,
      maxTilesPerSheet: 4,
      tileWidth: 100,
      tileHeight: 50
    });
    expect(plan.sheets).toHaveLength(2);
    expect(plan.sheets[0]).toMatchObject({
      sheetIndex: 0,
      cols: 3,
      rows: 2,
      width: 300,
      height: 100
    });
    expect(plan.sheets[0]?.tiles.map((tile) => tile.cardId)).toEqual(['t1', 't2', 't3', 't4']);
    expect(plan.sheets[0]?.tiles.map((tile) => [tile.x, tile.y])).toEqual([
      [0, 0],
      [100, 0],
      [200, 0],
      [0, 50]
    ]);
    expect(plan.sheets[1]).toMatchObject({
      sheetIndex: 1,
      cols: 3,
      rows: 1,
      width: 300,
      height: 50
    });
    expect(plan.sheets[1]?.tiles.map((tile) => tile.cardId)).toEqual(['t5', 't6', 't7']);
    expect(plan.sheets[1]?.tiles.map((tile) => [tile.x, tile.y])).toEqual([
      [0, 0],
      [100, 0],
      [200, 0]
    ]);

    const ten = Array.from({ length: 10 }, (_, index) => fakeTile(`p${index + 1}`));
    const second = planContactSheet(ten, { columns: 4, maxTilesPerSheet: 6 });
    expect(second.sheets).toHaveLength(2);
    expect(second.sheets[0]).toMatchObject({ rows: 2, cols: 4, width: 1280, height: 360 });
    expect(second.sheets[1]).toMatchObject({ rows: 1, cols: 4, width: 1280, height: 180 });
    expect(second.sheets.flatMap((sheet) => sheet.tiles.map((tile) => tile.cardId))).toEqual(
      ten.map((tile) => tile.cardId)
    );
  });

  it('stamps explicit honesty metadata on every plan', () => {
    const plan = planContactSheet([fakeTile('a')]);
    expect(plan.inspectionLevel).toBe('tile_navigation_only');
    expect(plan.inspectionLevel).toBe(CONTACT_SHEET_INSPECTION_LEVEL);
    expect(plan.advisory).toBe(
      '缩略图导航页仅用于快速定位，公式、代码与小字核证必须回看原图或局部裁切。'
    );
    expect(plan.advisory).toBe(CONTACT_SHEET_ADVISORY);
  });

  it('clamps invalid options, caps effective columns at maxTilesPerSheet, and floors numbers', () => {
    const invalid = planContactSheet([fakeTile('a')], {
      columns: 0,
      maxTilesPerSheet: 2,
      tileWidth: -10,
      tileHeight: Number.NaN
    });
    expect(invalid.sheets[0]).toMatchObject({ cols: 2, rows: 1, width: 640, height: 180 });
    expect(invalid.sheets[0]?.tiles[0]).toMatchObject({ width: 320, height: 180 });

    const capped = planContactSheet([fakeTile('a')], {
      columns: 10,
      maxTilesPerSheet: 3,
      tileWidth: 100,
      tileHeight: 50
    });
    expect(capped.sheets[0]).toMatchObject({ cols: 3, rows: 1, width: 300, height: 50 });

    const floored = planContactSheet([fakeTile('a')], {
      columns: 2.9,
      maxTilesPerSheet: 5.7,
      tileWidth: 120.4,
      tileHeight: 60.9
    });
    expect(floored.sheets[0]).toMatchObject({ cols: 2, rows: 1, width: 240, height: 60 });
    expect(floored.sheets[0]?.tiles[0]).toMatchObject({ width: 120, height: 60 });
  });

  it('returns no sheets for an empty tile list while keeping metadata and tile labels', () => {
    const empty = planContactSheet([]);
    expect(empty).toEqual({
      inspectionLevel: 'tile_navigation_only',
      advisory: CONTACT_SHEET_ADVISORY,
      sheets: []
    });
    const custom = planContactSheet([fakeTile('x', '12:30')], { columns: 1 });
    expect(custom.sheets[0]?.tiles).toEqual([
      { cardId: 'x', x: 0, y: 0, width: 320, height: 180, anchorLabel: '12:30' }
    ]);
  });

  it('plans a full filmstrip end-to-end without dropping or duplicating card ids', () => {
    const cards = Array.from({ length: 5 }, (_, index) =>
      card({ id: `strip-${index + 1}`, anchorSeconds: (5 - index) * 30 })
    );
    const tiles = buildKeyframeFilmstrip({ cards });
    const plan = planContactSheet(tiles, { columns: 2, maxTilesPerSheet: 3 });
    expect(tiles.map((tile) => tile.cardId)).toEqual([
      'strip-5',
      'strip-4',
      'strip-3',
      'strip-2',
      'strip-1'
    ]);
    expect(plan.sheets.map((sheet) => sheet.tiles.length)).toEqual([3, 2]);
    const plannedIds = plan.sheets.flatMap((sheet) => sheet.tiles.map((tile) => tile.cardId));
    expect(plannedIds).toEqual(tiles.map((tile) => tile.cardId));
    expect(new Set(plannedIds).size).toBe(5);
    expect(plan.inspectionLevel).toBe('tile_navigation_only');
  });
});

// Keep an explicit SHA-256 sample in the suite so hash-format regressions are obvious.
it('uses a valid 64-character SHA-256 fixture hash', () => {
  expect(NOTE_HASH_1).toMatch(/^[0-9a-f]{64}$/);
  expect(sha256('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});
