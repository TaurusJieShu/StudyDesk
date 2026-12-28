/**
 * Three-way field-level merge for concurrent settings editors (main Settings page
 * vs quick strategy modal in main window or detached module windows).
 *
 * - `base`: values both sides started editing from (last known saved snapshot).
 * - `draft`: caller's current form values.
 * - `fresh`: latest settings re-read from the main process right before saving.
 *
 * Fields not edited locally take `fresh` and are omitted from the patch (so an
 * external `defaultIntervalSeconds` change is never overwritten by a stale form).
 * Fields edited on both sides to different values are reported in `conflicts` and
 * resolved to `fresh` without overwriting the other window's saved value.
 */
export interface FieldMergeResult<T extends object> {
  patch: Partial<T>;
  conflicts: Array<keyof T>;
  nextLocal: T;
}

function valuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length && left.every((item, index) => valuesEqual(item, right[index]))
    );
  }
  if (left && right && typeof left === 'object' && typeof right === 'object') {
    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    const leftKeys = Object.keys(leftRecord);
    const rightKeys = Object.keys(rightRecord);
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every((key) => valuesEqual(leftRecord[key], rightRecord[key]))
    );
  }
  return false;
}

export function mergeSettingsFields<T extends object>(
  draft: T,
  base: T,
  fresh: T
): FieldMergeResult<T> {
  const patch: Partial<T> = {};
  const conflicts: Array<keyof T> = [];
  const nextLocal = { ...draft };
  for (const key of Object.keys(base) as Array<keyof T>) {
    const locallyDirty = !valuesEqual(draft[key], base[key]);
    const remotelyDirty = !valuesEqual(fresh[key], base[key]);
    if (!locallyDirty) {
      nextLocal[key] = fresh[key];
      continue;
    }
    if (!remotelyDirty || valuesEqual(draft[key], fresh[key])) {
      if (!valuesEqual(draft[key], fresh[key])) patch[key] = draft[key];
      continue;
    }
    conflicts.push(key);
    nextLocal[key] = fresh[key];
  }
  return { patch, conflicts, nextLocal };
}
