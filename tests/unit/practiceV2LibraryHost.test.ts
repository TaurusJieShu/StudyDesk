import fs from 'node:fs';
import path from 'node:path';
import React, { createElement, isValidElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PRACTICE_V2_UI_VERSION_STORAGE_KEY,
  practiceV2Success,
  type CreateQuestionV2Input,
  type ExportSheetPreviewV2,
  type ExportSheetPreviewModelV2,
  type PracticeV2Result,
  type QuestionDetailV2
} from '../../src/shared/practiceV2';
import {
  createPracticeV2FixtureClient,
  practiceV2FixtureExportPreviewBlank,
  practiceV2FixtureExportPreviewModelBlank,
  practiceV2FixtureExportPreviewReview,
  practiceV2FixtureExportPreviewSplit,
  practiceV2FixtureExportResult,
  practiceV2FixtureQuestionDetail,
  practiceV2FixtureQuestionPage,
  practiceV2FixtureQuestionSkipped,
  practiceV2FixtureStagedImage,
  practiceV2FixtureQuestionPending
} from '../../src/renderer/src/modules/practice-v2/fixtures';
import { PracticeModuleHost } from '../../src/renderer/src/modules/PracticeModuleHost';
import { PracticeV2Module } from '../../src/renderer/src/modules/practice-v2/PracticeV2Module';
import { LibraryView } from '../../src/renderer/src/modules/practice-v2/components/LibraryView';
import {
  CAPTURE_MAX_IMAGE_BYTES,
  FastCaptureModal,
  validateCaptureImage
} from '../../src/renderer/src/modules/practice-v2/components/FastCaptureModal';
import {
  buildExportSheetInput,
  EXPORT_TEMPLATE_OPTIONS,
  ExportSheetModal
} from '../../src/renderer/src/modules/practice-v2/components/ExportSheetModal';
import { ExportSheetPreviewPaper } from '../../src/renderer/src/modules/practice-v2/components/ExportSheetPreview';
import { QuestionDetailDrawer } from '../../src/renderer/src/modules/practice-v2/components/QuestionDetailDrawer';

const REPO_ROOT = path.resolve(__dirname, '../..');
const noopToast = (): void => undefined;
const noopReveal = (): void => undefined;

type HostNode = {
  kind: 'host';
  type: string;
  props: Record<string, unknown>;
  children: ExpandedNode[];
};
type PortalNode = { kind: 'portal'; children: ExpandedNode[] };
type ClassNode = {
  kind: 'class';
  type: React.ComponentType<Record<string, unknown>>;
  props: Record<string, unknown>;
  children: ExpandedNode[];
};
type ExpandedNode = HostNode | PortalNode | ClassNode | string;
type Slot = {
  deps?: unknown[];
  cleanup?: () => void;
  value?: unknown;
  subscribe?: (listener: () => void) => () => void;
};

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

function depsEqual(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((value, index) => Object.is(value, b[index]));
}

function readSource(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function mockEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: '',
    shiftKey: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    isComposing: false,
    repeat: false,
    defaultPrevented: false,
    preventDefault: () => undefined,
    stopPropagation: () => undefined,
    target: {},
    currentTarget: {},
    ...overrides
  };
}

function createStorage(initial: Record<string, string> = {}): {
  storage: Map<string, string>;
  mockWindow: Record<string, unknown>;
  listeners: Map<string, Set<(event: Record<string, unknown>) => void>>;
  emit: (type: string, event: Record<string, unknown>) => void;
} {
  const storage = new Map<string, string>(Object.entries(initial));
  const listeners = new Map<string, Set<(event: Record<string, unknown>) => void>>();
  const mockWindow = {
    addEventListener: (type: string, listener: (event: Record<string, unknown>) => void) => {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener: (type: string, listener: (event: Record<string, unknown>) => void) => {
      listeners.get(type)?.delete(listener);
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
      removeItem: (key: string) => void storage.delete(key),
      key: (index: number) => Array.from(storage.keys())[index] ?? null,
      get length() {
        return storage.size;
      }
    }
  };
  const emit = (type: string, event: Record<string, unknown>): void => {
    for (const listener of Array.from(listeners.get(type) ?? [])) listener(event);
  };
  return { storage, mockWindow, listeners, emit };
}

function installWindow(setup: ReturnType<typeof createStorage>): void {
  (globalThis as unknown as { window: unknown }).window = setup.mockWindow;
  (globalThis as unknown as { localStorage: unknown }).localStorage = setup.mockWindow.localStorage;
}

function emitKey(
  setup: ReturnType<typeof createStorage>,
  key: string,
  overrides: Record<string, unknown> = {}
): void {
  const event = mockEvent({ key, ...overrides });
  setup.emit('keydown', event);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete (globalThis as unknown as { window?: unknown }).window;
});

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
  const classStates = new Map<string, unknown>();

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
            typeof next === 'function' ? (next as (value: unknown) => unknown)(prevValue) : next;
          if (!Object.is(prevValue, resolved)) {
            slot.value = resolved;
            requestUpdate();
          }
        };
        return [slot.value, setter];
      },
      useReducer(reducer: (state: unknown, action: unknown) => unknown, arg: unknown) {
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
      useCallback(callback: () => unknown, deps?: unknown[]) {
        return dispatcher.useMemo(() => callback, deps);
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
            (refObj as (value: unknown) => void)(handle);
          }
          slot.deps = deps;
        }
      },
      useSyncExternalStore(
        subscribe: (listener: () => void) => () => void,
        getSnapshot: () => unknown
      ) {
        const idx = inst.cursor++;
        const slot = boxAt(idx);
        if (slot.subscribe !== subscribe) {
          slot.cleanup?.();
          slot.subscribe = subscribe;
          slot.cleanup = subscribe(() => {
            slot.value = getSnapshot();
            requestUpdate();
          });
        }
        return getSnapshot();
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
      node.forEach((child, index) => {
        const childKey =
          isValidElement(child) && child.key !== null ? String(child.key) : String(index);
        out.push(...expand(child, `${pathKey}.${childKey}`));
      });
      return out;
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
    const isClass =
      typeof elType === 'function' &&
      Boolean(
        (elType as { prototype?: { isReactComponent?: boolean } }).prototype?.isReactComponent
      );
    if (isClass) {
      const classType = elType as React.ComponentType<Record<string, unknown>>;
      const key = `${nextPath}:class:${classType.name || 'class'}`;
      const instance = new (
        classType as unknown as new (
          props: Record<string, unknown>
        ) => React.Component<Record<string, unknown>, Record<string, unknown>>
      )(rawProps);
      if (classStates.has(key)) instance.state = classStates.get(key) as Record<string, unknown>;
      try {
        const output = instance.render();
        classStates.set(key, instance.state);
        return [
          {
            kind: 'class',
            type: classType,
            props: rawProps,
            children: expand(output, `${key}.render`)
          }
        ];
      } catch (error) {
        const getDerivedState = (
          classType as unknown as {
            getDerivedStateFromError?: (err: Error) => Record<string, unknown>;
          }
        ).getDerivedStateFromError;
        if (!getDerivedState) throw error;
        instance.state = {
          ...(instance.state as Record<string, unknown>),
          ...getDerivedState(error instanceof Error ? error : new Error(String(error)))
        };
        classStates.set(key, instance.state);
        return [
          {
            kind: 'class',
            type: classType,
            props: rawProps,
            children: expand(instance.render(), `${key}.fallback`)
          }
        ];
      }
    }
    if (typeof elType === 'function') {
      const fn = elType as (props: Record<string, unknown>) => ReactElement | null;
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
      (elType as { $$typeof?: symbol }).$$typeof === Symbol.for('react.forward_ref')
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
          slot.cleanup?.();
        }
      }
    }
    instancesByKey = nextInstances;
    for (const inst of instancesByKey.values()) {
      const pending = inst.pending.splice(0);
      for (const effect of pending) {
        const slot = inst.slots[effect.idx]!;
        slot.cleanup?.();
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
      } while (needsPass && guard < 80);
      if (guard >= 80) throw new Error('Component did not settle');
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
        for (const slot of inst.slots) slot.cleanup?.();
      }
      instancesByKey = new Map();
    }
  };
}

