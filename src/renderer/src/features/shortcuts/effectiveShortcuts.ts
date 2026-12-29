import { useEffect, useState } from 'react';
import {
  resolveEffectiveShortcuts,
  type ShortcutCommandId,
  type ShortcutOverrides
} from '../../../../shared/shortcutRegistry';

export type EffectiveShortcutMap = Record<ShortcutCommandId, string | null>;

let currentOverrides: ShortcutOverrides = {};
let currentEffective: EffectiveShortcutMap = resolveEffectiveShortcuts(currentOverrides);
const listeners = new Set<() => void>();

function shallowEqualMap(a: EffectiveShortcutMap, b: EffectiveShortcutMap): boolean {
  for (const key of Object.keys(a) as ShortcutCommandId[]) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

export function setShortcutOverrides(overrides: ShortcutOverrides | undefined | null): void {
  const normalized = overrides && typeof overrides === 'object' ? { ...overrides } : {};
  const next = resolveEffectiveShortcuts(normalized);
  if (shallowEqualMap(currentEffective, next)) return;
  currentOverrides = normalized;
  currentEffective = next;
  for (const listener of listeners) listener();
}

export function getEffectiveShortcuts(): EffectiveShortcutMap {
  return currentEffective;
}

export function getShortcutOverrides(): ShortcutOverrides {
  return { ...currentOverrides };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useEffectiveShortcuts(): EffectiveShortcutMap {
  const [snapshot, setSnapshot] = useState<EffectiveShortcutMap>(() => getEffectiveShortcuts());
  useEffect(() => {
    setSnapshot(getEffectiveShortcuts());
    return subscribe(() => setSnapshot(getEffectiveShortcuts()));
  }, []);
  return snapshot;
}
