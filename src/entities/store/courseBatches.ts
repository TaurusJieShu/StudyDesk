import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export const COURSE_BATCH_ITEM_STATUSES = [
  'pending',
  'captured',
  'ready',
  'distilled',
  'verified',
  'failed',
  'omitted'
] as const;

export type CourseBatchItemStatus = (typeof COURSE_BATCH_ITEM_STATUSES)[number];

export const OPEN_COURSE_ISSUE_STATUSES = ['open', 'reviewing'] as const;

export type OpenCourseIssueStatus = (typeof OPEN_COURSE_ISSUE_STATUSES)[number];

const SHA256_HEX = /^[0-9a-f]{64}$/i;
const collator = new Intl.Collator('zh-CN', { numeric: true });

type Row = Record<string, unknown>;

export interface CourseBatchItem {
  batchKey: string;
  itemKey: string;
  orderIndex: number;
  title: string;
  sourceUrl: string | null;
  localPath: string | null;
  sourceHash: string | null;
  status: CourseBatchItemStatus;
  packId: string | null;
  noteRelPath: string | null;
  noteHash: string | null;
  writeOperationId: string | null;
  manifestHash: string | null;
  sourceChanged: boolean;
  updatedAt: string;
}

export interface CourseBatchCounts {
  expected: number;
  captured: number;
  ready: number;
  distilled: number;
  verified: number;
  changed: number;
  failed: number;
  omitted: number;
  missing: number;
  verifiedRatio: number;
}

export interface CourseBatchProgress extends CourseBatchCounts {
  batchKey: string;
  subject: string;
  course: string;
  sourceManifestJson: string;
  sourceManifest: unknown;
  createdAt: string;
  updatedAt: string;
  counts: CourseBatchCounts;
  items: CourseBatchItem[];
}

export interface CourseBatchSummary extends CourseBatchCounts {
  batchKey: string;
  subject: string;
  course: string;
  sourceManifestJson: string;
  sourceManifest: unknown;
  createdAt: string;
  updatedAt: string;
  counts: CourseBatchCounts;
}

export interface RegisterCourseBatchItemInput {
  itemKey: string;
  title: string;
  /** Defaults to the item's position in the registration list. */
  orderIndex?: number;
  sourceUrl?: string | null;
  localPath?: string | null;
  sourceHash?: string | null;
  packId?: string | null;
  /** Initial status for newly inserted rows; existing rows never regress on re-register. */
  status?: CourseBatchItemStatus;
}

export interface RegisterCourseBatchInput {
  batchKey: string;
  subject: string;
  course: string;
  /** JSON-serializable manifest (used when `sourceManifestJson` is not supplied). */
  sourceManifest?: unknown;
  /** Raw JSON string; validated before storage. */
  sourceManifestJson?: string;
  items: readonly RegisterCourseBatchItemInput[];
}

export interface CourseBatchItemRef {
  batchKey: string;
  itemKey: string;
}

export interface MarkCourseBatchItemInput extends CourseBatchItemRef {
  packId?: string | null;
  localPath?: string | null;
  manifestHash?: string | null;
}

export interface VerifyBatchItemWriteInput extends CourseBatchItemRef {
  noteRelPath: string;
  noteHash: string;
  writeOperationId: string;
  manifestHash?: string | null;
}

export interface BatchWriteProof {
  batchKey: string;
  itemKey: string;
  noteRelPath: string;
  noteHash: string;
  writeOperationId: string;
  manifestHash: string | null;
}

export type BatchWriteProofVerifier = (
  proof: BatchWriteProof
) => boolean | { ok: boolean; error?: string };

export interface CourseBatchStoreOptions {
  /** Injectable clock for deterministic timestamps in tests. */
  now?: () => Date;
  /**
   * Optional external proof check (e.g. re-hash the note file and confirm the
   * operation receipt). Returning false or `{ ok: false }` rejects verification.
   */
  verifyWriteProof?: BatchWriteProofVerifier;
}

export interface CourseBatchMutationSuccess {
  ok: true;
  item: CourseBatchItem;
}

export interface CourseBatchMutationFailure {
  ok: false;
  error: string;
}

