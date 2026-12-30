import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/* Minimal synchronous React hook harness so we can mount and interact with the
 * real Practice V3 components (timers, keyboard events, async races, unmount)
 * without adding a jsdom or testing-library dependency. */
interface VNode {
  type: unknown;
  props: Record<string, unknown>;
}

interface HookSlot {
  value?: unknown;
  deps?: unknown[];
  cleanup?: (() => void) | undefined;
}

interface Instance {
  slots: HookSlot[];
  pendingEffects: Array<() => void>;
}

const instances = new Map<string, Instance>();
let activePath = 'root';
let activeInstance: Instance | null = null;
let hookCursor = 0;
let dirtyRender = false;
let currentRenderFn: (() => VNode | null) | null = null;
let mountedPaths = new Set<string>();

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  return next.some((item, idx) => !Object.is(item, prev[idx]));
}

function makeInstance(key: string): Instance {
  let inst = instances.get(key);
  if (!inst) {
    inst = { slots: [], pendingEffects: [] };
    instances.set(key, inst);
  }
  return inst;
}

function expandTree(node: unknown, pathKey: string): unknown {
  if (node === null || node === undefined || typeof node !== 'object') return node;
  if (Array.isArray(node)) {
    return node.map((child, idx) => expandTree(child, `${pathKey}.${idx}`));
  }
  const el = node as VNode;
  if (typeof el.type === 'function') {
    const prevPath = activePath;
    const prevInst = activeInstance;
    const prevCursor = hookCursor;
    const inst = makeInstance(pathKey);
    activePath = pathKey;
    activeInstance = inst;
    hookCursor = 0;
    mountedPaths.add(pathKey);
    const rendered = (el.type as (props: Record<string, unknown>) => unknown)(el.props ?? {});
    const expanded = expandTree(rendered, `${pathKey}/c`);
    activePath = prevPath;
    activeInstance = prevInst;
    hookCursor = prevCursor;
    return expanded;
  }
  const children = el.props?.children;
  if (children !== undefined) {
    return { ...el, props: { ...el.props, children: expandTree(children, `${pathKey}/e`) } };
  }
  return el;
}

function flushEffects(): void {
  const keys = Array.from(instances.keys());
  for (const key of keys) {
    if (!mountedPaths.has(key)) {
      const inst = instances.get(key)!;
      for (const slot of inst.slots) {
        if (typeof slot.cleanup === 'function') slot.cleanup();
      }
      instances.delete(key);
    }
  }
  for (const inst of Array.from(instances.values())) {
    const queue = inst.pendingEffects.splice(0, inst.pendingEffects.length);
    for (const run of queue) run();
  }
}

function renderTree(fn: () => VNode | null): unknown {
  currentRenderFn = fn;
  let tree: unknown = null;
  for (let pass = 0; pass < 8; pass += 1) {
    dirtyRender = false;
    mountedPaths = new Set();
    tree = expandTree(fn(), 'root');
    flushEffects();
    if (!dirtyRender) break;
  }
  return tree;
}

function rerender(): unknown {
  return currentRenderFn ? renderTree(currentRenderFn) : null;
}

function unmountTree(): void {
  for (const inst of Array.from(instances.values())) {
    for (const slot of inst.slots) {
      if (typeof slot.cleanup === 'function') slot.cleanup();
    }
  }
  instances.clear();
  mountedPaths.clear();
  currentRenderFn = null;
}

function findNodes(node: unknown, predicate: (el: VNode) => boolean, out: VNode[] = []): VNode[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findNodes(child, predicate, out);
    return out;
  }
  const el = node as VNode;
  if (typeof el.type === 'string' && predicate(el)) out.push(el);
  if (el.props?.children !== undefined) findNodes(el.props.children, predicate, out);
  return out;
}

function textOf(node: unknown): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object') {
    const el = node as VNode;
    return textOf(el.props?.children);
  }
  return '';
}

