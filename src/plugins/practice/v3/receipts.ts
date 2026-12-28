import type { DatabaseSync } from 'node:sqlite';
import {
  PRACTICE_V3_RECEIPT_RETENTION_DAYS,
  PracticeV3ErrorCode
} from '../../../shared/practiceV3Contract';
import { canonicalJson, practiceV3Error, sha256Hex, type Row } from './domain';

export const RECEIPT_MAX_SUMMARY_BYTES = 16 * 1024;
export const RECEIPT_RETENTION_MS = PRACTICE_V3_RECEIPT_RETENTION_DAYS * 86_400_000;

export interface PracticeV3ReceiptLookup {
  hit: boolean;
  summary: Record<string, unknown> | null;
}

/**
 * Request hash covers kind + target ID + expectedVersion + the complete
 * canonicalized payload. Keying on kind + operationId (PK) makes a reused
 * operationId with a different payload fail with OPERATION_REUSED.
 */
export function computeReceiptRequestHash(input: {
  kind: string;
  targetId?: string | null;
  expectedVersion?: number | string | null;
  payload: unknown;
}): string {
  return sha256Hex(
    canonicalJson({
      kind: input.kind,
      targetId: input.targetId ?? null,
      expectedVersion: input.expectedVersion ?? null,
      payload: input.payload
    })
  );
}

export function checkOperationReceipt(
  db: DatabaseSync,
  kind: string,
  operationId: string,
  requestHash: string
): PracticeV3ReceiptLookup {
  const row = db
    .prepare(
      `SELECT request_hash, summary_json
       FROM practice_v3_op_receipts
       WHERE kind = ? AND operation_id = ?`
    )
    .get(kind, operationId) as Row | undefined;
  if (!row) return { hit: false, summary: null };
  if (String(row.request_hash ?? '') !== requestHash) {
    throw practiceV3Error(
      PracticeV3ErrorCode.OPERATION_REUSED,
      `operationId ${operationId} was already used with a different payload for ${kind}`,
      { kind, operationId }
    );
  }
  let summary: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(String(row.summary_json ?? '{}'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      summary = parsed as Record<string, unknown>;
    }
  } catch {
    summary = {};
  }
  return { hit: true, summary };
}

export function cleanupExpiredReceipts(db: DatabaseSync, now: Date): number {
  const cutoff = new Date(now.getTime() - RECEIPT_RETENTION_MS).toISOString();
  const result = db.prepare('DELETE FROM practice_v3_op_receipts WHERE created_at < ?').run(cutoff);
  return Number(result.changes);
}

/** Stores only business IDs and counts — never a full response payload. */
export function saveOperationReceipt(
  db: DatabaseSync,
  input: {
    kind: string;
    operationId: string;
    requestHash: string;
    summary: Record<string, unknown>;
    now: Date;
  }
): void {
  const summaryJson = JSON.stringify(input.summary);
  if (Buffer.byteLength(summaryJson, 'utf8') > RECEIPT_MAX_SUMMARY_BYTES) {
    throw practiceV3Error(
      PracticeV3ErrorCode.LIMIT_EXCEEDED,
      'operation receipt summary exceeds the lightweight limit'
    );
  }
  cleanupExpiredReceipts(db, input.now);
  db.prepare(
    `INSERT INTO practice_v3_op_receipts (kind, operation_id, request_hash, summary_json, created_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(input.kind, input.operationId, input.requestHash, summaryJson, input.now.toISOString());
}
