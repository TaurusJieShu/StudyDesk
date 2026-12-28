/**
 * Per-card monotonic transcription generation fence (Astra R1 P1-3).
 *
 * Coordinates asynchronous background extension transcription, manual task
 * `runOfflineAsr`, and single-card `retryCardTranscribe` so an older in-flight
 * attempt (whether it fails or finishes late) can never overwrite a newer
 * transcription's status, text, or chunk rows.
 */
const latestCardTranscribeGeneration = new Map<string, number>();

export function beginCardTranscribe(cardId: string): number {
  const id = typeof cardId === 'string' ? cardId.trim() : '';
  if (!id) return 0;
  const next = (latestCardTranscribeGeneration.get(id) ?? 0) + 1;
  latestCardTranscribeGeneration.set(id, next);
  return next;
}

export function isCurrentCardTranscribe(cardId: string, generation: number): boolean {
  const id = typeof cardId === 'string' ? cardId.trim() : '';
  if (!id || generation <= 0) return true;
  return latestCardTranscribeGeneration.get(id) === generation;
}

export function currentCardTranscribeGeneration(cardId: string): number {
  const id = typeof cardId === 'string' ? cardId.trim() : '';
  if (!id) return 0;
  return latestCardTranscribeGeneration.get(id) ?? 0;
}

/** Test helper: clears in-process generation counters between isolated suites. */
export function resetCardTranscribeFences(): void {
  latestCardTranscribeGeneration.clear();
}
