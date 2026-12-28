import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NoteSummary } from '../../src/entities/notes/notesVault';
import { hasVisibleModalOverlay } from '../../src/renderer/src/features/studyDesk/modalOverlayPresence';
import {
  buildPaletteEntries,
  CommandPalette,
  dedupeKbHits,
  isPaletteImeEvent,
  kbHitDedupeKey,
  movePaletteSelection,
  orderPaletteActionsForPage,
  parsePaletteQuery,
  pickDefaultPaletteIndex,
  readActiveModuleFromDocument,
  resolvePaletteActiveIndex,
  resolvePaletteKeyIntent,
  schedulePaletteKbSearch,
  selectRecentNotesForPalette,
  selectionAfterQueryChange,
  shouldSearchPalette,
  type BuildPaletteEntriesInput,
  type PaletteCallbacks,
  type PaletteKbSearchHandlers
} from '../../src/renderer/src/ui/CommandPalette';
import { ShortcutHelpModal } from '../../src/renderer/src/ui/ShortcutHelpModal';
import {
  TOP_MODAL_Z_INDEX_BASE,
  TOP_MODAL_Z_INDEX_STEP,
  flushPendingTopModalRestore,
  getTopModalCount,
  handleTopModalKeyDown,
  isNativeViewSuspended,
  isTopModal,
  registerTopModal,
  resetTopModalStack,
  subscribeNativeViewRestore,
  type TopModalKeyEventLike
} from '../../src/renderer/src/ui/topModalStack';
import type { KbSearchHit, KbSearchResult } from '../../src/shared/kb';
import type { LessonNoteRecord } from '../../src/shared/lessonNote';
import type { PluginHealth } from '../../src/shared/plugin';
import { desktopShortcutLabels } from '../../src/shared/shortcutLabels';

afterEach(() => {
  resetTopModalStack();
  vi.restoreAllMocks();
});

const noop = (): void => undefined;
const okCourse = async (): Promise<boolean> => true;

function makeNote(
  overrides: Partial<NoteSummary> & { relPath: string; title: string }
): NoteSummary {
  return {
    relPath: overrides.relPath,
    title: overrides.title,
    kind: overrides.kind ?? 'review',
    subject: overrides.subject ?? '数据结构',
    course: overrides.course ?? '树与图',
    lesson: overrides.lesson ?? '第 1 讲',
    bytes: overrides.bytes ?? 128,
    updatedAt: overrides.updatedAt ?? '2026-12-28T00:00:00.000Z'
  };
}

function makeLesson(
  overrides: Partial<LessonNoteRecord> & { lessonKey: string; courseUrl: string }
): LessonNoteRecord {
  return {
    lessonKey: overrides.lessonKey,
    courseUrl: overrides.courseUrl,
    courseTitle: overrides.courseTitle ?? '二叉树',
    day: overrides.day ?? '2026-12-28',
    markdown: overrides.markdown ?? '二叉树遍历伴看笔记',
    updatedAt: overrides.updatedAt ?? '2026-12-28T00:00:00.000Z',
    vaultRelPath: overrides.vaultRelPath ?? null,
    revision: overrides.revision ?? 1
  };
}

function makeKbHit(
  overrides: Partial<KbSearchHit> & { id: string; kind: KbSearchHit['kind']; title: string }
): KbSearchHit {
  return {
    score: 1,
    snippet: `${overrides.title} 的摘录`,
    sourcePath: `/vault/${overrides.id}.md`,
    lessonKey: null,
    courseUrl: null,
    mode: 'keyword',
    docId: null,
    page: null,
    anchorSeconds: null,
    matchedTerms: [],
    ...overrides
  };
}

function makeCallbacks(overrides: Partial<PaletteCallbacks> = {}): PaletteCallbacks {
  return {
    onClose: noop,
    onSelectModule: noop,
    onOpenVaultNote: noop,
    onOpenPdfDoc: noop,
    onOpenCourse: okCourse,
    onToggleSplitOrientation: noop,
    onToggleSidebar: noop,
    onOpenShortcutHelp: noop,
    onRevealPath: noop,
    ...overrides
  };
}