vi.mock('react', async () => {
  const Fragment = Symbol('Fragment');
  const h = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): VNode => ({
    type,
    props: {
      ...(props ?? {}),
      ...(children.length === 1 ? { children: children[0] } : children.length > 1 ? { children } : {})
    }
  });
  return {
    Fragment,
    Component: class {},
    createElement: h,
    useState(initial: unknown) {
      const inst = activeInstance!;
      const idx = hookCursor++;
      if (!inst.slots[idx]) {
        inst.slots[idx] = {
          value: typeof initial === 'function' ? (initial as () => unknown)() : initial
        };
      }
      const slot = inst.slots[idx]!;
      const setState = (next: unknown) => {
        const value = typeof next === 'function' ? (next as (prev: unknown) => unknown)(slot.value) : next;
        if (!Object.is(slot.value, value)) {
          slot.value = value;
          dirtyRender = true;
        }
      };
      return [slot.value, setState];
    },
    useRef(initial: unknown) {
      const inst = activeInstance!;
      const idx = hookCursor++;
      if (!inst.slots[idx]) inst.slots[idx] = { value: { current: initial } };
      return inst.slots[idx]!.value;
    },
    useMemo(factory: () => unknown, deps: unknown[]) {
      const inst = activeInstance!;
      const idx = hookCursor++;
      const slot = inst.slots[idx];
      if (!slot || depsChanged(slot.deps, deps)) {
        inst.slots[idx] = { value: factory(), deps };
      }
      return inst.slots[idx]!.value;
    },
    useCallback(fn: unknown, deps: unknown[]) {
      const inst = activeInstance!;
      const idx = hookCursor++;
      const slot = inst.slots[idx];
      if (!slot || depsChanged(slot.deps, deps)) {
        inst.slots[idx] = { value: fn, deps };
      }
      return inst.slots[idx]!.value;
    },
    useEffect(effect: () => void | (() => void), deps?: unknown[]) {
      const inst = activeInstance!;
      const idx = hookCursor++;
      const slot = inst.slots[idx];
      if (!slot || depsChanged(slot.deps, deps)) {
        const target: HookSlot = slot ?? {};
        inst.slots[idx] = target;
        target.deps = deps;
        inst.pendingEffects.push(() => {
          if (typeof target.cleanup === 'function') target.cleanup();
          const cleanup = effect();
          target.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
        });
      }
    },
    useLayoutEffect(effect: () => void | (() => void), deps?: unknown[]) {
      const inst = activeInstance!;
      const idx = hookCursor++;
      const slot = inst.slots[idx];
      if (!slot || depsChanged(slot.deps, deps)) {
        const target: HookSlot = slot ?? {};
        inst.slots[idx] = target;
        target.deps = deps;
        inst.pendingEffects.push(() => {
          if (typeof target.cleanup === 'function') target.cleanup();
          const cleanup = effect();
          target.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
        });
      }
    }
  };
});

vi.mock('react/jsx-runtime', () => {
  const Fragment = Symbol('Fragment');
  const jsx = (type: unknown, props: Record<string, unknown> | null): VNode => ({
    type,
    props: props ?? {}
  });
  return { Fragment, jsx, jsxs: jsx, jsxDEV: jsx };
});

import {
  createInMemoryPracticeV3Client,
  type PracticeV3Client
} from '../../src/renderer/src/modules/practice-v3/client';
import {
  PracticeV3Images,
  isPracticeV3LightboxOpen,
  resetPracticeV3LightboxStateForTests
} from '../../src/renderer/src/modules/practice-v3/PracticeV3Images';
import { PracticeV3IssuesFlowView } from '../../src/renderer/src/modules/practice-v3/PracticeV3IssuesFlowView';
import {
  PracticeV3ArenaView,
  createAnswerImageUploadTracker
} from '../../src/renderer/src/modules/practice-v3/PracticeV3ArenaView';
import {
  PracticeV3Root,
  writeSavedPaperIndex,
  readSavedPaperIndex,
  type PracticeV3FlushHandle
} from '../../src/renderer/src/modules/practice-v3/PracticeV3Root';
import type { PaperDetailV3, PaperItemV3 } from '../../src/renderer/src/modules/practice-v3/types';

