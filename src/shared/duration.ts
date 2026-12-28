/**
 * Single authoritative video-duration rule shared by VPM tools, task
 * summaries and capture pipelines.
 *
 * Only finite positive video-duration readings participate. Repeated
 * captures, audio chunks and companion cards must never have their durations
 * summed: the authoritative video length is the largest valid reading (the
 * most complete player report), rounded to milliseconds so pack manifests,
 * `get_frame_at`, evidence snapshots and task summaries all agree exactly.
 */
export function resolveAuthoritativeDurationSeconds(
  candidates: ReadonlyArray<unknown> | unknown
): number | null {
  const values: ReadonlyArray<unknown> = Array.isArray(candidates) ? candidates : [candidates];
  let best: number | null = null;
  for (const candidate of values) {
    if (typeof candidate !== 'number' || !Number.isFinite(candidate) || candidate <= 0) continue;
    if (best === null || candidate > best) best = candidate;
  }
  if (best === null) return null;
  return Math.round(best * 1000) / 1000;
}