function findAll(nodes: ExpandedNode[], predicate: (node: HostNode) => boolean): HostNode[] {
  const output: HostNode[] = [];
  for (const node of nodes) {
    if (node.kind === 'host') {
      if (predicate(node)) output.push(node);
      output.push(...findAll(node.children, predicate));
    } else if (node.kind === 'portal' || node.kind === 'class') {
      output.push(...findAll(node.children, predicate));
    }
  }
  return output;
}

function findByTestId(nodes: ExpandedNode[], testId: string): HostNode | undefined {
  return findAll(nodes, (node) => node.props['data-testid'] === testId)[0];
}

function findButtonByText(nodes: ExpandedNode[], text: string): HostNode | undefined {
  return findAll(
    nodes,
    (node) => node.type === 'button' && textOf(node.children).includes(text)
  )[0];
}

function textOf(nodes: ExpandedNode[]): string {
  return nodes
    .map((node) =>
      typeof node === 'string'
        ? node
        : node.kind === 'host' || node.kind === 'portal' || node.kind === 'class'
          ? textOf(node.children)
          : ''
    )
    .join('');
}

async function flushPromises(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

function click(node: HostNode | undefined): void {
  expect(node).toBeDefined();
  (node?.props.onClick as ((event: Record<string, unknown>) => void) | undefined)?.(mockEvent());
}

function change(node: HostNode | undefined, value: unknown): void {
  expect(node).toBeDefined();
  (node?.props.onChange as ((event: unknown) => void) | undefined)?.({ target: { value } });
}

describe('PracticeModuleHost', () => {
  beforeEach(() => {
    const setup = createStorage();
    installWindow(setup);
  });

  afterEach(() => {
    delete (globalThis as unknown as { window?: unknown }).window;
  });

  it('defaults to V2, falls back from invalid storage, and mounts one tree', () => {
    const setup = createStorage();
    installWindow(setup);
    const renderV2 = vi.fn((props: { client?: unknown }) =>
      createElement('section', {
        'data-testid': 'captured-v2',
        'data-client': props.client ? 'yes' : 'no'
      })
    );
    const props = {
      client: createPracticeV2FixtureClient(),
      surfaceMode: 'docked' as const,
      onToast: noopToast,
      onRevealPath: noopReveal,
      renderV2
    };
    const harness = mountComponent(PracticeModuleHost, props);
    expect(findByTestId(harness.root(), 'captured-v2')).toBeDefined();
    expect(findByTestId(harness.root(), 'practice-module')).toBeUndefined();
    expect(findByTestId(harness.root(), 'practice-host-switch')).toBeDefined();
    expect(findByTestId(harness.root(), 'practice-host-v2')?.props['aria-pressed']).toBe(true);
    harness.unmount();

    window.localStorage.setItem(PRACTICE_V2_UI_VERSION_STORAGE_KEY, 'bogus');
    const invalid = mountComponent(PracticeModuleHost, props);
    expect(findByTestId(invalid.root(), 'captured-v2')).toBeDefined();
    expect(findByTestId(invalid.root(), 'practice-module')).toBeUndefined();
    invalid.unmount();

    const throwingEnv = createStorage();
    (
      throwingEnv.mockWindow.localStorage as {
        getItem: () => string | null;
      }
    ).getItem = () => {
      throw new Error('storage blocked');
    };
    installWindow(throwingEnv);
    const blocked = mountComponent(PracticeModuleHost, props);
    expect(findByTestId(blocked.root(), 'captured-v2')).toBeDefined();
    blocked.unmount();
    installWindow(setup);

    window.localStorage.setItem(PRACTICE_V2_UI_VERSION_STORAGE_KEY, 'legacy');
    const legacy = mountComponent(PracticeModuleHost, props);
    expect(findByTestId(legacy.root(), 'practice-module')).toBeDefined();
    expect(findByTestId(legacy.root(), 'captured-v2')).toBeUndefined();
    expect(findAll(legacy.root(), (node) => node.type === 'section')).toHaveLength(1);
    const container = findByTestId(legacy.root(), 'practice-host');
    expect(container?.props['data-version']).toBe('legacy');
    expect(container?.props.hidden).toBeUndefined();
    legacy.unmount();
  });

  it('asks for confirmation before leaving legacy and can cancel safely', () => {
    const setup = createStorage({
      [PRACTICE_V2_UI_VERSION_STORAGE_KEY]: 'legacy'
    });
    installWindow(setup);
    const renderV2 = vi.fn(() => createElement('section', { 'data-testid': 'captured-v2' }));
    const harness = mountComponent(PracticeModuleHost, {
      client: createPracticeV2FixtureClient(),
      surfaceMode: 'docked',
      onToast: noopToast,
      onRevealPath: noopReveal,
      renderV2
    });
    click(findByTestId(harness.root(), 'practice-host-v2'));
    expect(findByTestId(harness.root(), 'practice-host-confirm')).toBeDefined();
    expect(textOf(harness.root())).toContain('切换会清除本页未提交内容');
    expect(findByTestId(harness.root(), 'practice-module')).toBeDefined();
    expect(findByTestId(harness.root(), 'captured-v2')).toBeUndefined();

    click(findByTestId(harness.root(), 'practice-host-confirm-cancel'));
    expect(findByTestId(harness.root(), 'practice-host-confirm')).toBeUndefined();
    expect(findByTestId(harness.root(), 'practice-module')).toBeDefined();

    click(findByTestId(harness.root(), 'practice-host-v2'));
    click(findByTestId(harness.root(), 'practice-host-confirm-switch'));
    expect(findByTestId(harness.root(), 'captured-v2')).toBeDefined();
    expect(findByTestId(harness.root(), 'practice-module')).toBeUndefined();
    expect(window.localStorage.getItem(PRACTICE_V2_UI_VERSION_STORAGE_KEY)).toBe('v2');
    harness.unmount();
  });

  it('keeps the version switch usable and renders fallback inside the V2 boundary below it', () => {
    function Broken(): ReactElement {
      throw new Error('expected render failure');
    }
    const harness = mountComponent(PracticeModuleHost, {
      client: createPracticeV2FixtureClient(),
      surfaceMode: 'docked',
      onToast: noopToast,
      onRevealPath: noopReveal,
      renderV2: () => createElement(Broken)
    });
    expect(findByTestId(harness.root(), 'practice-host-v2-error')).toBeDefined();
    expect(textOf(harness.root())).toContain('expected render failure');
    expect(findByTestId(harness.root(), 'practice-host-switch')).toBeDefined();
    expect(findByTestId(harness.root(), 'practice-module')).toBeUndefined();

    click(findByTestId(harness.root(), 'practice-host-v2-legacy-fallback'));
    expect(findByTestId(harness.root(), 'practice-module')).toBeDefined();
    expect(findByTestId(harness.root(), 'practice-host-v2-error')).toBeUndefined();
    harness.unmount();
  });

  it('creates the V2 client from the preload bridge when no client prop is injected', () => {
    const setup = createStorage();
    (setup.mockWindow as unknown as { studydesk: unknown }).studydesk = {
      practiceV2: {
        getDashboardV2: async () => ({
          ok: true,
          data: createPracticeV2FixtureClient().getDashboardV2
        })
      }
    };
    installWindow(setup);
    const renderV2 = vi.fn((props: { client?: unknown }) =>
      createElement('section', {
        'data-testid': 'captured-v2',
        'data-client': props.client ? 'yes' : 'no'
      })
    );
    const harness = mountComponent(PracticeModuleHost, {
      surfaceMode: 'docked',
      onToast: noopToast,
      onRevealPath: noopReveal,
      renderV2
    });
    expect(findByTestId(harness.root(), 'captured-v2')?.props['data-client']).toBe('yes');
    harness.unmount();
  });

  it('defaults to Practice V3, migrates a stored V2 preference, and keeps legacy one click away', () => {
    const setup = createStorage();
    installWindow(setup);
    const html = renderToStaticMarkup(
      createElement(PracticeModuleHost, {
        surfaceMode: 'docked',
        onToast: noopToast,
        onRevealPath: noopReveal
      })
    );
    expect(html).toContain('data-version="v3"');
    expect(html).toContain('data-testid="pv3-root"');
    expect(html).toContain('切换原版对照');
    expect(html).not.toContain('data-testid="practice-host-v2"');
    expect(setup.storage.get(PRACTICE_V2_UI_VERSION_STORAGE_KEY)).toBeUndefined();

    setup.storage.set(PRACTICE_V2_UI_VERSION_STORAGE_KEY, 'v2');
    const migrated = renderToStaticMarkup(
      createElement(PracticeModuleHost, {
        surfaceMode: 'docked',
        onToast: noopToast,
        onRevealPath: noopReveal
      })
    );
    expect(migrated).toContain('data-version="v3"');
    expect(migrated).toContain('data-testid="pv3-root"');
  });

  it('shows a V2-unavailable fallback when V2 is explicitly requested without a client', () => {
    const setup = createStorage();
    installWindow(setup);
    const html = renderToStaticMarkup(
      createElement(PracticeModuleHost, {
        surfaceMode: 'docked',
        uiVersion: 'v2',
        onToast: noopToast,
        onRevealPath: noopReveal
      })
    );
    expect(html).toContain('data-testid="practice-host-v2-unavailable"');
    expect(html).toContain('返回原版');
    expect(setup.storage.get(PRACTICE_V2_UI_VERSION_STORAGE_KEY)).toBeUndefined();
  });
});

describe('PracticeV2Module shell', () => {
  beforeEach(() => installWindow(createStorage()));
  afterEach(() => {
    delete (globalThis as unknown as { window?: unknown }).window;
  });

  it('dispatches between injected views without double mounting them', () => {
    function Shell(props: {
      onOpenLibrary: () => void;
      onStartFocus: (paperId: string) => void;
    }): ReactElement {
      return createElement(
        'section',
        { 'data-testid': 'injected-overview' },
        createElement('button', {
          type: 'button',
          'data-testid': 'go-library',
          onClick: props.onOpenLibrary
        }),
        createElement('button', {
          type: 'button',
          'data-testid': 'go-focus',
          onClick: () => props.onStartFocus('paper-test')
        })
      );
    }
    function FocusView(): ReactElement {
      return createElement('section', { 'data-testid': 'injected-focus' }, '专注');
    }
    const harness = mountComponent(PracticeV2Module, {
      client: createPracticeV2FixtureClient(),
      surfaceMode: 'docked',
      components: { OverviewView: Shell, FocusPracticeView: FocusView }
    });
    expect(findByTestId(harness.root(), 'practice-v2-module')).toBeDefined();
    expect(findByTestId(harness.root(), 'injected-overview')).toBeDefined();
    expect(findByTestId(harness.root(), 'injected-focus')).toBeUndefined();
    expect(findByTestId(harness.root(), 'practice-v2-open-capture')).toBeDefined();
    expect(findByTestId(harness.root(), 'practice-v2-open-export')).toBeDefined();
    expect(
      findAll(harness.root(), (node) => node.props['data-testid'] === 'practice-v2-module')
    ).toHaveLength(1);

    click(findByTestId(harness.root(), 'go-focus'));
    expect(findByTestId(harness.root(), 'injected-focus')).toBeDefined();
    expect(findByTestId(harness.root(), 'injected-overview')).toBeUndefined();
    expect(findByTestId(harness.root(), 'practice-v2-topbar')).toBeUndefined();
    harness.unmount();
  });

  it('enforces mutually exclusive overlays and closes the top layer with Escape', async () => {
    const env = createStorage();
    installWindow(env);
    const harness = mountComponent(PracticeV2Module, {
      client: createPracticeV2FixtureClient(),
      surfaceMode: 'docked'
    });
    click(findByTestId(harness.root(), 'practice-v2-open-capture'));
    expect(findByTestId(harness.root(), 'practice-v2-capture-modal')).toBeDefined();
    expect(findByTestId(harness.root(), 'practice-v2-export-modal')).toBeUndefined();

    click(findByTestId(harness.root(), 'practice-v2-open-export'));
    expect(findByTestId(harness.root(), 'practice-v2-export-modal')).toBeUndefined();
    expect(findByTestId(harness.root(), 'practice-v2-capture-modal')).toBeDefined();

    emitKey(env, 'Escape');
    expect(findByTestId(harness.root(), 'practice-v2-capture-modal')).toBeUndefined();

    click(findByTestId(harness.root(), 'practice-v2-open-export'));
    await flushPromises();
    harness.flush();
    expect(findByTestId(harness.root(), 'practice-v2-export-modal')).toBeDefined();
    expect(findByTestId(harness.root(), 'practice-v2-capture-modal')).toBeUndefined();
    emitKey(env, 'Escape');
    expect(findByTestId(harness.root(), 'practice-v2-export-modal')).toBeUndefined();
    harness.unmount();
  });
});

describe('LibraryView', () => {
  beforeEach(() => installWindow(createStorage()));
  afterEach(() => {
    delete (globalThis as unknown as { window?: unknown }).window;
  });

  it('loads rows with one readable status/source and replaces the toolbar in place', async () => {
    const harness = mountComponent(LibraryView, {
      client: createPracticeV2FixtureClient(),
      keyboardDispatch: 'external'
    });
    await flushPromises();
    harness.flush();
    expect(findByTestId(harness.root(), 'practice-v2-library-toolbar')).toBeDefined();
    expect(findByTestId(harness.root(), 'practice-v2-search')).toBeDefined();
    expect(findByTestId(harness.root(), 'practice-v2-filter-source')).toBeDefined();
    expect(findByTestId(harness.root(), 'practice-v2-filter-root-cause')).toBeDefined();
    expect(findByTestId(harness.root(), 'practice-v2-filter-status')).toBeDefined();
    expect(findByTestId(harness.root(), 'practice-v2-filter-sort')).toBeDefined();
    const rows = findAll(
      harness.root(),
      (node) => node.type === 'div' && 'data-question-id' in node.props
    );
    expect(rows).toHaveLength(practiceV2FixtureQuestionPage.items.length);
    expect(rows[0]?.props['role']).toBe('option');
    expect(rows[0]?.props['data-question-id']).toBe(
      practiceV2FixtureQuestionPage.items[0]?.question.id
    );
    expect(findByTestId(harness.root(), 'practice-v2-batch-bar')).toBeUndefined();

    const checkbox = findByTestId(
      harness.root(),
      `practice-v2-row-check-${practiceV2FixtureQuestionPage.items[0]?.question.id}`
    );
    (checkbox?.props.onChange as (() => void) | undefined)?.();
    harness.flush();
    expect(findByTestId(harness.root(), 'practice-v2-batch-bar')).toBeDefined();
    expect(findByTestId(harness.root(), 'practice-v2-search')).toBeUndefined();
    expect(findByTestId(harness.root(), 'practice-v2-batch-start')).toBeDefined();
    expect(findByTestId(harness.root(), 'practice-v2-batch-export')).toBeDefined();
    expect(findByTestId(harness.root(), 'practice-v2-batch-archive')).toBeDefined();
    expect(textOf(harness.root())).toContain('已选 1 题');
    expect(textOf(harness.root())).toContain('从新版移除，原版仍可见');
    const toolbar = findByTestId(harness.root(), 'practice-v2-library-toolbar');
    expect(
      toolbar?.children.some(
        (child) => child.kind === 'host' && child.props['data-testid'] === 'practice-v2-batch-bar'
      )
    ).toBe(true);
    harness.unmount();
  });

  it('filters source/root-cause/status/sort and archives then undoes in the batch bar', async () => {
    const listQuestionsV2 = vi.fn(async () => practiceV2Success(practiceV2FixtureQuestionPage));
    const archiveQuestionV2 = vi.fn(async (input: { questionId: string; archived: boolean }) =>
      practiceV2Success({
        questionId: input.questionId,
        archived: input.archived,
        archivedAt: input.archived ? '2026-12-28T02:00:00.000Z' : null,
        updatedPaperItems: 0
      })
    );
    const harness = mountComponent(LibraryView, {
      client: createPracticeV2FixtureClient({ listQuestionsV2, archiveQuestionV2 }),
      keyboardDispatch: 'external'
    });
    await flushPromises();
    harness.flush();

    click(findByTestId(harness.root(), 'practice-v2-filter-source'));
    expect(findByTestId(harness.root(), 'practice-v2-filter-menu-source')).toBeDefined();
    click(findButtonByText(harness.root(), '笔记'));
    await flushPromises();
    harness.flush();
    expect(listQuestionsV2).toHaveBeenLastCalledWith(
      expect.objectContaining({ sourceKind: 'vault_note' })
    );
    expect(findByTestId(harness.root(), 'practice-v2-filter-source')?.props['data-active']).toBe(
      true
    );

    click(findByTestId(harness.root(), 'practice-v2-filter-root-cause'));
    click(findButtonByText(harness.root(), '概念混淆'));
    await flushPromises();
    harness.flush();
    expect(listQuestionsV2).toHaveBeenLastCalledWith(
      expect.objectContaining({ rootCause: 'concept_confusion' })
    );

    click(findByTestId(harness.root(), 'practice-v2-filter-status'));
    click(findButtonByText(harness.root(), '已归档'));
    await flushPromises();
    harness.flush();
    expect(listQuestionsV2).toHaveBeenLastCalledWith(
      expect.objectContaining({ archiveStatus: 'archived' })
    );

    click(findByTestId(harness.root(), 'practice-v2-filter-sort'));
    click(findButtonByText(harness.root(), '错误最多'));
    await flushPromises();
    harness.flush();
    expect(listQuestionsV2).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sourceKind: 'vault_note',
        rootCause: 'concept_confusion',
        archiveStatus: 'archived',
        sort: 'most_wrong'
      })
    );

    const firstId = practiceV2FixtureQuestionPage.items[0]?.question.id;
    (
      findByTestId(harness.root(), `practice-v2-row-check-${firstId}`)?.props.onChange as
        (() => void) | undefined
    )?.();
    harness.flush();
    click(findByTestId(harness.root(), 'practice-v2-batch-archive'));
    await flushPromises();
    harness.flush();
    expect(archiveQuestionV2).toHaveBeenLastCalledWith({
      questionId: firstId,
      archived: true
    });
    expect(findByTestId(harness.root(), 'practice-v2-undo-batch')).toBeDefined();
    click(findByTestId(harness.root(), 'practice-v2-undo-batch'));
    await flushPromises();
    harness.flush();
    expect(archiveQuestionV2).toHaveBeenLastCalledWith({
      questionId: firstId,
      archived: false
    });
    harness.unmount();
  });

  it('handles F/Enter/J/K/X, discards stale drawer responses, and blocks switching while editing', async () => {
    const env = createStorage();
    installWindow(env);
    const pendingDetails = new Map<string, (value: PracticeV2Result<QuestionDetailV2>) => void>();
    const getQuestionDetailV2 = vi.fn(
      (questionId: string) =>
        new Promise<PracticeV2Result<QuestionDetailV2>>((resolve) => {
          pendingDetails.set(questionId, resolve);
        })
    );
    const listQuestionsV2 = vi.fn(async () => practiceV2Success(practiceV2FixtureQuestionPage));
    const harness = mountComponent(LibraryView, {
      client: createPracticeV2FixtureClient({ listQuestionsV2, getQuestionDetailV2 }),
      keyboardDispatch: 'internal'
    });
    await flushPromises();
    harness.flush();

    emitKey(env, 'f');
    expect(findByTestId(harness.root(), 'practice-v2-filter-menu-source')).toBeDefined();
    emitKey(env, 'Escape');
    expect(findByTestId(harness.root(), 'practice-v2-filter-menu-source')).toBeUndefined();

    emitKey(env, 'Enter');
    expect(getQuestionDetailV2).toHaveBeenCalledTimes(1);
    expect(getQuestionDetailV2).toHaveBeenLastCalledWith(practiceV2FixtureQuestionPending.id);

    emitKey(env, 'j');
    expect(getQuestionDetailV2).toHaveBeenCalledTimes(2);
    expect(getQuestionDetailV2).toHaveBeenLastCalledWith(practiceV2FixtureQuestionSkipped.id);

    const skippedDetail = {
      ...practiceV2FixtureQuestionDetail,
      question: practiceV2FixtureQuestionSkipped,
      meta: {
        ...practiceV2FixtureQuestionDetail.meta,
        questionId: practiceV2FixtureQuestionSkipped.id
      }
    };
    pendingDetails.get(practiceV2FixtureQuestionSkipped.id)?.(practiceV2Success(skippedDetail));
    await flushPromises();
    harness.flush();
    const drawerText = (): string => {
      const drawer = findByTestId(harness.root(), 'practice-v2-drawer');
      return drawer ? textOf([drawer]) : '';
    };
    const questionCardText = (): string => {
      const drawer = findByTestId(harness.root(), 'practice-v2-drawer');
      const card = drawer ? findByTestId([drawer], 'practice-v2-question-card') : undefined;
      return card ? textOf([card]) : '';
    };
    expect(drawerText()).toContain(practiceV2FixtureQuestionSkipped.stem);

    pendingDetails.get(practiceV2FixtureQuestionPending.id)?.(
      practiceV2Success(practiceV2FixtureQuestionDetail)
    );
    await flushPromises();
    harness.flush();
    expect(questionCardText()).toContain(practiceV2FixtureQuestionSkipped.stem);
    expect(questionCardText()).not.toContain(practiceV2FixtureQuestionPending.stem);

    emitKey(env, 'x');
    harness.flush();
    expect(textOf(harness.root())).toContain('已选 1 题');

    click(findByTestId(harness.root(), 'practice-v2-edit-question'));
    harness.flush();
    expect(findByTestId(harness.root(), 'practice-v2-question-card')).toBeUndefined();
    emitKey(env, 'k');
    expect(getQuestionDetailV2).toHaveBeenCalledTimes(2);
    expect(textOf(harness.root())).toContain('行内编辑');

    const drawer = findByTestId(harness.root(), 'practice-v2-drawer');
    (drawer?.props.onKeyDown as ((event: Record<string, unknown>) => void) | undefined)?.(
      mockEvent({ key: 'Escape' })
    );
    harness.flush();
    expect(findByTestId(harness.root(), 'practice-v2-drawer')).toBeDefined();
    expect(findByTestId(harness.root(), 'practice-v2-question-card')).toBeDefined();
    emitKey(env, 'Escape');
    expect(findByTestId(harness.root(), 'practice-v2-drawer')).toBeUndefined();
    harness.unmount();
  });
});

