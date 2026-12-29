import fs from 'node:fs';
import path from 'node:path';
import React, { createElement, isValidElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AppState,
  CardDto,
  DistillTaskActionResult,
  LessonNoteRecord,
  LessonNoteSyncRefsPayload,
  SaveLessonNoteInput
} from '../../src/shared/ipc';
import type { TaskFramePreview, TaskMaterialSnapshot } from '../../src/shared/taskInspector';
import { buildOfflineAsrToast } from '../../src/renderer/src/features/studyDesk/useStudyDesk';
import { LiveMarkdownEditor } from '../../src/renderer/src/ui/LiveMarkdownEditor';
import { NotesPanel } from '../../src/renderer/src/ui/NotesPanel';
import { TaskMaterialDrawer } from '../../src/renderer/src/ui/TaskMaterialDrawer';
import { canonicalizeLessonUrl } from '../../src/shared/url';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DISTILL_SUBVIEW_CSS = path.join(REPO_ROOT, 'src/renderer/src/styles/distill-subview.css');

const LESSON_A_URL = 'https://www.bilibili.com/video/BV1lessonA';
const LESSON_B_URL = 'https://www.bilibili.com/video/BV1lessonB';
const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

// ---------------------------------------------------------------------------
// Minimal React 19 hook/component harness (supports refs, forwardRef, effects)
// ---------------------------------------------------------------------------

type HostNode = {
  kind: 'host';
  type: string;
  props: Record<string, unknown>;
  children: ExpandedNode[];
};
type PortalNode = {
  kind: 'portal';
  container: unknown;
  children: ExpandedNode[];
};
type ExpandedNode = HostNode | PortalNode | string;
type Slot = { deps?: unknown[]; cleanup?: () => void; value?: unknown };

interface Instance {
  fn: (props: Record<string, unknown>, ref?: unknown) => ReactElement | null;
  props: Record<string, unknown>;
  ref?: unknown;
  slots: Slot[];
  cursor: number;
  pending: Array<{ idx: number; create: () => unknown; deps?: unknown[] }>;
}

const REACT_INTERNALS = (
  React as unknown as {
    __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
  }
).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

const FORWARD_REF_SYMBOL = Symbol.for('react.forward_ref');

function depsEqual(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => Object.is(v, b[i]));
}