function makeFakeWindow() {
  const storage = new Map<string, string>();
  const listeners = new Map<string, Array<{ fn: (event: unknown) => void; capture: boolean }>>();
  let changedListener: ((event: { path: string }) => void) | null = null;

  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, String(value)),
    removeItem: (key: string) => void storage.delete(key),
    clear: () => storage.clear()
  };

  const addEventListener = (type: string, fn: (event: unknown) => void, capture?: boolean) => {
    const list = listeners.get(type) ?? [];
    list.push({ fn, capture: Boolean(capture) });
    listeners.set(type, list);
  };
  const removeEventListener = (type: string, fn: (event: unknown) => void, capture?: boolean) => {
    const list = listeners.get(type) ?? [];
    listeners.set(
      type,
      list.filter((entry) => entry.fn !== fn || entry.capture !== Boolean(capture))
    );
  };
  const dispatchEvent = (raw: {
    type: string;
    preventDefault?: () => void;
    stopPropagation?: () => void;
    [key: string]: unknown;
  }) => {
    let stopped = false;
    const event = {
      defaultPrevented: false,
      isComposing: false,
      repeat: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      target: null,
      ...raw,
      preventDefault() {
        event.defaultPrevented = true;
      },
      stopPropagation() {
        stopped = true;
      }
    };
    const list = [...(listeners.get(raw.type) ?? [])];
    for (const entry of list.filter((item) => item.capture)) {
      entry.fn(event);
      if (stopped) return event;
    }
    for (const entry of list.filter((item) => !item.capture)) {
      entry.fn(event);
      if (stopped) return event;
    }
    return event;
  };

  const fakeWindow = {
    localStorage,
    addEventListener,
    removeEventListener,
    dispatchEvent,
    setTimeout,
    clearTimeout,
    studyDesk: {
      practiceV3: {
        onChanged(listener: (event: { path: string }) => void) {
          changedListener = listener;
          return () => {
            if (changedListener === listener) changedListener = null;
          };
        }
      }
    }
  };

  const fakeDocument = {
    hidden: false,
    hasFocus: () => true,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => undefined,
    removeEventListener: () => undefined
  };

  return {
    window: fakeWindow,
    document: fakeDocument,
    storage,
    emitChanged: (path: string) => changedListener?.({ path }),
    keyDown: (key: string, extra: Record<string, unknown> = {}) =>
      dispatchEvent({ type: 'keydown', key, ...extra })
  };
}

let env: ReturnType<typeof makeFakeWindow>;

beforeEach(() => {
  vi.useFakeTimers();
  resetPracticeV3LightboxStateForTests();
  env = makeFakeWindow();
  vi.stubGlobal('window', env.window);
  vi.stubGlobal('localStorage', env.window.localStorage);
  vi.stubGlobal('document', env.document);
  vi.stubGlobal('Event', class Event { type: string; constructor(type: string) { this.type = type; } });
  vi.stubGlobal('FileReader', class FakeFileReader {
    result: string | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsDataURL(file: { name?: string }) {
      this.result = `data:image/png;base64,${Buffer.from(file.name ?? 'img').toString('base64')}`;
      queueMicrotask(() => this.onload?.());
    }
  });
});

afterEach(() => {
  unmountTree();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetPracticeV3LightboxStateForTests();
});

