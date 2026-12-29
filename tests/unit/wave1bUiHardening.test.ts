import React, { isValidElement, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState, DistillTask } from '../../src/shared/ipc';
import type { TaskFramePreview, TaskMaterialSnapshot } from '../../src/shared/taskInspector';
import type { VaultTreeNode } from '../../src/shared/vaultWorkspace';
import {
  TaskMaterialDrawer,
  computeFloatingPlacement,
  isImeKeyEvent
} from '../../src/renderer/src/ui/TaskMaterialDrawer';
import { DistillQueueModule } from '../../src/renderer/src/modules/DistillQueueModule';
import {
  PaperSelect,
  nextPaperSelectIndex
} from '../../src/renderer/src/modules/settings/PaperControls';
import {
  VaultFileTree,
  resolveVisibleFocusPath
} from '../../src/renderer/src/modules/vault/VaultFileTree';
import { StudyDeskHomeView } from '../../src/renderer/src/modules/desk-home/StudyDeskHomeView';
import { createInMemoryDeskHomeClient } from '../../src/renderer/src/modules/desk-home/client';
import { resetTopModalStack } from '../../src/renderer/src/ui/topModalStack';

// ---------------------------------------------------------------------------
// Minimal React 19 hook harness with host ref tracking and fake DOM nodes
// ---------------------------------------------------------------------------

type DomListener = {
  type: string;
  capture: boolean;
  listener: (event: Record<string, unknown>) => void;
};

function optionCapture(options: unknown): boolean {
  return (
    options === true ||
    (typeof options === 'object' &&
      options !== null &&
      Boolean((options as { capture?: boolean }).capture))
  );
}

function matchesComplex(node: FakeDomNode, selector: string): boolean {
  if (selector === '[role="dialog"][aria-modal="true"]') {
    return node.attrs.role === 'dialog' && node.attrs['aria-modal'] === 'true';
  }
  if (selector === '[role="alertdialog"]') return node.attrs.role === 'alertdialog';
  if (selector === '[data-top-modal="true"]') return node.attrs['data-top-modal'] === 'true';
  if (selector === '[data-sdh-modal-root]') return node.attrs['data-sdh-modal-root'] === 'true';
  if (selector === '[role="option"]') return node.attrs.role === 'option';
  return false;
}

class FakeDomNode {
  nodeType = 1;
  tagName: string;
  className = '';
  parentElement: FakeDomNode | null = null;
  children: FakeDomNode[] = [];
  style: Record<string, string> = { display: '', zIndex: '' };
  isConnected = true;
  rect = { top: 100, bottom: 130, left: 100, right: 132, width: 32, height: 30 };
  scrollHeight = 300;
  attrs: Record<string, string | null> = {};
  ownerDoc: FakeDocument;

  constructor(doc: FakeDocument, tag = 'DIV') {
    this.ownerDoc = doc;
    this.tagName = tag;
  }

  contains(target: unknown): boolean {
    let cur = target as FakeDomNode | null;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement ?? null;
    }
    return false;
  }

  focus(): void {
    this.ownerDoc.activeElement = this;
  }

  getBoundingClientRect() {
    return { ...this.rect, x: this.rect.left, y: this.rect.top };
  }

  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }

  querySelectorAll(selector: string): FakeDomNode[] {
    const parts = selector
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    const out: FakeDomNode[] = [];
    const visit = (node: FakeDomNode): void => {
      for (const child of node.children) {
        if (parts.some((part) => matchesComplex(child, part))) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }
}

class FakeDocument {
  body: FakeDomNode;
  activeElement: FakeDomNode | null = null;
  listeners: DomListener[] = [];
  extraModalRoots: FakeDomNode[] = [];

  constructor() {
    this.body = new FakeDomNode(this, 'BODY');
  }

  addEventListener(type: string, listener: unknown, options?: unknown): void {
    this.listeners.push({
      type,
      capture: optionCapture(options),
      listener: listener as (event: Record<string, unknown>) => void
    });
  }

  removeEventListener(type: string, listener: unknown, options?: unknown): void {
    const capture = optionCapture(options);
    this.listeners = this.listeners.filter(
      (entry) => !(entry.type === type && entry.listener === listener && entry.capture === capture)
    );
  }

  querySelector(selector: string): FakeDomNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeDomNode[] {
    const parts = selector
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    const out: FakeDomNode[] = [];
    const visit = (node: FakeDomNode): void => {
      for (const child of node.children) {
        if (parts.some((part) => matchesComplex(child, part))) out.push(child);
        visit(child);
      }
    };
    visit(this.body);
    for (const extra of this.extraModalRoots) {
      if (parts.some((part) => matchesComplex(extra, part))) out.push(extra);
      visit(extra);
    }
    return out;
  }
}

class FakeWindow {
  listeners: DomListener[] = [];
  innerWidth = 1280;
  innerHeight = 800;
  setTimeout = globalThis.setTimeout.bind(globalThis);
  clearTimeout = globalThis.clearTimeout.bind(globalThis);
  getComputedStyle(): { overflowY: string; display: string; visibility: string } {
    return { overflowY: 'visible', display: 'block', visibility: 'visible' };
  }

  addEventListener(type: string, listener: unknown, options?: unknown): void {
    this.listeners.push({
      type,
      capture: optionCapture(options),
      listener: listener as (event: Record<string, unknown>) => void
    });
  }

  removeEventListener(type: string, listener: unknown, options?: unknown): void {
    const capture = optionCapture(options);
    this.listeners = this.listeners.filter(
      (entry) => !(entry.type === type && entry.listener === listener && entry.capture === capture)
    );
  }
}

function dispatchWindowEvent(
  fakeWin: FakeWindow,
  type: string,
  init: Record<string, unknown> = {}
): Record<string, unknown> {
  let immediateStopped = false;
  const event: Record<string, unknown> = {
    type,
    key: '',
    keyCode: 0,
    isComposing: false,
    defaultPrevented: false,
    preventDefault() {
      event.defaultPrevented = true;
    },
    stopPropagation() {},
    stopImmediatePropagation() {
      immediateStopped = true;
    },
    ...init
  };
  const listeners = [...fakeWin.listeners].sort((a, b) => Number(b.capture) - Number(a.capture));
  for (const entry of listeners) {
    if (entry.type !== type) continue;
    if (immediateStopped) break;
    entry.listener(event);
  }
  return event;
}

function dispatchDocEvent(
  fakeDoc: FakeDocument,
  type: string,
  init: Record<string, unknown> = {}
): void {
  const event: Record<string, unknown> = {
    type,
    defaultPrevented: false,
    preventDefault() {
      event.defaultPrevented = true;
    },
    stopPropagation() {},
    ...init
  };
  for (const entry of [...fakeDoc.listeners]) {
    if (entry.type === type) entry.listener(event);
  }
}

type HostNode = {
  kind: 'host';
  type: string;
  props: Record<string, unknown>;
  children: ExpandedNode[];
  dom: FakeDomNode;
};
type PortalNode = { kind: 'portal'; container: unknown; children: ExpandedNode[] };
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
    __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
  }
).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

