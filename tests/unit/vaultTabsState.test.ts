import { describe, expect, it } from 'vitest';
import {
  createVaultTabsState,
  vaultTabsReducer as reduce
} from '../../src/renderer/src/modules/vault/vaultTabsState';

describe('vault tab state', () => {
  it('keeps identity and history across file and directory moves with boundary checks', () => {
    let s = reduce(createVaultTabsState(), { type: 'openTab', relPath: 'notes/a.md', body: 'a' });
    const id = s.activeTabId!;
    s = reduce(s, { type: 'openTab', relPath: 'notes2/b.md' });
    s = reduce(s, {
      type: 'applyExternalRelPathMove',
      oldRelPath: 'notes',
      newRelPath: 'archive',
      isDirectory: true
    });
    expect(s.tabs.map((t) => t.relPath)).toEqual(['archive/a.md', 'notes2/b.md']);
    expect(s.tabs[0]?.tabId).toBe(id);
    s = reduce(s, {
      type: 'applyExternalRelPathMove',
      oldRelPath: 'archive/a.md',
      newRelPath: 'archive/c.md',
      isDirectory: false
    });
    expect(s.tabs[0]?.title).toBe('c');
    expect(s.history[0]).toBe('archive/c.md');
    s = reduce(s, { type: 'goBack' });
    expect(s.activeTabId).toBe(id);
    s = reduce(s, { type: 'goForward' });
    expect(s.activeTabId).not.toBe(id);
    s = reduce(s, { type: 'goBack' });
    s = reduce(s, { type: 'openTab', relPath: 'new.md' });
    expect(s.history).toEqual(['archive/c.md', 'new.md']);
  });
  it('blocks dirty close and capacity, evicts least recently used clean tabs', () => {
    let s = reduce(createVaultTabsState(2), { type: 'openTab', relPath: 'a.md' });
    const a = s.activeTabId!;
    s = reduce(s, { type: 'updateTabDraft', tabId: a, body: 'draft' });
    s = reduce(s, { type: 'closeTab', tabId: a });
    expect(s.tabs).toHaveLength(1);
    expect(s.notice).toBeTruthy();
    s = reduce(s, { type: 'openTab', relPath: 'b.md' });
    const b = s.activeTabId!;
    s = reduce(s, { type: 'openTab', relPath: 'c.md' });
    expect(s.tabs.map((t) => t.relPath)).toEqual(['a.md', 'c.md']);
    s = reduce(s, { type: 'updateTabDraft', tabId: s.activeTabId!, body: 'dirty' });
    s = reduce(s, { type: 'openTab', relPath: 'd.md' });
    expect(s.notice).toBeTruthy();
    expect(s.tabs).toHaveLength(2);
    s = reduce(s, {
      type: 'markTabSaved',
      tabId: a,
      sha256: 'hash',
      mtimeMs: 5,
      savedBody: 'draft'
    });
    expect(s.tabs[0]?.dirty).toBe(false);
    expect(s.tabs.some((t) => t.tabId === b)).toBe(false);
    s = reduce(s, { type: 'reorderTabs', fromId: a, toId: s.activeTabId! });
    expect(s.tabs[1]?.tabId).toBe(a);
    s = reduce(s, { type: 'setTabViewMode', tabId: a, viewMode: 'source' });
    s = reduce(s, { type: 'markTabMissing', relPath: 'a.md' });
    expect(s.tabs[1]).toMatchObject({ missing: true, viewMode: 'source' });
  });
  it('does not evict protected clean tabs', () => {
    let s = reduce(createVaultTabsState(2), { type: 'openTab', relPath: 'a.md' });
    const a = s.activeTabId!;
    s = reduce(s, { type: 'openTab', relPath: 'b.md' });
    const b = s.activeTabId!;
    s = reduce(s, { type: 'openTab', relPath: 'c.md', protectedTabIds: [a] });
    expect(s.tabs.map((t) => t.relPath)).toEqual(['a.md', 'c.md']);
    s = reduce(s, { type: 'openTab', relPath: 'd.md', protectedTabIds: [a, s.activeTabId!] });
    expect(s.tabs.map((t) => t.relPath)).toEqual(['a.md', 'c.md']);
    expect(s.notice).toBeTruthy();
    expect(s.tabs.some((t) => t.tabId === b)).toBe(false);
  });
  it('preserves newer draft when an older save completes', () => {
    let s = reduce(createVaultTabsState(), { type: 'openTab', relPath: 'a.md' });
    const tabId = s.activeTabId!;
    s = reduce(s, { type: 'updateTabDraft', tabId, body: 'new' });
    s = reduce(s, { type: 'markTabSaved', tabId, savedBody: 'old', sha256: '1', mtimeMs: 1 });
    expect(s.tabs[0]).toMatchObject({ body: 'new', savedBody: 'old', dirty: true });
  });
});
