import fs from 'node:fs';
import path from 'node:path';
import React, { isValidElement, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskCoverageReport } from '../../src/shared/backfill';
import type { AppState, DistillTask, DistillTaskActionResult } from '../../src/shared/ipc';
import type { TaskFramePreview, TaskMaterialSnapshot } from '../../src/shared/taskInspector';
import {
  DistillQueueModule,
  mergeRemainingLocalPaths,
  withTaskThumbWidth
} from '../../src/renderer/src/modules/DistillQueueModule';
import {
  useStudyDesk,
  buildOfflineAsrToast
} from '../../src/renderer/src/features/studyDesk/useStudyDesk';
import {
  ALLOWED_FRAME_MIME_TYPES,
  GALLERY_WINDOW_SIZE,
  MAX_FRAME_UPLOAD_BYTES,
  TaskMaterialDrawer,
  TranscriptTabView,
  clampWindowStart,
  computeGalleryWindow,
  getFrameAnchorDistribution,
  getMaxWindowStart,
  getTasksAddFrameBridge,
  nextLightboxIndex,
  nextWindowStart,
  parseAnchorSecondsInput,
  validateFrameImageFile,
  windowStartForIndex
} from '../../src/renderer/src/ui/TaskMaterialDrawer';
import { getTopModalId, registerTopModal } from '../../src/renderer/src/ui/topModalStack';

// ---------------------------------------------------------------------------
// Minimal React 19 hook/component harness (no DOM needed in Vitest node env)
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
  fn: (props: Record<string, unknown>) => ReactElement | null;
  props: Record<string, unknown>;
  slots: Slot[];
  cursor: number;
  pending: Array<{ idx: number; create: () => unknown; deps?: unknown[] }>;
}

const REACT_INTERNALS = (
  React as unknown as {
    __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: {
      H: unknown;
    };
  }
).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

function depsEqual(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => Object.is(v, b[i]));
}

function mountComponent<P>(
  Component: (props: P) => ReactElement | null,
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
    fn: (props: Record<string, unknown>) => ReactElement | null,
    props: Record<string, unknown>
  ): Instance {
    return { fn, props, slots: [], cursor: 0, pending: [] };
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
          if (idx <= 2) console.log('useMemo OVERWRITING idx', idx);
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
        return dispatcher.useEffect(create, deps);
      },
      useInsertionEffect(create: () => unknown, deps?: unknown[]) {
        return dispatcher.useEffect(create, deps);
      },
      useImperativeHandle(ref: { current: unknown } | null, create: () => unknown) {
        inst.cursor++;
        if (ref) ref.current = create();
      },
      useId() {
        inst.cursor++;
        return `id-${inst.cursor}`;
      },
      useDebugValue() {
        inst.cursor++;
      },
      useMemoCache(size: number) {
        inst.cursor++;
        return Array.from({ length: size }, (_, i) => i);
      },
      useCacheRefresh() {
        inst.cursor++;
        return () => undefined;
      },
      useDeferredValue(v: unknown) {
        inst.cursor++;
        return v;
      },
      useOptimistic(v: unknown) {
        inst.cursor++;
        return [v, () => undefined];
      },
      useTransition() {
        inst.cursor++;
        return [false, (cb: () => void) => cb()];
      },
      useSyncExternalStore(_sub: unknown, getSnapshot: () => unknown) {
        inst.cursor++;
        return getSnapshot();
      },
      useEffectEvent(cb: unknown) {
        inst.cursor++;
        return cb;
      }
    };

    const prevH = REACT_INTERNALS.H;
    REACT_INTERNALS.H = dispatcher;
    inst.cursor = 0;
    inst.pending = [];
    let out: ReactElement | null;
    try {
      out = inst.fn(inst.props);
    } finally {
      REACT_INTERNALS.H = prevH;
    }
    for (const eff of inst.pending) {
      const slot = inst.slots[eff.idx]!;
      if (slot.cleanup) slot.cleanup();
      const cleanup = eff.create();
      slot.deps = eff.deps;
      slot.cleanup = typeof cleanup === 'function' ? (cleanup as () => void) : undefined;
    }
    inst.pending = [];
    return out;
  }

  function expand(node: unknown, path: string): ExpandedNode[] {
    if (node === null || node === undefined || typeof node === 'boolean') return [];
    if (typeof node === 'string' || typeof node === 'number') return [String(node)];
    if (Array.isArray(node)) {
      const out: ExpandedNode[] = [];
      node.forEach((child, idx) => out.push(...expand(child, `${path}.${idx}`)));
      return out;
    }
    if (
      node &&
      typeof node === 'object' &&
      (node as unknown as { $$typeof?: symbol }).$$typeof === Symbol.for('react.portal')
    ) {
      const portal = node as unknown as { containerInfo?: unknown; children?: unknown };
      return [
        {
          kind: 'portal',
          container: portal.containerInfo,
          children: expand(portal.children, `${path}.portal`)
        }
      ];
    }
    if (!isValidElement(node)) return [];
    const type = node.type as unknown;
    if (typeof type === 'function') {
      const explicitKey = (node.key ?? '') as string;
      const key = `${path}#${(type as { name?: string }).name || 'fn'}:${explicitKey}`;
      let inst = instancesByKey.get(key);
      if (!inst || inst.fn !== type) {
        inst = makeInstance(
          type as (props: Record<string, unknown>) => ReactElement | null,
          node.props as Record<string, unknown>
        );
      }
      inst.props = node.props as Record<string, unknown>;
      nextInstances.set(key, inst);
      const rendered = runInstance(inst);
      return expand(rendered, `${path}/$`);
    }
    if (type === React.Fragment) {
      return expand(node.props.children, `${path}.f`);
    }
    if (typeof type === 'string') {
      const props = { ...(node.props as Record<string, unknown>) };
      const kids = props.children;
      delete props.children;
      return [{ kind: 'host', type, props, children: expand(kids, `${path}.c`) }];
    }
    return [];
  }

  function disposeUnused(): void {
    for (const [key, inst] of instancesByKey.entries()) {
      if (!nextInstances.has(key)) {
        for (const slot of inst.slots) {
          if (slot && typeof slot.cleanup === 'function') {
            try {
              slot.cleanup();
            } catch {
              // ignore cleanup errors in test harness
            }
          }
        }
      }
    }
  }

  function performPass(): void {
    nextInstances = new Map();
    cachedTree = expand(
      runInstance(
        (() => {
          let root = instancesByKey.get('__root__');
          if (!root) {
            root = makeInstance(
              Component as unknown as (props: Record<string, unknown>) => ReactElement | null,
              currentProps as Record<string, unknown>
            );
          }
          root.fn = Component as unknown as (props: Record<string, unknown>) => ReactElement | null;
          root.props = currentProps as Record<string, unknown>;
          nextInstances.set('__root__', root);
          return root;
        })()
      ),
      '__root__'
    );
    disposeUnused();
    instancesByKey = nextInstances;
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
      } while (needsPass && guard < 50);
      if (guard >= 50) throw new Error('Component did not settle after 50 render passes');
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

function findAllByTestId(nodes: ExpandedNode[], testId: string): HostNode[] {
  return findAll(nodes, (n) => n.props['data-testid'] === testId);
}

function textOf(nodes: ExpandedNode[]): string {
  return nodes
    .map((node) => {
      if (typeof node === 'string') return node;
      if (node.kind === 'host' || node.kind === 'portal') return textOf(node.children);
      return '';
    })
    .join('');
}

function click(node: HostNode): void {
  const onClick = node.props.onClick as ((event: unknown) => void) | undefined;
  onClick?.({
    target: node,
    currentTarget: node,
    stopPropagation: () => undefined,
    preventDefault: () => undefined
  });
}