function depsEqual(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => Object.is(v, b[i]));
}

function mountComponent<P>(
  Component: (props: P) => ReactElement | null,
  initialProps: P,
  fakeDoc: FakeDocument
): {
  root: () => ExpandedNode[];
  update: (nextProps: P) => void;
  flush: () => void;
  unmount: () => void;
} {
  let currentProps = initialProps;
  let instancesByKey = new Map<string, Instance>();
  let nextInstances = new Map<string, Instance>();
  const rootInst: Instance = makeInstance(
    Component as unknown as (props: Record<string, unknown>) => ReactElement | null,
    initialProps as Record<string, unknown>
  );
  instancesByKey.set('__root__', rootInst);
  let domByPath = new Map<string, FakeDomNode>();
  let mountedRefs = new Map<
    string,
    { apply: (el: FakeDomNode | null) => void; dom: FakeDomNode }
  >();
  let cachedTree: ExpandedNode[] = [];
  let flushing = false;
  let needsPass = false;
  let insideEffect = false;
  let passDepth = 0;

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
      if (!flushing && !insideEffect && passDepth === 0) flush();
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
      useReducer(reducer: (s: unknown, a: unknown) => unknown, arg: unknown) {
        const idx = inst.cursor++;
        const slot = boxAt(idx);
        if (!('value' in slot)) slot.value = arg;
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
      }
    };
    const prevH = REACT_INTERNALS.H;
    REACT_INTERNALS.H = dispatcher;
    inst.cursor = 0;
    inst.pending = [];
    let out: ReactElement | null;
    passDepth += 1;
    try {
      out = inst.fn(inst.props);
    } finally {
      REACT_INTERNALS.H = prevH;
      passDepth -= 1;
    }
    insideEffect = true;
    for (const eff of inst.pending) {
      const slot = inst.slots[eff.idx]!;
      if (slot.cleanup) slot.cleanup();
      const cleanup = eff.create();
      slot.deps = eff.deps;
      slot.cleanup = typeof cleanup === 'function' ? (cleanup as () => void) : undefined;
    }
    insideEffect = false;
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
      return expand(runInstance(inst), `${path}/$`);
    }
    if (type === React.Fragment) {
      return expand((node.props as { children?: unknown }).children, `${path}.f`);
    }
    if (typeof type === 'string') {
      const props = { ...(node.props as Record<string, unknown>) };
      const kids = props.children;
      delete props.children;
      let dom = domByPath.get(path);
      if (!dom) {
        dom = new FakeDomNode(fakeDoc, type.toUpperCase());
        domByPath.set(path, dom);
      }
      dom.className = typeof props.className === 'string' ? props.className : '';
      dom.attrs = {};
      for (const [attrKey, attrVal] of Object.entries(props)) {
        if (attrKey.startsWith('aria-') || attrKey.startsWith('data-') || attrKey === 'role') {
          if (attrVal !== undefined && attrVal !== null) dom.attrs[attrKey] = String(attrVal);
        }
      }
      return [{ kind: 'host', type, props, children: expand(kids, `${path}.c`), dom }];
    }
    return [];
  }

  function linkDomParents(nodes: ExpandedNode[], parentDom: FakeDomNode | null): void {
    for (const node of nodes) {
      if (typeof node === 'string') continue;
      if (node.kind === 'portal') {
        linkDomParents(node.children, parentDom);
      } else {
        node.dom.parentElement = parentDom;
        node.dom.isConnected = true;
        parentDom?.children.push(node.dom);
        linkDomParents(node.children, node.dom);
      }
    }
  }

  function syncRefs(nodes: ExpandedNode[]): void {
    const nextMounted = new Map<
      string,
      { apply: (el: FakeDomNode | null) => void; dom: FakeDomNode }
    >();
    const walk = (list: ExpandedNode[], pathPrefix: string): void => {
      list.forEach((item, idx) => {
        if (typeof item === 'string') return;
        if (item.kind === 'portal') {
          walk(item.children, `${pathPrefix}.p${idx}`);
          return;
        }
        const ref = item.props.ref;
        if (typeof ref === 'function') {
          const key = `${pathPrefix}.${idx}:${item.type}`;
          nextMounted.set(key, {
            apply: (el) => (ref as (value: unknown) => void)(el),
            dom: item.dom
          });
        } else if (ref && typeof ref === 'object' && 'current' in ref) {
          const key = `${pathPrefix}.${idx}:${item.type}`;
          const box = ref as { current: unknown };
          nextMounted.set(key, {
            apply: (el) => {
              box.current = el;
            },
            dom: item.dom
          });
        }
        const childPath = `${pathPrefix}.${idx}.${item.type}`;
        walk(item.children, childPath);
      });
    };
    walk(nodes, 'root');
    for (const prev of mountedRefs.values()) prev.apply(null);
    for (const next of nextMounted.values()) next.apply(next.dom);
    mountedRefs = nextMounted;
  }

  function disposeUnused(): void {
    for (const [key, inst] of instancesByKey.entries()) {
      if (!nextInstances.has(key)) {
        for (const slot of inst.slots) {
          if (slot && typeof slot.cleanup === 'function') slot.cleanup();
        }
      }
    }
  }

  function performPass(): void {
    nextInstances = new Map();
    nextInstances.set('__root__', rootInst);
    for (const dom of domByPath.values()) {
      dom.parentElement = null;
      dom.children = [];
    }
    fakeDoc.body.children = [];
    rootInst.props = currentProps as Record<string, unknown>;
    cachedTree = expand(runInstance(rootInst), '__root__');
    linkDomParents(cachedTree, fakeDoc.body);
    syncRefs(cachedTree);
    disposeUnused();
    instancesByKey = nextInstances;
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
          if (slot && typeof slot.cleanup === 'function') slot.cleanup();
        }
      }
      for (const { apply } of mountedRefs.values()) apply(null);
      instancesByKey = new Map();
    }
  };
}