async function flushMicrotasks(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function makeTenQuestionPaper(paperId = 'paper_resume_10'): PaperDetailV3 {
  const now = '2026-12-30T10:00:00.000Z';
  const items: PaperItemV3[] = Array.from({ length: 10 }, (_, idx) => ({
    id: `item_${idx + 1}`,
    paperId,
    questionId: `q_${idx + 1}`,
    position: idx + 1,
    snapshot: {
      id: `q_${idx + 1}`,
      subject: '数学',
      type: idx === 0 ? 'essay' : 'single',
      stem: `第 ${idx + 1} 题题干`,
      options: ['甲', '乙', '丙', '丁'],
      module: '',
      chapter: '',
      topic: '',
      source: '',
      sourceAnchor: null,
      images: idx === 0 ? ['assets/practice-v3/stem1.png'] : [],
      difficulty: 1,
      status: 'reviewed',
      contentRevision: 1,
      dedupeKey: `dk_${idx + 1}`,
      createdAt: now,
      updatedAt: now
    },
    userAnswer: '',
    excludedOptions: [],
    answerImages: [],
    autoVerdict: null,
    effectiveVerdict: null,
    gradingComment: '',
    activeSeconds: 0,
    timingCoverage: 'full',
    tags: [],
    notes: [],
    corrections: [],
    updatedAt: now
  }));
  return {
    paper: {
      id: paperId,
      title: '十题草稿卷',
      mode: 'practice',
      sourceFilter: { source: 'custom' },
      blackboardBatchId: null,
      judged: false,
      draftVersion: 0,
      score: 0,
      totalScore: 10,
      startedAt: now,
      finishedAt: null,
      createdAt: now,
      updatedAt: now
    },
    items,
    counts: {
      total: 10,
      correct: 0,
      incorrect: 0,
      partial: 0,
      pending: 0,
      skipped: 0,
      unanswered: 10
    },
    answersIncluded: false
  };
}

describe('R3 #2 — Issues flow P shortcut skips already-pinned cards', () => {
  it('does not call onPinIssue when pressing P on an already-pinned issue', async () => {
    const base = createInMemoryPracticeV3Client();
    const issues = (await base.listIssues()).ok ? (await base.listIssues() as { ok: true; data: { items: never[] } }).data.items : [];
    const board = (await base.getBlackboard()) as { ok: true; data: { batches: Array<{ id: string }>; cards: Array<Record<string, unknown>> } };
    const issue = issues[0]!;
    const batch = board.data.batches[0]!;
    const onPinIssue = vi.fn(() => batch.id);

    renderTree(() => ({
      type: PracticeV3IssuesFlowView,
      props: {
        issues: [issue],
        batches: board.data.batches,
        cards: [{ ...board.data.cards[0]!, batchId: batch.id, issueId: (issue as { id: string }).id }],
        initialBatchId: batch.id,
        onResolveIssue: () => true,
        onPinIssue
      }
    }));
    env.keyDown('p');
    await flushMicrotasks();
    expect(onPinIssue).not.toHaveBeenCalled();
  });
});

describe('R3 #3 — module leave flush persists dirty answer/exclude/tag/note inside 700ms debounce', () => {
  it('flushes immediately via registered handle at 699ms and on unmount', async () => {
    const paper = makeTenQuestionPaper('paper_flush_1');
    const base = createInMemoryPracticeV3Client();
    const saveDraftCalls: unknown[] = [];
    const client: PracticeV3Client = {
      ...base,
      getPaper: async () => ({ ok: true, data: paper }),
      saveDraft: async (paperId, input) => {
        saveDraftCalls.push({ paperId, input });
        return {
          ok: true,
          data: {
            paperId,
            draftVersion: (input.expectedDraftVersion ?? 0) + 1,
            updatedAt: '2026-12-30T10:01:00.000Z',
            answersIncluded: false,
            items: paper.items
          }
        };
      }
    };
    let flushHandle: PracticeV3FlushHandle | null = null;
    const tree = renderTree(() => ({
      type: PracticeV3Root,
      props: {
        client,
        initialTab: 'arena',
        initialPaperId: paper.paper.id,
        onRegisterFlush: (handle: PracticeV3FlushHandle | null) => {
          flushHandle = handle;
        }
      }
    }));
    await flushMicrotasks();
    let current = rerender();

    // Go to question 2 (single choice) so we can edit answer, exclusion, tag, and note.
    const nextBtn = findNodes(
      current,
      (el) => el.type === 'button' && textOf(el).trim() === '下一题'
    )[0]!;
    (nextBtn.props.onClick as () => void)();
    current = rerender();

    const optB = findNodes(current, (el) => el.type === 'button' && el.props['data-code'] === 'B')[0]!;
    (optB.props.onContextMenu as (e: unknown) => void)({
      button: 2,
      ctrlKey: false,
      preventDefault: () => undefined,
      nativeEvent: { pointerType: 'mouse' }
    });
    current = rerender();
    const tagBtn = findNodes(current, (el) => el.type === 'button' && textOf(el).includes('需要回顾'))[0]!;
    (tagBtn.props.onClick as () => void)();
    current = rerender();
    const noteArea = findNodes(current, (el) => el.type === 'textarea' && el.props.id === 'pv3-quick-note')[0]!;
    (noteArea.props.onChange as (e: unknown) => void)({ target: { value: '699ms 脏批注' } });
    current = rerender();
    // Select option A last because default autoAdvance moves to question 3.
    const optA = findNodes(current, (el) => el.type === 'button' && el.props['data-code'] === 'A')[0]!;
    (optA.props.onClick as () => void)();
    current = rerender();

    vi.advanceTimersByTime(699);
    expect(saveDraftCalls).toHaveLength(0);
    expect(flushHandle).not.toBeNull();
    expect(flushHandle!.hasPending()).toBe(true);

    const ok = await flushHandle!.flush();
    expect(ok).toBe(true);
    expect(saveDraftCalls).toHaveLength(1);
    const savedItems = (
      (saveDraftCalls[0] as { input: { items: Array<Record<string, unknown>> } }).input.items
    );
    const q2 = savedItems.find((item) => item.questionId === 'q_2')!;
    expect(q2.userAnswer).toBe('A');
    expect(q2.excludedOptions).toEqual([1]);
    expect((q2.tagIds as string[]).length).toBe(1);
    expect((q2.notes as Array<{ body: string }>)[0]?.body).toBe('699ms 脏批注');

    // Also verify unmount flushes a new unsaved change instead of silently dropping it.
    current = rerender();
    const noteArea2 = findNodes(current, (el) => el.type === 'textarea' && el.props.id === 'pv3-quick-note')[0]!;
    (noteArea2.props.onChange as (e: unknown) => void)({ target: { value: '卸载前批注' } });
    rerender();
    vi.advanceTimersByTime(699);
    expect(saveDraftCalls).toHaveLength(1);
    unmountTree();
    await flushMicrotasks();
    expect(saveDraftCalls).toHaveLength(2);
    const q3After = (
      (saveDraftCalls[1] as { input: { items: Array<Record<string, unknown>> } }).input.items
    ).find((item) => item.questionId === 'q_3')!;
    expect((q3After.notes as Array<{ body: string }>)[0]?.body).toBe('卸载前批注');

    // Verify failed saveDraft returns false and reports error toast so host keeps user on page.
    const toasts: Array<{ tone: string; text: string }> = [];
    const failingClient: PracticeV3Client = {
      ...base,
      getPaper: async () => ({ ok: true, data: paper }),
      saveDraft: async () => ({
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: '磁盘已满',
          retryable: false,
          status: 500
        }
      })
    };
    let failingFlush: PracticeV3FlushHandle | null = null;
    renderTree(() => ({
      type: PracticeV3Root,
      props: {
        client: failingClient,
        initialTab: 'arena',
        initialPaperId: paper.paper.id,
        onToast: (tone: string, text: string) => toasts.push({ tone, text }),
        onRegisterFlush: (handle: PracticeV3FlushHandle | null) => {
          failingFlush = handle;
        }
      }
    }));
    await flushMicrotasks();
    let failTree = rerender();
    const failNote = findNodes(
      failTree,
      (el) => el.type === 'textarea' && el.props.id === 'pv3-quick-note'
    )[0]!;
    (failNote.props.onChange as (e: unknown) => void)({ target: { value: '失败草稿' } });
    rerender();
    expect(await failingFlush!.flush()).toBe(false);
    expect(toasts.some((entry) => entry.tone === 'error' && entry.text.includes('磁盘已满'))).toBe(
      true
    );
    void tree;
  });
});