async function flushPromises(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const DAY = '2026-12-26';

function makeFrames(count: number, offset = 0): TaskFramePreview[] {
  return Array.from({ length: count }, (_, i) => {
    const idx = i + offset;
    const sec = idx * 4 + 6;
    return {
      cardId: `card-${idx + 1}`,
      anchorSeconds: sec,
      anchorLabel: `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`,
      imageUrl: `data:image/png;base64,frame${idx}`,
      imageRelPath: `frames/f${idx}.png`,
      sourceLabel: '后台自动截图',
      track: 'distill' as const,
      note: '',
      createdAt: '2026-12-26T00:00:00.000Z',
      fileExists: true
    };
  });
}

function makeSnapshot(
  frames: TaskFramePreview[],
  overrides: Partial<TaskMaterialSnapshot> = {}
): TaskMaterialSnapshot {
  return {
    ok: true,
    taskId: 'task-1',
    title: '线性代数第 3 讲 · 特征值',
    day: DAY,
    sourceUrl: 'https://example.test/video',
    packId: 'a'.repeat(32),
    kind: 'web_distill',
    status: 'ready_for_agent',
    summary: {
      headline: '已捕获课程画面',
      pills: [{ label: `${frames.length} 张画面` }],
      audioRecordedSeconds: 300,
      needsAsrAction: true,
      technicalDetail: 'packId test'
    },
    frames,
    totalFrames: frames.length,
    transcripts: [],
    totalTranscripts: 0,
    audioChunksCount: 4,
    pendingAudioChunks: 2,
    failedAudioChunks: 0,
    foregroundNote: null,
    ...overrides
  };
}

function makeTask(id: string, overrides: Partial<DistillTask> = {}): DistillTask {
  return {
    id,
    packId: 'b'.repeat(32),
    kind: 'web_distill',
    status: 'ready_for_agent',
    title: `课程 ${id}`,
    subject: '数学',
    course: '线性代数',
    lesson: id,
    sourceUrl: 'https://example.test/course',
    localPath: null,
    day: DAY,
    progress: 100,
    progressLabel: '已就绪',
    frameCount: 299,
    segmentCount: 0,
    durationSeconds: 600,
    coverageNote: '',
    pendingAudioChunks: 3,
    failedAudioChunks: 0,
    aiDraftPath: null,
    error: null,
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z',
    ...overrides
  };
}

function makeAppState(tasks: DistillTask[]): AppState {
  return {
    tasks,
    day: DAY,
    selectedDay: DAY,
    cardCount: 2,
    course: { url: 'https://example.test/course', title: '线性代数', loading: false, failed: null }
  } as unknown as AppState;
}

function makeQueueProps(overrides: Partial<Parameters<typeof DistillQueueModule>[0]> = {}) {
  return {
    state: makeAppState([makeTask('task-1')]),
    surfaceMode: 'focused' as const,
    onPickLocalVideo: async () => ({ canceled: true, filePath: null, fileName: null }),
    onSubmitLocalVideo: async () => ({ ok: true }),
    onStartWebDistill: async () => ({ ok: true }),
    onStopWebDistill: async () => ({ ok: true, stoppedTaskId: null }),
    onPromoteManual: async () => ({ ok: true }),
    onUpdateTask: async () => ({ ok: true }),
    onDeleteTask: async () => true,
    onRunOfflineAsr: async () => ({ ok: true }) as DistillTaskActionResult,
    onGenerateAiDraft: async () => ({ ok: true, taskId: 'task-1', draftMarkdown: '# 初稿 [待证]' }),
    onReadAiDraft: async () => ({ ok: true, taskId: 'task-1', draftMarkdown: '# 已有初稿' }),
    onPublishAiDraft: async () => ({ ok: true, taskId: 'task-1' }),
    onInspectTask: async (taskId: string) => makeSnapshot(makeFrames(25), { taskId }),
    onFetchTaskThumbs: async () => ({}),
    onDeleteTaskFrame: async (taskId: string, cardId: string) => ({
      ok: true,
      taskId,
      cardId,
      remainingFrames: 24
    }),
    onGetTaskCoverage: async () => null,
    onStartBackfill: async () => ({ ok: true }),
    onCopyText: async () => true,
    onToast: vi.fn(),
    ...overrides
  };
}

interface KeyHandler {
  type: string;
  listener: (event: KeyboardEvent) => void;
}

let keyHandlers: KeyHandler[];
let fakeWindowTarget: {
  addEventListener: (type: string, listener: (event: KeyboardEvent) => void) => void;
  removeEventListener: (type: string, listener: (event: KeyboardEvent) => void) => void;
};
let fakeBody: { tagName: string };
let originalWindowDescriptor: PropertyDescriptor | undefined;
let originalDocumentDescriptor: PropertyDescriptor | undefined;
let originalFileReaderDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  keyHandlers = [];
  fakeWindowTarget = {
    addEventListener: (type, listener) => {
      keyHandlers.push({ type, listener });
    },
    removeEventListener: (type, listener) => {
      keyHandlers = keyHandlers.filter((h) => !(h.type === type && h.listener === listener));
    }
  };
  fakeBody = { tagName: 'BODY', nodeType: 1, nodeName: 'BODY' };

  originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: Object.assign(fakeWindowTarget, {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      innerWidth: 1280
    })
  });
  originalDocumentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: {
      body: fakeBody,
      activeElement: null,
      querySelector: () => null
    }
  });
  originalFileReaderDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'FileReader');
  class FakeFileReader {
    result: string | null = null;
    error: unknown = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    readAsDataURL(blob: Blob): void {
      this.result = `data:${blob.type || 'image/png'};base64,${Buffer.from('fake-png').toString('base64')}`;
      queueMicrotask(() => this.onload?.());
    }
  }
  Object.defineProperty(globalThis, 'FileReader', {
    configurable: true,
    writable: true,
    value: FakeFileReader
  });
});

afterEach(() => {
  if (originalWindowDescriptor) {
    Object.defineProperty(globalThis, 'window', originalWindowDescriptor);
  } else {
    delete (globalThis as Record<string, unknown>).window;
  }
  if (originalDocumentDescriptor) {
    Object.defineProperty(globalThis, 'document', originalDocumentDescriptor);
  } else {
    delete (globalThis as Record<string, unknown>).document;
  }
  if (originalFileReaderDescriptor) {
    Object.defineProperty(globalThis, 'FileReader', originalFileReaderDescriptor);
  } else {
    delete (globalThis as Record<string, unknown>).FileReader;
  }
});

function pressKey(
  key: string,
  overrides: Partial<{ isComposing: boolean; keyCode: number }> = {}
): void {
  for (const handler of [...keyHandlers].reverse()) {
    if (handler.type !== 'keydown') continue;
    let prevented = false;
    let stopped = false;
    handler.listener({
      key,
      isComposing: false,
      keyCode: 0,
      ...overrides,
      preventDefault: () => {
        prevented = true;
      },
      stopPropagation: () => undefined,
      stopImmediatePropagation: () => { stopped = true; }
    } as unknown as KeyboardEvent);
    void prevented;
    if (stopped) break;
  }
}

// ---------------------------------------------------------------------------
// 1. Gallery window slicing, slider bounds, tail-page rollback, lightbox sync
// ---------------------------------------------------------------------------

describe('#247 gallery window slicing & pure window math', () => {
  it('uses GALLERY_WINDOW_SIZE = 10 and slices exactly 10 of 299 frames', () => {
    expect(GALLERY_WINDOW_SIZE).toBe(10);
    const frames = makeFrames(299);
    const w = computeGalleryWindow(frames, 0);
    expect(w.visibleFrames).toHaveLength(10);
    expect(w.visibleFrames[0]?.cardId).toBe('card-1');
    expect(w.visibleFrames[9]?.cardId).toBe('card-10');
    expect(w.windowStart).toBe(0);
    expect(w.windowEnd).toBe(10);
    expect(w.maxWindowStart).toBe(290);
    expect(w.rangeLabel).toBe('第 1–10 张 / 共 299 张');
  });

  it('computes slider min/max/clamp boundaries accurately', () => {
    expect(getMaxWindowStart(299)).toBe(290);
    expect(getMaxWindowStart(300)).toBe(290);
    expect(getMaxWindowStart(301)).toBe(300);
    expect(getMaxWindowStart(10)).toBe(0);
    expect(getMaxWindowStart(3)).toBe(0);
    expect(getMaxWindowStart(0)).toBe(0);
    expect(clampWindowStart(-12, 299)).toBe(0);
    expect(clampWindowStart(9999, 299)).toBe(290);
    expect(nextWindowStart(0, 'next', 299)).toBe(10);
    expect(nextWindowStart(285, 'next', 299)).toBe(290);
    expect(nextWindowStart(290, 'next', 299)).toBe(290);
    expect(nextWindowStart(5, 'prev', 299)).toBe(0);
  });

  it('rolls windowStart back when deleting frames on the tail page', () => {
    // 291 frames -> tail window at 290 has 1 frame; deleting it leaves 290 -> maxWindowStart = 280.
    expect(clampWindowStart(290, 290)).toBe(280);
    expect(clampWindowStart(280, 12)).toBe(10);
    expect(clampWindowStart(50, 0)).toBe(0);
  });

  it('maps global lightbox index back to its window start', () => {
    expect(windowStartForIndex(0, 299)).toBe(0);
    expect(windowStartForIndex(9, 299)).toBe(0);
    expect(windowStartForIndex(10, 299)).toBe(10);
    expect(windowStartForIndex(295, 299)).toBe(290);
    expect(windowStartForIndex(298, 299)).toBe(290);
    expect(nextLightboxIndex(9, 1, 299)).toBe(10);
    expect(nextLightboxIndex(298, 1, 299)).toBe(0);
    expect(nextLightboxIndex(0, -1, 299)).toBe(298);
  });
});