function findAll(nodes: ExpandedNode[], predicate: (node: HostNode) => boolean): HostNode[] {
  const out: HostNode[] = [];
  for (const node of nodes) {
    if (typeof node === 'string') continue;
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
    .map((node) => {
      if (typeof node === 'string') return node;
      if (node.kind === 'host' || node.kind === 'portal') return textOf(node.children);
      return '';
    })
    .join('');
}

function clickNode(node: HostNode, init: Record<string, unknown> = {}): void {
  const handler = node.props.onClick as ((event: unknown) => void) | undefined;
  handler?.({
    target: node.dom,
    currentTarget: node.dom,
    shiftKey: false,
    stopPropagation: () => undefined,
    preventDefault: () => undefined,
    ...init
  });
}

let fakeWin: FakeWindow;
let fakeDoc: FakeDocument;
let originalWindow: PropertyDescriptor | undefined;
let originalDocument: PropertyDescriptor | undefined;
let originalElement: PropertyDescriptor | undefined;
const mountedHarnesses: Array<{ unmount: () => void }> = [];

function track<T extends { unmount: () => void }>(harness: T): T {
  mountedHarnesses.push(harness);
  return harness;
}

beforeEach(() => {
  resetTopModalStack();
  fakeDoc = new FakeDocument();
  fakeWin = new FakeWindow();
  originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  originalElement = Object.getOwnPropertyDescriptor(globalThis, 'Element');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: fakeWin
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: fakeDoc
  });
  Object.defineProperty(globalThis, 'Element', {
    configurable: true,
    writable: true,
    value: FakeDomNode
  });
});

afterEach(() => {
  while (mountedHarnesses.length > 0) {
    const item = mountedHarnesses.pop()!;
    try {
      item.unmount();
    } catch {
      // ignore cleanup failures in tests
    }
  }
  resetTopModalStack();
  for (const [key, descriptor] of [
    ['window', originalWindow],
    ['document', originalDocument],
    ['Element', originalElement]
  ] as const) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete (globalThis as Record<string, unknown>)[key];
  }
});

function makeFrames(count: number): TaskFramePreview[] {
  return Array.from({ length: count }, (_, i) => {
    const sec = i * 4 + 6;
    return {
      cardId: `card-${i + 1}`,
      anchorSeconds: sec,
      anchorLabel: `0:${String(sec).padStart(2, '0')}`,
      imageUrl: `data:image/png;base64,frame${i}`,
      imageRelPath: `frames/f${i}.png`,
      sourceLabel: '后台自动截图',
      track: 'distill' as const,
      note: '',
      createdAt: '2026-12-26T00:00:00.000Z',
      fileExists: true
    };
  });
}

function makeSnapshot(frames: TaskFramePreview[]): TaskMaterialSnapshot {
  return {
    ok: true,
    taskId: 'task-1',
    title: '线性代数第 3 讲',
    day: '2026-12-29',
    sourceUrl: 'https://example.test/video',
    packId: 'a'.repeat(32),
    kind: 'web_distill',
    status: 'ready_for_agent',
    summary: {
      headline: '已捕获课程画面',
      pills: [],
      audioRecordedSeconds: 300,
      needsAsrAction: false,
      technicalDetail: 'tech'
    },
    frames,
    totalFrames: frames.length,
    transcripts: [],
    totalTranscripts: 0,
    audioChunksCount: 4,
    pendingAudioChunks: 0,
    failedAudioChunks: 0,
    foregroundNote: null
  } as unknown as TaskMaterialSnapshot;
}

function makeTask(id: string): DistillTask {
  return {
    id,
    packId: 'b'.repeat(32),
    kind: 'web_distill',
    status: 'ready_for_agent',
    title: `课程 ${id}`,
    subject: '',
    course: '',
    lesson: '',
    sourceUrl: 'https://example.test/course',
    localPath: null,
    day: '2026-12-29',
    progress: 100,
    progressLabel: '已就绪',
    frameCount: 20,
    segmentCount: 0,
    durationSeconds: 600,
    coverageNote: '',
    pendingAudioChunks: 0,
    failedAudioChunks: 0,
    aiDraftPath: null,
    error: null,
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z'
  } as unknown as DistillTask;
}

const treeFile = (relPath: string): VaultTreeNode => ({
  kind: 'file',
  relPath,
  name: relPath.split('/').at(-1)!,
  parentRelPath: relPath.split('/').slice(0, -1).join('/'),
  scope: 'managed_notes',
  updatedAt: '2026-12-29T00:00:00.000Z'
});

const treeFolder = (relPath: string, children: VaultTreeNode[]): VaultTreeNode => ({
  ...treeFile(relPath),
  kind: 'folder',
  children
});

// ---------------------------------------------------------------------------
// A01 Gallery dot selection -> one-step multi-select, Shift range, no lightbox
// ---------------------------------------------------------------------------

