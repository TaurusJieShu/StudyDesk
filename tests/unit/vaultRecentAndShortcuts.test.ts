import { describe, expect, it } from 'vitest';
import {
  loadRecentNotes,
  recordRecentNote,
  renameRecentNote,
  removeRecentNote,
  pruneMissingRecentNotes,
  type RecentNotesStorage
} from '../../src/renderer/src/modules/vault/vaultRecentNotes';
import { matchVaultWorkspaceShortcut } from '../../src/renderer/src/modules/vault/vaultShortcuts';

function memoryStorage(): RecentNotesStorage {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    }
  };
}
const note = (relPath: string, title = relPath) => ({ relPath, title });

describe('recent vault notes', () => {
  it('isolates vaults, deduplicates and keeps the latest 12', () => {
    const storage = memoryStorage();
    for (let i = 0; i < 13; i++) recordRecentNote(storage, '/a', note(`${i}.md`));
    recordRecentNote(storage, '/b', note('other.md'));
    expect(loadRecentNotes(storage, '/a')).toHaveLength(12);
    expect(loadRecentNotes(storage, '/a').at(-1)).toEqual(note('1.md'));
    expect(recordRecentNote(storage, '/a', note('1.md', 'new'))[0]).toEqual(note('1.md', 'new'));
    expect(loadRecentNotes(storage, '/a').filter((n) => n.relPath === '1.md')).toHaveLength(1);
    expect(loadRecentNotes(storage, '/b')).toEqual([note('other.md')]);
    expect(loadRecentNotes(storage, '/a/')).toEqual([]);
  });
  it('renames exact files and directory descendants without matching sibling prefixes, deduplicating collisions', () => {
    const storage = memoryStorage();
    for (const path of ['folder/a.md', 'folder/sub/b.md', 'folder2/c.md', 'target/a.md'])
      recordRecentNote(storage, 'v', note(path));
    renameRecentNote(storage, 'v', 'folder', 'target', true);
    expect(loadRecentNotes(storage, 'v').map((n) => n.relPath)).toEqual([
      'target/a.md',
      'folder2/c.md',
      'target/sub/b.md'
    ]);
    renameRecentNote(storage, 'v', 'target/sub/b.md', 'new.md', false);
    expect(loadRecentNotes(storage, 'v').at(-1)).toEqual(note('new.md', 'folder/sub/b.md'));
  });
  it('removes exact files or directory descendants and prunes missing paths', () => {
    const storage = memoryStorage();
    for (const path of ['dir/a', 'dir/sub/b', 'dir2/c']) recordRecentNote(storage, 'v', note(path));
    removeRecentNote(storage, 'v', 'dir/a', false);
    expect(loadRecentNotes(storage, 'v').map((n) => n.relPath)).toEqual(['dir2/c', 'dir/sub/b']);
    removeRecentNote(storage, 'v', 'dir', true);
    expect(pruneMissingRecentNotes(loadRecentNotes(storage, 'v'), new Set(['dir2/c']))).toEqual([
      note('dir2/c')
    ]);
    expect(pruneMissingRecentNotes(loadRecentNotes(storage, 'v'), [])).toEqual([]);
  });
  it('safely handles missing, corrupt, invalid and throwing storage', () => {
    expect(loadRecentNotes(undefined, 'v')).toEqual([]);
    expect(recordRecentNote(null, 'v', note('a'))).toEqual([]);
    const storage = memoryStorage();
    storage.setItem('vault.recentNotes:v', '{bad');
    expect(loadRecentNotes(storage, 'v')).toEqual([]);
    expect(recordRecentNote(storage, 'v', note('a'))).toEqual([]);
    storage.setItem(
      'vault.recentNotes:v',
      JSON.stringify([null, {}, note('ok'), note('ok'), { relPath: '', title: 'x' }])
    );
    expect(loadRecentNotes(storage, 'v')).toEqual([note('ok')]);
    const brokenRead: RecentNotesStorage = {
      getItem: () => {
        throw Error();
      },
      setItem: () => {
        throw Error();
      }
    };
    const brokenWrite: RecentNotesStorage = {
      getItem: () => null,
      setItem: () => {
        throw Error();
      }
    };
    expect(loadRecentNotes(brokenRead, 'v')).toEqual([]);
    expect(recordRecentNote(brokenRead, 'v', note('a'))).toEqual([]);
    expect(renameRecentNote(brokenWrite, 'v', 'a', 'b', false)).toEqual([]);
    expect(removeRecentNote(brokenWrite, 'v', 'a', false)).toEqual([]);
  });
});

const context = {
  hasActiveTab: true,
  isComposing: false,
  isEditingText: false,
  platform: 'darwin' as const
};
const event = (key: string, modifiers: Partial<KeyboardEvent> = {}) => ({
  key,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...modifiers
});
describe('vault shortcuts', () => {
  it.each(['darwin', 'other'] as const)('matches shortcuts on %s', (platform) => {
    const mod = platform === 'darwin' ? { metaKey: true } : { ctrlKey: true };
    const ctx = { ...context, platform };
    for (const [key, action] of [
      ['w', 'close_tab'],
      ['n', 'new_note'],
      ['\\', 'toggle_tree'],
      ['[', 'history_back'],
      [']', 'history_forward']
    ] as const)
      expect(matchVaultWorkspaceShortcut(event(key, mod), ctx)).toBe(action);
    expect(matchVaultWorkspaceShortcut(event('O', { ...mod, shiftKey: true }), ctx)).toBe(
      'toggle_outline'
    );
    expect(matchVaultWorkspaceShortcut(event('ArrowLeft', { altKey: true }), ctx)).toBe(
      'history_back'
    );
    expect(matchVaultWorkspaceShortcut(event('ArrowRight', { altKey: true }), ctx)).toBe(
      'history_forward'
    );
    expect(
      matchVaultWorkspaceShortcut(event('w', mod), { ...ctx, hasActiveTab: false })
    ).toBeNull();
    expect(matchVaultWorkspaceShortcut(event('n', mod), { ...ctx, isEditingText: true })).toBe(
      'new_note'
    );
  });
  it('isolates IME, text input, wrong and extra modifiers', () => {
    expect(
      matchVaultWorkspaceShortcut(event('n', { metaKey: true }), { ...context, isComposing: true })
    ).toBeNull();
    expect(
      matchVaultWorkspaceShortcut(event('n', { metaKey: true, keyCode: 229 }), context)
    ).toBeNull();
    expect(
      matchVaultWorkspaceShortcut(event('n', { metaKey: true, isComposing: true }), context)
    ).toBeNull();
    expect(matchVaultWorkspaceShortcut(event('n'), { ...context, isEditingText: true })).toBeNull();
    expect(matchVaultWorkspaceShortcut(event('w', { ctrlKey: true }), context)).toBeNull();
    expect(
      matchVaultWorkspaceShortcut(event('n', { metaKey: true, altKey: true }), context)
    ).toBeNull();
    expect(
      matchVaultWorkspaceShortcut(event('w', { metaKey: true, shiftKey: true }), context)
    ).toBeNull();
    expect(
      matchVaultWorkspaceShortcut(event('ArrowLeft', { altKey: true, shiftKey: true }), context)
    ).toBeNull();
  });
});