function makeBuildInput(
  overrides: Partial<BuildPaletteEntriesInput> = {}
): BuildPaletteEntriesInput {
  return {
    query: '',
    notes: [],
    lessonNotes: [],
    kbHits: [],
    recentNotes: [],
    vaultPath: '/vault',
    hiddenModules: [],
    plugins: [],
    standaloneModule: null,
    splitOrientation: 'horizontal',
    shortcuts: desktopShortcutLabels('darwin'),
    callbacks: makeCallbacks(),
    ...overrides
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushAsync(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function createManualScheduler() {
  let nextId = 1;
  const timers = new Map<number, { callback: () => void; delayMs: number }>();
  return {
    schedule(callback: () => void, delayMs: number): unknown {
      const id = nextId++;
      timers.set(id, { callback, delayMs });
      return id;
    },
    cancel(handle: unknown): void {
      timers.delete(handle as number);
    },
    pendingCount(): number {
      return timers.size;
    },
    delays(): number[] {
      return [...timers.values()].map((timer) => timer.delayMs);
    },
    flush(): void {
      const queued = [...timers.values()];
      timers.clear();
      for (const timer of queued) timer.callback();
    }
  };
}

function makeSearchSession() {
  const scheduler = createManualScheduler();
  const seqRef = { current: 0 };
  const state = {
    hits: [] as KbSearchHit[],
    mode: null as 'embedding' | 'keyword' | null,
    searching: false,
    searchingTransitions: [] as boolean[]
  };
  const calls: Array<{ query: string; limit?: number }> = [];
  const pending: Array<Deferred<KbSearchResult>> = [];
  const onSearchKb = vi.fn((query: string, limit?: number): Promise<KbSearchResult> => {
    calls.push({ query, limit });
    const next = deferred<KbSearchResult>();
    pending.push(next);
    return next.promise;
  });
  const handlers: PaletteKbSearchHandlers = {
    onHits: (hits, mode) => {
      state.hits = hits;
      state.mode = mode;
    },
    onSearching: (searching) => {
      state.searching = searching;
      state.searchingTransitions.push(searching);
    }
  };
  const schedule = (rawQuery: string, composing = false): (() => void) =>
    schedulePaletteKbSearch({
      rawQuery,
      composing,
      seqRef,
      onSearchKb,
      handlers,
      debounceMs: 140,
      schedule: scheduler.schedule,
      cancel: scheduler.cancel
    });
  return { scheduler, seqRef, state, calls, pending, onSearchKb, schedule };
}

describe('F1 palette modes, recent notes and stable selection', () => {
  it('parses empty, search, and > pure-command queries', () => {
    expect(parsePaletteQuery('')).toEqual({ mode: 'empty', term: '' });
    expect(parsePaletteQuery('   ')).toEqual({ mode: 'empty', term: '' });
    expect(parsePaletteQuery('  二叉树 ')).toEqual({ mode: 'search', term: '二叉树' });
    expect(parsePaletteQuery('>')).toEqual({ mode: 'command', term: '' });
    expect(parsePaletteQuery('  > 文档 ')).toEqual({ mode: 'command', term: '文档' });
    expect(parsePaletteQuery('a>b')).toEqual({ mode: 'search', term: 'a>b' });
  });

  it('builds up to 3 valid recent notes plus 5 static actions on empty input', () => {
    const notes = [
      makeNote({ relPath: 'a.md', title: 'A 笔记', subject: '数学', course: '微积分' }),
      makeNote({ relPath: 'b.md', title: 'B 笔记', subject: '数学', course: '线代' }),
      makeNote({ relPath: 'c.md', title: 'C 笔记', subject: '英语', course: '阅读' }),
      makeNote({ relPath: 'd.md', title: 'D 笔记', subject: '物理', course: '力学' })
    ];
    const opened: string[] = [];
    const closed = vi.fn();
    const entries = buildPaletteEntries(
      makeBuildInput({
        notes,
        recentNotes: [
          { relPath: 'missing.md', title: '失效笔记' },
          { relPath: 'd.md', title: '旧标题 D' },
          { relPath: 'b.md', title: 'B' },
          { relPath: 'a.md', title: 'A' },
          { relPath: 'c.md', title: 'C' }
        ],
        callbacks: makeCallbacks({
          onClose: closed,
          onOpenVaultNote: (relPath) => opened.push(relPath)
        })
      })
    );
    const recent = entries.filter((entry) => entry.group === '最近笔记');
    const actions = entries.filter((entry) => entry.group === '快捷操作');
    expect(recent.map((entry) => entry.id)).toEqual(['recent:d.md', 'recent:b.md', 'recent:a.md']);
    expect(recent[0]?.title).toBe('D 笔记');
    expect(recent[0]?.badge).toBe('复习');
    expect(actions.map((entry) => entry.id)).toEqual([
      'act:tasks',
      'act:pdf',
      'act:settings',
      'act:shortcuts',
      'act:split'
    ]);
    expect(actions).toHaveLength(5);
    expect(pickDefaultPaletteIndex(entries)).toBe(0);
    expect(resolvePaletteActiveIndex(entries, null)).toBe(0);
    recent[0]?.run();
    expect(opened).toEqual(['d.md']);
    expect(closed).toHaveBeenCalledTimes(1);

    const ignored = buildPaletteEntries(
      makeBuildInput({
        notes,
        recentNotes: [{ relPath: 'b.md', title: 'B' }],
        kbHits: [makeKbHit({ id: 'kb1', kind: 'vault_note', title: 'A 笔记', sourcePath: 'a.md' })],
        lessonNotes: [makeLesson({ lessonKey: 'lesson-1', courseUrl: 'https://example.com/1' })]
      })
    );
    expect(ignored.some((entry) => entry.group === '知识库命中')).toBe(false);
    expect(ignored.some((entry) => entry.group === '伴看笔记')).toBe(false);
    expect(ignored.filter((entry) => entry.group === '最近笔记')).toHaveLength(1);
  });

  it('filters recent notes through vaultRecentNotes pruning semantics', () => {
    const stored = ['a.md', 'b.md', 'c.md', 'd.md'].map((relPath) => ({
      relPath,
      title: relPath
    }));
    expect(
      selectRecentNotesForPalette(stored, ['d.md', 'b.md', 'missing.md']).map((n) => n.relPath)
    ).toEqual(['b.md', 'd.md']);
    expect(selectRecentNotesForPalette(stored, [])).toEqual([]);
    expect(selectRecentNotesForPalette(stored, null).map((n) => n.relPath)).toEqual([
      'a.md',
      'b.md',
      'c.md'
    ]);
  });

  it('never default-selects a dangerous first-screen action', () => {
    expect(pickDefaultPaletteIndex([{ id: 'danger', dangerous: true }, { id: 'safe' }])).toBe(1);
    expect(pickDefaultPaletteIndex([{ id: 'danger', dangerous: true }])).toBe(-1);
    const noRecent = buildPaletteEntries(makeBuildInput());
    expect(noRecent[0]?.id).toBe('act:tasks');
    expect(noRecent[0]?.dangerous).not.toBe(true);
    expect(pickDefaultPaletteIndex(noRecent)).toBe(0);
    const onlyDangerous = buildPaletteEntries(
      makeBuildInput({
        standaloneModule: 'practice',
        callbacks: makeCallbacks({ onOpenShortcutHelp: undefined })
      })
    );
    expect(onlyDangerous.map((entry) => entry.id)).toEqual(['act:reveal-vault']);
    expect(onlyDangerous[0]?.dangerous).toBe(true);
    expect(pickDefaultPaletteIndex(onlyDangerous)).toBe(-1);
    expect(movePaletteSelection(onlyDangerous, null, 1)).toBe('act:reveal-vault');
  });

  it('hides hidden, plugin-disabled and standalone-unreachable entries', () => {
    const hiddenPdf = buildPaletteEntries(makeBuildInput({ hiddenModules: ['pdf'] }));
    expect(hiddenPdf.some((entry) => entry.id === 'act:pdf')).toBe(false);
    const disabledPdfPlugin: PluginHealth = {
      id: 'pdf-ppt',
      name: 'PDF / PPT',
      version: '1.0.0',
      description: '',
      state: 'disabled',
      optional: true,
      error: null,
      capabilities: [],
      updatedAt: '2026-12-28T00:00:00.000Z'
    };
    const disabledPlugin = buildPaletteEntries(makeBuildInput({ plugins: [disabledPdfPlugin] }));
    expect(disabledPlugin.some((entry) => entry.id === 'act:pdf')).toBe(false);

    const standalonePdf = buildPaletteEntries(makeBuildInput({ standaloneModule: 'pdf' }));
    expect(
      standalonePdf.filter((entry) => entry.kind === 'action').map((entry) => entry.id)
    ).toEqual(['act:shortcuts', 'act:reveal-vault']);
    expect(standalonePdf.some((entry) => entry.group === '最近笔记')).toBe(false);

    const standaloneVault = buildPaletteEntries(
      makeBuildInput({
        standaloneModule: 'vault',
        notes: [makeNote({ relPath: 'a.md', title: 'A 笔记' })],
        recentNotes: [{ relPath: 'a.md', title: 'A' }]
      })
    );
    expect(
      standaloneVault.filter((entry) => entry.kind === 'action').map((entry) => entry.id)
    ).toEqual(['act:tasks', 'act:pdf', 'act:shortcuts', 'act:reveal-vault']);
    expect(standaloneVault.some((entry) => entry.id === 'recent:a.md')).toBe(true);

    const pdfHit = makeKbHit({
      id: 'pdf1',
      kind: 'pdf_excerpt',
      title: 'PDF 摘录',
      docId: 'doc-1',
      page: 1
    });
    const hiddenHit = buildPaletteEntries(
      makeBuildInput({ query: 'PDF', kbHits: [pdfHit], hiddenModules: ['pdf'] })
    );
    expect(hiddenHit.some((entry) => entry.group === '知识库命中')).toBe(false);
    const practiceWindow = buildPaletteEntries(
      makeBuildInput({ query: 'PDF', kbHits: [pdfHit], standaloneModule: 'practice' })
    );
    expect(practiceWindow.some((entry) => entry.group === '知识库命中')).toBe(false);
  });

  it('reuses desktopShortcutLabels and never invents unbound shortcut badges', () => {
    const mac = desktopShortcutLabels('darwin');
    const macActions = new Map(
      buildPaletteEntries(makeBuildInput({ query: '>', shortcuts: mac }))
        .filter((entry) => entry.kind === 'action')
        .map((entry) => [entry.id, entry])
    );
    expect(macActions.get('act:split')?.badge).toBe(mac.toggleSplit);
    expect(macActions.get('act:sidebar')?.badge).toBe(mac.toggleSidebar);
    expect(macActions.get('act:settings')?.badge).toBe(mac.settings);
    expect(macActions.get('act:tasks')?.badge).toBeUndefined();
    expect(macActions.get('act:pdf')?.badge).toBeUndefined();
    expect(macActions.get('act:shortcuts')?.badge).toBeUndefined();
    expect(macActions.get('act:reveal-vault')?.badge).toBeUndefined();

    const win = desktopShortcutLabels('win32');
    const winActions = new Map(
      buildPaletteEntries(makeBuildInput({ query: '>', shortcuts: win }))
        .filter((entry) => entry.kind === 'action')
        .map((entry) => [entry.id, entry])
    );
    expect(winActions.get('act:split')?.badge).toBe('Ctrl+Shift+L');
    expect(winActions.get('act:sidebar')?.badge).toBe(win.toggleSidebar);
    expect(winActions.get('act:settings')?.badge).toBe(win.settings);
  });

  it('orders executable actions statically for the current page', () => {
    const pdfCommands = buildPaletteEntries(makeBuildInput({ query: '>', activeModule: 'pdf' }));
    expect(pdfCommands[0]?.id).toBe('act:pdf');
    const workbenchCommands = buildPaletteEntries(
      makeBuildInput({ query: '>', activeModule: 'workbench' })
    );
    expect(workbenchCommands.slice(0, 2).map((entry) => entry.id)).toEqual([
      'act:split',
      'act:sidebar'
    ]);
    expect(
      orderPaletteActionsForPage([{ id: 'act:tasks' }, { id: 'act:settings' }], 'settings').map(
        (action) => action.id
      )
    ).toEqual(['act:settings', 'act:tasks']);
    const pdfDoc = {
      querySelector: () => ({ getAttribute: () => 'nav-pdf' })
    } as unknown as Document;
    const settingsDoc = {
      querySelector: () => ({ getAttribute: () => 'nav-settings' })
    } as unknown as Document;
    const unknownDoc = {
      querySelector: () => ({ getAttribute: () => 'nav-unknown' })
    } as unknown as Document;
    expect(readActiveModuleFromDocument(pdfDoc)).toBe('pdf');
    expect(readActiveModuleFromDocument(settingsDoc)).toBe('settings');
    expect(readActiveModuleFromDocument(unknownDoc)).toBeNull();
    expect(readActiveModuleFromDocument(null)).toBeNull();
  });

  it('caps normal search actions at 3 and dedupes KB hits by source and anchor', () => {
    const actionHeavy = buildPaletteEntries(makeBuildInput({ query: '打开' }));
    expect(actionHeavy.filter((entry) => entry.kind === 'action').map((entry) => entry.id)).toEqual(
      ['act:tasks', 'act:pdf', 'act:settings']
    );

    const hits = [
      makeKbHit({
        id: 't1',
        kind: 'transcript',
        title: '二叉 1',
        sourcePath: 'transcript://lesson-1',
        lessonKey: 'lesson-1',
        courseUrl: 'https://example.com/lesson-1',
        anchorSeconds: 12
      }),
      makeKbHit({
        id: 't2',
        kind: 'transcript',
        title: '二叉 2',
        sourcePath: 'transcript://lesson-1',
        lessonKey: 'lesson-1',
        courseUrl: 'https://example.com/lesson-1',
        anchorSeconds: 12
      }),
      makeKbHit({
        id: 't3',
        kind: 'transcript',
        title: '二叉 3',
        sourcePath: 'transcript://lesson-1',
        lessonKey: 'lesson-1',
        courseUrl: 'https://example.com/lesson-1',
        anchorSeconds: 30
      }),
      makeKbHit({
        id: 'p1',
        kind: 'pdf_excerpt',
        title: '二叉 PDF 1',
        sourcePath: 'pdf://doc-1',
        docId: 'doc-1',
        page: 2
      }),
      makeKbHit({
        id: 'p2',
        kind: 'pdf_excerpt',
        title: '二叉 PDF 2',
        sourcePath: 'pdf://doc-1',
        docId: 'doc-1',
        page: 2
      }),
      makeKbHit({
        id: 'p3',
        kind: 'pdf_excerpt',
        title: '二叉 PDF 3',
        sourcePath: 'pdf://doc-1',
        docId: 'doc-1',
        page: 3
      })
    ];
    expect(dedupeKbHits(hits).map((hit) => hit.id)).toEqual(['t1', 't3', 'p1', 'p3']);
    expect(kbHitDedupeKey(hits[0]!)).toBe(kbHitDedupeKey(hits[1]!));
    expect(kbHitDedupeKey(hits[0]!)).not.toBe(kbHitDedupeKey(hits[2]!));
    expect(kbHitDedupeKey(hits[3]!)).toBe(kbHitDedupeKey(hits[4]!));
    expect(kbHitDedupeKey(hits[3]!)).not.toBe(kbHitDedupeKey(hits[5]!));

    const entries = buildPaletteEntries(
      makeBuildInput({
        query: '二叉',
        kbHits: hits,
        lessonNotes: [
          makeLesson({
            lessonKey: 'lesson-1',
            courseUrl: 'https://example.com/lesson-1',
            courseTitle: '二叉 树',
            markdown: '二叉 树伴看'
          })
        ]
      })
    );
    expect(
      entries.filter((entry) => entry.group === '知识库命中').map((entry) => entry.id)
    ).toEqual(['kb:t1', 'kb:t3', 'kb:p1', 'kb:p3']);
    expect(entries.filter((entry) => entry.group === '伴看笔记')).toHaveLength(1);
  });

  it('keeps pure command mode action-only regardless of KB/notes', () => {
    const entries = buildPaletteEntries(
      makeBuildInput({
        query: '> 文档',
        notes: [makeNote({ relPath: 'doc.md', title: '文档 笔记' })],
        recentNotes: [{ relPath: 'doc.md', title: '文档 笔记' }],
        lessonNotes: [
          makeLesson({
            lessonKey: 'lesson-1',
            courseUrl: 'https://example.com/1',
            markdown: '文档'
          })
        ],
        kbHits: [
          makeKbHit({ id: 'kb1', kind: 'vault_note', title: '文档 命中', sourcePath: 'doc.md' })
        ]
      })
    );
    expect(entries.map((entry) => entry.id)).toEqual(['act:pdf']);
    expect(entries.every((entry) => entry.kind === 'action')).toBe(true);
    const all = buildPaletteEntries(makeBuildInput({ query: '>' }));
    expect(all.map((entry) => entry.id)).toEqual([
      'act:tasks',
      'act:pdf',
      'act:settings',
      'act:shortcuts',
      'act:split',
      'act:sidebar',
      'act:reveal-vault'
    ]);
    expect(all.every((entry) => entry.group === '快捷操作')).toBe(true);
  });

  it('keeps the keyboard-selected id across late KB results and resets only on input change', () => {
    const openedNotes: string[] = [];
    const closed = vi.fn();
    const callbacks = makeCallbacks({
      onClose: closed,
      onOpenVaultNote: (relPath) => openedNotes.push(relPath)
    });
    const localNotes = [
      makeNote({ relPath: 'tree-a.md', title: '一棵树 A' }),
      makeNote({ relPath: 'tree-b.md', title: '一棵树 B' }),
      makeNote({ relPath: 'tree-c.md', title: '一棵树 C' })
    ];
    const before = buildPaletteEntries(
      makeBuildInput({ query: '一棵树', notes: localNotes, callbacks })
    );
    expect(before.map((entry) => entry.id)).toEqual([
      'vault:tree-a.md',
      'vault:tree-b.md',
      'vault:tree-c.md'
    ]);
    expect(before[pickDefaultPaletteIndex(before)]?.id).toBe('vault:tree-a.md');
    const selectedId = movePaletteSelection(before, null, 1);
    expect(selectedId).toBe('vault:tree-b.md');

    const lateHits = [
      makeKbHit({ id: 'kb-1', kind: 'vault_note', title: '一棵树 KB 1', sourcePath: 'tree-kb.md' }),
      makeKbHit({
        id: 'kb-2',
        kind: 'transcript',
        title: '一棵树 转写',
        sourcePath: 'transcript://tree',
        lessonKey: 'tree',
        courseUrl: 'https://example.com/tree',
        anchorSeconds: 42
      })
    ];
    const after = buildPaletteEntries(
      makeBuildInput({ query: '一棵树', notes: localNotes, kbHits: lateHits, callbacks })
    );
    const resolvedIndex = resolvePaletteActiveIndex(after, selectedId);
    expect(resolvedIndex).toBeGreaterThan(1);
    expect(after[resolvedIndex]?.id).toBe('vault:tree-b.md');
    after[resolvedIndex]?.run();
    expect(openedNotes).toEqual(['tree-b.md']);
    expect(closed).toHaveBeenCalledTimes(1);

    expect(selectionAfterQueryChange('一棵树', '一棵树', selectedId)).toBe('vault:tree-b.md');
    const resetId = selectionAfterQueryChange('一棵树', '一棵树 遍历', selectedId);
    expect(resetId).toBeNull();
    expect(resolvePaletteActiveIndex(after, resetId)).toBe(pickDefaultPaletteIndex(after));
  });

  it('keeps a selected action when late KB hits are prepended', () => {
    const selectedModules: string[] = [];
    const callbacks = makeCallbacks({
      onSelectModule: (id) => selectedModules.push(id)
    });
    const before = buildPaletteEntries(makeBuildInput({ query: '打开', callbacks }));
    expect(before.filter((entry) => entry.kind === 'action').map((entry) => entry.id)).toEqual([
      'act:tasks',
      'act:pdf',
      'act:settings'
    ]);
    const selectedId = movePaletteSelection(before, null, 1);
    expect(selectedId).toBe('act:pdf');
    const after = buildPaletteEntries(
      makeBuildInput({
        query: '打开',
        callbacks,
        kbHits: [
          makeKbHit({ id: 'open-1', kind: 'vault_note', title: '打开 笔记', sourcePath: 'open.md' })
        ]
      })
    );
    const index = resolvePaletteActiveIndex(after, selectedId);
    expect(after[index]?.id).toBe('act:pdf');
    after[index]?.run();
    expect(selectedModules).toEqual(['pdf']);
  });

  it('leaves module switching to the unified course flow for URL palette entries', () => {
    const selectedModules: string[] = [];
    const openedCourses: Array<{ url: string; seconds?: number | null }> = [];
    const callbacks = makeCallbacks({
      onSelectModule: (id) => selectedModules.push(id),
      onOpenCourse: async (url, seconds) => {
        openedCourses.push({ url, seconds });
        return true;
      }
    });
    const courseUrl = 'https://example.com/unified-flow';
    const entries = buildPaletteEntries(
      makeBuildInput({
        query: '统一流程',
        callbacks,
        kbHits: [
          makeKbHit({
            id: 'course-kb',
            kind: 'transcript',
            title: '统一流程 转写',
            sourcePath: 'transcript://course',
            lessonKey: 'course-1',
            courseUrl,
            anchorSeconds: 42
          })
        ],
        lessonNotes: [
          makeLesson({
            lessonKey: 'course-1',
            courseUrl,
            courseTitle: '统一流程 伴看',
            markdown: '统一流程 笔记'
          })
        ]
      })
    );
    entries.find((entry) => entry.id === 'kb:course-kb')?.run();
    expect(openedCourses).toEqual([{ url: courseUrl, seconds: 42 }]);
    expect(selectedModules).toEqual([]);

    entries.find((entry) => entry.id === 'lesson:course-1')?.run();
    expect(openedCourses).toHaveLength(2);
    expect(openedCourses[1]).toEqual({ url: courseUrl, seconds: undefined });
    expect(selectedModules).toEqual([]);
  });

  it('wraps arrow navigation and treats IME keys as inert', () => {
    const list = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    expect(movePaletteSelection(list, null, 1)).toBe('b');
    expect(movePaletteSelection(list, 'c', 1)).toBe('a');
    expect(movePaletteSelection(list, 'a', -1)).toBe('c');
    expect(movePaletteSelection(list, null, -1)).toBe('c');
    expect(movePaletteSelection([], null, 1)).toBeNull();

    expect(isPaletteImeEvent({ isComposing: true })).toBe(true);
    expect(isPaletteImeEvent({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(isPaletteImeEvent({ isComposing: false, keyCode: 13 })).toBe(false);
    expect(resolvePaletteKeyIntent({ key: 'Enter', isComposing: true }, false)).toBe('ignore');
    expect(resolvePaletteKeyIntent({ key: 'Enter' }, true)).toBe('ignore');
    expect(resolvePaletteKeyIntent({ key: 'Enter', keyCode: 229 }, false)).toBe('ignore');
    expect(resolvePaletteKeyIntent({ key: 'Enter' }, false)).toBe('run');
    expect(resolvePaletteKeyIntent({ key: 'Escape' }, false)).toBe('close');
    expect(resolvePaletteKeyIntent({ key: 'ArrowDown' }, false)).toBe('next');
    expect(resolvePaletteKeyIntent({ key: 'ArrowUp' }, false)).toBe('prev');
    expect(resolvePaletteKeyIntent({ key: 'a' }, false)).toBe('ignore');
    expect(shouldSearchPalette(parsePaletteQuery('二叉'), false)).toBe(true);
    expect(shouldSearchPalette(parsePaletteQuery('二叉'), true)).toBe(false);
    expect(shouldSearchPalette(parsePaletteQuery('>二叉'), false)).toBe(false);
    expect(shouldSearchPalette(parsePaletteQuery(''), false)).toBe(false);
  });
});

describe('F1 controllable KB search ordering', () => {
  it('preserves KB query casing while matching locally case-insensitively', () => {
    expect(parsePaletteQuery('  Alpha ')).toEqual({ mode: 'search', term: 'alpha' });
    const session = makeSearchSession();
    const stop = session.schedule('  Alpha  ');
    session.scheduler.flush();
    expect(session.onSearchKb).toHaveBeenCalledWith('Alpha', 8);
    stop();
  });

  it('ignores a late KB response when a newer search is already in flight', async () => {
    const session = makeSearchSession();
    const stopAlpha = session.schedule('alpha');
    expect(session.state.searching).toBe(true);
    expect(session.scheduler.pendingCount()).toBe(1);
    expect(session.scheduler.delays()).toEqual([140]);
    expect(session.onSearchKb).not.toHaveBeenCalled();

    session.scheduler.flush();
    expect(session.onSearchKb).toHaveBeenCalledWith('alpha', 8);
    expect(session.pending).toHaveLength(1);

    stopAlpha();
    const stopBeta = session.schedule('beta');
    expect(session.state.searching).toBe(true);
    session.scheduler.flush();
    expect(session.onSearchKb).toHaveBeenLastCalledWith('beta', 8);
    expect(session.pending).toHaveLength(2);

    session.pending[0]?.resolve({
      ok: true,
      mode: 'keyword',
      hits: [makeKbHit({ id: 'alpha', kind: 'vault_note', title: 'alpha', sourcePath: 'alpha.md' })]
    });
    await flushAsync();
    expect(session.state.hits).toEqual([]);
    expect(session.state.searching).toBe(true);

    session.pending[1]?.resolve({
      ok: true,
      mode: 'embedding',
      hits: [makeKbHit({ id: 'beta', kind: 'vault_note', title: 'beta', sourcePath: 'beta.md' })]
    });
    await flushAsync();
    expect(session.state.hits.map((hit) => hit.id)).toEqual(['beta']);
    expect(session.state.mode).toBe('embedding');
    expect(session.state.searching).toBe(false);
    stopBeta();
  });

  it('immediately invalidates in-flight KB work and clears loading when > starts', async () => {
    const session = makeSearchSession();
    session.schedule('alpha');
    session.scheduler.flush();
    expect(session.state.searching).toBe(true);
    expect(session.pending).toHaveLength(1);

    const stopCommand = session.schedule('> 设置');
    expect(session.state.searching).toBe(false);
    expect(session.state.hits).toEqual([]);
    expect(session.state.mode).toBeNull();
    expect(session.scheduler.pendingCount()).toBe(0);
    expect(session.onSearchKb).toHaveBeenCalledTimes(1);

    session.pending[0]?.resolve({
      ok: true,
      mode: 'keyword',
      hits: [makeKbHit({ id: 'stale', kind: 'vault_note', title: 'stale', sourcePath: 'stale.md' })]
    });
    await flushAsync();
    expect(session.state.hits).toEqual([]);
    expect(session.state.mode).toBeNull();
    expect(session.state.searching).toBe(false);

    const stopBare = session.schedule('>');
    expect(session.scheduler.pendingCount()).toBe(0);
    expect(session.onSearchKb).toHaveBeenCalledTimes(1);
    stopCommand();
    stopBare();
  });

  it('never searches while IME composition is active and searches once it ends', async () => {
    const session = makeSearchSession();
    const stopCompose = session.schedule('zhong', true);
    expect(session.state.searching).toBe(false);
    expect(session.scheduler.pendingCount()).toBe(0);
    expect(session.onSearchKb).not.toHaveBeenCalled();

    const stopFinal = session.schedule('中文', false);
    expect(session.state.searching).toBe(true);
    expect(session.scheduler.pendingCount()).toBe(1);
    session.scheduler.flush();
    expect(session.onSearchKb).toHaveBeenCalledWith('中文', 8);
    session.pending[0]?.resolve({
      ok: true,
      mode: 'keyword',
      hits: [makeKbHit({ id: 'cn', kind: 'vault_note', title: '中文', sourcePath: 'cn.md' })]
    });
    await flushAsync();
    expect(session.state.hits.map((hit) => hit.id)).toEqual(['cn']);
    expect(session.state.searching).toBe(false);
    stopCompose();
    stopFinal();
  });

  it('invalidates an in-flight search when composition starts or the effect cleans up', async () => {
    const session = makeSearchSession();
    const stopAlpha = session.schedule('alpha');
    session.scheduler.flush();
    session.schedule('zhong', true);
    expect(session.state.searching).toBe(false);
    session.pending[0]?.resolve({
      ok: true,
      mode: 'keyword',
      hits: [makeKbHit({ id: 'stale', kind: 'vault_note', title: 'stale', sourcePath: 'stale.md' })]
    });
    await flushAsync();
    expect(session.state.hits).toEqual([]);
    stopAlpha();

    const second = makeSearchSession();
    const stop = second.schedule('alpha');
    second.scheduler.flush();
    stop();
    second.pending[0]?.resolve({
      ok: true,
      mode: 'keyword',
      hits: [makeKbHit({ id: 'after-cleanup', kind: 'vault_note', title: 'x', sourcePath: 'x.md' })]
    });
    await flushAsync();
    expect(second.state.hits).toEqual([]);
  });

  it('clears loading on failures and keeps newer loading intact after stale rejections', async () => {
    const session = makeSearchSession();
    const stopAlpha = session.schedule('alpha');
    session.scheduler.flush();
    stopAlpha();
    session.schedule('beta');
    session.scheduler.flush();
    session.pending[0]?.reject(new Error('old failure'));
    await flushAsync();
    expect(session.state.searching).toBe(true);
    expect(session.state.hits).toEqual([]);

    session.pending[1]?.reject(new Error('boom'));
    await flushAsync();
    expect(session.state.searching).toBe(false);
    expect(session.state.hits).toEqual([]);
    expect(session.state.mode).toBeNull();
  });
});

class FakeElement {
  isConnected = true;
  hidden = false;
  disabled = false;
  tabIndex = -1;
  isContentEditable = false;
  focusedCount = 0;
  ownerDocument: FakeDocument | null = null;
  private attributes = new Map<string, string>();

  constructor(
    readonly label: string,
    readonly tagName = 'div'
  ) {
    if (tagName === 'button' || tagName === 'input') this.tabIndex = 0;
  }

  focus(): void {
    this.focusedCount += 1;
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  getClientRects(): Array<{ width: number; height: number }> {
    return this.isConnected && !this.hidden ? [{ width: 10, height: 10 }] : [];
  }
}

class FakeDialog extends FakeElement {
  focusables: FakeElement[] = [];

  constructor(label: string) {
    super(label, 'div');
    this.tabIndex = -1;
  }

  querySelectorAll(): FakeElement[] {
    return this.focusables;
  }

  contains(node: unknown): boolean {
    return node === this || this.focusables.includes(node as FakeElement);
  }
}

class FakeDocument {
  activeElement: FakeElement | null;
  body: FakeElement;
  documentElement: FakeElement;
  main: FakeElement;
  fallback: FakeElement | null = null;
  root: FakeElement | null = null;
  defaultView = null;

  constructor() {
    this.body = this.createElement('body', 'body');
    this.documentElement = this.createElement('html', 'html');
    this.main = this.createElement('main', 'main');
    this.activeElement = this.body;
  }

  createElement(label: string, tagName = 'div'): FakeElement {
    const element = new FakeElement(label, tagName);
    element.ownerDocument = this;
    return element;
  }

  createDialog(label: string): FakeDialog {
    const dialog = new FakeDialog(label);
    dialog.ownerDocument = this;
    return dialog;
  }

  contains(node: unknown): boolean {
    if (!node || typeof node !== 'object') return false;
    return (node as FakeElement).isConnected !== false;
  }

  querySelector(selector: string): FakeElement | null {
    if (selector === '[data-top-modal-fallback]') return this.fallback;
    if (selector === 'main') return this.main;
    if (selector === '#root') return this.root;
    return null;
  }

  querySelectorAll(): FakeElement[] {
    return [];
  }
}

class FakeWindow {
  private listeners = new Map<string, Array<(event: unknown) => void>>();
  dispatched: string[] = [];

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(): void {
    // Listener cleanup is not needed for short-lived unit tests.
  }

  dispatchEvent(event: unknown): boolean {
    const type =
      event && typeof event === 'object' && 'type' in event
        ? String((event as { type: unknown }).type)
        : '';
    if (type) this.dispatched.push(type);
    return true;
  }

  emit(type: string, event: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
      if (
        event &&
        typeof event === 'object' &&
        (event as { immediateStopped?: boolean }).immediateStopped
      ) {
        break;
      }
    }
  }
}

class FakeKeyEvent implements TopModalKeyEventLike {
  key = '';
  shiftKey = false;
  isComposing = false;
  keyCode = 0;
  defaultPrevented = false;
  propagationStopped = false;
  immediateStopped = false;

  constructor(overrides: Partial<TopModalKeyEventLike> = {}) {
    Object.assign(this, overrides);
  }

  preventDefault(): void {
    this.defaultPrevented = true;
  }

  stopPropagation(): void {
    this.propagationStopped = true;
  }

  stopImmediatePropagation(): void {
    this.immediateStopped = true;
  }
}

const toElement = (element: FakeElement): HTMLElement => element as unknown as HTMLElement;
const toDocument = (doc: FakeDocument): Document => doc as unknown as Document;
const toWindow = (win: FakeWindow): Window => win as unknown as Window;

describe('F3 top modal stack Escape, focus trap and restore', () => {
  it('lets only the top modal consume Escape, ignores IME Escape, and restores focus on last close', async () => {
    const doc = new FakeDocument();
    const win = new FakeWindow();
    const trigger = doc.createElement('trigger', 'button');
    doc.activeElement = trigger;
    const buttonA = doc.createElement('button-a', 'button');
    const dialogA = doc.createDialog('dialog-a');
    dialogA.focusables = [buttonA];
    const buttonB = doc.createElement('button-b', 'button');
    const dialogB = doc.createDialog('dialog-b');
    dialogB.focusables = [buttonB];

    const onCloseA = vi.fn();
    const onCloseB = vi.fn();
    const nativeRestore = vi.fn();
    const unsubscribe = subscribeNativeViewRestore(nativeRestore);

    const unregisterA = registerTopModal({
      id: 'modal-a',
      container: toElement(dialogA),
      initialFocus: toElement(buttonA),
      onClose: onCloseA,
      doc: toDocument(doc),
      win: toWindow(win)
    });
    expect(doc.activeElement).toBe(buttonA);
    const unregisterB = registerTopModal({
      id: 'modal-b',
      container: toElement(dialogB),
      initialFocus: toElement(buttonB),
      onClose: onCloseB,
      doc: toDocument(doc),
      win: toWindow(win)
    });
    expect(doc.activeElement).toBe(buttonB);
    expect(getTopModalCount()).toBe(2);
    expect(isTopModal('modal-b')).toBe(true);
    expect(isTopModal('modal-a')).toBe(false);

    const lowerWindowEscape = vi.fn();
    win.addEventListener('keydown', lowerWindowEscape);

    const escapeB = new FakeKeyEvent({ key: 'Escape' });
    win.emit('keydown', escapeB);
    expect(onCloseB).toHaveBeenCalledTimes(1);
    expect(onCloseA).not.toHaveBeenCalled();
    expect(escapeB.defaultPrevented).toBe(true);
    expect(escapeB.immediateStopped).toBe(true);
    expect(lowerWindowEscape).not.toHaveBeenCalled();

    const imeEscape = new FakeKeyEvent({ key: 'Escape', isComposing: true });
    win.emit('keydown', imeEscape);
    expect(onCloseB).toHaveBeenCalledTimes(1);
    expect(imeEscape.defaultPrevented).toBe(false);
    expect(imeEscape.immediateStopped).toBe(true);
    expect(lowerWindowEscape).not.toHaveBeenCalled();
    const imeEscape229 = new FakeKeyEvent({ key: 'Escape', keyCode: 229 });
    win.emit('keydown', imeEscape229);
    expect(onCloseB).toHaveBeenCalledTimes(1);
    expect(imeEscape229.defaultPrevented).toBe(false);
    const composingLetter = new FakeKeyEvent({ key: 'a', isComposing: true });
    expect(handleTopModalKeyDown(composingLetter)).toBe(false);
    expect(composingLetter.immediateStopped).toBe(false);
    expect(composingLetter.defaultPrevented).toBe(false);

    unregisterB();
    expect(getTopModalCount()).toBe(1);
    expect(doc.activeElement).toBe(buttonA);
    expect(trigger.focusedCount).toBe(0);
    await flushAsync();
    expect(nativeRestore).not.toHaveBeenCalled();

    const escapeA = new FakeKeyEvent({ key: 'Escape' });
    win.emit('keydown', escapeA);
    expect(onCloseA).toHaveBeenCalledTimes(1);
    expect(onCloseB).toHaveBeenCalledTimes(1);

    unregisterA();
    flushPendingTopModalRestore();
    expect(doc.activeElement).toBe(trigger);
    expect(trigger.focusedCount).toBe(1);
    expect(nativeRestore).toHaveBeenCalledTimes(1);
    expect(nativeRestore.mock.calls[0]?.[0]).toBe(toDocument(doc));
    expect(win.dispatched).toContain('studydesk:top-modals-closed');

    const escapeWithNoModal = new FakeKeyEvent({ key: 'Escape' });
    win.emit('keydown', escapeWithNoModal);
    expect(lowerWindowEscape).toHaveBeenCalledTimes(1);
    expect(escapeWithNoModal.defaultPrevented).toBe(false);
    unsubscribe();
  });

  it('assigns strictly increasing inline z-index and CSS variables by stack depth', () => {
    const doc = new FakeDocument();
    const makeStyled = (label: string) => {
      const element = doc.createDialog(label);
      const props = new Map<string, string>();
      const style = {
        zIndex: '',
        setProperty: (name: string, value: string) => {
          props.set(name, value);
        }
      };
      (element as unknown as { style: typeof style }).style = style;
      return { element: toElement(element), style, props };
    };
    const layerA = makeStyled('lightbox-layer');
    const dialogA = makeStyled('lightbox-dialog');
    const layerB = makeStyled('palette-layer');
    const dialogB = makeStyled('palette-dialog');
    const layerC = makeStyled('help-layer');
    const dialogC = makeStyled('help-dialog');
    expect(TOP_MODAL_Z_INDEX_BASE).toBeGreaterThan(1250);
    expect(TOP_MODAL_Z_INDEX_STEP).toBeGreaterThan(0);

    const unregisterA = registerTopModal({
      id: 'material-lightbox',
      container: dialogA.element,
      layer: layerA.element,
      onClose: vi.fn(),
      doc: toDocument(doc),
      win: null
    });
    const unregisterB = registerTopModal({
      id: 'command-palette',
      container: dialogB.element,
      layer: layerB.element,
      onClose: vi.fn(),
      doc: toDocument(doc),
      win: null
    });
    const unregisterC = registerTopModal({
      id: 'shortcut-help',
      container: dialogC.element,
      layer: layerC.element,
      onClose: vi.fn(),
      doc: toDocument(doc),
      win: null
    });
    expect(layerA.style.zIndex).toBe(String(TOP_MODAL_Z_INDEX_BASE));
    expect(dialogA.style.zIndex).toBe(String(TOP_MODAL_Z_INDEX_BASE));
    expect(layerB.style.zIndex).toBe(String(TOP_MODAL_Z_INDEX_BASE + TOP_MODAL_Z_INDEX_STEP));
    expect(layerC.style.zIndex).toBe(String(TOP_MODAL_Z_INDEX_BASE + TOP_MODAL_Z_INDEX_STEP * 2));
    expect(Number(layerC.style.zIndex)).toBeGreaterThan(Number(layerB.style.zIndex));
    expect(Number(layerB.style.zIndex)).toBeGreaterThan(Number(layerA.style.zIndex));
    expect(layerB.props.get('--top-modal-z-index')).toBe(layerB.style.zIndex);
    expect(dialogB.props.get('--top-modal-z-index')).toBe(dialogB.style.zIndex);
    unregisterC();
    unregisterB();
    unregisterA();
  });

  it('hands off focus across a same-tick modal swap without bouncing to background', async () => {
    const doc = new FakeDocument();
    const win = new FakeWindow();
    const trigger = doc.createElement('trigger', 'button');
    doc.activeElement = trigger;
    const buttonA = doc.createElement('button-a', 'button');
    const dialogA = doc.createDialog('dialog-a');
    dialogA.focusables = [buttonA];
    const buttonB = doc.createElement('button-b', 'button');
    const dialogB = doc.createDialog('dialog-b');
    dialogB.focusables = [buttonB];
    const nativeRestore = vi.fn();
    const unsubscribe = subscribeNativeViewRestore(nativeRestore);

    const unregisterA = registerTopModal({
      id: 'swap-a',
      container: toElement(dialogA),
      initialFocus: toElement(buttonA),
      onClose: vi.fn(),
      doc: toDocument(doc),
      win: toWindow(win)
    });
    expect(doc.activeElement).toBe(buttonA);

    unregisterA();
    expect(doc.activeElement).toBe(buttonA);
    const unregisterB = registerTopModal({
      id: 'swap-b',
      container: toElement(dialogB),
      initialFocus: toElement(buttonB),
      onClose: vi.fn(),
      doc: toDocument(doc),
      win: toWindow(win)
    });
    expect(doc.activeElement).toBe(buttonB);
    expect(trigger.focusedCount).toBe(0);
    await flushAsync();
    expect(nativeRestore).not.toHaveBeenCalled();

    unregisterB();
    await flushAsync();
    expect(doc.activeElement).toBe(trigger);
    expect(trigger.focusedCount).toBe(1);
    expect(nativeRestore).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('falls back to a safe container when the original trigger is unmounted', () => {
    const doc = new FakeDocument();
    const win = new FakeWindow();
    const trigger = doc.createElement('trigger', 'button');
    doc.activeElement = trigger;
    const fallback = doc.createElement('fallback', 'div');
    doc.fallback = fallback;
    const button = doc.createElement('button', 'button');
    const dialog = doc.createDialog('dialog');
    dialog.focusables = [button];
    const unregister = registerTopModal({
      id: 'fallback-modal',
      container: toElement(dialog),
      initialFocus: toElement(button),
      onClose: vi.fn(),
      doc: toDocument(doc),
      win: toWindow(win)
    });
    trigger.isConnected = false;
    unregister();
    flushPendingTopModalRestore();
    expect(doc.activeElement).toBe(fallback);
    expect(fallback.focusedCount).toBe(1);
    expect(fallback.tabIndex).toBe(-1);

    const doc2 = new FakeDocument();
    const win2 = new FakeWindow();
    const trigger2 = doc2.createElement('trigger2', 'button');
    doc2.activeElement = trigger2;
    const button2 = doc2.createElement('button2', 'button');
    const dialog2 = doc2.createDialog('dialog2');
    dialog2.focusables = [button2];
    const unregister2 = registerTopModal({
      id: 'fallback-modal-2',
      container: toElement(dialog2),
      initialFocus: toElement(button2),
      onClose: vi.fn(),
      doc: toDocument(doc2),
      win: toWindow(win2)
    });
    trigger2.isConnected = false;
    unregister2();
    flushPendingTopModalRestore();
    expect(doc2.activeElement).toBe(doc2.main);
    expect(doc2.main.tabIndex).toBe(-1);
  });

  it('loops Tab and Shift+Tab inside the top modal and recaptures escaped focus', () => {
    const doc = new FakeDocument();
    const win = new FakeWindow();
    const first = doc.createElement('first', 'button');
    const middle = doc.createElement('middle', 'button');
    const last = doc.createElement('last', 'button');
    const dialog = doc.createDialog('dialog');
    dialog.focusables = [first, middle, last];
    const unregister = registerTopModal({
      id: 'tab-modal',
      container: toElement(dialog),
      initialFocus: toElement(first),
      onClose: vi.fn(),
      doc: toDocument(doc),
      win: toWindow(win)
    });
    expect(doc.activeElement).toBe(first);

    let event = new FakeKeyEvent({ key: 'Tab', shiftKey: true });
    win.emit('keydown', event);
    expect(event.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(last);

    event = new FakeKeyEvent({ key: 'Tab' });
    win.emit('keydown', event);
    expect(event.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(first);

    doc.activeElement = middle;
    event = new FakeKeyEvent({ key: 'Tab' });
    win.emit('keydown', event);
    expect(event.defaultPrevented).toBe(false);
    expect(doc.activeElement).toBe(middle);

    doc.activeElement = doc.main;
    event = new FakeKeyEvent({ key: 'Tab' });
    win.emit('keydown', event);
    expect(event.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(first);

    doc.activeElement = doc.main;
    event = new FakeKeyEvent({ key: 'Tab', shiftKey: true });
    win.emit('keydown', event);
    expect(event.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(last);

    const emptyDialog = doc.createDialog('empty-dialog');
    emptyDialog.focusables = [];
    const unregisterEmpty = registerTopModal({
      id: 'empty-tab-modal',
      container: toElement(emptyDialog),
      onClose: vi.fn(),
      doc: toDocument(doc),
      win: toWindow(win)
    });
    event = new FakeKeyEvent({ key: 'Tab' });
    win.emit('keydown', event);
    expect(event.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(emptyDialog);
    expect(emptyDialog.tabIndex).toBe(-1);

    unregisterEmpty();
    unregister();
    flushPendingTopModalRestore();
  });

  it('keeps native view suspended until the last registered modal layer closes', () => {
    const doc = new FakeDocument();
    const win = new FakeWindow();
    const button = doc.createElement('button', 'button');
    const dialog = doc.createDialog('dialog');
    dialog.focusables = [button];
    const emptyRoot = { querySelectorAll: () => [] } as unknown as ParentNode;
    expect(isNativeViewSuspended()).toBe(false);
    expect(hasVisibleModalOverlay(emptyRoot)).toBe(false);
    const unregister = registerTopModal({
      id: 'presence-modal',
      container: toElement(dialog),
      initialFocus: toElement(button),
      onClose: vi.fn(),
      doc: toDocument(doc),
      win: toWindow(win)
    });
    expect(isNativeViewSuspended()).toBe(true);
    expect(hasVisibleModalOverlay(emptyRoot)).toBe(true);
    unregister();
    expect(getTopModalCount()).toBe(0);
    expect(isNativeViewSuspended()).toBe(false);
    expect(hasVisibleModalOverlay(emptyRoot)).toBe(false);
    flushPendingTopModalRestore();
  });

  it('renders both dialogs with top-modal attributes and wires them to the shared stack', () => {
    const paletteHtml = renderToStaticMarkup(
      createElement(CommandPalette, {
        open: true,
        state: null,
        splitOrientation: 'horizontal',
        onClose: noop,
        onSelectModule: noop,
        onOpenVaultNote: noop,
        onOpenCourse: okCourse,
        onSearchKb: async () => ({ ok: true, mode: 'keyword', hits: [] }),
        onListLessonNotes: async () => [],
        onToggleSplitOrientation: noop,
        onToggleSidebar: noop,
        onOpenShortcutHelp: noop,
        onRevealPath: noop
      })
    );
    expect(paletteHtml).toContain('data-testid="command-palette"');
    expect(paletteHtml).toContain('data-top-modal="true"');
    expect(paletteHtml).toContain('role="dialog"');
    expect(paletteHtml).toContain('aria-modal="true"');
    expect(paletteHtml).toContain('data-entry-id="act:tasks"');
    expect(paletteHtml).toContain('data-entry-id="act:split"');

    const helpHtml = renderToStaticMarkup(
      createElement(ShortcutHelpModal, { open: true, onClose: noop })
    );
    expect(helpHtml).toContain('data-testid="shortcut-help-modal"');
    expect(helpHtml).toContain('data-top-modal="true"');
    expect(helpHtml).toContain('role="dialog"');
    expect(helpHtml).toContain('aria-modal="true"');
    const labels = desktopShortcutLabels();
    expect(helpHtml).toContain(labels.search);
    expect(helpHtml).toContain(labels.toggleSplit);
    expect(helpHtml).toContain(labels.toggleSidebar);
    expect(helpHtml).toContain(labels.settings);

    const paletteSource = readFileSync('src/renderer/src/ui/CommandPalette.tsx', 'utf8');
    expect(paletteSource).toContain('useTopModal');
    expect(paletteSource).toContain('isTopModal');
    expect(paletteSource).toContain('onCompositionStart');
    expect(paletteSource).toContain('onCompositionEnd');
    const helpSource = readFileSync('src/renderer/src/ui/ShortcutHelpModal.tsx', 'utf8');
    expect(helpSource).toContain('useTopModal');
    expect(helpSource).not.toContain("window.addEventListener('keydown'");
  });
});
