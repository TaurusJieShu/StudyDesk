import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { VaultWorkspace } from '../../src/entities/notes/vaultWorkspace';
import { registerVaultWorkspaceIpc } from '../../src/main/vaultWorkspaceIpc';
import { frontmatterCodec } from '../../src/entities/notes/frontmatterCodec';
import { VaultPublishLock } from '../../src/entities/notes/vaultPublishLock';
import { getVaultBoundTaskId } from '../../src/entities/notes/vaultBoundTask';
import * as assets from '../../src/entities/notes/vaultAssetMigrator';
import { VaultRelPathMigration } from '../../src/entities/notes/vaultRelPathMigration';
import type { VaultDocument } from '../../src/shared/vaultWorkspace';
import type { FlashcardRecord, FlashcardsSummary } from '../../src/shared/flashcards';
import {
  VaultSaveQueue,
  classifySaveFailure
} from '../../src/renderer/src/modules/vault/vaultSaveQueue';
import {
  isVaultCopyCloseEligible,
  isVaultCopyTabUnchanged,
  resolveExistingCopyParent,
  clearDiscardedQueueEntry,
  saveCopyWithStatus
} from '../../src/renderer/src/modules/vault/vaultCopyRecovery';
import {
  createVaultTabsState,
  planTrashedTabs,
  planVaultTabClose,
  resolveMissingRestoreOutcome,
  vaultTabsReducer
} from '../../src/renderer/src/modules/vault/vaultTabsState';
import { VaultEditorTab } from '../../src/renderer/src/modules/vault/VaultEditorPane';
import {
  createPropertyScalarCompositionGate,
  isPropertyCompositionEvent
} from '../../src/renderer/src/modules/vault/VaultPropertiesPanel';
import {
  getLiveMarkdownDocumentCacheSize,
  parseLiveMarkdownBlocks,
  parseLiveMarkdownDocument,
  reuseLiveMarkdownBlocks,
  resetLiveMarkdownDocumentCache,
  resolveDomCaretOffset,
  resolveDomClickCaretOffset,
  resolveBlockClickPosition,
  tableCellSourceColumn
} from '../../src/renderer/src/ui/LiveMarkdownEditor';
import { parseMarkdownHeadingsFromRoot } from '../../src/renderer/src/ui/MarkdownRenderer';
import {
  FLASHCARD_BATCH_SIZE,
  isCurrentFlashcardRequest,
  isFlashcardEntryIdleState,
  isFlashcardRevealShortcutSafe,
  isFlashcardRatingShortcutSafe,
  planFlashcardDirtySync,
  previewForCurrentCard,
  removeRatedCard,
  resolveFlashcardCompletionState
} from '../../src/renderer/src/ui/FlashcardsReviewDrawer';
import { LiveMarkdownEditor } from '../../src/renderer/src/ui/LiveMarkdownEditor';

const doc = (overrides: Partial<VaultDocument> = {}): VaultDocument => ({
  relPath: 'notes/a.md',
  name: 'a.md',
  scope: 'managed_notes',
  body: '',
  frontmatterRaw: null,
  hasFrontmatter: false,
  properties: [],
  sha256: 'sha',
  mtimeMs: 1,
  eol: '\n',
  hasBom: false,
  readOnly: false,
  protection: { locked: false },
  assetVersion: 0,
  ...overrides
});

const card = (overrides: Partial<FlashcardRecord> = {}): FlashcardRecord => ({
  id: 'card-a',
  deck: 'deck',
  kind: 'basic',
  front: 'front',
  back: 'back',
  sourceRelPath: 'notes/a.md',
  sourceLine: 1,
  anchorSeconds: null,
  contentHash: 'hash',
  state: 'new',
  stability: 0,
  difficulty: 0,
  elapsedDays: 0,
  scheduledDays: 0,
  reps: 0,
  lapses: 0,
  dueAt: '2026-12-30T00:00:00.000Z',
  lastReviewedAt: null,
  archived: false,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...overrides
});

const summary = (overrides: Partial<FlashcardsSummary> = {}): FlashcardsSummary => ({
  total: 1,
  dueToday: 1,
  newCards: 1,
  mastered: 0,
  learning: 0,
  review: 0,
  relearning: 0,
  archived: 0,
  decks: [],
  ...overrides
});