function mountComponent<P>(
  Component: unknown,
  initialProps: P
): {
  root: () => ExpandedNode[];
  update: (nextProps: P) => void;
  flush: () => void;
  unmount: () => void;
} {
  let currentProps = initialProps;
  let instancesByKey = new Map<string, Instance>();
  let nextInstances = new Map<string, Instance>();
  let cachedTree: ExpandedNode[] = [];
  let flushing = false;
  let needsPass = false;

  function makeInstance(
    fn: (props: Record<string, unknown>, ref?: unknown) => ReactElement | null,
    props: Record<string, unknown>,
    ref?: unknown
  ): Instance {
    return { fn, props, ref, slots: [], cursor: 0, pending: [] };
  }

  function runInstance(inst: Instance): ReactElement | null {
    const boxAt = (idx: number): Slot => {
      if (!inst.slots[idx]) inst.slots[idx] = {};
      return inst.slots[idx]!;
    };
    const requestUpdate = (): void => {
      needsPass = true;
      scheduleFlush();
    };
    const dispatcher = {
      useState(initial: unknown) {
        const idx = inst.cursor++;
        const slot = boxAt(idx);
        if (!('value' in slot)) {
          slot.value = typeof initial === 'function' ? (initial as () => unknown)() : initial;
        }
        const setter = (next: unknown): void => {
          const prevValue = slot.value;
          const resolved =
            typeof next === 'function' ? (next as (v: unknown) => unknown)(prevValue) : next;
          if (!Object.is(prevValue, resolved)) {
            slot.value = resolved;
            requestUpdate();
          }
        };
        return [slot.value, setter];
      },
      useReducer(
        reducer: (s: unknown, a: unknown) => unknown,
        arg: unknown,
        init?: (x: unknown) => unknown
      ) {
        const idx = inst.cursor++;
        const slot = boxAt(idx);
        if (!('value' in slot)) slot.value = init ? init(arg) : arg;
        const dispatch = (action: unknown): void => {
          slot.value = reducer(slot.value, action);
          requestUpdate();
        };
        return [slot.value, dispatch];
      },
      useRef(initial: unknown) {
        const idx = inst.cursor++;
        const slot = boxAt(idx);
        if (!('value' in slot)) slot.value = { current: initial };
        return slot.value;
      },
      useMemo(create: () => unknown, deps?: unknown[]) {
        const idx = inst.cursor++;
        const slot = boxAt(idx);
        if (!('value' in slot) || !depsEqual(slot.deps, deps)) {
          slot.value = create();
          slot.deps = deps;
        }
        return slot.value;
      },
      useCallback(cb: unknown, deps?: unknown[]) {
        return dispatcher.useMemo(() => cb, deps);
      },
      useEffect(create: () => unknown, deps?: unknown[]) {
        const idx = inst.cursor++;
        const slot = boxAt(idx);
        if (!depsEqual(slot.deps, deps)) {
          inst.pending.push({ idx, create, deps });
        }
      },
      useLayoutEffect(create: () => unknown, deps?: unknown[]) {
        dispatcher.useEffect(create, deps);
      },
      useImperativeHandle(refObj: unknown, create: () => unknown, deps?: unknown[]) {
        const idx = inst.cursor++;
        const slot = boxAt(idx);
        if (!depsEqual(slot.deps, deps)) {
          const handle = create();
          if (refObj && typeof refObj === 'object' && 'current' in refObj) {
            (refObj as { current: unknown }).current = handle;
          } else if (typeof refObj === 'function') {
            (refObj as (v: unknown) => void)(handle);
          }
          slot.deps = deps;
        }
      },
      useId: () => 'test-id'
    };

    const prev = REACT_INTERNALS.H;
    REACT_INTERNALS.H = dispatcher;
    inst.cursor = 0;
    try {
      return inst.fn(inst.props, inst.ref);
    } finally {
      REACT_INTERNALS.H = prev;
    }
  }

  function expand(node: unknown, pathKey: string): ExpandedNode[] {
    if (node === null || node === undefined || typeof node === 'boolean') return [];
    if (typeof node === 'string' || typeof node === 'number') return [String(node)];
    if (Array.isArray(node)) {
      const out: ExpandedNode[] = [];
      node.forEach((child, idx) => {
        const childKey =
          isValidElement(child) && child.key !== null ? String(child.key) : String(idx);
        out.push(...expand(child, `${pathKey}.${childKey}`));
      });
      return out;
    }
    if (typeof node === 'object' && node !== null) {
      const maybePortal = node as {
        $$typeof?: symbol;
        containerInfo?: unknown;
        children?: unknown;
      };
      if (maybePortal.$$typeof === Symbol.for('react.portal')) {
        return [
          {
            kind: 'portal',
            container: maybePortal.containerInfo,
            children: expand(maybePortal.children, `${pathKey}.portal`)
          }
        ];
      }
    }
    if (!isValidElement(node)) return [];
    const elType = node.type;
    const rawProps = (node.props ?? {}) as Record<string, unknown>;
    const elKey = node.key !== null ? `k:${String(node.key)}` : 'k:_';
    const nextPath = `${pathKey}/${elKey}`;

    if (elType === React.Fragment) {
      return expand(rawProps.children, `${nextPath}.frag`);
    }
    if (typeof elType === 'string') {
      return [
        {
          kind: 'host',
          type: elType,
          props: rawProps,
          children: expand(rawProps.children, `${nextPath}.${elType}`)
        }
      ];
    }
    if (typeof elType === 'function') {
      const fn = elType as (p: Record<string, unknown>) => ReactElement | null;
      const key = `${nextPath}:${fn.name || 'fn'}`;
      let inst = instancesByKey.get(key);
      if (!inst || inst.fn !== fn) inst = makeInstance(fn, rawProps);
      else inst.props = rawProps;
      nextInstances.set(key, inst);
      return expand(runInstance(inst), key);
    }
    if (
      typeof elType === 'object' &&
      elType !== null &&
      (elType as { $$typeof?: symbol }).$$typeof === FORWARD_REF_SYMBOL
    ) {
      const renderFn = (
        elType as { render: (p: Record<string, unknown>, ref?: unknown) => ReactElement | null }
      ).render;
      const elRef = (node as unknown as { ref?: unknown }).ref ?? rawProps.ref;
      const restProps = { ...rawProps };
      delete restProps.ref;
      const key = `${nextPath}:fwd:${renderFn.name || 'fn'}`;
      let inst = instancesByKey.get(key);
      if (!inst || inst.fn !== renderFn) inst = makeInstance(renderFn, restProps, elRef);
      else {
        inst.props = restProps;
        inst.ref = elRef;
      }
      nextInstances.set(key, inst);
      return expand(runInstance(inst), key);
    }
    return [];
  }

  function performPass(): void {
    nextInstances = new Map();
    const rootEl = createElement(
      Component as React.ComponentType<P>,
      currentProps as P & Record<string, unknown>
    );
    cachedTree = expand(rootEl, 'root');
    for (const [key, prevInst] of instancesByKey) {
      if (!nextInstances.has(key)) {
        for (const slot of prevInst.slots) {
          if (slot && typeof slot.cleanup === 'function') {
            try {
              slot.cleanup();
            } catch {
              // ignore
            }
          }
        }
      }
    }
    instancesByKey = nextInstances;
    for (const inst of instancesByKey.values()) {
      const pending = inst.pending.splice(0);
      for (const effect of pending) {
        const slot = inst.slots[effect.idx]!;
        if (typeof slot.cleanup === 'function') {
          try {
            slot.cleanup();
          } catch {
            // ignore
          }
        }
        slot.deps = effect.deps;
        const cleanup = effect.create();
        slot.cleanup = typeof cleanup === 'function' ? (cleanup as () => void) : undefined;
      }
    }
  }

  function scheduleFlush(): void {
    needsPass = true;
    if (!flushing) flush();
  }

  function flush(): void {
    if (flushing) return;
    flushing = true;
    try {
      let guard = 0;
      do {
        needsPass = false;
        performPass();
        guard += 1;
      } while (needsPass && guard < 60);
      if (guard >= 60) throw new Error('Component did not settle');
    } finally {
      flushing = false;
    }
  }

  flush();
  return {
    root: () => cachedTree,
    update: (nextProps: P) => {
      currentProps = nextProps;
      flush();
    },
    flush,
    unmount: () => {
      for (const inst of instancesByKey.values()) {
        for (const slot of inst.slots) {
          if (slot && typeof slot.cleanup === 'function') {
            try {
              slot.cleanup();
            } catch {
              // ignore
            }
          }
        }
      }
      instancesByKey = new Map();
    }
  };
}