export type CourseBatchItemResult = CourseBatchMutationSuccess | CourseBatchMutationFailure;

/**
 * Structurally compatible with `VpmStore`'s issue records (`VpmRecord`), while
 * also accepting flattened rows that already carry summary/anchor fields.
 */
export interface IssueRow {
  id: string;
  status: string;
  kind?: string;
  pack?: string;
  created?: number | string;
  updated?: number | string;
  data?: Record<string, unknown> | null;
  history?: Array<Record<string, unknown>>;
  summary?: string;
  category?: string;
  severity?: string;
  details?: string;
  unresolved_reason?: string;
  start?: number | null;
  end?: number | null;
  anchorSeconds?: number | null;
}

export interface CoursePackIssueSource {
  packId?: string;
  pack?:
    | string
    | {
        pack?: string;
        packId?: string;
        lessonTitle?: string;
        title?: string;
        lessonOrder?: number;
        orderIndex?: number;
      };
  lessonTitle?: string;
  title?: string;
  lessonOrder?: number;
  orderIndex?: number;
  order?: number;
  index?: number;
  issues?: readonly IssueRow[];
}

export interface CourseOpenIssue {
  id: string;
  issueId: string;
  packId: string;
  lessonTitle: string;
  lessonOrder: number;
  status: OpenCourseIssueStatus;
  summary: string;
  category: string;
  severity: string | null;
  /** Lesson-timeline position of the issue's time range start (seconds). */
  anchorSeconds: number;
  endSeconds: number | null;
  /** Sort timestamp inside a lesson; equals `anchorSeconds`. */
  timestamp: number;
  createdAt: number;
  updatedAt: number;
  details: string;
  unresolvedReason: string;
  data: Record<string, unknown>;
}

interface NormalizedRegisterItem {
  itemKey: string;
  title: string;
  orderIndex: number;
  sourceUrl: string | null | undefined;
  localPath: string | null | undefined;
  sourceHash: string | null;
  packId: string | null | undefined;
  status: CourseBatchItemStatus;
}

function collapseText(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function nullableText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function optionalNullableText(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  return nullableText(value);
}

function requireText(value: unknown, label: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw new Error(`${label} 不能为空`);
  return text;
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function toEpochSeconds(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed / 1000;
  }
  return 0;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isCourseBatchItemStatus(value: unknown): value is CourseBatchItemStatus {
  return (
    typeof value === 'string' && (COURSE_BATCH_ITEM_STATUSES as readonly string[]).includes(value)
  );
}

function storedStatus(value: unknown): CourseBatchItemStatus {
  return isCourseBatchItemStatus(value) ? value : 'pending';
}

function rowToItem(row: Row): CourseBatchItem {
  return {
    batchKey: String(row.batch_key ?? ''),
    itemKey: String(row.item_key ?? ''),
    orderIndex: Number(row.order_index) || 0,
    title: String(row.title ?? ''),
    sourceUrl: nullableText(row.source_url),
    localPath: nullableText(row.local_path),
    sourceHash: nullableText(row.source_hash),
    status: storedStatus(row.status),
    packId: nullableText(row.pack_id),
    noteRelPath: nullableText(row.note_rel_path),
    noteHash: nullableText(row.note_hash),
    writeOperationId: nullableText(row.write_operation_id),
    manifestHash: nullableText(row.manifest_hash),
    sourceChanged: Number(row.source_changed) === 1,
    updatedAt: String(row.updated_at ?? '')
  };
}

function hasVerificationProof(item: CourseBatchItem): boolean {
  return Boolean(item.noteRelPath && item.noteHash && item.writeOperationId);
}

function parseManifestJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function normalizeManifestJson(input: RegisterCourseBatchInput): string {
  if (typeof input.sourceManifestJson === 'string' && input.sourceManifestJson.trim()) {
    const raw = input.sourceManifestJson.trim();
    try {
      JSON.parse(raw);
    } catch {
      throw new Error('sourceManifestJson 必须是合法 JSON');
    }
    return raw;
  }
  if (input.sourceManifest === undefined) return '{}';
  if (typeof input.sourceManifest === 'string') {
    return JSON.stringify(input.sourceManifest);
  }
  return JSON.stringify(input.sourceManifest);
}

function normalizeRegisterItems(
  items: readonly RegisterCourseBatchItemInput[]
): NormalizedRegisterItem[] {
  const deduped = new Map<string, NormalizedRegisterItem>();
  items.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object') throw new Error('items 中包含无效条目');
    const itemKey = requireText(raw.itemKey, 'itemKey');
    const title = requireText(raw.title, 'title');
    const orderIndex = toFiniteNumber(raw.orderIndex);
    const rawStatus = raw.status;
    if (rawStatus !== undefined && !isCourseBatchItemStatus(rawStatus)) {
      throw new Error(`未知的批次条目标状态：${String(rawStatus)}`);
    }
    if (rawStatus === 'verified') {
      throw new Error('registerCourseBatch 不能直接标记 verified，请使用 verifyBatchItemWrite');
    }
    const normalized: NormalizedRegisterItem = {
      itemKey,
      title,
      orderIndex: orderIndex !== null ? Math.trunc(orderIndex) : index,
      sourceUrl: optionalNullableText(raw.sourceUrl),
      localPath: optionalNullableText(raw.localPath),
      sourceHash: nullableText(raw.sourceHash),
      packId: optionalNullableText(raw.packId),
      status: rawStatus ?? 'pending'
    };
    // Duplicate itemKeys collapse to the last definition while keeping the
    // first position in the expected list order.
    deduped.set(itemKey, normalized);
  });
  return [...deduped.values()];
}