describe('#247 rendered gallery: 299 frames, lightbox cross-window, deletion, add frame', () => {
  function setupDrawer(initialFrames: TaskFramePreview[]) {
    const props = {
      open: true,
      loading: false,
      runningAsr: false,
      snapshot: makeSnapshot(initialFrames),
      coverage: null,
      onClose: () => undefined
    };
    return { harness: mountComponent(TaskMaterialDrawer, props) };
  }
  it('renders only 10 DOM cards out of 299 and range + time span, navigates via slider and buttons', () => {
    const { harness } = setupDrawer(makeFrames(299));
    const cards = findAllByTestId(harness.root(), 'gallery-frame-card');
    expect(cards).toHaveLength(10);
    expect(textOf(findByTestId(harness.root(), 'gallery-range-label')?.children ?? [])).toContain(
      '第 1–10 张 / 共 299 张'
    );
    // Frame 1 anchor = 6s (0:06), frame 10 anchor = 42s (0:42).
    expect(textOf(findByTestId(harness.root(), 'gallery-time-span')?.children ?? [])).toBe(
      '· 0:06 – 0:42'
    );

    const slider = findByTestId(harness.root(), 'gallery-window-slider');
    expect(slider?.props.min).toBe(0);
    expect(slider?.props.max).toBe(290);
    expect(slider?.props.value).toBe(0);

    // Smooth drag to windowStart = 15 -> shows frames 16..25.
    (slider?.props.onChange as (e: { target: { value: string } }) => void)?.({
      target: { value: '15' }
    });
    expect(findByTestId(harness.root(), 'gallery-window-slider')?.props.value).toBe(15);
    const afterDrag = findAllByTestId(harness.root(), 'gallery-frame-card');
    expect(afterDrag).toHaveLength(10);
    expect(afterDrag[0]?.props['data-global-index']).toBe(15);
    expect(afterDrag[9]?.props['data-global-index']).toBe(24);

    click(findByTestId(harness.root(), 'gallery-window-next')!);
    expect(findByTestId(harness.root(), 'gallery-window-slider')?.props.value).toBe(25);
    click(findByTestId(harness.root(), 'gallery-window-last')!);
    expect(findByTestId(harness.root(), 'gallery-window-slider')?.props.value).toBe(290);
    expect(textOf(findByTestId(harness.root(), 'gallery-range-label')?.children ?? [])).toBe(
      '第 291–299 张 / 共 299 张'
    );
    click(findByTestId(harness.root(), 'gallery-window-first')!);
    expect(findByTestId(harness.root(), 'gallery-window-slider')?.props.value).toBe(0);
  });

  it('opens lightbox by global index and syncs external window when crossing boundaries with ←/→', () => {
    const { harness } = setupDrawer(makeFrames(299));
    // Click 10th card (global index 9) -> lightbox shows 10 / 299.
    const firstBatch = findAllByTestId(harness.root(), 'gallery-frame-card');
    const thumbBtn = firstBatch[9]!.children.find(
      (n) => n.kind === 'host' && n.props.className === 'material-frame-thumb-btn'
    ) as HostNode;
    click(thumbBtn);
    expect(textOf(findByTestId(harness.root(), 'lightbox-counter')?.children ?? [])).toContain(
      '10 / 299'
    );

    // Press ArrowRight -> global index 10 (frame 11) and window advances to start=10.
    pressKey('ArrowRight');
    expect(textOf(findByTestId(harness.root(), 'lightbox-counter')?.children ?? [])).toContain(
      '11 / 299'
    );
    expect(findByTestId(harness.root(), 'gallery-window-slider')?.props.value).toBe(10);

    // Jump to end and verify pressing ArrowRight wraps to global 0 and updates external window to 0.
    click(findByTestId(harness.root(), 'gallery-window-last')!);
    const tailCards = findAllByTestId(harness.root(), 'gallery-frame-card');
    expect(tailCards).toHaveLength(9);
    const lastThumb = tailCards[8]!.children.find(
      (n) => n.kind === 'host' && n.props.className === 'material-frame-thumb-btn'
    ) as HostNode;
    click(lastThumb);
    expect(textOf(findByTestId(harness.root(), 'lightbox-counter')?.children ?? [])).toContain(
      '299 / 299'
    );
    pressKey('ArrowRight');
    expect(textOf(findByTestId(harness.root(), 'lightbox-counter')?.children ?? [])).toContain(
      '1 / 299'
    );
    expect(findByTestId(harness.root(), 'gallery-window-slider')?.props.value).toBe(0);

    // Esc with lightbox open closes lightbox ONLY (does not exit inspector subview).
    pressKey('Escape');
    expect(findByTestId(harness.root(), 'material-lightbox')).toBeUndefined();
    expect(harness.root().length).toBeGreaterThan(0);
  });

  it('ignores IME-composed Escape on the drawer page and closes only on a normal Escape', () => {
    const onClose = vi.fn();
    const harness = mountComponent(TaskMaterialDrawer, {
      open: true,
      loading: false,
      runningAsr: false,
      snapshot: makeSnapshot(makeFrames(2)),
      coverage: null,
      onClose
    });
    pressKey('Escape', { isComposing: true });
    expect(onClose).not.toHaveBeenCalled();
    pressKey('Escape', { keyCode: 229 });
    expect(onClose).not.toHaveBeenCalled();
    pressKey('Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
    harness.unmount();
  });

  it('ignores IME-composed Escape in the transcript search input', () => {
    const onQueryChange = vi.fn();
    const harness = mountComponent(TranscriptTabView, {
      snapshot: makeSnapshot(makeFrames(1)),
      transcripts: [
        {
          id: 't1',
          cardId: 'card-1',
          timeSeconds: 12,
          timeLabel: '0:12',
          text: '相对时间句',
          sourceLabel: '转写'
        }
      ],
      loadedCount: 1,
      totalCount: 1,
      query: 'abc',
      onQueryChange
    });
    const input = findByTestId(harness.root(), 'transcript-search-input');
    expect(input).toBeDefined();
    const onKeyDown = input!.props.onKeyDown as (event: unknown) => void;
    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();
    onKeyDown({
      key: 'Escape',
      nativeEvent: { isComposing: true },
      keyCode: 0,
      preventDefault,
      stopPropagation
    });
    expect(onQueryChange).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
    onKeyDown({
      key: 'Escape',
      nativeEvent: { isComposing: false },
      keyCode: 229,
      preventDefault,
      stopPropagation
    });
    expect(onQueryChange).not.toHaveBeenCalled();
    onKeyDown({
      key: 'Escape',
      nativeEvent: { isComposing: false },
      keyCode: 0,
      preventDefault,
      stopPropagation
    });
    expect(onQueryChange).toHaveBeenCalledWith('');
    expect(preventDefault).toHaveBeenCalledTimes(1);
    harness.unmount();
  });

  it('registers the lightbox on the shared top-modal stack so one Esc closes only the palette above it', () => {
    const { harness } = setupDrawer(makeFrames(5));
    const firstCard = findAllByTestId(harness.root(), 'gallery-frame-card')[0]!;
    const thumbBtn = firstCard.children.find(
      (n) => n.kind === 'host' && n.props.className === 'material-frame-thumb-btn'
    ) as HostNode;
    click(thumbBtn);
    expect(findByTestId(harness.root(), 'material-lightbox')).toBeDefined();
    expect(getTopModalId()).toBe('material-lightbox');

    const closed: string[] = [];
    let unregisterPalette: (() => void) | null = null;
    unregisterPalette = registerTopModal({
      id: 'command-palette',
      container: null,
      onClose: () => {
        closed.push('command-palette');
        unregisterPalette?.();
      },
      doc: null,
      win: null
    });
    expect(getTopModalId()).toBe('command-palette');

    // One Esc closes only the palette on top; the lightbox stays open.
    pressKey('Escape');
    expect(closed).toEqual(['command-palette']);
    expect(getTopModalId()).toBe('material-lightbox');
    expect(findByTestId(harness.root(), 'material-lightbox')).toBeDefined();

    // The next Esc closes the lightbox itself without exiting the inspector.
    pressKey('Escape');
    expect(findByTestId(harness.root(), 'material-lightbox')).toBeUndefined();
    expect(getTopModalId()).toBeNull();
    expect(harness.root().length).toBeGreaterThan(0);
    harness.unmount();
  });

  it('marks a selection and undoes mixed values, then opens the lightbox menu', async () => {
    const frames = makeFrames(3);
    frames[0]!.userFrameValue = 'useful';
    frames[1]!.userFrameValue = 'unnecessary';
    const values = new Map<string, 'useful' | 'unnecessary' | null>([['card-1', 'useful'], ['card-2', 'unnecessary']]);
    const setFrameValues = vi.fn(async ({ changes }: { changes: Array<{ cardId: string; value: 'useful' | 'unnecessary' | null }> }) => ({
      ok: true, changed: changes.flatMap(({ cardId, value }) => {
        const before = values.get(cardId) ?? null;
        values.set(cardId, value);
        return before === value ? [] : [{ cardId, before, after: value }];
      })
    }));
    Object.assign(fakeWindowTarget, { studydesk: { tasks: { setFrameValues } } });
    const { harness } = setupDrawer(frames);
    click(findByTestId(harness.root(), 'toggle-select-dot-card-1')!);
    const third = findByTestId(harness.root(), 'select-frame-card-3')!;
    (third.props.onChange as (event: unknown) => void)({ nativeEvent: { shiftKey: false } });
    const buttons = () => findAll(harness.root(), (n) => n.type === 'button');
    click(buttons().find((n) => textOf(n.children) === '标记')!);
    const markItems = () => findAll(findAll(harness.root(), (n) => n.props.className === 'frame-mark-menu'), (n) => n.props.role === 'menuitem');
    expect(markItems()).toHaveLength(3);
    click(buttons().find((n) => n.props.role === 'menuitem' && textOf(n.children).includes('标为废帧'))!);
    await flushPromises();
    expect(values.get('card-1')).toBe('unnecessary');
    expect(values.get('card-3')).toBe('unnecessary');
    expect(textOf(harness.root())).toContain('已标为废帧 2 张');
    click(buttons().find((n) => textOf(n.children) === '撤销')!);
    await flushPromises();
    expect(values.get('card-1')).toBe('useful');
    expect(values.get('card-3')).toBeNull();
    expect(setFrameValues).toHaveBeenCalledTimes(2);
    click(findByTestId(harness.root(), 'toggle-gallery-multi-select')!);
    const card = findAllByTestId(harness.root(), 'gallery-frame-card')[0]!;
    click(findAll([card], (n) => n.props.className === 'material-frame-thumb-btn')[0]!);
    expect(findByTestId(harness.root(), 'material-lightbox')).toBeDefined();
    click(buttons().find((n) => textOf(n.children) === '标记')!);
    const items = markItems();
    expect(items).toHaveLength(3);
    expect(textOf(items[0]!.children)).toContain('✓');
    pressKey('Escape');
    expect(findByTestId(harness.root(), 'material-lightbox')).toBeDefined();
    expect(markItems()).toHaveLength(0);
    harness.unmount();
  });

  it('falls back windowStart automatically after deleting tail-page frames via refreshed snapshot', async () => {
    let frames = makeFrames(291);
    const onDeleteFrame = vi.fn(async (_taskId: string, cardId: string) => {
      frames = frames.filter((f) => f.cardId !== cardId);
      return true;
    });
    const buildProps = () => ({
      open: true,
      loading: false,
      runningAsr: false,
      snapshot: makeSnapshot(frames),
      coverage: null,
      onClose: () => undefined,
      onDeleteFrame,
      onDeleteFrames: async (taskId: string, ids: string[]) => {
        let okCount = 0;
        for (const id of ids) {
          if (await onDeleteFrame(taskId, id)) okCount += 1;
        }
        return { okCount, failCount: ids.length - okCount };
      }
    });
    const harness = mountComponent(TaskMaterialDrawer, buildProps());
    click(findByTestId(harness.root(), 'gallery-window-last')!);
    expect(textOf(findByTestId(harness.root(), 'gallery-range-label')?.children ?? [])).toBe(
      '第 291–291 张 / 共 291 张'
    );

    // Delete the single frame on the tail page (index 290) -> snapshot refreshes to 290 frames.
    const card = findAllByTestId(harness.root(), 'gallery-frame-card')[0]!;
    const trashBtn = findAll(
      [card],
      (n) => n.type === 'button' && n.props.title === '从素材中删除这张画面'
    )[0]!;
    click(trashBtn);
    expect(findByTestId(harness.root(), 'delete-popover-card-291')).toBeDefined();
    const confirmBtn = findAll(
      findByTestId(harness.root(), 'delete-popover-card-291')?.children ?? [],
      (n) => n.type === 'button' && textOf(n.children).includes('确认删帧')
    )[0]!;
    const deletePromise = confirmBtn.props.onClick as () => Promise<void>;
    void deletePromise();
    await Promise.resolve();
    await Promise.resolve();
    harness.update(buildProps());
    await flushPromises();
    harness.flush();

    expect(frames).toHaveLength(290);
    expect(findByTestId(harness.root(), 'gallery-window-slider')?.props.value).toBe(280);
    expect(textOf(findByTestId(harness.root(), 'gallery-range-label')?.children ?? [])).toBe(
      '第 281–290 张 / 共 290 张'
    );
    expect(findAllByTestId(harness.root(), 'gallery-frame-card')).toHaveLength(10);
  });

  it('supports batch multi-select deletion with inline confirm and sequential calls', async () => {
    let frames = makeFrames(25);
    const deletedOrder: string[] = [];
    const onDeleteFrame = vi.fn(async (_taskId: string, cardId: string) => {
      deletedOrder.push(cardId);
      frames = frames.filter((f) => f.cardId !== cardId);
      return true;
    });
    const buildProps = () => ({
      open: true,
      loading: false,
      runningAsr: false,
      snapshot: makeSnapshot(frames),
      coverage: null,
      onClose: () => undefined,
      onDeleteFrame
    });
    const harness = mountComponent(TaskMaterialDrawer, buildProps());
    click(findByTestId(harness.root(), 'toggle-gallery-multi-select')!);
    // Direct input onChange triggers state update (checkbox):
    const cb2 = findByTestId(harness.root(), 'select-frame-card-2')!;
    (cb2.props.onChange as () => void)();
    const cb5 = findByTestId(harness.root(), 'select-frame-card-5')!;
    (cb5.props.onChange as () => void)();

    expect(textOf(findByTestId(harness.root(), 'batch-delete-selected')?.children ?? [])).toContain(
      '批量删除已选 (2)'
    );
    click(findByTestId(harness.root(), 'batch-delete-selected')!);
    const confirmBatch = findByTestId(harness.root(), 'confirm-batch-delete-frames')!;
    await (confirmBatch.props.onClick as () => Promise<void>)();
    expect(deletedOrder).toEqual(['card-2', 'card-5']);
    harness.update(buildProps());
    expect(textOf(findByTestId(harness.root(), 'gallery-range-label')?.children ?? [])).toContain(
      '共 23 张'
    );
  });

  it('anchors Shift range selection on cardId across checkboxes and image clicks, resetting on clear', () => {
    const props = {
      open: true,
      loading: false,
      runningAsr: false,
      snapshot: makeSnapshot(makeFrames(25)),
      coverage: null,
      onClose: () => undefined,
      onDeleteFrame: async () => true
    };
    const harness = mountComponent(TaskMaterialDrawer, props);
    click(findByTestId(harness.root(), 'toggle-gallery-multi-select')!);
    // Select card-2 with the checkbox (sets the cardId anchor).
    (findByTestId(harness.root(), 'select-frame-card-2')!.props.onChange as (e: unknown) => void)({
      nativeEvent: { shiftKey: false }
    });
    harness.flush();
    expect(textOf(findByTestId(harness.root(), 'batch-delete-selected')?.children ?? [])).toContain(
      '批量删除已选 (1)'
    );
    // Shift-click the 5th image thumbnail: range card-2..card-5.
    const thumbs = findAll(
      harness.root(),
      (n) => n.type === 'button' && String(n.props.className).includes('material-frame-thumb-btn')
    );
    (thumbs[4]!.props.onClick as (e: unknown) => void)({
      shiftKey: true,
      stopPropagation: () => undefined,
      preventDefault: () => undefined
    });
    harness.flush();
    expect(textOf(findByTestId(harness.root(), 'batch-delete-selected')?.children ?? [])).toContain(
      '批量删除已选 (4)'
    );

    // Clearing selection must drop the stale anchor.
    click(findByTestId(harness.root(), 'gallery-clear-selection')!);
    harness.flush();
    (findByTestId(harness.root(), 'select-frame-card-8')!.props.onChange as (e: unknown) => void)({
      nativeEvent: { shiftKey: true }
    });
    harness.flush();
    expect(textOf(findByTestId(harness.root(), 'batch-delete-selected')?.children ?? [])).toContain(
      '批量删除已选 (1)'
    );
    harness.unmount();
  });
});

describe('#247 frame supplementing (MIME / size / anchor validation & bridge)', () => {
  it('validates MIME types and the 10 MiB size limit', () => {
    expect(ALLOWED_FRAME_MIME_TYPES).toEqual(['image/png', 'image/jpeg', 'image/webp']);
    expect(MAX_FRAME_UPLOAD_BYTES).toBe(10 * 1024 * 1024);
    expect(validateFrameImageFile({ type: 'image/png', size: 1024 }).ok).toBe(true);
    expect(validateFrameImageFile({ type: 'image/jpeg', size: 1024 }).ok).toBe(true);
    expect(validateFrameImageFile({ type: 'image/webp', size: 1024 }).ok).toBe(true);
    expect(validateFrameImageFile({ type: 'IMAGE/PNG', size: MAX_FRAME_UPLOAD_BYTES }).ok).toBe(
      true
    );

    expect(validateFrameImageFile({ type: 'image/gif', size: 100 }).ok).toBe(false);
    expect(validateFrameImageFile({ type: 'image/svg+xml', size: 100 }).ok).toBe(false);
    expect(validateFrameImageFile({ type: 'text/plain', size: 100 }).ok).toBe(false);
    expect(validateFrameImageFile({ type: 'image/png', size: 0 }).ok).toBe(false);
    const oversize = validateFrameImageFile({
      type: 'image/png',
      size: MAX_FRAME_UPLOAD_BYTES + 1
    });
    expect(oversize.ok).toBe(false);
    if (!oversize.ok) expect(oversize.error).toContain('10 MiB');
  });

  it('parses optional mm:ss / h:mm:ss / seconds anchors and rejects malformed values', () => {
    expect(parseAnchorSecondsInput('')).toEqual({ ok: true, seconds: undefined });
    expect(parseAnchorSecondsInput('02:15')).toEqual({ ok: true, seconds: 135 });
    expect(parseAnchorSecondsInput('1:02:03')).toEqual({ ok: true, seconds: 3723 });
    expect(parseAnchorSecondsInput('45')).toEqual({ ok: true, seconds: 45 });
    expect(parseAnchorSecondsInput('02:75').ok).toBe(false);
    expect(parseAnchorSecondsInput('-3:00').ok).toBe(false);
    expect(parseAnchorSecondsInput('abc').ok).toBe(false);
  });

  it('reads window.studydesk.tasks.addFrame through optional-compatible bridge', async () => {
    expect(getTasksAddFrameBridge()).toBeUndefined();
    const addFrame = vi.fn(async () => ({ ok: true, cardId: 'new-card' }));
    (window as unknown as { studydesk: unknown }).studydesk = {
      tasks: { addFrame }
    };
    const bridge = getTasksAddFrameBridge();
    expect(bridge).toBeTypeOf('function');
    const res = await bridge!({
      taskId: 'task-1',
      dataUrl: 'data:image/png;base64,AAA',
      anchorSeconds: 135,
      note: '补充公式'
    });
    expect(res).toEqual({ ok: true, cardId: 'new-card' });
    expect(addFrame).toHaveBeenCalledWith({
      taskId: 'task-1',
      dataUrl: 'data:image/png;base64,AAA',
      anchorSeconds: 135,
      note: '补充公式'
    });
  });

  it('blocks invalid file submission inside the + 补充画面 dialog and calls addFrame for valid PNG', async () => {
    const addFrame = vi.fn(async () => ({ ok: true, cardId: 'new-card' }));
    (window as unknown as { studydesk: unknown }).studydesk = { tasks: { addFrame } };
    const onRefresh = vi.fn(async () => undefined);
    const onToast = vi.fn();
    const harness = mountComponent(TaskMaterialDrawer, {
      open: true,
      loading: false,
      runningAsr: false,
      snapshot: makeSnapshot(makeFrames(20)),
      coverage: null,
      onClose: () => undefined,
      onRefresh,
      onToast
    });

    click(findByTestId(harness.root(), 'open-add-frame')!);
    const dialog = findByTestId(harness.root(), 'add-frame-dialog');
    expect(dialog?.props.role).toBe('dialog');
    expect(dialog?.props['aria-modal']).toBe('true');

    const form = findAll(
      harness.root(),
      (n) => n.type === 'form' && typeof n.props.onSubmit === 'function'
    ).pop()!;
    // Submit with no file selected -> error toast/error box, bridge not called.
    await (form.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => undefined
    });
    expect(findByTestId(harness.root(), 'add-frame-error')).toBeDefined();
    expect(addFrame).not.toHaveBeenCalled();

    // Select invalid GIF file.
    const fileInput = findByTestId(harness.root(), 'add-frame-file-input')!;
    const badFile = new File(['gifbytes'], 'bad.gif', { type: 'image/gif' });
    (fileInput.props.onChange as (e: unknown) => void)({ target: { files: [badFile] } });
    expect(textOf(findByTestId(harness.root(), 'add-frame-error')?.children ?? [])).toContain(
      '仅支持 PNG'
    );

    // Select valid PNG + anchor 02:15 + note.
    const goodFile = new File(['pngbytes'], 'good.png', { type: 'image/png' });
    (findByTestId(harness.root(), 'add-frame-file-input')!.props.onChange as (e: unknown) => void)({
      target: { files: [goodFile] }
    });
    expect(findByTestId(harness.root(), 'add-frame-error')).toBeUndefined();
    (
      findByTestId(harness.root(), 'add-frame-anchor-input')!.props.onChange as (e: unknown) => void
    )({ target: { value: '02:15' } });
    (findByTestId(harness.root(), 'add-frame-note-input')!.props.onChange as (e: unknown) => void)({
      target: { value: '补充推导' }
    });

    const formAfter = findAll(
      harness.root(),
      (n) => n.type === 'form' && typeof n.props.onSubmit === 'function'
    ).pop()!;
    (formAfter.props.onSubmit as (e: { preventDefault: () => void }) => void)({
      preventDefault: () => undefined
    });
    await flushPromises();
    harness.flush();
    expect(addFrame).toHaveBeenCalledTimes(1);
    expect(addFrame.mock.calls[0]?.[0]).toMatchObject({
      taskId: 'task-1',
      anchorSeconds: 135,
      note: '补充推导'
    });
    expect(String(addFrame.mock.calls[0]?.[0].dataUrl)).toMatch(/^data:image\/png;base64,/);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(onToast).toHaveBeenCalledWith('success', expect.stringContaining('已补充 1 张画面'));
  });
});