describe('FastCaptureModal', () => {
  beforeEach(() => installWindow(createStorage()));
  afterEach(() => {
    delete (globalThis as unknown as { window?: unknown }).window;
  });

  it('validates PNG/JPEG and the size ceiling before previewing', () => {
    expect(validateCaptureImage({ name: 'a.png', type: 'image/png', size: 1 })).toBeNull();
    expect(validateCaptureImage({ name: 'a.jpg', type: 'image/jpeg', size: 1 })).toBeNull();
    expect(validateCaptureImage({ name: 'a.gif', type: 'image/gif', size: 1 })).toBe(
      '仅支持 PNG 或 JPEG 图片'
    );
    expect(
      validateCaptureImage({ name: 'a.png', type: 'image/png', size: CAPTURE_MAX_IMAGE_BYTES })
    ).toBeNull();
    expect(
      validateCaptureImage({
        name: 'a.png',
        type: 'image/png',
        size: CAPTURE_MAX_IMAGE_BYTES + 1
      })
    ).toBe('图片不能超过 8 MiB');
  });

  it('rejects non-PNG/JPEG and oversized pasted images without creating a preview', () => {
    const createObjectURL = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:should-not-exist');
    const harness = mountComponent(FastCaptureModal, {
      client: createPracticeV2FixtureClient(),
      open: true,
      onClose: () => undefined,
      onToast: noopToast
    });
    const dialog = findByTestId(harness.root(), 'practice-v2-capture-modal');
    const paste = (file: File) => {
      (dialog?.props.onPaste as ((event: unknown) => void) | undefined)?.({
        clipboardData: {
          items: [{ kind: 'file', type: file.type, getAsFile: () => file }]
        },
        preventDefault: () => undefined
      });
    };
    paste(new File([new Uint8Array([1])], 'anim.gif', { type: 'image/gif' }));
    expect(
      textOf(findByTestId(harness.root(), 'practice-v2-image-error')?.children ?? [])
    ).toContain('仅支持 PNG 或 JPEG 图片');
    const oversized = new File([new Uint8Array([1])], 'huge.png', { type: 'image/png' });
    Object.defineProperty(oversized, 'size', { value: CAPTURE_MAX_IMAGE_BYTES + 1 });
    paste(oversized);
    expect(
      textOf(findByTestId(harness.root(), 'practice-v2-image-error')?.children ?? [])
    ).toContain('图片不能超过 8 MiB');
    expect(findByTestId(harness.root(), 'practice-v2-image-preview')).toBeUndefined();
    expect(createObjectURL).not.toHaveBeenCalled();
    harness.unmount();
  });

  it('defaults to essay, expands options only for choices, stages images, and clears attachments on save-and-continue', async () => {
    const createObjectURL = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:practice-capture');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const stagePrivateImageV2 = vi.fn(async () => practiceV2Success(practiceV2FixtureStagedImage));
    const commitPrivateImageV2 = vi.fn(async (input: { questionId: string; slot: string }) =>
      practiceV2Success({
        assetId: 'asset-test',
        questionId: input.questionId,
        slot: input.slot as 'stem',
        relPath: 'assets/practice-v2/asset-test.png',
        mimeType: 'image/png' as const,
        width: 320,
        height: 180,
        bytes: 1234,
        sha256: 'a'.repeat(64),
        createdAt: '2026-12-28T02:00:00.000Z'
      })
    );
    const createQuestionV2 = vi.fn(async (input: CreateQuestionV2Input) => {
      expect(input).toMatchObject({
        subject: '未分类',
        type: 'single',
        stem: '测试题干',
        options: ['选项甲', '选项乙'],
        answer: '',
        initialRootCause: null
      });
      return practiceV2Success({
        question: practiceV2FixtureQuestionPending,
        meta: practiceV2FixtureQuestionDetail.meta
      });
    });
    const client = createPracticeV2FixtureClient({
      stagePrivateImageV2,
      commitPrivateImageV2,
      createQuestionV2
    });
    const onSaved = vi.fn();
    const harness = mountComponent(FastCaptureModal, {
      client,
      open: true,
      onClose: () => undefined,
      onSaved,
      onToast: noopToast
    });
    expect(findByTestId(harness.root(), 'practice-v2-capture-modal')).toBeDefined();
    expect(textOf(harness.root())).toContain('快速录入错题');
    expect(textOf(harness.root())).toContain('题干与参考答案优先');
    expect(
      findByTestId(harness.root(), 'practice-v2-capture-type-essay')?.props['aria-pressed']
    ).toBe(true);
    expect(findByTestId(harness.root(), 'practice-v2-capture-options')).toBeUndefined();
    expect(findByTestId(harness.root(), 'practice-v2-capture-subject')?.props.value).toBe('未分类');
    click(findByTestId(harness.root(), 'practice-v2-capture-type-single'));
    expect(findByTestId(harness.root(), 'practice-v2-capture-options')).toBeDefined();

    change(findByTestId(harness.root(), 'practice-v2-capture-stem'), '测试题干');
    const optionInputs = findAll(
      harness.root(),
      (node) =>
        node.type === 'input' &&
        typeof node.props['aria-label'] === 'string' &&
        (node.props['aria-label'] as string).startsWith('选项 ')
    );
    change(optionInputs[0], '选项甲');
    change(optionInputs[1], '选项乙');
    const dialog = findByTestId(harness.root(), 'practice-v2-capture-modal');
    const pngFile = new File([new Uint8Array([1, 2, 3])], 'shot.png', { type: 'image/png' });
    (dialog?.props.onPaste as ((event: unknown) => void) | undefined)?.({
      clipboardData: {
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => pngFile }]
      },
      preventDefault: () => undefined
    });
    expect(findByTestId(harness.root(), 'practice-v2-image-preview')).toBeDefined();
    expect(findAll(harness.root(), (node) => node.type === 'img')[0]?.props.src).toBe(
      'blob:practice-capture'
    );
    expect(createObjectURL).toHaveBeenCalledTimes(1);

    click(findByTestId(harness.root(), 'practice-v2-capture-save-continue'));
    await flushPromises();
    harness.flush();
    expect(stagePrivateImageV2).toHaveBeenCalledTimes(1);
    expect(createQuestionV2).toHaveBeenCalledTimes(1);
    expect(commitPrivateImageV2).toHaveBeenCalledTimes(1);
    expect(onSaved).toHaveBeenCalledWith(practiceV2FixtureQuestionPending, 'continue');
    expect(findByTestId(harness.root(), 'practice-v2-image-preview')).toBeUndefined();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:practice-capture');
    expect(findByTestId(harness.root(), 'practice-v2-capture-stem')?.props.value as string).toBe(
      ''
    );
    harness.unmount();
  });
});