function countBatchItems(items: readonly CourseBatchItem[]): CourseBatchCounts {
  const counts: CourseBatchCounts = {
    expected: items.length,
    captured: 0,
    ready: 0,
    distilled: 0,
    verified: 0,
    changed: 0,
    failed: 0,
    omitted: 0,
    missing: 0,
    verifiedRatio: 0
  };
  for (const item of items) {
    if (item.sourceChanged) counts.changed += 1;
    switch (item.status) {
      case 'pending':
        counts.missing += 1;
        break;
      case 'captured':
        counts.captured += 1;
        break;
      case 'ready':
        counts.ready += 1;
        break;
      case 'distilled':
        counts.distilled += 1;
        break;
      case 'verified':
        counts.verified += 1;
        break;
      case 'failed':
        counts.failed += 1;
        break;
      case 'omitted':
        counts.omitted += 1;
        break;
    }
  }
  counts.verifiedRatio = counts.expected === 0 ? 0 : counts.verified / counts.expected;
  return counts;
}

function issueAnchorSeconds(issue: IssueRow, data: Record<string, unknown>): number {
  const time = asRecord(data.time);
  const candidates = [
    issue.anchorSeconds,
    issue.start,
    time?.start,
    data.anchorSeconds,
    data.start
  ];
  for (const candidate of candidates) {
    const parsed = toFiniteNumber(candidate);
    if (parsed !== null) return Math.max(0, parsed);
  }
  return 0;
}

function issueEndSeconds(issue: IssueRow, data: Record<string, unknown>): number | null {
  const time = asRecord(data.time);
  const candidates = [issue.end, time?.end, data.end];
  for (const candidate of candidates) {
    const parsed = toFiniteNumber(candidate);
    if (parsed !== null) return Math.max(0, parsed);
  }
  return null;
}

/**
 * SQLite-backed tracker for an entire multi-lecture course batch (e.g. 20
 * lectures). Reuses StudyDesk's `node:sqlite` WAL pattern so it can live in the
 * shared `studydesk.db` next to cards, lesson notes and VPM packs.
 */
export class CourseBatchStore {
  readonly dbPath: string;
  private readonly now: () => Date;
  private readonly verifyWriteProof: BatchWriteProofVerifier | null;
  private db: DatabaseSync | null = null;

  constructor(dbPath: string, options: CourseBatchStoreOptions = {}) {
    this.dbPath = path.resolve(dbPath);
    this.now = options.now ?? (() => new Date());
    this.verifyWriteProof = options.verifyWriteProof ?? null;
  }