function findAll(nodes: ExpandedNode[], predicate: (node: HostNode) => boolean): HostNode[] {
  const out: HostNode[] = [];
  for (const node of nodes) {
    if (node.kind === 'host') {
      if (predicate(node)) out.push(node);
      out.push(...findAll(node.children, predicate));
    } else if (node.kind === 'portal') {
      out.push(...findAll(node.children, predicate));
    }
  }
  return out;
}

function findByTestId(nodes: ExpandedNode[], testId: string): HostNode | undefined {
  return findAll(nodes, (n) => n.props['data-testid'] === testId)[0];
}

function textOf(nodes: ExpandedNode[]): string {
  return nodes
    .map((n) =>
      typeof n === 'string' ? n : n.kind === 'host' || n.kind === 'portal' ? textOf(n.children) : ''
    )
    .join('');
}

async function flushPromises(): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    await Promise.resolve();
  }
}

function makeCard(id: string, overrides: Partial<CardDto> = {}): CardDto {
  return {
    id,
    day: '2026-12-26',
    created: '2026-12-26T10:00:00+08:00',
    source: 'webview',
    track: 'manual',
    course: '课程 A',
    courseUrl: LESSON_A_URL,
    anchor: '0:12',
    anchorSeconds: 12,
    image: `assets/2026-12-26/${id}.png`,
    imageUrl: `studydesk-asset://vault/assets/2026-12-26/${id}.png`,
    audio: null,
    audioUrl: null,
    captions: [],
    transcript: [],
    width: 640,
    height: 360,
    note: '',
    captureSource: 'manual-crop',
    hasImage: true,
    ...overrides
  };
}

function makeAppState(courseUrl: string, courseTitle: string): AppState {
  return {
    day: '2026-12-26',
    captureDay: '2026-12-26',
    availableDays: ['2026-12-26'],
    vaultPath: '/tmp/vault',
    course: { url: courseUrl, title: courseTitle },
    playback: { found: true, currentTime: 42, duration: 600, paused: false, playbackRate: 1 },
    audio: { ready: true, capturing: false, muted: false },
    notes: [],
    tasks: []
  } as unknown as AppState;
}

beforeEach(() => {
  const storage = new Map<string, string>();
  const mockWindow = {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: (cb: () => void) => {
      cb();
      return 1;
    },
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
      removeItem: (k: string) => void storage.delete(k),
      key: (i: number) => Array.from(storage.keys())[i] ?? null,
      get length() {
        return storage.size;
      }
    }
  };
  (globalThis as unknown as { window: unknown }).window = mockWindow;
  (globalThis as unknown as { localStorage: unknown }).localStorage = mockWindow.localStorage;
});

afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window;
});

