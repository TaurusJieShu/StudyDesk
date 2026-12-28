import type { LessonNoteSyncRefsPayload } from '../../../../shared/ipc';
import {
  scanDraftRecoveryRefsForCard,
  scanUndiscardedDraftRecoveries,
  type RecoveryRefScanResult,
  type DraftRecoveryOptions
} from '../../ui/lessonNoteSaveQueue';

const CARD_REF_PATTERN = /studydesk-card:([A-Za-z0-9_-]+)/g;

/**
 * Audit #06 P1-09: build one `lesson-note:sync-refs` payload per lesson from
 * every undiscarded crash-recovery draft. This runs from the always-mounted
 * workbench layer, so a cold start that goes straight to Tasks still protects
 * citations that only exist in `localStorage`.
 */
export type RecoveryRefSyncPayloadsResult =
  { ok: true; payloads: LessonNoteSyncRefsPayload[] } | { ok: false; error: string };

export function collectRecoveryRefSyncPayloadsResult(
  options: DraftRecoveryOptions = {}
): RecoveryRefSyncPayloadsResult {
  const scanned = scanUndiscardedDraftRecoveries(options);
  if (!scanned.ok) return scanned;
  const byLesson = new Map<string, { seq: number; refs: Map<string, string> }>();
  for (const record of scanned.records) {
    const lessonKey = record.lessonKey.trim();
    if (!lessonKey || !record.markdown.trim()) continue;
    const entry = byLesson.get(lessonKey) ?? { seq: 0, refs: new Map<string, string>() };
    entry.seq = Math.max(entry.seq, Number.isFinite(record.seq) ? record.seq : 0);
    const label = record.courseTitle.trim() || lessonKey || '崩溃恢复草稿（未保存）';
    const pattern = new RegExp(CARD_REF_PATTERN.source, 'g');
    let match: RegExpExecArray | null = null;
    while ((match = pattern.exec(record.markdown)) !== null) {
      const cardId = match[1];
      if (!cardId || entry.refs.has(cardId)) continue;
      entry.refs.set(cardId, label);
    }
    byLesson.set(lessonKey, entry);
  }
  return {
    ok: true,
    payloads: [...byLesson.entries()].map(([lessonKey, entry]) => ({
      lessonKey,
      clientSaveSeq: entry.seq,
      refs: [...entry.refs.entries()].map(([cardId, lessonLabel]) => ({ cardId, lessonLabel }))
    }))
  };
}

export function collectRecoveryRefSyncPayloads(
  options: DraftRecoveryOptions = {}
): LessonNoteSyncRefsPayload[] {
  const result = collectRecoveryRefSyncPayloadsResult(options);
  return result.ok ? result.payloads : [];
}

/** Refs attached to a frame-delete request so the first-frame race is closed. */
export function recoveryRefsForFrameDelete(
  cardId: string,
  options: DraftRecoveryOptions = {}
): RecoveryRefScanResult {
  return scanDraftRecoveryRefsForCard(cardId, options);
}