describe('A01 gallery circle selection and multi-select continuity', () => {
  it('dot click enters multi-select with card-1 as anchor, Shift+click 4th selects 4 without lightbox', () => {
    const props = {
      open: true,
      loading: false,
      runningAsr: false,
      snapshot: makeSnapshot(makeFrames(8)),
      coverage: null,
      onClose: vi.fn(),
      onDeleteFrame: vi.fn(async () => true)
    };
    const harness = track(mountComponent(TaskMaterialDrawer, props, fakeDoc));
    const dot1 = findByTestId(harness.root(), 'toggle-select-dot-card-1')!;
    expect(dot1).toBeDefined();
    clickNode(dot1);
    harness.flush();

    const toggleBtn = findByTestId(harness.root(), 'toggle-gallery-multi-select')!;
    expect(textOf(toggleBtn.children)).toContain('退出多选');
    expect(textOf(findByTestId(harness.root(), 'batch-delete-selected')!.children)).toContain(
      '批量删除已选 (1)'
    );

    const thumbs = findAll(
      harness.root(),
      (n) => n.type === 'button' && n.props.className === 'material-frame-thumb-btn'
    );
    clickNode(thumbs[1]!);
    harness.flush();
    expect(textOf(findByTestId(harness.root(), 'batch-delete-selected')!.children)).toContain(
      '批量删除已选 (2)'
    );
    expect(findByTestId(harness.root(), 'material-lightbox')).toBeUndefined();

    clickNode(thumbs[3]!, { shiftKey: true });
    harness.flush();
    expect(textOf(findByTestId(harness.root(), 'batch-delete-selected')!.children)).toContain(
      '批量删除已选 (4)'
    );
    expect(findByTestId(harness.root(), 'material-lightbox')).toBeUndefined();
    for (const id of ['card-1', 'card-2', 'card-3', 'card-4']) {
      expect(findByTestId(harness.root(), `select-frame-${id}`)?.props.checked).toBe(true);
    }
    harness.unmount();
  });

  it('only exit or explicit clear resets selection; re-entering multi-select after dot never wipes existing set', () => {
    const props = {
      open: true,
      loading: false,
      runningAsr: false,
      snapshot: makeSnapshot(makeFrames(6)),
      coverage: null,
      onClose: vi.fn(),
      onDeleteFrame: vi.fn(async () => true)
    };
    const harness = track(mountComponent(TaskMaterialDrawer, props, fakeDoc));
    clickNode(findByTestId(harness.root(), 'toggle-select-dot-card-2')!);
    harness.flush();
    expect(textOf(findByTestId(harness.root(), 'batch-delete-selected')!.children)).toContain(
      '批量删除已选 (1)'
    );

    clickNode(findByTestId(harness.root(), 'toggle-gallery-multi-select')!);
    harness.flush();
    expect(textOf(findByTestId(harness.root(), 'toggle-gallery-multi-select')!.children)).toContain(
      '多选管理'
    );
    expect(findByTestId(harness.root(), 'batch-delete-selected')).toBeUndefined();

    clickNode(findByTestId(harness.root(), 'toggle-select-dot-card-3')!);
    harness.flush();
    clickNode(findByTestId(harness.root(), 'gallery-clear-selection')!);
    harness.flush();
    expect(findByTestId(harness.root(), 'select-frame-card-3')?.props.checked).toBe(false);
    expect(findByTestId(harness.root(), 'batch-delete-selected')?.props.disabled).toBe(true);
    harness.unmount();
  });

  it('checkbox change with null nativeEvent.shiftKey still selects range via onClick shift capture', () => {
    const harness = track(
      mountComponent(
        TaskMaterialDrawer,
        {
          open: true,
          loading: false,
          runningAsr: false,
          snapshot: makeSnapshot(makeFrames(6)),
          coverage: null,
          onClose: vi.fn(),
          onDeleteFrame: async () => true
        },
        fakeDoc
      )
    );
    clickNode(findByTestId(harness.root(), 'toggle-select-dot-card-1')!);
    harness.flush();
    const cb4 = findByTestId(harness.root(), 'select-frame-card-4')!;
    (cb4.props.onClick as (event: unknown) => void)({ shiftKey: true });
    (cb4.props.onChange as (event: unknown) => void)({ nativeEvent: {} });
    harness.flush();
    expect(textOf(findByTestId(harness.root(), 'batch-delete-selected')!.children)).toContain(
      '批量删除已选 (4)'
    );
    expect(findByTestId(harness.root(), 'material-lightbox')).toBeUndefined();
    harness.unmount();
  });
});

// ---------------------------------------------------------------------------
// A11 IME composition protection
// ---------------------------------------------------------------------------