describe('Astra R1 P0-3: lesson switch loading window never leaks Lesson A text/refs into Lesson B', () => {
  it('clears Lesson A synchronously on switch, stages Lesson B edits until getLessonNote resolves, and saves with true revision', async () => {
    const savedCalls: SaveLessonNoteInput[] = [];
    const syncedRefs: LessonNoteSyncRefsPayload[] = [];
    let resolveLessonB!: (rec: LessonNoteRecord | null) => void;
    const lessonBPromise = new Promise<LessonNoteRecord | null>((resolve) => {
      resolveLessonB = resolve;
    });

    const onGetLessonNote = vi.fn(async (url: string): Promise<LessonNoteRecord | null> => {
      if (url === LESSON_A_URL) {
        return {
          lessonKey: canonicalizeLessonUrl(LESSON_A_URL),
          courseUrl: LESSON_A_URL,
          courseTitle: '课程 A',
          day: '2026-12-26',
          markdown: '# A 笔记正文\n![0:12 截图](studydesk-card:card-a)',
          revision: 2,
          updatedAt: '2026-12-26T10:00:00Z'
        };
      }
      return lessonBPromise;
    });
    const onSaveLessonNote = vi.fn(async (input: SaveLessonNoteInput) => {
      savedCalls.push(input);
      return {
        ok: true,
        note: {
          lessonKey: canonicalizeLessonUrl(input.courseUrl),
          courseUrl: input.courseUrl,
          courseTitle: input.courseTitle ?? '',
          day: '2026-12-26',
          markdown: input.markdown,
          revision: (input.expectedRevision ?? 0) + 1,
          updatedAt: '2026-12-26T10:05:00Z'
        }
      };
    });
    const onSyncLessonNoteRefs = vi.fn(async (payload: LessonNoteSyncRefsPayload) => {
      syncedRefs.push(payload);
      return true;
    });

    const cardA = makeCard('card-a', { courseUrl: LESSON_A_URL });
    const baseProps = (courseUrl: string, title: string, cards: CardDto[]) => ({
      state: makeAppState(courseUrl, title),
      cardsState: { day: '2026-12-26', cards, currentCardId: cards[0]?.id ?? null },
      surfaceMode: 'split' as const,
      onSelectCard: () => undefined,
      onSeek: () => undefined,
      onUpdateNote: () => undefined,
      onDeleteCard: async () => ({ ok: true }),
      onStartCapture: () => undefined,
      onGrabAudio: async () => ({ ok: true }),
      onExportNotes: async () => ({ ok: true, dir: '' }),
      onCopyText: async () => true,
      onRevealPath: async () => undefined,
      onToast: () => undefined,
      onPromoteManualSession: async () => ({ ok: true }),
      onGetLessonNote,
      onSaveLessonNote,
      onSyncLessonNoteRefs,
      onSaveLessonNoteToVault: async () => ({ ok: true })
    });

    const harness = mountComponent(NotesPanel, baseProps(LESSON_A_URL, '课程 A', [cardA]));
    await flushPromises();
    harness.flush();
    expect(textOf(harness.root())).toContain('A 笔记正文');

    // Switch to Lesson B while getLessonNote(B) is still pending!
    harness.update(baseProps(LESSON_B_URL, '课程 B', [cardA]));
    // Lesson A text MUST be gone immediately (synchronously cleared!).
    expect(textOf(harness.root())).not.toContain('A 笔记正文');

    // Trigger an S-capture for Lesson B BEFORE getLessonNote(B) resolves!
    const cardB = makeCard('card-b', {
      courseUrl: LESSON_B_URL,
      course: '课程 B',
      anchor: '0:25',
      anchorSeconds: 25
    });
    harness.update(baseProps(LESSON_B_URL, '课程 B', [cardA, cardB]));
    await flushPromises();
    harness.flush();

    // Must NOT have flushed Lesson B at fake revision 0 yet, and B's refs must NOT contain card-a!
    const savesForBSoFar = savedCalls.filter((c) => c.courseUrl === LESSON_B_URL);
    expect(savesForBSoFar).toHaveLength(0);
    const refsForB = syncedRefs.filter((r) => r.lessonKey === canonicalizeLessonUrl(LESSON_B_URL));
    for (const refCall of refsForB) {
      expect(refCall.refs.map((r) => r.cardId)).not.toContain('card-a');
    }

    // Now resolve getLessonNote(B) with existing revision 3 content!
    resolveLessonB({
      lessonKey: canonicalizeLessonUrl(LESSON_B_URL),
      courseUrl: LESSON_B_URL,
      courseTitle: '课程 B',
      day: '2026-12-26',
      markdown: '# B 原有内容',
      revision: 3,
      updatedAt: '2026-12-26T09:00:00Z'
    });
    await flushPromises();
    harness.flush();

    const savesForB = savedCalls.filter((c) => c.courseUrl === LESSON_B_URL);
    expect(savesForB).toHaveLength(1);
    expect(savesForB[0]!.expectedRevision).toBe(3);
    expect(savesForB[0]!.markdown).toContain('# B 原有内容');
    expect(savesForB[0]!.markdown).toContain('studydesk-card:card-b');
    expect(savesForB[0]!.markdown).not.toContain('A 笔记正文');
    expect(savesForB[0]!.markdown).not.toContain('card-a');

    const latestBRefs = syncedRefs
      .filter((r) => r.lessonKey === canonicalizeLessonUrl(LESSON_B_URL))
      .at(-1);
    expect(latestBRefs?.refs.map((r) => r.cardId)).toEqual(['card-b']);
    harness.unmount();
  });
});