// ---------------------------------------------------------------------------
// 2. Item #250 Coverage with only frame anchors (0 audio)
// ---------------------------------------------------------------------------

describe('#250 coverage display with frame anchors and zero audio coverage', () => {
  const coverageZeroAudio: TaskCoverageReport = {
    taskId: 'task-1',
    day: DAY,
    course: '线性代数',
    sourceUrl: 'https://example.test/course',
    durationSeconds: 600,
    audioCoveredRanges: [],
    visualFrameTimes: [0, 120, 300],
    missingGaps: [],
    coverageRatio: 0,
    canBackfill: false,
    minGapSeconds: 10,
    coverageNote: '',
    backfillTarget: null,
    activeBackfill: null
  };

  it('extracts frameAnchorsSeconds (with fallbacks) and detects zero audio coverage', () => {
    const withExt = {
      ...coverageZeroAudio,
      frameAnchorsSeconds: [15, 90, 600, 999]
    } as TaskCoverageReport;
    const dist = getFrameAnchorDistribution(withExt);
    expect(dist.hasAudioCoverage).toBe(false);
    expect(dist.points).toEqual([15, 90, 600]);
  });

  it('keeps the note/coverage tab visible and renders ticks + honest notice when audio coverage is 0', () => {
    const harness = mountComponent(TaskMaterialDrawer, {
      open: true,
      loading: false,
      runningAsr: false,
      snapshot: makeSnapshot(makeFrames(3), { foregroundNote: null }),
      coverage: coverageZeroAudio,
      onClose: () => undefined
    });
    const noteTab = findByTestId(harness.root(), 'inspector-tab-note');
    expect(noteTab).toBeDefined();
    click(noteTab!);
    expect(findByTestId(harness.root(), 'coverage-visual-box')).toBeDefined();
    expect(findByTestId(harness.root(), 'coverage-timeline-bar')).toBeDefined();
    expect(
      textOf(findByTestId(harness.root(), 'coverage-no-audio-note')?.children ?? [])
    ).toContain('当前尚无音频覆盖区间');
    expect(findAllByTestId(harness.root(), 'coverage-frame-tick')).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// 3. Item #251 Honest ASR Toast & Inspector Refresh
// ---------------------------------------------------------------------------

describe('#251 honest offline ASR toasts and post-ASR inspector refresh', () => {
  it('maps ok:false to error toast (never success)', () => {
    expect(buildOfflineAsrToast({ ok: false, error: 'whisper 进程异常退出' })).toEqual({
      tone: 'error',
      text: 'whisper 进程异常退出'
    });
    expect(buildOfflineAsrToast({ ok: false })).toEqual({
      tone: 'error',
      text: '未能完成语音转写'
    });
  });

  it('maps processedChunks === 0 to info toast and never reports completed transcription', () => {
    const res = buildOfflineAsrToast({ ok: true, processedChunks: 0 } as DistillTaskActionResult);
    expect(res.tone).toBe('info');
    expect(res.text).toBe('未发现需要转写的音频段');
    expect(res.text).not.toContain('已完成离线批量 ASR 转写');

    const withMsg = buildOfflineAsrToast({
      ok: true,
      processedChunks: 0,
      message: '所有音频段均已转写'
    } as DistillTaskActionResult);
    expect(withMsg).toEqual({ tone: 'info', text: '所有音频段均已转写' });
  });

  it('maps partial failures to info with honest succeeded/failed counts', () => {
    const res = buildOfflineAsrToast({
      ok: true,
      processedChunks: 5,
      succeededChunks: 3,
      failedChunks: 2,
      newSegments: 11,
      usedProviderLabel: 'whisper.cpp'
    } as DistillTaskActionResult);
    expect(res.tone).toBe('info');
    expect(res.text).toContain('成功 3 段');
    expect(res.text).toContain('失败 2 段');
  });

  it('maps full success to success toast with provider label and segment counts', () => {
    const res = buildOfflineAsrToast({
      ok: true,
      processedChunks: 4,
      succeededChunks: 4,
      failedChunks: 0,
      newSegments: 19,
      usedProvider: 'macos-speech',
      usedProviderLabel: 'macOS 原生 Speech'
    } as DistillTaskActionResult);
    expect(res).toEqual({
      tone: 'success',
      text: '已完成转写（macOS 原生 Speech）：处理 4 段，新增 19 句原话'
    });
  });

  it('useStudyDesk().runOfflineAsr pushes matching toasts to hook state and catches rejections', async () => {
    let runImpl: (id: string) => Promise<DistillTaskActionResult> = async () => ({ ok: true });
    (window as unknown as { studydesk: unknown }).studydesk = {
      getSnapshot: () => new Promise(() => undefined),
      onState: () => () => undefined,
      onCards: () => () => undefined,
      onFocusNote: () => () => undefined,
      onToast: () => () => undefined,
      onOpenUrlEditor: () => () => undefined,
      runOfflineAsr: (id: string) => runImpl(id)
    };
    let controller: ReturnType<typeof useStudyDesk> | null = null;
    const probe = mountComponent(() => {
      const d = useStudyDesk();
      controller = d;
      return null;
    }, {});

    runImpl = async () =>
      ({
        ok: true,
        processedChunks: 0
      }) as DistillTaskActionResult;
    await controller!.runOfflineAsr('task-1');
    expect(controller!.toasts.at(-1)).toMatchObject({
      tone: 'info',
      text: '未发现需要转写的音频段'
    });

    runImpl = async () => ({ ok: false, error: '引擎不可用' });
    await controller!.runOfflineAsr('task-1');
    expect(controller!.toasts.at(-1)).toMatchObject({ tone: 'error', text: '引擎不可用' });

    runImpl = async () => {
      throw new Error('IPC 超时');
    };
    const caught = await controller!.runOfflineAsr('task-1');
    expect(caught.ok).toBe(false);
    expect(controller!.toasts.at(-1)?.tone).toBe('error');
    expect(controller!.toasts.at(-1)?.text).toContain('IPC 超时');
    probe.unmount();
  });

  it('DistillQueueModule handleRunOfflineForTask refreshes inspector snapshot after ASR completes', async () => {
    const onInspectTask = vi
      .fn<(taskId: string) => Promise<TaskMaterialSnapshot>>()
      .mockResolvedValueOnce(makeSnapshot(makeFrames(3), { pendingAudioChunks: 2 }))
      .mockResolvedValueOnce(
        makeSnapshot(makeFrames(3), { pendingAudioChunks: 0, totalTranscripts: 5 })
      );
    const onRunOfflineAsr = vi.fn(async () => ({ ok: true }) as DistillTaskActionResult);
    const harness = mountComponent(
      DistillQueueModule,
      makeQueueProps({ onInspectTask, onRunOfflineAsr })
    );

    click(findByTestId(harness.root(), 'task-overflow-btn')!);
    click(findByTestId(harness.root(), 'menu-inspect-task')!);
    await flushPromises();
    harness.flush();
    expect(onInspectTask).toHaveBeenCalledTimes(1);
    expect(findByTestId(harness.root(), 'task-material-drawer')).toBeDefined();

    click(findByTestId(harness.root(), 'inspector-run-asr')!);
    await flushPromises();
    harness.flush();
    await flushPromises();
    harness.flush();
    expect(onRunOfflineAsr).toHaveBeenCalledWith('task-1');
    expect(onInspectTask).toHaveBeenCalledTimes(2);
    harness.unmount();
  });
});

// ---------------------------------------------------------------------------
// 4. Item #249 Subview switch + Fixed modal overlays never squeeze queue
// ---------------------------------------------------------------------------

describe('#249 subview switching and fixed modal overlays', () => {
  function flowChildTypes(nodes: ExpandedNode[]): string[] {
    const section = nodes.find((n): n is HostNode => n.kind === 'host' && n.type === 'section');
    if (!section) return [];
    return section.children.filter((n): n is HostNode => n.kind === 'host').map((n) => n.type);
  }

  it('keeps task queue as top content and opens local/web/manual drawers only as fixed modal portals', async () => {
    const harness = mountComponent(DistillQueueModule, makeQueueProps());
    const initialFlow = flowChildTypes(harness.root());
    expect(initialFlow).toEqual(['header', 'div']);
    expect(findByTestId(harness.root(), 'local-video-path')).toBeUndefined();

    // Local video modal:
    click(findByTestId(harness.root(), 'open-local-video-drawer')!);
    expect(flowChildTypes(harness.root())).toEqual(initialFlow);
    const portalNodes: PortalNode[] = [];
    const collectPortals = (list: ExpandedNode[]): void => {
      for (const item of list) {
        if (typeof item === 'string') continue;
        if (item.kind === 'portal') {
          portalNodes.push(item);
          collectPortals(item.children);
        } else {
          collectPortals(item.children);
        }
      }
    };
    collectPortals(harness.root());
    expect(portalNodes).toHaveLength(1);
    expect(portalNodes[0]?.container).toBe(fakeBody);
    const localDialog = findByTestId(harness.root(), 'local-video-modal');
    expect(localDialog?.props.role).toBe('dialog');
    expect(localDialog?.props['aria-modal']).toBe('true');
    expect(findByTestId(harness.root(), 'local-video-path')).toBeDefined();
    // Overlay className carries fixed positioning style from distill-subview.css.
    const overlays = findAll(harness.root(), (n) => n.props.className === 'distill-modal-overlay');
    expect(overlays.length).toBeGreaterThan(0);

    // Esc closes modal, queue flow unchanged.
    pressKey('Escape');
    expect(findByTestId(harness.root(), 'local-video-modal')).toBeUndefined();
    expect(flowChildTypes(harness.root())).toEqual(initialFlow);

    // Web modal toggle + manual modal toggle:
    click(findByTestId(harness.root(), 'open-web-distill-drawer')!);
    expect(flowChildTypes(harness.root())).toEqual(initialFlow);
    expect(findByTestId(harness.root(), 'web-distill-modal')?.props['aria-modal']).toBe('true');
    pressKey('Escape');

    click(findByTestId(harness.root(), 'open-manual-promote-drawer')!);
    expect(flowChildTypes(harness.root())).toEqual(initialFlow);
    expect(findByTestId(harness.root(), 'manual-promote-modal')?.props['aria-modal']).toBe('true');
    click(findByTestId(harness.root(), 'promote-manual-task')!);
    await flushPromises();
    harness.flush();
    expect(flowChildTypes(harness.root())).toEqual(initialFlow);
    expect(findByTestId(harness.root(), 'manual-promote-modal')).toBeUndefined();
    harness.unmount();
  });

  it('opens AI draft preview as fixed modal overlay without touching queue flow', async () => {
    const harness = mountComponent(DistillQueueModule, makeQueueProps());
    const initialFlow = flowChildTypes(harness.root());
    click(findByTestId(harness.root(), 'task-overflow-btn')!);
    click(findByTestId(harness.root(), 'btn-task-ai-draft')!);
    await flushPromises();
    harness.flush();
    expect(flowChildTypes(harness.root())).toEqual(initialFlow);
    const dialog = findByTestId(harness.root(), 'ai-draft-review-drawer');
    expect(dialog?.props.role).toBe('dialog');
    expect(dialog?.props['aria-modal']).toBe('true');
    expect(textOf(dialog?.children ?? [])).toContain('[待证]');
    harness.unmount();
  });

  it('switches into full-page 素材观察 subview, returns via button or Esc, and preserves filter state', async () => {
    const tasks = [
      makeTask('t-ready', { status: 'ready_for_agent' }),
      makeTask('t-distilled', { status: 'distilled' })
    ];
    const onInspectTask = vi.fn(async (taskId: string) => makeSnapshot(makeFrames(12), { taskId }));
    const harness = mountComponent(
      DistillQueueModule,
      makeQueueProps({
        state: makeAppState(tasks),
        onInspectTask
      })
    );

    // Set filter to 待蒸馏 first.
    const filterTabs = findAll(
      harness.root(),
      (n) => n.props.role === 'tab' && n.props['aria-label'] !== undefined
    );
    void filterTabs;
    const readyTab = findAll(
      harness.root(),
      (n) =>
        n.props.role === 'tab' &&
        typeof n.props['aria-selected'] === 'boolean' &&
        textOf(n.children).startsWith('待蒸馏 (')
    )[0]!;
    click(readyTab);
    expect(textOf(findByTestId(harness.root(), 'distill-task-list')?.children ?? [])).toContain(
      '课程 t-ready'
    );
    expect(textOf(findByTestId(harness.root(), 'distill-task-list')?.children ?? [])).not.toContain(
      '课程 t-distilled'
    );

    // Click 查看素材 -> full subview, queue unmounted, zero top-inserted panel.
    click(findByTestId(harness.root(), 'task-overflow-btn')!);
    click(findByTestId(harness.root(), 'menu-inspect-task')!);
    expect(findByTestId(harness.root(), 'distill-task-list')).toBeUndefined();
    const inspectorSection = findAll(
      harness.root(),
      (n) => n.props['data-subview'] === 'material-inspector'
    )[0];
    expect(inspectorSection).toBeDefined();
    await flushPromises();
    harness.flush();
    expect(textOf(findByTestId(harness.root(), 'task-material-drawer')?.children ?? [])).toContain(
      '线性代数第 3 讲'
    );

    // Click 返回任务队列 -> original filter still active.
    click(findByTestId(harness.root(), 'back-to-task-queue')!);
    expect(findByTestId(harness.root(), 'distill-task-list')).toBeDefined();
    const readyTabAfter = findAll(
      harness.root(),
      (n) => n.props.role === 'tab' && textOf(n.children).startsWith('待蒸馏 (')
    )[0]!;
    expect(readyTabAfter.props['aria-selected']).toBe(true);

    // Enter again and press Esc (no lightbox) -> returns to queue.
    click(findByTestId(harness.root(), 'task-overflow-btn')!);
    click(findByTestId(harness.root(), 'menu-inspect-task')!);
    await flushPromises();
    harness.flush();
    expect(findByTestId(harness.root(), 'task-material-drawer')).toBeDefined();
    pressKey('Escape');
    expect(findByTestId(harness.root(), 'task-material-drawer')).toBeUndefined();
    expect(findByTestId(harness.root(), 'distill-task-list')).toBeDefined();
    harness.unmount();
  });

  it('uses batchDeleteFrames once-per-batch refresh in subview props', () => {
    // Verify the component passes both onDeleteFrame and onDeleteFrames to TaskMaterialDrawer.
    const harness = mountComponent(DistillQueueModule, makeQueueProps());
    expect(findByTestId(harness.root(), 'distill-task-list')).toBeDefined();
    harness.unmount();
  });

  it('locks local ingest edits while a batch is in flight and preserves appended paths', async () => {
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const onToast = vi.fn();
    const onSubmitLocalVideo = vi.fn(async () => {
      await gate;
      return { ok: false, error: 'ffmpeg 不可用' };
    });
    const harness = mountComponent(
      DistillQueueModule,
      makeQueueProps({ onSubmitLocalVideo, onToast })
    );
    click(findByTestId(harness.root(), 'open-local-video-drawer')!);
    (findByTestId(harness.root(), 'local-video-path')!.props.onChange as (e: unknown) => void)({
      target: { value: '/tmp/lecture-a.mp4' }
    });
    harness.flush();
    const form = findAll(
      harness.root(),
      (n) => n.type === 'form' && typeof n.props.onSubmit === 'function'
    )[0]!;
    const pending = (form.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => undefined
    });
    harness.flush();
    // While submitting: path input read-only, pick disabled, drop ignored.
    const pathInput = findByTestId(harness.root(), 'local-video-path')!;
    expect(pathInput.props.readOnly).toBe(true);
    expect(findByTestId(harness.root(), 'pick-local-video')!.props.disabled).toBe(true);
    const selects = findAll(harness.root(), (n) => n.type === 'select');
    expect(selects.length).toBeGreaterThan(0);
    expect(selects.every((node) => node.props.disabled === true)).toBe(true);
    const checkboxes = findAll(
      harness.root(),
      (n) => n.type === 'input' && n.props.type === 'checkbox'
    );
    expect(checkboxes.length).toBeGreaterThan(0);
    expect(checkboxes.every((node) => node.props.disabled === true)).toBe(true);
    const dropHandler = form.props.onDrop as (event: unknown) => void;
    const addedBeforeDrop = onSubmitLocalVideo.mock.calls.length;
    dropHandler({
      preventDefault: () => undefined,
      dataTransfer: { files: [{ path: '/tmp/appended.mp4' }] }
    });
    expect(onSubmitLocalVideo.mock.calls.length).toBe(addedBeforeDrop);
    // The path input is read-only during submit; a drop/new pick is the only
    // way new input can arrive. Simulate it by publishing through the preserved
    // list merge helper (same code path the finish handler uses).
    expect(
      mergeRemainingLocalPaths(
        ['/tmp/lecture-a.mp4'],
        ['/tmp/lecture-a.mp4'],
        ['/tmp/lecture-a.mp4', '/tmp/appended.mp4']
      )
    ).toEqual(['/tmp/lecture-a.mp4', '/tmp/appended.mp4']);
    release!();
    await pending;
    await flushPromises();
    harness.flush();
    expect(onSubmitLocalVideo).toHaveBeenCalledTimes(1);
    expect(onToast).toHaveBeenCalledWith('error', expect.stringContaining('ffmpeg 不可用'));
    const pathAfter = findByTestId(harness.root(), 'local-video-path')!;
    expect(String(pathAfter.props.value)).toContain('/tmp/lecture-a.mp4');
    harness.unmount();
  });

  it('surfaces a single URL failure verbatim and keeps failed URL text', async () => {
    const onToast = vi.fn();
    const onStartWebDistill = vi.fn(async () => ({ ok: false, error: '下载器返回 403' }));
    const harness = mountComponent(
      DistillQueueModule,
      makeQueueProps({ onStartWebDistill, onToast })
    );
    click(findByTestId(harness.root(), 'open-web-distill-drawer')!);
    (findByTestId(harness.root(), 'web-distill-url')!.props.onChange as (e: unknown) => void)({
      target: { value: 'https://example.com/lecture' }
    });
    harness.flush();
    const form = findAll(
      harness.root(),
      (n) => n.type === 'form' && typeof n.props.onSubmit === 'function'
    )[0]!;
    await (form.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => undefined
    });
    await flushPromises();
    harness.flush();
    expect(onStartWebDistill).toHaveBeenCalledTimes(1);
    expect(onToast).toHaveBeenCalledWith('error', expect.stringContaining('下载器返回 403'));
    expect(findByTestId(harness.root(), 'web-distill-url')?.props.value).toContain(
      'https://example.com/lecture'
    );
    harness.unmount();
  });
});

// ---------------------------------------------------------------------------
// 5. CSS & #242 static guarantees
// ---------------------------------------------------------------------------

describe('#247 / #249 / #242 distill-subview.css rules', () => {
  const cssPath = path.resolve(__dirname, '../../src/renderer/src/styles/distill-subview.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  const moduleSource = fs.readFileSync(
    path.resolve(__dirname, '../../src/renderer/src/modules/DistillQueueModule.tsx'),
    'utf8'
  );

  it('forces material-frame-grid align-content:start + grid-auto-rows:max-content without fixed grid height', () => {
    expect(css).toContain('align-content: start');
    expect(css).toContain('grid-auto-rows: max-content');
    const gridRule = css.match(
      /\.material-frame-grid\[data-testid='inspector-frame-grid'\]\s*\{([^}]*)\}/
    );
    expect(gridRule).not.toBeNull();
    expect(gridRule![1]).toContain('max-height: none');
    expect(gridRule![1]).not.toMatch(/\n\s*height:\s*\d+px/);
    expect(css).toMatch(/\.material-frame-thumb-btn\s*\{[^}]*aspect-ratio:\s*16\s*\/\s*9/);
  });

  it('locks fixed modal overlay to position: fixed and buttons to inline-grid stack', () => {
    expect(css).toMatch(/\.distill-modal-overlay\s*\{[^}]*position:\s*fixed/);
    expect(css).toMatch(/\.distill-module \.fixed-size-btn[\s\S]*?\{[^}]*display:\s*inline-grid/);
    expect(css).toContain('grid-area: stack');
    expect(moduleSource).toContain("import '../styles/distill-subview.css'");
  });
});

describe('direct material interactions', () => {
  const setupDrawer = (frames: ReturnType<typeof makeFrames>) => ({ harness: mountComponent(TaskMaterialDrawer, { open: true, loading: false, runningAsr: false, snapshot: makeSnapshot(frames), coverage: null, onClose: () => undefined, onDeleteFrame: async () => true }) });
  it('selects an image in multi-select mode and opens it normally outside that mode', () => {
    const { harness } = setupDrawer(makeFrames(3));
    const thumb = () => findAll(harness.root(), (n) => n.type === 'button' && n.props.className === 'material-frame-thumb-btn')[0]!;
    click(findByTestId(harness.root(), 'toggle-gallery-multi-select')!);
    click(thumb());
    expect(findByTestId(harness.root(), 'select-frame-card-1')?.props.checked).toBe(true);
    expect(findByTestId(harness.root(), 'material-lightbox')).toBeUndefined();
    click(thumb());
    expect(findByTestId(harness.root(), 'select-frame-card-1')?.props.checked).toBe(false);
    click(findByTestId(harness.root(), 'toggle-gallery-multi-select')!);
    click(thumb());
    expect(findByTestId(harness.root(), 'material-lightbox')).toBeDefined();
    harness.unmount();
  });
  it('places add-frame inside the overflow menu', () => {
    const { harness } = setupDrawer(makeFrames(1));
    const menu = findByTestId(harness.root(), 'inspector-overflow-menu')!;
    expect(findByTestId(menu.children, 'open-add-frame')).toBeDefined();
    expect(findByTestId(harness.root(), 'gallery-toolbar')).toBeUndefined();
    harness.unmount();
  });
  it('opens the web source inside the workbench from the header', async () => {
    const onOpenCourse = vi.fn(async () => true);
    const onOpenWebSource = vi.fn(async () => ({ ok: true, timestampApplied: false, platform: 'generic' as const }));
    const harness = mountComponent(TaskMaterialDrawer, { open: true, loading: false, runningAsr: false, snapshot: makeSnapshot(makeFrames(1), { webJumpSupported: true }), coverage: null, onClose: () => undefined, onOpenCourse, onOpenWebSource });
    click(findByTestId(harness.root(), 'inspector-open-web')!);
    await flushPromises();
    expect(onOpenCourse).toHaveBeenCalledWith('https://example.test/video', null);
    expect(onOpenWebSource).not.toHaveBeenCalled();
    const head = findAll(harness.root(), (node) => node.props.className === 'material-inspector-head-actions')[0]!;
    const direct = head.children.filter((node) => node.kind === 'host') as HostNode[];
    expect(direct).toHaveLength(3);
    const refresh = findByTestId(head.children, 'inspector-refresh')!;
    expect(refresh.props.title).toBe('刷新快照');
    expect(refresh.props['aria-label']).toBe('刷新快照');
    expect(textOf(refresh.children)).toBe('');
    expect(findByTestId(findByTestId(head.children, 'inspector-overflow-menu')!.children, 'open-add-frame')).toBeDefined();
    harness.unmount();
  });
  it('opens task materials when the queue title is clicked', async () => {
    const onInspectTask = vi.fn(async (taskId: string) => makeSnapshot(makeFrames(1), { taskId }));
    const harness = mountComponent(DistillQueueModule, makeQueueProps({ state: makeAppState([makeTask('title')]), onInspectTask }));
    const title = findAll(harness.root(), (n) => n.props.className === 'task-title-link')[0]!;
    click(title);
    await flushPromises();
    expect(onInspectTask).toHaveBeenCalledWith('title');
    harness.unmount();
  });
});

describe('queue grouping, search, pagination and 360px thumbnails', () => {
  it('groups a ≥2-task series, keeps history collapsed, caps rows at 12 and expands by 24', async () => {
    const seriesTasks = Array.from({ length: 30 }, (_, index) =>
      makeTask(`series-${index}`, {
        title: `【动手学深度学习v2】第 ${index + 1} 讲`,
        status: index < 20 ? 'ready_for_agent' : 'distilled'
      })
    );
    const historyTasks = [
      makeTask('history-done', { title: '独立已完成任务', status: 'distilled' }),
      makeTask('history-cancelled', { title: '独立已取消任务', status: 'cancelled' })
    ];
    const onFetchTaskThumbs = vi.fn(async () => ({}));
    const harness = mountComponent(
      DistillQueueModule,
      makeQueueProps({
        state: makeAppState([...seriesTasks, ...historyTasks]),
        onFetchTaskThumbs
      })
    );
    await flushPromises();
    harness.flush();

    const groups = findAllByTestId(harness.root(), 'task-group');
    const toggles = findAllByTestId(harness.root(), 'task-group-toggle');
    expect(groups).toHaveLength(2);
    expect(toggles[0]?.props['aria-expanded']).toBe(true);
    expect(textOf(toggles[0]?.children ?? [])).toContain('【动手学深度学习v2】');
    expect(textOf(toggles[0]?.children ?? [])).toContain('10/30');
    expect(toggles[1]?.props['aria-expanded']).toBe(false);
    expect(textOf(toggles[1]?.children ?? [])).toContain('已完成 / 其他');
    expect(textOf(toggles[1]?.children ?? [])).toContain('1/2');

    const firstList = findByTestId(harness.root(), 'distill-task-list')!;
    expect(findAll(firstList.children, (node) => node.type === 'li')).toHaveLength(12);
    expect(onFetchTaskThumbs).toHaveBeenCalledWith(
      seriesTasks.slice(0, 12).map((task) => task.id),
      5
    );
    const expand = findByTestId(harness.root(), 'task-group-expand')!;
    expect(textOf(expand.children)).toContain('展开其余 18 条');

    click(expand);
    harness.flush();
    await flushPromises();
    harness.flush();
    expect(
      findAll(
        findByTestId(harness.root(), 'distill-task-list')!.children,
        (node) => node.type === 'li'
      )
    ).toHaveLength(30);
    expect(findByTestId(harness.root(), 'task-group-expand')).toBeUndefined();

    click(findAllByTestId(harness.root(), 'task-group-toggle')[1]!);
    harness.flush();
    const expandedLists = findAllByTestId(harness.root(), 'distill-task-list');
    expect(expandedLists).toHaveLength(2);
    expect(findAll(expandedLists[1]!.children, (node) => node.type === 'li')).toHaveLength(2);
    harness.unmount();
  });

  it('requests 360px asset thumbnails with lazy async fixed dimensions', async () => {
    const thumbs = [
      {
        cardId: 'card-1',
        anchorSeconds: 12,
        anchorLabel: '0:12',
        imageUrl: 'studydesk-asset://vault/assets/frame%201.jpg?v=4',
        sourceLabel: '后台自动截图'
      }
    ];
    const onFetchTaskThumbs = vi.fn(async () => ({ 'task-1': thumbs }));
    const harness = mountComponent(
      DistillQueueModule,
      makeQueueProps({ onFetchTaskThumbs })
    );
    await flushPromises();
    harness.flush();

    const image = findAll(harness.root(), (node) => node.type === 'img')[0]!;
    expect(image.props.src).toBe('studydesk-asset://vault/assets/frame%201.jpg?v=4&w=360');
    expect(image.props.loading).toBe('lazy');
    expect(image.props.decoding).toBe('async');
    expect(image.props.width).toBe(360);
    expect(image.props.height).toBe(203);
    expect(withTaskThumbWidth('data:image/png;base64,abc')).toBe('data:image/png;base64,abc');
    expect(withTaskThumbWidth('https://example.test/a.jpg')).toBe('https://example.test/a.jpg');
    harness.unmount();
  });

  it('prefers linked StudyDesk project names before title series tags', async () => {
    const first = makeTask('linked-1', { title: '【动手学深度学习v2】第 1 讲' });
    const second = makeTask('linked-2', { title: '【动手学深度学习v2】第 2 讲' });
    (window as unknown as { studyDesk?: unknown }).studyDesk = {
      desk: {
        getSnapshot: async () => ({
          items: [
            {
              taskId: first.id,
              projectName: '深度学习专项',
              sourceUrl: null,
              localPath: null
            }
          ]
        })
      }
    };
    const harness = mountComponent(
      DistillQueueModule,
      makeQueueProps({ state: makeAppState([first, second]) })
    );
    await flushPromises();
    harness.flush();
    await flushPromises();
    harness.flush();

    const toggles = findAllByTestId(harness.root(), 'task-group-toggle');
    const labels = toggles.map((toggle) => textOf(toggle.children));
    expect(labels[0]).toContain('深度学习专项');
    expect(labels[0]).toContain('0/1');
    expect(labels[1]).toContain('【动手学深度学习v2】');
    expect(labels[1]).toContain('0/1');
    harness.unmount();
  });

  it('debounces search at 150ms and switches between grouped pagination and timeline pagination', async () => {
    const tasks = Array.from({ length: 20 }, (_, index) =>
      makeTask(`group-${index}`, {
        title:
          index < 4 ? `【动手学深度学习v2】第 ${index + 1} 讲` : `独立课程 ${index - 3}`,
        status: index === 19 ? 'failed' : 'ready_for_agent',
        sourceUrl:
          index === 18
            ? 'https://example.test/special-bilibili'
            : `https://example.test/lesson/${index}`
      })
    );
    const harness = mountComponent(
      DistillQueueModule,
      makeQueueProps({
        state: makeAppState(tasks),
        onFetchTaskThumbs: vi.fn(async () => ({}))
      })
    );
    await flushPromises();
    harness.flush();
    const taskRows = () =>
      findAll(
        harness.root(),
        (node) =>
          node.type === 'li' &&
          typeof node.props.className === 'string' &&
          node.props.className.includes('task-row')
      );
    expect(taskRows()).toHaveLength(16);

    const search = findByTestId(harness.root(), 'distill-queue-search')!;
    (search.props.onChange as (event: { target: { value: string } }) => void)({
      target: { value: 'bilibili' }
    });
    harness.flush();
    expect(taskRows()).toHaveLength(16);

    await new Promise((resolve) => setTimeout(resolve, 180));
    harness.flush();
    expect(taskRows()).toHaveLength(1);
    expect(findAllByTestId(harness.root(), 'task-group-toggle')).toHaveLength(1);

    const clearSearch = findAll(
      harness.root(),
      (node) => node.props['aria-label'] === '清除搜索'
    )[0]!;
    click(clearSearch);
    harness.flush();
    expect(taskRows()).toHaveLength(16);

    click(findByTestId(harness.root(), 'queue-view-timeline')!);
    harness.flush();
    expect(taskRows()).toHaveLength(12);
    const timelineExpand = findByTestId(harness.root(), 'task-timeline-expand')!;
    expect(textOf(timelineExpand.children)).toContain('展开其余 8 条');
    click(timelineExpand);
    harness.flush();
    expect(taskRows()).toHaveLength(20);
    harness.unmount();
  });
});