describe('R3 #4 — concurrent handwritten image uploads preserve [X, Y] and submit waits', () => {
  it('appends concurrent uploads without overwriting and waits before submit', async () => {
    const paper = makeTenQuestionPaper('paper_upload_1');
    const base = createInMemoryPracticeV3Client();
    const resolvers: Array<(val: { ok: true; data: Record<string, unknown> }) => void> = [];
    const submittedDrafts: Array<Record<string, unknown>> = [];
    const client: PracticeV3Client = {
      ...base,
      getPaper: async () => ({ ok: true, data: paper }),
      uploadAnswerImage: async () =>
        new Promise((resolve) => {
          resolvers.push(resolve as never);
        }),
      saveDraft: async (paperId, input) => {
        submittedDrafts.push({ paperId, items: input.items });
        return {
          ok: true,
          data: {
            paperId,
            draftVersion: (input.expectedDraftVersion ?? 0) + 1,
            updatedAt: '2026-12-30T10:02:00.000Z',
            answersIncluded: false,
            items: paper.items
          }
        };
      },
      submitPaper: async () => ({
        ok: true,
        data: {
          ...paper,
          paper: { ...paper.paper, judged: true },
          answersIncluded: true,
          summary: {
            total: 10,
            correct: 0,
            incorrect: 0,
            partial: 0,
            pending: 1,
            skipped: 9,
            score: 0,
            totalScore: 1,
            issuesCreated: 0,
            issuesReused: 0,
            scheduled: 0,
            graduated: 0
          }
        }
      })
    };

    renderTree(() => ({
      type: PracticeV3Root,
      props: { client, initialTab: 'arena', initialPaperId: paper.paper.id }
    }));
    await flushMicrotasks();
    let current = rerender();

    const dropzone = findNodes(current, (el) => el.type === 'div' && el.props.className === 'pv3-dropzone')[0]!;
    const drop = dropzone.props.onDrop as (e: unknown) => void;
    drop({
      preventDefault: () => undefined,
      dataTransfer: { files: [{ name: 'imgX', type: 'image/png' }] }
    });
    drop({
      preventDefault: () => undefined,
      dataTransfer: { files: [{ name: 'imgY', type: 'image/png' }] }
    });
    await flushMicrotasks();
    expect(resolvers).toHaveLength(2);

    // Click submit while uploads are still in flight.
    current = rerender();
    const submitBtn = findNodes(current, (el) => el.type === 'button' && textOf(el).trim() === '交卷')[0]!;
    (submitBtn.props.onClick as () => void)();
    await flushMicrotasks();
    expect(submittedDrafts).toHaveLength(0);

    // Resolve X then Y.
    resolvers[0]!({
      ok: true,
      data: {
        assetId: 'a1',
        relPath: 'assets/practice-v3/X.png',
        mimeType: 'image/png',
        bytes: 10,
        width: 1,
        height: 1,
        sha256: 'x',
        deduped: false,
        createdAt: '2026-12-30T10:00:00.000Z'
      }
    });
    await flushMicrotasks();
    expect(submittedDrafts).toHaveLength(0);

    resolvers[1]!({
      ok: true,
      data: {
        assetId: 'a2',
        relPath: 'assets/practice-v3/Y.png',
        mimeType: 'image/png',
        bytes: 10,
        width: 1,
        height: 1,
        sha256: 'y',
        deduped: false,
        createdAt: '2026-12-30T10:00:00.000Z'
      }
    });
    await flushMicrotasks(20);
    expect(submittedDrafts).toHaveLength(1);
    const q1 = (submittedDrafts[0]!.items as Array<{ questionId: string; answerImages: string[] }>).find(
      (item) => item.questionId === 'q_1'
    )!;
    expect(q1.answerImages).toEqual(['assets/practice-v3/X.png', 'assets/practice-v3/Y.png']);
  });

  it('refuses to submit silently when any in-flight handwritten upload fails', async () => {
    const paper = makeTenQuestionPaper('paper_upload_fail');
    const base = createInMemoryPracticeV3Client();
    const toasts: Array<{ tone: string; text: string }> = [];
    let submitCalled = false;
    let rejectUpload: (() => void) | null = null;
    const client: PracticeV3Client = {
      ...base,
      getPaper: async () => ({ ok: true, data: paper }),
      uploadAnswerImage: () =>
        new Promise((_resolve, reject) => {
          rejectUpload = () => reject(new Error('upload broken'));
        }),
      submitPaper: async () => {
        submitCalled = true;
        return {
          ok: false,
          error: { code: 'INTERNAL_ERROR', message: 'should not run', retryable: false, status: 500 }
        };
      }
    };
    renderTree(() => ({
      type: PracticeV3Root,
      props: {
        client,
        initialTab: 'arena',
        initialPaperId: paper.paper.id,
        onToast: (tone: string, text: string) => toasts.push({ tone, text })
      }
    }));
    await flushMicrotasks(20);
    let current = rerender();
    const dropzone = findNodes(
      current,
      (el) => el.type === 'div' && el.props.className === 'pv3-dropzone'
    )[0]!;
    (dropzone.props.onDrop as (e: unknown) => void)({
      preventDefault: () => undefined,
      dataTransfer: { files: [{ name: 'badImg', type: 'image/png' }] }
    });
    await flushMicrotasks(20);
    expect(rejectUpload).not.toBeNull();
    current = rerender();
    const submitBtn = findNodes(
      current,
      (el) => el.type === 'button' && textOf(el).trim() === '交卷'
    )[0]!;
    (submitBtn.props.onClick as () => void)();
    rejectUpload!();
    await flushMicrotasks(20);
    expect(submitCalled).toBe(false);
    expect(toasts.some((entry) => entry.tone === 'error' && entry.text.includes('上传失败'))).toBe(
      true
    );
  });
});