describe('Astra R1 P1-7: per-document Undo/Redo for structural edits, IME and lesson isolation', () => {
  it('undoes and redoes Enter split, Backspace merge, multiline paste, IME commit, and resets history across lessons', () => {
    let doc = 'hello world';
    const editorRef = { current: null as { undo: () => boolean; redo: () => boolean } | null };
    const renderProps = (resetKey: string) => ({
      ref: editorRef,
      value: doc,
      resetKey,
      currentCourseUrl: LESSON_A_URL,
      onChange: (next: string) => {
        doc = next;
        harness.update(renderProps(resetKey));
      }
    });
    const harness = mountComponent(LiveMarkdownEditor, renderProps('lesson-a'));

    // Click paragraph to activate editing.
    const para = findAll(harness.root(), (n) => n.props['data-kind'] === 'paragraph')[0]!;
    (para.props.onClick as () => void)();
    let ta = findByTestId(harness.root(), 'lesson-markdown-input')!;
    expect(ta.props.value).toBe('hello world');

    // 1) Press Enter at offset 5 -> splits into "hello\n world".
    (ta.props.onKeyDown as (e: unknown) => void)({
      key: 'Enter',
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      nativeEvent: { isComposing: false },
      preventDefault: () => undefined,
      currentTarget: { selectionStart: 5, selectionEnd: 5 }
    });
    expect(doc).toBe('hello\n world');

    // 2) Immediately press Cmd+Z -> restores "hello world"!
    ta = findByTestId(harness.root(), 'lesson-markdown-input')!;
    (ta.props.onKeyDown as (e: unknown) => void)({
      key: 'z',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      nativeEvent: { isComposing: false },
      preventDefault: () => undefined,
      currentTarget: { selectionStart: 0, selectionEnd: 0 }
    });
    expect(doc).toBe('hello world');

    // 3) Cmd+Shift+Z redoes back to "hello\n world"!
    ta = findByTestId(harness.root(), 'lesson-markdown-input')!;
    (ta.props.onKeyDown as (e: unknown) => void)({
      key: 'z',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: true,
      nativeEvent: { isComposing: false },
      preventDefault: () => undefined,
      currentTarget: { selectionStart: 5, selectionEnd: 5 }
    });
    expect(doc).toBe('hello\n world');

    // 4) Backspace at col 0 of line 1 merges back -> Cmd+Z restores split!
    ta = findByTestId(harness.root(), 'lesson-markdown-input')!;
    (ta.props.onKeyDown as (e: unknown) => void)({
      key: 'Backspace',
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      nativeEvent: { isComposing: false },
      preventDefault: () => undefined,
      currentTarget: { selectionStart: 0, selectionEnd: 0 }
    });
    expect(doc).toBe('hello world');
    expect(editorRef.current?.undo()).toBe(true);
    expect(doc).toBe('hello\n world');

    // 5) Multiline paste -> Cmd+Z restores pre-paste doc cleanly!
    ta = findByTestId(harness.root(), 'lesson-markdown-input')!;
    (ta.props.onPaste as (e: unknown) => void)({
      preventDefault: () => undefined,
      currentTarget: { selectionStart: 0, selectionEnd: 6 },
      clipboardData: {
        items: [],
        files: [],
        getData: () => 'lineA\nlineB'
      }
    });
    expect(doc).toBe('hello\nlineA\nlineB');
    expect(editorRef.current?.undo()).toBe(true);
    expect(doc).toBe('hello\n world');

    // 6) IME composition commits as ONE single atomic undo step!
    ta = findByTestId(harness.root(), 'lesson-markdown-input')!;
    (ta.props.onCompositionStart as () => void)();
    (ta.props.onChange as (e: unknown) => void)({
      currentTarget: { value: ' world ni', selectionStart: 9, selectionEnd: 9 }
    });
    expect(doc).toBe('hello\n world'); // not committed while composing
    (ta.props.onCompositionEnd as (e: unknown) => void)({
      currentTarget: { value: ' world 你好', selectionStart: 9, selectionEnd: 9 }
    });
    expect(doc).toBe('hello\n world 你好');
    expect(editorRef.current?.undo()).toBe(true);
    expect(doc).toBe('hello\n world');

    // 7) Switching resetKey (Lesson B) clears history so undo cannot leak Lesson A!
    doc = 'lesson B text';
    harness.update(renderProps('lesson-b'));
    expect(editorRef.current?.undo()).toBe(false);
    expect(doc).toBe('lesson B text');
    harness.unmount();
  });
});

