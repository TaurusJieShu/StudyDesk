import type { BatchDeleteTaskFramesResult } from '../shared/taskInspector';

export const MAX_BATCH_DELETE_FRAMES = 1000;

export interface NormalizedBatchTaskDeleteFrameRequest {
  taskId: string;
  cardIds: string[];
  activeNoteRefs: Array<{ cardId: string; lessonLabel: string }>;
  recoveryRefsOk: boolean;
}

function normalizeBatchActiveNoteRefs(
  raw: unknown
): Array<{ cardId: string; lessonLabel: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ cardId: string; lessonLabel: string }> = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const cardId = typeof record.cardId === 'string' ? record.cardId.trim() : '';
    const lessonLabel =
      typeof record.lessonLabel === 'string' && record.lessonLabel.trim()
        ? record.lessonLabel.trim().slice(0, 120)
        : '未保存草稿';
    if (cardId) out.push({ cardId, lessonLabel });
  }
  return out;
}

export function normalizeBatchTaskDeleteFrameRequest(
  rawPayload: unknown
): NormalizedBatchTaskDeleteFrameRequest {
  const record =
    rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
      ? (rawPayload as Record<string, unknown>)
      : {};
  const taskId = typeof record.taskId === 'string' ? record.taskId.trim() : '';
  const rawIds = Array.isArray(record.cardIds) ? record.cardIds : [];
  const seen = new Set<string>();
  const cardIds: string[] = [];
  for (const entry of rawIds) {
    if (typeof entry !== 'string') continue;
    const id = entry.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    cardIds.push(id);
    if (cardIds.length >= MAX_BATCH_DELETE_FRAMES) break;
  }
  return {
    taskId,
    cardIds,
    activeNoteRefs: normalizeBatchActiveNoteRefs(record.activeNoteRefs),
    recoveryRefsOk: record.recoveryRefsOk === true
  };
}

export function defaultYieldEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

/**
 * C02: deletes frames one by one with full per-frame guards inside `deleteOne`,
 * yielding the event loop between frames so the main process never stalls.
 * Never emits `cards:changed` or broadcasts `AppState` per frame — the caller
 * performs ONE refresh + ONE broadcast after this promise resolves.
 */
export async function runBatchTaskFrameDeletion(input: {
  taskId: string;
  cardIds: string[];
  initialRemainingFrames: number;
  deleteOne: (
    cardId: string
  ) => Promise<{ ok: boolean; remainingFrames?: number; error?: string }>;
  yieldTurn?: () => Promise<void>;
}): Promise<BatchDeleteTaskFramesResult> {
  const taskId = input.taskId.trim();
  const yieldTurn = input.yieldTurn ?? defaultYieldEventLoop;
  const results: BatchDeleteTaskFramesResult['results'] = [];
  const deletedCardIds: string[] = [];
  const failedCardIds: string[] = [];
  let okCount = 0;
  let failCount = 0;
  let lastError: string | undefined;
  let remainingFrames = input.initialRemainingFrames;

  for (let index = 0; index < input.cardIds.length; index += 1) {
    if (index > 0) await yieldTurn();
    const cardId = input.cardIds[index]!;
    try {
      const result = await input.deleteOne(cardId);
      if (result.ok) {
        okCount += 1;
        deletedCardIds.push(cardId);
        if (typeof result.remainingFrames === 'number' && Number.isFinite(result.remainingFrames)) {
          remainingFrames = result.remainingFrames;
        } else {
          remainingFrames = Math.max(0, remainingFrames - 1);
        }
        results.push({ cardId, ok: true, remainingFrames });
      } else {
        failCount += 1;
        failedCardIds.push(cardId);
        lastError = result.error || '移除画面失败';
        results.push({ cardId, ok: false, error: lastError, remainingFrames });
      }
    } catch (error) {
      failCount += 1;
      failedCardIds.push(cardId);
      lastError = error instanceof Error ? error.message : String(error);
      results.push({ cardId, ok: false, error: lastError, remainingFrames });
    }
  }

  return {
    ok: failCount === 0,
    taskId,
    okCount,
    failCount,
    deletedCardIds,
    failedCardIds,
    remainingFrames,
    results,
    ...(lastError ? { lastError } : {})
  };
}

/**
 * Complete coalesced batch-delete cycle: runs `runBatchTaskFrameDeletion` and,
 * IF at least one frame was deleted, invokes `refreshOnce` exactly ONE time
 * (reload cards + broadcast cards + one full state broadcast by the caller).
 */
export async function runCoalescedFrameBatchDeletion(input: {
  taskId: string;
  cardIds: string[];
  initialRemainingFrames: number;
  deleteOne: (
    cardId: string
  ) => Promise<{ ok: boolean; remainingFrames?: number; error?: string }>;
  refreshOnce: () => void;
  yieldTurn?: () => Promise<void>;
}): Promise<BatchDeleteTaskFramesResult> {
  const summary = await runBatchTaskFrameDeletion({
    taskId: input.taskId,
    cardIds: input.cardIds,
    initialRemainingFrames: input.initialRemainingFrames,
    deleteOne: input.deleteOne,
    ...(input.yieldTurn ? { yieldTurn: input.yieldTurn } : {})
  });
  if (summary.okCount > 0) input.refreshOnce();
  return summary;
}