describe('R3 #5 — lightbox pauses global shortcuts and resets on question change', () => {
  it('blocks A/J/P while open, closes on Esc, and auto-closes when resetKey changes', async () => {
    const onPatchItem = vi.fn();
    const paper = makeTenQuestionPaper('paper_lb_1');
    const tracker = createAnswerImageUploadTracker();
    let currentKey = 'q_1';
    const base = createInMemoryPracticeV3Client();
    const issues = ((await base.listIssues()) as { ok: true; data: { items: Array<Record<string, unknown>> } }).data.items;
    const onPinIssue = vi.fn(() => 'batch_1');

    const tree = renderTree(() => ({
      type: 'div',
      props: {
        children: [
          {
            type: PracticeV3Images,
            props: {
              images: ['assets/practice-v3/stem1.png'],
              label: '题目配图',
              resetKey: currentKey
            }
          },
          {
            type: PracticeV3ArenaView,
            props: {
              overview: null,
              paper,
              tags: [],
              prefs: {
                sprintMode: false,
                examDate: null,
                autoAdvance: false,
                autoAdvanceDelayMs: 350,
                defaultPaperCount: 20,
                defaultBudgetSeconds: null,
                defaultSource: 'due',
                updatedAt: null
              },
              uploadTracker: tracker,
              initialQuestionIndex: 1,
              onStartPaper: () => undefined,
              onPatchItem,
              onSubmitPaper: () => undefined,
              onSetPrefs: () => undefined,
              onSaveTag: () => true
            }
          },
          {
            type: PracticeV3IssuesFlowView,
            props: {
              issues,
              onResolveIssue: () => true,
              onPinIssue
            }
          }
        ]
      }
    }));

    const zoomBtn = findNodes(
      tree,
      (el) => el.type === 'button' && el.props['aria-label'] === '放大题目配图 1'
    )[0]!;
    (zoomBtn.props.onClick as () => void)();
    rerender();
    expect(isPracticeV3LightboxOpen()).toBe(true);

    env.keyDown('a');
    env.keyDown('j');
    env.keyDown('p');
    await flushMicrotasks();
    expect(onPatchItem).not.toHaveBeenCalled();
    expect(onPinIssue).not.toHaveBeenCalled();

    // Esc closes the lightbox.
    env.keyDown('Escape');
    rerender();
    expect(isPracticeV3LightboxOpen()).toBe(false);

    // Re-open and change resetKey -> auto-closes.
    (zoomBtn.props.onClick as () => void)();
    rerender();
    expect(isPracticeV3LightboxOpen()).toBe(true);
    currentKey = 'q_2';
    rerender();
    expect(isPracticeV3LightboxOpen()).toBe(false);
  });
});