  init(): void {
    if (this.db) return;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS course_batches (
        batch_key TEXT PRIMARY KEY,
        subject TEXT NOT NULL,
        course TEXT NOT NULL,
        source_manifest_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS course_batch_items (
        batch_key TEXT NOT NULL,
        item_key TEXT NOT NULL,
        order_index INTEGER NOT NULL,
        title TEXT NOT NULL,
        source_url TEXT,
        local_path TEXT,
        source_hash TEXT,
        status TEXT NOT NULL,
        pack_id TEXT,
        note_rel_path TEXT,
        note_hash TEXT,
        write_operation_id TEXT,
        manifest_hash TEXT,
        source_changed INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(batch_key, item_key)
      );
      CREATE INDEX IF NOT EXISTS idx_course_batch_items_order
        ON course_batch_items (batch_key, order_index, item_key);
    `);
  }

  close(): void {
    try {
      this.db?.close();
    } catch {
      // ignore
    }
    this.db = null;
  }

  private database(): DatabaseSync {
    if (!this.db) this.init();
    if (!this.db) throw new Error('course batch store is not initialized');
    return this.db;
  }

  private withTransaction<T>(run: () => T): T {
    const db = this.database();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // best effort rollback
      }
      throw error;
    }
  }

  private getItemRow(batchKey: string, itemKey: string): Row | undefined {
    return this.database()
      .prepare('SELECT * FROM course_batch_items WHERE batch_key = ? AND item_key = ?')
      .get(batchKey, itemKey) as Row | undefined;
  }

  private touchBatch(batchKey: string, timestamp: string): void {
    this.database()
      .prepare('UPDATE course_batches SET updated_at = ? WHERE batch_key = ?')
      .run(timestamp, batchKey);
  }

  /**
   * Idempotently registers or refreshes the expected lecture list for a course
   * batch. Existing rows are updated in place; verified evidence receipts are
   * never wiped:
   *  - a verified item whose `sourceHash` changes keeps `status='verified'`,
   *    its receipt fields, and gains `sourceChanged=true`;
   *  - an item missing from the new list becomes `status='omitted'` (again
   *    keeping its receipt); re-adding it restores `verified` when proof exists.
   */
  registerCourseBatch(input: RegisterCourseBatchInput): CourseBatchProgress {
    if (!input || typeof input !== 'object') throw new Error('课程批次注册参数无效');
    const batchKey = requireText(input.batchKey, 'batchKey');
    const subject = requireText(input.subject, 'subject');
    const course = requireText(input.course, 'course');
    if (!Array.isArray(input.items)) throw new Error('items 必须是数组');
    const manifestJson = normalizeManifestJson(input);
    const items = normalizeRegisterItems(input.items);
    const timestamp = this.now().toISOString();
    const keysInInput = new Set(items.map((item) => item.itemKey));

    this.withTransaction(() => {
      const db = this.database();
      const existingBatch = db
        .prepare('SELECT batch_key FROM course_batches WHERE batch_key = ?')
        .get(batchKey) as Row | undefined;
      if (existingBatch) {
        db.prepare(
          `UPDATE course_batches
             SET subject = ?, course = ?, source_manifest_json = ?, updated_at = ?
           WHERE batch_key = ?`
        ).run(subject, course, manifestJson, timestamp, batchKey);
      } else {
        db.prepare(
          `INSERT INTO course_batches
             (batch_key, subject, course, source_manifest_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        ).run(batchKey, subject, course, manifestJson, timestamp, timestamp);
      }

      const existingRows = db
        .prepare('SELECT * FROM course_batch_items WHERE batch_key = ?')
        .all(batchKey) as Row[];
      const existingByKey = new Map<string, CourseBatchItem>();
      for (const row of existingRows) {
        const existing = rowToItem(row);
        existingByKey.set(existing.itemKey, existing);
      }

      const insertItem = db.prepare(
        `INSERT INTO course_batch_items
           (batch_key, item_key, order_index, title, source_url, local_path, source_hash,
            status, pack_id, note_rel_path, note_hash, write_operation_id, manifest_hash,
            source_changed, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, 0, ?)`
      );
      const updateItem = db.prepare(
        `UPDATE course_batch_items
            SET order_index = ?, title = ?, source_url = ?, local_path = ?, source_hash = ?,
                status = ?, pack_id = ?, source_changed = ?, updated_at = ?
          WHERE batch_key = ? AND item_key = ?`
      );

      for (const item of items) {
        const existing = existingByKey.get(item.itemKey);
        if (!existing) {
          insertItem.run(
            batchKey,
            item.itemKey,
            item.orderIndex,
            item.title,
            item.sourceUrl ?? null,
            item.localPath ?? null,
            item.sourceHash,
            item.status,
            item.packId ?? null,
            timestamp
          );
          continue;
        }

        const hadEvidence = hasVerificationProof(existing);
        const verifiedLike =
          existing.status === 'verified' || (existing.status === 'omitted' && hadEvidence);
        let sourceChanged = existing.sourceChanged;
        let sourceHash = existing.sourceHash;
        if (item.sourceHash !== null) {
          if (verifiedLike && sourceHash !== item.sourceHash) sourceChanged = true;
          sourceHash = item.sourceHash;
        }
        let status = existing.status;
        if (existing.status === 'omitted') {
          status = hadEvidence ? 'verified' : 'pending';
        }
        const sourceUrl = item.sourceUrl === undefined ? existing.sourceUrl : item.sourceUrl;
        const localPath = item.localPath === undefined ? existing.localPath : item.localPath;
        const packId = item.packId === undefined ? existing.packId : item.packId;

        updateItem.run(
          item.orderIndex,
          item.title,
          sourceUrl,
          localPath,
          sourceHash,
          status,
          packId,
          sourceChanged ? 1 : 0,
          timestamp,
          batchKey,
          item.itemKey
        );
      }

      const omitItem = db.prepare(
        `UPDATE course_batch_items
            SET status = 'omitted', updated_at = ?
          WHERE batch_key = ? AND item_key = ?`
      );
      for (const existing of existingByKey.values()) {
        if (keysInInput.has(existing.itemKey) || existing.status === 'omitted') continue;
        omitItem.run(timestamp, batchKey, existing.itemKey);
      }
    });

    const progress = this.getCourseBatchProgress(batchKey);
    if (!progress) throw new Error(`课程批次创建失败：${batchKey}`);
    return progress;
  }

  private transitionItem(
    input: MarkCourseBatchItemInput | CourseBatchItemRef,
    status: CourseBatchItemStatus
  ): CourseBatchItemResult {
    if (!input || typeof input !== 'object') {
      return { ok: false, error: '批次条目参数无效' };
    }
    const batchKey = typeof input.batchKey === 'string' ? input.batchKey.trim() : '';
    const itemKey = typeof input.itemKey === 'string' ? input.itemKey.trim() : '';
    if (!batchKey || !itemKey) {
      return { ok: false, error: 'batchKey 与 itemKey 不能为空' };
    }
    const row = this.getItemRow(batchKey, itemKey);
    if (!row) return { ok: false, error: `批次条目不存在：${batchKey}/${itemKey}` };
    const existing = rowToItem(row);
    const patch = input as MarkCourseBatchItemInput;
    const packId = patch.packId === undefined ? existing.packId : nullableText(patch.packId);
    const localPath =
      patch.localPath === undefined ? existing.localPath : nullableText(patch.localPath);
    const manifestHash =
      patch.manifestHash === undefined ? existing.manifestHash : nullableText(patch.manifestHash);
    const timestamp = this.now().toISOString();
    this.withTransaction(() => {
      this.database()
        .prepare(
          `UPDATE course_batch_items
              SET status = ?, pack_id = ?, local_path = ?, manifest_hash = ?, updated_at = ?
            WHERE batch_key = ? AND item_key = ?`
        )
        .run(status, packId, localPath, manifestHash, timestamp, batchKey, itemKey);
      this.touchBatch(batchKey, timestamp);
    });
    const updated = this.getItemRow(batchKey, itemKey);
    if (!updated) return { ok: false, error: `批次条目不存在：${batchKey}/${itemKey}` };
    return { ok: true, item: rowToItem(updated) };
  }

  markItemCaptured(input: MarkCourseBatchItemInput): CourseBatchItemResult {
    return this.transitionItem(input, 'captured');
  }

  markItemReady(input: MarkCourseBatchItemInput): CourseBatchItemResult {
    return this.transitionItem(input, 'ready');
  }

  markItemFailed(input: MarkCourseBatchItemInput): CourseBatchItemResult {
    return this.transitionItem(input, 'failed');
  }

  /**
   * Strict proof gate: marks an item `verified` only when `noteRelPath`,
   * `noteHash` (64-char SHA-256 hex) and `writeOperationId` are all present and
   * pass the optional external verifier. Failed checks never mutate the row.
   * Passing `manifestHash` records the re-verified manifest and clears
   * `sourceChanged`; omitting it preserves the prior change flag.
   */
  verifyBatchItemWrite(input: VerifyBatchItemWriteInput): CourseBatchItemResult {
    if (!input || typeof input !== 'object') {
      return { ok: false, error: '核证参数无效' };
    }
    const batchKey = typeof input.batchKey === 'string' ? input.batchKey.trim() : '';
    const itemKey = typeof input.itemKey === 'string' ? input.itemKey.trim() : '';
    if (!batchKey || !itemKey) {
      return { ok: false, error: 'batchKey 与 itemKey 不能为空' };
    }
    const existingRow = this.getItemRow(batchKey, itemKey);
    if (!existingRow) {
      return { ok: false, error: `批次条目不存在：${batchKey}/${itemKey}` };
    }
    const existing = rowToItem(existingRow);

    const noteRelPath = typeof input.noteRelPath === 'string' ? input.noteRelPath.trim() : '';
    if (!noteRelPath || noteRelPath.includes('\0')) {
      return { ok: false, error: '缺少 noteRelPath，拒绝标记为 verified' };
    }
    const rawNoteHash = typeof input.noteHash === 'string' ? input.noteHash.trim() : '';
    if (!SHA256_HEX.test(rawNoteHash)) {
      return { ok: false, error: 'noteHash 必须是非空 SHA-256 十六进制摘要，拒绝标记为 verified' };
    }
    const noteHash = rawNoteHash.toLowerCase();
    const writeOperationId =
      typeof input.writeOperationId === 'string' ? input.writeOperationId.trim() : '';
    if (!writeOperationId) {
      return { ok: false, error: '缺少 writeOperationId，拒绝标记为 verified' };
    }
    const manifestHash = nullableText(input.manifestHash);
    const proof: BatchWriteProof = {
      batchKey,
      itemKey,
      noteRelPath,
      noteHash,
      writeOperationId,
      manifestHash
    };
    if (this.verifyWriteProof) {
      let verdict: ReturnType<BatchWriteProofVerifier>;
      try {
        verdict = this.verifyWriteProof(proof);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, error: `写入证明复核异常：${message}` };
      }
      if (verdict === false) {
        return { ok: false, error: '写入证明复核未通过，拒绝标记为 verified' };
      }
      if (typeof verdict === 'object' && verdict !== null && !verdict.ok) {
        return {
          ok: false,
          error: verdict.error?.trim() || '写入证明复核未通过，拒绝标记为 verified'
        };
      }
    }

    const timestamp = this.now().toISOString();
    const nextManifestHash = manifestHash ?? existing.manifestHash;
    const nextSourceChanged = manifestHash !== null ? 0 : existing.sourceChanged ? 1 : 0;
    this.withTransaction(() => {
      this.database()
        .prepare(
          `UPDATE course_batch_items
              SET status = 'verified', note_rel_path = ?, note_hash = ?, write_operation_id = ?,
                  manifest_hash = ?, source_changed = ?, updated_at = ?
            WHERE batch_key = ? AND item_key = ?`
        )
        .run(
          noteRelPath,
          noteHash,
          writeOperationId,
          nextManifestHash,
          nextSourceChanged,
          timestamp,
          batchKey,
          itemKey
        );
      this.touchBatch(batchKey, timestamp);
    });
    const updated = this.getItemRow(batchKey, itemKey);
    if (!updated) return { ok: false, error: `批次条目不存在：${batchKey}/${itemKey}` };
    return { ok: true, item: rowToItem(updated) };
  }

  /**
   * Progress counters:
   *  - `expected` = all registered items (including omitted);
   *  - `missing` = items still `pending` (never captured);
   *  - `changed` = items flagged `sourceChanged` (any status);
   *  - `verifiedRatio` = verified / expected (0 when expected is 0).
   */
  getCourseBatchProgress(batchKey: string): CourseBatchProgress | null {
    const key = typeof batchKey === 'string' ? batchKey.trim() : '';
    if (!key) return null;
    const row = this.database()
      .prepare('SELECT * FROM course_batches WHERE batch_key = ?')
      .get(key) as Row | undefined;
    if (!row) return null;
    const itemRows = this.database()
      .prepare(
        `SELECT * FROM course_batch_items
          WHERE batch_key = ?
          ORDER BY order_index ASC, item_key ASC`
      )
      .all(key) as Row[];
    const items = itemRows.map(rowToItem);
    const counts = countBatchItems(items);
    const sourceManifestJson = String(row.source_manifest_json ?? '{}');
    return {
      batchKey: String(row.batch_key ?? ''),
      subject: String(row.subject ?? ''),
      course: String(row.course ?? ''),
      sourceManifestJson,
      sourceManifest: parseManifestJson(sourceManifestJson),
      createdAt: String(row.created_at ?? ''),
      updatedAt: String(row.updated_at ?? ''),
      ...counts,
      counts,
      items
    };
  }

  listCourseBatches(): CourseBatchSummary[] {
    const rows = this.database()
      .prepare('SELECT batch_key FROM course_batches ORDER BY updated_at DESC, batch_key ASC')
      .all() as Row[];
    const summaries: CourseBatchSummary[] = [];
    for (const row of rows) {
      const progress = this.getCourseBatchProgress(String(row.batch_key ?? ''));
      if (!progress) continue;
      summaries.push({
        batchKey: progress.batchKey,
        subject: progress.subject,
        course: progress.course,
        sourceManifestJson: progress.sourceManifestJson,
        sourceManifest: progress.sourceManifest,
        createdAt: progress.createdAt,
        updatedAt: progress.updatedAt,
        expected: progress.expected,
        captured: progress.captured,
        ready: progress.ready,
        distilled: progress.distilled,
        verified: progress.verified,
        changed: progress.changed,
        failed: progress.failed,
        omitted: progress.omitted,
        missing: progress.missing,
        verifiedRatio: progress.verifiedRatio,
        counts: progress.counts
      });
    }
    return summaries;
  }
}