describe('ExportSheetModal', () => {
  beforeEach(() => installWindow(createStorage()));
  afterEach(() => {
    delete (globalThis as unknown as { window?: unknown }).window;
  });

  it('uses answer-explicit template names and review-only metadata flags', () => {
    expect(EXPORT_TEMPLATE_OPTIONS.map((template) => template.label)).toEqual([
      '空白复练纸（无答案）',
      '题干与答案分页版',
      '完整错题复盘册'
    ]);
    const blank = buildExportSheetInput({
      source: { kind: 'questions', questionIds: ['q1'] },
      format: 'pdf',
      template: 'blank',
      whitespace: 'medium',
      includeSourceFootnotes: true
    });
    const review = buildExportSheetInput({
      source: { kind: 'questions', questionIds: ['q1'] },
      format: 'markdown',
      template: 'review',
      whitespace: 'generous',
      includeSourceFootnotes: false
    });
    expect(blank.includeRootCauses).toBe(false);
    expect(blank.includeReflections).toBe(false);
    expect(review.includeRootCauses).toBe(true);
    expect(review.includeReflections).toBe(true);
  });

  it('renders the parameter sidebar and preview, debounces previews, exports directly, and does not auto-reveal', async () => {
    vi.useFakeTimers();
    try {
      const previewSheetV2 = vi.fn(async () =>
        practiceV2Success(practiceV2FixtureExportPreviewBlank)
      );
      const exportSheetV2 = vi.fn(async () => practiceV2Success(practiceV2FixtureExportResult));
      const onRevealPath = vi.fn();
      const harness = mountComponent(ExportSheetModal, {
        client: createPracticeV2FixtureClient({ previewSheetV2, exportSheetV2 }),
        open: true,
        initialSource: { kind: 'questions', questionIds: ['q1', 'q2'] },
        onClose: () => undefined,
        onRevealPath,
        onToast: noopToast
      });
      expect(findByTestId(harness.root(), 'practice-v2-export-modal')).toBeDefined();
      expect(findByTestId(harness.root(), 'practice-v2-export-range')).toBeDefined();
      expect(findByTestId(harness.root(), 'practice-v2-export-format-pdf')).toBeDefined();
      expect(findByTestId(harness.root(), 'practice-v2-export-format-markdown')).toBeDefined();
      expect(findByTestId(harness.root(), 'practice-v2-export-template-blank')).toBeDefined();
      expect(findByTestId(harness.root(), 'practice-v2-export-template-split')).toBeDefined();
      expect(findByTestId(harness.root(), 'practice-v2-export-template-review')).toBeDefined();
      expect(findByTestId(harness.root(), 'practice-v2-export-footnotes')).toBeDefined();
      expect(findByTestId(harness.root(), 'practice-v2-reveal-export')).toBeUndefined();
      expect(onRevealPath).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(100);
      expect(previewSheetV2).not.toHaveBeenCalled();
      click(findByTestId(harness.root(), 'practice-v2-export-format-markdown'));
      click(findByTestId(harness.root(), 'practice-v2-export-template-split'));
      await vi.advanceTimersByTimeAsync(300);
      await flushPromises();
      harness.flush();
      expect(previewSheetV2).toHaveBeenCalledTimes(1);
      expect(previewSheetV2).toHaveBeenLastCalledWith(
        expect.objectContaining({ template: 'split', format: 'markdown' })
      );
      expect(findAll(harness.root(), (node) => node.type === 'iframe')).toHaveLength(0);
      const paper = findByTestId(harness.root(), 'practice-v2-export-paper');
      expect(paper).toBeDefined();
      expect(paper?.props['data-template']).toBe('blank');
      const paperText = textOf(paper?.children ?? []);
      expect(paperText).toContain('空白复练纸');
      expect(paperText).toContain('已知先验概率与条件概率，计算后验概率应使用哪个公式？');
      expect(paperText).not.toContain('答案：');
      expect(paperText).not.toContain('解析：');
      const writingSpaces = findAll(
        harness.root(),
        (node) => node.props['data-testid'] === 'practice-v2-export-paper-space'
      );
      expect(writingSpaces.length).toBe(2);
      expect(writingSpaces[0]?.props['data-whitespace']).toBe('medium');

      click(findByTestId(harness.root(), 'practice-v2-export-submit'));
      await flushPromises();
      harness.flush();
      expect(exportSheetV2).toHaveBeenCalledTimes(1);
      expect(exportSheetV2).toHaveBeenLastCalledWith(
        expect.objectContaining({
          template: 'split',
          format: 'markdown',
          expectedSnapshotId: practiceV2FixtureExportPreviewBlank.snapshotId
        })
      );
      expect(onRevealPath).not.toHaveBeenCalled();
      expect(findByTestId(harness.root(), 'practice-v2-export-result')).toBeDefined();
      click(findByTestId(harness.root(), 'practice-v2-reveal-export'));
      expect(onRevealPath).toHaveBeenCalledTimes(1);
      expect(onRevealPath).toHaveBeenCalledWith(practiceV2FixtureExportResult.directoryPath);
      harness.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels stale preview responses when parameters change', async () => {
    vi.useFakeTimers();
    try {
      let resolveFirst!: (value: PracticeV2Result<ExportSheetPreviewV2>) => void;
      const first = new Promise<PracticeV2Result<ExportSheetPreviewV2>>((resolve) => {
        resolveFirst = resolve;
      });
      const previewWithStem = (stem: string, snapshotId: string): ExportSheetPreviewV2 => ({
        ...practiceV2FixtureExportPreviewReview,
        snapshotId,
        previewModel: {
          ...practiceV2FixtureExportPreviewReview.previewModel,
          questions: [
            {
              ...practiceV2FixtureExportPreviewReview.previewModel.questions[0]!,
              stem
            }
          ]
        }
      });
      const previewSheetV2 = vi
        .fn()
        .mockImplementationOnce(() => first)
        .mockResolvedValueOnce(
          practiceV2Success(previewWithStem('第二版预览题干', 'snapshot-review'))
        );
      const harness = mountComponent(ExportSheetModal, {
        client: createPracticeV2FixtureClient({ previewSheetV2 }),
        open: true,
        initialSource: { kind: 'questions', questionIds: ['q1'] },
        onClose: () => undefined,
        onRevealPath: noopReveal,
        onToast: noopToast
      });
      await vi.advanceTimersByTimeAsync(300);
      expect(previewSheetV2).toHaveBeenCalledTimes(1);
      click(findByTestId(harness.root(), 'practice-v2-export-template-review'));
      await vi.advanceTimersByTimeAsync(300);
      await flushPromises();
      harness.flush();
      expect(previewSheetV2).toHaveBeenCalledTimes(2);
      const freshText = textOf(
        findByTestId(harness.root(), 'practice-v2-export-paper')?.children ?? []
      );
      expect(freshText).toContain('第二版预览题干');
      expect(freshText).toContain('答案：贝叶斯公式');
      expect(freshText).toContain('错因：概念混淆');
      expect(freshText).toContain('作答历史');
      expect(freshText).toContain('复盘：先写出条件概率定义再套公式。');
      expect(freshText).not.toContain('过期预览题干');

      resolveFirst(
        practiceV2Success({
          ...previewWithStem('过期预览题干', 'snapshot-stale')
        })
      );
      await flushPromises();
      harness.flush();
      const finalText = textOf(
        findByTestId(harness.root(), 'practice-v2-export-paper')?.children ?? []
      );
      expect(finalText).toContain('第二版预览题干');
      expect(finalText).not.toContain('过期预览题干');
      harness.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ExportSheetPreviewPaper', () => {
  it('renders structured blank, split and review previews safely', () => {
    const blankHtml = renderToStaticMarkup(
      createElement(ExportSheetPreviewPaper, {
        model: practiceV2FixtureExportPreviewModelBlank
      })
    );
    expect(blankHtml).toContain('data-testid="practice-v2-export-paper"');
    expect(blankHtml).toContain('空白复练纸');
    expect(blankHtml).toContain('已知先验概率与条件概率');
    expect(blankHtml).toContain('data-testid="practice-v2-export-paper-space"');
    expect(blankHtml).toContain('data-testid="practice-v2-export-paper-question"');
    expect(blankHtml).not.toContain('答案：');
    expect(blankHtml).not.toContain('解析：');
    expect(blankHtml).not.toContain('来源：');
    expect(blankHtml).not.toContain('<iframe');
    const previewSource = readSource(
      'src/renderer/src/modules/practice-v2/components/ExportSheetPreview.tsx'
    );
    const modalSource = readSource(
      'src/renderer/src/modules/practice-v2/components/ExportSheetModal.tsx'
    );
    expect(previewSource).not.toContain('dangerouslySetInnerHTML');
    expect(modalSource).not.toContain('srcDoc');
    expect(modalSource).not.toContain('<iframe');

    const splitHtml = renderToStaticMarkup(
      createElement(ExportSheetPreviewPaper, {
        model: practiceV2FixtureExportPreviewSplit.previewModel
      })
    );
    expect(splitHtml).toContain('答案分页');
    expect(splitHtml).toContain('题干与答案分页练习纸');
    expect(splitHtml).toContain('答案：</strong>贝叶斯公式');
    expect(splitHtml).toContain('解析：</strong>由条件概率定义与全概率分解可得贝叶斯公式。');
    expect(splitHtml).toContain('来源：预习笔记 · 概率论第 2 节');
    expect(splitHtml).toContain('data-testid="practice-v2-export-paper-answers"');

    const reviewHtml = renderToStaticMarkup(
      createElement(ExportSheetPreviewPaper, {
        model: practiceV2FixtureExportPreviewReview.previewModel
      })
    );
    expect(reviewHtml).toContain('完整错题复盘册');
    expect(reviewHtml).toContain('答案：</strong>贝叶斯公式');
    expect(reviewHtml).toContain('错因：</strong>概念混淆');
    expect(reviewHtml).toContain('作答历史');
    expect(reviewHtml).toContain('复盘：先写出条件概率定义再套公式。');
    expect(reviewHtml).toContain('来源：预习笔记 · 概率论第 2 节');
    expect(reviewHtml).not.toContain('data-testid="practice-v2-export-paper-answers"');
  });

  it('never leaks sensitive blank fields and scales writing lines with whitespace', () => {
    const taintedBlank: ExportSheetPreviewModelV2 = {
      ...practiceV2FixtureExportPreviewModelBlank,
      includeSourceFootnotes: true,
      includeRootCauses: true,
      includeReflections: true,
      questions: [
        {
          ...practiceV2FixtureExportPreviewModelBlank.questions[0]!,
          answer: '不应出现的答案',
          analysis: '不应出现的解析',
          sourceFootnote: '不应出现的来源',
          rootCauses: ['concept_confusion'],
          attemptLines: ['不应出现的历史'],
          reflectionLines: ['不应出现的复盘']
        }
      ]
    };
    const taintedHtml = renderToStaticMarkup(
      createElement(ExportSheetPreviewPaper, { model: taintedBlank })
    );
    for (const leaked of [
      '不应出现的答案',
      '不应出现的解析',
      '不应出现的来源',
      '不应出现的历史',
      '不应出现的复盘',
      '概念混淆',
      '答案：',
      '解析：',
      '来源：'
    ]) {
      expect(taintedHtml).not.toContain(leaked);
    }

    const essayQuestion = {
      ...practiceV2FixtureExportPreviewModelBlank.questions[0]!,
      type: 'essay' as const,
      options: []
    };
    const compactHtml = renderToStaticMarkup(
      createElement(ExportSheetPreviewPaper, {
        model: {
          ...practiceV2FixtureExportPreviewModelBlank,
          whitespace: 'compact',
          questions: [essayQuestion]
        }
      })
    );
    const mediumHtml = renderToStaticMarkup(
      createElement(ExportSheetPreviewPaper, {
        model: {
          ...practiceV2FixtureExportPreviewModelBlank,
          whitespace: 'medium',
          questions: [essayQuestion]
        }
      })
    );
    const generousHtml = renderToStaticMarkup(
      createElement(ExportSheetPreviewPaper, {
        model: {
          ...practiceV2FixtureExportPreviewModelBlank,
          whitespace: 'generous',
          questions: [essayQuestion]
        }
      })
    );
    expect(compactHtml).toContain('data-writing-lines="1"');
    expect(mediumHtml).toContain('data-writing-lines="2"');
    expect(generousHtml).toContain('data-writing-lines="4"');
    expect(compactHtml).toContain('is-compact');
    expect(mediumHtml).toContain('is-medium');
    expect(generousHtml).toContain('is-generous');
  });
});

describe('QuestionDetailDrawer', () => {
  it('renders evidence, collapsed answer, complete append-only timeline, and actions', () => {
    const html = renderToStaticMarkup(
      createElement(QuestionDetailDrawer, {
        client: createPracticeV2FixtureClient(),
        open: true,
        detail: practiceV2FixtureQuestionDetail,
        loading: false,
        error: null,
        onClose: () => undefined,
        onRefresh: async () => undefined
      })
    );
    expect(html).toContain('data-testid="practice-v2-drawer"');
    const veilIndex = html.indexOf('data-testid="practice-v2-drawer-veil"');
    const drawerIndex = html.indexOf('data-testid="practice-v2-drawer"');
    expect(veilIndex).toBeGreaterThan(-1);
    expect(drawerIndex).toBeGreaterThan(veilIndex);
    expect(html).toContain('data-testid="practice-v2-evidence-card"');
    expect(html).toContain('+ 追加一句复盘');
    expect(html).toContain('data-testid="practice-v2-answer"');
    expect(html).not.toContain('practice-v2__answer" open');
    expect(html).toContain('复盘、纠错与修订历史（4）');
    expect(html).toContain('题目修订 · v1');
    expect(html).toContain('查看该版本快照');
    expect(html).toContain('先写全概率公式');
    expect(html).toContain('单题开练');
    expect(html).toContain('归档');
  });

  it('shows restore/undo-archive actions for archived questions', () => {
    const archivedDetail: QuestionDetailV2 = {
      ...practiceV2FixtureQuestionDetail,
      meta: {
        ...practiceV2FixtureQuestionDetail.meta,
        archivedAt: '2026-12-28T02:05:00.000Z'
      }
    };
    const html = renderToStaticMarkup(
      createElement(QuestionDetailDrawer, {
        client: createPracticeV2FixtureClient(),
        open: true,
        detail: archivedDetail,
        loading: false,
        error: null,
        onClose: () => undefined,
        onRefresh: async () => undefined
      })
    );
    expect(html).toContain('已归档：从新版练习移除，原版仍可见');
    expect(html).toContain('撤销归档');
    expect(html).toContain('恢复');
  });
});

describe('practice-v2.css scope', () => {
  it('keeps every selector under .practice-v2/.practice-host__*, uses tokens, and handles responsive/reduced motion', () => {
    const css = readSource('src/renderer/src/styles/practice-v2.css');
    const scopedCss = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const selectors: string[] = [];
    const pattern = /(^|\})\s*([^{}@]+?)\s*\{/gm;
    for (const match of scopedCss.matchAll(pattern)) {
      const raw = match[2]?.trim() ?? '';
      if (!raw) continue;
      const parts: string[] = [];
      let depth = 0;
      let current = '';
      for (const character of raw) {
        if (character === '(') depth += 1;
        if (character === ')') depth -= 1;
        if (character === ',' && depth === 0) {
          parts.push(current);
          current = '';
        } else {
          current += character;
        }
      }
      parts.push(current);
      for (const selector of parts) {
        const trimmed = selector.trim();
        if (!trimmed || trimmed.startsWith('from') || trimmed.startsWith('to')) continue;
        selectors.push(trimmed);
      }
    }
    expect(selectors.length).toBeGreaterThan(80);
    for (const selector of selectors) {
      expect(
        selector.startsWith('.practice-v2') || selector.startsWith('.practice-host__'),
        selector
      ).toBe(true);
    }
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}/);
    expect(css).not.toMatch(/\b(?:rgb|rgba|hsl|hsla)\(/i);
    expect(css).not.toMatch(/(^|})\s*(button|input|textarea|select|body|html)\s*\{/m);
    expect(css).not.toContain('practice-polish');
    expect(css).not.toContain('page-module');
    expect(scopedCss).toMatch(/\.practice-host__confirm\s*\{[^}]*position:\s*fixed/);
    expect(css).toContain('flex: 0 0 44px');
    expect(css).toContain('height: 48px');
    expect(css).toContain('width: 280px');
    expect(css).toContain('flex: 0 0 480px');
    expect(scopedCss).toMatch(/\.practice-v2__drawer\s*\{[^}]*z-index:\s*2/);
    expect(scopedCss).toMatch(
      /\.practice-v2__drawer\s*\{[^}]*background:\s*var\(--color-surface\)/
    );
    expect(scopedCss).toMatch(/\.practice-v2__drawer-veil\s*\{[^}]*z-index:\s*0/);
    expect(scopedCss).toContain('right: min(var(--practice-v2-drawer-width), 100%)');
    const drawerKeyframes =
      /@keyframes practice-v2-drawer-in\s*\{([\s\S]*?)\n\}/.exec(scopedCss)?.[1] ?? '';
    expect(drawerKeyframes.length).toBeGreaterThan(0);
    expect(drawerKeyframes).not.toContain('opacity');
    expect(css).toContain('@media (max-width: 880px)');
    expect(css).toContain('@media (prefers-contrast: more)');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toContain('@media (forced-colors: active)');
  });
});