describe('R3 #8 — resuming a draft preserves question 8 across async paper fetch', () => {
  it('restores index 7 (question 8) without overwriting localStorage with 0', async () => {
    const paper = makeTenQuestionPaper('paper_resume_8');
    env.window.localStorage.setItem('practice-v3-last-draft', paper.paper.id);
    writeSavedPaperIndex(paper.paper.id, 7);

    let resolvePaper!: (res: { ok: true; data: PaperDetailV3 }) => void;
    const base = createInMemoryPracticeV3Client();
    const client: PracticeV3Client = {
      ...base,
      getPaper: () =>
        new Promise((resolve) => {
          resolvePaper = resolve;
        })
    };

    let current = renderTree(() => ({
      type: PracticeV3Root,
      props: { client, initialTab: 'arena' }
    }));
    await flushMicrotasks();
    current = rerender();

    // Before clicking resume, saved index must remain 7.
    expect(readSavedPaperIndex(paper.paper.id)).toBe(7);
    const resumeBtn = findNodes(
      current,
      (el) => el.type === 'button' && textOf(el).includes('继续上次草稿')
    )[0]!;
    (resumeBtn.props.onClick as () => void)();
    await flushMicrotasks();
    expect(readSavedPaperIndex(paper.paper.id)).toBe(7);

    resolvePaper({ ok: true, data: paper });
    await flushMicrotasks(15);
    current = rerender();

    expect(readSavedPaperIndex(paper.paper.id)).toBe(7);
    const progress = findNodes(
      current,
      (el) => el.type === 'span' && el.props['aria-label'] === '答题进度'
    )[0]!;
    expect(textOf(progress).replace(/\s+/g, '')).toBe('8/10');
  });
});

