export type RecentNote = { relPath: string; title: string };
export type RecentNotesStorage = Pick<Storage, 'getItem' | 'setItem'>;

const LIMIT = 12;
const storageKey = (vaultPath: string): string =>
  `vault.recentNotes:${encodeURIComponent(vaultPath)}`;

function uniqueNotes(notes: RecentNote[]): RecentNote[] {
  const seen = new Set<string>();
  return notes
    .filter((note) => {
      if (seen.has(note.relPath)) return false;
      seen.add(note.relPath);
      return true;
    })
    .slice(0, LIMIT);
}

function read(storage: RecentNotesStorage, vaultPath: string): RecentNote[] {
  const raw = storage.getItem(storageKey(vaultPath));
  if (!raw) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  return uniqueNotes(
    parsed
      .filter(
        (item): item is RecentNote =>
          item !== null &&
          typeof item === 'object' &&
          typeof item.relPath === 'string' &&
          item.relPath.length > 0 &&
          typeof item.title === 'string'
      )
      .map(({ relPath, title }) => ({ relPath, title }))
  );
}

export function loadRecentNotes(
  storage: RecentNotesStorage | null | undefined,
  vaultPath: string
): RecentNote[] {
  try {
    return storage ? read(storage, vaultPath) : [];
  } catch {
    return [];
  }
}

function update(
  storage: RecentNotesStorage | null | undefined,
  vaultPath: string,
  transform: (notes: RecentNote[]) => RecentNote[]
): RecentNote[] {
  try {
    if (!storage) return [];
    const result = uniqueNotes(transform(read(storage, vaultPath)));
    storage.setItem(storageKey(vaultPath), JSON.stringify(result));
    return result;
  } catch {
    return [];
  }
}

export function recordRecentNote(
  storage: RecentNotesStorage | null | undefined,
  vaultPath: string,
  note: RecentNote
): RecentNote[] {
  if (!note.relPath) return loadRecentNotes(storage, vaultPath);
  return update(storage, vaultPath, (notes) => [note, ...notes]);
}

function matches(path: string, target: string, isDirectory: boolean): boolean {
  return path === target || (isDirectory && target !== '' && path.startsWith(`${target}/`));
}

export function renameRecentNote(
  storage: RecentNotesStorage | null | undefined,
  vaultPath: string,
  oldRelPath: string,
  newRelPath: string,
  isDirectory: boolean
): RecentNote[] {
  if (!oldRelPath || !newRelPath) return loadRecentNotes(storage, vaultPath);
  return update(storage, vaultPath, (notes) =>
    notes.map((note) =>
      matches(note.relPath, oldRelPath, isDirectory)
        ? { ...note, relPath: newRelPath + note.relPath.slice(oldRelPath.length) }
        : note
    )
  );
}

export function removeRecentNote(
  storage: RecentNotesStorage | null | undefined,
  vaultPath: string,
  relPath: string,
  isDirectory: boolean
): RecentNote[] {
  if (!relPath) return loadRecentNotes(storage, vaultPath);
  return update(storage, vaultPath, (notes) =>
    notes.filter((note) => !matches(note.relPath, relPath, isDirectory))
  );
}

export function pruneMissingRecentNotes(
  list: RecentNote[],
  existingRelPaths: ReadonlySet<string> | readonly string[]
): RecentNote[] {
  const existing = new Set(existingRelPaths);
  return list.filter((note) => existing.has(note.relPath));
}