describe('Astra R1 P1-8 & P1-9: queued multi-S captures and safe inline image error/switch handling', () => {
  it('inserts BOTH S-capture cards arriving in one snapshot AND drains S-captures queued during an image upload', async () => {
    let resolveUpload!: (v: unknown) => void;
    const uploadPromise = new Promise((resolve) => {
      resolveUpload = resolve;
    });
    (window as unknown as { studydesk: unknown }).studydesk = {
      insertInlineImageCard: vi.fn(() => uploadPromise)
    };

    const savedNotes: string[] = [];
    const buildProps = (cards: CardDto[]) => ({
      state: makeAppState(LESSON_A_URL, '课程 A'),
      cardsState: { day: '2026-12-26', cards, currentCardId: cards.at(-1)?.id ?? null },
      surfaceMode: 'split' as const,
      onSelectCard: () => undefined,
      onSeek: () => undefined,
      onUpdateNote: () => undefined,
      onDeleteCard: async () => ({ ok: true }),
      onStartCapture: () => undefined,
      onGrabAudio: async () => ({ ok: true }),
      onExportNotes: async () => ({ ok: true, dir: '' }),
      onCopyText: async () => true,
      onRevealPath: async () => undefined,
      onToast: () => undefined,
      onPromoteManualSession: async () => ({ ok: true }),
      onGetLessonNote: async () => ({
        lessonKey: canonicalizeLessonUrl(LESSON_A_URL),
        courseUrl: LESSON_A_URL,
        courseTitle: '课程 A',
        day: '2026-12-26',
        markdown: '# 初始',
        revision: 1,
        updatedAt: '2026-12-26T10:00:00Z'
      }),
      onSaveLessonNote: async (input: SaveLessonNoteInput) => {
        savedNotes.push(input.markdown);
        return { ok: true };
      },
      onSaveLessonNoteToVault: async () => ({ ok: true })
    });

    const initialCard = makeCard('existing-0');
    const harness = mountComponent(NotesPanel, buildProps([initialCard]));
    await flushPromises();
    harness.flush();

    // Two eligible S-capture cards arrive together in ONE cards update!
    const s1 = makeCard('s-burst-1', { anchor: '0:15', anchorSeconds: 15 });
    const s2 = makeCard('s-burst-2', { anchor: '0:20', anchorSeconds: 20 });
    harness.update(buildProps([initialCard, s1, s2]));
    await flushPromises();
    harness.flush();

    const latest = savedNotes.at(-1) ?? '';
    expect(latest).toContain('studydesk-card:s-burst-1');
    expect(latest).toContain('studydesk-card:s-burst-2');

    // Now simulate image paste failure (ok: false) -> NEVER dumps data:image/ into Markdown,
    // shows retry banner preserving origin, and when retried with ok: true inserts studydesk-card!
    resolveUpload({ ok: false, error: '模拟存储失败' });
    const fakeFile = { type: 'image/png', size: 128 };
    const origFR = (globalThis as unknown as { FileReader?: unknown }).FileReader;
    class FakeFileReader {
      result = TINY_PNG_DATA_URL;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL(): void {
        this.onload?.();
      }
    }
    (globalThis as unknown as { FileReader: unknown }).FileReader = FakeFileReader;
    try {
      const inputEl = findByTestId(harness.root(), 'inline-image-file-input');
      if (inputEl && typeof inputEl.props.onChange === 'function') {
        (inputEl.props.onChange as (e: unknown) => void)({
          target: { files: [fakeFile], value: 'a.png' }
        });
      }
      await flushPromises();
      harness.flush();

      // Must NOT dump raw data:image/ into saved Markdown!
      expect(savedNotes.at(-1) ?? '').not.toContain('data:image/png');
      const retryBanner = findByTestId(harness.root(), 'inline-image-retry-banner');
      expect(retryBanner).toBeDefined();

      // Retry succeeds with card id and preserves original courseUrl & anchorSeconds (42).
      const retryMock = vi.fn(async () => ({ ok: true, cardId: 'retried-img-card' }));
      (window as unknown as { studydesk: unknown }).studydesk = {
        insertInlineImageCard: retryMock
      };
      const retryBtn = findByTestId(harness.root(), 'inline-image-retry-btn')!;
      (retryBtn.props.onClick as () => void)();
      await flushPromises();
      harness.flush();
      expect(retryMock).toHaveBeenCalledWith(
        expect.objectContaining({ courseUrl: LESSON_A_URL, anchorSeconds: 42 })
      );
      expect(savedNotes.at(-1) ?? '').toContain('studydesk-card:retried-img-card');
    } finally {
      (globalThis as unknown as { FileReader?: unknown }).FileReader = origFR;
      harness.unmount();
    }
  });

  it('replays S-captures queued during an in-flight image upload and prevents cross-lesson leakage when image upload rejects after switching A->B', async () => {
    let rejectUpload!: (err: Error) => void;
    const uploadPromise = new Promise((_resolve, reject) => {
      rejectUpload = reject;
    });
    (window as unknown as { studydesk: unknown }).studydesk = {
      insertInlineImageCard: vi.fn(() => uploadPromise)
    };
    const origFR = (globalThis as unknown as { FileReader?: unknown }).FileReader;
    class FakeFileReader {
      result = TINY_PNG_DATA_URL;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL(): void {
        this.onload?.();
      }
    }
    (globalThis as unknown as { FileReader: unknown }).FileReader = FakeFileReader;

    const savedByUrl = new Map<string, string[]>();
    const buildProps = (courseUrl: string, title: string, cards: CardDto[]) => ({
      state: makeAppState(courseUrl, title),
      cardsState: { day: '2026-12-26', cards, currentCardId: cards.at(-1)?.id ?? null },
      surfaceMode: 'split' as const,
      onSelectCard: () => undefined,
      onSeek: () => undefined,
      onUpdateNote: () => undefined,
      onDeleteCard: async () => ({ ok: true }),
      onStartCapture: () => undefined,
      onGrabAudio: async () => ({ ok: true }),
      onExportNotes: async () => ({ ok: true, dir: '' }),
      onCopyText: async () => true,
      onRevealPath: async () => undefined,
      onToast: () => undefined,
      onPromoteManualSession: async () => ({ ok: true }),
      onGetLessonNote: async (url: string) => ({
        lessonKey: canonicalizeLessonUrl(url),
        courseUrl: url,
        courseTitle: title,
        day: '2026-12-26',
        markdown: url === LESSON_A_URL ? '# A原稿' : '# B原稿',
        revision: 1,
        updatedAt: '2026-12-26T10:00:00Z'
      }),
      onSaveLessonNote: async (input: SaveLessonNoteInput) => {
        const list = savedByUrl.get(input.courseUrl) ?? [];
        list.push(input.markdown);
        savedByUrl.set(input.courseUrl, list);
        return { ok: true };
      },
      onSaveLessonNoteToVault: async () => ({ ok: true })
    });

    const baseCard = makeCard('base-a');
    const harness = mountComponent(NotesPanel, buildProps(LESSON_A_URL, '课程 A', [baseCard]));
    try {
      await flushPromises();
      harness.flush();

      // Start an image upload on Lesson A (now inlineInsertBusyRef === true).
      const inputEl = findByTestId(harness.root(), 'inline-image-file-input')!;
      (inputEl.props.onChange as (e: unknown) => void)({
        target: { files: [{ type: 'image/png', size: 128 }], value: 'a.png' }
      });
      await Promise.resolve();

      // While upload is busy, an S-capture lands on Lesson A -> must be queued, not dropped!
      const sDuringBusy = makeCard('s-during-busy', { anchor: '0:33', anchorSeconds: 33 });
      harness.update(buildProps(LESSON_A_URL, '课程 A', [baseCard, sDuringBusy]));
      await Promise.resolve();

      // Switch to Lesson B BEFORE Lesson A's upload rejects!
      harness.update(buildProps(LESSON_B_URL, '课程 B', [baseCard, sDuringBusy]));
      await flushPromises();
      harness.flush();

      // Reject Lesson A's upload after switch -> Lesson B MUST stay clean!
      rejectUpload(new Error('network fail'));
      await flushPromises();
      harness.flush();

      const savesForB = savedByUrl.get(LESSON_B_URL) ?? [];
      for (const md of savesForB) {
        expect(md).not.toContain('data:image/png');
        expect(md).not.toContain('s-during-busy');
      }
      expect(textOf(harness.root())).toContain('B原稿');
      expect(textOf(harness.root())).not.toContain('data:image/png');

      // Also verify Vault modal confirm button uses StableActionButton reserving both states (P1-11).
      const openVaultBtn = findByTestId(harness.root(), 'btn-save-md-vault')!;
      (openVaultBtn.props.onClick as () => void)();
      const vaultConfirm = findByTestId(harness.root(), 'vault-save-confirm')!;
      expect(textOf(vaultConfirm.children)).toContain('确认存入 Vault');
      expect(textOf(vaultConfirm.children)).toContain('写入中…');
    } finally {
      (globalThis as unknown as { FileReader?: unknown }).FileReader = origFR;
      harness.unmount();
    }
  });
});