describe('R3 #10 — /issues/:id broadcast refreshes open blackboard with monotonic sequence guard', () => {
  it('ignores out-of-order stale blackboard responses so the latest MCP reply wins', async () => {
    const base = createInMemoryPracticeV3Client();
    const initialBoard = (await base.getBlackboard()) as {
      ok: true;
      data: {
        batches: Array<{ id: string }>;
        currentBatchId: string;
        cards: Array<{ id: string; latestReply: { id: string; issueId: string; body: string; actor: 'agent'; createdAt: string } | null }>;
      };
    };
    const pendingBoards: Array<(val: { ok: true; data: typeof initialBoard.data }) => void> = [];
    let callCount = 0;
    const client: PracticeV3Client = {
      ...base,
      getBlackboard: () => {
        callCount += 1;
        if (callCount === 1) return Promise.resolve(initialBoard);
        return new Promise((resolve) => {
          pendingBoards.push(resolve);
        });
      }
    };

    renderTree(() => ({
      type: PracticeV3Root,
      props: { client, initialTab: 'blackboard' }
    }));
    await flushMicrotasks();
    rerender();

    // Two overlapping /issues/:id broadcasts.
    env.emitChanged('/issues/issue_demo_1');
    env.emitChanged('/issues/issue_demo_1');
    expect(pendingBoards).toHaveLength(2);

    const newerBoard = {
      ...initialBoard.data,
      cards: initialBoard.data.cards.map((card, idx) =>
        idx === 0
          ? {
              ...card,
              latestReply: {
                id: 'reply_new',
                issueId: 'issue_demo_1',
                body: '最新回复 V2',
                actor: 'agent' as const,
                createdAt: '2026-12-30T10:05:00.000Z'
              }
            }
          : card
      )
    };
    const staleBoard = {
      ...initialBoard.data,
      cards: initialBoard.data.cards.map((card, idx) =>
        idx === 0
          ? {
              ...card,
              latestReply: {
                id: 'reply_old',
                issueId: 'issue_demo_1',
                body: '过时回复 V1',
                actor: 'agent' as const,
                createdAt: '2026-12-30T10:04:00.000Z'
              }
            }
          : card
      )
    };

    // Newer finishes FIRST, stale finishes SECOND.
    pendingBoards[1]!({ ok: true, data: newerBoard });
    await flushMicrotasks();
    pendingBoards[0]!({ ok: true, data: staleBoard });
    await flushMicrotasks();

    const current = rerender();
    const html = textOf(current);
    expect(html).toContain('最新回复 V2');
    expect(html).not.toContain('过时回复 V1');
  });
});

describe('R3 #9 — issues flow load more preserves selected issue and total count', () => {
  it('loads pending item beyond 200 answered items and appends page 2 without dropping selection', async () => {
    const base = createInMemoryPracticeV3Client();
    const baseIssues = (await base.listIssues()) as {
      ok: true;
      data: { items: Array<Record<string, unknown>> };
    };
    const template = baseIssues.data.items[0]!;
    const makeIssue = (id: string, status: 'answered' | 'pending' | 'resolved', text: string) => ({
      ...template,
      id,
      status,
      questionText: text
    });
    const answered = Array.from({ length: 200 }, (_, idx) =>
      makeIssue(`ans_${idx + 1}`, 'answered', `已答 ${idx + 1}`)
    );
    const pending = makeIssue('pend_201', 'pending', '第 201 位待解答');
    const resolved = Array.from({ length: 10 }, (_, idx) =>
      makeIssue(`res_${idx + 1}`, 'resolved', `已解决 ${idx + 1}`)
    );
    const all = [...answered, pending, ...resolved];
    const client: PracticeV3Client = {
      ...base,
      listIssues: async (filter) => {
        if (filter?.status === 'pending') {
          return {
            ok: true,
            data: { items: [pending] as never, total: 1, page: 1, pageSize: 200 }
          };
        }
        const page = filter?.page ?? 1;
        const pageSize = filter?.pageSize ?? 50;
        const start = (page - 1) * pageSize;
        return {
          ok: true,
          data: {
            items: all.slice(start, start + pageSize) as never,
            total: all.length,
            page,
            pageSize
          }
        };
      }
    };

    renderTree(() => ({
      type: PracticeV3Root,
      props: { client, initialTab: 'issues' }
    }));
    await flushMicrotasks(15);
    let current = rerender();

    // Pending issue is immediately reachable and header shows 201/211.
    const pendingBtn = findNodes(
      current,
      (el) => el.type === 'button' && el.props['data-issue-id'] === 'pend_201'
    )[0]!;
    expect(pendingBtn).toBeDefined();
    expect(textOf(current)).toContain('201/211');

    // Select the pending issue, then load more.
    (pendingBtn.props.onClick as () => void)();
    current = rerender();
    const loadMoreBtn = findNodes(
      current,
      (el) => el.type === 'button' && textOf(el).includes('加载更多')
    )[0]!;
    (loadMoreBtn.props.onClick as () => void)();
    await flushMicrotasks(15);
    current = rerender();

    const focusCard = findNodes(
      current,
      (el) => el.type === 'article' && el.props['data-testid'] === 'pv3-issue-focus'
    )[0]!;
    expect(focusCard.props['data-issue-id']).toBe('pend_201');
    expect(
      findNodes(current, (el) => el.type === 'button' && el.props['data-issue-id'] === 'res_10')
    ).toHaveLength(1);
    expect(textOf(current)).toContain('211');
  });
});