/**
 * Pure course-level open-issue aggregator. Accepts a course's packs (in any
 * order) together with their `VpmStore` issue rows, keeps only `open` and
 * `reviewing` issues, attaches `lessonTitle` / `packId` / `anchorSeconds`, and
 * sorts by lesson order then lesson-timeline timestamp, then creation time and
 * id. Explicit `lessonOrder`/`orderIndex` wins; otherwise lesson titles are
 * ordered with the repo's zh-CN numeric collator so earlier lectures are never
 * dropped or buried behind later ones.
 */
export function aggregateCourseOpenIssues(
  input: readonly CoursePackIssueSource[] | { packs?: readonly CoursePackIssueSource[] }
): CourseOpenIssue[] {
  let rawSources: readonly CoursePackIssueSource[] = [];
  if (Array.isArray(input)) {
    rawSources = input as readonly CoursePackIssueSource[];
  } else if (input && typeof input === 'object' && 'packs' in input && Array.isArray(input.packs)) {
    rawSources = input.packs;
  }

  interface NormalizedSource {
    packId: string;
    lessonTitle: string;
    explicitOrder: number | null;
    issues: readonly IssueRow[];
  }

  const sources: NormalizedSource[] = rawSources
    .filter((source): source is CoursePackIssueSource => Boolean(source))
    .map((source) => {
      const nestedPack = asRecord(source.pack);
      const issues = Array.isArray(source.issues) ? source.issues : [];
      const firstIssue = issues.find((issue) => issue && typeof issue === 'object');
      const firstData = asRecord(firstIssue?.data);
      const dataSource = asRecord(firstData?.source);
      const packId =
        collapseText(source.packId) ||
        (typeof source.pack === 'string' ? collapseText(source.pack) : '') ||
        collapseText(nestedPack?.packId) ||
        collapseText(nestedPack?.pack) ||
        collapseText(firstIssue?.pack) ||
        collapseText(dataSource?.pack);
      const lessonTitle =
        collapseText(source.lessonTitle) ||
        collapseText(source.title) ||
        collapseText(nestedPack?.lessonTitle) ||
        collapseText(nestedPack?.title) ||
        packId ||
        '未命名讲次';
      const explicitOrder =
        toFiniteNumber(source.lessonOrder) ??
        toFiniteNumber(source.orderIndex) ??
        toFiniteNumber(source.order) ??
        toFiniteNumber(source.index) ??
        toFiniteNumber(nestedPack?.lessonOrder) ??
        toFiniteNumber(nestedPack?.orderIndex);
      return { packId, lessonTitle, explicitOrder, issues };
    });

  const lessonKeys = new Map<string, { lessonTitle: string; packId: string }>();
  for (const source of sources) {
    lessonKeys.set(`${source.lessonTitle}\u0000${source.packId}`, {
      lessonTitle: source.lessonTitle,
      packId: source.packId
    });
  }
  const sortedLessons = [...lessonKeys.values()].sort(
    (a, b) => collator.compare(a.lessonTitle, b.lessonTitle) || collator.compare(a.packId, b.packId)
  );
  const naturalRank = new Map<string, number>();
  sortedLessons.forEach((lesson, index) => {
    naturalRank.set(`${lesson.lessonTitle}\u0000${lesson.packId}`, index + 1);
  });

  const seen = new Set<string>();
  const aggregated: CourseOpenIssue[] = [];
  for (const source of sources) {
    const lessonKey = `${source.lessonTitle}\u0000${source.packId}`;
    const lessonOrder = source.explicitOrder ?? naturalRank.get(lessonKey) ?? sources.length + 1;
    for (const issue of source.issues) {
      if (!issue || typeof issue !== 'object') continue;
      const status = collapseText(issue.status).toLowerCase();
      if (status !== 'open' && status !== 'reviewing') continue;
      const data = asRecord(issue.data) ?? {};
      const anchorSeconds = issueAnchorSeconds(issue, data);
      const endSeconds = issueEndSeconds(issue, data);
      const issueId =
        collapseText(issue.id) || collapseText(data.id) || collapseText(data.issue_id);
      const summary =
        collapseText(issue.summary) || collapseText(data.summary) || collapseText(data.title);
      const dedupeId =
        issueId ||
        collapseText(data.content_hash) ||
        `${anchorSeconds}:${summary}:${toEpochSeconds(issue.created)}`;
      const dedupeKey = `${source.packId}\u0000${dedupeId}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const createdAt = toEpochSeconds(issue.created);
      const updatedAt = toEpochSeconds(issue.updated);
      aggregated.push({
        id: issueId,
        issueId,
        packId: source.packId,
        lessonTitle: source.lessonTitle,
        lessonOrder,
        status: status as OpenCourseIssueStatus,
        summary,
        category: collapseText(issue.category) || collapseText(data.category) || 'other',
        severity: collapseText(issue.severity) || collapseText(data.severity) || null,
        anchorSeconds,
        endSeconds,
        timestamp: anchorSeconds,
        createdAt,
        updatedAt,
        details: collapseText(issue.details) || collapseText(data.details),
        unresolvedReason:
          collapseText(issue.unresolved_reason) || collapseText(data.unresolved_reason),
        data
      });
    }
  }

  aggregated.sort(
    (a, b) =>
      a.lessonOrder - b.lessonOrder ||
      collator.compare(a.lessonTitle, b.lessonTitle) ||
      collator.compare(a.packId, b.packId) ||
      a.anchorSeconds - b.anchorSeconds ||
      a.createdAt - b.createdAt ||
      a.updatedAt - b.updatedAt ||
      collator.compare(a.id, b.id)
  );
  return aggregated;
}