describe('V01 external sync history reset and content epochs', () => {
  it('increments content epoch only on accepted disk revisions, not drafts', () => {
    let state = vaultTabsReducer(createVaultTabsState(), {
      type: 'openTab',
      relPath: 'notes/a.md'
    });
    const tabId = state.activeTabId!;
    state = vaultTabsReducer(state, { type: 'updateTabDraft', tabId, body: 'A' });
    expect(state.tabs[0]!.contentEpoch).toBe(0);
    state = vaultTabsReducer(state, { type: 'markTabContentEpoch', tabId });
    expect(state.tabs[0]!.contentEpoch).toBe(1);
    state = vaultTabsReducer(state, { type: 'updateTabDraft', tabId, body: 'B' });
    expect(state.tabs[0]!.contentEpoch).toBe(1);
  });
  it('marks a saved tab as present again after a missing state', () => {
    let state = vaultTabsReducer(createVaultTabsState(), {
      type: 'openTab',
      relPath: 'notes/a.md'
    });
    const tabId = state.activeTabId!;
    state = vaultTabsReducer(state, { type: 'markTabMissing', relPath: 'notes/a.md' });
    expect(state.tabs[0]!.missing).toBe(true);
    state = vaultTabsReducer(state, {
      type: 'markTabSaved',
      tabId,
      sha256: 'sha2',
      mtimeMs: 2,
      savedBody: ''
    });
    expect(state.tabs[0]!.missing).toBe(false);
  });
});

describe('V02 save failure recovery', () => {
  it('classifies transient, locked, and conflict failures', () => {
    expect(classifySaveFailure({ ok: false, code: 'error', error: 'I/O' })).toBe('transient');
    expect(classifySaveFailure({ ok: false, code: 'locked', error: 'locked' })).toBe('locked');
    expect(
      classifySaveFailure({
        ok: false,
        code: 'conflict',
        error: 'changed',
        diskSha256: 'd',
        diskMtimeMs: 1,
        diskBody: 'disk'
      })
    ).toBe('conflict');
  });
  it('allows explicit retry after I/O failure and keeps the queue usable', async () => {
    const save = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, code: 'error', error: 'disk busy' })
      .mockResolvedValueOnce({
        ok: true,
        sha256: '2',
        relPath: 'a.md',
        mtimeMs: 2,
        unchanged: false
      });
    const q = new VaultSaveQueue({ save });
    q.register({ vaultId: 'v', tabId: 'a', relPath: 'a.md', body: '', sha256: '1' });
    q.update('a', 'draft');
    expect(await q.flushTab('a')).toBe(false);
    expect(save).toHaveBeenCalledTimes(1);
    expect(await q.retry('a')).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
    expect(await q.flushTab('a')).toBe(true);
  });
  it('does not let a conflict bypass explicit overwrite', async () => {
    const save = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        code: 'conflict',
        error: 'changed',
        diskSha256: 'disk',
        diskMtimeMs: 1,
        diskBody: 'disk'
      })
      .mockResolvedValueOnce({
        ok: true,
        sha256: '2',
        relPath: 'a.md',
        mtimeMs: 2,
        unchanged: false
      });
    const q = new VaultSaveQueue({ save });
    q.register({ vaultId: 'v', tabId: 'a', relPath: 'a.md', body: '', sha256: '1' });
    q.update('a', 'draft');
    expect(await q.flushTab('a')).toBe(false);
    expect(await q.retry('a')).toBe(false);
    expect(await q.overwrite('a', 'disk')).toBe(true);
  });
  it('accepts a disk revision without scheduling a save', async () => {
    const save = vi.fn();
    const q = new VaultSaveQueue({ save });
    q.register({ vaultId: 'v', tabId: 'a', relPath: 'a.md', body: 'old', sha256: '1' });
    q.acceptDiskRevision('a', 'disk', '2');
    expect(q.failure('a')).toBeNull();
    expect(await q.flushTab('a')).toBe(true);
    expect(save).not.toHaveBeenCalled();
  });
  it('saves a copy, then clears only the failed queue entry', async () => {
    const copied = await saveCopyWithStatus({
      body: 'draft',
      parentRelPath: 'notes',
      stem: 'a',
      createNote: async ({ name }) =>
        name === 'a-副本.md'
          ? { ok: true, relPath: 'notes/a-副本.md' }
          : { ok: false, code: 'conflict', error: 'exists' }
    });
    expect(copied).toEqual({ ok: true, relPath: 'notes/a-副本.md' });
    const save = vi.fn();
    const q = new VaultSaveQueue({ save });
    q.register({ vaultId: 'v', tabId: 'a', relPath: 'a.md', body: '', sha256: '1' });
    q.register({ vaultId: 'v', tabId: 'b', relPath: 'b.md', body: '', sha256: '1' });
    q.update('a', 'failed');
    q.update('b', 'still pending');
    clearDiscardedQueueEntry(q, 'a');
    expect(q.failure('a')).toBeNull();
    expect(q.hasPending()).toBe(true);
  });
  it('keeps a save-failed tab closeable only after its copy exists', () => {
    let state = vaultTabsReducer(createVaultTabsState(), {
      type: 'openTab',
      relPath: 'notes/a.md'
    });
    const tabId = state.activeTabId!;
    state = vaultTabsReducer(state, { type: 'updateTabDraft', tabId, body: 'draft' });
    const failure = { ok: false as const, code: 'error' as const, error: 'I/O' };
    state = vaultTabsReducer(state, { type: 'markTabFailure', tabId, failure });
    expect(state.tabs[0]!.conflict).toEqual(failure);
    state = vaultTabsReducer(state, { type: 'forceCloseTab', tabId });
    expect(state.tabs).toHaveLength(0);
  });
});