describe('A11 IME composition guards', () => {
  it('isImeKeyEvent detects native/synthetic composition, keyCode 229 and defaultPrevented', () => {
    expect(isImeKeyEvent({ isComposing: true, keyCode: 13 })).toBe(true);
    expect(isImeKeyEvent({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(isImeKeyEvent({ nativeEvent: { isComposing: true, keyCode: 13 } })).toBe(true);
    expect(isImeKeyEvent({ nativeEvent: { keyCode: 229 } })).toBe(true);
    expect(isImeKeyEvent({ keyCode: 13, defaultPrevented: true })).toBe(true);
    expect(isImeKeyEvent({ keyCode: 13, isComposing: false })).toBe(false);
  });

  it('VaultFileTree rename ignores Enter/Escape during IME composition or keyCode 229', () => {
    const onRename = vi.fn(async () => undefined);
    const props = {
      vaultRootName: 'Vault',
      rootNodes: [treeFolder('notes', [treeFile('notes/alpha.md')])],
      activeRelPath: 'notes/alpha.md',
      width: 260,
      onCollapse: vi.fn(),
      searchMode: 'tree' as const,
      searchQuery: '',
      onSearchQueryChange: vi.fn(),
      onSearchModeChange: vi.fn(),
      onPreflightMove: vi.fn(
        async () => ({ ok: true, allowed: true, blockers: [], warnings: [] }) as never
      ),
      onOpenFile: vi.fn(),
      onCreateNote: vi.fn(async () => undefined),
      onCreateFolder: vi.fn(async () => undefined),
      onRename,
      onMove: vi.fn(async () => undefined),
      onTrash: vi.fn(async () => undefined),
      onReveal: vi.fn(async () => undefined)
    };
    const harness = track(mountComponent(VaultFileTree, props, fakeDoc));
    const row = findAll(harness.root(), (n) => n.props.role === 'treeitem').find((n) =>
      textOf(n.children).includes('alpha.md')
    )!;
    (row.props.onKeyDown as (event: unknown) => void)({ key: 'F2', preventDefault() {} });
    harness.flush();

    const renameInput = findAll(
      harness.root(),
      (n) => n.type === 'input' && n.props['aria-label'] === '重命名'
    )[0]!;
    const inputKeyDown = renameInput.props.onKeyDown as (event: unknown) => void;
    const keyEvt = (overrides: Record<string, unknown>) => ({
      key: 'Enter',
      keyCode: 13,
      nativeEvent: { isComposing: false, keyCode: 13 },
      defaultPrevented: false,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      ...overrides
    });

    inputKeyDown(keyEvt({ nativeEvent: { isComposing: true, keyCode: 13 } }));
    harness.flush();
    expect(onRename).not.toHaveBeenCalled();

    inputKeyDown(keyEvt({ keyCode: 229, nativeEvent: { isComposing: false, keyCode: 229 } }));
    harness.flush();
    expect(onRename).not.toHaveBeenCalled();

    inputKeyDown(
      keyEvt({ key: 'Escape', nativeEvent: { isComposing: true, keyCode: 229 }, keyCode: 229 })
    );
    harness.flush();
    expect(
      findAll(harness.root(), (n) => n.type === 'input' && n.props['aria-label'] === '重命名')
    ).toHaveLength(1);

    inputKeyDown(keyEvt({ defaultPrevented: true }));
    harness.flush();
    expect(onRename).not.toHaveBeenCalled();

    inputKeyDown(keyEvt({}));
    harness.flush();
    expect(onRename).toHaveBeenCalledTimes(1);
    expect(onRename).toHaveBeenCalledWith('notes/alpha.md', 'alpha.md');

    const rowAgain = findAll(harness.root(), (n) => n.props.role === 'treeitem').find((n) =>
      textOf(n.children).includes('alpha.md')
    )!;
    (rowAgain.props.onKeyDown as (event: unknown) => void)({ key: 'F2', preventDefault() {} });
    harness.flush();
    const input2 = findAll(
      harness.root(),
      (n) => n.type === 'input' && n.props['aria-label'] === '重命名'
    )[0]!;
    (input2.props.onKeyDown as (event: unknown) => void)(
      keyEvt({ key: 'Escape', nativeEvent: { isComposing: false, keyCode: 27 }, keyCode: 27 })
    );
    harness.flush();
    expect(
      findAll(harness.root(), (n) => n.type === 'input' && n.props['aria-label'] === '重命名')
    ).toHaveLength(0);
    expect(onRename).toHaveBeenCalledTimes(1);
    harness.unmount();
  });

  it('VaultFileTree rename keeps a tabbable input during rename and ignores compositionstart blur/Enter', () => {
    const onRename = vi.fn(async () => undefined);
    const props = {
      vaultRootName: 'Vault',
      rootNodes: [treeFolder('notes', [treeFile('notes/alpha.md')])],
      activeRelPath: 'notes/alpha.md',
      width: 260,
      onCollapse: vi.fn(),
      searchMode: 'tree' as const,
      searchQuery: '',
      onSearchQueryChange: vi.fn(),
      onSearchModeChange: vi.fn(),
      onPreflightMove: vi.fn(
        async () => ({ ok: true, allowed: true, blockers: [], warnings: [] }) as never
      ),
      onOpenFile: vi.fn(),
      onCreateNote: vi.fn(async () => undefined),
      onCreateFolder: vi.fn(async () => undefined),
      onRename,
      onMove: vi.fn(async () => undefined),
      onTrash: vi.fn(async () => undefined),
      onReveal: vi.fn(async () => undefined)
    };
    const harness = track(mountComponent(VaultFileTree, props, fakeDoc));
    const row = findAll(harness.root(), (n) => n.props.role === 'treeitem').find((n) =>
      textOf(n.children).includes('alpha.md')
    )!;
    (row.props.onKeyDown as (event: unknown) => void)({ key: 'F2', preventDefault() {} });
    harness.flush();
    const renameInput = findAll(
      harness.root(),
      (n) => n.type === 'input' && n.props['aria-label'] === '重命名'
    )[0]!;
    expect(renameInput.props.tabIndex).toBe(0);
    expect(findAll(harness.root(), (n) => n.props.tabIndex === 0).length).toBeGreaterThanOrEqual(1);

    (renameInput.props.onCompositionStart as () => void)();
    (renameInput.props.onKeyDown as (event: unknown) => void)({
      key: 'Enter',
      keyCode: 13,
      preventDefault() {},
      stopPropagation() {}
    });
    expect(onRename).not.toHaveBeenCalled();
    (renameInput.props.onBlur as () => void)();
    harness.flush();
    expect(onRename).not.toHaveBeenCalled();
    harness.unmount();
  });

  it('StudyDeskHomeView window Escape skips IME and lets upper dialogs handle Esc before exiting multi-select', async () => {
    const client = createInMemoryDeskHomeClient({
      projects: [{ id: 'p1', name: '线性代数' }],
      items: [{ id: 'v1', kind: 'todo', title: '第一章习题', projectId: 'p1', sortOrder: 0 }]
    });
    const snapshot = await client.getSnapshot();
    const props = {
      state: null,
      client,
      initialSnapshot: snapshot,
      initialFilter: 'all' as const,
      today: '2026-12-29'
    };
    const harness = track(mountComponent(StudyDeskHomeView, props, fakeDoc));
    const isMultiSelecting = () =>
      findAll(
        harness.root(),
        (n) =>
          n.props['aria-pressed'] === true && String(n.props.className).includes('sdh-select-mode')
      ).length === 1;
    const multiBtn = findAll(
      harness.root(),
      (n) => typeof n.props.className === 'string' && n.props.className.includes('sdh-select-mode')
    )[0]!;
    clickNode(multiBtn);
    harness.flush();
    expect(isMultiSelecting()).toBe(true);

    dispatchWindowEvent(fakeWin, 'keydown', { key: 'Escape', keyCode: 229, isComposing: false });
    harness.flush();
    expect(isMultiSelecting()).toBe(true);

    clickNode(findByTestId(harness.root(), 'desk-create-project')!);
    harness.flush();

    const dialogInput = findAll(
      harness.root(),
      (n) => n.type === 'input' && n.props.maxLength !== undefined
    )[0]!;
    (dialogInput.props.onChange as (event: unknown) => void)({
      target: { value: '改到一半的文件名' }
    });
    harness.flush();

    dispatchWindowEvent(fakeWin, 'keydown', { key: 'Escape', keyCode: 229, isComposing: true });
    harness.flush();
    expect(
      findAll(harness.root(), (n) => n.type === 'input' && n.props.value === '改到一半的文件名')
    ).toHaveLength(1);
    expect(isMultiSelecting()).toBe(true);

    dispatchWindowEvent(fakeWin, 'keydown', { key: 'Escape', keyCode: 27, isComposing: false });
    harness.flush();
    expect(
      findAll(harness.root(), (n) => n.type === 'input' && n.props.value === '改到一半的文件名')
    ).toHaveLength(0);
    expect(isMultiSelecting()).toBe(true);

    dispatchWindowEvent(fakeWin, 'keydown', { key: 'Escape', keyCode: 27, isComposing: false });
    harness.flush();
    expect(isMultiSelecting()).toBe(false);
    harness.unmount();
  });
});

// ---------------------------------------------------------------------------
// A12 Queue & material `...` menus
// ---------------------------------------------------------------------------

describe('A12 overflow menu placement, outside click and Esc layering', () => {
  it('computeFloatingPlacement flips up near bottom and down near top with bounded maxHeight', () => {
    const bottomRow = computeFloatingPlacement(
      { top: 735, bottom: 765, left: 1000, right: 1030, width: 30, height: 30 },
      {
        preferredWidth: 212,
        minWidth: 212,
        estimatedHeight: 300,
        viewportWidth: 1280,
        viewportHeight: 800
      }
    );
    expect(bottomRow.placement).toBe('top');
    expect(bottomRow.top).toBe('auto');
    expect(typeof bottomRow.bottom).toBe('number');
    expect(Number(bottomRow.bottom)).toBeGreaterThan(0);
    expect(bottomRow.maxHeight).toBeLessThanOrEqual(735);
    expect(bottomRow.maxHeight).toBeGreaterThanOrEqual(96);
    expect(bottomRow.left + bottomRow.width).toBeLessThanOrEqual(1280 - 8);

    const topRow = computeFloatingPlacement(
      { top: 40, bottom: 70, left: 1000, right: 1030, width: 30, height: 30 },
      {
        preferredWidth: 212,
        minWidth: 212,
        estimatedHeight: 260,
        viewportWidth: 1280,
        viewportHeight: 800
      }
    );
    expect(topRow.placement).toBe('bottom');
    expect(topRow.top).toBe(76);
    expect(topRow.maxHeight).toBeGreaterThan(200);
  });

  it('DistillQueueModule menu closes on outside pointerdown, flips at last row, Esc closes menu and restores focus', () => {
    const tasks = [makeTask('task-1'), makeTask('task-2')];
    const state = {
      tasks,
      day: '2026-12-29',
      selectedDay: '2026-12-29',
      course: { url: '', title: '', loading: false, failed: null }
    } as unknown as AppState;
    const props = {
      state,
      surfaceMode: 'focused' as const,
      onPickLocalVideo: vi.fn(async () => ({ canceled: true, filePath: null, fileName: null })),
      onSubmitLocalVideo: vi.fn(async () => ({ ok: true })),
      onStartWebDistill: vi.fn(async () => ({ ok: true })),
      onStopWebDistill: vi.fn(async () => ({ ok: true })),
      onPromoteManual: vi.fn(async () => ({ ok: true })),
      onUpdateTask: vi.fn(async () => ({ ok: true })),
      onDeleteTask: vi.fn(async () => true),
      onRunOfflineAsr: vi.fn(async () => ({ ok: true }) as never),
      onInspectTask: vi.fn(async () => makeSnapshot(makeFrames(5))),
      onFetchTaskThumbs: vi.fn(async () => ({})),
      onGetTaskCoverage: vi.fn(async () => null),
      onCopyText: vi.fn(async () => true),
      onToast: vi.fn()
    };
    const harness = track(mountComponent(DistillQueueModule, props, fakeDoc));
    const buttons = findAll(harness.root(), (n) => n.props['data-testid'] === 'task-overflow-btn');
    const lastBtn = buttons.at(-1)!;
    lastBtn.dom.rect = { top: 740, bottom: 770, left: 1100, right: 1130, width: 30, height: 30 };
    clickNode(lastBtn);
    harness.flush();

    const lastBtnAfter = findAll(
      harness.root(),
      (n) => n.props['data-testid'] === 'task-overflow-btn'
    ).at(-1)!;
    expect(lastBtnAfter.props['aria-expanded']).toBe(true);
    const openMenu = findAll(
      harness.root(),
      (n) =>
        n.props['data-testid'] === 'task-overflow-menu' &&
        String(n.props.className).includes('is-open')
    )[0]!;
    expect(openMenu.props.style).toMatchObject({ position: 'fixed' });
    expect(String(openMenu.props.className)).toContain('is-flipped-up');
    expect(Number(openMenu.props.style.maxHeight)).toBeLessThanOrEqual(740);
    expect(Number(openMenu.props.style.maxHeight)).toBeGreaterThanOrEqual(200);

    dispatchWindowEvent(fakeWin, 'pointerdown', { target: openMenu.dom });
    harness.flush();
    expect(
      findAll(harness.root(), (n) => n.props['data-testid'] === 'task-overflow-btn').at(-1)!.props[
        'aria-expanded'
      ]
    ).toBe(true);

    const blank = new FakeDomNode(fakeDoc, 'MAIN');
    fakeDoc.body.children.push(blank);
    dispatchWindowEvent(fakeWin, 'pointerdown', { target: blank });
    harness.flush();
    expect(
      findAll(harness.root(), (n) => n.props['data-testid'] === 'task-overflow-btn').at(-1)!.props[
        'aria-expanded'
      ]
    ).toBe(false);

    clickNode(
      findAll(harness.root(), (n) => n.props['data-testid'] === 'task-overflow-btn').at(-1)!
    );
    harness.flush();
    const seenByOuter: string[] = [];
    fakeWin.addEventListener('keydown', () => seenByOuter.push('bubble-reached'));
    dispatchWindowEvent(fakeWin, 'keydown', { key: 'Escape', keyCode: 27, isComposing: false });
    harness.flush();
    expect(
      findAll(harness.root(), (n) => n.props['data-testid'] === 'task-overflow-btn').at(-1)!.props[
        'aria-expanded'
      ]
    ).toBe(false);
    expect(fakeDoc.activeElement).toBe(lastBtn.dom);
    expect(seenByOuter).toEqual([]);
    harness.unmount();
  });

  it('TaskMaterialDrawer overflow menu Esc takes priority over multi-select and restores trigger focus', () => {
    const onClose = vi.fn();
    const harness = track(
      mountComponent(
        TaskMaterialDrawer,
        {
          open: true,
          loading: false,
          runningAsr: false,
          snapshot: makeSnapshot(makeFrames(6)),
          coverage: null,
          onClose,
          onDeleteFrame: async () => true
        },
        fakeDoc
      )
    );
    clickNode(findByTestId(harness.root(), 'toggle-select-dot-card-1')!);
    harness.flush();
    expect(textOf(findByTestId(harness.root(), 'batch-delete-selected')!.children)).toContain(
      '批量删除已选 (1)'
    );

    const overflowBtn = findByTestId(harness.root(), 'inspector-overflow-btn')!;
    overflowBtn.dom.rect = { top: 20, bottom: 50, left: 1150, right: 1180, width: 30, height: 30 };
    clickNode(overflowBtn);
    harness.flush();
    expect(findByTestId(harness.root(), 'inspector-overflow-btn')!.props['aria-expanded']).toBe(
      true
    );

    dispatchWindowEvent(fakeWin, 'keydown', { key: 'Escape', keyCode: 27, isComposing: false });
    harness.flush();
    expect(findByTestId(harness.root(), 'inspector-overflow-btn')!.props['aria-expanded']).toBe(
      false
    );
    expect(textOf(findByTestId(harness.root(), 'batch-delete-selected')!.children)).toContain(
      '批量删除已选 (1)'
    );
    expect(fakeDoc.activeElement).toBe(overflowBtn.dom);
    expect(onClose).not.toHaveBeenCalled();

    dispatchWindowEvent(fakeWin, 'keydown', { key: 'Escape', keyCode: 27, isComposing: false });
    harness.flush();
    expect(findByTestId(harness.root(), 'batch-delete-selected')).toBeUndefined();
    expect(onClose).not.toHaveBeenCalled();

    dispatchWindowEvent(fakeWin, 'keydown', { key: 'Escape', keyCode: 27, isComposing: false });
    harness.flush();
    expect(onClose).toHaveBeenCalledTimes(1);

    clickNode(findByTestId(harness.root(), 'inspector-overflow-btn')!);
    harness.flush();
    expect(findByTestId(harness.root(), 'inspector-overflow-btn')!.props['aria-expanded']).toBe(
      true
    );
    const outside = new FakeDomNode(fakeDoc, 'DIV');
    fakeDoc.body.children.push(outside);
    dispatchWindowEvent(fakeWin, 'pointerdown', { target: outside });
    harness.flush();
    expect(findByTestId(harness.root(), 'inspector-overflow-btn')!.props['aria-expanded']).toBe(
      false
    );
    harness.unmount();
  });
});

// ---------------------------------------------------------------------------
// A13 PaperSelect
// ---------------------------------------------------------------------------

describe('A13 PaperSelect scroll close, placement and keyboard focus', () => {
  const options = [
    { value: 'scene', label: '智能帧跳' },
    { value: 'hybrid', label: '混合' },
    { value: 'interval', label: '固定间隔' }
  ] as const;

  it('closes on outer scroll (capture) without closing on inner menu scroll, recomputes on resize', () => {
    const onChange = vi.fn();
    const harness = track(
      mountComponent(
        PaperSelect<'scene' | 'hybrid' | 'interval'>,
        { value: 'scene', options, onChange, ariaLabel: '抓帧算法', testId: 'detect' },
        fakeDoc
      )
    );
    const trigger = findByTestId(harness.root(), 'detect')!;
    trigger.dom.rect = { top: 300, bottom: 332, left: 400, right: 580, width: 180, height: 32 };
    clickNode(trigger);
    harness.flush();
    expect(findByTestId(harness.root(), 'detect')!.props['aria-expanded']).toBe(true);
    const menu1 = findByTestId(harness.root(), 'detect-menu')!;
    expect(menu1.props['data-placement']).toBe('bottom');
    expect(Number(menu1.props.style.maxHeight)).toBeGreaterThan(0);

    dispatchDocEvent(fakeDoc, 'scroll', { target: menu1.dom });
    harness.flush();
    expect(findByTestId(harness.root(), 'detect')!.props['aria-expanded']).toBe(true);

    trigger.dom.rect = { top: 735, bottom: 767, left: 400, right: 580, width: 180, height: 32 };
    dispatchWindowEvent(fakeWin, 'resize');
    harness.flush();
    const menuAfterResize = findByTestId(harness.root(), 'detect-menu')!;
    expect(menuAfterResize.props['data-placement']).toBe('top');
    expect(menuAfterResize.props.style.top).toBe('auto');
    expect(typeof menuAfterResize.props.style.bottom).toBe('number');

    const scroller = new FakeDomNode(fakeDoc, 'DIV');
    fakeDoc.body.children.push(scroller);
    dispatchDocEvent(fakeDoc, 'scroll', { target: scroller });
    harness.flush();
    expect(findByTestId(harness.root(), 'detect')!.props['aria-expanded']).toBe(false);
    harness.unmount();
  });

  it('keyboard ArrowDown + Enter selects option and returns focus to trigger; Esc closes and returns focus without bubbling', () => {
    const onChange = vi.fn();
    const harness = track(
      mountComponent(
        PaperSelect<'scene' | 'hybrid' | 'interval'>,
        { value: 'scene', options, onChange, ariaLabel: '抓帧算法', testId: 'detect' },
        fakeDoc
      )
    );
    expect(nextPaperSelectIndex(0, 1, 3)).toBe(1);
    expect(nextPaperSelectIndex(2, 1, 3)).toBe(0);
    expect(nextPaperSelectIndex(-1, -1, 3)).toBe(2);

    const trigger = findByTestId(harness.root(), 'detect')!;
    (trigger.props.onKeyDown as (event: unknown) => void)({
      key: 'ArrowDown',
      isComposing: false,
      keyCode: 40,
      preventDefault() {},
      stopPropagation() {}
    });
    harness.flush();
    expect(findByTestId(harness.root(), 'detect')!.props['aria-expanded']).toBe(true);

    const menu = findByTestId(harness.root(), 'detect-menu')!;
    (menu.props.onKeyDown as (event: unknown) => void)({
      key: 'ArrowDown',
      isComposing: false,
      keyCode: 40,
      preventDefault() {},
      stopPropagation() {}
    });
    harness.flush();
    (findByTestId(harness.root(), 'detect-menu')!.props.onKeyDown as (event: unknown) => void)({
      key: 'Enter',
      isComposing: false,
      keyCode: 13,
      preventDefault() {},
      stopPropagation() {}
    });
    harness.flush();
    expect(onChange).toHaveBeenCalledWith('hybrid');
    expect(findByTestId(harness.root(), 'detect')!.props['aria-expanded']).toBe(false);
    expect(fakeDoc.activeElement).toBe(trigger.dom);

    clickNode(findByTestId(harness.root(), 'detect')!);
    harness.flush();
    (findByTestId(harness.root(), 'detect-menu')!.props.onKeyDown as (event: unknown) => void)({
      key: 'Enter',
      isComposing: true,
      keyCode: 229,
      nativeEvent: { isComposing: true, keyCode: 229 },
      preventDefault() {},
      stopPropagation() {}
    });
    harness.flush();
    expect(onChange).toHaveBeenCalledTimes(1);

    let outerEscCount = 0;
    fakeWin.addEventListener('keydown', () => {
      outerEscCount += 1;
    });
    dispatchWindowEvent(fakeWin, 'keydown', { key: 'Escape', keyCode: 27, isComposing: false });
    harness.flush();
    expect(findByTestId(harness.root(), 'detect')!.props['aria-expanded']).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(fakeDoc.activeElement).toBe(trigger.dom);
    expect(outerEscCount).toBe(0);
    harness.unmount();
  });
});

// ---------------------------------------------------------------------------
// A14 VaultFileTree focus entry and Space parity
// ---------------------------------------------------------------------------

describe('A14 VaultFileTree focus entry and Space action', () => {
  it('resolveVisibleFocusPath falls back to visible active item or first visible row', () => {
    expect(resolveVisibleFocusPath(['a', 'b'], 'gone', 'b')).toBe('b');
    expect(resolveVisibleFocusPath(['a', 'b'], 'gone', 'x')).toBe('a');
    expect(resolveVisibleFocusPath(['a', 'b'], 'b', 'a')).toBe('b');
    expect(resolveVisibleFocusPath([], 'gone', 'a')).toBeNull();
  });

  it('keeps exactly one tabIndex=0 visible row after filtering, renaming, and deleting', () => {
    const props = {
      vaultRootName: 'Vault',
      rootNodes: [
        treeFolder('notes', [
          treeFile('notes/alpha.md'),
          treeFile('notes/beta.md'),
          treeFolder('notes/sub', [treeFile('notes/sub/gamma.md')])
        ])
      ],
      activeRelPath: 'notes/beta.md',
      width: 260,
      onCollapse: vi.fn(),
      searchMode: 'tree' as const,
      searchQuery: '',
      onSearchQueryChange: vi.fn(),
      onSearchModeChange: vi.fn(),
      onPreflightMove: vi.fn(
        async () => ({ ok: true, allowed: true, blockers: [], warnings: [] }) as never
      ),
      onOpenFile: vi.fn(),
      onCreateNote: vi.fn(async () => undefined),
      onCreateFolder: vi.fn(async () => undefined),
      onRename: vi.fn(async () => undefined),
      onMove: vi.fn(async () => undefined),
      onTrash: vi.fn(async () => undefined),
      onReveal: vi.fn(async () => undefined)
    };
    const harness = track(mountComponent(VaultFileTree, props, fakeDoc));
    const alphaRow = findAll(
      harness.root(),
      (n) =>
        n.props.role === 'treeitem' &&
        n.props['aria-selected'] === false &&
        String(n.props.className).includes('vault-tree-row')
    ).find((n) => textOf(n.children) === 'alpha.md')!;
    (alphaRow.props.onFocus as () => void)();
    alphaRow.dom.focus();
    harness.flush();
    let tabbable = findAll(
      harness.root(),
      (n) => n.props.role === 'treeitem' && n.props.tabIndex === 0
    );
    expect(tabbable).toHaveLength(1);
    expect(textOf(tabbable[0]!.children)).toContain('alpha.md');

    harness.update({ ...props, searchQuery: 'beta' });
    harness.flush();
    tabbable = findAll(
      harness.root(),
      (n) => n.props.role === 'treeitem' && n.props.tabIndex === 0
    );
    expect(tabbable).toHaveLength(1);
    expect(textOf(tabbable[0]!.children)).toContain('beta.md');
    expect(tabbable[0]!.props['aria-selected']).toBe(true);

    harness.update({ ...props, searchQuery: 'gamma' });
    harness.flush();
    tabbable = findAll(
      harness.root(),
      (n) => n.props.role === 'treeitem' && n.props.tabIndex === 0
    );
    expect(tabbable).toHaveLength(1);
    expect(tabbable[0]!.props.tabIndex).toBe(0);

    harness.update({ ...props, searchQuery: 'no-such-file' });
    harness.flush();
    expect(findAll(harness.root(), (n) => n.props.role === 'treeitem')).toHaveLength(0);

    harness.update({
      ...props,
      searchQuery: '',
      rootNodes: [treeFolder('notes', [treeFile('notes/beta.md')])]
    });
    harness.flush();
    tabbable = findAll(
      harness.root(),
      (n) => n.props.role === 'treeitem' && n.props.tabIndex === 0
    );
    expect(tabbable).toHaveLength(1);
    expect(tabbable[0]!.props.tabIndex).toBe(0);
    harness.unmount();
  });

  it('Space behaves like Enter for folders (toggle) and files (open), and ignores IME keys', () => {
    const onOpenFile = vi.fn();
    const props = {
      vaultRootName: 'Vault',
      rootNodes: [treeFolder('notes', [treeFile('notes/alpha.md')])],
      activeRelPath: null,
      width: 260,
      onCollapse: vi.fn(),
      searchMode: 'tree' as const,
      searchQuery: '',
      onSearchQueryChange: vi.fn(),
      onSearchModeChange: vi.fn(),
      onPreflightMove: vi.fn(
        async () => ({ ok: true, allowed: true, blockers: [], warnings: [] }) as never
      ),
      onOpenFile,
      onCreateNote: vi.fn(async () => undefined),
      onCreateFolder: vi.fn(async () => undefined),
      onRename: vi.fn(async () => undefined),
      onMove: vi.fn(async () => undefined),
      onTrash: vi.fn(async () => undefined),
      onReveal: vi.fn(async () => undefined)
    };
    const harness = track(mountComponent(VaultFileTree, props, fakeDoc));
    const folderRow = findAll(harness.root(), (n) => n.props.role === 'treeitem').find(
      (n) => textOf(n.children) === 'notes'
    )!;
    expect(folderRow.props['aria-expanded']).toBe(true);
    (folderRow.props.onKeyDown as (event: unknown) => void)({
      key: ' ',
      preventDefault() {},
      isComposing: false,
      keyCode: 32
    });
    harness.flush();
    const folderAfter = findAll(harness.root(), (n) => n.props.role === 'treeitem').find(
      (n) => textOf(n.children) === 'notes'
    )!;
    expect(folderAfter.props['aria-expanded']).toBe(false);

    (folderAfter.props.onKeyDown as (event: unknown) => void)({
      key: ' ',
      preventDefault() {},
      isComposing: false,
      keyCode: 32
    });
    harness.flush();
    const fileRow = findAll(harness.root(), (n) => n.props.role === 'treeitem').find((n) =>
      textOf(n.children).includes('alpha.md')
    )!;
    (fileRow.props.onKeyDown as (event: unknown) => void)({
      key: ' ',
      preventDefault() {},
      isComposing: false,
      keyCode: 32
    });
    expect(onOpenFile).toHaveBeenCalledWith('notes/alpha.md');

    onOpenFile.mockClear();
    (fileRow.props.onKeyDown as (event: unknown) => void)({
      key: 'Enter',
      preventDefault() {},
      nativeEvent: { isComposing: true, keyCode: 229 },
      keyCode: 229
    });
    expect(onOpenFile).not.toHaveBeenCalled();
    harness.unmount();
  });
});