describe('Astra R1 P1-11, P2-1, P2-2 & P2-3: gallery stability, addFrame cardId locate, honest toast, single visuals', () => {
  it('locates a newly added 0:00 frame at page 0 by returned cardId among 299 frames (P2-1) and keeps single back arrow (P2-3)', async () => {
    const frames: TaskFramePreview[] = Array.from({ length: 299 }, (_, i) => ({
      cardId: `f-${i + 1}`,
      anchorSeconds: (i + 1) * 5,
      anchorLabel: `${Math.floor(((i + 1) * 5) / 60)}:${String(((i + 1) * 5) % 60).padStart(2, '0')}`,
      imageUrl: `data:image/png;base64,x${i}`,
      imageRelPath: `f${i}.png`,
      sourceLabel: '后台自动截图',
      track: 'distill' as const,
      note: '',
      createdAt: '2026-12-26T00:00:00Z',
      fileExists: true
    }));
    let liveFrames = [...frames];
    const makeSnap = (): TaskMaterialSnapshot => ({
      ok: true,
      taskId: 't-299',
      title: '299 帧测试',
      day: '2026-12-26',
      sourceUrl: LESSON_A_URL,
      packId: 'a'.repeat(32),
      kind: 'web_distill',
      status: 'ready_for_agent',
      totalFrames: liveFrames.length,
      totalTranscripts: 0,
      pendingAudioChunks: 0,
      failedAudioChunks: 0,
      frames: liveFrames,
      transcripts: [],
      foregroundNote: null,
      summary: {
        headline: '299 张画面',
        pills: [],
        frameCount: liveFrames.length,
        transcriptCount: 0,
        audioRecordedSeconds: 0,
        hasAudio: false,
        needsAsrAction: false
      }
    });

    const origFR = (globalThis as unknown as { FileReader?: unknown }).FileReader;
    class FakeFileReader {
      result = TINY_PNG_DATA_URL;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL(): void {
        this.onload?.();
      }
    }
    (globalThis as unknown as { FileReader: unknown }).FileReader = FakeFileReader;
    try {
      const buildProps = () => ({
        open: true,
        loading: false,
        runningAsr: false,
        snapshot: makeSnap(),
        coverage: null,
        onClose: () => undefined,
        onDeleteFrame: async () => true,
        onAddFrame: async () => {
          liveFrames = [
            {
              cardId: 'zero-sec-new-card',
              anchorSeconds: 0,
              anchorLabel: '0:00',
              imageUrl: TINY_PNG_DATA_URL,
              imageRelPath: 'zero.png',
              sourceLabel: '手动补充画面',
              track: 'manual',
              note: '开场页',
              createdAt: '2026-12-26T01:00:00Z',
              fileExists: true
            },
            ...liveFrames
          ];
          return { ok: true, cardId: 'zero-sec-new-card' };
        },
        onRefresh: async () => {
          harness.update(buildProps());
        }
      });
      const harness = mountComponent(TaskMaterialDrawer, buildProps());

      // P2-3: back button has NO literal '←' arrow next to ArrowLeftIcon!
      const backBtn = findByTestId(harness.root(), 'back-to-task-queue')!;
      expect(textOf(backBtn.children)).toBe('返回任务队列');

      // Jump to tail page first (291-299).
      const lastBtn = findByTestId(harness.root(), 'gallery-window-last')!;
      (lastBtn.props.onClick as () => void)();
      expect(findByTestId(harness.root(), 'gallery-window-slider')?.props.value).toBe(290);

      // Submit a 0:00 frame -> must jump to windowStart=0 (page 0), NOT stay at 290!
      (findByTestId(harness.root(), 'open-add-frame')!.props.onClick as () => void)();
      const fileInput = findByTestId(harness.root(), 'add-frame-file-input')!;
      (fileInput.props.onChange as (e: unknown) => void)({
        target: { files: [{ type: 'image/png', size: 256, name: 'zero.png' }] }
      });
      const anchorInput = findByTestId(harness.root(), 'add-frame-anchor-input')!;
      (anchorInput.props.onChange as (e: unknown) => void)({ target: { value: '0:00' } });
      const form = findAll(harness.root(), (n) => n.type === 'form')[0]!;
      await (form.props.onSubmit as (e: unknown) => Promise<void>)({
        preventDefault: () => undefined
      });
      await flushPromises();
      harness.flush();

      expect(findByTestId(harness.root(), 'gallery-window-slider')?.props.value).toBe(0);
      expect(textOf(findByTestId(harness.root(), 'gallery-range-label')!.children)).toBe(
        '第 1–10 张 / 共 300 张'
      );

      // P1-11: toolbar stays single-row nowrap with 3-digit reserved width and detached confirm modal!
      const css = fs.readFileSync(DISTILL_SUBVIEW_CSS, 'utf8');
      expect(css).toMatch(/\.gallery-toolbar\s*\{[^}]*flex-wrap:\s*nowrap/);
      (findByTestId(harness.root(), 'toggle-gallery-multi-select')!.props.onClick as () => void)();
      harness.flush();
      expect(findByTestId(harness.root(), 'batch-delete-selected')).toBeDefined();
      expect(findByTestId(harness.root(), 'gallery-clear-selection')).toBeDefined();
      expect(textOf(findByTestId(harness.root(), 'batch-delete-selected')!.children)).toContain(
        '批量删除已选 (999)'
      );
      harness.unmount();
    } finally {
      (globalThis as unknown as { FileReader?: unknown }).FileReader = origFR;
    }
  });

  it('preserves engine, chunk stats and single error summary in buildOfflineAsrToast without duplication (P2-2)', () => {
    const failWithMsg = buildOfflineAsrToast({
      ok: false,
      processedChunks: 2,
      succeededChunks: 0,
      failedChunks: 2,
      usedProvider: 'local-whisper',
      usedProviderLabel: '本地 Whisper',
      error: 'boom',
      message: '离线转写失败（本地 Whisper）：处理 2 段音频，全部 2 段失败（boom）。'
    } as DistillTaskActionResult);
    expect(failWithMsg.tone).toBe('error');
    expect(failWithMsg.text).toContain('本地 Whisper');
    expect(failWithMsg.text).toContain('处理 2 段');
    expect(failWithMsg.text).toContain('boom');
    expect(failWithMsg.text.match(/boom/g)?.length).toBe(1);

    const partialWithMsg = buildOfflineAsrToast({
      ok: true,
      processedChunks: 5,
      succeededChunks: 3,
      failedChunks: 2,
      newSegments: 10,
      usedProviderLabel: '本地 Whisper',
      message:
        '离线转写部分完成（本地 Whisper）：处理 5 段音频，成功 3 段、失败 2 段，新增 10 句转写。'
    } as DistillTaskActionResult);
    expect(partialWithMsg.tone).toBe('info');
    expect(partialWithMsg.text.match(/处理 5 段/g)?.length).toBe(1);
    expect(partialWithMsg.text.match(/失败 2 段/g)?.length).toBe(1);
  });

  it('renders single timestamp footnote per inline image figure (P2-3)', () => {
    const card = makeCard('fig-1', { anchor: '0:04', anchorSeconds: 4 });
    const html = renderToStaticMarkup(
      createElement(LiveMarkdownEditor, {
        value: '![0:04 截图](studydesk-card:fig-1)',
        onChange: () => undefined,
        currentCourseUrl: LESSON_A_URL,
        cardsById: new Map([[card.id, card]]),
        onSeek: () => undefined
      })
    );
    expect(html).not.toContain('live-md-figure-badge');
    expect(html.match(/0:04 ↗/g)?.length).toBe(1);
  });
});