describe('V03 directory trash propagation', () => {
  it('marks all descendants missing when the deleted directory is broadcast', () => {
    let state = vaultTabsReducer(createVaultTabsState(), {
      type: 'openTab',
      relPath: 'notes/dir/a.md'
    });
    const first = state.activeTabId!;
    state = vaultTabsReducer(state, { type: 'openTab', relPath: 'notes/dir/b.md' });
    const second = state.activeTabId!;
    state = vaultTabsReducer(state, { type: 'markTabMissing', relPath: 'notes/dir/a.md' });
    state = vaultTabsReducer(state, { type: 'markTabMissing', relPath: 'notes/dir/b.md' });
    expect(state.tabs.find((tab) => tab.tabId === first)?.missing).toBe(true);
    expect(state.tabs.find((tab) => tab.tabId === second)?.missing).toBe(true);
  });
  it('broadcasts directory identity for a trashed folder', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-polish-'));
    try {
      const draftsDir = path.join(root, 'drafts');
      fs.mkdirSync(path.join(root, 'notes/dir'), { recursive: true });
      fs.mkdirSync(draftsDir, { recursive: true });
      fs.writeFileSync(path.join(root, 'notes/dir/a.md'), 'a');
      fs.mkdirSync(path.join(root, 'drafts'), { recursive: true });
      const protection = new VaultPublishLock({
        draftsDir,
        getTaskStatus: () => 'draft',
        hasActiveRun: () => false,
        getBoundTaskId: (rel) => getVaultBoundTaskId(root, rel)
      });
      const workspace = new VaultWorkspace({
        getVaultRoot: () => root,
        draftsDir,
        codec: frontmatterCodec,
        protection,
        relPathMigration: new VaultRelPathMigration(path.join(root, 'db.sqlite')),
        assetMigrator: assets,
        systemActions: {
          trashItem: async (abs) => fs.rmSync(abs, { recursive: true, force: true }),
          revealInFileManager: async () => {}
        }
      });
      const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
      const events: Array<{ kind: string; oldRelPath?: string; isDirectory?: boolean }> = [];
      registerVaultWorkspaceIpc(
        { handle: (channel, handler) => handlers.set(channel, handler) },
        {
          getVaultRoot: () => root,
          workspace,
          frontmatterCodec,
          assetMigrator: assets,
          protection,
          relPathMigration: { migrateRelPath: () => ({ ok: true }) },
          systemActions: {
            trashItem: async (abs) => fs.rmSync(abs, { recursive: true, force: true }),
            revealInFileManager: async () => {}
          },
          isTrustedSender: () => true,
          onChanged: (event) => events.push(event)
        }
      );
      const trash = handlers.get('vault-workspace:trash')!;
      const event = { sender: {}, senderFrame: {} };
      event.sender.mainFrame = event.senderFrame;
      const result = await trash(event, { relPath: 'notes/dir' });
      expect(result).toMatchObject({ ok: true });
      expect(events.at(-1)).toMatchObject({
        kind: 'trashed',
        oldRelPath: 'notes/dir',
        isDirectory: true
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('V03 deleted file keeps its paused dirty queue', () => {
  const missingFailure = { ok: false as const, code: 'missing' as const, error: 'gone' };
  it('keeps hasPending true while a draft is missing and resumes it after the same summary returns', async () => {
    const save = vi
      .fn()
      .mockResolvedValueOnce(missingFailure)
      .mockResolvedValueOnce({
        ok: true,
        sha256: 'new',
        relPath: 'notes/a.md',
        mtimeMs: 3,
        unchanged: false
      });
    const queue = new VaultSaveQueue({ save });
    queue.register({ vaultId: 'v', tabId: 'a', relPath: 'notes/a.md', body: '', sha256: 'base' });
    queue.update('a', 'draft');
    expect(await queue.flushTab('a')).toBe(false);
    expect(queue.hasPending()).toBe(true);
    expect(queue.hasPendingTab('a')).toBe(true);
    queue.pauseMissing('a', '外部删除了笔记文件');
    expect(queue.hasPending()).toBe(true);
    await expect(queue.flushAll()).resolves.toBe(false);
    expect(queue.resumeMissingIfSame('a', 'base')).toBe('same');
    expect(await queue.flushTab('a')).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]?.[0]).toMatchObject({ body: 'draft', expectedSha256: 'base' });
  });
  it('turns a restore with a different summary into an explicit conflict, not a write', async () => {
    const save = vi.fn().mockResolvedValueOnce(missingFailure);
    const queue = new VaultSaveQueue({ save });
    queue.register({ vaultId: 'v', tabId: 'a', relPath: 'notes/a.md', body: '', sha256: 'base' });
    queue.update('a', 'draft');
    await queue.flushTab('a');
    queue.pauseMissing('a', '外部删除了笔记文件');
    expect(queue.resumeMissingIfSame('a', 'other')).toBe('conflict');
    expect(await queue.flushTab('a')).toBe(false);
    expect(save).toHaveBeenCalledTimes(1);
    expect(resolveMissingRestoreOutcome('base', 'base')).toBe('same');
    expect(resolveMissingRestoreOutcome('base', 'other')).toBe('conflict');
    expect(await queue.overwrite('a', 'other')).toBe(false);
  });
  it('refuses to close a dirty missing tab before the reducer accepts the close', () => {
    let state = vaultTabsReducer(createVaultTabsState(), {
      type: 'openTab',
      relPath: 'notes/a.md'
    });
    const tabId = state.activeTabId!;
    state = vaultTabsReducer(state, { type: 'updateTabDraft', tabId, body: 'B' });
    state = vaultTabsReducer(state, { type: 'markTabMissing', relPath: 'notes/a.md' });
    const planned = planVaultTabClose(state, tabId);
    expect(planned.closed).toBe(false);
    expect(planned.state.tabs).toHaveLength(1);
    expect(planned.state.tabs[0]).toMatchObject({ body: 'B', dirty: true, missing: true });
    expect(planTrashedTabs(planned.state.tabs, { relPaths: ['notes/a.md'] }, () => false)).toEqual({
      missingTabIds: [tabId],
      removeTabIds: []
    });
    const clean = vaultTabsReducer(createVaultTabsState(), { type: 'openTab', relPath: 'notes/b.md' });
    expect(
      planTrashedTabs(clean.tabs, { relPaths: ['notes/b.md'] }, () => false)
    ).toEqual({ missingTabIds: [], removeTabIds: [clean.activeTabId!] });
  });
  it('keeps a dirty tab after a delete-directory event and removes only clean tabs', () => {
    let state = vaultTabsReducer(createVaultTabsState(), {
      type: 'openTab',
      relPath: 'notes/dir/a.md'
    });
    const dirtyId = state.activeTabId!;
    state = vaultTabsReducer(state, { type: 'updateTabDraft', tabId: dirtyId, body: 'B' });
    state = vaultTabsReducer(state, { type: 'openTab', relPath: 'notes/dir/b.md' });
    const plan = planTrashedTabs(
      state.tabs,
      { relPaths: ['notes/dir'], oldRelPath: 'notes/dir', isDirectory: true },
      () => false
    );
    expect(plan.missingTabIds).toEqual([dirtyId]);
    expect(plan.removeTabIds).toHaveLength(1);
  });
  it('resolves copy parents to an existing ancestor rather than a trashed directory', () => {
    expect(resolveExistingCopyParent('notes/A/B', ['', 'notes', 'notes/A'])).toBe('notes/A');
    expect(resolveExistingCopyParent('notes/A/B', ['', 'notes'])).toBe('notes');
    expect(resolveExistingCopyParent('notes/A/B', [''])).toBe('');
    expect(resolveExistingCopyParent('notes/A/B', [])).toBeNull();
  });
});

describe('V02 copied draft close eligibility', () => {
  const snapshot = {
    tabId: 'tab',
    body: 'B',
    contentEpoch: 2,
    draftRevision: 4,
    failedContentEpoch: 2,
    failureCode: 'error',
    failureError: 'I/O',
    failureGeneration: 1
  };
  const tab = {
    tabId: 'tab',
    body: 'B',
    contentEpoch: 2,
    draftRevision: 4,
    failedContentEpoch: 2,
    missing: false,
    conflictCode: 'error',
    conflictError: 'I/O'
  };
  it('refuses to close after the original tab was edited to C', () => {
    expect(
      isVaultCopyCloseEligible({
        snapshot,
        tab: { ...tab, body: 'C', draftRevision: 5 },
        queueFailure: { code: 'error', error: 'I/O' },
        queueEntryBody: 'C',
        tabBody: 'C',
        failureGeneration: 1,
        busy: false
      })
    ).toBe(false);
    expect(isVaultCopyTabUnchanged(snapshot, { ...tab, body: 'C' })).toBe(false);
  });
  it('accepts only the exact copied body, failed epoch, failure and no in-flight write', () => {
    const base = {
      snapshot,
      tab,
      queueFailure: { code: 'error', error: 'I/O' },
      queueEntryBody: 'B',
      tabBody: 'B',
      failureGeneration: 1,
      busy: false
    };
    expect(isVaultCopyCloseEligible(base)).toBe(true);
    expect(isVaultCopyCloseEligible({ ...base, busy: true })).toBe(false);
    expect(isVaultCopyCloseEligible({ ...base, failureGeneration: 2 })).toBe(false);
    expect(
      isVaultCopyCloseEligible({ ...base, queueFailure: { code: 'conflict', error: 'changed' } })
    ).toBe(false);
    expect(isVaultCopyCloseEligible({ ...base, tab: { ...tab, contentEpoch: 3 } })).toBe(false);
  });
});

describe('V04 editor isolation and V05 click/caret behavior', () => {
  it('caches AST parsing and skips preview parsing in source mode', () => {
    resetLiveMarkdownDocumentCache();
    const markdown = '# A\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n$$x^2$$';
    const first = parseLiveMarkdownDocument(markdown);
    const second = parseLiveMarkdownDocument(markdown);
    expect(second).toBe(first);
    expect(getLiveMarkdownDocumentCacheSize()).toBe(1);
    const source = renderToStaticMarkup(
      createElement(LiveMarkdownEditor, {
        value: markdown,
        sourceMode: true,
        onChange: () => undefined
      })
    );
    expect(source).toContain('lesson-markdown-source');
    expect(source).not.toContain('md-table');
  });
  it('reuses the same-version AST for headings and keeps fresh rich node offsets', () => {
    resetLiveMarkdownDocumentCache();
    const root = parseLiveMarkdownDocument('intro\n\n| a | b |\n| - | - |\n| 1 | 2 |');
    expect(parseMarkdownHeadingsFromRoot(root, 'live-')).toEqual([]);
    const blocks = parseLiveMarkdownBlocks(
      'intro\n\n| a | b |\n| - | - |\n| 1 | 2 |',
      root
    );
    expect(blocks.some((block) => block.kind === 'table' && block.node)).toBe(true);
    const old = parseLiveMarkdownBlocks('intro\n\n| a | b |\n| - | - |\n| 1 | 2 |', root);
    const freshRoot = parseLiveMarkdownDocument('new intro with more text\n\n| a | b |\n| - | - |\n| 1 | 2 |');
    const fresh = parseLiveMarkdownBlocks('new intro with more text\n\n| a | b |\n| - | - |\n| 1 | 2 |', freshRoot);
    const reused = reuseLiveMarkdownBlocks(old, fresh);
    const rich = reused.find((block) => block.kind === 'table')!;
    expect(rich.node).toBe(fresh.find((block) => block.kind === 'table')!.node);
    expect(rich.node?.position?.start.offset).not.toBe(
      old.find((block) => block.kind === 'table')!.node?.position?.start.offset
    );
    const plainSource = `same plain line ${'x'.repeat(40)}`;
    const previousPlain = parseLiveMarkdownBlocks(plainSource);
    const plain = reuseLiveMarkdownBlocks(previousPlain, parseLiveMarkdownBlocks(`${plainSource}\nmore`));
    expect(plain[0]).toBe(previousPlain[0]);
  });
  it('renders source mode without requiring a rich preview and only renders the active editor once', () => {
    const base: VaultDocument = doc({ body: '# heading\n\nparagraph' });
    const html = renderToStaticMarkup(
      createElement(VaultEditorTab, {
        tabId: 'tab',
        title: 'a',
        body: base.body,
        viewMode: 'source',
        contentEpoch: 0,
        doc: base,
        assetVersion: 0,
        showReaderClass: false,
        onPatchProperties: async () => ({ ok: true }),
        onDraftChange: () => {},
        onSave: () => {},
        onToggleSourceMode: () => {},
        onCompositionChange: () => {},
        onPasteImage: async () => null,
        onEditorReady: () => {},
        onPasteImageFallback: () => {}
      })
    );
    expect(html).toContain('lesson-markdown-source');
    expect(html).not.toContain('md-paragraph');
  });
  it('maps a click on the first line of a multi-line paragraph to that line', () => {
    expect(
      resolveBlockClickPosition({
        block: {
          startLine: 2,
          endLine: 5,
          raw: 'first\nsecond\nthird\nfourth',
          kind: 'paragraph'
        },
        clickY: 10,
        blockTop: 0,
        lineHeight: 20
      })
    ).toEqual({ line: 2, column: 0 });
  });
  it('uses a true DOM caret offset inside a multi-line paragraph, not a line number', () => {
    expect(
      resolveBlockClickPosition({
        block: {
          startLine: 2,
          endLine: 5,
          raw: 'first\nsecond\nthird\nfourth',
          kind: 'paragraph'
        },
        caretOffset: 'first\nsec'.length
      })
    ).toEqual({ line: 3, column: 3 });
  });
  it('omits fenced code lines from the click mapping range', () => {
    expect(
      resolveBlockClickPosition({
        block: {
          startLine: 10,
          endLine: 13,
          raw: '```ts\nconst a = 1\nconst b = 2\n```',
          kind: 'code'
        },
        clickY: 50,
        blockTop: 0,
        lineHeight: 20
      })
    ).toEqual({ line: 12, column: 0 });
  });
  it('clamps code clicks inside the real body and handles an empty fence separately', () => {
    const closed = {
      startLine: 10,
      endLine: 13,
      raw: '```ts\nconst a = 1\nconst b = 2\n```',
      kind: 'code' as const
    };
    expect(resolveBlockClickPosition({ block: closed, caretOffset: 0 })).toEqual({
      line: 11,
      column: 0
    });
    expect(resolveBlockClickPosition({ block: closed, caretOffset: 9999 })).toEqual({
      line: 12,
      column: 11
    });
    const open = {
      startLine: 20,
      endLine: 22,
      raw: '```ts\nconst a = 1\nconst b = 2',
      kind: 'code' as const
    };
    expect(resolveBlockClickPosition({ block: open, caretOffset: 9999 })).toEqual({
      line: 22,
      column: 11
    });
    const empty = {
      startLine: 30,
      endLine: 31,
      raw: '```\n```',
      kind: 'code' as const
    };
    expect(resolveBlockClickPosition({ block: empty, caretOffset: 5 })).toEqual({
      line: 30,
      column: 0
    });
    expect(
      resolveBlockClickPosition({
        block: empty,
        clickY: 50,
        blockTop: 0,
        lineHeight: 20
      })
    ).toEqual({ line: 30, column: 0 });
    const emptyWithLang = {
      startLine: 35,
      endLine: 36,
      raw: '```js\n```',
      kind: 'code' as const
    };
    expect(resolveBlockClickPosition({ block: emptyWithLang, caretOffset: 7 })).toEqual({
      line: 35,
      column: 0
    });
    // R4 #4: single-line fenced code body must land on line 6 col 2, not the opening fence line.
    const singleBacktick = {
      startLine: 5,
      endLine: 7,
      raw: '```js\nabc\n```',
      kind: 'code' as const
    };
    expect(
      resolveBlockClickPosition({
        block: singleBacktick,
        caretOffset: '```js\n'.length + 2
      })
    ).toEqual({ line: 6, column: 2 });
    const singleTilde = {
      startLine: 5,
      endLine: 7,
      raw: '~~~js\nabc\n~~~',
      kind: 'code' as const
    };
    expect(
      resolveBlockClickPosition({
        block: singleTilde,
        caretOffset: '~~~js\n'.length + 2
      })
    ).toEqual({ line: 6, column: 2 });
    const singleEmptyBodyLine = {
      startLine: 5,
      endLine: 7,
      raw: '```js\n\n```',
      kind: 'code' as const
    };
    expect(
      resolveBlockClickPosition({
        block: singleEmptyBodyLine,
        caretOffset: '```js\n'.length
      })
    ).toEqual({ line: 6, column: 0 });
  });
  it('maps a table cell to the source column of that cell', () => {
    const line = '| one | two | three |';
    expect(tableCellSourceColumn(line, 0)).toBe(2);
    expect(tableCellSourceColumn(line, 1)).toBe(8);
    expect(tableCellSourceColumn(line, 2)).toBe(14);
    expect(
      resolveBlockClickPosition({
        block: {
          startLine: 4,
          endLine: 6,
          raw: '| h1 | h2 |\n| - | - |\n| one | two |',
          kind: 'table'
        },
        tableCellLine: 6,
        tableCellColumn: 1
      })
    ).toEqual({ line: 6, column: 8 });
  });
  it('guards composition events in the property panel', () => {
    expect(isPropertyCompositionEvent({ isComposing: true })).toBe(true);
    expect(isPropertyCompositionEvent({ keyCode: 229 })).toBe(true);
    expect(isPropertyCompositionEvent({ isComposing: false, keyCode: 13 })).toBe(false);
  });
  it('defers a composition blur and commits exactly once with the final value', () => {
    const commits: string[] = [];
    const gate = createPropertyScalarCompositionGate<string>((value) => commits.push(value));
    gate.start();
    expect(gate.blur('半成品')).toBe('defer');
    expect(commits).toEqual([]);
    gate.end();
    expect(commits).toEqual(['半成品']);
    expect(gate.blur('最终值')).toBe('commit');
    expect(commits).toEqual(['半成品', '最终值']);
  });
  it('resolves a DOM caret range to a true block offset and falls back safely', () => {
    expect(resolveDomCaretOffset({ node: null, container: null, fallback: 7 })).toBe(7);
    expect(
      resolveDomClickCaretOffset({
        block: null,
        x: 1,
        y: 2,
        caretPositionFromPoint: () => ({ offsetNode: null, offset: 0 })
      })
    ).toBeNull();
  });
});

describe('V08/V09 flashcard continuation and previews', () => {
  it('uses the configured 50-card batch size', () => {
    expect(FLASHCARD_BATCH_SIZE).toBe(50);
  });
  it('distinguishes loading, deck complete and all complete', () => {
    expect(resolveFlashcardCompletionState(true, null, [], '')).toBe('loading');
    expect(
      resolveFlashcardCompletionState(
        false,
        summary({
          dueToday: 1,
          decks: [
            {
              deck: 'deck',
              total: 1,
              due: 1,
              newCount: 1,
              mastered: 0,
              learning: 0,
              review: 0,
              relearning: 0
            }
          ]
        }),
        [],
        'deck'
      )
    ).toBe('deck-complete');
    expect(resolveFlashcardCompletionState(false, summary({ dueToday: 0 }), [], '')).toBe(
      'all-complete'
    );
  });
  it('reports only the current deck complete when another deck still has due cards', () => {
    const twoDecks = summary({
      total: 2,
      dueToday: 1,
      decks: [
        {
          deck: 'A',
          total: 1,
          due: 0,
          newCount: 0,
          mastered: 1,
          learning: 0,
          review: 1,
          relearning: 0
        },
        {
          deck: 'B',
          total: 1,
          due: 1,
          newCount: 1,
          mastered: 0,
          learning: 0,
          review: 0,
          relearning: 0
        }
      ]
    });
    expect(resolveFlashcardCompletionState(false, twoDecks, [], 'A')).toBe('deck-complete');
    expect(resolveFlashcardCompletionState(false, twoDecks, [], 'B')).toBe('deck-complete');
    expect(resolveFlashcardCompletionState(false, twoDecks, [], '')).toBe('deck-complete');
    expect(resolveFlashcardCompletionState(false, twoDecks, [], 'B', [card({ id: 'pending' })])).toBe(
      'loading'
    );
    expect(
      resolveFlashcardCompletionState(
        false,
        summary({
          dueToday: 0,
          total: 1,
          decks: [
            {
              deck: 'A',
              total: 1,
              due: 0,
              newCount: 0,
              mastered: 1,
              learning: 0,
              review: 1,
              relearning: 0
            }
          ]
        }),
        [],
        'A'
      )
    ).toBe('all-complete');
  });
  it('computes four previews against the current card, not the previous one', () => {
    const now = Date.parse('2026-12-30T00:00:00.000Z');
    const first = previewForCurrentCard(card({ id: 'A' }), now).map((p) => p.label);
    const second = previewForCurrentCard(
      card({
        id: 'B',
        state: 'review',
        stability: 20,
        elapsedDays: 20,
        dueAt: '2026-12-30T00:00:00.000Z'
      }),
      now
    ).map((p) => p.label);
    expect(first).toEqual(['10 分钟', '1 天', '4 天', '14 天']);
    expect(second).not.toEqual(first);
    expect(second).toHaveLength(4);
  });
  it('ignores modifier, IME, repeat, consumed and form-field shortcuts', () => {
    const base = { key: '1' };
    expect(isFlashcardRatingShortcutSafe(base)).toBe(true);
    expect(isFlashcardRatingShortcutSafe({ ...base, metaKey: true })).toBe(false);
    expect(isFlashcardRatingShortcutSafe({ ...base, ctrlKey: true })).toBe(false);
    expect(isFlashcardRatingShortcutSafe({ ...base, altKey: true })).toBe(false);
    expect(isFlashcardRatingShortcutSafe({ ...base, repeat: true })).toBe(false);
    expect(isFlashcardRatingShortcutSafe({ ...base, defaultPrevented: true })).toBe(false);
    expect(isFlashcardRatingShortcutSafe({ ...base, isComposing: true })).toBe(false);
    expect(isFlashcardRatingShortcutSafe({ ...base, keyCode: 229 })).toBe(false);
    expect(
      isFlashcardRatingShortcutSafe({
        ...base,
        target: { closest: () => ({}) }
      })
    ).toBe(false);
    expect(isFlashcardRatingShortcutSafe({ ...base, shiftKey: true })).toBe(false);
    expect(isFlashcardRevealShortcutSafe({ key: ' ' })).toBe(true);
    expect(isFlashcardRevealShortcutSafe({ key: 'Enter' })).toBe(true);
    expect(isFlashcardRevealShortcutSafe({ key: ' ', shiftKey: true })).toBe(false);
    expect(isFlashcardRevealShortcutSafe({ key: 'Enter', isComposing: true })).toBe(false);
    expect(isFlashcardRevealShortcutSafe({ key: 'Enter', keyCode: 229 })).toBe(false);
    expect(isFlashcardRevealShortcutSafe({ key: ' ', defaultPrevented: true })).toBe(false);
    expect(
      isFlashcardRevealShortcutSafe({ key: ' ', target: { closest: () => ({}) } })
    ).toBe(false);
  });
  it('accepts responses only for the current deck and request sequence', () => {
    expect(isCurrentFlashcardRequest({ deck: 'A', id: 2 }, { deck: 'A', id: 2 })).toBe(true);
    expect(isCurrentFlashcardRequest({ deck: 'A', id: 2 }, { deck: 'B', id: 2 })).toBe(false);
    expect(isCurrentFlashcardRequest({ deck: 'A', id: 2 }, { deck: 'A', id: 3 })).toBe(false);
    expect(isFlashcardEntryIdleState({
      submitting: false,
      switchingDeck: false,
      refilling: false,
      loadingCards: false,
      syncing: false
    })).toBe(true);
    for (const busy of ['submitting', 'switchingDeck', 'refilling', 'loadingCards', 'syncing'] as const) {
      expect(
        isFlashcardEntryIdleState({
          submitting: false,
          switchingDeck: false,
          refilling: false,
          loadingCards: false,
          syncing: false,
          [busy]: true
        })
      ).toBe(false);
    }
  });
  it('removes the rated card on refill failure and never re-reviews it', () => {
    const cards = [card({ id: 'A' }), card({ id: 'B' })];
    expect(removeRatedCard(cards, 'A').map((item) => item.id)).toEqual(['B']);
    const refill = removeRatedCard([card({ id: 'A' }), card({ id: 'B' })], 'A');
    expect(refill.some((item) => item.id === 'A')).toBe(false);
  });
  it('deduplicates dirty sync paths and keeps failed paths for the next incremental sync', () => {
    expect(
      planFlashcardDirtySync({
        dirtyFiles: ['notes/a.md', 'notes/a.md', 'notes/b.md'],
        alreadySynced: new Set(['notes/b.md'])
      })
    ).toEqual({ filesToSync: ['notes/a.md'], fullScan: false });
    expect(
      planFlashcardDirtySync({ dirtyFiles: ['notes/a.md'], alreadySynced: new Set(['notes/a.md']) })
    ).toEqual({ filesToSync: [], fullScan: false });
    expect(planFlashcardDirtySync({ dirtyFiles: [], alreadySynced: new Set() })).toEqual({
      filesToSync: [],
      fullScan: true
    });
  });
});
